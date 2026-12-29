import { createHmac, createPublicKey, verify as cryptoVerify } from "node:crypto";
import { realpathSync } from "node:fs";
import { refreshAssetStatus } from "./assets.ts";
import { isAbsolute, join, relative, sep } from "node:path";
import { assessedLanguages, weakening, weakeningText } from "./diff.ts";
import { evidenceStampErrors } from "./evidence.ts";
import { ghJson } from "./gh.ts";
import { HISTORY_BRANCH, appendHistory, loadSealedAudit, maskSecrets, readHistory, readRoadmap, readSealedFile, storeAudit, storeRecheck, writeLatest, writeRoadmap } from "./history.ts";
import type { NamedValue } from "./history.ts";
import type { LevelResult, OutcomeReason } from "./levels.ts";
import { activeComponents, baselineWindowDaysOf, capAt, componentLevel, level3Run, outcomeLevel, partialCoverage, previousAtLevel3, recheckStates, repoLevel, scenariosFor, statesOf } from "./levels.ts";
import { emptyStats, resolveSealedTeamTargets } from "./outcomes.ts";
import { loadPolicy, loadPolicyFromHead } from "./policy.ts";
import { budgetFloors, checkExecutors, groundContext, makeExecutors, newBudget, phaseRow, reapOrphans, registryValuesOf, revealMutants, runContracts, workspacePackages } from "./replay.ts";
import type { Executors, PhaseResult } from "./replay.ts";
import { HISTORY_BRANCH_NAME, evaluateLevel4Ledger, readHistoryLedger, weeklyRecheckStatus } from "./session.ts";
import type { LedgerEntry } from "./session.ts";
import type { ModelInput, NarrationChoices } from "./model.ts";
import { buildReport, narrationChoices, slotErrors } from "./model.ts";
import { renderMarkdown } from "./render.ts";
import { renderHtml } from "./render-html.ts";
import { updateRoadmap } from "./roadmap.ts";
import type { Rubric } from "./rubric.ts";
import { loadRubric } from "./rubric.ts";
import { validateAgainst } from "./schema.ts";
import type { CompStates } from "./score.ts";
import { componentStates, noRealResults } from "./score.ts";
import type { Judgement } from "./verdict.ts";
import { RECORD_WORD, VERDICT_WORD, judge } from "./verdict.ts";
import type { Audit, CondId, CondState, Evidence, HistoryLine, Level, OutcomeStats, ReportJson, Roadmap, ScenarioId, Targets } from "./types.ts";
import { SUPPORTED_DOC } from "./support.ts";
import { tempDir, tryRemoveTree } from "./teardown.ts";
import { WAIVER_FILE, applyWaivers, attachConfigProvenance, attachWaiverProvenance, loadWaivers } from "./waivers.ts";
import { explanationGaps } from "./explain.ts";
import { SKILL_ROOT, exists, fail, fmtShortDate, gitOrThrow, nowIso, randomHex, readText, sha256, stableStringify, today } from "./util.ts";
import type { LocalInfo, Paths } from "./workspace.ts";
import { clearCurrent, exportTree, realSeed, releaseManifest, skillDigest } from "./workspace.ts";

// Seals come in two trust tiers:
// - "local": unkeyed SHA-256 digest (catches accidental edits, never anchors L3/L4 ledger runs).
// - "ci-attested": keyed HMAC (SA_READINESS_SEAL_KEY) or CI OIDC identity (SA_READINESS_OIDC_TOKEN)
//   required for production Level 3 and Level 4 ledger windows.
export type SealAttestation = "local" | "ci-attested";
export type SealMethod = "unkeyed" | "hmac" | "oidc";

export interface OidcAttestation {
  issuer: string;
  subject: string;
  tokenDigest: string;
}

export interface SealInfo {
  attestation: SealAttestation;
  method: SealMethod;
  keyed: boolean;
  oidc?: OidcAttestation;
}

export type AttestedSeal = NonNullable<Audit["sealed"]> & {
  attestation?: SealAttestation;
  method?: SealMethod;
  // Legacy alias accepted on read for audits sealed prior to schema alignment.
  attestationMethod?: SealMethod;
  oidcIssuer?: string;
  oidcSubject?: string;
  oidcTokenDigest?: string;
};

export type AttestedHistoryLine = HistoryLine & {
  attestation?: SealAttestation;
  parentAuditId?: string;
  sealDigest?: string;
};

// An unkeyed digest only shows the audit wasn't edited by accident: anyone with the scripts can
// recompute it. With SA_READINESS_SEAL_KEY, a CI secret, the digest is an HMAC only the key's
// holder can produce.
export function sealKey(env: Record<string, string | undefined> = process.env): string | null {
  return env.SA_READINESS_SEAL_KEY || null;
}

export const TRUSTED_OIDC_ISSUERS = [
  "https://token.actions.githubusercontent.com",
  "https://gitlab.com",
  "https://oidc.circleci.com",
] as const;

const OIDC_ALGS: Record<string, { hash: string | null; keyTypes: readonly string[]; dsaEncoding?: "ieee-p1363" }> = {
  RS256: { hash: "sha256", keyTypes: ["rsa", "rsa-pss"] },
  RS384: { hash: "sha384", keyTypes: ["rsa", "rsa-pss"] },
  RS512: { hash: "sha512", keyTypes: ["rsa", "rsa-pss"] },
  ES256: { hash: "sha256", keyTypes: ["ec"], dsaEncoding: "ieee-p1363" },
  ES384: { hash: "sha384", keyTypes: ["ec"], dsaEncoding: "ieee-p1363" },
  ES512: { hash: "sha512", keyTypes: ["ec"], dsaEncoding: "ieee-p1363" },
  EdDSA: { hash: null, keyTypes: ["ed25519", "ed448"] },
};

function normalizeIssuer(issuer: string): string {
  return issuer.trim().replace(/\/+$/, "");
}

export function trustedOidcIssuers(env: Record<string, string | undefined> = process.env): Set<string> {
  const allowed = new Set<string>(TRUSTED_OIDC_ISSUERS.map(normalizeIssuer));
  const extra = env.SA_READINESS_OIDC_ISSUERS?.trim();
  if (extra) {
    for (const entry of extra.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)) {
      if (/^https:\/\/[^\s]+$/i.test(entry)) allowed.add(normalizeIssuer(entry));
    }
  }
  return allowed;
}

export function isTrustedOidcIssuer(issuer: string | undefined, env: Record<string, string | undefined> = process.env): boolean {
  if (!issuer || !issuer.trim()) return false;
  return trustedOidcIssuers(env).has(normalizeIssuer(issuer));
}

function normalizePem(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  return !trimmed.includes("\n") && trimmed.includes("\\n") ? trimmed.replace(/\\n/g, "\n") : trimmed;
}

