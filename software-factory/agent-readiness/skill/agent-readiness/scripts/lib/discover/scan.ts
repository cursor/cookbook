import { existsSync, readdirSync } from "node:fs";
import type { Dirent } from "node:fs";
import { join } from "node:path";

// Large-repo file scan cap and streaming traversal. Lifts the legacy 50k cap cleanly while keeping
// memory bounded and surfacing explicit telemetry whenever a repo exceeds the configured bound.
export const MAX_FILES_ENV = "SA_READINESS_MAX_FILES";
export const DEFAULT_MAX_FILES = 500_000;

const SKIP_DIRS = new Set([".git", "node_modules", ".agent-readiness", ".venv", "venv", "__pycache__", "dist", "build", "coverage"]);
const OUTPUT_DIRS = new Set(["dist", "build"]);

export interface ScanTreeOptions {
  maxFiles?: number;
  scope?: string | null;
  scopes?: readonly string[] | null;
  outputDirs?: boolean;
  includeHidden?: boolean;
  submodules?: readonly string[];
  // Skip nested directories that carry their own `.git` file/directory (git submodules or nested checkouts).
  excludeNestedGit?: boolean;
  // Soft bound on extra entries counted after maxFiles is reached so telemetry stays fast on huge trees.
  maxCountPastCap?: number;
}

export interface ScanTreeResult {
  files: string[];
  totalSeen: number;
  // True when totalSeen hit the counting bound past maxFiles and even more files may exist.
  countTruncated: boolean;
  capped: boolean;
  fileCap: number | null;
  cut: string[];
  submodulesSkipped: string[];
  scope: string | null;
  scopes?: string[];
  durationMs: number;
}

export function resolveMaxFiles(explicit?: number): number {
  if (explicit !== undefined) {
    if (!Number.isInteger(explicit) || explicit <= 0) {
      throw new Error(`--max-files must be a positive integer; got ${explicit}`);
    }
    return explicit;
  }
  const raw = process.env[MAX_FILES_ENV];
  if (raw !== undefined && raw.trim() !== "") {
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_FILES;
}

function normSubPath(p: string): string {
  const cleaned = p.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  return cleaned === "" ? "." : cleaned;
}

function resolveScanScopes(opts: Pick<ScanTreeOptions, "scope" | "scopes">): string[] {
  const raw = opts.scopes?.length ? [...opts.scopes] : opts.scope ? [opts.scope] : [];
  const unique: string[] = [];
  for (const r of raw) {
    const norm = normSubPath(r);
    if (norm === ".") return [];
    if (!unique.includes(norm)) unique.push(norm);
  }
  return unique.filter((p) => !unique.some((other) => other !== p && p.startsWith(`${other}/`)));
}

function compareSegments(a: string, b: string): number {
  let ia = 0;
  let ib = 0;
  while (ia < a.length && ib < b.length) {
    const na = a.indexOf("/", ia);
    const nb = b.indexOf("/", ib);
    const ea = na < 0 ? a.length : na;
    const eb = nb < 0 ? b.length : nb;
    const sa = a.slice(ia, ea);
    const sb = b.slice(ib, eb);
    if (sa !== sb) return sa < sb ? -1 : 1;
    if (na < 0 || nb < 0) return na < 0 ? (nb < 0 ? 0 : -1) : 1;
    ia = na + 1;
    ib = nb + 1;
  }
  return a.length - b.length;
}

// Shallowest-first (BFS) streaming file generator using Dirent entries (no per-file statSync and no
// symlink directory loops). Yields repo-relative POSIX file paths, skipping declared git submodules
// and nested `.git` repositories cleanly.
export function* streamTreeFiles(
  root: string,
  opts: ScanTreeOptions = {},
  state?: { cut: Set<string>; submodulesSkipped: Set<string> },
): Generator<string> {
  const activeScopes = resolveScanScopes(opts);
  const submoduleSet = new Set((opts.submodules ?? []).map(normSubPath).filter((s) => s !== "."));
  const excludeNestedGit = opts.excludeNestedGit ?? true;
  const includeHidden = opts.includeHidden ?? true;
  const outputDirs = opts.outputDirs ?? true;
  const queue: string[] = activeScopes.length > 0 ? [...activeScopes] : [""];

  for (let q = 0; q < queue.length; q++) {
    const rel = queue[q];
    const dirPath = rel ? join(root, rel) : root;
    let entries: Dirent[];
    try {
      entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    } catch {
      continue;
    }

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const name = entry.name;
      if (SKIP_DIRS.has(name) && !(outputDirs && OUTPUT_DIRS.has(name))) continue;
      if (!includeHidden && name.startsWith(".")) continue;
      const child = rel ? `${rel}/${name}` : name;

      if (entry.isDirectory()) {
        if (submoduleSet.has(child)) {
          state?.submodulesSkipped.add(child);
          continue;
        }
        if (excludeNestedGit && existsSync(join(root, child, ".git"))) {
          state?.submodulesSkipped.add(child);
          continue;
        }
        queue.push(child);
      } else if (entry.isFile()) {
        yield child;
      }
    }
  }
}

