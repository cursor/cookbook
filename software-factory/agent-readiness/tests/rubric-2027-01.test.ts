import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { citeOf } from "../skill/agent-readiness/scripts/lib/cite.ts";
import { evaluateCiAtHeadGround } from "../skill/agent-readiness/scripts/lib/gh.ts";
import { DEFAULT_Q6_THRESHOLDS, evaluateHeldOutQ6 } from "../skill/agent-readiness/scripts/lib/heldout.ts";
import type { HeldOutQ6Verdict } from "../skill/agent-readiness/scripts/lib/heldout.ts";
import { componentLevel, outcomeLevel, rubricL4Thresholds, rubricQ6Thresholds, statesOf } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS, detectPanelOverfitting, faultEstimate } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { DEFAULT_L4_THRESHOLDS, evaluateLevel4Outcomes, sealTeamTargets } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import type { ExtendedPrRecord, Filter } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import { latestRubricVersion, listRubricVersions, loadRubric, rubricDigest, rubricDir } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { LINT_CANARY_MISSING, componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { compute } from "../skill/agent-readiness/scripts/lib/seal.ts";
import { evaluateLevel4Ledger, weeklyRecheckStatus } from "../skill/agent-readiness/scripts/lib/session.ts";
import type { LedgerEntry } from "../skill/agent-readiness/scripts/lib/session.ts";
import type { Audit, AuditServiceCheckRecord, CondId, CondState, OutcomeStats } from "../skill/agent-readiness/scripts/lib/types.ts";
import { judgeServiceCheck } from "../skill/agent-readiness/scripts/lib/verdict.ts";
import { makeAudit, outcomes, reportFor, stats } from "./helpers.ts";

const r2027 = loadRubric("2027-01");
const r2026 = loadRubric("2026-12-beta");

const FROZEN_DIGESTS: Record<string, string> = {
  "2026-10-alpha": "31fa515a4a6534af355c6eff1cee4265631560acf72705c6f7f3a2b13b8e903b",
  "2026-11-alpha": "a294a6f6484e43165327514a06f8ef4db3a01e97f4b01a0c1a31950822e7d302",
  "2026-11-beta": "94ab585ab38c8238bce13b4131db8ba1e9752ea1a56821619856a533b72d294a",
  "2026-12-beta": "1e5a8c061f7c064c5d0e0492a3103172d055cc6a3d04d7f545f32e3c8acdc917",
};

const PR_FILTER: Filter = { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] };

function makePrs(opts: {
  agentCount: number;
  controlCount: number;
  agentMerged?: number;
  agentFirstPass?: number;
  agentCr?: number;
  agentReverted?: number;
  agentStaleOpen?: number;
  agentRecentOpen?: number;
  agentMergeDays?: number;
  controlMergeDays?: number;
  asOf?: string;
}): ExtendedPrRecord[] {
  const asOfMs = Date.parse(opts.asOf ?? "2027-03-01T00:00:00Z");
  const DAY = 86_400_000;
  const iso = (ms: number) => new Date(ms).toISOString();
  const out: ExtendedPrRecord[] = [];
  let num = 1;

  const agentMerged = opts.agentMerged ?? opts.agentCount;
  const agentFirstPass = opts.agentFirstPass ?? opts.agentCount;
  const agentCr = opts.agentCr ?? Math.floor(opts.agentCount * 0.1);
  const agentReverted = opts.agentReverted ?? 0;
  const agentStaleOpen = opts.agentStaleOpen ?? 0;
  const agentRecentOpen = opts.agentRecentOpen ?? 0;
  const agentMergeDays = opts.agentMergeDays ?? 1;
  const controlMergeDays = opts.controlMergeDays ?? 1;

  for (let i = 0; i < opts.agentCount; i++) {
    const isMerged = i < agentMerged;
    const isStaleOpen = !isMerged && i < agentMerged + agentStaleOpen;
    const isRecentOpen = !isMerged && !isStaleOpen && i < agentMerged + agentStaleOpen + agentRecentOpen;
    const createdMs = isRecentOpen ? asOfMs - 0.5 * DAY : asOfMs - (20 + (i % 15)) * DAY;
    const mergedMs = isMerged ? createdMs + agentMergeDays * DAY : null;
    out.push({
      number: num++,
      headRefName: `cursor/task-${i}`,
      author: "agent-dev",
      labels: [],
      createdAt: iso(createdMs),
      mergedAt: mergedMs ? iso(mergedMs) : null,
      state: isMerged ? "MERGED" : isStaleOpen || isRecentOpen ? "OPEN" : "CLOSED",
      files: ["app/src/index.ts"],
      firstCheck: i < agentFirstPass ? "success" : "failure",
      changesRequested: i < agentCr,
      additions: 30,
      deletions: 10,
      revertedAt: isMerged && i < agentReverted ? iso(mergedMs! + 2 * DAY) : null,
      revertedBy: isMerged && i < agentReverted ? `#9${i}` : undefined,
    });
  }

  for (let i = 0; i < opts.controlCount; i++) {
    const createdMs = asOfMs - (20 + (i % 15)) * DAY;
    const mergedMs = createdMs + controlMergeDays * DAY;
    const isMerged = i < Math.floor(opts.controlCount * 0.9);
    out.push({
      number: num++,
      headRefName: `feat/human-${i}`,
      author: "human-dev",
      labels: [],
      createdAt: iso(createdMs),
      mergedAt: isMerged ? iso(mergedMs) : null,
      state: isMerged ? "MERGED" : "CLOSED",
      files: ["app/src/index.ts"],
      firstCheck: i < Math.floor(opts.controlCount * 0.85) ? "success" : "failure",
      changesRequested: i < Math.floor(opts.controlCount * 0.15),
      additions: 35,
      deletions: 12,
      revertedAt: null,
    });
  }
  return out;
}

