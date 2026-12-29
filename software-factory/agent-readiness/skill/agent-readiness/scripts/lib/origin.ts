import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { BranchProtectionSnapshot } from "./blast-radius.ts";
import { ghAvailable, summarizeCiAtHead } from "./gh.ts";
import type { CiAtHeadSnapshot, RawCheckRun } from "./gh.ts";
import { classifyFirstCheckRuns, isAgentPr, matchReverts } from "./outcomes.ts";
import type { ExtendedPrRecord, Filter } from "./outcomes.ts";
import { addDays, git, today } from "./util.ts";

// Origin forge integration using ONLY first-class `origin` CLI subcommands
// (`origin repo view`, `origin pr list`, `origin pr view`, `origin pr checks`,
// `origin ruleset list`, `origin auth status`). Avoids `origin api`, which may
// not be available across all CLI authentication modes.

export interface OriginCmdResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  notInstalled: boolean;
}

export type OriginMirrorStatus = "no-mirror" | "outbound" | "inbound" | `transitioning-${string}` | string;

export interface OriginRepoInfo {
  org: string;
  name: string;
  defaultBranch: string;
  mirrorStatus: OriginMirrorStatus;
  visibility?: string;
  cloneUrl?: string;
}

export type OriginRepoViewResult =
  | { ok: true; repo: OriginRepoInfo }
  | { ok: false; reason: "not_installed" | "not_authenticated" | "not_found" | "network" | "error"; detail: string };

export interface ForgeDetection {
  forge: "origin" | "github";
  slug: string | null;
  defaultBranch: string | null;
  mirrorStatus: OriginMirrorStatus | null;
  authenticated: boolean;
  error?: string;
}

export interface OriginActor {
  id?: string;
  kind?: "user" | "service_account" | "app" | string;
  displayName?: string;
  avatarUrl?: string;
}

export interface OriginReview {
  id?: string;
  changeId?: string;
  versionId?: string;
  versionNumber?: number;
  author?: OriginActor | null;
  verdict?: "approve" | "request_changes" | "comment" | string;
  body?: string;
  createdAt?: string | null;
  submittedAt?: string | null;
  dismissal?: unknown;
}

export interface OriginPrFile {
  path: string;
  oldPath?: string | null;
  changeKind?: string;
  isBinary?: boolean;
  additions?: number;
  deletions?: number;
}

export interface OriginCheckRun {
  id?: string;
  name?: string;
  headSha?: string;
  description?: string | null;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
  startedAt?: string | null;
  completedAt?: string | null;
  startedAtUnixMs?: string | number | null;
  completedAtUnixMs?: string | number | null;
  group?: { id?: string; name?: string; detailsUrl?: string | null } | null;
}

export interface OriginCiState {
  checkRunGroups?: {
    id?: string;
    name?: string;
    checkRuns?: OriginCheckRun[];
  }[];
}

export interface OriginPrCommit {
  sha?: string;
  oid?: string;
  message?: string;
}

export interface OriginPrJson {
  id?: string;
  number: number;
  title?: string;
  description?: string | null;
  body?: string | null;
  headRef?: string;
  headRefName?: string;
  baseRef?: string;
  baseRefName?: string;
  author?: OriginActor | null;
  mergedBy?: OriginActor | null;
  status?: string;
  state?: string;
  isDraft?: boolean;
  createdAt: string;
  updatedAt?: string | null;
  mergedAt?: string | null;
  closedAt?: string | null;
  mergeCommitSha?: string | null;
  additions?: number;
  deletions?: number;
  changedFiles?: number;
  headSha?: string | null;
  baseSha?: string | null;
  url?: string;
  labels?: (string | { name?: string })[];
  reviews?: OriginReview[];
  latestReviews?: OriginReview[];
  reviewDecision?: string | null;
  commits?: OriginPrCommit[];
  files?: OriginPrFile[];
  ciState?: OriginCiState | null;
}

export interface OriginRulesetRule {
  id?: string;
  ruleType: string;
  parameters?: {
    requiredApprovingReviewCount?: number;
    requireCodeOwnerReview?: boolean;
    agenticReview?: boolean;
    requiredChecks?: { name?: string; actorId?: string; groupKey?: string; actorKind?: string }[];
  };
}

export interface OriginRuleset {
  id?: string;
  name?: string;
  description?: string;
  enforcement: string;
  kind: string;
  includedRefNames?: string[];
  excludedRefNames?: string[];
  rules?: OriginRulesetRule[];
  bypassActors?: unknown[];
}

export const ORIGIN_AUTH_HINT = "origin CLI isn't authenticated — run `origin auth login` or pass --input with a recorded PR file";

const VALID_SHA = /^[0-9a-f]{7,40}$/i;
const NETWORK_ERR_RE = /\b(ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|network|timed out|timeout|unable to connect|dial tcp|certificate)\b/i;

export function parseRemoteSlug(rawUrl: string | null | undefined): { host: string; slug: string } | null {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed) return null;
  let normalized = trimmed;
  // Convert SCP-style `git@host:org/repo.git` to an HTTPS URL for URL parsing without logging creds.
  const scp = normalized.match(/^(?:[^@\s/]+@)?([A-Za-z0-9.-]+):([^\s]+)$/);
  if (scp && !normalized.includes("://")) {
    normalized = `https://${scp[1]}/${scp[2].replace(/^\/+/, "")}`;
  }
  try {
    const u = new URL(normalized);
    const host = u.hostname.toLowerCase();
    if (!host) return null;
    const parts = u.pathname
      .replace(/^\/+/, "")
      .replace(/\/+$/, "")
      .replace(/\.git$/i, "")
      .split("/")
      .filter(Boolean);
    // Strip optional leading `/git/` prefix used by Origin HTTPS clones.
    if (parts[0] === "git" && parts.length >= 3) parts.shift();
    if (parts.length < 2) return null;
    return { host, slug: `${parts[0]}/${parts[1]}` };
  } catch {
    return null;
  }
}

