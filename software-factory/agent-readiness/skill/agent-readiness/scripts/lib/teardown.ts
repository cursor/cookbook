import { spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { constants, hostname, tmpdir } from "node:os";
import { join } from "node:path";

// What a run must undo when it stops early: its containers, its process groups and its temp folders.
// Each is undone on SIGINT, SIGTERM or SIGHUP and when the process exits, crash or not, so pressing
// Stop, a shell timeout or a cancelled CI job leaves nothing running and no copy of the repo behind.

const tasks = new Map<number, () => void>();
let next = 0;
let installed = false;

export const TEARDOWN_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

function install(): void {
  if (installed) return;
  installed = true;
  process.on("exit", runTeardown);
  for (const sig of TEARDOWN_SIGNALS) {
    process.on(sig, () => {
      runTeardown();
      process.exit(128 + constants.signals[sig]);
    });
  }
}

// Registers an undo step; the returned function drops it once the thing is gone the normal way.
export function onTeardown(fn: () => void): () => void {
  install();
  const id = next++;
  tasks.set(id, fn);
  return () => {
    tasks.delete(id);
  };
}

// Newest first, as the container that mounts a folder has to go before the folder.
export function runTeardown(): void {
  for (const [id, fn] of [...tasks.entries()].reverse()) {
    tasks.delete(id);
    try {
      fn();
    } catch {
      // Undo what else can be undone.
    }
  }
}

export function pendingTeardown(): number {
  return tasks.size;
}

// The file in each of a run's temp folders that names the process that made it.
export const OWNER_FILE = ".readiness-owner.json";
// The file in every temp folder an audit made, kept for the folder's life, so `readiness cleanup`
// removes only those and never someone's own folder that happens to start with "readiness-".
export const TEMP_MARK = ".agent-readiness-temp";

interface Owner {
  pid: number;
  host: string;
}

export interface TempDir {
  path: string;
  dispose(): void;
  // Keeps the folder past this process, as a draft's tree is kept between commands.
  keep(): void;
}

const RETRYABLE_RM = new Set(["EACCES", "EPERM", "ENOTEMPTY", "EBUSY"]);

// Grants owner read/write/search on every directory under `root` without following symlinks, so
// recursive removal can clear read-only caches (such as Go's 0555 module cache) without touching
// symlink targets outside the tree.
function makeDirsWritable(root: string): void {
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let st;
    try {
      st = lstatSync(current);
    } catch {
      continue;
    }
    if (!st.isDirectory()) continue;
    if ((st.mode & 0o700) !== 0o700) {
      try {
        chmodSync(current, (st.mode & 0o777) | 0o700);
      } catch {
        // Keep walking siblings even when one directory cannot be chmodded.
      }
    }
    let entries: string[];
    try {
      entries = readdirSync(current);
    } catch {
      continue;
    }
    for (const name of entries) stack.push(join(current, name));
  }
}

// Removes a file or folder tree, including nested read-only directories and files created by build
// or test tools, without following or chmodding symlinks.
export function removeTree(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (!code || !RETRYABLE_RM.has(code)) throw e;
  }
  makeDirsWritable(path);
  rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export function tryRemoveTree(path: string): boolean {
  try {
    removeTree(path);
    return true;
  } catch {
    return false;
  }
}

// A temp folder that is removed when it is disposed of or when the process stops, whichever comes first.
export function tempDir(prefix: string, base: string = tmpdir()): TempDir {
  const path = mkdtempSync(join(base, prefix));
  const owner: Owner = { pid: process.pid, host: hostname() };
  writeFileSync(join(path, OWNER_FILE), JSON.stringify(owner) + "\n");
  writeFileSync(join(path, TEMP_MARK), "");
  const drop = onTeardown(() => {
    tryRemoveTree(path);
  });
  return {
    path,
    dispose: () => {
      if (tryRemoveTree(path)) drop();
    },
    keep: () => {
      drop();
      try {
        rmSync(join(path, OWNER_FILE), { force: true });
      } catch {
        try {
          const st = lstatSync(path);
          if (st.isDirectory()) chmodSync(path, (st.mode & 0o777) | 0o700);
          rmSync(join(path, OWNER_FILE), { force: true });
        } catch {
          // Keep must not abort the audit if the owner file could not be removed.
        }
      }
    },
  };
}

