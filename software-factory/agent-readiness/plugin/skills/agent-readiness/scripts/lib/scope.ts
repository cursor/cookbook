import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { CHECK_SCHEMA, DEFAULT_CHECK_BUDGET_SEC, UNSEALED_NOTICE, collectDiff, executableChangedLines, narrowTestCommand } from "./check.ts";
import type { CheckFinding, CheckLayerSelection, CheckReport, CheckSeverity, CommandCheckRun } from "./check.ts";
import { CONFIG_FILE, applyCommandConfig, loadCommandConfig } from "./config.ts";
import { checkOnlyCommand, discoverContract } from "./contract.ts";
import { diagnose } from "./diagnose.ts";
import { SKIP_SEGMENT, isUnderSubmodule } from "./discover/inventory.ts";
import { assignShares, changeCounts, normRelPath, shareUnder } from "./discover/ownership.ts";
import type { ChangeCounts } from "./discover/ownership.ts";
import { resolveMaxFiles, scanTreeFiles } from "./discover/scan.ts";
import type { ScanTreeResult } from "./discover/scan.ts";
import { codesOfTool, ecosystemOf, languageOfStack, lockfileNames } from "./languages/index.ts";
import { readPackageJson, yarnBerry, yarnPath, yarnPinned } from "./languages/node.ts";
import { UV_WORKSPACE, pyproject } from "./languages/python.ts";
import { COMPONENTS_FILE, POLICY_FILE, componentPolicy, loadDeclaredComponents, loadPolicyFromHead, loadScopedPolicy } from "./policy.ts";
import type { DeclaredComponent, LoadedPolicy } from "./policy.ts";
import { detectPackageManager, discoverLayout, instructionFiles, isPinnedSemver, lockfileIn } from "./profile.ts";
import { isCiFile } from "./plan/ci.ts";
import { ownTestFiles } from "./plan/test-files.ts";
import { redact, tail } from "./redact.ts";
import { latestRubricVersion, loadRubric } from "./rubric.ts";
import type { Rubric } from "./rubric.ts";
import { runCommand } from "./run.ts";
import { commandsFor, gatingInstruction } from "./score.ts";
import { removalAdvice, secretFindings } from "./secrets.ts";
import { staticSignals } from "./signals.ts";
import { instructionItems, safetyScan } from "./static.ts";
import { notSupportedReason, stack, supported } from "./support.ts";
import type { Audit, CommandKind, Component, ContractCommand, InstructionItem, Language, PackageManager, Profile, SafetyFinding, ScanBound, SecretClass } from "./types.ts";
import { exists, fail, git, ownSkillPath, pinLocation, readText, sanitizeTopic, today } from "./util.ts";
import { WAIVER_FILE, applyWaivers, loadWaivers } from "./waivers.ts";
import { canonicalRepoSlug, listSubmodulePaths } from "./workspace.ts";
import type { ResumeState } from "./workspace.ts";

export { MAX_TOPIC_LENGTH, sanitizeTopic } from "./util.ts";

// The scan's default time bound (--budget-scan). A 25,000-file monorepo scans in well under it;
// what runs past it is sampled, and the report says so.
export const SCAN_BOUND_MINUTES = 3;

// Set as `blocked` on a command or planted-fault result the replay's time budget cut off.
export const BUDGET_OUT = "the audit's time budget ran out (--budget-total or --budget-component)";
export const CUT_OFF = "not replayed: cut off by the time budget (--budget-total)";

const FAULTS_CUT = /; the time budget cut off \d+ of \d+/;
const LOCKFILES = lockfileNames();
const SECRET_SCAN_SKIPS = new Set([
  "package-lock.json",
  "npm-shrinkwrap.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "bun.lock",
  "bun.lockb",
  "poetry.lock",
  "uv.lock",
  "Cargo.lock",
  "go.sum",
  "composer.lock",
  "Gemfile.lock",
  "packages.lock.json",
  "Package.resolved",
  "pubspec.lock",
  "Podfile.lock",
  "Cartfile.resolved",
]);

const n = (x: number) => x.toLocaleString("en-US");

// The reason on a component for a top-level folder the file cap left partly unlisted.
export function capCutReason(cap: number): string {
  return `the scan stopped at its ${n(cap)}-file cap before it listed everything in this folder, so projects in it may be missing`;
}

const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

// The folders the file cap cut short, largest share of changes first. The report and the scan's log
// both name these.
export function capCutFolders(audit: Pick<Audit, "profile">): string[] {
  const cap = audit.profile?.scope?.fileCap;
  if (!cap) return [];
  const reason = capCutReason(cap);
  return (audit.profile?.components ?? []).filter((c) => c.notAssessedReason === reason).sort((a, b) => b.changeShare - a.changeShare).map((c) => c.path);
}

// What the audit read only part of on a large repo, in one clause per part, or null when it read
// everything. The coverage line and the scan's log both use it.
export function sampledScope(audit: Pick<Audit, "profile" | "evidence" | "instructions">): string | null {
  const s = audit.profile?.scope;
  const parts: string[] = [];
  if (s?.fileCap) {
    const cut = capCutFolders(audit);
    const named = cut.length > 8 ? [...cut.slice(0, 8), `${cut.length - 8} more`] : cut;
    parts.push(`the scan stopped at ${n(s.fileCap)} files${cut.length ? `, before it listed everything in ${list(named)}, which ${cut.length === 1 ? "isn't" : "aren't"} assessed` : ", so it left out the deepest files of the largest folders"}`);
  }
  if (s && s.secrets.scanned < s.secrets.total) parts.push(`the secret scan read ${n(s.secrets.scanned)} of ${n(s.secrets.total)} files before the scan's ${s.boundMinutes}-minute bound`);
  if (s && s.assetHistory.read < s.assetHistory.total) parts.push(`git history was read for ${n(s.assetHistory.read)} of ${n(s.assetHistory.total)} agent assets`);
  const cut = audit.evidence.filter((e) => e.blocked === BUDGET_OUT);
  const commands = cut.filter((e) => e.condition !== "faults").length;
  const faults = [...new Set(audit.evidence.filter((e) => e.condition === "faults" && (e.blocked === BUDGET_OUT || FAULTS_CUT.test(e.summary))).map((e) => e.component ?? "*"))];
  if (commands) parts.push(`the time budget cut off ${commands} ${commands === 1 ? "command" : "commands"}`);
  if (faults.length) parts.push(`planted faults in ${faults.join(", ")} stopped at the time budget`);
  const instructions = audit.instructions.filter((i) => i.reason === CUT_OFF).length;
  if (instructions) parts.push(`${instructions} documented ${instructions === 1 ? "command wasn't" : "commands weren't"} run before the time budget ran out`);
  return parts.length ? parts.join("; ") : null;
}

// Contract commands needed for a set of targeted components (used by `--component`, `--scope`, and `--resume`):
// keeps the targeted components' own commands, drops other components' commands, and keeps repo-wide (`*`)
// commands only when at least one targeted component depends on them (`start`, or a kind that component
// doesn't define itself — ignoring fallback installs that only trigger if `*` blocks).
export function componentsContract(contract: ContractCommand[], componentIds: ReadonlySet<string>): ContractCommand[] {
  const targetList = [...componentIds];
  const anyNeedsRepoKind = (kind: CommandKind) =>
    targetList.some(
      (id) => !contract.some((c) => c.component === id && c.kind === kind && (kind !== "install" || !c.fallbackFor)),
    );
  return contract.filter((c) => {
    if (componentIds.has(c.component)) return true;
    if (c.component !== "*") return false;
    if (c.kind === "start") return true;
    return anyNeedsRepoKind(c.kind);
  });
}

// Contract commands needed for a single targeted component (`replay --component <id>`).
export function componentContract(contract: ContractCommand[], componentId: string): ContractCommand[] {
  return componentsContract(contract, new Set([componentId]));
}

// Whether a replay needs the repo-wide executor group started for a set of components.
export function needsRepoWideExecutorFor(contract: ContractCommand[], componentIds?: ReadonlySet<string>): boolean {
  const active = componentIds ? componentsContract(contract, componentIds) : contract;
  return active.some((c) => c.component === "*");
}

// Whether a replay needs the repo-wide executor group started.
export function needsRepoWideExecutor(contract: ContractCommand[], componentId?: string): boolean {
  return needsRepoWideExecutorFor(contract, componentId ? new Set([componentId]) : undefined);
}

export function insideFolder(path: string, dir: string): boolean {
  if (dir === ".") return true;
  const clean = path.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  const cleanDir = dir.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (cleanDir === "" || cleanDir === ".") return true;
  return clean === cleanDir || clean.startsWith(`${cleanDir}/`);
}

function leadingCommandTool(command: string): string {
  const first = command.split(/\s*(?:&&|;|\|\|)\s*/).map((p) => p.trim()).find((p) => p && !/^cd\s/.test(p)) ?? "";
  return first.split(/\s+/).find((w) => !/^[A-Za-z_]\w*=/.test(w)) ?? "";
}

