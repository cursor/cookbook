import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { inComponent } from "./languages/coverage.ts";
import { languageOf } from "./languages/index.ts";
import { allSites, applySite, faultId, scopedCommand, testsReaching, wilsonBound } from "./mutate.ts";
import type { Site } from "./mutate.ts";
import { redact } from "./redact.ts";
import type { Rubric } from "./rubric.ts";
import type { RunOutcome } from "./run.ts";
import { tempDir } from "./teardown.ts";
import type { Component, ContractCommand, FaultTally, HeldOutComponent, HeldOutRecord, HeldOutReport, HeldOutResult, HeldOutTask, HeldOutWhy } from "./types.ts";
import { git, isShallow, sha256, today } from "./util.ts";

// The held-out check (`readiness replay --held-out`): recent merged changes, graded by the repo's
// own tests. It reports in part 5 and report.json and decides no level.
//
// A change is a task when its own tests fail on an assertion with its source reverted at the audited
// commit, and pass twice there. A revert whose tests fail to load proves nothing about what they
// check, since a test for a new function fails to import without it. Faults are then planted on the
// lines the change added, once with its tests and once with them held back, which shows whether the
// tests an agent would inherit catch mistakes in the code being changed now.

export const HELD_OUT = {
  maxTasks: 5,
  maxCandidates: 8,
  minTasks: 3,
  faultsPerTask: 3,
  headRuns: 2,
  componentMinutes: 20,
  totalMinutes: 45,
};

const MANIFESTS = new Set(["package.json", "pyproject.toml", "setup.py", "setup.cfg", "Pipfile", "tox.ini"]);

export interface Change {
  commit: string;
  parent: string;
  date: string;
  subject: string;
  author: string;
  files: { status: string; path: string }[];
}

