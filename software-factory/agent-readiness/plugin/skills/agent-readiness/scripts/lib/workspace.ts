import { execFileSync, spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import { lstatSync, readdirSync, realpathSync, statSync, statfsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { showFromBranch } from "./history.ts";
import { removeTree, tempDir, tryRemoveTree } from "./teardown.ts";
import { latestRubricVersion, loadRubric, rubricDigest } from "./rubric.ts";
import { attachAudit, endSession, lease, renewSession } from "./session.ts";
import type { Audit, ScenarioSpec, Tier } from "./types.ts";
import { SKILL_ROOT, assertFreeSpace, ensureDir, freeSpaceProblem, ownSkillPath, treeBytes, exists, fail, git, gitOrThrow, isShallow, nowIso, randomHex, readJson, readText, sha256, stableStringify, today, writeJson, writeText } from "./util.ts";

export interface Paths {
  repo: string;
  records: string;
  work: string;
  history: string;
  latest: string;
  roadmap: string;
  feedback: string;
}

export function resolveRepo(start: string): string {
  const r = git(["rev-parse", "--show-toplevel"], resolve(start));
  if (!r.ok) fail(`Not a git repository: ${start}`);
  return r.stdout.trim();
}

export function paths(repo: string): Paths {
  const records = join(repo, ".agent-readiness");
  const history = process.env.SA_READINESS_HISTORY_DIR ? resolve(process.env.SA_READINESS_HISTORY_DIR) : join(records, "history");
  return {
    repo,
    records,
    work: join(records, "work"),
    history,
    latest: join(records, "latest"),
    roadmap: join(records, "roadmap.json"),
    feedback: join(records, "feedback"),
  };
}

function skillFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(full);
    }
  };
  for (const sub of ["scripts", "rubric", "schema", "templates"]) walk(join(SKILL_ROOT, sub));
  // It sets the scripts' module type, so it decides whether they run at all.
  out.push(join(SKILL_ROOT, "package.json"));
  return out;
}

export function skillDigest(): string {
  const parts = skillFiles().map((f) => `${relative(SKILL_ROOT, f)}\n${sha256(readText(f))}`);
  return sha256(parts.join("\n"));
}

export interface ReleaseManifest {
  version: string;
  tag: string;
  scriptsDigest: string;
  // True until the release passes its gate and the tag is made; `npm run release-manifest -- --release`
  // drops it in the commit the tag points to.
  candidate?: boolean;
}

export function releaseManifest(): ReleaseManifest | null {
  const p = join(SKILL_ROOT, "RELEASE.json");
  return exists(p) ? readJson<ReleaseManifest>(p) : null;
}

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: (string | number)[];
  build: string | null;
}

const SEMVER_RE = /^(?:(?:[a-z0-9._-]+-)?v)?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/;
const PRE_IDENT_RE = /^[0-9A-Za-z-]+$/;

export function parseSemver(input: string): ParsedSemver | null {
  const m = input.trim().match(SEMVER_RE);
  if (!m) return null;
  const prerelease: (string | number)[] = [];
  if (m[4] !== undefined) {
    for (const part of m[4].split(".")) {
      if (!part || !PRE_IDENT_RE.test(part)) return null;
      if (/^\d+$/.test(part)) {
        if (part.length > 1 && part.startsWith("0")) return null;
        prerelease.push(Number(part));
      } else {
        prerelease.push(part);
      }
    }
  }
  if (m[5] !== undefined) {
    for (const part of m[5].split(".")) {
      if (!part || !PRE_IDENT_RE.test(part)) return null;
    }
  }
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), prerelease, build: m[5] ?? null };
}

export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa && !pb) return a < b ? -1 : a > b ? 1 : 0;
  if (!pa) return -1;
  if (!pb) return 1;
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i++) {
    const ia = pa.prerelease[i];
    const ib = pb.prerelease[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    if (typeof ia === "number" && typeof ib === "number") {
      if (ia !== ib) return ia - ib;
    } else if (typeof ia === "number" || typeof ib === "number") {
      return typeof ia === "number" ? -1 : 1;
    } else if (ia !== ib) {
      return ia < ib ? -1 : 1;
    }
  }
  return 0;
}

export function latestReleaseTag(tags: string[], prefix = "agent-readiness-v"): string | null {
  const valid = tags.filter((t) => t.startsWith(prefix) && parseSemver(t.slice(prefix.length)) !== null);
  if (valid.length === 0) return null;
  valid.sort(compareSemver);
  return valid[valid.length - 1];
}

export function compareUpstreamRelease(
  localTag: string,
  upstreamTags: string[],
  prefix = "agent-readiness-v",
): { status: "no_tags" | "stale" | "up_to_date" | "ahead"; latest: string | null } {
  const latest = latestReleaseTag(upstreamTags, prefix);
  if (!latest) return { status: "no_tags", latest: null };
  const cmp = compareSemver(localTag, latest);
  if (cmp < 0) return { status: "stale", latest };
  if (cmp > 0) return { status: "ahead", latest };
  return { status: "up_to_date", latest };
}

export interface LocalInfo {
  tree: string;
  createdAt: string;
  scope?: string;
  scopes?: string[];
  topic?: string;
}

export interface ResumeState {
  auditId: string;
  commit: string;
  rubric: string;
  scope: string | null;
  scopes?: string[];
  mutants: boolean;
  heldOut: boolean;
  completedComponents: string[];
  instructionsDone: boolean;
  updatedAt: string;
}

