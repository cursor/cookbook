import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { checkOnly, discoverContract, toolSetup } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose, failingPart } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { structuralArtifacts } from "../skill/agent-readiness/scripts/lib/discover/inventory.ts";
import { addEvidence, currentEvidence } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import { pageNumbers } from "../skill/agent-readiness/scripts/lib/format.ts";
import { replayInstructions } from "../skill/agent-readiness/scripts/lib/instructions.ts";
import { clippyDeclared, rustCovered } from "../skill/agent-readiness/scripts/lib/languages/rust.ts";
import { safetyGuidanceOf } from "../skill/agent-readiness/scripts/lib/model.ts";
import { buildProfile, detectPackageManager } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { newBudget, replay } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates, repoStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import {
  checkApiBreakingDiff,
  checkExternalApiFidelity,
  checkMigrationsAndContracts,
  checkOfflineStubs,
  componentMigrationFiles,
  detectMigrationCommand,
  discoverApiSpecs,
} from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { scoreDriveApp, staticSignals, targetedSignal } from "../skill/agent-readiness/scripts/lib/signals.ts";
import { instructionItems } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import type { ContractCommand, Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// Regressions for zero-assessed components, package managers, instructions,
// service checks, API specs, Rust coverage, and report accuracy.

const rubric = loadRubric(latestRubricVersion());
const tempDirs: string[] = [];

function repo(files: Record<string, string>, prefix = "field-batch-6-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("zero-assessed-components correctness", () => {
  test("0 assessed components emits not-assessed checks (never green passed badges), fixes coverageLine, defaultAsk, Level 1 roadmap copy, and blast_radius", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1, assessed: false }] });
    audit.blastRadius = {
      checkId: "safety.blast_radius",
      branchProtection: { status: "unverified", source: "none", detail: "no branch protection config" },
      codeowners: { status: "missing", path: null, coveredPaths: [], uncoveredSensitivePaths: ["src/"], detail: "no CODEOWNERS file" },
      ciPermissions: { status: "pass", workflowsChecked: 0, excessiveWriteWorkflows: [], staticCloudSecretWorkflows: [], detail: "no workflows" },
      outcome: "not_met",
      summary: "blast radius controls incomplete: no CODEOWNERS",
    };
    addEvidence(audit, {
      checkId: "safety.blast_radius",
      condition: "safety.blast_radius",
      component: "*",
      strength: "static",
      where: "static",
      result: "fail",
      summary: "blast radius controls incomplete: no CODEOWNERS",
    });

    const report = reportFor(audit);
    const html = renderHtml(report);
    const md = renderMarkdown(report, rubric);

    const coldReplay = report.details.checks.find((c) => c.id === "bootstrap.cold_replay")!;
    assert.equal(coldReplay.ok, null);
    assert.equal(coldReplay.result, "not assessed");

    const oracle = report.details.checks.find((c) => c.id === "verify.behavioral_oracle")!;
    assert.equal(oracle.ok, null);
    assert.equal(oracle.result, "not assessed");

    const blast = report.details.checks.find((c) => c.id === "safety.blast_radius")!;
    assert.equal(blast.ok, false, "safety.blast_radius reflects repo-level fail evidence even with 0 assessed components");
    assert.match(blast.result, /CODEOWNERS|blast radius/i);

    assert.doesNotMatch(html, /bootstrap\.cold_replay[\s\S]{0,600}<span class="ok"><strong>passed<\/strong>/);
    assert.doesNotMatch(report.executive.coverage, /Partial coverage|covers 0 components/i);
    assert.doesNotMatch(report.executive.ask, /which component this audit should cover/i);
    assert.doesNotMatch(md, /### Level 1[^\n]*\n[\s\S]{0,200}Its steps are added once the level below it is reached/);
    assert.doesNotMatch(html, /Level 1[^<]*<\/h3>[\s\S]{0,300}Its steps are added once the level below it is reached/);
  });

  test("replay() on 0 assessed components resolves waiting-for-replay static instructions cleanly and keeps AGENTS.md ok: true", async () => {
    const dir = repo({
      "AGENTS.md": "# Agent Guide\n\nRun `swift test` to verify changes.\n",
      "Package.swift": "// swift-tools-version: 5.9\n",
    });
    const audit = makeAudit({ components: [{ id: "app", share: 1, assessed: false }] });
    audit.instructions = [
      {
        id: "ins-001",
        source: "AGENTS.md",
        line: 3,
        kind: "command",
        text: "swift test",
        category: "replay",
        staticResult: "pass",
        result: "not_run",
        reason: "waiting for replay",
        rule: "replay",
      },
    ];
    audit.assets = [{ kind: "agents_md", path: "AGENTS.md", lastChanged: "2026-12-09", status: "1 command not checked", ok: false, authors: [] }];

    await replay(audit, dir, dir, rubric, {
      runtime: "auto",
      budgetComponentMinutes: 5,
      budgetTotalMinutes: 10,
      mutants: false,
      instructions: true,
      heldOut: false,
      log: () => {},
    });

    assert.equal(audit.instructions[0].category, "skipped");
    assert.equal(audit.instructions[0].rule, "no-assessed-component");
    assert.doesNotMatch(audit.instructions[0].reason ?? "", /waiting for replay/i);
    assert.equal(audit.assets[0].ok, true);
    assert.match(audit.assets[0].status, /no component could be assessed/i);
  });

  test("scoreDriveApp guards 0 assessed components and contract list prints a clear empty message", () => {
    const dir = repo({ "Package.swift": "// swift-tools-version: 5.9\n" });
    const profile: Profile = {
      repoType: "single",
      packageManager: null,
      lockfiles: [],
      manifests: ["Package.swift"],
      ciFiles: [],
      instructionFiles: [],
      environmentJson: null,
      components: [
        {
          id: "app",
          path: ".",
          language: "other",
          stack: "swift",
          toolchain: "Swift",
          manifest: "Package.swift",
          lockfile: null,
          scripts: {},
          changeShare: 1,
          changes: 1,
          assessed: false,
          notAssessedReason: "Swift isn't supported yet",
        },
      ],
      satellites: [],
      toolchain: { pinned: false, files: [], missing: [] },
      historyDays: 90,
      totalChanges: 1,
    };
    const drive = scoreDriveApp(dir, profile, []);
    assert.equal(drive.signal.found, null);
    assert.equal(drive.signal.detail, "no component was assessed");

    const cli = join(import.meta.dirname, "..", "skill", "agent-readiness", "scripts", "readiness.ts");
    const gitRepo = repo({ "Package.swift": "// swift-tools-version: 5.9\n" }, "field-batch-6-cli-");
    execFileSync("git", ["init", "-q"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitRepo });
    execFileSync("git", ["add", "."], { cwd: gitRepo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: gitRepo });
    execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, "init", "--repo", gitRepo, "--tier", "local-exec"], { stdio: "pipe" });
    execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, "scan", "--repo", gitRepo], { stdio: "pipe" });
    const out = execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, "contract", "list", "--repo", gitRepo], { encoding: "utf8" });
    assert.match(out, /No commands in contract\./);
  });
});