export function isOriginRemoteHost(host: string, configuredEndpointHost?: string | null): boolean {
  const h = host.toLowerCase();
  if (h.startsWith("origin.")) return true;
  if (configuredEndpointHost && h === configuredEndpointHost.toLowerCase()) return true;
  return false;
}

const ORIGIN_LOCAL_FILE_RE = /(?:^|\/)(?:origin\.ci\.ts|ORIGIN_CODEOWNERS)$/;

export function detectLocalForge(
  repo: string,
  opts: { remoteUrl?: string | null; files?: readonly string[]; ciFiles?: readonly string[] } = {},
): "origin" | "github" {
  const remoteUrl =
    opts.remoteUrl !== undefined
      ? opts.remoteUrl
      : (() => {
          const r = git(["config", "--get", "remote.origin.url"], repo);
          return r.ok ? r.stdout.trim() : null;
        })();
  const parsedRemote = parseRemoteSlug(remoteUrl);
  if (parsedRemote && isOriginRemoteHost(parsedRemote.host)) return "origin";

  if (opts.ciFiles !== undefined || opts.files !== undefined) {
    for (const f of [...(opts.ciFiles ?? []), ...(opts.files ?? [])]) {
      if (ORIGIN_LOCAL_FILE_RE.test(f)) return "origin";
    }
  } else if (existsSync(join(repo, "origin.ci.ts")) || existsSync(join(repo, "ORIGIN_CODEOWNERS"))) {
    return "origin";
  }

  if (opts.remoteUrl === undefined && !remoteUrl) {
    const allRemotes = git(["config", "--get-regexp", "^remote\\..*\\.url$"], repo);
    if (allRemotes.ok && allRemotes.stdout.trim()) {
      for (const line of allRemotes.stdout.trim().split("\n")) {
        const url = line.replace(/^\S+\s+/, "").trim();
        const parsed = parseRemoteSlug(url);
        if (parsed && isOriginRemoteHost(parsed.host)) return "origin";
      }
    }
  }

  return "github";
}

export function scanExternalSystemsHint(agentWork: string, forge: "origin" | "github"): string {
  switch (forge) {
    case "origin":
      return `Agent work in the history (${agentWork}). Offer --tier external-systems so the report can measure agent PRs against other PRs; it reads pull requests through the origin CLI.`;
    case "github":
      return `Agent work in the history (${agentWork}). Offer --tier external-systems so the report can measure agent PRs against other PRs; it reads pull requests through gh.`;
    default: {
      const _never: never = forge;
      throw new Error(`unhandled forge: ${String(_never)}`);
    }
  }
}

export function originCmd(args: string[], cwd?: string, timeoutMs = 120000): OriginCmdResult {
  const r = spawnSync("origin", args, { cwd, encoding: "utf8", maxBuffer: 128 * 1024 * 1024, timeout: timeoutMs });
  const errCode = r.error ? (r.error as NodeJS.ErrnoException).code : undefined;
  const notInstalled = errCode === "ENOENT";
  const timedOut = errCode === "ETIMEDOUT";
  const overflowed = errCode === "ENOBUFS";
  const stderr =
    r.stderr ||
    (timedOut
      ? "origin command timed out (ETIMEDOUT)"
      : overflowed
        ? "origin output exceeded maxBuffer (ENOBUFS)"
        : (r.error?.message ?? ""));
  return {
    ok: !notInstalled && !timedOut && !overflowed && r.status === 0,
    exitCode: r.status,
    stdout: r.stdout ?? "",
    stderr,
    notInstalled,
  };
}

export function originCmdAsync(args: string[], cwd?: string, timeoutMs = 15000): Promise<OriginCmdResult> {
  return new Promise((resolve) => {
    execFile(
      "origin",
      args,
      { cwd, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, exitCode: 0, stdout: stdout ?? "", stderr: stderr ?? "", notInstalled: false });
          return;
        }
        const e = err as NodeJS.ErrnoException & { code?: string | number; killed?: boolean };
        const codeStr = typeof e.code === "string" ? e.code : undefined;
        const notInstalled = codeStr === "ENOENT";
        const timedOut = codeStr === "ETIMEDOUT" || Boolean(e.killed);
        const overflowed = codeStr === "ENOBUFS" || codeStr === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
        const exitCode = typeof e.code === "number" ? e.code : null;
        const errText =
          stderr ||
          (timedOut
            ? "origin command timed out (ETIMEDOUT)"
            : overflowed
              ? "origin output exceeded maxBuffer (ENOBUFS)"
              : (e.message ?? ""));
        resolve({
          ok: false,
          exitCode,
          stdout: stdout ?? "",
          stderr: errText,
          notInstalled,
        });
      },
    );
  });
}

export function originInstalled(): boolean {
  return originCmd(["--version"], undefined, 10000).ok;
}

export function parseOriginAuthStatus(res: Pick<OriginCmdResult, "ok" | "stdout" | "stderr" | "notInstalled">): {
  authenticated: boolean;
  endpointHost: string | null;
  detail: string;
} {
  if (res.notInstalled) return { authenticated: false, endpointHost: null, detail: "origin CLI is not installed" };
  const combined = `${res.stdout}\n${res.stderr}`;
  const endpointMatch = res.stdout.match(/^\s*Endpoint:\s*(https?:\/\/\S+)/im);
  let endpointHost: string | null = null;
  if (endpointMatch) {
    try {
      endpointHost = new URL(endpointMatch[1]).hostname.toLowerCase();
    } catch {
      endpointHost = null;
    }
  }
  if (res.ok && (/Token:\s*valid/i.test(res.stdout) || !/Not authenticated/i.test(combined))) {
    return { authenticated: true, endpointHost, detail: "authenticated" };
  }
  if (/Not authenticated/i.test(combined)) {
    return { authenticated: false, endpointHost, detail: ORIGIN_AUTH_HINT };
  }
  return { authenticated: false, endpointHost, detail: (res.stderr || res.stdout).trim().split("\n")[0] || ORIGIN_AUTH_HINT };
}