// Parses and cryptographically verifies a CI OIDC JWT passed via SA_READINESS_OIDC_TOKEN without
// persisting the raw token. Requires SA_READINESS_OIDC_PUBLIC_KEY (PEM) for asymmetric JWS
// verification, a trusted CI OIDC issuer allowlist match, non-empty `sub`, and non-expired `exp`.
export function oidcAttestation(env: Record<string, string | undefined> = process.env, nowSec = Math.floor(Date.now() / 1000)): OidcAttestation | null {
  const token = env.SA_READINESS_OIDC_TOKEN?.trim();
  if (!token) return null;
  const pem = normalizePem(env.SA_READINESS_OIDC_PUBLIC_KEY);
  if (!pem) return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Record<string, unknown>;
    const alg = typeof header.alg === "string" ? header.alg : "";
    const spec = Object.prototype.hasOwnProperty.call(OIDC_ALGS, alg) ? OIDC_ALGS[alg] : null;
    if (!spec) return null;
    const publicKey = createPublicKey(pem);
    if (!publicKey.asymmetricKeyType || !spec.keyTypes.includes(publicKey.asymmetricKeyType)) return null;
    const signingInput = Buffer.from(`${parts[0]}.${parts[1]}`, "ascii");
    const signature = Buffer.from(parts[2], "base64url");
    const verified = spec.dsaEncoding
      ? cryptoVerify(spec.hash, signingInput, { key: publicKey, dsaEncoding: spec.dsaEncoding }, signature)
      : cryptoVerify(spec.hash, signingInput, publicKey, signature);
    if (!verified) return null;

    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
    const issuer = typeof payload.iss === "string" ? normalizeIssuer(payload.iss) : "";
    const subject = typeof payload.sub === "string" ? payload.sub.trim() : "";
    if (!issuer || !subject || !isTrustedOidcIssuer(issuer, env)) return null;
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= nowSec) return null;
    if (payload.nbf !== undefined && (typeof payload.nbf !== "number" || !Number.isFinite(payload.nbf) || payload.nbf > nowSec)) return null;
    return { issuer, subject, tokenDigest: sha256(token) };
  } catch {
    return null;
  }
}

function verifyOidcSealRecord(
  audit: Audit,
  s: AttestedSeal,
  env: Record<string, string | undefined> = process.env,
): { ok: boolean; reason?: string } {
  if (!s.oidcIssuer || !s.oidcSubject || !s.oidcTokenDigest || !/^[0-9a-f]{64}$/.test(s.oidcTokenDigest)) {
    return { ok: false, reason: "has incomplete OIDC attestation metadata" };
  }
  if (!isTrustedOidcIssuer(s.oidcIssuer, env)) {
    return { ok: false, reason: `has untrusted OIDC issuer (${s.oidcIssuer})` };
  }
  if (auditDigest(audit, null) !== s.digest) {
    return { ok: false, reason: "was edited after sealing (digest mismatch)" };
  }
  if (env.SA_READINESS_OIDC_TOKEN?.trim()) {
    const verified = oidcAttestation(env);
    if (!verified) {
      return { ok: false, reason: "SA_READINESS_OIDC_TOKEN failed cryptographic OIDC verification" };
    }
    if (verified.issuer !== normalizeIssuer(s.oidcIssuer) || verified.subject !== s.oidcSubject.trim()) {
      return { ok: false, reason: "OIDC attestation claims do not match SA_READINESS_OIDC_TOKEN" };
    }
  }
  return { ok: true };
}

export function sealInfo(env: Record<string, string | undefined> = process.env): SealInfo {
  const key = sealKey(env);
  const oidc = oidcAttestation(env);
  if (key) return { attestation: "ci-attested", method: "hmac", keyed: true, ...(oidc ? { oidc } : {}) };
  if (oidc) return { attestation: "ci-attested", method: "oidc", keyed: false, oidc };
  return { attestation: "local", method: "unkeyed", keyed: false };
}

export function sealAttestationOf(sealed: Audit["sealed"] | AttestedSeal | undefined): SealAttestation {
  const s = sealed as AttestedSeal | undefined;
  if (!s) return "local";
  if (s.attestation === "ci-attested" || s.attestation === "local") return s.attestation;
  return s.keyed === true ? "ci-attested" : "local";
}

export function sealMethodOf(sealed: Audit["sealed"] | AttestedSeal | undefined): SealMethod {
  const s = sealed as AttestedSeal | undefined;
  if (!s) return "unkeyed";
  if (s.method === "hmac" || s.method === "oidc" || s.method === "unkeyed") return s.method;
  if (s.attestationMethod === "hmac" || s.attestationMethod === "oidc" || s.attestationMethod === "unkeyed") return s.attestationMethod;
  return s.keyed === true ? "hmac" : "unkeyed";
}

export function isCiAttested(sealed: Audit["sealed"] | AttestedSeal | undefined): boolean {
  return sealAttestationOf(sealed) === "ci-attested";
}

export function auditDigest(audit: Audit, key: string | null = null): string {
  const copy = JSON.parse(JSON.stringify(audit)) as Audit;
  if (copy.sealed) copy.sealed.digest = "";
  const text = stableStringify(copy);
  return key ? createHmac("sha256", key).update(text).digest("hex") : sha256(text);
}

export function sealStatusFor(scriptsDigest: string, keyed = Boolean(sealKey()), attestation?: SealAttestation): string {
  const m = releaseManifest();
  const tier = attestation ?? (keyed ? "ci-attested" : sealInfo().attestation);
  const seal = keyed
    ? "the seal is keyed (ci-attested)"
    : tier === "ci-attested"
      ? "the seal is ci-attested (OIDC)"
      : "the seal is an unkeyed digest (local, not ci-attested), which shows edits but not who sealed it";
  if (!m) return `Seal not verified: no release manifest ships with this copy; ${seal}`;
  if (m.scriptsDigest === scriptsDigest) return m.candidate ? `Scripts match the ${m.tag} release candidate manifest bundled with this copy; that release isn't tagged yet, and ${seal}` : `Scripts match the ${m.tag} manifest bundled with this copy; the published release isn't checked here, and ${seal}`;
  return `Seal not verified: the scripts differ from ${m.candidate ? "release candidate" : "release"} ${m.tag}; ${seal}`;
}

export interface ComponentResult {
  level: Level;
  couldBe: Level | null;
  outcomeReasons: OutcomeReason[];
  unproven?: boolean;
  undetermined?: boolean;
}

export interface Computed {
  states: Map<string, CompStates>;
  // Tier 2: each assessed component's standard level, with Levels 3 and 4 from its agent PRs.
  levels: Map<string, ComponentResult>;
  // Tier 3: only the scenarios a user added, under the components they apply to.
  scenarioLevels: Map<string, Map<ScenarioId, LevelResult>>;
  // Tier 1: the repo rollup over the active components.
  repo: { level: Level; couldBe: Level | null; setBy: string[]; outcomeReasons: OutcomeReason[]; unproven?: boolean; undetermined?: boolean };
  active: Set<string>;
}

