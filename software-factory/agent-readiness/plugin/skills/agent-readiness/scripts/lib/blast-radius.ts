import { join } from "node:path";
import type { Profile, SafetyFinding } from "./types.ts";
import { exists, listFiles, ownSkillPath, readJson, readText } from "./util.ts";

export type BlastRadiusOutcome = "pass" | "not_met" | "unknown";
export type SensitivePathCategory = "cursor_config" | "readiness_policy" | "auth" | "migrations" | "infra";

export interface BranchProtectionSnapshot {
  branch: string;
  requirePullRequest: boolean;
  requiredStatusChecks: string[];
  allowForcePushes: boolean;
  allowDeletions?: boolean;
  enforceAdmins?: boolean;
}

export interface BranchProtectionReport {
  outcome: BlastRadiusOutcome;
  source: "live_snapshot" | "committed_ruleset" | "committed_settings" | "none";
  sourceFile: string | null;
  branch: string | null;
  prRequired: boolean | null;
  requiredChecks: string[];
  noForcePush: boolean | null;
  issues: string[];
}

export interface CodeownersRule {
  pattern: string;
  owners: string[];
  line: number;
}

export interface SensitivePathCoverage {
  category: SensitivePathCategory;
  path: string;
  covered: boolean;
  owners: string[];
  matchedPattern: string | null;
}

export interface CodeownersReport {
  outcome: BlastRadiusOutcome;
  file: string | null;
  rulesCount: number;
  checked: SensitivePathCoverage[];
  uncovered: { category: SensitivePathCategory; path: string }[];
  issues: string[];
}

export interface WorkflowPermissionAudit {
  file: string;
  topLevelPermissions: string | Record<string, string> | null;
  jobs: { name: string; permissions: string | Record<string, string> | null; isDeploy: boolean; hasEnvironmentGate: boolean }[];
  hasExplicitMinimalPermissions: boolean;
  usesOidc: boolean;
  staticSecrets: string[];
  issues: string[];
}

export interface CiPermissionsReport {
  outcome: BlastRadiusOutcome;
  workflows: WorkflowPermissionAudit[];
  hasMinimalPermissions: boolean;
  usesOidc: boolean;
  staticSecrets: string[];
  issues: string[];
}

export interface BlastRadiusIssue {
  area: "branch_protection" | "codeowners" | "ci_permissions" | "oidc";
  file: string;
  detail: string;
  severity: "high" | "medium";
}

export interface BlastRadiusReport {
  checkId: "safety.blast_radius";
  outcome: BlastRadiusOutcome;
  branchProtection: BranchProtectionReport;
  codeowners: CodeownersReport;
  ciPermissions: CiPermissionsReport;
  issues: BlastRadiusIssue[];
  summary: string;
}

// ---------------------------------------------------------------------------
// 1. Branch protection signals
// ---------------------------------------------------------------------------

