import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { addContractCommand, discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose, failingPart } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { evaluateSandboxSkips } from "../skill/agent-readiness/scripts/lib/emulation.ts";
import { addEvidence } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import { replayInstructions, testRunKey } from "../skill/agent-readiness/scripts/lib/instructions.ts";
import { parseWorkflowCommands, stepRank, workflowRank } from "../skill/agent-readiness/scripts/lib/languages/ci-helpers.ts";
import { sitesForLine } from "../skill/agent-readiness/scripts/lib/languages/fault-sites.ts";
import { go } from "../skill/agent-readiness/scripts/lib/languages/go.ts";
import { isNonProductPath, isTestFile } from "../skill/agent-readiness/scripts/lib/languages/test-paths.ts";
import { scopedCommand } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { buildProfile, classifyComponentArchetype, extractPyprojectRuntimeDeps } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { placeholderValue } from "../skill/agent-readiness/scripts/lib/redact.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import {
  failFastMutantCommand,
  groundContext,
  lockfilesToCompare,
  mutantsFile,
  networkExperiment,
  newBudget,
  outputTail,
  revealMutants,
  runContract,
} from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor, PhaseResult } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { commandLanguage, commandsFor, componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { secretFindings } from "../skill/agent-readiness/scripts/lib/secrets.ts";
import { checkOfflineStubs } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { staticSignals } from "../skill/agent-readiness/scripts/lib/signals.ts";
import { instructionItems, notShipped } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { Component, ContractCommand, Evidence, Mutant } from "../skill/agent-readiness/scripts/lib/types.ts";
import { listFiles } from "../skill/agent-readiness/scripts/lib/util.ts";
import { validatePart1 } from "../support/evals/lib/part1.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// Regressions for Go failure slicing, Python CI ranking, command scoping,
// mutant execution, diagnostics, and report accuracy.

const rubric = loadRubric(latestRubricVersion());
const tempDirs: string[] = [];

function repo(files: Record<string, string>, prefix = "field-batch-5-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("Go failure slicing, no cross-test regex bridging, and outputTail preservation", () => {
  test("failingPart extracts only failing Go blocks and never bridges host:port across passing tests", () => {
    const padding = Array.from({ length: 180 }, (_, i) => `    verbose log line ${i}`).join("\n");
    const goLog = [
      "=== RUN   TestGRPCClient",
      "    grpc_test.go:19: listening on localhost:8002",
      "--- PASS: TestGRPCClient (0.01s)",
      "=== RUN   TestServerOriginServerUnreachable",
      padding,
      "    server_test.go:42: expected status 502, got dial tcp 127.0.0.1:49152: connect: connection refused",
      "--- PASS: TestServerOriginServerUnreachable (0.02s)",
      "=== RUN   TestBrokenLogic",
      "    logic_test.go:99: want 42, got 0",
      "--- FAIL: TestBrokenLogic (0.00s)",
      "FAIL",
      "FAIL\texample.com/pkg/logic\t0.05s",
    ].join("\n");

    const sliced = failingPart(goLog);
    assert.ok(sliced.includes("--- FAIL: TestBrokenLogic"), "keeps failing test marker");
    assert.ok(sliced.includes("want 42, got 0"), "keeps failing test body");
    assert.ok(!sliced.includes("localhost:8002"), "drops passing TestGRPCClient output");
    assert.ok(!sliced.includes("TestServerOriginServerUnreachable"), "drops passing test output");

    const d = diagnose(goLog, false, "test", 1);
    assert.notEqual(d.cause, "service", "must not hallucinate a missing service on port 8002");
    assert.ok(!d.detail.includes("8002"), `must not mention port 8002: ${d.detail}`);
  });

  test("outputTail preserves Go --- FAIL: and FAIL\\t lines when trailing passing logs exceed 4 KB", () => {
    const tailNoise = Array.from({ length: 200 }, (_, i) => `=== RUN   TestPassing${i}\n--- PASS: TestPassing${i} (0.00s)`).join("\n");
    const log = [
      "=== RUN   TestAuthFailure",
      "    auth_test.go:31: expected token valid",
      "--- FAIL: TestAuthFailure (0.01s)",
      "FAIL\texample.com/pkg/auth\t0.02s",
      tailNoise,
    ].join("\n");
    const stored = outputTail(log);
    assert.ok(stored.includes("--- FAIL: TestAuthFailure"), "stored outputTail keeps Go --- FAIL: line");
    assert.ok(stored.includes("FAIL\texample.com/pkg/auth"), "stored outputTail keeps Go FAIL\\t package line");
  });
});

describe("PEP 508 extras in extractPyprojectRuntimeDeps", () => {
  test("does not terminate [project] dependencies or [tool.flit.metadata] requires at quoted bracket extras", () => {
    const py = [
      "[project]",
      'name = "demo-api"',
      "dependencies = [",
      '  "fastapi>=0.115",',
      '  "uvicorn[standard]>=0.30",',
      '  "psycopg[binary]>=3.2",',
      '  "openai>=1.50",',
      '  "alembic>=1.13",',
      "]",
      "",
      "[project.optional-dependencies]",
      'dev = ["pytest>=8", "redis>=5"]',
    ].join("\n");
    const deps = extractPyprojectRuntimeDeps(py);
    assert.ok(deps.includes("uvicorn[standard]"), "preserves uvicorn[standard]");
    assert.ok(deps.includes("psycopg[binary]"), "preserves psycopg[binary] after first bracket extra");
    assert.ok(deps.includes("openai"), "preserves openai after bracket extras");
    assert.ok(deps.includes("alembic"), "preserves alembic after bracket extras");
    assert.ok(!deps.includes("redis"), "still excludes optional dev dependencies");

    const flit = [
      "[tool.flit.metadata]",
      "requires = [",
      '  "httpx[http2]>=0.27",',
      '  "anthropic>=0.40",',
      "]",
    ].join("\n");
    const flitDeps = extractPyprojectRuntimeDeps(flit);
    assert.ok(flitDeps.includes("anthropic"), "preserves flit requires entries after bracket extras");
  });
});

