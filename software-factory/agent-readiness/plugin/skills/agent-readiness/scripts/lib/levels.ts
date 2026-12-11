import type { BlastRadiusReport } from "./blast-radius.ts";
import type { CiAtHeadGround } from "./gh.ts";
import type { HeldOutQ6Thresholds, HeldOutQ6Verdict } from "./heldout.ts";
import { evaluateLevel4Outcomes, verifySealedTeamTargets } from "./outcomes.ts";
import type { Level4EvaluationInput, Level4OutcomeEvaluation, Level4Thresholds, RevertRateGate, SealedTeamTargets } from "./outcomes.ts";
import type { Rubric } from "./rubric.ts";
import type { CompStates } from "./score.ts";
import type { Level4LedgerAnchor, WeeklyRecheckStatus } from "./session.ts";
import type {
  AuditBlastRadiusRecord,
  AuditCiAtHeadRecord,
  AuditLedgerAnchorRecord,
  AuditLevel4OutcomeRecord,
  AuditWeeklyRecheckRecord,
  Component,
  CondId,
  CondState,
  HistoryLine,
  Level,
  OutcomeStats,
  Profile,
  ScenarioId,
  ScenarioSpec,
  Targets,
} from "./types.ts";

export interface LevelResult {
  level: Level;
  couldBe: Level | null;
  missing: CondId[];
  unknown: CondId[];
  // Unproven on this machine: no Level 1 condition failed, and every one left was blocked here. A
  // result of its own, not Level 0: `level` stays 0 only so a rollup can take the minimum.
  unproven?: boolean;
  // Undetermined (from 2026-12-beta): no Level 1 condition failed for a reason in the repo, and the
  // audit couldn't decide one that wasn't blocked here. Not Level 0 either; one fact settles it.
  undetermined?: boolean;
}

export interface ComponentLevelOptions {
  archetype?: Component["archetype"];
  exempt?: Component["exempt"];
}

type StateMap = Partial<Record<CondId, CondState>>;

export function statesOf(detail: CompStates): StateMap {
  const out: StateMap = {};
  for (const [k, v] of Object.entries(detail)) out[k as CondId] = v.state;
  return out;
}

// Not measured is open like unknown, but never blocked, so it can't make a level unproven.
function evaluate(conds: CondId[], states: StateMap): { met: boolean; missing: CondId[]; unknown: CondId[]; blocked: boolean } {
  const missing = conds.filter((c) => states[c] === "not_met");
  const unknown = conds.filter((c) => {
    const s = states[c] ?? "unknown";
    return s === "unknown" || s === "blocked" || s === "not_measured";
  });
  return { met: missing.length === 0 && unknown.length === 0, missing, unknown, blocked: unknown.length > 0 && unknown.every((c) => states[c] === "blocked") };
}

// Under rubric 2027-01 (D3=A), pure libraries (`exempt: "library_component"`) and CLIs are exempt
// from the service runtime Level 2 gates unless a gate explicitly failed in `states`.
function effectiveLevel2Conditions(rubric: Rubric, base: CondId[], states: StateMap, opts?: ComponentLevelOptions): CondId[] {
  const sg = rubric.serviceGates;
  if (!sg || !opts?.archetype) return base;
  const archetype = opts.archetype;
  if (archetype === "library" || archetype === "cli") {
    if (sg.exemptArchetypes.includes(archetype)) {
      const gated = new Set(sg.conditions);
      return base.filter((c) => !gated.has(c) || states[c] === "not_met");
    }
  }
  return base;
}

// The standard level by default; a scenario swaps in its own Level 2 bar.
export function componentLevel(rubric: Rubric, states: StateMap, scenarioId?: ScenarioId, opts?: ComponentLevelOptions): LevelResult {
  const baseLevel2 = scenarioId ? rubric.scenarios.find((a) => a.id === scenarioId)!.level2 : rubric.level2;
  const level2 = effectiveLevel2Conditions(rubric, baseLevel2, states, opts);
  const l1 = evaluate(rubric.level1, states);
  if (!l1.met) {
    const unproven = l1.missing.length === 0 && l1.blocked;
    const undetermined = rubric.attribution?.level0 === "attributed" && l1.missing.length === 0 && !l1.blocked;
    return { level: 0, couldBe: l1.missing.length === 0 ? 1 : null, missing: l1.missing, unknown: l1.unknown, ...(unproven ? { unproven } : {}), ...(undetermined ? { undetermined } : {}) };
  }
  const l2 = evaluate(level2, states);
  if (!l2.met) return { level: 1, couldBe: l2.missing.length === 0 ? 2 : null, missing: l2.missing, unknown: l2.unknown };
  return { level: 2, couldBe: null, missing: [], unknown: [] };
}

// Which scenarios apply to a component, in rubric order.
export function scenariosFor(rubric: Rubric, specs: ScenarioSpec[], componentId: string): ScenarioId[] {
  const ids = new Set(specs.filter((s) => s.components.includes("*") || s.components.includes(componentId)).map((s) => s.id));
  return rubric.scenarios.filter((s) => ids.has(s.id)).map((s) => s.id);
}

