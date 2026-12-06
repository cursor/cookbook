import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { cleanupLeftovers } from "../skill/agent-readiness/scripts/lib/cleanup.ts";
import { hostExecutor, newBudget, openWithMountRetry, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor, Executors } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { OWNER_FILE, isDeadProcessState, isProcessAlive, killProcessTree, removeOrphanedTempDirs, removeTree, runTeardown, tempDir, verifyZeroOrphans } from "../skill/agent-readiness/scripts/lib/teardown.ts";
import type { ContractCommand } from "../skill/agent-readiness/scripts/lib/types.ts";
import { paths } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { readiness } from "../support/tools/fixture.ts";
import { makeAudit } from "./helpers.ts";

function makeBase(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeGitRepo(files: Record<string, string>): string {
  const dir = makeBase("readiness-test-repo-");
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "commit", "-q", "-m", "initial"], { cwd: dir });
  return dir;
}

// Populates a directory with nested 0555/0000 directories and 0444 files, matching Go's module cache layout.
function populateReadOnlyTree(root: string): void {
  const deep = join(root, "go", "pkg", "mod", "example.com", "mod@v1.2.3", "sub");
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, "lib.go"), "package sub\n");
  chmodSync(join(deep, "lib.go"), 0o444);
  for (const d of [
    deep,
    join(root, "go", "pkg", "mod", "example.com", "mod@v1.2.3"),
    join(root, "go", "pkg", "mod", "example.com"),
    join(root, "go", "pkg", "mod"),
    join(root, "go", "pkg"),
  ]) {
    chmodSync(d, 0o555);
  }
  const locked = join(root, "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "data.txt"), "secret\n");
  chmodSync(join(locked, "data.txt"), 0o444);
  chmodSync(locked, 0o000);
}

