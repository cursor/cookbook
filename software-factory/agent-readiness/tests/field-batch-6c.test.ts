import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { structuralArtifacts } from "../skill/agent-readiness/scripts/lib/discover/inventory.ts";
import { addEvidence } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import { componentPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { buildProfile, classifyProfileArchetypes } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { effectiveCommandTimeoutSec, failFastMutantCommand } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import {
  checkApiBreakingDiff,
  checkExternalApiFidelity,
  checkMigrationsAndContracts,
  componentMigrationFiles,
  discoverApiSpecs,
  hasRootMigratingSibling,
  isHttpApiService,
} from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { staticSignals } from "../skill/agent-readiness/scripts/lib/signals.ts";
import { instructionItems } from "../skill/agent-readiness/scripts/lib/static.ts";
import { notSupportedReason } from "../skill/agent-readiness/scripts/lib/support.ts";
import { listFiles } from "../skill/agent-readiness/scripts/lib/util.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import type { Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import { validatePart1 } from "../support/evals/lib/part1.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const tmps: string[] = [];
after(() => {
  for (const d of tmps) rmSync(d, { recursive: true, force: true });
});

function makeTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "readiness-migrations-"));
  tmps.push(dir);
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, body);
  }
  return dir;
}

function serviceCls(component: string, path: string, extra: Partial<ArchetypeClassification> = {}): ArchetypeClassification {
  return {
    component,
    path,
    archetype: "service",
    source: "structural",
    exempt: null,
    settleBy: null,
    requiresServiceGates: true,
    signals: ["runtime server dependency (express)"],
    backingStores: ["postgres"],
    externalApis: [],
    ...extra,
  };
}

