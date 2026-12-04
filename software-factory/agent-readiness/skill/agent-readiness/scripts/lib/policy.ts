import { isAbsolute, join, normalize } from "node:path";
import { commandKind } from "./contract.ts";
import { validateAgainst } from "./schema.ts";
import type { CommandKind, Profile } from "./types.ts";
import { exists, git, readText, sha256 } from "./util.ts";

// Committed repo-level readiness policy: owner, outcomes windows, component archetypes/overrides,
// local compose sidecars, readiness probes, backing stores, external-API policy, and offline skip
// allowlists. Read strictly from HEAD (or the audited commit's exported tree), never from an
// uncommitted working copy, with backwards-compatible fallback to .agent-readiness/config.json.
export const POLICY_FILE = ".agent-readiness/policy.json";
export const POLICY_SCHEMA = "agent-readiness/policy@1";
const LEGACY_CONFIG_FILE = ".agent-readiness/config.json";
const LEGACY_CONFIG_SCHEMA = "agent-readiness/config@1";
const MAX_POLICY_BYTES = 128 * 1024;
const MAX_CONFIG_BYTES = 64 * 1024;
const POLICY_COMMAND_KINDS: CommandKind[] = ["install", "build", "lint", "typecheck", "test", "start"];
const LEGACY_COMMAND_KINDS: CommandKind[] = ["install", "build", "lint", "typecheck", "test"];

export type Archetype = "library" | "cli" | "service" | "app";
export type ExternalApiMode = "none" | "mock_sufficient" | "contract_pinned" | "sandbox_verified";

export interface HttpReadinessProbe {
  kind?: "http";
  url: string;
  expectedStatus?: number;
  timeoutSec?: number;
  intervalMs?: number;
}

export interface TcpReadinessProbe {
  kind?: "tcp";
  host?: string;
  port: number;
  timeoutSec?: number;
  intervalMs?: number;
}

export interface CommandReadinessProbe {
  kind?: "command";
  cmd: string;
  timeoutSec?: number;
  intervalMs?: number;
}

export type ReadinessProbe = HttpReadinessProbe | TcpReadinessProbe | CommandReadinessProbe;

export interface PolicyOutcomes {
  windowDays?: number;
  minAgentPrs?: number;
  lookbackDays?: number;
  revertDays?: number;
  maxRevertRate?: number;
}

export interface PolicyCommandInput {
  component?: string;
  kind: CommandKind;
  cmd: string;
  cwd?: string;
  reason: string;
  by: string;
}

export interface ComponentPolicy {
  archetype?: Archetype;
  commands?: PolicyCommandInput[];
  servicesFile?: string;
  readinessProbe?: ReadinessProbe;
  backingStores?: string[];
  externalApis?: ExternalApiMode;
  contractPath?: string;
  sandboxSkipTags?: string[];
  maxSkippedOffline?: number;
}

export interface PolicyDocument {
  schema: "agent-readiness/policy@1";
  owner?: string;
  outcomes?: PolicyOutcomes;
  sandboxSkipTags?: string[];
  maxSkippedOffline?: number;
  commands?: PolicyCommandInput[];
  components?: Record<string, ComponentPolicy>;
}

export interface PolicyCommand {
  component: string;
  kind: CommandKind;
  cmd: string;
  cwd: string;
  reason: string;
  by: string;
  line: number;
  sourceFile: string;
}

export interface LoadedPolicy {
  source: typeof POLICY_FILE | typeof LEGACY_CONFIG_FILE;
  digest: string | null;
  policy: PolicyDocument | null;
  commands: PolicyCommand[];
  rejected: { at: string; reason: string }[];
  ignored: string | null;
}

export interface ResolvedComponentPolicy {
  archetype?: Archetype;
  servicesFile?: string;
  readinessProbe?: ReadinessProbe;
  backingStores: string[];
  externalApis?: ExternalApiMode;
  contractPath?: string;
  sandboxSkipTags: string[];
  maxSkippedOffline: number;
  commands: PolicyCommand[];
}

function safeRelativePath(p: string): boolean {
  const trimmed = p.trim();
  if (!trimmed || isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) return false;
  const norm = normalize(trimmed.replace(/\\/g, "/"));
  return norm !== ".." && !norm.startsWith("../") && !norm.split("/").includes("..");
}

function findLine(lines: string[], needle: string): number {
  const quoted = JSON.stringify(needle).slice(1, -1);
  return lines.findIndex((l) => l.includes(quoted)) + 1 || 1;
}

