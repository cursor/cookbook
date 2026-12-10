import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { auditGithubWorkflowPermissions, checkCodeownersCoverage } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { addContractCommand, applyOverrides, discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose, isEphemeralPort } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { structuralArtifacts } from "../skill/agent-readiness/scripts/lib/discover/inventory.ts";
import { dropExpressionArgs, parseWorkflowCommands } from "../skill/agent-readiness/scripts/lib/languages/ci-helpers.ts";
import { sitesForLine } from "../skill/agent-readiness/scripts/lib/languages/fault-sites.ts";
import { python } from "../skill/agent-readiness/scripts/lib/languages/python.ts";
import { cfgActive, rustTestLines } from "../skill/agent-readiness/scripts/lib/languages/rust.ts";
import { sourceFiles } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { classifyProfileArchetypes, buildProfile, detectBackingStores, detectExternalApis } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { restoreHomeCaches, snapshotHomeCaches } from "../skill/agent-readiness/scripts/lib/proofenv.ts";
import { redact, RUNTIME_VALUE } from "../skill/agent-readiness/scripts/lib/redact.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { outputTail } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { runServiceChecks } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { scanText } from "../skill/agent-readiness/scripts/lib/secrets.ts";
import { checkOfflineStubs } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { componentPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { disposeHome, scrubbedEnv, strippedInheritedEnv, toolchainHomes } from "../skill/agent-readiness/scripts/lib/run.ts";
import type { Component, ContractCommand, Evidence } from "../skill/agent-readiness/scripts/lib/types.ts";
import { errorLine, fail, pinAdvice, pinLocation } from "../skill/agent-readiness/scripts/lib/util.ts";
import { judge } from "../skill/agent-readiness/scripts/lib/verdict.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// Regressions from the first batch of blinded end-user runs of 0.3.0 on public repositories:
// each test names the failure shape it guards against using minimal synthetic fixtures.

const rubric = loadRubric(latestRubricVersion());
const tempDirs: string[] = [];

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "field-batch-1-"));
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

describe("a Rust cfg predicate the parser can't read never hangs the scan", () => {
  test("a macro's `$size` after `=` ends the predicate instead of looping until the array overflows", () => {
    const pred = "any(no_target_has_atomic, target_has_atomic = $size)";
    assert.equal(cfgActive(pred, new Set(["std"])), null);
    const text = ["macro_rules! atomic {", "    ($size:literal) => {", "        #[cfg(any(no_target_has_atomic, target_has_atomic = $size))]", "        fn f() {}", "    };", "}", "#[cfg(test)]", "mod tests {", "    #[test]", "    fn t() {}", "}"].join("\n");
    const lines = rustTestLines(text);
    assert.ok(lines.has(7) && lines.has(9), "the cfg(test) module after the macro is still read as test code");
    assert.ok(!lines.has(3), "the macro's own item isn't test code");
  });

  test("an engine error names where it happened; a message for the reader stays as it is", () => {
    const internal = (() => {
      try {
        new Array(-1);
      } catch (e) {
        return e as Error;
      }
      throw new Error("unreachable");
    })();
    internal.stack = `RangeError: Invalid array length\n    at list (file:///x/skill/agent-readiness/scripts/lib/languages/rust.ts:325:11)\n    at main (file:///x/skill/agent-readiness/scripts/readiness.ts:2032:9)`;
    assert.match(errorLine(internal), /^internal error \(RangeError: Invalid array length at scripts\/lib\/languages\/rust\.ts:325\)\. This is a bug in the readiness scripts/);
    try {
      fail("Run `readiness scan` first.");
    } catch (e) {
      assert.equal(errorLine(e as Error), "Run `readiness scan` first.");
    }
    assert.equal(errorLine(new Error("git log failed: not a git repository")), "git log failed: not a git repository");
  });
});

