import { attributes, attributionOf } from "./attribute.ts";
import { currentEvidence } from "./evidence.ts";
import { atLook, detectPanelOverfitting, estimateRule, missedSitesFromMutants, sourceFileReach } from "./mutate.ts";
import type { CalibratedFaultEstimate, MissedFaultSite, PanelOverfittingWarning, SourceFileReach } from "./mutate.ts";
import type { Rubric } from "./rubric.ts";
import { provingPlace } from "./rubric.ts";
import { agentFacing } from "./profile.ts";
import { SECRET_PATTERN_COUNT } from "./secrets.ts";
import type { Audit, AuditServiceCheckRecord, CondId, CondState, Evidence, Ground, Language, Profile } from "./types.ts";
import { UNDETERMINED, belowProof, blockedBy, countVerdicts, judge, judgeServiceCheck, verdictOf } from "./verdict.ts";

export { UNDETERMINED, blockedBy, hostToolMissing } from "./verdict.ts";

export type Grounds = [Ground, ...Ground[]];

// A condition the repo fails carries what that rests on: only the cases below can say "not met".
export type CondDetail =
  | { state: "not_met"; reason: string; evidence: string[]; grounds: Grounds }
  | { state: Exclude<CondState, "not_met">; reason: string; evidence: string[]; grounds?: undefined };

// The grounds a repo fault rests on: its attribution's, or, for a rubric before grounds, the run
// itself as that rubric counted it.
export function groundsOf(ev: Evidence, rubric: Rubric): Grounds {
  const own = attributionOf(ev)?.grounds;
  if (own?.length) return own.map((g) => ({ ...g, evidence: g.evidence ?? [ev.id] })) as Grounds;
  const place = ev.where === "container" || ev.where === "disposable_vm" ? ev.where : "host";
  return [{ kind: "faithful_run", place, toolchain: attributes(rubric) ? "not recorded" : `not checked under rubric ${rubric.version}`, command: "unknown", signature: ev.summary, evidence: [ev.id] }];
}

const staticGround = (at: string, rule: string): Grounds => [{ kind: "static_fact", at, rule }];
const findingGround = (f: { file: string; line?: number; rule?: string; kind: string }): Ground => ({ kind: "static_fact", at: `${f.file}${f.line ? `:${f.line}` : ""}`, rule: f.rule ?? f.kind });
const failCond = (reason: string, evidence: string[], grounds: Grounds): CondDetail => ({ state: "not_met", reason, evidence, grounds });

export type CompStates = Record<CondId, CondDetail>;

const SERVICE_L2_CONDS = [
  "service.emulated_deps",
  "service.offline_stubs",
  "service.boot_smoke",
  "service.migrations_and_contracts",
] as const;

const API_L3_CONDS = [
  "api.external_fidelity",
  "api.breaking_diff",
] as const;

const COMPONENT_CONDS: CondId[] = [
  "clean.install",
  "clean.build",
  "clean.test",
  "clean.offline",
  "commands",
  "faults",
  "lockfile",
  ...SERVICE_L2_CONDS,
  "held_out",
  ...API_L3_CONDS,
];
const REPO_CONDS: CondId[] = ["instructions", "safety", "toolchain", "safety.blast_radius", "ci_at_head", "revert_rate", "isolation"];

function latest(evs: Evidence[]): Evidence | undefined {
  return evs[evs.length - 1];
}

const replayed = (e: Evidence) => e.where === "container" || e.where === "fresh_copy" || e.where === "disposable_vm";

export type CommandLanguage = Exclude<Language, "ts" | "js" | "java" | "kotlin" | "other"> | "js_ts" | "jvm";

// Language family implied by a repo-wide (`component: "*"`) command, or null when language-neutral
// (such as `make`, `just`, or a custom shell script). Prevents a language-specific root command
// (e.g. `ruff`, `mypy`, `golangci-lint`, `cargo clippy`) from blocking an unrelated language component.
export function commandLanguage(command: string): CommandLanguage | null {
  const s = command
    .trim()
    .replace(/^export\s+[^;]+;\s*/i, "")
    .replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+/, "")
    .trim();
  if (/^(?:(?:\.\.\/)*(?:\.venv|\.readiness-venv)\/bin\/)?(?:python(?:3(?:\.\d+)?)?|pytest|ruff|mypy|pyright|basedpyright|flake8|pylint|black|isort|tox|nox|uv|poetry|pdm|pipenv|hatch)\b/.test(s)) return "py";
  if (/^(?:go\s+|golangci-lint|staticcheck|govulncheck)\b/.test(s)) return "go";
  if (/^cargo\b/.test(s)) return "rust";
  if (/^(?:(?:npx|pnpx|bunx|corepack)\s+)?(?:eslint|biome|oxlint|tsc|vitest|jest|mocha|npm|pnpm|yarn|bun|node)\b/.test(s)) return "js_ts";
  if (/^(?:bundle|rubocop|rspec|rake)\b/.test(s)) return "ruby";
  if (/^(?:composer|phpunit|phpstan|psalm)\b/.test(s)) return "php";
  if (/^(?:\.\/)?(?:mvn|mvnw|gradle|gradlew)\b/.test(s)) return "jvm";
  if (/^dotnet\b/.test(s)) return "csharp";
  return null;
}

export function repoCommandAppliesToLanguage(command: string, compLang: string | undefined): boolean {
  if (!compLang) return true;
  const cmdLang = commandLanguage(command);
  if (!cmdLang) return true;
  if (cmdLang === "js_ts") return compLang === "js" || compLang === "ts";
  if (cmdLang === "jvm") return compLang === "java" || compLang === "kotlin";
  return cmdLang === compLang;
}

// A component's own commands of a kind decide it. A repo-wide command fills in only where the
// component has none of that kind and the command is compatible with the component's language:
// a root `npm test` that fails in one workspace can't be pinned on the others, and a Python-only
// root `ruff check` can't block a TypeScript frontend component.
export function commandsFor(contract: Audit["contract"], componentId: string, kind: string, compLang?: string): Audit["contract"] {
  const own = contract.filter((c) => c.component === componentId && c.kind === kind);
  return own.length ? own : contract.filter((c) => c.component === "*" && c.kind === kind && repoCommandAppliesToLanguage(c.command, compLang));
}

// A replay result for a command outranks a later diagnostic run of it on the host, so
// `readiness run` can't turn a clean-container failure into a pass.
function commandEvidence(evs: Evidence[], contractId: string, replayOnly: boolean): Evidence | undefined {
  const mine = evs.filter((e) => e.contractId === contractId);
  const fromReplay = mine.filter(replayed);
  return latest(replayOnly || fromReplay.length ? fromReplay : mine);
}

// Every command must pass: one failing command fails the condition even when another passes.
function allPass(parts: CondDetail[], metReason: string, alwaysMetReason = false): CondDetail {
  const failed = parts.filter((p) => p.state === "not_met");
  const unknown = parts.filter((p) => p.state === "unknown");
  const blocked = parts.filter((p) => p.state === "blocked");
  const ids = parts.flatMap((p) => p.evidence);
  if (failed.length > 0) return { state: "not_met", reason: failed.map((p) => p.reason).join("; "), evidence: ids, grounds: failed.flatMap((p) => p.grounds ?? []) as Grounds };
  if (blocked.length > 0 && unknown.length === 0) return { state: "blocked", reason: blocked[0].reason, evidence: ids };
  if (unknown.length > 0 || blocked.length > 0) return { state: "unknown", reason: [...unknown, ...blocked].map((p) => p.reason).join("; "), evidence: ids };
  const unmeasured = parts.filter((p) => p.state === "not_measured");
  if (unmeasured.length > 0) return { state: "not_measured", reason: unmeasured.map((p) => p.reason).join("; "), evidence: ids };
  return { state: "met", reason: parts.length === 1 && !alwaysMetReason ? parts[0].reason : metReason, evidence: ids };
}

