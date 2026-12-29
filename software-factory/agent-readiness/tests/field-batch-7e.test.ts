import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { evaluateBlastRadius } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { addEvidence } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import {
  ORIGIN_PR_CHECKS_FIELDS,
  ORIGIN_PR_LIST_FIELDS,
  ORIGIN_PR_SEARCH_CI_FIELDS,
  collectOriginOutcomesData,
  fetchOriginCiAtHead,
  fetchOriginPrs,
  hydrateOriginAgentPrFiles,
  mapOriginPr,
} from "../skill/agent-readiness/scripts/lib/origin.ts";
import type { OriginCmdResult, OriginCmdRunner } from "../skill/agent-readiness/scripts/lib/origin.ts";
import { computeOutcomes, isAgentPr, isBotPr, summarizeCohort } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import type { Filter } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import { isBuildkitePipelineFile, isCiFile } from "../skill/agent-readiness/scripts/lib/plan/ci.ts";
import { componentLevel } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { declaredScriptEscape, evidenceFromPhase, newBudget, orderPhaseResults, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import type { RunOutcome } from "../skill/agent-readiness/scripts/lib/run.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { addDays, today } from "../skill/agent-readiness/scripts/lib/util.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric("2027-01");

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ar-origin-schema-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body, "utf8");
  }
  return dir;
}

function fakeOk(stdout: string): OriginCmdResult {
  return { ok: true, exitCode: 0, stdout, stderr: "", notInstalled: false };
}

function fakeExecutor(
  root: string,
  where: Executor["where"],
  handler: (cmd: string, cwd: string) => RunOutcome,
): Executor {
  return {
    where,
    strength: "clean_replay",
    image: null,
    imageSource: null,
    root,
    networkOff: false,
    exec: async (command, cwd) => handler(command, cwd),
    offline: () => true,
    online: () => true,
    close: () => {},
  };
}