describe("package manager, lockfile drift, test signals & attribution", () => {
  test("detectPackageManager uses CI workflow signals to disambiguate stale bun.lockb vs active package-lock.json", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "app", scripts: { build: "tsc" } }),
      "bun.lockb": "stale",
      "package-lock.json": "{}",
      ".github/workflows/ci.yml": "jobs:\n  build:\n    steps:\n      - uses: actions/setup-node@v4\n        with:\n          cache: npm\n      - run: npm ci\n      - run: npm run build\n",
    });
    assert.equal(detectPackageManager(dir), "npm");

    // Explicit packageManager field still takes precedence over CI and lockfiles.
    const pinnedDir = repo({
      "package.json": JSON.stringify({ name: "app", packageManager: "pnpm@9.0.0" }),
      "bun.lockb": "stale",
      "package-lock.json": "{}",
      ".github/workflows/ci.yml": "jobs:\n  build:\n    steps:\n      - run: npm ci\n",
    });
    assert.equal(detectPackageManager(pinnedDir), "pnpm");
  });

  test("attribute() attributes Bun frozen-lockfile drift and deterministic TS2345 build errors to repo even without pinned toolchain", () => {
    const bunOut = "bun install v1.1.38\nerror: lockfile had changes, but lockfile is frozen\n";
    const bunAttr = attribute({
      kind: "install",
      where: "disposable_vm",
      result: "fail",
      timedOut: false,
      summary: "install failed",
      outputTail: bunOut,
      diagnosis: diagnose(bunOut, false, "install", 1),
      context: { pinned: false, toolchain: { ok: true, what: "bun 1.1.38" }, tier: "manifest", confidence: "declared" },
    });
    assert.equal(bunAttr?.verdict, "repo");

    const tsOut = "src/query.ts(42,11): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.\n";
    const buildAttr = attribute({
      kind: "build",
      where: "disposable_vm",
      result: "fail",
      timedOut: false,
      summary: "build failed",
      outputTail: tsOut,
      diagnosis: diagnose(tsOut, false, "build", 2),
      context: { pinned: false, toolchain: { ok: true, what: "node v22" }, tier: "manifest", confidence: "declared" },
    });
    assert.equal(buildAttr?.verdict, "repo");

    // Unpinned container with Bun frozen-lockfile message stays undetermined (version-sensitive in audit-picked image).
    const bunContainerAttr = attribute({
      kind: "install",
      where: "container",
      result: "fail",
      timedOut: false,
      summary: "install failed",
      outputTail: bunOut,
      diagnosis: diagnose(bunOut, false, "install", 1),
      context: { pinned: false, toolchain: { ok: true, what: "bun 1.1.38" }, tier: "manifest", confidence: "declared" },
    });
    assert.equal(bunContainerAttr?.verdict, "undetermined");

    // Opaque build failure (even mentioning a node_modules .js stack frame) with unpinned toolchain stays undetermined.
    const opaqueOut = "Build script exited with code 1\n    at compile (/work/node_modules/bundler/index.js:12:4)\n";
    const opaqueAttr = attribute({
      kind: "build",
      where: "disposable_vm",
      result: "fail",
      timedOut: false,
      summary: "build failed",
      outputTail: opaqueOut,
      diagnosis: diagnose(opaqueOut, false, "build", 1),
      context: { pinned: false, toolchain: { ok: true, what: "node v22" }, tier: "manifest", confidence: "declared" },
    });
    assert.equal(opaqueAttr?.verdict, "undetermined");
  });

  test("testSignals ignores npm init placeholder test script so 0-test repos score not_met instead of unknown", () => {
    const dir = repo({
      "package.json": JSON.stringify({
        name: "no-tests-app",
        scripts: { test: 'echo "Error: no test specified" && exit 1', build: "echo ok" },
      }),
      "package-lock.json": "{}",
      "src/index.js": "export const x = 1;\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const comp = profile.components[0];
    assert.equal(comp.testFiles, 0);
    assert.deepEqual(comp.testSignals ?? [], []);
  });
});