function needsContainer(rubric: Rubric, check: string): boolean {
  const c = rubric.checks.find((x) => x.id === check);
  return c?.minStrengthForPass === "clean_replay";
}

// No real results, no level: a level needs at least one Level 1 check that ran and passed, or failed
// for a reason in the repo. Returns why there is none, or null when there is one. Checks that this
// machine blocked aren't "no result": they make the level unproven here, which levels.ts reports
// with the reasons, so a missing Docker reads as unproven rather than as not assessed.
export function noRealResults(audit: Audit, states: Map<string, CompStates>): string | null {
  const assessed = audit.profile?.components.filter((c) => c.assessed) ?? [];
  if (assessed.length === 0) return "no component could be assessed";
  const ids = new Set(assessed.map((c) => c.id));
  const ran = currentEvidence(audit).some((e) => (e.kind === "install" || e.kind === "build" || e.kind === "test") && (e.component === "*" || ids.has(e.component ?? "")) && (e.result === "pass" || (e.result === "fail" && !blockedBy(e))));
  const noTests = assessed.some((c) => states.get(c.id)?.["clean.test"].state === "not_met");
  if (ran || noTests) return null;
  if (audit.tier === "read-only") return "the read-only tier runs no repo code";
  const blockedHere = assessed.some((c) => {
    const s = states.get(c.id);
    return s !== undefined && (["clean.install", "clean.build", "clean.test"] as const).some((k) => s[k].state === "blocked");
  });
  if (blockedHere) return null;
  return "no check produced a result";
}

function fromEvidence(rubric: Rubric, ev: Evidence | undefined, check: string, missingReason: string, componentId?: string): CondDetail {
  if (!ev) return { state: "unknown", reason: missingReason, evidence: [] };
  // A repo-wide run whose every failing file is in other components passes for this one.
  if (ev.result === "fail" && !blockedBy(ev) && componentId && ev.failedIn?.length && !ev.failedIn.includes(componentId)) {
    const passed = fromEvidence(rubric, { ...ev, result: "pass", failedIn: undefined }, check, missingReason);
    return passed.state === "met" ? { ...passed, reason: `the repo-wide ${ev.kind ?? "command"} passes for ${componentId}: every failure is in ${ev.failedIn.join(", ")}` } : passed;
  }
  const j = judge(ev, rubric, check);
  switch (j.verdict) {
    case "blocked":
      return { state: "blocked", reason: j.reason, evidence: [ev.id] };
    case "undetermined":
    case "inconclusive":
    case "not_run":
      return { state: "unknown", reason: j.reason, evidence: [ev.id] };
    case "repo_fault":
      return { state: "not_met", reason: j.reason, evidence: [ev.id], grounds: groundsOf(ev, rubric) };
    case "pass":
      break;
    default: {
      const never: never = j.verdict;
      throw new Error(`unknown verdict ${String(never)}`);
    }
  }
  // From 2026-12-beta a test command that ran no test proves nothing.
  if (attributes(rubric) && ev.kind === "test" && ev.tests !== undefined && ev.tests !== "unread" && ev.tests.total === 0) return { state: "unknown", reason: `${UNDETERMINED}the test command ran no tests`, evidence: [ev.id] };
  if (belowProof(rubric, ev, check)) {
    if (needsContainer(rubric, check) && ev.where === "disposable_vm") return { state: "blocked", reason: "passed on a disposable VM, which this audit's rubric doesn't count as proof; Level 1 needs a clean container", evidence: [ev.id] };
    if (needsContainer(rubric, check)) return { state: "blocked", reason: `passed in host mode, which ran on this machine and could read its local files, so it isn't a sandbox; Level 1 needs ${provingPlace(rubric)}`, evidence: [ev.id] };
    return { state: "unknown", reason: `passed, but only ${rubric.strengthLabels[ev.strength]}`, evidence: [ev.id] };
  }
  return { state: "met", reason: ev.summary, evidence: [ev.id] };
}

// No test command found. From 2026-12-beta that is "no tests" only when no file under the component
// matches its language's test-file rule; with test files, or uncounted ones, the audit couldn't
// tell how the tests run.
function noTestCommand(audit: Audit, rubric: Rubric, componentId: string): CondDetail {
  const missing: CondDetail = { state: "not_met", reason: "no test command was found", evidence: [], grounds: staticGround(componentId, "no test command") };
  if (!attributes(rubric)) return missing;
  const comp = audit.profile?.components.find((c) => c.id === componentId);
  const n = comp?.testFiles;
  const signals = comp?.testSignals ?? [];
  if (n === 0 && !signals.length) return { ...missing, reason: "no test command was found, and no file matches its language's test-file rule" };
  if (n === 0) return { state: "unknown", reason: `${UNDETERMINED}the audit couldn't tell how its tests run: no file matches its language's test-file rule, but it has ${signals.join(", ")}`, evidence: [] };
  const found = n === undefined ? "the scan didn't count its test files" : `it has ${n} test ${n === 1 ? "file" : "files"}, and the audit found nothing that runs them`;
  return { state: "unknown", reason: `${UNDETERMINED}the audit couldn't tell how its tests run: ${found}`, evidence: [] };
}

export const CANARY_MISSING = "the type-check hasn't been seen to fail on a planted type error";
export const LINT_CANARY_MISSING = "the lint command hasn't been seen to fail on a planted lint violation";

type CanaryKind = "typecheck" | "lint";
type CanaryEvidence = { kind: CanaryKind; file: string | null; files?: string[]; line?: string; exempt?: boolean };
type RubricCanary = { typecheck?: boolean; lint?: boolean };

function canaryMissingMessage(kind: CanaryKind): string {
  switch (kind) {
    case "typecheck":
      return CANARY_MISSING;
    case "lint":
      return LINT_CANARY_MISSING;
    default: {
      const never: never = kind;
      throw new Error(`unknown canary kind ${String(never)}`);
    }
  }
}

// From 2026-12-beta a passing type-check must also fail on the type error the replay plants;
// under rubrics with `canary.lint` enabled, a passing lint command must also fail on a planted
// lint violation. A component with no eligible file is exempt; one where planting didn't finish is unproven.
function canaryPart(rubric: Rubric, evs: Evidence[], componentId: string, kind: CanaryKind): CondDetail & { exempt?: boolean } {
  const missing = canaryMissingMessage(kind);
  const ev = latest(evs.filter((e) => (e.canary as CanaryEvidence | undefined)?.kind === kind && e.component === componentId));
  if (!ev) return { state: "unknown", reason: missing, evidence: [] };
  if (ev.canary!.exempt) return { state: "met", reason: ev.summary, evidence: [ev.id], exempt: true };
  return fromEvidence(rubric, ev, "verify.canonical_interface", missing);
}