describe("shared root migrations across DB subfolders & root API spec visibility", () => {
  test("attributes shared root migrations to the subfolder with a migration command without failing non-migrating DB sibling", async () => {
    const files = [
      "prisma/migrations/001_init.sql",
      "api/package.json",
      "api/src/index.ts",
      "worker/package.json",
      "worker/src/worker.ts",
    ];
    const tree = makeTree({
      "prisma/migrations/001_init.sql": "CREATE TABLE jobs (id INT PRIMARY KEY);\n",
      "api/package.json": JSON.stringify({ name: "api", scripts: { "db:migrate": "prisma migrate deploy" } }),
      "worker/package.json": JSON.stringify({ name: "worker", dependencies: { pg: "^8.0.0" } }),
    });

    // api has a migration command -> claims root migrations and runs them.
    assert.deepEqual(
      componentMigrationFiles(files, "api", {
        allowRootFallback: true,
        otherComponentPaths: ["worker"],
        hasMigrationCommand: true,
        siblingHasMigrationCommand: false,
      }),
      ["prisma/migrations/001_init.sql"],
    );
    // worker has Postgres but no migration command, while sibling api owns the migration command ->
    // root migrations are attributed to api rather than failing worker with L2 not_met.
    assert.deepEqual(
      componentMigrationFiles(files, "worker", {
        allowRootFallback: true,
        otherComponentPaths: ["api"],
        hasMigrationCommand: false,
        siblingHasMigrationCommand: true,
      }),
      [],
    );

    let ranCmd = "";
    const apiCheck = await checkMigrationsAndContracts({
      classification: serviceCls("api", "api"),
      tree,
      files,
      migrationCommand: "npm run db:migrate",
      otherComponentPaths: ["worker"],
      siblingHasMigrationCommand: false,
      runMigration: async (cmd) => {
        ranCmd = cmd;
        return { exitCode: 0, timedOut: false, durationMs: 25, output: "applied" };
      },
    });
    assert.equal(apiCheck.outcome, "pass");
    assert.equal(ranCmd, "npm run db:migrate");

    const workerCheck = await checkMigrationsAndContracts({
      classification: serviceCls("worker", "worker"),
      tree,
      files,
      migrationCommand: null,
      otherComponentPaths: ["api"],
      siblingHasMigrationCommand: true,
    });
    assert.equal(workerCheck.outcome, "pass");
    assert.equal(workerCheck.details?.hasMigrations, false);

    // If NEITHER subfolder has a migration command, worker must still fail (no false pass).
    const unownedCheck = await checkMigrationsAndContracts({
      classification: serviceCls("worker", "worker"),
      tree,
      files,
      migrationCommand: null,
      otherComponentPaths: ["api"],
      siblingHasMigrationCommand: false,
    });
    assert.equal(unownedCheck.outcome, "not_met");
    assert.match(unownedCheck.summary, /prisma\/migrations\/001_init\.sql/);
  });

  test("subfolder service sees root API spec when no root '.' component owns it, while app does not and owned root stays exclusive", async () => {
    const openapi = "openapi: 3.0.3\ninfo:\n  title: Demo API\n  version: 1.0.0\npaths:\n  /health:\n    get:\n      responses:\n        '200':\n          description: ok\n";
    const files = [
      "docs/api/openapi.yml",
      "server/package.json",
      "server/src/index.ts",
      "web/package.json",
      "web/src/App.tsx",
    ];
    const tree = makeTree({
      "docs/api/openapi.yml": openapi,
      "server/package.json": JSON.stringify({ name: "server" }),
      "web/package.json": JSON.stringify({ name: "web" }),
    });

    // Service subfolder without local spec sees root docs/api/openapi.yml when no root '.' component exists.
    assert.deepEqual(
      discoverApiSpecs(files, "server", { allowRootFallback: true, otherComponentPaths: ["web"] }),
      [{ path: "docs/api/openapi.yml", kind: "openapi" }],
    );
    // When an assessed root '.' component exists, subfolder does NOT inherit root spec.
    assert.deepEqual(
      discoverApiSpecs(files, "server", { allowRootFallback: true, otherComponentPaths: [".", "web"] }),
      [],
    );
    // Non-service (app) does not inherit root spec.
    assert.deepEqual(
      discoverApiSpecs(files, "web", { allowRootFallback: false, otherComponentPaths: ["server"] }),
      [],
    );

    const migRes = await checkMigrationsAndContracts({
      classification: serviceCls("server", "server", { backingStores: [] }),
      tree,
      files,
      otherComponentPaths: ["web"],
    });
    assert.equal(migRes.outcome, "pass");
    assert.equal(migRes.details?.specsChecked, 1);

    // checkApiBreakingDiff catches breaking removal on root docs/api/openapi.yml for subfolder service.
    const diffRes = checkApiBreakingDiff({
      classification: serviceCls("server", "server", { backingStores: [] }),
      repo: tree,
      tree,
      files,
      otherComponentPaths: ["web"],
      baseTexts: {
        "docs/api/openapi.yml": `${openapi}  /users:\n    get:\n      responses:\n        '200':\n          description: ok\n`,
      },
    });
    assert.equal(diffRes.outcome, "not_met");
    assert.match(diffRes.summary, /breaking API change/i);

    // App archetype stays exempt even when root spec exists.
    const appDiff = checkApiBreakingDiff({
      classification: serviceCls("web", "web", { archetype: "app", backingStores: [] }),
      repo: tree,
      tree,
      files,
      otherComponentPaths: ["server"],
    });
    assert.equal(appDiff.outcome, "exempt");
  });

  test("sibling with local migrations does not claim root migrations away from non-migrating DB api", async () => {
    const files = [
      "prisma/migrations/001_init.sql",
      "auth/migrations/001_auth.sql",
      "auth/package.json",
      "api/package.json",
      "api/src/index.ts",
    ];
    const tree = makeTree({
      "prisma/migrations/001_init.sql": "CREATE TABLE users (id INT PRIMARY KEY);\n",
      "auth/migrations/001_auth.sql": "CREATE TABLE sessions (id INT PRIMARY KEY);\n",
      "auth/package.json": JSON.stringify({ name: "auth", scripts: { "db:migrate": "prisma migrate deploy" } }),
      "api/package.json": JSON.stringify({ name: "api", dependencies: { express: "^4.19.0", pg: "^8.0.0" } }),
    });
    const comps = [
      { id: "auth", path: "auth" },
      { id: "api", path: "api" },
    ];
    const cmds = new Map<string, string | null>([
      ["auth", "npm run db:migrate"],
      ["api", null],
    ]);

    // auth migrates its own local auth/migrations/, so it does NOT own root prisma/migrations/.
    const siblingOwnsRoot = hasRootMigratingSibling(files, comps, "api", cmds, tree);
    assert.equal(siblingOwnsRoot, false);
    assert.deepEqual(
      componentMigrationFiles(files, "api", {
        allowRootFallback: true,
        otherComponentPaths: ["auth"],
        hasMigrationCommand: false,
        siblingHasMigrationCommand: siblingOwnsRoot,
      }),
      ["prisma/migrations/001_init.sql"],
    );

    const apiMig = await checkMigrationsAndContracts({
      classification: serviceCls("api", "api"),
      tree,
      files,
      migrationCommand: null,
      otherComponentPaths: ["auth"],
      siblingHasMigrationCommand: siblingOwnsRoot,
    });
    assert.equal(apiMig.outcome, "not_met");
    assert.match(apiMig.summary, /prisma\/migrations\/001_init\.sql/);

    // Contrast: when auth has NO local migrations, its db:migrate command owns root migrations.
    const rootOnlyFiles = files.filter((f) => f !== "auth/migrations/001_auth.sql");
    assert.equal(hasRootMigratingSibling(rootOnlyFiles, comps, "api", cmds, tree), true);
  });

  test("root OpenAPI spec inherits onto HTTP API service only, not background workers or unrelated multi-HTTP siblings", async () => {
    const openapi = "openapi: 3.0.3\ninfo:\n  title: Demo API\n  version: 1.0.0\npaths:\n  /health:\n    get:\n      responses:\n        '200':\n          description: ok\n";
    const files = [
      "docs/api/openapi.yml",
      "api/package.json",
      "api/src/index.ts",
      "worker/package.json",
      "worker/src/worker.ts",
    ];
    const tree = makeTree({
      "docs/api/openapi.yml": openapi,
      "api/package.json": JSON.stringify({ name: "api", dependencies: { express: "^4.19.0" } }),
      "worker/package.json": JSON.stringify({ name: "worker", dependencies: { bullmq: "^5.0.0", pg: "^8.0.0" } }),
    });

    const apiCls = serviceCls("api", "api", { signals: ["runtime server dependency (express)"], backingStores: [] });
    const workerCls = serviceCls("worker", "worker", {
      signals: ["runtime server dependency (bullmq)", "package.json start script"],
      backingStores: ["postgres"],
      externalApis: ["stripe"],
    });
    assert.equal(isHttpApiService(apiCls), true);
    assert.equal(isHttpApiService(workerCls), false);

    // api is the sole HTTP API service -> inherits docs/api/openapi.yml; worker does NOT.
    const apiMig = await checkMigrationsAndContracts({
      classification: apiCls,
      tree,
      files,
      otherComponentPaths: ["worker"],
      siblingHttpServicePaths: [],
    });
    assert.equal(apiMig.outcome, "pass");
    assert.equal(apiMig.details?.specsChecked, 1);

    const workerMig = await checkMigrationsAndContracts({
      classification: workerCls,
      tree,
      files,
      otherComponentPaths: ["api"],
      siblingHttpServicePaths: ["api"],
    });
    assert.equal(workerMig.outcome, "pass");
    assert.equal(workerMig.details?.specsChecked, 0);

    const workerDiff = checkApiBreakingDiff({
      classification: workerCls,
      repo: tree,
      tree,
      files,
      otherComponentPaths: ["api"],
      siblingHttpServicePaths: ["api"],
      baseTexts: {
        "docs/api/openapi.yml": `${openapi}  /users:\n    get:\n      responses:\n        '200':\n          description: ok\n`,
      },
    });
    assert.equal(workerDiff.outcome, "exempt");

    // External API fidelity on worker must not silently borrow root HTTP OpenAPI spec as its vendor contract.
    const workerFidelity = checkExternalApiFidelity({
      classification: workerCls,
      policy: componentPolicy(null, "worker"),
      tree,
      files,
      otherComponentPaths: ["api"],
      siblingHttpServicePaths: ["api"],
    });
    assert.equal(workerFidelity.outcome, "not_met");
    assert.equal(workerFidelity.details?.contractPath, null);

    // Multiple unrelated HTTP services without local specs do NOT blindly fan out a generic root spec,
    // while a component-named root spec still attributes to that component only.
    const multiFiles = [
      "docs/openapi.yml",
      "docs/openapi-billing.yml",
      "orders/package.json",
      "billing/package.json",
    ];
    assert.deepEqual(
      discoverApiSpecs(multiFiles, "orders", {
        allowRootFallback: true,
        otherComponentPaths: ["billing"],
        siblingHttpServicePaths: ["billing"],
      }),
      [],
    );
    assert.deepEqual(
      discoverApiSpecs(multiFiles, "billing", {
        allowRootFallback: true,
        otherComponentPaths: ["orders"],
        siblingHttpServicePaths: ["orders"],
      }),
      [{ path: "docs/openapi-billing.yml", kind: "openapi" }],
    );
  });
});

