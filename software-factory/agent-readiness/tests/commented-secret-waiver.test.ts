import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { repoStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { secretValueDigest } from "../skill/agent-readiness/scripts/lib/secrets.ts";
import { safetyScan } from "../skill/agent-readiness/scripts/lib/static.ts";
import { MAX_WAIVERS, applyWaivers, loadWaivers } from "../skill/agent-readiness/scripts/lib/waivers.ts";
import { commitAll, readiness } from "../support/tools/fixture.ts";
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

  test("B8: readiness scan --strict accepts a valid salted valueDigest blocking secret waiver", () => {
    const dir = mkdtempSync(join(tmpdir(), "readiness-b8-scan-strict-"));
    try {
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
      const fakeGhToken = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
      const salt = "strict-scan-salt-99";
      const digest = secretValueDigest(fakeGhToken, salt);
      const waivers = {
        schema: "agent-readiness/waivers@1",
        waivers: [
          {
            id: "w1",
            check: "safety.execution_boundary",
            match: "index.js:1",
            valueDigest: digest,
            salt,
            expires: "2027-04-01",
            reason: "synthetic token fixture in test file, verified non-live",
            by: "Contributor A",
          },
        ],
      };
      mkdirSync(join(dir, ".agent-readiness"), { recursive: true });
      writeFileSync(join(dir, ".nvmrc"), "22\n");
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "b8-app", scripts: { test: "node -e 'process.exit(0)'" } }, null, 2));
      writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ name: "b8-app", lockfileVersion: 3, packages: {} }, null, 2));
      writeFileSync(join(dir, "index.js"), `export const tok = "${fakeGhToken}";\n`);
      writeFileSync(join(dir, ".agent-readiness/waivers.json"), JSON.stringify(waivers, null, 2) + "\n");
      commitAll(dir, "initial commit with salted valueDigest waiver");

      const env = { SA_READINESS_NOW: "2026-12-06T00:00:00Z" };
      const initRes = readiness(dir, ["init", "--tier", "read-only"], env);
      assert.equal(initRes.code, 0, initRes.out);
      const scanRes = readiness(dir, ["scan", "--strict"], env);
      assert.equal(scanRes.code, 0, `scan --strict must accept valid salted valueDigest waiver: ${scanRes.out}`);
      assert.doesNotMatch(scanRes.out, /Waiver w1 refused/);
      assert.match(scanRes.out, /Safety: 0 blocking/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("B8: audit.schema.json accepts 51..200 waiver entries (matching MAX_WAIVERS = 200) and rejects 201", () => {
    const makeEntries = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `w-${i + 1}`,
        check: "context.instructions_verified",
        match: `README.md:${i + 1}`,
        reason: "reviewed example command that targets a CI-only script",
        by: "Contributor A",
      }));

    const audit51 = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit51.waivers = { file: ".agent-readiness/waivers.json", digest: "a".repeat(64), entries: makeEntries(51), rejected: [], ignored: null };
    assert.deepEqual(validateAgainst("audit", audit51), [], "51 waivers must pass audit schema validation");

    const audit200 = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit200.waivers = { file: ".agent-readiness/waivers.json", digest: "a".repeat(64), entries: makeEntries(MAX_WAIVERS), rejected: [], ignored: null };
    assert.deepEqual(validateAgainst("audit", audit200), [], "200 waivers (MAX_WAIVERS) must pass audit schema validation");

    const audit201 = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit201.waivers = { file: ".agent-readiness/waivers.json", digest: "a".repeat(64), entries: makeEntries(MAX_WAIVERS + 1), rejected: [], ignored: null };
    assert.ok(validateAgainst("audit", audit201).some((e) => /more than 200 items/.test(e)), "201 waivers must fail audit schema validation");
  });
});