export function originAuthStatus(cwd?: string): { authenticated: boolean; endpointHost: string | null; detail: string } {
  return parseOriginAuthStatus(originCmd(["auth", "status"], cwd, 15000));
}

export function parseOriginRepoViewResult(res: Pick<OriginCmdResult, "ok" | "stdout" | "stderr" | "notInstalled">): OriginRepoViewResult {
  if (res.notInstalled) return { ok: false, reason: "not_installed", detail: "origin CLI is not installed" };
  const combined = `${res.stderr}\n${res.stdout}`;
  if (!res.ok) {
    if (/Not authenticated/i.test(combined)) return { ok: false, reason: "not_authenticated", detail: ORIGIN_AUTH_HINT };
    if (/was not found on Origin|not an Origin repository|Repository .* not found/i.test(combined)) {
      return { ok: false, reason: "not_found", detail: combined.trim().split("\n")[0] || "repository not found on Origin" };
    }
    if (NETWORK_ERR_RE.test(combined)) {
      return { ok: false, reason: "network", detail: combined.trim().split("\n")[0] || "Origin network error" };
    }
    return { ok: false, reason: "error", detail: combined.trim().split("\n")[0] || "origin repo view failed" };
  }
  try {
    const parsed = JSON.parse(res.stdout) as Partial<OriginRepoInfo>;
    if (!parsed || typeof parsed.org !== "string" || typeof parsed.name !== "string") {
      return { ok: false, reason: "error", detail: "origin repo view returned invalid JSON" };
    }
    return {
      ok: true,
      repo: {
        org: parsed.org,
        name: parsed.name,
        defaultBranch: typeof parsed.defaultBranch === "string" && parsed.defaultBranch ? parsed.defaultBranch : "main",
        mirrorStatus: typeof parsed.mirrorStatus === "string" ? parsed.mirrorStatus : "no-mirror",
        ...(typeof parsed.visibility === "string" ? { visibility: parsed.visibility } : {}),
        ...(typeof parsed.cloneUrl === "string" ? { cloneUrl: parsed.cloneUrl } : {}),
      },
    };
  } catch {
    return { ok: false, reason: "error", detail: "origin repo view returned unparseable JSON" };
  }
}

export function originRepoView(cwd: string): OriginRepoViewResult {
  const res = originCmd(["repo", "view", "--json", "org,name,defaultBranch,mirrorStatus,visibility,cloneUrl"], cwd, 30000);
  return parseOriginRepoViewResult(res);
}

export function isOriginSourceOfTruth(mirrorStatus: OriginMirrorStatus): boolean {
  return mirrorStatus === "no-mirror" || mirrorStatus === "outbound";
}

export function isGithubMirrorSourceOfTruth(mirrorStatus: OriginMirrorStatus): boolean {
  return mirrorStatus === "inbound" || mirrorStatus.startsWith("transitioning-");
}

export interface DetectForgeOptions {
  remoteUrl?: string | null;
  configuredEndpointHost?: string | null;
  repoView?: () => OriginRepoViewResult;
  authStatus?: () => { authenticated: boolean; endpointHost: string | null; detail: string };
  ghAuth?: () => boolean;
}

export function detectForge(repo: string, opts: DetectForgeOptions = {}): ForgeDetection {
  const remoteUrl =
    opts.remoteUrl !== undefined
      ? opts.remoteUrl
      : (() => {
          const r = git(["config", "--get", "remote.origin.url"], repo);
          return r.ok ? r.stdout.trim() : null;
        })();
  const parsedRemote = parseRemoteSlug(remoteUrl);
  let configuredEndpointHost = opts.configuredEndpointHost ?? null;
  let originCandidate = parsedRemote ? isOriginRemoteHost(parsedRemote.host, configuredEndpointHost) : false;
  let authProbed = false;

  const resolveOriginCandidate = (): boolean => {
    if (originCandidate || !parsedRemote || authProbed || opts.configuredEndpointHost !== undefined) {
      return originCandidate;
    }
    authProbed = true;
    const status = opts.authStatus ? opts.authStatus() : originAuthStatus(repo);
    if (status.endpointHost) {
      configuredEndpointHost = status.endpointHost;
      originCandidate = isOriginRemoteHost(parsedRemote.host, configuredEndpointHost);
    }
    return originCandidate;
  };

  const view = opts.repoView ? opts.repoView() : originRepoView(repo);
  if (view.ok) {
    const slug = `${view.repo.org}/${view.repo.name}`;
    if (isOriginSourceOfTruth(view.repo.mirrorStatus)) {
      return {
        forge: "origin",
        slug,
        defaultBranch: view.repo.defaultBranch,
        mirrorStatus: view.repo.mirrorStatus,
        authenticated: true,
      };
    }
    if (isGithubMirrorSourceOfTruth(view.repo.mirrorStatus)) {
      const hasGh = opts.ghAuth ? opts.ghAuth() : ghAvailable();
      return {
        forge: "github",
        slug,
        defaultBranch: view.repo.defaultBranch,
        mirrorStatus: view.repo.mirrorStatus,
        authenticated: hasGh,
      };
    }
    // Unknown mirrorStatus: avoid blindly routing non-Origin remotes to Origin.
    if (resolveOriginCandidate()) {
      return {
        forge: "origin",
        slug,
        defaultBranch: view.repo.defaultBranch,
        mirrorStatus: view.repo.mirrorStatus,
        authenticated: true,
      };
    }
    const hasGh = opts.ghAuth ? opts.ghAuth() : ghAvailable();
    return {
      forge: "github",
      slug,
      defaultBranch: view.repo.defaultBranch,
      mirrorStatus: view.repo.mirrorStatus,
      authenticated: hasGh,
    };
  }

  const hasGh = opts.ghAuth ? opts.ghAuth() : ghAvailable();
  switch (view.reason) {
    case "not_authenticated":
      if (resolveOriginCandidate()) {
        return {
          forge: "origin",
          slug: parsedRemote?.slug ?? null,
          defaultBranch: null,
          mirrorStatus: null,
          authenticated: false,
          error: ORIGIN_AUTH_HINT,
        };
      }
      return {
        forge: "github",
        slug: parsedRemote?.slug ?? null,
        defaultBranch: null,
        mirrorStatus: null,
        authenticated: hasGh,
      };
    case "not_installed":
    case "not_found":
      return {
        forge: "github",
        slug: parsedRemote?.slug ?? null,
        defaultBranch: null,
        mirrorStatus: null,
        authenticated: hasGh,
      };
    case "network":
    case "error":
      if (resolveOriginCandidate()) {
        return {
          forge: "origin",
          slug: parsedRemote?.slug ?? null,
          defaultBranch: null,
          mirrorStatus: null,
          authenticated: false,
          error: view.detail,
        };
      }
      return {
        forge: "github",
        slug: parsedRemote?.slug ?? null,
        defaultBranch: null,
        mirrorStatus: null,
        authenticated: hasGh,
      };
    default: {
      const _never: never = view.reason;
      throw new Error(`unhandled OriginRepoViewResult reason: ${String(_never)}`);
    }
  }
}

