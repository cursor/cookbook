import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { evaluateBlastRadius } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import {
  ORIGIN_PR_LIST_FIELDS,
  ORIGIN_PR_SEARCH_FIELDS,
  collectOriginOutcomesData,
  fetchOriginPrs,
  hydrateOriginAgentPrFiles,
  mapOriginPr,
  originSearchWarnings,
  parseOriginRulesets,
} from "../skill/agent-readiness/scripts/lib/origin.ts";
import type { OriginCmdResult, OriginCmdRunner, OriginMaybeAsyncCmdRunner } from "../skill/agent-readiness/scripts/lib/origin.ts";
import { computeOutcomes } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import type { Filter } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { addDays, today } from "../skill/agent-readiness/scripts/lib/util.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const rubric = loadRubric("2027-01");

function fakeOk(stdout: string): OriginCmdResult {
  return { ok: true, exitCode: 0, stdout, stderr: "", notInstalled: false };
}

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ar-origin-pr-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, "utf8");
  }
  return dir;
}

describe("lean Origin PR list, --search fast fallback & --label routing", () => {
  test("ORIGIN_PR_LIST_FIELDS keeps reviews while dropping latestReviews/commits/files/labels; ORIGIN_PR_SEARCH_FIELDS keeps labels and only search-safe fields", () => {
    const listFields = ORIGIN_PR_LIST_FIELDS.split(",");
    for (const heavyOrInvalid of ["latestReviews", "commits", "files", "labels"]) {
      assert.ok(!listFields.includes(heavyOrInvalid), `ORIGIN_PR_LIST_FIELDS must omit ${heavyOrInvalid}`);
    }
    for (const required of ["reviews", "reviewDecision", "mergeCommitSha", "ciState", "changedFiles"]) {
      assert.ok(listFields.includes(required), `ORIGIN_PR_LIST_FIELDS must keep ${required}`);
    }

    const searchFields = ORIGIN_PR_SEARCH_FIELDS.split(",");
    assert.ok(searchFields.includes("labels"), "ORIGIN_PR_SEARCH_FIELDS must include labels");
    for (const rejected of ["mergedBy", "mergeCommitSha", "reviews", "latestReviews", "commits", "files", "ciState"]) {
      assert.ok(!searchFields.includes(rejected), `ORIGIN_PR_SEARCH_FIELDS must omit search-rejected ${rejected}`);
    }
  });

  test("mapOriginPr preserves historical request_changes from reviews even when merged/approved, and normalizes DRAFT state", () => {
    const recentDate = `${addDays(today(), -3)}T12:00:00Z`;
    const approvedAfterChanges = mapOriginPr({
      number: 150,
      title: "feat: addressed review feedback",
      headRef: "cursor/addressed-review",
      author: { id: "u1", kind: "user", displayName: "alice" },
      status: "merged",
      createdAt: recentDate,
      mergedAt: recentDate,
      changedFiles: 2,
      reviewDecision: "APPROVED",
      reviews: [
        { verdict: "request_changes", submittedAt: recentDate },
        { verdict: "approve", submittedAt: recentDate },
      ],
    });
    assert.equal(approvedAfterChanges.state, "MERGED");
    assert.equal(
      approvedAfterChanges.changesRequested,
      true,
      "historical request_changes verdict in reviews sets changesRequested even after approval/merge",
    );

    const draftByState = mapOriginPr({
      number: 151,
      title: "wip: draft pr",
      headRef: "cursor/wip",
      author: { id: "u1", kind: "user", displayName: "alice" },
      state: "DRAFT",
      createdAt: recentDate,
      changedFiles: 1,
    });
    assert.equal(draftByState.isDraft, true, "state: DRAFT must set isDraft: true");
    assert.equal(draftByState.state, "OPEN", "state: DRAFT must normalize state to OPEN");

    const draftByStatus = mapOriginPr({
      number: 152,
      title: "wip: draft status",
      headRef: "cursor/wip-2",
      author: { id: "u1", kind: "user", displayName: "alice" },
      status: "draft",
      createdAt: recentDate,
      changedFiles: 1,
    });
    assert.equal(draftByStatus.isDraft, true);
    assert.equal(draftByStatus.state, "OPEN");
  });

  test("fetchOriginPrs falls back to fast --search on ETIMEDOUT and surfaces search flags + warnings", () => {
    const calls: string[][] = [];
    const recentDate = `${addDays(today(), -4)}T12:00:00Z`;
    const runCmd: OriginCmdRunner = (args) => {
      calls.push(args);
      if (!args.includes("--search")) {
        return {
          ok: false,
          exitCode: null,
          stdout: "",
          stderr: "origin command timed out (ETIMEDOUT)",
          notInstalled: false,
        };
      }
      assert.equal(args[args.indexOf("--json") + 1], ORIGIN_PR_SEARCH_FIELDS);
      return fakeOk(
        JSON.stringify([
          {
            number: 201,
            title: "feat: fast search pr",
            headRef: "cursor/fast-path",
            author: { id: "u1", kind: "user", displayName: "alice" },
            status: "merged",
            createdAt: recentDate,
            mergedAt: recentDate,
            additions: 20,
            deletions: 5,
            changedFiles: 2,
            reviewDecision: "CHANGES_REQUESTED",
            labels: [{ name: "agent-generated" }],
          },
        ]),
      );
    };

    const res = fetchOriginPrs("/tmp", "acme/app", 30, 500, { reverts: false, runCmd });
    assert.equal(calls.length, 2, "primary timed out and fell back to --search");
    assert.equal(res.usedSearch, true);
    assert.equal(res.usedSearchFallback, true);
    assert.equal(res.prs.length, 1);
    assert.equal(res.prs[0].changesRequested, true, "reviewDecision alone sets changesRequested");
    assert.deepEqual(res.prs[0].labels, ["agent-generated"]);

    const warnings = originSearchWarnings({
      usedSearch: res.usedSearch,
      usedSearchFallback: res.usedSearchFallback,
      hasLabelFilter: false,
      hasCoAuthorFilter: false,
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /timed out and fell back to `--search`/i);
    assert.match(warnings[0], /ciState.*mergeCommitSha.*reviews/i);
  });

  test("fetchOriginPrs with useSearch routes directly to --search for --label and emits search + co-author warnings", () => {
    const calls: string[][] = [];
    const recentDate = `${addDays(today(), -2)}T12:00:00Z`;
    const runCmd: OriginCmdRunner = (args) => {
      calls.push(args);
      assert.ok(args.includes("--search"), "useSearch must query --search directly");
      assert.equal(args[args.indexOf("--json") + 1], ORIGIN_PR_SEARCH_FIELDS);
      return fakeOk(
        JSON.stringify([
          {
            number: 301,
            title: "feat: labeled bot pr",
            headRef: "feature/labeled",
            author: { id: "u1", kind: "user", displayName: "alice" },
            status: "merged",
            createdAt: recentDate,
            mergedAt: recentDate,
            changedFiles: 1,
            labels: [{ name: "ai-agent" }],
          },
          {
            number: 302,
            title: "feat: unlabeled pr",
            headRef: "feature/human",
            author: { id: "u2", kind: "user", displayName: "bob" },
            status: "merged",
            createdAt: recentDate,
            mergedAt: recentDate,
            changedFiles: 1,
            labels: [],
          },
        ]),
      );
    };

    const res = fetchOriginPrs("/tmp", "acme/app", 30, 500, { reverts: false, useSearch: true, runCmd });
    assert.equal(calls.length, 1);
    assert.equal(res.usedSearch, true);
    assert.equal(res.usedSearchFallback, undefined);
    const filter: Filter = { branchPrefixes: [], labels: ["ai-agent"], authors: [], coAuthorTrailers: [] };
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.profile!.components[0].path = ".";
    const snap = computeOutcomes(res.prs, audit.profile!.components, rubric, filter, 30, "origin");
    assert.equal(snap.agent.opened, 1, "label filter matches labeled Origin PR via --search");
    assert.equal(snap.control.opened, 1);
    assert.equal(snap.byComponent.app.opened, 1);

    const labelWarnings = originSearchWarnings({
      usedSearch: res.usedSearch,
      usedSearchFallback: res.usedSearchFallback,
      hasLabelFilter: true,
      hasCoAuthorFilter: false,
    });
    assert.equal(labelWarnings.length, 1);
    assert.match(labelWarnings[0], /--label.*--search/i);
    assert.match(labelWarnings[0], /ciState.*mergeCommitSha.*reviews/i);

    const labelAndCoAuthorWarnings = originSearchWarnings({
      usedSearch: res.usedSearch,
      usedSearchFallback: res.usedSearchFallback,
      hasLabelFilter: true,
      hasCoAuthorFilter: true,
    });
    assert.equal(labelAndCoAuthorWarnings.length, 2);
    assert.match(labelAndCoAuthorWarnings[1], /--co-author/i);
    assert.match(labelAndCoAuthorWarnings[1], /commits/i);

    assert.deepEqual(originSearchWarnings({ usedSearch: false }), []);
  });

  test("includeCommits appends commits on the non-search Origin path for --co-author matching", () => {
    const recentDate = `${addDays(today(), -2)}T12:00:00Z`;
    const calls: string[][] = [];
    const runCmd: OriginCmdRunner = (args) => {
      calls.push(args);
      return fakeOk(
        JSON.stringify([
          {
            number: 350,
            title: "feat: paired pr",
            headRef: "feature/paired",
            author: { id: "u1", kind: "user", displayName: "alice" },
            status: "merged",
            createdAt: recentDate,
            mergedAt: recentDate,
            changedFiles: 1,
            commits: [{ message: "feat: paired\n\nCo-authored-by: Cursor <cursor@example.com>" }],
          },
        ]),
      );
    };

    const res = fetchOriginPrs("/tmp", "acme/app", 30, 500, {
      reverts: false,
      includeCommits: true,
      runCmd,
    });
    assert.equal(calls.length, 1);
    const requestedFields = calls[0][calls[0].indexOf("--json") + 1].split(",");
    assert.ok(requestedFields.includes("commits"), "includeCommits must append commits to non-search field list");
    assert.ok(requestedFields.includes("reviews"), "non-search list keeps reviews");
    assert.equal(res.usedSearch, undefined);
    assert.deepEqual(res.prs[0].coAuthors, ["Cursor"]);

    let forwardedIncludeCommits: boolean | undefined;
    collectOriginOutcomesData(
      "/tmp",
      {
        repoSlug: "acme/app",
        windowDays: 30,
        maxPrs: 500,
        reverts: false,
        includeCommits: true,
        commit: "abc1234",
        defaultBranch: "main",
        includeCiAndBp: false,
      },
      {
        fetchPrs: (_cwd, _slug, _days, _max, opts) => {
          forwardedIncludeCommits = opts?.includeCommits;
          return res;
        },
      },
    );
    assert.equal(forwardedIncludeCommits, true, "collectOriginOutcomesData forwards includeCommits");

    const filter: Filter = { branchPrefixes: [], labels: [], authors: [], coAuthorTrailers: ["cursor"] };
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.profile!.components[0].path = ".";
    const snap = computeOutcomes(res.prs, audit.profile!.components, rubric, filter, 30, "origin");
    assert.equal(snap.agent.opened, 1, "--co-author matches Origin PR when commits are requested");
  });
});

describe("bounded concurrency in hydrateOriginAgentPrFiles and Origin ruleset issue label", () => {
  test("hydrateOriginAgentPrFiles runs with bounded concurrency and separates skippedByBudget from failed", async () => {
    const recentDate = `${addDays(today(), -1)}T12:00:00Z`;
    const filter: Filter = { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] };
    const prs = Array.from({ length: 10 }, (_, i) =>
      mapOriginPr({
        number: 400 + i,
        headRef: `cursor/pr-${i}`,
        author: { id: "u1", kind: "user", displayName: "alice" },
        status: "merged",
        createdAt: recentDate,
        mergedAt: recentDate,
        changedFiles: 1,
      }),
    );

    let inFlight = 0;
    let peakInFlight = 0;
    const runCmd: OriginMaybeAsyncCmdRunner = async (args) => {
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight--;
      const num = Number(args[2]);
      if (num === 405) {
        return { ok: false, exitCode: 1, stdout: "", stderr: "unavailable", notInstalled: false };
      }
      return fakeOk(`packages/pkg-${num % 2}/index.ts\n`);
    };

    const stats = await hydrateOriginAgentPrFiles("/tmp", prs, filter, {
      maxPrs: 7,
      budgetMs: 10_000,
      concurrency: 4,
      runCmd,
    });
    assert.ok(peakInFlight > 1, `expected concurrent hydration, got peak ${peakInFlight}`);
    assert.ok(peakInFlight <= 4, `expected concurrency <= 4, got peak ${peakInFlight}`);
    assert.equal(stats.hydrated, 6);
    assert.equal(stats.failed, 1);
    assert.equal(stats.skippedByBudget, 3);
    assert.equal(stats.skipped, 4);
  });

  test("hydrateOriginAgentPrFiles isolates throwing runCmd per PR instead of rejecting", async () => {
    const recentDate = `${addDays(today(), -1)}T12:00:00Z`;
    const filter: Filter = { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] };
    const prs = [501, 502, 503].map((number) =>
      mapOriginPr({
        number,
        headRef: `cursor/pr-${number}`,
        author: { id: "u1", kind: "user", displayName: "alice" },
        status: "merged",
        createdAt: recentDate,
        mergedAt: recentDate,
        changedFiles: 1,
      }),
    );

    const runCmd: OriginMaybeAsyncCmdRunner = async (args) => {
      const num = Number(args[2]);
      if (num === 501) throw new Error("sync-or-async runner crash");
      if (num === 502) return Promise.reject(new Error("rejected runner promise"));
      return fakeOk("packages/app/index.ts\n");
    };

    const stats = await hydrateOriginAgentPrFiles("/tmp", prs, filter, {
      maxPrs: 10,
      budgetMs: 10_000,
      concurrency: 2,
      runCmd,
    });
    assert.equal(stats.hydrated, 1);
    assert.equal(stats.failed, 2);
    assert.equal(stats.skippedByBudget, 0);
    assert.equal(stats.skipped, 2);
    assert.deepEqual(prs[2].files, ["packages/app/index.ts"]);
    assert.equal(prs[2].filesIncomplete, false);
    assert.equal(prs[0].filesIncomplete, true);
    assert.equal(prs[1].filesIncomplete, true);
  });

  test("live Origin ruleset blast-radius issues report file as 'origin rulesets' instead of '.github/rulesets'", () => {
    const dir = makeTree({
      "ORIGIN_CODEOWNERS": "* @org/owners\n",
      "origin.ci.ts": "export default { jobs: [] };\n",
    });
    try {
      const bp = parseOriginRulesets(
        [
          {
            id: "rs-1",
            name: "main-merge",
            enforcement: "active",
            kind: "merge_branch",
            includedRefNames: ["refs/heads/main"],
            rules: [{ ruleType: "pull_request" }],
          },
        ],
        "main",
      );
      assert.equal(bp?.sourceLabel, "origin rulesets");

      const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
      audit.profile!.ciFiles = ["origin.ci.ts"];
      const br = evaluateBlastRadius(dir, audit.profile!, { branchProtection: bp });
      assert.equal(br.branchProtection.source, "live_snapshot");
      assert.equal(br.branchProtection.sourceFile, null);
      const bpIssue = br.issues.find((i) => i.area === "branch_protection");
      assert.ok(bpIssue, "expected missing required status checks issue");
      assert.equal(bpIssue.file, "origin rulesets");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("report.json preserves result: not_run for exempt service/API evidence rows so audit.json and report.json agree", () => {
    const audit = makeAudit({ components: [{ id: "svc", share: 1 }] });
    audit.evidence.push({
      id: "ev-901",
      checkId: "api.external_fidelity",
      condition: "api.external_fidelity",
      component: "svc",
      strength: "static",
      where: "static",
      result: "not_run",
      exempt: "no_external_apis",
      summary: "svc calls no external vendor APIs",
      at: "2026-12-10T00:00:00Z",
    });
    const states = componentStates(audit, rubric, "svc");
    assert.equal(states["api.external_fidelity"].state, "met", "scoring still marks exempt check met");
    const report = reportFor(audit);
    const row = report.details.evidence.find((e) => e.id === "ev-901");
    assert.ok(row, "report.json includes the exempt evidence row");
    assert.equal(row.result, "not_run", "report.json matches audit.json result: not_run");
    assert.equal(row.where, "not run", "not_run row carries where: not run");
  });
});