export function compute(audit: Audit, rubric: Rubric, history: HistoryLine[], targets: Targets | null = null, owner: string | null = null): Computed {
  const comps = audit.profile!.components.filter((c) => c.assessed);
  const states = new Map<string, CompStates>();
  for (const c of comps) states.set(c.id, componentStates(audit, rubric, c.id));
  const levels = new Map<string, ComponentResult>();
  const scenarioLevels = new Map<string, Map<ScenarioId, LevelResult>>();
  const o = audit.outcomes;
  const run = { production: !audit.seed.pinned && !audit.clockPinned && o?.source !== "file", from: o?.window.from, minOpened: rubric.level3.absoluteMinAgentPRs };
  // Production L3/L4 ledger runs require ci-attested seals: local unkeyed seals never anchor them.
  const ledgerHistory = run.production ? history.filter((h) => h.kind !== "audit" || (h as AttestedHistoryLine).attestation !== "local") : history;
  const currentSealAttestation = audit.sealed ? sealAttestationOf(audit.sealed) : sealInfo().attestation;
  for (const c of comps) {
    const s = statesOf(states.get(c.id)!);
    const compArchetype = audit.archetypes?.[c.id]?.archetype ?? c.archetype;
    const proven = componentLevel(rubric, s, undefined, { archetype: compArchetype });
    const compHeldOut = audit.heldOut?.components.find((x) => x.component === c.id);
    const l4Outcome = audit.level4Outcomes?.[c.id] ?? audit.level4Outcomes?.["*"] ?? null;
    const ledgerAnchor = audit.ledger?.byComponent?.[c.id] ?? audit.ledger?.byComponent?.["*"] ?? null;
    const measured = outcomeLevel(rubric, {
      level2: proven.level === 2,
      targets,
      outcomes: o ? { agent: o.byComponent[c.id] ?? emptyStats(), control: o.control, truncated: o.truncated, windowDays: o.window.days } : null,
      previousAtLevel3: previousAtLevel3(ledgerHistory, c.id),
      level3Run: level3Run(ledgerHistory, c.id, run),
      baselineWindowDays: baselineWindowDaysOf(ledgerHistory, c.id, run),
      owner,
      states: s,
      sealAttestation: currentSealAttestation,
      heldOutQ6: compHeldOut?.q6 ?? null,
      ciAtHead: audit.ciAtHead ?? null,
      blastRadius: audit.blastRadius ?? null,
      revertGate: l4Outcome?.revertGate ?? null,
      level4Outcomes: l4Outcome,
      ledgerAnchor,
      weeklyRecheck: audit.ledger?.weeklyRecheck ?? null,
      isolationMet: s.isolation === "met" ? true : s.isolation === "not_met" ? false : null,
      sealedTeamTargets: audit.sealedTeamTargets ?? null,
    });
    levels.set(c.id, { level: measured.level ?? proven.level, couldBe: measured.level ? null : proven.couldBe, outcomeReasons: measured.reasons, ...(!measured.level && proven.unproven ? { unproven: true } : {}), ...(!measured.level && proven.undetermined ? { undetermined: true } : {}) });
    const m = new Map<ScenarioId, LevelResult>();
    for (const id of scenariosFor(rubric, audit.scenarios ?? [], c.id)) m.set(id, componentLevel(rubric, s, id, { archetype: compArchetype }));
    scenarioLevels.set(c.id, m);
  }
  const active = activeComponents(rubric, audit.profile!.components, history);
  const r = repoLevel(new Map([...levels.entries()].map(([id, l]) => [id, { level: l.level, couldBe: l.couldBe, missing: [], unknown: [], ...(l.unproven ? { unproven: true } : {}), ...(l.undetermined ? { undetermined: true } : {}) }])), active);
  const outcomeReasons = [...new Map(r.setBy.flatMap((id) => levels.get(id)?.outcomeReasons ?? []).map((x) => [x.text, x])).values()];
  return { states, levels, scenarioLevels, repo: { ...r, outcomeReasons }, active };
}

export interface SealResult {
  report: ReportJson;
  markdown: string;
  dir: string;
}

export interface SealedReport {
  report: ReportJson;
  roadmap: Roadmap;
  line: HistoryLine;
  choices: NarrationChoices;
}

// references/supported.md relative to the repo root, or null when the skill runs from elsewhere.
export function supportDocIn(repo: string): string | null {
  const rel = relative(realpathSync(repo), realpathSync(join(SKILL_ROOT, SUPPORTED_DOC)));
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel.split(sep).join("/");
}

// Populates audit.ledger from the agent-readiness/history ledger (and local history.jsonl) using
// readHistoryLedger, evaluateLevel4Ledger, and weeklyRecheckStatus. When trustedAuditIds is given,
// unverified audit lines are excluded so forged history entries never anchor Level 4.
export function populateAuditLedger(
  repo: string,
  audit: Audit,
  rubric: Rubric,
  trustedAuditIds?: ReadonlySet<string>,
): NonNullable<Audit["ledger"]> {
  const rawLedger = readHistoryLedger(repo);
  const entries = trustedAuditIds
    ? rawLedger.entries.filter((e) => e.kind !== "audit" || trustedAuditIds.has(e.id))
    : rawLedger.entries;
  const maxIntervalDays = rubric.level4.weeklyRecheckDays ?? 7;
  const requireCiAttested = rubric.level4.requireCiAttested !== false;
  const requireProduction = !audit.seed.pinned && !audit.clockPinned && audit.outcomes?.source !== "file";
  const weeklyRecheck = weeklyRecheckStatus(entries, {
    asOf: today(),
    maxIntervalDays,
    requireCiAttested,
  });

  const comps = audit.profile?.components.filter((c) => c.assessed) ?? [];
  const evalEntries: LedgerEntry[] = [...entries];
  if (audit.outcomes && !entries.some((e) => e.id === audit.id)) {
    const currentAttestation = audit.sealed ? sealAttestationOf(audit.sealed) : sealInfo().attestation;
    const provisionalLevels: Record<string, number> = {};
    for (const c of comps) provisionalLevels[c.id] = 3;
    evalEntries.push({
      id: audit.id,
      kind: "audit",
      date: today(),
      commit: audit.repo.commit,
      rubric: audit.rubric,
      scriptsDigest: audit.skill.scriptsDigest,
      result: "sealed",
      levels: provisionalLevels,
      repoLevel: 3,
      seedPinned: audit.seed.pinned,
      ...(audit.clockPinned ? { clockPinned: true } : {}),
      attestation: currentAttestation,
      outcomes: {
        window: `${audit.outcomes.window.from} to ${audit.outcomes.window.to}`,
        source: audit.outcomes.source,
        agent: { opened: audit.outcomes.agent.opened, merged: audit.outcomes.agent.merged },
        control: { opened: audit.outcomes.control.opened, merged: audit.outcomes.control.merged },
      },
    });
  }

  const byComponent: Record<string, ReturnType<typeof evaluateLevel4Ledger>> = {};
  const targetIds = comps.length > 0 ? comps.map((c) => c.id) : ["*"];
  for (const id of targetIds) {
    byComponent[id] = evaluateLevel4Ledger(evalEntries, id, {
      windowDays: rubric.level4.windowDays ?? 28,
      requiredWindows: rubric.level4.consecutiveWindows,
      maxRecheckIntervalDays: maxIntervalDays,
      requireCiAttested,
      requireProduction,
    });
  }

  return {
    branch: rawLedger.branch || HISTORY_BRANCH_NAME,
    byComponent,
    weeklyRecheck,
  };
}