function inspectCommittedRuleset(tree: string, files: string[]): BranchProtectionReport | null {
  const rulesetFile = files.find((f) => /^\.github\/rulesets\/[^/]+\.json$/i.test(f) || /^\.(?:github|agent-readiness)\/branch-protection\.json$/i.test(f));
  if (rulesetFile) {
    try {
      const raw = readJson<Record<string, unknown>>(join(tree, rulesetFile));
      const rules = Array.isArray(raw.rules) ? (raw.rules as { type?: string; parameters?: Record<string, unknown> }[]) : [];
      const enforcement = typeof raw.enforcement === "string" ? raw.enforcement : "active";
      const hasPrRule = rules.some((r) => r.type === "pull_request") || Boolean(raw.requirePullRequest);
      const statusRule = rules.find((r) => r.type === "required_status_checks");
      const rawChecks = (statusRule?.parameters?.required_status_checks as { context?: string }[] | undefined) ?? [];
      const requiredChecks = rawChecks.map((c) => c.context).filter((c): c is string => Boolean(c));
      if (Array.isArray(raw.requiredStatusChecks)) {
        for (const c of raw.requiredStatusChecks) if (typeof c === "string") requiredChecks.push(c);
      }
      const noForcePush = rules.some((r) => r.type === "non_fast_forward") || raw.allowForcePushes === false;
      const issues: string[] = [];
      if (enforcement !== "active") issues.push(`${rulesetFile} enforcement is "${enforcement}" rather than "active"`);
      if (!hasPrRule) issues.push(`${rulesetFile} does not require pull requests before merging`);
      if (requiredChecks.length === 0) issues.push(`${rulesetFile} lists no required status checks`);
      if (!noForcePush) issues.push(`${rulesetFile} does not block force pushes (non_fast_forward)`);
      return {
        outcome: issues.length === 0 ? "pass" : "not_met",
        source: "committed_ruleset",
        sourceFile: rulesetFile,
        branch: typeof raw.branch === "string" ? raw.branch : "default",
        prRequired: hasPrRule,
        requiredChecks: [...new Set(requiredChecks)],
        noForcePush,
        issues,
      };
    } catch {
      return {
        outcome: "not_met",
        source: "committed_ruleset",
        sourceFile: rulesetFile,
        branch: null,
        prRequired: null,
        requiredChecks: [],
        noForcePush: null,
        issues: [`${rulesetFile} is not valid JSON`],
      };
    }
  }

  const settingsFile = files.find((f) => /^\.github\/settings\.ya?ml$/i.test(f));
  if (settingsFile) {
    const text = readText(join(tree, settingsFile));
    const hasProtection = /^\s*protection\s*:/m.test(text);
    if (hasProtection) {
      const prRequired = /required_pull_request_reviews\s*:/m.test(text);
      const checks = [...text.matchAll(/contexts\s*:\s*\[([^\]]+)\]/g)]
        .flatMap((m) => m[1].split(",").map((s) => s.trim().replace(/^["']|["']$/g, "")))
        .filter(Boolean);
      const allowForce = /allow_force_pushes\s*:\s*true/i.test(text);
      const noForcePush = !allowForce;
      const issues: string[] = [];
      if (!prRequired) issues.push(`${settingsFile} branch protection does not require pull request reviews`);
      if (checks.length === 0 && !/required_status_checks\s*:/m.test(text)) issues.push(`${settingsFile} branch protection lists no required status checks`);
      if (allowForce) issues.push(`${settingsFile} branch protection allows force pushes`);
      return {
        outcome: issues.length === 0 ? "pass" : "not_met",
        source: "committed_settings",
        sourceFile: settingsFile,
        branch: text.match(/^\s*-\s*name\s*:\s*["']?([\w./-]+)["']?/m)?.[1] ?? "default",
        prRequired,
        requiredChecks: checks,
        noForcePush,
        issues,
      };
    }
  }
  return null;
}

export function checkBranchProtection(tree: string, files: string[], liveSnapshot?: BranchProtectionSnapshot | null): BranchProtectionReport {
  if (liveSnapshot) {
    const issues: string[] = [];
    if (!liveSnapshot.requirePullRequest) issues.push(`default branch "${liveSnapshot.branch}" does not require pull requests before merging`);
    if (liveSnapshot.requiredStatusChecks.length === 0) issues.push(`default branch "${liveSnapshot.branch}" has no required status checks`);
    if (liveSnapshot.allowForcePushes) issues.push(`default branch "${liveSnapshot.branch}" allows force pushes`);
    if (liveSnapshot.allowDeletions) issues.push(`default branch "${liveSnapshot.branch}" allows branch deletion`);
    return {
      outcome: issues.length === 0 ? "pass" : "not_met",
      source: "live_snapshot",
      sourceFile: null,
      branch: liveSnapshot.branch,
      prRequired: liveSnapshot.requirePullRequest,
      requiredChecks: [...liveSnapshot.requiredStatusChecks],
      noForcePush: !liveSnapshot.allowForcePushes,
      issues,
    };
  }
  const committed = inspectCommittedRuleset(tree, files);
  if (committed) return committed;
  return {
    outcome: "unknown",
    source: "none",
    sourceFile: null,
    branch: null,
    prRequired: null,
    requiredChecks: [],
    noForcePush: null,
    issues: ["no committed branch protection ruleset (.github/rulesets/*.json or .github/settings.yml) found and no live branch protection snapshot provided"],
  };
}

// ---------------------------------------------------------------------------
// 2. CODEOWNERS coverage over sensitive paths
// ---------------------------------------------------------------------------

const CODEOWNERS_LOCATIONS = [".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
const OWNER_TOKEN = /^(?:@[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)?|[^\s@]+@[^\s@]+\.[^\s@]+)$/;

export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  const lines = text.split("\n");
  lines.forEach((raw, idx) => {
    const clean = raw.replace(/(?<!\\)#.*$/, "").trim();
    if (!clean) return;
    const tokens = clean.split(/\s+/);
    const pattern = tokens[0];
    if (!pattern) return;
    const owners = tokens.slice(1).filter((t) => OWNER_TOKEN.test(t));
    rules.push({ pattern, owners, line: idx + 1 });
  });
  return rules;
}

function globToRegex(pattern: string): RegExp {
  const anchored = pattern.startsWith("/");
  const dirOnly = pattern.endsWith("/");
  const p = pattern.replace(/^\/+/, "").replace(/\/+$/, "");
  const hasSlash = p.includes("/");

  let re = "";
  for (let i = 0; i < p.length; i++) {
    const ch = p[i];
    if (ch === "*" && p[i + 1] === "*") {
      if (p[i + 2] === "/") {
        re += "(?:.+/)?";
        i += 2;
      } else {
        re += ".*";
        i += 1;
      }
    } else if (ch === "*") {
      re += "[^/]*";
    } else if (ch === "?") {
      re += "[^/]";
    } else {
      re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }

  const prefix = anchored || hasSlash ? "^" : "(?:^|/)";
  const suffix = dirOnly ? "(?:/.*)?$" : "(?:/.*|$)";
  return new RegExp(`${prefix}${re}${suffix}`);
}

// Evaluates CODEOWNERS rules against a repository-relative path (last matching rule wins).
export function matchCodeowners(rules: CodeownersRule[], relPath: string): { owners: string[]; pattern: string | null } {
  const norm = relPath.replace(/^\/+/, "");
  let matched: CodeownersRule | null = null;
  for (const rule of rules) {
    if (rule.pattern === "*" || globToRegex(rule.pattern).test(norm)) {
      matched = rule;
    }
  }
  return matched ? { owners: matched.owners, pattern: matched.pattern } : { owners: [], pattern: null };
}

const SENSITIVE_CATEGORIES: { category: SensitivePathCategory; match: (f: string) => boolean; representative: (matched: string[]) => string }[] = [
  {
    category: "cursor_config",
    match: (f) => f === ".cursor" || f.startsWith(".cursor/"),
    representative: (xs) => xs.find((f) => f.includes("environment.json") || f.includes("hooks")) ?? xs[0],
  },
  {
    category: "readiness_policy",
    match: (f) => f === ".agent-readiness" || f.startsWith(".agent-readiness/"),
    representative: (xs) => xs.find((f) => f.endsWith("policy.json") || f.endsWith("waivers.json")) ?? xs[0],
  },
  {
    category: "auth",
    match: (f) => /(^|\/)(?:auth|authentication|authorization|rbac|acl|oauth|security|iam)\//i.test(f) || /(^|\/)(?:auth|rbac|permissions)\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php)$/i.test(f),
    representative: (xs) => xs[0],
  },
  {
    category: "migrations",
    match: (f) => /(^|\/)(?:migrations?|db\/migrate|prisma\/migrations|alembic\/versions|flyway|liquibase|drizzle)\//i.test(f),
    representative: (xs) => xs[0],
  },
  {
    category: "infra",
    match: (f) =>
      /(^|\/)(?:\.github\/workflows|infra|infrastructure|terraform|k8s|kubernetes|helm|deploy)\//i.test(f) ||
      /(^|\/)(?:Dockerfile(?:\.[\w.-]+)?|[^/]+\.tf)$/.test(f),
    representative: (xs) => xs.find((f) => f.startsWith(".github/workflows/")) ?? xs[0],
  },
];

export function checkCodeownersCoverage(tree: string, files: string[]): CodeownersReport {
  const coFile = CODEOWNERS_LOCATIONS.find((rel) => exists(join(tree, rel))) ?? null;
  const targets: { category: SensitivePathCategory; path: string }[] = [];
  for (const cat of SENSITIVE_CATEGORIES) {
    const hits = files.filter(cat.match).sort();
    if (hits.length > 0) {
      targets.push({ category: cat.category, path: cat.representative(hits) });
    }
  }
  // Always verify .cursor/ and .agent-readiness/ governance coverage even before those folders exist.
  if (!targets.some((t) => t.category === "cursor_config")) {
    targets.push({ category: "cursor_config", path: ".cursor/environment.json" });
  }
  if (!targets.some((t) => t.category === "readiness_policy")) {
    targets.push({ category: "readiness_policy", path: ".agent-readiness/policy.json" });
  }

  if (!coFile) {
    return {
      outcome: "not_met",
      file: null,
      rulesCount: 0,
      checked: targets.map((t) => ({ ...t, covered: false, owners: [], matchedPattern: null })),
      uncovered: targets,
      issues: ["no CODEOWNERS file found (.github/CODEOWNERS, CODEOWNERS, or docs/CODEOWNERS)"],
    };
  }

  const rules = parseCodeowners(readText(join(tree, coFile)));
  const checked: SensitivePathCoverage[] = targets.map((t) => {
    const m = matchCodeowners(rules, t.path);
    return { category: t.category, path: t.path, covered: m.owners.length > 0, owners: m.owners, matchedPattern: m.pattern };
  });
  const uncovered = checked.filter((c) => !c.covered).map((c) => ({ category: c.category, path: c.path }));
  const issues = uncovered.map((u) => `${coFile} has no owner covering sensitive path ${u.path} (${u.category})`);

  return {
    outcome: uncovered.length === 0 ? "pass" : "not_met",
    file: coFile,
    rulesCount: rules.length,
    checked,
    uncovered,
    issues,
  };
}

// ---------------------------------------------------------------------------
// 3. CI job minimal permissions & OIDC usage
// ---------------------------------------------------------------------------

const DEPLOY_JOB_RE = /\b(deploy|publish|release|terraform\s+apply|kubectl\s+apply|helm\s+upgrade|vercel\s+--prod|fly\s+deploy|aws-actions\/configure-aws-credentials|google-github-actions\/auth|azure\/login|npm\s+publish)\b/i;
const OIDC_ACTION_RE = /\b(aws-actions\/configure-aws-credentials|google-github-actions\/auth|azure\/login|workload_identity_provider|role-to-assume|--provenance|id-token\s*:\s*write)\b/i;
const STATIC_CLOUD_SECRET_RE = /\$\{\{\s*secrets\.(AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|GCP_SA_KEY|GOOGLE_CREDENTIALS|AZURE_CREDENTIALS|DEPLOY_KEY|PROD_[A-Z0-9_]+)\s*\}\}/g;
const BROAD_WRITE_SCOPES = new Set(["contents", "packages", "deployments", "actions", "security-events", "administration"]);

function parsePermissionsBlock(lines: string[], startIdx: number): { value: string | Record<string, string>; nextIdx: number } {
  const first = lines[startIdx].trim();
  const inline = first.match(/^permissions\s*:\s*(.+)$/)?.[1]?.trim();
  if (inline) {
    if (inline === "{}") return { value: {}, nextIdx: startIdx + 1 };
    return { value: inline.replace(/^["']|["']$/g, ""), nextIdx: startIdx + 1 };
  }
  const baseIndent = lines[startIdx].match(/^(\s*)/)?.[1].length ?? 0;
  const map: Record<string, string> = {};
  let i = startIdx + 1;
  while (i < lines.length) {
    const raw = lines[i];
    if (!raw.trim() || /^\s*#/.test(raw)) {
      i++;
      continue;
    }
    const indent = raw.match(/^(\s*)/)?.[1].length ?? 0;
    if (indent <= baseIndent) break;
    const kv = raw.trim().match(/^([a-z-]+)\s*:\s*([a-z-]+)\s*(?:#.*)?$/);
    if (kv) map[kv[1]] = kv[2];
    i++;
  }
  return { value: map, nextIdx: i };
}

function isWriteAll(p: string | Record<string, string> | null): boolean {
  return typeof p === "string" && p.toLowerCase() === "write-all";
}

function hasIdTokenWrite(p: string | Record<string, string> | null): boolean {
  return Boolean(p && typeof p === "object" && p["id-token"] === "write");
}

function broadWriteScopesIn(p: string | Record<string, string> | null): string[] {
  if (!p || typeof p === "string") return [];
  return Object.entries(p)
    .filter(([scope, level]) => level === "write" && BROAD_WRITE_SCOPES.has(scope))
    .map(([scope]) => scope);
}

export function auditGithubWorkflowPermissions(file: string, text: string): WorkflowPermissionAudit {
  const lines = text.split("\n");
  let topLevelPermissions: string | Record<string, string> | null = null;
  const jobs: WorkflowPermissionAudit["jobs"] = [];

  let inJobs = false;
  let jobsIndent = -1;
  let currentJob: { name: string; indent: number; permissions: string | Record<string, string> | null; body: string[]; hasEnvironmentGate: boolean } | null = null;

  const flushJob = () => {
    if (!currentJob) return;
    const joined = currentJob.body.join("\n");
    jobs.push({
      name: currentJob.name,
      permissions: currentJob.permissions,
      isDeploy: DEPLOY_JOB_RE.test(joined) || /^(?:deploy|publish|release)\b/i.test(currentJob.name),
      hasEnvironmentGate: currentJob.hasEnvironmentGate,
    });
    currentJob = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.match(/^(\s*)/)?.[1].length ?? 0;
    const trimmed = raw.trim();

    if (indent === 0 && /^permissions\s*:/.test(trimmed)) {
      const parsed = parsePermissionsBlock(lines, i);
      topLevelPermissions = parsed.value;
      i = parsed.nextIdx - 1;
      continue;
    }

    if (indent === 0 && /^jobs\s*:\s*$/.test(trimmed)) {
      inJobs = true;
      jobsIndent = indent;
      continue;
    }
    if (inJobs && indent <= jobsIndent) {
      flushJob();
      inJobs = false;
      continue;
    }
    if (!inJobs) continue;

    if (currentJob && indent <= currentJob.indent) {
      flushJob();
    }
    if (!currentJob) {
      const m = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*$/);
      if (m) {
        currentJob = { name: m[1], indent, permissions: null, body: [], hasEnvironmentGate: false };
      }
      continue;
    }

    currentJob.body.push(raw);
    if (indent === currentJob.indent + 2 || indent > currentJob.indent) {
      if (/^permissions\s*:/.test(trimmed)) {
        const parsed = parsePermissionsBlock(lines, i);
        currentJob.permissions = parsed.value;
        i = parsed.nextIdx - 1;
      } else if (/^environment\s*:/.test(trimmed)) {
        currentJob.hasEnvironmentGate = true;
      }
    }
  }
  flushJob();

  const issues: string[] = [];
  if (isWriteAll(topLevelPermissions)) {
    issues.push(`${file} grants top-level permissions: write-all`);
  }

  const staticSecrets = [...new Set([...text.matchAll(STATIC_CLOUD_SECRET_RE)].map((m) => m[1]))].sort();
  const usesOidc = hasIdTokenWrite(topLevelPermissions) || jobs.some((j) => hasIdTokenWrite(j.permissions)) || OIDC_ACTION_RE.test(text);

  let allJobsExplicit = topLevelPermissions !== null;
  for (const job of jobs) {
    const effective = job.permissions ?? topLevelPermissions;
    if (effective === null) {
      allJobsExplicit = false;
    }
    if (isWriteAll(job.permissions)) {
      issues.push(`${file} job "${job.name}" grants permissions: write-all`);
    }
    if (!job.isDeploy) {
      const broad = broadWriteScopesIn(job.permissions ?? topLevelPermissions);
      if (broad.length > 0) {
        issues.push(`${file} non-deploy job "${job.name}" grants write permissions (${broad.join(", ")})`);
      }
    } else if (staticSecrets.length > 0 && !usesOidc) {
      issues.push(`${file} deploy job "${job.name}" uses static long-lived secrets (${staticSecrets.join(", ")}) instead of ephemeral OIDC (id-token: write)`);
    }
  }

  if (!allJobsExplicit) {
    issues.push(`${file} does not declare an explicit minimal permissions block (top-level or per-job)`);
  }

  const hasExplicitMinimalPermissions = allJobsExplicit && !isWriteAll(topLevelPermissions) && jobs.every((j) => !isWriteAll(j.permissions)) && issues.every((iss) => !iss.includes("grants write permissions"));

  return {
    file,
    topLevelPermissions,
    jobs,
    hasExplicitMinimalPermissions,
    usesOidc,
    staticSecrets,
    issues,
  };
}

export function checkCiPermissionsAndOidc(tree: string, ciFiles: string[]): CiPermissionsReport {
  const ghaFiles = ciFiles.filter((f) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(f));
  if (ghaFiles.length === 0) {
    return {
      outcome: ciFiles.length > 0 ? "unknown" : "not_met",
      workflows: [],
      hasMinimalPermissions: false,
      usesOidc: false,
      staticSecrets: [],
      issues: [
        ciFiles.length > 0
          ? `CI workflows (${ciFiles.join(", ")}) are not GitHub Actions; minimal job permissions must be verified on that CI provider`
          : "no CI workflow files found to enforce minimal permissions or OIDC",
      ],
    };
  }

  const workflows = ghaFiles.map((f) => auditGithubWorkflowPermissions(f, readText(join(tree, f))));
  const allIssues = workflows.flatMap((w) => w.issues);
  const allStaticSecrets = [...new Set(workflows.flatMap((w) => w.staticSecrets))].sort();
  const hasMinimalPermissions = workflows.every((w) => w.hasExplicitMinimalPermissions);
  const usesOidc = workflows.some((w) => w.usesOidc);

  return {
    outcome: allIssues.length === 0 ? "pass" : "not_met",
    workflows,
    hasMinimalPermissions,
    usesOidc,
    staticSecrets: allStaticSecrets,
    issues: allIssues,
  };
}

// ---------------------------------------------------------------------------
// 4. Unified safety.blast_radius evaluation
// ---------------------------------------------------------------------------

export interface BlastRadiusOptions {
  branchProtection?: BranchProtectionSnapshot | null;
  files?: string[];
}

export function evaluateBlastRadius(tree: string, profile: Pick<Profile, "ciFiles">, opts: BlastRadiusOptions = {}): BlastRadiusReport {
  const files = (opts.files ?? listFiles(tree, { includeHidden: true })).filter((f) => !ownSkillPath(f));
  const branchProtection = checkBranchProtection(tree, files, opts.branchProtection ?? null);
  const codeowners = checkCodeownersCoverage(tree, files);
  const ciPermissions = checkCiPermissionsAndOidc(tree, profile.ciFiles);

  const issues: BlastRadiusIssue[] = [];
  if (branchProtection.outcome !== "pass") {
    for (const detail of branchProtection.issues) {
      issues.push({
        area: "branch_protection",
        file: branchProtection.sourceFile ?? ".github/rulesets",
        detail,
        severity: branchProtection.outcome === "not_met" ? "high" : "medium",
      });
    }
  }
  if (codeowners.outcome !== "pass") {
    for (const detail of codeowners.issues) {
      issues.push({
        area: "codeowners",
        file: codeowners.file ?? ".github/CODEOWNERS",
        detail,
        severity: "high",
      });
    }
  }
  if (ciPermissions.outcome !== "pass") {
    for (const detail of ciPermissions.issues) {
      issues.push({
        area: detail.includes("OIDC") ? "oidc" : "ci_permissions",
        file: ciPermissions.workflows.find((w) => w.issues.includes(detail))?.file ?? ".github/workflows",
        detail,
        severity: detail.includes("write-all") || detail.includes("static long-lived secrets") ? "high" : "medium",
      });
    }
  }

  const anyNotMet = branchProtection.outcome === "not_met" || codeowners.outcome === "not_met" || ciPermissions.outcome === "not_met";
  const allPass = branchProtection.outcome === "pass" && codeowners.outcome === "pass" && ciPermissions.outcome === "pass";
  const outcome: BlastRadiusOutcome = anyNotMet ? "not_met" : allPass ? "pass" : "unknown";

  const summaryParts: string[] = [];
  if (branchProtection.outcome === "pass") summaryParts.push("branch protection enforced");
  else summaryParts.push(`branch protection ${branchProtection.outcome}`);
  if (codeowners.outcome === "pass") summaryParts.push(`CODEOWNERS covers all ${codeowners.checked.length} sensitive path(s)`);
  else summaryParts.push(`${codeowners.uncovered.length} sensitive path(s) uncovered in CODEOWNERS`);
  if (ciPermissions.outcome === "pass") {
    summaryParts.push(`CI minimal permissions verified${ciPermissions.usesOidc ? " with OIDC" : ""}`);
  } else {
    summaryParts.push(`CI permissions/OIDC ${ciPermissions.outcome}`);
  }

  return {
    checkId: "safety.blast_radius",
    outcome,
    branchProtection,
    codeowners,
    ciPermissions,
    issues,
    summary: summaryParts.join("; "),
  };
}

export function blastRadiusFindings(report: BlastRadiusReport): SafetyFinding[] {
  return report.issues.map((issue, idx) => ({
    id: `br-${String(idx + 1).padStart(3, "0")}`,
    kind: issue.area === "oidc" ? "credential_needed" : "deploy_publish",
    file: issue.file,
    detail: issue.detail,
    blocking: false,
    rule: "blast-radius",
  }));
}
