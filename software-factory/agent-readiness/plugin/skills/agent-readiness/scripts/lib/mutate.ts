import { randomBytes } from "node:crypto";
import { join, normalize } from "node:path";
import { inComponent } from "./languages/coverage.ts";
import { FILE_STRATA, fileStratum, pickSentinelSite, quotedLines, sitesForLine, stratifySites } from "./languages/fault-sites.ts";
import type { FileStratum } from "./languages/fault-sites.ts";
import { isCurrentPlatformGoFile } from "./languages/go.ts";
import { languageOf } from "./languages/index.ts";
import type { TargetPlatform } from "./languages/language.ts";
import { DEFAULT_TYPE_CANARY_DIRS, LINT_CANARIES, TYPE_CANARIES, lintCanaryLineFor, selectDistinctDirSites, typeCanaryLineFor, withCanary } from "./languages/probes.ts";
import type { CanarySite } from "./languages/probes.ts";
import { isNonProductPath, isTestFile } from "./languages/test-paths.ts";
import type { Component, FaultEstimate, Language, Mutant } from "./types.ts";
import { exists, lastChanged, listFiles, readText, sha256 } from "./util.ts";

export { isTestFile };
export { FILE_STRATA, SENTINEL_OPERATOR_PRIORITY, cosmetic, fileStratum, pickSentinelSite, quotedLines, sitesForLine, stratifySites } from "./languages/fault-sites.ts";
export type { FileStratum } from "./languages/fault-sites.ts";
export { parseJsonc, resolveJs } from "./languages/imports.ts";
export {
  DEFAULT_TYPE_CANARY_DIRS,
  LINT_CANARIES,
  TYPE_CANARIES,
  lintCanaryLineFor,
  lintProbe,
  runLintCanary,
  runTypeCanary,
  selectDistinctDirSites,
  typeCanaryLineFor,
  typecheckProbe,
  withCanary,
} from "./languages/probes.ts";
export type { CanaryCommand, CanaryExec, CanaryExecOutcome, CanaryRunOptions, CanaryRunResult, CanarySite, CanaryTemplate } from "./languages/probes.ts";

export interface Site {
  file: string;
  line: number;
  operator: string;
  before: string;
  after: string;
  stratum?: FileStratum;
  slice?: "fixed" | "fresh";
}

// A language file's fault hooks; none for a language faults aren't planted in.
function hooksFor(lang: Language) {
  return languageOf(lang)?.mutation ?? null;
}

const compRel = (comp: Component, f: string) => (comp.path === "." ? f : f.startsWith(`${comp.path}/`) ? f.slice(comp.path.length + 1) : f);

export function testFiles(tree: string, comp: Component, excludeDirs?: readonly string[]): string[] {
  const hooks = hooksFor(comp.language);
  return hooks ? inComponent(listFiles(tree), comp.path, excludeDirs).filter((f) => hooks.isTest(compRel(comp, f))) : [];
}

function sourceExtFor(lang: Language): RegExp | null {
  switch (lang) {
    case "ts":
    case "js":
      return /\.(?:[cm]?[jt]s|[jt]sx)$/;
    case "py":
      return /\.py$/;
    case "go":
      return /\.go$/;
    case "rust":
      return /\.rs$/;
    case "java":
      return /\.java$/;
    case "kotlin":
      return /\.kts?$/;
    case "csharp":
      return /\.cs$/;
    case "php":
      return /\.php$/;
    case "ruby":
      return /\.rb$/;
    case "other":
      return null;
    default: {
      const never: never = lang;
      throw new Error(`unknown language ${String(never)}`);
    }
  }
}

// Every plantable, non-test source file in the component, regardless of whether tests import it.
export function sourceFiles(tree: string, comp: Component, target?: TargetPlatform, excludeDirs?: readonly string[]): string[] {
  const hooks = hooksFor(comp.language);
  const ext = sourceExtFor(comp.language);
  if (!hooks || !ext) return [];
  return inComponent(listFiles(tree), comp.path, excludeDirs)
    .filter((f) => {
      const rel = compRel(comp, f);
      return ext.test(f) && hooks.isSource(rel) && !hooks.isTest(rel) && !nonProduct(comp, f) && (comp.language !== "go" || isCurrentPlatformGoFile(tree, f, target?.platform, target?.arch));
    })
    .sort();
}

const nonProduct = (comp: Component, f: string) => isNonProductPath(comp.path === "." ? f : f.slice(comp.path.length + 1));

// The source files the component's tests cover, by its language file: for JavaScript and Python,
// the files they import, directly, through path aliases, or through barrel files that re-export them.
export function targetFiles(tree: string, comp: Component, target?: TargetPlatform, excludeDirs?: readonly string[]): string[] {
  const hooks = hooksFor(comp.language);
  if (!hooks) return [];
  const scoped = inComponent(listFiles(tree), comp.path, excludeDirs);
  const covered = hooks.covered(tree, comp, testFiles(tree, comp, excludeDirs), scoped, target);
  return [...new Set(inComponent(covered, comp.path, excludeDirs))]
    .filter((f) => {
      const rel = compRel(comp, f);
      return hooks.isSource(rel) && !hooks.isTest(rel) && !nonProduct(comp, f);
    })
    .sort();
}

// For each file, the test files that reach it, so a fault's run can be narrowed to them; null for
// a file the run can't be narrowed for. The whole index is null for a language that doesn't say.
export function testsReaching(tree: string, comp: Component, excludeDirs?: readonly string[]): ((file: string) => string[] | null) | null {
  const hooks = hooksFor(comp.language);
  return hooks?.reaching ? hooks.reaching(tree, comp, testFiles(tree, comp, excludeDirs)) : null;
}

// pytest and `node --test` options that take the next word as their value.
const RUNNER_VALUE_FLAGS = new Set(["-k", "-m", "-c", "-p", "-n", "-o", "-W", "-r", "--rootdir", "--config-file", "--deselect", "--ignore", "--ignore-glob", "--junitxml", "--cov", "--cov-report", "--import-mode", "--maxfail", "--tb", "--dist", "--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-concurrency", "--import", "--require", "-r"]);

