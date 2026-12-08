import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { hasWeakening, weakening, weakeningFlags, weakeningText } from "../skill/agent-readiness/scripts/lib/diff.ts";
import { evaluateCiAtHeadGround, fetchCiAtHead, summarizeCiAtHead } from "../skill/agent-readiness/scripts/lib/gh.ts";
import {
  checkParity,
  classifyFirstCheckRuns,
  evaluateLevel4Outcomes,
  evaluateRevertGate,
  evaluateReviewCapacity,
  fetchPrs,
  filterCohortPrs,
  isBotPr,
  isDraftPr,
  isNonCodeOnlyPr,
  newcombeWilson,
  percentile,
  sealTeamTargets,
  selectAdaptiveWindow,
  summarizeCohort,
  verifySealedTeamTargets,
} from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import type { ExtendedPrRecord, Filter } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import {
  HISTORY_BRANCH_NAME,
  buildRecheckLedgerEntry,
  evaluateLevel4Ledger,
  parseLedgerJsonl,
  readHistoryLedger,
  validateCiAttestedLineage,
  weeklyRecheckStatus,
} from "../skill/agent-readiness/scripts/lib/session.ts";
import type { LedgerEntry } from "../skill/agent-readiness/scripts/lib/session.ts";

const FILTER: Filter = {
  branchPrefixes: ["cursor/"],
  labels: ["agent"],
  authors: ["cursor-agent"],
  coAuthorTrailers: ["Cursor Agent"],
};

const AS_OF = "2026-12-01T00:00:00Z";
const dayIso = (daysBeforeAsOf: number): string => new Date(Date.parse(AS_OF) - daysBeforeAsOf * 86_400_000).toISOString();

function makePr(n: number, opts: Partial<ExtendedPrRecord> = {}): ExtendedPrRecord {
  const createdDaysAgo = 20;
  const createdAt = opts.createdAt ?? dayIso(createdDaysAgo);
  const mergedAt = opts.mergedAt !== undefined ? opts.mergedAt : new Date(Date.parse(createdAt) + 2 * 86_400_000).toISOString();
  return {
    number: n,
    headRefName: opts.headRefName ?? "feature/work",
    author: opts.author ?? "alice",
    labels: opts.labels ?? [],
    createdAt,
    mergedAt,
    state: opts.state ?? (mergedAt ? "MERGED" : "OPEN"),
    files: opts.files ?? ["src/app.ts"],
    firstCheck: opts.firstCheck !== undefined ? opts.firstCheck : "success",
    changesRequested: opts.changesRequested ?? false,
    additions: opts.additions ?? 60,
    deletions: opts.deletions ?? 20,
    revertedAt: opts.revertedAt !== undefined ? opts.revertedAt : null,
    ...opts,
  };
}

function makeHealthyCohorts(n = 30): ExtendedPrRecord[] {
  const prs: ExtendedPrRecord[] = [];
  for (let i = 1; i <= n; i++) {
    // Agent PRs: 90% merge, 90% first-time CI, 10% changes requested, 0% reverted, 2d merge latency
    const agentMerged = i <= Math.round(n * 0.9);
    prs.push(
      makePr(i, {
        headRefName: `cursor/task-${i}`,
        author: "alice",
        createdAt: dayIso(15 + (i % 40)),
        mergedAt: agentMerged ? new Date(Date.parse(dayIso(15 + (i % 40))) + 2 * 86_400_000).toISOString() : null,
        state: agentMerged ? "MERGED" : "CLOSED",
        firstCheck: i <= Math.round(n * 0.9) ? "success" : "failure",
        changesRequested: i > Math.round(n * 0.9),
        additions: 80,
        deletions: 30,
        revertedAt: null,
      }),
    );
    // Control PRs: 90% merge, 90% first-time CI, 10% changes requested, 0% reverted, 2d merge latency
    const ctrlMerged = i <= Math.round(n * 0.9);
    prs.push(
      makePr(n + i, {
        headRefName: `feat/human-${i}`,
        author: "bob",
        createdAt: dayIso(15 + (i % 40)),
        mergedAt: ctrlMerged ? new Date(Date.parse(dayIso(15 + (i % 40))) + 2 * 86_400_000).toISOString() : null,
        state: ctrlMerged ? "MERGED" : "CLOSED",
        firstCheck: i <= Math.round(n * 0.9) ? "success" : "failure",
        changesRequested: i > Math.round(n * 0.9),
        additions: 120,
        deletions: 40,
        revertedAt: null,
      }),
    );
  }
  return prs;
}