describe("a command added with contract add replaces the scan's for its component and kind", () => {
  const scanTest: ContractCommand = { id: "cmd-server-test", kind: "test", component: "server", cwd: ".", command: "go test -count=1 -v ./...", source: "readiness", reason: "convention", timeoutSec: 600, tier: "convention" };
  const scanLint: ContractCommand = { id: "cmd-server-lint", kind: "lint", component: "server", cwd: ".", command: "go vet ./...", source: "Makefile:10", reason: "make", timeoutSec: 600, tier: "task_runner" };
  const doctor: ContractCommand = { id: "cmd-repo-doctor", kind: "doctor", component: "*", cwd: ".", command: "go version", source: "readiness", reason: "toolchain", timeoutSec: 60 };

  test("the scan's test command is dropped, the override records what it replaced, and other kinds stay", () => {
    const override: ContractCommand = { id: "cmd-server-test-2", kind: "test", component: "server", cwd: ".", command: "make unit-test", source: "CONTRIBUTING.md:100", reason: "documented", timeoutSec: 600, tier: "override" };
    const out = applyOverrides([doctor, scanTest, scanLint, override]);
    assert.deepEqual(out.map((c) => c.id), ["cmd-repo-doctor", "cmd-server-lint", "cmd-server-test-2"]);
    assert.deepEqual(override.replaces, ["go test -count=1 -v ./..."]);
  });

  test("a fallback for a replaced check goes with it, install overrides keep the scan's install, and an override with nothing to replace records nothing", () => {
    const scanBuild: ContractCommand = { id: "cmd-server-build", kind: "build", component: "server", cwd: ".", command: "make build", source: "Makefile:4", reason: "make", timeoutSec: 600, tier: "task_runner" };
    const fallbackBuild: ContractCommand = { id: "cmd-server-build-fb", kind: "build", component: "server", cwd: ".", command: "go build ./...", source: "readiness", reason: "fallback", timeoutSec: 600, fallbackFor: "cmd-server-build" };
    const buildOverride: ContractCommand = { id: "cmd-server-build-2", kind: "build", component: "server", cwd: ".", command: "make release-build", source: "README.md:4", reason: "documented", timeoutSec: 600, tier: "override" };
    const scanInstall: ContractCommand = { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "python3 -m venv .readiness-venv && .readiness-venv/bin/pip install -r requirements.txt", source: "readiness", reason: "pip", timeoutSec: 600, tier: "convention" };
    const extraInstall: ContractCommand = { id: "cmd-repo-install-2", kind: "install", component: "*", cwd: ".", command: "pip install -r requirements-extra.txt", source: "README.md:5", reason: "documented", timeoutSec: 600, tier: "override" };
    const typecheck: ContractCommand = { id: "cmd-server-typecheck", kind: "typecheck", component: "server", cwd: ".", command: "make types", source: "README.md:6", reason: "documented", timeoutSec: 600, tier: "override" };
    const out = applyOverrides([scanBuild, fallbackBuild, buildOverride, scanInstall, extraInstall, typecheck]);
    assert.deepEqual(out.map((c) => c.id), ["cmd-server-build-2", "cmd-repo-install", "cmd-repo-install-2", "cmd-server-typecheck"]);
    assert.equal(typecheck.replaces, undefined);
    assert.equal(extraInstall.replaces, undefined);
  });

  test("an added pip install keeps the scan's venv-creating install and is never wrapped with withVenvPath", () => {
    const dir = repo({
      "requirements.txt": "pytest==8.0.0\n",
      "setup.py": "from setuptools import setup\nsetup(name='pkg', version='0.1.0')\n",
      "pkg/__init__.py": "x = 1\n",
      "tests/test_pkg.py": "def test_ok():\n    assert True\n",
      "README.md": "Install extras:\n\n```sh\npip install -r requirements.txt\n```\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const cmds = discoverContract(profile, dir, rubric, []);
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null);
    const added = addContractCommand(cmds, { kind: "install", component: "*", cwd: ".", command: "pip install -r requirements.txt", source: "README.md:4", reason: "documented install" }, profile, read);
    assert.equal(added.command, "pip install -r requirements.txt", "install overrides are never wrapped with withVenvPath");
    assert.ok(cmds.some((c) => c.kind === "install" && /\.readiness-venv/.test(c.command)), "the scan's venv-creating install stays so .readiness-venv/bin/python tests still work");
    const doc = addContractCommand(cmds, { kind: "doctor", component: "*", cwd: ".", command: "pip --version", source: "agent", reason: "check pip" }, profile);
    assert.equal(doc.command, "pip --version", "doctor commands are never wrapped with withVenvPath");
  });
});

describe("CI discovery picks the repo's own test step", () => {
  const workflow = [
    "jobs:",
    "  test:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Install",
    "        run: uv sync --no-dev --group tests --extra all",
    "      - name: Lowest supported pydantic",
    "        if: matrix.uv-resolution == 'lowest-direct'",
    '        run: uv pip install "pydantic==2.9.0"',
    "      - name: Test",
    "        run: uv run --no-sync bash scripts/test-cov.sh $PYTEST_OPTIONS",
    "        env:",
    "          PYTEST_OPTIONS: ${{ matrix.extra-options }}",
    "  benchmark:",
    "    runs-on: ubuntu-latest",
    "    steps:",
    "      - name: Install",
    "        run: uv sync --no-dev --group tests --extra all",
    "      - name: CodSpeed benchmarks",
    "        uses: CodSpeedHQ/action@v5",
    "        with:",
    "          mode: simulation",
    "          run: uv run --no-sync pytest tests/benchmarks --codspeed",
    "",
  ].join("\n");
  const files = {
    ".github/workflows/test.yml": workflow,
    "pyproject.toml": '[project]\nname = "webfw"\nversion = "0.1.0"\ndependencies = ["starlette>=1.0"]\n\n[project.optional-dependencies]\nall = ["orjson"]\n\n[dependency-groups]\ntests = ["pytest", "coverage"]\n',
    "uv.lock": "version = 1\n",
    ".python-version": "3.12\n",
    "scripts/test-cov.sh": "#!/usr/bin/env bash\nset -e\ncoverage run -m pytest tests ${@}\ncoverage report\n",
    "webfw/__init__.py": "def app():\n    return 1\n",
    "tests/test_app.py": "from webfw import app\n\ndef test_app():\n    assert app() == 1\n",
  };

  test("the workflow parser marks if-gated steps and action inputs, and drops matrix-only arguments", () => {
    const dir = repo(files);
    const cmds = parseWorkflowCommands(dir, [".github/workflows/test.yml"]);
    const pin = cmds.find((c) => c.command.includes("pydantic==2.9.0"))!;
    assert.equal(pin.conditional, true);
    const bench = cmds.find((c) => c.command.includes("--codspeed"))!;
    assert.equal(bench.actionInput, true);
    assert.equal(bench.job, "benchmark");
    assert.equal(cmds.find((c) => c.command.includes("test-cov.sh"))!.command, "uv run --no-sync bash scripts/test-cov.sh");
    assert.equal(dropExpressionArgs("pytest $OPTS ${MORE}", new Set(["OPTS", "MORE"])), "pytest");
    assert.equal(dropExpressionArgs("pytest $OPTS", new Set()), "pytest $OPTS", "a variable the workflow doesn't set to an expression stays");
  });

  test("the test is the script the main job runs, not the benchmark, and the install leaves out matrix-only steps", () => {
    const dir = repo(files);
    const contract = discoverContract(buildProfile(dir, dir, rubric), dir, rubric, []);
    const test = contract.find((c) => c.kind === "test")!;
    assert.equal(test.command, 'PATH="$PWD/.venv/bin:$PATH" bash scripts/test-cov.sh');
    assert.equal(test.source, ".github/workflows/test.yml:11");
    const install = contract.find((c) => c.kind === "install")!;
    assert.doesNotMatch(install.command, /pydantic==2\.9\.0/);
  });

  test("contract add takes a pre-commit hook's entry, a command without its matrix-only argument, and exports virtualenv PATH and VIRTUAL_ENV", () => {
    const dir = repo({ ...files, ".pre-commit-config.yaml": "repos:\n  - repo: local\n    hooks:\n      - id: mypy\n        entry: uv run mypy webfw\n", "scripts/lint.sh": "#!/usr/bin/env bash\nset -e\nmypy webfw\nruff check . && mypy webfw\n" });
    const profile = buildProfile(dir, dir, rubric);
    const comp = profile.components.find((c) => c.assessed)!;
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null);
    const cmds: ContractCommand[] = [];
    const hook = addContractCommand(cmds, { kind: "typecheck", component: comp.id, cwd: ".", command: "uv run mypy webfw", source: ".pre-commit-config.yaml:5", reason: "the pre-commit hook" }, profile, read);
    assert.equal(hook.command, "uv run mypy webfw", "a uv-run command manages its own environment");
    const testCmd = addContractCommand(cmds, { kind: "test", component: comp.id, cwd: ".", command: "uv run --no-sync bash scripts/test-cov.sh", source: ".github/workflows/test.yml:11", reason: "CI's test step" }, profile, read);
    assert.equal(testCmd.command, "uv run --no-sync bash scripts/test-cov.sh");
    const bare = addContractCommand(cmds, { kind: "lint", component: comp.id, cwd: ".", command: "mypy webfw", source: "scripts/lint.sh:3", reason: "the lint script" }, profile, read);
    assert.equal(bare.command, 'export PATH="$PWD/.venv/bin:$PATH" VIRTUAL_ENV="$PWD/.venv"; mypy webfw');
    assert.throws(() => addContractCommand(cmds, { kind: "lint", component: comp.id, cwd: ".", command: "mypy webfw", source: "scripts/lint.sh:3", reason: "again" }, profile, read), /already runs this command/);
    const chained = addContractCommand(cmds, { kind: "build", component: comp.id, cwd: ".", command: "ruff check . && mypy webfw", source: "scripts/lint.sh:4", reason: "chained check" }, profile, read);
    assert.equal(chained.command, 'export PATH="$PWD/.venv/bin:$PATH" VIRTUAL_ENV="$PWD/.venv"; ruff check . && mypy webfw');
  });

  test("CI install keeps Linux OS-gated steps and skips non-OS matrix or non-Linux gates; matchCiPythonScript blocks path traversal and checks.ciTest matches scripts", () => {
    const wf = [
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: Linux install",
      "        if: runner.os == 'Linux'",
      "        run: pip install -r requirements-dev.txt pytest-timeout",
      "      - name: Ubuntu matrix install",
      "        if: startsWith(matrix.os, 'ubuntu')",
      "        run: pip install pytest-xdist",
      "      - name: Windows only",
      "        if: runner.os == 'Windows'",
      "        run: pip install pywin32",
      "      - name: Lowest matrix cell",
      "        if: matrix.uv-resolution == 'lowest-direct'",
      "        run: pip install old-dep==0.1",
      "      - name: Scheduled only",
      "        if: github.event_name == 'schedule'",
      "        run: pip install nightly-tool",
      "      - name: Escape script",
      "        run: bash ../../escape.sh",
      "      - name: Test",
      "        run: pytest tests",
      "",
    ].join("\n");
    const dir = repo({
      ".github/workflows/ci.yml": wf,
      "requirements.txt": "pytest==8.0.0\n",
      "requirements-dev.txt": "ruff==0.5.0\n",
      "pkg/__init__.py": "x = 1\n",
      "tests/test_x.py": "def test_x():\n    assert True\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const cmds = discoverContract(profile, dir, rubric, []);
    const install = cmds.find((c) => c.kind === "install")!.command;
    assert.match(install, /pytest-timeout/, "runner.os == 'Linux' install step is kept");
    assert.match(install, /pytest-xdist/, "ubuntu matrix.os install step is kept");
    assert.doesNotMatch(install, /pywin32/, "Windows-only step is skipped");
    assert.doesNotMatch(install, /old-dep/, "non-OS matrix step is skipped");
    assert.doesNotMatch(install, /nightly-tool/, "event-gated step is skipped");
    // python.checks.ciTest matches shell-script test steps when tree is provided.
    const scriptDir = repo(files);
    const scriptProfile = buildProfile(scriptDir, scriptDir, rubric);
    const scriptComp = scriptProfile.components.find((c) => c.assessed)!;
    const ciHit = python.checks.ciTest!(scriptComp, {
      tree: scriptDir,
      profile: scriptProfile,
      rubric,
      timeoutSec: 600,
      ci: () => parseWorkflowCommands(scriptDir, [".github/workflows/test.yml"]),
      ciTestScript: () => null,
      ciEnvFor: () => ({}),
      scriptCalled: () => null,
      checkOnly: (c) => c,
      makeTestTarget: () => null,
    });
    assert.ok(ciHit && "command" in ciHit && /scripts\/test-cov\.sh/.test(ciHit.command), JSON.stringify(ciHit));
  });

  test("4-space indented with: run: is still an actionInput, and a literal step env clears an outer expression env", () => {
    const wf = [
      "env:",
      "  EXTRA_ARGS: ${{ matrix.extra }}",
      "jobs:",
      "  bench:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: example/bench-action@v1",
      "        with:",
      "            mode: sim",
      "            run: pytest tests/bench",
      "  unit:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - name: Run with literal override",
      "        env:",
      "          EXTRA_ARGS: --strict",
      "        run: pytest $EXTRA_ARGS",
      "",
    ].join("\n");
    const dir = repo({ ".github/workflows/ci.yml": wf });
    const parsed = parseWorkflowCommands(dir, [".github/workflows/ci.yml"]);
    const bench = parsed.find((c) => c.job === "bench")!;
    assert.equal(bench.actionInput, true, "4-space indented with: run: is recognized as actionInput");
    const unit = parsed.find((c) => c.job === "unit")!;
    assert.equal(unit.command, "pytest $EXTRA_ARGS", "literal step env clears outer expr so $EXTRA_ARGS is preserved");
    assert.equal(unit.env.EXTRA_ARGS, "--strict");
  });
});

describe("a published framework or a CLI is not a service", () => {
  test("a Python package published as a library that builds on a web framework stays a library even with helper console_scripts", () => {
    const dir = repo({
      "pyproject.toml": '[build-system]\nrequires = ["pdm-backend"]\n\n[project]\nname = "webfw"\nversion = "1.0"\nclassifiers = ["Topic :: Software Development :: Libraries :: Application Frameworks"]\ndependencies = ["starlette>=1.6.0"]\n\n[project.scripts]\nwebfw = "webfw.cli:main"\n',
      "uv.lock": "version = 1\n",
      "webfw/__init__.py": "x = 1\n",
      "tests/test_x.py": "def test_x():\n    assert True\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const cls = Object.values(classifyProfileArchetypes(dir, profile, ["pyproject.toml", "uv.lock", "webfw/__init__.py", "tests/test_x.py"]))[0];
    assert.equal(cls.archetype, "library", cls.signals.join("; "));
    assert.equal(cls.exempt, "library_component");
    assert.match(cls.signals.join("; "), /built on starlette/);
    // A plain Python CLI with console_scripts and no web framework still classifies as cli.
    const cliDir = repo({
      "pyproject.toml": '[build-system]\nrequires = ["hatchling"]\n\n[project]\nname = "mycli"\nversion = "1.0"\n\n[project.scripts]\nmycli = "mycli:main"\n',
      "uv.lock": "version = 1\n",
      "mycli/__init__.py": "x = 1\n",
    });
    const cliProfile = buildProfile(cliDir, cliDir, rubric);
    assert.equal(Object.values(classifyProfileArchetypes(cliDir, cliProfile, ["pyproject.toml", "uv.lock", "mycli/__init__.py"]))[0].archetype, "cli");
  });

  test("a Python app that runs its framework under uvicorn or granian stays a service, and a HEALTHCHECK-only Dockerfile says healthcheck", () => {
    const dir = repo({ "pyproject.toml": '[project]\nname = "api"\nversion = "1.0"\ndependencies = ["fastapi", "granian"]\n', "uv.lock": "version = 1\n", "api/main.py": "x = 1\n", Dockerfile: "FROM python:3.12\nHEALTHCHECK CMD curl -f http://localhost:8000/health\n" });
    const profile = buildProfile(dir, dir, rubric);
    const cls = Object.values(classifyProfileArchetypes(dir, profile, ["pyproject.toml", "uv.lock", "api/main.py", "Dockerfile"]))[0];
    assert.equal(cls.archetype, "service");
    assert.ok(cls.signals.some((s) => s.includes("declares a healthcheck")), cls.signals.join("; "));
  });

  test("a Go CLI with an indirect router dependency and a help-only image is a CLI; namesPackage keeps scoped npm/Go subpackages/Composer while rejecting VCS host/owner segments", () => {
    const gomod = "module github.com/example/tool/v2\n\ngo 1.22\n\nrequire (\n\tgithub.com/spf13/cobra v1.8.0\n\tgithub.com/gorilla/mux v1.8.1 // indirect\n\tgithub.com/minio/sha256-simd v1.0.1 // indirect\n\tgithub.com/minio/md5-simd v1.1.2\n\tgo.mongodb.org/unrelated-pkg v0.1.0\n\tgithub.com/stripe/unrelated-helper v0.1.0\n)\n";
    const dir = repo({ "go.mod": gomod, "go.sum": "", "main.go": "package main\n\nfunc main() {}\n", "main_test.go": "package main\n", Dockerfile: 'FROM scratch\nENTRYPOINT ["/tool"]\nCMD ["--help"]\n' });
    const profile = buildProfile(dir, dir, rubric);
    const comp = profile.components.find((c) => c.assessed)!;
    assert.equal(comp.id, "tool", "the module's major-version suffix isn't its name");
    const files = ["go.mod", "go.sum", "main.go", "main_test.go", "Dockerfile"];
    assert.equal(classifyProfileArchetypes(dir, profile, files)[comp.id].archetype, "cli");
    assert.deepEqual(detectBackingStores(dir, comp, files), []);
    assert.deepEqual(detectExternalApis(dir, comp, files), []);
    // Real Go clients & subpackages still match.
    const realGo = repo({
      "go.mod": [
        "module x",
        "go 1.22",
        "require (",
        "\tgithub.com/minio/minio-go/v7 v7.0.0",
        "\tgithub.com/redis/go-redis/v9 v9.0.0",
        "\tgithub.com/aws/aws-sdk-go/service/s3/s3manager v1.50.0",
        "\tgithub.com/jackc/pgx/pgxpool v4.18.0",
        "\tgithub.com/segmentio/kafka-go/sasl v0.4.0",
        "\tgithub.com/stripe/stripe-go/v76 v76.0.0",
        ")",
        "",
      ].join("\n"),
    });
    assert.deepEqual(detectBackingStores(realGo, { ...comp, path: "." }, ["go.mod"]), ["kafka", "minio", "postgres", "redis"]);
    assert.deepEqual(detectExternalApis(realGo, { ...comp, path: "." }, ["go.mod"]), ["stripe"]);
    // Scoped npm packages and Composer vendor/pkg clients still match.
    const npmDir = repo({ "package.json": JSON.stringify({ name: "app", dependencies: { "@redis/client": "^4.6.0", "@aws-sdk/client-s3": "^3.0.0" } }) });
    assert.deepEqual(detectBackingStores(npmDir, { ...comp, path: ".", language: "js", manifest: "package.json" }, ["package.json"]), ["minio", "redis"]);
    const phpDir = repo({ "composer.json": JSON.stringify({ name: "app/svc", require: { "rabbitmq/amqp": "^1.0" } }) });
    assert.deepEqual(detectBackingStores(phpDir, { ...comp, path: ".", language: "php", manifest: "composer.json" }, ["composer.json"]), ["rabbitmq"]);
  });

  test("the report shows each component's archetype and the signals behind it", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.archetypes = { app: { component: "app", path: "app", archetype: "library", source: "structural", exempt: "library_component", requiresServiceGates: false, signals: ["library packaging (exports)"] } };
    const r = reportFor(audit);
    assert.deepEqual(r.components.included[0].archetype, { kind: "library", source: "structural", exempt: "library_component", signals: ["library packaging (exports)"] });
    assert.match(renderMarkdown(r, rubric), /Archetypes: app: library, exempt from the service checks \(from the repo's structure: library packaging \(exports\)\)/);
  });
});

describe("service checks read only what failed", () => {
  const cls = { component: "svc", path: ".", archetype: "service" as const, source: "structural" as const, exempt: null, requiresServiceGates: true, signals: [], backingStores: [], externalApis: [], settleBy: null };

  test("a URL a passing test logs is test data, not public egress", () => {
    const dir = repo({ "go.mod": "module x\n" });
    const output = ["=== RUN   TestRepoURL", '    config_test.go:76: parsed "https://something.with.port:8080/org/repo.git"', "--- PASS: TestRepoURL (0.00s)", "=== RUN   TestBuild", "    build_test.go:12: expected 1, got 2", "--- FAIL: TestBuild (0.01s)", "FAIL"].join("\n");
    const r = checkOfflineStubs({ classification: cls, policy: componentPolicy(null, "svc"), tree: dir, files: ["go.mod"], networkOff: true, offlineTestOutput: output, offlineTestPassed: false });
    assert.notEqual(r.outcome, "not_met", r.summary);
    assert.doesNotMatch(r.summary, /something\.with\.port/);
  });

  test("a refused connection on an ephemeral port is the test's own listener, while well-known high service ports stay diagnosed", () => {
    assert.notEqual(diagnose("--- FAIL: TestHealthcheck (0.00s)\n    dial tcp 127.0.0.1:40577: connect: connection refused\nFAIL", false, "test").cause, "service");
    const pg = diagnose("--- FAIL: TestDB (0.00s)\n    dial tcp 127.0.0.1:5432: connect: connection refused\nFAIL", false, "test");
    assert.equal(pg.cause, "service");
    assert.equal(isEphemeralPort("50051"), false, "gRPC 50051 is a known service port");
    assert.equal(isEphemeralPort("33060"), false, "MySQL X 33060 is a known service port");
    assert.equal(isEphemeralPort("39931"), true, "Linux ephemeral port");
    const grpc = diagnose("--- FAIL: TestRPC (0.00s)\n    dial tcp 127.0.0.1:50051: connect: connection refused\nFAIL", false, "test");
    assert.equal(grpc.cause, "service");
  });

  test("when the install was blocked, service checks short-circuit to blocked without invoking exec", async () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "svc", scripts: { start: "node server.js", "db:migrate": "node migrate.js" } }),
      "migrations/001_init.sql": "CREATE TABLE t (id INT);\n",
    });
    const audit = makeAudit({ components: [{ id: "svc", share: 1 }] });
    const testCmd = audit.contract.find((c) => c.kind === "test" && c.component === "svc")!;
    const comp = { ...audit.profile!.components[0], path: ".", scripts: { start: "node server.js", "db:migrate": "node migrate.js" } };
    let execCalls = 0;
    const ex = {
      where: "disposable_vm",
      strength: "clean_replay",
      image: null,
      imageSource: null,
      root: dir,
      exec: async () => {
        execCalls++;
        return { exitCode: 0, timedOut: false, durationMs: 0, output: "" };
      },
      offline: () => true,
      networkOff: true,
      close() {},
    };
    const policy = { ...componentPolicy(null, "svc"), readinessProbe: { url: "http://127.0.0.1:8080/health", timeoutSec: 5 } };
    const prepared = new Map([["svc", { comp, classification: { ...cls, path: "." }, policy, plan: { errors: [], services: [], source: null }, tcPolicy: { mode: "none" }, cluster: null, loopbackServices: [], containerOnlyBlocked: false, sidecarError: null }]]);
    const results = [{ cmd: testCmd, status: "not_run", outcome: null, diagnosis: null, note: "not run because the install was blocked on this machine", blocked: "the install was blocked on this machine" }];
    await runServiceChecks(audit, dir, dir, audit.profile!, rubric, { forComponent: () => ex } as never, results as never, prepared as never, { componentMinutes: 15, totalMinutes: 60, spent: new Map(), total: 0 } as never, ["package.json", "migrations/001_init.sql"], () => {});
    assert.equal(execCalls, 0, "boot_smoke and migrations_and_contracts must never run exec when installGate is set");
    const outcomes = Object.fromEntries((audit.serviceChecks?.svc ?? []).map((r) => [r.checkId, r.outcome]));
    assert.equal(outcomes["service.boot_smoke"], "blocked", JSON.stringify(outcomes));
    assert.equal(outcomes["service.migrations_and_contracts"], "blocked", JSON.stringify(outcomes));
    assert.ok(!Object.values(outcomes).includes("not_met"), JSON.stringify(outcomes));
  });

  test("code test files in a migration folder aren't migrations, while SQL files (even named *Test.sql) and schema SQL are", () => {
    const files = ["pkg/scheduler/migration/identity_test.go", "db/migrations/MigrationTest.java", "db/migrations/V3__AddTest.sql", "schema/postgresql/v12/app/versioned/v1.0/schema.sql", "develop/docker-compose/docker-compose.yml", "main.go"];
    const art = structuralArtifacts(files, ".");
    assert.deepEqual(art.migrations, ["db/migrations/V3__AddTest.sql", "schema/postgresql/v12/app/versioned/v1.0/schema.sql"]);
    assert.deepEqual(art.composeFiles, ["develop/docker-compose/docker-compose.yml"]);
  });
});

