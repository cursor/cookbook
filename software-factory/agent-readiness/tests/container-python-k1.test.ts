import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { attribute, networkVerdict, rerunsOnline } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { detectRuntime } from "../skill/agent-readiness/scripts/lib/container.ts";
import { discoverContract, testGroups } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { testExtras, withVenvPath } from "../skill/agent-readiness/scripts/lib/languages/python.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { environmentLimit, evidenceFromPhase, groundContext, newBudget, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import type { Audit, ContractCommand, Diagnosis, Evidence } from "../skill/agent-readiness/scripts/lib/types.ts";
import { judge, verdictOf } from "../skill/agent-readiness/scripts/lib/verdict.ts";
import { auditFiles, factConflicts } from "../support/holdout/observe.ts";
import { readiness } from "../support/tools/fixture.ts";
import { reportFor } from "./helpers.ts";

const beta = loadRubric("2026-12-beta");
const NOW = "2026-12-01T12:00:00Z";

function makeRepo(files: Record<string, string>, opts: { git?: boolean } = {}): string {
  const dir = join(mkdtempSync(join(tmpdir(), "readiness-py-k1-")), "repo");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  if (opts.git) {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "init"], { cwd: dir });
  }
  return dir;
}

function planOf(files: Record<string, string>) {
  const dir = makeRepo(files);
  const profile = buildProfile(dir, dir, beta);
  const contract = discoverContract(profile, dir, beta, []);
  return { dir, profile, contract };
}

const byKind = (contract: ContractCommand[], kind: ContractCommand["kind"]) => contract.find((c) => c.kind === kind && !c.fallbackFor);

function fakeContainerExecutor(root: string, testOutput: string): Executor & { testRuns: number } {
  let networkOff = false;
  const ex: Executor & { testRuns: number } = {
    where: "container",
    strength: "clean_replay",
    image: "python:3.12-slim",
    imageSource: "audit",
    root,
    testRuns: 0,
    exec: async (command) => {
      if (command.includes("pip install") || command.includes("--version")) {
        return { exitCode: 0, output: "ok\n", timedOut: false, durationMs: 10 };
      }
      ex.testRuns++;
      return { exitCode: 1, output: testOutput, timedOut: false, durationMs: 20 };
    },
    offline: () => {
      networkOff = true;
      return true;
    },
    online: () => {
      networkOff = false;
      return true;
    },
    get networkOff() {
      return networkOff;
    },
    close: () => {},
  };
  return ex;
}

function makeContainerAudit(dir: string): { audit: Audit; contract: ContractCommand[] } {
  const profile = buildProfile(dir, dir, beta);
  const contract = discoverContract(profile, dir, beta, []);
  const audit: Audit = {
    schema: "agent-readiness/audit@1",
    id: "aud-container-py-k1",
    kind: "audit",
    createdAt: NOW,
    state: "draft",
    repo: { name: "demo", commit: "deadbeef", dirtyTree: false },
    scenarios: [],
    tier: "local-exec",
    rubric: beta.version,
    skill: { version: "0.2.0", scriptsDigest: "0".repeat(64), rubricDigest: "0".repeat(64), release: null },
    seed: { value: "test-seed", pinned: true },
    environment: { hostMode: false, containerRuntime: "docker", image: "python:3.12-slim", registryEnv: [], inheritEnv: false },
    profile,
    assets: [],
    contract,
    instructions: [],
    safety: [],
    evidence: [],
    mutants: [],
    outcomes: null,
    narration: null,
  };
  return { audit, contract };
}

