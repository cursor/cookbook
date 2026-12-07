import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { SUDO_REFUSED, copyWorkTree, hostExecutor, newBudget, runContract, vmExecutor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { SUDO_SHIM_MARK, disposeHome, runCommand, scrubbedEnv } from "../skill/agent-readiness/scripts/lib/run.ts";
import type { ContractCommand } from "../skill/agent-readiness/scripts/lib/types.ts";
import { isShallow } from "../skill/agent-readiness/scripts/lib/util.ts";
import { exportTree, isPartialClone } from "../skill/agent-readiness/scripts/lib/workspace.ts";

function makeTempDir(prefix = "cloud-parity-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  ).trim();
}

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

describe("exportTree Cloud Agent checkout parity", () => {
  test("preserves full history, tags, local branches, bounded origin/* refs, and named branch without leaking secrets or dirty files", () => {
    const root = makeTempDir();
    try {
      const src = join(root, "src");
      mkdirSync(src);
      git(src, "init", "-q", "-b", "main");
      writeFiles(src, { "config.json": '{"v":1}\n', "README.md": "hello\n" });
      git(src, "add", ".");
      git(src, "commit", "-q", "-m", "initial");
      const c1 = git(src, "rev-parse", "HEAD");
      git(src, "tag", "v1.0.0");

      writeFiles(src, { "config.json": '{"v":2}\n' });
      git(src, "add", ".");
      git(src, "commit", "-q", "-m", "second");
      const c2 = git(src, "rev-parse", "HEAD");
      git(src, "update-ref", "refs/remotes/origin/main", c2);
      git(src, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");

      git(src, "checkout", "-q", "-b", "feature/parity");
      writeFiles(src, { "config.json": '{"v":3}\n' });
      git(src, "add", ".");
      git(src, "commit", "-q", "-m", "third");
      const c3 = git(src, "rev-parse", "HEAD");
      git(src, "update-ref", "refs/remotes/origin/unrelated-stale", c1);

      // Add a token-bearing remote URL, custom hook, untracked .env, and dirty edit in source.
      const hookDir = join(root, "hooks");
      mkdirSync(hookDir);
      const hookMarker = join(root, "hook-ran");
      writeFileSync(join(hookDir, "post-checkout"), `#!/bin/sh\ntouch '${hookMarker}'\n`);
      chmodSync(join(hookDir, "post-checkout"), 0o755);
      git(src, "config", "core.hooksPath", hookDir);
      git(src, "remote", "add", "origin", "https://x-access-token:TOP_SECRET_TOKEN@github.com/example/repo.git");
      writeFileSync(join(src, ".env"), "API_SECRET=do-not-copy\n");
      writeFileSync(join(src, "config.json"), '{"v":999,"dirty":true}\n');

      const dest = join(root, "dest");
      const info = exportTree(src, c3, dest);

      assert.equal(info.git, true);
      assert.equal(isShallow(dest), false);
      assert.equal(git(dest, "rev-parse", "HEAD"), c3);
      assert.equal(git(dest, "rev-list", "--count", "HEAD"), "3");
      assert.equal(git(dest, "show", `${c1}:config.json`), '{"v":1}');
      assert.equal(git(dest, "describe", "--tags", "--abbrev=0"), "v1.0.0");
      assert.equal(git(dest, "merge-base", "origin/main", "HEAD"), c2);
      assert.equal(git(dest, "rev-parse", "--abbrev-ref", "HEAD"), "feature/parity");
      assert.equal(git(dest, "rev-parse", "refs/heads/main"), c2);
      assert.equal(git(dest, "symbolic-ref", "refs/remotes/origin/HEAD"), "refs/remotes/origin/main");

      // Unrelated remote tracking refs are not blindly pulled.
      assert.throws(() => git(dest, "rev-parse", "--verify", "refs/remotes/origin/unrelated-stale"));
      assert.throws(() => git(dest, "rev-parse", "--verify", "refs/heads/__readiness_init__"));

      // Strict isolation invariants.
      assert.equal(existsSync(join(dest, ".env")), false);
      assert.equal(readFileSync(join(dest, "config.json"), "utf8"), '{"v":3}\n');
      assert.equal(git(dest, "status", "--porcelain"), "");
      assert.equal(existsSync(hookMarker), false);
      assert.equal(existsSync(join(dest, ".git", "objects", "info", "alternates")), false);
      const destCfg = readFileSync(join(dest, ".git", "config"), "utf8");
      assert.equal(destCfg.includes("TOP_SECRET_TOKEN"), false);
      assert.equal(destCfg.includes("[remote"), false);

      // Exporting an older commit detaches HEAD at that commit instead of checking out the branch tip.
      const olderDest = join(root, "older");
      exportTree(src, c1, olderDest);
      assert.equal(git(olderDest, "rev-parse", "HEAD"), c1);
      assert.equal(git(olderDest, "rev-parse", "--abbrev-ref", "HEAD"), "HEAD");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("preserves shallow boundary cleanly for --depth 1 and --depth 2 source repos via --update-shallow", () => {
    const root = makeTempDir();
    try {
      const origin = join(root, "origin");
      mkdirSync(origin);
      git(origin, "init", "-q", "-b", "main");
      for (let i = 1; i <= 4; i++) {
        writeFiles(origin, { "file.txt": `v${i}\n` });
        git(origin, "add", ".");
        git(origin, "commit", "-q", "-m", `c${i}`);
      }

      for (const depth of [1, 2]) {
        const shallowSrc = join(root, `shallow-${depth}`);
        execFileSync("git", ["clone", "-q", "--depth", String(depth), `file://${origin}`, shallowSrc]);
        const headSha = git(shallowSrc, "rev-parse", "HEAD");
        const dest = join(root, `dest-${depth}`);
        const info = exportTree(shallowSrc, headSha, dest);

        assert.equal(info.git, true);
        assert.equal(isShallow(dest), true);
        assert.equal(git(dest, "rev-parse", "HEAD"), headSha);
        assert.equal(git(dest, "rev-list", "--count", "HEAD"), String(depth));
        assert.equal(readFileSync(join(dest, "file.txt"), "utf8"), "v4\n");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("keeps --depth 1 for blobless partial clones (remote.*.promisor=true)", () => {
    const root = makeTempDir();
    try {
      const src = join(root, "partial");
      mkdirSync(src);
      git(src, "init", "-q", "-b", "main");
      writeFiles(src, { "a.txt": "v1\n" });
      git(src, "add", ".");
      git(src, "commit", "-q", "-m", "c1");
      writeFiles(src, { "a.txt": "v2\n" });
      git(src, "add", ".");
      git(src, "commit", "-q", "-m", "c2");
      git(src, "config", "remote.origin.promisor", "true");

      assert.equal(isPartialClone(src), true);
      const headSha = git(src, "rev-parse", "HEAD");
      const dest = join(root, "dest");
      const info = exportTree(src, headSha, dest);

      assert.equal(info.git, true);
      assert.equal(isShallow(dest), true);
      assert.equal(git(dest, "rev-list", "--count", "HEAD"), "1");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("copyWorkTree hardlinks immutable .git/objects/pack/* on the same filesystem while isolating work files", () => {
    const root = makeTempDir();
    try {
      const src = join(root, "src");
      mkdirSync(src);
      git(src, "init", "-q", "-b", "main");
      writeFiles(src, { "index.js": "export const x = 1;\n" });
      git(src, "add", ".");
      git(src, "commit", "-q", "-m", "c1");
      git(src, "repack", "-adq");

      const packDir = join(src, ".git", "objects", "pack");
      const packs = readdirSync(packDir).filter((f) => f.endsWith(".pack"));
      assert.ok(packs.length >= 1, "expected at least one packfile");

      const copy = join(root, "copy");
      copyWorkTree(src, copy);

      const srcStat = statSync(join(packDir, packs[0]));
      const copyStat = statSync(join(copy, ".git", "objects", "pack", packs[0]));
      assert.equal(copyStat.ino, srcStat.ino, "packfile should be hardlinked on the same filesystem");

      writeFileSync(join(copy, "index.js"), "export const x = 2;\n");
      assert.equal(readFileSync(join(src, "index.js"), "utf8"), "export const x = 1;\n", "work files remain independent");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("run.ts & vmExecutor Cursor Cloud Agent VM parity", () => {
  test("scrubbedEnv preserves preinstalled pnpm/yarn on PATH and shims to corepack only when missing", () => {
    const root = makeTempDir();
    try {
      const binWithAll = join(root, "bin-all");
      mkdirSync(binWithAll);
      for (const name of ["pnpm", "yarn", "corepack"]) {
        const p = join(binWithAll, name);
        writeFileSync(p, "#!/usr/bin/env bash\necho preinstalled\n");
        chmodSync(p, 0o755);
      }

      const envPresent = scrubbedEnv({ pathEnv: binWithAll });
      try {
        assert.equal(existsSync(join(envPresent.HOME, "bin", "pnpm")), false, "preinstalled pnpm must not be shadowed");
        assert.equal(existsSync(join(envPresent.HOME, "bin", "yarn")), false, "preinstalled yarn must not be shadowed");
      } finally {
        disposeHome(envPresent);
      }

      const binCorepackOnly = join(root, "bin-corepack");
      mkdirSync(binCorepackOnly);
      const cp = join(binCorepackOnly, "corepack");
      writeFileSync(cp, "#!/usr/bin/env bash\necho corepack\n");
      chmodSync(cp, 0o755);

      const envMissing = scrubbedEnv({ pathEnv: binCorepackOnly });
      try {
        assert.equal(existsSync(join(envMissing.HOME, "bin", "pnpm")), true, "missing pnpm falls back to corepack shim");
        assert.equal(existsSync(join(envMissing.HOME, "bin", "yarn")), true, "missing yarn falls back to corepack shim");
      } finally {
        disposeHome(envMissing);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("allowSudo skips sudo stubbing/refusal on disposable Cloud Agent VMs while keeping non-disposable hosts protected", async () => {
    const root = makeTempDir();
    try {
      const fakeBin = join(root, "fake-bin");
      mkdirSync(fakeBin);
      const fakeSudo = join(fakeBin, "sudo");
      writeFileSync(fakeSudo, '#!/usr/bin/env bash\necho "fake-sudo:$*"\n');
      chmodSync(fakeSudo, 0o755);
      const testPath = `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`;

      // Non-disposable host (default allowSudo: false): sudo stubbed and refused with exit 126.
      const hostEnv = scrubbedEnv({ pathEnv: testPath });
      try {
        assert.equal(existsSync(join(hostEnv.HOME, "bin", "sudo")), true);
        const blocked = await runCommand("sudo echo hi", root, hostEnv, 10);
        assert.equal(blocked.exitCode, 126);
        assert.ok(blocked.output.includes(SUDO_SHIM_MARK));
      } finally {
        disposeHome(hostEnv);
      }

      // Auto-detected disposable Cloud Agent VM (allowSudo: true): no sudo stub and command runs.
      const vmEnv = scrubbedEnv({ allowSudo: true, pathEnv: testPath });
      try {
        assert.equal(existsSync(join(vmEnv.HOME, "bin", "sudo")), false);
        const ran = await runCommand("sudo echo hi", root, vmEnv, 10);
        assert.equal(ran.exitCode, 0, ran.output);
        assert.match(ran.output, /fake-sudo:echo hi/);
      } finally {
        disposeHome(vmEnv);
      }

      // Contract execution: hostExecutor refuses sudo; vmExecutor with allowSudo allows it.
      const sudoCmd: ContractCommand = {
        id: "start:app",
        kind: "start",
        component: "app",
        cwd: ".",
        command: "sudo echo ready",
        source: ".cursor/environment.json",
        reason: "start command",
        tier: "environment",
        confidence: "declared",
        timeoutSec: 10,
      };
      const hostEx = hostExecutor(root, [], false, "fresh_copy", true);
      try {
        const res = await runContract(hostEx, [sudoCmd], { components: new Set(["app"]), budget: newBudget(5, 10), registryValues: [] });
        assert.equal(res[0].status, "not_run");
        assert.equal(res[0].note, SUDO_REFUSED);
      } finally {
        hostEx.close();
      }

      const cloudVmEx = vmExecutor(root, [], false, true, {
        allowSudo: true,
        checkMetadataEgress: async () => ({ ok: true, checked: true, reachableIps: [], blockedIps: [], blocked_by: null, detail: "blocked" }),
      });
      try {
        assert.equal(cloudVmEx.allowSudo, true);
        const res = await runContract(cloudVmEx, [{ ...sudoCmd, env: { PATH: testPath } }], { components: new Set(["app"]), budget: newBudget(5, 10), registryValues: [] });
        assert.equal(res[0].status, "pass", res[0].outcome?.output ?? res[0].note);
        assert.match(res[0].outcome?.output ?? "", /fake-sudo:echo ready/);
      } finally {
        cloudVmEx.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
