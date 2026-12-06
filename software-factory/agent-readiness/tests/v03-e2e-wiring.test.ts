import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { detectRuntime } from "../skill/agent-readiness/scripts/lib/container.ts";
import { NESTED_RUNTIME_UNAVAILABLE } from "../skill/agent-readiness/scripts/lib/emulation.ts";
import { componentLevel, statesOf } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { componentPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { vmExecutor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { UNDETERMINED, componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { checkBootSmoke } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { removeTree } from "../skill/agent-readiness/scripts/lib/teardown.ts";
import type { Audit, ReportJson } from "../skill/agent-readiness/scripts/lib/types.ts";
import { materialize, readiness } from "../support/tools/fixture.ts";
import { makeAudit } from "./helpers.ts";

const r2027 = loadRubric("2027-01");
const r2026 = loadRubric("2026-12-beta");

// Activates auto-detected disposable VM mode (unshare -rn offline network cut + scrubbedEnv)
// even when npm test sets SA_READINESS_VM_DETECT=off in the parent environment.
const DISPOSABLE_VM_ENV: Record<string, string> = {
  SA_READINESS_VM_DETECT: "on",
  GITHUB_ACTIONS: "true",
  RUNNER_ENVIRONMENT: "github-hosted",
  SA_READINESS_EVAL_SEED: "v03-e2e-wiring",
};

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close();
        reject(new Error("failed to allocate free port"));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

function makeGitRepo(prefix: string, files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), `readiness-${prefix}-`));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, GIT_AUTHOR_NAME: "Contributor A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "Contributor A", GIT_COMMITTER_EMAIL: "a@example.com" },
    });
  git(["init", "-q", "-b", "main"]);
  git(["add", "."]);
  git(["commit", "-q", "-m", "initial commit"]);
  return dir;
}

function loadLatestSealed(repo: string): { audit: Audit; report: ReportJson } {
  const dir = join(repo, ".agent-readiness/history/audits");
  const latestId = readdirSync(dir).sort().pop()!;
  return {
    audit: JSON.parse(readFileSync(join(dir, latestId, "audit.json"), "utf8")) as Audit,
    report: JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8")) as ReportJson,
  };
}

function loadDraftAudit(repo: string): Audit {
  const workDir = join(repo, ".agent-readiness/work");
  const id = readdirSync(workDir).find((d) => d.startsWith("aud-"))!;
  return JSON.parse(readFileSync(join(workDir, id, "audit.json"), "utf8")) as Audit;
}

