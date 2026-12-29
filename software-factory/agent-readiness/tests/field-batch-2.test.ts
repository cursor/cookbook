import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { auditGithubWorkflowPermissions, checkCodeownersCoverage } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { addContractCommand, discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose, isDiskNearlyFull } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { structuralArtifacts } from "../skill/agent-readiness/scripts/lib/discover/inventory.ts";
import { instructionKey } from "../skill/agent-readiness/scripts/lib/instructions.ts";
import { isNonProductPath } from "../skill/agent-readiness/scripts/lib/languages/test-paths.ts";
import { reproOf } from "../skill/agent-readiness/scripts/lib/model.ts";
import { scopedCommand } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { componentTestFiles } from "../skill/agent-readiness/scripts/lib/plan/test-files.ts";
import { componentPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { buildProfile, classifyProfileArchetypes, detectBackingStores, isPinnedSemver } from "../skill/agent-readiness/scripts/lib/profile.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { redact } from "../skill/agent-readiness/scripts/lib/redact.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import { cleanWorktreeArtifactsSince, networkExperiment, snapshotWorktreeArtifacts } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor, PhaseResult } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates, repoStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { scanText } from "../skill/agent-readiness/scripts/lib/secrets.ts";
import { checkApiBreakingDiff, checkEmulatedDeps, checkExternalApiFidelity, checkMigrationsAndContracts, checkOfflineStubs } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { scoreDriveApp, staticSignals } from "../skill/agent-readiness/scripts/lib/signals.ts";
import { instructionItems } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { Component, ContractCommand, Evidence, Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import { listFiles } from "../skill/agent-readiness/scripts/lib/util.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// Regressions for headline limits, verdict reconciliation, exclusions, dual-root manifests,
// archetypes, service gating, and report/roadmap accuracy.

const rubric = loadRubric(latestRubricVersion());
const tempDirs: string[] = [];

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "field-batch-2-"));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function comp(partial: Partial<Component> & Pick<Component, "id" | "path" | "language">): Component {
  return {
    manifest: partial.manifest ?? "package.json",
    lockfile: partial.lockfile ?? null,
    scripts: partial.scripts ?? {},
    changes: partial.changes ?? 10,
    changeShare: partial.changeShare ?? 1,
    assessed: partial.assessed ?? true,
    ...partial,
  };
}