describe("container-mode Python missing third-party module attribution (K1)", () => {
  test("container-mode missing third-party Python module is undetermined (not host limit, not proven Level 0)", async () => {
    const files = {
      "pyproject.toml": "[project]\nname = \"demo\"\nversion = \"0.1.0\"\n\n[project.optional-dependencies]\ntest = [\"pytest\"]\n",
      ".python-version": "3.12\n",
      "demo/__init__.py": "def add(a, b):\n    return a + b\n",
      "tests/test_app.py": "import responses\ndef test_ok():\n    assert True\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: pip install -e '.[test]'",
        "      - run: pytest",
        "",
      ].join("\n"),
    };
    const dir = makeRepo(files);
    const { audit, contract } = makeContainerAudit(dir);
    const testOutput = [
      "=================================== FAILURES ===================================",
      "__________________________________ test_fetch __________________________________",
      "    def test_fetch():",
      ">       import responses",
      "E       ModuleNotFoundError: No module named 'responses'",
      "=========================== short test summary info ============================",
      "FAILED tests/test_app.py::test_fetch - ModuleNotFoundError: No module named 'responses'",
      "========================= 1 failed, 2 passed in 0.05s ==========================",
    ].join("\n");

    const testCmd = byKind(contract, "test")!;
    const diag = diagnose(testOutput, false, "test");
    assert.deepEqual(diag, { cause: "missing_module", detail: "module responses is missing" });
    // In container mode, this is NOT a host environmentLimit.
    assert.equal(environmentLimit({ where: "container", image: "python:3.12-slim", imageSource: "audit", root: dir }, testCmd, diag, [], "x64", { language: "py", output: testOutput }), undefined);

    const ex = fakeContainerExecutor(dir, testOutput);
    const results = await runContract(ex, contract, {
      components: new Set(audit.profile!.components.map((c) => c.id)),
      budget: newBudget(5, 10),
      registryValues: [],
      profile: audit.profile,
      reruns: ["network"],
      ground: (e, r) => groundContext(audit, e, r),
    });
    for (const r of results) evidenceFromPhase(audit, ex, r, []);

    // Must not waste network reruns on an uninstalled third-party module in a container.
    assert.equal(ex.testRuns, 1, "missing third-party module in container should not trigger network reruns");

    const testEv = audit.evidence.find((e) => e.kind === "test")!;
    assert.equal(testEv.attribution?.verdict, "undetermined");
    assert.equal(verdictOf(testEv, beta), "undetermined");

    const report = reportFor(audit);
    const comp = report.components.included[0] as (typeof report.components.included)[number] & { status?: string };
    assert.equal(comp.status, "undetermined", `heading: ${report.executive.heading}`);
    assert.equal(comp.level, null, `must not seal proven Level 0; heading: ${report.executive.heading}`);
    assert.doesNotMatch(report.executive.heading, /not bootable|Level 0/i);
  });

  test("container-mode missing third-party module with truncated outputTail still judges undetermined via command + diagnosis", () => {
    const rawEv: Evidence = {
      id: "ev-test",
      at: NOW,
      checkId: "bootstrap.cold_replay",
      condition: "clean.test",
      component: "demo",
      kind: "test",
      strength: "clean_replay",
      where: "container",
      result: "fail",
      command: ".readiness-venv/bin/python -m pytest",
      summary: "test failed: module responses is missing (1 of 3 tests failed)",
      outputTail: "=== short test summary info ===\nFAILED tests/test_app.py::test_fetch\n1 failed, 2 passed in 0.05s",
      diagnosis: { cause: "missing_module", detail: "module responses is missing" },
    };
    const attr = attribute(rawEv, "audit");
    assert.equal(attr?.verdict, "undetermined");
    assert.equal(rerunsOnline(attr), false);
    assert.equal(judge(rawEv, beta).verdict, "undetermined");
    // Even if networkVerdict is invoked, it keeps undetermined instead of sealing repo fault.
    const nv = networkVerdict(attr, false, attr, "module responses is missing");
    assert.equal(nv.verdict, "undetermined");
  });

  test("container-mode repo-local missing Python submodule and ImportError cannot import name remain repo faults (honest Level 0)", async () => {
    const files = {
      "pyproject.toml": "[project]\nname = \"demo\"\nversion = \"0.1.0\"\n\n[project.optional-dependencies]\ntest = [\"pytest\"]\n",
      ".python-version": "3.12\n",
      "demo/__init__.py": "def ok():\n    return 1\n",
      "tests/test_app.py": "import demo.nonexistent\n",
      ".github/workflows/ci.yml": "name: CI\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pip install -e '.[test]'\n      - run: pytest\n",
    };
    const dir = makeRepo(files);

    // 1) Repo-local missing submodule -> repo fault -> proven Level 0
    {
      const { audit, contract } = makeContainerAudit(dir);
      const localMissingOutput = [
        "=================================== FAILURES ===================================",
        "E   ModuleNotFoundError: No module named 'demo.nonexistent'",
        "========================= 1 failed, 1 passed in 0.04s ==========================",
      ].join("\n");
      const ex = fakeContainerExecutor(dir, localMissingOutput);
      const results = await runContract(ex, contract, {
        components: new Set(audit.profile!.components.map((c) => c.id)),
        budget: newBudget(5, 10),
        registryValues: [],
        profile: audit.profile,
        reruns: ["network"],
        ground: (e, r) => groundContext(audit, e, r),
      });
      for (const r of results) evidenceFromPhase(audit, ex, r, []);
      const report = reportFor(audit);
      const comp = report.components.included[0];
      assert.equal(comp.level, 0);
      assert.equal(comp.unproven, false);
    }

    // 2) ImportError: cannot import name -> repo fault -> proven Level 0
    {
      const { audit, contract } = makeContainerAudit(dir);
      const badImportOutput = [
        "=================================== FAILURES ===================================",
        "E   ImportError: cannot import name 'missing_fn' from 'demo'",
        "========================= 1 failed, 1 passed in 0.04s ==========================",
      ].join("\n");
      const ex = fakeContainerExecutor(dir, badImportOutput);
      const results = await runContract(ex, contract, {
        components: new Set(audit.profile!.components.map((c) => c.id)),
        budget: newBudget(5, 10),
        registryValues: [],
        profile: audit.profile,
        reruns: ["network"],
        ground: (e, r) => groundContext(audit, e, r),
      });
      for (const r of results) evidenceFromPhase(audit, ex, r, []);
      const report = reportFor(audit);
      const comp = report.components.included[0];
      assert.equal(comp.level, 0);
      assert.equal(comp.unproven, false);
    }
  });

  test("container-mode non-Python missing module (Node.js) is unaffected", () => {
    const nodeEv: Evidence = {
      id: "ev-node",
      at: NOW,
      checkId: "bootstrap.cold_replay",
      condition: "clean.test",
      component: "web",
      kind: "test",
      strength: "clean_replay",
      where: "container",
      result: "fail",
      command: "npm test",
      summary: "test failed: module left-pad is missing",
      outputTail: "Error: Cannot find module 'left-pad'\n1 failed, 2 passed",
      diagnosis: { cause: "missing_module", detail: "module left-pad is missing" } as Diagnosis,
    };
    const attr = attribute({ ...nodeEv, context: { toolchain: { ok: true, what: "node" }, pinned: true, tier: "ci", confidence: "declared", counts: { passed: 2, failed: 1, total: 3 } } }, "audit");
    assert.equal(attr?.verdict, "repo");
  });
});

