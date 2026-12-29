import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { detectRuntime } from "../skill/agent-readiness/scripts/lib/container.ts";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import {
  isUnsupportedGroupOption,
  normalizeGroupName,
  parseDependencyGroups,
  resolveDependencyGroups,
  rewriteUnsupportedGroupInstall,
} from "../skill/agent-readiness/scripts/lib/languages/python.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { evidenceFromPhase, groundContext, newBudget, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import type { Audit, ContractCommand, Evidence } from "../skill/agent-readiness/scripts/lib/types.ts";
import { auditFiles, factConflicts } from "../support/holdout/observe.ts";
import { readiness } from "../support/tools/fixture.ts";
import { reportFor } from "./helpers.ts";

const beta = loadRubric("2026-12-beta");
const NOW = "2026-12-01T12:00:00Z";

function makeRepo(files: Record<string, string>, opts: { git?: boolean } = {}): string {
  const dir = join(mkdtempSync(join(tmpdir(), "readiness-py-pep735-")), "repo");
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

function makeContainerAudit(dir: string): { audit: Audit; contract: ContractCommand[] } {
  const profile = buildProfile(dir, dir, beta);
  const contract = discoverContract(profile, dir, beta, []);
  const audit: Audit = {
    schema: "agent-readiness/audit@1",
    id: "aud-container-py-pep735",
    kind: "audit",
    createdAt: NOW,
    state: "draft",
    repo: { name: "demo", commit: "deadbeef", dirtyTree: false },
    scenarios: [],
    tier: "local-exec",
    rubric: beta.version,
    skill: { version: "0.2.1", scriptsDigest: "0".repeat(64), rubricDigest: "0".repeat(64), release: null },
    seed: { value: "test-seed", pinned: true },
    environment: { hostMode: false, containerRuntime: "docker", image: "python:3.10-slim", registryEnv: [], inheritEnv: false },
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

describe("PEP 735 [dependency-groups] parsing and resolution", () => {
  test("parses multi-line arrays, comments, extras, version specifiers, markers, URLs, and quoted keys", () => {
    const toml = [
      "[project]",
      'name = "demo"',
      'version = "0.1.0"',
      "",
      "[dependency-groups] # PEP 735",
      '"Test.Unit" = [',
      "  # Core runner",
      '  "pytest >= 8.0, < 9.0", # inline comment',
      '  "uvicorn[standard]>=0.30",',
      '  \'tomli>=2.0; python_version < "3.11"\',',
      '  "helper @ git+https://example.invalid/org/helper.git#subdirectory=pkg",',
      '  """',
      '  httpx[http2]>=0.27; \\',
      '    sys_platform != "win32"',
      '  """,',
      "]",
      "docs = ['sphinx>=7']",
      "",
      "[tool.pytest.ini_options]",
      'testpaths = ["tests"]',
      "",
    ].join("\n");

    const parsed = parseDependencyGroups(toml);
    assert.deepEqual([...parsed.keys()], ["test-unit", "docs"]);
    assert.equal(parsed.get("test-unit")?.name, "Test.Unit");

    const resolved = resolveDependencyGroups(toml, ["test_unit"]);
    assert.equal(resolved.unresolved, false);
    assert.deepEqual(resolved.missing, []);
    assert.deepEqual(resolved.packages, [
      "pytest >= 8.0, < 9.0",
      "uvicorn[standard]>=0.30",
      'tomli>=2.0; python_version < "3.11"',
      "helper @ git+https://example.invalid/org/helper.git#subdirectory=pkg",
      'httpx[http2]>=0.27; sys_platform != "win32"',
    ]);
  });

  test("expands nested { include-group = ... } references with normalization and deduplication", () => {
    const toml = [
      "[dependency-groups]",
      'base_deps = ["six>=1.16", "packaging>=24"]',
      "lint = [",
      '  { include-group = "Base.Deps" },',
      '  "ruff>=0.8",',
      "]",
      "test = [",
      "  {",
      '    "include-group" = \'base-deps\',',
      "  },",
      '  "pytest>=8",',
      '  "six>=1.16",',
      "]",
      'dev = [{ include-group = "test" }, { include-group = "lint" }, "ipython"]',
      "",
    ].join("\n");

    assert.equal(normalizeGroupName("Base.Deps"), "base-deps");
    const resolved = resolveDependencyGroups(toml, ["dev"]);
    assert.equal(resolved.unresolved, false);
    assert.deepEqual(resolved.missing, []);
    assert.deepEqual(resolved.packages, ["six>=1.16", "packaging>=24", "pytest>=8", "ruff>=0.8", "ipython"]);
  });

  test("handles direct and mutual include-group cycles safely without infinite recursion", () => {
    const toml = [
      "[dependency-groups]",
      'self_loop = [{ include-group = "self-loop" }, "pytest>=8"]',
      'a = [{ include-group = "b" }, "six>=1.16"]',
      'b = [{ include-group = "a" }, "iniconfig>=2.0"]',
      "",
    ].join("\n");

    const selfRes = resolveDependencyGroups(toml, ["self_loop"]);
    assert.equal(selfRes.unresolved, false);
    assert.deepEqual(selfRes.packages, ["pytest>=8"]);

    const mutualRes = resolveDependencyGroups(toml, ["a"]);
    assert.equal(mutualRes.unresolved, false);
    assert.deepEqual(mutualRes.packages, ["iniconfig>=2.0", "six>=1.16"]);
  });

  test("flags missing groups, malformed inline tables, and refuses CLI flag injection strings", () => {
    const toml = [
      "[dependency-groups]",
      'empty = []',
      'broken = [{ include-group = "does-not-exist" }, "pytest>=8"]',
      'weird = [{ unknown-key = "x" }, "six"]',
      'unsafe = ["-r secret.txt", "--index-url https://evil.invalid", "pytest>=8"]',
      "",
    ].join("\n");

    const emptyRes = resolveDependencyGroups(toml, ["empty"]);
    assert.deepEqual(emptyRes, { packages: [], missing: [], unresolved: false });

    const brokenRes = resolveDependencyGroups(toml, ["broken"]);
    assert.equal(brokenRes.unresolved, true);
    assert.deepEqual(brokenRes.missing, ["does-not-exist"]);
    assert.deepEqual(brokenRes.packages, ["pytest>=8"]);

    const weirdRes = resolveDependencyGroups(toml, ["weird"]);
    assert.equal(weirdRes.unresolved, true);
    assert.deepEqual(weirdRes.packages, ["six"]);

    const unsafeRes = resolveDependencyGroups(toml, ["unsafe"]);
    assert.equal(unsafeRes.unresolved, true);
    assert.deepEqual(unsafeRes.packages, ["pytest>=8"]);
  });
});

describe("proactive pip --group capability probing and CI flag extraction", () => {
  test("pip.install probes --group support and embeds resolved PEP 735 packages (including nested includes)", () => {
    const { contract } = planOf({
      "pyproject.toml": [
        "[project]",
        'name = "pep735_app"',
        'version = "0.1.0"',
        "",
        "[dependency-groups]",
        'base = ["six>=1.16"]',
        'test = [{ include-group = "base" }, "pytest>=8.0", \'tomli>=2.0; python_version < "3.11"\']',
        'docs = ["sphinx"]',
        "",
      ].join("\n"),
      "pep735_app/__init__.py": "",
      "tests/test_app.py": "def test_ok(): assert True\n",
    });

    const install = byKind(contract, "install")!.command;
    assert.match(install, /case "\$\(\.readiness-venv\/bin\/pip install --help 2>\/dev\/null\)"/);
    assert.match(install, /--group test\b/);
    assert.doesNotMatch(install, /--group docs\b/);
    assert.match(install, /'six>=1\.16'/);
    assert.match(install, /'pytest>=8\.0'/);
    assert.match(install, /tomli>=2\.0; python_version < "3\.11"/);
  });

  test("extracts CI --group, --group=, --group path:name, --only-group, --all-groups, and editable installs", () => {
    const multi = planOf({
      "pyproject.toml": [
        "[project]",
        'name = "ci_groups"',
        'version = "0.1.0"',
        "",
        "[project.optional-dependencies]",
        'async = ["anyio"]',
        "",
        "[dependency-groups]",
        'unit = ["pytest>=8"]',
        'helpers = ["six>=1.16"]',
        'extra_tools = ["iniconfig>=2"]',
        'docs = ["sphinx"]',
        "",
      ].join("\n"),
      "ci_groups/__init__.py": "",
      "tests/test_a.py": "def test_a(): assert True\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: pip install -e '.[async]' --group unit --group=helpers --group pyproject.toml:extra-tools",
        "      - run: pytest",
        "",
      ].join("\n"),
    });

    const multiCmd = byKind(multi.contract, "install")!.command;
    assert.match(multiCmd, /-e '\.\[async\]'/);
    assert.match(multiCmd, /--group extra_tools\b/);
    assert.match(multiCmd, /--group helpers\b/);
    assert.match(multiCmd, /--group unit\b/);
    assert.doesNotMatch(multiCmd, /--group docs\b/);
    assert.match(multiCmd, /'iniconfig>=2'/);
    assert.match(multiCmd, /'six>=1\.16'/);
    assert.match(multiCmd, /'pytest>=8'/);

    const onlyAndAll = planOf({
      "pyproject.toml": [
        "[dependency-groups]",
        'test = ["pytest>=8"]',
        'extra = ["six>=1.16"]',
        'docs = ["sphinx"]',
        "",
      ].join("\n"),
      "tests/test_a.py": "def test_a(): assert True\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: uv pip install --all-groups",
        "      - run: pytest",
        "",
      ].join("\n"),
    });

    const onlyAllCmd = byKind(onlyAndAll.contract, "install")!.command;
    assert.doesNotMatch(onlyAllCmd, /-e \./, "non-installable [dependency-groups]-only pyproject.toml should not pass -e .");
    assert.match(onlyAllCmd, /--group extra\b/);
    assert.match(onlyAllCmd, /--group test\b/);
    assert.doesNotMatch(onlyAllCmd, /--group docs\b/);
  });

  test("uses pip upgrade fallback when a PEP 735 include-group is unresolved", () => {
    const { contract } = planOf({
      "pyproject.toml": [
        "[project]",
        'name = "unres"',
        'version = "0.1.0"',
        "",
        "[dependency-groups]",
        'test = [{ include-group = "missing-group" }]',
        "",
      ].join("\n"),
      "unres/__init__.py": "",
      "tests/test_a.py": "def test_a(): assert True\n",
    });

    const install = byKind(contract, "install")!.command;
    assert.match(install, /--upgrade 'pip>=25\.1' && \.readiness-venv\/bin\/pip install .*--group test/);
  });

  test("proactive case probe branches accurately under bash -o pipefail for pip < 25.1 vs pip >= 25.1", () => {
    const { dir, contract } = planOf({
      "pyproject.toml": [
        "[project]",
        'name = "probe_demo"',
        'version = "0.1.0"',
        "",
        "[dependency-groups]",
        'base = ["six>=1.16"]',
        'test = [{ include-group = "base" }, "pytest>=8.0", \'tomli>=2.0; python_version < "3.11"\']',
        "",
      ].join("\n"),
      "probe_demo/__init__.py": "",
      "tests/test_a.py": "def test_a(): assert True\n",
    });

    const fullCmd = byKind(contract, "install")!.command;
    const caseOnly = fullCmd.slice(fullCmd.indexOf("case "));
    const venvBin = join(dir, ".readiness-venv", "bin");
    mkdirSync(venvBin, { recursive: true });
    const logFile = join(dir, "pip-argv.txt");

    // 1) Simulate pip 24.0 (no --group in --help; rejects --group if ever passed).
    writeFileSync(
      join(venvBin, "pip"),
      [
        "#!/usr/bin/env bash",
        'if [ "$1" = "install" ] && [ "$2" = "--help" ]; then',
        '  echo "Usage: pip install [options] <requirement specifier>"',
        '  echo "  -e, --editable <path/url>"',
        '  exit 0',
        "fi",
        'for a in "$@"; do',
        '  if [ "$a" = "--group" ]; then echo "no such option: --group" >&2; exit 2; fi',
        "done",
        `printf '%s\\n' "$@" > ${JSON.stringify(logFile)}`,
        "",
      ].join("\n"),
    );
    chmodSync(join(venvBin, "pip"), 0o755);

    execFileSync("bash", ["-o", "pipefail", "-c", caseOnly], { cwd: dir });
    const oldPipArgs = readFileSync(logFile, "utf8").trim().split("\n");
    assert.ok(!oldPipArgs.includes("--group"));
    assert.ok(oldPipArgs.includes("six>=1.16"), `got: ${oldPipArgs.join(", ")}`);
    assert.ok(oldPipArgs.includes("pytest>=8.0"), `got: ${oldPipArgs.join(", ")}`);
    assert.ok(oldPipArgs.includes('tomli>=2.0; python_version < "3.11"'), `got: ${oldPipArgs.join(", ")}`);

    // 2) Simulate pip 25.1 (--group listed in --help).
    writeFileSync(
      join(venvBin, "pip"),
      [
        "#!/usr/bin/env bash",
        'if [ "$1" = "install" ] && [ "$2" = "--help" ]; then',
        '  echo "Usage: pip install [options] <requirement specifier>"',
        '  echo "  --group [path:]group  Install a named dependency-group"',
        '  exit 0',
        "fi",
        `printf '%s\\n' "$@" > ${JSON.stringify(logFile)}`,
        "",
      ].join("\n"),
    );
    chmodSync(join(venvBin, "pip"), 0o755);

    execFileSync("bash", ["-o", "pipefail", "-c", caseOnly], { cwd: dir });
    const newPipArgs = readFileSync(logFile, "utf8").trim().split("\n");
    assert.ok(newPipArgs.includes("--group"));
    assert.ok(newPipArgs.includes("test"));
    assert.ok(!newPipArgs.includes("six>=1.16"));
  });
});

describe("reactive unsupported --group detection and install rewriting", () => {
  test("isUnsupportedGroupOption matches pip, click/poetry, argparse, and uv/clap errors without false positives", () => {
    for (const sample of [
      "Usage:\n  .venv/bin/pip install [options]\n\nno such option: --group\n",
      "no such option: --only-group",
      "no such option: --all-groups",
      "Error: No such option: --group",
      "error: unrecognized arguments: --group=dev",
      "error: unexpected argument '--group' found",
      'The "--all-groups" option does not exist.',
      "unknown flag: --group",
    ]) {
      assert.equal(isUnsupportedGroupOption(sample), true, sample);
    }
    for (const other of [
      "ERROR: Dependency group 'missing' not found in pyproject.toml",
      "ERROR: Could not find a version that satisfies the requirement nonexistent",
      "ModuleNotFoundError: No module named 'responses'",
    ]) {
      assert.equal(isUnsupportedGroupOption(other), false, other);
    }
  });

  test("rewriteUnsupportedGroupInstall rewrites pip, python -m pip, uv pip, uv sync, and poetry commands", () => {
    const dir = makeRepo({
      "pyproject.toml": [
        "[project]",
        'name = "demo"',
        'version = "0.1.0"',
        "",
        "[dependency-groups]",
        'base = ["six>=1.16"]',
        'test = [{ include-group = "base" }, "pytest>=8.0"]',
        'typing = ["mypy>=1.10"]',
        "",
      ].join("\n"),
      "sub/pyproject.toml": [
        "[dependency-groups]",
        'subtest = ["iniconfig>=2.0"]',
        "",
      ].join("\n"),
    });

    // Chained venv pip install with multiple --group flags and editable install
    const r1 = rewriteUnsupportedGroupInstall("python3 -m venv .venv && .venv/bin/pip install -e '.[extra]' --group test --group=typing", dir)!;
    assert.equal(r1.unresolved, false);
    assert.equal(r1.command, "python3 -m venv .venv && .venv/bin/pip install -e '.[extra]' 'six>=1.16' 'pytest>=8.0' 'mypy>=1.10'");
    assert.equal(
      r1.upgradeCommand,
      "python3 -m venv .venv && .venv/bin/pip install -q --disable-pip-version-check --upgrade 'pip>=25.1' && .venv/bin/pip install -e '.[extra]' --group test --group=typing",
    );

    // System pip with path:group and leading env var (no venv upgradeCommand)
    const r2 = rewriteUnsupportedGroupInstall("PIP_NO_CACHE_DIR=1 pip install --group sub/pyproject.toml:subtest", dir)!;
    assert.equal(r2.unresolved, false);
    assert.equal(r2.command, "PIP_NO_CACHE_DIR=1 pip install 'iniconfig>=2.0'");
    assert.equal(r2.upgradeCommand, undefined);

    // Path traversal is refused
    const rTraversal = rewriteUnsupportedGroupInstall("pip install --group ../outside/pyproject.toml:test", dir)!;
    assert.equal(rTraversal.unresolved, true);

    // uv pip --only-group and --all-groups
    const r3 = rewriteUnsupportedGroupInstall("uv pip install --python .venv/bin/python --only-group test", dir)!;
    assert.equal(r3.command, "uv pip install --python .venv/bin/python 'six>=1.16' 'pytest>=8.0'");

    const r4 = rewriteUnsupportedGroupInstall("uv sync --frozen --group test", dir)!;
    assert.equal(r4.command, "uv sync --frozen && uv pip install --python .venv/bin/python 'six>=1.16' 'pytest>=8.0'");

    const r5 = rewriteUnsupportedGroupInstall("poetry install --all-groups --no-interaction", dir)!;
    assert.equal(r5.command, "poetry install --no-interaction && .venv/bin/pip install -q --disable-pip-version-check 'six>=1.16' 'pytest>=8.0' 'mypy>=1.10'");

    // Chained `cd sub && pip install -e . --group subtest` resolves sub/pyproject.toml
    const r6 = rewriteUnsupportedGroupInstall("cd sub && pip install -e . --group subtest", dir)!;
    assert.equal(r6.unresolved, false);
    assert.equal(r6.command, "cd sub && pip install -e . 'iniconfig>=2.0'");
  });

  test("runContract reactively falls back when an install command fails with no such option: --group", async () => {
    const dir = makeRepo({
      "pyproject.toml": [
        "[project]",
        'name = "demo"',
        'version = "0.1.0"',
        "",
        "[dependency-groups]",
        'base = ["six>=1.16"]',
        'test = [{ include-group = "base" }, "pytest>=8.0"]',
        "",
      ].join("\n"),
      ".python-version": "3.10\n",
      ".cursor/environment.json": JSON.stringify({
        install: "python3 -m venv .readiness-venv && .readiness-venv/bin/pip install -e . --group test",
      }),
      "demo/__init__.py": "def add(a, b):\n    return a + b\n",
      "tests/test_app.py": "def test_ok():\n    assert True\n",
    });

    const { audit, contract } = makeContainerAudit(dir);
    const seen: string[] = [];
    let networkOff = false;
    const ex: Executor = {
      where: "container",
      strength: "clean_replay",
      image: "python:3.10-slim",
      imageSource: "audit",
      root: dir,
      exec: async (command) => {
        seen.push(command);
        if (command.includes("--version")) return { exitCode: 0, output: "Python 3.10.15\n", timedOut: false, durationMs: 5 };
        if (command.includes("--group")) {
          return { exitCode: 2, output: "Usage:\n  .readiness-venv/bin/pip install [options]\n\nno such option: --group\n", timedOut: false, durationMs: 10 };
        }
        if (command.includes("pip install")) {
          assert.match(command, /'six>=1\.16'/);
          assert.match(command, /'pytest>=8\.0'/);
          return { exitCode: 0, output: "Successfully installed demo six pytest\n", timedOut: false, durationMs: 20 };
        }
        return { exitCode: 0, output: "1 passed in 0.02s\n", timedOut: false, durationMs: 15 };
      },
      offline: () => ((networkOff = true), true),
      online: () => ((networkOff = false), true),
      get networkOff() {
        return networkOff;
      },
      close: () => {},
    };

    const results = await runContract(ex, contract, {
      components: new Set(audit.profile!.components.map((c) => c.id)),
      budget: newBudget(5, 10),
      registryValues: [],
      profile: audit.profile,
      reruns: ["network"],
      ground: (e, r) => groundContext(audit, e, r),
    });
    for (const r of results) evidenceFromPhase(audit, ex, r, []);

    const installResult = results.find((r) => r.cmd.id === "cmd-repo-install")!;
    assert.equal(installResult.status, "pass");
    assert.match(installResult.note, /fell back to resolved \[dependency-groups\] packages/);
    assert.ok(seen.some((c) => c.includes("--group")), "first attempt ran the declared --group command");
    assert.ok(seen.some((c) => c.includes("'six>=1.16'") && !c.includes("--group")), "retry ran the resolved fallback");

    const testEv = audit.evidence.find((e) => e.kind === "test")!;
    assert.equal(testEv.result, "pass");

    const report = reportFor(audit);
    const comp = report.components.included[0];
    assert.ok(comp.level !== null && comp.level >= 1 && !comp.unproven, `expected Level >= 1 proven, got: ${report.executive.heading}`);
  });

  test("runContract upgrades venv pip and retries when an unresolved group is rejected, and does not retry unrelated failures", async () => {
    // 1) Unresolved group -> upgradeCommand
    {
      const dir = makeRepo({
        "pyproject.toml": "[project]\nname = \"demo\"\nversion = \"0.1.0\"\n\n[dependency-groups]\ntest = [{ include-group = \"missing\" }]\n",
        ".python-version": "3.10\n",
        ".cursor/environment.json": JSON.stringify({
          install: "python3 -m venv .readiness-venv && .readiness-venv/bin/pip install -e . --group test",
        }),
        "demo/__init__.py": "",
        "tests/test_app.py": "def test_ok(): assert True\n",
      });
      const { audit, contract } = makeContainerAudit(dir);
      const seen: string[] = [];
      let networkOff = false;
      const ex: Executor = {
        where: "container",
        strength: "clean_replay",
        image: "python:3.10-slim",
        imageSource: "audit",
        root: dir,
        exec: async (command) => {
          seen.push(command);
          if (command.includes("--version")) return { exitCode: 0, output: "Python 3.10.15\n", timedOut: false, durationMs: 5 };
          if (command.includes("--upgrade 'pip>=25.1'")) return { exitCode: 0, output: "ok\n", timedOut: false, durationMs: 15 };
          if (command.includes("--group")) return { exitCode: 2, output: "no such option: --group\n", timedOut: false, durationMs: 10 };
          return { exitCode: 0, output: "1 passed in 0.01s\n", timedOut: false, durationMs: 10 };
        },
        offline: () => ((networkOff = true), true),
        online: () => ((networkOff = false), true),
        get networkOff() {
          return networkOff;
        },
        close: () => {},
      };
      const results = await runContract(ex, contract, {
        components: new Set(audit.profile!.components.map((c) => c.id)),
        budget: newBudget(5, 10),
        registryValues: [],
        profile: audit.profile,
      });
      const installResult = results.find((r) => r.cmd.id === "cmd-repo-install")!;
      assert.equal(installResult.status, "pass");
      assert.match(installResult.note, /upgraded pip in the virtualenv/);
      assert.ok(seen.some((c) => c.includes("--upgrade 'pip>=25.1'")));
    }

    // 2) Unrelated pip failure -> no spurious retry
    {
      const dir = makeRepo({
        "pyproject.toml": "[project]\nname = \"demo\"\nversion = \"0.1.0\"\n\n[dependency-groups]\ntest = [\"pytest>=8\"]\n",
        ".python-version": "3.10\n",
        ".cursor/environment.json": JSON.stringify({
          install: "python3 -m venv .readiness-venv && .readiness-venv/bin/pip install -e . --group test",
        }),
        "demo/__init__.py": "",
        "tests/test_app.py": "def test_ok(): assert True\n",
      });
      const { audit, contract } = makeContainerAudit(dir);
      let installCalls = 0;
      let networkOff = false;
      const ex: Executor = {
        where: "container",
        strength: "clean_replay",
        image: "python:3.10-slim",
        imageSource: "audit",
        root: dir,
        exec: async (command) => {
          if (command.includes("--version")) return { exitCode: 0, output: "Python 3.10.15\n", timedOut: false, durationMs: 5 };
          if (command.includes("pip install")) {
            installCalls++;
            return { exitCode: 1, output: "ERROR: No matching distribution found for nonexistent-pkg-999\n", timedOut: false, durationMs: 10 };
          }
          return { exitCode: 0, output: "", timedOut: false, durationMs: 10 };
        },
        offline: () => ((networkOff = true), true),
        online: () => ((networkOff = false), true),
        get networkOff() {
          return networkOff;
        },
        close: () => {},
      };
      const results = await runContract(ex, contract, {
        components: new Set(audit.profile!.components.map((c) => c.id)),
        budget: newBudget(5, 10),
        registryValues: [],
        profile: audit.profile,
      });
      assert.equal(installCalls, 1);
      assert.equal(results.find((r) => r.cmd.id === "cmd-repo-install")!.status, "fail");
    }
  });
});

describe("Docker container-mode synthetic PEP 735 [dependency-groups] fixtures (pip < 25.1)", () => {
  const docker = { skip: detectRuntime("auto") ? false : "no container runtime: this needs docker", timeout: 10 * 60 * 1000 };

  test("synthesized pip install falls back cleanly on python:3.10-slim (pip < 25.1) for nested [dependency-groups] and passes at Level >= 1", docker, () => {
    const dir = makeRepo(
      {
        "pyproject.toml": [
          "[build-system]",
          'requires = ["setuptools"]',
          'build-backend = "setuptools.build_meta"',
          "",
          "[project]",
          'name = "syn_pep735"',
          'version = "0.1.0"',
          "",
          "[dependency-groups]",
          "helpers = [",
          "  # Nested helper group referenced via PEP 735 include-group",
          '  "six>=1.16",',
          "]",
          "test = [",
          '  { include-group = "helpers" },',
          '  "pytest>=8.0",',
          "]",
          'docs = ["sphinx"]',
          "",
        ].join("\n"),
        ".python-version": "3.10\n",
        "syn_pep735/__init__.py": "def triple(n: int) -> int:\n    return n * 3\n",
        "tests/test_core.py": [
          "import six",
          "from syn_pep735 import triple",
          "",
          "def test_triple():",
          "    assert six.PY3",
          "    assert triple(4) == 12",
          "    assert triple(0) == 0",
          "",
        ].join("\n"),
        ".github/workflows/ci.yml": [
          "name: CI",
          "on: [push]",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - run: pip install -e . --group test",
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
    assert.ok(comp.level !== null && comp.level >= 1 && !comp.unproven, `expected Level >= 1 proven, got: ${files.report!.executive.heading}`);
  });

  test("declared install passing raw --group on python:3.10-slim (pip < 25.1) triggers reactive fallback and passes at Level >= 1", docker, () => {
    const dir = makeRepo(
      {
        "pyproject.toml": [
          "[build-system]",
          'requires = ["setuptools"]',
          'build-backend = "setuptools.build_meta"',
          "",
          "[project]",
          'name = "syn_pep735_reactive"',
          'version = "0.1.0"',
          "",
          "[dependency-groups]",
          'base = ["six>=1.16"]',
          'test = [{ include-group = "base" }, "pytest>=8.0"]',
          "",
        ].join("\n"),
        ".python-version": "3.10\n",
        ".cursor/environment.json": JSON.stringify({
          install: "python3 -m venv .readiness-venv && .readiness-venv/bin/pip install -q --disable-pip-version-check -e . --group test",
        }),
        "syn_pep735_reactive/__init__.py": "def quad(n: int) -> int:\n    return n * 4\n",
        "tests/test_core.py": [
          "import six",
          "from syn_pep735_reactive import quad",
          "",
          "def test_quad():",
          "    assert six.PY3",
          "    assert quad(3) == 12",
          "    assert quad(0) == 0",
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
    assert.ok(comp.level !== null && comp.level >= 1 && !comp.unproven, `expected Level >= 1 proven, got: ${files.report!.executive.heading}`);
    const audit = JSON.parse(readFileSync(join(dir, files.report!.audit.storedAt, "audit.json"), "utf8"));
    const installEv = (audit.evidence as Evidence[]).find((e) => e.kind === "install" && e.result === "pass");
    assert.ok(installEv, "expected install evidence to pass after reactive fallback");
  });
});