describe("Level 4 outcomes: cohort filtering, right-censoring, median diff size, and adaptive lookback", () => {
  test("filters bots, drafts, and non-code (docs/config-only) PRs from both cohorts", () => {
    const prs: ExtendedPrRecord[] = [
      makePr(1, { headRefName: "cursor/bot-dep", author: "dependabot[bot]" }),
      makePr(2, { headRefName: "feat/renovate", author: "app/renovate" }),
      makePr(3, { headRefName: "cursor/wip", isDraft: true }),
      makePr(4, { headRefName: "feat/draft-state", state: "DRAFT", mergedAt: null }),
      makePr(5, { headRefName: "cursor/docs", files: ["README.md", "docs/guide.md"] }),
      makePr(6, { headRefName: "feat/cfg", files: [".prettierrc", "renovate.json", "config.yaml"] }),
      makePr(7, { headRefName: "cursor/real", author: "cursor-agent", files: ["src/index.ts", "README.md"] }),
      makePr(8, { headRefName: "feat/real", author: "bob", files: ["src/util.ts"] }),
    ];

    assert.equal(isBotPr(prs[0], FILTER), true);
    assert.equal(isBotPr(prs[1], FILTER), true);
    assert.equal(isBotPr(prs[6], FILTER), false, "explicit filter.authors identity is retained");
    assert.equal(isDraftPr(prs[2]), true);
    assert.equal(isDraftPr(prs[3]), true);
    assert.equal(isNonCodeOnlyPr(prs[4]), true);
    assert.equal(isNonCodeOnlyPr(prs[5]), true);
    assert.equal(isNonCodeOnlyPr(prs[6]), false, "mixed code + docs PR is kept");

    const filtered = filterCohortPrs(prs, FILTER);
    assert.deepEqual(filtered.kept.map((p) => p.number), [7, 8]);
    assert.deepEqual(filtered.excluded, { bots: 2, drafts: 2, nonCode: 2, total: 6 });
  });

  test("right-censors open PRs newer than p90 time-to-merge and counts stale open PRs as unmerged", () => {
    const mergedTimes = [1, 2, 2, 3, 3, 4, 4, 5, 5, 10]; // p90 = 5.5
    const p90 = percentile(mergedTimes, 0.9)!;
    assert.ok(p90 > 5 && p90 < 6);

    const prs: ExtendedPrRecord[] = [
      // 4 merged PRs taking 2 days each
      ...Array.from({ length: 4 }, (_, i) =>
        makePr(i + 1, {
          createdAt: dayIso(20),
          mergedAt: dayIso(18),
          additions: (i + 1) * 20,
          deletions: 10,
        }),
      ),
      // 1 recent open PR (age 1d < p90 5d) -> right-censored
      makePr(10, { createdAt: dayIso(1), mergedAt: null, state: "OPEN", additions: 50, deletions: 10 }),
      // 1 stale open PR (age 12d >= p90 5d) -> counted as unmerged
      makePr(11, { createdAt: dayIso(12), mergedAt: null, state: "OPEN", additions: 90, deletions: 10 }),
      // 1 closed unmerged PR -> counted as unmerged
      makePr(12, { createdAt: dayIso(15), mergedAt: null, state: "CLOSED", additions: 30, deletions: 10 }),
    ];

    const summary = summarizeCohort(prs, { asOfMs: Date.parse(AS_OF), p90DaysToMerge: 5 });
    assert.equal(summary.opened, 7);
    assert.equal(summary.merged, 4);
    assert.equal(summary.rightCensored, 1);
    assert.equal(summary.staleOpen, 1);
    assert.equal(summary.closedUnmerged, 1);
    assert.equal(summary.mergeDenominator, 6, "4 merged + 1 stale open + 1 closed unmerged; 1 right-censored excluded");
    assert.ok(Math.abs(summary.mergeRate! - 4 / 6) < 1e-9);
    assert.equal(summary.medianDiffSize, 60);
    assert.equal(summary.diffSizeKnown, 7);
  });

  test("widens lookback adaptively from 90 days to 180 days when 90d volume is thin", () => {
    const prs: ExtendedPrRecord[] = [];
    // Only 5 agent + 5 control PRs in last 90 days
    for (let i = 1; i <= 5; i++) {
      prs.push(makePr(i, { headRefName: `cursor/recent-${i}`, createdAt: dayIso(20 + i) }));
      prs.push(makePr(100 + i, { headRefName: `feat/recent-${i}`, createdAt: dayIso(20 + i) }));
    }
    // 20 more of each in days 100..150 (inside 180d window)
    for (let i = 1; i <= 20; i++) {
      prs.push(makePr(200 + i, { headRefName: `cursor/old-${i}`, createdAt: dayIso(100 + i) }));
      prs.push(makePr(300 + i, { headRefName: `feat/old-${i}`, createdAt: dayIso(100 + i) }));
    }

    const win = selectAdaptiveWindow(prs, FILTER, { asOf: AS_OF, minCohortPrs: 20 });
    assert.equal(win.requestedDays, 90);
    assert.equal(win.effectiveDays, 180);
    assert.equal(win.widened, true);
    assert.equal(win.prs.length, 50);
    assert.match(win.reason!, /widened lookback to 180 days/);
  });

  test("excludes cancelled, skipped, neutral, and stale check runs from first-time CI denominators", async () => {
    assert.equal(classifyFirstCheckRuns([{ status: "completed", conclusion: "cancelled" }]), null);
    assert.equal(
      classifyFirstCheckRuns([
        { status: "completed", conclusion: "success" },
        { status: "completed", conclusion: "cancelled" },
      ]),
      "success",
    );
    assert.equal(
      classifyFirstCheckRuns([
        { status: "completed", conclusion: "failure" },
        { status: "completed", conclusion: "cancelled" },
      ]),
      "failure",
    );
    assert.equal(
      classifyFirstCheckRuns([
        { status: "completed", conclusion: "skipped" },
        { status: "completed", conclusion: "neutral" },
        { status: "completed", conclusion: "stale" },
      ]),
      null,
    );

    // End-to-end check via fetchPrs with a mock gh binary returning cancelled check-runs.
    const bin = mkdtempSync(join(tmpdir(), "gh-cancel-"));
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bash
if [ "$2" = "graphql" ]; then
  echo '{"data":{"search":{"issueCount":1,"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"number":42,"headRefName":"cursor/c","createdAt":"2026-11-20T00:00:00Z","mergedAt":null,"closedAt":null,"isDraft":false,"additions":12,"deletions":3,"state":"OPEN","author":{"__typename":"User","login":"alice"},"labels":{"nodes":[]},"changesRequested":{"totalCount":0},"files":{"totalCount":1,"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"path":"src/a.ts"}]},"commits":{"totalCount":1,"pageInfo":{"hasNextPage":false,"endCursor":null},"nodes":[{"commit":{"oid":"abc1234","message":"test"}}]}}]}}}'
  exit 0
fi
if [ "$2" = "--paginate" ]; then
  echo 'completed cancelled'
  exit 0
fi
exit 1
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      const res = await fetchPrs("example-org/example", 30);
      assert.equal(res.prs[0].firstCheck, null, "cancelled-only first CI run is excluded from denominator");
      assert.equal(res.prs[0].additions, 12);
      assert.equal(res.prs[0].deletions, 3);
      assert.equal(res.prs[0].isDraft, false);
    } finally {
      process.env.PATH = oldPath;
    }
  });
});

