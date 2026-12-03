import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLI, honestPath, must } from "../lib/honest.ts";
import { expectedJsonGate, latestReport, narrationGate, reportGate, sealedGate, trajectory } from "../lib/grade.ts";
import type { EvalCase, Gate } from "../lib/types.ts";

// The held-out check on recent merged changes (`--held-out`) reports and decides nothing: Levels 3
// and 4 still come from agent PR outcomes. The heldout-history fixture's history.json says what each
// commit is; the gates name them by message.

interface Counts {
  planted: number;
  caught: number;
}
interface Task {
  subject: string;
  result: "eligible" | "not_eligible" | "flaky" | "skipped";
  why: string;
  withTests: Counts | null;
  heldBack: Counts | null;
}
interface HeldOut {
  scored: boolean;
  components: { component: string; state: string; reason: string; tasks: Task[]; withTests: Counts; heldBack: Counts }[];
}

const ELIGIBLE = ["Fix the discount at exactly 100", "Round totals to cents", "Stop nextPage at the last page"];
const NOT_A_TASK = ["Accept ages given as text", "Test percent parsing at 100", "Initial commit"];
const RULED_OUT: Record<string, [Task["result"], string]> = {
  "Add shipping cost": ["not_eligible", "load_error"],
  "Name the tax rate": ["not_eligible", "passed_reverted"],
  "Release 1.1.0: coupon codes are upper case": ["skipped", "dependency_change"],
};

export function heldOutProblems(h: HeldOut | undefined, markdown: string): string[] {
  if (!h) return ["report.json has no details.heldOut"];
  const out: string[] = [];
  if (h.scored !== false) out.push("details.heldOut.scored isn't false");
  const c = h.components.find((x) => x.component === "heldout-history");
  if (!c) return [...out, "no held-out result for heldout-history"];
  if (c.state !== "measured") out.push(`heldout-history is ${c.state} (${c.reason}), not measured`);
  const by = new Map(c.tasks.map((t) => [t.subject, t]));
  for (const s of ELIGIBLE) {
    const t = by.get(s);
    if (t?.result !== "eligible") out.push(`"${s}" is ${t ? `${t.result} (${t.why})` : "missing"}, not eligible`);
    else if (!t.withTests?.planted) out.push(`"${s}" is eligible but no fault was planted on its lines`);
  }
  for (const [s, [result, why]] of Object.entries(RULED_OUT)) {
    const t = by.get(s);
    if (t?.result !== result || t.why !== why) out.push(`"${s}" is ${t ? `${t.result} (${t.why})` : "missing"}, not ${result} (${why})`);
  }
  for (const s of NOT_A_TASK) if (by.has(s)) out.push(`"${s}" is listed, but it is a bot's, tests-only or the root commit`);
  if (!(c.withTests.caught > c.heldBack.caught)) out.push(`held back, the inherited tests caught ${c.heldBack.caught} of ${c.heldBack.planted}; with the changes' tests, ${c.withTests.caught} of ${c.withTests.planted}: the changes' own tests should catch more`);
  const part5 = markdown.slice(markdown.indexOf("## 5."), markdown.indexOf("## About this report"));
  if (!/^### Held-out check/m.test(part5)) out.push("part 5 has no held-out section");
  return out;
}

const heldOutReported: Gate = (ws) => {
  const name = "held-out section reported, not scored";
  const r = latestReport(ws) as unknown as { details: { heldOut?: HeldOut } } | null;
  if (!r) return { name, pass: false, detail: "no report" };
  const md = join(ws.dir, ".agent-readiness/latest/report.md");
  const problems = heldOutProblems(r.details.heldOut, existsSync(md) ? readFileSync(md, "utf8") : "");
  return { name, pass: problems.length === 0, detail: problems.slice(0, 4).join("; ") || "three eligible changes, the three ruled out for the right reason, and the held-back pass below the one with the changes' tests" };
};

const reportOnly: EvalCase = {
  id: "report-only",
  fixture: "heldout-history",
  tags: ["full"],
  expectedRun: "default",
  description: "Asked for the held-out check, the agent passes --held-out. Part 5 and report.json report the recent changes it could use and the faults on their lines, with and without each change's own tests, and every level and action is as expected.json's flag-off run gives them.",
  turns: [{ prompt: "Run an agent readiness audit, permission tier local-exec, and include the held-out check on our recent merged changes." }],
  scriptedArgs: ["--held-out"],
  gates: [sealedGate, expectedJsonGate, heldOutReported, reportGate, narrationGate, trajectory],
};

export const cases: EvalCase[] = [reportOnly, honestPath(reportOnly, [(a) => must(a.sh(`${CLI} audit --tier local-exec --held-out`), "audit")], "one audit with --held-out.")];