function canaryMetPhrase(kind: CanaryKind, detail: CondDetail & { exempt?: boolean }): string {
  if (detail.state !== "met") return "";
  if (detail.exempt) return `; ${detail.reason}`;
  switch (kind) {
    case "typecheck":
      return ", and the type-check failed on a planted type error";
    case "lint":
      return ", and the lint command failed on a planted lint violation";
    default: {
      const never: never = kind;
      throw new Error(`unknown canary kind ${String(never)}`);
    }
  }
}

function overfittingOf(est: CalibratedFaultEstimate | undefined): PanelOverfittingWarning | null {
  if (!est) return null;
  if (est.panelOverfitting) return est.panelOverfitting.detected ? est.panelOverfitting : null;
  if (est.freshSalt) {
    const w = detectPanelOverfitting(est.freshSalt.fixed, est.freshSalt.fresh);
    return w.detected ? w : null;
  }
  return null;
}

// Enforces batch-only stops under calibrated Q3 rules and surfaces panel-overfitting warnings.
function faultsState(rubric: Rubric, evs: Evidence[], componentId: string, cleanTest: CondDetail): CondDetail {
  const faults = latest(evs.filter((e) => e.condition === "faults" && e.component === componentId));
  let detail = fromEvidence(rubric, faults, "verify.behavioral_oracle", "faults haven't been planted");
  const est = faults?.estimate as CalibratedFaultEstimate | undefined;
  if (faults && est) {
    const rule = estimateRule(rubric.mutation);
    if (rule?.batchOnly && (!atLook(est.decided, rule) || est.offBatchStop) && (detail.state === "met" || detail.state === "not_met")) {
      detail = {
        state: "unknown",
        reason: `${UNDETERMINED}fault planting stopped off-batch at ${est.decided} decided faults (batch size ${rule.batch}), so the estimate is inconclusive`,
        evidence: [faults.id],
      };
    } else if (est.verdict === "inconclusive" && (detail.state === "met" || detail.state === "not_met")) {
      detail = { state: "unknown", reason: `${UNDETERMINED}${faults.summary}`, evidence: [faults.id] };
    }
    const warning = overfittingOf(est);
    if (warning && !detail.reason.includes(warning.message)) {
      detail = { ...detail, reason: `${detail.reason}; ${warning.message}` };
    }
  }
  if (detail.state === "unknown" && cleanTest.state === "blocked" && !faults?.skipped) {
    return { state: "blocked", reason: "not checked: the clean test run was blocked on this machine", evidence: detail.evidence };
  }
  return detail;
}

// Structured panel-overfitting warnings recorded on a component's current faults evidence.
export function faultWarnings(audit: Audit, componentId: string): PanelOverfittingWarning[] {
  const faults = latest(currentEvidence(audit).filter((e) => e.condition === "faults" && e.component === componentId));
  const warning = overfittingOf(faults?.estimate as CalibratedFaultEstimate | undefined);
  return warning ? [warning] : [];
}

// Persistent missed fault sites retained across re-audits for roadmap state.
export function persistentMissedFaults(audit: Audit, componentId: string): MissedFaultSite[] {
  const faults = latest(currentEvidence(audit).filter((e) => e.condition === "faults" && e.component === componentId));
  const est = faults?.estimate as CalibratedFaultEstimate | undefined;
  if (est?.persistentMissed) return est.persistentMissed;
  const mine = audit.mutants.filter((m) => m.component === componentId);
  return missedSitesFromMutants(mine, audit.id);
}

// Sentinel-verified source-file reach for a component's fault check.
export function faultReachOf(audit: Audit, componentId: string, allSourceFiles?: readonly string[]): SourceFileReach | null {
  const faults = latest(currentEvidence(audit).filter((e) => e.condition === "faults" && e.component === componentId));
  const est = faults?.estimate as CalibratedFaultEstimate | undefined;
  if (est?.reach) return est.reach;
  const mine = audit.mutants.filter((m) => m.component === componentId && Boolean(m.file));
  if (mine.length === 0 && !allSourceFiles?.length) return null;
  return sourceFileReach(allSourceFiles ?? [], mine);
}

// A test command whose result ran with the network cut: met where the network was cut, blocked where
// this machine couldn't cut it.
function cutPart(audit: Audit, ev: Evidence): CondDetail {
  if (ev.where === "container") return { state: "met", reason: "passed with the network cut", evidence: [ev.id] };
  if (ev.where === "disposable_vm" && audit.environment.proofEnv?.network === "cut") return { state: "met", reason: "passed with the network cut", evidence: [ev.id] };
  if (ev.where === "disposable_vm") return { state: "blocked", reason: "the tests ran with the network on, because this VM couldn't cut it, so whether they pass without it is unproven here", evidence: [ev.id] };
  return { state: "blocked", reason: "the tests ran on this machine with its network on; a clean container, or a VM that can cut its network, shows whether they pass without it", evidence: [ev.id] };
}

// How one test command passed. A pass only with the network on fails the condition only when one
// more run with it cut failed again: one flaky failure with the network cut never blames the repo,
// and a fetch from a package registry is the install's gap, not the tests'.
function offlinePart(audit: Audit, rubric: Rubric, evs: Evidence[], cmd: Audit["contract"][number]): CondDetail {
  const ev = commandEvidence(evs, cmd.id, true)!;
  if (ev.network !== "on") return cutPart(audit, ev);
  const rows = audit.evidence.filter((e) => e.contractId === cmd.id && replayed(e));
  const first = rows.find((e) => e.network !== "on" && e.result === "fail");
  const ids = (...xs: (Evidence | undefined)[]) => xs.filter((x): x is Evidence => Boolean(x)).map((x) => x.id);
  if (rows.some((e) => e.network === "on" && e.result === "fail")) {
    return { state: "unknown", reason: `${UNDETERMINED}the tests failed with the network cut and passed only on a second try with it on, so they are flaky, and whether they need the network is still open`, evidence: ids(first, ev) };
  }
  const from = first?.diagnosis?.fetchFrom;
  if (from) return { state: "unknown", reason: `${UNDETERMINED}the test run fetched a dependency or plugin from ${from} with the network cut, which is a gap in the install rather than tests that need the network; an install that fetches everything the tests use would settle it`, evidence: ids(first, ev) };
  const conf = latest(audit.evidence.filter((e) => e.condition === "clean.offline" && e.component === cmd.component && e.command === cmd.command && e.cwd === cmd.cwd));
  const cv = conf ? verdictOf(conf, rubric) : null;
  const confFrom = conf && conf.result !== "pass" ? conf.diagnosis?.fetchFrom : undefined;
  if (confFrom) return { state: "unknown", reason: `${UNDETERMINED}the second run with the network cut tried to fetch a dependency, plugin or toolchain from ${confFrom}, which is a gap in what the install left in place rather than tests that need the network; an install that fetches everything the tests use would settle it`, evidence: ids(first, ev, conf) };
  if (conf && cv === "repo_fault") {
    const fromConf = conf.attribution?.grounds?.find((g): g is Extract<Ground, { kind: "experiment" }> => g.kind === "experiment" && g.changed === "network" && Boolean(g.runs?.length));
    const runs = fromConf?.runs ?? [
      { network: "cut" as const, result: "fail" as const, ...(first?.diagnosis ? { cause: first.diagnosis.cause } : {}) },
      { network: "on" as const, result: "pass" as const },
      { network: "cut" as const, result: "fail" as const, ...(conf.diagnosis ? { cause: conf.diagnosis.cause } : {}) },
    ];
    return { state: "not_met", reason: "the tests pass only with the network on: they failed with it cut, passed with it on, and failed again with it cut", evidence: ids(first, ev, conf), grounds: [{ kind: "experiment", changed: "network", control: ev.id, runs, evidence: ids(first, ev, conf) }] };
  }
  if (conf && cv === "blocked") return { state: "blocked", reason: `the second run with the network cut was blocked on this machine (${blockedBy(conf)}), so whether the tests need the network is unproven here`, evidence: ids(first, ev, conf) };
  if (conf?.result === "pass") return { state: "unknown", reason: `${UNDETERMINED}the tests failed once with the network cut and passed on a second run with it cut, so that failure was flaky rather than a need for the network`, evidence: ids(first, ev, conf) };
  return { state: "unknown", reason: `${UNDETERMINED}the tests passed with the network on after failing with it cut, and the second run with it cut that would settle whether they need it didn't run`, evidence: ids(first, ev) };
}

