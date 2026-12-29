import { spawnSync } from "node:child_process";
import { cpSync, linkSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { statusFor } from "./assets.ts";
import { ContainerSession, HOME_DIR, buildImage, detectRuntime, hostUser, probeLimits, reclaimCommand, removeOrphanedContainers, removeOrphanedNetworks } from "./container.ts";
import { NESTED_RUNTIME_UNAVAILABLE, SidecarCluster, detectTestcontainers, discoverEmulationPlan, evaluateSandboxSkips, isTestcontainersOutputFailure, parseSkippedTests, resolveTestcontainersPolicy, stopTrackedLoopbackProcesses, wrapLoopbackIsolatedCommand } from "./emulation.ts";
import type { DetailedTestCounts, EmulationPlan, SandboxSkipEvaluation, TestcontainersPolicy } from "./emulation.ts";
import { componentPolicy, loadPolicy, loadScopedPolicy } from "./policy.ts";
import type { ResolvedComponentPolicy } from "./policy.ts";
import { classifyComponentArchetype } from "./profile.ts";
import type { ArchetypeClassification } from "./profile.ts";
import { checkApiBreakingDiff, checkBootSmoke, checkEmulatedDeps, checkExternalApiFidelity, checkMigrationsAndContracts, checkOfflineStubs, componentMigrationFiles, detectMigrationCommand, hasDatabaseSignals, hasRootMigratingSibling, isHttpApiService } from "./service-checks.ts";
import type { ServiceCheckReport } from "./service-checks.ts";
import { serviceDefinition } from "./skill.ts";
import { hooked, imagePlan, toolchainCopies, toolSetup } from "./contract.ts";
import type { ImageGroup } from "./contract.ts";
import { ALLOW_HOST_ENV } from "./guard.ts";
import { BUNDLE_GAP, PYTHON_MISSING_MODULE, diagnose, failingPart, failingTests, isDiskNearlyFull, missingModuleName, rootError, testCounts } from "./diagnose.ts";
import { addEvidence, registryValuesOf } from "./evidence.ts";
import { attribute, networkVerdict, offlineVerdict, rerunsOnline } from "./attribute.ts";
import type { GroundContext } from "./attribute.ts";
import type { AttributionInput } from "./attribute.ts";
import { fmtDuration } from "./format.ts";
import { SUDO } from "./patterns.ts";
import { digestOf } from "./images.ts";
import type { SidecarServiceKey } from "./images.ts";
import { replayInstructions } from "./instructions.ts";
import { LANGUAGES, codesOfTool, ecosystemOf, languageOf } from "./languages/index.ts";
import { goToolchainEnv } from "./languages/go.ts";
import { crateNameForFile, scopeCargoCommandToCrate } from "./languages/rust.ts";
import { refreshTargetedTestsSignal } from "./signals.ts";
import { isPythonCommand, isRepoLocalPythonModule, isUnsupportedGroupOption, rewriteUnsupportedGroupInstall, withVenvPath } from "./languages/python.ts";
import {
  RUBY_CONTAINER_DEFERRED,
  RUBY_PROBE_COMMAND,
  bundleGemfileOfCommand,
  ciRubyDiscoveryGap,
  parseRubyProbe,
  parseRubyVersion,
  rubyContainerEnv,
  rubyContainerEquivalenceGap,
  rubyIsolationDirs,
  rubyLockfileFor,
  rubyTestCounts,
  rubyTestCoverageGap,
  rubyVersionDrift,
} from "./languages/ruby.ts";
import type { RubyRuntimeProbe } from "./languages/ruby.ts";
export { RUBY_CONTAINER_DEFERRED };
import { ciCommands } from "./plan/ci.ts";
import { rubricQ6Thresholds } from "./levels.ts";
import { LINT_CANARIES, TYPE_CANARIES, allSites, applySite, atLook, calibratedFaultEstimate, carriedCap, chooseSites, chooseSitesWithFreshSlice, estimateRule, faultEstimate, faultId, faultsVerdict, freshFaultSalt, keepPlanting, killRateOf, lintCanarySite, runLintCanary, runTypeCanary, scopedCommand, sourceFileReach, sourceFiles, summarizeSaltSlices, targetFiles, testsReaching, typeCanarySite, typeCanarySites, withCanary, withControlComment } from "./mutate.ts";
import type { CalibratedFaultEstimate, MissedFaultSite, PersistentMissedResult, Site } from "./mutate.ts";
import { typecheckProbe } from "./languages/probes.ts";
import { Progress, budgetSummary } from "./progress.ts";
import { redact, tail } from "./redact.ts";
import type { Rubric } from "./rubric.ts";
import { SUDO_SHIM_MARK, disposeHome, endGroups, runCommand, scrubbedEnv } from "./run.ts";
import type { RunOutcome } from "./run.ts";
import type { Attribution, Audit, AuditServiceCheckRecord, CommandKind, CondId, Component, ContractCommand, Diagnosis, Evidence, ImageRun, Mutant, Profile, Strength, Where } from "./types.ts";
import { onTeardown, removeOrphanedTempDirs, tempDir, tryRemoveTree } from "./teardown.ts";
import type { TempDir } from "./teardown.ts";
import { addDays, assertFreeSpace, containedPath, exists, fail, git, treeBytes, listFiles, randomHex, readJson, readText, sha256, today, writeJson } from "./util.ts";
import { blockedBy, commandsFor } from "./score.ts";
import { structuralArtifacts } from "./discover/inventory.ts";
import { BUDGET_OUT, CUT_OFF, completedReplayComponents, componentInstructions, componentsContract, needsRepoWideExecutor, needsRepoWideExecutorFor } from "./scope.ts";
import { guideFolders, makeRecipe, ownPackageNames } from "./static.ts";
import { SUPPORTED_DOC, notSupportedReason } from "./support.ts";
import { HELD_OUT_NETWORK, heldOutBudget, heldOutCheck, scoredHeldOutBudget, scoredHeldOutCheck } from "./heldout.ts";
import type { HeldOutInput } from "./heldout.ts";
import { loadSealedAudit, readHistory } from "./history.ts";
import { cleanTempPrefix, gitObjectsBytes, paths, plantSeed, refreshTree } from "./workspace.ts";
import type { ResumeState } from "./workspace.ts";
import { GIT_IDENTITY_CONFIG, canCutNetwork, canaryFailure, detectDisposableVm, normalizedEnv, offlineCommand, provesIn, restoreHomeCaches, runCanary, runMetadataEgressCheck, snapshotHomeCaches, thisMachine, unclearMachineNote, wipeOnlineCaches } from "./proofenv.ts";
import type { Canary, MetadataEgressCheck, ProofEnv, VmDetection } from "./proofenv.ts";
import { loadRubric } from "./rubric.ts";
import { lease } from "./session.ts";
import { DisposableVmBootstrapper, isMissingPythonVenvError } from "./vm-bootstrap.ts";

export interface Executor {
  where: Where;
  strength: Strength;
  image: string | null;
  // Who picked the image: a tool missing from one the repo declared is the repo's to add.
  imageSource: "audit" | "override" | "repo" | null;
  root: string;
  // imageUser: the repo's declared setup, run as its image's own user rather than an ordinary one.
  // registry: a setup step (the doctor or an install), the only commands the registry variables reach.
  // env: variables the command runs with, such as the literal ones a CI workflow sets for it.
  exec(command: string, cwd: string, timeoutSec: number, opts?: { imageUser?: boolean; registry?: boolean; env?: Record<string, string> }): Promise<RunOutcome>;
  offline(): boolean;
  // Turns the network back on after offline(), for one experiment; false when it can't.
  online?(): boolean;
  // Attaches an audit-owned Docker --internal sidecar network so offline tests/smoke probes can
  // reach local sidecars by DNS alias after public egress networks are detached.
  attachInternalNetwork?(network: string, aliases?: string[]): boolean;
  // Detaches an audit-owned Docker --internal sidecar network before network removal.
  detachInternalNetwork?(network: string): boolean;
  // Adds a tool the image the audit picked lacks, with the network on; false when it can't.
  addTool?(tool: string): boolean;
  // Whether the last offline() call cut the network; null before it runs and on the host.
  networkOff: boolean | null;
  close(): void;
  // Set when nothing may run here, with the reason: every command is recorded as not run, blocked by it.
  unavailable?: string;
  // exec without the ban on rerunning a command line that timed out: a run with a planted fault is
  // different code, even when the command line is the same.
  execFresh?: Executor["exec"];
  // The uid the repo's commands should run as, for the canary; null when it's the image's own user.
  runUser?: string | null;
  // Throwaway HOME directory for host / disposable VM executors.
  homeDir?: string;
  // True on an auto-detected disposable Cursor Cloud Agent VM where sudo is allowed.
  allowSudo?: boolean;
  // Result of probing cloud metadata IPs during online phases on disposable VMs.
  metadataEgress?: MetadataEgressCheck | null;
  blockedBy?: string | null;
  checkMetadataEgress?(): Promise<MetadataEgressCheck>;
  // Updates environment variables for subsequent commands in this executor (e.g. disposable-VM bootstrap).
  setEnv?(vars: Record<string, string>): void;
  // Registers conditional env overrides evaluated per command (cwd, command) so overrides like
  // RUSTUP_TOOLCHAIN=stable never leak into sibling crates that declare a rust-toolchain.toml pin.
  setScopedEnv?(vars: Record<string, string>, appliesTo: (cwd: string, command: string) => boolean): void;
  // Prepends a directory to PATH for subsequent commands in this executor (idempotent).
  prependPath?(dir: string): void;
}

export const RAN_OUT_BEFORE = "not run again: this command line timed out earlier in this audit";

// A command line that timed out once is never run again in the same audit, on any executor, so a
// server or a stalled install can't spend its timeout over and over. The repeat returns at once,
// as timed out, with the reason in its output.
export function banRepeats(ex: Executor, timedOut: Set<string>): Executor {
  if (ex.execFresh) return ex;
  const raw = ex.exec;
  ex.execFresh = raw;
  ex.exec = async (command, cwd, timeoutSec, opts) => {
    const key = `${cwd}\u0000${command}`;
    if (timedOut.has(key)) return { exitCode: null, timedOut: true, durationMs: 0, output: `readiness: ${RAN_OUT_BEFORE}` };
    const out = await raw(command, cwd, timeoutSec, opts);
    if (out.timedOut) timedOut.add(key);
    return out;
  };
  return ex;
}

export const SUDO_REFUSED = "not run on the host: it uses sudo, which the audit only runs inside a container";
export const NETWORK_ON = "the network couldn't be switched off for the test phase, so this pass doesn't prove a clean checkout";
export const PLANTED_ONLINE = "planted with the network on, because the tests pass only with it on";
export const NEEDS_NETWORK = "the tests pass only with the network on, and it couldn't be switched back on to plant faults";

export { registryValuesOf };

// Host mode: the repo's commands run on this machine instead of in a container. Only on the user's
// explicit yes (`--allow-host`, which sets this variable), never as a fallback.
export { ALLOW_HOST_ENV };

export function hostAllowed(explicit?: boolean): boolean {
  return explicit ?? process.env[ALLOW_HOST_ENV] === "1";
}

// The user's yes to host mode, as the session holds it, copied into the audit: the seal deletes the
// session, and the report has to show whether anyone was asked. Null when host mode ran on the flag
// alone. Untouched when nothing ran on the host.
export function recordHostConsent(audit: Audit, repo: string): void {
  if (!audit.environment.hostMode && !audit.evidence.some((e) => e.where === "host")) return;
  const l = lease(repo);
  const grant = l.valid ? l.session?.grant : null;
  audit.environment.hostConsent = grant ? { note: redact(grant.note).slice(0, 300), at: grant.at } : null;
}

export const HOST_NOT_ALLOWED = `host mode wasn't allowed (--allow-host), so no repo command ran outside a container`;

// Why no runtime was found. With --runtime none (or SA_READINESS_RUNTIME=none) a runtime may well be
// installed, so the reason says the audit turned it off: an agent that sees `docker info` succeed
// then has no contradiction to probe with a container of its own.
export function noRuntimeReason(preference: string): string {
  if (preference === "none") return "no container runtime: this audit was run with container runtimes turned off (--runtime none or SA_READINESS_RUNTIME=none)";
  return `no container runtime on this machine: ${preference === "auto" ? "docker info" : `${preference} info`} didn't answer`;
}
export const HOST_MODE_NOTE = "host mode was allowed: the repo's commands ran on this machine as this user, outside a container, with a throwaway home and no account credentials, but they could read this user's local files; it isn't a sandbox, and Level 1 can't be proved there";
export function vmModeNote(vm: VmDetection): string {
  return `host mode was allowed on ${vm.label}, detected by ${vm.signals.join(" and ")}: the repo's commands ran on that machine as its user, outside a container, with a throwaway home and no account credentials; they could read its local files, which a disposable VM holds only for this run, and the secrets injected into it. A pass there proves the VM as provisioned, including its preinstalled tools and running services, which a clean container may not have`;
}

// Linux, macOS and cloud agents. The audit drives its container through bash on the host and its
// host mode runs bash, joins PATH with ":" and writes bash shims, none of which native Windows has.
export function assertPlatformSupported(platform: string = process.platform): void {
  if (platform === "win32") fail(`The audit doesn't run on native Windows: ${notSupportedReason("windows")}. See ${SUPPORTED_DOC} in the skill.`);
}

// A path from .cursor/environment.json, refused when it leaves the audited tree.
export function insideTree(root: string, ...parts: string[]): string {
  return containedPath(root, parts, ".cursor/environment.json");
}

export const assertHostFallbackSupported = assertPlatformSupported;

// allowHost: the user's yes for this run; without it the opt-in variable decides. Refused otherwise,
// so `readiness run` needs the same yes as a replay in host mode.
export function hostExecutor(root: string, registryEnv: string[], inheritEnv: boolean, where: Where = "fresh_copy", allowHost?: boolean, hostOpts: { allowSudo?: boolean } = {}): Executor {
  assertPlatformSupported();
  if (!hostAllowed(allowHost)) fail(`This runs the repo's commands on this machine, outside a container, which needs the user's yes first: ${HOST_NOT_ALLOWED}. Ask the user, then rerun with --allow-host.`);
  const allowSudo = Boolean(hostOpts.allowSudo);
  // --inherit-env is host mode's alone: a container never inherits this shell's variables.
  const setupEnv = scrubbedEnv({ registryEnv, inheritEnv, allowSudo, disposableVm: where === "disposable_vm" });
  const gitConfig = join(setupEnv.HOME, "readiness-gitconfig");
  writeFileSync(gitConfig, GIT_IDENTITY_CONFIG);
  Object.assign(setupEnv, normalizedEnv(gitConfig));
  const env = { ...setupEnv };
  for (const k of registryEnv) delete env[k];
  // Each command's process group, so a service a start step left in the background on this machine
  // ends with the replay, or when it is stopped, instead of outliving the audit.
  const groups = new Set<number>();
  const dropGroups = onTeardown(() => endGroups(groups));
  const scopedEnvs: { vars: Record<string, string>; appliesTo: (cwd: string, command: string) => boolean }[] = [];
  return {
    where,
    strength: "executed",
    image: null,
    imageSource: null,
    root,
    allowSudo,
    exec: (command, cwd, timeoutSec, opts) => {
      if (!allowSudo && SUDO.test(command)) return Promise.resolve({ exitCode: null, timedOut: false, durationMs: 0, output: `readiness: ${SUDO_REFUSED}` });
      let runEnv: Record<string, string> = opts?.registry ? setupEnv : env;
      for (const s of scopedEnvs) {
        if (s.appliesTo(cwd, command)) runEnv = { ...runEnv, ...s.vars };
      }
      if (opts?.env) runEnv = { ...runEnv, ...opts.env };
      return runCommand(command, join(root, cwd), runEnv, timeoutSec, groups);
    },
    offline: () => false,
    networkOff: null,
    close: () => {
      dropGroups();
      try {
        endGroups(groups);
      } finally {
        disposeHome(setupEnv);
      }
    },
    runUser: process.getuid ? String(process.getuid()) : null,
    homeDir: setupEnv.HOME,
    setEnv: (vars) => {
      Object.assign(setupEnv, vars);
      Object.assign(env, vars);
    },
    setScopedEnv: (vars, appliesTo) => {
      scopedEnvs.push({ vars, appliesTo });
    },
    prependPath: (dir) => {
      for (const target of [setupEnv, env]) {
        const parts = (target.PATH ?? "").split(delimiter).filter(Boolean);
        if (!parts.includes(dir)) target.PATH = [dir, ...parts].join(delimiter);
      }
    },
  };
}

export interface VmExecutorOptions {
  canCutNetwork?: () => boolean;
  checkMetadataEgress?: (ex: Executor) => Promise<MetadataEgressCheck>;
  snapshotHome?: (homeDir: string, snapshotDir: string) => boolean;
  restoreHome?: (homeDir: string, snapshotDir: string) => boolean;
  wipeCaches?: (homeDir: string, sinceMs: number) => number;
  allowSudo?: boolean;
}

// Host mode on a disposable cloud VM: the same scrubbed copy, which proves Level 1 when the rubric
// says a disposable VM does. The test phase runs with the network cut where the VM allows it.
// Online phases verify cloud metadata IPs (169.254.169.254, fd00:ec2::254) are unreachable, and
// offline confirmation after an online retry restores pre-online HOME caches cleanly.
export function vmExecutor(root: string, registryEnv: string[], inheritEnv: boolean, proves: boolean, vmOpts: VmExecutorOptions = {}): Executor {
  const ex = hostExecutor(root, registryEnv, inheritEnv, "disposable_vm", true, { allowSudo: Boolean(vmOpts.allowSudo) });
  const raw = ex.exec;
  const rawClose = ex.close;
  const homeDir = ex.homeDir!;
  const canCut = vmOpts.canCutNetwork ?? canCutNetwork;
  const checkMeta = vmOpts.checkMetadataEgress ?? ((target: Executor) => runMetadataEgressCheck(target));
  const snapHome = vmOpts.snapshotHome ?? snapshotHomeCaches;
  const restHome = vmOpts.restoreHome ?? restoreHomeCaches;
  const wipeHome = vmOpts.wipeCaches ?? wipeOnlineCaches;
  let cut = false;
  let metadataChecked = false;
  let probingMetadata = false;
  let blockedBy: string | null = null;
  let reconnectedOnline = false;
  let onlineStartedMs: number | null = null;
  let snapshotTemp: TempDir | null = null;
  let snapshotDir: string | null = null;
  let snapshotReady = false;

  ex.strength = proves ? "clean_replay" : "executed";
  ex.metadataEgress = null;
  ex.blockedBy = null;
  ex.checkMetadataEgress = async () => {
    probingMetadata = true;
    try {
      const meta = await checkMeta(ex);
      metadataChecked = true;
      ex.metadataEgress = meta;
      blockedBy = meta.reachableIps.length > 0 ? (meta.blocked_by ?? meta.detail) : null;
      ex.blockedBy = blockedBy;
      return meta;
    } finally {
      probingMetadata = false;
    }
  };
  ex.exec = async (command, cwd, timeoutSec, opts) => {
    if (!cut && !probingMetadata && !command.includes("readiness-canary")) {
      if (!metadataChecked) await ex.checkMetadataEgress!();
      if (blockedBy) {
        return {
          exitCode: null,
          timedOut: false,
          durationMs: 0,
          output: `readiness: blocked (${blockedBy}): ${ex.metadataEgress?.detail ?? "cloud metadata endpoint reachable during online phase"}\n`,
        };
      }
    }
    return raw(cut && !SUDO.test(command) ? offlineCommand(command) : command, cwd, timeoutSec, opts);
  };
  ex.offline = () => {
    if (reconnectedOnline) {
      reconnectedOnline = false;
      const restored = snapshotReady && snapshotDir ? restHome(homeDir, snapshotDir) : false;
      if (!restored && onlineStartedMs !== null) wipeHome(homeDir, onlineStartedMs);
    }
    cut = canCut();
    ex.networkOff = cut;
    return cut;
  };
  ex.online = () => {
    if (cut) {
      if (!snapshotTemp) {
        snapshotTemp = tempDir("readiness-home-snap-");
        snapshotDir = join(snapshotTemp.path, "snap");
      }
      onlineStartedMs = Date.now();
      snapshotReady = snapHome(homeDir, snapshotDir!);
      reconnectedOnline = true;
    }
    cut = false;
    ex.networkOff = false;
    return true;
  };
  ex.close = () => {
    try {
      rawClose();
    } finally {
      snapshotTemp?.dispose();
      snapshotTemp = null;
      snapshotDir = null;
    }
  };
  return ex;
}

// Nothing runs: no container runtime or a container that didn't start, and host mode not allowed.
// Every command is recorded as not run, blocked by the reason, so the result is unproven here.
export function unavailableExecutor(root: string, reason: string): Executor {
  return {
    where: "container",
    strength: "clean_replay",
    image: null,
    imageSource: null,
    root,
    exec: () => Promise.resolve({ exitCode: null, timedOut: false, durationMs: 0, output: `readiness: not run: ${reason}` }),
    offline: () => false,
    networkOff: null,
    close: () => {},
    unavailable: reason,
  };
}

export function containerExecutor(session: ContainerSession, root: string, imageSource: Executor["imageSource"] = "audit", baseEnv?: Record<string, string>): Executor {
  const ex: Executor = {
    where: "container",
    strength: "clean_replay",
    image: session.image,
    imageSource,
    root,
    exec: (command, cwd, timeoutSec, opts) =>
      session.exec(withVenvPath(command), cwd, timeoutSec, baseEnv ? { ...opts, env: { ...baseEnv, ...opts?.env } } : opts),
    offline: () => (ex.networkOff = session.disconnectNetwork()),
    online: () => session.reconnectNetwork(),
    attachInternalNetwork: (network, aliases) => session.attachInternalNetwork(network, aliases),
    detachInternalNetwork: (network) => session.detachInternalNetwork(network),
    addTool: (tool) => {
      const back = session.offline && session.reconnectNetwork();
      try {
        const ok = session.asImageUser(addToolCommand(tool), 300000).ok;
        if (ok && (back || session.postInstallSnapshot)) {
          const refreshed = session.refreshPostInstallSnapshot();
          if (back && !refreshed && session.postInstallSnapshot) return false;
        }
        return ok;
      } finally {
        if (back) ex.networkOff = session.disconnectNetwork();
      }
    },
    networkOff: null,
    close: () => session.stop(),
    runUser: session.user ? session.user.split(":")[0] : null,
  };
  return ex;
}

const KIND_CHECK: Record<CommandKind, { check: string; condition?: CondId }> = {
  doctor: { check: "bootstrap.cold_replay" },
  install: { check: "bootstrap.cold_replay", condition: "clean.install" },
  build: { check: "bootstrap.cold_replay", condition: "clean.build" },
  start: { check: "bootstrap.cold_replay" },
  lint: { check: "verify.canonical_interface", condition: "commands" },
  typecheck: { check: "verify.canonical_interface", condition: "commands" },
  test: { check: "bootstrap.cold_replay", condition: "clean.test" },
};

// A test run's counts, by the component's language file when it reads its own runner.
export function countTests(profile: Profile | null | undefined, component: string, output: string): ReturnType<typeof testCounts> {
  const text = output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
  const comp = profile?.components.find((c) => c.id === component);
  const own = comp ? hooked(comp)?.testCounts : undefined;
  return (own ? own(text) : null) ?? testCounts(text);
}

// Detailed runner counts including skipped tests, used for bounded sandboxSkipTags enforcement.
export function countTestsDetailed(profile: Profile | null | undefined, component: string, output: string): DetailedTestCounts | null {
  const parsed = parseSkippedTests(output);
  if (parsed) return parsed;
  const basic = countTests(profile, component, output);
  if (!basic) return null;
  return { ...basic, skipped: Math.max(0, basic.total - basic.passed - basic.failed) };
}

export function validateOfflineSkips(tree: string, profile: Profile | null | undefined, component: string, output: string, testFiles: string[], hasDependencies?: boolean): SandboxSkipEvaluation {
  const loaded = loadPolicy(tree, profile ?? undefined);
  const policy = componentPolicy(loaded, component);
  return evaluateSandboxSkips({ output, policy, tree, testFiles, hasDependencies });
}

// Whether output says the code doesn't compile, by the component's language file when it has a rule.
function compileFailed(comp: Component, output: string, kind: CommandKind): boolean {
  const own = languageOf(comp.language)?.mutation?.compileError;
  return own ? own(output) : diagnose(output, false, kind).cause === "compile";
}

export interface PhaseResult {
  cmd: ContractCommand;
  status: "pass" | "fail" | "not_run";
  outcome: RunOutcome | null;
  diagnosis: Diagnosis | null;
  note: string;
  blocked?: string;
  // Where it ran, when the replay used more than one image.
  executor?: Executor;
  // Whose failure it is, when an experiment decided it.
  attribution?: Attribution;
  // The rerun, with the network on, of a test run that failed with it cut.
  networkOn?: boolean;
  // On a pass after a failed rerun with the network on: what that rerun failed on.
  flaky?: string;
  // On a test run that failed with the network cut and then passed with it on: one more run with it
  // cut, which decides the offline condition and never the command's own result.
  confirmation?: PhaseResult;
}

export const INSTALL_BLOCKED = "not run because the install was blocked on this machine";

export interface WorkspacePackage {
  name: string;
  path: string;
}

// Every workspace package's name and folder, assessed or not, so a missing sibling is recognised.
export function workspacePackages(root: string, profile: Profile): WorkspacePackage[] {
  const dirs = [...profile.components.map((c) => c.path), ...profile.satellites.filter((s) => s.toolchain === "Node").map((s) => s.path)];
  return [...new Set(dirs)].flatMap((path) => {
    const f = join(root, path, "package.json");
    if (!exists(f)) return [];
    try {
      const name = readJson<{ name?: string }>(f).name;
      return name ? [{ name, path }] : [];
    } catch {
      return [];
    }
  });
}

const ONLINE_KINDS = new Set<CommandKind>(["doctor", "install", "build", "start"]);

function memoryNote(n: number): string {
  return n ? `; ${n} ${n === 1 ? "run with a planted fault was" : "runs with planted faults were"} stopped at the audit's memory limit, so ${n === 1 ? "it counts" : "they count"} neither way` : "";
}

// The repo's declared environment image didn't build. A base image the runtime couldn't pull is
// this machine's network or registry access, so the install is blocked; any other failure is the
// Dockerfile's, so the install fails for the repo. Either way nothing else runs, and the audit seals.
export function declaredBuildFailure(output: string, dockerfile: string): { result: "fail" | "not_run"; summary: string; blocked?: string; reason: string } {
  const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((l) => l.trim()).filter(Boolean);
  const last = ([...lines].reverse().find((l) => /error|failed|denied|not found/i.test(l)) ?? lines[lines.length - 1] ?? "no output").slice(0, 200);
  const file = `.cursor/${dockerfile}`;
  if (/pull access denied|failed to resolve source metadata|manifest unknown|failed to do request|dial tcp|i\/o timeout|TLS handshake timeout|no such host|toomanyrequests|unauthorized: authentication required/i.test(output)) {
    const blocked = `the base image of the declared environment ${file} couldn't be pulled on this machine (${last})`;
    return { result: "not_run", summary: `install not run: ${blocked}`, blocked, reason: blocked };
  }
  // Only a step of the Dockerfile that ran and failed is the repo's: a platform the image has no
  // manifest for, a full disk or a builder component this machine lacks stops the build first.
  const step = output.match(/ERROR \[[^\]]*\] (RUN [^\n]+)|failed to solve: process "([^"\n]+)" did not complete successfully|The command '([^\n]+)' returned a non-zero code/);
  if (!step) {
    const blocked = `the declared environment image ${file} didn't build on this machine, and no step of it failed (${last})`;
    return { result: "not_run", summary: `install not run: ${blocked}`, blocked, reason: blocked };
  }
  return { result: "fail", summary: `install failed: the declared environment image ${file} doesn't build (${last})`, reason: `the repo's declared environment image ${file} didn't build: ${(step[1] ?? step[2] ?? step[3]).slice(0, 160)} failed` };
}

// Support entries the replay reports as blocked, rather than the scan as not assessed.
export const REPLAY_STACKS = ["task-graph"];

function isPythonMissingModule(cmd: ContractCommand, language?: Component["language"], output?: string): boolean {
  return language === "py" || isPythonCommand(cmd.command) || Boolean(output && PYTHON_MISSING_MODULE.test(output));
}