describe("Origin PR list schema, CI-at-HEAD search-safe fields, error isolation, and app author kind", () => {
  test("fetchOriginPrs drops --search, omits files from --json, filters by window client-side, and preserves changedFiles", () => {
    const calls: string[][] = [];
    const recentDate = `${addDays(today(), -5)}T12:00:00Z`;
    const oldDate = `${addDays(today(), -120)}T12:00:00Z`;
    const runCmd: OriginCmdRunner = (args) => {
      calls.push(args);
      assert.ok(!args.includes("--search"), "main origin pr list must not use --search");
      const jsonIdx = args.indexOf("--json");
      assert.ok(jsonIdx >= 0, "main origin pr list must pass --json");
      const fields = args[jsonIdx + 1].split(",");
      assert.ok(!fields.includes("files"), "main origin pr list must omit files to avoid unified patch bloat");
      assert.ok(!fields.includes("labels"), "non-search origin pr list rejects labels and must omit it");
      assert.ok(fields.includes("changedFiles"), "main origin pr list keeps changedFiles");
      assert.ok(fields.includes("ciState"), "non-search origin pr list keeps ciState");
      assert.ok(fields.includes("mergeCommitSha"), "non-search origin pr list keeps mergeCommitSha");
      return fakeOk(
        JSON.stringify([
          {
            number: 101,
            title: "feat: add widget",
            headRef: "cursor/add-widget",
            author: { id: "actor-1", kind: "app", displayName: "bot-actor" },
            status: "merged",
            createdAt: recentDate,
            mergedAt: recentDate,
            additions: 40,
            deletions: 10,
            changedFiles: 4,
            ciState: { checkRunGroups: [{ checkRuns: [{ name: "ci", status: "completed", conclusion: "success" }] }] },
          },
          {
            number: 99,
            title: "chore: old change",
            headRef: "main-fix",
            author: { id: "user-1", kind: "user", displayName: "alice" },
            status: "merged",
            createdAt: oldDate,
            mergedAt: oldDate,
            additions: 5,
            deletions: 2,
            changedFiles: 1,
          },
        ]),
      );
    };

    const res = fetchOriginPrs("/tmp", "acme/app", 30, 50, { reverts: false, runCmd });
    assert.equal(calls.length, 1);
    assert.equal(res.truncated, false);
    assert.equal(res.prs.length, 1, "older PR outside windowDays is filtered client-side");
    assert.equal(res.prs[0].number, 101);
    assert.equal(res.prs[0].author, "app/bot-actor");
    assert.equal(res.prs[0].authorKind, "app");
    assert.equal(res.prs[0].changedFiles, 4);
    assert.equal(res.prs[0].filesIncomplete, true);

    const summary = summarizeCohort(res.prs, { asOfMs: Date.now(), p90DaysToMerge: 7 });
    assert.equal(summary.medianFilesChanged, 4, "summarizeCohort uses changedFiles when files list is omitted");
    assert.equal(summary.medianDiffSize, 50);
    assert.ok(!ORIGIN_PR_LIST_FIELDS.split(",").includes("files"));
    assert.ok(!ORIGIN_PR_LIST_FIELDS.split(",").includes("labels"));
  });

  test("Origin outcomes attribute byComponent for both single-root and multi-component repos", async () => {
    const recentDate = `${addDays(today(), -3)}T12:00:00Z`;
    const filter: Filter = { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] };

    // 1. Single-component root (".") repo: attributes directly without extra CLI calls.
    const singlePrs = [
      mapOriginPr({
        number: 11,
        headRef: "cursor/fix-a",
        author: { id: "u1", kind: "user", displayName: "alice" },
        status: "merged",
        createdAt: recentDate,
        mergedAt: recentDate,
        changedFiles: 3,
      }),
      mapOriginPr({
        number: 12,
        headRef: "cursor/fix-b",
        author: { id: "u2", kind: "user", displayName: "bob" },
        status: "merged",
        createdAt: recentDate,
        mergedAt: recentDate,
        changedFiles: 2,
      }),
    ];
    const singleAudit = makeAudit({ components: [{ id: "app", share: 1 }] });
    singleAudit.profile!.components[0].path = ".";
    const singleSnap = computeOutcomes(singlePrs, singleAudit.profile!.components, rubric, filter, 30, "origin");
    assert.equal(singleSnap.agent.opened, 2);
    assert.equal(singleSnap.byComponent.app.opened, 2, "single root component attributes filesIncomplete agent PRs directly");
    assert.equal(singleSnap.filesIncomplete, undefined);

    // 2. Multi-component repo: hydrateOriginAgentPrFiles hydrates ONLY agent PRs via `pr diff --name-only`
    // (with fallback to `pr view --json files`) and produces non-zero byComponent counts.
    const multiPrs = [
      mapOriginPr({
        number: 21,
        headRef: "cursor/web-feature",
        author: { id: "u1", kind: "user", displayName: "alice" },
        status: "merged",
        createdAt: recentDate,
        mergedAt: recentDate,
        changedFiles: 2,
      }),
      mapOriginPr({
        number: 22,
        headRef: "cursor/api-feature",
        author: { id: "u2", kind: "user", displayName: "bob" },
        status: "merged",
        createdAt: recentDate,
        mergedAt: recentDate,
        changedFiles: 1,
      }),
      mapOriginPr({
        number: 23,
        headRef: "main/human-change",
        author: { id: "u3", kind: "user", displayName: "carol" },
        status: "merged",
        createdAt: recentDate,
        mergedAt: recentDate,
        changedFiles: 5,
      }),
    ];
    const seenCalls: string[][] = [];
    const runCmd: OriginCmdRunner = (args) => {
      seenCalls.push(args);
      if (args[1] === "diff" && args[2] === "21") {
        assert.ok(args.includes("--name-only"), "hydration prefers --name-only over full patch");
        return fakeOk("apps/web/src/index.ts\napps/web/package.json\n");
      }
      if (args[1] === "diff" && args[2] === "22") {
        return { ok: false, exitCode: 1, stdout: "", stderr: "transient diff error", notInstalled: false };
      }
      if (args[1] === "view" && args[2] === "22") {
        assert.equal(args[args.indexOf("--json") + 1], "files");
        return fakeOk(JSON.stringify({ files: [{ path: "services/api/src/server.ts" }] }));
      }
      throw new Error(`unexpected origin call: ${args.join(" ")}`);
    };

    const hydrated = await hydrateOriginAgentPrFiles("/tmp", multiPrs, filter, { runCmd });
    assert.equal(hydrated.hydrated, 2);
    assert.equal(hydrated.skipped, 0);
    assert.ok(!seenCalls.some((c) => c.includes("23")), "control PRs must not be hydrated");

    const multiAudit = makeAudit({
      components: [
        { id: "web", share: 0.5 },
        { id: "api", share: 0.5 },
      ],
    });
    multiAudit.profile!.components[0].path = "apps/web";
    multiAudit.profile!.components[1].path = "services/api";
    const multiSnap = computeOutcomes(multiPrs, multiAudit.profile!.components, rubric, filter, 30, "origin");
    assert.equal(multiSnap.byComponent.web.opened, 1);
    assert.equal(multiSnap.byComponent.api.opened, 1);
    assert.equal(multiSnap.filesIncomplete, undefined);
  });

  test("fetchOriginPrs computes truncated accurately across full, exact-boundary, and out-of-order batches", () => {
    const recentDate = `${addDays(today(), -2)}T12:00:00Z`;
    const oldDate = `${addDays(today(), -90)}T12:00:00Z`;

    // All maxPrs+1 inside window -> truncated
    const allRecent: OriginCmdRunner = () =>
      fakeOk(
        JSON.stringify([
          { number: 3, headRef: "a", status: "open", createdAt: recentDate },
          { number: 2, headRef: "b", status: "open", createdAt: recentDate },
          { number: 1, headRef: "c", status: "open", createdAt: recentDate },
        ]),
      );
    const rTrunc = fetchOriginPrs("/tmp", "acme/app", 30, 2, { reverts: false, runCmd: allRecent });
    assert.equal(rTrunc.truncated, true);
    assert.equal(rTrunc.prs.length, 2);

    // Exactly maxPrs inside window and the (maxPrs+1)-th PR is older than since -> NOT truncated
    const exactBoundary: OriginCmdRunner = () =>
      fakeOk(
        JSON.stringify([
          { number: 3, headRef: "a", status: "open", createdAt: recentDate },
          { number: 2, headRef: "b", status: "open", createdAt: recentDate },
          { number: 1, headRef: "c", status: "open", createdAt: oldDate },
        ]),
      );
    const rExact = fetchOriginPrs("/tmp", "acme/app", 30, 2, { reverts: false, runCmd: exactBoundary });
    assert.equal(rExact.truncated, false);
    assert.equal(rExact.prs.length, 2);

    // Out-of-order updatedAt list: older PR appears first while list[maxPrs] is still in window -> truncated
    const outOfOrder: OriginCmdRunner = () =>
      fakeOk(
        JSON.stringify([
          { number: 3, headRef: "a", status: "open", createdAt: oldDate },
          { number: 2, headRef: "b", status: "open", createdAt: recentDate },
          { number: 1, headRef: "c", status: "open", createdAt: recentDate },
        ]),
      );
    const rOutOfOrder = fetchOriginPrs("/tmp", "acme/app", 30, 2, { reverts: false, runCmd: outOfOrder });
    assert.equal(rOutOfOrder.truncated, true);
    assert.equal(rOutOfOrder.prs.length, 2);

    // Crosses boundary with fewer than maxPrs in window -> NOT truncated
    const crossesBoundary: OriginCmdRunner = () =>
      fakeOk(
        JSON.stringify([
          { number: 3, headRef: "a", status: "open", createdAt: recentDate },
          { number: 2, headRef: "b", status: "open", createdAt: oldDate },
          { number: 1, headRef: "c", status: "open", createdAt: oldDate },
        ]),
      );
    const rComplete = fetchOriginPrs("/tmp", "acme/app", 30, 2, { reverts: false, runCmd: crossesBoundary });
    assert.equal(rComplete.truncated, false);
    assert.equal(rComplete.prs.length, 1);
  });

  test("fetchOriginCiAtHead uses search-safe fields and hydrates checks via origin pr checks (both headSha and mergeCommitSha)", () => {
    const headSha = "1111111111111111111111111111111111111111";
    const mergeSha = "2222222222222222222222222222222222222222";
    const forbiddenSearchFields = new Set(["mergedBy", "mergeCommitSha", "reviews", "latestReviews", "commits", "files", "ciState"]);

    // Case 1: direct headSha match avoids unnecessary `origin pr view`
    const headCalls: string[][] = [];
    const runHead: OriginCmdRunner = (args) => {
      headCalls.push(args);
      if (args[1] === "list") {
        const fields = args[args.indexOf("--json") + 1].split(",");
        for (const f of fields) assert.ok(!forbiddenSearchFields.has(f), `search call must not request ${f}`);
        return fakeOk(JSON.stringify([{ number: 42, headSha, status: "open" }]));
      }
      if (args[1] === "checks") {
        assert.equal(args[args.indexOf("--json") + 1], ORIGIN_PR_CHECKS_FIELDS);
        return fakeOk(
          JSON.stringify([
            { id: "chk-1", name: "unit-tests", headSha, status: "completed", conclusion: "success", detailsUrl: "https://ci.example/1" },
          ]),
        );
      }
      throw new Error(`unexpected command: ${args.join(" ")}`);
    };

    const headSnap = fetchOriginCiAtHead("/tmp", "acme/app", headSha, { runCmd: runHead });
    assert.equal(headSnap.ciStatus, "pass");
    assert.equal(headSnap.passed, 1);
    assert.equal(headCalls.length, 2, "only pr list --search + pr checks needed on direct headSha match");
    assert.equal(ORIGIN_PR_SEARCH_CI_FIELDS, "number,headSha,status");

    // Case 2: mergeCommitSha match probes `origin pr view` only when headSha doesn't match
    const mergeCalls: string[][] = [];
    const runMerge: OriginCmdRunner = (args) => {
      mergeCalls.push(args);
      if (args[1] === "list") {
        return fakeOk(JSON.stringify([{ number: 55, headSha, status: "merged" }]));
      }
      if (args[1] === "view") {
        return fakeOk(JSON.stringify({ number: 55, headSha, mergeCommitSha: mergeSha, ciState: null }));
      }
      if (args[1] === "checks") {
        return fakeOk(
          JSON.stringify([
            { id: "chk-2", name: "build", headSha, status: "completed", conclusion: "success", detailsUrl: "https://ci.example/2" },
          ]),
        );
      }
      throw new Error(`unexpected command: ${args.join(" ")}`);
    };

    const mergeSnap = fetchOriginCiAtHead("/tmp", "acme/app", mergeSha, { runCmd: runMerge });
    assert.equal(mergeSnap.ciStatus, "pass");
    assert.equal(mergeSnap.passed, 1);
    assert.deepEqual(
      mergeCalls.map((c) => c[1]),
      ["list", "view", "checks"],
    );
  });

  test("collectOriginOutcomesData isolates fetchOriginPrs, fetchOriginCiAtHead, and fetchOriginBranchProtection failures", () => {
    const commit = "abcdef1234567890abcdef1234567890abcdef12";
    const baseOpts = {
      repoSlug: "acme/app",
      windowDays: 30,
      maxPrs: 100,
      reverts: true,
      commit,
      defaultBranch: "main",
      includeCiAndBp: true,
    };

    // PR fetch fails -> CI-at-HEAD and branch protection still run and succeed
    const res1 = collectOriginOutcomesData("/tmp", baseOpts, {
      fetchPrs: () => {
        throw new Error("transient 502 on pr list");
      },
      fetchCiAtHead: () => ({
        repoSlug: "acme/app",
        commit,
        ciStatus: "pass",
        checks: [],
        passed: 2,
        failed: 0,
        pending: 0,
        cancelled: 0,
        skipped: 0,
        detail: "2 checks passed",
      }),
      fetchBranchProtection: () => ({
        branch: "main",
        requirePullRequest: true,
        requiredStatusChecks: ["ci"],
        allowForcePushes: false,
        allowDeletions: false,
        enforceAdmins: true,
      }),
    });
    assert.equal(res1.prs.ok, false);
    assert.equal(res1.ciAtHead?.ciStatus, "pass");
    assert.equal(res1.branchProtection?.requirePullRequest, true);
    assert.match(res1.errors.prs ?? "", /transient 502/);

    // CI-at-HEAD throws -> PR fetch and branch protection still succeed
    const res2 = collectOriginOutcomesData("/tmp", baseOpts, {
      fetchPrs: () => ({ prs: [], truncated: false }),
      fetchCiAtHead: () => {
        throw new Error("ci timeout");
      },
      fetchBranchProtection: () => ({
        branch: "main",
        requirePullRequest: true,
        requiredStatusChecks: [],
        allowForcePushes: false,
        allowDeletions: false,
        enforceAdmins: true,
      }),
    });
    assert.equal(res2.prs.ok, true);
    assert.equal(res2.ciAtHead?.ciStatus, "unavailable");
    assert.equal(res2.branchProtection?.requirePullRequest, true);
    assert.match(res2.errors.ciAtHead ?? "", /ci timeout/);
  });

  test("author.kind === 'app' maps to app/<name> like service_account and matches raw or prefixed filter.authors", () => {
    const appPr = mapOriginPr({
      number: 7,
      headRef: "feature/auto",
      author: { id: "managed-app-1", kind: "app", displayName: "bot-actor" },
      status: "merged",
      createdAt: "2026-12-01T00:00:00Z",
      mergedAt: "2026-12-01T01:00:00Z",
    });
    assert.equal(appPr.author, "app/bot-actor");
    assert.equal(appPr.authorKind, "app");

    const svcPr = mapOriginPr({
      number: 8,
      headRef: "feature/svc",
      author: { id: "svc-1", kind: "service_account", displayName: "deploy-svc" },
      status: "merged",
      createdAt: "2026-12-01T00:00:00Z",
      mergedAt: "2026-12-01T01:00:00Z",
    });
    assert.equal(svcPr.author, "app/deploy-svc");
    assert.equal(svcPr.authorKind, "service_account");

    const defaultFilter: Filter = { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] };
    assert.equal(isBotPr(appPr, defaultFilter), true, "untracked app PR is treated as bot");
    assert.equal(isBotPr(svcPr, defaultFilter), true, "untracked service_account PR is treated as bot");

    const rawAuthorFilter: Filter = { branchPrefixes: [], labels: [], authors: ["bot-actor"], coAuthorTrailers: [] };
    assert.equal(isBotPr(appPr, rawAuthorFilter), false, "explicit raw displayName keeps app PR");
    assert.equal(isAgentPr(appPr, rawAuthorFilter), true);

    const prefixedFilter: Filter = { branchPrefixes: [], labels: [], authors: ["app/bot-actor"], coAuthorTrailers: [] };
    assert.equal(isBotPr(appPr, prefixedFilter), false, "explicit app/<name> keeps app PR");
    assert.equal(isAgentPr(appPr, prefixedFilter), true);
  });
});