function joinNotices(...parts: (string | null | undefined)[]): string | null {
  const clean = parts.filter((p): p is string => Boolean(p && p.trim()));
  return clean.length ? clean.join("; ") : null;
}

function emptyPolicy(source: typeof POLICY_FILE | typeof LEGACY_CONFIG_FILE, ignored: string | null, digest: string | null = null, rejected: { at: string; reason: string }[] = []): LoadedPolicy {
  return { source, digest, policy: null, commands: [], rejected, ignored };
}

function validateCommandEntry(
  raw: Record<string, unknown>,
  at: string,
  defaultComponent: string | null,
  allowedKinds: CommandKind[],
  assessed: Set<string> | null,
  profile: Profile | undefined,
  seen: Set<string>,
  lines: string[],
  sourceFile: string,
  out: { commands: PolicyCommand[]; rejected: { at: string; reason: string }[] },
): void {
  const s = (k: string) => (typeof raw[k] === "string" ? (raw[k] as string).trim() : "");
  const reject = (reason: string): void => {
    out.rejected.push({ at, reason });
  };
  const unknown = Object.keys(raw).filter((k) => !["component", "kind", "cmd", "cwd", "reason", "by"].includes(k));
  if (unknown.length) return reject(`unknown field ${unknown.join(", ")}`);
  const component = s("component") || defaultComponent || "";
  if (defaultComponent && s("component") && s("component") !== defaultComponent) {
    return reject(`"component" (${JSON.stringify(s("component"))}) doesn't match component section ${JSON.stringify(defaultComponent)}`);
  }
  if (!component) return reject(`"component" must be "*" or a component id`);
  if (assessed && component !== "*" && !assessed.has(component)) {
    return reject(`"component" must be "*" or a component the scan assessed, not ${JSON.stringify(component)}`);
  }
  const kind = s("kind") as CommandKind;
  if (!allowedKinds.includes(kind)) return reject(`"kind" must be one of ${allowedKinds.join(", ")}`);
  const cmd = s("cmd");
  if (!cmd) return reject(`"cmd" must give the command`);
  const cwdRaw = s("cwd");
  if (cwdRaw && !safeRelativePath(cwdRaw)) return reject(`"cwd" must be a relative path inside the repository, not ${JSON.stringify(cwdRaw)}`);
  const reason = s("reason");
  if (reason.length < 10) return reject(`"reason" must say why the scan's command is wrong, in at least 10 characters`);
  const by = s("by");
  if (!by) return reject(`"by" must name the maintainer who reviewed it`);
  const key = `${component}\u0000${kind}\u0000${cmd}`;
  if (seen.has(key)) return reject("another entry names the same command");
  seen.add(key);
  const defaultCwd = profile?.components.find((p) => p.id === component)?.path ?? ".";
  out.commands.push({
    component,
    kind: commandKind(kind),
    cmd,
    cwd: cwdRaw || defaultCwd,
    reason,
    by,
    line: findLine(lines, cmd),
    sourceFile,
  });
}

export function parseLegacyConfigText(text: string, profile?: Profile, workingCopy: string | null = null): LoadedPolicy {
  const digest = sha256(text);
  const changed = workingCopy !== null && workingCopy !== text ? `the working copy's ${LEGACY_CONFIG_FILE} differs from the audited commit, and only the committed one counts` : null;
  if (text.length > MAX_CONFIG_BYTES) return emptyPolicy(LEGACY_CONFIG_FILE, `${LEGACY_CONFIG_FILE} is over ${MAX_CONFIG_BYTES / 1024} KB, so it was ignored`, digest);
  let doc: { schema?: unknown; commands?: unknown };
  try {
    doc = JSON.parse(text);
  } catch {
    return emptyPolicy(LEGACY_CONFIG_FILE, `${LEGACY_CONFIG_FILE} isn't valid JSON, so it was ignored`, digest);
  }
  if (!doc || typeof doc !== "object" || doc.schema !== LEGACY_CONFIG_SCHEMA || !Array.isArray(doc.commands)) {
    return emptyPolicy(LEGACY_CONFIG_FILE, `${LEGACY_CONFIG_FILE} needs "schema": "${LEGACY_CONFIG_SCHEMA}" and a "commands" list, so it was ignored`, digest);
  }
  const lines = text.split("\n");
  const assessed = profile ? new Set(profile.components.filter((c) => c.assessed).map((c) => c.id)) : null;
  const out: LoadedPolicy = { source: LEGACY_CONFIG_FILE, digest, policy: null, commands: [], rejected: [], ignored: changed };
  const seen = new Set<string>();
  (doc.commands as unknown[]).forEach((raw, i) => {
    const obj = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    validateCommandEntry(obj, `commands[${i}]`, null, LEGACY_COMMAND_KINDS, assessed, profile, seen, lines, LEGACY_CONFIG_FILE, out);
  });
  return out;
}

