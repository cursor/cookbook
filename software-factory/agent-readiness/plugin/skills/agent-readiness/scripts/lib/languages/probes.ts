import { utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Component, ContractCommand } from "../types.ts";
import { readText } from "../util.ts";

// The component's type-check command, or the repo's, as a fault's compile probe. A test script that
// runs tsc next to the tests can't tell it, because which of them reports first depends on how fast
// the machine is.
export function typecheckProbe(comp: Component, contract: ContractCommand[]): { command: string; cwd: string } | null {
  const typecheck = contract.find((c) => c.kind === "typecheck" && (c.component === comp.id || c.component === "*"));
  return typecheck ? { command: typecheck.command, cwd: typecheck.cwd } : null;
}

// The component's lint command, or the repo's.
export function lintProbe(comp: Component, contract: ContractCommand[]): { command: string; cwd: string } | null {
  const lint = contract.find((c) => c.kind === "lint" && (c.component === comp.id || c.component === "*"));
  return lint ? { command: lint.command, cwd: lint.cwd } : null;
}

export interface CanaryTemplate {
  label: string;
  ext: RegExp;
  line: string;
}

// A type error every checker of the language reports at any strictness: a string assigned to a
// variable annotated as a number, appended at the end of a file the component's tests import.
// Languages without a line here get no canary, so their type-check counts on its exit code alone.
export const TYPE_CANARIES: CanaryTemplate[] = [
  { label: "TypeScript", ext: /\.(tsx?|mts|cts)$/, line: 'const __readinessTypeCanary: number = "agent-readiness";' },
  { label: "Python", ext: /\.py$/, line: '__readiness_type_canary: int = "agent-readiness"' },
];

// Syntax-valid lint violations that standard linters (ESLint, Biome, Oxlint, Ruff, Flake8, Pylint,
// go vet, Clippy, RuboCop, StandardRB, PHPCS/Pint) flag without executing at import time.
export const LINT_CANARIES: CanaryTemplate[] = [
  { label: "JavaScript/TypeScript", ext: /\.(tsx?|jsx?|[mc][jt]s)$/, line: "function __readinessLintCanary() { var __unused = 1; if (true) { debugger; } return __unused == 1; }" },
  { label: "Python", ext: /\.py$/, line: "def __readiness_lint_canary():\n    import sys as __readiness_unused_sys\n    return __readiness_unused_sys == None" },
  { label: "Go", ext: /\.go$/, line: "func __readinessLintCanary() int { x := 1; x = x; return x; return 0 }" },
  { label: "Rust", ext: /\.rs$/, line: "fn __readiness_lint_canary() -> bool { let x = 1; x == x }" },
  { label: "Ruby", ext: /\.rb$/, line: "def __readiness_lint_canary; unused = 1; return true == true; end" },
  { label: "PHP", ext: /\.php$/, line: "function __readinessLintCanary() { $unused = 1; if (true) { return $unused == 1; } }" },
];

export const DEFAULT_TYPE_CANARY_DIRS = 3;

export interface CanarySite {
  file: string;
  line: string;
}

export function typeCanaryLineFor(file: string): string | null {
  if (/\.d\.[mc]?ts$/.test(file)) return null;
  return TYPE_CANARIES.find((c) => c.ext.test(file))?.line ?? null;
}

export function lintCanaryLineFor(file: string, text?: string): string | null {
  if (/\.d\.[mc]?ts$/.test(file)) return null;
  if (/\.php$/.test(file) && text !== undefined && text.trimEnd().endsWith("?>")) return null;
  return LINT_CANARIES.find((c) => c.ext.test(file))?.line ?? null;
}

// Keeps the file's own line endings, so a CRLF checkout on Windows gets a CRLF line.
export function withCanary(text: string, line: string): string {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const body = eol === "\r\n" ? line.replace(/\r?\n/g, "\r\n") : line;
  return `${text}${text === "" || text.endsWith("\n") ? "" : eol}${body}${eol}`;
}

// Picks up to `maxSites` candidate files across distinct directories, preserving the caller's
// priority ordering (typically recency descending, then path ascending).
export function selectDistinctDirSites(
  orderedFiles: readonly string[],
  lineFor: (file: string) => string | null,
  maxSites = DEFAULT_TYPE_CANARY_DIRS,
): CanarySite[] {
  if (maxSites <= 0) return [];
  const picked: CanarySite[] = [];
  const seenDirs = new Set<string>();
  for (const file of orderedFiles) {
    if (picked.length >= maxSites) break;
    const line = lineFor(file);
    if (!line) continue;
    const dir = dirname(file);
    if (seenDirs.has(dir)) continue;
    seenDirs.add(dir);
    picked.push({ file, line });
  }
  return picked;
}