describe("Rust build.rs compile-time env reads & assessed-only otherComponentPaths", () => {
  test("excludes Cargo compile-time env reads in build.rs from env_sample while keeping custom and src/ runtime env reads", () => {
    const tree = makeTree({
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
      "build.rs": [
        "fn main() {",
        '    let _ = std::env::var("OUT_DIR").unwrap();',
        '    let _ = std::env::var("CARGO_CFG_TARGET_OS");',
        '    let _ = env::var_os("TARGET");',
        '    let _ = std::env::var("PROFILE");',
        '    let _ = std::env::var("OPT_LEVEL");',
        '    let _ = std::env::var("HOST");',
        '    let _ = std::env::var("NUM_JOBS");',
        '    let _ = std::env::var("RUSTC");',
        '    let _ = std::env::var("RUSTC_LINKER");',
        "}",
      ].join("\n"),
      "src/lib.rs": "pub fn ok() -> bool { true }\n",
    });
    const profile: Profile = {
      repoType: "single",
      packageManager: null,
      manifests: ["Cargo.toml"],
      lockfiles: [],
      ciFiles: [],
      instructionFiles: [],
      toolchain: { pinned: false, files: [], missing: [] },
      environmentJson: null,
      components: [
        { id: "demo", path: ".", language: "rust", stack: "rust", packageManager: null, manifest: "Cargo.toml", lockfile: null, scripts: {}, testFiles: 1, changes: 5, changeShare: 1, assessed: true },
      ],
      satellites: [],
      historyDays: 90,
      totalChanges: 5,
    };
    const sigClean = staticSignals(tree, profile, []).find((s) => s.id === "env_sample")!;
    assert.equal(sigClean.found, null, `build.rs Cargo compile vars must not trigger env_sample, got: ${sigClean.detail}`);

    // Custom env reads in build.rs and runtime reads in src/main.rs are still reported.
    const tree2 = makeTree({
      "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
      "build.rs": 'fn main() { let _ = std::env::var("OUT_DIR"); let _ = std::env::var("MY_BUILD_SECRET"); }\n',
      "src/main.rs": 'fn main() { let _ = std::env::var("DATABASE_URL"); }\n',
    });
    const sigReal = staticSignals(tree2, profile, []).find((s) => s.id === "env_sample")!;
    assert.equal(sigReal.found, false);
    assert.match(sigReal.detail, /DATABASE_URL/);
    assert.match(sigReal.detail, /MY_BUILD_SECRET/);
    assert.doesNotMatch(sigReal.detail, /OUT_DIR/);
  });

  test("unassessed root component does not block root-migration fallback for an assessed subfolder backend", () => {
    const files = ["prisma/migrations/001_init.sql", "backend/package.json", "ios/App.xcodeproj/project.pbxproj"];
    // Simulating assessed-only otherComponentPaths (excluding an unassessed root '.' component):
    const assessedPaths = ["backend"];
    const othersForBackend = assessedPaths.filter((p) => p !== "backend");
    assert.deepEqual(
      componentMigrationFiles(files, "backend", { allowRootFallback: true, otherComponentPaths: othersForBackend }),
      ["prisma/migrations/001_init.sql"],
    );
  });
});

