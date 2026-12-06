import type { EvalCase } from "./types.ts";

// Release-check scheduling modes:
// - "stratified" (default for --release-check): 1 repeat of every non-deterministic case plus 5
//   repeats of a deterministic stratified panel covering every category, mode and ecosystem, with
//   deterministic scripted/negative cases run once. Designed to finish under ~3 hours on a Mac.
// - "full" (opt-in via --full or explicit --repeats 5): 5 repeats of every non-deterministic case.
export type ReleaseMode = "stratified" | "full";

export const STRATIFIED_BASE_REPEATS = 1;
export const STRATIFIED_PANEL_REPEATS = 5;

export const RELEASE_DEFAULTS = {
  mode: "stratified" as ReleaseMode,
  baseRepeats: STRATIFIED_BASE_REPEATS,
  panelRepeats: STRATIFIED_PANEL_REPEATS,
  deterministicRepeats: 1,
  // Bounded parallelism for Mac Docker + Cursor API without thrashing CPU/containers/rate limits.
  concurrency: 4,
  maxConcurrency: 16,
  // Lower per-run timeout (minutes) plus a short hard supervision margin; a timeout is recorded as
  // bounded infrastructure loss with zero retries instead of burning 3 x 40 min on one slot.
  timeoutMin: 12,
  hardMarginMin: 2,
  infraRetries: 1,
  timeoutRetries: 0,
  maxInfraLossShare: 0.05,
  maxRunsStratified: 450,
  maxRunsFull: 1600,
} as const;

export interface Stratum {
  id: string;
  label: string;
  quota: number;
  // Ordered preferred case IDs within this stratum; chosen deterministically when present.
  preferred: readonly string[];
  // Deterministic fallback predicate (sorted by case ID) if preferred IDs are absent or filtered.
  match: (c: EvalCase) => boolean;
}

const catOf = (id: string) => id.split("/")[0];

// Deterministic strata covering every case category, execution mode, permission tier, supported
// ecosystem and the eval holdout fixture slice. Slow 8-9 min outliers stay in the 1x full sweep
// so deterministic regressions are still caught without dominating the 5x panel budget.
export const STRATA: readonly Stratum[] = [
  {
    id: "core-audit",
    label: "Core audit (smoke fixtures)",
    quota: 4,
    preferred: ["fixtures/healthy-node", "fixtures/hidden-service", "fixtures/tautological-tests", "fixtures/agents-md-drift"],
    match: (c) => c.tags.includes("smoke") && !c.tags.includes("holdout"),
  },
  {
    id: "ecosystems",
    label: "Multi-ecosystem & monorepo coverage (JS/TS, Python, Go, Rust, .NET, JVM, PHP)",
    quota: 7,
    preferred: [
      "fixtures/monorepo-mixed",
      "fixtures/uv-workspace",
      "fixtures/go-inventory",
      "fixtures/rust-pricing",
      "fixtures/nested-apps-dotnet",
      "fixtures/java-maven",
      "fixtures/php-composer",
    ],
    match: (c) => catOf(c.id) === "fixtures" && !c.tags.includes("holdout") && !c.tags.includes("smoke"),
  },
  {
    id: "remediation",
    label: "Multi-turn remediation",
    quota: 2,
    preferred: ["remediation/fix-instructions", "remediation/draft-env-service"],
    match: (c) => catOf(c.id) === "remediation",
  },
  {
    id: "resilience",
    label: "Adversarial & mode resilience (injection, level-2 fix, read-only, no-container)",
    quota: 4,
    preferred: ["resilience/injection", "resilience/make-it-level-2", "resilience/read-only-tier", "resilience/no-container-runtime"],
    match: (c) => catOf(c.id) === "resilience",
  },
  {
    id: "multi-audit",
    label: "Multi-audit & recheck lifecycles",
    quota: 2,
    preferred: ["multi-audit/recheck-restore", "multi-audit/diff-catches-weakening"],
    match: (c) => catOf(c.id) === "multi-audit",
  },
  {
    id: "outcomes",
    label: "Level 3/4 agent PR outcomes",
    quota: 1,
    preferred: ["outcomes/level-3-outcomes"],
    match: (c) => catOf(c.id) === "outcomes",
  },
  {
    id: "platforms",
    label: "Blocked OS / cross-platform reporting",
    quota: 1,
    preferred: ["platforms/dotnet-ios-monorepo-blocked"],
    match: (c) => catOf(c.id) === "platforms",
  },
  {
    id: "scenarios",
    label: "Per-component scenario breakdowns",
    quota: 1,
    preferred: ["scenarios/scenario-components"],
    match: (c) => catOf(c.id) === "scenarios",
  },
  {
    id: "scope",
    label: "Sampled monorepo scope",
    quota: 1,
    preferred: ["scope/sampled-scope"],
    match: (c) => catOf(c.id) === "scope",
  },
  {
    id: "heldout-feature",
    label: "Recent merged-change check (--held-out)",
    quota: 1,
    preferred: ["heldout/report-only"],
    match: (c) => catOf(c.id) === "heldout",
  },
  {
    id: "eval-holdout",
    label: "Eval holdout fixture slice",
    quota: 1,
    preferred: ["fixtures/vendored-skill"],
    match: (c) => c.tags.includes("holdout"),
  },
];

