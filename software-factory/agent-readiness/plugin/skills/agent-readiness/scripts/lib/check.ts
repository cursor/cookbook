import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { basename, dirname, join, normalize, relative, resolve } from "node:path";
import { applyCommandConfig, CONFIG_FILE, loadCommandConfig } from "./config.ts";
import { checkOnlyCommand, discoverContract } from "./contract.ts";
import { diagnose } from "./diagnose.ts";
import {
  buildCoveragePlan,
  formatLineSpans,
  groupLineSpans,
  inComponent,
  intersectDiffWithCoverage,
  namedAfter,
  parseDiffAddedLines,
  parseNodeTextCoverage,
  readCoveragePlanOutput,
  sameFolder,
} from "./languages/coverage.ts";
import type { UntestedFileSpan } from "./languages/coverage.ts";
import { ecosystemOf, isLanguageTestFile, languageOf } from "./languages/index.ts";
import { isTestFile } from "./languages/test-paths.ts";
import { allSites, applySite, scopedCommand, testsReaching } from "./mutate.ts";
import type { Site } from "./mutate.ts";
import { componentTestFiles } from "./plan/test-files.ts";
import { componentPolicy, loadPolicy, loadPolicyFromHead, POLICY_FILE } from "./policy.ts";
import type { LoadedPolicy, ReadinessProbe } from "./policy.ts";
import { buildProfile } from "./profile.ts";
import { redact, tail } from "./redact.ts";
import { latestRubricVersion, loadRubric } from "./rubric.ts";
import { runCommand } from "./run.ts";
import { gatingInstruction } from "./score.ts";
import { removalAdvice } from "./secrets.ts";
import { staticSignals } from "./signals.ts";
import { COMPOSE_FILES } from "./skill.ts";
import { instructionItems, safetyScan } from "./static.ts";
import { onTeardown, tempDir } from "./teardown.ts";
import type { CommandKind, Component, ContractCommand, Diagnosis, Profile, ScanBound } from "./types.ts";
import { exists, fail, git, listFiles, ownSkillPath, pinAdvice, pinLocation, readText, sanitizeTopic, shellQuote, today } from "./util.ts";
import { applyWaivers, loadWaivers, WAIVER_FILE } from "./waivers.ts";

export const CHECK_SCHEMA = "agent-readiness/check@1";
export const DEFAULT_CHECK_BUDGET_SEC = 90;
export const UNSEALED_NOTICE = "Unsealed fast check — does not award a readiness level or write .agent-readiness/. Run `readiness audit` for a sealed level.";

const MAX_FALLBACK_FAULTS = 5;
const MIN_LAYER0_BUDGET_MS = 10_000;
const SMOKE_TCP_TIMEOUT_MS = 1500;
const SMOKE_HTTP_TIMEOUT_MS = 2000;

export type CheckLayerSelection = "0" | "1" | "all";
export type CheckSeverity = "fail" | "warn" | "info";

export interface CheckFinding {
  layer: "layer0" | "layer1" | "smoke";
  severity: CheckSeverity;
  id: string;
  component: string | null;
  location: string | null;
  summary: string;
  fix: string;
  payoff: string;
}

export interface DiffScope {
  base: string | null;
  mode: "explicit-base" | "branch-and-worktree" | "worktree" | "last-commit" | "clean";
  changedFiles: string[];
  addedLines: Map<string, Set<number>>;
}

export interface NarrowedTest {
  command: string;
  original: string;
  narrowed: boolean;
  runner: "node-test" | "vitest" | "jest" | "pytest" | "go" | "cargo" | "dotnet" | null;
  targets: string[];
}

export interface CommandCheckRun {
  id: string;
  kind: CommandKind;
  component: string;
  cwd: string;
  command: string;
  narrowed: boolean;
  status: "pass" | "fail" | "skipped" | "timeout";
  exitCode: number | null;
  durationMs: number;
  outputTail: string;
  detail: string;
}

export interface SmokeEndpointResult {
  target: string;
  kind: "http" | "tcp" | "contract";
  status: "pass" | "fail" | "skipped";
  detail: string;
}

export interface CheckOptions {
  repo: string;
  base?: string;
  component?: string;
  smoke?: boolean;
  budgetSec?: number;
  layer?: CheckLayerSelection;
  json?: boolean;
  topic?: string;
}

export interface CheckReport {
  schema: typeof CHECK_SCHEMA;
  sealed: false;
  level: null;
  notice: string;
  topic?: string;
  scope?: string;
  scopePaths?: string[];
  inheritedRoot?: boolean;
  repo: {
    name: string;
    path: string;
    commit: string | null;
    dirty: boolean;
  };
  budgetSec: number;
  elapsedMs: number;
  timedOut: boolean;
  layer: CheckLayerSelection;
  components: string[];
  diff: {
    base: string | null;
    mode: DiffScope["mode"];
    changedFiles: string[];
    changedLineCount: number;
  };
  layer0: {
    ran: boolean;
    durationMs: number;
    findingsCount: number;
    policySource: string | null;
    toolchainPinned: boolean;
    secretFindings: number;
    staleInstructions: number;
  };
  layer1: {
    ran: boolean;
    durationMs: number;
    commands: CommandCheckRun[];
    coverageMethod: "native" | "planted-faults" | "none" | "skipped";
    untestedSpans: UntestedFileSpan[];
  };
  smoke: {
    requested: boolean;
    ran: boolean;
    skippedReason: string | null;
    durationMs: number;
    endpoints: SmokeEndpointResult[];
  };
  findings: CheckFinding[];
  ok: boolean;
}

function localCheckEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("SA_") && k !== "NODE_TEST_CONTEXT") env[k] = v;
  }
  return env;
}

function binaryAvailable(bin: string): boolean {
  const r = spawnSync("sh", ["-c", `command -v ${shellQuote(bin)} >/dev/null 2>&1`], { encoding: "utf8" });
  return r.status === 0;
}

function mergeAddedLines(target: Map<string, Set<number>>, incoming: Map<string, Set<number>>): void {
  for (const [file, lines] of incoming) {
    let set = target.get(file);
    if (!set) {
      set = new Set<number>();
      target.set(file, set);
    }
    for (const l of lines) set.add(l);
  }
}