describe("Repo-wide language-specific command scoping across languages", () => {
  test("repo-wide Python ruff/mypy lint does not block a TypeScript frontend component's Level 2 commands gate", () => {
    assert.equal(commandLanguage("ruff check ."), "py");
    assert.equal(commandLanguage("mypy src/"), "py");
    assert.equal(commandLanguage("golangci-lint run"), "go");
    assert.equal(commandLanguage("cargo clippy --all-targets"), "rust");
    assert.equal(commandLanguage("make lint"), null);

    const contract: ContractCommand[] = [
      { id: "cmd-repo-lint", kind: "lint", component: "*", command: "ruff check .", cwd: ".", timeoutSec: 60, source: "ci", reason: "lint" },
      { id: "cmd-repo-make", kind: "lint", component: "*", command: "make check", cwd: ".", timeoutSec: 60, source: "ci", reason: "neutral" },
      { id: "cmd-fe-test", kind: "test", component: "frontend", command: "pnpm test", cwd: "frontend", timeoutSec: 60, source: "package.json", reason: "test" },
    ];
    const tsLints = commandsFor(contract, "frontend", "lint", "ts");
    assert.deepEqual(tsLints.map((c) => c.id), ["cmd-repo-make"], "TypeScript component skips Python ruff but keeps language-neutral make");
    const pyLints = commandsFor(contract, "backend", "lint", "py");
    assert.deepEqual(pyLints.map((c) => c.id), ["cmd-repo-lint", "cmd-repo-make"], "Python component keeps both ruff and make");

    const audit = makeAudit({
      components: [
        { id: "backend", share: 0.5 },
        { id: "frontend", share: 0.5 },
      ],
    });
    audit.profile!.components[0].language = "py";
    audit.profile!.components[0].path = "backend";
    audit.profile!.components[1].language = "ts";
    audit.profile!.components[1].path = "frontend";
    audit.contract = [
      { id: "cmd-repo-lint", kind: "lint", component: "*", command: "ruff check .", cwd: ".", timeoutSec: 60, source: "ci", reason: "lint" },
      { id: "cmd-fe-test", kind: "test", component: "frontend", command: "pnpm test", cwd: "frontend", timeoutSec: 60, source: "package.json", reason: "test" },
      { id: "cmd-be-test", kind: "test", component: "backend", command: "pytest", cwd: "backend", timeoutSec: 60, source: "pyproject.toml", reason: "test" },
    ];
    addEvidence(audit, { checkId: "bootstrap.cold_replay", condition: "clean.test", component: "frontend", kind: "test", contractId: "cmd-fe-test", strength: "clean_replay", where: "container", result: "pass", summary: "test passed" });
    addEvidence(audit, { checkId: "bootstrap.cold_replay", condition: "clean.test", component: "backend", kind: "test", contractId: "cmd-be-test", strength: "clean_replay", where: "container", result: "pass", summary: "test passed" });
    addEvidence(audit, { checkId: "verify.canonical_interface", condition: "commands", component: "*", kind: "lint", contractId: "cmd-repo-lint", strength: "clean_replay", where: "container", result: "fail", summary: "lint failed: E501 line too long", diagnosis: { cause: "unknown", detail: "E501 line too long" } });

    const fe = componentStates(audit, rubric, "frontend");
    const be = componentStates(audit, rubric, "backend");
    assert.equal(fe.commands.state, "met", "frontend commands gate passes despite failing Python-only root ruff");
    assert.equal(fe.commands.reason, "1 command passes", "singular grammar for 1 passing command");
    assert.equal(be.commands.state, "not_met", "backend commands gate still fails on root ruff");
  });
});

describe("Non-JS/Python lockfiles recognized with .cursor/environment.json install", () => {
  test("go.sum and Cargo.lock appear in profile.lockfiles and lockfilesToCompare even when environment.json overrides install", () => {
    const dir = repo({
      "go.mod": "module example.com/svc\n\ngo 1.23\n",
      "go.sum": "example.com/dep v1.0.0 h1:abc=\n",
      "main.go": "package main\nfunc main() {}\n",
      "main_test.go": "package main\nimport \"testing\"\nfunc TestOk(t *testing.T) {}\n",
      ".cursor/environment.json": JSON.stringify({ install: "go mod download" }),
    });
    const profile = buildProfile(dir, dir, rubric);
    assert.ok(profile.lockfiles.includes("go.sum"), `profile.lockfiles should include go.sum: ${profile.lockfiles.join(", ")}`);
    const contract = discoverContract(profile, dir, rubric, []);
    const compared = lockfilesToCompare(profile, dir, contract.filter((c) => c.kind === "install"));
    assert.ok(compared.includes("go.sum"), "lockfilesToCompare includes go.sum under environment.json install");
  });
});

