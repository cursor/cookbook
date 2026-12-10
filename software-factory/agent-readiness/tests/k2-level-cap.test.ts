import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { testCounts } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { isRunnableCiCommand } from "../skill/agent-readiness/scripts/lib/languages/ci-helpers.ts";
import { dotnetTestCounts } from "../skill/agent-readiness/scripts/lib/languages/dotnet.ts";
import { goTestCounts } from "../skill/agent-readiness/scripts/lib/languages/go.ts";
import { jvmTestCounts } from "../skill/agent-readiness/scripts/lib/languages/jvm.ts";
import { phpTestCounts } from "../skill/agent-readiness/scripts/lib/languages/php.ts";
import { rubyTestCounts } from "../skill/agent-readiness/scripts/lib/languages/ruby.ts";
import { rustTestCounts } from "../skill/agent-readiness/scripts/lib/languages/rust.ts";
import { componentLevel } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { countTests, evidenceFromPhase, failingComponents, newBudget, orderPhaseResults, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import type { RunOutcome } from "../skill/agent-readiness/scripts/lib/run.ts";
import type { CompStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { CondId, CondState, ContractCommand, Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import { verdictOf } from "../skill/agent-readiness/scripts/lib/verdict.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const rubric = loadRubric(latestRubricVersion());

function levelOf(states: CompStates) {
  const map = Object.fromEntries(Object.entries(states).map(([k, v]) => [k, v.state])) as Record<CondId, CondState>;
  return componentLevel(rubric, map);
}

function fakeContainerExecutor(root: string, handler: (command: string, cwd: string) => RunOutcome): Executor {
  return {
    where: "container",
    strength: "clean_replay",
    image: "node:22-bookworm-slim",
    imageSource: "audit",
    root,
    networkOff: false,
    exec: async (command, cwd) => handler(command, cwd),
    offline: () => true,
    online: () => true,
    close: () => {},
  };
}

function outcome(exitCode: number, output: string, timedOut = false): RunOutcome {
  return { exitCode, output, timedOut, durationMs: 25 };
}

describe("K2: failed or blocked clean installs never promote to Level >= 1", () => {
  test("blocked declared primary install is emitted before its passing fallback and rescued, while a real primary fail still caps at Level 0", async () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.evidence = [];
    audit.contract = [
      { id: "cmd-repo-doctor", kind: "doctor", component: "*", cwd: ".", command: "node --version", source: "readiness", reason: "doctor", timeoutSec: 30 },
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "custom-tool restore && npm ci", source: ".cursor/environment.json install", reason: "declared install", timeoutSec: 600 },
      { id: "cmd-repo-frozen-install", kind: "install", component: "*", cwd: ".", command: "npm ci", source: "readiness", reason: "frozen fallback", timeoutSec: 600, fallbackFor: "cmd-repo-install" },
      { id: "cmd-app-test", kind: "test", component: "app", cwd: "app", command: "npm test", source: "app/package.json scripts.test", reason: "test", timeoutSec: 600 },
    ];
    const ex = fakeContainerExecutor("/work", (cmd) => {
      if (cmd === "node --version") return outcome(0, "v22.14.0\n");
      if (cmd.startsWith("custom-tool")) return outcome(127, "bash: line 1: custom-tool: command not found\n");
      if (cmd === "npm ci") return outcome(0, "added 10 packages in 1s\n");
      return outcome(0, "      Tests  5 passed (5)\n");
    });

    const results = await runContract(ex, audit.contract, { components: new Set(["app"]), budget: newBudget(15, 60), registryValues: [], profile: audit.profile! });
    const ordered = orderPhaseResults(results);
    assert.ok(ordered.findIndex((r) => r.cmd.id === "cmd-repo-doctor") < ordered.findIndex((r) => r.cmd.id === "cmd-repo-install"), "doctor stays ahead of install so groundContext sees it");
    assert.ok(ordered.findIndex((r) => r.cmd.id === "cmd-repo-install") < ordered.findIndex((r) => r.cmd.id === "cmd-repo-frozen-install"), "blocked declared primary install is emitted before its fallback install");

    for (const r of ordered) evidenceFromPhase(audit, ex, r, []);
    const states = componentStates(audit, rubric, "app");
    assert.equal(states["clean.install"].state, "met");
    assert.equal(levelOf(states).level, 1);

    // K2 negative control: a real (non-blocked) primary repo install failure is still emitted after
    // fallback installs and caps the component at Level 0.
    const failAudit = makeAudit({ components: [{ id: "app", share: 1 }] });
    failAudit.evidence = [];
    failAudit.contract = audit.contract;
    const rawFail = [
      { cmd: audit.contract[0], status: "pass" as const, outcome: outcome(0, "v22.14.0\n"), diagnosis: null, note: "" },
      { cmd: audit.contract[1], status: "fail" as const, outcome: outcome(1, "npm error ERESOLVE unable to resolve dependency tree\n"), diagnosis: { cause: "unknown" as const, detail: "dependency resolution failed" }, note: "" },
      { cmd: audit.contract[2], status: "pass" as const, outcome: outcome(0, "added 10 packages in 1s\n"), diagnosis: null, note: "" },
      { cmd: audit.contract[3], status: "pass" as const, outcome: outcome(0, "      Tests  5 passed (5)\n"), diagnosis: null, note: "" },
    ];
    const orderedFail = orderPhaseResults(rawFail);
    assert.ok(orderedFail.findIndex((r) => r.cmd.id === "cmd-repo-frozen-install") < orderedFail.findIndex((r) => r.cmd.id === "cmd-repo-install"), "real failing primary install stays after fallback install");
    for (const r of orderedFail) evidenceFromPhase(failAudit, ex, r, []);
    const failStates = componentStates(failAudit, rubric, "app");
    assert.equal(failStates["clean.install"].state, "not_met");
    assert.equal(levelOf(failStates).level, 0);
  });

  test("two primary installs where one passes and one fails never promote to Level >= 1", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.evidence = [];
    const primaryPass: ContractCommand = { id: "cmd-repo-install-a", kind: "install", component: "*", cwd: ".", command: "npm ci", source: "readiness", reason: "install a", timeoutSec: 600 };
    const primaryFail: ContractCommand = { id: "cmd-repo-install-b", kind: "install", component: "*", cwd: ".", command: "pip install -r requirements.txt", source: "readiness", reason: "install b", timeoutSec: 600 };
    const testCmd: ContractCommand = { id: "cmd-app-test", kind: "test", component: "app", cwd: "app", command: "npm test", source: "app/package.json scripts.test", reason: "test", timeoutSec: 600 };
    audit.contract = [primaryFail, primaryPass, testCmd];

    const ex = fakeContainerExecutor("/work", () => outcome(0, ""));
    const raw = [
      { cmd: primaryFail, status: "fail" as const, outcome: outcome(1, "npm error ERESOLVE unable to resolve dependency tree\n"), diagnosis: { cause: "unknown" as const, detail: "dependency resolution failed" }, note: "" },
      { cmd: primaryPass, status: "pass" as const, outcome: outcome(0, "added 10 packages\n"), diagnosis: null, note: "" },
      { cmd: testCmd, status: "pass" as const, outcome: outcome(0, "      Tests  5 passed (5)\n"), diagnosis: null, note: "" },
    ];
    for (const r of orderPhaseResults(raw)) evidenceFromPhase(audit, ex, r, []);

    const states = componentStates(audit, rubric, "app");
    assert.notEqual(states["clean.install"].state, "met");
    const lvl = levelOf(states);
    assert.equal(lvl.level, 0);
  });

  test("failed repo-wide install caps component even when component-own install passes", () => {
    const audit = makeAudit({ install: "fail", components: [{ id: "api", share: 1, test: "pass" }] });
    audit.evidence.push({
      id: "ev-999",
      at: audit.createdAt,
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "api",
      kind: "install",
      contractId: "cmd-api-install",
      strength: "clean_replay",
      where: "container",
      result: "pass",
      command: "uv sync --frozen",
      summary: "install passed",
    });
    const states = componentStates(audit, rubric, "api");
    assert.equal(states["clean.install"].state, "not_met");
    const lvl = levelOf(states);
    assert.equal(lvl.level, 0);
    assert.equal(Boolean(lvl.unproven), false);
  });

  test("positive control: passing clean install and passing tests promote to Level >= 1", async () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.evidence = [];
    audit.contract = [
      { id: "cmd-repo-doctor", kind: "doctor", component: "*", cwd: ".", command: "node --version", source: "readiness", reason: "doctor", timeoutSec: 30 },
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "npm ci", source: "readiness", reason: "install", timeoutSec: 600 },
      { id: "cmd-app-test", kind: "test", component: "app", cwd: "app", command: "npm test", source: "app/package.json scripts.test", reason: "test", timeoutSec: 600 },
    ];
    const ex = fakeContainerExecutor("/work", (cmd) => {
      if (cmd === "node --version") return outcome(0, "v22.14.0\n");
      if (cmd === "npm ci") return outcome(0, "added 10 packages\n");
      return outcome(0, "      Tests  5 passed (5)\n");
    });

    const results = await runContract(ex, audit.contract, { components: new Set(["app"]), budget: newBudget(15, 60), registryValues: [], profile: audit.profile! });
    for (const r of orderPhaseResults(results)) evidenceFromPhase(audit, ex, r, []);

    const states = componentStates(audit, rubric, "app");
    assert.equal(states["clean.install"].state, "met");
    assert.equal(states["clean.test"].state, "met");
    const lvl = levelOf(states);
    assert.ok(lvl.level >= 1, `expected Level >= 1, got ${lvl.level}`);
    assert.equal(Boolean(lvl.unproven), false);
  });
});

