import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { HILL_CLIMB_MIN_REPEATS } from "./baseline.ts";
import { RELEASE_DEFAULTS, STRATIFIED_BASE_REPEATS, STRATIFIED_PANEL_REPEATS, stratifyCases } from "./stratify.ts";
import type { ReleaseMode, StratificationPlan } from "./stratify.ts";
import type { Arm, EvalCase } from "./types.ts";

const CASES = join(dirname(fileURLToPath(import.meta.url)), "..", "cases");
const ARMS: Arm[] = ["agent", "skill-off", "scripted", "no-docker"];

export interface Job {
  c: EvalCase;
  m: string;
  r: number;
  arm: Arm;
}

export async function loadCases(): Promise<EvalCase[]> {
  const out: EvalCase[] = [];
  for (const f of readdirSync(CASES).filter((x) => x.endsWith(".ts")).sort()) {
    const mod = (await import(join(CASES, f))) as { cases?: EvalCase[]; default?: EvalCase };
    const list = mod.cases ?? (mod.default ? [mod.default] : []);
    const prefix = basename(f, ".ts");
    for (const c of list) out.push({ ...c, id: `${prefix}/${c.id}` });
  }
  return out;
}

export function select(all: EvalCase[], flags: Record<string, string | true>): EvalCase[] {
  const tag = typeof flags.tag === "string" ? flags.tag : undefined;
  const only = typeof flags.case === "string" ? flags.case.split(",") : undefined;
  // A hill-climb round never sees the held-out cases unless asked to report them.
  const holdoutOut = Boolean(flags["hill-climb"]) && !flags["include-holdout"];
  return all.filter((c) => (!tag || c.tags.includes(tag as EvalCase["tags"][number])) && (!only || only.some((o) => c.id === o || c.id.endsWith("/" + o))) && !(holdoutOut && c.tags.includes("holdout")));
}

// Deterministic cases (the scripted control arm and scripted negative/attack cases) run once by
// default: repeating deterministic checks wastes worker budget without adding signal. Passing
// --deterministic-repeats >= 2 opts into multi-run byte-for-byte fingerprint verification.
export const DETERMINISTIC_REPEATS = RELEASE_DEFAULTS.deterministicRepeats;

export function deterministic(j: Pick<Job, "c" | "arm">): boolean {
  return Boolean(j.c.attack) || j.arm === "scripted";
}

// Every run a uniform-repeat selection makes: each driven case once per arm, model and repeat (the
// scripted arm has no model), and each scripted negative case once per repeat. With `probe` below
// `repeats`, deterministic jobs stop at `probe` repeats; when `probe >= 2`, restOf() plans the
// remaining repeats if the probe fingerprints differ.
export function planJobs(selected: EvalCase[], arms: Arm[], models: string[], repeats: number, probe = repeats): Job[] {
  const driven = selected.filter((c) => !c.attack);
  const scripted = selected.filter((c) => c.attack);
  const upTo = (arm: Arm, attack: boolean) => (attack || arm === "scripted" ? Math.min(repeats, probe) : repeats);
  return [
    ...driven.flatMap((c) => arms.flatMap((arm) => (arm === "scripted" ? ["scripted"] : models).flatMap((m) => Array.from({ length: upTo(arm, false) }, (_, i) => ({ c, m, r: i + 1, arm }))))),
    ...scripted.flatMap((c) => Array.from({ length: upTo("agent", true) }, (_, i) => ({ c, m: "scripted", r: i + 1, arm: "agent" as Arm }))),
  ];
}

export interface StratifiedPlanOptions {
  baseRepeats?: number;
  panelRepeats?: number;
  deterministicRepeats?: number;
  panelIds?: Set<string>;
}

export interface StratifiedJobs {
  jobs: Job[];
  worstCase: number;
  plan: StratificationPlan;
}

// Heavy-first weight for non-deterministic cases so slow multi-turn/remediation and 5x panel runs
// start early and fast deterministic scripted/negative jobs fill the tail across concurrent workers.
function jobWeight(c: EvalCase, isPanel: boolean): number {
  let w = isPanel ? 20 : 10;
  if (c.remediation) w += 6;
  if (c.turns.length > 1) w += 4;
  if (c.id === "fixtures/standalone-nested-mixed" || c.id === "fixtures/kotlin-gradle" || c.id === "fixtures/java-maven" || c.id === "fixtures/dotnet-xunit") w += 8;
  return w;
}

