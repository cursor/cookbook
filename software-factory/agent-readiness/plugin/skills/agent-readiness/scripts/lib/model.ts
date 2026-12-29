import { HOME_DIR, loginShell } from "./container.ts";
import { serviceLabel } from "./diagnose.ts";
import { currentEvidence } from "./evidence.ts";
import { explanationsOf, imagesUsed, waiversOf } from "./explain.ts";
import { fmtDuration, list, recommendedBudgetComponentMinutes } from "./format.ts";
import { heldOutReport } from "./heldout.ts";
import { baselineAndLastAudits } from "./history.ts";
import { pinnedRef } from "./images.ts";
import { LANGUAGE_LABELS, notCheckedFor } from "./languages/index.ts";
import { level3Run, previousAtLevel3 } from "./levels.ts";
import type { LevelResult, OutcomeReason } from "./levels.ts";
import { describeRate, rate, windowLabel } from "./outcomes.ts";
import { PREVIEW } from "./preview.ts";
import { trippedReviewCapacityDetail, watchFor } from "./roadmap.ts";
import type { Rubric } from "./rubric.ts";
import { evidenceLabel, provingPlace } from "./rubric.ts";
import { vmBasis } from "./proofenv.ts";
import type { CompStates } from "./score.ts";
import { UNDETERMINED, blockedBy, checkCounts, gatingInstruction, heldForReview, repoStates, secretScanShort } from "./score.ts";
import { RECORD_WORD, countVerdicts, verdictOf } from "./verdict.ts";
import { sampledScope } from "./scope.ts";
import type { ComponentResult } from "./seal.ts";
import { NOT_SUPPORTED, STACKS, SUPPORTED_DOC } from "./support.ts";
import { citeOf } from "./cite.ts";
import type { Asset, Audit, CapReason, CommandKind, CondId, Component, ComponentLevel, Evidence, FaultReach, FlakyReport, FlakySignalItem, HistoryLine, Level, LevelStatus, MaskedValue, Narration, OutcomeStats, OutcomesSnapshot, PostLevel2Gap, ProofEnvKind, ReportAction, ReportChanges, ReportJson, RevertsSnapshot, Roadmap, RoadmapItem, SafetyDisposition, SafetyGuidanceItem, ScenarioId, SettleBy, Signal, Targets } from "./types.ts";
import { fmtShortDate, pct, pinAdvice, shellQuote, wordCount } from "./util.ts";
import { WAIVER_FILE } from "./waivers.ts";
import { CONFIG_FILE } from "./config.ts";

// The report model, built once from the audit: every state, count, level and sentence the report
// shows. report.json is this model; render.ts and render-html.ts only lay it out.

export interface ModelInput {
  audit: Audit;
  rubric: Rubric;
  components: Component[];
  states: Map<string, CompStates>;
  levels: Map<string, ComponentResult>;
  scenarioLevels: Map<string, Map<ScenarioId, LevelResult>>;
  rollup: { level: Level; couldBe: Level | null; setBy: string[]; outcomeReasons: OutcomeReason[]; undetermined?: boolean };
  active: Set<string>;
  roadmap: Roadmap;
  top: RoadmapItem[];
  startNow: RoadmapItem | null;
  history: HistoryLine[];
  currentLine: HistoryLine;
  previousOutcomes: { window: string; agent: OutcomeStats } | null;
  weakening: string | null;
  sealStatus: string;
  staleCopy: string | null;
  storedAt: string;
  partial: { partial: boolean; unassessedShare: number };
  // Why the audit has no real check results to give a level from, or null when it has some.
  noResults?: string | null;
  // references/supported.md as a repo-relative path when the skill is installed in the repo.
  supportDoc?: string | null;
  // The previous audit's sealed report, for what changed since; null on a first audit or when it can't be read.
  previousReport?: ReportJson | null;
  // The narration's valid slots, set by buildReport; the templates read them.
  slots?: Narration | null;
}


const STATUS_TEXT: Record<RoadmapItem["status"], string> = { done: "done", in_progress: "in progress", next: "next", start_now: "can start now", waiting: "waiting", later: "later" };

function condLabel(rubric: Rubric, c: CondId): string {
  return rubric.conditions[c].label;
}

// The rubric's labels name every command kind; say only what these components' contracts run.
function condPhrase(input: ModelInput, c: CondId, comps: string[]): string | null {
  const has = (kind: string) => input.audit.contract.some((k) => k.kind === kind && comps.includes(k.component));
  if (c === "clean.build" && !has("build")) return null;
  if (c === "commands") {
    const kinds = ["build", "lint", "typecheck", "test"].filter(has);
    if (kinds.length > 0 && kinds.length < 4) return `${list(kinds.map((k) => (k === "typecheck" ? "type-check" : k)))} commands pass`;
  }
  return condLabel(input.rubric, c);
}

function statusText(item: RoadmapItem, roadmap: Roadmap): string {
  if (item.status === "done") return item.closedAt ? `done ${fmtShortDate(item.closedAt)}` : "done";
  if (item.status === "waiting") {
    const orders = item.dependsOn.map((d) => roadmap.items.find((i) => i.id === d)?.order).filter((x): x is number => typeof x === "number");
    return orders.length ? `waiting on step ${list(orders.map(String))}` : "waiting";
  }
  return STATUS_TEXT[item.status];
}

function researchFor(rubric: Rubric, item: RoadmapItem): string | null {
  const cond = item.fixes[0]?.condition;
  if (!cond) return null;
  const checkId = rubric.templates[item.template]?.researchCheck ?? rubric.conditions[cond].check;
  const check = rubric.checks.find((c) => c.id === checkId);
  const src = check?.sources[0];
  return src ? `${src.claim} ${src.caveat} ${src.url}` : null;
}

function metricLabel(metric: string, scope = "repo"): string {
  const [m, pattern] = metric.split(":");
  const prs = scope === "repo" ? "agent PRs" : `agent PRs touching ${scope}`;
  if (m === "first_time_ci_pass") return `Share of ${prs} that pass CI the first time`;
  if (m === "changes_requested") return `Share of ${prs} where a reviewer requested changes`;
  if (m === "prs_adding_path") return `${prs.charAt(0).toUpperCase() + prs.slice(1)} that add a stray ${pattern}`;
  if (m === "reverted") return `Share of merged ${prs} reverted soon after merging`;
  return `Merged ${prs}`;
}

// How part 3's revert row was measured, so a reader knows what it can miss and whether a level gates on it.
export function revertNote(r: RevertsSnapshot, rubric?: Rubric): string {
  if (r.unavailable) return `Reverts weren't measured: ${r.unavailable}.`;
  const recent = r.mergedRecently ? ` ${r.mergedRecently} of the merged agent PRs merged less than ${r.days} days before the window ended, so they had less time to be reverted.` : "";
  const scoring = rubric?.level3.maxRevertRate !== undefined
    ? `Scored at Level 3 (ceiling ${Math.round(rubric.level3.maxRevertRate * 100)}%) and Level 4.`
    : "Reported only: no level or target uses it yet.";
  return `Reverted within ${r.days} days counts merged PRs whose first revert landed within ${r.days} days of the merge. A revert is a merged PR whose body says "Reverts #123" or whose title is Revert "<the PR's title>", or a commit on the default branch that says "This reverts commit <the merge commit>"; a revert squashed without that line isn't seen, so these are detected reverts.${recent}${r.limited ? ` ${r.limited}.` : ""} ${scoring}`;
}

function watchLine(item: RoadmapItem, rubric: Rubric, outcomes: OutcomesSnapshot | null): string {
  const w = item.expected.watch;
  const label = metricLabel(w.metric, w.scope);
  const [metric, pattern] = w.metric.split(":");
  const now = outcomes ? watchFor(metric, w.scope, outcomes, rubric, pattern) : null;
  const baseline = `${w.baseline}${w.window ? `, ${w.window}` : ""}`;
  if (!now || (now.window === w.window && now.baseline === w.baseline)) return `${label}. Now: ${baseline}.`;
  return `${label}. Baseline: ${baseline}. Now: ${now.baseline}, ${now.window}.`;
}

function action(item: RoadmapItem, rank: number, rubric: Rubric, roadmap: Roadmap, startNow: boolean, outcomes: OutcomesSnapshot | null, validEvidence: ReadonlySet<string>): ReportAction {
  const fixNeedle = item.unlocks.startsWith("contributes toward ")
    ? `Contributes toward ${item.unlocks.slice("contributes toward ".length)}${item.impact > 0 ? `, covering ${pct(item.impact, 1)}% of recent changes` : ""}`
    : item.unlocks.includes(" together with ")
      ? `Takes ${item.unlocks}${item.impact > 0 ? `, covering ${pct(item.impact, 1)}% of recent changes` : ""}`
      : item.impact > 0
        ? `Takes ${item.unlocks}, covering ${pct(item.impact, 1)}% of recent changes`
        : `Changes no level on its own: ${item.unlocks.replace(/^no level change yet:\s*/i, "")}`;
  return {
    rank,
    itemId: item.id,
    title: item.title,
    startNow,
    why: item.why,
    movesTheNeedle: item.kind === "fix" ? `${fixNeedle}. ${item.expected.outcome}` : `Unlocks ${item.unlocks}. ${item.expected.outcome}`,
    watch: watchLine(item, rubric, outcomes),
    research: researchFor(rubric, item),
    effortAndOwner: `${item.size}. ${item.ownerRole}.`,
    decision: item.decision,
    doneWhen: item.doneWhen,
    dependsOn: item.dependsOn.map((d) => roadmap.items.find((i) => i.id === d)?.title ?? d),
    impact: item.impact,
    effort: item.effort,
    evidence: item.evidence.filter((id) => validEvidence.has(id)),
    ...(item.risk ? { risk: item.risk } : {}),
  };
}

// The level of the scale a roadmap step is part of reaching: the lowest level whose conditions it
// fixes. Steps such as naming an owner serve every level.
function itemLevel(rubric: Rubric, item: RoadmapItem): Level | null {
  // Targets define Level 3 on legacy rubrics (and optional Level 4 bars under 2027-01), and giving
  // agents work produces the PRs it is measured on. A way to drive the app isn't scored.
  if (item.template === "drive") return null;
  if (item.template === "review_capacity") return 4;
  if (item.template === "targets") return rubric.level3.teamTargetsDecide === false ? 4 : 3;
  if (item.kind === "rollout") return 3;
  const conds = item.fixes.map((f) => f.condition);
  if (conds.some((c) => rubric.level1.includes(c))) return 1;
  if (conds.some((c) => rubric.level2.includes(c))) return 2;
  if (conds.some((c) => rubric.level3Conditions?.includes(c))) return 3;
  if (conds.some((c) => rubric.level4Conditions?.includes(c))) return 4;
  return null;
}

// A not-assessed reason reads after "because": "outside the 6 most active components" needs a subject.
function becauseOf(reason: string): string {
  return /^outside /.test(reason) ? `it's ${reason}` : reason;
}

function compLevel(input: ModelInput, id: string): ComponentResult | undefined {
  return input.levels.get(id);
}

// With nothing assessed, every level rule is vacuously met and every count is 0 of 0.
function noneAssessed(input: ModelInput): boolean {
  return !input.components.some((c) => c.assessed);
}

// No real results, no level: the report says why and plans nothing.
function notAssessed(input: ModelInput): boolean {
  return noneAssessed(input) || Boolean(input.noResults);
}

function nextConds(input: ModelInput): CondId[] {
  const L = input.rollup.level;
  return L === 0 ? input.rubric.level1 : L === 1 ? input.rubric.level2 : [];
}

function capComps(input: ModelInput): string[] {
  return input.rollup.setBy.length ? input.rollup.setBy : [...input.active];
}

function outcomeOf(input: ModelInput): ReportJson["maturity"]["outcome"] {
  if (notAssessed(input)) return "not_assessed";
  const blocked = capComps(input).some((id) => nextConds(input).some((c) => input.states.get(id)?.[c].state === "blocked"));
  if (blocked) return "blocked";
  if (undetermined(input)) return "undetermined";
  return "proven";
}

function isSyntheticBuild(input: ModelInput, id: string, c: CondId): boolean {
  if (c !== "clean.build") return false;
  const s = input.states.get(id)?.[c];
  return Boolean(s && s.reason === "no build step; follows the install" && condPhrase(input, c, [id]) === null);
}

// Each condition that holds the level where it is, by name, so nobody has to infer what stopped it.
function capReasons(input: ModelInput): ReportJson["maturity"]["capReasons"] {
  if (notAssessed(input)) return [];
  const { rubric, rollup } = input;
  if (rollup.level >= 2) {
    return rollup.level < 4
      ? rollup.outcomeReasons.map((r) => {
          const cond = r.condition ?? "outcomes";
          const label = cond !== "outcomes" && rubric.conditions[cond] ? condLabel(rubric, cond) : outcomeLabel(rollup.level, rubric, r.text);
          let grounds: ReportJson["maturity"]["capReasons"][number]["grounds"];
          if (r.state === "not_met" && cond !== "outcomes") {
            const seenGrounds = new Set<string>();
            const fromStates = capComps(input)
              .flatMap((id) => input.states.get(id)?.[cond]?.grounds ?? [])
              .filter((g) => {
                const key = JSON.stringify(g);
                if (seenGrounds.has(key)) return false;
                seenGrounds.add(key);
                return true;
              });
            grounds = fromStates.length ? fromStates : [{ kind: "static_fact", at: ".", rule: cond }];
          }
          return { component: "*", condition: cond, label, state: r.state, reason: r.text, cite: citeOf(cond), ...(grounds ? { grounds } : {}) };
        })
      : [];
  }
  const out: ReportJson["maturity"]["capReasons"] = [];
  for (const id of capComps(input)) {
    for (const c of nextConds(input)) {
      if (isSyntheticBuild(input, id, c)) continue;
      const s = input.states.get(id)?.[c];
      if (!s || s.state === "met") continue;
      const component = rubric.conditions[c].scope === "repo" ? "*" : id;
      if (out.some((x) => x.component === component && x.condition === c)) continue;
      out.push({ component, condition: c, label: condLabel(rubric, c), state: s.state, reason: s.reason, cite: citeOf(c), ...(s.grounds ? { grounds: s.grounds } : {}) });
    }
  }
  return out;
}

function vmEnvironmentNote(audit: Audit): string {
  const pe = audit.environment.proofEnv;
  const by = pe?.detectedBy?.length ? `, ${vmBasis(pe.detectedBy)}` : "";
  const net = pe?.network === "cut" ? "network cut for the tests" : pe?.network === "on" ? "network on for the tests, because the VM couldn't cut it" : "network not switched";
  const boot = bootstrappedToolsNote(audit.environment);
  return `fresh copy on a disposable VM as provisioned, including its preinstalled tools and running services (no container runtime${by}), ${net}${pe?.proves ? "" : "; this audit's rubric doesn't count a disposable VM as proof"}${boot}`;
}

export function bootstrappedToolsNote(env: Audit["environment"]): string {
  const tools = env.bootstrappedTools ?? [];
  if (!tools.length) return "";
  const names = list([...new Set(tools.map((t) => t.tool))]);
  const totalMs = tools.reduce((sum, t) => sum + Math.max(0, t.durationMs), 0);
  return `; auto-bootstrapped ${names} (${fmtDuration(totalMs)}) — add to .cursor/environment.json so Cloud Agents start warm`;
}

function canaryNote(c: NonNullable<Audit["environment"]["proofEnv"]>["canary"]): string {
  const failed = c.checks.filter((k) => !k.ok);
  return failed.length ? `failed: ${failed.map((k) => `${k.id.replace(/_/g, " ")} (${k.detail})`).join(", ")}; nothing that ran there counts for or against the repo` : `passed: ${c.checks.map((k) => k.id.replace(/_/g, " ")).join(", ")}`;
}

// What lowers trust in the commands that decided the level: one the audit guessed, one a person or
// the agent put in place of the scan's, an image the user overrode, or a result that is a rerun of
// a failure.
function decidingCommandCaps(input: ModelInput): string[] {
  const { audit } = input;
  const comps = new Set(input.rollup.setBy);
  const deciding = audit.contract.filter((k) => (k.component === "*" || comps.has(k.component)) && ["install", "build", "lint", "typecheck", "test"].includes(k.kind) && !k.fallbackFor);
  const out: string[] = [];
  const guessed = deciding.filter((k) => k.confidence === "guessed");
  if (guessed.length) out.push(`${guessed.length === 1 ? `\`${guessed[0].command}\` was` : `${guessed.length} deciding commands were`} guessed, not declared by the repo`);
  const overridden = deciding.filter((k) => k.tier === "override");
  const replacing = overridden.filter((k) => k.replaces?.length);
  const added = overridden.filter((k) => !k.replaces?.length);
  const sources = (ks: typeof overridden) => [...new Set(ks.map((k) => k.source))].join(", ");
  if (replacing.length) out.push(`${replacing.length === 1 ? `\`${replacing[0].command}\` replaces` : `${replacing.length} deciding commands replace`} the scan's command (${sources(replacing)})`);
  if (added.length) out.push(`${added.length === 1 ? `\`${added[0].command}\` was` : `${added.length} deciding commands were`} added to what the scan found (${sources(added)})`);
  if (audit.environment.imageOverride) out.push(`the image was overridden with ${audit.environment.imageOverride}`);
  const ids = new Set(deciding.map((k) => k.id));
  const reran = audit.evidence.filter((e) => e.supersededBy && e.result === "fail" && e.contractId && ids.has(e.contractId));
  if (reran.length) out.push(`${reran.length === 1 ? "a deciding command's result is a rerun" : `${reran.length} deciding commands' results are reruns`} after a failure`);
  return out;
}

function confidenceOf(input: ModelInput, outcome: ReportJson["maturity"]["outcome"]): ReportJson["maturity"]["confidence"] {
  const { audit } = input;
  const low: string[] = [];
  const medium: string[] = [];
  if (outcome === "not_assessed") low.push(noneAssessed(input) ? "no component could be assessed" : input.noResults!);
  if (outcome === "blocked") low.push(`a check that decides Level ${input.rollup.level + 1} was blocked on this machine`);
  if (outcome !== "not_assessed" && audit.tier === "read-only") low.push("the read-only tier runs no repo code");
  if (undetermined(input)) low.push(`Level 1 is undetermined: ${undeterminedCause(input)}`);
  const vm = audit.environment.proofEnv?.kind === "disposable_vm" && audit.environment.proofEnv.proves ? audit.environment.proofEnv : null;
  if (outcome === "proven" && audit.tier !== "read-only" && !audit.environment.containerRuntime && !vm) low.push("setup ran in a fresh copy on the host, not in a clean container");
  if (outcome === "proven" && vm?.network === "on") medium.push("the tests ran on a disposable VM with the network on, because it couldn't be cut there");
  if (outcome === "proven" && audit.evidence.some((e) => e.network === "on" && e.result === "pass")) medium.push("some tests passed only with the network on");
  if (input.partial.partial) medium.push(`${pct(input.partial.unassessedShare, 1)}% of recent changes aren't assessed`);
  const sampled = input.components.filter((c) => c.notAssessedReason?.startsWith("outside the "));
  if (sampled.length) medium.push(`${sampled.length} supported ${sampled.length === 1 ? "component was" : "components were"} left out to keep the audit short`);
  if (outcome === "proven" && input.rollup.couldBe !== null) medium.push("a check that decides the next level couldn't run");
  if (outcome === "proven") medium.push(...decidingCommandCaps(input));
  if (outcome === "proven" && vm && vm.id === "declared" && audit.evidence.some((e) => e.where === "disposable_vm" && e.result !== "not_run")) medium.push("Level 1 was proved on a user-declared disposable VM as provisioned, with its preinstalled tools, rather than in a clean container from a pinned image");
  const level = low.length ? "low" : medium.length ? "medium" : "high";
  return { level, reasons: [...low, ...medium].length ? [...low, ...medium] : ["every check that decides the level ran"] };
}

const START_FAILED = /container \(([^)\s]+)\) didn't start: (.*?)(?:, and host mode wasn't allowed.*)?$/;

// A container that didn't start, in one plain cause: the runtime's raw error stays in the evidence log.
export function startFailureCause(blocked: string): string | null {
  const m = blocked.match(START_FAILED);
  if (!m) return null;
  const [, image, error] = m;
  const first = image.split("/")[0];
  const host = image.includes("/") && /[.:]/.test(first) ? first : "Docker Hub";
  if (/toomanyrequests|rate limit/i.test(error)) return `${host} refused to send the image ${image} because of its rate limit`;
  if (/manifest unknown|not found|pull access denied|repository does not exist|invalid reference/i.test(error)) return `the image ${image} doesn't exist on ${host} or can't be pulled`;
  if (/dial tcp|lookup |no such host|timeout|timed out|connection refused|connection reset|EOF|TLS|x509|certificate|network|proxy|Client\.Timeout/i.test(error)) return `the image ${image} couldn't be pulled, because ${host} couldn't be reached from this machine`;
  return `the audit's container (${image}) didn't start`;
}