export interface InitOptions {
  repo: string;
  scenarios: ScenarioSpec[];
  tier: Tier;
  registryEnv: string[];
  inheritEnv: boolean;
  force: boolean;
  scope?: string;
  scopes?: string[];
  topic?: string;
}

// Sanitizes a temp-folder prefix so every temp dir created by the scripts stays cleanly named,
// readable, and always starts with `readiness-` for teardown.ts and cleanup.ts tracking.
export function cleanTempPrefix(kind: string, label?: string): string {
  const safeKind = kind.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "tmp";
  if (!label) return `readiness-${safeKind}-`;
  const safeLabel = label
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 36);
  return safeLabel ? `readiness-${safeKind}-${safeLabel}-` : `readiness-${safeKind}-`;
}

// Returns the repository's canonical short slug from `remote.origin.url` (even when checked out in
// a temporary clone folder like `/tmp/es-full`), falling back to `basename(repo)`.
export function canonicalRepoSlug(repo: string): string {
  const remote = git(["config", "--get", "remote.origin.url"], repo);
  if (remote.ok && remote.stdout.trim()) {
    const raw = remote.stdout.trim().replace(/\/+$/, "").replace(/\.git$/, "");
    const tail = raw.split(/[:/]/).filter(Boolean).pop();
    if (tail) return tail;
  }
  return basename(repo);
}

export function repoName(repo: string): string {
  const remote = git(["config", "--get", "remote.origin.url"], repo);
  if (remote.ok && remote.stdout.trim()) {
    const raw = remote.stdout.trim().replace(/\/+$/, "");
    // Local filesystem clone remote (e.g. /repos/acme-monorepo or file:///...): use the repo slug.
    if (raw.startsWith("/") || raw.startsWith("file://")) {
      const slug = raw.replace(/^file:\/\//, "").replace(/\.git$/, "").split("/").filter(Boolean).pop();
      if (slug) return slug;
    }
    const m = raw.match(/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/);
    if (m) return m[1];
  }
  return basename(repo);
}

// The audit's own records and an uncommitted copy of this skill, wherever in the repo it was
// copied, don't make the tree dirty.
export function isDirty(repo: string): boolean {
  const r = git(["status", "--porcelain", "--untracked-files=all"], repo);
  const own = relative(realpathSync(repo), realpathSync(SKILL_ROOT)).split(sep).join("/");
  const installed = own && !own.startsWith("..") && !isAbsolute(own) ? `${own}/` : null;
  return r.stdout
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => l.slice(3).replace(/^"/, ""))
    .some((f) => !f.startsWith(".agent-readiness/") && !ownSkillPath(f) && !(installed && (f.startsWith(installed) || installed.startsWith(f))));
}

export interface TreeInfo {
  // The tree is a clean checkout with its own .git preserving the source checkout's history;
  // false when it fell back to git archive.
  git: boolean;
  // Submodules the host checkout didn't have at the recorded commit, so the tree lacks them.
  submodulesMissing: string[];
  // Git LFS files still holding pointers, because git-lfs or the objects weren't on this machine.
  lfsPointers: string[];
}

const LFS_POINTER = "version https://git-lfs.github.com/spec/v1";
const INIT_TMP_BRANCH = "__readiness_init__";

// Total bytes under a git repository's object store, for disk-space budgeting when preserving history.
export function gitObjectsBytes(repo: string): number | null {
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo);
  if (!common.ok || !common.stdout.trim()) return null;
  const objDir = join(common.stdout.trim(), "objects");
  if (!exists(objDir)) return null;
  let total = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (st.isDirectory()) walk(full, depth + 1);
        else if (st.isFile()) total += st.size;
      } catch {
        // Ignore transient or unreadable entries.
      }
    }
  };
  walk(objDir, 0);
  return total;
}

// True when the source repository is a partial clone with a promisor remote (e.g. --filter=blob:none),
// where fetching full history locally could trigger network lazy-fetches of historical blobs.
export function isPartialClone(repo: string): boolean {
  const promisor = git(["config", "--get-regexp", "^remote\\..*\\.promisor$"], repo);
  if (promisor.ok && /\btrue\b/i.test(promisor.stdout)) return true;
  const ext = git(["config", "--get", "extensions.partialClone"], repo);
  return ext.ok && Boolean(ext.stdout.trim());
}

// Bounded local origin-tracking refs to preserve without copying `.git/config` or `[remote]` URLs.
function boundedOriginRefs(repo: string): { refs: string[]; headTarget: string | null } {
  const refs = new Set<string>();
  let headTarget: string | null = null;
  const listed = git(["for-each-ref", "--format=%(refname)", "refs/remotes/origin/main", "refs/remotes/origin/master"], repo);
  if (listed.ok) {
    for (const line of listed.stdout.split("\n").map((l) => l.trim()).filter(Boolean)) refs.add(line);
  }
  const symHead = git(["symbolic-ref", "-q", "refs/remotes/origin/HEAD"], repo);
  if (symHead.ok) {
    const target = symHead.stdout.trim();
    if (target.startsWith("refs/remotes/origin/")) {
      headTarget = target;
      refs.add(target);
    }
  }
  const upstream = git(["rev-parse", "--symbolic-full-name", "@{upstream}"], repo);
  if (upstream.ok) {
    const ref = upstream.stdout.trim();
    if (ref.startsWith("refs/remotes/origin/")) refs.add(ref);
  }
  return { refs: [...refs], headTarget };
}

