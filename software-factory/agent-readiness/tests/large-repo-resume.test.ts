import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { componentFiles, inventory, isUnderSubmodule } from "../skill/agent-readiness/scripts/lib/discover/inventory.ts";
import { assignShares } from "../skill/agent-readiness/scripts/lib/discover/ownership.ts";
import { DEFAULT_MAX_FILES, MAX_FILES_ENV, formatScanTelemetry, resolveMaxFiles, scanTreeFiles } from "../skill/agent-readiness/scripts/lib/discover/scan.ts";
import { componentLevel, statesOf } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { replay } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { BUDGET_OUT, cleanTempComponentNames, completedReplayComponents, excludeSubmodulesFromProfile } from "../skill/agent-readiness/scripts/lib/scope.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import {
  canonicalRepoSlug,
  cleanTempPrefix,
  exportTree,
  listSubmodulePaths,
  loadDraft,
  loadResumeState,
  parseGitmodulesPaths,
  paths,
  recordCompletedComponent,
  saveDraft,
} from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { readiness } from "../support/tools/fixture.ts";

const HOST = { SA_READINESS_ALLOW_HOST: "1" };

function makeGitRepo(files: Record<string, string>, dir?: string): string {
  const root = dir ?? mkdtempSync(join(tmpdir(), "ar-scale-"));
  mkdirSync(root, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Contributor A",
    GIT_AUTHOR_EMAIL: "a@example.com",
    GIT_COMMITTER_NAME: "Contributor A",
    GIT_COMMITTER_EMAIL: "a@example.com",
  };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["add", "-A"], { cwd: root, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: root, env });
  return root;
}