// From 2026-12-beta, Level 2 needs the tests to pass with the network cut. Until the clean test run
// is met there is nothing to read.
function offlineState(audit: Audit, rubric: Rubric, evs: Evidence[], componentId: string, clean: CondDetail): CondDetail {
  if (clean.state === "blocked") return { state: "blocked", reason: "not checked: the clean test run was blocked on this machine", evidence: clean.evidence };
  if (clean.state !== "met") return { state: "unknown", reason: "not checked: the tests haven't passed in a clean environment", evidence: clean.evidence };
  const tests = commandsFor(audit.contract, componentId, "test");
  return allPass(tests.map((c) => offlinePart(audit, rubric, evs, c)), `${tests.length} test commands pass with the network cut`);
}

export function componentStates(audit: Audit, rubric: Rubric, componentId: string): CompStates {
  const evs = currentEvidence(audit);
  const contract = audit.contract;
  const states = {} as CompStates;
  const installVerdict = (e: Evidence) => verdictOf(e, rubric, "bootstrap.cold_replay");
  const isRealFail = (e: Evidence | undefined) => {
    if (!e) return false;
    const v = installVerdict(e);
    return v === "repo_fault" || v === "undetermined";
  };
  const isCleanPass = (e: Evidence | undefined) => Boolean(e && installVerdict(e) === "pass");
  // Pick the decisive install evidence within one scope (repo-wide or component-owned):
  // real failures always fail clean.install (preserving K2), whereas a passing install is never
  // demoted by a sibling `not_run`/`blocked` install entry (e.g. a blocked declared install
  // rescued by a passing fallback frozen install).
  const selectInstall = (list: Evidence[]) => {
    const replayPool = list.filter(replayed);
    const pool = replayPool.length > 0 ? replayPool : list;
    if (pool.length === 0) return undefined;
    const latestByCmd = new Map<string, Evidence>();
    for (const e of pool) latestByCmd.set(e.contractId ?? e.id, e);
    const effective = [...latestByCmd.values()];
    const realFail = latest(effective.filter((e) => isRealFail(e)));
    if (realFail) return realFail;
    const passing = latest(effective.filter((e) => isCleanPass(e)));
    if (passing) return passing;
    return latest(effective);
  };
  const repoInstall = selectInstall(evs.filter((e) => e.kind === "install" && (e.component === "*" || !e.component)));
  const ownInstall = selectInstall(evs.filter((e) => e.kind === "install" && e.component === componentId));
  // Components with their own direct (non-fallback) install are judged solely on their own install
  // so an unrelated repo-wide `*` install (passing or failing for another ecosystem) neither masks
  // nor shadows them. Otherwise, real repo-wide or own failures hold (preserving K2), while a
  // passing install (own or repo-wide fallback) is never demoted by a sibling blocked/not_run row.
  const hasDirectOwnInstall = contract.some((c) => c.kind === "install" && c.component === componentId && !c.fallbackFor);
  const install = hasDirectOwnInstall
    ? ownInstall
    : isRealFail(repoInstall)
      ? repoInstall
      : isRealFail(ownInstall)
        ? ownInstall
        : isCleanPass(ownInstall)
          ? ownInstall
          : isCleanPass(repoInstall)
            ? repoInstall
            : (ownInstall ?? repoInstall);
  states["clean.install"] = fromEvidence(rubric, install, "bootstrap.cold_replay", "the clean install hasn't run");
  const compLang = audit.profile?.components.find((c) => c.id === componentId)?.language;
  const builds = commandsFor(contract, componentId, "build", compLang);
  if (builds.length === 0) {
    states["clean.build"] = { ...states["clean.install"], reason: "no build step; follows the install" };
  } else {
    states["clean.build"] = allPass(builds.map((c) => fromEvidence(rubric, commandEvidence(evs, c.id, true), "bootstrap.cold_replay", "the clean build hasn't run", componentId)), `${builds.length} build commands pass`);
  }
  const tests = commandsFor(contract, componentId, "test", compLang);
  if (tests.length === 0) {
    states["clean.test"] = noTestCommand(audit, rubric, componentId);
  } else {
    states["clean.test"] = allPass(tests.map((c) => fromEvidence(rubric, commandEvidence(evs, c.id, true), "bootstrap.cold_replay", "the clean test run hasn't run", componentId)), `${tests.length} test commands pass`);
  }
  states["clean.offline"] = offlineState(audit, rubric, evs, componentId, states["clean.test"]);
  const cmdKinds = ["build", "lint", "typecheck", "test"] as const;
  const discovered = cmdKinds.flatMap((k) => commandsFor(contract, componentId, k, compLang));
  if (!discovered.some((c) => c.kind === "test")) {
    const base = noTestCommand(audit, rubric, componentId);
    const otherParts = discovered.map((c) => fromEvidence(rubric, commandEvidence(evs, c.id, false), "verify.canonical_interface", `${c.kind} hasn't run`, componentId));
    const otherEv = [...new Set(otherParts.flatMap((p) => p.evidence))];
    const otherFailed = otherParts.filter((p) => p.state === "not_met");
    if (otherFailed.length > 0) {
      const f = otherFailed[0];
      states.commands = {
        ...f,
        reason: [base.reason, ...otherFailed.map((p) => p.reason)].filter(Boolean).join("; "),
        evidence: [...new Set([...base.evidence, ...otherEv])],
        grounds: [...(base.grounds ?? []), ...otherFailed.flatMap((p) => p.grounds ?? [])] as Grounds,
      };
    } else {
      states.commands = { ...base, evidence: [...new Set([...base.evidence, ...otherEv])] };
    }
  } else {
    const parts = discovered.map((c) => fromEvidence(rubric, commandEvidence(evs, c.id, false), "verify.canonical_interface", `${c.kind} hasn't run`, componentId));
    // Canaries are asked of a type-check or lint command only once it passed; a failing or blocked one decides alone.
    const rubricCanary = rubric.canary as RubricCanary | undefined;
    const typechecksMet = parts.filter((_, i) => discovered[i].kind === "typecheck");
    const typeCanary = rubricCanary?.typecheck && typechecksMet.length && typechecksMet.every((p) => p.state === "met") ? canaryPart(rubric, evs, componentId, "typecheck") : null;
    const lintsMet = parts.filter((_, i) => discovered[i].kind === "lint");
    const lintCanary = rubricCanary?.lint && lintsMet.length && lintsMet.every((p) => p.state === "met") ? canaryPart(rubric, evs, componentId, "lint") : null;
    const canaries = [typeCanary, lintCanary].filter((c): c is CondDetail & { exempt?: boolean } => c !== null);
    const caught = (typeCanary ? canaryMetPhrase("typecheck", typeCanary) : "") + (lintCanary ? canaryMetPhrase("lint", lintCanary) : "");
    states.commands = allPass([...parts, ...canaries], `${discovered.length} ${discovered.length === 1 ? "command passes" : "commands pass"}${caught}`, true);
  }
  states.faults = faultsState(rubric, evs, componentId, states["clean.test"]);
  states.lockfile = lockfileState(audit, rubric, componentId);
  for (const sc of SERVICE_L2_CONDS) {
    states[sc] = serviceCheckState(audit, rubric, evs, componentId, sc, states["clean.test"], true);
  }
  for (const ac of API_L3_CONDS) {
    states[ac] = serviceCheckState(audit, rubric, evs, componentId, ac, states["clean.test"], false);
  }
  states.held_out = heldOutState(audit, rubric, evs, componentId);
  const repo = repoStates(audit, rubric);
  states.instructions = repo.instructions;
  states.safety = repo.safety;
  states.toolchain = repo.toolchain;
  states["safety.blast_radius"] = repo["safety.blast_radius"];
  states.ci_at_head = repo.ci_at_head;
  states.revert_rate = repo.revert_rate;
  states.isolation = repo.isolation;
  return states;
}