describe("a disposable VM keeps the toolchains it was provisioned with", () => {
  test("rustup's home reaches scrubbedEnv only on disposable VMs, and cargo's registry stays in the throwaway home", () => {
    assert.deepEqual(toolchainHomes({ HOME: "/home/u", RUSTUP_HOME: "/usr/local/rustup", CARGO_HOME: "/usr/local/cargo", GOROOT: "/usr/lib/go" }, () => false), { RUSTUP_HOME: "/usr/local/rustup", GOROOT: "/usr/lib/go" });
    assert.deepEqual(toolchainHomes({ HOME: "/home/u" }, (p) => p === "/home/u/.rustup/toolchains"), { RUSTUP_HOME: "/home/u/.rustup" });
    const saved = process.env.RUSTUP_HOME;
    const savedCargo = process.env.CARGO_HOME;
    process.env.RUSTUP_HOME = "/opt/rustup";
    process.env.CARGO_HOME = "/opt/cargo";
    try {
      const vmEnv = scrubbedEnv({ disposableVm: true });
      assert.equal(vmEnv.RUSTUP_HOME, "/opt/rustup");
      assert.equal(vmEnv.CARGO_HOME, join(vmEnv.HOME, "cache", "cargo"));
      assert.notEqual(vmEnv.HOME, process.env.HOME);
      disposeHome(vmEnv);
      const hostEnv = scrubbedEnv({});
      assert.equal(hostEnv.RUSTUP_HOME, undefined, "non-disposable host runs do not forward writable toolchain homes");
      assert.equal(hostEnv.CARGO_HOME, join(hostEnv.HOME, "cache", "cargo"));
      disposeHome(hostEnv);
    } finally {
      if (saved === undefined) delete process.env.RUSTUP_HOME;
      else process.env.RUSTUP_HOME = saved;
      if (savedCargo === undefined) delete process.env.CARGO_HOME;
      else process.env.CARGO_HOME = savedCargo;
    }
  });

  test("--inherit-env leaves the host's command-line git config behind as a unit, reports it in strippedInheritedEnv, and isolates CARGO_HOME", () => {
    const keys = ["GIT_CONFIG_COUNT", "GIT_CONFIG_KEY_0", "GIT_CONFIG_VALUE_0"] as const;
    const saved = keys.map((k) => process.env[k]);
    const savedCargo = process.env.CARGO_HOME;
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.quotePath";
    process.env.GIT_CONFIG_VALUE_0 = "false";
    process.env.CARGO_HOME = "/host/cargo";
    try {
      const env = scrubbedEnv({ inheritEnv: true });
      for (const k of keys) assert.equal(env[k], undefined, k);
      assert.equal(env.CARGO_HOME, join(env.HOME, "cache", "cargo"));
      const stripped = strippedInheritedEnv(process.env, []);
      for (const k of keys) assert.ok(stripped.includes(k), `${k} reported in strippedInheritedEnv`);
      disposeHome(env);
    } finally {
      keys.forEach((k, i) => (saved[i] === undefined ? delete process.env[k] : (process.env[k] = saved[i])));
      if (savedCargo === undefined) delete process.env.CARGO_HOME;
      else process.env.CARGO_HOME = savedCargo;
    }
  });

  test("restoring a home after an online retry brings back a read-only Go module cache whole", () => {
    const home = mkdtempSync(join(tmpdir(), "field-home-"));
    const snapParent = mkdtempSync(join(tmpdir(), "field-snap-"));
    tempDirs.push(home, snapParent);
    const snap = join(snapParent, "snap");
    const tc = join(home, "go/pkg/mod/golang.org/toolchain@v0.0.1-go1.27.4.linux-amd64/bin");
    mkdirSync(tc, { recursive: true });
    writeFileSync(join(tc, "go"), "binary");
    chmodSync(join(tc, "go"), 0o555);
    for (const d of [tc, dirname(tc), join(home, "go/pkg/mod/golang.org")]) chmodSync(d, 0o555);
    assert.equal(snapshotHomeCaches(home, snap), true);
    writeFileSync(join(home, "online-only"), "x");
    assert.equal(restoreHomeCaches(home, snap), true);
    assert.equal(readFileSync(join(tc, "go"), "utf8"), "binary");
    assert.equal(existsSync(join(home, "online-only")), false);
  });
});

