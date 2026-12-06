import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { POOLED_FLOOR } from "./baseline.ts";
import type { Baseline, CaseSummary, ScheduleSummary } from "./baseline.ts";
import { bindingProblems } from "./binding.ts";
import type { Binding } from "./binding.ts";
import { PANEL_SIZE, family } from "./judge.ts";
import { DETERMINISTIC_REPEATS } from "./plan.ts";
import { detectionProbability } from "./stats.ts";
import type { CaseDiff } from "./stats.ts";
import { RELEASE_DEFAULTS } from "./stratify.ts";
import type { ReleaseMode } from "./stratify.ts";

// The release-gate policy:
// - Modes:
//   - "stratified" (default for `--release-check`, designed for <3h on Mac): 1 repeat of every
//     non-deterministic case (full sweep) plus 5 repeats on a deterministic stratified panel
//     covering every category, mode and ecosystem. Single-repeat sweep cases fail closed (0/1 is a
//     regression); 5-repeat panel cases use k-of-n tolerance (4/5 flag, <=3/5 regression, flags
//     capped at 10% of the in-sample panel). Deterministic scripted/negative cases run once.
//   - "full" (opt-in via `--full` or explicit `--repeats 5`): 5 repeats per non-deterministic case.
// - Per-run timeout as bounded infrastructure loss: lower timeout (12 min + 2 min hard margin)
//   recorded once as infrastructure loss with zero retries, bounded by a 5% suite-wide infra-loss
//   cap (and at least 3 usable runs on any 5-repeat case).
// - Hard gates: all 6 per-case gates are preserved unchanged; pooled all-gates pass rate's 95%
//   Wilson lower bound must reach 0.8.
// - Lift: the agent must beat the scripted run (`readiness audit` alone) on the hard gates
//   (per-case 95% bootstrap lower bound > 0). narrationLift is false from rubric 2026-12-beta.
// - Judges: headline mean >= 0.8 (95% lower >= 0.75); page mean > 0.667; calibrated panel of >= 2
//   models of distinct families from the driver and each other.
// - Binding & known failures: clean commit binding matching checkout digests; zero known failures.
export const RELEASE_POLICY = {
  repeats: 5,
  stratified: {
    baseRepeats: RELEASE_DEFAULTS.baseRepeats,
    panelRepeats: RELEASE_DEFAULTS.panelRepeats,
    minPanelCases: 1,
    minPanelUsable: 3,
  },
  deterministicRepeats: DETERMINISTIC_REPEATS,
  concurrency: RELEASE_DEFAULTS.concurrency,
  timeoutMin: RELEASE_DEFAULTS.timeoutMin,
  hardMarginMin: RELEASE_DEFAULTS.hardMarginMin,
  maxInfraLossShare: RELEASE_DEFAULTS.maxInfraLossShare,
  judgeMean: 0.8,
  judgeLower: 0.75,
  pageAbove: 0.667,
  pooledFloor: POOLED_FLOOR,
  maxFlagShare: 0.1,
  liftOver: "scripted",
  narrationLift: false,
  judges: PANEL_SIZE,
  calibration: { agree: 0.8, auc: 0.9 },
} as const;

// The label-set check (labels/check.ts) for the judges a release uses.
export interface Calibration {
  ranAt: string;
  judgePrompt: string;
  models: string[];
  samples: number;
  agree: number;
  total: number;
  auc: number | null;
  // Mean absolute difference between two independent scores of one label: one call against
  // another, and one panel score against another.
  noise?: { single: number | null; panel: number | null };
}

export const CALIBRATION_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", "labels", "last-check.json");

// Reads a label-set check. One written before the panel names a single judge and one call per label.
export function loadCalibration(file = CALIBRATION_FILE): Calibration | null {
  if (!existsSync(file)) return null;
  const c = JSON.parse(readFileSync(file, "utf8")) as Partial<Calibration> & { judgeModel?: string };
  if (typeof c.judgePrompt !== "string" || typeof c.agree !== "number" || typeof c.total !== "number") return null;
  return { ranAt: c.ranAt ?? "", judgePrompt: c.judgePrompt, models: c.models ?? (c.judgeModel ? [c.judgeModel] : []), samples: c.samples ?? 1, agree: c.agree, total: c.total, auc: c.auc ?? null, ...(c.noise ? { noise: c.noise } : {}) };
}

