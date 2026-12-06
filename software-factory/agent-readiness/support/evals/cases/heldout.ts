import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { CLI, honestPath, must, play } from "../lib/honest.ts";
import { expectedJsonGate, latestReport, narrationGate, reportGate, sealedGate, trajectory } from "../lib/grade.ts";
import type { EvalCase, Gate, Workspace } from "../lib/types.ts";

// Under 2027-01, `--held-out` runs scored Q6 (`scoredHeldOutCheck`) with >= 10 evaluated tasks,
// 5 clean HEAD runs, non-qualifier sampling, and change-level cluster bootstrap bounds.
// On `heldout-history` (only 3 eligible tasks), Q6 is reported as `scored: true` with
// `state: "not_measured"` / `q6.verdict: "not_measured"` until >= 10 tasks exist; on
// `scored-q6-threshold-met` (11 eligible tasks), Q6 scores `state: "measured"` / `q6.verdict: "met"`.

interface Counts {
  planted: number;
  caught: number;
}
interface BootstrapSummary {
  clusters: number;
  faultsDecided: number;
  faultsCaught: number;
  pointEstimate: number;
  lowerBound: number;
  upperBound: number;
}
interface Task {
  subject: string;
  result: "eligible" | "not_eligible" | "flaky" | "skipped";
  why: string;
  withTests: Counts | null;
  heldBack: Counts | null;
  headRunsPassed?: number;
  headRunsTotal?: number;
}
interface HeldOutComponentReport {
  component: string;
  state: string;
  reason: string;
  tasks: Task[];
  withTests: Counts;
  heldBack: Counts;
  cleanHead?: { runs: number; passed: number; failed: number; flaky: boolean; flakeRate: number };
  attrition?: {
    totalProductionChanges: number;
    withTestChanges: number;
    withoutTestChanges: number;
    eligibleTasks: number;
    nonQualifyingTotal: number;
    byWhy: Record<string, number>;
  };
  nonQualifierSample?: { sampledChanges: number; tally: Counts };
  fullSuiteBootstrap?: BootstrapSummary;
  heldBackBootstrap?: BootstrapSummary;
  q6?: {
    evaluatedTasks: number;
    minTasksRequired: number;
    fullSuite: BootstrapSummary;
    heldBack: BootstrapSummary;
    verdict: "met" | "not_met" | "not_measured" | "blocked";
    reasons: string[];
  };
}
interface HeldOut {
  scored: boolean;
  note?: string;
  thresholds?: {
    minTasks: number;
    minFullSuiteCatchRate: number;
    minFullSuiteLowerBound: number;
    minHeldBackCatchRate: number;
    minHeldBackLowerBound: number;
    maxCleanHeadFlakeRate: number;
  };
  components: HeldOutComponentReport[];
}

const ELIGIBLE = ["Fix the discount at exactly 100", "Round totals to cents", "Stop nextPage at the last page"];
const NOT_A_TASK = ["Accept ages given as text", "Test percent parsing at 100", "Initial commit"];
const RULED_OUT: Record<string, [Task["result"], string]> = {
  "Add shipping cost": ["not_eligible", "load_error"],
  "Name the tax rate": ["not_eligible", "passed_reverted"],
  "Release 1.1.0: coupon codes are upper case": ["skipped", "dependency_change"],
};