export function parsePolicyText(text: string, profile?: Profile, workingCopy: string | null = null): LoadedPolicy {
  const digest = sha256(text);
  const changed = workingCopy !== null && workingCopy !== text ? `the working copy's ${POLICY_FILE} differs from the audited commit, and only the committed one counts` : null;
  if (text.length > MAX_POLICY_BYTES) {
    return emptyPolicy(POLICY_FILE, joinNotices(`${POLICY_FILE} is over ${MAX_POLICY_BYTES / 1024} KB, so it was ignored`, changed), digest);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyPolicy(POLICY_FILE, joinNotices(`${POLICY_FILE} isn't valid JSON, so it was ignored`, changed), digest);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || (parsed as Record<string, unknown>).schema !== POLICY_SCHEMA) {
    return emptyPolicy(POLICY_FILE, joinNotices(`${POLICY_FILE} needs "schema": "${POLICY_SCHEMA}", so it was ignored`, changed), digest);
  }
  const schemaErrors = validateAgainst("policy", parsed);
  if (schemaErrors.length > 0) {
    const rejected = schemaErrors.map((e) => {
      const colon = e.indexOf(": ");
      return colon >= 0 ? { at: e.slice(0, colon), reason: e.slice(colon + 2) } : { at: "$", reason: e };
    });
    return emptyPolicy(POLICY_FILE, joinNotices(`${POLICY_FILE} failed schema validation, so it was ignored`, changed), digest, rejected);
  }
  const doc = structuredClone(parsed as PolicyDocument);
  const lines = text.split("\n");
  const assessed = profile ? new Set(profile.components.filter((c) => c.assessed).map((c) => c.id)) : null;
  const out: LoadedPolicy = { source: POLICY_FILE, digest, policy: doc, commands: [], rejected: [], ignored: changed };
  const seen = new Set<string>();

  if (doc.owner !== undefined) {
    const trimmedOwner = doc.owner.trim();
    if (!trimmedOwner) {
      out.rejected.push({ at: "$.owner", reason: `"owner" must not be blank` });
      delete doc.owner;
    } else {
      doc.owner = trimmedOwner;
    }
  }

  if (doc.commands) {
    doc.commands.forEach((raw, i) => {
      validateCommandEntry(raw as unknown as Record<string, unknown>, `commands[${i}]`, null, POLICY_COMMAND_KINDS, assessed, profile, seen, lines, POLICY_FILE, out);
    });
  }

  if (doc.components) {
    for (const [compId, compPolicy] of Object.entries(doc.components)) {
      if (compPolicy.servicesFile !== undefined && !safeRelativePath(compPolicy.servicesFile)) {
        out.rejected.push({ at: `components.${compId}.servicesFile`, reason: `"servicesFile" must be a relative path inside the repository, not ${JSON.stringify(compPolicy.servicesFile)}` });
        delete compPolicy.servicesFile;
      }
      if (compPolicy.contractPath !== undefined && !safeRelativePath(compPolicy.contractPath)) {
        out.rejected.push({ at: `components.${compId}.contractPath`, reason: `"contractPath" must be a relative path inside the repository, not ${JSON.stringify(compPolicy.contractPath)}` });
        delete compPolicy.contractPath;
      }
      if (compPolicy.commands) {
        compPolicy.commands.forEach((raw, i) => {
          validateCommandEntry(raw as unknown as Record<string, unknown>, `components.${compId}.commands[${i}]`, compId, POLICY_COMMAND_KINDS, assessed, profile, seen, lines, POLICY_FILE, out);
        });
      }
    }
  }

  return out;
}

function mergeWithLegacyFallback(policyResult: LoadedPolicy, legacyText: string | null, profile?: Profile, workingConfig: string | null = null): LoadedPolicy {
  if (!legacyText) return policyResult;
  const legacy = parseLegacyConfigText(legacyText, profile, workingConfig);
  const overridden = new Set(policyResult.commands.map((c) => `${c.component}\u0000${c.kind}`));
  for (const cmd of legacy.commands) {
    if (!overridden.has(`${cmd.component}\u0000${cmd.kind}`)) {
      policyResult.commands.push(cmd);
    }
  }
  policyResult.rejected.push(...legacy.rejected);
  policyResult.ignored = joinNotices(policyResult.ignored, legacy.ignored);
  return policyResult;
}