// Plans a stratified release run: every non-deterministic case gets `baseRepeats` (1) while cases
// in the deterministic stratified panel get `panelRepeats` (5). Deterministic scripted/negative
// cases run `deterministicRepeats` (1) times.
export function planStratifiedJobs(selected: EvalCase[], arms: Arm[], models: string[], opts: StratifiedPlanOptions = {}): StratifiedJobs {
  const baseRepeats = opts.baseRepeats ?? STRATIFIED_BASE_REPEATS;
  const panelRepeats = opts.panelRepeats ?? STRATIFIED_PANEL_REPEATS;
  const detRepeats = opts.deterministicRepeats ?? DETERMINISTIC_REPEATS;
  const plan = stratifyCases(selected);
  const panelIds = opts.panelIds ?? plan.panelIds;

  const driven = selected.filter((c) => !c.attack);
  const negative = selected.filter((c) => c.attack);
  const agentArms = arms.filter((a) => a !== "scripted");
  const hasScriptedArm = arms.includes("scripted");

  // Schedule non-deterministic jobs heavy-first, interleaved by repeat round so panel cases spread
  // across workers instead of bunching at the tail.
  const orderedDriven = [...driven].sort((a, b) => jobWeight(b, panelIds.has(b.id)) - jobWeight(a, panelIds.has(a.id)) || a.id.localeCompare(b.id));
  const agentJobs: Job[] = [];
  const maxAgentReps = Math.max(baseRepeats, panelRepeats);
  for (let r = 1; r <= maxAgentReps; r++) {
    for (const c of orderedDriven) {
      const target = panelIds.has(c.id) ? panelRepeats : baseRepeats;
      if (r > target) continue;
      for (const arm of agentArms) {
        for (const m of models) agentJobs.push({ c, m, r, arm });
      }
    }
  }

  const detCount = Math.min(detRepeats, maxAgentReps);
  const scriptedArmJobs: Job[] = hasScriptedArm
    ? driven.flatMap((c) => Array.from({ length: detCount }, (_, i) => ({ c, m: "scripted", r: i + 1, arm: "scripted" as Arm })))
    : [];
  const negativeJobs: Job[] = negative.flatMap((c) => Array.from({ length: detCount }, (_, i) => ({ c, m: "scripted", r: i + 1, arm: "agent" as Arm })));

  const jobs = [...agentJobs, ...scriptedArmJobs, ...negativeJobs];
  // Only multi-run probes (detRepeats >= 2) can fall back to panelRepeats; detRepeats === 1 never falls back.
  const fallbackExtra = detRepeats >= 2 && detRepeats < panelRepeats ? (scriptedArmJobs.length / detCount + negativeJobs.length / detCount) * (panelRepeats - detCount) : 0;
  return { jobs, worstCase: jobs.length + fallbackExtra, plan };
}

// The repeats a deterministic job's case still needs after its probe, from probe + 1 to repeats.
export function restOf(j: Job, probe: number, repeats: number): Job[] {
  return Array.from({ length: Math.max(0, repeats - probe) }, (_, i) => ({ ...j, r: probe + i + 1 }));
}

export type ProbeOutcome = { matched: true } | { matched: false; why: string };

// Whether a case's multi-run probe may stand for every repeat: all of them finished, none was lost
// to infrastructure, each has a fingerprint, and the fingerprints are the same.
export function probeOutcome(runs: { fingerprint?: string | null; infra?: { lost: boolean } | null; error: string | null }[], probe: number): ProbeOutcome {
  if (runs.length < probe) return { matched: false, why: `${runs.length} of ${probe} probe runs left a result` };
  if (runs.some((r) => r.infra?.lost)) return { matched: false, why: "a probe run was lost to infrastructure" };
  if (runs.some((r) => !r.fingerprint)) return { matched: false, why: "a probe run has no fingerprint" };
  if (new Set(runs.map((r) => r.fingerprint)).size > 1) return { matched: false, why: "the probe runs differ" };
  return { matched: true };
}

export interface ResolvedRunOptions {
  releaseCheckLive: boolean;
  enforceRelease: boolean;
  mode: ReleaseMode;
  models: string[];
  arms: Arm[];
  tag?: string;
  repeats: number;
  baseRepeats: number;
  panelRepeats: number;
  deterministicRepeats: number;
  concurrency: number;
  timeoutMin: number;
  hardMarginMin: number;
  infraRetries: number;
  maxRuns: number;
}