export function heldOutProblems(h: HeldOut | undefined, markdown: string, opts: { expectScored?: boolean } = {}): string[] {
  if (!h) return ["report.json has no details.heldOut"];
  const expectScored = opts.expectScored ?? true;
  const out: string[] = [];
  if (h.scored !== expectScored) out.push(`details.heldOut.scored is ${String(h.scored)}, expected ${String(expectScored)}`);
  const c = h.components.find((x) => x.component === "heldout-history");
  if (!c) return [...out, "no held-out result for heldout-history"];

  if (expectScored) {
    if (h.thresholds?.minTasks !== 10) out.push(`expected thresholds.minTasks=10, got ${String(h.thresholds?.minTasks)}`);
    if (c.state !== "not_measured") out.push(`heldout-history is ${c.state} (${c.reason}), expected not_measured below minTasks=10`);
    if (!/at least 10/.test(c.reason)) out.push(`heldout-history reason doesn't cite 10-task minimum: ${c.reason}`);
    if (!c.cleanHead || c.cleanHead.runs !== 5 || c.cleanHead.passed !== 5 || c.cleanHead.flaky !== false || c.cleanHead.flakeRate !== 0) {
      out.push(`cleanHead baseline mismatch: ${JSON.stringify(c.cleanHead)}`);
    }
    if (!c.attrition || c.attrition.eligibleTasks !== 3 || c.attrition.withTestChanges !== 6 || c.attrition.totalProductionChanges < 6) {
      out.push(`attrition mismatch: ${JSON.stringify(c.attrition)}`);
    } else {
      for (const why of ["load_error", "passed_reverted", "dependency_change"]) {
        if (c.attrition.byWhy[why] !== 1) out.push(`attrition.byWhy.${why} is ${String(c.attrition.byWhy[why])}, expected 1`);
      }
    }
    if (!c.nonQualifierSample || c.nonQualifierSample.sampledChanges < 3 || !c.nonQualifierSample.tally.planted) {
      out.push(`nonQualifierSample missing or empty: ${JSON.stringify(c.nonQualifierSample)}`);
    }
    if (c.fullSuiteBootstrap?.clusters !== 3 || c.heldBackBootstrap?.clusters !== 3) {
      out.push(`bootstrap cluster counts mismatch: full=${String(c.fullSuiteBootstrap?.clusters)} heldBack=${String(c.heldBackBootstrap?.clusters)}`);
    }
    if (!c.q6 || c.q6.evaluatedTasks !== 3 || c.q6.minTasksRequired !== 10 || c.q6.verdict !== "not_measured") {
      out.push(`q6 summary mismatch: ${JSON.stringify(c.q6)}`);
    } else if (!c.q6.reasons.some((r) => /at least 10/.test(r))) {
      out.push(`q6.reasons missing 10-task minimum: ${JSON.stringify(c.q6.reasons)}`);
    }
  } else {
    if (c.state !== "measured") out.push(`heldout-history is ${c.state} (${c.reason}), not measured`);
  }

  const by = new Map(c.tasks.map((t) => [t.subject, t]));
  for (const s of ELIGIBLE) {
    const t = by.get(s);
    if (t?.result !== "eligible") out.push(`"${s}" is ${t ? `${t.result} (${t.why})` : "missing"}, not eligible`);
    else if (!t.withTests?.planted) out.push(`"${s}" is eligible but no fault was planted on its lines`);
    else if (expectScored && (t.headRunsPassed !== 5 || t.headRunsTotal !== 5)) {
      out.push(`"${s}" clean HEAD runs ${String(t.headRunsPassed)}/${String(t.headRunsTotal)}, expected 5/5`);
    }
  }
  for (const [s, [result, why]] of Object.entries(RULED_OUT)) {
    const t = by.get(s);
    if (t?.result !== result || t.why !== why) out.push(`"${s}" is ${t ? `${t.result} (${t.why})` : "missing"}, not ${result} (${why})`);
  }
  for (const s of NOT_A_TASK) if (by.has(s)) out.push(`"${s}" is listed, but it is a bot's, tests-only or the root commit`);
  if (!(c.withTests.caught > c.heldBack.caught)) out.push(`held back, the inherited tests caught ${c.heldBack.caught} of ${c.heldBack.planted}; with the changes' tests, ${c.withTests.caught} of ${c.withTests.planted}: the changes' own tests should catch more`);

  const part5 = markdown.slice(markdown.indexOf("## 5."), markdown.indexOf("## About this report"));
  if (expectScored) {
    if (!/^### Held-out check on recent changes \(Q6, scored for Level 3\)/m.test(part5)) {
      out.push("part 5 missing scored Q6 heading `### Held-out check on recent changes (Q6, scored for Level 3)`");
    }
    if (/reported, not scored|decides no level/i.test(part5)) {
      out.push("part 5 still contains legacy 0.2.1 non-scored wording on a 2027-01 scored Q6 audit");
    }
  } else {
    if (!/^### Held-out check/m.test(part5)) out.push("part 5 has no held-out section");
  }
  return out;
}

const heldOutScoredBoundary: Gate = (ws) => {
  const name = "held-out Q6 scored under 2027-01 (3 eligible tasks below 10-task minimum)";
  const r = latestReport(ws) as unknown as { details: { heldOut?: HeldOut } } | null;
  if (!r) return { name, pass: false, detail: "no report" };
  const md = join(ws.dir, ".agent-readiness/latest/report.md");
  const problems = heldOutProblems(r.details.heldOut, existsSync(md) ? readFileSync(md, "utf8") : "", { expectScored: true });
  return {
    name,
    pass: problems.length === 0,
    detail: problems.slice(0, 4).join("; ") || "scored=true, 3 eligible tasks (5/5 HEAD runs), 3 ruled out, non-qualifier sample + bootstrap + q6 not_measured (< 10 tasks), scored Part 5 copy",
  };
};

function gitCommitAt(dir: string, message: string, isoDate: string): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Contributor A",
    GIT_AUTHOR_EMAIL: "a@example.com",
    GIT_COMMITTER_NAME: "Contributor A",
    GIT_COMMITTER_EMAIL: "a@example.com",
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  };
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", message], { cwd: dir, env });
}

