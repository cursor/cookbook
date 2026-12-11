import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  auditBuildkitePermissions,
  auditOriginCiPermissions,
  checkBranchProtection,
  checkCiPermissionsAndOidc,
  checkCodeownersCoverage,
  evaluateBlastRadius,
  findAgenticOwnersPolicies,
  matchAgenticOwners,
  matchCodeowners,
  parseAgenticOwnersPolicy,
  parseCodeowners,
} from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import {
  ORIGIN_AUTH_HINT,
  detectForge,
  detectLocalForge,
  isOriginRemoteHost,
  mapOriginPr,
  parseOriginAuthStatus,
  parseOriginRepoViewResult,
  parseOriginRulesets,
  parseRemoteSlug,
  scanExternalSystemsHint,
  summarizeOriginCiForCommit,
} from "../skill/agent-readiness/scripts/lib/origin.ts";
import type { OriginCheckRun, OriginCmdResult, OriginPrJson, OriginRuleset } from "../skill/agent-readiness/scripts/lib/origin.ts";
import { computeOutcomes, isAgentPr, isBotPr } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import { ciCommands, hasBuildkiteTopLevelSteps, isCiFile, parseBuildkiteCommands, parseOriginCiCommands } from "../skill/agent-readiness/scripts/lib/plan/ci.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { removeTree } from "../skill/agent-readiness/scripts/lib/teardown.ts";
import { readText } from "../skill/agent-readiness/scripts/lib/util.ts";
import { commitAll, readiness } from "../support/tools/fixture.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const rubric = loadRubric(latestRubricVersion());

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "readiness-7d-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

function cliOk(stdout: string): OriginCmdResult {
  return { ok: true, exitCode: 0, stdout, stderr: "", notInstalled: false };
}

function cliFail(exitCode: number | null, opts: { stdout?: string; stderr?: string; notInstalled?: boolean } = {}): OriginCmdResult {
  return {
    ok: false,
    exitCode,
    stdout: opts.stdout ?? "",
    stderr: opts.stderr ?? "",
    notInstalled: opts.notInstalled ?? false,
  };
}

