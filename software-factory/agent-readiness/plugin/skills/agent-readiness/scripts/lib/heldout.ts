import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { inComponent } from "./languages/coverage.ts";
import { languageOf } from "./languages/index.ts";
import { isNonProductPath } from "./languages/test-paths.ts";
import { allSites, applySite, faultId, scopedCommand, testsReaching, wilsonBound } from "./mutate.ts";
import type { Site } from "./mutate.ts";
import { redact } from "./redact.ts";
import type { Rubric } from "./rubric.ts";
import type { RunOutcome } from "./run.ts";
import { narrowRunnerCommand, parseStructuredTestOutput } from "./runners.ts";
import type { StructuredTestSummary, SupportedTestRunner } from "./runners.ts";
import { tempDir } from "./teardown.ts";
import type { Component, ContractCommand, FaultTally, HeldOutComponent, HeldOutRecord, HeldOutReport, HeldOutResult, HeldOutTask, HeldOutWhy } from "./types.ts";
import { git, isShallow, sha256, today } from "./util.ts";

// The held-out check (`readiness replay --held-out`): recent merged changes, graded by the repo's
// own tests. Under 2026-12-beta (`heldOutCheck`), it reports in part 5 and decides no level.
// Under 2027-01 (`scoredHeldOutCheck` / `evaluateHeldOutQ6`), it scores Level 3 Q6 with:
// - all production-touching changes in the denominator + attrition reporting (no survivorship bias)
// - non-qualifier sampling (3 faults on up to 10 non-qualifying production changes)
// - >= 10 evaluated tasks required before scoring met/not-met
// - 5 clean HEAD runs measuring baseline stability/flakiness
// - change-level cluster bootstrap resampling (not per-fault)
// - structured JUnit XML / JSON runner output parsing + multi-runner narrowing (6 runners)
// - dual full-suite and held-back catch rates, filtering held-back tests failing on clean HEAD.

export const HELD_OUT = {
  maxTasks: 5,
  maxCandidates: 8,
  minTasks: 3,
  faultsPerTask: 3,
  headRuns: 2,
  componentMinutes: 45,
  totalMinutes: 120,
};

export const HELD_OUT_SCORED = {
  maxTasks: 20,
  maxCandidates: 40,
  minTasks: 10,
  faultsPerTask: 3,
  headRuns: 5,
  nonQualifierSampleSize: 10,
  nonQualifierFaultsPerChange: 3,
  bootstrapResamples: 2000,
  componentMinutes: 45,
  totalMinutes: 120,
};

const MANIFESTS = new Set([
  "package.json",
  "pyproject.toml",
  "setup.py",
  "setup.cfg",
  "Pipfile",
  "tox.ini",
  "go.mod",
  "Cargo.toml",
]);

export interface Change {
  commit: string;
  parent: string;
  date: string;
  subject: string;
  author: string;
  files: { status: string; path: string }[];
}

export interface ProductionChange extends Change {
  source: string[];
  tests: string[];
  addedTests: string[];
  manifest: string | null;
  hasTestChanges: boolean;
}

export interface Candidate extends Change {
  source: string[];
  tests: string[];
  addedTests: string[];
  manifest: string | null;
}

export interface ProductionChangePool {
  allProduction: ProductionChange[];
  candidates: Candidate[];
  withoutTests: ProductionChange[];
}

export interface HeldOutAttrition {
  totalProductionChanges: number;
  withTestChanges: number;
  withoutTestChanges: number;
  attemptedCandidates: number;
  eligibleTasks: number;
  nonQualifyingTotal: number;
  attritionCount: number;
  attritionRate: number;
  byWhy: Record<string, number>;
}

export interface CleanHeadStability {
  runs: number;
  passed: number;
  failed: number;
  timeouts: number;
  flaky: boolean;
  flakeRate: number;
  failingTests: string[];
}

export interface ClusterObservation {
  id: string;
  caught: number;
  decided: number;
}

export interface ClusterBootstrapResult {
  clusters: number;
  faultsDecided: number;
  faultsCaught: number;
  pointEstimate: number;
  lowerBound: number;
  upperBound: number;
  oneSidedLower: number;
  confidence: number;
  resamples: number;
}

export interface NonQualifierChangeResult {
  commit: string;
  date: string;
  subject: string;
  whyNonQualifier: string;
  sourceFiles: string[];
  tally: FaultTally;
}

export interface NonQualifierSample {
  sampledChanges: number;
  attemptedChanges: number;
  faultsPerChange: number;
  tally: FaultTally;
  catchRate: number | null;
  changes: NonQualifierChangeResult[];
}

export interface HeldOutQ6Thresholds {
  minTasks: number;
  minFullSuiteCatchRate: number;
  minFullSuiteLowerBound: number;
  minHeldBackCatchRate: number;
  minHeldBackLowerBound: number;
  maxCleanHeadFlakeRate: number;
  maxAttritionRate?: number;
  confidence: number;
}

export const DEFAULT_Q6_THRESHOLDS: HeldOutQ6Thresholds = {
  minTasks: HELD_OUT_SCORED.minTasks,
  minFullSuiteCatchRate: 0.65,
  minFullSuiteLowerBound: 0.5,
  minHeldBackCatchRate: 0.5,
  minHeldBackLowerBound: 0.35,
  maxCleanHeadFlakeRate: 0.1,
  confidence: 0.95,
};

export interface HeldOutQ6Verdict {
  verdict: "met" | "not_met" | "not_measured" | "blocked";
  evaluatedTasks: number;
  minTasksRequired: number;
  fullSuite: ClusterBootstrapResult;
  heldBack: ClusterBootstrapResult;
  nonQualifierCatchRate: number | null;
  attritionRate: number;
  cleanHeadFlakeRate: number;
  reasons: string[];
}

export interface ScoredHeldOutTask extends HeldOutTask {
  filteredHeldBackTests?: string[];
  headRunsPassed?: number;
  headRunsTotal?: number;
}

export interface ScoredHeldOutComponent extends Omit<HeldOutComponent, "tasks"> {
  runner: SupportedTestRunner | null;
  tasks: ScoredHeldOutTask[];
  attrition: HeldOutAttrition;
  cleanHead: CleanHeadStability;
  nonQualifierSample: NonQualifierSample;
  filteredHeldBackTests: string[];
  fullSuiteBootstrap: ClusterBootstrapResult;
  heldBackBootstrap: ClusterBootstrapResult;
  q6: HeldOutQ6Verdict;
}

export interface ScoredHeldOutRecord {
  scored: true;
  window: { from: string; to: string };
  thresholds: HeldOutQ6Thresholds;
  components: ScoredHeldOutComponent[];
}