export interface ReleaseContext {
  // The code checked out now; null when it can't be read, which fails the release.
  binding?: Binding | null;
  calibration?: Calibration | null;
  // How many guards tests/known-failures.json still lists; a release needs none.
  knownFailures?: number;
}

export interface CaseVerdict {
  id: string;
  passed: number;
  usable: number;
  short: number;
  verdict: "ok" | "flag" | "regression";
  holdout: boolean;
}

export interface StatisticalScope {
  mode: ReleaseMode;
  totalCases: number;
  sweepCases: number;
  panelCases: number;
  inSampleRuns: number;
  catches: string[];
  doesNotCatch: string[];
}

export interface InfraLossSummary {
  lost: number;
  total: number;
  cap: number;
  rate: number;
  pass: boolean;
}

export interface ReleaseVerdict {
  pass: boolean;
  // One line per finding, ending with the verdict line.
  lines: string[];
  cases: CaseVerdict[];
  // Cases that passed every gate in every repeat, reported only.
  strict: string;
  judge: { mean: number | null; low: number | null; high: number | null; pass: boolean };
  page: { mean: number | null; low: number | null; high: number | null };
  lift: { gates: { mean: number | null; low: number | null }; judge: { mean: number | null; low: number | null } } | null;
  infraLoss: InfraLossSummary;
  scope: StatisticalScope;
  // Per-case summaries for the scripted control arm, when recorded in the baseline.
  scriptedCases?: Record<string, CaseSummary>;
}

// How many of the cases that pull the headline judge lift down the release check names.
export const LIFT_DRAG_SHOWN = 8;

const counts = (s: string) => s.split("/").map(Number) as [number, number];
const signed = (x: number | null) => (x === null ? "n/a" : `${x >= 0 ? "+" : ""}${x}`);
const ci = (x: { mean: number | null; low: number | null; high: number | null }) => `${signed(x.mean)} (95% CI ${x.low ?? "n/a"} to ${x.high ?? "n/a"})`;
const pct = (x: number) => `${Math.round(x * 100)}%`;

// Single-repeat sweep cases fail closed (0/1 is a regression, never a soft flag), so deterministic
// regressions across all cases always fail the gate. Multi-repeat cases keep k-of-n tolerance
// (1 short is a flag; 2+ short or 0 passing is a regression).
export function caseVerdicts(b: Baseline): CaseVerdict[] {
  return Object.entries(b.cases).map(([id, c]) => {
    const [passed, usable] = counts(c.allGatesPass);
    const short = usable - passed;
    let verdict: CaseVerdict["verdict"];
    if (usable === 0) verdict = "regression";
    else if (usable === 1) verdict = passed === 1 ? "ok" : "regression";
    else verdict = passed === 0 || short >= 2 ? "regression" : short === 1 ? "flag" : "ok";
    return { id, passed, usable, short, verdict, holdout: Boolean(c.holdout) };
  });
}

export function maxFlags(cases: number): number {
  return Math.max(1, Math.floor(RELEASE_POLICY.maxFlagShare * cases));
}

export function maxInfraLoss(totalRuns: number): number {
  return totalRuns <= 0 ? 0 : Math.max(1, Math.floor(RELEASE_POLICY.maxInfraLossShare * totalRuns));
}