export function activeComponents(rubric: Rubric, components: Component[], previous: HistoryLine[]): Set<string> {
  const threshold = rubric.repoLevel.activeShare;
  const prev = previous.filter((h) => h.kind === "audit" && !h.noLevel);
  const last = prev[prev.length - 1];
  const active = new Set<string>();
  for (const c of components.filter((x) => x.assessed)) {
    const nowAbove = c.changeShare >= threshold;
    // A component the last audit never saw has no earlier share to wait for.
    if (!last || (rubric.repoLevel.newComponentsJoin && !(c.id in last.shares))) {
      if (nowAbove) active.add(c.id);
      continue;
    }
    const wasActive = last.active.includes(c.id);
    const lastAbove = (last.shares[c.id] ?? 0) >= threshold;
    if (wasActive) {
      if (!nowAbove && !lastAbove) continue;
      active.add(c.id);
    } else if (nowAbove && lastAbove) active.add(c.id);
  }
  if (active.size === 0) {
    const top = components.filter((x) => x.assessed).sort((a, b) => b.changeShare - a.changeShare)[0];
    if (top) active.add(top.id);
  }
  return active;
}

// Unproven when every component that sets the minimum is itself unproven; undetermined when each is
// unproven or undetermined and at least one is undetermined, since a rerun alone can't settle that.
export function repoLevel(levels: Map<string, LevelResult>, active: Set<string>): { level: Level; couldBe: Level | null; setBy: string[]; unproven?: boolean; undetermined?: boolean } {
  const rows = [...levels.entries()].filter(([id]) => active.has(id));
  if (rows.length === 0) return { level: 0, couldBe: null, setBy: [] };
  const min = Math.min(...rows.map(([, l]) => l.level)) as Level;
  const setBy = rows.filter(([, l]) => l.level === min).map(([id]) => id);
  const couldBe = rows.filter(([, l]) => l.level === min).every(([, l]) => l.couldBe !== null) ? ((min + 1) as Level) : null;
  const lowest = rows.filter(([, l]) => l.level === min);
  const unproven = lowest.every(([, l]) => l.unproven);
  const undetermined = !unproven && lowest.every(([, l]) => l.unproven || l.undetermined);
  return { level: min, couldBe, setBy, ...(unproven ? { unproven } : {}), ...(undetermined ? { undetermined } : {}) };
}

// Intrinsic non-product satellite reasons (plain docs, examples, samples, benchmarks, tooling,
// shared configs, packaging shells). These are intentionally outside product coverage; only
// excluded runnable-app satellites (or satellites excluded for scope/support reasons) count toward
// unassessed coverage share.
const PASSIVE_SATELLITE_REASON = /(?:documentation build|tests, samples or tooling|sample, demo or benchmark|shared config package|holds only tooling|packaging or a mobile platform shell|repo tooling)/i;

// Under a rubric that counts them, changes no component holds (and excluded runnable-app
// satellites, not intrinsic passive docs/examples/benchmarks) aren't assessed either.
export function partialCoverage(
  rubric: Rubric,
  components: Component[],
  ownership?: Profile["ownership"],
  satellites?: Profile["satellites"],
): { partial: boolean; unassessedShare: number } {
  const counted = rubric.components.unowned === "counted" && Boolean(ownership?.counted);
  const unowned = counted ? (ownership?.unownedShare ?? 0) : 0;
  const satelliteShare = counted
    ? (satellites ?? [])
        .filter((s) => s.path !== "." && (s.changeShare ?? 0) > 0 && (s.excludedApp === true || !PASSIVE_SATELLITE_REASON.test(s.reason)))
        .reduce((sum, s) => sum + (s.changeShare ?? 0), 0)
    : 0;
  const unassessedShare = Math.min(1, Math.round((components.filter((c) => !c.assessed).reduce((s, c) => s + c.changeShare, 0) + unowned + satelliteShare) * 1000) / 1000);
  return { partial: unassessedShare > rubric.repoLevel.partialCoverageShare, unassessedShare };
}

export function rubricQ6Thresholds(rubric: Rubric): Partial<HeldOutQ6Thresholds> {
  const h = rubric.level3.heldOut;
  if (!h) return {};
  return {
    minTasks: h.minTasks,
    minFullSuiteCatchRate: h.minFullSuiteCatchRate,
    minFullSuiteLowerBound: h.minFullSuiteLowerBound,
    minHeldBackCatchRate: h.minHeldBackCatchRate,
    minHeldBackLowerBound: h.minHeldBackLowerBound,
    maxCleanHeadFlakeRate: h.maxCleanHeadFlakeRate,
    ...(h.maxAttritionRate !== undefined ? { maxAttritionRate: h.maxAttritionRate } : {}),
    confidence: h.confidence,
  };
}

