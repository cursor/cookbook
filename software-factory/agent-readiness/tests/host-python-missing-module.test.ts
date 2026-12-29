import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { isRepoLocalPythonModule } from "../skill/agent-readiness/scripts/lib/languages/python.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { environmentLimit, evidenceFromPhase, groundContext, newBudget, runContract, vmExecutor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { Audit, ContractCommand, Diagnosis, Evidence } from "../skill/agent-readiness/scripts/lib/types.ts";
import { blockedBy, judge, verdictOf } from "../skill/agent-readiness/scripts/lib/verdict.ts";
import { accusations } from "../support/evals/lib/expected.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const rubric = loadRubric("2026-12-beta");

function pyTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "readiness-k1-py-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

function scriptedVm(root: string, testOutput: string, exitCode = 1): Executor {
  const ex: Executor = {
    where: "disposable_vm",
    strength: "clean_replay",
    image: null,
    imageSource: null,
    root,
    exec: async (command) => {
      if (command.includes("--version")) return { exitCode: 0, output: "Python 3.12.3\n", timedOut: false, durationMs: 5 };
      if (command.includes("pip install") || command === "true") return { exitCode: 0, output: "", timedOut: false, durationMs: 10 };
      return { exitCode, output: testOutput, timedOut: false, durationMs: 25 };
    },
    offline: () => (ex.networkOff = true),
    online: () => ((ex.networkOff = false), true),
    networkOff: null,
    close: () => {},
  };
  return ex;
}

async function replayPython(
  root: string,
  ex: Executor,
  testCmd: Partial<ContractCommand> = {},
): Promise<{ audit: Audit; states: ReturnType<typeof componentStates>; report: ReturnType<typeof reportFor> }> {
  const profile = buildProfile(root, root, rubric);
  const comp = profile.components.find((c) => c.assessed)!;
  const audit = makeAudit({ rubric: rubric.version, components: [{ id: comp.id, share: 1, test: "missing" }] });
  audit.profile = profile;
  audit.environment.containerRuntime = null;
  audit.environment.image = null;
  audit.environment.hostMode = true;
  audit.environment.proofEnv = {
    kind: "disposable_vm",
    id: "cursor_cloud_agent",
    imageSource: null,
    detectedBy: ["a cloud agent pod cgroup"],
    network: "cut",
    canary: { ok: true, checks: [] },
    proves: true,
  };
  audit.contract = [
    { id: "cmd-repo-doctor", kind: "doctor", component: "*", cwd: ".", command: "python3 --version", source: "readiness", reason: "python", timeoutSec: 60 },
    { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "true", source: "readiness", reason: "install", timeoutSec: 60 },
    {
      id: `cmd-${comp.id}-test`,
      kind: "test",
      component: comp.id,
      cwd: ".",
      command: "python3 -m unittest discover -s tests -t .",
      source: ".github/workflows/ci.yml:12",
      reason: "the test command CI runs",
      timeoutSec: 60,
      tier: "ci",
      confidence: "declared",
      ...testCmd,
    },
  ];
  audit.evidence = [];
  const results = await runContract(ex, audit.contract, {
    components: new Set([comp.id]),
    budget: newBudget(5, 10),
    registryValues: [],
    profile,
    reruns: rubric.attribution?.reruns ?? [],
    ground: (rex, r) => groundContext(audit, rex, r),
  });
  for (const r of results) evidenceFromPhase(audit, ex, r, []);
  return { audit, states: componentStates(audit, rubric, comp.id), report: reportFor(audit) };
}