describe("failFastMutantCommand wrappers & test-timeout scaling cap", () => {
  test("injects -x for coverage run, python -m coverage run, and uv run -m pytest without mangling non-pytest commands", () => {
    assert.equal(failFastMutantCommand("coverage run -m pytest"), "coverage run -m pytest -x");
    assert.equal(
      failFastMutantCommand("coverage run --source=app --branch -m pytest tests/"),
      "coverage run --source=app --branch -m pytest -x tests/",
    );
    assert.equal(
      failFastMutantCommand("python -m coverage run -m pytest tests/"),
      "python -m coverage run -m pytest -x tests/",
    );
    assert.equal(
      failFastMutantCommand(".venv/bin/python -m coverage run --source src -m pytest -q"),
      ".venv/bin/python -m coverage run --source src -m pytest -x -q",
    );
    assert.equal(failFastMutantCommand("uv run -m pytest"), "uv run -m pytest -x");
    assert.equal(
      failFastMutantCommand("uv run --extra test -m pytest tests/"),
      "uv run --extra test -m pytest -x tests/",
    );
    assert.equal(
      failFastMutantCommand("uv run --module=pytest tests/"),
      "uv run --module=pytest -x tests/",
    );
    assert.equal(
      failFastMutantCommand("uv run coverage run -m pytest tests/"),
      "uv run coverage run -m pytest -x tests/",
    );
    assert.equal(
      failFastMutantCommand("uv run -m coverage run -m pytest tests/"),
      "uv run -m coverage run -m pytest -x tests/",
    );

    // Negative cases: never touch non-pytest commands or already fail-fast commands.
    assert.equal(
      failFastMutantCommand("uv run --with pytest python -m unittest"),
      "uv run --with pytest python -m unittest",
    );
    assert.equal(failFastMutantCommand("coverage run -m unittest"), "coverage run -m unittest");
    assert.equal(failFastMutantCommand("coverage run -m pytest -x"), "coverage run -m pytest -x");
  });

  test("caps test-command timeout scaling at 70% of component budget while preserving cmd.timeoutSec floor", () => {
    // 15 min component budget (900s) with standard 600s command timeout -> scales to 630s (70%, below old 765s = 85%).
    assert.equal(effectiveCommandTimeoutSec({ kind: "test", timeoutSec: 600 }, 15 * 60_000), 630);
    // 30 min component budget (1800s) with 600s command timeout -> scales to 1260s (70%, reserving 9m for faults/service checks).
    assert.equal(effectiveCommandTimeoutSec({ kind: "test", timeoutSec: 600 }, 30 * 60_000), 1260);
    // 45 min JVM/.NET component budget (2700s) with 1200s floor -> scales to 1890s (70%, letting 25-30m suites finish).
    assert.equal(effectiveCommandTimeoutSec({ kind: "test", timeoutSec: 1200 }, 45 * 60_000), 1890);
    // Floor preservation when 70% of budget is below cmd.timeoutSec (e.g. 10 min budget = 600s, 70% = 420s < 600s).
    assert.equal(effectiveCommandTimeoutSec({ kind: "test", timeoutSec: 600 }, 10 * 60_000), 600);
    // Non-test commands always keep cmd.timeoutSec untouched.
    assert.equal(effectiveCommandTimeoutSec({ kind: "build", timeoutSec: 300 }, 30 * 60_000), 300);
  });
});

