import { foreignLockfileOf } from "./languages/index.ts";
import { componentLevel } from "./levels.ts";
import type { CalibratedFaultEstimate } from "./mutate.ts";
import { describeRate, rate, windowLabel } from "./outcomes.ts";
import type { Rubric, RubricTemplate } from "./rubric.ts";
import { provingPlace } from "./rubric.ts";
import type { CompStates } from "./score.ts";
import { commandsFor, gatingInstruction, heldForReview } from "./score.ts";
import { removalAdvice } from "./secrets.ts";
import type { Audit, CondId, CondState, Component, Effort, Evidence, Fix, Level, OutcomeStats, OutcomesSnapshot, RiskLevel, Roadmap, RoadmapItem, RoadmapRisk, RoadmapStatus, SafetyFinding, Watch } from "./types.ts";
import { fill, nowIso, pinAdvice } from "./util.ts";
import { verdictOf } from "./verdict.ts";
import { serviceLabel } from "./diagnose.ts";

type StateMap = Partial<Record<CondId, CondState>>;

export interface RoadmapContext {
  audit: Audit;
  rubric: Rubric;
  components: Component[];
  states: Map<string, CompStates>;
  active: Set<string>;
  outcomes: OutcomesSnapshot | null;
  // With no real results, fixes can't be planned; the decisions still stand.
  decisionsOnly?: boolean;
  // Owner declared in committed .agent-readiness/policy.json (fallback when roadmap.owner is unset).
  policyOwner?: string | null;
  // Computed standard + outcome levels (0..4) per component, when available.
  computedLevels?: Map<string, Level>;
}

interface Candidate {
  id: string;
  template: string;
  kind: RoadmapItem["kind"];
  component: string;
  fixes: Fix[];
  vars: Record<string, string | number>;
  evidence: string[];
  title?: string;
  why?: string;
}

const EFFORT_ORDER: Record<Effort, number> = { small: 0, medium: 1, large: 2 };

const REVIEW_CAPACITY_TEMPLATE: RubricTemplate = {
  title: "Adopt reviewer proof artifacts to relieve Level 4 review bottlenecks",
  effort: "small",
  size: "Small: PR proof skills and verify-<app> feature maps",
  ownerRole: "Engineering lead",
  why: "Level 4 review-capacity telemetry tripped ({detail}). Attaching compact runtime proof artifacts compresses human review time.",
  doneWhen: "A new audit measures merge latency ratio <= 1.5x and PR backlog ratio <= 1.5x under Level 4 outcomes.",
  steps: [
    {
      title: "Attach reviewer proof artifacts on agent PRs",
      detail: "Use companion proof skills (`walkthrough-artifacts`, `control-ui`, `control-cli`) so agent PRs include concise screenshots, recordings, DOM/ARIA snapshots, or terminal transcripts proving the change works.",
    },
    {
      title: "Add or expand verify-<app> feature maps",
      detail: "Document key user journeys under `.cursor/skills/verify-<app>/features/*.md` so agents drive the exact affected flows offline before opening a PR.",
    },
    {
      title: "Re-measure review capacity",
      detail: "Run `readiness outcomes` in the next window and confirm merge latency and PR backlog return within 1.5x.",
    },
  ],
};

export function trippedReviewCapacityDetail(audit: Audit, active?: ReadonlySet<string>): string | null {
  const map = audit.level4Outcomes;
  if (!map) return null;
  const keys = active && active.size > 0 ? [...new Set([...active, "*"])] : Object.keys(map);
  const reasons: string[] = [];
  for (const key of keys) {
    const rec = map[key];
    const rc = rec?.reviewCapacity;
    if (!rc || rc.met) continue;
    for (const r of rc.reasons ?? []) {
      if (!reasons.includes(r)) reasons.push(r);
    }
    if ((rc.reasons ?? []).length === 0) {
      if (typeof rc.latencyRatio === "number" && rc.latencyRatio > (rc.maxLatencyRatio ?? 1.5)) {
        reasons.push(`merge latency ratio ${rc.latencyRatio}x exceeds ${rc.maxLatencyRatio ?? 1.5}x`);
      }
      if (typeof rc.backlogRatio === "number" && rc.backlogRatio > (rc.maxBacklogRatio ?? 1.5)) {
        reasons.push(`PR backlog ratio ${rc.backlogRatio}x exceeds ${rc.maxBacklogRatio ?? 1.5}x`);
      }
      if (typeof rc.staleOpenRate === "number" && rc.staleOpenRate > (rc.maxStaleOpenRate ?? 0.15)) {
        reasons.push(`stale open PR share ${Math.round(rc.staleOpenRate * 100)}% exceeds ${Math.round((rc.maxStaleOpenRate ?? 0.15) * 100)}%`);
      }
      if (reasons.length === 0) reasons.push("Level 4 review-capacity guard was not met");
    }
  }
  return reasons.length > 0 ? reasons.join("; ") : null;
}

function stateMaps(ctx: RoadmapContext): Map<string, StateMap> {
  const out = new Map<string, StateMap>();
  for (const [id, detail] of ctx.states) {
    const m: StateMap = {};
    for (const [k, v] of Object.entries(detail)) m[k as CondId] = v.state;
    out.set(id, m);
  }
  return out;
}

// Every condition the item fixes is met in every component it targets; a component the scan no
// longer finds has nothing left to fix.
function fixesMet(item: RoadmapItem, real: Map<string, StateMap>): boolean {
  return item.fixes.every((f) => (f.component === "*" ? [...real.keys()] : [f.component]).every((id) => !real.has(id) || real.get(id)![f.condition] === "met"));
}

// The safety items all fix the one repo-wide safety condition, so each is also done once the safety
// check ran and no blocking finding of its own kinds is left, while another kind keeps safety unmet.
const SAFETY_KINDS: Record<string, SafetyFinding["kind"][]> = { "safety:secret": ["secret"], "safety:hook": ["network_piped"], "safety:credential": ["credential_needed"] };

function ownSafetyFixed(item: RoadmapItem, audit: Audit, real: Map<string, StateMap>): boolean {
  if (item.template === "safety:review") {
    const measured = real.size > 0 && [...real.values()].every((m) => m.safety === "met" || m.safety === "not_met");
    return measured && heldForReview(audit).length === 0;
  }
  const kinds = SAFETY_KINDS[item.template];
  if (!kinds || real.size === 0) return false;
  const measured = [...real.values()].every((m) => m.safety === "met" || m.safety === "not_met");
  return measured && !audit.safety.some((s) => s.blocking && kinds.includes(s.kind));
}

function standardLevels(rubric: Rubric, maps: Map<string, StateMap>, audit?: Audit, components?: Component[]): Map<string, Level> {
  const out = new Map<string, Level>();
  for (const [id, m] of maps) {
    const archetype = audit?.archetypes?.[id]?.archetype ?? components?.find((c) => c.id === id)?.archetype;
    out.set(id, componentLevel(rubric, m, undefined, { archetype }).level);
  }
  return out;
}

function neededConds(rubric: Rubric, level: Level): CondId[] {
  if (level === 0) return rubric.level1;
  if (level === 1) return rubric.level2;
  if (level === 2) return rubric.level3Conditions ?? [];
  if (level === 3) return rubric.level4Conditions ?? [];
  return [];
}

function evidenceById(audit: Audit, ids: string[]): Audit["evidence"] {
  const set = new Set(ids);
  return audit.evidence.filter((e) => set.has(e.id));
}

function latestEvidence(audit: Audit, pred: (e: Audit["evidence"][number]) => boolean) {
  const hits = audit.evidence.filter(pred);
  return hits[hits.length - 1];
}

