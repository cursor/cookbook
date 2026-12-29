import { basename } from "node:path";
import type { Rubric } from "../rubric.ts";
import { STACKS } from "../support.ts";
import type { Component, Profile } from "../types.ts";
import { git, ownSkillPath, windowStart } from "../util.ts";

// Who owns each change in the history window: the deepest component under which it lies, else the
// satellite or cut folder that lists it, else nobody. Every counted change lands in exactly one of
// those, so the shares and the unowned share add up to the whole.

export interface ChangeCounts {
  byFile: Map<string, number>;
  total: number;
  // Files a generated pattern (dist/, build/) matched, held apart: one under a component whose own
  // folder carries the pattern, such as services/build, is that component's source, not output.
  generated: Map<string, number>;
  // Why the history couldn't be read, when it couldn't: every share then reads 0.
  failed?: string;
}

// How long the walk of the change window may take, apart from the scan's own bound.
export const HISTORY_SECONDS_ENV = "SA_READINESS_HISTORY_SECONDS";
function historyTimeoutMs(): number {
  const s = Number(process.env[HISTORY_SECONDS_ENV]);
  return (Number.isFinite(s) && s > 0 ? s : 600) * 1000;
}

// Counted up to the audited commit, so a commit made after `init` can't move the shares. Bots,
// lockfile-only commits, generated files and the audit's own records don't count. Optional `scope`
// (one or more subtree paths) limits git log to those subtrees for fast scoped monorepo audits.
export function changeCounts(repo: string, rubric: Rubric, commit = "HEAD", scope?: string | readonly string[] | null): ChangeCounts {
  const since = windowStart(rubric.components.historyDays);
  const limit = historyTimeoutMs();
  const rawScopes = !scope ? [] : typeof scope === "string" ? [scope] : [...scope];
  const normScopes = [...new Set(rawScopes.map(normRelPath).filter((s) => s && s !== "."))];
  const logArgs = ["-c", "core.quotePath=false", "-c", "diff.relative=false", "log", "--no-show-signature", commit, "-z", `--since=${since}`, "--no-merges", "--name-status", "--no-renames", "--format=@@%an%x09%ae"];
  if (normScopes.length > 0) logArgs.push("--", ...normScopes);
  const r = git(logArgs, repo, limit);
  const byFile = new Map<string, number>();
  const generated = new Map<string, number>();
  let total = 0;
  let author = "";
  let commitFiles: string[] = [];
  const flush = () => {
    const isBot = rubric.components.botAuthorPatterns.some((p) => author.toLowerCase().includes(p.toLowerCase()));
    const lockOnly = commitFiles.length > 0 && commitFiles.every((f) => rubric.components.lockfiles.includes(basename(f)));
    if (!isBot && !lockOnly) {
      for (const f of commitFiles) {
        // Installing this skill, or committing its records, isn't work in the repo's components.
        if (ownSkillPath(f) || f.startsWith(".agent-readiness/")) continue;
        if (rubric.components.lockfiles.includes(basename(f))) continue;
        if (rubric.components.generatedPatterns.some((g) => f.includes(g))) {
          generated.set(f, (generated.get(f) ?? 0) + 1);
          continue;
        }
        byFile.set(f, (byFile.get(f) ?? 0) + 1);
        total++;
      }
    }
    commitFiles = [];
  };
  if (r.ok) {
    const tokens = r.stdout.split("\0");
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) continue;
      const trimmed = token.replace(/^\r?\n/, "");
      if (trimmed.startsWith("@@")) {
        flush();
        author = trimmed.slice(2);
      } else if (/^[AMDT]$/.test(trimmed)) {
        const file = tokens[++i];
        if (file) commitFiles.push(normRelPath(file));
      } else if (/^[RC]\d*$/.test(trimmed)) {
        const from = tokens[++i];
        const to = tokens[++i];
        const target = to || from;
        if (target) commitFiles.push(normRelPath(target));
      }
    }
    flush();
  }
  if (!r.ok) {
    const said = r.stderr.trim().split("\n").pop() ?? "";
    return { byFile, total, generated, failed: `git log didn't finish${said ? `: ${said.slice(0, 160)}` : ` in ${Math.round(limit / 1000)} s (${HISTORY_SECONDS_ENV} raises the limit)`}` };
  }
  return { byFile, total, generated };
}

