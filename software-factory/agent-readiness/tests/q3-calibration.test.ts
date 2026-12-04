import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { addContractCommand, discoverContract, isTrivialCommand } from "../skill/agent-readiness/scripts/lib/contract.ts";
import {
  AR01_Q3_ESTIMATE_RULE,
  AR01_Q3_MIN_FOR_PASS,
  FRESH_SALT_FRACTION,
  LINT_CANARIES,
  TYPE_CANARIES,
  allSites,
  atLook,
  calibratedFaultEstimate,
  chooseSites,
  chooseSitesWithFreshSlice,
  detectPanelOverfitting,
  estimateOperatingCharacteristics,
  faultEstimate,
  faultId,
  fileStratum,
  freshSliceCount,
  keepPlanting,
  lintCanarySite,
  lintProbe,
  reconcilePersistentMissedSites,
  runLintCanary,
  runTypeCanary,
  sentinelSitesForFiles,
  sourceFileReach,
  sourceFiles,
  stratifySites,
  summarizeSaltSlices,
  targetFiles,
  typeCanarySite,
  typeCanarySites,
} from "../skill/agent-readiness/scripts/lib/mutate.ts";
import type { CalibratedFaultEstimate, MissedFaultSite, Site } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { LINT_CANARY_MISSING, componentStates, faultReachOf, faultWarnings, persistentMissedFaults } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { Component, Evidence, Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit } from "./helpers.ts";

const beta12 = loadRubric("2026-12-beta");

function gitRepo(files: Record<string, string>): string {
  const dir = join(mkdtempSync(join(tmpdir(), "readiness-q3-")), "repo");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "initial"], { cwd: dir });
  return dir;
}

function commitWithDate(repo: string, rel: string, text: string, isoDate: string): void {
  mkdirSync(join(repo, rel, ".."), { recursive: true });
  writeFileSync(join(repo, rel), text);
  execFileSync("git", ["add", rel], { cwd: repo });
  execFileSync("git", ["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", `update ${rel}`], {
    cwd: repo,
    env: { ...process.env, GIT_AUTHOR_DATE: isoDate, GIT_COMMITTER_DATE: isoDate },
  });
}