export function buildSealedReport(audit: Audit, rubric: Rubric, history: HistoryLine[], prevRoadmap: Roadmap | null, repo: string, storedAt: string, previousReport: ReportJson | null = null, policyOwner: string | null = null): SealedReport {
  if (!audit.profile) fail("Run `readiness scan` before sealing.");
  refreshAssetStatus(audit.assets, audit.instructions);
  const loadedHeadPolicy = loadPolicyFromHead(repo, audit.profile, audit.repo.commit)?.policy ?? null;
  const resolvedPolicyOwner = policyOwner ?? loadedHeadPolicy?.owner ?? null;
  const effectiveOwner = prevRoadmap?.owner ?? resolvedPolicyOwner;
  if (rubric.level4.optionalSealedTeamTargets && audit.sealedTeamTargets === undefined) {
    const resolvedTargets = resolveSealedTeamTargets({
      rubric,
      existing: null,
      policyOwner: resolvedPolicyOwner,
      policyMinAgentPrs: loadedHeadPolicy?.outcomes?.minAgentPrs,
      policyTargets: loadedHeadPolicy?.outcomes?.teamTargets ?? null,
      roadmapSealed: prevRoadmap?.sealedTeamTargets ?? null,
      roadmapOwner: prevRoadmap?.owner ?? null,
      fallbackSetAt: audit.createdAt,
    });
    if (resolvedTargets) audit.sealedTeamTargets = resolvedTargets;
  }
  const c = compute(audit, rubric, history, prevRoadmap?.targets ?? null, effectiveOwner);
  const noResults = noRealResults(audit, c.states);
  const computedLevels = new Map<string, Level>([...c.levels.entries()].map(([id, l]) => [id, l.level]));
  // With no real results there is nothing to plan fixes from; only the decisions stay open.
  const rm = updateRoadmap(prevRoadmap, { audit, rubric, components: audit.profile.components, states: c.states, active: c.active, outcomes: audit.outcomes, decisionsOnly: Boolean(noResults), policyOwner: resolvedPolicyOwner, computedLevels });
  const prevAuditLine = [...history].reverse().find((h) => h.kind === "audit");
  let weak: string | null = null;
  let previousOutcomes: { window: string; agent: OutcomeStats } | null = null;
  if (prevAuditLine) weak = weakeningText(weakening(repo, prevAuditLine.commit, audit.repo.commit, assessedLanguages(audit), { loadPolicyAllowlist: true }));
  const prevWithOutcomes = [...history].reverse().find((h) => h.kind === "audit" && h.outcomes);
  if (prevWithOutcomes?.outcomes && audit.outcomes) {
    const [from, to] = prevWithOutcomes.outcomes.window.split(" to ");
    previousOutcomes = { window: `${fmtShortDate(from)} to ${fmtShortDate(to)}, ${to.slice(0, 4)}`, agent: prevWithOutcomes.outcomes.agent };
  }
  const o = audit.outcomes;
  const info = sealInfo();
  // The report gives an undetermined component no level, so the history records none for it either.
  const undetermined = [...c.levels.entries()].filter(([, l]) => l.undetermined).map(([id]) => id);
  const line: AttestedHistoryLine = {
    id: audit.id,
    kind: "audit",
    date: today(),
    commit: audit.repo.commit,
    rubric: audit.rubric,
    scriptsDigest: audit.skill.scriptsDigest,
    result: "sealed",
    note: noResults ? `no level: ${noResults}` : undefined,
    levels: Object.fromEntries([...c.levels.entries()].filter(([, l]) => !l.undetermined).map(([id, l]) => [id, l.level])),
    ...(undetermined.length ? { undeterminedComponents: undetermined } : {}),
    repoLevel: c.repo.level,
    scenarioLevels: Object.fromEntries([...c.scenarioLevels.entries()].filter(([, m]) => m.size).map(([id, m]) => [id, Object.fromEntries([...m.entries()].map(([k, v]) => [k, v.level]))])),
    ...(noResults ? { noLevel: true } : {}),
    ...(c.repo.unproven ? { noLevel: true, unproven: true } : {}),
    ...(c.repo.undetermined ? { noLevel: true, undetermined: true } : {}),
    shares: Object.fromEntries(audit.profile.components.map((x) => [x.id, x.changeShare])),
    active: [...c.active],
    outcomes: o ? { window: `${o.window.from} to ${o.window.to}`, agent: o.agent, control: o.control, byComponent: o.byComponent, source: o.source } : null,
    seedPinned: audit.seed.pinned,
    ...(audit.clockPinned ? { clockPinned: true } : {}),
    attestation: info.attestation,
  };
  const input: ModelInput = {
    audit,
    rubric,
    components: audit.profile.components,
    states: c.states,
    levels: c.levels,
    scenarioLevels: c.scenarioLevels,
    rollup: c.repo,
    active: c.active,
    roadmap: rm.roadmap,
    top: rm.top,
    startNow: rm.startNow,
    history,
    currentLine: line,
    previousOutcomes,
    weakening: weak,
    sealStatus: sealStatusFor(audit.skill.scriptsDigest, info.keyed, info.attestation),
    staleCopy: null,
    storedAt,
    partial: partialCoverage(rubric, audit.profile.components, audit.profile.ownership, audit.profile.satellites),
    noResults,
    supportDoc: supportDocIn(repo),
    previousReport,
  };
  return { report: buildReport(input), roadmap: rm.roadmap, line, choices: narrationChoices(input) };
}

// A last pass before sealing: every contract command, evidence item and narration slot must name
// something the scan and the report know, so nothing an agent added is silently dropped.
export function consistencyErrors(audit: Audit, report: ReportJson, roadmap: Roadmap, choices: NarrationChoices | null = null): string[] {
  const comps = audit.profile?.components ?? [];
  const known = new Set(comps.map((c) => c.id));
  const assessed = new Set(comps.filter((c) => c.assessed).map((c) => c.id));
  const errors: string[] = [];
  for (const c of audit.contract) {
    if (c.component !== "*" && !assessed.has(c.component)) errors.push(`contract command ${c.id} names ${c.component}, which ${known.has(c.component) ? "isn't assessed" : "the scan didn't find"}; remove it or rescan`);
  }
  for (const e of audit.evidence) {
    if (e.component && e.component !== "*" && !known.has(e.component)) errors.push(`evidence ${e.id} names ${e.component}, which the scan didn't find`);
  }
  errors.push(...evidenceStampErrors(audit, { requireStamp: false }));
  for (const s of audit.scenarios ?? []) {
    for (const id of s.components.filter((x) => x !== "*" && !assessed.has(x))) errors.push(`the ${s.id} scenario names ${id}, which ${known.has(id) ? "isn't assessed" : "the scan didn't find"}; remove it with \`readiness scenario remove ${s.id}\` and add it again`);
  }
  if (choices) errors.push(...slotErrors(audit.narration, choices).map((e) => `${e}; run \`readiness status\` for the choices`));
  return errors;
}