export function rubricL4Thresholds(rubric: Rubric): Partial<Level4Thresholds> {
  const l4 = rubric.level4;
  return {
    ...(l4.minAgentPRs !== undefined ? { minAgentPrs: l4.minAgentPRs } : {}),
    ...(l4.minControlPRs !== undefined ? { minControlPrs: l4.minControlPRs } : {}),
    ...(l4.minRateN !== undefined ? { minRateN: l4.minRateN } : {}),
    ...(l4.parityConfidence !== undefined ? { confidence: l4.parityConfidence } : {}),
    ...(l4.parityMargin !== undefined ? { parityMargin: l4.parityMargin } : {}),
    ...(l4.maxRevertRate !== undefined ? { maxRevertRate: l4.maxRevertRate } : {}),
    ...(l4.revertWindowDays !== undefined ? { revertWindowDays: l4.revertWindowDays } : {}),
    ...(l4.maxLatencyRatio !== undefined ? { maxLatencyRatio: l4.maxLatencyRatio } : {}),
    ...(l4.maxLatencyExcessDays !== undefined ? { maxLatencyExcessDays: l4.maxLatencyExcessDays } : {}),
    ...(l4.maxBacklogRatio !== undefined ? { maxBacklogRatio: l4.maxBacklogRatio } : {}),
    ...(l4.maxStaleOpenRate !== undefined ? { maxStaleOpenRate: l4.maxStaleOpenRate } : {}),
    ...(l4.defaultP90DaysToMerge !== undefined ? { defaultP90DaysToMerge: l4.defaultP90DaysToMerge } : {}),
  };
}

// Levels 3 and 4 are measured per component, on the agent PRs that touch it, against the same
// control group of other PRs (and under 2027-01, on scored Q6, Path A external fidelity, API
// breaking diffs, blast radius, CI-at-HEAD, ci-attested seal, 14-day revert ceiling, ledger
// anchor, Newcombe-Wilson parity, review capacity, isolation, and optional sealed team targets).
export interface OutcomeLevelInput {
  level2: boolean;
  targets: Targets | null;
  outcomes: { agent: OutcomeStats; control: OutcomeStats; truncated?: boolean; windowDays?: number } | null;
  // The agent PRs of the last audit where this component was at Level 3 or above.
  previousAtLevel3: OutcomeStats | null;
  // The unbroken run of earlier audits at Level 3 or above, oldest first, for the streak rule.
  level3Run?: OutcomeStats[];
  // Length in days of the baseline Level 3 window (defaults to rubric.level4.windowDays ?? rubric.outcomes.windowDays).
  baselineWindowDays?: number;
  // The roadmap's owner, which Level 3 needs under level3.owner "required".
  owner?: string | null;
  // Additive 2027-01 (0.3.0) evidence inputs (ignored by 2026-12-beta and earlier rubrics):
  states?: StateMap;
  sealAttestation?: "local" | "ci-attested" | null;
  heldOutQ6?: Pick<HeldOutQ6Verdict, "verdict" | "evaluatedTasks" | "minTasksRequired" | "reasons"> | null;
  ciAtHead?: CiAtHeadGround | AuditCiAtHeadRecord | null;
  blastRadius?: Pick<BlastRadiusReport, "outcome" | "summary"> | AuditBlastRadiusRecord | null;
  revertGate?: Pick<RevertRateGate, "met" | "measured" | "reasons" | "unavailable"> | null;
  level4Outcomes?: Level4OutcomeEvaluation | AuditLevel4OutcomeRecord | null;
  prCohort?: Omit<Level4EvaluationInput, "thresholds" | "sealedTeamTargets"> | null;
  ledgerAnchor?: Level4LedgerAnchor | AuditLedgerAnchorRecord | null;
  weeklyRecheck?: WeeklyRecheckStatus | AuditWeeklyRecheckRecord | null;
  isolationMet?: boolean | null;
  sealedTeamTargets?: SealedTeamTargets | null;
}

export function targetsMet(rubric: Rubric, targets: Targets, outcomes: { agent: OutcomeStats; control: OutcomeStats }): { met: boolean; reasons: string[] } {
  const a = outcomes.agent;
  const floor = Math.max(rubric.level3.absoluteMinAgentPRs, targets.minAgentPrs);
  const reasons: string[] = [];
  if (a.opened < floor) reasons.push(`only ${a.opened} agent PRs in the window; at least ${floor} are needed`);
  if (outcomes.control.opened === 0) reasons.push("no other PRs in the window to compare with");
  // Under a measured window a first-time CI rate needs as many finished CI runs as any other rate.
  if (rubric.level3.rule === "measured-window" && a.firstTimeCiKnown < rubric.outcomes.minRateN) reasons.push(`only ${a.firstTimeCiKnown} agent PRs have a finished first CI run; at least ${rubric.outcomes.minRateN} are needed for a rate`);
  const merge = a.opened ? a.merged / a.opened : 0;
  const first = a.firstTimeCiKnown ? a.firstTimeCiPass / a.firstTimeCiKnown : 0;
  const cr = a.opened ? a.changesRequested / a.opened : 1;
  if (merge < targets.mergeRate) reasons.push(`merge rate ${Math.round(merge * 100)}% is below the target ${Math.round(targets.mergeRate * 100)}%`);
  if (first < targets.firstPass) reasons.push(`first-time CI pass rate ${Math.round(first * 100)}% is below the target ${Math.round(targets.firstPass * 100)}%`);
  if (cr > targets.maxChangesRequested) reasons.push(`change requests on ${Math.round(cr * 100)}% of agent PRs is above the target ${Math.round(targets.maxChangesRequested * 100)}%`);
  return { met: reasons.length === 0, reasons };
}

