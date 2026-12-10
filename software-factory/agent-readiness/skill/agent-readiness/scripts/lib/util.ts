import { createHash, randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, statfsSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const SKILL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");

// This skill's own files in a repo: under any agent's skills folder (.cursor/skills/,
// .claude/skills/, .agents/skills/ and the like), or wherever in its checkout this copy sits. They
// are the audit's, not the repo's: no change share, instruction, asset or secret comes from them.
const SKILL_FOLDERS = /^(?:[^/]+\/)*skills\/agent-readiness\//;
let installedAt: string | null | undefined;

export function ownSkillPath(file: string): boolean {
  if (SKILL_FOLDERS.test(file)) return true;
  if (installedAt === undefined) {
    const r = spawnSync("git", ["rev-parse", "--show-prefix"], { cwd: SKILL_ROOT, encoding: "utf8" });
    installedAt = r.status === 0 && r.stdout.trim() ? r.stdout.trim() : null;
  }
  return installedAt !== null && file.startsWith(installedAt);
}

// The bytes a commit's files take, from git's own object sizes. Null when git can't say without
// fetching: on a blobless partial clone that would download every blob of the commit.
export function treeBytes(repo: string, commit: string): number | null {
  const r = spawnSync("git", ["ls-tree", "-r", "-l", "--full-tree", commit], { cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" } });
  if (r.status !== 0) return null;
  let total = 0;
  for (const line of r.stdout.split("\n")) {
    const size = Number(line.split(/\s+/)[3]);
    if (Number.isFinite(size)) total += size;
  }
  return total;
}

const MIB = 1024 * 1024;
// Kept free past what a step writes, for the tools' own temp files.
export const DISK_HEADROOM = 512 * MIB;

const mb = (n: number) => (n >= 1024 * MIB ? `${(n / (1024 * MIB)).toFixed(1)} GB` : `${Math.ceil(n / MIB)} MB`);

// Why a step that writes `need` bytes into `dir` can't, or null when it can.
export function freeSpaceProblem(dir: string, free: number, need: number, what: string): string | null {
  if (free >= need + DISK_HEADROOM) return null;
  return `Not enough free disk for ${what}: ${dir} has ${mb(free)} free and this needs about ${mb(need + DISK_HEADROOM)}. Free space there, or set TMPDIR to a folder on a larger disk, and run it again.`;
}

export function assertFreeSpace(dir: string, need: number | null, what: string): void {
  if (need === null) return;
  let free: number;
  try {
    const s = statfsSync(dir);
    free = s.bavail * s.bsize;
  } catch {
    return;
  }
  const problem = freeSpaceProblem(dir, free, need, what);
  if (problem) fail(problem);
}

// A repo-controlled path, refused when it or a symlink along it leaves the tree. The repo's own
// files decide these paths, and tar and git keep symlinks, so the check follows links.
export function containedPath(root: string, parts: string[], what: string): string {
  const base = existsSync(root) ? realpathSync(root) : resolve(root);
  const lexical = resolve(base, ...parts);
  const real = existsSync(lexical) ? realpathSync(lexical) : lexical;
  const out = (p: string) => {
    const rel = relative(base, p);
    return rel.startsWith("..") || isAbsolute(rel);
  };
  if (parts.some((x) => isAbsolute(x)) || out(lexical) || out(real)) fail(`${what} points outside the repository (${join(...parts)}), which the audit refuses.`);
  return real;
}

// Emoji, flags and the variation selector that turns a symbol into one. Reports, narration and
// CLI output show status in words or SVG shapes instead.
export const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{20E3}]/u;

export function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function stableStringify(value: unknown): string {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = sortKeys(v);
    }
    return out;
  }
  return value;
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function writeJson(path: string, value: unknown): void {
  ensureDir(dirname(path));
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n");
}

export function writeText(path: string, text: string): void {
  ensureDir(dirname(path));
  writeFileSync(path, text);
}

export function ensureDir(path: string): void {
  mkdirSync(path, { recursive: true });
}

export function exists(path: string): boolean {
  return existsSync(path);
}

// Whether a path the repo names exists under root, spelled exactly as it is. A Mac's default
// filesystem ignores case, so a plain exists() would pass `LinqShuffler.cs` for `LINQShuffler.cs`
// there and fail it on Linux; this checks each segment against its folder's listing, the same on
// every machine. A path that leaves root is checked as it is.
export function existsExact(root: string, rel: string): boolean {
  const n = normalize(rel);
  if (isAbsolute(n) || n === ".." || n.startsWith(`..${sep}`) || n.startsWith("../")) return existsSync(join(root, n));
  let dir = root;
  for (const seg of n.split(/[\\/]/).filter((x) => x && x !== ".")) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return false;
    }
    if (!names.includes(seg)) return false;
    dir = join(dir, seg);
  }
  return existsSync(dir);
}