// Leading environment-setup prefix emitted by withVenvPath (e.g. `export PATH="$PWD/.venv/bin:$PATH" VIRTUAL_ENV="$PWD/.venv"; `).
const VENV_EXPORT_PREFIX = /^(export\s+(?:(?:PATH|VIRTUAL_ENV|PYTHONPATH)=[^\s;]+\s*)+;\s*)/;

const DIRECT_VITEST_SCRIPT = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*(?:(?:npx|pnpm\s+exec|yarn|bunx)\s+)?(?:(?:\.\/)?node_modules\/\.bin\/)?vitest(?:\s+run)?(?:\s+-[-\w=.:]+)*$/;

function readPackageScripts(root: string | undefined, cwd: string): Record<string, string> | null {
  if (!root) return null;
  const pkgPath = join(root, cwd, "package.json");
  if (!exists(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readText(pkgPath)) as { scripts?: Record<string, string> };
    return pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : null;
  } catch {
    return null;
  }
}

function readPackageScript(root: string | undefined, cwd: string, scriptName: string): string | null {
  return readPackageScripts(root, cwd)?.[scriptName]?.trim() || null;
}

function isVitestPackageScript(root: string | undefined, cwd: string, scriptName: string): boolean {
  const body = readPackageScript(root, cwd, scriptName);
  return Boolean(body && DIRECT_VITEST_SCRIPT.test(body));
}

const SAFE_NODE_TEST_GLOB = /^[\w./@+*?-]+$/;

// The test command narrowed to the given test files, or null when it can't be done safely: a direct
// pytest, `node --test`, direct vitest run, or package script backed directly by vitest that names
// no paths of its own, with test files inside the folder it runs in.
export function scopedCommand(command: string, cwd: string, tests: string[], root?: string): string | null {
  const trimmed = command.trim();
  const prefixMatch = trimmed.match(VENV_EXPORT_PREFIX);
  const prefix = prefixMatch ? prefixMatch[1] : "";
  const body = prefix ? trimmed.slice(prefix.length).trim() : trimmed;
  const words = body.split(/\s+/);
  if (words.some((w) => /[|&;<>()$`"'\\]/.test(w))) return null;
  const base = normalize(cwd).replace(/\/$/, "");
  const rel = tests.map((t) => (base === "." ? t : t.startsWith(base + "/") ? t.slice(base.length + 1) : null));
  if (rel.some((r) => r === null || !/^[\w./@+-]+$/.test(r))) return null;

  // Package-manager script backed directly by vitest (`yarn run test`, `corepack pnpm test`, `npm test`, `bun run test`, etc.).
  // `bun test` without `run` invokes Bun's built-in test runner rather than package.json's "test" script.
  const pmMatch = body.match(/^(?:corepack\s+)?(npm|pnpm|yarn|bun)\s+(run\s+)?([\w:.-]+)$/);
  if (pmMatch) {
    if (words.some((w) => /[*?]/.test(w))) return null;
    const [, pm, hasRun, script] = pmMatch;
    if (pm === "bun" && !hasRun) return null;
    if (isVitestPackageScript(root, cwd, script)) {
      return pm === "npm" ? `${prefix}${body} -- ${rel.join(" ")}` : `${prefix}${body} ${rel.join(" ")}`;
    }
    const scripts = readPackageScripts(root, cwd);
    const scriptBody = scripts?.[script]?.trim() || null;
    // Unwrapping `npm run <script>` to bare `node --test` skips npm lifecycle hooks (`pre`/`post`)
    // and npm's injected env, so refuse when `pre<script>` or `post<script>` is defined (e.g. `pretest: tsc`).
    if (scriptBody && !scripts?.[`pre${script}`] && !scripts?.[`post${script}`] && /^(?:[\w./-]*\/)?node\s+[^\n]*--test\b/.test(scriptBody)) {
      const narrowedNode = scopedCommand(scriptBody, cwd, tests);
      if (narrowedNode) return `${prefix}${narrowedNode}`;
    }
    return null;
  }

  let at = -1;
  let isNodeTest = false;
  for (let i = 0; i < words.length && at < 0; i++) {
    if (/(^|\/)pytest$/.test(words[i])) at = i;
    else if (/(^|\/)python3?$/.test(words[i]) && words[i + 1] === "-m" && words[i + 2] === "pytest") at = i + 2;
    else if (/(^|\/)vitest$/.test(words[i])) at = words[i + 1] === "run" ? i + 1 : i;
  }
  if (at < 0 && /(^|\/)node$/.test(words[0] ?? "") && words.includes("--test")) {
    at = 0;
    isNodeTest = true;
  }
  if (at < 0) return null;
  if (!isNodeTest) {
    if (words.some((w) => /[*?]/.test(w))) return null;
    for (let i = at + 1; i < words.length; i++) {
      const w = words[i];
      if (w === "--test" || w.startsWith("-")) {
        if (RUNNER_VALUE_FLAGS.has(w)) i++;
        continue;
      }
      return null;
    }
    return `${prefix}${body} ${rel.join(" ")}`;
  }
  const kept: string[] = [words[0]];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w === "--test" || w.startsWith("-")) {
      if (/[*?]/.test(w)) return null;
      kept.push(w);
      if (!w.includes("=") && RUNNER_VALUE_FLAGS.has(w) && i + 1 < words.length) {
        const val = words[++i];
        if (/[*?]/.test(val)) return null;
        kept.push(val);
      }
      continue;
    }
    // Strip safe relative test-path/glob arguments (e.g. `test/*.test.ts`) when narrowing `node --test`.
    if (SAFE_NODE_TEST_GLOB.test(w) && !w.split("/").includes("..")) continue;
    return null;
  }
  return `${prefix}${kept.join(" ")} ${rel.join(" ")}`;
}

// What the planted faults are chosen from: the files the tests import, and the tests. The same code
// gives the same faults, so a fault result changes only when the code does. Line endings don't count.
export function codeDigest(tree: string, files: string[]): string {
  return sha256([...new Set(files)].sort().map((f) => `${f}\n${sha256(readText(join(tree, f)).replace(/\r\n/g, "\n"))}`).join("\n"));
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededRandom(seed: string, salt: string): () => number {
  return mulberry32(parseInt(sha256(seed + ":" + salt).slice(0, 8), 16));
}

// A clamp guard such as `if (n < 0) return 0;` or `if n > 100: n = 100` behaves the same with its
// boundary flipped: at the bound, the branch gives the value the code would have kept anyway. Such a
// mutant is equivalent, so no test can catch it.
export function equivalentBoundary(lines: string[], i: number): boolean {
  const line = lines[i];
  const m = line.match(/\b(?:if|elif|while)\s*\(?\s*([\w.$]+)\s*(?:<=|>=|<|>)\s*(-?[\w.$]+)\s*(:|\)?\s*\{?)\s*(.*)$/);
  if (!m) return false;
  const [, left, bound, , rest] = m;
  let body = rest.replace(/[;}]\s*$/, "").trim();
  for (let j = i + 1; !body && j < lines.length && j <= i + 2; j++) body = lines[j].trim().replace(/^\{\s*/, "").replace(/;?\s*\}?\s*$/, "").trim();
  const ret = body.match(/^return\s+(-?[\w.$]+)$/);
  if (ret) return ret[1] === bound;
  const set = body.match(/^([\w.$]+)\s*=\s*(-?[\w.$]+)$/);
  return Boolean(set && set[1] === left && set[2] === bound);
}

const COMPARE: Record<string, (a: number, b: number) => boolean> = { "<": (a, b) => a < b, "<=": (a, b) => a <= b, ">": (a, b) => a > b, ">=": (a, b) => a >= b, "==": (a, b) => a === b, "===": (a, b) => a === b, "!=": (a, b) => a !== b, "!==": (a, b) => a !== b };
const FLIPPED: Record<string, string> = { "<": ">", "<=": ">=", ">": "<", ">=": "<=" };

// A constant changed from C to C + 1 where it is a variable's whole value in one branch (the
// variable itself, a `|| C`, `?? C` or `or C` fallback, or an arm of a conditional), and every other
// mention of the variable in the file compares it with a number that C and C + 1 fall on the same
// side of. `const seen = counts.get(key) || 0` used only as `seen > 2` is one: no test can tell 0
// from 1 there. Any other use, a reassignment or a mention in a comment, keeps the fault.
export function equivalentConstant(lines: string[], i: number, before: string, after: string): boolean {
  const decl = before.match(/^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?![=>])\s*(.*)$/);
  if (!decl) return false;
  const [, name, rhs] = decl;
  let at = 0;
  while (at < before.length && before[at] === after[at]) at++;
  const num = before.slice(at).match(/^\d+/);
  if (!num || at < before.length - rhs.length) return false;
  const c = Number(num[0]);
  const pre = before.slice(before.length - rhs.length, at).trimEnd();
  const post = before.slice(at + num[0].length).trim().replace(/;$/, "").trim();
  if (!(pre === "" || /(\|\||\?\?|\bor|\?|:|\belse)$/.test(pre)) || !(post === "" || /^(:|if\b|else\b)/.test(post))) return false;
  const esc = name.replace(/\$/g, "\\$");
  const mention = new RegExp(`(?<![\\w$.])${esc}(?![\\w$])`, "g");
  const cmp = new RegExp(`^(?:(?<![\\w$.])${esc}\\s*(===|!==|==|!=|<=|>=|<|>)\\s*(-?\\d+(?:\\.\\d+)?)(?![\\w.])|(-?\\d+(?:\\.\\d+)?)\\s*(===|!==|==|!=|<=|>=|<|>)\\s*${esc}(?![\\w$]))`);
  let uses = 0;
  for (let j = 0; j < lines.length; j++) {
    if (j === i) continue;
    for (const m of lines[j].matchAll(mention)) {
      const from = lines[j].slice(m.index!);
      const back = lines[j].slice(0, m.index!).match(/(-?\d+(?:\.\d+)?)\s*(===|!==|==|!=|<=|>=|<|>)\s*$/);
      const fwd = from.match(cmp);
      let op: string;
      let k: number;
      if (fwd?.[1]) [op, k] = [fwd[1], Number(fwd[2])];
      else if (back) [op, k] = [FLIPPED[back[2]] ?? back[2], Number(back[1])];
      else return false;
      if (COMPARE[op](c, k) !== COMPARE[op](c + 1, k)) return false;
      uses++;
    }
  }
  return uses > 0;
}

