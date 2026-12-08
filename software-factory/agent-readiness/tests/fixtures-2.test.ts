import assert from "node:assert/strict";
import { createServer } from "node:net";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { evaluateBlastRadius } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { createInternalNetworkArgs, isMetadataAddress, metadataBlockArgs, sidecarStartArgs } from "../skill/agent-readiness/scripts/lib/container.ts";
import { discoverEmulationPlan, parseComposeTestFile } from "../skill/agent-readiness/scripts/lib/emulation.ts";
import { componentLevel, partialCoverage, rubricL4Thresholds, statesOf } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { buildReport } from "../skill/agent-readiness/scripts/lib/model.ts";
import { evaluateLevel4Outcomes, verifySealedTeamTargets } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import type { ExtendedPrRecord, SealedTeamTargets } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import { componentPolicy, loadPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { buildProfile, classifyProfileArchetypes } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { metadataBlockScript, stripMetadataFromNoProxy } from "../skill/agent-readiness/scripts/lib/proofenv.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import { updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { disposeHome, runCommand, scrubbedEnv, strippedInheritedEnv } from "../skill/agent-readiness/scripts/lib/run.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { auditDigest, compute } from "../skill/agent-readiness/scripts/lib/seal.ts";
import type { AttestedHistoryLine } from "../skill/agent-readiness/scripts/lib/seal.ts";
import {
  checkApiBreakingDiff,
  checkBootSmoke,
  checkEmulatedDeps,
  checkExternalApiFidelity,
  checkMigrationsAndContracts,
  checkOfflineStubs,
} from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { evaluateLevel4Ledger, weeklyRecheckStatus } from "../skill/agent-readiness/scripts/lib/session.ts";
import type { LedgerEntry } from "../skill/agent-readiness/scripts/lib/session.ts";
import type { Audit, AuditServiceCheckRecord, HistoryLine, Targets } from "../skill/agent-readiness/scripts/lib/types.ts";
import { listFiles } from "../skill/agent-readiness/scripts/lib/util.ts";
import { FIXTURES, materialize } from "../support/tools/fixture.ts";
import { runFixturePart } from "./fixtures-helpers.ts";
import { makeAudit } from "./helpers.ts";

runFixturePart(1);

const r2027 = loadRubric("2027-01");

function cleanupRepo(repo: string): void {
  rmSync(dirname(repo), { recursive: true, force: true });
}

function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

describe("Wave 4B archetype, service L2/L3, security, and passing L3/L4 fixtures", () => {
  test("library-component-exempt gets exempt: library_component and passes Level 2 without service gates", () => {
    const repo = materialize("library-component-exempt");
    try {
      const files = listFiles(repo);
      const profile = buildProfile(repo, repo, r2027, "abc1234");
      const policy = loadPolicy(repo);
      const archetypes = classifyProfileArchetypes(repo, profile, files, [], policy);
      const cls = archetypes["library-component-exempt"];
      assert.equal(cls.archetype, "library");
      assert.equal(cls.exempt, "library_component");
      assert.equal(cls.requiresServiceGates, false);

      const audit = makeAudit({
        rubric: "2027-01",
        components: [{ id: "library-component-exempt", share: 1, lint: "pass", faults: "pass", archetype: "library" }],
      });
      const states = componentStates(audit, r2027, "library-component-exempt");
      for (const cond of ["service.emulated_deps", "service.offline_stubs", "service.boot_smoke", "service.migrations_and_contracts"] as const) {
        assert.equal(states[cond].state, "met", `${cond} should be met via library exemption`);
        assert.match(states[cond].reason, /exempt: library_component/);
      }
      const lv = componentLevel(r2027, statesOf(states), undefined, { archetype: "library", exempt: "library_component" });
      assert.equal(lv.level, 2);
    } finally {
      cleanupRepo(repo);
    }
  });

  test("service-mocked-only fails service.emulated_deps and service.boot_smoke under 2027-01 D3=A", async () => {
    const repo = materialize("service-mocked-only");
    try {
      const files = listFiles(repo);
      const profile = buildProfile(repo, repo, r2027, "abc1234");
      const policy = loadPolicy(repo);
      const archetypes = classifyProfileArchetypes(repo, profile, files, [], policy);
      const cls = archetypes["service-mocked-only"];
      const compPol = componentPolicy(policy, "service-mocked-only");
      assert.equal(cls.archetype, "service");
      assert.equal(cls.requiresServiceGates, true);
      assert.deepEqual(cls.backingStores, ["postgres"]);

      const emu = await checkEmulatedDeps({
        classification: cls,
        policy: compPol,
        tree: repo,
        testFiles: ["test/server.test.js"],
        networkOff: true,
        hasEmulatedDeps: false,
        runOnce: async () => ({ exitCode: 0, timedOut: false, durationMs: 10, output: "ok" }),
        resetDeps: () => ({ ok: true }),
      });
      assert.equal(emu.outcome, "not_met");
      assert.match(emu.summary, /no local emulation config/i);

      const boot = await checkBootSmoke({
        classification: cls,
        policy: compPol,
        cwd: repo,
        startCommand: "node src/server.js",
        probe: null,
        smoke: null,
        networkOff: true,
      });
      assert.equal(boot.outcome, "not_met");
      assert.match(boot.summary, /no readiness probe/i);

      const audit = makeAudit({
        rubric: "2027-01",
        components: [{ id: "service-mocked-only", share: 1, lint: "pass", faults: "pass", archetype: "service" }],
      });
      const records: AuditServiceCheckRecord[] = [
        { checkId: "service.emulated_deps", component: "service-mocked-only", outcome: emu.outcome, summary: emu.summary },
        { checkId: "service.offline_stubs", component: "service-mocked-only", outcome: "pass", summary: "zero external API dependencies" },
        { checkId: "service.boot_smoke", component: "service-mocked-only", outcome: boot.outcome, summary: boot.summary },
        { checkId: "service.migrations_and_contracts", component: "service-mocked-only", outcome: "pass", summary: "no migrations or specs" },
      ];
      audit.serviceChecks = { "service-mocked-only": records };
      const lv = componentLevel(r2027, statesOf(componentStates(audit, r2027, "service-mocked-only")), undefined, { archetype: "service" });
      assert.deepEqual([lv.level, lv.couldBe], [1, null]);
      assert.deepEqual(lv.missing, ["service.emulated_deps", "service.boot_smoke"]);
    } finally {
      cleanupRepo(repo);
    }
  });

  test("service-compose-contracts verifies --internal compose sidecar, live boot smoke, migrations/contracts, Path A spec drift, breaking diff, and blast radius", async () => {
    const repo = materialize("service-compose-contracts");
    try {
      const files = listFiles(repo);
      const profile = buildProfile(repo, repo, r2027, "abc1234");
      const policy = loadPolicy(repo);
      const archetypes = classifyProfileArchetypes(repo, profile, files, [], policy);
      const cls = archetypes["service-compose-contracts"];
      const compPol = componentPolicy(policy, "service-compose-contracts");
      assert.equal(cls.archetype, "service");

      // 1. Declarative --internal compose sidecar parsing & Docker args (keyless!)
      const parsed = parseComposeTestFile(repo);
      assert.deepEqual(parsed.errors, []);
      assert.equal(parsed.services.length, 1);
      assert.equal(parsed.services[0].name, "postgres");
      assert.ok(parsed.services[0].tmpfs.includes("/var/lib/postgresql/data"));
      const plan = discoverEmulationPlan(repo, compPol);
      assert.equal(plan.source, "compose_test_file");
      const netArgs = createInternalNetworkArgs("readiness-net-test", "aud-test");
      assert.ok(netArgs.includes("--internal"), "sidecar network must be --internal");
      const startArgs = sidecarStartArgs({
        name: "readiness-pg",
        alias: "postgres",
        image: parsed.services[0].image,
        network: "readiness-net-test",
        auditId: "aud-test",
        tmpfs: parsed.services[0].tmpfs,
        memoryMb: parsed.services[0].memoryMb,
        cpus: parsed.services[0].cpus,
        env: parsed.services[0].env,
      });
      assert.ok(startArgs.includes("--tmpfs"));
      assert.ok(startArgs.includes("--memory"));
      assert.ok(startArgs.includes("no-new-privileges"));
      assert.ok(!startArgs.some((a) => a.includes("docker.sock")), "sidecar never mounts docker.sock");

      // 2. service.emulated_deps (2x resettable offline runs)
      let resetCalls = 0;
      const emuPass = await checkEmulatedDeps({
        classification: cls,
        policy: compPol,
        tree: repo,
        testFiles: ["test/server.test.js"],
        networkOff: true,
        hasEmulatedDeps: true,
        runOnce: async () => runCommand("node --test", repo, process.env as Record<string, string>, 30),
        resetDeps: () => {
          resetCalls++;
          return { ok: true };
        },
      });
      assert.equal(emuPass.outcome, "pass", emuPass.summary);
      assert.equal(resetCalls, 1, "state reset ran between run 1 and run 2");

      // 3. service.offline_stubs (WireMock stub verified offline)
      const stubsPass = checkOfflineStubs({
        classification: cls,
        policy: compPol,
        tree: repo,
        files,
        networkOff: true,
        offlineTestOutput: "ok",
        offlineTestPassed: true,
      });
      assert.equal(stubsPass.outcome, "pass", stubsPass.summary);

      // 4. service.boot_smoke (real loopback boot, readiness probe, E2E smoke path, zero orphans)
      const port = await getFreePort();
      const bootPass = await checkBootSmoke({
        classification: cls,
        policy: compPol,
        cwd: repo,
        startCommand: "node src/server.js",
        probe: { url: `http://127.0.0.1:${port}/health`, expectedStatus: 200, timeoutSec: 10, intervalMs: 50 },
        smoke: { kind: "http", url: `http://127.0.0.1:${port}/items`, expectedStatus: 200, bodyContains: "inv-1" },
        networkOff: true,
        env: { PORT: String(port) },
      });
      assert.equal(bootPass.outcome, "pass", bootPass.summary);
      assert.equal(bootPass.details.zeroOrphans, true);

      // 5. service.migrations_and_contracts
      const migPass = await checkMigrationsAndContracts({
        classification: cls,
        tree: repo,
        files,
        migrationCommand: "npm run db:migrate",
        resetEmptyDb: () => ({ ok: true }),
        runMigration: (cmd) => runCommand(cmd, repo, process.env as Record<string, string>, 30),
        checkDrift: () => ({ clean: true, changedFiles: [] }),
      });
      assert.equal(migPass.outcome, "pass", migPass.summary);

      // 6. Path A External-API Fidelity (clean + spec drift detection)
      const extPass = checkExternalApiFidelity({ classification: cls, policy: compPol, tree: repo, files });
      assert.equal(extPass.outcome, "pass", extPass.summary);
      writeFileSync(
        join(repo, "wiremock/drifted.json"),
        JSON.stringify({ request: { method: "DELETE", urlPath: "/v1/legacy-removed" }, response: { status: 200 } }),
      );
      const extDrift = checkExternalApiFidelity({
        classification: cls,
        policy: compPol,
        tree: repo,
        files: [...files, "wiremock/drifted.json"],
      });
      assert.equal(extDrift.outcome, "not_met");
      assert.match(extDrift.summary, /local stub drift/i);

      // 7. API breaking-change diff (clean vs removed endpoint)
      const origSpec = readFileSync(join(repo, "openapi.yaml"), "utf8");
      const diffClean = checkApiBreakingDiff({
        classification: cls,
        repo,
        tree: repo,
        files,
        baseTexts: { "openapi.yaml": origSpec },
      });
      assert.equal(diffClean.outcome, "pass", diffClean.summary);
      const brokenSpec = origSpec.replace(/  \/items:[\s\S]*$/, "");
      writeFileSync(join(repo, "openapi.yaml"), brokenSpec);
      const diffFail = checkApiBreakingDiff({
        classification: cls,
        repo,
        tree: repo,
        files,
        baseTexts: { "openapi.yaml": origSpec },
      });
      assert.equal(diffFail.outcome, "not_met");
      assert.match(diffFail.summary, /removed API path \/items/);

      // 8. safety.blast_radius (CODEOWNERS, branch protection, minimal CI permissions + OIDC)
      const brPass = evaluateBlastRadius(repo, profile, { files });
      assert.equal(brPass.outcome, "pass", brPass.summary);
      writeFileSync(join(repo, ".github/workflows/ci.yml"), "name: CI\non: [push]\npermissions: write-all\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n");
      const brFail = evaluateBlastRadius(repo, profile, { files });
      assert.equal(brFail.outcome, "not_met");
    } finally {
      cleanupRepo(repo);
    }
  });

  test("metadata-egress-and-env-strip verifies cloud metadata IP blocking and --inherit-env secret stripping", async () => {
    const expected = JSON.parse(readFileSync(join(FIXTURES, "metadata-egress-and-env-strip", "expected-security.json"), "utf8")) as {
      blockedMetadataIps: string[];
      strippedSecrets: string[];
      preservedVars: string[];
    };

    // Metadata IP egress blocking checks
    for (const ip of expected.blockedMetadataIps) {
      assert.equal(isMetadataAddress(ip), true, `${ip} must be recognized as cloud metadata IP`);
    }
    const blockScript = metadataBlockScript();
    assert.match(blockScript, /169\.254\.169\.254/);
    assert.match(blockScript, /fd00:ec2::254/);
    const blockArgs = metadataBlockArgs();
    assert.ok(blockArgs.some((a) => a.includes("metadata.google.internal:127.0.0.1")));
    assert.equal(stripMetadataFromNoProxy("localhost,169.254.169.254,metadata.google.internal,internal.corp"), "localhost,internal.corp");

    // --inherit-env secret stripping checks (built from expected-security.json fixture data)
    const sampleValues: Record<string, string | undefined> = Object.fromEntries([
      ...expected.preservedVars.map((name) => [name, "preserved-value"]),
      ...expected.strippedSecrets.map((name) => [name, "synthetic-secret-value"]),
    ]);
    const stripped = strippedInheritedEnv(sampleValues, []);
    for (const name of expected.strippedSecrets) {
      assert.ok(stripped.includes(name), `${name} must be stripped under --inherit-env`);
    }
    for (const name of expected.preservedVars) {
      assert.ok(!stripped.includes(name), `${name} must be preserved under --inherit-env`);
    }
    const allowVar = expected.strippedSecrets[expected.strippedSecrets.length - 1];
    assert.ok(!strippedInheritedEnv(sampleValues, [allowVar]).includes(allowVar), "allowlisted --registry-env var is not stripped");

    // End-to-end execution of fixture's test/env.test.js under scrubbedEnv({ inheritEnv: true })
    const repo = materialize("metadata-egress-and-env-strip");
    const saved: Record<string, string | undefined> = {};
    for (const k of Object.keys(sampleValues)) {
      saved[k] = process.env[k];
      process.env[k] = sampleValues[k];
    }
    const env = scrubbedEnv({ inheritEnv: true, registryEnv: [] });
    try {
      const out = await runCommand("node --test", repo, env, 30);
      assert.equal(out.exitCode, 0, out.output);
      for (const name of expected.preservedVars) assert.equal(env[name], "preserved-value");
      for (const name of expected.strippedSecrets) assert.equal(env[name], undefined);
    } finally {
      disposeHome(env);
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      cleanupRepo(repo);
    }
  });

  test("passing-level-3 synthetic dataset validates schema, reaches Level 3 without team targets, and renders L3 headline + explanations", () => {
    const ds = JSON.parse(readFileSync(join(FIXTURES, "passing-level-3", "dataset.json"), "utf8")) as {
      owner: string;
      targets: Targets | null;
      expectedVerdict: { repoLevel: number; componentLevels: Record<string, number> };
      audit: Audit;
      history: HistoryLine[];
    };
    assert.deepEqual(validateAgainst("audit", ds.audit), []);
    assert.equal(ds.targets, null, "Level 3 dataset has no team targets");

    const computed = compute(ds.audit, r2027, ds.history, ds.targets, ds.owner);
    assert.equal(computed.repo.level, ds.expectedVerdict.repoLevel);
    assert.equal(computed.levels.get("orders-api")?.level, ds.expectedVerdict.componentLevels["orders-api"]);

    // Verify ci-attested HMAC digest determinism
    const sealed = JSON.parse(JSON.stringify(ds.audit)) as Audit;
    const d1 = auditDigest(sealed, "test-hmac-key");
    const d2 = auditDigest(sealed, "test-hmac-key");
    assert.equal(d1, d2);
    assert.notEqual(d1, auditDigest(sealed, null));

    const rm = updateRoadmap(
      { schema: "agent-readiness/roadmap@1", owner: ds.owner, targets: ds.targets, items: [], updatedBy: ds.audit.id, updatedAt: ds.audit.createdAt },
      { audit: ds.audit, rubric: r2027, components: ds.audit.profile!.components, states: computed.states, active: computed.active, outcomes: ds.audit.outcomes },
    );
    const line: AttestedHistoryLine = {
      id: ds.audit.id,
      kind: "audit",
      date: "2027-03-01",
      commit: "1111111",
      rubric: "2027-01",
      scriptsDigest: ds.audit.skill.scriptsDigest,
      result: "sealed",
      levels: { "orders-api": 3 },
      repoLevel: 3,
      scenarioLevels: {},
      shares: { "orders-api": 1 },
      active: ["orders-api"],
      seedPinned: false,
      attestation: "ci-attested",
    };
    const report = buildReport({
      audit: ds.audit,
      rubric: r2027,
      components: ds.audit.profile!.components,
      states: computed.states,
      levels: computed.levels,
      scenarioLevels: computed.scenarioLevels,
      rollup: computed.repo,
      active: computed.active,
      roadmap: rm.roadmap,
      top: rm.top,
      startNow: rm.startNow,
      history: ds.history,
      currentLine: line,
      previousOutcomes: null,
      weakening: null,
      sealStatus: "ci-attested HMAC seal verified",
      staleCopy: null,
      storedAt: `.agent-readiness/history/audits/${ds.audit.id}`,
      partial: partialCoverage(r2027, ds.audit.profile!.components),
    });
    const explanations = report.explanations ?? [];
    assert.match(report.executive.headline, /orders-api.*Level 3, delegable.*Recent rechecks passed/);
    assert.ok(explanations.some((e) => /Q6/.test(e.subject) && e.result === "met"));
    assert.ok(explanations.some((e) => /Path A/.test(e.subject) && e.result === "met"));
    assert.ok(renderMarkdown(report, r2027).includes(report.executive.headline));
    assert.ok(renderHtml(report).includes("orders-api"));
  });

  test("passing-level-4 synthetic dataset validates schema, statistical parity, ledger windows, isolation, sealed team targets, and renders L4 headline + explanations", () => {
    const ds = JSON.parse(readFileSync(join(FIXTURES, "passing-level-4", "dataset.json"), "utf8")) as {
      owner: string;
      targets: Targets;
      sealedTeamTargets: SealedTeamTargets;
      expectedVerdict: { repoLevel: number; componentLevels: Record<string, number> };
      ledgerEntries: LedgerEntry[];
      prs: ExtendedPrRecord[];
      audit: Audit;
      history: HistoryLine[];
    };
    assert.deepEqual(validateAgainst("audit", ds.audit), []);
    assert.equal(verifySealedTeamTargets(ds.sealedTeamTargets).valid, true);

    const l4Eval = evaluateLevel4Outcomes({
      prs: ds.prs,
      filter: { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] },
      asOf: ds.audit.createdAt,
      thresholds: rubricL4Thresholds(r2027),
      sealedTeamTargets: ds.sealedTeamTargets,
    });
    assert.equal(l4Eval.verdict, "met", l4Eval.reasons.join("; "));
    const anchor = evaluateLevel4Ledger(ds.ledgerEntries, "payments-api", { requiredWindows: 2, windowDays: 28, maxRecheckIntervalDays: 7 });
    assert.equal(anchor.anchored, true, anchor.reasons.join("; "));
    const weekly = weeklyRecheckStatus(ds.ledgerEntries, { asOf: ds.audit.createdAt, maxIntervalDays: 7 });
    assert.equal(weekly.current, true, weekly.reasons.join("; "));

    const computed = compute(ds.audit, r2027, ds.history, ds.targets, ds.owner);
    assert.equal(computed.repo.level, ds.expectedVerdict.repoLevel);
    assert.equal(computed.levels.get("payments-api")?.level, ds.expectedVerdict.componentLevels["payments-api"]);

    // Also passes Level 4 without optional sealedTeamTargets.
    const withoutTargets = { ...ds.audit, sealedTeamTargets: undefined };
    assert.equal(compute(withoutTargets, r2027, ds.history, null, ds.owner).repo.level, 4);

    const rm = updateRoadmap(
      { schema: "agent-readiness/roadmap@1", owner: ds.owner, targets: ds.targets, items: [], updatedBy: ds.audit.id, updatedAt: ds.audit.createdAt },
      { audit: ds.audit, rubric: r2027, components: ds.audit.profile!.components, states: computed.states, active: computed.active, outcomes: ds.audit.outcomes },
    );
    const line: AttestedHistoryLine = {
      id: ds.audit.id,
      kind: "audit",
      date: "2027-03-01",
      commit: "2222222",
      rubric: "2027-01",
      scriptsDigest: ds.audit.skill.scriptsDigest,
      result: "sealed",
      levels: { "payments-api": 4 },
      repoLevel: 4,
      scenarioLevels: {},
      shares: { "payments-api": 1 },
      active: ["payments-api"],
      seedPinned: false,
      attestation: "ci-attested",
    };
    const report = buildReport({
      audit: ds.audit,
      rubric: r2027,
      components: ds.audit.profile!.components,
      states: computed.states,
      levels: computed.levels,
      scenarioLevels: computed.scenarioLevels,
      rollup: computed.repo,
      active: computed.active,
      roadmap: rm.roadmap,
      top: rm.top,
      startNow: rm.startNow,
      history: ds.history,
      currentLine: line,
      previousOutcomes: ds.history[0]?.outcomes ? { window: ds.history[0].outcomes.window, agent: ds.history[0].outcomes.agent } : null,
      weakening: null,
      sealStatus: "ci-attested HMAC seal verified",
      staleCopy: null,
      storedAt: `.agent-readiness/history/audits/${ds.audit.id}`,
      partial: partialCoverage(r2027, ds.audit.profile!.components),
    });
    const explanations = report.explanations ?? [];
    assert.match(report.executive.headline, /payments-api reaches Level 4, scalable: agent PR volume grew from 30 to 80.*Recent rechecks passed/);
    assert.ok(explanations.some((e) => /agent PR volume grows/i.test(e.subject) && e.result === "met"));
    assert.ok(explanations.some((e) => /worktree and port isolation/i.test(e.subject) && e.result === "met"));
    assert.ok(renderMarkdown(report, r2027).includes(report.executive.headline));
    assert.ok(renderHtml(report).includes("payments-api"));
  });
});