describe("fallback-install and sibling blocked install scoring inversion", () => {
  test("not_run declared install blocked by declaredScriptEscape is emitted before passing fallback and reaches Level 1", async () => {
    const dir = makeTree({ "package.json": JSON.stringify({ name: "demo", scripts: { test: "node -e 'process.exit(0)'" } }) });
    try {
      const audit = makeAudit({ components: [{ id: "pkg", share: 1 }] });
      audit.evidence = [];
      audit.contract = [
        { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "cd /var/live-checkout && pnpm install", source: ".cursor/environment.json install", reason: "declared install", timeoutSec: 300 },
        { id: "cmd-repo-frozen-install", kind: "install", component: "*", cwd: ".", command: "pnpm install --frozen-lockfile", source: "readiness", reason: "frozen fallback", timeoutSec: 300, fallbackFor: "cmd-repo-install" },
        { id: "cmd-pkg-test", kind: "test", component: "pkg", cwd: ".", command: "pnpm test", source: "package.json scripts.test", reason: "test", timeoutSec: 300 },
      ];
      const ex = fakeExecutor(dir, "fresh_copy", (cmd) => {
        if (cmd.includes("pnpm install --frozen-lockfile")) return { exitCode: 0, output: "Done in 1.2s\n", timedOut: false, durationMs: 20 };
        if (cmd === "pnpm test") return { exitCode: 0, output: "      Tests  12 passed (12)\n", timedOut: false, durationMs: 20 };
        throw new Error(`escaped command should never execute: ${cmd}`);
      });

      const results = await runContract(ex, audit.contract, {
        components: new Set(["pkg"]),
        budget: newBudget(10, 60),
        registryValues: [],
        profile: audit.profile!,
        repo: "/var/live-checkout",
      });
      const ordered = orderPhaseResults(results);
      assert.ok(
        ordered.findIndex((r) => r.cmd.id === "cmd-repo-install") < ordered.findIndex((r) => r.cmd.id === "cmd-repo-frozen-install"),
        "blocked/not_run declared install is emitted before fallback install",
      );

      for (const r of ordered) evidenceFromPhase(audit, ex, r, []);
      const states = componentStates(audit, rubric, "pkg");
      assert.equal(states["clean.install"].state, "met");
      assert.equal(states["clean.test"].state, "met");
      const flat = Object.fromEntries(Object.entries(states).map(([k, v]) => [k, v.state]));
      assert.equal(componentLevel(rubric, flat).level, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("passing repo-wide fallback install is not demoted by a later sibling blocked install on the component", () => {
    const audit = makeAudit({ components: [{ id: "pkg", share: 1 }] });
    audit.evidence = [];
    audit.contract = [
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "./init.sh", source: ".cursor/environment.json install", reason: "declared install", timeoutSec: 300 },
      { id: "cmd-repo-frozen-install", kind: "install", component: "*", cwd: ".", command: "pnpm install --frozen-lockfile", source: "readiness", reason: "fallback", timeoutSec: 300, fallbackFor: "cmd-repo-install" },
    ];
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "*",
      contractId: "cmd-repo-frozen-install",
      kind: "install",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "pass",
      summary: "pnpm install passed",
      exitCode: 0,
    });
    // Later sibling blocked row scoped to `pkg` (as produced when a blocked `*` install is scoped).
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "pkg",
      contractId: "cmd-repo-install",
      kind: "install",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "blocked",
      blocked: "credentials scrubbed",
      summary: "blocked",
    });

    const states = componentStates(audit, rubric, "pkg");
    assert.equal(states["clean.install"].state, "met");
  });

  test("undetermined sibling install in the same scope is not masked by a passing install", () => {
    const audit = makeAudit({ components: [{ id: "pkg", share: 1 }] });
    audit.evidence = [];
    audit.contract = [
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "./init.sh", source: ".cursor/environment.json install", reason: "declared install", timeoutSec: 300 },
      { id: "cmd-repo-frozen-install", kind: "install", component: "*", cwd: ".", command: "pnpm install --frozen-lockfile", source: "readiness", reason: "fallback", timeoutSec: 300, fallbackFor: "cmd-repo-install" },
    ];
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "*",
      contractId: "cmd-repo-frozen-install",
      kind: "install",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "pass",
      summary: "pnpm install passed",
      exitCode: 0,
    });
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "*",
      contractId: "cmd-repo-install",
      kind: "install",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "fail",
      summary: "ambiguous install failure",
      exitCode: 1,
      attribution: {
        verdict: "undetermined",
        basis: "faithful_run",
        detail: "install failed with undetermined cause",
      },
    });

    const states = componentStates(audit, rubric, "pkg");
    assert.equal(states["clean.install"].state, "unknown");
  });
});