describe("container-mode Python install path completeness", () => {
  test("testExtras parses arrays containing bracketed extras before pytest, and selects test/tests/testing extras without pytest", () => {
    const dir = makeRepo({
      "pyproject.toml": [
        "[project]",
        "name = \"demo\"",
        "version = \"0.1.0\"",
        "",
        "[project.optional-dependencies]",
        "dev = [",
        "  \"uvicorn[standard]>=0.30\",",
        "  \"pytest>=8.0\",",
        "  \"httpx[http2]>=0.27\",",
        "]",
        "testing = [",
        "  \"responses>=0.25\",",
        "]",
        "docs = [\"sphinx\"]",
        "",
      ].join("\n"),
      "demo/__init__.py": "",
    });
    assert.deepEqual(testExtras(dir), ["dev", "testing"]);
  });

  test("pip install supports setup.py and setup.cfg repos with extras_require and tests_require", () => {
    const setupPy = planOf({
      "setup.py": [
        "from setuptools import setup",
        "setup(",
        "    name='legacy_pkg',",
        "    install_requires=['click'],",
        "    extras_require={",
        "        'test': ['pytest>=7', 'responses'],",
        "        'docs': ['sphinx'],",
        "    },",
        "    tests_require=['freezegun'],",
        ")",
        "",
      ].join("\n"),
      "legacy_pkg/__init__.py": "",
      "tests/test_a.py": "def test_a(): assert True\n",
    });
    const pyInstall = byKind(setupPy.contract, "install")!.command;
    assert.match(pyInstall, /-e '\.\[test\]'/);
    assert.match(pyInstall, /\bfreezegun\b/);

    const setupCfg = planOf({
      "setup.cfg": [
        "[metadata]",
        "name = cfg_pkg",
        "[options]",
        "packages = find:",
        "[options.extras_require]",
        "test =",
        "    pytest",
        "    pyyaml",
        "docs =",
        "    sphinx",
        "",
      ].join("\n"),
      "setup.py": "from setuptools import setup; setup()\n",
      "cfg_pkg/__init__.py": "",
      "tests/test_a.py": "def test_a(): assert True\n",
    });
    assert.match(byKind(setupCfg.contract, "install")!.command, /-e '\.\[test\]'/);
  });

  test("pip install auto-includes standard test/dev requirement files and PEP 735 dev/test dependency groups", () => {
    const reqs = planOf({
      "requirements.txt": "click==8.1.7\n",
      "requirements-test.txt": "pytest==8.3.0\nresponses==0.25.0\n",
      "requirements/dev.txt": "freezegun==1.5.0\n",
      "app.py": "x = 1\n",
      "tests/test_app.py": "def test_x(): assert True\n",
    });
    const reqInstall = byKind(reqs.contract, "install")!.command;
    assert.match(reqInstall, /-r requirements\.txt/);
    assert.match(reqInstall, /-r requirements-test\.txt/);
    assert.match(reqInstall, /-r requirements\/dev\.txt/);
    assert.match(byKind(reqs.contract, "test")!.command, /-m pytest/);

    const pep735 = planOf({
      "pyproject.toml": [
        "[project]",
        "name = \"pep735_demo\"",
        "version = \"0.1.0\"",
        "",
        "[dependency-groups]",
        "dev = [\"pytest>=8\", \"responses>=0.25\"]",
        "docs = [\"sphinx\"]",
        "",
      ].join("\n"),
      "pep735_demo/__init__.py": "",
      "tests/test_demo.py": "def test_ok(): assert True\n",
    });
    // testGroups keeps excluding dev for uv, while pip.install explicitly installs --group dev.
    assert.deepEqual(testGroups(pep735.dir, ["."]), []);
    assert.match(byKind(pep735.contract, "install")!.command, /--group dev\b/);
    assert.doesNotMatch(byKind(pep735.contract, "install")!.command, /--group docs\b/);
  });

  test("pip install extracts CI direct packages, compact flags, and Makefile install steps while ignoring lint/docs jobs", () => {
    const directCi = planOf({
      "pyproject.toml": "[project]\nname = \"ci_demo\"\nversion = \"0.1.0\"\n",
      "ci_demo/__init__.py": "",
      "tests/test_a.py": "import responses\ndef test_a(): assert True\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  lint:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: pip install ruff mypy",
        "      - run: ruff check .",
        "  docs:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: pip install sphinx",
        "      - run: sphinx-build docs _build",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: python -m pip install --upgrade pip",
        "      - run: pip install -e .",
        "      - run: pip install pytest responses \"httpx>=0.27\"",
        "      - run: pytest",
        "",
      ].join("\n"),
    });
    const cmd = byKind(directCi.contract, "install")!.command;
    assert.match(cmd, /-e \./);
    assert.match(cmd, /\bpytest\b/);
    assert.match(cmd, /\bresponses\b/);
    assert.match(cmd, /'httpx>=0\.27'/);
    assert.doesNotMatch(cmd, /\bruff\b|\bmypy\b|\bsphinx\b/);
    assert.doesNotMatch(cmd, /\bpip\s+responses\b/);

    const makeCi = planOf({
      "pyproject.toml": "[project]\nname = \"make_demo\"\nversion = \"0.1.0\"\n\n[project.optional-dependencies]\ntest = [\"pytest\"]\n",
      "make_demo/__init__.py": "",
      "tests/test_a.py": "def test_a(): assert True\n",
      "Makefile": "install:\n\tpip install -e.[test] responses\ntest:\n\tpytest\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: make install",
        "      - run: make test",
        "",
      ].join("\n"),
    });
    const makeInstall = byKind(makeCi.contract, "install")!.command;
    assert.match(makeInstall, /-e '\.\[test\]'/);
    assert.match(makeInstall, /\bresponses\b/);
  });

  test("uv sync preserves non-runner --with packages alongside --extra, and handles Hatch/PDM deps in pip repos", () => {
    const uvWith = planOf({
      "pyproject.toml": [
        "[project]",
        "name = \"uv_demo\"",
        "version = \"0.1.0\"",
        "",
        "[project.optional-dependencies]",
        "test = [\"pytest\"]",
        "",
      ].join("\n"),
      "uv.lock": "version = 1\n",
      "uv_demo/__init__.py": "",
      "tests/test_a.py": "def test_a(): assert True\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: uv run --extra test --with responses,freezegun pytest",
        "",
      ].join("\n"),
    });
    const uvInstall = byKind(uvWith.contract, "install")!.command;
    assert.match(uvInstall, /--extra test/);
    assert.match(uvInstall, /uv pip install --python \.venv\/bin\/python 'freezegun' 'responses'/);

    const hatch = planOf({
      "pyproject.toml": [
        "[project]",
        "name = \"hatch_demo\"",
        "version = \"0.1.0\"",
        "",
        "[tool.hatch.envs.test]",
        "dependencies = [\"pytest>=8\", \"respx>=0.21\"]",
        "",
      ].join("\n"),
      "hatch_demo/__init__.py": "",
      "tests/test_a.py": "def test_a(): assert True\n",
    });
    const hatchInstall = byKind(hatch.contract, "install")!.command;
    assert.match(hatchInstall, /'pytest>=8'/);
    assert.match(hatchInstall, /'respx>=0\.21'/);
  });

  test("Poetry install supports PEP 735 dependency-groups, test extras, and coverage run in CI", () => {
    const poetry = planOf({
      "pyproject.toml": [
        "[project]",
        "name = \"poetry_demo\"",
        "version = \"0.1.0\"",
        "",
        "[project.optional-dependencies]",
        "test = [\"responses\"]",
        "",
        "[dependency-groups]",
        "test = [\"pytest>=8\"]",
        "",
        "[tool.poetry]",
        "requires-poetry = \">=2.0\"",
        "",
      ].join("\n"),
      "poetry.lock": "# This file is automatically @generated by Poetry 2.1.0 and should not be changed by hand.\npackage = []\n",
      "poetry_demo/__init__.py": "",
      "tests/test_a.py": "def test_a(): assert True\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: poetry install --with test",
        "      - run: poetry run coverage run -m pytest tests/",
        "",
      ].join("\n"),
    });
    const poetryInstall = byKind(poetry.contract, "install")!.command;
    assert.match(poetryInstall, /--with test/);
    assert.match(poetryInstall, /--extras test/);
    assert.equal(byKind(poetry.contract, "test")!.command, ".venv/bin/python -m pytest tests/");
  });

  test("withVenvPath puts the container virtualenv bin directory on PATH and sets VIRTUAL_ENV", () => {
    assert.equal(
      withVenvPath(".readiness-venv/bin/python -m pytest -q"),
      'export PATH="$PWD/.readiness-venv/bin:$PATH" VIRTUAL_ENV="$PWD/.readiness-venv"; .readiness-venv/bin/python -m pytest -q',
    );
    assert.equal(
      withVenvPath("FOO=bar ../.venv/bin/python -m pytest"),
      'export PATH="$PWD/../.venv/bin:$PATH" VIRTUAL_ENV="$PWD/../.venv"; FOO=bar ../.venv/bin/python -m pytest',
    );
    assert.equal(withVenvPath("npm test"), "npm test");
  });
});

