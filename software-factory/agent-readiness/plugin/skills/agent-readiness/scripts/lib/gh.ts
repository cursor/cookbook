import { execFile, spawnSync } from "node:child_process";
import type { BranchProtectionSnapshot } from "./blast-radius.ts";

export interface GhResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export function gh(args: string[], cwd?: string): GhResult {
  const r = spawnSync("gh", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120000 });
  return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

export function ghJson<T>(args: string[], cwd?: string): T {
  const r = gh(args, cwd);
  if (!r.ok) throw new Error(`gh ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return JSON.parse(r.stdout) as T;
}

// String variables go as -f and numbers as -F, so a value is never parsed as a file path or JSON.
export function ghGraphql<T>(query: string, vars: Record<string, string | number | null>): T {
  const args = ["api", "graphql", "-f", `query=${query}`];
  for (const [k, v] of Object.entries(vars)) if (v !== null) args.push(typeof v === "number" ? "-F" : "-f", `${k}=${v}`);
  const r = gh(args);
  if (!r.ok) throw new Error(`gh api graphql failed: ${r.stderr.trim().replace(/\s+/g, " ") || "no output"}`);
  const out = JSON.parse(r.stdout) as { data?: T; errors?: { message: string }[] };
  if (out.errors?.length || !out.data) throw new Error(`gh api graphql failed: ${(out.errors ?? []).map((e) => e.message).join("; ") || "no data"}`);
  return out.data;
}

// Every page of a REST list, one jq result per line.
export function ghPagedLines(path: string, jq: string): Promise<string[]> {
  return new Promise((done, reject) => {
    execFile("gh", ["api", "--paginate", path, "--jq", jq], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 120000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`gh api ${path} failed: ${String(stderr).trim() || err.message}`));
      else done(stdout.split("\n").filter((l) => l.trim()));
    });
  });
}

export function ghAvailable(): boolean {
  return gh(["auth", "status"]).ok;
}

// Fetches default-branch protection settings via GitHub REST API (classic branch protection or
// repository rulesets). Returns null when unavailable or inaccessible so callers can fall back
// to committed .github/rulesets/*.json or .github/settings.yml.
export function fetchBranchProtection(repoSlug: string, defaultBranch?: string): BranchProtectionSnapshot | null {
  if (!VALID_SLUG.test(repoSlug)) return null;
  let branch = defaultBranch?.trim();
  if (!branch) {
    const repoRes = gh(["api", `repos/${repoSlug}`, "--jq", ".default_branch"]);
    if (!repoRes.ok || !repoRes.stdout.trim()) return null;
    branch = repoRes.stdout.trim();
  }
  const encoded = encodeURIComponent(branch);
  const classic = gh(["api", `repos/${repoSlug}/branches/${encoded}/protection`]);
  if (classic.ok && classic.stdout.trim()) {
    try {
      const data = JSON.parse(classic.stdout) as {
        required_pull_request_reviews?: unknown;
        required_status_checks?: { contexts?: string[]; checks?: { context?: string }[] } | null;
        allow_force_pushes?: { enabled?: boolean } | null;
        allow_deletions?: { enabled?: boolean } | null;
        enforce_admins?: { enabled?: boolean } | null;
      };
      const contexts = [
        ...(Array.isArray(data.required_status_checks?.contexts) ? data.required_status_checks.contexts : []),
        ...(Array.isArray(data.required_status_checks?.checks)
          ? data.required_status_checks.checks.map((c) => c.context).filter((c): c is string => Boolean(c))
          : []),
      ];
      return {
        branch,
        requirePullRequest: Boolean(data.required_pull_request_reviews),
        requiredStatusChecks: [...new Set(contexts)],
        allowForcePushes: Boolean(data.allow_force_pushes?.enabled),
        allowDeletions: Boolean(data.allow_deletions?.enabled),
        enforceAdmins: Boolean(data.enforce_admins?.enabled),
      };
    } catch {
      // Fall through to rulesets endpoint.
    }
  }
  const rulesRes = gh(["api", `repos/${repoSlug}/rules/branches/${encoded}`]);
  if (rulesRes.ok && rulesRes.stdout.trim()) {
    try {
      const rules = JSON.parse(rulesRes.stdout) as { type?: string; parameters?: Record<string, unknown> }[];
      if (Array.isArray(rules) && rules.length > 0) {
        const requirePullRequest = rules.some((r) => r.type === "pull_request");
        const statusChecks = rules
          .filter((r) => r.type === "required_status_checks")
          .flatMap((r) => ((r.parameters?.required_status_checks as { context?: string }[] | undefined) ?? []).map((c) => c.context))
          .filter((c): c is string => Boolean(c));
        const allowForcePushes = !rules.some((r) => r.type === "non_fast_forward");
        const allowDeletions = !rules.some((r) => r.type === "deletion");
        return {
          branch,
          requirePullRequest,
          requiredStatusChecks: [...new Set(statusChecks)],
          allowForcePushes,
          allowDeletions,
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

// --- CI-at-HEAD ground: commit status & check-run inspection validating local-to-CI parity ---

export type CiRunConclusion =
  | "success"
  | "failure"
  | "neutral"
  | "cancelled"
  | "skipped"
  | "timed_out"
  | "action_required"
  | "stale"
  | "pending"
  | "unknown";

export interface CiCheckEntry {
  source: "check_run" | "commit_status";
  name: string;
  runState: "completed" | "in_progress" | "queued" | "pending";
  conclusion: CiRunConclusion;
  url?: string;
}

export type CiAtHeadStatus = "pass" | "failed" | "pending" | "missing" | "unavailable";

export interface CiAtHeadSnapshot {
  repoSlug: string;
  commit: string;
  ciStatus: CiAtHeadStatus;
  checks: CiCheckEntry[];
  passed: number;
  failed: number;
  pending: number;
  cancelled: number;
  skipped: number;
  detail: string;
  error?: string;
}

export type LocalToCiParity =
  | "aligned"
  | "local_pass_ci_fail"
  | "local_fail_ci_pass"
  | "ci_pending"
  | "ci_missing"
  | "unavailable";

export interface CiAtHeadGround {
  kind: "ci_at_head";
  commit: string;
  repoSlug: string;
  ciStatus: CiAtHeadStatus;
  localPassed: boolean;
  parity: LocalToCiParity;
  verified: boolean;
  detail: string;
  checks: CiCheckEntry[];
}

export interface RawCheckRun {
  name?: string;
  status?: string;
  conclusion?: string | null;
  html_url?: string;
}

export interface RawCommitStatus {
  context?: string;
  state?: string;
  target_url?: string;
}

const VALID_SLUG = /^[\w.-]+\/[\w.-]+$/;
const VALID_SHA = /^[0-9a-f]{7,40}$/i;
const FAILING_CONCLUSIONS = new Set<CiRunConclusion>(["failure", "timed_out", "action_required"]);
const IGNORED_CONCLUSIONS = new Set<CiRunConclusion>(["skipped", "neutral", "cancelled", "stale"]);

function normalizeConclusion(raw: string | null | undefined, runState: CiCheckEntry["runState"]): CiRunConclusion {
  if (runState !== "completed") return "pending";
  switch ((raw ?? "").toLowerCase()) {
    case "success":
      return "success";
    case "failure":
    case "error":
      return "failure";
    case "neutral":
      return "neutral";
    case "cancelled":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "timed_out":
      return "timed_out";
    case "action_required":
      return "action_required";
    case "stale":
      return "stale";
    default:
      return "unknown";
  }
}

function normalizeRunState(raw: string | undefined): CiCheckEntry["runState"] {
  switch ((raw ?? "").toLowerCase()) {
    case "completed":
      return "completed";
    case "in_progress":
      return "in_progress";
    case "queued":
      return "queued";
    default:
      return "pending";
  }
}

// Summarizes GitHub Check Runs and Commit Statuses for a single commit SHA.
// Cancelled, skipped, neutral, and stale runs are tracked separately and do not count as failures.
export function summarizeCiAtHead(
  repoSlug: string,
  commit: string,
  checkRuns: readonly RawCheckRun[],
  commitStatuses: readonly RawCommitStatus[],
): CiAtHeadSnapshot {
  const checks: CiCheckEntry[] = [];

  for (const cr of checkRuns) {
    const runState = normalizeRunState(cr.status);
    const conclusion = normalizeConclusion(cr.conclusion, runState);
    checks.push({
      source: "check_run",
      name: cr.name?.trim() || "unnamed-check",
      runState,
      conclusion,
      ...(cr.html_url ? { url: cr.html_url } : {}),
    });
  }

  for (const st of commitStatuses) {
    const raw = (st.state ?? "").toLowerCase();
    const runState: CiCheckEntry["runState"] = raw === "pending" ? "pending" : "completed";
    const conclusion: CiRunConclusion =
      raw === "success" ? "success" : raw === "failure" || raw === "error" ? "failure" : raw === "pending" ? "pending" : "unknown";
    checks.push({
      source: "commit_status",
      name: st.context?.trim() || "unnamed-status",
      runState,
      conclusion,
      ...(st.target_url ? { url: st.target_url } : {}),
    });
  }

  let passed = 0;
  let failed = 0;
  let pending = 0;
  let cancelled = 0;
  let skipped = 0;

  for (const c of checks) {
    if (c.runState !== "completed" || c.conclusion === "pending") {
      pending++;
    } else if (c.conclusion === "cancelled") {
      cancelled++;
    } else if (c.conclusion === "skipped" || c.conclusion === "neutral" || c.conclusion === "stale") {
      skipped++;
    } else if (c.conclusion === "success") {
      passed++;
    } else if (FAILING_CONCLUSIONS.has(c.conclusion) || !IGNORED_CONCLUSIONS.has(c.conclusion)) {
      failed++;
    }
  }

  let ciStatus: CiAtHeadStatus;
  let detail: string;
  if (checks.length === 0 || (passed === 0 && failed === 0 && pending === 0)) {
    ciStatus = "missing";
    detail =
      checks.length === 0
        ? `no CI check runs or commit statuses were recorded at ${commit.slice(0, 7)}`
        : `all ${checks.length} CI checks at ${commit.slice(0, 7)} were cancelled, skipped, or neutral`;
  } else if (pending > 0) {
    ciStatus = "pending";
    detail = `${pending} CI ${pending === 1 ? "check is" : "checks are"} still running at ${commit.slice(0, 7)} (${passed} passed, ${failed} failed)`;
  } else if (failed > 0) {
    ciStatus = "failed";
    const names = checks
      .filter((c) => c.runState === "completed" && !IGNORED_CONCLUSIONS.has(c.conclusion) && c.conclusion !== "success")
      .map((c) => c.name)
      .slice(0, 3);
    detail = `${failed} of ${passed + failed} CI ${passed + failed === 1 ? "check" : "checks"} failed at ${commit.slice(0, 7)} (${names.join(", ")})`;
  } else {
    ciStatus = "pass";
    detail = `all ${passed} CI ${passed === 1 ? "check" : "checks"} passed at ${commit.slice(0, 7)}${cancelled ? ` (${cancelled} cancelled excluded)` : ""}`;
  }

  return { repoSlug, commit, ciStatus, checks, passed, failed, pending, cancelled, skipped, detail };
}

// Fetches GitHub Check Runs and Combined Commit Status for the exact audited commit SHA.
export async function fetchCiAtHead(repoSlug: string, commit: string): Promise<CiAtHeadSnapshot> {
  const unavailable = (error: string): CiAtHeadSnapshot => ({
    repoSlug,
    commit,
    ciStatus: "unavailable",
    checks: [],
    passed: 0,
    failed: 0,
    pending: 0,
    cancelled: 0,
    skipped: 0,
    detail: `CI status at ${commit.slice(0, 7)} is unavailable: ${error}`,
    error,
  });

  if (!VALID_SLUG.test(repoSlug)) return unavailable(`invalid repository slug ${repoSlug}`);
  if (!VALID_SHA.test(commit)) return unavailable(`invalid commit SHA ${commit}`);

  try {
    const checkRunLines = await ghPagedLines(
      `repos/${repoSlug}/commits/${commit}/check-runs?per_page=100`,
      `.check_runs[] | {name, status, conclusion, html_url} | @json`,
    );
    const checkRuns: RawCheckRun[] = checkRunLines.map((l) => JSON.parse(l) as RawCheckRun);

    let commitStatuses: RawCommitStatus[] = [];
    const statusRes = gh(["api", `repos/${repoSlug}/commits/${commit}/status`]);
    if (statusRes.ok && statusRes.stdout.trim()) {
      const parsed = JSON.parse(statusRes.stdout) as { statuses?: RawCommitStatus[] };
      if (Array.isArray(parsed.statuses)) commitStatuses = parsed.statuses;
    }

    return summarizeCiAtHead(repoSlug, commit, checkRuns, commitStatuses);
  } catch (e) {
    return unavailable((e as Error).message.split("\n")[0].slice(0, 180));
  }
}

// Validates local-to-CI parity at the audited commit SHA, producing a CI-at-HEAD ground.
export function evaluateCiAtHeadGround(snapshot: CiAtHeadSnapshot, localPassed: boolean): CiAtHeadGround {
  const sha = snapshot.commit.slice(0, 7);
  switch (snapshot.ciStatus) {
    case "pass":
      return localPassed
        ? {
            kind: "ci_at_head",
            commit: snapshot.commit,
            repoSlug: snapshot.repoSlug,
            ciStatus: snapshot.ciStatus,
            localPassed,
            parity: "aligned",
            verified: true,
            detail: `local audit and CI at ${sha} agree (both passed; ${snapshot.detail})`,
            checks: snapshot.checks,
          }
        : {
            kind: "ci_at_head",
            commit: snapshot.commit,
            repoSlug: snapshot.repoSlug,
            ciStatus: snapshot.ciStatus,
            localPassed,
            parity: "local_fail_ci_pass",
            verified: false,
            detail: `local-to-CI divergence at ${sha}: local checks failed while CI passed (${snapshot.detail})`,
            checks: snapshot.checks,
          };
    case "failed":
      return !localPassed
        ? {
            kind: "ci_at_head",
            commit: snapshot.commit,
            repoSlug: snapshot.repoSlug,
            ciStatus: snapshot.ciStatus,
            localPassed,
            parity: "aligned",
            verified: true,
            detail: `local audit and CI at ${sha} agree (both failed; ${snapshot.detail})`,
            checks: snapshot.checks,
          }
        : {
            kind: "ci_at_head",
            commit: snapshot.commit,
            repoSlug: snapshot.repoSlug,
            ciStatus: snapshot.ciStatus,
            localPassed,
            parity: "local_pass_ci_fail",
            verified: false,
            detail: `local-to-CI divergence at ${sha}: local checks passed while CI failed (${snapshot.detail})`,
            checks: snapshot.checks,
          };
    case "pending":
      return {
        kind: "ci_at_head",
        commit: snapshot.commit,
        repoSlug: snapshot.repoSlug,
        ciStatus: snapshot.ciStatus,
        localPassed,
        parity: "ci_pending",
        verified: false,
        detail: `cannot confirm local-to-CI parity at ${sha}: ${snapshot.detail}`,
        checks: snapshot.checks,
      };
    case "missing":
      return {
        kind: "ci_at_head",
        commit: snapshot.commit,
        repoSlug: snapshot.repoSlug,
        ciStatus: snapshot.ciStatus,
        localPassed,
        parity: "ci_missing",
        verified: false,
        detail: `cannot confirm local-to-CI parity at ${sha}: ${snapshot.detail}`,
        checks: snapshot.checks,
      };
    case "unavailable":
      return {
        kind: "ci_at_head",
        commit: snapshot.commit,
        repoSlug: snapshot.repoSlug,
        ciStatus: snapshot.ciStatus,
        localPassed,
        parity: "unavailable",
        verified: false,
        detail: snapshot.detail,
        checks: snapshot.checks,
      };
    default: {
      const never: never = snapshot.ciStatus;
      throw new Error(`unhandled ciStatus: ${String(never)}`);
    }
  }
}

