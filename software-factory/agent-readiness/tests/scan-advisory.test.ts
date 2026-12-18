import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { describe, test } from "node:test";
import { computeScanAdvisory, formatScanAdvisory } from "../skill/agent-readiness/scripts/lib/probe.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { materialize, readiness } from "../support/tools/fixture.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric("2027-01");

describe("post-scan scanAdvisory", () => {
  test("returns null for a small clean single-component audit", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    assert.equal(computeScanAdvisory(audit, rubric), null);
  });

  test("emits reinit_scope on maxAssessed truncation in cmdScan and status --json", () => {
    const repo = materialize("sampled-scope");
    try {
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
      const scan = readiness(repo, ["scan"]);
      assert.equal(scan.code, 0, scan.out);
      assert.match(scan.out, /Advisory: consider re-running `readiness init --force --scope <path>` before `readiness replay`/);
      assert.match(scan.out, /omitted by the 10-component cap/);

      const statusJson = readiness(repo, ["status", "--json"]);
      assert.equal(statusJson.code, 0, statusJson.out);
      const parsed = JSON.parse(statusJson.out);
      assert.ok(parsed.scanAdvisory, "status --json must include scanAdvisory");
      assert.equal(parsed.scanAdvisory.action, "reinit_scope");
      assert.ok(parsed.scanAdvisory.reasons.some((r: string) => /10-component cap/.test(r)));
      assert.ok(parsed.scanAdvisory.suggestedScopes.length > 0);
      assert.ok(parsed.scanAdvisory.suggestedComponents.length > 0);
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });

  test("emits reinit_scope when fileCap stops file listing early", () => {
    const repo = materialize("sampled-scope");
    try {
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
      const scan = readiness(repo, ["scan", "--max-files", "5"]);
      assert.equal(scan.code, 0, scan.out);
      assert.match(scan.out, /Advisory: consider re-running `readiness init --force --scope <path>`/);
      const status = JSON.parse(readiness(repo, ["status", "--json"]).out);
      assert.equal(status.scanAdvisory?.action, "reinit_scope");
      assert.ok(status.scanAdvisory.reasons.some((r: string) => /file scan stopped at/.test(r)));
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });

  test("aligns with probe: returns null on a compact 7-component TS/Python repo under 10k files", () => {
    const audit = makeAudit({
      components: [
        { id: "filesystem", share: 0.25 },
        { id: "everything", share: 0.22 },
        { id: "git", share: 0.21 },
        { id: "fetch", share: 0.13 },
        { id: "memory", share: 0.1 },
        { id: "sequentialthinking", share: 0.05 },
        { id: "time", share: 0.04 },
      ],
    });
    audit.profile!.components[2].language = "py";
    audit.profile!.components[3].language = "py";
    audit.profile!.components[6].language = "py";
    audit.profile!.scope = { boundMinutes: 3, files: 495, fileCap: null, secrets: { scanned: 495, total: 495 }, assetHistory: { read: 1, total: 1 } };
    assert.equal(computeScanAdvisory(audit, rubric), null, "7 compact TS/Py components (35 min est <= 60 min) must not contradict probe full_repo");
  });

  test("emits narrow_component when large-tree components or slow-toolchain floors exceed total replay budget", () => {
    const largeTree = makeAudit({
      components: [
        { id: "svc-a", share: 0.25 },
        { id: "svc-b", share: 0.25 },
        { id: "svc-c", share: 0.2 },
        { id: "svc-d", share: 0.15 },
        { id: "svc-e", share: 0.15 },
      ],
    });
    largeTree.profile!.scope = { boundMinutes: 3, files: 15_000, fileCap: null, secrets: { scanned: 1000, total: 1000 }, assetHistory: { read: 0, total: 0 } };
    const advisory = computeScanAdvisory(largeTree, rubric);
    assert.ok(advisory);
    assert.equal(advisory.action, "narrow_component");
    assert.equal(advisory.budgetMinutes.estimatedTotal, 75);
    assert.equal(advisory.budgetMinutes.totalLimit, 60);
    assert.deepEqual(advisory.suggestedComponents, ["svc-a", "svc-b", "svc-c", "svc-d", "svc-e"]);
    const formatted = formatScanAdvisory(advisory);
    assert.match(formatted, /readiness replay --component <id>/);
    assert.doesNotMatch(formatted, /[—–]|->|→/);

    const slowFloor = makeAudit({
      components: [
        { id: "billing-jvm", share: 0.6 },
        { id: "ledger-jvm", share: 0.4 },
      ],
    });
    slowFloor.profile!.components[0].language = "java";
    slowFloor.profile!.components[1].language = "java";
    slowFloor.profile!.scope = { boundMinutes: 3, files: 300, fileCap: null, secrets: { scanned: 300, total: 300 }, assetHistory: { read: 0, total: 0 } };
    const slowAdvisory = computeScanAdvisory(slowFloor, rubric);
    assert.ok(slowAdvisory);
    assert.equal(slowAdvisory.action, "narrow_component");
    assert.equal(slowAdvisory.budgetMinutes.estimatedTotal, 90);
  });

  test("emits reinit_scope for notSupportedReason siblings, but ignores policy-excluded and toolchain-less components (S6)", () => {
    const supportedOnly = makeAudit({
      components: [
        { id: "web", share: 0.5, assessed: true },
        { id: "legacy", share: 0.3, assessed: false },
        { id: "docs", share: 0.2, assessed: false },
      ],
    });
    supportedOnly.profile!.components[1].notAssessedReason = "excluded by .agent-readiness/policy.json";
    supportedOnly.profile!.components[2].notAssessedReason = "no supported toolchain found";
    assert.equal(computeScanAdvisory(supportedOnly, rubric), null, "policy-excluded and toolchain-less folders must not trigger reinit_scope");

    const mixed = makeAudit({
      components: [
        { id: "web", share: 0.6, assessed: true },
        { id: "ios", share: 0.4, assessed: false },
      ],
    });
    mixed.profile!.components[1].notAssessedReason = "Swift isn't supported yet";
    const advisory = computeScanAdvisory(mixed, rubric);
    assert.ok(advisory);
    assert.equal(advisory.action, "reinit_scope");
    assert.ok(advisory.reasons.some((r) => /unsupported sibling components account for 40%/.test(r)));
  });
});