describe("instruction verification, static evidence & safety", () => {
  test("README phantom npm run script fails with script-exists (not consumer skip), dev heading overrides earlier consumer occurrence, and publish/upgrade/--live are blocked from replay", () => {
    const dir = repo({
      "package.json": JSON.stringify({
        name: "sample-app",
        scripts: { build: "tsc", test: "node --test" },
      }),
      "package-lock.json": "{}",
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
      "src/lib.rs": "pub fn ok() -> bool { true }\n",
      "README.md": [
        "# Sample App",
        "",
        "## Usage",
        "```bash",
        "npm run phantom-script",
        "npm run test",
        "cargo publish",
        "uv lock --upgrade",
        "pytest --live",
        "```",
        "",
        "## Contributing",
        "```bash",
        "npm run test",
        "cargo publish",
        "uv lock --upgrade",
        "pytest --live",
        "```",
      ].join("\n"),
    });
    const profile = buildProfile(dir, dir, rubric);
    const items = instructionItems(dir, profile);

    const phantom = items.find((i) => i.text === "npm run phantom-script");
    assert.ok(phantom, "phantom script extracted");
    assert.equal(phantom.result, "fail");
    assert.equal(phantom.rule, "script-exists");

    const testItem = items.find((i) => i.text === "npm run test");
    assert.ok(testItem, "Contributing npm run test was not dropped by earlier Usage occurrence");
    assert.notEqual(testItem.rule, "consumer");

    const pub = items.find((i) => i.text === "cargo publish");
    assert.equal(pub?.category, "risky");
    assert.equal(pub?.result, "not_run");

    const upgrade = items.find((i) => i.text === "uv lock --upgrade");
    assert.equal(upgrade?.category, "skipped");
    assert.equal(upgrade?.result, "not_run");

    const live = items.find((i) => i.text === "pytest --live");
    assert.equal(live?.category, "needs_access");
    assert.equal(live?.rule, "live-test");
  });

  test("instructionsMetReason, repoStates 0-of-N install skip, per-component notInstalled, non-colliding static evidence, checkOnly rustfmt/cargo fmt, and safetyGuidanceOf", async () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.instructions = [
      { id: "ins-001", source: "AGENTS.md", line: 1, kind: "path", text: "README.md", category: "replay", staticResult: "pass", result: "pass", rule: "path-exists" },
      { id: "ins-002", source: "AGENTS.md", line: 2, kind: "command", text: "npm ci", category: "install", staticResult: "pass", result: "pass", rule: "install-static" },
      { id: "ins-003", source: "AGENTS.md", line: 3, kind: "command", text: "npm test", category: "replay", staticResult: "pass", result: "not_run", reason: "not replayed because the install failed", rule: "replay-install" },
    ];
    const rs = repoStates(audit, rubric);
    assert.equal(rs.instructions.state, "unknown", "0 of N runnable commands executed must not score met just because path-exists/install-static passed");

    // Replayed-and-inconclusive command must not be described as needs access / risky.
    audit.instructions = [
      { id: "ins-004", source: "README.md", line: 3, kind: "command", text: "npm test", category: "replay", staticResult: "pass", result: "not_run", reason: "not proven: Error: no test specified", rule: "replay-environment" },
    ];
    const rs2 = repoStates(audit, rubric);
    assert.doesNotMatch(rs2.instructions.reason, /needs access, runs long or is risky/i);

    // Static context.instructions_verified rows with distinct command discriminators do not supersede each other.
    const ev1 = addEvidence(audit, { checkId: "context.instructions_verified", condition: "instructions", command: "AGENTS.md:3 npm run bad", strength: "static", where: "static", result: "fail", summary: "AGENTS.md:3 bad" });
    const ev2 = addEvidence(audit, { checkId: "context.instructions_verified", condition: "instructions", command: "README.md:5 ./missing.sh", strength: "static", where: "static", result: "fail", summary: "README.md:5 missing" });
    const cur = currentEvidence(audit).filter((e) => e.id === ev1.id || e.id === ev2.id);
    assert.equal(cur.length, 2, "distinct static instruction rows must not supersede each other");

    // Per-component notInstalled resolver replays commands for installed components while skipping failed ones.
    const dir = repo({ "AGENTS.md": "ok\n", "rust-core/Cargo.toml": "[package]\nname='x'\nversion='0.1.0'\n" });
    const ranCmds: string[] = [];
    const ex: Executor = {
      where: "disposable_vm",
      strength: "clean_replay",
      root: dir,
      image: null,
      imageSource: null,
      exec: async (cmd) => {
        ranCmds.push(cmd);
        return { exitCode: 0, timedOut: false, durationMs: 5, output: "ok" };
      },
      offline: () => true,
      online: () => true,
      networkOff: null,
      close: () => {},
    };
    audit.instructions = [
      { id: "ins-005", source: "AGENTS.md", line: 1, kind: "command", text: "uv run pytest", category: "replay", staticResult: "pass", result: "not_run", reason: "waiting for replay", rule: "replay" },
      { id: "ins-006", source: "AGENTS.md", line: 2, kind: "command", text: "cargo test", cwd: "rust-core", category: "replay", staticResult: "pass", result: "not_run", reason: "waiting for replay", rule: "replay" },
    ];
    await replayInstructions(audit, ex, dir, newBudget(5, 5), [], (_cwd, cmd) => (cmd.startsWith("uv ") ? {} : null));
    assert.deepEqual(ranCmds, ["cargo test"]);
    assert.equal(audit.instructions[0].rule, "replay-install");
    assert.equal(audit.instructions[1].result, "pass");

    // checkOnly rewrites cargo fmt (including +toolchain), and rustfmt.
    assert.equal(checkOnly("cargo fmt", {}, null).command, "cargo fmt --check");
    assert.equal(checkOnly("cargo +nightly fmt", {}, null).command, "cargo +nightly fmt --check");
    assert.equal(checkOnly("rustfmt src/lib.rs", {}, null).command, "rustfmt --check src/lib.rs");

    // safetyGuidanceOf must not recommend "waive" for a secret solely because the file is under docs/.
    audit.safety = [{ id: "saf-001", kind: "secret", file: "docs/setup.md", line: 12, detail: "url_credential in docs/setup.md", blocking: false }];
    const guidance = safetyGuidanceOf(audit);
    assert.equal(guidance[0]?.recommended, "fix");
  });
});