describe("Docker container-mode synthetic Python K1 fixtures", () => {
  const docker = { skip: detectRuntime("auto") ? false : "no container runtime: this needs docker", timeout: 10 * 60 * 1000 };

  test("container install includes CI test packages so hermetic Python tests pass at Level >= 1", docker, () => {
    const dir = makeRepo(
      {
        "pyproject.toml": [
          "[build-system]",
          "requires = [\"setuptools\"]",
          "build-backend = \"setuptools.build_meta\"",
          "",
          "[project]",
          "name = \"syn_py_ci\"",
          "version = \"0.1.0\"",
          "",
        ].join("\n"),
        ".python-version": "3.12\n",
        "syn_py_ci/__init__.py": "def double(n: int) -> int:\n    return n * 2\n",
        "tests/test_core.py": [
          "import six",
          "from syn_py_ci import double",
          "",
          "def test_double():",
          "    assert six.PY3",
          "    assert double(3) == 6",
          "    assert double(0) == 0",
          "",
        ].join("\n"),
        ".github/workflows/ci.yml": [
          "name: CI",
          "on: [push]",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: pip install -e .",
          "      - run: pip install pytest six",
          "      - run: pytest",
          "",
        ].join("\n"),
      },
      { git: true },
    );

    const r = readiness(dir, ["audit", "--tier", "local-exec"], { SA_READINESS_EVAL_SEED: "fixture-seed", SA_READINESS_NOW: NOW });
    assert.equal(r.code, 0, r.out.slice(-3000));
    const files = auditFiles(dir);
    assert.equal(factConflicts(files).length, 0);
    const comp = files.report!.components.included[0];
    assert.ok(comp.level >= 1 && !comp.unproven, `expected Level >= 1 proven, got: ${files.report!.executive.heading}`);
  });

  test("unrecoverable missing third-party Python module in Docker container mode is undetermined, never proven Level 0", docker, () => {
    const dir = makeRepo(
      {
        "pyproject.toml": [
          "[build-system]",
          "requires = [\"setuptools\"]",
          "build-backend = \"setuptools.build_meta\"",
          "",
          "[project]",
          "name = \"syn_py_gap\"",
          "version = \"0.1.0\"",
          "",
          "[project.optional-dependencies]",
          "test = [\"pytest\"]",
          "",
        ].join("\n"),
        ".python-version": "3.12\n",
        "syn_py_gap/__init__.py": "def inc(n: int) -> int:\n    return n + 1\n",
        "tests/test_gap.py": [
          "from syn_py_gap import inc",
          "",
          "def test_ok():",
          "    assert inc(1) == 2",
          "",
          "def test_missing_third_party():",
          "    import nonexistent_third_party_pkg_xyz",
          "    assert nonexistent_third_party_pkg_xyz is not None",
          "",
        ].join("\n"),
        ".github/workflows/ci.yml": [
          "name: CI",
          "on: [push]",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: pip install -e '.[test]'",
          "      - run: pytest",
          "",
        ].join("\n"),
      },
      { git: true },
    );

    const r = readiness(dir, ["audit", "--tier", "local-exec"], { SA_READINESS_EVAL_SEED: "fixture-seed", SA_READINESS_NOW: NOW });
    assert.equal(r.code, 0, r.out.slice(-3000));
    const files = auditFiles(dir);
    assert.equal(factConflicts(files).length, 0);
    const comp = files.report!.components.included[0];
    assert.equal(comp.status, "undetermined", `heading: ${files.report!.executive.heading}`);
    assert.equal(comp.level, null, `must not seal proven Level 0; heading: ${files.report!.executive.heading}`);
    assert.doesNotMatch(files.report!.executive.heading, /not bootable|Level 0/i);
    const audit = JSON.parse(readFileSync(join(dir, files.report!.audit.storedAt, "audit.json"), "utf8"));
    const testRows = (audit.evidence as Evidence[]).filter((e) => e.kind === "test");
    assert.equal(testRows.length, 1, "missing third-party module in container should not trigger network reruns");
    assert.equal(testRows[0].attribution?.verdict, "undetermined");
  });
});