// The repo's and the user's git settings never run code here: no hooks, no fsmonitor, no LFS
// download, and nothing inherited from a calling git process.
function treeGit(args: string[], cwd: string, hooks: string): { ok: boolean; stdout: string; stderr: string } {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_LFS_SKIP_SMUDGE: "1", GIT_TERMINAL_PROMPT: "0" };
  for (const k of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR"]) delete env[k];
  const r = spawnSync("git", ["-c", `core.hooksPath=${hooks}`, "-c", "core.fsmonitor=false", "-c", "core.autocrlf=false", "-c", "advice.detachedHead=false", "-c", "submodule.recurse=false", ...args], { cwd, env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const MAX_BULK_TAGS = 500;
const MAX_MERGED_TAGS = 100;
const MAX_BULK_BRANCHES = 200;

function cloneCommit(repo: string, commit: string, dest: string, hooks: string, opts: { shallowOnly?: boolean } = {}): boolean {
  const initOk = treeGit(["init", "-q", "-b", INIT_TMP_BRANCH, dest], repo, hooks).ok || treeGit(["init", "-q", dest], repo, hooks).ok;
  if (!initOk) return false;

  const anchorRef = "refs/readiness-head";
  let preservedHistory = !opts.shallowOnly;
  let fetched = preservedHistory
    ? treeGit(["fetch", "-q", "--update-shallow", "--no-tags", repo, `${commit}:${anchorRef}`], dest, hooks).ok ||
      (treeGit(["fetch", "-q", "--update-shallow", "--no-tags", repo, commit], dest, hooks).ok &&
        treeGit(["update-ref", anchorRef, "FETCH_HEAD"], dest, hooks).ok)
    : treeGit(["fetch", "-q", "--depth", "1", "--no-tags", repo, `${commit}:${anchorRef}`], dest, hooks).ok ||
      treeGit(["fetch", "-q", "--depth", "1", "--no-tags", repo, commit], dest, hooks).ok;
  if (!fetched && preservedHistory) {
    preservedHistory = false;
    fetched =
      treeGit(["fetch", "-q", "--depth", "1", "--no-tags", repo, `${commit}:${anchorRef}`], dest, hooks).ok ||
      treeGit(["fetch", "-q", "--depth", "1", "--no-tags", repo, commit], dest, hooks).ok;
  }

  if (fetched) {
    if (preservedHistory) {
      // Best-effort preservation of bounded tags, local branches, and origin tracking refs without
      // adding any `[remote]` section or copying `.git/config` from the source checkout. Because
      // `anchorRef` is already a named ref at `commit`, git negotiates `have` refs and avoids
      // double-transferring the pack.
      const tagProbe = git(["for-each-ref", `--count=${MAX_BULK_TAGS + 1}`, "--format=%(refname)", "refs/tags"], repo);
      const tagCount = tagProbe.ok ? tagProbe.stdout.split("\n").filter(Boolean).length : 0;
      if (tagCount > 0 && tagCount <= MAX_BULK_TAGS) {
        treeGit(["fetch", "-q", "--update-shallow", "--no-tags", repo, "+refs/tags/*:refs/tags/*"], dest, hooks);
      } else if (tagCount > MAX_BULK_TAGS) {
        const merged = git(["tag", "--merged", commit, "--sort=-creatordate"], repo);
        const keep = merged.ok
          ? merged.stdout
              .split("\n")
              .map((t) => t.trim())
              .filter(Boolean)
              .slice(0, MAX_MERGED_TAGS)
          : [];
        if (keep.length > 0) {
          treeGit(["fetch", "-q", "--update-shallow", "--no-tags", repo, ...keep.map((t) => `+refs/tags/${t}:refs/tags/${t}`)], dest, hooks);
        }
      }

      const branchProbe = git(["for-each-ref", `--count=${MAX_BULK_BRANCHES + 1}`, "--format=%(refname)", "refs/heads"], repo);
      const branchCount = branchProbe.ok ? branchProbe.stdout.split("\n").filter(Boolean).length : 0;
      if (branchCount > 0 && branchCount <= MAX_BULK_BRANCHES) {
        treeGit(["fetch", "-q", "--update-shallow", "--no-tags", repo, "+refs/heads/*:refs/heads/*"], dest, hooks);
      } else if (branchCount > MAX_BULK_BRANCHES) {
        const symBranch = git(["symbolic-ref", "-q", "HEAD"], repo);
        const headRef = symBranch.ok ? symBranch.stdout.trim() : "";
        if (headRef.startsWith("refs/heads/")) {
          treeGit(["fetch", "-q", "--update-shallow", "--no-tags", repo, `+${headRef}:${headRef}`], dest, hooks);
        }
      }

      const origin = boundedOriginRefs(repo);
      if (origin.refs.length > 0) {
        treeGit(["fetch", "-q", "--update-shallow", "--no-tags", repo, ...origin.refs.map((r) => `+${r}:${r}`)], dest, hooks);
        if (origin.headTarget && treeGit(["rev-parse", "--verify", "--quiet", `${origin.headTarget}^{commit}`], dest, hooks).ok) {
          treeGit(["symbolic-ref", "refs/remotes/origin/HEAD", origin.headTarget], dest, hooks);
        }
      }
      // Restore FETCH_HEAD pointing at the fetched commit from `<repo>` for downstream helpers.
      treeGit(["fetch", "-q", "--update-shallow", "--no-tags", repo, commit], dest, hooks);
    }

    // Check out the source's named local branch when auditing HEAD on that branch; otherwise detach.
    let checkedOut = false;
    if (preservedHistory) {
      const sym = git(["symbolic-ref", "-q", "--short", "HEAD"], repo);
      const srcHead = git(["rev-parse", "HEAD"], repo);
      const branch = sym.ok ? sym.stdout.trim() : "";
      if (branch && branch !== INIT_TMP_BRANCH && srcHead.ok && srcHead.stdout.trim() === commit) {
        const destRef = treeGit(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], dest, hooks);
        if (destRef.ok && destRef.stdout.trim() === commit) {
          checkedOut = treeGit(["checkout", "-q", "-f", branch], dest, hooks).ok;
        }
      }
    }
    if (!checkedOut) {
      checkedOut = treeGit(["checkout", "-q", "-f", "--detach", commit], dest, hooks).ok;
    }
    if (checkedOut) {
      treeGit(["update-ref", "-d", anchorRef], dest, hooks);
      treeGit(["update-ref", "-d", `refs/heads/${INIT_TMP_BRANCH}`], dest, hooks);
      return true;
    }
  }

  removeTree(dest);
  ensureDir(dest);
  return false;
}

// Streamed through a file on disk, so a large repo never sits in memory.
function archiveCommit(repo: string, commit: string, dest: string): void {
  const dir = tempDir(cleanTempPrefix("archive", commit.slice(0, 7)));
  try {
    const tar = join(dir.path, "tree.tar");
    execFileSync("git", ["archive", "--format=tar", "-o", tar, commit], { cwd: repo, stdio: ["ignore", "ignore", "pipe"] });
    execFileSync("tar", ["-x", "-f", tar, "-C", dest], { stdio: ["ignore", "ignore", "pipe"] });
  } finally {
    dir.dispose();
  }
}

function safeSubmoduleRelPath(raw: string): string | null {
  const cleaned = raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!cleaned || cleaned === "." || isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned)) return null;
  const parts = cleaned.split("/");
  if (parts.some((p) => p === ".." || p === ".")) return null;
  return cleaned;
}