export function readText(path: string): string {
  return readFileSync(path, "utf8");
}

export function nowIso(): string {
  const fixed = process.env.SA_READINESS_NOW;
  if (fixed) return new Date(fixed).toISOString();
  return new Date().toISOString();
}

export function today(): string {
  return nowIso().slice(0, 10);
}

export function addDays(isoDate: string, days: number): string {
  const d = new Date(isoDate.length === 10 ? isoDate + "T00:00:00Z" : isoDate);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// The start of a window of `days` days ending today, as UTC midnight with its zone, for git's
// --since. Git reads a bare date as that date at the machine's current time of day, so the window's
// edge would move with the wall clock even when SA_READINESS_NOW sets the date.
export function windowStart(days: number): string {
  return `${addDays(today(), -days)}T00:00:00Z`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function fmtDate(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-");
  return `${MONTHS[Number(m) - 1]} ${Number(d)}, ${y}`;
}

export function fmtShortDate(iso: string): string {
  const [, m, d] = iso.slice(0, 10).split("-");
  return `${MONTHS[Number(m) - 1]} ${Number(d)}`;
}

export function randomHex(bytes: number): string {
  return randomBytes(bytes).toString("hex");
}

export function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

export function pct(n: number, d: number): number {
  return d === 0 ? 0 : Math.round((n / d) * 100);
}

export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

// Near V8's string limit, so a long `git log` on a large repo fails loudly instead of quietly
// returning nothing at 64 MB.
const GIT_MAX_BUFFER = 512 * 1024 * 1024;

export function git(args: string[], cwd: string, timeoutMs?: number): GitResult {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER, ...(timeoutMs ? { timeout: Math.max(1, timeoutMs) } : {}) });
  const stderr = r.error && (r.error as NodeJS.ErrnoException).code === "ENOBUFS" ? `git ${args[0]} printed more than ${GIT_MAX_BUFFER / 1024 / 1024} MB` : (r.stderr ?? "");
  return { ok: r.status === 0 && !r.error, stdout: r.stdout ?? "", stderr };
}

export function isShallow(repo: string): boolean {
  return git(["rev-parse", "--is-shallow-repository"], repo).stdout.trim() === "true";
}

// The last commit date of each file, from one `git log` walk instead of one process per file.
// Files the walk didn't reach within maxCommits (or the time bound) are left out.
export function lastChanged(repo: string, files: string[], opts: { commit?: string; under?: string; maxCommits?: number; timeoutMs?: number } = {}): Map<string, string> {
  const want = new Set(files);
  const out = new Map<string, string>();
  if (!want.size) return out;
  const args = ["log", opts.commit ?? "HEAD", "--no-renames", "--name-only", "--format=@@%cI", "-n", String(opts.maxCommits ?? 5000)];
  if (opts.under && opts.under !== ".") args.push("--", opts.under);
  const r = git(args, repo, opts.timeoutMs);
  let date = "";
  for (const line of r.stdout.split("\n")) {
    if (line.startsWith("@@")) date = line.slice(2);
    else if (line && want.has(line) && !out.has(line)) {
      out.set(line, date);
      if (out.size === want.size) break;
    }
  }
  return out;
}

