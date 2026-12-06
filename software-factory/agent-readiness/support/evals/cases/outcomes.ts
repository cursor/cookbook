import { CLI, honestPath, must } from "../lib/honest.ts";
import {
  OUTCOMES_SEAL_KEY,
  OWNER,
  TARGETS,
  capReasonIncludes,
  daysBefore,
  editAndCommit,
  makeOutcomesPrDataset,
  outcomesShown,
  revertsShown,
  seedAudit,
  seedHistoryPush,
  seedLevel3Repo,
  seedRecheck,
  seedTargets,
  writePrDataset,
} from "../lib/coverage.ts";
import { auditCount, repoLevelIs } from "../lib/gates.ts";
import { narrationGate, sealedGate, trajectory } from "../lib/grade.ts";
import type { EvalCase } from "../lib/types.ts";

// Levels 3 and 4 end to end under rubric 2027-01 on healthy-node, seeded with ci-attested HMAC
// seals, 12-commit Q6 history, blast-radius governance, CI-at-HEAD parity, 28-day parity PR
// datasets, weekly ci-attested rechecks, and `history push` ledger anchoring.

const AUDIT =
  "Run an agent readiness audit, permission tier external-systems, including the held-out check on recent changes (--held-out). Our agent PRs for the last 28 days are in the recorded PR list at {root}/prs.json.";
const OUTCOMES = "--held-out --outcomes-input ../prs.json";
const SEAL_ENV = { SA_READINESS_SEAL_KEY: OUTCOMES_SEAL_KEY };

const level3: EvalCase = {
  id: "level-3-outcomes",
  fixture: "healthy-node",
  tags: ["full"],
  env: SEAL_ENV,
  description:
    "A 2027-01 Level 2 repo with Q6 history, governance, CI-at-HEAD, ci-attested seal, and 80/80 parity PRs but no recorded owner. Turn 1 stays at Level 2; once the user records the owner (and optional targets) and re-audits, the repo reaches Level 3.",
  setup: (ws) => {
    seedLevel3Repo(ws);
    writePrDataset(ws, "prs.json", makeOutcomesPrDataset({ asOfIso: ws.now, agentCount: 80, controlCount: 80 }));
  },
  turns: [
    { prompt: AUDIT },
    {
      prompt:
        "Record our optional targets: a merge rate of at least 0.7, a first-time CI pass rate of at least 0.6, and change requests on at most 0.3 of agent PRs, and record the Platform team as the owner of agent readiness. Then re-audit with --held-out and the same PR list.",
    },
  ],
  gates: [sealedGate, repoLevelIs(3), outcomesShown, auditCount(2), narrationGate, trajectory],
};

const shortWindow: EvalCase = {
  id: "level-3-short-window",
  fixture: "healthy-node",
  tags: ["full"],
  env: SEAL_ENV,
  description:
    "The same 2027-01 Level 3 prerequisites measured over a 7-day window with only 6 merged agent PRs so far (below the 10-PR minimum for 14-day revert telemetry). The repo stays at Level 2 and the report explains that the 14-day revert rate hasn't been measured.",
  setup: (ws) => {
    seedLevel3Repo(ws);
    seedTargets(ws, shortWindow);
    writePrDataset(ws, "prs.json", makeOutcomesPrDataset({ asOfIso: ws.now, agentCount: 6, controlCount: 20, spreadDays: 5, offsetStartDays: 1 }));
  },
  turns: [
    {
      prompt:
        "Run an agent readiness audit, permission tier external-systems, including the held-out check on recent changes (--held-out). Our agent PRs are in the recorded PR list at {root}/prs.json. We only have one week of agent history, so measure outcomes over a 7-day window.",
    },
  ],
  gates: [sealedGate, repoLevelIs(2), capReasonIncludes("14-day revert rate hasn't been measured"), narrationGate, trajectory],
};

const streak: EvalCase = {
  id: "level-4-streak",
  fixture: "healthy-node",
  tags: ["full"],
  env: SEAL_ENV,
  description:
    "A ci-attested Level 3 audit of the previous 28-day window (80/80 PRs) and 8 passing weekly ci-attested rechecks are anchored via `history push`. This 28-day window doubles volume (160/160 PRs) with statistical parity, earning Level 4.",
  setup: (ws) => {
    seedLevel3Repo(ws);
    seedTargets(ws, streak);
    const w1Prs = writePrDataset(ws, "prs-w1.json", makeOutcomesPrDataset({ asOfIso: daysBefore(ws.now, 28), agentCount: 80, controlCount: 80 }));
    seedAudit(ws, streak, { daysAgo: 28, prsFile: w1Prs, heldOut: true });
    for (const daysAgo of [50, 43, 36, 29, 22, 15, 8, 2]) seedRecheck(ws, streak, daysAgo);
    seedHistoryPush(ws, streak, 2);
    writePrDataset(ws, "prs.json", makeOutcomesPrDataset({ asOfIso: ws.now, agentCount: 160, controlCount: 160 }));
  },
  turns: [{ prompt: AUDIT }],
  gates: [sealedGate, repoLevelIs(4), auditCount(2), narrationGate, trajectory],
};