// First-parent commits on the audited branch since `since`, a merge diffed against its first parent,
// so each is one merged change. Null when git couldn't read the history.
export function recentChanges(repo: string, commit: string, since: string): Change[] | null {
  const r = git(["log", commit, "--first-parent", "--diff-merges=first-parent", "--no-renames", "--name-status", `--since=${since}`, "--format=%x1e%H%x1f%P%x1f%an <%ae>%x1f%cI%x1f%s"], repo);
  if (!r.ok) return null;
  const out: Change[] = [];
  for (const block of r.stdout.split("\x1e").slice(1)) {
    const [head, ...rest] = block.split("\n");
    const [sha, parents, author, date, subject] = head.split("\x1f");
    const parent = parents.split(" ")[0];
    if (!parent) continue;
    const files = rest.filter((l) => /^[AMD]\t/.test(l)).map((l) => ({ status: l[0], path: l.slice(2) }));
    out.push({ commit: sha, parent, date, subject: subject ?? "", author, files });
  }
  return out;
}

function isManifest(path: string, rubric: Rubric): boolean {
  const name = basename(path);
  return MANIFESTS.has(name) || /^requirements.*\.txt$/.test(name) || rubric.components.lockfiles.includes(name);
}

// A manifest in the component's folder, inside it, or in a folder above it.
function governs(file: string, compPath: string): boolean {
  const dir = dirname(file);
  return dir === "." || compPath === "." || compPath === dir || compPath.startsWith(dir + "/") || dir.startsWith(compPath + "/");
}

// Classifies every non-bot production-touching change for the component so the survivorship-bias
// denominator includes ALL production changes (both with and without co-committed test edits).
export function classifyProductionChanges(
  changes: Change[],
  comp: Component,
  rubric: Rubric,
  maxCandidates = HELD_OUT_SCORED.maxCandidates,
): ProductionChangePool {
  const hooks = languageOf(comp.language)?.mutation;
  if (!hooks) return { allProduction: [], candidates: [], withoutTests: [] };
  const bot = (a: string) => rubric.components.botAuthorPatterns.some((p) => a.toLowerCase().includes(p.toLowerCase()));
  const allProduction: ProductionChange[] = [];
  const compRel = (p: string) => (comp.path === "." ? p : p.startsWith(`${comp.path}/`) ? p.slice(comp.path.length + 1) : p);
  for (const c of changes) {
    if (bot(c.author)) continue;
    const mine = c.files.filter((f) => inComponent([f.path], comp.path).length > 0);
    const source = mine
      .filter((f) => {
        const rel = compRel(f.path);
        return hooks.isSource(rel) && !hooks.isTest(rel) && !isNonProductPath(rel);
      })
      .map((f) => f.path);
    if (!source.length) continue;
    const tests = mine.filter((f) => f.status !== "D" && hooks.isTest(compRel(f.path)));
    const manifest = c.files.find((f) => isManifest(f.path, rubric) && governs(f.path, comp.path))?.path ?? null;
    allProduction.push({
      ...c,
      source,
      tests: tests.map((f) => f.path),
      addedTests: tests.filter((f) => f.status === "A").map((f) => f.path),
      manifest,
      hasTestChanges: tests.length > 0,
    });
  }
  const byHash = (a: ProductionChange, b: ProductionChange) => sha256(a.commit).localeCompare(sha256(b.commit));
  allProduction.sort(byHash);
  const candidates: Candidate[] = allProduction
    .filter((c) => c.hasTestChanges)
    .slice(0, maxCandidates)
    .map((c): Candidate => ({
      commit: c.commit,
      parent: c.parent,
      date: c.date,
      subject: c.subject,
      author: c.author,
      files: c.files,
      source: c.source,
      tests: c.tests,
      addedTests: c.addedTests,
      manifest: c.manifest,
    }));
  const withoutTests = allProduction.filter((c) => !c.hasTestChanges);
  return { allProduction, candidates, withoutTests };
}

// The changes that touched the component's source and its tests, by people, ranked by a hash of the
// commit id so the pick is the same on every machine, at most `maxCandidates` (default HELD_OUT.maxCandidates).
export function candidatesFor(changes: Change[], comp: Component, rubric: Rubric, maxCandidates = HELD_OUT.maxCandidates): Candidate[] {
  return classifyProductionChanges(changes, comp, rubric, maxCandidates).candidates;
}