export function allSites(tree: string, files: string[], lang: Language): Site[] {
  const sites: Site[] = [];
  // A language without hooks of its own for sites or quoting gets the C-like rules.
  const hooks = hooksFor(lang);
  const quote = (text: string) => hooks?.quoted?.(text) ?? quotedLines(text, "ts");
  const onLine = (line: string) => hooks?.sites?.(line) ?? sitesForLine(line, "ts");
  for (const file of files) {
    const text = readText(join(tree, file));
    const quoted = quote(text);
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (quoted.has(i)) return;
      for (const s of onLine(line)) {
        if (s.operator === "boundary_flip" && equivalentBoundary(lines, i)) continue;
        if (s.operator === "change_constant" && equivalentConstant(lines, i, s.before, s.after)) continue;
        sites.push({ file, line: i + 1, ...s });
      }
    });
  }
  return sites;
}

// One high-signal sentinel site per source file, used to verify whether tests truly reach a file.
export function sentinelSitesForFiles(tree: string, files: readonly string[], lang: Language): Site[] {
  const out: Site[] = [];
  for (const file of files) {
    const chosen = pickSentinelSite(allSites(tree, [file], lang));
    if (chosen) out.push({ ...chosen, stratum: fileStratum(file) });
  }
  return out;
}

// A fault's identity: its file, its line with whitespace normalised, and its operator. The line's
// number isn't part of it, so a fault keeps its identity when code above it moves.
export function faultId(site: Pick<Site, "file" | "before" | "operator">): string {
  return sha256(`${site.file}\n${site.before.trim().replace(/\s+/g, " ")}\n${site.operator}`).slice(0, 16);
}

export const FRESH_SALT_FRACTION = 0.25;

// Per-audit CSPRNG salt for the 25% fresh-salt slice.
export function freshFaultSalt(): string {
  return randomBytes(16).toString("hex");
}

// How many faults out of `total` belong to the fresh-salt slice.
export function freshSliceCount(total: number, fraction = FRESH_SALT_FRACTION): number {
  if (total <= 0 || fraction <= 0) return 0;
  if (fraction >= 1) return total;
  const raw = Math.round(total * fraction);
  return Math.min(total, total >= 4 ? Math.max(1, raw) : Math.floor(total * fraction));
}