// Instruction items relevant to a single targeted component (`replay --component <id>`),
// excluding instructions owned by other components, explicitly targeting other components' folders,
// or invoking tools for an unrelated language.
export function componentInstructions(items: InstructionItem[], profile: Profile, componentId: string): InstructionItem[] {
  const target = profile.components.find((c) => c.id === componentId);
  if (!target) return items;
  const nested = profile.components.filter((c) => c.path !== ".").sort((a, b) => b.path.length - a.path.length);
  const ownerOf = (p: string) => nested.find((c) => insideFolder(p, c.path)) ?? null;
  const others = nested.filter((c) => c.id !== componentId);

  return items.filter((item) => {
    if (item.cwd && item.cwd !== ".") {
      const cwdOwner = ownerOf(item.cwd);
      if (cwdOwner && cwdOwner.id !== componentId) return false;
    }
    const sourceOwner = ownerOf(item.source);
    if (sourceOwner && sourceOwner.id !== componentId) return false;
    if (target.path !== "." && (insideFolder(item.source, target.path) || (item.cwd && insideFolder(item.cwd, target.path)))) {
      return true;
    }
    if (item.kind === "command") {
      const cdMatch = item.text.match(/(?:^|[\s;&|])cd\s+["']?([^\s"';&|]+)["']?/);
      if (cdMatch) {
        const cdDir = cdMatch[1].replace(/^\.\//, "").replace(/\/+$/, "");
        const cdOwner = ownerOf(cdDir);
        if (cdOwner && cdOwner.id !== componentId) return false;
      }
      for (const other of others) {
        const escPath = other.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const escId = other.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const mentionsOther = new RegExp(`(?:^|\\s)(?:--filter(?:=|\\s+)|-w\\s+|--workspace(?:=|\\s+)|--cwd(?:=|\\s+)|-p\\s+|--package(?:=|\\s+))["']?(?:${escPath}|${escId})["']?(?:\\s|$)`).test(item.text);
        if (mentionsOther) return false;
      }
      if (target.language !== "other") {
        const tool = leadingCommandTool(item.text);
        const codes = codesOfTool(tool);
        if (codes.length > 0 && !codes.includes(target.language)) return false;
      }
    }
    return true;
  });
}

// --- Universal monorepo scoping (`--scope <path>`), declared components, and finding ranking ---

export type ScopeInput = string | readonly string[];

export function isInsideAnyScope(path: string, scopes: readonly string[]): boolean {
  if (scopes.length === 0 || scopes.includes(".")) return true;
  return scopes.some((s) => insideFolder(path, s));
}

export function formatScopeList(scopes: readonly string[]): string {
  return scopes.join(", ");
}

// Validates and normalizes `--scope <path>` against the repository root (and optionally an exported tree).
export function normalizeScopePath(repo: string, rawScope: string, tree?: string): string {
  const trimmed = rawScope.trim();
  if (!trimmed) fail("--scope needs a relative folder path inside the repository (for example `--scope apps/web`).");
  const root = resolve(repo);
  let rel: string;
  if (isAbsolute(trimmed)) {
    const computed = relative(root, resolve(trimmed)).split(sep).join("/");
    if (computed.startsWith("..") || isAbsolute(computed)) {
      fail(`--scope points outside the repository: ${rawScope}`);
    }
    rel = computed || ".";
  } else {
    const cleaned = normalize(trimmed.replace(/\\/g, "/")).replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
    if (cleaned === ".." || cleaned.startsWith("../") || cleaned.split("/").includes("..")) {
      fail(`--scope must stay inside the repository: ${rawScope}`);
    }
    rel = cleaned === "" ? "." : cleaned;
  }
  const base = tree ? resolve(tree) : root;
  const full = rel === "." ? base : join(base, rel);
  if (!existsSync(full)) fail(`--scope path does not exist in the repository: ${rel}`);
  if (!statSync(full).isDirectory()) fail(`--scope must be a directory, not a file: ${rel}`);
  return rel;
}

// Splits repeatable and/or comma-separated raw `--scope` values into raw path tokens.
export function parseRawScopes(rawScopes: ScopeInput): string[] {
  const entries = typeof rawScopes === "string" ? [rawScopes] : [...rawScopes];
  if (entries.length === 0) {
    fail("--scope needs a relative folder path inside the repository (for example `--scope apps/web`).");
  }
  const tokens: string[] = [];
  for (const entry of entries) {
    if (!entry.trim()) {
      fail("--scope needs a relative folder path inside the repository (for example `--scope apps/web`).");
    }
    const parts = entry.split(/[\r\n,]+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length === 0) {
      fail("--scope needs a relative folder path inside the repository (for example `--scope apps/web`).");
    }
    tokens.push(...parts);
  }
  return tokens;
}

// Validates, normalizes, deduplicates, and collapses nested `--scope` paths so passing repeatable
// (`--scope services/billing --scope libs/db`) or comma-separated (`--scope services/billing,libs/db`)
// scopes produces a clean, minimal list of repo-relative directories.
export function normalizeScopePaths(repo: string, rawScopes: ScopeInput, tree?: string): string[] {
  const tokens = parseRawScopes(rawScopes);
  const normalized: string[] = [];
  for (const token of tokens) {
    const rel = normalizeScopePath(repo, token, tree);
    if (!normalized.includes(rel)) normalized.push(rel);
  }
  if (normalized.includes(".")) return ["."];
  return normalized.filter((p) => !normalized.some((other) => other !== p && insideFolder(p, other)));
}

function sanitizeCompId(name: string): string {
  return name.replace(/^@[^/]+\//, "").replace(/[^A-Za-z0-9._-]/g, "-") || "root";
}

const TEMP_FOLDER_NAME = /^(?:tree|work|readiness-[a-z0-9._-]+|tmp-[a-z0-9._-]+)$/i;

// Prevents root components from taking a temporary clone directory name (such as `es-full`,
// `tree`, or `readiness-aud-*`) when the repo has a canonical name from `remote.origin.url`.
export function cleanTempComponentNames(profile: Profile, repo: string, canonicalSlug?: string): void {
  const slug = sanitizeCompId(canonicalSlug ?? canonicalRepoSlug(repo));
  const dirBase = sanitizeCompId(basename(repo));
  const looksTemp = dirBase !== slug || TEMP_FOLDER_NAME.test(dirBase);
  if (!looksTemp) return;
  const taken = new Set(profile.components.map((c) => c.id));
  for (const comp of profile.components) {
    if (comp.path !== ".") continue;
    const isDirNamed = comp.id === dirBase || TEMP_FOLDER_NAME.test(comp.id);
    if (!isDirNamed || comp.id === slug) continue;
    taken.delete(comp.id);
    let candidate = slug;
    if (taken.has(candidate)) {
      const suffix = comp.stack ? sanitizeCompId(comp.stack) : comp.language !== "other" ? comp.language : "root";
      candidate = `${slug}-${suffix}`;
      for (let i = 2; taken.has(candidate); i++) candidate = `${slug}-${suffix}-${i}`;
    }
    comp.id = candidate;
    taken.add(candidate);
  }
}

// Excludes git submodules from components, satellites, and units so checked-out third-party
// submodules are never misattributed as repo components.
export function excludeSubmodulesFromProfile(profile: Profile, submodules: readonly string[]): void {
  if (submodules.length === 0) return;
  profile.components = profile.components.filter((c) => !isUnderSubmodule(c.path, submodules));
  profile.satellites = profile.satellites.filter((s) => !isUnderSubmodule(s.path, submodules));
  if (profile.members) {
    profile.members = profile.members.filter((m) => !isUnderSubmodule(m.path, submodules) && !isUnderSubmodule(m.of, submodules));
  }
  if (profile.units) {
    for (const u of profile.units) {
      if (isUnderSubmodule(u.path, submodules)) {
        u.placement = "excluded";
        u.source = "hint";
        u.reason = "it is a git submodule";
        delete u.of;
      }
    }
  }
  profile.manifests = profile.manifests.filter((f) => !isUnderSubmodule(f, submodules));
  profile.lockfiles = profile.lockfiles.filter((f) => !isUnderSubmodule(f, submodules));
  profile.instructionFiles = profile.instructionFiles.filter((f) => !isUnderSubmodule(f, submodules));
}

function escapeRe(s: string): string {
  return s.replace(/[.+^$()|[\]\\{}]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  const norm = pattern.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (norm === "." || norm === "**") return /^.*$/;
  const parts = norm.split("/");
  let out = "";
  parts.forEach((seg, idx) => {
    if (seg === "**") out += idx === 0 ? "(?:[^/]+/)*" : "(?:/[^/]+)*";
    else {
      const piece = seg.replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]");
      out += (idx === 0 || (idx === 1 && parts[0] === "**") ? "" : "/") + escapeRe(piece).replace(/\\\[\\\^\/\\\]\\\*/g, "[^/]*").replace(/\\\[\\\^\/\\\]/g, "[^/]");
    }
  });
  return new RegExp(`^${out}(?:/.*)?$`);
}

function matchesDeclaredScope(path: string, decl: DeclaredComponent): boolean {
  const clean = normRelPath(path);
  if (decl.exclude?.some((pat) => globToRegExp(pat).test(clean))) return false;
  if (insideFolder(clean, decl.path)) return true;
  if (decl.include?.some((pat) => globToRegExp(pat).test(clean))) return true;
  return false;
}

function componentLockfile(tree: string, dir: string, language: Language, pm: PackageManager | null, rootPm: PackageManager | null, allowRootFallback: boolean): string | null {
  const isJs = language === "ts" || language === "js";
  const effPm = isJs ? (pm ?? rootPm) : pm ?? (language === "py" ? rootPm : null);
  const local = lockfileIn(tree, dir, language, effPm);
  if (local) return local;
  if (!allowRootFallback || dir === ".") return null;
  return lockfileIn(tree, ".", language, effPm);
}

function rootLockfileMatchesAny(lockfile: string, components: readonly Component[], rootPm: PackageManager | null): boolean {
  const name = basename(lockfile);
  for (const c of components) {
    const isJs = c.language === "ts" || c.language === "js";
    const effPm = isJs ? (c.packageManager ?? rootPm) : c.packageManager ?? (c.language === "py" ? rootPm : null);
    const ecoLocks = effPm ? (ecosystemOf(effPm)?.lockfiles ?? []) : [];
    if (ecoLocks.includes(name)) return true;
    if (c.lockfile && basename(c.lockfile) === name) return true;
  }
  return false;
}

function sharesRootEcosystem(c: Component, rootPm: PackageManager | null): boolean {
  if (!rootPm) return false;
  if (c.packageManager === rootPm) return true;
  const rootEco = ecosystemOf(rootPm);
  if (!rootEco) return false;
  const isJs = c.language === "ts" || c.language === "js";
  if (isJs && ["npm", "pnpm", "yarn", "bun"].includes(rootPm) && !c.packageManager) return true;
  if (c.language === "py" && ["pip", "poetry", "uv", "pipenv", "pdm"].includes(rootPm) && !c.packageManager) return true;
  return false;
}

function isEcosystemCompatibleRootCommand(cmd: ContractCommand, comp: Component): boolean {
  if (cmd.component !== "*") return true;
  const text = cmd.command.trim();
  const isNodeCmd = /^(?:(?:corepack\s+)?(?:npm|pnpm|yarn|bun|npx|pnpx|bunx)|(?:node\s+)?(?:eslint|prettier|tsc|biome|oxlint|vitest|jest))\b/.test(text);
  const isPyCmd = /^(?:uv\s+run\s+|poetry\s+run\s+|pipenv\s+run\s+)?(?:pytest|ruff|mypy|flake8|pylint|pyright|black|isort|python3?\s+-m\s+(?:pytest|mypy|ruff|flake8))\b/.test(text);
  const isGoCmd = /^(?:go\s+(?:vet|test|build|tool\s+golangci-lint)|golangci-lint|gotestsum)\b/.test(text);
  const isRustCmd = /^cargo\s+(?:clippy|check|test|build|fmt)\b/.test(text);
  if (isNodeCmd) return comp.language === "ts" || comp.language === "js";
  if (isPyCmd) return comp.language === "py";
  if (isGoCmd) return comp.language === "go";
  if (isRustCmd) return comp.language === "rust";
  return true;
}

function inferLanguageAt(tree: string, dir: string, files: string[]): { language: Language; manifest: string | null; scripts: Record<string, string>; packageManager: PackageManager | null; stack?: string; toolchain?: string } {
  const base = dir === "." ? tree : join(tree, dir);
  const pkg = readPackageJson(base);
  const inside = files.filter((f) => insideFolder(f, dir));
  const rel = (name: string) => (dir === "." ? name : `${dir}/${name}`);
  if (pkg) {
    const isTs = inside.some((f) => /\.(ts|tsx|mts|cts)$/.test(f) && !f.endsWith(".d.ts")) || exists(join(base, "tsconfig.json"));
    const pm = detectPackageManager(base) ?? detectPackageManager(tree);
    let st = "npm";
    if (pm === "bun") st = "bun";
    else if (pm === "pnpm") st = "pnpm";
    else if (pm === "yarn") st = !yarnBerry(tree, dir) ? "yarn" : yarnPinned(tree, dir) ? "yarn-berry" : "yarn-berry-unpinned";
    return { language: isTs ? "ts" : "js", manifest: rel("package.json"), scripts: pkg.scripts ?? {}, packageManager: pm, stack: st };
  }
  const pyManifest = ["pyproject.toml", "setup.py", "requirements.txt"].find((m) => exists(join(base, m)));
  if (pyManifest) {
    const pm = detectPackageManager(base) ?? detectPackageManager(tree) ?? "pip";
    const st = pm === "poetry" ? "poetry" : UV_WORKSPACE.test(pyproject(tree)) || UV_WORKSPACE.test(pyproject(base)) ? "uv-workspace" : pm === "uv" ? "uv" : "pip";
    return { language: "py", manifest: rel(pyManifest), scripts: {}, packageManager: pm, stack: st };
  }
  if (exists(join(base, "go.mod"))) return { language: "go", manifest: rel("go.mod"), scripts: {}, packageManager: "go", stack: "go" };
  if (exists(join(base, "Cargo.toml"))) return { language: "rust", manifest: rel("Cargo.toml"), scripts: {}, packageManager: "cargo", stack: "rust" };
  if (exists(join(base, "pom.xml"))) return { language: "java", manifest: rel("pom.xml"), scripts: {}, packageManager: "maven", stack: "jvm" };
  if (exists(join(base, "build.gradle.kts")) || exists(join(base, "build.gradle"))) {
    const mf = exists(join(base, "build.gradle.kts")) ? "build.gradle.kts" : "build.gradle";
    return { language: inside.some((f) => f.endsWith(".kt")) ? "kotlin" : "java", manifest: rel(mf), scripts: {}, packageManager: "gradle", stack: "jvm" };
  }
  if (exists(join(base, "composer.json"))) return { language: "php", manifest: rel("composer.json"), scripts: {}, packageManager: "composer", stack: "php" };
  if (exists(join(base, "Gemfile"))) return { language: "ruby", manifest: rel("Gemfile"), scripts: {}, packageManager: "bundler", stack: "ruby" };
  return { language: "other", manifest: null, scripts: {}, packageManager: null };
}

// Applies committed declared-first component definitions (`.agent-readiness/policy.json` or
// `.agent-readiness/components.json`) ahead of heuristic discovery, folding nested sub-packages
// into their declared parent component and preserving explicit assessment overrides.
export function applyDeclaredComponents(
  tree: string,
  profile: Profile,
  declared: readonly DeclaredComponent[],
  rubric: Rubric,
  counts: ChangeCounts,
  files: string[] = [],
  submodules: readonly string[] = [],
): void {
  if (declared.length === 0) return;
  const members = [...(profile.members ?? [])];
  const rootPm = profile.packageManager ?? detectPackageManager(tree);
  const declaredIds = new Set<string>();

  for (const decl of declared) {
    if (!exists(decl.path === "." ? tree : join(tree, decl.path))) continue;
    declaredIds.add(decl.id);
    const existing =
      profile.components.find((c) => c.id === decl.id) ??
      profile.components.find((c) => normRelPath(c.path) === normRelPath(decl.path));

    let comp: Component;
    if (existing) {
      comp = existing;
      comp.id = decl.id;
      comp.path = decl.path;
      if (decl.language) comp.language = decl.language;
      if (decl.packageManager) comp.packageManager = decl.packageManager;
      if (decl.archetype) comp.archetype = decl.archetype;
    } else {
      const inferred = inferLanguageAt(tree, decl.path, files);
      const language = decl.language ?? inferred.language;
      const packageManager = decl.packageManager ?? inferred.packageManager;
      const lockfile = componentLockfile(tree, decl.path, language, packageManager, rootPm, decl.inheritRoot);
      comp = {
        id: decl.id,
        path: decl.path,
        language,
        manifest: inferred.manifest,
        scripts: inferred.scripts,
        changes: 0,
        changeShare: 0,
        assessed: false,
        packageManager,
        lockfile,
        ...(inferred.stack ? { stack: inferred.stack } : {}),
        ...(decl.archetype ? { archetype: decl.archetype } : {}),
      };
      profile.components.push(comp);
    }

    // Fold nested discovered components/satellites inside this declared component into `members`
    // unless another declared component explicitly claims that nested path.
    const otherDeclaredPaths = declared.filter((d) => d.id !== decl.id).map((d) => d.path);
    const foldedComps: Component[] = [];
    for (const other of profile.components) {
      if (other === comp) continue;
      if (other.path === comp.path) continue;
      if (otherDeclaredPaths.some((p) => normRelPath(p) === normRelPath(other.path))) continue;
      if (matchesDeclaredScope(other.path, decl)) foldedComps.push(other);
    }
    if (foldedComps.length > 0) {
      const foldedSet = new Set(foldedComps);
      profile.components = profile.components.filter((c) => !foldedSet.has(c));
      for (const f of foldedComps) {
        if (f.manifest && !members.some((m) => m.path === f.path)) {
          members.push({ path: f.path, manifest: f.manifest, of: comp.path, reason: `grouped under declared component ${decl.id} (${decl.sourceFile})` });
        }
      }
    }
    profile.satellites = profile.satellites.filter((s) => !matchesDeclaredScope(s.path, decl) || s.path === ".");

    // Apply explicit `assessed` override or default to assessed when language is supported by the rubric.
    if (decl.assessed === false) {
      comp.assessed = false;
      comp.notAssessedReason = `excluded by ${decl.sourceFile}`;
    } else {
      const supportedLang = rubric.mutation.languages.includes(comp.language === "other" ? "x" : comp.language);
      const stackOk = !comp.stack || supported(comp.stack);
      if (supportedLang && stackOk) {
        comp.assessed = true;
        delete comp.notAssessedReason;
      } else if (!comp.notAssessedReason) {
        comp.assessed = false;
        comp.notAssessedReason = comp.stack && !stackOk ? notSupportedReason(comp.stack) : "no supported toolchain found";
      }
    }
  }

  profile.members = members;
  if (profile.units) {
    for (const u of profile.units) {
      const direct = profile.components.find((c) => normRelPath(c.path) === normRelPath(u.path));
      if (direct) {
        u.placement = "component";
        u.reason = direct.notAssessedReason ? `a component, not assessed: ${direct.notAssessedReason}` : "a declared component";
        delete u.of;
        continue;
      }
      const member = members.find((m) => normRelPath(m.path) === normRelPath(u.path));
      if (member) {
        u.placement = "member";
        u.of = member.of;
        u.reason = member.reason;
      }
    }
  }

  // Recompute shares cleanly with the updated component + member layout.
  const excludedUnits = [...new Set((profile.units ?? []).filter((u) => u.placement === "excluded").map((u) => u.path))];
  profile.ownership = assignShares(profile.components, profile.satellites, counts, rubric, {
    members,
    excluded: excludedUnits,
    submodules: [...submodules],
  });
  profile.totalChanges = profile.ownership.counted ? profile.ownership.changes : profile.components.reduce((s, c) => s + c.changes, 0);
  profile.repoType = profile.components.filter((c) => c.manifest).length > 1 ? "monorepo" : "single";

  // Ensure declared components aren't displaced by maxAssessed while keeping total assessed bounded.
  const assessedDeclared = profile.components.filter((c) => declaredIds.has(c.id) && c.assessed);
  if (assessedDeclared.length > 0) {
    const others = profile.components.filter((c) => !declaredIds.has(c.id) && c.assessed).sort((a, b) => b.changeShare - a.changeShare);
    const remainingSlots = Math.max(0, rubric.components.maxAssessed - assessedDeclared.length);
    for (const dropped of others.slice(remainingSlots)) {
      dropped.assessed = false;
      dropped.notAssessedReason = `outside the ${rubric.components.maxAssessed} most active components`;
    }
  }
}

function hasRunnableScripts(comp: Component): boolean {
  return Object.keys(comp.scripts ?? {}).some((k) => /^(?:test|lint|type[-_]?check|check|build)(?::|$)/i.test(k));
}

function recomputeToolchainForComponents(tree: string, components: Component[], rootPm: PackageManager | null, dockerfile?: string): Profile["toolchain"] {
  const found: string[] = [];
  const missing: string[] = [];
  const nodeLang = (c: Component) => c.language === "ts" || c.language === "js";
  const hasNode = components.some(nodeLang);
  const hasPy = components.some((c) => c.language === "py");

  const checkNodePins = (dir: string, pm: PackageManager | null, label: string) => {
    const pkg = readPackageJson(dir === "." ? tree : join(tree, dir));
    const rootPkg = readPackageJson(tree);
    const prefix = dir === "." ? "" : `${dir}/`;
    if (pm === "bun") {
      const bunPin = [".bun-version", ".tool-versions"].find((f) => exists(join(tree, dir, f)) || exists(join(tree, f)));
      if (/^bun@/.test(pkg?.packageManager ?? "")) found.push(`${prefix}package.json packageManager`);
      else if (/^bun@/.test(rootPkg?.packageManager ?? "")) found.push("package.json packageManager");
      else if (isPinnedSemver(pkg?.engines?.bun)) found.push(`${prefix}package.json engines.bun`);
      else if (isPinnedSemver(rootPkg?.engines?.bun)) found.push("package.json engines.bun");
      else if (bunPin) found.push(exists(join(tree, dir, bunPin)) ? `${prefix}${bunPin}` : bunPin);
      else missing.push(`the Bun version${label} (packageManager or engines.bun in package.json)`);
      return;
    }
    const nodePin = [".nvmrc", ".node-version", ".tool-versions"].find((f) => exists(join(tree, dir, f)) || exists(join(tree, f)));
    if (nodePin) found.push(exists(join(tree, dir, nodePin)) ? `${prefix}${nodePin}` : nodePin);
    else if (isPinnedSemver(pkg?.engines?.node)) found.push(`${prefix}package.json engines.node`);
    else if (isPinnedSemver(rootPkg?.engines?.node)) found.push("package.json engines.node");
    else if (pkg?.volta?.node) found.push(`${prefix}package.json volta`);
    else if (rootPkg?.volta?.node) found.push("package.json volta");
    else missing.push(`the Node version${label} (.nvmrc or engines.node)`);
    if (pm === "pnpm" || pm === "yarn") {
      const yp = pm === "yarn" ? yarnPath(tree, dir) : null;
      if ((pkg?.packageManager ?? "").toLowerCase().startsWith(`${pm}@`)) found.push(`${prefix}package.json packageManager`);
      else if ((rootPkg?.packageManager ?? "").toLowerCase().startsWith(`${pm}@`)) found.push("package.json packageManager");
      else if (yp) found.push(`${yp} yarnPath`);
      else missing.push(`the ${pm} version${label} (packageManager in package.json)`);
    }
  };

  if (hasNode) {
    const nodeComps = components.filter(nodeLang);
    if (nodeComps.length === 1) {
      checkNodePins(nodeComps[0].path, nodeComps[0].packageManager ?? rootPm, "");
    } else {
      for (const c of nodeComps) checkNodePins(c.path, c.packageManager ?? rootPm, ` for ${c.id}`);
    }
  }
  if (hasPy && !hasNode) {
    const pyPin = components.find((c) => exists(join(tree, c.path, ".python-version")));
    if (pyPin) found.push(pyPin.path === "." ? ".python-version" : `${pyPin.path}/.python-version`);
    else if (exists(join(tree, ".python-version"))) found.push(".python-version");
    else missing.push("the Python version (.python-version)");
  }
  for (const c of components) {
    const lang = languageOfStack(c.stack);
    if (!lang?.replay) continue;
    const p = lang.replay.pins(tree, c.path);
    found.push(...p.found);
    missing.push(...p.missing.map((m) => (components.length > 1 ? `${m} for ${c.id}` : m)));
  }
  if (dockerfile && exists(join(tree, ".cursor", dockerfile))) {
    const text = readText(join(tree, ".cursor", dockerfile));
    const hasDockerNode = /^\s*FROM\s+(?:\S+\/)?node:\d/im.test(text) || /^\s*(ARG|ENV)\s+NODE_(VERSION|MAJOR)[= ]\s*\d/im.test(text);
    const hasDockerPy = /^\s*FROM\s+(?:\S+\/)?python:\d/im.test(text) || /^\s*(ARG|ENV)\s+PYTHON_(VERSION|MAJOR)[= ]\s*\d/im.test(text);
    if (hasDockerNode) found.push(`.cursor/${dockerfile} (Node)`);
    if (hasDockerPy) found.push(`.cursor/${dockerfile} (Python)`);
  }
  if (found.length === 0 && missing.length === 0) {
    missing.push("a toolchain version this rubric can read (.nvmrc, engines.node, .python-version or the declared image)");
  }
  const uniqFound = [...new Set(found)];
  const uniqMissing = [...new Set(missing)];
  return { pinned: uniqMissing.length === 0 && uniqFound.length > 0, files: uniqFound, missing: uniqMissing };
}

export interface MonorepoScopeResult {
  profile: Profile;
  scopePath: string;
  scopePaths: string[];
  matchedComponents: Component[];
  inheritedRoot: boolean;
}

// Reads root-level files (depth 1 plus .cursor/.github workflows/rules) in O(root entries) so
// scoped scans on huge monorepos never need to walk hundreds of thousands of unrelated files.
function rootShallowFiles(tree: string): string[] {
  const out: string[] = [];
  let topEntries;
  try {
    topEntries = readdirSync(tree, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  } catch {
    return out;
  }
  for (const e of topEntries) {
    if (e.isFile()) out.push(e.name);
  }
  for (const sub of [".cursor", ".cursor/rules", ".github", ".github/workflows", ".github/instructions"]) {
    const full = join(tree, sub);
    if (!existsSync(full)) continue;
    try {
      for (const e of readdirSync(full, { withFileTypes: true })) {
        if (e.isFile()) out.push(`${sub}/${e.name}`);
      }
    } catch {
      // Ignore unreadable metadata folders.
    }
  }
  return out;
}

// Reads depth-1 files in strict ancestor directories of each scoped path (O(depth)) so scoping
// to a nested feature folder inside a service (e.g. `services/billing/src/webhooks`) still sees
// the enclosing component's manifest, lockfile, and instruction files without walking siblings.
function ancestorShallowFiles(tree: string, scopePaths: readonly string[]): string[] {
  const visited = new Set<string>();
  const out: string[] = [];
  for (const sp of scopePaths) {
    if (sp === ".") continue;
    let parent = dirname(sp);
    while (parent && parent !== "." && parent !== "/") {
      if (!visited.has(parent)) {
        visited.add(parent);
        try {
          const entries = readdirSync(join(tree, parent), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          for (const e of entries) {
            if (e.isFile()) out.push(`${parent}/${e.name}`);
          }
        } catch {
          // Ignore unreadable ancestor directories.
        }
      }
      const next = dirname(parent);
      if (next === parent) break;
      parent = next;
    }
  }
  return out;
}

// Fast subtree-first profile builder for `--scope <path>` (1 or N paths): walks only the scoped
// subtrees plus shallow root/ancestor metadata (O(scope size) instead of O(monorepo size)),
// applies declared-first component config, and inherits parent root workspace/toolchain context cleanly.
export function buildScopedProfile(
  repo: string,
  tree: string,
  rawScope: ScopeInput,
  rubric: Rubric,
  opts: {
    commit?: string;
    maxFiles?: number;
    declared?: readonly DeclaredComponent[];
    submodules?: readonly string[];
    scanTelemetry?: ScanTreeResult;
    topic?: string;
  } = {},
): MonorepoScopeResult & { scanTelemetry: ScanTreeResult } {
  const scopePaths = normalizeScopePaths(repo, rawScope, tree);
  const cleanTopic = opts.topic !== undefined ? sanitizeTopic(opts.topic) : undefined;
  const commit = opts.commit ?? "HEAD";
  const maxFiles = opts.maxFiles ?? resolveMaxFiles();
  const submodules = opts.submodules ?? listSubmodulePaths(repo, commit);
  const scanTel = opts.scanTelemetry ?? scanTreeFiles(tree, { scopes: scopePaths, maxFiles, submodules, outputDirs: true });
  const rootFiles = rootShallowFiles(tree);
  const ancestorFiles = ancestorShallowFiles(tree, scopePaths);
  const combinedFiles = [...new Set([...rootFiles, ...ancestorFiles, ...scanTel.files])];
  const pm = detectPackageManager(tree);
  const scopedCounts = changeCounts(repo, rubric, commit, scopePaths);
  const hintShare = rubric.components.satelliteHintShare;
  const layout = discoverLayout(
    tree,
    combinedFiles,
    canonicalRepoSlug(repo),
    hintShare === undefined ? {} : { shareOf: (d) => shareUnder(scopedCounts, d), hintShare },
  );
  const envPath = join(tree, ".cursor", "environment.json");
  let environmentJson: Profile["environmentJson"] = null;
  if (exists(envPath)) {
    try {
      const env = JSON.parse(readText(envPath)) as { install?: string; start?: string; build?: { dockerfile?: string; context?: string } };
      environmentJson = { path: ".cursor/environment.json", install: env.install, start: env.start, build: env.build?.dockerfile ? { dockerfile: env.build.dockerfile, context: env.build.context } : undefined };
    } catch {
      environmentJson = { path: ".cursor/environment.json" };
    }
  }
  const baseProfile: Profile = {
    ...(scopedCounts.failed ? { sharesUnread: scopedCounts.failed } : {}),
    repoType: layout.components.filter((c) => c.manifest).length > 1 ? "monorepo" : "single",
    packageManager: pm,
    manifests: combinedFiles.filter((f) => /(^|\/)(package\.json|pyproject\.toml|setup\.py|requirements[^/]*\.txt|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|Gemfile|composer\.json|Package\.swift|pubspec\.yaml|[^/]+\.(csproj|fsproj|vbproj|sln))$/.test(f) && !f.split("/").slice(0, -1).some((s) => SKIP_SEGMENT.test(s))),
    lockfiles: combinedFiles.filter((f) => LOCKFILES.includes(basename(f)) && (dirname(f) === "." || layout.components.some((c) => c.packageManager && c.path === dirname(f)))),
    ciFiles: combinedFiles.filter((f) => isCiFile(f, tree)),
    instructionFiles: instructionFiles(combinedFiles),
    toolchain: { pinned: false, files: [], missing: [] },
    environmentJson,
    components: layout.components,
    satellites: layout.satellites,
    members: layout.members,
    units: layout.units,
    historyDays: rubric.components.historyDays,
    totalChanges: 0,
  };
  cleanTempComponentNames(baseProfile, repo);
  excludeSubmodulesFromProfile(baseProfile, submodules);
  if (opts.declared?.length) {
    applyDeclaredComponents(tree, baseProfile, opts.declared, rubric, scopedCounts, scanTel.files, submodules);
  }
  const scoped = applyMonorepoScope(repo, tree, baseProfile, scopePaths, rubric, {
    commit,
    declared: opts.declared,
    submodules,
    scanFiles: scanTel.files,
  });
  const activeScopes = scopePaths.filter((s) => s !== ".");
  scoped.profile.scope = {
    boundMinutes: SCAN_BOUND_MINUTES,
    files: scanTel.files.length,
    fileCap: scanTel.fileCap,
    secrets: { scanned: 0, total: scanTel.files.length },
    assetHistory: { read: 0, total: 0 },
    ...(activeScopes.length > 0 ? { scopePath: activeScopes[0], scopePaths: activeScopes } : {}),
    ...(cleanTopic ? { topic: cleanTopic } : {}),
  };
  if (rubric.attribution) {
    for (const c of scoped.profile.components.filter((x) => x.assessed)) {
      c.testFiles = ownTestFiles(scanTel.files, { components: scoped.profile.components, satellites: scoped.profile.satellites }, c);
    }
  }
  return { ...scoped, scanTelemetry: scanTel };
}

function uniqueComponentId(baseId: string, taken: ReadonlySet<string>, compPath: string): string {
  if (!taken.has(baseId)) return baseId;
  const fromPath = sanitizeCompId(compPath.replace(/\//g, "-"));
  if (fromPath && !taken.has(fromPath)) return fromPath;
  for (let i = 2; ; i++) {
    const candidate = `${baseId}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
}

// Scopes a profile to one or more features/subtrees (`--scope <path>`, repeatable or comma-separated)
// inside a monorepo:
// 1. Honors committed declared components matching/covering each scoped path first.
// 2. Otherwise discovers components at or inside each scoped path (promoting the path itself
//    when it holds a manifest with runnable scripts and folding scriptless nested sub-packages
//    into its members, so feature folders like `sand/` aren't split into unassessed slices).
// 3. Falls back to the enclosing component if a scoped path is a subfolder inside one.
// 4. Merges matched components across all scoped paths and recomputes change shares and toolchain pins.
export function applyMonorepoScope(
  repo: string,
  tree: string,
  profile: Profile,
  rawScope: ScopeInput,
  rubric: Rubric,
  opts: {
    commit?: string;
    declared?: readonly DeclaredComponent[];
    submodules?: readonly string[];
    scanFiles?: string[];
  } = {},
): MonorepoScopeResult {
  const scopePaths = normalizeScopePaths(repo, rawScope, tree);
  const scopeLabel = formatScopeList(scopePaths);
  if (scopePaths.length === 1 && scopePaths[0] === ".") {
    return {
      profile,
      scopePath: ".",
      scopePaths: ["."],
      matchedComponents: profile.components.filter((c) => c.assessed),
      inheritedRoot: false,
    };
  }
  const commit = opts.commit ?? "HEAD";
  const submodules = opts.submodules ?? [];
  const declared = opts.declared ?? [];
  const scopedFiles = opts.scanFiles ?? scanTreeFiles(tree, { scopes: scopePaths, submodules, outputDirs: true }).files;
  const scopedCounts = changeCounts(repo, rubric, commit, scopePaths);
  const rootPm = profile.packageManager ?? detectPackageManager(tree);

  const matchedByPath = new Map<string, Component>();
  const takenIds = new Set<string>();
  const members: NonNullable<Profile["members"]> = [];
  const memberPaths = new Set<string>();
  const pushMember = (m: NonNullable<Profile["members"]>[number]) => {
    const key = normRelPath(m.path);
    if (memberPaths.has(key)) return;
    memberPaths.add(key);
    members.push(m);
  };
  for (const m of profile.members ?? []) {
    if (isInsideAnyScope(m.path, scopePaths) || isInsideAnyScope(m.of, scopePaths)) pushMember(m);
  }

  for (const scopePath of scopePaths) {
    const filesForScope = scopedFiles.filter((f) => insideFolder(f, scopePath));

    // 1. Existing/declared components inside scopePath, or declared components whose include covers scopePath.
    const declaredCoveringIds = new Set(
      declared
        .filter((d) => d.path !== "." && (insideFolder(d.path, scopePath) || matchesDeclaredScope(scopePath, d)))
        .map((d) => d.id),
    );
    let localMatched: Component[] = profile.components.filter(
      (c) => (c.path !== "." && insideFolder(c.path, scopePath)) || declaredCoveringIds.has(c.id),
    );

    // If scopePath itself has a manifest not yet represented in `localMatched` (e.g. skipped/satellite/capped),
    // materialize it so the scoped feature folder is never dropped.
    const hasDirectAtScope = localMatched.some((c) => normRelPath(c.path) === scopePath);
    if (!hasDirectAtScope) {
      const inferred = inferLanguageAt(tree, scopePath, filesForScope);
      if (inferred.manifest) {
        const pkg = readPackageJson(join(tree, scopePath));
        const directId = uniqueComponentId(sanitizeCompId(pkg?.name ?? basename(scopePath)), takenIds, scopePath);
        const direct: Component = {
          id: directId,
          path: scopePath,
          language: inferred.language,
          manifest: inferred.manifest,
          scripts: inferred.scripts,
          changes: 0,
          changeShare: 0,
          assessed: false,
          packageManager: inferred.packageManager,
          lockfile: componentLockfile(tree, scopePath, inferred.language, inferred.packageManager, rootPm, true),
          ...(inferred.stack ? { stack: inferred.stack } : {}),
        };
        localMatched.unshift(direct);
      }
    }

    // If still empty, run layout discovery over the scoped subtree files directly.
    if (localMatched.length === 0 && filesForScope.length > 0) {
      const subLayout = discoverLayout(tree, filesForScope, basename(scopePath), { shareOf: (d) => shareUnder(scopedCounts, d), hintShare: rubric.components.satelliteHintShare });
      localMatched = subLayout.components.filter((c) => c.path !== "." && insideFolder(c.path, scopePath));
    }

    // If scopePath is a subfolder inside an enclosing component (e.g. `apps/web/src/checkout`), match the enclosing component.
    if (localMatched.length === 0) {
      const enclosing = profile.components
        .filter((c) => insideFolder(scopePath, c.path))
        .sort((a, b) => (b.path === "." ? 0 : b.path.length) - (a.path === "." ? 0 : a.path.length))[0];
      if (enclosing) localMatched = [enclosing];
    }

    if (localMatched.length === 0) {
      fail(`No component or manifest found under --scope ${scopePath}. Add a manifest there or declare it in ${POLICY_FILE} or ${COMPONENTS_FILE}.`);
    }

    // When scopePath itself is a component with runnable scripts (e.g. `sand/package.json`) and no
    // explicit declared component separates its children, fold scriptless sub-packages under
    // scopePath into its members so the feature isn't fragmented into unassessed slices.
    const directComp = localMatched.find((c) => normRelPath(c.path) === scopePath);
    if (directComp && hasRunnableScripts(directComp)) {
      const declaredSubPaths = new Set(declared.filter((d) => normRelPath(d.path) !== scopePath).map((d) => normRelPath(d.path)));
      const keep: Component[] = [directComp];
      for (const c of localMatched) {
        if (c === directComp) continue;
        if (declaredSubPaths.has(normRelPath(c.path)) || hasRunnableScripts(c) || !insideFolder(c.path, scopePath)) {
          keep.push(c);
        } else if (c.manifest) {
          pushMember({ path: c.path, manifest: c.manifest, of: directComp.path, reason: `nested sub-package under scoped feature ${scopePath} without its own test/check scripts` });
        }
      }
      localMatched = keep;
    }

    for (const c of localMatched) {
      const pathKey = normRelPath(c.path);
      if (matchedByPath.has(pathKey)) continue;
      if (takenIds.has(c.id)) {
        c.id = uniqueComponentId(c.id, takenIds, c.path);
      }
      takenIds.add(c.id);
      matchedByPath.set(pathKey, c);
    }
  }

  const matched: Component[] = [...matchedByPath.values()];

  // Recompute shares strictly over the scoped paths' changes and mark supported matched components assessed.
  const scopedSatellites = profile.satellites.filter(
    (s) => s.path !== "." && isInsideAnyScope(s.path, scopePaths) && !matched.some((c) => normRelPath(c.path) === normRelPath(s.path)),
  );
  const ownership = assignShares(matched, scopedSatellites, scopedCounts, rubric, {
    members,
    submodules: [...submodules],
  });

  const supportedMatched: Component[] = [];
  for (const c of matched) {
    const decl = declared.find((d) => d.id === c.id || normRelPath(d.path) === normRelPath(c.path));
    if (!c.lockfile) {
      c.lockfile = componentLockfile(tree, c.path, c.language, c.packageManager ?? null, rootPm, decl ? decl.inheritRoot : true);
    }
    if (decl?.assessed === false) {
      c.assessed = false;
      c.notAssessedReason = `excluded by ${decl.sourceFile}`;
      continue;
    }
    const langOk = rubric.mutation.languages.includes(c.language === "other" ? "x" : c.language);
    const stackOk = !c.stack || supported(c.stack);
    if (langOk && stackOk) {
      delete c.notAssessedReason;
      supportedMatched.push(c);
    } else {
      c.assessed = false;
      if (!c.notAssessedReason) {
        c.notAssessedReason = c.stack && !stackOk ? notSupportedReason(c.stack) : c.language === "other" ? "no supported toolchain found" : `${c.stack ? stack(c.stack).label : c.language} isn't scored under rubric ${rubric.version}`;
      }
    }
  }
  supportedMatched.sort((a, b) => b.changeShare - a.changeShare || Number(!hasRunnableScripts(a)) - Number(!hasRunnableScripts(b)));
  supportedMatched.slice(0, rubric.components.maxAssessed).forEach((c) => (c.assessed = true));
  supportedMatched.slice(rubric.components.maxAssessed).forEach((c) => {
    c.assessed = false;
    c.notAssessedReason = `outside the ${rubric.components.maxAssessed} most active components in ${scopeLabel}`;
  });

  const inheritedRoot = matched.some((c) => {
    const decl = declared.find((d) => d.id === c.id || normRelPath(d.path) === normRelPath(c.path));
    return decl ? decl.inheritRoot : true;
  });

  const inScopeOrMatched = (file: string) =>
    isInsideAnyScope(file, scopePaths) || matched.some((c) => c.path !== "." && insideFolder(file, c.path));

  const rootManifests = inheritedRoot ? profile.manifests.filter((f) => !f.includes("/")) : [];
  const rootLockfiles = inheritedRoot
    ? profile.lockfiles.filter((f) => !f.includes("/") && rootLockfileMatchesAny(f, matched, rootPm))
    : [];
  const rootInstructions = inheritedRoot ? profile.instructionFiles.filter((f) => !f.includes("/") || f.startsWith(".cursor/") || f.startsWith(".github/") || f.startsWith(".claude/") || f.startsWith(".agents/")) : [];

  const scopedProfile: Profile = {
    ...profile,
    repoType: matched.filter((c) => c.manifest).length > 1 ? "monorepo" : "single",
    manifests: [...new Set([...rootManifests, ...profile.manifests.filter(inScopeOrMatched), ...matched.map((c) => c.manifest).filter((m): m is string => Boolean(m))])].sort(),
    lockfiles: [...new Set([...rootLockfiles, ...profile.lockfiles.filter(inScopeOrMatched), ...matched.map((c) => c.lockfile).filter((l): l is string => Boolean(l))])].sort(),
    instructionFiles: [...new Set([...rootInstructions, ...profile.instructionFiles.filter(inScopeOrMatched), ...instructionFiles(scopedFiles)])],
    toolchain: recomputeToolchainForComponents(tree, matched.filter((c) => c.assessed), rootPm, profile.environmentJson?.build?.dockerfile),
    components: matched,
    satellites: scopedSatellites,
    members,
    units: (profile.units ?? []).filter((u) => inScopeOrMatched(u.path) || (inheritedRoot && u.path === ".")),
    ownership,
    totalChanges: ownership.counted ? ownership.changes : matched.reduce((s, c) => s + c.changes, 0),
  };

  return { profile: scopedProfile, scopePath: scopePaths[0], scopePaths, matchedComponents: matched.filter((c) => c.assessed), inheritedRoot };
}

// Inherits parent root install/commands when appropriate for scoped components (e.g. root workspace
// lockfile install or root policy wildcard commands) without overriding commands the component defines.
export function inheritRootContract(
  contract: ContractCommand[],
  profile: Profile,
  tree: string,
  rubric: Rubric,
  opts: {
    scopePath?: string | null;
    scopePaths?: readonly string[];
    declared?: readonly DeclaredComponent[];
    policy?: LoadedPolicy | null;
    safety?: Audit["safety"];
  } = {},
): ContractCommand[] {
  const out = [...contract];
  const assessed = profile.components.filter((c) => c.assessed);
  if (assessed.length === 0) return out;

  const declared = opts.declared ?? [];
  const inherits = (compId: string): boolean => {
    const d = declared.find((x) => x.id === compId);
    if (d) return d.inheritRoot;
    if (opts.policy) return componentPolicy(opts.policy, compId).inheritRoot;
    return true;
  };
  const anyInherits = assessed.some((c) => inherits(c.id));
  if (!anyInherits) return out;

  // If a scoped component shares the repo root's ecosystem and has no install command yet, inherit
  // the parent root's install from `discoverContract` against a minimal root view.
  const needsRootInstall = assessed.some(
    (c) =>
      inherits(c.id) &&
      sharesRootEcosystem(c, profile.packageManager) &&
      !out.some((cmd) => cmd.kind === "install" && (cmd.component === c.id || cmd.component === "*")),
  );
  if (needsRootInstall && profile.packageManager) {
    const rootProbe: Profile = {
      ...profile,
      components: [
        ...assessed,
      ],
    };
    const rootContract = discoverContract(rootProbe, tree, rubric, opts.safety ?? []);
    for (const cmd of rootContract) {
      if (cmd.component !== "*") continue;
      if (cmd.kind !== "install" && cmd.kind !== "doctor" && cmd.kind !== "start") continue;
      if (!out.some((existing) => existing.id === cmd.id || (existing.component === "*" && existing.kind === cmd.kind && existing.command === cmd.command))) {
        out.push(cmd);
      }
    }
  }

  // Apply inherited root `*` policy commands for kinds a scoped component does not define itself.
  if (opts.policy) {
    for (const pc of opts.policy.commands.filter((c) => c.component === "*")) {
      const needed = assessed.some((c) => inherits(c.id) && !out.some((existing) => existing.component === c.id && existing.kind === pc.kind));
      if (!needed) continue;
      const existsSame = out.some((existing) => existing.component === "*" && existing.kind === pc.kind && existing.command === pc.cmd);
      if (!existsSame) {
        out.push({
          id: `cmd-repo-${pc.kind}-inherited`,
          kind: pc.kind,
          component: "*",
          cwd: pc.cwd,
          command: pc.cmd,
          source: `${pc.sourceFile}:${pc.line}`,
          reason: `${pc.reason} (inherited from root policy, reviewed by ${pc.by})`,
          timeoutSec: rubric.budgets.commandTimeoutSec,
          tier: "override",
          confidence: "declared",
        });
      }
    }
  }

  return out;
}

const ROOT_CONFIG_FILE = /^(?:[^/]+|\.(?:cursor|github|claude|agents|agent-readiness)\/.+)$/;

function normalizeScopeFilter(scope: ScopeInput | null | undefined): string[] {
  if (!scope) return [];
  const raw = typeof scope === "string" ? [scope] : [...scope];
  const out: string[] = [];
  for (const item of raw) {
    for (const part of item.split(/[\r\n,]+/)) {
      const cleaned = part.trim().replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
      if (!cleaned) continue;
      if (cleaned === ".") return [];
      if (!out.includes(cleaned)) out.push(cleaned);
    }
  }
  return out;
}

function locationTier(location: string | null | undefined, scopes: readonly string[]): 0 | 1 | 2 {
  if (!location || scopes.length === 0) return 0;
  const clean = location.replace(/:\d+(?:-\d+)?$/, "").replace(/\\/g, "/").replace(/^(?:\.\/)+/, "");
  if (scopes.some((s) => insideFolder(clean, s))) return 0;
  if (clean === "." || ROOT_CONFIG_FILE.test(clean)) return 1;
  return 2;
}

// Ranks findings cleanly for one or more scoped paths:
// 1. Direct findings inside ANY scoped path first (tier 0),
// 2. Inherited root/shared findings second (tier 1),
// 3. Ordered by priority (lower number = higher urgency) within each tier.
export function rankScopedFindings<T>(
  items: readonly T[],
  scope: ScopeInput | null | undefined,
  locationOf: (item: T) => string | null | undefined,
  priorityOf: (item: T) => number,
): T[] {
  const scopes = normalizeScopeFilter(scope);
  return items
    .map((item, index) => ({
      item,
      index,
      tier: scopes.length > 0 ? locationTier(locationOf(item), scopes) : 0,
      priority: priorityOf(item),
    }))
    .sort((a, b) => a.tier - b.tier || a.priority - b.priority || a.index - b.index)
    .map((x) => x.item);
}

// Filters and ranks safety findings across one or more scoped subtrees (keeping direct in-scope
// findings at tier 0 and inherited root config findings at tier 1, dropping unrelated siblings and submodules).
export function scopeSafetyFindings(
  findings: readonly SafetyFinding[],
  scope: ScopeInput | null | undefined,
  submodules: readonly string[] = [],
): SafetyFinding[] {
  const withoutSub = findings.filter((f) => !isUnderSubmodule(f.file, submodules));
  const scopes = normalizeScopeFilter(scope);
  if (scopes.length === 0) return withoutSub;
  const kept = withoutSub.filter((f) => locationTier(f.file, scopes) < 2);
  return rankScopedFindings(
    kept,
    scopes,
    (f) => f.file,
    (f) => (f.blocking ? 0 : f.review && !f.waived ? 1 : 2),
  );
}

// Runs safetyScan across 1 or N scoped subtrees, aggregating secret-scan telemetry cleanly across
// all scopes, deduplicating findings, re-numbering IDs, and ranking via scopeSafetyFindings.
export function scanScopedSafety(
  tree: string,
  profile: Profile,
  scopePaths: readonly string[],
  bound: ScanBound,
  blockingSecrets?: readonly SecretClass[],
  reviewSecrets?: readonly SecretClass[],
  submodules: readonly string[] = [],
): SafetyFinding[] {
  const activeScopes = normalizeScopeFilter(scopePaths);
  if (activeScopes.length === 0) {
    const all = safetyScan(tree, profile, bound, blockingSecrets, reviewSecrets);
    return submodules.length > 0 ? scopeSafetyFindings(all, null, submodules) : all;
  }
  const combined: SafetyFinding[] = [];
  const seen = new Set<string>();
  let totalScanned = 0;
  let totalFiles = 0;
  let totalRead = 0;

  for (const sp of activeScopes) {
    const subBound: ScanBound = {
      until: bound.until,
      scope: {
        boundMinutes: bound.scope.boundMinutes,
        files: 0,
        fileCap: null,
        secrets: { scanned: 0, total: 0, read: 0 },
        assetHistory: { read: 0, total: 0 },
      },
    };
    const subManifests = profile.manifests
      .filter((m) => insideFolder(m, sp))
      .map((m) => (m === sp ? "." : m.slice(sp.length + 1)));
    const raw = safetyScan(
      join(tree, sp),
      { ...profile, manifests: subManifests },
      subBound,
      blockingSecrets,
      reviewSecrets,
    );
    totalScanned += subBound.scope.secrets.scanned;
    totalFiles += subBound.scope.secrets.total;
    totalRead += subBound.scope.secrets.read ?? 0;
    for (const s of raw) {
      const file = s.file === "." ? sp : `${sp}/${s.file}`;
      const key = `${s.kind}\u0000${file}\u0000${s.line ?? 0}\u0000${s.detail}`;
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push({ ...s, file });
    }
  }

  bound.scope.secrets = { scanned: totalScanned, total: totalFiles, read: totalRead };
  const ranked = scopeSafetyFindings(combined, activeScopes, submodules);
  return ranked.map((s, idx) => ({ ...s, id: `saf-${String(idx + 1).padStart(3, "0")}` }));
}

function isFailedInstructionResult(r: InstructionItem["result"]): boolean {
  switch (r) {
    case "fail":
      return true;
    case "pass":
    case "not_run":
      return false;
    default: {
      const _exhaustive: never = r;
      throw new Error(`Unhandled instruction result: ${String(_exhaustive)}`);
    }
  }
}

// Filters and ranks instruction items across one or more scoped subtrees (keeping in-scope instructions
// at tier 0 and root instructions relevant to the scoped components' languages at tier 1, dropping
// unrelated siblings and submodules).
export function scopeInstructions(
  items: readonly InstructionItem[],
  profile: Profile,
  scope: ScopeInput | null | undefined,
  submodules: readonly string[] = [],
): InstructionItem[] {
  const withoutSub = items.filter((i) => !isUnderSubmodule(i.source, submodules));
  const scopes = normalizeScopeFilter(scope);
  if (scopes.length === 0) return withoutSub;
  const langs = new Set(profile.components.filter((c) => c.assessed && c.language !== "other").map((c) => c.language));
  const inAnyScope = (p: string) => scopes.some((s) => insideFolder(p, s));
  const kept = withoutSub.filter((item) => {
    const srcTier = locationTier(item.source, scopes);
    if (srcTier === 0) return true;
    if (srcTier > 1) return false;
    // Root-level instruction: exclude commands explicitly targeting another directory or unrelated language.
    if (item.cwd && item.cwd !== "." && !inAnyScope(item.cwd)) return false;
    if (item.kind === "command") {
      const cdMatch = item.text.match(/(?:^|[\s;&|])cd\s+["']?([^\s"';&|]+)["']?/);
      if (cdMatch) {
        const cdDir = cdMatch[1].replace(/^\.\//, "").replace(/\/+$/, "");
        if (cdDir !== "." && !inAnyScope(cdDir)) return false;
      }
      if (langs.size > 0) {
        const tool = leadingCommandTool(item.text);
        const codes = codesOfTool(tool);
        if (codes.length > 0 && !codes.some((c) => langs.has(c))) return false;
      }
    }
    return true;
  });
  return rankScopedFindings(
    kept,
    scopes,
    (i) => i.source,
    (i) => (isFailedInstructionResult(i.result) ? 0 : i.category === "replay" ? 1 : 2),
  );
}

function isTextFile(path: string): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size === 0 || st.size > 2 * 1024 * 1024) return false;
    const buf = readFileSync(path);
    const sample = buf.subarray(0, Math.min(buf.length, 4096));
    return !sample.includes(0);
  } catch {
    return false;
  }
}

// Continues secret scanning across files beyond the legacy 50k cap in large unscoped repos, up to
// `bound.until`, so large repos are never silently truncated at 50,000 files.
export function continueSecretScanPastCap(
  tree: string,
  allFiles: readonly string[],
  alreadySeenFiles: ReadonlySet<string>,
  bound: ScanBound,
  existingFindings: SafetyFinding[],
  blockingSecrets?: readonly SecretClass[],
  reviewSecrets?: readonly SecretClass[],
): SafetyFinding[] {
  const extra = allFiles.filter((f) => !alreadySeenFiles.has(f));
  if (extra.length === 0) return existingFindings;
  const out = [...existingFindings];
  let nextNum = out.length + 1;
  bound.scope.files = allFiles.length;
  bound.scope.secrets.total = allFiles.length;
  for (const file of extra) {
    if (Date.now() > bound.until) break;
    bound.scope.secrets.scanned++;
    if (ownSkillPath(file) || SECRET_SCAN_SKIPS.has(basename(file))) continue;
    const full = join(tree, file);
    if (!isTextFile(full)) continue;
    bound.scope.secrets.read = (bound.scope.secrets.read ?? 0) + 1;
    const text = readText(full);
    const isTest = /(^|\/)(?:tests?|__tests__|specs?|fixtures?|__fixtures__|testdata|mocks?|__mocks__|examples?|samples?)\//i.test(file);
    const hits = secretFindings(file, text, isTest ? "test" : null, blockingSecrets, reviewSecrets);
    for (const h of hits) {
      out.push({
        id: `saf-${String(nextNum++).padStart(3, "0")}`,
        kind: "secret",
        file,
        line: h.line,
        detail: h.detail,
        blocking: h.blocking,
        rule: h.rule,
        secretClass: h.class,
        ...(h.name ? { name: h.name } : {}),
        ...(h.review ? { review: true } : {}),
      });
    }
  }
  return out;
}

// --- Per-component resume detection ---

const REPLAY_WHERES = new Set(["container", "fresh_copy", "disposable_vm"]);

// Determines which assessed components in an open draft have already completed replay cleanly so
// `readiness replay --resume` can skip them without redoing work. Any component whose commands or
// faults were cut off by the time budget (BUDGET_OUT) is never marked completed.
export function completedReplayComponents(
  audit: Audit,
  resumeState: ResumeState | null,
  opts: { mutants: boolean; heldOut: boolean },
): Set<string> {
  const completed = new Set<string>();
  const assessed = audit.profile?.components.filter((c) => c.assessed) ?? [];
  if (assessed.length === 0) return completed;

  // 1. Trust explicit checkpoint entries from the same audit + commit + compatible flags,
  //    double-checking that no current evidence row for the component was cut off by BUDGET_OUT.
  if (resumeState && resumeState.auditId === audit.id && resumeState.commit === audit.repo.commit) {
    const mutantsCompatible = !opts.mutants || resumeState.mutants;
    const heldOutCompatible = !opts.heldOut || resumeState.heldOut;
    if (mutantsCompatible && heldOutCompatible) {
      for (const id of resumeState.completedComponents) {
        const cutByBudget = audit.evidence.some(
          (e) =>
            !e.supersededBy &&
            e.component === id &&
            (e.blocked === BUDGET_OUT || (e.condition === "faults" && FAULTS_CUT.test(e.summary))),
        );
        if (!cutByBudget) completed.add(id);
      }
    }
  }

  // 2. Also infer completed components directly from recorded replay evidence (e.g. when a user
  //    previously ran `readiness replay --component <id>` and now resumes the remaining ones).
  const activeEvs = audit.evidence.filter((e) => !e.supersededBy && REPLAY_WHERES.has(e.where));
  for (const comp of assessed) {
    if (completed.has(comp.id)) continue;
    const compEvs = activeEvs.filter((e) => e.component === comp.id);
    if (compEvs.length === 0) continue;
    const cutByBudget = compEvs.some((e) => e.blocked === BUDGET_OUT || (e.condition === "faults" && FAULTS_CUT.test(e.summary)));
    if (cutByBudget) continue;

    const testCmds = commandsFor(audit.contract, comp.id, "test", comp.language);
    const requiredCmds = [...commandsFor(audit.contract, comp.id, "build", comp.language), ...testCmds, ...commandsFor(audit.contract, comp.id, "lint", comp.language), ...commandsFor(audit.contract, comp.id, "typecheck", comp.language)];
    const hasOwnOrRepoInstall = activeEvs.some((e) => e.kind === "install" && (e.component === comp.id || e.component === "*"));
    const allCmdsRan =
      requiredCmds.length > 0
        ? requiredCmds.every((cmd) => activeEvs.some((e) => e.contractId === cmd.id || (e.component === comp.id && e.kind === cmd.kind)))
        : hasOwnOrRepoInstall;
    if (!allCmdsRan) continue;

    if (opts.mutants) {
      const faultsRow = compEvs.find((e) => e.condition === "faults");
      if (!faultsRow || faultsRow.skipped === "--no-mutants") continue;
    }
    if (opts.heldOut) {
      const hasHeldOut = Boolean(audit.heldOut?.components.some((c) => c.component === comp.id));
      if (!hasHeldOut) continue;
    }
    completed.add(comp.id);
  }

  return completed;
}

// --- Scoped unsealed `readiness check --scope <path>` (1 or N paths) ---

export interface ScopedCheckOptions {
  repo: string;
  scope: ScopeInput;
  base?: string;
  component?: string;
  smoke?: boolean;
  budgetSec?: number;
  layer?: CheckLayerSelection;
  maxFiles?: number;
  topic?: string;
}

export interface ScopedCheckReport extends CheckReport {
  scope: string;
  scopePaths: string[];
  inheritedRoot: boolean;
  scanTelemetry: {
    filesListed: number;
    totalSeen: number;
    capped: boolean;
    fileCap: number | null;
    submodulesSkipped: string[];
  };
}

function localEnvForCheck(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("SA_") && k !== "NODE_TEST_CONTEXT") env[k] = v;
  }
  return env;
}