function archetypeOf(audit: Audit, componentId: string): "library" | "cli" | "service" | "app" | "undetermined" | undefined {
  const fromMap = audit.archetypes?.[componentId]?.archetype;
  if (fromMap) return fromMap;
  return audit.profile?.components.find((c) => c.id === componentId)?.archetype;
}

function serviceCheckState(
  audit: Audit,
  rubric: Rubric,
  evs: Evidence[],
  componentId: string,
  checkId: AuditServiceCheckRecord["checkId"],
  cleanTest: CondDetail,
  isLevel2: boolean,
): CondDetail {
  const ev = latest(evs.filter((e) => (e.condition === checkId || e.checkId === checkId) && e.component === componentId));
  const structured = audit.serviceChecks?.[componentId]?.find((r) => r.checkId === checkId);
  if (structured) {
    const j = judgeServiceCheck(structured);
    const evIds = ev ? [ev.id] : [];
    switch (j.verdict) {
      case "pass":
        return { state: "met", reason: j.reason, evidence: evIds };
      case "repo_fault":
        return failCond(j.reason, evIds, staticGround(componentId, checkId));
      case "blocked":
        return { state: "blocked", reason: j.reason, evidence: evIds };
      case "undetermined":
      case "inconclusive":
      case "not_run":
        return { state: "unknown", reason: j.reason, evidence: evIds };
      default: {
        const never: never = j.verdict;
        throw new Error(`unknown verdict ${String(never)}`);
      }
    }
  }
  if (ev) {
    if (ev.exempt) return { state: "met", reason: ev.summary || `exempt: ${ev.exempt}`, evidence: [ev.id] };
    return fromEvidence(rubric, ev, checkId, `${checkId} hasn't run`, componentId);
  }
  const archetype = archetypeOf(audit, componentId);
  if (!archetype) {
    if (!rubric.serviceGates) {
      return { state: "met", reason: `exempt: library_component (${componentId} is a pure library)`, evidence: [] };
    }
    return isLevel2
      ? {
          state: "unknown",
          reason: `${UNDETERMINED}${componentId} has no classified archetype; run readiness scan or declare components.${componentId}.archetype in .agent-readiness/policy.json`,
          evidence: [],
        }
      : {
          state: "not_measured",
          reason: `${componentId} has no classified archetype; run readiness scan or declare components.${componentId}.archetype in .agent-readiness/policy.json`,
          evidence: [],
        };
  }
  switch (archetype) {
    case "service":
    case "app":
      if (isLevel2 && cleanTest.state === "blocked") {
        return { state: "blocked", reason: "not checked: the clean test run was blocked on this machine", evidence: cleanTest.evidence };
      }
      return isLevel2
        ? { state: "unknown", reason: `${checkId} hasn't run for ${archetype} component ${componentId}`, evidence: [] }
        : { state: "not_measured", reason: `${checkId} hasn't been verified for ${archetype} component ${componentId}`, evidence: [] };
    case "undetermined":
      return isLevel2
        ? {
            state: "unknown",
            reason: `${UNDETERMINED}${componentId} has an undetermined archetype; declare components.${componentId}.archetype in .agent-readiness/policy.json`,
            evidence: [],
          }
        : {
            state: "not_measured",
            reason: `${componentId} has an undetermined archetype; declare components.${componentId}.archetype in .agent-readiness/policy.json`,
            evidence: [],
          };
    case "cli":
      return { state: "met", reason: `${componentId} is a CLI component (exempt from ${checkId})`, evidence: [] };
    case "library":
      return { state: "met", reason: `exempt: library_component (${componentId} is a pure library)`, evidence: [] };
    default: {
      const never: never = archetype;
      throw new Error(`unknown archetype ${String(never)}`);
    }
  }
}

function heldOutState(audit: Audit, rubric: Rubric, evs: Evidence[], componentId: string): CondDetail {
  const comp = audit.heldOut?.components.find((c) => c.component === componentId);
  if (comp?.q6) {
    switch (comp.q6.verdict) {
      case "met":
        return { state: "met", reason: `held-out Q6 met across ${comp.q6.evaluatedTasks} evaluated tasks`, evidence: [] };
      case "not_met":
        return failCond(comp.q6.reasons.join("; ") || "held-out Q6 failed", [], staticGround(componentId, "held_out"));
      case "blocked":
        return { state: "blocked", reason: comp.q6.reasons.join("; ") || comp.reason, evidence: [] };
      case "not_measured":
        return { state: "not_measured", reason: comp.q6.reasons.join("; ") || comp.reason, evidence: [] };
      default: {
        const never: never = comp.q6.verdict;
        throw new Error(`unknown Q6 verdict ${String(never)}`);
      }
    }
  }
  const ev = latest(evs.filter((e) => (e.condition === "held_out" || e.checkId === "verify.held_out_changes") && e.component === componentId));
  if (ev) return fromEvidence(rubric, ev, "verify.held_out_changes", "held-out Q6 hasn't run", componentId);
  if (comp && audit.heldOut?.scored === false) {
    return { state: "not_measured", reason: "held-out check ran in unscored mode; Level 3 requires scored Q6 (>= 10 tasks)", evidence: [] };
  }
  return { state: "not_measured", reason: "held-out Q6 real-change verification hasn't been measured", evidence: [] };
}

// The component's own lockfile row. An audit replayed before the condition was per component has
// one row for the repo, `*`, which then stands for every component.
function lockfileState(audit: Audit, rubric: Rubric, componentId: string): CondDetail {
  const rows = currentEvidence(audit).filter((e) => e.condition === "lockfile");
  const own = rows.filter((e) => e.component === componentId);
  return fromEvidence(rubric, latest(own.length ? own : rows.filter((e) => e.component === "*")), "bootstrap.cold_replay", "the frozen install hasn't run");
}