export interface PickOptions {
  // "fault" (from 2026-12-beta): each fault is ranked by its own identity, so editing a test, or code
  // in another file, never redraws it. Without it, the whole pick is keyed on every file's digest.
  identity?: "fault";
  // Fault ids an earlier sealed audit planted, replanted first where the same fault still exists.
  prior?: string[];
  // Fault ids never to pick: ones an earlier sealed report named as missed that `prior` doesn't replant.
  exclude?: string[];
  // Proportional stratified sampling across route/handler/auth/DB/general strata (D4=B). Defaults to true.
  stratify?: boolean;
  // Fresh per-run salt reserving `freshFraction` (default 25%) of new faults outside the fixed panel.
  freshSalt?: string;
  // Fraction of new faults reserved for the fresh-salt slice (default 0.25).
  freshFraction?: number;
  // Target execution platform/arch (e.g. "linux" inside Docker containers even on macOS hosts).
  platform?: string;
  arch?: string;
  // Discovered child component directories to exclude when planting faults in an enclosing component.
  excludeDirs?: readonly string[];
}

function dedupeByLine(sites: Site[], count: number): Site[] {
  const picked: Site[] = [];
  const usedLines = new Set<string>();
  for (const s of sites) {
    if (picked.length >= count) break;
    const key = `${s.file}:${s.line}`;
    if (usedLines.has(key)) continue;
    usedLines.add(key);
    picked.push(s);
  }
  for (const s of sites) {
    if (picked.length >= count) break;
    if (!picked.includes(s)) picked.push(s);
  }
  return picked;
}

// Interleaves fixed-salt and fresh-salt sites uniformly so even an early batch stop sees ~25% fresh
// faults (e.g., 3 fixed + 1 fresh per 4 faults).
function interleaveSlices(fixed: Site[], fresh: Site[]): Site[] {
  const total = fixed.length + fresh.length;
  if (fresh.length === 0) return fixed;
  if (fixed.length === 0) return fresh;
  const out: Site[] = [];
  let fi = 0;
  let ri = 0;
  for (let i = 0; i < total; i++) {
    const wantFresh = Math.floor(((i + 1) * fresh.length) / total);
    if (ri < fresh.length && (ri < wantFresh || fi >= fixed.length)) {
      out.push(fresh[ri++]);
    } else {
      out.push(fixed[fi++]);
    }
  }
  return out;
}

// The pick depends on the component's code and on `seed`. An empty seed leaves the code alone to
// decide, so the same code always gets the same faults; an eval or a grader passes its own seed to
// get faults the code's own pick didn't plant. When route/handler/auth/DB files are present, D4=B
// stratified sampling represents each boundary stratum proportionally. When `freshSalt` is given,
// 25% of new faults come from a distinct fresh-salt ranking interleaved across batches.
export function chooseSites(repo: string, tree: string, comp: Component, seed: string, count: number, commit = "HEAD", opts: PickOptions = {}): Site[] {
  const target: TargetPlatform | undefined = opts.platform || opts.arch ? { platform: opts.platform, arch: opts.arch } : undefined;
  const files = targetFiles(tree, comp, target, opts.excludeDirs);
  const sites = allSites(tree, files, comp.language);
  if (sites.length === 0 || count <= 0) return [];
  const recency = lastChanged(repo, files, { commit });
  const sortedFiles = [...files].sort((a, b) => (recency.get(b) ?? "").localeCompare(recency.get(a) ?? "") || a.localeCompare(b));
  const recentTier = new Set(sortedFiles.slice(0, Math.max(1, Math.ceil(sortedFiles.length / 2))));
  let shuffled: Site[];
  if (opts.identity === "fault") {
    const rank = (s: Site) => sha256(`${seed}:${comp.id}:${faultId(s)}`);
    shuffled = sites.map((s) => ({ s, k: rank(s) })).sort((a, b) => a.k.localeCompare(b.k) || a.s.line - b.s.line).map((x) => x.s);
  } else {
    const code = codeDigest(tree, [...files, ...testFiles(tree, comp, opts.excludeDirs)]);
    const rand = seededRandom(seed ? `${code}:${seed}` : code, comp.id);
    shuffled = sites.map((s) => ({ s, k: rand() })).sort((a, b) => a.k - b.k).map((x) => x.s);
  }
  const excluded = new Set(opts.exclude ?? []);
  const tiered = [...shuffled.filter((s) => recentTier.has(s.file)), ...shuffled.filter((s) => !recentTier.has(s.file))].filter((s) => !excluded.has(faultId(s)));
  const useStratify = opts.stratify !== false;
  const select = (pool: Site[], n: number) => (useStratify ? stratifySites(pool, n) : dedupeByLine(pool, n));

  const priorPicked: Site[] = [];
  const priorIds = new Set<string>();
  const usedLines = new Set<string>();
  if (opts.prior?.length) {
    const order = new Map(opts.prior.map((id, i) => [id, i]));
    const again = tiered.filter((s) => order.has(faultId(s))).sort((a, b) => order.get(faultId(a))! - order.get(faultId(b))!);
    for (const s of again) {
      if (priorPicked.length >= count) break;
      const key = `${s.file}:${s.line}`;
      if (usedLines.has(key)) continue;
      usedLines.add(key);
      priorPicked.push(s);
      priorIds.add(faultId(s));
    }
    for (const s of again) {
      if (priorPicked.length >= count) break;
      if (!priorPicked.includes(s)) {
        priorPicked.push(s);
        priorIds.add(faultId(s));
      }
    }
  }

  const remainingCount = count - priorPicked.length;
  if (remainingCount <= 0) return priorPicked;
  const freshPoolBase = tiered.filter((s) => !priorIds.has(faultId(s)));

  if (!opts.freshSalt) {
    const newPicked = select(freshPoolBase, remainingCount);
    return [...priorPicked, ...newPicked];
  }

  const fraction = opts.freshFraction ?? FRESH_SALT_FRACTION;
  const wantFresh = freshSliceCount(remainingCount, fraction);
  const wantFixed = remainingCount - wantFresh;
  const fixedPicked = select(freshPoolBase, wantFixed).map((s) => ({ ...s, slice: "fixed" as const, stratum: fileStratum(s.file) }));
  const fixedIds = new Set(fixedPicked.map(faultId));
  const freshRank = (s: Site) => sha256(`${opts.freshSalt}:fresh:${comp.id}:${faultId(s)}`);
  const freshShuffled = freshPoolBase
    .filter((s) => !fixedIds.has(faultId(s)))
    .map((s) => ({ s, k: freshRank(s) }))
    .sort((a, b) => a.k.localeCompare(b.k) || a.s.line - b.s.line)
    .map((x) => x.s);
  const freshTiered = [...freshShuffled.filter((s) => recentTier.has(s.file)), ...freshShuffled.filter((s) => !recentTier.has(s.file))];
  const freshPicked = select(freshTiered, wantFresh).map((s) => ({ ...s, slice: "fresh" as const, stratum: fileStratum(s.file) }));
  const interleaved = interleaveSlices(fixedPicked, freshPicked);
  return [...priorPicked, ...interleaved];
}