let lastProbeStamp = 0;

// Advances mtime by whole seconds so bytecode and incremental build caches never read a cached copy
// after a canary is planted or restored within the same second.
export function writeStampedCanary(path: string, text: string): void {
  writeFileSync(path, text);
  lastProbeStamp = Math.max(Math.floor(Date.now() / 1000) + 1, lastProbeStamp + 1);
  utimesSync(path, lastProbeStamp, lastProbeStamp);
}

export interface CanaryCommand {
  command: string;
  cwd: string;
  timeoutSec: number;
  env?: Record<string, string>;
}

export interface CanaryExecOutcome {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  output: string;
}

export type CanaryExec = (
  command: string,
  cwd: string,
  timeoutSec: number,
  opts?: { env?: Record<string, string> },
) => Promise<CanaryExecOutcome>;

export interface CanaryRunResult {
  kind: "typecheck" | "lint";
  status: "pass" | "fail" | "not_run" | "exempt";
  file: string | null;
  files: string[];
  line?: string;
  command?: string;
  cwd?: string;
  exitCode?: number;
  exempt?: boolean;
  summary: string;
}

export interface CanaryRunOptions {
  write?: (path: string, text: string) => void;
  onCharge?: (durationMs: number) => void;
}

// Runs a lint canary against a single file: introduces a syntax-valid lint violation, checks that
// at least one configured lint command exits non-zero, restores the original file unconditionally
// in `finally`, and confirms the catching command passes cleanly again after restoration.
export async function runLintCanary(
  site: CanarySite | null,
  commands: readonly CanaryCommand[],
  root: string,
  exec: CanaryExec,
  opts: CanaryRunOptions = {},
): Promise<CanaryRunResult> {
  if (!site) {
    return {
      kind: "lint",
      status: "exempt",
      file: null,
      files: [],
      exempt: true,
      summary: `no lint violation was planted: no ${LINT_CANARIES.map((c) => c.label).join(", ")} file was available, so lint counts on its exit code alone`,
    };
  }
  if (commands.length === 0) {
    return {
      kind: "lint",
      status: "not_run",
      file: site.file,
      files: [site.file],
      line: site.line,
      summary: "no lint command was provided to verify with a lint canary",
    };
  }
  const write = opts.write ?? writeStampedCanary;
  const filePath = join(root, site.file);
  const original = readText(filePath);
  const caught: CanaryCommand[] = [];
  let stalled: string | null = null;
  write(filePath, withCanary(original, site.line));
  try {
    for (const c of commands) {
      const out = await exec(c.command, c.cwd, c.timeoutSec, c.env ? { env: c.env } : undefined);
      opts.onCharge?.(out.durationMs);
      if (out.timedOut) {
        stalled = `\`${c.command}\` timed out with the planted lint violation`;
        break;
      }
      if (out.exitCode !== 0) caught.push(c);
    }
  } finally {
    write(filePath, original);
  }
  const primary = commands[0];
  if (stalled) {
    return {
      kind: "lint",
      status: "not_run",
      file: site.file,
      files: [site.file],
      line: site.line,
      command: primary.command,
      cwd: primary.cwd,
      summary: `the lint command with a violation planted in ${site.file} didn't finish: ${stalled}`,
    };
  }
  if (caught.length === 0) {
    return {
      kind: "lint",
      status: "fail",
      file: site.file,
      files: [site.file],
      line: site.line,
      command: primary.command,
      cwd: primary.cwd,
      exitCode: 0,
      summary: `the lint command (\`${primary.command}\`) passed with a lint violation planted in ${site.file}, so it doesn't catch violations in that file`,
    };
  }
  for (const c of caught) {
    const again = await exec(c.command, c.cwd, c.timeoutSec, c.env ? { env: c.env } : undefined);
    opts.onCharge?.(again.durationMs);
    if (again.exitCode !== 0 || again.timedOut) {
      return {
        kind: "lint",
        status: "not_run",
        file: site.file,
        files: [site.file],
        line: site.line,
        command: c.command,
        cwd: c.cwd,
        summary: `the lint command failed with a violation planted in ${site.file}, but didn't pass again once it was removed, so the failure can't be pinned on it`,
      };
    }
  }
  return {
    kind: "lint",
    status: "pass",
    file: site.file,
    files: [site.file],
    line: site.line,
    command: caught[0].command,
    cwd: caught[0].cwd,
    summary: `the lint command (\`${caught[0].command}\`) failed on a lint violation planted in ${site.file} and passed again once it was removed`,
  };
}