describe("K1: host/disposable-VM Python missing third-party module is blocked, never proven Level 0", () => {
  test("diagnose classifies ModuleNotFoundError and ImportError: No module named, without misclassifying cannot import name", () => {
    assert.deepEqual(diagnose("E   ModuleNotFoundError: No module named 'httpx'", false, "test"), { cause: "missing_module", detail: "module httpx is missing" });
    assert.deepEqual(diagnose("ImportError: No module named 'yaml'", false, "test"), { cause: "missing_module", detail: "module yaml is missing" });
    assert.deepEqual(diagnose("ImportError: No module named requests", false, "test"), { cause: "missing_module", detail: "module requests is missing" });
    assert.notEqual(diagnose("ImportError: cannot import name 'missing_fn' from 'myapp'", false, "test").cause, "missing_module");
  });

  test("isRepoLocalPythonModule distinguishes external third-party packages from broken repo-local submodule imports", () => {
    const dir = pyTree({
      "pyproject.toml": '[project]\nname = "my-app"\n',
      "src/my_app/__init__.py": "",
      "src/my_app/core.py": "def add(a, b): return a + b\n",
      "tests/test_core.py": "",
    });
    assert.equal(isRepoLocalPythonModule(dir, ".", "requests"), false);
    assert.equal(isRepoLocalPythonModule(dir, ".", "requests.adapters"), false);
    assert.equal(isRepoLocalPythonModule(dir, ".", "yaml"), false);
    assert.equal(isRepoLocalPythonModule(dir, ".", "my_app"), false, "package exists under src/, so missing it means it wasn't installed into host Python");
    assert.equal(isRepoLocalPythonModule(dir, ".", "my_app.core"), false, "submodule exists on disk under src/");
    assert.equal(isRepoLocalPythonModule(dir, ".", "my_app.deleted_sub"), true, "dotted submodule of repo package that does not exist on disk");
    assert.equal(isRepoLocalPythonModule(dir, ".", "tests.missing_helper"), true, "dotted submodule under repo tests/ that does not exist on disk");
  });

  test("environmentLimit blocks missing third-party Python modules in host/disposable-VM mode, never in container mode", () => {
    const dir = pyTree({ "pyproject.toml": '[project]\nname = "demo"\n', "demo/__init__.py": "", "tests/test_demo.py": "" });
    const pyCmd: ContractCommand = { id: "cmd-demo-test", kind: "test", component: "demo", cwd: ".", command: ".readiness-venv/bin/python -m pytest -q", source: "pyproject.toml", reason: "test", timeoutSec: 60 };
    const thirdParty: Diagnosis = { cause: "missing_module", detail: "module requests is missing" };
    const repoLocal: Diagnosis = { cause: "missing_module", detail: "module demo.nonexistent is missing" };

    assert.equal(environmentLimit({ where: "disposable_vm", image: null, imageSource: null, root: dir }, pyCmd, thirdParty, []), "Python module requests is not installed on this machine");
    assert.equal(environmentLimit({ where: "fresh_copy", image: null, imageSource: null, root: dir }, pyCmd, thirdParty, []), "Python module requests is not installed on this machine");
    assert.equal(environmentLimit({ where: "disposable_vm", image: null, imageSource: null, root: dir }, pyCmd, repoLocal, []), undefined, "broken repo-local import is not an environment limit");
    assert.equal(environmentLimit({ where: "container", image: "python:3.12-slim", imageSource: "audit", root: dir }, pyCmd, thirdParty, []), undefined, "container mode behavior is preserved");
  });

  for (const [label, output, cmdOverride] of [
    [
      "pytest partial-pass with ModuleNotFoundError",
      [
        "=================================== FAILURES ===================================",
        "__________________________________ test_fetch __________________________________",
        "tests/test_app.py:4: in test_fetch",
        "    import requests",
        "E   ModuleNotFoundError: No module named 'requests'",
        "=========================== short test summary info ============================",
        "FAILED tests/test_app.py::test_fetch - ModuleNotFoundError: No module named 'requests'",
        "1 failed, 2 passed in 0.08s",
      ].join("\n"),
      { command: ".readiness-venv/bin/python -m pytest -q", tier: "convention" as const, confidence: "derived" as const },
    ],
    [
      "pytest collection ImportError while importing test module",
      [
        "==================================== ERRORS ====================================",
        "____________________ ERROR collecting tests/test_app.py ________________________",
        "ImportError while importing test module '/tmp/work/tests/test_app.py'.",
        "Traceback:",
        "tests/test_app.py:1: in <module>",
        "    import httpx",
        "E   ModuleNotFoundError: No module named 'httpx'",
        "=========================== short test summary info ============================",
        "ERROR tests/test_app.py",
        "1 error in 0.05s",
      ].join("\n"),
      { command: ".readiness-venv/bin/python -m pytest -q", tier: "ci" as const, confidence: "declared" as const },
    ],
    [
      "unittest discovery error with ImportError: No module named",
      [
        "======================================================================",
        "ERROR: test_app (unittest.loader._FailedTest.test_app)",
        "----------------------------------------------------------------------",
        "ImportError: Failed to import test module: test_app",
        "Traceback (most recent call last):",
        "  File \"tests/test_app.py\", line 1, in <module>",
        "    import yaml",
        "ImportError: No module named 'yaml'",
        "----------------------------------------------------------------------",
        "Ran 1 test in 0.001s",
        "",
        "FAILED (errors=1)",
      ].join("\n"),
      { command: "python3 -m unittest discover -s tests -t .", tier: "ci" as const, confidence: "declared" as const },
    ],
  ] as const) {
    test(`disposable-VM replay blocks ${label} and never seals proven Level 0`, async () => {
      const dir = pyTree({
        "pyproject.toml": '[project]\nname = "demo"\n',
        "demo/__init__.py": "def ok(): return True\n",
        "tests/test_app.py": "def test_ok(): assert True\n",
      });
      const { audit, states, report } = await replayPython(dir, scriptedVm(dir, output), cmdOverride);
      assert.equal(states["clean.test"].state, "blocked", states["clean.test"].reason);
      assert.match(states["clean.test"].reason, /Python module \w+ is not installed on this machine/);
      const testEv = audit.evidence.find((e) => e.kind === "test")!;
      assert.equal(verdictOf(testEv, rubric), "blocked");
      assert.equal(report.maturity.unproven, true);
      assert.equal(report.maturity.status, "unproven");
      assert.notEqual(report.maturity.outcome, "proven");
      assert.equal(report.components.included[0].status, "unproven");
      assert.equal(report.details.evidence.find((e) => e.ran === testEv.command)?.result, "blocked");
      assert.deepEqual(accusations(report, audit), []);
    });
  }

  test("attribute and verdict.ts guard host/disposable-VM Python missing_module even without pre-set blocked", () => {
    const a = attribute({
      result: "fail",
      kind: "test",
      where: "disposable_vm",
      summary: "test failed: module requests is missing",
      outputTail: "ModuleNotFoundError: No module named 'requests'\n1 failed, 2 passed in 0.05s",
      diagnosis: { cause: "missing_module", detail: "module requests is missing" },
    });
    assert.equal(a?.verdict, "environment");
    assert.equal(a?.detail, "Python module requests is not installed on this machine");

    const ev: Evidence = {
      id: "ev-1",
      checkId: "bootstrap.cold_replay",
      condition: "clean.test",
      component: "demo",
      kind: "test",
      contractId: "cmd-demo-test",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "fail",
      command: "python3 -m pytest -q",
      summary: "test failed: module requests is missing",
      diagnosis: { cause: "missing_module", detail: "module requests is missing" },
      at: "2026-12-01T00:00:00.000Z",
    };
    assert.equal(blockedBy(ev), "Python module requests is not installed on this machine");
    assert.equal(judge(ev, rubric).verdict, "blocked");
  });

  test("live disposable-VM Python run: missing third-party module is blocked, while assertion failure and broken repo-local import seal proven Level 0", async () => {
    // 1. Missing third-party module on host -> blocked / unproven, never proven Level 0.
    const missingThirdParty = pyTree({
      "pyproject.toml": '[project]\nname = "calc"\n',
      "calc/__init__.py": "def add(a, b): return a + b\n",
      "tests/__init__.py": "",
      "tests/test_calc.py": [
        "import unittest",
        "import nonexistent_third_party_pkg_k1_check",
        "",
        "class TestCalc(unittest.TestCase):",
        "    def test_add(self):",
        "        self.assertEqual(1 + 1, 2)",
      ].join("\n"),
    });
    const exMissing = vmExecutor(missingThirdParty, [], false, true);
    try {
      const res = await replayPython(missingThirdParty, exMissing);
      assert.equal(res.states["clean.test"].state, "blocked", res.states["clean.test"].reason);
      assert.match(res.states["clean.test"].reason, /Python module nonexistent_third_party_pkg_k1_check is not installed on this machine/);
      assert.equal(res.report.maturity.status, "unproven");
      assert.equal(res.report.components.included[0].status, "unproven");
      assert.deepEqual(accusations(res.report, res.audit), []);
    } finally {
      exMissing.close();
    }

    // 2. Positive control A: genuine assertion failure -> Level 0 / proven.
    const assertionBug = pyTree({
      "pyproject.toml": '[project]\nname = "calc"\n',
      "calc/__init__.py": "def add(a, b): return a - b\n",
      "tests/__init__.py": "",
      "tests/test_calc.py": [
        "import unittest",
        "from calc import add",
        "",
        "class TestCalc(unittest.TestCase):",
        "    def test_zero(self):",
        "        self.assertEqual(add(2, 0), 2)",
        "    def test_add(self):",
        "        self.assertEqual(add(2, 3), 5)",
      ].join("\n"),
    });
    const exAssert = vmExecutor(assertionBug, [], false, true);
    try {
      const res = await replayPython(assertionBug, exAssert);
      assert.equal(res.states["clean.test"].state, "not_met", res.states["clean.test"].reason);
      assert.equal(res.report.maturity.level, 0);
      assert.equal(res.report.maturity.status, "proven");
      assert.equal(res.report.components.included[0].level, 0);
      assert.equal(res.report.components.included[0].status, "proven");
    } finally {
      exAssert.close();
    }

    // 3. Positive control B: broken repo-local module import -> Level 0 / proven.
    const brokenLocalImport = pyTree({
      "pyproject.toml": '[project]\nname = "calc"\n',
      "calc/__init__.py": "def add(a, b): return a + b\n",
      "tests/__init__.py": "",
      "tests/test_calc.py": [
        "import unittest",
        "from calc.deleted_helper import helper",
        "",
        "class TestCalc(unittest.TestCase):",
        "    def test_helper(self):",
        "        self.assertTrue(helper())",
      ].join("\n"),
    });
    const exLocal = vmExecutor(brokenLocalImport, [], false, true);
    try {
      const res = await replayPython(brokenLocalImport, exLocal);
      assert.equal(res.states["clean.test"].state, "not_met", res.states["clean.test"].reason);
      assert.equal(res.report.maturity.level, 0);
      assert.equal(res.report.maturity.status, "proven");
      assert.equal(res.report.components.included[0].level, 0);
      assert.equal(res.report.components.included[0].status, "proven");
    } finally {
      exLocal.close();
    }

    // 4. Positive control C: broken symbol import from repo-local module -> Level 0 / proven.
    const brokenSymbolImport = pyTree({
      "pyproject.toml": '[project]\nname = "calc"\n',
      "calc/__init__.py": "def add(a, b): return a + b\n",
      "tests/__init__.py": "",
      "tests/test_calc.py": [
        "import unittest",
        "from calc import nonexistent_symbol",
        "",
        "class TestCalc(unittest.TestCase):",
        "    def test_symbol(self):",
        "        self.assertTrue(nonexistent_symbol())",
      ].join("\n"),
    });
    const exSymbol = vmExecutor(brokenSymbolImport, [], false, true);
    try {
      const res = await replayPython(brokenSymbolImport, exSymbol);
      assert.equal(res.states["clean.test"].state, "not_met", res.states["clean.test"].reason);
      assert.equal(res.report.maturity.level, 0);
      assert.equal(res.report.maturity.status, "proven");
      assert.equal(res.report.components.included[0].level, 0);
      assert.equal(res.report.components.included[0].status, "proven");
    } finally {
      exSymbol.close();
    }
  });
});