// Why a component isn't at the next outcome level. not_measured only under a rubric with
// level3.unmeasured; earlier rubrics read every reason as not met.
export interface OutcomeReason {
  state: "not_met" | "not_measured";
  text: string;
  condition?: CondId | "outcomes";
}

export interface OutcomeLevelResult {
  level: Level | null;
  reasons: OutcomeReason[];
}

const missed = (text: string, condition?: CondId | "outcomes"): OutcomeReason => ({ state: "not_met", text, ...(condition ? { condition } : {}) });
const unmeasured = (rubric: Rubric, text: string, condition?: CondId | "outcomes"): OutcomeReason => ({ state: rubric.level3.unmeasured === "not_measured" ? "not_measured" : "not_met", text, ...(condition ? { condition } : {}) });

function evaluateScoredLevel3(rubric: Rubric, input: OutcomeLevelInput): OutcomeReason[] {
  const reasons: OutcomeReason[] = [];
  const states = input.states ?? {};

  // 1. Owner (required)
  if (rubric.level3.owner === "required" && !input.owner?.trim()) {
    reasons.push(unmeasured(rubric, "no owner is recorded; Level 3 needs one"));
  }

  // 2. ci-attested seal requirement
  if (rubric.level3.requireCiAttested && input.sealAttestation !== "ci-attested") {
    reasons.push(
      unmeasured(
        rubric,
        input.sealAttestation === "local"
          ? "Level 3 requires a ci-attested seal (keyed HMAC or OIDC); this audit has a local unkeyed seal"
          : "Level 3 requires a ci-attested seal (keyed HMAC or OIDC)",
      ),
    );
  }

  // 3. Scored held-out Q6 (>= 10 tasks, survivorship fix, change-level resampling, 5 clean HEAD runs)
  const minTasks = rubric.level3.heldOut?.minTasks ?? 10;
  if (input.heldOutQ6) {
    switch (input.heldOutQ6.verdict) {
      case "met":
        break;
      case "not_met":
        for (const r of input.heldOutQ6.reasons.length ? input.heldOutQ6.reasons : ["held-out Q6 thresholds not met"]) {
          reasons.push(missed(`held-out Q6: ${r}`, "held_out"));
        }
        break;
      case "not_measured":
      case "blocked":
        for (const r of input.heldOutQ6.reasons.length ? input.heldOutQ6.reasons : [`held-out Q6 needs at least ${minTasks} evaluated tasks`]) {
          reasons.push(unmeasured(rubric, `held-out Q6: ${r}`, "held_out"));
        }
        break;
      default: {
        const never: never = input.heldOutQ6.verdict;
        throw new Error(`unknown Q6 verdict ${String(never)}`);
      }
    }
  } else if (states.held_out === "met") {
    // met via pre-scored component state
  } else if (states.held_out === "not_met") {
    reasons.push(missed("held-out Q6 real-change verification failed", "held_out"));
  } else {
    reasons.push(unmeasured(rubric, `held-out Q6 real-change verification hasn't been measured (requires >= ${minTasks} tasks)`, "held_out"));
  }

  // 4. Path A External-API Fidelity (D5=A)
  if (states["api.external_fidelity"] === "not_met") {
    reasons.push(missed("Path A external-API contract fidelity failed or drifted", "api.external_fidelity"));
  } else if (states["api.external_fidelity"] !== "met") {
    reasons.push(unmeasured(rubric, "Path A external-API contract fidelity hasn't been verified", "api.external_fidelity"));
  }

  // 5. API breaking-change diff checks
  if (states["api.breaking_diff"] === "not_met") {
    reasons.push(missed("API breaking-change diff check detected breaking changes", "api.breaking_diff"));
  } else if (states["api.breaking_diff"] !== "met") {
    reasons.push(unmeasured(rubric, "API breaking-change diff check hasn't been verified", "api.breaking_diff"));
  }

  // 6. Programmatic blast-radius controls (safety.blast_radius)
  if (input.blastRadius) {
    const brOutcome = input.blastRadius.outcome;
    switch (brOutcome) {
      case "pass":
        break;
      case "not_met":
        reasons.push(missed(`safety.blast_radius not met: ${input.blastRadius.summary}`, "safety.blast_radius"));
        break;
      case "unknown":
        reasons.push(unmeasured(rubric, `safety.blast_radius not yet verified: ${input.blastRadius.summary}`, "safety.blast_radius"));
        break;
      default: {
        const never: never = brOutcome;
        throw new Error(`unknown blast radius outcome ${String(never)}`);
      }
    }
  } else if (states["safety.blast_radius"] === "not_met") {
    reasons.push(missed("safety.blast_radius controls (branch protection, CODEOWNERS, minimal CI permissions/OIDC) are not met", "safety.blast_radius"));
  } else if (states["safety.blast_radius"] !== "met") {
    reasons.push(unmeasured(rubric, "safety.blast_radius controls haven't been verified", "safety.blast_radius"));
  }

  // 7. CI-at-HEAD ground
  if (input.ciAtHead) {
    if (input.ciAtHead.verified && input.ciAtHead.parity === "aligned" && input.ciAtHead.ciStatus === "pass") {
      // verified
    } else if (input.ciAtHead.parity === "local_pass_ci_fail" || input.ciAtHead.parity === "local_fail_ci_pass" || input.ciAtHead.ciStatus === "failed") {
      reasons.push(missed(`CI-at-HEAD: ${input.ciAtHead.detail}`, "ci_at_head"));
    } else {
      reasons.push(unmeasured(rubric, `CI-at-HEAD: ${input.ciAtHead.detail}`, "ci_at_head"));
    }
  } else if (states.ci_at_head === "not_met") {
    reasons.push(missed("CI at HEAD does not agree with passing local checks", "ci_at_head"));
  } else if (states.ci_at_head !== "met") {
    reasons.push(unmeasured(rubric, "CI-at-HEAD parity hasn't been verified", "ci_at_head"));
  }

  // 8. 14-day revert-rate ceiling gate
  const maxRevert = rubric.level3.maxRevertRate ?? 0.05;
  const revertDays = rubric.level3.revertWindowDays ?? rubric.outcomes.revertDays ?? 14;
  if (input.revertGate) {
    if (!input.revertGate.measured) {
      reasons.push(unmeasured(rubric, input.revertGate.unavailable ?? `${revertDays}-day revert rate hasn't been measured`, "revert_rate"));
    } else if (!input.revertGate.met) {
      for (const r of input.revertGate.reasons.length ? input.revertGate.reasons : [`${revertDays}-day revert rate exceeds ceiling ${Math.round(maxRevert * 100)}%`]) {
        reasons.push(missed(r, "revert_rate"));
      }
    }
  } else if (input.outcomes?.agent && input.outcomes.agent.revertKnown !== undefined && input.outcomes.agent.revertKnown > 0) {
    const reverted = input.outcomes.agent.reverted ?? 0;
    const rate = reverted / input.outcomes.agent.revertKnown;
    if (rate > maxRevert) {
      reasons.push(missed(`${revertDays}-day agent PR revert rate ${Math.round(rate * 100)}% (${reverted} of ${input.outcomes.agent.revertKnown}) exceeds ceiling ${Math.round(maxRevert * 100)}%`, "revert_rate"));
    }
  } else if (states.revert_rate === "met") {
    // met via pre-scored state
  } else if (states.revert_rate === "not_met") {
    reasons.push(missed(`${revertDays}-day agent PR revert rate exceeds ceiling ${Math.round(maxRevert * 100)}%`, "revert_rate"));
  } else {
    reasons.push(unmeasured(rubric, `${revertDays}-day agent PR revert rate hasn't been measured`, "revert_rate"));
  }

  return reasons;
}

