import { spawn } from "node:child_process";
import { mark } from "./marks.ts";
import { accessSync, chmodSync, constants as fsConstants, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { constants, userInfo } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { SECRET_ENV_NAME, SUDO, insideString } from "./patterns.ts";
import { onTeardown, tempDir } from "./teardown.ts";
import type { TempDir } from "./teardown.ts";
import { ensureDir, existsExact } from "./util.ts";

export interface RunOutcome {
  exitCode: number | null;
  timedOut: boolean;
  byBudget?: boolean;
  durationMs: number;
  output: string;
}

const PASS_THROUGH = ["PATH", "LANG", "LC_ALL", "TERM", "TZ", "USER", "LOGNAME", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];

export interface EnvOptions {
  registryEnv?: string[];
  inheritEnv?: boolean;
  extra?: Record<string, string>;
  // Skip sudo stubbing/refusal on auto-detected disposable Cursor Cloud Agent VMs.
  allowSudo?: boolean;
  // Forward preinstalled toolchain homes (RUSTUP_HOME, GOROOT, etc.) only on disposable VMs, so
  // non-disposable host runs don't silently write into the user's real ~/.rustup / toolchain homes.
  disposableVm?: boolean;
  // Override PATH used when deciding whether to install corepack fallback shims (mainly for tests).
  pathEnv?: string;
}

function hasExecutableOnPath(name: string, pathEnv: string | undefined): boolean {
  for (const dir of (pathEnv ?? "/usr/bin:/bin").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    try {
      accessSync(candidate, fsConstants.X_OK);
      if (statSync(candidate).isFile()) return true;
    } catch {
      // Not executable here; continue searching PATH.
    }
  }
  return false;
}

export const SUDO_SHIM_MARK = mark("sudo refused on the host");

// A script the contract calls can still reach for sudo, so the host PATH answers it first.
function sudoShim(bin: string): void {
  writeFileSync(join(bin, "sudo"), `#!/usr/bin/env bash\necho "${SUDO_SHIM_MARK}: the audit only runs sudo inside a container" >&2\nexit 126\n`);
  chmodSync(join(bin, "sudo"), 0o755);
}

// Credentials that reach past the repo: a cloud account, GitHub through gh, an SSH agent. Even with
// --inherit-env they stay out of host runs unless --registry-env names one.
export const ACCOUNT_CREDENTIAL = /^(AWS_|AZURE_|GOOGLE_APPLICATION_CREDENTIALS$|CLOUDSDK_|GH_|GITHUB_TOKEN$|GITLAB_TOKEN$|SSH_AUTH_SOCK$|SSH_AGENT_PID$|KUBECONFIG$|DOCKER_CONFIG$|NPM_CONFIG_USERCONFIG$|npm_config_userconfig$|VAULT_TOKEN$|OP_SESSION_|CURSOR_API_KEY$)/;

// Additional secret-named variables stripped under --inherit-env unless explicitly named in
// --registry-env: payment/AI keys and remote database/service connection strings.
export const INHERITED_SECRET_ENV = /^(STRIPE_|OPENAI_|ANTHROPIC_|DATABASE_URL$|.*_(?:DSN|CONNECTION_STRING)$)/i;

export function isInheritedSecretEnv(name: string): boolean {
  return ACCOUNT_CREDENTIAL.test(name) || SECRET_ENV_NAME.test(name) || INHERITED_SECRET_ENV.test(name);
}

// Git config the host's shell injects on the command line (Cursor Cloud Agent VMs set
// GIT_CONFIG_COUNT=1 with a KEY_0/VALUE_0 pair). It is one unit: the secret filter would take
// GIT_CONFIG_KEY_0 and leave a count with no key, and every git command, the audit's identity check
// among them, then fails with "missing config key". Its values can carry auth headers, and the audit
// sets its own git config, so none of it reaches the repo's commands.
export const HOST_GIT_CONFIG_ENV = /^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+|PARAMETERS)$/;

