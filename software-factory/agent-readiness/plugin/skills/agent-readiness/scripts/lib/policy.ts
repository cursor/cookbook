import { isAbsolute, join, normalize } from "node:path";
import { commandKind } from "./contract.ts";
import { validateAgainst } from "./schema.ts";
import type { CommandKind, Language, PackageManager, Profile } from "./types.ts";
import { exists, git, readText, sha256 } from "./util.ts";

// Committed repo-level readiness policy: owner, outcomes windows, component archetypes/overrides,
// local compose sidecars, readiness probes, backing stores, external-API policy, and offline skip
// allowlists. Read strictly from HEAD (or the audited commit's exported tree), never from an
// uncommitted working copy, with backwards-compatible fallback to .agent-readiness/config.json.
export const POLICY_FILE = ".agent-readiness/policy.json";
export const POLICY_SCHEMA = "agent-readiness/policy@1";
export const COMPONENTS_FILE = ".agent-readiness/components.json";
export const COMPONENTS_SCHEMA = "agent-readiness/components@1";
const LEGACY_CONFIG_FILE = ".agent-readiness/config.json";
const LEGACY_CONFIG_SCHEMA = "agent-readiness/config@1";
const MAX_POLICY_BYTES = 128 * 1024;
const MAX_CONFIG_BYTES = 64 * 1024;
const POLICY_COMMAND_KINDS: CommandKind[] = ["install", "build", "lint", "typecheck", "test", "start"];
const LEGACY_COMMAND_KINDS: CommandKind[] = ["install", "build", "lint", "typecheck", "test"];
const VALID_ARCHETYPES: readonly Archetype[] = ["library", "cli", "service", "app"];
const VALID_LANGUAGES: readonly Language[] = ["ts", "js", "py", "go", "rust", "java", "kotlin", "csharp", "php", "ruby", "other"];
const VALID_PACKAGE_MANAGERS: readonly PackageManager[] = ["npm", "pnpm", "yarn", "bun", "pip", "uv", "poetry", "go", "cargo", "maven", "gradle", "nuget", "composer", "bundler"];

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

export interface PolicyTeamTargets {
  mergeRate: number;
  firstPass: number;
  maxChangesRequested: number;
  minAgentPrs?: number;
  by?: string;
  setAt?: string;
  sealDigest?: string;
}

export interface PolicyOutcomes {
  windowDays?: number;
  minAgentPrs?: number;
  lookbackDays?: number;
  revertDays?: number;
  maxRevertRate?: number;
  teamTargets?: PolicyTeamTargets;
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
  path?: string;
  include?: string[];
  exclude?: string[];
  inheritRoot?: boolean;
  assessed?: boolean;
  language?: Language;
  packageManager?: PackageManager;
  archetype?: Archetype;
  commands?: PolicyCommandInput[];
  servicesFile?: string;
  readinessProbe?: ReadinessProbe;
  driveCommand?: string;
  backingStores?: string[];
  externalApis?: ExternalApiMode;
  contractPath?: string;
  sandboxSkipTags?: string[];
  maxSkippedOffline?: number;
}

export interface DeclaredComponent {
  id: string;
  path: string;
  include?: string[];
  exclude?: string[];
  inheritRoot: boolean;
  assessed?: boolean;
  archetype?: Archetype;
  language?: Language;
  packageManager?: PackageManager;
  sourceFile: string;
}