export function candidates(ctx: RoadmapContext): Candidate[] {
  const { audit, rubric } = ctx;
  const out: Candidate[] = [];
  const assessed = ctx.components.filter((c) => c.assessed);
  const goalNeedsFaults = rubric.level2.includes("faults");
  const anyRepo = assessed[0] ? ctx.states.get(assessed[0].id) : undefined;
  const credentialComps: string[] = [];
  const faulted = (e: Evidence | undefined): e is Evidence => e !== undefined && verdictOf(e, rubric) === "repo_fault";
  // The repo-wide install step is credited only to the components whose own install failed.
  const failedInstall = assessed.filter((c) => ctx.states.get(c.id)?.["clean.install"].state === "not_met");
  if (failedInstall.length) {
    const ev = latestEvidence(audit, (e) => e.kind === "install" && faulted(e)) ?? latestEvidence(audit, (e) => e.kind === "install");
    out.push({ id: "clean.install:repo", template: "clean.install", kind: "fix", component: "*", fixes: failedInstall.map((c) => ({ condition: "clean.install" as CondId, component: c.id })), vars: { component: failedInstall.length === assessed.length ? "the repo" : failedInstall.map((c) => c.id).join(", "), diagnosis: ev?.diagnosis?.detail ?? ev?.summary ?? "the install failed" }, evidence: ev ? [ev.id] : [] });
  }
  // A component's commands include the repo-wide ones, and a replay result outranks a host run.
  const replayed = (e: { where: string }) => e.where === "container" || e.where === "fresh_copy" || e.where === "disposable_vm";
  const resultOf = (contractId: string) => latestEvidence(audit, (e) => e.contractId === contractId && replayed(e)) ?? latestEvidence(audit, (e) => e.contractId === contractId);
  // A failing repo-wide lint, type-check or build is one fix for the repo, not one per component,
  // for the components it stands in for: those with no command of that kind of their own.
  const repoWide = audit.contract.filter((k) => k.component === "*" && ["build", "lint", "typecheck"].includes(k.kind) && faulted(resultOf(k.id)));
  const heldByRepoWide = assessed.filter((c) => ctx.states.get(c.id)?.commands.state === "not_met" && repoWide.some((k) => commandsFor(audit.contract, c.id, k.kind, c.language).includes(k)));
  if (repoWide.length && heldByRepoWide.length) {
    const ev = resultOf(repoWide[0].id);
    out.push({ id: "commands:repo", template: "commands", kind: "fix", component: "*", fixes: heldByRepoWide.map((c) => ({ condition: "commands" as CondId, component: c.id })), vars: { component: "the repo", kinds: [...new Set(repoWide.map((k) => k.kind))].join(" and "), diagnosis: ev?.diagnosis?.detail ?? "the command fails" }, evidence: ev ? [ev.id] : [] });
  }
  for (const c of assessed) {
    const s = ctx.states.get(c.id)!;
    const mine = (component: string | undefined) => component === c.id || component === "*";
    if (s["clean.build"].state === "not_met" && s["clean.install"].state !== "not_met") {
      const ev = latestEvidence(audit, (e) => e.kind === "build" && mine(e.component) && faulted(e)) ?? latestEvidence(audit, (e) => e.kind === "build" && mine(e.component));
      out.push({ id: `clean.build:${c.id}`, template: "clean.build", kind: "fix", component: c.id, fixes: [{ condition: "clean.build", component: c.id }], vars: { component: c.id, diagnosis: ev?.diagnosis?.detail ?? "the build failed" }, evidence: ev ? [ev.id] : [] });
    }
    const failedKinds = ["build", "lint", "typecheck", "test"]
      .flatMap((kind) => commandsFor(audit.contract, c.id, kind, c.language))
      .filter((k) => faulted(resultOf(k.id)))
      .map((k) => k.kind);
    if (s["clean.test"].state === "not_met" && s["clean.install"].state !== "not_met") {
      const ev = latestEvidence(audit, (e) => e.kind === "test" && mine(e.component) && faulted(e) && replayed(e));
      const d = ev?.diagnosis;
      const missing = commandsFor(audit.contract, c.id, "test", c.language).length === 0;
      const template = missing ? "clean.test:missing" : d?.cause === "service" ? "clean.test:service" : d?.cause === "credential" ? "clean.test:credential" : "clean.test";
      const fixes: Fix[] = [{ condition: "clean.test", component: c.id }];
      if (failedKinds.filter((k) => k !== "test").length === 0) fixes.push({ condition: "commands", component: c.id });
      if (template === "clean.test:credential") credentialComps.push(c.id);
      const port = d?.cause === "service" ? d.detail.match(/port (\d+)/)?.[1] : undefined;
      const service = d?.cause === "service" ? serviceLabel(d, (p) => `the service the tests expect on port ${p}`) : (d?.service ?? "");
      const diagnosis = port ? "the connection was refused" : (d?.detail ?? s["clean.test"].reason);
      out.push({ id: `clean.test:${c.id}`, template, kind: "fix", component: c.id, fixes, vars: { component: c.id, service, diagnosis }, evidence: ev ? [ev.id] : s["clean.test"].evidence });
    }
    // Repo-wide lint, type-check and build failures are the commands:repo item above.
    const ownFailed = ["build", "lint", "typecheck", "test"].flatMap((kind) => commandsFor(audit.contract, c.id, kind, c.language)).filter((k) => (k.component === c.id || k.kind === "test") && faulted(resultOf(k.id))).map((k) => k.kind);
    const otherKinds = ownFailed.filter((k) => k !== "test" || s["clean.test"].state !== "not_met");
    if (s.commands.state === "not_met" && otherKinds.length > 0) {
      const ev = latestEvidence(audit, (e) => mine(e.component) && faulted(e) && e.contractId !== undefined && e.kind !== undefined && otherKinds.includes(e.kind));
      out.push({ id: `commands:${c.id}`, template: "commands", kind: "fix", component: c.id, fixes: [{ condition: "commands", component: c.id }], vars: { component: c.id, kinds: otherKinds.join(" and "), diagnosis: ev?.diagnosis?.detail ?? s.commands.reason }, evidence: ev ? [ev.id] : [] });
    }
    // A type-check that passed with the planted type error in place.
    const canary = latestEvidence(audit, (e) => e.canary?.kind === "typecheck" && e.component === c.id);
    if (rubric.templates["commands:canary"] && s.commands.state === "not_met" && faulted(canary) && canary.canary?.file && s.commands.evidence.includes(canary.id)) {
      out.push({ id: `commands:canary:${c.id}`, template: "commands:canary", kind: "fix", component: c.id, fixes: [{ condition: "commands", component: c.id }], vars: { component: c.id, file: canary.canary.file, canary: canary.canary.line ?? "", command: canary.command ?? "the type-check", cwd: !canary.cwd || canary.cwd === "." ? "the repo root" : `\`${canary.cwd}\`` }, evidence: [canary.id] });
    }
    const lintCanary = latestEvidence(audit, (e) => e.canary?.kind === "lint" && e.component === c.id);
    if (rubric.templates["commands:lint_canary"] && s.commands.state === "not_met" && faulted(lintCanary) && lintCanary.canary?.file && s.commands.evidence.includes(lintCanary.id)) {
      out.push({ id: `commands:lint_canary:${c.id}`, template: "commands:lint_canary", kind: "fix", component: c.id, fixes: [{ condition: "commands", component: c.id }], vars: { component: c.id, file: lintCanary.canary.file, command: lintCanary.command ?? "the lint command", cwd: !lintCanary.cwd || lintCanary.cwd === "." ? "the repo root" : `\`${lintCanary.cwd}\`` }, evidence: [lintCanary.id] });
    }
    if (rubric.templates["clean.offline"] && s["clean.offline"].state === "not_met") {
      const offline = evidenceById(audit, s["clean.offline"].evidence);
      const first = offline.find((e) => e.network !== "on" && e.result === "fail");
      out.push({ id: `clean.offline:${c.id}`, template: "clean.offline", kind: "fix", component: c.id, fixes: [{ condition: "clean.offline", component: c.id }], vars: { component: c.id, diagnosis: first?.diagnosis?.detail ?? s["clean.offline"].reason }, evidence: s["clean.offline"].evidence });
    }
    for (const sc of ["service.emulated_deps", "service.offline_stubs", "service.boot_smoke", "service.migrations_and_contracts"] as const) {
      if (rubric.templates[sc] && s[sc]?.state === "not_met") {
        out.push({ id: `${sc}:${c.id}`, template: sc, kind: "fix", component: c.id, fixes: [{ condition: sc, component: c.id }], vars: { component: c.id, diagnosis: s[sc].reason }, evidence: s[sc].evidence });
      }
    }
    for (const l3c of ["held_out", "api.external_fidelity", "api.breaking_diff"] as const) {
      if (rubric.templates[l3c] && rubric.level3Conditions?.includes(l3c) && s[l3c]?.state === "not_met") {
        out.push({ id: `${l3c}:${c.id}`, template: l3c, kind: "fix", component: c.id, fixes: [{ condition: l3c, component: c.id }], vars: { component: c.id, diagnosis: s[l3c].reason }, evidence: s[l3c].evidence });
      }
    }
    const fallbackLocation = !c.path || c.path === "." ? (assessed.length > 1 ? `${c.id} (the repo root)` : "the repo root") : c.path;
    if (goalNeedsFaults && s.faults.state === "not_met") {
      const mine = audit.mutants.filter((m) => m.component === c.id && (m.result === "caught" || m.result === "survived"));
      const est = latestEvidence(audit, (e) => e.condition === "faults" && e.component === c.id)?.estimate as CalibratedFaultEstimate | undefined;
      const persistentFiles = (est?.persistentMissed ?? []).map((p) => p.file);
      const files = [...new Set([...audit.mutants.filter((m) => m.component === c.id && m.result === "survived").map((m) => m.file), ...persistentFiles])].filter((f): f is string => Boolean(f));
      out.push({ id: `faults:${c.id}`, template: "faults", kind: "fix", component: c.id, fixes: [{ condition: "faults", component: c.id }], vars: { component: c.id, planted: mine.length, caught: mine.filter((m) => m.result === "caught").length, files: files.join(", ") || fallbackLocation }, evidence: s.faults.evidence });
    }
    if (goalNeedsFaults && s.faults.state === "unknown" && s["clean.test"].state === "not_met") {
      out.push({
        id: `faults:${c.id}`,
        template: "faults",
        kind: "fix",
        component: c.id,
        fixes: [{ condition: "faults", component: c.id }],
        vars: { component: c.id, planted: 0, caught: 0, files: fallbackLocation },
        evidence: [],
        title: `Check ${c.id}'s tests with planted faults`,
        why: `Planted-fault verification for ${c.id} has not run yet because its tests must pass cleanly first.`,
      });
    } else if (goalNeedsFaults && s.faults.state === "unknown" && rubric.level1.every((cond) => s[cond]?.state === "met")) {
      // The tests passed, yet the fault check decided nothing (no place to plant one in files the
      // tests import, too few clear results, a flaky second run): Level 2 waits on it, so the
      // roadmap says why rather than leaving a cap with no step.
      const mine = audit.mutants.filter((m) => m.component === c.id && (m.result === "caught" || m.result === "survived"));
      out.push({ id: `faults:${c.id}`, template: "faults", kind: "fix", component: c.id, fixes: [{ condition: "faults", component: c.id }], vars: { component: c.id, planted: mine.length, caught: mine.filter((m) => m.result === "caught").length, files: fallbackLocation }, evidence: s.faults.evidence, title: `Let planted faults decide ${c.id}'s tests`, why: `The planted-fault check that Level 2 needs decided nothing for ${c.id}: ${s.faults.reason.replace(/\.$/, "")}.` });
    }
  }
  if (anyRepo?.instructions.state === "not_met") {
    const failed = audit.instructions.filter((i) => i.result === "fail" && gatingInstruction(rubric, i));
    const files = [...new Set(failed.map((i) => i.source))];
    const itemList = failed.map((i) => `\`${i.source}:${i.line}\` \`${i.text}\`: ${i.reason ?? i.staticReason ?? "fails"}`).join("; ");
    const diag = failed.slice(0, 2).map((i) => `${i.text} (${i.reason ?? i.staticReason})`).join(", ");
    out.push({ id: "instructions:repo", template: "instructions", kind: "fix", component: "*", fixes: [{ condition: "instructions", component: "*" }], vars: { failedCount: failed.length, fileCount: files.length, diagnosis: diag, itemList }, evidence: failed.map((i) => i.evidenceId).filter((x): x is string => Boolean(x)) });
  }
  if (anyRepo?.safety.state === "not_met") {
    const blocking = audit.safety.filter((s) => s.blocking);
    const secrets = blocking.filter((s) => s.kind === "secret");
    if (secrets.length) out.push({ id: "safety:secret", template: "safety:secret", kind: "fix", component: "*", fixes: [{ condition: "safety", component: "*" }], vars: { count: secrets.length, fileCount: new Set(secrets.map((s) => s.file)).size, types: [...new Set(secrets.map((s) => s.detail))].join(", "), removal: removalAdvice([...new Set(secrets.map((s) => s.file))]) }, evidence: [] });
    const hooks = blocking.filter((s) => s.kind === "network_piped");
    if (hooks.length) out.push({ id: "safety:hook", template: "safety:hook", kind: "fix", component: "*", fixes: [{ condition: "safety", component: "*" }], vars: { detail: hooks.map((h) => `${h.file} ${h.detail}`).join("; ") }, evidence: [] });
    const creds = blocking.filter((s) => s.kind === "credential_needed");
    const held = heldForReview(audit);
    if (held.length && rubric.templates["safety:review"]) {
      const itemList = held.map((h) => `\`${h.file}:${h.line}\`${h.name ? ` \`${h.name}\`` : ""}`).join("; ");
      out.push({ id: "safety:review", template: "safety:review", kind: "fix", component: "*", fixes: [{ condition: "safety", component: "*" }], vars: { count: held.length, fileCount: new Set(held.map((h) => h.file)).size, itemList }, evidence: [] });
    }
    if (creds.length) {
      const withTestItem = out.filter((x) => x.template === "clean.test:credential");
      if (withTestItem.length) for (const x of withTestItem) x.fixes.push({ condition: "safety", component: "*" });
      else out.push({ id: "safety:credential", template: "safety:credential", kind: "fix", component: "*", fixes: [{ condition: "safety", component: "*" }], vars: { detail: creds.map((c) => c.detail).join("; ") }, evidence: [] });
    }
  }
  if (anyRepo?.toolchain.state === "not_met" && audit.profile) {
    const missing = audit.profile.toolchain.missing;
    const advice = [...new Set(missing.map(pinAdvice))].join("; ");
    const missingText = missing.length > 6 ? `${missing.slice(0, 5).join(", ")} and ${missing.length - 5} more` : missing.join(" and ");
    out.push({ id: "toolchain:repo", template: "toolchain", kind: "fix", component: "*", fixes: [{ condition: "toolchain", component: "*" }], vars: { missing: missingText, advice }, evidence: [] });
  }
  const unlocked = assessed.filter((c) => ctx.states.get(c.id)?.lockfile.state === "not_met");
  if (unlocked.length && audit.profile) {
    const lockAdvice = (pm: string | null | undefined) => (pm === "pip" ? "pin exact versions in `requirements.txt`, or move to `uv` with a committed `uv.lock`" : `commit the ${pm ?? "package manager"} lockfile and install with a frozen install`);
    const lock = (c: (typeof assessed)[number]) => ctx.states.get(c.id)!.lockfile;
    // Every component failing for one reason is one fix for the repo, as before the condition was per component.
    if (unlocked.length === assessed.length && new Set(unlocked.map((c) => lock(c).reason)).size === 1) {
      const first = lock(unlocked[0]);
      out.push({ id: "lockfile:repo", template: "lockfile", kind: "fix", component: "*", fixes: [{ condition: "lockfile", component: "*" }], vars: { diagnosis: first.reason, advice: lockAdvice(audit.profile.packageManager) }, evidence: [...new Set(unlocked.flatMap((c) => lock(c).evidence))] });
    } else {
      for (const c of unlocked) {
        out.push({ id: `lockfile:${c.id}`, template: "lockfile", kind: "fix", component: c.id, fixes: [{ condition: "lockfile", component: c.id }], vars: { diagnosis: lock(c).reason, advice: lockAdvice(c.packageManager ?? audit.profile.packageManager) }, evidence: lock(c).evidence, title: `Make ${c.id}'s install reproducible from a lockfile` });
      }
    }
  }
  for (const rc of ["safety.blast_radius", "ci_at_head", "revert_rate"] as const) {
    if (rubric.templates[rc] && rubric.level3Conditions?.includes(rc) && anyRepo?.[rc]?.state === "not_met") {
      out.push({ id: `${rc}:repo`, template: rc, kind: "fix", component: "*", fixes: [{ condition: rc, component: "*" }], vars: { diagnosis: anyRepo[rc].reason }, evidence: anyRepo[rc].evidence });
    }
  }
  if (rubric.templates.isolation && rubric.level4Conditions?.includes("isolation") && anyRepo?.isolation?.state === "not_met") {
    out.push({ id: "isolation:repo", template: "isolation", kind: "fix", component: "*", fixes: [{ condition: "isolation", component: "*" }], vars: { diagnosis: anyRepo.isolation.reason }, evidence: anyRepo.isolation.evidence });
  }
  return out;
}