export function statisticalScope(b: Baseline, cases: CaseVerdict[]): StatisticalScope {
  const mode: ReleaseMode = b.schedule?.mode === "stratified" ? "stratified" : "full";
  const panelSet = new Set(b.schedule?.mode === "stratified" ? b.schedule.panelCases : []);
  const panelCases = mode === "stratified" ? cases.filter((c) => panelSet.has(c.id)).length : cases.length;
  const sweepCases = mode === "stratified" ? cases.length - panelCases : 0;
  const panelReps = mode === "stratified" ? (b.schedule?.panelRepeats ?? RELEASE_POLICY.stratified.panelRepeats) : b.repeats;
  const inSampleRuns = b.totals.pooled.runs;
  const p50Reg = pct(detectionProbability(0.5, panelReps, 2));
  const p50Any = pct(detectionProbability(0.5, panelReps, 1));
  const p10Reg = pct(detectionProbability(0.1, panelReps, 2));
  const p10Any = pct(detectionProbability(0.1, panelReps, 1));

  if (mode === "stratified") {
    return {
      mode,
      totalCases: cases.length,
      sweepCases,
      panelCases,
      inSampleRuns,
      catches: [
        `deterministic regressions (100% failure) across all ${cases.length} cases (single-repeat sweep fails closed on 0/1)`,
        `systematic pass-rate, lift and judge drops across the suite (${inSampleRuns} in-sample agent runs)`,
        `high-rate flakiness on the ${panelCases}-case ${panelReps}x stratified panel (${p50Reg} chance of >=2 fails / ${p50Any} of >=1 fail at p=0.50)`,
        `infrastructure-loss spikes (> ${RELEASE_POLICY.maxInfraLossShare * 100}% suite cap or < ${RELEASE_POLICY.stratified.minPanelUsable}/${panelReps} usable runs on a panel case)`,
      ],
      doesNotCatch: [
        `low-probability flakiness on the ${sweepCases} single-repeat sweep cases (10% detection at p=0.10, 20% at p=0.20)`,
        `per-case confidence intervals outside the ${panelCases}-case stratified panel`,
        `rare <=10% flakiness even on ${panelReps}x panel cases (${p10Reg} chance of >=2 fails / ${p10Any} of >=1 fail at p=0.10); use --full (or --repeats 5) for exhaustive 5x coverage`,
      ],
    };
  }

  return {
    mode,
    totalCases: cases.length,
    sweepCases: 0,
    panelCases: cases.length,
    inSampleRuns,
    catches: [
      `deterministic regressions across all ${cases.length} cases`,
      `high-rate per-case flakiness (${p50Reg} chance of >=2 fails / ${p50Any} of >=1 fail at p=0.50 over ${panelReps} repeats)`,
      `systematic pass-rate, lift and judge drops (${inSampleRuns} in-sample agent runs) and infrastructure-loss spikes (> ${RELEASE_POLICY.maxInfraLossShare * 100}% cap)`,
    ],
    doesNotCatch: [
      `rare per-case flakiness (at p=0.10 over ${panelReps} repeats: ${p10Reg} chance of >=2 fails, ${p10Any} chance of >=1 fail)`,
    ],
  };
}

function judgeLines(b: Baseline, ctx: ReleaseContext, fail: (why: string) => void, ok: (what: string) => void): void {
  const models = (b.instrument.judgeModel ?? "").split(",").filter(Boolean);
  const families = new Set(models.map(family));
  const driver = family(b.instrument.driverModel);
  if (models.length < RELEASE_POLICY.judges) fail(`${models.length} judge model${models.length === 1 ? "" : "s"} (${models.join(", ") || "none"}); the policy needs a panel of ${RELEASE_POLICY.judges}`);
  else if (families.size < models.length || families.has(driver)) fail(`the judges ${models.join(", ")} must each be of another family than the driver (${driver}) and each other`);
  else ok(`judge panel ${models.join(", ")}, ${b.instrument.judgeSamples ?? 1} call${b.instrument.judgeSamples === 1 ? "" : "s"} each, median per judge`);
  const cal = ctx.calibration;
  if (!cal) return fail("no judge calibration on the label set; run `npm run labels -- --judge-model <a>,<b>`");
  const same = cal.models.length === models.length && cal.models.every((m) => models.includes(m));
  if (!same) return fail(`the judges were calibrated as ${cal.models.join(", ")}, but the run used ${models.join(", ") || "none"}`);
  if (cal.judgePrompt !== b.instrument.judgePrompt) return fail(`the calibration's judge prompt ${cal.judgePrompt} isn't the run's ${b.instrument.judgePrompt ?? "none"}`);
  const line = `judge calibration (${cal.ranAt.slice(0, 10)}): agrees with ${cal.agree} of ${cal.total} labels (needs ${RELEASE_POLICY.calibration.agree * 100}%), good-versus-broken AUC ${cal.auc ?? "n/a"} (needs ${RELEASE_POLICY.calibration.auc})${cal.noise ? `; repeat noise ${cal.noise.panel ?? "n/a"} for the panel, ${cal.noise.single ?? "n/a"} for one call` : ""}`;
  if (cal.total > 0 && cal.agree / cal.total >= RELEASE_POLICY.calibration.agree && (cal.auc ?? 0) >= RELEASE_POLICY.calibration.auc) ok(line);
  else fail(line);
}