export interface LoadedDeclaredComponents {
  source: typeof POLICY_FILE | typeof COMPONENTS_FILE | null;
  digest: string | null;
  components: DeclaredComponent[];
  commands: PolicyCommand[];
  rejected: { at: string; reason: string }[];
  ignored: string | null;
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
  path?: string;
  include?: string[];
  exclude?: string[];
  inheritRoot: boolean;
  assessed?: boolean;
  language?: Language;
  packageManager?: PackageManager;
  archetype?: Archetype;
  servicesFile?: string;
  readinessProbe?: ReadinessProbe;
  driveCommand?: string;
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

function normalizeDeclaredRelPath(p: string): string {
  const cleaned = normalize(p.trim().replace(/\\/g, "/")).replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  return cleaned === "" ? "." : cleaned;
}

function safeGlobOrPath(p: string): boolean {
  const trimmed = p.trim();
  if (!trimmed || isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) return false;
  const parts = trimmed.replace(/\\/g, "/").split("/");
  return !parts.includes("..");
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
      if (compPolicy.path !== undefined) {
        if (!safeRelativePath(compPolicy.path)) {
          out.rejected.push({ at: `components.${compId}.path`, reason: `"path" must be a relative path inside the repository, not ${JSON.stringify(compPolicy.path)}` });
          delete compPolicy.path;
        } else {
          compPolicy.path = normalizeDeclaredRelPath(compPolicy.path);
        }
      }
      if (compPolicy.include !== undefined) {
        const clean: string[] = [];
        compPolicy.include.forEach((entry, idx) => {
          if (!safeGlobOrPath(entry)) {
            out.rejected.push({ at: `components.${compId}.include[${idx}]`, reason: `"include" entry must be a relative path or glob inside the repository, not ${JSON.stringify(entry)}` });
          } else {
            clean.push(normalizeDeclaredRelPath(entry));
          }
        });
        compPolicy.include = clean;
      }
      if (compPolicy.exclude !== undefined) {
        const clean: string[] = [];
        compPolicy.exclude.forEach((entry, idx) => {
          if (!safeGlobOrPath(entry)) {
            out.rejected.push({ at: `components.${compId}.exclude[${idx}]`, reason: `"exclude" entry must be a relative path or glob inside the repository, not ${JSON.stringify(entry)}` });
          } else {
            clean.push(normalizeDeclaredRelPath(entry));
          }
        });
        compPolicy.exclude = clean;
      }
      if (compPolicy.servicesFile !== undefined && !safeRelativePath(compPolicy.servicesFile)) {
        out.rejected.push({ at: `components.${compId}.servicesFile`, reason: `"servicesFile" must be a relative path inside the repository, not ${JSON.stringify(compPolicy.servicesFile)}` });
        delete compPolicy.servicesFile;
      }
      if (compPolicy.contractPath !== undefined && !safeRelativePath(compPolicy.contractPath)) {
        out.rejected.push({ at: `components.${compId}.contractPath`, reason: `"contractPath" must be a relative path inside the repository, not ${JSON.stringify(compPolicy.contractPath)}` });
        delete compPolicy.contractPath;
      }
      if (compPolicy.driveCommand !== undefined) {
        const trimmedDrive = compPolicy.driveCommand.trim();
        if (!trimmedDrive) {
          out.rejected.push({ at: `components.${compId}.driveCommand`, reason: `"driveCommand" must not be blank` });
          delete compPolicy.driveCommand;
        } else {
          compPolicy.driveCommand = trimmedDrive;
        }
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
    ...(own?.path ? { path: own.path } : {}),
    ...(own?.include ? { include: [...own.include] } : {}),
    ...(own?.exclude ? { exclude: [...own.exclude] } : {}),
    inheritRoot: own?.inheritRoot ?? wild?.inheritRoot ?? true,
    ...(own?.assessed !== undefined ? { assessed: own.assessed } : {}),
    ...(own?.language ? { language: own.language } : {}),
    ...(own?.packageManager ? { packageManager: own.packageManager } : {}),
    ...(own?.archetype ?? wild?.archetype ? { archetype: own?.archetype ?? wild?.archetype } : {}),
    ...(own?.servicesFile ?? wild?.servicesFile ? { servicesFile: own?.servicesFile ?? wild?.servicesFile } : {}),
    ...(own?.readinessProbe ?? wild?.readinessProbe ? { readinessProbe: own?.readinessProbe ?? wild?.readinessProbe } : {}),
    ...(own?.driveCommand ?? wild?.driveCommand ? { driveCommand: own?.driveCommand ?? wild?.driveCommand } : {}),
    backingStores: [...backingStores],
    ...(own?.externalApis ?? wild?.externalApis ? { externalApis: own?.externalApis ?? wild?.externalApis } : {}),
    ...(own?.contractPath ?? wild?.contractPath ? { contractPath: own?.contractPath ?? wild?.contractPath } : {}),
    sandboxSkipTags,
    maxSkippedOffline,
    commands,
  };
}

function emptyDeclared(
  source: typeof POLICY_FILE | typeof COMPONENTS_FILE | null,
  ignored: string | null,
  digest: string | null = null,
  rejected: { at: string; reason: string }[] = [],
): LoadedDeclaredComponents {
  return { source, digest, components: [], commands: [], rejected, ignored };
}

function parseDeclaredEntry(
  id: string,
  raw: Record<string, unknown>,
  at: string,
  lines: string[],
  sourceFile: string,
  seenCmds: Set<string>,
  out: { components: DeclaredComponent[]; commands: PolicyCommand[]; rejected: { at: string; reason: string }[] },
): void {
  const cleanId = id.trim();
  if (!cleanId || cleanId === "*") {
    out.rejected.push({ at, reason: `component id must be a non-empty name other than "*"` });
    return;
  }
  const allowedKeys = new Set(["id", "path", "include", "exclude", "inheritRoot", "assessed", "archetype", "language", "packageManager", "commands"]);
  const unknown = Object.keys(raw).filter((k) => !allowedKeys.has(k));
  if (unknown.length) {
    out.rejected.push({ at, reason: `unknown field ${unknown.join(", ")}` });
    return;
  }
  const rawPath = typeof raw.path === "string" ? raw.path.trim() : "";
  if (!rawPath || !safeRelativePath(rawPath)) {
    out.rejected.push({ at: `${at}.path`, reason: `"path" must be a relative path inside the repository, not ${JSON.stringify(raw.path)}` });
    return;
  }
  const path = normalizeDeclaredRelPath(rawPath);

  let include: string[] | undefined;
  if (raw.include !== undefined) {
    if (!Array.isArray(raw.include) || !raw.include.every((x) => typeof x === "string")) {
      out.rejected.push({ at: `${at}.include`, reason: `"include" must be an array of relative paths or globs` });
    } else {
      include = [];
      raw.include.forEach((entry, idx) => {
        if (!safeGlobOrPath(entry)) {
          out.rejected.push({ at: `${at}.include[${idx}]`, reason: `"include" entry must stay inside the repository, not ${JSON.stringify(entry)}` });
        } else {
          include!.push(normalizeDeclaredRelPath(entry));
        }
      });
    }
  }

  let exclude: string[] | undefined;
  if (raw.exclude !== undefined) {
    if (!Array.isArray(raw.exclude) || !raw.exclude.every((x) => typeof x === "string")) {
      out.rejected.push({ at: `${at}.exclude`, reason: `"exclude" must be an array of relative paths or globs` });
    } else {
      exclude = [];
      raw.exclude.forEach((entry, idx) => {
        if (!safeGlobOrPath(entry)) {
          out.rejected.push({ at: `${at}.exclude[${idx}]`, reason: `"exclude" entry must stay inside the repository, not ${JSON.stringify(entry)}` });
        } else {
          exclude!.push(normalizeDeclaredRelPath(entry));
        }
      });
    }
  }

  const inheritRoot = typeof raw.inheritRoot === "boolean" ? raw.inheritRoot : true;
  const assessed = typeof raw.assessed === "boolean" ? raw.assessed : undefined;

  let archetype: Archetype | undefined;
  if (raw.archetype !== undefined) {
    if (typeof raw.archetype === "string" && VALID_ARCHETYPES.includes(raw.archetype as Archetype)) archetype = raw.archetype as Archetype;
    else out.rejected.push({ at: `${at}.archetype`, reason: `"archetype" must be one of ${VALID_ARCHETYPES.join(", ")}` });
  }

  let language: Language | undefined;
  if (raw.language !== undefined) {
    if (typeof raw.language === "string" && VALID_LANGUAGES.includes(raw.language as Language)) language = raw.language as Language;
    else out.rejected.push({ at: `${at}.language`, reason: `"language" must be one of ${VALID_LANGUAGES.join(", ")}` });
  }

  let packageManager: PackageManager | undefined;
  if (raw.packageManager !== undefined) {
    if (typeof raw.packageManager === "string" && VALID_PACKAGE_MANAGERS.includes(raw.packageManager as PackageManager)) packageManager = raw.packageManager as PackageManager;
    else out.rejected.push({ at: `${at}.packageManager`, reason: `"packageManager" must be one of ${VALID_PACKAGE_MANAGERS.join(", ")}` });
  }

  out.components.push({
    id: cleanId,
    path,
    ...(include?.length ? { include } : {}),
    ...(exclude?.length ? { exclude } : {}),
    inheritRoot,
    ...(assessed !== undefined ? { assessed } : {}),
    ...(archetype ? { archetype } : {}),
    ...(language ? { language } : {}),
    ...(packageManager ? { packageManager } : {}),
    sourceFile,
  });

  if (Array.isArray(raw.commands)) {
    const cmdOut = { commands: out.commands, rejected: out.rejected };
    const syntheticProfile = { components: [{ id: cleanId, path }] } as unknown as Profile;
    raw.commands.forEach((cmdRaw, idx) => {
      const obj = (cmdRaw && typeof cmdRaw === "object" && !Array.isArray(cmdRaw) ? cmdRaw : {}) as Record<string, unknown>;
      validateCommandEntry(obj, `${at}.commands[${idx}]`, cleanId, POLICY_COMMAND_KINDS, null, syntheticProfile, seenCmds, lines, sourceFile, cmdOut);
    });
  }
}

// Parses a standalone .agent-readiness/components.json file (supports either an array of
// `{ id, path, ... }` entries or an object map `{ "<id>": { path, ... } }`).
export function parseComponentsText(text: string, workingCopy: string | null = null): LoadedDeclaredComponents {
  const digest = sha256(text);
  const changed = workingCopy !== null && workingCopy !== text ? `the working copy's ${COMPONENTS_FILE} differs from the audited commit, and only the committed one counts` : null;
  if (text.length > MAX_POLICY_BYTES) {
    return emptyDeclared(COMPONENTS_FILE, joinNotices(`${COMPONENTS_FILE} is over ${MAX_POLICY_BYTES / 1024} KB, so it was ignored`, changed), digest);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return emptyDeclared(COMPONENTS_FILE, joinNotices(`${COMPONENTS_FILE} isn't valid JSON, so it was ignored`, changed), digest);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return emptyDeclared(COMPONENTS_FILE, joinNotices(`${COMPONENTS_FILE} must be a JSON object with "schema": "${COMPONENTS_SCHEMA}", so it was ignored`, changed), digest);
  }
  const doc = parsed as Record<string, unknown>;
  if (doc.schema !== COMPONENTS_SCHEMA) {
    return emptyDeclared(COMPONENTS_FILE, joinNotices(`${COMPONENTS_FILE} needs "schema": "${COMPONENTS_SCHEMA}", so it was ignored`, changed), digest);
  }
  const rawComps = doc.components;
  if (!rawComps || (typeof rawComps !== "object")) {
    return emptyDeclared(COMPONENTS_FILE, joinNotices(`${COMPONENTS_FILE} needs a "components" array or object, so it was ignored`, changed), digest);
  }
  const lines = text.split("\n");
  const out: LoadedDeclaredComponents = { source: COMPONENTS_FILE, digest, components: [], commands: [], rejected: [], ignored: changed };
  const seenIds = new Set<string>();
  const seenCmds = new Set<string>();
  if (Array.isArray(rawComps)) {
    rawComps.forEach((item, idx) => {
      const obj = (item && typeof item === "object" && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      if (!id) {
        out.rejected.push({ at: `components[${idx}].id`, reason: `"id" must be a non-empty component id` });
        return;
      }
      if (seenIds.has(id)) {
        out.rejected.push({ at: `components[${idx}]`, reason: `duplicate declared component id ${JSON.stringify(id)}` });
        return;
      }
      seenIds.add(id);
      parseDeclaredEntry(id, obj, `components[${idx}]`, lines, COMPONENTS_FILE, seenCmds, out);
    });
  } else {
    for (const [id, item] of Object.entries(rawComps as Record<string, unknown>)) {
      if (seenIds.has(id)) {
        out.rejected.push({ at: `components.${id}`, reason: `duplicate declared component id ${JSON.stringify(id)}` });
        continue;
      }
      seenIds.add(id);
      const obj = (item && typeof item === "object" && !Array.isArray(item) ? item : {}) as Record<string, unknown>;
      parseDeclaredEntry(id, obj, `components.${id}`, lines, COMPONENTS_FILE, seenCmds, out);
    }
  }
  return out;
}

// Extracts declared components (entries with an explicit `path`) from a loaded policy.json.
export function declaredComponentsFromPolicy(loaded: LoadedPolicy | null): DeclaredComponent[] {
  if (!loaded?.policy?.components) return [];
  const out: DeclaredComponent[] = [];
  for (const [id, cfg] of Object.entries(loaded.policy.components)) {
    if (id === "*" || !cfg.path) continue;
    out.push({
      id,
      path: cfg.path,
      ...(cfg.include?.length ? { include: [...cfg.include] } : {}),
      ...(cfg.exclude?.length ? { exclude: [...cfg.exclude] } : {}),
      inheritRoot: cfg.inheritRoot ?? true,
      ...(cfg.assessed !== undefined ? { assessed: cfg.assessed } : {}),
      ...(cfg.archetype ? { archetype: cfg.archetype } : {}),
      ...(cfg.language ? { language: cfg.language } : {}),
      ...(cfg.packageManager ? { packageManager: cfg.packageManager } : {}),
      sourceFile: POLICY_FILE,
    });
  }
  return out;
}

function loadDeclaredFromSources(
  committedPolicy: string | null,
  committedComponents: string | null,
  workingCopy: { policy?: string | null; components?: string | null } = {},
): LoadedDeclaredComponents | null {
  const loadedPolicy = committedPolicy !== null ? parsePolicyText(committedPolicy, undefined, workingCopy.policy ?? null) : null;
  const fromPolicy = declaredComponentsFromPolicy(loadedPolicy);
  const fromFile = committedComponents !== null ? parseComponentsText(committedComponents, workingCopy.components ?? null) : null;

  if (!loadedPolicy && !fromFile) {
    if (workingCopy.components !== undefined && workingCopy.components !== null) {
      return emptyDeclared(COMPONENTS_FILE, `${COMPONENTS_FILE} isn't in the audited commit, so it was ignored; commit it to use it`);
    }
    return null;
  }

  const byId = new Map<string, DeclaredComponent>();
  const commands: PolicyCommand[] = [];
  const cmdKeys = new Set<string>();
  const pushCmd = (c: PolicyCommand) => {
    const key = `${c.component}\u0000${c.kind}\u0000${c.cmd}`;
    if (cmdKeys.has(key)) return;
    cmdKeys.add(key);
    commands.push(c);
  };

  for (const c of fromPolicy) byId.set(c.id, c);
  for (const cmd of loadedPolicy?.commands ?? []) pushCmd(cmd);

  if (fromFile) {
    for (const c of fromFile.components) {
      if (!byId.has(c.id)) byId.set(c.id, c);
    }
    for (const cmd of fromFile.commands) {
      // policy.json commands for the same component+kind take precedence.
      if (!commands.some((x) => x.component === cmd.component && x.kind === cmd.kind)) pushCmd(cmd);
    }
  }

  const rejected = [...(loadedPolicy?.rejected ?? []), ...(fromFile?.rejected ?? [])];
  const uncommittedCompNotice =
    committedComponents === null && workingCopy.components !== undefined && workingCopy.components !== null
      ? `${COMPONENTS_FILE} isn't in the audited commit, so it was ignored; commit it to use it`
      : null;
  const ignored = joinNotices(loadedPolicy?.ignored, fromFile?.ignored, uncommittedCompNotice);
  const source: LoadedDeclaredComponents["source"] = fromPolicy.length > 0 ? POLICY_FILE : fromFile ? COMPONENTS_FILE : loadedPolicy ? POLICY_FILE : null;
  const digest = fromPolicy.length > 0 ? (loadedPolicy?.digest ?? null) : (fromFile?.digest ?? loadedPolicy?.digest ?? null);

  return {
    source,
    digest,
    components: [...byId.values()],
    commands,
    rejected,
    ignored,
  };
}

// Loads committed declared-first component definitions from .agent-readiness/policy.json and/or
// .agent-readiness/components.json in an exported commit tree (or working tree for unsealed check).
export function loadDeclaredComponents(
  tree: string,
  workingCopy: { policy?: string | null; components?: string | null } = {},
): LoadedDeclaredComponents | null {
  const policyPath = join(tree, POLICY_FILE);
  const compPath = join(tree, COMPONENTS_FILE);
  return loadDeclaredFromSources(
    exists(policyPath) ? readText(policyPath) : null,
    exists(compPath) ? readText(compPath) : null,
    workingCopy,
  );
}

// Reads committed declared components strictly from HEAD (or another ref) via `git show`.
export function loadDeclaredComponentsFromHead(repo: string, ref = "HEAD"): LoadedDeclaredComponents | null {
  const readCommit = (rel: string): string | null => {
    const r = git(["show", `${ref}:${rel}`], repo);
    return r.ok ? r.stdout : null;
  };
  const readWorking = (rel: string): string | null => {
    const full = join(repo, rel);
    return exists(full) ? readText(full) : null;
  };
  return loadDeclaredFromSources(
    readCommit(POLICY_FILE),
    readCommit(COMPONENTS_FILE),
    { policy: readWorking(POLICY_FILE), components: readWorking(COMPONENTS_FILE) },
  );
}

// Loads repo-root policy and optionally layers one or more subtree `<scopePath>/.agent-readiness/policy.json`
// files on top so scoped monorepo features inherit parent root defaults while allowing local overrides.
export function loadScopedPolicy(
  tree: string,
  scopePath: string | readonly string[] | null,
  profile?: Profile,
  workingCopy: { policy?: string | null; config?: string | null } = {},
): LoadedPolicy | null {
  let merged = loadPolicy(tree, profile, workingCopy);
  const rawScopes = !scopePath ? [] : typeof scopePath === "string" ? [scopePath] : [...scopePath];
  const scopes: string[] = [];
  for (const s of rawScopes) {
    const clean = normalizeDeclaredRelPath(s);
    if (clean !== "." && !scopes.includes(clean)) scopes.push(clean);
  }
  if (scopes.length === 0) return merged;

  for (const sp of scopes) {
    const subPolicyPath = join(tree, sp, POLICY_FILE);
    if (!exists(subPolicyPath)) continue;
    const subLoaded = parsePolicyText(readText(subPolicyPath), profile);
    const rebasedSub = subLoaded.commands.map((c) => {
      const cwd = c.cwd === "." ? sp : c.cwd.startsWith(`${sp}/`) || c.cwd === sp ? c.cwd : `${sp}/${c.cwd}`;
      return { ...c, cwd, sourceFile: `${sp}/${c.sourceFile}` };
    });
    if (!merged) {
      merged = { ...subLoaded, commands: rebasedSub };
      continue;
    }
    if (!subLoaded.policy) {
      merged.rejected.push(...subLoaded.rejected);
      merged.ignored = joinNotices(merged.ignored, subLoaded.ignored);
      continue;
    }
    const mergedDoc: PolicyDocument = structuredClone(merged.policy ?? { schema: POLICY_SCHEMA });
    if (subLoaded.policy.owner) mergedDoc.owner = subLoaded.policy.owner;
    if (subLoaded.policy.outcomes) mergedDoc.outcomes = { ...mergedDoc.outcomes, ...subLoaded.policy.outcomes };
    if (subLoaded.policy.sandboxSkipTags?.length) {
      mergedDoc.sandboxSkipTags = [...new Set([...(mergedDoc.sandboxSkipTags ?? []), ...subLoaded.policy.sandboxSkipTags])];
    }
    if (subLoaded.policy.maxSkippedOffline !== undefined) mergedDoc.maxSkippedOffline = subLoaded.policy.maxSkippedOffline;
    if (subLoaded.policy.components) {
      mergedDoc.components = { ...(mergedDoc.components ?? {}) };
      for (const [id, comp] of Object.entries(subLoaded.policy.components)) {
        mergedDoc.components[id] = { ...(mergedDoc.components[id] ?? {}), ...comp };
      }
    }
    // Subtree commands override root commands of the same component+kind, rebasing relative cwd into scopePath.
    const overridden = new Set(rebasedSub.map((c) => `${c.component}\u0000${c.kind}`));
    const mergedCommands = [
      ...merged.commands.filter((c) => !overridden.has(`${c.component}\u0000${c.kind}`)),
      ...rebasedSub,
    ];
    merged = {
      source: POLICY_FILE,
      digest: sha256(`${merged.digest ?? ""}:${subLoaded.digest ?? ""}`),
      policy: mergedDoc,
      commands: mergedCommands,
      rejected: [...merged.rejected, ...subLoaded.rejected],
      ignored: joinNotices(merged.ignored, subLoaded.ignored),
    };
  }

  return merged;
}