// ---------------------------------------------------------------------------
// Origin Rulesets -> BranchProtectionSnapshot
// ---------------------------------------------------------------------------

function refGlobToRegex(pattern: string): RegExp {
  let re = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*" && pattern[i + 1] === "*") {
      re += ".*";
      i++;
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`${re}$`);
}

function refPatternMatchesBranch(pattern: string, defaultBranch: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (p === "~DEFAULT_BRANCH" || p === "~ALL") return true;
  const fullRef = `refs/heads/${defaultBranch}`;
  if (p === defaultBranch || p === fullRef) return true;
  if (p.includes("*") || p.includes("?")) {
    const target = p.startsWith("refs/") ? fullRef : defaultBranch;
    return refGlobToRegex(p).test(target);
  }
  return false;
}

export function parseOriginRulesets(rulesets: readonly OriginRuleset[], defaultBranch: string): BranchProtectionSnapshot | null {
  const branch = defaultBranch.trim() || "main";
  const matching = rulesets.filter((rs) => {
    if (rs.enforcement !== "active") return false;
    if (rs.kind !== "merge_branch" && rs.kind !== "push_branch") return false;
    const included = rs.includedRefNames ?? [];
    if (!included.some((pat) => refPatternMatchesBranch(pat, branch))) return false;
    const excluded = rs.excludedRefNames ?? [];
    if (excluded.some((pat) => refPatternMatchesBranch(pat, branch))) return false;
    return true;
  });
  if (matching.length === 0) return null;

  let requirePullRequest = false;
  const checks = new Set<string>();
  let blockForcePush = false;
  let blockDeletions = false;

  for (const rs of matching) {
    for (const rule of rs.rules ?? []) {
      if (rs.kind === "merge_branch" && rule.ruleType === "pull_request") {
        requirePullRequest = true;
      }
      if (rs.kind === "push_branch" && rule.ruleType === "block_direct_updates") {
        requirePullRequest = true;
        blockForcePush = true;
      }
      if (rule.ruleType === "require_status_checks") {
        for (const c of rule.parameters?.requiredChecks ?? []) {
          if (typeof c?.name === "string" && c.name.trim()) checks.add(c.name.trim());
        }
      }
      if (rs.kind === "push_branch" && rule.ruleType === "non_fast_forward") {
        blockForcePush = true;
      }
      if (rs.kind === "push_branch" && rule.ruleType === "deletion") {
        blockDeletions = true;
      }
    }
  }

  const hasAlwaysBypass = matching.some((rs) => (rs.bypassActors ?? []).length > 0);

  return {
    branch,
    requirePullRequest,
    requiredStatusChecks: [...checks].sort(),
    allowForcePushes: !blockForcePush,
    allowDeletions: !blockDeletions,
    enforceAdmins: !hasAlwaysBypass,
    sourceLabel: "origin rulesets",
  };
}

