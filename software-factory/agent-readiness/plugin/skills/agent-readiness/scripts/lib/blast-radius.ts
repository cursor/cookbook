import { isDatabaseMigrationFile } from "./discover/inventory.ts";
import { isNonProductPath } from "./languages/test-paths.ts";
import { hasBuildkiteTopLevelSteps } from "./plan/ci.ts";
import { hasLiteralPrivateKey } from "./secrets.ts";
import type { Profile, SafetyFinding } from "./types.ts";
import { listFiles, ownSkillPath, readInTreeRegularFile } from "./util.ts";

export type BlastRadiusOutcome = "pass" | "not_met" | "unknown";
export type SensitivePathCategory = "cursor_config" | "readiness_policy" | "auth" | "migrations" | "infra";

export interface BranchProtectionSnapshot {
  branch: string;
  requirePullRequest: boolean;
  requiredStatusChecks: string[];
  allowForcePushes: boolean;
  allowDeletions?: boolean;
  enforceAdmins?: boolean;
  sourceLabel?: string;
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
  agenticOwnersFiles?: string[];
}

export interface WorkflowPermissionAudit {
  file: string;
  topLevelPermissions: string | Record<string, string> | null;
  jobs: { name: string; permissions: string | Record<string, string> | null; isDeploy: boolean; uploadsSarif?: boolean; hasEnvironmentGate: boolean }[];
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
    const rawText = readInTreeRegularFile(tree, rulesetFile);
    if (rawText !== null) {
      try {
        const raw = JSON.parse(rawText) as Record<string, unknown>;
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
  }

  const settingsFile = files.find((f) => /^\.github\/settings\.ya?ml$/i.test(f));
  if (settingsFile) {
    const text = readInTreeRegularFile(tree, settingsFile);
    if (text === null) return null;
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
// 2. CODEOWNERS & .agentic-owners/policy.yml coverage over sensitive paths
// ---------------------------------------------------------------------------

const CODEOWNERS_LOCATIONS = ["ORIGIN_CODEOWNERS", ".github/CODEOWNERS", "CODEOWNERS", "docs/CODEOWNERS"];
const OWNER_TOKEN = /^(?:@[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)?|[^\s@]+@[^\s@]+\.[^\s@]+)$/;

export function parseCodeowners(text: string): CodeownersRule[] {
  const rules: CodeownersRule[] = [];
  const lines = text.split("\n");
  lines.forEach((raw, idx) => {
    const clean = raw.replace(/(?<!\\)#.*$/, "").trim();
    if (!clean) return;
    // Skip GitLab/Origin CODEOWNERS section headers like `[Section Name]` or `^[Optional Section]`.
    if (/^\^?\[[^\]]+\](?:\[\d+\])?/.test(clean)) return;
    const tokens = clean.split(/\s+/);
    const pattern = tokens[0];
    if (!pattern) return;
    const owners = tokens.slice(1).filter((t) => OWNER_TOKEN.test(t));
    rules.push({ pattern, owners, line: idx + 1 });
  });
  return rules;
}

function globToRegex(pattern: string): RegExp {
  const normalized = pattern.replace(/^\.\//, "");
  const anchored = normalized.startsWith("/");
  const dirOnly = normalized.endsWith("/");
  const p = normalized.replace(/^\/+/, "").replace(/\/+$/, "");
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

function matchesGlob(pattern: string, relPath: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (p === "*" || p === "**" || p === "**/*" || p === "/") return true;
  return globToRegex(p).test(relPath.replace(/^\/+/, ""));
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

// ---------------------------------------------------------------------------
// 2b. Distributed .agentic-owners/policy.yml (version: 1) parser & evaluator
// ---------------------------------------------------------------------------

export type AgenticOwnersMode = "advisory" | "hard" | "notify";

export interface AgenticOwnersRule {
  name: string;
  paths: string[];
  teams: string[];
  users: string[];
  bots: string[];
  mode: AgenticOwnersMode;
  humanReviewRequired?: boolean;
  requireCurrentApproval?: boolean;
  selfReview?: boolean;
  alwaysApprove: boolean;
  prompt: string | null;
  requiredGates: string[];
  requiredGatesFrom: string[];
  riskOnly: boolean;
}

export interface AgenticOwnersOverride {
  name: string;
  paths: string[];
  teams: string[];
  users: string[];
  selfReview?: boolean;
  skipTeams: string[];
  skipPaths: string[];
}

export interface AgenticOwnersPolicyDoc {
  file: string;
  scopeDir: string;
  scopeDepth: number;
  version: number;
  globalExclusions: string[];
  globalOverrides: AgenticOwnersOverride[];
  policies: AgenticOwnersRule[];
  parseIssues?: string[];
}

export interface AgenticOwnersMatch {
  covered: boolean;
  excluded: boolean;
  owners: string[];
  bots: string[];
  mode: AgenticOwnersMode | null;
  matchedFile: string | null;
  matchedRule: string | null;
  matchedPattern: string | null;
  alwaysApproved: boolean;
  appliedOverride: string | null;
}

const AGENTIC_OWNERS_POLICY_RE = /^(?:.+\/)?\.agentic-owners\/policy\.ya?ml$/i;
const AGENTIC_OWNERS_GENERATED_RE = /(?:^|\/)\.agentic-owners\/generated\//i;

export function findAgenticOwnersPolicies(files: string[]): string[] {
  return files
    .filter((f) => AGENTIC_OWNERS_POLICY_RE.test(f) && !AGENTIC_OWNERS_GENERATED_RE.test(f))
    .sort((a, b) => a.localeCompare(b));
}

function stripYamlComment(raw: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else {
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function unquoteYaml(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"') ? inner.replace(/\\(["\\])/g, "$1") : inner.replace(/''/g, "'");
  }
  return s;
}

function parseInlineYamlArray(raw: string): string[] | null {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      cur += ch;
    } else if (quote === '"') {
      if (ch === "\\" && i + 1 < inner.length) {
        cur += ch + inner[++i];
      } else {
        if (ch === '"') quote = null;
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      const val = unquoteYaml(cur);
      if (val) items.push(val);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = unquoteYaml(cur);
  if (tail) items.push(tail);
  return items;
}

function parseYamlBool(raw: string): boolean | undefined {
  const s = unquoteYaml(raw).toLowerCase();
  if (s === "true") return true;
  if (s === "false") return false;
  return undefined;
}

function scopeDirOfPolicy(file: string): { scopeDir: string; scopeDepth: number } {
  const norm = file.replace(/^\/+/, "");
  const m = norm.match(/^(?:(.+)\/)?\.agentic-owners\/policy\.ya?ml$/i);
  const scopeDir = m?.[1] ? m[1].replace(/\/+$/, "") : "";
  const scopeDepth = scopeDir ? scopeDir.split("/").filter(Boolean).length : 0;
  return { scopeDir, scopeDepth };
}

function readBlockScalar(lines: string[], startIdx: number, parentIndent: number): { value: string; nextIdx: number } {
  const out: string[] = [];
  let i = startIdx;
  while (i < lines.length) {
    const raw = lines[i];
    if (!raw.trim()) {
      out.push("");
      i++;
      continue;
    }
    const ind = raw.length - raw.trimStart().length;
    if (ind <= parentIndent) break;
    out.push(raw.trim());
    i++;
  }
  return { value: out.join("\n").trim(), nextIdx: i };
}

function readStringList(lines: string[], startIdx: number, keyIndent: number): { items: string[]; nextIdx: number } {
  const items: string[] = [];
  let i = startIdx;
  while (i < lines.length) {
    const cleaned = stripYamlComment(lines[i]);
    if (!cleaned.trim()) {
      i++;
      continue;
    }
    const ind = cleaned.length - cleaned.trimStart().length;
    if (ind < keyIndent) break;
    const trimmed = cleaned.trim();
    if (ind === keyIndent && !trimmed.startsWith("-")) break;
    if (!trimmed.startsWith("-")) break;
    const val = unquoteYaml(trimmed.slice(1).trim());
    if (val) items.push(val);
    i++;
  }
  return { items, nextIdx: i };
}

interface RawYamlObject {
  scalars: Record<string, string>;
  lists: Record<string, string[]>;
}

function parseObjectListSection(
  lines: string[],
  startIdx: number,
  sectionIndent: number,
): { objects: RawYamlObject[]; nextIdx: number; issues: string[] } {
  const objects: RawYamlObject[] = [];
  const issues: string[] = [];
  let current: RawYamlObject | null = null;
  let itemDashIndent = -1;
  let itemKeyIndent = -1;
  let i = startIdx;

  while (i < lines.length) {
    const raw = lines[i];
    const cleaned = stripYamlComment(raw);
    if (!cleaned.trim()) {
      i++;
      continue;
    }
    const ind = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();
    const isListItem = trimmed === "-" || trimmed.startsWith("- ");
    if (ind < sectionIndent) break;
    if (ind === sectionIndent && !isListItem) break;
    if (itemDashIndent !== -1 && ind < itemDashIndent) break;

    if (isListItem && (itemDashIndent === -1 || ind === itemDashIndent)) {
      itemDashIndent = ind;
      itemKeyIndent = -1;
      current = { scalars: {}, lists: {} };
      objects.push(current);
      const afterDash = trimmed.slice(1);
      const rest = afterDash.trim();
      if (rest) {
        if (rest.startsWith("{")) {
          issues.push(`line ${i + 1}: flow-mapping entry is not supported by the zero-dependency policy parser`);
          i++;
          continue;
        }
        const leadingSpaces = afterDash.length - afterDash.trimStart().length;
        const keyCol = ind + 1 + leadingSpaces;
        itemKeyIndent = keyCol;
        const kv = rest.match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/);
        if (kv) {
          const [, key, valRaw] = kv;
          const inlineArr = parseInlineYamlArray(valRaw);
          if (inlineArr !== null) {
            current.lists[key] = inlineArr;
            i++;
            continue;
          }
          if (/^[|>][-+]?$/.test(valRaw.trim())) {
            const block = readBlockScalar(lines, i + 1, keyCol);
            current.scalars[key] = block.value;
            i = block.nextIdx;
            continue;
          }
          if (!valRaw.trim()) {
            const list = readStringList(lines, i + 1, keyCol);
            current.lists[key] = list.items;
            i = list.nextIdx;
            continue;
          }
          current.scalars[key] = unquoteYaml(valRaw);
        }
      }
      i++;
      continue;
    }

    if (!current || ind <= itemDashIndent) {
      i++;
      continue;
    }
    if (itemKeyIndent === -1) itemKeyIndent = ind;
    if (ind !== itemKeyIndent) {
      i++;
      continue;
    }

    if (trimmed.startsWith("<<:") || /^\*[A-Za-z0-9_-]+$/.test(trimmed)) {
      issues.push(`line ${i + 1}: YAML merge/alias syntax is not supported by the zero-dependency policy parser`);
      i++;
      continue;
    }

    const kv = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/);
    if (!kv) {
      i++;
      continue;
    }
    const [, key, valRaw] = kv;
    const inlineArr = parseInlineYamlArray(valRaw);
    if (inlineArr !== null) {
      current.lists[key] = inlineArr;
      i++;
      continue;
    }
    if (/^[|>][-+]?$/.test(valRaw.trim())) {
      const block = readBlockScalar(lines, i + 1, ind);
      current.scalars[key] = block.value;
      i = block.nextIdx;
      continue;
    }
    if (!valRaw.trim()) {
      const list = readStringList(lines, i + 1, ind);
      current.lists[key] = list.items;
      i = list.nextIdx;
      continue;
    }
    current.scalars[key] = unquoteYaml(valRaw);
    i++;
  }

  return { objects, nextIdx: i, issues };
}

function collectOwnerField(obj: RawYamlObject, singular: string, plural: string): string[] {
  const out: string[] = [];
  if (obj.scalars[singular]) out.push(obj.scalars[singular]);
  if (obj.lists[singular]) out.push(...obj.lists[singular]);
  if (obj.lists[plural]) out.push(...obj.lists[plural]);
  if (obj.scalars[plural]) out.push(obj.scalars[plural]);
  return [...new Set(out.map((s) => s.trim()).filter(Boolean))];
}

function toMode(raw: string | undefined, humanReviewRequired?: boolean): AgenticOwnersMode {
  if (raw === undefined || !raw.trim()) {
    return humanReviewRequired === true ? "hard" : "advisory";
  }
  const m = raw.trim().toLowerCase();
  if (m === "advisory" || m === "notify" || m === "hard") return m;
  return humanReviewRequired === true ? "hard" : "advisory";
}

export function parseAgenticOwnersPolicy(file: string, text: string): AgenticOwnersPolicyDoc {
  const { scopeDir, scopeDepth } = scopeDirOfPolicy(file);
  const isRoot = scopeDepth === 0;
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  let version = 1;
  let globalExclusions: string[] = [];
  const globalOverrides: AgenticOwnersOverride[] = [];
  const policies: AgenticOwnersRule[] = [];
  const parseIssues: string[] = [];

  let i = 0;
  while (i < lines.length) {
    const cleaned = stripYamlComment(lines[i]);
    if (!cleaned.trim()) {
      i++;
      continue;
    }
    const ind = cleaned.length - cleaned.trimStart().length;
    if (ind !== 0) {
      i++;
      continue;
    }
    const kv = cleaned.trim().match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/);
    if (!kv) {
      i++;
      continue;
    }
    const [, key, valRaw] = kv;
    if (key === "version") {
      const parsed = Number(unquoteYaml(valRaw));
      if (Number.isFinite(parsed)) version = parsed;
      i++;
      continue;
    }
    if (key === "global_exclusions") {
      const inlineArr = parseInlineYamlArray(valRaw);
      if (inlineArr !== null) {
        if (isRoot) globalExclusions = inlineArr;
        i++;
      } else {
        const list = readStringList(lines, i + 1, 0);
        if (isRoot) globalExclusions = list.items;
        i = list.nextIdx;
      }
      continue;
    }
    if (key === "global_overrides") {
      const parsed = parseObjectListSection(lines, i + 1, 0);
      parseIssues.push(...parsed.issues);
      if (isRoot) {
        for (const obj of parsed.objects) {
          const paths = obj.lists.paths ?? (obj.scalars.paths ? [obj.scalars.paths] : []);
          const teams = collectOwnerField(obj, "team", "teams");
          const users = collectOwnerField(obj, "user", "users");
          const skipTeams = obj.lists.skip_teams ?? (obj.scalars.skip_teams ? [obj.scalars.skip_teams] : []);
          const skipPaths = obj.lists.skip_paths ?? (obj.scalars.skip_paths ? [obj.scalars.skip_paths] : []);
          globalOverrides.push({
            name: obj.scalars.name ?? "global-override",
            paths,
            teams,
            users,
            selfReview: obj.scalars.self_review !== undefined ? parseYamlBool(obj.scalars.self_review) : undefined,
            skipTeams,
            skipPaths,
          });
        }
      }
      i = parsed.nextIdx;
      continue;
    }
    if (key === "policies") {
      const parsed = parseObjectListSection(lines, i + 1, 0);
      parseIssues.push(...parsed.issues);
      for (const obj of parsed.objects) {
        const paths = obj.lists.paths ?? (obj.scalars.paths ? [obj.scalars.paths] : []);
        const teams = collectOwnerField(obj, "team", "teams");
        const users = collectOwnerField(obj, "user", "users");
        const bots = collectOwnerField(obj, "bot", "bots");
        const alwaysApprove = parseYamlBool(obj.scalars.always_approve ?? "") === true;
        const prompt = obj.scalars.prompt?.trim() ? obj.scalars.prompt.trim() : null;
        const hasAnyOwners = teams.length > 0 || users.length > 0 || bots.length > 0;
        const riskOnly = Boolean(prompt) && !hasAnyOwners && !alwaysApprove;
        const humanReviewRequired =
          obj.scalars.human_review_required !== undefined ? parseYamlBool(obj.scalars.human_review_required) : undefined;
        policies.push({
          name: obj.scalars.name ?? "unnamed-policy",
          paths,
          teams,
          users,
          bots,
          mode: toMode(obj.scalars.mode, humanReviewRequired),
          humanReviewRequired,
          requireCurrentApproval: obj.scalars.require_current_approval !== undefined ? parseYamlBool(obj.scalars.require_current_approval) : undefined,
          selfReview: obj.scalars.self_review !== undefined ? parseYamlBool(obj.scalars.self_review) : undefined,
          alwaysApprove,
          prompt,
          requiredGates: obj.lists.required_gates ?? (obj.scalars.required_gates ? [obj.scalars.required_gates] : []),
          requiredGatesFrom: obj.lists.required_gates_from ?? (obj.scalars.required_gates_from ? [obj.scalars.required_gates_from] : []),
          riskOnly,
        });
      }
      i = parsed.nextIdx;
      continue;
    }
    i++;
  }

  return {
    file,
    scopeDir,
    scopeDepth,
    version,
    globalExclusions,
    globalOverrides,
    policies,
    ...(parseIssues.length > 0 ? { parseIssues } : {}),
  };
}

function formatAgenticOwners(teams: string[], users: string[]): string[] {
  return [...new Set([...teams.map((t) => (t.startsWith("@") ? t : `team:${t}`)), ...users])];
}

// Evaluates distributed `.agentic-owners/policy.yml` documents for a repo-relative file path.
// Precedence:
// 1. Root `global_exclusions`
// 2. Deepest-directory policy file whose non-`riskOnly` rule matches `paths` (relative to scopeDir);
//    last matching non-`riskOnly` rule within that file wins.
// 3. Root `global_overrides` (respecting `skip_paths` and `skip_teams`) when uncovered or advisory,
//    unless the winning rule sets `always_approve: true`.
export function matchAgenticOwners(docs: AgenticOwnersPolicyDoc[], relPath: string): AgenticOwnersMatch {
  const norm = relPath.replace(/^\/+/, "");
  const rootDoc = docs.find((d) => d.scopeDepth === 0) ?? null;

  if (rootDoc && rootDoc.globalExclusions.some((pat) => matchesGlob(pat, norm))) {
    return {
      covered: false,
      excluded: true,
      owners: [],
      bots: [],
      mode: null,
      matchedFile: rootDoc.file,
      matchedRule: null,
      matchedPattern: rootDoc.globalExclusions.find((pat) => matchesGlob(pat, norm)) ?? null,
      alwaysApproved: false,
      appliedOverride: null,
    };
  }

  const scoped = docs
    .filter((d) => d.scopeDir === "" || norm === d.scopeDir || norm.startsWith(`${d.scopeDir}/`))
    .sort((a, b) => b.scopeDepth - a.scopeDepth || a.file.localeCompare(b.file));

  let winningDoc: AgenticOwnersPolicyDoc | null = null;
  let winningRule: AgenticOwnersRule | null = null;
  let winningPattern: string | null = null;

  for (const doc of scoped) {
    const localPath = doc.scopeDir ? norm.slice(doc.scopeDir.length + 1) : norm;
    let fileWinner: { rule: AgenticOwnersRule; pattern: string } | null = null;
    for (const rule of doc.policies) {
      if (rule.riskOnly) continue;
      const hit = rule.paths.find((pat) => matchesGlob(pat, localPath));
      if (hit) fileWinner = { rule, pattern: hit };
    }
    if (fileWinner) {
      winningDoc = doc;
      winningRule = fileWinner.rule;
      winningPattern = fileWinner.pattern;
      break;
    }
  }

  if (winningRule?.alwaysApprove) {
    return {
      covered: false,
      excluded: false,
      owners: [],
      bots: [...winningRule.bots],
      mode: winningRule.mode,
      matchedFile: winningDoc?.file ?? null,
      matchedRule: winningRule.name,
      matchedPattern: winningPattern,
      alwaysApproved: true,
      appliedOverride: null,
    };
  }

  const ruleOwners = winningRule ? formatAgenticOwners(winningRule.teams, winningRule.users) : [];
  const ruleCovers = Boolean(winningRule && ruleOwners.length > 0 && winningRule.mode !== "notify");
  const ruleTeamsLower = new Set((winningRule?.teams ?? []).map((t) => t.toLowerCase()));

  let overrideMatch: { override: AgenticOwnersOverride; pattern: string; owners: string[] } | null = null;
  if (rootDoc && (!ruleCovers || winningRule?.mode === "advisory")) {
    for (const ov of rootDoc.globalOverrides) {
      if (ov.skipPaths.some((pat) => matchesGlob(pat, norm))) continue;
      if (ov.skipTeams.some((t) => ruleTeamsLower.has(t.toLowerCase()))) continue;
      const hit = ov.paths.find((pat) => matchesGlob(pat, norm));
      if (!hit) continue;
      const ovOwners = formatAgenticOwners(ov.teams, ov.users);
      if (ovOwners.length > 0) {
        overrideMatch = { override: ov, pattern: hit, owners: ovOwners };
      }
    }
  }

  if (overrideMatch) {
    const combinedOwners = [...new Set([...ruleOwners, ...overrideMatch.owners])];
    return {
      covered: true,
      excluded: false,
      owners: combinedOwners,
      bots: winningRule ? [...winningRule.bots] : [],
      mode: winningRule?.mode ?? "hard",
      matchedFile: winningDoc?.file ?? rootDoc?.file ?? null,
      matchedRule: winningRule?.name ?? overrideMatch.override.name,
      matchedPattern: winningPattern ?? overrideMatch.pattern,
      alwaysApproved: false,
      appliedOverride: overrideMatch.override.name,
    };
  }

  return {
    covered: ruleCovers,
    excluded: false,
    owners: ruleCovers ? ruleOwners : [],
    bots: winningRule ? [...winningRule.bots] : [],
    mode: winningRule?.mode ?? null,
    matchedFile: winningDoc?.file ?? null,
    matchedRule: winningRule?.name ?? null,
    matchedPattern: winningPattern,
    alwaysApproved: false,
    appliedOverride: null,
  };
}

const SENSITIVE_CATEGORIES: { category: SensitivePathCategory; match: (f: string, tree?: string) => boolean; representative: (matched: string[]) => string }[] = [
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
    match: (f) =>
      !/\.(?:md|mdx|rst|txt)$/i.test(f) &&
      (/(^|\/)(?:auth|authentication|authorization|rbac|acl|oauth|security|iam)\//i.test(f) ||
        /(^|\/)(?:auth|rbac|permissions)\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php)$/i.test(f)),
    representative: (xs) => xs[0],
  },
  {
    category: "migrations",
    match: (f, tree) => isDatabaseMigrationFile(f, tree),
    representative: (xs) => xs[0],
  },
  {
    category: "infra",
    match: (f) =>
      !/\.(?:md|mdx|rst|txt)$/i.test(f) &&
      !/(?:^|\/)CODEOWNERS$/i.test(f) &&
      (/(^|\/)(?:\.github\/workflows|infra|infrastructure|terraform|k8s|kubernetes|helm|deploy)\//i.test(f) ||
        /(^|\/)(?:Dockerfile(?:\.[\w.-]+)?|[^/]+\.tf)$/.test(f)),
    representative: (xs) => xs.find((f) => f.startsWith(".github/workflows/")) ?? xs[0],
  },
];

