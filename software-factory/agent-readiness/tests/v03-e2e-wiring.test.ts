import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { generateKeyPairSync, sign as cryptoSign } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { detectRuntime } from "../skill/agent-readiness/scripts/lib/container.ts";
import { NESTED_RUNTIME_UNAVAILABLE } from "../skill/agent-readiness/scripts/lib/emulation.ts";
import { componentLevel, statesOf } from "../skill/agent-readiness/scripts/lib/levels.ts";
import type { CalibratedFaultEstimate } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { componentPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { classifyMachine, thisMachine } from "../skill/agent-readiness/scripts/lib/proofenv.ts";
import { vmExecutor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { UNDETERMINED, componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { checkBootSmoke } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { removeTree } from "../skill/agent-readiness/scripts/lib/teardown.ts";
import type { Audit, HistoryLine, ReportJson, Roadmap } from "../skill/agent-readiness/scripts/lib/types.ts";
import { sha256 } from "../skill/agent-readiness/scripts/lib/util.ts";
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

const canRunDisposableVm =
  classifyMachine({ ...thisMachine(), env: { ...process.env, ...DISPOSABLE_VM_ENV } })?.outcome === "detected";
const hasDocker = detectRuntime("auto") !== null;
const e2eRuntimeArgs = (): string[] => (canRunDisposableVm ? ["--runtime", "none"] : hasDocker ? [] : ["--runtime", "none"]);
const e2eRuntimeEnv = (extra: Record<string, string> = {}): Record<string, string> =>
  canRunDisposableVm
    ? { ...DISPOSABLE_VM_ENV, ...extra }
    : { SA_READINESS_EVAL_SEED: DISPOSABLE_VM_ENV.SA_READINESS_EVAL_SEED, ...extra };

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
  const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8")) as ReportJson;
  const latestId = report.audit.id;
  return {
    audit: JSON.parse(readFileSync(join(dir, latestId, "audit.json"), "utf8")) as Audit,
    report,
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
      const r = readiness(repo, ["audit", "--tier", "local-exec", ...e2eRuntimeArgs()], e2eRuntimeEnv());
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
        const r = readiness(repo, ["audit", "--tier", "local-exec", ...e2eRuntimeArgs()], e2eRuntimeEnv());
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
      const r = readiness(repo, ["audit", "--tier", "local-exec", ...e2eRuntimeArgs()], e2eRuntimeEnv());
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

function gitCommitAt(dir: string, message: string, isoDate: string): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Contributor A",
    GIT_AUTHOR_EMAIL: "a@example.com",
    GIT_COMMITTER_NAME: "Contributor A",
    GIT_COMMITTER_EMAIL: "a@example.com",
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  };
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", message], { cwd: dir, env });
}

function makeHeldOutHistoryRepo(
  prefix: string,
  opts: {
    pkgName: string;
    servicePort?: number;
    owner?: string;
    extraFiles?: Record<string, string>;
    commitBaseDate?: string;
  },
): string {
  const dir = mkdtempSync(join(tmpdir(), `readiness-${prefix}-`));
  const isService = opts.servicePort !== undefined;
  const write = (rel: string, text: string) => {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  };
  const baseDate = opts.commitBaseDate ?? "2026-10-01T12:00:00Z";

  const scripts: Record<string, string> = {
    test: "node --test",
    ...(isService ? { start: "node src/server.js", "db:migrate": "node scripts/migrate.mjs" } : {}),
  };
  write(".nvmrc", "22\n");
  write(
    "package.json",
    JSON.stringify(
      {
        name: opts.pkgName,
        version: "1.0.0",
        type: "module",
        ...(isService ? { private: true } : { exports: "./src/mod1.js" }),
        engines: { node: ">=22" },
        scripts,
      },
      null,
      2,
    ),
  );
  write(
    "package-lock.json",
    JSON.stringify(
      { name: opts.pkgName, version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: opts.pkgName, version: "1.0.0" } } },
      null,
      2,
    ),
  );
  write(
    ".github/CODEOWNERS",
    "* @acme/platform\n/.cursor/ @acme/security\n/.agent-readiness/ @acme/security\n/.github/workflows/ @acme/security\n",
  );
  write(
    ".github/rulesets/main.json",
    JSON.stringify(
      {
        name: "main",
        enforcement: "active",
        branch: "main",
        rules: [
          { type: "pull_request" },
          { type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } },
          { type: "non_fast_forward" },
        ],
      },
      null,
      2,
    ),
  );
  write(
    ".github/workflows/ci.yml",
    ["name: ci", "on: [push, pull_request]", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - run: npm test"].join("\n") + "\n",
  );
  const policyDoc: Record<string, unknown> = {
    schema: "agent-readiness/policy@1",
    ...(opts.owner ? { owner: opts.owner } : {}),
    outcomes: { windowDays: 28, revertDays: 14, maxRevertRate: 0.05 },
    components: {
      [opts.pkgName]: isService
        ? {
            archetype: "service",
            externalApis: "contract_pinned",
            contractPath: "openapi.yaml",
            readinessProbe: {
              url: `http://127.0.0.1:${opts.servicePort}/health`,
              expectedStatus: 200,
              timeoutSec: 10,
              intervalMs: 50,
            },
          }
        : {
            archetype: "library",
          },
    },
  };
  write(".agent-readiness/policy.json", JSON.stringify(policyDoc, null, 2));

  if (isService) {
    write("migrations/001_init.sql", "CREATE TABLE items (id TEXT PRIMARY KEY);\n");
    write("scripts/migrate.mjs", "import { readFileSync } from 'node:fs'; if (!readFileSync('migrations/001_init.sql', 'utf8').includes('CREATE TABLE')) process.exit(1);\n");
    write(
      "openapi.yaml",
      "openapi: 3.0.3\ninfo:\n  title: Orders API\n  version: 1.2.0\npaths:\n  /health:\n    get:\n      responses:\n        '200':\n          description: ok\n",
    );
    write(
      "wiremock/mappings/health.json",
      JSON.stringify({ request: { method: "GET", urlPath: "/health" }, response: { status: 200, jsonBody: { ok: true } } }, null, 2),
    );
    write(
      "src/server.js",
      [
        "import { createServer } from 'node:http';",
        "import { calc1 } from './mod1.js';",
        "const port = Number(process.env.PORT ?? 0) || " + opts.servicePort + ";",
        "const srv = createServer((req, res) => {",
        "  if (req.url === '/health') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, v: calc1(10) })); return; }",
        "  res.writeHead(404); res.end();",
        "});",
        "srv.listen(port, '127.0.0.1');",
        "process.on('SIGTERM', () => srv.close(() => process.exit(0)));",
        "process.on('SIGINT', () => srv.close(() => process.exit(0)));",
      ].join("\n"),
    );
  }
  for (let i = 1; i <= 12; i++) {
    write(`src/mod${i}.js`, `export function calc${i}(x) {\n  return 0;\n}\n`);
  }
  for (const [rel, text] of Object.entries(opts.extraFiles ?? {})) write(rel, text);

  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  gitCommitAt(dir, "initial scaffold", baseDate);

  const baseMs = Date.parse(baseDate);
  for (let i = 1; i <= 12; i++) {
    const dt = new Date(baseMs + i * 86_400_000).toISOString();
    write(
      `src/mod${i}.js`,
      [
        `export function calc${i}(x) {`,
        `  if (x >= 10) return x + ${i};`,
        `  if (x >= 5) return x + 1;`,
        `  return x;`,
        `}`,
      ].join("\n") + "\n",
    );
    write(
      `test/mod${i}.test.js`,
      [
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        `import { calc${i} } from '../src/mod${i}.js';`,
        `test('calc${i} thresholds', () => {`,
        `  assert.equal(calc${i}(10), ${10 + i});`,
        `  assert.equal(calc${i}(9), 10);`,
        `  assert.equal(calc${i}(5), 6);`,
        `  assert.equal(calc${i}(4), 4);`,
        `});`,
      ].join("\n") + "\n",
    );
    gitCommitAt(dir, `implement calc${i}`, dt);
  }

  // Separate inherited suite referencing all 12 modules so held-back passes also catch faults.
  const imports = Array.from({ length: 12 }, (_, idx) => `import { calc${idx + 1} } from '../src/mod${idx + 1}.js';`);
  const checks = Array.from(
    { length: 12 },
    (_, idx) =>
      `  assert.equal(calc${idx + 1}(10), ${10 + idx + 1}); assert.equal(calc${idx + 1}(9), 10); assert.equal(calc${idx + 1}(5), 6); assert.equal(calc${idx + 1}(4), 4);`,
  );
  write(
    "test/inherited.test.js",
    ["import assert from 'node:assert/strict';", "import { test } from 'node:test';", ...imports, "test('inherited integration assertions', () => {", ...checks, "});"].join("\n") + "\n",
  );
  gitCommitAt(dir, "add inherited integration test suite", new Date(baseMs + 13 * 86_400_000).toISOString());
  return dir;
}

