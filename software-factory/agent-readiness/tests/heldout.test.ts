import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import {
  DEFAULT_Q6_THRESHOLDS,
  HELD_OUT,
  HELD_OUT_SCORED,
  addedLines,
  candidatesFor,
  changedLineSites,
  classifyProductionChanges,
  clusterBootstrap,
  evaluateHeldOutQ6,
  filterCleanHeldBackTests,
  heldOutBudget,
  heldOutCheck,
  heldOutCommand,
  heldOutReport,
  recentChanges,
  reverseApply,
  runKind,
  scoredHeldOutBudget,
  scoredHeldOutCheck,
} from "../skill/agent-readiness/scripts/lib/heldout.ts";
import type { HeldOutInput, HeldOutRun } from "../skill/agent-readiness/scripts/lib/heldout.ts";
import { writeStamped } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import type { RunOutcome } from "../skill/agent-readiness/scripts/lib/run.ts";
import {
  detectTestRunner,
  narrowRunnerCommand,
  parseJsonTestOutput,
  parseJunitXml,
  parseStructuredTestOutput,
} from "../skill/agent-readiness/scripts/lib/runners.ts";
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
  const commitSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
  return { repo, tree: copyOf(repo), commit: commitSha, seed: "test-seed", rubric, since: addDays(today(), -rubric.components.historyDays), budget, write: writeStamped, log: () => {} };
}

const bySubject = (c: HeldOutComponent) => Object.fromEntries(c.tasks.map((t) => [t.subject, `${t.result}/${t.why}`]));