// Every condition the repo fails rests on a ground the record backs: rows that exist, or a place in
// the audited commit.
export function groundGaps(report: ReportJson, audit: Audit): string[] {
  const known = new Set(audit.evidence.map((e) => e.id));
  const caps = [...report.maturity.capReasons, ...report.components.included.flatMap((c) => c.capReasons)].filter((c) => c.state === "not_met" && c.condition !== "outcomes");
  const out: string[] = [];
  for (const c of caps) {
    const where = `${c.component === "*" ? "the repo" : c.component}'s ${c.label}`;
    if (!c.grounds?.length) out.push(`${where} is not met with no ground`);
    for (const g of c.grounds ?? []) {
      const cited = g.evidence ?? [];
      if (cited.some((id) => !known.has(id))) out.push(`${where} cites ${cited.filter((id) => !known.has(id)).join(", ")}, which the audit doesn't have`);
      if (!cited.length && !(g.kind === "static_fact" && g.at)) out.push(`${where} has a ${g.kind} ground that cites no row`);
    }
  }
  return [...new Set(out)];
}

export function danglingEvidence(report: ReportJson, audit: Audit): string[] {
  const known = new Set(audit.evidence.map((e) => e.id));
  const cited = new Set([...JSON.stringify(report).matchAll(/\bev-\d{3,}\b/g)].map((m) => m[0]));
  return [...cited].filter((id) => !known.has(id)).sort();
}

// Earlier audit lines feed the active set and the Level 4 run, so only lines that match their
// sealed audit count. Recheck lines carry no seal and can only lower a level.
export function trustedHistory(p: Paths, history: HistoryLine[], log: (s: string) => void = () => {}, opts: { requireCiAttested?: boolean } = {}): HistoryLine[] {
  const key = sealKey();
  const dropped: string[] = [];
  const kept = history.filter((h) => {
    if (h.kind !== "audit") return true;
    try {
      const { audit } = loadSealedAudit(p, h.id);
      const s = audit.sealed as AttestedSeal | undefined;
      // The same rule as verify-seal: with a key configured, only keyed HMAC seals that verify
      // with it count (an audit file can never downgrade a keyed verifier by claiming OIDC).
      // Without a key, keyed HMAC seals cannot be verified and are never trusted; verified OIDC
      // seals from trusted CI issuers count, and unkeyed local seals count unless requireCiAttested.
      const hmacOk = Boolean(s && s.keyed === true && key && auditDigest(audit, key) === s.digest);
      const oidcOk = Boolean(!key && s && !s.keyed && s.attestation === "ci-attested" && sealMethodOf(s) === "oidc" && verifyOidcSealRecord(audit, s).ok);
      const localOk = Boolean(s && !s.keyed && s.attestation !== "ci-attested" && !key && !opts.requireCiAttested && auditDigest(audit, null) === s.digest);
      const sealOk = hmacOk || oidcOk || localOk;
      const stampsOk = evidenceStampErrors(audit, { requireStamp: false }).length === 0;
      const lineOk = !s?.historyLineDigest || sha256(stableStringify(h)) === s.historyLineDigest;
      if (sealOk && stampsOk && lineOk) return true;
    } catch {
      // No sealed audit for this line.
    }
    dropped.push(h.id);
    return false;
  });
  if (dropped.length) log(`Left out ${dropped.length} history ${dropped.length === 1 ? "line" : "lines"} that don't match a sealed audit: ${dropped.join(", ")}.`);
  return kept;
}

// Returns only history lines backed by verified ci-attested seals (HMAC or OIDC), as required
// to anchor production Level 3 and Level 4 ledger runs.
export function ciAttestedHistory(p: Paths, history: HistoryLine[], log: (s: string) => void = () => {}): HistoryLine[] {
  return trustedHistory(p, history, log, { requireCiAttested: true });
}

// The last audit's sealed report.json, only when it still matches that audit's seal, so "what
// changed" is never read from an edited file. Null on a first audit or when it can't be read.
export function previousSealedReport(p: Paths, history: HistoryLine[]): ReportJson | null {
  const prev = [...history].reverse().find((h) => h.kind === "audit");
  if (!prev) return null;
  try {
    const { audit, dir } = loadSealedAudit(p, prev.id);
    const text = readSealedFile(p, dir, "report.json") ?? readSealedFile(p, `${HISTORY_BRANCH}:audits/${prev.id}`, "report.json");
    if (!text || !audit.sealed || sha256(text) !== audit.sealed.reportJsonDigest) return null;
    return JSON.parse(text) as ReportJson;
  } catch {
    return null;
  }
}