describe("K2: failed or empty test runs never promote to Level >= 1", () => {
  test("an exit-0 test evidence row with failed > 0 is judged repo_fault in container and blocked on host", () => {
    const containerAudit = makeAudit({ components: [{ id: "app", share: 1, test: "pass" }] });
    const testRow = containerAudit.evidence.find((e) => e.kind === "test")!;
    testRow.exitCode = 0;
    testRow.tests = { passed: 10, failed: 2, total: 12 };

    assert.equal(verdictOf(testRow, rubric, "bootstrap.cold_replay"), "repo_fault");
    const states = componentStates(containerAudit, rubric, "app");
    assert.equal(states["clean.test"].state, "not_met");
    const lvl = levelOf(states);
    assert.equal(lvl.level, 0);
    assert.equal(Boolean(lvl.unproven), false);

    const hostAudit = makeAudit({ components: [{ id: "app", share: 1, test: "pass", where: "fresh_copy" }] });
    const hostRow = hostAudit.evidence.find((e) => e.kind === "test")!;
    hostRow.exitCode = 0;
    hostRow.tests = { passed: 10, failed: 2, total: 12 };

    assert.equal(verdictOf(hostRow, rubric, "bootstrap.cold_replay"), "blocked");
    const hostStates = componentStates(hostAudit, rubric, "app");
    assert.equal(hostStates["clean.test"].state, "blocked");
    assert.equal(levelOf(hostStates).unproven, true);
  });

  test("an exit-0 test run where every test is skipped (passed === 0, total > 0) stays undetermined, never Level >= 1", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1, test: "pass" }] });
    const testRow = audit.evidence.find((e) => e.kind === "test")!;
    testRow.exitCode = 0;
    testRow.tests = { passed: 0, failed: 0, total: 5 };

    assert.equal(verdictOf(testRow, rubric, "bootstrap.cold_replay"), "undetermined");
    const states = componentStates(audit, rubric, "app");
    assert.equal(states["clean.test"].state, "unknown");
    const lvl = levelOf(states);
    assert.equal(lvl.level, 0);
    assert.equal(lvl.undetermined, true);
  });

  test("multiple test commands for one component: one passing and one failing caps at Level 0", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1, test: "pass" }] });
    audit.contract.push({ id: "cmd-app-test-2", kind: "test", component: "app", cwd: "app", command: "npm run test:integration", source: "app/package.json scripts.test:integration", reason: "integration tests", timeoutSec: 600 });
    audit.evidence.push({
      id: "ev-999",
      at: audit.createdAt,
      checkId: "bootstrap.cold_replay",
      condition: "clean.test",
      component: "app",
      kind: "test",
      contractId: "cmd-app-test-2",
      strength: "clean_replay",
      where: "container",
      result: "fail",
      exitCode: 1,
      command: "npm run test:integration",
      summary: "test failed: 1 of 4 tests failed",
      attribution: { verdict: "repo", basis: "canary", detail: "1 of 4 tests failed" },
    });
    const states = componentStates(audit, rubric, "app");
    assert.equal(states["clean.test"].state, "not_met");
    assert.equal(levelOf(states).level, 0);
  });

  test("live runContract catches exit-0 test failures and all-skipped runs across languages", async () => {
    const cases: { name: string; output: string; expectState: "not_met" | "unknown" }[] = [
      { name: "vitest all failed", output: "      Tests  3 failed (3)\n", expectState: "not_met" },
      { name: "jest all failed", output: "Tests:       4 failed, 4 total\n", expectState: "not_met" },
      { name: "mocha fail only", output: "  2 failing\n", expectState: "not_met" },
      { name: "node --test cancelled", output: "# tests 3\n# pass 2\n# fail 0\n# cancelled 1\n", expectState: "not_met" },
      { name: "pytest error", output: "===== 2 passed, 1 error in 0.25s =====\n", expectState: "not_met" },
      { name: "go package FAIL", output: "FAIL\tgithub.com/acme/pkg [build failed]\n", expectState: "not_met" },
      { name: "rspec outside-example error", output: "0 examples, 0 failures, 1 error occurred outside of examples\n", expectState: "not_met" },
      { name: "dotnet test run failed", output: "Test Run Failed.\n", expectState: "not_met" },
      { name: "pytest all skipped", output: "===== 5 skipped in 0.01s =====\n", expectState: "unknown" },
      { name: "vitest all skipped", output: "      Tests  3 skipped (3)\n", expectState: "unknown" },
      { name: "vitest no test files", output: "No test files found, exiting with code 0\n", expectState: "unknown" },
      { name: "pytest no tests ran", output: "===== no tests ran in 0.01s =====\n", expectState: "unknown" },
    ];

    for (const c of cases) {
      const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
      audit.evidence = [];
      audit.contract = [
        { id: "cmd-repo-doctor", kind: "doctor", component: "*", cwd: ".", command: "node --version", source: "readiness", reason: "doctor", timeoutSec: 30 },
        { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "npm ci", source: "readiness", reason: "install", timeoutSec: 600 },
        { id: "cmd-app-test", kind: "test", component: "app", cwd: "app", command: "npm test", source: "app/package.json scripts.test", reason: "test", timeoutSec: 600 },
      ];
      const ex = fakeContainerExecutor("/work", (cmd) => {
        if (cmd === "node --version") return outcome(0, "v22.14.0\n");
        if (cmd === "npm ci") return outcome(0, "added 10 packages\n");
        return outcome(0, c.output);
      });
      const results = await runContract(ex, audit.contract, { components: new Set(["app"]), budget: newBudget(15, 60), registryValues: [], profile: audit.profile! });
      for (const r of orderPhaseResults(results)) evidenceFromPhase(audit, ex, r, []);

      const states = componentStates(audit, rubric, "app");
      assert.equal(states["clean.test"].state, c.expectState, `${c.name}: expected clean.test=${c.expectState}, got ${states["clean.test"].state} (${states["clean.test"].reason})`);
      const lvl = levelOf(states);
      assert.equal(lvl.level, 0, `${c.name}: must stay at Level 0`);
    }
  });
});