const GLOB_CHARS = /[*?{[]/;

const escapeRe = (s: string) => s.replace(/[.+^$()|[\]\\{}]/g, "\\$&");

function segmentRegex(seg: string): string {
  let s = "";
  for (let j = 0; j < seg.length; j++) {
    const ch = seg[j];
    const end = ch === "{" ? seg.indexOf("}", j) : -1;
    if (ch === "*") s += "[^/]*";
    else if (ch === "?") s += "[^/]";
    else if (end > j) {
      s += `(?:${seg.slice(j + 1, end).split(",").map(segmentRegex).join("|")})`;
      j = end;
    } else s += escapeRe(ch);
  }
  return s;
}

// `**` is zero or more folders, so `packages/**` also matches `packages` and `**/app` matches `app`.
function globRegex(pattern: string): RegExp {
  const segs = pattern.split("/");
  if (segs.length === 1 && segs[0] === "**") return /^.*$/;
  let re = "";
  segs.forEach((seg, i) => {
    if (seg === "**") re += i === 0 ? "(?:[^/]+/)*" : "(?:/[^/]+)*";
    else re += (i === 0 || (i === 1 && segs[0] === "**") ? "" : "/") + segmentRegex(seg);
  });
  return new RegExp(`^${re}$`);
}

// Workspace folders an npm, Yarn or pnpm `workspaces` list names: `*`, `**` at any depth, `?`,
// `{a,b}`, and `!` exclusions, which apply whatever their position in the list. `accept` filters
// the folders a glob reaches, such as to those with a package.json.
export function workspaceDirs(tree: string, patterns: string[], accept: (dir: string) => boolean = () => true): string[] {
  const clean = (p: string) => {
    const t = p.trim();
    if (t === "." || /^\.\/+$/.test(t)) return ".";
    return t.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  };
  const include = patterns.filter((p) => !p.trim().startsWith("!")).map(clean).filter(Boolean);
  const exclude = patterns.filter((p) => p.trim().startsWith("!")).map((p) => globRegex(clean(p.trim().slice(1))));
  const found = new Set<string>();
  const dirs: string[] = [];
  const walk = (rel: string, depth: number) => {
    if (depth > 12) return;
    let names: string[];
    try {
      names = readdirSync(rel ? join(tree, rel) : tree).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (SKIP_DIRS.has(name)) continue;
      const child = rel ? `${rel}/${name}` : name;
      let st;
      try {
        st = statSync(join(tree, child));
      } catch {
        continue;
      }
      if (!st.isDirectory()) continue;
      dirs.push(child);
      walk(child, depth + 1);
    }
  };
  let walked = false;
  for (const p of include) {
    if (!GLOB_CHARS.test(p)) {
      if (statOrNull(join(tree, p))?.isDirectory()) found.add(p);
      continue;
    }
    if (!walked) {
      walk("", 0);
      walked = true;
    }
    const re = globRegex(p);
    for (const d of dirs) if (re.test(d)) found.add(d);
  }
  return [...found].filter((d) => !exclude.some((re) => re.test(d)) && accept(d)).sort();
}

export function gitOrThrow(args: string[], cwd: string): string {
  const r = git(args, cwd);
  if (!r.ok) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.trim()}`);
  return r.stdout;
}

const SKIP_DIRS = new Set([".git", "node_modules", ".agent-readiness", ".venv", "venv", "__pycache__", "dist", "build", "coverage"]);
// Build output folder names. The audit tree is a clean checkout, so one there was committed, and the
// scan lists it to find a project that lives in one, such as services/build.
const OUTPUT_DIRS = new Set(["dist", "build"]);

export const MAX_FILES = 50000;

export function listFiles(root: string, opts: { includeHidden?: boolean; maxFiles?: number } = {}): string[] {
  return listFilesScoped(root, opts).files;
}

// Folder by folder, shallowest first, so a file cap drops the deepest files of every top-level folder
// rather than whole folders that sort late, such as fs/, kernel/ and mm/ after drivers/. The files
// come back in a depth-first walk's order. `cut` names the top-level folders the cap left partly unlisted.
export function listFilesScoped(root: string, opts: { includeHidden?: boolean; maxFiles?: number; outputDirs?: boolean } = {}): { files: string[]; cut: string[] } {
  const out: string[] = [];
  const max = opts.maxFiles ?? MAX_FILES;
  const cut = new Set<string>();
  const top = (rel: string) => rel.split(sep)[0];
  const queue: string[] = [""];
  for (let q = 0; q < queue.length; q++) {
    const rel = queue[q];
    let entries: string[];
    try {
      entries = readdirSync(rel ? join(root, rel) : root).sort();
    } catch {
      continue;
    }
    for (let i = 0; i < entries.length; i++) {
      const name = entries[i];
      if (SKIP_DIRS.has(name) && !(opts.outputDirs && OUTPUT_DIRS.has(name))) continue;
      const child = rel ? join(rel, name) : name;
      let st;
      if (out.length >= max) {
        if (rel) cut.add(top(child));
        else if ((st = statOrNull(join(root, child)))?.isDirectory()) cut.add(child);
        continue;
      }
      st = statOrNull(join(root, child));
      if (!st) continue;
      if (st.isDirectory()) queue.push(child);
      else if (st.isFile()) out.push(child);
    }
  }
  const files = out.map((f) => f.split(sep).join("/"));
  const segs = new Map(files.map((f) => [f, f.split("/")]));
  files.sort((a, b) => {
    const x = segs.get(a)!;
    const y = segs.get(b)!;
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return x.length - y.length;
  });
  return { files: files.map((f) => f.split("/").join(sep)), cut: [...cut].sort() };
}

function statOrNull(path: string): ReturnType<typeof statSync> | null {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

// A repo-wide step names "the repo" in prose, and its commands take no --component.
export function fill(template: string, vars: Record<string, string | number>): string {
  const out = template.replace(/\{(\w+)\}/g, (match, key: string) => (key in vars ? String(vars[key]) : match));
  return vars.component === "the repo" ? out.replace(/ --component the repo\b/g, "") : out;
}

export function fail(message: string, code = 1): never {
  const err = new Error(message) as Error & { exitCode: number };
  err.exitCode = code;
  throw err;
}

// The line printed for an error. fail() and a failed git or gh call raise a message for the reader;
// a RangeError, TypeError and the like is a bug in the scripts, so it names the error and the first
// frame inside them, which a bare "Invalid array length" never tells a reader or a bug report.
export function errorLine(e: Error & { exitCode?: number }): string {
  if (e.exitCode !== undefined || e.name === "Error" || !e.name) return e.message;
  const frame = (e.stack ?? "").split("\n").map((l) => l.match(/\/(scripts\/(?:lib\/)?[^\s:()]+\.ts):(\d+)/)).find(Boolean);
  const where = frame ? ` at ${frame[1]}:${frame[2]}` : "";
  return `internal error (${e.name}: ${e.message}${where}). This is a bug in the readiness scripts; please report it with this line.`;
}

// How to add one missing toolchain pin, from its description: each names its own file, as in
// "the Rust toolchain (rust-toolchain.toml)" or "the pnpm version (packageManager in package.json)",
// so a Rust or Go repo is never told to edit a package.json it doesn't have.
export function pinAdvice(missing: string): string {
  if (/\bNode\b/.test(missing)) return "add `.nvmrc` with the Node major version, or `engines.node` in `package.json`";
  const where = missing.match(/\(([^)]+)\)/)?.[1];
  if (!where) return `pin ${missing}`;
  const subject = missing.replace(/\s*\([^)]*\)/, "");
  const field = where.match(/^(.+?) in (\S+)$/);
  if (field) {
    const keys = field[1].split(/\s+or\s+/).map((k) => `\`${k.trim()}\``).join(" or ");
    return `set ${keys} in \`${field[2]}\` for ${subject}`;
  }
  return /^\S+$/.test(where) ? `add \`${where}\` for ${subject}` : `add ${where} for ${subject}`;
}

