import { lstatSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { dockerAvailable } from "./container.ts";
import { SKIP_SEGMENT } from "./discover/inventory.ts";
import { UNAMBIGUOUS_SATELLITE_SEGMENT } from "./profile.ts";
import { classifyMachine } from "./proofenv.ts";
import { budgetFloors } from "./replay.ts";
import type { Rubric } from "./rubric.ts";
import { capCutFolders } from "./scope.ts";
import { NOT_SUPPORTED } from "./support.ts";
import type { Audit } from "./types.ts";
import { git, windowStart } from "./util.ts";
import { repoName } from "./workspace.ts";

export const PROBE_SCHEMA = "agent-readiness/probe@1";

export type ProbeRecommendation = "full_repo" | "recommend_scope" | "env_setup_likely" | "unsupported_majority" | "unknown";

export interface ScopeCandidate {
  path: string;
  changeShare: number;
  manifests: number;
  stacks: string[];
  supported: boolean;
}

export interface ProbeEnvSignals {
  hasEnvironmentJson: boolean;
  hasDockerfile: boolean;
  hasCompose: boolean;
  nativeDepHints: string[];
  privateRegistryHints: string[];
  bazel: boolean;
  unsupportedStacks: string[];
  agentPrHistory: string | null;
  machine: {
    verdict: "detected" | "unclear" | "host";
    kind: string | null;
    label: string | null;
    dockerAvailable: boolean;
  };
}

export interface ProbeReport {
  schema: typeof PROBE_SCHEMA;
  repo: {
    name: string;
    commit: string | null;
    trackedFiles: number;
    gitObjectsMb: number;
    shallow: boolean;
    submodules: number;
    lfsPointers: boolean;
    dirtyTree: boolean;
  };
  recommendation: ProbeRecommendation;
  reasons: string[];
  scopeCandidates: ScopeCandidate[];
  envSignals: ProbeEnvSignals;
  durationMs: number;
}

export interface ProbeOptions {
  checkDocker?: boolean;
  maxLogCommits?: number;
  deadlineMs?: number;
  fileListTimeoutMs?: number;
}

export type ScanAdvisoryAction = "reinit_scope" | "narrow_component";

export interface ScanAdvisory {
  action: ScanAdvisoryAction;
  reasons: string[];
  suggestedScopes: string[];
  suggestedComponents: string[];
  budgetMinutes: {
    estimatedTotal: number;
    totalLimit: number;
    componentLimit: number;
  };
}

const SCOPE_FILE_THRESHOLD = 50_000;
const SCOPE_MANIFEST_THRESHOLD = 10;
const SCOPE_GIT_OBJECTS_MB_THRESHOLD = 1024;
const LARGE_TREE_FILE_THRESHOLD = 10_000;
const DEFAULT_TOTAL_BUDGET_MINUTES = 60;
const COMPACT_COMPONENT_ESTIMATE_MINUTES = 5;
const STANDARD_COMPONENT_ESTIMATE_MINUTES = 15;
const UNSUPPORTED_SIBLING_RATIO = 0.25;
const UNSUPPORTED_MAJORITY_RATIO = 0.7;
const DEFAULT_PROBE_DEADLINE_MS = 12_000;
const DEFAULT_FILE_LIST_TIMEOUT_MS = 10_000;
const ACTIVITY_WINDOW_DAYS = 90;

const MONOREPO_CONTAINERS = new Set([
  "apps",
  "services",
  "packages",
  "libs",
  "modules",
  "crates",
  "cmd",
  "backend",
  "frontend",
  "clients",
  "workers",
  "tools",
  "projects",
  "src",
]);

const WORKSPACE_ROOT_FILES = new Set([
  "pnpm-workspace.yaml",
  "turbo.json",
  "nx.json",
  "lerna.json",
  "go.work",
]);

const PRIVATE_REGISTRY_FILES = new Set([
  ".npmrc",
  ".yarnrc.yml",
  "pip.conf",
  "uv.toml",
  "nuget.config",
  "settings.xml",
]);

// Auxiliary CI job keys whose package installs (such as lcov for coverage upload or graphviz for docs)
// do not indicate a native build or test dependency for running the repository's tests.
const AUXILIARY_CI_JOB_RE =
  /^(?:coverage|codecov|coveralls|docs?|documentation|publish|release|deploy|pages|lint|format|spellcheck|label|triage|stale|notify|scorecard|codeql)(?:[-_].*)?$/i;

// Helper-only packages that are used for reporting, downloads, linting, or CI plumbing rather than
// native build/test dependencies of the application code.
const BENIGN_HELPER_PACKAGES = new Set([
  "lcov",
  "jq",
  "yq",
  "curl",
  "wget",
  "ca-certificates",
  "git",
  "gh",
  "graphviz",
  "shellcheck",
  "unzip",
  "zip",
  "tar",
  "gzip",
  "gnupg",
  "rsync",
  "openssh-client",
  "tree",
  "bc",
  "procps",
  "file",
  "lsb-release",
  "software-properties-common",
  "apt-transport-https",
  "sudo",
  "socat",
  "netcat",
  "netcat-openbsd",
]);

const INSTALL_CMD_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: "apt-get install", re: /\bapt-get\s+(?:-[a-z]+\s+)*install\b([^\n;&|]*)/gi },
  { label: "apk add", re: /\bapk\s+add\b([^\n;&|]*)/gi },
  { label: "brew install", re: /\bbrew\s+install\b([^\n;&|]*)/gi },
  { label: "yum/dnf install", re: /\b(?:yum|dnf)\s+(?:-[a-z]+\s+)*install\b([^\n;&|]*)/gi },
];

const DIRECT_NATIVE_PATTERNS: readonly { label: string; re: RegExp }[] = [
  { label: "playwright install-deps", re: /\bplaywright\s+install-deps\b/i },
  { label: "native OS packages", re: /\b(?:libpq-dev|libssl-dev|libffi-dev|build-essential|ffmpeg|imagemagick|chromium|google-chrome)\b/i },
];