function gitlinks(repo: string, commit: string): { path: string; sha: string }[] {
  const r = git(["ls-tree", "-r", "-z", "--full-tree", commit], repo);
  if (!r.ok) return [];
  const out: { path: string; sha: string }[] = [];
  for (const entry of r.stdout.split("\0")) {
    const m = entry.match(/^160000 commit ([0-9a-f]{40,64})\t(.+)$/s);
    if (!m) continue;
    const safePath = safeSubmoduleRelPath(m[2]);
    if (safePath) out.push({ sha: m[1], path: safePath });
  }
  return out;
}

// Parses `.gitmodules` `path = ...` entries safely (without running git config or shell hooks).
export function parseGitmodulesPaths(text: string): string[] {
  const out = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const m = raw.match(/^\s*path\s*=\s*(.+?)\s*$/);
    if (!m) continue;
    const unquoted = m[1].replace(/^["']|["']$/g, "");
    const safe = safeSubmoduleRelPath(unquoted);
    if (safe) out.add(safe);
  }
  return [...out].sort();
}

// Lists every git submodule path at `commit` (combining 160000 gitlinks and `.gitmodules`),
// safely ignoring malformed or traversal paths.
export function listSubmodulePaths(repo: string, commit = "HEAD"): string[] {
  const found = new Set<string>();
  for (const link of gitlinks(repo, commit)) found.add(link.path);
  const gm = git(["show", `${commit}:.gitmodules`], repo);
  if (gm.ok && gm.stdout) {
    for (const p of parseGitmodulesPaths(gm.stdout)) found.add(p);
  } else {
    const gmFile = join(repo, ".gitmodules");
    if (exists(gmFile)) {
      try {
        for (const p of parseGitmodulesPaths(readText(gmFile))) found.add(p);
      } catch {
        // Ignore unreadable .gitmodules.
      }
    }
  }
  return [...found].sort();
}

// A submodule comes from the host's own checkout of it, never from its remote. Corrupted, cyclic,
// or unexportable submodules are recorded in `submodulesMissing` instead of crashing the audit.
function copySubmodules(repo: string, commit: string, dest: string, info: TreeInfo, prefix: string, seen: Set<string>): void {
  for (const { path, sha } of gitlinks(repo, commit)) {
    const src = join(repo, path);
    let own = false;
    let srcReal = "";
    try {
      if (exists(src)) {
        const topRes = git(["rev-parse", "--show-toplevel"], src);
        const top = topRes.ok ? topRes.stdout.trim() : "";
        if (top && exists(top)) {
          srcReal = realpathSync(src);
          own = realpathSync(top) === srcReal;
        }
      }
    } catch {
      own = false;
    }
    if (!own || !srcReal || seen.has(srcReal) || !git(["cat-file", "-e", `${sha}^{commit}`], src).ok) {
      info.submodulesMissing.push(prefix + path);
      continue;
    }
    const target = join(dest, path);
    const nextSeen = new Set(seen);
    nextSeen.add(srcReal);
    try {
      removeTree(target);
      const sub = exportTreeInternal(src, sha, target, nextSeen, { shallowOnly: true });
      info.submodulesMissing.push(...sub.submodulesMissing.map((s) => `${prefix}${path}/${s}`));
      info.lfsPointers.push(...sub.lfsPointers.map((s) => `${prefix}${path}/${s}`));
    } catch {
      tryRemoveTree(target);
      ensureDir(target);
      info.submodulesMissing.push(prefix + path);
    }
  }
}

// LFS content from the host's own LFS store; files whose objects aren't there stay pointers.
function fillLfs(repo: string, dest: string, hooks: string, info: TreeInfo): void {
  const tracked = treeGit(["ls-files", "-z", ":(attr:filter=lfs)"], dest, hooks).stdout.split("\0").filter(Boolean);
  const pointers = () => tracked.filter((f) => {
    try {
      return readText(join(dest, f)).startsWith(LFS_POINTER);
    } catch {
      return false;
    }
  });
  if (!pointers().length) return;
  const common = git(["rev-parse", "--path-format=absolute", "--git-common-dir"], repo).stdout.trim();
  if (common && treeGit(["lfs", "version"], dest, hooks).ok) treeGit(["-c", `lfs.storage=${join(common, "lfs")}`, "lfs", "checkout"], dest, hooks);
  info.lfsPointers.push(...pointers());
}

function exportTreeInternal(repo: string, commit: string, dest: string, seen: Set<string>, opts: { shallowOnly?: boolean } = {}): TreeInfo {
  if (!/^[0-9a-f]{40,64}$/.test(commit)) fail(`Not a commit id: ${commit}`);
  ensureDir(dest);
  const bytes = treeBytes(repo, commit);
  const partial = isPartialClone(repo);
  let shallowOnly = Boolean(opts.shallowOnly || partial);
  const objBytes = !shallowOnly ? gitObjectsBytes(repo) : null;
  const fullNeed = bytes === null ? null : bytes + Math.max(bytes, objBytes ?? 0);
  const shallowNeed = bytes === null ? null : 2 * bytes;

  // Fall back to a 1-commit shallow clone if full `.git/objects` will not fit on the target disk.
  if (!shallowOnly && fullNeed !== null && shallowNeed !== null && fullNeed > shallowNeed) {
    try {
      const s = statfsSync(dest);
      const free = s.bavail * s.bsize;
      if (freeSpaceProblem(dest, free, fullNeed, "a clean checkout") && !freeSpaceProblem(dest, free, shallowNeed, "a clean checkout")) {
        shallowOnly = true;
      }
    } catch {
      // Ignore statfs errors; assertFreeSpace handles checking cleanly.
    }
  }

  assertFreeSpace(
    dest,
    shallowOnly ? shallowNeed : fullNeed,
    shallowOnly
      ? `a clean checkout of ${commit.slice(0, 7)}, which keeps a one-commit git copy beside the files`
      : `a clean checkout of ${commit.slice(0, 7)}, which preserves git history beside the files`,
  );
  const hooksDir = tempDir(cleanTempPrefix("nohooks", commit.slice(0, 7)));
  const hooks = hooksDir.path;
  try {
    const info: TreeInfo = { git: cloneCommit(repo, commit, dest, hooks, { shallowOnly }), submodulesMissing: [], lfsPointers: [] };
    if (!info.git) archiveCommit(repo, commit, dest);
    copySubmodules(repo, commit, dest, info, "", seen);
    if (info.git) fillLfs(repo, dest, hooks, info);
    return info;
  } finally {
    hooksDir.dispose();
  }
}

// The commit comes from the draft, so it must be a full object id and never reaches a shell.
// The tree is a clean checkout of that commit with its own standalone `.git` preserving the source
// checkout's history (plus submodules and LFS files), matching a Cursor Cloud Agent checkout
// without leaking source `.git/config`, hooks, or untracked/dirty files.
export function exportTree(repo: string, commit: string, dest: string): TreeInfo {
  const seen = new Set<string>();
  try {
    seen.add(realpathSync(repo));
  } catch {
    // Ignore if repo path cannot be realpath'd before export.
  }
  return exportTreeInternal(repo, commit, dest, seen);
}

// Local `.git/config` keys that `git init` / `cloneCommit` legitimately writes. Any other key
// (such as `filter.*`, `include.*`, `includeIf.*`, `core.hooksPath`, `core.fsmonitor`,
// `core.sshCommand`, `core.attributesFile`, `diff.*`, `remote.*`) disqualifies in-place refresh
// so untrusted audit-tree git configuration can never execute code during `refreshTree`.
const SAFE_LOCAL_GIT_CONFIG_KEYS = new Set([
  "core.repositoryformatversion",
  "core.filemode",
  "core.bare",
  "core.logallrefupdates",
  "core.ignorecase",
  "core.precomposeunicode",
  "core.symlinks",
  "core.autocrlf",
  "core.hidedotfiles",
  "extensions.objectformat",
]);

function isSafeExportedGitDir(repo: string, commit: string, dest: string, hooks: string): boolean {
  const destGit = join(dest, ".git");
  if (!exists(destGit)) return false;
  try {
    if (!lstatSync(destGit).isDirectory()) return false;
    const repoGit = join(repo, ".git");
    if (exists(repoGit) && realpathSync(destGit) === realpathSync(repoGit)) return false;
    if (exists(join(destGit, "info", "attributes"))) return false;
    const modulesDir = join(destGit, "modules");
    if (exists(modulesDir)) {
      if (!lstatSync(modulesDir).isDirectory()) return false;
      if (readdirSync(modulesDir).length > 0) return false;
    }
    const hooksPath = join(destGit, "hooks");
    if (exists(hooksPath)) {
      if (!lstatSync(hooksPath).isDirectory()) return false;
      for (const entry of readdirSync(hooksPath)) {
        if (!entry.endsWith(".sample")) return false;
        if (lstatSync(join(hooksPath, entry)).isSymbolicLink()) return false;
      }
    }
    const cfgPath = join(destGit, "config");
    if (!exists(cfgPath) || !lstatSync(cfgPath).isFile()) return false;
    // Allow in-place reset on repos with `.gitmodules` as long as no submodules are initialized
    // or checked out (`.git/modules` is empty/absent and no submodule gitdir is populated).
    const submodulePaths = new Set<string>();
    const destGm = join(dest, ".gitmodules");
    if (exists(destGm)) {
      if (!lstatSync(destGm).isFile()) return false;
      for (const p of parseGitmodulesPaths(readText(destGm))) submodulePaths.add(p);
    }
    const commitGm = git(["show", `${commit}:.gitmodules`], repo);
    if (commitGm.ok && commitGm.stdout) {
      for (const p of parseGitmodulesPaths(commitGm.stdout)) submodulePaths.add(p);
    }
    for (const p of submodulePaths) {
      if (exists(join(dest, p, ".git")) || exists(join(repo, p, ".git"))) return false;
    }
  } catch {
    return false;
  }
  const keys = treeGit(["config", "--local", "--no-includes", "--name-only", "--list"], dest, hooks);
  if (!keys.ok) return false;
  for (const raw of keys.stdout.split("\n")) {
    const key = raw.trim().toLowerCase();
    if (!key) continue;
    if (!SAFE_LOCAL_GIT_CONFIG_KEYS.has(key)) return false;
  }
  const bare = treeGit(["config", "--local", "--no-includes", "--get", "core.bare"], dest, hooks);
  if (bare.ok && bare.stdout.trim().toLowerCase() === "true") return false;
  const head = treeGit(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], dest, hooks);
  const headTree = treeGit(["rev-parse", "--verify", "--quiet", "HEAD^{tree}"], dest, hooks);
  const srcTree = git(["rev-parse", "--verify", "--quiet", `${commit}^{tree}`], repo);
  const remotes = treeGit(["remote"], dest, hooks);
  return (
    head.ok &&
    head.stdout.trim() === commit &&
    headTree.ok &&
    srcTree.ok &&
    headTree.stdout.trim() === srcTree.stdout.trim() &&
    remotes.ok &&
    remotes.stdout.trim() === ""
  );
}

