import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { formatCheckReport, runCheck } from "../skill/agent-readiness/scripts/lib/check.ts";
import { POLICY_FILE, POLICY_SCHEMA, loadDeclaredComponents, loadScopedPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import {
  MAX_TOPIC_LENGTH,
  applyMonorepoScope,
  buildScopedProfile,
  inheritRootContract,
  normalizeScopePath,
  normalizeScopePaths,
  rankScopedFindings,
  runScopedCheck,
  sanitizeTopic,
  scopeInstructions,
  scopeSafetyFindings,
} from "../skill/agent-readiness/scripts/lib/scope.ts";
import type { Audit, ContractCommand, InstructionItem, ReportJson, SafetyFinding } from "../skill/agent-readiness/scripts/lib/types.ts";
import { loadDraft } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { SKILL, readiness } from "../support/tools/fixture.ts";
import { PLUGIN_SKILL, pluginSkillParityProblems } from "../support/tools/release-manifest.ts";

const HOST = { SA_READINESS_ALLOW_HOST: "1" };

function makeGitRepo(files: Record<string, string>, prefix = "ar-multi-scope-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Contributor A",
    GIT_AUTHOR_EMAIL: "a@example.com",
    GIT_COMMITTER_NAME: "Contributor A",
    GIT_COMMITTER_EMAIL: "a@example.com",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir, env });
  return dir;
}

function makeMultiServiceMonorepo(extraFiles: Record<string, string> = {}): string {
  return makeGitRepo({
    ".nvmrc": "22\n",
    "package.json": JSON.stringify(
      {
        name: "acme-platform",
        private: true,
        workspaces: ["services/*", "libs/*"],
      },
      null,
      2,
    ),
    "package-lock.json": JSON.stringify(
      {
        name: "acme-platform",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": {
            name: "acme-platform",
            version: "1.0.0",
            workspaces: ["services/*", "libs/*"],
          },
          "node_modules/@acme/billing": { resolved: "services/billing", link: true },
          "node_modules/@acme/billing-v2": { resolved: "services/billing-v2", link: true },
          "node_modules/@acme/db": { resolved: "libs/db", link: true },
          "node_modules/@acme/unrelated": { resolved: "services/unrelated", link: true },
          "services/billing": { name: "@acme/billing", version: "1.0.0" },
          "services/billing-v2": { name: "@acme/billing-v2", version: "1.0.0" },
          "libs/db": { name: "@acme/db", version: "1.0.0" },
          "services/unrelated": { name: "@acme/unrelated", version: "1.0.0" },
        },
      },
      null,
      2,
    ),
    "AGENTS.md": "# Platform Root\n\nRun `npm test` inside a service.\n",
    "services/billing/package.json": JSON.stringify(
      {
        name: "@acme/billing",
        version: "1.0.0",
        type: "module",
        scripts: {
          test: "node --test test/billing.test.js",
          lint: "node -e 'process.exit(0)'",
        },
      },
      null,
      2,
    ),
    "services/billing/src/webhooks/notify.js": "export function formatAlert(id) {\n  return `alert:${id}`;\n}\n",
    "services/billing/test/billing.test.js":
      'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { formatAlert } from "../src/webhooks/notify.js";\ntest("formatAlert", () => { assert.equal(formatAlert(42), "alert:42"); });\n',
    "services/billing/AGENTS.md": "# Billing\n\n```bash\nnpm test\n```\n",
    "services/billing/sub/README.md": "# Nested subfolder under billing\n",
    "services/billing-v2/package.json": JSON.stringify(
      {
        name: "@acme/billing-v2",
        version: "1.0.0",
        type: "module",
        scripts: { test: "node -e 'process.exit(0)'" },
      },
      null,
      2,
    ),
    "services/billing-v2/index.js": "export const version = 2;\n",
    "libs/db/package.json": JSON.stringify(
      {
        name: "@acme/db",
        version: "1.0.0",
        type: "module",
        scripts: {
          test: "node --test test/db.test.js",
        },
      },
      null,
      2,
    ),
    "libs/db/src/client.js": "export function connectUrl(host) {\n  return `postgres://${host}`;\n}\n",
    "libs/db/test/db.test.js":
      'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { connectUrl } from "../src/client.js";\ntest("connectUrl", () => { assert.equal(connectUrl("localhost"), "postgres://localhost"); });\n',
    "libs/db/AGENTS.md": "# DB\n\n```bash\nnpm test\n```\n",
    "services/unrelated/package.json": JSON.stringify(
      {
        name: "@acme/unrelated",
        version: "1.0.0",
        scripts: {
          test: "node -e 'process.exit(99)'",
        },
      },
      null,
      2,
    ),
    "services/unrelated/AGENTS.md": "# Unrelated\n\n```bash\nnonexistent-unrelated-cmd --boom\n```\n",
    "services/unrelated/src/leak.js": 'export const token = "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD";\n',
    ...extraFiles,
  });
}