describe("large-repo streaming scan limits and explicit telemetry", () => {
  test("default max-files lifts the 50k cap to 500k and honors SA_READINESS_MAX_FILES", () => {
    assert.equal(DEFAULT_MAX_FILES, 500_000);
    const prev = process.env[MAX_FILES_ENV];
    delete process.env[MAX_FILES_ENV];
    try {
      assert.equal(resolveMaxFiles(), 500_000);
      assert.equal(resolveMaxFiles(1234), 1234);
      process.env[MAX_FILES_ENV] = "75000";
      assert.equal(resolveMaxFiles(), 75000);
      assert.throws(() => resolveMaxFiles(0), /positive integer/);
    } finally {
      if (prev === undefined) delete process.env[MAX_FILES_ENV];
      else process.env[MAX_FILES_ENV] = prev;
    }
  });

  test("scanTreeFiles bounds memory at maxFiles, never silently drops files, and emits explicit telemetry", () => {
    const dir = mkdtempSync(join(tmpdir(), "ar-bigtree-"));
    try {
      for (const folder of ["alpha", "beta", "gamma"]) {
        mkdirSync(join(dir, folder, "nested"), { recursive: true });
        for (let i = 0; i < 25; i++) {
          writeFileSync(join(dir, folder, "nested", `file-${i}.js`), `export const v = ${i};\n`);
        }
      }
      const res15 = scanTreeFiles(dir, { maxFiles: 15 });
      assert.equal(res15.files.length, 15);
      assert.equal(res15.totalSeen, 75);
      assert.equal(res15.capped, true);
      assert.equal(res15.fileCap, 15);
      assert.deepEqual(res15.cut, ["alpha", "beta", "gamma"]);
      const telemetry15 = formatScanTelemetry(res15);
      assert.match(telemetry15, /scanned 15 of 75 files \(capped at 15\)/);
      assert.match(telemetry15, /cut folders: alpha, beta, gamma/);

      // With maxFiles=30, alpha (25 files) finishes completely; only beta and gamma are cut.
      const res30 = scanTreeFiles(dir, { maxFiles: 30 });
      assert.equal(res30.files.length, 30);
      assert.equal(res30.totalSeen, 75);
      assert.equal(res30.capped, true);
      assert.deepEqual(res30.cut, ["beta", "gamma"]);

      const uncapped = scanTreeFiles(dir, { maxFiles: 100 });
      assert.equal(uncapped.files.length, 75);
      assert.equal(uncapped.capped, false);
      assert.equal(uncapped.fileCap, null);
      assert.deepEqual(uncapped.cut, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("clean temp-folder naming and canonical repo slug", () => {
  test("cleanTempPrefix sanitizes labels and keeps readiness- prefix", () => {
    assert.equal(cleanTempPrefix("replay", "aud-2026-12-05-abc1234-99ff"), "readiness-replay-aud-2026-12-05-abc1234-99ff-");
    assert.equal(cleanTempPrefix("scratch", "My Repo / Feature!"), "readiness-scratch-my-repo-feature-");
    assert.equal(cleanTempPrefix("archive"), "readiness-archive-");
  });

  test("canonicalRepoSlug and cleanTempComponentNames prevent root components from inheriting temp clone folder names", () => {
    const base = mkdtempSync(join(tmpdir(), "ar-clone-"));
    try {
      const origin = makeGitRepo({ "package.json": '{"name":"acme-monorepo"}\n' }, join(base, "acme-monorepo"));
      const tempClone = join(base, "clone-full");
      execFileSync("git", ["clone", "-q", "--shared", origin, tempClone]);

      assert.equal(canonicalRepoSlug(tempClone), "acme-monorepo");

      const profile: Profile = {
        repoType: "monorepo",
        packageManager: "pnpm",
        manifests: ["package.json", "Cargo.toml"],
        lockfiles: [],
        ciFiles: [],
        instructionFiles: [],
        toolchain: { pinned: true, files: [".nvmrc"], missing: [] },
        environmentJson: null,
        components: [
          { id: "acme-monorepo", path: ".", language: "ts", manifest: "package.json", scripts: {}, changes: 1, changeShare: 0.5, assessed: true, stack: "pnpm" },
          { id: "clone-full", path: ".", language: "rust", manifest: "Cargo.toml", scripts: {}, changes: 1, changeShare: 0.5, assessed: true, stack: "rust" },
        ],
        satellites: [],
        historyDays: 90,
        totalChanges: 2,
      };
      cleanTempComponentNames(profile, tempClone);
      assert.deepEqual(profile.components.map((c) => c.id), ["acme-monorepo", "acme-monorepo-rust"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("safe git submodule handling without crashing or misattributing", () => {
  test("parseGitmodulesPaths ignores unsafe traversal paths and extracts valid submodule paths", () => {
    const gm = [
      '[submodule "ext"]',
      "\tpath = libs/third-party",
      "\turl = https://example.com/ext.git",
      '[submodule "bad"]',
      "\tpath = ../escape",
      '[submodule "nested"]',
      '\tpath = "deps/sub-a"',
    ].join("\n");
    assert.deepEqual(parseGitmodulesPaths(gm), ["deps/sub-a", "libs/third-party"]);
  });

  test("submodules are excluded from scanTreeFiles, inventory, componentFiles, ownership shares, and exportTree survives broken submodules", () => {
    const base = mkdtempSync(join(tmpdir(), "ar-submod-"));
    try {
      const subOrigin = makeGitRepo({ "package.json": '{"name":"third-party"}\n', "index.js": "export const x = 1;\n" }, join(base, "sub-origin"));
      const repo = makeGitRepo(
        {
          ".nvmrc": "22\n",
          "package.json": '{"name":"host-app","scripts":{"test":"node -e \\"process.exit(0)\\""}}\n',
          "package-lock.json": '{"name":"host-app","lockfileVersion":3,"packages":{"":{}}}\n',
          "src/app.js": "export const app = 1;\n",
        },
        join(base, "host-app"),
      );
      const env = { ...process.env, GIT_AUTHOR_NAME: "Contributor A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "Contributor A", GIT_COMMITTER_EMAIL: "a@example.com" };
      execFileSync("git", ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subOrigin, "libs/third-party"], { cwd: repo, env });
      execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "add submodule"], { cwd: repo, env });

      const subPaths = listSubmodulePaths(repo, "HEAD");
      assert.deepEqual(subPaths, ["libs/third-party"]);

      // Streaming scan skips the checked-out submodule cleanly with explicit telemetry.
      const scanned = scanTreeFiles(repo, { submodules: subPaths });
      assert.ok(!scanned.files.some((f) => f.startsWith("libs/third-party/")), "submodule files must not be listed");
      assert.deepEqual(scanned.submodulesSkipped, ["libs/third-party"]);

      // Inventory marks manifests inside submodules as skippedBy: "submodule", and componentFiles excludes them.
      assert.equal(isUnderSubmodule("libs/third-party/package.json", subPaths), "libs/third-party");
      const inv = inventory(["package.json", "libs/third-party/package.json"], ["package-lock.json"], subPaths);
      assert.equal(inv.find((e) => e.dir === "libs/third-party")?.skippedBy, "submodule");
      assert.deepEqual(componentFiles(["src/app.js", "libs/third-party/index.js"], ".", [], subPaths), ["src/app.js"]);

      // Ownership excludes submodule pointer bumps so they never misattribute to parent components or unowned share.
      const rubric = loadRubric();
      const comps = [
        { id: "host-app", path: "src", language: "js" as const, manifest: "package.json", scripts: {}, changes: 0, changeShare: 0, assessed: true },
      ];
      const ownership = assignShares(
        comps,
        [],
        { byFile: new Map([["src/app.js", 2], ["libs/third-party", 8], ["libs/third-party/index.js", 4]]), total: 14, generated: new Map() },
        rubric,
        { submodules: subPaths },
      );
      assert.equal(ownership.changes, 2);
      assert.equal(ownership.unowned, 0);
      assert.equal(comps[0].changeShare, 1);

      // Profile cleanup removes any submodule component/unit.
      const profile: Profile = {
        repoType: "monorepo",
        packageManager: "npm",
        manifests: ["package.json", "libs/third-party/package.json"],
        lockfiles: ["package-lock.json"],
        ciFiles: [],
        instructionFiles: ["AGENTS.md", "libs/third-party/AGENTS.md"],
        toolchain: { pinned: true, files: [".nvmrc"], missing: [] },
        environmentJson: null,
        components: [
          { id: "host-app", path: ".", language: "js", manifest: "package.json", scripts: {}, changes: 1, changeShare: 0.5, assessed: true },
          { id: "third-party", path: "libs/third-party", language: "js", manifest: "libs/third-party/package.json", scripts: {}, changes: 1, changeShare: 0.5, assessed: true },
        ],
        satellites: [],
        units: [{ path: "libs/third-party", manifest: "libs/third-party/package.json", placement: "component", source: "manifest", reason: "a component" }],
        historyDays: 90,
        totalChanges: 2,
      };
      excludeSubmodulesFromProfile(profile, subPaths);
      assert.deepEqual(profile.components.map((c) => c.id), ["host-app"]);
      assert.equal(profile.units?.[0].placement, "excluded");
      assert.deepEqual(profile.instructionFiles, ["AGENTS.md"]);

      // Corrupt the checked-out submodule (broken symlink) and verify exportTree does NOT crash.
      rmSync(join(repo, "libs/third-party"), { recursive: true, force: true });
      symlinkSync(join(base, "nonexistent-target"), join(repo, "libs/third-party"));
      const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      const dest = join(base, "exported-tree");
      const info = exportTree(repo, headSha, dest);
      assert.deepEqual(info.submodulesMissing, ["libs/third-party"]);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

describe("replay --component Level 0 isolation and per-component --resume", () => {
  test("replay --component scopes failing repo-wide install and commands to the targeted component so un-replayed siblings never get Level 0", async () => {
    const repo = makeGitRepo({
      ".nvmrc": "22\n",
      "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["apps/*"] }, null, 2),
      "package-lock.json": JSON.stringify({ name: "mono", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "mono", version: "1.0.0" } } }, null, 2),
      "apps/web/package.json": JSON.stringify({ name: "web", version: "1.0.0", type: "module", scripts: { test: "node --test test/web.test.js" } }, null, 2),
      "apps/web/test/web.test.js": 'import test from "node:test";\ntest("ok", () => {});\n',
      "apps/api/package.json": JSON.stringify({ name: "api", version: "1.0.0", type: "module", scripts: { test: "node --test test/api.test.js" } }, null, 2),
      "apps/api/test/api.test.js": 'import test from "node:test";\ntest("ok", () => {});\n',
    });
    try {
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
      assert.equal(readiness(repo, ["scan"]).code, 0);
      const { audit, local } = loadDraft(repo);
      const rubric = loadRubric(audit.rubric);

      // Replace the shared repo-wide install (`component: "*"`) with an offline lockfile-mismatch
      // failure matching npm's canonical INSTALL_SIGNATURE so `web` gets proven Level 0 while `api`
      // (un-replayed) stays undetermined with zero install evidence.
      audit.contract = audit.contract.filter((c) => c.kind !== "install");
      audit.contract.unshift({
        id: "cmd-repo-install-fail",
        kind: "install",
        component: "*",
        cwd: ".",
        command: "node -e 'console.error(\"`npm ci` can only install packages when your package.json and package-lock.json are in sync\"); process.exit(1)'",
        source: "package-lock.json:1",
        reason: "repo-wide frozen install",
        timeoutSec: 60,
        tier: "manifest",
        confidence: "declared",
      });

      await replay(audit, repo, local.tree, rubric, {
        component: "web",
        mutants: false,
        instructions: false,
        runtime: "none",
        allowHost: true,
        vm: { kind: "cursor_cloud_agent", label: "Cursor Cloud Agent VM", signals: ["a cloud agent pod cgroup"] },
        budgetComponentMinutes: 5,
        budgetTotalMinutes: 10,
        log: () => {},
      });

      assert.ok(!audit.evidence.some((e) => e.component === "*" && e.kind === "install" && e.result === "fail"), "repo-wide install failure must not be recorded against '*' during --component replay");
      const webStates = componentStates(audit, rubric, "web");
      const apiStates = componentStates(audit, rubric, "api");
      assert.equal(webStates["clean.install"].state, "not_met", "targeted component records the failed install");
      assert.equal(apiStates["clean.install"].state, "unknown", "un-replayed sibling must NOT inherit the failed install");
      assert.equal(apiStates["clean.build"].state, "unknown", "un-replayed sibling build stays unknown");

      const webLevel = componentLevel(rubric, statesOf(webStates));
      const apiLevel = componentLevel(rubric, statesOf(apiStates));
      assert.equal(webLevel.level, 0);
      assert.ok(!webLevel.undetermined, "targeted component failed install -> proven Level 0");
      assert.equal(apiLevel.undetermined, true, "un-replayed sibling must stay undetermined, never proven Level 0");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("per-component resume skips already-completed components without redoing them and re-runs budget-cut components", () => {
    const markerFile = join(mkdtempSync(join(tmpdir(), "ar-resume-mark-")), "runs.log");
    const repo = makeGitRepo({
      ".nvmrc": "22\n",
      "apps/web/package.json": JSON.stringify(
        {
          name: "web",
          version: "1.0.0",
          type: "module",
          scripts: { test: "node --test test/web.test.js" },
        },
        null,
        2,
      ),
      "apps/web/test/web.test.js": `import { appendFileSync } from "node:fs";\nimport test from "node:test";\ntest("web", () => { appendFileSync(${JSON.stringify(markerFile)}, "web\\n"); });\n`,
      "apps/web/package-lock.json": JSON.stringify({ name: "web", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "web", version: "1.0.0" } } }, null, 2),
      "apps/api/package.json": JSON.stringify(
        {
          name: "api",
          version: "1.0.0",
          type: "module",
          scripts: { test: "node --test test/api.test.js" },
        },
        null,
        2,
      ),
      "apps/api/test/api.test.js": `import { appendFileSync } from "node:fs";\nimport test from "node:test";\ntest("api", () => { appendFileSync(${JSON.stringify(markerFile)}, "api\\n"); });\n`,
      "apps/api/package-lock.json": JSON.stringify({ name: "api", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "api", version: "1.0.0" } } }, null, 2),
    });
    try {
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
      assert.equal(readiness(repo, ["scan"]).code, 0);

      // Step 1: replay only `web` (simulating partial completion before interruption).
      const first = readiness(repo, ["replay", "--component", "web", "--runtime", "none", "--no-mutants", "--no-instructions"], HOST);
      assert.equal(first.code, 0, first.out);
      const p = paths(repo);
      const { audit: afterFirst } = loadDraft(repo);
      const state1 = loadResumeState(p, afterFirst.id);
      assert.ok(state1, "checkpoint resume.json is saved after component completion");
      assert.deepEqual(state1.completedComponents, ["web"]);
      assert.equal(existsSync(markerFile) ? readFileSync(markerFile, "utf8").trim() : "", "web");

      // Step 2: resume the full replay -> must skip `web` and run only `api`.
      const resumed = readiness(repo, ["replay", "--resume", "--runtime", "none", "--no-mutants", "--no-instructions"], HOST);
      assert.equal(resumed.code, 0, resumed.out);
      assert.match(resumed.out, /Resuming replay: skipping already-completed component \(web\)/);
      const runs = readFileSync(markerFile, "utf8").trim().split("\n");
      assert.deepEqual(runs, ["web", "api"], "web must NOT be re-executed on --resume");

      const { audit: afterSecond } = loadDraft(repo);
      const state2 = loadResumeState(p, afterSecond.id);
      assert.deepEqual(state2?.completedComponents, ["api", "web"]);

      // Step 3: resuming again when everything is done exits 0 with nothing left to replay.
      const third = readiness(repo, ["replay", "--resume", "--runtime", "none", "--no-mutants", "--no-instructions"], HOST);
      assert.equal(third.code, 0, third.out);
      assert.match(third.out, /All target components are already completed/);
      assert.deepEqual(readFileSync(markerFile, "utf8").trim().split("\n"), ["web", "api"]);

      // Step 4: verify a component cut off by BUDGET_OUT is NOT marked completed for resume.
      const { audit: draft } = loadDraft(repo);
      draft.evidence.push({
        id: "ev-999",
        checkId: "bootstrap.cold_replay",
        condition: "clean.test",
        component: "api",
        kind: "test",
        strength: "executed",
        where: "fresh_copy",
        result: "not_run",
        blocked: BUDGET_OUT,
        summary: "cut off by budget",
        at: new Date().toISOString(),
      });
      saveDraft(p, draft);
      const stateCut = recordCompletedComponent(p, draft, "api", { mutants: false, heldOut: false });
      const doneAfterCut = completedReplayComponents(draft, stateCut, { mutants: false, heldOut: false });
      assert.equal(doneAfterCut.has("api"), false, "budget-cut component must not be treated as completed");
      assert.equal(doneAfterCut.has("web"), true, "cleanly completed component stays completed");
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dirname(markerFile), { recursive: true, force: true });
    }
  });
});