// The audit tree's path is printed and anything can write to it, so every step that reads or
// runs the repo starts again from the recorded commit. When `dest` is already a verified clean
// exported git checkout at `commit` (safe local config only, no attributes/hooks/remotes/submodules),
// reset and clean it in place instead of wiping and re-cloning a multi-GB tree.
export function refreshTree(repo: string, commit: string, dest: string): string {
  if (exists(join(dest, ".git"))) {
    const hooksDir = tempDir(cleanTempPrefix("nohooks", commit.slice(0, 7)));
    try {
      const hooks = hooksDir.path;
      if (isSafeExportedGitDir(repo, commit, dest, hooks)) {
        const resetOk = treeGit(["reset", "--hard", "-q", commit], dest, hooks).ok;
        const cleanOk = resetOk && treeGit(["clean", "-ffdx", "-q"], dest, hooks).ok;
        if (cleanOk) return dest;
      }
    } finally {
      hooksDir.dispose();
    }
  }
  removeTree(dest);
  exportTree(repo, commit, dest);
  return dest;
}

// Files as the audited commit has them, so a citation can't point at something written later.
export function commitReader(repo: string, commit: string): (path: string) => string | null {
  return (path) => {
    const r = git(["show", `${commit}:${path.replace(/^\.\//, "")}`], repo);
    return r.ok ? r.stdout : null;
  };
}