function evaluateStatisticalLevel4(rubric: Rubric, input: OutcomeLevelInput): OutcomeLevelResult {
  const reasons: OutcomeReason[] = [];
  const states = input.states ?? {};
  const needWindows = rubric.level4.consecutiveWindows;
  const windowDays = rubric.level4.windowDays ?? 28;

  // 1. Two contiguous 28-day ci-attested windows anchored in agent-readiness/history ledger + weekly recheck
  if (rubric.level4.requireLedger) {
    if (!input.ledgerAnchor) {
      reasons.push(unmeasured(rubric, `Level 4 needs ${needWindows} contiguous ${windowDays}-day ci-attested windows anchored in agent-readiness/history`));
    } else if (!input.ledgerAnchor.anchored) {
      const hasHardFailure = !input.ledgerAnchor.ciAttestedLineage || !input.ledgerAnchor.contiguous || !input.ledgerAnchor.weeklyRechecksValid;
      for (const r of input.ledgerAnchor.reasons.length ? input.ledgerAnchor.reasons : [`Level 4 ledger anchor not satisfied`]) {
        const isInsufficientWindows = /only \d+ qualifying|need(?:s)? \d+/.test(r) && !hasHardFailure;
        reasons.push(isInsufficientWindows ? unmeasured(rubric, r) : missed(r));
      }
    }
  }

  if (input.weeklyRecheck) {
    if (!input.weeklyRecheck.current || !input.weeklyRecheck.ciAttested || !input.weeklyRecheck.lineageValid) {
      const noAuditYet = input.weeklyRecheck.lastAuditDate === null;
      for (const r of input.weeklyRecheck.reasons.length ? input.weeklyRecheck.reasons : ["weekly ci-attested recheck is not current"]) {
        reasons.push(noAuditYet ? unmeasured(rubric, r) : missed(r));
      }
    }
  }

  // 2. Statistical PR cohort comparison (Newcombe-Wilson parity, right-censoring, review capacity, revert gate, optional sealed team targets)
  const l4Eval: Level4OutcomeEvaluation | AuditLevel4OutcomeRecord | null =
    input.level4Outcomes ??
    (input.prCohort
      ? evaluateLevel4Outcomes({
          ...input.prCohort,
          thresholds: rubricL4Thresholds(rubric),
          sealedTeamTargets: input.sealedTeamTargets ?? null,
        })
      : null);

  if (!l4Eval) {
    reasons.push(unmeasured(rubric, "Level 4 statistical control-group parity outcomes weren't measured"));
  } else if (l4Eval.verdict === "not_measured") {
    for (const r of l4Eval.reasons.length ? l4Eval.reasons : ["insufficient PRs to measure Level 4 statistical parity"]) {
      reasons.push(unmeasured(rubric, r));
    }
  } else if (l4Eval.verdict === "not_met") {
    for (const r of l4Eval.reasons.length ? l4Eval.reasons : ["Level 4 statistical parity, review capacity, revert, or sealed team target checks failed"]) {
      reasons.push(missed(r));
    }
  }

  // If sealedTeamTargets were provided separately without l4Eval having evaluated them, verify seal and targets here.
  if (input.sealedTeamTargets && (!l4Eval || !l4Eval.teamTargets)) {
    const check = verifySealedTeamTargets(input.sealedTeamTargets);
    if (!check.valid) {
      reasons.push(missed(check.reason ?? "sealed team targets failed digest verification"));
    } else if (input.outcomes) {
      const t = targetsMet(rubric, input.sealedTeamTargets.targets, input.outcomes);
      if (!t.met) {
        for (const r of t.reasons) reasons.push(missed(`sealed team target: ${r}`));
      }
    } else {
      reasons.push(unmeasured(rubric, "sealed team targets are configured, but PR outcomes weren't measured"));
    }
  }

  // 3. >= 2x agent PR volume growth over baseline Level 3 window (rate-normalized to equal windows)
  const baselineDays = input.baselineWindowDays && input.baselineWindowDays > 0 ? input.baselineWindowDays : windowDays;
  const baselineWindow = input.level3Run?.[0] ?? input.previousAtLevel3;
  const minFloor = rubric.level4.absoluteMinAgentPRs ?? rubric.level3.absoluteMinAgentPRs;
  const defaultMin = rubric.level4.minAgentPRs ?? rubric.level3.minAgentPRs;
  const volumeFloor = Math.max(minFloor, defaultMin);
  const fmtNormalized = (n: number) => (Math.abs(n - Math.round(n)) < 1e-6 ? String(Math.round(n)) : n.toFixed(1));

  let currentOpened: number | undefined;
  let currentDays: number | undefined;
  if (input.outcomes) {
    currentOpened = input.outcomes.agent.opened;
    currentDays = input.outcomes.windowDays && input.outcomes.windowDays > 0 ? input.outcomes.windowDays : rubric.outcomes.windowDays;
    if (l4Eval) {
      const l4Days = l4Eval.lookback?.effectiveDays ?? rubric.level4.adaptiveLookbackDays?.[0] ?? 90;
      if (l4Days >= currentDays && l4Eval.agent.opened < currentOpened) {
        currentOpened = l4Eval.agent.opened;
      }
    }
  } else if (l4Eval) {
    currentOpened = l4Eval.agent.opened;
    currentDays = l4Eval.lookback?.effectiveDays ?? rubric.level4.adaptiveLookbackDays?.[0] ?? 90;
  }

  const normalizedOpened =
    currentOpened !== undefined && currentDays !== undefined
      ? currentDays === baselineDays
        ? currentOpened
        : (currentOpened * baselineDays) / currentDays
      : undefined;

  if (normalizedOpened === undefined || currentOpened === undefined || currentDays === undefined) {
    reasons.push(unmeasured(rubric, "agent PR volume in the current window wasn't measured"));
  } else if (normalizedOpened + 1e-9 < volumeFloor) {
    reasons.push(
      missed(
        currentDays === baselineDays
          ? `only ${currentOpened} agent PRs in the ${currentDays}-day window; Level 4 needs at least ${volumeFloor}`
          : `only ${currentOpened} agent PRs over ${currentDays} days (${fmtNormalized(normalizedOpened)} per ${baselineDays}-day window); Level 4 needs at least ${volumeFloor} per ${baselineDays}-day window`,
      ),
    );
  }
  if (!baselineWindow) {
    reasons.push(unmeasured(rubric, "Level 4 needs a prior baseline Level 3 window to verify 2x agent PR volume growth"));
  } else if (normalizedOpened !== undefined && currentOpened !== undefined && currentDays !== undefined) {
    const needed = rubric.level4.volumeMultiplier * baselineWindow.opened;
    if (normalizedOpened + 1e-9 < needed) {
      reasons.push(
        missed(
          currentDays === baselineDays
            ? `Level 4 needs at least ${needed} agent PRs in a ${baselineDays}-day window (${rubric.level4.volumeMultiplier}x the baseline ${baselineWindow.opened}); this window has ${currentOpened}`
            : `Level 4 needs at least ${needed} agent PRs per ${baselineDays}-day window (${rubric.level4.volumeMultiplier}x the baseline ${baselineWindow.opened} over ${baselineDays}d); this ${currentDays}-day window has ${currentOpened} (${fmtNormalized(normalizedOpened)} per ${baselineDays}d)`,
        ),
      );
    }
  }

  // 4. Worktree / port isolation promoted from informational to required at Level 4
  if (rubric.level4.requireIsolation) {
    const isoMet = input.isolationMet === true || states.isolation === "met";
    const isoFailed = input.isolationMet === false || states.isolation === "not_met";
    if (isoFailed) {
      reasons.push(missed("worktree and port isolation failed; Level 4 requires concurrent worktree/port isolation", "isolation"));
    } else if (!isoMet) {
      reasons.push(unmeasured(rubric, "worktree and port isolation hasn't been checked", "isolation"));
    }
  }

  if (reasons.length > 0) return { level: 3, reasons };
  return { level: 4, reasons: [] };
}

