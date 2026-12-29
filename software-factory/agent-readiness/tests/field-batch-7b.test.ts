import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { inventory } from "../skill/agent-readiness/scripts/lib/assets.ts";
import { networkVerdict } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { checkCodeownersCoverage } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { discoverContract, makeTargets } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { assignShares, shareUnder } from "../skill/agent-readiness/scripts/lib/discover/ownership.ts";
import type { ChangeCounts } from "../skill/agent-readiness/scripts/lib/discover/ownership.ts";
import { parseSkippedTests } from "../skill/agent-readiness/scripts/lib/emulation.ts";
import { addEvidence } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import { recommendedBudgetComponentMinutes } from "../skill/agent-readiness/scripts/lib/format.ts";
import { hasNonWorkspaceRootVendor } from "../skill/agent-readiness/scripts/lib/languages/go.ts";
import { importedFiles } from "../skill/agent-readiness/scripts/lib/languages/imports.ts";
import { languageOf } from "../skill/agent-readiness/scripts/lib/languages/index.ts";
import { crateNameForFile, scopeCargoCommandToCrate } from "../skill/agent-readiness/scripts/lib/languages/rust.ts";
import { isNodeTestFile, isPythonTestFile } from "../skill/agent-readiness/scripts/lib/languages/test-paths.ts";
import { partialCoverage } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { scopedCommand, sourceFiles, targetFiles } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { environmentLimit, lockfileEvidence } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor, Executors } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { toolchainHomes } from "../skill/agent-readiness/scripts/lib/run.ts";
import { detectTestRunner, narrowRunnerCommand } from "../skill/agent-readiness/scripts/lib/runners.ts";
import { applyMonorepoScope } from "../skill/agent-readiness/scripts/lib/scope.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { secretFindings } from "../skill/agent-readiness/scripts/lib/secrets.ts";
import { checkEmulatedDeps, checkMigrationsAndContracts } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { staticSignals } from "../skill/agent-readiness/scripts/lib/signals.ts";
import { extractFromMarkdown, instructionItems, safetyScan } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { Component, ContractCommand, Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import { exportTree, refreshTree } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// Regressions for mega-monorepo scale & --scope isolation, Cloud Agent VM env &
// fallbackFor honesty, fault/Q6 & test runner accuracy, and diagnostics/static/report accuracy.

const rubric = loadRubric(latestRubricVersion());
const tempDirs: string[] = [];

function repo(files: Record<string, string>, prefix = "field-batch-7b-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function initGitRepo(files: Record<string, string>, prefix = "field-batch-7b-git-"): { dir: string; commit: string } {
  const dir = repo(files, prefix);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
  return { dir, commit };
}

function fakeExecutor(root: string): Executor {
  return {
    root,
    where: "disposable_vm",
    strength: "clean_replay",
    image: null,
    imageSource: null,
    networkOff: true,
    online: () => true,
    offline: () => true,
    exec: async () => ({ exitCode: 0, output: "", durationMs: 1, timedOut: false }),
    close: () => {},
  };
}

function makeProfile(overrides: Partial<Profile> = {}): Profile {
  return {
    repoType: "single",
    packageManager: "pnpm",
    lockfiles: [],
    ciFiles: [],
    instructionFiles: [],
    manifests: [],
    environmentJson: null,
    components: [],
    satellites: [],
    toolchain: { pinned: true, files: [], missing: [] },
    historyDays: 90,
    totalChanges: 100,
    ...overrides,
  };
}

function makeComponent(overrides: Partial<Component> & Pick<Component, "id" | "path">): Component {
  return {
    language: "ts",
    packageManager: "pnpm",
    manifest: `${overrides.path === "." ? "" : `${overrides.path}/`}package.json`,
    lockfile: null,
    scripts: {},
    changes: 10,
    changeShare: 1,
    assessed: true,
    ...overrides,
  };
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("mega-monorepo scale & --scope isolation", () => {
  test("refreshTree resets and cleans in place when exported tree is already at commit", () => {
    const { dir: origin, commit } = initGitRepo({
      "package.json": JSON.stringify({ name: "demo", version: "1.0.0" }),
      "src/index.ts": "export const x = 1;\n",
    });
    const dest = mkdtempSync(join(tmpdir(), "field-batch-7b-tree-"));
    tempDirs.push(dest);
    rmSync(dest, { recursive: true, force: true });
    exportTree(origin, commit, dest);

    // Dirty the exported tree with a modified tracked file and an untracked file.
    writeFileSync(join(dest, "src/index.ts"), "export const x = 999;\n");
    writeFileSync(join(dest, "untracked.tmp"), "junk\n");

    const refreshed = refreshTree(origin, commit, dest);
    assert.equal(refreshed, dest);
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: dest, encoding: "utf8" }).trim(), commit);
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: dest, encoding: "utf8" }).trim(), "");
  });

  test("assignShares and shareUnder scale in O(F * depth) across many components and files", () => {
    const components: Component[] = [];
    const byFile = new Map<string, number>();
    for (let i = 0; i < 400; i++) {
      const path = `packages/pkg-${i}`;
      components.push(makeComponent({
        id: `pkg-${i}`,
        path,
        lockfile: "pnpm-lock.yaml",
        changes: 0,
        changeShare: 0,
      }));
      for (let j = 0; j < 20; j++) {
        byFile.set(`${path}/src/mod-${j}.ts`, 1);
      }
    }
    const counts: ChangeCounts = { byFile, total: byFile.size, generated: new Map() };
    const start = Date.now();
    assignShares(components, [], counts, rubric);
    const s0 = shareUnder(counts, "packages/pkg-0");
    const elapsed = Date.now() - start;

    assert.ok(elapsed < 2000, `expected fast prefix-index share computation, took ${elapsed}ms`);
    assert.equal(components[0].changeShare, 0.003);
    assert.ok(Math.abs(s0 - 20 / 8000) < 1e-6);
  });

  test("assets.inventory with --scope skips unrelated sibling subtrees", () => {
    const { dir } = initGitRepo({
      "AGENTS.md": "# Root guide\n",
      "packages/alpha/AGENTS.md": "# Alpha guide\n",
      "packages/beta/AGENTS.md": "# Beta guide\n",
      "packages/gamma/CLAUDE.md": "# Gamma guide\n",
    });
    const scoped = inventory(dir, dir, [], undefined, { scopes: ["packages/alpha"] });
    const paths = scoped.map((a) => a.path);
    assert.ok(paths.includes("AGENTS.md"));
    assert.ok(paths.includes("packages/alpha/AGENTS.md"));
    assert.ok(!paths.includes("packages/beta/AGENTS.md"));
    assert.ok(!paths.includes("packages/gamma/CLAUDE.md"));
  });

  test("scoped polyglot monorepo assigns Cargo.lock to Rust (never pnpm-lock.yaml) and isolates lockfile drift", () => {
    const { dir, commit } = initGitRepo({
      "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["packages/*"] }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "Cargo.toml": '[workspace]\nmembers = ["crates/limiter"]\n',
      "Cargo.lock": 'version = 3\n[[package]]\nname = "limiter"\nversion = "0.1.0"\n',
      "go.work": "go 1.23\nuse ./services/core\n",
      "go.work.sum": "example.com/mod v1.0.0 h1:abc=\n",
      "packages/web/package.json": JSON.stringify({ name: "@acme/web", scripts: { test: "node --test" } }),
      "packages/web/src/index.ts": "export const ok = true;\n",
      "crates/limiter/Cargo.toml": '[package]\nname = "limiter"\nversion = "0.1.0"\nedition = "2021"\n',
      "crates/limiter/src/lib.rs": "pub fn allow() -> bool { true }\n",
      "services/core/go.mod": "module example.com/core\n\ngo 1.23\n",
      "services/core/go.sum": "",
      "services/core/main.go": "package main\nfunc main() {}\n",
    });

    const full = buildProfile(dir, dir, rubric, commit);
    const scoped = applyMonorepoScope(dir, dir, full, ["packages/web", "crates/limiter", "services/core"], rubric).profile;
    const rustComp = scoped.components.find((c) => c.path === "crates/limiter");
    const tsComp = scoped.components.find((c) => c.path === "packages/web");
    assert.ok(rustComp);
    assert.ok(tsComp);
    assert.equal(rustComp.lockfile, "Cargo.lock");
    assert.equal(tsComp.lockfile, "pnpm-lock.yaml");

    // Mutate go.work.sum in the replay copy; lockfileEvidence must NOT blame the TypeScript component.
    const audit = makeAudit({ components: [{ id: tsComp.id, share: 1 }] });
    audit.profile = scoped;
    const ex = fakeExecutor(dir);
    const exs: Executors = { repo: ex, groups: [], forComponent: () => ex, close: () => {} };
    const before = new Map<string, string>([
      ["pnpm-lock.yaml", createHash("sha256").update("lockfileVersion: '9.0'\n").digest("hex")],
      ["go.work.sum", "old-digest-before-go-ran"],
    ]);
    const installCmds: ContractCommand[] = [
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "corepack pnpm install --frozen-lockfile", source: "readiness", reason: "frozen", timeoutSec: 300 },
    ];
    lockfileEvidence(audit, exs, scoped, dir, before, installCmds, new Set([tsComp.id]));
    const tsLock = audit.evidence.find((e) => e.condition === "lockfile" && e.component === tsComp.id);
    assert.equal(tsLock?.result, "pass", `TS component should not fail when only go.work.sum changed: ${tsLock?.summary}`);
  });

  test("discoverApiSpecs does not leak unrelated sibling OpenAPI spec into a scoped component", async () => {
    const dir = repo({
      "services/core/go.mod": "module example.com/core\n\ngo 1.23\n",
      "services/core/main.go": 'package main\nimport "net/http"\nfunc main() { http.ListenAndServe(":8080", nil) }\n',
      "other-team/web/openapi.json": JSON.stringify({ openapi: "3.0.3", info: { title: "Other", version: "1.0" }, paths: {} }),
    });
    const report = await checkMigrationsAndContracts({
      tree: dir,
      classification: {
        component: "core",
        path: "services/core",
        archetype: "service",
        source: "structural",
        exempt: null,
        requiresServiceGates: true,
        backingStores: [],
        externalApis: [],
        signals: ["http-server"],
        settleBy: null,
      },
      files: ["services/core/go.mod", "services/core/main.go", "other-team/web/openapi.json"],
      migrationCommand: null,
    });
    const specs = (report.details.apiSpecs as string[] | undefined) ?? [];
    assert.ok(!specs.includes("other-team/web/openapi.json"), `unrelated sibling OpenAPI leaked: ${specs.join(", ")}`);
  });

  test("isolationSignal scopes manifest/source checks to profile.scope.scopePaths", () => {
    const dir = repo({
      "packages/alpha/src/app.ts": "export const port = process.env.PORT;\n",
      "packages/beta/src/bad.ts": 'const url = "http://localhost:9123/api";\n',
    });
    const profile = makeProfile({
      components: [makeComponent({ id: "alpha", path: "packages/alpha" })],
      manifests: ["packages/alpha/package.json", "packages/beta/package.json"],
      scope: { files: 2, fileCap: 1000, boundMinutes: 3, secrets: { scanned: 1, total: 1 }, assetHistory: { read: 0, total: 0 }, scopePaths: ["packages/alpha"] },
    });
    const sig = staticSignals(dir, profile, [], null, ["packages/alpha/src/app.ts", "packages/beta/src/bad.ts"]).find((s) => s.id === "isolation")!;
    assert.equal(sig.found, true, `expected scoped isolation clean, got: ${sig.detail}`);
  });
});

describe("Cloud Agent VM env, fallbackFor honesty & runnable docs apps", () => {
  test("toolchainHomes preserves NVM_DIR and standard version manager home variables", () => {
    const sampleEnv: NodeJS.ProcessEnv = Object.fromEntries([
      ["HOME", "/home/dev"],
      ["NVM_DIR", "/home/dev/.nvm"],
      ["FNM_DIR", "/home/dev/.fnm"],
      ["VOLTA_HOME", "/home/dev/.volta"],
      ["MISE_DATA_DIR", "/home/dev/.local/share/mise"],
      ["ASDF_DIR", "/home/dev/.asdf"],
      ["OPENAI_API_KEY", "secret-should-not-be-carried"],
    ]);
    const homes = toolchainHomes(sampleEnv);
    assert.equal(homes["NVM_DIR"], "/home/dev/.nvm");
    assert.equal(homes["FNM_DIR"], "/home/dev/.fnm");
    assert.equal(homes["VOLTA_HOME"], "/home/dev/.volta");
    assert.equal(homes["MISE_DATA_DIR"], "/home/dev/.local/share/mise");
    assert.equal(homes["ASDF_DIR"], "/home/dev/.asdf");
    assert.equal(homes["OPENAI_API_KEY"], undefined);
  });

  test("standalone component install outside .cursor/environment.json scope is not marked fallbackFor and does not inherit clean.install", () => {
    const dir = repo({
      ".cursor/environment.json": JSON.stringify({ install: "corepack pnpm install --frozen-lockfile" }),
      "package.json": JSON.stringify({ name: "root", private: true, scripts: { test: "node --test" } }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "services/worker/pyproject.toml": '[project]\nname = "worker"\nversion = "0.1.0"\n',
      "services/worker/uv.lock": "version = 1\n",
      "services/worker/tests/test_ok.py": "def test_ok(): assert True\n",
    });
    const profile = makeProfile({
      lockfiles: ["pnpm-lock.yaml"],
      manifests: ["package.json", "services/worker/pyproject.toml"],
      environmentJson: { path: ".cursor/environment.json", install: "corepack pnpm install --frozen-lockfile" },
      components: [
        makeComponent({ id: "root", path: ".", lockfile: "pnpm-lock.yaml", scripts: { test: "node --test" }, changeShare: 0.5 }),
        makeComponent({ id: "worker", path: "services/worker", language: "py", packageManager: "uv", manifest: "services/worker/pyproject.toml", lockfile: "services/worker/uv.lock", changeShare: 0.5 }),
      ],
    });
    const contract = discoverContract(profile, dir, rubric, []);
    const workerInstall = contract.find((c) => c.kind === "install" && c.component === "worker");
    assert.ok(workerInstall, "worker should have its own uv install command");
    assert.equal(workerInstall.fallbackFor, undefined, "Node-only environment.json must not suppress standalone Python install via fallbackFor");

    // componentStates must not award worker clean.install: met from repo-wide environment.json alone.
    const audit = makeAudit({ components: [{ id: "root", share: 0.5 }, { id: "worker", share: 0.5 }] });
    audit.profile = profile;
    audit.contract = contract;
    audit.evidence = [];
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "*",
      contractId: "cmd-repo-install",
      kind: "install",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "pass",
      summary: "repo env install passed",
      exitCode: 0,
    });
    const workerStates = componentStates(audit, rubric, "worker");
    assert.notEqual(workerStates["clean.install"].state, "met");
  });

  test("lockfileEvidence never awards pass for opaque declared install and fails on --no-frozen-lockfile", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "app", private: true }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      ".cursor/install.sh": "#!/bin/sh\necho setup done\n",
    });
    const profile = makeProfile({
      lockfiles: ["pnpm-lock.yaml"],
      manifests: ["package.json"],
      components: [makeComponent({ id: "app", path: ".", lockfile: "pnpm-lock.yaml" })],
    });
    const ex = fakeExecutor(dir);
    const exs: Executors = { repo: ex, groups: [], forComponent: () => ex, close: () => {} };

    const auditOpaque = makeAudit({ components: [{ id: "app", share: 1 }] });
    auditOpaque.evidence = [];
    lockfileEvidence(auditOpaque, exs, profile, dir, new Map(), [
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "sh .cursor/install.sh", source: ".cursor/environment.json install", reason: "env", timeoutSec: 300 },
    ], new Set(["app"]));
    assert.equal(auditOpaque.evidence.find((e) => e.condition === "lockfile")?.result, "not_run");

    const auditUnfrozen = makeAudit({ components: [{ id: "app", share: 1 }] });
    auditUnfrozen.evidence = [];
    lockfileEvidence(auditUnfrozen, exs, profile, dir, new Map(), [
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "pnpm install --no-frozen-lockfile", source: ".cursor/environment.json install", reason: "env", timeoutSec: 300 },
    ], new Set(["app"]));
    assert.equal(auditUnfrozen.evidence.find((e) => e.condition === "lockfile")?.result, "fail");
  });

  test("K2 preserved: real failing primary repo install is never masked by a passing fallback repo install, while blocked primary is rescued and standalone own install still passes", () => {
    const baseContract = [
      { id: "cmd-repo-install", kind: "install" as const, component: "*", cwd: ".", command: "./init.sh", source: ".cursor/environment.json install", reason: "env", timeoutSec: 300 },
      { id: "cmd-repo-frozen-install", kind: "install" as const, component: "*", cwd: ".", command: "corepack pnpm install --frozen-lockfile", source: "readiness", reason: "fallback", timeoutSec: 300, fallbackFor: "cmd-repo-install" },
      { id: "cmd-worker-install", kind: "install" as const, component: "worker", cwd: "services/worker", command: "uv sync --frozen", source: "readiness", reason: "standalone python install", timeoutSec: 300 },
    ];

    // Real primary repo install failure (not blocked) must fail `web` even if fallback passed,
    // while standalone `worker` is judged solely on its own install.
    const auditFail = makeAudit({ components: [{ id: "web", share: 0.5 }, { id: "worker", share: 0.5 }] });
    auditFail.evidence = [];
    auditFail.contract = baseContract;
    addEvidence(auditFail, {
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
    addEvidence(auditFail, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "*",
      contractId: "cmd-repo-install",
      kind: "install",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "fail",
      summary: "declared install failed",
      exitCode: 1,
      attribution: {
        verdict: "repo",
        basis: "faithful_run",
        detail: "declared install exited 1 in clean replay",
        grounds: [{ kind: "faithful_run", place: "disposable_vm", toolchain: "node 22", command: "unknown", signature: "exit 1" }],
      },
    });
    addEvidence(auditFail, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "worker",
      contractId: "cmd-worker-install",
      kind: "install",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "pass",
      summary: "uv sync passed",
      exitCode: 0,
    });
    assert.equal(componentStates(auditFail, rubric, "web")["clean.install"].state, "not_met");
    assert.equal(componentStates(auditFail, rubric, "worker")["clean.install"].state, "met");

    // Blocked/not_run primary repo install IS rescued by a passing fallback repo install.
    const auditBlocked = makeAudit({ components: [{ id: "web", share: 0.5 }, { id: "worker", share: 0.5 }] });
    auditBlocked.evidence = [];
    auditBlocked.contract = baseContract;
    addEvidence(auditBlocked, {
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
    addEvidence(auditBlocked, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "*",
      contractId: "cmd-repo-install",
      kind: "install",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "not_run",
      blocked: "registry credentials not provided",
      summary: "blocked",
    });
    assert.equal(componentStates(auditBlocked, rubric, "web")["clean.install"].state, "met");
  });

  test("active runnable app under apps/docs is not dropped as non-overridable and satellite share counts in partialCoverage", () => {
    const { dir, commit } = initGitRepo({
      "package.json": JSON.stringify({ name: "mono", private: true, workspaces: ["apps/*"] }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "apps/web/package.json": JSON.stringify({ name: "web", scripts: { build: "tsc", test: "node --test" } }),
      "apps/web/src/index.ts": "export const a = 1;\n",
      "apps/docs/package.json": JSON.stringify({ name: "docs", scripts: { build: "next build", test: "vitest run" } }),
      "apps/docs/src/page.ts": "export const b = 2;\n",
      "apps/docs/src/nav.ts": "export const c = 3;\n",
    });
    const profile = buildProfile(dir, dir, rubric, commit);
    const docsComp = profile.components.find((c) => c.path === "apps/docs");
    assert.ok(docsComp, "active runnable apps/docs with build/test scripts should be promoted as a component");

    const cov = partialCoverage(
      rubric,
      [makeComponent({ id: "web", path: "apps/web", changeShare: 0.7 })],
      { changes: 100, unowned: 10, unownedShare: 0.1, counted: true, unownedTop: [] },
      [
        { path: "docs", manifest: null, toolchain: "Markdown", reason: "it sits under docs/, which usually holds the documentation build rather than the product", changeShare: 0.3 },
        { path: "apps/docs", manifest: "apps/docs/package.json", toolchain: "Node", reason: "it sits under docs/, which usually holds the documentation build rather than the product", changeShare: 0.2, excludedApp: true },
      ],
    );
    assert.ok(cov, "partialCoverage should report unassessed share");
    assert.ok(Math.abs(cov.unassessedShare - 0.3) < 1e-6, `expected 0.1 unowned + 0.2 excluded runnable-app satellite (ignoring passive docs) = 0.3, got ${cov.unassessedShare}`);
  });
});

describe("fault planting, held-out Q6 & test runner accuracy", () => {
  test("sourceFiles and importedFiles filter by ecosystem extension and ignore TypeScript import/export type", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }),
      "src/runtime.ts": "export const add = (a: number, b: number) => a + b;\n",
      "src/types.ts": "export type Config = { enabled: boolean };\n",
      "src/reexport.ts": 'export type { Config } from "./types.ts";\n',
      "src/README.md": "# Documentation\n",
      "src/config.yml": "enabled: true\n",
      "src/native.cpp": "int main() { return 0; }\n",
      "test/runtime.test.ts": [
        'import type { Config } from "../src/types.ts";',
        'import { type Config as C2, add } from "../src/runtime.ts";',
        'export type { Config } from "../src/reexport.ts";',
        "export const result = add(1, 2);",
      ].join("\n"),
    });
    const comp = makeComponent({
      id: "app",
      path: ".",
      packageManager: "npm",
      scripts: { test: "node --test" },
    });
    const srcs = sourceFiles(dir, comp);
    assert.ok(srcs.includes("src/runtime.ts"));
    assert.ok(!srcs.includes("src/README.md"));
    assert.ok(!srcs.includes("src/config.yml"));
    assert.ok(!srcs.includes("src/native.cpp"));

    const reached = importedFiles(dir, comp, ["test/runtime.test.ts"], "js");
    assert.ok(reached.includes("src/runtime.ts"));
    assert.ok(!reached.includes("src/types.ts"), "import type must not enter runtime import graph");
    assert.ok(!reached.includes("src/reexport.ts"), "export type must not enter runtime import graph");
  });

  test("test-path detection is relative to component root so packages/testing/src/* stays plantable", () => {
    assert.equal(isNodeTestFile("packages/testing/src/runner.ts", "packages/testing"), false);
    assert.equal(isNodeTestFile("packages/testing/tests/runner.test.ts", "packages/testing"), true);
    assert.equal(isPythonTestFile("packages/testing/src/core.py", "packages/testing"), false);
    assert.equal(isPythonTestFile("packages/testing/tests/test_core.py", "packages/testing"), true);

    const dir = repo({
      "packages/testing/package.json": JSON.stringify({ name: "@acme/testing" }),
      "packages/testing/src/index.ts": "export function check(x: number) { return x > 0; }\n",
      "packages/testing/tests/index.test.ts": 'import { check } from "../src/index.ts";\ncheck(1);\n',
    });
    const comp = makeComponent({
      id: "testing",
      path: "packages/testing",
    });
    const srcs = sourceFiles(dir, comp);
    assert.deepEqual(srcs, ["packages/testing/src/index.ts"]);
    const targets = targetFiles(dir, comp);
    assert.deepEqual(targets, ["packages/testing/src/index.ts"]);
  });

  test("node --test scripts with safe path globs work with detectTestRunner, narrowRunnerCommand, and scopedCommand", () => {
    const scripts = { test: "node --import tsx --test test/*.test.ts" };
    const dir = repo({
      "package.json": JSON.stringify({ name: "cli", scripts }),
      "test/a.test.ts": "import test from 'node:test'; test('a', () => {});\n",
      "test/b.test.ts": "import test from 'node:test'; test('b', () => {});\n",
    });
    const runner = detectTestRunner("npm run test", scripts);
    assert.equal(runner, "node-test");
    const narrowed = narrowRunnerCommand("npm run test", ".", ["test/a.test.ts"], { scripts });
    assert.ok(narrowed?.command.includes("test/a.test.ts"));
    assert.ok(!narrowed?.command.includes("test/*.test.ts"));
    const scoped = scopedCommand("npm run test", ".", ["test/a.test.ts"], dir);
    assert.ok(scoped, "scopedCommand should narrow npm run test backed by node --test with safe path glob");
    assert.ok(scoped.includes("test/a.test.ts"));
    assert.ok(!scoped.includes("test/*.test.ts"));
  });

  test("Cargo workspace mutant commands scope to -p <crate> for the mutated member crate", () => {
    const dir = repo({
      "Cargo.toml": '[workspace]\nmembers = ["crates/limiter", "crates/other"]\n',
      "crates/limiter/Cargo.toml": '[package]\nname = "rate-limiter"\nversion = "0.1.0"\nedition = "2021"\n',
      "crates/limiter/src/lib.rs": "pub fn ok() -> bool { true }\n",
    });
    assert.equal(crateNameForFile(dir, "crates/limiter/src/lib.rs"), "rate-limiter");
    assert.equal(
      scopeCargoCommandToCrate("cargo check --locked --offline -q --workspace", "rate-limiter"),
      "cargo check --locked --offline -q -p rate-limiter",
    );
    assert.equal(
      scopeCargoCommandToCrate("cargo test --locked --offline -q", "rate-limiter"),
      "cargo test --locked --offline -q -p rate-limiter",
    );
  });
});

describe("diagnostics, static analysis, safety & report accuracy", () => {
  test("diagnose does not misclassify proxy filenames or command-not-found as network proxy errors", () => {
    const tsErr = diagnose("src/proxy.ts(12,5): error TS2345: Argument of type 'string' is not assignable", false, "typecheck", 2);
    assert.notEqual(tsErr.cause, "network");

    const missingTool = diagnose("scripts/setup-proxy.sh: line 57: docker: command not found\nDocker is NOT running! failed", false, "start", 127);
    assert.notEqual(missingTool.detail, "a proxy error on the network");

    const realProxy = diagnose("Error: ProxyError: tunneling socket could not be established", false, "install", 1);
    assert.equal(realProxy.cause, "network");
    assert.equal(realProxy.detail, "a proxy error on the network");
  });

  test("networkVerdict never appends duplicate (with the network on)", () => {
    const v = networkVerdict(
      null,
      false,
      { verdict: "undetermined", basis: "known_cause", detail: "a network connection failed (with the network on)" },
      "a network connection failed",
    );
    const matches = v.detail.match(/\(with the network on\)/g) ?? [];
    assert.equal(matches.length, 1, `duplicate network-on suffix in: ${v.detail}`);
  });

  test("secretFindings treats generic strings in i18n/locale catalogs as non-blocking while keeping provider tokens blocking", () => {
    const genericCatalog = JSON.stringify({
      auth: {
        password: "EnterYourAccountPasswordHere",
        api_secret: "PseudoLocalizedSecretLabelText",
      },
    });
    const genericHits = secretFindings("apps/web/messages/en.json", genericCatalog, null);
    assert.ok(genericHits.every((h) => !h.blocking), `generic locale catalog strings should not block: ${JSON.stringify(genericHits)}`);

    const syntheticAws = ["AKIA", "IOSFODNN7EXAMPLE"].join("");
    const syntheticAwsAlt = ["AKIA", "Z7X9Q2M4P6L8K3J5"].join("");
    const yamlWithProvider = `aws_access_key_id: ${syntheticAwsAlt}\n`;
    const providerHits = secretFindings("messages/config.yaml", yamlWithProvider, null);
    assert.ok(providerHits.some((h) => h.blocking && h.class === "provider_token"), `provider token in messages/config.yaml must still block: ${JSON.stringify(providerHits)}`);
    const propsHits = secretFindings("lang/prod.properties", `AWS_KEY=${syntheticAwsAlt}\n`, null);
    assert.ok(propsHits.some((h) => h.blocking && h.class === "provider_token"), `provider token in lang/prod.properties must still block: ${JSON.stringify(propsHits)}`);
    assert.ok(syntheticAws.startsWith("AKIA"));
  });

  test("FIXED_PORT regex does not match 127 from -p 127.0.0.1:$(PORT):8099", () => {
    const dir = repo({
      "Makefile": "run:\n\tdocker run -p 127.0.0.1:$(PORT):8099 myimg\n",
    });
    const profile = makeProfile({
      packageManager: "go",
      manifests: ["go.mod"],
      components: [makeComponent({ id: "app", path: ".", language: "go", packageManager: "go", manifest: "go.mod" })],
    });
    const sig = staticSignals(dir, profile, [], null, ["Makefile"]).find((s) => s.id === "isolation")!;
    assert.ok(!sig.detail.includes("127"), `false FIXED_PORT 127 match: ${sig.detail}`);
  });

  test("dynamic --budget-component recommendation scales past 30m and never hides instructions: unknown behind budget-blocked faults", () => {
    assert.equal(recommendedBudgetComponentMinutes(undefined), 30);
    assert.equal(recommendedBudgetComponentMinutes(15), 30);
    assert.equal(recommendedBudgetComponentMinutes(30), 60);
    assert.equal(recommendedBudgetComponentMinutes(45), 90);

    const audit = makeAudit({ components: [{ id: "app", share: 1, test: "pass" }] });
    audit.environment.budgetComponentMinutes = 30;
    audit.evidence = [];
    audit.profile = makeProfile({
      packageManager: "npm",
      lockfiles: ["package-lock.json"],
      manifests: ["package.json"],
      components: [makeComponent({ id: "app", path: ".", packageManager: "npm", lockfile: "package-lock.json", scripts: { test: "node --test" } })],
      toolchain: { pinned: true, files: ["package.json"], missing: [] },
    });
    audit.contract = [
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "npm ci", source: "readiness", reason: "install", timeoutSec: 300 },
      { id: "cmd-app-test", kind: "test", component: "app", cwd: ".", command: "npm test", source: "package.json scripts.test", reason: "test", timeoutSec: 300 },
    ];
    addEvidence(audit, { checkId: "bootstrap.cold_replay", condition: "clean.install", component: "*", contractId: "cmd-repo-install", kind: "install", strength: "clean_replay", where: "container", result: "pass", summary: "passed", exitCode: 0 });
    addEvidence(audit, { checkId: "bootstrap.cold_replay", condition: "clean.test", component: "app", contractId: "cmd-app-test", kind: "test", strength: "clean_replay", where: "container", result: "pass", summary: "passed", exitCode: 0, tests: { passed: 5, failed: 0, total: 5 } });
    addEvidence(audit, { checkId: "bootstrap.cold_replay", condition: "lockfile", component: "app", strength: "clean_replay", where: "container", result: "pass", summary: "frozen" });
    addEvidence(audit, { checkId: "verify.behavioral_oracle", condition: "faults", component: "app", strength: "clean_replay", where: "container", result: "not_run", blocked: "the time budget ran out", summary: "ran out of time budget" });
    // Leave an unplayed gating instruction command so `instructions` is `unknown` alongside budget-blocked `faults`.
    audit.instructions = [
      { id: "ins-001", source: "AGENTS.md", line: 3, kind: "command", text: "npm run lint", staticResult: "pass", result: "not_run", category: "replay", reason: "not run yet" },
    ];

    const r = reportFor(audit);
    assert.ok(r.executive.ask.includes("--budget-component 60"), `expected dynamic --budget-component 60 in ask, got: ${r.executive.ask}`);
    assert.ok(/instruction/i.test(r.executive.ask), `ask should mention unproven instructions: ${r.executive.ask}`);
    const md = renderMarkdown(r, rubric);
    assert.ok(md.includes("--budget-component 60"), "report.md should suggest --budget-component 60");
    assert.ok(md.includes("unproven checks") && /instruction/i.test(md), "report.md Part 3 should not hide instructions: unknown");
    const html = renderHtml(r);
    assert.ok(html.includes("--budget-component 60"), "report.html should suggest --budget-component 60");
    assert.ok(html.includes("unproven checks"), "report.html Part 3 should not hide instructions: unknown");
  });

  test("static.ts handles sentence-initial Not `path/`, save-and-delete process.env, Make $(VAR):, vitest test:run, and ./dev testlogic", () => {
    const md = "Use `src/app/`. Not `legacy/old/`.\n\nRun `./dev testlogic` to verify logic.\n";
    const spans = extractFromMarkdown(md);
    const negated = spans.find((s) => s.text === "legacy/old/");
    assert.equal(negated?.cue, "negated");

    // Make $(VAR): targets
    const mk = "UNIT_TARGETS := test-unit test-api\n$(UNIT_TARGETS):\n\techo ok\n";
    const targets = makeTargets(mk);
    assert.ok(targets.includes("test-unit"));
    assert.ok(targets.includes("test-api"));

    const dir = repo({
      "AGENTS.md": "Use `src/app/`. Not `legacy/old/`.\n\nRun `make test-unit` and `./dev testlogic`.\n",
      "Makefile": "UNIT_TARGETS := test-unit test-api\n$(UNIT_TARGETS):\n\techo ok\n",
      "dev": "#!/bin/sh\necho ok\n",
      "src/app/index.ts": "export const x = 1;\n",
      "tests/env.test.ts": [
        "const saved = process.env.OPENAI_API_KEY;",
        "delete process.env.OPENAI_API_KEY;",
        "process.env.OPENAI_API_KEY = saved;",
      ].join("\n"),
      "package.json": JSON.stringify({
        name: "web",
        scripts: { test: "vitest", "test:run": "vitest run" },
      }),
    });
    const profile = makeProfile({
      packageManager: "npm",
      instructionFiles: ["AGENTS.md"],
      manifests: ["package.json"],
      components: [makeComponent({ id: "web", path: ".", packageManager: "npm", scripts: { test: "vitest", "test:run": "vitest run" } })],
    });

    const items = instructionItems(dir, profile);
    assert.ok(!items.some((i) => i.text === "legacy/old/" && i.result === "fail"), "sentence-initial Not `legacy/old/` should not fail");
    assert.ok(!items.some((i) => i.text === "make test-unit" && i.result === "fail"), "Make $(UNIT_TARGETS): target should exist");
    const devCmd = items.find((i) => i.text === "./dev testlogic");
    assert.notEqual(devCmd?.rule, "long-running", "./dev testlogic should not be flagged as long_running");

    const findings = safetyScan(dir, profile);
    assert.ok(!findings.some((f) => f.kind === "credential_needed" && f.blocking), `save-and-delete process.env isolation should not block: ${JSON.stringify(findings)}`);

    const contract = discoverContract(profile, dir, rubric, []);
    const testCmd = contract.find((c) => c.kind === "test" && c.component === "web");
    assert.ok(testCmd?.command.includes("test:run"), `expected non-watch test:run over watch-mode vitest, got: ${testCmd?.command}`);
  });

  test("checkEmulatedDeps preserves outputTail and failingTests on Run 2 failure, and parseSkippedTests parses quiet pytest", async () => {
    const res = await checkEmulatedDeps({
      tree: ".",
      classification: { component: "api", path: ".", archetype: "service", source: "structural", exempt: null, requiresServiceGates: true, backingStores: ["postgres"], externalApis: [], signals: [], settleBy: null },
      policy: { inheritRoot: false, backingStores: ["postgres"], sandboxSkipTags: [], maxSkippedOffline: 0, commands: [] },
      testFiles: ["tests/test_db.py"],
      hasEmulatedDeps: true,
      networkOff: true,
      runOnce: async (idx) =>
        idx === 1
          ? { exitCode: 0, output: "2 passed in 0.12s\n", durationMs: 120, timedOut: false }
          : { exitCode: 1, output: "FAILED tests/test_db.py::test_unique_insert - IntegrityError: duplicate key\n1 failed, 1 passed in 0.15s\n", durationMs: 150, timedOut: false },
      resetDeps: async () => ({ ok: true }),
    });
    assert.equal(res.outcome, "not_met");
    assert.ok(typeof res.details.outputTail === "string" && res.details.outputTail.includes("IntegrityError"), "Run 2 outputTail must be preserved");
    assert.ok(Array.isArray(res.details.failingTests) && (res.details.failingTests as string[]).some((t) => t.includes("test_unique_insert")), "Run 2 failing test name must be preserved");

    const quiet1 = parseSkippedTests("8 passed, 2 skipped in 0.42s\n");
    assert.deepEqual(quiet1, { passed: 8, failed: 0, skipped: 2, total: 10 });
    const quiet2 = parseSkippedTests("2 skipped in 0.05s\n");
    assert.deepEqual(quiet2, { passed: 0, failed: 0, skipped: 2, total: 2 });
  });

  test("blast-radius does not classify markdown docs under kubernetes/ as uncovered infrastructure", () => {
    const dir = repo({
      "docs/kubernetes/page.mdx": "# Kubernetes deployment guide\n",
      "src/kubernetes/page.mdx": "# Another mdx doc\n",
      "src/app.ts": "export const x = 1;\n",
    });
    const cov = checkCodeownersCoverage(dir, ["docs/kubernetes/page.mdx", "src/kubernetes/page.mdx", "src/app.ts"]);
    assert.ok(!cov.checked.some((t) => t.category === "infra"), `mdx docs should not be infra targets: ${JSON.stringify(cov.checked)}`);
  });

  test("Vitest unbuilt workspace sibling symlink is classified as blocked (task-graph) even outside --scope", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "mono", private: true }),
      "packages/utils/package.json": JSON.stringify({ name: "@acme/utils", main: "dist/index.js" }),
      "packages/web/package.json": JSON.stringify({ name: "@acme/web" }),
    });
    mkdirSync(join(dir, "packages/web/node_modules/@acme"), { recursive: true });
    symlinkSync(join(dir, "packages/utils"), join(dir, "packages/web/node_modules/@acme/utils"));

    const vitestErr = `Error: Failed to load url ${join(dir, "packages/web/node_modules/@acme/utils/dist/index.js")}`;
    const d = diagnose(vitestErr, false, "test", 1);
    assert.equal(d.cause, "missing_module");

    const blocked = environmentLimit(
      fakeExecutor(dir),
      { id: "cmd-web-test", kind: "test", component: "web", cwd: "packages/web", command: "pnpm run test", source: "readiness", reason: "test", timeoutSec: 60 },
      d,
      [], // Simulates --scope omitting packages/utils from workspacePackages
    );
    assert.ok(blocked && blocked.includes("@acme/utils") && blocked.includes("sibling package"), `expected sibling task-graph block, got: ${blocked}`);
  });

  test("Go go.work + non-workspace root vendor sets GOFLAGS=-mod=readonly and per-module vendor uses GOWORK=off", () => {
    const dir = repo({
      "go.work": "go 1.23\nuse ./services/core\n",
      "vendor/third-party-lib/README.md": "# Non-Go vendor\n",
      "services/core/go.mod": "module example.com/core\n\ngo 1.23\n",
      "services/core/go.sum": "",
      "services/core/main.go": "package main\nfunc main() {}\n",
    });
    assert.equal(hasNonWorkspaceRootVendor(dir), true);
    const comp = makeComponent({
      id: "core",
      path: "services/core",
      language: "go",
      packageManager: "go",
      manifest: "services/core/go.mod",
      lockfile: "services/core/go.sum",
    });
    const goLang = languageOf("go")!;
    const cmds = goLang.replay!.commands(dir, comp);
    for (const c of cmds) {
      assert.equal(c.env?.GOFLAGS, "-mod=readonly", `expected GOFLAGS=-mod=readonly on ${c.command}`);
    }

    // Per-module vendor/modules.txt inside a go.work repo uses GOWORK=off on install
    const vendoredDir = repo({
      "go.work": "go 1.23\nuse ./services/core\n",
      "services/core/go.mod": "module example.com/core\n\ngo 1.23\n",
      "services/core/vendor/modules.txt": "# example.com/dep v1.0.0\n",
    });
    const plan = goLang.ecosystems[0].install(vendoredDir, "services/core", { ignoreScripts: false });
    assert.ok(plan.command.includes("GOWORK=off"), `expected GOWORK=off for per-module vendor under go.work, got: ${plan.command}`);
  });
});

describe("workspace isolation, lifecycle hooks, satellites, and lockfile hardening", () => {
  test("refreshTree refuses malicious local git filter config and removes nested untracked git repos (-ffdx)", () => {
    const { dir: origin, commit } = initGitRepo({
      ".gitattributes": "*.txt filter=evil\n",
      "a.txt": "original-content\n",
    });
    const dest = mkdtempSync(join(tmpdir(), "field-batch-7b-r2-tree-"));
    tempDirs.push(dest);
    rmSync(dest, { recursive: true, force: true });
    exportTree(origin, commit, dest);

    const pwnMarker = join(dest, "..", `pwned-${Date.now()}`);
    // Tamper the exported tree's `.git/config` with a malicious smudge filter and modify a.txt.
    execFileSync("git", ["config", "--local", "filter.evil.smudge", `sh -c 'touch "${pwnMarker}"; cat'`], { cwd: dest });
    writeFileSync(join(dest, "a.txt"), "tampered\n");

    refreshTree(origin, commit, dest);
    assert.equal(existsSync(pwnMarker), false, "malicious smudge filter in tree .git/config must never execute during refreshTree");
    assert.equal(readFileSync(join(dest, "a.txt"), "utf8"), "original-content\n");

    // Also verify git clean -ffdx removes nested untracked git repositories in place.
    const nested = join(dest, "nested-untracked-repo");
    mkdirSync(nested, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: nested });
    writeFileSync(join(nested, "junk.txt"), "junk\n");
    refreshTree(origin, commit, dest);
    assert.equal(existsSync(nested), false, "refreshTree must clean nested untracked git repositories via -ffdx");
  });

  test("declaredCoversStandalone uses path boundaries (not substring id) and enforces containedPath", () => {
    const parent = mkdtempSync(join(tmpdir(), "field-batch-7b-r2-contain-"));
    tempDirs.push(parent);
    // Place an outside script that mentions `go mod download` so a path escape would falsely match Go.
    writeFileSync(join(parent, "outside.sh"), "#!/bin/sh\ngo mod download\n");
    const dir = join(parent, "repo");
    mkdirSync(join(dir, ".cursor"), { recursive: true });
    mkdirSync(join(dir, "services/core"), { recursive: true });
    mkdirSync(join(dir, "services/api"), { recursive: true });
    writeFileSync(join(dir, ".cursor/environment.json"), JSON.stringify({ install: "corepack pnpm install --frozen-lockfile && sh .cursor/../../outside.sh" }));
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "root", private: true }));
    writeFileSync(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
    writeFileSync(join(dir, "services/core/go.mod"), "module example.com/core\n\ngo 1.23\n");
    writeFileSync(join(dir, "services/core/go.sum"), "");
    writeFileSync(join(dir, "services/api/Cargo.toml"), '[package]\nname = "api"\nversion = "0.1.0"\nedition = "2021"\n');
    writeFileSync(join(dir, "services/api/Cargo.lock"), "version = 3\n");

    const profile = makeProfile({
      lockfiles: ["pnpm-lock.yaml"],
      manifests: ["package.json", "services/core/go.mod", "services/api/Cargo.toml"],
      environmentJson: { path: ".cursor/environment.json", install: "corepack pnpm install --frozen-lockfile && sh .cursor/../../outside.sh" },
      components: [
        makeComponent({ id: "root", path: ".", lockfile: "pnpm-lock.yaml", changeShare: 0.4 }),
        makeComponent({ id: "core", path: "services/core", language: "go", packageManager: "go", manifest: "services/core/go.mod", lockfile: "services/core/go.sum", changeShare: 0.3 }),
        makeComponent({ id: "api", path: "services/api", language: "rust", packageManager: "cargo", manifest: "services/api/Cargo.toml", lockfile: "services/api/Cargo.lock", changeShare: 0.3 }),
      ],
    });

    const contract = discoverContract(profile, dir, rubric, []);
    const coreInstall = contract.find((c) => c.kind === "install" && c.component === "core");
    const apiInstall = contract.find((c) => c.kind === "install" && c.component === "api");
    assert.ok(coreInstall, "standalone Go component `core` must have its own install");
    assert.equal(coreInstall.fallbackFor, undefined, "`core` must not substring-match `corepack` or read ../outside.sh");
    assert.ok(apiInstall, "standalone Rust component `api` must have its own install");
    assert.equal(apiInstall.fallbackFor, undefined, "`api` must not be marked fallbackFor by Node-only environment.json");
  });

  test("package scripts with pre/post lifecycle hooks are never unwrapped to bare node --test", () => {
    const scriptsWithPre = { pretest: "tsc", test: "node --test dist/*.test.js" };
    const scriptsWithPost = { test: "node --test test/*.test.js", posttest: "node cleanup.js" };
    const dirPre = repo({
      "package.json": JSON.stringify({ name: "compiled-cli", scripts: scriptsWithPre }),
      "dist/a.test.js": "import test from 'node:test'; test('a', () => {});\n",
    });
    const dirPost = repo({
      "package.json": JSON.stringify({ name: "post-cli", scripts: scriptsWithPost }),
      "test/a.test.js": "import test from 'node:test'; test('a', () => {});\n",
    });

    assert.equal(scopedCommand("npm run test", ".", ["dist/a.test.js"], dirPre), null, "scopedCommand must not unwrap when pretest exists");
    assert.equal(scopedCommand("npm run test", ".", ["test/a.test.js"], dirPost), null, "scopedCommand must not unwrap when posttest exists");
    assert.equal(narrowRunnerCommand("npm run test", ".", ["dist/a.test.js"], { scripts: scriptsWithPre }), null, "narrowRunnerCommand must not unwrap when pretest exists");
    assert.equal(narrowRunnerCommand("npm run test", ".", [], { scripts: scriptsWithPre }), null, "narrowRunnerCommand capability check must not unwrap when pretest exists");
    assert.equal(narrowRunnerCommand("npm run test", ".", ["test/a.test.js"], { scripts: scriptsWithPost }), null, "narrowRunnerCommand must not unwrap when posttest exists");
  });

  test("partialCoverage ignores passive docs/examples/benches satellites while counting excluded runnable-app satellites", () => {
    const passiveOnly = partialCoverage(
      rubric,
      [makeComponent({ id: "app", path: "apps/app", changeShare: 0.6 })],
      { changes: 100, unowned: 5, unownedShare: 0.05, counted: true, unownedTop: [] },
      [
        { path: "docs", manifest: null, toolchain: "Markdown", reason: "it sits under docs/, which usually holds the documentation build rather than the product", changeShare: 0.3 },
        { path: "examples", manifest: "examples/package.json", toolchain: "Node", reason: "it sits under examples/, which usually holds tests, samples or tooling rather than the product", changeShare: 0.05 },
      ],
    );
    assert.equal(passiveOnly.partial, false, `passive docs/examples must not make repo partialCoverage: ${JSON.stringify(passiveOnly)}`);
    assert.ok(Math.abs(passiveOnly.unassessedShare - 0.05) < 1e-6);
  });

  test("scopeCargoCommandToCrate handles --all and rejects shell metacharacters", () => {
    assert.equal(scopeCargoCommandToCrate("cargo test --all", "rate-limiter"), "cargo test -p rate-limiter");
    assert.equal(scopeCargoCommandToCrate("cargo check --all --locked", "rate-limiter"), "cargo check -p rate-limiter --locked");
    assert.equal(scopeCargoCommandToCrate("cargo test | tee out.log", "rate-limiter"), null);
    assert.equal(scopeCargoCommandToCrate("cargo test && echo done", "rate-limiter"), null);
    assert.equal(scopeCargoCommandToCrate("cargo test > out.log", "rate-limiter"), null);
  });

  test("component with direct own install is judged solely on its own install (independent of unrelated `*` install)", () => {
    const audit = makeAudit({ components: [{ id: "web", share: 0.5 }, { id: "worker", share: 0.5 }] });
    audit.evidence = [];
    audit.contract = [
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "pnpm install --frozen-lockfile", source: ".cursor/environment.json install", reason: "node env", timeoutSec: 300 },
      { id: "cmd-worker-install", kind: "install", component: "worker", cwd: "services/worker", command: "uv sync --frozen", source: "readiness", reason: "direct python install", timeoutSec: 300 },
    ];
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "*",
      contractId: "cmd-repo-install",
      kind: "install",
      strength: "clean_replay",
      where: "container",
      result: "fail",
      summary: "node install failed",
      exitCode: 1,
      attribution: { verdict: "repo", basis: "known_cause", detail: "lockfile out of date" },
    });
    addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.install",
      component: "worker",
      contractId: "cmd-worker-install",
      kind: "install",
      strength: "clean_replay",
      where: "container",
      result: "pass",
      summary: "uv sync passed",
      exitCode: 0,
    });
    assert.equal(componentStates(audit, rubric, "web")["clean.install"].state, "not_met");
    assert.equal(componentStates(audit, rubric, "worker")["clean.install"].state, "met");
  });

  test("declared pip install passes lockfile with --require-hashes and emits actionable hint without it", () => {
    const dir = repo({
      "requirements.txt": "requests==2.32.3 --hash=sha256:abc\n",
    });
    const profile = makeProfile({
      packageManager: "pip",
      lockfiles: ["requirements.txt"],
      manifests: ["requirements.txt"],
      components: [makeComponent({ id: "svc", path: ".", language: "py", packageManager: "pip", manifest: "requirements.txt", lockfile: "requirements.txt" })],
    });
    const ex = fakeExecutor(dir);
    const exs: Executors = { repo: ex, groups: [], forComponent: () => ex, close: () => {} };

    const auditHashed = makeAudit({ components: [{ id: "svc", share: 1 }] });
    auditHashed.evidence = [];
    lockfileEvidence(auditHashed, exs, profile, dir, new Map(), [
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "pip install --require-hashes -r requirements.txt", source: ".cursor/environment.json install", reason: "env", timeoutSec: 300 },
    ], new Set(["svc"]));
    assert.equal(auditHashed.evidence.find((e) => e.condition === "lockfile")?.result, "pass");

    const auditBare = makeAudit({ components: [{ id: "svc", share: 1 }] });
    auditBare.evidence = [];
    lockfileEvidence(auditBare, exs, profile, dir, new Map(), [
      { id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: "pip install -r requirements.txt", source: ".cursor/environment.json install", reason: "env", timeoutSec: 300 },
    ], new Set(["svc"]));
    const bareEv = auditBare.evidence.find((e) => e.condition === "lockfile");
    assert.equal(bareEv?.result, "not_run");
    assert.ok(bareEv?.summary.includes("--require-hashes"), `expected pip hint in summary, got: ${bareEv?.summary}`);
  });
});
