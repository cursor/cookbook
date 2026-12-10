import { attributes, attributionOf } from "./attribute.ts";
import { PYTHON_MISSING_MODULE, missingModuleName } from "./diagnose.ts";
import { isPythonCommand } from "./languages/python.ts";
import { isRubyTestCommand } from "./languages/ruby.ts";
import type { Rubric } from "./rubric.ts";
import { provingPlace, strengthRank } from "./rubric.ts";
import type { AuditServiceCheckRecord, Evidence } from "./types.ts";

// One verdict per result. Scoring, the model, the explanations, the roadmap, the recheck and the CLI
// read a row's verdict from here, never its raw result, so a step that is blocked or undetermined
// can't read as failed in one place and as blocked in another.
export type Verdict = "pass" | "repo_fault" | "blocked" | "undetermined" | "not_run" | "inconclusive";

export interface Judgement {
  verdict: Verdict;
  reason: string;
}

// A reason that starts with this is a condition the audit couldn't decide, and says what would.
export const UNDETERMINED = "undetermined: ";

// A host fallback runs on whatever this machine has installed. A missing tool there is an
// environment limit: only a clean container from the repo's own setup can show a repo defect.
export function hostToolMissing(ev: Evidence): boolean {
  return ev.result === "fail" && ev.where !== "container" && ev.where !== "static" && ev.diagnosis?.cause === "missing_tool";
}

function isOwnModuleEvidence(ev: Evidence, mod: string): boolean {
  if (/^(?:\/work\/|\.\.?\/)/.test(mod)) return true;
  return Boolean(ev.attribution?.grounds?.some((g) => g.kind === "faithful_run" && g.signature.startsWith("a file of the repo's own that is missing:")));
}

// Outside a container, a missing third-party Python module is a limit of this machine's Python
// environment rather than a repo defect.
export function hostPythonModuleMissing(ev: Evidence): string | null {
  if (ev.result === "pass" || ev.result === "not_run") return null;
  if (ev.where === "container" || ev.where === "static") return null;
  const mod = missingModuleName(ev.diagnosis);
  if (!mod || isOwnModuleEvidence(ev, mod)) return null;
  if (!isPythonCommand(ev.command) && !PYTHON_MISSING_MODULE.test(`${ev.summary}\n${ev.outputTail ?? ""}`)) return null;
  return `Python module ${mod} is not installed on this machine`;
}

export function blockedBy(ev: Evidence): string | null {
  if (ev.blocked) return ev.blocked;
  if (hostToolMissing(ev)) return `${ev.diagnosis!.detail} on this machine`;
  return hostPythonModuleMissing(ev);
}

function needsContainer(rubric: Rubric, check: string): boolean {
  return rubric.checks.find((x) => x.id === check)?.minStrengthForPass === "clean_replay";
}

function isLevel1Check(rubric: Rubric, check: string): boolean {
  return rubric.level1.some((c) => rubric.conditions[c]?.check === check);
}

// Whether a pass of this row would fall short of what the check asks.
export function belowProof(rubric: Rubric, ev: Evidence, check = ev.checkId): boolean {
  const min = rubric.checks.find((c) => c.id === check)?.minStrengthForPass ?? "executed";
  return strengthRank(rubric, ev.strength) < strengthRank(rubric, min);
}

// From 2026-12-beta a failure is the repo's only where a pass would have proved the check: a place
// that can't prove a pass can't prove a failure either, unless an experiment there showed it.
function placeFailure(rubric: Rubric, ev: Evidence, check: string): Judgement {
  if (needsContainer(rubric, check) && ev.where === "disposable_vm") return { verdict: "blocked", reason: `${ev.summary} on a disposable VM, which this audit's rubric doesn't count as proof either way; Level 1 needs a clean container` };
  if (needsContainer(rubric, check)) return { verdict: "blocked", reason: `${ev.summary} in host mode, on this machine with what it has installed, which isn't a sandbox: a failure there shows a repo defect no more than a pass would show it works; Level 1 needs ${provingPlace(rubric)}` };
  return { verdict: "undetermined", reason: `${UNDETERMINED}${ev.summary}, but only ${rubric.strengthLabels[ev.strength]}, which can't show the repo's fault` };
}

