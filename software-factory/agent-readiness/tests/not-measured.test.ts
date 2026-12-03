import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { stateWord } from "../skill/agent-readiness/scripts/lib/format.ts";
import { componentLevel, outcomeLevel } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { compute } from "../skill/agent-readiness/scripts/lib/seal.ts";
import { makeAudit, outcomes, reportFor, stats } from "./helpers.ts";

// Rubric 2026-12-beta's Nov 28 amendment: a fifth condition state, not_measured, and the Level 3 owner.
const next = loadRubric("2026-12-beta");
const beta = loadRubric("2026-11-beta");
const targets = { mergeRate: 0.7, firstPass: 0.6, maxChangesRequested: 0.3, minAgentPrs: 20 };
const control = stats(40, 35, 30, 5);
const good = { agent: stats(25, 22, 20, 3), control, windowDays: 30 };
const base = { level2: true, targets, outcomes: good, previousAtLevel3: null, level3Run: [], owner: "Platform team" };

describe("not yet measured (rubric 2026-12-beta)", () => {
  test("a Level 3 the audit lacked an input for is not yet measured, never not met", () => {
    const cases = [
      outcomeLevel(next, { ...base, targets: null }),
      outcomeLevel(next, { ...base, outcomes: null }),
      outcomeLevel(next, { ...base, outcomes: { ...good, truncated: true } }),
      outcomeLevel(next, { ...base, outcomes: { ...good, windowDays: 28 } }),
      outcomeLevel(next, { ...base, owner: null }),
    ];
    for (const r of cases) {
      assert.equal(r.level, null);
      assert.deepEqual(r.reasons.map((x) => x.state), ["not_measured"], r.reasons[0]?.text);
    }
  });

  test("measured targets that miss stay not met", () => {
    const r = outcomeLevel(next, { ...base, outcomes: { agent: stats(25, 10, 20, 3), control, windowDays: 30 } });
    assert.equal(r.level, null);
    assert.deepEqual(r.reasons.map((x) => x.state), ["not_met"]);
    assert.match(r.reasons[0].text, /merge rate 40% is below the target 70%/);
  });

  test("Level 4's first window is not yet measured; volume that misses its bar is not met", () => {
    const first = outcomeLevel(next, { ...base, outcomes: { agent: stats(42, 38, 34, 4), control, windowDays: 30 } });
    assert.deepEqual([first.level, first.reasons[0].state], [3, "not_measured"]);
    const flat = outcomeLevel(next, { ...base, outcomes: { agent: stats(25, 22, 20, 3), control, windowDays: 30 }, level3Run: [stats(20, 18, 16, 2)] });
    assert.deepEqual([flat.level, flat.reasons[0].state], [3, "not_met"]);
  });

  test("earlier rubrics read every outcome reason as not met", () => {
    assert.deepEqual(outcomeLevel(beta, { ...base, targets: null }).reasons.map((x) => x.state), ["not_met"]);
    assert.deepEqual(outcomeLevel(beta, { ...base, outcomes: null }).reasons.map((x) => x.state), ["not_met"]);
  });

  test("not yet measured is open but never blocked, so it can't make Level 1 unproven", () => {
    const states = { "clean.install": "met", "clean.build": "blocked", "clean.test": "not_measured" } as const;
    const l = componentLevel(next, states);
    assert.equal(l.level, 0);
    assert.equal(l.unproven, undefined);
    assert.deepEqual(l.missing, []);
    assert.equal(componentLevel(next, { "clean.install": "met", "clean.build": "blocked", "clean.test": "blocked" }).unproven, true);
  });

  test("each state has its own word, and not_measured reads \"not yet measured\"", () => {
    assert.deepEqual((["met", "not_met", "unknown", "blocked", "not_measured"] as const).map(stateWord), ["met", "not met", "not proven", "blocked on this machine", "not yet measured"]);
  });

  test("a Level 2 repo with no targets reports the outcome cap as not yet measured", () => {
    const audit = makeAudit({ rubric: "2026-12-beta", components: [{ id: "app", share: 1, faults: "pass" }] });
    const r = reportFor(audit);
    assert.equal(r.maturity.level, 2);
    assert.deepEqual(r.maturity.capReasons.map((c) => [c.condition, c.state, c.reason]), [["outcomes", "not_measured", "no Level 3 targets are recorded"]]);
    const md = renderMarkdown(r, next);
    assert.match(md, /not yet measured \(no Level 3 targets are recorded\)/);
    assert.doesNotMatch(md, /not met \(no Level 3 targets are recorded\)/);
  });
});

describe("the Level 3 owner (rubric 2026-12-beta)", () => {
  test("Level 3 needs a recorded owner; a blank one doesn't count", () => {
    assert.equal(outcomeLevel(next, base).level, 3);
    for (const owner of [null, undefined, "  "]) {
      const r = outcomeLevel(next, { ...base, owner });
      assert.equal(r.level, null);
      assert.equal(r.reasons[0].text, "no owner is recorded; Level 3 needs one");
    }
  });

  test("without an owner the targets are still measured, so a miss is reported beside it", () => {
    const r = outcomeLevel(next, { ...base, owner: null, outcomes: { agent: stats(25, 10, 20, 3), control, windowDays: 30 } });
    assert.deepEqual(r.reasons.map((x) => x.state), ["not_met", "not_measured"]);
  });

  test("the owner holds Level 4 too, since Level 4 builds on Level 3", () => {
    const run = [stats(20, 18, 16, 2)];
    assert.equal(outcomeLevel(next, { ...base, outcomes: { agent: stats(42, 38, 34, 4), control, windowDays: 30 }, level3Run: run }).level, 4);
    assert.equal(outcomeLevel(next, { ...base, owner: null, outcomes: { agent: stats(42, 38, 34, 4), control, windowDays: 30 }, level3Run: run }).level, null);
  });

  test("compute reads the owner it is given, and earlier rubrics need none", () => {
    const o = outcomes("2026-10-01", "2026-10-30", stats(25, 22, 20, 3), control, { app: stats(25, 22, 20, 3) });
    const at = (rubric: string) => makeAudit({ rubric, components: [{ id: "app", share: 1, faults: "pass" }], outcomes: o });
    assert.equal(compute(at("2026-12-beta"), next, [], targets, "Platform team").levels.get("app")!.level, 3);
    assert.equal(compute(at("2026-12-beta"), next, [], targets).levels.get("app")!.level, 2);
    assert.equal(compute(at("2026-11-beta"), beta, [], targets).levels.get("app")!.level, 3);
  });
});