function statsFor(o: OutcomesSnapshot | null, scope: string): OutcomeStats | null {
  if (!o) return null;
  return scope === "repo" ? o.agent : o.byComponent[scope] ?? null;
}

export function watchFor(metric: string, scope: string, o: OutcomesSnapshot | null, rubric: Rubric, pattern?: string): Watch {
  const s = statsFor(o, scope);
  if (!o || !s) return { metric: pattern ? `${metric}:${pattern}` : metric, scope, baseline: "not measured (outcomes need the external-systems tier)", n: null, window: null };
  const w = windowLabel(o);
  let r;
  if (metric === "reverted" && s.revertKnown === undefined) return { metric, scope, baseline: `not measured (${o.reverts?.unavailable ?? "this rubric doesn't look for reverts"})`, n: null, window: null };
  if (metric === "reverted") r = rate(s.reverted ?? 0, s.revertKnown ?? 0, rubric, w);
  else if (metric === "first_time_ci_pass") r = rate(s.firstTimeCiPass, s.firstTimeCiKnown, rubric, w);
  else if (metric === "changes_requested") r = rate(s.changesRequested, s.opened, rubric, w);
  else if (metric === "prs_adding_path") r = rate(s.addingPaths[pattern ?? ""] ?? 0, s.opened, rubric, w);
  else r = rate(s.merged, s.opened, rubric, w);
  return { metric: pattern ? `${metric}:${pattern}` : metric, scope, baseline: describeRate(r), n: r.n, window: w };
}

