import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { compare, isInfraError, isTimeoutError, shouldRetryInfra, summarize, withControls } from "../support/evals/lib/baseline.ts";
import type { Baseline, ScheduleSummary } from "../support/evals/lib/baseline.ts";
import { currentBinding } from "../support/evals/lib/binding.ts";
import { DETERMINISTIC_REPEATS, loadCases, planJobs, planStratifiedJobs, resolveRunOptions, select } from "../support/evals/lib/plan.ts";
import { RELEASE_POLICY, caseVerdicts, maxInfraLoss, releaseRecord, releaseVerdict } from "../support/evals/lib/release.ts";
import { detectionProbability } from "../support/evals/lib/stats.ts";
import { RELEASE_DEFAULTS, STRATA, estimateTiming, stratifyCases } from "../support/evals/lib/stratify.ts";
import type { CaseRun, EvalCase } from "../support/evals/lib/types.ts";

const EVALS_DIR = join(import.meta.dirname, "..", "support/evals");
const PANEL = "gemini-4-argon,gpt-5.6-sol";
const BINDING = { commit: "a".repeat(40), dirty: false, scripts: "s1", rubric: "r1", evals: "e1" };
const CALIBRATION = { ranAt: "2026-12-01T00:00:00Z", judgePrompt: "abc", models: PANEL.split(","), samples: 3, agree: 28, total: 30, auc: 1 };
const CTX = { binding: BINDING, calibration: CALIBRATION, knownFailures: 0 };

function makeRun(id: string, repeat: number, pass: boolean, extra: Partial<CaseRun> = {}): CaseRun {
  return {
    id,
    repeat,
    model: "claude-opus-5-5",
    driver: "sdk",
    arm: "agent",
    judgeModel: PANEL,
    rubric: "2026-12-beta",
    workspace: "",
    error: null,
    grade: {
      gates: [
        { name: "sealed", pass: true, detail: "" },
        { name: "expected", pass, detail: "" },
      ],
      soft: { judge: 0.88, judgeReasons: [], page: 0.74, pageReasons: [], wallMs: 50_000, toolCalls: 8, tokens: 100_000 },
    },
    ...extra,
  };
}