describe("K2: repo-wide failedIn pinning cannot falsely promote components", () => {
  test("repo-wide failure with environment or undetermined attribution does not set failedIn", () => {
    const audit = makeAudit({ components: [{ id: "write", share: 0.5 }, { id: "cli", share: 0.5 }] });
    audit.evidence = [];
    const cmd: ContractCommand = { id: "cmd-repo-test", kind: "test", component: "*", cwd: ".", command: "npm test", source: "package.json scripts.test", reason: "test", timeoutSec: 600 };
    audit.contract = [audit.contract[0], cmd];
    audit.evidence.push({ id: "ev-001", at: audit.createdAt, checkId: "bootstrap.cold_replay", condition: "clean.install", component: "*", kind: "install", contractId: "cmd-repo-install", strength: "clean_replay", where: "container", result: "pass", command: "npm ci", summary: "install passed" });

    const ex = fakeContainerExecutor("/work", () => outcome(1, ""));
    const envFail = evidenceFromPhase(audit, ex, {
      cmd,
      status: "fail",
      outcome: outcome(1, "FAIL write/src/index.test.ts > writes\n      Tests  1 failed | 10 passed (11)\n"),
      diagnosis: { cause: "unknown", detail: "unattributed failure" },
      note: "",
      attribution: { verdict: "undetermined", basis: "static", detail: "could not attribute" },
    }, []);
    assert.equal(envFail.failedIn, undefined);
    assert.equal(componentStates(audit, rubric, "cli")["clean.test"].state, "unknown");
    assert.equal(levelOf(componentStates(audit, rubric, "cli")).level, 0);
  });

  test("repo-wide test failure with 0 passing tests does not set failedIn to promote sibling components", () => {
    const audit = makeAudit({ components: [{ id: "write", share: 0.5 }, { id: "cli", share: 0.5 }] });
    audit.evidence = [];
    const cmd: ContractCommand = { id: "cmd-repo-test", kind: "test", component: "*", cwd: ".", command: "npm test", source: "package.json scripts.test", reason: "test", timeoutSec: 600 };
    audit.contract = [audit.contract[0], cmd];
    audit.evidence.push({ id: "ev-001", at: audit.createdAt, checkId: "bootstrap.cold_replay", condition: "clean.install", component: "*", kind: "install", contractId: "cmd-repo-install", strength: "clean_replay", where: "container", result: "pass", command: "npm ci", summary: "install passed" });

    const ex = fakeContainerExecutor("/work", () => outcome(1, ""));
    const zeroPass = evidenceFromPhase(audit, ex, {
      cmd,
      status: "fail",
      outcome: outcome(1, "FAIL write/src/index.test.ts > writes\n      Tests  2 failed (2)\n"),
      diagnosis: { cause: "unknown", detail: "2 tests failed" },
      note: "",
      attribution: { verdict: "repo", basis: "canary", detail: "2 of 2 tests failed" },
    }, []);
    assert.equal(zeroPass.failedIn, undefined);
    assert.equal(componentStates(audit, rubric, "cli")["clean.test"].state, "not_met");
    assert.equal(levelOf(componentStates(audit, rubric, "cli")).level, 0);
  });

  test("positive control: repo-wide test failure with passed > 0 and failures pinned to one component still lets sibling pass", () => {
    const audit = makeAudit({ components: [{ id: "write", share: 0.5 }, { id: "cli", share: 0.5 }] });
    audit.evidence = [];
    const cmd: ContractCommand = { id: "cmd-repo-test", kind: "test", component: "*", cwd: ".", command: "npm test", source: "package.json scripts.test", reason: "test", timeoutSec: 600 };
    audit.contract = [audit.contract[0], cmd];
    audit.evidence.push({ id: "ev-001", at: audit.createdAt, checkId: "bootstrap.cold_replay", condition: "clean.install", component: "*", kind: "install", contractId: "cmd-repo-install", strength: "clean_replay", where: "container", result: "pass", command: "npm ci", summary: "install passed" });

    const ex = fakeContainerExecutor("/work", () => outcome(1, ""));
    const pinned = evidenceFromPhase(audit, ex, {
      cmd,
      status: "fail",
      outcome: outcome(1, "\x1b[31mFAIL\x1b[0m write/src/index.test.ts > writes\n      Tests  1 failed | 10 passed (11)\n"),
      diagnosis: { cause: "unknown", detail: "1 of 11 tests failed" },
      note: "",
      attribution: { verdict: "repo", basis: "canary", detail: "1 of 11 tests failed" },
    }, []);
    assert.deepEqual(pinned.failedIn, ["write"]);
    assert.equal(componentStates(audit, rubric, "write")["clean.test"].state, "not_met");
    assert.equal(componentStates(audit, rubric, "cli")["clean.test"].state, "met");
    assert.ok(levelOf(componentStates(audit, rubric, "cli")).level >= 1);
  });

  test("failingComponents handles ANSI codes, pytest ERROR collecting, and refuses to pin when unrecognized failures appear", () => {
    const comps = [{ id: "a", path: "packages/a" }, { id: "b", path: "packages/b" }];
    assert.deepEqual(failingComponents("\x1b[31mFAIL\x1b[0m packages/a/index.test.ts > breaks\n", ".", comps), ["a"]);
    assert.deepEqual(failingComponents("ERROR collecting packages/b/tests/test_app.py\n", ".", comps), ["b"]);
    assert.equal(failingComponents("FAIL packages/a/index.test.ts > breaks\nFAIL github.com/acme/repo/other 0.01s\n", ".", comps), null);
    assert.equal(failingComponents("ERROR collecting outside/test_root.py\n", ".", comps), null);
  });
});