describe("resilient temp-tree cleanup and teardown", () => {
  test("removes nested 0555/0000 directories and 0444 files inside readiness-* temp trees without EACCES", () => {
    const base = makeBase("cleanup-ro-");
    try {
      const t = tempDir("readiness-home-", base);
      populateReadOnlyTree(t.path);
      assert.doesNotThrow(() => t.dispose());
      assert.equal(existsSync(t.path), false);
      assert.deepEqual(readdirSync(base), []);

      // Process-exit / signal teardown also removes read-only temp trees cleanly.
      const onExit = tempDir("readiness-replay-", base);
      populateReadOnlyTree(onExit.path);
      assert.doesNotThrow(() => runTeardown());
      assert.equal(existsSync(onExit.path), false);
      assert.deepEqual(readdirSync(base), []);

      // Orphan reaping also removes read-only temp trees left by dead processes.
      const deadPid = Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
      const orphan = join(base, "readiness-replay-orphan");
      mkdirSync(orphan);
      writeFileSync(join(orphan, OWNER_FILE), JSON.stringify({ pid: deadPid, host: hostname() }));
      populateReadOnlyTree(orphan);
      assert.deepEqual(removeOrphanedTempDirs(base), [`temp folder ${orphan}`]);
      assert.equal(existsSync(orphan), false);

      // `cleanupLeftovers` removes aged read-only temp dirs marked as audit-owned.
      const repo = makeGitRepo({ "package.json": JSON.stringify({ name: "app" }) });
      const prevTmp = process.env.TMPDIR;
      try {
        process.env.TMPDIR = base;
        const aged = tempDir("readiness-home-", base);
        aged.keep();
        populateReadOnlyTree(aged.path);
        const past = new Date(Date.now() - 6 * 3600e3);
        utimesSync(aged.path, past, past);
        const removed = cleanupLeftovers(paths(repo));
        assert.ok(removed.includes(`temp folder ${aged.path}`), JSON.stringify(removed));
        assert.equal(existsSync(aged.path), false);
      } finally {
        if (prevTmp === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = prevTmp;
        removeTree(repo);
      }
    } finally {
      removeTree(base);
    }
  });

  test("unlinks symlinks inside a temp tree safely without chmodding symlink targets outside the tree", () => {
    const outside = makeBase("cleanup-outside-");
    const base = makeBase("cleanup-links-");
    try {
      const outsideDir = join(outside, "ext-ro-dir");
      mkdirSync(outsideDir);
      const outsideInner = join(outsideDir, "keep.txt");
      writeFileSync(outsideInner, "keep me\n");
      chmodSync(outsideInner, 0o444);
      chmodSync(outsideDir, 0o555);

      const outsideFile = join(outside, "ext-ro-file.txt");
      writeFileSync(outsideFile, "untouched\n");
      chmodSync(outsideFile, 0o444);

      const t = tempDir("readiness-replay-", base);
      const ro = join(t.path, "ro", "nested");
      mkdirSync(ro, { recursive: true });
      writeFileSync(join(ro, "local.txt"), "local\n");
      chmodSync(join(ro, "local.txt"), 0o444);
      symlinkSync(outsideDir, join(ro, "dir-link"));
      symlinkSync(outsideFile, join(ro, "file-link"));
      symlinkSync(join(outside, "nonexistent-target"), join(ro, "dangling-link"));
      chmodSync(ro, 0o555);
      chmodSync(join(t.path, "ro"), 0o555);

      assert.doesNotThrow(() => t.dispose());
      assert.equal(existsSync(t.path), false, "temp tree and symlinks inside it are removed");
      assert.equal(existsSync(outsideDir), true, "external directory target still exists");
      assert.equal(existsSync(outsideInner), true, "file inside external directory target still exists");
      assert.equal(existsSync(outsideFile), true, "external file target still exists");
      assert.equal(statSync(outsideDir).mode & 0o777, 0o555, "external directory mode was not chmodded");
      assert.equal(statSync(outsideInner).mode & 0o777, 0o444, "file inside external directory was not chmodded");
      assert.equal(statSync(outsideFile).mode & 0o777, 0o444, "external file mode was not chmodded");

      // Direct symlink target passed to removeTree is unlinked without touching its target.
      const directLink = join(base, "direct-link");
      symlinkSync(outsideDir, directLink);
      assert.doesNotThrow(() => removeTree(directLink));
      assert.throws(() => lstatSync(directLink));
      assert.equal(statSync(outsideDir).mode & 0o777, 0o555);
    } finally {
      removeTree(base);
      removeTree(outside);
    }
  });

  test("host-mode audit removes read-only caches in HOME and work tree and completes sealing", () => {
    const tmp = makeBase("audit-ro-tmp-");
    const repo = makeGitRepo({
      ".nvmrc": "22\n",
      "package-lock.json": JSON.stringify({ name: "ro-app", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "ro-app", version: "1.0.0" } } }),
      "package.json": JSON.stringify({
        name: "ro-app",
        version: "1.0.0",
        scripts: {
          test: "node make-ro.mjs",
        },
      }),
      "make-ro.mjs": [
        "import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "const modDir = join(process.env.HOME, 'go', 'pkg', 'mod', 'example.com', 'dep@v1.0.0');",
        "mkdirSync(modDir, { recursive: true });",
        "writeFileSync(join(modDir, 'dep.go'), 'package dep\\n');",
        "chmodSync(join(modDir, 'dep.go'), 0o444);",
        "chmodSync(modDir, 0o555);",
        "chmodSync(join(process.env.HOME, 'go', 'pkg', 'mod', 'example.com'), 0o555);",
        "chmodSync(join(process.env.HOME, 'go', 'pkg', 'mod'), 0o555);",
        "const localCache = join(process.cwd(), '.ro-cache', 'v1');",
        "mkdirSync(localCache, { recursive: true });",
        "writeFileSync(join(localCache, 'art.txt'), 'ok\\n');",
        "chmodSync(join(localCache, 'art.txt'), 0o444);",
        "chmodSync(localCache, 0o555);",
        "chmodSync(join(process.cwd(), '.ro-cache'), 0o555);",
        "console.log('1 passing');",
      ].join("\n"),
    });
    try {
      const r = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none", "--allow-host", "--no-mutants"], { TMPDIR: tmp });
      assert.equal(r.code, 0, r.out);
      assert.equal(existsSync(join(repo, ".agent-readiness/latest/report.json")), true, "report sealed");
      assert.equal(existsSync(join(repo, ".agent-readiness/latest/report.md")), true, "markdown report written");
      assert.equal(readiness(repo, ["verify-seal"], { TMPDIR: tmp }).code, 0, "seal verifies cleanly");
      assert.deepEqual(readdirSync(tmp).filter((n) => n.startsWith("readiness-")), [], "no readiness-* temp dirs left in TMPDIR");
    } finally {
      removeTree(repo);
      removeTree(tmp);
    }
  });

  test("time-budget expiry with read-only caches still cleans up all readiness-* temp dirs and completes sealing", () => {
    const tmp = makeBase("audit-budget-ro-tmp-");
    const repo = makeGitRepo({
      ".nvmrc": "22\n",
      "package-lock.json": JSON.stringify({ name: "slow-ro-app", version: "1.0.0", lockfileVersion: 3, packages: { "": { name: "slow-ro-app", version: "1.0.0" } } }),
      "package.json": JSON.stringify({
        name: "slow-ro-app",
        version: "1.0.0",
        scripts: {
          test: "node slow-ro.mjs",
        },
      }),
      "slow-ro.mjs": [
        "import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';",
        "import { join } from 'node:path';",
        "const modDir = join(process.env.HOME, 'go', 'pkg', 'mod', 'example.com', 'slow@v0.1.0');",
        "mkdirSync(modDir, { recursive: true });",
        "writeFileSync(join(modDir, 'mod.go'), 'package slow\\n');",
        "chmodSync(join(modDir, 'mod.go'), 0o444);",
        "chmodSync(modDir, 0o555);",
        "chmodSync(join(process.env.HOME, 'go', 'pkg', 'mod', 'example.com'), 0o555);",
        "chmodSync(join(process.env.HOME, 'go', 'pkg', 'mod'), 0o555);",
        "const localCache = join(process.cwd(), '.ro-cache', 'v1');",
        "mkdirSync(localCache, { recursive: true });",
        "writeFileSync(join(localCache, 'a.txt'), 'a\\n');",
        "chmodSync(join(localCache, 'a.txt'), 0o444);",
        "chmodSync(localCache, 0o555);",
        "setTimeout(() => {}, 60000);",
      ].join("\n"),
    });
    try {
      const r = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none", "--allow-host", "--no-mutants", "--budget-total", "0.03"], { TMPDIR: tmp });
      assert.equal(r.code, 0, r.out);
      assert.equal(existsSync(join(repo, ".agent-readiness/latest/report.json")), true, "sealing was not aborted on budget expiry");
      const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
      const audit = JSON.parse(readFileSync(join(repo, ".agent-readiness/history/audits", report.audit.id, "audit.json"), "utf8"));
      assert.ok(audit.evidence.some((e: { blocked?: string }) => typeof e.blocked === "string" && e.blocked.includes("time budget")), "budget expiry was recorded");
      assert.equal(readiness(repo, ["verify-seal"], { TMPDIR: tmp }).code, 0, "seal verifies cleanly");
      assert.deepEqual(readdirSync(tmp).filter((n) => n.startsWith("readiness-")), [], "no readiness-* temp dirs left in TMPDIR after budget expiry");
    } finally {
      removeTree(repo);
      removeTree(tmp);
    }
  });

  test("teardown error paths still dispose scratch temp dirs and post-run scanning survives unreadable files", async () => {
    const base1 = makeBase("mount-retry-1-");
    const base2 = makeBase("mount-retry-2-");
    const tree = makeBase("mount-retry-tree-");
    const copy = makeBase("post-run-copy-");
    try {
      writeFileSync(join(tree, "index.js"), "export const x = 1;\n");
      writeFileSync(join(copy, "index.js"), "export const x = 1;\n");

      // If an executor's close() throws during openWithMountRetry, scratch is still disposed cleanly.
      const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
      let calls = 0;
      const stubEx = (root: string, throwOnClose: boolean): Executor => ({
        where: "container",
        strength: "clean_replay",
        image: "node:22-bookworm",
        imageSource: "audit",
        root,
        exec: async () => ({ exitCode: 0, timedOut: false, durationMs: 1, output: "" }),
        offline: () => true,
        networkOff: null,
        close: () => {
          if (throwOnClose) throw Object.assign(new Error("EACCES: simulated close failure"), { code: "EACCES" });
        },
      });
      const opened = await openWithMountRetry(
        audit,
        tree,
        () => {},
        async (copyDir): Promise<Executors> => {
          calls++;
          if (calls === 1) {
            populateReadOnlyTree(copyDir);
            audit.environment.proofEnv = { kind: "container", id: "docker:node:22-bookworm", imageSource: "audit", network: null, canary: { ok: false, checks: [{ id: "mount_visible", ok: false, detail: "empty" }] }, proves: false };
            const ex = stubEx(copyDir, true);
            return { groups: [{ ex, components: ["app"], repoWide: true }], forComponent: () => ex, repo: ex, close: () => ex.close() };
          }
          audit.environment.proofEnv = { kind: "container", id: "docker:node:22-bookworm", imageSource: "audit", network: null, canary: { ok: true, checks: [{ id: "mount_visible", ok: true, detail: "ok" }] }, proves: true };
          const ex = stubEx(copyDir, false);
          return { groups: [{ ex, components: ["app"], repoWide: true }], forComponent: () => ex, repo: ex, close: () => ex.close() };
        },
        [base1, base2],
      );
      assert.equal(calls, 2);
      assert.deepEqual(readdirSync(base1), [], "first scratch dir was disposed despite close() throwing EACCES");
      opened.exs.close();
      opened.scratch.dispose();
      assert.deepEqual(readdirSync(base2), [], "second scratch dir was disposed cleanly");

      // Post-run lint snapshot/rewritten/restore does not throw EACCES if a command makes files unreadable or read-only.
      const ex = hostExecutor(copy, [], false, "fresh_copy", true);
      try {
        const lintCmd: ContractCommand = {
          id: "lint-app",
          kind: "lint",
          component: "app",
          cwd: ".",
          command: `node -e "const fs = require('fs'); fs.writeFileSync('index.js', 'changed'); fs.chmodSync('index.js', 0o000); fs.mkdirSync('ro', { recursive: true }); fs.chmodSync('ro', 0o000);"`,
          source: "readiness",
          reason: "lint",
          timeoutSec: 30,
        };
        const [res] = await runContract(ex, [lintCmd], { components: new Set(["app"]), budget: newBudget(5, 5), registryValues: [], tree });
        assert.equal(res.status, "fail");
        assert.equal(readFileSync(join(copy, "index.js"), "utf8"), "export const x = 1;\n", "unreadable rewritten file was restored cleanly");
      } finally {
        ex.close();
      }
    } finally {
      removeTree(base1);
      removeTree(base2);
      removeTree(tree);
      removeTree(copy);
    }
  });

  test("killProcessTree and verifyZeroOrphans terminate background services and verify zero remaining orphans", () => {
    const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { detached: true, stdio: "ignore" });
    assert.ok(child.pid && child.pid > 0);
    assert.equal(isProcessAlive(child.pid), true);
    const before = verifyZeroOrphans([{ pid: child.pid, pgid: child.pid, label: "bg-service" }]);
    assert.equal(before.clean, false);
    assert.equal(before.orphans.length, 1);

    const killed = killProcessTree(child.pid, 1500, child.pid);
    assert.equal(killed.killed, true);
    assert.equal(killed.stillAlive, false);

    const after = verifyZeroOrphans([{ pid: child.pid, pgid: child.pid, label: "bg-service" }]);
    assert.equal(after.clean, true);
    assert.deepEqual(after.orphans, []);

    const withContainerOrphan = verifyZeroOrphans([], () => ["network readiness-net-orphan"]);
    assert.equal(withContainerOrphan.clean, false);
    assert.deepEqual(withContainerOrphan.orphans, ["network readiness-net-orphan"]);

    for (const dead of ["Z", "Z+", "ZN", "X", "  Z  ", ""]) {
      assert.equal(isDeadProcessState(dead), true, `state ${JSON.stringify(dead)} counts as dead/zombie`);
    }
    for (const live of ["S", "R", "S+", "Ss", "U"]) {
      assert.equal(isDeadProcessState(live), false, `state ${JSON.stringify(live)} counts as alive`);
    }
  });
});