describe("Buildkite test/fixture subdirectories excluded under .buildkite/", () => {
  test("nested tests/testdata/fixtures/__fixtures__/__tests__ under .buildkite/ do not downgrade CI permissions check", () => {
    const dir = makeTree({
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push, pull_request]",
        "permissions:",
        "  contents: read",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - run: npm test",
      ].join("\n"),
      ".buildkite/pipelines/release/tests/testdata/sample.pipeline.yaml": "steps:\n  - label: fixture\n    command: echo hi\n",
      ".buildkite/pipelines/release/fixtures/sample.yml": "steps:\n  - label: fixture\n    command: echo hi\n",
      ".buildkite/__fixtures__/sample.yaml": "steps:\n  - label: fixture\n    command: echo hi\n",
      ".buildkite/__tests__/sample.yml": "steps:\n  - label: fixture\n    command: echo hi\n",
      ".buildkite/testdata/sample.yaml": "steps:\n  - label: fixture\n    command: echo hi\n",
      ".buildkite/test/sample.yaml": "steps:\n  - label: fixture\n    command: echo hi\n",
    });
    try {
      const fixturePaths = [
        ".buildkite/pipelines/release/tests/testdata/sample.pipeline.yaml",
        ".buildkite/pipelines/release/fixtures/sample.yml",
        ".buildkite/__fixtures__/sample.yaml",
        ".buildkite/__tests__/sample.yml",
        ".buildkite/testdata/sample.yaml",
        ".buildkite/test/sample.yaml",
      ];
      for (const rel of fixturePaths) {
        assert.equal(isBuildkitePipelineFile(dir, rel), false, `${rel} must be excluded from Buildkite pipelines`);
        assert.equal(isCiFile(rel, dir), false, `${rel} must not be classified as a CI file`);
      }

      const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
      audit.profile!.ciFiles = [".github/workflows/ci.yml", ...fixturePaths];
      const br = evaluateBlastRadius(dir, audit.profile!);
      assert.equal(br.ciPermissions.outcome, "pass", "Buildkite testdata fixtures must not downgrade ciPermissions to unknown");
      assert.equal(br.ciPermissions.workflows.length, 1, "only the real GitHub Actions workflow is audited");

      // Positive control: a real non-test Buildkite pipeline IS still detected.
      const realPath = ".buildkite/pipelines/release/pipeline.yaml";
      mkdirSync(dirname(join(dir, realPath)), { recursive: true });
      writeFileSync(join(dir, realPath), "steps:\n  - label: deploy\n    command: make deploy\n", "utf8");
      assert.equal(isBuildkitePipelineFile(dir, realPath), true);
      assert.equal(isCiFile(realPath, dir), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("declaredScriptEscape preserves shell-fed heredoc bodies", () => {
  test("catches escape commands inside bash/sh/zsh and piped-to-shell heredocs while stripping non-shell heredocs", () => {
    const dir = makeTree({
      "scripts/bash-heredoc.sh": [
        "#!/usr/bin/env bash",
        "bash <<EOF",
        "cd /var/live-repo && npm ci",
        "EOF",
      ].join("\n"),
      "scripts/sh-quoted-heredoc.sh": [
        "#!/bin/sh",
        "sh -eu <<'END'",
        "cd /var/live-repo && npm ci",
        "END",
      ].join("\n"),
      "scripts/piped-heredoc.sh": [
        "#!/usr/bin/env bash",
        "cat <<EOF | bash",
        "cd /var/live-repo && npm ci",
        "EOF",
      ].join("\n"),
      "scripts/env-zsh-heredoc.sh": [
        "#!/usr/bin/env bash",
        "env FOO=1 /bin/zsh <<-EOF",
        "\tcd /var/live-repo && npm ci",
        "\tEOF",
      ].join("\n"),
      "scripts/inline-env-bash-heredoc.sh": [
        "#!/usr/bin/env bash",
        "FOO=1 BAR=two bash <<EOF",
        "cd /var/live-repo && npm ci",
        "EOF",
      ].join("\n"),
      "scripts/piped-inline-env-heredoc.sh": [
        "#!/usr/bin/env bash",
        "cat <<EOF | FOO=1 bash",
        "cd /var/live-repo && npm ci",
        "EOF",
      ].join("\n"),
      "scripts/cat-doc-heredoc.sh": [
        "#!/usr/bin/env bash",
        "cat > notes.txt <<EOF",
        "cd /var/live-repo && npm ci",
        "EOF",
      ].join("\n"),
      "scripts/python-heredoc.sh": [
        "#!/usr/bin/env bash",
        "python3 <<EOF",
        'print("cd /var/live-repo")',
        "EOF",
      ].join("\n"),
    });
    try {
      const mk = (script: string) => ({
        kind: "install" as const,
        cwd: ".",
        command: `bash ${script}`,
        source: ".cursor/environment.json install",
      });

      assert.ok(declaredScriptEscape(dir, mk("scripts/bash-heredoc.sh"), "/var/live-repo"), "bash <<EOF body must be inspected");
      assert.ok(declaredScriptEscape(dir, mk("scripts/sh-quoted-heredoc.sh"), "/var/live-repo"), "sh -eu <<'END' body must be inspected");
      assert.ok(declaredScriptEscape(dir, mk("scripts/piped-heredoc.sh"), "/var/live-repo"), "cat <<EOF | bash body must be inspected");
      assert.ok(declaredScriptEscape(dir, mk("scripts/env-zsh-heredoc.sh"), "/var/live-repo"), "env /bin/zsh <<-EOF body must be inspected");
      assert.ok(declaredScriptEscape(dir, mk("scripts/inline-env-bash-heredoc.sh"), "/var/live-repo"), "FOO=1 bash <<EOF body must be inspected");
      assert.ok(declaredScriptEscape(dir, mk("scripts/piped-inline-env-heredoc.sh"), "/var/live-repo"), "cat <<EOF | FOO=1 bash body must be inspected");
      assert.equal(declaredScriptEscape(dir, mk("scripts/cat-doc-heredoc.sh"), "/var/live-repo"), null, "non-shell cat <<EOF body stays stripped");
      assert.equal(declaredScriptEscape(dir, mk("scripts/python-heredoc.sh"), "/var/live-repo"), null, "non-shell python3 <<EOF body stays stripped");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