export function scratchTree(repo: string, commit: string): { dir: string; dispose: () => void } {
  const parent = tempDir(cleanTempPrefix("scratch", commit.slice(0, 7)));
  const dir = join(parent.path, "tree");
  try {
    exportTree(repo, commit, dir);
  } catch (e) {
    parent.dispose();
    throw e;
  }
  return { dir, dispose: parent.dispose };
}

export function writeRecordsIgnore(p: Paths): void {
  const ignore = join(p.records, ".gitignore");
  if (!exists(ignore)) writeText(ignore, "work/\nhistory/\nfeedback/\ncli.log\n");
}

function priorAudits(p: Paths): number {
  const local = join(p.history, "history.jsonl");
  const text = exists(local) ? readText(local) : (showFromBranch(p.repo, "history.jsonl") ?? "");
  return text.split("\n").filter((l) => l.includes('"kind":"audit"')).length;
}

// Removes an abandoned draft: its records under work/ and the temp folder that holds its tree, seed
// and digest. Only a folder named as the audit's own temp folder is removed.
export function discardDraft(p: Paths, id: string): void {
  const f = join(p.work, id, "local.json");
  if (exists(f)) {
    const parent = dirname(readJson<LocalInfo>(f).tree);
    if (basename(parent).startsWith(`readiness-${id}-`)) tryRemoveTree(parent);
  }
  tryRemoveTree(join(p.work, id));
}

// Drafts under work/ other than the open one: left by a crash or an older copy of the skill.
export function strayDrafts(p: Paths): string[] {
  if (!exists(p.work)) return [];
  const open = currentDraftId(p);
  return readdirSync(p.work).filter((n) => /^aud-/.test(n) && n !== open && statSync(join(p.work, n)).isDirectory());
}

