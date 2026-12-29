import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { SCOPED_ROOT_RULE_SKILL_CAP, inventory, prioritizeScopedAssetFiles } from "../skill/agent-readiness/scripts/lib/assets.ts";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { classifyProductionChanges } from "../skill/agent-readiness/scripts/lib/heldout.ts";
import { plantable } from "../skill/agent-readiness/scripts/lib/languages/imports.ts";
import { scopeCargoCommandToCrate } from "../skill/agent-readiness/scripts/lib/languages/rust.ts";
import { isNonProductPath, isTestFile } from "../skill/agent-readiness/scripts/lib/languages/test-paths.ts";
import { newBudget, declaredInstallMissingArtifacts, declaredScriptEscape, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { narrowRunnerCommand } from "../skill/agent-readiness/scripts/lib/runners.ts";
import { checkMigrationsAndContracts, detectMigrationCommand } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { extractFromMarkdown } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { Component, ContractCommand, Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import { refreshTree } from "../skill/agent-readiness/scripts/lib/workspace.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `readiness-7c-${prefix}-`));
}

function writeTree(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
}

function initGitRepo(files: Record<string, string>): { dir: string; commit: string } {
  const dir = makeTempDir("git");
  writeTree(dir, files);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  return { dir, commit };
}

function fakeExecutor(root: string, opts: { where?: Executor["where"]; homeDir?: string; onExec?: (cmd: string, cwd: string) => { exitCode: number; output: string } } = {}): Executor {
  return {
    where: opts.where ?? "fresh_copy",
    strength: "clean_replay",
    image: null,
    imageSource: null,
    networkOff: false,
    root,
    homeDir: opts.homeDir,
    exec: async (cmd, cwd) => {
      const res = opts.onExec ? opts.onExec(cmd, cwd) : { exitCode: 0, output: "" };
      return { exitCode: res.exitCode, output: res.output, timedOut: false, durationMs: 5 };
    },
    offline: () => true,
    online: () => true,
    close: () => {},
  };
}

describe("refreshTree allows safe in-place reset with uninitialized .gitmodules", () => {
  test("reuses exported gitdir in-place when .gitmodules exists but zero submodules are initialized", () => {
    const { dir: repo, commit } = initGitRepo({
      ".gitmodules": '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = https://example.com/lib.git\n',
      "README.md": "# hello\n",
      "src/app.ts": "export const x = 1;\n",
    });
    const dest = makeTempDir("dest");
    try {
      refreshTree(repo, commit, dest);
      writeFileSync(join(dest, ".git", "sentinel-reuse"), "keep\n");
      writeFileSync(join(dest, "src/app.ts"), "export const x = 999;\n");
      writeFileSync(join(dest, "untracked.tmp"), "dirty\n");

      refreshTree(repo, commit, dest);

      assert.equal(existsSync(join(dest, ".git", "sentinel-reuse")), true, "refreshTree should reset in-place rather than re-cloning when .gitmodules has no initialized submodules");
      assert.equal(readFileSync(join(dest, "src/app.ts"), "utf8"), "export const x = 1;\n");
      assert.equal(existsSync(join(dest, "untracked.tmp")), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dest, { recursive: true, force: true });
    }
  });

  test("falls back to clean re-clone when .git/modules is populated", () => {
    const { dir: repo, commit } = initGitRepo({
      ".gitmodules": '[submodule "vendor/lib"]\n\tpath = vendor/lib\n\turl = https://example.com/lib.git\n',
      "src/app.ts": "export const x = 1;\n",
    });
    const dest = makeTempDir("dest-pop");
    try {
      refreshTree(repo, commit, dest);
      writeFileSync(join(dest, ".git", "sentinel-reuse"), "remove-me\n");
      mkdirSync(join(dest, ".git", "modules", "vendor", "lib"), { recursive: true });
      writeFileSync(join(dest, ".git", "modules", "vendor", "lib", "HEAD"), "ref: refs/heads/main\n");

      refreshTree(repo, commit, dest);

      assert.equal(existsSync(join(dest, ".git", "sentinel-reuse")), false, "populated .git/modules must still fall back to clean re-clone");
      assert.equal(existsSync(join(dest, ".git", "modules", "vendor", "lib")), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(dest, { recursive: true, force: true });
    }
  });
});

describe("declared environment script escape guard and zero-artifact check", () => {
  test("declaredScriptEscape blocks hardcoded cd into source repo or outside absolute path in script file", () => {
    const liveRepo = makeTempDir("live-repo");
    const replayWork = makeTempDir("replay-work");
    try {
      writeTree(replayWork, {
        ".cursor/env-install.sh": `#!/usr/bin/env bash\n[ ! -d ${liveRepo} ] || cd ${liveRepo} || exit $?\npnpm install\n`,
        ".cursor/env-start.sh": "#!/usr/bin/env bash\ncd /srv/workspace/live-app && node server.js\n",
        ".cursor/env-safe.sh": "#!/usr/bin/env bash\n# comment: cd /srv/ignored\ncd /tmp && echo ok\n",
      });
      const installCmd: ContractCommand = {
        id: "cmd-repo-install",
        kind: "install",
        component: "*",
        cwd: ".",
        command: "bash .cursor/env-install.sh",
        source: ".cursor/environment.json install",
        reason: "declared install",
        timeoutSec: 60,
      };
      const startCmd: ContractCommand = {
        id: "cmd-repo-start",
        kind: "start",
        component: "*",
        cwd: ".",
        command: "./.cursor/env-start.sh",
        source: ".cursor/environment.json start",
        reason: "declared start",
        timeoutSec: 60,
      };
      const safeCmd: ContractCommand = {
        id: "cmd-repo-install-safe",
        kind: "install",
        component: "*",
        cwd: ".",
        command: "bash .cursor/env-safe.sh",
        source: ".cursor/environment.json install",
        reason: "declared install",
        timeoutSec: 60,
      };

      const escInstall = declaredScriptEscape(replayWork, installCmd, liveRepo);
      assert.ok(escInstall && /escapes the isolated replay worktree into the live checkout/.test(escInstall), `expected live-checkout escape, got: ${escInstall}`);

      const escStart = declaredScriptEscape(replayWork, startCmd, liveRepo);
      assert.ok(escStart && /outside the isolated replay worktree/.test(escStart), `expected outside-path escape, got: ${escStart}`);

      assert.equal(declaredScriptEscape(replayWork, safeCmd, liveRepo), null, "comments and /tmp cd must be allowed");
    } finally {
      rmSync(liveRepo, { recursive: true, force: true });
      rmSync(replayWork, { recursive: true, force: true });
    }
  });

  test("runContract refuses to execute escaping declared install and allows fallbackFor install to proceed", async () => {
    const liveRepo = makeTempDir("live-checkout");
    const replayWork = makeTempDir("replay-checkout");
    try {
      writeTree(replayWork, {
        ".cursor/install.sh": `#!/usr/bin/env bash\ncd ${liveRepo}\nnpm ci\n`,
        "package.json": JSON.stringify({ name: "demo", dependencies: { lodash: "^4.17.21" } }),
      });
      const executed: string[] = [];
      const ex = fakeExecutor(replayWork, {
        onExec: (cmd) => {
          executed.push(cmd);
          mkdirSync(join(replayWork, "node_modules", "lodash"), { recursive: true });
          return { exitCode: 0, output: "installed" };
        },
      });
      const contract: ContractCommand[] = [
        { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "bash .cursor/install.sh", source: ".cursor/environment.json install", reason: "declared", timeoutSec: 60 },
        { id: "cmd-app-install", kind: "install", component: "app", cwd: ".", command: "npm ci", source: "readiness", reason: "fallback", timeoutSec: 60, fallbackFor: "cmd-repo-install" },
      ];
      const results = await runContract(ex, contract, {
        components: new Set(["app"]),
        budget: newBudget(5, 10),
        registryValues: [],
        repo: liveRepo,
      });

      assert.deepEqual(executed, ["npm ci"], "escaping declared install must never execute");
      const declaredRes = results.find((r) => r.cmd.id === "cmd-repo-install")!;
      assert.equal(declaredRes.status, "not_run");
      assert.ok(declaredRes.blocked && /escapes the isolated replay worktree/.test(declaredRes.blocked));
      const fallbackRes = results.find((r) => r.cmd.id === "cmd-app-install")!;
      assert.equal(fallbackRes.status, "pass");
      assert.match(fallbackRes.note, /shared install was blocked on this machine/);
    } finally {
      rmSync(liveRepo, { recursive: true, force: true });
      rmSync(replayWork, { recursive: true, force: true });
    }
  });

  test("declaredInstallMissingArtifacts blocks no-op shared install that leaves zero node_modules or venv", async () => {
    const replayWork = makeTempDir("noop-install");
    try {
      writeTree(replayWork, {
        "package.json": JSON.stringify({ name: "demo", dependencies: { zod: "^3.23.0" } }),
        "services/py-api/requirements.txt": "fastapi==0.115.0\n",
      });
      const profile: Profile = {
        repoType: "single",
        packageManager: "npm",
        manifests: ["package.json", "services/py-api/requirements.txt"],
        lockfiles: ["package-lock.json"],
        ciFiles: [],
        instructionFiles: [],
        toolchain: { pinned: false, files: [], missing: [] },
        environmentJson: { path: ".cursor/environment.json", install: "echo ok" },
        components: [
          { id: "web", path: ".", language: "ts", manifest: "package.json", assessed: true, changes: 10, changeShare: 0.7, scripts: {} },
          { id: "py-api", path: "services/py-api", language: "py", manifest: "services/py-api/requirements.txt", assessed: true, changes: 4, changeShare: 0.3, scripts: {} },
        ],
        satellites: [],
        historyDays: 90,
        totalChanges: 14,
      };
      const cmd: ContractCommand = {
        id: "cmd-repo-install",
        kind: "install",
        component: "*",
        cwd: ".",
        command: "echo ok",
        source: ".cursor/environment.json install",
        reason: "declared",
        timeoutSec: 60,
      };
      const ex = fakeExecutor(replayWork);
      const reason = declaredInstallMissingArtifacts(ex, cmd, profile, new Set(["web", "py-api"]), new Set());
      assert.ok(reason && reason.includes("no node_modules for web") && reason.includes("no Python environment for py-api"));

      const results = await runContract(ex, [cmd], {
        components: new Set(["web", "py-api"]),
        budget: newBudget(5, 10),
        registryValues: [],
        profile,
      });
      assert.equal(results[0].status, "fail");
      assert.ok(results[0].blocked && /left zero dependency artifacts/.test(results[0].blocked));

      // Inside a container, declared images may pre-bake deps so this host check does not fire.
      assert.equal(declaredInstallMissingArtifacts({ ...ex, where: "container" }, cmd, profile, new Set(["web", "py-api"]), new Set()), null);
    } finally {
      rmSync(replayWork, { recursive: true, force: true });
    }
  });
});

describe("detectMigrationCommand avoids false positives and uses detected package manager", () => {
  test("ignores non-DB migrate:* scripts and respects pnpm/yarn/bun package managers", () => {
    const pnpmDir = makeTempDir("mig-pnpm");
    const yarnDir = makeTempDir("mig-yarn");
    const bunDir = makeTempDir("mig-bun");
    try {
      writeTree(pnpmDir, { "package.json": '{"packageManager":"pnpm@9.0.0"}', "pnpm-lock.yaml": "lockfileVersion: '9.0'\n" });
      writeTree(yarnDir, { "package.json": "{}", "yarn.lock": "" });
      writeTree(bunDir, { "package.json": "{}", "bun.lock": "" });

      assert.equal(detectMigrationCommand(pnpmDir, ".", { "migrate:media": "tsx scripts/migrate-media.ts" }), null);
      assert.equal(detectMigrationCommand(pnpmDir, ".", { "migrate:assets": "node scripts/move-assets.js" }), null);
      assert.equal(detectMigrationCommand(pnpmDir, ".", { migrate: "node scripts/move-content.js" }), null);

      assert.equal(detectMigrationCommand(pnpmDir, ".", { migrate: "prisma migrate deploy" }), "corepack pnpm run migrate");
      assert.equal(detectMigrationCommand(pnpmDir, ".", { "db:migrate": "drizzle-kit migrate" }), "corepack pnpm run db:migrate");
      assert.equal(detectMigrationCommand(yarnDir, ".", { "migrate:up": "knex migrate:latest" }), "corepack yarn run migrate:up");
      assert.equal(detectMigrationCommand(bunDir, ".", { "migrate:deploy": "prisma migrate deploy" }), "bun run migrate:deploy");
      assert.equal(detectMigrationCommand(pnpmDir, ".", { "migrate:db": "dbmate up" }, "pnpm"), "corepack pnpm run migrate:db");
    } finally {
      rmSync(pnpmDir, { recursive: true, force: true });
      rmSync(yarnDir, { recursive: true, force: true });
      rmSync(bunDir, { recursive: true, force: true });
    }
  });
});

describe("indented Not `path/` negation guard in static instruction checks", () => {
  test("tags space-indented Markdown continuation lines starting with Not `path/` as negated", () => {
    const md = [
      "# Guide",
      "- Keep modules inside `src/core/`.",
      "  Not `src/legacy-removed/` (deleted last quarter).",
      "    Not `old/missing-dir/`.",
    ].join("\n");
    const items = extractFromMarkdown(md).filter((i) => i.kind === "path");
    const byText = new Map(items.map((i) => [i.text, i]));
    assert.equal(byText.get("src/core/")?.cue, undefined);
    assert.equal(byText.get("src/legacy-removed/")?.cue, "negated", "2-space indented Not `path/` must be negated");
    assert.equal(byText.get("old/missing-dir/")?.cue, "negated", "4-space indented Not `path/` must be negated");
  });
});

describe("exclude evals/ harness files from Q3 mutants and Q6 production denominators", () => {
  test("evals/ directories and *.eval.* files are non-product but not unit tests", () => {
    assert.equal(isNonProductPath("evals/grading.ts"), true);
    assert.equal(isNonProductPath("packages/app/evals/runner.py"), true);
    assert.equal(isNonProductPath("src/agent/router.eval.ts"), true);
    assert.equal(isNonProductPath("src/agent/router.eval.py"), true);
    assert.equal(isTestFile("evals/grading.ts"), false);
    assert.equal(isTestFile("src/agent/router.eval.ts"), false);

    assert.equal(plantable("evals/grading.ts", "."), false);
    assert.equal(plantable("src/router.eval.ts", "."), false);
    assert.equal(plantable("src/router.ts", "."), true);
    assert.equal(plantable("evals/src/grader.ts", "evals"), true, "component rooted inside evals/ must stay plantable");
    assert.equal(plantable("benchmarks/core/src/main.ts", "benchmarks/core"), true, "component rooted inside benchmarks/ must stay plantable");
    assert.equal(plantable("src/benchmark/timer.ts", "."), true, "product module under src/benchmark/ must stay plantable");
    assert.equal(isNonProductPath("evals/src/grader.ts", "evals"), false);
    assert.equal(isNonProductPath("benchmarks/core/src/main.ts", "benchmarks/core"), false);
    assert.equal(isNonProductPath("src/benchmark/timer.ts", "."), false);

    const rubric = loadRubric("2027-01");
    const comp: Component = { id: "app", path: ".", language: "ts", manifest: "package.json", assessed: true, changes: 2, changeShare: 1, scripts: {} };
    const pool = classifyProductionChanges(
      [
        {
          commit: "1111111111111111111111111111111111111111",
          parent: "0000000000000000000000000000000000000000",
          date: "2026-10-01",
          author: "dev@example.com",
          subject: "eval harness only",
          files: [
            { path: "evals/rubric.ts", status: "M" },
            { path: "src/prompt.eval.ts", status: "M" },
          ],
        },
        {
          commit: "2222222222222222222222222222222222222222",
          parent: "1111111111111111111111111111111111111111",
          date: "2026-10-02",
          author: "dev@example.com",
          subject: "prod + eval + test",
          files: [
            { path: "src/service.ts", status: "M" },
            { path: "evals/suite.ts", status: "M" },
            { path: "src/service.test.ts", status: "M" },
          ],
        },
      ],
      comp,
      rubric,
    );
    assert.equal(pool.allProduction.length, 1, "eval-only commit must not enter Q6 production denominator");
    assert.deepEqual(pool.allProduction[0].source, ["src/service.ts"]);
    assert.deepEqual(pool.allProduction[0].tests, ["src/service.test.ts"]);
  });
});

describe("--scope asset scan cap and scoped replay isolation", () => {
  test("prioritizeScopedAssetFiles puts in-scope and core root assets first and caps bulk root rules/skills", () => {
    const files: Record<string, string> = {
      "AGENTS.md": "# Root\n",
      "CLAUDE.md": "# Claude\n",
      ".cursor/environment.json": "{}",
      "packages/alpha/AGENTS.md": "# Alpha\n",
      ".cursor/rules/alpha-specific.mdc": "---\nglobs: packages/alpha/**\n---\nrule\n",
    };
    for (let i = 0; i < 60; i++) {
      const id = String(i).padStart(3, "0");
      files[`.cursor/rules/rule-${id}.mdc`] = `---\ndescription: rule ${id}\n---\nbody\n`;
      files[`.cursor/skills/skill-${id}/SKILL.md`] = `---\nname: skill-${id}\ndescription: desc\n---\nbody\n`;
    }
    const { dir } = initGitRepo(files);
    try {
      const allPaths = Object.keys(files).sort();
      const kept = prioritizeScopedAssetFiles(dir, allPaths, ["packages/alpha"]);
      assert.equal(kept[0], "packages/alpha/AGENTS.md", "in-scope assets come first");
      assert.ok(kept.includes("AGENTS.md") && kept.includes("CLAUDE.md") && kept.includes(".cursor/environment.json"), "core root assets always preserved");
      assert.ok(kept.includes(".cursor/rules/alpha-specific.mdc"), "scope-matching root rule prioritized");
      const bulkRootCount = kept.filter((f) => f.startsWith(".cursor/rules/") || f.startsWith(".cursor/skills/")).length;
      assert.equal(bulkRootCount, SCOPED_ROOT_RULE_SKILL_CAP, "bulk root rules/skills bounded by cap");
      assert.ok(kept.some((f) => f.startsWith(".cursor/skills/")), "at least one root skill preserved");

      const assets = inventory(dir, dir, [], undefined, { scopes: ["packages/alpha"], files: ["packages/alpha/AGENTS.md"] });
      assert.equal(assets[0]?.path, "packages/alpha/AGENTS.md");
      assert.ok(assets.length <= SCOPED_ROOT_RULE_SKILL_CAP + 4);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("discoverContract under --scope skips repo-wide root cmd-repo-lint when scoped members have own checks", () => {
    const dir = makeTempDir("scoped-contract");
    try {
      writeTree(dir, {
        "package.json": JSON.stringify({
          name: "monorepo",
          private: true,
          workspaces: ["packages/*"],
          scripts: { lint: "eslint .", test: "vitest run" },
        }),
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "packages/alpha/package.json": JSON.stringify({
          name: "@mono/alpha",
          scripts: { test: "node --test", typecheck: "tsc --noEmit" },
        }),
        "packages/alpha/index.ts": "export const a = 1;\n",
      });
      const rubric = loadRubric("2027-01");
      const scopedProfile: Profile = {
        repoType: "monorepo",
        packageManager: "pnpm",
        manifests: ["package.json", "packages/alpha/package.json"],
        lockfiles: ["pnpm-lock.yaml"],
        ciFiles: [],
        instructionFiles: [],
        toolchain: { pinned: false, files: [], missing: [] },
        environmentJson: null,
        components: [
          {
            id: "alpha",
            path: "packages/alpha",
            language: "ts",
            manifest: "packages/alpha/package.json",
            assessed: true,
            changes: 5,
            changeShare: 1,
            scripts: { test: "node --test", typecheck: "tsc --noEmit" },
          },
        ],
        satellites: [],
        historyDays: 90,
        totalChanges: 5,
        scope: {
          files: 2,
          fileCap: 1000,
          boundMinutes: 3,
          secrets: { scanned: 2, total: 2 },
          assetHistory: { read: 0, total: 0 },
          scopePath: "packages/alpha",
          scopePaths: ["packages/alpha"],
        },
      };
      const contract = discoverContract(scopedProfile, dir, rubric, []);
      assert.equal(contract.some((c) => c.id === "cmd-repo-lint"), false, "scoped monorepo with own member checks must not synthesize repo-wide cmd-repo-lint");
      assert.ok(contract.some((c) => c.component === "alpha" && c.kind === "test"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("diagnose.ts proxy precedence and fallbackFor wording", () => {
  test("missing binary and HTTP 401/403 take precedence over incidental proxy words", () => {
    const missingWithProxy = [
      "configuring package-proxy helper failed",
      "bash: line 3: custom-cli: command not found",
    ].join("\n");
    const d1 = diagnose(missingWithProxy, false, "start");
    assert.equal(d1.cause, "missing_tool");
    assert.match(d1.detail, /custom-cli is not installed/);

    const enoentWithProxy = [
      "proxy connection failed earlier",
      "Error: spawn foo-bin ENOENT",
    ].join("\n");
    const d2 = diagnose(enoentWithProxy, false, "start");
    assert.equal(d2.cause, "missing_tool");
    assert.match(d2.detail, /foo-bin is not installed/);

    const notInstalledWithProxy = [
      "package-proxy failed to start",
      "Error: bar-tool is not installed",
    ].join("\n");
    const d3 = diagnose(notInstalledWithProxy, false, "start");
    assert.equal(d3.cause, "missing_tool");
    assert.match(d3.detail, /bar-tool is not installed/);

    const auth401WithProxy = [
      "proxy error while reaching upstream",
      "HTTP/1.1 401 Unauthorized",
    ].join("\n");
    const d4 = diagnose(auth401WithProxy, false, "start");
    assert.equal(d4.cause, "credential");
    assert.match(d4.detail, /HTTP 401/);

    const auth403WithProxy = [
      "proxy refused connection",
      "request returned status code: 403",
    ].join("\n");
    const d5 = diagnose(auth403WithProxy, false, "start");
    assert.equal(d5.cause, "credential");
    assert.match(d5.detail, /HTTP 403/);
  });

  test("fallbackFor note distinguishes passing shared install from blocked shared install", async () => {
    const dir = makeTempDir("fallback-note");
    try {
      writeTree(dir, {
        "package.json": JSON.stringify({ name: "root" }),
        "services/sub/package.json": JSON.stringify({ name: "sub" }),
        "services/sub/package-lock.json": "{}",
      });
      const ex = fakeExecutor(dir, {
        onExec: (cmd) => {
          if (cmd === "npm ci --sub") mkdirSync(join(dir, "services", "sub", "node_modules"), { recursive: true });
          return { exitCode: 0, output: "ok" };
        },
      });
      const contract: ContractCommand[] = [
        { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "npm ci --root", source: "readiness", reason: "root", timeoutSec: 60 },
        { id: "cmd-sub-install", kind: "install", component: "sub", cwd: "services/sub", command: "npm ci --sub", source: "readiness", reason: "sub", timeoutSec: 60, fallbackFor: "cmd-repo-install" },
      ];
      const results = await runContract(ex, contract, {
        components: new Set(["sub"]),
        budget: newBudget(5, 10),
        registryValues: [],
      });
      const subRes = results.find((r) => r.cmd.id === "cmd-sub-install")!;
      assert.equal(subRes.status, "pass");
      assert.doesNotMatch(subRes.note, /shared install was blocked on this machine/);
      assert.match(subRes.note, /did not populate this standalone component/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("runners.ts narrowDirect empty targets and cargo --exclude guard", () => {
  test("narrowRunnerCommand returns trimmed command when node-test targets are empty", () => {
    const cmd = "node --test test/**/*.test.js";
    const res = narrowRunnerCommand(cmd, ".", []);
    assert.ok(res);
    assert.equal(res.runner, "node-test");
    assert.equal(res.command, cmd);
  });

  test("cargo --workspace --exclude does not emit -p <crate> alongside --exclude", () => {
    assert.equal(scopeCargoCommandToCrate("cargo test --workspace --exclude bench-crate", "core-crate"), null);
    assert.equal(scopeCargoCommandToCrate("cargo test --workspace", "core-crate"), "cargo test -p core-crate");

    const narrowed = narrowRunnerCommand("cargo test --workspace --exclude bench-crate", ".", ["crates/core/tests/smoke.rs"], { crateForFile: () => "core-crate" });
    assert.ok(narrowed && !narrowed.command.includes("-p core-crate"), `must not combine -p with --exclude, got: ${narrowed?.command}`);
    assert.ok(narrowed && narrowed.command.includes("--exclude bench-crate") && narrowed.command.includes("--test smoke"));

    const withoutExclude = narrowRunnerCommand("cargo test --workspace", ".", ["crates/core/tests/smoke.rs"], { crateForFile: () => "core-crate" });
    assert.equal(withoutExclude?.command, "cargo test -p core-crate --test smoke");
  });
});

describe("migration, escape guard, and diagnostic hardening regressions", () => {
  test("detectMigrationCommand detects custom JS migration runners when migration files exist while rejecting non-DB migrations", async () => {
    const dir = makeTempDir("mig-custom");
    try {
      writeTree(dir, {
        "package.json": JSON.stringify({ name: "orders-api", scripts: { migrate: "node scripts/migrate.js" } }),
        "package-lock.json": "{}",
        "migrations/001_init.sql": "CREATE TABLE orders (id INT PRIMARY KEY);\n",
        "scripts/migrate.js": "console.log('ok');\n",
      });

      assert.equal(detectMigrationCommand(dir, ".", { migrate: "node scripts/migrate.js" }), "npm run migrate");
      assert.equal(detectMigrationCommand(dir, ".", { migrate: "tsx src/db/migrate.ts" }), "npm run migrate");
      assert.equal(detectMigrationCommand(dir, ".", { "migrate:prod": "node scripts/migrate.js" }), "npm run migrate:prod");
      assert.equal(detectMigrationCommand(dir, ".", { "migrate-up": "node db/up.js" }), "npm run migrate-up");
      assert.equal(detectMigrationCommand(dir, ".", { "migrate:media": "node scripts/migrate-media.js" }), null);
      assert.equal(detectMigrationCommand(dir, ".", { "migrate:v1-to-v2": "node scripts/migrate.js" }), null);
      assert.equal(detectMigrationCommand(dir, ".", { migrate: "ng update --migrate-only" }), null);

      const migCmd = detectMigrationCommand(dir, ".", { migrate: "node scripts/migrate.js" });
      const report = await checkMigrationsAndContracts({
        classification: {
          component: "orders-api",
          path: ".",
          archetype: "service",
          source: "structural",
          exempt: null,
          requiresServiceGates: true,
          signals: ["postgresql"],
          backingStores: ["postgres"],
          externalApis: [],
          settleBy: null,
        },
        tree: dir,
        files: ["package.json", "package-lock.json", "migrations/001_init.sql", "scripts/migrate.js"],
        migrationCommand: migCmd,
        runMigration: async () => ({ exitCode: 0, output: "applied", durationMs: 10, timedOut: false }),
      });
      assert.equal(report.outcome, "pass", report.summary);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("declaredScriptEscape allows /opt and /usr/local tool installs and heredoc bodies, while catching git -C, --prefix, and live checkout ancestors", () => {
    const liveParent = makeTempDir("live-parent");
    const liveRepo = join(liveParent, "app");
    const replayWork = makeTempDir("replay-r2");
    try {
      mkdirSync(liveRepo, { recursive: true });
      writeTree(replayWork, {
        ".cursor/setup.sh": [
          "#!/usr/bin/env bash",
          "cd /opt/protoc && make install",
          "cd /usr/local/src && true",
          "bash /usr/local/bin/bootstrap.sh",
          "cat <<EOF > /tmp/note.txt",
          `cd ${liveRepo}`,
          "EOF",
        ].join("\n"),
      });
      const makeInstallCmd = (command: string): ContractCommand => ({
        id: "cmd-repo-install",
        kind: "install",
        component: "*",
        cwd: ".",
        command,
        source: ".cursor/environment.json install",
        reason: "declared install",
        timeoutSec: 60,
      });

      assert.equal(declaredScriptEscape(replayWork, makeInstallCmd("bash .cursor/setup.sh"), liveRepo, { where: "disposable_vm" }), null);
      assert.equal(declaredScriptEscape(replayWork, makeInstallCmd("bash .cursor/setup.sh"), liveRepo, { where: "host" }), null);
      assert.equal(declaredScriptEscape(replayWork, makeInstallCmd("cd /srv/tools && make"), liveRepo, { where: "disposable_vm" }), null);

      assert.ok(declaredScriptEscape(replayWork, makeInstallCmd(`git -C ${liveRepo} pull`), liveRepo, { where: "disposable_vm" }));
      assert.ok(declaredScriptEscape(replayWork, makeInstallCmd(`npm --prefix ${liveRepo} ci`), liveRepo, { where: "disposable_vm" }));
      assert.ok(declaredScriptEscape(replayWork, makeInstallCmd(`npm --prefix=${liveRepo} ci`), liveRepo, { where: "host" }));
      assert.ok(declaredScriptEscape(replayWork, makeInstallCmd(`cd ${liveParent} && ls`), liveRepo, { where: "disposable_vm" }));
    } finally {
      rmSync(liveParent, { recursive: true, force: true });
      rmSync(replayWork, { recursive: true, force: true });
    }
  });

  test("declaredInstallMissingArtifacts honors XDG_CACHE_HOME poetry virtualenvs and system-installed Python packages", () => {
    const replayWork = makeTempDir("py-artifacts");
    const homeDir = makeTempDir("py-home");
    try {
      writeTree(replayWork, {
        "services/poetry-api/pyproject.toml": '[project]\nname = "poetry-api"\ndependencies = ["nonexistent-pkg-9999>=1.0"]\n',
        "services/sys-api/requirements.txt": "pip\n",
      });
      mkdirSync(join(homeDir, "cache", "pypoetry", "virtualenvs", "poetry-api-py312"), { recursive: true });
      const profile: Profile = {
        repoType: "monorepo",
        packageManager: null,
        manifests: ["services/poetry-api/pyproject.toml", "services/sys-api/requirements.txt"],
        lockfiles: [],
        ciFiles: [],
        instructionFiles: [],
        toolchain: { pinned: false, files: [], missing: [] },
        environmentJson: { path: ".cursor/environment.json", install: "poetry install && pip install -r requirements.txt" },
        components: [
          { id: "poetry-api", path: "services/poetry-api", language: "py", manifest: "services/poetry-api/pyproject.toml", assessed: true, changes: 5, changeShare: 0.5, scripts: {} },
          { id: "sys-api", path: "services/sys-api", language: "py", manifest: "services/sys-api/requirements.txt", assessed: true, changes: 5, changeShare: 0.5, scripts: {} },
        ],
        satellites: [],
        historyDays: 90,
        totalChanges: 10,
      };
      const cmd: ContractCommand = {
        id: "cmd-repo-install",
        kind: "install",
        component: "*",
        cwd: ".",
        command: "poetry install && pip install -r requirements.txt",
        source: ".cursor/environment.json install",
        reason: "declared",
        timeoutSec: 60,
      };
      const ex = { ...fakeExecutor(replayWork), homeDir };
      assert.equal(declaredInstallMissingArtifacts(ex, cmd, profile, new Set(["poetry-api"]), new Set()), null);
      // Without homeDir poetry cache, system-installed `pip` in sys-api still counts as installed.
      assert.equal(declaredInstallMissingArtifacts(fakeExecutor(replayWork), cmd, profile, new Set(["sys-api"]), new Set()), null);
    } finally {
      rmSync(replayWork, { recursive: true, force: true });
      rmSync(homeDir, { recursive: true, force: true });
    }
  });

  test("diagnose does not let warning: <tool> not installed override TS/compiler errors", () => {
    const out = [
      "warning: fsevents not installed",
      "src/a.ts(3,1): error TS2304: Cannot find name 'x'.",
    ].join("\n");
    const d = diagnose(out, false, "build");
    assert.equal(d.cause, "compile");

    const warnOnly = [
      "warning: optional-cli not installed",
      "Error: schema validation failed",
    ].join("\n");
    const d2 = diagnose(warnOnly, false, "build");
    assert.notEqual(d2.cause, "missing_tool");
  });
});