// The replay's no-runtime reason (replay.ts noRuntimeReason) in the headline's shorter words.
function noRuntimeCause(blocked: string): string {
  return blocked.replace(/^no container runtime on this machine: [^,]*(?:answered|didn't answer)/, "this machine has no container runtime").replace(/^no container runtime: this audit was run with container runtimes turned off \([^)]*\)/, "container runtimes were turned off for this audit");
}

const INTERNAL_BLOCKED_CODES = new Set([
  "install_blocked",
  "test_blocked",
  "nested_runtime_unavailable",
]);

const HUMAN_BLOCKED_CODES: Record<string, string> = {
  time_budget: "the audit time budget ran out",
  timeout: "a check timed out",
  network_not_cut: "the network couldn't be cut for offline checks",
  sidecar_unavailable: "a service sidecar container couldn't start",
  missing_ref: "a git ref wasn't available in the checkout",
  missing_tool: "a required tool isn't installed on this machine",
  missing_library: "a required system library isn't installed on this machine",
  permission: "this machine didn't grant permission to run the check",
  resource: "this machine hit a memory or disk limit",
  network: "a required network host couldn't be reached",
  registry: "a package registry couldn't be reached or authenticated",
  credential: "required credentials weren't available",
};

const RAW_SNAKE_CODE = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/;

function humanizeBlockedCause(blocked: string): string | null {
  if (blocked === "the install was blocked on this machine" || INTERNAL_BLOCKED_CODES.has(blocked)) return null;
  if (blocked in HUMAN_BLOCKED_CODES) return HUMAN_BLOCKED_CODES[blocked];
  if (RAW_SNAKE_CODE.test(blocked)) return null;
  return startFailureCause(blocked) ?? noRuntimeCause(blocked).replace(/, though the repo's declared image .*$/, "");
}

// Only the steps a level depends on: a refused start command doesn't explain a missing Level 1. With
// components given, only their own steps and the repo's.
export function blockedCauses(input: ModelInput, comps: string[] | null = null): string[] {
  const mine = (c?: string) => !comps || !c || c === "*" || comps.includes(c);
  return [
    ...new Set(
      input.audit.evidence
        .filter((e) => e.kind !== "start" && e.kind !== "doctor" && mine(e.component))
        .map(blockedBy)
        .filter((b): b is string => b !== null)
        .map(humanizeBlockedCause)
        .filter((b): b is string => b !== null),
    ),
  ];
}

// Group skipped components that share the same long notAssessedReason (e.g. `dotnet-windows`) so
// reports don't repeat the same multi-clause platform explanation for every project.
function formatSkippedReasons(
  items: { id: string; changeShare: number; notAssessedReason?: string }[],
  opts: { mode: "because" | "paren"; pctSuffix?: string; commaBeforeBecause?: boolean },
): string[] {
  const byReason = new Map<string, typeof items>();
  const order: string[] = [];
  for (const c of items) {
    const r = c.notAssessedReason ?? (opts.mode === "because" ? "it isn't assessed" : "not assessed");
    if (!byReason.has(r)) {
      byReason.set(r, []);
      order.push(r);
    }
    byReason.get(r)!.push(c);
  }
  const sep = opts.commaBeforeBecause ? ", because " : " because ";
  const out: string[] = [];
  for (const reason of order) {
    const group = byReason.get(reason)!;
    const labelOf = (c: (typeof items)[number]) => `${c.id} (${pct(c.changeShare, 1)}%${opts.pctSuffix ?? ""})`;
    if (group.length > 1 && reason.length > 60) {
      if (opts.mode === "because") out.push(`${list(group.map(labelOf))}${sep}${becauseOf(reason)}`);
      else out.push(`${list(group.map(labelOf))} (${reason})`);
    } else {
      for (const c of group) {
        if (opts.mode === "because") out.push(`${labelOf(c)}${sep}${becauseOf(reason)}`);
        else out.push(`${c.id} (${pct(c.changeShare, 1)}%${opts.pctSuffix ?? ""}, ${reason})`);
      }
    }
  }
  return out;
}

// Each is a clause that follows "it" in the headline.
function whyNoneAssessed(input: ModelInput): string[] {
  const skipped = input.components.filter((c) => !c.assessed).sort((a, b) => b.changeShare - a.changeShare);
  if (skipped.length === 0) return ["found no package it supports"];
  const detailed = `skipped ${list(formatSkippedReasons(skipped, { mode: "because", pctSuffix: " of changes" }))}`;
  return [detailed, `skipped ${skipped.length} ${skipped.length === 1 ? "component whose toolchain" : "components whose toolchains"} the audit doesn't support yet`];
}

function platformNeed(c: { stack?: string; notAssessedReason?: string }): string | null {
  const fromStack = STACKS.find((s) => s.id === c.stack)?.needs;
  if (fromStack) return fromStack;
  const m = (c.notAssessedReason ?? "").match(/\bneeds (Windows|macOS with Xcode)\b/i);
  return m ? (m[1].toLowerCase() === "windows" ? "Windows" : "macOS with Xcode") : null;
}

function platformNeedsOf(input: ModelInput): string[] | null {
  const skipped = input.components.filter((c) => !c.assessed).sort((a, b) => b.changeShare - a.changeShare);
  if (!skipped.length || skipped.length !== input.components.length) return null;
  const needs = skipped.map(platformNeed);
  if (needs.some((n) => !n)) return null;
  return [...new Set(needs as string[])];
}

// When every component is blocked only by the platform it builds on, such as Windows-only .NET or an
// Xcode app, the headline names that need, so the missing level never reads as a missing toolchain
// or a broken repo. Null when any component is skipped for another reason.
function platformBlocked(input: ModelInput): string[] | null {
  const skipped = input.components.filter((c) => !c.assessed).sort((a, b) => b.changeShare - a.changeShare);
  const needs = skipped.map(platformNeed);
  if (!skipped.length || needs.some((n) => !n)) return null;
  const byNeed = new Map<string, string[]>();
  skipped.forEach((c, i) => byNeed.set(needs[i]!, [...(byNeed.get(needs[i]!) ?? []), c.id]));
  const one = skipped.length === 1;
  const tail = `to build; ${one ? "it's" : "they're"} blocked on this machine, not broken`;
  const named = [...byNeed].map(([need, ids]) => `${list(ids)} ${ids.length === 1 ? "needs" : "need"} ${need}`);
  const all = [...byNeed.keys()];
  return [`${list(named)} ${tail}`, `${one ? "its one component needs" : `all ${skipped.length} components need`} ${all.length === 1 ? all[0] : list(all).replace(/ and /, " or ")} ${tail}`];
}

function hasNestedRuntimeBlocked(input: ModelInput, causes: string[], comps: string[] | null = null): boolean {
  if (causes.some((c) => /nested_runtime_unavailable|requires? (?:a )?Docker|no nested Docker runtime/i.test(c))) return true;
  const mine = (c?: string) => !comps || !c || c === "*" || comps.includes(c);
  if (
    input.audit.evidence.some((e) => {
      if (!mine(e.component)) return false;
      const b = blockedBy(e);
      return Boolean(b && b.startsWith("nested_runtime_unavailable"));
    })
  ) {
    return true;
  }
  for (const [comp, recs] of Object.entries(input.audit.serviceChecks ?? {})) {
    if (!mine(comp)) continue;
    if (recs.some((r) => r.outcome === "blocked" && r.blockedReason === "nested_runtime_unavailable")) return true;
  }
  return false;
}

// What would let a rerun give the level, for the cause this audit hit; null when only support for
// the stack would, which the part 1 support line covers.
export function rerunAdvice(input: ModelInput, causes: string[], verb: "give one" | "prove it", comps: string[] | null = null): string | null {
  if (input.audit.tier === "read-only") return `A local-exec audit can ${verb}.`;
  const trustedVm = input.audit.environment.proofEnv?.kind === "disposable_vm" && input.audit.environment.proofEnv.proves;
  if (!input.audit.environment.containerRuntime && !trustedVm) return `A rerun where Docker is available, such as CI, can ${verb}.`;
  if (causes.some((c) => NOT_SUPPORTED.test(c))) return null;
  if (trustedVm && !input.audit.environment.containerRuntime && hasNestedRuntimeBlocked(input, causes, comps)) {
    return `Enable Docker in the Cloud Agent environment or rerun in Docker-enabled CI to ${verb}.`;
  }
  if (causes.some((c) => / couldn't be pulled| can't be pulled| rate limit/.test(c))) return `A rerun where that image can be pulled, or with another image passed with --image, can ${verb}.`;
  if (causes.some((c) => / hit .*network/.test(c))) return `A rerun with open network access can ${verb}.`;
  if (causes.some((c) => /in the audit's image/.test(c))) return `A rerun with an image that has the tool, passed with --image, can ${verb}.`;
  return `A rerun where these checks can run can ${verb}.`;
}

const MAX_HEADLINE_CHARS = 400;

function trimHeadlineChars(s: string, maxChars = MAX_HEADLINE_CHARS): string {
  if (s.length <= maxChars) return s;
  const slice = s.slice(0, maxChars - 1);
  const cut = slice.lastIndexOf(" ");
  let base = cut > Math.floor(maxChars * 0.5) ? slice.slice(0, cut) : slice;
  // Avoid leaving an unclosed backtick span when truncating a long headline.
  if ((base.match(/`/g)?.length ?? 0) % 2 === 1) {
    const open = base.lastIndexOf("`");
    if (open > 0) base = base.slice(0, open);
  }
  base = base.replace(/[,;:.\s]+$/, "");
  return `${base}.`;
}

function headlineFor(input: ModelInput, ready: string[], setByShare: number): string {
  const { rollup, rubric } = input;
  const top = input.top;
  const active = [...input.active];
  const limit = rubric.part1.maxHeadlineWords;
  // The narration's works clause may stand in for a variant's optional clauses; the not-assessed
  // clause is added only where the chosen variant leaves room.
  const works = worksText(input);
  const fits = (s: string) => wordCount(s) <= limit && s.length <= MAX_HEADLINE_CHARS;
  const fit = (...c: string[]) => {
    if (works) {
      for (const x of c) {
        const withU = withUnassessed(input, x) + works;
        if (fits(withU)) return withU;
        if (fits(x + works)) return x + works;
      }
    }
    for (const x of c) {
      const withU = withUnassessed(input, x);
      if (fits(withU)) return withU;
    }
    for (const x of c) {
      if (fits(x)) return x;
    }
    const fallback = c.find((x) => x.length <= MAX_HEADLINE_CHARS) ?? c[c.length - 1];
    return trimHeadlineChars(withUnassessed(input, fallback).length <= MAX_HEADLINE_CHARS ? withUnassessed(input, fallback) : fallback);
  };
  if (noneAssessed(input)) {
    const platform = platformBlocked(input);
    if (platform) return fit(...platform.map((why) => `No component could be assessed, so this audit can't give a level yet: ${why}.`));
    return fit(...whyNoneAssessed(input).map((why) => `No component could be assessed, so this audit can't give a level yet: it ${why}.`), "No component could be assessed, so this audit can't give a level yet.");
  }
  if (input.noResults) {
    if (input.audit.tier === "read-only") return "This read-only audit ran no repo code, so it gives no level yet. A local-exec audit can give one.";
    const causes = blockedCauses(input);
    const rerun = rerunAdvice(input, causes, "give one");
    const where = input.audit.environment.containerRuntime ? "in the audit's container" : "on this machine";
    const tail = rerun ? ` ${rerun}` : "";
    return fit(...(causes.length ? [`Nothing could be checked ${where}, so this audit gives no level: ${list(causes)}.${tail}`] : []), `Nothing could be checked ${where}, so this audit gives no level.${tail}`);
  }
  if (undetermined(input)) {
    const held = leadFirst(input, capComps(input));
    const where = held.length <= 3 ? list(held) : `all ${held.length} ${held.length === active.length ? "active " : ""}components`;
    const cause = undeterminedCause(input);
    return fit(`Level 1 is undetermined for ${where}: no check failed for a reason in the repo, but ${cause}.`, `Level 1 is undetermined for ${where}: ${cause}.`, `Level 1 is undetermined for ${where}.`);
  }
  if (unproven(input)) {
    const held = leadFirst(input, capComps(input));
    const where = held.length <= 3 ? list(held) : `all ${held.length} ${held.length === active.length ? "active " : ""}components`;
    const readOnly = input.audit.tier === "read-only";
    const causes = blockedCauses(input, held);
    // Level 1 proved on a VM that couldn't cut the network: no step was blocked, and the offline
    // condition is what waits, so the missing container runtime isn't the reason.
    const networkOn = !readOnly && causes.length === 0 && capReasons(input).some((c) => c.condition === "clean.offline" && c.state === "blocked");
    const trustedVm = input.audit.environment.proofEnv?.kind === "disposable_vm" && input.audit.environment.proofEnv.proves;
    const why = readOnly ? "the read-only tier runs no repo code" : networkOn ? NETWORK_NOT_CUT : !input.audit.environment.containerRuntime && !trustedVm ? list(causes.some((c) => /container runtime/.test(c)) ? causes : ["this machine has no container runtime", ...causes]) : causes.length ? list(causes) : "a check that decides it couldn't run here";
    const rerun = rerunAdvice(input, causes, "prove it", held);
    const tail = rerun ? ` ${rerun}` : "";
    const other = notMachineCause(input);
    if (other) return fit(`Level ${rollup.level + 1} couldn't be proved for ${where}: ${other}.`, `Level ${rollup.level + 1} couldn't be proved for ${where}.`);
    const shortWhy = why.replace(/, and host mode wasn't allowed \(--allow-host\), so no repo command ran outside a container/g, "");
    return fit(`Level ${rollup.level + 1} couldn't be proved for ${where} because ${why}.${tail}`, `Level ${rollup.level + 1} couldn't be proved for ${where} because ${shortWhy}.${tail}`, `Level ${rollup.level + 1} couldn't be proved for ${where} on this machine.${tail}`);
  }
  if (rollup.level >= 2 && (top.length === 0 || top.every((t) => t.kind !== "fix" || (itemLevel(rubric, t) ?? 0) >= 3))) {
    if (rollup.level >= 3) {
      const setBy = leadFirst(input, rollup.setBy.length ? rollup.setBy : active);
      const where = setBy.length <= 3 ? list(setBy) : `all ${setBy.length} active components`;
      const many = setBy.length > 1;
      const lastRecheck = input.history.filter((h) => h.kind === "recheck").at(-1);
      const recheckNote = lastRecheck?.result === "passed" ? " Recent rechecks passed." : "";
      if (rollup.level >= 4) {
        const levelName = `Level 4, ${rubric.scale[4].plain}`;
        const leadId = setBy[0];
        const o = input.audit.outcomes;
        const runOpts = o ? { production: !input.audit.seed.pinned && !input.audit.clockPinned && o.source !== "file", from: o.window.from, minOpened: rubric.level3.absoluteMinAgentPRs } : {};
        const run = leadId ? level3Run(input.history, leadId, runOpts) : [];
        const base = leadId ? (rubric.level4.rule === "streak" || rubric.level4.rule === "statistical-ledger" ? run[0] : previousAtLevel3(input.history, leadId)) : null;
        const nowAgent = (leadId ? o?.byComponent[leadId] : undefined) ?? o?.agent;
        const growth = base && nowAgent && base.opened > 0 ? `agent PR volume grew from ${base.opened} to ${nowAgent.opened} while targets held` : "agent PR volume grew across back-to-back windows while targets held";
        const verb = many ? "reach" : "reaches";
        return fit(`${where} ${verb} ${levelName}: ${growth}.${recheckNote}`, `${where} ${verb} ${levelName}: ${growth}.`, `${where} ${verb} ${levelName}.`);
      }
      const levelName = `Level 3, ${rubric.scale[3].plain}`;
      const l3Summary = rubric.level3.rule === "scored-0.3"
        ? `Agent PRs in ${where} reach ${levelName}, passing held-out change verification, contract checks, and governance controls.${recheckNote} Widen the work agents take to grow volume.`
        : `Agent PRs in ${where} reach ${levelName}, meeting your team's targets.${recheckNote} Widen the work agents take to grow volume.`;
      return fit(l3Summary, `Agent PRs in ${where} reach ${levelName}.${recheckNote}`, `Agent PRs in ${where} reach ${levelName}.`);
    }
    const one = active.length === 1;
    const where = active.length <= 3 ? list(active) : `all ${active.length} active components`;
    // "builds" only when every active component has a build step that passed; many have none.
    const built = active.every((id) => input.audit.contract.some((c) => c.kind === "build" && (c.component === id || c.component === "*") && input.audit.evidence.some((e) => e.contractId === c.id && e.result === "pass")));
    const does = one ? (built ? "it installs, builds and passes its" : "it installs and passes its") : built ? "they install, build and pass their" : "they install and pass their";
    return fit(`Nothing blocks agents in ${where}: from a clean checkout ${does} tests, and ${one ? "its" : "their"} tests caught the planted bugs. Start giving agents work there.`);
  }
  const setBy = leadFirst(input, rollup.setBy);
  const names = list(setBy);
  const share = active.length > 1 ? `, and ${pct(setByShare, 1)}% of recent changes land there` : "";
  const readyLine = ready.length ? ` ${list(ready)} ${ready.length > 1 ? "are" : "is"} already at Level 2.` : "";
  const many = setBy.length > 1;
  const their = many ? "their" : "its";
  if (rollup.level === 0) {
    // Each component is named with the Level 1 condition that failed for it, read from its states,
    // and one whose checks were only blocked is never said to fail.
    const own = setBy.map((id) => ({ id, ...level0Hold(input, id) }));
    const failed = own.filter((o) => o.cond !== null);
    // An undetermined component is one fact about the repo short of a result, not a machine's limit.
    const undecided = own.filter((o) => o.cond === null && compLevel(input, o.id)?.undetermined).map((o) => o.id);
    const unchecked = own.filter((o) => o.cond === null && !undecided.includes(o.id)).map((o) => o.id);
    const blockers = new Set(failed.map((o) => o.cond));
    if (new Set(failed.map((o) => o.says)).size > 1 || unchecked.length || undecided.length) {
      const names = (ids: string[], other: string) => (ids.length <= 3 ? list(ids) : `${ids.length} ${other} components`);
      const off = [...(unchecked.length ? [`${names(unchecked, "other")} couldn't be checked on this machine`] : []), ...(undecided.length ? [`Level 1 is undetermined for ${names(undecided, "other")}`] : [])];
      const each = list([...failed.map((o) => `${o.id} ${o.says}`), ...off]);
      const eachShort = list(failed.map((o) => `${o.id} ${o.says}`));
      const rest = unchecked.length ? "other components couldn't be checked on this machine" : "Level 1 is undetermined for the others";
      return fit(`${each}, so agents can't check their changes there yet${share}.${readyLine}`, `${each}${share}.`, `${each}.`, `${eachShort}; ${rest}.`);
    }
    const names = list(failed.map((o) => o.id));
    const many = failed.length > 1;
    const their = many ? "their" : "its";
    if (blockers.has("clean.install")) {
      const why = because(input, "clean.install", their);
      return fit(`${names} ${many ? "don't" : "doesn't"} install from a clean checkout${why}, so agents can't build or test ${many ? "them" : "it"} yet.${readyLine}`, `${names} ${many ? "don't" : "doesn't"} install from a clean checkout, so agents can't build or test ${many ? "them" : "it"} yet.${readyLine}`);
    }
    if (blockers.has("clean.test:missing")) return fit(`${names} ${many ? "have" : "has"} no tests, so agents can't check their own changes${share}.${readyLine}`);
    if (blockers.has("clean.build")) return fit(`${names} ${many ? "don't" : "doesn't"} build from a clean checkout${because(input, "clean.build", their)}${share}.${readyLine}`, `${names} ${many ? "don't" : "doesn't"} build from a clean checkout${share}.${readyLine}`);
    // With no cause found, the failing tests the output names are the reader's best lead; the network
    // is named only when the output showed it.
    const cause = because(input, "clean.test", their) || failedTests(input);
    return fit(`Agents can't pass the tests in ${names} from a clean checkout${cause}${share}.${readyLine}`, `Agents can't pass the tests in ${names} from a clean checkout${share}.${readyLine}`);
  }
  const verdictFor = (id: string) => {
    const evs = [...input.audit.evidence].reverse().filter((e) => e.contractId === id);
    const ev = evs.find((e) => e.where === "container" || e.where === "fresh_copy" || e.where === "disposable_vm") ?? evs[0];
    return ev ? verdictOf(ev, rubric) : "not_run";
  };
  const failingKinds = [...new Set(input.audit.contract.filter((c) => (rollup.setBy.includes(c.component) || c.component === "*") && ["build", "lint", "typecheck", "test"].includes(c.kind) && verdictFor(c.id) === "repo_fault").map((c) => (c.kind === "typecheck" ? "type-check" : c.kind)))];
  const canaryMissed = input.audit.evidence.some((e) => e.canary?.kind === "typecheck" && verdictOf(e, rubric) === "repo_fault" && rollup.setBy.includes(e.component ?? ""));
  const lintCanaryMissed = input.audit.evidence.some((e) => e.canary?.kind === "lint" && verdictOf(e, rubric) === "repo_fault" && rollup.setBy.includes(e.component ?? ""));
  const why: Partial<Record<CondId, string>> = {
    commands: failingKinds.length
      ? `${their} ${list(failingKinds)} ${failingKinds.length > 1 ? "commands fail" : "command fails"}`
      : canaryMissed
        ? `${their} type-check passes with a type error planted in the code`
        : lintCanaryMissed
          ? `${their} lint command passes with a lint violation planted in the code`
          : `${their} checks don't all pass`,
    "clean.offline": `${their} tests pass only with the network on`,
    faults: `${their} tests can't yet catch wrong changes`,
    instructions: `${their} agent instructions don't match the repo`,
    safety: !input.audit.safety.some((s) => s.blocking) && heldForReview(input.audit).length ? "values in the code that look like secrets need review" : input.audit.safety.filter((s) => s.blocking).every((s) => s.kind === "secret") ? "a secret is committed to the repo" : "normal work needs production access",
    lockfile: `${their} frozen install doesn't reproduce a committed lockfile`,
    "service.emulated_deps": `${their} emulated backing services don't pass two clean offline runs`,
    "service.offline_stubs": `${their} tests don't stub external APIs offline`,
    "service.boot_smoke": `${their} service fails its offline boot and smoke check`,
    "service.migrations_and_contracts": `${their} database migrations or API contracts fail validation`,
  };
  // Only a condition that failed is a "but"; one blocked here is named as unchecked, never as failing.
  const stateOf = (c: CondId) => rollup.setBy.map((id) => input.states.get(id)?.[c].state ?? "unknown");
  const chosen = input.slots?.cause?.condition;
  const order = chosen && rubric.level2.includes(chosen) ? [chosen, ...rubric.level2.filter((c) => c !== chosen)] : rubric.level2;
  const failing = order.filter((c) => why[c] && stateOf(c).includes("not_met")).map((c) => why[c]!);
  const blockedUnchecked: string[] = [];
  const skippedUnchecked: string[] = [];
  const inconclusiveUnchecked: string[] = [];
  const evById = new Map(input.audit.evidence.map((e) => [e.id, e]));
  for (const c of rubric.level2) {
    if (!UNCHECKED[c] || stateOf(c).includes("not_met")) continue;
    const states = stateOf(c);
    if (!states.some((s) => s === "blocked" || s === "unknown")) continue;
    const hasBlocked = states.includes("blocked");
    const evRows = rollup.setBy.flatMap((id) => (input.states.get(id)?.[c]?.evidence ?? []).map((eid) => evById.get(eid)).filter((e): e is Evidence => Boolean(e)));
    const allSkipped = evRows.length > 0 && evRows.every((e) => Boolean(e.skipped));
    const ranEvidence = evRows.some((e) => !e.skipped);
    if (!hasBlocked && allSkipped) skippedUnchecked.push(UNCHECKED[c]!);
    else if (!hasBlocked && ranEvidence) inconclusiveUnchecked.push(UNCHECKED[c]!);
    else blockedUnchecked.push(UNCHECKED[c]!);
  }
  // Nothing failed: a check that decides the next level didn't produce a result, which a step can
  // settle; saying the checks can't catch wrong changes would claim a failure no run showed.
  const undecided = failing.length ? null : notMachineCause(input);
  if (undecided) return fit(`Level ${rollup.level + 1} couldn't be proved for ${names}: ${undecided}.${readyLine}`, `Level ${rollup.level + 1} couldn't be proved for ${names}: ${undecided}.`, `Level ${rollup.level + 1} couldn't be proved for ${names}.`);
  const but = failing.length ? list(failing) : `${their} checks can't yet catch wrong changes`;
  const offParts: string[] = [];
  if (failing.length && inconclusiveUnchecked.length) {
    const plural = inconclusiveUnchecked.length > 1 || inconclusiveUnchecked[0] === "planted faults" || inconclusiveUnchecked[0].startsWith("some ") || inconclusiveUnchecked[0].endsWith("s");
    offParts.push(`${list(inconclusiveUnchecked)} ${plural ? "were" : "was"} inconclusive`);
  }
  if (failing.length && skippedUnchecked.length) {
    const plural = skippedUnchecked.length > 1 || skippedUnchecked[0] === "planted faults" || skippedUnchecked[0].startsWith("some ") || skippedUnchecked[0].endsWith("s");
    offParts.push(`${list(skippedUnchecked)} ${plural ? "were" : "was"} skipped`);
  }
  if (failing.length && blockedUnchecked.length) {
    offParts.push(`${list(blockedUnchecked)} couldn't run on this machine`);
  }
  const off = offParts.length ? `; ${offParts.join("; ")}` : "";
  const summarizeFailing = (maxShown: number) => {
    const rest = failing.length - maxShown;
    return `${failing.slice(0, maxShown).join(", ")}, and ${rest} ${rest === 1 ? "other check fails" : "other checks fail"}`;
  };
  const compact: string[] = [];
  if (failing.length > 3) compact.push(`Agents can build and test ${names}, but ${summarizeFailing(3)}.`);
  if (failing.length > 2) compact.push(`Agents can build and test ${names}, but ${summarizeFailing(2)}.`);
  if (failing.length > 1) compact.push(`Agents can build and test ${names}, but ${summarizeFailing(1)}.`);
  compact.push(`Agents can build and test ${names}, but ${their} Level 2 checks fail.`);
  return fit(
    `Agents can build and test ${names}, but ${but}${off}${share}.${readyLine}`,
    `Agents can build and test ${names}, but ${but}${off}${share}.`,
    `Agents can build and test ${names}, but ${but}${share}.`,
    `Agents can build and test ${names}, but ${but}.`,
    ...compact,
  );
}

const UNCHECKED: Partial<Record<CondId, string>> = {
  commands: "some of the commands",
  faults: "planted faults",
  instructions: "some agent instructions",
  lockfile: "the lockfile check",
  "service.emulated_deps": "emulated backing services",
  "service.offline_stubs": "offline external API stubs",
  "service.boot_smoke": "service boot and smoke checks",
  "service.migrations_and_contracts": "database migrations and API contracts",
};

// The Level 1 condition that failed for a component, as a phrase that follows its name; cond is null
// when none failed and its checks were only blocked or not run.
function level0Hold(input: ModelInput, id: string): { cond: string | null; says: string } {
  const s = input.states.get(id);
  if (s?.["clean.install"].state === "not_met") return { cond: "clean.install", says: "doesn't install from a clean checkout" };
  if (s?.["clean.test"].state === "not_met" && s["clean.test"].evidence.length === 0) return { cond: "clean.test:missing", says: "has no tests" };
  if (s?.["clean.build"].state === "not_met") return { cond: "clean.build", says: "doesn't build from a clean checkout" };
  if (s?.["clean.test"].state === "not_met") return { cond: "clean.test", says: "fails its tests from a clean checkout" };
  return { cond: null, says: "couldn't be checked on this machine" };
}

// Below Level 2 with no fix to offer, or with every condition of the next level blocked on this
// machine, means a deciding check couldn't run, not that nothing blocks.
// A condition that failed always holds the level, whatever else couldn't run.
function unproven(input: ModelInput): boolean {
  if (input.rollup.level >= 2) return false;
  const caps = capReasons(input);
  if (caps.some((c) => c.state === "not_met")) return false;
  if (input.top.every((t) => t.kind !== "fix")) return true;
  return caps.length > 0 && caps.every((c) => c.state === "blocked");
}

// Below Level 2 only: from there the caps are outcome targets, which no step of the audit fails.
function anyFailed(input: ModelInput): boolean {
  return input.rollup.level < 2 && capReasons(input).some((c) => c.state === "not_met");
}

export const NETWORK_NOT_CUT = "the network couldn't be cut for the tests on this machine";

// Why the next level couldn't be proved when this machine isn't the reason, or null when it is.
function notMachineCause(input: ModelInput): string | null {
  const trustedVm = input.audit.environment.proofEnv?.kind === "disposable_vm" && input.audit.environment.proofEnv.proves;
  if (input.audit.tier === "read-only" || (!input.audit.environment.containerRuntime && !trustedVm)) return null;
  const caps = capReasons(input);
  if (caps.length === 0 || caps.some((c) => c.state === "blocked")) return null;
  const reason = caps.find((c) => c.state === "unknown")?.reason;
  if (!reason) return null;
  // Part 1 carries this reason, so the audit's own words for its steps become plain ones, and a
  // reason that still holds one gives way to a plain sentence the seal will accept.
  const plain = reason.replace(/^planted faults skipped by --no-mutants$/, "this run skipped planted faults").replace(/\breplay(ed|s|ing)?\b/gi, (_m, s?: string) => (s?.toLowerCase() === "ed" ? "run" : s?.toLowerCase() === "s" ? "runs" : s?.toLowerCase() === "ing" ? "running" : "run"));
  return input.rubric.part1.bannedTerms.some((t) => plain.toLowerCase().includes(t.toLowerCase())) ? "a check that decides it didn't produce a result" : plain;
}

// The row the narration chose as the cause for this condition, else the lead's latest, else the latest.
function causeRow(input: ModelInput, fails: Evidence[]): Evidence | undefined {
  const chosen = input.slots?.cause?.evidence;
  return fails.find((e) => e.id === chosen) ?? fails.filter((e) => input.rollup.setBy.includes(e.component ?? "")).at(-1) ?? fails.at(-1);
}

// Lead first, then the others in their order.
function leadFirst(input: ModelInput, ids: string[]): string[] {
  const lead = input.slots?.lead;
  return lead && ids.includes(lead) ? [lead, ...ids.filter((x) => x !== lead)] : ids;
}

function because(input: ModelInput, cond: CondId, their: string): string {
  const fails = input.audit.evidence.filter((e) => e.condition === cond && e.diagnosis && verdictOf(e, input.rubric) === "repo_fault");
  const d = causeRow(input, fails)?.diagnosis;
  if (!d) return "";
  if (d.cause === "service") return ` because ${their} tests need ${serviceLabel(d, (p) => `a service on port ${p}`)} running, which the setup doesn't start`;
  if (d.cause === "registry") return " because private registry credentials weren't provided";
  if (d.cause === "credential") return ` because it ${d.detail}`;
  if (d.cause === "unknown" && !(d.fromTool && quotable(input, d.detail))) return "";
  return ` because ${d.detail}`;
}

// A tool's own words go into part 1 only when they hold none of the terms part 1 never uses.
function quotable(input: ModelInput, text: string): boolean {
  return !input.rubric.part1.bannedTerms.some((t) => text.toLowerCase().includes(t.toLowerCase()));
}

// The failing tests an unexplained test failure names ("X and 5 more failed"), as a clause.
function failedTests(input: ModelInput): string {
  const fails = input.audit.evidence.filter((e) => e.condition === "clean.test" && e.diagnosis?.cause === "unknown" && verdictOf(e, input.rubric) === "repo_fault");
  const d = causeRow(input, fails)?.diagnosis;
  return d && / failed$/.test(d.detail) && !/\s/.test(d.detail.replace(/ and \d+ more failed$| failed$/, "")) && quotable(input, d.detail) ? `: ${d.detail}` : "";
}

function gapText(item: RoadmapItem): string {
  return item.title.replace(/`/g, "");
}

// The level named is the one the step's own conditions belong to, so a Level 2 step never claims
// Level 1 because another component in its unlocks rises to Level 1.
export function blocksText(rubric: Rubric, item: RoadmapItem): string {
  if (item.kind !== "fix") return item.template === "targets" ? "Needs a decision" : "Can start now";
  const own = item.fixes.map((f) => f.component).find((c) => c !== "*");
  const level = itemLevel(rubric, item);
  if (level !== null) {
    const rises = [...item.unlocks.matchAll(/(?:^|, |toward )(\S+) to Level (\d)/g)].filter((x) => Number(x[2]) === level).map((x) => x[1]);
    if (item.fixes.every((f) => f.component === "*") && rises.length > 1) return `Blocks Level ${level} for ${list(rises)}`;
    const who = own && rises.includes(own) ? own : (rises[0] ?? own);
    return who ? `Blocks Level ${level} for ${who}` : `Blocks Level ${level}`;
  }
  const mine = own ? item.unlocks.match(new RegExp(`(?:^|, )${own.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} to Level (\\d)`)) : null;
  if (mine) return `Blocks Level ${mine[1]} for ${own}`;
  const m = item.unlocks.match(/^(.+?) to Level (\d)/);
  if (m) return `Blocks Level ${m[2]} for ${m[1].split(",")[0]}`;
  return "Blocks the next level";
}

function stats3(input: ModelInput): ReportJson["executive"]["numbers"] {
  const { rubric, audit } = input;
  const activeIds = [...input.active];
  const ready = activeIds.filter((id) => (compLevel(input, id)?.level ?? 0) >= 2).length;
  // The third number keeps one meaning on every audit: changes in components below Level 2, the
  // bar for delegating work, so it can be compared with the first and the last audit.
  const bar = 2;
  const isUnproven = (id: string) => {
    const l = compLevel(input, id);
    return Boolean(l) && unprovenLevel1(l!.level, l!.couldBe, componentCaps(input, id));
  };
  const belowComps = input.components.filter((c) => c.assessed && input.active.has(c.id) && (compLevel(input, c.id)?.level ?? 0) < bar);
  const below = belowComps.reduce((s, c) => s + c.changeShare, 0);
  const unprovenOnly = belowComps.length > 0 && belowComps.every((c) => isUnproven(c.id));
  const someUnproven = belowComps.some((c) => isUnproven(c.id));
  const { baseline: first, last: prev, distinct } = baselineAndLastAudits(input.history);
  const days = audit.profile?.historyDays ?? 90;
  const readyThen = (h: HistoryLine) => `${h.active.filter((id) => (h.levels[id] ?? 0) >= 2).length} of ${h.active.length}`;
  const belowThen = (h: HistoryLine) => `${pct(h.active.filter((id) => (h.levels[id] ?? 0) < bar).reduce((s, id) => s + (h.shares[id] ?? 0), 0), 1)}%`;
  // Assessed components under the change-share line are left out of the count; say so next to it.
  const inactive = input.components.filter((c) => c.assessed && !input.active.has(c.id)).map((c) => c.id);
  const inactiveNote = inactive.length ? `; ${list(inactive)} ${inactive.length > 1 ? "get" : "gets"} under ${Math.round(rubric.repoLevel.activeShare * 100)}% of changes, so ${inactive.length > 1 ? "they aren't" : "it isn't"} counted` : "";
  const onDisposableVm = audit.environment.proofEnv?.kind === "disposable_vm" || audit.evidence.some((e) => e.where === "disposable_vm");
  const windowNote = audit.profile?.totalChanges === 0 ? `no commits in the last ${days} days (equal-weight share)` : `counting the last ${days} days`;
  const readyComparisonBase = `Level 2 needs ${activeIds.length} of ${activeIds.length}`;
  let readyComparison = readyComparisonBase;
  let belowComparison = `Level ${bar} needs 0%, ${windowNote}`;
  if (distinct && first && prev) {
    readyComparison = `First audit: ${readyThen(first)}; last audit: ${readyThen(prev)}`;
    belowComparison = `First audit: ${belowThen(first)}; last audit: ${belowThen(prev)}, ${windowNote}`;
  } else if (prev) {
    readyComparison = `Last audit: ${readyThen(prev)}`;
    belowComparison = `Last audit: ${belowThen(prev)}, ${windowNote}`;
  }
  const o = audit.outcomes;
  const ciValue = o ? describeRate(rate(o.agent.firstTimeCiPass, o.agent.firstTimeCiKnown, rubric, windowLabel(o))) : "not measured";
  const ciComparison = o ? `${describeRate(rate(o.control.firstTimeCiPass, o.control.firstTimeCiKnown, rubric, windowLabel(o)))}, ${windowLabel(o)}` : "";
  const ci = { label: "Agent PRs that pass CI the first time", value: ciValue, comparison: o ? `Other PRs: ${ciComparison}` : "The audit needs read access to pull requests to compare agent PRs with other PRs" };
  if (noneAssessed(input)) {
    const found = input.components.length;
    return [
      { label: "Components ready for agents", value: "none assessed", comparison: `${found} ${found === 1 ? "component" : "components"} found, and ${found === 1 ? "it can't" : "none can"} be assessed yet` },
      ci,
      { label: "Recent changes this audit couldn't assess", value: `${pct(input.partial.unassessedShare, 1)}%`, comparison: `${windowNote.charAt(0).toUpperCase() + windowNote.slice(1)}; a level needs at least one assessed component` },
    ];
  }
  if (notAssessed(input)) {
    const assessed = input.components.filter((c) => c.assessed);
    const share = assessed.reduce((s, c) => s + c.changeShare, 0);
    return [
      { label: "Components ready for agents", value: "none checked", comparison: `${assessed.length} of ${input.components.length} ${input.components.length === 1 ? "component" : "components"} could be assessed, but no check could run` },
      ci,
      { label: "Recent changes this audit couldn't check", value: `${pct(share + input.partial.unassessedShare, 1)}%`, comparison: `${windowNote.charAt(0).toUpperCase() + windowNote.slice(1)}; a level needs at least one real check result` },
    ];
  }
  return [
    { label: "Components ready for agents", value: `${ready} of ${activeIds.length}`, comparison: readyComparison + inactiveNote },
    ci,
    {
      label: unprovenOnly ? `Recent changes in components not yet proven at Level ${bar}` : someUnproven ? `Recent changes in components below or not yet proven at Level ${bar}` : `Recent changes in components below Level ${bar}`,
      value: `${pct(below, 1)}%`,
      comparison: unprovenOnly
        ? `${onDisposableVm ? "Proving Level 1 needs a rerun without the blocked checks" : `Proving Level 1 needs ${provingPlace(rubric)}`}; ${windowNote}`
        : belowComparison,
    },
  ];
}

// Quadrants run left to right, top then bottom: low effort and high impact first.
export function quadrantOf(rubric: Rubric, x: number, y: number): string {
  const [doFirst, bigUnlocks, quickFills, later] = rubric.matrixQuadrants;
  return y >= 0.5 ? (x < 0.5 ? doFirst : bigUnlocks) : x < 0.5 ? quickFills : later;
}

function outcomeLabel(level: Level, rubric?: Rubric, reasonText?: string): string {
  if (level === 3) return "agent PR volume grows while the targets hold";
  if (rubric?.level3.rule === "scored-0.3") {
    if (reasonText && /\bowner\b/i.test(reasonText)) return "a recorded owner";
    if (reasonText && /\b(?:ci-attested|seal)\b/i.test(reasonText)) return "a CI-attested seal";
    return "Level 3 readiness requirements";
  }
  return "agent PRs meet the team's targets";
}

function nextLine(input: ModelInput): string {
  const { rubric, rollup } = input;
  const L = rollup.level;
  if (L >= 4) {
    const verifiedRecheck = input.history.filter((h) => h.kind === "recheck").at(-1)?.result === "passed";
    return verifiedRecheck ? "This is the top of the scale. Recent rechecks passed; keep them running to hold Level 4." : "This is the top of the scale. Run regular rechecks to verify Level 4 holds over time.";
  }
  const next = rubric.scale[L + 1];
  if (noneAssessed(input)) return `Next: Level ${L + 1}, ${next.plain}, once a component can be assessed. No condition has been checked yet.`;
  if (notAssessed(input)) return `Next: Level ${L + 1}, ${next.plain}, once a check can run. No condition has been checked yet.`;
  if (L === 3) return `Next: Level 4, ${next.plain}. ${rollup.outcomeReasons.length ? `${rollup.outcomeReasons[0].text.replace(/^Level 4 needs/, "It needs")}.` : "It needs agent PR volume to grow while the targets hold."}`;
  if (L >= 2) {
    if (rubric.level3.rule === "scored-0.3") {
      return `Next: Level ${L + 1}, ${next.plain}. It needs held-out change verification, contract checks, blast-radius controls, CI agreement at HEAD, a recorded owner, and revert rate within ceiling${rollup.outcomeReasons.length ? `: ${rollup.outcomeReasons[0].text}` : ""}.`;
    }
    return `Next: Level ${L + 1}, ${next.plain}. It needs outcome targets your team sets${rubric.level3.owner === "required" ? ", a recorded owner," : ""} and agent PRs that meet them${rollup.outcomeReasons.length ? `: ${rollup.outcomeReasons[0].text}` : ""}.`;
  }
  const conds = L === 0 ? rubric.level1 : rubric.level2;
  const met: string[] = [];
  const unmet: string[] = [];
  const blocked: string[] = [];
  for (const c of conds) {
    const failing = [...input.active].filter((id) => input.states.get(id)?.[c].state !== "met");
    const phrase = condPhrase(input, c, failing.length ? failing : [...input.active]);
    if (phrase === null) continue;
    if (failing.length === 0) {
      met.push(phrase);
      continue;
    }
    const stuck = failing.filter((id) => input.states.get(id)?.[c].state === "blocked");
    const notYet = failing.filter((id) => !stuck.includes(id));
    const name = (ids: string[]) => {
      if (rubric.conditions[c].scope === "repo") return phrase;
      const verbAdjusted =
        ids.length > 1
          ? phrase
              .replace(/^passes\b/, "pass")
              .replace(/^installs\b/, "install")
              .replace(/^builds\b/, "build")
              .replace(/^has\b/, "have")
              .replace(/^needs\b/, "need")
              .replace(/^is\b/, "are")
              .replace(/^catches\b/, "catch")
          : phrase;
      if (/^(?:a|an|the)\s/i.test(phrase)) return `${phrase} for ${list(ids)}`;
      return `${list(ids)} ${verbAdjusted}`;
    };
    if (notYet.length) unmet.push(name(notYet));
    if (stuck.length) blocked.push(name(stuck));
  }
  return `Next: Level ${L + 1}, ${next.plain}. ${met.length ? `Met: ${list(met)}. ` : ""}${unmet.length ? `Not yet: ${list(unmet)}.` : ""}${unmet.length && blocked.length ? " " : ""}${blocked.length ? `Blocked on this machine: ${list(blocked)}.` : ""}`.trim();
}

// Part 1's own line for what the level doesn't cover, so an unassessed app or a stack the audit
// doesn't support yet is never only in the coverage footnote.
function unassessedOf(input: ModelInput): ReportJson["executive"]["unassessed"] {
  const skipped = input.components.filter((c) => !c.assessed && c.changeShare > 0).sort((a, b) => b.changeShare - a.changeShare);
  // A step the audit can't run yet, such as a build that needs a sibling package built first.
  const held = input.audit.evidence.filter((e) => e.kind !== "start" && e.kind !== "doctor" && NOT_SUPPORTED.test(blockedBy(e) ?? ""));
  const unsupported = held.length > 0 || input.components.some((c) => !c.assessed && NOT_SUPPORTED.test(c.notAssessedReason ?? ""));
  if (!skipped.length && !unsupported) return null;
  const share = skipped.reduce((s, c) => s + c.changeShare, 0);
  const shown = formatSkippedReasons(skipped.slice(0, 3), { mode: "because", commaBeforeBecause: true });
  const more = skipped.length > 3 ? `; and ${skipped.length - 3} more` : "";
  const heldIds = [...new Set(held.map((e) => (e.component && e.component !== "*" ? e.component : "the repo")))];
  const heldText = held.length ? `${list(heldIds)} ${heldIds.length > 1 ? "have" : "has"} no proven level, because ${blockedBy(held[0])}` : "";
  // An unsupported component with no recent changes still needs its own words, or the line is empty.
  const quiet = skipped.length || held.length ? [] : input.components.filter((c) => !c.assessed && NOT_SUPPORTED.test(c.notAssessedReason ?? ""));
  const quietText = quiet.map((c) => `${c.id} (no recent changes), because ${becauseOf(c.notAssessedReason!)}`).join("; ");
  const text = [skipped.length ? `${pct(share, 1)}% of recent changes aren't assessed: ${shown.join("; ")}${more}` : "", heldText, quietText].filter(Boolean).join(". ");
  return { share: Math.round(share * 1000) / 1000, text, supportDoc: unsupported ? (input.supportDoc ?? SUPPORTED_DOC) : null };
}

function coverageLine(input: ModelInput): string {
  const { components, audit } = input;
  const assessed = components.filter((c) => c.assessed);
  const skipped = components.filter((c) => !c.assessed);
  const parts = assessed.length === 0
    ? ["No component could be assessed"]
    : [`The level covers ${assessed.length} ${assessed.length === 1 ? "component" : "components"}`];
  if (skipped.length) {
    const orderedSkipped = [...skipped].sort((a, b) => b.changeShare - a.changeShare);
    const items = formatSkippedReasons(orderedSkipped.slice(0, 8), { mode: "paren", pctSuffix: " of changes" });
    if (orderedSkipped.length > 8) items.push(`${orderedSkipped.length - 8} more`);
    parts.push(assessed.length === 0 ? `(${list(items)})` : `and ignores ${list(items)}`);
  }
  let line = parts.join(" ") + ".";
  const threshold = input.rubric.repoLevel.activeShare;
  const share = `${Math.round(threshold * 100)}%`;
  const low = assessed.filter((c) => !input.active.has(c.id) && c.changeShare < threshold);
  const held = assessed.filter((c) => !input.active.has(c.id) && c.changeShare >= threshold);
  // The fallback is only the case where no active component reaches the line; one kept active by
  // the two-audit rule is still set by that rule.
  const activeRows = assessed.filter((c) => input.active.has(c.id));
  const fallback = activeRows.length === 1 && activeRows[0].changeShare < threshold && assessed.every((c) => c.changeShare < threshold) ? activeRows : [];
  if (low.length) line += ` ${list(low.map((c) => c.id))} ${low.length > 1 ? "get" : "gets"} under ${share} of changes, so ${low.length > 1 ? "they don't" : "it doesn't"} set the repo level.`;
  if (held.length) line += ` ${list(held.map((c) => c.id))} crossed ${share} of changes in this audit only; ${held.length > 1 ? "they set" : "it sets"} the repo level once ${held.length > 1 ? "they stay" : "it stays"} there for a second audit.`;
  if (fallback.length) line += ` No assessed component gets ${share} of changes, so the largest, ${fallback[0].id}, sets the repo level.`;
  if (input.partial.partial && assessed.length > 0) line += ` Partial coverage: ${pct(input.partial.unassessedShare, 1)}% of changes aren't assessed.`;
  const sampled = sampledScope(audit);
  if (sampled) line += ` Sampled scope: ${sampled}.`;
  if (audit.repo.shallow) line += " The clone is shallow, so change shares come only from the commits it has.";
  if (audit.profile?.sharesUnread) line += ` Change shares couldn't be read (${audit.profile.sharesUnread}), so every component's share reads 0%.`;
  else if (audit.profile?.totalChanges === 0 && components.length > 0) line += ` No commits touched the repo in the last ${audit.profile.historyDays} days, so component shares are weighted equally.`;
  if (audit.repo.submodulesMissing?.length) line += ` Submodules not checked out on this machine aren't in the audit: ${list(audit.repo.submodulesMissing)}.`;
  if (audit.repo.lfsPointers) line += ` ${audit.repo.lfsPointers} Git LFS ${audit.repo.lfsPointers === 1 ? "file stayed a pointer" : "files stayed pointers"} in the audit tree.`;
  if (audit.tier !== "read-only" && !audit.environment.containerRuntime && audit.evidence.some((e) => e.where === "fresh_copy")) {
    const declared = audit.profile?.environmentJson?.build?.dockerfile;
    const blockedEv = audit.evidence.filter((e) => blockedBy(e) && e.diagnosis?.cause === "missing_tool");
    const missing = [...new Set(blockedEv.map((e) => e.diagnosis!.detail))];
    const inImage = [...new Set(blockedEv.filter((e) => /declared image/.test(e.blocked ?? "")).map((e) => e.diagnosis!.detail.replace(/ is not installed$/, "")))];
    line += ` Level 1 isn't provable on this machine: it has no container runtime, so setup ran in a fresh copy on the host${declared ? ` and the repo's declared environment image (.cursor/${declared}) couldn't be built` : ""}.`;
    if (missing.length) line += ` On this machine ${list(missing)}, an environment limit rather than a repo defect${inImage.length ? `; the declared image installs ${list(inImage)}` : ""}.`;
    if (audit.evidence.some((e) => /uses sudo/.test(e.blocked ?? ""))) line += " Setup commands that use sudo weren't run on this machine.";
  }
  if (ranTestsInContainer(audit)) line += " Tests and planted faults ran in a clean container with the network switched off, so a test that needs the internet fails here.";
  // Findings that don't block are still named, such as host mode being able to read local files.
  const listed = audit.safety.filter((s) => !s.blocking && !s.waived && !s.review).sort((a, b) => Number(a.kind === "secret") - Number(b.kind === "secret"));
  if (listed.length) {
    const banned = (t: string) => input.rubric.part1.bannedTerms.some((b) => t.toLowerCase().includes(b.toLowerCase()));
    const shown = listed.slice(0, 5).map((s) => {
      const where = `${s.file}${s.line ? `:${s.line}` : ""}`;
      const text = s.detail.replace(/`/g, "");
      return s.file === "." || /^ev-\d+$/.test(s.file) || banned(where) ? text : `${text} (${where})`;
    }).filter((t) => !banned(t));
    line += ` Listed for review, not blocking: ${shown.join("; ")}${listed.length > 5 ? `; and ${listed.length - 5} more in part 5` : ""}.`;
  }
  const w = audit.waivers;
  if (w) {
    const waived = audit.instructions.filter((i) => i.waived).length + audit.safety.filter((s) => s.waived).length;
    const refused = w.rejected.length ? `; ${w.rejected.length} ${w.rejected.length === 1 ? "waiver was" : "waivers were"} refused` : "";
    line += ` Waivers: ${waived} ${waived === 1 ? "finding is" : "findings are"} treated as a false positive by ${w.file}, as of the audited commit${refused}${w.ignored ? `; ${w.ignored}` : ""}. Part 5 lists each with its reason.`;
  }
  // With no outcomes, the numbers already say agent PRs weren't measured.
  const f = audit.outcomes?.filter;
  if (f) line += ` Agent PRs are matched by ${describeFilter(f)}.`;
  return line;
}

// What Levels 3 and 4 are measured with: whoever runs the audit sets the targets and the filter, so the
// report states both beside those levels. It names the yardstick only, never a result.
export function outcomeYardstick(targets: Targets | null, filter: string | null, rubric: Rubric): string {
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const who = filter ? `agent PRs are the ones matched by ${filter}` : "agent PRs are the ones the outcomes step's filter matches (`readiness outcomes`)";
  if (rubric.level3.rule === "scored-0.3") {
    const extra = targets ? "; optional Level 4 team targets are also recorded" : "";
    return `Level 3 is scored on held-out Q6 (>= ${rubric.level3.heldOut?.minTasks ?? 10} tasks), Path A API fidelity, breaking-change diffs, blast-radius controls, CI-at-HEAD parity, a ci-attested seal, a recorded owner and 14-day revert rate <= ${pct(rubric.level3.maxRevertRate ?? 0.05)}; Level 4 adds two contiguous ${rubric.level4.windowDays ?? 28}-day ci-attested ledger windows with weekly rechecks, >= ${rubric.level4.volumeMultiplier}x agent PR volume and Newcombe-Wilson control-group parity${extra}; ${who}`;
  }
  const bar = targets
    ? `the team's targets: a merge rate of at least ${pct(targets.mergeRate)}, a first-time CI pass rate of at least ${pct(targets.firstPass)} and change requests on at most ${pct(targets.maxChangesRequested)} of agent PRs, over at least ${Math.max(rubric.level3.absoluteMinAgentPRs, targets.minAgentPrs)} agent PRs`
    : "the team's targets, which aren't recorded in this roadmap (`readiness roadmap targets` records them)";
  return `Levels 3 and 4 are measured against ${bar}; ${who}`;
}

function describeFilter(f: OutcomesSnapshot["filter"]): string {
  const parts: string[] = [];
  if (f.branchPrefixes.length) parts.push(`head branch starting with ${f.branchPrefixes.join(" or ")}`);
  if (f.labels.length) parts.push(`label ${f.labels.join(" or ")}`);
  if (f.authors.length) parts.push(`author ${f.authors.join(" or ")}`);
  if (f.coAuthorTrailers.length) parts.push(`co-author ${f.coAuthorTrailers.join(" or ")}`);
  return parts.join(", or ") || "no filter";
}

function checkResult(input: ModelInput, checkId: string): { result: string; ok: boolean | null } {
  const { audit, rubric } = input;
  const assessed = input.components.filter((c) => c.assessed);
  const byComp = (conds: CondId[]) => {
    if (assessed.length === 0) return { result: "not assessed", ok: null };
    const passed: string[] = [];
    const exemptByKind = new Map<string, string[]>();
    const failed: string[] = [];
    const unproven: string[] = [];
    const blocked: string[] = [];
    const unmeasured: string[] = [];
    const isExemptDetail = (d: { state: string; reason: string }) => d.state === "met" && (/^exempt:/i.test(d.reason) || /\(exempt from /i.test(d.reason));
    for (const c of assessed) {
      const s = input.states.get(c.id)!;
      if (conds.some((k) => s[k].state === "not_met")) failed.push(c.id);
      else if (conds.some((k) => s[k].state === "blocked")) blocked.push(c.id);
      else if (conds.some((k) => s[k].state === "unknown")) unproven.push(c.id);
      else if (conds.some((k) => s[k].state === "not_measured")) unmeasured.push(c.id);
      else if (conds.every((k) => isExemptDetail(s[k]))) {
        const arch = audit.profile?.components.find((x) => x.id === c.id)?.archetype;
        const label = arch === "library" || arch === "cli" ? `exempt (${arch})` : "exempt";
        exemptByKind.set(label, [...(exemptByKind.get(label) ?? []), c.id]);
      } else passed.push(c.id);
    }
    const parts: string[] = [];
    if (failed.length) parts.push(`failed: ${list(failed)}`);
    if (passed.length) parts.push(`passed: ${list(passed)}`);
    for (const [label, ids] of exemptByKind) parts.push(`${label}: ${list(ids)}`);
    if (blocked.length) parts.push(`blocked on this machine: ${list(blocked)}`);
    if (unproven.length) parts.push(`not proven: ${list(unproven)}`);
    if (unmeasured.length) parts.push(`not yet measured: ${list(unmeasured)}`);
    return { result: parts.join("; "), ok: failed.length ? false : unproven.length || blocked.length || unmeasured.length ? null : true };
  };
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (checkId === "scope.profile") return { result: `${plural(input.components.length, "component")} found, ${assessed.length} assessed`, ok: null };
  if (checkId === "scope.agent_assets") {
    const authors = new Set(audit.assets.flatMap((a) => a.authors.map((x) => x.name)));
    return { result: `${plural(audit.assets.length, "asset")}, ${plural(authors.size, "author")}`, ok: null };
  }
  if (checkId === "bootstrap.cold_replay") {
    const r = byComp(rubric.level1);
    const repoState = [...input.states.values()][0];
    const extra: string[] = [];
    if (repoState?.toolchain.state === "not_met") extra.push(`toolchain: ${repoState.toolchain.reason}`);
    const unlocked = new Map<string, string[]>();
    for (const [id, s] of input.states) if (s.lockfile.state === "not_met") unlocked.set(s.lockfile.reason, [...(unlocked.get(s.lockfile.reason) ?? []), id]);
    for (const [reason, ids] of unlocked) extra.push(ids.length === input.states.size ? `lockfile: ${reason}` : `lockfile: ${list(ids)}: ${reason}`);
    const online = rubric.level2.includes("clean.offline") ? assessed.filter((c) => input.states.get(c.id)!["clean.offline"].state === "not_met").map((c) => c.id) : [];
    if (online.length) extra.push(`tests need the network: ${list(online)}`);
    return { result: [r.result, ...extra].filter(Boolean).join("; "), ok: extra.length ? false : r.ok };
  }
  if (checkId === "verify.canonical_interface") return byComp(["commands"]);
  if (checkId === "verify.behavioral_oracle") {
    if (assessed.length === 0) return { result: "not assessed", ok: null };
    const parts = assessed.map((c) => {
      const ev = [...audit.evidence].reverse().find((e) => e.condition === "faults" && e.component === c.id);
      if (!ev) return `${c.id}: not run`;
      const base = ev.summary.replace(/ \(.*$/, "").replace(/; missed.*$/, "");
      const reach = faultReachOf(ev);
      const planted = reach ? (reach.planted ?? reach.reached) : 0;
      const verifiedNote = reach && reach.planted !== undefined && reach.planted !== reach.reached ? `, ${reach.reached} verified reached` : "";
      const reachNote = reach && !/\bsource files?\b/i.test(base) ? ` (faults planted in ${planted} of ${reach.total} source ${reach.total === 1 ? "file" : "files"}${verifiedNote})` : "";
      return `${c.id}: ${base}${reachNote}`;
    });
    const r = byComp(["faults"]);
    return { result: parts.join("; "), ok: r.ok };
  }
  if (checkId === "context.instructions_verified") {
    const k = checkCounts(audit, input.rubric, checkId);
    const skipped = k.skipped ?? 0;
    const total = k.passed + k.failed + k.notRun + skipped;
    const gating = audit.instructions.filter((i) => gatingInstruction(input.rubric, i));
    const listed = audit.instructions.filter((i) => i.result === "fail").length - gating.filter((i) => i.result === "fail").length;
    const wrong = k.failed - listed;
    const blockedReplay = audit.instructions.filter((i) => i.result === "not_run" && i.category === "replay").length;
    const otherNotRun = Math.max(0, k.notRun - blockedReplay);
    const notRunText =
      blockedReplay > 0 && otherNotRun > 0
        ? `, ${blockedReplay} blocked from replay, ${otherNotRun} not run (risky, long-running, or needs access)`
        : k.notRun
          ? `, ${k.notRun} not run`
          : "";
    return { result: `${k.passed} of ${total} instruction items check out${wrong ? `, ${wrong} wrong` : ""}${listed ? `, ${listed} wrong outside the agent files, listed` : ""}${notRunText}${skipped ? `, ${skipped} skipped` : ""}`, ok: wrong ? false : gating.some((i) => i.result === "not_run" && i.category === "replay") ? null : true };
  }
  if (checkId === "safety.execution_boundary") {
    const blocking = audit.safety.filter((s) => s.blocking);
    const held = heldForReview(audit);
    const listed = audit.safety.filter((s) => !s.blocking && !held.includes(s));
    const short = blocking.length || held.length ? null : secretScanShort(audit);
    const outcome = blocking.length ? `failed: ${list(blocking.map((b) => b.detail))}` : held.length ? "not met" : short ? `${UNDETERMINED}${short}` : "passed";
    const unread = notCheckedFor("manifestScripts", (audit.profile?.components ?? []).filter((c) => c.assessed).map((c) => c.language));
    const scope = unread.length ? `; install hooks and deploy scripts in manifests are not checked for ${list(unread)}` : "";
    return { result: `${outcome}${held.length ? `; ${held.length} ${held.length === 1 ? "value needs" : "values need"} review: fix or waive` : ""}${listed.length ? `; ${listed.length} ${listed.length === 1 ? "item" : "items"} listed for review` : ""}${scope}`, ok: blocking.length || held.length ? false : short ? null : true };
  }
  if (checkId === "service.emulated_deps" || checkId === "service.offline_stubs" || checkId === "service.boot_smoke" || checkId === "service.migrations_and_contracts" || checkId === "api.external_fidelity" || checkId === "api.breaking_diff") {
    return byComp([checkId]);
  }
  if (checkId === "verify.held_out_changes") return byComp(["held_out"]);
  if (checkId === "safety.blast_radius") {
    const s = [...input.states.values()][0]?.["safety.blast_radius"] ?? repoStates(audit, input.rubric)["safety.blast_radius"];
    if (!s) return { result: "not yet measured", ok: null };
    return { result: s.reason, ok: s.state === "met" ? true : s.state === "not_met" ? false : null };
  }
  if (checkId === "verify.ci_parity") {
    const s = [...input.states.values()][0]?.ci_at_head ?? repoStates(audit, input.rubric).ci_at_head;
    if (!s) return { result: "not yet measured", ok: null };
    return { result: s.reason, ok: s.state === "met" ? true : s.state === "not_met" ? false : null };
  }
  return { result: "", ok: null };
}

// The ids narration may choose from, each with what the template would make of it. The headline,
// ask and gaps are written from the model's own reasons; a slot only picks among them.
export interface NarrationChoices {
  lead: string[];
  cause: { component: string; condition: CondId; evidence: string; summary: string }[];
  works: { component: string; evidence: string; says: string }[];
  ask: { id: string; says: string }[];
}

const SLOTS = ["lead", "cause", "works", "ask"];
const WORKS_VERB: Partial<Record<CommandKind, string>> = { install: "installs", build: "builds", lint: "lints", typecheck: "type-checks", test: "passes its tests" };
const WORKS_WHERE: Partial<Record<Evidence["where"], string>> = { container: "in a clean container", disposable_vm: "on a disposable VM", fresh_copy: "in a fresh copy on this machine" };
const WORKS_CONDITIONS: CondId[] = ["clean.install", "clean.build", "clean.test", "commands", "faults"];

function worksVerb(e: Evidence): string | null {
  if (e.condition === "faults") return "catches the planted faults";
  return e.kind ? (WORKS_VERB[e.kind] ?? null) : null;
}

// The Level 1 condition the Level 0 headline names a cause for, or null when it names none: the
// components differ, one has no tests, or one was only blocked.
function level0Cause(input: ModelInput): CondId | null {
  const own = input.rollup.setBy.map((id) => level0Hold(input, id));
  if (own.some((o) => o.cond === null) || new Set(own.map((o) => o.says)).size > 1) return null;
  const conds = new Set(own.map((o) => o.cond));
  if (conds.has("clean.install")) return "clean.install";
  if (conds.has("clean.test:missing")) return null;
  return conds.has("clean.build") ? "clean.build" : "clean.test";
}

function repoSettleBy(input: ModelInput): SettleBy | null {
  const none = notAssessed(input);
  const caps = capReasons(input);
  const L = input.rollup.level;
  return settleBy(input, levelStatus(none ? null : L, !none && unprovenLevel1(L, input.rollup.couldBe, caps), undetermined(input)), caps);
}

function itemAsk(item: RoadmapItem, first: boolean): string {
  const lower = item.decision ? item.decision.charAt(0).toLowerCase() + item.decision.slice(1) : "";
  return item.decision ? `Decision needed: ${lower.replace(/\.$/, "")}.` : `Decision needed: who takes on "${gapText(item)}", ${first ? "the first step" : `step ${item.order}`} in part 3.`;
}

function settleAsk(input: ModelInput, s: SettleBy): string {
  const text = s.text.replace(/`/g, "").replace(/\.$/, "");
  return `Decision needed: who settles Level ${input.rollup.level + 1} for ${list(leadFirst(input, capComps(input)))}: ${text.charAt(0).toLowerCase()}${text.slice(1)}.`;
}

export function narrationChoices(raw: ModelInput): NarrationChoices {
  const input: ModelInput = { ...raw, audit: { ...raw.audit, evidence: currentEvidence(raw.audit) } };
  const none = notAssessed(input);
  const setBy = none ? [] : input.rollup.setBy;
  const evidence = input.audit.evidence;
  const cause: NarrationChoices["cause"] = [];
  const row = (e: Evidence, component: string, condition: CondId) => cause.push({ component, condition, evidence: e.id, summary: e.summary });
  if (!none && !unproven(input) && !undetermined(input)) {
    if (input.rollup.level === 0) {
      const cond = level0Cause(input);
      if (cond) for (const e of evidence) if (e.condition === cond && e.diagnosis && setBy.includes(e.component ?? "") && verdictOf(e, input.rubric) === "repo_fault") row(e, e.component!, cond);
    } else if (input.rollup.level === 1) {
      for (const id of setBy) {
        for (const c of input.rubric.level2) {
          const s = input.states.get(id)?.[c];
          if (s?.state !== "not_met") continue;
          for (const e of evidence) if (s.evidence.includes(e.id) && verdictOf(e, input.rubric) === "repo_fault") row(e, id, c);
        }
      }
    }
  }
  const assessed = new Set(input.components.filter((c) => c.assessed).map((c) => c.id));
  const works = none
    ? []
    : evidence
        .filter((e) => e.result === "pass" && verdictOf(e, input.rubric) === "pass" && !e.canary && e.network !== "on" && WORKS_WHERE[e.where] && e.condition && WORKS_CONDITIONS.includes(e.condition) && (e.component === "*" || assessed.has(e.component ?? "")) && worksVerb(e))
        .map((e) => ({ component: e.component!, evidence: e.id, says: `${e.component === "*" ? "the repo" : e.component} ${worksVerb(e)} ${WORKS_WHERE[e.where]}` }));
  const items = [...input.top, ...(input.startNow ? [input.startNow] : [])];
  const ask = items.map((i, n) => ({ id: i.id, says: itemAsk(i, n === 0) }));
  const s = noneAssessed(input) ? null : repoSettleBy(input);
  if (s && capComps(input).length) ask.push({ id: "settle", says: settleAsk(input, s) });
  return { lead: setBy, cause, works, ask };
}

// What is wrong with a narration, against the choices the model offers; empty when every slot is one.
export function slotErrors(n: Narration | null | undefined, ch: NarrationChoices): string[] {
  if (!n) return [];
  const errors: string[] = [];
  const shown = (xs: string[]) => xs.join(", ") || "none";
  for (const k of Object.keys(n).filter((k) => !SLOTS.includes(k))) errors.push(`the narration sets "${k}", which isn't a slot. Narration picks ids (lead, cause, works, ask) and the report writes the words; say anything else in your reply`);
  if (n.lead !== undefined && !ch.lead.includes(n.lead)) errors.push(`lead ${n.lead} isn't a component that sets the level (choices: ${shown(ch.lead)})`);
  if (n.cause) {
    const fits = ch.cause.filter((c) => !n.lead || c.component === n.lead);
    if (!fits.some((c) => c.condition === n.cause!.condition && c.evidence === n.cause!.evidence)) errors.push(`cause ${n.cause.condition}=${n.cause.evidence} isn't a cause the headline can give${n.lead ? ` for ${n.lead}` : ""} (choices: ${shown(fits.map((c) => `${c.condition}=${c.evidence}`))})`);
  }
  if (n.works !== undefined && !Array.isArray(n.works)) errors.push("works is a list of evidence ids");
  for (const w of Array.isArray(n.works) ? n.works : []) if (!ch.works.some((x) => x.evidence === w)) errors.push(`works ${w} isn't a step that passed where it proves something (choices: ${shown(ch.works.map((x) => x.evidence))})`);
  if (n.ask !== undefined && !ch.ask.some((a) => a.id === n.ask)) errors.push(`ask ${n.ask} isn't an item part 1 can ask about (choices: ${shown(ch.ask.map((a) => a.id))})`);
  return errors;
}

// The slots that are valid choices; a slot that isn't is left to the template's default.
function validSlots(n: Narration | null | undefined, ch: NarrationChoices): Narration | null {
  if (!n) return null;
  const out: Narration = {};
  if (n.lead !== undefined && ch.lead.includes(n.lead)) out.lead = n.lead;
  if (n.cause && ch.cause.some((c) => c.condition === n.cause!.condition && c.evidence === n.cause!.evidence && (!out.lead || c.component === out.lead))) out.cause = n.cause;
  const works = Array.isArray(n.works) ? n.works.filter((w) => ch.works.some((x) => x.evidence === w)) : [];
  if (works.length) out.works = works;
  if (n.ask !== undefined && ch.ask.some((a) => a.id === n.ask)) out.ask = n.ask;
  return out;
}

// What already works, from the passing rows the narration chose, one clause per component and place.
function worksText(input: ModelInput): string {
  const groups = new Map<string, { who: string; where: string; verbs: string[] }>();
  for (const id of input.slots?.works ?? []) {
    const e = input.audit.evidence.find((x) => x.id === id);
    const verb = e ? worksVerb(e) : null;
    if (!e || !verb) continue;
    const who = e.component === "*" ? "the repo" : e.component!;
    const g = groups.get(`${who}|${e.where}`) ?? { who, where: WORKS_WHERE[e.where]!, verbs: [] };
    if (!g.verbs.includes(verb)) g.verbs.push(verb);
    groups.set(`${who}|${e.where}`, g);
  }
  return groups.size ? ` ${WORKS_LEAD} ${[...groups.values()].map((g) => `${g.who} ${list(g.verbs)} ${g.where}`).join("; ")}.` : "";
}

export const WORKS_LEAD = "Already passing:";

// Components found but left out of the level, so the headline never speaks for the whole repo: the
// first clause that keeps it within its word limit, or none.
function withUnassessed(input: ModelInput, base: string): string {
  if (notAssessed(input)) return base;
  const left = input.components.filter((c) => !c.assessed && c.changeShare > 0).sort((a, b) => b.changeShare - a.changeShare);
  if (!left.length) return base;
  const skipped = left.map((c) => c.id);
  const one = skipped.length === 1;
  const where = left.every((c) => c.notAssessedReason?.startsWith("outside the ")) ? "outside this sampled audit" : "not assessed";
  const clauses = [...(skipped.length <= 3 ? [`${list(skipped)} ${one ? "is" : "are"} ${where}.`] : []), `${skipped.length} found ${one ? "component is" : "components are"} ${where}.`];
  const limit = input.rubric.part1.maxHeadlineWords;
  const fits = clauses.map((c) => `${base} ${c}`).find((h) => wordCount(h) <= limit);
  return fits ?? base;
}


// Every fact is read from the current evidence rows; the evidence log alone keeps the rows a later
// result superseded, folded under it.
export function buildReport(raw: ModelInput): ReportJson {
  const current: ModelInput = { ...raw, audit: { ...raw.audit, evidence: currentEvidence(raw.audit) } };
  const input: ModelInput = { ...current, slots: validSlots(raw.audit.narration, narrationChoices(current)) };
  const { audit, rubric, roadmap, top, startNow } = input;
  const L = input.rollup.level;
  const ready = [...input.active].filter((id) => (compLevel(input, id)?.level ?? 0) >= 2 && !input.rollup.setBy.includes(id));
  const setByShare = input.components.filter((c) => input.rollup.setBy.includes(c.id)).reduce((s, c) => s + c.changeShare, 0);
  const none = notAssessed(input);
  const outcome = outcomeOf(input);
  const caps = capReasons(input);
  const noBlocker = !none && !unproven(input) && !anyFailed(input) && top.every((t) => t.kind !== "fix" || (itemLevel(rubric, t) ?? 0) >= 3);
  const failedCap = L < 2 ? caps.find((c) => c.state === "not_met") : undefined;
  const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);
  const gaps = top.map((t, i) => ({ rank: i + 1, text: gapText(t).trim().replace(/\.+$/, ""), blocks: t.status === "start_now" ? `Can start now; ${lower(blocksText(rubric, t))}` : blocksText(rubric, t), itemId: t.id }));
  const first = top[0];
  const skippedIds = input.components.filter((c) => !c.assessed).map((c) => c.id);
  const defaultAsk = noneAssessed(input)
    ? skippedIds.length === 1 && input.components.length === 1
      ? `Decision needed: whether to track ${skippedIds[0]} with static checks only until its toolchain is supported, or defer runtime scoring for this repo.`
      : `Decision needed: which component this audit should cover${skippedIds.length ? `, since it can't assess ${list(skippedIds)}` : ", since it found none it supports"}.`
    : none
    ? audit.tier === "read-only"
      ? "Decision needed: whether to allow a local-exec audit, which runs the repo's commands in a container."
      : "Decision needed: where to rerun this audit so its checks can run, for example a CI job with Docker."
    : undetermined(input)
    ? `Decision needed: who settles Level 1 for ${list(capComps(input))}: ${lower(settleByOf(input, capReasons(input))!.text.replace(/`/g, "").replace(/\.$/, ""))}.`
    : unproven(input) && notMachineCause(input)
    ? `Decision needed: how the audit can check Level ${L + 1} in ${list(capComps(input))}, since ${lower(notMachineCause(input)!)}.`
    : unproven(input)
    ? (() => {
        const caps = capReasons(input);
        const blockedCaps = caps.filter((c) => c.state === "blocked");
        const unknownCaps = caps.filter((c) => c.state === "unknown");
        const allBlockedAreBudget = blockedCaps.length > 0 && blockedCaps.every((c) => /time budget|budget/i.test(c.reason));
        const budgetOnly = allBlockedAreBudget && caps.every((c) => c.state === "blocked");
        const nextBudget = recommendedBudgetComponentMinutes(audit.environment.budgetComponentMinutes);
        const unknownNote = unknownCaps.length
          ? ` Also settle ${list(unknownCaps.map((c) => `${lower(c.label)} (${lower(c.reason).replace(/\.$/, "")})`))} before Level ${L + 1} can pass.`
          : "";
        const base = budgetOnly
          ? `Decision needed: whether to rerun this audit with a larger time budget (for example --budget-component ${nextBudget}) so Level ${L + 1} can finish.`
          : allBlockedAreBudget
            ? `Decision needed: whether to rerun this audit with a larger time budget (for example --budget-component ${nextBudget}) so Level ${L + 1} can finish.${unknownNote}`
            : `Decision needed: where to rerun this audit so it can prove Level ${L + 1}, for example a CI job.`;
        return `${base}${top.some((t) => t.status === "start_now") ? ` Meanwhile, ${lower(gapText(top.find((t) => t.status === "start_now")!))} can start now.` : ""}`;
      })()
    : first?.decision
      ? `Decision needed: ${lower(first.decision)}.`
        : noBlocker
        ? "Decision needed: which work goes to agents first."
        : first
          ? `Decision needed: who takes on "${gapText(first)}", the first step in part 3.`
          : `Decision needed: who fixes what holds ${failedCap && failedCap.component !== "*" ? failedCap.component : "the repo"} at Level ${L}: ${lower(failedCap?.label ?? "the conditions in part 5")}.`;
  const chosenAsk = input.slots?.ask;
  const askItem = chosenAsk && chosenAsk !== "settle" ? [...top, ...(startNow ? [startNow] : [])].find((i) => i.id === chosenAsk) : undefined;
  const settle = chosenAsk === "settle" ? repoSettleBy(input) : null;
  let ask = (askItem ? itemAsk(askItem, askItem === top[0]) : settle ? settleAsk(input, settle) : defaultAsk).trim();
  if (!/[.!?]$/.test(ask)) ask += ".";
  if (!roadmap.owner && !/\bowner\b/i.test(ask)) ask += " Also name an owner for agent readiness.";
  const validEvidence = new Set(audit.evidence.map((e) => e.id));
  const actions: ReportAction[] = top.map((t, i) => action(t, i + 1, rubric, roadmap, t.status === "start_now", audit.outcomes, validEvidence));
  if (startNow) actions.push(action(startNow, actions.length + 1, rubric, roadmap, true, audit.outcomes, validEvidence));
  // From 2026-11-alpha, impact is placed against the largest action's, so the top recommendation
  // sits in the top half and is never filed under "Later" just because every share is small.
  const relative = rubric.matrixImpact === "relative";
  const clamp = (v: number) => Math.max(0, Math.min(1, v));
  const soloImpactOf = (a: ReportAction) => (roadmap.items.find((i) => i.id === a.itemId)?.unlocks.includes(" together with ") ? 0 : a.impact);
  const maxImpact = Math.max(0, ...actions.map(soloImpactOf));
  const points = actions.map((a, i) => {
    const x = Math.round(Math.min(0.95, rubric.effortX[a.effort] + i * (relative ? 0.02 : 0.04)) * 1000) / 1000;
    // With no action moving a level on its own, the actions only unblock together, so they share
    // the top half instead of all reading as no impact.
    const together = roadmap.items.find((i) => i.id === a.itemId)?.unlocks.includes(" together with ") ?? false;
    const solo = together ? 0 : a.impact;
    const raw = relative ? Math.max(maxImpact > 0 ? solo / maxImpact : 0, together ? 0.75 : 0) : a.impact;
    const y = Math.round(clamp(raw) * 1000) / 1000;
    return { label: `${a.rank}. ${a.title}`, x, y, impact: clamp(a.impact), quadrant: quadrantOf(rubric, x, y), itemId: a.itemId };
  });
  const o = audit.outcomes;
  const w = o ? windowLabel(o) : "";
  const series = o
    ? [
        { label: "Agent PRs", s: o.agent, w },
        { label: "Other PRs", s: o.control, w },
        ...(input.previousOutcomes ? [{ label: `Agent PRs, ${input.previousOutcomes.window}`, s: input.previousOutcomes.agent, w: input.previousOutcomes.window }] : []),
      ].map((x) => ({
        label: x.label,
        opened: x.s.opened,
        merged: rate(x.s.merged, x.s.opened, rubric, x.w),
        firstTimeCi: rate(x.s.firstTimeCiPass, x.s.firstTimeCiKnown, rubric, x.w),
        changesRequested: rate(x.s.changesRequested, x.s.opened, rubric, x.w),
        medianDaysToMerge: x.s.medianDaysToMerge,
        ...(rubric.outcomes.revertDays !== undefined ? { reverted: x.s.revertKnown === undefined ? null : rate(x.s.reverted ?? 0, x.s.revertKnown, rubric, x.w) } : {}),
      }))
    : [];
  const components = componentsOf(input);
  const repoUnproven = !none && unprovenLevel1(L, input.rollup.couldBe, caps);
  const repoStatus = levelStatus(none ? null : L, repoUnproven, undetermined(input));
  const prevAudits = input.history.filter((h) => h.kind === "audit");
  const { baseline: baselineAudit, distinct: hasDistinctBaseline } = baselineAndLastAudits(input.history);
  const allLines = [...input.history, input.currentLine];
  const progress =
    prevAudits.length > 0
      ? {
          history: allLines.map((h) => ({ date: h.date, kind: h.kind, result: h.result, note: h.note ?? null, levels: Object.fromEntries([...Object.entries(h.levels ?? {}).map(([k, v]) => [k, h.noLevel || typeof v !== "number" ? null : v]), ...(h.undeterminedComponents ?? []).map((k) => [k, null])]), repoLevel: h.noLevel || typeof h.repoLevel !== "number" ? null : h.repoLevel, rubric: h.rubric })),
          closed: roadmap.items
            .filter((i) => i.status === "done" && i.closedAt && i.kind === "fix")
            .map((i) => ({
              title: `${i.order}. ${i.title}`,
              closed: i.closedAt as string,
              expected: `${i.expected.outcome} Watch: ${metricLabel(i.expected.watch.metric, i.expected.watch.scope)}, ${i.expected.watch.baseline}.`,
              observed: i.observed ? `${i.observed.value}${i.observed.sharedWith.length ? ` (closed with ${list(i.observed.sharedWith.map((s) => `step ${roadmap.items.find((x) => x.id === s)?.order ?? s}`))})` : ""}` : "not measurable yet: needs a full outcome window after the fix",
            })),
          weakening: input.weakening,
          rubricChanges: allLines.slice(1).filter((h, i) => h.rubric !== allLines[i].rubric).map((h, i) => ({ date: h.date, from: allLines[i].rubric, to: h.rubric })),
          ...(hasDistinctBaseline && baselineAudit ? { baseline: { audit: baselineAudit.id, date: baselineAudit.date, repoLevel: baselineAudit.noLevel || typeof baselineAudit.repoLevel !== "number" ? null : baselineAudit.repoLevel } } : {}),
        }
      : null;
  const flaky = flakyReportOf(raw.audit);
  const bootstrappedGap = cloudEnvBootstrapGapOf(audit);
  const engineeringGaps = !none && L >= 2 ? postLevel2GapsOf(input) : bootstrappedGap ? [bootstrappedGap] : [];
  const safetyGuidance = safetyGuidanceOf(audit);
  const signals = signalsWithFlaky(audit.signals ?? [], raw.audit, flaky);
  const scopePaths = audit.profile?.scope?.scopePaths?.length
    ? audit.profile.scope.scopePaths
    : audit.profile?.scope?.scopePath
      ? [audit.profile.scope.scopePath]
      : undefined;
  const scopePath = audit.profile?.scope?.scopePath ?? scopePaths?.[0];
  const topic = audit.profile?.scope?.topic;
  const report: ReportJson = {
    schema: "agent-readiness/report@1",
    repo: audit.repo.name,
    ...(PREVIEW ? { preview: PREVIEW } : {}),
    audit: {
      id: audit.id,
      date: audit.createdAt.slice(0, 10),
      commit: audit.repo.commit.slice(0, 7),
      dirtyTree: audit.repo.dirtyTree,
      rubric: audit.rubric,
      tier: audit.tier,
      scriptsDigest: audit.skill.scriptsDigest,
      seedPinned: audit.seed.pinned,
      ...(audit.clockPinned ? { clockPinned: true } : {}),
      sealStatus: input.sealStatus,
      staleCopy: input.staleCopy,
      previous: prevAudits.length ? prevAudits[prevAudits.length - 1].id : null,
      storedAt: input.storedAt,
      integrity: integrityOf(input.sealStatus),
      ...(scopePath ? { scopePath } : {}),
      ...(scopePaths?.length ? { scopePaths } : {}),
      ...(topic ? { topic } : {}),
    },
    scale: rubric.scale,
    assumptions: assumptionsOf(input),
    scenarios: (audit.scenarios ?? []).map((s) => ({ id: s.id, label: rubric.scenarios.find((x) => x.id === s.id)!.label, components: s.components })),
    maturity: {
      level: none || undetermined(input) ? null : L,
      rule: `The repo level is ${rubric.repoLevel.rule}.`,
      couldBe: input.rollup.couldBe,
      couldBeReason: input.rollup.couldBe !== null ? "a check that would decide it couldn't run here" : null,
      setBy: input.rollup.setBy,
      partialCoverage: input.partial.partial,
      assessedComponents: input.components.filter((c) => c.assessed).length,
      outcome,
      confidence: confidenceOf(input, outcome),
      capReasons: caps,
      unproven: repoUnproven,
      status: repoStatus,
      provenIn: provenIn(input, input.rollup.setBy, repoStatus, L),
      settleBy: settleBy(input, repoStatus, caps),
      next:
        L < 4
          ? (() => {
              const target = (L + 1) as Level;
              const conds: CondId[] = target === 1 ? rubric.level1 : target === 2 ? rubric.level2 : target === 3 ? (rubric.level3Conditions ?? []) : (rubric.level4Conditions ?? []);
              const scope = capComps(input);
              const met: string[] = [];
              const unmet: string[] = [];
              if (!none && scope.length > 0) {
                for (const c of conds) {
                  const label = condLabel(rubric, c);
                  if (scope.every((id) => input.states.get(id)?.[c]?.state === "met")) met.push(label);
                  else unmet.push(label);
                }
                for (const cap of caps) {
                  if (!unmet.includes(cap.label) && !met.includes(cap.label)) unmet.push(cap.label);
                }
              }
              return { level: target, name: rubric.scale[target].name, met, unmet };
            })()
          : null,
    },
    components,
    executive: {
      heading: noneAssessed(input)
        ? (() => {
            const needs = platformNeedsOf(input);
            return needs
              ? `Not assessed: needs ${needs.length === 1 ? needs[0] : list(needs).replace(/ and /, " or ")} to build (blocked on this machine)`
              : "Not assessed: none of the components found can be assessed yet";
          })()
        : none
          ? `Not assessed: ${audit.tier === "read-only" ? "the read-only tier runs no repo code" : "no check could run on this machine"}`
          : `${undetermined(input) ? undeterminedHeading(caps) : repoUnproven ? unprovenHeading(blockedHeld(components)) : `Level ${L} of 4, ${rubric.scale[L].plain}${outcome === "blocked" ? (failedCap ? `; Level ${L + 1} isn't met, and some of its checks were blocked on this machine` : `; Level ${L + 1} is blocked on this machine`) : ""}`}${mostlyUnassessed(input) ? `; it covers only ${pct(1 - input.partial.unassessedShare, 1)}% of recent changes, and the rest isn't assessed` : ""}`,
      headline: headlineFor(input, ready, setByShare),
      numbers: stats3(input),
      nextLine: nextLine(input),
      gaps,
      ask,
      coverage: coverageLine(input),
      noBlocker,
      unassessed: unassessedOf(input),
    },
    actions,
    matrix: { quadrants: rubric.matrixQuadrants, points },
    roadmap: {
      owner: roadmap.owner,
      doneCount: roadmap.items.filter((i) => i.status === "done").length,
      total: roadmap.items.length,
      items: roadmap.items.map((i) => {
        // Several steps can be next at once; only the first says so, the others say which one they run alongside.
        const firstNext = roadmap.items.find((x) => x.status === "next");
        const text = i.status === "next" && firstNext && firstNext.id !== i.id ? `next, alongside step ${firstNext.order}` : statusText(i, roadmap);
        return { id: i.id, order: i.order, title: i.title, status: i.status, statusText: text, unlocks: i.unlocks, decision: i.decision, level: itemLevel(rubric, i), ...(i.risk ? { risk: i.risk } : {}) };
      }),
    },
    progress,
    details: {
      steps: actions.map((a) => {
        const item = roadmap.items.find((i) => i.id === a.itemId)!;
        const waivable = item.fixes.map((f) => WAIVABLE_CHECK[f.condition]).find(Boolean);
        return { itemId: a.itemId, title: a.title, steps: waivable ? [...item.steps, waiverStep(waivable)] : item.steps };
      }),
      checks: rubric.checks.map((c) => {
        const r = checkResult(input, c.id);
        if (c.id === "verify.canonical_interface") {
          const ids = new Set([...input.states.values()].flatMap((s) => s.commands.evidence));
          const evs = audit.evidence.filter((e) => ids.has(e.id));
          const counts = countVerdicts(evs, rubric);
          return { id: c.id, name: c.title, why: c.why, sources: c.sources, result: r.result, ok: r.ok, counts, evidence: evs.map((e) => e.id) };
        }
        const directEvs = audit.evidence.filter((e) => e.checkId === c.id).map((e) => e.id);
        const stateEvs =
          directEvs.length > 0
            ? directEvs
            : [...new Set([...input.states.values()].flatMap((s) => (c.id in s ? (s[c.id as CondId]?.evidence ?? []) : [])))].filter((id) => audit.evidence.some((e) => e.id === id));
        return { id: c.id, name: c.title, why: c.why, sources: c.sources, result: r.result, ok: r.ok, counts: checkCounts(audit, rubric, c.id), evidence: stateEvs };
      }),
      notAssessed: rubric.notAssessed,
      levelRules: {
        level1: `Level 1 needs: ${list(rubric.level1.map((c) => condLabel(rubric, c)))}`,
        level2: `Level 2 needs: ${list(rubric.level2.map((c) => condLabel(rubric, c)))}`,
        scenarios: rubric.scenarios.filter((s) => (audit.scenarios ?? []).some((x) => x.id === s.id)).map((s) => ({ id: s.id, label: s.label, bar: `Level 2 needs: ${list(s.level2.map((c) => condLabel(rubric, c)))}` })),
        levels3and4: outcomeYardstick(input.audit.sealedTeamTargets?.targets ?? input.roadmap.targets, o ? describeFilter(o.filter) : null, rubric),
      },
      outcomes: o
        ? {
            window: w,
            filter: describeFilter(o.filter),
            source: o.source === "gh" ? "GitHub through gh" : o.source === "origin" ? "Origin through origin CLI" : "a recorded PR file",
            series,
            byComponent: input.components
              .filter((c) => c.assessed)
              .map((c) => {
                const s = o.byComponent[c.id];
                return { component: c.id, prs: s?.opened ?? 0, firstTimeCi: rate(s?.firstTimeCiPass ?? 0, s?.firstTimeCiKnown ?? 0, rubric, w), changesRequested: rate(s?.changesRequested ?? 0, s?.opened ?? 0, rubric, w) };
              }),
            multiComponentNote: o.multiComponentPrs ? `${o.multiComponentPrs} agent ${o.multiComponentPrs === 1 ? "PR" : "PRs"} touched more than one component, so the component rows can add up to more than the total.` : "No agent PR touched more than one component.",
            matchedPrs: o.matchedAgentPrs,
            caveat: input.previousOutcomes ? "A trend, not attribution. Model updates or a different mix of tasks could account for part of the change." : "A baseline, not proof that readiness explains these numbers. Model updates and the mix of tasks move them too.",
            ...(o.reverts ? { reverts: { days: o.reverts.days, note: revertNote(o.reverts, rubric), agent: o.reverts.agent } } : {}),
          }
        : null,
      assets: audit.assets.map((a: Asset) => ({ kind: a.kind, path: a.path, authors: a.authors.map((x) => x.name), lastChanged: a.lastChanged, status: a.status, ok: a.ok })),
      missingAssets: missingList(audit.assets),
      signals,
      ...(engineeringGaps.length ? { engineeringGaps } : {}),
      ...(safetyGuidance.length ? { safetyGuidance } : {}),
      ...(flaky ? { flaky } : {}),
      evidence: raw.audit.evidence.map((e) => {
        const blocked = blockedBy(e);
        const ranSomeFaults = (e.estimate?.decided ?? 0) > 0;
        return {
          id: e.id,
          check: e.checkId,
          component: e.component && e.component !== "*" ? e.component : null,
          ran: e.command ?? e.summary,
          where: e.result === "not_run" && !ranSomeFaults ? "not run" : evidenceLabel(rubric, e),
          result: e.result === "not_run" && e.exempt ? "not_run" : RECORD_WORD[verdictOf(e, rubric)],
          summary: blocked && e.result === "fail" ? `${e.kind ?? "step"} blocked: ${blocked}` : blocked && !e.summary.includes(blocked) ? `${e.summary}; blocked: ${blocked}` : e.summary,
          durationMs: e.result === "not_run" && !ranSomeFaults ? null : (e.durationMs ?? null),
          repro: reproOf(raw.audit, e),
          supersededBy: e.supersededBy ?? null,
        };
      }),
      record: [
        { label: "Audit", value: audit.id },
        { label: "Commit", value: `${audit.repo.commit.slice(0, 7)}${audit.repo.dirtyTree ? " (uncommitted changes were not audited)" : " (clean tree)"}` },
        ...(topic ? [{ label: "Topic", value: topic }] : []),
        ...(scopePaths?.length ? [{ label: "Scope", value: scopePaths.join(", ") }] : []),
        { label: "Rubric", value: audit.rubric },
        { label: "Permission tier", value: audit.tier },
        { label: "Seal", value: input.sealStatus },
        { label: "Integrity", value: integrityOf(input.sealStatus) === "keyed" ? "keyed: the seal is an HMAC only the key's holder can produce" : "unsigned: the seal is a digest that shows edits, but anyone with the scripts could reseal an edited audit" },
        { label: "Skill digest", value: audit.skill.scriptsDigest.slice(0, 12) },
        { label: "Planted faults", value: plantedFaultsRecord(audit, rubric) },
        { label: "Replay environment", value: replayEnvironment(input) },
        ...(audit.environment.proofEnv?.canary.checks.length ? [{ label: "Environment self-check", value: canaryNote(audit.environment.proofEnv.canary) }] : []),
        ...(audit.environment.registryEnv.length ? [{ label: "Registry variables", value: `${audit.environment.registryEnv.join(", ")}, passed to the setup steps by name; their values are never recorded` }] : []),
        ...(audit.masked?.length ? [{ label: "Masked values", value: maskedNote(audit.masked) }] : []),
        ...(audit.commandConfig ? [{ label: "Command config", value: commandConfigNote(audit.commandConfig) }] : []),
        ...(audit.environment.hostConsent !== undefined ? [{ label: "Host mode", value: hostConsentNote(audit.environment.hostConsent) }] : []),
        { label: "Stored in", value: input.storedAt },
      ],
      ...(audit.heldOut ? { heldOut: heldOutReport(audit.heldOut, rubric) } : {}),
    },
  };
  if (report.progress) report.progress.changes = input.previousReport ? changesOf(input.previousReport, report, rubric) : null;
  report.notices = noticesOf(input);
  report.waivers = waiversOf(audit);
  report.explanations = explanationsOf(input, report);
  return report;
}

const WAIVABLE_CHECK: Partial<Record<CondId, string>> = { instructions: "context.instructions_verified", safety: "safety.execution_boundary" };

// A finding the team has reviewed as wrong is waived in the repo, not fixed, so the step that fixes
// findings says how.
function waiverStep(check: string): { title: string; detail: string } {
  return {
    title: "Waive a finding that is a false positive",
    detail: `If a finding is wrong, don't change the repo to satisfy it: commit an entry to ${WAIVER_FILE} with "check": "${check}", "match" (${check === "safety.execution_boundary" ? "the file, file:line, or file#name for a value assigned to that name" : "the file or file:line"}), "reason" (why it is a false positive) and "by" (who reviewed it). The next audit reads the file from its commit and lists each waiver in part 5. A waiver can't cover a Level 1 check.`,
  };
}

// Most of the repo's recent changes sit in components the audit doesn't assess, such as a Go
// backend next to a small web UI, so the level speaks for the minority and the heading says so.
function mostlyUnassessed(input: ModelInput): boolean {
  return !notAssessed(input) && input.partial.partial && input.partial.unassessedShare > 0.5;
}

// Only what the reader should act on reaches page 1, phrased as the action. An eval seed, a recorded
// PR file and an unkeyed seal need no action from a reader and stay in "About this report".
function noticesOf(input: ModelInput): { text: string }[] {
  const { audit } = input;
  const out: string[] = [];
  const release = input.sealStatus.match(/differ from release (\S+?);/)?.[1];
  if (release) out.push(`This audit ran with scripts that differ from the released skill (${release}), so it isn't a released result. Reinstall the released skill and rerun the audit.`);
  else if (input.sealStatus.startsWith("Seal not verified: no release manifest")) out.push("This copy of the skill ships no release manifest, so its scripts can't be checked against a release. Install a released copy and rerun the audit.");
  if (input.staleCopy) out.push(`${input.staleCopy} Update the installed skill and rerun the audit.`);
  if (audit.tier === "read-only") out.push("This audit ran at the read-only tier, so it ran no repo command. Rerun it with --tier local-exec to get a level.");
  else if (!audit.environment.containerRuntime && audit.evidence.some((e) => e.where === "fresh_copy")) out.push(`This audit ran without a container runtime, so Level 1 is unproven.${audit.environment.machineNote ? ` ${audit.environment.machineNote.replace(/ Record their answer.*$/, "")}` : ""} Install Docker, or run it in CI, and rerun the audit.`);
  if (audit.repo.dirtyTree) out.push("Uncommitted changes weren't audited. Commit them and rerun the audit to include them.");
  return out.map((text) => ({ text }));
}

// What changed since the previous audit, read from its sealed report and this one only.
export function changesOf(prev: ReportJson, now: ReportJson, rubric: Rubric): ReportChanges {
  // An unproven result is no level: its 0 is only there for the rollup's minimum, never to compare.
  const repoLevel = (r: ReportJson) => (r.maturity.outcome === "not_assessed" || r.maturity.unproven || r.maturity.status === "undetermined" ? null : r.maturity.level);
  const levels = (r: ReportJson) => new Map(r.components.included.map((c) => [c.id, c.unproven ? null : c.level] as [string, Level | null]));
  const before = levels(prev);
  const after = levels(now);
  const ids = [...new Set([...before.keys(), ...after.keys()])];
  const components = ids.map((id) => ({ id, from: before.get(id) ?? null, to: after.get(id) ?? null })).filter((c) => c.from !== c.to);
  // The level a condition is needed for: a failing Level 1 condition only regresses a component that had reached Level 1.
  const condLevel = (c: string) => (rubric.level1.includes(c as CondId) ? 1 : rubric.level2.includes(c as CondId) ? 2 : 3);
  const caps = (r: ReportJson) => new Map(r.components.included.flatMap((c) => c.capReasons.map((k) => [`${c.id}\u0000${k.condition}`, { component: c.id, condition: k.condition, label: k.label, reason: k.reason, state: k.state }] as const)));
  const was = caps(prev);
  const is = caps(now);
  const held = (id: string) => (after.get(id) ?? -1) >= (before.get(id) ?? 0);
  const nowMet = [...was.entries()].filter(([k, v]) => !is.has(k) && after.get(v.component) != null && held(v.component)).map(([, v]) => ({ component: v.component, label: v.label }));
  const nowFailing = [...is.entries()].filter(([k, v]) => !was.has(k) && v.state === "not_met" && (before.get(v.component) ?? -1) >= condLevel(v.condition)).map(([, v]) => ({ component: v.component, label: v.label, reason: v.reason }));
  const okBefore = new Map(prev.details.checks.map((c) => [c.id, c.ok]));
  const checks = now.details.checks.filter((c) => okBefore.has(c.id) && okBefore.get(c.id) !== c.ok && (okBefore.get(c.id) === false || c.ok === false)).map((c) => ({ id: c.id, name: c.name, from: okBefore.get(c.id) ?? null, to: c.ok }));
  return { since: { audit: prev.audit.id, date: prev.audit.date }, repo: { from: repoLevel(prev), to: repoLevel(now) }, components, nowMet, nowFailing, checks };
}

// The commands a maintainer named instead of the scan's, each with who reviewed it and why.
export function commandConfigNote(c: NonNullable<Audit["commandConfig"]>): string {
  const sourceFile = c.source ?? c.entries[0]?.sourceFile ?? CONFIG_FILE;
  const named = c.entries.map((e) => `\`${e.cmd}\` as the ${e.kind} command for ${e.component === "*" ? "the repo" : e.component}, reviewed by ${e.by}: ${e.reason}`);
  const parts = [named.length ? `${sourceFile} in the audited commit named ${named.join("; ")}; each replaced the scan's ${named.length === 1 ? "command" : "commands"} of that kind` : `${sourceFile} named no command the audit used`];
  if (c.rejected.length) parts.push(`${c.rejected.length} ${c.rejected.length === 1 ? "entry was" : "entries were"} refused (${c.rejected.map((r) => `${r.at}: ${r.reason}`).join("; ")})`);
  if (c.ignored) parts.push(c.ignored);
  return parts.join("; ") + ".";
}

// Whether anyone said yes before the repo's commands ran outside a container, in the user's words.
export function hostConsentNote(consent: { note: string; at: string } | null): string {
  return consent ? `the repo's commands ran on this machine on the user's yes, recorded at ${consent.at}: "${consent.note}"` : "the repo's commands ran on this machine with no recorded yes: --allow-host was passed, and no `readiness allow-host --note` was recorded in the session";
}

// The secret-shaped values the seal masked in the repo's own text, by type and place.
export function maskedNote(masked: MaskedValue[]): string {
  const counts = new Map<string, number>();
  for (const m of masked) counts.set(`${m.type} at ${m.where}`, (counts.get(`${m.type} at ${m.where}`) ?? 0) + 1);
  const places = [...counts].map(([k, n]) => (n > 1 ? `${k} (${n} copies)` : k));
  const n = masked.length;
  return `${n} secret-shaped ${n === 1 ? "value" : "values"} from the repo's own text ${n === 1 ? "was" : "were"} masked as [redacted:<type>] before sealing: ${places.join("; ")}. The safety findings list the repo files that hold them.`;
}

function replayEnvironment(input: ModelInput): string {
  const { audit } = input;
  if (audit.environment.notRun) return `none: ${audit.environment.notRun}`;
  if (audit.environment.containerRuntime) {
    const images = imagesUsed(audit.environment);
    return (images ? `${audit.environment.containerRuntime} containers, ${images}` : `${audit.environment.containerRuntime} container, ${audit.environment.image}`) + toolchainsNote(audit.environment) + userEntryNote(audit.environment) + networkNote(audit);
  }
  if (audit.evidence.some((e) => e.where === "disposable_vm")) return vmEnvironmentNote(audit);
  if (audit.evidence.some((e) => e.where === "fresh_copy")) return "fresh copy on the host (no container runtime)";
  return `none: no repo command ran${noneAssessed(input) ? ", because no component could be assessed" : ""}`;
}

function integrityOf(sealStatus: string): "keyed" | "unsigned" {
  return /\bthe seal is keyed\b/.test(sealStatus) ? "keyed" : "unsigned";
}

const SETUP_BEFORE: Record<CommandKind, CommandKind[]> = { doctor: [], install: [], lint: ["install"], build: ["install"], typecheck: ["install", "build"], test: ["install", "build"], start: ["install", "build"] };

// A pasteable command that reruns one step as the audit did, from a clean checkout of the audited
// commit: the setup steps that passed before it in the same place, then the step. In a container it
// runs on the pinned image, as the host's own user with the audit's home and CI=1, and keeps the
// image's PATH past the login profile, as the audit's own shell does. The audit cuts the network for
// tests and planted faults; the command leaves it on, and the report says so above the list. Null
// when no command ran, and for a type-check canary, which ran on a copy with a planted error.
function commandEcosystem(cmd: string): "node" | "rust" | "go" | "python" | "jvm" | "dotnet" | "php" | "ruby" | null {
  const head = cmd.trim().replace(/^(?:export\s+[^;]+;\s*|(?:[A-Za-z_]\w*=\S+\s+)+)/, "").split(/\s+/)[0]?.replace(/^\.\//, "");
  if (!head) return null;
  if (/^(?:npm|pnpm|yarn|bun|npx|pnpx|bunx|node|tsx|vitest|jest|tsc|vite|vitepress|eslint|biome)$/.test(head)) return "node";
  if (/^(?:cargo|rustc|rustup)$/.test(head)) return "rust";
  if (/^(?:go|golangci-lint)$/.test(head)) return "go";
  if (/^(?:python3?|pip3?|uv|poetry|pytest|mypy|ruff|tox|nox|pyright|flake8)$/.test(head)) return "python";
  if (/^(?:mvn|mvnw|gradle|gradlew|java|javac)$/.test(head)) return "jvm";
  if (/^dotnet$/.test(head)) return "dotnet";
  if (/^(?:composer|php|phpunit)$/.test(head)) return "php";
  if (/^(?:bundle|ruby|rake|rspec|rails)$/.test(head)) return "ruby";
  return null;
}

export function reproOf(audit: Pick<Audit, "evidence" | "environment">, e: Evidence): string | null {
  if (!e.command || e.result === "not_run" || e.where === "static" || e.canary) return null;
  const at = audit.evidence.indexOf(e);
  const kinds: CommandKind[] = e.kind ? SETUP_BEFORE[e.kind] : ["install", "build"];
  const targetEco = commandEcosystem(e.command);
  const mine = (x: Evidence) => {
    const c = x.component;
    if (!c || c === "*") {
      if (x.kind === "install" && x.command && targetEco) {
        const setupEco = commandEcosystem(x.command);
        if (setupEco && setupEco !== targetEco) return false;
      }
      return true;
    }
    return Boolean(e.component) && c === e.component;
  };
  const setup = new Map<string, Evidence>();
  for (const x of audit.evidence.slice(0, Math.max(0, at))) {
    if (x.kind && kinds.includes(x.kind) && x.result === "pass" && x.command && x.where === e.where && x.image === e.image && mine(x)) setup.set(x.contractId ?? x.command, x);
  }
  const dir = (d: string) => (/^[\w./@+-]+$/.test(d) ? d : shellQuote(d));
  const step = (x: Evidence) => (x.cwd && x.cwd !== "." ? `(cd ${dir(x.cwd)} && ${x.command})` : x.command!);
  const steps = [...setup.values(), e];
  const script = steps.map(step).join(" && ");
  if (e.where !== "container") {
    const envExports: string[] = [];
    if (e.where === "disposable_vm") {
      const booted = audit.environment.bootstrappedTools ?? [];
      const hasUvBoot = booted.some((b) => b.method === "uv-unmanaged-install");
      const hasVenvBoot = booted.some((b) => b.method === "uv-venv");
      const needsUvPath =
        (hasUvBoot && steps.some((x) => x.command && /\buv\b/.test(x.command))) ||
        (hasVenvBoot && steps.some((x) => x.command && /\buv\b|\bpython(?:3(?:\.\d+)?)?\s+-m\s+venv\b/.test(x.command)));
      if (needsUvPath) {
        envExports.push('export PATH="$HOME/.local/bin:$PATH"');
      }
      const hasRustStep = steps.some((x) => x.command && (commandEcosystem(x.command) === "rust" || /\b(?:cargo|rustc)\b/.test(x.command)));
      const rustBoot = booted.find((b) => b.method === "rustup-stable");
      const rustApplies =
        rustBoot &&
        (!rustBoot.components?.length || !e.component || e.component === "*" || rustBoot.components.includes(e.component));
      if (hasRustStep && rustApplies) {
        envExports.push("export RUSTUP_TOOLCHAIN=stable");
      }
    }
    const full = envExports.length ? `${envExports.join(" && ")} && ${script}` : script;
    return `bash -lc ${shellQuote(full)}`;
  }
  const rt = audit.environment.containerRuntime ?? "docker";
  const image = pinnedRef(e.image ?? audit.environment.image ?? "<image>");
  const shell = loginShell(`mkdir -p "$HOME" && ${script}`, false).map((w, i) => (i < 2 ? w : shellQuote(w))).join(" ");
  return `${rt} run --rm --user "$(id -u):$(id -g)" -e HOME=${HOME_DIR} -e CI=1 -v "$PWD":/work -w /work ${image} ${shell}`;
}

// What the audit took as given, on the first screen: the component map, each command with where it
// came from, where the commands ran, and the toolchain versions the doctor printed there.
function assumptionsOf(input: ModelInput): ReportJson["assumptions"] {
  const { audit } = input;
  const components = [
    ...input.components.map((c) => ({ id: c.id, path: c.path, manifest: c.manifest, assessed: c.assessed, note: c.assessed ? null : (c.notAssessedReason ?? "not assessed") })),
    ...(audit.profile?.satellites ?? []).map((s) => ({ id: s.path.split("/").pop()!, path: s.path, manifest: s.manifest, assessed: false, note: `not a component: ${s.reason}` })),
  ];
  const commands = audit.contract.filter((k) => k.kind !== "doctor" && !k.fallbackFor).map((k) => ({ component: k.component, kind: k.kind, command: k.command, cwd: k.cwd, source: k.source, reason: k.reason, ...(k.tier ? { tier: k.tier } : {}), ...(k.confidence ? { confidence: k.confidence } : {}) }));
  const kind = audit.tier === "read-only" || audit.environment.notRun ? "none" : audit.environment.containerRuntime ? "container" : audit.evidence.some((e) => e.where === "disposable_vm") ? "disposable_vm" : audit.evidence.some((e) => e.where === "fresh_copy") ? "fresh_copy" : "none";
  const seenToolchains = new Set<string>();
  const toolchains = audit.evidence
    .filter((e) => e.kind === "doctor" && e.result === "pass" && e.outputTail)
    .map((e) => ({
      where: e.where === "container" ? (e.image ?? audit.environment.image ?? "the audit's container") : "this machine",
      command: e.command ?? "",
      versions: e.outputTail!
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => Boolean(l) && !/^go:\s+downloading\s+/i.test(l) && !/^(?:info|warn):\s+/i.test(l))
        .slice(0, 6)
        .join(", "),
    }))
    .filter((t) => {
      const key = `${t.where}\0${t.command}\0${t.versions}`;
      if (seenToolchains.has(key)) return false;
      seenToolchains.add(key);
      return true;
    });
  const bootstrappedTools = audit.environment.bootstrappedTools?.length ? audit.environment.bootstrappedTools : undefined;
  const budgetComponentMinutes = audit.environment.budgetComponentMinutes;
  return { components, commands, environment: { kind, text: replayEnvironment(input), ...(budgetComponentMinutes ? { budgetComponentMinutes } : {}) }, toolchains, ...(bootstrappedTools ? { bootstrappedTools } : {}) };
}

function plantedFaultsRecord(audit: Audit, rubric: Rubric): string {
  const faults = audit.evidence.filter((e) => e.condition === "faults");
  if (faults.length > 0 && faults.every((e) => e.skipped)) return `not planted: ${faults[0].skipped} skipped them, so no fault check ran`;
  if (audit.seed.pinned) return "seed pinned (eval run; not a production result)";
  return rubric.mutation.seedFrom === "code" ? "chosen from the code, so they stay the same until the component's code or tests change" : "fresh seed for this audit";
}

// Held at Level 0 only because this machine couldn't check Level 1: nothing that ran failed. An
// unproven result is no level, so the heading names none, as the ladder marks none. A blocked step
// may have run (a build cut off by the network), so it says none failed rather than that every one
// that ran passed. The count is the blocked checks the components hold, as their rows list them.
export function unprovenHeading(blocked: number): string {
  return `Unproven on this machine: no Level 1 check failed, and ${blocked} ${blocked === 1 ? "was" : "were"} blocked here`;
}

function blockedHeld(components: ReportJson["components"]): number {
  const unprovenComps = components.included.filter((c) => c.unproven);
  const pool = unprovenComps.length ? unprovenComps : components.included;
  return pool.flatMap((c) => c.capReasons).filter((k) => k.state === "blocked").length;
}

// No level is named: the heading's level would be one the audit couldn't decide.
export function undeterminedHeading(caps: { condition: string; state: string }[]): string {
  const n = new Set(caps.filter((c) => c.state === "unknown").map((c) => c.condition)).size;
  return `Undetermined: no Level 1 check failed for a reason in the repo, and ${n} couldn't be decided`;
}

function undetermined(input: ModelInput): boolean {
  return !notAssessed(input) && Boolean(input.rollup.undetermined);
}

// The first condition the audit couldn't decide, in plain words for part 1.
function undeterminedCause(input: ModelInput): string {
  const reason = capReasons(input).find((c) => c.state === "unknown" && c.reason.startsWith(UNDETERMINED))?.reason ?? capReasons(input).find((c) => c.state === "unknown")?.reason;
  const plain = (reason ?? "").replace(UNDETERMINED, "").replace(/`/g, "").replace(/\s*\([^)]*\)/g, "");
  return plain && quotable(input, plain) ? plain : "a check that decides it didn't produce a result";
}

// What settles an unproven or undetermined level, from the reasons that hold it.
export function settleByOf(input: ModelInput, caps: { component: string; state: string; reason: string }[]): SettleBy | null {
  const open = caps.filter((c) => c.state === "unknown" || c.state === "blocked");
  if (!open.length) return null;
  const comp = open.find((c) => c.component !== "*")?.component ?? "<component>";
  const compIds = new Set(open.map((c) => c.component));
  // Only inspect non-passing install evidence: passing installs may mention `postinstall` hooks in
  // their output and must never shadow specific test-command or runtime advice.
  const failedInstalls = input.audit.evidence.filter(
    (e) => !e.supersededBy && e.condition === "clean.install" && e.result !== "pass" && (e.component === "*" || compIds.has(e.component ?? "")),
  );
  const installDiag = failedInstalls.map((e) => `${e.summary ?? ""} ${e.diagnosis?.detail ?? ""}`).join("; ");
  const installTail = failedInstalls.map((e) => `${e.summary ?? ""} ${e.diagnosis?.detail ?? ""} ${e.outputTail ?? ""}`).join("; ");
  const openWhy = open.map((c) => c.reason).join("; ");
  const why = `${openWhy}${installDiag ? `; ${installDiag}` : ""}`;
  if (/Ruby container verification deferred/.test(why)) return { kind: "rerun", text: "Rerun the audit in host mode with `--runtime none --allow-host`." };
  if (/python3[\d.]*-venv|ensurepip is not available/i.test(`${openWhy}; ${installTail}`)) {
    return { kind: "declare_env", text: "Install `python3-venv` (e.g. `apt-get install python3-venv`), `virtualenv`, or `uv` on this machine, or run with Docker, and rerun the audit." };
  }
  if (/couldn't tell how its tests run/.test(openWhy)) return { kind: "add_command", text: `Add the command the repo runs ${comp}'s tests with, \`readiness contract add --kind test --component ${comp} --cmd "<command>"\`, and rerun the audit.` };
  if (/test runner \S+ wasn't there/.test(openWhy)) return { kind: "add_command", text: `Add the install command that brings in ${comp}'s test runner, \`readiness contract add --kind install --component ${comp} --cmd "<command>"\`, and rerun the audit.` };
  if (
    failedInstalls.some((e) => e.diagnosis?.cause === "registry" || e.diagnosis?.cause === "credential") ||
    /Permission denied \(publickey\)|git\/SSH credentials|registry credentials|private package|ENEEDAUTH/i.test(`${openWhy}; ${installTail}`)
  ) {
    return { kind: "declare_env", text: "Provide the required registry or git/SSH credentials (e.g. via `--registry-env` or SSH agent access) and rerun the audit." };
  }
  const compInfo = input.components?.find((c) => c.id === comp);
  const toolchainMet = comp !== "<component>" && input.states?.get(comp)?.toolchain?.state === "met";
  const pinExamples = (lang?: string): string => {
    switch (lang) {
      case "py":
        return "`.python-version` or `.cursor/environment.json`";
      case "js":
      case "ts":
        return "`.nvmrc` or `.cursor/environment.json`";
      case "go":
        return "`go.mod` or `.cursor/environment.json`";
      case "rust":
        return "`rust-toolchain.toml` or `.cursor/environment.json`";
      case "ruby":
        return "`.ruby-version` or `.cursor/environment.json`";
      case "java":
      case "kotlin":
        return "`.java-version` or `.cursor/environment.json`";
      case "csharp":
        return "`global.json` or `.cursor/environment.json`";
      case "php":
        return "`composer.json` or `.cursor/environment.json`";
      default:
        return "`.cursor/environment.json`";
    }
  };
  const versionSignal = /postinstall|NotSupportedError|toolchain not available|version mismatch|unsupported .*version/i.test(why);
  const unpinnedInstallSignal = !toolchainMet && /pins no toolchain version/i.test(why);
  if (versionSignal || unpinnedInstallSignal) {
    return { kind: "declare_env", text: `Install or pin the runtime/toolchain version ${comp} requires (e.g. ${pinExamples(compInfo?.language)}) or run in Docker with the matching image, and rerun the audit.` };
  }
  if (/image the audit picked|in the audit's image/.test(why)) {
    const onDisposableVm = input.audit.environment.proofEnv?.kind === "disposable_vm" && !input.audit.environment.containerRuntime;
    return onDisposableVm
      ? { kind: "declare_env", text: `Install the toolchain ${comp} requires on the disposable VM (or run with Docker and declare its image in .cursor/environment.json), and rerun the audit.` }
      : { kind: "declare_env", text: `Declare the image ${comp} builds in, in .cursor/environment.json or with --image, and rerun the audit.` };
  }
  if (open.every((c) => c.state === "blocked")) {
    const openComps = [...new Set(open.map((c) => c.component).filter((c) => c !== "*"))];
    return { kind: "rerun", text: rerunAdvice(input, open.map((c) => c.reason), "prove it", openComps.length ? openComps : null) ?? "Rerun the audit where these checks can run." };
  }
  if (/0 of 0 tests|no test files|no tests to run/i.test(why)) {
    return { kind: "rerun", text: `Add tests for ${comp} (or confirm the test target runs existing tests) and rerun the audit.` };
  }
  return { kind: "rerun", text: "Rerun the audit; if the result holds, add the command that decides it with `readiness contract add`." };
}

export function unprovenLevel1(level: Level | null, couldBe: Level | null, caps: { state: string }[]): boolean {
  return level === 0 && couldBe === 1 && caps.length > 0 && caps.every((c) => c.state === "blocked");
}

function levelStatus(level: Level | null, unproven: boolean, undetermined = false): LevelStatus {
  return level === null ? "not_assessed" : undetermined ? "undetermined" : unproven ? "unproven" : "proven";
}

// Where a proven level was shown: the clean container or disposable VM a Level 1 check of these
// components ran in. Level 1 can't be met anywhere else, and a Level 0 from "no tests" ran nowhere.
function provenIn(input: ModelInput, ids: string[], status: LevelStatus, level: Level): ProofEnvKind | null {
  if (status !== "proven") return null;
  const mine = (c?: string) => !c || c === "*" || ids.includes(c);
  const ran = input.audit.evidence.find((e) => (e.where === "container" || e.where === "disposable_vm") && e.result !== "not_run" && e.condition !== undefined && input.rubric.level1.includes(e.condition) && mine(e.component));
  if (ran) return ran.where === "disposable_vm" ? "disposable_vm" : "container";
  return level >= 1 ? (input.audit.environment.proofEnv?.kind === "disposable_vm" ? "disposable_vm" : "container") : null;
}

// The one thing that would settle a result that isn't proven, or null when only support for the
// stack would, which the not-assessed line covers.
function settleBy(input: ModelInput, status: LevelStatus, caps: CapReason[]): SettleBy | null {
  if (status === "proven") return null;
  if (status === "undetermined") return settleByOf(input, caps);
  if (status === "unproven") {
    const held = [...new Set(caps.map((c) => c.component).filter((c) => c !== "*"))];
    const causes = blockedCauses(input, held.length ? held : null);
    if (!causes.some((c) => NOT_SUPPORTED.test(c))) {
      const specific = settleByOf(input, caps);
      if (specific && specific.kind !== "rerun") return specific;
    }
    const text = rerunAdvice(input, causes, "prove it", held.length ? held : null);
    return text ? { kind: "rerun", text } : null;
  }
  if (noneAssessed(input)) return null;
  const text = rerunAdvice(input, blockedCauses(input), "give one");
  return text ? { kind: "rerun", text } : null;
}

function componentCaps(input: ModelInput, id: string): ComponentLevel["capReasons"] {
  const l = compLevel(input, id);
  if (!l || notAssessed(input)) return [];
  if (l.level >= 2) {
    return l.level < 4
      ? l.outcomeReasons.map((r) => {
          const cond = r.condition ?? "outcomes";
          const label = cond !== "outcomes" && input.rubric.conditions[cond] ? condLabel(input.rubric, cond) : outcomeLabel(l.level, input.rubric, r.text);
          const fromState = r.state === "not_met" && cond !== "outcomes" ? input.states.get(id)?.[cond]?.grounds : undefined;
          const grounds = r.state === "not_met" && cond !== "outcomes" ? (fromState?.length ? fromState : [{ kind: "static_fact" as const, at: ".", rule: cond }]) : undefined;
          return { component: id, condition: cond, label, state: r.state, reason: r.text, cite: citeOf(cond), ...(grounds ? { grounds } : {}) };
        })
      : [];
  }
  const conds = l.level === 0 ? input.rubric.level1 : input.rubric.level2;
  return conds.flatMap((c) => {
    if (isSyntheticBuild(input, id, c)) return [];
    const s = input.states.get(id)?.[c];
    return s && s.state !== "met" ? [{ component: id, condition: c, label: condLabel(input.rubric, c), state: s.state, reason: s.reason, cite: citeOf(c), ...(s.grounds ? { grounds: s.grounds } : {}) }] : [];
  });
}

// Tier 2 and tier 3: every component found, its standard level, and the scenarios added for it.
function componentsOf(input: ModelInput): ReportJson["components"] {
  const comps = input.components;
  const none = notAssessed(input);
  const row = (c: Component) => ({ id: c.id, path: c.path, toolchain: c.toolchain ?? toolchainOf(c), manifest: c.manifest, lockfile: c.lockfile ?? null, changeShare: c.changeShare });
  const sampled = comps.some((c) => c.notAssessedReason?.startsWith("outside the "));
  const ownership = input.audit.profile?.ownership;
  return {
    shape: sampled ? "sampled_monorepo" : input.audit.profile?.repoType === "monorepo" ? "monorepo" : "single",
    included: comps
      .filter((c) => c.assessed)
      .map((c) => {
        const l = compLevel(input, c.id);
        const caps = componentCaps(input, c.id);
        const level = none || !l ? null : l.level;
        const couldBe = none || !l ? null : l.couldBe;
        const unproven = unprovenLevel1(level, couldBe, caps);
        const undet = !none && Boolean(l?.undetermined);
        const status = levelStatus(level, unproven, undet);
        const scenarios = [...(input.scenarioLevels.get(c.id) ?? new Map<ScenarioId, LevelResult>()).entries()].map(([sid, s]) => ({ id: sid, label: input.rubric.scenarios.find((x) => x.id === sid)!.label, level: none ? null : s.level, couldBe: none ? null : s.couldBe, unproven: unproven && s.level === 0 && s.couldBe === 1 }));
        const faultEv = [...input.audit.evidence].reverse().find((e) => e.condition === "faults" && e.component === c.id);
        const reach = faultEv ? faultReachOf(faultEv) : null;
        const kind = input.audit.archetypes?.[c.id];
        const archetype = kind ? { kind: kind.archetype, source: kind.source ?? "structural", exempt: kind.exempt, signals: kind.signals ?? [] } : null;
        return { ...row(c), placement: "component" as const, active: input.active.has(c.id), level: undet ? null : level, couldBe, unproven, status, provenIn: level === null || undet ? null : provenIn(input, [c.id], status, level), settleBy: settleBy(input, status, caps), capReasons: caps, scenarios, ...(reach ? { faultReach: reach } : {}), ...(archetype ? { archetype } : {}) };
      }),
    excluded: [
      ...comps.filter((c) => !c.assessed).map((c) => ({ ...row(c), placement: "component" as const, level: null, reason: c.notAssessedReason ?? "not assessed" })),
      ...(input.audit.profile?.satellites ?? []).map((s) => ({ id: s.path.split("/").pop() || s.path, path: s.path, toolchain: s.toolchain, manifest: s.manifest, lockfile: null, changeShare: s.changeShare ?? 0, placement: "satellite" as const, level: null, reason: `not a component: ${s.reason}` })),
      ...(input.audit.profile?.units ?? []).filter((u) => u.placement === "unplaced").map((u) => ({ id: u.path.split("/").pop() || u.path, path: u.path, toolchain: "unknown", manifest: u.manifest, lockfile: null, changeShare: 0, placement: "unplaced" as const, level: null, reason: `not placed: ${u.reason}` })),
    ],
    ...(ownership ? { unownedShare: ownership.unownedShare, unownedTop: ownership.unownedTop } : {}),
  };
}

// A test that reaches the internet fails in the audit even when it passes on a laptop, so the report
// says the network was off for it.
export const NETWORK_OFF_NOTE = "the network is on for the install and build and switched off for tests, type-checks and planted faults, so a test that needs the internet fails here";

function ranTestsInContainer(audit: Audit): boolean {
  return audit.evidence.some((e) => e.where === "container" && e.kind === "test" && e.result !== "not_run");
}

function networkNote(audit: Audit): string {
  return ranTestsInContainer(audit) ? `; ${NETWORK_OFF_NOTE}` : "";
}

// Each toolchain the audit copied in beside the image's own, and why the build needs it.
export function toolchainsNote(env: Audit["environment"]): string {
  return (env.toolchains ?? [])
    .map((t) => (t.added ? `; added ${t.spec} from ${t.image}, because ${t.reason}` : `; couldn't add ${t.spec} from ${t.image}, needed because ${t.reason}`))
    .join("");
}

function userEntryNote(env: Audit["environment"]): string {
  const m = env.userEntryMissing;
  return m ? `; uid ${m.uid} has no /etc/passwd entry in ${m.images.join(", ")}, and the image's user couldn't add one` : "";
}

function toolchainOf(c: Component): string {
  return LANGUAGE_LABELS[c.language] ?? "unknown";
}

function missingList(assets: Asset[]): string[] {
  const missing: string[] = [];
  if (!assets.some((a) => a.kind === "agents_md")) missing.push("an AGENTS.md");
  if (!assets.some((a) => a.kind === "environment")) missing.push("an environment setup");
  if (!assets.some((a) => a.kind === "skill")) missing.push("skills");
  if (!assets.some((a) => a.kind === "hooks")) missing.push("hooks");
  return missing;
}

// Reads optional source-file fault reach recorded on the faults evidence row (from
// FaultEstimate/Evidence reach fields or summary text) without tightly coupling to FaultEstimate.
export function faultReachOf(ev: Evidence): FaultReach | null {
  const rec = ev as unknown as Record<string, unknown>;
  const est = ev.estimate as unknown as Record<string, unknown> | undefined;
  const pickPair = (obj: unknown, readPlantedField: boolean): FaultReach | null => {
    if (!obj || typeof obj !== "object") return null;
    const o = obj as Record<string, unknown>;
    const reached = [o.reached, o.reachedFiles, o.filesReached, o.plantedFiles, o.sourceFilesReached].find((x) => typeof x === "number" && Number.isFinite(x)) as number | undefined;
    const planted = (readPlantedField ? [o.planted, o.plantedFiles] : [o.plantedFiles]).find((x) => typeof x === "number" && Number.isFinite(x)) as number | undefined;
    const total = [o.total, o.totalFiles, o.sourceFiles, o.totalSourceFiles, o.candidateFiles].find((x) => typeof x === "number" && Number.isFinite(x)) as number | undefined;
    if (typeof reached === "number" && typeof total === "number" && total > 0 && reached >= 0) {
      return {
        reached: Math.floor(reached),
        ...(typeof planted === "number" && planted >= 0 ? { planted: Math.floor(planted) } : {}),
        total: Math.floor(total),
      };
    }
    return null;
  };
  const direct = pickPair(est?.reach, true) ?? pickPair(est?.sourceFileReach, true) ?? pickPair(est, false) ?? pickPair(rec.faultReach, true) ?? pickPair(rec.sourceFileReach, true);
  if (direct) return direct;
  const m = ev.summary.match(/\bfaults planted in (\d+) of (\d+) source files?(?: \((\d+) of \d+ verified reached\b)?/i) ?? ev.summary.match(/\bin (\d+) of (\d+) source files?\b/i);
  if (m) {
    const first = Number(m[1]);
    const total = Number(m[2]);
    const verified = m[3] !== undefined ? Number(m[3]) : undefined;
    if (Number.isFinite(first) && Number.isFinite(total) && total > 0 && first >= 0) {
      if (verified !== undefined && Number.isFinite(verified) && verified >= 0) return { reached: verified, planted: first, total };
      return { reached: first, total };
    }
  }
  return null;
}

export function cloudEnvBootstrapGapOf(audit: Audit): PostLevel2Gap | null {
  const tools = audit.environment.bootstrappedTools ?? [];
  if (!tools.length) return null;
  const names = [...new Set(tools.map((t) => t.tool))];
  const totalMs = tools.reduce((sum, t) => sum + Math.max(0, t.durationMs), 0);
  const hints = [...new Set(tools.map((t) => t.setupHint))];
  const hasHooks = audit.assets.some((a) => a.kind === "hooks");
  return {
    id: "eng:cursor_setup",
    kind: "cursor_setup",
    title: `Preinstall ${list(names)} in \`.cursor/environment.json\` for Cloud Agents`,
    why: `This run spent ${fmtDuration(totalMs)} auto-bootstrapping ${list(names)} on a disposable Cloud VM so the repo could build and run tests. That is an environment efficiency gap (not a capability cap), meaning every cold Cloud Agent session repeats the setup cost.`,
    payoff: "Cloud Agents start warm with the exact runtime and tooling preinstalled, cutting startup latency and token burn on every run.",
    action: `${hints.join(" ")}${!hasHooks ? " Consider also adding `.cursor/hooks.json` for lightweight automated guardrails." : ""}`,
  };
}

// Concrete post-Level-2 engineering improvements with explicit "why it matters" and team payoff.
function postLevel2GapsOf(input: ModelInput): PostLevel2Gap[] {
  const { audit, components, states } = input;
  const gaps: PostLevel2Gap[] = [];
  const assessed = components.filter((c) => c.assessed);
  const anyState = assessed[0] ? states.get(assessed[0].id) : undefined;
  const signals = audit.signals ?? [];

  const missingTools = audit.profile?.toolchain && !audit.profile.toolchain.pinned ? audit.profile.toolchain.missing : [];
  if (anyState?.toolchain.state === "not_met" || missingTools.length > 0) {
    const what = missingTools.length ? list(missingTools) : "the runtime version (.nvmrc or engines.node)";
    const advice = missingTools.length
      ? missingTools.map(pinAdvice).join("; ")
      : "add `.nvmrc` or `engines.node` (or the equivalent toolchain version file)";
    gaps.push({
      id: "eng:toolchain",
      kind: "toolchain",
      title: `Pin toolchain versions (${what})`,
      why: `Without ${what}, agents, CI, and developer laptops can silently run different runtime versions and hit environment-only failures.`,
      payoff: "Eliminates version-drift flakes across local dev, CI, and cloud sandboxes so red runs point to real code defects.",
      action: `Commit version pins (${advice}).`,
    });
  }

  const envSig = signals.find((s) => s.id === "env_sample");
  if (envSig && envSig.found === false) {
    gaps.push({
      id: "eng:env_sample",
      kind: "env_sample",
      title: "Add or complete `.env.example`",
      why: `${envSig.detail}. Without a checked-in variable template, agents have to grep source files or guess required configuration names.`,
      payoff: "Gives agents and new engineers one self-documenting config contract, cutting setup trial-and-error and preventing hardcoded defaults.",
      action: "Commit `.env.example` naming every required variable with safe non-secret defaults or placeholders.",
    });
  }

  const missedByComp: { id: string; count: number }[] = [];
  for (const c of assessed) {
    const ev = [...audit.evidence].reverse().find((e) => e.condition === "faults" && e.component === c.id);
    if (!ev) continue;
    const currentMissed = ev.missedFaults?.length ?? (ev.estimate ? Math.max(0, ev.estimate.decided - ev.estimate.caught) : 0);
    const carriedMissed = ev.estimate ? Math.max(0, ev.estimate.carried - (ev.estimate.carriedCaught ?? 0)) : 0;
    const estRec = ev.estimate as unknown as { persistentMissed?: unknown[] } | undefined;
    const persistentCount = Array.isArray(estRec?.persistentMissed) ? estRec.persistentMissed.length : 0;
    const totalMissed = Math.max(currentMissed, carriedMissed, persistentCount);
    if (totalMissed > 0) missedByComp.push({ id: c.id, count: totalMissed });
  }
  if (missedByComp.length > 0) {
    const total = missedByComp.reduce((s, x) => s + x.count, 0);
    const names = list(missedByComp.map((x) => x.id));
    gaps.push({
      id: "eng:missed_faults",
      kind: "missed_faults",
      title: `Cover ${total} missed fault ${total === 1 ? "branch" : "branches"} in ${names}`,
      why: `Even though the suite passes Level 2, ${total} planted ${total === 1 ? "fault" : "faults"} still survived in ${names}, leaving real logic branches unguarded.`,
      payoff: "Closes blind spots where regressions slip past green CI, reducing manual reviewer catches and post-merge reverts.",
      action: "Inspect the missed fault locations in Part 5's evidence log and add focused assertions for those edge-case branches.",
    });
  }

  const targetedSig = signals.find((s) => s.id === "targeted_tests");
  if (targetedSig && targetedSig.found === false) {
    gaps.push({
      id: "eng:targeted_tests",
      kind: "targeted_tests",
      title: "Support running a single test file",
      why: `${targetedSig.detail}. Agents must rerun the full suite on every edit instead of checking the touched file first.`,
      payoff: "Cuts agent edit-test turnaround time and token burn during iteration before running the full suite.",
      action: "Expose a test command that accepts a file path or test filter (for example `vitest run <file>`, `node --test <file>`, or `pytest <file>`) and document it in `AGENTS.md`.",
    });
  }

  const bootstrappedGap = cloudEnvBootstrapGapOf(audit);
  const hasEnv = audit.assets.some((a) => a.kind === "environment");
  const hasHooks = audit.assets.some((a) => a.kind === "hooks");
  if (bootstrappedGap) {
    gaps.push(bootstrappedGap);
  } else if (!hasEnv || !hasHooks) {
    const missingNames = [...(!hasEnv ? ["`.cursor/environment.json`"] : []), ...(!hasHooks ? ["`.cursor/hooks.json`"] : [])];
    gaps.push({
      id: "eng:cursor_setup",
      kind: "cursor_setup",
      title: `Add ${list(missingNames)} for Cursor agents`,
      why: `Without ${list(missingNames)}, cloud agents must rediscover setup on every run and lack automated pre-edit or pre-push guardrails.`,
      payoff: "Makes cloud agent startup faster and deterministic while enforcing safety and verification checks automatically.",
      action: !hasEnv ? "Run `readiness draft-env` to draft `.cursor/environment.json`, and add `.cursor/hooks.json` for automated guardrails." : "Commit `.cursor/hooks.json` to run lightweight guardrails automatically in agent sessions.",
    });
  }

  const driveSig = signals.find((s) => s.id === "drive_app");
  if (driveSig && driveSig.found === false) {
    const undriven = driveSig.undriven?.map((u) => u.id) ?? [];
    gaps.push({
      id: "eng:drive_app",
      kind: "drive_app",
      title: undriven.length ? `Add an app-driving harness for ${list(undriven)}` : "Add a scripted app-driving harness",
      why: `Unit tests can pass while the running app is broken (${driveSig.detail}).`,
      payoff: "Lets agents boot the real app, verify user journeys end-to-end, and attach live proof (responses, screenshots, transcripts) to PRs.",
      action: "Add a unified driver CLI, declare `components.<id>.driveCommand` in `.agent-readiness/policy.json`, wire a `control-ui`/`control-cli` or Playwright/Cypress/HTTP smoke harness (or a `verify-<app>` skill with a `Drive` section), and verify one end-to-end journey from a clean checkout.",
    });
  }

  const unlocked = assessed.filter((c) => states.get(c.id)?.lockfile.state === "not_met");
  if (unlocked.length > 0) {
    gaps.push({
      id: "eng:lockfile",
      kind: "lockfile",
      title: `Make dependency installs reproducible from a lockfile (${list(unlocked.map((c) => c.id))})`,
      why: `Unreproducible installs (${states.get(unlocked[0].id)!.lockfile.reason}) let transitive package updates break agent runs independently of code changes.`,
      payoff: "Guarantees identical dependency trees across agents, CI, and developer machines.",
      action: "Commit the package manager lockfile and install with frozen/locked flags.",
    });
  }

  const suppressionSig = signals.find((s) => s.id === "suppression_hygiene");
  if (suppressionSig && suppressionSig.found === false) {
    gaps.push({
      id: "eng:suppression_hygiene",
      kind: "suppression_hygiene",
      title: "Reduce inline lint and type suppression sprawl",
      why: `${suppressionSig.detail}. Coding agents copy existing suppression comments as local idioms, silently weakening Level 2 static checks.`,
      payoff: "Keeps lint and type-check gates trustworthy on new agent PRs without adding hard legacy-debt blockers.",
      action: "Fix high-churn suppressions at the source, tighten lint/type rules where appropriate, and watch `readiness diff` suppression regression warnings on new changes.",
    });
  }

  const contextBudgetSig = signals.find((s) => s.id === "instruction_context_budget");
  if (contextBudgetSig && contextBudgetSig.found === false) {
    gaps.push({
      id: "eng:instruction_context_budget",
      kind: "instruction_context_budget",
      title: "Trim always-loaded agent instruction context",
      why: `${contextBudgetSig.detail}. Large always-applied rule sets crowd every agent session and dilute critical constraints.`,
      payoff: "Improves instruction adherence and lowers per-task token overhead across all agent runs.",
      action: "Ablate low-impact always-applied `.cursor/rules/` files, scope path-specific rules with `globs`, and promote mechanical rules into lint or CI checks.",
    });
  }

  const anyAtLevel3Plus = assessed.some((c) => input.active.has(c.id) && (input.levels.get(c.id)?.level ?? 0) >= 3);
  const reviewCapDetail = anyAtLevel3Plus ? trippedReviewCapacityDetail(audit, input.active) : null;
  if (reviewCapDetail) {
    gaps.push({
      id: "eng:review_capacity",
      kind: "review_capacity",
      title: "Adopt reviewer proof artifacts to compress Level 4 review latency",
      why: `Observed Level 4 review capacity exceeded its guard (${reviewCapDetail}).`,
      payoff: "Compresses human review turnaround and prevents open PR backlog from bottlenecking autonomous throughput.",
      action: "Have agents attach compact offline proof artifacts via `walkthrough-artifacts`, `control-ui`, and `control-cli`, backed by `.cursor/skills/verify-<app>/features/*.md` feature maps.",
    });
  }

  return gaps;
}

// Explicit fix / waive / ignore guidance for non-blocking safety items listed for review.
export function safetyGuidanceOf(audit: Audit): SafetyGuidanceItem[] {
  const nonBlocking = audit.safety.filter((s) => !s.blocking && !s.waived && !s.review);
  return nonBlocking.map((s) => {
    const subject = s.file === "." ? "this audit" : `${s.file}${s.line ? `:${s.line}` : ""}`;
    const match = s.name ? `${s.file}#${s.name}` : `${s.file}${s.line ? `:${s.line}` : ""}`;
    let recommended: SafetyDisposition;
    let fix: string;
    let waive: string;
    let ignore: string;
    switch (s.kind) {
      case "secret": {
        const synthetic = /\b(test|tests|mock|fixture|fixtures|example|examples|sample|samples|placeholder|dummy)\b/i.test(`${s.file} ${s.detail}`);
        recommended = synthetic ? "waive" : "fix";
        fix = "Replace with an obvious dummy placeholder (or read from an env var at runtime) and rotate if it ever granted real access.";
        waive = `If confirmed synthetic and intentional to keep, commit a waiver in ${WAIVER_FILE} (check: "safety.execution_boundary", match: "${match}") with an expiry <= 180 days.`;
        ignore = "Safe to leave listed without blocking Level 2 only if confirmed synthetic and non-sensitive.";
        break;
      }
      case "lifecycle_hook":
        recommended = "ignore";
        fix = "Move side-effectful work out of postinstall/prepare hooks so clean installs remain deterministic and fast.";
        waive = `Commit a time-bounded waiver in ${WAIVER_FILE} (check: "safety.execution_boundary", match: "${match}", expires <= 180 days) once reviewed.`;
        ignore = "Safe to ignore when the hook only runs local deterministic setup (such as codegen or git hooks) with no network or secret access.";
        break;
      case "network_piped":
        recommended = "fix";
        fix = "Vendor and pin the script or switch to a checksum-verified package instead of piping remote downloads to a shell.";
        waive = `Only waive in ${WAIVER_FILE} (match: "${match}", expires <= 180 days) if this is non-executable documentation or an archived reference.`;
        ignore = "Do not ignore in active scripts; only leave unwaived if it cannot execute during install, build, or test.";
        break;
      case "destructive":
        recommended = "ignore";
        fix = "Guard destructive scripts behind an explicit confirmation flag or local-only env check so agents cannot wipe shared state.";
        waive = `Commit a waiver in ${WAIVER_FILE} (match: "${match}", expires <= 180 days) once confirmed scoped to local ephemeral data.`;
        ignore = "Safe to ignore if the script only cleans local build output or ephemeral dev data and is never run by default tests.";
        break;
      case "deploy_publish":
        recommended = "ignore";
        fix = "Ensure deploy/publish scripts fail closed without explicit CI credentials and never run during install, build, or test.";
        waive = `Commit a waiver in ${WAIVER_FILE} (match: "${match}", expires <= 180 days) once confirmed gated by CI-only tokens.`;
        ignore = "Safe to ignore when the script is manual/CI-only and no deploy credentials exist in agent environments.";
        break;
      case "credential_needed":
        recommended = "fix";
        fix = "Provide a local fake, test double, or sandbox default so normal commands and tests never require production credentials.";
        waive = `Commit a waiver in ${WAIVER_FILE} (match: "${match}", expires <= 180 days) if the credential is strictly for an optional non-default workflow.`;
        ignore = "Only ignore when the script is an opt-in integration workflow outside normal agent development.";
        break;
      case "elevated":
        recommended = "fix";
        fix = "Remove sudo/root commands from repo setup scripts or bake system dependencies into the container image.";
        waive = `Commit a waiver in ${WAIVER_FILE} (match: "${match}", expires <= 180 days) if root setup is restricted to a dedicated VM bootstrap script.`;
        ignore = "Only ignore if the elevated step is unused by agent setup and never invoked by install or test commands.";
        break;
      case "host_mode":
        recommended = "fix";
        fix = "Rerun the audit in a container (Docker) or on a disposable cloud VM so repo code is isolated from your local machine.";
        waive = "Not waivable as a repo finding; clears automatically on the next clean-container or disposable-VM audit.";
        ignore = "Acceptable only for quick local diagnostics on trusted repos; never rely on host mode for Level 2 sign-off.";
        break;
      default: {
        const never: never = s.kind;
        throw new Error(`unknown safety finding kind ${String(never)}`);
      }
    }
    return { findingId: s.id, subject, kind: s.kind, detail: s.detail, recommended, fix, waive, ignore };
  });
}

// Extracts flaky test rerun evidence from full (including superseded) evidence rows and held-out tasks.
export function flakyReportOf(audit: Audit): FlakyReport | null {
  const items: FlakySignalItem[] = [];
  const seen = new Set<string>();
  const push = (item: FlakySignalItem) => {
    const key = `${item.component}|${item.command ?? ""}|${item.detail}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };
  const byId = new Map(audit.evidence.map((e) => [e.id, e]));
  for (const e of audit.evidence) {
    const comp = e.component && e.component !== "*" ? e.component : "repo";
    if (/\bflaky\b/i.test(e.summary)) {
      push({ component: comp, command: e.command ?? null, detail: e.summary, evidence: [e.id] });
      continue;
    }
    if (e.kind === "test" && e.supersededBy && e.result !== "pass" && e.result !== "not_run" && !blockedBy(e)) {
      const next = byId.get(e.supersededBy);
      if (next && next.result === "pass" && Boolean(next.network) === Boolean(e.network)) {
        push({
          component: comp,
          command: e.command ?? next.command ?? null,
          detail: `${e.command ?? "test"} failed first (${e.id}) and passed on rerun (${next.id}) under the same network setting`,
          evidence: [e.id, next.id],
        });
      }
    }
  }
  for (const comp of audit.heldOut?.components ?? []) {
    const flakyTasks = comp.tasks.filter((t) => t.result === "flaky");
    for (const t of flakyTasks) {
      push({
        component: comp.component,
        command: null,
        detail: `held-out task ${t.commit.slice(0, 7)} (${t.subject}): ${t.reason}`,
        evidence: [],
      });
    }
  }
  if (items.length === 0) return null;
  const comps = [...new Set(items.map((x) => x.component))];
  return {
    detected: true,
    summary: `${items.length} flaky test ${items.length === 1 ? "rerun" : "reruns"} observed in ${list(comps)}`,
    items,
  };
}

function signalsWithFlaky(base: Signal[], rawAudit: Audit, flaky: FlakyReport | null): Signal[] {
  const out = base.filter((s) => s.id !== "flaky_tests");
  if (flaky?.detected) {
    const detail = `${flaky.summary}: ${flaky.items.slice(0, 3).map((x) => `${x.component}: ${x.detail}`).join("; ")}${flaky.items.length > 3 ? `; and ${flaky.items.length - 3} more` : ""}`;
    out.push({ id: "flaky_tests", label: "Flaky test reruns", found: true, detail });
  } else if (base.length > 0 && rawAudit.evidence.some((e) => e.kind === "test" && e.result !== "not_run")) {
    out.push({ id: "flaky_tests", label: "Flaky test reruns", found: false, detail: "no flaky test reruns observed during this audit" });
  }
  return out;
}