describe("K2: all-language testCounts and countTests coverage", () => {
  test("diagnose.testCounts reads all languages including Go, Rust, JVM, .NET, PHP and Ruby", () => {
    assert.deepEqual(testCounts("\x1b[31m--- FAIL: TestBroken (0.00s)\x1b[0m\n"), { passed: 0, failed: 1, total: 1 });
    assert.deepEqual(testCounts("FAIL\tgithub.com/acme/app [build failed]\n"), { passed: 0, failed: 1, total: 1 });
    assert.deepEqual(testCounts("?   \tgithub.com/acme/app\t[no test files]\n"), { passed: 0, failed: 0, total: 0 });
    assert.equal(goTestCounts("ok  \tx\t0.01s\n"), null);
    assert.deepEqual(rustTestCounts("\x1b[32mtest result: ok. 0 passed; 0 failed;\x1b[0m\n"), { passed: 0, failed: 0, total: 0 });
    assert.deepEqual(jvmTestCounts("[INFO] No tests to run.\n"), { passed: 0, failed: 0, total: 0 });
    assert.deepEqual(jvmTestCounts("> Task :test NO-SOURCE\nBUILD SUCCESSFUL\n"), { passed: 0, failed: 0, total: 0 });
    assert.deepEqual(dotnetTestCounts("Total tests: 4\n     Passed: 3\n     Failed: 1\n"), { passed: 3, failed: 1, total: 4 });
    assert.deepEqual(dotnetTestCounts("No test is available in /work/App.Tests.dll.\n"), { passed: 0, failed: 0, total: 0 });
    assert.deepEqual(dotnetTestCounts("Test Run Failed.\n"), { passed: 0, failed: 1, total: 1 });
    assert.deepEqual(phpTestCounts("No tests executed!\n"), { passed: 0, failed: 0, total: 0 });
    assert.deepEqual(phpTestCounts("Tests: 2, Errors: 2.\n"), { passed: 0, failed: 2, total: 2 });
    assert.deepEqual(rubyTestCounts("0 examples, 0 failures, 1 error occurred outside of examples\n"), { passed: 0, failed: 1, total: 1 });
    assert.deepEqual(testCounts("Ran 5 tests in 0.010s\n\nOK (skipped=5)\n"), { passed: 0, failed: 0, total: 5 });
    assert.deepEqual(testCounts("No tests found!\n"), { passed: 0, failed: 0, total: 0 });
    assert.deepEqual(countTests(null, "*", "test result: FAILED. 1 passed; 2 failed; 0 ignored;\n"), { passed: 1, failed: 2, total: 3 });
  });
});