export function initAudit(opts: InitOptions): { audit: Audit; local: LocalInfo; paths: Paths; abandoned: string | null } {
  const p = paths(opts.repo);
  const current = currentDraftId(p);
  const l = lease(opts.repo);
  // A draft whose session expired was abandoned: the lease let go of it, so a new init may too.
  const expired = Boolean(current && l.session?.auditId === current && !l.valid);
  if (current && !opts.force && !expired) fail(`A draft audit is already open: ${current}. Seal it, or pass --force to abandon it.`);
  if (current) discardDraft(p, current);
  for (const id of strayDrafts(p)) discardDraft(p, id);
  const commit = gitOrThrow(["rev-parse", "HEAD"], opts.repo).trim();
  const seedEnv = process.env.SA_READINESS_EVAL_SEED;
  const id = `aud-${today()}-${commit.slice(0, 7)}-${seedEnv ? sha256(`${seedEnv}:${commit}:${nowIso()}`).slice(0, 4) : randomHex(2)}`;
  // The draft's folder outlives this command, but not an export that fails or is stopped part way.
  const draftDir = tempDir(`readiness-${id}-`);
  const tree = join(draftDir.path, "tree");
  let info: TreeInfo;
  try {
    info = exportTree(opts.repo, commit, tree);
  } catch (e) {
    draftDir.dispose();
    throw e;
  }
  const rubric = latestRubricVersion();
  const fromCode = seedFromCode(rubric);
  const seed = fromCode ? codeSeed(opts.repo, commit, seedEnv) : seedEnv ? sha256(`${seedEnv}:${priorAudits(p)}`).slice(0, 32) : randomHex(16);
  writeText(join(dirname(tree), "seed.txt"), seed + "\n");
  if (fromCode) writeText(join(dirname(tree), "fault-key.txt"), faultKey(seedEnv) + "\n");
  const manifest = releaseManifest();
  const audit: Audit = {
    schema: "agent-readiness/audit@1",
    id,
    kind: "audit",
    createdAt: nowIso(),
    state: "draft",
    repo: {
      name: repoName(opts.repo),
      commit,
      dirtyTree: isDirty(opts.repo),
      ...(isShallow(opts.repo) ? { shallow: true } : {}),
      ...(info.submodulesMissing.length ? { submodulesMissing: info.submodulesMissing } : {}),
      ...(info.lfsPointers.length ? { lfsPointers: info.lfsPointers.length } : {}),
    },
    scenarios: opts.scenarios,
    tier: opts.tier,
    rubric,
    skill: { version: manifest?.version ?? "0.0.0", scriptsDigest: skillDigest(), rubricDigest: rubricDigest(rubric), release: manifest?.tag ?? null },
    // The draft holds only a digest of the seed, so nothing in the repo lets anyone work out where
    // faults will be planted; the seal records the seed itself.
    seed: { value: seedDigest(seed), pinned: Boolean(seedEnv) },
    environment: { containerRuntime: null, image: null, registryEnv: opts.registryEnv, inheritEnv: opts.inheritEnv },
    profile: null,
    assets: [],
    contract: [],
    instructions: [],
    safety: [],
    evidence: [],
    mutants: [],
    outcomes: null,
    narration: null,
  };
  const normalizedScopes = opts.scopes?.length ? opts.scopes : opts.scope ? [opts.scope] : [];
  const local: LocalInfo = {
    tree,
    createdAt: audit.createdAt,
    ...(normalizedScopes.length > 0 ? { scope: normalizedScopes[0], scopes: normalizedScopes } : {}),
    ...(opts.topic ? { topic: opts.topic } : {}),
  };
  writeRecordsIgnore(p);
  writeJson(join(p.work, id, "local.json"), local);
  saveDraft(p, audit);
  writeText(join(p.work, "CURRENT"), id + "\n");
  attachAudit(opts.repo, id);
  draftDir.keep();
  return { audit, local, paths: p, abandoned: current };
}

export function saveLocal(p: Paths, id: string, local: LocalInfo): void {
  writeJson(join(p.work, id, "local.json"), local);
}

export function resumeFile(p: Paths, id: string): string {
  return join(p.work, id, "resume.json");
}

export function loadResumeState(p: Paths, id: string): ResumeState | null {
  const f = resumeFile(p, id);
  if (!exists(f)) return null;
  try {
    const parsed = readJson<ResumeState>(f);
    if (!parsed || parsed.auditId !== id || !Array.isArray(parsed.completedComponents)) return null;
    return parsed;
  } catch {
    return null;
  }
}

export function saveResumeState(p: Paths, state: ResumeState): void {
  writeJson(resumeFile(p, state.auditId), { ...state, updatedAt: nowIso() });
}

export function recordCompletedComponent(
  p: Paths,
  audit: Audit,
  componentId: string,
  opts: { scope?: string | null; scopes?: string[]; mutants: boolean; heldOut: boolean; instructionsDone?: boolean },
): ResumeState {
  const existing = loadResumeState(p, audit.id);
  const completed = new Set(existing?.commit === audit.repo.commit ? existing.completedComponents : []);
  if (componentId && componentId !== "*") completed.add(componentId);
  const scopes = opts.scopes?.length ? opts.scopes : existing?.scopes;
  const state: ResumeState = {
    auditId: audit.id,
    commit: audit.repo.commit,
    rubric: audit.rubric,
    scope: opts.scope ?? scopes?.[0] ?? existing?.scope ?? null,
    ...(scopes?.length ? { scopes } : {}),
    mutants: opts.mutants,
    heldOut: opts.heldOut,
    completedComponents: [...completed].sort(),
    instructionsDone: opts.instructionsDone ?? existing?.instructionsDone ?? false,
    updatedAt: nowIso(),
  };
  saveResumeState(p, state);
  return state;
}

// Rubrics up to 2026-11-alpha promise fresh faults each audit; a rubric that sets
// mutation.seedFrom to "code" keeps the faults, and so the level, fixed until the code changes.
export function seedFromCode(rubricVersion: string): boolean {
  return loadRubric(rubricVersion).mutation.seedFrom === "code";
}

