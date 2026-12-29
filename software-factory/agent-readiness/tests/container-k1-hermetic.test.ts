import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { containerImage, discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { architectureGap, diagnose, testCounts } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { goTestCounts } from "../skill/agent-readiness/scripts/lib/languages/go.ts";
import { ciCommands, ciTestScript } from "../skill/agent-readiness/scripts/lib/plan/ci.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { environmentLimit, newBudget, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import type { RunOutcome } from "../skill/agent-readiness/scripts/lib/run.ts";
import type { ContractCommand } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const rubric = loadRubric("2026-12-beta");

function mkRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "readiness-k1-container-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  return dir;
}

function fakeContainer(run: (command: string, cwd: string) => RunOutcome, opts: { image?: string; addTool?: (tool: string) => boolean } = {}): Executor {
  return {
    where: "container",
    strength: "clean_replay",
    image: opts.image ?? "python:3.12-slim",
    imageSource: "audit",
    root: "/work",
    exec: async (command, cwd) => run(command, cwd),
    offline: () => true,
    online: () => true,
    addTool: opts.addTool,
    networkOff: true,
    close: () => {},
  };
}

const okOut = (output = ""): RunOutcome => ({ exitCode: 0, timedOut: false, durationMs: 10, output });
const failOut = (output: string, exitCode = 1): RunOutcome => ({ exitCode, timedOut: false, durationMs: 10, output });
const mkCmd = (id: string, kind: ContractCommand["kind"], command: string, component = "app", cwd = ".", extra: Partial<ContractCommand> = {}): ContractCommand => ({
  id,
  kind,
  component,
  cwd,
  command,
  source: "readiness",
  reason: kind,
  timeoutSec: 60,
  tier: "manifest",
  confidence: "declared",
  ...extra,
});