function makeClassification(overrides: Partial<ArchetypeClassification> & Pick<ArchetypeClassification, "component" | "archetype">): ArchetypeClassification {
  return {
    path: ".",
    source: "structural",
    exempt: overrides.archetype === "library" ? "library_component" : null,
    requiresServiceGates: overrides.archetype === "service" || overrides.archetype === "app",
    signals: [],
    backingStores: [],
    externalApis: [],
    settleBy: null,
    ...overrides,
  };
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("seal headline limit, Undetermined reconciliation, loopback 5xx, ENOSPC, worktree cleanup, JSON Schema arrays, minified secrets", () => {
  test("executive.headline stays <= 400 chars with no double periods or unclosed backticks even with many failing Level 2 conditions", () => {
    const audit = makeAudit({
      rubric: rubric.version,
      components: [
        { id: "platform-super-long-service-component-name-alpha", share: 0.6, test: "pass", lint: "pass", faults: "fail", archetype: "service" },
        { id: "platform-super-long-service-component-name-beta", share: 0.4, test: "pass", lint: "pass", faults: "fail", archetype: "service" },
      ],
    });
    audit.serviceChecks = {
      "platform-super-long-service-component-name-alpha": [
        { checkId: "service.emulated_deps", component: "platform-super-long-service-component-name-alpha", outcome: "not_met", summary: "no emulation", details: {} },
        { checkId: "service.offline_stubs", component: "platform-super-long-service-component-name-alpha", outcome: "not_met", summary: "no stubs", details: {} },
        { checkId: "service.boot_smoke", component: "platform-super-long-service-component-name-alpha", outcome: "not_met", summary: "no boot", details: {} },
        { checkId: "service.migrations_and_contracts", component: "platform-super-long-service-component-name-alpha", outcome: "not_met", summary: "drift", details: {} },
      ],
    };
    const report = reportFor(audit);
    assert.ok(report.executive.headline.length <= 400, `headline exceeded 400 chars: ${report.executive.headline.length}`);
    assert.ok(!report.executive.headline.endsWith(".."), `headline must not end with double period: ${report.executive.headline}`);
    assert.equal((report.executive.headline.match(/`/g)?.length ?? 0) % 2, 0, "headline must not leave an unclosed backtick span");
  });

  test("Undetermined verdicts emit outcome: undetermined, level: null, Part 5 heading, and accurate empty-actions message", () => {
    const audit = makeAudit({
      rubric: rubric.version,
      toolchainPinned: false,
      components: [{ id: "app", share: 1, test: "fail", testFiles: 3, archetype: "library" }],
    });
    const testEv = audit.evidence.find((e) => e.condition === "clean.test")!;
    testEv.attribution = { verdict: "undetermined", basis: "known_cause", detail: "feature `edition2024` is required" };
    const report = reportFor(audit);
    assert.equal(report.maturity.level, null);
    assert.equal(report.maturity.status, "undetermined");
    assert.equal(report.maturity.outcome, "undetermined");
    const md = renderMarkdown(report, rubric);
    assert.match(md, /What keeps Level 1 undetermined:/);
    assert.doesNotMatch(md, /What holds the repo at Level 0:/);
    assert.ok(report.explanations?.some((x) => /undetermined/i.test(x.result)));

    // When no actions can be planned for an undetermined report, renderers say Level 1 is undetermined.
    const emptyActionsReport = { ...report, actions: [] };
    const mdEmpty = renderMarkdown(emptyActionsReport, rubric);
    const htmlEmpty = renderHtml(emptyActionsReport);
    assert.match(mdEmpty, /No actions can be planned yet: Level 1 is undetermined/);
    assert.match(htmlEmpty, /No actions can be planned yet: Level 1 is undetermined/);
  });

  test("loopback HTTP 5xx during test phase is not a package mirror failure, while private mirrors and install-phase local registries remain network", () => {
    const out = "=== RUN TestUpload\n    upload_test.go:42: POST http://127.0.0.1:41234/api: received status code 500 Internal Server Error\n--- FAIL: TestUpload (0.01s)\nFAIL";
    const d = diagnose(out, false, "test", 1);
    assert.notEqual(d.cause, "network", "loopback httptest 500 during test must not be attributed to package mirror");

    const privateMirrorOut = "npm ERR! 503 Service Unavailable - GET https://registry.internal/left-pad";
    const dInternal = diagnose(privateMirrorOut, false, "install", 1);
    assert.equal(dInternal.cause, "network", "private *.internal mirror 503 must stay classified as network");

    const localInstallRegistryOut = "npm ERR! 503 Service Unavailable - GET http://127.0.0.1:4873/left-pad";
    const dLocalInstall = diagnose(localInstallRegistryOut, false, "install", 1);
    assert.equal(dLocalInstall.cause, "network", "install-phase local registry 503 must stay classified as network");

    const attr = attribute(
      {
        result: "fail",
        kind: "test",
        command: "go test ./...",
        summary: "test failed",
        where: "disposable_vm",
        network: "on",
        diagnosis: { cause: "network", detail: "a test tried to reach the network", fromTool: false },
      },
      "audit",
    );
    assert.ok(attr);
    assert.doesNotMatch(attr.detail, /a run with the network on would settle/);
  });

  test("ENOSPC / No space left on device is diagnosed with disk limit and isDiskNearlyFull checks real free space", () => {
    const out = 'test disk_full ... FAILED\nOs { code: 28, kind: StorageFull, message: "No space left on device" }';
    const d1 = diagnose(out, false, "test", 101);
    assert.equal(d1.cause, "resource");
    assert.equal(d1.limit, "disk");

    const d2 = diagnose(out, false, "test", 101, { ignoreDisk: true });
    assert.notEqual(d2.limit, "disk");
    assert.equal(isDiskNearlyFull([tmpdir()]), false, "normal VM tmpdir with ample space is not nearly full");
  });

  test("cleanWorktreeArtifactsSince uses NUL-safe porcelain parsing, preserves nested caches, and never deletes files via arrow-named untracked files", () => {
    const dir = repo({
      "existing.txt": "keep\n",
      "tracked-target.txt": "must-stay\n",
      "packages/web/node_modules/pkg/index.js": "export const x = 1;\n",
    });
    execFileSync("git", ["init", "-q"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "add", "existing.txt", "tracked-target.txt"], { cwd: dir });
    execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir });
    const snap = snapshotWorktreeArtifacts(dir);
    writeFileSync(join(dir, "test.log"), "failed offline run output\n");
    writeFileSync(join(dir, "a -> tracked-target.txt"), "tricky filename\n");
    writeFileSync(join(dir, "packages/web/node_modules/pkg/cache.json"), "{}\n");
    cleanWorktreeArtifactsSince(dir, snap);
    assert.equal(existsSync(join(dir, "test.log")), false, "new untracked artifact removed");
    assert.equal(existsSync(join(dir, "a -> tracked-target.txt")), false, "arrow-named untracked artifact removed safely");
    assert.equal(existsSync(join(dir, "tracked-target.txt")), true, "tracked file with matching suffix after arrow must NOT be deleted");
    assert.equal(existsSync(join(dir, "existing.txt")), true, "pre-existing file preserved");
    assert.equal(existsSync(join(dir, "packages/web/node_modules/pkg/cache.json")), true, "nested dependency cache preserved");
  });

  test("networkExperiment deduplicates identical concrete non-network failures, keeps 3rd try on generic non-zero exit, and runs at most 1 online retry for typecheck", async () => {
    const dir = repo({ "README.md": "hi\n" });
    const makeEx = (): Executor => ({
      where: "disposable_vm",
      strength: "clean_replay",
      image: null,
      imageSource: "audit",
      root: dir,
      networkOff: true,
      exec: async () => ({ exitCode: 0, timedOut: false, durationMs: 1, output: "" }),
      offline: () => true,
      online: () => true,
      close: async () => {},
    });

    // 1. Concrete identical non-network failure ("module foo is missing") -> only 1 online attempt (no duplicate 3rd run).
    const concreteCmd: ContractCommand = { id: "cmd-a-test", kind: "test", component: "a", cwd: ".", command: "pytest", source: "ci", reason: "test", timeoutSec: 60 };
    const concreteOffline: PhaseResult = {
      cmd: concreteCmd,
      status: "fail",
      outcome: { exitCode: 1, timedOut: false, durationMs: 10, output: "AssertionError: expected 1 == 2" },
      diagnosis: { cause: "unknown", detail: "AssertionError: expected 1 == 2" },
      note: "",
    };
    let concreteAttempts = 0;
    const concretePushed: PhaseResult[] = [];
    await networkExperiment(
      makeEx(),
      [concreteOffline],
      async (cmd) => {
        concreteAttempts++;
        return { cmd, status: "fail", outcome: { exitCode: 1, timedOut: false, durationMs: 10, output: "AssertionError: expected 1 == 2" }, diagnosis: { cause: "unknown", detail: "AssertionError: expected 1 == 2" }, note: "" };
      },
      (r) => concretePushed.push(r),
    );
    assert.equal(concreteAttempts, 1, "identical concrete non-network failure must skip duplicate 3rd run");
    assert.equal(concretePushed.length, 1);

    // 2. Generic "non-zero exit" failure -> keeps 3rd attempt so flaky test is caught.
    const genericCmd: ContractCommand = { id: "cmd-b-test", kind: "test", component: "b", cwd: ".", command: "pytest", source: "ci", reason: "test", timeoutSec: 60 };
    const genericOffline: PhaseResult = {
      cmd: genericCmd,
      status: "fail",
      outcome: { exitCode: 1, timedOut: false, durationMs: 10, output: "" },
      diagnosis: { cause: "unknown", detail: "non-zero exit" },
      note: "",
    };
    let genericAttempts = 0;
    const genericPushed: PhaseResult[] = [];
    await networkExperiment(
      makeEx(),
      [genericOffline],
      async (cmd) => {
        genericAttempts++;
        return genericAttempts === 1
          ? { cmd, status: "fail", outcome: { exitCode: 1, timedOut: false, durationMs: 10, output: "" }, diagnosis: { cause: "unknown", detail: "non-zero exit" }, note: "" }
          : { cmd, status: "pass", outcome: { exitCode: 0, timedOut: false, durationMs: 10, output: "1 passed" }, diagnosis: null, note: "" };
      },
      (r) => genericPushed.push(r),
    );
    assert.equal(genericAttempts, 2, "generic non-zero exit must still attempt 3rd run to catch flakes");
    assert.equal(genericPushed[1]?.status, "pass");

    // 3. Offline typecheck failure -> at most 1 online retry (never 2).
    const tcCmd: ContractCommand = { id: "cmd-c-typecheck", kind: "typecheck", component: "c", cwd: ".", command: "mypy src", source: "ci", reason: "typecheck", timeoutSec: 60 };
    const tcOffline: PhaseResult = {
      cmd: tcCmd,
      status: "fail",
      outcome: { exitCode: 1, timedOut: false, durationMs: 10, output: "error: Cannot find implementation or library stub" },
      diagnosis: { cause: "network", detail: "could not fetch remote stub" },
      note: "",
    };
    let tcAttempts = 0;
    const tcPushed: PhaseResult[] = [];
    await networkExperiment(
      makeEx(),
      [tcOffline],
      async (cmd) => {
        tcAttempts++;
        return { cmd, status: "pass", outcome: { exitCode: 0, timedOut: false, durationMs: 10, output: "Success" }, diagnosis: null, note: "" };
      },
      (r) => tcPushed.push(r),
    );
    assert.equal(tcAttempts, 1, "typecheck gets a single online retry");
    assert.equal(tcPushed[0]?.status, "pass");
  });

  test("api.breaking_diff treats identical array-valued JSON Schema type fields and unchanged specs as non-breaking", () => {
    const schemaText = JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { name: { type: ["string", "null"] } },
    });
    const dir = repo({ "schemas/config.schema.json": schemaText });
    const r = checkApiBreakingDiff({
      classification: makeClassification({ component: "app", archetype: "app" }),
      repo: dir,
      tree: dir,
      files: ["schemas/config.schema.json"],
      baseTexts: { "schemas/config.schema.json": schemaText },
    });
    assert.equal(r.outcome, "pass");

    const headModified = JSON.stringify({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: { name: { type: ["null", "string"] }, extra: { type: "number" } },
    });
    writeFileSync(join(dir, "schemas/config.schema.json"), headModified);
    const r2 = checkApiBreakingDiff({
      classification: makeClassification({ component: "app", archetype: "app" }),
      repo: dir,
      tree: dir,
      files: ["schemas/config.schema.json"],
      baseTexts: { "schemas/config.schema.json": schemaText },
    });
    assert.equal(r2.outcome, "pass", "reordered identical union type array must not trigger a breaking diff");
  });

  test("secret assignment regex catches quoted-key JSON/dict secrets while ignoring minified JS UI labels", () => {
    const minified = `e.a.createElement("label",null,"Password:"),h?e.a.createElement("div",{className:"foo"},"bar"):null`;
    assert.equal(scanText(minified).length, 0);
    assert.equal(redact(minified), minified);

    const jsonSecrets = [
      `{"password": "hunter2-real-Passw0rd-xyz"}`,
      `{"api_key": "live_9a8b7c6d5e4f3a2b1c0d"}`,
      `{"secret": "s3cr3t-v4lue-9876543210ab"}`,
      `{"token": "tok_9f8e7d6c5b4a3210fedc"}`,
    ];
    for (const line of jsonSecrets) {
      assert.equal(scanText(line).length, 1, `quoted-key JSON secret must be detected: ${line}`);
      assert.notEqual(redact(line), line, `quoted-key JSON secret must be redacted: ${line}`);
    }
  });
});

describe("exclusions, dual-root manifests, archetypes/drive_app/external_fidelity, service gating, CI/contract/blast-radius/MSRV", () => {
  test("codelab/, vendor/, docs-v2/ are excluded from artifacts and isolation while scripts/ remains eligible for sensitive-path CODEOWNERS", () => {
    const dir = repo({
      ".gitignore": ".triage/\n",
      "AGENTS.md": "See `.triage/notes.md` and run `npm audit`.\n",
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }),
      "vendor/lib/app.ts": "export const x = '127.0.0.1:8080';\n",
      "codelab/demo/package.json": JSON.stringify({ name: "demo" }),
      "docs-v2/site/package.json": JSON.stringify({ name: "docs-v2" }),
      "examples/ex/main.go": "package main\n",
      "src/index.ts": "export const ok = true;\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    assert.ok(!profile.components.some((c) => /codelab|docs-v2|vendor|examples/.test(c.path)));
    const items = instructionItems(dir, profile);
    assert.ok(!items.some((i) => i.kind === "path" && i.text.includes(".triage")), "gitignored path skipped");
    const auditItem = items.find((i) => i.kind === "command" && /npm audit/.test(i.text));
    if (auditItem) assert.equal(auditItem.category, "needs_access");
    const artifacts = structuralArtifacts(["vendor/a/Dockerfile", "codelab/b/openapi.yaml", "examples/c/docker-compose.yml", "api/openapi.yaml"], ".");
    assert.deepEqual(artifacts.apiSpecs, ["api/openapi.yaml"]);
    const sigs = staticSignals(dir, profile, []);
    const iso = sigs.find((s) => s.id === "isolation");
    assert.equal(iso?.found, true, `vendor hardcoded port should be ignored: ${iso?.detail}`);
    assert.equal(isNonProductPath("scripts/deploy.sh"), false, "scripts/deploy.sh must stay covered as a sensitive path");
  });

  test("dual root manifests at '.' derive Rust crate directories from Cargo.toml manifests and scope repro setup commands by ecosystem", () => {
    const rustComp = comp({ id: "editor", path: ".", language: "rust", manifest: "Cargo.toml", lockfile: "Cargo.lock", changeShare: 0.9 });
    const docsComp = comp({ id: "editor-docs", path: ".", language: "ts", manifest: "package.json", lockfile: "bun.lock", changeShare: 0.1 });
    const files = ["rust-core/Cargo.toml", "rust-core/plugins/tests/a.test.ts", "rust-core/src/lib.rs", "docs/index.md"];
    const docsTests = componentTestFiles(files, { components: [rustComp, docsComp], satellites: [] }, docsComp);
    assert.equal(docsTests.length, 0, "JS/TS component at '.' must not steal test files inside sibling Rust crate directories");

    const at = "2026-10-27T15:00:00.000Z";
    const evBun: Evidence = { id: "ev-001", at, checkId: "bootstrap.cold_replay", condition: "clean.install", component: "*", kind: "install", command: "bun install --frozen-lockfile", cwd: ".", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "ok" };
    const evCargo: Evidence = { id: "ev-002", at, checkId: "verify.canonical_interface", condition: "commands", component: "editor", kind: "lint", command: "cargo fmt --check", cwd: ".", strength: "clean_replay", where: "disposable_vm", result: "pass", summary: "ok" };
    const repro = reproOf({ evidence: [evBun, evCargo], environment: { image: null, containerRuntime: null, registryEnv: [], inheritEnv: false } }, evCargo);
    assert.ok(repro && !repro.includes("bun install"), `Rust repro must not prepend bun install: ${repro}`);
  });

  test("archetypes classify Electron apps vs Electron libraries, Go cobra servers vs client-only CLIs, Rust workspace members, and preserve api.external_fidelity for CLIs with external APIs", () => {
    const dir = repo({
      "desktop/package.json": JSON.stringify({ name: "desktop", private: true, main: "dist/main.js", dependencies: { electron: "^31.0.0" } }),
      "desktop/src/main.ts": "export const app = 1;\n",
      "electron-helper/package.json": JSON.stringify({ name: "electron-helper", exports: { ".": "./dist/index.js" }, types: "./dist/index.d.ts", devDependencies: { electron: "^31.0.0" } }),
      "electron-helper/src/index.ts": "export const help = 1;\n",
      "plugins/schemas/package.schema.json": JSON.stringify({ type: "object" }),
      "Cargo.toml": '[package]\nname = "tool"\nversion = "0.1.0"\n',
      "src/main.rs": "fn main() {}\n",
    });
    const desktopComp = comp({ id: "desktop", path: "desktop", language: "ts", manifest: "desktop/package.json", changeShare: 0.4 });
    const helperComp = comp({ id: "electron-helper", path: "electron-helper", language: "ts", manifest: "electron-helper/package.json", changeShare: 0.3 });
    const rustComp = comp({ id: "tool", path: ".", language: "rust", manifest: "Cargo.toml", changeShare: 0.3 });
    const profile: Profile = {
      repoType: "monorepo",
      packageManager: null,
      manifests: ["desktop/package.json", "electron-helper/package.json", "Cargo.toml"],
      lockfiles: [],
      environmentJson: null,
      historyDays: 90,
      totalChanges: 20,
      components: [desktopComp, helperComp, rustComp],
      satellites: [],
      instructionFiles: [],
      ciFiles: [],
      toolchain: { pinned: true, files: [], missing: [] },
    };
    const cls = classifyProfileArchetypes(dir, profile, listFiles(dir));
    assert.equal(cls.desktop?.archetype, "app");
    assert.equal(cls["electron-helper"]?.archetype, "library", "npm library with exports/types and devDependencies.electron must stay library");
    assert.notEqual(cls.tool?.archetype, "service");

    // Go cobra service with `serve` subcommand calling http.ListenAndServe stays service.
    const cobraHttpDir = repo({
      "go.mod": "module example.com/daemon\ngo 1.24\nrequire github.com/spf13/cobra v1.8.0\n",
      "main.go": 'package main\nfunc main() { execute() }\n',
      "cmd/serve.go": 'package main\nimport "net/http"\nfunc serve() { _ = http.ListenAndServe(":8080", nil) }\n',
    });
    const cobraHttpProfile = buildProfile(cobraHttpDir, cobraHttpDir, rubric);
    const cobraHttpCls = classifyProfileArchetypes(cobraHttpDir, cobraHttpProfile, listFiles(cobraHttpDir));
    assert.equal(Object.values(cobraHttpCls)[0]?.archetype, "service", "cobra CLI wrapping http.ListenAndServe must stay service");

    // Go cobra service calling grpc.NewServer() stays service, including large repos with >40 files and generated *.pb.go ahead of internal/server/server.go.
    const largeGoFiles: Record<string, string> = {
      "go.mod": "module example.com/rpcd\ngo 1.24\nrequire (\n\tgithub.com/spf13/cobra v1.8.0\n\tgoogle.golang.org/grpc v1.65.0\n)\n",
      "main.go": 'package main\nfunc main() {}\n',
      "internal/server/server.go": 'package server\nimport "google.golang.org/grpc"\nfunc Start() { _ = grpc.NewServer() }\n',
    };
    for (let i = 0; i < 30; i++) {
      largeGoFiles[`api/v1/gen_${String(i).padStart(2, "0")}.pb.go`] = `package v1\ntype Msg${i} struct{}\n`;
    }
    for (let i = 0; i < 60; i++) {
      largeGoFiles[`aa_pkg/p${String(i).padStart(2, "0")}/p.go`] = `package p${i}\nfunc F() int { return ${i} }\n`;
    }
    const cobraGrpcServerDir = repo(largeGoFiles);
    const cobraGrpcServerProfile = buildProfile(cobraGrpcServerDir, cobraGrpcServerDir, rubric);
    const cobraGrpcServerCls = classifyProfileArchetypes(cobraGrpcServerDir, cobraGrpcServerProfile, listFiles(cobraGrpcServerDir));
    assert.equal(Object.values(cobraGrpcServerCls)[0]?.archetype, "service", "large cobra + grpc service with grpc.NewServer() past 40 files must stay service");

    // Go cobra client-only gRPC CLI classifies as cli.
    const cobraGrpcClientDir = repo({
      "go.mod": "module example.com/devcli\ngo 1.24\nrequire (\n\tgithub.com/spf13/cobra v1.8.0\n\tgoogle.golang.org/grpc v1.65.0\n)\n",
      "main.go": 'package main\nimport "google.golang.org/grpc"\nfunc main() { _, _ = grpc.NewClient("localhost:50051") }\n',
    });
    const cobraGrpcClientProfile = buildProfile(cobraGrpcClientDir, cobraGrpcClientDir, rubric);
    const cobraGrpcClientCls = classifyProfileArchetypes(cobraGrpcClientDir, cobraGrpcClientProfile, listFiles(cobraGrpcClientDir));
    assert.equal(Object.values(cobraGrpcClientCls)[0]?.archetype, "cli", "cobra CLI using gRPC only as a client classifies as cli");

    // Rust workspace library ignores src/main.rs outside [workspace] members.
    const rustWsLibDir = repo({
      "Cargo.toml": '[workspace]\nmembers = ["core", "core_derive"]\n',
      "core/Cargo.toml": '[package]\nname = "core"\nversion = "0.1.0"\n',
      "core/src/lib.rs": "pub fn run() {}\n",
      "core_derive/Cargo.toml": '[package]\nname = "core_derive"\nversion = "0.1.0"\n',
      "core_derive/src/lib.rs": "pub fn derive() {}\n",
      "integration_harness/Cargo.toml": '[package]\nname = "harness"\nversion = "0.1.0"\npublish = false\n',
      "integration_harness/src/main.rs": "fn main() {}\n",
    });
    const rustWsLibProfile = buildProfile(rustWsLibDir, rustWsLibDir, rubric);
    const rustWsLibCls = classifyProfileArchetypes(rustWsLibDir, rustWsLibProfile, listFiles(rustWsLibDir));
    assert.equal(Object.values(rustWsLibCls)[0]?.archetype, "library", "non-member src/main.rs must not turn a Rust workspace library into a CLI");

    const cliDir = repo({
      "go.mod": "module example.com/releaser\ngo 1.24\n",
      "main.go": "package main\nfunc main() {}\n",
    });
    const cliProfile = buildProfile(cliDir, cliDir, rubric);
    const drive = scoreDriveApp(cliDir, cliProfile, []);
    assert.equal(drive.applicableApps.length, 0);
    assert.doesNotMatch(drive.signal.detail, /pure library/i);

    // api.external_fidelity remains applicable for a CLI calling external APIs (no blanket CLI exemption).
    const ext = checkExternalApiFidelity({
      classification: makeClassification({ component: "releaser", archetype: "cli", externalApis: ["github"] }),
      policy: componentPolicy(null, "releaser"),
      tree: cliDir,
      files: ["main.go"],
    });
    assert.notEqual(ext.outcome, "exempt", "CLI with external APIs must remain subject to api.external_fidelity");
  });

  test("drive_app ignores self-dependency in a Python framework library and non-server dev script", () => {
    const fwDir = repo({
      "pyproject.toml": '[project]\nname = "WebFramework"\nversion = "3.1.0"\ndependencies = ["werkzeug>=3.1"]\n[project.optional-dependencies]\ndev = ["webframework", "pytest"]\n',
      "src/webframework/__init__.py": "class App: pass\n",
    });
    const fwProfile = buildProfile(fwDir, fwDir, rubric);
    const fwDrive = scoreDriveApp(fwDir, fwProfile, []);
    assert.equal(fwDrive.applicableApps.length, 0);

    const schemaLibDir = repo({
      "package.json": JSON.stringify({ name: "schema-lib", packageManager: "nub@0.8.3", scripts: { dev: "nub dev" } }),
      "src/index.ts": "export const z = 1;\n",
    });
    const schemaLibProfile = buildProfile(schemaLibDir, schemaLibDir, rubric);
    const schemaLibDrive = scoreDriveApp(schemaLibDir, schemaLibProfile, []);
    assert.equal(schemaLibDrive.applicableApps.length, 0);
  });

  test("service checks distinguish budget timeout vs hang, pass multi-package Go with [no test files], and mark 0-test runs undetermined", async () => {
    const dir = repo({ "go.mod": "module example.com/svc\ngo 1.24\n" });
    const cls = makeClassification({ component: "svc", archetype: "service", backingStores: ["postgres"], externalApis: ["stripe"] });
    const policy = componentPolicy(null, "svc");

    const zeroEmulated = await checkEmulatedDeps({
      classification: cls,
      policy,
      tree: dir,
      testFiles: [],
      networkOff: true,
      hasEmulatedDeps: true,
      runOnce: async () => ({ exitCode: 0, timedOut: false, durationMs: 10, output: "?   \texample.com/svc\t[no test files]\n" }),
      resetDeps: () => ({ ok: true }),
    });
    assert.equal(zeroEmulated.outcome, "undetermined");

    const budgetTimedOutRes = await checkEmulatedDeps({
      classification: cls,
      policy,
      tree: dir,
      testFiles: ["svc_test.go"],
      networkOff: true,
      hasEmulatedDeps: true,
      runOnce: async () => ({ exitCode: null, timedOut: true, byBudget: true, durationMs: 5000, output: "" }),
      resetDeps: () => ({ ok: true }),
    });
    assert.equal(budgetTimedOutRes.outcome, "blocked");
    assert.equal(budgetTimedOutRes.blockedReason, "time_budget");

    const hangTimedOutRes = await checkEmulatedDeps({
      classification: cls,
      policy,
      tree: dir,
      testFiles: ["svc_test.go"],
      networkOff: true,
      hasEmulatedDeps: true,
      runOnce: async () => ({ exitCode: null, timedOut: true, byBudget: false, durationMs: 5000, output: "" }),
      resetDeps: () => ({ ok: true }),
    });
    assert.equal(hangTimedOutRes.outcome, "not_met");

    const zeroStubs = checkOfflineStubs({
      classification: makeClassification({ component: "svc", archetype: "service", externalApis: [] }),
      policy,
      tree: dir,
      files: [],
      networkOff: true,
      offlineTestPassed: true,
      offlineTestOutput: "?   \texample.com/svc\t[no test files]\n",
    });
    assert.equal(zeroStubs.outcome, "undetermined");

    // Multi-package Go run where 2 packages pass and 1 package has [no test files] MUST pass.
    const multiPkgGoStubs = checkOfflineStubs({
      classification: makeClassification({ component: "svc", archetype: "service", externalApis: [] }),
      policy,
      tree: dir,
      files: ["pkg/a/a_test.go", "pkg/b/b_test.go"],
      networkOff: true,
      offlineTestPassed: true,
      offlineTestOutput: "ok  \texample.com/svc/pkg/a\t0.012s\nok  \texample.com/svc/pkg/b\t0.015s\n?   \texample.com/svc/cmd/cli\t[no test files]\n",
    });
    assert.equal(multiPkgGoStubs.outcome, "pass", "multi-package Go run with passing packages + one [no test files] must pass");
  });

  test("packageManager overrides lockfile, contract add accepts Makefile targets & pyproject sections, CI YAML inline comments & SARIF & release --snapshot work", () => {
    const nubDir = repo({
      "package.json": JSON.stringify({ name: "schema-lib", packageManager: "nub@0.8.3" }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "src/index.ts": "export const z = 1;\n",
    });
    const nubProfile = buildProfile(nubDir, nubDir, rubric);
    assert.equal(nubProfile.components[0]?.assessed, false);
    assert.match(nubProfile.components[0]?.notAssessedReason ?? "", /nub/);

    const makeDir = repo({
      "go.mod": "module example.com/sample\ngo 1.24\n",
      Makefile: "test:\n\tgo test ./...\n",
      "pyproject.toml": '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n[tool.mypy]\nstrict = true\n',
      "main.go": "package main\nfunc main() {}\n",
      "main_test.go": 'package main\nimport "testing"\nfunc TestA(t *testing.T) {}\n',
    });
    const makeProfile = buildProfile(makeDir, makeDir, rubric);
    const cmds = discoverContract(makeProfile, makeDir, rubric, []);
    const read = (f: string) => (existsSync(join(makeDir, f)) ? readFileSync(join(makeDir, f), "utf8") : null);
    const addedMake = addContractCommand(cmds, { kind: "test", component: makeProfile.components[0].id, cwd: ".", command: "make test", source: "Makefile:1", reason: "Makefile target" }, makeProfile, read);
    assert.match(addedMake.command, /\bmake test$/);
    const addedPy = addContractCommand(cmds, { kind: "typecheck", component: makeProfile.components[0].id, cwd: ".", command: "mypy src", source: "pyproject.toml:3", reason: "pyproject mypy" }, makeProfile, read);
    assert.match(addedPy.command, /\bmypy src$/);

    const codeqlYaml = [
      "name: CodeQL",
      "on: [push]",
      "jobs: # security jobs",
      "  analyze: # scan job",
      "    runs-on: ubuntu-latest",
      "    permissions: # minimal",
      "      security-events: write",
      "    steps:",
      "      - uses: github/codeql-action/upload-sarif@v3",
    ].join("\n");
    const wfCodeql = auditGithubWorkflowPermissions(".github/workflows/codeql.yml", codeqlYaml);
    assert.equal(wfCodeql.jobs.length, 1, "inline YAML comments must not misparse needs/steps as job names");
    assert.equal(wfCodeql.issues.length, 0, `SARIF upload with job security-events: write should pass: ${JSON.stringify(wfCodeql.issues)}`);

    const snapYaml = [
      "name: Snapshot",
      "on: [pull_request]",
      "permissions:",
      "  contents: read",
      "jobs:",
      "  snapshot:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: goreleaser/goreleaser-action@v6",
      "        with:",
      "          args: release --snapshot --clean",
    ].join("\n");
    const wfSnap = auditGithubWorkflowPermissions(".github/workflows/release-test.yml", snapYaml);
    assert.equal(wfSnap.jobs[0]?.isDeploy, false, "goreleaser --snapshot is not a deploy job");

    const coDir = repo({
      ".github/CODEOWNERS": "/src/ @team\n",
      ".github/workflows/ci.yml": "name: ci\n",
      "package.json": JSON.stringify({ name: "app" }),
    });
    const co = checkCodeownersCoverage(coDir, listFiles(coDir, { includeHidden: true }));
    assert.equal(co.outcome, "not_met");
    assert.ok(co.uncovered.some((u) => u.path === ".github/workflows/ci.yml"));
  });

  test("CI discovery skips pre-commit, uninstalled Python split-group lint tools, and uninstalled Go golangci-lint-action; emits installed tools only", () => {
    // 1. Python repo where ruff & mypy ARE installed (in requirements-dev.txt) + pre-commit must be ignored.
    const pyInstalledDir = repo({
      "pyproject.toml": '[project]\nname = "demo"\nversion = "0.1.0"\n',
      "requirements-dev.txt": "pytest==8.3.0\nruff==0.6.0\nmypy==1.11.0\n",
      "src/demo.py": "def f(x: int) -> int:\n    return x\n",
      "tests/test_demo.py": "def test_f():\n    assert True\n",
      ".github/workflows/tests.yaml": [
        "name: Tests",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: tox run",
        "  lint:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: pre-commit run --all-files",
        "      - run: ruff check src",
        "      - run: mypy src",
        "  bench:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: pytest --codspeed tests/",
      ].join("\n"),
    });
    const pyProfile = buildProfile(pyInstalledDir, pyInstalledDir, rubric);
    const pyCmds = discoverContract(pyProfile, pyInstalledDir, rubric, []);
    assert.ok(!pyCmds.some((c) => /pre-commit/.test(c.command)), "must never auto-discover pre-commit run");
    assert.ok(!pyCmds.some((c) => c.kind === "test" && /--codspeed|^tox\b/.test(c.command)), `must not pick codspeed or bare tox: ${pyCmds.map((c) => c.command).join(", ")}`);
    assert.ok(pyCmds.some((c) => c.kind === "lint" && /ruff check/.test(c.command)), "discovers ruff check lint when ruff is installed");
    assert.ok(pyCmds.some((c) => c.kind === "typecheck" && /mypy/.test(c.command)), "discovers mypy typecheck when mypy is installed");
    const sigs = staticSignals(pyInstalledDir, pyProfile, pyCmds);
    const ciSig = sigs.find((s) => s.id === "ci");
    assert.equal(ciSig?.found, true);
    assert.match(ciSig?.detail ?? "", /runs tests/, "tests.yaml + tox must be recognized as running tests");

    // 2. Python uv repo with split `--group lint` vs `--group tests` (ruff & mypy NOT installed by test install).
    const pySplitDir = repo({
      "pyproject.toml": [
        '[project]',
        'name = "splitapp"',
        'version = "0.1.0"',
        '[dependency-groups]',
        'tests = ["pytest>=8"]',
        'lint = ["ruff>=0.6", "mypy>=1.11"]',
      ].join("\n") + "\n",
      "uv.lock": "version = 1\n",
      "src/splitapp.py": "def f(x: int) -> int:\n    return x\n",
      "tests/test_split.py": "def test_f():\n    assert True\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: uv sync --group tests",
        "      - run: uv run pytest",
        "  lint:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: uv sync --group lint",
        "      - run: uv run ruff check src",
        "      - run: uv run mypy src",
      ].join("\n"),
    });
    const pySplitProfile = buildProfile(pySplitDir, pySplitDir, rubric);
    const pySplitCmds = discoverContract(pySplitProfile, pySplitDir, rubric, []);
    assert.ok(!pySplitCmds.some((c) => c.kind === "lint"), `split-group uninstalled ruff must not be emitted: ${JSON.stringify(pySplitCmds)}`);
    assert.ok(!pySplitCmds.some((c) => c.kind === "typecheck"), `split-group uninstalled mypy must not be emitted: ${JSON.stringify(pySplitCmds)}`);

    // 3. Go repo with golangci-lint-action and NO go.mod tool directive must NOT emit uninstalled golangci-lint run.
    const goNoToolDir = repo({
      "go.mod": "module example.com/router\ngo 1.24\n",
      "router.go": "package router\nfunc New() int { return 1 }\n",
      "router_test.go": 'package router\nimport "testing"\nfunc TestNew(t *testing.T) {}\n',
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  lint:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: golangci/golangci-lint-action@v6",
      ].join("\n"),
    });
    const goNoToolProfile = buildProfile(goNoToolDir, goNoToolDir, rubric);
    const goNoToolCmds = discoverContract(goNoToolProfile, goNoToolDir, rubric, []);
    assert.ok(!goNoToolCmds.some((c) => /golangci-lint/.test(c.command)), "must not emit bare golangci-lint run when golangci-lint is not in go.mod tools");

    // 3b. Go repo listing golangci-lint only in `require (...)` (not a `tool` directive) must NOT emit `go tool golangci-lint run`.
    const goRequireOnlyDir = repo({
      "go.mod": "module example.com/router\ngo 1.24\n\nrequire (\n\tgithub.com/golangci/golangci-lint/v2 v2.0.0\n)\n",
      "router.go": "package router\nfunc New() int { return 1 }\n",
      "router_test.go": 'package router\nimport "testing"\nfunc TestNew(t *testing.T) {}\n',
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  lint:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: golangci/golangci-lint-action@v6",
      ].join("\n"),
    });
    const goRequireOnlyProfile = buildProfile(goRequireOnlyDir, goRequireOnlyDir, rubric);
    const goRequireOnlyCmds = discoverContract(goRequireOnlyProfile, goRequireOnlyDir, rubric, []);
    assert.ok(!goRequireOnlyCmds.some((c) => /golangci-lint/.test(c.command)), "require (...) entry must not be mistaken for a go.mod tool directive");

    // 4. Go repo declaring golangci-lint in a go.mod `tool (...)` block DOES emit hermetic `go tool golangci-lint run`.
    const goToolDir = repo({
      "go.mod": "module example.com/router\ngo 1.24\n\ntool (\n\tgithub.com/golangci/golangci-lint/v2/cmd/golangci-lint\n)\n",
      "router.go": "package router\nfunc New() int { return 1 }\n",
      "router_test.go": 'package router\nimport "testing"\nfunc TestNew(t *testing.T) {}\n',
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  lint:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: go tool golangci-lint run",
      ].join("\n"),
    });
    const goToolProfile = buildProfile(goToolDir, goToolDir, rubric);
    const goToolCmds = discoverContract(goToolProfile, goToolDir, rubric, []);
    assert.ok(goToolCmds.some((c) => c.kind === "lint" && c.command === "go tool golangci-lint run"), "emits go tool golangci-lint run when declared in go.mod tool block");
  });

  test("Rust edition2024 / MSRV mismatch is diagnosed cleanly as missing_tool", () => {
    const out = "error: failed to parse manifest at `/work/Cargo.toml`\nCaused by:\n  feature `edition2024` is required\n  The package requires the Cargo feature called `edition2024`, but that feature is not stabilized in this version of Cargo (1.82.0).";
    const d = diagnose(out, false, "install", 101);
    assert.equal(d.cause, "missing_tool");
    assert.match(d.detail, /edition2024|MSRV|Rust/i);
  });
});

describe("report/roadmap/capReasons/maturity.next/instructions/inconclusive faults/exempt/semver/proto", () => {
  test("namesPackage retains github.com/redis/rueidis and github.com/slack-go/slack, and scopedCommand preserves venv export prefix", () => {
    const dir = repo({
      "go.mod": "module example.com/app\ngo 1.24\nrequire (\n\tgithub.com/redis/rueidis v1.0.50\n\tgithub.com/slack-go/slack v0.15.0\n)\n",
    });
    const c = comp({ id: "app", path: ".", language: "go", manifest: "go.mod", lockfile: "go.sum" });
    const stores = detectBackingStores(dir, c, ["go.mod"]);
    assert.ok(stores.includes("redis"), `github.com/redis/rueidis detected as redis: ${JSON.stringify(stores)}`);

    const cmd = `export PATH="/work/.readiness-venv/bin:$PATH" VIRTUAL_ENV="/work/.readiness-venv"; pytest -q`;
    const scoped = scopedCommand(cmd, ".", ["tests/test_a.py"]);
    assert.ok(scoped?.startsWith(`export PATH="/work/.readiness-venv/bin:$PATH" VIRTUAL_ENV="/work/.readiness-venv"; `), `venv export prefix preserved: ${scoped}`);
    assert.ok(scoped?.includes("tests/test_a.py"));
  });

  test("componentCaps preserves real L3 condition ids, maturity.next populates met/unmet, exempt library displays exempt (library), and inconclusive faults are not serialized as not_run", () => {
    const audit = makeAudit({
      rubric: rubric.version,
      components: [{ id: "router", share: 1, test: "pass", lint: "pass", faults: "pass", archetype: "library" }],
    });
    audit.evidence.push({
      id: "ev-099",
      at: "2026-10-27T15:00:00.000Z",
      checkId: "verify.behavioral_oracle",
      condition: "faults",
      component: "router",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "inconclusive",
      summary: "caught 19 of 30 planted faults (63%): inconclusive",
      estimate: { caught: 19, decided: 30, planted: 30, rate: 0.63, low: 0.45, high: 0.78, verdict: "inconclusive", carried: 0, carriedCaught: 0 },
      supersededBy: audit.evidence.find((e) => e.condition === "faults")?.id,
    });
    const report = reportFor(audit);
    assert.equal(report.maturity.level, 2);
    const routerCaps = report.components.included[0].capReasons;
    assert.ok(routerCaps.some((c) => c.condition !== "outcomes"), `componentCaps must preserve real L3 condition ids: ${JSON.stringify(routerCaps)}`);
    assert.ok((report.maturity.next?.met.length ?? 0) + (report.maturity.next?.unmet.length ?? 0) > 0, "maturity.next must populate met/unmet");
    const emuCheck = report.details.checks.find((c) => c.id === "service.emulated_deps");
    assert.match(emuCheck?.result ?? "", /exempt \(library\): router/);
    const ev099 = report.details.evidence.find((e) => e.id === "ev-099");
    assert.equal(ev099?.result, "inconclusive");
    assert.notEqual(ev099?.where, "not run");
  });

  test("instructions off-by-one is fixed and 0-ran install-failed instructions are never marked met", () => {
    const auditFailedInstall = makeAudit({
      rubric: rubric.version,
      components: [{ id: "codec", share: 1, test: "fail", archetype: "library" }],
      instructions: [
        { id: "ins-001", source: "README.md", line: 10, kind: "command", text: "cargo test", category: "replay", staticResult: "pass", result: "not_run", reason: "not replayed because the install failed", rule: "replay-install" },
        { id: "ins-002", source: "README.md", line: 12, kind: "command", text: "cargo check", category: "replay", staticResult: "pass", result: "not_run", reason: "not replayed because the install failed", rule: "replay-install" },
      ],
    });
    const rs1 = repoStates(auditFailedInstall, rubric);
    assert.notEqual(rs1.instructions.state, "met", "0/2 ran because install failed must not score instructions: met");

    const auditListedFail = makeAudit({
      rubric: rubric.version,
      components: [{ id: "app", share: 1, test: "pass", archetype: "library" }],
      instructions: [
        { id: "ins-001", source: "README.md", line: 1, kind: "path", text: "README.md", category: "path", staticResult: "pass", result: "pass", rule: "path-exists" },
        { id: "ins-002", source: "README.md", line: 2, kind: "path", text: "missing.md", category: "path", staticResult: "fail", result: "fail", reason: "missing", rule: "path-exists" },
        { id: "ins-003", source: "README.md", line: 3, kind: "command", text: "pip install x", category: "skipped", staticResult: "pass", result: "not_run", rule: "consumer" },
      ],
    });
    const rs2 = repoStates(auditListedFail, rubric);
    assert.match(rs2.instructions.reason, /^1 of 3 instruction items check out/, "failed listed item must not be counted as passing");
  });

  test("roadmap does not block repo-wide L3/L4 steps on inactive component faults and does not claim a single L3 step alone reaches Level 3", () => {
    const audit = makeAudit({
      rubric: rubric.version,
      components: [
        { id: "server", share: 0.96, test: "pass", lint: "pass", faults: "pass", archetype: "library" },
        { id: "testx", share: 0.04, test: "pass", lint: "pass", faults: "fail", archetype: "library" },
      ],
    });
    audit.evidence.push({
      id: "ev-098",
      at: "2026-10-27T15:00:00.000Z",
      checkId: "safety.blast_radius",
      condition: "safety.blast_radius",
      component: "*",
      strength: "static",
      where: "static",
      result: "fail",
      summary: "missing CODEOWNERS",
    });
    const comps = audit.profile!.components;
    const states = new Map(comps.map((c) => [c.id, componentStates(audit, rubric, c.id)]));
    const { roadmap } = updateRoadmap(null, {
      audit,
      rubric,
      components: comps,
      states,
      active: new Set(["server"]),
      outcomes: null,
      computedLevels: new Map([
        ["server", 2],
        ["testx", 1],
      ]),
    });
    const blast = roadmap.items.find((i) => i.id === "safety.blast_radius:repo");
    assert.ok(blast, "blast_radius step generated");
    assert.ok(!blast!.dependsOn.includes("faults:testx"), `repo-wide L3 step must not wait on inactive testx faults: ${blast!.dependsOn}`);
    assert.match(blast!.unlocks, /contributes toward/i, `single L3 step must not claim to unlock Level 3 alone: ${blast!.unlocks}`);
  });

  test("open semver ranges are not pinned, proto validator accepts extension-only .proto files, and bare cargo test matches cargo test --workspace", async () => {
    assert.equal(isPinnedSemver(">= 18"), false);
    assert.equal(isPinnedSemver("*"), false);
    assert.equal(isPinnedSemver("latest"), false);
    assert.equal(isPinnedSemver("20.11.1"), true);
    assert.equal(isPinnedSemver("20.x"), true);

    const protoDir = repo({
      "proto/annotations.proto": 'syntax = "proto3";\npackage demo;\nimport "google/protobuf/descriptor.proto";\nextend google.protobuf.MessageOptions {\n  string tag = 50001;\n}\n',
    });
    const r = await checkMigrationsAndContracts({
      classification: makeClassification({ component: "svc", archetype: "service" }),
      tree: protoDir,
      files: ["proto/annotations.proto"],
    });
    assert.equal(r.outcome, "pass");

    assert.equal(instructionKey("cargo test", protoDir, "."), instructionKey("cargo test --locked --offline -q --workspace", protoDir, "."));
  });
});