function positiveInt(raw: string | true | undefined, fallback: number, name: string, opts: { min?: number; max?: number } = {}): number {
  const min = opts.min ?? 1;
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || (opts.max !== undefined && n > opts.max)) {
    const range = opts.max !== undefined ? `between ${min} and ${opts.max}` : `${min} or more`;
    throw new Error(`--${name} ${String(raw)} must be a whole number ${range}.`);
  }
  return n;
}

function positiveNumber(raw: string | true | undefined, fallback: number, name: string): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`--${name} ${String(raw)} must be a positive number.`);
  return n;
}

// Resolves and validates CLI flags for an eval run, applying the <3h Mac defaults for live
// `--release-check` runs while preserving `--full` / explicit `--repeats` opt-in.
export function resolveRunOptions(flags: Record<string, string | true>, defaultModel: string): ResolvedRunOptions {
  const releaseCheckLive = flags["release-check"] === true;
  const enforceRelease = releaseCheckLive || Boolean(flags.release);
  const explicitRepeats = flags.repeats !== undefined;
  const fullRequested = Boolean(flags.full);
  const stratifiedRequested = Boolean(flags.stratified);

  if (flags["hill-climb"] && stratifiedRequested) {
    throw new Error("--hill-climb can't be combined with --stratified; hill-climb rounds need 5 repeats on every targeted case.");
  }

  let mode: ReleaseMode;
  if (stratifiedRequested) mode = "stratified";
  else if (fullRequested || explicitRepeats) mode = "full";
  else if (releaseCheckLive) mode = "stratified";
  else mode = "full";

  const models = String(flags.model ?? defaultModel).split(",").filter(Boolean);
  const defaultArms = releaseCheckLive ? "agent,scripted" : "agent";
  const arms = String(flags.arm ?? defaultArms).split(",").filter(Boolean) as Arm[];
  for (const a of arms) if (!ARMS.includes(a)) throw new Error(`Unknown --arm ${a}; use ${ARMS.join(", ")}.`);

  const baseRepeats = mode === "stratified" ? STRATIFIED_BASE_REPEATS : positiveInt(flags.repeats, releaseCheckLive || fullRequested ? 5 : 1, "repeats");
  const panelRepeats = mode === "stratified" ? positiveInt(flags["panel-repeats"], STRATIFIED_PANEL_REPEATS, "panel-repeats") : baseRepeats;
  const repeats = baseRepeats;

  if (flags["hill-climb"] && repeats < HILL_CLIMB_MIN_REPEATS) {
    throw new Error(`--hill-climb needs --repeats ${HILL_CLIMB_MIN_REPEATS} or more; ${repeats} can't tell a change from a flake.`);
  }

  const deterministicRepeats = positiveInt(flags["deterministic-repeats"], DETERMINISTIC_REPEATS, "deterministic-repeats", { min: 1 });
  const concurrency = positiveInt(flags.concurrency, releaseCheckLive ? RELEASE_DEFAULTS.concurrency : 2, "concurrency", { min: 1, max: RELEASE_DEFAULTS.maxConcurrency });
  const timeoutMin = positiveNumber(flags["timeout-min"], releaseCheckLive ? RELEASE_DEFAULTS.timeoutMin : 30, "timeout-min");
  const hardMarginMin = RELEASE_DEFAULTS.hardMarginMin;
  const infraRetries = positiveInt(flags["infra-retries"], releaseCheckLive ? RELEASE_DEFAULTS.infraRetries : 2, "infra-retries", { min: 0 });
  const defaultMaxRuns = releaseCheckLive
    ? mode === "stratified"
      ? RELEASE_DEFAULTS.maxRunsStratified
      : RELEASE_DEFAULTS.maxRunsFull
    : mode === "stratified"
      ? RELEASE_DEFAULTS.maxRunsStratified
      : 120;
  const maxRuns = positiveInt(flags["max-runs"], defaultMaxRuns, "max-runs", { min: 1 });
  const tag = typeof flags.tag === "string" ? flags.tag : releaseCheckLive && typeof flags.case !== "string" ? "full" : undefined;

  return {
    releaseCheckLive,
    enforceRelease,
    mode,
    models,
    arms,
    tag,
    repeats,
    baseRepeats,
    panelRepeats,
    deterministicRepeats,
    concurrency,
    timeoutMin,
    hardMarginMin,
    infraRetries,
    maxRuns,
  };
}