describe("blast-radius and secret checks read what a workflow or value does", () => {
  test("SARIF uploads waive security-events: write, local .sarif output does not, and multi-line run: | deploys are recognized", () => {
    const wf = ["permissions:", "  contents: read", "jobs:", "  scan:", "    permissions:", "      security-events: write", "      contents: read", "    steps:", "      - uses: anchore/scan-action@v7", "        id: scan", "      - uses: github/codeql-action/upload-sarif@v4", "        with:", "          sarif_file: ${{ steps.scan.outputs.sarif }}", "  test:", "    steps:", "      # both projects publish static binaries, so fetch them", "      - run: curl -L https://example.com/releases/download/1.0/tool", "      - run: go test ./...", ""].join("\n");
    const a = auditGithubWorkflowPermissions(".github/workflows/grype.yml", wf);
    assert.deepEqual(a.issues, []);
    assert.equal(a.jobs.find((j) => j.name === "test")!.isDeploy, false);
    const localSarif = auditGithubWorkflowPermissions(".github/workflows/x.yml", "permissions:\n  contents: read\njobs:\n  lint:\n    permissions:\n      security-events: write\n    steps:\n      - run: npm run lint -- --format sarif > out.sarif\n");
    assert.match(localSarif.issues.join("\n"), /grants write permissions \(security-events\)/, "bare .sarif without upload must not waive security-events: write");
    const multilineDeploy = auditGithubWorkflowPermissions(".github/workflows/ship.yml", ["permissions:", "  contents: write", "jobs:", "  ship:", "    steps:", "      - run: |", "          ./scripts/deploy.sh production", "        env:", "          AWS_SECRET_ACCESS_KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}", ""].join("\n"));
    assert.equal(multilineDeploy.jobs[0].isDeploy, true, "multi-line run: | deploy script is recognized as deploy");
    assert.match(multilineDeploy.issues.join("\n"), /uses static long-lived secrets \(AWS_SECRET_ACCESS_KEY\)/, "static cloud secret without OIDC is still caught on multi-line deploy jobs");
    const makeRelease = auditGithubWorkflowPermissions(".github/workflows/rel.yml", "permissions:\n  contents: write\njobs:\n  ship:\n    steps:\n      - run: |\n          make release\n");
    assert.equal(makeRelease.jobs[0].isDeploy, true);
    assert.deepEqual(makeRelease.issues, []);
  });

  test("RUNTIME_VALUE accepts real templates/paths and rejects adversarial literals in scanText and redact", () => {
    assert.equal(scanText('      password: "{{.Env.SIGN_PASSWORD}}"').length, 0);
    assert.equal(scanText('PRIVATE_KEY="$KEY_DIR/private-key.pem"').length, 0);
    assert.equal(scanText('API_TOKEN="$(cat /run/secrets/token)"').length, 0);
    assert.equal(scanText('password: "hunter2-real-Passw0rd-xyz"').length, 1);
    // Adversarial literals must never bypass scanText or redact.
    const adversarial = [
      'password: "realProdS3cr3t{{99}}xyz"',
      'api_key: "sk_prod_{{}}1234567890"',
      'API_KEY="$(xK9#mP2!qR7zL4nW"',
      'DB_PASSWORD="$p:RealProdP@ssw0rd99"',
      'API_TOKEN="$a/k9X2mP4qR7sT0wZ"',
      'API_SECRET="$PROD:RealProdSecret99"',
    ];
    for (const line of adversarial) {
      assert.ok(scanText(line).length > 0, `scanText must flag ${line}`);
      assert.match(redact(line), /\[redacted:secret\]/, `redact must scrub ${line}`);
    }
    assert.equal(RUNTIME_VALUE.test("{{}}"), false);
    assert.equal(RUNTIME_VALUE.test("$p:RealProdP@ssw0rd99"), false);
    assert.equal(RUNTIME_VALUE.test("$KEY_DIR/private-key.pem"), true);
    assert.equal(RUNTIME_VALUE.test("{{.Env.SIGN_PASSWORD}}"), true);
  });

  test("an examples/auth demo is no sensitive path to own", () => {
    const dir = repo({ "lib/app.js": "" });
    const r = checkCodeownersCoverage(dir, ["examples/auth/index.js", "lib/app.js"]);
    assert.ok(!r.checked.some((c) => c.path.startsWith("examples/")), JSON.stringify(r.checked));
  });
});