describe("Q3 calibration: AR-01 thresholds, tightened grey zone and batch-only stops", () => {
  test("AR01_Q3_ESTIMATE_RULE tightens the 40–70% grey zone and meets exact multi-look OC bounds", () => {
    assert.equal(AR01_Q3_ESTIMATE_RULE.strongLow, 0.5);
    assert.equal(AR01_Q3_ESTIMATE_RULE.weakHigh, 0.6);
    assert.equal(AR01_Q3_ESTIMATE_RULE.batchOnly, true);
    assert.equal(AR01_Q3_ESTIMATE_RULE.minDecided, 10);

    // A lucky 5/5 first batch no longer flips a component to strong.
    assert.equal(faultEstimate(5, 5, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS).verdict, "inconclusive");
    assert.equal(keepPlanting(faultEstimate(5, 5, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS), AR01_Q3_ESTIMATE_RULE), true);

    const oc40 = estimateOperatingCharacteristics(0.4, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS);
    const oc50 = estimateOperatingCharacteristics(0.5, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS);
    const oc60 = estimateOperatingCharacteristics(0.6, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS);
    const oc70 = estimateOperatingCharacteristics(0.7, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS);
    const oc80 = estimateOperatingCharacteristics(0.8, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS);

    assert.ok(oc40.strong <= 0.02, `40% suite false-strong ${oc40.strong.toFixed(4)}`);
    assert.ok(oc50.strong <= 0.05, `50% suite false-strong ${oc50.strong.toFixed(4)} should stay <= 5%`);
    assert.ok(oc60.weak <= 0.1, `60% suite false-weak ${oc60.weak.toFixed(4)} should stay <= 10%`);
    assert.ok(oc70.weak <= 0.02, `70% suite false-weak ${oc70.weak.toFixed(4)}`);
    assert.ok(oc80.strong >= 0.95 && oc80.weak <= 0.005, `80% suite strong=${oc80.strong.toFixed(4)} weak=${oc80.weak.toFixed(4)}`);
    assert.ok(oc80.meanDecided <= 18, `80% suite mean faults ${oc80.meanDecided.toFixed(1)} stays inside budget`);
  });

  test("batch-only stops never emit strong or weak verdicts off a whole batch look", () => {
    for (let n = 1; n < AR01_Q3_ESTIMATE_RULE.maxDecided; n++) {
      if (atLook(n, AR01_Q3_ESTIMATE_RULE)) continue;
      for (const k of [0, Math.floor(n / 2), n]) {
        const est = faultEstimate(k, n, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS);
        assert.equal(est.verdict, "inconclusive", `off-batch ${k}/${n} must resolve inconclusive`);
        assert.equal(est.offBatchStop, true, `off-batch ${k}/${n} marks offBatchStop`);
        assert.equal(keepPlanting(est, AR01_Q3_ESTIMATE_RULE), true, `keepPlanting must not stop early at off-batch ${k}/${n}`);
      }
    }
    // On-batch counts at >= minDecided can decide strong or weak.
    assert.equal(faultEstimate(10, 10, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS).verdict, "strong");
    assert.equal(faultEstimate(1, 10, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS).verdict, "weak");
  });

  test("score.ts resolves off-batch or interrupted stops under batchOnly as undetermined, never met or not_met", () => {
    const calibratedRubric = { ...beta12, mutation: { ...beta12.mutation, minForPass: AR01_Q3_MIN_FOR_PASS, estimate: AR01_Q3_ESTIMATE_RULE } };
    for (const [k, n, rawResult] of [
      [9, 9, "pass"],
      [0, 8, "fail"],
      [14, 14, "pass"],
    ] as const) {
      const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
      const offBatchEst = faultEstimate(k, n, AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS);
      audit.evidence.push({
        id: `ev-off-${n}`,
        at: audit.createdAt,
        checkId: "verify.behavioral_oracle",
        condition: "faults",
        component: "app",
        strength: "clean_replay",
        where: "container",
        result: rawResult,
        summary: `stopped early at ${k}/${n}`,
        estimate: offBatchEst,
      });
      const state = componentStates(audit, calibratedRubric, "app").faults;
      assert.equal(state.state, "unknown", `${k}/${n} (${rawResult}) must not become met/not_met`);
      assert.match(state.reason, /^undetermined: .*off-batch/);
    }
  });
});