describe("multi-path --scope normalization, deduplication, and collapse", () => {
  test("supports repeatable arrays, comma-separated strings, deduplication, nested collapse, and outside-repo rejection", () => {
    const repo = makeMultiServiceMonorepo();
    try {
      assert.deepEqual(normalizeScopePaths(repo, ["services/billing", "libs/db"]), ["services/billing", "libs/db"]);
      assert.deepEqual(normalizeScopePaths(repo, "services/billing,libs/db"), ["services/billing", "libs/db"]);
      assert.deepEqual(normalizeScopePaths(repo, ["services/billing,libs/db", "./libs/db/", "services/billing"]), ["services/billing", "libs/db"]);

      // Nested scope collapses regardless of order.
      assert.deepEqual(normalizeScopePaths(repo, ["services/billing", "services/billing/sub"]), ["services/billing"]);
      assert.deepEqual(normalizeScopePaths(repo, ["services/billing/sub", "services/billing"]), ["services/billing"]);

      // Shared prefix without path boundary does NOT collapse.
      assert.deepEqual(normalizeScopePaths(repo, ["services/billing", "services/billing-v2"]), ["services/billing", "services/billing-v2"]);

      // Root "." encloses every other path.
      assert.deepEqual(normalizeScopePaths(repo, ["services/billing", "."]), ["."]);

      // Rejects traversal, outside paths, missing dirs, files, and empty input.
      assert.throws(() => normalizeScopePaths(repo, ["services/billing", "../outside"]), /stay inside the repository/);
      assert.throws(() => normalizeScopePaths(repo, "services/billing,/tmp"), /outside the repository/);
      assert.throws(() => normalizeScopePaths(repo, "services/billing,services/missing"), /does not exist/);
      assert.throws(() => normalizeScopePaths(repo, "services/billing/package.json"), /must be a directory/);
      assert.throws(() => normalizeScopePaths(repo, ""), /needs a relative folder path/);
      assert.throws(() => normalizeScopePaths(repo, "  ,  "), /needs a relative folder path/);

      // Backwards-compatible single-path normalizer.
      assert.equal(normalizeScopePath(repo, "./services/billing/"), "services/billing");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("topic / intent sanitization and safety", () => {
  test("strips newlines, control characters, ANSI sequences, bounds length to 160 chars, and rejects blanks", () => {
    assert.equal(sanitizeTopic("  Notification\n\tupdates  "), "Notification updates");
    assert.equal(sanitizeTopic("Upgrade \u001b[31mSQLAlchemy\u001b[0m\u0000 SDK\r\nv2"), "Upgrade SQLAlchemy SDK v2");

    const long = "x".repeat(MAX_TOPIC_LENGTH + 45);
    const trimmed = sanitizeTopic(long);
    assert.equal(trimmed.length, MAX_TOPIC_LENGTH);
    assert.equal(trimmed, "x".repeat(MAX_TOPIC_LENGTH));

    assert.throws(() => sanitizeTopic(""), /non-empty label/);
    assert.throws(() => sanitizeTopic(" \n\t\u0000 "), /non-empty label/);
  });

  test("never interpolates shell metacharacters in --topic into any shell command", async () => {
    const repo = makeMultiServiceMonorepo();
    const sentinelDir = tmpdir().length <= 20 ? tmpdir() : "/tmp";
    const sentinel = join(sentinelDir, `ar-t-${Math.random().toString(16).slice(2, 8)}`);
    const hostileTopic = `Upgrade $(touch ${sentinel}) \`touch ${sentinel}\`; touch ${sentinel}`;
    assert.ok(hostileTopic.length <= MAX_TOPIC_LENGTH);
    try {
      const checkReport = await runScopedCheck({
        repo,
        scope: ["services/billing", "libs/db"],
        topic: hostileTopic,
        layer: "all",
      });
      assert.equal(checkReport.ok, true, JSON.stringify(checkReport.findings));
      assert.equal(checkReport.topic, hostileTopic);
      assert.equal(existsSync(sentinel), false, "--topic must never be executed by a shell");

      const unscoped = await runCheck({ repo, layer: "0", topic: hostileTopic });
      assert.equal(unscoped.topic, hostileTopic);
      assert.equal(existsSync(sentinel), false, "unscoped --topic must never be executed by a shell");
    } finally {
      rmSync(sentinel, { force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("multi-service cross-cutting monorepo scoping", () => {
  test("buildScopedProfile merges components across multiple scopes, honors declared components, resolves enclosing components, and excludes unrelated subtrees", () => {
    const repo = makeMultiServiceMonorepo({
      [POLICY_FILE]: JSON.stringify(
        {
          schema: POLICY_SCHEMA,
          components: {
            "billing-core": {
              path: "services/billing",
              include: ["services/billing/**"],
              inheritRoot: true,
              assessed: true,
            },
          },
          commands: [
            {
              component: "*",
              kind: "lint",
              cmd: "node -e 'process.exit(0)'",
              reason: "shared workspace lint command for every scoped service",
              by: "Contributor A",
            },
          ],
        },
        null,
        2,
      ),
    });
    try {
      const rubric = loadRubric();
      const declared = loadDeclaredComponents(repo)?.components ?? [];
      const res = buildScopedProfile(repo, repo, ["services/billing", "libs/db"], rubric, {
        declared,
        topic: "Notification updates",
      });

      assert.equal(res.scopePath, "services/billing");
      assert.deepEqual(res.scopePaths, ["services/billing", "libs/db"]);
      assert.equal(res.inheritedRoot, true);
      assert.equal(res.profile.scope?.scopePath, "services/billing");
      assert.deepEqual(res.profile.scope?.scopePaths, ["services/billing", "libs/db"]);
      assert.equal(res.profile.scope?.topic, "Notification updates");

      const assessedPaths = res.profile.components.filter((c) => c.assessed).map((c) => c.path).sort();
      assert.deepEqual(assessedPaths, ["libs/db", "services/billing"]);
      assert.ok(res.profile.components.some((c) => c.id === "billing-core" && c.path === "services/billing"), "honors declared component id first");
      assert.ok(!res.profile.components.some((c) => c.path === "services/unrelated"), "excludes unrelated sibling service");
      assert.equal(res.profile.toolchain.pinned, true, "inherits root .nvmrc pin across scoped services");

      // Deep subfolder inside a service falls back cleanly to its enclosing component while merging another scope.
      const nestedRes = buildScopedProfile(repo, repo, ["services/billing/src/webhooks", "libs/db"], rubric, { declared });
      const nestedPaths = nestedRes.profile.components.filter((c) => c.assessed).map((c) => c.path).sort();
      assert.deepEqual(nestedPaths, ["libs/db", "services/billing"]);

      // applyMonorepoScope works directly over an existing profile with multiple paths.
      const reScoped = applyMonorepoScope(repo, repo, res.profile, ["services/billing", "libs/db"], rubric, { declared });
      assert.deepEqual(reScoped.scopePaths, ["services/billing", "libs/db"]);
      assert.equal(reScoped.matchedComponents.length, 2);

      // inheritRootContract inherits root wildcard lint and root workspace install cleanly for both components.
      const scopedPolicy = loadScopedPolicy(repo, ["services/billing", "libs/db"], res.profile);
      const baseContract: ContractCommand[] = [];
      const inherited = inheritRootContract(baseContract, res.profile, repo, rubric, {
        scopePath: res.scopePath,
        scopePaths: res.scopePaths,
        declared,
        policy: scopedPolicy,
      });
      assert.ok(inherited.some((c) => c.component === "*" && c.kind === "lint"), "inherits root wildcard policy command");
      assert.ok(inherited.some((c) => c.component === "*" && c.kind === "install"), "inherits root workspace install");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("rankScopedFindings, scopeSafetyFindings, and scopeInstructions rank ANY scoped path tier 0, root tier 1, and drop unrelated subtrees", () => {
    const repo = makeMultiServiceMonorepo();
    try {
      const rubric = loadRubric();
      const { profile } = buildScopedProfile(repo, repo, ["services/billing", "libs/db"], rubric);
      const scopes = ["services/billing", "libs/db"];

      const ranked = rankScopedFindings(
        [
          { id: "unrelated-fail", loc: "services/unrelated/src/leak.js:1", prio: 0 },
          { id: "root-fail", loc: "AGENTS.md:3", prio: 0 },
          { id: "db-warn", loc: "libs/db/src/client.js:1", prio: 1 },
          { id: "billing-fail", loc: "services/billing/src/webhooks/notify.js:1", prio: 0 },
        ],
        scopes,
        (x) => x.loc,
        (x) => x.prio,
      );
      assert.deepEqual(
        ranked.map((x) => x.id),
        ["billing-fail", "db-warn", "root-fail", "unrelated-fail"],
      );

      const safetyFindings: SafetyFinding[] = [
        { id: "saf-1", kind: "secret", file: "services/unrelated/src/leak.js", line: 1, detail: "leaked", blocking: true },
        { id: "saf-2", kind: "lifecycle_hook", file: "package.json", line: 4, detail: "postinstall", blocking: false },
        { id: "saf-3", kind: "secret", file: "libs/db/src/client.js", line: 2, detail: "db secret", blocking: true },
        { id: "saf-4", kind: "destructive", file: "services/billing/package.json", line: 8, detail: "clean", blocking: false },
      ];
      const scopedSafety = scopeSafetyFindings(safetyFindings, scopes);
      assert.deepEqual(
        scopedSafety.map((s) => s.file),
        ["libs/db/src/client.js", "services/billing/package.json", "package.json"],
      );

      const instructions: InstructionItem[] = [
        { id: "ins-1", source: "services/unrelated/AGENTS.md", line: 3, kind: "command", text: "npm test", category: "replay", staticResult: "fail", result: "fail" },
        { id: "ins-2", source: "AGENTS.md", line: 3, kind: "command", text: "npm test", category: "replay", staticResult: "pass", result: "pass" },
        { id: "ins-3", source: "libs/db/AGENTS.md", line: 3, kind: "command", text: "npm test", category: "replay", staticResult: "pass", result: "pass" },
        { id: "ins-4", source: "services/billing/AGENTS.md", line: 3, kind: "command", text: "npm test", category: "replay", staticResult: "fail", result: "fail" },
      ];
      const scopedIns = scopeInstructions(instructions, profile, scopes);
      assert.deepEqual(
        scopedIns.map((i) => i.source),
        ["services/billing/AGENTS.md", "libs/db/AGENTS.md", "AGENTS.md"],
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("runScopedCheck and CLI `readiness check` support repeatable/comma-separated --scope and --topic / --intent", async () => {
    const repo = makeMultiServiceMonorepo();
    try {
      const report = await runScopedCheck({
        repo,
        scope: ["services/billing", "libs/db"],
        topic: "Notification updates",
        layer: "all",
      });
      assert.equal(report.sealed, false);
      assert.equal(report.level, null);
      assert.equal(report.scope, "services/billing");
      assert.deepEqual(report.scopePaths, ["services/billing", "libs/db"]);
      assert.equal(report.topic, "Notification updates");
      assert.equal(report.ok, true, JSON.stringify(report.findings));
      assert.deepEqual([...report.components].sort(), ["billing", "db"]);
      assert.ok(report.layer1.commands.some((c) => c.component === "billing" && c.kind === "test" && c.status === "pass"));
      assert.ok(report.layer1.commands.some((c) => c.component === "db" && c.kind === "test" && c.status === "pass"));
      assert.ok(!report.layer1.commands.some((c) => c.component === "unrelated"));
      assert.ok(!report.findings.some((f) => f.location?.startsWith("services/unrelated")));
      assert.equal(existsSync(join(repo, ".agent-readiness")), false, "multi-scope check stays side-effect-free");

      const formatted = formatCheckReport(report);
      assert.match(formatted, /Topic: Notification updates \| Scope: services\/billing, libs\/db/);

      // Repeatable --scope + --topic via CLI text & JSON.
      const cliRepeatable = readiness(repo, ["check", "--scope", "services/billing", "--scope", "libs/db", "--topic", "Notification updates", "--json"]);
      assert.equal(cliRepeatable.code, 0, cliRepeatable.out);
      const parsedRep = JSON.parse(cliRepeatable.out) as { scope: string; scopePaths: string[]; topic: string; ok: boolean; components: string[] };
      assert.equal(parsedRep.scope, "services/billing");
      assert.deepEqual(parsedRep.scopePaths, ["services/billing", "libs/db"]);
      assert.equal(parsedRep.topic, "Notification updates");
      assert.deepEqual([...parsedRep.components].sort(), ["billing", "db"]);
      assert.equal(parsedRep.ok, true);

      // Comma-separated --scope + --intent alias via CLI text output.
      const cliComma = readiness(repo, ["check", "--scope", "services/billing,libs/db", "--intent", "Upgrade of SQLAlchemy SDK"]);
      assert.equal(cliComma.code, 0, cliComma.out);
      assert.match(cliComma.out, /Topic: Upgrade of SQLAlchemy SDK \| Scope: services\/billing, libs\/db/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("sealed audit lifecycle persists multi-path scopes and topic in audit.json, report.json, report.md, and report.html (schema-valid)", () => {
    const repo = makeMultiServiceMonorepo();
    try {
      const initRes = readiness(repo, [
        "init",
        "--tier",
        "local-exec",
        "--scope",
        "services/billing",
        "--scope",
        "libs/db",
        "--topic",
        "Notification updates",
      ]);
      assert.equal(initRes.code, 0, initRes.out);
      assert.match(initRes.out, /scoped to services\/billing, libs\/db/);
      assert.match(initRes.out, /\[topic: Notification updates\]/);

      const scanRes = readiness(repo, ["scan"]);
      assert.equal(scanRes.code, 0, scanRes.out);
      assert.match(scanRes.out, /scope: services\/billing, libs\/db/);
      assert.match(scanRes.out, /\[topic: Notification updates\]/);

      const { audit: draft, local } = loadDraft(repo);
      assert.equal(local.scope, "services/billing");
      assert.deepEqual(local.scopes, ["services/billing", "libs/db"]);
      assert.equal(local.topic, "Notification updates");
      assert.equal(draft.profile?.scope?.scopePath, "services/billing");
      assert.deepEqual(draft.profile?.scope?.scopePaths, ["services/billing", "libs/db"]);
      assert.equal(draft.profile?.scope?.topic, "Notification updates");
      assert.deepEqual(
        draft.profile?.components.filter((c) => c.assessed).map((c) => c.path).sort(),
        ["libs/db", "services/billing"],
      );
      assert.ok(!draft.safety.some((s) => s.file.startsWith("services/unrelated/")));
      assert.ok(!draft.instructions.some((i) => i.source.startsWith("services/unrelated/")));

      const replayRes = readiness(repo, ["replay", "--runtime", "none", "--no-mutants"], HOST);
      assert.equal(replayRes.code, 0, replayRes.out);

      const sealRes = readiness(repo, ["seal"]);
      assert.equal(sealRes.code, 0, sealRes.out);

      const reportJson = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8")) as ReportJson;
      const reportMd = readFileSync(join(repo, ".agent-readiness/latest/report.md"), "utf8");
      const reportHtml = readFileSync(join(repo, ".agent-readiness/latest/report.html"), "utf8");

      assert.deepEqual(validateAgainst("report", reportJson), []);
      assert.equal(reportJson.audit.scopePath, "services/billing");
      assert.deepEqual(reportJson.audit.scopePaths, ["services/billing", "libs/db"]);
      assert.equal(reportJson.audit.topic, "Notification updates");
      assert.ok(reportJson.details.record.some((r) => r.label === "Topic" && r.value === "Notification updates"));
      assert.ok(reportJson.details.record.some((r) => r.label === "Scope" && r.value === "services/billing, libs/db"));

      assert.match(reportMd, /\*\*Topic:\*\* Notification updates \| \*\*Scope:\*\* `services\/billing`, `libs\/db`/);
      assert.match(reportMd, /- \*\*Topic:\*\* Notification updates/);
      assert.match(reportMd, /- \*\*Scope:\*\* services\/billing, libs\/db/);
      assert.match(reportHtml, /<strong>Topic:<\/strong> Notification updates \| <strong>Scope:<\/strong> <code>services\/billing<\/code>, <code>libs\/db<\/code>/);

      // Direct renderers agree with sealed artifacts.
      const rubric = loadRubric(reportJson.audit.rubric);
      assert.equal(renderMarkdown(reportJson, rubric), reportMd);
      assert.equal(renderHtml(reportJson), reportHtml);

      // Sealed audit.json validates cleanly against audit.schema.json.
      const sealedAuditPath = join(repo, ".agent-readiness/history/audits", reportJson.audit.id, "audit.json");
      const sealedAudit = JSON.parse(readFileSync(sealedAuditPath, "utf8")) as Audit;
      assert.deepEqual(validateAgainst("audit", sealedAudit), []);
      assert.equal(sealedAudit.profile?.scope?.topic, "Notification updates");
      assert.deepEqual(sealedAudit.profile?.scope?.scopePaths, ["services/billing", "libs/db"]);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("single-scope backwards compatibility preserves scopePath, scopePaths, and local.scope", async () => {
    const repo = makeMultiServiceMonorepo();
    try {
      const checkRes = await runScopedCheck({ repo, scope: "services/billing", layer: "0" });
      assert.equal(checkRes.scope, "services/billing");
      assert.deepEqual(checkRes.scopePaths, ["services/billing"]);
      assert.equal(checkRes.topic, undefined);

      const initRes = readiness(repo, ["init", "--tier", "read-only", "--scope", "services/billing"]);
      assert.equal(initRes.code, 0, initRes.out);
      const scanRes = readiness(repo, ["scan"]);
      assert.equal(scanRes.code, 0, scanRes.out);

      const { audit, local } = loadDraft(repo);
      assert.equal(local.scope, "services/billing");
      assert.deepEqual(local.scopes, ["services/billing"]);
      assert.equal(audit.profile?.scope?.scopePath, "services/billing");
      assert.deepEqual(audit.profile?.scope?.scopePaths, ["services/billing"]);
      assert.equal(audit.profile?.scope?.topic, undefined);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("SKILL.md semantic area workflow, CLI --help, and plugin mirror parity", () => {
  test("SKILL.md documents semantic area-to-scope resolution, multi-path --scope, --topic, and evidence-grounded summaries", () => {
    const skillMd = readFileSync(join(SKILL, "SKILL.md"), "utf8");
    assert.match(skillMd, /Notification updates/);
    assert.match(skillMd, /UI changes/);
    assert.match(skillMd, /Upgrade of SQLAlchemy SDK/);
    assert.match(skillMd, /readiness check --scope <path1> \[--scope <path2> \.\.\.\] --topic "<area>"/);
    assert.match(skillMd, /readiness init --tier <tier> --scope <path1> \[--scope <path2> \.\.\.\] --topic "<area>"/);
    assert.match(skillMd, /without inventing or claiming any level outside the scripts/i);

    const mirrorMd = readFileSync(join(PLUGIN_SKILL, "SKILL.md"), "utf8");
    assert.equal(mirrorMd, skillMd, "plugin/skills/agent-readiness/SKILL.md must match skill/agent-readiness/SKILL.md");
    assert.deepEqual(pluginSkillParityProblems(SKILL, PLUGIN_SKILL), []);
  });

  test("CLI --help documents repeatable/comma-separated --scope and --topic / --intent on check, init, scan, and audit", () => {
    const repo = makeMultiServiceMonorepo();
    try {
      for (const cmd of ["check", "init", "scan", "audit"]) {
        const res = readiness(repo, [cmd, "--help"]);
        assert.equal(res.code, 0, `${cmd} --help failed: ${res.out}`);
        assert.match(res.out, /--scope <path>.*repeatable or comma-separated/, `${cmd} --help must document multi-path --scope`);
        assert.match(res.out, /--topic <label>.*--intent/, `${cmd} --help must document --topic and --intent alias`);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