// Where the missing pins go, for a finding's location: the files they name.
export function pinLocation(missing: string[]): string {
  const files = missing
    .map((m) => {
      if (/\bNode\b/.test(m)) return ".nvmrc";
      const where = m.match(/\(([^)]+)\)/)?.[1] ?? "";
      if (!where) return "";
      const inFile = where.match(/\bin (\S+)$/);
      if (inFile) return inFile[1];
      if (/^\S+$/.test(where)) return where;
      return where.match(/\b(?:mvnw|gradlew|\.[a-z0-9_./-]+|[a-z0-9_-]+\.[a-z0-9_.-]+)\b/i)?.[0] ?? "";
    })
    .filter(Boolean);
  return [...new Set(files)].join(" / ") || "toolchain pin";
}

export function uniq<T>(items: T[]): T[] {
  return [...new Set(items)];
}

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

// The file's path with every symlink resolved, relative to the tree, or null when it leaves the tree.
export function inTreePath(tree: string, file: string): string | null {
  try {
    const rel = relative(realpathSync(tree), realpathSync(join(tree, file)));
    return rel.startsWith("..") || isAbsolute(rel) ? null : rel.split(sep).join("/");
  } catch {
    return null;
  }
}

// Reads a regular, non-symlink file strictly contained inside `tree`, returning null if missing,
// a symlink, not a regular file, or resolving outside the repository root.
export function readInTreeRegularFile(tree: string, rel: string): string | null {
  try {
    const full = containedPath(tree, [rel], rel);
    if (!inTreePath(tree, rel)) return null;
    const st = lstatSync(full);
    if (st.isSymbolicLink() || !st.isFile()) return null;
    return readFileSync(full, "utf8");
  } catch {
    return null;
  }
}

// Cut at a word boundary, so a message never ends mid-URL.
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(" "), max / 2)).replace(/[\s,;:]+$/, "")} …`;
}

// The number the last match of `re` captures, or null.
export function lastNumber(text: string, re: RegExp): number | null {
  const all = [...text.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g"))];
  return all.length ? Number(all[all.length - 1][1]) : null;
}

export const MAX_TOPIC_LENGTH = 160;

// Sanitizes a user-supplied semantic topic/intent label: strips ANSI escape sequences and control
// characters, collapses newlines and whitespace into single spaces, and bounds length cleanly.
// Topic metadata is never interpolated into shell commands.
export function sanitizeTopic(raw: string): string {
  const cleaned = raw
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001F\u007F-\u009F]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) fail('--topic needs a non-empty label (for example `--topic "Notification updates"`).');
  return cleaned.length > MAX_TOPIC_LENGTH ? cleaned.slice(0, MAX_TOPIC_LENGTH).trimEnd() : cleaned;
}