// Decodes a git C-quoted path (when core.quotePath=true wraps non-ASCII or special chars in "...").
export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || !raw.startsWith('"') || !raw.endsWith('"')) return raw;
  const inner = raw.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (/[0-7]/.test(next)) {
        const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)![0];
        bytes.push(parseInt(oct, 8));
        i += oct.length;
        continue;
      }
      const esc: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };
      if (next in esc) {
        bytes.push(esc[next]);
        i++;
        continue;
      }
    }
    for (const b of Buffer.from(ch, "utf8")) bytes.push(b);
  }
  return Buffer.from(bytes).toString("utf8");
}

// Resolves git rename notation (`a => b` or `dir/{old => new}/file`) to the destination path.
function resolveRenamePath(p: string): string {
  if (!p.includes(" => ")) return p;
  const braced = p.replace(/\{([^{}]*?) => ([^{}]*?)\}/g, "$2");
  if (braced !== p) return braced;
  const parts = p.split(" => ");
  return parts[parts.length - 1] ?? p;
}

export function normRelPath(raw: string): string {
  const cleaned = resolveRenamePath(unquoteGitPath(raw.trim())).replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "").normalize("NFC");
  return cleaned === "" ? "." : cleaned;
}

function under(file: string, dir: string, ignoreCase = false): boolean {
  const f = ignoreCase ? normRelPath(file).toLowerCase() : normRelPath(file);
  const d = ignoreCase ? normRelPath(dir).toLowerCase() : normRelPath(dir);
  return d === "." || f === d || f.startsWith(d + "/");
}

function pathLen(dir: string): number {
  const d = normRelPath(dir);
  return d === "." ? 0 : d.length;
}

// Pre-normalized directory prefix index for O(depth) lookup instead of O(C) scanning.
interface PrefixIndex<T> {
  exact: Map<string, T>;
  lower: Map<string, T>;
}

function buildPrefixIndex<T>(items: readonly T[], pathOf: (item: T) => string): PrefixIndex<T> {
  const exact = new Map<string, T>();
  const lower = new Map<string, T>();
  for (const item of items) {
    const p = normRelPath(pathOf(item));
    if (p === ".") continue;
    if (!exact.has(p)) exact.set(p, item);
    const lp = p.toLowerCase();
    if (!lower.has(lp)) lower.set(lp, item);
  }
  return { exact, lower };
}

function lookupPrefix<T>(index: PrefixIndex<T>, nf: string, ignoreCase: boolean): T | null {
  const map = ignoreCase ? index.lower : index.exact;
  if (map.size === 0) return null;
  let cur = ignoreCase ? nf.toLowerCase() : nf;
  while (true) {
    const hit = map.get(cur);
    if (hit !== undefined) return hit;
    const slash = cur.lastIndexOf("/");
    if (slash < 0) return null;
    cur = cur.slice(0, slash);
  }
}

const dirShareCache = new WeakMap<ChangeCounts, Map<string, number>>();

function dirTotalsFor(counts: ChangeCounts): Map<string, number> {
  let totals = dirShareCache.get(counts);
  if (totals) return totals;
  totals = new Map<string, number>();
  totals.set(".", counts.total);
  for (const [f, k] of counts.byFile) {
    let cur = normRelPath(f);
    while (cur && cur !== ".") {
      totals.set(cur, (totals.get(cur) ?? 0) + k);
      const slash = cur.lastIndexOf("/");
      if (slash < 0) break;
      cur = cur.slice(0, slash);
    }
  }
  dirShareCache.set(counts, totals);
  return totals;
}