export function seal(audit: Audit, local: LocalInfo, p: Paths, log: (s: string) => void): SealResult {
  if (audit.state !== "draft") fail(`Audit ${audit.id} is already sealed.`);
  if (!audit.profile) fail("Run `readiness scan` before sealing.");
  const rubric = loadRubric(audit.rubric);
  if (audit.skill.scriptsDigest !== skillDigest()) fail("The skill's scripts changed since this audit started. Start a new audit with `readiness init --force`.");
  revealMutants(audit, local.tree, p.repo);
  const workingCopy = join(p.repo, WAIVER_FILE);
  const waivers = loadWaivers(local.tree, rubric, today(), exists(workingCopy) ? readText(workingCopy) : null);
  if (waivers) {
    audit.waivers = waivers;
    applyWaivers(audit, { tree: local.tree, today: today() });
    const prov = attachWaiverProvenance(waivers, p.repo, audit.repo.commit, local.tree);
    for (const entry of prov) if (entry.sameCommitSelfReviewed && entry.warning) log(`WARN: ${entry.warning}`);
  }
  attachConfigProvenance(audit, p.repo, audit.repo.commit, local.tree);
  audit.seed.value = realSeed(audit, local);
  if (process.env.SA_READINESS_NOW) audit.clockPinned = true;
  const storedAt = join(p.history, "audits", audit.id).replace(p.repo + "/", "");
  const history = trustedHistory(p, readHistory(p), log);
  if (rubric.level4.rule === "statistical-ledger") {
    const trustedAuditIds = new Set(history.filter((h) => h.kind === "audit").map((h) => h.id));
    const ledger = populateAuditLedger(p.repo, audit, rubric, trustedAuditIds);
    const hasLedgerData = Object.values(ledger.byComponent ?? {}).some((a) => a.windows.length > 0) || ledger.weeklyRecheck?.lastAuditId !== null;
    if (!audit.ledger || hasLedgerData) audit.ledger = ledger;
  }
  const loadedTreePolicy = loadPolicy(local.tree, audit.profile)?.policy ?? null;
  const policyOwner = loadedTreePolicy?.owner ?? null;
  const prevRoadmap = readRoadmap(p);
  if (rubric.level4.optionalSealedTeamTargets && audit.sealedTeamTargets === undefined) {
    const resolvedTargets = resolveSealedTeamTargets({
      rubric,
      existing: null,
      policyOwner,
      policyMinAgentPrs: loadedTreePolicy?.outcomes?.minAgentPrs,
      policyTargets: loadedTreePolicy?.outcomes?.teamTargets ?? null,
      roadmapSealed: prevRoadmap?.sealedTeamTargets ?? null,
      roadmapOwner: prevRoadmap?.owner ?? null,
      fallbackSetAt: audit.createdAt,
    });
    if (resolvedTargets) audit.sealedTeamTargets = resolvedTargets;
  }
  const named = namedValues(audit);
  // The repo's own text, such as a token in an example command, is masked rather than refused, so
  // the report, the seal and the stored audit all read the masked copy.
  const own = maskSecrets(`audit ${audit.id}`, audit, named);
  if (own.masked.length) {
    Object.assign(audit, own.value);
    audit.masked = own.masked;
  }
  let built = buildSealedReport(audit, rubric, history, readRoadmap(p), p.repo, storedAt, previousSealedReport(p, history), policyOwner);
  // Text the report adds beyond the audit's own, masked the same way, and listed with the rest.
  const extra = maskSecrets("the report", built.report, named).masked;
  if (extra.length) {
    audit.masked = [...(audit.masked ?? []), ...extra];
    built = buildSealedReport(audit, rubric, history, readRoadmap(p), p.repo, storedAt, previousSealedReport(p, history), policyOwner);
  }
  const report = maskSecrets("the report", built.report, named).value;
  const roadmap = maskSecrets("roadmap.json", built.roadmap, named).value;
  const line = maskSecrets("history.jsonl", built.line, named).value;
  const choices = built.choices;
  if (audit.masked?.length) log(`Masked ${audit.masked.length} secret-shaped ${audit.masked.length === 1 ? "value" : "values"} the repo's own text carried into the records; "About this report" says where.`);
  const errors = [
    ...consistencyErrors(audit, report, roadmap, choices),
    ...evidenceStampErrors(audit, { requireStamp: true }),
    ...danglingEvidence(report, audit).map((id) => `the report cites ${id}, which isn't in the audit`),
    ...explanationGaps(report, audit),
    ...groundGaps(report, audit),
    ...validateAgainst("report", report).map((e) => `report.json ${e}`),
    ...validateAgainst("roadmap", roadmap).map((e) => `roadmap.json ${e}`),
  ];
  if (errors.length) fail(`Seal refused. Fix these and seal again:\n- ${errors.join("\n- ")}`);
  const md = renderMarkdown(report, rubric);
  const html = renderHtml(report);
  audit.state = "sealed";
  const key = sealKey();
  const info = sealInfo();
  const sealed: AttestedSeal = {
    at: nowIso(),
    digest: "",
    reportJsonDigest: sha256(JSON.stringify(report, null, 2) + "\n"),
    reportMdDigest: sha256(md),
    reportHtmlDigest: sha256(html),
    roadmapItemsDigest: sha256(stableStringify(roadmap.items)),
    historyLineDigest: sha256(stableStringify(line)),
    keyed: info.keyed,
    attestation: info.attestation,
    method: info.method,
    ...(info.oidc ? { oidcIssuer: info.oidc.issuer, oidcSubject: info.oidc.subject, oidcTokenDigest: info.oidc.tokenDigest } : {}),
  };
  audit.sealed = sealed;
  audit.sealed.digest = auditDigest(audit, key);
  const auditErrors = validateAgainst("audit", audit);
  if (auditErrors.length) fail(`Internal error: the sealed audit doesn't match its schema:\n- ${auditErrors.join("\n- ")}`);
  const dir = storeAudit(p, audit, report, md, html);
  writeLatest(p, report, md, html);
  writeRoadmap(p, roadmap);
  appendHistory(p, line, named);
  // Ending the session also drops the user's yes to host mode, which is for one audit (SKILL.md
  // rule 2): the next one asks again.
  clearCurrent(p);
  tryRemoveTree(join(p.work, audit.id));
  tryRemoveTree(join(local.tree, ".."));
  log(`Sealed ${audit.id}: ${report.executive.heading}.`);
  return { report, markdown: md, dir };
}

// The values --registry-env passed, by name: finding one in a record refuses the seal.
export function namedValues(audit: Pick<Audit, "environment">): NamedValue[] {
  return audit.environment.registryEnv.map((name) => ({ name, value: process.env[name] ?? "" })).filter((n) => n.value);
}

export interface VerifyResult {
  ok: boolean;
  production: boolean;
  attestation: SealAttestation;
  ciAttested: boolean;
  lines: string[];
}