function expectedFor(c: Candidate, ctx: RoadmapContext): RoadmapItem["expected"] {
  const { rubric, outcomes, audit } = ctx;
  const scope = c.component === "*" ? "repo" : c.component;
  if (c.template === "clean.offline") return { outcome: `${scope === "repo" ? "The repo" : scope}'s tests give agents the same result in a sandbox without internet as in CI, so a red run means a wrong change, not an unreachable host.`, watch: watchFor("first_time_ci_pass", scope, outcomes, rubric) };
  if (c.template.startsWith("clean.") || c.template.startsWith("commands")) {
    return { outcome: `Agents can run ${scope === "repo" ? "the repo" : scope}'s checks before they push, so fewer agent PRs fail CI the first time.`, watch: watchFor("first_time_ci_pass", scope, outcomes, rubric) };
  }
  if (c.template === "faults") return { outcome: `Changes in ${scope} get a real pass-or-fail signal, so reviewers catch less by hand.`, watch: watchFor("changes_requested", scope, outcomes, rubric) };
  if (c.template === "instructions") {
    const wrongPm = audit.instructions.find((i) => i.result === "fail" && /^uses (npm|pnpm|yarn),/.test(i.reason ?? ""));
    const pm = wrongPm?.reason?.match(/^uses (\w+)/)?.[1];
    const lock = pm ? foreignLockfileOf(pm) : undefined;
    if (lock) return { outcome: `Agents stop following stale steps, such as running ${pm} in a repo that doesn't use it.`, watch: watchFor("prs_adding_path", "repo", outcomes, rubric, lock) };
    return { outcome: "Agents stop following stale steps.", watch: watchFor("changes_requested", "repo", outcomes, rubric) };
  }
  if (c.template.startsWith("service.")) return { outcome: `Agents can boot, emulate, and verify ${scope} locally offline without hitting external infrastructure.`, watch: watchFor("first_time_ci_pass", scope, outcomes, rubric) };
  if (c.template === "held_out") return { outcome: `Existing tests in ${scope} catch real-change regressions even when a PR's own new tests are held back.`, watch: watchFor("reverted", scope, outcomes, rubric) };
  if (c.template === "api.external_fidelity") return { outcome: `Local stubs for external APIs in ${scope} stay aligned with pinned upstream contracts so schema drift is caught before merge.`, watch: watchFor("first_time_ci_pass", scope, outcomes, rubric) };
  if (c.template === "api.breaking_diff") return { outcome: `Exposed APIs in ${scope} evolve without breaking downstream consumers.`, watch: watchFor("changes_requested", scope, outcomes, rubric) };
  if (c.template === "safety.blast_radius") return { outcome: "Branch protection, CODEOWNERS, and minimal CI permissions bound the blast radius of delegated agent PRs.", watch: watchFor("reverted", "repo", outcomes, rubric) };
  if (c.template === "ci_at_head") return { outcome: "Local checks agree with GitHub CI at HEAD, so agents can trust local verification before opening PRs.", watch: watchFor("first_time_ci_pass", "repo", outcomes, rubric) };
  if (c.template === "revert_rate") return { outcome: "Merged agent PRs stay within the 5% 14-day revert-rate ceiling.", watch: watchFor("reverted", "repo", outcomes, rubric) };
  if (c.template === "isolation") return { outcome: "Concurrent agent worktrees run without colliding on fixed ports or shared paths.", watch: watchFor("first_time_ci_pass", "repo", outcomes, rubric) };
  if (c.template.startsWith("safety")) return { outcome: "Agents can do normal work without production access.", watch: watchFor("first_time_ci_pass", "repo", outcomes, rubric) };
  if (c.template === "toolchain" || c.template === "lockfile") return { outcome: "Agents, CI and laptops build with the same versions, preventing environment-only CI failures.", watch: watchFor("first_time_ci_pass", "repo", outcomes, rubric) };
  if (c.template === "delegate") return { outcome: `The next report has real agent PR numbers for ${scope}, which Level 3 is measured on.`, watch: watchFor("merged", scope, outcomes, rubric) };
  if (c.template === "drive") return { outcome: `Agents can show a change working in the running ${scope}, not only in its tests, so fewer merged agent PRs need reverting.`, watch: watchFor("reverted", scope, outcomes, rubric) };
  if (c.template === "review_capacity") return { outcome: "Human review latency and open PR backlog return within the 1.5x Level 4 review-capacity guard as agent PR volume scales.", watch: watchFor("merged", "repo", outcomes, rubric) };
  if (c.template === "targets") return { outcome: "Each report shows how far agent PRs are from Level 3.", watch: watchFor("merged", "repo", outcomes, rubric) };
  return { outcome: "Approvals and targets have a named owner.", watch: watchFor("merged", "repo", outcomes, rubric) };
}

function flipFor(item: RoadmapItem, open: RoadmapItem[], maps: Map<string, StateMap>): Map<string, StateMap> {
  const out = new Map<string, StateMap>();
  for (const [id, m] of maps) out.set(id, { ...m });
  for (const f of item.fixes) {
    const others = open.filter((o) => o.id !== item.id && o.fixes.some((x) => x.condition === f.condition && (x.component === f.component || x.component === "*" || f.component === "*")));
    if (others.length > 0) continue;
    for (const [id, m] of out) if (f.component === "*" || f.component === id) m[f.condition] = "met";
  }
  return out;
}

function sharesOf(ctx: RoadmapContext): Map<string, number> {
  return new Map(ctx.components.map((c) => [c.id, c.changeShare]));
}

function unlocksText(before: Map<string, Level>, after: Map<string, Level>, unproven: Set<string> = new Set(), place = "a clean container"): string {
  const rose = [...after.entries()].filter(([id, l]) => l > (before.get(id) ?? 0));
  return rose.map(([id, l]) => `${id} to Level ${l}${unproven.has(id) ? ` once Level 1 is proven in ${place}` : ""}`).join(", ");
}

// A component held at Level 0 only by limits of this machine is planned as if Level 1 held, so
// work that doesn't depend on the machine, such as a test gap, can start now.
function planningMaps(rubric: Rubric, maps: Map<string, StateMap>): { maps: Map<string, StateMap>; unproven: Set<string> } {
  const out = new Map<string, StateMap>();
  const unproven = new Set<string>();
  for (const [id, m] of maps) {
    const unmet = rubric.level1.filter((c) => m[c] !== "met");
    if (unmet.length > 0 && unmet.every((c) => m[c] === "blocked")) {
      unproven.add(id);
      // Any Level 2 condition that is also blocked on this machine (such as clean.offline, lockfile,
      // or service.* behind a missing container) doesn't stop non-machine gaps from unlocking Level 2
      // once Level 1 is proven in a clean container or disposable VM.
      const follows = rubric.level2.filter((c) => m[c] === "blocked");
      out.set(id, { ...m, ...Object.fromEntries([...unmet, ...follows].map((c) => [c, "met"])) });
    } else out.set(id, m);
  }
  return { maps: out, unproven };
}

function fixSingularUnits(s: string): string {
  return s
    .replace(/\b1 instruction files\b/g, "1 instruction file")
    .replace(/\b1 values\b/g, "1 value")
    .replace(/\b1 files\b/g, "1 file");
}

function fromTemplate(t: RubricTemplate, vars: Record<string, string | number>) {
  return {
    title: fill(t.title, vars),
    why: fill(t.why, vars),
    doneWhen: fill(t.doneWhen, vars),
    size: fixSingularUnits(fill(t.size, vars)),
    decision: t.decision ? fill(t.decision, vars) : null,
    steps: t.steps.map((s) => ({ title: fill(s.title, vars), detail: fill(s.detail, vars) })),
  };
}