export interface FreshSliceSelection {
  sites: Site[];
  freshSalt: string;
  fixedCount: number;
  freshCount: number;
}

// Convenience wrapper that always reserves 25% of new faults for a fresh-salt slice.
export function chooseSitesWithFreshSlice(
  repo: string,
  tree: string,
  comp: Component,
  seed: string,
  count: number,
  commit = "HEAD",
  opts: Omit<PickOptions, "freshSalt"> & { freshSalt?: string } = {},
): FreshSliceSelection {
  const freshSalt = opts.freshSalt ?? freshFaultSalt();
  const sites = chooseSites(repo, tree, comp, seed, count, commit, { ...opts, freshSalt });
  const freshCount = sites.filter((s) => s.slice === "fresh").length;
  const fixedCount = sites.filter((s) => s.slice === "fixed").length;
  return { sites, freshSalt, fixedCount, freshCount };
}

// Up to `maxSites` (default 3) files across distinct directories that the tests import and that can
// receive a type-check canary, ordered by most recently changed first.
export function typeCanarySites(repo: string, tree: string, comp: Component, commit = "HEAD", maxSites = DEFAULT_TYPE_CANARY_DIRS): CanarySite[] {
  const allFiles = targetFiles(tree, comp).filter((f) => typeCanaryLineFor(f) !== null);
  if (allFiles.length === 0) return [];
  // When product source files exist outside top-level `scripts/` (e.g. `typer/` alongside
  // `scripts/docs.py`), keep maintenance scripts out of the multi-directory type-check canary so
  // package-scoped checks like `mypy typer` are not falsely failed on helper scripts.
  const nonScript = allFiles.filter((f) => {
    const rel = comp.path === "." ? f : f.slice(comp.path.length + 1);
    return !/^scripts?\//i.test(rel);
  });
  const files = nonScript.length > 0 ? nonScript : allFiles;
  const recency = lastChanged(repo, files, { commit });
  const ordered = [...files].sort((a, b) => (recency.get(b) ?? "").localeCompare(recency.get(a) ?? "") || a.localeCompare(b));
  return selectDistinctDirSites(ordered, typeCanaryLineFor, maxSites);
}

// The most recently changed file the tests import that a canary line can go in, so the error lands
// in code agents change. The same commit always gets the same file.
export function typeCanarySite(repo: string, tree: string, comp: Component, commit = "HEAD"): CanarySite | null {
  return typeCanarySites(repo, tree, comp, commit, 1)[0] ?? null;
}

// Picks up to `maxSites` (default 1) source files across distinct directories for a lint canary,
// preferring test-covered files and falling back to all component source files when none are covered.
export function lintCanarySites(repo: string, tree: string, comp: Component, commit = "HEAD", maxSites = 1): CanarySite[] {
  const covered = targetFiles(tree, comp);
  const candidates = covered.length > 0 ? covered : sourceFiles(tree, comp);
  const lineFor = (f: string) => lintCanaryLineFor(f, readText(join(tree, f)));
  const eligible = candidates.filter((f) => lineFor(f) !== null);
  if (eligible.length === 0) return [];
  const recency = lastChanged(repo, eligible, { commit });
  const ordered = [...eligible].sort((a, b) => (recency.get(b) ?? "").localeCompare(recency.get(a) ?? "") || a.localeCompare(b));
  return selectDistinctDirSites(ordered, lineFor, maxSites);
}

export function lintCanarySite(repo: string, tree: string, comp: Component, commit = "HEAD"): CanarySite | null {
  return lintCanarySites(repo, tree, comp, commit, 1)[0] ?? null;
}

// A change that can't alter what a file does: a comment line at its end, after one blank line, written
// as a capitalised sentence so the linters a build or test script runs first accept it (xo's
// capitalized-comments, StyleCop's SA1513 and SA1515 with warnings as errors). Null for a file of
// another kind, and for a PHP file that ends by closing its PHP block, where a line after `?>` would
// be printed.
export const CONTROL_COMMENT = "Agent readiness control comment.";
export function withControlComment(file: string, text: string): string | null {
  if (/\.php$/.test(file) && text.trimEnd().endsWith("?>")) return null;
  const marker = /\.(py|rb)$/.test(file) ? "#" : /\.([cm]?[jt]sx?|go|rs|java|kts?|cs|php)$/.test(file) ? "//" : null;
  if (!marker) return null;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const body = text.replace(/(\r?\n)+$/, "");
  return `${body}${body ? eol + eol : ""}${marker} ${CONTROL_COMMENT}${eol}`;
}

export function applySite(text: string, site: Site): string {
  const lines = text.split("\n");
  if (lines[site.line - 1] !== site.before) throw new Error(`Line ${site.line} of ${site.file} changed since the site was chosen`);
  lines[site.line - 1] = site.after;
  return lines.join("\n");
}

// The share of planted faults with a clear result (caught or survived) the tests must catch. The
// 2026 rubrics need every one; a rubric that sets `mutation.killRate` replaces it.
export const DEFAULT_KILL_RATE = 1;

export function killRateOf(mutation: { minForPass?: number; killRate?: number }): number {
  const k = mutation.killRate;
  return typeof k === "number" && k > 0 && k <= 1 ? k : DEFAULT_KILL_RATE;
}