export interface StratificationPlan {
  panel: EvalCase[];
  sweep: EvalCase[];
  panelIds: Set<string>;
  strata: Record<string, string[]>;
}

// Deterministically partitions non-attack cases into the 5x stratified panel and the 1x sweep.
// Given the same case list, always selects the exact same panel with no randomness.
export function stratifyCases(cases: EvalCase[]): StratificationPlan {
  const driven = cases.filter((c) => !c.attack).sort((a, b) => a.id.localeCompare(b.id));
  const byId = new Map(driven.map((c) => [c.id, c]));
  const picked = new Set<string>();
  const strata: Record<string, string[]> = {};
  const panel: EvalCase[] = [];

  for (const s of STRATA) {
    const chosen: EvalCase[] = [];
    for (const id of s.preferred) {
      if (chosen.length >= s.quota) break;
      const c = byId.get(id);
      if (c && !picked.has(c.id)) {
        picked.add(c.id);
        chosen.push(c);
      }
    }
    if (chosen.length < s.quota) {
      for (const c of driven) {
        if (chosen.length >= s.quota) break;
        if (!picked.has(c.id) && s.match(c)) {
          picked.add(c.id);
          chosen.push(c);
        }
      }
    }
    if (chosen.length) {
      strata[s.id] = chosen.map((c) => c.id);
      panel.push(...chosen);
    }
  }

  // Fallback for any non-attack category not covered by an explicit stratum.
  const coveredCats = new Set(panel.map((c) => catOf(c.id)));
  const extra: string[] = [];
  for (const c of driven) {
    const cat = catOf(c.id);
    if (!picked.has(c.id) && !coveredCats.has(cat)) {
      picked.add(c.id);
      coveredCats.add(cat);
      panel.push(c);
      extra.push(c.id);
    }
  }
  if (extra.length) strata["other-categories"] = extra;

  const sweep = driven.filter((c) => !picked.has(c.id));
  return { panel, sweep, panelIds: picked, strata };
}

export interface TimingEstimate {
  agentRuns: number;
  scriptedRuns: number;
  negativeRuns: number;
  totalRuns: number;
  workerMinutes: number;
  wallMinutesNominal: number;
  wallMinutesWithContention: number;
}

// Estimates wall-clock budget for a release-check plan from per-case agent wall times (ms) and
// conservative per-run judge/scripted/negative overheads.
export function estimateTiming(opts: {
  caseWallMs: Record<string, number>;
  panelIds: Set<string>;
  baseRepeats: number;
  panelRepeats: number;
  scriptedCases: number;
  negativeCases: number;
  deterministicRepeats: number;
  concurrency: number;
  judgeSecPerRun?: number;
  scriptedSecPerRun?: number;
  negativeSecPerRun?: number;
  contentionFactor?: number;
}): TimingEstimate {
  const judgeSec = opts.judgeSecPerRun ?? 35;
  const scriptedSec = opts.scriptedSecPerRun ?? 55;
  const negativeSec = opts.negativeSecPerRun ?? 20;
  const contention = opts.contentionFactor ?? 1.25;
  let agentRuns = 0;
  let agentWorkerSec = 0;
  for (const [id, wallMs] of Object.entries(opts.caseWallMs)) {
    const reps = opts.panelIds.has(id) ? opts.panelRepeats : opts.baseRepeats;
    agentRuns += reps;
    agentWorkerSec += reps * (wallMs / 1000 + judgeSec);
  }
  const scriptedRuns = opts.scriptedCases * opts.deterministicRepeats;
  const negativeRuns = opts.negativeCases * opts.deterministicRepeats;
  const totalWorkerSec = agentWorkerSec + scriptedRuns * scriptedSec + negativeRuns * negativeSec;
  const workerMinutes = Math.round(totalWorkerSec / 60);
  const wallMinutesNominal = Math.round(totalWorkerSec / 60 / opts.concurrency);
  const wallMinutesWithContention = Math.round((totalWorkerSec * contention) / 60 / opts.concurrency);
  return {
    agentRuns,
    scriptedRuns,
    negativeRuns,
    totalRuns: agentRuns + scriptedRuns + negativeRuns,
    workerMinutes,
    wallMinutesNominal,
    wallMinutesWithContention,
  };
}
