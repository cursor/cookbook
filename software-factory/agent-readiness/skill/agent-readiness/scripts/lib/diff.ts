import { basename } from "node:path";
import { CONFIG_FILE } from "./config.ts";
import { LANGUAGES, notCheckedFor } from "./languages/index.ts";
import { isNonProductPath, isTestFile as isCanonicalTestFile } from "./languages/test-paths.ts";
import { PRODUCT_SOURCE_EXT, findInlineSuppressions, hasGeneratedHeader, isGeneratedPath } from "./patterns.ts";
import { POLICY_FILE, parsePolicyText } from "./policy.ts";
import type { Audit, HistoryLine, Language } from "./types.ts";
import { git, ownSkillPath } from "./util.ts";
import { WAIVER_FILE } from "./waivers.ts";

export interface AssertionRemoval {
  path: string;
  removed: number;
  added: number;
  netRemoved: number;
}

export interface AllowlistedWeakening {
  skipMarkers: { path: string; text: string; matchedTag: string }[];
  deletedTestFiles: string[];
  assertionRemovalPaths: string[];
}

export interface WeakeningAllowlist {
  // Tag strings (for example from policy.json `sandboxSkipTags`) that justify a skip marker.
  skipTags?: string[];
  // Repo-relative test paths explicitly allowlisted for deletion.
  deletedTestFiles?: string[];
  // Repo-relative test paths explicitly allowlisted for test edits / assertion refactors.
  testPaths?: string[];
}

export interface WeakeningOptions {
  allowlist?: WeakeningAllowlist;
  // When true, merges `sandboxSkipTags` from `.agent-readiness/policy.json` at `toCommit` into the allowlist.
  loadPolicyAllowlist?: boolean;
}

export interface Weakening {
  changedTestFiles: { path: string; added: number; removed: number }[];
  deletedTestFiles: string[];
  removedTestCases: number;
  removedAssertions: number;
  assertionRemovals: AssertionRemoval[];
  newSkipMarkers: { path: string; text: string }[];
  // Informational regression signal: net-new inline lint/type suppressions added in non-test product code.
  newSuppressions: { path: string; kind: string; text: string }[];
  ciChanged: string[];
  lockfileChanged: string[];
  // The committed waivers, command config, and policy.json: a change to any of them can raise a
  // level without a test changing, and anyone who commits can write them, the agent included.
  auditFilesChanged: string[];
  policyChanged: boolean;
  allowlisted: AllowlistedWeakening;
  // The audited components' languages whose skip markers and test cases this check has no rule for.
  notChecked: string[];
  comparable: boolean;
}

const CI_FILE = /^\.github\/workflows\/|^\.gitlab-ci\.yml$|^\.circleci\/|^\.buildkite\/|^origin\.ci\.ts$/;
const NON_PRODUCT_DIFF_DIR = /(^|\/)(?:node_modules|dist|build|vendor|fixtures?|testdata|bin|obj|target|\.git|examples?|samples?|demos?|codelabs?|docs?(?:[-._]v?\d+)?|documentation|website)\//i;

// Resolves `git diff --numstat` rename syntax (`src/{a.ts => b.ts}` or `old.ts => new.ts`) to its source and destination paths.
export function parseNumstatPaths(raw: string): { oldPath: string; newPath: string } {
  const clean = (s: string) => s.replace(/\/+/g, "/").replace(/^\/+/, "");
  const braced = raw.match(/^(.*)\{([^{}]*?) => ([^{}]*?)\}(.*)$/);
  if (braced) {
    return { oldPath: clean(`${braced[1]}${braced[2]}${braced[4]}`), newPath: clean(`${braced[1]}${braced[3]}${braced[4]}`) };
  }
  if (raw.includes(" => ")) {
    const [a, b] = raw.split(" => ");
    return { oldPath: clean(a), newPath: clean(b) };
  }
  return { oldPath: clean(raw), newPath: clean(raw) };
}

export function parseNumstatPath(raw: string): string {
  return parseNumstatPaths(raw).newPath;
}

