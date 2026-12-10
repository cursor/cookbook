import { ghGraphql, ghPagedLines } from "./gh.ts";
import { wilsonBound } from "./mutate.ts";
import type { Rubric } from "./rubric.ts";
import type { Component, OutcomeStats, OutcomesSnapshot, PrRecord, RateValue, RevertsSnapshot, Targets } from "./types.ts";
import { addDays, fail, fmtShortDate, median, nowIso, readJson, sha256, stableStringify, today } from "./util.ts";

export interface Filter {
  branchPrefixes: string[];
  labels: string[];
  authors: string[];
  coAuthorTrailers: string[];
}

export interface ExtendedPrRecord extends PrRecord {
  authorKind?: "user" | "service_account" | "app" | string;
  isDraft?: boolean;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  closedAt?: string | null;
}

function authorMatchesFilter(prAuthor: string, filterAuthor: string, caseInsensitive = false): boolean {
  const rawPr = prAuthor.trim();
  const rawFilter = filterAuthor.trim();
  if (!rawPr || !rawFilter) return false;
  const a = caseInsensitive ? rawPr.toLowerCase() : rawPr;
  const f = caseInsensitive ? rawFilter.toLowerCase() : rawFilter;
  if (a === f) return true;
  // App and service accounts may be formatted as `app/<name>`; allow matching by raw `<name>` or `app/<name>`.
  const stripApp = (s: string) => (s.toLowerCase().startsWith("app/") ? s.slice(4) : s);
  const aStripped = stripApp(a);
  const fStripped = stripApp(f);
  return aStripped === fStripped || aStripped === f || a === fStripped;
}

export function isAgentPr(pr: PrRecord, f: Filter): boolean {
  if (f.branchPrefixes.some((p) => pr.headRefName.startsWith(p))) return true;
  if (f.labels.some((l) => pr.labels.includes(l))) return true;
  if (f.authors.some((a) => authorMatchesFilter(pr.author, a))) return true;
  if (f.coAuthorTrailers.some((t) => (pr.coAuthors ?? []).some((c) => coAuthorMatches(c, t)))) return true;
  return false;
}

// Whole words, so "Cursor" matches "Cursor Agent" and a one-letter filter doesn't match every name.
export function coAuthorMatches(name: string, trailer: string): boolean {
  const t = trailer.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return t.length > 0 && new RegExp(`(^|[^\\w])${t}([^\\w]|$)`, "i").test(name);
}

export function emptyStats(): OutcomeStats {
  return { opened: 0, merged: 0, firstTimeCiPass: 0, firstTimeCiKnown: 0, changesRequested: 0, medianDaysToMerge: null, addingPaths: {}, mergedByActivity: {} };
}

// A revert that landed before the merge reverted something else, such as an earlier PR's commit.
export function revertedWithin(pr: PrRecord, days: number): boolean {
  if (!pr.mergedAt || !pr.revertedAt) return false;
  const after = Date.parse(pr.revertedAt) - Date.parse(pr.mergedAt);
  return after >= 0 && after <= days * 86400000;
}