function passingQ6(): HeldOutQ6Verdict {
  const tasks = Array.from({ length: 12 }, (_, i) => ({
    commit: `c${String(i).padStart(7, "0")}`,
    date: "2027-01-15",
    subject: `fix ${i}`,
    sourceFiles: ["app/src/a.ts"],
    testFiles: ["app/test/a.test.ts"],
    result: "eligible" as const,
    why: "eligible" as const,
    reason: "eligible",
    withTests: { planted: 3, caught: 3, survived: 0, notRun: 0 },
    heldBack: { planted: 3, caught: 2, survived: 1, notRun: 0 },
  }));
  return evaluateHeldOutQ6(
    {
      state: "measured",
      reason: "measured 12 tasks",
      tasks,
      attrition: {
        totalProductionChanges: 14,
        withTestChanges: 12,
        withoutTestChanges: 2,
        attemptedCandidates: 12,
        eligibleTasks: 12,
        nonQualifyingTotal: 2,
        attritionCount: 0,
        attritionRate: 0,
        byWhy: {},
      },
      cleanHead: { runs: 5, passed: 5, failed: 0, timeouts: 0, flaky: false, flakeRate: 0, failingTests: [] },
      nonQualifierSample: { sampledChanges: 2, attemptedChanges: 2, faultsPerChange: 3, tally: { planted: 6, caught: 5, survived: 1, notRun: 0 }, catchRate: 5 / 6, changes: [] },
      fullSuiteBootstrap: { clusters: 12, faultsDecided: 36, faultsCaught: 33, pointEstimate: 33 / 36, lowerBound: 0.82, upperBound: 0.98, oneSidedLower: 0.84, confidence: 0.95, resamples: 2000 },
      heldBackBootstrap: { clusters: 12, faultsDecided: 36, faultsCaught: 24, pointEstimate: 24 / 36, lowerBound: 0.55, upperBound: 0.78, oneSidedLower: 0.57, confidence: 0.95, resamples: 2000 },
    },
    rubricQ6Thresholds(r2027),
  );
}