describe("planted faults land on product code that can fail a test", () => {
  test("a multi-line raise and unobservable guards get no fault; a whole raise and a plain condition do", () => {
    assert.deepEqual(sitesForLine("        raise AppError(", "py"), []);
    assert.deepEqual(sitesForLine('        raise ValueError("bad")', "py").map((s) => s.operator), ["drop_throw_or_return"]);
    assert.deepEqual(sitesForLine("if TYPE_CHECKING or _LEGACY:", "py"), []);
    assert.deepEqual(sitesForLine('if __name__ == "__main__":', "py"), []);
    assert.deepEqual(sitesForLine("if (!module.parent) {", "js"), []);
    assert.deepEqual(sitesForLine("    if a and b:", "py").map((s) => s.operator), ["negate_condition"]);
  });

  test("examples, demos, samples, testdata and docs hold no fault sites", () => {
    const dir = repo({ "lib/app.js": "module.exports = 1;\n", "examples/auth/index.js": "x;\n", "docs/snippet.js": "x;\n", "testdata/a.js": "x;\n" });
    const comp = { id: "app", path: ".", language: "js", manifest: "package.json", scripts: {}, changes: 1, changeShare: 1, assessed: true } as Component;
    assert.deepEqual(sourceFiles(dir, comp), ["lib/app.js"]);
  });

  test("a Go repo with testdata/pyproject.toml isn't asked for .python-version", () => {
    const dir = repo({ "go.mod": "module example.com/tool\n\ngo 1.22\n", "go.sum": "", "main.go": "package main\n", "internal/py/testdata/pyproject.toml": '[project]\nname = "x"\n', "internal/py/testdata/x.py": "x = 1\n" });
    const profile = buildProfile(dir, dir, rubric);
    assert.ok(!profile.toolchain.missing.some((m) => /Python/.test(m)), profile.toolchain.missing.join("; "));
  });
});