// The share of all counted changes that lie under a folder (O(1) via cached prefix totals).
export function shareUnder(counts: ChangeCounts, dir: string): number {
  if (counts.total === 0) return 0;
  const nd = normRelPath(dir);
  if (nd === ".") return 1;
  return (dirTotalsFor(counts).get(nd) ?? 0) / counts.total;
}

// Two components at the root split its files: the root package keeps the Node files, and the app
// next to it, such as Django or Laravel, takes its own files and the rest of the root.
function ownsByType(c: Component, file: string): boolean {
  return Boolean(c.stack && STACKS.find((s) => s.id === c.stack)?.files?.test(file));
}

const NODE_FILE = /\.(c|m)?[jt]sx?$|\.(vue|svelte|astro|css|scss|sass|less|html?)$|(^|\/)(package(-lock)?\.json|pnpm-(lock|workspace)\.yaml|yarn\.lock|bun\.lockb?|\.nvmrc|\.npmrc|tsconfig[^/]*\.json)$/;

function pickRootOwner(nf: string, rootComps: readonly Component[]): Component | null {
  if (rootComps.length === 0) return null;
  if (rootComps.length === 1) return rootComps[0];
  const best = rootComps[0];
  const app = rootComps.find((c) => c !== best && STACKS.find((s) => s.id === c.stack)?.files);
  return rootComps.find((c) => ownsByType(c, nf)) ?? (NODE_FILE.test(nf) || !app ? best : app);
}

export function owningComponent(file: string, comps: Component[], ignoreCase = false): Component | null {
  const nf = normRelPath(file);
  let best: Component | null = null;
  let bestLen = -1;
  for (const c of comps) {
    const len = pathLen(c.path);
    if (under(nf, c.path, ignoreCase) && len > bestLen) {
      best = c;
      bestLen = len;
    }
  }
  const roots = comps.filter((c) => normRelPath(c.path) === ".");
  if (!best || normRelPath(best.path) !== "." || roots.length < 2) return best;
  const app = roots.find((c) => c !== best && STACKS.find((s) => s.id === c.stack)?.files);
  return roots.find((c) => ownsByType(c, nf)) ?? (NODE_FILE.test(nf) || !app ? best : app);
}

const round = (x: number) => Math.round(x * 1000) / 1000;

export type Satellite = Profile["satellites"][number];

export interface ShareExtras {
  members?: NonNullable<Profile["members"]>;
  excluded?: string[];
  unitFiles?: string[];
  submodules?: string[];
}