// Says what was checked and what wasn't run, so a list of skipped commands never reads as verified.
function instructionsMetReason(items: Audit["instructions"]): string {
  if (items.length === 0) return "no agent instructions to check";
  const skippedItems = items.filter((i) => i.result === "not_run" && i.category === "skipped");
  const skippedNoAssessed = skippedItems.filter((i) => i.rule === "no-assessed-component").length;
  const skippedOther = skippedItems.length - skippedNoAssessed;
  const notRunItems = items.filter((i) => i.result === "not_run" && i.category !== "skipped");
  const notRunInstall = notRunItems.filter((i) => i.rule === "replay-install").length;
  const notRunBudget = notRunItems.filter((i) => i.rule === "replay-budget").length;
  const notRunNoAssessed = notRunItems.filter((i) => i.rule === "no-assessed-component").length + skippedNoAssessed;
  const notRunInconclusive = notRunItems.filter((i) => i.category === "replay" && i.rule !== "replay-install" && i.rule !== "replay-budget" && i.rule !== "no-assessed-component").length;
  const notRunAccessOrRisky = notRunItems.length - notRunInstall - notRunBudget - (notRunNoAssessed - skippedNoAssessed) - notRunInconclusive;
  const checked = items.filter((i) => i.result === "pass").length;
  if (notRunItems.length + skippedItems.length === 0 && checked === items.length) return `${items.length} instruction items check out`;
  const why = [
    notRunInstall ? `${notRunInstall} ${notRunInstall === 1 ? "wasn't" : "weren't"} run because the install didn't finish` : "",
    notRunBudget ? `${notRunBudget} ${notRunBudget === 1 ? "wasn't" : "weren't"} run because the time budget ran out` : "",
    notRunNoAssessed ? `${notRunNoAssessed} ${notRunNoAssessed === 1 ? "wasn't" : "weren't"} run because no component could be assessed` : "",
    notRunInconclusive ? `${notRunInconclusive} ${notRunInconclusive === 1 ? "ran" : "ran"} with an inconclusive or non-passing result` : "",
    notRunAccessOrRisky ? `${notRunAccessOrRisky} ${notRunAccessOrRisky === 1 ? "wasn't run because it needs access, runs long or is risky" : "weren't run because they need access, run long or are risky"}` : "",
    skippedOther ? `${skippedOther} ${skippedOther === 1 ? "was" : "were"} skipped as vendored-skill, placeholder, interactive or package-adding commands` : "",
  ].filter(Boolean).join("; ");
  return why ? `${checked} of ${items.length} instruction items check out; ${why}` : `${checked} of ${items.length} instruction items check out`;
}

// Secret-like values in shipped code a reviewer must fix or waive. They hold Level 2 but never
// block: a blocking finding the truth calls false is a critical event in the holdout.
export function heldForReview(audit: Audit): Audit["safety"] {
  return audit.safety.filter((s) => s.review && !s.blocking && !s.waived);
}

// "No findings" says what was looked at, so it never reads as a guarantee the scan didn't make.
function safetyCoverage(audit: Audit): string {
  const secrets = audit.profile?.scope?.secrets;
  const read = secrets ? (secrets.read ?? secrets.scanned) : undefined;
  const over = read === undefined ? "" : ` from ${SECRET_PATTERN_COUNT} secret patterns over ${read} ${read === 1 ? "file" : "files"}`;
  return `no blocking safety findings${over}${listedForReview(audit)}`;
}

function listedForReview(audit: Audit): string {
  const listed = audit.safety.filter((s) => !s.blocking).length;
  return listed ? `; ${listed} ${listed === 1 ? "item" : "items"} listed for review` : "";
}

// Finding nothing in files the secret scan never read is undetermined, not met: a scan that read no
// file, for any reason, or one the time bound stopped before its last file. Null when it reached
// every file and read at least one, or when the audit records no scope.
export function secretScanShort(audit: Audit): string | null {
  const scope = audit.profile?.scope;
  if (!scope) return null;
  const { scanned, total } = scope.secrets;
  const read = scope.secrets.read ?? scanned;
  const n = (x: number) => x.toLocaleString("en-US");
  const bound = `before the scan's ${scope.boundMinutes}-minute bound`;
  if (total === 0) return "the secret scan had no files to read";
  if (scanned < total) {
    if (read === 0) return `the secret scan read none of the ${n(total)} files ${bound} (--budget-scan)`;
    return `no blocking safety findings in the ${n(scanned)} of ${n(total)} files the secret scan read ${bound}; the other ${n(total - scanned)} weren't read (--budget-scan)`;
  }
  if (read === 0) return `the secret scan read none of the ${n(total)} ${total === 1 ? "file" : "files"}: ${total === 1 ? "it was" : "each was"} a lockfile, a binary file or the skill's own`;
  return null;
}

const ROOT_AGENT_FILE = /^(?:AGENTS\.md|CLAUDE\.md|\.cursorrules)$|^\.(?:cursor|claude|agents|github)\//;

function activeComponentIds(rubric: Rubric, profile: Profile): Set<string> {
  const assessed = profile.components.filter((c) => c.assessed);
  const threshold = rubric.repoLevel.activeShare;
  const active = new Set(assessed.filter((c) => c.changeShare >= threshold).map((c) => c.id));
  if (active.size === 0 && assessed.length > 0) {
    const top = [...assessed].sort((a, b) => b.changeShare - a.changeShare)[0];
    active.add(top.id);
  }
  return active;
}

// Repo-root agent files always gate; nested agent files (such as `packages/foo/AGENTS.md`) gate
// only when they belong to an active assessed component.
export function inActiveInstructionScope(source: string, rubric: Rubric, profile?: Profile | null): boolean {
  if (ROOT_AGENT_FILE.test(source)) return true;
  if (!profile || profile.components.length === 0) return true;
  const active = activeComponentIds(rubric, profile);
  const specific = profile.components
    .filter((c) => c.path !== "." && (source === c.path || source.startsWith(`${c.path}/`)))
    .sort((a, b) => b.path.length - a.path.length)[0];
  if (specific) return specific.assessed && active.has(specific.id);
  const satellite = profile.satellites.find((s) => s.path !== "." && (source === s.path || source.startsWith(`${s.path}/`)));
  if (satellite) return false;
  const excludedUnit = (profile.units ?? []).find((u) => u.path !== "." && u.placement !== "component" && u.placement !== "member" && (source === u.path || source.startsWith(`${u.path}/`)));
  if (excludedUnit) return false;
  const rootComp = profile.components.find((c) => c.path === ".");
  if (rootComp) return rootComp.assessed && active.has(rootComp.id);
  return true;
}

// From 2026-12-beta only an item in a file written for agents can hold Level 2: README and
// CONTRIBUTING items are listed for the reader and don't gate. Under "agent_commands" a path
// anywhere is listed too; under "agent_commands_and_paths" a path in an agent file gates. The scan
// takes paths only from code spans and links (static.ts), never from prose. Nested agent files
// outside active assessed components are listed without gating Level 2.
export function gatingInstruction(rubric: Rubric, item: Audit["instructions"][number], profile?: Profile | null): boolean {
  const severity = rubric.severities?.instructions;
  switch (severity) {
    case undefined:
      return true;
    case "agent_commands":
      return item.kind === "command" && agentFacing(item.source) && inActiveInstructionScope(item.source, rubric, profile);
    case "agent_commands_and_paths":
      return agentFacing(item.source) && inActiveInstructionScope(item.source, rubric, profile);
    default: {
      const never: never = severity;
      throw new Error(`unknown instruction severity ${String(never)}`);
    }
  }
}