function languageTestRunnerExample(lang: string | undefined): string | null {
  if (lang === "js" || lang === "ts") return "For example `node --test`, Vitest, or Jest, added as the `test` script.";
  if (lang === "py") return "For example `pytest` or `unittest`, wired into the repo's test command.";
  if (lang === "go") return "For example `go test ./...`.";
  if (lang === "rust") return "For example `cargo test`.";
  if (lang === "ruby") return "For example RSpec or Minitest.";
  if (lang === "php") return "For example PHPUnit or Pest.";
  if (lang === "java" || lang === "kotlin") return "For example JUnit via Gradle or Maven.";
  if (lang === "csharp") return "For example xUnit or NUnit via `dotnet test`.";
  return null;
}

// The rubric's templates say a step failed "in a clean container"; when the evidence behind it ran
// in a fresh copy on the host, the text says where it really ran. Also tailor language-generic
// test-runner examples to the component's actual language so JS/TS repos aren't told to use pytest.
function placeWording(filled: ReturnType<typeof fromTemplate>, c: Candidate, audit: Audit): ReturnType<typeof fromTemplate> {
  let result = filled;
  if (c.template === "clean.test:missing") {
    const lang = audit.profile?.components.find((x) => x.id === c.component)?.language;
    const example = languageTestRunnerExample(lang);
    if (example) {
      result = {
        ...result,
        steps: result.steps.map((s) => ({
          ...s,
          detail: s.detail.replace(/For example `node --test`, Vitest or pytest, added as the `test` script\./g, example),
        })),
      };
    }
  }
  const evs = audit.evidence.filter((e) => c.evidence.includes(e.id));
  if (!evs.length || evs.some((e) => e.where === "container") || !evs.some((e) => e.where === "fresh_copy" || e.where === "host" || e.where === "disposable_vm")) return result;
  const place = evs.some((e) => e.where === "disposable_vm") ? "on a disposable VM" : "on this machine";
  const fix = (s: string) => s.replace(/\bin a clean container\b/g, `in a fresh copy ${place}`).replace(/\bIn a clean container\b/g, `In a fresh copy ${place}`);
  return { ...result, title: fix(result.title), why: fix(result.why), doneWhen: fix(result.doneWhen), steps: result.steps.map((s) => ({ title: fix(s.title), detail: fix(s.detail) })) };
}

export interface RoadmapResult {
  roadmap: Roadmap;
  top: RoadmapItem[];
  startNow: RoadmapItem | null;
  levels: Map<string, Level>;
}