export function checkCodeownersCoverage(tree: string, files: string[]): CodeownersReport {
  let coFile: string | null = null;
  let coText: string | null = null;
  for (const rel of CODEOWNERS_LOCATIONS) {
    const text = readInTreeRegularFile(tree, rel);
    if (text !== null) {
      coFile = rel;
      coText = text;
      break;
    }
  }
  const aoEntries: { rel: string; text: string }[] = [];
  for (const rel of findAgenticOwnersPolicies(files)) {
    const text = readInTreeRegularFile(tree, rel);
    if (text !== null) aoEntries.push({ rel, text });
  }
  const aoFiles = aoEntries.map((e) => e.rel);
  const targets: { category: SensitivePathCategory; path: string }[] = [];
  for (const cat of SENSITIVE_CATEGORIES) {
    // An examples/auth/ demo or a docs snippet is no production path to own.
    const hits = files.filter((f) => cat.match(f, tree) && !isNonProductPath(f)).sort();
    if (hits.length > 0) {
      targets.push({ category: cat.category, path: cat.representative(hits) });
    }
  }

  if (!coFile && aoFiles.length === 0) {
    return {
      outcome: "not_met",
      file: null,
      rulesCount: 0,
      checked: targets.map((t) => ({ ...t, covered: false, owners: [], matchedPattern: null })),
      uncovered: targets,
      issues: ["no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml)"],
    };
  }

  const coRules = coText !== null ? parseCodeowners(coText) : [];
  const aoDocs = aoEntries.map(({ rel, text }) => parseAgenticOwnersPolicy(rel, text));
  const aoOwnerRuleCount = aoDocs.reduce(
    (sum, doc) =>
      sum +
      doc.policies.filter(
        (p) => !p.riskOnly && !p.alwaysApprove && p.mode !== "notify" && p.paths.length > 0 && (p.teams.length > 0 || p.users.length > 0),
      ).length +
      doc.globalOverrides.filter((o) => o.paths.length > 0 && (o.teams.length > 0 || o.users.length > 0)).length,
    0,
  );
  const totalRules = coRules.length + aoOwnerRuleCount;
  const primaryFile = coFile ?? (aoFiles.includes(".agentic-owners/policy.yml") ? ".agentic-owners/policy.yml" : aoFiles[0]);

  const checked: SensitivePathCoverage[] = targets.map((t) => {
    const coMatch = coRules.length > 0 ? matchCodeowners(coRules, t.path) : { owners: [], pattern: null };
    const aoMatch = aoDocs.length > 0 ? matchAgenticOwners(aoDocs, t.path) : null;
    if (coMatch.owners.length > 0) {
      return { category: t.category, path: t.path, covered: true, owners: coMatch.owners, matchedPattern: coMatch.pattern };
    }
    if (aoMatch?.covered) {
      return { category: t.category, path: t.path, covered: true, owners: aoMatch.owners, matchedPattern: aoMatch.matchedPattern };
    }
    return { category: t.category, path: t.path, covered: false, owners: [], matchedPattern: coMatch.pattern ?? aoMatch?.matchedPattern ?? null };
  });
  const uncovered = checked.filter((c) => !c.covered).map((c) => ({ category: c.category, path: c.path }));
  const sourceLabel = coFile && aoFiles.length > 0 ? `${coFile} / .agentic-owners/policy.yml` : primaryFile;
  const issues = uncovered.map((u) => `${sourceLabel} has no owner covering sensitive path ${u.path} (${u.category})`);
  if (totalRules === 0) {
    issues.push(`${primaryFile} has no owner rules`);
  }
  for (const doc of aoDocs) {
    for (const pi of doc.parseIssues ?? []) {
      issues.push(`${doc.file}: ${pi}`);
    }
  }

  return {
    outcome: totalRules === 0 || uncovered.length > 0 ? "not_met" : "pass",
    file: primaryFile,
    rulesCount: totalRules,
    checked,
    uncovered,
    issues,
    ...(aoFiles.length > 0 ? { agenticOwnersFiles: aoFiles } : {}),
  };
}