// Whether the process that made something is gone: on this machine, with no process at that id.
// A process of another user still counts as running.
export function ownerGone(pid: number, host: string): boolean {
  if (host !== hostname() || !Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return false;
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// Temp folders a run made and never removed because it was killed before it could: their owner is
// gone, whatever their age. A folder without an owner file is left to `readiness cleanup`.
export function orphanedTempDirs(dir: string = tmpdir()): string[] {
  const out: string[] = [];
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names.filter((n) => n.startsWith("readiness-"))) {
    const full = join(dir, name);
    try {
      const o = JSON.parse(readFileSync(join(full, OWNER_FILE), "utf8")) as Owner;
      if (ownerGone(o.pid, o.host)) out.push(full);
    } catch {
      continue;
    }
  }
  return out;
}

export function removeOrphanedTempDirs(dir: string = tmpdir()): string[] {
  const removed: string[] = [];
  for (const full of orphanedTempDirs(dir)) {
    if (tryRemoveTree(full)) removed.push(`temp folder ${full}`);
  }
  return removed;
}

export interface TrackedProcess {
  pid: number;
  label: string;
  pgid?: number;
}

export function isDeadProcessState(state: string): boolean {
  const trimmed = state.trim();
  return !trimmed || trimmed.startsWith("Z") || trimmed.startsWith("X");
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
  // A terminated child process waiting to be reaped by its parent remains in state Z (zombie)
  // and still answers kill(pid, 0) with 0. Treat zombies as dead, not live orphans.
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const afterComm = stat.slice(stat.lastIndexOf(")") + 1).trim();
      if (isDeadProcessState(afterComm)) return false;
    } catch {
      return false;
    }
  } else if (process.platform !== "win32") {
    const ps = spawnSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8", timeout: 1000 });
    if (!ps.error) {
      if (ps.status !== 0 || isDeadProcessState(ps.stdout)) return false;
    }
  }
  return true;
}

// Terminates a spawned service or process group cleanly (SIGTERM first, then SIGKILL after a short
// synchronous spin wait) and reports whether any tracked process survived.
export function killProcessTree(pid: number, graceMs = 1500, pgid?: number): { killed: boolean; stillAlive: boolean } {
  if (!Number.isInteger(pid) || pid <= 0) return { killed: false, stillAlive: false };
  const signalTarget = (sig: NodeJS.Signals): void => {
    if (pgid && pgid > 0) {
      try {
        process.kill(-pgid, sig);
      } catch {
        // Fall through to direct pid kill if the process group already exited.
      }
    }
    try {
      process.kill(pid, sig);
    } catch {
      // Already exited.
    }
  };
  if (!isProcessAlive(pid)) return { killed: true, stillAlive: false };
  signalTarget("SIGTERM");
  const deadline = Date.now() + Math.max(50, graceMs);
  const shared = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() < deadline && isProcessAlive(pid)) {
    Atomics.wait(shared, 0, 0, 25);
  }
  if (isProcessAlive(pid)) {
    signalTarget("SIGKILL");
    const killDeadline = Date.now() + 500;
    while (Date.now() < killDeadline && isProcessAlive(pid)) {
      Atomics.wait(shared, 0, 0, 25);
    }
  }
  const stillAlive = isProcessAlive(pid);
  return { killed: !stillAlive, stillAlive };
}

export interface ZeroOrphanReport {
  clean: boolean;
  orphans: string[];
}

// Verifies that no tracked background service processes (nor any extra runtime resources reported
// by an optional callback, such as sidecar containers or internal networks) remain alive.
export function verifyZeroOrphans(tracked: TrackedProcess[], extraOrphans?: () => string[]): ZeroOrphanReport {
  const orphans: string[] = [];
  for (const proc of tracked) {
    if (isProcessAlive(proc.pid)) orphans.push(`process ${proc.label} (pid ${proc.pid})`);
  }
  if (extraOrphans) {
    for (const item of extraOrphans()) {
      if (item && !orphans.includes(item)) orphans.push(item);
    }
  }
  return { clean: orphans.length === 0, orphans };
}