describe("persistent missed fault sites across re-audits", () => {
  const site = (file: string, line: number, before: string, after: string, operator = "boundary_flip"): Site => ({ file, line, operator, before, after });

  test("re-audits retain previously missed sites even when a smaller re-sample passes, and only clear caught or deleted sites", () => {
    const s1 = site("src/salesforce.ts", 703, "if (n > 10) return true;", "if (n >= 10) return true;");
    const s2 = site("src/tracker.ts", 441, "if (count < 5) return false;", "if (count <= 5) return false;");
    const s3 = site("src/people.ts", 46, "return active === true;", "return active === false;", "swap_return");
    const s4 = site("src/board-store.ts", 372, "if (limit > 0) return x;", "if (limit >= 0) return x;");

    const prior: MissedFaultSite[] = [
      { faultId: faultId(s1), file: s1.file, line: s1.line, operator: s1.operator, firstSeenAudit: "aud-1", persistedAudits: 1, status: "new_miss" },
      { faultId: faultId(s2), file: s2.file, line: s2.line, operator: s2.operator, firstSeenAudit: "aud-1", persistedAudits: 1, status: "new_miss" },
      { faultId: faultId(s3), file: s3.file, line: s3.line, operator: s3.operator, firstSeenAudit: "aud-1", persistedAudits: 1, status: "new_miss" },
      { faultId: faultId(s4), file: s4.file, line: s4.line, operator: s4.operator, firstSeenAudit: "aud-1", persistedAudits: 1, status: "new_miss" },
    ];

    // Audit 2: s1 survived again (retested), s2 caught, s3 not retested (but still exists at shifted line 52), s4 deleted from code.
    const s3Shifted = { ...s3, line: 52 };
    const newMiss = site("src/billing.ts", 19, "if (total > 0) return total;", "if (total >= 0) return total;");
    const rec = reconcilePersistentMissedSites({
      prior,
      currentMutants: [
        { faultId: faultId(s1), file: s1.file, line: s1.line, operator: s1.operator, before: s1.before, result: "survived" },
        { faultId: faultId(s2), file: s2.file, line: s2.line, operator: s2.operator, before: s2.before, result: "caught" },
        { faultId: faultId(newMiss), file: newMiss.file, line: newMiss.line, operator: newMiss.operator, before: newMiss.before, result: "survived" },
      ],
      currentSites: [s1, s2, s3Shifted, newMiss],
      auditId: "aud-2",
    });

    assert.deepEqual(rec.resolved, [faultId(s2)]);
    assert.deepEqual(rec.retired, [faultId(s4)]);
    assert.equal(rec.persistent.length, 3);
    const p1 = rec.persistent.find((m) => m.faultId === faultId(s1))!;
    const p3 = rec.persistent.find((m) => m.faultId === faultId(s3))!;
    const pNew = rec.persistent.find((m) => m.faultId === faultId(newMiss))!;
    assert.deepEqual([p1.status, p1.persistedAudits, p1.firstSeenAudit], ["persisted", 2, "aud-1"]);
    assert.deepEqual([p3.status, p3.persistedAudits, p3.line], ["persisted", 1, 52]);
    assert.deepEqual([pNew.status, pNew.persistedAudits, pNew.firstSeenAudit], ["new_miss", 1, "aud-2"]);

    // Even when the audit's new-fault estimate passes ("strong"), score.ts still exposes persistent missed sites for roadmap state.
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    const est: CalibratedFaultEstimate = calibratedFaultEstimate({
      caught: 10,
      decided: 10,
      rule: AR01_Q3_ESTIMATE_RULE,
      minForPass: AR01_Q3_MIN_FOR_PASS,
      persistentMissed: rec.persistent,
    });
    audit.evidence.push({
      id: "ev-faults-pass",
      at: audit.createdAt,
      checkId: "verify.behavioral_oracle",
      condition: "faults",
      component: "app",
      strength: "clean_replay",
      where: "container",
      result: "pass",
      summary: "caught 10 of 10 new planted faults (100%): strong",
      estimate: est,
    });
    const calibratedRubric = { ...beta12, mutation: { ...beta12.mutation, minForPass: AR01_Q3_MIN_FOR_PASS, estimate: AR01_Q3_ESTIMATE_RULE } };
    assert.equal(componentStates(audit, calibratedRubric, "app").faults.state, "met");
    assert.equal(persistentMissedFaults(audit, "app").length, 3);
    assert.equal(persistentMissedFaults(audit, "app")[0].faultId, faultId(s1));
  });
});