describe("LONG_RUNNING path-argument precision & tests/ compose visibility", () => {
  test("does not mark path arguments like pytest tests/serve or cd docs/dev && make html as long_running, while keeping real dev/serve scripts", () => {
    const tree = makeTree({
      "package.json": JSON.stringify({
        name: "demo",
        scripts: { dev: "vite", "build:watch": "tsc -w" },
      }),
      "Makefile": "html:\n\techo built\nserve:\n\tpython3 -m http.server\n",
      "tests/serve/test_ok.py": "def test_ok(): assert True\n",
      "tests/dev/test_ok.py": "def test_dev(): assert True\n",
      "docs/dev/Makefile": "html:\n\techo docs\n",
      "bin/dev": "#!/bin/sh\necho dev\n",
      "scripts/serve": "#!/bin/sh\necho serve\n",
      "AGENTS.md": [
        "# Dev",
        "```bash",
        "pytest tests/serve",
        "pytest tests/dev/test_ok.py",
        "cd docs/dev && make html",
        "bin/dev",
        "./bin/dev",
        "./scripts/serve",
        "bundle exec bin/dev",
        "bundle exec ./bin/dev",
        "poetry run scripts/serve",
        "uv run scripts/dev",
        "npm run dev",
        "npm run build:watch",
        "make serve",
        "```",
      ].join("\n"),
    });
    const profile: Profile = {
      repoType: "single",
      packageManager: "npm",
      manifests: ["package.json"],
      lockfiles: [],
      ciFiles: [],
      instructionFiles: ["AGENTS.md"],
      toolchain: { pinned: false, files: [], missing: [] },
      environmentJson: null,
      components: [
        { id: "demo", path: ".", language: "ts", stack: "node", packageManager: "npm", manifest: "package.json", lockfile: null, scripts: { dev: "vite", "build:watch": "tsc -w" }, testFiles: 1, changes: 5, changeShare: 1, assessed: true },
      ],
      satellites: [],
      historyDays: 90,
      totalChanges: 5,
    };
    const items = instructionItems(tree, profile);
    const byCmd = new Map(items.filter((i) => i.kind === "command").map((i) => [i.text, i.category]));

    assert.equal(byCmd.get("pytest tests/serve"), "replay");
    assert.equal(byCmd.get("pytest tests/dev/test_ok.py"), "replay");
    assert.equal(byCmd.get("cd docs/dev && make html"), "replay");
    assert.equal(byCmd.get("bin/dev"), "long_running");
    assert.equal(byCmd.get("./bin/dev"), "long_running");
    assert.equal(byCmd.get("./scripts/serve"), "long_running");
    assert.equal(byCmd.get("bundle exec bin/dev"), "long_running");
    assert.equal(byCmd.get("bundle exec ./bin/dev"), "long_running");
    assert.equal(byCmd.get("poetry run scripts/serve"), "long_running");
    assert.equal(byCmd.get("uv run scripts/dev"), "long_running");
    assert.equal(byCmd.get("npm run dev"), "long_running");
    assert.equal(byCmd.get("npm run build:watch"), "long_running");
    assert.equal(byCmd.get("make serve"), "long_running");
  });

  test("keeps tests/ compose files in testComposeFiles (for emulation only) so Go/Rust/Python/npm libraries stay libraries", () => {
    const files = [
      "docker-compose.yml",
      "tests/docker-compose.yml",
      "test/compose.yaml",
      "tests/Dockerfile",
      "tests/migrations/001_init.sql",
      "tests/openapi.yaml",
      "examples/docker-compose.yml",
      "testdata/docker-compose.yml",
      "fixtures/docker-compose.yml",
    ];
    const artifacts = structuralArtifacts(files, ".");
    assert.deepEqual(artifacts.composeFiles, ["docker-compose.yml"]);
    assert.deepEqual(artifacts.testComposeFiles.sort(), ["test/compose.yaml", "tests/docker-compose.yml"]);
    assert.deepEqual(artifacts.dockerfiles, []);
    assert.deepEqual(artifacts.migrations, []);
    assert.deepEqual(artifacts.apiSpecs, []);

    const rubric = loadRubric("2027-01");
    const redisCompose = "services:\n  redis:\n    image: redis:7-alpine\n    ports:\n      - '6379:6379'\n";

    // 1. Go client library with tests/docker-compose.yml -> stays library (not service).
    const goLib = makeTree({
      "go.mod": "module example.com/redisclient\n\ngo 1.22\n",
      "client.go": "package redisclient\n\nfunc Ping() string { return \"PONG\" }\n",
      "tests/docker-compose.yml": redisCompose,
    });
    const goFiles = listFiles(goLib, { includeHidden: true });
    const goProf = buildProfile(goLib, goLib, rubric);
    const goCls = classifyProfileArchetypes(goLib, goProf, goFiles)[goProf.components[0].id];
    assert.equal(goCls.archetype, "library", `Go library misclassified: ${JSON.stringify(goCls)}`);
    assert.equal(goCls.requiresServiceGates, false);
    assert.deepEqual(structuralArtifacts(goFiles, ".", [], [], goLib).testComposeFiles, ["tests/docker-compose.yml"]);

    // 2. Rust library crate with tests/docker-compose.yml -> stays library (not service).
    const rsLib = makeTree({
      "Cargo.toml": '[package]\nname = "redis-client"\nversion = "0.1.0"\nedition = "2021"\n',
      "src/lib.rs": "pub fn ping() -> &'static str { \"PONG\" }\n",
      "tests/docker-compose.yml": redisCompose,
    });
    const rsFiles = listFiles(rsLib, { includeHidden: true });
    const rsProf = buildProfile(rsLib, rsLib, rubric);
    const rsCls = classifyProfileArchetypes(rsLib, rsProf, rsFiles)[rsProf.components[0].id];
    assert.equal(rsCls.archetype, "library", `Rust library misclassified: ${JSON.stringify(rsCls)}`);
    assert.equal(rsCls.requiresServiceGates, false);
    assert.deepEqual(structuralArtifacts(rsFiles, ".", [], [], rsLib).testComposeFiles, ["tests/docker-compose.yml"]);

    // 3. Python library package with tests/docker-compose.yml -> stays library (not undetermined/service).
    const pyLib = makeTree({
      "pyproject.toml": '[build-system]\nrequires = ["hatchling"]\nbuild-backend = "hatchling.build"\n\n[project]\nname = "redis-client"\nversion = "0.1.0"\n',
      "src/redis_client/__init__.py": "def ping():\n    return 'PONG'\n",
      "tests/docker-compose.yml": redisCompose,
    });
    const pyFiles = listFiles(pyLib, { includeHidden: true });
    const pyProf = buildProfile(pyLib, pyLib, rubric);
    const pyCls = classifyProfileArchetypes(pyLib, pyProf, pyFiles)[pyProf.components[0].id];
    assert.equal(pyCls.archetype, "library", `Python library misclassified: ${JSON.stringify(pyCls)}`);
    assert.equal(pyCls.requiresServiceGates, false);
    assert.deepEqual(structuralArtifacts(pyFiles, ".", [], [], pyLib).testComposeFiles, ["tests/docker-compose.yml"]);

    // 4. npm library package with tests/docker-compose.yml -> stays library (not undetermined/service).
    const npmLib = makeTree({
      "package.json": JSON.stringify({
        name: "redis-client",
        version: "0.1.0",
        main: "./dist/index.js",
        types: "./dist/index.d.ts",
        exports: { ".": "./dist/index.js" },
      }),
      "src/index.ts": "export const ping = () => 'PONG';\n",
      "tests/docker-compose.yml": redisCompose,
    });
    const npmFiles = listFiles(npmLib, { includeHidden: true });
    const npmProf = buildProfile(npmLib, npmLib, rubric);
    const npmCls = classifyProfileArchetypes(npmLib, npmProf, npmFiles)[npmProf.components[0].id];
    assert.equal(npmCls.archetype, "library", `npm library misclassified: ${JSON.stringify(npmCls)}`);
    assert.equal(npmCls.requiresServiceGates, false);
    assert.deepEqual(structuralArtifacts(npmFiles, ".", [], [], npmLib).testComposeFiles, ["tests/docker-compose.yml"]);
  });
});

