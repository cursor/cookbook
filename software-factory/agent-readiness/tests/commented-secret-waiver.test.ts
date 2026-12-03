import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { repoStates } from "../skill/agent-readiness/scripts/lib/score.ts";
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

describe("a commented secret that still blocks can be waived by file and line", () => {
  test("a waiver clears exactly the line it names; the other commented secret still blocks", () => {
    const values = [
      "# extraSecrets:",
      "#   'backup':",
      `#     BACKUP_URL: postgres://backup:${password("T2")}@db.acme-corp.io:5432/app`,
      `#     REPLICA_URL: postgres://replica:${password("R8")}@replica.acme-corp.io:5432/app`,
      "#     PROXY: http://proxy_user:proxy_password@192.168.0.10:2080",
      "extraSecrets: {}",
    ].join("\n");
    const waivers = { schema: "agent-readiness/waivers@1", waivers: [{ id: "w1", check: "safety.execution_boundary", match: "chart/values.yaml:3", reason: "a decommissioned host, kept as a commented example; the password was rotated", by: "Contributor A" }] };
    const dir = tree({ "package.json": "{}", "chart/values.yaml": values, ".agent-readiness/waivers.json": JSON.stringify(waivers) });
    const found = safetyScan(dir, buildProfile(dir, dir, rubric)).filter((f) => f.kind === "secret");
    assert.deepEqual(found.filter((f) => f.blocking).map((f) => f.line), [3, 4], "a random password for a public host blocks, even in a comment");
    assert.ok(!found.some((f) => f.line === 5 && f.blocking), "the self-describing placeholder for a private address doesn't");
    const audit = makeAudit({ components: [{ id: "app", share: 1 }], safety: found });
    audit.waivers = loadWaivers(dir, rubric, "2026-11-27")!;
    assert.deepEqual(audit.waivers.rejected, []);
    applyWaivers(audit);
    assert.deepEqual(audit.safety.filter((f) => f.waived).map((f) => [f.line, f.waived!.waiver]), [[3, "w1"]]);
    assert.deepEqual(audit.safety.filter((f) => f.blocking).map((f) => f.line), [4]);
    const safety = repoStates(audit, rubric).safety;
    assert.equal(safety.state, "not_met");
    assert.deepEqual(safety.grounds?.map((g) => (g.kind === "static_fact" ? g.at : "")), ["chart/values.yaml:4"]);
  });
});