const PRIVATE_REGISTRY_PATTERNS: readonly RegExp[] = [
  /_authToken\s*=/i,
  /npmAuthToken\s*:/i,
  /npmRegistryServer\s*:\s*["']?https?:\/\/(?!(?:registry\.npmjs\.org|registry\.yarnpkg\.com)\b)/i,
  /registry\s*=\s*https?:\/\/(?!(?:registry\.npmjs\.org|registry\.yarnpkg\.com)\b)/i,
  /extra-index-url\s*[=:]/i,
  /index-url\s*[=:]\s*["']?https?:\/\/(?!pypi\.org\b)/i,
  /packageSourceCredentials/i,
  /<servers>/i,
];

interface ManifestHit {
  dir: string;
  file: string;
  stack: string;
  supported: boolean;
}

// Run git strictly read-only without taking .git/index.lock or refreshing .git/index mtime.
function probeGit(args: string[], repo: string, timeoutMs: number) {
  return git(["--no-optional-locks", ...args], repo, Math.max(100, timeoutMs));
}

// Signs that agents already open PRs here: agent branch names in merges, or agent co-author trailers.
export function agentHistory(repo: string, timeoutMs: number = 15_000): string | null {
  const r = probeGit(["log", `--since=${windowStart(ACTIVITY_WINDOW_DAYS)}`, "--format=%s%n%b", "-n", "500"], repo, timeoutMs);
  if (!r.ok) return null;
  const text = r.stdout;
  const branches = text.match(/\b(cursor|codex|claude|copilot|devin)\/[\w./-]+/gi) ?? [];
  const trailers = text.match(/^Co-authored-by: .*(Cursor|Codex|Claude|Copilot|Devin)/gim) ?? [];
  if (branches.length + trailers.length === 0) return null;
  return [
    branches.length ? `${branches.length} agent branch ${branches.length === 1 ? "merge" : "merges"}` : "",
    trailers.length ? `${trailers.length} agent co-author ${trailers.length === 1 ? "trailer" : "trailers"}` : "",
  ]
    .filter(Boolean)
    .join(" and ");
}

function isSkippedDir(dir: string, skipSatellites = true): boolean {
  if (dir === "." || dir === "") return false;
  return dir.split("/").some(
    (seg) => seg === ".agent-readiness" || SKIP_SEGMENT.test(seg) || (skipSatellites && UNAMBIGUOUS_SATELLITE_SEGMENT.test(seg)),
  );
}

// Strictly refuse symlinks so tracked symlinks cannot read files outside the repository.
function isRegularFile(fullPath: string): boolean {
  try {
    const st = lstatSync(fullPath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function readSmallFile(fullPath: string, maxBytes = 65_536): string | null {
  try {
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    return readFileSync(fullPath, "utf8");
  } catch {
    return null;
  }
}

function parseGitObjectsMb(repo: string, timeoutMs: number): number {
  const r = probeGit(["count-objects", "-v"], repo, timeoutMs);
  if (!r.ok) return 0;
  let totalKb = 0;
  for (const line of r.stdout.split("\n")) {
    const m = /^(?:size|size-pack):\s*(\d+)\s*$/.exec(line.trim());
    if (m) totalKb += Number(m[1]);
  }
  return Math.round(totalKb / 1024);
}

// A clone created with `--shallow-since="100 days ago"` keeps `.git/shallow` present even though its
// reachable history already covers the full 90-day window. Only treat the clone as truncating 90-day
// activity when at least one shallow graft boundary commit falls inside the 90-day window.
function shallowTruncatesActivity(repo: string, remainingMs: () => number): boolean {
  const isShallow = probeGit(["rev-parse", "--is-shallow-repository"], repo, Math.min(1000, remainingMs())).stdout.trim() === "true";
  if (!isShallow) return false;

  const pathRes = probeGit(["rev-parse", "--git-path", "shallow"], repo, Math.min(800, remainingMs()));
  const shallowFile = pathRes.ok && pathRes.stdout.trim() ? resolve(repo, pathRes.stdout.trim()) : null;
  if (!shallowFile) return true;

  const text = readSmallFile(shallowFile, 262_144);
  if (!text) return true;
  const shas = [...new Set(text.split(/\s+/).filter((s) => /^[0-9a-f]{40,64}$/i.test(s)))].slice(0, 32);
  if (shas.length === 0) return true;

  const showRes = probeGit(["show", "-s", "--format=%ct", ...shas], repo, Math.min(1000, remainingMs()));
  if (!showRes.ok) return true;

  const cutoffSec = Math.floor(Date.parse(windowStart(ACTIVITY_WINDOW_DAYS)) / 1000);
  const timestamps = showRes.stdout
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (timestamps.length === 0) return true;

  // If every shallow graft boundary is older than the 90-day cutoff, 90-day history is complete.
  return timestamps.some((ts) => ts > cutoffSec);
}

function listTrackedFiles(
  repo: string,
  commit: string | null,
  timeoutMs: number,
  remainingMs: () => number,
): { ok: boolean; files: string[]; error?: string } {
  const lsFiles = probeGit(["-c", "core.quotePath=false", "ls-files", "-z"], repo, Math.min(timeoutMs, remainingMs()));
  if (lsFiles.ok) {
    const files = lsFiles.stdout.split("\0").filter(Boolean);
    if (files.length > 0 || commit === null) {
      return { ok: true, files };
    }
    const left = remainingMs();
    if (left <= 150) {
      return { ok: false, files: [], error: "probe deadline expired before git ls-tree fallback" };
    }
    const tree = probeGit(["-c", "core.quotePath=false", "ls-tree", "-r", "-z", "--name-only", "HEAD"], repo, Math.min(timeoutMs, left));
    if (tree.ok) {
      return { ok: true, files: tree.stdout.split("\0").filter(Boolean) };
    }
    return { ok: false, files: [], error: tree.stderr.trim() || "git ls-tree failed or timed out" };
  }
  if (commit !== null) {
    const left = remainingMs();
    if (left <= 150) {
      return { ok: false, files: [], error: lsFiles.stderr.trim() || "git ls-files timed out before overall deadline" };
    }
    const tree = probeGit(["-c", "core.quotePath=false", "ls-tree", "-r", "-z", "--name-only", "HEAD"], repo, Math.min(timeoutMs, left));
    if (tree.ok) {
      return { ok: true, files: tree.stdout.split("\0").filter(Boolean) };
    }
    return { ok: false, files: [], error: lsFiles.stderr.trim() || tree.stderr.trim() || "git ls-files and ls-tree failed or timed out" };
  }
  return { ok: false, files: [], error: lsFiles.stderr.trim() || "git ls-files failed or timed out" };
}

function classifyManifests(files: string[]): {
  hits: ManifestHit[];
  bazel: boolean;
  workspaceRoots: string[];
  unsupportedStacks: string[];
} {
  const byDir = new Map<string, Set<string>>();
  let bazel = false;
  const workspaceRoots: string[] = [];
  const xcodeDirs = new Set<string>();
  const terraformDirs = new Set<string>();

  for (const f of files) {
    const segments = f.split("/");
    const xcodeIdx = segments.findIndex((s) => /\.(?:xcodeproj|xcworkspace)$/.test(s));
    if (xcodeIdx >= 0) {
      const dir = xcodeIdx === 0 ? "." : segments.slice(0, xcodeIdx).join("/");
      if (!isSkippedDir(dir)) xcodeDirs.add(dir);
      continue;
    }
    const dir = dirname(f);
    if (isSkippedDir(dir)) continue;
    const base = basename(f);
    if (base === "WORKSPACE" || base === "WORKSPACE.bazel" || base === "MODULE.bazel" || base === "BUILD.bazel") {
      bazel = true;
    }
    if (dir === "." && WORKSPACE_ROOT_FILES.has(base)) {
      workspaceRoots.push(base);
    }
    if (base.endsWith(".tf")) {
      terraformDirs.add(dir);
    }
    let set = byDir.get(dir);
    if (!set) {
      set = new Set<string>();
      byDir.set(dir, set);
    }
    set.add(base);
  }

  const hits: ManifestHit[] = [];
  const unsupportedSummary = new Map<string, Set<string>>();
  const recordUnsupported = (stack: string, dir: string) => {
    let dirs = unsupportedSummary.get(stack);
    if (!dirs) {
      dirs = new Set<string>();
      unsupportedSummary.set(stack, dirs);
    }
    dirs.add(dir);
  };

  const rootHasTsConfig = byDir.get(".")?.has("tsconfig.json") ?? false;

  for (const [dir, names] of byDir) {
    const rel = (n: string) => (dir === "." ? n : `${dir}/${n}`);
    const hasAndroid =
      names.has("AndroidManifest.xml") ||
      ([...names].some((n) => n === "build.gradle" || n === "build.gradle.kts") &&
        [...byDir.keys()].some((d) => (d === dir || d.startsWith(`${dir}/`)) && byDir.get(d)?.has("AndroidManifest.xml")));
    if (names.has("package.json")) {
      const stack = names.has("tsconfig.json") || rootHasTsConfig ? "ts" : "js";
      hits.push({ dir, file: rel("package.json"), stack, supported: true });
      continue;
    }
    if (names.has("pyproject.toml")) {
      hits.push({ dir, file: rel("pyproject.toml"), stack: "py", supported: true });
      continue;
    }
    if (names.has("setup.py")) {
      hits.push({ dir, file: rel("setup.py"), stack: "py", supported: true });
      continue;
    }
    if (names.has("requirements.txt") && [...names].some((n) => n.endsWith(".py"))) {
      hits.push({ dir, file: rel("requirements.txt"), stack: "py", supported: true });
      continue;
    }
    if (names.has("go.mod")) {
      hits.push({ dir, file: rel("go.mod"), stack: "go", supported: true });
      continue;
    }
    if (names.has("Cargo.toml")) {
      hits.push({ dir, file: rel("Cargo.toml"), stack: "rust", supported: true });
      continue;
    }
    if (names.has("pom.xml")) {
      hits.push({ dir, file: rel("pom.xml"), stack: "jvm", supported: true });
      continue;
    }
    if (names.has("build.gradle") || names.has("build.gradle.kts")) {
      const gf = names.has("build.gradle.kts") ? "build.gradle.kts" : "build.gradle";
      if (hasAndroid) {
        hits.push({ dir, file: rel(gf), stack: "android", supported: false });
        recordUnsupported("android", dir);
      } else {
        hits.push({ dir, file: rel(gf), stack: "jvm", supported: true });
      }
      continue;
    }
    const dotnet = [...names].find((n) => /\.(?:csproj|fsproj|vbproj|sln)$/.test(n));
    if (dotnet) {
      hits.push({ dir, file: rel(dotnet), stack: "dotnet", supported: true });
      continue;
    }
    if (names.has("Gemfile")) {
      hits.push({ dir, file: rel("Gemfile"), stack: "ruby", supported: true });
      continue;
    }
    if (names.has("composer.json")) {
      hits.push({ dir, file: rel("composer.json"), stack: "php", supported: true });
      continue;
    }
    if (names.has("Package.swift")) {
      hits.push({ dir, file: rel("Package.swift"), stack: "swift", supported: false });
      recordUnsupported("swift", dir);
      continue;
    }
    if (names.has("pubspec.yaml")) {
      hits.push({ dir, file: rel("pubspec.yaml"), stack: "dart", supported: false });
      recordUnsupported("dart", dir);
      continue;
    }
    if (names.has("mix.exs")) {
      hits.push({ dir, file: rel("mix.exs"), stack: "elixir", supported: false });
      recordUnsupported("elixir", dir);
      continue;
    }
    if (names.has("CMakeLists.txt") || names.has("meson.build")) {
      const cf = names.has("CMakeLists.txt") ? "CMakeLists.txt" : "meson.build";
      hits.push({ dir, file: rel(cf), stack: "c/c++", supported: false });
      recordUnsupported("c/c++", dir);
      continue;
    }
    if (names.has("AndroidManifest.xml")) {
      hits.push({ dir, file: rel("AndroidManifest.xml"), stack: "android", supported: false });
      recordUnsupported("android", dir);
      continue;
    }
  }

  for (const dir of xcodeDirs) {
    if (!hits.some((h) => h.dir === dir)) {
      hits.push({ dir, file: dir === "." ? "Xcode project" : `${dir}/Xcode project`, stack: "swift", supported: false });
    }
    recordUnsupported("swift", dir);
  }
  for (const dir of terraformDirs) {
    if (!hits.some((h) => h.dir === dir)) {
      hits.push({ dir, file: dir === "." ? "*.tf" : `${dir}/*.tf`, stack: "terraform", supported: false });
    }
    recordUnsupported("terraform", dir);
  }

  const unsupportedStacks: string[] = [];
  if (bazel) unsupportedStacks.push("bazel");
  for (const [st, dirs] of [...unsupportedSummary.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const sample = [...dirs].sort().slice(0, 2).map((d) => (d === "." ? "." : `${d}/`)).join(", ");
    unsupportedStacks.push(`${st} (${sample})`);
  }

  return { hits, bazel, workspaceRoots, unsupportedStacks };
}

function topLevelOf(dir: string): string {
  if (dir === "." || dir === "") return ".";
  return dir.split("/")[0];
}

// Collapse unsupported manifest hits to one per (stack, top-level folder) so dozens of nested
// Terraform modules under infra/ do not skew a supported application into unsupported_majority.
function collapseUnsupportedHits(hits: ManifestHit[]): ManifestHit[] {
  const seen = new Set<string>();
  const out: ManifestHit[] = [];
  for (const h of hits) {
    if (h.supported) continue;
    const key = `${h.stack}:${topLevelOf(h.dir)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h);
  }
  return out;
}

function candidateBucketFor(file: string, manifestDirs: string[]): string | null {
  if (file.startsWith(".agent-readiness/") || file.startsWith(".git/")) return null;
  for (const dir of manifestDirs) {
    if (file === dir || file.startsWith(`${dir}/`)) return dir;
  }
  return null;
}

// Expand any top-level directory that is a known monorepo container (including `src`) OR contains
// multiple distinct child manifest directories one level deeper so each package is individually selectable.
function expandedTopLevelDirs(hits: ManifestHit[]): Set<string> {
  const childByTop = new Map<string, Set<string>>();
  for (const h of hits) {
    if (h.dir === "." || !h.supported) continue;
    const parts = h.dir.split("/");
    if (parts.length < 2) continue;
    let children = childByTop.get(parts[0]);
    if (!children) {
      children = new Set<string>();
      childByTop.set(parts[0], children);
    }
    children.add(parts[1]);
  }
  const expanded = new Set<string>(MONOREPO_CONTAINERS);
  for (const [top, children] of childByTop) {
    if (children.size >= 2) expanded.add(top);
  }
  return expanded;
}

function groupKey(dir: string, expandedTops: Set<string>): string {
  const parts = dir.split("/");
  if (parts.length >= 2 && expandedTops.has(parts[0])) return `${parts[0]}/${parts[1]}`;
  return parts[0];
}

function collectActivityAndCandidates(
  repo: string,
  hits: ManifestHit[],
  shallow: boolean,
  maxLogCommits: number,
  timeoutMs: number,
): { scopeCandidates: ScopeCandidate[]; unsupportedChangeShare: number | null; totalActiveTouches: number } {
  const nonRootDirs = [...new Set(hits.filter((h) => h.dir !== ".").map((h) => h.dir))].sort((a, b) => b.length - a.length);
  const allManifestDirs = [...new Set(hits.map((h) => h.dir))].sort((a, b) => b.length - a.length);
  const hitByDir = new Map<string, ManifestHit>();
  for (const h of hits) {
    if (!hitByDir.has(h.dir)) hitByDir.set(h.dir, h);
  }

  const expandedTops = expandedTopLevelDirs(hits);
  const touches = new Map<string, number>();
  let totalBucketTouches = 0;
  let totalActiveTouches = 0;
  let unsupportedActiveTouches = 0;

  if (!shallow) {
    const logRes = probeGit(
      ["-c", "core.quotePath=false", "log", `--since=${windowStart(ACTIVITY_WINDOW_DAYS)}`, "-n", String(maxLogCommits), "--no-merges", "--name-only", "-z", "--format="],
      repo,
      timeoutMs,
    );
    if (logRes.ok && logRes.stdout) {
      for (const raw of logRes.stdout.split("\0")) {
        const f = raw.replace(/^\r?\n+/, "").trim();
        if (!f || f.startsWith(".agent-readiness/") || f.startsWith(".git/")) continue;
        // Track active file touches across supported vs unsupported manifests (including root).
        let ownerDir: string | null = null;
        for (const dir of allManifestDirs) {
          if (dir === "." || f === dir || f.startsWith(`${dir}/`)) {
            ownerDir = dir;
            break;
          }
        }
        if (ownerDir !== null) {
          totalActiveTouches++;
          const hit = hitByDir.get(ownerDir);
          if (hit && !hit.supported) unsupportedActiveTouches++;
        }
        const bucket = candidateBucketFor(f, nonRootDirs);
        if (!bucket) continue;
        touches.set(bucket, (touches.get(bucket) ?? 0) + 1);
        totalBucketTouches++;
      }
    }
  }

  const grouped = new Map<string, { touches: number; manifests: number; stacks: Set<string>; supportedCount: number; totalCount: number }>();

  for (const h of hits) {
    if (h.dir === ".") continue;
    const key = groupKey(h.dir, expandedTops);
    const entry = grouped.get(key) ?? { touches: 0, manifests: 0, stacks: new Set<string>(), supportedCount: 0, totalCount: 0 };
    entry.manifests++;
    entry.stacks.add(h.stack);
    entry.totalCount++;
    if (h.supported) entry.supportedCount++;
    grouped.set(key, entry);
  }

  for (const [bucket, count] of touches) {
    const key = groupKey(bucket, expandedTops);
    const entry = grouped.get(key);
    if (entry) entry.touches += count;
  }

  // N12: Include root-owned touches in the denominator when a root manifest exists so root-plus-workspaces
  // repos do not overstate sub-folder change shares.
  const shareDenominator = Math.max(totalActiveTouches, totalBucketTouches);

  const scopeCandidates = [...grouped.entries()]
    .filter(([, info]) => info.manifests >= 1)
    .map(([path, info]) => ({
      path,
      changeShare: !shallow && shareDenominator > 0 ? Math.round((info.touches / shareDenominator) * 1000) / 1000 : 0,
      manifests: info.manifests,
      stacks: [...info.stacks].sort(),
      supported: info.supportedCount > 0,
    }))
    .sort((a, b) =>
      shallow
        ? Number(b.supported) - Number(a.supported) || b.manifests - a.manifests || a.path.localeCompare(b.path)
        : Number(b.supported) - Number(a.supported) || b.changeShare - a.changeShare || b.manifests - a.manifests || a.path.localeCompare(b.path),
    )
    .slice(0, 5);

  const unsupportedChangeShare = !shallow && totalActiveTouches > 0 ? unsupportedActiveTouches / totalActiveTouches : null;
  return { scopeCandidates, unsupportedChangeShare, totalActiveTouches };
}

// Strip auxiliary GitHub Actions jobs (coverage, docs, publish, release, lint, etc.) so helper tool
// installs like `apt-get install lcov` in post-test coverage upload jobs do not trigger env_setup_likely.
function stripAuxiliaryWorkflowJobs(content: string): string {
  const lines = content.split("\n");
  const out: string[] = [];
  let inJobs = false;
  let skippingJob = false;
  let jobIndent = -1;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!inJobs) {
      out.push(line);
      if (/^jobs\s*:\s*(?:#.*)?$/.test(trimmed)) inJobs = true;
      continue;
    }
    if (trimmed === "" || trimmed.startsWith("#")) {
      if (!skippingJob) out.push(line);
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent === 0) {
      inJobs = false;
      skippingJob = false;
      out.push(line);
      continue;
    }
    const keyMatch = /^([A-Za-z0-9_-]+)\s*:\s*(?:#.*)?$/.exec(trimmed);
    if (keyMatch && (jobIndent < 0 || indent === jobIndent)) {
      jobIndent = indent;
      skippingJob = AUXILIARY_CI_JOB_RE.test(keyMatch[1]);
    }
    if (!skippingJob) out.push(line);
  }
  return out.join("\n");
}

function hasNonBenignPackageInstall(text: string): string | null {
  for (const pat of DIRECT_NATIVE_PATTERNS) {
    if (pat.re.test(text)) return pat.label;
  }
  for (const pat of INSTALL_CMD_PATTERNS) {
    pat.re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pat.re.exec(text)) !== null) {
      const argText = (m[1] ?? "").replace(/\\$/, "").trim();
      const tokens = argText
        .split(/\s+/)
        .map((t) => t.replace(/^["']|["']$/g, ""))
        .filter((t) => t && !t.startsWith("-") && !t.includes("=") && !t.startsWith("$"));
      // If packages are listed and every single one is a benign helper (like lcov, jq, curl), skip.
      if (tokens.length > 0 && tokens.every((pkg) => BENIGN_HELPER_PACKAGES.has(pkg.toLowerCase()))) {
        continue;
      }
      return pat.label;
    }
  }
  return null;
}

function estimateComponentBudgetMinutes(stack: string, trackedFiles: number, standardMinutes: number): number {
  if (stack === "jvm" || stack === "dotnet") return 45;
  if (stack === "rust") return 30;
  return trackedFiles > LARGE_TREE_FILE_THRESHOLD ? standardMinutes : Math.min(standardMinutes, COMPACT_COMPONENT_ESTIMATE_MINUTES);
}

function collectEnvSignals(
  repo: string,
  files: string[],
  bazel: boolean,
  unsupportedStacks: string[],
  checkDocker: boolean,
  remainingMs: () => number,
): ProbeEnvSignals {
  const hasEnvironmentJson = isRegularFile(join(repo, ".cursor", "environment.json"));
  const dockerfiles = files.filter((f) => !isSkippedDir(dirname(f)) && /(?:^|\/)Dockerfile(?:\.[^/]+)?$/i.test(f));
  const hasDockerfile = dockerfiles.length > 0;
  const hasCompose = files.some((f) => !isSkippedDir(dirname(f)) && /(?:^|\/)(?:docker-)?compose(?:\.[^/]+)?\.ya?ml$/i.test(f) && f.split("/").length <= 3);

  const nativeDepHints: string[] = [];
  const ciFiles = files.filter(
    (f) => /^\.github\/workflows\/[^/]+\.ya?ml$/i.test(f) || /^\.buildkite\/[^/]+\.ya?ml$/i.test(f),
  );
  const nativeScanFiles = [...dockerfiles, ...(files.includes(".cursor/Dockerfile") ? [".cursor/Dockerfile"] : []), ...ciFiles].slice(0, 12);
  for (const rel of nativeScanFiles) {
    const raw = readSmallFile(join(repo, rel));
    if (!raw) continue;
    const text = /^\.github\/workflows\//i.test(rel) ? stripAuxiliaryWorkflowJobs(raw) : raw;
    const hit = hasNonBenignPackageInstall(text);
    if (hit) nativeDepHints.push(`${hit} in ${rel}`);
  }

  const privateRegistryHints: string[] = [];
  const registryFiles = files.filter((f) => PRIVATE_REGISTRY_FILES.has(basename(f).toLowerCase()) || f === ".cargo/config.toml").slice(0, 8);
  for (const rel of registryFiles) {
    const content = readSmallFile(join(repo, rel), 32_768);
    if (!content) continue;
    if (PRIVATE_REGISTRY_PATTERNS.some((re) => re.test(content))) {
      privateRegistryHints.push(rel);
    }
  }

  const verdict = classifyMachine();
  const dockerTimeout = Math.min(1000, Math.max(200, remainingMs()));
  const machine = {
    verdict: (verdict === null ? "host" : verdict.outcome) as "detected" | "unclear" | "host",
    kind: verdict?.outcome === "detected" ? verdict.vm.kind : null,
    label: verdict?.outcome === "detected" ? verdict.vm.label : null,
    dockerAvailable: checkDocker ? dockerAvailable(dockerTimeout) : false,
  };

  return {
    hasEnvironmentJson,
    hasDockerfile,
    hasCompose,
    nativeDepHints,
    privateRegistryHints,
    bazel,
    unsupportedStacks,
    agentPrHistory: agentHistory(repo, Math.min(1500, Math.max(200, remainingMs()))),
    machine,
  };
}

export function probeRepo(repo: string, opts: ProbeOptions = {}): ProbeReport {
  const started = Date.now();
  const deadline = started + (opts.deadlineMs ?? DEFAULT_PROBE_DEADLINE_MS);
  const remainingMs = () => Math.max(100, deadline - Date.now());
  const maxLogCommits = opts.maxLogCommits ?? 500;
  const fileListTimeout = Math.min(opts.fileListTimeoutMs ?? DEFAULT_FILE_LIST_TIMEOUT_MS, remainingMs());

  const headRes = probeGit(["rev-parse", "HEAD"], repo, Math.min(1500, remainingMs()));
  const commit = headRes.ok ? headRes.stdout.trim() : null;
  const listed = listTrackedFiles(repo, commit, fileListTimeout, remainingMs);
  const files = listed.files;
  const gitObjectsMb = parseGitObjectsMb(repo, Math.min(1500, remainingMs()));
  const shallow = shallowTruncatesActivity(repo, remainingMs);
  const dirtyTree = Boolean(probeGit(["status", "--porcelain", "--untracked-files=no"], repo, Math.min(1500, remainingMs())).stdout.trim());
  const gitmodulesText = readSmallFile(join(repo, ".gitmodules"), 65_536) ?? "";
  const submodules = (gitmodulesText.match(/^\[submodule\s+/gm) ?? []).length;
  const gitattributesText = readSmallFile(join(repo, ".gitattributes"), 65_536) ?? "";
  const lfsPointers = /\bfilter=lfs\b/.test(gitattributesText);

  if (!listed.ok) {
    const envSignals = collectEnvSignals(repo, [], false, [], opts.checkDocker !== false, remainingMs);
    return {
      schema: PROBE_SCHEMA,
      repo: {
        name: repoName(repo),
        commit,
        trackedFiles: 0,
        gitObjectsMb,
        shallow,
        submodules,
        lfsPointers,
        dirtyTree,
      },
      recommendation: "unknown",
      reasons: [`could not list tracked files (${listed.error ?? "git ls-files timed out or failed"}); verify repository state before running init`],
      scopeCandidates: [],
      envSignals,
      durationMs: Date.now() - started,
    };
  }

  const { hits, bazel, unsupportedStacks } = classifyManifests(files);
  const { scopeCandidates, unsupportedChangeShare } = collectActivityAndCandidates(
    repo,
    hits,
    shallow,
    maxLogCommits,
    Math.min(1500, remainingMs()),
  );
  const envSignals = collectEnvSignals(repo, files, bazel, unsupportedStacks, opts.checkDocker !== false, remainingMs);

  const supportedHits = hits.filter((h) => h.supported);
  const collapsedUnsupported = collapseUnsupportedHits(hits);
  const supportedCount = supportedHits.length;
  const unsupportedCount = collapsedUnsupported.length;
  const effectiveManifestCount = supportedCount + unsupportedCount;
  const reasons: string[] = [];
  let recommendation: ProbeRecommendation = "full_repo";

  const unsupportedManifestMajority =
    effectiveManifestCount > 0 && unsupportedCount / effectiveManifestCount > UNSUPPORTED_MAJORITY_RATIO;
  const unsupportedActivityMajority =
    unsupportedChangeShare === null || unsupportedChangeShare > UNSUPPORTED_MAJORITY_RATIO;
  const unsupportedMajority =
    (bazel && supportedCount === 0) ||
    (unsupportedManifestMajority && unsupportedActivityMajority);

  if (commit === null && files.length === 0) {
    recommendation = "full_repo";
    reasons.push("no commits yet");
  } else if (unsupportedMajority) {
    recommendation = "unsupported_majority";
    if (bazel && supportedCount === 0) {
      reasons.push("Bazel root build detected with no supported language package manifests");
    }
    if (unsupportedCount > 0) {
      reasons.push(`${unsupportedCount} of ${effectiveManifestCount} detected manifest groups are outside the supported tier (${unsupportedStacks.join(", ")})`);
    }
  } else {
    const scopeTriggers: string[] = [];
    if (supportedCount >= 2) {
      if (effectiveManifestCount > SCOPE_MANIFEST_THRESHOLD) {
        scopeTriggers.push(`${effectiveManifestCount} package manifests found (exceeds the ${SCOPE_MANIFEST_THRESHOLD}-component full-repo assessment cap)`);
      }
      if (files.length > SCOPE_FILE_THRESHOLD) {
        scopeTriggers.push(`${files.length.toLocaleString("en-US")} tracked files (scoping reduces scan and replay time)`);
      }
      if (gitObjectsMb > SCOPE_GIT_OBJECTS_MB_THRESHOLD) {
        scopeTriggers.push(`repository git objects are ${gitObjectsMb.toLocaleString("en-US")} MB (large checkout)`);
      }
      if (effectiveManifestCount >= 3 && unsupportedCount / effectiveManifestCount >= UNSUPPORTED_SIBLING_RATIO) {
        scopeTriggers.push(`${unsupportedCount} of ${effectiveManifestCount} manifest groups are unsupported sibling stacks (${unsupportedStacks.join(", ")})`);
      }
      // Align replay-budget scope trigger with scanAdvisory using the same slow-floor / tree-size model.
      const nonRootSupported = supportedHits.filter((h) => h.dir !== ".");
      const budgetUnits = nonRootSupported.length > 0 ? nonRootSupported : supportedHits;
      const estimatedBudgetMin = budgetUnits.reduce(
        (sum, h) => sum + estimateComponentBudgetMinutes(h.stack, files.length, STANDARD_COMPONENT_ESTIMATE_MINUTES),
        0,
      );
      if (budgetUnits.length > 1 && estimatedBudgetMin > DEFAULT_TOTAL_BUDGET_MINUTES) {
        scopeTriggers.push(
          `estimated replay budget across ${budgetUnits.length} components (~${estimatedBudgetMin} min) exceeds the ${DEFAULT_TOTAL_BUDGET_MINUTES}-minute total budget`,
        );
      }
    }

    if (scopeTriggers.length > 0) {
      recommendation = "recommend_scope";
      reasons.push(...scopeTriggers);
    } else if (
      effectiveManifestCount <= 2 &&
      !envSignals.hasEnvironmentJson &&
      (envSignals.nativeDepHints.length > 0 || envSignals.hasDockerfile || envSignals.privateRegistryHints.length > 0)
    ) {
      recommendation = "env_setup_likely";
      if (envSignals.nativeDepHints.length > 0) {
        reasons.push(`native OS dependency setup detected (${envSignals.nativeDepHints.slice(0, 2).join("; ")}) without .cursor/environment.json`);
      }
      if (envSignals.hasDockerfile) {
        reasons.push(
          envSignals.nativeDepHints.length > 0
            ? "custom Dockerfile found without .cursor/environment.json"
            : "Dockerfile found without .cursor/environment.json (may only be for deployment; verify whether tests need custom environment setup)",
        );
      }
      if (envSignals.privateRegistryHints.length > 0) {
        reasons.push(`private registry configuration detected (${envSignals.privateRegistryHints.join(", ")})`);
      }
      if (supportedCount <= 1 && files.length > SCOPE_FILE_THRESHOLD) {
        reasons.push(`${files.length.toLocaleString("en-US")} tracked files in a single-component repository (scoping cannot split one component)`);
      }
      if (supportedCount <= 1 && gitObjectsMb > SCOPE_GIT_OBJECTS_MB_THRESHOLD) {
        reasons.push(`repository git objects are ${gitObjectsMb.toLocaleString("en-US")} MB in a single-component repository`);
      }
    } else {
      recommendation = "full_repo";
      reasons.push(
        effectiveManifestCount <= 1
          ? `single-component repository with ${files.length.toLocaleString("en-US")} tracked files`
          : `${effectiveManifestCount} manifests and ${files.length.toLocaleString("en-US")} tracked files fit cleanly inside a full-repo audit`,
      );
      if (supportedCount <= 1 && files.length > SCOPE_FILE_THRESHOLD) {
        reasons.push(`large single-component tree (${files.length.toLocaleString("en-US")} files); scoping cannot split one package`);
      }
      if (supportedCount <= 1 && gitObjectsMb > SCOPE_GIT_OBJECTS_MB_THRESHOLD) {
        reasons.push(`large single-component git history (${gitObjectsMb.toLocaleString("en-US")} MB)`);
      }
    }
  }

  if (shallow && commit !== null) {
    reasons.push('shallow clone; 90-day recent-activity ranking is unavailable until deepened with git fetch --shallow-since="95 days ago" or git fetch --unshallow');
  }

  return {
    schema: PROBE_SCHEMA,
    repo: {
      name: repoName(repo),
      commit,
      trackedFiles: files.length,
      gitObjectsMb,
      shallow,
      submodules,
      lfsPointers,
      dirtyTree,
    },
    recommendation,
    reasons,
    scopeCandidates,
    envSignals,
    durationMs: Date.now() - started,
  };
}

export function formatProbeReport(r: ProbeReport): string {
  const lines: string[] = [
    `Probe: ${r.repo.name} (${r.repo.trackedFiles.toLocaleString("en-US")} tracked files, ${r.repo.gitObjectsMb} MB git objects, ${r.durationMs} ms)`,
    `Recommendation: ${r.recommendation}`,
  ];
  for (const reason of r.reasons) lines.push(`  - ${reason}`);
  const manifestCandidates = r.scopeCandidates.filter((c) => c.manifests >= 1);
  if (manifestCandidates.length > 0) {
    lines.push("Scope candidates:");
    for (const c of manifestCandidates) {
      const shareText = r.repo.shallow ? "activity unavailable (shallow clone)" : `${Math.round(c.changeShare * 100)}% of recent changes`;
      const stacks = c.stacks.length ? c.stacks.join(",") : "unknown";
      lines.push(`  - ${c.path} (${shareText}, ${c.manifests} ${c.manifests === 1 ? "manifest" : "manifests"}, ${stacks}${c.supported ? "" : ", unsupported"})`);
    }
  }
  const envBits: string[] = [];
  if (r.envSignals.hasEnvironmentJson) envBits.push(".cursor/environment.json present");
  if (r.envSignals.hasDockerfile) envBits.push("Dockerfile present");
  if (r.envSignals.hasCompose) envBits.push("Compose present");
  if (r.envSignals.privateRegistryHints.length) envBits.push(`registry config: ${r.envSignals.privateRegistryHints.join(", ")}`);
  if (r.envSignals.nativeDepHints.length) envBits.push(`native deps: ${r.envSignals.nativeDepHints.join("; ")}`);
  if (r.envSignals.agentPrHistory) envBits.push(`agent PRs: ${r.envSignals.agentPrHistory}`);
  envBits.push(`machine: ${r.envSignals.machine.label ?? r.envSignals.machine.verdict}, docker: ${r.envSignals.machine.dockerAvailable ? "available" : "unavailable"}`);
  lines.push(`Environment: ${envBits.join("; ")}`);
  return lines.join("\n");
}

export function computeScanAdvisory(audit: Audit, rubric: Rubric): ScanAdvisory | null {
  const profile = audit.profile;
  if (!profile) return null;

  const reasons: string[] = [];
  let needsReinitScope = false;
  let needsNarrowComponent = false;

  const cap = profile.scope?.fileCap ?? null;
  if (cap) {
    needsReinitScope = true;
    const cut = capCutFolders(audit);
    reasons.push(
      cut.length
        ? `file scan stopped at ${cap.toLocaleString("en-US")} files before listing all of ${cut.slice(0, 4).join(", ")}`
        : `file scan stopped at its ${cap.toLocaleString("en-US")}-file cap`,
    );
  }

  const maxAssessedDropped = profile.components.filter(
    (c) => !c.assessed && Boolean(c.notAssessedReason?.includes("most active components")),
  );
  if (maxAssessedDropped.length > 0) {
    needsReinitScope = true;
    reasons.push(`${maxAssessedDropped.length} supported ${maxAssessedDropped.length === 1 ? "component was" : "components were"} omitted by the ${rubric.components.maxAssessed}-component cap`);
  }

  const assessed = profile.components.filter((c) => c.assessed);
  const alreadyScoped = Boolean(profile.scope?.scopePath || profile.scope?.scopePaths?.length);
  const unsupportedSiblings = profile.components.filter(
    (c) => !c.assessed && Boolean(c.notAssessedReason && NOT_SUPPORTED.test(c.notAssessedReason)),
  );
  const unsupportedShare = unsupportedSiblings.reduce((sum, c) => sum + c.changeShare, 0);
  if (!alreadyScoped && assessed.length > 0 && unsupportedSiblings.length > 0 && unsupportedShare >= UNSUPPORTED_SIBLING_RATIO) {
    needsReinitScope = true;
    reasons.push(`unsupported sibling components account for ${Math.round(unsupportedShare * 100)}% of recent changes`);
  }

  // Align estimated replay budget with probe: raised language floors (Rust 30m, JVM/dotnet 45m) carry
  // full weight, while standard components use compact estimates on small trees (<=10k files) so a
  // 7-component repo that runs in ~27 min does not contradict probe's full_repo recommendation.
  const floors = budgetFloors(profile);
  const scannedFiles = profile.scope?.files ?? 0;
  const standardEstimate =
    scannedFiles > LARGE_TREE_FILE_THRESHOLD
      ? rubric.budgets.componentMinutes
      : Math.min(rubric.budgets.componentMinutes, COMPACT_COMPONENT_ESTIMATE_MINUTES);
  const estimatedTotal = assessed.reduce(
    (sum, c) => sum + Math.max(floors[c.id] ?? 0, standardEstimate),
    0,
  );
  if (assessed.length > 1 && estimatedTotal > rubric.budgets.totalMinutes) {
    needsNarrowComponent = true;
    reasons.push(
      `estimated replay budget across ${assessed.length} assessed components (${estimatedTotal} min) exceeds the ${rubric.budgets.totalMinutes}-minute total budget`,
    );
  }

  if (!needsReinitScope && !needsNarrowComponent) return null;

  const scopePool = [
    ...assessed.filter((c) => c.path !== ".").map((c) => ({ path: c.path, share: c.changeShare })),
    ...maxAssessedDropped.filter((c) => c.path !== ".").map((c) => ({ path: c.path, share: c.changeShare })),
    ...capCutFolders(audit).map((path) => ({ path, share: 0 })),
  ].sort((a, b) => b.share - a.share || a.path.localeCompare(b.path));
  const suggestedScopes = [...new Set(scopePool.map((x) => x.path))].slice(0, 5);
  const suggestedComponents = [...assessed]
    .sort((a, b) => b.changeShare - a.changeShare || a.id.localeCompare(b.id))
    .map((c) => c.id)
    .slice(0, 5);

  return {
    action: needsReinitScope ? "reinit_scope" : "narrow_component",
    reasons,
    suggestedScopes,
    suggestedComponents,
    budgetMinutes: {
      estimatedTotal,
      totalLimit: rubric.budgets.totalMinutes,
      componentLimit: rubric.budgets.componentMinutes,
    },
  };
}

export function formatScanAdvisory(advisory: ScanAdvisory): string {
  const heading =
    advisory.action === "reinit_scope"
      ? "Advisory: consider re-running `readiness init --force --scope <path>` before `readiness replay`"
      : "Advisory: consider narrowing replay with `readiness replay --component <id>`";
  const lines = [heading];
  for (const r of advisory.reasons) lines.push(`  - ${r}`);
  if (advisory.action === "reinit_scope" && advisory.suggestedScopes.length > 0) {
    lines.push(`  Suggested scopes: ${advisory.suggestedScopes.join(", ")}`);
  }
  if (advisory.suggestedComponents.length > 0) {
    lines.push(`  Suggested components: ${advisory.suggestedComponents.join(", ")}`);
  }
  return lines.join("\n");
}
