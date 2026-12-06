import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { explanationGaps } from "../skill/agent-readiness/scripts/lib/explain.ts";
import { evaluateCiAtHeadGround } from "../skill/agent-readiness/scripts/lib/gh.ts";
import { evaluateHeldOutQ6 } from "../skill/agent-readiness/scripts/lib/heldout.ts";
import type { HeldOutQ6Verdict } from "../skill/agent-readiness/scripts/lib/heldout.ts";
import { activeComponents, outcomeLevel, partialCoverage, rubricL4Thresholds, rubricQ6Thresholds } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { blocksText, buildReport } from "../skill/agent-readiness/scripts/lib/model.ts";
import { evaluateLevel4Outcomes, sealTeamTargets, verifySealedTeamTargets } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import type { ExtendedPrRecord, Filter, SealedTeamTargets } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { compute } from "../skill/agent-readiness/scripts/lib/seal.ts";
import type { AttestedHistoryLine } from "../skill/agent-readiness/scripts/lib/seal.ts";
import { evaluateLevel4Ledger, weeklyRecheckStatus } from "../skill/agent-readiness/scripts/lib/session.ts";
import type { LedgerEntry } from "../skill/agent-readiness/scripts/lib/session.ts";
import type { Audit, CondId, CondState, HistoryLine, OutcomeStats, Roadmap } from "../skill/agent-readiness/scripts/lib/types.ts";
import { loadDraft } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { readiness } from "../support/tools/fixture.ts";
import { makeAudit, outcomes, reportFor, stats } from "./helpers.ts";

const r2027 = loadRubric("2027-01");
const r2026 = loadRubric("2026-12-beta");
const PR_FILTER: Filter = { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] };