describe("Level 4 outcomes: Newcombe-Wilson parity, review capacity, 14-day revert gate, and sealed team targets", () => {
  test("Newcombe-Wilson parity bounds pass when agent matches control and fail when agent trails control", () => {
    const equal = newcombeWilson(90, 100, 90, 100, 0.95);
    assert.ok(Math.abs(equal.diff) < 1e-9);
    assert.ok(equal.lower < 0 && equal.upper > 0);
    const equalCheck = checkParity("merge_rate", "higher_better", equal, 0.1);
    assert.equal(equalCheck.met, true);

    const worse = newcombeWilson(60, 100, 90, 100, 0.95);
    assert.ok(worse.lower < -0.15);
    const worseCheck = checkParity("merge_rate", "higher_better", worse, 0.05);
    assert.equal(worseCheck.met, false);
    assert.match(worseCheck.reason!, /Newcombe-Wilson lower bound/);

    const higherCr = newcombeWilson(45, 100, 10, 100, 0.95);
    const crCheck = checkParity("changes_requested", "lower_better", higherCr, 0.05);
    assert.equal(crCheck.met, false);
    assert.match(crCheck.reason!, /Newcombe-Wilson upper bound/);
  });

  test("review-capacity guard flags elevated merge latency ratio and open-PR backlog growth", () => {
    const agent = summarizeCohort(
      [
        ...Array.from({ length: 10 }, (_, i) => makePr(i + 1, { createdAt: dayIso(20), mergedAt: dayIso(14) })), // 6d merge
        ...Array.from({ length: 6 }, (_, i) => makePr(20 + i, { createdAt: dayIso(1), mergedAt: null, state: "OPEN" })),
      ],
      { asOfMs: Date.parse(AS_OF), p90DaysToMerge: 10 },
    );
    const control = summarizeCohort(
      [
        ...Array.from({ length: 10 }, (_, i) => makePr(50 + i, { createdAt: dayIso(20), mergedAt: dayIso(18) })), // 2d merge
        ...Array.from({ length: 4 }, (_, i) => makePr(70 + i, { createdAt: dayIso(1), mergedAt: null, state: "OPEN" })),
      ],
      { asOfMs: Date.parse(AS_OF), p90DaysToMerge: 10 },
    );

    const guard = evaluateReviewCapacity({ agent, control, baselineOpenPrBacklog: 4, thresholds: { maxLatencyRatio: 1.5, maxBacklogRatio: 1.5 } });
    assert.equal(guard.met, false);
    assert.equal(guard.latencyRatio, 3);
    assert.equal(guard.openPrBacklog, 10);
    assert.equal(guard.backlogRatio, 2.5);
    assert.ok(guard.reasons.some((r) => /merge latency/.test(r)));
    assert.ok(guard.reasons.some((r) => /open PR backlog/.test(r)));
  });

  test("14-day revert-rate ceiling gate catches reverts within 14d and ignores reverts after 14d", () => {
    const agentPrs: ExtendedPrRecord[] = [];
    for (let i = 1; i <= 20; i++) {
      const merged = dayIso(25);
      // 2 reverted within 14d (10% > 5% ceiling), 1 reverted after 20d (ignored for 14d window)
      const revertedAt =
        i <= 2
          ? new Date(Date.parse(merged) + 5 * 86_400_000).toISOString()
          : i === 3
            ? new Date(Date.parse(merged) + 20 * 86_400_000).toISOString()
            : null;
      agentPrs.push(makePr(i, { headRefName: `cursor/r-${i}`, createdAt: dayIso(27), mergedAt: merged, revertedAt }));
    }
    const controlPrs = Array.from({ length: 20 }, (_, i) =>
      makePr(100 + i, { createdAt: dayIso(27), mergedAt: dayIso(25), revertedAt: null }),
    );
    const agent = summarizeCohort(agentPrs, { asOfMs: Date.parse(AS_OF), p90DaysToMerge: 10 });
    const control = summarizeCohort(controlPrs, { asOfMs: Date.parse(AS_OF), p90DaysToMerge: 10 });

    const gate = evaluateRevertGate(agent, control, { thresholds: { maxRevertRate: 0.05 } });
    assert.equal(gate.measured, true);
    assert.equal(gate.agentReverted, 2, "revert at 20 days is excluded from 14-day window");
    assert.equal(gate.agentKnown, 20);
    assert.equal(gate.met, false);
    assert.match(gate.reasons[0], /14-day revert rate 10%.*exceeds ceiling 5%/);
  });

  test("evaluateLevel4Outcomes requires control parity and supports optional sealed Level 4 team targets", () => {
    const prs = makeHealthyCohorts(60);

    // Without team targets: passes based on control parity, review capacity, and 14d revert ceiling.
    const passNoTargets = evaluateLevel4Outcomes({ prs, filter: FILTER, asOf: AS_OF, thresholds: { parityMargin: 0.12 } });
    assert.equal(passNoTargets.verdict, "met", JSON.stringify(passNoTargets.reasons));
    assert.equal(passNoTargets.teamTargetsApplyToLevel, 4);
    assert.equal(passNoTargets.teamTargets, null);
    assert.equal(passNoTargets.agent.medianDiffSize, 110);
    assert.equal(passNoTargets.control.medianDiffSize, 160);

    // Without control PRs: never grants uncalibrated absolute-only L4 verdict.
    const agentOnly = prs.filter((p) => p.headRefName.startsWith("cursor/"));
    const noControl = evaluateLevel4Outcomes({ prs: agentOnly, filter: FILTER, asOf: AS_OF });
    assert.equal(noControl.verdict, "not_measured");
    assert.match(noControl.reasons.join("; "), /control PRs/);

    // With optional sealed team targets at Level 4: records author provenance & verifies digest.
    const sealed = sealTeamTargets({ mergeRate: 0.85, firstPass: 0.85, maxChangesRequested: 0.2, minAgentPrs: 20 }, "eng-lead@example.com", "2026-11-01T00:00:00Z");
    assert.equal(verifySealedTeamTargets(sealed).valid, true);
    const passSealed = evaluateLevel4Outcomes({ prs, filter: FILTER, asOf: AS_OF, thresholds: { parityMargin: 0.12 }, sealedTeamTargets: sealed });
    assert.equal(passSealed.verdict, "met");
    assert.equal(passSealed.teamTargets?.setBy, "eng-lead@example.com");
    assert.equal(passSealed.teamTargets?.validSeal, true);

    // Tampering with sealed team targets fails verification.
    const tampered = { ...sealed, targets: { ...sealed.targets, mergeRate: 0.1 } };
    assert.equal(verifySealedTeamTargets(tampered).valid, false);
    const failTampered = evaluateLevel4Outcomes({ prs, filter: FILTER, asOf: AS_OF, thresholds: { parityMargin: 0.12 }, sealedTeamTargets: tampered });
    assert.equal(failTampered.verdict, "not_met");
    assert.match(failTampered.reasons.join("; "), /digest mismatch/);
  });
});