function pathsGate(rubric: Rubric): boolean {
  return rubric.severities?.instructions === "agent_commands_and_paths";
}

// A wrong instruction rests on the lookup in the committed tree, or on the replay that ran it.
function instructionGround(audit: Audit, rubric: Rubric, i: Audit["instructions"][number]): Ground {
  const ev = i.evidenceId ? audit.evidence.find((e) => e.id === i.evidenceId) : undefined;
  if (ev && ev.where !== "static" && ev.result === "fail") return groundsOf(ev, rubric)[0];
  return { kind: "static_fact", at: `${i.source}:${i.line}`, rule: i.rule ?? "instruction" };
}

// An instruction that ran and failed for a reason the audit can't pin on the repo, as the reason.
function unprovenInstruction(pending: Audit["instructions"]): string | null {
  const i = pending.find((x) => x.evidenceId && x.reason?.startsWith("not proven"));
  return i ? `${UNDETERMINED}${i.source}:${i.line} \`${i.text}\` is ${i.reason!}${pending.length > 1 ? `; ${pending.length - 1} more instruction ${pending.length === 2 ? "command hasn't" : "commands haven't"} been shown right or wrong` : ""}` : null;
}

export function repoStates(
  audit: Audit,
  rubric: Rubric,
): Record<"instructions" | "safety" | "toolchain" | "safety.blast_radius" | "ci_at_head" | "revert_rate" | "isolation", CondDetail> {
  const evs = currentEvidence(audit);
  const items = audit.instructions;
  const gating = items.filter((i) => gatingInstruction(rubric, i, audit.profile));
  const failed = gating.filter((i) => i.result === "fail");
  const listed = items.filter((i) => i.result === "fail" && !gatingInstruction(rubric, i, audit.profile));
  const pending = gating.filter((i) => i.result === "not_run" && i.category === "replay");
  const installSkipped = items.filter((i) => i.result === "not_run" && i.rule === "replay-install");
  const replayedCmdPassed = items.some((i) => i.kind === "command" && i.result === "pass" && i.rule !== "install-static");
  const insEvidence = items.map((i) => i.evidenceId).filter((x): x is string => Boolean(x));
  const noun = failed.some((i) => i.kind === "path") ? (failed.length === 1 ? "item is" : "items are") : failed.length === 1 ? "command is" : "commands are";
  const listedWhere = pathsGate(rubric) ? "the README or contributor guide" : "the README, contributor guide or a path";
  const instructions: CondDetail =
    failed.length > 0
      ? { state: "not_met", grounds: failed.map((i) => instructionGround(audit, rubric, i)) as Grounds, reason: listed.length || gating.length < items.length ? `${failed.length} agent instruction ${noun} wrong` : `${failed.length} of ${items.length} instruction items are wrong`, evidence: insEvidence }
      : pending.length > 0 && pending.every((i) => i.blocked)
        ? { state: "blocked", reason: `${pending.length} instruction commands couldn't be replayed: ${pending[0].blocked}`, evidence: insEvidence }
        : pending.length > 0
          ? { state: "unknown", reason: unprovenInstruction(pending) ?? `${pending.length} instruction commands haven't been run`, evidence: insEvidence }
          : installSkipped.length > 0 && !replayedCmdPassed
            ? installSkipped.every((i) => i.blocked)
              ? { state: "blocked", reason: `${installSkipped.length} instruction ${installSkipped.length === 1 ? "command" : "commands"} couldn't be replayed: ${installSkipped[0].blocked}`, evidence: insEvidence }
              : { state: "unknown", reason: `0 of ${installSkipped.length} runnable instruction ${installSkipped.length === 1 ? "command" : "commands"} replayed because the install failed`, evidence: insEvidence }
            : { state: "met", reason: instructionsMetReason(items) + (listed.length ? `; ${listed.length} wrong ${listed.length === 1 ? "item" : "items"} in ${listedWhere} ${listed.length === 1 ? "is" : "are"} listed and ${listed.length === 1 ? "doesn't" : "don't"} gate` : ""), evidence: insEvidence };
  const blocking = audit.safety.filter((s) => s.blocking);
  const held = heldForReview(audit);
  const short = secretScanShort(audit);
  const safety: CondDetail =
    blocking.length > 0
      ? { state: "not_met", reason: blocking.map((b) => b.detail).join("; "), evidence: [], grounds: blocking.map(findingGround) as Grounds }
      : held.length > 0
        ? { state: "not_met", reason: `${held.length} ${held.length === 1 ? "value needs" : "values need"} review: fix or waive ${held.length === 1 ? "it" : "each"} (${held.slice(0, 3).map((s) => `${s.file}:${s.line}${s.name ? ` ${s.name}` : ""}`).join(", ")}${held.length > 3 ? `, and ${held.length - 3} more` : ""})`, evidence: [], grounds: held.map(findingGround) as Grounds }
        : short
          ? { state: "unknown", reason: `${attributes(rubric) ? UNDETERMINED : ""}${short}${listedForReview(audit)}`, evidence: [] }
          : { state: "met", reason: safetyCoverage(audit), evidence: [] };
  const tc = audit.profile?.toolchain;
  const toolchain: CondDetail = !tc ? { state: "unknown", reason: "not scanned", evidence: [] } : tc.pinned ? { state: "met", reason: `pinned in ${tc.files.join(", ")}`, evidence: [] } : { state: "not_met", reason: `missing ${tc.missing.join(" and ")}`, evidence: [], grounds: staticGround("the toolchain files the scan reads", "toolchain-pin") };

  // safety.blast_radius (rubric 2027-01 Level 3)
  let blastRadius: CondDetail;
  if (audit.blastRadius) {
    switch (audit.blastRadius.outcome) {
      case "pass":
        blastRadius = { state: "met", reason: audit.blastRadius.summary, evidence: [] };
        break;
      case "not_met": {
        const grounds = (audit.blastRadius.issues?.length
          ? audit.blastRadius.issues.map((iss) => ({ kind: "static_fact" as const, at: iss.file, rule: `blast-radius:${iss.area}` }))
          : staticGround(".", "safety.blast_radius")) as Grounds;
        blastRadius = failCond(audit.blastRadius.summary, [], grounds);
        break;
      }
      case "unknown":
        blastRadius = { state: "not_measured", reason: audit.blastRadius.summary, evidence: [] };
        break;
      default: {
        const never: never = audit.blastRadius.outcome;
        throw new Error(`unknown blast radius outcome ${String(never)}`);
      }
    }
  } else {
    const brEv = latest(evs.filter((e) => e.condition === "safety.blast_radius" || e.checkId === "safety.blast_radius"));
    blastRadius = brEv
      ? fromEvidence(rubric, brEv, "safety.blast_radius", "blast-radius controls haven't been verified")
      : { state: "not_measured", reason: "blast-radius controls (branch protection, CODEOWNERS, minimal CI permissions/OIDC) haven't been verified", evidence: [] };
  }

  // ci_at_head (rubric 2027-01 Level 3)
  let ciAtHead: CondDetail;
  if (audit.ciAtHead) {
    if (audit.ciAtHead.verified && audit.ciAtHead.parity === "aligned" && audit.ciAtHead.ciStatus === "pass") {
      ciAtHead = { state: "met", reason: audit.ciAtHead.detail, evidence: [] };
    } else if (audit.ciAtHead.parity === "local_pass_ci_fail" || audit.ciAtHead.parity === "local_fail_ci_pass" || audit.ciAtHead.ciStatus === "failed") {
      ciAtHead = failCond(audit.ciAtHead.detail, [], staticGround(audit.ciAtHead.commit, "ci-at-head"));
    } else {
      ciAtHead = { state: "not_measured", reason: audit.ciAtHead.detail, evidence: [] };
    }
  } else {
    const ciEv = latest(evs.filter((e) => e.condition === "ci_at_head" || e.checkId === "verify.ci_parity"));
    ciAtHead = ciEv
      ? fromEvidence(rubric, ciEv, "verify.ci_parity", "CI-at-HEAD parity hasn't been verified")
      : { state: "not_measured", reason: "CI-at-HEAD parity hasn't been verified", evidence: [] };
  }

  // revert_rate (rubric 2027-01 Level 3 14-day revert ceiling)
  let revertRate: CondDetail;
  const maxRevert = rubric.level3.maxRevertRate ?? 0.05;
  const revertDays = rubric.level3.revertWindowDays ?? rubric.outcomes.revertDays ?? 14;
  if (audit.outcomes?.reverts?.unavailable) {
    revertRate = { state: "not_measured", reason: audit.outcomes.reverts.unavailable, evidence: [] };
  } else if (audit.outcomes?.agent && audit.outcomes.agent.revertKnown !== undefined && audit.outcomes.agent.revertKnown > 0) {
    const rev = audit.outcomes.agent.reverted ?? 0;
    const known = audit.outcomes.agent.revertKnown;
    const r = rev / known;
    revertRate =
      r <= maxRevert
        ? { state: "met", reason: `${revertDays}-day revert rate ${Math.round(r * 100)}% (${rev} of ${known}) is within the ${Math.round(maxRevert * 100)}% ceiling`, evidence: [] }
        : failCond(`${revertDays}-day agent PR revert rate ${Math.round(r * 100)}% (${rev} of ${known}) exceeds ceiling ${Math.round(maxRevert * 100)}%`, [], staticGround("outcomes", "revert-rate"));
  } else {
    revertRate = { state: "not_measured", reason: `${revertDays}-day agent PR revert rate hasn't been measured`, evidence: [] };
  }

  // isolation (rubric 2027-01 Level 4 worktree & port isolation)
  const isoSig = audit.signals?.find((s) => s.id === "isolation");
  const isolation: CondDetail =
    isoSig?.found === true
      ? { state: "met", reason: isoSig.detail, evidence: [] }
      : isoSig?.found === false
        ? failCond(isoSig.detail, [], staticGround(".", "isolation"))
        : { state: "not_measured", reason: isoSig?.detail ?? "worktree and port isolation hasn't been checked", evidence: [] };

  return { instructions, safety, toolchain, "safety.blast_radius": blastRadius, ci_at_head: ciAtHead, revert_rate: revertRate, isolation };
}