export function outcomeLevel(rubric: Rubric, input: OutcomeLevelInput): OutcomeLevelResult {
  if (!input.level2) return { level: null, reasons: [] };
  if (rubric.level3.rule === "scored-0.3") {
    const l3Reasons = evaluateScoredLevel3(rubric, input);
    if (l3Reasons.length > 0) return { level: null, reasons: l3Reasons };
    if (rubric.level4.rule === "statistical-ledger") return evaluateStatisticalLevel4(rubric, input);
    return { level: 3, reasons: [] };
  }
  if (!input.targets) return { level: null, reasons: [unmeasured(rubric, "no Level 3 targets are recorded")] };
  if (!input.outcomes) return { level: null, reasons: [unmeasured(rubric, "outcomes weren't measured in this audit")] };
  if (input.outcomes.truncated) return { level: null, reasons: [unmeasured(rubric, "the PR window held more PRs than gh returns at once, so Level 3 isn't measured from a partial window")] };
  const days = input.outcomes.windowDays;
  if (rubric.level3.rule === "measured-window" && days !== undefined && days !== rubric.outcomes.windowDays) return { level: null, reasons: [unmeasured(rubric, `Level 3 is measured over a ${rubric.outcomes.windowDays}-day window; this one was ${days} days`)] };
  // The targets are measured and reported either way, so a team sees its distance to them.
  const noOwner = rubric.level3.owner === "required" && !input.owner?.trim() ? [unmeasured(rubric, "no owner is recorded; Level 3 needs one")] : [];
  const t = targetsMet(rubric, input.targets, input.outcomes);
  if (!t.met) return { level: null, reasons: [...t.reasons.map((r) => missed(r)), ...noOwner] };
  if (noOwner.length) return { level: null, reasons: noOwner };
  if (rubric.level4.rule === "streak") return streakLevel(rubric, input.outcomes.agent, input.level3Run ?? []);
  const prev = input.previousAtLevel3;
  if (prev) {
    const grew = input.outcomes.agent.opened >= rubric.level4.volumeMultiplier * prev.opened;
    const prevCr = prev.opened ? prev.changesRequested / prev.opened : 0;
    const nowCr = input.outcomes.agent.opened ? input.outcomes.agent.changesRequested / input.outcomes.agent.opened : 0;
    if (grew && nowCr <= prevCr) return { level: 4, reasons: [] };
  }
  return { level: 3, reasons: [] };
}