// The seed the audit records, keyed by the eval pin or the seal key when there is one, so only the
// commit's code moves it. Without either it is "".
export function codeSeed(repo: string, commit: string, seedEnv?: string): string {
  const key = seedEnv ?? process.env.SA_READINESS_SEAL_KEY;
  if (!key) return "";
  const tree = gitOrThrow(["rev-parse", `${commit}^{tree}`], repo).trim();
  return createHmac("sha256", `readiness-seed:${key}`).update(tree).digest("hex").slice(0, 32);
}

// What faults are picked with under a code seed. mutate.ts mixes in each component's own code, so
// this must not depend on the commit, or any commit would move every component's faults. It is
// never recorded, since the seal reveals the recorded seed. Without a key it is "", and anyone with
// the code can work the faults out.
export function faultKey(seedEnv?: string): string {
  const key = seedEnv ?? process.env.SA_READINESS_SEAL_KEY;
  return key ? createHmac("sha256", `readiness-faults:${key}`).digest("hex").slice(0, 32) : "";
}

export function seedDigest(seed: string): string {
  return sha256(`readiness-seed:${seed}`).slice(0, 32);
}

// The seed planted faults are chosen from, kept next to the audit tree outside the repository.
export function realSeed(audit: Audit, local: LocalInfo): string {
  const f = join(dirname(local.tree), "seed.txt");
  if (!exists(f)) return audit.seed.value;
  const seed = readText(f).trim();
  return seedDigest(seed) === audit.seed.value ? seed : audit.seed.value;
}

// The seed chooseSites() picks this audit's faults with.
export function plantSeed(audit: Audit, local: LocalInfo): string {
  if (!seedFromCode(audit.rubric)) return realSeed(audit, local);
  const f = join(dirname(local.tree), "fault-key.txt");
  return exists(f) ? readText(f).trim() : "";
}

// Every write the scripts make to the draft leaves its digest outside the repository, keyed when
// SA_READINESS_SEAL_KEY is set, so an edit to audit.json by hand is caught at the next step.
function draftDigest(audit: Audit): string {
  const text = stableStringify(audit);
  const key = process.env.SA_READINESS_SEAL_KEY;
  return key ? `keyed:${createHmac("sha256", key).update(text).digest("hex")}` : `plain:${sha256(text)}`;
}

function checkDraft(p: Paths, id: string, audit: Audit): void {
  const f = digestFile(p, id);
  if (!f) fail(`${id}'s local.json is missing, so edits to audit.json can't be ruled out. Start again with \`readiness init --force\`.`);
  if (!exists(dirname(f))) fail(`${id}'s temp folder (${dirname(f)}) is gone, so edits to audit.json can't be ruled out and the planted-fault details kept there are lost. A temp cleaner or a reboot removes it. Start again with \`readiness init --force\`.`);
  if (!exists(f)) fail(`${id}'s draft digest is missing, so edits to audit.json can't be ruled out. Start again with \`readiness init --force\`.`);
  const stored = readText(f).trim();
  const now = draftDigest(audit);
  if (stored === now) return;
  if (stored.split(":")[0] !== now.split(":")[0]) fail(`SA_READINESS_SEAL_KEY was ${stored.startsWith("keyed:") ? "set" : "unset"} when ${id} started and is ${now.startsWith("keyed:") ? "set" : "unset"} now. Run every step of an audit with the same setting, or start again with \`readiness init --force\`.`);
  fail(`${id}'s audit.json was edited outside the scripts. Start again with \`readiness init --force\`.`);
}

function digestFile(p: Paths, id: string): string | null {
  const f = join(p.work, id, "local.json");
  return exists(f) ? join(dirname(readJson<LocalInfo>(f).tree), "draft.digest") : null;
}

export function currentDraftId(p: Paths): string | null {
  const f = join(p.work, "CURRENT");
  if (!exists(f)) return null;
  const id = readText(f).trim();
  return id && exists(join(p.work, id, "audit.json")) ? id : null;
}

export function loadDraft(repo: string, id?: string): { audit: Audit; local: LocalInfo; paths: Paths } {
  const p = paths(repo);
  const draftId = id ?? currentDraftId(p);
  if (!draftId) fail("No draft audit is open. Run `readiness init` first.");
  const audit = readJson<Audit>(join(p.work, draftId, "audit.json"));
  const local = readJson<LocalInfo>(join(p.work, draftId, "local.json"));
  checkDraft(p, draftId, audit);
  return { audit, local, paths: p };
}

export function assertDraft(audit: Audit): void {
  if (audit.state !== "draft") fail(`Audit ${audit.id} is sealed and refuses further writes.`);
}

export function saveDraft(p: Paths, audit: Audit): void {
  assertDraft(audit);
  if (process.env.SA_READINESS_NOW) audit.clockPinned = true;
  writeJson(join(p.work, audit.id, "audit.json"), audit);
  const f = digestFile(p, audit.id);
  if (!f || !exists(dirname(f))) fail(`${audit.id}'s temp folder is gone, so the draft can't be saved with its digest. Start again with \`readiness init --force\`.`);
  writeText(f, draftDigest(audit) + "\n");
  renewSession(p.repo);
}

// The seal closes the draft and ends the session, so nothing of the audit holds the repo after it.
export function clearCurrent(p: Paths): void {
  writeText(join(p.work, "CURRENT"), "");
  endSession(p.repo);
}