describe("25% fresh-salt fault slice and panel-overfitting warning", () => {
  const manyFunctions = Array.from({ length: 40 }, (_, i) => `export function calc${i}(n) {\n  if (n > ${i + 2}) return true;\n  return n + ${i + 3};\n}\n`).join("\n");

  test("reserves 25% of faults for a distinct fresh-salt slice interleaved across batches", () => {
    assert.equal(FRESH_SALT_FRACTION, 0.25);
    assert.equal(freshSliceCount(20), 5);
    assert.equal(freshSliceCount(10), 3);
    assert.equal(freshSliceCount(4), 1);

    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "app", type: "module", scripts: { test: "node --test" } }),
      "src/calc.js": manyFunctions,
      "test/calc.test.js": 'import * as c from "../src/calc.js";\n',
    });
    try {
      const comp: Component = { id: "app", path: ".", language: "js", manifest: "package.json", scripts: { test: "node --test" }, changes: 10, changeShare: 1, assessed: true };
      const a = chooseSitesWithFreshSlice(repo, repo, comp, "rubric-2027-01", 20, "HEAD", { identity: "fault", freshSalt: "salt-run-1" });
      const b = chooseSitesWithFreshSlice(repo, repo, comp, "rubric-2027-01", 20, "HEAD", { identity: "fault", freshSalt: "salt-run-2" });

      assert.equal(a.sites.length, 20);
      assert.equal(a.freshCount, 5);
      assert.equal(a.fixedCount, 15);
      // Fixed-salt panel stays identical across fresh salts; fresh-salt slice varies and is disjoint from fixed panel.
      const fixedA = a.sites.filter((s) => s.slice === "fixed").map(faultId);
      const fixedB = b.sites.filter((s) => s.slice === "fixed").map(faultId);
      const freshA = a.sites.filter((s) => s.slice === "fresh").map(faultId);
      const freshB = b.sites.filter((s) => s.slice === "fresh").map(faultId);
      assert.deepEqual(fixedA, fixedB);
      assert.notDeepEqual(freshA, freshB);
      assert.deepEqual(freshA.filter((id) => fixedA.includes(id)), []);
      // Interleaving ensures an early 10-fault stop already includes fresh-salt faults.
      const firstTenFresh = a.sites.slice(0, 10).filter((s) => s.slice === "fresh").length;
      assert.ok(firstTenFresh >= 2 && firstTenFresh <= 3, `expected 2–3 fresh faults in first 10, got ${firstTenFresh}`);
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });

  test("detectPanelOverfitting warns when the fixed panel materially beats the fresh-salt slice and stays quiet on normal noise", () => {
    const overfit = detectPanelOverfitting({ caught: 14, decided: 15 }, { caught: 1, decided: 5 });
    assert.equal(overfit.detected, true);
    assert.ok(overfit.gap > 0.7 && overfit.lowerBoundGap > 0);
    assert.match(overfit.message, /possible panel overfitting: fixed-salt panel caught 14\/15 \(93%\) vs 1\/5 \(20%\)/);

    const normal = detectPanelOverfitting({ caught: 12, decided: 15 }, { caught: 3, decided: 5 });
    assert.equal(normal.detected, false);
    assert.equal(normal.message, "");

    const freshBetter = detectPanelOverfitting({ caught: 10, decided: 15 }, { caught: 5, decided: 5 });
    assert.equal(freshBetter.detected, false);

    const tooSmall = detectPanelOverfitting({ caught: 15, decided: 15 }, { caught: 0, decided: 2 });
    assert.equal(tooSmall.detected, false, "below minimum fresh sample size does not false-alarm");

    // Structured warning flows through calibratedFaultEstimate and score.ts without flipping met to not_met.
    const freshSalt = summarizeSaltSlices(
      [
        ...Array.from({ length: 14 }, () => ({ slice: "fixed" as const, result: "caught" as const })),
        { slice: "fixed" as const, result: "survived" as const },
        { slice: "fresh" as const, result: "caught" as const },
        ...Array.from({ length: 4 }, () => ({ slice: "fresh" as const, result: "survived" as const })),
      ],
      "salt-abc",
    );
    const est = calibratedFaultEstimate({
      caught: 15,
      decided: 20,
      rule: AR01_Q3_ESTIMATE_RULE,
      minForPass: AR01_Q3_MIN_FOR_PASS,
      freshSalt,
    });
    assert.equal(est.verdict, "strong");
    assert.equal(est.panelOverfitting?.detected, true);

    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.evidence.push({
      id: "ev-overfit",
      at: audit.createdAt,
      checkId: "verify.behavioral_oracle",
      condition: "faults",
      component: "app",
      strength: "clean_replay",
      where: "container",
      result: "pass",
      summary: "caught 15 of 20 planted faults (75%): strong",
      estimate: est,
    });
    const calibratedRubric = { ...beta12, mutation: { ...beta12.mutation, minForPass: AR01_Q3_MIN_FOR_PASS, estimate: AR01_Q3_ESTIMATE_RULE } };
    const faultsCond = componentStates(audit, calibratedRubric, "app").faults;
    assert.equal(faultsCond.state, "met");
    assert.match(faultsCond.reason, /possible panel overfitting/);
    assert.equal(faultWarnings(audit, "app").length, 1);
  });
});