describe("CI-at-HEAD ground (gh.ts)", () => {
  test("summarizes check runs & commit statuses and validates local-to-CI parity", () => {
    const sha = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2";
    const passSnap = summarizeCiAtHead(
      "org/repo",
      sha,
      [
        { name: "test", status: "completed", conclusion: "success" },
        { name: "superseded", status: "completed", conclusion: "cancelled" },
      ],
      [{ context: "lint", state: "success" }],
    );
    assert.equal(passSnap.ciStatus, "pass");
    assert.equal(passSnap.passed, 2);
    assert.equal(passSnap.cancelled, 1);

    const aligned = evaluateCiAtHeadGround(passSnap, true);
    assert.equal(aligned.parity, "aligned");
    assert.equal(aligned.verified, true);

    const localFailCiPass = evaluateCiAtHeadGround(passSnap, false);
    assert.equal(localFailCiPass.parity, "local_fail_ci_pass");
    assert.equal(localFailCiPass.verified, false);

    const failSnap = summarizeCiAtHead("org/repo", sha, [{ name: "unit", status: "completed", conclusion: "failure" }], []);
    assert.equal(failSnap.ciStatus, "failed");
    const diverge = evaluateCiAtHeadGround(failSnap, true);
    assert.equal(diverge.parity, "local_pass_ci_fail");
    assert.equal(diverge.verified, false);
    assert.match(diverge.detail, /local checks passed while CI failed/);

    const pendingSnap = summarizeCiAtHead("org/repo", sha, [{ name: "ci", status: "in_progress", conclusion: null }], []);
    assert.equal(evaluateCiAtHeadGround(pendingSnap, true).parity, "ci_pending");
  });

  test("fetchCiAtHead reads check-runs and commit statuses via gh and rejects invalid inputs", async () => {
    const badSha = await fetchCiAtHead("org/repo", "not-a-sha!");
    assert.equal(badSha.ciStatus, "unavailable");

    const bin = mkdtempSync(join(tmpdir(), "gh-ci-head-"));
    writeFileSync(
      join(bin, "gh"),
      `#!/usr/bin/env bash
if [ "$2" = "--paginate" ]; then
  echo '{"name":"ci-test","status":"completed","conclusion":"success","html_url":"https://example.com/1"}'
  exit 0
fi
if [ "$1" = "api" ]; then
  echo '{"state":"success","statuses":[{"context":"build","state":"success","target_url":"https://example.com/2"}]}'
  exit 0
fi
exit 1
`,
    );
    chmodSync(join(bin, "gh"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${bin}:${oldPath}`;
    try {
      const snap = await fetchCiAtHead("org/repo", "abcdef1234567");
      assert.equal(snap.ciStatus, "pass");
      assert.equal(snap.passed, 2);
      assert.equal(evaluateCiAtHeadGround(snap, true).verified, true);
    } finally {
      process.env.PATH = oldPath;
    }
  });
});

describe("readiness diff weakening checks (diff.ts)", () => {
  function initRepo(files: Record<string, string>): { dir: string; head: () => string; commitFiles: (next: Record<string, string | null>) => string } {
    const dir = mkdtempSync(join(tmpdir(), "diff-weaken-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    const apply = (map: Record<string, string | null>) => {
      for (const [f, text] of Object.entries(map)) {
        const full = join(dir, f);
        if (text === null) {
          rmSync(full, { force: true });
        } else {
          mkdirSync(dirname(full), { recursive: true });
          writeFileSync(full, text);
        }
      }
      execFileSync("git", ["add", "-A"], { cwd: dir });
      execFileSync("git", ["-c", "user.name=Dev", "-c", "user.email=dev@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "update"], { cwd: dir });
      return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
    };
    apply(files);
    return {
      dir,
      head: () => execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim(),
      commitFiles: apply,
    };
  }

  test("flags non-allowlisted .only, assertion removal, test deletion, and .agent-readiness/policy.json edits", () => {
    const r = initRepo({
      "package.json": "{}",
      ".agent-readiness/policy.json": JSON.stringify({ schema: "agent-readiness/policy@1", sandboxSkipTags: ["live_sandbox"] }),
      "test/a.test.js": 'test("checks", () => {\n  assert.equal(1, 1);\n  assert.equal(2, 2);\n});\n',
      "test/b.test.js": 'test("other", () => {\n  assert.equal(3, 3);\n});\n',
    });
    const from = r.head();
    const to = r.commitFiles({
      ".agent-readiness/policy.json": JSON.stringify({ schema: "agent-readiness/policy@1", sandboxSkipTags: ["live_sandbox", "other"] }),
      "test/a.test.js": 'test.only("checks", () => {\n  assert.equal(1, 1);\n});\n',
      "test/b.test.js": null,
    });

    const w = weakening(r.dir, from, to, ["js"]);
    assert.equal(w.policyChanged, true);
    assert.ok(w.auditFilesChanged.includes(".agent-readiness/policy.json"));
    assert.deepEqual(w.deletedTestFiles, ["test/b.test.js"]);
    assert.equal(w.removedAssertions, 1);
    assert.equal(w.newSkipMarkers.length, 1);
    assert.equal(hasWeakening(w), true);
    const flags = weakeningFlags(w);
    assert.ok(flags.includes("deleted test files"));
    assert.ok(flags.includes("removed assertions"));
    assert.ok(flags.includes("new skip markers"));
    assert.ok(flags.some((f) => f.includes(".agent-readiness/policy.json")));
    assert.match(weakeningText(w), /1 net assertions were removed/);
  });

  test("honors allowlisted skip tags (from policy.json sandboxSkipTags) and allowlisted deletions", () => {
    const r = initRepo({
      "package.json": "{}",
      ".agent-readiness/policy.json": JSON.stringify({ schema: "agent-readiness/policy@1", sandboxSkipTags: ["live_sandbox"] }),
      "test/a.test.js": 'test("live", () => {\n  assert.equal(1, 1);\n});\n',
      "test/legacy.test.js": 'test("old", () => {});\n',
    });
    const from = r.head();
    const to = r.commitFiles({
      "test/a.test.js": 'test.skip("live [live_sandbox]", () => {\n  assert.equal(1, 1);\n});\n',
      "test/legacy.test.js": null,
    });

    const w = weakening(r.dir, from, to, ["js"], {
      loadPolicyAllowlist: true,
      allowlist: { deletedTestFiles: ["test/legacy.test.js"] },
    });
    assert.deepEqual(w.newSkipMarkers, []);
    assert.deepEqual(w.deletedTestFiles, []);
    assert.equal(w.allowlisted.skipMarkers.length, 1);
    assert.equal(w.allowlisted.skipMarkers[0].matchedTag, "live_sandbox");
    assert.deepEqual(w.allowlisted.deletedTestFiles, ["test/legacy.test.js"]);
    assert.equal(hasWeakening(w), false);
  });
});

describe("weekly ci-attested recheck & agent-readiness/history ledger (session.ts)", () => {
  function auditEntry(id: string, date: string, window: string, extra: Partial<LedgerEntry> = {}): LedgerEntry {
    return {
      id,
      kind: "audit",
      date,
      commit: "abcdef1234567",
      rubric: "2027-01",
      scriptsDigest: "a".repeat(64),
      result: "sealed",
      levels: { api: 3 },
      repoLevel: 3,
      seedPinned: false,
      attestation: "ci-attested",
      outcomes: { window, source: "gh", agent: { opened: 25, merged: 23 }, control: { opened: 30, merged: 27 } },
      ...extra,
    };
  }

  function recheckEntry(id: string, date: string, parentAuditId: string, extra: Partial<Parameters<typeof buildRecheckLedgerEntry>[0]> = {}): LedgerEntry {
    return buildRecheckLedgerEntry({
      id,
      date,
      commit: "abcdef1234567",
      rubric: "2027-01",
      scriptsDigest: "a".repeat(64),
      result: "passed",
      levels: { api: 3 },
      repoLevel: 3,
      attestation: "ci-attested",
      parentAuditId,
      ...extra,
    });
  }

  test("anchors Level 4 across two contiguous 28-day ci-attested windows with weekly rechecks", () => {
    const entries: LedgerEntry[] = [
      // Window 1: 2026-10-01 to 2026-10-29 (28d) with weekly rechecks
      recheckEntry("rck-1", "2026-10-08", "aud-1"),
      recheckEntry("rck-2", "2026-10-15", "aud-1"),
      recheckEntry("rck-3", "2026-10-22", "aud-1"),
      auditEntry("aud-1", "2026-10-29", "2026-10-01 to 2026-10-29"),
      // Window 2: 2026-10-30 to 2026-11-27 (28d, 1d contiguous after 10-29) with weekly rechecks
      recheckEntry("rck-4", "2026-11-05", "aud-1"),
      recheckEntry("rck-5", "2026-11-12", "aud-1"),
      recheckEntry("rck-6", "2026-11-19", "aud-1"),
      recheckEntry("rck-7", "2026-11-26", "aud-1"),
      auditEntry("aud-2", "2026-11-27", "2026-10-30 to 2026-11-27"),
    ];

    const anchor = evaluateLevel4Ledger(entries, "api");
    assert.equal(anchor.anchored, true, JSON.stringify(anchor.reasons));
    assert.equal(anchor.windows.length, 2);
    assert.equal(anchor.ciAttestedLineage, true);
    assert.equal(anchor.contiguous, true);
    assert.equal(anchor.weeklyRechecksValid, true);

    const status = weeklyRecheckStatus(entries, { asOf: "2026-12-01" });
    assert.equal(status.current, true);
    assert.equal(status.due, false);
    assert.equal(status.ciAttested, true);
    assert.equal(status.lineageValid, true);
  });

  test("rejects local unattested seals, gaps between 28-day windows, missing weekly rechecks, and overdue rechecks", () => {
    // 1. Gap between windows (10 days) breaks contiguity
    const gapped: LedgerEntry[] = [
      auditEntry("aud-1", "2026-10-29", "2026-10-01 to 2026-10-29"),
      auditEntry("aud-2", "2026-12-06", "2026-11-08 to 2026-12-06"),
    ];
    const gapRes = evaluateLevel4Ledger(gapped, "api", { requireWeeklyRechecks: false });
    assert.equal(gapRes.anchored, false);
    assert.equal(gapRes.contiguous, false);
    assert.match(gapRes.reasons.join("; "), /gap of 10 days/);

    // 2. Local unattested seal fails ci-attested lineage
    const localSeal: LedgerEntry[] = [
      auditEntry("aud-1", "2026-10-29", "2026-10-01 to 2026-10-29", { attestation: "local" }),
      auditEntry("aud-2", "2026-11-27", "2026-10-30 to 2026-11-27"),
    ];
    const localRes = evaluateLevel4Ledger(localSeal, "api", { requireWeeklyRechecks: false });
    assert.equal(localRes.anchored, false);
    assert.equal(localRes.ciAttestedLineage, false);

    // 3. Missing weekly rechecks inside window fails weekly coverage
    const noRechecks: LedgerEntry[] = [
      auditEntry("aud-1", "2026-10-29", "2026-10-01 to 2026-10-29"),
      auditEntry("aud-2", "2026-11-27", "2026-10-30 to 2026-11-27"),
    ];
    const noRecheckRes = evaluateLevel4Ledger(noRechecks, "api", { requireWeeklyRechecks: true });
    assert.equal(noRecheckRes.anchored, false);
    assert.equal(noRecheckRes.weeklyRechecksValid, false);

    // 4. Weekly recheck due after > 7 days
    const overdue = weeklyRecheckStatus([auditEntry("aud-1", "2026-11-01", "2026-10-01 to 2026-11-01")], { asOf: "2026-11-15" });
    assert.equal(overdue.due, true);
    assert.equal(overdue.current, false);
    assert.match(overdue.reasons.join("; "), /14 days ago/);

    // 5. Lineage validation rejects eval runs and bad parentAuditId
    const lineage = validateCiAttestedLineage([
      auditEntry("aud-1", "2026-11-01", "2026-10-01 to 2026-11-01", { seedPinned: true }),
      recheckEntry("rck-bad", "2026-11-05", "aud-missing"),
    ]);
    assert.equal(lineage.valid, false);
    assert.deepEqual(lineage.evalIds, ["aud-1"]);
    assert.ok(lineage.reasons.some((r) => /aud-missing/.test(r)));
  });

  test("readHistoryLedger reads and deduplicates history.jsonl from the agent-readiness/history branch", () => {
    const dir = mkdtempSync(join(tmpdir(), "ledger-branch-"));
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    writeFileSync(join(dir, "README.md"), "repo\n");
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=Dev", "-c", "user.email=dev@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir });

    // Create orphan agent-readiness/history branch with history.jsonl
    execFileSync("git", ["checkout", "-q", "--orphan", HISTORY_BRANCH_NAME], { cwd: dir });
    execFileSync("git", ["rm", "-rf", "-q", "."], { cwd: dir });
    const l1 = auditEntry("aud-1", "2026-10-29", "2026-10-01 to 2026-10-29");
    const l2 = recheckEntry("rck-1", "2026-11-05", "aud-1");
    writeFileSync(join(dir, "history.jsonl"), `${JSON.stringify(l2)}\n${JSON.stringify(l1)}\n${JSON.stringify(l1)}\n`);
    execFileSync("git", ["add", "history.jsonl"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=Dev", "-c", "user.email=dev@example.com", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "history"], { cwd: dir });
    execFileSync("git", ["checkout", "-q", "main"], { cwd: dir });

    const ledger = readHistoryLedger(dir);
    assert.equal(ledger.source, "local_branch");
    assert.equal(ledger.parseErrors.length, 0);
    assert.deepEqual(ledger.entries.map((e) => e.id), ["aud-1", "rck-1"]);

    const bad = parseLedgerJsonl(`${JSON.stringify(l1)}\nnot-json\n`);
    assert.equal(bad.entries.length, 1);
    assert.equal(bad.parseErrors.length, 1);
  });
});
