import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { PROBE_SCHEMA, formatProbeReport, probeRepo } from "../skill/agent-readiness/scripts/lib/probe.ts";
import { SKILL, materialize, readiness } from "../support/tools/fixture.ts";

function makeTempGitRepo(
  files: Record<string, string>,
  commits?: { message: string; files: Record<string, string>; date?: string }[],
  initialDate?: string,
): string {
  const root = mkdtempSync(join(tmpdir(), "probe-test-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
  execFileSync("git", ["config", "user.name", "Contributor A"], { cwd: root });
  execFileSync("git", ["config", "user.email", "a@example.com"], { cwd: root });
  const writeFiles = (map: Record<string, string>) => {
    for (const [rel, text] of Object.entries(map)) {
      const full = join(root, rel);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, text, "utf8");
    }
  };
  const commitEnv = (date?: string) =>
    date ? { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } : process.env;
  writeFiles(files);
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["commit", "-q", "-m", "initial commit"], { cwd: root, env: commitEnv(initialDate) });
  for (const c of commits ?? []) {
    writeFiles(c.files);
    execFileSync("git", ["add", "-A"], { cwd: root });
    execFileSync("git", ["commit", "-q", "-m", c.message], { cwd: root, env: commitEnv(c.date) });
  }
  return root;
}