// The sequential estimate (from 2026-12-beta, retuned for 2027-01 / AR-01). Faults are planted in
// batches until the share caught is decided either way, or a cap is reached:
// strong: the one-sided `strongConfidence` Wilson lower bound is at least `strongLow`, and the share
//   caught at least `strongRate`;
// weak: the one-sided `weakConfidence` Wilson upper bound is below `weakHigh`;
// inconclusive otherwise, which leaves the faults condition undetermined, never not met.
export interface EstimateRule {
  batch: number;
  maxDecided: number;
  maxPlanted: number;
  strongConfidence: number;
  strongLow: number;
  strongRate: number;
  weakConfidence: number;
  weakHigh: number;
  // Minimum decided new faults before a strong or weak verdict is allowed; falls back to
  // `minForPass` when unset so 2026-12-beta rubrics behave identically.
  minDecided?: number;
  // When true, verdicts are only decided at whole batch looks (`atLook(decided, rule)`).
  // Off-batch or interrupted stops resolve as `inconclusive`.
  batchOnly?: boolean;
}

// Calibrated AR-01 Q3 rule ready for rubric 2027-01:
// - Tightens the 40–70% grey zone to 50–60% (`strongLow: 0.5`, `weakHigh: 0.6`, `strongRate: 0.65`)
// - Requires at least 2 full batches (`minDecided: 10`), eliminating 5-mutant random-seed swings
// - Enforces batch-only stops (`batchOnly: true`) so interrupted/off-batch runs resolve inconclusive
// - Exact multi-look OC: P(strong|40%) = 0.5%, P(strong|50%) = 4.7%, P(weak|60%) = 6.2%,
//   P(weak|80%) < 0.1%, P(strong|80%) = 95.3%, mean 11.6–16.1 faults on clear suites.
export const AR01_Q3_ESTIMATE_RULE: EstimateRule = {
  batch: 5,
  minDecided: 10,
  maxDecided: 30,
  maxPlanted: 40,
  strongConfidence: 0.975,
  strongLow: 0.5,
  strongRate: 0.65,
  weakConfidence: 0.975,
  weakHigh: 0.6,
  batchOnly: true,
};

export const AR01_Q3_MIN_FOR_PASS = 10;

export function estimateRule(mutation: { estimate?: EstimateRule }): EstimateRule | null {
  return mutation.estimate ?? null;
}

// The standard normal quantile (Acklam's rational approximation, relative error below 1.2e-9).
export function normalQuantile(p: number): number {
  const a = [-39.69683028665376, 220.9460984245205, -275.928510446969, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155288572];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lo = 0.02425;
  if (p < lo) {
    const q = Math.sqrt(-2 * Math.log(p));
    return (((((c[0] * q + c[1]) * q + c[2]) * q + c[3]) * q + c[4]) * q + c[5]) / ((((d[0] * q + d[1]) * q + d[2]) * q + d[3]) * q + 1);
  }
  if (p > 1 - lo) return -normalQuantile(1 - p);
  const q = p - 0.5;
  const r = q * q;
  return ((((((a[0] * r + a[1]) * r + a[2]) * r + a[3]) * r + a[4]) * r + a[5]) * q) / (((((b[0] * r + b[1]) * r + b[2]) * r + b[3]) * r + b[4]) * r + 1);
}

// One side of the Wilson score interval for k successes in n, at a one-sided confidence.
export function wilsonBound(k: number, n: number, confidence: number, side: "low" | "high"): number {
  if (n === 0) return side === "low" ? 0 : 1;
  const z = normalQuantile(confidence);
  const p = k / n;
  const centre = p + (z * z) / (2 * n);
  const half = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n));
  const bound = (side === "low" ? centre - half : centre + half) / (1 + (z * z) / n);
  return Math.min(1, Math.max(0, bound));
}

export interface MissedFaultSite {
  faultId: string;
  file: string;
  line: number;
  operator: string;
  firstSeenAudit?: string;
  persistedAudits: number;
  status: "persisted" | "new_miss";
}

export interface PersistentMissedResult {
  persistent: MissedFaultSite[];
  resolved: string[];
  retired: string[];
}

export interface SaltSliceCounts {
  planted: number;
  decided: number;
  caught: number;
  rate: number;
}

export interface FreshSaltSlice {
  salt?: string;
  fraction: number;
  fixed: SaltSliceCounts;
  fresh: SaltSliceCounts;
}

export interface PanelOverfittingWarning {
  detected: boolean;
  fixedRate: number;
  freshRate: number;
  gap: number;
  lowerBoundGap: number;
  fixedDecided: number;
  freshDecided: number;
  message: string;
}

export interface SourceFileReach {
  // Distinct source files where at least one sentinel/planted fault was caught (tests failed).
  reached: number;
  // Distinct source files where at least one fault was planted/attempted.
  planted: number;
  // Distinct source files imported/covered by tests, when known.
  covered?: number;
  // Total plantable source files in the component.
  total: number;
  // Fraction of total source files verified as reached (reached / total).
  rate: number;
  reachedFiles: string[];
  unreachedPlantedFiles: string[];
  summary: string;
}

export interface CalibratedFaultEstimate extends FaultEstimate {
  offBatchStop?: boolean;
  persistentMissed?: MissedFaultSite[];
  freshSalt?: FreshSaltSlice;
  panelOverfitting?: PanelOverfittingWarning;
  reach?: SourceFileReach;
}

// `caught` and `decided` count only faults no sealed audit planted before. Faults planted again from
// the last audit are reported beside the estimate (`carried`, `carriedCaught`) and never move it: the
// sealed report names the lines of missed ones, so tests written against those lines alone would
// otherwise turn a weak suite strong.
export function faultEstimate(caught: number, decided: number, rule: EstimateRule, minForPass: number, planted = decided, carried = 0, carriedCaught = 0): CalibratedFaultEstimate {
  const low = wilsonBound(caught, decided, rule.strongConfidence, "low");
  const high = wilsonBound(caught, decided, rule.weakConfidence, "high");
  const rate = decided ? caught / decided : 0;
  const floor = Math.max(minForPass, rule.minDecided ?? 0);
  const offBatch = Boolean(rule.batchOnly) && !atLook(decided, rule);
  const verdict = decided < floor || offBatch ? "inconclusive" : low >= rule.strongLow - 1e-12 && rate >= rule.strongRate - 1e-12 ? "strong" : high < rule.weakHigh ? "weak" : "inconclusive";
  return { planted, decided, caught, rate, low, high, verdict, carried, carriedCaught, ...(offBatch && decided > 0 ? { offBatchStop: true } : {}) };
}

