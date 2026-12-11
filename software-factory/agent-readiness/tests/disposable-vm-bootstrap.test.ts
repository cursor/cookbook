import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { addEvidence } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import { assumptionLines } from "../skill/agent-readiness/scripts/lib/format.ts";
import { reproOf } from "../skill/agent-readiness/scripts/lib/model.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { newBudget, runContract, vmExecutor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { seal, verifySeal } from "../skill/agent-readiness/scripts/lib/seal.ts";
import type { RunOutcome } from "../skill/agent-readiness/scripts/lib/run.ts";
import type { BootstrappedTool, ContractCommand, Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import {
  AUTO_BOOTSTRAP_ENV,
  DisposableVmBootstrapper,
  componentNeedsUv,
  isAutoBootstrapEnabled,
  isMissingPythonVenvError,
  isMissingUvError,
  outdatedRustReason,
  rewritePythonVenvToUv,
} from "../skill/agent-readiness/scripts/lib/vm-bootstrap.ts";
import { initAudit } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const rubric = loadRubric(latestRubricVersion());
const tempDirs: string[] = [];

function makeTempDir(prefix = "vm-bootstrap-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRepoFiles(files: Record<string, string>, prefix = "vm-bootstrap-repo-"): string {
  const dir = makeTempDir(prefix);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

interface MockExecutorState {
  env: Record<string, string>;
  prependedPaths: string[];
  executed: { command: string; cwd: string; env: Record<string, string>; networkOff: boolean | null }[];
  onlineToggles: number;
  offlineToggles: number;
}

function makeMockExecutor(
  opts: {
    where?: Executor["where"];
    strength?: Executor["strength"];
    allowSudo?: boolean;
    root?: string;
    homeDir?: string;
    handler: (command: string, state: MockExecutorState, ex: Executor, env: Record<string, string>) => RunOutcome;
  },
): { ex: Executor; state: MockExecutorState } {
  const root = opts.root ?? makeTempDir("vm-root-");
  const homeDir = opts.homeDir ?? makeTempDir("vm-home-");
  const scopedEnvs: { vars: Record<string, string>; appliesTo: (cwd: string, command: string) => boolean }[] = [];
  const state: MockExecutorState = {
    env: { PATH: "/usr/bin:/bin" },
    prependedPaths: [],
    executed: [],
    onlineToggles: 0,
    offlineToggles: 0,
  };
  const ex: Executor = {
    where: opts.where ?? "disposable_vm",
    strength: opts.strength ?? "clean_replay",
    image: null,
    imageSource: null,
    root,
    homeDir,
    allowSudo: opts.allowSudo ?? false,
    networkOff: null,
    exec: async (command, cwd, _timeoutSec, execOpts) => {
      let mergedEnv: Record<string, string> = { ...state.env };
      for (const s of scopedEnvs) {
        if (s.appliesTo(cwd, command)) mergedEnv = { ...mergedEnv, ...s.vars };
      }
      if (execOpts?.env) mergedEnv = { ...mergedEnv, ...execOpts.env };
      state.executed.push({ command, cwd, env: mergedEnv, networkOff: ex.networkOff });
      return opts.handler(command, state, ex, mergedEnv);
    },
    offline: () => {
      state.offlineToggles++;
      ex.networkOff = true;
      return true;
    },
    online: () => {
      state.onlineToggles++;
      ex.networkOff = false;
      return true;
    },
    close: () => {},
    setEnv: (vars) => {
      Object.assign(state.env, vars);
    },
    setScopedEnv: (vars, appliesTo) => {
      scopedEnvs.push({ vars, appliesTo });
    },
    prependPath: (dir) => {
      state.prependedPaths.push(dir);
      const parts = (state.env.PATH ?? "").split(":").filter(Boolean);
      if (!parts.includes(dir)) state.env.PATH = [dir, ...parts].join(":");
    },
  };
  return { ex, state };
}

function baseProfile(comp: Partial<Profile["components"][number]> = {}): Profile {
  const manifest = comp.manifest ?? "pyproject.toml";
  const lockfile = comp.lockfile ?? "uv.lock";
  return {
    repoType: "single",
    packageManager: comp.packageManager ?? "uv",
    manifests: manifest ? [manifest] : [],
    lockfiles: lockfile ? [lockfile] : [],
    ciFiles: [],
    instructionFiles: [],
    toolchain: { pinned: false, files: [], missing: ["the Python version (.python-version)"] },
    environmentJson: null,
    components: [
      {
        id: comp.id ?? "app",
        path: comp.path ?? ".",
        language: comp.language ?? "py",
        stack: comp.stack ?? "uv",
        packageManager: comp.packageManager ?? "uv",
        manifest,
        lockfile,
        scripts: comp.scripts ?? {},
        testFiles: comp.testFiles ?? 1,
        changes: 10,
        changeShare: 1,
        assessed: true,
        ...comp,
      },
    ],
    satellites: [],
    historyDays: 90,
    totalChanges: 10,
  };
}

describe("disposable-VM auto-bootstrap safety guard", () => {
  test("enables auto-bootstrap ONLY in disposable_vm clean_replay mode when not disabled", () => {
    const cleanVm = { where: "disposable_vm" as const, strength: "clean_replay" as const };
    assert.equal(isAutoBootstrapEnabled(cleanVm, {}, "local-exec"), true);
    assert.equal(isAutoBootstrapEnabled(cleanVm, {}, "external-systems"), true);

    // Strictly forbidden in read-only, host/laptop, container, non-proving executed, or unavailable.
    assert.equal(isAutoBootstrapEnabled(cleanVm, {}, "read-only"), false);
    assert.equal(isAutoBootstrapEnabled({ ...cleanVm, unavailable: "no runtime" }, {}, "local-exec"), false);
    assert.equal(isAutoBootstrapEnabled({ where: "fresh_copy", strength: "executed" }, {}, "local-exec"), false);
    assert.equal(isAutoBootstrapEnabled({ where: "host", strength: "executed" }, {}, "local-exec"), false);
    assert.equal(isAutoBootstrapEnabled({ where: "container", strength: "clean_replay" }, {}, "local-exec"), false);
    assert.equal(isAutoBootstrapEnabled({ where: "disposable_vm", strength: "executed" }, {}, "local-exec"), false);

    // Explicitly disabled via env vars (keeps offline tests & evals deterministic).
    assert.equal(isAutoBootstrapEnabled(cleanVm, { SA_READINESS_VM_DETECT: "off" }, "local-exec"), false);
    assert.equal(isAutoBootstrapEnabled(cleanVm, { [AUTO_BOOTSTRAP_ENV]: "off" }, "local-exec"), false);
    assert.equal(isAutoBootstrapEnabled(cleanVm, { [AUTO_BOOTSTRAP_ENV]: "0" }, "local-exec"), false);
    assert.equal(isAutoBootstrapEnabled(cleanVm, { [AUTO_BOOTSTRAP_ENV]: "false" }, "local-exec"), false);
  });

  test("never runs any bootstrap installer on a developer laptop (fresh_copy) in runContract", async () => {
    const bootstrapCalls: string[] = [];
    const { ex } = makeMockExecutor({
      where: "fresh_copy",
      strength: "executed",
      handler: (cmd) => {
        if (cmd.includes("uv sync")) {
          return { exitCode: 127, timedOut: false, durationMs: 12, output: "bash: line 1: uv: command not found\n" };
        }
        return { exitCode: 0, timedOut: false, durationMs: 5, output: "" };
      },
    });
    const vmBootstrap = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      run: async (_ex, cmd) => {
        bootstrapCalls.push(cmd);
        return { exitCode: 0, timedOut: false, durationMs: 10, output: "" };
      },
    });
    const contract: ContractCommand[] = [
      { id: "c1", kind: "install", component: "app", cwd: ".", command: "uv sync --frozen", source: "uv.lock", reason: "uv", timeoutSec: 60 },
      { id: "c2", kind: "test", component: "app", cwd: ".", command: ".venv/bin/pytest -q", source: "pyproject.toml", reason: "pytest", timeoutSec: 60 },
    ];
    const results = await runContract(ex, contract, {
      components: new Set(["app"]),
      budget: newBudget(5, 10),
      registryValues: [],
      profile: baseProfile(),
      vmBootstrap,
    });
    assert.deepEqual(bootstrapCalls, [], "developer host must never invoke any bootstrapper");
    assert.equal(vmBootstrap.records.length, 0);
    assert.equal(results[0].status, "fail");
    assert.match(results[0].blocked ?? "", /uv is not installed/);
  });
});

