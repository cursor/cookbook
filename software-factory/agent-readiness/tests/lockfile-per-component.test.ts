import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { ecosystemOf } from "../skill/agent-readiness/scripts/lib/languages/index.ts";
import { activeComponents } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { ALL_COMPONENT_CONDS, ALL_REPO_CONDS, componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { Audit, Result } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const rubric = loadRubric(latestRubricVersion());

// Two components with the standard Level 2 evidence, and a lockfile row of their own for each.
function twoComponents(rows: Record<string, Result>, repoRow?: "pass" | "fail"): Audit {
  const audit = makeAudit({ components: [{ id: "api", share: 0.6, faults: "pass" }, { id: "web", share: 0.4, faults: "pass" }], ...(repoRow ? { lockfile: repoRow } : {}) });
  for (const [component, result] of Object.entries(rows)) {
    audit.evidence.push({ id: `ev-lock-${component}`, at: "2026-10-27T15:00:00.000Z", checkId: "bootstrap.cold_replay", condition: "lockfile", component, strength: "clean_replay", where: "container", result, summary: result === "fail" ? `${component}: no lockfile is committed` : "frozen install reproduced the lockfile" });
  }
  return audit;
}

const roadmapOf = (audit: Audit) => {
  const comps = audit.profile!.components;
  return updateRoadmap(null, { audit, rubric, components: comps, states: new Map(comps.filter((c) => c.assessed).map((c) => [c.id, componentStates(audit, rubric, c.id)])), active: activeComponents(rubric, comps, []), outcomes: audit.outcomes });
};

describe("the lockfile condition, per component", () => {
  test("is a component condition of the latest rubric", () => {
    assert.equal(rubric.conditions.lockfile.scope, "component");
    assert.ok(ALL_COMPONENT_CONDS.includes("lockfile"));
    assert.ok(!ALL_REPO_CONDS.includes("lockfile"));
  });

  test("one unpinned component fails only its own condition", () => {
    const audit = twoComponents({ api: "pass", web: "fail" });
    assert.equal(componentStates(audit, rubric, "api").lockfile.state, "met");
    assert.equal(componentStates(audit, rubric, "web").lockfile.state, "not_met");
    assert.equal(componentStates(audit, rubric, "web").lockfile.reason, "web: no lockfile is committed");
  });

  test("an audit replayed before the condition was per component reads its one repo row for every component", () => {
    const audit = twoComponents({}, "fail");
    for (const id of ["api", "web"]) assert.equal(componentStates(audit, rubric, id).lockfile.state, "not_met");
    const mixed = twoComponents({ api: "pass" }, "fail");
    assert.equal(componentStates(mixed, rubric, "api").lockfile.state, "met", "a component's own row outranks the repo's");
    assert.equal(componentStates(mixed, rubric, "web").lockfile.state, "not_met");
  });

  test("doesn't gate the standard Level 2", () => {
    const audit = twoComponents({ api: "fail", web: "fail" });
    assert.deepEqual(reportFor(audit).components.included.map((c) => [c.id, c.level]), [["api", 2], ["web", 2]]);
  });

  test("the roadmap keeps one repo item when every component fails alike, and names the component otherwise", () => {
    assert.deepEqual(roadmapOf(twoComponents({}, "fail")).roadmap.items.filter((i) => i.template === "lockfile").map((i) => i.id), ["lockfile:repo"]);
    const one = roadmapOf(twoComponents({ api: "pass", web: "fail" })).roadmap.items.filter((i) => i.template === "lockfile");
    assert.deepEqual(one.map((i) => [i.id, i.title]), [["lockfile:web", "Make web's install reproducible from a lockfile"]]);
  });

  test("the cold replay check names the components whose lockfile fails", () => {
    const row = (audit: Audit) => reportFor(audit).details.checks.find((c) => c.id === "bootstrap.cold_replay")!.result;
    assert.match(row(twoComponents({ api: "pass", web: "fail" })), /lockfile: web: web: no lockfile is committed/);
    assert.match(row(twoComponents({}, "fail")), /lockfile: lockfile fail/);
  });
});

describe("pip pins only with requirements.txt", () => {
  const unpinned = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "ar-pip-"));
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    return ecosystemOf("pip")!.unpinned(dir, ".");
  };
  const pyproject = "[project]\nname = 'calc'\ndependencies = ['requests>=2']\n";

  test("a pyproject.toml alone no longer counts as pinned", () => {
    assert.equal(unpinned({ "pyproject.toml": pyproject }), "pyproject.toml doesn't pin exact versions, and no pinned requirements.txt or lockfile is committed");
    assert.equal(unpinned({ "pyproject.toml": pyproject, "requirements.txt": "# none\n" }), "pyproject.toml doesn't pin exact versions, and no pinned requirements.txt or lockfile is committed");
  });

  test("a requirements.txt that pins every package with == still counts, beside a pyproject.toml or alone", () => {
    assert.equal(unpinned({ "pyproject.toml": pyproject, "requirements.txt": "requests==2.32.3\n" }), null);
    assert.equal(unpinned({ "requirements.txt": "requests==2.32.3\n-e .\n" }), null);
    assert.match(unpinned({ "requirements.txt": "requests>=2\n" }) ?? "", /doesn't pin exact versions for 1 of 1 packages/);
    assert.equal(unpinned({}), "no requirements file or lockfile");
  });
});