export function updateRoadmap(prev: Roadmap | null, ctx: RoadmapContext): RoadmapResult {
  const { rubric, audit } = ctx;
  const date = audit.createdAt.slice(0, 10);
  const effectiveOwner = prev?.owner ?? ctx.policyOwner ?? null;
  const roadmap: Roadmap = prev
    ? { ...prev, owner: effectiveOwner, items: prev.items.map((i) => ({ ...i })), updatedBy: audit.id, updatedAt: nowIso() }
    : { schema: "agent-readiness/roadmap@1", owner: effectiveOwner, targets: null, items: [], updatedBy: audit.id, updatedAt: nowIso() };
  const real = stateMaps(ctx);
  const provenLevels = standardLevels(rubric, real, audit, ctx.components);
  const { maps, unproven } = planningMaps(rubric, real);
  const levels = standardLevels(rubric, maps, audit, ctx.components);
  // Real proven + outcome levels (0..4): unproven components stay at their proven level (0) so
  // Level 3/4 fixes never preempt Level 1/2 blockers or jump ahead of start-now Level 2 gaps.
  const effectiveLevels = new Map<string, Level>(provenLevels);
  if (ctx.computedLevels) {
    for (const [id, l] of ctx.computedLevels) {
      if (l > (effectiveLevels.get(id) ?? 0)) effectiveLevels.set(id, l);
    }
  }
  const targetsDecideL3 = rubric.level3.teamTargetsDecide !== false;
  const cands = ctx.decisionsOnly ? [] : candidates(ctx);
  const decisions: Candidate[] = [];
  decisions.push({ id: "owner", template: "owner", kind: "decision", component: "*", fixes: [], vars: {}, evidence: [] });
  const drive = rubric.templates.drive ? audit.signals?.find((s) => s.id === "drive_app") : undefined;
  const anyAtLevel3Plus = ctx.components.some((x) => ctx.active.has(x.id) && (effectiveLevels.get(x.id) ?? 0) >= 3);
  const reviewCapDetail = !ctx.decisionsOnly && anyAtLevel3Plus ? trippedReviewCapacityDetail(audit, ctx.active) : null;
  if (!ctx.decisionsOnly) {
    for (const c of ctx.components.filter((x) => ctx.active.has(x.id) && provenLevels.get(x.id) === 2)) {
      if ((effectiveLevels.get(c.id) ?? 2) === 2) {
        decisions.push({ id: `delegate:${c.id}`, template: "delegate", kind: "rollout", component: c.id, fixes: [], vars: { component: c.id }, evidence: [] });
      }
      const undriven = drive?.undriven?.find((u) => u.id === c.id);
      if (undriven) decisions.push({ id: `drive:${c.id}`, template: "drive", kind: "rollout", component: c.id, fixes: [], vars: { component: c.id, surface: undriven.surface }, evidence: [] });
    }
    if (reviewCapDetail) {
      decisions.push({ id: "review_capacity:repo", template: "review_capacity", kind: "rollout", component: "*", fixes: [], vars: { detail: reviewCapDetail }, evidence: [] });
    }
  }
  if (targetsDecideL3) {
    decisions.push({ id: "targets", template: "targets", kind: "decision", component: "*", fixes: [], vars: {}, evidence: [] });
  }
  const byId = new Map(roadmap.items.map((i) => [i.id, i]));
  let order = roadmap.items.reduce((m, i) => Math.max(m, i.order), 0);
  const currentIds = new Set<string>();
  const newOnes: RoadmapItem[] = [];
  for (const c of [...cands, ...decisions]) {
    currentIds.add(c.id);
    const t = rubric.templates[c.template] ?? (c.template === "review_capacity" ? REVIEW_CAPACITY_TEMPLATE : undefined);
    if (!t) continue;
    const filled = placeWording(fromTemplate(t, c.vars), c, audit);
    if (c.template === "faults") {
      // Align roadmap target percentage with rubric.mutation.estimate.strongRate (e.g. 65% under 2027-01)
      // without editing the frozen rubric JSON.
      const strongRate = rubric.mutation.estimate?.strongRate;
      if (typeof strongRate === "number" && strongRate > 0) {
        const strongPct = Math.round(strongRate * 100);
        filled.doneWhen = filled.doneWhen.replace(/at least \d+% of planted faults caught/i, `at least ${strongPct}% of planted faults caught`);
      }
      // When no individual missed files were listed (e.g. inconclusive faults using fallbackLocation),
      // avoid pointing to "the files named here".
      const filesVar = String(c.vars.files ?? "");
      const hasNamedFiles = filesVar.includes("/") || /\.[a-z0-9]{1,5}\b/i.test(filesVar);
      if (!hasNamedFiles) {
        filled.steps = filled.steps.map((s) => ({
          ...s,
          detail: s.detail.replace(/For the files named here,/g, `For the covered source files in ${filesVar || "this component"},`),
        }));
      }
    }
    const existing = byId.get(c.id);
    const base = {
      kind: c.kind,
      template: c.template,
      title: c.title ?? filled.title,
      fixes: c.fixes,
      effort: t.effort,
      size: filled.size,
      ownerRole: t.ownerRole,
      decision: filled.decision,
      why: c.why ?? filled.why,
      doneWhen: filled.doneWhen,
      steps: filled.steps,
      evidence: c.evidence,
    };
    if (existing) {
      Object.assign(existing, base);
      if (existing.status === "done" && (c.kind === "fix" || c.template === "drive" || c.template === "review_capacity")) {
        existing.status = "later";
        existing.closedAt = null;
        existing.closedBy = null;
        existing.observed = null;
      }
    } else {
      const item: RoadmapItem = { id: c.id, order: 0, status: "later", unlocks: "", impact: 0, dependsOn: [], expected: expectedFor(c, ctx), createdAt: date, createdBy: audit.id, closedAt: null, closedBy: null, observed: null, ...base };
      newOnes.push(item);
      roadmap.items.push(item);
      byId.set(item.id, item);
    }
  }
  const validEvidenceIds = new Set(audit.evidence.map((e) => e.id));
  for (const item of roadmap.items) {
    if (currentIds.has(item.id) || ctx.decisionsOnly) continue;
    // A step is done only when this audit shows every condition it fixes met; a condition left
    // unknown or blocked, by --no-mutants, a cut-off budget or a machine without Docker, keeps it open.
    if (item.kind === "fix" && item.status !== "done" && (fixesMet(item, real) || ownSafetyFixed(item, audit, real))) {
      item.status = "done";
      item.closedAt = date;
      item.closedBy = audit.id;
    } else if (item.kind === "fix" && item.status !== "done") {
      // Refresh carried-over evidence from the current audit so stale prior-audit ev-NNN ids
      // never leak into the new audit's roadmap or sealed report.
      const fresh = new Set<string>();
      for (const f of item.fixes) {
        const comps = f.component === "*" ? [...ctx.states.keys()] : [f.component];
        for (const compId of comps) {
          for (const id of ctx.states.get(compId)?.[f.condition]?.evidence ?? []) {
            if (validEvidenceIds.has(id)) fresh.add(id);
          }
        }
      }
      item.evidence = [...fresh];
    }
    if (item.template === "delegate" && item.status !== "done") {
      const comp = item.id.split(":").pop()!;
      if ((effectiveLevels.get(comp) ?? 0) >= 3) {
        item.status = "done";
        item.closedAt = date;
        item.closedBy = audit.id;
      } else item.status = "later";
    }
    // Done once the signal finds a way to drive the component; a component that dropped below
    // Level 2 or out of the audit keeps the step open.
    if (item.template === "drive" && item.status !== "done") {
      const comp = item.id.split(":").pop()!;
      const nowDriven = drive !== undefined && ctx.components.some((c) => c.id === comp && c.assessed) && provenLevels.get(comp) === 2 && !drive.undriven?.some((u) => u.id === comp);
      if (nowDriven) {
        item.status = "done";
        item.closedAt = date;
        item.closedBy = audit.id;
      } else item.status = "later";
    }
    if (item.template === "review_capacity" && item.status !== "done") {
      if (anyAtLevel3Plus && audit.level4Outcomes && Object.keys(audit.level4Outcomes).length > 0 && !reviewCapDetail) {
        item.status = "done";
        item.closedAt = date;
        item.closedBy = audit.id;
      } else item.status = "later";
    }
  }
  const owner = byId.get("owner")!;
  const targets = byId.get("targets");
  if (roadmap.owner) owner.status = "done";
  if (roadmap.owner && !owner.closedAt) {
    owner.closedAt = date;
    owner.closedBy = audit.id;
  }
  if (targets) {
    const hasTargets = Boolean(roadmap.targets || roadmap.sealedTeamTargets);
    if (hasTargets) targets.status = "done";
    if (hasTargets && !targets.closedAt) {
      targets.closedAt = date;
      targets.closedBy = audit.id;
    }
  }
  const open = roadmap.items.filter((i) => i.kind === "fix" && i.status !== "done");
  const shares = sharesOf(ctx);
  const l12Conds = new Set<CondId>([...rubric.level1, ...rubric.level2]);
  const l3Conds = new Set<CondId>(rubric.level3Conditions ?? []);
  const l4Conds = new Set<CondId>(rubric.level4Conditions ?? []);
  for (const item of open) {
    const isL34Only = item.fixes.length > 0 && item.fixes.every((f) => !l12Conds.has(f.condition) && (l3Conds.has(f.condition) || l4Conds.has(f.condition)));
    if (isL34Only) {
      const targetLevel: 3 | 4 = item.fixes.some((f) => l3Conds.has(f.condition)) ? 3 : 4;
      const targetsComps = item.fixes.some((f) => f.component === "*") ? ([...maps.keys()].filter((id) => ctx.active.has(id)).length > 0 ? [...maps.keys()].filter((id) => ctx.active.has(id)) : [...maps.keys()]) : [...new Set(item.fixes.map((f) => f.component))];
      const prerequisites = new Set<string>();
      const coRequired = new Set<string>();
      let otherUnmetGate = false;
      for (const compId of targetsComps) {
        const curLevel = effectiveLevels.get(compId) ?? 0;
        if (curLevel < targetLevel - 1) {
          for (const cond of neededConds(rubric, curLevel)) {
            for (const other of open) {
              if (other.id !== item.id && other.fixes.some((x) => x.condition === cond && (x.component === compId || x.component === "*"))) prerequisites.add(other.id);
            }
          }
        } else if (curLevel === targetLevel - 1) {
          const stateMap = maps.get(compId) ?? {};
          for (const cond of neededConds(rubric, curLevel)) {
            if (item.fixes.some((f) => f.condition === cond && (f.component === compId || f.component === "*"))) continue;
            let matchedOpen = false;
            for (const other of open) {
              if (other.id !== item.id && other.fixes.some((x) => x.condition === cond && (x.component === compId || x.component === "*"))) {
                coRequired.add(other.id);
                matchedOpen = true;
              }
            }
            if (!matchedOpen && stateMap[cond] !== "met") otherUnmetGate = true;
          }
          if (targetLevel === 3 && !roadmap.owner && !ctx.policyOwner) otherUnmetGate = true;
          if (targetLevel >= 3 && !ctx.outcomes) otherUnmetGate = true;
        }
      }
      const readyActive = targetsComps.filter((id) => ctx.active.has(id) && (effectiveLevels.get(id) ?? 0) === targetLevel - 1);
      item.impact = readyActive.length > 0 ? Math.min(1, Math.round(readyActive.reduce((s, id) => s + (shares.get(id) ?? 0), 0) * 1000) / 1000) : 0;
      item.dependsOn = readyActive.length > 0 || coRequired.size > 0 ? [] : [...prerequisites];
      const readyLabel = readyActive.map((id) => `${id} to Level ${targetLevel}`).join(", ");
      if (readyLabel && coRequired.size === 0 && !otherUnmetGate) item.unlocks = readyLabel;
      else if (readyLabel && coRequired.size === 0 && otherUnmetGate) item.unlocks = `contributes toward ${readyLabel} (other Level ${targetLevel} gates remain unmet or unmeasured)`;
      else if (readyLabel && coRequired.size > 0) item.unlocks = `${readyLabel} together with ${[...coRequired].map((d) => byId.get(d)?.title ?? d).join(" and ")}`;
      else if (item.dependsOn.length) item.unlocks = `nothing on its own; first needs ${item.dependsOn.map((d) => byId.get(d)?.title ?? d).join(" and ")}`;
      else item.unlocks = `Level ${targetLevel} once Level ${targetLevel - 1} is reached`;
      continue;
    }
    const after = standardLevels(rubric, flipFor(item, open, maps), audit, ctx.components);
    const rose = [...after.entries()].filter(([id, l]) => l > (levels.get(id) ?? 0) && ctx.active.has(id));
    item.impact = Math.min(1, Math.round(rose.reduce((s, [id]) => s + (shares.get(id) ?? 0), 0) * 1000) / 1000);
    const text = unlocksText(levels, after, unproven, provingPlace(rubric));
    const prerequisites = new Set<string>();
    const coRequired = new Set<string>();
    const flippedAll = flipFor(item, open, maps);
    for (const f of item.fixes) {
      if (!l12Conds.has(f.condition)) continue;
      const targetsComps = f.component === "*" ? [...maps.keys()] : [f.component];
      for (const compId of targetsComps) {
        const needed = neededConds(rubric, levels.get(compId) ?? 0);
        const bucket = needed.includes(f.condition) ? coRequired : prerequisites;
        const flipped = flippedAll.get(compId) ?? {};
        for (const cond of needed) {
          if (flipped[cond] === "met") continue;
          for (const other of open) {
            if (other.id !== item.id && other.fixes.some((x) => x.condition === cond && (x.component === compId || x.component === "*"))) bucket.add(other.id);
          }
        }
      }
    }
    item.dependsOn = item.impact > 0 || coRequired.size > 0 ? [] : [...prerequisites];
    if (text) item.unlocks = text;
    else if (item.dependsOn.length) item.unlocks = `nothing on its own; first needs ${item.dependsOn.map((d) => byId.get(d)?.title ?? d).join(" and ")}`;
    else if (coRequired.size) {
      const together = [item, ...[...coRequired].map((d) => byId.get(d)!)];
      let joint = maps;
      for (const t of together) joint = flipFor(t, open.filter((o) => !together.includes(o) || o === t), joint);
      const jointAfter = standardLevels(rubric, joint, audit, ctx.components);
      const itemTargetsAll = item.fixes.some((f) => f.component === "*");
      const itemComps = new Set(item.fixes.map((f) => f.component));
      const jointRose = [...jointAfter.entries()].filter(([id, l]) => l > (levels.get(id) ?? 0) && ctx.active.has(id) && (itemTargetsAll || itemComps.has(id)));
      item.impact = Math.min(1, Math.round(jointRose.reduce((s, [id]) => s + (shares.get(id) ?? 0), 0) * 1000) / 1000);
      const jointText = unlocksText(levels, jointAfter, unproven, provingPlace(rubric));
      const others = [...coRequired].map((d) => byId.get(d)?.title ?? d).join(" and ");
      // Even done together they raise nothing when a check that decides the next level is still
      // unknown or blocked; saying "together" with no level behind it reads as a promise.
      item.unlocks = jointRose.length ? `${jointText || "the next level"} together with ${others}` : `no level change yet: even with ${others}, a check that decides the next level is still unknown or blocked`;
    } else item.unlocks = "no level change yet";
  }
  for (const item of roadmap.items.filter((i) => i.kind !== "fix")) {
    if (item.template === "owner") item.unlocks = "a named owner for approvals, targets and the weekly recheck";
    else if (item.template === "targets") item.unlocks = targetsDecideL3 ? "a definition of Level 3 for this repo" : "optional Level 4 team targets";
    else if (item.template === "delegate") item.unlocks = `measured agent work in ${item.id.split(":").pop()}`;
    else if (item.template === "drive") item.unlocks = `a way for agents to show a change working in the running ${item.id.split(":").pop()}; it changes no level`;
    else if (item.template === "review_capacity") item.unlocks = "faster human review via walkthrough-artifacts, control-ui, control-cli, and verify-<app> feature maps to unblock Level 4 review capacity";
  }
  // Number newly added roadmap items in the same Level 1 -> 2 -> 3 -> 4 -> every-level order that
  // Section 4 displays (keeping `owner` first until recorded), so step numbers read monotonically.
  const levelBucket = (i: RoadmapItem): number => {
    if (i.template === "owner") return 0;
    if (i.template === "drive") return 5;
    if (i.template === "review_capacity") return 4;
    if (i.template === "targets") return rubric.level3.teamTargetsDecide === false ? 4 : 3;
    if (i.kind === "rollout") return 3;
    const conds = i.fixes.map((f) => f.condition);
    if (conds.some((c) => rubric.level1.includes(c))) return 1;
    if (conds.some((c) => rubric.level2.includes(c))) return 2;
    if (conds.some((c) => rubric.level3Conditions?.includes(c))) return 3;
    if (conds.some((c) => rubric.level4Conditions?.includes(c))) return 4;
    return 5;
  };
  const rank = (i: RoadmapItem) => (i.kind === "fix" ? 0 : i.template === "owner" ? -1 : i.template === "drive" ? 2 : 1);
  // Solo-unblocking actions rank ahead of co-blocking ones, which still sort by their shared impact.
  const soloImpact = (i: RoadmapItem) => (i.unlocks.includes(" together with ") ? 0 : i.impact);
  for (const item of newOnes.sort((a, b) => {
    const ba = levelBucket(a);
    const bb = levelBucket(b);
    const la = rank(a);
    const lb = rank(b);
    return ba - bb || la - lb || soloImpact(b) - soloImpact(a) || b.impact - a.impact || EFFORT_ORDER[a.effort] - EFFORT_ORDER[b.effort] || a.id.localeCompare(b.id);
  })) {
    item.order = ++order;
  }
  const isDone = (id: string) => byId.get(id)?.status === "done";
  for (const item of open) item.status = item.dependsOn.some((d) => !isDone(d)) ? "waiting" : "later";
  const neededFor = (compId: string) => {
    // Unproven components plan Level 2 work via `levels`, never Level 3/4 work.
    if (unproven.has(compId)) {
      const planned = levels.get(compId) ?? 0;
      return planned < 2 ? neededConds(rubric, planned) : [];
    }
    return neededConds(rubric, effectiveLevels.get(compId) ?? 0);
  };
  const fixTier = (item: RoadmapItem) => (item.fixes.some((f) => l12Conds.has(f.condition)) ? 0 : item.fixes.some((f) => l3Conds.has(f.condition)) ? 1 : 2);
  const blocking = open.filter((item) => item.status !== "waiting" && item.fixes.some((f) => (f.component === "*" ? [...ctx.active] : [f.component]).some((cid) => ctx.active.has(cid) && neededFor(cid).includes(f.condition))));
  blocking.sort((a, b) => fixTier(a) - fixTier(b) || soloImpact(b) - soloImpact(a) || b.impact - a.impact || EFFORT_ORDER[a.effort] - EFFORT_ORDER[b.effort] || a.order - b.order);
  const top = blocking.slice(0, rubric.part1.maxGaps);
  for (const t of top) t.status = t.fixes.some((f) => unproven.has(f.component)) ? "start_now" : "next";
  const activeLevels = [...ctx.active].map((id) => ctx.computedLevels?.get(id) ?? provenLevels.get(id) ?? 0);
  const repoAt2 = activeLevels.length > 0 && Math.min(...activeLevels) === 2;
  if (targets) {
    if (targetsDecideL3 && top.length === 0 && repoAt2 && targets.status !== "done") {
      targets.status = "next";
      top.push(targets);
    } else if (targets.status !== "done") {
      targets.status = "later";
    }
  }
  if (owner.status !== "done") owner.status = top.length > 0 ? "next" : "later";
  let startNow: RoadmapItem | null = null;
  const delegates = roadmap.items.filter((i) => i.template === "delegate" && currentIds.has(i.id));
  for (const d of delegates) {
    const comp = d.id.split(":").pop()!;
    const s = ctx.outcomes?.byComponent[comp];
    d.status = s && s.opened > 0 && d.createdAt <= (ctx.outcomes?.window.to ?? "") && d.createdBy !== audit.id ? "in_progress" : "start_now";
  }
  const sn = delegates.filter((d) => d.status === "start_now").sort((a, b) => (shares.get(b.id.split(":").pop()!) ?? 0) - (shares.get(a.id.split(":").pop()!) ?? 0));
  startNow = sn[0] ?? null;
  fillObserved(roadmap, ctx);
  for (const item of roadmap.items) item.risk = riskOf(item, ctx);
  roadmap.items.sort((a, b) => a.order - b.order);
  if (ctx.decisionsOnly) {
    for (const t of top) t.status = "later";
    return { roadmap, top: [], startNow: null, levels };
  }
  return { roadmap, top, startNow, levels };
}