function makeParityPrDataset(opts: {
  asOfDate: string;
  agentCount: number;
  controlCount: number;
  spreadDays?: number;
  offsetStartDays?: number;
  repoSlug?: string;
}): { prs: Record<string, unknown>[]; ciAtHead: Record<string, unknown> } {
  const endMs = Date.parse(`${opts.asOfDate}T12:00:00Z`);
  const spread = opts.spreadDays ?? 24;
  const offsetStart = opts.offsetStartDays ?? 2;
  const prs: Record<string, unknown>[] = [];
  let num = 100;
  for (let i = 0; i < opts.agentCount; i++) {
    const daysAgo = offsetStart + (i % spread);
    const created = new Date(endMs - daysAgo * 86_400_000);
    const merged = new Date(created.getTime() + 12 * 3_600_000);
    prs.push({
      number: num++,
      headRefName: `cursor/feat-${i + 1}`,
      author: "dev-a",
      labels: ["agent"],
      createdAt: created.toISOString(),
      mergedAt: merged.toISOString(),
      state: "MERGED",
      files: [`src/mod${(i % 12) + 1}.js`],
      firstCheck: "success",
      changesRequested: false,
      additions: 15,
      deletions: 3,
      revertedAt: null,
    });
  }
  for (let i = 0; i < opts.controlCount; i++) {
    const daysAgo = offsetStart + (i % spread);
    const created = new Date(endMs - daysAgo * 86_400_000);
    const merged = new Date(created.getTime() + 12 * 3_600_000);
    prs.push({
      number: num++,
      headRefName: `feature/human-${i + 1}`,
      author: "dev-b",
      labels: [],
      createdAt: created.toISOString(),
      mergedAt: merged.toISOString(),
      state: "MERGED",
      files: [`src/mod${(i % 12) + 1}.js`],
      firstCheck: "success",
      changesRequested: false,
      additions: 15,
      deletions: 3,
      revertedAt: null,
    });
  }
  return {
    prs,
    ciAtHead: {
      repoSlug: opts.repoSlug ?? "acme/orders",
      checkRuns: [{ name: "ci / test", status: "completed", conclusion: "success" }],
      commitStatuses: [],
    },
  };
}