describe("D4=B stratified route/handler/auth/DB file sampling", () => {
  test("fileStratum classifies boundary files across languages without substring false positives", () => {
    assert.equal(fileStratum("src/middleware/auth.ts"), "auth_middleware");
    assert.equal(fileStratum("src/auth/jwtGuard.ts"), "auth_middleware");
    assert.equal(fileStratum("pkg/policies/rbac.py"), "auth_middleware");
    assert.equal(fileStratum("app/api/orders/route.ts"), "route_handler");
    assert.equal(fileStratum("src/controllers/OrderController.java"), "route_handler");
    assert.equal(fileStratum("internal/handlers/user_handler.go"), "route_handler");
    assert.equal(fileStratum("src/server/board-store.ts"), "db_model");
    assert.equal(fileStratum("src/db/userRepository.ts"), "db_model");
    assert.equal(fileStratum("app/models/order.rb"), "db_model");
    assert.equal(fileStratum("src/queries/invoices.py"), "db_model");

    // No substring false positives on ordinary domain names.
    assert.equal(fileStratum("src/utils/pricing.js"), "general");
    assert.equal(fileStratum("src/author.ts"), "general");
    assert.equal(fileStratum("src/restore.ts"), "general");
    assert.equal(fileStratum("src/review.ts"), "general");
  });

  test("chooseSites keeps language-agnostic core operators and proportionally represents route/auth/DB files", () => {
    const logic = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, i) => `export function ${prefix}${i}(n) {\n  if (n > ${i + 1}) return true;\n  return n === ${i + 5};\n}\n`).join("\n");

    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "svc", type: "module", scripts: { test: "node --test" } }),
      "src/auth/guard.js": logic("guard", 5),
      "src/routes/orders.js": logic("route", 5),
      "src/db/orderRepository.js": logic("repo", 5),
    };
    const imports = ['import "../src/auth/guard.js";', 'import "../src/routes/orders.js";', 'import "../src/db/orderRepository.js";'];
    for (let u = 0; u < 7; u++) {
      files[`src/utils/helper${u}.js`] = logic(`helper${u}_`, 10);
      imports.push(`import "../src/utils/helper${u}.js";`);
    }
    files["test/svc.test.js"] = imports.join("\n") + "\n";

    const repo = gitRepo(files);
    try {
      const comp: Component = { id: "svc", path: ".", language: "js", manifest: "package.json", scripts: { test: "node --test" }, changes: 20, changeShare: 1, assessed: true };
      const coreOps = new Set(["boundary_flip", "negate_condition", "shift_by_one", "swap_return", "drop_throw_or_return", "change_constant"]);
      const all = allSites(repo, targetFiles(repo, comp), "js");
      assert.ok(all.length > 0 && all.every((s) => coreOps.has(s.operator)), "uses only language-agnostic core Q3 operators");

      const picked5 = chooseSites(repo, repo, comp, "seed", 5, "HEAD", { identity: "fault" });
      const strata5 = new Set(picked5.map((s) => fileStratum(s.file)));
      assert.ok(strata5.has("auth_middleware"), "first batch represents auth_middleware");
      assert.ok(strata5.has("route_handler"), "first batch represents route_handler");
      assert.ok(strata5.has("db_model"), "first batch represents db_model");
      assert.ok(strata5.has("general"), "first batch represents general");

      const picked10 = chooseSites(repo, repo, comp, "seed", 10, "HEAD", { identity: "fault" });
      const counts = new Map<string, number>();
      for (const s of picked10) counts.set(fileStratum(s.file), (counts.get(fileStratum(s.file)) ?? 0) + 1);
      assert.equal(counts.get("auth_middleware"), 1);
      assert.equal(counts.get("route_handler"), 1);
      assert.equal(counts.get("db_model"), 1);
      assert.equal(counts.get("general"), 7);
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });

  test("stratifySites preserves exact input order when all sites are in a single stratum", () => {
    const sites = Array.from({ length: 6 }, (_, i) => ({ file: "src/pricing.js", line: i + 1 }));
    assert.deepEqual(stratifySites(sites, 4), sites.slice(0, 4));
  });
});

