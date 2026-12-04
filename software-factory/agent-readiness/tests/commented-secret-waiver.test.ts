import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { repoStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { secretValueDigest } from "../skill/agent-readiness/scripts/lib/secrets.ts";
import { safetyScan } from "../skill/agent-readiness/scripts/lib/static.ts";
import { applyWaivers, loadWaivers } from "../skill/agent-readiness/scripts/lib/waivers.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric("2026-12-beta");
// Built at test time, so the repository holds no secret-shaped value.
const password = (seed: string) => ["Qm7v", seed, "xK9pLw"].join("");

function tree(files: Record<string, string>): string {
  const dir = join(mkdtempSync(join(tmpdir(), "commented-secret-")), "repo");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

describe("blocking secret waivers require a salted value digest and 180-day max expiry", () => {
  const values = [
    "# extraSecrets:",
    "#   'backup':",
    `#     BACKUP_URL: postgres://backup:${password("T2")}@db.acme-corp.io:5432/app`,
    `#     REPLICA_URL: postgres://replica:${password("R8")}@replica.acme-corp.io:5432/app`,
    "#     PROXY: http://proxy_user:proxy_password@192.168.0.10:2080",
    "extraSecrets: {}",
  ].join("\n");

  test("bare file and file:line waivers are refused on blocking secret classes", () => {
    const waivers = {
      schema: "agent-readiness/waivers@1",
      waivers: [
        { id: "w-line", check: "safety.execution_boundary", match: "chart/values.yaml:3", reason: "a decommissioned host, kept as a commented example; the password was rotated", by: "Contributor A" },
        { id: "w-file", check: "safety.execution_boundary", match: "chart/values.yaml", reason: "trying to waive the entire file without a value digest", by: "Contributor A" },
      ],
    };
    const dir = tree({ "package.json": "{}", "chart/values.yaml": values, ".agent-readiness/waivers.json": JSON.stringify(waivers) });
    const found = safetyScan(dir, buildProfile(dir, dir, rubric)).filter((f) => f.kind === "secret");
    assert.deepEqual(found.filter((f) => f.blocking).map((f) => f.line), [3, 4]);
    const audit = makeAudit({ components: [{ id: "app", share: 1 }], safety: found });
    audit.waivers = loadWaivers(dir, rubric, "2026-11-27")!;
    applyWaivers(audit, { tree: dir, today: "2026-11-27" });
    assert.deepEqual(audit.safety.filter((f) => f.waived), [], "bare file or file:line waivers never clear blocking secrets");
    assert.deepEqual(audit.safety.filter((f) => f.blocking).map((f) => f.line), [3, 4]);
    assert.ok(audit.waivers.rejected.some((r) => r.id === "w-line" && /salted valueDigest/.test(r.reason)));
    assert.ok(audit.waivers.rejected.some((r) => r.id === "w-file" && /bare file waiver/.test(r.reason)));
  });

  test("a salted value-digest waiver with valid expiry clears only that exact value; changing the value re-blocks", () => {
    const salt = "chart-values-salt-1";
    const digest = secretValueDigest(password("T2"), salt);
    const waivers = {
      schema: "agent-readiness/waivers@1",
      waivers: [
        {
          id: "w1",
          check: "safety.execution_boundary",
          match: "chart/values.yaml:3",
          valueDigest: digest,
          salt,
          expires: "2027-05-01",
          reason: "a decommissioned host, kept as a commented example; the password was rotated",
          by: "Contributor A",
        },
      ],
    };
    const dir = tree({ "package.json": "{}", "chart/values.yaml": values, ".agent-readiness/waivers.json": JSON.stringify(waivers) });
    const found = safetyScan(dir, buildProfile(dir, dir, rubric)).filter((f) => f.kind === "secret");
    assert.deepEqual(found.filter((f) => f.blocking).map((f) => f.line), [3, 4], "a random password for a public host blocks, even in a comment");
    assert.ok(!found.some((f) => f.line === 5 && f.blocking), "the self-describing placeholder for a private address doesn't");
    const audit = makeAudit({ components: [{ id: "app", share: 1 }], safety: found });
    audit.waivers = loadWaivers(dir, rubric, "2026-11-27")!;
    assert.deepEqual(audit.waivers.rejected, []);
    applyWaivers(audit, { tree: dir, today: "2026-11-27" });
    assert.deepEqual(audit.safety.filter((f) => f.waived).map((f) => [f.line, f.waived!.waiver]), [[3, "w1"]]);
    assert.deepEqual(audit.safety.filter((f) => f.blocking).map((f) => f.line), [4]);
    const safety = repoStates(audit, rubric).safety;
    assert.equal(safety.state, "not_met");
    assert.deepEqual(safety.grounds?.map((g) => (g.kind === "static_fact" ? g.at : "")), ["chart/values.yaml:4"]);

    // If the literal secret on line 3 changes, the salted digest no longer matches and line 3 blocks again.
    const rotated = values.replace(password("T2"), password("Z9"));
    const dirChanged = tree({ "package.json": "{}", "chart/values.yaml": rotated, ".agent-readiness/waivers.json": JSON.stringify(waivers) });
    const foundChanged = safetyScan(dirChanged, buildProfile(dirChanged, dirChanged, rubric)).filter((f) => f.kind === "secret");
    const auditChanged = makeAudit({ components: [{ id: "app", share: 1 }], safety: foundChanged });
    auditChanged.waivers = loadWaivers(dirChanged, rubric, "2026-11-27")!;
    applyWaivers(auditChanged, { tree: dirChanged, today: "2026-11-27" });
    assert.deepEqual(auditChanged.safety.filter((f) => f.waived), []);
    assert.deepEqual(auditChanged.safety.filter((f) => f.blocking).map((f) => f.line), [3, 4]);
    assert.ok(auditChanged.waivers.rejected.some((r) => r.id === "w1" && /valueDigest does not match/.test(r.reason)));
  });

  test("waivers exceeding the 180-day maximum expiry or missing salt/expires are rejected", () => {
    const salt = "valid-salt-1234";
    const digest = secretValueDigest(password("T2"), salt);
    const waivers = {
      schema: "agent-readiness/waivers@1",
      waivers: [
        { id: "too-long", check: "safety.execution_boundary", match: "chart/values.yaml:3", valueDigest: digest, salt, expires: "2027-06-01", reason: "expires more than 180 days from 2026-11-27", by: "Contributor A" },
        { id: "no-expiry", check: "safety.execution_boundary", match: "chart/values.yaml:3", valueDigest: digest, salt, reason: "missing required expires on value-bound secret waiver", by: "Contributor A" },
        { id: "short-salt", check: "safety.execution_boundary", match: "chart/values.yaml:3", valueDigest: digest, salt: "tiny", expires: "2027-02-01", reason: "salt is too short for value-bound secret waiver", by: "Contributor A" },
        { id: "ok-180", check: "safety.execution_boundary", match: "chart/values.yaml:3", valueDigest: digest, salt, expires: "2027-05-26", reason: "exactly at the 180-day limit from 2026-11-27", by: "Contributor A" },
      ],
    };
    const dir = tree({ "package.json": "{}", ".agent-readiness/waivers.json": JSON.stringify(waivers) });
    const record = loadWaivers(dir, rubric, "2026-11-27")!;
    assert.deepEqual(record.entries.map((e) => e.id), ["ok-180"]);
    assert.deepEqual(record.rejected.map((r) => r.id), ["too-long", "no-expiry", "short-salt"]);
    assert.match(record.rejected[0].reason, /180-day maximum/);
    assert.match(record.rejected[1].reason, /require "expires" within 180 days/);
    assert.match(record.rejected[2].reason, /"salt" must be at least 8 characters/);
  });
});