export interface Candidate extends Change {
  source: string[];
  tests: string[];
  addedTests: string[];
  manifest: string | null;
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

// The changes that touched the component's source and its tests, by people, ranked by a hash of the
// commit id so the pick is the same on every machine, at most HELD_OUT.maxCandidates.
export function candidatesFor(changes: Change[], comp: Component, rubric: Rubric): Candidate[] {
  const hooks = languageOf(comp.language)?.mutation;
  if (!hooks) return [];
  const bot = (a: string) => rubric.components.botAuthorPatterns.some((p) => a.toLowerCase().includes(p.toLowerCase()));
  const out: Candidate[] = [];
  for (const c of changes) {
    if (bot(c.author)) continue;
    const mine = c.files.filter((f) => inComponent([f.path], comp.path).length > 0);
    const tests = mine.filter((f) => f.status !== "D" && hooks.isTest(f.path));
    const source = mine.filter((f) => hooks.isSource(f.path) && !hooks.isTest(f.path)).map((f) => f.path);
    if (!tests.length || !source.length) continue;
    const manifest = c.files.find((f) => isManifest(f.path, rubric) && governs(f.path, comp.path))?.path ?? null;
    out.push({ ...c, source, tests: tests.map((f) => f.path), addedTests: tests.filter((f) => f.status === "A").map((f) => f.path), manifest });
  }
  return out.sort((a, b) => sha256(a.commit).localeCompare(sha256(b.commit))).slice(0, HELD_OUT.maxCandidates);
}

// The test command narrowed to the given files: a direct pytest or `node --test` run, or an npm
// script that is one, which takes the files after `--`. Null for any other command.
export function heldOutCommand(command: string, cwd: string, tests: string[], root: string): string | null {
  const direct = scopedCommand(command, cwd, tests);
  if (direct) return direct;
  const m = command.trim().match(/^npm\s+(?:test|t|run\s+([\w:.-]+)|run-script\s+([\w:.-]+))$/);
  if (!m) return null;
  const name = m[1] ?? m[2] ?? "test";
  let script: string | undefined;
  try {
    script = (JSON.parse(readFileSync(join(root, cwd, "package.json"), "utf8")) as { scripts?: Record<string, string> }).scripts?.[name];
  } catch {
    return null;
  }
  if (!script) return null;
  const scoped = scopedCommand(script, cwd, tests);
  return scoped ? `${command.trim()} -- ${scoped.slice(script.trim().length).trim()}` : null;
}

export type RunKind = "pass" | "assertion" | "load_error" | "other" | "timeout";

// Python's and Node's words for a test file that didn't load, and for an assertion that failed.
const LOAD_ERROR = /ERR_MODULE_NOT_FOUND|Cannot find module|does not provide an export named|SyntaxError|ERR_REQUIRE_ESM|ImportError|ModuleNotFoundError|ERROR collecting|errors? during collection/;
const ASSERTION = /ERR_ASSERTION|AssertionError|^E\s+assert\b/m;

export function runKind(out: Pick<RunOutcome, "exitCode" | "timedOut" | "output">): RunKind {
  if (out.timedOut) return "timeout";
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
    return done("not_measured", `held-out tasks run each change's own tests on their own, which needs a direct pytest or node --test command, or an npm script that is one; this component's is \`${test.command}\``);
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
    const t = await checkTask(run, input, test, c);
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

function taskOf(c: Candidate, result: HeldOutResult, why: HeldOutWhy, reason: string): HeldOutTask {
  return { commit: c.commit, date: c.date.slice(0, 10), subject: redact(c.subject).slice(0, 120), sourceFiles: c.source, testFiles: c.tests, result, why, reason, withTests: null, heldBack: null };
}

function diffOf(repo: string, c: Candidate, files: string[]): string {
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

async function checkTask(run: HeldOutRun, input: HeldOutInput, test: ContractCommand, c: Candidate): Promise<HeldOutTask> {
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
  for (let i = 0; i < HELD_OUT.headRuns; i++) head.push(await runOnce(run, input, command, test.cwd));
  if (head.includes("timeout")) return end("not_eligible", "timed_out", "its own tests timed out at the audited commit");
  const failed = head.filter((k) => k !== "pass").length;
  if (failed === head.length) return end("not_eligible", "fails_at_head", "its own tests fail at the audited commit");
  if (failed) return end("flaky", "flaky", `its own tests passed ${head.length - failed} of ${head.length} times at the audited commit, so it is left out`);
  const task = end("eligible", "eligible", "its own tests fail on an assertion with its source reverted, and pass at the audited commit");
  const sites = changedLineSites(run.tree, input.comp, addedLines(srcPatch), run.seed, HELD_OUT.faultsPerTask);
  if (!sites.length) return { ...task, reason: `${task.reason}; no fault can be planted on the lines it added` };
  task.withTests = await plantAll(run, input, sites, () => command);
  const held = reverseApply(diffOf(run.repo, c, c.tests), readIn(input.root));
  if (!held) return { ...task, reason: `${task.reason}; its test change doesn't come back out cleanly, so there is no held-back pass` };
  const reach = testsReaching(run.tree, input.comp);
  const inherited = (file: string) => (reach?.(file) ?? []).filter((t) => !c.addedTests.includes(t));
  task.heldBack = await withFiles(run, input.root, held, async () => {
    const clean = new Map<string, boolean>();
    return plantAll(run, input, sites, async (site) => {
      const tests = inherited(site.file);
      if (!tests.length) return null;
      const cmd = heldOutCommand(test.command, test.cwd, tests, input.root);
      if (!cmd) return undefined;
      if (!clean.has(cmd)) clean.set(cmd, (await runOnce(run, input, cmd, test.cwd)) === "pass");
      return clean.get(cmd) ? cmd : undefined;
    });
  });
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
  return {
    ...record,
    note: `Reported only: this section decides no level, and Levels 3 and 4 still come from agent PR outcomes. It looks at first-parent changes on the audited branch from ${record.window.from} to ${record.window.to}. A change is a task when its own tests fail on an assertion with its source reverted at the audited commit and pass twice there. Faults are then planted on the lines each task added, once with its tests and once with them held back: the tests an agent changing that code would inherit.`,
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