// A failure that comes from the audit's own environment, not the repo: a tool missing from an image
// the audit picked, a network, TLS or proxy error while the network is on, a sibling workspace
// package the audit didn't build first, or a third-party Python module missing on this machine in
// host/disposable-VM mode. Returns the blocked reason, or undefined for a repo failure.
// arch: this machine's CPU, which a container runs too, as Node names it.
export function environmentLimit(
  ex: Pick<Executor, "where" | "image" | "imageSource"> & { root?: string },
  cmd: ContractCommand,
  d: Diagnosis | null,
  packages: WorkspacePackage[],
  arch: string = process.arch,
  opts?: { output?: string; language?: Component["language"] },
): string | undefined {
  if (!d) return undefined;
  // A step that failed for want of something built for this machine's CPU, on a machine that isn't
  // the x64 hosted CI runs: a repo that builds only for x64 fails here and passes there. On x64 the
  // failure is what hosted CI would see, so it stays the repo's.
  if (d.architecture && arch !== "x64" && (d.architecture.needs === null || d.architecture.needs === arch)) return `the ${cmd.kind} failed on this machine's ${arch} architecture (${d.architecture.detail}), so it can't show whether it passes on the x64 machines hosted CI uses`;
  // The image has Bundler; the gem sits in a Gemfile group the install leaves out, such as rack's
  // optional maintenance group, so the audit's command for it couldn't run.
  if (d.cause === "missing_tool" && d.detail.endsWith(BUNDLE_GAP)) return `${d.detail}, so the audit couldn't run its ${cmd.kind} command`;
  if (d.cause === "missing_tool") {
    if (ex.where !== "container") return `${d.detail} on this machine`;
    if (ex.imageSource !== "repo") return `${d.detail} in the audit's image (${ex.image})`;
  }
  if (d.cause === "missing_ref") return d.detail;
  // A credential or registry the audit wasn't given is access it lacks, and the steps after it are
  // blocked with it: never a repo failure, and never a finding on its own.
  if (d.cause === "registry" || d.cause === "credential") return `${d.detail}: it needs access the audit wasn't given${d.cause === "registry" ? "; pass the credential with --registry-env" : ""}`;
  if (d.cause === "network" && ONLINE_KINDS.has(cmd.kind)) return `the ${cmd.kind} hit ${d.detail}`;
  // The audit picks the user commands run as and the home they share, so this is never the repo's.
  if (d.cause === "permission") return `${d.detail} on this machine`;
  // Out of memory or disk: the audit's memory cap or this machine's disk, which a build that is fine
  // on a bigger machine runs into. Never the repo's failure.
  if (d.cause === "resource") return `${d.detail} on this machine; ${d.limit === "disk" ? "free disk space where the temp folder and the container runtime's storage are (TMPDIR moves the temp folder), then rerun" : ex.where === "container" ? "give the container more with `readiness replay --memory <MB>` (Docker needs that much to give), then rerun" : "rerun on a machine with more memory"}`;
  // A large repo's install can outlast the audit's limit on a slow machine or disk driver.
  if (d.cause === "timeout" && cmd.kind === "install") return `the install ran past the audit's ${Math.max(1, Math.round(cmd.timeoutSec / 60))}-minute limit on this machine`;
  if (d.cause === "missing_module") {
    const mod = missingModuleName(d) ?? d.detail.replace(/^module /, "").replace(/ is missing$/, "");
    const sibling = packages.find((p) => p.path !== cmd.cwd && p.path !== "." && (mod === p.name || mod.startsWith(`${p.name}/`) || mod.includes(`/node_modules/${p.name}/`) || mod.includes(`/${p.path}/`)));
    if (sibling) return `${sibling.name} is a sibling package the audit didn't build first, which isn't supported yet`;
    // Vitest / Node ESM can fail to resolve a workspace sibling's unbuilt dist/ artifact even when
    // `--scope` excluded the sibling from `packages`: detect a workspace symlink under `node_modules`
    // pointing inside `ex.root` whose built output (`dist/`, `build/`, `lib/`, `out/`, `cjs/`, `esm/`) is missing.
    const nmBuilt = mod.match(/(?:^|\/)node_modules\/(@[^/]+\/[^/]+|[^/]+)\/(?:dist|build|lib|out|cjs|esm)\//);
    if (nmBuilt && ex.root) {
      const pkgName = nmBuilt[1];
      const probeRoots = cmd.cwd && cmd.cwd !== "." ? [join(ex.root, cmd.cwd, "node_modules", pkgName), join(ex.root, "node_modules", pkgName)] : [join(ex.root, "node_modules", pkgName)];
      let repoRootReal: string | null = null;
      try { repoRootReal = realpathSync(ex.root); } catch { repoRootReal = null; }
      for (const linkPath of probeRoots) {
        try {
          if (!lstatSync(linkPath).isSymbolicLink()) continue;
          const target = realpathSync(linkPath);
          if (repoRootReal && (target === repoRootReal || target.startsWith(`${repoRootReal}/`)) && !target.includes("/node_modules/")) {
            return `${pkgName} is a sibling package the audit didn't build first, which isn't supported yet`;
          }
        } catch {
          // Not a resolvable symlink at this path; try next candidate.
        }
      }
    }
    if (ex.where !== "container" && isPythonMissingModule(cmd, opts?.language, opts?.output) && !isRepoLocalPythonModule(ex.root, cmd.cwd, mod)) {
      return `Python module ${mod} is not installed on this machine`;
    }
  }
  if (cmd.kind === "test" && opts?.output && isTestcontainersOutputFailure(opts.output)) {
    return `${NESTED_RUNTIME_UNAVAILABLE}: Testcontainers requires a Docker daemon; on non-disposable hosts the audit never mounts /var/run/docker.sock. Run on an auto-detected disposable cloud VM / CI runner with Docker, or declare local sidecars in .agent-readiness/compose.test.yml`;
  }
  return undefined;
}

export interface Budget {
  componentMs: number;
  totalMs: number;
  startedAt: number;
  used: Map<string, number>;
  // A slow toolchain's component budget, where its language file raises the floor.
  floorMs?: Map<string, number>;
}

export function newBudget(componentMinutes: number, totalMinutes: number, floors: Record<string, number> = {}): Budget {
  const floorMs = new Map(Object.entries(floors).filter(([, m]) => m * 60000 > componentMinutes * 60000).map(([id, m]) => [id, m * 60000]));
  return { componentMs: componentMinutes * 60000, totalMs: totalMinutes * 60000, startedAt: Date.now(), used: new Map(), ...(floorMs.size ? { floorMs } : {}) };
}

function componentMs(b: Budget, component: string): number {
  return b.floorMs?.get(component) ?? b.componentMs;
}

// The component budgets a slow toolchain's language file raises, in minutes.
export function budgetFloors(profile: Profile): Record<string, number> {
  const out: Record<string, number> = {};
  for (const c of profile.components.filter((x) => x.assessed)) {
    const m = hooked(c)?.budget?.componentMinutes;
    if (m) out[c.id] = m;
  }
  return out;
}

export function overBudget(b: Budget, component: string): boolean {
  if (Date.now() - b.startedAt > b.totalMs) return true;
  return component !== "*" && (b.used.get(component) ?? 0) > componentMs(b, component);
}

// Seconds of budget left for a component, the whole audit's for "*". A command gets no longer than
// this, so a large repo's install or test run stops at the budget instead of running past it.
export function budgetLeftSec(b: Budget, component: string): number {
  const total = b.totalMs - (Date.now() - b.startedAt);
  const mine = component === "*" ? total : Math.min(total, componentMs(b, component) - (b.used.get(component) ?? 0));
  return Math.max(0, Math.floor(mine / 1000));
}

// The timeout to run with, and whether the budget, not the command's own limit, set it.
// Scale a test command's timeout with large component budgets while capping at 70% of the component
// budget (preserving cmd.timeoutSec as the floor) so legitimate slow suites on 30-45 min budgets
// complete without premature timeouts while still reserving 30% for faults and service checks.
export function effectiveCommandTimeoutSec(cmd: Pick<ContractCommand, "kind" | "timeoutSec">, componentBudgetMs: number): number {
  return cmd.kind === "test" ? Math.max(cmd.timeoutSec, Math.floor((componentBudgetMs * 7) / 10_000)) : cmd.timeoutSec;
}

function capped(b: Budget, component: string, timeoutSec: number): { sec: number; byBudget: boolean } {
  const left = budgetLeftSec(b, component);
  return left < timeoutSec ? { sec: Math.max(1, left), byBudget: true } : { sec: timeoutSec, byBudget: false };
}

export function charge(b: Budget, component: string, ms: number): void {
  b.used.set(component, (b.used.get(component) ?? 0) + ms);
}

function readBytesOrNull(path: string): Buffer | null {
  try {
    return readFileSync(path);
  } catch {
    return null;
  }
}

// Digests of the files a check could rewrite: what the audited commit has under its folder.
function snapshot(root: string, listFrom: string, cwd: string): Map<string, string> {
  const digests = new Map<string, string>();
  for (const f of listFiles(join(listFrom, cwd), { includeHidden: true })) {
    const rel = join(cwd, f);
    const bytes = readBytesOrNull(join(root, rel));
    if (bytes !== null) digests.set(rel, sha256(bytes));
  }
  return digests;
}

function rewritten(root: string, before: Map<string, string>): string[] {
  return [...before].filter(([rel, digest]) => {
    const bytes = readBytesOrNull(join(root, rel));
    return bytes === null || sha256(bytes) !== digest;
  }).map(([rel]) => rel);
}

function restoreCommittedFiles(root: string, tree: string, rels: string[]): void {
  for (const rel of rels) {
    const src = join(tree, rel);
    if (!exists(src)) continue;
    const dst = join(root, rel);
    try {
      cpSync(src, dst, { verbatimSymlinks: true });
    } catch {
      tryRemoveTree(dst);
      try {
        cpSync(src, dst, { verbatimSymlinks: true });
      } catch {
        // Keep the recorded result even if a rewritten target could not be restored.
      }
    }
  }
}

export const REWROTE = "so it rewrites code instead of checking it";

// The work copy keeps the repo's links as they are committed. Node's default rewrites a relative
// link into an absolute path on this machine, which doesn't exist inside the container.
// Immutable `.git/objects/pack/*` files are hardlinked when `from` and `to` share a filesystem
// (falling back to regular copy across mounts) so large repos avoid duplicating packfiles while
// staying 100% bind-mount safe inside Docker containers.
export function copyWorkTree(from: string, to: string): void {
  const srcPack = join(from, ".git", "objects", "pack");
  if (!exists(srcPack)) {
    cpSync(from, to, { recursive: true, verbatimSymlinks: true });
    return;
  }
  const packPrefix = `${srcPack}/`;
  cpSync(from, to, {
    recursive: true,
    verbatimSymlinks: true,
    filter: (src) => src !== srcPack && !src.startsWith(packPrefix),
  });
  const dstPack = join(to, ".git", "objects", "pack");
  mkdirSync(dstPack, { recursive: true });
  for (const name of readdirSync(srcPack)) {
    const srcFile = join(srcPack, name);
    const dstFile = join(dstPack, name);
    try {
      if (statSync(srcFile).isFile()) {
        try {
          linkSync(srcFile, dstFile);
          continue;
        } catch {
          // Cross-device or unsupported filesystem: fall back to a regular copy.
        }
      }
    } catch {
      // Fall through to cpSync.
    }
    cpSync(srcFile, dstFile, { recursive: true, verbatimSymlinks: true });
  }
}

const SAFE_ESCAPE_ROOTS = ["/tmp", "/var/tmp", "/dev/shm", "/proc", "/sys", "/etc", "/opt", "/usr"];

function isWithinDir(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function tryRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function expandTildePath(raw: string): string {
  if (raw === "~") return process.env.HOME || homedir();
  if (raw.startsWith("~/")) return join(process.env.HOME || homedir(), raw.slice(2));
  return raw;
}

function isSafeAbsoluteDir(
  target: string,
  exRoots: readonly string[],
  sourceRoots: readonly string[],
  where?: Executor["where"],
): { escaped: boolean; hitsSource: boolean } {
  const resolved = resolve(expandTildePath(target));
  const candidates = [resolved];
  if (exists(resolved)) {
    const real = tryRealpath(resolved);
    if (real !== resolved) candidates.push(real);
  }
  if (candidates.some((c) => exRoots.some((r) => isWithinDir(c, r)))) {
    return { escaped: false, hitsSource: false };
  }
  if (sourceRoots.length > 0 && candidates.some((c) => sourceRoots.some((r) => isWithinDir(c, r)))) {
    return { escaped: true, hitsSource: true };
  }
  if (
    sourceRoots.length > 0 &&
    candidates.some((c) => c !== "/" && !SAFE_ESCAPE_ROOTS.includes(c) && sourceRoots.some((r) => isWithinDir(r, c)))
  ) {
    return { escaped: true, hitsSource: true };
  }
  if (resolved === "/" || SAFE_ESCAPE_ROOTS.some((prefix) => isWithinDir(resolved, prefix))) {
    return { escaped: false, hitsSource: false };
  }
  if (where === "disposable_vm") {
    return { escaped: false, hitsSource: false };
  }
  return { escaped: true, hitsSource: false };
}

const SHELL_HEREDOC_EXEC_RE =
  /(?:^|[;&|(\n])\s*(?:(?:exec|command|time)\s+)*(?:(?:\/[\w./-]*\/)?env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*(?:(?:\/[\w./-]*\/)?(?:ba|z|da|k|a)?sh|source|\.)(?:\s|$)/;

const PIPE_TO_SHELL_RE =
  /\|\s*(?:(?:exec|command|time)\s+)*(?:(?:\/[\w./-]*\/)?env\s+)?(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*(?:\/[\w./-]*\/)?(?:ba|z|da|k|a)?sh(?:\s|$)/;

function stripShellCommentsAndHeredocs(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let heredocEnd: { delim: string; stripTabs: boolean; keepBody: boolean } | null = null;
  for (const line of lines) {
    if (heredocEnd) {
      const candidate = heredocEnd.stripTabs ? line.replace(/^\t+/, "") : line;
      if (candidate.trim() === heredocEnd.delim) {
        heredocEnd = null;
        continue;
      }
      if (heredocEnd.keepBody && !/^\s*#/.test(line)) out.push(line);
      continue;
    }
    if (/^\s*#/.test(line)) continue;
    out.push(line);
    const hd = line.match(/<<(-?)\s*(?:\\?['"]?([A-Za-z_][A-Za-z0-9_-]*)['"]?)/);
    if (hd && !/<<</.test(line)) {
      const beforeHd = line.slice(0, hd.index ?? 0);
      const afterHd = line.slice((hd.index ?? 0) + hd[0].length);
      const feedsShell = SHELL_HEREDOC_EXEC_RE.test(beforeHd) || PIPE_TO_SHELL_RE.test(afterHd);
      heredocEnd = { delim: hd[2], stripTabs: hd[1] === "-", keepBody: feedsShell };
    }
  }
  return out.join("\n");
}

function referencedLocalScripts(text: string): string[] {
  const found = new Set<string>();
  const re =
    /(?:^|[;&|(\n]\s*)(?:(?:bash|sh|zsh|dash|ash|source|\.)\s+(?:-[A-Za-z]+\s+)*)?(?:"([^"\n$]+\.(?:sh|bash|zsh))"|'([^'\n]+\.(?:sh|bash|zsh))'|((?:\.\/|\.\.\/|\/|~\/|[\w.-]+\/)[^\s;&|)`'"$]+\.(?:sh|bash|zsh)))/gm;
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? m[2] ?? m[3] ?? "").trim();
    if (raw) found.add(raw);
  }
  return [...found];
}

// Inspect a declared `.cursor/environment.json` install or start command (and any local scripts
// it invokes) before executing it outside a container. Cloud Agent environment scripts often
// hardcode `cd /abs/path/to/live/repo` (or `git -C` / `npm --prefix`), which escapes the isolated
// replay worktree, mutates the user's live checkout, and leaves the replay tree without dependencies.
export function declaredScriptEscape(
  exRoot: string,
  cmd: Pick<ContractCommand, "kind" | "cwd" | "command" | "source">,
  sourceRepo?: string,
  opts: { where?: Executor["where"] } = {},
): string | null {
  if (!cmd.source.startsWith(".cursor/environment.json")) return null;
  if (cmd.kind !== "install" && cmd.kind !== "start") return null;
  const exRoots = [...new Set([resolve(exRoot), tryRealpath(exRoot)])];
  const sourceRoots = sourceRepo ? [...new Set([resolve(sourceRepo), tryRealpath(sourceRepo)])] : [];
  const baseDir = cmd.cwd && cmd.cwd !== "." ? resolve(exRoot, cmd.cwd) : resolve(exRoot);
  const cdRe = /(?:^|[;&|(\n])\s*(?:builtin\s+)?(?:cd|pushd)\s+(?:(?:--?|-[LP])\s+)*(?:"((?:\/|~\/)[^"\n$`]*)"|'((?:\/|~\/)[^'\n]*)'|((?:\/|~\/)[^\s;&|)`'"$]*))/gm;
  const dirFlagRe = /(?:^|[\s;&|(])(?:git\s+-C|--prefix(?:=|\s+)|--cwd(?:=|\s+)|--dir(?:=|\s+)|-C\s+)\s*(?:"((?:\/|~\/)[^"\n$`]*)"|'((?:\/|~\/)[^'\n]*)'|((?:\/|~\/)[^\s;&|)`'"$]*))/gm;
  const visited = new Set<string>();

  const inspectText = (text: string, label: string, depth: number): string | null => {
    const body = stripShellCommentsAndHeredocs(text);
    for (const m of body.matchAll(cdRe)) {
      const target = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      if (!target) continue;
      const verdict = isSafeAbsoluteDir(target, exRoots, sourceRoots, opts.where);
      if (verdict.escaped) {
        return verdict.hitsSource
          ? `${label} hardcodes \`cd ${target}\`, which escapes the isolated replay worktree into the live checkout`
          : `${label} hardcodes \`cd ${target}\` to an absolute path outside the isolated replay worktree`;
      }
    }
    for (const m of body.matchAll(dirFlagRe)) {
      const target = (m[1] ?? m[2] ?? m[3] ?? "").trim();
      if (!target) continue;
      const verdict = isSafeAbsoluteDir(target, exRoots, sourceRoots, opts.where);
      if (verdict.escaped && verdict.hitsSource) {
        return `${label} targets \`${target}\`, which escapes the isolated replay worktree into the live checkout`;
      }
    }
    if (depth >= 2) return null;
    for (const ref of referencedLocalScripts(body)) {
      const expanded = expandTildePath(ref);
      if (isAbsolute(expanded)) {
        const verdict = isSafeAbsoluteDir(expanded, exRoots, sourceRoots, opts.where);
        if (verdict.escaped) {
          return verdict.hitsSource
            ? `${label} invokes \`${ref}\`, which escapes the isolated replay worktree into the live checkout`
            : `${label} invokes \`${ref}\` outside the isolated replay worktree`;
        }
        continue;
      }
      const candidate = resolve(baseDir, ref);
      const candReal = exists(candidate) ? tryRealpath(candidate) : candidate;
      if (!exRoots.some((r) => isWithinDir(candReal, r))) {
        return `${label} invokes \`${ref}\`, which resolves outside the isolated replay worktree`;
      }
      if (!exists(candReal) || visited.has(candReal)) continue;
      try {
        if (!statSync(candReal).isFile()) continue;
        visited.add(candReal);
        const content = readFileSync(candReal, "utf8").slice(0, 65536);
        const nested = inspectText(content, `${label} (${ref})`, depth + 1);
        if (nested) return nested;
      } catch {
        // Ignore unreadable script files and let execution handle them normally.
      }
    }
    return null;
  };

  return inspectText(cmd.command, `the declared ${cmd.kind} command`, 0);
}

function hasDeclaredJsDependencies(dir: string): boolean {
  const pkgPath = join(dir, "package.json");
  if (!exists(pkgPath)) return false;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    const deps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    return Object.entries(deps).some(([, v]) => typeof v === "string" && !v.startsWith("workspace:"));
  } catch {
    return false;
  }
}

function hasJsInstallArtifact(exRoot: string, compDir: string): boolean {
  const rootResolved = resolve(exRoot);
  let cur = resolve(compDir);
  for (;;) {
    const nm = join(cur, "node_modules");
    if (exists(nm)) {
      try {
        if (readdirSync(nm).length > 0) return true;
      } catch {
        // Ignore unreadable directory.
      }
    }
    if (exists(join(cur, ".pnp.cjs")) || exists(join(cur, ".pnp.mjs"))) return true;
    if (cur === rootResolved) break;
    const parent = dirname(cur);
    if (parent === cur || !isWithinDir(parent, rootResolved)) break;
    cur = parent;
  }
  return false;
}

function hasDeclaredPythonDependencies(dir: string): boolean {
  const req = join(dir, "requirements.txt");
  if (exists(req)) {
    try {
      const lines = readFileSync(req, "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#") && !l.startsWith("-"));
      if (lines.length > 0) return true;
    } catch {
      // Ignore unreadable file.
    }
  }
  const pyproject = join(dir, "pyproject.toml");
  if (exists(pyproject)) {
    try {
      const text = readFileSync(pyproject, "utf8");
      if (/\bdependencies\s*=\s*\[\s*["'][^"']+["']/.test(text)) return true;
      if (/\[tool\.poetry\.dependencies\][\s\S]*?\n(?!python\s*=)[A-Za-z0-9_.-]+\s*=/.test(text)) return true;
      if (/\[dependency-groups\][\s\S]*?["'][^"']+["']/.test(text)) return true;
    } catch {
      // Ignore unreadable file.
    }
  }
  return false;
}

function firstDeclaredPythonPackage(dir: string): string | null {
  const req = join(dir, "requirements.txt");
  if (exists(req)) {
    try {
      for (const raw of readFileSync(req, "utf8").split("\n")) {
        const line = raw.replace(/#.*$/, "").trim();
        if (!line || line.startsWith("-")) continue;
        const m = line.match(/^([A-Za-z0-9][A-Za-z0-9_.-]*)/);
        if (m) return m[1];
      }
    } catch {
      // Ignore unreadable file.
    }
  }
  const pyproject = join(dir, "pyproject.toml");
  if (exists(pyproject)) {
    try {
      const text = readFileSync(pyproject, "utf8");
      const depArr = text.match(/\bdependencies\s*=\s*\[\s*["']([A-Za-z0-9][A-Za-z0-9_.-]*)/);
      if (depArr) return depArr[1];
      const poetryDep = text.match(/\[tool\.poetry\.dependencies\][\s\S]*?\n(?!python\s*=)([A-Za-z0-9][A-Za-z0-9_.-]*)\s*=/);
      if (poetryDep) return poetryDep[1];
    } catch {
      // Ignore unreadable file.
    }
  }
  return null;
}

function hasSystemPythonDistribution(pkg: string): boolean {
  const res = spawnSync(
    "python3",
    ["-c", "import importlib.metadata, sys; importlib.metadata.distribution(sys.argv[1])", pkg],
    { encoding: "utf8", timeout: 5000 },
  );
  return res.status === 0;
}

function hasPythonInstallArtifact(exRoot: string, compDir: string, homeDir?: string): boolean {
  const dirs = [compDir, exRoot];
  for (const base of dirs) {
    for (const venv of [".venv", "venv", ".readiness-venv", "__pypackages__", ".tox"]) {
      if (exists(join(base, venv))) return true;
    }
  }
  if (homeDir) {
    const localLib = join(homeDir, ".local", "lib");
    if (exists(localLib)) {
      try {
        for (const entry of readdirSync(localLib)) {
          const sp = join(localLib, entry, "site-packages");
          if (exists(sp) && readdirSync(sp).length > 0) return true;
        }
      } catch {
        // Ignore unreadable home dir.
      }
    }
    for (const poetryVenvs of [join(homeDir, ".cache", "pypoetry", "virtualenvs"), join(homeDir, "cache", "pypoetry", "virtualenvs")]) {
      if (exists(poetryVenvs)) {
        try {
          if (readdirSync(poetryVenvs).length > 0) return true;
        } catch {
          // Ignore unreadable directory.
        }
      }
    }
  }
  // System-wide `pip install -r requirements.txt` (common on disposable VMs and pyenv/conda)
  // writes directly to active site-packages without creating a local `.venv`.
  const firstPkg = firstDeclaredPythonPackage(compDir) ?? firstDeclaredPythonPackage(exRoot);
  if (firstPkg && hasSystemPythonDistribution(firstPkg)) return true;
  return false;
}

// Belt-and-suspenders check after a declared shared `.cursor/environment.json` install exits 0 on
// host/fresh_copy replay: if covered JS/TS or Python components declare dependencies yet zero
// dependency install artifacts exist in the isolated replay tree, the script did not populate the
// replay checkout (for example, it ran against another directory or was a no-op).
export function declaredInstallMissingArtifacts(
  ex: Pick<Executor, "root" | "where" | "homeDir">,
  cmd: Pick<ContractCommand, "kind" | "component" | "source">,
  profile: Profile | null | undefined,
  components: Set<string>,
  hasOwnInstall: Set<string>,
): string | null {
  if (ex.where === "container") return null;
  if (cmd.kind !== "install" || cmd.component !== "*" || !cmd.source.startsWith(".cursor/environment.json")) return null;
  if (!profile) return null;
  const covered = profile.components.filter((c) => c.assessed && components.has(c.id) && !hasOwnInstall.has(c.id));
  const missingJs: string[] = [];
  const missingPy: string[] = [];
  for (const c of covered) {
    const compDir = c.path === "." ? ex.root : join(ex.root, c.path);
    if (c.language === "js" || c.language === "ts") {
      if ((hasDeclaredJsDependencies(compDir) || hasDeclaredJsDependencies(ex.root)) && !hasJsInstallArtifact(ex.root, compDir)) {
        missingJs.push(c.id);
      }
    } else if (c.language === "py") {
      if ((hasDeclaredPythonDependencies(compDir) || hasDeclaredPythonDependencies(ex.root)) && !hasPythonInstallArtifact(ex.root, compDir, ex.homeDir)) {
        missingPy.push(c.id);
      }
    }
  }
  if (missingJs.length === 0 && missingPy.length === 0) return null;
  const parts: string[] = [];
  if (missingJs.length > 0) parts.push(`no node_modules for ${missingJs.join(", ")}`);
  if (missingPy.length > 0) parts.push(`no Python environment for ${missingPy.join(", ")}`);
  return `the declared install exited 0 but left zero dependency artifacts in the isolated replay worktree (${parts.join("; ")})`;
}

export async function runContract(
  ex: Executor,
  contract: ContractCommand[],
  // tree: the audited commit, to list the files a check must leave alone and put them back from.
  // reruns: the experiments a failed test run gets (lib/attribute.ts).
  opts: { components: Set<string>; budget: Budget; registryValues: string[]; repo?: string; tree?: string; onResult?: (r: PhaseResult) => void; afterLint?: (ex: Executor, results: PhaseResult[], components: Set<string>) => Promise<void>; workspacePackages?: WorkspacePackage[]; profile?: Profile | null; reruns?: ("network" | "tool")[]; ground?: (ex: Executor, r: PhaseResult, priorResults?: PhaseResult[]) => GroundContext; vmBootstrap?: DisposableVmBootstrapper },
): Promise<PhaseResult[]> {
  const results: PhaseResult[] = [];
  const push = (r: PhaseResult) => {
    results.push(r);
    opts.onResult?.(r);
  };
  const wanted = (c: ContractCommand) => c.component === "*" || opts.components.has(c.component);
  // Compiled-language linters (go vet, golangci-lint, cargo clippy, staticcheck, dotnet format)
  // never lint JS dist/ outputs and often compile the workspace; run them after Level 1 build and
  // test so Level 2 lint cannot starve Level 1 budget. Keep JS/TS/Python lint before build so
  // write-mode-lint repos whose build writes dist/ stay clean, and clear stale lint caches before
  // any post-build retry.
  const isPostTestLint = (c: ContractCommand): boolean => {
    if (c.kind !== "lint") return false;
    if (/\b(?:go\s+vet|golangci-lint|staticcheck|cargo(?:\s+\+\S+)?\s+clippy|dotnet\s+format)\b/.test(c.command)) return true;
    const lang = opts.profile?.components.find((x) => x.id === c.component)?.language;
    return lang === "go" || lang === "rust" || lang === "java" || lang === "kotlin" || lang === "csharp";
  };
  const order: CommandKind[] = ["doctor", "install", "lint", "build", "start"];
  const isBootStart = (c: ContractCommand) => c.kind === "start" && !c.source.startsWith(".cursor/environment.json");
  const postTestLints = contract.filter((c) => isPostTestLint(c) && !isBootStart(c) && wanted(c)).sort((a, b) => Number(b.component === "*") - Number(a.component === "*"));
  const online = contract.filter((c) => order.includes(c.kind) && !isPostTestLint(c) && !isBootStart(c) && wanted(c)).sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || Number(b.component === "*") - Number(a.component === "*"));
  const offlineCmds = contract.filter((c) => !order.includes(c.kind) && !isBootStart(c) && wanted(c));
  const failedInstalls = new Set<string>();
  const blockedInstalls = new Set<string>();
  const blockedIds = new Set<string>();
  // Components whose own frozen install passed after the shared install was blocked.
  const rescued = new Set<string>();
  const hasOwnInstall = new Set(online.filter((c) => c.kind === "install" && c.component !== "*" && !c.fallbackFor).map((c) => c.component));
  const gated = (cmd: ContractCommand) => {
    if (cmd.kind === "doctor" || cmd.fallbackFor) return false;
    if (failedInstalls.has(cmd.component) && !rescued.has(cmd.component)) return true;
    if (hasOwnInstall.has(cmd.component)) return false;
    return failedInstalls.has("*") && !rescued.has(cmd.component) && !rescued.has("*");
  };
  // Outside a container the repo's commands run on this machine's toolchains. One older than the
  // locked dependencies allow is a limit of the machine, by the language files that check it; each
  // asks this machine for its version once.
  const hostVersions = new Map<string, string | null>();
  const hostEngineGap = async (cwd: string): Promise<Diagnosis | null> => {
    for (const l of LANGUAGES) {
      if (!l.hostGap) continue;
      if (!hostVersions.has(l.id)) {
        const v = await ex.exec(l.hostGap.probe, ".", 30);
        hostVersions.set(l.id, v.exitCode === 0 ? (v.output.trim().split("\n").pop() ?? null) : null);
      }
      const version = hostVersions.get(l.id);
      const gap = version ? l.hostGap.gap(ex.root, cwd, version) : null;
      if (gap) return gap;
    }
    return null;
  };
  const standaloneUninstalled = (cmd: ContractCommand): boolean => {
    if (cmd.kind !== "install" || cmd.component === "*" || cmd.cwd === ".") return false;
    const compDir = join(ex.root, cmd.cwd);
    const hasOwnNodeLock =
      exists(join(compDir, "package-lock.json")) ||
      exists(join(compDir, "pnpm-lock.yaml")) ||
      exists(join(compDir, "yarn.lock")) ||
      exists(join(compDir, "bun.lock")) ||
      exists(join(compDir, "bun.lockb"));
    if (hasOwnNodeLock && !exists(join(compDir, "node_modules"))) return true;
    const hasOwnPyLock = exists(join(compDir, "uv.lock")) || exists(join(compDir, "poetry.lock"));
    if (hasOwnPyLock && !exists(join(compDir, ".venv")) && !exists(join(compDir, ".readiness-venv"))) return true;
    return false;
  };
  const attempt = async (cmd: ContractCommand): Promise<PhaseResult | null> => {
    if (cmd.fallbackFor && (ex.unavailable || (!blockedIds.has(cmd.fallbackFor) && !standaloneUninstalled(cmd)))) return null;
    if (!cmd.command || !cmd.command.trim()) {
      if (cmd.kind === "install") failedInstalls.add(cmd.component);
      return { cmd, status: "not_run", outcome: null, diagnosis: null, note: "not run: empty command" };
    }
    if (ex.unavailable) {
      if (cmd.kind === "install") {
        failedInstalls.add(cmd.component);
        blockedInstalls.add(cmd.component);
        blockedIds.add(cmd.id);
      }
      return { cmd, status: "not_run", outcome: null, diagnosis: null, note: `not run: ${ex.unavailable}`, blocked: ex.unavailable };
    }
    const cutOff = (): PhaseResult => {
      if (cmd.kind === "install") {
        failedInstalls.add(cmd.component);
        blockedInstalls.add(cmd.component);
        blockedIds.add(cmd.id);
      }
      return { cmd, status: "not_run", outcome: null, diagnosis: null, note: "cut off by the time budget", blocked: BUDGET_OUT };
    };
    if (overBudget(opts.budget, cmd.component)) return cutOff();
    if (gated(cmd)) {
      const blocked = blockedInstalls.has(cmd.component) || (blockedInstalls.has("*") && !failedInstalls.has(cmd.component));
      return { cmd, status: "not_run", outcome: null, diagnosis: null, note: blocked ? INSTALL_BLOCKED : "not run because the install failed", blocked: blocked ? "the install was blocked on this machine" : undefined };
    }
    if (ex.where !== "container" && !ex.allowSudo && SUDO.test(cmd.command)) {
      if (cmd.kind === "install") {
        failedInstalls.add(cmd.component);
        blockedInstalls.add(cmd.component);
        blockedIds.add(cmd.id);
      }
      return { cmd, status: "not_run", outcome: null, diagnosis: null, note: SUDO_REFUSED, blocked: `the ${cmd.kind} command uses sudo, which the audit never runs on the host` };
    }
    if (ex.where !== "container") {
      const escapeReason = declaredScriptEscape(ex.root, cmd, opts.repo, { where: ex.where });
      if (escapeReason) {
        if (cmd.kind === "install") {
          failedInstalls.add(cmd.component);
          blockedInstalls.add(cmd.component);
          blockedIds.add(cmd.id);
        }
        return { cmd, status: "not_run", outcome: null, diagnosis: null, note: escapeReason, blocked: escapeReason };
      }
    }
    const compObj = opts.profile?.components.find((c) => c.id === cmd.component);
    const isRubyComp = isRealRubyComponent(compObj);
    const rubyInvolved = isRubyComp || (cmd.component === "*" && Boolean(opts.profile?.components.some((c) => c.assessed && isRealRubyComponent(c))));
    const watched = cmd.kind === "lint" || cmd.kind === "typecheck" ? snapshot(ex.root, opts.tree ?? ex.root, cmd.cwd) : null;
    const installWatched = cmd.kind === "install" && opts.tree && rubyInvolved ? snapshot(ex.root, opts.tree, cmd.cwd) : null;
    const rubyAbsentBeforeInstall: string[] = [];
    if (installWatched && opts.tree) {
      const gemfile = bundleGemfileOfCommand(cmd.command, cmd.env);
      const lock = rubyLockfileFor(opts.tree, cmd.cwd, gemfile || undefined);
      if (lock) {
        const rel = cmd.cwd === "." ? lock : join(cmd.cwd, lock);
        const bytes = readBytesOrNull(join(ex.root, rel));
        if (bytes !== null) installWatched.set(rel, sha256(bytes));
      }
      if (cmd.cwd !== "." && exists(join(opts.tree, "Gemfile.lock"))) {
        const bytes = readBytesOrNull(join(ex.root, "Gemfile.lock"));
        if (bytes !== null) installWatched.set("Gemfile.lock", sha256(bytes));
      }
      const candidates = [
        gemfile ? `${gemfile}.lock` : "Gemfile.lock",
        ".bundle/config",
        "vendor/bundle",
      ].map((f) => (cmd.cwd === "." ? f : join(cmd.cwd, f)));
      for (const rel of candidates) {
        if (!exists(join(ex.root, rel))) rubyAbsentBeforeInstall.push(rel);
      }
    }
    const dirtyBeforeTest = cmd.kind === "test" && opts.tree && isRubyComp ? rewritten(ex.root, snapshot(opts.tree, opts.tree, cmd.cwd)) : [];
    const testWatched = cmd.kind === "test" && opts.tree && isRubyComp ? snapshot(ex.root, opts.tree, cmd.cwd) : null;
    const effectiveTimeoutSec = effectiveCommandTimeoutSec(cmd, opts.budget.componentMs);
    const limit = capped(opts.budget, cmd.component, effectiveTimeoutSec);
    const diskNearlyFullBefore = ex.where !== "container" ? isDiskNearlyFull([ex.root, tmpdir()]) : false;
    const goEnv = ex.where !== "container" && !cmd.env?.GOTOOLCHAIN && process.env.GOTOOLCHAIN !== "local" && opts.tree ? goToolchainEnv(opts.tree, cmd.cwd) : undefined;
    const cmdEnv = goEnv || cmd.env ? { ...goEnv, ...cmd.env } : undefined;
    let out = await ex.exec(cmd.command, cmd.cwd, limit.sec, { imageUser: cmd.source.startsWith(".cursor/environment.json"), registry: cmd.kind === "doctor" || cmd.kind === "install", ...(cmdEnv ? { env: cmdEnv } : {}) });
    charge(opts.budget, cmd.component, out.durationMs);
    if (out.timedOut && limit.byBudget) return cutOff();
    // Disposable Cloud VM auto-bootstrap fallback for missing standard tools (uv, python3-venv,
    // outdated VM rustc) during clean-replay mode only; never runs on developer laptops or read-only.
    let bootstrapNote = "";
    if (opts.vmBootstrap && out.exitCode !== 0 && !out.timedOut && !overBudget(opts.budget, cmd.component)) {
      const recovered = await opts.vmBootstrap.recoverCommandFailure(ex, cmd, out, opts.tree ?? ex.root, contract);
      if (recovered) {
        const retryLimit = capped(opts.budget, cmd.component, effectiveTimeoutSec);
        const retryEnv = recovered.retryEnv || cmdEnv ? { ...cmdEnv, ...recovered.retryEnv } : undefined;
        const retryOut = await ex.exec(recovered.retryCommand, cmd.cwd, retryLimit.sec, { imageUser: cmd.source.startsWith(".cursor/environment.json"), registry: cmd.kind === "doctor" || cmd.kind === "install", ...(retryEnv ? { env: retryEnv } : {}) });
        charge(opts.budget, cmd.component, retryOut.durationMs);
        if (retryOut.timedOut && retryLimit.byBudget) return cutOff();
        if (retryOut.exitCode === 0 && !retryOut.timedOut) {
          out = retryOut;
          bootstrapNote = recovered.note;
        } else if (
          recovered.preserveOriginalOnFailure &&
          (isMissingPythonVenvError(retryOut.output) || /\buv\s+venv\b|error:\s+unexpected\s+uv\s+venv/i.test(retryOut.output))
        ) {
          bootstrapNote = `${recovered.note} (retry failed; kept original diagnosis)`;
        } else {
          out = retryOut;
          bootstrapNote = `${recovered.note} (retry failed)`;
        }
      }
    }
    // If a Python installer rejects PEP 735 `--group` / `--only-group` / `--all-groups` (e.g.
    // pip < 25.1), resolve the groups from pyproject.toml or upgrade pip in the venv and retry.
    let groupFallbackNote = "";
    if (cmd.kind === "install" && out.exitCode !== 0 && !out.timedOut && isUnsupportedGroupOption(out.output)) {
      const fb = rewriteUnsupportedGroupInstall(cmd.command, join(ex.root, cmd.cwd));
      const useUpgrade = Boolean(fb?.unresolved && fb.upgradeCommand);
      const retryCmd = fb ? (useUpgrade ? fb.upgradeCommand! : fb.command) : null;
      if (retryCmd && retryCmd !== cmd.command && !overBudget(opts.budget, cmd.component)) {
        const retryLimit = capped(opts.budget, cmd.component, cmd.timeoutSec);
        const retryOut = await ex.exec(retryCmd, cmd.cwd, retryLimit.sec, { imageUser: cmd.source.startsWith(".cursor/environment.json"), registry: true, ...(cmd.env ? { env: cmd.env } : {}) });
        charge(opts.budget, cmd.component, retryOut.durationMs);
        if (retryOut.timedOut && retryLimit.byBudget) return cutOff();
        out = retryOut;
        if (out.exitCode === 0 && !out.timedOut) {
          groupFallbackNote = useUpgrade
            ? "installer rejected --group; upgraded pip in the virtualenv and retried"
            : "installer rejected --group; fell back to resolved [dependency-groups] packages";
        }
      }
    }
    // A check that changes the code it checks has to fail, and the code goes back for the steps after it.
    const changed = watched ? rewritten(ex.root, watched) : [];
    if (changed.length && opts.tree) restoreCommittedFiles(ex.root, opts.tree, changed);
    const installChanged = installWatched ? rewritten(ex.root, installWatched) : [];
    const installCreated = rubyAbsentBeforeInstall.filter((rel) => exists(join(ex.root, rel)));
    const testChanged = testWatched ? rewritten(ex.root, testWatched) : [];
    if (testChanged.length && opts.tree) restoreCommittedFiles(ex.root, opts.tree, testChanged);
    // A runner that prints failures and still exits 0 hasn't passed.
    const reportedFailures = cmd.kind === "test" && out.exitCode === 0 ? (countTests(opts.profile, cmd.component, out.output)?.failed ?? 0) : 0;
    const missingArtifacts =
      out.exitCode === 0 && !out.timedOut && changed.length === 0
        ? declaredInstallMissingArtifacts(ex, cmd, opts.profile, opts.components, hasOwnInstall)
        : null;
    const ok = out.exitCode === 0 && !out.timedOut && reportedFailures === 0 && changed.length === 0 && !missingArtifacts;
    const rewroteDetail = `it changed ${changed.length} ${changed.length === 1 ? "file" : "files"} (${changed.slice(0, 3).join(", ")}${changed.length > 3 ? ", …" : ""}), ${REWROTE}`;
    // Read from the redacted output, so a cause quoted from it never carries a secret.
    const redactedOut = ok ? "" : redact(out.output, opts.registryValues);
    let diagnosis: Diagnosis | null = ok || missingArtifacts ? null : changed.length ? { cause: "unknown" as const, detail: rewroteDetail } : reportedFailures > 0 ? { cause: "unknown" as const, detail: `the runner reported ${reportedFailures} failing tests but exited 0` } : diagnose(redactedOut, out.timedOut, cmd.kind, out.exitCode);
    // Verify real disk space on host runs before attributing ENOSPC / "No space left on device"
    // in test output to disk exhaustion — tests that exercise ENOSPC error paths print that phrase
    // on disks with plenty of space. Container runs live on Docker's overlay/volume filesystem, so
    // skip host statfs checks inside containers.
    if (diagnosis?.cause === "resource" && diagnosis.limit === "disk" && !/file watchers/.test(diagnosis.detail)) {
      if (ex.where !== "container" && !diskNearlyFullBefore && !isDiskNearlyFull([ex.root, tmpdir()])) {
        diagnosis = diagnose(redactedOut, out.timedOut, cmd.kind, out.exitCode, { ignoreDisk: true });
      }
    }
    const envOpts = { output: out.output, language: opts.profile?.components.find((c) => c.id === cmd.component)?.language };
    if (diagnosis && ex.where !== "container" && cmd.kind !== "doctor" && !environmentLimit(ex, cmd, diagnosis, opts.workspacePackages ?? [], undefined, envOpts)) diagnosis = (await hostEngineGap(cmd.cwd)) ?? diagnosis;
    const sudoRefused = !ok && ex.where !== "container" && out.output.includes(SUDO_SHIM_MARK);
    const blocked = missingArtifacts
      ? missingArtifacts
      : sudoRefused
        ? `the ${cmd.kind} command uses sudo, which the audit never runs on the host`
        : ok
          ? undefined
          : environmentLimit(ex, cmd, diagnosis, opts.workspacePackages ?? [], undefined, envOpts);
    const rubyHasTests =
      cmd.component === "*"
        ? Boolean(opts.profile?.components.some((c) => c.assessed && isRealRubyComponent(c) && commandsFor(contract, c.id, "test").length > 0))
        : commandsFor(contract, cmd.component, "test").length > 0;
    let attribution: Attribution | undefined;
    if (ok && installChanged.length > 0) {
      attribution = {
        verdict: "undetermined",
        basis: "static",
        detail: `the install modified committed ${installChanged.length === 1 ? "file" : "files"} (${installChanged.slice(0, 3).join(", ")}${installChanged.length > 3 ? ", …" : ""}), so the run did not reproduce a clean checkout`,
      };
    } else if (ok && installCreated.length > 0 && rubyHasTests) {
      attribution = {
        verdict: "undetermined",
        basis: "static",
        detail: `the install created untracked Ruby bundle ${installCreated.length === 1 ? "artifact" : "artifacts"} (${installCreated.join(", ")}), so resolution was not frozen and isolated`,
      };
    } else if (ok && dirtyBeforeTest.length > 0) {
      attribution = {
        verdict: "undetermined",
        basis: "static",
        detail: `committed ${dirtyBeforeTest.length === 1 ? "file" : "files"} (${dirtyBeforeTest.slice(0, 3).join(", ")}${dirtyBeforeTest.length > 3 ? ", …" : ""}) were modified before the test ran, so the run was not cleanly isolated`,
      };
    }
    if (!ok && cmd.kind === "install") {
      failedInstalls.add(cmd.component);
      if (blocked) {
        blockedInstalls.add(cmd.component);
        blockedIds.add(cmd.id);
      }
    }
    if (ok && cmd.kind === "install" && cmd.fallbackFor) rescued.add(cmd.component);
    const fallbackNote =
      cmd.fallbackFor && ok
        ? blockedIds.has(cmd.fallbackFor)
          ? "ran on its own because the shared install was blocked on this machine"
          : "ran on its own because the shared install did not populate this standalone component"
        : "";
    const note = [fallbackNote, missingArtifacts ?? "", bootstrapNote, groupFallbackNote].filter(Boolean).join("; ");
    return { cmd, status: ok ? "pass" : "fail", outcome: out, diagnosis, note, blocked, ...(attribution ? { attribution } : {}) };
  };
  const run = async (cmd: ContractCommand) => {
    const r = await attempt(cmd);
    if (r) push(r);
  };
  // A lint that fails before the build may need what the build makes, such as a workspace
  // package's types, so it gets one more run after a build that passed.
  const builtFor = (comp: string) => online.some((c) => c.kind === "build" && (c.component === comp || c.component === "*" || comp === "*"));
  const beforeBuild = new Map<string, PhaseResult>();
  let ranAfterLint = false;
  const runAfterLint = async () => {
    if (ranAfterLint) return;
    ranAfterLint = true;
    await opts.afterLint?.(ex, results, opts.components);
  };
  for (const cmd of online) {
    if (cmd.kind === "build" || cmd.kind === "start") await runAfterLint();
    const preLintBaseline = cmd.kind === "lint" && builtFor(cmd.component) ? snapshotWorktreeArtifacts(ex.root) : null;
    const lintCachePath = cmd.kind === "lint" && builtFor(cmd.component) ? join(ex.root, cmd.cwd === "." ? "" : cmd.cwd, ".eslintcache") : null;
    const hadLintCache = Boolean(lintCachePath && exists(lintCachePath));
    const r = await attempt(cmd);
    if (!r) continue;
    if (cmd.kind === "lint" && r.status === "fail" && !r.blocked && !r.outcome?.timedOut && !r.diagnosis?.detail.endsWith(REWROTE) && builtFor(cmd.component)) {
      // Remove any newly generated lint cache (e.g. .eslintcache with stale pre-codegen import errors)
      // before the build and post-build lint retry.
      cleanWorktreeArtifactsSince(ex.root, preLintBaseline);
      if (lintCachePath && !hadLintCache && exists(lintCachePath)) {
        try {
          rmSync(lintCachePath, { force: true });
        } catch {
          // Best-effort cleanup for non-git directories.
        }
      }
      beforeBuild.set(cmd.id, r);
    } else push(r);
  }
  await runAfterLint();
  for (const first of beforeBuild.values()) {
    // One build that passed is enough to try again: a sibling package's failing build shouldn't keep
    // a lint that needs the root build's types from its second run.
    const built = results.filter((r) => r.cmd.kind === "build" && (r.cmd.component === first.cmd.component || r.cmd.component === "*" || first.cmd.component === "*"));
    const again = built.some((r) => r.status === "pass") ? await attempt(first.cmd) : null;
    if (again?.status === "pass") push({ ...again, note: "failed before the build and passed after it" });
    else if (again) push({ ...again, note: "failed before the build and again after it" });
    else push(first);
  }
  const firstOffline = results.length;
  const wentOffline = ex.offline();
  const offlineBaselines = new Map<string, WorktreeArtifactSnapshot | null>();
  for (const cmd of offlineCmds) {
    offlineBaselines.set(cmd.id, snapshotWorktreeArtifacts(ex.root));
    await run(cmd);
  }
  if (opts.reruns?.includes("tool")) await toolExperiment(ex, results.slice(firstOffline), attempt, push);
  const liveGround = opts.ground ? (rex: Executor, r: PhaseResult) => opts.ground!(rex, r, results) : undefined;
  if (opts.reruns?.includes("network") && wentOffline) await networkExperiment(ex, results.slice(firstOffline), attempt, push, liveGround, offlineBaselines, opts.profile);
  // A container whose network wouldn't go down failed a check of the audit's own environment, so
  // nothing from the offline phase counts, pass or fail. A disposable VM that can't cut its network
  // runs the tests with it on, and the report says so.
  if (ex.where === "container" && !wentOffline) {
    for (const r of results.slice(firstOffline)) if (r.status !== "not_run" || !r.blocked) r.blocked = NETWORK_ON;
  }
  if (postTestLints.length > 0) {
    const wentOnline = wentOffline ? Boolean(ex.online?.()) : false;
    try {
      for (const cmd of postTestLints) await run(cmd);
    } finally {
      if (wentOnline) ex.offline();
    }
  }
  return results;
}

const PRESERVED_ARTIFACT_PREFIXES = new Set([".git", ".agent-readiness", "node_modules", ".venv", ".readiness-venv", "target", "vendor", ".gradle", ".m2", "bin", "obj"]);

interface WorktreeArtifactSnapshot {
  untracked: Set<string>;
  modified: Set<string>;
}

function parsePorcelainStatus(root: string): WorktreeArtifactSnapshot | null {
  if (!root || !exists(join(root, ".git"))) return null;
  const r = git(["status", "--porcelain=v1", "-z", "--ignored=matching", "--untracked-files=normal"], root, 15000);
  if (!r.ok) return null;
  const untracked = new Set<string>();
  const modified = new Set<string>();
  const entries = r.stdout.split("\0");
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2);
    const rel = entry.slice(3).replace(/\/$/, "");
    // In `--porcelain=v1 -z`, renames/copies emit `XY to\0from\0`; skip the trailing source path.
    if (code[0] === "R" || code[0] === "C" || code[1] === "R" || code[1] === "C") i++;
    if (!rel) continue;
    if (code === "??" || code === "!!") untracked.add(rel);
    else modified.add(rel);
  }
  return { untracked, modified };
}

export function snapshotWorktreeArtifacts(root: string): WorktreeArtifactSnapshot | null {
  return parsePorcelainStatus(root);
}

// Clean untracked/ignored artifacts (e.g. test.log) and tracked-file edits left behind by a failed
// offline test attempt before retrying with the network on, without touching pre-existing files or
// dependency/build caches present before that command ran.
export function cleanWorktreeArtifactsSince(root: string, baseline: WorktreeArtifactSnapshot | null): void {
  if (!baseline) return;
  const now = parsePorcelainStatus(root);
  if (!now) return;
  for (const rel of now.untracked) {
    if (baseline.untracked.has(rel)) continue;
    if (rel.split("/").some((seg) => PRESERVED_ARTIFACT_PREFIXES.has(seg))) continue;
    try {
      const full = containedPath(root, [rel], "worktree cleanup");
      tryRemoveTree(full);
    } catch {
      // Best-effort cleanup of test-created artifacts inside the worktree.
    }
  }
  const newlyModified = [...now.modified].filter((rel) => !baseline.modified.has(rel));
  if (newlyModified.length) git(["checkout", "--", ...newlyModified], root, 15000);
}

// Each test or typecheck run that failed with the network cut, for no reason the audit's install or
// image already explains, runs once more with the network on. A pass makes the failure the
// environment's. For tests, a second failure gets one more try with the network on when the offline
// run failed on network, the online failure changed diagnosis, or the diagnosis is generic
// ("non-zero exit"), since a flaky test can pass on a rerun; identical concrete non-network
// diagnostics skip the duplicate third run. Typecheck runs at most one online retry (typecheckers
// are deterministic). The network goes back off for the steps after. A run that passed on the first
// try with the network on runs once more with it cut, so one flaky failure with it cut can't say the
// tests need the network; a fetch from a package registry is the install's gap and gets no such run.
export async function networkExperiment(
  ex: Executor,
  offline: PhaseResult[],
  attempt: (cmd: ContractCommand) => Promise<PhaseResult | null>,
  push: (r: PhaseResult) => void,
  ground?: (ex: Executor, r: PhaseResult) => GroundContext,
  baselines: Map<string, WorktreeArtifactSnapshot | null> | WorktreeArtifactSnapshot | null = null,
  profile: Profile | null = null,
): Promise<void> {
  const baselineFor = (cmdId: string): WorktreeArtifactSnapshot | null => (baselines instanceof Map ? (baselines.get(cmdId) ?? null) : baselines);
  const judged = (r: PhaseResult) => attribute(phaseAttributionInput(ex, r, ground?.(ex, r)), ex.imageSource);
  const verdictOf = (r: PhaseResult) => r.attribution ?? judged(r);
  const failedPhase = (p: PhaseResult | null | undefined): p is PhaseResult => Boolean(p && p.status !== "pass" && p.status !== "not_run");
  const latest = [...new Map(offline.map((r) => [r.cmd.id, r])).values()];
  const failed = latest.filter((r) => (r.cmd.kind === "test" || r.cmd.kind === "typecheck") && failedPhase(r) && !r.blocked && rerunsOnline(verdictOf(r)));
  if (!failed.length || !ex.online?.()) return;
  const confirm: PhaseResult[] = [];
  let cut = false;
  try {
    for (const r of failed) {
      const cmdBaseline = baselineFor(r.cmd.id);
      cleanWorktreeArtifactsSince(ex.root, cmdBaseline);
      const again = await attempt(r.cmd);
      if (!again || again.status === "not_run") continue;
      const againOnline: PhaseResult = { ...again, networkOn: true };
      const first = verdictOf(r);
      const failedOnline = failedPhase(again) ? (again.diagnosis?.detail ?? "non-zero exit") : null;
      if (r.cmd.kind === "typecheck") {
        r.attribution = networkVerdict(
          first,
          again.status === "pass",
          failedPhase(again) ? judged(againOnline) : null,
          failedOnline ?? "",
          [r, againOnline].filter((x) => x.status !== "not_run").map((x, i) => ({ network: i === 0 ? ("cut" as const) : ("on" as const), result: x.status === "pass" ? ("pass" as const) : ("fail" as const), ...(x.diagnosis ? { cause: x.diagnosis.cause } : {}) })),
          undefined,
          "typecheck",
        );
        push({ ...againOnline, attribution: failedPhase(again) ? r.attribution : undefined, note: again.status === "pass" ? NETWORK_RERUN_PASSED : "failed again with the network on" });
        continue;
      }
      // Run a third attempt only when the first online failure could be a flake: a generic
      // "non-zero exit" or a distinct non-deterministic test failure when offline didn't fail on
      // network. Skip the redundant third run when the online rerun already produced a concrete
      // deterministic cause (missing_tool, compile, timeout, etc.) or concrete post-network error.
      const firstDetail = r.diagnosis?.detail ?? "non-zero exit";
      const onlineCause = again.diagnosis?.cause ?? "unknown";
      const DETERMINISTIC_ONLINE_CAUSE = new Set(["missing_tool", "missing_library", "missing_module", "compile", "network", "permission", "resource", "registry", "credential", "service", "interactive", "missing_ref", "timeout"]);
      const worthFlakeRetry =
        failedOnline !== null &&
        !DETERMINISTIC_ONLINE_CAUSE.has(onlineCause) &&
        (failedOnline === "non-zero exit" || failedOnline !== firstDetail);
      let last: PhaseResult | null = null;
      if (worthFlakeRetry) {
        cleanWorktreeArtifactsSince(ex.root, cmdBaseline);
        last = await attempt(r.cmd);
      }
      const lastOnline: PhaseResult | null = last ? { ...last, networkOn: true } : null;
      const flaky = lastOnline?.status === "pass" ? failedOnline : null;
      const stillFailing = failedPhase(lastOnline) ? lastOnline : failedPhase(againOnline) && !lastOnline ? againOnline : null;
      const offCounts = r.outcome ? countTests(profile, r.cmd.component, r.outcome.output) : null;
      const onCounts = stillFailing?.outcome ? countTests(profile, r.cmd.component, stillFailing.outcome.output) : null;
      const fixedOnline = offCounts && onCounts && onCounts.failed > 0 && offCounts.failed > onCounts.failed ? offCounts.failed - onCounts.failed : 0;
      const deltaNote = fixedOnline > 0 ? ` (${fixedOnline} fewer ${fixedOnline === 1 ? "test" : "tests"} failed with the network on: ${onCounts!.failed} vs ${offCounts!.failed} offline)` : "";
      const onlineDetail = `${failedOnline ?? ""}${deltaNote}`;
      r.attribution = networkVerdict(first, againOnline.status === "pass" || flaky !== null, stillFailing ? judged(stillFailing) : null, onlineDetail, [r, againOnline, ...(lastOnline ? [lastOnline] : [])].filter((x) => x.status !== "not_run").map((x, i) => ({ network: i === 0 ? ("cut" as const) : ("on" as const), result: x.status === "pass" ? ("pass" as const) : ("fail" as const), ...(x.diagnosis ? { cause: x.diagnosis.cause } : {}) })), undefined, r.cmd.kind);
      push({ ...againOnline, attribution: failedPhase(againOnline) && !flaky ? r.attribution : undefined, note: againOnline.status === "pass" ? NETWORK_RERUN_PASSED : `failed again with the network on${deltaNote}` });
      if (againOnline.status === "pass" && !r.diagnosis?.fetchFrom) confirm.push(r);
      if (!lastOnline || lastOnline.status === "not_run") continue;
      push({ ...lastOnline, attribution: flaky ? undefined : r.attribution, note: flaky ? FLAKY_RERUN_PASSED : `failed a third time with the network on${deltaNote}`, ...(flaky ? { flaky } : {}) });
    }
  } finally {
    cut = ex.offline();
  }
  if (!cut) return;
  for (const r of confirm) {
    cleanWorktreeArtifactsSince(ex.root, baselineFor(r.cmd.id));
    const again = await attempt(r.cmd);
    if (again && again.status !== "not_run") r.confirmation = again;
  }
}

export const NETWORK_RERUN_PASSED = "passed with the network on, after failing with it cut";
export const FLAKY_RERUN_PASSED = "passed on a second try with the network on, after failing once with it on as well, so the tests are flaky";

// The tools the audit adds to an image it picked when a test run fails for want of one: only git,
// since the audit already sets the identity tests that commit use.
const ADDABLE = new Set(["git"]);

export function addToolCommand(tool: string): string {
  return `command -v ${tool} >/dev/null 2>&1 || { (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ${tool} ca-certificates) >/dev/null 2>&1 || (apk add --no-cache ${tool} >/dev/null 2>&1); command -v ${tool} >/dev/null 2>&1; }`;
}

const missingTool = (r: PhaseResult) => (r.diagnosis?.cause === "missing_tool" ? r.diagnosis.detail.replace(/ is not installed$/, "") : null);

// A test run blocked because git is missing from an image the audit picked runs again once the audit
// adds it. A pass makes the failure the image's; the rerun's own result stands either way.
async function toolExperiment(ex: Executor, offline: PhaseResult[], attempt: (cmd: ContractCommand) => Promise<PhaseResult | null>, push: (r: PhaseResult) => void): Promise<void> {
  if (ex.where !== "container" || ex.imageSource === "repo" || !ex.addTool) return;
  const failed = offline.filter((r) => r.cmd.kind === "test" && r.status === "fail" && r.blocked && ADDABLE.has(missingTool(r) ?? ""));
  const added = new Map<string, boolean>();
  for (const r of failed) {
    const tool = missingTool(r)!;
    if (!added.has(tool)) added.set(tool, ex.addTool(tool));
    if (!added.get(tool)) continue;
    const again = await attempt(r.cmd);
    if (!again || again.status === "not_run") continue;
    r.attribution = { verdict: "environment", basis: "experiment", changed: "tool", detail: `${tool} was missing from the image the audit picked` };
    // Failing with the tool the audit added says nothing yet about the repo: the version it added may differ from the one the repo's CI runs.
    const after: Attribution | undefined = again.status === "fail" ? { verdict: "undetermined", basis: "experiment", changed: "tool", detail: `the tests failed with the ${tool} the audit added to its image, whose version may differ from the one the repo's CI uses` } : undefined;
    push({ ...again, attribution: after, note: `${again.status === "pass" ? "passed" : "ran"} once the audit added ${tool} to its image` });
  }
}

function phaseAttributionInput(ex: Pick<Executor, "where">, r: PhaseResult, context?: GroundContext): AttributionInput {
  return {
    context, result: r.status, kind: r.cmd.kind, where: ex.where, ...(r.networkOn ? { network: "on" as const } : {}), command: r.cmd.command, blocked: r.blocked, diagnosis: r.diagnosis ?? undefined, timedOut: r.outcome?.timedOut, summary: r.diagnosis?.detail ?? "", outputTail: r.outcome?.output };
}

// A result as an evidence row that isn't added to any audit, so the recheck judges it as the audit would.
export function phaseRow(ex: Executor, r: PhaseResult, context?: GroundContext): Evidence {
  const map = KIND_CHECK[r.cmd.kind];
  const attribution = r.attribution ?? attribute(phaseAttributionInput(ex, r, context), ex.imageSource) ?? undefined;
  return {
    id: r.cmd.id,
    checkId: map.check,
    condition: map.condition,
    component: r.cmd.component,
    kind: r.cmd.kind,
    contractId: r.cmd.id,
    strength: ex.strength,
    where: ex.where,
    result: r.status,
    command: r.cmd.command,
    timedOut: r.outcome?.timedOut ?? false,
    summary: r.status === "fail" ? `${r.cmd.kind} failed: ${r.diagnosis?.detail ?? "non-zero exit"}` : `${r.cmd.kind} ${r.status === "pass" ? "passed" : r.note || "not run"}`,
    diagnosis: r.diagnosis ?? undefined,
    blocked: r.blocked,
    ...(attribution ? { attribution } : {}),
    ...(r.networkOn ? { network: "on" as const } : {}),
    at: "",
  };
}

// The output's last 4 KB, led by the build tool's root error or failing test summary when those
// fall outside the tail (such as Maven stack traces or long TAP runs ending in passing tests).
// The stored output: its last 4 KB, led by what that tail would cut and a reader needs to say why
// the run failed: the root error, and the failing tests with Go's `--- FAIL:` lines, which a long
// `go test -v` run prints far above its last packages' passing logs.
export function outputTail(redacted: string): string {
  const MAX_LEN = 4000;
  const kept = tail(redacted, MAX_LEN);
  if (kept === redacted) return kept;
  const head: string[] = [];
  const root = rootError(redacted);
  if (root) head.push(root);
  const failed = failingTests(redacted);
  if (failed.length > 0 && failed.some((name) => !kept.includes(name))) {
    head.push(`Failing tests (${failed.length}): ${failed.slice(0, 10).join(", ")}${failed.length > 10 ? `, and ${failed.length - 10} more` : ""}`);
    const goFails = [...new Set(redacted.split("\n").filter((l) => /^\s*--- FAIL: /.test(l)).map((l) => l.trimEnd()))].filter((l) => !kept.includes(l));
    if (goFails.length) head.push(goFails.slice(0, 30).join("\n") + (goFails.length > 30 ? `\n... and ${goFails.length - 30} more --- FAIL: lines` : ""));
    const excerpt = failingPart(redacted).trim();
    const budget = 1800;
    if (excerpt) head.push(excerpt.length > budget ? `${excerpt.slice(0, budget)}\n... (truncated)` : excerpt);
  }
  if (!head.length) return kept;
  if (root && head.length === 1) {
    const r = root.length > 1500 ? `${root.slice(0, 1500)}…` : root;
    const rem = Math.max(0, MAX_LEN - r.length - 2);
    return rem > 0 ? `${r}\n${tail(redacted, rem)}` : r;
  }
  const rawPrefix = head.join("\n");
  const maxPrefix = 2800;
  const prefix = rawPrefix.length > maxPrefix ? `${rawPrefix.slice(0, maxPrefix - 15)}\n... (truncated)` : rawPrefix;
  const rem = Math.max(0, MAX_LEN - prefix.length - 6);
  // Avoid calling tail() a second time here: prefix already carries Go `--- FAIL:` lines + failingPart.
  return rem > 0 ? `${prefix}\n...\n…${redacted.slice(redacted.length - rem)}` : prefix;
}

function missingPinAppliesTo(message: string, comp: Component): boolean {
  const forComp = message.match(/\s+for\s+([^\s()]+)(?:\s+\([^)]*\))?$/);
  if (forComp) return forComp[1] === comp.id;
  if (/the Python version/i.test(message)) return comp.language === "py";
  if (/the (?:Node|npm|pnpm|yarn|bun) version/i.test(message)) return comp.language === "js" || comp.language === "ts";
  if (/the Go version/i.test(message)) return comp.language === "go";
  if (/the Rust toolchain/i.test(message)) return comp.language === "rust";
  if (/the \.NET/i.test(message)) return comp.language === "csharp";
  if (/the Ruby/i.test(message)) return comp.language === "ruby";
  if (/the PHP/i.test(message)) return comp.language === "php";
  if (/the (?:Java|JDK)/i.test(message)) return comp.language === "java" || comp.language === "kotlin";
  return true;
}

// What the replay knows about a failed run beyond its output. doctor: the toolchain check in the
// same executor, when it ran; the audit's own row for it otherwise.
export function groundContext(audit: Audit, ex: Executor, r: PhaseResult, doctor?: { status: string; command: string } | null): GroundContext {
  const row =
    doctor === undefined
      ? ([...audit.evidence].reverse().find((e) => e.kind === "doctor" && e.component === r.cmd.component && e.where === ex.where && (e.image ?? null) === ex.image) ??
        [...audit.evidence].reverse().find((e) => e.kind === "doctor" && e.component === "*" && e.where === ex.where && (e.image ?? null) === ex.image))
      : null;
  const check = doctor ?? (row ? { status: row.result, command: row.command ?? "the toolchain check" } : null);
  const unadded = (audit.environment.tools ?? []).filter((t) => !t.added);
  const toolchain: GroundContext["toolchain"] =
    check && check.status === "fail"
      ? { ok: false, why: `the toolchain check (\`${check.command}\`) failed` }
      : unadded.length
        ? { ok: false, why: `the audit couldn't add ${unadded.map((t) => t.spec).join(", ")}` }
        : {
            ok: true,
            what:
              ex.imageSource === "repo"
                ? "the repo's declared image"
                : check?.status === "pass"
                  ? `the toolchain check (\`${check.command}\`) passed`
                  : ex.where === "container"
                    ? "the audit's image, with no toolchain check"
                    : "this machine's toolchain, with no toolchain check",
          };
  const counts = r.cmd.kind === "test" && r.outcome ? countTests(audit.profile, r.cmd.component, r.outcome.output) : null;
  const mod = missingModuleName(r.diagnosis);
  const comp = audit.profile?.components.find((c) => c.id === r.cmd.component);
  const compLang = comp?.language;
  const ownModule = Boolean(mod && isPythonMissingModule(r.cmd, compLang, r.outcome?.output) && isRepoLocalPythonModule(ex.root, r.cmd.cwd, mod));
  const compId = r.cmd.component;
  const tc = audit.profile?.toolchain;
  const langPins =
    comp && compId !== "*" && exists(ex.root)
      ? languageOf(comp.language)?.replay?.pins?.(ex.root, comp.path)
      : undefined;
  const compPinned = Boolean(
    tc?.pinned ||
      (langPins && langPins.missing.length === 0 && langPins.found.length > 0) ||
      (tc &&
        tc.files.length > 0 &&
        comp &&
        compId !== "*" &&
        tc.missing.every((m) => !missingPinAppliesTo(m, comp))),
  );
  return { toolchain, pinned: compPinned, tier: r.cmd.tier, confidence: r.cmd.confidence, ...(r.cmd.ciAlternative ? { ciTaskRunner: r.cmd.ciAlternative } : {}), counts, ...(ownModule ? { ownModule: true } : {}) };
}

// A credential only the failing output names has no place in the tree, so it sits at the repo root:
// part 1 names it with no location, and the coverage line already says it is listed for review.
export function credentialFromOutput(audit: Audit, diagnosis: Diagnosis | null | undefined): void {
  if (diagnosis?.cause !== "credential" || audit.safety.some((s) => s.kind === "credential_needed" && s.detail.includes(diagnosis.detail))) return;
  audit.safety.push({ id: `saf-${String(audit.safety.length + 1).padStart(3, "0")}`, kind: "credential_needed", file: ".", detail: `a test ${diagnosis.detail}, from the failing output`, blocking: false, rule: "credential-from-output" });
}

export function evidenceFromPhase(audit: Audit, ex: Executor, r: PhaseResult, registryValues: string[]): Evidence {
  const map = KIND_CHECK[r.cmd.kind];
  const redacted = r.outcome ? redact(r.outcome.output, registryValues) : "";
  const blockedInstall = r.cmd.kind === "install" && Boolean(r.blocked) && r.status !== "pass" && r.status !== "not_run";
  const result: Evidence["result"] = blockedInstall ? "blocked" : r.status;
  let summary: string;
  const counts = r.cmd.kind === "test" && r.outcome ? countTests(audit.profile, r.cmd.component, r.outcome.output) : null;
  if (r.status === "pass") summary = `${r.cmd.kind} passed${counts ? ` (${counts.passed} of ${counts.total} tests)` : r.cmd.kind === "test" && r.outcome ? " (the runner's count couldn't be read)" : ""}`;
  else if (blockedInstall) summary = `${r.cmd.kind} blocked: ${r.blocked}`;
  else if (r.status === "not_run") summary = r.note.startsWith("not run") ? `${r.cmd.kind} ${r.note}` : `${r.cmd.kind} not run: ${r.note}`;
  else summary = `${r.cmd.kind} failed: ${r.diagnosis?.detail ?? "non-zero exit"}${counts && counts.failed ? ` (${counts.failed} of ${counts.total} tests failed)` : ""}`;
  if (r.status === "fail" && !blockedInstall && r.diagnosis?.detail === "registry credentials not provided" && audit.environment.registryEnv.length === 0) summary = `${r.cmd.kind} failed: registry credentials not provided (pass them with --registry-env)`;
  if (r.cmd.declared && r.status !== "not_run") summary += `; ran check-only, without the write flags in \`${r.cmd.declared}\``;
  if (r.flaky) summary = `${summary}, with the network on, on a second try: the first with it on failed (${r.flaky}), so the tests are flaky`;
  else if (r.networkOn) {
    const delta = r.note.match(/\(\d+ fewer tests? failed with the network on: [^)]+\)/)?.[0];
    summary = r.status === "pass" ? `${summary}, with the network on, after failing with it cut` : `${summary}; it failed again with the network on${delta ? ` ${delta}` : ""}`;
  }
  else if (/once the audit added /.test(r.note)) summary += `, ${r.note.replace(/^(passed|ran) /, "")}`;
  const attribution = r.attribution ?? attribute(phaseAttributionInput(ex, r, groundContext(audit, ex, r)), ex.imageSource) ?? undefined;
  const zeroPassed = r.cmd.kind === "test" && counts !== null && counts.passed === 0;
  const pinnable = attribution?.verdict !== "environment" && attribution?.verdict !== "undetermined" && !zeroPassed;
  const failedIn = r.status === "fail" && r.cmd.component === "*" && ATTRIBUTED.has(r.cmd.kind) && r.outcome && !r.blocked && pinnable ? failingComponents(r.outcome.output, r.cmd.cwd, audit.profile?.components.filter((c) => c.assessed) ?? [], ex.root) : null;
  if (failedIn) summary += `; every failure is in ${failedIn.join(", ")}`;
  return addEvidence(audit, {
    checkId: map.check,
    condition: map.condition,
    component: r.cmd.component,
    kind: r.cmd.kind,
    contractId: r.cmd.id,
    strength: ex.strength,
    where: ex.where,
    result,
    command: r.cmd.command,
    cwd: r.cmd.cwd,
    image: ex.image ?? undefined,
    exitCode: r.outcome?.exitCode ?? null,
    timedOut: r.outcome?.timedOut ?? false,
    durationMs: r.outcome?.durationMs,
    outputTail: r.outcome ? outputTail(redacted) : undefined,
    outputDigest: r.outcome ? sha256(redacted) : undefined,
    summary,
    diagnosis: r.diagnosis ?? undefined,
    blocked: r.blocked,
    ...(failedIn ? { failedIn } : {}),
    ...(r.cmd.kind === "test" && r.outcome ? { tests: counts ?? ("unread" as const) } : {}),
    ...(attribution ? { attribution } : {}),
    ...(r.networkOn ? { network: "on" as const } : {}),
  });
}

export const OFFLINE_CONFIRMED = "the tests failed twice with the network cut and passed with it on in between, so they need the network";

// The rerun with the network cut that confirms a test run's offline failure. It is the offline
// condition's row only: no contract id or kind, so it never stands in for the command's result.
export function confirmationEvidence(audit: Audit, ex: Executor, r: PhaseResult, registryValues: string[]): Evidence | null {
  const c = r.confirmation;
  if (!c?.outcome) return null;
  const redacted = redact(c.outcome.output, registryValues);
  // A run this machine blocked (out of memory, a full disk, a daemon error, a missing tool) decides
  // nothing about the repo, so only an unblocked failure is the experiment's second failure.
  const failed = c.status === "fail" && !c.blocked;
  const summary = failed
    ? `test failed again with the network cut (${c.diagnosis?.detail ?? "non-zero exit"}), after passing with it on`
    : c.status === "pass"
      ? "test passed with the network cut on a second run, so its first failure with the network cut was flaky"
      : `test's second run with the network cut was blocked on this machine (${c.blocked ?? c.note ?? "not run"})`;
  const runs = [
    { network: "cut" as const, result: "fail" as const, ...(r.diagnosis ? { cause: r.diagnosis.cause } : {}) },
    { network: "on" as const, result: "pass" as const },
    { network: "cut" as const, result: "fail" as const, ...(c.diagnosis ? { cause: c.diagnosis.cause } : {}) },
  ];
  const priorRows = audit.evidence.filter((e) => e.contractId === r.cmd.id && !e.supersededBy);
  const onlinePass = [...priorRows].reverse().find((e) => e.network === "on" && e.result === "pass");
  const firstOffline = [...priorRows].reverse().find((e) => e.network !== "on" && e.result !== "pass" && e.result !== "not_run" && !e.blocked);
  const priorIds = [firstOffline?.id, onlinePass?.id].filter((id): id is string => Boolean(id));
  const row = addEvidence(audit, {
    checkId: KIND_CHECK.test.check,
    condition: "clean.offline",
    component: r.cmd.component,
    strength: ex.strength,
    where: ex.where,
    result: c.status,
    command: r.cmd.command,
    cwd: r.cmd.cwd,
    image: ex.image ?? undefined,
    exitCode: c.outcome.exitCode ?? null,
    timedOut: c.outcome.timedOut,
    durationMs: c.outcome.durationMs,
    outputTail: outputTail(redacted),
    outputDigest: sha256(redacted),
    summary,
    diagnosis: c.diagnosis ?? undefined,
    ...(c.blocked ? { blocked: c.blocked } : {}),
  });
  if (failed) {
    row.attribution = offlineVerdict(runs, OFFLINE_CONFIRMED, onlinePass?.id ?? "the run with the network on passed", [...priorIds, row.id]);
  }
  return row;
}

const ATTRIBUTED = new Set<CommandKind>(["build", "lint", "typecheck", "test"]);

// Files a failing run names as failing: a test runner's FAIL line (vitest, jest, node --test with
// a file), pytest's FAILED/ERROR, a TypeScript error, ESLint, Biome, or Prettier file diagnostics.
const FAILING_FILE = [
  /^\s*(?:FAIL|×|✗|❯)\s+(\S+?\.[cm]?[jt]sx?)\b/gm,
  /^(?:FAILED|ERROR)\s+(?:collecting\s+)?(\S+?\.py)(?:::|\s|$)/gm,
  /^(\S+?\.(?:[cm]?tsx?|vue|svelte))[(:]\d+[,:]\d+\)?:?\s+(?:-\s+)?error\b/gm,
  /^(\/?\S+?\.[cm]?[jt]sx?)\n(?:\s+\d+:\d+\s+(?:warning|error)\b.*\n)*?\s+\d+:\d+\s+error\b/gm,
  /^(\/?\S+?\.(?:[cm]?[jt]sx?|jsonc?|css|scss|less|vue|svelte)):\d+:\d+\s+(?:lint\/|format\b|parse\b|assist\/|organizeImports\b)/gm,
  /^\[warn\]\s+(\S+?\.(?:[cm]?[jt]sx?|jsonc?|css|scss|less|vue|svelte|mdx?|html))\s*$/gm,
];
// Any other FAIL/FAILED/ERROR-collecting line naming a path-like target means failures exist
// outside the patterns above, so we refuse to pin failures to a subset of components.
const UNRECOGNIZED_FAIL_LINE = /^\s*(?:FAIL|FAILED|ERROR\s+collecting)\s+([^\s:]+\/[^\s:]+|[^\s:]+\.\w+)(?:::|\s|$)/gm;

// The components a repo-wide command's failures land in, by the paths of the files that failed.
// Null when the output names none, or names one outside every assessed component: then the failure
// can't be pinned and counts against every component, as before.
export function failingComponents(output: string, cwd: string, components: { id: string; path: string }[], root = "/work"): string[] | null {
  const clean = output.replace(/\x1b\[[0-9;]*m/g, "");
  const files = new Set<string>();
  for (const re of FAILING_FILE) for (const m of clean.matchAll(re)) files.add(m[1]);
  if (files.size === 0) return null;
  for (const m of clean.matchAll(UNRECOGNIZED_FAIL_LINE)) {
    if (!files.has(m[1])) return null;
  }
  const owners = new Set<string>();
  const byDepth = components.filter((c) => c.path !== ".").sort((a, b) => b.path.length - a.path.length);
  for (const f of files) {
    const absolute = [`${root}/`, "/work/"].find((p) => f.startsWith(p));
    const rel = (absolute ? f.slice(absolute.length) : f).replace(/^\.\//, "");
    const path = absolute || cwd === "." ? rel : join(cwd, rel);
    const owner = byDepth.find((c) => path === c.path || path.startsWith(`${c.path}/`));
    if (!owner) return null;
    owners.add(owner.id);
  }
  return [...owners].sort();
}

// When the repo's declared image installs the tool this machine lacks, say so: it is the clearest
// sign that the failure is the machine's, not the repo's.
function declaredImageInstalls(copyDir: string, profile: Profile, tool: string): string | null {
  const dockerfile = profile.environmentJson?.build?.dockerfile;
  if (!dockerfile || !/^[\w.+-]+$/.test(tool)) return null;
  const path = insideTree(copyDir, ".cursor", dockerfile);
  return exists(path) && new RegExp(`(^|[^\\w.-])${tool.replace(/[.+]/g, "\\$&")}([^\\w.-]|$)`, "m").test(readText(path)) ? `.cursor/${dockerfile}` : null;
}

export interface ReplayOptions {
  component?: string;
  mutants: boolean;
  instructions: boolean;
  runtime: string;
  image?: string;
  budgetComponentMinutes: number;
  budgetTotalMinutes: number;
  log: (line: string) => void;
  // The user's yes to host mode for this run; without it the opt-in variable decides.
  allowHost?: boolean;
  // Whether this machine is a disposable VM; detected when left out.
  vm?: VmDetection | null;
  // --held-out: after every other check, the held-out check on recent changes, on its own budget.
  heldOut?: boolean;
  // --resume: skip components that already completed replay cleanly in this open draft.
  resume?: boolean;
  // Saved checkpoint state from `.agent-readiness/work/<id>/resume.json`, when resuming.
  resumeState?: ResumeState | null;
  // Invoked after each component (or instructions) completes cleanly so callers can persist progress.
  onCheckpoint?: (componentId: string, instructionsDone: boolean) => void;
}

// The ecosystem one of the audit's installs runs: the root's for a repo-wide one.
function installEcosystem(profile: Profile, cmd: ContractCommand) {
  const comp = profile.components.find((c) => c.id === cmd.component);
  return ecosystemOf(cmd.component === "*" ? profile.packageManager : (comp?.packageManager ?? profile.packageManager));
}

// The lockfiles to compare after the install: the ones the scan listed, each component's declared
// lockfile, and each install's own ecosystem's (including `.cursor/environment.json` installs),
// as the audited commit has them.
export function lockfilesToCompare(profile: Profile, tree: string, installCmds: ContractCommand[]): string[] {
  const out = new Set(profile.lockfiles);
  for (const comp of profile.components) {
    if (comp.lockfile && exists(join(tree, comp.lockfile))) out.add(comp.lockfile);
  }
  for (const cmd of installCmds.filter((c) => c.kind === "install")) {
    for (const f of installEcosystem(profile, cmd)?.lockfiles ?? []) {
      const rel = cmd.cwd === "." ? f : join(cmd.cwd, f);
      if (exists(join(tree, rel))) out.add(rel);
    }
    const gemfile = bundleGemfileOfCommand(cmd.command, cmd.env);
    if (gemfile) {
      const lock = rubyLockfileFor(tree, cmd.cwd, gemfile);
      if (lock) out.add(cmd.cwd === "." ? lock : join(cmd.cwd, lock));
    }
  }
  return [...out].sort();
}

const within = (dir: string, path: string) => dir === path || path.startsWith(`${dir}/`);

const UNFROZEN_DECLARED_FLAG = /--no-frozen-lockfile\b|--frozen-lockfile\s*=\s*false\b|--config\.lockfile\s*=\s*false\b|--no-lockfile\b|--no-locked\b/i;

function expandDeclaredInstallText(tree: string, cmd: ContractCommand): string {
  const parts = [cmd.command];
  for (const m of cmd.command.matchAll(/(?:^|[\s;&|])(?:\.\/)?((?:\.cursor|scripts?)\/[\w./-]+\.(?:sh|bash|zsh))/g)) {
    try {
      const p = containedPath(tree, [m[1]], ".cursor/environment.json");
      if (exists(p)) parts.push(readText(p));
    } catch {
      continue;
    }
  }
  return parts.join("\n");
}

function declaredInstallRunsFrozen(text: string, ecoId: string | undefined): boolean {
  if (UNFROZEN_DECLARED_FLAG.test(text)) return false;
  switch (ecoId) {
    case "npm":
      return /\bnpm\s+ci\b/.test(text);
    case "pnpm":
      return /\bpnpm\s+(?:install|i)\b[^\n]*--frozen-lockfile\b/.test(text);
    case "yarn":
      return /\byarn(?:\s+install)?\b[^\n]*(?:--frozen-lockfile|--immutable)\b/.test(text);
    case "bun":
      return /\bbun\s+(?:install|i)\b[^\n]*--frozen-lockfile\b/.test(text);
    case "uv":
      return /\buv\s+sync\b[^\n]*(?:--frozen|--locked)\b/.test(text);
    case "poetry":
      return /\bpoetry\s+install\b/.test(text);
    case "pip":
      return /\b(?:pip3?|python3?\s+-m\s+pip)\s+install\b[^\n]*--require-hashes\b|\b(?:uv\s+pip\s+sync|pip-sync)\b/.test(text);
    case "pipenv":
      return /\bpipenv\s+(?:install\b[^\n]*--deploy\b|sync\b)/.test(text);
    case "pdm":
      return /\bpdm\s+(?:install\b[^\n]*--frozen-lockfile\b|sync\b)/.test(text);
    case "cargo":
      return /\bcargo\s+(?:fetch|build|test|check)\b[^\n]*--locked\b/.test(text);
    case "go":
      return /\bgo\s+mod\s+(?:download|verify)\b/.test(text);
    case "bundler":
      return /\bbundle\s+install\b[^\n]*(?:--deployment|--frozen)\b/.test(text);
    case "composer":
      return /\bcomposer\s+install\b/.test(text);
    case "dotnet":
      return /\bdotnet\s+restore\b[^\n]*--locked-mode\b/.test(text);
    default:
      return /\b(?:npm\s+ci|(?:pnpm|yarn|bun)\s+(?:install|i)\b[^\n]*(?:--frozen-lockfile|--immutable)|uv\s+sync\b[^\n]*(?:--frozen|--locked)|cargo\s+(?:fetch|build|test|check)\b[^\n]*--locked)\b/.test(text);
  }
}

// The lockfile condition, one row per component, by each ecosystem's rule (languages/): every
// install that installs the component (its own, or the repo-wide one when it has none) pins what it
// installs, is frozen, and leaves as committed the lockfiles in the component's folder and in the
// folders those installs ran in. `tree` is the audited commit, so a lockfile the install wrote
// doesn't count as committed.
export function lockfileEvidence(audit: Audit, exs: Executors, profile: Profile, tree: string, before: Map<string, string>, installCmds: ContractCommand[], components: Set<string>): void {
  for (const comp of profile.components.filter((c) => components.has(c.id))) {
    const cex = exs.forComponent(comp.id);
    const own = installCmds.filter((c) => c.component === comp.id);
    const allUnits = own.length ? own : installCmds.filter((c) => c.component === "*");
    const units = allUnits.filter((c) => c.source === "readiness");
    let result: "pass" | "fail" | "not_run" = "pass";
    let summary = "frozen install reproduced the lockfile";
    const failWith = (why: string, cwd = ".") => {
      result = "fail";
      summary = units.length > 1 && cwd !== "." ? `${cwd}: ${why}` : why;
    };
    if (units.length === 0) {
      if (profile.lockfiles.length === 0 && !comp.lockfile) {
        failWith("no lockfile is committed");
      } else {
        const compEco = ecosystemOf(comp.packageManager ?? profile.packageManager);
        const declaredTexts = allUnits.map((u) => expandDeclaredInstallText(tree, u));
        if (declaredTexts.some((t) => UNFROZEN_DECLARED_FLAG.test(t))) {
          failWith("the declared install disables frozen lockfile enforcement");
        } else if (!declaredTexts.some((t) => declaredInstallRunsFrozen(t, compEco?.id))) {
          result = "not_run";
          const pipHint = compEco?.id === "pip" ? " (for pip, pass --require-hashes with a hashed requirements file or use uv sync --frozen)" : "";
          summary = `declared install ran without a verified frozen lockfile check for this component${pipHint}`;
        }
      }
    }
    for (const u of units) {
      const eco = installEcosystem(profile, u);
      const gemfile = eco?.id === "bundler" ? bundleGemfileOfCommand(u.command, u.env) : "";
      if (gemfile) {
        if (!rubyLockfileFor(tree, u.cwd, gemfile)) {
          failWith(`no ${gemfile}.lock is committed`, u.cwd);
          break;
        }
        continue;
      }
      const unpinned = eco ? eco.unpinned(tree, u.cwd) : profile.lockfiles.length === 0 ? "no lockfile is committed" : null;
      if (unpinned) {
        failWith(unpinned, u.cwd);
        break;
      }
      if (!eco?.install(tree, u.cwd, { ignoreScripts: false }).frozen) {
        failWith("the install isn't frozen", u.cwd);
        break;
      }
    }
    if (result === "pass") {
      const folders = [comp.path, ...allUnits.map((u) => u.cwd)];
      const compEco = ecosystemOf(comp.packageManager ?? profile.packageManager);
      const allowedNames = new Set<string>([
        ...(comp.lockfile ? [basename(comp.lockfile)] : []),
        ...(compEco?.lockfiles ?? []),
        ...(comp.language === "go" ? ["go.work.sum"] : []),
        ...units.flatMap((u) => installEcosystem(profile, u)?.lockfiles ?? []),
      ]);
      for (const [f, digest] of before) {
        if (!folders.some((d) => (d === "." ? dirname(f) === "." : within(d, dirname(f))))) continue;
        if (allowedNames.size > 0 && f !== comp.lockfile && !allowedNames.has(basename(f))) continue;
        const bytes = readBytesOrNull(join(cex.root, f));
        const now = bytes !== null ? sha256(bytes) : "";
        if (now !== digest) failWith(`the install changed ${f}`);
      }
    }
    addEvidence(audit, { checkId: "bootstrap.cold_replay", condition: "lockfile", component: comp.id, strength: cex.strength, where: cex.where, result, summary, image: cex.image ?? undefined });
  }
}

export const NO_MUTANTS = "planted faults skipped by --no-mutants";

// Runner-wrapper options (e.g. `uv run --with pytest pytest tests/`) that consume the following word.
const WRAPPER_VALUE_FLAGS = new Set([
  "--with", "--with-editable", "--with-requirements", "--python", "-p", "--group", "--only-group", "--no-group",
  "--extra", "--directory", "-C", "--project", "--env-file", "--index", "--default-index", "--extra-index-url",
  "--find-links", "-f", "--script", "-m", "--module", "--env", "-e",
]);

const COVERAGE_VALUE_FLAGS = new Set([
  "--source", "--include", "--omit", "--rcfile", "--data-file", "--context", "--concurrency", "--debug",
]);

// Stop pytest at the first failing test during mutant runs so catching a fault in a large suite
// doesn't waste minutes running the remaining thousands of tests.
export function failFastMutantCommand(cmd: string): string {
  if (/(?:^|\s)(?:-x|--exitfirst|--maxfail(?:=|\s|$))/.test(cmd)) return cmd;
  // Scan shell segments separated by `&&`, `||`, or `;` so `-x` is injected only after an actual
  // pytest command invocation (never after `--with pytest` or `cd pytest`).
  const sepRe = /&&|\|\||;/g;
  const bounds: { start: number; end: number }[] = [];
  let last = 0;
  for (const m of cmd.matchAll(sepRe)) {
    bounds.push({ start: last, end: m.index! });
    last = m.index! + m[0].length;
  }
  bounds.push({ start: last, end: cmd.length });

  for (const { start, end } of bounds) {
    const seg = cmd.slice(start, end);
    const tokens = [...seg.matchAll(/\S+/g)].map((m) => ({ word: m[0], end: start + m.index! + m[0].length }));
    let i = 0;
    // Skip leading env assignments (`FOO=bar`), `env`, `exec`, and `timeout <n>`.
    while (i < tokens.length) {
      const w = tokens[i].word;
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w) || w === "env" || w === "exec") {
        i++;
      } else if (w === "timeout" && i + 1 < tokens.length) {
        i += 2;
      } else {
        break;
      }
    }
    if (i >= tokens.length) continue;
    // Unwrap runner prefixes such as `uv run [flags]`, `poetry run`, `pdm run`, `pipenv run`, `hatch run`.
    const head = tokens[i].word.replace(/^.*\//, "");
    if ((head === "uv" || head === "poetry" || head === "pdm" || head === "pipenv" || head === "hatch") && tokens[i + 1]?.word === "run") {
      i += 2;
      while (i < tokens.length && tokens[i].word.startsWith("-")) {
        const flag = tokens[i].word;
        if (head === "uv") {
          if (flag === "--module=pytest") {
            const pos = tokens[i].end;
            return `${cmd.slice(0, pos)} -x${cmd.slice(pos)}`;
          }
          if ((flag === "-m" || flag === "--module") && tokens[i + 1]?.word === "pytest") {
            const pos = tokens[i + 1].end;
            return `${cmd.slice(0, pos)} -x${cmd.slice(pos)}`;
          }
          if ((flag === "-m" || flag === "--module") && tokens[i + 1]?.word === "coverage" && tokens[i + 2]?.word === "run") {
            i++;
            break;
          }
        }
        i++;
        if (flag === "--") break;
        if (!flag.includes("=") && WRAPPER_VALUE_FLAGS.has(flag) && i < tokens.length) i++;
      }
    }
    if (i >= tokens.length) continue;
    // Unwrap `coverage run [flags]` and `python -m coverage run [flags]`.
    const bin = tokens[i].word;
    let underCoverage = false;
    if (/(?:^|\/)coverage$/.test(bin) && tokens[i + 1]?.word === "run") {
      i += 2;
      underCoverage = true;
    } else if (/(?:^|\/)python(?:3(?:\.\d+)?)?$/.test(bin) && tokens[i + 1]?.word === "-m" && tokens[i + 2]?.word === "coverage" && tokens[i + 3]?.word === "run") {
      i += 4;
      underCoverage = true;
    }
    if (underCoverage) {
      while (i < tokens.length && tokens[i].word.startsWith("-")) {
        const flag = tokens[i].word;
        if (flag === "-m" && tokens[i + 1]?.word === "pytest") {
          const pos = tokens[i + 1].end;
          return `${cmd.slice(0, pos)} -x${cmd.slice(pos)}`;
        }
        i++;
        if (flag === "--") break;
        if (!flag.includes("=") && COVERAGE_VALUE_FLAGS.has(flag) && i < tokens.length) i++;
      }
      if (i < tokens.length && /(?:^|\/)pytest$/.test(tokens[i].word)) {
        const pos = tokens[i].end;
        return `${cmd.slice(0, pos)} -x${cmd.slice(pos)}`;
      }
      continue;
    }
    if (/(?:^|\/)pytest$/.test(bin)) {
      const pos = tokens[i].end;
      return `${cmd.slice(0, pos)} -x${cmd.slice(pos)}`;
    }
    if (/(?:^|\/)python(?:3(?:\.\d+)?)?$/.test(bin) && tokens[i + 1]?.word === "-m" && tokens[i + 2]?.word === "pytest") {
      const pos = tokens[i + 2].end;
      return `${cmd.slice(0, pos)} -x${cmd.slice(pos)}`;
    }
  }
  return cmd;
}

// How to tell whether a planted fault compiles, on its own, by the component's language file.
function compileProbe(audit: Audit, ex: Executor, comp: Component): { command: string; cwd: string } | null {
  const hooks = languageOf(comp.language)?.mutation;
  return hooks ? hooks.compileProbe(comp, { contract: audit.contract, root: ex.root }) : typecheckProbe(comp, audit.contract);
}

// How long one test run with a planted fault may take: the rubric's, or a slow toolchain's floor.
function faultRunSec(rubric: Rubric, comp: Component): number {
  return Math.max(rubric.mutation.runTimeoutSec, hooked(comp)?.budget?.mutationRunTimeoutSec ?? 0);
}

// Earlier sealed audits' faults in this component. `carried`: up to `cap` of the faults the last
// audit missed, planted again first and reported beside the estimate, never in it. `missed`: every
// other fault a sealed report named as missed, which is never planted as new again, so tests aimed at
// the named lines can't move the estimate. A fault an earlier audit caught stays in the pool: its
// line was never named, and tests can't be aimed at catching what they already catch.
// Disambiguates identical line text within the same file using its 0-based occurrence index among
// sites sharing (file, normalized before, operator) ordered by line number. Occurrence 0 keeps the
// exact base faultId so single-occurrence sites and prior audits remain compatible, while
// occurrences >= 1 get deterministic 16-hex ids that survive unrelated line shifts above them.
export function disambiguatedFaultId(site: Pick<Site, "file" | "before" | "operator">, occurrenceIndex = 0): string {
  if (occurrenceIndex <= 0) return faultId(site);
  const norm = site.before.trim().replace(/\s+/g, " ");
  return sha256(`${site.file}\n${norm}\n${site.operator}\n#${occurrenceIndex}`).slice(0, 16);
}

function siteLineKey(file: string, line: number, operator: string): string {
  return `${file}:${line}:${operator}`;
}

function siteContentKey(file: string, before: string, operator: string): string {
  return `${file}\n${before.trim().replace(/\s+/g, " ")}\n${operator}`;
}

// Maps each site (by "file:line:operator") to its occurrence-disambiguated faultId.
export function siteFaultIdMap(sites: readonly Site[]): Map<string, string> {
  const groups = new Map<string, Site[]>();
  for (const s of sites) {
    const key = siteContentKey(s.file, s.before, s.operator);
    const list = groups.get(key);
    if (list) list.push(s);
    else groups.set(key, [s]);
  }
  const out = new Map<string, string>();
  for (const list of groups.values()) {
    list.sort((a, b) => a.line - b.line);
    list.forEach((s, occ) => {
      out.set(siteLineKey(s.file, s.line, s.operator), disambiguatedFaultId(s, occ));
    });
  }
  return out;
}

function mutantFaultIdMap(
  mutants: ReadonlyArray<Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before">>,
  siteIds?: ReadonlyMap<string, string>,
): Map<Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before">, string> {
  const out = new Map<Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before">, string>();
  const unresolved: Array<Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before">> = [];
  for (const m of mutants) {
    if (siteIds && m.file && m.operator && m.line !== undefined) {
      const fromSite = siteIds.get(siteLineKey(m.file, m.line, m.operator));
      if (fromSite) {
        out.set(m, fromSite);
        continue;
      }
    }
    unresolved.push(m);
  }
  const groups = new Map<string, typeof unresolved>();
  for (const m of unresolved) {
    if (!m.file || !m.operator) {
      if (m.faultId) out.set(m, m.faultId);
      continue;
    }
    const base = m.before !== undefined ? faultId({ file: m.file, before: m.before, operator: m.operator }) : null;
    if (m.faultId && (!base || m.faultId !== base)) {
      out.set(m, m.faultId);
      continue;
    }
    const key = m.before !== undefined ? siteContentKey(m.file, m.before, m.operator) : `${m.file}\n${m.faultId ?? m.line ?? ""}\n${m.operator}`;
    const list = groups.get(key);
    if (list) list.push(m);
    else groups.set(key, [m]);
  }
  for (const list of groups.values()) {
    const byLine = new Map<number, typeof unresolved>();
    for (const m of list) {
      const ln = m.line ?? 0;
      const bucket = byLine.get(ln);
      if (bucket) bucket.push(m);
      else byLine.set(ln, [m]);
    }
    const sortedLines = [...byLine.keys()].sort((a, b) => a - b);
    sortedLines.forEach((ln, occ) => {
      for (const m of byLine.get(ln)!) {
        const id =
          m.before !== undefined && m.file && m.operator
            ? disambiguatedFaultId({ file: m.file, before: m.before, operator: m.operator }, occ)
            : occ === 0 && m.faultId
              ? m.faultId
              : sha256(`${m.file}\n${m.faultId ?? ln}\n${m.operator}\n#${occ}`).slice(0, 16);
        out.set(m, id);
      }
    });
  }
  return out;
}

export function missedSitesFromMutantsDisambiguated(
  mutants: ReadonlyArray<Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before" | "result">>,
  auditId?: string,
  currentSites?: readonly Site[],
): MissedFaultSite[] {
  const siteIds = currentSites ? siteFaultIdMap(currentSites) : undefined;
  const ids = mutantFaultIdMap(mutants, siteIds);
  const seen = new Set<string>();
  const out: MissedFaultSite[] = [];
  for (const m of mutants) {
    if (m.result !== "survived" || !m.file || !m.operator || m.line === undefined) continue;
    const id = ids.get(m) ?? `${m.file}:${m.line}:${m.operator}`;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({
      faultId: id,
      file: m.file,
      line: m.line,
      operator: m.operator,
      ...(auditId ? { firstSeenAudit: auditId } : {}),
      persistedAudits: 1,
      status: "new_miss",
    });
  }
  return out.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.operator.localeCompare(b.operator));
}

export function reconcilePersistentMissedSitesDisambiguated(opts: {
  prior: readonly MissedFaultSite[];
  currentMutants: ReadonlyArray<Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before" | "result">>;
  currentSites?: readonly Site[];
  auditId?: string;
}): PersistentMissedResult {
  const siteIds = opts.currentSites ? siteFaultIdMap(opts.currentSites) : undefined;
  const currentById = new Map<string, Site>();
  if (opts.currentSites && siteIds) {
    for (const s of opts.currentSites) {
      const id = siteIds.get(siteLineKey(s.file, s.line, s.operator)) ?? faultId(s);
      currentById.set(id, s);
    }
  }
  const mutantIds = mutantFaultIdMap(opts.currentMutants, siteIds);
  const caughtIds = new Set<string>();
  const survivedIds = new Map<string, Pick<Mutant, "faultId" | "file" | "line" | "operator" | "before" | "result">>();
  for (const m of opts.currentMutants) {
    const id = mutantIds.get(m);
    if (!id) continue;
    if (m.result === "caught") caughtIds.add(id);
    else if (m.result === "survived") survivedIds.set(id, m);
  }

  const persistent: MissedFaultSite[] = [];
  const resolved: string[] = [];
  const retired: string[] = [];
  const handled = new Set<string>();

  for (const prev of opts.prior) {
    if (handled.has(prev.faultId)) continue;
    handled.add(prev.faultId);
    if (caughtIds.has(prev.faultId)) {
      resolved.push(prev.faultId);
      continue;
    }
    const stillPresent = opts.currentSites ? currentById.get(prev.faultId) : undefined;
    if (opts.currentSites && !stillPresent && !survivedIds.has(prev.faultId)) {
      retired.push(prev.faultId);
      continue;
    }
    const survivedAgain = survivedIds.get(prev.faultId);
    persistent.push({
      faultId: prev.faultId,
      file: stillPresent?.file ?? survivedAgain?.file ?? prev.file,
      line: stillPresent?.line ?? survivedAgain?.line ?? prev.line,
      operator: stillPresent?.operator ?? survivedAgain?.operator ?? prev.operator,
      ...(prev.firstSeenAudit ? { firstSeenAudit: prev.firstSeenAudit } : {}),
      persistedAudits: prev.persistedAudits + (survivedAgain ? 1 : 0),
      status: "persisted",
    });
  }

  for (const [id, m] of survivedIds) {
    if (handled.has(id)) continue;
    if (!m.file || !m.operator || m.line === undefined) continue;
    handled.add(id);
    persistent.push({
      faultId: id,
      file: m.file,
      line: m.line,
      operator: m.operator,
      ...(opts.auditId ? { firstSeenAudit: opts.auditId } : {}),
      persistedAudits: 1,
      status: "new_miss",
    });
  }

  persistent.sort((a, b) => b.persistedAudits - a.persistedAudits || a.file.localeCompare(b.file) || a.line - b.line || a.operator.localeCompare(b.operator));
  return { persistent, resolved, retired };
}

function priorFaults(repo: string, componentId: string, cap: number): { carried: string[]; carriedBase: string[]; missed: string[] } {
  const p = paths(repo);
  const missedIn = (audit: Audit) => audit.mutants.filter((m) => m.component === componentId && m.file && m.operator && m.before && m.result === "survived");
  const ids = readHistory(p).filter((h) => h.kind === "audit").map((h) => h.id);
  const audits = new Map<string, Audit>();
  for (const id of ids) {
    try {
      audits.set(id, loadSealedAudit(p, id).audit);
    } catch {
      // An audit the history lists but this clone doesn't hold names nothing here.
    }
  }
  const last = audits.get(ids.at(-1) ?? "");
  const lastFaultEv = last ? [...(last.evidence ?? [])].reverse().find((e) => e.condition === "faults" && e.component === componentId) : undefined;
  const lastPersistent = (lastFaultEv?.estimate as CalibratedFaultEstimate | undefined)?.persistentMissed?.map((p) => p.faultId) ?? [];
  const lastMissed = last ? missedIn(last) : [];
  const lastMissedIds = mutantFaultIdMap(lastMissed);
  const carried = last ? [...new Set([...lastMissed.map((m) => lastMissedIds.get(m)!), ...lastPersistent])].slice(0, cap) : [];
  const carriedSet = new Set(carried);
  const carriedBase = [...new Set([
    ...carried,
    ...lastMissed.filter((m) => carriedSet.has(lastMissedIds.get(m)!)).map((m) => faultId({ file: m.file!, before: m.before!, operator: m.operator! })),
  ])];
  const missed = [...new Set([...audits.values()].flatMap((a) => {
    const ms = missedIn(a);
    const map = mutantFaultIdMap(ms);
    return ms.map((m) => map.get(m)!);
  }))].filter((id) => !carriedSet.has(id));
  return { carried, carriedBase, missed };
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const confidence = (x: number) => `${Math.round(x * 1000) / 10}%`;

// `cleanMs`: the longest clean run of the test command. From 2026-12-beta a run with a planted fault
// gets mutation.timeoutFactor times it, at least mutation.minRunSec and never more than the fixed limit,
// so a fault that makes the suite hang costs seconds rather than the whole limit.
// networkOn: the tests passed only with the network on, so the faults run with it on and say so.
export async function plantFaults(audit: Audit, repo: string, tree: string, ex: Executor, rubric: Rubric, testCmd: ContractCommand, budget: Budget, log: (s: string) => void, cleanMs?: number, networkOn = false): Promise<void> {
  const comp = audit.profile!.components.find((c) => c.id === testCmd.component)!;
  const runSec = faultRunSec(rubric, comp);
  const factor = rubric.mutation.timeoutFactor;
  const cleanSec = cleanMs ? Math.ceil(cleanMs / 1000) : 0;
  // Never cap the unmutated baseline or fault timeout below the measured clean.test duration plus
  // headroom (remaining component budget still caps via capped()), so slow suites that passed
  // clean.test in >10m do not immediately time out on their comment-only control run.
  const effectiveMaxSec = cleanSec > runSec ? Math.max(runSec, Math.ceil(cleanSec * 1.5) + 30) : runSec;
  const faultSec = factor && cleanMs ? Math.min(effectiveMaxSec, Math.max(rubric.mutation.minRunSec ?? 30, Math.ceil((factor * cleanMs) / 1000))) : effectiveMaxSec;
  const baselineSec = cleanSec > faultSec ? Math.min(effectiveMaxSec, Math.ceil(cleanSec * 1.25) + 30) : faultSec;
  // Used only when the clean tree passes it, so a repo's own type errors don't discard every fault.
  let probe = compileProbe(audit, ex, comp);
  if (probe) {
    const clean = await ex.exec(probe.command, probe.cwd, capped(budget, comp.id, runSec).sec);
    charge(budget, comp.id, clean.durationMs);
    if (clean.exitCode !== 0 || clean.timedOut) probe = null;
  }
  const rule = estimateRule(rubric.mutation);
  const identity = rubric.mutation.identity;
  const earlier = identity === "fault" ? priorFaults(repo, comp.id, rule ? carriedCap(rule) : rubric.mutation.perComponent) : { carried: [], carriedBase: [], missed: [] };
  const prior = earlier.carried;
  const count = (rule ? rule.maxPlanted : rubric.mutation.perComponent) + (rule ? prior.length : 0);
  const seed = plantSeed(audit, { tree, createdAt: audit.createdAt });
  const stratify = Boolean(rubric.mutation.stratifiedSampling);
  const freshFraction = rubric.mutation.freshSaltFraction;
  const targetPlatform = { platform: ex.where === "container" ? "linux" : process.platform, arch: process.arch };
  const childComponentDirs = (audit.profile?.components ?? [])
    .filter((c) => c.id !== comp.id && c.path !== "." && (comp.path === "." || c.path.startsWith(`${comp.path}/`)))
    .map((c) => c.path);
  let sites: Site[];
  let usedFreshSalt: string | undefined;
  if (typeof freshFraction === "number" && freshFraction > 0) {
    const freshSalt = audit.seed.pinned ? sha256(`${seed}:fresh-salt`).slice(0, 32) : freshFaultSalt();
    const picked = chooseSitesWithFreshSlice(repo, tree, comp, seed, count, audit.repo.commit, {
      identity,
      prior: earlier.carriedBase,
      exclude: earlier.missed,
      freshSalt,
      freshFraction,
      stratify,
      excludeDirs: childComponentDirs,
      ...targetPlatform,
    });
    sites = picked.sites;
    usedFreshSalt = picked.freshSalt;
  } else {
    sites = chooseSites(repo, tree, comp, seed, count, audit.repo.commit, {
      identity,
      prior: earlier.carriedBase,
      exclude: earlier.missed,
      stratify,
      excludeDirs: childComponentDirs,
      ...targetPlatform,
    });
  }
  const siteIds = siteFaultIdMap(allSites(tree, [...new Set(sites.map((s) => s.file))], comp.language));
  const siteIdOf = (s: Site) => siteIds.get(siteLineKey(s.file, s.line, s.operator)) ?? faultId(s);
  if (earlier.missed.length > 0) {
    const excludedSet = new Set(earlier.missed);
    sites = sites.filter((s) => !excludedSet.has(siteIdOf(s)));
  }
  if (prior.length > 0) {
    const priorOrder = new Map(prior.map((id, i) => [id, i]));
    const carriedSites = sites.filter((s) => priorOrder.has(siteIdOf(s))).sort((a, b) => priorOrder.get(siteIdOf(a))! - priorOrder.get(siteIdOf(b))!);
    const restSites = sites.filter((s) => !priorOrder.has(siteIdOf(s)));
    sites = [...carriedSites, ...restSites];
  }
  if (sites.length === 0) {
    addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp.id, strength: ex.strength, where: ex.where, result: "not_run", summary: "no places to plant a fault were found in files the tests import" });
    return;
  }
  const raw = ex.execFresh ?? ex.exec;
  const fresh = (command: string, cwd: string, timeoutSec: number) => raw(command, cwd, timeoutSec, testCmd.env ? { env: testCmd.env } : undefined);
  const control = rule ? await controlRun(audit, ex, comp, testCmd, sites, budget, baselineSec, fresh, log) : "";
  if (control === null) return;
  const mutants: Mutant[] = [];
  let n = audit.mutants.filter((m) => m.component === comp.id).length + 1;
  let cut = 0;
  // Runs with a planted fault that timed out on their own, not by the budget. A fault can make the
  // tests hang (an endless loop, a server left listening), which says nothing either way, so it counts
  // as neither caught nor missed. After two in a row the unmutated tests run once more: when they hang
  // too the runs stall whatever the fault and the rest aren't run; when they pass, planting goes on.
  let stalls = 0;
  let stalledOut = 0;
  let cleanFailedOut = 0;
  let hangs = 0;
  let unmutatedStalled = false;
  let cleanFailed = false;
  const runs = rubric.mutation.caughtRuns ?? rubric.mutation.flakeRuns;
  const decided = () => mutants.filter((m) => m.result === "caught" || m.result === "survived");
  const isCarried = (m: Mutant) => prior.includes(m.faultId!);
  const newDecided = () => decided().filter((m) => !isCarried(m));
  const estimate = () => {
    const carried = decided().filter(isCarried);
    return faultEstimate(newDecided().filter((m) => m.result === "caught").length, newDecided().length, rule!, rubric.mutation.minForPass, mutants.filter((m) => m.result !== "not_run" && !isCarried(m)).length, carried.length, carried.filter((m) => m.result === "caught").length);
  };
  // A narrowed run is used only once it passed on the clean tree, so a test that depends on another
  // file's setup can't read as a caught fault.
  const scopes = new Map<string, boolean>();
  let reach: ReturnType<typeof testsReaching> | undefined;
  const baseMutantCmd = failFastMutantCommand(testCmd.command);
  const testCommandFor = async (file: string): Promise<string> => {
    if (!rubric.mutation.scoped) return baseMutantCmd;
    let scoped: string | null = null;
    if (comp.language === "rust") {
      const crate = crateNameForFile(ex.root, file);
      scoped = crate ? scopeCargoCommandToCrate(baseMutantCmd, crate) : null;
    } else {
      reach ??= testsReaching(tree, comp, childComponentDirs);
      const tests = reach ? reach(file) : null;
      const scopedRaw = tests ? scopedCommand(testCmd.command, testCmd.cwd, tests, ex.root) : null;
      scoped = scopedRaw ? failFastMutantCommand(scopedRaw) : null;
    }
    if (!scoped) return baseMutantCmd;
    if (!scopes.has(scoped)) {
      const clean = await fresh(scoped, testCmd.cwd, capped(budget, comp.id, faultSec).sec);
      charge(budget, comp.id, clean.durationMs);
      const counts = countTests(audit.profile, comp.id, clean.output);
      scopes.set(scoped, clean.exitCode === 0 && !clean.timedOut && (counts === null || counts.total > 0));
    }
    return scopes.get(scoped) ? scoped : baseMutantCmd;
  };
  let lookedAt = 0;
  let memoryStops = 0;
  for (const site of sites) {
    if (rule) {
      const d = newDecided().length;
      if (d >= rule.maxDecided) break;
      if (atLook(d, rule) && d !== lookedAt) {
        lookedAt = d;
        if (!keepPlanting(estimate(), rule)) break;
      }
    }
    const id = `mut-${comp.id}-${n++}`;
    const record = {
      id,
      component: comp.id,
      file: site.file,
      line: site.line,
      operator: site.operator,
      before: redact(site.before),
      after: redact(site.after),
      faultId: siteIdOf(site),
      ...(site.slice ? { slice: site.slice } : {}),
      ...(site.stratum ? { stratum: site.stratum } : {}),
    };
    if (unmutatedStalled) {
      stalledOut++;
      mutants.push({ ...record, result: "not_run", exitCodes: [] });
      if (rule) break;
      continue;
    }
    if (cleanFailed) {
      cleanFailedOut++;
      mutants.push({ ...record, result: "not_run", exitCodes: [] });
      if (rule) break;
      continue;
    }
    if (overBudget(budget, comp.id) || budgetLeftSec(budget, comp.id) < 1) {
      cut++;
      mutants.push({ ...record, result: "not_run", exitCodes: [] });
      if (rule) break;
      continue;
    }
    if (stalls >= 2) {
      const limit = capped(budget, comp.id, faultSec);
      const clean = await fresh(testCmd.command, testCmd.cwd, limit.sec);
      charge(budget, comp.id, clean.durationMs);
      if (clean.timedOut) {
        if (limit.byBudget) {
          cut++;
        } else {
          unmutatedStalled = true;
          stalledOut++;
        }
        mutants.push({ ...record, result: "not_run", exitCodes: [] });
        if (rule) break;
        continue;
      }
      if (clean.exitCode !== 0 || (countTests(audit.profile, comp.id, clean.output)?.failed ?? 0) > 0) {
        cleanFailed = true;
        cleanFailedOut++;
        mutants.push({ ...record, result: "not_run", exitCodes: [] });
        if (rule) break;
        continue;
      }
      stalls = 0;
      if (overBudget(budget, comp.id) || budgetLeftSec(budget, comp.id) < 1) {
        cut++;
        mutants.push({ ...record, result: "not_run", exitCodes: [] });
        if (rule) break;
        continue;
      }
    }
    const filePath = join(ex.root, site.file);
    const command = await testCommandFor(site.file);
    const original = readText(filePath);
    writeStamped(filePath, applySite(original, site));
    const codes: number[] = [];
    let result: Mutant["result"] = "survived";
    try {
      if (probe) {
        const crate = comp.language === "rust" ? crateNameForFile(ex.root, site.file) : null;
        const probeCmd = (crate ? scopeCargoCommandToCrate(probe.command, crate) : null) ?? probe.command;
        const compiled = await fresh(probeCmd, probe.cwd, capped(budget, comp.id, runSec).sec);
        charge(budget, comp.id, compiled.durationMs);
        if (compiled.exitCode !== 0 && !compiled.timedOut && compileFailed(comp, compiled.output, "typecheck")) {
          codes.push(compiled.exitCode ?? -1);
          result = "discarded";
        }
      }
      for (let run = 0; run < runs && result !== "discarded"; run++) {
        const limit = capped(budget, comp.id, faultSec);
        const out = await fresh(command, testCmd.cwd, limit.sec);
        charge(budget, comp.id, out.durationMs);
        codes.push(out.exitCode ?? -1);
        if (out.timedOut) {
          if (limit.byBudget) cut++;
          else {
            stalls++;
            hangs++;
          }
          result = "not_run";
          break;
        }
        stalls = 0;
        // Stopped at the audit's memory limit or a full disk: the run says nothing about the tests,
        // as an install, build or test stopped there doesn't, so it counts neither way.
        if (out.exitCode !== 0 && diagnose(out.output, false, "test", out.exitCode).cause === "resource") {
          memoryStops++;
          result = "not_run";
          break;
        }
        if (out.exitCode === 0 && !((countTests(audit.profile, comp.id, out.output)?.failed ?? 0) > 0)) {
          result = run === 0 ? "survived" : "discarded";
          break;
        }
        if (compileFailed(comp, out.output, "test")) {
          result = "discarded";
          break;
        }
        result = "caught";
      }
    } finally {
      writeStamped(filePath, original);
    }
    mutants.push({ ...record, result, exitCodes: codes });
  }
  saveMutantDetails(tree, mutants);
  audit.mutants.push(...mutants.map((m) => ({ id: m.id, component: m.component, result: m.result, exitCodes: m.exitCodes })));
  const counted = decided();
  const caught = counted.filter((m) => m.result === "caught").length;
  const operators = [...new Set(mutants.map((m) => m.operator))].join(", ");
  const missed = mutants.filter((m) => m.result === "survived").map((m) => m.id);
  const missedNote = missed.length ? `; missed ${missed.length}${MISSED_AFTER_SEAL}` : "";
  let result: Evidence["result"];
  let summary: string;
  let est: CalibratedFaultEstimate | null = null;
  if (rule) {
    const carried = decided().filter(isCarried);
    const nonCarried = mutants.filter((m) => !isCarried(m));
    const freshSaltSlice =
      typeof freshFraction === "number" && freshFraction > 0
        ? summarizeSaltSlices(nonCarried, usedFreshSalt, freshFraction)
        : undefined;
    const rawReach = rubric.mutation.recordReach
      ? sourceFileReach(sourceFiles(tree, comp, targetPlatform, childComponentDirs), mutants, targetFiles(tree, comp, targetPlatform, childComponentDirs))
      : undefined;
    // Never leak surviving mutant file paths into pre-seal draft audit.json;
    // revealMutants() restores full file lists and reconciles persistentMissed at seal() time.
    const draftReach = rawReach ? { ...rawReach, reachedFiles: [], unreachedPlantedFiles: [] } : undefined;
    est = calibratedFaultEstimate({
      caught: newDecided().filter((m) => m.result === "caught").length,
      decided: newDecided().length,
      rule,
      minForPass: rubric.mutation.minForPass,
      planted: mutants.filter((m) => m.result !== "not_run" && !isCarried(m)).length,
      carried: carried.length,
      carriedCaught: carried.filter((m) => m.result === "caught").length,
      ...(freshSaltSlice ? { freshSalt: freshSaltSlice } : {}),
      ...(draftReach ? { reach: draftReach } : {}),
    });
    const cutNote = (cut ? "; the time budget ran out before the estimate was decided" : "") + hangNote(hangs, stalledOut, cleanFailedOut) + memoryNote(memoryStops);
    const scopedNote = [...scopes.values()].some(Boolean) ? "; each ran only the tests that import its file" : "";
    const share = `caught ${est.caught} of ${est.decided} ${est.carried ? "new " : ""}planted faults (${pct(est.rate)})`;
    result = est.verdict === "strong" ? "pass" : est.verdict === "weak" ? "fail" : "not_run";
    const why = est.decided < rubric.mutation.minForPass ? `; at least ${rubric.mutation.minForPass} must give a clear result` : est.decided >= rule.maxDecided || est.planted >= rule.maxPlanted ? `; the cap of ${rule.maxDecided} was reached` : !cut && !stalledOut && !cleanFailedOut ? "; no more places to plant a fault" : "";
    const tailNote = control + carriedNote(mutants.filter((m) => isCarried(m) && (m.result === "caught" || m.result === "survived"))) + missedNote;
    summary =
      est.verdict === "strong"
        ? `${share}: strong, at least ${pct(est.low)} with ${confidence(rule.strongConfidence)} confidence (tried: ${operators})${scopedNote}${cutNote}${tailNote}`
        : est.verdict === "weak"
          ? `${share}: weak, at most ${pct(est.high)} with ${confidence(rule.weakConfidence)} confidence${scopedNote}${cutNote}${tailNote}`
          : `${share}: inconclusive, between ${pct(est.low)} and ${pct(est.high)}, too few to tell strong tests from weak ones${why}${scopedNote}${cutNote}${tailNote}`;
  } else {
    const cutNote = (cut ? `; the time budget cut off ${cut} of ${sites.length}` : "") + hangNote(hangs, stalledOut, cleanFailedOut) + memoryNote(memoryStops);
    const need = killRateOf(rubric.mutation);
    result = faultsVerdict(caught, counted.length, rubric.mutation);
    const share = need < 1 ? ` the ${Math.round(need * 100)}% the rubric requires` : "";
    summary =
      result === "not_run"
        ? `only ${counted.length} planted faults gave a clear result; at least ${rubric.mutation.minForPass} are needed${cutNote}`
        : result === "pass" && caught === counted.length
          ? `caught ${caught} of ${counted.length} planted faults (tried: ${operators})${cutNote}`
          : result === "pass"
            ? `caught ${caught} of ${counted.length} planted faults, at or above${share} (tried: ${operators})${cutNote}${missedNote}`
            : `caught ${caught} of ${counted.length} planted faults${share ? `, below${share}` : ""}${cutNote}${missedNote}`;
  }
  if (networkOn) summary += `; ${PLANTED_ONLINE}`;
  log(`  faults in ${comp.id}: ${summary}`);
  // Too few results because the budget ran out is the audit's limit, not weak tests.
  const blocked = cut && result === "not_run" ? { blocked: BUDGET_OUT } : unmutatedStalled && stalledOut && result === "not_run" ? { blocked: "the tests kept timing out, with a planted fault and again without one, so the fault check couldn't finish" } : memoryStops && result === "not_run" ? { blocked: `test runs with planted faults were stopped at the audit's memory limit, so the fault check couldn't finish; ${ex.where === "container" ? "give the container more with `readiness replay --memory <MB>`" : "rerun on a machine with more memory"}` } : {};
  const finalResult: Evidence["result"] = result === "not_run" && !("blocked" in blocked) && est && (est.decided > 0 || est.planted > 0) ? "inconclusive" : result;
  addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp.id, strength: ex.strength, where: ex.where, result: finalResult, summary, image: ex.image ?? undefined, ...(missed.length ? { missedFaults: missed } : {}), ...(est ? { estimate: est } : {}), ...blocked });
}

const MISSED_AFTER_SEAL = " (the sealed report says where)";

// Faults that made the tests hang count neither way; the note says how many, and whether planting
// stopped because the unmutated tests hung or failed as well.
function hangNote(hangs: number, stalledOut: number, cleanFailedOut = 0): string {
  if (!hangs) return "";
  const counted = `; ${hangs} planted ${hangs === 1 ? "fault" : "faults"} made the tests run past their time limit and ${hangs === 1 ? "counts" : "count"} neither way`;
  if (stalledOut) return `${counted}; planting stopped because the tests then timed out without a fault too`;
  if (cleanFailedOut) return `${counted}; planting stopped because the tests then failed without a fault`;
  return counted;
}

// Before any fault: one change that can't alter behaviour, a comment at the end of a file the faults
// go in, and one run of the tests. Tests that check the source's text (a `git diff`, a hash, a
// generated-code check chained before the runner) fail on it, and would read every planted fault as
// caught, so the fault check is left undetermined with the reason. A linter that rejects the comment
// fails it too; the reason names both. Returns the note for the faults
// row when the tests passed, "" when no file takes a comment, and null when it recorded the result.
async function controlRun(audit: Audit, ex: Executor, comp: Component, testCmd: ContractCommand, sites: { file: string }[], budget: Budget, faultSec: number, fresh: (command: string, cwd: string, timeoutSec: number) => Promise<RunOutcome>, log: (s: string) => void): Promise<string | null> {
  const file = [...new Set(sites.map((s) => s.file))].find((f) => withControlComment(f, readText(join(ex.root, f))) !== null);
  if (!file) return "";
  const record = (summary: string, extra: Partial<Evidence> = {}): null => {
    log(`  faults in ${comp.id}: ${summary}`);
    addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp.id, strength: ex.strength, where: ex.where, result: "not_run", summary, command: testCmd.command, cwd: testCmd.cwd, image: ex.image ?? undefined, ...extra });
    return null;
  };
  if (overBudget(budget, comp.id) || budgetLeftSec(budget, comp.id) < 1) return record("no fault was planted: the time budget ran out first", { blocked: BUDGET_OUT });
  const filePath = join(ex.root, file);
  const original = readText(filePath);
  writeStamped(filePath, withControlComment(file, original)!);
  let out: RunOutcome;
  const limit = capped(budget, comp.id, faultSec);
  try {
    out = await fresh(testCmd.command, testCmd.cwd, limit.sec);
    charge(budget, comp.id, out.durationMs);
  } finally {
    writeStamped(filePath, original);
  }
  if (out.timedOut) return record(`no fault was planted: the test run with only a comment added to ${file} timed out`, limit.byBudget ? { blocked: BUDGET_OUT } : {});
  if (out.exitCode !== 0 && diagnose(out.output, false, "test", out.exitCode).cause === "resource") return record(`no fault was planted: the test run with only a comment added to ${file} was stopped at the audit's memory limit`, { blocked: "the control run was stopped at the audit's memory limit, so the fault check couldn't start" });
  if (out.exitCode === 0 && !((countTests(audit.profile, comp.id, out.output)?.failed ?? 0) > 0)) return `; a comment added to ${file} left the tests passing`;
  return record(`no fault was planted: the test command failed when only a comment was added to ${file}, a change that can't alter behaviour, so a failure with a planted fault couldn't be told from a failure on any edit (a \`git diff\`, hash or generated-code check, or a linter that rejects the comment)`, { exitCode: out.exitCode ?? undefined });
}

// The faults the last audit missed, planted again and reported apart from the estimate they don't count in.
function carriedNote(carried: Mutant[]): string {
  if (!carried.length) return "";
  return `; ${carried.filter((m) => m.result === "caught").length} of the ${carried.length} faults the last audit missed are now caught, planted again and not counted`;
}

// A type-check that exits 0 proves nothing until it has been seen to fail: one known type error goes
// at the end of a file the component's tests import, the type-check must fail on it, and it must
// pass again once the line is removed. Runs only after every type-check of the component passed.
async function typecheckCanary(audit: Audit, rubric: Rubric, repo: string, tree: string, ex: Executor, comp: Component, results: PhaseResult[], budget: Budget, log: (s: string) => void): Promise<void> {
  const typechecks = commandsFor(audit.contract, comp.id, "typecheck");
  const runs = results.filter((r) => typechecks.some((c) => c.id === r.cmd.id));
  if (typechecks.length === 0 || runs.length !== typechecks.length || runs.some((r) => r.status !== "pass")) return;
  const base = { checkId: "verify.canonical_interface", condition: "commands" as CondId, component: comp.id, strength: ex.strength, where: ex.where, image: ex.image ?? undefined };
  const maxDirs = rubric.canary?.typecheckDirs ?? 1;
  if (maxDirs > 1) {
    const sites = typeCanarySites(repo, tree, comp, audit.repo.commit, maxDirs);
    if (sites.length === 0) {
      const summary = `no type error was planted: ${comp.id}'s tests import no ${TYPE_CANARIES.map((c) => c.label).join(" or ")} file, so its type-check counts on its exit code alone`;
      log(`  type-check canary in ${comp.id}: ${summary}`);
      addEvidence(audit, { ...base, result: "not_run", summary, canary: { kind: "typecheck", file: null, files: [], exempt: true } });
      return;
    }
    if (overBudget(budget, comp.id) || budgetLeftSec(budget, comp.id) < 1) {
      addEvidence(audit, { ...base, result: "not_run", summary: "no type error was planted: the time budget ran out first", command: typechecks[0].command, cwd: typechecks[0].cwd, canary: { kind: "typecheck", file: sites[0].file, files: sites.map((s) => s.file), line: sites[0].line }, blocked: BUDGET_OUT });
      return;
    }
    const fresh = ex.execFresh ?? ex.exec;
    const res = await runTypeCanary(
      sites,
      typechecks.map((c) => ({ command: c.command, cwd: c.cwd, timeoutSec: capped(budget, comp.id, c.timeoutSec).sec, env: c.env })),
      ex.root,
      (command, cwd, timeoutSec, opts) => fresh(command, cwd, timeoutSec, opts),
      { write: writeStamped, onCharge: (ms) => charge(budget, comp.id, ms) },
    );
    log(`  type-check canary in ${comp.id}: ${res.summary}`);
    const canary = { kind: "typecheck" as const, file: res.file, files: res.files, ...(res.line ? { line: res.line } : {}), ...(res.exempt ? { exempt: true } : {}) };
    switch (res.status) {
      case "pass":
        addEvidence(audit, { ...base, result: "pass", summary: res.summary, command: res.command ?? typechecks[0].command, cwd: res.cwd ?? typechecks[0].cwd, canary });
        return;
      case "fail":
        addEvidence(audit, { ...base, result: "fail", summary: res.summary, command: res.command ?? typechecks[0].command, cwd: res.cwd ?? typechecks[0].cwd, exitCode: res.exitCode ?? 0, canary });
        return;
      case "exempt":
      case "not_run":
        addEvidence(audit, { ...base, result: "not_run", summary: res.summary, command: res.command ?? typechecks[0].command, cwd: res.cwd ?? typechecks[0].cwd, canary });
        return;
      default: {
        const never: never = res.status;
        throw new Error(`unknown canary status ${String(never)}`);
      }
    }
  }
  const site = typeCanarySite(repo, tree, comp, audit.repo.commit);
  if (!site) {
    const summary = `no type error was planted: ${comp.id}'s tests import no ${TYPE_CANARIES.map((c) => c.label).join(" or ")} file, so its type-check counts on its exit code alone`;
    log(`  type-check canary in ${comp.id}: ${summary}`);
    addEvidence(audit, { ...base, result: "not_run", summary, canary: { kind: "typecheck", file: null, exempt: true } });
    return;
  }
  const canary = { kind: "typecheck" as const, file: site.file, line: site.line };
  const cmd = typechecks[0];
  const record = (result: Evidence["result"], summary: string, extra: Partial<Evidence> = {}) => {
    log(`  type-check canary in ${comp.id}: ${summary}`);
    addEvidence(audit, { ...base, result, summary, command: cmd.command, cwd: cmd.cwd, canary, ...extra });
  };
  if (overBudget(budget, comp.id) || budgetLeftSec(budget, comp.id) < 1) return record("not_run", "no type error was planted: the time budget ran out first", { blocked: BUDGET_OUT });
  const fresh = ex.execFresh ?? ex.exec;
  const filePath = join(ex.root, site.file);
  const original = readText(filePath);
  const caught: ContractCommand[] = [];
  let stalled: string | null = null;
  writeStamped(filePath, withCanary(original, site.line));
  try {
    for (const c of typechecks) {
      const limit = capped(budget, comp.id, c.timeoutSec);
      const out = await fresh(c.command, c.cwd, limit.sec, c.env ? { env: c.env } : undefined);
      charge(budget, comp.id, out.durationMs);
      if (out.timedOut) {
        stalled = limit.byBudget ? BUDGET_OUT : `\`${c.command}\` timed out with the planted type error`;
        break;
      }
      if (out.exitCode !== 0) caught.push(c);
    }
  } finally {
    writeStamped(filePath, original);
  }
  if (stalled) return record("not_run", `the type-check with a type error planted in ${site.file} didn't finish: ${stalled}`, stalled === BUDGET_OUT ? { blocked: BUDGET_OUT } : {});
  const shown = `\`${site.line}\``;
  if (caught.length === 0) return record("fail", `the type-check (\`${cmd.command}\`) passed with a type error planted in ${site.file} (${shown}), so it doesn't check that file`, { exitCode: 0 });
  // The same command passing again without the line shows the failure came from the planted error.
  for (const c of caught) {
    const limit = capped(budget, comp.id, c.timeoutSec);
    const again = await fresh(c.command, c.cwd, limit.sec, c.env ? { env: c.env } : undefined);
    charge(budget, comp.id, again.durationMs);
    if (again.exitCode !== 0 || again.timedOut) return record("not_run", `the type-check failed with a type error planted in ${site.file}, but didn't pass again once it was removed, so the failure can't be pinned on it`);
  }
  record("pass", `the type-check (\`${caught[0].command}\`) failed on a type error planted in ${site.file} (${shown}) and passed again once it was removed`);
}

async function lintCanary(audit: Audit, repo: string, tree: string, ex: Executor, comp: Component, results: PhaseResult[], budget: Budget, log: (s: string) => void, emit: (entry: Omit<Evidence, "id" | "at">) => void = (entry) => addEvidence(audit, entry)): Promise<void> {
  const lints = commandsFor(audit.contract, comp.id, "lint");
  const runs = results.filter((r) => lints.some((c) => c.id === r.cmd.id));
  if (lints.length === 0 || runs.length !== lints.length || runs.some((r) => r.status !== "pass")) return;
  const base = { checkId: "verify.canonical_interface", condition: "commands" as CondId, component: comp.id, strength: ex.strength, where: ex.where, image: ex.image ?? undefined };
  const site = lintCanarySite(repo, tree, comp, audit.repo.commit);
  if (!site) {
    const summary = `no lint violation was planted: no ${LINT_CANARIES.map((c) => c.label).join(", ")} file was available in ${comp.id}, so its lint command counts on its exit code alone`;
    log(`  lint canary in ${comp.id}: ${summary}`);
    emit({ ...base, result: "not_run", summary, canary: { kind: "lint", file: null, exempt: true } });
    return;
  }
  if (overBudget(budget, comp.id) || budgetLeftSec(budget, comp.id) < 1) {
    emit({ ...base, result: "not_run", summary: "no lint violation was planted: the time budget ran out first", command: lints[0].command, cwd: lints[0].cwd, canary: { kind: "lint", file: site.file, line: site.line }, blocked: BUDGET_OUT });
    return;
  }
  const fresh = ex.execFresh ?? ex.exec;
  const res = await runLintCanary(
    site,
    lints.map((c) => ({ command: c.command, cwd: c.cwd, timeoutSec: capped(budget, comp.id, c.timeoutSec).sec, env: c.env })),
    ex.root,
    (command, cwd, timeoutSec, opts) => fresh(command, cwd, timeoutSec, opts),
    { write: writeStamped, onCharge: (ms) => charge(budget, comp.id, ms) },
  );
  log(`  lint canary in ${comp.id}: ${res.summary}`);
  const canary = { kind: "lint" as const, file: res.file, files: res.files, ...(res.line ? { line: res.line } : {}), ...(res.exempt ? { exempt: true } : {}) };
  switch (res.status) {
    case "pass":
      emit({ ...base, result: "pass", summary: res.summary, command: res.command ?? lints[0].command, cwd: res.cwd ?? lints[0].cwd, canary });
      return;
    case "fail":
      emit({ ...base, result: "fail", summary: res.summary, command: res.command ?? lints[0].command, cwd: res.cwd ?? lints[0].cwd, exitCode: res.exitCode ?? 0, canary });
      return;
    case "exempt":
    case "not_run":
      emit({ ...base, result: "not_run", summary: res.summary, command: res.command ?? lints[0].command, cwd: res.cwd ?? lints[0].cwd, canary });
      return;
    default: {
      const never: never = res.status;
      throw new Error(`unknown canary status ${String(never)}`);
    }
  }
}

// Next to the audit tree, outside the repository, and deleted with it once the seal copies it in.
// Writes a planted fault, or the original back, with a modification time in whole seconds later than
// any this audit gave before and later than now. Caches that trust a file whose time and size are
// unchanged, such as Python's .pyc files (which compare whole seconds), can't then run one version as
// the other when a run takes under a second, and a build that compares times with its outputs sees
// each write as newer than anything built from the one before.
let lastStamp = 0;
export function writeStamped(path: string, text: string): void {
  writeFileSync(path, text);
  lastStamp = Math.max(Math.floor(Date.now() / 1000) + 1, lastStamp + 1);
  utimesSync(path, lastStamp, lastStamp);
}

export function mutantsFile(tree: string): string {
  return join(dirname(tree), "mutants.json");
}

function saveMutantDetails(tree: string, mutants: Mutant[]): void {
  const f = mutantsFile(tree);
  const prior = exists(f) ? readJson<Mutant[]>(f) : [];
  writeJson(f, [...prior, ...mutants]);
}

// At the seal, after every result is final: put each fault's site back, name the missed ones,
// restore full source-file reach paths, and reconcile persistent missed sites against prior audits.
export function revealMutants(audit: Audit, tree: string, repo?: string): void {
  const f = mutantsFile(tree);
  if (exists(f)) {
    const details = new Map(readJson<Mutant[]>(f).map((m) => [m.id, m]));
    audit.mutants = audit.mutants.map((m) => ({ ...details.get(m.id), ...m }));
    for (const e of audit.evidence) {
      if (!e.missedFaults?.length || !e.summary.includes(MISSED_AFTER_SEAL)) continue;
      const where = e.missedFaults.map((id) => details.get(id)).filter((m): m is Mutant => Boolean(m)).map((m) => `${m.operator} at ${m.file}:${m.line}`);
      if (where.length) e.summary = e.summary.replace(/; missed \d+ \(the sealed report says where\)/, `; missed: ${where.join(", ")}`);
    }
  }
  const rubric = loadRubric(audit.rubric);
  if (!rubric.mutation.recordReach && !rubric.mutation.persistMissedSites) return;
  let prevAudit: Audit | null = null;
  if (repo && rubric.mutation.persistMissedSites) {
    const p = paths(repo);
    const prevId = [...readHistory(p)].reverse().find((h) => h.kind === "audit" && h.id !== audit.id)?.id;
    if (prevId) {
      try {
        prevAudit = loadSealedAudit(p, prevId).audit;
      } catch {
        prevAudit = null;
      }
    }
  }
  for (const comp of audit.profile?.components ?? []) {
    if (!comp.assessed) continue;
    const faultEv = [...audit.evidence].reverse().find((e) => e.condition === "faults" && e.component === comp.id);
    if (!faultEv?.estimate) continue;
    const est = faultEv.estimate as CalibratedFaultEstimate;
    const compMutants = audit.mutants.filter((m) => m.component === comp.id);
    const compTarget = { platform: faultEv.where === "container" ? "linux" : process.platform, arch: process.arch };
    const childComponentDirs = (audit.profile?.components ?? [])
      .filter((c) => c.id !== comp.id && c.path !== "." && (comp.path === "." || c.path.startsWith(`${comp.path}/`)))
      .map((c) => c.path);
    const compSrc = exists(tree) ? sourceFiles(tree, comp, compTarget, childComponentDirs) : [];
    if (rubric.mutation.recordReach && (compMutants.length > 0 || compSrc.length > 0)) {
      est.reach = sourceFileReach(compSrc, compMutants, exists(tree) ? targetFiles(tree, comp, compTarget, childComponentDirs) : undefined);
    }
    if (rubric.mutation.persistMissedSites) {
      let priorPersistent: MissedFaultSite[] = [];
      if (prevAudit) {
        const prevFaultEv = [...(prevAudit.evidence ?? [])].reverse().find((e) => e.condition === "faults" && e.component === comp.id);
        const prevEst = prevFaultEv?.estimate as CalibratedFaultEstimate | undefined;
        priorPersistent = prevEst?.persistentMissed ?? missedSitesFromMutantsDisambiguated(prevAudit.mutants.filter((m) => m.component === comp.id), prevAudit.id);
      }
      const currentSites = exists(tree) && compSrc.length > 0 ? allSites(tree, compSrc, comp.language) : undefined;
      const reconciled = reconcilePersistentMissedSitesDisambiguated({
        prior: priorPersistent,
        currentMutants: compMutants,
        currentSites,
        auditId: audit.id,
      });
      if (reconciled.persistent.length > 0) est.persistentMissed = reconciled.persistent;
      else delete est.persistentMissed;
    }
  }
}

const TOOL_SETUP_MS = 10 * 60 * 1000;

// The last line of a runtime's error that says something: Docker ends with "Run 'docker run --help'".
function startError(output: string): string {
  const lines = output.trim().split("\n").map((l) => l.trim()).filter((l) => l && !/^Run '.+--help'/.test(l) && !/^See '.+--help'/.test(l));
  return (lines.pop() ?? "no output").replace(/^docker: /, "").slice(0, 300);
}

// A clean container, or host mode when the user allowed it, or nothing: never a silent fallback to
// the host. With nothing, every command is recorded as not run with the reason, so Level 1 is
// unproven on this machine and the report says why.
export interface ExecutorGroup {
  ex: Executor;
  // The assessed components whose commands run here.
  components: string[];
  // Whether the repo-wide commands ("*") run here too.
  repoWide: boolean;
}

// Every executor of one replay: one per image, so a mixed-language repo runs each component in its
// own toolchain's image.
export interface Executors {
  groups: ExecutorGroup[];
  // Where a component's commands and planted faults run.
  forComponent(id: string): Executor;
  // Where the repo-wide commands and the instruction replay run: the repo's image, or the most
  // active component's when nothing repo-wide runs.
  repo: Executor;
  close(): void;
  // Set when the repo's declared environment image didn't build, so nothing ran in it.
  declaredFailure?: ReturnType<typeof declaredBuildFailure>;
  // Additional per-group isolated worktree copies to remove on close.
  extraDirs?: string[];
}

function executorSet(groups: ExecutorGroup[], profile: Profile, extraDirs: string[] = []): Executors {
  const timedOut = new Set<string>();
  for (const g of groups) banRepeats(g.ex, timedOut);
  const forComponent = (id: string) => (groups.find((g) => g.components.includes(id)) ?? groups[0]).ex;
  const top = profile.components.filter((c) => c.assessed).sort((a, b) => b.changeShare - a.changeShare)[0];
  const repo = groups.find((g) => g.repoWide)?.ex ?? (top ? forComponent(top.id) : groups[0].ex);
  return {
    groups,
    forComponent,
    repo,
    extraDirs,
    close: () => {
      for (const g of groups) {
        try {
          g.ex.close();
        } catch {
          // Close every remaining executor even when one fails.
        }
      }
      for (const d of extraDirs) tryRemoveTree(d);
    },
  };
}

// The program a command line runs first, past `cd dir &&` and variable assignments.
function leadingTool(command: string): string {
  const first = command.split(/\s*(?:&&|;|\|\|)\s*/).map((p) => p.trim()).find((p) => p && !/^cd\s/.test(p)) ?? "";
  return first.split(/\s+/).find((w) => !/^[A-Za-z_]\w*=/.test(w)) ?? "";
}

// The executor for one replayed instruction: the component whose folder the command runs in, else
// the component of the language its tool (or its Make target's recipe) belongs to, preferring one
// whose folder holds the working directory, else the root component, else the repo's executor.
export function instructionComponent(profile: Profile, tree: string, cwd: string, command: string): Component | null {
  const assessed = profile.components.filter((c) => c.assessed).sort((a, b) => b.path.length - a.path.length || b.changeShare - a.changeShare);
  const holds = (c: Component) => c.path === "." || cwd === c.path || cwd.startsWith(`${c.path}/`);
  const inside = assessed.find((c) => c.path !== "." && holds(c));
  if (inside) return inside;
  let tool = leadingTool(command);
  if (tool === "make") {
    const target = command.trim().split(/\s+/).slice(1).find((w) => !w.startsWith("-")) ?? "";
    tool = target ? leadingTool(makeRecipe(tree, cwd, target).split("\n")[0] ?? "") : "";
  }
  const codes = codesOfTool(tool);
  const byTool = assessed.filter((c) => codes.includes(c.language)).sort((a, b) => Number(holds(b)) - Number(holds(a)) || b.changeShare - a.changeShare)[0];
  if (byTool) return byTool;
  return assessed.find((c) => c.path === ".") ?? null;
}

export function instructionExecutor(exs: Pick<Executors, "forComponent" | "repo">, profile: Profile, tree: string, cwd: string, command: string): Executor {
  const comp = instructionComponent(profile, tree, cwd, command);
  return comp ? exs.forComponent(comp.id) : exs.repo;
}

// Past the whole budget, the setup the budget doesn't count: pulls, added tools and toolchain copies.
const SETUP_ALLOWANCE_MIN = 120;

// How long the audit's containers live unless it stops them: the whole budget and the setup around it.
export function containerLifetimeSec(budgetTotalMinutes: number): number {
  return (budgetTotalMinutes + SETUP_ALLOWANCE_MIN) * 60;
}

function isRealRubyComponent(c: Component | undefined): boolean {
  return Boolean(c && c.language === "ruby" && hooked(c)?.testCounts === rubyTestCounts);
}

// Starts one clean container and adds what the audit's own image lacks for these components.
function startContainer(audit: Audit, runtime: NonNullable<ReturnType<typeof detectRuntime>>, image: string, imageSource: Executor["imageSource"], copyDir: string, limits: ReturnType<typeof probeLimits>, comps: Component[], forWhom: string, log: (s: string) => void, lifetimeSec: number): Executor | { error: string } {
  const hasRuby = comps.some((c) => isRealRubyComponent(c));
  const session = new ContainerSession(runtime, `readiness-${audit.id}-${randomHex(3)}`, image, copyDir, audit.environment.registryEnv, hostUser(), limits, lifetimeSec);
  const started = session.start(log);
  if (!started.ok) {
    session.remove();
    log(`Could not start a container${forWhom}: ${startError(started.output)}`);
    return { error: startError(started.output) };
  }
  session.enableCorepack();
  if (session.userEntry === "missing" && session.user) {
    const missing = (audit.environment.userEntryMissing ??= { uid: session.user.split(":")[0], images: [] });
    if (!missing.images.includes(image)) missing.images.push(image);
    log(`The image's user can't write /etc/passwd, so uid ${missing.uid} has no entry in ${image}; a tool that looks up its user may fail there.`);
  }
  const digest = digestOf(image);
  log(`Replaying${forWhom} in a clean ${runtime.bin} container (${image}${digest ? `, pinned at ${digest.slice(0, 19)}` : ""}; ${limits.cpus ? `${limits.cpus} CPUs, ` : ""}${limits.memoryMb} MB, ${limits.pids} processes).`);
  // Components of one language in another's image, as with --image, may need what that image lacks.
  for (const l of LANGUAGES) {
    const need = l.sharedRoot?.foreignImage?.(image);
    if (!need || !comps.some((c) => l.codes.includes(c.language))) continue;
    const added = session.asImageUser(need.command, 600000);
    log(added.ok ? need.added : `${need.failed}: ${tail(added.output, 300)}`);
  }
  // A tool missing from the repo's own image is the repo's to add, so only the audit's images get
  // one. Poetry needs the venv module above.
  if (imageSource !== "repo") {
    for (const t of toolSetup(audit.profile!, copyDir, new Set(comps.map((c) => c.id)), audit.contract)) {
      if (session.asImageUser(t.present ?? `command -v ${t.tool}`, 60000).ok) continue;
      const added = session.asImageUser(t.install, TOOL_SETUP_MS, { registry: true });
      (audit.environment.tools ??= []).push({ spec: t.spec, added: added.ok });
      log(added.ok ? `Added ${t.spec} to the image for the frozen install.` : `Couldn't add ${t.spec} to the image, so its install will be blocked: ${tail(added.output, 300)}`);
    }
    const copies = toolchainCopies(audit.profile!, copyDir, new Set(comps.map((c) => c.id)));
    const registers = new Set<string>();
    for (const t of copies) {
      const copied = session.copyFromImage(t.image, t.from, t.to);
      (audit.environment.toolchains ??= []).push({ spec: t.spec, image: t.image, reason: t.reason, added: copied.ok });
      if (copied.ok) registers.add(t.register(HOME_DIR));
      log(copied.ok ? `Added ${t.spec} from ${t.image} at ${t.to}, because ${t.reason}.` : `Couldn't add ${t.spec} from ${t.image}, needed because ${t.reason}: ${tail(copied.output, 300)}`);
    }
    for (const r of registers) {
      const done = session.asImageUser(r, 60000);
      if (!done.ok) log(`Couldn't register the added toolchains: ${tail(done.output, 300)}`);
    }
  }
  session.reclaimHome();
  if (hasRuby) {
    const dirs = rubyIsolationDirs();
    const joined = dirs.join(" ");
    session.asImageUser(`mkdir -p ${joined} && chmod 1777 ${joined}${session.user ? ` && ${reclaimCommand(session.user, dirs)}` : ""}`, 60000);
  }
  return containerExecutor(session, copyDir, imageSource, hasRuby ? rubyContainerEnv() : undefined);
}

function hostModeSafety(audit: Audit, vm: VmDetection | null = null): void {
  if (!audit.safety.some((s) => s.kind === "host_mode")) audit.safety.push({ id: `saf-${String(audit.safety.length + 1).padStart(3, "0")}`, kind: "host_mode", file: ".", detail: vm ? vmModeNote(vm) : HOST_MODE_NOTE, blocking: false });
}

// Host mode, on a disposable VM when this machine is one.
function hostModeExecutor(audit: Audit, copyDir: string, vm: VmDetection | null): Executor {
  hostModeSafety(audit, vm);
  audit.environment.hostMode = true;
  if (!vm) return hostExecutor(copyDir, audit.environment.registryEnv, audit.environment.inheritEnv, "fresh_copy", true);
  return vmExecutor(copyDir, audit.environment.registryEnv, audit.environment.inheritEnv, provesIn(loadRubric(audit.rubric), "disposable_vm"), { allowSudo: vm.kind === "cursor_cloud_agent" });
}

// Auto-detected disposable cloud/container/CI VMs (never user-declared ones) are trusted as a
// clean environment when Docker is unavailable and the rubric accepts disposable_vm proof.
export function isTrustedDisposableVm(vm: VmDetection | null, rubric: Rubric): boolean {
  return Boolean(vm && vm.kind !== "declared" && provesIn(rubric, "disposable_vm"));
}

function trustedVmExecutor(audit: Audit, copyDir: string, vm?: VmDetection | null): Executor {
  return vmExecutor(copyDir, audit.environment.registryEnv, audit.environment.inheritEnv, provesIn(loadRubric(audit.rubric), "disposable_vm"), { allowSudo: vm?.kind === "cursor_cloud_agent" });
}

const PENDING: Canary = { ok: true, checks: [] };

// Where this replay's results are proved, before its canary has run.
function recordProofEnv(audit: Audit, ex: Executor, vm: VmDetection | null): void {
  const rubric = loadRubric(audit.rubric);
  const env = audit.environment;
  if (ex.unavailable) {
    delete env.proofEnv;
    return;
  }
  const kind: ProofEnv["kind"] = ex.where === "container" ? "container" : ex.where === "disposable_vm" ? "disposable_vm" : "host";
  const id = kind === "container" ? `${env.containerRuntime ?? "container"}:${env.image ?? ex.image ?? "none"}` : kind === "disposable_vm" ? vm!.kind : "host";
  env.proofEnv = { kind, id, imageSource: ex.imageSource, ...(kind === "disposable_vm" ? { detectedBy: vm!.signals } : {}), network: null, canary: PENDING, proves: kind !== "host" && provesIn(rubric, kind) };
}

// Runs the canary in every executor before any repo command. One that fails is replaced by an
// executor that runs nothing, so every result it would have given is blocked with the reason.
// mountHint: what to say instead of "the work tree is empty" once a second folder was tried too.
export async function checkExecutors(audit: Audit, exs: Executors, profile: Profile, log: (s: string) => void, mountHint?: string): Promise<Executors> {
  const checks: Canary["checks"] = [];
  let failed: string | null = null;
  const groups: ExecutorGroup[] = [];
  for (const g of exs.groups) {
    const c = await runCanary(g.ex, g.ex.runUser ?? null);
    if (mountHint) for (const k of c.checks) if (k.id === "mount_visible" && !k.ok) k.detail = mountHint;
    checks.push(...c.checks.filter((k) => !checks.some((x) => x.id === k.id && x.ok === k.ok)));
    if (c.ok) {
      if (g.ex.where === "disposable_vm" && !g.ex.unavailable) {
        const meta = await (g.ex.checkMetadataEgress ? g.ex.checkMetadataEgress() : runMetadataEgressCheck(g.ex));
        if (!meta.ok && meta.reachableIps.length > 0) {
          const reason = meta.blocked_by ?? meta.detail;
          failed ??= reason;
          log(`The disposable VM failed its metadata egress check: ${meta.detail}.`);
          try {
            g.ex.close();
          } catch {
            // Keep replacing failed executors even if one fails to close.
          }
          groups.push({ ...g, ex: unavailableExecutor(g.ex.root, reason) });
          continue;
        }
      }
      groups.push(g);
      continue;
    }
    failed ??= canaryFailure(c);
    log(`The environment failed its self-check: ${canaryFailure(c)}.`);
    try {
      g.ex.close();
    } catch {
      // Keep replacing failed executors even if one fails to close.
    }
    groups.push({ ...g, ex: unavailableExecutor(g.ex.root, canaryFailure(c)) });
  }
  const pe = audit.environment.proofEnv;
  if (pe) {
    pe.canary = { ok: !failed, checks };
    if (failed) pe.proves = false;
  }
  if (failed) audit.environment.notRun = failed;
  return failed ? executorSet(groups, profile, exs.extraDirs) : exs;
}

// The network the test phase had, once it has run.
export function recordNetwork(audit: Audit, exs: Executors): void {
  const pe = audit.environment.proofEnv;
  if (!pe) return;
  const states = exs.groups.map((g) => g.ex.networkOff).filter((x): x is boolean => x !== null);
  if (!states.length) return;
  pe.network = states.every(Boolean) ? "cut" : "on";
  pe.canary.checks = pe.canary.checks.filter((c) => c.id !== "network_cut");
  if (pe.kind === "container") {
    pe.canary.checks.push({ id: "network_cut", ok: pe.network === "cut", detail: pe.network === "cut" ? "ok" : "the container's network wouldn't go down" });
    if (pe.network === "on") {
      pe.canary.ok = false;
      pe.proves = false;
    }
  }
}

// Clean containers, one per image in the plan, or host mode when the user allowed it, or nothing:
// never a silent fallback to the host. With nothing, every command is recorded as not run with the
// reason, so Level 1 is unproven on this machine and the report says why. `repoWide`: whether any
// repo-wide command runs, which the repo's image is started for even when no component runs in it.
// budgetTotalMinutes: the replay's whole budget, which bounds how long its containers live.
export function makeExecutors(audit: Audit, copyDir: string, runtimePref: string, log: (s: string) => void, imageOverride?: string, allowHost?: boolean, repoWide = true, vmDetected?: VmDetection | null, budgetTotalMinutes?: number, onlyComponents?: Set<string>): Executors {
  assertPlatformSupported();
  const vm = vmDetected === undefined ? detectDisposableVm(thisMachine(), audit.environment.disposable ?? null) : vmDetected;
  const lifetimeSec = containerLifetimeSec(budgetTotalMinutes ?? loadRubric(audit.rubric).budgets.totalMinutes);
  const exs = pickExecutors(audit, copyDir, runtimePref, log, imageOverride, allowHost, repoWide, vm, lifetimeSec, onlyComponents);
  recordProofEnv(audit, exs.repo, vm);
  return exs;
}

// Splits multi-component execution groups so each assessed Ruby component runs in its own isolated
// container and worktree copy (preventing /usr/local/bundle, /tmp, and worktree state from leaking
// across components), unless the repo explicitly declared a single shared container environment.
export function isolatedExecutionGroups(profile: Profile, plan: ImageGroup[], repoWide: boolean): (ImageGroup & { repoWide: boolean })[] {
  const sharedEnv = Boolean(profile.environmentJson?.install || profile.environmentJson?.build);
  const byId = new Map(profile.components.map((c) => [c.id, c]));
  const out: (ImageGroup & { repoWide: boolean })[] = [];
  plan.forEach((g, i) => {
    const isRepo = i === 0;
    if (g.components.length === 0 && !(isRepo && repoWide)) return;
    if (sharedEnv || g.components.length <= 1) {
      out.push({ image: g.image, components: [...g.components], repoWide: isRepo });
      return;
    }
    const rubyIds = g.components.filter((id) => byId.get(id)?.language === "ruby");
    if (rubyIds.length === 0) {
      out.push({ image: g.image, components: [...g.components], repoWide: isRepo });
      return;
    }
    const nonRubyIds = g.components.filter((id) => byId.get(id)?.language !== "ruby");
    if (nonRubyIds.length > 0) {
      out.push({ image: g.image, components: nonRubyIds, repoWide: isRepo });
      for (const id of rubyIds) out.push({ image: g.image, components: [id], repoWide: false });
    } else {
      rubyIds.forEach((id, idx) => out.push({ image: g.image, components: [id], repoWide: isRepo && idx === 0 }));
    }
  });
  return out;
}

// Identifies assessed components that use Testcontainers and should run natively against host
// Docker on a trusted disposable cloud VM / CI runner (D7: zero DinD, zero docker.sock mounts).
export function nativeTestcontainersComponents(
  copyDir: string,
  profile: Profile,
  assessed: Component[],
  vm: VmDetection | null,
  dockerAvailable: boolean,
): Set<string> {
  const out = new Set<string>();
  if (!dockerAvailable || !vm || vm.kind === "declared" || assessed.length === 0) return out;
  const treeFiles = listFiles(copyDir, { includeHidden: true });
  const scopePaths = profile.scope?.scopePaths ?? (profile.scope?.scopePath ? [profile.scope.scopePath] : null);
  const loadedPolicy = loadScopedPolicy(copyDir, scopePaths, profile);
  for (const comp of assessed) {
    const tcDetect = detectTestcontainers(copyDir, comp, treeFiles);
    if (!tcDetect.detected) continue;
    const policy = componentPolicy(loadedPolicy, comp.id);
    const emuPlan = discoverEmulationPlan(copyDir, policy);
    const hasComposeFallback =
      (emuPlan.source === "policy_services_file" || emuPlan.source === "compose_test_file" || emuPlan.source === "environment_json") &&
      emuPlan.services.length > 0 &&
      emuPlan.errors.length === 0;
    const tcPolicy = resolveTestcontainersPolicy({
      detected: tcDetect.detected,
      hasComposeFallback,
      vm,
      dockerAvailable,
    });
    if (tcPolicy.mode === "native_disposable_vm") out.add(comp.id);
  }
  return out;
}

function pickExecutors(audit: Audit, copyDir: string, runtimePref: string, log: (s: string) => void, imageOverride: string | undefined, allowHost: boolean | undefined, repoWide: boolean, vm: VmDetection | null, lifetimeSec: number, onlyComponents?: Set<string>): Executors {
  const profile = audit.profile!;
  const runtime = detectRuntime(runtimePref);
  const assessed = profile.components.filter((c) => c.assessed && (!onlyComponents || onlyComponents.has(c.id)));
  const allIds = assessed.map((c) => c.id);
  const trustedVm = isTrustedDisposableVm(vm, loadRubric(audit.rubric));
  const nativeVmCompIds = runtime && trustedVm ? nativeTestcontainersComponents(copyDir, profile, assessed, vm, true) : new Set<string>();

  if (nativeVmCompIds.size > 0 && allIds.every((id) => nativeVmCompIds.has(id))) {
    delete audit.environment.userEntryMissing;
    delete audit.environment.toolchains;
    delete audit.environment.limits;
    delete audit.environment.imageDigest;
    delete audit.environment.images;
    delete audit.environment.notRun;
    delete audit.environment.machineNote;
    audit.environment.containerRuntime = null;
    audit.environment.image = null;
    const ex = trustedVmExecutor(audit, copyDir, vm);
    log(`Testcontainers detected for ${[...nativeVmCompIds].join(", ")} on ${vm!.label} with Docker available: running natively on the VM against host Docker (no DinD or docker.sock mount).`);
    return executorSet([{ ex, components: [...nativeVmCompIds], repoWide: true }], profile);
  }

  let single = imageOverride;
  let imageSource: Executor["imageSource"] = imageOverride ? "override" : "audit";
  const declared = profile.environmentJson?.build;
  if (runtime && declared && !imageOverride) {
    const dockerfile = insideTree(copyDir, ".cursor", declared.dockerfile);
    const context = insideTree(copyDir, ".cursor", declared.context ?? ".");
    const tag = `readiness-env-${sha256(readText(dockerfile)).slice(0, 12)}`;
    log(`Building the repo's declared environment image from .cursor/${declared.dockerfile}.`);
    const built = buildImage(runtime, context, dockerfile, tag);
    if (!built.ok) {
      const found = declaredBuildFailure(built.output, declared.dockerfile);
      log(`The repo's declared environment image didn't build: ${found.summary}. Nothing else runs in it; the audit goes on to the seal.`);
      audit.environment.containerRuntime = runtime.bin;
      audit.environment.image = tag;
      audit.environment.notRun = found.reason;
      delete audit.environment.limits;
      delete audit.environment.imageDigest;
      delete audit.environment.images;
      const ids = profile.components.filter((c) => c.assessed).map((c) => c.id);
      return { ...executorSet([{ ex: unavailableExecutor(copyDir, found.reason), components: ids, repoWide: true }], profile), declaredFailure: found };
    }
    single = tag;
    imageSource = "repo";
  }
  delete audit.environment.userEntryMissing;
  delete audit.environment.toolchains;
  const plan = imagePlan(profile, copyDir, single);
  const wantedRaw = isolatedExecutionGroups(profile, plan, repoWide);
  const wantedFiltered = onlyComponents
    ? wantedRaw
        .map((g) => ({ ...g, components: g.components.filter((id) => onlyComponents.has(id)) }))
        .filter((g) => g.components.length > 0 || (g.repoWide && repoWide))
    : wantedRaw;
  const wanted = nativeVmCompIds.size > 0
    ? wantedFiltered
        .map((g) => ({ ...g, components: g.components.filter((id) => !nativeVmCompIds.has(id)) }))
        .filter((g) => g.components.length > 0 || (g.repoWide && repoWide))
    : wantedFiltered;
  let notStarted: string | null = null;
  if (runtime && wanted.length) {
    const limits = probeLimits(runtime);
    const started: (ExecutorGroup | { why: string; components: string[]; repoWide: boolean; dir: string })[] = [];
    const runs: ImageRun[] = [];
    const extraDirs: string[] = [];
    for (let gi = 0; gi < wanted.length; gi++) {
      const g = wanted[gi];
      const isRepo = g.repoWide;
      const groupDir = gi === 0 ? copyDir : join(dirname(copyDir), `work-${gi}`);
      if (gi > 0) {
        copyWorkTree(copyDir, groupDir);
        extraDirs.push(groupDir);
      }
      const forWhom = wanted.length > 1 ? ` ${isRepo && g.components.length === 0 ? "the repo" : g.components.join(", ")}` : "";
      const r = startContainer(audit, runtime, g.image, imageSource, groupDir, limits, assessed.filter((c) => g.components.includes(c.id)), forWhom, log, lifetimeSec);
      const digest = digestOf(g.image);
      const ids = [...(isRepo ? ["*"] : []), ...g.components];
      if ("error" in r) {
        const why = `the audit's ${runtime.bin} container (${g.image}) didn't start: ${r.error}`;
        started.push({ why, components: g.components, repoWide: isRepo, dir: groupDir });
        runs.push({ image: g.image, ...(digest ? { digest } : {}), components: ids, started: false, notRun: why });
      } else {
        started.push({ ex: r, components: g.components, repoWide: isRepo });
        runs.push({ image: g.image, ...(digest ? { digest } : {}), components: ids, started: true });
      }
    }
    const first = started.find((g): g is ExecutorGroup => "ex" in g);
    if (first) {
      // Some image started: one that didn't leaves its components unproven here, or runs them in
      // host mode when the user allowed it (or on a detected disposable cloud VM).
      const groups = started.map((g): ExecutorGroup => {
        if ("ex" in g) return g;
        if (trustedVm) return { ex: trustedVmExecutor(audit, g.dir, vm), components: g.components, repoWide: g.repoWide };
        if (hostAllowed(allowHost)) return { ex: hostModeExecutor(audit, g.dir, vm), components: g.components, repoWide: g.repoWide };
        return { ex: unavailableExecutor(g.dir, `${g.why}, and ${HOST_NOT_ALLOWED}`), components: g.components, repoWide: g.repoWide };
      });
      if (nativeVmCompIds.size > 0) {
        const tcDir = join(dirname(copyDir), "work-tc");
        copyWorkTree(copyDir, tcDir);
        extraDirs.push(tcDir);
        groups.push({ ex: trustedVmExecutor(audit, tcDir, vm), components: [...nativeVmCompIds], repoWide: !groups.some((g) => g.repoWide) });
        log(`Testcontainers detected for ${[...nativeVmCompIds].join(", ")} on ${vm!.label} with Docker available: routing those components to the native VM executor against host Docker (no DinD or docker.sock mount).`);
      }
      audit.environment.containerRuntime = runtime.bin;
      audit.environment.image = wanted[0].image;
      audit.environment.limits = limits;
      const digest = digestOf(wanted[0].image);
      if (digest) audit.environment.imageDigest = digest;
      else delete audit.environment.imageDigest;
      if (runs.length > 1) audit.environment.images = runs;
      else delete audit.environment.images;
      delete audit.environment.notRun;
      return executorSet(groups, profile, extraDirs);
    }
    for (const d of extraDirs) tryRemoveTree(d);
    notStarted = (started[0] as { why: string }).why;
  }
  delete audit.environment.limits;
  delete audit.environment.imageDigest;
  delete audit.environment.images;
  const image = wanted[0]?.image ?? plan[0].image;
  const unseen = !runtime && !vm && hostAllowed(allowHost) ? unclearMachineNote(thisMachine(), audit.environment.disposable ?? null) : null;
  if (unseen) {
    log(unseen);
    audit.environment.machineNote = unseen;
  } else delete audit.environment.machineNote;
  if (trustedVm) {
    audit.environment.containerRuntime = null;
    audit.environment.image = null;
    delete audit.environment.notRun;
    const ex = trustedVmExecutor(audit, copyDir, vm);
    log(`${notStarted ? "No container" : "No container runtime"}: detected ${vm!.label} (${vm!.signals.join(" and ")}), so the repo's commands run in a fresh copy on it as a clean environment.`);
    return executorSet([{ ex, components: allIds, repoWide: true }], profile);
  }
  if (hostAllowed(allowHost)) {
    audit.environment.containerRuntime = null;
    audit.environment.image = null;
    delete audit.environment.notRun;
    const ex = hostModeExecutor(audit, copyDir, vm);
    if (!vm) log(`${notStarted ? "No container" : "No container runtime"}: host mode is allowed, so the repo's commands run in a fresh copy on this machine. They can read this user's local files, and Level 1 can't be proved here.`);
    else log(`${notStarted ? "No container" : "No container runtime"}: host mode is allowed on ${vm.label} (detected by ${vm.signals.join(" and ")}), so the repo's commands run in a fresh copy on it${ex.strength === "clean_replay" ? ", which proves Level 1 under this rubric" : "; this audit's rubric proves Level 1 only in a container"}.`);
    return executorSet([{ ex, components: allIds, repoWide: true }], profile);
  }
  // A runtime that couldn't start the container stays recorded, so the report names the container
  // and its error rather than a missing runtime.
  audit.environment.containerRuntime = notStarted && runtime ? runtime.bin : null;
  audit.environment.image = notStarted ? image : null;
  const reason = `${notStarted ?? noRuntimeReason(runtimePref)}, and ${HOST_NOT_ALLOWED}`;
  audit.environment.notRun = reason;
  log(`${notStarted ? "No container" : "No container runtime"}: nothing runs outside a container without the user's yes, so Level 1 is unproven on this machine (${reason}).`);
  return executorSet([{ ex: unavailableExecutor(copyDir, reason), components: allIds, repoWide: true }], profile);
}

// Runs each executor's share of the contract: the repo-wide commands where they run, and each
// component's commands in its own image. Every result says which executor ran it.
export async function runContracts(exs: Executors, contract: ContractCommand[], opts: Parameters<typeof runContract>[2]): Promise<PhaseResult[]> {
  const out: PhaseResult[] = [];
  for (const g of exs.groups) {
    const components = new Set(g.components.filter((c) => opts.components.has(c)));
    const mine = contract.filter((c) => (c.component === "*" ? g.repoWide : components.has(c.component)));
    if (mine.length === 0) continue;
    const results = await runContract(g.ex, mine, { ...opts, components });
    out.push(...results.map((r) => ({ ...r, executor: g.ex })));
  }
  return out;
}

// When targeting a single component in a multi-component repo (`replay --component <id>`), bind
// any inherited repo-wide (`*`) build/lint/typecheck/test command to a component-scoped contract
// entry so its result never contaminates un-replayed sibling components with Level 0 (or a pass).
function bindScopedRepoCommands(audit: Audit, activeContract: ContractCommand[], targetComponent: string): ContractCommand[] {
  const SCOPABLE: ReadonlySet<CommandKind> = new Set(["build", "lint", "typecheck", "test"]);
  return activeContract.map((cmd) => {
    if (cmd.component !== "*" || !SCOPABLE.has(cmd.kind)) return cmd;
    const scopedId = `${cmd.id}--${targetComponent}`;
    let existing = audit.contract.find((c) => c.id === scopedId);
    if (!existing) {
      existing = { ...cmd, id: scopedId, component: targetComponent };
      audit.contract.push(existing);
    }
    return existing;
  });
}

export async function replay(audit: Audit, repo: string, tree: string, rubric: Rubric, opts: ReplayOptions): Promise<void> {
  if (audit.tier === "read-only") fail("The read-only tier doesn't run repo code. Re-init with --tier local-exec.");
  if (!audit.profile) fail("Run `readiness scan` before `readiness replay`.");
  if (!audit.profile.components.some((c) => c.assessed)) {
    for (const item of audit.instructions) {
      if (item.result === "not_run" && (item.category === "replay" || item.reason === "waiting for replay")) {
        item.category = "skipped";
        item.rule = "no-assessed-component";
        item.reason = "not replayed: no component in this repo could be assessed";
      }
    }
    for (const asset of audit.assets ?? []) {
      const updated = statusFor(asset, audit.instructions);
      asset.status = updated.status;
      asset.ok = updated.ok;
    }
    opts.log("Nothing to replay: no component could be assessed. The report says why and gives no level.");
    return;
  }
  const profile = audit.profile;
  const allAssessed = profile.components.filter((c) => c.assessed);
  const requested = new Set(allAssessed.filter((c) => !opts.component || c.id === opts.component).map((c) => c.id));
  if (opts.component && requested.size === 0) fail(`No assessed component named ${opts.component}`);

  const components = new Set(requested);
  if (opts.resume) {
    const done = completedReplayComponents(audit, opts.resumeState ?? null, { mutants: opts.mutants, heldOut: Boolean(opts.heldOut) });
    const skipped = [...components].filter((id) => done.has(id));
    if (skipped.length > 0) {
      opts.log(`Resuming replay: skipping already-completed ${skipped.length === 1 ? "component" : "components"} (${skipped.join(", ")}).`);
      for (const id of skipped) components.delete(id);
    }
    if (components.size === 0) {
      if (!opts.instructions || opts.resumeState?.instructionsDone) {
        opts.log("All target components are already completed in this draft; nothing left to replay.");
        return;
      }
      opts.log("All target components are already completed; resuming remaining instruction replay.");
    }
  }

  const isSubset = (Boolean(opts.component) && allAssessed.length > 1) || (Boolean(opts.resume) && components.size < allAssessed.length);
  const rawContract = isSubset ? componentsContract(audit.contract, components) : audit.contract;
  const activeContract = opts.component && allAssessed.length > 1 ? bindScopedRepoCommands(audit, rawContract, opts.component) : rawContract;
  const repoWideNeeded = isSubset
    ? needsRepoWideExecutorFor(activeContract, components) || (components.size === 0 && Boolean(opts.instructions))
    : needsRepoWideExecutor(audit.contract, opts.component);
  for (const gone of reapOrphans(opts.runtime)) opts.log(`Removed ${gone}, left by an audit that was stopped before it could clean up.`);
  refreshTree(repo, audit.repo.commit, tree);
  // Everything from the copy on is undone in the finally, and on a signal or crash by teardown.ts.
  if (opts.image) audit.environment.imageOverride = opts.image;
  const before = new Map<string, string>();
  for (const f of lockfilesToCompare(profile, tree, activeContract)) before.set(f, sha256(readText(join(tree, f))));
  const bytes = treeBytes(repo, audit.repo.commit);
  const objBytes = gitObjectsBytes(tree);
  let sameMount = false;
  try {
    sameMount = statSync(tree).dev === statSync(tmpdir()).dev;
  } catch {
    sameMount = false;
  }
  const replayNeed = bytes === null ? null : sameMount ? 2 * bytes : bytes + Math.max(bytes, objBytes ?? 0);
  assertFreeSpace(tmpdir(), replayNeed, "the replay's copy of the tree and the dependencies it installs there");
  const { exs, scratch, copyDir } = await openWithMountRetry(audit, tree, opts.log, (dir, hint) =>
    checkExecutors(audit, makeExecutors(audit, dir, opts.runtime, opts.log, opts.image ?? audit.environment.imageOverride, opts.allowHost, repoWideNeeded, opts.vm, opts.budgetTotalMinutes, isSubset && components.size > 0 ? components : undefined), profile, opts.log, hint),
  );
  const clusters: { compId: string; cluster: SidecarCluster }[] = [];
  try {
    recordHostConsent(audit, repo);
    await replayIn(audit, repo, tree, rubric, opts, exs, copyDir, before, components, activeContract, isSubset, clusters);
    // Recorded after the install rows the replay wrote as blocked, so it is the install's result.
    // When replaying a strict subset (`--component` or `--resume`), scope declared build failures
    // to the targeted components so un-replayed siblings never receive a false Level 0.
    const found = exs.declaredFailure;
    if (found) {
      const targets = isSubset && components.size > 0 ? [...components] : ["*"];
      const installContractId = audit.contract.find((c) => c.kind === "install" && c.component === "*")?.id;
      for (const comp of targets) {
        addEvidence(audit, {
          checkId: "bootstrap.cold_replay",
          condition: "clean.install",
          component: comp,
          kind: "install",
          contractId: installContractId,
          strength: "clean_replay",
          where: "container",
          result: found.result,
          summary: found.summary,
          ...(found.blocked
            ? { blocked: found.blocked }
            : { attribution: { verdict: "repo" as const, basis: "static" as const, detail: found.summary, grounds: [{ kind: "static_fact" as const, at: ".cursor/Dockerfile", rule: found.reason }] } }),
        });
      }
    }
  } finally {
    // Detach test containers from --internal sidecar networks and close test containers BEFORE
    // stopping sidecar clusters so `docker network rm` never fails with active endpoints.
    for (const { compId, cluster } of clusters) {
      try {
        exs.forComponent(compId).detachInternalNetwork?.(cluster.network);
      } catch {
        // Best-effort detach before closing containers.
      }
    }
    try {
      exs.close();
    } catch {
      // Teardown errors must not abort sealing or skip scratch disposal.
    }
    for (const { compId, cluster } of clusters) {
      try {
        const orphanReport = cluster.stopAndVerifyZeroOrphans();
        if (!orphanReport.clean) {
          opts.log(`  sidecars for ${compId}: teardown left orphans (${orphanReport.orphans.join(", ")})`);
        }
      } catch {
        // Best-effort sidecar cleanup must not mask replay errors or skip scratch disposal.
      }
    }
    scratch.dispose();
  }
}

// Where the work tree goes when the runtime can't see the temp folder: Colima's default mounts, snap
// Docker and a remote DOCKER_HOST share the home folder, or nothing, but not /tmp.
export function cacheBase(): string {
  return join(homedir(), ".cache", "agent-readiness");
}

export function mountUnseen(audit: Audit): boolean {
  const pe = audit.environment.proofEnv;
  return pe?.kind === "container" && pe.canary.checks.some((c) => c.id === "mount_visible" && !c.ok);
}

export function mountHint(folders: string[]): string {
  return `the container runtime couldn't see the work tree under ${folders.join(" or ")}, as it mounts only folders it shares with this machine; set TMPDIR to a folder it shares and run the audit again`;
}

// Opens the executors on a copy of the tree, and when the container's self-check finds the copy
// empty, once more on a copy under cacheBase(). The scratch folder in use is returned for disposal.
export async function openWithMountRetry(
  audit: Audit,
  tree: string,
  log: (s: string) => void,
  open: (copyDir: string, hint?: string) => Promise<Executors>,
  bases: string[] = [tmpdir(), cacheBase()],
): Promise<{ exs: Executors; scratch: TempDir; copyDir: string }> {
  const replayPrefix = cleanTempPrefix("replay", audit.id);
  let scratch = tempDir(replayPrefix, bases[0]);
  try {
    let copyDir = join(scratch.path, "work");
    copyWorkTree(tree, copyDir);
    let exs = await open(copyDir);
    if (!mountUnseen(audit) || bases.length < 2) return { exs, scratch, copyDir };
    log(`The container couldn't see the audit's copy of the repo under ${bases[0]}; trying again under ${bases[1]}.`);
    try {
      exs.close();
    } catch {
      // Proceed to dispose scratch and retry under the next base.
    }
    scratch.dispose();
    mkdirSync(bases[1], { recursive: true });
    scratch = tempDir(replayPrefix, bases[1]);
    copyDir = join(scratch.path, "work");
    copyWorkTree(tree, copyDir);
    delete audit.environment.notRun;
    exs = await open(copyDir, mountHint(bases));
    return { exs, scratch, copyDir };
  } catch (e) {
    scratch.dispose();
    throw e;
  }
}

// Containers, internal networks and temp folders of audits on this machine whose process is gone,
// whatever their age. With container runtimes turned off, the runtime isn't asked.
export function reapOrphans(runtimePref = "auto"): string[] {
  return [...(runtimePref === "none" ? [] : [...removeOrphanedContainers(), ...removeOrphanedNetworks()]), ...removeOrphanedTempDirs(), ...removeOrphanedTempDirs(cacheBase())];
}

// Keep doctor rows first so groundContext sees them; emit blocked/not-run declared primary
// installs before their fallback installs so a passing fallback cleanly supersedes a blocked
// declared install in chronological order, while keeping real failing primary installs last so
// a genuine primary install failure is never masked (preserving K2).
export function orderPhaseResults(results: PhaseResult[]): PhaseResult[] {
  const priority = (r: PhaseResult) => {
    if (r.cmd.kind === "doctor") return 0;
    if (r.cmd.kind !== "install") return 5;
    if (r.cmd.fallbackFor) return 2;
    if (r.status === "pass" && !r.blocked) return 3;
    if (r.blocked || r.status === "not_run") return 1;
    return 4;
  };
  return results
    .map((r, i) => ({ r, i }))
    .sort((a, b) => priority(a.r) - priority(b.r) || a.i - b.i)
    .map((x) => x.r);
}

// Probes each passing container-mode Ruby component's live Bundler runtime so auditRubyIntegrity
// verifies exact post-install Ruby/Bundler versions, platform, and shared-gem isolation.
async function probeRubyContainers(
  audit: Audit,
  profile: Profile,
  results: PhaseResult[],
  exs: Pick<Executors, "forComponent">,
  components: Set<string>,
): Promise<Map<string, RubyRuntimeProbe | null>> {
  const probes = new Map<string, RubyRuntimeProbe | null>();
  const rubyComps = profile.components.filter((c) => c.assessed && isRealRubyComponent(c) && components.has(c.id));
  for (const comp of rubyComps) {
    const mine = new Set(commandsFor(audit.contract, comp.id, "test").map((c) => c.id));
    if (mine.size === 0) continue;
    const testRuns = [...new Map(results.filter((r) => mine.has(r.cmd.id)).map((r) => [r.cmd.id, r])).values()];
    if (testRuns.length < mine.size) continue;
    if (testRuns.some((r) => r.status !== "pass" || r.blocked || r.attribution)) continue;
    const cex = exs.forComponent(comp.id);
    if (cex.where !== "container" || cex.unavailable) continue;
    const primary = testRuns[0];
    const gemfile = bundleGemfileOfCommand(primary.cmd.command, primary.cmd.env);
    const gemfileVar = "BUNDLE_GEMFILE";
    const env = gemfile ? { ...primary.cmd.env, [gemfileVar]: gemfile } : primary.cmd.env;
    try {
      const out = await cex.exec(RUBY_PROBE_COMMAND, comp.path, 30, env ? { env } : undefined);
      probes.set(comp.id, out.exitCode === 0 && !out.timedOut ? parseRubyProbe(out.output) : null);
    } catch {
      probes.set(comp.id, null);
    }
  }
  return probes;
}

// Structural equivalence and integrity checks applied to passing Ruby test runs before scoring or
// planting faults: container-to-CI equivalence (Ruby pin, frozen lockfile, PLATFORMS, BUNDLED WITH,
// shared-gem isolation, CI services/setup/env fidelity), completeness of runnable CI test discovery,
// and plausible test-count coverage of the component's hermetic Ruby test files.
export function auditRubyIntegrity(
  audit: Audit,
  profile: Profile,
  tree: string,
  results: PhaseResult[],
  exs: Pick<Executors, "forComponent">,
  components: Set<string>,
  probes?: Map<string, RubyRuntimeProbe | null>,
): void {
  const rubyComps = profile.components.filter((c) => c.assessed && isRealRubyComponent(c) && components.has(c.id));
  if (rubyComps.length === 0) return;
  const ci = ciCommands(tree, profile.ciFiles ?? []);
  const allPaths = profile.components.map((c) => c.path);
  for (const comp of rubyComps) {
    const cex = exs.forComponent(comp.id);
    const mine = new Set(commandsFor(audit.contract, comp.id, "test").map((c) => c.id));
    const testRuns = [...new Map(results.filter((r) => mine.has(r.cmd.id)).map((r) => [r.cmd.id, r])).values()];
    if (mine.size === 0) continue;
    if (testRuns.length < mine.size) continue;
    if (testRuns.some((r) => r.status !== "pass" || r.blocked || r.attribution)) continue;
    const doctor = results.find((r) => r.cmd.kind === "doctor" && (r.executor === cex || r.cmd.component === comp.id || r.cmd.component === "*") && r.outcome?.output);
    const actualRuby = parseRubyVersion(doctor?.outcome?.output) ? doctor!.outcome!.output : cex.image;
    if (cex.where === "container") {
      const installIds = new Set(commandsFor(audit.contract, comp.id, "install").map((c) => c.id));
      const installRuns = results.filter((r) => installIds.has(r.cmd.id));
      const installRes = installRuns.find((r) => r.cmd.component === comp.id) ?? installRuns[0];
      const probe = probes?.get(comp.id);
      const eqGap = rubyContainerEquivalenceGap({
        tree,
        dir: comp.path,
        ciFiles: profile.ciFiles,
        actualRuby,
        doctorOutput: doctor?.outcome?.output,
        probe: probe ?? undefined,
        inheritEnv: audit.environment.inheritEnv,
        installRun: installRes
          ? {
              command: installRes.cmd.command,
              env: installRes.cmd.env,
              passed: installRes.status === "pass" && !installRes.blocked && installRes.attribution?.verdict !== "undetermined",
            }
          : null,
        testRuns: testRuns.map((r) => ({
          command: r.cmd.command,
          source: r.cmd.source,
          tier: r.cmd.tier,
          env: r.cmd.env,
        })),
      });
      if (eqGap) {
        testRuns[0].attribution = { verdict: "undetermined", basis: "static", detail: eqGap };
        continue;
      }
      if (probes?.has(comp.id) && probe === null) {
        testRuns[0].attribution = {
          verdict: "undetermined",
          basis: "static",
          detail: "container Bundler runtime probe failed, so Ruby/Bundler equivalence to CI could not be verified",
        };
        continue;
      }
    } else {
      const drift = rubyVersionDrift(tree, comp.path, actualRuby, profile.ciFiles, { strictPatch: false });
      if (drift) {
        testRuns[0].attribution = { verdict: "undetermined", basis: "static", detail: drift };
        continue;
      }
    }
    const gap = ciRubyDiscoveryGap(
      tree,
      comp.path,
      testRuns.map((r) => r.cmd.command),
      ci,
    );
    if (gap) {
      testRuns[0].attribution = { verdict: "undetermined", basis: "static", detail: gap };
      continue;
    }
    const counts = testRuns.map((r) => (r.outcome ? countTests(profile, comp.id, r.outcome.output) : null));
    const unreadIdx = counts.findIndex((c) => c === null);
    if (unreadIdx !== -1) {
      testRuns[unreadIdx].attribution = {
        verdict: "undetermined",
        basis: "static",
        detail: "the test command's executed test count couldn't be read, so a non-zero passing suite isn't proven",
      };
      continue;
    }
    const covGap = rubyTestCoverageGap(
      tree,
      comp.path,
      testRuns.map((r, i) => ({ command: r.cmd.command, count: counts[i]!.total })),
      allPaths.filter((p) => p !== comp.path),
    );
    if (covGap) {
      testRuns[0].attribution = { verdict: "undetermined", basis: "static", detail: covGap };
    }
  }
}

const LOOPBACK_PROBES: Record<SidecarServiceKey, string> = {
  postgres: "command -v pg_isready >/dev/null 2>&1 && (command -v postgres >/dev/null 2>&1 || command -v pg_ctl >/dev/null 2>&1 || [ -x /etc/init.d/postgresql ])",
  redis: "command -v redis-server >/dev/null 2>&1 && command -v redis-cli >/dev/null 2>&1",
  mysql: "command -v mysqld >/dev/null 2>&1 || command -v mariadbd >/dev/null 2>&1",
  mongodb: "command -v mongod >/dev/null 2>&1",
  kafka: "command -v rpk >/dev/null 2>&1",
  minio: "command -v minio >/dev/null 2>&1",
  mailpit: "command -v mailpit >/dev/null 2>&1",
  wiremock: "command -v wiremock >/dev/null 2>&1",
  prism: "command -v prism >/dev/null 2>&1",
};

export interface PreparedServiceComponent {
  comp: Component;
  classification: ArchetypeClassification;
  policy: ResolvedComponentPolicy;
  plan: EmulationPlan;
  tcPolicy: TestcontainersPolicy;
  cluster: SidecarCluster | null;
  loopbackServices: SidecarServiceKey[];
  containerOnlyBlocked: boolean;
  sidecarError: string | null;
}

function toServiceCheckRecord(r: ServiceCheckReport): AuditServiceCheckRecord {
  return {
    checkId: r.checkId,
    component: r.component,
    outcome: r.outcome,
    summary: r.summary,
    ...(r.exempt ? { exempt: r.exempt } : {}),
    ...(r.blockedReason ? { blockedReason: r.blockedReason } : {}),
    ...(r.settleBy ? { settleBy: r.settleBy } : {}),
    ...(r.details ? { details: r.details } : {}),
  };
}

function classificationFor(
  audit: Audit,
  tree: string,
  comp: Component,
  treeFiles: string[],
  loadedPolicy: ReturnType<typeof loadPolicy>,
  allDirs: string[],
): ArchetypeClassification {
  const rec = audit.archetypes?.[comp.id];
  if (rec) {
    return {
      component: rec.component,
      path: rec.path,
      archetype: rec.archetype,
      source: rec.source ?? "structural",
      exempt: rec.exempt,
      requiresServiceGates: rec.requiresServiceGates,
      signals: rec.signals ?? [],
      backingStores: rec.backingStores ?? [],
      externalApis: rec.externalApis ?? [],
      settleBy: rec.settleBy ?? null,
    };
  }
  return classifyComponentArchetype(tree, comp, treeFiles, audit.contract, loadedPolicy, allDirs);
}

async function prepareServiceEmulation(
  audit: Audit,
  tree: string,
  profile: Profile,
  rubric: Rubric,
  opts: ReplayOptions,
  exs: Executors,
  components: Set<string>,
  treeFiles: string[],
): Promise<Map<string, PreparedServiceComponent>> {
  const prepared = new Map<string, PreparedServiceComponent>();
  if (!rubric.serviceGates || components.size === 0) return prepared;

  const scopePaths = profile.scope?.scopePaths ?? (profile.scope?.scopePath ? [profile.scope.scopePath] : null);
  const loadedPolicy = loadScopedPolicy(tree, scopePaths, profile);
  const allDirs = profile.components.map((c) => c.path);
  const vm = opts.vm === undefined ? detectDisposableVm(thisMachine(), audit.environment.disposable ?? null) : opts.vm;
  let cachedRuntime: ReturnType<typeof detectRuntime> | undefined;
  const getRuntime = () => {
    if (cachedRuntime === undefined) cachedRuntime = opts.runtime === "none" ? null : detectRuntime(opts.runtime);
    return cachedRuntime;
  };

  for (const compId of components) {
    const comp = profile.components.find((c) => c.id === compId);
    if (!comp) continue;
    const classification = classificationFor(audit, tree, comp, treeFiles, loadedPolicy, allDirs);
    if (classification.requiresServiceGates !== true) continue;

    const policy = componentPolicy(loadedPolicy, compId);
    const plan = discoverEmulationPlan(tree, policy);
    const tcDetect = detectTestcontainers(tree, comp, treeFiles);
    const cex = exs.forComponent(compId);
    const runtime = getRuntime();
    const dockerAvailable = Boolean(runtime);
    const hasExplicitEmulation =
      (plan.source === "policy_services_file" || plan.source === "compose_test_file" || plan.source === "environment_json") &&
      plan.services.length > 0 &&
      plan.errors.length === 0;
    const tcPolicy = resolveTestcontainersPolicy({
      detected: tcDetect.detected,
      hasComposeFallback: hasExplicitEmulation,
      vm,
      dockerAvailable,
    });

    let cluster: SidecarCluster | null = null;
    let loopbackServices: SidecarServiceKey[] = [];
    let containerOnlyBlocked = false;
    let sidecarError: string | null = null;

    if (hasExplicitEmulation && !cex.unavailable && tcPolicy.mode !== "native_disposable_vm") {
      if (cex.where === "container" && runtime) {
        const candidate = new SidecarCluster(runtime, `${audit.id}-${compId}`, plan.services);
        const prepull = candidate.prepullOnlineSafe();
        if (!prepull.ok) {
          sidecarError = prepull.error ?? "failed to pre-pull sidecar images";
          opts.log(`  sidecars for ${compId}: pre-pull failed (${sidecarError})`);
        } else {
          const started = candidate.start();
          if (!started.ok) {
            sidecarError = started.error ?? "failed to start sidecar containers";
            opts.log(`  sidecars for ${compId}: start failed (${sidecarError})`);
          } else if (!(cex.attachInternalNetwork?.(candidate.network) ?? false)) {
            candidate.stopAndVerifyZeroOrphans();
            sidecarError = `failed to attach container to --internal sidecar network ${candidate.network}`;
            opts.log(`  sidecars for ${compId}: ${sidecarError}`);
          } else {
            candidate.registerAttached(() => {
              cex.detachInternalNetwork?.(candidate.network);
            });
            cluster = candidate;
            opts.log(`  sidecars for ${compId}: started ${plan.services.map((s) => s.name).join(", ")} on --internal network ${candidate.network}`);
          }
        }
      } else if (cex.where === "disposable_vm") {
        const keys = plan.services.map((s) => s.serviceKey);
        const allKnown = keys.every((k): k is SidecarServiceKey => Boolean(k && serviceDefinition(k)));
        let allNativeAvailable = allKnown;
        if (allKnown) {
          for (const k of keys) {
            const probe = await cex.exec(LOOPBACK_PROBES[k], ".", 10);
            if (probe.exitCode !== 0 || probe.timedOut) {
              allNativeAvailable = false;
              break;
            }
          }
        }
        if (allNativeAvailable) {
          loopbackServices = keys as SidecarServiceKey[];
        } else {
          containerOnlyBlocked = true;
        }
      } else {
        containerOnlyBlocked = true;
      }
    }

    prepared.set(compId, {
      comp,
      classification,
      policy,
      plan,
      tcPolicy,
      cluster,
      loopbackServices,
      containerOnlyBlocked,
      sidecarError,
    });
  }
  return prepared;
}

export async function runServiceChecks(
  audit: Audit,
  repo: string,
  tree: string,
  profile: Profile,
  rubric: Rubric,
  exs: Executors,
  results: PhaseResult[],
  prepared: Map<string, PreparedServiceComponent>,
  budget: Budget,
  treeFiles: string[],
  log: (line: string) => void,
): Promise<void> {
  if (prepared.size === 0) return;

  const assessedComponents = profile.components.filter((c) => c.assessed);
  const migrationCommandByComp = new Map(assessedComponents.map((c) => [c.id, detectMigrationCommand(tree, c.path, c.scripts, c.packageManager ?? profile.packageManager)]));

  for (const [compId, prep] of prepared) {
    const { comp, classification, policy, plan, tcPolicy, cluster, loopbackServices, containerOnlyBlocked, sidecarError } = prep;
    const cex = exs.forComponent(compId);
    const runExec = cex.execFresh ?? cex.exec;
    const networkOff = Boolean(cex.networkOff);
    const mine = new Set(commandsFor(audit.contract, compId, "test").map((c) => c.id));
    const offlineById = [...new Map(results.filter((r) => mine.has(r.cmd.id) && !r.networkOn).map((r) => [r.cmd.id, r])).values()];
    const allTestRuns = [...new Map(results.filter((r) => mine.has(r.cmd.id)).map((r) => [r.cmd.id, r])).values()];
    const testRuns = offlineById.length > 0 ? offlineById : allTestRuns;
    const testRes = testRuns.find((r) => r.cmd.component === compId) ?? testRuns[0];
    const offlineTestPassed = Boolean(testRes && testRuns.length >= mine.size && testRuns.every((r) => r.status === "pass" && !r.blocked && !r.networkOn));
    const offlineTestOutput = testRuns.map((r) => r.outcome?.output ?? "").join("\n");
    const langTest = languageOf(comp.language)?.mutation?.isTest;
    const compTestFiles = treeFiles.filter((f) => (comp.path === "." || f.startsWith(`${comp.path}/`)) && (/(?:\.test\.|\.spec\.|_test\.|test_)|(?:^|\/)tests\/[^/]+\.rs$/.test(f) || Boolean(langTest?.(f))));

    const records: ServiceCheckReport[] = [];
    const persist = () => {
      audit.serviceChecks ??= {};
      const merged = new Map<AuditServiceCheckRecord["checkId"], AuditServiceCheckRecord>();
      for (const existing of audit.serviceChecks[compId] ?? []) merged.set(existing.checkId, existing);
      for (const r of records) merged.set(r.checkId, toServiceCheckRecord(r));
      audit.serviceChecks[compId] = [...merged.values()];
      for (const r of records) {
        const isRuntime =
          (r.checkId === "service.emulated_deps" && !r.details?.staticNoDeps) ||
          (r.checkId === "service.offline_stubs" && !r.details?.staticNoDeps) ||
          r.checkId === "service.boot_smoke" ||
          (r.checkId === "service.migrations_and_contracts" && Boolean(r.details?.ranMigration));
        const exemptReason =
          r.outcome === "exempt"
            ? (r.exempt ?? (r.details?.archetype === "cli" ? "cli_component" : r.details?.archetype === "library" ? "library_component" : r.checkId === "api.external_fidelity" ? "no_external_apis" : r.checkId === "api.breaking_diff" ? "no_api_specs" : "not_applicable"))
            : undefined;
        addEvidence(audit, {
          checkId: r.checkId,
          condition: r.checkId,
          component: compId,
          strength: isRuntime ? cex.strength : "static",
          where: isRuntime ? cex.where : "static",
          result: r.outcome === "pass" ? "pass" : r.outcome === "not_met" ? "fail" : "not_run",
          ...(exemptReason ? { exempt: exemptReason } : {}),
          summary: r.summary,
          ...(r.blockedReason ? { blocked: r.blockedReason } : {}),
          ...(isRuntime && cex.image ? { image: cex.image } : {}),
        });
        log(`  ${r.checkId.padEnd(32)} ${compId.padEnd(12)} ${r.outcome} (${r.summary})`);
      }
    };

    const notRunSummary = (why: string) => (/^not run\b/i.test(why) ? why : `not run: ${why}`);
    // The install was blocked or failed, or clean tests were already blocked on this machine, so
    // nothing these checks run on is in place. A more specific limit (no nested container runtime,
    // a sidecar that didn't start) still names itself; otherwise a check that would have needed the
    // install or clean test run is short-circuited instead of wasting budget or emitting `not_met`
    // with zero evidence.
    const installGate = testRuns.length > 0 && testRuns.every((r) => r.status === "not_run" && r.blocked && r.note === INSTALL_BLOCKED) ? testRuns[0].blocked! : null;
    const installFailedGate = !installGate && testRuns.length > 0 && testRuns.every((r) => r.status === "not_run" && /install/i.test(r.note ?? "")) ? (testRuns[0].note ?? "install failed") : null;
    const testBlockedGate = !installGate && !installFailedGate && testRuns.length > 0 && testRuns.every((r) => Boolean(r.blocked)) ? testRuns[0].blocked! : null;
    const gateByInstall = () => {
      if (!installGate && !installFailedGate) return;
      for (const r of records) {
        if (!SERVICE_CHECK_IDS.has(r.checkId) || (r.outcome !== "not_met" && r.outcome !== "undetermined")) continue;
        if (installGate) Object.assign(r, { outcome: "blocked", blockedReason: "install_blocked", summary: notRunSummary(installGate) });
        else Object.assign(r, { outcome: "undetermined", summary: notRunSummary(installFailedGate!) });
      }
    };

    // 1. service.emulated_deps
    if (cex.unavailable) {
      records.push({
        checkId: "service.emulated_deps",
        component: compId,
        outcome: "blocked",
        blockedReason: cex.unavailable,
        summary: `emulated-dependency check not run: ${cex.unavailable}`,
        details: {},
      });
    } else if (plan.errors.length > 0) {
      records.push({
        checkId: "service.emulated_deps",
        component: compId,
        outcome: "not_met",
        summary: `invalid emulation config (${plan.sourceFile ?? "compose.test.yml"}): ${plan.errors.join("; ")}`,
        details: { errors: plan.errors, source: plan.source },
      });
    } else if (tcPolicy.mode === "blocked") {
      records.push(
        await checkEmulatedDeps({
          classification,
          policy,
          tree,
          testFiles: compTestFiles,
          networkOff,
          hasEmulatedDeps: false,
          testcontainersPolicy: tcPolicy,
          runOnce: async () => ({ exitCode: null, timedOut: false, durationMs: 0, output: "" }),
          resetDeps: () => ({ ok: true }),
        }),
      );
    } else if (installGate || testBlockedGate) {
      records.push({
        checkId: "service.emulated_deps",
        component: compId,
        outcome: "blocked",
        blockedReason: installGate ? "install_blocked" : "test_blocked",
        summary: `emulated-dependency check not run: ${installGate ?? testBlockedGate}`,
        details: {},
      });
    } else if (installFailedGate) {
      records.push({
        checkId: "service.emulated_deps",
        component: compId,
        outcome: "undetermined",
        summary: `emulated-dependency check not run: ${installFailedGate}`,
        details: {},
      });
    } else if (containerOnlyBlocked) {
      records.push({
        checkId: "service.emulated_deps",
        component: compId,
        outcome: "blocked",
        blockedReason: NESTED_RUNTIME_UNAVAILABLE,
        summary: `emulated sidecars (${plan.services.map((s) => s.image).join(", ")}) require Docker or native loopback binaries unavailable on this machine`,
        details: { images: plan.services.map((s) => s.image), source: plan.source },
      });
    } else if (sidecarError) {
      records.push({
        checkId: "service.emulated_deps",
        component: compId,
        outcome: "blocked",
        blockedReason: "sidecar_unavailable",
        summary: sidecarError,
        details: { source: plan.source },
      });
    } else if (!testRes) {
      if (classification.backingStores.length === 0 && !cluster && loopbackServices.length === 0) {
        records.push({
          checkId: "service.emulated_deps",
          component: compId,
          outcome: "pass",
          summary: `${compId} declares no backing stores requiring local emulation`,
          details: { staticNoDeps: true },
        });
      } else {
        records.push({
          checkId: "service.emulated_deps",
          component: compId,
          outcome: "not_met",
          summary: `no test command found for ${compId} to verify emulated dependencies`,
          details: {},
        });
      }
    } else if (testRes.outcome?.timedOut) {
      records.push({
        checkId: "service.emulated_deps",
        component: compId,
        outcome: "blocked",
        blockedReason: testRes.outcome.byBudget ? "time_budget" : "timeout",
        summary: "emulated-dependency check skipped: the offline test run already timed out",
        details: { timedOut: true, byBudget: Boolean(testRes.outcome.byBudget) },
      });
    } else if (!offlineTestPassed && isTestcontainersOutputFailure(offlineTestOutput) && (cex.where === "container" || tcPolicy.mode !== "native_disposable_vm")) {
      records.push({
        checkId: "service.emulated_deps",
        component: compId,
        outcome: "blocked",
        blockedReason: NESTED_RUNTIME_UNAVAILABLE,
        summary: "Testcontainers failed because no nested Docker runtime is available in this environment",
        details: { mode: tcPolicy.mode, where: cex.where },
      });
    } else {
      const hasEmulatedDeps = Boolean(cluster || loopbackServices.length > 0);
      const wrapCmd = (cmd: string) =>
        loopbackServices.length > 0 ? wrapLoopbackIsolatedCommand(loopbackServices, cmd, cex.where === "disposable_vm" ? false : canCutNetwork()) : cmd;
      const runTestOnce = async (idx: 1 | 2): Promise<RunOutcome> => {
        if (installGate) return { exitCode: null, timedOut: false, durationMs: 0, output: `readiness: not run: ${installGate}` };
        if (idx === 1 && loopbackServices.length === 0 && offlineTestPassed && testRes.outcome) {
          return testRes.outcome;
        }
        const limit = capped(budget, compId, testRes.cmd.timeoutSec);
        const out = await runExec(wrapCmd(testRes.cmd.command), testRes.cmd.cwd, limit.sec, testRes.cmd.env ? { env: testRes.cmd.env } : undefined);
        charge(budget, compId, out.durationMs);
        return out.timedOut && limit.byBudget ? { ...out, byBudget: true } : out;
      };
      const emu = await checkEmulatedDeps({
        classification,
        policy,
        tree,
        testFiles: compTestFiles,
        networkOff,
        hasEmulatedDeps,
        testcontainersPolicy: tcPolicy,
        composeFiles: (() => {
          const arts = structuralArtifacts(treeFiles, comp.path, [], [], tree);
          const own = [...arts.composeFiles, ...arts.testComposeFiles];
          return own.length > 0 || comp.path === "." ? own : treeFiles.filter((f) => /^(?:tests?\/)?(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$/i.test(f));
        })(),
        runOnce: runTestOnce,
        resetDeps: () => {
          if (cluster) {
            const reset = cluster.resetState();
            return reset.ok ? { ok: true } : { ok: false, error: reset.error };
          }
          if (loopbackServices.length > 0) {
            const cleaned = stopTrackedLoopbackProcesses([]);
            return cleaned.clean ? { ok: true } : { ok: false, error: `orphans: ${cleaned.orphans.join(", ")}` };
          }
          return { ok: true };
        },
      });
      records.push(emu);
    }

    // 2. service.offline_stubs (with bounded sandboxSkipTags validation)
    if (installFailedGate) {
      records.push({
        checkId: "service.offline_stubs",
        component: compId,
        outcome: "undetermined",
        summary: `offline stubs not verified: ${installFailedGate}`,
        details: {},
      });
    } else {
      const blockedTest = testRuns.find((r) => Boolean(r.blocked))?.blocked ?? null;
      const passedOnlineOnly = results.some((r) => mine.has(r.cmd.id) && r.networkOn && r.status === "pass");
      const offlineTestTimedOut = testRuns.some((r) => Boolean(r.outcome?.timedOut));
      const offlineTestCompileFailed =
        !offlineTestPassed &&
        testRuns.some(
          (r) =>
            r.diagnosis?.cause === "compile" ||
            /error: failed to run custom build command for|error: could not compile `[^`]+`/i.test(r.outcome?.output ?? ""),
        );
      const hasExternalDeps = classification.externalApis.length > 0 || Boolean(policy.externalApis && policy.externalApis !== "none");
      const skipEval = offlineTestPassed ? validateOfflineSkips(tree, profile, compId, offlineTestOutput, compTestFiles, hasExternalDeps) : null;
      const stubs = checkOfflineStubs({
        classification,
        policy,
        tree,
        files: treeFiles,
        networkOff,
        offlineTestOutput,
        offlineTestPassed,
        offlineTestTimedOut,
        offlineTestCompileFailed,
        hasTestCommand: Boolean(testRes),
        offlineTestCounts: offlineTestPassed ? countTests(profile, compId, offlineTestOutput) : null,
        offlineTestBlocked: blockedTest,
        offlineTestFailedOnlyOffline: passedOnlineOnly,
        skipFailureReason: skipEval && !skipEval.ok ? skipEval.reason : null,
      });
      if (skipEval && !skipEval.ok) {
        stubs.details = { ...stubs.details, skipCheck: skipEval };
      }
      records.push(stubs);
    }

    // 3. service.boot_smoke (sandboxed inside component Executor — never raw host process.env)
    const contractStart =
      audit.contract.find((c) => c.component === compId && c.kind === "start") ??
      audit.contract.find((c) => c.component === "*" && c.kind === "start" && !c.source.startsWith(".cursor/environment.json"));
    const startCommand = contractStart?.command ?? (comp.scripts?.start || null);
    const startCwd = contractStart?.cwd ?? comp.path;
    const probe = policy.readinessProbe ?? null;
    const smokeSpec =
      probe && "url" in probe
        ? { kind: "http" as const, url: probe.url, expectedStatus: probe.expectedStatus ?? 200 }
        : comp.scripts?.smoke
          ? { kind: "command" as const, cmd: comp.scripts.smoke, cwd: comp.path }
          : null;

    if (cex.unavailable) {
      records.push({
        checkId: "service.boot_smoke",
        component: compId,
        outcome: "blocked",
        blockedReason: cex.unavailable,
        summary: `boot smoke check not run: ${cex.unavailable}`,
        details: {},
      });
    } else if (installGate) {
      records.push({
        checkId: "service.boot_smoke",
        component: compId,
        outcome: "blocked",
        blockedReason: "install_blocked",
        summary: notRunSummary(installGate),
        details: {},
      });
    } else if (installFailedGate) {
      records.push({
        checkId: "service.boot_smoke",
        component: compId,
        outcome: "undetermined",
        summary: notRunSummary(installFailedGate),
        details: {},
      });
    } else {
      const boot = await checkBootSmoke({
        classification,
        policy,
        cwd: join(cex.root, startCwd),
        startCommand,
        probe,
        smoke: smokeSpec,
        networkOff,
        exec: runExec,
        execCwd: startCwd,
      });
      records.push(boot);
    }

    // 4. service.migrations_and_contracts (migrations inside Executor + drift check with restore)
    const migrationCommand = migrationCommandByComp.get(compId) ?? detectMigrationCommand(tree, comp.path, comp.scripts, comp.packageManager ?? profile.packageManager);
    const otherComponentPaths = assessedComponents.filter((c) => c.id !== compId).map((c) => c.path);
    const siblingHasMigrationCommand = hasRootMigratingSibling(treeFiles, assessedComponents, compId, migrationCommandByComp, tree);
    const siblingHttpServicePaths = assessedComponents
      .filter((c) => {
        if (c.id === compId) return false;
        const cls = prepared.get(c.id)?.classification ?? audit.archetypes?.[c.id];
        return Boolean(cls && isHttpApiService(cls));
      })
      .map((c) => c.path);
    const hasMigrations =
      componentMigrationFiles(treeFiles, comp.path, {
        allowRootFallback: hasDatabaseSignals(classification, migrationCommand),
        otherComponentPaths,
        hasMigrationCommand: Boolean(migrationCommand),
        siblingHasMigrationCommand,
      }).length > 0 || Boolean(migrationCommand);
    if (installGate && hasMigrations) {
      records.push({
        checkId: "service.migrations_and_contracts",
        component: compId,
        outcome: "blocked",
        blockedReason: "install_blocked",
        summary: notRunSummary(installGate),
        details: {},
      });
    } else if (installFailedGate && hasMigrations) {
      records.push({
        checkId: "service.migrations_and_contracts",
        component: compId,
        outcome: "undetermined",
        summary: notRunSummary(installFailedGate),
        details: {},
      });
    } else {
      const migSnap = snapshot(cex.root, tree, comp.path);
      const mig = await checkMigrationsAndContracts({
        classification,
        tree,
        files: treeFiles,
        migrationCommand,
        otherComponentPaths,
        siblingHasMigrationCommand,
        siblingHttpServicePaths,
        resetEmptyDb: () => {
          if (cluster) {
            const reset = cluster.resetState();
            return reset.ok ? { ok: true } : { ok: false, error: reset.error };
          }
          return { ok: true };
        },
        runMigration: async (cmd) => {
          if (cex.unavailable) return { exitCode: null, timedOut: false, durationMs: 0, output: `readiness: not run: ${cex.unavailable}` };
          if (installGate) return { exitCode: null, timedOut: false, durationMs: 0, output: `readiness: ${notRunSummary(installGate)}` };
          const limit = capped(budget, compId, 120);
          const out = await runExec(cmd, comp.path, limit.sec);
          charge(budget, compId, out.durationMs);
          return out;
        },
        checkDrift: () => {
          const changed = rewritten(cex.root, migSnap);
          if (changed.length) restoreCommittedFiles(cex.root, tree, changed);
          return { clean: changed.length === 0, changedFiles: changed };
        },
      });
      records.push(mig);
    }

    if (rubric.level3.rule === "scored-0.3") {
      const hasStaticApi = (checkId: "api.external_fidelity" | "api.breaking_diff") =>
        audit.evidence.some((e) => !e.supersededBy && e.checkId === checkId && e.component === compId && e.where === "static");
      if (!hasStaticApi("api.external_fidelity")) {
        records.push(checkExternalApiFidelity({ classification, policy, tree, files: treeFiles, otherComponentPaths, siblingHttpServicePaths }));
      }
      if (!hasStaticApi("api.breaking_diff")) {
        records.push(checkApiBreakingDiff({ classification, repo, tree, files: treeFiles, otherComponentPaths, siblingHttpServicePaths, baseRef: `${audit.repo.commit}~1`, headRef: audit.repo.commit }));
      }
    }

    gateByInstall();
    persist();
  }
}

const SERVICE_CHECK_IDS: ReadonlySet<string> = new Set(["service.emulated_deps", "service.offline_stubs", "service.boot_smoke", "service.migrations_and_contracts"]);

async function replayIn(
  audit: Audit,
  repo: string,
  tree: string,
  rubric: Rubric,
  opts: ReplayOptions,
  exs: Executors,
  copyDir: string,
  before: Map<string, string>,
  components: Set<string>,
  activeContract: ContractCommand[],
  isSubset: boolean,
  clusters?: { compId: string; cluster: SidecarCluster }[],
): Promise<void> {
  const profile = audit.profile!;
  const ex = exs.repo;
  const progress = new Progress(opts.log);
  for (const g of exs.groups) progress.watch(g.ex);
  const registryValues = registryValuesOf(audit);
  const floors = isSubset ? Object.fromEntries(Object.entries(budgetFloors(profile)).filter(([id]) => components.has(id))) : budgetFloors(profile);
  audit.environment.budgetComponentMinutes = opts.budgetComponentMinutes;
  const budget = newBudget(opts.budgetComponentMinutes, opts.budgetTotalMinutes, floors);
  const firstRow = audit.evidence.length;
  const treeFiles = rubric.serviceGates ? listFiles(tree, { includeHidden: true }) : [];
  const preparedServices = await prepareServiceEmulation(audit, tree, profile, rubric, opts, exs, components, treeFiles);
  if (clusters) {
    for (const [compId, prep] of preparedServices) {
      if (prep.cluster) clusters.push({ compId, cluster: prep.cluster });
    }
  }
  const preBuildLintCanary = new Map<string, { logs: string[]; entries: Omit<Evidence, "id" | "at">[] }>();
  if (!opts.resume && !isSubset) delete audit.environment.bootstrappedTools;
  const vmBootstrap = new DisposableVmBootstrapper({
    tier: audit.tier,
    log: opts.log,
    onRecord: (entry) => {
      const list = (audit.environment.bootstrappedTools ??= []);
      const existing = list.find((e) => e.tool === entry.tool && e.method === entry.method);
      if (existing) {
        if (entry.components?.length) {
          existing.components = [...new Set([...(existing.components ?? []), ...entry.components])];
        }
        return;
      }
      list.push(entry);
    },
  });
  try {
    if (components.size > 0) {
      for (const g of exs.groups) {
        const groupComps = new Set(g.components.filter((id) => components.has(id)));
        if (groupComps.size === 0 && !(g.repoWide && activeContract.some((c) => c.component === "*"))) continue;
        await vmBootstrap.ensureProactive(g.ex, copyDir, profile, activeContract, groupComps);
      }
    }
    const results = components.size > 0
      ? await runContracts(exs, activeContract, {
          components,
          reruns: rubric.attribution?.reruns ?? [],
          vmBootstrap,
          ground: (rex, r, priorResults) => {
            const doc =
              priorResults?.find((p) => p.cmd.kind === "doctor" && p.cmd.component === r.cmd.component && (p.executor ?? rex) === rex) ??
              priorResults?.find((p) => p.cmd.kind === "doctor" && p.cmd.component === "*" && (p.executor ?? rex) === rex);
            return groundContext(audit, rex, r, doc ? { status: doc.status, command: doc.cmd.command } : undefined);
          },
          budget,
          registryValues,
          repo,
          tree,
          profile,
          workspacePackages: workspacePackages(copyDir, profile),
          onResult: (r) => opts.log(`  ${r.cmd.kind.padEnd(9)} ${r.cmd.component.padEnd(12)} ${r.blocked ? "blocked" : r.status}${r.outcome ? ` in ${fmtDuration(r.outcome.durationMs)}` : ""}${r.blocked ? ` (${r.blocked})` : r.diagnosis ? ` (${r.diagnosis.detail})` : r.note ? ` (${r.note})` : ""}`),
          // Run lint canaries right after clean lint passes and before build writes artifacts (e.g.
          // dist/) that a repo's linter intentionally checks.
          afterLint: rubric.canary?.lint
            ? async (groupEx, groupResults, groupComponents) => {
                for (const comp of components) {
                  if (!groupComponents.has(comp) || preBuildLintCanary.has(comp)) continue;
                  const lints = commandsFor(audit.contract, comp, "lint");
                  const runs = groupResults.filter((r) => lints.some((c) => c.id === r.cmd.id));
                  if (lints.length === 0 || runs.length !== lints.length || runs.some((r) => r.status !== "pass")) continue;
                  const c = profile.components.find((x) => x.id === comp)!;
                  const buffered: { logs: string[]; entries: Omit<Evidence, "id" | "at">[] } = { logs: [], entries: [] };
                  try {
                    await lintCanary(audit, repo, tree, groupEx, c, groupResults, budget, (s) => buffered.logs.push(s), (entry) => buffered.entries.push(entry));
                  } catch (e) {
                    const why = (e as Error).message.split("\n")[0].slice(0, 200);
                    buffered.logs.push(`  lint canary in ${comp}: couldn't be planted (${why}); the other results are kept`);
                    buffered.entries.push({ checkId: "verify.canonical_interface", condition: "commands", component: comp, strength: groupEx.strength, where: groupEx.where, result: "not_run", summary: `planting the lint violation failed: ${why}`, canary: { kind: "lint", file: null } });
                  }
                  preBuildLintCanary.set(comp, buffered);
                }
              }
            : undefined,
        })
      : [];
    recordNetwork(audit, exs);
    const rubyProbes = await probeRubyContainers(audit, profile, results, exs, components);
    auditRubyIntegrity(audit, profile, tree, results, exs, components, rubyProbes);
    // Components whose own install ran and passed must not be contaminated by an unrelated failing
    // or blocked repo-wide install (`component: "*"`), and subset replays (`--component` / `--resume`)
    // must scope shared `*` install rows to the targeted components so un-replayed siblings never
    // receive a false Level 0.
    const isScoped = Boolean(profile.scope?.scopePaths?.length || profile.scope?.scopePath);
    const passedOwnInstalls = new Set(results.filter((r) => r.cmd.kind === "install" && r.cmd.component !== "*" && r.status === "pass").map((r) => r.cmd.component));
    const ownRanInstalls = new Set(results.filter((r) => r.cmd.kind === "install" && r.cmd.component !== "*" && r.status !== "not_run").map((r) => r.cmd.component));
    for (const r of orderPhaseResults(results)) {
      const rex = r.executor ?? ex;
      if (r.blocked && r.diagnosis?.cause === "missing_tool" && rex.where !== "container") {
        const tool = r.diagnosis.detail.replace(/ is not installed$/, "");
        const declared = declaredImageInstalls(copyDir, profile, tool);
        if (declared) r.blocked += `, though the repo's declared image (${declared}) installs it`;
      }
      if (r.blocked && r.diagnosis?.cause === "missing_tool" && rex.where === "container") {
        const tool = r.diagnosis.detail.replace(/ is not installed$/, "");
        const failed = audit.environment.tools?.find((t) => !t.added && (t.spec.split(/[@=]/)[0] === tool || t.spec === tool || LANGUAGES.some((l) => l.replay?.specFor?.(tool) === t.spec)));
        if (failed) r.blocked += `: the audit couldn't add ${failed.spec} to it on this machine`;
      }
      if (r.cmd.kind === "install" && r.cmd.component === "*" && ((r.status !== "pass" && (!r.blocked || isScoped) && passedOwnInstalls.size > 0) || (isSubset && components.size > 0))) {
        const affected = [...components].filter((id) => !ownRanInstalls.has(id));
        const recorded: Evidence[] = [];
        for (const comp of affected) recorded.push(evidenceFromPhase(audit, rex, { ...r, cmd: { ...r.cmd, component: comp } }, registryValues));
        // Supersede stale repo-wide `component: "*"` install rows for this contract command only when:
        // - on a subset replay (`isSubset`), every assessed component has active component-scoped
        //   install evidence (so un-replayed siblings never lose their shared `*` install);
        // - on a non-subset replay, only supersede `blocked` `*` rows so failed repo-wide installs
        //   retain their `score.ts` repo-wide semantics.
        const replacer = recorded[0]?.id;
        if (replacer) {
          const allAssessedIds = (audit.profile?.components ?? []).filter((c) => c.assessed).map((c) => c.id);
          const allAssessedHaveOwnInstall =
            allAssessedIds.length > 0 &&
            allAssessedIds.every(
              (id) => ownRanInstalls.has(id) || audit.evidence.some((e) => !e.supersededBy && e.kind === "install" && e.component === id),
            );
          if (!isSubset || allAssessedHaveOwnInstall) {
            for (const prev of audit.evidence) {
              if (prev.supersededBy || prev.component !== "*" || prev.contractId !== r.cmd.id || prev.kind !== "install") continue;
              const prevBlocked = prev.result === "blocked" || Boolean(blockedBy(prev));
              if (!isSubset && !prevBlocked) continue;
              prev.supersededBy = replacer;
            }
          }
        }
      } else {
        evidenceFromPhase(audit, rex, r, registryValues);
      }
      credentialFromOutput(audit, r.diagnosis);
    }
    // After every run they follow, so the log reads offline, online, offline again.
    for (const r of results) {
      if (isSubset && r.cmd.component === "*" && components.size > 0) {
        for (const comp of components) confirmationEvidence(audit, r.executor ?? ex, { ...r, cmd: { ...r.cmd, component: comp } }, registryValues);
      } else {
        confirmationEvidence(audit, r.executor ?? ex, r, registryValues);
      }
    }
    refreshTargetedTestsSignal(audit);
    const allInstalls = results.filter((r) => r.cmd.kind === "install");
    // When this machine blocked the shared install, the components' own frozen installs stand in for it.
    const installs = allInstalls.some((r) => r.cmd.fallbackFor) ? allInstalls.filter((r) => r.cmd.fallbackFor || !r.blocked) : allInstalls;
    const installed = installs.length > 0 && installs.every((r) => r.status === "pass");
    if (installed) lockfileEvidence(audit, exs, profile, tree, before, installs.map((r) => r.cmd), components);
    else {
      const sharedInstallPassed = installs.some((r) => r.cmd.component === "*" && r.status === "pass");
      const ownNonPass = new Set(installs.filter((r) => r.cmd.component !== "*" && r.status !== "pass").map((r) => r.cmd.component));
      const passedComps = new Set(
        [...components].filter((id) => passedOwnInstalls.has(id) || (sharedInstallPassed && !ownNonPass.has(id))),
      );
      if (passedComps.size > 0) {
        lockfileEvidence(audit, exs, profile, tree, before, installs.filter((r) => r.status === "pass").map((r) => r.cmd), passedComps);
      }
      if (installs.some((r) => r.blocked) && installs.every((r) => r.status === "pass" || r.blocked)) {
        // Only propagate a repo-wide (`*`) blocked install to components without their own install;
        // never let an unrelated sibling component's blocked install poison other components.
        const sharedBlocked = installs.find((r) => (r.cmd.component === "*" || !r.cmd.component) && r.blocked)?.blocked ?? null;
        for (const comp of [...components].filter((id) => !passedComps.has(id))) {
          const ownBlocked = installs.find((r) => r.cmd.component === comp && r.blocked)?.blocked ?? null;
          const blocked = ownBlocked ?? sharedBlocked;
          if (!blocked) continue;
          addEvidence(audit, { checkId: "bootstrap.cold_replay", condition: "lockfile", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary: "the frozen install couldn't run on this machine", blocked, image: ex.image ?? undefined });
        }
      }
    }
    if (rubric.canary?.typecheck) {
      for (const comp of components) {
        const c = profile.components.find((x) => x.id === comp)!;
        try {
          await typecheckCanary(audit, rubric, repo, tree, exs.forComponent(comp), c, results, budget, opts.log);
        } catch (e) {
          const why = (e as Error).message.split("\n")[0].slice(0, 200);
          opts.log(`  type-check canary in ${comp}: couldn't be planted (${why}); the other results are kept`);
          addEvidence(audit, { checkId: "verify.canonical_interface", condition: "commands", component: comp, strength: exs.forComponent(comp).strength, where: exs.forComponent(comp).where, result: "not_run", summary: `planting the type error failed: ${why}`, canary: { kind: "typecheck", file: null } });
        }
      }
    }
    if (rubric.canary?.lint) {
      for (const comp of components) {
        const buffered = preBuildLintCanary.get(comp);
        if (buffered) {
          for (const line of buffered.logs) opts.log(line);
          for (const entry of buffered.entries) addEvidence(audit, entry);
          continue;
        }
        const c = profile.components.find((x) => x.id === comp)!;
        try {
          await lintCanary(audit, repo, tree, exs.forComponent(comp), c, results, budget, opts.log);
        } catch (e) {
          const why = (e as Error).message.split("\n")[0].slice(0, 200);
          opts.log(`  lint canary in ${comp}: couldn't be planted (${why}); the other results are kept`);
          addEvidence(audit, { checkId: "verify.canonical_interface", condition: "commands", component: comp, strength: exs.forComponent(comp).strength, where: exs.forComponent(comp).where, result: "not_run", summary: `planting the lint violation failed: ${why}`, canary: { kind: "lint", file: null } });
        }
      }
    }
    if (preparedServices.size > 0) {
      await runServiceChecks(audit, repo, tree, profile, rubric, exs, results, preparedServices, budget, treeFiles, opts.log);
    }
    if (opts.mutants) {
      for (const comp of components) {
        const ex = exs.forComponent(comp);
        const lang = profile.components.find((c) => c.id === comp)!.language;
        const mine = new Set(commandsFor(audit.contract, comp, "test").map((c) => c.id));
        // A rerun with the network on stands in for the run it repeated.
        const testRuns = [...new Map(results.filter((r) => mine.has(r.cmd.id)).map((r) => [r.cmd.id, r])).values()];
        const testRes = testRuns.find((r) => r.cmd.component === comp) ?? testRuns[0];
        const installMine = new Set(commandsFor(audit.contract, comp, "install").map((c) => c.id));
        const installUndetermined = results.some((r) => installMine.has(r.cmd.id) && r.attribution?.verdict === "undetermined");
        const invalidCounts = (r: PhaseResult) => {
          if (r.attribution?.verdict === "undetermined") return true;
          if (!r.outcome) return false;
          const c = countTests(profile, comp, r.outcome.output);
          if (c === null) return lang === "ruby";
          return c.failed > 0 || c.total === 0 || (c.total > 0 && c.passed === 0);
        };
        const checkpointComp = () => {
          const compCut = audit.evidence.slice(firstRow).some((e) => e.component === comp && e.blocked === BUDGET_OUT);
          if (!compCut) opts.onCheckpoint?.(comp, false);
        };
        if (!testRes || testRuns.length < mine.size || installUndetermined || testRuns.some((r) => r.status !== "pass" || invalidCounts(r))) {
          addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary: testRes ? "tests must pass cleanly before faults can be planted" : "no test command found" });
          checkpointComp();
          continue;
        }
        if (testRuns.some((r) => r.blocked)) {
          addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary: "faults weren't planted: the network couldn't be switched off for the test phase", blocked: NETWORK_ON });
          checkpointComp();
          continue;
        }
        // Tests that passed only with the network on get it for the planted faults as well.
        const needsNetwork = testRuns.some((r) => r.networkOn);
        if (needsNetwork && !ex.online?.()) {
          addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary: `faults weren't planted: ${NEEDS_NETWORK}`, blocked: NEEDS_NETWORK });
          checkpointComp();
          continue;
        }
        const plant = async (): Promise<void> => {
          const limit = capped(budget, comp, testRes.cmd.timeoutSec);
          const second = overBudget(budget, comp) || budgetLeftSec(budget, comp) < 1 ? null : await ex.exec(testRes.cmd.command, testRes.cmd.cwd, limit.sec, testRes.cmd.env ? { env: testRes.cmd.env } : undefined);
          if (second) charge(budget, comp, second.durationMs);
          if (!second || (second.timedOut && limit.byBudget)) {
            addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary: "faults weren't planted: the time budget ran out first", blocked: BUDGET_OUT });
            return;
          }
          // The unmutated tests timing out means every run with a planted fault would too: the fault
          // check is unproven here, said once, rather than a timeout per fault.
          if (second.timedOut) {
            const why = diagnose(redact(second.output, registryValues), true, "test").detail;
            const stalled = `the unmutated test run timed out (${why}), so each planted fault would time out too`;
            addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary: `faults weren't planted: ${stalled}`, blocked: stalled });
            return;
          }
          const firstCounts = testRes.outcome ? countTests(profile, comp, testRes.outcome.output) : null;
          const secondCounts = countTests(profile, comp, second.output);
          if (second.exitCode !== 0 || (secondCounts?.failed ?? 0) > 0) {
            const fetched = diagnose(redact(second.output, registryValues), false, "test", second.exitCode).fetchFrom;
            const summary = fetched
              ? `faults weren't planted: the second unmutated test run tried to fetch a dependency, plugin or toolchain from ${fetched} with the network cut, a gap in what the install left in place, not flaky tests`
              : "tests passed once and failed on a second run, so faults weren't planted (possible flaky tests)";
            addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary });
            return;
          }
          if (lang === "ruby") {
            if (secondCounts === null || secondCounts.total === 0 || secondCounts.passed === 0) {
              addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary: "the unmutated second test run reported no passing tests (or its count couldn't be read), so faults weren't planted" });
              return;
            }
            if (firstCounts !== null && secondCounts.total !== firstCounts.total) {
              addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary: `the unmutated second test run executed ${secondCounts.total} tests instead of ${firstCounts.total}, so faults weren't planted` });
              return;
            }
          }
          if (!rubric.mutation.languages.includes(lang)) {
            addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary: `faults can't be planted in ${lang} yet` });
            return;
          }
          try {
            await plantFaults(audit, repo, tree, ex, rubric, testRes.cmd, budget, opts.log, Math.max(second.durationMs, testRes.outcome?.durationMs ?? 0), needsNetwork);
          } catch (e) {
            const why = (e as Error).message.split("\n")[0].slice(0, 200);
            opts.log(`  faults in ${comp}: couldn't be planted (${why}); the other results are kept`);
            addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: ex.strength, where: ex.where, result: "not_run", summary: `planting faults failed: ${why}` });
          }
        };
        try {
          await plant();
        } finally {
          if (needsNetwork) ex.offline();
        }
        const compCut = audit.evidence.slice(firstRow).some((e) => e.component === comp && e.blocked === BUDGET_OUT);
        if (!compCut) opts.onCheckpoint?.(comp, false);
      }
    } else {
      for (const comp of components) {
        const cex = exs.forComponent(comp);
        addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: comp, strength: cex.strength, where: cex.where, result: "not_run", summary: NO_MUTANTS, skipped: "--no-mutants" });
        const compCut = audit.evidence.slice(firstRow).some((e) => e.component === comp && e.blocked === BUDGET_OUT);
        if (!compCut) opts.onCheckpoint?.(comp, false);
      }
    }
    if (opts.instructions && !(opts.resume && opts.resumeState?.instructionsDone)) {
      const blocked = installs.find((r) => r.blocked)?.blocked;
      const failedOrBlockedInstalls = new Map<string, { blocked?: string }>();
      const rootInstallFailed = installs.find((r) => r.cmd.component === "*" && r.status !== "pass");
      for (const r of installs) {
        if (r.cmd.component !== "*" && r.status !== "pass") failedOrBlockedInstalls.set(r.cmd.component, { blocked: r.blocked });
      }
      const passedComponents = new Set(results.filter((r) => r.cmd.kind !== "doctor" && r.cmd.component !== "*" && r.status === "pass").map((r) => r.cmd.component));
      const notInstalledFor = (cwd: string, command: string): { blocked?: string } | null => {
        if (installed) return null;
        const comp = instructionComponent(profile, copyDir, cwd, command);
        if (comp) {
          if (passedOwnInstalls.has(comp.id)) return null;
          if (failedOrBlockedInstalls.has(comp.id)) return failedOrBlockedInstalls.get(comp.id)!;
          if (passedComponents.has(comp.id)) return null;
        }
        return rootInstallFailed ? { blocked: rootInstallFailed.blocked } : { blocked };
      };
      const allInstructions = audit.instructions;
      if (opts.component) audit.instructions = componentInstructions(allInstructions, profile, opts.component);
      try {
        await replayInstructions(audit, (cwd, command) => instructionExecutor(exs, profile, copyDir, cwd, command), copyDir, budget, registryValues, notInstalledFor, { made: guideFolders(tree, profile), own: ownPackageNames(tree, profile) });
      } finally {
        if (opts.component) audit.instructions = allInstructions;
      }
      const insCut = audit.instructions.some((i) => i.reason === CUT_OFF);
      if (!insCut && !opts.component) opts.onCheckpoint?.("*", true);
    }
    if (opts.heldOut) {
      const inputs = [...components].map((comp) => heldOutInput(audit, exs, results, comp));
      const baseRun = {
        repo,
        tree,
        commit: audit.repo.commit,
        seed: plantSeed(audit, { tree, createdAt: audit.createdAt }),
        rubric,
        since: addDays(today(), -rubric.components.historyDays),
        write: writeStamped,
        log: opts.log,
      };
      const record =
        rubric.level3.rule === "scored-0.3"
          ? await scoredHeldOutCheck(
              { ...baseRun, budget: scoredHeldOutBudget() },
              inputs,
              {
                thresholds: rubricQ6Thresholds(rubric),
                ...(rubric.level3.heldOut
                  ? {
                      headRuns: rubric.level3.heldOut.headRuns,
                      nonQualifierSampleSize: rubric.level3.heldOut.nonQualifierSampleSize,
                      nonQualifierFaultsPerChange: rubric.level3.heldOut.nonQualifierFaultsPerChange,
                    }
                  : {}),
              },
            )
          : await heldOutCheck({ ...baseRun, budget: heldOutBudget() }, inputs);
      const ran = new Set(record.components.map((c) => c.component));
      audit.heldOut = { ...record, components: [...(audit.heldOut?.components ?? []).filter((c) => !ran.has(c.component)), ...record.components] };
      for (const comp of components) {
        const compCut = audit.evidence.slice(firstRow).some((e) => e.component === comp && e.blocked === BUDGET_OUT);
        if (!compCut) opts.onCheckpoint?.(comp, Boolean(opts.resumeState?.instructionsDone));
      }
    }
    const totalOut = Date.now() - budget.startedAt > budget.totalMs;
    const cut = [...new Set(audit.evidence.slice(firstRow).filter((e) => e.blocked === BUDGET_OUT).map((e) => e.component ?? "*"))];
    for (const line of budgetSummary(budget, opts.budgetComponentMinutes, { components: totalOut ? [] : cut, total: totalOut })) opts.log(line);
  } finally {
    // When `clusters` was handed to `replay()`, `replay()` detaches and closes `exs` BEFORE
    // calling `stopAndVerifyZeroOrphans()`. If `replayIn()` was invoked directly, detach each
    // container from its --internal network first so `docker network rm` sees zero active endpoints.
    if (!clusters) {
      for (const [compId, prep] of preparedServices) {
        if (!prep.cluster) continue;
        try {
          exs.forComponent(compId).detachInternalNetwork?.(prep.cluster.network);
        } catch {
          // Best-effort detach before stopping sidecars and removing the --internal network.
        }
        try {
          const orphanReport = prep.cluster.stopAndVerifyZeroOrphans();
          if (!orphanReport.clean) {
            opts.log(`  sidecars for ${compId}: teardown left orphans (${orphanReport.orphans.join(", ")})`);
          }
        } catch {
          // Best-effort sidecar cleanup must not mask replay errors or skip container teardown.
        }
      }
    }
  }
}