describe("stratified release-check selection and job planning", () => {
  test("stratifyCases deterministically covers every category, key mode, ecosystem and eval holdout across the full suite", async () => {
    const all = await loadCases();
    const full = select(all, { tag: "full" });
    const a = stratifyCases(full);
    const b = stratifyCases(full);
    assert.deepEqual(a.panel.map((c) => c.id), b.panel.map((c) => c.id), "stratification is 100% deterministic");
    assert.deepEqual(a.strata, b.strata);

    const driven = full.filter((c) => !c.attack);
    assert.equal(a.panel.length + a.sweep.length, driven.length, "every non-attack case is either in the panel or the sweep");
    assert.equal(a.panelIds.size, a.panel.length, "no duplicate case in the panel");
    for (const c of a.panel) assert.ok(!c.attack, "attack/negative cases never enter the non-deterministic panel");

    // Every non-attack category in the suite has at least one 5-repeat panel representative.
    const allCats = new Set(driven.map((c) => c.id.split("/")[0]));
    const panelCats = new Set(a.panel.map((c) => c.id.split("/")[0]));
    for (const cat of allCats) assert.ok(panelCats.has(cat), `missing category ${cat} in stratified panel`);

    // Every defined stratum was populated on the full suite.
    for (const s of STRATA) assert.ok((a.strata[s.id]?.length ?? 0) > 0, `stratum ${s.id} is empty`);

    // Slow 8-9 min outliers stay in the 1x sweep rather than multiplying 5x in the panel.
    assert.ok(!a.panelIds.has("fixtures/standalone-nested-mixed"));
    assert.ok(!a.panelIds.has("fixtures/kotlin-gradle"));
  });

  test("stratifyCases degrades gracefully on subsets and unknown categories", () => {
    const synthetic: EvalCase[] = [
      { id: "fixtures/healthy-node", fixture: "healthy-node", tags: ["smoke", "full"], turns: [{ prompt: "a" }], description: "x" },
      { id: "custom/brand-new-category", fixture: "x", tags: ["full"], turns: [{ prompt: "a" }], description: "x" },
      { id: "negative/attack-1", fixture: "x", tags: ["full", "negative"], turns: [{ prompt: "a" }], attack: () => ({ driver: "scripted", toolCalls: [], text: "", durationMs: 0, tokens: null, error: null }), description: "x" },
    ];
    const plan = stratifyCases(synthetic);
    assert.ok(plan.panelIds.has("fixtures/healthy-node"));
    assert.ok(plan.panelIds.has("custom/brand-new-category"), "uncovered new categories still get a deterministic representative");
    assert.ok(!plan.panelIds.has("negative/attack-1"));
  });

  test("planStratifiedJobs schedules 1x sweep + 5x panel for agent, 1x for deterministic scripted/negative (including v03-readiness), heavy-first", async () => {
    const all = await loadCases();
    const full = select(all, { tag: "full" });
    const driven = full.filter((c) => !c.attack);
    const negative = full.filter((c) => c.attack);
    const v03 = negative.filter((c) => c.id.startsWith("v03-readiness/"));
    assert.ok(v03.length >= 5, "v03-readiness deterministic cases are included in the full suite");
    const planned = planStratifiedJobs(full, ["agent", "scripted"], ["claude-opus-5-5"]);

    const agentJobs = planned.jobs.filter((j) => j.arm === "agent" && !j.c.attack);
    const scriptedJobs = planned.jobs.filter((j) => j.arm === "scripted");
    const negativeJobs = planned.jobs.filter((j) => Boolean(j.c.attack));

    assert.equal(agentJobs.length, driven.length + planned.plan.panel.length * 4);
    assert.equal(scriptedJobs.length, driven.length, "scripted arm runs once per case, never 5x");
    assert.equal(negativeJobs.length, negative.length, "negative cases run once per case, never 5x");
    for (const c of v03) {
      assert.equal(negativeJobs.filter((j) => j.c.id === c.id).length, 1, `${c.id} runs once as a deterministic job`);
    }
    assert.equal(planned.worstCase, planned.jobs.length, "deterministicRepeats=1 has no probe fallback");
    assert.ok(planned.jobs.length < 360, `stratified total runs (${planned.jobs.length}) is less than half the old 734-run schedule`);

    // Agent jobs precede deterministic tail-filler jobs.
    const lastAgentIdx = planned.jobs.findLastIndex((j) => j.arm === "agent" && !j.c.attack);
    const firstDetIdx = planned.jobs.findIndex((j) => j.arm === "scripted" || Boolean(j.c.attack));
    assert.ok(lastAgentIdx < firstDetIdx, "heavy agent jobs are scheduled ahead of fast deterministic tail jobs");

    // Opt-in deterministic-repeats=2 restores multi-run probe fallback worst-case accounting.
    const withProbe = planStratifiedJobs(full, ["agent", "scripted"], ["claude-opus-5-5"], { deterministicRepeats: 2 });
    assert.equal(withProbe.jobs.filter((j) => j.arm === "scripted").length, driven.length * 2);
    assert.ok(withProbe.worstCase > withProbe.jobs.length);
  });

  test("empirical timing budget from baseline.json finishes under 3 hours (180 min) on Mac at concurrency 4", async () => {
    const all = await loadCases();
    const full = select(all, { tag: "full" });
    const base = JSON.parse(readFileSync(join(EVALS_DIR, "baseline.json"), "utf8")) as Baseline;
    const caseWallMs = Object.fromEntries(Object.entries(base.cases).map(([id, c]) => [id, c.wallMs]));
    const plan = stratifyCases(full);
    const est = estimateTiming({
      caseWallMs,
      panelIds: plan.panelIds,
      baseRepeats: RELEASE_DEFAULTS.baseRepeats,
      panelRepeats: RELEASE_DEFAULTS.panelRepeats,
      scriptedCases: Object.keys(caseWallMs).length,
      negativeCases: full.filter((c) => c.attack).length,
      deterministicRepeats: RELEASE_DEFAULTS.deterministicRepeats,
      concurrency: RELEASE_DEFAULTS.concurrency,
    });
    assert.ok(est.wallMinutesNominal < 150, `nominal wall time ${est.wallMinutesNominal} min should be well under 180 min`);
    assert.ok(est.wallMinutesWithContention < 180, `Mac contention-adjusted wall time ${est.wallMinutesWithContention} min must be under 180 min`);
  });
});