// Where installed toolchains live, which a throwaway HOME would otherwise hide: rustup's cargo and
// rustc proxies find no toolchain without RUSTUP_HOME ("rustup could not choose a version of cargo
// to run"). These name installed tools only; caches, such as cargo's registry under CARGO_HOME, stay
// in the throwaway home, so an install still starts clean.
export const TOOLCHAIN_HOMES = ["RUSTUP_HOME", "GOROOT", "JAVA_HOME", "DOTNET_ROOT", "PYENV_ROOT", "RBENV_ROOT", "NVM_DIR", "FNM_DIR", "VOLTA_HOME", "ASDF_DIR", "ASDF_DATA_DIR", "MISE_DATA_DIR", "SDKMAN_DIR"];

// The toolchain homes to carry into a throwaway home: those this shell sets, plus common default
// install locations (~/.rustup, ~/.nvm, ~/.local/share/fnm, ~/.fnm) when present on disk.
export function toolchainHomes(env: Record<string, string | undefined> = process.env, exists: (p: string) => boolean = existsSync): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of TOOLCHAIN_HOMES) {
    const v = env[key];
    if (v) out[key] = v;
  }
  const home = env["HOME"];
  if (!out["RUSTUP_HOME"] && home && exists(join(home, ".rustup", "toolchains"))) out["RUSTUP_HOME"] = join(home, ".rustup");
  if (!out["NVM_DIR"] && home && exists(join(home, ".nvm", "nvm.sh"))) out["NVM_DIR"] = join(home, ".nvm");
  if (!out["FNM_DIR"] && home) {
    if (exists(join(home, ".local", "share", "fnm"))) out["FNM_DIR"] = join(home, ".local", "share", "fnm");
    else if (exists(join(home, ".fnm"))) out["FNM_DIR"] = join(home, ".fnm");
  }
  return out;
}

// Names that scrubbedEnv({ inheritEnv: true }) strips unless whitelisted in --registry-env.
export function strippedInheritedEnv(env: Record<string, string | undefined> = process.env, registryEnv: string[] = []): string[] {
  const named = new Set(registryEnv);
  return Object.keys(env)
    .filter((k) => env[k] !== undefined && !k.startsWith("SA_") && (HOST_GIT_CONFIG_ENV.test(k) || (!named.has(k) && isInheritedSecretEnv(k))))
    .sort();
}

// Each throwaway home by its path, so the executor that made one removes it when it closes. One
// still open when the process stops is removed then.
const homes = new Map<string, TempDir>();
const sudoAllowedHomes = new Set<string>();

export function disposeHome(env: Record<string, string>): void {
  const t = homes.get(env.HOME);
  sudoAllowedHomes.delete(env.HOME);
  if (!t) return;
  homes.delete(env.HOME);
  t.dispose();
}