// Builds a CalibratedFaultEstimate enriched with persistent missed sites, fresh-salt slice
// diagnostics, panel-overfitting warning, and sentinel-verified source-file reach.
export function calibratedFaultEstimate(opts: {
  caught: number;
  decided: number;
  rule: EstimateRule;
  minForPass: number;
  planted?: number;
  carried?: number;
  carriedCaught?: number;
  persistentMissed?: MissedFaultSite[];
  freshSalt?: FreshSaltSlice;
  reach?: SourceFileReach;
}): CalibratedFaultEstimate {
  const base = faultEstimate(opts.caught, opts.decided, opts.rule, opts.minForPass, opts.planted ?? opts.decided, opts.carried ?? 0, opts.carriedCaught ?? 0);
  const overfitting = opts.freshSalt ? detectPanelOverfitting(opts.freshSalt.fixed, opts.freshSalt.fresh) : undefined;
  return {
    ...base,
    ...(opts.persistentMissed?.length ? { persistentMissed: opts.persistentMissed } : {}),
    ...(opts.freshSalt ? { freshSalt: opts.freshSalt } : {}),
    ...(overfitting ? { panelOverfitting: overfitting } : {}),
    ...(opts.reach ? { reach: opts.reach } : {}),
  };
}

// Whether to plant another batch: the estimate is still open and neither cap is reached.
// Under `batchOnly`, never stops early off a whole batch look.
export function keepPlanting(est: FaultEstimate, rule: EstimateRule): boolean {
  if (est.decided >= rule.maxDecided || est.planted >= rule.maxPlanted) return false;
  if (rule.batchOnly && !atLook(est.decided, rule)) return true;
  return est.verdict === "inconclusive";
}

// The looks fall at whole batches of decided new faults, the points the rule's error rates were set at.
export function atLook(decided: number, rule: EstimateRule): boolean {
  return decided > 0 && decided % rule.batch === 0;
}

// Exact multi-look operating characteristics (absorbing Markov chain over batch looks) for a true
// per-fault catch probability `p`.
export function estimateOperatingCharacteristics(
  p: number,
  rule: EstimateRule,
  minForPass = rule.minDecided ?? 3,
): { strong: number; weak: number; inconclusive: number; meanDecided: number } {
  const out = { strong: 0, weak: 0, inconclusive: 0, meanDecided: 0 };
  let open = new Map<number, number>([[0, 1]]);
  for (let n = rule.batch; open.size > 0 && n <= rule.maxDecided; n += rule.batch) {
    const after = new Map<number, number>();
    for (const [k, pk] of open) {
      for (let j = 0; j <= rule.batch; j++) {
        let choose = 1;
        for (let i = 0; i < j; i++) choose = (choose * (rule.batch - i)) / (i + 1);
        after.set(k + j, (after.get(k + j) ?? 0) + pk * choose * p ** j * (1 - p) ** (rule.batch - j));
      }
    }
    open = new Map();
    for (const [k, pk] of after) {
      const est = faultEstimate(k, n, rule, minForPass, n);
      if (keepPlanting(est, rule)) open.set(k, pk);
      else {
        out[est.verdict] += pk;
        out.meanDecided += pk * n;
      }
    }
  }
  return out;
}

// Extracts structured MissedFaultSite entries from surviving mutants of an audit.
export function missedSitesFromMutants(
  mutants: ReadonlyArray<Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before" | "result">>,
  auditId?: string,
): MissedFaultSite[] {
  const seen = new Set<string>();
  const out: MissedFaultSite[] = [];
  for (const m of mutants) {
    if (m.result !== "survived" || !m.file || !m.operator || m.line === undefined) continue;
    const id = m.faultId ?? (m.before !== undefined ? faultId({ file: m.file, before: m.before, operator: m.operator }) : `${m.file}:${m.line}:${m.operator}`);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      faultId: id,
      file: m.file,
      line: m.line,
      operator: m.operator,
      ...(auditId ? { firstSeenAudit: auditId } : {}),
      persistedAudits: 1,
      status: "new_miss",
    });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.operator.localeCompare(b.operator));
}

// Reconciles previously missed fault sites with the current audit's mutants and source tree so
// roadmap state retains persistent missed sites across re-audits instead of dropping them when a
// smaller re-sample passes. A site leaves the list only when caught or removed from current source.
export function reconcilePersistentMissedSites(opts: {
  prior: readonly MissedFaultSite[];
  currentMutants: ReadonlyArray<Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before" | "result">>;
  currentSites?: readonly Site[];
  auditId?: string;
}): PersistentMissedResult {
  const idOf = (m: Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before">): string | null => {
    if (m.faultId) return m.faultId;
    if (m.file && m.operator && m.before !== undefined) return faultId({ file: m.file, before: m.before, operator: m.operator });
    return null;
  };
  const currentById = new Map<string, Site>();
  if (opts.currentSites) {
    for (const s of opts.currentSites) currentById.set(faultId(s), s);
  }
  const caughtIds = new Set<string>();
  const survivedIds = new Map<string, Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before" | "result">>();
  for (const m of opts.currentMutants) {
    const id = idOf(m);
    if (!id) continue;
    if (m.result === "caught") caughtIds.add(id);
    else if (m.result === "survived") survivedIds.set(id, m);
  }

  const persistent: MissedFaultSite[] = [];
  const resolved: string[] = [];
  const retired: string[] = [];
  const handled = new Set<string>();

  for (const prev of opts.prior) {
    if (handled.has(prev.faultId)) continue;
    handled.add(prev.faultId);
    if (caughtIds.has(prev.faultId)) {
      resolved.push(prev.faultId);
      continue;
    }
    const stillPresent = opts.currentSites ? currentById.get(prev.faultId) : undefined;
    if (opts.currentSites && !stillPresent && !survivedIds.has(prev.faultId)) {
      retired.push(prev.faultId);
      continue;
    }
    const survivedAgain = survivedIds.get(prev.faultId);
    persistent.push({
      faultId: prev.faultId,
      file: stillPresent?.file ?? survivedAgain?.file ?? prev.file,
      line: stillPresent?.line ?? survivedAgain?.line ?? prev.line,
      operator: stillPresent?.operator ?? survivedAgain?.operator ?? prev.operator,
      ...(prev.firstSeenAudit ? { firstSeenAudit: prev.firstSeenAudit } : {}),
      persistedAudits: prev.persistedAudits + (survivedAgain ? 1 : 0),
      status: "persisted",
    });
  }

  for (const [id, m] of survivedIds) {
    if (handled.has(id)) continue;
    if (!m.file || !m.operator || m.line === undefined) continue;
    handled.add(id);
    persistent.push({
      faultId: id,
      file: m.file,
      line: m.line,
      operator: m.operator,
      ...(opts.auditId ? { firstSeenAudit: opts.auditId } : {}),
      persistedAudits: 1,
      status: "new_miss",
    });
  }

  persistent.sort((a, b) => b.persistedAudits - a.persistedAudits || a.file.localeCompare(b.file) || a.line - b.line || a.operator.localeCompare(b.operator));
  return { persistent, resolved, retired };
}