describe("container K1: cross-component install isolation", () => {
  test("a polyglot repo whose only assessed component has its own install does not emit an unneeded root npm install", () => {
    const dir = mkRepo({
      "package.json": JSON.stringify({ name: "docs-wrapper", private: true }),
      "package-lock.json": JSON.stringify({ name: "docs-wrapper", lockfileVersion: 3, packages: {} }),
      "backend/go.mod": "module example.com/backend\n\ngo 1.23\n",
      "backend/go.sum": "",
      "backend/add.go": "package backend\nfunc Add(a, b int) int { return a + b }\n",
      "backend/add_test.go": "package backend\nimport \"testing\"\nfunc TestAdd(t *testing.T) {}\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    for (const c of profile.components) c.assessed = c.id === "backend";
    const contract = discoverContract(profile, dir, rubric, []);
    assert.equal(contract.some((c) => c.id === "cmd-repo-install"), false, "no unused root install when every assessed component has its own");
    assert.ok(contract.some((c) => c.id === "cmd-backend-install" && c.component === "backend"));
  });

  test("a failing repo-wide install does not gate a standalone component with its own non-fallback install", async () => {
    const ex = fakeContainer((command) => {
      if (command === "npm ci --root") return failOut("npm error ERESOLVE unable to resolve dependency tree");
      if (command === "npm ci --standalone") return okOut("added 5 packages");
      if (command === "npm test --standalone") return okOut("Tests  4 passed (4)\n");
      return okOut();
    }, { image: "node:22-bookworm" });
    const contract: ContractCommand[] = [
      mkCmd("cmd-repo-install", "install", "npm ci --root", "*", "."),
      mkCmd("cmd-web-test", "test", "npm test --web", "web", "packages/web"),
      mkCmd("cmd-tool-install", "install", "npm ci --standalone", "tool", "apps/tool"),
      mkCmd("cmd-tool-test", "test", "npm test --standalone", "tool", "apps/tool"),
    ];
    const results = await runContract(ex, contract, { components: new Set(["web", "tool"]), budget: newBudget(10, 10), registryValues: [] });
    const byId = new Map(results.map((r) => [r.cmd.id, r]));
    assert.equal(byId.get("cmd-repo-install")?.status, "fail");
    assert.equal(byId.get("cmd-web-test")?.status, "not_run", "workspace member without own install stays gated");
    assert.equal(byId.get("cmd-tool-install")?.status, "pass", "standalone component runs its own install");
    assert.equal(byId.get("cmd-tool-test")?.status, "pass", "standalone component runs its own hermetic tests");
  });

  test("positive control: a standalone component whose own install fails still gates its own tests", async () => {
    const ex = fakeContainer((command) => (command.includes("ci") ? failOut("npm error ERESOLVE") : okOut()), { image: "node:22-bookworm" });
    const contract: ContractCommand[] = [
      mkCmd("cmd-tool-install", "install", "npm ci --standalone", "tool", "apps/tool"),
      mkCmd("cmd-tool-test", "test", "npm test --standalone", "tool", "apps/tool"),
    ];
    const results = await runContract(ex, contract, { components: new Set(["tool"]), budget: newBudget(10, 10), registryValues: [] });
    assert.equal(results.find((r) => r.cmd.id === "cmd-tool-test")?.status, "not_run");
  });
});

describe("container K1: green test output never parsed as reportedFailures > 0", () => {
  test("Mocha green summary ignores an earlier fixture line containing '1 failing'", async () => {
    const out = "  fixture output:\n    1 failing\n\n  42 passing (1s)\n";
    assert.deepEqual(testCounts(out), { passed: 42, failed: 0, total: 42 });
    const ex = fakeContainer(() => okOut(out), { image: "node:22-bookworm" });
    const [res] = await runContract(ex, [mkCmd("cmd-app-test", "test", "npm test")], { components: new Set(["app"]), budget: newBudget(10, 10), registryValues: [] });
    assert.equal(res.status, "pass");
  });

  test("Vitest green summary wins over an earlier embedded node --test failure snippet", async () => {
    const out = "stdout | runner.test.ts\n# tests 2\n# pass 1\n# fail 1\n\n Test Files  5 passed (5)\n      Tests  20 passed (20)\n";
    assert.deepEqual(testCounts(out), { passed: 20, failed: 0, total: 20 });
    const ex = fakeContainer(() => okOut(out), { image: "node:22-bookworm" });
    const [res] = await runContract(ex, [mkCmd("cmd-app-test", "test", "npm test")], { components: new Set(["app"]), budget: newBudget(10, 10), registryValues: [] });
    assert.equal(res.status, "pass");
  });

  test("bun test green summary ignores an earlier '1 fail' line outside its summary block", () => {
    const filler = Array.from({ length: 12 }, (_, i) => `log line ${i}`).join("\n");
    const out = ` 1 fail\n${filler}\n 10 pass\nRan 10 tests across 2 files. [42.00ms]\n`;
    assert.deepEqual(testCounts(out), { passed: 10, failed: 0, total: 10 });
  });

  test("Python unittest green summary ignores an earlier fixture 'FAILED (failures=1)' line", async () => {
    const out = "captured stderr: FAILED (failures=1)\n......\n----------------------------------------------------------------------\nRan 15 tests in 0.120s\n\nOK\n";
    assert.deepEqual(testCounts(out), { passed: 15, failed: 0, total: 15 });
    const ex = fakeContainer(() => okOut(out));
    const [res] = await runContract(ex, [mkCmd("cmd-app-test", "test", ".venv/bin/python -m unittest")], { components: new Set(["app"]), budget: newBudget(10, 10), registryValues: [] });
    assert.equal(res.status, "pass");
  });

  test("Python pytest ANSI-colored green summary wins over an earlier embedded unittest failure", () => {
    const out = "Ran 1 test in 0.01s\nFAILED (failures=1)\n\x1b[32m12 passed in 0.45s\x1b[0m\n";
    assert.deepEqual(testCounts(out), { passed: 12, failed: 0, total: 12 });
  });

  test("Go green run with all ok packages ignores a '--- FAIL:' line printed by a test fixture", () => {
    const out = "=== RUN   TestReporter\n--- FAIL: TestMockFailure (0.00s)\n--- PASS: TestReporter (0.01s)\nPASS\nok  \texample.com/pkg\t0.015s\n";
    assert.deepEqual(goTestCounts(out), { passed: 1, failed: 0, total: 1 });
  });

  test("positive controls: real failing tests that exit 0 still fail and attribute to the repo", async () => {
    const cases: [string, string][] = [
      ["node --test", "ℹ tests 3\nℹ pass 2\nℹ fail 1\n"],
      ["mocha", "  2 passing (1s)\n  1 failing\n"],
      ["unittest", "Ran 3 tests in 0.05s\n\nFAILED (failures=1)\n"],
    ];
    for (const [label, output] of cases) {
      assert.equal(testCounts(output)?.failed, 1, `${label} still counts 1 failure`);
      const ex = fakeContainer(() => okOut(output), { image: "node:22-bookworm" });
      const [res] = await runContract(ex, [mkCmd("cmd-app-test", "test", "npm test")], { components: new Set(["app"]), budget: newBudget(10, 10), registryValues: [] });
      assert.equal(res.status, "fail", `${label} exiting 0 with real failures must fail`);
      const attr = attribute({
        result: "fail",
        kind: "test",
        where: "container",
        diagnosis: res.diagnosis ?? undefined,
        summary: res.diagnosis?.detail ?? "",
        outputTail: output,
        context: { toolchain: { ok: true, what: "doctor passed" }, pinned: true, tier: "manifest", confidence: "declared", counts: testCounts(output) },
      }, "audit");
      assert.equal(attr?.verdict, "repo", `${label} real failure still attributes to repo`);
    }
    const goFail = "=== RUN   TestBroken\n--- FAIL: TestBroken (0.00s)\nFAIL\nFAIL\texample.com/pkg\t0.01s\n";
    assert.deepEqual(goTestCounts(goFail), { passed: 0, failed: 1, total: 1 }, "Go failure with FAIL package line still reports failed: 1");
  });
});

describe("container K1: CI test command and Python image selection", () => {
  test("ciTestScript ignores non-Linux jobs and prefers primary unit tests over e2e/integration workflows", () => {
    const dir = mkRepo({
      ".github/workflows/a-macos.yml": "jobs:\n  mac:\n    runs-on: macos-latest\n    steps:\n      - run: npm run test:mac\n",
      ".github/workflows/e2e.yml": "jobs:\n  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run test:e2e\n",
      ".github/workflows/test.yml": "jobs:\n  unit:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run test:integration\n      - run: npm run test:unit\n",
    });
    const scripts = { "test:mac": "vitest run mac", "test:e2e": "vitest run e2e", "test:integration": "vitest run int", "test:unit": "vitest run unit" };
    const cmds = ciCommands(dir, [".github/workflows/a-macos.yml", ".github/workflows/e2e.yml", ".github/workflows/test.yml"]);
    assert.deepEqual(ciTestScript(cmds, ".", scripts, /^$/), { script: "test:unit", called: "test:unit", source: ".github/workflows/test.yml:6" });
  });

  test("nodeCommands keeps hermetic package.json scripts.test when CI only has a secondary e2e workflow", () => {
    const dir = mkRepo({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "vitest run", "test:e2e": "vitest run e2e" }, devDependencies: { vitest: "^2.0.0" } }),
      "package-lock.json": JSON.stringify({ name: "app", lockfileVersion: 3, packages: {} }),
      ".github/workflows/e2e.yml": "jobs:\n  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm run test:e2e\n",
      "src/app.test.ts": "export {};\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const contract = discoverContract(profile, dir, rubric, []);
    const testCmd = contract.find((c) => c.kind === "test");
    assert.equal(testCmd?.command, "npm run test", "must not replace hermetic scripts.test with e2e.yml test:e2e");
  });

  test("ciPythonTest prefers hermetic unit pytest over integration pytest in the same workflow", () => {
    const dir = mkRepo({
      "pyproject.toml": "[project]\nname = \"app\"\nrequires-python = \">=3.11\"\n",
      "uv.lock": "version = 1\n",
      ".github/workflows/ci.yml": "jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: uv run pytest tests/integration\n      - run: uv run pytest tests/unit\n",
      "tests/unit/test_ok.py": "def test_ok(): assert True\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const contract = discoverContract(profile, dir, rubric, []);
    const testCmd = contract.find((c) => c.kind === "test");
    assert.equal(testCmd?.command, ".venv/bin/python -m pytest tests/unit");
  });

  test("pythonImage honors requires-python upper bounds instead of picking an incompatible default", () => {
    const bounded = mkRepo({
      "pyproject.toml": "[project]\nname = \"app\"\nrequires-python = \">=3.9,<3.12\"\n",
      "uv.lock": "version = 1\n",
      "tests/test_ok.py": "def test_ok(): assert True\n",
    });
    assert.equal(containerImage(buildProfile(bounded, bounded, rubric), bounded), "ghcr.io/astral-sh/uv:python3.11-trixie-slim");

    const tilde = mkRepo({
      "pyproject.toml": "[project]\nname = \"app\"\nrequires-python = \"~=3.10.0\"\n",
      "requirements.txt": "pytest==8.0.0\n",
      "tests/test_ok.py": "def test_ok(): assert True\n",
    });
    assert.equal(containerImage(buildProfile(tilde, tilde, rubric), tilde), "python:3.10-slim");
  });
});

describe("container K1: subprocess missing tools and git auto-install", () => {
  test("Python subprocess missing git triggers toolExperiment in container mode and passes", async () => {
    let gitInstalled = false;
    const pyMissingGit = [
      "=================================== FAILURES ===================================",
      "_________________________________ test_commit __________________________________",
      "tests/test_repo.py:8: in test_commit",
      "    subprocess.run(['git', 'init'], check=True)",
      "/usr/local/lib/python3.12/subprocess.py:548: in run",
      "    with Popen(*popenargs, **kwargs) as process:",
      "/usr/local/lib/python3.12/subprocess.py:1955: in _execute_child",
      "    raise child_exception_type(errno_num, err_msg, err_filename)",
      "E   FileNotFoundError: [Errno 2] No such file or directory: 'git'",
      "=========================== short test summary info ============================",
      "FAILED tests/test_repo.py::test_commit - FileNotFoundError: [Errno 2] No such...",
      "1 failed in 0.12s",
    ].join("\n");
    const d = diagnose(pyMissingGit, false, "test", 1);
    assert.deepEqual(d, { cause: "missing_tool", detail: "git is not installed" });

    const ex = fakeContainer(
      () => (gitInstalled ? okOut("3 passed in 0.20s\n") : failOut(pyMissingGit)),
      { addTool: (tool) => (tool === "git" ? (gitInstalled = true) : false) },
    );
    const results = await runContract(ex, [mkCmd("cmd-app-test", "test", ".venv/bin/python -m pytest -q")], {
      components: new Set(["app"]),
      budget: newBudget(10, 10),
      registryValues: [],
      reruns: ["tool", "network"],
    });
    assert.equal(gitInstalled, true, "toolExperiment installed git into the audit image");
    assert.equal(results.at(-1)?.status, "pass", "hermetic test passes after adding git");
  });

  test("Go, Java and .NET missing executable errors diagnose as missing_tool", () => {
    assert.deepEqual(diagnose('--- FAIL: TestGit (0.00s)\n    exec: "git": executable file not found in $PATH\nFAIL\texample.com/repo\t0.01s\n', false, "test", 1), { cause: "missing_tool", detail: "git is not installed" });
    assert.equal(
      diagnose("=== RUN   TestPass\n--- PASS: TestPass (0.00s)\n=== RUN   TestDb\n    db_test.go:18: dial tcp 127.0.0.1:5432: connect: connection refused\n--- FAIL: TestDb (0.00s)\nFAIL\nFAIL\texample.com/repo\t0.01s\n", false, "test", 1).cause,
      "service",
    );
    assert.deepEqual(diagnose('java.io.IOException: Cannot run program "git": error=2, No such file or directory\n', false, "test", 1), { cause: "missing_tool", detail: "git is not installed" });
    assert.deepEqual(diagnose("System.ComponentModel.Win32Exception: An error occurred trying to start process 'ffmpeg' with working directory '/work'. No such file or directory\n", false, "test", 1), { cause: "missing_tool", detail: "ffmpeg is not installed" });
  });

  test("positive control: Python FileNotFoundError on a missing data file stays a repo fault, not missing_tool", () => {
    const pyMissingFile = [
      "=================================== FAILURES ===================================",
      "_________________________________ test_load ____________________________________",
      "tests/test_config.py:10: in test_load",
      "    open('config.json')",
      "E   FileNotFoundError: [Errno 2] No such file or directory: 'config.json'",
      "1 failed in 0.05s",
    ].join("\n");
    const d = diagnose(pyMissingFile, false, "test", 1);
    assert.notEqual(d.cause, "missing_tool");
    const attr = attribute({
      result: "fail",
      kind: "test",
      where: "container",
      diagnosis: d,
      summary: d.detail,
      outputTail: pyMissingFile,
      context: { toolchain: { ok: true, what: "doctor passed" }, pinned: true, tier: "manifest", confidence: "declared", counts: { passed: 0, failed: 1, total: 1 } },
    }, "audit");
    assert.equal(attr?.verdict, "repo");
  });
});

describe("container K1: Mac arm64 architectureGap and pkg-config missing_library", () => {
  const container = { where: "container" as const, image: "node:22-bookworm", imageSource: "audit" as const };

  test("unscoped linux-arm64 native packages, unsupported architecture and wrong ELF class block on arm64, not x64", () => {
    const unscoped = diagnose("Error: Cannot find module 'esbuild-linux-arm64'", false, "test", 1);
    assert.equal(unscoped.architecture?.needs, "arm64");
    assert.ok(environmentLimit(container, mkCmd("t", "test", "npm test"), unscoped, [], "arm64"));
    assert.equal(environmentLimit(container, mkCmd("t", "test", "npm test"), unscoped, [], "x64"), undefined);

    const unsup = diagnose("Error: Unsupported architecture: arm64", false, "test", 1);
    assert.equal(unsup.architecture?.needs, "arm64");
    assert.ok(environmentLimit(container, mkCmd("t", "test", "npm test"), unsup, [], "arm64"));

    const elf = diagnose("dlopen: /work/native.node: wrong ELF class: ELFCLASS64", false, "test", 1);
    assert.equal(elf.architecture?.needs, null);
    assert.ok(environmentLimit(container, mkCmd("t", "test", "npm test"), elf, [], "arm64"));
    assert.equal(environmentLimit(container, mkCmd("t", "test", "npm test"), elf, [], "x64"), undefined);

    assert.equal(architectureGap("exec /work/scripts/start.sh: exec format error"), null, "shebang-less script stays repo's");
  });

  test("pkg-config missing system library is missing_library and undetermined in an audit image", () => {
    const out = "Package libffi was not found in the pkg-config search path.\n";
    const d = diagnose(out, false, "install", 1);
    assert.deepEqual(d, { cause: "missing_library", detail: "the system library libffi is missing" });
    const attr = attribute({
      result: "fail",
      kind: "install",
      where: "container",
      diagnosis: d,
      summary: d.detail,
      outputTail: out,
      context: { toolchain: { ok: true, what: "doctor passed" }, pinned: true },
    }, "audit");
    assert.equal(attr?.verdict, "undetermined");
  });
});

describe("container K1: .NET Directory.Build.props test discovery and lowercase tests/ counting", () => {
  test("discovers dotnet test projects inheriting Microsoft.NET.Test.Sdk from Directory.Build.props and counts lowercase tests/", () => {
    const dir = mkRepo({
      "App.sln": "Microsoft Visual Studio Solution File, Format Version 12.00\n",
      "src/App/App.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n",
      "src/App/Calc.cs": "namespace App; public class Calc { public int Add(int a, int b) => a + b; }\n",
      "tests/Directory.Build.props": "<Project><ItemGroup><PackageReference Include=\"Microsoft.NET.Test.Sdk\" Version=\"17.11.0\" /></ItemGroup></Project>\n",
      "tests/App.Specs/App.Specs.csproj": "<Project Sdk=\"Microsoft.NET.Sdk\"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n",
      "tests/App.Specs/CalcSpecs.cs": "namespace App.Specs; public class CalcSpecs {}\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const comp = profile.components.find((c) => c.assessed)!;
    assert.equal(comp.testFiles, 1, "lowercase tests/ directory is counted");
    const contract = discoverContract(profile, dir, rubric, []);
    const testCmd = contract.find((c) => c.kind === "test");
    assert.ok(testCmd, "dotnet test command is discovered via ancestor Directory.Build.props");
    assert.match(testCmd!.command, /^dotnet test\b/);
  });

  test("positive control: a component with genuinely no test files and no test command still seals proven Level 0", () => {
    const audit = makeAudit({ components: [{ id: "lib", share: 1, test: "missing", testFiles: 0 }] });
    const report = reportFor(audit);
    const lib = report.components.included.find((c) => c.id === "lib")!;
    assert.equal(lib.level, 0);
    assert.equal(lib.unproven, false);
  });
});

describe("composed #186 + #187 test-count semantics", () => {
  test("Go catches package-level FAIL\\t panics and [no test files] while ignoring fixture --- FAIL: on all-ok runs", () => {
    assert.deepEqual(goTestCounts("--- PASS: TestOk (0.00s)\npanic: boom\nFAIL\texample.com/app\t0.02s\n"), { passed: 1, failed: 1, total: 2 });
    assert.deepEqual(goTestCounts("?\texample.com/empty\t[no test files]\n"), { passed: 0, failed: 0, total: 0 });
    assert.deepEqual(goTestCounts("=== RUN   TestFixture\n--- FAIL: FakeInner (0.00s)\n--- PASS: TestFixture (0.01s)\nPASS\nok  \texample.com/app\t0.01s\n"), { passed: 1, failed: 0, total: 1 });
  });

  test("Node counts # cancelled in final block and zero-test markers while ignoring earlier fixture output", () => {
    assert.deepEqual(testCounts("# fail 3\n\n# tests 5\n# pass 3\n# fail 0\n# cancelled 2\n"), { passed: 3, failed: 2, total: 5 });
    assert.deepEqual(testCounts("fixture:\n1 failing\n\nTests  4 passed | 1 skipped (5)\n"), { passed: 4, failed: 0, total: 5 });
    assert.deepEqual(testCounts("No test files found, exiting with code 0\n"), { passed: 0, failed: 0, total: 0 });
  });

  test("Python counts pytest errors and unittest skipped while ignoring earlier fixture summaries", () => {
    assert.deepEqual(testCounts("FAILED (failures=2)\n\nRan 4 tests in 0.01s\n\nOK (skipped=1)\n"), { passed: 3, failed: 0, total: 4 });
    assert.deepEqual(testCounts("1 passed in 0.01s\n\n2 passed, 1 error in 0.05s\n"), { passed: 2, failed: 1, total: 3 });
  });
});