function readPackageScripts(root: string, cwd: string): Record<string, string> | undefined {
  try {
    const pkg = JSON.parse(readFileSync(join(root, cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> };
    return pkg.scripts;
  } catch {
    return undefined;
  }
}

function crateNameFor(root: string, file: string): string | null {
  let dir = dirname(file);
  for (;;) {
    const toml = join(root, dir === "." ? "" : dir, "Cargo.toml");
    if (existsSync(toml)) {
      const text = readFileSync(toml, "utf8");
      const pkg = text.match(/\[package\][\s\S]*?(?=\n\[|$)/)?.[0] ?? "";
      const name = pkg.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
      if (name) return name;
    }
    if (dir === "." || dir === "") break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// Narrows a test command to the given files across pytest, node --test, vitest, jest, go test, and
// cargo test (plus package-manager scripts that wrap them). Null for any unsupported command.
export function heldOutCommand(command: string, cwd: string, tests: string[], root: string): string | null {
  const scripts = readPackageScripts(root, cwd);
  const narrowed = narrowRunnerCommand(command, cwd, tests, {
    scripts,
    crateForFile: (f) => crateNameFor(root, f),
  });
  if (narrowed) return narrowed.command;
  // Backwards-compatible fallback to mutate.ts scopedCommand for edge forms.
  const direct = scopedCommand(command, cwd, tests);
  return direct ?? null;
}

export function heldOutRunner(command: string, cwd: string, root: string): SupportedTestRunner | null {
  const scripts = readPackageScripts(root, cwd);
  return narrowRunnerCommand(command, cwd, [], { scripts })?.runner ?? null;
}

export type RunKind = "pass" | "assertion" | "load_error" | "other" | "timeout";

// Unstructured fallback patterns across Python, Node, Vitest, Jest, Go, and Cargo.
const LOAD_ERROR =
  /ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package|does not provide an export named|SyntaxError|ERR_REQUIRE_ESM|ImportError|ModuleNotFoundError|ERROR collecting|errors? during collection|\[build failed\]|could not compile|undefined:|not found in this scope|unresolved import/;
const ASSERTION =
  /ERR_ASSERTION|AssertionError|ComparisonFailure|assertion `[^`]+` failed|assertion failed|^E\s+assert\b|Expected:[\s\S]*?Received:|--- FAIL:\s+Test/m;

export function runKindFromStructured(summary: StructuredTestSummary, exitCode: number | null): RunKind {
  if (summary.hasLoadError) return "load_error";
  if (summary.failed === 0 && summary.errors === 0 && exitCode === 0) return "pass";
  if (summary.hasAssertionFailure) return "assertion";
  if (summary.failed > 0 && summary.errors === 0) return "assertion";
  return "other";
}

export function runKind(out: Pick<RunOutcome, "exitCode" | "timedOut" | "output">): RunKind {
  if (out.timedOut) return "timeout";
  const structured = parseStructuredTestOutput(out.output);
  if (structured && (structured.total > 0 || structured.hasLoadError)) {
    return runKindFromStructured(structured, out.exitCode);
  }
  if (out.exitCode === 0) return "pass";
  if (LOAD_ERROR.test(out.output)) return "load_error";
  return ASSERTION.test(out.output) ? "assertion" : "other";
}

function patchFiles(patch: string): string[] {
  return [...new Set([...patch.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].flatMap((m) => [m[1], m[2]]))];
}

// The files a patch touches with the patch taken back out of their current text, or null when it
// doesn't come out cleanly: its own lines must all be there, beside at least one line of the context
// it had, since later commits often edit the lines next to it. A file the patch created maps to null:
// it is removed. The patch is applied in a scratch folder, never in a git repository, so the audited
// one is never touched.
export function reverseApply(patch: string, read: (file: string) => string | null): Map<string, string | null> | null {
  const files = patchFiles(patch);
  if (!files.length) return null;
  const dir = tempDir("readiness-revert-");
  const work = join(dir.path, "work");
  try {
    mkdirSync(work);
    for (const f of files) {
      const text = read(f);
      if (text === null) continue;
      mkdirSync(dirname(join(work, f)), { recursive: true });
      writeFileSync(join(work, f), text);
    }
    const r = spawnSync("git", ["apply", "-R", "-C1", "--whitespace=nowarn", "-"], { cwd: work, input: patch, encoding: "utf8", env: { ...process.env, GIT_CEILING_DIRECTORIES: dir.path } });
    if (r.status !== 0) return null;
    return new Map(files.map((f) => [f, existsSync(join(work, f)) ? readFileSync(join(work, f), "utf8") : null]));
  } finally {
    dir.dispose();
  }
}

const norm = (line: string) => line.trim().replace(/\s+/g, " ");

// The lines a patch added, per file, with whitespace normalised.
export function addedLines(patch: string): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  let file: string | null = null;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++ ")) file = line === "+++ /dev/null" ? null : line.replace(/^\+\+\+ b\//, "");
    else if (file && line.startsWith("+") && norm(line.slice(1))) {
      if (!out.has(file)) out.set(file, new Set());
      out.get(file)!.add(norm(line.slice(1)));
    }
  }
  return out;
}

// Places to plant a fault on lines the change added, as they read at the audited commit, one per
// line before a second on any, ranked by each fault's identity.
export function changedLineSites(tree: string, comp: Component, added: Map<string, Set<string>>, seed: string, count: number): Site[] {
  const files = [...added.keys()].filter((f) => existsSync(join(tree, f)));
  const sites = allSites(tree, files, comp.language).filter((s) => added.get(s.file)!.has(norm(s.before)));
  const ranked = sites.map((s) => ({ s, k: sha256(`${seed}:${comp.id}:${faultId(s)}`) })).sort((a, b) => a.k.localeCompare(b.k) || a.s.line - b.s.line).map((x) => x.s);
  const lines = new Set<string>();
  const first = ranked.filter((s) => !lines.has(`${s.file}:${s.line}`) && lines.add(`${s.file}:${s.line}`));
  return [...first, ...ranked.filter((s) => !first.includes(s))].slice(0, count);
}

// Deterministic mulberry32 PRNG for change-level cluster bootstrap resampling.
function bootstrapPrng(seed: string): () => number {
  let a = parseInt(sha256(seed).slice(0, 8), 16) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function quantileSorted(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const clamped = Math.min(1, Math.max(0, p));
  const idx = clamped * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

// Change-level cluster bootstrap (resampling commits/changes with replacement rather than
// individual faults) to account for within-change correlation of planted faults.
export function clusterBootstrap(
  clusters: readonly ClusterObservation[],
  opts: { seed?: string; confidence?: number; resamples?: number } = {},
): ClusterBootstrapResult {
  const valid = clusters.filter((c) => c.decided > 0);
  const confidence = opts.confidence ?? 0.95;
  const resamples = Math.max(100, opts.resamples ?? HELD_OUT_SCORED.bootstrapResamples);
  const faultsDecided = valid.reduce((s, c) => s + c.decided, 0);
  const faultsCaught = valid.reduce((s, c) => s + c.caught, 0);

  if (valid.length === 0 || faultsDecided === 0) {
    return {
      clusters: 0,
      faultsDecided: 0,
      faultsCaught: 0,
      pointEstimate: 0,
      lowerBound: 0,
      upperBound: 1,
      oneSidedLower: 0,
      confidence,
      resamples,
    };
  }

  const pointEstimate = faultsCaught / faultsDecided;
  if (valid.length === 1) {
    return {
      clusters: 1,
      faultsDecided,
      faultsCaught,
      pointEstimate,
      lowerBound: pointEstimate,
      upperBound: pointEstimate,
      oneSidedLower: pointEstimate,
      confidence,
      resamples,
    };
  }

  const key = `${opts.seed ?? "default"}:cluster-bootstrap:${valid.map((c) => `${c.id}:${c.caught}/${c.decided}`).join(",")}`;
  const rand = bootstrapPrng(key);
  const k = valid.length;
  const dist: number[] = new Array<number>(resamples);

  for (let b = 0; b < resamples; b++) {
    let caught = 0;
    let decided = 0;
    for (let i = 0; i < k; i++) {
      const pick = valid[Math.floor(rand() * k)];
      caught += pick.caught;
      decided += pick.decided;
    }
    dist[b] = decided > 0 ? caught / decided : 0;
  }
  dist.sort((a, b) => a - b);

  const alpha = 1 - confidence;
  return {
    clusters: valid.length,
    faultsDecided,
    faultsCaught,
    pointEstimate,
    lowerBound: quantileSorted(dist, alpha / 2),
    upperBound: quantileSorted(dist, 1 - alpha / 2),
    oneSidedLower: quantileSorted(dist, alpha),
    confidence,
    resamples,
  };
}

export interface HeldOutBudget {
  startedAt: number;
  totalMs: number;
  componentMs: number;
  used: Map<string, number>;
}

// The check's own budget, apart from the audit's, so turning it on never shortens the other checks.
export function heldOutBudget(componentMinutes = HELD_OUT.componentMinutes, totalMinutes = HELD_OUT.totalMinutes): HeldOutBudget {
  return { startedAt: Date.now(), totalMs: totalMinutes * 60_000, componentMs: componentMinutes * 60_000, used: new Map() };
}

export function scoredHeldOutBudget(componentMinutes = HELD_OUT_SCORED.componentMinutes, totalMinutes = HELD_OUT_SCORED.totalMinutes): HeldOutBudget {
  return heldOutBudget(componentMinutes, totalMinutes);
}

function leftSec(b: HeldOutBudget, comp: string): number {
  return Math.floor(Math.min(b.totalMs - (Date.now() - b.startedAt), b.componentMs - (b.used.get(comp) ?? 0)) / 1000);
}

export interface HeldOutRun {
  repo: string;
  // The audited commit's files, as the scan read them; sites are chosen here.
  tree: string;
  commit: string;
  seed: string;
  rubric: Rubric;
  since: string;
  budget: HeldOutBudget;
  // Writes a file the tests will run against, as the replay writes planted faults.
  write: (path: string, text: string) => void;
  log: (s: string) => void;
}

// One component. `root` is the copy its tests run in and `exec` runs them there. `blocked` or
// `notMeasured` says why the check can't apply, when the replay already knows.
export interface HeldOutInput {
  comp: Component;
  test: ContractCommand | null;
  root: string;
  exec: (command: string, cwd: string, timeoutSec: number) => Promise<RunOutcome>;
  blocked?: string;
  notMeasured?: string;
}

export interface ScoredHeldOutOptions {
  thresholds?: Partial<HeldOutQ6Thresholds>;
  maxTasks?: number;
  maxCandidates?: number;
  headRuns?: number;
  nonQualifierSampleSize?: number;
  nonQualifierFaultsPerChange?: number;
  bootstrapResamples?: number;
}

const tally = (): FaultTally => ({ planted: 0, caught: 0, survived: 0, notRun: 0 });
function addTally(into: FaultTally, t: FaultTally | null): void {
  if (!t) return;
  into.planted += t.planted;
  into.caught += t.caught;
  into.survived += t.survived;
  into.notRun += t.notRun;
}

const SHALLOW = "the clone is shallow, so its recent changes can't be read; check out the full history (for example actions/checkout with fetch-depth: 0)";
export const HELD_OUT_NETWORK = "its tests passed only with the network on, and the held-out check runs them with it cut";

export async function heldOutCheck(run: HeldOutRun, inputs: HeldOutInput[]): Promise<HeldOutRecord> {
  const window = { from: run.since, to: today() };
  const shallow = isShallow(run.repo);
  const changes = shallow ? null : recentChanges(run.repo, run.commit, run.since);
  const components: HeldOutComponent[] = [];
  for (const input of inputs) {
    const blocked = input.blocked ?? (shallow ? SHALLOW : changes === null ? "git couldn't read the recent history" : undefined);
    const c = await checkComponent(run, blocked ? { ...input, blocked } : input, changes ?? []);
    run.log(`  held-out ${c.component}: ${c.state.replace("_", " ")}: ${c.reason}`);
    components.push(c);
  }
  return { scored: false, window, components };
}

export async function scoredHeldOutCheck(
  run: HeldOutRun,
  inputs: HeldOutInput[],
  opts: ScoredHeldOutOptions = {},
): Promise<ScoredHeldOutRecord> {
  const window = { from: run.since, to: today() };
  const thresholds: HeldOutQ6Thresholds = { ...DEFAULT_Q6_THRESHOLDS, ...(opts.thresholds ?? {}) };
  const shallow = isShallow(run.repo);
  const changes = shallow ? null : recentChanges(run.repo, run.commit, run.since);
  const components: ScoredHeldOutComponent[] = [];
  for (const input of inputs) {
    const blocked = input.blocked ?? (shallow ? SHALLOW : changes === null ? "git couldn't read the recent history" : undefined);
    const c = await checkScoredComponent(run, blocked ? { ...input, blocked } : input, changes ?? [], thresholds, opts);
    run.log(`  held-out Q6 ${c.component}: ${c.q6.verdict} (${c.state.replace("_", " ")}): ${c.reason}`);
    components.push(c);
  }
  return { scored: true, window, thresholds, components };
}

async function checkComponent(run: HeldOutRun, input: HeldOutInput, changes: Change[]): Promise<HeldOutComponent> {
  const started = Date.now();
  const comp = input.comp;
  const withTests = tally();
  const heldBack = tally();
  const tasks: HeldOutTask[] = [];
  let candidates = 0;
  const done = (state: HeldOutComponent["state"], reason: string): HeldOutComponent => {
    for (const t of tasks) {
      addTally(withTests, t.withTests);
      addTally(heldBack, t.heldBack);
    }
    return { component: comp.id, state, reason, candidates, tasks, withTests, heldBack, durationMs: Date.now() - started };
  };
  if (input.blocked) return done("blocked", input.blocked);
  if (input.notMeasured) return done("not_measured", input.notMeasured);
  const test = input.test!;
  if (!languageOf(comp.language)?.mutation || heldOutCommand(test.command, test.cwd, [], input.root) === null) {
    return done("not_measured", `held-out tasks run each change's own tests on their own, which needs pytest, node --test, vitest, jest, go test, or cargo test (or a package script wrapping one); this component's is \`${test.command}\``);
  }
  const found = candidatesFor(changes, comp, run.rubric);
  candidates = found.length;
  let cut = false;
  for (const c of found) {
    if (tasks.filter((t) => t.result === "eligible").length >= HELD_OUT.maxTasks) break;
    if (leftSec(run.budget, comp.id) < 1) {
      cut = true;
      tasks.push(taskOf(c, "skipped", "budget", "not tried: the held-out budget ran out first"));
      continue;
    }
    const t = await checkTask(run, input, test, c, HELD_OUT.headRuns, HELD_OUT.faultsPerTask);
    if (t.why === "timed_out" && leftSec(run.budget, comp.id) < 1) cut = true;
    tasks.push(t);
  }
  const eligible = tasks.filter((t) => t.result === "eligible").length;
  const days = run.rubric.components.historyDays;
  if (eligible >= HELD_OUT.minTasks) return done("measured", `${eligible} of the ${candidates} recent changes to its source and tests qualified as tasks`);
  if (cut) return done("blocked", `the held-out budget (${HELD_OUT.componentMinutes} minutes per component, ${HELD_OUT.totalMinutes} in all) ran out with ${eligible} ${eligible === 1 ? "task" : "tasks"} found; at least ${HELD_OUT.minTasks} are needed`);
  if (!candidates) return done("not_measured", `no first-parent change in the last ${days} days touched both its source and its tests`);
  return done("not_measured", `${eligible ? `only ${eligible}` : "none"} of the ${candidates} recent changes to its source and tests qualified as ${eligible === 1 ? "a task" : "tasks"}; at least ${HELD_OUT.minTasks} are needed`);
}

function emptyCleanHead(runs = 0): CleanHeadStability {
  return { runs, passed: 0, failed: 0, timeouts: 0, flaky: false, flakeRate: 0, failingTests: [] };
}

function emptyNonQualifierSample(faultsPerChange: number): NonQualifierSample {
  return { sampledChanges: 0, attemptedChanges: 0, faultsPerChange, tally: tally(), catchRate: null, changes: [] };
}

function buildAttrition(pool: ProductionChangePool, tasks: readonly ScoredHeldOutTask[]): HeldOutAttrition {
  const totalProductionChanges = pool.allProduction.length;
  const withTestChanges = pool.allProduction.filter((c) => c.hasTestChanges).length;
  const withoutTestChanges = pool.withoutTests.length;
  const eligibleTasks = tasks.filter((t) => t.result === "eligible").length;
  const byWhy: Record<string, number> = {};
  if (withoutTestChanges > 0) byWhy.no_test_changes = withoutTestChanges;
  for (const t of tasks) {
    if (t.result !== "eligible") byWhy[t.why] = (byWhy[t.why] ?? 0) + 1;
  }
  const attritionCount = Math.max(0, totalProductionChanges - eligibleTasks);
  return {
    totalProductionChanges,
    withTestChanges,
    withoutTestChanges,
    attemptedCandidates: tasks.length,
    eligibleTasks,
    nonQualifyingTotal: attritionCount,
    attritionCount,
    attritionRate: totalProductionChanges > 0 ? attritionCount / totalProductionChanges : 0,
    byWhy,
  };
}

// Evaluates a scored held-out component against Q6 thresholds. Requires >= minTasks (default 10)
// evaluated tasks before returning "met" or "not_met".
export function evaluateHeldOutQ6(
  comp: Pick<ScoredHeldOutComponent, "state" | "reason" | "tasks" | "attrition" | "cleanHead" | "nonQualifierSample" | "fullSuiteBootstrap" | "heldBackBootstrap">,
  thresholds: Partial<HeldOutQ6Thresholds> = {},
): HeldOutQ6Verdict {
  const cfg: HeldOutQ6Thresholds = { ...DEFAULT_Q6_THRESHOLDS, ...thresholds };
  const evaluatedTasks = comp.tasks.filter((t) => t.result === "eligible").length;
  const base = {
    evaluatedTasks,
    minTasksRequired: cfg.minTasks,
    fullSuite: comp.fullSuiteBootstrap,
    heldBack: comp.heldBackBootstrap,
    nonQualifierCatchRate: comp.nonQualifierSample.catchRate,
    attritionRate: comp.attrition.attritionRate,
    cleanHeadFlakeRate: comp.cleanHead.flakeRate,
  };

  if (comp.state === "blocked") {
    return { ...base, verdict: "blocked", reasons: [comp.reason] };
  }
  if (evaluatedTasks < cfg.minTasks) {
    return {
      ...base,
      verdict: "not_measured",
      reasons: [`only ${evaluatedTasks} evaluated held-out ${evaluatedTasks === 1 ? "task" : "tasks"}; at least ${cfg.minTasks} are required before scoring Q6`],
    };
  }

  const reasons: string[] = [];
  const pct = (x: number) => `${Math.round(x * 100)}%`;

  if (comp.cleanHead.flakeRate > cfg.maxCleanHeadFlakeRate) {
    reasons.push(`clean HEAD baseline flake rate ${pct(comp.cleanHead.flakeRate)} exceeds ceiling ${pct(cfg.maxCleanHeadFlakeRate)}`);
  }
  if (comp.fullSuiteBootstrap.clusters === 0 || comp.fullSuiteBootstrap.faultsDecided === 0) {
    reasons.push("no full-suite held-out faults were decided across the evaluated tasks");
  } else {
    if (comp.fullSuiteBootstrap.pointEstimate < cfg.minFullSuiteCatchRate) {
      reasons.push(`full-suite catch rate ${pct(comp.fullSuiteBootstrap.pointEstimate)} is below ${pct(cfg.minFullSuiteCatchRate)}`);
    }
    if (comp.fullSuiteBootstrap.lowerBound < cfg.minFullSuiteLowerBound) {
      reasons.push(`full-suite cluster-bootstrap lower bound ${pct(comp.fullSuiteBootstrap.lowerBound)} is below ${pct(cfg.minFullSuiteLowerBound)}`);
    }
  }
  if (comp.heldBackBootstrap.clusters === 0 || comp.heldBackBootstrap.faultsDecided === 0) {
    reasons.push("no held-back faults were decided across the evaluated tasks");
  } else {
    if (comp.heldBackBootstrap.pointEstimate < cfg.minHeldBackCatchRate) {
      reasons.push(`held-back catch rate ${pct(comp.heldBackBootstrap.pointEstimate)} is below ${pct(cfg.minHeldBackCatchRate)}`);
    }
    if (comp.heldBackBootstrap.lowerBound < cfg.minHeldBackLowerBound) {
      reasons.push(`held-back cluster-bootstrap lower bound ${pct(comp.heldBackBootstrap.lowerBound)} is below ${pct(cfg.minHeldBackLowerBound)}`);
    }
  }
  if (cfg.maxAttritionRate !== undefined && comp.attrition.attritionRate > cfg.maxAttritionRate) {
    reasons.push(`change attrition rate ${pct(comp.attrition.attritionRate)} exceeds ceiling ${pct(cfg.maxAttritionRate)}`);
  }

  return {
    ...base,
    verdict: reasons.length === 0 ? "met" : "not_met",
    reasons,
  };
}

async function measureCleanHeadBaseline(
  run: HeldOutRun,
  input: HeldOutInput,
  command: string,
  cwd: string,
  runs: number,
): Promise<CleanHeadStability> {
  let passed = 0;
  let failed = 0;
  let timeouts = 0;
  const failingTests = new Set<string>();
  for (let i = 0; i < runs; i++) {
    const left = leftSec(run.budget, input.comp.id);
    if (left < 1) {
      timeouts++;
      break;
    }
    const out = await input.exec(command, cwd, Math.min(input.test!.timeoutSec, left));
    run.budget.used.set(input.comp.id, (run.budget.used.get(input.comp.id) ?? 0) + out.durationMs);
    const structured = parseStructuredTestOutput(out.output);
    if (structured) {
      for (const tc of structured.cases) {
        if (tc.outcome === "failed" || tc.outcome === "error") {
          failingTests.add(tc.file ? `${tc.file}::${tc.name}` : tc.name);
        }
      }
    }
    const kind = runKind(out);
    if (kind === "pass") passed++;
    else if (kind === "timeout") timeouts++;
    else failed++;
  }
  const executed = passed + failed + timeouts;
  const nonPass = failed + timeouts;
  return {
    runs: executed,
    passed,
    failed,
    timeouts,
    flaky: passed > 0 && nonPass > 0,
    flakeRate: executed > 0 ? nonPass / executed : 0,
    failingTests: [...failingTests].sort(),
  };
}

// Samples up to `sampleSize` (default 10) non-qualifying production changes and plants up to
// `faultsPerChange` (default 3) faults on each change's added lines against the existing test suite.
async function sampleNonQualifiers(
  run: HeldOutRun,
  input: HeldOutInput,
  test: ContractCommand,
  nonQualifiers: { change: ProductionChange; why: string }[],
  sampleSize: number,
  faultsPerChange: number,
): Promise<NonQualifierSample> {
  const ordered = [...nonQualifiers].sort((a, b) =>
    sha256(`${run.seed}:nonqual:${a.change.commit}`).localeCompare(sha256(`${run.seed}:nonqual:${b.change.commit}`)),
  );
  const picked = ordered.slice(0, sampleSize);
  const reach = testsReaching(run.tree, input.comp);
  const totalTally = tally();
  const changes: NonQualifierChangeResult[] = [];
  let attemptedChanges = 0;

  for (const item of picked) {
    if (leftSec(run.budget, input.comp.id) < 1) break;
    attemptedChanges++;
    const patch = diffOf(run.repo, item.change, item.change.source);
    const sites = changedLineSites(run.tree, input.comp, addedLines(patch), `${run.seed}:nonqual`, faultsPerChange);
    const changeTally = sites.length
      ? await plantAll(run, input, sites, async (site) => {
          if (!reach) return heldOutCommand(test.command, test.cwd, [], input.root) ?? undefined;
          const reaching = reach(site.file) ?? [];
          const existing = reaching.filter((f) => existsSync(join(input.root, f)));
          if (!existing.length) return null;
          const cmd = heldOutCommand(test.command, test.cwd, existing, input.root);
          return cmd ?? undefined;
        })
      : tally();
    addTally(totalTally, changeTally);
    changes.push({
      commit: item.change.commit,
      date: item.change.date.slice(0, 10),
      subject: redact(item.change.subject).slice(0, 120),
      whyNonQualifier: item.why,
      sourceFiles: item.change.source,
      tally: changeTally,
    });
  }

  const decided = totalTally.caught + totalTally.survived;
  return {
    sampledChanges: changes.length,
    attemptedChanges,
    faultsPerChange,
    tally: totalTally,
    catchRate: decided > 0 ? totalTally.caught / decided : null,
    changes,
  };
}

async function checkScoredComponent(
  run: HeldOutRun,
  input: HeldOutInput,
  changes: Change[],
  thresholds: HeldOutQ6Thresholds,
  opts: ScoredHeldOutOptions,
): Promise<ScoredHeldOutComponent> {
  const started = Date.now();
  const comp = input.comp;
  const maxTasks = opts.maxTasks ?? HELD_OUT_SCORED.maxTasks;
  const maxCandidates = opts.maxCandidates ?? HELD_OUT_SCORED.maxCandidates;
  const headRuns = opts.headRuns ?? HELD_OUT_SCORED.headRuns;
  const nonQualSize = opts.nonQualifierSampleSize ?? HELD_OUT_SCORED.nonQualifierSampleSize;
  const nonQualFaults = opts.nonQualifierFaultsPerChange ?? HELD_OUT_SCORED.nonQualifierFaultsPerChange;
  const resamples = opts.bootstrapResamples ?? HELD_OUT_SCORED.bootstrapResamples;

  const withTests = tally();
  const heldBack = tally();
  const tasks: ScoredHeldOutTask[] = [];
  const filteredHeldBack = new Set<string>();
  const runner = input.test ? heldOutRunner(input.test.command, input.test.cwd, input.root) : null;
  let cleanHead = emptyCleanHead(0);
  let nonQualifierSample = emptyNonQualifierSample(nonQualFaults);
  let pool: ProductionChangePool = { allProduction: [], candidates: [], withoutTests: [] };

  const finalize = (state: HeldOutComponent["state"], reason: string): ScoredHeldOutComponent => {
    for (const t of tasks) {
      addTally(withTests, t.withTests);
      addTally(heldBack, t.heldBack);
      for (const f of t.filteredHeldBackTests ?? []) filteredHeldBack.add(f);
    }
    const attrition = buildAttrition(pool, tasks);
    const fullSuiteClusters: ClusterObservation[] = tasks
      .filter((t) => t.result === "eligible" && t.withTests)
      .map((t) => ({ id: t.commit, caught: t.withTests!.caught, decided: t.withTests!.caught + t.withTests!.survived }));
    const heldBackClusters: ClusterObservation[] = tasks
      .filter((t) => t.result === "eligible" && t.heldBack)
      .map((t) => ({ id: t.commit, caught: t.heldBack!.caught, decided: t.heldBack!.caught + t.heldBack!.survived }));
    const fullSuiteBootstrap = clusterBootstrap(fullSuiteClusters, { seed: `${run.seed}:${comp.id}:full`, confidence: thresholds.confidence, resamples });
    const heldBackBootstrap = clusterBootstrap(heldBackClusters, { seed: `${run.seed}:${comp.id}:held`, confidence: thresholds.confidence, resamples });
    const partial = {
      state,
      reason,
      tasks,
      attrition,
      cleanHead,
      nonQualifierSample,
      fullSuiteBootstrap,
      heldBackBootstrap,
    };
    const q6 = evaluateHeldOutQ6(partial, thresholds);
    return {
      component: comp.id,
      state,
      reason,
      candidates: pool.candidates.length,
      tasks,
      withTests,
      heldBack,
      durationMs: Date.now() - started,
      runner,
      attrition,
      cleanHead,
      nonQualifierSample,
      filteredHeldBackTests: [...filteredHeldBack].sort(),
      fullSuiteBootstrap,
      heldBackBootstrap,
      q6,
    };
  };

  if (input.blocked) return finalize("blocked", input.blocked);
  if (input.notMeasured) return finalize("not_measured", input.notMeasured);
  const test = input.test!;
  if (!languageOf(comp.language)?.mutation || heldOutCommand(test.command, test.cwd, [], input.root) === null) {
    return finalize("not_measured", `held-out tasks run each change's own tests on their own, which needs pytest, node --test, vitest, jest, go test, or cargo test (or a package script wrapping one); this component's is \`${test.command}\``);
  }

  pool = classifyProductionChanges(changes, comp, run.rubric, maxCandidates);
  const baseCommand = heldOutCommand(test.command, test.cwd, [], input.root) ?? test.command;
  cleanHead = await measureCleanHeadBaseline(run, input, baseCommand, test.cwd, headRuns);

  let cut = false;
  const disqualifiedChanges: { change: ProductionChange; why: string }[] = [];
  const byCommit = new Map(pool.allProduction.map((p) => [p.commit, p]));

  for (const c of pool.candidates) {
    if (tasks.filter((t) => t.result === "eligible").length >= maxTasks) break;
    if (leftSec(run.budget, comp.id) < 1) {
      cut = true;
      tasks.push(taskOf(c, "skipped", "budget", "not tried: the held-out budget ran out first"));
      continue;
    }
    const t = await checkTask(run, input, test, c, headRuns, HELD_OUT_SCORED.faultsPerTask);
    if (t.why === "timed_out" && leftSec(run.budget, comp.id) < 1) cut = true;
    tasks.push(t);
    if (t.result !== "eligible") {
      const prod = byCommit.get(c.commit);
      if (prod) disqualifiedChanges.push({ change: prod, why: t.why });
    }
  }

  // Non-qualifier sampling: production changes without test changes + disqualified candidates.
  const nonQualifierPool: { change: ProductionChange; why: string }[] = [
    ...pool.withoutTests.map((change) => ({ change, why: "no_test_changes" })),
    ...disqualifiedChanges,
  ];
  if (nonQualifierPool.length > 0 && nonQualSize > 0 && leftSec(run.budget, comp.id) >= 1) {
    nonQualifierSample = await sampleNonQualifiers(run, input, test, nonQualifierPool, nonQualSize, nonQualFaults);
  }

  const eligible = tasks.filter((t) => t.result === "eligible").length;
  const days = run.rubric.components.historyDays;
  if (eligible >= thresholds.minTasks) {
    return finalize("measured", `${eligible} of ${pool.allProduction.length} production changes (${pool.candidates.length} with tests) qualified as tasks`);
  }
  if (cut) {
    return finalize("blocked", `the held-out budget (${HELD_OUT_SCORED.componentMinutes} minutes per component, ${HELD_OUT_SCORED.totalMinutes} in all) ran out with ${eligible} ${eligible === 1 ? "task" : "tasks"} found; at least ${thresholds.minTasks} are needed`);
  }
  if (!pool.allProduction.length) {
    return finalize("not_measured", `no first-parent production change in the last ${days} days touched this component's source`);
  }
  return finalize("not_measured", `${eligible ? `only ${eligible}` : "none"} of ${pool.allProduction.length} production changes (${pool.candidates.length} with tests) qualified as ${eligible === 1 ? "a task" : "tasks"}; at least ${thresholds.minTasks} are needed`);
}

function taskOf(c: Candidate, result: HeldOutResult, why: HeldOutWhy, reason: string): ScoredHeldOutTask {
  return { commit: c.commit, date: c.date.slice(0, 10), subject: redact(c.subject).slice(0, 120), sourceFiles: c.source, testFiles: c.tests, result, why, reason, withTests: null, heldBack: null };
}

function diffOf(repo: string, c: Pick<Change, "parent" | "commit">, files: string[]): string {
  return git(["diff", "--no-renames", "--no-ext-diff", "--no-color", c.parent, c.commit, "--", ...files], repo).stdout;
}

function readIn(root: string): (file: string) => string | null {
  return (f) => (existsSync(join(root, f)) ? readFileSync(join(root, f), "utf8") : null);
}

// Puts the given files in place for `fn`, then back as they were, a removed file as removing it.
async function withFiles<T>(run: HeldOutRun, root: string, files: Map<string, string | null>, fn: () => Promise<T>): Promise<T> {
  const read = readIn(root);
  const before = new Map([...files.keys()].map((f) => [f, read(f)]));
  const put = (f: string, text: string | null) => {
    const p = join(root, f);
    if (text === null) {
      if (existsSync(p)) unlinkSync(p);
      return;
    }
    mkdirSync(dirname(p), { recursive: true });
    run.write(p, text);
  };
  try {
    for (const [f, text] of files) put(f, text);
    return await fn();
  } finally {
    for (const [f, text] of before) put(f, text);
  }
}

async function runOnce(run: HeldOutRun, input: HeldOutInput, command: string, cwd: string): Promise<RunKind> {
  const left = leftSec(run.budget, input.comp.id);
  if (left < 1) return "timeout";
  const out = await input.exec(command, cwd, Math.min(input.test!.timeoutSec, left));
  run.budget.used.set(input.comp.id, (run.budget.used.get(input.comp.id) ?? 0) + out.durationMs);
  return runKind(out);
}

const REVERTED: Record<Exclude<RunKind, "assertion">, [HeldOutWhy, string]> = {
  pass: ["passed_reverted", "its own tests pass with its source reverted, so they don't check what it changed"],
  load_error: ["load_error", "its own tests fail to load with its source reverted (a missing module or export), which says nothing about what they check"],
  other: ["no_assertion", "its own tests fail with its source reverted, but on an error rather than a failed assertion"],
  timeout: ["timed_out", "its own tests timed out with its source reverted"],
};

// Filters out held-back inherited test files that already fail on clean HEAD (with the task's own
// test changes reverted) so pre-existing failures never inflate held-back catch rates.
export async function filterCleanHeldBackTests(
  tests: readonly string[],
  checkClean: (testFile: string) => Promise<boolean>,
): Promise<{ clean: string[]; filteredOut: string[] }> {
  const clean: string[] = [];
  const filteredOut: string[] = [];
  for (const t of tests) {
    if (await checkClean(t)) clean.push(t);
    else filteredOut.push(t);
  }
  return { clean, filteredOut };
}

async function checkTask(
  run: HeldOutRun,
  input: HeldOutInput,
  test: ContractCommand,
  c: Candidate,
  headRuns: number,
  faultsPerTask: number,
): Promise<ScoredHeldOutTask> {
  const end = (result: HeldOutResult, why: HeldOutWhy, reason: string) => taskOf(c, result, why, reason);
  if (c.manifest) return end("skipped", "dependency_change", `it also changed ${c.manifest}, and a task runs against the audited commit's dependencies`);
  const tests = c.tests.filter((f) => existsSync(join(input.root, f)));
  if (!tests.length) return end("not_eligible", "tests_gone", "its test files are gone at the audited commit");
  const command = heldOutCommand(test.command, test.cwd, tests, input.root);
  if (!command) return end("not_eligible", "not_scoped", `its test files can't be run on their own with \`${test.command}\``);
  const srcPatch = diffOf(run.repo, c, c.source);
  const reverted = reverseApply(srcPatch, readIn(input.root));
  if (!reverted) return end("not_eligible", "no_revert", "its source change doesn't come back out cleanly at the audited commit");
  const onRevert = await withFiles(run, input.root, reverted, () => runOnce(run, input, command, test.cwd));
  if (onRevert !== "assertion") return end("not_eligible", ...REVERTED[onRevert]);
  const head: RunKind[] = [];
  for (let i = 0; i < headRuns; i++) head.push(await runOnce(run, input, command, test.cwd));
  const passedHead = head.filter((k) => k === "pass").length;
  if (head.includes("timeout")) return { ...end("not_eligible", "timed_out", "its own tests timed out at the audited commit"), headRunsPassed: passedHead, headRunsTotal: head.length };
  const failed = head.length - passedHead;
  if (failed === head.length) return { ...end("not_eligible", "fails_at_head", "its own tests fail at the audited commit"), headRunsPassed: passedHead, headRunsTotal: head.length };
  if (failed) return { ...end("flaky", "flaky", `its own tests passed ${passedHead} of ${head.length} times at the audited commit, so it is left out`), headRunsPassed: passedHead, headRunsTotal: head.length };
  const task: ScoredHeldOutTask = { ...end("eligible", "eligible", "its own tests fail on an assertion with its source reverted, and pass at the audited commit"), headRunsPassed: passedHead, headRunsTotal: head.length };
  const sites = changedLineSites(run.tree, input.comp, addedLines(srcPatch), run.seed, faultsPerTask);
  if (!sites.length) return { ...task, reason: `${task.reason}; no fault can be planted on the lines it added` };
  task.withTests = await plantAll(run, input, sites, () => command);
  const held = reverseApply(diffOf(run.repo, c, c.tests), readIn(input.root));
  if (!held) return { ...task, reason: `${task.reason}; its test change doesn't come back out cleanly, so there is no held-back pass` };
  const reach = testsReaching(run.tree, input.comp);
  const inherited = (file: string) => (reach?.(file) ?? []).filter((t) => !c.addedTests.includes(t) && existsSync(join(input.root, t)));
  const filteredOutAll = new Set<string>();
  task.heldBack = await withFiles(run, input.root, held, async () => {
    const cleanFile = new Map<string, boolean>();
    const checkFileClean = async (testFile: string): Promise<boolean> => {
      if (cleanFile.has(testFile)) return cleanFile.get(testFile)!;
      const singleCmd = heldOutCommand(test.command, test.cwd, [testFile], input.root);
      if (!singleCmd) {
        cleanFile.set(testFile, false);
        return false;
      }
      const ok = (await runOnce(run, input, singleCmd, test.cwd)) === "pass";
      cleanFile.set(testFile, ok);
      return ok;
    };
    return plantAll(run, input, sites, async (site) => {
      const reachingTests = inherited(site.file);
      if (!reachingTests.length) return null;
      const { clean, filteredOut } = await filterCleanHeldBackTests(reachingTests, checkFileClean);
      for (const f of filteredOut) filteredOutAll.add(f);
      if (!clean.length) return undefined;
      const cmd = heldOutCommand(test.command, test.cwd, clean, input.root);
      return cmd ?? undefined;
    });
  });
  if (filteredOutAll.size > 0) task.filteredHeldBackTests = [...filteredOutAll].sort();
  return task;
}

const STATE_WORD: Record<HeldOutComponent["state"], string> = { measured: "Measured", not_measured: "Not yet measured", blocked: "Blocked" };
const RESULT_WORD: Record<HeldOutResult, string> = { eligible: "task", not_eligible: "not a task", flaky: "flaky, not a task", skipped: "skipped" };

function faultsText(t: FaultTally | null): string {
  if (!t) return "none planted";
  return `caught ${t.caught} of ${t.caught + t.survived}${t.notRun ? `, ${t.notRun} not run` : ""}`;
}

// The record as report.json gives it, with the words both renderers print.
export function heldOutReport(record: HeldOutRecord, rubric: Rubric): HeldOutReport {
  const confidence = rubric.mutation.estimate?.strongConfidence ?? 0.975;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const minTasks = rubric.level3.heldOut?.minTasks ?? HELD_OUT_SCORED.minTasks;
  const note = record.scored
    ? `Scored Q6 (Level 3): evaluates recent first-parent production changes on the audited branch from ${record.window.from} to ${record.window.to} across at least ${minTasks} tasks, 5 clean HEAD runs, non-qualifier sampling, and change-level cluster bootstrap bounds over full-suite and held-back faults.`
    : `Reported only: this section decides no level, and Levels 3 and 4 still come from agent PR outcomes. It looks at first-parent changes on the audited branch from ${record.window.from} to ${record.window.to}. A change is a task when its own tests fail on an assertion with its source reverted at the audited commit and pass twice there. Faults are then planted on the lines each task added, once with its tests and once with them held back: the tests an agent changing that code would inherit.`;
  return {
    ...record,
    note,
    components: record.components.map((c) => {
      const decided = c.withTests.caught + c.withTests.survived;
      const held = c.heldBack.caught + c.heldBack.survived;
      const faults = decided ? ` With each task's own tests, ${faultsText(c.withTests)} faults on the lines it added (${pct(c.withTests.caught / decided)}, between ${pct(wilsonBound(c.withTests.caught, decided, confidence, "low"))} and ${pct(wilsonBound(c.withTests.caught, decided, confidence, "high"))} at ${Math.round((2 * confidence - 1) * 100)}% confidence); with them held back, ${held ? faultsText(c.heldBack) : "none ran"}.` : "";
      return {
        ...c,
        summary: `${STATE_WORD[c.state]}: ${c.reason}.${faults}`,
        tasks: [...c.tasks].sort((a, b) => b.date.localeCompare(a.date) || a.commit.localeCompare(b.commit)).map((t) => ({ ...t, text: `${RESULT_WORD[t.result]}: ${t.reason}`, withTestsText: t.result === "eligible" ? faultsText(t.withTests) : "n/a", heldBackText: t.result === "eligible" ? faultsText(t.heldBack) : "n/a" })),
      };
    }),
  };
}

// Plants each site and runs `commandFor`'s tests on it: caught when they fail, survived when they
// pass, not run when they time out or fail to load. A null command means no test reaches the site,
// which survives without a run; undefined means the run can't be trusted, so it isn't counted.
async function plantAll(run: HeldOutRun, input: HeldOutInput, sites: Site[], commandFor: (site: Site) => string | null | undefined | Promise<string | null | undefined>): Promise<FaultTally> {
  const t = tally();
  for (const site of sites) {
    t.planted++;
    const command = await commandFor(site);
    if (command === null) {
      t.survived++;
      continue;
    }
    if (command === undefined) {
      t.notRun++;
      continue;
    }
    const path = join(input.root, site.file);
    const original = readFileSync(path, "utf8");
    let kind: RunKind;
    try {
      run.write(path, applySite(original, site));
      kind = await runOnce(run, input, command, input.test!.cwd);
    } catch {
      kind = "timeout";
    } finally {
      run.write(path, original);
    }
    if (kind === "pass") t.survived++;
    else if (kind === "timeout" || kind === "load_error") t.notRun++;
    else t.caught++;
  }
  return t;
}