describe("Python CI workflow ranking, tox filtering, and install/test discovery", () => {
  test("workflowRank filters doc-* and performance workflows, and parseWorkflowCommands flags schedule/dispatch-only workflows", () => {
    assert.equal(workflowRank(".github/workflows/doc-check-links.yml"), 3);
    assert.equal(workflowRank(".github/workflows/performance.yml"), 3);

    const dir = repo({
      ".github/workflows/scheduled.yml": "name: Nightly\non:\n  schedule:\n    - cron: '0 0 * * *'\n  workflow_dispatch:\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pytest\n",
      ".github/workflows/ci.yml": "name: CI\non: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pytest\n",
    });
    const cmds = parseWorkflowCommands(dir, [".github/workflows/scheduled.yml", ".github/workflows/ci.yml"]);
    const sched = cmds.find((c) => c.file.endsWith("scheduled.yml"))!;
    const main = cmds.find((c) => c.file.endsWith("ci.yml"))!;
    assert.equal(sched.scheduleOrDispatchOnly, true);
    assert.equal(main.scheduleOrDispatchOnly, undefined);
    assert.ok(stepRank(main) < stepRank(sched), "push/PR workflow ranks ahead of schedule/dispatch-only workflow");
  });

  test("ignores hyphenated tox -e docs-checklinks and does not rewrite tox to .venv/bin/python -m tox when absent from uv.lock", () => {
    const dir = repo({
      "pyproject.toml": '[project]\nname = "pkg"\nversion = "1.0.0"\n\n[dependency-groups]\ndev = ["pytest>=8"]\n',
      "uv.lock": 'version = 1\n[[package]]\nname = "pytest"\nversion = "8.3.0"\n',
      "pkg/__init__.py": "x = 1\n",
      "tests/test_pkg.py": "def test_ok(): assert True\n",
      ".github/workflows/doc-check-links.yml": "on: [schedule]\njobs:\n  docs:\n    runs-on: ubuntu-latest\n    steps:\n      - run: tox -e docs-checklinks\n",
      ".github/workflows/main.yml": "on: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: tox -e py312\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const contract = discoverContract(profile, dir, rubric, []);
    const testCmd = contract.find((c) => c.kind === "test")!;
    assert.ok(!testCmd.command.includes("docs-checklinks"), `should ignore docs-checklinks: ${testCmd.command}`);
    assert.ok(!testCmd.command.includes(".venv/bin/python -m tox"), `should not rewrite tox into .venv when tox is not in uv.lock: ${testCmd.command}`);
  });

  test("ciPythonInstall ignores auxiliary min-deps/performance/meta-skill jobs and ciPythonTest prefers rank-0 make over rank-1 single-file pytest", () => {
    const dir = repo({
      "pyproject.toml": '[project]\nname = "app"\nversion = "1.0.0"\n\n[dependency-groups]\ndev = ["pytest>=8"]\n',
      "uv.lock": "version = 1\n",
      "min-constraints.txt": "numpy==1.24.0\n",
      "Makefile": "python-tests:\n\tpytest lib/tests\n",
      "app/__init__.py": "x = 1\n",
      "lib/tests/test_app.py": "def test_ok(): assert True\n",
      ".github/workflows/python-tests.yml": [
        "on: [push, pull_request]",
        "jobs:",
        "  unit:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: uv sync --frozen",
        "      - run: make python-tests",
        "  py-min-deps:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: uv pip install --force-reinstall -r min-constraints.txt",
        "      - run: pytest lib/tests",
        "  test-meta-skill:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: uv pip install extra-unpinned-pkg",
        "      - run: pytest scripts/test_meta.py",
      ].join("\n"),
      ".github/workflows/cli-regression.yml": [
        "on: [push, pull_request]",
        "jobs:",
        "  regression:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: pytest scripts/cli_regression_tests.py",
      ].join("\n"),
    });
    const profile = buildProfile(dir, dir, rubric);
    const contract = discoverContract(profile, dir, rubric, []);
    const installCmd = contract.find((c) => c.kind === "install")!;
    const testCmd = contract.find((c) => c.kind === "test")!;
    assert.ok(!installCmd.command.includes("min-constraints"), `install must skip min-constraints: ${installCmd.command}`);
    assert.ok(!installCmd.command.includes("extra-unpinned-pkg"), `install must skip meta-skill job packages: ${installCmd.command}`);
    assert.ok(testCmd.command.includes("make python-tests"), `rank-0 make python-tests must beat rank-1 cli-regression pytest: ${testCmd.command}`);
  });
});

describe("Post-build beforeBuild lint retry preserves retry result", () => {
  test("when post-build lint retry still fails, keeps post-build output and diagnosis instead of stale pre-build failure", async () => {
    let lintRuns = 0;
    const ex: Executor = {
      where: "container",
      strength: "clean_replay",
      image: "node:22",
      imageSource: "audit",
      root: "/tmp/unused",
      networkOff: false,
      exec: async (cmd) => {
        if (cmd === "npm run lint") {
          lintRuns++;
          return lintRuns === 1
            ? { exitCode: 1, timedOut: false, durationMs: 50, output: "src/a.ts:1:1 error Cannot find module '@pkg/dist'" }
            : { exitCode: 1, timedOut: false, durationMs: 75, output: "src/b.ts:9:3 error no-unused-vars: unused 'x'" };
        }
        return { exitCode: 0, timedOut: false, durationMs: 40, output: "ok" };
      },
      offline: () => true,
      close: () => {},
    };
    const contract: ContractCommand[] = [
      { id: "cmd-lint", kind: "lint", component: "app", command: "npm run lint", cwd: ".", timeoutSec: 60, source: "package.json", reason: "lint" },
      { id: "cmd-build", kind: "build", component: "app", command: "npm run build", cwd: ".", timeoutSec: 60, source: "package.json", reason: "build" },
    ];
    const results = await runContract(ex, contract, { components: new Set(["app"]), budget: newBudget(5, 10), registryValues: [] });
    const lintRes = results.find((r) => r.cmd.id === "cmd-lint")!;
    assert.equal(lintRuns, 2);
    assert.equal(lintRes.note, "failed before the build and again after it");
    assert.ok(lintRes.outcome?.output.includes("no-unused-vars"), `expected post-build retry output, got: ${lintRes.outcome?.output}`);
    assert.equal(lintRes.outcome?.durationMs, 75);
  });
});

describe("revealMutants() without $ anchor", () => {
  test("reveals missed fault file:line even when an online-faults suffix follows MISSED_AFTER_SEAL", () => {
    const dir = repo({ "tree/src/a.ts": "export const f = () => 1;\n" });
    const tree = join(dir, "tree");
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    const mutant: Mutant = {
      id: "mut-app-1",
      component: "app",
      file: "src/a.ts",
      line: 12,
      operator: "negate_condition",
      before: "if (x) {",
      after: "if (!(x)) {",
      result: "survived",
      exitCodes: [0],
    };
    writeFileSync(mutantsFile(tree), JSON.stringify([mutant]));
    audit.mutants = [{ ...mutant, file: "", line: 0, before: "", after: "" }];
    addEvidence(audit, {
      checkId: "verify.behavioral_oracle",
      condition: "faults",
      component: "app",
      strength: "clean_replay",
      where: "container",
      result: "fail",
      missedFaults: ["mut-app-1"],
      summary: "planted faults: caught 2 of 3; missed 1 (the sealed report says where); planted with the network on because the tests passed only with it on",
    });
    revealMutants(audit, tree);
    const faultRow = audit.evidence.find((e) => e.condition === "faults")!;
    assert.ok(faultRow.summary.includes("negate_condition at src/a.ts:12"), `expected revealed site, got: ${faultRow.summary}`);
    assert.ok(faultRow.summary.includes("planted with the network on"), "preserves trailing suffix");
  });
});

describe("Re-replay after contract add", () => {
  test("replacement test command supersedes old failing test evidence, preserves -short in testRunKey, injects -v -count=1 on go test, and re-evaluates skipped same-as-check instructions", async () => {
    assert.notEqual(testRunKey("go test ./..."), testRunKey("go test -short ./..."));

    const dir = repo({
      "go.mod": "module example.com/app\n\ngo 1.23\n",
      "README.md": "Run unit tests:\n`go test -short ./... # run fast unit tests`\n",
      "main.go": "package main\nfunc main() {}\n",
      "main_test.go": "package main\nimport \"testing\"\nfunc TestOk(t *testing.T) {}\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const cmds = discoverContract(profile, dir, rubric, []);
    const oldTest = cmds.find((c) => c.kind === "test")!;
    const added = addContractCommand(
      cmds,
      { kind: "test", component: oldTest.component, command: "go test -short ./...", cwd: ".", source: "README.md:2", reason: "unit tests" },
      profile,
      (f) => (f === "README.md" ? "Run unit tests:\n`go test -short ./... # run fast unit tests`\n" : null),
    );
    assert.ok(added.command.includes("-v") && added.command.includes("-count=1"), `user-added go test should gain -v -count=1: ${added.command}`);
    assert.ok(!cmds.some((c) => c.id === oldTest.id), "old command was replaced");

    const audit = makeAudit({ components: [{ id: oldTest.component, share: 1 }] });
    audit.profile!.components[0].language = "go";
    audit.contract = cmds;
    const oldEv = addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.test",
      component: oldTest.component,
      kind: "test",
      contractId: oldTest.id,
      strength: "clean_replay",
      where: "container",
      result: "fail",
      summary: "test failed: docker daemon missing",
    });
    const newEv = addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.test",
      component: oldTest.component,
      kind: "test",
      contractId: added.id,
      strength: "clean_replay",
      where: "container",
      result: "pass",
      summary: "test passed (10 of 10 tests)",
    });
    assert.equal(oldEv.supersededBy, newEv.id, "replacement contract evidence supersedes retired failing test evidence");

    audit.instructions = [
      { id: "ins-001", source: "README.md", line: 2, kind: "command", text: "go test -short ./...", category: "skipped", staticResult: "pass", result: "not_run", rule: "same-as-check", reason: "not replayed again" },
    ];
    const dummyEx: Executor = {
      where: "container",
      strength: "clean_replay",
      image: "golang:1.23",
      imageSource: "audit",
      root: dir,
      networkOff: true,
      exec: async () => ({ exitCode: 0, timedOut: false, durationMs: 10, output: "ok" }),
      offline: () => true,
      close: () => {},
    };
    await replayInstructions(audit, dummyEx, dir, newBudget(5, 10), [], null);
    assert.equal(audit.instructions[0].result, "pass", "previously skipped same-as-check instruction re-evaluates to pass");
    assert.equal(audit.instructions[0].category, "replay");
  });
});