describe("source-file reach with sentinel-fault verification", () => {
  test("counts a source file as reached only when a sentinel/planted fault in it is actually caught", () => {
    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "app", type: "module", scripts: { test: "node --test" } }),
      "src/a.js": "export function a(x) {\n  if (x > 0) return true;\n  return false;\n}\n",
      "src/b.js": "export function b(x) {\n  if (x > 1) return true;\n  return false;\n}\n",
      "src/c.js": "export function c(x) {\n  if (x > 2) return true;\n  return false;\n}\n",
      "src/uncovered.js": "export function u(x) {\n  if (x > 3) return true;\n  return false;\n}\n",
      "test/app.test.js": 'import { a } from "../src/a.js";\nimport { b } from "../src/b.js";\nimport { c } from "../src/c.js";\n',
    });
    try {
      const comp: Component = { id: "app", path: ".", language: "js", manifest: "package.json", scripts: { test: "node --test" }, changes: 10, changeShare: 1, assessed: true };
      const allSrc = sourceFiles(repo, comp);
      const covered = targetFiles(repo, comp);
      assert.deepEqual(allSrc, ["src/a.js", "src/b.js", "src/c.js", "src/uncovered.js"]);
      assert.deepEqual(covered, ["src/a.js", "src/b.js", "src/c.js"]);

      const sentinels = sentinelSitesForFiles(repo, covered, "js");
      assert.equal(sentinels.length, 3);
      assert.ok(sentinels.every((s) => s.operator === "swap_return"), "prefers high-signal behavioral sentinel operator");

      // a.js caught -> reached; b.js survived -> NOT reached; c.js discarded -> NOT reached; uncovered.js untouched.
      const reach = sourceFileReach(
        allSrc,
        [
          { file: "src/a.js", result: "caught" },
          { file: "src/b.js", result: "survived" },
          { file: "src/c.js", result: "discarded" },
          { file: "src/uncovered.js", result: "not_run" },
        ],
        covered,
      );
      assert.equal(reach.reached, 1);
      assert.equal(reach.planted, 3);
      assert.equal(reach.covered, 3);
      assert.equal(reach.total, 4);
      assert.equal(reach.rate, 0.25);
      assert.deepEqual(reach.reachedFiles, ["src/a.js"]);
      assert.deepEqual(reach.unreachedPlantedFiles, ["src/b.js", "src/c.js"]);
      assert.match(reach.summary, /faults planted in 3 of 4 source files \(1 of 4 verified reached by caught faults\)/);

      const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
      audit.evidence.push({
        id: "ev-reach",
        at: audit.createdAt,
        checkId: "verify.behavioral_oracle",
        condition: "faults",
        component: "app",
        strength: "clean_replay",
        where: "container",
        result: "pass",
        summary: "strong",
        estimate: calibratedFaultEstimate({ caught: 10, decided: 10, rule: AR01_Q3_ESTIMATE_RULE, minForPass: AR01_Q3_MIN_FOR_PASS, reach }),
      });
      assert.deepEqual(faultReachOf(audit, "app"), reach);
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });
});