export function releaseVerdict(b: Baseline, ctx: ReleaseContext = {}): ReleaseVerdict {
  const lines: string[] = [];
  const fail = (why: string) => lines.push(`FAIL ${why}`);
  const ok = (what: string) => lines.push(`OK ${what}`);
  const cases = caseVerdicts(b);
  const isStratified = b.schedule?.mode === "stratified";

  // Schedule & repeat coverage.
  if (isStratified && b.schedule) {
    let scheduleBad = false;
    if (b.schedule.baseRepeats < RELEASE_POLICY.stratified.baseRepeats) {
      fail(`stratified base repeats is ${b.schedule.baseRepeats}; the policy needs at least ${RELEASE_POLICY.stratified.baseRepeats}`);
      scheduleBad = true;
    }
    if (b.schedule.panelRepeats < RELEASE_POLICY.stratified.panelRepeats) {
      fail(`stratified panel repeats is ${b.schedule.panelRepeats}; the policy needs ${RELEASE_POLICY.stratified.panelRepeats}`);
      scheduleBad = true;
    }
    const panelPresent = b.schedule.panelCases.filter((id) => id in b.cases);
    if (panelPresent.length < RELEASE_POLICY.stratified.minPanelCases) {
      fail(`stratified run has ${panelPresent.length} panel cases; the policy needs at least ${RELEASE_POLICY.stratified.minPanelCases}`);
      scheduleBad = true;
    }
    for (const id of panelPresent) {
      const got = b.cases[id].runs;
      if (got < RELEASE_POLICY.stratified.panelRepeats) {
        fail(`stratified panel case ${id} has ${got} run${got === 1 ? "" : "s"}; the policy needs ${RELEASE_POLICY.stratified.panelRepeats}`);
        scheduleBad = true;
      }
    }
    for (const [id, c] of Object.entries(b.cases)) {
      if (c.runs < RELEASE_POLICY.stratified.baseRepeats) {
        fail(`${id} has ${c.runs} runs; the policy needs at least ${RELEASE_POLICY.stratified.baseRepeats}`);
        scheduleBad = true;
      }
    }
    if (!scheduleBad) {
      const strataNote = b.schedule.strata ? ` across ${Object.keys(b.schedule.strata).length} strata` : "";
      ok(`schedule (stratified): ${cases.length} cases (${cases.length - panelPresent.length} at ${b.schedule.baseRepeats}x sweep + ${panelPresent.length} stratified panel at ${b.schedule.panelRepeats}x${strataNote}; deterministic runs ${b.schedule.deterministicRepeats}x)`);
    }
  } else {
    if (b.repeats < RELEASE_POLICY.repeats) fail(`the run has ${b.repeats} repeats; the policy needs ${RELEASE_POLICY.repeats}`);
    else ok(`schedule (full): ${cases.length} cases at ${b.repeats}x repeats`);
  }

  // Binding: the run names the code it measured, and that code is what is checked out now.
  if (ctx.binding) {
    const problems = bindingProblems(b.binding, ctx.binding);
    for (const p of problems) fail(p);
    if (!problems.length) ok(`bound to commit ${b.binding!.commit}: scripts ${b.binding!.scripts}, rubric ${b.binding!.rubric}, evals ${b.binding!.evals}`);
  } else fail("the code checked out now couldn't be read, so the run can't be bound to it");

  // Hard gates per case.
  for (const c of cases.filter((x) => x.verdict === "regression")) {
    const label = `${c.id}${c.holdout ? " (held out)" : ""}`;
    if (c.usable === 0) fail(`${label}: no usable run`);
    else if (c.usable === 1) fail(`${label}: 0/1 runs pass every gate (single-repeat sweep requires 1/1)`);
    else fail(`${label}: ${c.passed}/${c.usable} runs pass every gate, ${c.short} short`);
  }
  for (const c of cases.filter((x) => x.verdict === "flag")) lines.push(`FLAG ${c.id}${c.holdout ? " (held out)" : ""}: ${c.passed}/${c.usable} runs pass every gate, 1 short`);
  for (const [id, c] of Object.entries(b.cases)) {
    if (c.infraLost) lines.push(`NOTE ${id}: ${c.infraLost} of ${c.runs} runs lost to infrastructure, left out`);
    if (c.runs >= RELEASE_POLICY.stratified.panelRepeats && c.usable > 0 && c.usable < RELEASE_POLICY.stratified.minPanelUsable) {
      fail(`${id}: only ${c.usable} of ${c.runs} runs usable after infrastructure loss (5-repeat cases need at least ${RELEASE_POLICY.stratified.minPanelUsable})`);
    }
  }

  // Bounded infrastructure loss gate across the suite.
  const totalScheduledRuns = Object.values(b.cases).reduce((s, c) => s + c.runs, 0);
  const totalInfraLost = Object.values(b.cases).reduce((s, c) => s + c.infraLost, 0);
  const infraCap = maxInfraLoss(totalScheduledRuns);
  const infraRate = totalScheduledRuns > 0 ? Math.round((totalInfraLost / totalScheduledRuns) * 1000) / 1000 : 0;
  const infraPass = totalScheduledRuns > 0 && totalInfraLost <= infraCap;
  const infraLoss: InfraLossSummary = { lost: totalInfraLost, total: totalScheduledRuns, cap: infraCap, rate: infraRate, pass: infraPass };
  if (totalScheduledRuns > 0) {
    const pctText = `${Math.round(infraRate * 1000) / 10}%`;
    if (infraPass) ok(`infrastructure loss: ${totalInfraLost}/${totalScheduledRuns} runs (${pctText}), within the ${RELEASE_POLICY.maxInfraLossShare * 100}% cap (at most ${infraCap})`);
    else fail(`infrastructure loss: ${totalInfraLost}/${totalScheduledRuns} runs (${pctText}) exceed the ${RELEASE_POLICY.maxInfraLossShare * 100}% cap (at most ${infraCap} lost runs)`);
  }

  const inSample = cases.filter((c) => !c.holdout);
  const flags = cases.filter((c) => c.verdict === "flag").length;
  const regressions = cases.filter((c) => c.verdict === "regression").length;
  const multiInSample = inSample.filter((c) => c.usable >= 2);
  const flagBase = multiInSample.length > 0 ? multiInSample.length : inSample.length;
  const cap = maxFlags(flagBase);
  if (flags > cap) fail(`${flags} cases flagged; the policy allows ${cap} (a tenth of ${flagBase} ${isStratified ? "in-sample panel " : ""}cases)`);

  const pooled = b.totals.pooled;
  const pooledLine = `pooled all-gates pass rate ${pooled.passed}/${pooled.runs}, 95% CI ${pooled.lower ?? "n/a"} to ${pooled.upper ?? "n/a"} (lower bound needs ${RELEASE_POLICY.pooledFloor})`;
  if (pooled.lower !== null && pooled.lower >= RELEASE_POLICY.pooledFloor) ok(pooledLine);
  else fail(pooledLine);

  // Lift over the scripted run.
  const control = b.controls?.[RELEASE_POLICY.liftOver];
  let lift: ReleaseVerdict["lift"] = null;
  if (!control) fail(`the run has no ${RELEASE_POLICY.liftOver} control arm to measure the agent's lift over; run it with --arm agent,${RELEASE_POLICY.liftOver}`);
  else {
    const g = control.lift.gates;
    const h = control.lift.judge;
    lift = { gates: { mean: g?.mean ?? null, low: g?.low ?? null }, judge: { mean: h.mean, low: h.low } };
    if (control.repeats) {
      const rows = Object.entries(control.repeats);
      const bad: [string, string][] = [];
      for (const [id, r] of rows) {
        const usable = r.usable ?? (r.runs > 0 ? r.runs : 0);
        if (r.runs < 1 || usable < 1) {
          bad.push([id, `no usable run (${r.runs} run${r.runs === 1 ? "" : "s"}, lost to infrastructure)`]);
        } else if (r.runs >= 2 && r.runs < RELEASE_POLICY.repeats && !r.matched) {
          bad.push([id, `${r.runs} runs that don't match; the policy needs ${RELEASE_POLICY.repeats}, or matching probe runs`]);
        }
      }
      for (const [id, why] of bad) fail(`${RELEASE_POLICY.liftOver} arm, ${id}: ${why}`);
      if (!bad.length) {
        const single = rows.filter(([, r]) => r.runs === 1).length;
        const early = rows.filter(([, r]) => r.runs >= 2 && r.runs < RELEASE_POLICY.repeats && r.matched).length;
        const fullCount = rows.length - single - early;
        if (single === rows.length) ok(`${RELEASE_POLICY.liftOver} arm repeats: ${single} of ${rows.length} deterministic cases ran once (single-run deterministic policy)`);
        else if (single === 0) ok(`${RELEASE_POLICY.liftOver} arm repeats: ${early} of ${rows.length} cases matched byte for byte in 2 runs, ${fullCount} ran ${RELEASE_POLICY.repeats} or more`);
        else ok(`${RELEASE_POLICY.liftOver} arm repeats: ${single} ran once, ${early} matched in multi-run probe, ${fullCount} ran ${RELEASE_POLICY.repeats} or more`);
      }
    }
    if (!g) fail(`the ${RELEASE_POLICY.liftOver} lift has no per-case interval for the hard gates; re-summarize the run with this harness`);
    else {
      const gl = `all-gates lift over the ${RELEASE_POLICY.liftOver} run ${ci(g)} per case, over ${g.n} cases (lower bound needs to be above 0)`;
      if (g.low !== null && g.low > 0) ok(gl);
      else fail(gl);
    }
    const hl = `headline judge lift over the ${RELEASE_POLICY.liftOver} run ${ci(h)} per case`;
    if (!RELEASE_POLICY.narrationLift) lines.push(`REPORT ${hl} (narration is outside the gate)`);
    else if (h.low !== null && h.low > 0) ok(`${hl} (lower bound needs to be above 0)`);
    else fail(`${hl} (lower bound needs to be above 0)`);
    const drag = (control.lift.judgeByCase ?? []).filter((d) => d.diff < 0).slice(0, LIFT_DRAG_SHOWN);
    if (drag.length) lines.push(`REPORT headline judge lift by case, most negative first: ${drag.map((d) => `${d.id} ${d.diff} (agent ${d.agent}, ${RELEASE_POLICY.liftOver} ${d.control})`).join("; ")}`);
    else if (!control.lift.judgeByCase) lines.push(`REPORT headline judge lift by case: not recorded in this run; re-summarize it with this harness`);
    lines.push(`REPORT page judge lift over the ${RELEASE_POLICY.liftOver} run ${ci(control.lift.page)} (not a release criterion)`);
  }

  // Judges.
  const j = b.totals.judge;
  const judgePass = j.mean !== null && j.low !== null && j.mean >= RELEASE_POLICY.judgeMean && j.low >= RELEASE_POLICY.judgeLower;
  const judgeLine = `headline judge pooled mean ${j.mean ?? "n/a"} (needs ${RELEASE_POLICY.judgeMean}), 95% CI ${j.low ?? "n/a"} to ${j.high ?? "n/a"}, lower bound ${j.low ?? "n/a"} (needs ${RELEASE_POLICY.judgeLower}), over ${j.n} in-sample runs`;
  if (judgePass) ok(judgeLine);
  else fail(j.n === 0 ? "the headline judge scored no run" : judgeLine);
  const p = b.totals.page;
  const pageLine = `page judge pooled mean ${p.mean ?? "n/a"} (needs to be above ${RELEASE_POLICY.pageAbove}), 95% CI ${p.low ?? "n/a"} to ${p.high ?? "n/a"}`;
  if (p.mean !== null && p.mean > RELEASE_POLICY.pageAbove) ok(pageLine);
  else fail(p.n === 0 ? "the page judge scored no run" : pageLine);
  judgeLines(b, ctx, fail, ok);

  if (ctx.knownFailures !== undefined) {
    if (ctx.knownFailures > 0) fail(`tests/known-failures.json lists ${ctx.knownFailures} guard${ctx.knownFailures === 1 ? "" : "s"} the tool doesn't meet yet; a release needs none`);
    else ok("no known failures: every guard in tests/ and the trials passes");
  }
  for (const [arm, v] of Object.entries(b.controls ?? {})) if (arm !== RELEASE_POLICY.liftOver) lines.push(`REPORT ${arm} arm: pooled ${v!.totals.pooled.passed}/${v!.totals.pooled.runs} runs pass every gate; headline judge ${v!.totals.judge.mean ?? "n/a"} (not a release criterion)`);

  const strictN = cases.filter((c) => c.usable > 0 && c.short === 0).length;
  const strict = `${strictN}/${cases.length}`;
  lines.push(`REPORT hard gates, k of n: ${cases.length - flags - regressions} cases clean, ${flags} flagged (1 short), ${regressions} regressed (0/1 or 2+ short); every gate in every repeat: ${strict} cases (not a release criterion)`);

  // Explicit statistical scope and power trade-offs.
  const scope = statisticalScope(b, cases);
  lines.push(`REPORT statistical scope (${scope.mode}): ${scope.totalCases} cases (${scope.sweepCases} at 1x sweep + ${scope.panelCases} at ${b.schedule?.panelRepeats ?? b.repeats}x, ${scope.inSampleRuns} in-sample agent runs)`);
  lines.push(`REPORT catches: ${scope.catches.join("; ")}`);
  lines.push(`REPORT does not catch: ${scope.doesNotCatch.join("; ")}`);

  const pass = !lines.some((l) => l.startsWith("FAIL "));
  lines.push(`RELEASE ${pass ? "PASS" : "FAIL"}`);
  return {
    pass,
    lines,
    cases,
    strict,
    judge: { mean: j.mean, low: j.low, high: j.high, pass: judgePass },
    page: { mean: p.mean, low: p.low, high: p.high },
    lift,
    infraLoss,
    scope,
    ...(control?.cases ? { scriptedCases: control.cases } : {}),
  };
}