describe("K2: CI exit-code-hiding commands and trivial no-op test scripts are rejected", () => {
  test("isRunnableCiCommand rejects unquoted || while allowing quoted ||", () => {
    assert.equal(isRunnableCiCommand("pytest || true"), false);
    assert.equal(isRunnableCiCommand("bundle exec rspec || exit 0"), false);
    assert.equal(isRunnableCiCommand("dotnet test || :"), false);
    assert.equal(isRunnableCiCommand('pytest -k "a || b"'), true);
    assert.equal(isRunnableCiCommand("pytest -q"), true);
  });

  test("trivial no-op package.json test, lint and typecheck scripts are screened out", () => {
    const dir = mkdtempSync(join(tmpdir(), "readiness-k2-noop-"));
    try {
      for (const script of ["exit 0", "true", ":", "echo no tests", "eslint . || true"]) {
        const sub = join(dir, script.replace(/[^a-z0-9]/gi, "_"));
        mkdirSync(sub, { recursive: true });
        writeFileSync(join(sub, "package.json"), JSON.stringify({ name: "app", scripts: { test: script, lint: script, typecheck: script } }));
        const profile: Profile = {
          repoType: "single",
          packageManager: "npm",
          manifests: ["package.json"],
          lockfiles: ["package-lock.json"],
          ciFiles: [],
          instructionFiles: [],
          toolchain: { pinned: true, files: [".nvmrc"], missing: [] },
          environmentJson: null,
          components: [{ id: "app", path: ".", language: "js", manifest: "package.json", scripts: { test: script, lint: script, typecheck: script }, changes: 10, changeShare: 1, assessed: true, testFiles: 0 }],
          satellites: [],
          historyDays: 90,
          totalChanges: 10,
        };
        const cmds = discoverContract(profile, sub, rubric, []);
        assert.equal(cmds.some((c) => c.kind === "test"), false, `script "${script}" must not be discovered as a real test command`);
        assert.equal(cmds.some((c) => c.kind === "lint"), false, `script "${script}" must not be discovered as a real lint command`);
        assert.equal(cmds.some((c) => c.kind === "typecheck"), false, `script "${script}" must not be discovered as a real typecheck command`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