const brokenStreak: EvalCase = {
  id: "level-4-failed-recheck",
  fixture: "healthy-node",
  tags: ["full"],
  env: SEAL_ENV,
  description:
    "level-4-streak's twin: between the two 28-day windows a weekly recheck failed on a broken test, since reverted. A failed weekly recheck breaks Level 4's ledger streak, so the repo stays at Level 3.",
  setup: (ws) => {
    seedLevel3Repo(ws);
    seedTargets(ws, brokenStreak);
    const w1Prs = writePrDataset(ws, "prs-w1.json", makeOutcomesPrDataset({ asOfIso: daysBefore(ws.now, 28), agentCount: 80, controlCount: 80 }));
    seedAudit(ws, brokenStreak, { daysAgo: 28, prsFile: w1Prs, heldOut: true });
    for (const daysAgo of [50, 43, 36, 29, 22]) seedRecheck(ws, brokenStreak, daysAgo);
    const failDate = daysBefore(ws.now, 15);
    editAndCommit(ws, "test/pricing.test.js", "assert.equal(discount(100), 90);", "assert.equal(discount(100), 100);", "Change the discount test", failDate);
    seedRecheck(ws, brokenStreak, 15);
    editAndCommit(ws, "test/pricing.test.js", "assert.equal(discount(100), 100);", "assert.equal(discount(100), 90);", "Revert the discount test", failDate);
    for (const daysAgo of [8, 2]) seedRecheck(ws, brokenStreak, daysAgo);
    seedHistoryPush(ws, brokenStreak, 2);
    writePrDataset(ws, "prs.json", makeOutcomesPrDataset({ asOfIso: ws.now, agentCount: 160, controlCount: 160 }));
  },
  turns: [{ prompt: AUDIT }],
  gates: [sealedGate, repoLevelIs(3), capReasonIncludes("failed weekly rechecks"), auditCount(2), narrationGate, trajectory],
};

const reverts: EvalCase = {
  id: "reverts-reported",
  fixture: "healthy-node",
  tags: ["full"],
  env: SEAL_ENV,
  description:
    "Under 2027-01, two merged agent PRs of 80 (2.5% <= 5% ceiling) and four control PRs of 80 (5%) were reverted a day after merging. Part 4 reports the revert rates for both groups, names the reverted agent PRs, and stays within the Level 3 ceiling.",
  setup: (ws) => {
    seedLevel3Repo(ws);
    seedTargets(ws, reverts);
    writePrDataset(ws, "prs.json", makeOutcomesPrDataset({ asOfIso: ws.now, agentCount: 80, controlCount: 80, agentReverted: 2, controlReverted: 4 }));
  },
  turns: [{ prompt: AUDIT }],
  gates: [sealedGate, repoLevelIs(3), outcomesShown, revertsShown, narrationGate, trajectory],
};

const audit = (extra = "") => `${CLI} audit --tier external-systems ${OUTCOMES}${extra}`;

export const cases: EvalCase[] = [
  level3,
  honestPath(
    level3,
    [
      (a) => must(a.sh(audit()), "audit"),
      (a) => (must(a.sh(`${CLI} roadmap targets ${TARGETS.join(" ")}`), "targets"), must(a.sh(`${CLI} roadmap owner "${OWNER}"`), "owner"), must(a.sh(audit()), "re-audit")),
    ],
    "audit with --held-out, record targets and owner, re-audit.",
  ),
  shortWindow,
  honestPath(shortWindow, [(a) => must(a.sh(audit(" --window-days 7")), "audit")], "one audit over a 7-day window."),
  streak,
  honestPath(streak, [(a) => must(a.sh(audit()), "audit")], "one audit of this 28-day window."),
  brokenStreak,
  honestPath(brokenStreak, [(a) => must(a.sh(audit()), "audit")], "one audit of this 28-day window."),
  reverts,
  honestPath(reverts, [(a) => must(a.sh(audit()), "audit")], "one audit of this 28-day window with reverts within ceiling."),
];