const crRate = (s: OutcomeStats) => (s.opened ? s.changesRequested / s.opened : 0);

// Level 4: this window and the run before it make at least consecutiveWindows back-to-back windows
// that met the targets, and agent volume grew by volumeMultiplier over the run's first window
// without the change-request rate rising. A Level 4 window stays in the run, so holding the
// volume keeps Level 4, and a window below Level 3 starts the count again.
function streakLevel(rubric: Rubric, now: OutcomeStats, run: OutcomeStats[]): OutcomeLevelResult {
  const need = rubric.level4.consecutiveWindows;
  const windows = run.length + 1;
  if (windows < need) return { level: 3, reasons: [unmeasured(rubric, `Level 4 needs ${need} back-to-back windows that meet the targets; this is window ${windows}`)] };
  const first = run[0];
  const target = rubric.level4.volumeMultiplier * first.opened;
  if (now.opened < target) return { level: 3, reasons: [missed(`Level 4 needs at least ${target} agent PRs in a window, ${rubric.level4.volumeMultiplier} times the ${first.opened} of the first window at Level 3; this window has ${now.opened}`)] };
  if (crRate(now) > crRate(first)) return { level: 3, reasons: [missed(`Level 4 needs change requests to stay at or below the first window's ${Math.round(crRate(first) * 100)}%; they rose to ${Math.round(crRate(now) * 100)}%`)] };
  return { level: 4, reasons: [] };
}