// check: the check the row is scored for, when that isn't the row's own.
export function judge(ev: Evidence, rubric: Rubric, check = ev.checkId): Judgement {
  const blocked = blockedBy(ev);
  if (blocked) {
    if (ev.where === "container") return { verdict: "blocked", reason: `${blocked}, a limit of the audit's environment rather than a repo defect` };
    // Where to go instead is worth saying only for a check Level 1 rests on, run somewhere that
    // can't prove it: a disposable VM the rubric counts already is such a place, and a planted-fault
    // or service check isn't settled by moving.
    const proves = ev.where === "disposable_vm" && provingPlace(rubric).includes("disposable VM");
    const move = needsContainer(rubric, check) && isLevel1Check(rubric, check) && !proves ? `; Level 1 needs ${provingPlace(rubric)}` : "";
    return { verdict: "blocked", reason: `${blocked}, an environment limit rather than a repo defect${move}` };
  }
  if (ev.result === "blocked") return { verdict: "blocked", reason: ev.summary };
  if (ev.result === "inconclusive") return { verdict: "inconclusive", reason: ev.summary };
  if (ev.result === "not_run") {
    if (ev.exempt) return { verdict: "pass", reason: ev.summary };
    return { verdict: "not_run", reason: ev.summary };
  }
  if (ev.result === "pass") {
    const repoWideExclusion = ev.component === "*" && ev.summary.includes("; every failure is in ");
    if (ev.timedOut && !repoWideExclusion) {
      const reason = "the command timed out and cannot be recorded as passing";
      if (attributes(rubric) && belowProof(rubric, ev, check)) return placeFailure(rubric, { ...ev, summary: reason }, check);
      return { verdict: "repo_fault", reason };
    }
    if (typeof ev.exitCode === "number" && ev.exitCode !== 0 && !repoWideExclusion) {
      const reason = `the command exited ${ev.exitCode} and cannot be recorded as passing`;
      if (attributes(rubric) && belowProof(rubric, ev, check)) return placeFailure(rubric, { ...ev, summary: reason }, check);
      return { verdict: "repo_fault", reason };
    }
    if (ev.kind === "test" && ev.tests !== undefined && ev.tests !== "unread") {
      if (ev.tests.failed > 0 && !repoWideExclusion) {
        const failed = `the test command exited ${ev.exitCode ?? 0}, but its output reported ${ev.tests.failed} failed ${ev.tests.failed === 1 ? "test" : "tests"}`;
        if (attributes(rubric) && belowProof(rubric, ev, check)) return placeFailure(rubric, { ...ev, summary: failed }, check);
        return { verdict: "repo_fault", reason: failed };
      }
      if (attributes(rubric) && ev.tests.total === 0) {
        return { verdict: "undetermined", reason: `${UNDETERMINED}the test command ran no tests` };
      }
      if (attributes(rubric) && ev.tests.total > 0 && ev.tests.passed === 0) {
        return { verdict: "undetermined", reason: `${UNDETERMINED}no test passed (every test was skipped)` };
      }
    }
    if (attributes(rubric) && ev.kind === "test" && ev.tests === "unread" && (isRubyTestCommand(ev.command) || ev.image?.startsWith("ruby:"))) {
      return { verdict: "undetermined", reason: `${UNDETERMINED}the test command's executed test count couldn't be read, so a non-zero passing suite isn't proven` };
    }
    if (attributes(rubric)) {
      const a = attributionOf(ev);
      if (a?.verdict === "environment") return { verdict: "blocked", reason: `${a.detail}, a limit of the audit's environment rather than a repo defect` };
      if (a?.verdict === "undetermined") return { verdict: "undetermined", reason: `${UNDETERMINED}${a.detail}` };
    }
    return { verdict: "pass", reason: ev.summary };
  }
  if (!attributes(rubric)) return { verdict: "repo_fault", reason: ev.summary };
  const a = attributionOf(ev);
  if (a?.verdict === "environment") return { verdict: "blocked", reason: `${a.detail}, a limit of the audit's environment rather than a repo defect` };
  if (a?.verdict === "undetermined") return { verdict: "undetermined", reason: `${UNDETERMINED}${a.detail}` };
  if (a?.basis !== "experiment" && a?.basis !== "static" && belowProof(rubric, ev, check)) return placeFailure(rubric, ev, check);
  return { verdict: "repo_fault", reason: ev.summary };
}

export function verdictOf(ev: Evidence, rubric: Rubric, check = ev.checkId): Verdict {
  return judge(ev, rubric, check).verdict;
}

// Single-owner verdict mapping for structured service & API checks (`service.*`, `api.*`).
export function judgeServiceCheck(report: Pick<AuditServiceCheckRecord, "outcome" | "summary" | "blockedReason">): Judgement {
  switch (report.outcome) {
    case "pass":
    case "exempt":
      return { verdict: "pass", reason: report.summary };
    case "not_met":
      return { verdict: "repo_fault", reason: report.summary };
    case "blocked":
      return { verdict: "blocked", reason: report.blockedReason ? `${report.blockedReason}: ${report.summary}` : report.summary };
    case "undetermined":
      return { verdict: "undetermined", reason: `${UNDETERMINED}${report.summary}` };
    default: {
      const never: never = report.outcome;
      throw new Error(`unknown service check outcome ${String(never)}`);
    }
  }
}

// The word a row's verdict reads as in every place the report, the CLI and the recheck show it. A
// repo fault keeps "fail", the word the released reports use.
export const VERDICT_WORD: Record<Verdict, string> = { pass: "pass", repo_fault: "fail", blocked: "blocked", undetermined: "undetermined", not_run: "not run", inconclusive: "inconclusive" };

// The same word as report.json's evidence log and the recheck record store it.
export const RECORD_WORD: Record<Verdict, string> = { pass: "pass", repo_fault: "fail", blocked: "blocked", undetermined: "undetermined", not_run: "not_run", inconclusive: "inconclusive" };

export function verdictWord(ev: Evidence, rubric: Rubric): string {
  return VERDICT_WORD[verdictOf(ev, rubric)];
}

// Counts of rows by verdict. failed counts repo faults only.
export interface VerdictCounts {
  passed: number;
  failed: number;
  blocked: number;
  undetermined: number;
  notRun: number;
}

export function countVerdicts(evs: Evidence[], rubric: Rubric): VerdictCounts {
  const out: VerdictCounts = { passed: 0, failed: 0, blocked: 0, undetermined: 0, notRun: 0 };
  for (const e of evs) {
    const v = verdictOf(e, rubric);
    switch (v) {
      case "pass":
        out.passed++;
        break;
      case "repo_fault":
        out.failed++;
        break;
      case "blocked":
        out.blocked++;
        break;
      case "undetermined":
      case "inconclusive":
        out.undetermined++;
        break;
      case "not_run":
        out.notRun++;
        break;
      default: {
        const never: never = v;
        throw new Error(`unknown verdict ${String(never)}`);
      }
    }
  }
  return out;
}