export function stats(prs: PrRecord[], rubric: Rubric, pathPatterns: string[]): OutcomeStats {
  const s = emptyStats();
  const days: number[] = [];
  const revertDays = rubric.outcomes.revertDays;
  if (revertDays !== undefined) {
    s.reverted = 0;
    s.revertKnown = 0;
  }
  for (const pr of prs) {
    s.opened++;
    if (pr.mergedAt) {
      s.merged++;
      days.push((Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 86400000);
      for (const [activity, labels] of Object.entries(rubric.outcomes.activityLabels)) {
        if (pr.labels.some((l) => labels.includes(l.toLowerCase()))) s.mergedByActivity[activity] = (s.mergedByActivity[activity] ?? 0) + 1;
      }
      if (revertDays !== undefined && pr.revertedAt !== undefined) {
        s.revertKnown!++;
        if (revertedWithin(pr, revertDays)) s.reverted!++;
      }
    }
    if (pr.firstCheck) {
      s.firstTimeCiKnown++;
      if (pr.firstCheck === "success") s.firstTimeCiPass++;
    }
    if (pr.changesRequested) s.changesRequested++;
    for (const p of pathPatterns) if (pr.files.some((f) => f === p || f.endsWith("/" + p))) s.addingPaths[p] = (s.addingPaths[p] ?? 0) + 1;
  }
  const m = median(days);
  s.medianDaysToMerge = m === null ? null : Math.round(m * 10) / 10;
  return s;
}

export function componentsTouched(pr: PrRecord, comps: Component[]): string[] {
  const out = new Set<string>();
  for (const f of pr.files) {
    let best: Component | null = null;
    for (const c of comps) {
      if ((c.path === "." || f.startsWith(c.path + "/")) && (!best || c.path.length > best.path.length)) best = c;
    }
    if (best) out.add(best.id);
  }
  return [...out];
}

// Reverts are reported, never scored under 2026-12-beta. Without a revert field on any PR record
// nothing was looked for, so the rates are left out rather than shown as zero.
function revertsOf(rubric: Rubric, inWindow: PrRecord[], agent: PrRecord[], to: string, source: "gh" | "origin" | "file", unavailable?: string, limited?: string): RevertsSnapshot | undefined {
  const days = rubric.outcomes.revertDays;
  if (days === undefined) return undefined;
  const looked = inWindow.some((p) => p.revertedAt !== undefined);
  const why = unavailable ?? (looked ? undefined : source === "file" ? "the recorded PR file has no revertedAt fields" : "reverts weren't looked for");
  const merged = agent.filter((p) => p.mergedAt);
  return {
    days,
    agent: why ? [] : merged.filter((p) => revertedWithin(p, days)).map((p) => ({ number: p.number, by: p.revertedBy ?? "a revert" })),
    mergedRecently: merged.filter((p) => p.mergedAt!.slice(0, 10) > addDays(to, -days)).length,
    ...(why ? { unavailable: why } : {}),
    ...(limited && !why ? { limited } : {}),
  };
}

function withoutReverts(s: OutcomeStats): OutcomeStats {
  const rest: OutcomeStats = { ...s };
  delete rest.reverted;
  delete rest.revertKnown;
  return rest;
}

export function computeOutcomes(prs: PrRecord[], comps: Component[], rubric: Rubric, filter: Filter, windowDays: number, source: "gh" | "origin" | "file", pathPatterns: string[] = [], truncated = false, revertNotes: { unavailable?: string; limited?: string } = {}): OutcomesSnapshot {
  const to = today();
  const from = addDays(to, -windowDays);
  const inWindow = prs.filter((p) => p.createdAt.slice(0, 10) >= from && p.createdAt.slice(0, 10) <= to);
  const agent = inWindow.filter((p) => isAgentPr(p, filter));
  const control = inWindow.filter((p) => !isAgentPr(p, filter));
  const byComponent: Record<string, OutcomeStats> = {};
  let multi = 0;
  let incomplete = 0;
  for (const c of comps) byComponent[c.id] = emptyStats();
  const grouped = new Map<string, PrRecord[]>();
  const singleRootComponent = comps.length === 1 && comps[0].path === "." ? comps[0] : null;
  for (const pr of agent) {
    if (pr.filesIncomplete) {
      if (singleRootComponent) {
        grouped.set(singleRootComponent.id, [...(grouped.get(singleRootComponent.id) ?? []), pr]);
        continue;
      }
      incomplete++;
      continue;
    }
    const touched = componentsTouched(pr, comps);
    if (touched.length > 1) multi++;
    for (const id of touched) grouped.set(id, [...(grouped.get(id) ?? []), pr]);
  }
  const reverts = revertsOf(rubric, inWindow, agent, to, source, revertNotes.unavailable, revertNotes.limited);
  const measured = (s: OutcomeStats) => (reverts?.unavailable ? withoutReverts(s) : s);
  for (const [id, list] of grouped) byComponent[id] = measured(stats(list, rubric, pathPatterns));
  return {
    source,
    window: { from, to, days: windowDays },
    filter,
    agent: measured(stats(agent, rubric, pathPatterns)),
    control: measured(stats(control, rubric, pathPatterns)),
    byComponent,
    matchedAgentPrs: agent.map((p) => p.number),
    multiComponentPrs: multi,
    ...(truncated ? { truncated } : {}),
    ...(incomplete ? { filesIncomplete: incomplete } : {}),
    ...(reverts ? { reverts } : {}),
  };
}

export function rate(count: number, n: number, rubric: Rubric, window: string): RateValue {
  return { count, n, rate: n >= rubric.outcomes.minRateN ? Math.round((count / n) * 1000) / 1000 : null, window };
}

export function windowLabel(o: OutcomesSnapshot): string {
  return `${fmtShortDate(o.window.from)} to ${fmtShortDate(o.window.to)}, ${o.window.to.slice(0, 4)}`;
}

export function describeRate(r: RateValue): string {
  if (r.rate === null) return `${r.count} of ${r.n} (too few for a rate)`;
  return `${Math.round(r.rate * 100)}% (${r.count} of ${r.n})`;
}

// --- Level 4 statistical PR cohort comparison ---

export const ADAPTIVE_LOOKBACK = {
  primaryDays: 90,
  fallbackDays: 180,
  defaultMinCohortPrs: 20,
} as const;

export const REVERT_WINDOW_DAYS = 14;

export interface Level4Thresholds {
  minAgentPrs: number;
  minControlPrs: number;
  minRateN: number;
  confidence: number;
  parityMargin: number;
  maxRevertRate: number;
  revertWindowDays: number;
  maxLatencyRatio: number;
  maxLatencyExcessDays: number;
  maxBacklogRatio: number;
  maxStaleOpenRate: number;
  maxOpenPrBacklog?: number;
  defaultP90DaysToMerge: number;
}

export const DEFAULT_L4_THRESHOLDS: Level4Thresholds = {
  minAgentPrs: 20,
  minControlPrs: 20,
  minRateN: 10,
  confidence: 0.95,
  parityMargin: 0.05,
  maxRevertRate: 0.05,
  revertWindowDays: REVERT_WINDOW_DAYS,
  maxLatencyRatio: 1.5,
  maxLatencyExcessDays: 1.0,
  maxBacklogRatio: 1.5,
  maxStaleOpenRate: 0.15,
  defaultP90DaysToMerge: 14,
};

export interface CohortFilterResult {
  kept: ExtendedPrRecord[];
  excluded: {
    bots: number;
    drafts: number;
    nonCode: number;
    total: number;
  };
}

export interface AdaptiveWindowResult {
  requestedDays: number;
  effectiveDays: number;
  from: string;
  to: string;
  widened: boolean;
  reason: string | null;
  prs: ExtendedPrRecord[];
}

export interface CohortSummary {
  opened: number;
  merged: number;
  closedUnmerged: number;
  staleOpen: number;
  rightCensored: number;
  openTotal: number;
  mergeDenominator: number;
  mergeRate: number | null;
  firstTimeCiPass: number;
  firstTimeCiKnown: number;
  firstTimeCiRate: number | null;
  changesRequested: number;
  changesRequestedRate: number | null;
  reverted14d: number;
  revert14dKnown: number;
  revert14dRate: number | null;
  medianDaysToMerge: number | null;
  p90DaysToMerge: number | null;
  medianDiffSize: number | null;
  diffSizeKnown: number;
  medianFilesChanged: number | null;
}

export interface NewcombeWilsonInterval {
  agentCount: number;
  agentN: number;
  agentRate: number;
  controlCount: number;
  controlN: number;
  controlRate: number;
  diff: number;
  lower: number;
  upper: number;
  confidence: number;
}

export interface ParityCheck {
  metric: "merge_rate" | "first_time_ci" | "changes_requested" | "revert_rate";
  direction: "higher_better" | "lower_better";
  margin: number;
  met: boolean;
  interval: NewcombeWilsonInterval;
  reason: string | null;
}

export interface ReviewCapacityGuard {
  met: boolean;
  agentMedianDaysToMerge: number | null;
  controlMedianDaysToMerge: number | null;
  latencyRatio: number | null;
  maxLatencyRatio: number;
  openPrBacklog: number;
  baselineOpenPrBacklog: number | null;
  backlogRatio: number | null;
  maxBacklogRatio: number;
  maxOpenPrBacklog: number | null;
  staleOpenCount: number;
  staleOpenRate: number;
  maxStaleOpenRate: number;
  reasons: string[];
}

export interface RevertRateGate {
  met: boolean;
  measured: boolean;
  windowDays: number;
  agentReverted: number;
  agentKnown: number;
  agentRate: number | null;
  controlReverted: number;
  controlKnown: number;
  controlRate: number | null;
  maxRevertRate: number;
  parity: ParityCheck | null;
  unavailable?: string;
  reasons: string[];
}

export interface SealedTeamTargets {
  level: 4;
  targets: Targets;
  setBy: string;
  setAt: string;
  sealDigest: string;
}

export interface TeamTargetsEvaluation {
  applied: boolean;
  validSeal: boolean;
  setBy: string;
  setAt: string;
  sealDigest: string;
  met: boolean;
  reasons: string[];
}

export interface Level4EvaluationInput {
  prs: readonly ExtendedPrRecord[];
  filter: Filter;
  botAuthorPatterns?: readonly string[];
  asOf?: string;
  adaptiveLookback?: boolean;
  windowDays?: number;
  thresholds?: Partial<Level4Thresholds>;
  baselineOpenPrBacklog?: number | null;
  baselineMedianDaysToMerge?: number | null;
  // Optional sealed team targets evaluated ONLY at Level 4 (never decides Level 3).
  sealedTeamTargets?: SealedTeamTargets | null;
  revertsUnavailable?: string;
}

export interface Level4OutcomeEvaluation {
  verdict: "met" | "not_met" | "not_measured";
  teamTargetsApplyToLevel: 4;
  lookback: Omit<AdaptiveWindowResult, "prs">;
  filteredOut: CohortFilterResult["excluded"];
  censoringThresholdDays: number;
  agent: CohortSummary;
  control: CohortSummary;
  parity: {
    mergeRate: ParityCheck | null;
    firstTimeCi: ParityCheck | null;
    changesRequested: ParityCheck | null;
  };
  reviewCapacity: ReviewCapacityGuard;
  revertGate: RevertRateGate;
  teamTargets: TeamTargetsEvaluation | null;
  reasons: string[];
}

// Always-filtered automation bots that pollute both control and agent PR cohorts.
const AUTOMATION_BOT_PATTERNS = [
  "dependabot",
  "renovate",
  "github-actions",
  "codecov",
  "mergify",
  "snyk-bot",
  "greenkeeper",
  "release-please",
  "changeset-bot",
  "pre-commit-ci",
  "allcontributors",
  "imgbot",
  "stale",
  "bors",
];

const DEFAULT_BOT_PATTERNS = ["[bot]", ...AUTOMATION_BOT_PATTERNS];

const NON_CODE_FILE =
  /(?:\.(?:md|mdx|rst|txt|adoc|ini|cfg|conf|toml|ya?ml|json|properties|lock|gitignore|gitattributes|editorconfig|npmrc|yarnrc|prettierignore|eslintignore|dockerignore|nvmrc|node-version|python-version|ruby-version|tool-versions|env\.example)$|^(?:docs?|documentation|\.vscode|\.idea|\.husky|\.changeset|\.github\/(?:ISSUE_TEMPLATE|PULL_REQUEST_TEMPLATE))\/|(?:^|\/)(?:README|CHANGELOG|CHANGES|HISTORY|LICENSE|LICENCE|NOTICE|AUTHORS|CONTRIBUTORS|SECURITY|CONTRIBUTING|CODE_OF_CONDUCT|CODEOWNERS|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|\.prettierrc(?:\.[^/]+)?|\.eslintrc(?:\.[^/]+)?|\.gitignore|\.editorconfig|renovate\.json|dependabot\.ya?ml)(?:\.[^/]+)?$)/i;

// Code extensions that override generic directory/name patterns (e.g. a script inside docs/).
const CODE_EXTENSION =
  /\.(?:[cm]?[jt]sx?|py|go|rs|java|kts?|cs|rb|php|c|cc|cpp|h|hpp|swift|scala|exs?|sh|bash|zsh|sql|graphql|gql|proto|css|scss|less|html|vue|svelte)$/i;

export function isNonCodeFile(path: string): boolean {
  const norm = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (CODE_EXTENSION.test(norm)) return false;
  return NON_CODE_FILE.test(norm);
}

export function isNonCodeOnlyPr(pr: Pick<ExtendedPrRecord, "files" | "filesIncomplete">): boolean {
  if (pr.filesIncomplete || pr.files.length === 0) return false;
  return pr.files.every(isNonCodeFile);
}

export function isDraftPr(pr: Pick<ExtendedPrRecord, "isDraft" | "state">): boolean {
  return pr.isDraft === true || pr.state.toUpperCase() === "DRAFT";
}

export function isBotPr(
  pr: Pick<ExtendedPrRecord, "author" | "authorKind">,
  filter: Filter,
  botAuthorPatterns: readonly string[] = DEFAULT_BOT_PATTERNS,
): boolean {
  const author = (pr.author ?? "").trim();
  const lower = author.toLowerCase();
  if (lower && AUTOMATION_BOT_PATTERNS.some((p) => lower.includes(p))) return true;
  // If the team explicitly tracks an agent bot identity in filter.authors, keep it as an agent PR.
  if (lower && filter.authors.some((a) => authorMatchesFilter(author, a, true))) return false;
  if (pr.authorKind === "service_account" || pr.authorKind === "app") return true;
  if (!author) return false;
  if (/\[bot\]$|^app\//i.test(author)) return true;
  return botAuthorPatterns.some((p) => lower.includes(p.toLowerCase()));
}

// Filters bots, draft PRs, and non-code (docs-only / config-only) PRs from both cohorts.
export function filterCohortPrs(
  prs: readonly ExtendedPrRecord[],
  filter: Filter,
  botAuthorPatterns: readonly string[] = DEFAULT_BOT_PATTERNS,
): CohortFilterResult {
  const kept: ExtendedPrRecord[] = [];
  let bots = 0;
  let drafts = 0;
  let nonCode = 0;

  for (const pr of prs) {
    if (isBotPr(pr, filter, botAuthorPatterns)) {
      bots++;
      continue;
    }
    if (isDraftPr(pr)) {
      drafts++;
      continue;
    }
    if (isNonCodeOnlyPr(pr)) {
      nonCode++;
      continue;
    }
    kept.push(pr);
  }

  return { kept, excluded: { bots, drafts, nonCode, total: bots + drafts + nonCode } };
}

export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const clamped = Math.min(1, Math.max(0, p));
  const idx = clamped * (sorted.length - 1);
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

// Selects 90-day lookback by default and widens to 180 days when either cohort in the 90-day
// window is below `minCohortPrs` and older PRs exist within 180 days.
export function selectAdaptiveWindow(
  prs: readonly ExtendedPrRecord[],
  filter: Filter,
  opts: { asOf?: string; primaryDays?: number; fallbackDays?: number; minCohortPrs?: number; adaptive?: boolean } = {},
): AdaptiveWindowResult {
  const to = (opts.asOf ?? today()).slice(0, 10);
  const primaryDays = opts.primaryDays ?? ADAPTIVE_LOOKBACK.primaryDays;
  const fallbackDays = opts.fallbackDays ?? ADAPTIVE_LOOKBACK.fallbackDays;
  const minCohortPrs = opts.minCohortPrs ?? ADAPTIVE_LOOKBACK.defaultMinCohortPrs;
  const adaptive = opts.adaptive !== false;

  const inRange = (days: number) => {
    const from = addDays(to, -days);
    return {
      from,
      list: prs.filter((p) => {
        const created = p.createdAt.slice(0, 10);
        return created >= from && created <= to;
      }),
    };
  };

  const primary = inRange(primaryDays);
  const agentPrimary = primary.list.filter((p) => isAgentPr(p, filter)).length;
  const controlPrimary = primary.list.length - agentPrimary;

  if (!adaptive || (agentPrimary >= minCohortPrs && controlPrimary >= minCohortPrs)) {
    return {
      requestedDays: primaryDays,
      effectiveDays: primaryDays,
      from: primary.from,
      to,
      widened: false,
      reason: null,
      prs: primary.list,
    };
  }

  const widened = inRange(fallbackDays);
  if (widened.list.length > primary.list.length) {
    return {
      requestedDays: primaryDays,
      effectiveDays: fallbackDays,
      from: widened.from,
      to,
      widened: true,
      reason: `${primaryDays}-day volume was thin (${agentPrimary} agent, ${controlPrimary} control; need ${minCohortPrs} each), widened lookback to ${fallbackDays} days`,
      prs: widened.list,
    };
  }

  return {
    requestedDays: primaryDays,
    effectiveDays: primaryDays,
    from: primary.from,
    to,
    widened: false,
    reason: null,
    prs: primary.list,
  };
}

// Summarizes one PR cohort with p90 right-censoring, stale open counting, median diff size,
// first-time CI pass rate (excluding cancelled/skipped runs), and 14-day revert tracking.
export function summarizeCohort(
  prs: readonly ExtendedPrRecord[],
  opts: { asOfMs: number; p90DaysToMerge: number; revertWindowDays?: number },
): CohortSummary {
  const revertWindowDays = opts.revertWindowDays ?? REVERT_WINDOW_DAYS;
  let opened = 0;
  let merged = 0;
  let closedUnmerged = 0;
  let staleOpen = 0;
  let rightCensored = 0;
  let firstTimeCiPass = 0;
  let firstTimeCiKnown = 0;
  let changesRequested = 0;
  let reverted14d = 0;
  let revert14dKnown = 0;
  const mergeDays: number[] = [];
  const diffSizes: number[] = [];
  const fileCounts: number[] = [];

  for (const pr of prs) {
    opened++;
    if (pr.mergedAt) {
      merged++;
      const days = (Date.parse(pr.mergedAt) - Date.parse(pr.createdAt)) / 86_400_000;
      if (Number.isFinite(days) && days >= 0) mergeDays.push(days);
      if (pr.revertedAt !== undefined) {
        revert14dKnown++;
        if (revertedWithin(pr, revertWindowDays)) reverted14d++;
      }
    } else if (pr.state.toUpperCase() === "OPEN") {
      const ageDays = (opts.asOfMs - Date.parse(pr.createdAt)) / 86_400_000;
      if (Number.isFinite(ageDays) && ageDays < opts.p90DaysToMerge) {
        rightCensored++;
      } else {
        staleOpen++;
      }
    } else {
      closedUnmerged++;
    }

    if (pr.firstCheck === "success" || pr.firstCheck === "failure") {
      firstTimeCiKnown++;
      if (pr.firstCheck === "success") firstTimeCiPass++;
    }
    if (pr.changesRequested) changesRequested++;
    if (typeof pr.additions === "number" || typeof pr.deletions === "number") {
      diffSizes.push((pr.additions ?? 0) + (pr.deletions ?? 0));
    }
    if (typeof pr.changedFiles === "number" && pr.changedFiles > 0) {
      fileCounts.push(pr.changedFiles);
    } else if (!pr.filesIncomplete && pr.files.length > 0) {
      fileCounts.push(pr.files.length);
    }
  }

  const mergeDenominator = merged + closedUnmerged + staleOpen;
  const medDays = median(mergeDays);
  const p90 = percentile(mergeDays, 0.9);
  const medDiff = median(diffSizes);
  const medFiles = median(fileCounts);

  return {
    opened,
    merged,
    closedUnmerged,
    staleOpen,
    rightCensored,
    openTotal: rightCensored + staleOpen,
    mergeDenominator,
    mergeRate: mergeDenominator > 0 ? merged / mergeDenominator : null,
    firstTimeCiPass,
    firstTimeCiKnown,
    firstTimeCiRate: firstTimeCiKnown > 0 ? firstTimeCiPass / firstTimeCiKnown : null,
    changesRequested,
    changesRequestedRate: opened > 0 ? changesRequested / opened : null,
    reverted14d,
    revert14dKnown,
    revert14dRate: revert14dKnown > 0 ? reverted14d / revert14dKnown : null,
    medianDaysToMerge: medDays === null ? null : Math.round(medDays * 100) / 100,
    p90DaysToMerge: p90 === null ? null : Math.round(p90 * 100) / 100,
    medianDiffSize: medDiff === null ? null : Math.round(medDiff),
    diffSizeKnown: diffSizes.length,
    medianFilesChanged: medFiles === null ? null : Math.round(medFiles * 10) / 10,
  };
}

// Newcombe-Wilson (Method 10) two-sided confidence interval for p_agent - p_control.
export function newcombeWilson(
  agentCount: number,
  agentN: number,
  controlCount: number,
  controlN: number,
  confidence = 0.95,
): NewcombeWilsonInterval {
  const oneSided = 1 - (1 - confidence) / 2;
  const p1 = agentN > 0 ? agentCount / agentN : 0;
  const p2 = controlN > 0 ? controlCount / controlN : 0;
  const l1 = wilsonBound(agentCount, agentN, oneSided, "low");
  const u1 = wilsonBound(agentCount, agentN, oneSided, "high");
  const l2 = wilsonBound(controlCount, controlN, oneSided, "low");
  const u2 = wilsonBound(controlCount, controlN, oneSided, "high");
  const diff = p1 - p2;
  const lower = Math.max(-1, diff - Math.sqrt((p1 - l1) ** 2 + (u2 - p2) ** 2));
  const upper = Math.min(1, diff + Math.sqrt((u1 - p1) ** 2 + (p2 - l2) ** 2));
  return {
    agentCount,
    agentN,
    agentRate: p1,
    controlCount,
    controlN,
    controlRate: p2,
    diff,
    lower,
    upper,
    confidence,
  };
}

export function checkParity(
  metric: ParityCheck["metric"],
  direction: ParityCheck["direction"],
  interval: NewcombeWilsonInterval,
  margin = DEFAULT_L4_THRESHOLDS.parityMargin,
): ParityCheck {
  const pct = (x: number) => `${Math.round(x * 1000) / 10}%`;
  const pp = (x: number) => `${Math.round(x * 1000) / 10}pp`;
  switch (direction) {
    case "higher_better": {
      const met = interval.lower >= -margin - 1e-12;
      return {
        metric,
        direction,
        margin,
        met,
        interval,
        reason: met
          ? null
          : `${metric} parity missed: agent ${pct(interval.agentRate)} vs control ${pct(interval.controlRate)} (Newcombe-Wilson lower bound ${pp(interval.lower)} is below -${pp(margin)})`,
      };
    }
    case "lower_better": {
      const met = interval.upper <= margin + 1e-12;
      return {
        metric,
        direction,
        margin,
        met,
        interval,
        reason: met
          ? null
          : `${metric} parity missed: agent ${pct(interval.agentRate)} vs control ${pct(interval.controlRate)} (Newcombe-Wilson upper bound +${pp(interval.upper)} exceeds +${pp(margin)})`,
      };
    }
    default: {
      const never: never = direction;
      throw new Error(`unhandled parity direction: ${String(never)}`);
    }
  }
}

export function evaluateReviewCapacity(opts: {
  agent: CohortSummary;
  control: CohortSummary;
  baselineOpenPrBacklog?: number | null;
  baselineMedianDaysToMerge?: number | null;
  thresholds?: Partial<Level4Thresholds>;
}): ReviewCapacityGuard {
  const cfg = { ...DEFAULT_L4_THRESHOLDS, ...(opts.thresholds ?? {}) };
  const reasons: string[] = [];

  const aMed = opts.agent.medianDaysToMerge;
  const cMed = opts.control.medianDaysToMerge;
  let latencyRatio: number | null = null;

  if (aMed !== null && cMed !== null) {
    if (cMed > 0) {
      latencyRatio = Math.round((aMed / cMed) * 100) / 100;
      if (latencyRatio > cfg.maxLatencyRatio) {
        reasons.push(`agent median merge latency (${aMed}d) is ${latencyRatio}x control (${cMed}d), above the ${cfg.maxLatencyRatio}x review-capacity limit`);
      }
    } else if (aMed > cfg.maxLatencyExcessDays) {
      latencyRatio = Infinity;
      reasons.push(`agent median merge latency (${aMed}d) exceeds control (${cMed}d) by more than ${cfg.maxLatencyExcessDays}d`);
    }
  }

  if (aMed !== null && opts.baselineMedianDaysToMerge !== undefined && opts.baselineMedianDaysToMerge !== null && opts.baselineMedianDaysToMerge > 0) {
    const baseRatio = Math.round((aMed / opts.baselineMedianDaysToMerge) * 100) / 100;
    if (baseRatio > cfg.maxLatencyRatio) {
      reasons.push(`agent median merge latency (${aMed}d) grew ${baseRatio}x over baseline (${opts.baselineMedianDaysToMerge}d), above ${cfg.maxLatencyRatio}x`);
    }
  }

  const openPrBacklog = opts.agent.openTotal + opts.control.openTotal;
  const baselineOpen = opts.baselineOpenPrBacklog ?? null;
  const backlogRatio = baselineOpen !== null ? Math.round((openPrBacklog / Math.max(1, baselineOpen)) * 100) / 100 : null;

  if (backlogRatio !== null && backlogRatio > cfg.maxBacklogRatio) {
    reasons.push(`open PR backlog (${openPrBacklog}) grew ${backlogRatio}x over baseline (${baselineOpen}), above the ${cfg.maxBacklogRatio}x capacity guard`);
  }
  if (cfg.maxOpenPrBacklog !== undefined && openPrBacklog > cfg.maxOpenPrBacklog) {
    reasons.push(`open PR backlog (${openPrBacklog}) exceeds ceiling (${cfg.maxOpenPrBacklog})`);
  }

  const staleOpenCount = opts.agent.staleOpen + opts.control.staleOpen;
  const totalOpened = opts.agent.opened + opts.control.opened;
  const staleOpenRate = totalOpened > 0 ? staleOpenCount / totalOpened : 0;
  if (staleOpenRate > cfg.maxStaleOpenRate) {
    reasons.push(`stale open PR share (${Math.round(staleOpenRate * 100)}%, ${staleOpenCount} of ${totalOpened}) exceeds ${Math.round(cfg.maxStaleOpenRate * 100)}%`);
  }

  return {
    met: reasons.length === 0,
    agentMedianDaysToMerge: aMed,
    controlMedianDaysToMerge: cMed,
    latencyRatio: latencyRatio !== null && Number.isFinite(latencyRatio) ? latencyRatio : null,
    maxLatencyRatio: cfg.maxLatencyRatio,
    openPrBacklog,
    baselineOpenPrBacklog: baselineOpen,
    backlogRatio,
    maxBacklogRatio: cfg.maxBacklogRatio,
    maxOpenPrBacklog: cfg.maxOpenPrBacklog ?? null,
    staleOpenCount,
    staleOpenRate,
    maxStaleOpenRate: cfg.maxStaleOpenRate,
    reasons,
  };
}

export function evaluateRevertGate(
  agent: CohortSummary,
  control: CohortSummary,
  opts: { thresholds?: Partial<Level4Thresholds>; unavailable?: string } = {},
): RevertRateGate {
  const cfg = { ...DEFAULT_L4_THRESHOLDS, ...(opts.thresholds ?? {}) };
  const reasons: string[] = [];

  if (opts.unavailable) {
    return {
      met: false,
      measured: false,
      windowDays: cfg.revertWindowDays,
      agentReverted: 0,
      agentKnown: 0,
      agentRate: null,
      controlReverted: 0,
      controlKnown: 0,
      controlRate: null,
      maxRevertRate: cfg.maxRevertRate,
      parity: null,
      unavailable: opts.unavailable,
      reasons: [`14-day revert rate could not be measured: ${opts.unavailable}`],
    };
  }

  if (agent.revert14dKnown < cfg.minRateN) {
    return {
      met: false,
      measured: false,
      windowDays: cfg.revertWindowDays,
      agentReverted: agent.reverted14d,
      agentKnown: agent.revert14dKnown,
      agentRate: agent.revert14dRate,
      controlReverted: control.reverted14d,
      controlKnown: control.revert14dKnown,
      controlRate: control.revert14dRate,
      maxRevertRate: cfg.maxRevertRate,
      parity: null,
      reasons: [`only ${agent.revert14dKnown} merged agent PRs have ${cfg.revertWindowDays}-day revert telemetry; at least ${cfg.minRateN} are needed`],
    };
  }

  const agentRate = agent.reverted14d / agent.revert14dKnown;
  if (agentRate > cfg.maxRevertRate + 1e-12) {
    reasons.push(
      `agent ${cfg.revertWindowDays}-day revert rate ${Math.round(agentRate * 1000) / 10}% (${agent.reverted14d} of ${agent.revert14dKnown}) exceeds ceiling ${Math.round(cfg.maxRevertRate * 1000) / 10}%`,
    );
  }

  let parity: ParityCheck | null = null;
  if (control.revert14dKnown >= cfg.minRateN) {
    const iv = newcombeWilson(agent.reverted14d, agent.revert14dKnown, control.reverted14d, control.revert14dKnown, cfg.confidence);
    parity = checkParity("revert_rate", "lower_better", iv, cfg.parityMargin);
    if (!parity.met && parity.reason) reasons.push(parity.reason);
  }

  return {
    met: reasons.length === 0,
    measured: true,
    windowDays: cfg.revertWindowDays,
    agentReverted: agent.reverted14d,
    agentKnown: agent.revert14dKnown,
    agentRate,
    controlReverted: control.reverted14d,
    controlKnown: control.revert14dKnown,
    controlRate: control.revert14dRate,
    maxRevertRate: cfg.maxRevertRate,
    parity,
    reasons,
  };
}

// Seals optional team targets for Level 4 with author/setter provenance.
// Team targets are strictly Level 4 optional bars and NEVER decide Level 3.
export function sealTeamTargets(targets: Targets, setBy: string, setAt = nowIso()): SealedTeamTargets {
  const author = setBy.trim();
  if (!author) fail("Team targets must record who set them (`setBy`).");
  const payload = { level: 4 as const, targets, setBy: author, setAt };
  return { ...payload, sealDigest: sha256(stableStringify(payload)) };
}

export function verifySealedTeamTargets(sealed: SealedTeamTargets): { valid: boolean; reason: string | null } {
  if (sealed.level !== 4) return { valid: false, reason: "sealed team targets apply only to Level 4, never Level 3" };
  if (!sealed.setBy || !sealed.setBy.trim()) return { valid: false, reason: "sealed team targets are missing `setBy` author provenance" };
  if (!sealed.setAt || !sealed.setAt.trim()) return { valid: false, reason: "sealed team targets are missing `setAt` timestamp" };
  const expected = sha256(stableStringify({ level: 4, targets: sealed.targets, setBy: sealed.setBy, setAt: sealed.setAt }));
  if (expected !== sealed.sealDigest) return { valid: false, reason: "sealed team targets digest mismatch (targets or author edited after sealing)" };
  return { valid: true, reason: null };
}

export interface PolicyTeamTargetsInput {
  mergeRate: number;
  firstPass: number;
  maxChangesRequested: number;
  minAgentPrs?: number;
  by?: string;
  setAt?: string;
  sealDigest?: string;
}

// Resolves optional Level 4 sealed team targets from committed policy (`outcomes.teamTargets`) or
// roadmap (`readiness roadmap targets`). Pre-sealed objects keep their existing digest so tampering
// is caught by `verifySealedTeamTargets`; policy targets without a digest are sealed with provenance.
export function resolveSealedTeamTargets(opts: {
  rubric: Rubric;
  existing?: SealedTeamTargets | null;
  policyOwner?: string | null;
  policyMinAgentPrs?: number;
  policyTargets?: PolicyTeamTargetsInput | null;
  roadmapSealed?: SealedTeamTargets | null;
  roadmapOwner?: string | null;
  fallbackSetAt?: string;
}): SealedTeamTargets | null {
  if (!opts.rubric.level4.optionalSealedTeamTargets) return null;
  if (opts.existing) return opts.existing;
  if (opts.policyTargets) {
    const tt = opts.policyTargets;
    const minFloor = opts.rubric.level4.absoluteMinAgentPRs ?? opts.rubric.level3.absoluteMinAgentPRs;
    const defaultMin = opts.policyMinAgentPrs ?? opts.rubric.level4.minAgentPRs ?? opts.rubric.level3.minAgentPRs;
    const targets: Targets = {
      mergeRate: tt.mergeRate,
      firstPass: tt.firstPass,
      maxChangesRequested: tt.maxChangesRequested,
      minAgentPrs: Math.max(minFloor, tt.minAgentPrs ?? defaultMin),
    };
    const setBy = tt.by?.trim() || opts.policyOwner?.trim() || opts.roadmapOwner?.trim() || "policy.json";
    const setAt = tt.setAt?.trim() || opts.fallbackSetAt || nowIso();
    if (tt.sealDigest) {
      return { level: 4, targets, setBy, setAt, sealDigest: tt.sealDigest };
    }
    return sealTeamTargets(targets, setBy, setAt);
  }
  if (opts.roadmapSealed) return opts.roadmapSealed;
  return null;
}

function evaluateSealedTeamTargets(sealed: SealedTeamTargets, agent: CohortSummary): TeamTargetsEvaluation {
  const verified = verifySealedTeamTargets(sealed);
  if (!verified.valid) {
    return {
      applied: true,
      validSeal: false,
      setBy: sealed.setBy,
      setAt: sealed.setAt,
      sealDigest: sealed.sealDigest,
      met: false,
      reasons: [verified.reason ?? "invalid sealed team targets"],
    };
  }
  const reasons: string[] = [];
  const t = sealed.targets;
  if (agent.opened < t.minAgentPrs) reasons.push(`agent PR count (${agent.opened}) is below team target (${t.minAgentPrs})`);
  const merge = agent.mergeRate ?? 0;
  const ci = agent.firstTimeCiRate ?? 0;
  const cr = agent.changesRequestedRate ?? 1;
  if (merge < t.mergeRate) reasons.push(`agent merge rate (${Math.round(merge * 100)}%) is below team target (${Math.round(t.mergeRate * 100)}%)`);
  if (ci < t.firstPass) reasons.push(`agent first-time CI pass rate (${Math.round(ci * 100)}%) is below team target (${Math.round(t.firstPass * 100)}%)`);
  if (cr > t.maxChangesRequested) reasons.push(`agent changes-requested rate (${Math.round(cr * 100)}%) exceeds team target (${Math.round(t.maxChangesRequested * 100)}%)`);
  return {
    applied: true,
    validSeal: true,
    setBy: sealed.setBy,
    setAt: sealed.setAt,
    sealDigest: sealed.sealDigest,
    met: reasons.length === 0,
    reasons,
  };
}

// End-to-end Level 4 statistical cohort evaluation comparing agent PRs against non-agent control
// PRs with Newcombe-Wilson parity bounds, p90 right-censoring, bot/draft/non-code filtering,
// adaptive 90d/180d lookback, review-capacity guard, 14-day revert ceiling, and optional sealed L4 targets.
export function evaluateLevel4Outcomes(input: Level4EvaluationInput): Level4OutcomeEvaluation {
  const cfg: Level4Thresholds = { ...DEFAULT_L4_THRESHOLDS, ...(input.thresholds ?? {}) };
  const asOf = input.asOf ?? `${today()}T23:59:59Z`;
  const asOfMs = Date.parse(asOf);

  const filtered = filterCohortPrs(input.prs, input.filter, input.botAuthorPatterns);
  const windowed = selectAdaptiveWindow(filtered.kept, input.filter, {
    asOf,
    primaryDays: input.windowDays ?? ADAPTIVE_LOOKBACK.primaryDays,
    fallbackDays: ADAPTIVE_LOOKBACK.fallbackDays,
    minCohortPrs: Math.min(cfg.minAgentPrs, cfg.minControlPrs),
    adaptive: input.adaptiveLookback !== false,
  });

  const agentPrs = windowed.prs.filter((p) => isAgentPr(p, input.filter));
  const controlPrs = windowed.prs.filter((p) => !isAgentPr(p, input.filter));

  // Compute combined p90 time-to-merge across all merged PRs in the window for right-censoring.
  const allMergeDays = windowed.prs
    .filter((p) => Boolean(p.mergedAt))
    .map((p) => (Date.parse(p.mergedAt!) - Date.parse(p.createdAt)) / 86_400_000)
    .filter((d) => Number.isFinite(d) && d >= 0);
  const p90Days = percentile(allMergeDays, 0.9) ?? cfg.defaultP90DaysToMerge;

  const agent = summarizeCohort(agentPrs, { asOfMs, p90DaysToMerge: p90Days, revertWindowDays: cfg.revertWindowDays });
  const control = summarizeCohort(controlPrs, { asOfMs, p90DaysToMerge: p90Days, revertWindowDays: cfg.revertWindowDays });

  const unmeasuredReasons: string[] = [];
  if (agent.mergeDenominator < cfg.minAgentPrs) {
    unmeasuredReasons.push(`only ${agent.mergeDenominator} resolved agent PRs after filtering and right-censoring; at least ${cfg.minAgentPrs} are needed`);
  }
  if (control.mergeDenominator < cfg.minControlPrs) {
    unmeasuredReasons.push(`only ${control.mergeDenominator} resolved control PRs after filtering and right-censoring; at least ${cfg.minControlPrs} are needed for statistical parity`);
  }
  if (agent.firstTimeCiKnown < cfg.minRateN) {
    unmeasuredReasons.push(`only ${agent.firstTimeCiKnown} agent PRs have a non-cancelled finished first CI run; at least ${cfg.minRateN} are needed`);
  }
  if (control.firstTimeCiKnown < cfg.minRateN) {
    unmeasuredReasons.push(`only ${control.firstTimeCiKnown} control PRs have a non-cancelled finished first CI run; at least ${cfg.minRateN} are needed`);
  }

  const mergeParity =
    agent.mergeDenominator > 0 && control.mergeDenominator > 0
      ? checkParity("merge_rate", "higher_better", newcombeWilson(agent.merged, agent.mergeDenominator, control.merged, control.mergeDenominator, cfg.confidence), cfg.parityMargin)
      : null;
  const ciParity =
    agent.firstTimeCiKnown > 0 && control.firstTimeCiKnown > 0
      ? checkParity("first_time_ci", "higher_better", newcombeWilson(agent.firstTimeCiPass, agent.firstTimeCiKnown, control.firstTimeCiPass, control.firstTimeCiKnown, cfg.confidence), cfg.parityMargin)
      : null;
  const crParity =
    agent.opened > 0 && control.opened > 0
      ? checkParity("changes_requested", "lower_better", newcombeWilson(agent.changesRequested, agent.opened, control.changesRequested, control.opened, cfg.confidence), cfg.parityMargin)
      : null;

  const reviewCapacity = evaluateReviewCapacity({
    agent,
    control,
    baselineOpenPrBacklog: input.baselineOpenPrBacklog,
    baselineMedianDaysToMerge: input.baselineMedianDaysToMerge,
    thresholds: cfg,
  });

  const revertGate = evaluateRevertGate(agent, control, {
    thresholds: cfg,
    unavailable: input.revertsUnavailable,
  });

  const teamTargets = input.sealedTeamTargets ? evaluateSealedTeamTargets(input.sealedTeamTargets, agent) : null;

  const lookbackMeta = {
    requestedDays: windowed.requestedDays,
    effectiveDays: windowed.effectiveDays,
    from: windowed.from,
    to: windowed.to,
    widened: windowed.widened,
    reason: windowed.reason,
  };

  if (unmeasuredReasons.length > 0 || !revertGate.measured) {
    return {
      verdict: "not_measured",
      teamTargetsApplyToLevel: 4,
      lookback: lookbackMeta,
      filteredOut: filtered.excluded,
      censoringThresholdDays: Math.round(p90Days * 100) / 100,
      agent,
      control,
      parity: { mergeRate: mergeParity, firstTimeCi: ciParity, changesRequested: crParity },
      reviewCapacity,
      revertGate,
      teamTargets,
      reasons: [...unmeasuredReasons, ...(!revertGate.measured ? revertGate.reasons : [])],
    };
  }

  const failedReasons: string[] = [];
  if (mergeParity && !mergeParity.met && mergeParity.reason) failedReasons.push(mergeParity.reason);
  if (ciParity && !ciParity.met && ciParity.reason) failedReasons.push(ciParity.reason);
  if (crParity && !crParity.met && crParity.reason) failedReasons.push(crParity.reason);
  if (!reviewCapacity.met) failedReasons.push(...reviewCapacity.reasons);
  if (!revertGate.met) failedReasons.push(...revertGate.reasons);
  if (teamTargets && !teamTargets.met) failedReasons.push(...teamTargets.reasons);

  return {
    verdict: failedReasons.length === 0 ? "met" : "not_met",
    teamTargetsApplyToLevel: 4,
    lookback: lookbackMeta,
    filteredOut: filtered.excluded,
    censoringThresholdDays: Math.round(p90Days * 100) / 100,
    agent,
    control,
    parity: { mergeRate: mergeParity, firstTimeCi: ciParity, changesRequested: crParity },
    reviewCapacity,
    revertGate,
    teamTargets,
    reasons: failedReasons,
  };
}

// --- GitHub GraphQL / REST fetching ---

interface Page<T> {
  totalCount: number;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: T[];
}

interface GqlPr {
  number: number;
  title?: string;
  mergeCommit?: { oid: string } | null;
  headRefName: string;
  createdAt: string;
  mergedAt: string | null;
  closedAt?: string | null;
  isDraft?: boolean;
  additions?: number;
  deletions?: number;
  state: string;
  author: { __typename: string; login: string } | null;
  labels: { nodes: { name: string }[] };
  changesRequested: { totalCount: number };
  files: Page<{ path: string }>;
  commits: Page<{ commit: { oid: string; message: string } }>;
}

// GitHub's search returns at most 1,000 results, whatever the page size.
export const MAX_PRS = 1000;
// GitHub lists at most 3,000 files and 250 commits for one pull request.
const MAX_PR_FILES = 3000;
const MAX_PR_COMMITS = 250;
// Small pages with no nested connection past one level keep each query far under GitHub's
// 500,000-node limit (25 x 100 files + 25 x 100 commits + 25 x 50 labels).
const PAGE_SIZE = 25;

const PR_FIELDS = `number title headRefName createdAt mergedAt closedAt isDraft additions deletions state mergeCommit { oid }
  author { __typename login }
  labels(first: 50) { nodes { name } }
  changesRequested: reviews(first: 1, states: CHANGES_REQUESTED) { totalCount }
  files(first: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { path } }
  commits(first: 100) { totalCount pageInfo { hasNextPage endCursor } nodes { commit { oid message } } }`;

const SEARCH = `query($q: String!, $n: Int!, $after: String) {
  search(query: $q, type: ISSUE, first: $n, after: $after) {
    issueCount
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { ${PR_FIELDS} } }
  }
}`;

const MORE_FILES = `query($owner: String!, $name: String!, $pr: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $pr) { files(first: 100, after: $after) { totalCount pageInfo { hasNextPage endCursor } nodes { path } } } }
}`;

const MORE_COMMITS = `query($owner: String!, $name: String!, $pr: Int!, $after: String) {
  repository(owner: $owner, name: $name) { pullRequest(number: $pr) { commits(first: 100, after: $after) { totalCount pageInfo { hasNextPage endCursor } nodes { commit { oid message } } } } }
}`;

type PrMore = { repository: { pullRequest: Record<string, Page<unknown>> } };

function rest<T>(page: Page<T>, slug: string, pr: number, field: "files" | "commits", cap: number): T[] {
  const [owner, name] = slug.split("/");
  const nodes = [...page.nodes];
  let info = page.pageInfo;
  while (info.hasNextPage && nodes.length < cap) {
    const more = ghGraphql<PrMore>(field === "files" ? MORE_FILES : MORE_COMMITS, { owner, name, pr, after: info.endCursor }).repository.pullRequest[field] as Page<T>;
    nodes.push(...more.nodes);
    info = more.pageInfo;
  }
  return nodes;
}

const REVERT_PRS = `query($q: String!, $after: String) {
  search(query: $q, type: ISSUE, first: 50, after: $after) {
    pageInfo { hasNextPage endCursor }
    nodes { ... on PullRequest { number title body mergedAt } }
  }
}`;

const HISTORY = `query($owner: String!, $name: String!, $since: GitTimestamp!, $after: String) {
  repository(owner: $owner, name: $name) { defaultBranchRef { target { ... on Commit {
    history(since: $since, first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { oid message committedDate } }
  } } } }
}`;

const MAX_REVERT_PRS = 500;
const MAX_HISTORY = 3000;

export interface RevertTarget {
  number: number;
  title: string;
  mergedAt: string | null;
  mergeSha: string | null;
}

export interface RevertPr {
  number: number;
  title: string;
  body: string;
  mergedAt: string | null;
}

export interface BranchCommit {
  oid: string;
  message: string;
  committedDate: string;
}

// The first revert of each merged PR: a merged revert PR whose body says "Reverts owner/repo#123"
// (GitHub's revert button writes it) or whose title is Revert "<the PR's title>", or a commit on the
// default branch that says "This reverts commit <the PR's merge commit>". A revert only counts once
// the PR it reverts had merged.
export function matchReverts(slug: string, targets: RevertTarget[], revertPrs: RevertPr[], commits: BranchCommit[]): Map<number, { at: string; by: string }> {
  const out = new Map<number, { at: string; by: string }>();
  const byNumber = new Map(targets.map((t) => [t.number, t]));
  const note = (t: RevertTarget | undefined, at: string, by: string) => {
    if (!t?.mergedAt || Date.parse(at) < Date.parse(t.mergedAt)) return;
    const had = out.get(t.number);
    if (!had || Date.parse(at) < Date.parse(had.at)) out.set(t.number, { at, by });
  };
  for (const r of revertPrs) {
    if (!r.mergedAt) continue;
    const ref = (r.body ?? "").match(/\bReverts\s+(?:([\w.-]+\/[\w.-]+))?#(\d+)\b/i);
    if (ref && (!ref[1] || ref[1].toLowerCase() === slug.toLowerCase())) {
      note(byNumber.get(Number(ref[2])), r.mergedAt, `#${r.number}`);
      continue;
    }
    const title = (r.title ?? "").match(/^Revert\s+"(.+)"\s*$/)?.[1];
    if (!title) continue;
    const same = targets.filter((t) => t.number !== r.number && t.title === title && t.mergedAt && t.mergedAt <= r.mergedAt!).sort((a, b) => b.mergedAt!.localeCompare(a.mergedAt!));
    note(same[0], r.mergedAt, `#${r.number}`);
  }
  for (const c of commits) {
    for (const m of (c.message ?? "").matchAll(/This reverts commit ([0-9a-f]{7,40})/gi)) {
      const sha = m[1].toLowerCase();
      note(targets.find((t) => t.mergeSha && t.mergeSha.toLowerCase().startsWith(sha)), c.committedDate, `commit ${c.oid.slice(0, 7)}`);
    }
  }
  return out;
}

function findReverts(slug: string, since: string, targets: RevertTarget[]): { found: Map<number, { at: string; by: string }>; limited?: string } {
  const [owner, name] = slug.split("/");
  const revertPrs: RevertPr[] = [];
  let after: string | null = null;
  let prsCut = false;
  for (;;) {
    const page: { search: { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: RevertPr[] } } = ghGraphql(REVERT_PRS, { q: `repo:${slug} is:pr is:merged merged:>=${since} Revert in:title,body`, after });
    revertPrs.push(...page.search.nodes.filter((n) => typeof n?.number === "number"));
    if (!page.search.pageInfo.hasNextPage) break;
    if (revertPrs.length >= MAX_REVERT_PRS) {
      prsCut = true;
      break;
    }
    after = page.search.pageInfo.endCursor;
  }
  const commits: BranchCommit[] = [];
  after = null;
  let historyCut = false;
  type HistoryPage = { pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: BranchCommit[] };
  type History = { repository: { defaultBranchRef: { target: { history?: HistoryPage } } | null } };
  for (;;) {
    const history: HistoryPage | undefined = ghGraphql<History>(HISTORY, { owner, name, since: `${since}T00:00:00Z`, after }).repository.defaultBranchRef?.target.history;
    if (!history) break;
    commits.push(...history.nodes);
    if (!history.pageInfo.hasNextPage) break;
    if (commits.length >= MAX_HISTORY) {
      historyCut = true;
      break;
    }
    after = history.pageInfo.endCursor;
  }
  const limits = [prsCut ? `only the newest ${MAX_REVERT_PRS} revert PRs were read` : "", historyCut ? `only the newest ${MAX_HISTORY.toLocaleString("en-US")} commits on the default branch were read` : ""].filter(Boolean);
  return { found: matchReverts(slug, targets, revertPrs, commits), ...(limits.length ? { limited: `The revert search was cut short: ${limits.join(", and ")}` } : {}) };
}

export async function fetchPrs(repoSlug: string, windowDays: number, maxPrs = MAX_PRS, opts: { reverts?: boolean } = {}): Promise<{ prs: ExtendedPrRecord[]; truncated: boolean; reverts?: { unavailable?: string; limited?: string } }> {
  const since = addDays(today(), -windowDays);
  const q = `repo:${repoSlug} is:pr created:>=${since} sort:created-desc`;
  const list: GqlPr[] = [];
  let after: string | null = null;
  let total = 0;
  for (;;) {
    const page: { search: { issueCount: number; pageInfo: { hasNextPage: boolean; endCursor: string | null }; nodes: GqlPr[] } } = ghGraphql(SEARCH, { q, n: Math.min(PAGE_SIZE, maxPrs - list.length), after });
    total = page.search.issueCount;
    list.push(...page.search.nodes.filter((n) => typeof n?.number === "number"));
    if (!page.search.pageInfo.hasNextPage || list.length >= maxPrs) break;
    after = page.search.pageInfo.endCursor;
  }
  const records = list.map((p) => toRecord(repoSlug, p));
  let next = 0;
  const worker = async () => {
    while (next < records.length) {
      const r = records[next++];
      if (r.firstSha) r.pr.firstCheck = await firstCheckOf(repoSlug, r.firstSha);
    }
  };
  await Promise.all(Array.from({ length: CHECK_CONCURRENCY }, worker));
  const prs = records.map((r) => r.pr);
  if (!opts.reverts) return { prs, truncated: total > list.length };
  try {
    const targets = list.map((p) => ({ number: p.number, title: p.title ?? "", mergedAt: p.mergedAt, mergeSha: p.mergeCommit?.oid ?? null }));
    const { found, limited } = findReverts(repoSlug, since, targets);
    for (const pr of prs) {
      const hit = found.get(pr.number);
      pr.revertedAt = hit?.at ?? null;
      if (hit) pr.revertedBy = hit.by;
    }
    return { prs, truncated: total > list.length, reverts: limited ? { limited } : {} };
  } catch (e) {
    return { prs, truncated: total > list.length, reverts: { unavailable: `the revert search failed (${(e as Error).message.split("\n")[0].slice(0, 160)})` } };
  }
}

// One check-runs call per PR, so a few run at once.
const CHECK_CONCURRENCY = 8;

// Conclusions that do not reflect a pass or failure of the commit (cancelled runs from supersede
// or user abort, skipped jobs, neutral checks, stale runs) are excluded from the denominator.
const IGNORED_FIRST_CHECK_CONCLUSIONS = new Set(["skipped", "neutral", "cancelled", "stale"]);

export function classifyFirstCheckRuns(runs: readonly { status: string; conclusion: string }[]): PrRecord["firstCheck"] {
  if (!runs.length || !runs.every((r) => r.status === "completed")) return null;
  const ran = runs.filter((r) => !IGNORED_FIRST_CHECK_CONCLUSIONS.has(r.conclusion.toLowerCase()));
  if (!ran.length) return null;
  return ran.every((r) => r.conclusion.toLowerCase() === "success") ? "success" : "failure";
}

// Unknown until every run finished, or when every run was skipped/cancelled/neutral, which proves nothing.
async function firstCheckOf(repoSlug: string, sha: string): Promise<PrRecord["firstCheck"]> {
  try {
    const runs = (await ghPagedLines(`repos/${repoSlug}/commits/${sha}/check-runs?per_page=100`, ".check_runs[] | [.status, (.conclusion // \"\")] | join(\" \")")).map((l) => {
      const [status, conclusion = ""] = l.split(" ");
      return { status, conclusion };
    });
    return classifyFirstCheckRuns(runs);
  } catch {
    return null;
  }
}

function toRecord(repoSlug: string, p: GqlPr): { pr: ExtendedPrRecord; firstSha: string | undefined } {
  const files = rest(p.files, repoSlug, p.number, "files", MAX_PR_FILES).map((f) => f.path);
  const commits = rest(p.commits, repoSlug, p.number, "commits", MAX_PR_COMMITS).map((c) => c.commit);
  const coAuthors = commits.flatMap((c) => [...(c.message ?? "").matchAll(/Co-authored-by:\s*([^\n<]+)/gi)].map((m) => m[1].trim()));
  const pr: ExtendedPrRecord = {
    number: p.number,
    ...(p.title !== undefined ? { title: p.title } : {}),
    headRefName: p.headRefName,
    // As `gh pr list` names them, so author filters written for it still match.
    author: p.author ? (p.author.__typename === "Bot" ? `app/${p.author.login}` : p.author.login) : "",
    labels: p.labels.nodes.map((l) => l.name),
    createdAt: p.createdAt,
    mergedAt: p.mergedAt,
    ...(p.closedAt !== undefined ? { closedAt: p.closedAt } : {}),
    ...(typeof p.isDraft === "boolean" ? { isDraft: p.isDraft } : {}),
    ...(typeof p.additions === "number" ? { additions: p.additions } : {}),
    ...(typeof p.deletions === "number" ? { deletions: p.deletions } : {}),
    state: p.state,
    files,
    firstCheck: null,
    changesRequested: p.changesRequested.totalCount > 0,
    coAuthors,
    ...(files.length < p.files.totalCount ? { filesIncomplete: true } : {}),
  };
  return { pr, firstSha: commits[0]?.oid };
}

export function loadPrsFile(path: string): ExtendedPrRecord[] {
  const data = readJson<ExtendedPrRecord[] | { prs: ExtendedPrRecord[] }>(path);
  const prs = Array.isArray(data) ? data : data.prs;
  if (!Array.isArray(prs)) fail(`${path} must hold an array of PR records`);
  return prs;
}