describe("Wave 5C-1 real-entry-point E2E wiring", () => {
  test("service-mocked-only populates audit.archetypes & audit.serviceChecks and caps at Level 1 on real CLI audit", () => {
    const repo = materialize("service-mocked-only");
    try {
      const r = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none"], DISPOSABLE_VM_ENV);
      assert.equal(r.code, 0, r.out);
      const { audit, report } = loadLatestSealed(repo);

      const arch = audit.archetypes?.["service-mocked-only"];
      assert.ok(arch, "audit.archetypes must be populated by cmdScan");
      assert.equal(arch.archetype, "service");
      assert.equal(arch.requiresServiceGates, true);
      assert.equal(audit.profile?.components.find((c) => c.id === "service-mocked-only")?.archetype, "service");

      const checks = audit.serviceChecks?.["service-mocked-only"] ?? [];
      assert.ok(checks.length >= 4, `expected 4 service checks, got ${checks.length}`);
      const byId = Object.fromEntries(checks.map((c) => [c.checkId, c]));
      assert.equal(byId["service.emulated_deps"]?.outcome, "not_met");
      assert.equal(byId["service.boot_smoke"]?.outcome, "not_met");

      assert.equal(report.maturity.level, 1);
      assert.equal(report.maturity.couldBe, null);
      const capConds = report.components.included[0].capReasons.map((c) => c.condition);
      assert.ok(capConds.includes("service.emulated_deps"), `capReasons missing service.emulated_deps: ${capConds.join(", ")}`);
      assert.ok(capConds.includes("service.boot_smoke"), `capReasons missing service.boot_smoke: ${capConds.join(", ")}`);

      const serviceExpl = (report.explanations ?? []).filter(
        (e) => e.kind === "condition" && /emulated|boot/i.test(e.subject),
      );
      assert.ok(serviceExpl.length >= 2, "expected explanations for service conditions");
      for (const ex of serviceExpl) {
        assert.notEqual(ex.ran, "nothing ran for it", `explanation for ${ex.subject} must describe the service check that ran`);
      }
    } finally {
      removeTree(repo);
    }
  });

  test("library-component-exempt and healthy-node classify as exempt libraries with zero sidecars and reach Level 2", () => {
    for (const fixture of ["library-component-exempt", "healthy-node"]) {
      const repo = materialize(fixture);
      try {
        const r = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none"], DISPOSABLE_VM_ENV);
        assert.equal(r.code, 0, `${fixture}: ${r.out}`);
        const { audit, report } = loadLatestSealed(repo);
        const compId = audit.profile!.components.find((c) => c.assessed)!.id;

        assert.equal(audit.archetypes?.[compId]?.archetype, "library", `${fixture} archetype`);
        assert.equal(audit.archetypes?.[compId]?.exempt, "library_component", `${fixture} exempt`);
        assert.equal(audit.archetypes?.[compId]?.requiresServiceGates, false, `${fixture} requiresServiceGates`);
        assert.equal(audit.profile?.components.find((c) => c.id === compId)?.exempt, "library_component");
        assert.equal(audit.serviceChecks?.[compId], undefined, `${fixture} must skip sidecars/service checks`);
        assert.equal(report.maturity.level, 2, `${fixture} must reach Level 2`);
      } finally {
        removeTree(repo);
      }
    }
  });

  test("service-compose-contracts populates real audit.serviceChecks via Docker sidecars or reports blocked emulated_deps on Docker-less VMs", () => {
    const repo = materialize("service-compose-contracts");
    const hasDocker = detectRuntime("auto") !== null;
    try {
      const r = hasDocker
        ? readiness(repo, ["audit", "--tier", "local-exec"], { SA_READINESS_EVAL_SEED: "v03-e2e-compose" })
        : readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none"], DISPOSABLE_VM_ENV);
      assert.equal(r.code, 0, r.out);
      const { audit, report } = loadLatestSealed(repo);

      assert.equal(audit.archetypes?.["service-compose-contracts"]?.archetype, "service");
      const checks = audit.serviceChecks?.["service-compose-contracts"] ?? [];
      const byId = Object.fromEntries(checks.map((c) => [c.checkId, c]));
      assert.equal(byId["service.offline_stubs"]?.outcome, "pass", byId["service.offline_stubs"]?.summary);
      assert.equal(byId["service.boot_smoke"]?.outcome, "pass", byId["service.boot_smoke"]?.summary);
      assert.equal(byId["service.migrations_and_contracts"]?.outcome, "pass", byId["service.migrations_and_contracts"]?.summary);

      if (hasDocker) {
        assert.equal(byId["service.emulated_deps"]?.outcome, "pass", byId["service.emulated_deps"]?.summary);
      } else {
        assert.equal(byId["service.emulated_deps"]?.outcome, "blocked", "container-only compose sidecars without Docker must be blocked, not not_met");
        assert.equal(byId["service.emulated_deps"]?.blockedReason, NESTED_RUNTIME_UNAVAILABLE);
        const emuCap = report.components.included[0].capReasons.find((c) => c.condition === "service.emulated_deps");
        assert.equal(emuCap?.state, "blocked", "service.emulated_deps must appear as blocked in capReasons, never not_met");
      }
    } finally {
      removeTree(repo);
    }
  });

  test("keyless disposable-VM service-with-boot-smoke passes all 4 service.* checks and earns Level 2 end-to-end", async () => {
    const port = await getFreePort();
    const repo = makeGitRepo("loopback-svc", {
      ".nvmrc": "22\n",
      "package.json": JSON.stringify(
        {
          name: "loopback-billing-svc",
          version: "1.0.0",
          private: true,
          type: "module",
          engines: { node: ">=22" },
          scripts: {
            build: "node scripts/build.mjs",
            lint: "node scripts/lint.mjs",
            start: "node src/server.js",
            "db:migrate": "node scripts/migrate.mjs",
            test: "node --test",
          },
        },
        null,
        2,
      ),
      "package-lock.json": JSON.stringify(
        { name: "loopback-billing-svc", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "loopback-billing-svc", version: "1.0.0" } } },
        null,
        2,
      ),
      ".agent-readiness/policy.json": JSON.stringify(
        {
          schema: "agent-readiness/policy@1",
          components: {
            "loopback-billing-svc": {
              archetype: "service",
              readinessProbe: {
                url: `http://127.0.0.1:${port}/health`,
                expectedStatus: 200,
                timeoutSec: 10,
                intervalMs: 50,
              },
            },
          },
        },
        null,
        2,
      ),
      "migrations/001_init.sql": "CREATE TABLE invoices (id TEXT PRIMARY KEY, total INTEGER NOT NULL);\n",
      "openapi.yaml": "openapi: 3.0.3\ninfo:\n  title: Loopback Billing\n  version: 1.0.0\npaths:\n  /health:\n    get:\n      responses:\n        '200':\n          description: ok\n",
      "scripts/build.mjs": "import { readFileSync } from 'node:fs'; readFileSync('src/billing.js', 'utf8'); readFileSync('src/server.js', 'utf8');\n",
      "scripts/lint.mjs": [
        "import { readFileSync, readdirSync } from 'node:fs';",
        "let problems = 0;",
        "for (const f of readdirSync('src')) {",
        "  if (!f.endsWith('.js')) continue;",
        "  const t = readFileSync('src/' + f, 'utf8');",
        "  if (/\\bdebugger\\b|\\bvar\\s+|[^!=]==[^=]/.test(t)) { console.error('lint violation in ' + f); problems++; }",
        "}",
        "process.exit(problems ? 1 : 0);",
      ].join("\n"),
      "scripts/migrate.mjs": "import { readFileSync } from 'node:fs'; if (!readFileSync('migrations/001_init.sql', 'utf8').includes('CREATE TABLE')) process.exit(1); console.log('migrated');\n",
      "src/billing.js": [
        "export function computeTotal(price, qty) {",
        "  if (qty >= 10) return price * qty - 15;",
        "  if (qty >= 5) return price * qty - 5;",
        "  return price * qty;",
        "}",
        "export function computeTax(amount, tier) {",
        "  if (tier === 2) return amount + 12;",
        "  if (tier === 1) return amount + 4;",
        "  return amount;",
        "}",
        "export function applyCredit(total, credit) {",
        "  if (credit > total) return 0;",
        "  return total - credit;",
        "}",
      ].join("\n"),
      "src/server.js": [
        "import { createServer } from 'node:http';",
        "import { computeTotal } from './billing.js';",
        "const srv = createServer((req, res) => {",
        "  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, sample: computeTotal(10, 2) })); return; }",
        "  res.writeHead(404); res.end();",
        "});",
        `srv.listen(${port}, '127.0.0.1');`,
        "process.on('SIGTERM', () => srv.close(() => process.exit(0)));",
        "process.on('SIGINT', () => srv.close(() => process.exit(0)));",
      ].join("\n"),
      "test/billing.test.js": [
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        "import { applyCredit, computeTax, computeTotal } from '../src/billing.js';",
        "test('computeTotal applies tier discounts at exact boundaries', () => {",
        "  assert.equal(computeTotal(10, 4), 40);",
        "  assert.equal(computeTotal(10, 5), 45);",
        "  assert.equal(computeTotal(10, 9), 85);",
        "  assert.equal(computeTotal(10, 10), 85);",
        "});",
        "test('computeTax adds tier surcharges', () => {",
        "  assert.equal(computeTax(100, 0), 100);",
        "  assert.equal(computeTax(100, 1), 104);",
        "  assert.equal(computeTax(100, 2), 112);",
        "});",
        "test('applyCredit subtracts or clamps at zero', () => {",
        "  assert.equal(applyCredit(100, 25), 75);",
        "  assert.equal(applyCredit(100, 100), 0);",
        "  assert.equal(applyCredit(100, 101), 0);",
        "});",
      ].join("\n"),
    });
    try {
      const r = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none"], DISPOSABLE_VM_ENV);
      assert.equal(r.code, 0, r.out);
      const { audit, report } = loadLatestSealed(repo);

      assert.equal(audit.archetypes?.["loopback-billing-svc"]?.archetype, "service");
      const checks = audit.serviceChecks?.["loopback-billing-svc"] ?? [];
      const byId = Object.fromEntries(checks.map((c) => [c.checkId, c]));
      assert.equal(byId["service.emulated_deps"]?.outcome, "pass", byId["service.emulated_deps"]?.summary);
      assert.equal(byId["service.offline_stubs"]?.outcome, "pass", byId["service.offline_stubs"]?.summary);
      assert.equal(byId["service.boot_smoke"]?.outcome, "pass", byId["service.boot_smoke"]?.summary);
      assert.equal(byId["service.migrations_and_contracts"]?.outcome, "pass", byId["service.migrations_and_contracts"]?.summary);

      const l2ServiceExpl = (report.explanations ?? []).filter(
        (e) => e.kind === "condition" && /emulated|offline stub|boot|migration/i.test(e.subject) && !/Path A/i.test(e.subject),
      );
      assert.ok(l2ServiceExpl.length >= 3, `expected explanations for L2 service checks, got ${l2ServiceExpl.length}`);
      for (const ex of l2ServiceExpl) {
        assert.notEqual(ex.ran, "nothing ran for it", `${ex.subject} must show the executed service check`);
      }
      assert.equal(report.maturity.level, 2, JSON.stringify(report.components.included[0].capReasons));
    } finally {
      removeTree(repo);
    }
  });

  test("framework-library self-name regressions: starlette (Python), gin (Go), and axum (Rust) classify as library", () => {
    const pyRepo = makeGitRepo("starlette", {
      "pyproject.toml": [
        "[build-system]",
        'requires = ["hatchling"]',
        'build-backend = "hatchling.build"',
        "",
        "[project]",
        'name = "starlette"',
        'version = "0.45.0"',
        'description = "The little ASGI library that shines."',
        'dependencies = ["anyio>=3.6.2,<5"]',
        "",
        "[dependency-groups]",
        'dev = ["pytest", "uvicorn"]',
      ].join("\n"),
      "starlette/__init__.py": "__version__ = '0.45.0'\n",
    });

    const goRepo = makeGitRepo("gin", {
      "go.mod": "module github.com/gin-gonic/gin\n\ngo 1.22\n\nrequire (\n\tgithub.com/stretchr/testify v1.9.0\n)\n",
      "gin.go": "package gin\n\nfunc Version() string { return \"v1.10.0\" }\n",
    });

    const rustRepo = makeGitRepo("axum", {
      "Cargo.toml": [
        "[package]",
        'name = "axum"',
        'version = "0.7.5"',
        'description = "Ergonomic and modular web framework"',
        "",
        "[dependencies]",
        'http = "1.0"',
        "",
        "[dev-dependencies]",
        'axum = { path = "." }',
      ].join("\n"),
      "src/lib.rs": "pub fn version() -> &'static str { \"0.7.5\" }\n",
    });

    const pySvcRepo = makeGitRepo("fastapi-svc", {
      "pyproject.toml": [
        "[build-system]",
        'requires = ["hatchling"]',
        'build-backend = "hatchling.build"',
        "",
        "[project]",
        'name = "orders-api"',
        'version = "0.1.0"',
        'dependencies = ["fastapi>=0.110", "uvicorn>=0.29"]',
      ].join("\n"),
      "orders/__init__.py": "app = None\n",
    });

    try {
      for (const [label, repo, expectedArchetype] of [
        ["starlette", pyRepo, "library"],
        ["gin", goRepo, "library"],
        ["axum", rustRepo, "library"],
        ["orders-api", pySvcRepo, "service"],
      ] as const) {
        assert.equal(readiness(repo, ["init"]).code, 0, `${label} init`);
        const scan = readiness(repo, ["scan"]);
        assert.equal(scan.code, 0, `${label} scan: ${scan.out}`);
        const draft = loadDraftAudit(repo);
        const compId = draft.profile!.components[0].id;
        assert.equal(draft.archetypes?.[compId]?.archetype, expectedArchetype, `${label} must classify as ${expectedArchetype}`);
        if (expectedArchetype === "library") {
          assert.equal(draft.archetypes?.[compId]?.exempt, "library_component", `${label} must be library_component exempt`);
        }
      }
    } finally {
      removeTree(pyRepo);
      removeTree(goRepo);
      removeTree(rustRepo);
      removeTree(pySvcRepo);
    }
  });

  test("fail-closed missing and undetermined archetypes under 2027-01 while preserving 2026-12-beta compatibility", () => {
    const missing = makeAudit({ rubric: "2027-01", components: [{ id: "unclassified", share: 1, faults: "pass", archetype: null }] });
    delete missing.archetypes;
    const missingStates = componentStates(missing, r2027, "unclassified");
    for (const c of ["service.emulated_deps", "service.offline_stubs", "service.boot_smoke", "service.migrations_and_contracts"] as const) {
      assert.equal(missingStates[c].state, "unknown", `missing archetype must fail closed for ${c}`);
      assert.ok(missingStates[c].reason.startsWith(UNDETERMINED), `${c} reason must carry UNDETERMINED prefix`);
      assert.ok(!missingStates[c].reason.includes("exempt: library_component"), `${c} must never grant library exemption`);
    }
    assert.equal(missingStates["api.external_fidelity"].state, "not_measured");
    assert.equal(missingStates["api.breaking_diff"].state, "not_measured");
    const missingLvl = componentLevel(r2027, statesOf(missingStates));
    assert.deepEqual([missingLvl.level, missingLvl.couldBe], [1, 2]);

    const undetermined = makeAudit({ rubric: "2027-01", components: [{ id: "ambig", share: 1, faults: "pass", archetype: "undetermined" }] });
    const undetStates = componentStates(undetermined, r2027, "ambig");
    assert.equal(undetStates["service.boot_smoke"].state, "unknown");
    assert.ok(undetStates["service.boot_smoke"].reason.startsWith(UNDETERMINED));
    assert.equal(undetStates["api.external_fidelity"].state, "not_measured");
    const undetLvl = componentLevel(r2027, statesOf(undetStates), undefined, { archetype: "undetermined" });
    assert.deepEqual([undetLvl.level, undetLvl.couldBe], [1, 2]);

    const legacy = makeAudit({ rubric: "2026-12-beta", components: [{ id: "old-app", share: 1, faults: "pass", archetype: null }] });
    delete legacy.archetypes;
    const legacyLvl = componentLevel(r2026, statesOf(componentStates(legacy, r2026, "old-app")));
    assert.equal(legacyLvl.level, 2, "2026-12-beta without audit.archetypes must remain Level 2");
  });

  test("checkBootSmoke scrubs host secrets in both direct and sandboxed executor modes", async () => {
    const awsKey = ["AWS", "SECRET", "ACCESS", "KEY"].join("_");
    const prevAws = process.env[awsKey];
    const prevSeal = process.env.SA_READINESS_SEAL_KEY;
    const awsSentinel = "sentinel-aws-secret-value-5c1";
    const sealSentinel = "sentinel-seal-key-value-5c1";
    process.env[awsKey] = awsSentinel;
    process.env.SA_READINESS_SEAL_KEY = sealSentinel;

    const dir = mkdtempSync(join(tmpdir(), "readiness-boot-env-"));
    const port1 = await getFreePort();
    const port2 = await getFreePort();
    writeFileSync(
      join(dir, "server.mjs"),
      [
        "import http from 'node:http';",
        "import { writeFileSync } from 'node:fs';",
        "const port = Number(process.env.SA_TEST_PORT);",
        "const dumpFile = process.env.SA_TEST_DUMP_FILE;",
        "const keys = Object.keys(process.env).sort();",
        "const vals = Object.values(process.env).join('\\n');",
        "writeFileSync(dumpFile, JSON.stringify({ keys, hasAwsVal: vals.includes(process.env.SA_TEST_NEEDLE_A), hasSealVal: vals.includes(process.env.SA_TEST_NEEDLE_B) }));",
        "const srv = http.createServer((req, res) => {",
        "  res.writeHead(200, { 'content-type': 'text/plain' });",
        "  res.end('ok');",
        "});",
        "srv.listen(port, '127.0.0.1');",
        "process.on('SIGTERM', () => srv.close(() => process.exit(0)));",
      ].join("\n"),
    );

    const cls: ArchetypeClassification = {
      component: "api",
      path: ".",
      archetype: "service",
      source: "policy",
      exempt: null,
      requiresServiceGates: true,
      signals: ["policy override (service)"],
      backingStores: [],
      externalApis: [],
      settleBy: null,
    };
    const pol = componentPolicy(null, "api");

    try {
      // 1. Direct mode (no exec) must still scrub parent process.env.
      const dumpDirect = join(dir, "env-direct.json");
      const directRes = await checkBootSmoke({
        classification: cls,
        policy: pol,
        cwd: dir,
        startCommand: `${JSON.stringify(process.execPath)} server.mjs`,
        probe: { url: `http://127.0.0.1:${port1}/health`, expectedStatus: 200, timeoutSec: 10, intervalMs: 50 },
        smoke: { kind: "http", url: `http://127.0.0.1:${port1}/health`, expectedStatus: 200, bodyContains: "ok" },
        networkOff: true,
        env: { SA_TEST_PORT: String(port1), SA_TEST_DUMP_FILE: dumpDirect, SA_TEST_NEEDLE_A: awsSentinel, SA_TEST_NEEDLE_B: sealSentinel },
      });
      assert.equal(directRes.outcome, "pass", directRes.summary);
      const directDump = JSON.parse(readFileSync(dumpDirect, "utf8")) as { keys: string[] };
      assert.ok(!directDump.keys.includes(awsKey), "direct mode must strip AWS secret key");
      assert.ok(!directDump.keys.includes("SA_READINESS_SEAL_KEY"), "direct mode must strip SA_READINESS_SEAL_KEY");

      // 2. Sandboxed vmExecutor mode (unshare -rn + scrubbedEnv) must also isolate secrets and pass.
      const dumpVm = join(dir, "env-vm.json");
      const ex = vmExecutor(dir, [], false, true);
      try {
        ex.offline();
        const vmRes = await checkBootSmoke({
          classification: cls,
          policy: pol,
          cwd: dir,
          startCommand: `${JSON.stringify(process.execPath)} server.mjs`,
          probe: { url: `http://127.0.0.1:${port2}/health`, expectedStatus: 200, timeoutSec: 10, intervalMs: 50 },
          smoke: { kind: "http", url: `http://127.0.0.1:${port2}/health`, expectedStatus: 200, bodyContains: "ok" },
          networkOff: true,
          exec: ex.exec,
          execCwd: ".",
          env: { SA_TEST_PORT: String(port2), SA_TEST_DUMP_FILE: dumpVm, SA_TEST_NEEDLE_A: awsSentinel, SA_TEST_NEEDLE_B: sealSentinel },
        });
        assert.equal(vmRes.outcome, "pass", vmRes.summary);
        assert.equal(vmRes.details.zeroOrphans, true);
        const vmDump = JSON.parse(readFileSync(dumpVm, "utf8")) as { keys: string[] };
        assert.ok(!vmDump.keys.includes(awsKey), "executor mode must strip AWS secret key");
        assert.ok(!vmDump.keys.includes("SA_READINESS_SEAL_KEY"), "executor mode must strip SA_READINESS_SEAL_KEY");
      } finally {
        ex.close();
      }
    } finally {
      if (prevAws === undefined) delete process.env[awsKey];
      else process.env[awsKey] = prevAws;
      if (prevSeal === undefined) delete process.env.SA_READINESS_SEAL_KEY;
      else process.env.SA_READINESS_SEAL_KEY = prevSeal;
      removeTree(dir);
    }
  });

  test("Testcontainers on non-disposable host without compose fallback records blocked (nested_runtime_unavailable)", () => {
    const repo = makeGitRepo("tc-blocked", {
      ".nvmrc": "22\n",
      "package.json": JSON.stringify(
        {
          name: "tc-orders-svc",
          version: "1.0.0",
          private: true,
          type: "module",
          dependencies: { express: "4.19.2", pg: "8.11.3" },
          devDependencies: { testcontainers: "10.11.0" },
          scripts: { test: "node --test" },
        },
        null,
        2,
      ),
      "package-lock.json": JSON.stringify(
        { name: "tc-orders-svc", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "tc-orders-svc", version: "1.0.0" } } },
        null,
        2,
      ),
      "src/index.js": "export const ok = true;\n",
      "test/index.test.js": "import assert from 'node:assert/strict'; import { test } from 'node:test'; test('ok', () => assert.equal(1, 1));\n",
    });
    try {
      const r = readiness(
        repo,
        ["audit", "--tier", "local-exec", "--runtime", "none", "--allow-host", "--no-mutants"],
        { SA_READINESS_VM_DETECT: "off", SA_READINESS_EVAL_SEED: "v03-tc-blocked" },
      );
      assert.equal(r.code, 0, r.out);
      const { audit } = loadLatestSealed(repo);

      assert.equal(audit.archetypes?.["tc-orders-svc"]?.archetype, "service");
      const emu = audit.serviceChecks?.["tc-orders-svc"]?.find((c) => c.checkId === "service.emulated_deps");
      assert.ok(emu, "service.emulated_deps must be recorded in audit.serviceChecks");
      assert.equal(emu.outcome, "blocked", `expected blocked, got ${emu.outcome}: ${emu.summary}`);
      assert.equal(emu.blockedReason, NESTED_RUNTIME_UNAVAILABLE);
    } finally {
      removeTree(repo);
    }
  });
});