// Runs fast, unsealed, side-effect-free `readiness check` scoped to one or more monorepo subtrees
// (`--scope <path>`, repeatable or comma-separated), inheriting parent root commands/config when
// appropriate and ranking findings for the scoped paths.
export async function runScopedCheck(opts: ScopedCheckOptions): Promise<ScopedCheckReport> {
  const startedAt = Date.now();
  const repo = resolve(opts.repo);
  const scopePaths = normalizeScopePaths(repo, opts.scope);
  const scopePath = scopePaths[0];
  const scopeLabel = formatScopeList(scopePaths);
  const topic = opts.topic !== undefined ? sanitizeTopic(opts.topic) : undefined;
  const budgetSec = opts.budgetSec ?? DEFAULT_CHECK_BUDGET_SEC;
  if (!(budgetSec > 0)) fail("--budget must be a positive number of seconds.");
  const layer: CheckLayerSelection = opts.layer ?? "all";
  const deadline = startedAt + budgetSec * 1000;
  const remainingMs = () => Math.max(0, deadline - Date.now());
  const remainingSec = () => Math.floor(remainingMs() / 1000);

  const rubric = loadRubric(latestRubricVersion());
  const headRes = git(["rev-parse", "HEAD"], repo);
  const commit = headRes.ok ? headRes.stdout.trim() : null;
  const dirty = git(["status", "--porcelain"], repo).stdout
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => l.slice(3).replace(/^"/, ""))
    .some((f) => !f.startsWith(".agent-readiness/") && !ownSkillPath(f));

  const maxFiles = resolveMaxFiles(opts.maxFiles);
  const submodules = commit ? listSubmodulePaths(repo, commit) : listSubmodulePaths(repo);
  const scanTel: ScanTreeResult = scanTreeFiles(repo, { maxFiles, scopes: scopePaths, submodules, outputDirs: true });

  // Build scoped profile cleanly in O(scope size) rather than walking the whole monorepo.
  const declaredLoaded = loadDeclaredComponents(repo);
  const declared = declaredLoaded?.components ?? [];
  const rootPm = detectPackageManager(repo);
  const { profile, inheritedRoot } = buildScopedProfile(repo, repo, scopePaths, rubric, {
    commit: commit ?? "HEAD",
    maxFiles,
    declared,
    submodules,
    scanTelemetry: scanTel,
    ...(topic ? { topic } : {}),
  });

  const assessed = profile.components.filter((c) => c.assessed);
  if (opts.component) {
    const found = profile.components.find((c) => c.id === opts.component);
    if (!found) {
      const choices = assessed.length ? `Available assessed components in ${scopeLabel}: ${assessed.map((c) => c.id).join(", ")}.` : `No assessed components found under ${scopeLabel}.`;
      fail(`No component named ${opts.component}. ${choices}`);
    }
    if (!found.assessed) fail(`${opts.component} isn't assessed (${found.notAssessedReason ?? "not supported"}).`);
  }
  const targetComponents = opts.component ? assessed.filter((c) => c.id === opts.component) : assessed;

  const fullDiff = collectDiff(repo, opts.base);
  const scopedChangedFiles = fullDiff.changedFiles.filter((f) => !isUnderSubmodule(f, submodules) && isInsideAnyScope(f, scopePaths));
  const scopedAddedLines = new Map<string, Set<number>>();
  for (const f of scopedChangedFiles) {
    const lines = fullDiff.addedLines.get(f);
    if (lines) scopedAddedLines.set(f, lines);
  }
  const changedLineCount = [...scopedAddedLines.values()].reduce((s, set) => s + set.size, 0);

  const findings: CheckFinding[] = [];
  const l0Start = Date.now();
  const runLayer0 = layer === "0" || layer === "all";
  const policy: LoadedPolicy | null = loadScopedPolicy(repo, scopePaths, profile);
  let safetyList: SafetyFinding[] = [];
  let staleCount = 0;

  if (runLayer0) {
    const l0BudgetMs = Math.min(10_000, Math.max(3000, remainingMs()));
    const bound: ScanBound = {
      until: Date.now() + l0BudgetMs,
      scope: { boundMinutes: Math.max(1, Math.round(l0BudgetMs / 60000)), files: scanTel.files.length, fileCap: scanTel.fileCap, secrets: { scanned: 0, total: scanTel.files.length, read: 0 }, assetHistory: { read: 0, total: 0 } },
    };

    const headPolicy = commit ? loadPolicyFromHead(repo, profile, "HEAD") : null;
    if (policy) {
      if (policy.ignored) {
        findings.push({
          layer: "layer0",
          severity: "fail",
          id: "policy.invalid",
          component: null,
          location: policy.source,
          summary: policy.ignored,
          fix: `Fix the JSON syntax and schema fields in \`${policy.source}\`.`,
          payoff: "Ensures committed policy overrides apply reliably in sealed audits and CI.",
        });
      }
      for (const rej of policy.rejected) {
        findings.push({
          layer: "layer0",
          severity: "fail",
          id: `policy.rejected:${rej.at}`,
          component: null,
          location: `${policy.source} (${rej.at})`,
          summary: `${policy.source} rejected entry at ${rej.at}: ${rej.reason}`,
          fix: `Update \`${rej.at}\` in \`${policy.source}\` to satisfy the policy schema.`,
          payoff: "Prevents misconfigured commands or components from being silently dropped.",
        });
      }
    }
    if (declaredLoaded?.rejected.length) {
      for (const rej of declaredLoaded.rejected) {
        findings.push({
          layer: "layer0",
          severity: "fail",
          id: `components.rejected:${rej.at}`,
          component: null,
          location: `${declaredLoaded.source ?? COMPONENTS_FILE} (${rej.at})`,
          summary: `Declared component config rejected ${rej.at}: ${rej.reason}`,
          fix: `Fix \`${rej.at}\` in \`${declaredLoaded.source ?? COMPONENTS_FILE}\`.`,
          payoff: "Keeps declared monorepo component boundaries valid.",
        });
      }
    }
    if ((exists(join(repo, POLICY_FILE)) || exists(join(repo, CONFIG_FILE))) && headPolicy?.ignored && /differs from the audited commit|isn't in the audited commit/.test(headPolicy.ignored)) {
      findings.push({
        layer: "layer0",
        severity: "warn",
        id: "policy.uncommitted",
        component: null,
        location: exists(join(repo, POLICY_FILE)) ? POLICY_FILE : CONFIG_FILE,
        summary: `Uncommitted changes in ${exists(join(repo, POLICY_FILE)) ? POLICY_FILE : CONFIG_FILE} (sealed audits only read HEAD)`,
        fix: `Commit \`${exists(join(repo, POLICY_FILE)) ? POLICY_FILE : CONFIG_FILE}\` before running \`readiness audit\`.`,
        payoff: "Keeps local fast checks and sealed CI audits aligned on the same policy.",
      });
    }

    // Scoped secret & safety scan directly over the scoped subtrees (plus inherited root manifests).
    safetyList = scanScopedSafety(
      repo,
      profile,
      scopePaths,
      bound,
      rubric.safety?.blockingSecretClasses,
      rubric.safety?.reviewSecretClasses,
      submodules,
    );

    const allInstructions = scopeInstructions(instructionItems(repo, profile, maxFiles), profile, scopePaths, submodules);
    const currentDay = today();
    const waivers = loadWaivers(repo, rubric, currentDay, exists(join(repo, WAIVER_FILE)) ? readText(join(repo, WAIVER_FILE)) : null);
    if (waivers) {
      const dummyAudit = { safety: safetyList, instructions: allInstructions, evidence: [], waivers } as unknown as Parameters<typeof applyWaivers>[0];
      applyWaivers(dummyAudit, { tree: repo, today: currentDay });
    }

    const blockingSecrets = safetyList.filter((s) => s.blocking && s.kind === "secret");
    if (blockingSecrets.length > 0) {
      const advice = removalAdvice([...new Set(blockingSecrets.map((s) => s.file))]);
      for (const s of blockingSecrets) {
        findings.push({
          layer: "layer0",
          severity: "fail",
          id: `safety.secret:${s.file}:${s.line ?? 0}`,
          component: null,
          location: `${s.file}${s.line ? `:${s.line}` : ""}`,
          summary: `Blocking secret finding: ${s.detail}`,
          fix: advice || `Remove the secret literal in \`${s.file}\` and read it from an environment variable.`,
          payoff: "Eliminates leaked credential exposure in the scoped feature.",
        });
      }
    }
    for (const s of safetyList.filter((x) => x.blocking && x.kind !== "secret")) {
      findings.push({
        layer: "layer0",
        severity: "fail",
        id: `safety.${s.kind}:${s.file}:${s.line ?? 0}`,
        component: null,
        location: `${s.file}${s.line ? `:${s.line}` : ""}`,
        summary: `Blocking safety finding (${s.kind}): ${s.detail}`,
        fix: `Remove or sanitize the unsafe pattern in \`${s.file}${s.line ? `:${s.line}` : ""}\`.`,
        payoff: "Prevents unsafe execution during unattended agent runs.",
      });
    }
    for (const s of safetyList.filter((x) => x.review && !x.blocking && !x.waived)) {
      findings.push({
        layer: "layer0",
        severity: "warn",
        id: `safety.review:${s.file}:${s.line ?? 0}`,
        component: null,
        location: `${s.file}${s.line ? `:${s.line}` : ""}`,
        summary: `Secret-like assignment held for review: ${s.detail}`,
        fix: `Replace with an env var if real, or add a digest waiver in \`.agent-readiness/waivers.json\`.`,
        payoff: "Unblocks Level 2 review holds for the scoped feature.",
      });
    }

    if (targetComponents.length > 0 && !profile.toolchain.pinned) {
      findings.push({
        layer: "layer0",
        severity: "fail",
        id: "toolchain.unpinned",
        component: "*",
        location: `${scopePath}/${pinLocation(profile.toolchain.missing)}`,
        summary: `Toolchain version is not pinned for ${scopeLabel}: missing ${profile.toolchain.missing.join(" and ")}`,
        fix: `Pin ${profile.toolchain.missing.join(" and ")} in \`${scopeLabel}\` or the repo root.`,
        payoff: "Prevents runtime version drift for the scoped feature.",
      });
    }

    for (const comp of targetComponents) {
      const pm = comp.packageManager ?? rootPm;
      const eco = ecosystemOf(pm);
      const dir = comp.lockfile && comp.lockfile.includes("/") ? dirname(comp.lockfile) : comp.path === "." ? "." : exists(join(repo, comp.path, "package-lock.json")) || exists(join(repo, comp.path, "pnpm-lock.yaml")) || exists(join(repo, comp.path, "yarn.lock")) ? comp.path : ".";
      const unpinned = eco ? eco.unpinned(repo, comp.path) ?? (dir !== comp.path ? eco.unpinned(repo, dir) : null) : comp.lockfile ? null : "no lockfile is committed";
      const workspacePinned = Boolean(comp.lockfile && exists(join(repo, comp.lockfile)));
      if (unpinned && !workspacePinned) {
        findings.push({
          layer: "layer0",
          severity: "fail",
          id: `lockfile.missing:${comp.id}`,
          component: comp.id,
          location: comp.path,
          summary: `${comp.id}: ${unpinned}`,
          fix: `Commit a lockfile for \`${comp.id}\` (or inherit the workspace root lockfile).`,
          payoff: "Guarantees deterministic installs for the scoped feature.",
        });
      }
    }

    const isStaleInstruction = (i: InstructionItem) => isFailedInstructionResult(i.staticResult) && isFailedInstructionResult(i.result) && !i.waived;
    const staleGating = allInstructions.filter((i) => isStaleInstruction(i) && gatingInstruction(rubric, i, profile));
    const staleOther = allInstructions.filter((i) => isStaleInstruction(i) && !gatingInstruction(rubric, i, profile));
    staleCount = staleGating.length + staleOther.length;
    for (const item of staleGating) {
      findings.push({
        layer: "layer0",
        severity: "fail",
        id: `instructions.stale:${item.source}:${item.line}`,
        component: null,
        location: `${item.source}:${item.line}`,
        summary: `Stale agent instruction \`${item.text}\`: ${item.staticReason ?? item.reason ?? "failed static check"}`,
        fix: `Update or remove \`${item.text}\` at \`${item.source}:${item.line}\`.`,
        payoff: "Stops agents from running broken commands while working in this scope.",
      });
    }
    for (const item of staleOther) {
      findings.push({
        layer: "layer0",
        severity: "warn",
        id: `instructions.docs:${item.source}:${item.line}`,
        component: null,
        location: `${item.source}:${item.line}`,
        summary: `Stale doc instruction \`${item.text}\`: ${item.staticReason ?? item.reason ?? "failed static check"}`,
        fix: `Update \`${item.text}\` in \`${item.source}:${item.line}\`.`,
        payoff: "Keeps docs aligned with real commands for this feature.",
      });
    }

    const previewContract = inheritRootContract(discoverContract(profile, repo, rubric, safetyList), profile, repo, rubric, { scopePath, scopePaths, declared, policy, safety: safetyList });
    const scopedSignalFiles = [...new Set([...rootShallowFiles(repo), ...scanTel.files])];
    for (const sig of staticSignals(repo, profile, previewContract, policy, scopedSignalFiles)) {
      if (sig.found !== false) continue;
      if (sig.id === "env_sample") {
        findings.push({ layer: "layer0", severity: "warn", id: "signal.env_sample", component: null, location: ".env.example", summary: `Missing or incomplete .env.example: ${sig.detail}`, fix: "Add or update `.env.example` with placeholders for required env vars.", payoff: "Lets agents boot locally without guessing env vars." });
      } else if (sig.id === "isolation") {
        findings.push({ layer: "layer0", severity: "warn", id: "signal.isolation", component: null, location: scopePath, summary: `Worktree/port isolation issue: ${sig.detail}`, fix: "Parameterize fixed ports and remove absolute paths.", payoff: "Enables parallel agent runs in worktrees." });
      }
    }
  }
  const l0DurationMs = Date.now() - l0Start;
  const l0FindingsCount = findings.length;

  const l1Start = Date.now();
  const runLayer1 = layer === "1" || layer === "all";
  const commandRuns: CommandCheckRun[] = [];
  let timedOut = false;

  if (runLayer1 && targetComponents.length > 0) {
    let contract = discoverContract(profile, repo, rubric, safetyList);
    contract = inheritRootContract(contract, profile, repo, rubric, { scopePath, scopePaths, declared, policy, safety: safetyList });
    const cmdConfig = loadCommandConfig(repo, profile);
    if (cmdConfig) applyCommandConfig(contract, cmdConfig, profile);
    if (declaredLoaded?.commands.length) {
      applyCommandConfig(contract, { digest: declaredLoaded.digest, entries: declaredLoaded.commands, rejected: [], ignored: null }, profile);
    }
    const env = localEnvForCheck();

    for (const comp of targetComponents) {
      if (remainingSec() < 2) {
        timedOut = true;
        break;
      }
      const pickCmds = (kind: CommandKind) => {
        const own = contract.filter((c) => c.component === comp.id && c.kind === kind);
        return own.length
          ? own
          : contract.filter((c) => c.component === "*" && c.kind === kind && isEcosystemCompatibleRootCommand(c, comp));
      };

      for (const kind of ["lint", "typecheck"] as const) {
        for (const rawCmd of pickCmds(kind)) {
          const left = remainingSec();
          if (left < 2) {
            timedOut = true;
            break;
          }
          const safeCmd = checkOnlyCommand(rawCmd, comp.scripts, comp.packageManager ?? rootPm);
          const cmdEnv = safeCmd.env ? { ...env, ...safeCmd.env } : env;
          const out = await runCommand(safeCmd.command, join(repo, safeCmd.cwd), cmdEnv, Math.min(30, left), undefined, { refuseSudo: true });
          const redacted = redact(out.output, []);
          const ok = out.exitCode === 0 && !out.timedOut;
          const status: CommandCheckRun["status"] = out.timedOut ? "timeout" : ok ? "pass" : "fail";
          const diag = ok ? null : diagnose(redacted, out.timedOut, kind, out.exitCode);
          const detail = ok ? `${kind} passed` : (diag?.detail ?? `exit ${out.exitCode ?? "timeout"}`);
          commandRuns.push({ id: safeCmd.id, kind, component: comp.id, cwd: safeCmd.cwd, command: safeCmd.command, narrowed: false, status, exitCode: out.exitCode, durationMs: out.durationMs, outputTail: tail(redacted, 800), detail });
          if (!ok) {
            findings.push({
              layer: "layer1",
              severity: "fail",
              id: `verify.${kind}:${comp.id}`,
              component: comp.id,
              location: safeCmd.cwd,
              summary: `${comp.id} ${kind} failed (${detail}): \`${safeCmd.command}\``,
              fix: `Run \`${safeCmd.command}\`${safeCmd.cwd !== "." ? ` in \`${safeCmd.cwd}\`` : ""} and fix the reported ${kind} errors.`,
              payoff: `Catches ${kind} issues in ${scopeLabel} before running full suites.`,
            });
          }
        }
      }

      const testCmds = pickCmds("test");
      if (testCmds.length === 0) {
        findings.push({
          layer: "layer1",
          severity: "warn",
          id: `verify.no_test:${comp.id}`,
          component: comp.id,
          location: comp.path,
          summary: `${comp.id} has no discovered test command`,
          fix: `Add a canonical test script in \`${comp.path}\` or declare one in \`${POLICY_FILE}\`.`,
          payoff: "Gives fast automated verification for edits in this scope.",
        });
        continue;
      }

      for (const rawTestCmd of testCmds) {
        const left = remainingSec();
        if (left < 2) {
          timedOut = true;
          break;
        }
        const narrowed = narrowTestCommand(rawTestCmd, comp, repo, profile, scopedChangedFiles);
        const cmdEnv = rawTestCmd.env ? { ...env, ...rawTestCmd.env } : env;
        const out = await runCommand(narrowed.command, join(repo, rawTestCmd.cwd), cmdEnv, Math.min(45, left), undefined, { refuseSudo: true });
        const redacted = redact(out.output, []);
        const testPassed = out.exitCode === 0 && !out.timedOut;
        const status: CommandCheckRun["status"] = out.timedOut ? "timeout" : testPassed ? "pass" : "fail";
        const diag = testPassed ? null : diagnose(redacted, out.timedOut, "test", out.exitCode);
        const detail = testPassed
          ? narrowed.narrowed
            ? `diff-scoped tests passed (${narrowed.targets.length} ${narrowed.targets.length === 1 ? "target" : "targets"})`
            : "tests passed"
          : (diag?.detail ?? `exit ${out.exitCode ?? "timeout"}`);
        commandRuns.push({
          id: rawTestCmd.id,
          kind: "test",
          component: comp.id,
          cwd: rawTestCmd.cwd,
          command: narrowed.command,
          narrowed: narrowed.narrowed,
          status,
          exitCode: out.exitCode,
          durationMs: out.durationMs,
          outputTail: tail(redacted, 800),
          detail,
        });
        if (!testPassed) {
          findings.push({
            layer: "layer1",
            severity: "fail",
            id: `verify.test:${comp.id}`,
            component: comp.id,
            location: rawTestCmd.cwd,
            summary: `${comp.id} tests failed (${detail}): \`${narrowed.command}\``,
            fix: `Run \`${narrowed.command}\`${rawTestCmd.cwd !== "." ? ` in \`${rawTestCmd.cwd}\`` : ""} and fix the failing tests.`,
            payoff: "Fixes regressions in the scoped feature immediately.",
          });
        }
      }
    }
  }
  const l1DurationMs = Date.now() - l1Start;

  const sevRank: Record<CheckSeverity, number> = { fail: 0, warn: 1, info: 2 };
  const rankedFindings = rankScopedFindings(findings, scopePaths, (f) => f.location, (f) => sevRank[f.severity]);
  const hasExecutableDiff = [...scopedAddedLines.entries()].some(([f, lines]) => executableChangedLines(repo, f, lines).length > 0);
  const elapsedMs = Date.now() - startedAt;
  const ok = !timedOut && rankedFindings.every((f) => f.severity !== "fail");

  return {
    schema: CHECK_SCHEMA,
    sealed: false,
    level: null,
    notice: UNSEALED_NOTICE,
    ...(topic ? { topic } : {}),
    scope: scopePath,
    scopePaths,
    inheritedRoot,
    scanTelemetry: {
      filesListed: scanTel.files.length,
      totalSeen: scanTel.totalSeen,
      capped: scanTel.capped,
      fileCap: scanTel.fileCap,
      submodulesSkipped: scanTel.submodulesSkipped,
    },
    repo: {
      name: basename(repo),
      path: repo,
      commit: commit ? commit.slice(0, 7) : null,
      dirty,
    },
    budgetSec,
    elapsedMs,
    timedOut,
    layer,
    components: targetComponents.map((c) => c.id),
    diff: {
      base: fullDiff.base,
      mode: fullDiff.mode,
      changedFiles: scopedChangedFiles,
      changedLineCount,
    },
    layer0: {
      ran: runLayer0,
      durationMs: l0DurationMs,
      findingsCount: l0FindingsCount,
      policySource: policy?.source ?? declaredLoaded?.source ?? null,
      toolchainPinned: profile.toolchain.pinned,
      secretFindings: safetyList.filter((s) => s.kind === "secret" && (s.blocking || (s.review && !s.waived))).length,
      staleInstructions: staleCount,
    },
    layer1: {
      ran: runLayer1,
      durationMs: l1DurationMs,
      commands: commandRuns,
      coverageMethod: runLayer1 ? (hasExecutableDiff ? "none" : "none") : "skipped",
      untestedSpans: [],
    },
    smoke: {
      requested: Boolean(opts.smoke),
      ran: false,
      skippedReason: opts.smoke ? "Live --smoke probes are skipped in --scope mode unless services are running." : null,
      durationMs: 0,
      endpoints: [],
    },
    findings: rankedFindings,
    ok,
  };
}