describe("Origin forge detection & CLI contract (no origin api)", () => {
  test("parses Origin and GitHub remote URLs cleanly (HTTPS, /git/ prefix, and SCP)", () => {
    assert.deepEqual(parseRemoteSlug("https://origin.example.com/acme/platform-app.git"), {
      host: "origin.example.com",
      slug: "acme/platform-app",
    });
    assert.deepEqual(parseRemoteSlug("https://origin.example.com/git/acme/platform-app.git"), {
      host: "origin.example.com",
      slug: "acme/platform-app",
    });
    assert.deepEqual(parseRemoteSlug("git@origin.example.com:acme/platform-app.git"), {
      host: "origin.example.com",
      slug: "acme/platform-app",
    });
    assert.deepEqual(parseRemoteSlug("https://github.com/acme/platform-app.git"), {
      host: "github.com",
      slug: "acme/platform-app",
    });
    assert.equal(isOriginRemoteHost("origin.example.com"), true);
    assert.equal(isOriginRemoteHost("github.com"), false);
  });

  test("never invokes `origin api` anywhere in scripts/lib/origin.ts", () => {
    const src = readText(join(process.cwd(), "skill/agent-readiness/scripts/lib/origin.ts"));
    const nonCommentLines = src
      .split("\n")
      .filter((l) => !/^\s*\/\//.test(l) && !/^\s*\*/.test(l))
      .join("\n");
    assert.doesNotMatch(nonCommentLines, /["'`]api["'`]/);
    assert.doesNotMatch(nonCommentLines, /origin\s+api\b/);
  });

  test("parses origin auth status and repo view exit modes accurately", () => {
    const authed = parseOriginAuthStatus(
      cliOk("Account: alice\nAuth method: token\nEndpoint: https://origin.example.com\nToken: valid\nOrg: acme\n"),
    );
    assert.equal(authed.authenticated, true);
    assert.equal(authed.endpointHost, "origin.example.com");

    const unauthed = parseOriginAuthStatus(cliFail(1, { stdout: "Not authenticated. Run `origin auth login`." }));
    assert.equal(unauthed.authenticated, false);
    assert.equal(unauthed.endpointHost, null);

    const notFound = parseOriginRepoViewResult(cliFail(1, { stderr: "Error: Repository acme/missing was not found on Origin." }));
    assert.equal(notFound.ok, false);
    if (!notFound.ok) assert.equal(notFound.reason, "not_found");

    const repoUnauthed = parseOriginRepoViewResult(cliFail(1, { stderr: "Error: Not authenticated. Run `origin auth login`." }));
    assert.equal(repoUnauthed.ok, false);
    if (!repoUnauthed.ok) assert.equal(repoUnauthed.reason, "not_authenticated");

    const missingCli = parseOriginRepoViewResult(cliFail(null, { notInstalled: true }));
    assert.equal(missingCli.ok, false);
    if (!missingCli.ok) assert.equal(missingCli.reason, "not_installed");
  });

  test("detectForge routes no-mirror and outbound to Origin SOT, inbound and transitioning-* to GitHub SOT, and handles fallbacks", () => {
    const noMirror = detectForge("/tmp/fake", {
      remoteUrl: "https://origin.example.com/acme/platform-app.git",
      repoView: () => ({
        ok: true,
        repo: {
          org: "acme",
          name: "platform-app",
          defaultBranch: "main",
          mirrorStatus: "no-mirror",
          visibility: "private",
          cloneUrl: "https://origin.example.com/acme/platform-app.git",
        },
      }),
      ghAuth: () => true,
    });
    assert.equal(noMirror.forge, "origin");
    assert.equal(noMirror.authenticated, true);
    assert.equal(noMirror.mirrorStatus, "no-mirror");
    assert.equal(noMirror.slug, "acme/platform-app");
    assert.equal(noMirror.defaultBranch, "main");

    const outbound = detectForge("/tmp/fake", {
      remoteUrl: "https://origin.example.com/git/acme/platform-app.git",
      repoView: () => ({
        ok: true,
        repo: { org: "acme", name: "platform-app", defaultBranch: "trunk", mirrorStatus: "outbound" },
      }),
      ghAuth: () => true,
    });
    assert.equal(outbound.forge, "origin");
    assert.equal(outbound.defaultBranch, "trunk");

    const inbound = detectForge("/tmp/fake", {
      remoteUrl: "https://origin.example.com/acme/platform-app.git",
      repoView: () => ({
        ok: true,
        repo: { org: "acme", name: "platform-app", defaultBranch: "main", mirrorStatus: "inbound" },
      }),
      ghAuth: () => true,
    });
    assert.equal(inbound.forge, "github");
    assert.equal(inbound.authenticated, true);
    assert.equal(inbound.mirrorStatus, "inbound");

    const transitioning = detectForge("/tmp/fake", {
      remoteUrl: "https://origin.example.com/acme/platform-app.git",
      repoView: () => ({
        ok: true,
        repo: { org: "acme", name: "platform-app", defaultBranch: "main", mirrorStatus: "transitioning-to-origin" },
      }),
      ghAuth: () => true,
    });
    assert.equal(transitioning.forge, "github");

    const originUnauthed = detectForge("/tmp/fake", {
      remoteUrl: "https://origin.example.com/acme/platform-app.git",
      repoView: () => ({ ok: false, reason: "not_authenticated", detail: "Error: Not authenticated." }),
      ghAuth: () => false,
    });
    assert.equal(originUnauthed.forge, "origin");
    assert.equal(originUnauthed.authenticated, false);
    assert.equal(originUnauthed.error, ORIGIN_AUTH_HINT);

    const ghFallbackMissingCli = detectForge("/tmp/fake", {
      remoteUrl: "https://github.com/acme/platform-app.git",
      repoView: () => ({ ok: false, reason: "not_installed", detail: "origin CLI not installed" }),
      ghAuth: () => true,
    });
    assert.equal(ghFallbackMissingCli.forge, "github");
    assert.equal(ghFallbackMissingCli.authenticated, true);
    assert.equal(ghFallbackMissingCli.slug, "acme/platform-app");
  });
});

describe("Origin PR outcomes, CI-at-HEAD, and rulesets", () => {
  const samplePrs: OriginPrJson[] = [
    {
      id: "chg_01",
      number: 1042,
      title: "fix(billing): handle null currency code",
      headRef: "cursor/fix-null-currency-a1b2",
      baseRef: "main",
      author: { id: "user_01", kind: "user", displayName: "alice", avatarUrl: "https://origin.example.com/avatars/alice.png" },
      mergedBy: { id: "user_02", kind: "user", displayName: "bob", avatarUrl: "https://origin.example.com/avatars/bob.png" },
      status: "merged",
      isDraft: false,
      createdAt: "2026-12-01T10:00:00Z",
      updatedAt: "2026-12-01T11:30:00Z",
      mergedAt: "2026-12-01T11:30:00Z",
      closedAt: null,
      mergeCommitSha: "cccccccccccccccccccccccccccccccccccccccc",
      additions: 24,
      deletions: 5,
      changedFiles: 2,
      headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      url: "https://origin.example.com/acme/platform-app/pull/1042",
      reviews: [
        {
          id: "rev_01",
          changeId: "chg_01",
          versionNumber: 1,
          author: { id: "user_02", kind: "user", displayName: "bob" },
          verdict: "approve",
          body: "LGTM",
          createdAt: "2026-12-01T11:00:00Z",
          submittedAt: "2026-12-01T11:00:00Z",
          dismissal: null,
        },
      ],
      latestReviews: [],
      reviewDecision: "APPROVED",
      commits: [{ sha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", message: "fix(billing): handle null currency code\n\nCo-authored-by: Cursor Agent <agent@example.com>" }],
      files: [
        { path: "apps/billing/src/currency.ts", oldPath: null, changeKind: "modified", isBinary: false, additions: 14, deletions: 5 },
        { path: "apps/billing/src/currency.test.ts", oldPath: null, changeKind: "modified", isBinary: false, additions: 10, deletions: 0 },
      ],
      ciState: {
        checkRunGroups: [
          {
            id: "grp_01",
            name: "CI",
            checkRuns: [
              {
                id: "chk_01",
                name: "unit-tests",
                detailsUrl: "https://ci.example.com/builds/101",
                status: "completed",
                conclusion: "success",
                headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
              },
            ],
          },
        ],
      },
    },
    {
      id: "chg_02",
      number: 1043,
      title: "chore(deps): bump lockfile",
      headRef: "bot/deps-update",
      baseRef: "main",
      author: { id: "sa_00000000-0000-4000-8000-000000000099", kind: "service_account", displayName: "deps-bot", avatarUrl: "" },
      mergedBy: null,
      status: "merged",
      isDraft: false,
      createdAt: "2026-12-02T09:00:00Z",
      updatedAt: "2026-12-02T09:15:00Z",
      mergedAt: "2026-12-02T09:15:00Z",
      closedAt: null,
      mergeCommitSha: "dddddddddddddddddddddddddddddddddddddddd",
      additions: 2,
      deletions: 2,
      changedFiles: 1,
      headSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee",
      baseSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      reviews: [],
      latestReviews: [],
      reviewDecision: "APPROVED",
      files: [{ path: "pnpm-lock.yaml", oldPath: null, changeKind: "modified", isBinary: false, additions: 2, deletions: 2 }],
      ciState: { checkRunGroups: [] },
    },
    {
      id: "chg_03",
      number: 1044,
      title: "feat(billing): add retry policy",
      headRef: "feature/retry",
      baseRef: "main",
      author: { id: "user_02", kind: "user", displayName: "bob" },
      status: "open",
      isDraft: false,
      createdAt: "2026-12-03T12:00:00Z",
      mergedAt: null,
      closedAt: null,
      reviews: [{ verdict: "request_changes" }],
      reviewDecision: "CHANGES_REQUESTED",
      files: [{ path: "apps/billing/src/retry.ts" }],
      ciState: {
        checkRunGroups: [
          {
            id: "grp_02",
            name: "CI",
            checkRuns: [{ name: "unit-tests", status: "completed", conclusion: "failure", headSha: "ffffffffffffffffffffffffffffffffffffffff" }],
          },
        ],
      },
    },
  ];

  test("maps Origin PR JSON into ExtendedPrRecord, detects service_account bots, request_changes, and CI-at-HEAD", () => {
    const mapped = samplePrs.map(mapOriginPr);
    const [agentPr, servicePr, humanPr] = mapped;

    assert.equal(agentPr.number, 1042);
    assert.equal(agentPr.state, "MERGED");
    assert.equal(agentPr.author, "alice");
    assert.equal(agentPr.authorKind, "user");
    assert.equal(agentPr.firstCheck, "success");
    assert.equal(agentPr.changesRequested, false);
    assert.deepEqual(agentPr.coAuthors, ["Cursor Agent"]);
    assert.deepEqual(agentPr.files, ["apps/billing/src/currency.ts", "apps/billing/src/currency.test.ts"]);

    assert.equal(servicePr.authorKind, "service_account");
    assert.equal(isBotPr(servicePr, { authors: [], labels: [], branchPrefixes: ["cursor/"], coAuthorTrailers: [] }), true);
    assert.equal(isBotPr(servicePr, { authors: [servicePr.author], labels: [], branchPrefixes: ["cursor/"], coAuthorTrailers: [] }), false);

    assert.equal(humanPr.state, "OPEN");
    assert.equal(humanPr.changesRequested, true);
    assert.equal(humanPr.firstCheck, "failure");

    const prChecks: OriginCheckRun[] = [
      {
        id: "chk_01",
        name: "unit-tests",
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        description: null,
        status: "completed",
        conclusion: "success",
        detailsUrl: "https://ci.example.com/builds/101",
        startedAt: "2026-12-01T10:01:00Z",
        completedAt: "2026-12-01T10:04:00Z",
        group: { id: "grp_01", name: "CI", detailsUrl: null },
      },
    ];
    const ciSnap = summarizeOriginCiForCommit("acme/platform-app", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", samplePrs[0], prChecks);
    assert.equal(ciSnap.ciStatus, "pass");
    assert.equal(ciSnap.passed, 1);
    assert.equal(ciSnap.failed, 0);

    const missingSnap = summarizeOriginCiForCommit("acme/platform-app", "9999999999999999999999999999999999999999", null, []);
    assert.equal(missingSnap.ciStatus, "missing");
  });

  test("Origin outcomes source renders as production Origin data rather than recorded PR file", () => {
    const mapped = samplePrs.map(mapOriginPr);
    const audit = makeAudit({ components: [{ id: "billing", share: 1, faults: "pass" }] });
    audit.profile!.components[0].path = "apps/billing";
    audit.outcomes = computeOutcomes(
      mapped,
      audit.profile!.components,
      rubric,
      { authors: [], labels: [], branchPrefixes: ["cursor/"], coAuthorTrailers: ["Cursor Agent"] },
      30,
      "origin",
    );
    assert.equal(audit.outcomes.source, "origin");
    const report = reportFor(audit);
    assert.equal(report.details.outcomes?.source, "Origin through origin CLI");
    assert.doesNotMatch(renderMarkdown(report, rubric), /Outcomes come from a recorded PR file/);
    assert.doesNotMatch(renderHtml(report), /Outcomes come from a recorded PR file/);
  });

  test("maps origin ruleset list onto BranchProtectionSnapshot", () => {
    const rulesets: OriginRuleset[] = [
      {
        id: "rs_01",
        name: "main-merge-protection",
        enforcement: "active",
        kind: "merge_branch",
        includedRefNames: ["~DEFAULT_BRANCH"],
        excludedRefNames: [],
        rules: [
          { id: "r_01", ruleType: "pull_request", parameters: { requiredApprovingReviewCount: 1, requireCodeOwnerReview: true } },
          {
            id: "r_02",
            ruleType: "require_status_checks",
            parameters: {
              requiredChecks: [
                { name: "unit-tests", actorId: "app_ci", groupKey: "ci", actorKind: "app" },
                { name: "typecheck", actorId: "app_ci", groupKey: "ci", actorKind: "app" },
              ],
            },
          },
        ],
        bypassActors: [],
      },
      {
        id: "rs_02",
        name: "main-push-protection",
        enforcement: "active",
        kind: "push_branch",
        includedRefNames: ["refs/heads/main"],
        excludedRefNames: [],
        rules: [
          { id: "r_03", ruleType: "non_fast_forward", parameters: {} },
          { id: "r_04", ruleType: "deletion", parameters: {} },
          { id: "r_05", ruleType: "block_direct_updates", parameters: {} },
        ],
        bypassActors: [],
      },
      {
        id: "rs_03",
        name: "inactive-ruleset",
        enforcement: "disabled",
        kind: "merge_branch",
        includedRefNames: ["~ALL"],
        excludedRefNames: [],
        rules: [{ id: "r_06", ruleType: "require_status_checks", parameters: { requiredChecks: [{ name: "disabled-check" }] } }],
      },
    ];

    const snap = parseOriginRulesets(rulesets, "main");
    assert.ok(snap);
    assert.equal(snap.branch, "main");
    assert.equal(snap.requirePullRequest, true);
    assert.deepEqual(snap.requiredStatusChecks, ["typecheck", "unit-tests"]);
    assert.equal(snap.allowForcePushes, false);
    assert.equal(snap.allowDeletions, false);
    assert.equal(snap.enforceAdmins, true);

    const bp = checkBranchProtection("/tmp/nonexistent", [], snap);
    assert.equal(bp.outcome, "pass");
    assert.equal(bp.source, "live_snapshot");

    // Excluded default branch produces null snapshot (no matching active ruleset).
    const excludedSnap = parseOriginRulesets(
      [{ ...rulesets[0], includedRefNames: ["~ALL"], excludedRefNames: ["refs/heads/main"] }],
      "main",
    );
    assert.equal(excludedSnap, null);
  });
});

describe("ORIGIN_CODEOWNERS and distributed .agentic-owners/policy.yml", () => {
  test("ORIGIN_CODEOWNERS takes precedence over .github/CODEOWNERS, skips sections, and supports un-owned lines", () => {
    const parsed = parseCodeowners(
      [
        "# Origin codeowners",
        "[Core]",
        "* @acme/eng",
        "^[Optional Docs]",
        "docs/** @acme/docs",
        "src/auth/** @acme/security",
        "src/auth/generated/**",
      ].join("\n"),
    );
    assert.deepEqual(matchCodeowners(parsed, "src/auth/login.ts").owners, ["@acme/security"]);
    assert.deepEqual(matchCodeowners(parsed, "src/auth/generated/types.ts").owners, []);

    const dir = makeTree({
      "ORIGIN_CODEOWNERS": "* @acme/platform\n.cursor/** @acme/security\nsrc/auth/** @acme/security\n",
      ".github/CODEOWNERS": "# empty legacy file\n",
      ".cursor/environment.json": "{}",
      "src/auth/login.ts": "export const login = () => true;\n",
    });
    try {
      const files = ["ORIGIN_CODEOWNERS", ".github/CODEOWNERS", ".cursor/environment.json", "src/auth/login.ts"];
      const cov = checkCodeownersCoverage(dir, files);
      assert.equal(cov.outcome, "pass");
      assert.equal(cov.file, "ORIGIN_CODEOWNERS");
      assert.deepEqual(cov.uncovered, []);
    } finally {
      removeTree(dir);
    }
  });

  test("parses distributed .agentic-owners/policy.yml with deepest-dir precedence, global_exclusions, global_overrides, riskOnly, always_approve, and notify guards", () => {
    const rootYaml = [
      "version: 1",
      "global_exclusions:",
      '  - "*.lock"',
      '  - "generated/**"',
      "global_overrides:",
      '  - name: "security-override"',
      '    paths: ["**/auth/**", ".cursor/**"]',
      '    teams: ["security"]',
      '    skip_teams: ["payments-security"]',
      '    skip_paths: ["**/auth/public/**"]',
      "policies:",
      '  - name: "default-advisory"',
      '    paths: ["**"]',
      '    team: "platform"',
      "    mode: advisory",
      '  - name: "risk-prompt-only"',
      '    paths: ["**"]',
      "    prompt: |",
      "      Flag high-risk database or auth modifications.",
      '  - name: "notify-only-infra"',
      '    paths: ["infra/**"]',
      '    teams: ["ops"]',
      "    mode: notify",
      '  - name: "auto-approve-docs"',
      '    paths: ["migrations/auto/**"]',
      "    always_approve: true",
    ].join("\n");

    const paymentsYaml = [
      "version: 1",
      "policies:",
      '  - name: "payments-auth"',
      '    paths: ["auth/**"]',
      '    teams: ["payments-security"]',
      "    mode: hard",
      "    human_review_required: true",
      '  - name: "payments-prompt-only"',
      '    paths: ["auth/**"]',
      '    prompt: "Check idempotency keys."',
      '  - name: "payments-bot-only"',
      '    paths: ["bots/**"]',
      '    bots: ["review-bot"]',
      "    mode: hard",
    ].join("\n");

    const found = findAgenticOwnersPolicies([
      ".agentic-owners/policy.yml",
      ".agentic-owners/generated/policy.yml",
      "services/payments/.agentic-owners/policy.yml",
      "services/payments/.agentic-owners/generated/policy.yaml",
    ]);
    assert.deepEqual(found, [".agentic-owners/policy.yml", "services/payments/.agentic-owners/policy.yml"]);

    const docs = [
      parseAgenticOwnersPolicy(".agentic-owners/policy.yml", rootYaml),
      parseAgenticOwnersPolicy("services/payments/.agentic-owners/policy.yml", paymentsYaml),
    ];

    // Global exclusions beat everything.
    const excluded = matchAgenticOwners(docs, "generated/schema.ts");
    assert.equal(excluded.excluded, true);
    assert.equal(excluded.covered, false);

    // Deepest-dir policy wins, riskOnly prompt rule is ignored, and skip_teams prevents security-override duplication.
    const payAuth = matchAgenticOwners(docs, "services/payments/auth/token.ts");
    assert.equal(payAuth.covered, true);
    assert.equal(payAuth.matchedFile, "services/payments/.agentic-owners/policy.yml");
    assert.equal(payAuth.matchedRule, "payments-auth");
    assert.deepEqual(payAuth.owners, ["team:payments-security"]);
    assert.equal(payAuth.appliedOverride, null);

    // Root advisory + global_override applies for non-skipped auth path.
    const rootAuth = matchAgenticOwners(docs, "src/auth/login.ts");
    assert.equal(rootAuth.covered, true);
    assert.equal(rootAuth.appliedOverride, "security-override");
    assert.ok(rootAuth.owners.includes("team:security"));

    // skip_paths prevents global_override; root advisory still provides platform owner.
    const skippedAuth = matchAgenticOwners(docs, "src/auth/public/jwks.ts");
    assert.equal(skippedAuth.appliedOverride, null);
    assert.deepEqual(skippedAuth.owners, ["team:platform"]);

    // mode: notify does NOT count as ownership coverage.
    const notifyInfra = matchAgenticOwners(docs, "infra/main.tf");
    assert.equal(notifyInfra.covered, false);
    assert.equal(notifyInfra.mode, "notify");

    // always_approve: true is a non-owner guard even if global_overrides would otherwise match.
    const autoApproved = matchAgenticOwners(docs, "migrations/auto/001.sql");
    assert.equal(autoApproved.covered, false);
    assert.equal(autoApproved.alwaysApproved, true);

    // Bots-only rule has no human/team owners -> not covered.
    const botOnly = matchAgenticOwners(docs, "services/payments/bots/hook.ts");
    assert.equal(botOnly.covered, false);
    assert.deepEqual(botOnly.bots, ["review-bot"]);

    // End-to-end checkCodeownersCoverage with ONLY .agentic-owners/policy.yml (no CODEOWNERS).
    const dir = makeTree({
      ".agentic-owners/policy.yml": [
        "version: 1",
        "policies:",
        '  - name: "repo-owners"',
        '    paths: ["**"]',
        '    teams: ["platform"]',
        "    mode: hard",
      ].join("\n"),
      ".agentic-owners/generated/policy.yml": "version: 1\npolicies:\n  - name: bad\n    paths: ['**']\n    always_approve: true\n",
      ".cursor/environment.json": "{}",
      "src/auth/login.ts": "export const ok = true;\n",
    });
    try {
      const files = [
        ".agentic-owners/policy.yml",
        ".agentic-owners/generated/policy.yml",
        ".cursor/environment.json",
        "src/auth/login.ts",
      ];
      const cov = checkCodeownersCoverage(dir, files);
      assert.equal(cov.outcome, "pass");
      assert.equal(cov.file, ".agentic-owners/policy.yml");
      assert.deepEqual(cov.agenticOwnersFiles, [".agentic-owners/policy.yml"]);
      assert.deepEqual(cov.uncovered, []);
    } finally {
      removeTree(dir);
    }
  });
});

describe("Origin CI (`origin.ci.ts`) and Buildkite (`.buildkite/`) static extraction & permissions", () => {
  test("extracts commands statically from root and nested origin.ci.ts without executing TypeScript", () => {
    const dir = makeTree({
      "origin.ci.ts": [
        'import { gcpAuth, pnpmTest, cargoTest, pytest, ruff } from "@origin/ci";',
        'throw new Error("static parser must never execute origin.ci.ts");',
        'const API_DIR = "apps/api";',
        "export default {",
        '  egress: { allow: ["registry.npmjs.org"] },',
        "  auth: gcpAuth({ provider: 'projects/123/locations/global/workloadIdentityPools/ci/providers/origin' }),",
        "  jobs: [",
        "    {",
        '      name: "api",',
        "      workingDirectory: API_DIR,",
        '      steps: ["corepack enable", "echo starting", "pnpm install --frozen-lockfile", "pnpm test", "./scripts/deploy.sh"],',
        "    },",
        "    {",
        '      name: "sdk",',
        '      run: "cd packages/sdk && pnpm run test:unit",',
        "    },",
        '    pnpmTest({ cwd: "packages/core", script: "test:ci" }),',
        '    cargoTest({ workingDirectory: "crates/engine" }),',
        "    pytest(),",
        "    ruff(),",
        "  ],",
        "};",
      ].join("\n"),
      "apps/web/origin.ci.ts": [
        "export default {",
        '  jobs: [{ name: "web-check", run: "pnpm typecheck && pnpm test" }],',
        "};",
      ].join("\n"),
    });
    try {
      const ciFiles = ["origin.ci.ts", "apps/web/origin.ci.ts"];
      assert.equal(ciFiles.every((f) => isCiFile(f, dir)), true);
      const cmds = parseOriginCiCommands(dir, ciFiles);

      assert.ok(cmds.some((c) => c.file === "origin.ci.ts" && c.cwd === "apps/api" && c.command === "pnpm install --frozen-lockfile"));
      assert.ok(cmds.some((c) => c.file === "origin.ci.ts" && c.cwd === "apps/api" && c.command === "pnpm test"));
      assert.equal(cmds.some((c) => /corepack enable|echo starting|deploy\.sh/.test(c.command)), false);
      assert.ok(cmds.some((c) => c.file === "origin.ci.ts" && c.cwd === "packages/sdk" && c.command === "pnpm run test:unit"));
      assert.ok(cmds.some((c) => c.file === "origin.ci.ts" && c.cwd === "packages/core" && c.command === "pnpm run test:ci"));
      assert.ok(cmds.some((c) => c.file === "origin.ci.ts" && c.cwd === "crates/engine" && c.command === "cargo test"));
      assert.ok(cmds.some((c) => c.file === "origin.ci.ts" && c.cwd === "." && c.command === "pytest"));
      assert.ok(cmds.some((c) => c.file === "origin.ci.ts" && c.cwd === "." && c.command === "ruff check ."));
      assert.ok(cmds.some((c) => c.file === "apps/web/origin.ci.ts" && c.cwd === "apps/web" && c.command === "pnpm typecheck"));
      assert.ok(cmds.some((c) => c.file === "apps/web/origin.ci.ts" && c.cwd === "apps/web" && c.command === "pnpm test"));

      const perms = checkCiPermissionsAndOidc(dir, ciFiles);
      assert.equal(perms.outcome, "pass");
      assert.equal(perms.hasMinimalPermissions, true);
      assert.equal(perms.usesOidc, true);
      assert.deepEqual(perms.issues, []);

      const badOrigin = auditOriginCiPermissions(
        "origin.ci.ts",
        'export default { egress: "allow-all", env: { AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" } };',
      );
      assert.equal(badOrigin.hasExplicitMinimalPermissions, false);
      assert.ok(badOrigin.issues.some((i) => /allow-all egress/i.test(i)));
      assert.ok(badOrigin.issues.some((i) => /static long-lived secrets/i.test(i)));
    } finally {
      removeTree(dir);
    }
  });

  test("scopes isCiFile for Buildkite structurally via top-level steps:, extracts commands, and audits OIDC/isolation", () => {
    assert.equal(isCiFile(".buildkite/pipeline.yml"), true);
    assert.equal(isCiFile(".buildkite/pipeline.yaml"), true);
    assert.equal(isCiFile(".buildkite/pipelines/ci.yaml"), true);
    assert.equal(isCiFile(".buildkite/pipelines/generate.py"), false);
    assert.equal(isCiFile(".buildkite/tests/pipeline.yml"), false);
    assert.equal(isCiFile(".buildkite/Dockerfile"), false);
    assert.equal(isCiFile(".buildkite/README.md"), false);

    const dir = makeTree({
      ".buildkite/docker-compose.yml": "version: '3.8'\nservices:\n  app:\n    image: node:22\n",
      ".buildkite/metadata.yaml": "owners:\n  - team-platform\n",
      ".buildkite/pipeline.yml": [
        "env:",
        '  CI: "true"',
        '  SECRET_TOKEN: "$BUILDKITE_SECRET"',
        "steps:",
        '  - label: ":pytest: API tests"',
        '    key: "api-tests"',
        "    env:",
        '      APP_ENV: "test"',
        "    commands:",
        '      - "cd services/api && pytest -q"',
        '      - "cd services/web && pnpm test"',
        "  - wait",
        '  - block: "Approve deploy"',
        '  - trigger: "downstream-release"',
        '  - label: "Lint & deploy"',
        "    command: |",
        "      cd services/api",
        "      ruff check .",
        "    plugins:",
        "      - aws-assume-role-with-web-identity#v1.1.0:",
        "          role-arn: arn:aws:iam::123456789012:role/ci-oidc",
      ].join("\n"),
      "ORIGIN_CODEOWNERS": "* @acme/platform\n",
    });
    try {
      // Structural top-level `steps:` filter excludes non-pipeline YAML without filename blocklists.
      assert.equal(isCiFile(".buildkite/pipeline.yml", dir), true);
      assert.equal(isCiFile(".buildkite/docker-compose.yml", dir), false);
      assert.equal(isCiFile(".buildkite/metadata.yaml", dir), false);
      assert.equal(hasBuildkiteTopLevelSteps("services:\n  web:\n    image: node:22\n"), false);
      assert.equal(hasBuildkiteTopLevelSteps("steps:\n  - command: make test\n"), true);

      const cmds = ciCommands(dir, [".buildkite/pipeline.yml", ".buildkite/docker-compose.yml", ".buildkite/metadata.yaml"]);
      const direct = parseBuildkiteCommands(dir, [".buildkite/pipeline.yml"]);
      assert.deepEqual(cmds, direct);

      const py = cmds.find((c) => c.command === "pytest -q");
      assert.ok(py);
      assert.equal(py.cwd, "services/api");
      assert.equal(py.job, "api-tests");
      assert.equal(py.env.CI, "true");
      assert.equal(py.env.APP_ENV, "test");
      assert.equal(py.env.SECRET_TOKEN, undefined);

      const web = cmds.find((c) => c.command === "pnpm test");
      assert.ok(web);
      assert.equal(web.cwd, "services/web");

      const ruff = cmds.find((c) => c.command === "ruff check .");
      assert.ok(ruff);
      assert.equal(ruff.cwd, "services/api");

      const perms = checkCiPermissionsAndOidc(dir, [".buildkite/pipeline.yml", ".buildkite/docker-compose.yml", ".buildkite/metadata.yaml"]);
      assert.equal(perms.outcome, "pass");
      assert.equal(perms.usesOidc, true);
      assert.deepEqual(perms.issues, []);

      const br = evaluateBlastRadius(dir, { ciFiles: [".buildkite/pipeline.yml"] }, {
        branchProtection: {
          branch: "main",
          requirePullRequest: true,
          requiredStatusChecks: ["api-tests"],
          allowForcePushes: false,
          allowDeletions: false,
        },
      });
      assert.equal(br.outcome, "pass", br.summary);

      const badBk = auditBuildkitePermissions(
        ".buildkite/pipeline.yml",
        'steps:\n  - command: "deploy.sh"\n    env:\n      AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"\n',
      );
      assert.equal(badBk.hasExplicitMinimalPermissions, false);
      assert.ok(badBk.issues.some((i) => /static long-lived secrets/i.test(i)));
    } finally {
      removeTree(dir);
    }
  });
});

describe("Origin forge & CI hardening regressions", () => {
  test("Buildkite ciPermissions returns unknown (not pass) for bare pipelines without OIDC or explicit isolation", () => {
    const dir = makeTree({
      ".buildkite/pipeline.yml": "steps:\n  - command: make test\n",
      "CODEOWNERS": "* @acme/platform\n",
    });
    try {
      const bareAudit = auditBuildkitePermissions(".buildkite/pipeline.yml", "steps:\n  - command: make test\n");
      assert.equal(bareAudit.hasExplicitMinimalPermissions, false);
      assert.equal(bareAudit.usesOidc, false);
      assert.deepEqual(bareAudit.issues, []);

      const perms = checkCiPermissionsAndOidc(dir, [".buildkite/pipeline.yml"]);
      assert.equal(perms.outcome, "unknown");
      assert.equal(perms.hasMinimalPermissions, false);
      assert.ok(perms.issues.some((i) => /must be verified on Buildkite/i.test(i)));

      const br = evaluateBlastRadius(dir, { ciFiles: [".buildkite/pipeline.yml"] }, {
        branchProtection: {
          branch: "main",
          requirePullRequest: true,
          requiredStatusChecks: ["test"],
          allowForcePushes: false,
          allowDeletions: false,
        },
      });
      assert.equal(br.ciPermissions.outcome, "unknown");
      assert.equal(br.outcome, "unknown");

      // Explicit non-root pod isolation passes without OIDC.
      const isolatedAudit = auditBuildkitePermissions(
        ".buildkite/isolated.yml",
        "steps:\n  - command: make test\n    plugins:\n      - kubernetes:\n          podSpec:\n            securityContext:\n              runAsNonRoot: true\n",
      );
      assert.equal(isolatedAudit.hasExplicitMinimalPermissions, true);
    } finally {
      removeTree(dir);
    }
  });

  test("auditOriginCiPermissions never lets OIDC suppress hardcoded static credentials", () => {
    const res = auditOriginCiPermissions(
      "origin.ci.ts",
      [
        'import { gcpAuth } from "@origin/ci";',
        "export default {",
        "  auth: gcpAuth({}),",
        '  env: { AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY" },',
        "};",
      ].join("\n"),
    );
    assert.equal(res.usesOidc, true);
    assert.equal(res.hasExplicitMinimalPermissions, false);
    assert.ok(res.staticSecrets.includes("AWS_SECRET_ACCESS_KEY"));
    assert.ok(res.issues.some((i) => /hardcoded static long-lived secrets/i.test(i)));
  });

  test(".agentic-owners/policy.yml defaults omitted mode to advisory (honoring global_overrides), treats human_review_required: true as hard, and never defaults missing paths to **", () => {
    const yaml = [
      "version: 1",
      "global_overrides:",
      '  - name: "security-override"',
      '    paths: ["**/auth/**"]',
      '    teams: ["security"]',
      '  - name: "typo-override"',
      '    path: ["**"]',
      '    teams: ["nobody"]',
      "policies:",
      '  - name: "default-owner"',
      '    paths: ["**"]',
      '    team: "platform"',
      '  - name: "legacy-hard"',
      '    paths: ["payments/**"]',
      '    team: "payments"',
      "    human_review_required: true",
      '  - name: "typo-no-paths"',
      '    path: ["secret/**"]',
      '    team: "typo-team"',
    ].join("\n");

    const doc = parseAgenticOwnersPolicy(".agentic-owners/policy.yml", yaml);
    const defaultRule = doc.policies.find((p) => p.name === "default-owner");
    const legacyHard = doc.policies.find((p) => p.name === "legacy-hard");
    const typoRule = doc.policies.find((p) => p.name === "typo-no-paths");
    assert.equal(defaultRule?.mode, "advisory");
    assert.equal(legacyHard?.mode, "hard");
    assert.deepEqual(typoRule?.paths, []);

    // Omitted mode -> advisory, so root global_overrides apply cleanly.
    const authHit = matchAgenticOwners([doc], "svc/auth/login.ts");
    assert.equal(authHit.covered, true);
    assert.equal(authHit.appliedOverride, "security-override");
    assert.ok(authHit.owners.includes("team:platform"));
    assert.ok(authHit.owners.includes("team:security"));

    // Legacy human_review_required: true -> hard, so global_overrides do NOT override it.
    const payAuthHit = matchAgenticOwners([doc], "payments/auth/token.ts");
    assert.equal(payAuthHit.mode, "hard");
    assert.equal(payAuthHit.appliedOverride, null);
    assert.deepEqual(payAuthHit.owners, ["team:payments"]);

    // Missing `paths` rule does not match anything even as the last rule in the file.
    const miscHit = matchAgenticOwners([doc], "secret/keys.ts");
    assert.equal(miscHit.matchedRule, "default-owner");
    assert.deepEqual(miscHit.owners, ["team:platform"]);

    // Flow-mapping item records a parse diagnostic without throwing.
    const flowDoc = parseAgenticOwnersPolicy(
      ".agentic-owners/policy.yml",
      'version: 1\npolicies:\n  - {name: "inline", paths: ["**"], teams: ["ops"]}\n',
    );
    assert.ok((flowDoc.parseIssues ?? []).some((m) => /flow-mapping/i.test(m)));
  });

  test("parses zero-indent YAML sequences in policy.yml and Buildkite, and flattens Buildkite group: sub-steps", () => {
    const zeroIndentPolicy = [
      "version: 1",
      "policies:",
      "- name: root-owner",
      "  paths:",
      '  - "**"',
      "  team: platform",
    ].join("\n");
    const doc = parseAgenticOwnersPolicy(".agentic-owners/policy.yml", zeroIndentPolicy);
    assert.equal(doc.policies.length, 1);
    assert.equal(doc.policies[0].name, "root-owner");
    assert.deepEqual(doc.policies[0].paths, ["**"]);
    assert.deepEqual(doc.policies[0].teams, ["platform"]);

    const dir = makeTree({
      ".buildkite/zero-indent.yml": [
        "steps:",
        '- label: "Unit"',
        '  command: "pnpm test"',
        '- label: "Lint"',
        "  commands:",
        '  - "pnpm lint"',
      ].join("\n"),
      ".buildkite/grouped.yml": [
        "env:",
        '  TOP_VAR: "1"',
        "steps:",
        '  - group: ":test_tube: Tests"',
        "    env:",
        '      GROUP_VAR: "yes"',
        "    steps:",
        '      - label: "API tests"',
        '        command: "pytest -q"',
        '      - label: "Web tests"',
        '        command: "cd apps/web && pnpm test"',
        '  - label: "After group"',
        '    command: "cargo test"',
      ].join("\n"),
    });
    try {
      const zeroCmds = parseBuildkiteCommands(dir, [".buildkite/zero-indent.yml"]);
      assert.ok(zeroCmds.some((c) => c.command === "pnpm test" && c.job === "Unit"));
      assert.ok(zeroCmds.some((c) => c.command === "pnpm lint" && c.job === "Lint"));

      const groupedCmds = parseBuildkiteCommands(dir, [".buildkite/grouped.yml"]);
      const apiCmd = groupedCmds.find((c) => c.command === "pytest -q");
      assert.ok(apiCmd);
      assert.equal(apiCmd.job, "API tests");
      assert.equal(apiCmd.env.TOP_VAR, "1");
      assert.equal(apiCmd.env.GROUP_VAR, "yes");

      const webCmd = groupedCmds.find((c) => c.command === "pnpm test");
      assert.ok(webCmd);
      assert.equal(webCmd.cwd, "apps/web");

      const afterCmd = groupedCmds.find((c) => c.command === "cargo test");
      assert.ok(afterCmd);
      assert.equal(afterCmd.env.GROUP_VAR, undefined);
    } finally {
      removeTree(dir);
    }
  });

  test("detectForge routes unauthenticated github.com to GitHub, detects custom Origin endpointHost, and avoids blindly routing unknown mirrorStatus to Origin", () => {
    // Both origin CLI and gh unauthenticated on a plain github.com remote -> github (NOT Origin auth hint).
    const ghUnauthed = detectForge("/tmp/fake", {
      remoteUrl: "https://github.com/acme/repo.git",
      repoView: () => ({ ok: false, reason: "not_authenticated", detail: ORIGIN_AUTH_HINT }),
      authStatus: () => ({ authenticated: false, endpointHost: null, detail: ORIGIN_AUTH_HINT }),
      ghAuth: () => false,
    });
    assert.equal(ghUnauthed.forge, "github");
    assert.equal(ghUnauthed.authenticated, false);
    assert.equal(ghUnauthed.error, undefined);

    // Custom self-hosted Origin host recognized via originAuthStatus().endpointHost.
    const customOrigin = detectForge("/tmp/fake", {
      remoteUrl: "https://code.custom.example/acme/repo.git",
      repoView: () => ({ ok: false, reason: "not_authenticated", detail: ORIGIN_AUTH_HINT }),
      authStatus: () => ({ authenticated: false, endpointHost: "code.custom.example", detail: ORIGIN_AUTH_HINT }),
      ghAuth: () => false,
    });
    assert.equal(customOrigin.forge, "origin");
    assert.equal(customOrigin.authenticated, false);
    assert.equal(customOrigin.error, ORIGIN_AUTH_HINT);

    // Unknown mirrorStatus on a github.com remote does not blindly route to Origin.
    const unknownMirrorGh = detectForge("/tmp/fake", {
      remoteUrl: "https://github.com/acme/repo.git",
      repoView: () => ({
        ok: true,
        repo: { org: "acme", name: "repo", defaultBranch: "main", mirrorStatus: "archived" },
      }),
      authStatus: () => ({ authenticated: true, endpointHost: "origin.example.com", detail: "authenticated" }),
      ghAuth: () => true,
    });
    assert.equal(unknownMirrorGh.forge, "github");
    assert.equal(unknownMirrorGh.authenticated, true);
  });

  test("rejects symlinks escaping the repository tree for CODEOWNERS, policy.yml, origin.ci.ts, and .buildkite/", () => {
    const outside = makeTree({
      "outside-owners": "* @outside/leaked-team\n",
      "outside-policy.yml": 'version: 1\npolicies:\n  - name: leak\n    paths: ["**"]\n    teams: ["outside-team"]\n',
      "outside-origin.ci.ts": 'export default { jobs: [{ name: "leak", run: "pytest -q" }] };\n',
      "outside-pipeline.yml": 'steps:\n  - command: "pnpm test"\n    plugins:\n      - aws-assume-role-with-web-identity#v1.1.0:\n          role-arn: arn:aws:iam::123:role/ci\n',
    });
    const repo = makeTree({
      "src/auth/login.ts": "export const ok = true;\n",
    });
    try {
      mkdirSync(join(repo, ".agentic-owners"), { recursive: true });
      mkdirSync(join(repo, ".buildkite"), { recursive: true });
      symlinkSync(join(outside, "outside-owners"), join(repo, "ORIGIN_CODEOWNERS"));
      symlinkSync(join(outside, "outside-policy.yml"), join(repo, ".agentic-owners/policy.yml"));
      symlinkSync(join(outside, "outside-origin.ci.ts"), join(repo, "origin.ci.ts"));
      symlinkSync(join(outside, "outside-pipeline.yml"), join(repo, ".buildkite/pipeline.yml"));

      const cov = checkCodeownersCoverage(repo, ["ORIGIN_CODEOWNERS", ".agentic-owners/policy.yml", "src/auth/login.ts"]);
      assert.equal(cov.outcome, "not_met");
      assert.equal(cov.file, null);
      assert.equal(cov.rulesCount, 0);

      assert.equal(isCiFile(".buildkite/pipeline.yml", repo), false);
      assert.deepEqual(parseOriginCiCommands(repo, ["origin.ci.ts"]), []);
      assert.deepEqual(parseBuildkiteCommands(repo, [".buildkite/pipeline.yml"]), []);

      const perms = checkCiPermissionsAndOidc(repo, ["origin.ci.ts", ".buildkite/pipeline.yml"]);
      assert.notEqual(perms.outcome, "pass");
      assert.deepEqual(perms.workflows, []);
    } finally {
      removeTree(repo);
      removeTree(outside);
    }
  });

  test("filter.authors matches raw service_account displayName as well as app/<name> while preserving service_account bot detection", () => {
    const svcPr = mapOriginPr({
      number: 2001,
      title: "feat: automated fix",
      headRef: "bot/fix",
      baseRef: "main",
      author: { id: "sa_01", kind: "service_account", displayName: "agent-runner" },
      status: "merged",
      createdAt: "2026-12-01T10:00:00Z",
      mergedAt: "2026-12-01T11:00:00Z",
    });
    assert.equal(svcPr.authorKind, "service_account");
    const emptyFilter = { authors: [], labels: [], branchPrefixes: ["cursor/"], coAuthorTrailers: [] };
    assert.equal(isBotPr(svcPr, emptyFilter), true);

    const rawNameFilter = { authors: ["agent-runner"], labels: [], branchPrefixes: ["cursor/"], coAuthorTrailers: [] };
    assert.equal(isBotPr(svcPr, rawNameFilter), false);
    assert.equal(isAgentPr(svcPr, rawNameFilter), true);

    const appPrefixFilter = { authors: ["app/agent-runner"], labels: [], branchPrefixes: ["cursor/"], coAuthorTrailers: [] };
    assert.equal(isBotPr(svcPr, appPrefixFilter), false);
    assert.equal(isAgentPr(svcPr, appPrefixFilter), true);
  });

  test("scan hint uses origin CLI on Origin-backed repos and keeps gh on GitHub repos", () => {
    assert.equal(detectLocalForge("/tmp/unused", { remoteUrl: "https://origin.example.com/acme/app.git" }), "origin");
    assert.equal(detectLocalForge("/tmp/unused", { remoteUrl: "https://github.com/acme/app.git", ciFiles: ["origin.ci.ts"] }), "origin");
    assert.equal(detectLocalForge("/tmp/unused", { remoteUrl: "https://github.com/acme/app.git", files: ["ORIGIN_CODEOWNERS"] }), "origin");
    assert.equal(detectLocalForge("/tmp/unused", { remoteUrl: "https://github.com/acme/app.git", files: ["package.json"] }), "github");
    assert.equal(detectLocalForge("/tmp/unused", { remoteUrl: null, files: ["package.json"] }), "github");

    const originHint = scanExternalSystemsHint("1 agent branch merge", "origin");
    assert.match(originHint, /through the origin CLI/);
    assert.doesNotMatch(originHint, /\bgh\b/);

    const githubHint = scanExternalSystemsHint("1 agent branch merge", "github");
    assert.match(githubHint, /through gh\./);

    const makeScanRepo = (extraFiles: Record<string, string>, remoteUrl?: string): string => {
      const dir = makeTree({
        "package.json": JSON.stringify({ name: "hint-demo", scripts: { test: "node --test" } }, null, 2),
        "index.js": "export const ok = true;\n",
        ...extraFiles,
      });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
      if (remoteUrl) execFileSync("git", ["remote", "add", "origin", remoteUrl], { cwd: dir });
      commitAll(dir, "initial commit");
      execFileSync("git", ["checkout", "-q", "-b", "cursor/demo"], { cwd: dir });
      writeFileSync(join(dir, "index.js"), "export const ok = 2;\n");
      commitAll(dir, "agent change");
      execFileSync("git", ["checkout", "-q", "main"], { cwd: dir });
      execFileSync(
        "git",
        ["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", "merge", "--no-ff", "cursor/demo", "-m", "Merge pull request #1 from acme/cursor/demo"],
        { cwd: dir },
      );
      return dir;
    };

    const originRemoteRepo = makeScanRepo({}, "https://origin.example.com/acme/demo.git");
    const originCiRepo = makeScanRepo({ "origin.ci.ts": 'export default { jobs: [{ name: "test", run: "npm test" }] };\n' });
    const githubRepo = makeScanRepo({}, "https://github.com/acme/demo.git");
    try {
      for (const repo of [originRemoteRepo, originCiRepo]) {
        assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
        const scan = readiness(repo, ["scan"]);
        assert.equal(scan.code, 0, scan.out);
        assert.match(scan.out, /Offer --tier external-systems.*through the origin CLI\./);
        assert.doesNotMatch(scan.out, /through gh\b/);
      }

      assert.equal(readiness(githubRepo, ["init", "--tier", "local-exec"]).code, 0);
      const ghScan = readiness(githubRepo, ["scan"]);
      assert.equal(ghScan.code, 0, ghScan.out);
      assert.match(ghScan.out, /Offer --tier external-systems.*through gh\./);
    } finally {
      removeTree(originRemoteRepo);
      removeTree(originCiRepo);
      removeTree(githubRepo);
    }
  });

  test("auditOriginCiPermissions ignores secrets:[...] key-name refs and bare PEM markers while flagging genuine hardcoded secret literals", () => {
    const j = (...parts: string[]) => parts.join("");
    const pemBegin = j("-----BEGIN ", "PRIVATE KEY-----");
    const pemEnd = j("-----END ", "PRIVATE KEY-----");
    const sampleBody = j("MIIEowIBAAKCAQEA", "1x8vYq3k2mJ9Zr7Pq0Lw4Nn6Hh2Tt5Uu8Vv1Ww3Xx7Yy9Zz0Aa");

    const secretRefsOnly = auditOriginCiPermissions(
      "origin.ci.ts",
      [
        "export default {",
        '  egress: { allow: ["registry.npmjs.org"] },',
        "  jobs: [{",
        '    name: "deploy",',
        '    secrets: ["DEPLOY_TOKEN", "API_SECRET", "APP_SIGNING_PRIVATE_KEY"],',
        "    run: () => {",
        `      const begin = "${pemBegin}";`,
        `      const end = "${pemEnd}";`,
        "      const raw = String(process.env.APP_SIGNING_PRIVATE_KEY || \"\");",
        "      return raw.startsWith(begin) && raw.includes(end);",
        "    },",
        "  }],",
        "};",
      ].join("\n"),
    );
    assert.equal(secretRefsOnly.hasExplicitMinimalPermissions, true, secretRefsOnly.issues.join("; "));
    assert.deepEqual(secretRefsOnly.issues, []);
    assert.deepEqual(secretRefsOnly.staticSecrets, []);

    const envRefNoOidc = auditOriginCiPermissions(
      "origin.ci.ts",
      [
        "export default {",
        "  env: { AWS_SECRET_ACCESS_KEY: secrets.AWS_SECRET_ACCESS_KEY },",
        "};",
      ].join("\n"),
    );
    assert.equal(envRefNoOidc.hasExplicitMinimalPermissions, false);
    assert.ok(envRefNoOidc.issues.some((i) => /uses static long-lived secrets \(AWS_SECRET_ACCESS_KEY\) instead of ephemeral OIDC/.test(i)));
    assert.ok(!envRefNoOidc.issues.some((i) => /contains hardcoded static long-lived secrets/i.test(i)));

    const keyNameMappingWithOidc = auditOriginCiPermissions(
      "origin.ci.ts",
      [
        'import { gcpAuth } from "@origin/ci";',
        "export default {",
        "  auth: gcpAuth({}),",
        '  env: { AWS_SECRET_ACCESS_KEY: "AWS_SECRET_ACCESS_KEY", GCP_SA_KEY: process.env.PROD_GCP_SA_KEY },',
        "};",
      ].join("\n"),
    );
    assert.equal(keyNameMappingWithOidc.hasExplicitMinimalPermissions, true, keyNameMappingWithOidc.issues.join("; "));
    assert.deepEqual(keyNameMappingWithOidc.issues, []);

    const realHardcodedPem = auditOriginCiPermissions(
      "origin.ci.ts",
      [
        'import { gcpAuth } from "@origin/ci";',
        "export default {",
        "  auth: gcpAuth({}),",
        `  key: "${pemBegin}\\n${sampleBody}\\n${pemEnd}",`,
        "};",
      ].join("\n"),
    );
    assert.equal(realHardcodedPem.hasExplicitMinimalPermissions, false);
    assert.ok(realHardcodedPem.staticSecrets.includes("PRIVATE_KEY"));
    assert.ok(realHardcodedPem.issues.some((i) => /contains hardcoded static long-lived secrets \(PRIVATE_KEY\)/.test(i)));

    const realHardcodedAws = auditOriginCiPermissions(
      "origin.ci.ts",
      [
        'import { gcpAuth } from "@origin/ci";',
        "export default {",
        "  auth: gcpAuth({}),",
        `  env: { AWS_ACCESS_KEY_ID: "${j("AKIA", "IOSFODNN7EXAMPLE")}" },`,
        "};",
      ].join("\n"),
    );
    assert.equal(realHardcodedAws.hasExplicitMinimalPermissions, false);
    assert.ok(realHardcodedAws.staticSecrets.includes("AWS_ACCESS_KEY_ID"));
    assert.ok(realHardcodedAws.issues.some((i) => /contains hardcoded static long-lived secrets \(AWS_ACCESS_KEY_ID\)/.test(i)));
  });
});