function filterRepoPaths(paths: string[]): string[] {
  return [...new Set(paths.map((p) => p.replace(/\\/g, "/").replace(/^\.\//, "")).filter((p) => p && !p.startsWith(".agent-readiness/") && !ownSkillPath(p)))].sort();
}

function untrackedFiles(repo: string): string[] {
  const r = git(["ls-files", "--others", "--exclude-standard"], repo);
  if (!r.ok) return [];
  return filterRepoPaths(r.stdout.split(/\r?\n/).filter(Boolean));
}

function addAllLinesOfFile(repo: string, rel: string, out: Map<string, Set<number>>): void {
  const full = join(repo, rel);
  if (!existsSync(full)) return;
  try {
    const text = readText(full);
    if (text.includes("\u0000")) return;
    const body = text.replace(/\r?\n$/, "");
    const count = body ? body.split(/\r?\n/).length : 0;
    const set = out.get(rel) ?? new Set<number>();
    for (let i = 1; i <= count; i++) set.add(i);
    if (set.size > 0) out.set(rel, set);
  } catch {
    // Ignore unreadable files.
  }
}

function resolveDefaultBase(repo: string): string | null {
  const head = git(["rev-parse", "HEAD"], repo);
  if (!head.ok) return null;
  const headSha = head.stdout.trim();
  const sym = git(["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"], repo);
  const candidates = [
    ...(sym.ok ? [sym.stdout.trim()] : []),
    "origin/main",
    "origin/master",
    "main",
    "master",
  ];
  for (const ref of candidates) {
    if (!git(["rev-parse", "--verify", "--quiet", ref], repo).ok) continue;
    const mb = git(["merge-base", "HEAD", ref], repo);
    if (mb.ok && mb.stdout.trim() && mb.stdout.trim() !== headSha) return ref;
  }
  return null;
}

// Collects changed files and 1-based added/modified lines relative to `--base`, the auto-detected
// branch merge-base, working tree edits, untracked files, or the latest commit when clean.
export function collectDiff(repo: string, explicitBase?: string): DiffScope {
  const headOk = git(["rev-parse", "--verify", "--quiet", "HEAD"], repo).ok;
  const addedLines = new Map<string, Set<number>>();
  const changed = new Set<string>();

  const untracked = untrackedFiles(repo);
  for (const f of untracked) {
    changed.add(f);
    addAllLinesOfFile(repo, f, addedLines);
  }

  if (explicitBase) {
    if (!git(["rev-parse", "--verify", "--quiet", explicitBase], repo).ok) {
      fail(`Unknown --base ref: ${explicitBase}. Pass a valid branch, tag or commit (for example \`--base main\`).`);
    }
    const branchNames = git(["diff", "--name-only", "--diff-filter=ACMRT", `${explicitBase}...HEAD`], repo);
    if (branchNames.ok) for (const f of filterRepoPaths(branchNames.stdout.split(/\r?\n/))) changed.add(f);
    const branchDiff = git(["diff", "-U0", "--no-color", `${explicitBase}...HEAD`], repo);
    if (branchDiff.ok) mergeAddedLines(addedLines, parseDiffAddedLines(branchDiff.stdout));
    if (headOk) {
      const wtNames = git(["diff", "--name-only", "--diff-filter=ACMRT", "HEAD"], repo);
      if (wtNames.ok) for (const f of filterRepoPaths(wtNames.stdout.split(/\r?\n/))) changed.add(f);
      const wtDiff = git(["diff", "-U0", "--no-color", "HEAD"], repo);
      if (wtDiff.ok) mergeAddedLines(addedLines, parseDiffAddedLines(wtDiff.stdout));
    }
    return { base: explicitBase, mode: "explicit-base", changedFiles: filterRepoPaths([...changed]), addedLines };
  }

  const autoBase = headOk ? resolveDefaultBase(repo) : null;
  if (autoBase) {
    const branchNames = git(["diff", "--name-only", "--diff-filter=ACMRT", `${autoBase}...HEAD`], repo);
    if (branchNames.ok) for (const f of filterRepoPaths(branchNames.stdout.split(/\r?\n/))) changed.add(f);
    const branchDiff = git(["diff", "-U0", "--no-color", `${autoBase}...HEAD`], repo);
    if (branchDiff.ok) mergeAddedLines(addedLines, parseDiffAddedLines(branchDiff.stdout));
  }

  if (headOk) {
    const wtNames = git(["diff", "--name-only", "--diff-filter=ACMRT", "HEAD"], repo);
    if (wtNames.ok) for (const f of filterRepoPaths(wtNames.stdout.split(/\r?\n/))) changed.add(f);
    const wtDiff = git(["diff", "-U0", "--no-color", "HEAD"], repo);
    if (wtDiff.ok) mergeAddedLines(addedLines, parseDiffAddedLines(wtDiff.stdout));
  }

  if (changed.size > 0) {
    return {
      base: autoBase ?? (headOk ? "HEAD" : null),
      mode: autoBase ? "branch-and-worktree" : "worktree",
      changedFiles: filterRepoPaths([...changed]),
      addedLines,
    };
  }

  // Clean working tree on the base branch: inspect the most recent commit when available.
  if (headOk && git(["rev-parse", "--verify", "--quiet", "HEAD~1"], repo).ok) {
    const lastNames = git(["diff", "--name-only", "--diff-filter=ACMRT", "HEAD~1", "HEAD"], repo);
    if (lastNames.ok) for (const f of filterRepoPaths(lastNames.stdout.split(/\r?\n/))) changed.add(f);
    const lastDiff = git(["diff", "-U0", "--no-color", "HEAD~1", "HEAD"], repo);
    if (lastDiff.ok) mergeAddedLines(addedLines, parseDiffAddedLines(lastDiff.stdout));
    if (changed.size > 0) {
      return { base: "HEAD~1", mode: "last-commit", changedFiles: filterRepoPaths([...changed]), addedLines };
    }
  }

  return { base: autoBase, mode: "clean", changedFiles: [], addedLines };
}

function repoRelative(cwd: string, file: string): string | null {
  const normCwd = normalize(cwd).replace(/\\/g, "/").replace(/\/$/, "");
  if (normCwd === "." || normCwd === "") return file;
  return file.startsWith(`${normCwd}/`) ? file.slice(normCwd.length + 1) : null;
}

// Resolves a bare package-manager script call (`npm test`, `pnpm run test`) to its single-command
// body when it invokes a known direct runner (node --test, vitest, jest), so narrowing and native
// coverage flags can pass straight to the runner.
function unwrapTestScript(command: string, comp: Component): string {
  const trimmed = command.trim();
  const m = trimmed.match(/^(?:corepack\s+)?(npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)\s*$/);
  if (!m) return trimmed;
  const script = comp.scripts[m[2]];
  if (!script || /[|;&`<>]|\$\(/.test(script)) return trimmed;
  return script.trim();
}

function localNodeBin(tree: string, cwd: string, bin: string): string {
  const candidates = cwd === "." ? [join(tree, "node_modules", ".bin", bin)] : [join(tree, cwd, "node_modules", ".bin", bin), join(tree, "node_modules", ".bin", bin)];
  for (const c of candidates) {
    if (existsSync(c)) {
      const rel = relative(join(tree, cwd), c).replace(/\\/g, "/");
      return rel.startsWith(".") ? rel : `./${rel}`;
    }
  }
  return `npx --no-install ${bin}`;
}

function stripNodeTestTargets(words: string[]): string[] {
  const out: string[] = [];
  const valueFlags = new Set(["--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-concurrency", "--import", "--require", "-r", "--loader", "--experimental-loader", "--conditions", "-C"]);
  let seenTest = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (w === "--test") {
      seenTest = true;
      out.push(w);
      continue;
    }
    if (!seenTest) {
      out.push(w);
      continue;
    }
    if (w.startsWith("-")) {
      out.push(w);
      if (valueFlags.has(w) && i + 1 < words.length) out.push(words[++i]);
    }
  }
  return out;
}

function crateNameForFile(tree: string, compPath: string, file: string): string | null {
  let dir = dirname(file);
  const stop = compPath === "." ? "" : compPath;
  while (true) {
    const toml = join(tree, dir === "." ? "" : dir, "Cargo.toml");
    if (existsSync(toml)) {
      const text = readText(toml);
      const pkgSection = text.match(/\[package\][\s\S]*?(?=\n\[|$)/)?.[0] ?? "";
      const name = pkgSection.match(/^\s*name\s*=\s*"([^"]+)"/m)?.[1];
      if (name) return name;
    }
    if (dir === "." || dir === "" || dir === stop) break;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

// Narrows a component's test command to the tests reaching changed files in the diff, across
// Node (`node --test`), Vitest, Jest, pytest, Go, Cargo and .NET. Falls back gracefully to the
// original command when no safe narrowing applies or when the diff touches no files in the component.
export function narrowTestCommand(
  cmd: ContractCommand,
  comp: Component,
  tree: string,
  profile: Profile,
  changedFiles: string[],
): NarrowedTest {
  const original = cmd.command.trim();
  const compFiles = inComponent(changedFiles, comp.path);
  const effective = comp.language === "ts" || comp.language === "js" ? unwrapTestScript(original, comp) : original;
  const words = effective.split(/\s+/).filter(Boolean);
  const first = basename(words[0] ?? "");

  const detectRunner = (): NarrowedTest["runner"] => {
    if (/^node(js)?$/.test(first) && words.includes("--test")) return "node-test";
    if (words.some((w) => /(^|\/)vitest$/.test(w))) return "vitest";
    if (words.some((w) => /(^|\/)jest$/.test(w))) return "jest";
    if (words.some((w) => /(^|\/)pytest$/.test(w))) return "pytest";
    if (first === "go" && words[1] === "test") return "go";
    if (first === "cargo" && words[1] === "test") return "cargo";
    if (first === "dotnet" && words[1] === "test") return "dotnet";
    return null;
  };

  const runner = detectRunner();
  if (compFiles.length === 0 || !runner) {
    return { command: effective !== original && runner ? effective : original, original, narrowed: false, runner, targets: [] };
  }

  const allFiles = listFiles(tree);
  const compTestFiles = componentTestFiles(allFiles, profile, comp);
  const changedTests = compFiles.filter((f) => isLanguageTestFile(f, comp.language) || isTestFile(f));
  const changedSources = compFiles.filter((f) => !changedTests.includes(f));

  const targetTests = new Set<string>(changedTests);
  if (changedSources.length > 0) {
    const reach = testsReaching(tree, comp);
    for (const src of changedSources) {
      const reached = reach?.(src);
      if (reached?.length) {
        for (const t of reached) targetTests.add(t);
      } else {
        const srcStem = basename(src).replace(/\.[^.]+$/, "").toLowerCase();
        for (const t of compTestFiles) {
          const tStem = basename(t).replace(/\.[^.]+$/, "").toLowerCase();
          if (tStem.includes(srcStem) || namedAfter([t], [src], () => true).length > 0) targetTests.add(t);
        }
        if (comp.language === "go") {
          for (const t of compTestFiles) if (sameFolder([t], [src], () => true).length > 0) targetTests.add(t);
        }
      }
    }
  }

  const sortedTests = [...targetTests].filter((f) => existsSync(join(tree, f))).sort();
  const relTests = sortedTests.map((f) => repoRelative(cmd.cwd, f)).filter((r): r is string => Boolean(r));
  const relSources = changedSources.map((f) => repoRelative(cmd.cwd, f)).filter((r): r is string => Boolean(r));

  switch (runner) {
    case "node-test": {
      if (relTests.length === 0) return { command: effective, original, narrowed: false, runner, targets: [] };
      const scoped = scopedCommand(effective, cmd.cwd, sortedTests);
      if (scoped) return { command: scoped, original, narrowed: true, runner, targets: sortedTests };
      const prefix = stripNodeTestTargets(words).join(" ");
      return { command: `${prefix} ${relTests.map(shellQuote).join(" ")}`, original, narrowed: true, runner, targets: sortedTests };
    }
    case "vitest": {
      const bin = localNodeBin(tree, cmd.cwd, "vitest");
      if (relTests.length > 0) {
        return { command: `${bin} run ${relTests.map(shellQuote).join(" ")}`, original, narrowed: true, runner, targets: sortedTests };
      }
      if (relSources.length > 0) {
        return { command: `${bin} related --run ${relSources.map(shellQuote).join(" ")}`, original, narrowed: true, runner, targets: changedSources };
      }
      return { command: effective, original, narrowed: false, runner, targets: [] };
    }
    case "jest": {
      const bin = localNodeBin(tree, cmd.cwd, "jest");
      if (relTests.length > 0) {
        return { command: `${bin} ${relTests.map(shellQuote).join(" ")}`, original, narrowed: true, runner, targets: sortedTests };
      }
      if (relSources.length > 0) {
        return { command: `${bin} --findRelatedTests --passWithNoTests ${relSources.map(shellQuote).join(" ")}`, original, narrowed: true, runner, targets: changedSources };
      }
      return { command: effective, original, narrowed: false, runner, targets: [] };
    }
    case "pytest": {
      if (relTests.length === 0) return { command: effective, original, narrowed: false, runner, targets: [] };
      const scoped = scopedCommand(effective, cmd.cwd, sortedTests);
      if (scoped) return { command: scoped, original, narrowed: true, runner, targets: sortedTests };
      const pyIdx = words.findIndex((w) => /(^|\/)pytest$/.test(w));
      const baseCmd = words.slice(0, pyIdx + 1).join(" ");
      return { command: `${baseCmd} ${relTests.map(shellQuote).join(" ")}`, original, narrowed: true, runner, targets: sortedTests };
    }
    case "go": {
      const goFiles = compFiles.filter((f) => f.endsWith(".go"));
      if (goFiles.length === 0) return { command: effective, original, narrowed: false, runner, targets: [] };
      const pkgs = [...new Set(goFiles.map((f) => {
        const rel = repoRelative(cmd.cwd, f);
        if (!rel) return null;
        const dir = dirname(rel);
        return dir === "." ? "." : `./${dir}`;
      }).filter((p): p is string => Boolean(p)))].sort();
      if (pkgs.length === 0) return { command: effective, original, narrowed: false, runner, targets: [] };
      return { command: `go test ${pkgs.map(shellQuote).join(" ")}`, original, narrowed: true, runner, targets: pkgs };
    }
    case "cargo": {
      const rsFiles = compFiles.filter((f) => f.endsWith(".rs"));
      if (rsFiles.length === 0) return { command: effective, original, narrowed: false, runner, targets: [] };
      const crates = [...new Set(rsFiles.map((f) => crateNameForFile(tree, comp.path, f)).filter((c): c is string => Boolean(c)))].sort();
      if (crates.length === 0) return { command: effective, original, narrowed: false, runner, targets: [] };
      const flags = crates.map((c) => `-p ${shellQuote(c)}`).join(" ");
      return { command: `cargo test ${flags}`, original, narrowed: true, runner, targets: crates };
    }
    case "dotnet": {
      const stems = [...new Set(sortedTests.map((f) => basename(f).replace(/\.[^.]+$/, "")).filter(Boolean))].sort();
      if (stems.length === 0) return { command: effective, original, narrowed: false, runner, targets: [] };
      const filter = stems.map((s) => `FullyQualifiedName~${s}`).join("|");
      return { command: `${effective} --filter ${shellQuote(filter)}`, original, narrowed: true, runner, targets: sortedTests };
    }
    default: {
      const _exhaustive: never = runner;
      throw new Error(`Unhandled test runner: ${String(_exhaustive)}`);
    }
  }
}

const NON_EXECUTABLE_LINE = /^\s*(?:$|\/\/|\/\*|\*\/|\*|#|;|--|\{|\}|\(|\)|\[|\]|import\b|export\s+type\b|type\s+\w+\s*=|interface\s+\w+|package\s+\w+|using\s+[\w.]+;|from\s+\S+\s+import\b)/;

// Returns 1-based lines from `added` that appear to hold executable code (excluding blanks,
// comments, bare braces, and pure type/import lines).
export function executableChangedLines(repo: string, file: string, added: Set<number>): number[] {
  const full = join(repo, file);
  if (!existsSync(full)) return [];
  const lines = readText(full).split(/\r?\n/);
  const out: number[] = [];
  for (const n of [...added].sort((a, b) => a - b)) {
    const raw = lines[n - 1];
    if (raw === undefined) continue;
    if (!NON_EXECUTABLE_LINE.test(raw)) out.push(n);
  }
  return out;
}

function isSourceForDiffCoverage(file: string, comp: Component): boolean {
  if (isLanguageTestFile(file, comp.language) || isTestFile(file)) return false;
  const hooks = languageOf(comp.language)?.mutation;
  if (hooks) return hooks.isSource(file);
  return /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|cs|rb|php)$/.test(file) && !file.endsWith(".d.ts");
}

// Picks 3-5 diff-scoped planted-fault sites, preferring sites directly on added/modified lines
// and falling back to other sites in the changed source files.
export function pickDiffFaultSites(
  repo: string,
  comp: Component,
  changedSourceFiles: string[],
  addedLines: Map<string, Set<number>>,
  maxSites = MAX_FALLBACK_FAULTS,
): Site[] {
  if (changedSourceFiles.length === 0) return [];
  const candidates = allSites(repo, changedSourceFiles, comp.language);
  if (candidates.length === 0) return [];
  const onChangedLine = candidates.filter((s) => addedLines.get(s.file)?.has(s.line));
  const offChangedLine = candidates.filter((s) => !addedLines.get(s.file)?.has(s.line));
  const ordered = [...onChangedLine, ...offChangedLine];
  const picked: Site[] = [];
  const usedLines = new Set<string>();
  for (const site of ordered) {
    if (picked.length >= maxSites) break;
    const key = `${site.file}:${site.line}`;
    if (usedLines.has(key)) continue;
    usedLines.add(key);
    picked.push(site);
  }
  return picked;
}

// Runs 3-5 diff-scoped planted faults when native coverage is unavailable, restoring every
// modified file byte-for-byte in `finally` (and on process teardown).
async function fallbackPlantedFaults(
  repo: string,
  comp: Component,
  testCmd: string,
  cwd: string,
  changedSourceFiles: string[],
  addedLines: Map<string, Set<number>>,
  env: Record<string, string>,
  remainingSec: () => number,
): Promise<{ spans: UntestedFileSpan[]; survived: Site[] }> {
  const sites = pickDiffFaultSites(repo, comp, changedSourceFiles, addedLines, MAX_FALLBACK_FAULTS);
  if (sites.length === 0) return { spans: [], survived: [] };
  const survived: Site[] = [];
  for (const site of sites) {
    const left = remainingSec();
    if (left < 3) break;
    const filePath = join(repo, site.file);
    if (!existsSync(filePath)) continue;
    const original = readFileSync(filePath, "utf8");
    let mutated: string;
    try {
      mutated = applySite(original, site);
    } catch {
      continue;
    }
    const restore = () => {
      try {
        writeFileSync(filePath, original);
      } catch {
        // Best-effort restore on teardown.
      }
    };
    const drop = onTeardown(restore);
    try {
      writeFileSync(filePath, mutated);
      const perFaultSec = Math.max(2, Math.min(15, left));
      const out = await runCommand(testCmd, join(repo, cwd), env, perFaultSec, undefined, { refuseSudo: true });
      if (out.exitCode === 0 && !out.timedOut) survived.push(site);
    } finally {
      restore();
      drop();
    }
  }
  const byFile = new Map<string, number[]>();
  for (const s of survived) {
    const list = byFile.get(s.file) ?? [];
    list.push(s.line);
    byFile.set(s.file, list);
  }
  const spans: UntestedFileSpan[] = [...byFile.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([file, lines]) => ({
      file,
      lines: [...new Set(lines)].sort((a, b) => a - b),
      spans: groupLineSpans(lines),
      formatted: formatLineSpans(file, lines),
    }));
  return { spans, survived };
}

// --- Optional read-only --smoke checks against already-running local services ---

function isLoopbackHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "127.0.0.1" || h === "localhost" || h === "::1";
}

// Parses published loopback host ports from compose YAML files without spawning Docker.
export function parseComposeHostPorts(yamlText: string): { host: string; port: number; service: string }[] {
  const out: { host: string; port: number; service: string }[] = [];
  const seen = new Set<string>();
  let currentService = "service";
  let inServices = false;
  let inPorts = false;
  let portsIndent = -1;
  for (const raw of yamlText.split(/\r?\n/)) {
    if (/^\s*#/.test(raw) || !raw.trim()) continue;
    const indent = raw.length - raw.trimStart().length;
    if (indent === 0) {
      inServices = /^services\s*:/.test(raw.trim());
      inPorts = false;
      continue;
    }
    if (!inServices) continue;
    if (indent === 2 && /^([A-Za-z0-9._-]+)\s*:/.test(raw.trim())) {
      currentService = raw.trim().replace(/:.*$/, "");
      inPorts = false;
      continue;
    }
    if (/^\s*ports\s*:/.test(raw)) {
      inPorts = true;
      portsIndent = indent;
      continue;
    }
    if (inPorts && indent <= portsIndent) inPorts = false;
    if (!inPorts) continue;
    const shortMatch = raw.match(/^\s*-\s*["']?(?:([0-9.]+|localhost):)?(\d{2,5}):\d{2,5}/);
    if (shortMatch) {
      const host = shortMatch[1] && isLoopbackHost(shortMatch[1]) ? shortMatch[1] : "127.0.0.1";
      const port = Number(shortMatch[2]);
      const key = `${host}:${port}`;
      if (port > 0 && port <= 65535 && !seen.has(key)) {
        seen.add(key);
        out.push({ host, port, service: currentService });
      }
      continue;
    }
    const longMatch = raw.match(/^\s*published\s*:\s*["']?(\d{2,5})["']?/);
    if (longMatch) {
      const port = Number(longMatch[1]);
      const key = `127.0.0.1:${port}`;
      if (port > 0 && port <= 65535 && !seen.has(key)) {
        seen.add(key);
        out.push({ host: "127.0.0.1", port, service: currentService });
      }
    }
  }
  return out;
}

function tcpProbe(host: string, port: number, timeoutMs: number): Promise<{ open: boolean; error?: string }> {
  return new Promise((resolveProbe) => {
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (open: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe({ open, error });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false, "timed out"));
    socket.once("error", (err: NodeJS.ErrnoException) => finish(false, err.code ?? err.message));
  });
}

async function httpGetProbe(url: string, expectedStatus: number | undefined, timeoutMs: number): Promise<{ ok: boolean; reachable: boolean; status?: number; error?: string }> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { ok: false, reachable: false, error: `invalid URL: ${url}` };
  }
  if (!isLoopbackHost(parsed.hostname)) {
    return { ok: false, reachable: false, error: `refused non-loopback host ${parsed.hostname} (--smoke probes local services only)` };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { method: "GET", signal: ctrl.signal, redirect: "manual" });
    const ok = expectedStatus !== undefined ? res.status === expectedStatus : res.status >= 200 && res.status < 400;
    return { ok, reachable: true, status: res.status };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, reachable: false, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

const CONTRACT_SPEC_CANDIDATES = [
  "openapi.json",
  "openapi.yaml",
  "openapi.yml",
  "swagger.json",
  "swagger.yaml",
  "schema.graphql",
];

function validateContractSpec(repo: string, relPath: string): { ok: boolean; detail: string } {
  const full = join(repo, relPath);
  if (!existsSync(full)) return { ok: false, detail: `${relPath} does not exist` };
  const text = readText(full);
  if (relPath.endsWith(".json")) {
    try {
      const obj = JSON.parse(text) as Record<string, unknown>;
      if (!obj || typeof obj !== "object") return { ok: false, detail: `${relPath} is not a JSON object` };
      if (/openapi|swagger/i.test(basename(relPath)) && !obj.openapi && !obj.swagger) {
        return { ok: false, detail: `${relPath} is missing top-level "openapi" or "swagger" version` };
      }
      return { ok: true, detail: `valid JSON contract (${relPath})` };
    } catch (e) {
      return { ok: false, detail: `${relPath} is not valid JSON: ${(e as Error).message}` };
    }
  }
  if (/\.ya?ml$/i.test(relPath)) {
    if (/openapi|swagger/i.test(basename(relPath)) && !/^\s*(?:openapi|swagger)\s*:/m.test(text)) {
      return { ok: false, detail: `${relPath} is missing top-level openapi/swagger header` };
    }
    if (!text.trim()) return { ok: false, detail: `${relPath} is empty` };
    return { ok: true, detail: `valid YAML contract (${relPath})` };
  }
  if (!text.trim()) return { ok: false, detail: `${relPath} is empty` };
  return { ok: true, detail: `non-empty contract spec (${relPath})` };
}

async function runSmokeChecks(
  repo: string,
  components: Component[],
  policy: LoadedPolicy | null,
  findings: CheckFinding[],
): Promise<{ ran: boolean; skippedReason: string | null; durationMs: number; endpoints: SmokeEndpointResult[] }> {
  const started = Date.now();
  const endpoints: SmokeEndpointResult[] = [];
  const probes: { component: string; probe: ReadinessProbe }[] = [];
  const contractPaths = new Set<string>();

  for (const comp of components) {
    const cp = componentPolicy(policy, comp.id);
    if (cp.readinessProbe) probes.push({ component: comp.id, probe: cp.readinessProbe });
    if (cp.contractPath) contractPaths.add(cp.contractPath);
    for (const candidate of CONTRACT_SPEC_CANDIDATES) {
      const rel = comp.path === "." ? candidate : `${comp.path}/${candidate}`;
      if (existsSync(join(repo, rel))) contractPaths.add(rel);
    }
  }
  for (const candidate of CONTRACT_SPEC_CANDIDATES) {
    if (existsSync(join(repo, candidate))) contractPaths.add(candidate);
  }

  for (const rel of [...contractPaths].sort()) {
    const check = validateContractSpec(repo, rel);
    endpoints.push({ target: rel, kind: "contract", status: check.ok ? "pass" : "fail", detail: check.detail });
    if (!check.ok) {
      findings.push({
        layer: "smoke",
        severity: "fail",
        id: `smoke.contract:${rel}`,
        component: null,
        location: rel,
        summary: `API contract check failed: ${check.detail}`,
        fix: `Fix the syntax or required OpenAPI/schema fields in \`${rel}\`.`,
        payoff: "Prevents API contract drift before local or CI integration tests run.",
      });
    }
  }

  const composeFiles = [...COMPOSE_FILES, ".agent-readiness/compose.test.yml"];
  for (const comp of components) {
    const sf = componentPolicy(policy, comp.id).servicesFile;
    if (sf && !composeFiles.includes(sf)) composeFiles.push(sf);
  }
  const composePorts: { host: string; port: number; service: string; file: string }[] = [];
  const seenPorts = new Set<string>();
  for (const cf of composeFiles) {
    const full = join(repo, cf);
    if (!existsSync(full)) continue;
    for (const p of parseComposeHostPorts(readText(full))) {
      const key = `${p.host}:${p.port}`;
      if (!seenPorts.has(key)) {
        seenPorts.add(key);
        composePorts.push({ ...p, file: cf });
      }
    }
  }

  let anyLiveReachable = false;
  let anyProbed = false;

  for (const { component, probe } of probes) {
    if ("cmd" in probe) {
      endpoints.push({
        target: `${component} command probe`,
        kind: "http",
        status: "skipped",
        detail: "command readinessProbe skipped in read-only --smoke mode",
      });
      continue;
    }
    if ("port" in probe) {
      anyProbed = true;
      const host = probe.host ?? "127.0.0.1";
      const target = `${host}:${probe.port}`;
      if (!isLoopbackHost(host)) {
        endpoints.push({ target, kind: "tcp", status: "skipped", detail: `non-loopback host ${host} skipped in --smoke mode` });
        continue;
      }
      const res = await tcpProbe(host, probe.port, Math.min(SMOKE_TCP_TIMEOUT_MS, (probe.timeoutSec ?? 2) * 1000));
      if (res.open) {
        anyLiveReachable = true;
        endpoints.push({ target, kind: "tcp", status: "pass", detail: `${component} TCP endpoint reachable` });
      } else {
        endpoints.push({ target, kind: "tcp", status: "skipped", detail: `not listening (${res.error ?? "connection refused"})` });
      }
      continue;
    }
    // HTTP readiness probe
    anyProbed = true;
    const res = await httpGetProbe(probe.url, probe.expectedStatus, Math.min(SMOKE_HTTP_TIMEOUT_MS, (probe.timeoutSec ?? 2) * 1000));
    if (res.reachable) {
      anyLiveReachable = true;
      endpoints.push({
        target: probe.url,
        kind: "http",
        status: res.ok ? "pass" : "fail",
        detail: res.ok ? `HTTP ${res.status} OK` : `HTTP ${res.status}${probe.expectedStatus ? ` (expected ${probe.expectedStatus})` : ""}`,
      });
      if (!res.ok) {
        findings.push({
          layer: "smoke",
          severity: "fail",
          id: `smoke.http:${component}`,
          component,
          location: probe.url,
          summary: `Running service ${probe.url} returned HTTP ${res.status}${probe.expectedStatus ? ` (expected ${probe.expectedStatus})` : ""}`,
          fix: `Inspect the running local service behind \`${probe.url}\` and fix the failing health/readiness handler.`,
          payoff: "Catches runtime boot or handler regressions immediately against your live local stack.",
        });
      }
    } else {
      endpoints.push({ target: probe.url, kind: "http", status: "skipped", detail: `no local service listening (${res.error ?? "unreachable"})` });
    }
  }

  for (const p of composePorts) {
    anyProbed = true;
    const target = `${p.host}:${p.port} (${p.service} in ${p.file})`;
    const res = await tcpProbe(p.host, p.port, SMOKE_TCP_TIMEOUT_MS);
    if (res.open) {
      anyLiveReachable = true;
      endpoints.push({ target, kind: "tcp", status: "pass", detail: "listening on loopback" });
    } else {
      endpoints.push({ target, kind: "tcp", status: "skipped", detail: `not listening (${res.error ?? "connection refused"})` });
    }
  }

  let skippedReason: string | null = null;
  if (!anyProbed && contractPaths.size === 0) {
    skippedReason = "No local compose ports, policy.json readinessProbe, or API contract spec found — skipping live smoke check.";
  } else if (anyProbed && !anyLiveReachable) {
    const targets = [
      ...probes.flatMap((p) => ("cmd" in p.probe ? [] : "port" in p.probe ? [`${p.probe.host ?? "127.0.0.1"}:${p.probe.port}`] : [p.probe.url])),
      ...composePorts.map((p) => `${p.host}:${p.port}`),
    ];
    skippedReason = `No running local service detected on ${targets.slice(0, 4).join(", ")}${targets.length > 4 ? ` (+${targets.length - 4} more)` : ""} — start your local services first and re-run with --smoke.`;
  }

  return { ran: anyLiveReachable || contractPaths.size > 0, skippedReason, durationMs: Date.now() - started, endpoints };
}

// --- Main fast check orchestrator ---

export async function runCheck(opts: CheckOptions): Promise<CheckReport> {
  const startedAt = Date.now();
  const repo = resolve(opts.repo);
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

  const profile = buildProfile(repo, repo, rubric, commit ?? "HEAD");
  const assessed = profile.components.filter((c) => c.assessed);
  if (opts.component) {
    const found = profile.components.find((c) => c.id === opts.component);
    if (!found) {
      const choices = assessed.length ? `Available assessed components: ${assessed.map((c) => c.id).join(", ")}.` : "No assessed components found.";
      fail(`No component named ${opts.component}. ${choices}`);
    }
    if (!found.assessed) {
      fail(`${opts.component} isn't assessed (${found.notAssessedReason ?? "not supported"}).`);
    }
  }
  const targetComponents = opts.component ? assessed.filter((c) => c.id === opts.component) : assessed;
  const findings: CheckFinding[] = [];
  const diff = collectDiff(repo, opts.base);
  const changedLineCount = [...diff.addedLines.values()].reduce((sum, s) => sum + s.size, 0);

  // --- Layer 0: Static hygiene (<10s) ---
  const l0Start = Date.now();
  const runLayer0 = layer === "0" || layer === "all";
  let policy: LoadedPolicy | null = null;
  let safetyList: ReturnType<typeof safetyScan> = [];
  let staleCount = 0;

  if (runLayer0) {
    const l0BudgetMs = Math.min(MIN_LAYER0_BUDGET_MS, Math.max(3000, remainingMs()));
    const bound: ScanBound = {
      until: Date.now() + l0BudgetMs,
      scope: { boundMinutes: Math.max(1, Math.round(l0BudgetMs / 60000)), files: 0, fileCap: null, secrets: { scanned: 0, total: 0 }, assetHistory: { read: 0, total: 0 } },
    };

    // Policy & config validation (working tree + HEAD comparison, strictly read-only)
    const workingPolicyPath = join(repo, POLICY_FILE);
    const workingConfigPath = join(repo, CONFIG_FILE);
    const hasWorkingPolicy = exists(workingPolicyPath);
    const hasWorkingConfig = exists(workingConfigPath);
    policy = loadPolicy(repo, profile);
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
          fix: `Fix the JSON syntax and schema fields in \`${policy.source}\` (validate with \`readiness validate\`).`,
          payoff: "Ensures committed policy overrides and archetypes apply reliably in sealed audits and CI.",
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
          payoff: "Prevents misconfigured commands or probes from being silently dropped.",
        });
      }
    }
    if ((hasWorkingPolicy || hasWorkingConfig) && headPolicy?.ignored && /differs from the audited commit|isn't in the audited commit/.test(headPolicy.ignored)) {
      findings.push({
        layer: "layer0",
        severity: "warn",
        id: "policy.uncommitted",
        component: null,
        location: hasWorkingPolicy ? POLICY_FILE : CONFIG_FILE,
        summary: `Uncommitted changes in ${hasWorkingPolicy ? POLICY_FILE : CONFIG_FILE} (sealed audits only read HEAD)`,
        fix: `Commit \`${hasWorkingPolicy ? POLICY_FILE : CONFIG_FILE}\` before running \`readiness audit\`.`,
        payoff: "Keeps local fast checks and sealed CI audits aligned on the same policy.",
      });
    }

    // Secret, safety & instruction scan (with read-only waiver application in memory)
    safetyList = safetyScan(repo, profile, bound, rubric.safety?.blockingSecretClasses, rubric.safety?.reviewSecretClasses);
    const instructions = instructionItems(repo, profile);
    const currentDay = today();
    const waivers = loadWaivers(repo, rubric, currentDay, exists(join(repo, WAIVER_FILE)) ? readText(join(repo, WAIVER_FILE)) : null);
    if (waivers) {
      const dummyAudit = { safety: safetyList, instructions, evidence: [], waivers } as unknown as Parameters<typeof applyWaivers>[0];
      applyWaivers(dummyAudit, { tree: repo, today: currentDay });
    }

    const blockingSecrets = safetyList.filter((s) => s.blocking && s.kind === "secret");
    if (blockingSecrets.length > 0) {
      const files = [...new Set(blockingSecrets.map((s) => s.file))];
      const advice = removalAdvice(files);
      for (const s of blockingSecrets) {
        findings.push({
          layer: "layer0",
          severity: "fail",
          id: `safety.secret:${s.file}:${s.line ?? 0}`,
          component: null,
          location: `${s.file}${s.line ? `:${s.line}` : ""}`,
          summary: `Blocking secret finding: ${s.detail}`,
          fix: advice || `Remove the secret literal in \`${s.file}\` and read it from an environment variable or secret store.`,
          payoff: "Eliminates leaked credential exposure before committing or pushing.",
        });
      }
    }

    const blockingOther = safetyList.filter((s) => s.blocking && s.kind !== "secret");
    for (const s of blockingOther) {
      findings.push({
        layer: "layer0",
        severity: "fail",
        id: `safety.${s.kind}:${s.file}:${s.line ?? 0}`,
        component: null,
        location: `${s.file}${s.line ? `:${s.line}` : ""}`,
        summary: `Blocking safety finding (${s.kind}): ${s.detail}`,
        fix: s.kind === "network_piped"
          ? `Replace the piped curl/wget shell download in \`${s.file}\` with a vendored, reviewed script or pinned package.`
          : `Remove or sanitize the unsafe pattern in \`${s.file}${s.line ? `:${s.line}` : ""}\`.`,
        payoff: "Prevents arbitrary remote execution during unattended agent installs.",
      });
    }

    const reviewSecrets = safetyList.filter((s) => s.review && !s.blocking && !s.waived);
    for (const s of reviewSecrets) {
      findings.push({
        layer: "layer0",
        severity: "warn",
        id: `safety.review:${s.file}:${s.line ?? 0}`,
        component: null,
        location: `${s.file}${s.line ? `:${s.line}` : ""}`,
        summary: `Secret-like assignment held for review: ${s.detail}`,
        fix: `Replace with an env var if real, or add a salted digest waiver in \`.agent-readiness/waivers.json\` if it is a public/test value.`,
        payoff: "Unblocks Level 2 review holds without weakening secret scanning.",
      });
    }

    // Toolchain pin check
    if (targetComponents.length > 0 && !profile.toolchain.pinned) {
      findings.push({
        layer: "layer0",
        severity: "fail",
        id: "toolchain.unpinned",
        component: "*",
        location: pinLocation(profile.toolchain.missing),
        summary: `Toolchain version is not pinned: missing ${profile.toolchain.missing.join(" and ")}`,
        fix: `${profile.toolchain.missing.map(pinAdvice).join("; ").replace(/^./, (c) => c.toUpperCase())}.`,
        payoff: "Prevents runtime version drift between local dev, cloud agents, and CI.",
      });
    }

    // Per-component lockfile check
    for (const comp of targetComponents) {
      const pm = comp.packageManager ?? profile.packageManager;
      const eco = ecosystemOf(pm);
      const dir = comp.lockfile && comp.lockfile.includes("/") ? dirname(comp.lockfile) : comp.path === "." ? "." : exists(join(repo, comp.path, "package-lock.json")) || exists(join(repo, comp.path, "pnpm-lock.yaml")) || exists(join(repo, comp.path, "yarn.lock")) ? comp.path : ".";
      const unpinned = eco ? eco.unpinned(repo, comp.path) ?? (dir !== comp.path ? eco.unpinned(repo, dir) : null) : comp.lockfile ? null : "no lockfile is committed";
      // Workspace members inherit the root lockfile.
      const workspacePinned = Boolean(comp.lockfile && exists(join(repo, comp.lockfile)));
      if (unpinned && !workspacePinned) {
        findings.push({
          layer: "layer0",
          severity: "fail",
          id: `lockfile.missing:${comp.id}`,
          component: comp.id,
          location: comp.path === "." ? "." : comp.path,
          summary: `${comp.id}: ${unpinned}`,
          fix: `Generate and commit the lockfile (or exact pinned dependency versions) for \`${comp.id}\` so installs run frozen.`,
          payoff: "Guarantees deterministic, reproducible installs across agents and CI.",
        });
      }
    }

    // Stale agent instructions (respecting waived items)
    const staleGating = instructions.filter((i) => i.staticResult === "fail" && i.result === "fail" && !i.waived && gatingInstruction(rubric, i, profile));
    const staleOther = instructions.filter((i) => i.staticResult === "fail" && i.result === "fail" && !i.waived && !gatingInstruction(rubric, i, profile));
    staleCount = staleGating.length + staleOther.length;
    for (const item of staleGating) {
      findings.push({
        layer: "layer0",
        severity: "fail",
        id: `instructions.stale:${item.source}:${item.line}`,
        component: null,
        location: `${item.source}:${item.line}`,
        summary: `Stale agent instruction \`${item.text}\`: ${item.staticReason ?? item.reason ?? "failed static check"}`,
        fix: `Update or remove \`${item.text}\` at \`${item.source}:${item.line}\` so it matches an existing script or path.`,
        payoff: "Stops agents from burning turns running broken commands from instructions.",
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
        payoff: "Keeps onboarding docs aligned with real repo commands.",
      });
    }

    // Static hygiene signals (env_sample, targeted_tests, isolation, agents_md_length)
    const contractPreview = discoverContract(profile, repo, rubric, safetyList);
    const signals = staticSignals(repo, profile, contractPreview);
    for (const sig of signals) {
      if (sig.found !== false) continue;
      if (sig.id === "env_sample") {
        findings.push({
          layer: "layer0",
          severity: "warn",
          id: "signal.env_sample",
          component: null,
          location: ".env.example",
          summary: `Missing or incomplete .env.example: ${sig.detail}`,
          fix: `Add or update \`.env.example\` with placeholder values for all required environment variables.`,
          payoff: "Lets agents and new contributors boot locally without hunting for undocumented env vars.",
        });
      } else if (sig.id === "agents_md_length") {
        findings.push({
          layer: "layer0",
          severity: "warn",
          id: "signal.agents_md_length",
          component: null,
          location: "AGENTS.md",
          summary: `AGENTS.md is long (${sig.detail})`,
          fix: "Trim `AGENTS.md` below 900 words and move deep reference material into linked docs or skills.",
          payoff: "Keeps agent context focused and avoids diluting critical instructions on every task.",
        });
      } else if (sig.id === "isolation") {
        findings.push({
          layer: "layer0",
          severity: "warn",
          id: "signal.isolation",
          component: null,
          location: null,
          summary: `Worktree/port isolation issue: ${sig.detail}`,
          fix: "Parameterize fixed ports (via env vars or dynamic port 0) and remove machine-specific absolute paths.",
          payoff: "Enables multiple agents to run tests in parallel worktrees without port collisions.",
        });
      } else if (sig.id === "suppression_hygiene") {
        findings.push({
          layer: "layer0",
          severity: "warn",
          id: "signal.suppression_hygiene",
          component: null,
          location: null,
          summary: `High inline suppression density: ${sig.detail}`,
          fix: "Fix underlying lint/type violations and avoid adding new inline suppressions in product code.",
          payoff: "Prevents coding agents from copying inline overrides that silently weaken lint and type checks.",
        });
      } else if (sig.id === "instruction_context_budget") {
        findings.push({
          layer: "layer0",
          severity: "warn",
          id: "signal.instruction_context_budget",
          component: null,
          location: ".cursor/rules",
          summary: `Always-loaded instruction context exceeds budget: ${sig.detail}`,
          fix: "Trim or ablate always-applied `.cursor/rules/` and root instruction files, scope path rules with `globs`, or move mechanical checks to lint/CI.",
          payoff: "Keeps always-loaded agent context crisp so critical guardrails are not diluted.",
        });
      }
    }
  } else {
    policy = loadPolicy(repo, profile);
  }
  const l0DurationMs = Date.now() - l0Start;
  const l0FindingsCount = findings.length;

  // --- Layer 1: Check-only lint, type-check, diff-scoped tests + untested-line spans ---
  const l1Start = Date.now();
  const runLayer1 = layer === "1" || layer === "all";
  const commandRuns: CommandCheckRun[] = [];
  const untestedSpans: UntestedFileSpan[] = [];
  let coverageMethod: CheckReport["layer1"]["coverageMethod"] = "skipped";
  let timedOut = false;

  if (runLayer1 && targetComponents.length > 0) {
    const contract = discoverContract(profile, repo, rubric, safetyList);
    const cmdConfig = loadCommandConfig(repo, profile);
    if (cmdConfig) applyCommandConfig(contract, cmdConfig, profile);
    const env = localCheckEnv();
    const covMethods = new Set<"native" | "planted-faults" | "none">();

    for (const comp of targetComponents) {
      if (remainingSec() < 2) {
        timedOut = true;
        break;
      }

      const pickCmds = (kind: CommandKind) => {
        const own = contract.filter((c) => c.component === comp.id && c.kind === kind);
        return own.length ? own : contract.filter((c) => c.component === "*" && c.kind === kind);
      };

      // 1. Check-only lint & typecheck
      for (const kind of ["lint", "typecheck"] as const) {
        for (const rawCmd of pickCmds(kind)) {
          const left = remainingSec();
          if (left < 2) {
            timedOut = true;
            break;
          }
          const safeCmd = checkOnlyCommand(rawCmd, comp.scripts, comp.packageManager ?? profile.packageManager);
          const cmdEnv = safeCmd.env ? { ...env, ...safeCmd.env } : env;
          const out = await runCommand(safeCmd.command, join(repo, safeCmd.cwd), cmdEnv, Math.min(30, left), undefined, { refuseSudo: true });
          const redacted = redact(out.output, []);
          const ok = out.exitCode === 0 && !out.timedOut;
          const status: CommandCheckRun["status"] = out.timedOut ? "timeout" : ok ? "pass" : "fail";
          const diag = ok ? null : diagnose(redacted, out.timedOut, kind, out.exitCode);
          const detail = ok ? `${kind} passed` : (diag?.detail ?? `exit ${out.exitCode ?? "timeout"}`);
          commandRuns.push({
            id: safeCmd.id,
            kind,
            component: comp.id,
            cwd: safeCmd.cwd,
            command: safeCmd.command,
            narrowed: false,
            status,
            exitCode: out.exitCode,
            durationMs: out.durationMs,
            outputTail: tail(redacted, 800),
            detail,
          });
          if (!ok) {
            const installFix = missingLocalDepsFix({
              repo,
              comp,
              profile,
              cmdCwd: safeCmd.cwd,
              rerunCmd: safeCmd.command,
              diag,
              exitCode: out.exitCode,
              output: redacted,
              installCmds: pickCmds("install"),
            });
            findings.push({
              layer: "layer1",
              severity: "fail",
              id: `verify.${kind}:${comp.id}`,
              component: comp.id,
              location: safeCmd.cwd,
              summary: `${comp.id} ${kind} failed (${detail}): \`${safeCmd.command}\``,
              fix: installFix ?? `Run \`${safeCmd.command}\`${safeCmd.cwd !== "." ? ` in \`${safeCmd.cwd}\`` : ""} and fix the reported ${kind} errors.`,
              payoff: installFix
                ? `Installs missing local dependencies so fast ${kind} checks can run.`
                : `Catches static ${kind} defects in seconds before running full test suites or CI.`,
            });
          }
        }
      }

      // 2. Diff-scoped targeted tests + diff-scoped untested-line spans
      const testCmds = pickCmds("test");
      if (testCmds.length === 0) {
        findings.push({
          layer: "layer1",
          severity: "warn",
          id: `verify.no_test:${comp.id}`,
          component: comp.id,
          location: comp.path,
          summary: `${comp.id} has no discovered test command`,
          fix: `Add a canonical test script for \`${comp.id}\` (or declare it in \`.agent-readiness/policy.json\`).`,
          payoff: "Gives agents fast, automated behavioral feedback on every edit.",
        });
        continue;
      }

      const compChangedSources = inComponent(diff.changedFiles, comp.path).filter((f) => isSourceForDiffCoverage(f, comp));
      const compDiffAdded = new Map<string, Set<number>>();
      for (const f of compChangedSources) {
        const added = diff.addedLines.get(f);
        if (added && added.size > 0) compDiffAdded.set(f, added);
      }
      const hasExecutableDiff = [...compDiffAdded.entries()].some(([f, lines]) => executableChangedLines(repo, f, lines).length > 0);

      for (const rawTestCmd of testCmds) {
        const left = remainingSec();
        if (left < 2) {
          timedOut = true;
          break;
        }
        const narrowed = narrowTestCommand(rawTestCmd, comp, repo, profile, diff.changedFiles);
        const cmdEnv = rawTestCmd.env ? { ...env, ...rawTestCmd.env } : env;

        // Try running narrowed tests with native coverage in one pass when we have changed source lines.
        let ranWithNativeCov = false;
        let testPassed = false;
        let testDurationMs = 0;
        let testExitCode: number | null = null;
        let testOutput = "";
        let testTimedOut = false;
        let covTemp: ReturnType<typeof tempDir> | null = null;

        if (hasExecutableDiff) {
          covTemp = tempDir("readiness-check-cov-");
          try {
            const plan = buildCoveragePlan(narrowed.command, rawTestCmd.cwd, covTemp.path, {
              repoRoot: repo,
              checkAvailable: binaryAvailable,
            });
            if (plan) {
              const out = await runCommand(plan.command, join(repo, rawTestCmd.cwd), cmdEnv, Math.min(45, left), undefined, { refuseSudo: true });
              const unknownCovFlag = out.exitCode !== 0 && /unrecognized arguments:.*--cov|unknown option.*--cov|unknown flag.*cover|Cannot find package '@vitest\/coverage|missing.*coverage/i.test(out.output);
              if (!unknownCovFlag) {
                testPassed = out.exitCode === 0 && !out.timedOut;
                testDurationMs = out.durationMs;
                testExitCode = out.exitCode;
                testOutput = out.output;
                testTimedOut = out.timedOut;
                let parsed = readCoveragePlanOutput(plan, out.output, repo, rawTestCmd.cwd);
                if (!parsed && plan.runner === "node-test") {
                  const textCov = parseNodeTextCoverage(out.output, rawTestCmd.cwd);
                  if (textCov.size > 0) parsed = textCov;
                }
                if (parsed) {
                  ranWithNativeCov = true;
                  covMethods.add("native");
                  const spans = intersectDiffWithCoverage(compDiffAdded, parsed, {
                    unreportedExecutableLines: (file, added) => executableChangedLines(repo, file, added),
                  });
                  untestedSpans.push(...spans);
                }
              }
            }
          } finally {
            covTemp.dispose();
          }
        }

        // If native coverage didn't run (clean diff, unsupported runner, or missing cov plugin), run the targeted test directly.
        if (!ranWithNativeCov && testExitCode === null && !testTimedOut) {
          const out = await runCommand(narrowed.command, join(repo, rawTestCmd.cwd), cmdEnv, Math.min(45, Math.max(2, remainingSec())), undefined, { refuseSudo: true });
          testPassed = out.exitCode === 0 && !out.timedOut;
          testDurationMs = out.durationMs;
          testExitCode = out.exitCode;
          testOutput = out.output;
          testTimedOut = out.timedOut;
        }

        const redacted = redact(testOutput, []);
        const status: CommandCheckRun["status"] = testTimedOut ? "timeout" : testPassed ? "pass" : "fail";
        const diag = testPassed ? null : diagnose(redacted, testTimedOut, "test", testExitCode);
        const detail = testPassed
          ? narrowed.narrowed
            ? `diff-scoped tests passed (${narrowed.targets.length} ${narrowed.targets.length === 1 ? "target" : "targets"})`
            : "tests passed"
          : (diag?.detail ?? `exit ${testExitCode ?? "timeout"}`);

        commandRuns.push({
          id: rawTestCmd.id,
          kind: "test",
          component: comp.id,
          cwd: rawTestCmd.cwd,
          command: narrowed.command,
          narrowed: narrowed.narrowed,
          status,
          exitCode: testExitCode,
          durationMs: testDurationMs,
          outputTail: tail(redacted, 800),
          detail,
        });

        if (!testPassed) {
          const installFix = missingLocalDepsFix({
            repo,
            comp,
            profile,
            cmdCwd: rawTestCmd.cwd,
            rerunCmd: narrowed.command,
            diag,
            exitCode: testExitCode,
            output: redacted,
            installCmds: pickCmds("install"),
          });
          findings.push({
            layer: "layer1",
            severity: "fail",
            id: `verify.test:${comp.id}`,
            component: comp.id,
            location: rawTestCmd.cwd,
            summary: `${comp.id} tests failed (${detail}): \`${narrowed.command}\``,
            fix: installFix ?? `Run \`${narrowed.command}\`${rawTestCmd.cwd !== "." ? ` in \`${rawTestCmd.cwd}\`` : ""} and fix the failing assertions.`,
            payoff: installFix
              ? "Installs missing local dependencies so fast diff-scoped tests can run."
              : "Fixes broken behavior immediately in the inner loop before committing.",
          });
          continue;
        }

        // Fallback: 3-5 diff-scoped planted faults when native coverage was unavailable
        if (hasExecutableDiff && !ranWithNativeCov) {
          const fb = await fallbackPlantedFaults(repo, comp, narrowed.command, rawTestCmd.cwd, compChangedSources, compDiffAdded, cmdEnv, remainingSec);
          covMethods.add("planted-faults");
          untestedSpans.push(...fb.spans);
          for (const site of fb.survived) {
            findings.push({
              layer: "layer1",
              severity: "warn",
              id: `coverage.fault:${site.file}:${site.line}`,
              component: comp.id,
              location: `${site.file}:${site.line}`,
              summary: `Diff-scoped planted fault (${site.operator}) survived at ${site.file}:${site.line}`,
              fix: `Add a test exercising the changed branch at \`${site.file}:${site.line}\`.`,
              payoff: "Catches behavior regressions in your diff that tests currently miss.",
            });
          }
        } else if (!hasExecutableDiff) {
          covMethods.add("none");
        }
      }
    }

    // Emit concise findings for native coverage untested spans
    if (covMethods.has("native")) {
      for (const span of untestedSpans) {
        const alreadyReportedAsFault = findings.some((f) => f.id.startsWith(`coverage.fault:${span.file}:`));
        if (alreadyReportedAsFault) continue;
        findings.push({
          layer: "layer1",
          severity: "warn",
          id: `coverage.untested:${span.file}`,
          component: null,
          location: span.formatted.join(", "),
          summary: `${span.lines.length} untested changed ${span.lines.length === 1 ? "line" : "lines"} in ${span.formatted.join(", ")}`,
          fix: `Add unit tests covering ${span.formatted.join(", ")}.`,
          payoff: "Covers newly changed code paths before PR review or a full sealed audit.",
        });
      }
    }

    coverageMethod = covMethods.has("native")
      ? "native"
      : covMethods.has("planted-faults")
        ? "planted-faults"
        : covMethods.has("none")
          ? "none"
          : "skipped";
  }
  const l1DurationMs = Date.now() - l1Start;

  // --- Optional --smoke: read-only local service & contract check ---
  const smokeResult = opts.smoke
    ? await runSmokeChecks(repo, targetComponents, policy, findings)
    : { ran: false, skippedReason: null, durationMs: 0, endpoints: [] };

  // Sort findings: fails first, then warns, then info.
  const rank: Record<CheckSeverity, number> = { fail: 0, warn: 1, info: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity]);

  const elapsedMs = Date.now() - startedAt;
  const ok = !timedOut && findings.every((f) => f.severity !== "fail");

  return {
    schema: CHECK_SCHEMA,
    sealed: false,
    level: null,
    notice: UNSEALED_NOTICE,
    ...(topic ? { topic } : {}),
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
      base: diff.base,
      mode: diff.mode,
      changedFiles: diff.changedFiles,
      changedLineCount,
    },
    layer0: {
      ran: runLayer0,
      durationMs: l0DurationMs,
      findingsCount: l0FindingsCount,
      policySource: policy?.source ?? null,
      toolchainPinned: profile.toolchain.pinned,
      secretFindings: safetyList.filter((s) => s.kind === "secret" && (s.blocking || (s.review && !s.waived))).length,
      staleInstructions: staleCount,
    },
    layer1: {
      ran: runLayer1,
      durationMs: l1DurationMs,
      commands: commandRuns,
      coverageMethod,
      untestedSpans,
    },
    smoke: {
      requested: Boolean(opts.smoke),
      ...smokeResult,
    },
    findings,
    ok,
  };
}