export const RISK_ORDER: Record<RiskLevel, number> = { critical: 0, high: 1, medium: 2, low: 3 };

function riskTag(level: RiskLevel): string {
  switch (level) {
    case "critical":
      return "CRITICAL";
    case "high":
      return "HIGH";
    case "medium":
      return "MEDIUM";
    case "low":
      return "LOW";
    default: {
      const never: never = level;
      return never;
    }
  }
}

function itemShare(item: RoadmapItem, ctx?: Pick<RoadmapContext, "components" | "active">): number {
  if (item.impact > 0) return item.impact;
  if (!ctx) return 0;
  const targetComps = new Set(item.fixes.map((f) => f.component));
  if (targetComps.has("*")) return ctx.components.filter((c) => ctx.active.has(c.id)).reduce((s, c) => s + c.changeShare, 0);
  return ctx.components.filter((c) => targetComps.has(c.id)).reduce((s, c) => s + c.changeShare, 0);
}

function itemTouchesActive(item: RoadmapItem, ctx?: Pick<RoadmapContext, "components" | "active">): boolean {
  if (!ctx || item.impact > 0) return true;
  if (item.fixes.length === 0) return true;
  return item.fixes.some((f) => f.component === "*" || ctx.active.has(f.component));
}

// Deterministic per-gap risk rating based on security blast radius, clean-checkout verifiability,
// and active change-share exposure.
export function riskOf(item: RoadmapItem, ctx?: Pick<RoadmapContext, "components" | "active">): RoadmapRisk {
  const share = itemShare(item, ctx);
  const sharePct = Math.round(share * 100);
  const shareNote = sharePct > 0 ? ` (${sharePct}% of recent changes)` : "";
  const active = itemTouchesActive(item, ctx);
  const t = item.template;

  if (t === "safety:secret") return { level: "critical", rationale: "Committed secrets expose live credentials directly to agents and build logs." };
  if (t === "safety:hook") return { level: "critical", rationale: "A network-piped install hook executes unreviewed remote code on every clean install." };
  if (t === "safety:credential" || t === "clean.test:credential") return { level: "critical", rationale: `Normal builds or tests require production credentials${shareNote}, expanding agent blast radius to live systems.` };

  if (t === "safety:review") return { level: "high", rationale: "Secret-like literals in shipped code risk credential exposure until reviewed, removed, or waived." };
  if (t === "clean.install") {
    return active
      ? { level: "high", rationale: `Clean checkouts cannot install dependencies${shareNote}, blocking every automated agent run.` }
      : { level: "medium", rationale: `Clean checkouts cannot install dependencies in a low-activity component${shareNote}.` };
  }
  if (t === "clean.build") {
    return active
      ? { level: "high", rationale: `Clean checkouts cannot build${shareNote}, blocking agents from compiling changes.` }
      : { level: "medium", rationale: `Clean checkouts cannot build in a low-activity component${shareNote}.` };
  }
  if (t === "clean.test:missing") {
    return active
      ? { level: "high", rationale: `No test command exists${shareNote}, leaving agent changes completely unverified.` }
      : { level: "medium", rationale: `No test command exists in a low-activity component${shareNote}.` };
  }
  if (t === "clean.test:service") {
    return active
      ? { level: "high", rationale: `Required local services do not start in a clean checkout${shareNote}, blocking agents from running tests.` }
      : { level: "medium", rationale: `Required local services do not start in a low-activity component${shareNote}.` };
  }
  if (t === "clean.test") {
    return active
      ? { level: "high", rationale: `Tests fail from a clean checkout${shareNote}, so agents cannot distinguish their own regressions from setup noise.` }
      : { level: "medium", rationale: `Tests fail from a clean checkout in a low-activity component${shareNote}.` };
  }
  if (t === "clean.offline") {
    return { level: active ? "high" : "medium", rationale: `Tests require live internet access${shareNote}, breaking verification inside offline agent sandboxes.` };
  }
  if (t === "commands:canary") {
    return { level: active ? "high" : "medium", rationale: `The type-check passes even with a planted type error${shareNote}, giving agents a false green signal.` };
  }
  if (t === "faults") {
    if (/has not run yet/i.test(item.why ?? "")) {
      return { level: active ? "medium" : "low", rationale: `Behavioral fault verification has not run yet${shareNote} because the test suite must pass cleanly first.` };
    }
    return active && share >= 0.25
      ? { level: "high", rationale: `Weak fault detection${shareNote} lets regressions pass green CI without catching them.` }
      : { level: "medium", rationale: `Planted faults survive${shareNote}, leaving logic branches unverified by the test suite.` };
  }

  if (t === "safety.blast_radius") return { level: "high", rationale: "Missing branch protection, CODEOWNERS coverage, or minimal CI permissions expands the blast radius of delegated agent PRs." };
  if (t === "api.breaking_diff") return { level: "high", rationale: `Backward-incompatible API spec changes${shareNote} break downstream consumers.` };
  if (t === "revert_rate") return { level: "high", rationale: "Merged agent PRs exceed the 14-day revert-rate ceiling, signaling post-merge regressions." };
  if (t === "held_out") return { level: "medium", rationale: `Tests miss regressions on real historical changes${shareNote}, blocking Level 3 delegation.` };
  if (t === "api.external_fidelity") return { level: "medium", rationale: `Unpinned or drifted external API stubs${shareNote} let contract mismatches slip past local tests.` };
  if (t === "ci_at_head") return { level: "medium", rationale: "Local checks disagree with GitHub CI at HEAD, undermining agent verification confidence." };
  if (t === "isolation") return { level: "medium", rationale: "Fixed ports or shared paths cause concurrent agent worktrees to collide, blocking Level 4." };

  if (t === "commands") return { level: "medium", rationale: `Failing build, lint, or type-check commands at HEAD${shareNote} disrupt the verification loop agents rely on.` };
  if (t === "instructions") return { level: "medium", rationale: "Stale agent instructions mislead agents into failing commands or nonexistent paths on every task." };
  if (t === "toolchain") return { level: "medium", rationale: "Unpinned toolchain versions let agents, CI, and laptops drift onto incompatible runtimes." };
  if (t === "lockfile") return { level: "medium", rationale: "Unreproducible installs let dependency drift break agent runs independently of code changes." };
  if (t === "drive") return { level: "medium", rationale: "Without a scripted app-driving harness, unit tests can pass while the running app is broken." };
  if (t === "review_capacity") return { level: "medium", rationale: "Observed review latency or open PR backlog exceeded 1.5x, bottlenecking autonomous throughput at Level 4." };

  if (t === "owner") return { level: "low", rationale: "Naming an owner establishes accountability for setup approvals, targets, and recurring rechecks." };
  if (t === "targets") return { level: "low", rationale: "Recording Level 3 targets defines the outcome bar for delegating work to agents." };
  if (t === "delegate") return { level: "low", rationale: "Delegating scoped tasks to agents produces the real PR data needed to measure Level 3 outcomes." };
  return { level: "low", rationale: "Supports readiness governance and incremental rollout without an active security or build blocker." };
}