export function verifySeal(p: Paths, ref: string, opts: { releaseRepo?: string; releaseRef?: string; tierExternal: boolean; allowUnkeyed?: boolean }): VerifyResult {
  const { audit, dir } = loadSealedAudit(p, ref);
  const lines: string[] = [];
  let ok = true;
  if (audit.state !== "sealed" || !audit.sealed) return { ok: false, production: false, attestation: "local", ciAttested: false, lines: [`${audit.id} isn't sealed`] };
  const s = audit.sealed as AttestedSeal;
  const attestation = sealAttestationOf(s);
  const ciAttested = attestation === "ci-attested";
  const isOidc = attestation === "ci-attested" && sealMethodOf(s) === "oidc" && !s.keyed;
  const key = sealKey();
  // The audit file never chooses how it is checked: with a key configured, only a keyed seal counts.
  if (key && !s.keyed && !opts.allowUnkeyed) {
    ok = false;
    lines.push(`FAIL: SA_READINESS_SEAL_KEY is set, so ${audit.id}'s unkeyed seal isn't accepted. Seal audits where the key is set, such as CI, or pass --allow-unkeyed while audits are still sealed elsewhere.`);
  } else if (isOidc) {
    const oidcCheck = verifyOidcSealRecord(audit, s);
    if (!oidcCheck.ok) {
      ok = false;
      lines.push(`FAIL: ${audit.id} ${oidcCheck.reason}.`);
    } else {
      lines.push(`OK: ${audit.id} ci-attested OIDC seal matches (${s.oidcIssuer}, ${s.oidcSubject}).`);
    }
  } else if (key && !s.keyed) {
    if (auditDigest(audit, null) !== s.digest) {
      ok = false;
      lines.push(`FAIL: ${audit.id} was edited after sealing (digest mismatch).`);
    } else lines.push(`OK: ${audit.id} digest matches; accepted unkeyed because of --allow-unkeyed.`);
  } else if (s.keyed && !key) {
    ok = false;
    lines.push(`FAIL: ${audit.id} has a keyed seal; set SA_READINESS_SEAL_KEY to the key it was sealed with to verify it.`);
  } else if (auditDigest(audit, s.keyed ? key : null) !== s.digest) {
    ok = false;
    lines.push(`FAIL: ${audit.id} was edited after sealing (digest mismatch${s.keyed ? ", or the wrong key" : ""}).`);
  } else lines.push(`OK: ${audit.id} ${s.keyed ? "keyed seal (ci-attested)" : "digest (local, unkeyed)"} matches.`);
  if (!ciAttested) lines.push("NOTE: the seal is an unkeyed digest (local, not ci-attested): it catches edits, but anyone with the scripts could reseal an edited audit. Set SA_READINESS_SEAL_KEY or CI OIDC attestation for ci-attested seals required for Level 3 and Level 4 ledger runs.");
  const stampErrs = evidenceStampErrors(audit, { requireStamp: false });
  if (stampErrs.length) {
    ok = false;
    for (const err of stampErrs) lines.push(`FAIL: ${err}.`);
  }
  const rjText = readSealedFile(p, dir, "report.json");
  const mdText = readSealedFile(p, dir, "report.md");
  if (rjText === null || mdText === null) {
    ok = false;
    lines.push(`FAIL: ${rjText === null ? "report.json" : "report.md"} is missing from the sealed audit.`);
  } else if (sha256(rjText) !== audit.sealed.reportJsonDigest || sha256(mdText) !== audit.sealed.reportMdDigest) {
    ok = false;
    lines.push("FAIL: report.json or report.md was edited after sealing.");
  } else if (audit.sealed.reportHtmlDigest && sha256(readSealedFile(p, dir, "report.html") ?? "") !== audit.sealed.reportHtmlDigest) {
    ok = false;
    lines.push("FAIL: report.html is missing from the sealed audit or was edited after sealing.");
  } else lines.push("OK: report files match the seal.");
  const history = readHistory(p);
  const ownLine = history.find((h) => h.id === audit.id);
  if (!ownLine) {
    ok = false;
    lines.push(`FAIL: history.jsonl has no line for ${audit.id}.`);
  } else if (audit.sealed.historyLineDigest && sha256(stableStringify(ownLine)) !== audit.sealed.historyLineDigest) {
    ok = false;
    lines.push(`FAIL: ${audit.id}'s line in history.jsonl was edited after sealing.`);
  }
  const latestLine = [...history].reverse().find((h) => h.kind === "audit");
  if (latestLine?.id === audit.id) {
    const lj = join(p.latest, "report.json");
    const lm = join(p.latest, "report.md");
    if (!exists(lj) || !exists(lm)) {
      ok = false;
      lines.push("FAIL: .agent-readiness/latest/ is missing report.json or report.md.");
    } else if (sha256(readText(lj)) !== audit.sealed.reportJsonDigest || sha256(readText(lm)) !== audit.sealed.reportMdDigest) {
      ok = false;
      lines.push("FAIL: .agent-readiness/latest/ was edited after sealing.");
    } else if (audit.sealed.reportHtmlDigest && (!exists(join(p.latest, "report.html")) || sha256(readText(join(p.latest, "report.html"))) !== audit.sealed.reportHtmlDigest)) {
      ok = false;
      lines.push("FAIL: .agent-readiness/latest/report.html is missing or was edited after sealing.");
    }
    if (audit.sealed.roadmapItemsDigest && !exists(p.roadmap)) {
      ok = false;
      lines.push("FAIL: .agent-readiness/roadmap.json is missing; the latest audit sealed one.");
    } else if (audit.sealed.roadmapItemsDigest) {
      const rm = JSON.parse(readText(p.roadmap)) as { items: unknown };
      if (sha256(stableStringify(rm.items)) !== audit.sealed.roadmapItemsDigest) {
        ok = false;
        lines.push("FAIL: the roadmap's items were edited after sealing. Only an audit changes them; `readiness roadmap owner` and `targets` are the supported edits.");
      }
    }
  }
  const local = skillDigest();
  lines.push(local === audit.skill.scriptsDigest ? "OK: the local skill scripts match the ones that ran the audit." : "WARN: the local skill scripts differ from the ones that ran the audit.");
  const m = releaseManifest();
  if (opts.releaseRepo && opts.tierExternal) {
    // The ref is the one the skill was installed from. Without --release-ref it is the bundled tag,
    // which may not be published yet, and never a moving branch such as main.
    const refName = opts.releaseRef ?? m?.tag ?? null;
    if (!refName) {
      ok = false;
      lines.push(`FAIL: no release ref to check against: this copy ships no release manifest. Pass --release-ref with the tag or commit of ${opts.releaseRepo} you installed the skill from.`);
    } else {
      try {
        const remote = ghJson<{ content: string }>(["api", `repos/${opts.releaseRepo}/contents/software-factory/agent-readiness/skill/agent-readiness/RELEASE.json?ref=${encodeURIComponent(refName)}`]);
        const manifest = JSON.parse(Buffer.from(remote.content, "base64").toString("utf8")) as { scriptsDigest: string; tag: string };
        if (manifest.scriptsDigest === audit.skill.scriptsDigest) lines.push(`OK: scripts match the release manifest ${manifest.tag} at ${refName} in ${opts.releaseRepo}.`);
        else {
          ok = false;
          lines.push(`FAIL: scripts don't match the release manifest ${manifest.tag} at ${refName} in ${opts.releaseRepo}.`);
        }
      } catch (e) {
        ok = false;
        const message = (e as Error).message;
        if (/\b404\b|Not Found|No commit found/i.test(message)) lines.push(opts.releaseRef ? `FAIL: ${opts.releaseRepo} has no skill release manifest at ${refName}. Check the --release-ref tag or commit.` : `FAIL: ${opts.releaseRepo} has no ${refName} tag yet, so the published release can't be checked. Pass --release-ref with the tag or commit you installed the skill from.`);
        else lines.push(`FAIL: couldn't read the release manifest at ${refName} from ${opts.releaseRepo}: ${message}`);
      }
    }
  } else if (m) {
    if (m.scriptsDigest === audit.skill.scriptsDigest) lines.push(m.candidate ? `OK: scripts match the bundled manifest of release candidate ${m.tag}, which isn't tagged yet.` : `OK: scripts match the bundled release manifest ${m.tag} (pass --release-repo and --release-ref in the external-systems tier to check the published one).`);
    else {
      ok = false;
      lines.push(`FAIL: the scripts that ran this audit don't match the release manifest ${m.tag}; they were edited.`);
    }
  }
  if (audit.seed.pinned) lines.push("NOTE: this audit pinned its planted-fault seed (eval run), so it isn't a production result.");
  if (audit.clockPinned) lines.push("NOTE: this audit ran with SA_READINESS_NOW setting its clock (eval run), so it isn't a production result.");
  // Anyone can write a PR file, so outcomes read from one never stand as a production level.
  if (audit.outcomes?.source === "file") lines.push("NOTE: this audit's outcomes came from a recorded PR file, not GitHub, so it isn't a production result.");
  const production = !audit.seed.pinned && !audit.clockPinned && audit.outcomes?.source !== "file";
  return { ok, production, attestation, ciAttested: ok && ciAttested, lines };
}

export const MASKED_COMMAND = "not rerun: the seal masked a secret-shaped value in this command, so it can't run as written";

export interface RecheckOptions {
  runtime: string;
  image?: string;
  log: (s: string) => void;
}

