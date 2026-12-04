import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import type { CheckReport } from "../skill/agent-readiness/scripts/lib/check.ts";
import type { Audit, ReportJson } from "../skill/agent-readiness/scripts/lib/types.ts";
import { materialize, readiness } from "../support/tools/fixture.ts";
import { runDisposableVmFixtures, runFixturePart } from "./fixtures-helpers.ts";

runFixturePart(0);
runDisposableVmFixtures();

const HOST = { SA_READINESS_ALLOW_HOST: "1", SA_READINESS_VM_DETECT: "off" };

function cleanupRepo(repo: string): void {
  rmSync(dirname(repo), { recursive: true, force: true });
}

function loadAuditAndReport(repo: string): { audit: Audit; report: ReportJson } {
  const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8")) as ReportJson;
  const auditsDir = join(repo, ".agent-readiness/history/audits");
  const latestId = readdirSync(auditsDir).sort().pop()!;
  const audit = JSON.parse(readFileSync(join(auditsDir, latestId, "audit.json"), "utf8")) as Audit;
  return { audit, report };
}

describe("Wave 4B field-test regression and fast-mode check parity fixtures", () => {
  test("mutating-cli-help verifies mutating CLI snippets safely via cli-help-verified without executing writes", () => {
    const repo = materialize("mutating-cli-help");
    try {
      const res = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none", "--allow-host", "--no-mutants"], HOST);
      assert.equal(res.code, 0, res.out);
      const { audit } = loadAuditAndReport(repo);
      const createItem = audit.instructions.find((i) => i.text.includes("scripts/admin.mjs create"));
      const listItem = audit.instructions.find((i) => i.text.includes("scripts/admin.mjs list"));
      assert.ok(createItem, "AGENTS.md mutating CLI command was discovered");
      assert.equal(createItem.rule, "cli-help-verified", `expected cli-help-verified, got ${createItem.rule}`);
      assert.equal(createItem.result, "pass", createItem.reason);
      assert.ok(listItem, "AGENTS.md read-only CLI command was discovered");
      assert.equal(listItem.result, "pass", listItem.reason);
      assert.equal(existsSync(join(repo, ".mutated-by-admin")), false, "mutating create subcommand never wrote sentinel file");
    } finally {
      cleanupRepo(repo);
    }
  });

  test("env-gated-db-script classifies DB migration and seed scripts as needs_access without false failure", () => {
    const repo = materialize("env-gated-db-script");
    try {
      const res = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none", "--allow-host", "--no-mutants"], HOST);
      assert.equal(res.code, 0, res.out);
      const { audit } = loadAuditAndReport(repo);
      const migrateItem = audit.instructions.find((i) => i.text === "npm run db:migrate");
      const seedItem = audit.instructions.find((i) => i.text === "npm run db:seed");
      assert.ok(migrateItem && seedItem, "both DB scripts were discovered from AGENTS.md");
      for (const item of [migrateItem, seedItem]) {
        assert.equal(item.rule, "env-gated", `${item.text} rule should be env-gated`);
        assert.equal(item.category, "needs_access", `${item.text} category should be needs_access`);
        assert.notEqual(item.result, "fail", `${item.text} must not produce a false instruction failure`);
      }
      assert.deepEqual(audit.instructions.filter((i) => i.result === "fail"), [], "zero false instruction failures");
    } finally {
      cleanupRepo(repo);
    }
  });

  test("origin-ci-discovery recognizes origin.ci.ts as CI configuration", () => {
    const repo = materialize("origin-ci-discovery");
    try {
      const res = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none", "--allow-host", "--no-mutants"], HOST);
      assert.equal(res.code, 0, res.out);
      const { audit, report } = loadAuditAndReport(repo);
      assert.ok(audit.profile?.ciFiles.includes("origin.ci.ts"), `expected origin.ci.ts in ciFiles: ${JSON.stringify(audit.profile?.ciFiles)}`);
      const ciSignal = report.details.signals.find((s) => s.id === "ci");
      assert.equal(ciSignal?.found, true, "CI signal should be found via origin.ci.ts");
      assert.match(ciSignal?.detail ?? "", /origin\.ci\.ts/);
    } finally {
      cleanupRepo(repo);
    }
  });

  test("fast-check-parity runs Layer 0 + Layer 1 diff-scoped checks and untested spans with zero writes and matches audit findings", () => {
    const repo = materialize("fast-check-parity");
    try {
      const checkRes = readiness(repo, ["check", "--base", "HEAD~1", "--json"], HOST);
      assert.equal(existsSync(join(repo, ".agent-readiness")), false, "readiness check must write ZERO files to .agent-readiness/");
      assert.equal(existsSync(join(repo, ".agent-readiness/roadmap.json")), false, "readiness check must never write roadmap.json");

      const checkReport = JSON.parse(checkRes.out) as CheckReport;
      assert.equal(checkReport.schema, "agent-readiness/check@1");
      assert.equal(checkReport.sealed, false);
      assert.equal(checkReport.level, null);
      assert.equal(checkReport.layer0.ran, true);
      assert.equal(checkReport.layer1.ran, true);
      assert.ok(checkReport.layer0.staleInstructions >= 1, "Layer 0 detects stale instruction");
      assert.ok(checkReport.findings.some((f) => f.layer === "layer0" && f.summary.includes("ghost-check")), "Layer 0 finding names ghost-check");
      const lintCmd = checkReport.layer1.commands.find((c) => c.kind === "lint");
      assert.equal(lintCmd?.status, "fail", "Layer 1 detects lint failure");
      assert.match(lintCmd?.detail ?? "", /remove console\.log/);
      const pricingSpan = checkReport.layer1.untestedSpans.find((u) => u.file === "src/pricing.js");
      assert.ok(pricingSpan && pricingSpan.lines.length > 0, "Layer 1 reports diff-scoped untested-line spans in src/pricing.js");
      assert.ok(pricingSpan.formatted.some((s) => /^src\/pricing\.js:\d+/.test(s)), "untested span uses file:line formatting");

      // Parity: run readiness audit on the exact same defect and confirm both catch the same lint + instruction issues.
      const auditRes = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none", "--allow-host", "--no-mutants"], HOST);
      assert.equal(auditRes.code, 0, auditRes.out);
      const { audit } = loadAuditAndReport(repo);
      assert.ok(audit.instructions.some((i) => i.text === "npm run ghost-check" && i.result === "fail"), "audit catches the same stale instruction");
      assert.ok(audit.evidence.some((e) => e.kind === "lint" && e.result === "fail" && (e.outputTail ?? "").includes("remove console.log")), "audit catches the same lint defect");
    } finally {
      cleanupRepo(repo);
    }
  });
});