describe("service checks, API specs & Rust coverage", () => {
  test("NON_APPLY_MIGRATION_SCRIPT excludes helper scripts, componentMigrationFiles checks root supabase/migrations, and docs/api/openapi.yml is discovered", async () => {
    const dir = repo({
      "backend/package.json": JSON.stringify({ name: "backend" }),
      "supabase/migrations/001_init.sql": "CREATE TABLE users (id int);\n",
      "docs/api/openapi.yml": "openapi: 3.0.3\ninfo:\n  title: API\n  version: 1.0.0\npaths:\n  /health:\n    get:\n      responses:\n        '200':\n          description: ok\n",
    });

    assert.equal(detectMigrationCommand(dir, "backend", { "migrate:combine": "node scripts/combine.js", "migrations:generate": "node gen.js", "db:merge-migrations": "cat *.sql" }), null);
    assert.equal(detectMigrationCommand(dir, "backend", { "db:migrate": "prisma migrate deploy" }), "npm run db:migrate");

    const files = ["backend/package.json", "frontend/package.json", "supabase/migrations/001_init.sql", "docs/api/openapi.yml"];
    assert.deepEqual(componentMigrationFiles(files, "backend", { allowRootFallback: true, otherComponentPaths: ["frontend"] }), ["supabase/migrations/001_init.sql"]);
    assert.deepEqual(componentMigrationFiles(files, "frontend", { allowRootFallback: false, otherComponentPaths: ["backend"] }), []);
    assert.deepEqual(componentMigrationFiles(files, "backend", { allowRootFallback: true, otherComponentPaths: ["."] }), [], "must not inherit root migrations when a root `.` component owns them");
    assert.deepEqual(structuralArtifacts(files, ".").apiSpecs, ["docs/api/openapi.yml"]);
    assert.deepEqual(discoverApiSpecs(files, ".").map((s) => s.path), ["docs/api/openapi.yml"]);

    const backendCls: ArchetypeClassification = {
      component: "backend",
      path: "backend",
      archetype: "service",
      source: "structural",
      exempt: null,
      settleBy: null,
      signals: ["express"],
      backingStores: ["postgres"],
      externalApis: [],
      requiresServiceGates: true,
    };
    const frontendCls: ArchetypeClassification = {
      component: "frontend",
      path: "frontend",
      archetype: "app",
      source: "structural",
      exempt: null,
      settleBy: null,
      signals: ["react-dom"],
      backingStores: [],
      externalApis: [],
      requiresServiceGates: true,
    };
    const nonDbApiCls: ArchetypeClassification = {
      component: "api",
      path: "api",
      archetype: "service",
      source: "structural",
      exempt: null,
      settleBy: null,
      signals: ["express"],
      backingStores: [],
      externalApis: [],
      requiresServiceGates: true,
    };
    const policy = { archetype: "service" as const, inheritRoot: false, backingStores: [], commands: [], sandboxSkipTags: [], maxSkippedOffline: 0 };

    // sam-lms shape: DB-backed backend inherits root supabase/migrations, stateless frontend does NOT.
    const backendMig = await checkMigrationsAndContracts({
      classification: backendCls,
      tree: dir,
      files,
      migrationCommand: null,
      otherComponentPaths: ["frontend"],
    });
    assert.equal(backendMig.outcome, "not_met", "DB-backed backend inherits root supabase/migrations");

    const frontendMig = await checkMigrationsAndContracts({
      classification: frontendCls,
      tree: dir,
      files,
      migrationCommand: null,
      otherComponentPaths: ["backend"],
    });
    assert.equal(frontendMig.outcome, "pass", "stateless frontend app must not inherit root supabase/migrations");

    // Root + subfolder shape (e.g. root Rails app + web/ + api/): neither subfolder inherits root migrations.
    const rootOwnedFiles = ["Gemfile", "db/migrations/001_create.rb", "web/package.json", "api/package.json"];
    const rootOwnedWeb = await checkMigrationsAndContracts({
      classification: { ...frontendCls, component: "web", path: "web" },
      tree: dir,
      files: rootOwnedFiles,
      migrationCommand: null,
      otherComponentPaths: [".", "api"],
    });
    assert.equal(rootOwnedWeb.outcome, "pass", "subfolder web does not inherit root migrations owned by `.`");
    const rootOwnedApi = await checkMigrationsAndContracts({
      classification: { ...backendCls, component: "api", path: "api" },
      tree: dir,
      files: rootOwnedFiles,
      migrationCommand: null,
      otherComponentPaths: [".", "web"],
    });
    assert.equal(rootOwnedApi.outcome, "pass", "even DB-backed subfolder api does not inherit root migrations owned by `.`");

    // Multi-component repo with web + api without DB stores: neither falsely fails on root migrations.
    const nonDbApiMig = await checkMigrationsAndContracts({
      classification: nonDbApiCls,
      tree: dir,
      files: ["web/package.json", "api/package.json", "migrations/001.sql"],
      migrationCommand: null,
      otherComponentPaths: ["web"],
    });
    assert.equal(nonDbApiMig.outcome, "pass", "non-DB api in multi-app repo does not falsely fail on root migrations");

    const stubs = checkOfflineStubs({
      classification: nonDbApiCls,
      policy,
      tree: dir,
      files,
      networkOff: true,
      offlineTestOutput: "",
      offlineTestPassed: false,
      hasTestCommand: false,
    });
    assert.equal(stubs.outcome, "pass", "service with externalApis: [] does not fail offline_stubs solely because hasTestCommand is false");
    assert.equal(stubs.details?.staticNoDeps, true, "no-deps pass marks staticNoDeps so replay records static strength");

    const ext = checkExternalApiFidelity({ classification: nonDbApiCls, policy, tree: dir, files });
    assert.equal(ext.outcome, "exempt");
    assert.equal(ext.exempt, undefined, "service with no external APIs is not stamped library_component");

    const brk = checkApiBreakingDiff({ classification: nonDbApiCls, repo: dir, tree: dir, files: ["backend/package.json"] });
    assert.equal(brk.outcome, "exempt");
    assert.equal(brk.exempt, undefined, "service with no API specs is not stamped library_component");
  });

  test("verify.canonical_interface preserves lint/build failure evidence when no test command exists", () => {
    const audit = makeAudit({ components: [{ id: "web", share: 1 }] });
    audit.contract = [
      { id: "cmd-web-install", kind: "install", component: "web", cwd: ".", command: "npm ci", source: "readiness", reason: "install", timeoutSec: 60 },
      { id: "cmd-web-build", kind: "build", component: "web", cwd: ".", command: "npm run build", source: "package.json", reason: "build", timeoutSec: 60 },
    ];
    audit.evidence = [];
    const buildEv = addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.build",
      component: "web",
      contractId: "cmd-web-build",
      kind: "build",
      command: "npm run build",
      strength: "clean_replay",
      where: "container",
      result: "fail",
      summary: "build failed: TS2345",
      outputTail: "src/app.ts(5,1): error TS2345: wrong type\n",
    });
    const st = componentStates(audit, rubric, "web");
    assert.equal(st.commands.state, "not_met");
    assert.ok(st.commands.evidence.includes(buildEv.id), "states.commands preserves failing build evidence even with no test command");
  });

  test("rustCovered includes all crate src/*.rs files when both tests/*.rs and inline #[cfg(test)] exist, clippyDeclared reads AGENTS.md, and toolSetup checks audit.contract", () => {
    const dir = repo({
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
      "AGENTS.md": "Run `cargo clippy --all-targets` before opening a PR.\n",
      "src/lib.rs": "pub mod a;\npub mod b;\n",
      "src/a.rs": "pub fn a() -> i32 { 1 }\n#[cfg(test)]\nmod tests { #[test] fn t() { assert_eq!(super::a(), 1); } }\n",
      "src/b.rs": "pub fn b() -> i32 { 2 }\n",
      "tests/integration.rs": "use demo::b::b;\n#[test] fn it_works() { assert_eq!(b(), 2); }\n",
    });
    const files = ["Cargo.toml", "AGENTS.md", "src/lib.rs", "src/a.rs", "src/b.rs", "tests/integration.rs"];
    const covered = rustCovered(dir, ".", ["tests/integration.rs"], files);
    assert.ok(covered.includes("src/a.rs"));
    assert.ok(covered.includes("src/b.rs"), "src/b.rs must be eligible for fault planting when tests/integration.rs exists alongside inline #[cfg(test)]");

    // src/tests/*.rs is a unit-test module, NOT a crate-root tests/*.rs integration test.
    const unitOnly = rustCovered(dir, ".", ["src/tests/unit.rs"], ["Cargo.toml", "src/lib.rs", "src/a.rs", "src/b.rs", "src/tests/unit.rs"]);
    assert.deepEqual(unitOnly, ["src/a.rs"], "src/tests/*.rs does not promote unrelated src/b.rs when inline #[cfg(test)] exists");

    assert.equal(clippyDeclared(dir, "."), "AGENTS.md");

    // Even without clippyDeclared, an explicit cargo clippy command in audit.contract triggers clippy setup.
    const noDocDir = repo({
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\n',
      "src/lib.rs": "pub fn x() -> i32 { 1 }\n",
    });
    const profile = buildProfile(noDocDir, noDocDir, rubric);
    const customContract: ContractCommand[] = [
      { id: "cmd-demo-lint", kind: "lint", component: profile.components[0].id, cwd: ".", command: "cargo clippy -- -D warnings", source: "agent", reason: "lint", timeoutSec: 120 },
    ];
    const setup = toolSetup(profile, noDocDir, undefined, customContract);
    assert.ok(setup.some((t) => t.tool === "clippy"));
  });
});