export interface RoadmapRiskEntry {
  id: string;
  order: number;
  title: string;
  status: RoadmapStatus;
  kind: RoadmapItem["kind"];
  risk: RiskLevel;
  rationale: string;
  impact: number;
  effort: Effort;
  unlocks: string;
  ownerRole: string;
}

export interface RoadmapRiskReport {
  schema: "agent-readiness/roadmap-risk@1";
  owner: string | null;
  counts: Record<RiskLevel, number>;
  items: RoadmapRiskEntry[];
}

export function roadmapRiskReport(roadmap: Roadmap, opts: { includeDone?: boolean } = {}): RoadmapRiskReport {
  const source = opts.includeDone ? roadmap.items : roadmap.items.filter((i) => i.status !== "done");
  const items: RoadmapRiskEntry[] = source.map((i) => {
    const r = i.risk ?? riskOf(i);
    return {
      id: i.id,
      order: i.order,
      title: i.title,
      status: i.status,
      kind: i.kind,
      risk: r.level,
      rationale: r.rationale,
      impact: i.impact,
      effort: i.effort,
      unlocks: i.unlocks,
      ownerRole: i.ownerRole,
    };
  });
  items.sort((a, b) => RISK_ORDER[a.risk] - RISK_ORDER[b.risk] || b.impact - a.impact || EFFORT_ORDER[a.effort] - EFFORT_ORDER[b.effort] || a.order - b.order);
  const counts: Record<RiskLevel, number> = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const item of items) counts[item.risk]++;
  return { schema: "agent-readiness/roadmap-risk@1", owner: roadmap.owner, counts, items };
}

export function renderRoadmapRisk(roadmap: Roadmap, opts: { includeDone?: boolean; json?: boolean } = {}): string {
  const report = roadmapRiskReport(roadmap, opts);
  if (opts.json) return JSON.stringify(report, null, 2);
  if (report.items.length === 0) return "Roadmap risk: no open items.";
  const summary = `Roadmap risk: ${report.items.length} ${opts.includeDone ? "" : "open "}${report.items.length === 1 ? "item" : "items"} (${report.counts.critical} critical, ${report.counts.high} high, ${report.counts.medium} medium, ${report.counts.low} low)`;
  const lines = [summary, ...(report.owner ? [`Owner: ${report.owner}`] : []), ""];
  for (const item of report.items) {
    const shared = item.unlocks.includes(" together with ") ? " (shared)" : "";
    const impact = item.impact > 0 ? `, impact ${Math.round(item.impact * 100)}%${shared}` : "";
    lines.push(`[${riskTag(item.risk)}] Step ${item.order} (${item.status}, ${item.effort}${impact}): ${item.title}`);
    lines.push(`  Why: ${item.rationale}`);
    lines.push(`  Unlocks: ${item.unlocks}`);
  }
  return lines.join("\n");
}

function fillObserved(roadmap: Roadmap, ctx: RoadmapContext): void {
  const o = ctx.outcomes;
  if (!o) return;
  // The first window after a step closed is the one it's judged on; later windows don't replace it.
  for (const item of roadmap.items.filter((i) => i.status === "done" && i.closedAt && !i.observed)) {
    if (!(o.window.from >= (item.closedAt as string))) continue;
    const [metric, pattern] = item.expected.watch.metric.split(":");
    const now = watchFor(metric, item.expected.watch.scope, o, ctx.rubric, pattern);
    const shared = roadmap.items
      .filter((x) => x.id !== item.id && x.kind === "fix" && x.status === "done" && x.closedBy === item.closedBy && (x.expected.watch.scope === item.expected.watch.scope || x.expected.watch.scope === "repo" || item.expected.watch.scope === "repo"))
      .map((x) => x.id);
    item.observed = { value: `${item.expected.watch.baseline} to ${now.baseline}`, sharedWith: shared };
  }
}