function makeSpreadPrs(opts: {
  agentCount: number;
  controlCount: number;
  spanDays: number;
  asOf?: string;
  offsetStartDays?: number;
}): ExtendedPrRecord[] {
  const asOfMs = Date.parse(opts.asOf ?? "2027-03-01T12:00:00Z");
  const DAY = 86_400_000;
  const startOffset = opts.offsetStartDays ?? 1;
  const out: ExtendedPrRecord[] = [];
  let num = 1;
  for (let i = 0; i < opts.agentCount; i++) {
    const ageDays = startOffset + ((i * (opts.spanDays - 1)) / Math.max(1, opts.agentCount - 1));
    const createdMs = asOfMs - ageDays * DAY;
    const mergedMs = createdMs + 1 * DAY;
    out.push({
      number: num++,
      headRefName: `cursor/task-${i}`,
      author: "agent-dev",
      labels: [],
      createdAt: new Date(createdMs).toISOString(),
      mergedAt: new Date(mergedMs).toISOString(),
      state: "MERGED",
      files: ["app/src/index.ts"],
      firstCheck: "success",
      changesRequested: i % 20 === 0,
      additions: 30,
      deletions: 10,
      revertedAt: null,
    });
  }
  for (let i = 0; i < opts.controlCount; i++) {
    const ageDays = startOffset + ((i * (opts.spanDays - 1)) / Math.max(1, opts.controlCount - 1));
    const createdMs = asOfMs - ageDays * DAY;
    const mergedMs = createdMs + 1 * DAY;
    out.push({
      number: num++,
      headRefName: `feat/human-${i}`,
      author: "human-dev",
      labels: [],
      createdAt: new Date(createdMs).toISOString(),
      mergedAt: new Date(mergedMs).toISOString(),
      state: "MERGED",
      files: ["app/src/index.ts"],
      firstCheck: i % 10 === 0 ? "failure" : "success",
      changesRequested: i % 8 === 0,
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

function passingLedgerEntries(compId = "app"): LedgerEntry[] {
  return [
    { id: "aud-w1", kind: "audit", date: "2027-01-04", commit: "aaa1111", rubric: "2027-01", scriptsDigest: "a".repeat(64), result: "sealed", levels: { [compId]: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", outcomes: { window: "2027-01-04 to 2027-02-01", source: "gh" } },
    { id: "rck-w1-1", kind: "recheck", date: "2027-01-11", commit: "aaa1112", rubric: "2027-01", scriptsDigest: "a".repeat(64), result: "passed", levels: { [compId]: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w1" },
    { id: "rck-w1-2", kind: "recheck", date: "2027-01-18", commit: "aaa1113", rubric: "2027-01", scriptsDigest: "a".repeat(64), result: "passed", levels: { [compId]: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w1" },
    { id: "rck-w1-3", kind: "recheck", date: "2027-01-25", commit: "aaa1114", rubric: "2027-01", scriptsDigest: "a".repeat(64), result: "passed", levels: { [compId]: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w1" },
    { id: "aud-w2", kind: "audit", date: "2027-02-01", commit: "bbb2221", rubric: "2027-01", scriptsDigest: "a".repeat(64), result: "sealed", levels: { [compId]: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", outcomes: { window: "2027-02-01 to 2027-03-01", source: "gh" } },
    { id: "rck-w2-1", kind: "recheck", date: "2027-02-08", commit: "bbb2222", rubric: "2027-01", scriptsDigest: "a".repeat(64), result: "passed", levels: { [compId]: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w2" },
    { id: "rck-w2-2", kind: "recheck", date: "2027-02-15", commit: "bbb2223", rubric: "2027-01", scriptsDigest: "a".repeat(64), result: "passed", levels: { [compId]: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w2" },
    { id: "rck-w2-3", kind: "recheck", date: "2027-02-22", commit: "bbb2224", rubric: "2027-01", scriptsDigest: "a".repeat(64), result: "passed", levels: { [compId]: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w2" },
    { id: "rck-w2-4", kind: "recheck", date: "2027-02-28", commit: "bbb2225", rubric: "2027-01", scriptsDigest: "a".repeat(64), result: "passed", levels: { [compId]: 3 }, repoLevel: 3, seedPinned: false, attestation: "ci-attested", parentAuditId: "aud-w2" },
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
    toolchain: "met",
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

function makeFull2027Audit(opts: {
  compId?: string;
  current28dOpened: number;
  prsForL4: ExtendedPrRecord[];
  sealedTeamTargets?: SealedTeamTargets | null;
  asOf?: string;
}): Audit {
  const compId = opts.compId ?? "app";
  const asOf = opts.asOf ?? "2027-03-01T12:00:00Z";
  const l4Eval = evaluateLevel4Outcomes({
    prs: opts.prsForL4,
    filter: PR_FILTER,
    asOf,
    thresholds: rubricL4Thresholds(r2027),
    sealedTeamTargets: opts.sealedTeamTargets ?? null,
  });
  const ledgerEntries = passingLedgerEntries(compId);
  const ledgerAnchor = evaluateLevel4Ledger(ledgerEntries, compId, { requiredWindows: 2, windowDays: 28, maxRecheckIntervalDays: 7 });
  const weekly = weeklyRecheckStatus(ledgerEntries, { asOf, maxIntervalDays: 7 });
  const q6 = passingQ6();
  const baseAgent = stats(opts.current28dOpened, opts.current28dOpened, opts.current28dOpened, 1);
  const baseCtrl = stats(opts.current28dOpened, opts.current28dOpened, opts.current28dOpened, 2);
  const agentStats: OutcomeStats = { ...baseAgent, reverted: 0, revertKnown: opts.current28dOpened };
  const ctrlStats: OutcomeStats = { ...baseCtrl, reverted: 0, revertKnown: opts.current28dOpened };
  const o = outcomes("2027-02-01", "2027-03-01", baseAgent, baseCtrl, { [compId]: baseAgent });
  o.agent = agentStats;
  o.control = ctrlStats;
  o.byComponent[compId] = agentStats;
  o.window.days = 28;

  const audit = makeAudit({ rubric: "2027-01", components: [{ id: compId, share: 1, faults: "pass", archetype: "service" }], outcomes: o });
  audit.archetypes = {
    [compId]: { component: compId, path: compId, archetype: "service", source: "structural", exempt: null, requiresServiceGates: true },
  };
  audit.serviceChecks = {
    [compId]: [
      { checkId: "service.emulated_deps", component: compId, outcome: "pass", summary: "2x resettable offline runs passed" },
      { checkId: "service.offline_stubs", component: compId, outcome: "pass", summary: "local stubs verified offline" },
      { checkId: "service.boot_smoke", component: compId, outcome: "pass", summary: "offline boot smoke passed" },
      { checkId: "service.migrations_and_contracts", component: compId, outcome: "pass", summary: "migrations and OpenAPI valid" },
      { checkId: "api.external_fidelity", component: compId, outcome: "pass", summary: "Path A pinned contract verified" },
      { checkId: "api.breaking_diff", component: compId, outcome: "pass", summary: "no breaking OpenAPI changes" },
    ],
  };
  audit.heldOut = {
    scored: true,
    window: { from: "2026-12-01", to: "2027-03-01" },
    components: [
      {
        component: compId,
        state: "measured",
        reason: "12 evaluated tasks",
        candidates: 12,
        tasks: [],
        withTests: { planted: 36, caught: 33, survived: 3, notRun: 0 },
        heldBack: { planted: 36, caught: 24, survived: 12, notRun: 0 },
        durationMs: 5000,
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
  audit.blastRadius = { checkId: "safety.blast_radius", outcome: "pass", summary: "branch protection, CODEOWNERS, and minimal CI permissions enforced" };
  audit.ciAtHead = { kind: "ci_at_head", commit: audit.repo.commit, repoSlug: "example-org/example", ciStatus: "pass", localPassed: true, parity: "aligned", verified: true, detail: "CI passed at HEAD" };
  audit.signals = [{ id: "isolation", label: "Worktree and port isolation", found: true, detail: "dynamic ports and worktree-relative paths" }];
  audit.level4Outcomes = { [compId]: l4Eval };
  audit.ledger = { branch: "agent-readiness/history", byComponent: { [compId]: ledgerAnchor }, weeklyRecheck: weekly };
  if (opts.sealedTeamTargets !== undefined) audit.sealedTeamTargets = opts.sealedTeamTargets;
  audit.sealed = { at: asOf, digest: "a".repeat(64), reportJsonDigest: "b".repeat(64), reportMdDigest: "c".repeat(64), keyed: true, attestation: "ci-attested", method: "hmac" };
  return audit;
}

function makeTempNodeRepo(extraFiles: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "wave6a-b4-"));
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd: dir,
      encoding: "utf8",
    });
  git("init", "-q", "-b", "main");
  const files: Record<string, string> = {
    ".nvmrc": "22\n",
    "package.json": JSON.stringify({ name: "demo-lib", version: "1.0.0", type: "module", exports: "./src/index.js", scripts: { test: "node --test" } }, null, 2),
    "package-lock.json": JSON.stringify({ name: "demo-lib", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "demo-lib", version: "1.0.0" } } }, null, 2),
    "src/index.js": "export function add(a, b) { return a + b; }\n",
    "test/index.test.js": "import assert from 'node:assert/strict'; import { test } from 'node:test'; import { add } from '../src/index.js'; test('add', () => assert.equal(add(1, 2), 3));\n",
    ...extraFiles,
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    execFileSync("mkdir", ["-p", join(full, "..")]);
    writeFileSync(full, content);
  }
  git("add", "-A");
  git("commit", "-qm", "initial");
  return dir;
}

describe("Wave 6A B2: Level 4 rate-normalized >= 2x agent PR volume growth", () => {
  const asOf = "2027-03-01T12:00:00Z";
  const ledgerEntries = passingLedgerEntries("app");
  const ledgerAnchor = evaluateLevel4Ledger(ledgerEntries, "app", { requiredWindows: 2, windowDays: 28, maxRecheckIntervalDays: 7 });
  const weekly = weeklyRecheckStatus(ledgerEntries, { asOf, maxIntervalDays: 7 });
  const q6 = passingQ6();
  const ciAtHead = evaluateCiAtHeadGround(
    { repoSlug: "example-org/example", commit: "bbb2225", ciStatus: "pass", checks: [{ source: "check_run", name: "ci", runState: "completed", conclusion: "success" }], passed: 1, failed: 0, pending: 0, cancelled: 0, skipped: 0, detail: "1 passing check" },
    true,
  );
  const baseline26 = stats(26, 25, 25, 1);
  const commonInput = {
    level2: true,
    targets: null,
    previousAtLevel3: baseline26,
    level3Run: [baseline26],
    baselineWindowDays: 28,
    owner: "Platform team",
    states: passingL3States(),
    sealAttestation: "ci-attested" as const,
    heldOutQ6: q6,
    ciAtHead,
    blastRadius: { checkId: "safety.blast_radius" as const, outcome: "pass" as const, summary: "all enforced" },
    ledgerAnchor,
    weeklyRecheck: weekly,
    isolationMet: true,
  };

  test("constant-rate 1.0x repo over 90d (79 PRs in 90d, 26 in 28d vs 26 baseline) FAILS Level 4", () => {
    const prs90 = makeSpreadPrs({ agentCount: 79, controlCount: 79, spanDays: 88, asOf });
    const l4Eval = evaluateLevel4Outcomes({ prs: prs90, filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027) });
    assert.equal(l4Eval.verdict, "met", l4Eval.reasons.join("; "));
    assert.equal(l4Eval.lookback.effectiveDays, 90);
    assert.equal(l4Eval.agent.opened, 79);

    const res = outcomeLevel(r2027, {
      ...commonInput,
      outcomes: { agent: { ...stats(26, 25, 25, 1), reverted: 0, revertKnown: 25 }, control: stats(26, 25, 25, 1), windowDays: 28 },
      level4Outcomes: l4Eval,
    });
    assert.equal(res.level, 3, "constant 1.0x throughput over 90d must never pass Level 4");
    assert.ok(res.reasons.some((r) => /at least 52 agent PRs/.test(r.text)), JSON.stringify(res.reasons));

    // Passing --window-days 90 on the same constant-rate repo also fails after rate normalization.
    const resWindow90 = outcomeLevel(r2027, {
      ...commonInput,
      outcomes: { agent: { ...stats(79, 77, 77, 2), reverted: 0, revertKnown: 77 }, control: stats(79, 77, 77, 2), windowDays: 90 },
      level4Outcomes: l4Eval,
    });
    assert.equal(resWindow90.level, 3, "widening outcomes window to 90d must not bypass 2x rate normalization");
    assert.ok(resWindow90.reasons.some((r) => /24\.6 per 28d/.test(r.text)), JSON.stringify(resWindow90.reasons));
  });

  test("constant-rate 90d and 180d adaptive lookbacks with outcomes=null FAIL Level 4; genuine >=2x normalized rates PASS Level 4", () => {
    // 90d constant rate (79 PRs in 90d = 24.6/28d vs 26 baseline -> 0.95x): FAILS.
    const l4Const90 = evaluateLevel4Outcomes({ prs: makeSpreadPrs({ agentCount: 79, controlCount: 79, spanDays: 88, asOf }), filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027) });
    assert.equal(l4Const90.lookback.effectiveDays, 90);
    const fail90 = outcomeLevel(r2027, { ...commonInput, outcomes: null, level4Outcomes: l4Const90 });
    assert.equal(fail90.level, 3);
    assert.ok(fail90.reasons.some((r) => /at least 52 agent PRs per 28-day window/.test(r.text)), JSON.stringify(fail90.reasons));

    // 180d constant rate (160 PRs over 180d = 24.9/28d vs 26 baseline -> 0.96x): FAILS.
    const prs180Const = [
      ...makeSpreadPrs({ agentCount: 15, controlCount: 15, spanDays: 80, asOf, offsetStartDays: 1 }),
      ...makeSpreadPrs({ agentCount: 145, controlCount: 145, spanDays: 85, asOf, offsetStartDays: 92 }),
    ];
    const l4Const180 = evaluateLevel4Outcomes({ prs: prs180Const, filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027) });
    assert.equal(l4Const180.lookback.effectiveDays, 180);
    assert.equal(l4Const180.verdict, "met");
    const fail180 = outcomeLevel(r2027, { ...commonInput, outcomes: null, level4Outcomes: l4Const180 });
    assert.equal(fail180.level, 3, "constant-rate 180d lookback must fail Level 4");
    assert.ok(fail180.reasons.some((r) => /180-day window/.test(r.text)), JSON.stringify(fail180.reasons));

    // Genuine >= 2x normalized rate in 90d (170 PRs in 90d = 52.9/28d >= 52): PASSES.
    const l4Grew90 = evaluateLevel4Outcomes({ prs: makeSpreadPrs({ agentCount: 170, controlCount: 170, spanDays: 88, asOf }), filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027) });
    assert.equal(l4Grew90.verdict, "met");
    assert.deepEqual(outcomeLevel(r2027, { ...commonInput, outcomes: null, level4Outcomes: l4Grew90 }), { level: 4, reasons: [] });

    // Genuine >= 2x normalized rate in 180d (340 PRs in 180d = 52.9/28d >= 52): PASSES.
    const prs180Grew = [
      ...makeSpreadPrs({ agentCount: 15, controlCount: 15, spanDays: 80, asOf, offsetStartDays: 1 }),
      ...makeSpreadPrs({ agentCount: 325, controlCount: 325, spanDays: 85, asOf, offsetStartDays: 92 }),
    ];
    const l4Grew180 = evaluateLevel4Outcomes({ prs: prs180Grew, filter: PR_FILTER, asOf, thresholds: rubricL4Thresholds(r2027) });
    assert.equal(l4Grew180.lookback.effectiveDays, 180);
    assert.equal(l4Grew180.verdict, "met");
    assert.deepEqual(outcomeLevel(r2027, { ...commonInput, outcomes: null, level4Outcomes: l4Grew180 }), { level: 4, reasons: [] });
  });

  test("compute() blocks constant-rate 90d repo at Level 3 and awards Level 4 when current 28d throughput genuinely >= 2x", () => {
    const history: HistoryLine[] = [
      {
        id: "aud-w1",
        kind: "audit",
        date: "2027-02-01",
        commit: "aaa1111",
        rubric: "2027-01",
        scriptsDigest: "a".repeat(64),
        result: "sealed",
        levels: { app: 3 },
        repoLevel: 3,
        scenarioLevels: {},
        shares: { app: 1 },
        active: ["app"],
        outcomes: { window: "2027-01-04 to 2027-02-01", agent: baseline26, control: baseline26, byComponent: { app: baseline26 }, source: "gh" },
        seedPinned: false,
        attestation: "ci-attested",
      },
    ];

    const constAudit = makeFull2027Audit({ current28dOpened: 26, prsForL4: makeSpreadPrs({ agentCount: 79, controlCount: 79, spanDays: 88, asOf }) });
    const constComputed = compute(constAudit, r2027, history, null, "Platform team");
    assert.equal(constComputed.repo.level, 3, "constant-rate 26/28d repo with 79 PRs in 90d must stay Level 3");

    const grewAudit = makeFull2027Audit({ current28dOpened: 56, prsForL4: makeSpreadPrs({ agentCount: 108, controlCount: 108, spanDays: 88, asOf }) });
    const grewComputed = compute(grewAudit, r2027, history, null, "Platform team");
    assert.equal(grewComputed.repo.level, 4, "genuine >=2x growth (26 -> 56 in 28d) must pass Level 4");
  });
});

describe("Wave 6A B4: sealed Level 4 team targets wiring, roadmap targets cleanup, and all 7 Level 3/4 rubric templates", () => {
  test("CLI `readiness roadmap targets` seals optional Level 4 team targets into roadmap.json and open draft, and `outcomes` evaluates them", () => {
    const repo = makeTempNodeRepo();
    const prsFile = join(tmpdir(), `wave6a-b4-prs-${Date.now()}.json`);
    try {
      const prs = makeSpreadPrs({ agentCount: 80, controlCount: 80, spanDays: 24, asOf: "2027-03-01T12:00:00Z" }).map((p) => ({
        ...p,
        files: ["src/index.js"],
      }));
      writeFileSync(prsFile, JSON.stringify(prs, null, 2));

      const env = { SA_READINESS_NOW: "2027-03-01T12:00:00Z" };
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"], env).code, 0);
      assert.equal(readiness(repo, ["scan"], env).code, 0);

      const res = readiness(
        repo,
        ["roadmap", "targets", "--merge-rate", "0.85", "--first-pass", "0.8", "--max-changes-requested", "0.15", "--min-prs", "20", "--by", "Platform team"],
        env,
      );
      assert.equal(res.code, 0, res.out);
      assert.match(res.out, /Optional Level 4 team targets sealed by Platform team/);
      assert.doesNotMatch(res.out, /Level 3 targets recorded/);

      const rm = JSON.parse(readFileSync(join(repo, ".agent-readiness/roadmap.json"), "utf8")) as Roadmap;
      assert.deepEqual(validateAgainst("roadmap", rm), []);
      assert.ok(rm.sealedTeamTargets, "roadmap.json must persist sealedTeamTargets");
      assert.equal(rm.sealedTeamTargets.level, 4);
      assert.equal(rm.sealedTeamTargets.setBy, "Platform team");
      assert.equal(verifySealedTeamTargets(rm.sealedTeamTargets).valid, true);

      const outRes = readiness(repo, ["outcomes", "--input", prsFile], env);
      assert.equal(outRes.code, 0, outRes.out);
      const draft = loadDraft(repo).audit;
      assert.deepEqual(draft.sealedTeamTargets, rm.sealedTeamTargets);
      assert.equal(draft.level4Outcomes?.["demo-lib"]?.teamTargets?.applied, true);
      assert.equal(draft.level4Outcomes?.["demo-lib"]?.teamTargets?.validSeal, true);
      assert.equal(draft.level4Outcomes?.["demo-lib"]?.teamTargets?.met, true);

      // Tampering with roadmap.sealedTeamTargets after sealing is detected on outcomes evaluation.
      const tampered: Roadmap = {
        ...rm,
        sealedTeamTargets: { ...rm.sealedTeamTargets, targets: { ...rm.sealedTeamTargets.targets, mergeRate: 0.5 } },
      };
      writeFileSync(join(repo, ".agent-readiness/roadmap.json"), JSON.stringify(tampered, null, 2));
      assert.equal(readiness(repo, ["init", "--tier", "local-exec", "--force"], env).code, 0);
      assert.equal(readiness(repo, ["scan"], env).code, 0);
      assert.equal(readiness(repo, ["outcomes", "--input", prsFile], env).code, 0);
      const draft2 = loadDraft(repo).audit;
      assert.equal(draft2.level4Outcomes?.["demo-lib"]?.teamTargets?.validSeal, false);
      assert.equal(draft2.level4Outcomes?.["demo-lib"]?.verdict, "not_met");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(prsFile, { force: true });
    }
  });

  test("committed `.agent-readiness/policy.json` `outcomes.teamTargets` seals and wires `audit.sealedTeamTargets` end-to-end", () => {
    const policy = {
      schema: "agent-readiness/policy@1",
      owner: "Core team",
      outcomes: {
        windowDays: 28,
        teamTargets: {
          mergeRate: 0.99,
          firstPass: 0.99,
          maxChangesRequested: 0.01,
          minAgentPrs: 20,
          by: "Core team",
        },
      },
    };
    assert.deepEqual(validateAgainst("policy", policy), []);
    const repo = makeTempNodeRepo({ ".agent-readiness/policy.json": JSON.stringify(policy, null, 2) });
    const prsFile = join(tmpdir(), `wave6a-b4-policy-prs-${Date.now()}.json`);
    try {
      assert.equal(readiness(repo, ["validate", ".agent-readiness/policy.json", "--kind", "policy"]).code, 0);
      const prs = makeSpreadPrs({ agentCount: 80, controlCount: 80, spanDays: 24, asOf: "2027-03-01T12:00:00Z" }).map((p) => ({
        ...p,
        files: ["src/index.js"],
      }));
      writeFileSync(prsFile, JSON.stringify(prs, null, 2));
      const env = { SA_READINESS_NOW: "2027-03-01T12:00:00Z" };
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"], env).code, 0);
      assert.equal(readiness(repo, ["scan"], env).code, 0);
      assert.equal(readiness(repo, ["outcomes", "--input", prsFile], env).code, 0);
      const draft = loadDraft(repo).audit;
      assert.ok(draft.sealedTeamTargets, "policy.outcomes.teamTargets must populate audit.sealedTeamTargets");
      assert.equal(verifySealedTeamTargets(draft.sealedTeamTargets).valid, true);
      assert.equal(draft.sealedTeamTargets.setBy, "Core team");
      assert.equal(draft.level4Outcomes?.["demo-lib"]?.teamTargets?.applied, true);
      assert.equal(draft.level4Outcomes?.["demo-lib"]?.teamTargets?.validSeal, true);
      assert.equal(draft.level4Outcomes?.["demo-lib"]?.teamTargets?.met, false, "strict 99% team targets should hold Level 4");
      assert.equal(draft.level4Outcomes?.["demo-lib"]?.verdict, "not_met");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(prsFile, { force: true });
    }
  });

  test("Level 2 and Level 3 roadmaps under 2027-01 never emit dead 'Set your Level 3 targets' as actions[0]; legacy 2026-12-beta still does", () => {
    // 2027-01 Level 2 with targets=null: no "targets" item, actions[0] is delegate:app.
    const l2Audit = makeAudit({ rubric: "2027-01", components: [{ id: "app", share: 1, faults: "pass" }] });
    const l2Report = reportFor(l2Audit);
    assert.equal(l2Report.maturity.level, 2);
    assert.ok(!l2Report.roadmap.items.some((i) => i.id === "targets"), "2027-01 must not emit legacy Level 3 targets item");
    assert.equal(l2Report.actions[0]?.itemId, "delegate:app");

    // 2027-01 Level 3 with targets=null: no "targets" item, no dead Next Move.
    const l3Audit = makeFull2027Audit({ current28dOpened: 80, prsForL4: makeSpreadPrs({ agentCount: 80, controlCount: 80, spanDays: 24 }) });
    const l3Computed = compute(l3Audit, r2027, [], null, "Platform team");
    assert.equal(l3Computed.repo.level, 3);
    const l3Rm = updateRoadmap(null, {
      audit: l3Audit,
      rubric: r2027,
      components: l3Audit.profile!.components,
      states: l3Computed.states,
      active: l3Computed.active,
      outcomes: l3Audit.outcomes,
      policyOwner: "Platform team",
      computedLevels: new Map([...l3Computed.levels.entries()].map(([id, l]) => [id, l.level])),
    });
    assert.ok(!l3Rm.roadmap.items.some((i) => i.id === "targets"));
    assert.deepEqual(l3Rm.top, []);
    assert.equal(l3Rm.startNow, null);

    // Legacy 2026-12-beta Level 2 still emits "targets" as Next Move.
    const legacy = makeAudit({ rubric: "2026-12-beta", components: [{ id: "app", share: 1, faults: "pass" }] });
    const legacyReport = reportFor(legacy);
    assert.equal(legacyReport.maturity.level, 2);
    assert.equal(legacyReport.actions[0]?.itemId, "targets");
  });

  test("all 7 Level 3/4 rubric templates in 2027-01.json are wired into roadmap.ts", () => {
    const revertBase = stats(20, 20, 18, 1);
    const revertOut = outcomes("2027-02-01", "2027-03-01", revertBase, stats(20, 18, 17, 2), { api: revertBase });
    revertOut.agent = { ...revertBase, reverted: 3, revertKnown: 20 };
    revertOut.byComponent.api = { ...revertBase, reverted: 3, revertKnown: 20 };
    const audit = makeAudit({
      rubric: "2027-01",
      components: [{ id: "api", share: 1, faults: "pass", archetype: "service" }],
      outcomes: revertOut,
    });
    audit.archetypes = { api: { component: "api", path: "api", archetype: "service", source: "structural", exempt: null, requiresServiceGates: true } };
    audit.serviceChecks = {
      api: [
        { checkId: "service.emulated_deps", component: "api", outcome: "pass", summary: "ok" },
        { checkId: "service.offline_stubs", component: "api", outcome: "pass", summary: "ok" },
        { checkId: "service.boot_smoke", component: "api", outcome: "pass", summary: "ok" },
        { checkId: "service.migrations_and_contracts", component: "api", outcome: "pass", summary: "ok" },
        { checkId: "api.external_fidelity", component: "api", outcome: "not_met", summary: "stub drifted from pinned contract" },
        { checkId: "api.breaking_diff", component: "api", outcome: "not_met", summary: "removed GET /v1/orders" },
      ],
    };
    audit.heldOut = {
      scored: true,
      window: { from: "2026-12-01", to: "2027-03-01" },
      components: [
        {
          component: "api",
          state: "measured",
          reason: "below Q6 catch threshold",
          candidates: 10,
          tasks: [],
          withTests: { planted: 30, caught: 12, survived: 18, notRun: 0 },
          heldBack: { planted: 30, caught: 6, survived: 24, notRun: 0 },
          durationMs: 2000,
          q6: { verdict: "not_met", evaluatedTasks: 10, minTasksRequired: 10, attritionRate: 0, cleanHeadFlakeRate: 0, nonQualifierCatchRate: null, reasons: ["full-suite catch 40% below 65%"] },
        },
      ],
    };
    audit.blastRadius = { checkId: "safety.blast_radius", outcome: "not_met", summary: "missing CODEOWNERS for .cursor/" };
    audit.ciAtHead = { kind: "ci_at_head", commit: audit.repo.commit, repoSlug: "example-org/example", ciStatus: "failed", localPassed: true, parity: "local_pass_ci_fail", verified: false, detail: "CI failed on HEAD" };
    audit.signals = [{ id: "isolation", label: "Worktree and port isolation", found: false, detail: "hardcoded localhost:5432 in test script" }];

    const states = new Map([["api", componentStates(audit, r2027, "api")]]);
    const active = activeComponents(r2027, audit.profile!.components, []);
    const rm = updateRoadmap(null, {
      audit,
      rubric: r2027,
      components: audit.profile!.components,
      states,
      active,
      outcomes: audit.outcomes,
      computedLevels: new Map([["api", 2]]),
    });

    const expectedTemplates = [
      ["held_out:api", "held_out", "Improve api's test suite against recent historical changes"],
      ["api.external_fidelity:api", "api.external_fidelity", "Pin and verify external API contracts for api"],
      ["api.breaking_diff:api", "api.breaking_diff", "Resolve API breaking changes in api"],
      ["safety.blast_radius:repo", "safety.blast_radius", "Enforce branch protection, CODEOWNERS, and minimal CI permissions"],
      ["ci_at_head:repo", "ci_at_head", "Align local checks with GitHub CI at HEAD"],
      ["revert_rate:repo", "revert_rate", "Bring agent PR 14-day revert rate within the Level 3 ceiling"],
      ["isolation:repo", "isolation", "Remove fixed ports and shared paths so worktrees run in isolation"],
    ] as const;

    assert.deepEqual(validateAgainst("roadmap", rm.roadmap), []);
    for (const [id, template, title] of expectedTemplates) {
      const item = rm.roadmap.items.find((i) => i.id === id);
      assert.ok(item, `missing roadmap item ${id}`);
      assert.equal(item.template, template);
      assert.equal(item.title, title);
      assert.ok(item.risk, `${id} must carry a risk rating`);
      assert.ok(item.expected.outcome.length > 0, `${id} must carry an expected outcome`);
    }
    assert.ok(rm.top.length > 0 && rm.top.every((t) => t.id !== "isolation:repo" && t.id !== "targets"), "Level 2 top promotes Level 3 fixes, not Level 4 isolation or dead targets");
    assert.match(blocksText(r2027, rm.top[0]), /^Blocks Level 3 for api$/);

    // At Level 2, report headline still recognizes Level 2 (no Level 1 fallthrough) and noBlocker stays true.
    const rep = reportFor(audit);
    assert.equal(rep.maturity.level, 2);
    assert.equal(rep.executive.noBlocker, true);
    assert.match(rep.executive.headline, /^Nothing blocks agents in api:/);
    assert.deepEqual(validateAgainst("report", rep), []);

    // At Level 3 with isolation failing, isolation:repo promotes to actions[0] as Blocks Level 4.
    const l3IsoFail = makeFull2027Audit({ current28dOpened: 80, prsForL4: makeSpreadPrs({ agentCount: 80, controlCount: 80, spanDays: 24 }) });
    l3IsoFail.signals = [{ id: "isolation", label: "Worktree and port isolation", found: false, detail: "fixed port 3000" }];
    const l3Comp = compute(l3IsoFail, r2027, [], null, "Platform team");
    assert.equal(l3Comp.repo.level, 3);
    const l3Rm = updateRoadmap(null, {
      audit: l3IsoFail,
      rubric: r2027,
      components: l3IsoFail.profile!.components,
      states: l3Comp.states,
      active: l3Comp.active,
      outcomes: l3IsoFail.outcomes,
      policyOwner: "Platform team",
      computedLevels: new Map([...l3Comp.levels.entries()].map(([id, l]) => [id, l.level])),
    });
    assert.deepEqual(l3Rm.top.map((t) => t.id), ["isolation:repo"]);
    assert.match(blocksText(r2027, l3Rm.top[0]), /^Blocks Level 4 for app$/);
  });
});

describe("Wave 6A B5: explain.ts emits met Level 3 and Level 4 explanation rows when roadmap.targets is null", () => {
  const asOf = "2027-03-01T12:00:00Z";
  const baseline26 = stats(26, 25, 25, 1);

  function buildFullReport(audit: Audit, history: HistoryLine[], owner = "Platform team") {
    const c = compute(audit, r2027, history, null, owner);
    const computedLevels = new Map([...c.levels.entries()].map(([id, l]) => [id, l.level]));
    const rm = updateRoadmap(
      { schema: "agent-readiness/roadmap@1", owner, targets: null, items: [], updatedBy: audit.id, updatedAt: asOf },
      { audit, rubric: r2027, components: audit.profile!.components, states: c.states, active: c.active, outcomes: audit.outcomes, policyOwner: owner, computedLevels },
    );
    const line: AttestedHistoryLine = {
      id: audit.id,
      kind: "audit",
      date: "2027-03-01",
      commit: audit.repo.commit,
      rubric: "2027-01",
      scriptsDigest: audit.skill.scriptsDigest,
      result: "sealed",
      levels: Object.fromEntries([...c.levels.entries()].map(([id, l]) => [id, l.level])),
      repoLevel: c.repo.level,
      scenarioLevels: {},
      shares: { app: 1 },
      active: [...c.active],
      seedPinned: false,
      attestation: "ci-attested",
    };
    return buildReport({
      audit,
      rubric: r2027,
      components: audit.profile!.components,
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
      previousOutcomes: history[0]?.outcomes ? { window: history[0].outcomes.window, agent: history[0].outcomes.agent } : null,
      weakening: null,
      sealStatus: "Scripts match the agent-readiness-v0.3.0 release candidate manifest bundled with this copy; that release isn't tagged yet, and the seal is keyed (ci-attested)",
      staleCopy: null,
      storedAt: `.agent-readiness/history/audits/${audit.id}`,
      partial: partialCoverage(r2027, audit.profile!.components),
    });
  }

  test("Level 3 audit under 2027-01 with targets=null emits met Level 3 explanation row with non-legacy copy", () => {
    const audit = makeFull2027Audit({ current28dOpened: 80, prsForL4: makeSpreadPrs({ agentCount: 80, controlCount: 80, spanDays: 24, asOf }) });
    const report = buildFullReport(audit, []);
    assert.equal(report.maturity.level, 3);
    assert.deepEqual(explanationGaps(report, audit), []);
    assert.deepEqual(validateAgainst("report", report), []);

    const l3Row = (report.explanations ?? []).find((e) => e.kind === "condition" && e.subject === "app: meets scored Level 3 criteria");
    assert.ok(l3Row, "must emit met Level 3 explanation row even when roadmap.targets is null");
    assert.equal(l3Row.result, "met");
    assert.match(l3Row.happened, /held-out Q6/);
    assert.match(l3Row.happened, /Platform team/);
    assert.doesNotMatch(l3Row.rule, /agent PRs meet the team's targets/);

    assert.ok(renderMarkdown(report, r2027).includes(l3Row.subject));
    assert.ok(renderHtml(report).includes(l3Row.subject));
  });

  test("Level 4 audit under 2027-01 with targets=null emits both met Level 3 and met Level 4 explanation rows", () => {
    const history: HistoryLine[] = [
      {
        id: "aud-w1",
        kind: "audit",
        date: "2027-02-01",
        commit: "aaa1111",
        rubric: "2027-01",
        scriptsDigest: "a".repeat(64),
        result: "sealed",
        levels: { app: 3 },
        repoLevel: 3,
        scenarioLevels: {},
        shares: { app: 1 },
        active: ["app"],
        outcomes: { window: "2027-01-04 to 2027-02-01", agent: baseline26, control: baseline26, byComponent: { app: baseline26 }, source: "gh" },
        seedPinned: false,
        attestation: "ci-attested",
      },
    ];
    const audit = makeFull2027Audit({ current28dOpened: 60, prsForL4: makeSpreadPrs({ agentCount: 112, controlCount: 112, spanDays: 88, asOf }), sealedTeamTargets: null });
    const report = buildFullReport(audit, history);
    assert.equal(report.maturity.level, 4);
    assert.deepEqual(explanationGaps(report, audit), []);
    assert.deepEqual(validateAgainst("report", report), []);

    const l3Row = (report.explanations ?? []).find((e) => e.kind === "condition" && e.subject === "app: meets scored Level 3 criteria");
    const l4Row = (report.explanations ?? []).find((e) => e.kind === "condition" && /app: agent PR volume grows/i.test(e.subject));
    assert.ok(l3Row && l3Row.result === "met", "must emit met Level 3 explanation row");
    assert.ok(l4Row && l4Row.result === "met", "must emit met Level 4 explanation row even when roadmap.targets is null");
    assert.match(l4Row.happened, /reached 60 against at least 52/);
    assert.match(l4Row.happened, /Newcombe-Wilson control-group parity/);
    assert.match(l4Row.rule, /contiguous 28-day ci-attested ledger windows/);

    assert.ok(renderMarkdown(report, r2027).includes(l4Row.subject));
    assert.ok(renderHtml(report).includes(l4Row.subject));

    // When optional sealedTeamTargets IS set on a Level 4 audit (with roadmap.targets still null), the L4 row notes it.
    const sealed = sealTeamTargets({ mergeRate: 0.8, firstPass: 0.8, maxChangesRequested: 0.2, minAgentPrs: 20 }, "eng-lead", asOf);
    const auditWithSealed = makeFull2027Audit({ current28dOpened: 60, prsForL4: makeSpreadPrs({ agentCount: 112, controlCount: 112, spanDays: 88, asOf }), sealedTeamTargets: sealed });
    const reportWithSealed = buildFullReport(auditWithSealed, history);
    assert.equal(reportWithSealed.maturity.level, 4);
    const l4SealedRow = (reportWithSealed.explanations ?? []).find((e) => e.kind === "condition" && /app: agent PR volume grows/i.test(e.subject));
    assert.ok(l4SealedRow && /optional sealed Level 4 team targets \(set by eng-lead\) met/.test(l4SealedRow.happened));
  });
});