export function scrubbedEnv(opts: EnvOptions = {}): Record<string, string> {
  const t = tempDir("readiness-home-");
  const home = t.path;
  homes.set(home, t);
  if (opts.allowSudo) sudoAllowedHomes.add(home);
  const fallbackUser = (() => {
    try {
      return userInfo().username || "readiness";
    } catch {
      return "readiness";
    }
  })();
  if (opts.inheritEnv) {
    const all: Record<string, string> = {};
    const named = new Set(opts.registryEnv ?? []);
    // The audit's own settings, the seal key among them, never reach the repo's code.
    // Secret-named variables are stripped unless explicitly whitelisted in --registry-env.
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !k.startsWith("SA_") && !HOST_GIT_CONFIG_ENV.test(k) && (named.has(k) || !isInheritedSecretEnv(k))) all[k] = v;
    }
    if (all.TERM?.toLowerCase() === "dumb") all.TERM = "xterm-256color";
    if (!all.USER) all.USER = fallbackUser;
    if (!all.LOGNAME) all.LOGNAME = all.USER;
    const bin = join(home, "bin");
    ensureDir(bin);
    if (!opts.allowSudo) sudoShim(bin);
    // A throwaway home, so ~/.ssh, ~/.aws, ~/.npmrc and gh's login aren't where the repo looks.
    ensureDir(join(home, "tmp"));
    return { ...(opts.disposableVm ? toolchainHomes() : {}), ...all, ...homeEnv(home), PATH: `${bin}:${opts.pathEnv ?? all.PATH ?? "/usr/bin:/bin"}`, ...(opts.extra ?? {}) };
  }
  const env: Record<string, string> = opts.disposableVm ? { ...toolchainHomes() } : {};
  for (const key of PASS_THROUGH) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }
  if (!env.USER) env.USER = fallbackUser;
  if (!env.LOGNAME) env.LOGNAME = env.USER;
  // Cloud Agent VMs commonly export TERM=dumb; normalize explicit dumb TERM to xterm-256color
  // while leaving unset TERM unset (matching GitHub Actions and clean containers).
  if (env.TERM?.toLowerCase() === "dumb") env.TERM = "xterm-256color";
  for (const key of opts.registryEnv ?? []) {
    const v = process.env[key];
    if (v !== undefined) env[key] = v;
  }
  ensureDir(join(home, "cache"));
  const bin = join(home, "bin");
  ensureDir(bin);
  const basePath = opts.pathEnv ?? env.PATH ?? "/usr/bin:/bin";
  // Only add corepack fallback shims when the package manager binary is not already preinstalled
  // on PATH, so working global pnpm/yarn binaries on Cloud Agent VMs are never shadowed.
  if (hasExecutableOnPath("corepack", basePath)) {
    for (const pm of ["pnpm", "yarn"]) {
      if (!hasExecutableOnPath(pm, basePath)) {
        writeFileSync(join(bin, pm), `#!/usr/bin/env bash\nexec corepack ${pm} "$@"\n`);
        chmodSync(join(bin, pm), 0o755);
      }
    }
  }
  if (!opts.allowSudo) sudoShim(bin);
  env.PATH = `${bin}:${basePath}`;
  Object.assign(env, homeEnv(home), { CI: "1" });
  ensureDir(env.TMPDIR);
  return { ...env, ...(opts.extra ?? {}) };
}

// Every cache in the throwaway home. pnpm's store goes there too: left to itself, pnpm puts it at
// the root of the work tree's filesystem when that differs from the home's.
function homeEnv(home: string): Record<string, string> {
  return {
    HOME: home,
    TMPDIR: join(home, "tmp"),
    XDG_CACHE_HOME: join(home, "cache"),
    npm_config_cache: join(home, "cache", "npm"),
    npm_config_store_dir: join(home, "cache", "pnpm-store"),
    pnpm_config_store_dir: join(home, "cache", "pnpm-store"),
    npm_config_update_notifier: "false",
    PIP_CACHE_DIR: join(home, "cache", "pip"),
    CARGO_HOME: join(home, "cache", "cargo"),
    COREPACK_HOME: join(home, "cache", "corepack"),
    COREPACK_ENABLE_DOWNLOAD_PROMPT: "0",
  };
}

const MAX_OUTPUT = 1024 * 1024;
const MAX_SCRIPT_BYTES = 256 * 1024;
const SUDO_GLOBAL = new RegExp(SUDO.source, "g");

export interface SudoHit {
  where: string;
  line?: number;
}

// Strips an unquoted trailing `# ...` shell comment from a single line.
function stripShellComment(line: string): string {
  for (let i = 0; i < line.length; i++) {
    if (line[i] === "#" && (i === 0 || /\s/.test(line[i - 1])) && !insideString(line, i)) return line.slice(0, i);
  }
  return line;
}

function lineInvokesSudo(line: string): boolean {
  const code = stripShellComment(line);
  if (!code.trim()) return false;
  SUDO_GLOBAL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SUDO_GLOBAL.exec(code))) {
    const sudoAt = m.index + m[1].length;
    if (!insideString(code, sudoAt)) return true;
  }
  return false;
}