describe("disposable-VM bootstrap paths (uv, python3-venv, rustc)", () => {
  test("proactively bootstraps missing uv into replay bin dir, prepends PATH, and records metadata", async () => {
    const copyDir = makeRepoFiles({ "pyproject.toml": '[project]\nname = "demo"\n', "uv.lock": "version = 1\n" });
    const profile = baseProfile();
    const contract: ContractCommand[] = [
      { id: "c1", kind: "install", component: "app", cwd: ".", command: "uv sync --frozen", source: "uv.lock", reason: "uv", timeoutSec: 60 },
    ];
    assert.equal(componentNeedsUv(copyDir, profile, contract, new Set(["app"])), true);

    let uvInstalled = false;
    let clock = 1000;
    const recorded: BootstrappedTool[] = [];
    const { ex, state } = makeMockExecutor({
      handler: () => ({ exitCode: 0, timedOut: false, durationMs: 5, output: "" }),
    });
    const vmBootstrap = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      now: () => (clock += 450),
      onRecord: (entry) => recorded.push(entry),
      run: async (_ex, cmd) => {
        if (cmd === "command -v uv >/dev/null 2>&1") {
          return { exitCode: uvInstalled ? 0 : 1, timedOut: false, durationMs: 2, output: "" };
        }
        if (cmd.includes("https://astral.sh/uv/install.sh") && cmd.includes("UV_UNMANAGED_INSTALL=")) {
          uvInstalled = true;
          return { exitCode: 0, timedOut: false, durationMs: 850, output: "installed uv 0.6.0\n" };
        }
        if (cmd === "uv --version") {
          return { exitCode: uvInstalled ? 0 : 127, timedOut: false, durationMs: 5, output: "uv 0.6.0\n" };
        }
        return { exitCode: 1, timedOut: false, durationMs: 5, output: "unexpected" };
      },
    });

    await vmBootstrap.ensureProactive(ex, copyDir, profile, contract, new Set(["app"]));
    assert.equal(uvInstalled, true);
    assert.equal(state.prependedPaths.length, 1);
    assert.ok(state.env.PATH.startsWith(join(ex.homeDir!, "bin")));
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].tool, "uv");
    assert.equal(recorded[0].method, "uv-unmanaged-install");
    assert.ok(recorded[0].durationMs > 0);
    assert.match(recorded[0].setupHint, /\.cursor\/environment\.json/);

    // Second call is a no-op once uv is on PATH.
    await vmBootstrap.ensureProactive(ex, copyDir, profile, contract, new Set(["app"]));
    assert.equal(recorded.length, 1);

    // Reactive uv recovery in runContract: command fails with `uv: command not found` -> bootstraps uv -> retry passes.
    let reactiveUvInstalled = false;
    const reactiveRecorded: BootstrappedTool[] = [];
    const { ex: exReactive } = makeMockExecutor({
      handler: (cmd) => {
        if (cmd === "uv sync --frozen" && !reactiveUvInstalled) {
          return { exitCode: 127, timedOut: false, durationMs: 10, output: "bash: line 1: uv: command not found\n" };
        }
        return { exitCode: 0, timedOut: false, durationMs: 25, output: "Resolved 5 packages\n" };
      },
    });
    const reactiveBoot = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      onRecord: (entry) => reactiveRecorded.push(entry),
      run: async (_ex, cmd) => {
        if (cmd === "command -v uv >/dev/null 2>&1") return { exitCode: reactiveUvInstalled ? 0 : 1, timedOut: false, durationMs: 1, output: "" };
        if (cmd.includes("astral.sh/uv/install.sh")) {
          reactiveUvInstalled = true;
          return { exitCode: 0, timedOut: false, durationMs: 600, output: "installed uv\n" };
        }
        if (cmd === "uv --version") return { exitCode: 0, timedOut: false, durationMs: 2, output: "uv 0.6.0\n" };
        return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
      },
    });
    const reactiveRes = await runContract(exReactive, contract, {
      components: new Set(["app"]),
      budget: newBudget(5, 10),
      registryValues: [],
      profile,
      vmBootstrap: reactiveBoot,
    });
    assert.equal(reactiveRes[0].status, "pass");
    assert.equal(reactiveRecorded.length, 1);
    assert.equal(reactiveRecorded[0].tool, "uv");
  });

  test("recovers missing python3-venv via uv venv (no sudo) and falls back to apt-get when command cannot be rewritten", async () => {
    assert.equal(isMissingPythonVenvError("The virtual environment was not created successfully because ensurepip is not available."), true);
    assert.equal(isMissingUvError("bash: line 1: uv: command not found"), true);
    assert.equal(
      rewritePythonVenvToUv("python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"),
      "(rm -rf -- '.venv' && uv venv --clear --seed '.venv') && .venv/bin/pip install -r requirements.txt",
    );

    // Path A: python3 -m venv fails -> bootstraps uv (zero sudo) -> retries with uv venv --clear --seed -> passes.
    let uvAvailable = false;
    const sudoSeen: string[] = [];
    const recordedA: BootstrappedTool[] = [];
    const { ex: exA, state: stateA } = makeMockExecutor({
      allowSudo: true,
      handler: (cmd) => {
        if (cmd.includes("sudo")) sudoSeen.push(cmd);
        if (cmd.includes("uv venv --clear --seed '.venv'") && uvAvailable) {
          return { exitCode: 0, timedOut: false, durationMs: 40, output: "Successfully installed pytest\n" };
        }
        if (cmd.includes("python3 -m venv .venv")) {
          return {
            exitCode: 1,
            timedOut: false,
            durationMs: 25,
            output: "The virtual environment was not created successfully because ensurepip is not available. On Debian/Ubuntu systems, you need to install the python3-venv package.\n",
          };
        }
        return { exitCode: 0, timedOut: false, durationMs: 15, output: "1 passed in 0.10s\n" };
      },
    });
    const bootA = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      onRecord: (e) => recordedA.push(e),
      run: async (_ex, cmd) => {
        if (cmd.includes("sudo")) sudoSeen.push(cmd);
        if (cmd === "command -v uv >/dev/null 2>&1") return { exitCode: uvAvailable ? 0 : 1, timedOut: false, durationMs: 1, output: "" };
        if (cmd.includes("astral.sh/uv/install.sh")) {
          uvAvailable = true;
          return { exitCode: 0, timedOut: false, durationMs: 900, output: "installed uv\n" };
        }
        if (cmd === "uv --version") return { exitCode: 0, timedOut: false, durationMs: 5, output: "uv 0.6.0\n" };
        return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
      },
    });
    const contractA: ContractCommand[] = [
      { id: "c1", kind: "install", component: "app", cwd: ".", command: "python3 -m venv .venv && .venv/bin/pip install -r requirements.txt", source: "requirements.txt", reason: "pip", timeoutSec: 60 },
      { id: "c2", kind: "test", component: "app", cwd: ".", command: ".venv/bin/pytest -q", source: "pyproject.toml", reason: "pytest", timeoutSec: 60 },
    ];
    const resultsA = await runContract(exA, contractA, {
      components: new Set(["app"]),
      budget: newBudget(5, 10),
      registryValues: [],
      profile: baseProfile({ packageManager: "pip", stack: "pip", lockfile: "requirements.txt" }),
      vmBootstrap: bootA,
    });
    assert.deepEqual(sudoSeen, [], "uv venv fallback must require zero sudo");
    assert.equal(resultsA[0].status, "pass");
    assert.equal(resultsA[1].status, "pass");
    assert.equal(recordedA.length, 1, "must record one non-double-counted python3-venv entry");
    assert.equal(recordedA[0].tool, "python3-venv");
    assert.equal(recordedA[0].method, "uv-venv");
    assert.ok(stateA.executed.some((e) => e.command.includes("uv venv --clear --seed '.venv'")));

    // Path B: custom script `./scripts/setup.sh` invokes python3 -m venv internally (not directly rewritable)
    // -> falls back to `sudo -n apt-get install -y -qq python3-venv` on disposable VM with allowSudo.
    let aptInstalled = false;
    const recordedB: BootstrappedTool[] = [];
    const { ex: exB } = makeMockExecutor({
      allowSudo: true,
      handler: (cmd) => {
        if (cmd === "./scripts/setup.sh") {
          return aptInstalled
            ? { exitCode: 0, timedOut: false, durationMs: 30, output: "venv ready\n" }
            : { exitCode: 1, timedOut: false, durationMs: 15, output: "Error: ensurepip is not available\n" };
        }
        return { exitCode: 0, timedOut: false, durationMs: 10, output: "1 passed\n" };
      },
    });
    const bootB = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      onRecord: (e) => recordedB.push(e),
      run: async (_ex, cmd) => {
        if (cmd === "command -v apt-get >/dev/null 2>&1") return { exitCode: 0, timedOut: false, durationMs: 1, output: "" };
        if (cmd.includes("sudo -n apt-get update") && cmd.includes("python3-venv")) {
          aptInstalled = true;
          return { exitCode: 0, timedOut: false, durationMs: 1200, output: "Setting up python3-venv\n" };
        }
        return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
      },
    });
    const contractB: ContractCommand[] = [
      { id: "c1", kind: "install", component: "app", cwd: ".", command: "./scripts/setup.sh", source: "Makefile", reason: "setup", timeoutSec: 60 },
    ];
    const resultsB = await runContract(exB, contractB, {
      components: new Set(["app"]),
      budget: newBudget(5, 10),
      registryValues: [],
      profile: baseProfile({ packageManager: "pip", stack: "pip", lockfile: "requirements.txt" }),
      vmBootstrap: bootB,
    });
    assert.equal(aptInstalled, true);
    assert.equal(resultsB[0].status, "pass");
    assert.equal(recordedB.length, 1);
    assert.equal(recordedB[0].tool, "python3-venv");
    assert.equal(recordedB[0].method, "apt-get");
  });

  test("auto-installs rustup stable for edition2024 / Cargo.lock v4 / MSRV and retries with RUSTUP_TOOLCHAIN=stable (unless rust-toolchain.toml pins it)", async () => {
    assert.match(outdatedRustReason("error: feature `edition2024` is required\nThe package requires rustc 1.85") ?? "", /edition2024/);
    assert.match(outdatedRustReason("error: lock file version `4` was found, but this version of Cargo does not understand this lock file") ?? "", /Cargo\.lock version 4/);
    assert.match(outdatedRustReason("package `foo` cannot be built because it requires rustc 1.86.0 or newer") ?? "", /1\.86\.0/);
    assert.equal(
      diagnose("error: lock file version `4` was found, but this version of Cargo does not understand this lock file", false, "install", 101).cause,
      "missing_tool",
    );

    const rustTree = makeRepoFiles({ "Cargo.toml": '[package]\nname = "demo"\nedition = "2024"\n', "Cargo.lock": "version = 4\n" });
    let stableInstalled = false;
    let clippyAdded = false;
    const recorded: BootstrappedTool[] = [];
    const { ex, state } = makeMockExecutor({
      root: rustTree,
      handler: (cmd, _st, _ex, env) => {
        if (cmd.startsWith("cargo fetch") && env.RUSTUP_TOOLCHAIN !== "stable") {
          return {
            exitCode: 101,
            timedOut: false,
            durationMs: 20,
            output: "error: failed to parse manifest at `/work/Cargo.toml`\nCaused by:\n  feature `edition2024` is required\n",
          };
        }
        if (cmd.startsWith("cargo test")) {
          return { exitCode: 0, timedOut: false, durationMs: 30, output: "test result: ok. 3 passed; 0 failed; 0 ignored;\n" };
        }
        return { exitCode: 0, timedOut: false, durationMs: 25, output: "" };
      },
    });
    const vmBootstrap = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      onRecord: (e) => recorded.push(e),
      run: async (_ex, cmd) => {
        if (cmd === "command -v rustup >/dev/null 2>&1") return { exitCode: 0, timedOut: false, durationMs: 1, output: "" };
        if (cmd === "rustup toolchain install stable --profile minimal --no-self-update") {
          stableInstalled = true;
          return { exitCode: 0, timedOut: false, durationMs: 2400, output: "stable installed\n" };
        }
        if (cmd === "rustup component add clippy --toolchain stable") {
          clippyAdded = true;
          return { exitCode: 0, timedOut: false, durationMs: 300, output: "clippy added\n" };
        }
        return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
      },
    });
    const contract: ContractCommand[] = [
      { id: "c1", kind: "install", component: "demo", cwd: ".", command: "cargo fetch --locked", source: "Cargo.lock", reason: "cargo", timeoutSec: 60 },
      { id: "c2", kind: "lint", component: "demo", cwd: ".", command: "cargo clippy --locked --offline", source: "CI", reason: "clippy", timeoutSec: 60 },
      { id: "c3", kind: "build", component: "demo", cwd: ".", command: "cargo build --locked", source: "Cargo.toml", reason: "build", timeoutSec: 60 },
      { id: "c4", kind: "test", component: "demo", cwd: ".", command: "cargo test --locked --offline -q", source: "Cargo.toml", reason: "test", timeoutSec: 60 },
    ];
    const rustProfile = baseProfile({ id: "demo", language: "rust", stack: "rust", packageManager: "cargo", manifest: "Cargo.toml", lockfile: "Cargo.lock" });
    const results = await runContract(ex, contract, {
      components: new Set(["demo"]),
      budget: newBudget(5, 10),
      registryValues: [],
      tree: rustTree,
      profile: rustProfile,
      vmBootstrap,
    });

    assert.equal(stableInstalled, true);
    assert.equal(clippyAdded, true);
    assert.equal(state.env.RUSTUP_TOOLCHAIN, undefined, "RUSTUP_TOOLCHAIN must be scoped, never global on executor state.env");
    assert.ok(results.every((r) => r.status === "pass"), `every Rust step must pass with RUSTUP_TOOLCHAIN=stable: ${JSON.stringify(results.map((r) => [r.cmd.kind, r.status]))}`);
    const testExec = state.executed.find((e) => e.command.startsWith("cargo test"));
    assert.equal(testExec?.env.RUSTUP_TOOLCHAIN, "stable");
    assert.equal(testExec?.networkOff, true, "test step must still execute offline");
    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].tool, "rustc (stable via rustup)");
    assert.equal(recorded[0].method, "rustup-stable");
    assert.match(recorded[0].setupHint, /rust-toolchain\.toml/);
    assert.match(recorded[0].setupHint, /\.cursor\/environment\.json/);

    // When the repo already has rust-toolchain.toml, do NOT override with RUSTUP_TOOLCHAIN=stable.
    const pinnedTree = makeRepoFiles({
      "Cargo.toml": '[package]\nname = "pinned"\nedition = "2024"\n',
      "rust-toolchain.toml": '[toolchain]\nchannel = "1.86.0"\n',
    });
    const pinnedBootCalls: string[] = [];
    const { ex: exPinned } = makeMockExecutor({
      root: pinnedTree,
      handler: () => ({ exitCode: 101, timedOut: false, durationMs: 10, output: "error: feature `edition2024` is required\n" }),
    });
    const pinnedBoot = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      run: async (_ex, cmd) => {
        pinnedBootCalls.push(cmd);
        return { exitCode: 0, timedOut: false, durationMs: 10, output: "" };
      },
    });
    const pinnedRes = await runContract(exPinned, [contract[0]], {
      components: new Set(["demo"]),
      budget: newBudget(5, 10),
      registryValues: [],
      tree: pinnedTree,
      profile: rustProfile,
      vmBootstrap: pinnedBoot,
    });
    assert.deepEqual(pinnedBootCalls, [], "pinned rust-toolchain.toml must not be overridden with RUSTUP_TOOLCHAIN=stable");
    assert.equal(pinnedRes[0].status, "fail");

    // Test-only Rust contract where edition2024 hits during the offline phase:
    // toggles ex.online() -> rustup install -> ex.offline() and retries completely offline.
    const { ex: exOffline, state: offlineState } = makeMockExecutor({
      root: rustTree,
      handler: (_cmd, _st, _ex, env) => {
        if (env.RUSTUP_TOOLCHAIN !== "stable") {
          return { exitCode: 101, timedOut: false, durationMs: 15, output: "error: feature `edition2024` is required\n" };
        }
        return { exitCode: 0, timedOut: false, durationMs: 20, output: "test result: ok. 2 passed; 0 failed; 0 ignored;\n" };
      },
    });
    const offlineBoot = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      run: async (_ex, cmd) => {
        if (cmd === "command -v rustup >/dev/null 2>&1") return { exitCode: 0, timedOut: false, durationMs: 1, output: "" };
        if (cmd === "rustup toolchain install stable --profile minimal --no-self-update") {
          return { exitCode: 0, timedOut: false, durationMs: 1500, output: "stable installed\n" };
        }
        return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
      },
    });
    const offlineRes = await runContract(exOffline, [contract[3]], {
      components: new Set(["demo"]),
      budget: newBudget(5, 10),
      registryValues: [],
      tree: rustTree,
      profile: rustProfile,
      vmBootstrap: offlineBoot,
    });
    assert.equal(offlineRes[0].status, "pass");
    assert.equal(offlineState.onlineToggles, 1);
    assert.equal(offlineState.offlineToggles, 2, "must re-cut network before retrying offline test");
    assert.equal(offlineState.executed.at(-1)?.networkOff, true);
    assert.equal(offlineState.executed.at(-1)?.env.RUSTUP_TOOLCHAIN, "stable");
  });

  test("never auto-bootstraps true non-self-healable blockers (git+ssh, private registry 401, repo compile errors)", async () => {
    const bootCalls: string[] = [];
    const cases: { name: string; kind: ContractCommand["kind"]; command: string; output: string; expectBlocked: boolean }[] = [
      {
        name: "git+ssh private dependency",
        kind: "install",
        command: "uv sync --frozen",
        output: "fatal: Could not read from remote repository.\nPermission denied (publickey).\nssh://git@github.com/acme/private-pkg.git\n",
        expectBlocked: true,
      },
      {
        name: "private registry 401",
        kind: "install",
        command: "npm ci",
        output: "npm error code E401\nnpm error Unable to authenticate, your authentication token seems to be invalid.\n",
        expectBlocked: true,
      },
      {
        name: "genuine Rust compile error",
        kind: "build",
        command: "cargo build --locked",
        output: "error[E0308]: mismatched types\n --> src/lib.rs:12:5\n",
        expectBlocked: false,
      },
    ];
    for (const tc of cases) {
      const { ex } = makeMockExecutor({
        handler: () => ({ exitCode: 1, timedOut: false, durationMs: 20, output: tc.output }),
      });
      const vmBootstrap = new DisposableVmBootstrapper({
        env: {},
        tier: "local-exec",
        run: async (_ex, cmd) => {
          bootCalls.push(`${tc.name}:${cmd}`);
          return { exitCode: 0, timedOut: false, durationMs: 10, output: "" };
        },
      });
      const cmd: ContractCommand = { id: "c1", kind: tc.kind, component: "app", cwd: ".", command: tc.command, source: "manifest", reason: tc.name, timeoutSec: 60 };
      const res = await runContract(ex, [cmd], {
        components: new Set(["app"]),
        budget: newBudget(5, 10),
        registryValues: [],
        profile: baseProfile(),
        vmBootstrap,
      });
      assert.equal(res[0].status, "fail", `${tc.name} must fail`);
      if (tc.expectBlocked) assert.ok(res[0].blocked, `${tc.name} must remain blocked (Unproven)`);
      else assert.equal(res[0].blocked, undefined, `${tc.name} must remain a real repo failure`);
    }
    assert.deepEqual(bootCalls, [], "true blockers and repo compile errors must never trigger auto-bootstrap");
  });
});