describe("Fast mutant execution and unkillable mutant filters", () => {
  test("failFastMutantCommand adds -x to pytest, scopedCommand narrows vitest scripts safely, and fault filters skip version guards & Go return 0, err", () => {
    assert.equal(failFastMutantCommand(".venv/bin/python -m pytest -q"), ".venv/bin/python -m pytest -x -q");
    assert.equal(failFastMutantCommand(".venv/bin/python -m pytest -x -q"), ".venv/bin/python -m pytest -x -q");
    assert.equal(failFastMutantCommand("pytest --maxfail=1"), "pytest --maxfail=1");
    assert.equal(failFastMutantCommand("make python-tests"), "make python-tests");

    const vitestRepo = repo({
      "frontend/package.json": JSON.stringify({ name: "fe", scripts: { test: "vitest run", other: "jest --runInBand" } }),
    });
    assert.equal(
      scopedCommand("yarn run test", "frontend", ["frontend/src/App.test.tsx"], vitestRepo),
      "yarn run test src/App.test.tsx",
    );
    assert.equal(
      scopedCommand("npm test", "frontend", ["frontend/src/App.test.tsx"], vitestRepo),
      "npm test -- src/App.test.tsx",
    );
    assert.equal(
      scopedCommand("yarn run other", "frontend", ["frontend/src/App.test.tsx"], vitestRepo),
      null,
      "must not narrow non-vitest scripts",
    );

    assert.deepEqual(
      sitesForLine("if sys.version_info >= (3, 11):", "py").filter((s) => s.operator === "negate_condition"),
      [],
      "skips Python sys.version_info compatibility guard",
    );
    assert.deepEqual(
      sitesForLine("if sys.platform == 'win32':", "py").filter((s) => s.operator === "negate_condition"),
      [],
      "skips Python sys.platform compatibility guard",
    );

    assert.deepEqual(
      go.mutation!.sites!("    return 0, err").filter((s) => s.operator === "change_constant"),
      [],
      "skips equivalent Go return 0, err mutation",
    );
    assert.equal(
      go.mutation!.sites!("    return 0, nil").filter((s) => s.operator === "change_constant").length,
      1,
      "keeps non-error Go return 0, nil mutation",
    );
  });
});