// Extracts shell script paths invoked by one shell line (`bash foo.sh`, `sh -e ./x.sh`, `./x.sh`,
// `source x.sh`, `. ./x.sh`).
function referencedScripts(line: string): string[] {
  const code = stripShellComment(line);
  const out: string[] = [];
  const clean = (raw: string) => raw.replace(/^["']|["']$/g, "").trim();
  for (const m of code.matchAll(/(?:^|[\s;&|(`])(?:\/(?:usr\/)?bin\/)?(?:ba|z|da|k)?sh\s+((?:-[A-Za-z0-9+]+\s+)*)(?!-c\b)([^\s;&|)`]+)/g)) {
    const target = clean(m[2]);
    if (target && !target.startsWith("-")) out.push(target);
  }
  for (const m of code.matchAll(/(?:^|[\s;&|(`])(?:source|\.)\s+([^\s;&|)`]+)/g)) {
    const target = clean(m[1]);
    if (target && !target.startsWith("-")) out.push(target);
  }
  for (const m of code.matchAll(/(?:^|[\s;&|(`])(\.\/[^\s;&|)`"']+|(?:scripts|bin)\/[^\s;&|)`"']+\.(?:sh|bash|zsh))/g)) {
    const target = clean(m[1]);
    if (target) out.push(target);
  }
  return [...new Set(out)];
}

// Extracts inline `sh -c "..."` / `bash -c '...'` payloads to inspect before execution.
function inlineShellPayloads(line: string): string[] {
  const code = stripShellComment(line);
  const out: string[] = [];
  for (const m of code.matchAll(/(?:ba|z|da|k)?sh\s+(?:-[A-Za-z0-9+]+\s+)*-c\s+(?:"([^"]+)"|'([^']+)')/g)) {
    const body = m[1] ?? m[2];
    if (body) out.push(body);
  }
  return out;
}

function readSmallText(filePath: string): string | null {
  try {
    if (!existsSync(filePath)) return null;
    const st = statSync(filePath);
    if (!st.isFile() || st.size > MAX_SCRIPT_BYTES) return null;
    const buf = readFileSync(filePath);
    // Skip binary executables (NUL byte in first 512 bytes).
    if (buf.subarray(0, 512).includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

// Inspects a script file (and nested scripts it invokes, up to depth 3) for unquoted `sudo` calls
// before execution starts so no pre-sudo side effects run on the host.
export function scriptUsesSudo(scriptPath: string, visited: Set<string> = new Set(), depth = 0, label = scriptPath): SudoHit | null {
  if (depth > 3) return null;
  const abs = resolve(scriptPath);
  if (visited.has(abs)) return null;
  visited.add(abs);
  const text = readSmallText(abs);
  if (text === null) return null;
  const lines = text.split("\n");
  const baseDir = resolve(abs, "..");
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (/^\s*#/.test(raw)) continue;
    if (lineInvokesSudo(raw)) return { where: label, line: i + 1 };
    for (const inline of inlineShellPayloads(raw)) {
      if (lineInvokesSudo(inline)) return { where: label, line: i + 1 };
    }
    for (const ref of referencedScripts(raw)) {
      const candidate = existsSync(resolve(baseDir, ref)) ? resolve(baseDir, ref) : resolve(ref);
      const nested = scriptUsesSudo(candidate, visited, depth + 1, ref);
      if (nested) return nested;
    }
  }
  return null;
}

function packageScriptBody(cwd: string, scriptName: string): string | null {
  const text = readSmallText(join(cwd, "package.json"));
  if (!text) return null;
  try {
    const pkg = JSON.parse(text) as { scripts?: Record<string, unknown> };
    const body = pkg?.scripts?.[scriptName];
    return typeof body === "string" ? body : null;
  } catch {
    return null;
  }
}

function makeTargetRecipe(cwd: string, target: string): { file: string; lines: { line: number; text: string }[] } | null {
  for (const name of ["GNUmakefile", "makefile", "Makefile"]) {
    if (!existsExact(cwd, name)) continue;
    const text = readSmallText(join(cwd, name));
    if (!text) continue;
    const all = text.split("\n");
    const esc = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const at = all.findIndex((l) => new RegExp(`^${esc}\\s*:(?!=)`).test(l));
    if (at < 0) continue;
    const out: { line: number; text: string }[] = [];
    for (let i = at + 1; i < all.length; i++) {
      if (!/^\t/.test(all[i])) break;
      out.push({ line: i + 1, text: all[i].replace(/^\t[@-]*/, "") });
    }
    return { file: name, lines: out };
  }
  return null;
}

// Inspects a host command and any local script, package.json script, or Make recipe it invokes for
// `sudo` before spawning a child process.
export function findSudoInCommand(command: string, cwd: string, visited: Set<string> = new Set(), depth = 0): SudoHit | null {
  if (depth > 3) return null;
  if (lineInvokesSudo(command)) return { where: "command" };
  for (const inline of inlineShellPayloads(command)) {
    const hit = findSudoInCommand(inline, cwd, visited, depth + 1);
    if (hit) return hit;
  }
  for (const ref of referencedScripts(command)) {
    const hit = scriptUsesSudo(resolve(cwd, ref), visited, depth + 1, ref);
    if (hit) return hit;
  }
  const pm = command.match(/(?:^|[\s;&|(`])(?:corepack\s+)?(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9:._-]+)(?:\s|$|;|&|\|)/);
  if (pm) {
    const body = packageScriptBody(cwd, pm[1]);
    if (body) {
      const hit = findSudoInCommand(body, cwd, visited, depth + 1);
      if (hit) return hit.where === "command" ? { where: `package.json scripts.${pm[1]}` } : hit;
    }
  }
  const mk = command.match(/(?:^|[\s;&|(`])make(?:\s+-[A-Za-z]+)*(?:\s+([A-Za-z0-9._/-]+))?(?:\s|$|;|&|\|)/);
  if (mk && mk[1]) {
    const recipe = makeTargetRecipe(cwd, mk[1]);
    if (recipe) {
      for (const entry of recipe.lines) {
        const hit = findSudoInCommand(entry.text, cwd, visited, depth + 1);
        if (hit) return hit.where === "command" ? { where: `${recipe.file}:${entry.line}` } : hit;
      }
    }
  }
  return null;
}

// Ends process groups that may still hold something a command left running, such as a server its
// start step put in the background. A group already gone is skipped.
export function endGroups(groups: Set<number>): void {
  for (const pgid of groups) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  groups.clear();
}

// groups: where to note the command's process group, so its owner can end what it left running.
export function runCommand(command: string, cwd: string, env: Record<string, string>, timeoutSec: number, groups?: Set<number>, opts?: { refuseSudo?: boolean }): Promise<RunOutcome> {
  const refuseSudo = opts?.refuseSudo ?? (homes.has(env.HOME) && !sudoAllowedHomes.has(env.HOME));
  if (refuseSudo) {
    const sudoHit = findSudoInCommand(command, cwd);
    if (sudoHit) {
      const loc = sudoHit.line ? `${sudoHit.where}:${sudoHit.line}` : sudoHit.where;
      return Promise.resolve({
        exitCode: 126,
        timedOut: false,
        durationMs: 0,
        output: `${SUDO_SHIM_MARK}: refused before execution started (${loc} invokes sudo; the audit only runs sudo inside a container)\n`,
      });
    }
  }
  return new Promise((resolve) => {
    const started = Date.now();
    // pipefail, as CI shells run, so `tests | tee` fails when the tests do.
    const child = spawn("bash", ["-o", "pipefail", "-c", command], { cwd, env, stdio: ["ignore", "pipe", "pipe"], detached: true });
    if (child.pid && groups) groups.add(child.pid);
    // Its own process group outlives this process, so a stopped audit ends the group too.
    const drop = onTeardown(() => {
      if (child.pid && child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    });
    let output = "";
    let timedOut = false;
    const onData = (chunk: Buffer) => {
      if (output.length < MAX_OUTPUT) output += chunk.toString("utf8");
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    }, timeoutSec * 1000);
    // A process killed by a signal, such as the kernel's out-of-memory killer, exits as a shell
    // reports it: 128 plus the signal's number.
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      drop();
      resolve({ exitCode: timedOut ? null : (code ?? (signal ? 128 + constants.signals[signal] : null)), timedOut, durationMs: Date.now() - started, output });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      drop();
      resolve({ exitCode: 127, timedOut: false, durationMs: Date.now() - started, output: output + String(err) });
    });
  });
}
