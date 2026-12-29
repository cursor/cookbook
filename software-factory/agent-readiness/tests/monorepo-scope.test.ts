import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import {
  COMPONENTS_FILE,
  COMPONENTS_SCHEMA,
  POLICY_FILE,
  POLICY_SCHEMA,
  loadDeclaredComponents,
  loadDeclaredComponentsFromHead,
  loadScopedPolicy,
  parseComponentsText,
} from "../skill/agent-readiness/scripts/lib/policy.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import {
  applyDeclaredComponents,
  buildScopedProfile,
  normalizeScopePath,
  rankScopedFindings,
  runScopedCheck,
} from "../skill/agent-readiness/scripts/lib/scope.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { loadDraft } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { readiness } from "../support/tools/fixture.ts";

const HOST = { SA_READINESS_ALLOW_HOST: "1" };

function makeGitRepo(files: Record<string, string>, prefix = "ar-scope-"): string {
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

function makeMonorepo(): string {
  return makeGitRepo({
    ".nvmrc": "22\n",
    "package.json": JSON.stringify(
      {
        name: "acme-monorepo",
        private: true,
        workspaces: ["sand", "sand/src/*", "services/*"],
      },
      null,
      2,
    ),
    "package-lock.json": JSON.stringify(
      {
        name: "acme-monorepo",
        version: "1.0.0",
        lockfileVersion: 3,
        requires: true,
        packages: {
          "": {
            name: "acme-monorepo",
            version: "1.0.0",
            workspaces: ["sand", "sand/src/*", "services/*"],
          },
          "node_modules/@acme/sand": { resolved: "sand", link: true },
          "node_modules/@sand/renderer": { resolved: "sand/src/electron-renderer", link: true },
          "node_modules/other-app": { resolved: "services/other-app", link: true },
          sand: { name: "@acme/sand", version: "1.0.0" },
          "sand/src/electron-renderer": { name: "@sand/renderer", version: "1.0.0" },
          "services/other-app": { name: "other-app", version: "1.0.0" },
        },
      },
      null,
      2,
    ),
    "AGENTS.md": "# Root\n\nRun `npm test` in a package.\n",
    "sand/package.json": JSON.stringify(
      {
        name: "@acme/sand",
        version: "1.0.0",
        type: "module",
        scripts: {
          test: "node --test test/sand.test.js",
          lint: "node -e 'process.exit(0)'",
        },
      },
      null,
      2,
    ),
    "sand/src/calc.js": "export function double(x) {\n  return x * 2;\n}\n",
    "sand/test/sand.test.js": 'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { double } from "../src/calc.js";\ntest("double", () => { assert.equal(double(3), 6); });\n',
    "sand/src/electron-renderer/package.json": JSON.stringify(
      {
        name: "@sand/renderer",
        version: "1.0.0",
        type: "module",
        scripts: {},
      },
      null,
      2,
    ),
    "sand/src/electron-renderer/index.js": "export const view = 'ok';\n",
    "sand/AGENTS.md": "# Sand\n\n```bash\nnpm test\n```\n",
    "services/other-app/package.json": JSON.stringify(
      {
        name: "other-app",
        version: "1.0.0",
        scripts: { test: "node -e 'process.exit(99)'" },
      },
      null,
      2,
    ),
    "services/other-app/AGENTS.md": "# Other\n\n```bash\nnonexistent-broken-cmd --fail\n```\n",
    "services/other-app/src/leak.js": 'export const token = "ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD";\n',
  });
}

describe("declared-first component config (policy.json & components.json)", () => {
  test("policy.schema.json accepts declared component fields (path, include, exclude, inheritRoot, assessed, language, packageManager)", () => {
    const doc = {
      schema: POLICY_SCHEMA,
      components: {
        sand: {
          path: "sand",
          include: ["sand/src/**"],
          exclude: ["sand/examples/**"],
          inheritRoot: true,
          assessed: true,
          language: "ts",
          packageManager: "pnpm",
          archetype: "app",
        },
      },
    };
    assert.deepEqual(validateAgainst("policy", doc), []);
  });

  test("components.json parses both array and map forms, enforces committed HEAD reads, and rejects path traversal", () => {
    const arrText = JSON.stringify(
      {
        schema: COMPONENTS_SCHEMA,
        components: [
          {
            id: "sand",
            path: "sand",
            include: ["sand/src/**"],
            exclude: ["sand/fixtures/**"],
            inheritRoot: true,
            assessed: true,
            commands: [
              { kind: "test", cmd: "npm test", reason: "run sand feature test suite cleanly", by: "Contributor A" },
            ],
          },
          {
            id: "bad-path",
            path: "../../etc",
          },
        ],
      },
      null,
      2,
    );
    const parsedArr = parseComponentsText(arrText);
    assert.equal(parsedArr.components.length, 1);
    assert.equal(parsedArr.components[0].id, "sand");
    assert.equal(parsedArr.components[0].path, "sand");
    assert.equal(parsedArr.commands.length, 1);
    assert.equal(parsedArr.commands[0].cwd, "sand");
    assert.equal(parsedArr.rejected.length, 1);
    assert.match(parsedArr.rejected[0].reason, /relative path inside the repository/);

    const mapText = JSON.stringify({
      schema: COMPONENTS_SCHEMA,
      components: {
        web: { path: "./apps/web/", inheritRoot: false, assessed: true },
      },
    });
    const parsedMap = parseComponentsText(mapText);
    assert.equal(parsedMap.components.length, 1);
    assert.equal(parsedMap.components[0].path, "apps/web");
    assert.equal(parsedMap.components[0].inheritRoot, false);

    // Uncommitted components.json is ignored by HEAD loader with a clear notice.
    const repo = makeGitRepo({ "package.json": '{"name":"r"}\n' });
    try {
      mkdirSync(join(repo, ".agent-readiness"), { recursive: true });
      writeFileSync(join(repo, COMPONENTS_FILE), mapText);
      const fromHead = loadDeclaredComponentsFromHead(repo);
      assert.ok(fromHead);
      assert.equal(fromHead.components.length, 0);
      assert.match(fromHead.ignored ?? "", /components\.json isn't in the audited commit/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("loadScopedPolicy inherits parent root defaults and layers subtree policy overrides on top", () => {
    const repo = makeGitRepo({
      "package.json": '{"name":"root"}\n',
      [POLICY_FILE]: JSON.stringify({
        schema: POLICY_SCHEMA,
        owner: "Platform",
        sandboxSkipTags: ["root-tag"],
        maxSkippedOffline: 4,
        commands: [
          { component: "*", kind: "lint", cmd: "npm run lint:root", reason: "canonical root lint command for monorepo", by: "Contributor A" },
        ],
      }),
      [`sand/${POLICY_FILE}`]: JSON.stringify({
        schema: POLICY_SCHEMA,
        sandboxSkipTags: ["sand-tag"],
        commands: [
          { component: "sand", kind: "test", cmd: "npm run test:sand", cwd: ".", reason: "canonical sand test command in subtree", by: "Contributor A" },
        ],
      }),
    });
    try {
      const merged = loadScopedPolicy(repo, "sand");
      assert.ok(merged);
      assert.equal(merged.policy?.owner, "Platform");
      assert.deepEqual(merged.policy?.sandboxSkipTags, ["root-tag", "sand-tag"]);
      assert.equal(merged.policy?.maxSkippedOffline, 4);
      const sandTest = merged.commands.find((c) => c.component === "sand" && c.kind === "test");
      assert.ok(sandTest);
      assert.equal(sandTest.cwd, "sand");
      assert.ok(merged.commands.some((c) => c.component === "*" && c.kind === "lint"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("monorepo --scope <path> for audits and readiness check", () => {
  test("normalizeScopePath rejects traversal, outside paths, missing dirs, and files", () => {
    const repo = makeMonorepo();
    try {
      assert.equal(normalizeScopePath(repo, "./sand/"), "sand");
      assert.equal(normalizeScopePath(repo, join(repo, "sand")), "sand");
      assert.throws(() => normalizeScopePath(repo, "../outside"), /stay inside the repository/);
      assert.throws(() => normalizeScopePath(repo, "/tmp"), /outside the repository/);
      assert.throws(() => normalizeScopePath(repo, "does/not/exist"), /does not exist/);
      assert.throws(() => normalizeScopePath(repo, "sand/package.json"), /must be a directory/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("scoped audit folds scriptless sub-packages into the feature component, inherits root install, and ignores sibling defects", () => {
    const repo = makeMonorepo();
    try {
      const initRes = readiness(repo, ["init", "--tier", "local-exec", "--scope", "sand"]);
      assert.equal(initRes.code, 0, initRes.out);
      assert.match(initRes.out, /scoped to sand/);

      const scanRes = readiness(repo, ["scan"]);
      assert.equal(scanRes.code, 0, scanRes.out);
      assert.match(scanRes.out, /scope: sand/);

      const { audit, local } = loadDraft(repo);
      assert.equal(local.scope, "sand");
      const assessed = audit.profile!.components.filter((c) => c.assessed);
      assert.deepEqual(assessed.map((c) => c.path), ["sand"], "sand/ is assessed as one feature component");
      assert.ok(
        audit.profile!.members?.some((m) => m.path === "sand/src/electron-renderer" && m.of === "sand"),
        "scriptless nested sub-package folds into sand members",
      );
      assert.equal(audit.profile!.toolchain.pinned, true, "inherits root .nvmrc pin");
      assert.ok(!audit.safety.some((s) => s.file.startsWith("services/other-app/")), "sibling secret leak is excluded from sand scope");
      assert.ok(!audit.instructions.some((i) => i.source.startsWith("services/other-app/")), "sibling broken AGENTS.md is excluded from sand scope");
      assert.ok(audit.contract.some((c) => c.kind === "install" && (c.component === "*" || c.component === assessed[0].id)), "inherits root workspace install");
      assert.ok(audit.contract.some((c) => c.kind === "test" && c.component === assessed[0].id), "discovers sand test command");

      const replayRes = readiness(repo, ["replay", "--runtime", "none", "--no-mutants"], HOST);
      assert.equal(replayRes.code, 0, replayRes.out);
      const after = loadDraft(repo).audit;
      assert.ok(after.evidence.some((e) => e.component === assessed[0].id && e.kind === "test" && e.result === "pass"));
      assert.ok(!after.evidence.some((e) => e.component === "other-app"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("declared-first components.json collapses sub-packages and overrides heuristic discovery", () => {
    const repo = makeMonorepo();
    try {
      mkdirSync(join(repo, ".agent-readiness"), { recursive: true });
      writeFileSync(
        join(repo, COMPONENTS_FILE),
        JSON.stringify(
          {
            schema: COMPONENTS_SCHEMA,
            components: [
              {
                id: "sand-feature",
                path: "sand",
                include: ["sand/src/**"],
                inheritRoot: true,
                assessed: true,
              },
            ],
          },
          null,
          2,
        ),
      );
      const env = { ...process.env, GIT_AUTHOR_NAME: "Contributor A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "Contributor A", GIT_COMMITTER_EMAIL: "a@example.com" };
      execFileSync("git", ["add", COMPONENTS_FILE], { cwd: repo, env });
      execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "declare sand component"], { cwd: repo, env });

      const declared = loadDeclaredComponents(repo);
      assert.ok(declared && declared.components.length === 1);
      const rubric = loadRubric();
      const { profile } = buildScopedProfile(repo, repo, "sand", rubric, { declared: declared.components });
      assert.equal(profile.components.length, 1);
      assert.equal(profile.components[0].id, "sand-feature");
      assert.equal(profile.components[0].assessed, true);

      // Verify applyDeclaredComponents also works standalone on an unscoped profile.
      const dummyCounts = { byFile: new Map([["sand/src/electron-renderer/index.js", 5]]), total: 5, generated: new Map() };
      applyDeclaredComponents(repo, profile, declared.components, rubric, dummyCounts);
      assert.equal(profile.components[0].changes, 5);
      assert.equal(profile.components[0].changeShare, 1);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("readiness check --scope <path> runs unsealed, stays side-effect-free, excludes siblings, and ranks scoped findings first", async () => {
    const repo = makeMonorepo();
    try {
      const report = await runScopedCheck({ repo, scope: "sand", layer: "all" });
      assert.equal(report.sealed, false);
      assert.equal(report.level, null);
      assert.equal(report.scope, "sand");
      assert.equal(report.inheritedRoot, true);
      assert.equal(report.ok, true, JSON.stringify(report.findings));
      assert.equal(existsSync(join(repo, ".agent-readiness")), false, "readiness check --scope must never write .agent-readiness/");
      assert.ok(report.layer1.commands.some((c) => c.kind === "test" && c.status === "pass"));
      assert.ok(!report.findings.some((f) => f.location?.startsWith("services/other-app")));

      // Verify finding ranking puts direct in-scope findings ahead of inherited root findings.
      const ranked = rankScopedFindings(
        [
          { id: "root-fail", loc: "AGENTS.md:1", prio: 0 },
          { id: "sand-warn", loc: "sand/src/calc.js:1", prio: 1 },
          { id: "sand-fail", loc: "sand/AGENTS.md:3", prio: 0 },
        ],
        "sand",
        (x) => x.loc,
        (x) => x.prio,
      );
      assert.deepEqual(
        ranked.map((x) => x.id),
        ["sand-fail", "sand-warn", "root-fail"],
      );

      // Verify CLI `readiness check --scope sand --json` works cleanly too.
      const cli = readiness(repo, ["check", "--scope", "sand", "--json"]);
      assert.equal(cli.code, 0, cli.out);
      const parsed = JSON.parse(cli.out) as { scope: string; ok: boolean; sealed: boolean };
      assert.equal(parsed.scope, "sand");
      assert.equal(parsed.ok, true);
      assert.equal(parsed.sealed, false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
