import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { networkVerdict } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { discoverContract, makeTargets } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { evaluateSandboxSkips } from "../skill/agent-readiness/scripts/lib/emulation.ts";
import { addEvidence } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import { assumptionLines } from "../skill/agent-readiness/scripts/lib/format.ts";
import { inComponent } from "../skill/agent-readiness/scripts/lib/languages/coverage.ts";
import { importedFiles } from "../skill/agent-readiness/scripts/lib/languages/imports.ts";
import { languageOf } from "../skill/agent-readiness/scripts/lib/languages/index.ts";
import { lockedEngineGap } from "../skill/agent-readiness/scripts/lib/languages/node.ts";
import { targetFiles } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { placeholderValue } from "../skill/agent-readiness/scripts/lib/redact.ts";
import { NO_MUTANTS, groundContext, newBudget, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor, PhaseResult } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { disposeHome, scrubbedEnv } from "../skill/agent-readiness/scripts/lib/run.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { compute } from "../skill/agent-readiness/scripts/lib/seal.ts";
import { secretFindings } from "../skill/agent-readiness/scripts/lib/secrets.ts";
import { checkEmulatedDeps, checkOfflineStubs } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { extractFromMarkdown, instructionItems } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { Component, ContractCommand } from "../skill/agent-readiness/scripts/lib/types.ts";
import { isMissingPythonVenvError, rewritePythonVenvToUv } from "../skill/agent-readiness/scripts/lib/vm-bootstrap.ts";
import { loadDraft, saveDraft } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { readiness } from "../support/tools/fixture.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// Regressions for attribution, verdicts, service checks, diagnostics, and ecosystem edge cases.

const rubric = loadRubric(latestRubricVersion());
const tempDirs: string[] = [];

