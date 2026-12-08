import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { activeComponents, partialCoverage } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { buildReport } from "../skill/agent-readiness/scripts/lib/model.ts";
import { renderRoadmapRisk, riskOf, roadmapRiskReport, updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import type { RoadmapContext } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { compute, danglingEvidence } from "../skill/agent-readiness/scripts/lib/seal.ts";
import type { Audit, HistoryLine, Roadmap } from "../skill/agent-readiness/scripts/lib/types.ts";
import type { AuditSpec } from "./helpers.ts";
import { makeAudit, outcomes, stats } from "./helpers.ts";

const rubric = loadRubric("2026-10-alpha");

function ctxFor(audit: Audit): RoadmapContext {
  const comps = audit.profile!.components;
  return {
    audit,
    rubric,
    components: comps,
    states: new Map(comps.filter((c) => c.assessed).map((c) => [c.id, componentStates(audit, rubric, c.id)])),
    active: activeComponents(rubric, comps, []),
    outcomes: audit.outcomes,
  };
}

const mixed: AuditSpec = {
  components: [
    { id: "api", share: 0.56, test: "fail", diagnosis: { cause: "service", detail: "connection refused on port 5432", service: "Postgres" }, faults: "not_run" },
    { id: "worker", share: 0.27, faults: "fail" },
    { id: "shared", share: 0.15, faults: "pass" },
  ],
};

describe("roadmap", () => {
  test("impact comes from flipping one action's checks alone, and dependencies are declared", () => {
    const r = updateRoadmap(null, ctxFor(makeAudit(mixed)));
    const byId = new Map(r.roadmap.items.map((i) => [i.id, i]));
    assert.equal(byId.get("clean.test:api")!.impact, 0.56);
    assert.equal(byId.get("clean.test:api")!.template, "clean.test:service");
    assert.equal(byId.get("faults:worker")!.impact, 0.27);
    const waiting = byId.get("faults:api")!;
    assert.equal(waiting.impact, 0);
    assert.deepEqual(waiting.dependsOn, ["clean.test:api"]);
    assert.equal(waiting.status, "waiting");
    assert.match(waiting.unlocks, /first needs Set up the service the tests expect on port 5432 for agents in api/);
  });

  test("top items block a component's next standard level, at most three, ordered by impact then effort", () => {
    const r = updateRoadmap(null, ctxFor(makeAudit(mixed)));
    assert.deepEqual(r.top.map((t) => t.id), ["clean.test:api", "faults:worker"]);
    assert.equal(r.startNow?.id, "delegate:shared");
    assert.ok(r.top.length <= 3);
    for (const t of r.top) assert.equal(t.status, "next");
  });

  test("an item the standard level doesn't need is never a top item, even when a scenario would", () => {
    const audit = makeAudit({ scenarios: [{ id: "repo_wide", components: ["*"] }], components: [{ id: "app", share: 1, faults: "pass" }], toolchainPinned: false, lockfile: "fail" });
    const r = updateRoadmap(null, ctxFor(audit));
    assert.deepEqual(r.top.map((t) => t.id), ["targets"]);
    for (const id of ["toolchain:repo", "lockfile:repo"]) {
      const item = r.roadmap.items.find((i) => i.id === id)!;
      assert.equal(item.status, "later");
      assert.equal(item.impact, 0);
    }
  });

  test("co-required items both block and describe what they unlock together", () => {
    const stale = [{ id: "ins-1", source: "AGENTS.md", line: 7, kind: "command" as const, text: "pnpm test", category: "replay" as const, staticResult: "fail" as const, result: "fail" as const, reason: "uses pnpm, but the repo uses npm" }];
    const r = updateRoadmap(null, ctxFor(makeAudit({ components: [{ id: "app", share: 1, faults: "fail" }], instructions: stale })));
    assert.deepEqual(r.top.map((t) => t.id).sort(), ["faults:app", "instructions:repo"]);
    const ins = r.roadmap.items.find((i) => i.id === "instructions:repo")!;
    assert.deepEqual(ins.dependsOn, []);
    assert.match(ins.unlocks, /^app to Level 2 together with Make app's tests catch wrong behavior/);
  });

  test("the roadmap opens with naming an owner until one is recorded", () => {
    const r = updateRoadmap(null, ctxFor(makeAudit(mixed)));
    assert.equal(r.roadmap.items[0].id, "owner");
    const blocked = updateRoadmap(null, { ...ctxFor(makeAudit(mixed)), decisionsOnly: true });
    assert.deepEqual([blocked.roadmap.items.map((i) => i.id), blocked.top, blocked.startNow], [["owner", "targets"], [], null], "with no real results only the decisions stay, so the ask to name an owner matches a roadmap step");
    const owned: Roadmap = { ...r.roadmap, owner: "Platform team" };
    const again = updateRoadmap(owned, ctxFor(makeAudit({ ...mixed, id: "aud-2026-11-01-abc1234-0002" })));
    assert.equal(again.roadmap.items.find((i) => i.id === "owner")!.status, "done");
  });

  test("with no blocker, targets are next and the ready component can start now", () => {
    const r = updateRoadmap(null, ctxFor(makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] })));
    assert.deepEqual(r.top.map((t) => t.id), ["targets"]);
    assert.equal(r.startNow?.id, "delegate:app");
  });

  test("IDs are stable across audits, and the audit that closes an item records it", () => {
    const first = updateRoadmap(null, ctxFor(makeAudit(mixed)));
    const fixed = makeAudit({ ...mixed, id: "aud-2026-11-26-def5678-0002", createdAt: "2026-11-26T15:00:00.000Z", components: [{ id: "api", share: 0.56, faults: "pass" }, mixed.components[1], mixed.components[2]] });
    const second = updateRoadmap(first.roadmap, ctxFor(fixed));
    const item = second.roadmap.items.find((i) => i.id === "clean.test:api")!;
    assert.equal(item.status, "done");
    assert.equal(item.closedBy, "aud-2026-11-26-def5678-0002");
    assert.equal(item.createdBy, "aud-2026-10-27-abc1234-0001");
    assert.equal(item.order, first.roadmap.items.find((i) => i.id === "clean.test:api")!.order);
    assert.equal(second.roadmap.items.find((i) => i.id === "faults:api")!.status, "done");
    assert.deepEqual(second.top.map((t) => t.id), ["faults:worker"]);
  });

  test("a fixed safety item closes while another safety finding keeps the safety condition unmet", () => {
    const hook = { id: "saf-001", kind: "network_piped" as const, file: "package.json", detail: "postinstall pipes curl into sh", blocking: true };
    const secret = { id: "saf-002", kind: "secret" as const, file: "config/prod.env", line: 2, detail: "Stripe live key", blocking: true };
    const app = [{ id: "app", share: 1, faults: "pass" as const }];
    const first = updateRoadmap(null, ctxFor(makeAudit({ components: app, safety: [hook, secret] })));
    assert.deepEqual(first.roadmap.items.filter((i) => i.template.startsWith("safety")).map((i) => i.id).sort(), ["safety:hook", "safety:secret"]);
    const second = updateRoadmap(first.roadmap, ctxFor(makeAudit({ id: "aud-2026-10-28-abc1234-0002", components: app, safety: [{ ...secret, id: "saf-001" }] })));
    const byId = new Map(second.roadmap.items.map((i) => [i.id, i]));
    assert.equal(byId.get("safety:hook")!.status, "done");
    assert.equal(byId.get("safety:hook")!.closedBy, "aud-2026-10-28-abc1234-0002");
    assert.notEqual(byId.get("safety:secret")!.status, "done");
    const back = updateRoadmap(second.roadmap, ctxFor(makeAudit({ id: "aud-2026-10-29-abc1234-0003", components: app, safety: [hook, secret] })));
    assert.notEqual(back.roadmap.items.find((i) => i.id === "safety:hook")!.status, "done", "a hook that comes back reopens the item");
  });

  test("a credential finding moved onto a test item doesn't close the safety credential item", () => {
    const cred = { id: "saf-001", kind: "credential_needed" as const, file: "test/payments.test.js", detail: "tests need PAYMENTS_KEY", blocking: true };
    const first = updateRoadmap(null, ctxFor(makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }], safety: [cred] })));
    assert.ok(first.roadmap.items.some((i) => i.id === "safety:credential"));
    const credTest = { id: "app", share: 1, test: "fail" as const, diagnosis: { cause: "credential" as const, detail: "PAYMENTS_KEY is not set" }, faults: "not_run" as const };
    const second = updateRoadmap(first.roadmap, ctxFor(makeAudit({ id: "aud-2026-10-28-abc1234-0002", components: [credTest], safety: [cred] })));
    assert.notEqual(second.roadmap.items.find((i) => i.id === "safety:credential")!.status, "done");
  });

  test("observed outcomes come from the item's own metric after it closed, and shared values say so", () => {
    const base = outcomes("2026-09-27", "2026-10-27", stats(9, 7, 3, 4), stats(41, 35, 29, 7), { api: stats(5, 4, 1, 2), worker: stats(3, 2, 1, 2), shared: stats(2, 2, 2, 0) });
    const first = updateRoadmap(null, ctxFor(makeAudit({ ...mixed, outcomes: base })));
    assert.equal(first.roadmap.items.find((i) => i.id === "clean.test:api")!.expected.watch.baseline, "20% (1 of 5)");
    const fixedSpec = { ...mixed, components: [{ id: "api", share: 0.56, faults: "pass" as const }, mixed.components[1], mixed.components[2]] };
    const closedIn = makeAudit({ ...fixedSpec, id: "aud-2026-10-28-aaa0000-0002", outcomes: base });
    const second = updateRoadmap(first.roadmap, ctxFor(closedIn));
    assert.equal(second.roadmap.items.find((i) => i.id === "clean.test:api")!.observed, null, "no window after the close yet");
    const later = outcomes("2026-10-28", "2026-11-26", stats(17, 13, 11, 5), stats(38, 33, 27, 6), { api: stats(9, 7, 7, 1), worker: stats(6, 4, 2, 3), shared: stats(3, 3, 3, 0) });
    const third = updateRoadmap(second.roadmap, ctxFor(makeAudit({ ...fixedSpec, id: "aud-2026-11-26-bbb0000-0003", outcomes: later })));
    const api = third.roadmap.items.find((i) => i.id === "clean.test:api")!;
    assert.equal(api.observed!.value, "20% (1 of 5) to 78% (7 of 9)");
    assert.deepEqual(api.observed!.sharedWith, ["faults:api"]);
  });

  test("every roadmap item carries a deterministic risk rating and roadmapRiskReport/renderRoadmapRisk format it cleanly", () => {
    const secret = { id: "saf-001", kind: "secret" as const, file: "config/prod.env", line: 2, detail: "Stripe live key", blocking: true };
    const stale = [{ id: "ins-1", source: "AGENTS.md", line: 3, kind: "command" as const, text: "pnpm test", category: "replay" as const, staticResult: "fail" as const, result: "fail" as const, reason: "uses pnpm, but the repo uses npm" }];
    const audit = makeAudit({ ...mixed, safety: [secret], instructions: stale, toolchainPinned: false });
    const r = updateRoadmap(null, ctxFor(audit));
    assert.deepEqual(validateAgainst("roadmap", r.roadmap), []);
    const byId = new Map(r.roadmap.items.map((i) => [i.id, i]));
    assert.equal(byId.get("safety:secret")!.risk?.level, "critical");
    assert.equal(byId.get("clean.test:api")!.risk?.level, "high");
    assert.equal(byId.get("faults:worker")!.risk?.level, "high");
    assert.equal(byId.get("instructions:repo")!.risk?.level, "medium");
    assert.equal(byId.get("toolchain:repo")!.risk?.level, "medium");
    assert.equal(byId.get("owner")!.risk?.level, "low");
    assert.equal(byId.get("targets")!.risk?.level, "low");

    const readyRoadmap = updateRoadmap(null, ctxFor(makeAudit({ components: [{ id: "shared", share: 1, faults: "pass" }] }))).roadmap;
    assert.equal(readyRoadmap.items.find((i) => i.id === "delegate:shared")!.risk?.level, "low");

    const report = roadmapRiskReport(r.roadmap);
    assert.equal(report.schema, "agent-readiness/roadmap-risk@1");
    assert.equal(report.counts.critical, 1);
    assert.ok(report.counts.high >= 2);
    assert.equal(report.items[0].risk, "critical");
    assert.equal(report.items[0].id, "safety:secret");
    // Severity ordering is monotonically non-decreasing.
    const rank = { critical: 0, high: 1, medium: 2, low: 3 };
    for (let i = 1; i < report.items.length; i++) {
      assert.ok(rank[report.items[i - 1].risk] <= rank[report.items[i].risk]);
    }

    const text = renderRoadmapRisk(r.roadmap);
    assert.match(text, /^Roadmap risk: \d+ open items \(1 critical, /);
    assert.match(text, /\[CRITICAL\] Step \d+.*Remove committed secrets/);
    assert.match(text, /Why: Committed secrets expose live credentials/);
    assert.deepEqual(JSON.parse(renderRoadmapRisk(r.roadmap, { json: true })), report);

    // Works on legacy items without stored risk.
    const legacy = { ...r.roadmap, items: r.roadmap.items.map(({ risk: _r, ...rest }) => rest) };
    assert.equal(roadmapRiskReport(legacy).items[0].risk, "critical");
    assert.equal(riskOf(legacy.items.find((i) => i.id === "safety:secret")!).level, "critical");
    assert.equal(renderRoadmapRisk({ ...r.roadmap, items: r.roadmap.items.map((i) => ({ ...i, status: "done" })) }), "Roadmap risk: no open items.");
  });

  test("carried-over open fix items refresh evidence on re-audit so stale ev-NNN ids never fail seal", () => {
    const firstAudit = makeAudit({
      id: "aud-2026-10-27-abc1234-0001",
      components: [{ id: "worker", share: 1, faults: "fail" }],
    });
    const first = updateRoadmap(null, ctxFor(firstAudit));
    const faultsItem = first.roadmap.items.find((i) => i.id === "faults:worker")!;
    // Simulate a prior audit whose faults evidence id (ev-024) no longer exists in audit #2.
    faultsItem.evidence = ["ev-024"];

    const secondAudit = makeAudit({
      id: "aud-2026-10-28-def5678-0002",
      components: [{ id: "worker", share: 1, faults: "not_run" }],
    });
    assert.equal(secondAudit.evidence.some((e) => e.id === "ev-024"), false);
    const second = updateRoadmap(first.roadmap, ctxFor(secondAudit));
    const carried = second.roadmap.items.find((i) => i.id === "faults:worker")!;
    assert.notEqual(carried.status, "done", "unknown faults keeps the carried-over fix open");
    assert.equal(carried.evidence.includes("ev-024"), false, "stale prior-audit evidence id is purged");

    // Defense-in-depth in model.ts: even if an action still holds a stale evidence id, buildReport filters it out.
    const c = compute(secondAudit, rubric, [], null);
    const comps = secondAudit.profile!.components;
    const staleTop = [{ ...carried, evidence: ["ev-024", ...carried.evidence] }];
    const line: HistoryLine = { id: secondAudit.id, kind: "audit", date: "2026-10-28", commit: "def5678", rubric: secondAudit.rubric, scriptsDigest: "x", result: "sealed", levels: Object.fromEntries([...c.levels.entries()].map(([id, l]) => [id, l.level])), repoLevel: c.repo.level, scenarioLevels: {}, shares: {}, active: [...c.active], seedPinned: false };
    const report = buildReport({
      audit: secondAudit,
      rubric,
      components: comps,
      states: c.states,
      levels: c.levels,
      scenarioLevels: c.scenarioLevels,
      rollup: c.repo,
      active: c.active,
      roadmap: second.roadmap,
      top: staleTop,
      startNow: null,
      history: [],
      currentLine: line,
      previousOutcomes: null,
      weakening: null,
      sealStatus: "Seal verified",
      staleCopy: null,
      storedAt: ".agent-readiness/history/audits/x",
      partial: partialCoverage(rubric, comps),
      noResults: null,
      previousReport: null,
    });
    assert.deepEqual(danglingEvidence(report, secondAudit), [], "report cites no dangling evidence ids");
    assert.equal(report.actions.some((a) => a.evidence?.includes("ev-024")), false);
  });

  test("a repo-wide Level 2 item co-required by a Level 1 component does not wait behind an unrelated Level 0 sibling", () => {
    const stale = [{ id: "ins-1", source: "AGENTS.md", line: 7, kind: "command" as const, text: "pnpm test", category: "replay" as const, staticResult: "fail" as const, result: "fail" as const, reason: "uses pnpm, but the repo uses npm" }];
    const audit = makeAudit({
      components: [
        { id: "api", share: 0.56, test: "fail", diagnosis: { cause: "service", detail: "connection refused on port 5432", service: "Postgres" }, faults: "not_run" },
        { id: "worker", share: 0.27, faults: "fail" },
        { id: "shared", share: 0.15, faults: "not_run" },
      ],
      instructions: stale,
    });
    const r = updateRoadmap(null, ctxFor(audit));
    const ins = r.roadmap.items.find((i) => i.id === "instructions:repo")!;
    assert.deepEqual(ins.dependsOn, [], "instructions:repo must not wait on clean.test:api when worker already co-requires it");
    assert.equal(ins.status, "next");
    assert.ok(r.top.some((t) => t.id === "instructions:repo"), `top should include instructions:repo: ${JSON.stringify(r.top.map((t) => t.id))}`);
  });
});