describe("held-out check: reading a test run & structured runner parsing", () => {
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

  test("parses JUnit XML for passing, assertion failure, load error, and skipped test cases", () => {
    const xml = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testsuite name="math" tests="4" failures="1" errors="1" skipped="1">
    <testcase classname="math" name="test_add" time="0.012"/>
    <testcase classname="math" name="test_sub" time="0.005">
      <failure type="AssertionError" message="expected 3 to equal 4">assert 3 == 4</failure>
    </testcase>
    <testcase classname="math" name="test_skip">
      <skipped message="not supported"/>
    </testcase>
    <testcase classname="math" name="test_import">
      <error type="ImportError" message="ModuleNotFoundError: No module named 'foo'"/>
    </testcase>
  </testsuite>
</testsuites>`;
    const parsed = parseJunitXml(xml)!;
    assert.equal(parsed.format, "junit-xml");
    assert.equal(parsed.total, 4);
    assert.equal(parsed.passed, 1);
    assert.equal(parsed.failed, 1);
    assert.equal(parsed.errors, 1);
    assert.equal(parsed.skipped, 1);
    assert.equal(parsed.hasAssertionFailure, true);
    assert.equal(parsed.hasLoadError, true);
    assert.equal(runKind({ exitCode: 1, timedOut: false, output: xml }), "load_error");

    const assertOnlyXml = `<testsuite name="s"><testcase name="a"><failure message="bad">assert 1 == 2</failure></testcase></testsuite>`;
    assert.equal(runKind({ exitCode: 1, timedOut: false, output: assertOnlyXml }), "assertion");
    // Even if a wrapper exits 0 with failing JUnit XML, runKind detects the failure.
    assert.equal(runKind({ exitCode: 0, timedOut: false, output: assertOnlyXml }), "assertion");
  });

  test("parses Jest, Vitest, pytest, Go, Cargo, and Node JSON test outputs", () => {
    const jestJson = JSON.stringify({
      numTotalTests: 2,
      numPassedTests: 1,
      numFailedTests: 1,
      numRuntimeErrorTestSuites: 0,
      testResults: [
        {
          name: "test/a.test.ts",
          status: "failed",
          assertionResults: [
            { fullName: "adds", status: "passed", failureMessages: [] },
            { fullName: "subs", status: "failed", failureMessages: ["expect(1).toBe(2)"] },
          ],
        },
      ],
    });
    const j = parseJsonTestOutput(jestJson)!;
    assert.equal(j.format, "jest-json");
    assert.equal(j.passed, 1);
    assert.equal(j.failed, 1);
    assert.equal(j.hasAssertionFailure, true);
    assert.equal(runKind({ exitCode: 1, timedOut: false, output: jestJson }), "assertion");

    const vitestJson = JSON.stringify({
      numTotalTests: 1,
      startTime: 1700000000000,
      snapshot: {},
      testResults: [
        {
          name: "test/broken.test.ts",
          status: "failed",
          message: "Cannot find module '../src/missing.js'",
          assertionResults: [],
        },
      ],
    });
    const v = parseStructuredTestOutput(vitestJson)!;
    assert.equal(v.format, "vitest-json");
    assert.equal(v.hasLoadError, true);
    assert.equal(runKind({ exitCode: 1, timedOut: false, output: vitestJson }), "load_error");

    const pytestJson = JSON.stringify({
      summary: { passed: 1, failed: 1, total: 2 },
      tests: [
        { nodeid: "tests/test_a.py::test_ok", outcome: "passed" },
        { nodeid: "tests/test_a.py::test_bad", outcome: "failed", call: { longrepr: "E       assert 1 == 2" } },
      ],
    });
    const py = parseJsonTestOutput(pytestJson)!;
    assert.equal(py.format, "pytest-json");
    assert.equal(py.passed, 1);
    assert.equal(py.failed, 1);
    assert.equal(py.hasAssertionFailure, true);

    const goNdjson = [
      JSON.stringify({ Action: "run", Package: "example.com/pkg", Test: "TestAdd" }),
      JSON.stringify({ Action: "output", Package: "example.com/pkg", Test: "TestAdd", Output: "    add_test.go:10: expected 3 got 4\n" }),
      JSON.stringify({ Action: "fail", Package: "example.com/pkg", Test: "TestAdd", Elapsed: 0.01 }),
    ].join("\n");
    const goParsed = parseJsonTestOutput(goNdjson)!;
    assert.equal(goParsed.format, "go-test-json");
    assert.equal(goParsed.failed, 1);
    assert.equal(runKind({ exitCode: 1, timedOut: false, output: goNdjson }), "assertion");

    const goBuildFail = JSON.stringify({ Action: "build-fail", ImportPath: "example.com/pkg", Output: "undefined: Foo" });
    assert.equal(runKind({ exitCode: 1, timedOut: false, output: goBuildFail }), "load_error");

    const cargoNdjson = [
      JSON.stringify({ type: "test", event: "ok", name: "math::test_add" }),
      JSON.stringify({ type: "test", event: "failed", name: "math::test_sub", stdout: "assertion `left == right` failed\n  left: 1\n right: 2" }),
    ].join("\n");
    const cargoParsed = parseJsonTestOutput(cargoNdjson)!;
    assert.equal(cargoParsed.format, "cargo-test-json");
    assert.equal(cargoParsed.passed, 1);
    assert.equal(cargoParsed.failed, 1);
    assert.equal(cargoParsed.hasAssertionFailure, true);
  });
});

describe("held-out check: multi-runner narrowing across 6 runners", () => {
  const root = mkdtempSync(join(tmpdir(), "heldout-cmd-"));
  write(root, {
    "package.json": JSON.stringify({
      scripts: {
        test: "node --test",
        unit: "node --test --test-reporter=tap",
        jest: "jest",
        vitest: "vitest",
        vitestRun: "vitest run",
      },
    }),
    "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
  });

  test("narrows pytest, node --test, vitest, jest, go test, and cargo test", () => {
    assert.equal(heldOutCommand("npm run test", ".", ["test/a.test.js"], root), "npm run test -- test/a.test.js");
    assert.equal(heldOutCommand("npm test", ".", ["test/a.test.js", "test/b.test.js"], root), "npm test -- test/a.test.js test/b.test.js");
    assert.equal(heldOutCommand("npm run unit", ".", ["test/a.test.js"], root), "npm run unit -- test/a.test.js");
    assert.equal(heldOutCommand("node --test", ".", ["test/a.test.js"], root), "node --test test/a.test.js");
    assert.equal(heldOutCommand("python -m pytest -q", ".", ["tests/test_a.py"], root), "python -m pytest -q tests/test_a.py");
    assert.equal(heldOutCommand("npm run jest", ".", ["test/a.test.js"], root), "npm run jest -- --runTestsByPath test/a.test.js");
    assert.equal(heldOutCommand("npx jest", ".", ["test/a.test.js"], root), "npx jest --runTestsByPath test/a.test.js");
    assert.equal(heldOutCommand("npm run vitest", ".", ["test/a.test.ts"], root), "npm run vitest -- run test/a.test.ts");
    assert.equal(heldOutCommand("npm run vitestRun", ".", ["test/a.test.ts"], root), "npm run vitestRun -- test/a.test.ts");
    assert.equal(heldOutCommand("npx vitest run", ".", ["test/a.test.ts"], root), "npx vitest run test/a.test.ts");
    assert.equal(heldOutCommand("go test -race ./...", ".", ["pkg/math/add_test.go", "pkg/math/sub_test.go", "cmd/app_test.go"], root), "go test -race ./cmd ./pkg/math");
    assert.equal(heldOutCommand("cargo test --locked", ".", ["tests/integration.rs"], root), "cargo test --locked -p demo --test integration");
    assert.equal(detectTestRunner("vitest run"), "vitest");
    assert.equal(detectTestRunner("cargo test"), "cargo");
    assert.equal(narrowRunnerCommand("pnpm vitest", ".", ["src/a.test.ts"])?.command, "pnpm vitest run src/a.test.ts");
  });

  test("unsupported commands and shell metacharacters are rejected", () => {
    assert.equal(heldOutCommand("make test", ".", ["test/a.test.js"], root), null);
    assert.equal(heldOutCommand("npm run missing", ".", ["test/a.test.js"], root), null);
    assert.equal(heldOutCommand("pytest && echo ok", ".", ["tests/test_a.py"], root), null);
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

  test("classifyProductionChanges includes source-only production changes in the denominator", () => {
    const { dir } = historyRepo();
    write(dir, { "src/only_prod.js": "export function double(x) {\n  return x * 2;\n}\n" });
    commit(dir, "Prod change without tests", 5);
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    const changes = recentChanges(dir, head, addDays(today(), -90))!;
    const pool = classifyProductionChanges(changes, comp, rubric);
    assert.equal(pool.withoutTests.length, 1);
    assert.equal(pool.withoutTests[0].subject, "Prod change without tests");
    assert.equal(pool.allProduction.length, pool.candidates.length + pool.withoutTests.length);
  });
});

describe("held-out check: scored Q6 (survivorship bias, cluster bootstrap, 5 HEAD runs, clean held-back filter)", () => {
  test("default time budget is raised for scored held-out sweeps", () => {
    assert.ok(HELD_OUT.componentMinutes >= 45);
    assert.ok(HELD_OUT.totalMinutes >= 120);
    assert.equal(HELD_OUT_SCORED.minTasks, 10);
    assert.equal(HELD_OUT_SCORED.headRuns, 5);
    assert.equal(HELD_OUT_SCORED.nonQualifierSampleSize, 10);
    assert.equal(HELD_OUT_SCORED.nonQualifierFaultsPerChange, 3);
    const b = scoredHeldOutBudget();
    assert.equal(b.componentMs, 45 * 60_000);
    assert.equal(b.totalMs, 120 * 60_000);
  });

  test("clusterBootstrap resamples at the change level deterministically", () => {
    // 10 heterogeneous clusters: 7 catch 3/3, 3 catch 0/3 => 21/30 = 0.70 point estimate.
    const clusters = [
      ...Array.from({ length: 7 }, (_, i) => ({ id: `good-${i}`, caught: 3, decided: 3 })),
      ...Array.from({ length: 3 }, (_, i) => ({ id: `bad-${i}`, caught: 0, decided: 3 })),
    ];
    const a = clusterBootstrap(clusters, { seed: "s1", confidence: 0.95, resamples: 2000 });
    const b = clusterBootstrap(clusters, { seed: "s1", confidence: 0.95, resamples: 2000 });
    assert.deepEqual(a, b, "same seed yields identical bootstrap interval");
    assert.equal(a.clusters, 10);
    assert.equal(a.faultsDecided, 30);
    assert.equal(a.faultsCaught, 21);
    assert.ok(Math.abs(a.pointEstimate - 0.7) < 1e-9);
    // Change-level bootstrap accounts for correlation (wider CI than naive independent per-fault CI).
    assert.ok(a.lowerBound < 0.5, `expected correlated cluster lower bound < 0.5, got ${a.lowerBound}`);
    assert.ok(a.upperBound > 0.85, `expected correlated cluster upper bound > 0.85, got ${a.upperBound}`);
  });

  test("filterCleanHeldBackTests excludes held-back test files that already fail on clean HEAD", async () => {
    const { clean, filteredOut } = await filterCleanHeldBackTests(
      ["test/a.test.js", "test/broken.test.js", "test/b.test.js"],
      async (f) => f !== "test/broken.test.js",
    );
    assert.deepEqual(clean, ["test/a.test.js", "test/b.test.js"]);
    assert.deepEqual(filteredOut, ["test/broken.test.js"]);
  });

  test("evaluateHeldOutQ6 requires >= 10 tasks before scoring met or not_met", () => {
    const mkTask = (i: number) => ({
      commit: `c${i}`,
      date: "2026-11-01",
      subject: `task ${i}`,
      sourceFiles: ["src/a.js"],
      testFiles: ["test/a.test.js"],
      result: "eligible" as const,
      why: "eligible" as const,
      reason: "ok",
      withTests: { planted: 3, caught: 3, survived: 0, notRun: 0 },
      heldBack: { planted: 3, caught: 2, survived: 1, notRun: 0 },
    });

    const nine = Array.from({ length: 9 }, (_, i) => mkTask(i));
    const full9 = clusterBootstrap(nine.map((t) => ({ id: t.commit, caught: 3, decided: 3 })), { seed: "x" });
    const held9 = clusterBootstrap(nine.map((t) => ({ id: t.commit, caught: 2, decided: 3 })), { seed: "x" });
    const base = {
      state: "measured" as const,
      reason: "ok",
      attrition: { totalProductionChanges: 15, withTestChanges: 12, withoutTestChanges: 3, attemptedCandidates: 12, eligibleTasks: 9, nonQualifyingTotal: 6, attritionCount: 6, attritionRate: 0.4, byWhy: {} },
      cleanHead: { runs: 5, passed: 5, failed: 0, timeouts: 0, flaky: false, flakeRate: 0, failingTests: [] },
      nonQualifierSample: { sampledChanges: 3, attemptedChanges: 3, faultsPerChange: 3, tally: { planted: 9, caught: 6, survived: 3, notRun: 0 }, catchRate: 6 / 9, changes: [] },
    };

    const underMin = evaluateHeldOutQ6({ ...base, tasks: nine, fullSuiteBootstrap: full9, heldBackBootstrap: held9 });
    assert.equal(underMin.verdict, "not_measured");
    assert.match(underMin.reasons[0], /at least 10 are required/);

    const ten = Array.from({ length: 10 }, (_, i) => mkTask(i));
    const full10 = clusterBootstrap(ten.map((t) => ({ id: t.commit, caught: 3, decided: 3 })), { seed: "x" });
    const held10 = clusterBootstrap(ten.map((t) => ({ id: t.commit, caught: 2, decided: 3 })), { seed: "x" });
    const metRes = evaluateHeldOutQ6({ ...base, tasks: ten, fullSuiteBootstrap: full10, heldBackBootstrap: held10 });
    assert.equal(metRes.verdict, "met");
    assert.equal(metRes.evaluatedTasks, 10);

    // Flaky clean HEAD causes not_met even with 10 strong tasks.
    const flakyRes = evaluateHeldOutQ6({
      ...base,
      cleanHead: { runs: 5, passed: 3, failed: 2, timeouts: 0, flaky: true, flakeRate: 0.4, failingTests: ["test_flake"] },
      tasks: ten,
      fullSuiteBootstrap: full10,
      heldBackBootstrap: held10,
    });
    assert.equal(flakyRes.verdict, "not_met");
    assert.match(flakyRes.reasons.join("; "), /clean HEAD baseline flake rate/);
  });

  test("scoredHeldOutCheck runs 5 clean HEAD passes, reports attrition, samples non-qualifiers, and scores >= 10 tasks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "heldout-scored-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    const baseSrc = 'export function baseFn(x) {\n  return x + 1;\n}\n';
    const baseTest = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { baseFn } from "../src/base.js";\n\ntest("base", () => {\n  assert.equal(baseFn(1), 2);\n});\n';
    // Include one pre-existing failing test file that must be filtered out from held-back tests.
    const brokenTest = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { fn0 } from "../src/m0.js";\n\ntest("already fails at HEAD", () => {\n  assert.equal(fn0(5), 999999);\n});\n';
    const files: Record<string, string> = { "package.json": PKG, "src/base.js": baseSrc, "test/base.test.js": baseTest };
    // Create 10 modules with baseline tests + inherited tests so each change modifies existing code cleanly.
    for (let i = 0; i < 10; i++) {
      files[`src/m${i}.js`] = `export function fn${i}(n) {\n  return n > ${i + 5};\n}\n`;
      files[`test/m${i}.test.js`] = `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { fn${i} } from "../src/m${i}.js";\n\ntest("m${i} basic", () => {\n  assert.equal(fn${i}(${i + 10}), true);\n});\n`;
      files[`test/m${i}_inherited.test.js`] = `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { fn${i} } from "../src/m${i}.js";\n\ntest("m${i} inherited", () => {\n  assert.equal(fn${i}(${i + 5}), true);\n  assert.equal(fn${i}(${i + 4}), false);\n});\n`;
    }
    files["src/nonqual.js"] = "export function nq(n) {\n  return n > 1;\n}\n";
    files["src/nonqual2.js"] = "export function nq2(n) {\n  return n > 3;\n}\n";
    files["test/nonqual.test.js"] = 'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { nq } from "../src/nonqual.js";\nimport { nq2 } from "../src/nonqual2.js";\n\ntest("nq", () => {\n  assert.equal(nq(2), true);\n  assert.equal(nq(0), false);\n  assert.equal(nq2(5), true);\n});\n';
    write(dir, files);
    commit(dir, "Initial commit", 120);

    // 10 qualifying production+test changes
    for (let i = 0; i < 10; i++) {
      write(dir, {
        [`src/m${i}.js`]: `export function fn${i}(n) {\n  return n >= ${i + 5};\n}\n`,
        [`test/m${i}.test.js`]:
          readFileSync(join(dir, `test/m${i}.test.js`), "utf8") +
          `\ntest("m${i} boundary", () => {\n  assert.equal(fn${i}(${i + 5}), true);\n  assert.equal(fn${i}(${i + 4}), false);\n});\n`,
      });
      commit(dir, `Fix boundary m${i}`, 60 - i * 3);
    }
    // 2 non-qualifying production-only changes (no test edits)
    write(dir, { "src/nonqual.js": "export function nq(n) {\n  return n >= 2;\n}\n" });
    commit(dir, "Prod-only tweak 1", 10);
    write(dir, { "src/nonqual2.js": "export function nq2(n) {\n  return n >= 4;\n}\n" });
    commit(dir, "Prod-only tweak 2", 8);
    // Add broken test that fails on clean HEAD to verify held-back filtering.
    write(dir, { "test/broken_head.test.js": brokenTest });
    commit(dir, "Add broken test file", 5);

    const root = copyOf(dir);
    const run = runFor(dir, scoredHeldOutBudget());
    // Pass base test command pointing to clean tests for baseline + full command narrowing
    const cleanHeadCalls: string[] = [];
    const baseExec = hostExec(root);
    const wrappedExec: HeldOutInput["exec"] = async (command, cwd, sec) => {
      if (command === "npm run test") {
        cleanHeadCalls.push(command);
        // Run clean base test for the 5 clean HEAD baseline runs (excluding broken_head.test.js)
        return baseExec("npm run test -- test/base.test.js", cwd, sec);
      }
      return baseExec(command, cwd, sec);
    };

    const res = await scoredHeldOutCheck(run, [{ comp, test: testCmd, root, exec: wrappedExec }], {
      thresholds: { ...DEFAULT_Q6_THRESHOLDS, minTasks: 10 },
    });
    assert.equal(res.scored, true);
    const c = res.components[0];
    assert.equal(c.runner, "node-test");
    assert.equal(c.cleanHead.runs, 5);
    assert.equal(c.cleanHead.passed, 5);
    assert.equal(c.cleanHead.flaky, false);
    assert.equal(cleanHeadCalls.length, 5);
    assert.equal(c.attrition.totalProductionChanges, 12, "all 12 production changes (10 with tests + 2 without) in denominator");
    assert.equal(c.attrition.withoutTestChanges, 2);
    assert.equal(c.attrition.eligibleTasks, 10);
    assert.equal(c.attrition.attritionCount, 2);
    assert.ok(Math.abs(c.attrition.attritionRate - 2 / 12) < 1e-9);
    assert.equal(c.nonQualifierSample.sampledChanges, 2);
    assert.ok(c.nonQualifierSample.tally.planted > 0);
    assert.ok(c.filteredHeldBackTests.includes("test/broken_head.test.js"), `expected broken_head.test.js filtered out, got ${JSON.stringify(c.filteredHeldBackTests)}`);
    assert.equal(c.fullSuiteBootstrap.clusters, 10);
    assert.equal(c.heldBackBootstrap.clusters, 10);
    assert.equal(c.q6.verdict, "met", JSON.stringify(c.q6));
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
    assert.match(make.reason, /pytest, node --test, vitest, jest, go test, or cargo test/);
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
    assert.equal(onReport.details.heldOut.scored, true);
    assert.equal(onReport.details.heldOut.components[0].state, "blocked", "no repo command ran on this machine, so the tests never passed here");
    assert.equal(onReport.maturity.level, offReport.maturity.level);
    assert.match(readFileSync(join(on, ".agent-readiness/latest/report.md"), "utf8"), /### Held-out check on recent changes \(Q6, scored for Level 3\)/);
  });
});