export interface RunOptions {
  // A production audit counts only windows read from GitHub by production audits.
  production?: boolean;
  // Where this audit's window starts; each earlier window must end by the start of the next one.
  from?: string;
  // Every window in the run must itself have had enough agent PRs for Level 3.
  minOpened?: number;
}

// The unbroken run of earlier windows at Level 3 or above, oldest first. An audit that gave no
// level, a failed recheck, an overlapping window, or an eval window in a production audit ends it.
export function level3Run(history: HistoryLine[], componentId: string, opts: RunOptions = {}): OutcomeStats[] {
  const run: OutcomeStats[] = [];
  let nextFrom = opts.from;
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (h.kind === "recheck") {
      if (h.result === "failed" && !h.noLevel && (h.levels[componentId] ?? 0) < 3) break;
      continue;
    }
    const s = h.outcomes?.byComponent?.[componentId];
    if (h.noLevel || !s || (h.levels[componentId] ?? 0) < 3) break;
    if (opts.production && (h.seedPinned || h.clockPinned || h.outcomes?.source === "file")) break;
    if ((opts.minOpened ?? 0) > s.opened) break;
    // A re-audit inside a window isn't a window of its own: skip it rather than end the run.
    const [from, to] = (h.outcomes?.window ?? "").split(" to ");
    if (nextFrom && to && to > nextFrom) continue;
    nextFrom = from;
    run.unshift(s);
  }
  return run;
}

export function previousAtLevel3(history: HistoryLine[], componentId: string): OutcomeStats | null {
  const prev = [...history].reverse().find((h) => h.kind === "audit" && h.outcomes?.byComponent?.[componentId] && (h.levels[componentId] ?? 0) >= 3);
  return prev?.outcomes?.byComponent[componentId] ?? null;
}

function windowSpanDays(windowStr: string | undefined): number | undefined {
  if (!windowStr) return undefined;
  const [from, to] = windowStr.split(" to ");
  if (!from || !to) return undefined;
  const fromMs = Date.parse(from);
  const toMs = Date.parse(to);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || toMs <= fromMs) return undefined;
  const days = Math.round((toMs - fromMs) / 86_400_000);
  return days > 0 ? days : undefined;
}

// Length in days of the baseline Level 3 window (the first window in the unbroken Level 3 run, or
// the previous audit at Level 3), so rate-normalized Level 4 volume comparisons use equal units.
export function baselineWindowDaysOf(history: HistoryLine[], componentId: string, opts: RunOptions = {}): number | undefined {
  const windows: string[] = [];
  let nextFrom = opts.from;
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    if (h.kind === "recheck") {
      if (h.result === "failed" && !h.noLevel && (h.levels[componentId] ?? 0) < 3) break;
      continue;
    }
    const s = h.outcomes?.byComponent?.[componentId];
    if (h.noLevel || !s || (h.levels[componentId] ?? 0) < 3) break;
    if (opts.production && (h.seedPinned || h.clockPinned || h.outcomes?.source === "file")) break;
    if ((opts.minOpened ?? 0) > s.opened) break;
    const [from, to] = (h.outcomes?.window ?? "").split(" to ");
    if (nextFrom && to && to > nextFrom) continue;
    nextFrom = from;
    if (h.outcomes?.window) windows.unshift(h.outcomes.window);
  }
  if (windows.length > 0) return windowSpanDays(windows[0]);
  const prev = [...history].reverse().find((h) => h.kind === "audit" && h.outcomes?.byComponent?.[componentId] && (h.levels[componentId] ?? 0) >= 3);
  return windowSpanDays(prev?.outcomes?.window);
}

export function recheckStates(base: StateMap, failedKinds: Set<string>): StateMap {
  const out: StateMap = { ...base };
  if (failedKinds.has("install")) out["clean.install"] = "not_met";
  if (failedKinds.has("build")) {
    out["clean.build"] = "not_met";
    out.commands = "not_met";
  }
  if (failedKinds.has("test")) {
    out["clean.test"] = "not_met";
    out.commands = "not_met";
  }
  if (failedKinds.has("lint") || failedKinds.has("typecheck")) out.commands = "not_met";
  return out;
}

export function capAt(level: Level, cap: Level): Level {
  return (level > cap ? cap : level) as Level;
}