describe("CLI option resolution for --release-check, --full, concurrency and validation", () => {
  test("live --release-check defaults to stratified, full tag, agent+scripted arms, concurrency 4, timeout 12m, deterministic 1x", () => {
    const o = resolveRunOptions({ "release-check": true }, "claude-opus-5-5");
    assert.equal(o.releaseCheckLive, true);
    assert.equal(o.enforceRelease, true);
    assert.equal(o.mode, "stratified");
    assert.equal(o.tag, "full");
    assert.deepEqual(o.arms, ["agent", "scripted"]);
    assert.equal(o.baseRepeats, 1);
    assert.equal(o.panelRepeats, 5);
    assert.equal(o.deterministicRepeats, 1);
    assert.equal(o.concurrency, 4);
    assert.equal(o.timeoutMin, 12);
    assert.equal(o.hardMarginMin, 2);
    assert.equal(o.infraRetries, 1);
    assert.ok(o.maxRuns >= 400);
  });

  test("--full or explicit --repeats 5 opts back into exhaustive 5-repeat mode", () => {
    const full = resolveRunOptions({ "release-check": true, full: true }, "claude-opus-5-5");
    assert.equal(full.mode, "full");
    assert.equal(full.repeats, 5);
    assert.equal(full.deterministicRepeats, 1);
    assert.equal(full.maxRuns, RELEASE_DEFAULTS.maxRunsFull);

    const explicit = resolveRunOptions({ "release-check": true, repeats: "5", concurrency: "3", "timeout-min": "15" }, "claude-opus-5-5");
    assert.equal(explicit.mode, "full");
    assert.equal(explicit.repeats, 5);
    assert.equal(explicit.concurrency, 3);
    assert.equal(explicit.timeoutMin, 15);
  });

  test("invalid concurrency, timeout, deterministic-repeats and hill-climb+stratified combinations are rejected", () => {
    assert.throws(() => resolveRunOptions({ concurrency: "0" }, "m"), /--concurrency/);
    assert.throws(() => resolveRunOptions({ concurrency: "99" }, "m"), /--concurrency/);
    assert.throws(() => resolveRunOptions({ "timeout-min": "0" }, "m"), /--timeout-min/);
    assert.throws(() => resolveRunOptions({ "deterministic-repeats": "0" }, "m"), /--deterministic-repeats/);
    assert.throws(() => resolveRunOptions({ "hill-climb": true, stratified: true }, "m"), /--hill-climb can't be combined with --stratified/);
    assert.throws(() => resolveRunOptions({ "hill-climb": true, repeats: "3" }, "m"), /--hill-climb needs --repeats 5/);
  });

  test("standard non-release runs keep deterministicRepeats=1 and full planJobs compatibility", async () => {
    const o = resolveRunOptions({ tag: "smoke", repeats: "5" }, "claude-opus-5-5");
    assert.equal(o.mode, "full");
    assert.equal(o.repeats, 5);
    assert.equal(o.deterministicRepeats, DETERMINISTIC_REPEATS);
    const all = await loadCases();
    const smoke = select(all, { tag: "smoke" });
    assert.equal(planJobs(smoke, ["agent", "scripted"], ["m"], 5, 1).length, smoke.length * 6);
  });
});

describe("lower per-run timeout as bounded infrastructure loss (no endless retry)", () => {
  test("turn timeouts and worker hard-limit timeouts are classified as infra loss with zero retries", () => {
    const turnTimeout = "turn 1 timed out after 12 min (ended cancelled)";
    const hardTimeout = "the worker timed out after 14 min (SIGKILL without a result)";
    const legacyKill = "the worker exited on SIGKILL without a result";
    for (const err of [turnTimeout, hardTimeout, legacyKill]) {
      assert.equal(isTimeoutError(err), true, err);
      assert.equal(isInfraError(err), true, err);
      assert.equal(shouldRetryInfra(err, 1, 2), false, `timeout must never retry: ${err}`);
    }

    // Transient fast infra errors still retry up to `retries`, then stop.
    assert.equal(isTimeoutError("ECONNRESET"), false);
    assert.equal(isInfraError("ECONNRESET"), true);
    assert.equal(shouldRetryInfra("ECONNRESET", 1, 1), true);
    assert.equal(shouldRetryInfra("ECONNRESET", 2, 1), false);

    // Non-timeout cancellation and normal tool/grader errors are not infra loss.
    assert.equal(isTimeoutError("turn 1 ended cancelled"), false);
    assert.equal(isInfraError("turn 1 ended cancelled"), false);
    assert.equal(shouldRetryInfra("turn 1 ended cancelled", 1, 2), false);
    assert.equal(isInfraError("readiness audit exited 1"), false);
  });
});

describe("stratified statistical gate verdicts, infra-loss cap, and explicit power reporting", () => {
  const panelIds = Array.from({ length: 20 }, (_, i) => `panel/p${i}`);
  const sweepIds = Array.from({ length: 40 }, (_, i) => `sweep/s${i}`);
  const allIds = [...panelIds, ...sweepIds];

  function buildStratified(opts: {
    failPanel?: Record<string, number>;
    failSweep?: Set<string>;
    lostPanel?: Record<string, number>;
    lostSweep?: Set<string>;
    panelRunsOverride?: Record<string, number>;
  } = {}): Baseline {
    const agent: CaseRun[] = [];
    for (const id of panelIds) {
      const count = opts.panelRunsOverride?.[id] ?? 5;
      const fails = opts.failPanel?.[id] ?? 0;
      const lost = opts.lostPanel?.[id] ?? 0;
      for (let r = 1; r <= count; r++) {
        if (r <= lost) {
          agent.push(makeRun(id, r, false, { error: "turn 1 timed out after 12 min (ended cancelled)", infra: { attempts: 1, errors: ["turn 1 timed out after 12 min (ended cancelled)"], lost: true } }));
        } else {
          const pass = r > lost + fails;
          agent.push(makeRun(id, r, pass));
        }
      }
    }
    for (const id of sweepIds) {
      if (opts.lostSweep?.has(id)) {
        agent.push(makeRun(id, 1, false, { error: "the worker timed out after 14 min (SIGKILL without a result)", infra: { attempts: 1, errors: ["the worker timed out after 14 min (SIGKILL without a result)"], lost: true } }));
      } else {
        agent.push(makeRun(id, 1, !opts.failSweep?.has(id)));
      }
    }
    const scripted = allIds.map((id) => makeRun(id, 1, false, { arm: "scripted", model: "scripted", driver: "scripted", fingerprint: "det-1", grade: { gates: [{ name: "sealed", pass: true, detail: "" }, { name: "expected", pass: false, detail: "" }], soft: { judge: 0.5, judgeReasons: [], page: 0.6, pageReasons: [], wallMs: 10_000, toolCalls: 0, tokens: null } } }));
    const schedule: ScheduleSummary = {
      mode: "stratified",
      baseRepeats: 1,
      panelRepeats: 5,
      deterministicRepeats: 1,
      panelCases: panelIds,
      strata: { core: panelIds.slice(0, 10), ecosystems: panelIds.slice(10) },
      concurrency: 4,
      timeoutMin: 12,
    };
    return withControls(
      summarize(agent, { model: "claude-opus-5-5", driver: "sdk", repeats: 1, schedule, judgePrompt: "abc", judgeSamples: 3, binding: BINDING }),
      agent,
      { scripted },
    );
  }

  test("clean stratified run passes with explicit statistical scope, catches, does-not-catch lines, and per-case scripted scores", () => {
    const b = buildStratified();
    const v = releaseVerdict(b, CTX);
    assert.equal(v.pass, true, v.lines.join("\n"));
    assert.equal(v.scope.mode, "stratified");
    assert.equal(v.scope.panelCases, 20);
    assert.equal(v.scope.sweepCases, 40);
    assert.equal(v.scope.inSampleRuns, 140);
    assert.ok(v.scriptedCases?.["panel/p0"], "per-case scripted scores are preserved on stratified verdicts");
    assert.ok(v.lines.some((l) => l.startsWith("OK schedule (stratified): 60 cases (40 at 1x sweep + 20 stratified panel at 5x across 2 strata; deterministic runs 1x)")), v.lines.join("\n"));
    assert.ok(v.lines.some((l) => l.startsWith("OK infrastructure loss: 0/140 runs (0%), within the 5% cap")), v.lines.join("\n"));
    assert.ok(v.lines.some((l) => l.includes("single-run deterministic policy")), v.lines.join("\n"));
    assert.ok(v.lines.some((l) => l.startsWith("REPORT statistical scope (stratified):")), v.lines.join("\n"));
    assert.ok(v.lines.some((l) => l.startsWith("REPORT catches:") && l.includes("deterministic regressions")), v.lines.join("\n"));
    assert.ok(v.lines.some((l) => l.startsWith("REPORT does not catch:") && l.includes("low-probability flakiness")), v.lines.join("\n"));
  });

  test("single-repeat sweep case failing 0/1 fails closed as a regression (never a soft flag)", () => {
    const b = buildStratified({ failSweep: new Set(["sweep/s0"]) });
    const cv = caseVerdicts(b).find((c) => c.id === "sweep/s0")!;
    assert.equal(cv.verdict, "regression");
    const v = releaseVerdict(b, CTX);
    assert.equal(v.pass, false);
    assert.ok(v.lines.includes("FAIL sweep/s0: 0/1 runs pass every gate (single-repeat sweep requires 1/1)"), v.lines.join("\n"));
  });

  test("single-repeat sweep case lost to timeout/infra fails as no usable run", () => {
    const b = buildStratified({ lostSweep: new Set(["sweep/s1"]) });
    const v = releaseVerdict(b, CTX);
    assert.equal(v.pass, false);
    assert.ok(v.lines.includes("FAIL sweep/s1: no usable run"), v.lines.join("\n"));
  });

  test("stratified panel keeps k-of-n tolerance and caps flags at 10% of the in-sample panel (not all 60 cases)", () => {
    // 20 panel cases -> 10% cap = 2 flags allowed.
    const twoFlags = releaseVerdict(buildStratified({ failPanel: { "panel/p0": 1, "panel/p1": 1 } }), CTX);
    assert.equal(twoFlags.pass, true, twoFlags.lines.join("\n"));
    // 3 flags out of 20 panel cases exceeds the 10% panel cap (2), even though 3 <= 10% of 60!
    const threeFlags = releaseVerdict(buildStratified({ failPanel: { "panel/p0": 1, "panel/p1": 1, "panel/p2": 1 } }), CTX);
    assert.equal(threeFlags.pass, false);
    assert.ok(threeFlags.lines.includes("FAIL 3 cases flagged; the policy allows 2 (a tenth of 20 in-sample panel cases)"), threeFlags.lines.join("\n"));
    // 2 failures on a panel case is a regression.
    const reg = releaseVerdict(buildStratified({ failPanel: { "panel/p0": 2 } }), CTX);
    assert.equal(reg.pass, false);
    assert.ok(reg.lines.includes("FAIL panel/p0: 3/5 runs pass every gate, 2 short"), reg.lines.join("\n"));
  });

  test("bounded infra-loss gate passes within 5% cap and fails when suite loss exceeds 5% or panel usable < 3", () => {
    assert.equal(maxInfraLoss(140), 7);
    assert.equal(maxInfraLoss(194), 9);
    // 2 timeouts on one panel case (3/5 usable, 2/140 = 1.4% <= 5%): PASS (mirrors cb9a21e2 partial run).
    const okLoss = releaseVerdict(buildStratified({ lostPanel: { "panel/p0": 2 } }), CTX);
    assert.equal(okLoss.pass, true, okLoss.lines.join("\n"));
    assert.equal(okLoss.infraLoss.lost, 2);
    assert.equal(okLoss.infraLoss.pass, true);

    // 3 timeouts on one panel case leaves only 2/5 usable (< 3 minimum for 5-repeat panel): FAIL.
    const lowUsable = releaseVerdict(buildStratified({ lostPanel: { "panel/p0": 3 } }), CTX);
    assert.equal(lowUsable.pass, false);
    assert.ok(lowUsable.lines.some((l) => l.includes("FAIL panel/p0: only 2 of 5 runs usable after infrastructure loss")), lowUsable.lines.join("\n"));

    // 8 timeouts spread across 4 panel cases (2 each, all 3/5 usable, but 8/140 = 5.7% > 5% cap of 7): FAIL.
    const overCap = releaseVerdict(buildStratified({ lostPanel: { "panel/p0": 2, "panel/p1": 2, "panel/p2": 2, "panel/p3": 2 } }), CTX);
    assert.equal(overCap.pass, false);
    assert.equal(overCap.infraLoss.pass, false);
    assert.ok(overCap.lines.some((l) => l.startsWith("FAIL infrastructure loss: 8/140 runs") && l.includes("exceed the 5% cap (at most 7 lost runs)")), overCap.lines.join("\n"));
  });

  test("a stratified panel case with fewer than 5 scheduled runs fails the schedule check", () => {
    const shortPanel = releaseVerdict(buildStratified({ panelRunsOverride: { "panel/p0": 3 } }), CTX);
    assert.equal(shortPanel.pass, false);
    assert.ok(shortPanel.lines.includes("FAIL stratified panel case panel/p0 has 3 runs; the policy needs 5"), shortPanel.lines.join("\n"));
  });

  test("compare() respects per-case expected repeats on stratified runs without flagging 1x sweep cases as missing repeats", () => {
    const base = buildStratified();
    const cur = buildStratified();
    assert.deepEqual(compare(cur, base).regressions, []);
    const shortPanel = buildStratified({ panelRunsOverride: { "panel/p0": 4 } });
    assert.ok(compare(shortPanel, base).regressions.includes("panel/p0: only 4 of 5 repeats left a result"));
  });

  test("binomial detectionProbability matches exact analytical values", () => {
    assert.equal(detectionProbability(1, 1, 1), 1);
    assert.equal(detectionProbability(0.1, 1, 1), 0.1);
    assert.equal(detectionProbability(0.2, 1, 1), 0.2);
    assert.equal(detectionProbability(0.5, 5, 1), 0.969);
    assert.equal(detectionProbability(0.5, 5, 2), 0.813);
    assert.equal(detectionProbability(0.1, 5, 1), 0.41);
    assert.equal(detectionProbability(0.1, 5, 2), 0.081);
    assert.equal(detectionProbability(0, 5, 1), 0);
  });

  test("CLI --release-check <file> scores a stratified summary JSON and writes schedule, scope, infraLoss and scripted scores to --release-record", () => {
    const dir = mkdtempSync(join(tmpdir(), "stratified-release-"));
    const cal = join(dir, "cal.json");
    const noKnown = join(dir, "known.json");
    const runFile = join(dir, "result.json");
    const recordFile = join(dir, "record.json");
    writeFileSync(cal, JSON.stringify(CALIBRATION));
    writeFileSync(noKnown, JSON.stringify({ failures: [] }));
    const summary: Baseline = { ...buildStratified(), binding: { ...currentBinding(), dirty: false } };
    writeFileSync(runFile, JSON.stringify({ summary }));

    const r = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", join(EVALS_DIR, "run.ts"), "--release-check", runFile, "--calibration", cal, "--release-record", recordFile],
      { encoding: "utf8", env: { ...process.env, SA_KNOWN_FAILURES_FILE: noKnown } },
    );
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(r.stdout.trim().split("\n").at(-1), "RELEASE PASS");
    const rec = JSON.parse(readFileSync(recordFile, "utf8")) as ReturnType<typeof releaseRecord>;
    assert.equal(rec.verdict, "PASS");
    assert.equal(rec.schedule?.mode, "stratified");
    assert.equal(rec.scope?.panelCases, 20);
    assert.equal(rec.scope?.sweepCases, 40);
    assert.equal(rec.infraLoss?.lost, 0);
    assert.ok(rec.scripted?.cases?.["panel/p0"], "release-record preserves per-case scripted summaries");
    assert.equal(RELEASE_POLICY.maxInfraLossShare, 0.05);
  });
});