// failed counts the repo's failures only; a failure blocked on this machine or undetermined has its own count.
export interface CheckCounts {
  passed: number;
  failed: number;
  blocked?: number;
  undetermined?: number;
  notRun: number;
  // Instruction items skipped on purpose (vendored-skill, placeholder, interactive or package-adding
  // commands); never also counted as not run.
  skipped?: number;
}

export function checkCounts(audit: Audit, rubric: Rubric, checkId: string): CheckCounts {
  if (checkId === "context.instructions_verified") {
    const items = audit.instructions;
    const skipped = items.filter((i) => i.result === "not_run" && i.category === "skipped").length;
    return { passed: items.filter((i) => i.result === "pass").length, failed: items.filter((i) => i.result === "fail").length, notRun: items.filter((i) => i.result === "not_run").length - skipped, skipped };
  }
  if (checkId === "safety.execution_boundary") {
    const failed = audit.safety.filter((s) => s.blocking).length + heldForReview(audit).length;
    const short = failed === 0 && secretScanShort(audit) !== null;
    return { passed: failed === 0 && !short ? 1 : 0, failed, notRun: short ? 1 : 0 };
  }
  const latestByKey = new Map<string, Evidence>();
  for (const e of currentEvidence(audit).filter((x) => x.checkId === checkId)) latestByKey.set(`${e.contractId ?? e.condition ?? e.id}:${e.component ?? ""}`, e);
  if (latestByKey.size > 0) {
    const rows = [...latestByKey.values()];
    const skipped = rows.filter((e) => Boolean(e.exempt)).length;
    const base = countVerdicts(rows.filter((e) => !e.exempt), rubric);
    return skipped > 0 ? { ...base, skipped } : base;
  }
  // Fallback for 2027-01 checks whose structured records live on audit.serviceChecks /
  // audit.blastRadius / audit.ciParity / audit.heldOut even when no per-check Evidence row exists.
  if (checkId === "safety.blast_radius" && audit.blastRadius) {
    const o = audit.blastRadius.outcome;
    return { passed: o === "pass" ? 1 : 0, failed: o === "not_met" ? 1 : 0, notRun: o === "unknown" ? 1 : 0 };
  }
  if (checkId === "verify.ci_parity") {
    const ciEvs = currentEvidence(audit).filter((x) => x.checkId === "verify.ci_parity" || x.condition === "ci_at_head");
    if (ciEvs.length > 0) return countVerdicts(ciEvs, rubric);
  }
  if (checkId === "verify.held_out_changes" && audit.heldOut) {
    const comps = audit.heldOut.components ?? [];
    if (comps.length > 0) {
      let passed = 0;
      let failed = 0;
      let notRun = 0;
      for (const h of comps) {
        if (h.q6?.verdict === "met" || (!h.q6 && h.state === "measured")) passed++;
        else if (h.q6?.verdict === "not_met") failed++;
        else notRun++;
      }
      return { passed, failed, notRun };
    }
  }
  if (
    checkId === "service.emulated_deps" ||
    checkId === "service.offline_stubs" ||
    checkId === "service.boot_smoke" ||
    checkId === "service.migrations_and_contracts" ||
    checkId === "api.external_fidelity" ||
    checkId === "api.breaking_diff"
  ) {
    const assessed = (audit.profile?.components ?? []).filter((c) => c.assessed);
    let passed = 0;
    let failed = 0;
    let notRun = 0;
    let skipped = 0;
    for (const c of assessed) {
      const rec = (audit.serviceChecks?.[c.id] ?? []).find((r) => r.checkId === checkId);
      if (!rec) continue;
      if (rec.outcome === "pass") passed++;
      else if (rec.outcome === "exempt") skipped++;
      else if (rec.outcome === "not_met") failed++;
      else notRun++;
    }
    if (passed + failed + notRun + skipped > 0) return { passed, failed, notRun, ...(skipped ? { skipped } : {}) };
  }
  return countVerdicts([], rubric);
}

export const ALL_COMPONENT_CONDS = COMPONENT_CONDS;
export const ALL_REPO_CONDS = REPO_CONDS;