export async function recheck(p: Paths, opts: RecheckOptions): Promise<{ line: HistoryLine; record: unknown }> {
  const { audit } = loadSealedAudit(p, "latest");
  const rubric = loadRubric(audit.rubric);
  const history = readHistory(p);
  const commit = gitOrThrow(["rev-parse", "HEAD"], p.repo).trim();
  for (const gone of reapOrphans(opts.runtime)) opts.log(`Removed ${gone}, left by an audit that was stopped before it could clean up.`);
  const comps = new Set(audit.profile!.components.filter((c) => c.assessed).map((c) => c.id));
  // A command the seal masked a value in can't be run as written; it is blocked, never failed.
  const masked = audit.contract.filter((c) => [c.command, ...Object.values(c.env ?? {})].some((t) => t.includes("[redacted:")));
  const root = tempDir("readiness-recheck-");
  const work: Audit = JSON.parse(JSON.stringify(audit)) as Audit;
  let exs: Executors | null = null;
  let judged: { r: PhaseResult; row: Evidence; j: Judgement }[];
  try {
    const copy = join(root.path, "work");
    const tree = join(root.path, "tree");
    exportTree(p.repo, commit, tree);
    if (exists(join(tree, ".git")) && !exists(join(tree, ".gitmodules"))) {
      exportTree(tree, commit, copy);
    } else {
      exportTree(p.repo, commit, copy);
    }
    exs = await checkExecutors(work, makeExecutors(work, copy, opts.runtime, opts.log, opts.image ?? audit.environment.imageOverride, undefined, audit.contract.some((c) => c.component === "*")), audit.profile!, opts.log);
    const run = exs;
    // The audit's own gate: its experiments, the tree its checks must leave alone, and the workspace
    // packages it recognises, so a recheck at the same commit can't read worse than the audit did.
    const results = await runContracts(run, audit.contract.filter((c) => !masked.includes(c)), {
      components: comps,
      reruns: rubric.attribution?.reruns ?? [],
      ground: (rex, r) => groundContext(work, rex, r, null),
      tree,
      workspacePackages: workspacePackages(copy, audit.profile!),
      budget: newBudget(rubric.budgets.componentMinutes, rubric.budgets.totalMinutes, budgetFloors(audit.profile!)),
      registryValues: registryValuesOf(audit),
      profile: audit.profile,
    });
    results.push(...masked.map((cmd): PhaseResult => ({ cmd, status: "not_run", outcome: null, diagnosis: null, note: MASKED_COMMAND, blocked: MASKED_COMMAND })));
    // A rerun's result is the command's: the last result for each command stands.
    const latest = [...new Map(results.map((r) => [r.cmd.id, r])).values()];
    judged = latest.map((r) => {
      const rex = r.executor ?? run.repo;
      const doctor = latest.find((d) => d.cmd.kind === "doctor" && (d.executor ?? run.repo) === rex);
      const row = phaseRow(rex, r, groundContext(work, rex, r, doctor ? { status: doctor.status, command: doctor.cmd.command } : null));
      return { r, row, j: judge(row, rubric) };
    });
    for (const { r, j } of judged) opts.log(`  ${r.cmd.kind.padEnd(9)} ${r.cmd.component.padEnd(12)} ${VERDICT_WORD[j.verdict]}`);
  } finally {
    try {
      exs?.close();
    } catch {
      // Teardown errors must not mask recheck results or skip root disposal.
    }
    root.dispose();
  }
  // Only the repo's fault lowers a level: a limit of this machine, a failure the audit can't pin on
  // the repo, and a command cut off or skipped prove nothing, and a rerun outside a clean container
  // can't carry the last audit's levels onto a new commit. On the host nothing is recorded as a
  // level at all, whatever passed.
  const failed = judged.filter((x) => x.j.verdict === "repo_fault").map((x) => x.r);
  const onHost = exs.groups.some((g) => g.ex.where !== "container" && !(g.ex.where === "disposable_vm" && g.ex.strength === "clean_replay"));
  const cutOff = judged.find((x) => x.j.verdict === "not_run" && !x.r.blocked)?.r;
  const held = judged.find((x) => x.j.verdict === "blocked" || x.j.verdict === "undetermined");
  const blockedBy = onHost ? "no container runtime on this machine" : held ? (held.r.blocked ?? held.j.reason) : cutOff ? `${cutOff.cmd.command} ${cutOff.note || "didn't run"}` : undefined;
  const unproven = onHost || (failed.length === 0 && Boolean(blockedBy));
  const lastLine = [...history].reverse().find((h) => h.id === audit.id);
  const levels: HistoryLine["levels"] = {};
  const undetermined: string[] = [];
  const scenarioLevels: HistoryLine["scenarioLevels"] = {};
  const base = compute(audit, rubric, history.filter((h) => h.id !== audit.id));
  // A recheck can lower a level or restore it, never raise it past the last audit's.
  for (const comp of comps) {
    const kinds = new Set(failed.filter((r) => r.cmd.component === comp || r.cmd.component === "*").map((r) => r.cmd.kind as string));
    const s = recheckStates(statesOf(base.states.get(comp)!) as Partial<Record<CondId, CondState>>, kinds);
    const last = (lastLine?.levels[comp] ?? base.levels.get(comp)?.level ?? 0) as Level;
    const wasUndetermined = lastLine ? Boolean(lastLine.undeterminedComponents?.includes(comp)) : Boolean(base.levels.get(comp)?.undetermined);
    if (!kinds.size && wasUndetermined) undetermined.push(comp);
    else levels[comp] = kinds.size ? capAt(componentLevel(rubric, s).level, last) : last;
    for (const sid of scenariosFor(rubric, audit.scenarios ?? [], comp)) {
      const lastScenario = (lastLine?.scenarioLevels?.[comp]?.[sid] ?? componentLevel(rubric, s, sid).level) as Level;
      (scenarioLevels[comp] ??= {})[sid] = capAt(componentLevel(rubric, s, sid).level, lastScenario);
    }
  }
  const active = new Set(lastLine?.active ?? [...comps]);
  const vals = [...active].map((id) => levels[id] ?? 0);
  const repoLevelNow = (vals.length ? Math.min(...vals) : 0) as Level;
  const id = `rck-${today()}-${audit.seed.pinned ? sha256(`${audit.id}:${nowIso()}`).slice(0, 4) : randomHex(2)}`;
  const firstFail = failed[0];
  const info = sealInfo();
  const line: AttestedHistoryLine = {
    id,
    kind: "recheck",
    date: today(),
    commit,
    rubric: audit.rubric,
    scriptsDigest: skillDigest(),
    result: failed.length ? "failed" : unproven ? "blocked" : "passed",
    note: firstFail ? `${firstFail.cmd.command} failed${firstFail.diagnosis ? `: ${firstFail.diagnosis.detail}` : ""}` : unproven ? `no level: the last audit's levels couldn't be proved here (${blockedBy})` : undefined,
    levels,
    ...(undetermined.length ? { undeterminedComponents: undetermined } : {}),
    repoLevel: repoLevelNow,
    ...(unproven ? { noLevel: true } : {}),
    scenarioLevels,
    shares: lastLine?.shares ?? {},
    active: [...active],
    outcomes: null,
    seedPinned: audit.seed.pinned,
    ...(audit.clockPinned ? { clockPinned: true } : {}),
    attestation: info.attestation,
    parentAuditId: audit.id,
    ...(audit.sealed?.digest ? { sealDigest: audit.sealed.digest } : {}),
  };
  const record = { schema: "agent-readiness/recheck@1", id, from: audit.id, at: nowIso(), commit, environment: work.environment, results: judged.map(({ r, row, j }) => ({ id: r.cmd.id, kind: r.cmd.kind, component: r.cmd.component, status: RECORD_WORD[j.verdict], exitCode: r.outcome?.exitCode ?? null, diagnosis: r.diagnosis, ...(j.verdict === "blocked" || j.verdict === "undetermined" ? { reason: j.reason } : {}), ...(r.blocked ? { blocked: r.blocked } : {}), ...(row.attribution ? { attribution: row.attribution } : {}), note: r.note })) };
  storeRecheck(p, id, record, namedValues(audit));
  appendHistory(p, line, namedValues(audit));
  return { line, record };
}