function loadFromSources(
  committedPolicy: string | null,
  committedConfig: string | null,
  profile: Profile | undefined,
  workingCopy: { policy?: string | null; config?: string | null } = {},
): LoadedPolicy | null {
  const workingPolicy = workingCopy.policy ?? null;
  const workingConfig = workingCopy.config ?? null;
  if (committedPolicy !== null) {
    const loaded = parsePolicyText(committedPolicy, profile, workingPolicy);
    return loaded.policy !== null ? mergeWithLegacyFallback(loaded, committedConfig, profile, workingConfig) : loaded;
  }
  const uncommittedPolicyNotice = workingPolicy !== null ? `${POLICY_FILE} isn't in the audited commit, so it was ignored; commit it to use it` : null;
  if (committedConfig !== null) {
    const legacy = parseLegacyConfigText(committedConfig, profile, workingConfig);
    legacy.ignored = joinNotices(uncommittedPolicyNotice, legacy.ignored);
    return legacy;
  }
  if (uncommittedPolicyNotice) return emptyPolicy(POLICY_FILE, uncommittedPolicyNotice);
  if (workingConfig !== null) return emptyPolicy(LEGACY_CONFIG_FILE, `${LEGACY_CONFIG_FILE} isn't in the audited commit, so it was ignored; commit it to use it`);
  return null;
}

// Reads policy from an exported clean commit tree (such as an audit's local.tree), falling back
// to .agent-readiness/config.json when .agent-readiness/policy.json is absent.
export function loadPolicy(
  tree: string,
  profile?: Profile,
  workingCopy: { policy?: string | null; config?: string | null } = {},
): LoadedPolicy | null {
  const policyPath = join(tree, POLICY_FILE);
  const configPath = join(tree, LEGACY_CONFIG_FILE);
  return loadFromSources(
    exists(policyPath) ? readText(policyPath) : null,
    exists(configPath) ? readText(configPath) : null,
    profile,
    workingCopy,
  );
}

// Reads policy strictly from a git commit (default HEAD) via `git show`, never trusting working
// tree edits. Compares against the working copy only to surface an ignored-edit warning.
export function loadPolicyFromHead(repo: string, profile?: Profile, ref = "HEAD"): LoadedPolicy | null {
  const readCommit = (rel: string): string | null => {
    const r = git(["show", `${ref}:${rel}`], repo);
    return r.ok ? r.stdout : null;
  };
  const readWorking = (rel: string): string | null => {
    const full = join(repo, rel);
    return exists(full) ? readText(full) : null;
  };
  return loadFromSources(
    readCommit(POLICY_FILE),
    readCommit(LEGACY_CONFIG_FILE),
    profile,
    { policy: readWorking(POLICY_FILE), config: readWorking(LEGACY_CONFIG_FILE) },
  );
}

// Effective per-component policy after merging repo-level defaults, wildcard `*`, and the
// component's own overrides.
export function componentPolicy(loaded: LoadedPolicy | null, componentId: string): ResolvedComponentPolicy {
  const doc = loaded?.policy;
  const wild = doc?.components?.["*"];
  const own = doc?.components?.[componentId];
  const sandboxSkipTags = [...new Set([...(doc?.sandboxSkipTags ?? []), ...(wild?.sandboxSkipTags ?? []), ...(own?.sandboxSkipTags ?? [])])];
  const maxSkippedOffline = own?.maxSkippedOffline ?? wild?.maxSkippedOffline ?? doc?.maxSkippedOffline ?? 0;
  const backingStores = own?.backingStores ?? wild?.backingStores ?? [];
  const commands = (loaded?.commands ?? []).filter((c) => c.component === componentId || c.component === "*");
  return {
    ...(own?.archetype ?? wild?.archetype ? { archetype: own?.archetype ?? wild?.archetype } : {}),
    ...(own?.servicesFile ?? wild?.servicesFile ? { servicesFile: own?.servicesFile ?? wild?.servicesFile } : {}),
    ...(own?.readinessProbe ?? wild?.readinessProbe ? { readinessProbe: own?.readinessProbe ?? wild?.readinessProbe } : {}),
    backingStores: [...backingStores],
    ...(own?.externalApis ?? wild?.externalApis ? { externalApis: own?.externalApis ?? wild?.externalApis } : {}),
    ...(own?.contractPath ?? wild?.contractPath ? { contractPath: own?.contractPath ?? wild?.contractPath } : {}),
    sandboxSkipTags,
    maxSkippedOffline,
    commands,
  };
}