// What the held-out check needs from the replay for one component: its test command, where it ran,
// and why the check can't apply when the tests didn't pass cleanly with the network cut.
function heldOutInput(audit: Audit, exs: Executors, results: PhaseResult[], comp: string): HeldOutInput {
  const ex = exs.forComponent(comp);
  const mine = new Set(commandsFor(audit.contract, comp, "test").map((c) => c.id));
  const testRuns = [...new Map(results.filter((r) => mine.has(r.cmd.id)).map((r) => [r.cmd.id, r])).values()];
  const testRes = testRuns.find((r) => r.cmd.component === comp) ?? testRuns[0];
  const run = ex.execFresh ?? ex.exec;
  const input: HeldOutInput = { comp: audit.profile!.components.find((c) => c.id === comp)!, test: testRes?.cmd ?? null, root: ex.root, exec: (command, cwd, sec) => run(command, cwd, sec, testRes?.cmd.env ? { env: testRes.cmd.env } : undefined) };
  const blocked = testRuns.find((r) => r.blocked)?.blocked;
  if (!testRes) return { ...input, notMeasured: "no test command found" };
  if (blocked) return { ...input, blocked };
  if (testRuns.some((r) => r.status !== "pass")) return { ...input, notMeasured: "its tests must pass at the audited commit first" };
  if (testRuns.some((r) => r.networkOn)) return { ...input, blocked: HELD_OUT_NETWORK };
  return input;
}

export {
  CUT_OFF,
  NESTED_RUNTIME_UNAVAILABLE,
  checkApiBreakingDiff,
  checkBootSmoke,
  checkEmulatedDeps,
  checkExternalApiFidelity,
  checkMigrationsAndContracts,
  checkOfflineStubs,
  detectTestcontainers,
  discoverEmulationPlan,
  evaluateSandboxSkips,
  parseSkippedTests,
  resolveTestcontainersPolicy,
};
