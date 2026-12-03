import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { HELD_OUT, addedLines, candidatesFor, changedLineSites, heldOutBudget, heldOutCheck, heldOutCommand, heldOutReport, recentChanges, reverseApply, runKind } from "../skill/agent-readiness/scripts/lib/heldout.ts";
import type { HeldOutInput, HeldOutRun } from "../skill/agent-readiness/scripts/lib/heldout.ts";
import { writeStamped } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import type { RunOutcome } from "../skill/agent-readiness/scripts/lib/run.ts";
import type { Component, ContractCommand, HeldOutComponent } from "../skill/agent-readiness/scripts/lib/types.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { addDays, today } from "../skill/agent-readiness/scripts/lib/util.ts";
import { materialize, readiness } from "../support/tools/fixture.ts";

const rubric = loadRubric("2026-12-beta");
const comp = { id: "app", path: ".", language: "js", manifest: "package.json", scripts: { test: "node --test" }, changes: 1, changeShare: 1, assessed: true, packageManager: "npm" } as Component;
const testCmd = { id: "cmd-test", kind: "test", component: "app", cwd: ".", command: "npm run test", timeoutSec: 120 } as ContractCommand;

function write(dir: string, files: Record<string, string>): void {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, f)), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
}

function commit(dir: string, message: string, daysAgo: number, author = "Contributor A <a@example.com>"): string {
  const date = new Date(Date.now() - daysAgo * 86_400_000).toISOString();
  const [name, email] = author.replace(">", "").split(" <");
  const env = { ...process.env, GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  execFileSync("git", ["-c", "commit.gpgsign=false", "add", "-A"], { cwd: dir, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", message], { cwd: dir, env });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

const PKG = JSON.stringify({ name: "app", version: "1.0.0", type: "module", scripts: { test: "node --test" } });
const SRC = 'export function isBig(n) {\n  return n > 10;\n}\n\nexport function half(n) {\n  return n / 2;\n}\n';
const TEST = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { half, isBig } from "../src/math.js";\n\ntest("half", () => {\n  assert.equal(half(4), 2);\n});\n';

// A repo with one change of each kind the check tells apart.
function historyRepo(): { dir: string; shas: Record<string, string> } {
  const dir = mkdtempSync(join(tmpdir(), "heldout-repo-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  write(dir, { "package.json": PKG, "src/math.js": SRC, "test/math.test.js": TEST, "src/util.js": 'export const VERSION = "1";\n', "test/util.test.js": 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { VERSION } from "../src/util.js";\n\n// more\ntest("version", () => {\n  assert.equal(VERSION, "1");\n});\n' });
  const shas: Record<string, string> = {};
  shas.root = commit(dir, "Initial commit", 120);
  write(dir, { "src/math.js": SRC.replace("n > 10", "n >= 10"), "test/math.test.js": TEST + '\ntest("isBig", () => {\n  assert.equal(isBig(10), true);\n  assert.equal(isBig(9), false);\n});\n' });
  shas.fix = commit(dir, "Fix isBig at 10", 60);
  write(dir, { "src/clamp.js": "export function clamp(n) {\n  if (n > 10) {\n    return 10;\n  }\n  return n;\n}\n", "test/clamp.test.js": 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { clamp } from "../src/clamp.js";\n\ntest("clamp", () => {\n  assert.equal(clamp(11), 10);\n  assert.equal(clamp(3), 3);\n});\n' });
  shas.feature = commit(dir, "Add clamp", 50);
  write(dir, { "src/math.js": readFileSync(join(dir, "src/math.js"), "utf8").replace("n / 2", "n * 0.5"), "test/math.test.js": readFileSync(join(dir, "test/math.test.js"), "utf8").replace("assert.equal(half(4), 2);", "assert.equal(half(4), 2);\n  assert.equal(half(10), 5);") });
  shas.refactor = commit(dir, "Write half as a product", 40);
  const util = (f: string, from: string, to: string) => write(dir, { [f]: readFileSync(join(dir, f), "utf8").replace(from, to) });
  util("test/util.test.js", "// more", "// more tests later");
  shas.testsOnly = commit(dir, "Note more tests", 30);
  util("src/util.js", '"1"', '"2"');
  util("test/util.test.js", '"1"', '"2"');
  shas.bot = commit(dir, "Bump", 25, "dependabot[bot] <bot@example.com>");
  write(dir, { "package.json": PKG.replace("1.0.0", "1.1.0") });
  util("src/util.js", '"2"', '"3"');
  util("test/util.test.js", '"2"', '"3"');
  shas.manifest = commit(dir, "Release 1.1.0", 20);
  return { dir, shas };
}

// Without the runner's own marker, which makes a nested `node --test` skip its files.
const childEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== "NODE_TEST_CONTEXT"));

function hostExec(root: string): HeldOutInput["exec"] {
  return async (command, cwd, timeoutSec) => {
    const started = Date.now();
    const r = spawnSync("sh", ["-c", command], { cwd: join(root, cwd), encoding: "utf8", timeout: timeoutSec * 1000, env: childEnv });
    return { exitCode: r.status, timedOut: r.signal === "SIGTERM", durationMs: Date.now() - started, output: `${r.stdout ?? ""}${r.stderr ?? ""}` };
  };
}

function copyOf(repo: string): string {
  const root = join(mkdtempSync(join(tmpdir(), "heldout-copy-")), "work");
  cpSync(repo, root, { recursive: true, filter: (p) => !p.includes(`${join(repo, ".git")}`) });
  return root;
}

function runFor(repo: string, budget = heldOutBudget()): HeldOutRun {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  return { repo, tree: copyOf(repo), commit, seed: "test-seed", rubric, since: addDays(today(), -rubric.components.historyDays), budget, write: writeStamped, log: () => {} };
}

const bySubject = (c: HeldOutComponent) => Object.fromEntries(c.tasks.map((t) => [t.subject, `${t.result}/${t.why}`]));

describe("held-out check: reading a test run", () => {
  test("an assertion, a file that didn't load, another error, a pass and a timeout are told apart", () => {
    const out = (exitCode: number | null, output: string, timedOut = false): Pick<RunOutcome, "exitCode" | "timedOut" | "output"> => ({ exitCode, output, timedOut });
    assert.equal(runKind(out(0, "# pass 3")), "pass");
    assert.equal(runKind(out(1, "  code: 'ERR_ASSERTION'\n  name: 'AssertionError'")), "assertion");
    assert.equal(runKind(out(1, "E       assert 3 == 4\nFAILED test_x.py::test_add")), "assertion");
    assert.equal(runKind(out(1, "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/w/src/clamp.js'")), "load_error");
    assert.equal(runKind(out(1, "SyntaxError: The requested module '../src/a.js' does not provide an export named 'b'")), "load_error");
    assert.equal(runKind(out(2, "ImportError while importing test module\nE   ModuleNotFoundError: No module named 'pkg.new'")), "load_error");
    assert.equal(runKind(out(1, "TypeError: add is not a function")), "other");
    assert.equal(runKind(out(null, "", true)), "timeout");
  });
});

describe("held-out check: narrowing the test command", () => {
  const root = mkdtempSync(join(tmpdir(), "heldout-cmd-"));
  write(root, { "package.json": JSON.stringify({ scripts: { test: "node --test", unit: "node --test --test-reporter=tap", jest: "jest" } }) });
  test("a direct pytest or node --test run, or an npm script that is one", () => {
    assert.equal(heldOutCommand("npm run test", ".", ["test/a.test.js"], root), "npm run test -- test/a.test.js");
    assert.equal(heldOutCommand("npm test", ".", ["test/a.test.js", "test/b.test.js"], root), "npm test -- test/a.test.js test/b.test.js");
    assert.equal(heldOutCommand("npm run unit", ".", ["test/a.test.js"], root), "npm run unit -- test/a.test.js");
    assert.equal(heldOutCommand("node --test", ".", ["test/a.test.js"], root), "node --test test/a.test.js");
    assert.equal(heldOutCommand("python -m pytest -q", ".", ["tests/test_a.py"], root), "python -m pytest -q tests/test_a.py");
  });
  test("anything else isn't narrowed, so the check says it can't apply", () => {
    assert.equal(heldOutCommand("npm run jest", ".", ["test/a.test.js"], root), null);
    assert.equal(heldOutCommand("go test ./...", ".", ["a_test.go"], root), null);
    assert.equal(heldOutCommand("npm run missing", ".", ["test/a.test.js"], root), null);
  });
});

describe("held-out check: reverting a change at the audited commit", () => {
  test("a change comes back out of later code, a created file is removed, and a clash is refused", () => {
    const { dir, shas } = historyRepo();
    const patch = (sha: string, files: string[]) => execFileSync("git", ["diff", `${sha}^`, sha, "--", ...files], { cwd: dir, encoding: "utf8" });
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null);
    const fix = reverseApply(patch(shas.fix, ["src/math.js"]), read)!;
    assert.match(fix.get("src/math.js")!, /return n > 10;/);
    assert.match(fix.get("src/math.js")!, /n \* 0\.5/, "the later refactor stays");
    assert.equal(reverseApply(patch(shas.feature, ["src/clamp.js"]), read)!.get("src/clamp.js"), null);
    assert.equal(reverseApply(patch(shas.fix, ["src/math.js"]), () => "something else entirely\n"), null);
  });

  test("faults go only on lines the change added", () => {
    const { dir, shas } = historyRepo();
    const added = addedLines(execFileSync("git", ["diff", `${shas.fix}^`, shas.fix, "--", "src/math.js"], { cwd: dir, encoding: "utf8" }));
    assert.deepEqual([...added.get("src/math.js")!], ["return n >= 10;"]);
    const sites = changedLineSites(dir, comp, added, "seed", 3);
    assert.ok(sites.length > 0);
    for (const s of sites) assert.equal(s.before.trim(), "return n >= 10;");
    assert.deepEqual(changedLineSites(dir, comp, added, "seed", 3), sites, "the same seed picks the same faults");
  });
});

describe("held-out check: mining recent changes", () => {
  test("first-parent changes by people that touch source and tests; a merge is one change", () => {
    const { dir, shas } = historyRepo();
    execFileSync("git", ["checkout", "-q", "-b", "topic"], { cwd: dir });
    write(dir, { "src/math.js": readFileSync(join(dir, "src/math.js"), "utf8").replace("n * 0.5", "n * 0.5 + 0"), "test/math.test.js": readFileSync(join(dir, "test/math.test.js"), "utf8") + "// topic\n" });
    const branchCommit = commit(dir, "Topic work", 10);
    execFileSync("git", ["checkout", "-q", "main"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=Contributor B", "-c", "user.email=b@example.com", "merge", "-q", "--no-ff", "-m", "Merge topic", "topic"], { cwd: dir });
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    const changes = recentChanges(dir, head, addDays(today(), -90))!;
    assert.ok(!changes.some((c) => c.commit === branchCommit), "a commit on the merged branch isn't a change of its own");
    assert.ok(!changes.some((c) => c.commit === shas.root), "the root commit has no parent to revert to");
    const merge = changes.find((c) => c.subject === "Merge topic")!;
    assert.deepEqual(merge.files.map((f) => f.path).sort(), ["src/math.js", "test/math.test.js"]);
    const found = candidatesFor(changes, comp, rubric);
    assert.deepEqual(found.map((c) => c.subject).sort(), ["Add clamp", "Fix isBig at 10", "Merge topic", "Release 1.1.0", "Write half as a product"]);
    assert.equal(found.find((c) => c.subject === "Release 1.1.0")!.manifest, "package.json");
    assert.deepEqual(found.find((c) => c.subject === "Add clamp")!.addedTests, ["test/clamp.test.js"]);
    assert.deepEqual(candidatesFor(changes, comp, rubric).map((c) => c.commit), found.map((c) => c.commit), "the same order every time");
  });
});

describe("held-out check: end to end on a small repo", () => {
  test("a fix is a task, a new file's test that can't load and a test that passes either way aren't, and a manifest change is skipped", async () => {
    const { dir } = historyRepo();
    const run = runFor(dir);
    const root = copyOf(dir);
    const record = await heldOutCheck(run, [{ comp, test: testCmd, root, exec: hostExec(root) }]);
    const c = record.components[0];
    assert.deepEqual(bySubject(c), { "Fix isBig at 10": "eligible/eligible", "Add clamp": "not_eligible/load_error", "Write half as a product": "not_eligible/passed_reverted", "Release 1.1.0": "skipped/dependency_change" });
    assert.equal(c.state, "not_measured", `only 1 task, under ${HELD_OUT.minTasks}`);
    assert.match(c.reason, /only 1 of the 4 recent changes .* at least 3 are needed/);
    const fix = c.tasks.find((t) => t.subject === "Fix isBig at 10")!;
    assert.ok(fix.withTests!.caught > 0, JSON.stringify(fix));
    assert.equal(fix.heldBack!.caught, 0, "without its test, nothing else checks isBig");
    assert.equal(readFileSync(join(root, "src/math.js"), "utf8"), readFileSync(join(dir, "src/math.js"), "utf8"), "every file is put back");
    assert.ok(!existsSync(join(root, "src/clamp.js.orig")));
    const report = heldOutReport(record, rubric);
    assert.equal(report.scored, false);
    assert.match(report.components[0].summary, /^Not yet measured: only 1 of the 4/);
  });

  test("tests that pass once and fail once at the audited commit make the change flaky, never a task", async () => {
    const { dir } = historyRepo();
    const root = copyOf(dir);
    const exec = hostExec(root);
    let headRuns = 0;
    const flaky: HeldOutInput["exec"] = async (command, cwd, sec) => {
      const out = await exec(command, cwd, sec);
      if (!command.includes("math.test.js") || runKind(out) !== "pass") return out;
      return ++headRuns % 2 === 0 ? { ...out, exitCode: 1, output: "AssertionError: flaked" } : out;
    };
    const c = (await heldOutCheck(runFor(dir), [{ comp, test: testCmd, root, exec: flaky }])).components[0];
    assert.equal(bySubject(c)["Fix isBig at 10"], "flaky/flaky");
  });

  test("a spent budget, a shallow clone and an unnarrowed command block or leave it unmeasured, with the reason", async () => {
    const { dir } = historyRepo();
    const root = copyOf(dir);
    const spent = (await heldOutCheck(runFor(dir, heldOutBudget(0, 0)), [{ comp, test: testCmd, root, exec: hostExec(root) }])).components[0];
    assert.equal(spent.state, "blocked");
    assert.match(spent.reason, /held-out budget/);
    assert.ok(spent.tasks.every((t) => t.why === "budget" || t.why === "dependency_change"));
    const shallow = join(mkdtempSync(join(tmpdir(), "heldout-shallow-")), "s");
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${dir}`, shallow]);
    const s = (await heldOutCheck(runFor(shallow), [{ comp, test: testCmd, root, exec: hostExec(root) }])).components[0];
    assert.equal(s.state, "blocked");
    assert.match(s.reason, /shallow/);
    const make = (await heldOutCheck(runFor(dir), [{ comp, test: { ...testCmd, command: "make test" }, root, exec: hostExec(root) }])).components[0];
    assert.equal(make.state, "not_measured");
    assert.match(make.reason, /direct pytest or node --test command/);
  });
});

describe("held-out check: off by default", () => {
  test("without --held-out the report has no held-out section; with it, the section is there and valid", () => {
    const off = materialize("healthy-node");
    assert.equal(readiness(off, ["audit", "--tier", "local-exec", "--runtime", "none"]).code, 0);
    const offReport = JSON.parse(readFileSync(join(off, ".agent-readiness/latest/report.json"), "utf8"));
    assert.equal("heldOut" in offReport.details, false);
    assert.doesNotMatch(readFileSync(join(off, ".agent-readiness/latest/report.md"), "utf8"), /Held-out check/);
    const on = materialize("healthy-node");
    assert.equal(readiness(on, ["audit", "--tier", "local-exec", "--runtime", "none", "--held-out"]).code, 0);
    const onReport = JSON.parse(readFileSync(join(on, ".agent-readiness/latest/report.json"), "utf8"));
    assert.deepEqual(validateAgainst("report", onReport), []);
    assert.equal(onReport.details.heldOut.scored, false);
    assert.equal(onReport.details.heldOut.components[0].state, "blocked", "no repo command ran on this machine, so the tests never passed here");
    assert.equal(onReport.maturity.level, offReport.maturity.level);
    assert.match(readFileSync(join(on, ".agent-readiness/latest/report.md"), "utf8"), /### Held-out check on recent changes \(reported, not scored\)/);
  });
});