describe("Diagnose, groundContext, and networkExperiment delta", () => {
  test("diagnoses Docker daemon missing, shallow setuptools_scm, npm ERESOLVE without eresolve-report.txt noise, and pnpm 12 ERR_PNPM_IGNORED_BUILDS", () => {
    const dockerDiag = diagnose("Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?", false, "test", 1);
    assert.equal(dockerDiag.cause, "missing_tool");
    assert.match(dockerDiag.detail, /Docker daemon/i);

    const scmDiag = diagnose("ERROR: 'minversion' requires pytest-8.0, actual pytest-0.1.dev1+g26a3e489c", false, "test", 4);
    assert.equal(scmDiag.cause, "missing_tool");
    assert.match(scmDiag.detail, /unshallow|setuptools_scm/i);

    const npmDiag = diagnose([
      "npm error code ERESOLVE",
      "npm error ERESOLVE could not resolve",
      "npm error Conflicting peer dependency: react@19.0.0",
      "npm error For a full report see:",
      "npm error /tmp/readiness-home/_logs/2026-12-09-eresolve-report.txt",
    ].join("\n"), false, "install", 1);
    assert.ok(!npmDiag.detail.includes("eresolve-report.txt"), `must drop eresolve-report.txt noise: ${npmDiag.detail}`);
    assert.match(npmDiag.detail, /Conflicting peer dependency|ERESOLVE/i);

    const pnpmOut = [
      "Error: ERR_PNPM_IGNORED_BUILDS  Ignored build scripts: esbuild, sharp",
      "  × installing dependencies",
    ].join("\n");
    assert.ok(failingPart(pnpmOut).includes("ERR_PNPM_IGNORED_BUILDS"), "failingPart preserves pnpm 12 error line above × installing dependencies");
  });

  test("groundContext labels disposable VM toolchain accurately and networkExperiment records offline-vs-online failure delta", async () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.profile!.components[0].language = "go";
    const vmEx: Executor = {
      where: "disposable_vm",
      strength: "clean_replay",
      image: null,
      imageSource: "audit",
      root: "/tmp/unused",
      networkOff: true,
      exec: async () => ({ exitCode: 0, timedOut: false, durationMs: 10, output: "" }),
      offline: () => true,
      online: () => true,
      close: () => {},
    };
    const dummyPhase: PhaseResult = {
      cmd: { id: "cmd-app-test", kind: "test", component: "app", command: "go test -v ./...", cwd: ".", timeoutSec: 60, source: "go.mod", reason: "test" },
      status: "fail",
      outcome: { exitCode: 1, timedOut: false, durationMs: 20, output: "--- PASS: TestA (0.00s)\n--- FAIL: TestB (0.00s)\n--- FAIL: TestC (0.00s)\n--- FAIL: TestD (0.00s)\nFAIL\texample.com/app\t0.02s\n" },
      diagnosis: { cause: "unknown", detail: "TestB failed" },
      note: "",
    };
    const noDocCtx = groundContext(audit, vmEx, dummyPhase);
    assert.ok(noDocCtx.toolchain.ok && noDocCtx.toolchain.what.includes("this machine's toolchain"), `disposable VM must not say audit's image: ${JSON.stringify(noDocCtx.toolchain)}`);
    const withDocCtx = groundContext(audit, vmEx, dummyPhase, { status: "pass", command: "go version" });
    assert.ok(withDocCtx.toolchain.ok && withDocCtx.toolchain.what.includes("go version"), "live doctor check is honored");

    const pushed: PhaseResult[] = [];
    await networkExperiment(
      vmEx,
      [dummyPhase],
      async () => ({
        ...dummyPhase,
        outcome: { exitCode: 1, timedOut: false, durationMs: 20, output: "--- PASS: TestA (0.00s)\n--- PASS: TestB (0.00s)\n--- PASS: TestC (0.00s)\n--- FAIL: TestD (0.00s)\nFAIL\texample.com/app\t0.02s\n" },
        diagnosis: { cause: "unknown", detail: "TestD failed" },
      }),
      (r) => pushed.push(r),
      () => withDocCtx,
      null,
      audit.profile,
    );
    assert.ok(pushed.some((r) => /2 fewer tests failed with the network on: 1 vs 3 offline/.test(r.note)), `expected offline-vs-online delta in note: ${pushed.map((p) => p.note).join(" | ")}`);
  });
});