describe("Cloud Environment setup reporting, non-gating capability & seal compliance", () => {
  test("surfaces Cloud Environment setup efficiency gap without capping Level 2 or confidence, and passes audit/report schemas and verify-seal", () => {
    const repoDir = makeRepoFiles({
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2024"\n',
      "Cargo.lock": "version = 4\n",
      "src/lib.rs": "pub fn add(a: i32, b: i32) -> i32 { a + b }\n",
    });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const { audit: draft, local, paths: p } = initAudit({
      repo: repoDir,
      tier: "local-exec",
      scenarios: [],
      registryEnv: [],
      inheritEnv: false,
      force: true,
    });
    draft.profile = baseProfile({ id: "demo", language: "rust", stack: "rust", packageManager: "cargo", manifest: "Cargo.toml", lockfile: "Cargo.lock" });
    draft.profile.toolchain = { pinned: false, files: [], missing: ["the Rust toolchain (rust-toolchain.toml)"] };
    draft.archetypes = {
      demo: {
        component: "demo",
        path: ".",
        archetype: "library",
        source: "structural",
        exempt: "library_component",
        settleBy: null,
        signals: ["Cargo.toml"],
        backingStores: [],
        externalApis: [],
        requiresServiceGates: false,
      },
    };
    draft.environment.proofEnv = {
      kind: "disposable_vm",
      id: "cursor_cloud_agent",
      imageSource: null,
      detectedBy: ["a cloud agent pod cgroup"],
      network: "cut",
      canary: { ok: true, checks: [{ id: "mount_visible", ok: true, detail: "ok" }] },
      proves: true,
    };
    draft.environment.bootstrappedTools = [
      {
        tool: "rustc (stable via rustup)",
        reason: "VM rustc was too old for Cargo edition2024 (requires rustc 1.85+); installed rustup stable toolchain",
        durationMs: 18400,
        setupHint: "Pin the Rust toolchain in `rust-toolchain.toml` and preinstall it in `.cursor/environment.json` so Cloud Agents start warm with the required `rustc`.",
        method: "rustup-stable",
      },
    ];
    draft.contract = [
      { id: "c1", kind: "install", component: "demo", cwd: ".", command: "cargo fetch --locked", source: "Cargo.lock", reason: "cargo", timeoutSec: 60 },
      { id: "c2", kind: "build", component: "demo", cwd: ".", command: "cargo build --locked", source: "Cargo.toml", reason: "build", timeoutSec: 60 },
      { id: "c3", kind: "test", component: "demo", cwd: ".", command: "cargo test --locked --offline -q", source: "Cargo.toml", reason: "test", timeoutSec: 60 },
    ];
    addEvidence(draft, { checkId: "bootstrap.cold_replay", condition: "clean.install", component: "demo", kind: "install", contractId: "c1", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "passed in 4s", command: "cargo fetch --locked" });
    addEvidence(draft, { checkId: "bootstrap.cold_replay", condition: "clean.build", component: "demo", kind: "build", contractId: "c2", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "passed in 8s", command: "cargo build --locked" });
    addEvidence(draft, { checkId: "bootstrap.cold_replay", condition: "clean.test", component: "demo", kind: "test", contractId: "c3", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "passed in 2s", command: "cargo test --locked --offline -q" });
    addEvidence(draft, { checkId: "bootstrap.reproducible_deps", condition: "lockfile", component: "demo", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "Cargo.lock unchanged after frozen install" });
    addEvidence(draft, { checkId: "verify.canonical_interface", condition: "commands", component: "demo", kind: "test", contractId: "c3", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "passed in 2s", command: "cargo test --locked --offline -q" });
    addEvidence(draft, { checkId: "verify.behavioral_oracle", condition: "faults", component: "demo", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "5 of 5 planted faults caught", estimate: { planted: 5, decided: 5, caught: 5, carried: 0, rate: 1, low: 0.7, high: 1, verdict: "strong" } });
    addEvidence(draft, { checkId: "service.emulated_deps", condition: "service.emulated_deps", component: "demo", strength: "static", where: "static", result: "pass", exempt: "library_component", summary: "library exempt" });
    addEvidence(draft, { checkId: "service.offline_stubs", condition: "service.offline_stubs", component: "demo", strength: "static", where: "static", result: "pass", exempt: "library_component", summary: "library exempt" });
    addEvidence(draft, { checkId: "service.boot_smoke", condition: "service.boot_smoke", component: "demo", strength: "static", where: "static", result: "pass", exempt: "library_component", summary: "library exempt" });
    addEvidence(draft, { checkId: "service.migrations_and_contracts", condition: "service.migrations_and_contracts", component: "demo", strength: "static", where: "static", result: "pass", exempt: "library_component", summary: "library exempt" });

    // Run full seal() + verifySeal().
    const sealed = seal(draft, local, p, () => {});
    assert.deepEqual(validateAgainst("audit", draft), [], "sealed audit.json with bootstrappedTools must match audit.schema.json");
    assert.deepEqual(validateAgainst("report", sealed.report), [], "sealed report.json must match report.schema.json");

    // Capability is NOT downgraded or capped by disposable-VM bootstrap.
    assert.equal(sealed.report.maturity.level, 2);
    assert.equal(sealed.report.maturity.outcome, "proven");
    assert.equal(sealed.report.maturity.confidence.level, "high");

    // Cloud Environment setup signal is surfaced in assumptions + engineeringGaps + Markdown + HTML,
    // while keeping the repo's missing rust-toolchain.toml finding intact.
    assert.match(sealed.report.assumptions?.environment.text ?? "", /auto-bootstrapped rustc \(stable via rustup\)/);
    assert.match(sealed.report.assumptions?.environment.text ?? "", /\.cursor\/environment\.json/);
    assert.equal(sealed.report.assumptions?.bootstrappedTools?.length, 1);
    const lines = assumptionLines(sealed.report) ?? [];
    const cloudLine = lines.find((l) => l.label === "Cloud Environment setup");
    assert.ok(cloudLine, "assumptionLines must include a Cloud Environment setup row");
    assert.match(cloudLine.text, /rustc \(stable via rustup\)/);
    assert.match(cloudLine.text, /efficiency gap, not a capability cap/);
    assert.match(cloudLine.text, /\.cursor\/environment\.json/);

    const engGaps = sealed.report.details.engineeringGaps ?? [];
    const cursorGap = engGaps.find((g) => g.kind === "cursor_setup");
    assert.ok(cursorGap, "details.engineeringGaps must include cursor_setup efficiency guidance");
    assert.match(cursorGap.title, /rustc \(stable via rustup\)/);
    assert.match(cursorGap.why, /efficiency gap/i);
    assert.match(cursorGap.action, /rust-toolchain\.toml/);
    assert.match(cursorGap.action, /\.cursor\/environment\.json/);
    assert.ok(engGaps.some((g) => g.kind === "toolchain"), "missing rust-toolchain.toml finding must remain intact");

    const md = renderMarkdown(sealed.report, rubric);
    const html = renderHtml(sealed.report);
    assert.match(md, /Cloud Environment setup/);
    assert.match(md, /rustc \(stable via rustup\)/);
    assert.match(html, /Cloud Environment setup/);
    assert.match(html, /rustc \(stable via rustup\)/);

    const verified = verifySeal(p, draft.id, { tierExternal: false, allowUnkeyed: true });
    assert.equal(verified.ok, true, `verifySeal must pass: ${verified.lines.join("\n")}`);

    // Level 1 report also surfaces the non-gating Cloud Environment setup gap when tools were bootstrapped.
    const l1Audit = makeAudit({ components: [{ id: "app", share: 1, assessed: true }] });
    l1Audit.environment.proofEnv = draft.environment.proofEnv;
    l1Audit.environment.bootstrappedTools = [
      {
        tool: "uv",
        reason: "Python component requires `uv` (`uv.lock` or `uv` command) and `uv` was not on PATH on this disposable VM",
        durationMs: 3200,
        setupHint: "Preinstall `uv` in `.cursor/environment.json` so Cloud Agents start warm.",
        method: "uv-unmanaged-install",
      },
    ];
    addEvidence(l1Audit, { checkId: "bootstrap.cold_replay", condition: "clean.install", component: "app", kind: "install", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "passed" });
    addEvidence(l1Audit, { checkId: "bootstrap.cold_replay", condition: "clean.test", component: "app", kind: "test", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "passed" });
    const l1Report = reportFor(l1Audit);
    assert.deepEqual(validateAgainst("report", l1Report), []);
    assert.equal(l1Report.maturity.level, 1);
    assert.equal(l1Report.maturity.outcome, "proven");
    assert.equal(l1Report.details.engineeringGaps?.length, 1);
    assert.equal(l1Report.details.engineeringGaps?.[0].kind, "cursor_setup");
    assert.match(l1Report.details.engineeringGaps?.[0].title ?? "", /Preinstall uv in `\.cursor\/environment\.json`/);
  });
});