function repo(files: Record<string, string>, prefix = "field-batch-7-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function fakeExec(
  dir: string,
  handler: (cmd: string) => { exitCode: number | null; output: string; durationMs?: number; timedOut?: boolean },
  where: "host" | "container" = "host",
  image: string | null = null,
): Executor {
  const ex: Executor = {
    root: dir,
    where,
    strength: where === "container" ? "clean_replay" : "executed",
    image,
    imageSource: where === "container" ? "audit" : null,
    networkOff: null,
    online: () => {
      ex.networkOff = false;
      return true;
    },
    offline: () => {
      ex.networkOff = true;
      return true;
    },
    close: () => {},
    exec: async (cmd) => {
      const r = handler(cmd);
      return { exitCode: r.exitCode, output: r.output, durationMs: r.durationMs ?? 10, timedOut: r.timedOut ?? false };
    },
  };
  return ex;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("core attribution, verdicts, and execution", () => {
  test("1. per-component compPinned and grounds.toolchain scoping does not bleed across ecosystems or pinned siblings", () => {
    const dir = repo({
      "go.mod": "module example.com/app\n\ngo 1.24.0\n",
      "main.go": "package main\nfunc main() {}\n",
      "web/package.json": JSON.stringify({ name: "web", scripts: { test: "node --test" } }),
    });
    const audit = makeAudit({
      components: [
        { id: "go-app", share: 0.7 },
        { id: "web", share: 0.3 },
      ],
    });
    audit.profile!.components[0]!.path = ".";
    audit.profile!.components[0]!.language = "go";
    audit.profile!.components[1]!.path = "web";
    audit.profile!.components[1]!.language = "js";
    audit.profile!.toolchain.missing = ["the Node version for web", "the Python version"];
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      component: "web",
      condition: "commands",
      kind: "doctor",
      command: "node -v",
      cwd: "web",
      where: "host",
      strength: "executed",
      result: "pass",
      summary: "node v22.14.0",
      exitCode: 0,
      durationMs: 10,
      outputTail: "v22.14.0",
    });
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      component: "go-app",
      condition: "commands",
      kind: "doctor",
      command: "go version",
      cwd: ".",
      where: "host",
      strength: "executed",
      result: "pass",
      summary: "go1.24.0",
      exitCode: 0,
      durationMs: 10,
      outputTail: "go version go1.24.0 linux/amd64",
    });
    const ex = fakeExec(dir, () => ({ exitCode: 0, output: "" }));
    const phase: PhaseResult = {
      cmd: { id: "test:go-app", component: "go-app", kind: "test", command: "go test ./...", cwd: ".", source: "go.mod", reason: "test", timeoutSec: 60 },
      status: "fail",
      note: "test failed",
      outcome: { exitCode: 1, output: "FAIL\n", durationMs: 50, timedOut: false },
      diagnosis: { cause: "unknown", detail: "test failed" },
    };
    const ctx = groundContext(audit, ex, phase);
    assert.equal(ctx.pinned, true, "go-app pins Go in go.mod and should not inherit web's or Python's missing pin");
    assert.ok(ctx.toolchain.ok && ctx.toolchain.what.includes("go version"), `doctor lookup should pick go-app's doctor, not web's: ${JSON.stringify(ctx.toolchain)}`);
  });

  test("2. scrubbedEnv preserves USER and LOGNAME (and defaults them when unset) so set -u scripts do not crash", () => {
    const prevUser = process.env.USER;
    const prevLogname = process.env.LOGNAME;
    try {
      process.env.USER = "ci-runner";
      process.env.LOGNAME = "ci-runner";
      const withUser = scrubbedEnv();
      assert.equal(withUser.USER, "ci-runner");
      assert.equal(withUser.LOGNAME, "ci-runner");
      disposeHome(withUser);

      delete process.env.USER;
      delete process.env.LOGNAME;
      const withoutUser = scrubbedEnv();
      assert.ok(withoutUser.USER && withoutUser.USER.length > 0, "USER should default to non-empty username");
      assert.ok(withoutUser.LOGNAME && withoutUser.LOGNAME.length > 0, "LOGNAME should default to non-empty username");
      disposeHome(withoutUser);

      const inherited = scrubbedEnv({ inheritEnv: true });
      assert.ok(inherited.USER && inherited.USER.length > 0);
      assert.ok(inherited.LOGNAME && inherited.LOGNAME.length > 0);
      disposeHome(inherited);
    } finally {
      if (prevUser === undefined) delete process.env.USER;
      else process.env.USER = prevUser;
      if (prevLogname === undefined) delete process.env.LOGNAME;
      else process.env.LOGNAME = prevLogname;
    }
  });

  test("3. vm-bootstrap helpers recognize ensurepip/venv failure and strip failing python3 -m venv fallback prefix", () => {
    assert.equal(isMissingPythonVenvError("The virtual environment was not created successfully because ensurepip is not available."), true);
    assert.equal(isMissingPythonVenvError("ERROR: ResolutionImpossible: conflicting requirements"), false);

    const rewritten = rewritePythonVenvToUv("(python3 -m venv .readiness-venv || (rm -rf .readiness-venv && uv venv .readiness-venv)) && .readiness-venv/bin/pip install -e .");
    assert.ok(rewritten && !rewritten.includes("python3 -m venv"), `expected python3 -m venv prefix stripped, got: ${rewritten}`);
    assert.ok(rewritten.includes("uv venv .readiness-venv"));
  });

  test("4. networkVerdict avoids self-contradictory offline+online wording and uses command kind; deterministic online errors skip second online retry", async () => {
    const v = networkVerdict(
      { verdict: "undetermined", basis: "known_cause", detail: "network cut" },
      false,
      { verdict: "repo", basis: "known_cause", detail: "failed" },
      "a test tried to reach the network, which is off while tests run",
      [
        { network: "cut", result: "fail", cause: "network" },
        { network: "on", result: "fail", cause: "network" },
      ],
      undefined,
      "typecheck",
    );
    assert.ok(!v.detail.includes("which is off while tests run (with the network on)"), `contradictory detail: ${v.detail}`);
    assert.ok(v.detail.includes("even with the network on"), `expected non-contradictory phrasing: ${v.detail}`);
    assert.ok(v.detail.includes("type-check"), `expected typecheck wording instead of 'the tests': ${v.detail}`);

    const dir = repo({ "go.mod": "module example.com/app\n\ngo 1.24\n" });
    let runs = 0;
    const ex = fakeExec(
      dir,
      () => {
        runs++;
        return { exitCode: 1, output: "dial tcp: lookup registry.invalid: no such host\n" };
      },
      "container",
      "golang:1.24",
    );
    const contract: ContractCommand[] = [{ id: "test:app", component: "app", kind: "test", command: "go test ./...", cwd: ".", source: "go.mod", reason: "test", timeoutSec: 60 }];
    await runContract(ex, contract, { components: new Set(["app"]), budget: newBudget(10, 10), registryValues: [], reruns: ["network"] });
    assert.equal(runs, 2, "expected 1 offline run + 1 online rerun (no redundant second online retry on deterministic network error)");
  });

  test("5. Windows-only .NET solutions classify as dotnet-windows (not_assessed), .slnx is picked, and empty install commands never execute", async () => {
    const winDir = repo({
      "OpenConsole.slnx": `<Solution><Project Path="src/Terminal.vcxproj" /><Project Path="samples/Demo/Demo.csproj" /></Solution>\n`,
      "src/Terminal.vcxproj": `<Project><PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup></Project>`,
      "samples/Demo/Demo.csproj": `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>`,
    });
    const prof = buildProfile(winDir, winDir, rubric);
    assert.equal(prof.components.filter((c) => c.assessed).length, 0, "Windows-only .slnx with only sample portable csproj must have 0 assessed components");
    assert.equal(prof.components[0]?.manifest, "OpenConsole.slnx");
    assert.equal(prof.components[0]?.stack, "dotnet-windows");

    let executed = 0;
    const ex = fakeExec(winDir, () => {
      executed++;
      return { exitCode: 0, output: "" };
    });
    const res = await runContract(ex, [{ id: "install:app", component: "app", kind: "install", command: "   ", cwd: ".", source: "test", reason: "install", timeoutSec: 60 }], {
      components: new Set(["app"]),
      budget: newBudget(10, 10),
      registryValues: [],
      reruns: [],
    });
    assert.equal(executed, 0, "empty install command must never be executed");
    assert.equal(res[0]?.status, "not_run");
  });

  test("6. lockedEngineGap scopes package-lock.json engines checks to the requested component path", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*", "apps/*"], engines: { node: ">=20" } }),
      "packages/web/package.json": JSON.stringify({ name: "web", engines: { node: ">=20" } }),
      "apps/p4/package.json": JSON.stringify({ name: "p4", engines: { node: ">=24" } }),
      "package-lock.json": JSON.stringify({
        name: "root",
        lockfileVersion: 3,
        packages: {
          "": { name: "root", engines: { node: ">=20" } },
          "packages/web": { name: "web", engines: { node: ">=20" } },
          "apps/p4": { name: "p4", engines: { node: ">=24" } },
          "apps/p4/node_modules/future-pkg": { version: "1.0.0", engines: { node: ">=24" } },
        },
      }),
    });
    assert.equal(lockedEngineGap(dir, "packages/web", "22.14.0"), null, "sibling apps/p4 engines.node must not leak onto packages/web");
    assert.notEqual(lockedEngineGap(dir, "apps/p4", "22.14.0"), null, "apps/p4 itself still reports its Node 24 gap");
  });

  test("7. inComponent and importedFiles exclude child components and bound imports to comp.path", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "monorepo" }),
      "src/root.ts": "export const rootVal = 1;\n",
      "src/root.test.ts": `import { rootVal } from "./root";\nimport { durableVal } from "../packages/durable/src/session";\nexport { rootVal, durableVal };\n`,
      "packages/chord/package.json": JSON.stringify({ name: "chord" }),
      "packages/chord/src/chord.ts": "export const chordVal = 2;\n",
      "packages/chord/src/chord.test.ts": `import { chordVal } from "./chord";\nimport { durableVal } from "../../durable/src/session";\nexport { chordVal, durableVal };\n`,
      "packages/durable/package.json": JSON.stringify({ name: "durable" }),
      "packages/durable/src/session.ts": "export const durableVal = 3;\n",
    });
    assert.deepEqual(
      inComponent(["src/root.ts", "packages/chord/src/chord.ts", "packages/durable/src/session.ts"], ".", ["packages/chord", "packages/durable"]),
      ["src/root.ts"],
    );
    const chordComp: Component = { id: "chord", path: "packages/chord", language: "ts", manifest: "packages/chord/package.json", scripts: {}, changes: 1, changeShare: 0.5, assessed: true, lockfile: null };
    const chordImported = importedFiles(dir, chordComp, ["packages/chord/src/chord.test.ts"], "js");
    assert.deepEqual(chordImported, ["packages/chord/src/chord.ts"], "cross-component import to packages/durable must not be included");

    const rootComp: Component = { id: "root", path: ".", language: "ts", manifest: "package.json", scripts: {}, changes: 1, changeShare: 0.5, assessed: true, lockfile: null };
    const rootTargets = targetFiles(dir, rootComp, undefined, ["packages/chord", "packages/durable"]);
    assert.deepEqual(rootTargets, ["src/root.ts"], "root component targetFiles must exclude child component files");
  });

  test("8. compiled-language lint runs after build/test and timed-out lint does not trigger a 0ms cached retry", async () => {
    const dir = repo({ "go.mod": "module example.com/app\n\ngo 1.24\n" });
    const order: string[] = [];
    const ex = fakeExec(dir, (cmd) => {
      order.push(cmd);
      return { exitCode: 0, output: "ok example.com/app 0.01s\n" };
    });
    const profile = {
      components: [{ id: "app", path: ".", language: "go" as const, manifest: "go.mod", scripts: {}, changes: 1, changeShare: 1, assessed: true, lockfile: "go.sum" }],
    };
    const contract: ContractCommand[] = [
      { id: "lint:app", component: "app", kind: "lint", command: "golangci-lint run", cwd: ".", source: "Makefile", reason: "lint", timeoutSec: 60 },
      { id: "build:app", component: "app", kind: "build", command: "go build ./...", cwd: ".", source: "go.mod", reason: "build", timeoutSec: 60 },
      { id: "test:app", component: "app", kind: "test", command: "go test ./...", cwd: ".", source: "go.mod", reason: "test", timeoutSec: 60 },
    ];
    await runContract(ex, contract, { components: new Set(["app"]), budget: newBudget(10, 10), registryValues: [], reruns: [], profile: profile as never });
    assert.deepEqual(order, ["go build ./...", "go test ./...", "golangci-lint run"], "Go lint must run after Level 1 build and test");

    let lintRuns = 0;
    const jsEx = fakeExec(dir, (cmd) => {
      if (cmd.includes("eslint")) {
        lintRuns++;
        return { exitCode: null, output: "timed out", durationMs: 60000, timedOut: true };
      }
      return { exitCode: 0, output: "" };
    });
    await runContract(
      jsEx,
      [
        { id: "lint:web", component: "web", kind: "lint", command: "npx eslint .", cwd: ".", source: "package.json", reason: "lint", timeoutSec: 60 },
        { id: "build:web", component: "web", kind: "build", command: "npm run build", cwd: ".", source: "package.json", reason: "build", timeoutSec: 60 },
      ],
      { components: new Set(["web"]), budget: newBudget(10, 10), registryValues: [], reruns: [] },
    );
    assert.equal(lintRuns, 1, "timed-out pre-build lint must not be retried after build");
  });

  test("9. instruction extractor ignores links inside backticks, bare inline prose snippets/regexes, and does not flag ./dev build as long-running", () => {
    const md = [
      "Use `[Title](./path/to/nonexistent.md)` when linking docs.",
      "Prefer `./dev test` (not `go test`) and never run `go (build|test)` directly.",
      "You can run commands inside the venv (e.g. `uv run streamlit`, `uv run pytest`, `uv run ruff`).",
      "The `go test` command is wrapped by `./dev test`.",
      "Run `./dev build short` to compile.",
    ].join("\n\n");
    const items = extractFromMarkdown(md);
    assert.equal(items.some((i) => i.via === "link" && i.text.includes("nonexistent.md")), false, "backticked markdown link example must not be extracted as via:link");

    const runnableCommands = items.filter((i) => i.kind === "command" && !i.cue).map((i) => i.text);
    assert.equal(runnableCommands.includes("go test"), false, "bare inline `go test` prose/negated mentions must not be runnable");
    assert.equal(runnableCommands.includes("go (build|test)"), false, "regex alternation must not be runnable");
    assert.equal(runnableCommands.includes("uv run pytest"), false, "second item in `(e.g. ...)` list must be marked as example");

    const scanDir = repo({
      "AGENTS.md": "Run `./dev build short` to compile or `./dev --help` for help.\n\n```sh\n./bin/dev\n```\n",
      "dev": "#!/bin/sh\necho ok\n",
      "bin/dev": "#!/bin/sh\necho ok\n",
      "go.mod": "module example.com/app\n\ngo 1.24\n",
    });
    const scanProf = buildProfile(scanDir, scanDir, rubric);
    const scanned = instructionItems(scanDir, scanProf);
    assert.equal(scanned.find((i) => i.text === "./dev build short")?.category, "replay", "./dev build short must not be classified as long_running");
    assert.equal(scanned.find((i) => i.text === "./dev --help")?.category, "replay");
    assert.equal(scanned.find((i) => i.text === "./bin/dev")?.category, "long_running", "bare ./bin/dev remains long_running");
  });
});

describe("service checks, diagnostics, ecosystem edge cases, and report polish", () => {
  test("10. service-checks handles timed-out tests, Rust doc-test 0-tests, build.rs compile failures, and Vitest .skip tests cleanly", async () => {
    const svcTree = repo({ "src/api.ts": "export const x = 1;\n", "Cargo.toml": "[package]\nname = \"svc\"\nversion = \"0.1.0\"\n" });
    const svcClassification = {
      component: "frontend",
      path: ".",
      archetype: "service" as const,
      confidence: "high" as const,
      signals: ["next"],
      dependencies: [],
      externalApis: [{ kind: "http", name: "api.example.com", evidence: "src/api.ts" }],
      hasMigrations: false,
      hasApiSpecs: false,
    };
    const defaultPolicy = {
      emulation: { env: {}, sandboxSkipTags: [], maxSkippedOffline: 5 },
      externalApis: { mode: "stub" as const },
      boot: { enabled: false },
      migrations: { enabled: false },
    };
    const timedOut = checkOfflineStubs({
      classification: svcClassification as never,
      policy: defaultPolicy as never,
      tree: svcTree,
      files: ["src/api.ts"],
      networkOff: true,
      offlineTestPassed: false,
      offlineTestOutput: "test timed out",
      offlineTestTimedOut: true,
    });
    assert.equal(timedOut.outcome, "undetermined", "timed-out test must not be marked not_met for offline_stubs");

    const buildRsFail = checkOfflineStubs({
      classification: { ...svcClassification, component: "codex-rs" } as never,
      policy: defaultPolicy as never,
      tree: svcTree,
      files: ["src/api.ts"],
      networkOff: true,
      offlineTestPassed: false,
      offlineTestOutput: "error: failed to run custom build command for `codex-core`\nerror: could not compile `codex-core`",
      offlineTestCompileFailed: true,
    });
    assert.equal(buildRsFail.outcome, "undetermined", "Rust build.rs compile failure must not mark offline_stubs not_met");

    const rustDocZero = await checkEmulatedDeps({
      classification: { ...svcClassification, component: "svc", backingStores: [{ kind: "postgres", evidence: "docker-compose.yml" }] } as never,
      policy: defaultPolicy as never,
      tree: svcTree,
      testFiles: ["tests/api.rs"],
      networkOff: true,
      hasEmulatedDeps: true,
      runOnce: async () => ({
        exitCode: 0,
        output: "running 18 tests\ntest result: ok. 18 passed; 0 failed; 0 ignored\nDoc-tests svc\nrunning 0 tests\ntest result: ok. 0 passed; 0 failed; 0 ignored\n",
        durationMs: 100,
        timedOut: false,
      }),
      resetDeps: () => ({ ok: true }),
    });
    assert.notEqual(rustDocZero.outcome, "not_met", `Cargo doc-tests running 0 tests after 18 passing tests must not fail emulated_deps: ${rustDocZero.summary}`);

    const vitestSkip = evaluateSandboxSkips({
      output: "Test Files  120 passed (120)\n     Tests  3500 passed | 12 skipped (3512)\n",
      hasDependencies: false,
      policy: { sandboxSkipTags: [], maxSkippedOffline: 5 },
      tree: svcTree,
      testFiles: [],
    });
    assert.equal(vitestSkip.ok, true, "12/3512 (<5%) ordinary Vitest .skip tests without external deps must not be flagged as excessive");
  });

  test("11. diagnostics skip Cargo build-failed boilerplate, detect ty diagnostics, and classify npm EBADENGINE as missing_tool", () => {
    const cargoOut = "error[E0433]: failed to resolve: use of undeclared crate `foo`\n  --> src/lib.rs:4:5\nwarning: build failed, waiting for other jobs to finish...\n";
    const dCargo = diagnose(cargoOut, false, "build");
    assert.ok(dCargo.detail.includes("error[E0433]"), `expected real Cargo error in detail, got: ${dCargo.detail}`);
    assert.ok(!dCargo.detail.includes("waiting for other jobs"), `expected boilerplate skipped, got: ${dCargo.detail}`);

    const tyOut = "error[unresolved-import]: Cannot resolve imported module `missing_pkg`\n --> src/app.py:2:8\n";
    const dTy = diagnose(tyOut, false, "typecheck");
    assert.ok(dTy.detail.includes("error[unresolved-import]"), `expected ty diagnostic extracted, got: ${dTy.detail}`);

    const npmOut = "npm warn EBADENGINE Unsupported engine { package: 'app@1.0.0', required: { node: '>=20', npm: '>=11' }, current: { node: 'v22.14.0', npm: '10.9.2' } }\nnpm error code EUSAGE\n";
    const dNpm = diagnose(npmOut, false, "install");
    assert.equal(dNpm.cause, "missing_tool", `expected missing_tool for npm EBADENGINE, got: ${JSON.stringify(dNpm)}`);
  });

  test("12. ecosystem edge cases: Rust compileProbe without Cargo.lock, Python unittest without tests/__init__.py, Go pkg/ submodule, Makefile ## targets, schedule-only CI skip, and secret FP reductions", () => {
    const rustNoLock = repo({ "Cargo.toml": "[package]\nname = \"lib\"\nversion = \"0.1.0\"\n" });
    const rustComp: Component = { id: "lib", path: ".", language: "rust", manifest: "Cargo.toml", scripts: {}, changes: 1, changeShare: 1, assessed: true, lockfile: null };
    const probe = languageOf("rust")!.mutation!.compileProbe!(rustComp, { contract: [], root: rustNoLock });
    assert.ok(probe && !probe.command.includes("--locked"), `compileProbe without Cargo.lock must omit --locked, got: ${probe?.command}`);

    const pyDir = repo({
      "pyproject.toml": `[project]\nname = "zed-helper"\nversion = "0.1.0"\n[tool.setuptools]\npackage-dir = {"" = "src"}\n`,
      "src/helper.py": "def add(a, b):\n    return a + b\n",
      "tests/test_helper.py": "import unittest\nfrom helper import add\nclass T(unittest.TestCase):\n    def test_add(self):\n        self.assertEqual(add(1, 2), 3)\n",
    });
    const pyProf = buildProfile(pyDir, pyDir, rubric);
    const pyContract = discoverContract(pyProf, pyDir, rubric, []);
    const pyTest = pyContract.find((c) => c.kind === "test");
    assert.ok(pyTest && pyTest.command.includes("unittest discover") && !pyTest.command.includes("-t ."), `expected unittest discover without -t ., got: ${pyTest?.command}`);
    const pyComp = pyProf.components[0]!;
    const pyImp = importedFiles(pyDir, pyComp, ["tests/test_helper.py"], "py");
    assert.deepEqual(pyImp, ["src/helper.py"], "Python imports must respect [tool.setuptools] package-dir");

    const goSubDir = repo({
      "go.mod": "module example.com/tidb\n\ngo 1.24\n",
      "main.go": "package main\nfunc main() {}\n",
      "pkg/parser/go.mod": "module example.com/tidb/pkg/parser\n\ngo 1.24\n",
      "pkg/parser/parser.go": "package parser\n",
      "Makefile": "ut: ## Run unit tests\n\tgo test ./...\n",
    });
    const goProf = buildProfile(goSubDir, goSubDir, rubric);
    assert.ok(goProf.components.some((c) => c.path === "pkg/parser" && c.assessed), "pkg/parser/go.mod must be discovered as an assessed Go submodule");

    const schedDir = repo({
      "pyproject.toml": "[project]\nname = \"pkg\"\nversion = \"0.1.0\"\n",
      "tests/test_a.py": "def test_a(): assert True\n",
      ".github/workflows/cron.yml": "on:\n  schedule:\n    - cron: '0 0 * * *'\njobs:\n  nightly:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pytest --nightly-slow\n",
      ".github/workflows/ci.yml": "on: [push, pull_request]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: pytest testing\n",
    });
    const schedProf = buildProfile(schedDir, schedDir, rubric);
    const schedContract = discoverContract(schedProf, schedDir, rubric, []);
    const schedTest = schedContract.find((c) => c.kind === "test")?.command ?? "";
    assert.match(schedTest, /pytest testing/, `expected push/PR pytest testing, got: ${schedTest}`);
    assert.ok(!schedTest.includes("--nightly-slow"), `schedule-only cron job must not be chosen: ${schedTest}`);

    assert.equal(placeholderValue("token", "userMessageText"), true);
    assert.equal(placeholderValue("token", "movement-drawer"), true);
    assert.equal(placeholderValue("apiKey", "API-Schlüssel"), true);
    const gcpFixture = JSON.stringify({
      type: "service_account",
      client_email: "test@email.com",
      token_uri: "http://oauth:5000/token",
      private_key: "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDummyKeyData1234567890\n-----END PRIVATE KEY-----\n",
    });
    const findings = secretFindings("br/compatibility/credentials/application_default_credentials.json", gcpFixture, null, ["private_key"]);
    assert.ok(findings.every((f) => !f.blocking), "synthetic GCP service-account fixture must not be blocking");
  });

  test("13. report wording & polish: inconclusive faults wording, nextLine grammar, L3 owner label, single-tool bootstrap formatting, roadmap 65% & Step 3 wording, and deduplicated dotnet-windows boilerplate", () => {
    const audit = makeAudit({
      components: [{ id: "serde", share: 1, test: "pass", lint: "pass", faults: "not_run" }],
      lockfile: "none",
    });
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      component: "serde",
      condition: "lockfile",
      command: "cargo test --locked",
      cwd: ".",
      where: "container",
      image: "rust:1.85",
      strength: "clean_replay",
      result: "fail",
      summary: "no Cargo.lock",
      exitCode: 1,
      durationMs: 10,
      outputTail: "missing Cargo.lock",
      attribution: { verdict: "repo", basis: "known_cause", detail: "no Cargo.lock" },
    });
    // Replace faults evidence with an inconclusive run (has evidence, result not_run -> state unknown)
    audit.evidence = audit.evidence.filter((e) => e.condition !== "faults");
    addEvidence(audit, {
      checkId: "verify.behavioral_oracle",
      component: "serde",
      condition: "faults",
      command: "cargo test",
      cwd: ".",
      where: "container",
      image: "rust:1.85",
      strength: "clean_replay",
      result: "not_run",
      summary: "inconclusive (10/14 caught)",
      exitCode: 0,
      durationMs: 10,
      outputTail: "",
    });
    const report = reportFor(audit);
    assert.ok(!report.executive.headline.includes("planted faults couldn't run on this machine"), `headline should say inconclusive, got: ${report.executive.headline}`);
    assert.ok(report.executive.headline.includes("planted faults were inconclusive"), `headline: ${report.executive.headline}`);
    assert.ok(!report.executive.nextLine.includes("serde a frozen install"), `nextLine grammar glitch: ${report.executive.nextLine}`);
    assert.ok(report.executive.nextLine.includes("a frozen install reproduces the lockfile for serde"), `nextLine: ${report.executive.nextLine}`);

    const comp = compute(audit, rubric, [], null);
    const rm = updateRoadmap(null, {
      audit,
      rubric,
      components: audit.profile!.components,
      states: comp.states,
      active: comp.active,
      outcomes: null,
    }).roadmap;
    const faultPlan = rm.items.find((i) => i.id === "faults:serde");
    assert.ok(faultPlan, "expected faults roadmap item");
    assert.ok(faultPlan.doneWhen.includes("65%"), `expected 65% aligned with 2027-01 strongRate, got: ${faultPlan.doneWhen}`);
    assert.ok(faultPlan.steps.every((s) => !s.detail.includes("For the files named here,")), `expected no dangling 'For the files named here': ${JSON.stringify(faultPlan.steps)}`);

    // 13b: L3 capReason label under 2027-01 scored-0.3
    const l2Audit = makeAudit({
      components: [{ id: "app", share: 1, test: "pass", lint: "pass", faults: "pass" }],
      lockfile: "pass",
    });
    const l2Report = reportFor(l2Audit);
    assert.ok(l2Report.maturity.capReasons.every((r) => r.label !== "agent PRs meet the team's targets"), `stale L3 label leaked: ${JSON.stringify(l2Report.maturity.capReasons)}`);

    // 13c: Single-tool Cloud Environment setup has no double parenthetical
    const bootAudit = makeAudit({ components: [{ id: "app", share: 1, test: "pass" }] });
    bootAudit.environment.bootstrappedTools = [{ tool: "uv", durationMs: 2000, reason: "needed by pyproject.toml", setupHint: "preinstall uv" }];
    const bootLines = assumptionLines(reportFor(bootAudit)) ?? [];
    const cloudLine = bootLines.find((l) => l.label === "Cloud Environment setup");
    assert.ok(cloudLine && !cloudLine.text.includes(") ("), `double parenthetical in single-tool setup: ${cloudLine?.text}`);

    // 13d: Repeated dotnet-windows boilerplate is deduplicated in coverageLine
    const winReason = "it needs Windows, since it targets .NET Framework or Windows (net48, a -windows framework, Windows Forms, WPF, classic ASP.NET or packages.config), and the audit's containers run Linux, so it's blocked on this machine rather than broken";
    const winAudit = makeAudit({
      components: [
        { id: "win-a", share: 0.6, assessed: false },
        { id: "win-b", share: 0.4, assessed: false },
      ],
    });
    winAudit.profile!.components[0]!.notAssessedReason = winReason;
    winAudit.profile!.components[1]!.notAssessedReason = winReason;
    const winReport = reportFor(winAudit);
    const occurrences = winReport.executive.coverage.split("targets .NET Framework or Windows").length - 1;
    assert.equal(occurrences, 1, `expected deduplicated dotnet-windows reason once, got ${occurrences}: ${winReport.executive.coverage}`);
  });
});

describe("venv bootstrap, subset replay, EBADENGINE, and ecosystem edge-case regressions", () => {
  test("rewritePythonVenvToUv strips python.ts's real nested-paren makeVenv prefix and retry-failed bootstrapNote is accurate", async () => {
    const pyDir = repo({
      "pyproject.toml": `[project]\nname = "demo"\nversion = "0.1.0"\ndependencies = ["requests"]\n`,
      "tests/test_demo.py": "def test_ok(): assert True\n",
    });
    const prof = buildProfile(pyDir, pyDir, rubric);
    const contract = discoverContract(prof, pyDir, rubric, []);
    const installCmd = contract.find((c) => c.kind === "install")?.command ?? "";
    assert.ok(installCmd.includes("python3 -m venv"), `expected real makeVenv command, got: ${installCmd}`);
    assert.ok(installCmd.includes("uv venv"), `expected uv venv fallback inside makeVenv, got: ${installCmd}`);

    const rewritten = rewritePythonVenvToUv(installCmd);
    assert.ok(rewritten, "rewritePythonVenvToUv must handle nested-paren makeVenv");
    assert.ok(!rewritten.includes("python3 -m venv"), `must strip failing python3 -m venv prefix: ${rewritten}`);
    assert.ok(rewritten.includes("uv venv"), `must retain uv venv branch: ${rewritten}`);
    assert.ok(rewritten.includes("/bin/pip install"), `must retain downstream pip install: ${rewritten}`);

    // Verify failed-retry bootstrapNote marks "(retry failed)" when post-bootstrap retry fails for a real pip error.
    const installCmds: string[] = [];
    const ex = fakeExec(pyDir, (cmd) => {
      if (cmd.includes("/bin/pip install")) {
        installCmds.push(cmd);
        if (installCmds.length === 1) return { exitCode: 1, output: "The virtual environment was not created successfully because ensurepip is not available.\n" };
        assert.ok(!cmd.includes("python3 -m venv"), `retried command must not run python3 -m venv: ${cmd}`);
        return { exitCode: 1, output: "ERROR: ResolutionImpossible: conflicting requirements\n" };
      }
      return { exitCode: 0, output: "v22.0.0\n" };
    });
    const fakeBoot = {
      recoverCommandFailure: async (_ex: Executor, cmd: ContractCommand) => ({
        retryCommand: rewritePythonVenvToUv(cmd.command) ?? cmd.command,
        note: "bootstrapped uv for python3-venv",
        preserveOriginalOnFailure: true,
      }),
    };
    const [res] = await runContract(
      ex,
      [{ id: "install:demo", component: "demo", kind: "install", command: installCmd, cwd: ".", source: "pyproject.toml", reason: "install", timeoutSec: 60 }],
      { components: new Set(["demo"]), budget: newBudget(5, 10), registryValues: [], reruns: [], vmBootstrap: fakeBoot as never },
    );
    assert.equal(installCmds.length, 2);
    assert.match(res.outcome?.output ?? "", /ResolutionImpossible/);
    assert.match(res.note, /\(retry failed\)/, `failed retry note must not read as recovered: ${res.note}`);
  });

  test("--component subset replay never supersedes shared '*' install needed by sibling components; non-subset supersedes only blocked '*' rows", () => {
    const dir = repo(
      {
        "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["apps/*"] }, null, 2),
        "package-lock.json": JSON.stringify(
          {
            name: "mono",
            version: "1.0.0",
            lockfileVersion: 3,
            requires: true,
            packages: {
              "": { name: "mono", workspaces: ["apps/*"] },
              "apps/web": { name: "web", version: "1.0.0" },
              "apps/api": { name: "api", version: "1.0.0" },
              "node_modules/web": { resolved: "apps/web", link: true },
              "node_modules/api": { resolved: "apps/api", link: true },
            },
          },
          null,
          2,
        ),
        "apps/web/package.json": JSON.stringify({ name: "web", version: "1.0.0", type: "module", scripts: { test: "node --test test/web.test.js" } }, null, 2),
        "apps/web/test/web.test.js": `import test from "node:test";\ntest("web", () => {});\n`,
        "apps/api/package.json": JSON.stringify({ name: "api", version: "1.0.0", type: "module", scripts: { test: "node --test test/api.test.js" } }, null, 2),
        "apps/api/test/api.test.js": `import test from "node:test";\ntest("api", () => {});\n`,
      },
      "field-batch-7-subset-",
    );
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
    execFileSync("git", ["add", "."], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    const HOST = { SA_READINESS_ALLOW_HOST: "1" };
    assert.equal(readiness(dir, ["init", "--tier", "local-exec"], HOST).code, 0);
    assert.equal(readiness(dir, ["scan"], HOST).code, 0);

    // Full replay records shared `*` install for both `web` and `api`. Promote the passing `*` row
    // to container/clean_replay (mirroring a Docker run) so componentStates evaluates `met`.
    const full = readiness(dir, ["replay", "--runtime", "none", "--no-mutants", "--no-instructions"], HOST);
    assert.equal(full.code, 0, full.out);
    const fullDraft = loadDraft(dir);
    const starEv = fullDraft.audit.evidence.find((e) => !e.supersededBy && e.kind === "install" && e.component === "*" && e.result === "pass");
    assert.ok(starEv, "expected passing repo-wide '*' install evidence after full replay");
    starEv.where = "container";
    starEv.strength = "clean_replay";
    saveDraft(fullDraft.paths, fullDraft.audit);
    assert.equal(componentStates(fullDraft.audit, rubric, "web")["clean.install"].state, "met");
    assert.equal(componentStates(fullDraft.audit, rubric, "api")["clean.install"].state, "met");

    // Subset replay (`--component web`) must NOT supersede the shared `*` install that `api` relies on.
    const subset = readiness(dir, ["replay", "--component", "web", "--runtime", "none", "--no-mutants", "--no-instructions"], HOST);
    assert.equal(subset.code, 0, subset.out);
    const { audit: afterSubset } = loadDraft(dir);
    assert.equal(afterSubset.evidence.find((e) => e.id === starEv.id)?.supersededBy, undefined, "shared '*' install must stay active after subset replay");
    assert.equal(
      componentStates(afterSubset, rubric, "api")["clean.install"].state,
      "met",
      "sibling api must retain clean.install: met after --component web subset replay",
    );

    // Once the remaining assessed component (`api`) also runs its own install, every assessed
    // component has active component-scoped install evidence, so a stale blocked `*` row IS superseded.
    const starInstallId = fullDraft.audit.contract.find((c) => c.kind === "install" && c.component === "*")!.id;
    const blockedDraft = loadDraft(dir);
    for (const e of blockedDraft.audit.evidence) {
      if (e.kind === "install" && e.component === "*") e.supersededBy = "ev-old";
    }
    const blockedEv = addEvidence(blockedDraft.audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      kind: "install",
      component: "*",
      contractId: starInstallId,
      command: "npm ci",
      cwd: ".",
      where: "fresh_copy",
      strength: "executed",
      result: "blocked",
      blocked: "python3-venv is not installed on this machine",
      summary: "blocked",
    });
    saveDraft(blockedDraft.paths, blockedDraft.audit);
    const subsetApi = readiness(dir, ["replay", "--component", "api", "--runtime", "none", "--no-mutants", "--no-instructions"], HOST);
    assert.equal(subsetApi.code, 0, subsetApi.out);
    const { audit: afterBoth } = loadDraft(dir);
    const staleBlocked = afterBoth.evidence.find((e) => e.id === blockedEv.id);
    assert.ok(staleBlocked?.supersededBy, "stale blocked `*` install must be superseded once all assessed components have own install evidence");
    assert.equal(afterBoth.evidence.find((e) => !e.supersededBy && e.kind === "install" && e.component === "web")?.result, "pass");
    assert.equal(afterBoth.evidence.find((e) => !e.supersededBy && e.kind === "install" && e.component === "api")?.result, "pass");

    // Non-subset replay with a prior non-blocked failing `*` install + passing own install:
    // the non-blocked failing `*` row must NOT be superseded so `score.ts:370-372` semantics hold.
    const failDir = repo(
      {
        "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["apps/*"] }, null, 2),
        "package-lock.json": JSON.stringify(
          {
            name: "root",
            version: "1.0.0",
            lockfileVersion: 3,
            requires: true,
            packages: {
              "": { name: "root", workspaces: ["apps/*"] },
              "apps/web": { name: "web", version: "1.0.0" },
              "apps/api": { name: "api", version: "1.0.0" },
              "node_modules/web": { resolved: "apps/web", link: true },
              "node_modules/api": { resolved: "apps/api", link: true },
            },
          },
          null,
          2,
        ),
        "apps/web/package.json": JSON.stringify({ name: "web", version: "1.0.0", type: "module", scripts: { test: "node --test test/web.test.js" } }, null, 2),
        "apps/web/package-lock.json": JSON.stringify({ name: "web", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "web", version: "1.0.0" } } }, null, 2),
        "apps/web/test/web.test.js": `import test from "node:test";\ntest("web", () => {});\n`,
        "apps/api/package.json": JSON.stringify({ name: "api", version: "1.0.0", type: "module", scripts: { test: "node --test test/api.test.js" } }, null, 2),
        "apps/api/test/api.test.js": `import test from "node:test";\ntest("api", () => {});\n`,
      },
      "field-batch-7-nonsubset-",
    );
    execFileSync("git", ["init", "-q"], { cwd: failDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: failDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: failDir });
    execFileSync("git", ["add", "."], { cwd: failDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: failDir });

    assert.equal(readiness(failDir, ["init", "--tier", "local-exec"], HOST).code, 0);
    assert.equal(readiness(failDir, ["scan"], HOST).code, 0);
    const failDraft = loadDraft(failDir);
    const repoInstallCmd = failDraft.audit.contract.find((c) => c.kind === "install" && c.component === "*")!;
    repoInstallCmd.command = "exit 1";
    // Add a component-scoped passing install for `web` (mirroring a polyglot monorepo like superset)
    // so `passedOwnInstalls.size > 0` triggers the per-component expansion branch on non-subset replay.
    failDraft.audit.contract.push({
      id: "cmd-web-install",
      component: "web",
      kind: "install",
      command: "npm ci",
      cwd: "apps/web",
      source: "apps/web/package-lock.json",
      reason: "install web",
      timeoutSec: 60,
    });
    const priorFailedStar = addEvidence(failDraft.audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      kind: "install",
      component: "*",
      contractId: repoInstallCmd.id,
      command: "exit 1",
      cwd: ".",
      where: "container",
      strength: "clean_replay",
      result: "fail",
      summary: "repo install failed in repo",
      attribution: { verdict: "repo", basis: "known_cause", detail: "lockfile out of sync" },
    });
    const priorBlockedStar = addEvidence(failDraft.audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      kind: "install",
      component: "*",
      contractId: repoInstallCmd.id,
      command: "exit 1",
      cwd: ".",
      where: "fresh_copy",
      strength: "executed",
      result: "blocked",
      blocked: "python3-venv is not installed on this machine",
      summary: "blocked",
    });
    // Keep both active to verify non-subset supersedes ONLY blocked `*` rows, not failed `*` rows.
    priorFailedStar.supersededBy = undefined;
    saveDraft(failDraft.paths, failDraft.audit);
    const fullFail = readiness(failDir, ["replay", "--runtime", "none", "--no-mutants", "--no-instructions"], HOST);
    assert.equal(fullFail.code, 0, fullFail.out);
    const { audit: afterFail } = loadDraft(failDir);
    assert.equal(afterFail.evidence.find((e) => e.id === priorFailedStar.id)?.supersededBy, undefined, "non-blocked failed '*' install must NOT be superseded on non-subset replay");
    assert.ok(afterFail.evidence.find((e) => e.id === priorBlockedStar.id)?.supersededBy, "blocked '*' install MUST be superseded on non-subset replay");
  });

  test("EBADENGINE gates Node arm on nodeMajorOlder, reports npm when npm is older, and ignores upper-bound `<` ranges", () => {
    const npmOlderOut =
      "npm warn EBADENGINE Unsupported engine { package: 'app@1.0.0', required: { node: '>=20', npm: '>=11' }, current: { node: 'v22.14.0', npm: '10.9.2' } }\nnpm error code EUSAGE\n";
    const dNpm = diagnose(npmOlderOut, false, "install");
    assert.equal(dNpm.cause, "missing_tool");
    assert.equal(dNpm.detail, "npm >=11 is not installed", `must blame npm >=11 when Node 22 satisfies >=20, got: ${dNpm.detail}`);

    const upperBoundOut =
      "npm warn EBADENGINE Unsupported engine { package: 'app@1.0.0', required: { node: '>=20', npm: '<11' }, current: { node: 'v22.14.0', npm: '10.9.2' } }\nnpm error code EUSAGE\nnpm error Missing: foo@1.0.0 from lock file\n";
    const dUpper = diagnose(upperBoundOut, false, "install");
    assert.notEqual(dUpper.cause, "missing_tool", `upper-bound '<11' must not trigger npmMajorOlder, got: ${JSON.stringify(dUpper)}`);
  });

  test("missingPinAppliesTo matches real nodePins() messages with trailing parenthetical", () => {
    const dir = repo({
      "apps/api/.nvmrc": "22.14.0\n",
      "apps/api/package.json": JSON.stringify({ name: "api", scripts: { test: "node --test" } }),
      "apps/web/package.json": JSON.stringify({ name: "web", scripts: { test: "node --test" } }),
    });
    const audit = makeAudit({
      components: [
        { id: "api", share: 0.5, test: "pass" },
        { id: "web", share: 0.5, test: "pass" },
      ],
      toolchainPinned: false,
    });
    audit.profile!.components[0] = { ...audit.profile!.components[0]!, path: "apps/api", language: "ts", manifest: "apps/api/package.json" };
    audit.profile!.components[1] = { ...audit.profile!.components[1]!, path: "apps/web", language: "ts", manifest: "apps/web/package.json" };
    audit.profile!.toolchain = {
      pinned: false,
      files: ["apps/api/.nvmrc"],
      missing: [
        "the Node version for web (.nvmrc or engines.node)",
        "the pnpm version for web (packageManager in package.json)",
      ],
    };
    const ex = fakeExec(dir, () => ({ exitCode: 0, output: "" }));
    const apiPhase: PhaseResult = {
      cmd: { id: "test:api", component: "api", kind: "test", command: "npm test", cwd: "apps/api", source: "apps/api/package.json", reason: "test", timeoutSec: 60 },
      status: "fail",
      note: "failed",
      outcome: { exitCode: 1, output: "FAIL\n", durationMs: 20, timedOut: false },
      diagnosis: { cause: "unknown", detail: "test failed" },
    };
    const webPhase: PhaseResult = { ...apiPhase, cmd: { ...apiPhase.cmd, id: "test:web", component: "web", cwd: "apps/web" } };
    assert.equal(groundContext(audit, ex, apiPhase).pinned, true, "pinned sibling api must stay pinned when only web lacks Node/pnpm pins");
    assert.equal(groundContext(audit, ex, webPhase).pinned, false, "unpinned web must remain unpinned");
  });

  test("imperative 'Run the `npm test` command' stays verified, bin/dev web is long_running, shell (a || b) is not regex alternation, and Make ::= is not a target", () => {
    const md = [
      "Run the `npm test` command before committing.",
      "Use the `pnpm lint` tool to lint everything.",
      "The `go test` command is wrapped by `./dev test`.",
      "Run `(cd web || exit 1)` if needed.",
      "Never run `go (build|test)` directly.",
    ].join("\n\n");
    const items = extractFromMarkdown(md);
    const npmTest = items.find((i) => i.text === "npm test");
    const pnpmLint = items.find((i) => i.text === "pnpm lint");
    const goTest = items.find((i) => i.text === "go test");
    const goRegex = items.find((i) => i.text === "go (build|test)");
    assert.ok(npmTest && !npmTest.cue, `Run the \`npm test\` command must stay verified (un-cued), got: ${JSON.stringify(npmTest)}`);
    assert.ok(pnpmLint && !pnpmLint.cue, `Use the \`pnpm lint\` tool must stay verified (un-cued), got: ${JSON.stringify(pnpmLint)}`);
    assert.equal(goTest?.cue, "example", "non-imperative 'The `go test` command' must stay cue:example");
    assert.equal(goRegex?.cue, "example", "regex alternation `go (build|test)` must stay cue:example");
    const subshell = items.find((i) => i.text === "(cd web || exit 1)");
    assert.notEqual(subshell?.cue, "example", "shell (a || b) must not be classified as regex alternation example");

    const devDir = repo({
      "AGENTS.md": "```sh\nbin/dev web\nbundle exec bin/dev web\n./dev build short\n./dev test\n```\n",
      "bin/dev": "#!/bin/sh\necho serve\n",
      "dev": "#!/bin/sh\necho build\n",
      "go.mod": "module example.com/app\n\ngo 1.24\n",
    });
    const devProf = buildProfile(devDir, devDir, rubric);
    const devItems = instructionItems(devDir, devProf);
    assert.equal(devItems.find((i) => i.text === "bin/dev web")?.category, "long_running", "bin/dev web must be long_running");
    assert.equal(devItems.find((i) => i.text === "bundle exec bin/dev web")?.category, "long_running", "bundle exec bin/dev web must be long_running");
    assert.equal(devItems.find((i) => i.text === "./dev build short")?.category, "replay", "./dev build short must stay replay");
    assert.equal(devItems.find((i) => i.text === "./dev test")?.category, "replay", "./dev test must stay replay");

    const targets = makeTargets("FOO ::= bar\nBAZ :::= qux\nSIMPLE := 1\nut: ## run tests\n\tgo test ./...\ndbl:: dep\n\techo ok\n");
    assert.deepEqual(targets, ["ut", "dbl"], "GNU Make ::= and :::= assignments must not be parsed as targets");
  });

  test("dotnet tools/ stays portable, --no-mutants is not labeled inconclusive, and setuptoolsPackageDirs does not cross TOML sections", () => {
    // WPF app + portable src/Tools/Gen/Gen.csproj in solution stays assessed (not dotnet-windows).
    const dotnetDir = repo({
      "App.sln":
        'Project("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "WpfApp", "src\\WpfApp\\WpfApp.csproj", "{1}"\nEndProject\nProject("{FAE04EC0-301F-11D3-BF4B-00C04F79EFBC}") = "Gen", "src\\Tools\\Gen\\Gen.csproj", "{2}"\nEndProject\n',
      "src/WpfApp/WpfApp.csproj": `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0-windows</TargetFramework><UseWPF>true</UseWPF></PropertyGroup></Project>`,
      "src/Tools/Gen/Gen.csproj": `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>`,
    });
    const dotnetProf = buildProfile(dotnetDir, dotnetDir, rubric);
    assert.ok(dotnetProf.components.some((c) => c.assessed), "WPF solution with portable src/Tools/Gen project must remain assessed");

    // --no-mutants skipped faults must not be labeled 'planted faults were inconclusive'.
    const noMutAudit = makeAudit({
      components: [{ id: "app", share: 1, test: "pass", lint: "pass", faults: "not_run" }],
      lockfile: "fail",
    });
    noMutAudit.evidence = noMutAudit.evidence.filter((e) => e.condition !== "faults");
    addEvidence(noMutAudit, {
      checkId: "verify.behavioral_oracle",
      component: "app",
      condition: "faults",
      where: "container",
      strength: "clean_replay",
      result: "not_run",
      summary: NO_MUTANTS,
      skipped: "--no-mutants",
    });
    const noMutReport = reportFor(noMutAudit);
    assert.ok(!noMutReport.executive.headline.includes("were inconclusive"), `--no-mutants must not say inconclusive: ${noMutReport.executive.headline}`);
    assert.ok(noMutReport.executive.headline.includes("planted faults were skipped"), `expected 'planted faults were skipped', got: ${noMutReport.executive.headline}`);

    // setuptoolsPackageDirs inline regex must not cross TOML [section] headers.
    const tomlDir = repo({
      "pyproject.toml": `[project]\nname = "pkg"\nversion = "0.1.0"\n\n[tool.setuptools]\nzip-safe = false\n\n[tool.other]\npackage-dir = {"" = "wrong"}\n`,
      "wrong/helper.py": "def add(a, b): return a + b\n",
      "tests/test_helper.py": "from helper import add\ndef test_add(): assert add(1, 2) == 3\n",
    });
    const tomlComp: Component = { id: "pkg", path: ".", language: "py", manifest: "pyproject.toml", scripts: {}, changes: 1, changeShare: 1, assessed: true, lockfile: null };
    assert.deepEqual(importedFiles(tomlDir, tomlComp, ["tests/test_helper.py"], "py"), [], "setuptools inline regex must not bleed across TOML section headers");
  });
});