// Each language file's rules for weakened tests; a language with none isn't checked.
const isTestFile = (path: string) => LANGUAGES.some((l) => l.checks.weakening.isTest?.(path));
const MARKERS = LANGUAGES.flatMap((l) => (l.checks.weakening.markers ? [l.checks.weakening.markers] : []));
// Additional cross-runner skip/focus markers (`.only`, `fit`, `fdescribe`, `t.Skip`, `#[ignore]`, `@Disabled`).
const EXTRA_SKIP_MARKER =
  /\b(?:fit|fdescribe|ftest)\s*\(|\.(?:skip|only|todo)\s*\(|\bt\.Skip(?:f|Now)?\s*\(|#\[ignore(?:\s*=|\s*\()?|@(?:Disabled|Ignore)\b|\[(?:Fact|Theory)\s*\([^\]]*\bSkip\s*=/;
const skipMarker = (line: string) => MARKERS.some((m) => m.skip.test(line)) || EXTRA_SKIP_MARKER.test(line);
const testCase = (line: string) => MARKERS.some((m) => m.testCase.test(line));
const LOCKFILES = new Set(LANGUAGES.flatMap((l) => l.checks.lockfiles.diff ?? []));

// Cross-language assertion statements/calls inside test files.
const ASSERTION_LINE =
  /\b(?:assert(?:\.\w+|Equal|NotEqual|True|False|Throws|Rejects|Raises|AlmostEqual|In|NotIn|IsNone|IsNotNone|That)?\s*\(|assert\s+\S|assert(?:_eq|_ne)?!\s*\(|expect\s*\(|Assert\.\w+\s*\(|Assertions\.\w+\s*\(|t\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(|require\.\w+\s*\(|assert_\w+\s*\(|should\b|refute\b)/;

const COMMENT_ONLY = /^\s*(?:\/\/|#|\/\*|\*|--)/;

function isAssertionLine(line: string): boolean {
  if (COMMENT_ONLY.test(line)) return false;
  return ASSERTION_LINE.test(line);
}

function matchedSkipTag(line: string, tags: readonly string[]): string | null {
  const lower = line.toLowerCase();
  for (const tag of tags) {
    const clean = tag.trim();
    if (!clean) continue;
    const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (new RegExp(`(^|[^\\w-])${escaped}([^\\w-]|$)`, "i").test(lower)) return clean;
  }
  return null;
}

function loadPolicySkipTags(repo: string, commit: string): string[] {
  const r = git(["show", `${commit}:${POLICY_FILE}`], repo);
  if (!r.ok || !r.stdout.trim()) return [];
  const loaded = parsePolicyText(r.stdout);
  if (!loaded.policy) return [];
  const tags = new Set<string>(loaded.policy.sandboxSkipTags ?? []);
  for (const comp of Object.values(loaded.policy.components ?? {})) {
    for (const t of comp.sandboxSkipTags ?? []) tags.add(t);
  }
  return [...tags];
}

export function weakening(
  repo: string,
  fromCommit: string,
  toCommit: string,
  languages: Language[] = [],
  opts: WeakeningOptions = {},
): Weakening {
  const empty: Weakening = {
    changedTestFiles: [],
    deletedTestFiles: [],
    removedTestCases: 0,
    removedAssertions: 0,
    assertionRemovals: [],
    newSkipMarkers: [],
    newSuppressions: [],
    ciChanged: [],
    lockfileChanged: [],
    auditFilesChanged: [],
    policyChanged: false,
    allowlisted: { skipMarkers: [], deletedTestFiles: [], assertionRemovalPaths: [] },
    notChecked: notCheckedFor("weakening.markers", languages),
    comparable: true,
  };
  if (fromCommit === toCommit) return empty;
  const ok = git(["cat-file", "-e", `${fromCommit}^{commit}`], repo).ok && git(["cat-file", "-e", `${toCommit}^{commit}`], repo).ok;
  if (!ok) return { ...empty, comparable: false };

  const skipTags = [
    ...(opts.allowlist?.skipTags ?? []),
    ...(opts.loadPolicyAllowlist ? loadPolicySkipTags(repo, toCommit) : []),
  ];
  const allowDeleted = new Set([...(opts.allowlist?.deletedTestFiles ?? []), ...(opts.allowlist?.testPaths ?? [])]);
  const allowPaths = new Set(opts.allowlist?.testPaths ?? []);

  const changedProductPaths = new Set<string>();
  const numstat = git(["diff", "--numstat", fromCommit, toCommit], repo).stdout.split("\n").filter(Boolean);
  for (const line of numstat) {
    const [a, r, rawPath] = line.split("\t");
    if (!rawPath) continue;
    const { oldPath, newPath: path } = parseNumstatPaths(rawPath);
    const isTest = isTestFile(path) || isCanonicalTestFile(path);
    if (isTestFile(path)) empty.changedTestFiles.push({ path, added: Number(a) || 0, removed: Number(r) || 0 });
    if (!isTest && PRODUCT_SOURCE_EXT.test(path) && !isNonProductPath(path) && !NON_PRODUCT_DIFF_DIR.test(path) && !isGeneratedPath(path) && !ownSkillPath(path)) {
      changedProductPaths.add(path);
      if (oldPath !== path) changedProductPaths.add(oldPath);
    }
    if (CI_FILE.test(path)) empty.ciChanged.push(path);
    if (LOCKFILES.has(basename(path))) empty.lockfileChanged.push(path);
    if (path === WAIVER_FILE || path === CONFIG_FILE || path === POLICY_FILE) {
      empty.auditFilesChanged.push(path);
      if (path === POLICY_FILE) empty.policyChanged = true;
    }
  }

  const allDeletedTests = git(["diff", "--name-only", "--diff-filter=D", fromCommit, toCommit], repo)
    .stdout.split("\n")
    .filter((p) => p && isTestFile(p));
  for (const p of allDeletedTests) {
    if (allowDeleted.has(p)) empty.allowlisted.deletedTestFiles.push(p);
    else empty.deletedTestFiles.push(p);
  }

  const deletedSet = new Set(allDeletedTests);
  const testPaths = empty.changedTestFiles.map((f) => f.path).filter((p) => !allowDeleted.has(p));
  if (testPaths.length) {
    const patch = git(["diff", "-U0", fromCommit, toCommit, "--", ...testPaths], repo).stdout;
    let current = "";
    let currentDeleted = false;
    let addedCases = 0;
    let removedCases = 0;
    const assertCounts = new Map<string, { added: number; removed: number }>();
    const bumpAssert = (file: string, kind: "added" | "removed") => {
      if (!file || currentDeleted) return;
      const cur = assertCounts.get(file) ?? { added: 0, removed: 0 };
      cur[kind]++;
      assertCounts.set(file, cur);
    };

    for (const line of patch.split("\n")) {
      if (line.startsWith("--- a/")) {
        current = line.slice(6);
        currentDeleted = deletedSet.has(current);
      } else if (line.startsWith("+++ ")) {
        if (line === "+++ /dev/null") {
          currentDeleted = true;
        } else if (line.startsWith("+++ b/")) {
          current = line.slice(6);
          currentDeleted = false;
        }
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        const body = line.slice(1);
        if (skipMarker(body)) {
          const text = body.trim().slice(0, 120);
          const tag = matchedSkipTag(body, skipTags);
          if (tag) {
            empty.allowlisted.skipMarkers.push({ path: current, text, matchedTag: tag });
            // An allowlisted skip wrapper (e.g. test.skip("... [tag]")) replaces a test case rather than deleting it.
            addedCases++;
          } else if (allowPaths.has(current)) {
            empty.allowlisted.skipMarkers.push({ path: current, text, matchedTag: current });
            addedCases++;
          } else {
            empty.newSkipMarkers.push({ path: current, text });
          }
        }
        if (testCase(body)) addedCases++;
        if (isAssertionLine(body)) bumpAssert(current, "added");
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        const body = line.slice(1);
        if (testCase(body)) removedCases++;
        if (isAssertionLine(body)) bumpAssert(current, "removed");
      }
    }

    empty.removedTestCases = Math.max(0, removedCases - addedCases);
    for (const [path, counts] of assertCounts) {
      const netRemoved = Math.max(0, counts.removed - counts.added);
      if (netRemoved <= 0) continue;
      if (allowPaths.has(path)) {
        empty.allowlisted.assertionRemovalPaths.push(path);
      } else {
        empty.assertionRemovals.push({ path, removed: counts.removed, added: counts.added, netRemoved });
        empty.removedAssertions += netRemoved;
      }
    }
    empty.assertionRemovals.sort((a, b) => a.path.localeCompare(b.path));
  }

  if (changedProductPaths.size) {
    const patch = git(["diff", "-U0", "-M", fromCommit, toCommit, "--", ...changedProductPaths], repo).stdout;
    let current = "";
    let currentDeleted = false;
    const addedByFile = new Map<string, { kind: string; text: string }[]>();
    const removedKindCountByFile = new Map<string, Map<string, number>>();
    for (const line of patch.split("\n")) {
      if (line.startsWith("--- a/")) {
        current = line.slice(6);
        currentDeleted = false;
      } else if (line.startsWith("+++ ")) {
        if (line === "+++ /dev/null") {
          currentDeleted = true;
        } else if (line.startsWith("+++ b/")) {
          current = line.slice(6);
          currentDeleted = false;
        }
      } else if (line.startsWith("+") && !line.startsWith("+++") && current && !currentDeleted) {
        for (const hit of findInlineSuppressions(line.slice(1), current)) {
          addedByFile.set(current, [...(addedByFile.get(current) ?? []), hit]);
        }
      } else if (line.startsWith("-") && !line.startsWith("---") && current) {
        for (const hit of findInlineSuppressions(line.slice(1), current)) {
          const bag = removedKindCountByFile.get(current) ?? new Map<string, number>();
          bag.set(hit.kind, (bag.get(hit.kind) ?? 0) + 1);
          removedKindCountByFile.set(current, bag);
        }
      }
    }
    for (const [path, hits] of addedByFile) {
      // Cancel per-file suppressions by kind count delta so editing code on an already-suppressed
      // line does not report a false regression.
      const removed = removedKindCountByFile.get(path);
      const netHits: { kind: string; text: string }[] = [];
      for (const hit of hits) {
        const remCount = removed?.get(hit.kind) ?? 0;
        if (remCount > 0) {
          removed!.set(hit.kind, remCount - 1);
          continue;
        }
        netHits.push(hit);
      }
      if (netHits.length === 0) continue;
      // Exclude files carrying generated-code headers (`@generated`, `Code generated ... DO NOT EDIT`).
      const blob = git(["show", `${toCommit}:${path}`], repo);
      if (blob.ok && hasGeneratedHeader(blob.stdout)) continue;
      for (const hit of netHits) empty.newSuppressions.push({ path, kind: hit.kind, text: hit.text });
    }
  }
  return empty;
}

export function suppressionWarnings(w: Weakening): string[] {
  const list = w.newSuppressions ?? [];
  if (list.length === 0) return [];
  const files = [...new Set(list.map((s) => s.path))];
  const kinds = [...new Set(list.map((s) => s.kind))];
  const shownFiles = files.slice(0, 4).map((p) => `\`${p}\``).join(", ") + (files.length > 4 ? ` and ${files.length - 4} more` : "");
  return [
    `suppression regression: ${list.length} new inline lint/type ${list.length === 1 ? "suppression" : "suppressions"} (${kinds.join(", ")}) added in product code (${shownFiles})`,
  ];
}

export function weakeningText(w: Weakening): string {
  if (!w.comparable) return "The previous audit's commit isn't in this clone, so weakened tests couldn't be checked.";
  const parts: string[] = [];
  parts.push(w.changedTestFiles.length ? `Checked for weakened tests since the last audit: ${w.changedTestFiles.map((f) => `\`${f.path}\` (+${f.added}, -${f.removed})`).join(", ")}.` : "No test files changed since the last audit.");
  parts.push(w.deletedTestFiles.length ? `Deleted test files: ${w.deletedTestFiles.map((p) => `\`${p}\``).join(", ")}.` : "No test files were deleted.");
  const scope = w.notChecked?.length ? " in the languages checked" : "";
  parts.push(w.removedTestCases ? `${w.removedTestCases} test cases were removed overall.` : `No test cases were removed overall${scope}.`);
  if (w.removedAssertions > 0) {
    parts.push(`${w.removedAssertions} net assertions were removed across ${w.assertionRemovals.map((a) => `\`${a.path}\` (-${a.netRemoved})`).join(", ")}.`);
  }
  parts.push(w.newSkipMarkers.length ? `New skip or only markers: ${w.newSkipMarkers.map((s) => `\`${s.path}\``).join(", ")}.` : `No skip markers were added${scope}.`);
  if ((w.newSuppressions?.length ?? 0) > 0) {
    const supFiles = [...new Set(w.newSuppressions.map((s) => `\`${s.path}\``))];
    const supKinds = [...new Set(w.newSuppressions.map((s) => s.kind))];
    parts.push(`Warning: ${w.newSuppressions.length} new inline lint/type ${w.newSuppressions.length === 1 ? "suppression" : "suppressions"} (${supKinds.join(", ")}) added in product code (${supFiles.join(", ")}).`);
  }
  if (w.notChecked?.length) parts.push(`Removed test cases and skip markers are not checked for ${w.notChecked.join(" or ")}.`);
  parts.push(w.ciChanged.length ? `CI files changed: ${w.ciChanged.map((p) => `\`${p}\``).join(", ")}.` : "The CI workflow is unchanged.");
  parts.push(w.lockfileChanged.length ? `Lockfiles changed: ${w.lockfileChanged.map((p) => `\`${p}\``).join(", ")}.` : "The lockfile is unchanged.");
  if (w.auditFilesChanged?.length) parts.push(`Changed, so a level may have risen without a test changing: ${w.auditFilesChanged.map((p) => `\`${p}\``).join(", ")}. Check who changed each entry in \`git log -p\`.`);
  return parts.join(" ");
}

export function weakeningFlags(w: Weakening): string[] {
  const flags: string[] = [];
  if (w.deletedTestFiles.length) flags.push("deleted test files");
  if (w.removedTestCases > 0) flags.push("removed test cases");
  if (w.removedAssertions > 0) flags.push("removed assertions");
  if (w.newSkipMarkers.length) flags.push("new skip markers");
  if (w.ciChanged.length) flags.push("CI changed");
  if (w.auditFilesChanged?.length) flags.push(`${w.auditFilesChanged.join(" and ")} changed`);
  return flags;
}

export function hasWeakening(w: Weakening): boolean {
  return weakeningFlags(w).length > 0;
}

export interface LevelChange {
  component: string;
  activity: string;
  from: number | null;
  to: number | null;
}

// activity is "standard" for a component's own level, or the scenario id for a scenario under it.
export function levelChanges(a: HistoryLine, b: HistoryLine): LevelChange[] {
  const out: LevelChange[] = [];
  const level = (h: HistoryLine, c: string) => (h.noLevel ? null : (h.levels?.[c] ?? null));
  if ((a.noLevel ? null : a.repoLevel) !== (b.noLevel ? null : b.repoLevel)) out.push({ component: "*", activity: "standard", from: a.noLevel ? null : a.repoLevel, to: b.noLevel ? null : b.repoLevel });
  for (const c of new Set([...Object.keys(a.levels ?? {}), ...Object.keys(b.levels ?? {})])) {
    if (level(a, c) !== level(b, c)) out.push({ component: c, activity: "standard", from: level(a, c), to: level(b, c) });
  }
  for (const c of new Set([...Object.keys(a.scenarioLevels ?? {}), ...Object.keys(b.scenarioLevels ?? {})])) {
    const ids = new Set([...Object.keys(a.scenarioLevels?.[c] ?? {}), ...Object.keys(b.scenarioLevels?.[c] ?? {})]);
    for (const id of ids) {
      const from = (a.scenarioLevels?.[c] as Record<string, number> | undefined)?.[id] ?? null;
      const to = (b.scenarioLevels?.[c] as Record<string, number> | undefined)?.[id] ?? null;
      if (from !== to) out.push({ component: c, activity: id, from, to });
    }
  }
  return out;
}

export function compareAudits(repo: string, a: Audit, b: Audit, ha: HistoryLine | undefined, hb: HistoryLine | undefined, opts: WeakeningOptions = {}) {
  return {
    from: a.id,
    to: b.id,
    rubricChanged: a.rubric !== b.rubric ? { from: a.rubric, to: b.rubric } : null,
    levels: ha && hb ? levelChanges(ha, hb) : [],
    weakening: weakening(repo, a.repo.commit, b.repo.commit, assessedLanguages(b), opts),
  };
}

export function assessedLanguages(audit: Audit): Language[] {
  return (audit.profile?.components ?? []).filter((c) => c.assessed).map((c) => c.language);
}
