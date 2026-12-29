import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";
import { AR01_CITES, citeOf } from "../skill/agent-readiness/scripts/lib/cite.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { ALL_COMPONENT_CONDS, ALL_REPO_CONDS } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { ReportJson } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const CITE = /^AR-01@\d+(\.\d+)* Q\d+$/;
const examples = join(import.meta.dirname, "..", "examples");

describe("AR-01 citations", () => {
  test("every condition of the latest rubric and every scored condition cites one AR-01 prompt, with no level", () => {
    const rubric = loadRubric(latestRubricVersion());
    for (const c of new Set([...Object.keys(rubric.conditions), ...ALL_COMPONENT_CONDS, ...ALL_REPO_CONDS])) {
      assert.match(citeOf(c) ?? "", CITE, `${c} has no AR-01 citation`);
    }
    for (const cite of Object.values(AR01_CITES)) assert.doesNotMatch(cite, /\/|L\d/);
  });

  test("the offline condition and the held-out check are mapped ahead of their PRs", () => {
    assert.equal(citeOf("offline"), "AR-01@0.5 Q3");
    assert.equal(citeOf("heldOut"), "AR-01@0.5 Q6");
    assert.equal(citeOf("outcomes"), null);
  });

  test("report.json carries a cite on every condition it names, and the rendered report shows none", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1, faults: "fail" }], toolchainPinned: false, lockfile: "fail" });
    const report = reportFor(audit);
    const conds = (report.explanations ?? []).filter((e) => e.kind === "condition");
    assert.ok(conds.length > 0);
    for (const e of conds) assert.match(e.cite ?? "", CITE, e.subject);
    const caps = [...report.maturity.capReasons, ...report.components.included.flatMap((c) => c.capReasons)];
    assert.ok(caps.some((c) => c.condition === "faults"));
    for (const c of caps) assert.equal(c.cite, citeOf(c.condition), `${c.component} ${c.condition}`);
    assert.doesNotMatch(renderMarkdown(report, loadRubric(audit.rubric)), /AR-01/);
    assert.doesNotMatch(renderHtml(report), /AR-01/);
  });

  test("the sample reports cite their conditions in report.json only", () => {
    for (const f of readdirSync(examples).filter((x) => /^sample-report.*\.json$/.test(x))) {
      const r = JSON.parse(readFileSync(join(examples, f), "utf8")) as ReportJson;
      for (const e of (r.explanations ?? []).filter((x) => x.kind === "condition")) assert.match(e.cite ?? "", CITE, `${f}: ${e.subject}`);
      for (const c of [...r.maturity.capReasons, ...r.components.included.flatMap((x) => x.capReasons)]) assert.equal(c.cite, citeOf(c.condition), `${f}: ${c.condition}`);
      for (const ext of [".md", ".html"]) assert.doesNotMatch(readFileSync(join(examples, f.replace(/\.json$/, ext)), "utf8"), /AR-01/, f.replace(/\.json$/, ext));
    }
  });
});