// ---------------------------------------------------------------------------
// 3. CI job minimal permissions & OIDC usage
// ---------------------------------------------------------------------------

// A job ships something when its name says so or a step does: a deploy or publish command, a cloud
// login, a release action, or a `run:` script/target invoking deploy/publish/release. The bare
// words in a comment ("both projects publish static binaries"), a download URL
// (".../releases/download/...") or an unrelated input key (`cosign-release:`) don't.
const DEPLOY_STEP_RE = /\b(terraform\s+apply|kubectl\s+apply|helm\s+(?:upgrade|install)|vercel\s+[^\n]*--prod|fly(?:ctl)?\s+deploy|(?:npm|pnpm|yarn|cargo|poetry|uv|gem|dotnet\s+nuget)\s+(?:[\w-]+\s+)*publish|twine\s+upload|gh\s+release\s+(?:create|upload)|docker\s+(?:image\s+)?push|aws-actions\/configure-aws-credentials|google-github-actions\/auth|azure\/login|actions\/deploy-pages|pypa\/gh-action-pypi-publish|softprops\/action-gh-release|ncipollo\/release-action)\b|goreleaser\/goreleaser-action[^\n]*(?:\n[^\n]*)*\bargs\s*:(?![^\n]*--snapshot\b)[^\n]*\brelease\b|^\s*-?\s*run:\s*(?![|>])[^\n]*\b(?:deploy|publish|release)\b/im;
const RUN_BLOCK_DEPLOY_RE = /(?:^|[\s;&|])(?:(?:(?:ba|z|da|k)?sh|python3?|node)\s+)?(?:\.\/)?[\w./-]*(?:deploy|publish|release)[\w.-]*\.(?:sh|bash|py|mjs|cjs|js|ts|rb)\b|(?:^|[\s;&|])(?:make|just|task|rake|npm\s+run|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+(?:-[^\s]+\s+)*[\w:./-]*(?:deploy|publish|release)[\w:./-]*\b|(?:^|[\s;&|])goreleaser\s+release\b(?![^\n]*--snapshot\b)/i;
const DEPLOY_JOB_NAME = /^(?:deploy|publish|release)\b/i;
// The code-scanning upload that `security-events: write` exists for (CodeQL, Scorecard, Zizmor, or
// an upload step carrying `sarif_file:` / `upload-sarif`): the minimal scope for the job, not a
// broad one. Writing a local `.sarif` artifact without an upload action doesn't waive it.
const SARIF_UPLOAD_RE = /codeql-action\/(?:upload-sarif|analyze)\b|zizmorcore\/zizmor-action\b|\bupload-sarif\b|\bsarif_file\s*:|(?:scorecard-action[\s\S]*\bpublish_results\s*:\s*true\b|\bpublish_results\s*:\s*true\b[\s\S]*scorecard-action)/i;

const withoutComments = (body: string) => body.split("\n").map((l) => (/^\s*#/.test(l) ? "" : l.replace(/\s+#.*$/, ""))).join("\n");

function hasRunBlockDeploy(bodyLines: string[]): boolean {
  for (let i = 0; i < bodyLines.length; i++) {
    const raw = bodyLines[i];
    const m = raw.match(/^(\s*)(?:-\s+)?run:\s*([|>][-+]?)\s*(?:#.*)?$/);
    if (!m) continue;
    const baseIndent = m[1].length + (/^\s*-\s+/.test(raw) ? 2 : 0);
    for (let j = i + 1; j < bodyLines.length; j++) {
      const line = bodyLines[j];
      if (!line.trim()) continue;
      const indent = line.length - line.trimStart().length;
      if (indent <= baseIndent) break;
      const code = line.trim().replace(/^#.*$/, "").replace(/\s+#.*$/, "").replace(/https?:\/\/\S+/g, "");
      if (code && RUN_BLOCK_DEPLOY_RE.test(code)) return true;
    }
  }
  return false;
}
const OIDC_ACTION_RE = /\b(aws-actions\/configure-aws-credentials|google-github-actions\/auth|azure\/login|workload_identity_provider|role-to-assume|--provenance|id-token\s*:\s*write)\b/i;
const STATIC_CLOUD_SECRET_RE = /\$\{\{\s*secrets\.(AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|GCP_SA_KEY|GOOGLE_CREDENTIALS|AZURE_CREDENTIALS|DEPLOY_KEY|PROD_[A-Z0-9_]+)\s*\}\}/g;
const BROAD_WRITE_SCOPES = new Set(["contents", "packages", "deployments", "actions", "security-events", "administration"]);

function parsePermissionsBlock(lines: string[], startIdx: number): { value: string | Record<string, string>; nextIdx: number } {
  const first = lines[startIdx].trim().replace(/\s+#.*$/, "").trim();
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
    const stripped = withoutComments(joined);
    jobs.push({
      name: currentJob.name,
      permissions: currentJob.permissions,
      isDeploy: DEPLOY_JOB_NAME.test(currentJob.name) || DEPLOY_STEP_RE.test(stripped.replace(/https?:\/\/\S+/g, "")) || hasRunBlockDeploy(currentJob.body),
      uploadsSarif: SARIF_UPLOAD_RE.test(stripped),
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

    if (indent === 0 && /^jobs\s*:\s*(?:#.*)?$/.test(trimmed)) {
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
      const m = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*(?:#.*)?$/);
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

  let allJobsExplicit = topLevelPermissions !== null || jobs.length > 0;
  for (const job of jobs) {
    const effective = job.permissions ?? topLevelPermissions;
    if (effective === null) {
      allJobsExplicit = false;
    }
    if (isWriteAll(job.permissions)) {
      issues.push(`${file} job "${job.name}" grants permissions: write-all`);
    }
    if (!job.isDeploy) {
      const broad = broadWriteScopesIn(job.permissions ?? topLevelPermissions).filter((scope) => !(scope === "security-events" && job.uploadsSarif));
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

const ORIGIN_CI_OIDC_RE = /\b(?:gcpAuth|awsOidc|ecrLogin|oidcToken|workloadIdentity|workload_identity_provider)\b/i;
const ORIGIN_CI_EGRESS_RE = /\begress\s*:\s*(?:\{|["'])/;
const ORIGIN_CI_ALLOW_ALL_EGRESS_RE = /\begress\s*:\s*["']allow-all["']|\ballowAll\s*:\s*true\b/i;
const BUILDKITE_OIDC_RE = /\b(?:aws-assume-role-with-web-identity|gcp-workload-identity-federation|vault-secrets|oidc)\b/i;
const BUILDKITE_ISOLATION_RE =
  /\b(?:runAsNonRoot\s*:\s*true|allowPrivilegeEscalation\s*:\s*false|readOnlyRootFilesystem\s*:\s*true|mount-buildkite-agent\s*:\s*false)\b/i;
const HARDCODED_STATIC_SECRET_RE =
  /\b(AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|GCP_SA_KEY|GOOGLE_CREDENTIALS|AZURE_CREDENTIALS)\s*[:=]\s*(["']?)([^"'$\s#,;}\])]{12,})\2/g;
const LITERAL_AWS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/;
const ORIGIN_STATIC_SECRET_REF_RE = /\bsecrets\.(AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|GCP_SA_KEY|GOOGLE_CREDENTIALS|AZURE_CREDENTIALS)\b/g;

function isSecretReferenceValue(value: string, quoted: boolean): boolean {
  if (LITERAL_AWS_KEY_RE.test(value)) return false;
  if (/^[A-Z][A-Z0-9_]+$/.test(value)) return true;
  if (!quoted) {
    if (/^[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)+$/.test(value)) return true;
    if (/^[A-Za-z_][\w.]*\([^)]*\)$/.test(value)) return true;
  }
  return false;
}

function stripTsCommentsSimple(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

export function auditOriginCiPermissions(file: string, text: string): WorkflowPermissionAudit {
  const stripped = stripTsCommentsSimple(text);
  const hasEgressConfig = ORIGIN_CI_EGRESS_RE.test(stripped);
  const usesOidc = ORIGIN_CI_OIDC_RE.test(stripped);
  const hardcodedSecretsSet = new Set<string>();
  const refSecretsSet = new Set<string>();
  for (const m of stripped.matchAll(HARDCODED_STATIC_SECRET_RE)) {
    if (!isSecretReferenceValue(m[3], Boolean(m[2]))) hardcodedSecretsSet.add(m[1]);
  }
  for (const m of stripped.matchAll(ORIGIN_STATIC_SECRET_REF_RE)) refSecretsSet.add(m[1]);
  if (LITERAL_AWS_KEY_RE.test(stripped)) hardcodedSecretsSet.add("AWS_ACCESS_KEY_ID");
  if (hasLiteralPrivateKey(stripped)) hardcodedSecretsSet.add("PRIVATE_KEY");
  const hardcodedSecrets = [...hardcodedSecretsSet].sort();
  const refOnlySecrets = [...refSecretsSet].filter((s) => !hardcodedSecretsSet.has(s)).sort();
  const staticSecrets = [...new Set([...hardcodedSecretsSet, ...refSecretsSet])].sort();

  const issues: string[] = [];
  if (ORIGIN_CI_ALLOW_ALL_EGRESS_RE.test(stripped)) {
    issues.push(`${file} disables Origin CI egress isolation (allow-all egress)`);
  }
  // Never let OIDC usage suppress findings for hardcoded static credentials.
  if (hardcodedSecrets.length > 0) {
    issues.push(`${file} contains hardcoded static long-lived secrets (${hardcodedSecrets.join(", ")})`);
  }
  if (refOnlySecrets.length > 0 && !usesOidc) {
    issues.push(`${file} uses static long-lived secrets (${refOnlySecrets.join(", ")}) instead of ephemeral OIDC`);
  }

  return {
    file,
    topLevelPermissions: hasEgressConfig ? "egress-scoped" : "origin-sandbox",
    jobs: [],
    hasExplicitMinimalPermissions: issues.length === 0,
    usesOidc,
    staticSecrets,
    issues,
  };
}

export function auditBuildkitePermissions(file: string, text: string): WorkflowPermissionAudit {
  const stripped = withoutComments(text);
  const usesOidc = BUILDKITE_OIDC_RE.test(stripped);
  const hasExplicitIsolation = usesOidc || BUILDKITE_ISOLATION_RE.test(stripped);
  const staticSecretsSet = new Set<string>();
  for (const m of stripped.matchAll(HARDCODED_STATIC_SECRET_RE)) {
    if (!isSecretReferenceValue(m[3], Boolean(m[2]))) staticSecretsSet.add(m[1]);
  }
  if (LITERAL_AWS_KEY_RE.test(stripped)) staticSecretsSet.add("AWS_ACCESS_KEY_ID");
  if (hasLiteralPrivateKey(stripped)) staticSecretsSet.add("PRIVATE_KEY");
  const staticSecrets = [...staticSecretsSet].sort();

  const issues: string[] = [];
  if (staticSecrets.length > 0) {
    issues.push(`${file} uses static long-lived secrets (${staticSecrets.join(", ")}) instead of ephemeral OIDC`);
  }

  return {
    file,
    topLevelPermissions: usesOidc ? "buildkite-oidc" : hasExplicitIsolation ? "buildkite-isolated" : null,
    jobs: [],
    hasExplicitMinimalPermissions: issues.length === 0 && hasExplicitIsolation,
    usesOidc,
    staticSecrets,
    issues,
  };
}

const BUILDKITE_PIPELINE_RE = /^\.buildkite\/(?:.+\/)?[^/]+\.ya?ml$/i;
const BUILDKITE_EXCLUDED_RE = /^\.buildkite\/(?:.+\/)?(?:tests?|testdata|fixtures?|__fixtures__|__tests__)\//i;

export function checkCiPermissionsAndOidc(tree: string, ciFiles: string[]): CiPermissionsReport {
  const ghaEntries: { file: string; text: string }[] = [];
  const originCiEntries: { file: string; text: string }[] = [];
  const buildkiteEntries: { file: string; text: string }[] = [];

  for (const f of ciFiles) {
    if (/^\.github\/workflows\/[^/]+\.ya?ml$/i.test(f)) {
      const text = readInTreeRegularFile(tree, f);
      if (text !== null) ghaEntries.push({ file: f, text });
    } else if (/(^|\/)origin\.ci\.ts$/.test(f)) {
      const text = readInTreeRegularFile(tree, f);
      if (text !== null) originCiEntries.push({ file: f, text });
    } else if (BUILDKITE_PIPELINE_RE.test(f) && !BUILDKITE_EXCLUDED_RE.test(f)) {
      const text = readInTreeRegularFile(tree, f);
      if (text !== null && hasBuildkiteTopLevelSteps(text)) {
        buildkiteEntries.push({ file: f, text });
      }
    }
  }

  if (ghaEntries.length === 0 && originCiEntries.length === 0 && buildkiteEntries.length === 0) {
    return {
      outcome: ciFiles.length > 0 ? "unknown" : "not_met",
      workflows: [],
      hasMinimalPermissions: false,
      usesOidc: false,
      staticSecrets: [],
      issues: [
        ciFiles.length > 0
          ? `CI workflows (${ciFiles.join(", ")}) are not GitHub Actions, Origin CI, or Buildkite pipelines; minimal job permissions must be verified on that CI provider`
          : "no CI workflow files found to enforce minimal permissions or OIDC",
      ],
    };
  }

  const workflows: WorkflowPermissionAudit[] = [
    ...ghaEntries.map(({ file, text }) => auditGithubWorkflowPermissions(file, text)),
    ...originCiEntries.map(({ file, text }) => auditOriginCiPermissions(file, text)),
    ...buildkiteEntries.map(({ file, text }) => auditBuildkitePermissions(file, text)),
  ];
  const allIssues = workflows.flatMap((w) => w.issues);
  const allStaticSecrets = [...new Set(workflows.flatMap((w) => w.staticSecrets))].sort();
  const hasMinimalPermissions = workflows.every((w) => w.hasExplicitMinimalPermissions);
  const usesOidc = workflows.some((w) => w.usesOidc);

  if (allIssues.length > 0) {
    return {
      outcome: "not_met",
      workflows,
      hasMinimalPermissions,
      usesOidc,
      staticSecrets: allStaticSecrets,
      issues: allIssues,
    };
  }

  if (!hasMinimalPermissions) {
    const unverified = workflows.filter((w) => !w.hasExplicitMinimalPermissions).map((w) => w.file);
    return {
      outcome: "unknown",
      workflows,
      hasMinimalPermissions: false,
      usesOidc,
      staticSecrets: allStaticSecrets,
      issues: [
        `Buildkite pipeline (${unverified.join(", ")}) does not declare OIDC or explicit container/pod isolation; agent and queue IAM permissions must be verified on Buildkite`,
      ],
    };
  }

  return {
    outcome: "pass",
    workflows,
    hasMinimalPermissions: true,
    usesOidc,
    staticSecrets: allStaticSecrets,
    issues: [],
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
        file: branchProtection.sourceFile ?? opts.branchProtection?.sourceLabel ?? ".github/rulesets",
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
        area: detail.includes("OIDC") && ciPermissions.outcome === "not_met" ? "oidc" : "ci_permissions",
        file: ciPermissions.workflows.find((w) => w.issues.includes(detail))?.file ?? ciPermissions.workflows[0]?.file ?? ".github/workflows",
        detail,
        severity: detail.includes("write-all") || detail.includes("static long-lived secrets") ? "high" : "medium",
      });
    }
  }

  const anyNotMet = branchProtection.outcome === "not_met" || codeowners.outcome === "not_met" || ciPermissions.outcome === "not_met";
  const allPass = branchProtection.outcome === "pass" && codeowners.outcome === "pass" && ciPermissions.outcome === "pass";
  const outcome: BlastRadiusOutcome = anyNotMet ? "not_met" : allPass ? "pass" : "unknown";

  const fmtOutcome = (o: string) => (o === "not_met" ? "not met" : o);
  const summaryParts: string[] = [];
  if (branchProtection.outcome === "pass") summaryParts.push("branch protection enforced");
  else summaryParts.push(`branch protection ${fmtOutcome(branchProtection.outcome)}`);
  if (codeowners.outcome === "pass") {
    summaryParts.push(
      codeowners.checked.length > 0
        ? `CODEOWNERS covers all ${codeowners.checked.length} sensitive path(s)`
        : `CODEOWNERS present (${codeowners.rulesCount} rule(s)); no sensitive paths matched`,
    );
  } else if (!codeowners.file) {
    summaryParts.push(codeowners.issues[0] ?? "no CODEOWNERS file found (.github/CODEOWNERS, CODEOWNERS, or docs/CODEOWNERS)");
  } else if (codeowners.uncovered.length > 0) {
    const named = codeowners.uncovered.slice(0, 4).map((u) => u.path).join(", ");
    const more = codeowners.uncovered.length > 4 ? `, and ${codeowners.uncovered.length - 4} more` : "";
    summaryParts.push(`${codeowners.uncovered.length} sensitive path(s) uncovered in CODEOWNERS (${named}${more})`);
  } else {
    summaryParts.push(codeowners.issues[0] ?? `CODEOWNERS ${fmtOutcome(codeowners.outcome)}`);
  }
  if (ciPermissions.outcome === "pass") {
    summaryParts.push(`CI minimal permissions verified${ciPermissions.usesOidc ? " with OIDC" : ""}`);
  } else {
    summaryParts.push(`CI permissions/OIDC ${fmtOutcome(ciPermissions.outcome)}`);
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