describe("readiness probe", () => {
  test("classifies a small clean single-component repo as full_repo without writing .agent-readiness/", () => {
    const repo = materialize("healthy-node");
    try {
      const started = Date.now();
      const res = readiness(repo, ["probe", "--json"], { SA_READINESS_RUNTIME: "none" });
      const elapsed = Date.now() - started;
      assert.equal(res.code, 0, res.out);
      assert.ok(elapsed < 5000, `probe CLI took ${elapsed}ms`);
      assert.equal(existsSync(join(repo, ".agent-readiness")), false, "probe must never create .agent-readiness/");

      const report = JSON.parse(res.out);
      assert.equal(report.schema, PROBE_SCHEMA);
      assert.equal(report.recommendation, "full_repo");
      assert.ok(report.repo.trackedFiles > 0);
      assert.ok(report.durationMs < 2000, `probeRepo took ${report.durationMs}ms`);
      assert.equal(report.envSignals.machine.dockerAvailable, false);
      assert.deepEqual(report.scopeCandidates, [], "single-component root repo emits no manifest-less scopeCandidates");
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });

  test("never writes cli.log or rewrites .git/index mtime (S1)", () => {
    const repo = materialize("healthy-node");
    try {
      mkdirSync(join(repo, ".agent-readiness"), { recursive: true });
      const tracked = join(repo, "package.json");
      const oldTime = new Date(Date.now() - 10_000);
      utimesSync(tracked, oldTime, oldTime);
      const indexPath = join(repo, ".git", "index");
      utimesSync(indexPath, oldTime, oldTime);
      const beforeMtime = statSync(indexPath).mtimeMs;

      const res = readiness(repo, ["probe"], { SA_READINESS_RUNTIME: "none" });
      assert.equal(res.code, 0, res.out);
      assert.match(res.out, /^Probe: /);
      assert.match(res.out, /Recommendation: full_repo/);
      assert.equal(existsSync(join(repo, ".agent-readiness", "cli.log")), false, "probe must never write cli.log");
      assert.equal(statSync(indexPath).mtimeMs, beforeMtime, "probe must not refresh or rewrite .git/index");
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });

  test("handles empty repo with no commits cleanly (N3)", () => {
    const root = mkdtempSync(join(tmpdir(), "probe-empty-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
      const report = probeRepo(root, { checkDocker: false });
      assert.equal(report.recommendation, "full_repo");
      assert.equal(report.repo.commit, null);
      assert.equal(report.repo.trackedFiles, 0);
      assert.ok(report.reasons.some((r) => /no commits yet/i.test(r)), report.reasons.join("; "));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("returns unknown and respects overall probe deadline across ls-tree fallback (B4, N11)", () => {
    const repo = makeTempGitRepo({
      "package.json": JSON.stringify({ name: "big" }),
      "apps/a/package.json": JSON.stringify({ name: "a" }),
      "apps/b/package.json": JSON.stringify({ name: "b" }),
    });
    const fakeBin = mkdtempSync(join(tmpdir(), "probe-slow-git-"));
    const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
    const shim = join(fakeBin, "git");
    writeFileSync(
      shim,
      `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "ls-files" ] || [ "$arg" = "ls-tree" ]; then\n    sleep 0.6\n    exit 124\n  fi\ndone\nexec ${JSON.stringify(realGit)} "$@"\n`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH ?? "";
    try {
      process.env.PATH = `${fakeBin}:${prevPath}`;
      const started = Date.now();
      const report = probeRepo(repo, { checkDocker: false, deadlineMs: 750, fileListTimeoutMs: 700 });
      const elapsed = Date.now() - started;
      assert.equal(report.recommendation, "unknown");
      assert.ok(report.reasons.some((r) => /could not list tracked files/i.test(r)), JSON.stringify(report.reasons));
      assert.ok(elapsed < 1600, `overall deadline must cap ls-tree fallback too; took ${elapsed}ms`);
    } finally {
      process.env.PATH = prevPath;
      rmSync(repo, { recursive: true, force: true });
      rmSync(fakeBin, { recursive: true, force: true });
    }
  });

  test("recommends --scope with ranked scopeCandidates on a multi-manifest monorepo", () => {
    const files: Record<string, string> = {
      "pnpm-workspace.yaml": "packages:\n  - 'apps/*'\n  - 'services/*'\n  - 'packages/*'\n",
      "package.json": JSON.stringify({ name: "acme-mono", private: true }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
    };
    for (let i = 1; i <= 12; i++) {
      const dir = i <= 4 ? `apps/app-${i}` : i <= 8 ? `services/svc-${i}` : `packages/pkg-${i}`;
      files[`${dir}/package.json`] = JSON.stringify({ name: `p-${i}` });
      files[`${dir}/index.ts`] = `export const v = ${i};\n`;
    }
    files["fixtures/sample/package.json"] = JSON.stringify({ name: "ignored-fixture" });

    const repo = makeTempGitRepo(files, [
      { message: "cursor/web-1: update app-1", files: { "apps/app-1/index.ts": "export const v = 10;\n", "apps/app-1/extra.ts": "export const x = 1;\n" } },
      { message: "feat: more app-1 work", files: { "apps/app-1/index.ts": "export const v = 11;\n" } },
      { message: "feat: svc-5 work", files: { "services/svc-5/index.ts": "export const v = 50;\n" } },
    ]);
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.schema, PROBE_SCHEMA);
      assert.equal(report.recommendation, "recommend_scope");
      assert.ok(report.reasons.some((r) => /manifests found/.test(r)), report.reasons.join("; "));
      assert.ok(report.scopeCandidates.length >= 2);
      assert.equal(report.scopeCandidates[0].path, "apps/app-1");
      assert.ok(report.scopeCandidates[0].changeShare > report.scopeCandidates[1].changeShare);
      assert.ok(report.scopeCandidates.every((c) => c.manifests >= 1));
      assert.ok(!report.scopeCandidates.some((c) => c.path.startsWith("fixtures")), "SKIP_SEGMENT folders must be excluded");
      assert.match(report.envSignals.agentPrHistory ?? "", /agent branch merge/);
      assert.ok(report.durationMs < 2000, `probeRepo took ${report.durationMs}ms`);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("expands src/* monorepo workspaces into individual candidates and detects nested component Dockerfiles", () => {
    const repo = makeTempGitRepo(
      {
        "package.json": JSON.stringify({ name: "mcp-servers", private: true, workspaces: ["src/*"] }),
        "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
        "src/filesystem/package.json": JSON.stringify({ name: "filesystem" }),
        "src/filesystem/index.ts": "export const fs = 1;\n",
        "src/everything/package.json": JSON.stringify({ name: "everything" }),
        "src/everything/Dockerfile": "FROM node:22-alpine\nCOPY . /app\n",
        "src/everything/index.ts": "export const ev = 1;\n",
        "src/git/pyproject.toml": '[project]\nname = "git"\n',
        "src/fetch/pyproject.toml": '[project]\nname = "fetch"\n',
        "src/memory/package.json": JSON.stringify({ name: "memory" }),
        "src/time/pyproject.toml": '[project]\nname = "time"\n',
        "src/sequentialthinking/package.json": JSON.stringify({ name: "sequentialthinking" }),
      },
      [
        { message: "feat: filesystem", files: { "src/filesystem/index.ts": "export const fs = 2;\n", "src/filesystem/a.ts": "export const a = 1;\n" } },
        { message: "feat: filesystem 2", files: { "src/filesystem/b.ts": "export const b = 2;\n" } },
        { message: "feat: everything", files: { "src/everything/index.ts": "export const ev = 2;\n" } },
      ],
    );
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "full_repo", "compact 7-package TS/Py repo aligns with scanAdvisory as full_repo");
      assert.equal(report.envSignals.hasDockerfile, true, "nested src/everything/Dockerfile must set hasDockerfile: true");
      const paths = report.scopeCandidates.map((c) => c.path);
      assert.ok(paths.includes("src/filesystem"), `expected expanded src/filesystem in ${JSON.stringify(paths)}`);
      assert.ok(paths.includes("src/everything"), `expected expanded src/everything in ${JSON.stringify(paths)}`);
      assert.ok(!paths.includes("src"), `src/* packages must not collapse into bare src: ${JSON.stringify(paths)}`);
      assert.equal(paths[0], "src/filesystem");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("aligns probe slow-toolchain budget trigger with scanAdvisory (2 JVM packages recommend_scope)", () => {
    const repo = makeTempGitRepo({
      "services/billing/pom.xml": "<project><artifactId>billing</artifactId></project>\n",
      "services/ledger/pom.xml": "<project><artifactId>ledger</artifactId></project>\n",
    });
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "recommend_scope");
      assert.ok(report.reasons.some((r) => /exceeds the 60-minute total budget/.test(r)), report.reasons.join("; "));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("ignores auxiliary CI coverage/docs helper installs like lcov so pure-JS repos stay full_repo", () => {
    const repo = makeTempGitRepo({
      "package.json": JSON.stringify({ name: "express-like", scripts: { test: "mocha" } }),
      "lib/app.js": "export const app = () => {};\n",
      ".github/workflows/ci.yml": [
        "name: ci",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: npm test",
        "  coverage:",
        "    needs: test",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: sudo apt-get -y install lcov",
      ].join("\n") + "\n",
      ".github/workflows/legacy.yml": [
        "name: legacy",
        "jobs:",
        "  test:",
        "    steps:",
        "      - run: sudo apt-get install -y jq curl lcov",
      ].join("\n") + "\n",
    });
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "full_repo");
      assert.deepEqual(report.envSignals.nativeDepHints, []);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("still flags genuine native OS build/test deps inside a CI test job", () => {
    const repo = makeTempGitRepo({
      "package.json": JSON.stringify({ name: "media-app", scripts: { test: "node --test" } }),
      ".github/workflows/ci.yml": [
        "name: ci",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: sudo apt-get install -y libpq-dev ffmpeg",
      ].join("\n") + "\n",
    });
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "env_setup_likely");
      assert.ok(report.envSignals.nativeDepHints.some((h) => h.includes(".github/workflows/ci.yml")));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("preserves non-ASCII manifest folders even when core.quotePath=true (S2)", () => {
    const repo = makeTempGitRepo(
      {
        "package.json": JSON.stringify({ name: "root", private: true }),
        "apps/café/package.json": JSON.stringify({ name: "cafe" }),
        "apps/naïve/package.json": JSON.stringify({ name: "naive" }),
        "apps/über/package.json": JSON.stringify({ name: "uber" }),
        "apps/日本/package.json": JSON.stringify({ name: "jp" }),
        "apps/with space/package.json": JSON.stringify({ name: "space" }),
      },
      [
        { message: "feat: cafe", files: { "apps/café/index.js": "export const a = 1;\n", "apps/café/extra.js": "export const b = 2;\n" } },
      ],
    );
    try {
      const res = readiness(repo, ["probe", "--json"], {
        SA_READINESS_RUNTIME: "none",
        GIT_CONFIG_COUNT: "1",
        GIT_CONFIG_KEY_0: "core.quotePath",
        GIT_CONFIG_VALUE_0: "true",
      });
      assert.equal(res.code, 0, res.out);
      const report = JSON.parse(res.out);
      const paths = report.scopeCandidates.map((c: { path: string }) => c.path);
      assert.ok(paths.includes("apps/café"), `missing apps/café in ${JSON.stringify(paths)}`);
      assert.ok(paths.includes("apps/日本"), `missing apps/日本 in ${JSON.stringify(paths)}`);
      assert.equal(paths[0], "apps/café");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("never recommends --scope for a 1-manifest >50k-file repo with native deps (B4)", () => {
    const root = mkdtempSync(join(tmpdir(), "probe-big1-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: root });
      execFileSync("git", ["config", "user.name", "Contributor A"], { cwd: root });
      execFileSync("git", ["config", "user.email", "a@example.com"], { cwd: root });
      writeFileSync(join(root, "package.json"), JSON.stringify({ name: "big-single", scripts: { test: "node --test" } }));
      writeFileSync(join(root, "Dockerfile"), "FROM node:22\nRUN apt-get update && apt-get install -y libpq-dev\n");
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, "src", "index.js"), "export const ok = true;\n");
      execFileSync("git", ["add", "-A"], { cwd: root });
      execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: root });
      const blob = execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: root, input: "x\n", encoding: "utf8" }).trim();
      const lines: string[] = [];
      for (let i = 0; i < 50_005; i++) lines.push(`100644 ${blob}\tpublic/f-${i}.txt`);
      execFileSync("git", ["update-index", "--index-info"], { cwd: root, input: lines.join("\n") + "\n" });

      const report = probeRepo(root, { checkDocker: false });
      assert.equal(report.recommendation, "env_setup_likely");
      assert.ok(report.repo.trackedFiles > 50_000);
      assert.deepEqual(report.scopeCandidates, [], "manifest-less public/ and src/ must not appear as scopeCandidates");
      assert.ok(report.reasons.some((r) => /single-component/.test(r)), report.reasons.join("; "));
      assert.ok(report.durationMs < 2000, `50k-file probe took ${report.durationMs}ms`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("collapses nested Terraform modules and includes root-app touches in changeShare denominator (S3, N12)", () => {
    const repo = makeTempGitRepo(
      {
        "package.json": JSON.stringify({ name: "web-app" }),
        "lib/index.ts": "export const app = true;\n",
        "infra/modules/ecs/main.tf": 'resource "null_resource" "ecs" {}\n',
        "infra/modules/iam/main.tf": 'resource "null_resource" "iam" {}\n',
        "infra/modules/rds/main.tf": 'resource "null_resource" "rds" {}\n',
        "infra/modules/vpc/main.tf": 'resource "null_resource" "vpc" {}\n',
        "infra/modules/s3/main.tf": 'resource "null_resource" "s3" {}\n',
      },
      [
        { message: "feat: app work 1", files: { "lib/index.ts": "export const app = 2;\n" } },
        { message: "feat: app work 2", files: { "lib/index.ts": "export const app = 3;\n" } },
        { message: "feat: app work 3", files: { "lib/index.ts": "export const app = 4;\n" } },
      ],
    );
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "full_repo");
      const infra = report.scopeCandidates.find((c) => c.path === "infra");
      assert.ok(infra, "expected infra candidate");
      assert.ok(infra.changeShare < 0.7, `N12: root-app touches must be in changeShare denominator; got ${infra.changeShare}`);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("skips UNAMBIGUOUS_SATELLITE_SEGMENT folders like examples/* so a library with 12 examples stays full_repo (S4)", () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "my-lib" }),
      "src/index.ts": "export const lib = 1;\n",
    };
    for (let i = 1; i <= 12; i++) {
      files[`examples/ex-${i}/package.json`] = JSON.stringify({ name: `ex-${i}` });
      files[`examples/ex-${i}/index.ts`] = `export const x = ${i};\n`;
    }
    const repo = makeTempGitRepo(files);
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "full_repo");
      assert.deepEqual(report.scopeCandidates, []);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("flags depth-1 shallow clones, but treats --shallow-since clones covering >90d as un-truncated (S5)", () => {
    const now = Date.now();
    const isoDaysAgo = (d: number) => new Date(now - d * 86_400_000).toISOString();
    const files: Record<string, string> = { "package.json": JSON.stringify({ name: "mono", private: true }) };
    for (let i = 1; i <= 12; i++) {
      files[`packages/p${i}/package.json`] = JSON.stringify({ name: `p${i}` });
      files[`packages/p${i}/index.js`] = `export const v = ${i};\n`;
    }
    const originRepo = makeTempGitRepo(
      files,
      [
        { message: "old base", files: { "packages/p2/index.js": "export const v = 20;\n" }, date: isoDaysAgo(130) },
        { message: "boundary", files: { "packages/p3/index.js": "export const v = 30;\n" }, date: isoDaysAgo(110) },
        { message: "recent p1 a", files: { "packages/p1/index.js": "export const v = 98;\n" }, date: isoDaysAgo(10) },
        { message: "recent p1 b", files: { "packages/p1/index.js": "export const v = 99;\n" }, date: isoDaysAgo(2) },
      ],
      isoDaysAgo(200),
    );
    const depth1Dir = mkdtempSync(join(tmpdir(), "probe-shallow-d1-"));
    const since120Dir = mkdtempSync(join(tmpdir(), "probe-shallow-since-"));
    try {
      execFileSync("git", ["clone", "-q", "--depth", "1", `file://${originRepo}`, depth1Dir]);
      const d1 = probeRepo(depth1Dir, { checkDocker: false });
      assert.equal(d1.repo.shallow, true);
      assert.equal(d1.recommendation, "recommend_scope");
      assert.ok(d1.reasons.some((r) => /--shallow-since="95 days ago"/.test(r)), d1.reasons.join("; "));
      assert.ok(d1.scopeCandidates.every((c) => c.changeShare === 0), JSON.stringify(d1.scopeCandidates));
      assert.match(formatProbeReport(d1), /activity unavailable \(shallow clone\)/);

      execFileSync("git", ["clone", "-q", '--shallow-since=120 days ago', `file://${originRepo}`, since120Dir]);
      assert.equal(
        execFileSync("git", ["rev-parse", "--is-shallow-repository"], { cwd: since120Dir, encoding: "utf8" }).trim(),
        "true",
        "git clone --shallow-since keeps .git/shallow present",
      );
      const s120 = probeRepo(since120Dir, { checkDocker: false });
      assert.equal(s120.repo.shallow, false, "shallow boundary older than 90d must not zero changeShare or warn");
      assert.ok(!s120.reasons.some((r) => /shallow clone/i.test(r)), s120.reasons.join("; "));
      assert.equal(s120.scopeCandidates[0].path, "packages/p1");
      assert.ok(s120.scopeCandidates[0].changeShare > 0);
    } finally {
      rmSync(originRepo, { recursive: true, force: true });
      rmSync(depth1Dir, { recursive: true, force: true });
      rmSync(since120Dir, { recursive: true, force: true });
    }
  });

  test("skips tracked symlinks pointing outside the repository (N2) and softens deploy-only Dockerfile wording (N5)", () => {
    const outside = mkdtempSync(join(tmpdir(), "probe-outside-"));
    const secretFile = join(outside, "ext.npmrc");
    writeFileSync(secretFile, "//npm.internal.example.com/:_authToken=SECRET\n");
    const repo = makeTempGitRepo({
      "package.json": JSON.stringify({ name: "deploy-dock" }),
      "Dockerfile": "FROM node:22-alpine\nCOPY . /app\nCMD [\"node\", \"index.js\"]\n",
      "src/index.js": "export const ok = true;\n",
    });
    try {
      symlinkSync(secretFile, join(repo, ".npmrc"));
      execFileSync("git", ["add", ".npmrc"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "add symlink"], { cwd: repo });

      const report = probeRepo(repo, { checkDocker: false });
      assert.deepEqual(report.envSignals.privateRegistryHints, [], "symlinked .npmrc must not be read");
      assert.equal(report.recommendation, "env_setup_likely");
      assert.ok(report.reasons.some((r) => /may only be for deployment/i.test(r)), report.reasons.join("; "));
    } finally {
      rmSync(outside, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("classifies a single-component native-dep and private-registry repo as env_setup_likely, never recommend_scope", () => {
    const repo = makeTempGitRepo({
      "package.json": JSON.stringify({ name: "single-app", scripts: { test: "node --test" } }),
      "Dockerfile": "FROM node:22-bookworm\nRUN apt-get update && apt-get install -y libpq-dev ffmpeg\n",
      ".npmrc": "@acme:registry=https://npm.internal.example.com/\n//npm.internal.example.com/:_authToken=${NPM_TOKEN}\n",
      "src/index.js": "export const ok = true;\n",
    });
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "env_setup_likely");
      assert.equal(report.envSignals.hasEnvironmentJson, false);
      assert.equal(report.envSignals.hasDockerfile, true);
      assert.ok(report.envSignals.nativeDepHints.some((h) => h.includes("Dockerfile")));
      assert.deepEqual(report.envSignals.privateRegistryHints, [".npmrc"]);
      assert.deepEqual(report.scopeCandidates, []);
      const text = formatProbeReport(report);
      assert.match(text, /Recommendation: env_setup_likely/);
      assert.doesNotMatch(text, /Scope candidates:/);
      assert.doesNotMatch(text, /[—–]|->|→/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("classifies a root Bazel or unsupported-stack majority repo as unsupported_majority", () => {
    const repo = makeTempGitRepo({
      "MODULE.bazel": 'module(name = "acme")\n',
      "BUILD.bazel": "# root\n",
      "ios/Package.swift": "// swift-tools-version: 5.9\n",
      "infra/main.tf": 'terraform { required_version = ">= 1.6" }\n',
    });
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "unsupported_majority");
      assert.equal(report.envSignals.bazel, true);
      assert.ok(report.envSignals.unsupportedStacks.includes("bazel"));
      assert.ok(report.envSignals.unsupportedStacks.some((s) => s.startsWith("swift")));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("recommends --scope when a multi-component repo has >= 25% unsupported sibling stacks", () => {
    const repo = makeTempGitRepo({
      "apps/web/package.json": JSON.stringify({ name: "web" }),
      "apps/api/pyproject.toml": '[project]\nname = "api"\n',
      "apps/ios/Package.swift": "// swift-tools-version: 5.9\n",
      "apps/infra/main.tf": 'resource "null_resource" "x" {}\n',
    });
    try {
      const report = probeRepo(repo, { checkDocker: false });
      assert.equal(report.recommendation, "recommend_scope");
      assert.ok(report.reasons.some((r) => /unsupported sibling stacks/.test(r)));
      assert.equal(report.scopeCandidates[0].supported, true);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("SKILL.md and references/project-mode.md satisfy role, FUSE immutable tarball, worker-contract, and card contracts (S11)", () => {
    const skillMd = readFileSync(join(SKILL, "SKILL.md"), "utf8");
    const projectMd = readFileSync(join(SKILL, "references/project-mode.md"), "utf8");

    assert.match(skillMd, /references\/project-mode\.md/);
    assert.match(skillMd, /readiness probe --json/);
    assert.match(skillMd, /strictly by \*\*role\*\*/i);
    assert.match(skillMd, /Audit worker handed `<store>\/internal\/worker-contract\.md`/);
    assert.match(skillMd, /internal\/agent-readiness-<version>-<digest8>\.tar\.gz/);
    assert.match(skillMd, /internal\/agent-readiness-runs\/<audit-id>\.tar\.gz/);

    assert.match(projectMd, /SendMessage/);
    assert.match(projectMd, /allow_multiple: true/);
    assert.match(projectMd, /worker-contract\.md/);
    assert.match(projectMd, /RELEASE\.json/);
    assert.match(projectMd, /internal\/agent-readiness-<version>-<digest8>\.tar\.gz/);
    assert.match(projectMd, /\/tmp\/agent-readiness-<version>-<digest8>/);
    assert.match(projectMd, /internal\/agent-readiness-runs\/<audit-id>\.tar\.gz/);
    assert.match(projectMd, /readiness-<run-id>-step-<n>\.html/);
    assert.match(projectMd, /--shallow-since="95 days ago"/);
    assert.match(projectMd, /never hunt or inspect planted faults/i);
    assert.match(projectMd, /never commit, push, or open a PR during the audit/i);
    assert.match(projectMd, /Role: You are the audit worker, NOT the Project coordinator/);
    assert.doesNotMatch(projectMd, /[—–]|->|→/);
  });
});