describe("reports say what they mean", () => {
  test("a stored output keeps Go's --- FAIL: lines and stays bounded within 4 KB", () => {
    const fails = Array.from({ length: 16 }, (_, i) => `--- FAIL: TestCase${i} (0.01s)\n    case_test.go:${i + 1}: want ok`);
    const passing = Array.from({ length: 200 }, (_, i) => `ok  \texample.com/pkg${i}\t0.0${i % 10}s`).join("\n");
    const text = `${fails.join("\n")}\nFAIL\texample.com/cmd\t0.3s\n${passing}\nFAIL\n`;
    const kept = outputTail(text);
    assert.ok(kept.length <= 4001, `expected outputTail <= 4001 chars, got ${kept.length}`);
    for (let i = 0; i < 16; i++) assert.match(kept, new RegExp(`--- FAIL: TestCase${i} \\(`));
    // Extreme case: 40 failing tests + huge excerpt + long tail still stays <= 4 KB.
    const manyFails = Array.from({ length: 40 }, (_, i) => `--- FAIL: TestVeryLongFailureNameNumber${i}WithExtraContext (0.01s)\n    detail: ${"x".repeat(120)}`);
    const huge = `Error: root failure message\n${manyFails.join("\n")}\n${passing}\n${"z".repeat(8000)}\nFAIL\n`;
    const bounded = outputTail(huge);
    assert.ok(bounded.length <= 4001, `expected huge outputTail <= 4001 chars, got ${bounded.length}`);
  });

  test("toolchain advice names the file each pin goes in without backticking prose", () => {
    assert.equal(pinAdvice("the Rust toolchain (rust-toolchain.toml)"), "add `rust-toolchain.toml` for the Rust toolchain");
    assert.equal(pinAdvice("the pnpm version (packageManager in package.json)"), "set `packageManager` in `package.json` for the pnpm version");
    assert.equal(pinAdvice("the Bun version (packageManager or engines.bun in package.json)"), "set `packageManager` or `engines.bun` in `package.json` for the Bun version");
    assert.equal(pinAdvice("Maven (a committed Maven Wrapper, mvnw and .mvn/wrapper/maven-wrapper.properties)"), "add a committed Maven Wrapper, mvnw and .mvn/wrapper/maven-wrapper.properties for Maven");
    assert.equal(pinLocation(["the Rust toolchain (rust-toolchain.toml)"]), "rust-toolchain.toml");
    assert.equal(pinLocation(["the Bun version (packageManager or engines.bun in package.json)"]), "package.json");
    assert.equal(pinLocation(["Maven (a committed Maven Wrapper, mvnw and .mvn/wrapper/maven-wrapper.properties)"]), "mvnw");
  });

  test("a lint canary's ground is a planted lint violation, not a type error", () => {
    const ev = { result: "fail", where: "container", summary: "the lint command caught the violation", canary: { kind: "lint", file: "src/a.ts" } } as unknown as Parameters<typeof attribute>[0];
    assert.deepEqual(attribute(ev)?.grounds, [{ kind: "experiment", changed: "lint_violation", control: "the lint command passed with the line removed" }]);
  });

  test("blocked non-Level-1 checks never say Level 1 needs a clean container", () => {
    const ev = { id: "ev-1", checkId: "verify.behavioral_oracle", condition: "faults", component: "app", strength: "clean_replay", where: "disposable_vm", result: "not_run", summary: "x", blocked: "the time budget ran out" } as Evidence;
    assert.doesNotMatch(judge(ev, rubric).reason, /Level 1 needs/);
    const svc = { id: "ev-2", checkId: "service.boot_smoke", condition: "service.boot_smoke", component: "app", strength: "executed", where: "fresh_copy", result: "not_run", summary: "x", blocked: "no start command" } as Evidence;
    assert.doesNotMatch(judge(svc, rubric).reason, /Level 1 needs/);
  });

  test("the roadmap and headline explain a fault check that decided nothing on a Dockerless disposable VM", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1, test: "pass", faults: "not_run" }] });
    audit.environment.containerRuntime = null;
    audit.environment.proofEnv = { kind: "disposable_vm", id: "Cursor Cloud Agent VM", imageSource: null, detectedBy: ["CLOUD_AGENT"], network: "cut", canary: { ok: true, checks: [] }, proves: true };
    const r = reportFor(audit);
    const step = r.actions.find((a) => a.itemId === "faults:app");
    assert.ok(step, JSON.stringify(r.roadmap.items.map((i) => i.id)));
    assert.equal(step!.title, "Let planted faults decide app's tests");
    assert.match(step!.why, /^The planted-fault check that Level 2 needs decided nothing for app: /);
    assert.match(r.executive.headline, /^Level 2 couldn't be proved for app:/, r.executive.headline);
    assert.doesNotMatch(r.executive.headline, /can't yet catch wrong changes/, r.executive.headline);
  });
});