export function fetchOriginBranchProtection(cwd: string, defaultBranch: string): BranchProtectionSnapshot | null {
  const res = originCmd(
    ["ruleset", "list", "--json", "id,name,description,enforcement,kind,includedRefNames,excludedRefNames,rules,bypassActors"],
    cwd,
    30000,
  );
  if (!res.ok || !res.stdout.trim()) return null;
  try {
    const parsed = JSON.parse(res.stdout) as unknown;
    if (!Array.isArray(parsed)) return null;
    return parseOriginRulesets(parsed as OriginRuleset[], defaultBranch);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Origin PRs & CI-at-HEAD
// ---------------------------------------------------------------------------

export function flattenOriginCheckRuns(ciState?: OriginCiState | null): OriginCheckRun[] {
  if (!ciState || !Array.isArray(ciState.checkRunGroups)) return [];
  const runs: OriginCheckRun[] = [];
  for (const grp of ciState.checkRunGroups) {
    if (Array.isArray(grp?.checkRuns)) runs.push(...grp.checkRuns);
  }
  return runs;
}

export function originCheckRunsToRaw(runs: readonly OriginCheckRun[]): RawCheckRun[] {
  return runs.map((cr) => ({
    name: cr.name,
    status: cr.status,
    conclusion: cr.conclusion ?? null,
    ...(cr.detailsUrl ? { html_url: cr.detailsUrl } : {}),
  }));
}

export function mapOriginPr(pr: OriginPrJson): ExtendedPrRecord {
  const rawAuthor = pr.author;
  const authorName = (rawAuthor?.displayName || rawAuthor?.id || "").trim();
  const isAppOrServiceAccount = rawAuthor?.kind === "service_account" || rawAuthor?.kind === "app";
  const author = isAppOrServiceAccount
    ? authorName.startsWith("app/")
      ? authorName
      : `app/${authorName || (rawAuthor?.kind === "app" ? "app" : "service-account")}`
    : authorName;

  const labels = Array.isArray(pr.labels)
    ? pr.labels.map((l) => (typeof l === "string" ? l : l?.name ?? "")).filter(Boolean)
    : [];

  const files = (pr.files ?? []).map((f) => f.path).filter(Boolean);
  const filesIncomplete =
    typeof pr.changedFiles === "number" ? (pr.files ? files.length < pr.changedFiles : pr.changedFiles > 0) : false;

  const reviews = [...(pr.reviews ?? []), ...(pr.latestReviews ?? [])];
  const changesRequested =
    (pr.reviewDecision ?? "").toUpperCase() === "CHANGES_REQUESTED" ||
    reviews.some((r) => {
      const verdict = (r.verdict ?? "").toLowerCase();
      return verdict === "request_changes" || verdict === "changes_requested";
    });

  const checkRuns = flattenOriginCheckRuns(pr.ciState);
  const firstCheck =
    checkRuns.length > 0
      ? classifyFirstCheckRuns(
          checkRuns.map((cr) => ({
            status: (cr.status ?? "").toLowerCase(),
            conclusion: (cr.conclusion ?? "").toLowerCase(),
          })),
        )
      : null;

  const coAuthors = (pr.commits ?? []).flatMap((c) =>
    [...(c.message ?? "").matchAll(/Co-authored-by:\s*([^\n<]+)/gi)].map((m) => m[1].trim()),
  );

  const rawStatus = (pr.status ?? pr.state ?? "open").toUpperCase();
  const isDraft = pr.isDraft === true || rawStatus === "DRAFT";
  const rawState = rawStatus === "DRAFT" ? "OPEN" : rawStatus;

  return {
    number: pr.number,
    ...(pr.title !== undefined ? { title: pr.title } : {}),
    headRefName: pr.headRef ?? pr.headRefName ?? "",
    author,
    ...(rawAuthor?.kind ? { authorKind: rawAuthor.kind } : {}),
    labels,
    createdAt: pr.createdAt,
    mergedAt: pr.mergedAt ?? null,
    ...(pr.closedAt !== undefined ? { closedAt: pr.closedAt } : {}),
    ...(isDraft ? { isDraft: true } : typeof pr.isDraft === "boolean" ? { isDraft: pr.isDraft } : {}),
    ...(typeof pr.additions === "number" ? { additions: pr.additions } : {}),
    ...(typeof pr.deletions === "number" ? { deletions: pr.deletions } : {}),
    ...(typeof pr.changedFiles === "number" ? { changedFiles: pr.changedFiles } : {}),
    state: rawState,
    files,
    firstCheck,
    changesRequested,
    coAuthors,
    ...(filesIncomplete ? { filesIncomplete: true } : {}),
  };
}

function localFirstParentCommits(cwd: string, sinceDate: string, maxCommits = 1000): { oid: string; committedDate: string; message: string }[] {
  const r = git(["log", "--first-parent", `--since=${sinceDate}T00:00:00Z`, `-n`, String(maxCommits), "--format=%H%x1f%aI%x1f%B%x1e"], cwd);
  if (!r.ok || !r.stdout) return [];
  const out: { oid: string; committedDate: string; message: string }[] = [];
  for (const rec of r.stdout.split("\x1e")) {
    const trimmed = rec.trim();
    if (!trimmed) continue;
    const [oid = "", committedDate = "", message = ""] = trimmed.split("\x1f");
    if (oid && committedDate) out.push({ oid, committedDate, message });
  }
  return out;
}

// Non-search `origin pr list` field set: omits `files` (inline unified patch bloat), `labels`
// (rejected by non-search `origin pr list`), and heavy per-PR N+1 fields (`latestReviews`,
// `commits` unless `--co-author` opts in) while keeping `reviews` (historical changes-requested),
// `reviewDecision`, `mergeCommitSha`, and `ciState`.
export const ORIGIN_PR_LIST_FIELDS = [
  "number",
  "title",
  "description",
  "headRef",
  "baseRef",
  "author",
  "mergedBy",
  "status",
  "isDraft",
  "createdAt",
  "updatedAt",
  "mergedAt",
  "closedAt",
  "mergeCommitSha",
  "additions",
  "deletions",
  "changedFiles",
  "headSha",
  "baseSha",
  "url",
  "reviews",
  "reviewDecision",
  "ciState",
].join(",");

// Fast search-safe field set for `origin pr list --search` (used when `--label` filtering is
// active or as an automatic fast fallback if non-search `origin pr list` hits ETIMEDOUT).
export const ORIGIN_PR_SEARCH_FIELDS = [
  "number",
  "title",
  "description",
  "headRef",
  "baseRef",
  "author",
  "status",
  "isDraft",
  "createdAt",
  "updatedAt",
  "mergedAt",
  "closedAt",
  "additions",
  "deletions",
  "changedFiles",
  "headSha",
  "baseSha",
  "url",
  "labels",
  "reviewDecision",
].join(",");

// Search-safe fields accepted by `origin pr list --search`.
export const ORIGIN_PR_SEARCH_CI_FIELDS = ["number", "headSha", "status"].join(",");
export const ORIGIN_PR_CHECKS_FIELDS = ["id", "name", "headSha", "status", "conclusion", "detailsUrl"].join(",");

export const MAX_ORIGIN_FILE_HYDRATION_PRS = 100;
export const MAX_ORIGIN_FILE_HYDRATION_MS = 30_000;
export const ORIGIN_FILE_HYDRATION_CONCURRENCY = 4;

export type OriginCmdRunner = (args: string[], cwd?: string, timeoutMs?: number) => OriginCmdResult;
export type OriginMaybeAsyncCmdRunner = (
  args: string[],
  cwd?: string,
  timeoutMs?: number,
) => OriginCmdResult | Promise<OriginCmdResult>;

export function parseOriginNameOnlyFiles(stdout: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of stdout.replace(/\r\n/g, "\n").split("\n")) {
    const cleaned = raw.replace(/\x1b\[[0-9;]*m/g, "").trim().replace(/^\.\//, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

// Hydrates changed file paths ONLY for matched agent PRs in multi-component Origin repos using
// bounded concurrency, preferring `origin pr diff <n> --name-only --color never` (no unified patch
// payload) with a bounded fallback to `origin pr view <n> --json files`. Never invokes `origin api`.
export async function hydrateOriginAgentPrFiles(
  cwd: string,
  prs: ExtendedPrRecord[],
  filter: Filter,
  opts: { maxPrs?: number; budgetMs?: number; concurrency?: number; runCmd?: OriginMaybeAsyncCmdRunner } = {},
): Promise<{ hydrated: number; skipped: number; skippedByBudget: number; failed: number }> {
  const run: OriginMaybeAsyncCmdRunner = opts.runCmd ?? originCmdAsync;
  const maxPrs = opts.maxPrs ?? MAX_ORIGIN_FILE_HYDRATION_PRS;
  const budgetMs = opts.budgetMs ?? MAX_ORIGIN_FILE_HYDRATION_MS;
  const concurrency = Math.max(1, opts.concurrency ?? ORIGIN_FILE_HYDRATION_CONCURRENCY);
  const started = Date.now();

  const targets = prs.filter((pr) => pr.filesIncomplete && isAgentPr(pr, filter));
  if (targets.length === 0) return { hydrated: 0, skipped: 0, skippedByBudget: 0, failed: 0 };

  const capped = targets.slice(0, maxPrs);
  let skippedByBudget = Math.max(0, targets.length - capped.length);
  let hydrated = 0;
  let failed = 0;
  let cursor = 0;

  const worker = async () => {
    while (cursor < capped.length) {
      const idx = cursor++;
      const pr = capped[idx];
      const elapsed = Date.now() - started;
      if (elapsed >= budgetMs) {
        skippedByBudget++;
        continue;
      }
      try {
        const remainingMs = Math.max(2000, Math.min(15_000, budgetMs - elapsed));
        const diffRes = await run(
          ["pr", "diff", String(pr.number), "--name-only", "--color", "never"],
          cwd,
          remainingMs,
        );
        if (diffRes.ok) {
          const paths = parseOriginNameOnlyFiles(diffRes.stdout);
          if (paths.length > 0 || (pr.changedFiles ?? 0) === 0) {
            pr.files = paths;
            pr.filesIncomplete = false;
            hydrated++;
            continue;
          }
        }
        const elapsedAfterDiff = Date.now() - started;
        if (elapsedAfterDiff >= budgetMs) {
          skippedByBudget++;
          continue;
        }
        const viewRemainingMs = Math.max(2000, Math.min(15_000, budgetMs - elapsedAfterDiff));
        const viewRes = await run(
          ["pr", "view", String(pr.number), "--json", "files"],
          cwd,
          viewRemainingMs,
        );
        if (viewRes.ok && viewRes.stdout.trim()) {
          try {
            const parsed = JSON.parse(viewRes.stdout) as { files?: OriginPrFile[] };
            if (Array.isArray(parsed?.files)) {
              pr.files = parsed.files.map((f) => f?.path ?? "").filter(Boolean);
              pr.filesIncomplete = false;
              hydrated++;
              continue;
            }
          } catch {
            // Leave filesIncomplete set when view payload cannot be parsed.
          }
        }
        failed++;
      } catch {
        failed++;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, capped.length) }, () => worker()));
  return { hydrated, skipped: skippedByBudget + failed, skippedByBudget, failed };
}

export function originSearchWarnings(opts: {
  usedSearch?: boolean;
  usedSearchFallback?: boolean;
  hasLabelFilter?: boolean;
  hasCoAuthorFilter?: boolean;
}): string[] {
  const usedSearch = Boolean(opts.usedSearch || opts.usedSearchFallback);
  if (!usedSearch) return [];
  const reason = opts.usedSearchFallback
    ? "Origin `pr list` timed out and fell back to `--search`"
    : opts.hasLabelFilter
      ? "Origin `--label` filtering used `--search`"
      : "Origin PR lookup used `--search`";
  const warnings = [
    `Warning: ${reason}, which omits ciState, mergeCommitSha, and reviews history; first-time CI, SHA-based revert matching, and historical changes-requested metrics are unavailable from search.`,
  ];
  if (opts.hasCoAuthorFilter) {
    warnings.push(
      "Warning: Origin `--search` also omits commits, so `--co-author` trailer matching is unavailable on the search path.",
    );
  }
  return warnings;
}

export function fetchOriginPrs(
  cwd: string,
  repoSlug: string,
  windowDays: number,
  maxPrs = 500,
  opts: { reverts?: boolean; useSearch?: boolean; includeCommits?: boolean; runCmd?: OriginCmdRunner } = {},
): {
  prs: ExtendedPrRecord[];
  truncated: boolean;
  usedSearch?: boolean;
  usedSearchFallback?: boolean;
  reverts?: { unavailable?: string; limited?: string };
} {
  const run = opts.runCmd ?? originCmd;
  const since = addDays(today(), -windowDays);
  const runSearch = () =>
    run(
      ["pr", "list", "--state", "all", "--search", `created:>=${since}`, "--limit", String(maxPrs + 1), "--json", ORIGIN_PR_SEARCH_FIELDS],
      cwd,
      60000,
    );

  let usedSearch = false;
  let usedSearchFallback = false;
  let res: OriginCmdResult;
  if (opts.useSearch) {
    usedSearch = true;
    res = runSearch();
  } else {
    const listFields = opts.includeCommits ? `${ORIGIN_PR_LIST_FIELDS},commits` : ORIGIN_PR_LIST_FIELDS;
    res = run(
      ["pr", "list", "--state", "all", "--limit", String(maxPrs + 1), "--json", listFields],
      cwd,
      90000,
    );
    if (!res.ok) {
      const combined = `${res.stderr}\n${res.stdout}`;
      if (/\bETIMEDOUT\b|timed out/i.test(combined)) {
        const fallbackRes = runSearch();
        if (fallbackRes.ok) {
          res = fallbackRes;
          usedSearch = true;
          usedSearchFallback = true;
        }
      }
    }
  }
  if (!res.ok) {
    const combined = `${res.stderr}\n${res.stdout}`;
    if (/Not authenticated/i.test(combined)) throw new Error(ORIGIN_AUTH_HINT);
    throw new Error(`origin pr list failed: ${combined.trim().split("\n")[0] || "unknown error"}`);
  }
  const raw = JSON.parse(res.stdout) as unknown;
  if (!Array.isArray(raw)) throw new Error("origin pr list did not return a JSON array");
  const list = raw as OriginPrJson[];
  const inWindow = list.filter((p) => typeof p?.createdAt === "string" && p.createdAt.slice(0, 10) >= since);
  const lastCreated = typeof list[list.length - 1]?.createdAt === "string" ? list[list.length - 1].createdAt.slice(0, 10) : "";
  const truncated = inWindow.length > maxPrs || (list.length > maxPrs && lastCreated >= since);
  const bounded = inWindow.slice(0, maxPrs);
  const prs = bounded.map(mapOriginPr);
  const searchFlags = {
    ...(usedSearch ? { usedSearch: true } : {}),
    ...(usedSearchFallback ? { usedSearchFallback: true } : {}),
  };

  if (!opts.reverts) return { prs, truncated, ...searchFlags };
  try {
    const revRes = run(
      ["pr", "list", "--state", "merged", "--limit", "200", "--search", `created:>=${since} Revert`, "--json", "number,title,description,mergedAt"],
      cwd,
    );
    const revertPrs =
      revRes.ok && revRes.stdout.trim()
        ? (JSON.parse(revRes.stdout) as OriginPrJson[])
            .filter((p) => typeof p?.number === "number" && Boolean(p.mergedAt))
            .map((p) => ({
              number: p.number,
              title: p.title ?? "",
              body: p.description ?? p.body ?? "",
              mergedAt: p.mergedAt!,
            }))
        : [];
    const branchCommits = localFirstParentCommits(cwd, since);
    const targets = bounded.map((p) => ({
      number: p.number,
      title: p.title ?? "",
      mergedAt: p.mergedAt ?? null,
      mergeSha: p.mergeCommitSha ?? null,
    }));
    const found = matchReverts(repoSlug, targets, revertPrs, branchCommits);
    for (const pr of prs) {
      const hit = found.get(pr.number);
      pr.revertedAt = hit?.at ?? null;
      if (hit) pr.revertedBy = hit.by;
    }
    const limited = revertPrs.length >= 200 ? "The revert search was cut short: only the newest 200 revert PRs were read" : undefined;
    return {
      prs,
      truncated,
      ...searchFlags,
      reverts: limited ? { limited } : {},
    };
  } catch (e) {
    return {
      prs,
      truncated,
      ...searchFlags,
      reverts: { unavailable: `the revert search failed (${(e as Error).message.split("\n")[0].slice(0, 160)})` },
    };
  }
}

export function summarizeOriginCiForCommit(
  repoSlug: string,
  commit: string,
  pr: Pick<OriginPrJson, "number" | "headSha" | "mergeCommitSha" | "ciState"> | null,
  prChecks: readonly OriginCheckRun[] = [],
): CiAtHeadSnapshot {
  if (!pr && prChecks.length === 0) {
    return {
      repoSlug,
      commit,
      ciStatus: "missing",
      checks: [],
      passed: 0,
      failed: 0,
      pending: 0,
      cancelled: 0,
      skipped: 0,
      detail: `no Origin pull request or CI check runs were recorded at ${commit.slice(0, 7)}`,
    };
  }
  const allRuns = prChecks.length > 0 ? [...prChecks] : flattenOriginCheckRuns(pr?.ciState);
  const exactRuns = allRuns.filter((r) => r.headSha && r.headSha.toLowerCase() === commit.toLowerCase());
  const selected = exactRuns.length > 0 ? exactRuns : allRuns;
  return summarizeCiAtHead(repoSlug, commit, originCheckRunsToRaw(selected), []);
}

export function fetchOriginCiAtHead(
  cwd: string,
  repoSlug: string,
  commit: string,
  opts: { runCmd?: OriginCmdRunner } = {},
): CiAtHeadSnapshot {
  const run = opts.runCmd ?? originCmd;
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

  if (!VALID_SHA.test(commit)) return unavailable(`invalid commit SHA ${commit}`);
  const listRes = run(
    ["pr", "list", "--state", "all", "--search", commit, "--limit", "5", "--json", ORIGIN_PR_SEARCH_CI_FIELDS],
    cwd,
    30000,
  );
  if (!listRes.ok) {
    const combined = `${listRes.stderr}\n${listRes.stdout}`;
    if (/Not authenticated/i.test(combined)) return unavailable(ORIGIN_AUTH_HINT);
    return unavailable(combined.trim().split("\n")[0].slice(0, 180) || "origin pr list failed");
  }
  try {
    const prs = JSON.parse(listRes.stdout) as OriginPrJson[];
    if (!Array.isArray(prs)) return unavailable("origin pr list returned invalid JSON");
    const target = commit.toLowerCase();
    let matched: OriginPrJson | null =
      prs.find((p) => (p.headSha ?? "").toLowerCase() === target) ??
      prs.find((p) => (p.headSha ?? "").toLowerCase().startsWith(target)) ??
      null;

    // Searching by a merge commit SHA returns the merged PR, whose search payload only carries
    // `headSha` (not `mergeCommitSha`). Hydrate candidates via `origin pr view` only when needed.
    if (!matched && prs.length > 0) {
      for (const candidate of prs.slice(0, 5)) {
        if (typeof candidate?.number !== "number") continue;
        const viewRes = run(
          ["pr", "view", String(candidate.number), "--json", "number,headSha,mergeCommitSha,ciState"],
          cwd,
          30000,
        );
        if (!viewRes.ok || !viewRes.stdout.trim()) continue;
        try {
          const viewed = JSON.parse(viewRes.stdout) as OriginPrJson;
          const h = (viewed.headSha ?? "").toLowerCase();
          const m = (viewed.mergeCommitSha ?? "").toLowerCase();
          if (h === target || m === target || h.startsWith(target) || m.startsWith(target)) {
            matched = viewed;
            break;
          }
        } catch {
          // Ignore malformed candidate view payload and continue checking remaining candidates.
        }
      }
    }

    if (!matched) {
      return summarizeOriginCiForCommit(repoSlug, commit, null, []);
    }

    let runs: OriginCheckRun[] = [];
    const checksRes = run(
      ["pr", "checks", String(matched.number), "--json", ORIGIN_PR_CHECKS_FIELDS],
      cwd,
      30000,
    );
    if (checksRes.ok && checksRes.stdout.trim()) {
      const parsedChecks = JSON.parse(checksRes.stdout) as unknown;
      if (Array.isArray(parsedChecks)) runs = parsedChecks as OriginCheckRun[];
    }
    if (runs.length === 0) {
      runs = flattenOriginCheckRuns(matched.ciState);
      if (runs.length === 0 && !matched.ciState) {
        const viewRes = run(
          ["pr", "view", String(matched.number), "--json", "number,headSha,mergeCommitSha,ciState"],
          cwd,
          30000,
        );
        if (viewRes.ok && viewRes.stdout.trim()) {
          const viewed = JSON.parse(viewRes.stdout) as OriginPrJson;
          matched = { ...matched, ...viewed };
          runs = flattenOriginCheckRuns(viewed.ciState);
        }
      }
    }
    return summarizeOriginCiForCommit(repoSlug, commit, matched, runs);
  } catch (e) {
    return unavailable((e as Error).message.split("\n")[0].slice(0, 180));
  }
}

export interface OriginCollectionResult {
  prs:
    | {
        ok: true;
        prs: ExtendedPrRecord[];
        truncated: boolean;
        usedSearch?: boolean;
        usedSearchFallback?: boolean;
        reverts?: { unavailable?: string; limited?: string };
      }
    | { ok: false; error: string };
  ciAtHead: CiAtHeadSnapshot | null;
  branchProtection: BranchProtectionSnapshot | null;
  errors: { prs?: string; ciAtHead?: string; branchProtection?: string };
}

// Runs Origin PR history, CI-at-HEAD, and branch protection lookups in isolated try/catch blocks
// so a transient failure in any single endpoint never aborts the other two.
export function collectOriginOutcomesData(
  cwd: string,
  opts: {
    repoSlug: string;
    windowDays: number;
    maxPrs: number;
    reverts: boolean;
    useSearch?: boolean;
    includeCommits?: boolean;
    commit: string;
    defaultBranch: string;
    includeCiAndBp: boolean;
  },
  deps: {
    fetchPrs?: typeof fetchOriginPrs;
    fetchCiAtHead?: typeof fetchOriginCiAtHead;
    fetchBranchProtection?: typeof fetchOriginBranchProtection;
  } = {},
): OriginCollectionResult {
  const runPrs = deps.fetchPrs ?? fetchOriginPrs;
  const runCi = deps.fetchCiAtHead ?? fetchOriginCiAtHead;
  const runBp = deps.fetchBranchProtection ?? fetchOriginBranchProtection;
  const errors: OriginCollectionResult["errors"] = {};

  let prs: OriginCollectionResult["prs"];
  try {
    const res = runPrs(cwd, opts.repoSlug, opts.windowDays, opts.maxPrs, {
      reverts: opts.reverts,
      ...(opts.useSearch ? { useSearch: true } : {}),
      ...(opts.includeCommits ? { includeCommits: true } : {}),
    });
    prs = { ok: true, ...res };
  } catch (e) {
    const msg = (e as Error).message.split("\n")[0].slice(0, 200);
    errors.prs = msg;
    prs = { ok: false, error: msg };
  }

  let ciAtHead: CiAtHeadSnapshot | null = null;
  let branchProtection: BranchProtectionSnapshot | null = null;
  if (opts.includeCiAndBp) {
    try {
      ciAtHead = runCi(cwd, opts.repoSlug, opts.commit);
      if (ciAtHead.ciStatus === "unavailable" && ciAtHead.error) errors.ciAtHead = ciAtHead.error;
    } catch (e) {
      const msg = (e as Error).message.split("\n")[0].slice(0, 200);
      errors.ciAtHead = msg;
      ciAtHead = {
        repoSlug: opts.repoSlug,
        commit: opts.commit,
        ciStatus: "unavailable",
        checks: [],
        passed: 0,
        failed: 0,
        pending: 0,
        cancelled: 0,
        skipped: 0,
        detail: `CI status at ${opts.commit.slice(0, 7)} is unavailable: ${msg}`,
        error: msg,
      };
    }

    try {
      branchProtection = runBp(cwd, opts.defaultBranch);
    } catch (e) {
      errors.branchProtection = (e as Error).message.split("\n")[0].slice(0, 200);
      branchProtection = null;
    }
  }

  return { prs, ciAtHead, branchProtection, errors };
}