describe("Archetype, service-checks, static, test-paths, secrets, and signals hygiene", () => {
  test("Python framework does not self-classify as app; Vite SPA start script does not classify as service; standalone py with 0 tests emits no pytest", () => {
    const pyFramework = repo({
      "pyproject.toml": '[project]\nname = "streamlit-workspace"\ndependencies = ["streamlit"]\n\n[tool.uv.sources]\nstreamlit = { path = "lib" }\n',
      "lib/pyproject.toml": '[project]\nname = "streamlit"\nversion = "1.0.0"\n',
      "lib/streamlit/__init__.py": "x = 1\n",
    });
    const pyProfile = buildProfile(pyFramework, pyFramework, rubric);
    const rootComp = pyProfile.components[0];
    const cls = classifyComponentArchetype(pyFramework, rootComp, listFiles(pyFramework, { includeHidden: true }));
    assert.notEqual(cls.archetype, "app", "workspace referencing its own package name must not self-classify as app");

    const viteSpa = repo({
      "package.json": JSON.stringify({
        name: "web-ui",
        scripts: { start: "vite", build: "vite build" },
        dependencies: { react: "^18.0.0", "react-dom": "^18.0.0" },
        devDependencies: { vite: "^5.0.0" },
      }),
      "index.html": "<html></html>\n",
      "src/main.tsx": "export const x = 1;\n",
    });
    const spaProfile = buildProfile(viteSpa, viteSpa, rubric);
    const spaCls = classifyComponentArchetype(viteSpa, spaProfile.components[0], listFiles(viteSpa, { includeHidden: true }));
    assert.notEqual(spaCls.archetype, "service", "React/Vite SPA must not be classified as a backend service");

    const noPyTests = repo({
      "pyproject.toml": '[project]\nname = "backend"\nversion = "0.1.0"\n\n[project.optional-dependencies]\ndev = ["pytest>=8.0"]\n',
      "app/main.py": "def run(): return 1\n",
    });
    const noTestProfile = buildProfile(noPyTests, noPyTests, rubric);
    const noTestContract = discoverContract(noTestProfile, noPyTests, rubric, []);
    assert.equal(noTestContract.find((c) => c.kind === "test"), undefined, "0 test files + optional pytest dep must not fabricate pytest command");
  });

  test("checkOfflineStubs handles missing test command cleanly, and evaluateSandboxSkips tolerates tiny skips when no deps exist", () => {
    const dir = repo({ "main.go": "package main\n", "tests/stubs/stripe.json": "{}\n" });
    const stubs = checkOfflineStubs({
      classification: { component: "svc", archetype: "service", source: "structural", exempt: null, requiresServiceGates: true, settleBy: null, signals: [], backingStores: [], externalApis: ["stripe"], path: "." },
      policy: { archetype: "service", inheritRoot: false, backingStores: [], commands: [], sandboxSkipTags: [], maxSkippedOffline: 5 },
      tree: dir,
      files: ["main.go", "tests/stubs/stripe.json"],
      networkOff: true,
      offlineTestOutput: "",
      offlineTestPassed: false,
      hasTestCommand: false,
    });
    assert.equal(stubs.outcome, "not_met");
    assert.match(stubs.summary, /no test command found/i);

    const goOut = "=== RUN TestA\n--- PASS: TestA (0.00s)\n=== RUN TestB\n--- PASS: TestB (0.00s)\n=== RUN TestC\n--- SKIP: TestC (0.00s)\nPASS\n";
    const okNoDeps = evaluateSandboxSkips({ output: goOut, policy: { sandboxSkipTags: [], maxSkippedOffline: 5 }, tree: dir, testFiles: [], hasDependencies: false });
    assert.equal(okNoDeps.ok, true, "allows 1 skip out of passing tests when component has zero backing stores/external APIs");
    const strictWithDeps = evaluateSandboxSkips({ output: goOut, policy: { sandboxSkipTags: [], maxSkippedOffline: 5 }, tree: dir, testFiles: [], hasDependencies: true });
    assert.equal(strictWithDeps.ok, false, "keeps strict skip gating when backing stores/external APIs exist");
  });

  test("static instructions skip root-relative docs links and trailing-slash coverage paths; test-paths/secrets/signals hygiene holds", () => {
    const dir = repo({
      "README.md": [
        "See [API docs](/develop/api-reference/widgets) for details.",
        "Coverage report generated in `frontend/coverage/`.",
      ].join("\n"),
      "e2e_playwright/test_app.py": "import os\nos.environ['E2E_ONLY_VAR']\n",
      "testing/helper_test.go": 'package testing\nimport "os"\nfunc f() { os.Getenv("TEST_ONLY_VAR") }\n',
      "src/app.ts": "export const x = 1;\n",
      "docker-compose.yml": "services:\n  db:\n    ports:\n      - '5432:5432'\n  cache:\n    ports:\n      - '6379:6379'\n",
      "manifest-schema.json": '{"properties":{"password":"non-empty-string"}}\n',
    });
    const profile = buildProfile(dir, dir, rubric);
    const items = instructionItems(dir, profile);
    assert.deepEqual(items.filter((i) => i.staticResult === "fail"), [], "no false-positive wrong instructions for root-relative links or frontend/coverage/");

    assert.equal(isTestFile("e2e_playwright/test_app.py"), true);
    assert.equal(isTestFile("testing/foo.py"), true);
    assert.equal(isTestFile("pkg/auth/auth_test.go"), true);
    assert.equal(isNonProductPath("e2e_playwright/conftest.py"), true);
    assert.equal(notShipped("e2e_playwright/app.py"), "test");

    assert.equal(placeholderValue("password", "non-empty-string"), true);
    const findings = secretFindings("manifest-schema.json", '{"password": "custom-schema-descriptor-value"}', null, ["provider_token"], ["generic_assignment"]);
    assert.ok(findings.every((f) => !f.review && !f.blocking), "JSON Schema files are exempt from review hold");

    const sigs = staticSignals(dir, profile, []);
    const envSig = sigs.find((s) => s.id === "env_sample")!;
    assert.ok(!envSig.detail.includes("E2E_ONLY_VAR") && !envSig.detail.includes("TEST_ONLY_VAR"), `test env vars excluded: ${envSig.detail}`);
    const isoSig = sigs.find((s) => s.id === "isolation")!;
    assert.ok(isoSig.detail.includes("5432") && isoSig.detail.includes("6379"), `both compose ports reported: ${isoSig.detail}`);
  });
});

describe("Report accuracy, budget-cutoff prose, toolchain pins, and excluded-component capping", () => {
  test("fixes unproven L1 blocked count, budget-cutoff prose, duplicate prefix, toolchain dedup, and excluded component capping", () => {
    const mixed = repo({
      "package.json": JSON.stringify({ name: "mixed", scripts: { test: "node --test" } }),
      ".nvmrc": "22\n",
      "src/index.js": "export const x = 1;\n",
      "backend/pyproject.toml": '[project]\nname = "backend"\nversion = "0.1.0"\n',
      "backend/app.py": "x = 1\n",
    });
    const mixedProfile = buildProfile(mixed, mixed, rubric);
    assert.ok(
      mixedProfile.toolchain.missing.some((m) => m.includes(".python-version")),
      `mixed Node+Python repo should still check .python-version: ${JSON.stringify(mixedProfile.toolchain)}`,
    );

    const audit = makeAudit({
      components: [
        { id: "svc-a", share: 0.35 },
        { id: "svc-b", share: 0.35 },
      ],
    });
    audit.profile!.components[0].path = "svc-a";
    audit.profile!.components[1].path = "svc-b";
    for (let i = 0; i < 25; i++) {
      audit.profile!.components.push({
        id: `extra-${i}`,
        path: `apps/extra-${i}`,
        language: "py",
        stack: "pip",
        toolchain: "Python",
        manifest: `apps/extra-${i}/pyproject.toml`,
        lockfile: null,
        changeShare: 0.01,
        assessed: false,
        notAssessedReason: "outside the top 5 most active components",
      } as Component);
    }
    audit.profile!.toolchain = {
      pinned: false,
      files: [],
      missing: [
        "the Node version (.nvmrc or engines.node in package.json) for svc-a",
        "the Node version (.nvmrc or engines.node in package.json) for svc-b",
      ],
    };
    const bigRep = reportFor(audit);
    const tcAction = bigRep.actions.find((a) => a.itemId === "toolchain:repo");
    if (tcAction) {
      const nvmrcCount = (tcAction.doneWhen.match(/\.nvmrc/g) ?? []).length;
      assert.ok(nvmrcCount <= 2, `pinAdvice should not repeat .nvmrc per component: ${tcAction.doneWhen}`);
    }

    // Budget-cutoff faults row with decided > 0 should not display where: "not run" and should advise --budget-component.
    const budAudit = makeAudit({ components: [{ id: "app", share: 1 }] });
    budAudit.contract = [{ id: "cmd-app-test", kind: "test", component: "app", command: "npm test", cwd: ".", timeoutSec: 60, source: "package.json", reason: "test" }];
    addEvidence(budAudit, { checkId: "bootstrap.cold_replay", condition: "clean.install", component: "app", kind: "install", strength: "clean_replay", where: "container", result: "pass", summary: "install passed" });
    addEvidence(budAudit, { checkId: "bootstrap.cold_replay", condition: "clean.test", component: "app", kind: "test", contractId: "cmd-app-test", strength: "clean_replay", where: "container", result: "pass", summary: "test passed (5 of 5 tests)" });
    addEvidence(budAudit, { checkId: "bootstrap.cold_replay", condition: "lockfile", component: "app", strength: "clean_replay", where: "container", result: "pass", summary: "lockfile ok" });
    addEvidence(budAudit, {
      checkId: "verify.behavioral_oracle",
      condition: "faults",
      component: "app",
      strength: "clean_replay",
      where: "container",
      result: "not_run",
      blocked: "the component ran out of its time budget",
      summary: "planted faults: caught 2 of 3; 1 cut off by the time budget",
      durationMs: 12000,
      estimate: { caught: 2, decided: 3, planted: 3, rate: 0.67, low: 0.2, high: 0.95, carried: 0, verdict: "inconclusive" },
    });
    const budRep = reportFor(budAudit);
    const faultEv = budRep.details.evidence.find((e) => e.check === "verify.behavioral_oracle")!;
    assert.notEqual(faultEv.where, "not run", "partial faults run with decided > 0 shows actual execution place");
    assert.equal(faultEv.durationMs, 12000);
    const md = renderMarkdown(budRep, rubric);
    assert.match(md, /--budget-component/, "budget-blocked report advises --budget-component rather than CI with Docker");
    assert.deepEqual(validatePart1(budRep, rubric), [], "budget-blocked Part 1 executive.ask uses no code backticks");

    // Excluded component capping keeps report concise when >20 components are excluded.
    const bigMd = renderMarkdown(bigRep, rubric);
    assert.ok(bigMd.includes("more excluded components"), "Part 1 table summarizes >10 excluded components");
    assert.ok(bigMd.includes("apps/* (15 excluded)"), "Part 5 table groups >20 excluded components");
    assert.ok(bigRep.details.notAssessed.length <= 12, "Part 5 explanations cap large excluded lists");
  });
});