describe("universal signals & report polish", () => {
  test("env_sample supports Rust/Swift, ignores GITHUB_STEP_SUMMARY, recognizes # KEY= templates; isolation ignores shell comments/echo; targetedSignal resolves npm run <script>", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "app", scripts: { "test:unit": "vitest run", test: "echo placeholder" } }),
      "package-lock.json": "{}",
      "src/main.rs": 'fn main() { let _ = std::env::var("RUST_API_KEY"); let _ = option_env!("BUILD_TAG"); let _ = env!("CARGO_PKG_VERSION"); let _ = env!("CARGO_MANIFEST_DIR"); let _ = env!("OUT_DIR"); let _ = option_env!("TARGET"); let _ = std::env::var("GITHUB_STEP_SUMMARY"); }\n',
      "src/App.swift": 'let token = ProcessInfo.processInfo.environment["SWIFT_TOKEN"]\n',
      ".env.example": "RUST_API_KEY=\n# BUILD_TAG=dev\n# SWIFT_TOKEN=optional\n",
      "scripts/dev.sh": "#!/bin/sh\n# Connects to localhost:5432\necho \"Visit http://localhost:3000\"\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const contract: ContractCommand[] = [
      { id: "cmd-test", kind: "test", component: profile.components[0].id, cwd: ".", command: "npm run test:unit", source: "package.json", reason: "test", timeoutSec: 60 },
    ];
    const sigs = staticSignals(dir, profile, contract);
    const env = sigs.find((s) => s.id === "env_sample")!;
    assert.equal(env.found, true, `env_sample should cover Rust+Swift vars via # KEY= templates and ignore GITHUB_STEP_SUMMARY & Cargo compile-time vars: ${env.detail}`);
    assert.doesNotMatch(env.detail, /GITHUB_STEP_SUMMARY|CARGO_PKG_VERSION|CARGO_MANIFEST_DIR|OUT_DIR|TARGET/);

    const iso = sigs.find((s) => s.id === "isolation")!;
    assert.equal(iso.found, true, `comments and echo lines in shell scripts must not trigger fixed-port collision: ${iso.detail}`);

    const targeted = targetedSignal(profile, contract);
    assert.equal(targeted.found, true, `targetedSignal resolves npm run test:unit -> vitest: ${targeted.detail}`);
  });

  test("rustup stderr filtered in toolchains, explain scopes * commands & avoids 'and not run', disposable_vm copy fixed, pageNumbers avoids stutter, JS roadmap avoids pytest, 0-commit fallback labeled, Go ok  \\t parsed", () => {
    const audit = makeAudit({ components: [{ id: "web", share: 1, test: "not_run" }] });
    audit.profile!.components[0].language = "ts";
    audit.profile!.totalChanges = 0;
    audit.environment.containerRuntime = null;
    audit.environment.proofEnv = {
      id: "vm-1",
      kind: "disposable_vm",
      imageSource: null,
      network: "cut",
      detectedBy: ["env"],
      canary: { ok: true, checks: [] },
      proves: true,
    };
    audit.contract = [
      { id: "cmd-repo-doctor", kind: "doctor", component: "*", cwd: ".", command: "node --version", source: "readiness", reason: "doctor", timeoutSec: 60 },
      { id: "cmd-py-lint", kind: "lint", component: "*", cwd: ".", command: "ruff check .", source: "readiness", reason: "python lint", timeoutSec: 60 },
      { id: "cmd-web-build", kind: "build", component: "web", cwd: ".", command: "npm run build", source: "package.json", reason: "build", timeoutSec: 60 },
      { id: "cmd-web-test", kind: "test", component: "web", cwd: ".", command: "npm test", source: "package.json", reason: "test", timeoutSec: 60 },
    ];
    audit.evidence = [
      {
        id: "ev-001",
        at: "2026-12-09T00:00:00.000Z",
        checkId: "bootstrap.cold_replay",
        kind: "doctor",
        component: "*",
        contractId: "cmd-repo-doctor",
        command: "cargo --version",
        strength: "clean_replay",
        where: "disposable_vm",
        result: "pass",
        summary: "doctor passed",
        outputTail: "info: syncing channel updates for '1.86.0'\nwarn: component clippy\ncargo 1.86.0\nrustc 1.86.0\n",
      },
      {
        id: "ev-002",
        at: "2026-12-09T00:00:01.000Z",
        checkId: "bootstrap.cold_replay",
        condition: "clean.build",
        kind: "build",
        component: "web",
        contractId: "cmd-web-build",
        command: "npm run build",
        strength: "clean_replay",
        where: "disposable_vm",
        result: "pass",
        summary: "build passed",
      },
      {
        id: "ev-003",
        at: "2026-12-09T00:00:02.000Z",
        checkId: "bootstrap.cold_replay",
        condition: "clean.test",
        kind: "test",
        component: "web",
        contractId: "cmd-web-test",
        command: "npm test",
        strength: "clean_replay",
        where: "disposable_vm",
        result: "not_run",
        blocked: "timed out",
        summary: "not run: timed out",
      },
    ];

    const report = reportFor(audit);
    const tc = report.assumptions?.toolchains[0];
    assert.ok(tc);
    assert.doesNotMatch(tc.versions, /^info:|^warn:/i);
    assert.match(tc.versions, /cargo 1\.86\.0/);

    const levelExp = report.explanations!.find((e) => e.kind === "level" && e.subject === "web")!;
    assert.doesNotMatch(levelExp.ran, /ruff check/, "TS component explanation must not include Python * commands");
    assert.doesNotMatch(levelExp.where, /with no container and not run/);

    assert.match(report.executive.coverage, /No commits touched the repo in the last 90 days/);
    assert.doesNotMatch(report.executive.numbers[2].comparison, /needs a clean container or a disposable VM/i);

    const nums = pageNumbers(report);
    const ciNum = nums.find((n) => n.value === "not measured")!;
    assert.doesNotMatch(ciNum.comparison, /^Not measured yet:/i);

    // JS/TS clean.test:missing step must not suggest pytest.
    const noTestAudit = makeAudit({ components: [{ id: "web", share: 1 }] });
    noTestAudit.profile!.components[0].language = "ts";
    noTestAudit.profile!.components[0].testFiles = 0;
    noTestAudit.profile!.components[0].testSignals = [];
    noTestAudit.contract = noTestAudit.contract.filter((c) => c.kind !== "test");
    noTestAudit.evidence = noTestAudit.evidence.filter((e) => e.condition !== "clean.test");
    const rm = updateRoadmap(null, {
      audit: noTestAudit,
      rubric,
      components: noTestAudit.profile!.components,
      active: new Set(["web"]),
      states: new Map([["web", componentStates(noTestAudit, rubric, "web")]]),
      outcomes: null,
    });
    const missingStep = rm.roadmap.items.find((i) => i.id === "clean.test:web");
    assert.ok(missingStep);
    assert.doesNotMatch(JSON.stringify(missingStep), /\bpytest\b/i);

    // diagnose.ts Go failingPart handles `ok  \tpkg` (spaces before tab).
    const goOut = "ok  \tgithub.com/org/repo/pkg/a\t0.012s\n--- FAIL: TestBad (0.00s)\n    bad_test.go:10: expected 1 got 2\nFAIL\tgithub.com/org/repo/pkg/b\t0.005s\n";
    const part = failingPart(goOut);
    assert.doesNotMatch(part, /github\.com\/org\/repo\/pkg\/a/);
    assert.match(part, /TestBad/);
  });
});
