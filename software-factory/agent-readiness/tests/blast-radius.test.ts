import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  auditGithubWorkflowPermissions,
  checkBranchProtection,
  checkCiPermissionsAndOidc,
  checkCodeownersCoverage,
  evaluateBlastRadius,
  matchCodeowners,
  parseCodeowners,
} from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { hasConcreteDriveSection, scoreDriveApp } from "../skill/agent-readiness/scripts/lib/signals.ts";
import { renderVerifySkill } from "../skill/agent-readiness/scripts/lib/skill.ts";
import { blastRadiusScan, driveAppScore } from "../skill/agent-readiness/scripts/lib/static.ts";
import { removeTree } from "../skill/agent-readiness/scripts/lib/teardown.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric(latestRubricVersion());

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "readiness-br-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

describe("safety.blast_radius: branch protection, CODEOWNERS, and CI permissions/OIDC", () => {
  test("parses CODEOWNERS with last-match-wins semantics and validates sensitive path coverage", () => {
    const rules = parseCodeowners(
      [
        "# Global owners",
        "* @org/eng",
        "/.cursor/ @org/platform @org/security",
        "/.agent-readiness/ @org/platform",
        "/src/auth/ @org/security",
        "/migrations/ @org/dba",
        "/.github/workflows/ @org/infra",
        "/docs/unowned/",
      ].join("\n"),
    );
    assert.deepEqual(matchCodeowners(rules, ".cursor/environment.json").owners, ["@org/platform", "@org/security"]);
    assert.deepEqual(matchCodeowners(rules, ".agent-readiness/policy.json").owners, ["@org/platform"]);
    assert.deepEqual(matchCodeowners(rules, "src/auth/jwt.ts").owners, ["@org/security"]);
    assert.deepEqual(matchCodeowners(rules, "docs/unowned/note.md").owners, []);

    const dir = makeTree({
      ".github/CODEOWNERS": [
        "/.cursor/ @org/platform",
        "/.agent-readiness/ @org/platform",
        "/src/auth/ @org/security",
        "/migrations/ @org/dba",
        "/.github/workflows/ @org/infra",
      ].join("\n"),
      ".cursor/environment.json": "{}",
      ".agent-readiness/policy.json": "{}",
      "src/auth/login.ts": "export const login = () => true;\n",
      "migrations/001.sql": "CREATE TABLE t (id INT);\n",
      ".github/workflows/ci.yml": "name: ci\n",
    });
    const files = [".github/CODEOWNERS", ".cursor/environment.json", ".agent-readiness/policy.json", "src/auth/login.ts", "migrations/001.sql", ".github/workflows/ci.yml"];
    try {
      const pass = checkCodeownersCoverage(dir, files);
      assert.equal(pass.outcome, "pass");
      assert.deepEqual(pass.uncovered, []);
      assert.equal(pass.checked.length, 5);

      writeFileSync(join(dir, ".github/CODEOWNERS"), "/src/auth/ @org/security\n");
      const gap = checkCodeownersCoverage(dir, files);
      assert.equal(gap.outcome, "not_met");
      assert.ok(gap.uncovered.some((u) => u.category === "cursor_config"));
      assert.ok(gap.uncovered.some((u) => u.category === "readiness_policy"));
      assert.ok(gap.uncovered.some((u) => u.category === "migrations"));
      assert.ok(gap.uncovered.some((u) => u.category === "infra"));
    } finally {
      removeTree(dir);
    }
  });

  test("checks committed GitHub rulesets, Probot settings, and live branch protection snapshots", () => {
    const dir = makeTree({
      ".github/rulesets/main.json": JSON.stringify({
        name: "main-protection",
        enforcement: "active",
        rules: [
          { type: "pull_request" },
          { type: "non_fast_forward" },
          { type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci/test" }] } },
        ],
      }),
    });
    try {
      const committed = checkBranchProtection(dir, [".github/rulesets/main.json"]);
      assert.equal(committed.outcome, "pass");
      assert.equal(committed.source, "committed_ruleset");
      assert.deepEqual(committed.requiredChecks, ["ci/test"]);

      const weakLive = checkBranchProtection(dir, [], {
        branch: "main",
        requirePullRequest: true,
        requiredStatusChecks: [],
        allowForcePushes: true,
      });
      assert.equal(weakLive.outcome, "not_met");
      assert.ok(weakLive.issues.some((i) => /force pushes/.test(i)));
      assert.ok(weakLive.issues.some((i) => /no required status checks/.test(i)));

      const empty = checkBranchProtection(dir, []);
      assert.equal(empty.outcome, "unknown");
    } finally {
      removeTree(dir);
    }
  });

  test("audits GitHub Actions workflows for minimal permissions and ephemeral OIDC vs static cloud secrets", () => {
    const goodCi = [
      "name: CI",
      "on: [pull_request]",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: npm test",
      "  deploy:",
      "    runs-on: ubuntu-latest",
      "    environment: production",
      "    permissions:",
      "      contents: read",
      "      id-token: write",
      "    steps:",
      "      - uses: aws-actions/configure-aws-credentials@v4",
      "        with:",
      "          role-to-assume: arn:aws:iam::123456789012:role/deploy",
    ].join("\n");
    const goodAudit = auditGithubWorkflowPermissions(".github/workflows/ci.yml", goodCi);
    assert.deepEqual(goodAudit.issues, []);
    assert.equal(goodAudit.hasExplicitMinimalPermissions, true);
    assert.equal(goodAudit.usesOidc, true);

    const badCi = [
      "name: Risky",
      "on: [push]",
      "permissions: write-all",
      "jobs:",
      "  test:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: npm test",
      "  deploy:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: echo deploy",
      "        env:",
      "          KEY: ${{ secrets.AWS_SECRET_ACCESS_KEY }}",
    ].join("\n");
    const badAudit = auditGithubWorkflowPermissions(".github/workflows/risky.yml", badCi);
    assert.equal(badAudit.hasExplicitMinimalPermissions, false);
    assert.ok(badAudit.issues.some((i) => /write-all/.test(i)));
    assert.ok(badAudit.issues.some((i) => /static long-lived secrets/.test(i)));

    const missingPerms = [
      "name: NoPerms",
      "on: [pull_request]",
      "jobs:",
      "  lint:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - run: npm run lint",
    ].join("\n");
    const missingAudit = auditGithubWorkflowPermissions(".github/workflows/lint.yml", missingPerms);
    assert.equal(missingAudit.hasExplicitMinimalPermissions, false);
    assert.ok(missingAudit.issues.some((i) => /explicit minimal permissions/.test(i)));
  });

  test("evaluateBlastRadius and static.ts blastRadiusScan combine all three dimensions cleanly", () => {
    const dir = makeTree({
      ".github/rulesets/main.json": JSON.stringify({
        enforcement: "active",
        rules: [
          { type: "pull_request" },
          { type: "non_fast_forward" },
          { type: "required_status_checks", parameters: { required_status_checks: [{ context: "test" }] } },
        ],
      }),
      ".github/CODEOWNERS": "* @org/owners\n/.cursor/ @org/security\n/.agent-readiness/ @org/security\n",
      ".github/workflows/ci.yml": "name: CI\non: [pull_request]\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n",
    });
    try {
      const { report, findings } = blastRadiusScan(dir, { ciFiles: [".github/workflows/ci.yml"] });
      assert.equal(report.checkId, "safety.blast_radius");
      assert.equal(report.outcome, "pass", report.summary);
      assert.deepEqual(findings, []);
      assert.equal(evaluateBlastRadius(dir, { ciFiles: [] }).outcome, "not_met");
      assert.equal(checkCiPermissionsAndOidc(dir, [".github/workflows/ci.yml"]).outcome, "pass");
    } finally {
      removeTree(dir);
    }
  });
});

describe("Drive-the-app scoring and verify-skill.md Drive section", () => {
  test("renderVerifySkill includes a concrete Drive section and hasConcreteDriveSection distinguishes concrete steps from stubs", () => {
    const audit = makeAudit({ components: [{ id: "api", share: 1, faults: "pass" }] });
    audit.contract.push({
      id: "cmd-api-start",
      kind: "start",
      component: "api",
      cwd: ".",
      command: "node server.js",
      source: "readiness",
      reason: "start server",
      timeoutSec: 60,
    });
    audit.evidence.push({
      id: "ev-start",
      at: audit.createdAt,
      checkId: "bootstrap.cold_replay",
      component: "api",
      kind: "start",
      contractId: "cmd-api-start",
      strength: "clean_replay",
      where: "container",
      result: "pass",
      command: "node server.js",
      summary: "start passed",
    });

    const rendered = renderVerifySkill(audit, rubric);
    assert.match(rendered.text, /^## Drive$/m);
    assert.match(rendered.text, /node server\.js/);
    assert.equal(hasConcreteDriveSection(rendered.text), true);

    const stubAudit = makeAudit({ components: [{ id: "lib", share: 1, faults: "pass" }] });
    const stubRendered = renderVerifySkill(stubAudit, rubric);
    assert.match(stubRendered.text, /^## Drive$/m);
    assert.equal(hasConcreteDriveSection(stubRendered.text), false);
  });

  test("scoreDriveApp and static.ts driveAppScore exempt pure libraries and score runnable services/apps", () => {
    const svcDir = makeTree({
      "package.json": JSON.stringify({
        name: "orders-api",
        dependencies: { fastify: "5.0.0" },
        scripts: { start: "node server.js", test: "node --test" },
      }),
      "package-lock.json": "{}",
      "server.js": "export const start = () => {};\n",
      "playwright.config.ts": "export default {};\n",
    });
    const libDir = makeTree({
      "package.json": JSON.stringify({
        name: "math-lib",
        exports: "./dist/index.js",
        types: "./dist/index.d.ts",
        devDependencies: { vite: "5.0.0" },
        scripts: { dev: "vite", test: "node --test" },
      }),
      "package-lock.json": "{}",
      "src/index.js": "export const add = (a, b) => a + b;\n",
    });
    try {
      const svcProfile = buildProfile(svcDir, svcDir, rubric);
      const svcContract = discoverContract(svcProfile, svcDir, rubric, []);
      const svcScore = driveAppScore(svcDir, svcProfile, svcContract);
      assert.equal(svcScore.score, 1);
      assert.deepEqual(svcScore.drivenApps, ["orders-api"]);
      assert.deepEqual(svcScore.undriven, []);

      const libProfile = buildProfile(libDir, libDir, rubric);
      const libContract = discoverContract(libProfile, libDir, rubric, []);
      const libScore = scoreDriveApp(libDir, libProfile, libContract);
      assert.equal(libScore.score, null);
      assert.deepEqual(libScore.exemptLibraries, ["math-lib"]);
      assert.deepEqual(libScore.applicableApps, []);
    } finally {
      removeTree(svcDir);
      removeTree(libDir);
    }
  });
});