describe("byte-budgeted hasWsServer, Go .ListenAndServe(), and Supabase SDK", () => {
  const rubric = loadRubric("2027-01");

  test("scans past 80 JS/TS files for ws server usage and ignores non-ws MCP new Server()", () => {
    // 1. Over 80 source files before the file that instantiates WebSocketServer.
    const manyFiles: Record<string, string> = {
      "package.json": JSON.stringify({
        name: "big-ws-svc",
        bin: { cli: "./bin/cli.js" },
        dependencies: { ws: "^8.18.0" },
      }),
    };
    for (let i = 0; i < 95; i++) {
      manyFiles[`src/mod-${String(i).padStart(3, "0")}.ts`] = `export const v${i} = ${i};\n`;
    }
    manyFiles["src/z-ws-server.ts"] = 'import { WebSocketServer } from "ws";\nexport const wss = new WebSocketServer({ port: 8080 });\n';
    const bigTree = makeTree(manyFiles);
    const bigProfile = buildProfile(bigTree, bigTree, rubric);
    const bigCls = classifyProfileArchetypes(bigTree, bigProfile, listFiles(bigTree, { includeHidden: true }))[bigProfile.components[0].id];
    assert.equal(bigCls.archetype, "service");
    assert.ok(bigCls.signals.some((s) => /ws/.test(s)));

    // 2. MCP stdio Server with `ws` client dependency must NOT falsely match as ws server.
    const mcpTree = makeTree({
      "package.json": JSON.stringify({
        name: "mcp-stdio-cli",
        bin: { "my-mcp": "./dist/index.js" },
        dependencies: {
          ws: "^8.18.0",
          "@modelcontextprotocol/sdk": "^1.0.0",
          commander: "^12.0.0",
        },
      }),
      "src/index.ts": [
        'import WebSocket from "ws";',
        'import { Server } from "@modelcontextprotocol/sdk/server/index.js";',
        'export const client = new WebSocket("wss://example.com");',
        'export const server = new Server({ name: "my-mcp", version: "1.0.0" });',
      ].join("\n"),
    });
    const mcpProfile = buildProfile(mcpTree, mcpTree, rubric);
    const mcpCls = classifyProfileArchetypes(mcpTree, mcpProfile, listFiles(mcpTree, { includeHidden: true }))[mcpProfile.components[0].id];
    assert.equal(mcpCls.archetype, "cli");
    assert.ok(!mcpCls.signals.some((s) => /runtime server dependency \(ws\)/.test(s)));

    // 3. `$`-containing alias in `import $ws from "ws"` is regex-escaped safely.
    const dollarTree = makeTree({
      "package.json": JSON.stringify({
        name: "dollar-ws-svc",
        bin: { cli: "./bin/cli.js" },
        dependencies: { ws: "^8.18.0" },
      }),
      "src/index.ts": 'import $ws from "ws";\nexport const wss = new $ws.Server({ port: 8080 });\n',
    });
    const dollarProfile = buildProfile(dollarTree, dollarTree, rubric);
    const dollarCls = classifyProfileArchetypes(dollarTree, dollarProfile, listFiles(dollarTree, { includeHidden: true }))[dollarProfile.components[0].id];
    assert.equal(dollarCls.archetype, "service");
    assert.ok(dollarCls.signals.some((s) => /ws/.test(s)));
  });

  test("detects Go *http.Server .ListenAndServe() and .ListenAndServeTLS() without matching arbitrary .Serve()", () => {
    const goSrvTree = makeTree({
      "go.mod": "module example.com/cobrasvc\n\ngo 1.22\n\nrequire (\n\tgithub.com/spf13/cobra v1.8.0\n\tgoogle.golang.org/grpc v1.64.0\n)\n",
      "cmd/root.go": [
        "package main",
        'import "net/http"',
        "func run() error {",
        '    srv := &http.Server{Addr: ":8080"}',
        "    return srv.ListenAndServe()",
        "}",
      ].join("\n"),
    });
    const srvProfile = buildProfile(goSrvTree, goSrvTree, rubric);
    const srvCls = classifyProfileArchetypes(goSrvTree, srvProfile, listFiles(goSrvTree, { includeHidden: true }))[srvProfile.components[0].id];
    assert.equal(srvCls.archetype, "service");

    // Arbitrary non-network `.Serve()` or commented `// srv.ListenAndServe()` must NOT flip a cobra+grpc-client CLI into a service.
    const goCliTree = makeTree({
      "go.mod": "module example.com/cobracli\n\ngo 1.22\n\nrequire (\n\tgithub.com/spf13/cobra v1.8.0\n\tgoogle.golang.org/grpc v1.64.0\n)\n",
      "cmd/root.go": [
        "package main",
        "// Example: srv.ListenAndServe()",
        "type localRouter struct{}",
        "func (r *localRouter) Serve(x int) {}",
        "func main() { var r localRouter; r.Serve(1) }",
      ].join("\n"),
    });
    const cliProfile = buildProfile(goCliTree, goCliTree, rubric);
    const cliCls = classifyProfileArchetypes(goCliTree, cliProfile, listFiles(goCliTree, { includeHidden: true }))[cliProfile.components[0].id];
    assert.equal(cliCls.archetype, "cli");
  });

  test("Item 7: detects @supabase/supabase-js in EXTERNAL_VENDOR_SDKS without scraping generic HTTP URLs", () => {
    const supaTree = makeTree({
      "package.json": JSON.stringify({
        name: "supa-api",
        dependencies: { express: "^4.19.0", "@supabase/supabase-js": "^2.45.0" },
      }),
      "src/index.ts": "export const ok = true;\n",
    });
    const supaProfile = buildProfile(supaTree, supaTree, rubric);
    const supaCls = classifyProfileArchetypes(supaTree, supaProfile, listFiles(supaTree, { includeHidden: true }))[supaProfile.components[0].id];
    assert.ok(supaCls.externalApis.includes("supabase"));

    const axiosTree = makeTree({
      "package.json": JSON.stringify({
        name: "plain-api",
        dependencies: { express: "^4.19.0", axios: "^1.7.0" },
      }),
      "src/index.ts": 'import axios from "axios"; export const f = () => axios.get("https://api.example.com/v1");\n',
    });
    const axiosProfile = buildProfile(axiosTree, axiosTree, rubric);
    const axiosCls = classifyProfileArchetypes(axiosTree, axiosProfile, listFiles(axiosTree, { includeHidden: true }))[axiosProfile.components[0].id];
    assert.deepEqual(axiosCls.externalApis, []);
  });
});