function passingLedgerEntries(): LedgerEntry[] {
  return [
    { id: "aud-w1", kind: "audit", date: "2027-01-04", commit: "aaa1111", rubric: "2027-01", scriptsDigest: "d", result: "sealed", levels: { app: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", outcomes: { window: "2027-01-04 to 2027-02-01", source: "gh" } },
    { id: "rck-w1-1", kind: "recheck", date: "2027-01-11", commit: "aaa1112", rubric: "2027-01", scriptsDigest: "d", result: "passed", levels: { app: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w1" },
    { id: "rck-w1-2", kind: "recheck", date: "2027-01-18", commit: "aaa1113", rubric: "2027-01", scriptsDigest: "d", result: "passed", levels: { app: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w1" },
    { id: "rck-w1-3", kind: "recheck", date: "2027-01-25", commit: "aaa1114", rubric: "2027-01", scriptsDigest: "d", result: "passed", levels: { app: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w1" },
    { id: "aud-w2", kind: "audit", date: "2027-02-01", commit: "bbb2221", rubric: "2027-01", scriptsDigest: "d", result: "sealed", levels: { app: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", outcomes: { window: "2027-02-01 to 2027-03-01", source: "gh" } },
    { id: "rck-w2-1", kind: "recheck", date: "2027-02-08", commit: "bbb2222", rubric: "2027-01", scriptsDigest: "d", result: "passed", levels: { app: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w2" },
    { id: "rck-w2-2", kind: "recheck", date: "2027-02-15", commit: "bbb2223", rubric: "2027-01", scriptsDigest: "d", result: "passed", levels: { app: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w2" },
    { id: "rck-w2-3", kind: "recheck", date: "2027-02-22", commit: "bbb2224", rubric: "2027-01", scriptsDigest: "d", result: "passed", levels: { app: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w2" },
    { id: "rck-w2-4", kind: "recheck", date: "2027-02-28", commit: "bbb2225", rubric: "2027-01", scriptsDigest: "d", result: "passed", levels: { app: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w2" },
  ];
}

function passingL3States(): Partial<Record<CondId, CondState>> {
  return {
    "clean.install": "met",
    "clean.build": "met",
    "clean.test": "met",
    "clean.offline": "met",
    commands: "met",
    faults: "met",
    instructions: "met",
    safety: "met",
    lockfile: "met",
    "service.emulated_deps": "met",
    "service.offline_stubs": "met",
    "service.boot_smoke": "met",
    "service.migrations_and_contracts": "met",
    held_out: "met",
    "api.external_fidelity": "met",
    "api.breaking_diff": "met",
    "safety.blast_radius": "met",
    ci_at_head: "met",
    revert_rate: "met",
    isolation: "met",
  };
}

describe("rubric 2027-01 freeze & base-plus-delta invariants", () => {
  test("latestRubricVersion() resolves 2027-01 and preserves exact frozen digests for 2026-10-alpha..2026-12-beta", () => {
    assert.equal(latestRubricVersion(), "2027-01");
    assert.deepEqual(listRubricVersions(), ["2026-10-alpha", "2026-11-alpha", "2026-11-beta", "2026-12-beta", "2027-01"]);
    for (const [v, digest] of Object.entries(FROZEN_DIGESTS)) {
      assert.equal(rubricDigest(v), digest, `frozen rubric ${v} digest must never change`);
    }
    const raw = JSON.parse(readFileSync(join(rubricDir(), "2027-01.json"), "utf8")) as Record<string, unknown>;
    assert.equal(raw.extends, "2026-12-beta");
    assert.deepEqual(raw.budgets, r2026.budgets, "2027-01.json keeps explicit budgets for instrument-freeze ledger");
    assert.equal((r2027 as unknown as Record<string, unknown>).extends, undefined);
    assert.equal(rubricDigest("2027-01").length, 64);
  });

  test("locks calibrated AR-01 Q3 thresholds, canaries, D4=B stratified sampling, and 0.3 citations", () => {
    assert.deepEqual(r2027.mutation.estimate, AR01_Q3_ESTIMATE_RULE);
    assert.equal(r2027.mutation.minForPass, AR01_Q3_MIN_FOR_PASS);
    assert.equal(r2027.mutation.freshSaltFraction, 0.25);
    assert.equal(r2027.mutation.stratifiedSampling, true);
    assert.equal(r2027.mutation.persistMissedSites, true);
    assert.equal(r2027.mutation.recordReach, true);
    assert.deepEqual(r2027.canary, { typecheck: true, typecheckDirs: 3, lint: true });
    assert.deepEqual(rubricQ6Thresholds(r2027), DEFAULT_Q6_THRESHOLDS);
    assert.deepEqual(rubricL4Thresholds(r2027), DEFAULT_L4_THRESHOLDS);
    for (const c of Object.keys(r2027.conditions)) {
      assert.match(citeOf(c) ?? "", /^AR-01@\d+(\.\d+)* Q\d+$/, `condition ${c} must have an AR-01 citation`);
    }
  });
});

describe("rubric 2027-01 Level 2: D2=A per-component lockfiles & D3=A archetype-scoped service gates", () => {
  test("D2=A gates per-component lockfiles at standard Level 2 while 2026-12-beta leaves them non-gating", () => {
    const base = makeAudit({ rubric: "2027-01", components: [{ id: "lib", share: 1, faults: "pass", archetype: "library" }], lockfile: "fail" });
    const s2027 = statesOf(componentStates(base, r2027, "lib"));
    const l2027 = componentLevel(r2027, s2027, undefined, { archetype: "library" });
    assert.equal(l2027.level, 1);
    assert.deepEqual(l2027.missing, ["lockfile"]);

    const legacy = { ...base, rubric: "2026-12-beta" };
    const s2026 = statesOf(componentStates(legacy, r2026, "lib"));
    assert.equal(componentLevel(r2026, s2026).level, 2, "2026-12-beta keeps lockfiles out of standard Level 2");
  });

  test("D3=A requires all 4 service.* checks for service/app components and grants exempt: library_component to pure libraries", () => {
    // Pure library: exempt from service.* gates -> reaches Level 2.
    const libAudit = makeAudit({ rubric: "2027-01", components: [{ id: "core-lib", share: 1, faults: "pass", archetype: "library" }] });
    const libStates = componentStates(libAudit, r2027, "core-lib");
    assert.match(libStates["service.boot_smoke"].reason, /exempt: library_component/);
    assert.equal(componentLevel(r2027, statesOf(libStates), undefined, { archetype: "library" }).level, 2);

    // Service component with no service checks run -> held at Level 1 (couldBe: 2).
    const svcMissing = makeAudit({ rubric: "2027-01", components: [{ id: "orders-api", share: 1, faults: "pass", archetype: "service" }] });
    const svcMissingLevel = componentLevel(r2027, statesOf(componentStates(svcMissing, r2027, "orders-api")), undefined, { archetype: "service" });
    assert.deepEqual([svcMissingLevel.level, svcMissingLevel.couldBe], [1, 2]);
    assert.deepEqual(svcMissingLevel.unknown, ["service.emulated_deps", "service.offline_stubs", "service.boot_smoke", "service.migrations_and_contracts"]);

    // Service component failing boot_smoke -> held at Level 1 (couldBe: null).
    const checks = (bootOutcome: AuditServiceCheckRecord["outcome"]): AuditServiceCheckRecord[] => [
      { checkId: "service.emulated_deps", component: "orders-api", outcome: "pass", summary: "2 consecutive clean offline runs passed" },
      { checkId: "service.offline_stubs", component: "orders-api", outcome: "pass", summary: "MSW offline stubs verified" },
      { checkId: "service.boot_smoke", component: "orders-api", outcome: bootOutcome, summary: bootOutcome === "pass" ? "booted offline, smoke passed, zero orphans" : "readiness probe timed out" },
      { checkId: "service.migrations_and_contracts", component: "orders-api", outcome: "pass", summary: "migrations applied & OpenAPI spec valid" },
    ];
    svcMissing.serviceChecks = { "orders-api": checks("not_met") };
    const svcFailed = componentLevel(r2027, statesOf(componentStates(svcMissing, r2027, "orders-api")), undefined, { archetype: "service" });
    assert.deepEqual([svcFailed.level, svcFailed.couldBe, svcFailed.missing], [1, null, ["service.boot_smoke"]]);

    // Service component with Testcontainers blocked on laptop -> blocked (couldBe: 2, not Level 0 / not_met).
    svcMissing.serviceChecks = {
      "orders-api": [
        { checkId: "service.emulated_deps", component: "orders-api", outcome: "blocked", blockedReason: "nested_runtime_unavailable", summary: "Testcontainers requires Docker on disposable VM/CI" },
        ...checks("pass").slice(1),
      ],
    };
    const svcBlocked = componentStates(svcMissing, r2027, "orders-api");
    assert.equal(svcBlocked["service.emulated_deps"].state, "blocked");
    assert.deepEqual([componentLevel(r2027, statesOf(svcBlocked), undefined, { archetype: "service" }).level, componentLevel(r2027, statesOf(svcBlocked), undefined, { archetype: "service" }).couldBe], [1, 2]);

    // Service component passing all 4 -> Level 2.
    svcMissing.serviceChecks = { "orders-api": checks("pass") };
    assert.equal(componentLevel(r2027, statesOf(componentStates(svcMissing, r2027, "orders-api")), undefined, { archetype: "service" }).level, 2);

    // Ambiguous / undetermined archetype never silently gets library exemption.
    const ambig = makeAudit({ rubric: "2027-01", components: [{ id: "mystery", share: 1, faults: "pass", archetype: "undetermined" }] });
    const ambigStates = componentStates(ambig, r2027, "mystery");
    assert.equal(ambigStates["service.boot_smoke"].state, "unknown");
    assert.equal(componentLevel(r2027, statesOf(ambigStates), undefined, { archetype: "undetermined" }).level, 1);

    // Single-owner verdict mapping for service checks.
    assert.equal(judgeServiceCheck({ outcome: "exempt", summary: "exempt: library_component" }).verdict, "pass");
    assert.equal(judgeServiceCheck({ outcome: "not_met", summary: "smoke failed" }).verdict, "repo_fault");
    assert.equal(judgeServiceCheck({ outcome: "blocked", blockedReason: "nested_runtime_unavailable", summary: "no docker" }).verdict, "blocked");
    assert.equal(judgeServiceCheck({ outcome: "undetermined", summary: "ambiguous" }).verdict, "undetermined");
  });

  test("calibrated Q3 batch-only stops, fresh-salt overfitting warnings, and lint canary gate Level 2", () => {
    // Off-batch stop resolves inconclusive -> unknown, never Level 2.
    const offBatch = makeAudit({ rubric: "2027-01", components: [{ id: "app", share: 1, faults: "pass" }] });
    const ev = offBatch.evidence.find((e) => e.condition === "faults")!;
    ev.estimate = faultEstimate(7, 7, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS);
    const st = componentStates(offBatch, r2027, "app");
    assert.equal(st.faults.state, "unknown");
    assert.match(st.faults.reason, /off-batch/);

    // Fresh-salt overfitting warning surfaces on strong fixed panel when fresh slice drops sharply.
    const overfit = detectPanelOverfitting({ caught: 14, decided: 15 }, { caught: 1, decided: 5 });
    assert.equal(overfit.detected, true);

    // Missing lint canary holds commands unknown under 2027-01, while 2026-12-beta ignores lint canary.
    const noLintCanary = makeAudit({ rubric: "2027-01", components: [{ id: "app", share: 1, lint: "pass", lintCanary: "none", faults: "pass" }] });
    assert.equal(componentStates(noLintCanary, r2027, "app").commands.state, "unknown");
    assert.equal(componentStates(noLintCanary, r2027, "app").commands.reason, LINT_CANARY_MISSING);
    assert.equal(componentStates({ ...noLintCanary, rubric: "2026-12-beta" }, r2026, "app").commands.state, "met");

    // Failing lint canary fails commands -> holds Level 1.
    const failLintCanary = makeAudit({ rubric: "2027-01", components: [{ id: "app", share: 1, lint: "pass", lintCanary: "fail", faults: "pass" }] });
    assert.equal(componentStates(failLintCanary, r2027, "app").commands.state, "not_met");
    assert.equal(componentLevel(r2027, statesOf(componentStates(failLintCanary, r2027, "app"))).level, 1);
  });
});

describe("rubric 2027-01 scored Level 3 & statistical Level 4", () => {
  test("scored Level 3 requires Q6, Path A external fidelity, API breaking diff, blast radius, CI-at-HEAD, ci-attested seal, owner, and 14d revert ceiling; team targets never decide Level 3", () => {
    const q6 = passingQ6();
    const ciAtHead = evaluateCiAtHeadGround(
      { repoSlug: "example-org/example", commit: "abc1234def", ciStatus: "pass", checks: [{ source: "check_run", name: "ci", runState: "completed", conclusion: "success" }], passed: 1, failed: 0, pending: 0, cancelled: 0, skipped: 0, detail: "1 passing check" },
      true,
    );
    const baseInput = {
      level2: true,
      targets: null, // Team targets are ABSENT and must NOT hold back Level 3!
      outcomes: { agent: { ...stats(25, 22, 20, 2), reverted: 1, revertKnown: 25 }, control: stats(40, 35, 30, 5), windowDays: 28 },
      previousAtLevel3: null,
      owner: "Platform team",
      states: passingL3States(),
      sealAttestation: "ci-attested" as const,
      heldOutQ6: q6,
      ciAtHead,
      blastRadius: { checkId: "safety.blast_radius" as const, outcome: "pass" as const, summary: "branch protection, CODEOWNERS, minimal CI permissions/OIDC verified" },
    };

    // All Level 3 requirements met with targets: null -> reaches Level 3 (held from Level 4 by missing L4 ledger/parity).
    const l3 = outcomeLevel(r2027, baseInput);
    assert.equal(l3.level, 3);

    // Local unkeyed seal cannot award Level 3.
    const localSeal = outcomeLevel(r2027, { ...baseInput, sealAttestation: "local" });
    assert.equal(localSeal.level, null);
    assert.ok(localSeal.reasons.some((r) => /ci-attested seal/.test(r.text)));

    // Fewer than 10 held-out Q6 tasks -> not_measured -> stays Level 2.
    const tooFewQ6 = outcomeLevel(r2027, { ...baseInput, heldOutQ6: { ...q6, verdict: "not_measured", evaluatedTasks: 6, reasons: ["only 6 evaluated held-out tasks; at least 10 are required"] } });
    assert.equal(tooFewQ6.level, null);
    assert.ok(tooFewQ6.reasons.some((r) => r.state === "not_measured" && /at least 10/.test(r.text)));

    // Path A external-API fidelity failure holds Level 3.
    const extFail = outcomeLevel(r2027, { ...baseInput, states: { ...passingL3States(), "api.external_fidelity": "not_met" } });
    assert.equal(extFail.level, null);
    assert.ok(extFail.reasons.some((r) => r.state === "not_met" && r.condition === "api.external_fidelity"));

    // API breaking-change diff failure holds Level 3.
    const brkFail = outcomeLevel(r2027, { ...baseInput, states: { ...passingL3States(), "api.breaking_diff": "not_met" } });
    assert.equal(brkFail.level, null);
    assert.ok(brkFail.reasons.some((r) => r.state === "not_met" && r.condition === "api.breaking_diff"));

    // Blast radius failure holds Level 3.
    const brFail = outcomeLevel(r2027, { ...baseInput, blastRadius: { checkId: "safety.blast_radius", outcome: "not_met", summary: "missing CODEOWNERS for .cursor/" } });
    assert.equal(brFail.level, null);
    assert.ok(brFail.reasons.some((r) => r.state === "not_met" && r.condition === "safety.blast_radius"));

    // CI-at-HEAD divergence holds Level 3.
    const ciDiverged = evaluateCiAtHeadGround(
      { repoSlug: "example-org/example", commit: "abc1234def", ciStatus: "failed", checks: [{ source: "check_run", name: "ci", runState: "completed", conclusion: "failure" }], passed: 0, failed: 1, pending: 0, cancelled: 0, skipped: 0, detail: "1 failed check" },
      true,
    );
    const ciFail = outcomeLevel(r2027, { ...baseInput, ciAtHead: ciDiverged });
    assert.equal(ciFail.level, null);
    assert.ok(ciFail.reasons.some((r) => r.state === "not_met" && r.condition === "ci_at_head"));

    // 14-day revert rate > 5% holds Level 3.
    const highRevert = outcomeLevel(r2027, { ...baseInput, outcomes: { agent: { ...stats(20, 20, 18, 1), reverted: 3, revertKnown: 20 }, control: stats(40, 35, 30, 5), windowDays: 28 } });
    assert.equal(highRevert.level, null);
    assert.ok(highRevert.reasons.some((r) => r.state === "not_met" && r.condition === "revert_rate"));
  });

  test("scored Level 4 requires 2 contiguous 28d ci-attested ledger windows, weekly recheck, >=2x volume, Newcombe-Wilson parity, review capacity, isolation, and optional sealed team targets", () => {
    const asOf = "2027-03-01T00:00:00Z";
    const prs = makePrs({ agentCount: 80, controlCount: 80, agentMerged: 78, agentFirstPass: 77, agentCr: 4, agentReverted: 0, asOf });
    const l4Eval = evaluateLevel4Outcomes({ prs, filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027) });
    assert.equal(l4Eval.verdict, "met", l4Eval.reasons.join("; "));

    const ledgerEntries = passingLedgerEntries();
    const ledgerAnchor = evaluateLevel4Ledger(ledgerEntries, "app", { requiredWindows: 2, windowDays: 28, maxRecheckIntervalDays: 7 });
    assert.equal(ledgerAnchor.anchored, true, ledgerAnchor.reasons.join("; "));
    const weekly = weeklyRecheckStatus(ledgerEntries, { asOf, maxIntervalDays: 7 });
    assert.equal(weekly.current, true, weekly.reasons.join("; "));

    const q6 = passingQ6();
    const ciAtHead = evaluateCiAtHeadGround(
      { repoSlug: "example-org/example", commit: "bbb2225", ciStatus: "pass", checks: [{ source: "check_run", name: "ci", runState: "completed", conclusion: "success" }], passed: 1, failed: 0, pending: 0, cancelled: 0, skipped: 0, detail: "1 passing check" },
      true,
    );
    const baseline = stats(30, 27, 26, 3);

    const baseL4Input = {
      level2: true,
      targets: null,
      outcomes: { agent: { ...stats(80, 78, 77, 4), reverted: 0, revertKnown: 78 }, control: stats(80, 72, 68, 12), windowDays: 28 },
      previousAtLevel3: baseline,
      level3Run: [baseline],
      owner: "Platform team",
      states: passingL3States(),
      sealAttestation: "ci-attested" as const,
      heldOutQ6: q6,
      ciAtHead,
      blastRadius: { checkId: "safety.blast_radius" as const, outcome: "pass" as const, summary: "all blast-radius controls enforced" },
      level4Outcomes: l4Eval,
      ledgerAnchor,
      weeklyRecheck: weekly,
      isolationMet: true,
    };

    // Reaches Level 4 without optional sealed team targets.
    assert.deepEqual(outcomeLevel(r2027, baseL4Input), { level: 4, reasons: [] });

    // Fails Level 4 when volume < 2x baseline (30 * 2 = 60; 45 < 60 -> stays at Level 3).
    const lowVolPrs = makePrs({ agentCount: 45, controlCount: 80, agentMerged: 44, agentFirstPass: 44, agentCr: 2, agentReverted: 0, asOf });
    const lowVolEval = evaluateLevel4Outcomes({ prs: lowVolPrs, filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027) });
    const lowVol = outcomeLevel(r2027, { ...baseL4Input, level4Outcomes: lowVolEval, outcomes: { ...baseL4Input.outcomes, agent: { ...stats(45, 44, 44, 2), reverted: 0, revertKnown: 44 } } });
    assert.equal(lowVol.level, 3);
    assert.ok(lowVol.reasons.some((r) => /at least 60 agent PRs/.test(r.text)));

    // Fails Level 4 when isolation is not met (stays at Level 3).
    const noIso = outcomeLevel(r2027, { ...baseL4Input, isolationMet: false, states: { ...passingL3States(), isolation: "not_met" } });
    assert.equal(noIso.level, 3);
    assert.ok(noIso.reasons.some((r) => r.condition === "isolation" && r.state === "not_met"));

    // Fails Level 4 when review-capacity guard breaches (merge latency ratio > 1.5x).
    const slowPrs = makePrs({ agentCount: 80, controlCount: 80, agentMerged: 78, agentFirstPass: 77, agentCr: 4, agentReverted: 0, agentMergeDays: 5, controlMergeDays: 1, asOf });
    const slowEval = evaluateLevel4Outcomes({ prs: slowPrs, filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027) });
    assert.equal(slowEval.reviewCapacity.met, false);
    const slowRes = outcomeLevel(r2027, { ...baseL4Input, level4Outcomes: slowEval });
    assert.equal(slowRes.level, 3);

    // Optional sealed team targets: met -> Level 4; missed -> holds at Level 3 (never drops below Level 3!).
    const goodTargets = sealTeamTargets({ mergeRate: 0.8, firstPass: 0.8, maxChangesRequested: 0.2, minAgentPrs: 20 }, "eng-lead", asOf);
    const l4WithGoodTargets = evaluateLevel4Outcomes({ prs, filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027), sealedTeamTargets: goodTargets });
    assert.equal(outcomeLevel(r2027, { ...baseL4Input, level4Outcomes: l4WithGoodTargets, sealedTeamTargets: goodTargets }).level, 4);

    const strictTargets = sealTeamTargets({ mergeRate: 0.99, firstPass: 0.99, maxChangesRequested: 0.01, minAgentPrs: 20 }, "eng-lead", asOf);
    const l4WithStrictTargets = evaluateLevel4Outcomes({ prs, filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027), sealedTeamTargets: strictTargets });
    const heldByTeamTargets = outcomeLevel(r2027, { ...baseL4Input, level4Outcomes: l4WithStrictTargets, sealedTeamTargets: strictTargets });
    assert.equal(heldByTeamTargets.level, 3, "strict sealed team targets hold Level 4 but never decide Level 3");
  });

  test("compute() and audit.schema.json validate both legacy 2026-12-beta and full 2027-01 audits end-to-end", () => {
    const legacy = makeAudit({ rubric: "2026-12-beta", components: [{ id: "app", share: 1, faults: "pass" }] });
    assert.deepEqual(validateAgainst("audit", legacy), []);
    assert.equal(reportFor(legacy).maturity.level, 2);

    const asOf = "2027-03-01T00:00:00Z";
    const prs = makePrs({ agentCount: 80, controlCount: 80, agentMerged: 78, agentFirstPass: 77, agentCr: 4, agentReverted: 0, asOf });
    const l4Eval = evaluateLevel4Outcomes({ prs, filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027) });
    assert.equal(l4Eval.verdict, "met", l4Eval.reasons.join("; "));
    const ledgerEntries = passingLedgerEntries();
    const ledgerAnchor = evaluateLevel4Ledger(ledgerEntries, "app", { requiredWindows: 2, windowDays: 28, maxRecheckIntervalDays: 7 });
    const weekly = weeklyRecheckStatus(ledgerEntries, { asOf, maxIntervalDays: 7 });
    const q6 = passingQ6();
    const agentStats: OutcomeStats = { ...stats(80, 78, 77, 4), reverted: 0, revertKnown: 78 };
    const o = outcomes("2027-02-01", "2027-03-01", stats(80, 78, 77, 4), stats(80, 72, 68, 12), { app: stats(80, 78, 77, 4) });
    o.agent = agentStats;
    o.byComponent.app = agentStats;
    o.window.days = 28;

    const full2027: Audit = makeAudit({ rubric: "2027-01", components: [{ id: "app", share: 1, faults: "pass", archetype: "service" }], outcomes: o });
    full2027.archetypes = {
      app: { component: "app", path: "app", archetype: "service", source: "structural", exempt: null, requiresServiceGates: true },
    };
    full2027.serviceChecks = {
      app: [
        { checkId: "service.emulated_deps", component: "app", outcome: "pass", summary: "2x resettable offline compose runs passed" },
        { checkId: "service.offline_stubs", component: "app", outcome: "pass", summary: "Prism stubs verified offline" },
        { checkId: "service.boot_smoke", component: "app", outcome: "pass", summary: "offline boot, smoke path, zero orphans" },
        { checkId: "service.migrations_and_contracts", component: "app", outcome: "pass", summary: "migrations and OpenAPI spec valid" },
        { checkId: "api.external_fidelity", component: "app", outcome: "pass", summary: "Path A pinned contract verified" },
        { checkId: "api.breaking_diff", component: "app", outcome: "pass", summary: "no breaking OpenAPI changes" },
      ],
    };
    full2027.heldOut = {
      scored: true,
      window: { from: "2026-12-01", to: "2027-03-01" },
      components: [
        {
          component: "app",
          state: "measured",
          reason: "12 evaluated tasks",
          candidates: 12,
          tasks: [],
          withTests: { planted: 36, caught: 33, survived: 3, notRun: 0 },
          heldBack: { planted: 36, caught: 24, survived: 12, notRun: 0 },
          durationMs: 12000,
          q6: {
            verdict: q6.verdict,
            evaluatedTasks: q6.evaluatedTasks,
            minTasksRequired: q6.minTasksRequired,
            attritionRate: q6.attritionRate,
            cleanHeadFlakeRate: q6.cleanHeadFlakeRate,
            nonQualifierCatchRate: q6.nonQualifierCatchRate,
            reasons: q6.reasons,
          },
        },
      ],
    };
    full2027.blastRadius = { checkId: "safety.blast_radius", outcome: "pass", summary: "branch protection, CODEOWNERS, minimal CI permissions/OIDC enforced" };
    full2027.ciAtHead = evaluateCiAtHeadGround(
      { repoSlug: "example-org/example", commit: full2027.repo.commit, ciStatus: "pass", checks: [{ source: "check_run", name: "ci", runState: "completed", conclusion: "success" }], passed: 1, failed: 0, pending: 0, cancelled: 0, skipped: 0, detail: "all checks green" },
      true,
    );
    full2027.signals = [{ id: "isolation", label: "Worktree and port isolation", found: true, detail: "dynamic ports and relative paths" }];
    full2027.level4Outcomes = { app: l4Eval };
    full2027.ledger = { branch: "agent-readiness/history", byComponent: { app: ledgerAnchor }, weeklyRecheck: weekly };
    full2027.sealed = {
      at: asOf,
      digest: "a".repeat(64),
      reportJsonDigest: "b".repeat(64),
      reportMdDigest: "c".repeat(64),
      keyed: true,
      attestation: "ci-attested",
      method: "hmac",
    };

    assert.deepEqual(validateAgainst("audit", full2027), []);

    const fullReport = reportFor(full2027);
    assert.equal(fullReport.details.heldOut?.scored, true);
    assert.deepEqual(validateAgainst("report", fullReport), []);

    const prevLine = {
      id: "aud-w1",
      kind: "audit" as const,
      date: "2027-01-04",
      commit: "aaa1111",
      rubric: "2027-01",
      scriptsDigest: "d",
      result: "sealed" as const,
      levels: { app: 3 as const },
      repoLevel: 3 as const,
      scenarioLevels: {},
      shares: { app: 1 },
      active: ["app"],
      outcomes: { window: "2027-01-04 to 2027-02-01", agent: stats(20, 18, 17, 2), control: stats(30, 27, 25, 3), byComponent: { app: stats(20, 18, 17, 2) }, source: "gh" as const },
      seedPinned: false,
      attestation: "ci-attested" as const,
    };

    const computed = compute(full2027, r2027, [prevLine], null, "Platform team");
    assert.equal(computed.levels.get("app")!.level, 4);
    assert.equal(computed.repo.level, 4);
  });
});