export interface ReleaseScriptedSummary {
  cases?: Record<string, CaseSummary>;
  judgeByCase?: CaseDiff[];
  pageByCase?: CaseDiff[];
  gatesByCase?: CaseDiff[];
}

// What a release pass records: the commit and digests it passed on, and the numbers behind it.
export interface ReleaseRecord {
  schema: "agent-readiness/release-record@1";
  checkedAt: string;
  verdict: "PASS" | "FAIL";
  binding: Binding | null;
  instrument: Baseline["instrument"];
  repeats: number;
  schedule?: ScheduleSummary;
  scope?: StatisticalScope;
  infraLoss?: InfraLossSummary;
  recordedAt: string;
  lines: string[];
  // Per-case scripted control scores and lift breakdowns, when recorded in the baseline.
  scripted?: ReleaseScriptedSummary;
}

export function releaseRecord(b: Baseline, v: ReleaseVerdict, checkedAt: string): ReleaseRecord {
  const control = b.controls?.[RELEASE_POLICY.liftOver];
  const scripted: ReleaseScriptedSummary = {
    ...(control?.cases ? { cases: control.cases } : {}),
    ...(control?.lift.judgeByCase ? { judgeByCase: control.lift.judgeByCase } : {}),
    ...(control?.lift.pageByCase ? { pageByCase: control.lift.pageByCase } : {}),
    ...(control?.lift.gatesByCase ? { gatesByCase: control.lift.gatesByCase } : {}),
  };
  return {
    schema: "agent-readiness/release-record@1",
    checkedAt,
    verdict: v.pass ? "PASS" : "FAIL",
    binding: b.binding ?? null,
    instrument: b.instrument,
    repeats: b.repeats,
    ...(b.schedule ? { schedule: b.schedule } : {}),
    scope: v.scope,
    infraLoss: v.infraLoss,
    recordedAt: b.recordedAt,
    lines: v.lines,
    ...(Object.keys(scripted).length ? { scripted } : {}),
  };
}