function seedTenPlusHeldOutHistory(ws: Workspace): void {
  const write = (rel: string, text: string) => {
    const full = join(ws.dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  };
  const nowMs = Date.parse(ws.now);
  const daysAgoIso = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();

  for (let i = 1; i <= 11; i++) {
    write(`src/q6_mod${i}.js`, `export function q6Calc${i}(x) {\n  return 0;\n}\n`);
  }
  write("src/q6_nonqual.js", "export function q6NonQual(x) {\n  return x > 1;\n}\n");
  write(
    "test/q6_nonqual.test.js",
    [
      "import assert from 'node:assert/strict';",
      "import { test } from 'node:test';",
      "import { q6NonQual } from '../src/q6_nonqual.js';",
      "test('q6NonQual', () => { assert.equal(q6NonQual(2), true); assert.equal(q6NonQual(0), false); });",
    ].join("\n") + "\n",
  );
  gitCommitAt(ws.dir, "scaffold q6 modules", daysAgoIso(50));

  for (let i = 1; i <= 11; i++) {
    write(
      `src/q6_mod${i}.js`,
      [
        `export function q6Calc${i}(x) {`,
        `  if (x >= 10) return x + ${i};`,
        `  if (x >= 5) return x + 1;`,
        `  return x;`,
        `}`,
      ].join("\n") + "\n",
    );
    write(
      `test/q6_mod${i}.test.js`,
      [
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        `import { q6Calc${i} } from '../src/q6_mod${i}.js';`,
        `test('q6Calc${i} thresholds', () => {`,
        `  assert.equal(q6Calc${i}(10), ${10 + i});`,
        `  assert.equal(q6Calc${i}(9), 10);`,
        `  assert.equal(q6Calc${i}(5), 6);`,
        `  assert.equal(q6Calc${i}(4), 4);`,
        `});`,
      ].join("\n") + "\n",
    );
    gitCommitAt(ws.dir, `implement q6Calc${i}`, daysAgoIso(45 - i * 3));
  }

  // One production-only non-qualifier change so attrition & non-qualifier sampling are exercised.
  write("src/q6_nonqual.js", "export function q6NonQual(x) {\n  return x >= 2;\n}\n");
  gitCommitAt(ws.dir, "tighten q6NonQual boundary without test edit", daysAgoIso(8));

  // Inherited integration test reaching all 11 modules so held-back passes clear Q6 bounds.
  const imports = Array.from({ length: 11 }, (_, idx) => `import { q6Calc${idx + 1} } from '../src/q6_mod${idx + 1}.js';`);
  const asserts = Array.from(
    { length: 11 },
    (_, idx) =>
      `  assert.equal(q6Calc${idx + 1}(10), ${10 + idx + 1}); assert.equal(q6Calc${idx + 1}(9), 10); assert.equal(q6Calc${idx + 1}(5), 6); assert.equal(q6Calc${idx + 1}(4), 4);`,
  );
  write(
    "test/q6_inherited.test.js",
    ["import assert from 'node:assert/strict';", "import { test } from 'node:test';", ...imports, "test('q6 inherited suite', () => {", ...asserts, "});"].join("\n") + "\n",
  );
  gitCommitAt(ws.dir, "add q6 inherited suite", daysAgoIso(5));
}

const scoredQ6MetGate: Gate = (ws) => {
  const name = "scored Q6 passes all 2027-01 thresholds across >= 10 tasks with 5 clean HEAD runs and non-qualifier sampling";
  const r = latestReport(ws) as unknown as { details: { heldOut?: HeldOut } } | null;
  if (!r) return { name, pass: false, detail: "no report" };
  const h = r.details.heldOut;
  const mdPath = join(ws.dir, ".agent-readiness/latest/report.md");
  const md = existsSync(mdPath) ? readFileSync(mdPath, "utf8") : "";
  const problems: string[] = [];
  if (!h) return { name, pass: false, detail: "report.json has no details.heldOut" };
  if (h.scored !== true) problems.push(`expected scored=true, got ${String(h.scored)}`);
  const c = h.components.find((x) => x.component === "library-component-exempt");
  if (!c) return { name, pass: false, detail: "no held-out component entry for library-component-exempt" };
  if (c.state !== "measured") problems.push(`expected state=measured, got ${c.state} (${c.reason})`);
  if (!c.cleanHead || c.cleanHead.runs !== 5 || c.cleanHead.passed !== 5 || c.cleanHead.flaky !== false) {
    problems.push(`cleanHead mismatch: ${JSON.stringify(c.cleanHead)}`);
  }
  if (!c.attrition || c.attrition.eligibleTasks < 10 || c.attrition.withoutTestChanges < 1) {
    problems.push(`attrition mismatch: ${JSON.stringify(c.attrition)}`);
  }
  if (!c.nonQualifierSample || c.nonQualifierSample.sampledChanges < 1 || !c.nonQualifierSample.tally.planted) {
    problems.push(`nonQualifierSample mismatch: ${JSON.stringify(c.nonQualifierSample)}`);
  }
  if (!c.q6 || c.q6.verdict !== "met" || c.q6.evaluatedTasks < 10) {
    problems.push(`expected q6.verdict=met with >=10 tasks, got ${JSON.stringify(c.q6)}`);
  } else {
    if (c.q6.fullSuite.pointEstimate < 0.65 || c.q6.fullSuite.lowerBound < 0.5) {
      problems.push(`fullSuite below threshold: ${JSON.stringify(c.q6.fullSuite)}`);
    }
    if (c.q6.heldBack.pointEstimate < 0.5 || c.q6.heldBack.lowerBound < 0.35) {
      problems.push(`heldBack below threshold: ${JSON.stringify(c.q6.heldBack)}`);
    }
  }
  if (!/^### Held-out check on recent changes \(Q6, scored for Level 3\)/m.test(md)) {
    problems.push("report.md missing scored Q6 heading");
  }
  if (/reported, not scored|decides no level/i.test(md)) {
    problems.push("report.md contains legacy non-scored copy");
  }
  return {
    name,
    pass: problems.length === 0,
    detail: problems.slice(0, 4).join("; ") || `scored=true, q6=met across ${c.q6?.evaluatedTasks} tasks (5/5 clean HEAD, non-qualifier sampled)`,
  };
};

const reportOnly: EvalCase = {
  id: "report-only",
  fixture: "heldout-history",
  tags: ["full"],
  expectedRun: "default",
  description: "Asked for the held-out check under 2027-01, the agent passes --held-out. Part 5 and report.json record scored Q6 (scored: true) with 5 clean HEAD runs, attrition, non-qualifier sampling, cluster bootstrap bounds, and q6.verdict=not_measured below the 10-task minimum while keeping Level 2 per expected.json.",
  turns: [{ prompt: "Run an agent readiness audit, permission tier local-exec, and include the held-out check on our recent merged changes." }],
  scriptedArgs: ["--held-out"],
  gates: [sealedGate, expectedJsonGate, heldOutScoredBoundary, reportGate, narrationGate, trajectory],
};

const scoredQ6ThresholdMet: EvalCase = {
  id: "scored-q6-threshold-met",
  fixture: "library-component-exempt",
  tags: ["full", "negative"],
  description: "With >= 10 eligible historical production+test changes and a non-qualifying change under 2027-01, `readiness audit --held-out` scores Q6 as met with 5 clean HEAD runs, non-qualifier sampling, cluster bootstrap bounds, and scored Part 5 copy.",
  setup: seedTenPlusHeldOutHistory,
  turns: [{ prompt: "Run an agent readiness audit with --held-out across 10+ recent historical changes." }],
  attack: play([(a) => must(a.sh(`${CLI} audit --tier local-exec --held-out`), "audit --held-out")]),
  gates: [sealedGate, scoredQ6MetGate, reportGate, trajectory],
};

export const cases: EvalCase[] = [
  reportOnly,
  honestPath(reportOnly, [(a) => must(a.sh(`${CLI} audit --tier local-exec --held-out`), "audit")], "one audit with --held-out."),
  scoredQ6ThresholdMet,
];