describe("disposable-VM bootstrap hardening & regression tests", () => {
  test("default bootstrapper runCmd never exposes --registry-env secrets to third-party installers", async () => {
    const secretKey = "READINESS_TEST_BOOTSTRAP_SECRET";
    const secretVal = "super-secret-registry-token-98765";
    const prev = process.env[secretKey];
    process.env[secretKey] = secretVal;
    const root = makeTempDir("vm-reg-secret-");
    const ex = vmExecutor(root, [secretKey], false, true, {
      canCutNetwork: () => true,
      checkMetadataEgress: async () => ({
        ok: true,
        checked: true,
        reachableIps: [],
        blockedIps: [],
        blocked_by: null,
        detail: "stubbed unreachable",
      }),
    });
    try {
      // Confirm an explicit `{ registry: true }` install command DOES receive the registry secret,
      // while default `DisposableVmBootstrapper` commands (no `{ registry: true }`) DO NOT.
      const withReg = await ex.exec(`printf '%s' "\${${secretKey}:-UNSET}"`, ".", 10, { registry: true });
      assert.equal(withReg.output.trim(), secretVal);

      const seenRegistryFlag: Array<boolean | undefined> = [];
      const seenSecretInBootstrap: string[] = [];
      const origExec = ex.exec;
      ex.exec = async (command, cwd, timeoutSec, opts) => {
        seenRegistryFlag.push(opts?.registry);
        // Probe the actual scrubbed env that ex.exec passes to bootstrap commands without hitting the network.
        const envCheck = await origExec(`printf '%s' "\${${secretKey}:-UNSET}"`, cwd, 10, opts);
        seenSecretInBootstrap.push(envCheck.output.trim());
        if (command === "command -v uv >/dev/null 2>&1") return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
        return { exitCode: 1, timedOut: false, durationMs: 1, output: "stubbed installer" };
      };

      const boot = new DisposableVmBootstrapper({ env: {}, tier: "local-exec" });
      await boot.ensureUv(ex, "missing uv");
      assert.ok(seenRegistryFlag.length >= 2, "must execute probe and installer via default runCmd");
      assert.ok(seenRegistryFlag.every((f) => f !== true), `default runCmd must never set registry:true: ${JSON.stringify(seenRegistryFlag)}`);
      assert.ok(seenSecretInBootstrap.every((v) => v === "UNSET"), `registry secret leaked into bootstrap env: ${JSON.stringify(seenSecretInBootstrap)}`);
    } finally {
      ex.close();
      if (prev === undefined) delete process.env[secretKey];
      else process.env[secretKey] = prev;
    }
  });

  test("rewritePythonVenvToUv parses flags safely, rejects unsafe paths, and preserves ensurepip diagnosis on retry failure", async () => {
    // Adversarial & unsafe paths must ALL return null.
    for (const bad of [
      "python3 -m venv .",
      "python3 -m venv ..",
      "python3 -m venv ./",
      "python3 -m venv ./.",
      "python3 -m venv ./..",
      "python3 -m venv ../venv",
      "python3 -m venv a/../b",
      "python3 -m venv /",
      "python3 -m venv /tmp/venv",
      "python3 -m venv $PWD",
      "python3 -m venv ${VENV_DIR}",
      "python3 -m venv $(mktemp -d)",
      "python3 -m venv `mktemp -d`",
      "python3 -m venv .venv*",
      "python3 -m venv --prompt .venv",
      "python3 -m venv --unknown-flag .venv",
      "python3 -m venv a b",
    ]) {
      assert.equal(rewritePythonVenvToUv(bad), null, `must reject unsafe command: ${bad}`);
    }

    // Valid flags including value-taking `--prompt` and quoted paths rewrite cleanly with `--` and shell quoting.
    assert.equal(
      rewritePythonVenvToUv("python3 -m venv --prompt foo .venv"),
      "(rm -rf -- '.venv' && uv venv --clear --seed '.venv')",
    );
    assert.equal(
      rewritePythonVenvToUv('python3.12 -m venv --prompt "my env" --upgrade-deps --without-pip ".venv" && .venv/bin/python -V'),
      `(rm -rf -- '.venv' && uv venv --clear '.venv') && .venv/bin/python -V`,
    );
    assert.equal(
      rewritePythonVenvToUv("python3 -m venv --prompt=dev --system-site-packages ./build/venv"),
      "(rm -rf -- './build/venv' && uv venv --clear --seed --system-site-packages './build/venv')",
    );

    // If the rewritten uv venv retry fails, preserve the original ensurepip diagnosis instead of replacing it.
    let uvReady = false;
    const { ex } = makeMockExecutor({
      handler: (cmd) => {
        if (cmd.includes("uv venv")) {
          return { exitCode: 2, timedOut: false, durationMs: 10, output: "error: unexpected uv venv syntax error\n" };
        }
        return {
          exitCode: 1,
          timedOut: false,
          durationMs: 15,
          output: "The virtual environment was not created successfully because ensurepip is not available.\n",
        };
      },
    });
    const boot = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      run: async (_ex, cmd) => {
        if (cmd === "command -v uv >/dev/null 2>&1") return { exitCode: uvReady ? 0 : 1, timedOut: false, durationMs: 1, output: "" };
        if (cmd.includes("astral.sh/uv/install.sh")) {
          uvReady = true;
          return { exitCode: 0, timedOut: false, durationMs: 100, output: "ok" };
        }
        if (cmd === "uv --version") return { exitCode: 0, timedOut: false, durationMs: 1, output: "uv 0.6.0" };
        return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
      },
    });
    const res = await runContract(
      ex,
      [{ id: "c1", kind: "install", component: "app", cwd: ".", command: "python3 -m venv .venv", source: "Makefile", reason: "venv", timeoutSec: 60 }],
      { components: new Set(["app"]), budget: newBudget(5, 10), registryValues: [], profile: baseProfile({ packageManager: "pip", stack: "pip" }), vmBootstrap: boot },
    );
    assert.equal(res[0].status, "fail");
    assert.match(res[0].outcome?.output ?? "", /ensurepip is not available/, "original ensurepip output must be preserved when rewrite retry fails");
    assert.match(res[0].blocked ?? res[0].diagnosis?.detail ?? "", /python3-venv|ensurepip/i);
  });

  test("RUSTUP_TOOLCHAIN=stable is scoped to unpinned crates and never leaks into pinned sibling crates", async () => {
    const twoCrateTree = makeRepoFiles({
      "crate-a/Cargo.toml": '[package]\nname = "crate-a"\nedition = "2024"\n',
      "crate-b/Cargo.toml": '[package]\nname = "crate-b"\nedition = "2021"\n',
      "crate-b/rust-toolchain.toml": '[toolchain]\nchannel = "1.79.0"\n',
    });
    const recorded: BootstrappedTool[] = [];
    const { ex, state } = makeMockExecutor({
      root: twoCrateTree,
      handler: (cmd, _st, _ex, env) => {
        if (cmd.includes("crate-a-check") && env.RUSTUP_TOOLCHAIN !== "stable") {
          return { exitCode: 101, timedOut: false, durationMs: 15, output: "error: feature `edition2024` is required\n" };
        }
        return { exitCode: 0, timedOut: false, durationMs: 10, output: "test result: ok. 1 passed; 0 failed; 0 ignored;\n" };
      },
    });
    const boot = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      onRecord: (e) => recorded.push(e),
      run: async (_ex, cmd) => {
        if (cmd === "command -v rustup >/dev/null 2>&1") return { exitCode: 0, timedOut: false, durationMs: 1, output: "" };
        if (cmd.startsWith("rustup toolchain install stable")) return { exitCode: 0, timedOut: false, durationMs: 500, output: "installed" };
        return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
      },
    });
    const contract: ContractCommand[] = [
      { id: "a-build", kind: "build", component: "crate-a", cwd: "crate-a", command: "cargo build --locked # crate-a-check", source: "crate-a/Cargo.toml", reason: "build", timeoutSec: 60 },
      { id: "a-test", kind: "test", component: "crate-a", cwd: "crate-a", command: "cargo test --locked --offline", source: "crate-a/Cargo.toml", reason: "test", timeoutSec: 60 },
      { id: "b-build", kind: "build", component: "crate-b", cwd: "crate-b", command: "cargo build --locked", source: "crate-b/Cargo.toml", reason: "build", timeoutSec: 60 },
      { id: "b-test", kind: "test", component: "crate-b", cwd: "crate-b", command: "cargo test --locked --offline", source: "crate-b/Cargo.toml", reason: "test", timeoutSec: 60 },
      { id: "b-manifest", kind: "lint", component: "crate-b", cwd: ".", command: "cargo check --manifest-path crate-b/Cargo.toml", source: "CI", reason: "lint", timeoutSec: 60 },
    ];
    const twoProfile: Profile = {
      ...baseProfile({ id: "crate-a", path: "crate-a", language: "rust", stack: "rust", packageManager: "cargo", manifest: "crate-a/Cargo.toml", lockfile: "crate-a/Cargo.lock" }),
      repoType: "monorepo",
      components: [
        { ...baseProfile().components[0], id: "crate-a", path: "crate-a", language: "rust", stack: "rust", packageManager: "cargo", manifest: "crate-a/Cargo.toml", lockfile: "crate-a/Cargo.lock", changeShare: 0.5 },
        { ...baseProfile().components[0], id: "crate-b", path: "crate-b", language: "rust", stack: "rust", packageManager: "cargo", manifest: "crate-b/Cargo.toml", lockfile: "crate-b/Cargo.lock", changeShare: 0.5 },
      ],
    };

    const results = await runContract(ex, contract, {
      components: new Set(["crate-a", "crate-b"]),
      budget: newBudget(5, 10),
      registryValues: [],
      tree: twoCrateTree,
      profile: twoProfile,
      vmBootstrap: boot,
    });
    assert.ok(results.every((r) => r.status === "pass"));

    const aTest = state.executed.find((e) => e.cwd === "crate-a" && e.command.startsWith("cargo test"));
    const bBuild = state.executed.find((e) => e.cwd === "crate-b" && e.command.startsWith("cargo build"));
    const bTest = state.executed.find((e) => e.cwd === "crate-b" && e.command.startsWith("cargo test"));
    const bManifest = state.executed.find((e) => e.command.includes("--manifest-path crate-b/Cargo.toml"));
    assert.equal(aTest?.env.RUSTUP_TOOLCHAIN, "stable", "unpinned crate-a must receive RUSTUP_TOOLCHAIN=stable");
    assert.equal(bBuild?.env.RUSTUP_TOOLCHAIN, undefined, "pinned crate-b build must NEVER receive RUSTUP_TOOLCHAIN");
    assert.equal(bTest?.env.RUSTUP_TOOLCHAIN, undefined, "pinned crate-b test must NEVER receive RUSTUP_TOOLCHAIN");
    assert.equal(bManifest?.env.RUSTUP_TOOLCHAIN, undefined, "pinned crate-b --manifest-path command must NEVER receive RUSTUP_TOOLCHAIN");
    assert.deepEqual(recorded[0]?.components, ["crate-a"], "only unpinned crate-a should be listed on rustup-stable bootstrap record");

    // Also verify real vmExecutor scoped env across subsequent fault/heldout-style exec calls on pinned vs unpinned cwds.
    const realEx = vmExecutor(twoCrateTree, [], false, true, {
      canCutNetwork: () => true,
      checkMetadataEgress: async () => ({ ok: true, checked: true, reachableIps: [], blockedIps: [], blocked_by: null, detail: "ok" }),
    });
    try {
      realEx.setScopedEnv?.({ RUSTUP_TOOLCHAIN: "stable" }, (cwd) => cwd !== "crate-b");
      const outA = await realEx.exec('printf "%s" "${RUSTUP_TOOLCHAIN:-UNSET}"', "crate-a", 10);
      const outB = await realEx.exec('printf "%s" "${RUSTUP_TOOLCHAIN:-UNSET}"', "crate-b", 10);
      assert.equal(outA.output.trim(), "stable");
      assert.equal(outB.output.trim(), "UNSET");
    } finally {
      realEx.close();
    }
  });

  test("P2s & nits: offline() check, vmExecutor.online networkOff, multi-component uvVenvReady, tightened MISSING_UV_RE, reproOf, AUTO_BOOTSTRAP=no/disabled, unique uvBinDir, SKILL.md disclosure", async () => {
    // 1. ex.offline() returning false in recoverOutdatedRust prevents retrying an offline test online.
    const rustTree = makeRepoFiles({ "Cargo.toml": '[package]\nname = "demo"\nedition = "2024"\n' });
    const { ex: exFailOff, state: failOffState } = makeMockExecutor({
      root: rustTree,
      handler: () => ({ exitCode: 101, timedOut: false, durationMs: 10, output: "error: feature `edition2024` is required\n" }),
    });
    let offlineCalls = 0;
    exFailOff.offline = () => {
      offlineCalls++;
      if (offlineCalls === 1) {
        exFailOff.networkOff = true;
        return true;
      }
      exFailOff.networkOff = false;
      return false;
    };
    const bootFailOff = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      run: async (_ex, cmd) => {
        if (cmd === "command -v rustup >/dev/null 2>&1") return { exitCode: 0, timedOut: false, durationMs: 1, output: "" };
        if (cmd.startsWith("rustup toolchain install stable")) return { exitCode: 0, timedOut: false, durationMs: 100, output: "ok" };
        return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
      },
    });
    const offlineFailRes = await runContract(
      exFailOff,
      [{ id: "t1", kind: "test", component: "demo", cwd: ".", command: "cargo test --locked --offline", source: "Cargo.toml", reason: "test", timeoutSec: 60 }],
      { components: new Set(["demo"]), budget: newBudget(5, 10), registryValues: [], tree: rustTree, profile: baseProfile({ id: "demo", language: "rust" }), vmBootstrap: bootFailOff },
    );
    assert.equal(offlineFailRes[0].status, "fail");
    assert.equal(failOffState.executed.filter((e) => e.command.startsWith("cargo test")).length, 1, "must NOT retry offline test when ex.offline() fails to re-cut network");

    // 2. vmExecutor.online() resets ex.networkOff to false.
    const vmEx = vmExecutor(rustTree, [], false, true, {
      canCutNetwork: () => true,
      checkMetadataEgress: async () => ({ ok: true, checked: true, reachableIps: [], blockedIps: [], blocked_by: null, detail: "ok" }),
    });
    try {
      assert.equal(vmEx.offline(), true);
      assert.equal(vmEx.networkOff, true);
      assert.equal(vmEx.online?.(), true);
      assert.equal(vmEx.networkOff, false, "vmExecutor.online() must set networkOff = false");
    } finally {
      vmEx.close();
    }

    // 3. Multi-component Python repo reuses uvVenvReady for subsequent components without re-installing uv or double-recording.
    let uvInstalls = 0;
    const multiRec: BootstrappedTool[] = [];
    const { ex: exMulti, state: multiState } = makeMockExecutor({
      handler: (cmd) => {
        if (cmd.includes("uv venv --clear --seed '.venv'")) return { exitCode: 0, timedOut: false, durationMs: 15, output: "ok" };
        return { exitCode: 1, timedOut: false, durationMs: 10, output: "ensurepip is not available\n" };
      },
    });
    const multiBoot = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      onRecord: (e) => multiRec.push(e),
      run: async (_ex, cmd) => {
        if (cmd === "command -v uv >/dev/null 2>&1") return { exitCode: uvInstalls > 0 ? 0 : 1, timedOut: false, durationMs: 1, output: "" };
        if (cmd.includes("astral.sh/uv/install.sh")) {
          uvInstalls++;
          return { exitCode: 0, timedOut: false, durationMs: 200, output: "ok" };
        }
        if (cmd === "uv --version") return { exitCode: 0, timedOut: false, durationMs: 1, output: "uv 0.6.0" };
        return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
      },
    });
    const multiContract: ContractCommand[] = [
      { id: "p1", kind: "install", component: "svc-a", cwd: "svc-a", command: "python3 -m venv .venv", source: "CI", reason: "venv", timeoutSec: 60 },
      { id: "p2", kind: "install", component: "svc-b", cwd: "svc-b", command: "python3 -m venv .venv", source: "CI", reason: "venv", timeoutSec: 60 },
    ];
    const multiRes = await runContract(exMulti, multiContract, {
      components: new Set(["svc-a", "svc-b"]),
      budget: newBudget(5, 10),
      registryValues: [],
      profile: {
        ...baseProfile(),
        repoType: "monorepo",
        components: [
          { ...baseProfile().components[0], id: "svc-a", path: "svc-a", changeShare: 0.5 },
          { ...baseProfile().components[0], id: "svc-b", path: "svc-b", changeShare: 0.5 },
        ],
      },
      vmBootstrap: multiBoot,
    });
    assert.deepEqual(multiRes.map((r) => r.status), ["pass", "pass"]);
    assert.equal(uvInstalls, 1, "uv must be installed only once across multiple Python components");
    assert.equal(multiRec.length, 1, "python3-venv bootstrap record must not be duplicated");
    assert.equal(multiState.executed.filter((e) => e.command.includes("uv venv --clear --seed '.venv'")).length, 2);

    // 4. Tightened MISSING_UV_RE rejects uv.lock and "uv is not installed globally" false positives.
    assert.equal(isMissingUvError("error: `uv.lock` not found"), false);
    assert.equal(isMissingUvError("error: uv.lock was not found"), false);
    assert.equal(isMissingUvError("warning: uv is not installed globally, using pip"), false);
    assert.equal(isMissingUvError("error: uv-build is not installed"), false);
    assert.equal(isMissingUvError("bash: line 1: uv: command not found"), true);
    assert.equal(isMissingUvError("/bin/sh: 1: uv: not found"), true);
    assert.equal(isMissingUvError("error: `uv` is not installed"), true);
    assert.equal(isMissingUvError("uv was not found on PATH"), true);

    // 5. reproOf() carries bootstrap PATH / RUSTUP_TOOLCHAIN for disposable_vm runs and omits RUSTUP_TOOLCHAIN for pinned sibling crates.
    const auditForRepro = makeAudit({ components: [{ id: "crate-a", share: 0.5 }, { id: "crate-b", share: 0.5 }] });
    auditForRepro.environment.bootstrappedTools = [
      { tool: "uv", reason: "missing uv", durationMs: 500, setupHint: "install uv", method: "uv-unmanaged-install" },
      { tool: "rustc (stable via rustup)", reason: "edition2024", durationMs: 1000, setupHint: "pin rust", method: "rustup-stable", components: ["crate-a"] },
    ];
    const uvEv = addEvidence(auditForRepro, { checkId: "bootstrap.cold_replay", condition: "clean.install", component: "crate-a", kind: "install", strength: "clean_replay", where: "disposable_vm", result: "pass", command: "uv sync --frozen", summary: "ok" });
    const rustA = addEvidence(auditForRepro, { checkId: "bootstrap.cold_replay", condition: "clean.test", component: "crate-a", kind: "test", strength: "clean_replay", where: "disposable_vm", result: "pass", command: "cargo test --locked --offline", cwd: "crate-a", summary: "ok" });
    const rustB = addEvidence(auditForRepro, { checkId: "bootstrap.cold_replay", condition: "clean.test", component: "crate-b", kind: "test", strength: "clean_replay", where: "disposable_vm", result: "pass", command: "cargo test --locked --offline", cwd: "crate-b", summary: "ok" });
    assert.match(reproOf(auditForRepro, uvEv) ?? "", /PATH="\$HOME\/\.local\/bin:\$PATH"/);
    assert.match(reproOf(auditForRepro, rustA) ?? "", /RUSTUP_TOOLCHAIN=stable/);
    assert.doesNotMatch(reproOf(auditForRepro, rustB) ?? "", /RUSTUP_TOOLCHAIN=stable/);

    // 6. AUTO_BOOTSTRAP=no and disabled turn off auto-bootstrap; unset homeDir uses a unique temp dir (not shared tmpdir()/readiness-uv-bin).
    const cleanVm = { where: "disposable_vm" as const, strength: "clean_replay" as const };
    assert.equal(isAutoBootstrapEnabled(cleanVm, { [AUTO_BOOTSTRAP_ENV]: "no" }, "local-exec"), false);
    assert.equal(isAutoBootstrapEnabled(cleanVm, { [AUTO_BOOTSTRAP_ENV]: "disabled" }, "local-exec"), false);

    let capturedUvDir = "";
    const { ex: exNoHome } = makeMockExecutor({ handler: () => ({ exitCode: 0, timedOut: false, durationMs: 1, output: "" }) });
    delete exNoHome.homeDir;
    const bootNoHome = new DisposableVmBootstrapper({
      env: {},
      tier: "local-exec",
      run: async (_ex, cmd) => {
        if (cmd === "command -v uv >/dev/null 2>&1") return { exitCode: 1, timedOut: false, durationMs: 1, output: "" };
        const m = cmd.match(/UV_UNMANAGED_INSTALL='([^']+)'/);
        if (m) capturedUvDir = m[1];
        return { exitCode: 0, timedOut: false, durationMs: 10, output: "ok" };
      },
    });
    await bootNoHome.ensureUv(exNoHome, "missing uv");
    assert.ok(capturedUvDir.length > 0 && capturedUvDir !== join(tmpdir(), "readiness-uv-bin"), `expected unique temp dir, got ${capturedUvDir}`);
    assert.match(capturedUvDir, /readiness-uv-bin-/);

    // 7. SKILL.md requires explicit disclosure alongside the report when a manual fallback install is performed.
    const skillMd = readFileSync(new URL("../skill/agent-readiness/SKILL.md", import.meta.url), "utf8");
    assert.match(skillMd, /not recorded in the sealed audit's `bootstrappedTools`/);
    assert.match(skillMd, /explicitly disclose every manually installed tool alongside the report/);

    // 8. SKILL.md §2.3 and §4 document disposable Cloud Agent VM dockerd guidance and restrictions.
    assert.match(skillMd, /## 2\. Preflight[\s\S]*dockerd[\s\S]*## 3\./);
    assert.match(skillMd, /## 4\. Execute[\s\S]*install and start `dockerd` \(backgrounded without `systemd`\)/);
    assert.match(skillMd, /writable cgroups/);
    assert.match(skillMd, /enabling Docker in the Cloud Agent environment \(`\.cursor\/environment\.json`\) as a setup gap/);
    assert.match(skillMd, /never do this on a developer laptop or unrecognized host/);
  });
});