describe("language matching, Go failure extraction, toolchain pins, and lockfile hardening", () => {
  test("commandLanguage and commandsFor match all 10 supported Component languages", () => {
    const cases: Array<{ cmd: string; lang: Component["language"]; expectedCmdLang: string; wrongLang: Component["language"] }> = [
      { cmd: "npm test", lang: "js", expectedCmdLang: "js_ts", wrongLang: "py" },
      { cmd: "npx vitest run", lang: "ts", expectedCmdLang: "js_ts", wrongLang: "go" },
      { cmd: "ruff check .", lang: "py", expectedCmdLang: "py", wrongLang: "ts" },
      { cmd: "golangci-lint run", lang: "go", expectedCmdLang: "go", wrongLang: "rust" },
      { cmd: "cargo clippy --workspace", lang: "rust", expectedCmdLang: "rust", wrongLang: "go" },
      { cmd: "./mvnw test", lang: "java", expectedCmdLang: "jvm", wrongLang: "csharp" },
      { cmd: "./gradlew check", lang: "kotlin", expectedCmdLang: "jvm", wrongLang: "ruby" },
      { cmd: "dotnet test", lang: "csharp", expectedCmdLang: "csharp", wrongLang: "java" },
      { cmd: "composer test", lang: "php", expectedCmdLang: "php", wrongLang: "py" },
      { cmd: "bundle exec rubocop", lang: "ruby", expectedCmdLang: "ruby", wrongLang: "rust" },
    ];
    for (const { cmd, lang, expectedCmdLang, wrongLang } of cases) {
      assert.equal(commandLanguage(cmd), expectedCmdLang, `commandLanguage(${cmd})`);
      const contract: ContractCommand[] = [
        { id: "cmd-root", kind: "test", component: "*", command: cmd, cwd: ".", timeoutSec: 60, source: "ci", reason: "test" },
      ];
      assert.equal(commandsFor(contract, "comp", "test", lang).length, 1, `repo-wide ${cmd} must apply to ${lang}`);
      assert.equal(commandsFor(contract, "comp", "test", wrongLang).length, 0, `repo-wide ${cmd} must not apply to ${wrongLang}`);
    }
  });

  test("extractGoFailingPart preserves TestMain connection-refused and # <pkg> compile error lines", () => {
    const testMainLog = [
      "=== RUN   TestPass",
      "    ok_test.go:5: listening on localhost:8002",
      "--- PASS: TestPass (0.00s)",
      "PASS",
      "ok  \texample.com/pkg/ok\t0.01s",
      "2026/12/09 12:00:00 dial tcp 127.0.0.1:5432: connect: connection refused",
      "exit status 1",
      "FAIL\tgithub.com/x/svc/db\t0.02s",
    ].join("\n");
    const slicedMain = failingPart(testMainLog);
    assert.ok(slicedMain.includes("127.0.0.1:5432"), `keeps TestMain error line: ${slicedMain}`);
    assert.ok(!slicedMain.includes("localhost:8002"), `drops passing package output: ${slicedMain}`);
    const diagMain = diagnose(testMainLog, false, "test", 1);
    assert.equal(diagMain.cause, "service", `diagnoses TestMain DB failure as service: ${JSON.stringify(diagMain)}`);
    assert.match(diagMain.detail, /5432/);

    const buildFailLog = [
      "# example.com/pkg [example.com/pkg.test]",
      "./foo.go:12:5: undefined: bar",
      "api/h.go:5:2: no required module provides package example.com/missing",
      "FAIL\texample.com/pkg [build failed]",
    ].join("\n");
    const slicedBuild = failingPart(buildFailLog);
    assert.ok(slicedBuild.includes("./foo.go:12:5: undefined: bar"), `keeps compile error line: ${slicedBuild}`);
    assert.ok(slicedBuild.includes("no required module provides package"), `keeps missing module line: ${slicedBuild}`);
  });

  test("toolchain honors root package.json pins in Node workspace monorepos while skipping unused root tooling package.json in non-Node repos", () => {
    const wsMonorepo = repo({
      "package.json": JSON.stringify({
        name: "mono",
        private: true,
        workspaces: ["apps/*"],
        engines: { node: ">=22.14.0" },
        packageManager: "pnpm@9.0.0",
      }),
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n",
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "apps/web/package.json": JSON.stringify({ name: "web", scripts: { test: "node --test" } }),
      "apps/web/src/index.ts": "export const x = 1;\n",
    });
    const wsProfile = buildProfile(wsMonorepo, wsMonorepo, rubric);
    assert.equal(wsProfile.toolchain.pinned, true, `workspace root pins must satisfy members: ${JSON.stringify(wsProfile.toolchain)}`);
    assert.ok(wsProfile.toolchain.files.some((f) => f.includes("engines.node")), `finds root engines.node: ${JSON.stringify(wsProfile.toolchain)}`);
    assert.ok(wsProfile.toolchain.files.some((f) => f.includes("packageManager")), `finds root packageManager: ${JSON.stringify(wsProfile.toolchain)}`);

    const goWithRootToolingPkg = repo({
      "package.json": JSON.stringify({ name: "repo-tooling", private: true, devDependencies: { prettier: "^3.0.0" } }),
      "go.mod": "module example.com/svc\n\ngo 1.23\n",
      "main.go": "package main\nfunc main() {}\n",
      "main_test.go": 'package main\nimport "testing"\nfunc TestOk(t *testing.T) {}\n',
    });
    const goProfile = buildProfile(goWithRootToolingPkg, goWithRootToolingPkg, rubric);
    assert.equal(goProfile.toolchain.pinned, true, `unused root tooling package.json must not fail Go repo: ${JSON.stringify(goProfile.toolchain)}`);
  });

  test("go.mod alone without go.sum and Directory.Packages.props alone are not treated as committed lockfiles", () => {
    const goNoSum = repo({
      "go.mod": "module example.com/svc\n\ngo 1.23\n\nrequire github.com/pkg/errors v0.9.1\n",
      "main.go": "package main\nfunc main() {}\n",
      ".cursor/environment.json": JSON.stringify({ install: "go mod download" }),
    });
    const goProfile = buildProfile(goNoSum, goNoSum, rubric);
    assert.deepEqual(goProfile.lockfiles, [], `go.mod without go.sum must not be in profile.lockfiles: ${JSON.stringify(goProfile.lockfiles)}`);

    const cpmOnly = repo({
      "App.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n",
      "Directory.Packages.props": "<Project><ItemGroup><PackageVersion Include=\"Serilog\" Version=\"4.0.0\" /></ItemGroup></Project>\n",
      "Program.cs": "Console.WriteLine(1);\n",
    });
    const cpmProfile = buildProfile(cpmOnly, cpmOnly, rubric);
    assert.ok(!cpmProfile.lockfiles.includes("Directory.Packages.props"), `Directory.Packages.props must not be in profile.lockfiles: ${JSON.stringify(cpmProfile.lockfiles)}`);
  });

  test("failFastMutantCommand wrapper anchoring, scopedCommand bun/corepack, test-compat/--force-reinstall CI hints, and bare written-to static check", () => {
    assert.equal(failFastMutantCommand("uv run --with pytest pytest tests/"), "uv run --with pytest pytest -x tests/");
    assert.equal(failFastMutantCommand("cd pytest && pytest tests/"), "cd pytest && pytest -x tests/");
    assert.equal(failFastMutantCommand("uv run --frozen --extra test pytest -q"), "uv run --frozen --extra test pytest -x -q");
    assert.equal(failFastMutantCommand("pytest-watch"), "pytest-watch");

    const vitestRepo = repo({
      "frontend/package.json": JSON.stringify({ name: "fe", scripts: { test: "vitest run" } }),
    });
    assert.equal(scopedCommand("bun test", "frontend", ["frontend/src/App.test.tsx"], vitestRepo), null, "bun test is Bun built-in runner, not package script");
    assert.equal(scopedCommand("bun run test", "frontend", ["frontend/src/App.test.tsx"], vitestRepo), "bun run test src/App.test.tsx");
    assert.equal(scopedCommand("corepack pnpm run test", "frontend", ["frontend/src/App.test.tsx"], vitestRepo), "corepack pnpm run test src/App.test.tsx");
    assert.equal(scopedCommand("corepack yarn run test", "frontend", ["frontend/src/App.test.tsx"], vitestRepo), "corepack yarn run test src/App.test.tsx");

    const compatPy = repo({
      "pyproject.toml": '[project]\nname = "lib"\nversion = "1.0.0"\n\n[project.optional-dependencies]\ntest = ["pytest>=8", "httpx"]\n',
      "lib/__init__.py": "x = 1\n",
      "tests/test_lib.py": "def test_ok(): assert True\n",
      ".github/workflows/ci.yml": [
        "on: [push, pull_request]",
        "jobs:",
        "  test-compat:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: pip install --force-reinstall -e .[test]",
        "      - run: pytest",
      ].join("\n"),
    });
    const compatProfile = buildProfile(compatPy, compatPy, rubric);
    const compatContract = discoverContract(compatProfile, compatPy, rubric, []);
    const compatInstall = compatContract.find((c) => c.kind === "install")!;
    assert.ok(compatInstall.command.includes("[test]"), `test-compat with --force-reinstall keeps [test] extra: ${compatInstall.command}`);

    const docsRepo = repo({
      "AGENTS.md": [
        "Tests written in `tests/unit/app.test.ts`.",
        "Docs written to `docs/guide.md`.",
        "Baselines are written below `out/baseline.json`.",
      ].join("\n"),
      "src/app.ts": "export const x = 1;\n",
    });
    const docsProfile = buildProfile(docsRepo, docsRepo, rubric);
    const docItems = instructionItems(docsRepo, docsProfile);
    const failedPaths = docItems.filter((i) => i.staticResult === "fail").map((i) => i.text);
    assert.ok(failedPaths.some((t) => t.includes("tests/unit/app.test.ts")), `bare 'written in' must still flag missing path: ${JSON.stringify(failedPaths)}`);
    assert.ok(failedPaths.some((t) => t.includes("docs/guide.md")), `bare 'written to' must still flag missing path: ${JSON.stringify(failedPaths)}`);
    assert.ok(!failedPaths.some((t) => t.includes("out/baseline.json")), `'are written below' stays exempt: ${JSON.stringify(failedPaths)}`);
  });
});