// Runs the type-check canary across up to 3 sampled files in distinct directories. Every mutated
// file is restored unconditionally in `finally`; any single uncovered file fails the canary so
// partial `include` globs are caught.
export async function runTypeCanary(
  sites: readonly CanarySite[],
  commands: readonly CanaryCommand[],
  root: string,
  exec: CanaryExec,
  opts: CanaryRunOptions = {},
): Promise<CanaryRunResult> {
  if (sites.length === 0) {
    return {
      kind: "typecheck",
      status: "exempt",
      file: null,
      files: [],
      exempt: true,
      summary: `no type error was planted: no ${TYPE_CANARIES.map((c) => c.label).join(" or ")} file was available, so its type-check counts on its exit code alone`,
    };
  }
  if (commands.length === 0) {
    return {
      kind: "typecheck",
      status: "not_run",
      file: sites[0].file,
      files: sites.map((s) => s.file),
      line: sites[0].line,
      summary: "no type-check command was provided to verify with a type canary",
    };
  }
  const write = opts.write ?? writeStampedCanary;
  const primary = commands[0];
  const checkedFiles: string[] = [];
  const catchingCommands = new Map<string, CanaryCommand>();

  for (const site of sites) {
    const filePath = join(root, site.file);
    const original = readText(filePath);
    const caught: CanaryCommand[] = [];
    let stalled: string | null = null;
    write(filePath, withCanary(original, site.line));
    try {
      for (const c of commands) {
        const out = await exec(c.command, c.cwd, c.timeoutSec, c.env ? { env: c.env } : undefined);
        opts.onCharge?.(out.durationMs);
        if (out.timedOut) {
          stalled = `\`${c.command}\` timed out with the planted type error`;
          break;
        }
        if (out.exitCode !== 0) caught.push(c);
      }
    } finally {
      write(filePath, original);
    }
    checkedFiles.push(site.file);
    if (stalled) {
      return {
        kind: "typecheck",
        status: "not_run",
        file: site.file,
        files: checkedFiles,
        line: site.line,
        command: primary.command,
        cwd: primary.cwd,
        summary: `the type-check with a type error planted in ${site.file} didn't finish: ${stalled}`,
      };
    }
    if (caught.length === 0) {
      return {
        kind: "typecheck",
        status: "fail",
        file: site.file,
        files: checkedFiles,
        line: site.line,
        command: primary.command,
        cwd: primary.cwd,
        exitCode: 0,
        summary: `the type-check (\`${primary.command}\`) passed with a type error planted in ${site.file} (\`${site.line}\`), so it doesn't check that file`,
      };
    }
    for (const c of caught) catchingCommands.set(`${c.cwd}\0${c.command}`, c);
  }

  for (const c of catchingCommands.values()) {
    const again = await exec(c.command, c.cwd, c.timeoutSec, c.env ? { env: c.env } : undefined);
    opts.onCharge?.(again.durationMs);
    if (again.exitCode !== 0 || again.timedOut) {
      return {
        kind: "typecheck",
        status: "not_run",
        file: sites[0].file,
        files: checkedFiles,
        line: sites[0].line,
        command: c.command,
        cwd: c.cwd,
        summary: `the type-check failed with a type error planted in ${checkedFiles.join(", ")}, but didn't pass again once removed, so the failure can't be pinned on it`,
      };
    }
  }

  const firstCatch = [...catchingCommands.values()][0] ?? primary;
  const where = checkedFiles.length === 1 ? `${checkedFiles[0]} (\`${sites[0].line}\`)` : `${checkedFiles.length} files across distinct directories (${checkedFiles.join(", ")})`;
  return {
    kind: "typecheck",
    status: "pass",
    file: sites[0].file,
    files: checkedFiles,
    line: sites[0].line,
    command: firstCatch.command,
    cwd: firstCatch.cwd,
    summary: `the type-check (\`${firstCatch.command}\`) failed on a type error planted in ${where} and passed again once it was removed`,
  };
}