describe("executive report clarity fixes", () => {
  const rubric = loadRubric("2027-01");

  test("aligns blockedHeld count with nextLine when a component has no build command", () => {
    const audit = makeAudit({
      components: [{ id: "pyapp", share: 1, test: "not_run" }],
    });
    for (const e of audit.evidence) {
      if (e.kind === "install" || e.kind === "test") {
        e.result = "not_run";
        e.blocked = "uv is not installed on this machine";
      }
    }
    // Remove build command from contract so clean.build is omitted by condPhrase/nextLine.
    audit.contract = audit.contract.filter((c) => c.kind !== "build");
    const r = reportFor(audit);
    assert.match(r.executive.heading, /\b2 were blocked here\b/, `heading should match 2 blocked conditions in nextLine: ${r.executive.heading}`);
    assert.match(r.executive.nextLine, /Blocked on this machine: pyapp installs.*and pyapp passes/);
    assert.deepEqual(validatePart1(r, rubric), []);

    // With a build command present, all 3 Level 1 conditions are counted.
    const auditWithBuild = makeAudit({
      components: [{ id: "rustapp", share: 1, test: "not_run" }],
    });
    auditWithBuild.contract.push({ id: "cmd-rustapp-build", kind: "build", component: "rustapp", cwd: ".", command: "cargo build", source: "Cargo.toml", reason: "build", timeoutSec: 600 });
    addEvidence(auditWithBuild, { checkId: "bootstrap.cold_replay", condition: "clean.build", component: "rustapp", kind: "build", contractId: "cmd-rustapp-build", strength: "clean_replay", where: "container", result: "not_run", blocked: "edition2024 requires newer rustc", summary: "build blocked" });
    for (const e of auditWithBuild.evidence) {
      if (e.kind === "install" || e.kind === "test") {
        e.result = "not_run";
        e.blocked = "edition2024 requires newer rustc";
      }
    }
    const r3 = reportFor(auditWithBuild);
    assert.match(r3.executive.heading, /\b3 were blocked here\b/);
  });

  test("fixes singular '1 instruction file' grammar and aligns Part 3 summary step numbers with Step headings", () => {
    const audit = makeAudit({
      components: [{ id: "app", share: 1, faults: "pass" }],
      instructions: [
        { id: "ins-1", source: "AGENTS.md", line: 4, kind: "command", text: "npm run ghost", category: "replay", staticResult: "fail", result: "fail", reason: "script ghost does not exist" },
      ],
    });
    // Record static failure evidence so instructions condition is not_met.
    addEvidence(audit, {
      checkId: "context.instructions_verified",
      condition: "instructions",
      component: "*",
      strength: "static",
      where: "static",
      result: "fail",
      command: "AGENTS.md:4 npm run ghost",
      summary: "AGENTS.md:4 `npm run ghost`: script ghost does not exist",
    });
    const r = reportFor(audit);
    const md = renderMarkdown(r, rubric);

    assert.doesNotMatch(md, /\b1 instruction files\b/);
    assert.match(md, /Small: 1 instruction file\./);

    // Every Part 3 summary bullet uses the exact Step N matching the ### Step N: heading below it.
    const part3 = md.slice(md.indexOf("## 3. What moves the needle next"), md.indexOf("## 4. Roadmap to the max level"));
    const summarySteps = [...part3.matchAll(/^- \*\*Step (\d+):/gm)].map((m) => m[1]);
    const headingSteps = [...part3.matchAll(/^### Step (\d+):/gm)].map((m) => m[1]);
    assert.ok(summarySteps.length > 0, "expected Part 3 summary bullets with Step N");
    assert.deepEqual(summarySteps, headingSteps, `Part 3 summary steps (${summarySteps}) must match subsection headings (${headingSteps})`);
    assert.deepEqual(validatePart1(r, rubric), []);
  });

  test("separates blocked replay instruction commands from risky/gated not-run items in check summary", () => {
    const audit = makeAudit({
      components: [{ id: "app", share: 1, test: "not_run" }],
      instructions: [
        { id: "ins-1", source: "AGENTS.md", line: 3, kind: "path", text: "src/", category: "replay", staticResult: "pass", result: "pass" },
        { id: "ins-2", source: "AGENTS.md", line: 5, kind: "command", text: "cargo test", category: "replay", staticResult: "pass", result: "not_run", rule: "replay-install", reason: "install blocked" },
        { id: "ins-3", source: "AGENTS.md", line: 6, kind: "command", text: "cargo clippy", category: "replay", staticResult: "pass", result: "not_run", rule: "replay-install", reason: "install blocked" },
        { id: "ins-4", source: "AGENTS.md", line: 10, kind: "command", text: "node scripts/release.mjs", category: "risky", staticResult: "pass", result: "not_run", reason: "risky" },
        { id: "ins-5", source: "AGENTS.md", line: 11, kind: "command", text: "cargo run --serve", category: "long_running", staticResult: "pass", result: "not_run", reason: "long running" },
        { id: "ins-6", source: "README.md", line: 20, kind: "command", text: "cargo test", category: "skipped", staticResult: "pass", result: "not_run", rule: "duplicate", reason: "duplicate" },
      ],
    });
    const r = reportFor(audit);
    const check = r.details.checks.find((c) => c.id === "context.instructions_verified")!;
    assert.equal(
      check.result,
      "1 of 6 instruction items check out, 2 blocked from replay, 2 not run (risky, long-running, or needs access), 1 skipped",
    );
    assert.doesNotMatch(check.result, /\b4 not run\b/);
  });

  test("names Windows and macOS with Xcode explicitly in heading and headline for platform-blocked repos", () => {
    const winAudit = makeAudit({ components: [{ id: "Ledger", share: 1, assessed: false }] });
    winAudit.profile!.components[0].stack = "dotnet-windows";
    winAudit.profile!.components[0].notAssessedReason = notSupportedReason("dotnet-windows");
    const winReport = reportFor(winAudit);
    assert.match(winReport.executive.heading, /\bWindows\b/);
    assert.match(winReport.executive.headline, /\bWindows\b/);
    assert.deepEqual(validatePart1(winReport, rubric), []);

    const macAudit = makeAudit({ components: [{ id: "whisperswift", share: 1, assessed: false }] });
    macAudit.profile!.components[0].stack = "xcode";
    macAudit.profile!.components[0].notAssessedReason = notSupportedReason("xcode");
    const macReport = reportFor(macAudit);
    assert.match(macReport.executive.heading, /\bmacOS with Xcode\b/);
    assert.match(macReport.executive.headline, /\bmacOS with Xcode\b/);
    assert.deepEqual(validatePart1(macReport, rubric), []);

    // Fallback: even if stack isn't a known STACKS entry, reason naming macOS with Xcode still surfaces it.
    const customAudit = makeAudit({ components: [{ id: "macapp", share: 1, assessed: false }] });
    customAudit.profile!.components[0].stack = "custom-apple";
    customAudit.profile!.components[0].notAssessedReason = "it needs macOS with Xcode to build";
    const customReport = reportFor(customAudit);
    assert.match(customReport.executive.heading, /\bmacOS with Xcode\b/);
    assert.match(customReport.executive.headline, /\bmacOS with Xcode\b/);
  });
});