describe("Wave 5C-2 real-entry-point E2E wiring (Gaps 3 & 4 + Seams A–J)", () => {
  test("Gap 3 + Seams B/C/F: real CLI earns Level 3 with --held-out, Path A, breaking diff, blast radius, CI-at-HEAD, policy.owner, and ci-attested seal (and unkeyed stays Level 2)", async () => {
    const port = await getFreePort();
    const repo = makeHeldOutHistoryRepo("l3-service", {
      pkgName: "orders-svc",
      servicePort: port,
      owner: "Platform team",
      commitBaseDate: "2026-10-20T12:00:00Z",
    });
    const prsPath = join(tmpdir(), `readiness-l3-prs-${Date.now()}.json`);
    const nowEnv = e2eRuntimeEnv({
      SA_READINESS_NOW: "2026-11-20T12:00:00Z",
      SA_READINESS_SEAL_KEY: "test-ci-hmac-secret-5c2",
    });
    try {
      writeFileSync(prsPath, JSON.stringify(makeParityPrDataset({ asOfDate: "2026-11-20", agentCount: 80, controlCount: 80 }), null, 2));

      assert.equal(readiness(repo, ["init", "--tier", "local-exec"], nowEnv).code, 0);
      const scan = readiness(repo, ["scan"], nowEnv);
      assert.equal(scan.code, 0, scan.out);
      const replayRes = readiness(repo, ["replay", ...e2eRuntimeArgs(), "--held-out"], nowEnv);
      assert.equal(replayRes.code, 0, replayRes.out);
      const outcomesRes = readiness(repo, ["outcomes", "--input", prsPath], nowEnv);
      assert.equal(outcomesRes.code, 0, outcomesRes.out);
      const sealRes = readiness(repo, ["seal"], nowEnv);
      assert.equal(sealRes.code, 0, sealRes.out);

      const { audit, report } = loadLatestSealed(repo);
      const roadmap = JSON.parse(readFileSync(join(repo, ".agent-readiness/roadmap.json"), "utf8")) as Roadmap;
      const md = readFileSync(join(repo, ".agent-readiness/latest/report.md"), "utf8");
      const html = readFileSync(join(repo, ".agent-readiness/latest/report.html"), "utf8");

      assert.equal(audit.blastRadius?.outcome, "pass", audit.blastRadius?.summary);
      const checks = Object.fromEntries((audit.serviceChecks?.["orders-svc"] ?? []).map((c) => [c.checkId, c]));
      assert.equal(checks["api.external_fidelity"]?.outcome, "pass", checks["api.external_fidelity"]?.summary);
      assert.equal(checks["api.breaking_diff"]?.outcome, "pass", checks["api.breaking_diff"]?.summary);
      assert.equal(audit.heldOut?.scored, true);
      assert.equal(audit.heldOut?.components[0]?.q6?.verdict, "met", JSON.stringify(audit.heldOut?.components[0]?.q6));
      assert.equal(audit.ciAtHead?.verified, true);
      assert.equal(audit.ciAtHead?.parity, "aligned");
      assert.equal(audit.sealed?.attestation, "ci-attested");
      assert.equal(audit.sealed?.method, "hmac");
      assert.deepEqual(validateAgainst("audit", audit), []);
      assert.equal(roadmap.owner, "Platform team", "policy.json owner must populate roadmap.owner");
      assert.equal(report.maturity.level, 3, JSON.stringify(report.maturity.capReasons));
      assert.equal(report.details.heldOut?.scored, true);
      assert.match(md, /### Held-out check on recent changes \(Q6, scored for Level 3\)/);
      assert.doesNotMatch(md, /reported, not scored/i);
      assert.doesNotMatch(md, /Levels 3 and 4 are experimental/);
      assert.match(html, /Held-out check on recent changes \(Q6, scored for Level 3\)/);
      assert.doesNotMatch(html, /Levels 3 and 4 are experimental/);

      // Without SA_READINESS_SEAL_KEY (local unkeyed seal), the exact same repo stays capped at Level 2.
      const unkeyedEnv = e2eRuntimeEnv({ SA_READINESS_NOW: "2026-11-21T12:00:00Z", SA_READINESS_SEAL_KEY: "" });
      assert.equal(readiness(repo, ["init", "--tier", "local-exec", "--force"], unkeyedEnv).code, 0);
      assert.equal(readiness(repo, ["scan"], unkeyedEnv).code, 0);
      assert.equal(readiness(repo, ["replay", ...e2eRuntimeArgs(), "--held-out"], unkeyedEnv).code, 0);
      assert.equal(readiness(repo, ["outcomes", "--input", prsPath], unkeyedEnv).code, 0);
      const unkeyedSeal = readiness(repo, ["seal"], unkeyedEnv);
      assert.equal(unkeyedSeal.code, 0, unkeyedSeal.out);
      const unkeyed = loadLatestSealed(repo);
      assert.equal(unkeyed.audit.sealed?.attestation, "local");
      assert.equal(unkeyed.audit.sealed?.method, "unkeyed");
      assert.equal(unkeyed.report.maturity.level, 2, "local unkeyed seal must never earn Level 3");

      // Removing a path from openapi.yaml must fail api.breaking_diff on cmdScan.
      writeFileSync(
        join(repo, "openapi.yaml"),
        "openapi: 3.0.3\ninfo:\n  title: Orders API\n  version: 1.2.1\npaths:\n  /v2/health:\n    get:\n      responses:\n        '200':\n          description: ok\n",
      );
      gitCommitAt(repo, "breaking api change", "2026-11-22T12:00:00Z");
      assert.equal(readiness(repo, ["init", "--tier", "local-exec", "--force"], nowEnv).code, 0);
      assert.equal(readiness(repo, ["scan"], nowEnv).code, 0);
      const draftAfterBreak = loadDraftAudit(repo);
      const breakingCheck = draftAfterBreak.serviceChecks?.["orders-svc"]?.find((c) => c.checkId === "api.breaking_diff");
      assert.equal(breakingCheck?.outcome, "not_met", breakingCheck?.summary);
    } finally {
      removeTree(repo);
      removeTree(prsPath);
    }
  });

  test("Gap 3 + Seam A: real CLI earns Level 4 across two contiguous 28d ci-attested windows with real recheck() attestation stamping and adaptive 90d/180d lookback", () => {
    const repo = makeHeldOutHistoryRepo("l4-ledger", {
      pkgName: "core-lib",
      owner: "Core team",
      commitBaseDate: "2026-09-20T12:00:00Z",
    });
    const w1Prs = join(tmpdir(), `readiness-l4-w1-${Date.now()}.json`);
    const w2Prs = join(tmpdir(), `readiness-l4-w2-${Date.now()}.json`);
    const lookbackPrs = join(tmpdir(), `readiness-l4-180d-${Date.now()}.json`);
    const ciKey = "test-ci-l4-secret-5c2";
    const envAt = (iso: string, key = ciKey) =>
      e2eRuntimeEnv({
        SA_READINESS_NOW: iso,
        SA_READINESS_SEAL_KEY: key,
      });
    try {
      // Window 1: 2026-10-08 to 2026-11-05 (80 agent PRs, 80 control PRs -> statistically powered 95% CI parity) -> Level 3.
      writeFileSync(w1Prs, JSON.stringify(makeParityPrDataset({ asOfDate: "2026-11-05", agentCount: 80, controlCount: 80 }), null, 2));
      const e1 = envAt("2026-11-05T12:00:00Z");
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"], e1).code, 0);
      assert.equal(readiness(repo, ["scan"], e1).code, 0);
      assert.equal(readiness(repo, ["replay", ...e2eRuntimeArgs(), "--held-out"], e1).code, 0);
      assert.equal(readiness(repo, ["outcomes", "--input", w1Prs], e1).code, 0);
      const s1 = readiness(repo, ["seal"], e1);
      assert.equal(s1.code, 0, s1.out);
      const firstSealed = loadLatestSealed(repo);
      assert.equal(firstSealed.report.maturity.level, 3, JSON.stringify(firstSealed.report.maturity.capReasons));

      // Run real weekly ci-attested rechecks across Window 1 & Window 2 spans (<= 7 days apart).
      const recheckDates = [
        "2026-10-14T12:00:00Z",
        "2026-10-21T12:00:00Z",
        "2026-10-28T12:00:00Z",
        "2026-11-04T12:00:00Z",
        "2026-11-11T12:00:00Z",
        "2026-11-18T12:00:00Z",
        "2026-11-25T12:00:00Z",
        "2026-12-01T12:00:00Z",
      ];
      for (const dt of recheckDates) {
        const rck = readiness(repo, ["recheck", ...e2eRuntimeArgs()], envAt(dt));
        assert.equal(rck.code, 0, `recheck at ${dt}: ${rck.out}`);
      }

      // Verify Seam A: every recheck line carries attestation: "ci-attested", parentAuditId, and sealDigest.
      const histLines = readFileSync(join(repo, ".agent-readiness/history/history.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as HistoryLine);
      const rechecks = histLines.filter((h) => h.kind === "recheck");
      assert.equal(rechecks.length, recheckDates.length);
      for (const r of rechecks) {
        assert.equal(r.attestation, "ci-attested", `recheck ${r.id} must stamp ci-attested`);
        assert.equal(r.parentAuditId, firstSealed.audit.id, `recheck ${r.id} must stamp parentAuditId`);
        assert.equal(r.sealDigest, firstSealed.audit.sealed?.digest, `recheck ${r.id} must stamp sealDigest`);
      }

      // Push history to agent-readiness/history branch so readHistoryLedger reads the real ledger branch too.
      assert.equal(readiness(repo, ["history", "push"], envAt("2026-12-01T12:00:00Z")).code, 0);

      // Window 2: 2026-11-05 to 2026-12-03 (160 agent PRs = 2x baseline 80, 160 control PRs) -> Level 4!
      writeFileSync(w2Prs, JSON.stringify(makeParityPrDataset({ asOfDate: "2026-12-03", agentCount: 160, controlCount: 160 }), null, 2));
      const e2 = envAt("2026-12-03T12:00:00Z");
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"], e2).code, 0);
      assert.equal(readiness(repo, ["scan"], e2).code, 0);
      assert.equal(readiness(repo, ["replay", ...e2eRuntimeArgs(), "--held-out"], e2).code, 0);
      assert.equal(readiness(repo, ["outcomes", "--input", w2Prs], e2).code, 0);
      const s2 = readiness(repo, ["seal"], e2);
      assert.equal(s2.code, 0, s2.out);

      const secondSealed = loadLatestSealed(repo);
      assert.equal(secondSealed.audit.level4Outcomes?.["core-lib"]?.verdict, "met", JSON.stringify(secondSealed.audit.level4Outcomes?.["core-lib"]));
      assert.equal(secondSealed.audit.ledger?.byComponent?.["core-lib"]?.anchored, true, JSON.stringify(secondSealed.audit.ledger?.byComponent?.["core-lib"]));
      assert.equal(secondSealed.audit.ledger?.weeklyRecheck?.current, true, JSON.stringify(secondSealed.audit.ledger?.weeklyRecheck));
      assert.equal(secondSealed.report.maturity.level, 4, JSON.stringify(secondSealed.report.maturity.capReasons));

      // Verify adaptive 90d -> 180d lookback triggers when PRs fall between 100 and 150 days ago.
      writeFileSync(
        lookbackPrs,
        JSON.stringify(makeParityPrDataset({ asOfDate: "2026-12-03", agentCount: 80, controlCount: 80, spreadDays: 50, offsetStartDays: 100 }), null, 2),
      );
      assert.equal(readiness(repo, ["init", "--tier", "local-exec", "--force"], e2).code, 0);
      assert.equal(readiness(repo, ["scan"], e2).code, 0);
      assert.equal(readiness(repo, ["outcomes", "--input", lookbackPrs], e2).code, 0);
      const draft180 = loadDraftAudit(repo);
      const l4Any = draft180.level4Outcomes?.["*"] as unknown as { lookback?: { effectiveDays: number; widened: boolean }; verdict: string } | undefined;
      assert.equal(l4Any?.lookback?.widened, true, JSON.stringify(l4Any?.lookback));
      assert.equal(l4Any?.lookback?.effectiveDays, 180);
      assert.equal(l4Any?.verdict, "met");

      // Unkeyed recheck stamps attestation: "local" (never ci-attested).
      const localRck = readiness(repo, ["recheck", ...e2eRuntimeArgs()], envAt("2026-12-04T12:00:00Z", ""));
      assert.equal(localRck.code, 0, localRck.out);
      const lastLine = readFileSync(join(repo, ".agent-readiness/history/history.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((l) => JSON.parse(l) as HistoryLine)
        .at(-1)!;
      assert.equal(lastLine.kind, "recheck");
      assert.equal(lastLine.attestation, "local");
      assert.equal(lastLine.parentAuditId, secondSealed.audit.id);
    } finally {
      removeTree(repo);
      removeTree(w1Prs);
      removeTree(w2Prs);
      removeTree(lookbackPrs);
    }
  });

  test("Gap 4: real CLI wires fresh-salt slice, pinned-seed determinism, source-file reach, zero pre-seal mutant leak, and seal-time persistentMissed reconciliation", () => {
    const baseFiles: Record<string, string> = {
      ".nvmrc": "22\n",
      "package.json": JSON.stringify(
        {
          name: "stratified-lib",
          version: "1.0.0",
          type: "module",
          exports: "./src/routes/orders.js",
          scripts: { test: "node --test" },
        },
        null,
        2,
      ),
      "package-lock.json": JSON.stringify(
        { name: "stratified-lib", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "stratified-lib", version: "1.0.0" } } },
        null,
        2,
      ),
      "src/routes/orders.js": [
        "export function orderPrice(qty, price) {",
        "  if (qty >= 10) return qty * price - 20;",
        "  if (qty >= 5) return qty * price - 5;",
        "  return qty * price;",
        "}",
        "export function shippingFee(weight) {",
        "  if (weight > 20) return 30;",
        "  return 5;",
        "}",
        "// Two intentionally untested route branches so both survive in Audit 1:",
        "export function promoDiscount(v) {",
        "  if (v > 50) return 25;",
        "  return 0;",
        "}",
        "export function rushFee(v) {",
        "  if (v < 0) return -1;",
        "  return 0;",
        "}",
      ].join("\n") + "\n",
      "src/auth/tokens.js": [
        "export function isAdminRole(level) {",
        "  if (level >= 10) return true;",
        "  return false;",
        "}",
        "export function tokenTtl(days) {",
        "  if (days > 30) return 35;",
        "  if (days < 2) return 0;",
        "  return days;",
        "}",
      ].join("\n") + "\n",
      "src/db/repo.js": [
        "export function pageLimit(n) {",
        "  if (n > 100) return 120;",
        "  if (n < 1) return 10;",
        "  return n;",
        "}",
        "export function retryDelay(attempt) {",
        "  if (attempt >= 3) return 500;",
        "  return 100;",
        "}",
      ].join("\n") + "\n",
      "src/util/math.js": [
        "export function clampScore(x) {",
        "  if (x > 100) return 120;",
        "  if (x < 0) return -5;",
        "  return x;",
        "}",
        "// Intentionally untested branch to guarantee surviving mutants across audits:",
        "export function rareBonus(v) {",
        "  if (v > 50) return v + 99;",
        "  if (v < 0) return -1;",
        "  return v;",
        "}",
      ].join("\n") + "\n",
      "test/all.test.js": [
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        "import { orderPrice, promoDiscount, rushFee, shippingFee } from '../src/routes/orders.js';",
        "import { isAdminRole, tokenTtl } from '../src/auth/tokens.js';",
        "import { pageLimit, retryDelay } from '../src/db/repo.js';",
        "import { clampScore, rareBonus } from '../src/util/math.js';",
        "test('routes', () => {",
        "  assert.equal(orderPrice(10, 10), 80); assert.equal(orderPrice(9, 10), 85); assert.equal(orderPrice(5, 10), 45); assert.equal(orderPrice(4, 10), 40);",
        "  assert.equal(shippingFee(21), 30); assert.equal(shippingFee(20), 5);",
        "  assert.equal(promoDiscount(10), 0); assert.equal(rushFee(10), 0);",
        "});",
        "test('auth', () => {",
        "  assert.equal(isAdminRole(10), true); assert.equal(isAdminRole(9), false);",
        "  assert.equal(tokenTtl(31), 35); assert.equal(tokenTtl(30), 30); assert.equal(tokenTtl(1), 0); assert.equal(tokenTtl(2), 2);",
        "});",
        "test('db', () => {",
        "  assert.equal(pageLimit(101), 120); assert.equal(pageLimit(100), 100); assert.equal(pageLimit(0), 10); assert.equal(pageLimit(1), 1);",
        "  assert.equal(retryDelay(3), 500); assert.equal(retryDelay(2), 100);",
        "});",
        "test('math', () => {",
        "  assert.equal(clampScore(101), 120); assert.equal(clampScore(100), 100); assert.equal(clampScore(-1), -5); assert.equal(clampScore(0), 0);",
        "  assert.equal(rareBonus(10), 10);",
        "});",
      ].join("\n") + "\n",
    };

    const repo1 = makeGitRepo("gap4-a", baseFiles);
    const repo2 = makeGitRepo("gap4-b", baseFiles);
    const env = e2eRuntimeEnv({ SA_READINESS_EVAL_SEED: "gap4-determinism-seed" });
    try {
      // 1. Run init -> scan -> replay on repo1 and inspect pre-seal draft BEFORE seal().
      assert.equal(readiness(repo1, ["init", "--tier", "local-exec"], env).code, 0);
      assert.equal(readiness(repo1, ["scan"], env).code, 0);
      const rep1 = readiness(repo1, ["replay", ...e2eRuntimeArgs()], env);
      assert.equal(rep1.code, 0, rep1.out);

      const draft = loadDraftAudit(repo1);
      const draftFaultEv = [...draft.evidence].reverse().find((e) => e.condition === "faults");
      assert.ok(draftFaultEv?.estimate, "faults evidence must carry CalibratedFaultEstimate");
      const draftEst = draftFaultEv.estimate as CalibratedFaultEstimate;

      // Fresh-salt slice populated with deterministic pinned-seed salt (verified equal across repo2 below).
      assert.ok(draftEst.freshSalt, "estimate.freshSalt must be populated");
      assert.equal(draftEst.freshSalt.fraction, 0.25);
      assert.ok(draftEst.freshSalt.fixed.planted > 0, "fixed slice must plant faults");
      assert.ok(draftEst.freshSalt.fresh.planted > 0, "fresh slice must plant faults");
      assert.match(draftEst.freshSalt.salt ?? "", /^[0-9a-f]{32}$/);

      // Pre-seal zero-leak checks: no file/line/operator in draft mutants, no persistentMissed, no reach file paths!
      assert.equal(draftEst.persistentMissed, undefined, "persistentMissed must NOT leak into pre-seal draft audit.json");
      assert.ok(draftEst.reach && draftEst.reach.total >= 4 && draftEst.reach.planted > 0, JSON.stringify(draftEst.reach));
      assert.deepEqual(draftEst.reach.reachedFiles, [], "pre-seal reach must withhold reachedFiles");
      assert.deepEqual(draftEst.reach.unreachedPlantedFiles, [], "pre-seal reach must withhold unreachedPlantedFiles");
      assert.ok(draft.mutants.length > 0 && draft.mutants.every((m) => m.file === undefined && m.line === undefined && m.operator === undefined));

      // 2. Seal repo1 and verify revealMutants() populates persistentMissed and full reach!
      const seal1 = readiness(repo1, ["seal"], env);
      assert.equal(seal1.code, 0, seal1.out);
      const sealed1 = loadLatestSealed(repo1);
      const sealedFaultEv = [...sealed1.audit.evidence].reverse().find((e) => e.condition === "faults")!;
      const sealedEst = sealedFaultEv.estimate as CalibratedFaultEstimate;
      assert.ok((sealedEst.persistentMissed?.length ?? 0) > 0, "seal() must reconcile persistentMissed inside revealMutants()");
      assert.ok((sealedEst.reach?.reachedFiles.length ?? 0) > 0, "seal() must restore full reach.reachedFiles");
      assert.ok((sealed1.report.components.included[0].faultReach?.total ?? 0) >= 4);
      assert.match(readFileSync(join(repo1, ".agent-readiness/latest/report.md"), "utf8"), /Fault reach:/);

      // 3. Pinned-seed determinism across an independent copy (repo2).
      assert.equal(readiness(repo2, ["audit", "--tier", "local-exec", ...e2eRuntimeArgs()], env).code, 0);
      const sealed2 = loadLatestSealed(repo2);
      const sealedEst2 = ([...sealed2.audit.evidence].reverse().find((e) => e.condition === "faults")!.estimate as CalibratedFaultEstimate);
      assert.equal(sealedEst2.freshSalt?.salt, sealedEst.freshSalt?.salt);
      const sig = (a: Audit) => a.mutants.map((m) => `${m.file}:${m.line}:${m.operator}:${m.slice}:${m.result}`);
      assert.deepEqual(sig(sealed2.audit), sig(sealed1.audit), "pinned-seed fresh-salt runs must be 100% deterministic");

      // 4. Audit 2 on repo1: fix the first missed site's branch while leaving at least one other missed site untouched.
      const prevMissed = sealedEst.persistentMissed!;
      assert.ok(prevMissed.length >= 2, `expected >= 2 surviving faults in Audit 1, got ${JSON.stringify(prevMissed)}`);
      const targetMiss = prevMissed[0];
      const testPath = join(repo1, "test/all.test.js");
      let updatedTest = readFileSync(testPath, "utf8");
      if (targetMiss.file.endsWith("orders.js") && targetMiss.line <= 14) {
        updatedTest = updatedTest.replace(
          "assert.equal(promoDiscount(10), 0);",
          "assert.equal(promoDiscount(10), 0); assert.equal(promoDiscount(51), 25); assert.equal(promoDiscount(50), 0);",
        );
      } else if (targetMiss.file.endsWith("orders.js")) {
        updatedTest = updatedTest.replace(
          "assert.equal(rushFee(10), 0);",
          "assert.equal(rushFee(10), 0); assert.equal(rushFee(-1), -1); assert.equal(rushFee(0), 0);",
        );
      } else {
        updatedTest = updatedTest.replace(
          "assert.equal(rareBonus(10), 10);",
          "assert.equal(rareBonus(10), 10); assert.equal(rareBonus(51), 150); assert.equal(rareBonus(50), 50); assert.equal(rareBonus(-1), -1); assert.equal(rareBonus(0), 0);",
        );
      }
      writeFileSync(testPath, updatedTest);
      gitCommitAt(repo1, "cover first missed branch", "2026-11-25T12:00:00Z");
      const audit2 = readiness(repo1, ["audit", "--tier", "local-exec", ...e2eRuntimeArgs()], env);
      assert.equal(audit2.code, 0, audit2.out);
      const sealedAfterFix = loadLatestSealed(repo1);
      const estAfterFix = [...sealedAfterFix.audit.evidence].reverse().find((e) => e.condition === "faults")!.estimate as CalibratedFaultEstimate;
      assert.ok(
        (estAfterFix.persistentMissed ?? []).some((m) => m.status === "persisted"),
        `expected untouched missed site to remain with status "persisted": ${JSON.stringify(estAfterFix.persistentMissed)}`,
      );
      assert.ok(
        !(estAfterFix.persistentMissed ?? []).some((cur) => cur.faultId === targetMiss.faultId),
        `expected fixed site ${targetMiss.faultId} (${targetMiss.file}:${targetMiss.line}) to be resolved from persistentMissed`,
      );
    } finally {
      removeTree(repo1);
      removeTree(repo2);
    }
  });

  test("Seams B, D, E, J: OIDC seal.method schema compliance, diff policy sandboxSkipTags allowlist, validate --kind policy, and scoreDriveApp library exemption", () => {
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({
        iss: "https://token.actions.githubusercontent.com",
        sub: "repo:acme/seam-lib:ref:refs/heads/main",
        exp: Math.floor(Date.now() / 1000) + 3600,
      }),
    ).toString("base64url");
    const sig = cryptoSign("sha256", Buffer.from(`${header}.${payload}`, "ascii"), privateKey).toString("base64url");
    const signedOidcJwt = `${header}.${payload}.${sig}`;

    const repo = makeGitRepo("seams-bdej", {
      ".nvmrc": "22\n",
      "package.json": JSON.stringify(
        {
          name: "seam-lib",
          version: "1.0.0",
          type: "module",
          exports: "./src/index.js",
          types: "./src/index.d.ts",
          devDependencies: { vite: "5.0.0" },
          scripts: { dev: "vite", test: "node --test" },
        },
        null,
        2,
      ),
      "package-lock.json": JSON.stringify(
        { name: "seam-lib", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "seam-lib", version: "1.0.0" } } },
        null,
        2,
      ),
      ".agent-readiness/policy.json": JSON.stringify(
        {
          schema: "agent-readiness/policy@1",
          owner: "DX team",
          sandboxSkipTags: ["offline-sandbox"],
        },
        null,
        2,
      ),
      "src/index.js": "export function double(n) { return n * 2; }\n",
      "src/index.d.ts": "export declare function double(n: number): number;\n",
      "test/index.test.js": "import assert from 'node:assert/strict'; import { test } from 'node:test'; import { double } from '../src/index.js'; test('double', () => assert.equal(double(3), 6));\n",
    });
    const invalidPolicy = join(tmpdir(), `readiness-bad-policy-${Date.now()}.json`);
    try {
      // Seam E: readiness validate --kind policy (explicit and auto-inferred)
      const valExplicit = readiness(repo, ["validate", ".agent-readiness/policy.json", "--kind", "policy"]);
      assert.equal(valExplicit.code, 0, valExplicit.out);
      assert.match(valExplicit.out, /is a valid policy/);
      const valInferred = readiness(repo, ["validate", ".agent-readiness/policy.json"]);
      assert.equal(valInferred.code, 0, valInferred.out);
      assert.match(valInferred.out, /is a valid policy/);

      writeFileSync(invalidPolicy, JSON.stringify({ schema: "agent-readiness/policy@1", unknownField: 123 }));
      const valBad = readiness(repo, ["validate", invalidPolicy, "--kind", "policy"]);
      assert.notEqual(valBad.code, 0, "invalid policy must fail readiness validate --kind policy");

      // Seam B & J: OIDC seal writes canonical `method: "oidc"` + OIDC fields after cryptographic JWS verification, validates against schema, and scoreDriveApp exempts pure library with dev script.
      const oidcEnv = e2eRuntimeEnv({ SA_READINESS_OIDC_TOKEN: signedOidcJwt, SA_READINESS_OIDC_PUBLIC_KEY: publicKeyPem });
      const a1 = readiness(repo, ["audit", "--tier", "local-exec", ...e2eRuntimeArgs(), "--no-mutants"], oidcEnv);
      assert.equal(a1.code, 0, a1.out);
      const sealed1 = loadLatestSealed(repo);
      assert.equal(sealed1.audit.sealed?.attestation, "ci-attested");
      assert.equal(sealed1.audit.sealed?.method, "oidc");
      assert.equal(sealed1.audit.sealed?.oidcIssuer, "https://token.actions.githubusercontent.com");
      assert.equal(sealed1.audit.sealed?.oidcSubject, "repo:acme/seam-lib:ref:refs/heads/main");
      assert.equal(sealed1.audit.sealed?.oidcTokenDigest, sha256(signedOidcJwt));
      assert.deepEqual(validateAgainst("audit", sealed1.audit), []);
      const v1 = readiness(repo, ["verify-seal", "--allow-eval"], oidcEnv);
      assert.equal(v1.code, 0, v1.out);
      assert.match(v1.out, /ci-attested OIDC seal matches/);

      const driveSig = sealed1.audit.signals?.find((s) => s.id === "drive_app");
      assert.equal(driveSig?.found, null, `pure library with exports/types must be exempt from drive_app: ${JSON.stringify(driveSig)}`);

      // Seam D: readiness diff honors policy.json sandboxSkipTags allowlist via loadPolicyAllowlist: true.
      writeFileSync(
        join(repo, "test/index.test.js"),
        [
          "import assert from 'node:assert/strict';",
          "import { test } from 'node:test';",
          "import { double } from '../src/index.js';",
          "test('double', () => assert.equal(double(3), 6));",
          "test.skip('calls live stripe [offline-sandbox]', () => assert.equal(double(4), 8));",
        ].join("\n") + "\n",
      );
      gitCommitAt(repo, "add allowlisted sandbox skip test", "2026-11-26T12:00:00Z");
      const a2 = readiness(repo, ["audit", "--tier", "local-exec", ...e2eRuntimeArgs(), "--no-mutants"], oidcEnv);
      assert.equal(a2.code, 0, a2.out);

      const diffRes = readiness(repo, ["diff", "previous", "latest", "--json"], oidcEnv);
      assert.equal(diffRes.code, 0, `allowlisted sandboxSkipTags must not fail readiness diff: ${diffRes.out}`);
      const diffJson = JSON.parse(diffRes.out) as {
        weakening: { newSkipMarkers: unknown[]; allowlisted: { skipMarkers: { matchedTag: string }[] } };
      };
      assert.equal(diffJson.weakening.newSkipMarkers.length, 0, JSON.stringify(diffJson.weakening));
      assert.equal(diffJson.weakening.allowlisted.skipMarkers.length, 1);
      assert.equal(diffJson.weakening.allowlisted.skipMarkers[0].matchedTag, "offline-sandbox");
    } finally {
      removeTree(repo);
      removeTree(invalidPolicy);
    }
  });
});