describe("lint canary, 3-directory type canary and TRIVIAL manifest command screen", () => {
  test("3-directory type canary samples up to 3 distinct directories and fails on partial include globs while restoring files in finally", async () => {
    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "app", type: "module", scripts: { test: "node --test", typecheck: "tsc --noEmit" } }),
      "package-lock.json": "{}",
      "tsconfig.json": "{}",
      "src/api/orders.ts": "export const orders = 1;\n",
      "src/api/users.ts": "export const users = 2;\n",
      "src/auth/guard.ts": "export const guard = 3;\n",
      "src/db/repo.ts": "export const repo = 4;\n",
      "src/extra/misc.ts": "export const misc = 5;\n",
      "src/types.d.ts": "export type Id = string;\n",
      "test/app.test.ts": [
        'import { orders } from "../src/api/orders.ts";',
        'import { users } from "../src/api/users.ts";',
        'import { guard } from "../src/auth/guard.ts";',
        'import { repo } from "../src/db/repo.ts";',
        'import { misc } from "../src/extra/misc.ts";',
      ].join("\n") + "\n",
    });
    try {
      commitWithDate(repo, "src/auth/guard.ts", "export const guard = 30;\n", "2030-01-03T00:00:00Z");
      commitWithDate(repo, "src/db/repo.ts", "export const repo = 40;\n", "2030-01-02T00:00:00Z");
      commitWithDate(repo, "src/api/users.ts", "export const users = 20;\n", "2030-01-01T00:00:00Z");
      const comp = buildProfile(repo, repo, beta12).components[0];

      const sites = typeCanarySites(repo, repo, comp);
      assert.equal(sites.length, 3);
      assert.deepEqual(
        sites.map((s) => s.file),
        ["src/auth/guard.ts", "src/db/repo.ts", "src/api/users.ts"],
      );
      assert.equal(new Set(sites.map((s) => dirname(s.file))).size, 3, "three distinct directories");
      assert.deepEqual(typeCanarySite(repo, repo, comp), sites[0], "single-site helper stays compatible");

      // Simulate a partial tsconfig that checks src/auth and src/db, but omits src/api.
      const originals = new Map(sites.map((s) => [s.file, readFileSync(join(repo, s.file), "utf8")]));
      const partial = await runTypeCanary(sites, [{ command: "tsc --noEmit", cwd: ".", timeoutSec: 30 }], repo, async () => {
        const hasErrInCheckedDirs = [sites[0].file, sites[1].file].some((f) => readFileSync(join(repo, f), "utf8").includes(TYPE_CANARIES[0].line));
        return { exitCode: hasErrInCheckedDirs ? 2 : 0, timedOut: false, durationMs: 5, output: hasErrInCheckedDirs ? "TS2322" : "" };
      });
      assert.equal(partial.status, "fail");
      assert.equal(partial.file, "src/api/users.ts");
      for (const [f, orig] of originals) assert.equal(readFileSync(join(repo, f), "utf8"), orig, `${f} restored after partial fail`);

      // When all 3 directories are checked, canary passes and restores all files.
      const full = await runTypeCanary(sites, [{ command: "tsc --noEmit", cwd: ".", timeoutSec: 30 }], repo, async () => {
        const hasErr = sites.some((s) => readFileSync(join(repo, s.file), "utf8").includes(TYPE_CANARIES[0].line));
        return { exitCode: hasErr ? 2 : 0, timedOut: false, durationMs: 5, output: hasErr ? "TS2322" : "" };
      });
      assert.equal(full.status, "pass");
      assert.equal(full.files.length, 3);
      for (const [f, orig] of originals) assert.equal(readFileSync(join(repo, f), "utf8"), orig, `${f} restored after pass`);

      // Even if exec throws mid-way, finally restores the mutated file cleanly.
      await assert.rejects(
        () =>
          runTypeCanary(sites, [{ command: "tsc --noEmit", cwd: ".", timeoutSec: 30 }], repo, async () => {
            throw new Error("boom");
          }),
        /boom/,
      );
      for (const [f, orig] of originals) assert.equal(readFileSync(join(repo, f), "utf8"), orig, `${f} restored on exception`);
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });

  test("lint canary proves lint fails on an introduced violation, restores cleanly in finally, and gates score.ts when enabled", async () => {
    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "app", type: "module", scripts: { test: "node --test", lint: "eslint ." } }),
      "package-lock.json": "{}",
      "src/index.js": "export const x = 1;\n",
      "test/index.test.js": 'import { x } from "../src/index.js";\n',
    });
    try {
      const comp = buildProfile(repo, repo, beta12).components[0];
      const site = lintCanarySite(repo, repo, comp);
      assert.deepEqual(site, { file: "src/index.js", line: LINT_CANARIES[0].line });
      const orig = readFileSync(join(repo, "src/index.js"), "utf8");

      const cmds = discoverContract(buildProfile(repo, repo, beta12), repo, beta12, []);
      assert.deepEqual(lintProbe(comp, cmds), { command: "npm run lint", cwd: "." });

      const passed = await runLintCanary(site, [{ command: "npm run lint", cwd: ".", timeoutSec: 30 }], repo, async () => {
        const violated = readFileSync(join(repo, "src/index.js"), "utf8").includes("__readinessLintCanary");
        return { exitCode: violated ? 1 : 0, timedOut: false, durationMs: 5, output: violated ? "no-debugger" : "" };
      });
      assert.equal(passed.status, "pass");
      assert.equal(readFileSync(join(repo, "src/index.js"), "utf8"), orig);

      const hollow = await runLintCanary(site, [{ command: "npm run lint", cwd: ".", timeoutSec: 30 }], repo, async () => ({ exitCode: 0, timedOut: false, durationMs: 5, output: "ok" }));
      assert.equal(hollow.status, "fail");
      assert.equal(readFileSync(join(repo, "src/index.js"), "utf8"), orig);

      await assert.rejects(
        () =>
          runLintCanary(site, [{ command: "npm run lint", cwd: ".", timeoutSec: 30 }], repo, async () => {
            throw new Error("lint crashed");
          }),
        /lint crashed/,
      );
      assert.equal(readFileSync(join(repo, "src/index.js"), "utf8"), orig, "restored cleanly on throw");

      // score.ts enforces lint canary only when rubric enables canary.lint.
      const lintRubric = { ...beta12, canary: { typecheck: true, lint: true } } as typeof beta12;
      const makeLintAudit = (canaryResult?: "pass" | "fail") => {
        const audit = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
        audit.contract.push({ id: "cmd-app-lint", kind: "lint", component: "app", cwd: "app", command: "npm run lint", source: "package.json scripts.lint", reason: "lint", timeoutSec: 600 });
        audit.evidence.push({
          id: "ev-lint-pass",
          at: audit.createdAt,
          checkId: "verify.canonical_interface",
          condition: "commands",
          component: "app",
          kind: "lint",
          contractId: "cmd-app-lint",
          strength: "clean_replay",
          where: "container",
          result: "pass",
          command: "npm run lint",
          summary: "lint pass",
        });
        if (canaryResult) {
          audit.evidence.push({
            id: "ev-lint-canary",
            at: audit.createdAt,
            checkId: "verify.canonical_interface",
            condition: "commands",
            component: "app",
            strength: "clean_replay",
            where: "container",
            result: canaryResult,
            command: "npm run lint",
            summary: `lint canary ${canaryResult}`,
            canary: { kind: "lint", file: "app/src/index.js", line: LINT_CANARIES[0].line } as unknown as Evidence["canary"],
          });
        }
        return audit;
      };

      assert.deepEqual([componentStates(makeLintAudit(), lintRubric, "app").commands.state, componentStates(makeLintAudit(), lintRubric, "app").commands.reason], ["unknown", LINT_CANARY_MISSING]);
      assert.equal(componentStates(makeLintAudit("fail"), lintRubric, "app").commands.state, "not_met");
      assert.equal(componentStates(makeLintAudit("pass"), lintRubric, "app").commands.state, "met");
      assert.match(componentStates(makeLintAudit("pass"), lintRubric, "app").commands.reason, /lint command failed on a planted lint violation/);
      // Under 2026-12-beta (no canary.lint), a passing lint command remains met without a lint canary.
      assert.equal(componentStates(makeLintAudit(), beta12, "app").commands.state, "met");
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });

  test("TRIVIAL command screen rejects no-op discovered manifest scripts and failure-hiding wrappers while keeping real checks", () => {
    for (const cmd of ["echo ok", "true", ":", "/bin/true", "exit 0", "printf 'ok'", "echo ok && true", "echo a; :", "eslint . || true", "tsc --noEmit || :", "vitest || exit 0"]) {
      assert.ok(isTrivialCommand(cmd) !== null, `expected "${cmd}" to be screened as trivial`);
    }
    for (const cmd of ["eslint .", "tsc --noEmit", "echo Linting && eslint .", 'pytest -k "a || true"', "vitest run", 'node -e "process.exit(0)"']) {
      assert.equal(isTrivialCommand(cmd), null, `expected "${cmd}" to be kept as a real command`);
    }
    assert.ok(isTrivialCommand("npm run lint", { lint: "npm run noop", noop: "echo ok" }) !== null, "screens indirect trivial scripts");

    const dir = mkdtempSync(join(tmpdir(), "readiness-trivial-manifest-"));
    try {
      const scripts = {
        lint: "echo ok",
        typecheck: "true",
        build: ":",
        test: "node --test",
      };
      writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "app", scripts }));
      const profile: Profile = {
        repoType: "single",
        packageManager: "npm",
        manifests: ["package.json"],
        lockfiles: ["package-lock.json"],
        ciFiles: [],
        instructionFiles: [],
        toolchain: { pinned: true, files: [".nvmrc"], missing: [] },
        environmentJson: null,
        components: [{ id: "app", path: ".", language: "js", manifest: "package.json", scripts, changes: 10, changeShare: 1, assessed: true, testFiles: 1 }],
        satellites: [],
        historyDays: 90,
        totalChanges: 10,
      };
      const cmds = discoverContract(profile, dir, beta12, []);
      assert.equal(cmds.some((c) => c.kind === "lint"), false, "trivial lint script is screened out");
      assert.equal(cmds.some((c) => c.kind === "typecheck"), false, "trivial typecheck script is screened out");
      assert.equal(cmds.some((c) => c.kind === "build"), false, "trivial build script is screened out");
      assert.equal(cmds.some((c) => c.kind === "test"), true, "real test script is preserved");

      // addContractCommand also rejects an indirect trivial manifest script.
      assert.throws(() => addContractCommand([], { kind: "lint", component: "app", cwd: ".", command: "npm run lint", source: "agent", reason: "add lint" }, profile), /passes whatever the repo does/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