const NON_PROJECT_DEP_TOOL_RE =
  /^(?:Docker daemon is not running|Playwright's browsers are not installed|shallow git clone|Python\b)|^(?:node|npm|npx|pnpm|yarn|bun|corepack|python|python3|pip|pip3|uv|poetry|go|cargo|rustc|ruby|gem|bundle|bundler|php|composer|dotnet|java|javac|mvn|gradle|git|make|docker|podman|bash|sh) is not installed$/i;

const MISSING_LOCAL_BIN_OUTPUT_RE =
  /\bERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL\b|\bCommand ["'`][^"'`\n]+["'`] not found\b|node_modules\/\.bin\/[^\s:]+:\s*(?:No such file or directory|not found)/i;

const JS_PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "bun"]);

function isJsTsComponent(comp: Component, profile: Profile): boolean {
  const pm = comp.packageManager ?? profile.packageManager ?? "";
  return comp.language === "ts" || comp.language === "js" || JS_PACKAGE_MANAGERS.has(pm);
}

function hasNodeModules(repo: string, compPath: string, cmdCwd: string): boolean {
  const candidates = new Set([join(repo, cmdCwd, "node_modules"), join(repo, compPath, "node_modules"), join(repo, "node_modules")]);
  for (const dir of candidates) {
    if (exists(dir)) return true;
  }
  return false;
}

function resolveInstallSuggestion(
  repo: string,
  comp: Component,
  profile: Profile,
  cmdCwd: string,
  installCmds: readonly ContractCommand[],
): { command: string; cwd: string } | null {
  const primary = installCmds.find((c) => !c.fallbackFor) ?? installCmds[0];
  if (primary?.command.trim()) return { command: primary.command, cwd: primary.cwd };
  if (!isJsTsComponent(comp, profile)) return null;
  const pm = comp.packageManager ?? profile.packageManager ?? "npm";
  if (pm === "pnpm") return { command: "pnpm install", cwd: comp.path };
  if (pm === "yarn") return { command: "yarn install", cwd: comp.path };
  if (pm === "bun") return { command: "bun install", cwd: comp.path };
  const hasLock =
    exists(join(repo, cmdCwd, "package-lock.json")) ||
    exists(join(repo, comp.path, "package-lock.json")) ||
    exists(join(repo, "package-lock.json")) ||
    exists(join(repo, cmdCwd, "npm-shrinkwrap.json")) ||
    exists(join(repo, "npm-shrinkwrap.json"));
  return { command: hasLock ? "npm ci" : "npm install", cwd: comp.path };
}

export function missingLocalDepsFix(opts: {
  repo: string;
  comp: Component;
  profile: Profile;
  cmdCwd: string;
  rerunCmd: string;
  diag: Diagnosis | null;
  exitCode: number | null;
  output: string;
  installCmds: readonly ContractCommand[];
}): string | null {
  const { repo, comp, profile, cmdCwd, rerunCmd, diag, exitCode, output, installCmds } = opts;
  const jsTs = isJsTsComponent(comp, profile);
  const nodeModulesMissing = jsTs && !hasNodeModules(repo, comp.path, cmdCwd);

  const nonProjectTool = diag?.cause === "missing_tool" && NON_PROJECT_DEP_TOOL_RE.test(diag.detail);
  if (nonProjectTool) return null;

  const missingSignal =
    diag?.cause === "missing_tool" ||
    diag?.cause === "missing_module" ||
    exitCode === 127 ||
    MISSING_LOCAL_BIN_OUTPUT_RE.test(output) ||
    (nodeModulesMissing && /(?::\s*(?:command )?not found\b|\bcommand not found\b|Cannot find (?:module|package)\b|\bTS2307\b)/i.test(output));

  if (!missingSignal) return null;
  const install = resolveInstallSuggestion(repo, comp, profile, cmdCwd, installCmds);
  if (!install) return null;

  const installIn = install.cwd !== "." ? ` in \`${install.cwd}\`` : "";
  const rerunIn = cmdCwd !== "." ? ` in \`${cmdCwd}\`` : "";
  if (nodeModulesMissing) {
    return `Install dependencies first (\`node_modules/\` is missing — run \`${install.command}\`${installIn}), then re-run \`${rerunCmd}\`${rerunIn}.`;
  }
  return `Install dependencies first (run \`${install.command}\`${installIn}), then re-run \`${rerunCmd}\`${rerunIn}.`;
}

function fmtSec(ms: number): string {
  return `${(ms / 1000).toFixed(1)}s`;
}

// Formats a CheckReport into concise, action-first stdout text (zero emoji, explicitly unsealed).
export function formatCheckReport(r: CheckReport): string {
  const lines: string[] = [];
  lines.push(`readiness check (${r.notice})`);
  const scopeList = r.scopePaths?.length ? r.scopePaths : r.scope ? [r.scope] : [];
  if (r.topic || scopeList.length > 0) {
    const meta: string[] = [];
    if (r.topic) meta.push(`Topic: ${r.topic}`);
    if (scopeList.length > 0) meta.push(`Scope: ${scopeList.join(", ")}${r.inheritedRoot ? " (inheriting root config/commands)" : ""}`);
    lines.push(meta.join(" | "));
  }
  lines.push(
    `Repo: ${r.repo.name}${r.repo.commit ? ` @ ${r.repo.commit}` : ""}${r.repo.dirty ? " (dirty)" : ""} | Base: ${r.diff.base ?? "none"} (${r.diff.changedFiles.length} changed ${r.diff.changedFiles.length === 1 ? "file" : "files"}) | Components: ${r.components.join(", ") || "none"} | Elapsed: ${fmtSec(r.elapsedMs)} / ${r.budgetSec}s`,
  );

  if (r.layer0.ran) {
    lines.push(
      `Layer 0 (static, ${fmtSec(r.layer0.durationMs)}): toolchain ${r.layer0.toolchainPinned ? "pinned" : "unpinned"}, ${r.layer0.secretFindings} secret ${r.layer0.secretFindings === 1 ? "finding" : "findings"}, ${r.layer0.staleInstructions} stale ${r.layer0.staleInstructions === 1 ? "instruction" : "instructions"}${r.layer0.policySource ? `, policy ${r.layer0.policySource}` : ""}`,
    );
  }

  if (r.layer1.ran) {
    const passed = r.layer1.commands.filter((c) => c.status === "pass").length;
    const failed = r.layer1.commands.filter((c) => c.status === "fail" || c.status === "timeout").length;
    lines.push(
      `Layer 1 (verify, ${fmtSec(r.layer1.durationMs)}): ${passed}/${r.layer1.commands.length} commands passed${failed ? `, ${failed} failed` : ""}; diff coverage: ${r.layer1.coverageMethod}`,
    );
    for (const c of r.layer1.commands) {
      lines.push(`  [${c.status.toUpperCase()}] ${c.component} ${c.kind} (${fmtSec(c.durationMs)})${c.narrowed ? " [diff-scoped]" : ""}: ${c.detail}`);
    }
  }

  if (r.smoke.requested) {
    if (r.smoke.skippedReason) {
      lines.push(`Smoke (--smoke, ${fmtSec(r.smoke.durationMs)}): skipped — ${r.smoke.skippedReason}`);
    } else {
      const okCount = r.smoke.endpoints.filter((e) => e.status === "pass").length;
      lines.push(`Smoke (--smoke, ${fmtSec(r.smoke.durationMs)}): ${okCount}/${r.smoke.endpoints.length} checks passed`);
      for (const ep of r.smoke.endpoints) {
        lines.push(`  [${ep.status.toUpperCase()}] ${ep.kind} ${ep.target}: ${ep.detail}`);
      }
    }
  }

  if (r.layer1.untestedSpans.length > 0) {
    const totalLines = r.layer1.untestedSpans.reduce((s, u) => s + u.lines.length, 0);
    lines.push("");
    lines.push(`Untested changed lines (${totalLines} ${totalLines === 1 ? "line" : "lines"} across ${r.layer1.untestedSpans.length} ${r.layer1.untestedSpans.length === 1 ? "file" : "files"}, via ${r.layer1.coverageMethod}):`);
    for (const u of r.layer1.untestedSpans) {
      lines.push(`  ${u.formatted.join(", ")}`);
    }
  }

  if (r.findings.length > 0) {
    lines.push("");
    lines.push(`Actionable fixes (${r.findings.length}):`);
    for (const f of r.findings) {
      const tag = f.severity === "fail" ? "[FAIL]" : f.severity === "warn" ? "[WARN]" : "[INFO]";
      const loc = f.location ? ` (${f.location})` : "";
      lines.push(`- ${tag}${loc} ${f.summary}`);
      lines.push(`  Fix: ${f.fix}`);
      lines.push(`  Payoff: ${f.payoff}`);
    }
  }

  lines.push("");
  const failCount = r.findings.filter((f) => f.severity === "fail").length;
  const warnCount = r.findings.filter((f) => f.severity === "warn").length;
  if (r.timedOut) {
    lines.push(`Fast check hit its ${r.budgetSec}s budget before finishing. Pass \`--budget <seconds>\` or \`--component <id>\` to narrow the run.`);
  } else if (failCount === 0) {
    lines.push(`Fast check passed (${warnCount} ${warnCount === 1 ? "warning" : "warnings"}, unsealed — no readiness level awarded). Run \`readiness audit\` when ready for a sealed level.`);
  } else {
    lines.push(`Fast check found ${failCount} blocking ${failCount === 1 ? "issue" : "issues"}${warnCount ? ` and ${warnCount} ${warnCount === 1 ? "warning" : "warnings"}` : ""} (unsealed). Fix them and re-run \`readiness check\`, or run \`readiness audit\` for a sealed level.`);
  }
  return lines.join("\n");
}