// Sets each component's changes and share, each satellite's own share where no component holds it,
// and returns what no component, member, satellite or excluded unit holds. Under a rubric that
// counts the unowned changes, shares are of every counted change; under an older one, of the
// changes components own, as before.
export function assignShares(comps: Component[], satellites: Satellite[], counts: ChangeCounts, rubric: Rubric, extras: ShareExtras = {}): NonNullable<Profile["ownership"]> {
  const byComp = new Map<string, number>();
  const bySat = new Map<string, number>();
  const unownedByTop = new Map<string, number>();
  let unowned = 0;

  const nonRootComps = comps.filter((c) => normRelPath(c.path) !== ".");
  const rootComps = comps.filter((c) => normRelPath(c.path) === ".");
  const nonRootSats = satellites.filter((s) => normRelPath(s.path) !== ".");
  const rootSat = satellites.find((s) => normRelPath(s.path) === ".");
  const members = extras.members ?? [];
  const excluded = (extras.excluded ?? []).map(normRelPath).filter((d) => d !== ".");
  const submodules = (extras.submodules ?? []).map(normRelPath).filter((d) => d !== ".");
  const unitFileSet = new Set((extras.unitFiles ?? []).map(normRelPath));
  const unitFileSetLower = new Set([...unitFileSet].map((f) => f.toLowerCase()));
  const compByPath = new Map(comps.map((c) => [normRelPath(c.path), c]));
  const compByPathLower = new Map(comps.map((c) => [normRelPath(c.path).toLowerCase(), c]));

  const compIndex = buildPrefixIndex(nonRootComps, (c) => c.path);
  const memberIndex = buildPrefixIndex(members, (m) => m.path);
  const satIndex = buildPrefixIndex(nonRootSats, (s) => s.path);
  const excludedIndex = buildPrefixIndex(excluded, (d) => d);
  const submoduleIndex = buildPrefixIndex(submodules, (d) => d);

  const files = new Map<string, number>();
  for (const [f, k] of counts.byFile) {
    const nf = normRelPath(f);
    files.set(nf, (files.get(nf) ?? 0) + k);
  }
  for (const [f, k] of counts.generated) {
    const nf = normRelPath(f);
    const owner = lookupPrefix(compIndex, nf, false) ?? lookupPrefix(compIndex, nf, true);
    const ownerPath = owner ? normRelPath(owner.path) : null;
    if (owner && ownerPath && ownerPath !== ".") {
      const ownerPrefix = `${ownerPath}/`;
      const matched = rubric.components.generatedPatterns.filter((g) => nf.includes(g));
      if (matched.length > 0 && matched.every((g) => ownerPrefix.includes(g))) files.set(nf, (files.get(nf) ?? 0) + k);
    }
  }
  // Exclude git submodule pointer updates and files under submodules before computing totals so
  // third-party submodule bumps are never misattributed to repo components or unowned share.
  if (submodules.length > 0) {
    for (const f of [...files.keys()]) {
      if (lookupPrefix(submoduleIndex, f, false) || lookupPrefix(submoduleIndex, f, true)) files.delete(f);
    }
  }
  const total = [...files.values()].reduce((s, k) => s + k, 0);

  const matchMember = (f: string, ignoreCase: boolean) => {
    const member = lookupPrefix(memberIndex, f, ignoreCase);
    if (!member) return null;
    const ofPath = normRelPath(member.of);
    return (ignoreCase ? compByPathLower.get(ofPath.toLowerCase()) : compByPath.get(ofPath)) ?? null;
  };

  for (const [f, k] of files) {
    const comp = lookupPrefix(compIndex, f, false) ?? lookupPrefix(compIndex, f, true) ?? pickRootOwner(f, rootComps);
    if (comp) {
      byComp.set(comp.id, (byComp.get(comp.id) ?? 0) + k);
      continue;
    }
    const memberOwner = matchMember(f, false) ?? matchMember(f, true);
    if (memberOwner) {
      byComp.set(memberOwner.id, (byComp.get(memberOwner.id) ?? 0) + k);
      continue;
    }
    const sat = lookupPrefix(satIndex, f, false) ?? lookupPrefix(satIndex, f, true);
    if (sat) {
      const sp = normRelPath(sat.path);
      bySat.set(sp, (bySat.get(sp) ?? 0) + k);
      continue;
    }
    if (lookupPrefix(excludedIndex, f, false) || lookupPrefix(excludedIndex, f, true)) continue;
    if (unitFileSet.has(f) || unitFileSetLower.has(f.toLowerCase())) continue;
    if (rootSat) {
      bySat.set(".", (bySat.get(".") ?? 0) + k);
      continue;
    }
    unowned += k;
    const top = f.includes("/") ? f.split("/")[0] + "/" : f;
    unownedByTop.set(top, (unownedByTop.get(top) ?? 0) + k);
  }
  let owned = 0;
  for (const c of comps) {
    c.changes = byComp.get(c.id) ?? 0;
    owned += c.changes;
  }
  const counted = rubric.components.unowned === "counted";
  const denominator = counted ? total : owned;
  for (const c of comps) c.changeShare = denominator > 0 ? round(c.changes / denominator) : round(1 / comps.length);
  for (const s of satellites) s.changeShare = total > 0 ? round((bySat.get(normRelPath(s.path)) ?? 0) / total) : 0;
  const unownedTop = [...unownedByTop.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 3).map(([p]) => p);
  return { changes: total, unowned, unownedShare: total > 0 ? round(unowned / total) : 0, unownedTop, counted };
}