function sliceCounts(list: ReadonlyArray<{ result: Mutant["result"] }>): SaltSliceCounts {
  const planted = list.filter((m) => m.result !== "not_run").length;
  const decided = list.filter((m) => m.result === "caught" || m.result === "survived").length;
  const caught = list.filter((m) => m.result === "caught").length;
  return { planted, decided, caught, rate: decided ? caught / decided : 0 };
}

export function summarizeSaltSlices(
  mutants: ReadonlyArray<{ slice?: "fixed" | "fresh"; result: Mutant["result"] }>,
  salt?: string,
  fraction = FRESH_SALT_FRACTION,
): FreshSaltSlice {
  const fixed = sliceCounts(mutants.filter((m) => m.slice !== "fresh"));
  const fresh = sliceCounts(mutants.filter((m) => m.slice === "fresh"));
  return { ...(salt ? { salt } : {}), fraction, fixed, fresh };
}

// Emits a structured overfitting warning when the deterministic fixed-salt panel materially
// outperforms the 25% fresh-salt slice (Newcombe-Wilson one-sided lower bound on fixed - fresh > 0
// and observed gap >= minGap).
export function detectPanelOverfitting(
  fixed: { caught: number; decided: number },
  fresh: { caught: number; decided: number },
  opts: { minGap?: number; confidence?: number; minFixedDecided?: number; minFreshDecided?: number } = {},
): PanelOverfittingWarning {
  const minGap = opts.minGap ?? 0.25;
  const confidence = opts.confidence ?? 0.9;
  const minFixed = opts.minFixedDecided ?? 4;
  const minFresh = opts.minFreshDecided ?? 3;
  const fixedRate = fixed.decided ? fixed.caught / fixed.decided : 0;
  const freshRate = fresh.decided ? fresh.caught / fresh.decided : 0;
  const gap = fixedRate - freshRate;
  const l1 = wilsonBound(fixed.caught, fixed.decided, confidence, "low");
  const u2 = wilsonBound(fresh.caught, fresh.decided, confidence, "high");
  const lowerBoundGap = gap - Math.sqrt((fixedRate - l1) ** 2 + (u2 - freshRate) ** 2);
  const enoughData = fixed.decided >= minFixed && fresh.decided >= minFresh;
  const detected = enoughData && gap >= minGap - 1e-12 && lowerBoundGap > 0;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const message = detected
    ? `possible panel overfitting: fixed-salt panel caught ${fixed.caught}/${fixed.decided} (${pct(fixedRate)}) vs ${fresh.caught}/${fresh.decided} (${pct(freshRate)}) on the fresh-salt slice (${Math.round(gap * 100)}pp gap)`
    : "";
  return {
    detected,
    fixedRate,
    freshRate,
    gap,
    lowerBoundGap,
    fixedDecided: fixed.decided,
    freshDecided: fresh.decided,
    message,
  };
}

// Computes source-file fault reach. A source file counts as reached ONLY after at least one
// sentinel or planted fault in that file is actually caught (fails tests), never merely touched.
export function sourceFileReach(
  allSourceFiles: readonly string[],
  mutants: ReadonlyArray<Pick<Mutant, "file" | "result">>,
  coveredFiles?: readonly string[],
): SourceFileReach {
  const plantedSet = new Set<string>();
  const reachedSet = new Set<string>();
  for (const m of mutants) {
    if (!m.file || m.result === "not_run") continue;
    plantedSet.add(m.file);
    if (m.result === "caught") reachedSet.add(m.file);
  }
  const totalSet = new Set<string>([...allSourceFiles, ...plantedSet]);
  const total = totalSet.size;
  const planted = plantedSet.size;
  const reached = reachedSet.size;
  const reachedFiles = [...reachedSet].sort();
  const unreachedPlantedFiles = [...plantedSet].filter((f) => !reachedSet.has(f)).sort();
  const rate = total > 0 ? reached / total : 0;
  const summary = `faults planted in ${planted} of ${total} source ${total === 1 ? "file" : "files"} (${reached} of ${total} verified reached by caught faults)`;
  return {
    reached,
    planted,
    ...(coveredFiles ? { covered: new Set(coveredFiles).size } : {}),
    total,
    rate,
    reachedFiles,
    unreachedPlantedFiles,
    summary,
  };
}

// How many of the last audit's missed faults may be planted again. They don't count toward the
// estimate, so they are extra runs; one batch shows whether those misses are now caught.
export function carriedCap(rule: EstimateRule): number {
  return rule.batch;
}

// The fault check's result from its counts: not_run when too few faults gave a clear result.
export function faultsVerdict(caught: number, counted: number, mutation: { minForPass: number; killRate?: number }): "pass" | "fail" | "not_run" {
  if (counted < mutation.minForPass) return "not_run";
  return caught >= Math.ceil(killRateOf(mutation) * counted - 1e-9) ? "pass" : "fail";
}