function topFolderForCut(rel: string, scopes: readonly string[]): string {
  for (const scope of scopes) {
    if (rel.startsWith(`${scope}/`)) {
      const inside = rel.slice(scope.length + 1);
      const slash = inside.indexOf("/");
      return slash >= 0 ? `${scope}/${inside.slice(0, slash)}` : scope;
    }
  }
  const slash = rel.indexOf("/");
  return slash >= 0 ? rel.slice(0, slash) : rel;
}

// Streams files up to `maxFiles` without silently dropping entries or buffering unbounded arrays.
// When more files exist past `maxFiles`, records explicit telemetry (`totalSeen`, `capped`,
// `fileCap`, `cut`, `submodulesSkipped`) so callers can log and disclose partial coverage honestly.
export function scanTreeFiles(root: string, opts: ScanTreeOptions = {}): ScanTreeResult {
  const startedAt = Date.now();
  const maxFiles = opts.maxFiles ?? resolveMaxFiles();
  const activeScopes = resolveScanScopes(opts);
  const maxCountPastCap = opts.maxCountPastCap ?? Math.max(50_000, maxFiles);
  const cut = new Set<string>();
  const submodulesSkipped = new Set<string>();
  const files: string[] = [];
  let totalSeen = 0;
  let pastCap = 0;
  let countTruncated = false;

  for (const rel of streamTreeFiles(root, { ...opts, scope: activeScopes[0] ?? null, scopes: activeScopes }, { cut, submodulesSkipped })) {
    totalSeen++;
    if (files.length < maxFiles) {
      files.push(rel);
    } else {
      const folder = topFolderForCut(rel, activeScopes);
      if (folder && rel.includes("/")) cut.add(folder);
      pastCap++;
      if (pastCap >= maxCountPastCap) {
        countTruncated = true;
        break;
      }
    }
  }

  files.sort(compareSegments);
  const capped = totalSeen > maxFiles;
  return {
    files,
    totalSeen,
    countTruncated,
    capped,
    fileCap: capped ? maxFiles : null,
    cut: [...cut].sort(),
    submodulesSkipped: [...submodulesSkipped].sort(),
    scope: activeScopes[0] ?? null,
    ...(activeScopes.length > 0 ? { scopes: activeScopes } : {}),
    durationMs: Date.now() - startedAt,
  };
}

export function formatScanTelemetry(result: ScanTreeResult): string {
  const n = (x: number) => x.toLocaleString("en-US");
  const parts: string[] = [];
  const scopeDisplay = result.scopes?.length ? result.scopes.join(", ") : result.scope;
  const scopeLabel = scopeDisplay ? ` under ${scopeDisplay}` : "";
  if (result.capped && result.fileCap !== null) {
    const seen = result.countTruncated ? `${n(result.totalSeen)}+` : n(result.totalSeen);
    parts.push(`scanned ${n(result.files.length)} of ${seen} files${scopeLabel} (capped at ${n(result.fileCap)})`);
    if (result.cut.length > 0) {
      const shown = result.cut.slice(0, 8).join(", ");
      parts.push(`cut folders: ${shown}${result.cut.length > 8 ? ` and ${result.cut.length - 8} more` : ""}`);
    }
  } else {
    parts.push(`scanned ${n(result.files.length)} files${scopeLabel}`);
  }
  if (result.submodulesSkipped.length > 0) {
    parts.push(`skipped ${result.submodulesSkipped.length} git ${result.submodulesSkipped.length === 1 ? "submodule" : "submodules"} (${result.submodulesSkipped.slice(0, 5).join(", ")}${result.submodulesSkipped.length > 5 ? `, +${result.submodulesSkipped.length - 5} more` : ""})`);
  }
  return parts.join("; ");
}
