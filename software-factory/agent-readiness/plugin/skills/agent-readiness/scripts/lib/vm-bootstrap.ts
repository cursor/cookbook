import { dirname, join } from "node:path";
import { toolchainFile } from "./languages/rust.ts";
import { VM_DETECT_ENV } from "./proofenv.ts";
import type { Executor } from "./replay.ts";
import type { RunOutcome } from "./run.ts";
import { tempDir } from "./teardown.ts";
import type { TempDir } from "./teardown.ts";
import type { BootstrappedTool, ContractCommand, Profile } from "./types.ts";
import { ensureDir, exists, shellQuote } from "./util.ts";

export const AUTO_BOOTSTRAP_ENV = "SA_READINESS_AUTO_BOOTSTRAP";

const UV_INSTALL_URL = "https://astral.sh/uv/install.sh";
const UV_COMMAND_RE = /(?:^|[\s;&|(])(?:env\s+(?:\S+=\S+\s+)*)?uv\s+(?:sync|run|pip|lock|export|tool|python)\b/;
const MISSING_UV_RE =
  /(?:^|\n)(?:[^\n:]*: line \d+: |[^\n:]*: \d+: |(?:ba)?sh: )?uv: (?:command )?not found\b|(?<![./\w-])(?:`uv`|'uv'|"uv"|\buv\b(?![.\w-]))[ \t]+(?:was |is )?not (?:found|installed|available)\b(?![ \t]+globally\b)/i;
const MISSING_PYTHON_VENV_RE = /ensurepip is not\s+available|No module named venv\b/i;
const EDITION_2024_RE = /feature [`'"]edition2024[`'"] is required|the Cargo feature called [`'"]edition2024[`'"]/i;
const CARGO_LOCK_V4_RE = /lock file version [`'"]?4[`'"]? (?:was found, but this version of Cargo does not understand|requires [`'"]?-Znext-lockfile-bump)/i;
const RUST_MSRV_RE = /cannot be built because it requires rustc ([\d.]+) or newer|rustc [\d.]+ is not supported by the following packages?[\s\S]{0,300}?requires rustc ([\d.]+)/i;

const UV_SETUP_HINT = "Preinstall `uv` in `.cursor/environment.json` (for example `curl -LsSf https://astral.sh/uv/install.sh | sh`) so Cloud Agents start warm.";
const VENV_SETUP_HINT = "Install `python3-venv` (for example `apt-get install -y python3-venv`) or `uv` in `.cursor/environment.json` so Python virtual environments work without runtime bootstrapping.";
const RUST_SETUP_HINT = "Pin the Rust toolchain in `rust-toolchain.toml` and preinstall it in `.cursor/environment.json` so Cloud Agents start warm with the required `rustc`.";

const VENV_ZERO_ARG_FLAGS = new Set([
  "--system-site-packages",
  "--symlinks",
  "--copies",
  "--clear",
  "--upgrade",
  "--without-pip",
  "--upgrade-deps",
  "--without-scm-ignore-files",
]);

// Auto-bootstrap runs ONLY in disposable-VM clean-replay mode (never read-only, never developer
// hosts, never containers, and never when SA_READINESS_VM_DETECT=off or SA_READINESS_AUTO_BOOTSTRAP=off).
export function isAutoBootstrapEnabled(
  ex: Pick<Executor, "where" | "strength" | "unavailable">,
  env: NodeJS.ProcessEnv = process.env,
  tier?: string,
): boolean {
  if (tier === "read-only") return false;
  if (ex.unavailable) return false;
  if (ex.where !== "disposable_vm" || ex.strength !== "clean_replay") return false;
  if (env[VM_DETECT_ENV] === "off") return false;
  const raw = env[AUTO_BOOTSTRAP_ENV]?.trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false" || raw === "no" || raw === "disabled") return false;
  return true;
}

export function commandRequiresUv(command: string): boolean {
  return UV_COMMAND_RE.test(command);
}

export function componentNeedsUv(
  copyDir: string,
  profile: Profile,
  contract: ContractCommand[],
  components: Set<string>,
): boolean {
  const targeted = profile.components.filter((c) => c.assessed && (components.size === 0 || components.has(c.id)));
  const hasPython = targeted.some((c) => c.language === "py");
  for (const c of targeted) {
    if (c.packageManager === "uv" || c.stack === "uv" || c.stack === "uv-workspace") return true;
    if (c.language === "py" && exists(join(copyDir, c.path, "uv.lock"))) return true;
  }
  if (hasPython && exists(join(copyDir, "uv.lock"))) return true;
  return contract.some(
    (cmd) =>
      (cmd.component === "*" || components.size === 0 || components.has(cmd.component)) &&
      cmd.kind !== "doctor" &&
      commandRequiresUv(cmd.command),
  );
}

export function isMissingUvError(output: string): boolean {
  return MISSING_UV_RE.test(output);
}

export function isMissingPythonVenvError(output: string): boolean {
  return MISSING_PYTHON_VENV_RE.test(output);
}

function readShellToken(s: string, start: number): { raw: string; end: number } | null {
  let i = start;
  while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
  if (i >= s.length || /[;&|)\n<>]/.test(s[i])) return null;
  const tokStart = i;
  const ch = s[i];
  if (ch === "'" || ch === '"') {
    i++;
    while (i < s.length && s[i] !== ch) i++;
    if (i >= s.length) return null;
    i++;
    if (i < s.length && !/[\s;&|)\n<>]/.test(s[i])) return null;
    return { raw: s.slice(tokStart, i), end: i };
  }
  while (i < s.length && !/[\s;&|)\n<>]/.test(s[i])) i++;
  return { raw: s.slice(tokStart, i), end: i };
}

function unwrapQuotes(tok: string): string {
  if ((tok.startsWith("'") && tok.endsWith("'") && tok.length >= 2) || (tok.startsWith('"') && tok.endsWith('"') && tok.length >= 2)) {
    return tok.slice(1, -1);
  }
  return tok;
}

function isSafeRelativeVenvDir(rawDir: string): boolean {
  if (!rawDir || rawDir.startsWith("/") || rawDir.startsWith("~") || rawDir.startsWith("-")) return false;
  const normalized = rawDir.startsWith("./") ? rawDir.slice(2) : rawDir;
  if (!normalized || !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(normalized)) return false;
  const segments = normalized.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function matchBalancedParens(s: string, openIdx: number): number {
  if (s[openIdx] !== "(") return -1;
  let depth = 0;
  let quote: "'" | '"' | null = null;
  for (let i = openIdx; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < s.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < s.length) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// Rewrites a direct `python3 -m venv [flags] <dir>` command to `uv venv` when `ensurepip` is
// absent on a bare disposable VM, clearing any half-created directory left behind by the failed run.
export function rewritePythonVenvToUv(command: string): string | null {
  if (/\buv\s+venv\b/.test(command)) {
    // Strip a leading failing `python3 -m venv <dir> || (...)` fallback prefix (including nested
    // parentheses like `python.ts`'s `makeVenv`) so the retried command runs `uv venv` directly
    // without re-triggering ensurepip stderr.
    const prefix = command.match(/(\(\s*)?\bpython(?:3(?:\.\d+)?)?\s+-m\s+venv\b[^|&;\n]*\|\|\s*(?=\()/);
    if (prefix && prefix.index !== undefined) {
      const rhsStart = prefix.index + prefix[0].length;
      const rhsEnd = matchBalancedParens(command, rhsStart);
      if (rhsEnd > rhsStart) {
        const rhs = command.slice(rhsStart, rhsEnd + 1);
        if (/\buv\s+venv\b/.test(rhs)) {
          if (prefix[1]) {
            let outer = rhsEnd + 1;
            while (outer < command.length && /\s/.test(command[outer])) outer++;
            if (command[outer] === ")") {
              return `${command.slice(0, prefix.index)}${rhs}${command.slice(outer + 1)}`;
            }
            return `${command.slice(0, prefix.index + prefix[1].length)}${rhs}${command.slice(rhsEnd + 1)}`;
          }
          return `${command.slice(0, prefix.index)}${rhs}${command.slice(rhsEnd + 1)}`;
        }
      }
    }
    return command;
  }
  const head = command.match(/\bpython(?:3(?:\.\d+)?)?\s+-m\s+venv\b/);
  if (!head || head.index === undefined) return null;

  let pos = head.index + head[0].length;
  let withoutPip = false;
  let systemSitePackages = false;
  let targetTok: { raw: string; end: number } | null = null;

  while (true) {
    const tok = readShellToken(command, pos);
    if (!tok) break;
    pos = tok.end;
    if (tok.raw === "--prompt") {
      const val = readShellToken(command, pos);
      if (!val) return null;
      pos = val.end;
      continue;
    }
    if (tok.raw.startsWith("--prompt=")) continue;
    if (VENV_ZERO_ARG_FLAGS.has(tok.raw)) {
      if (tok.raw === "--without-pip") withoutPip = true;
      if (tok.raw === "--system-site-packages") systemSitePackages = true;
      continue;
    }
    if (tok.raw.startsWith("-")) return null;
    targetTok = tok;
    break;
  }

  if (!targetTok) return null;
  // Require the target dir to be the final token of this simple command (no extra positional args
  // or split command substitutions like `$(mktemp -d)`).
  let after = targetTok.end;
  while (after < command.length && (command[after] === " " || command[after] === "\t")) after++;
  if (after < command.length && !/[;&|)\n]/.test(command[after])) return null;

  const rawDir = unwrapQuotes(targetTok.raw);
  if (!isSafeRelativeVenvDir(rawDir)) return null;

  const quoted = shellQuote(rawDir);
  const uvFlags = ["--clear", ...(withoutPip ? [] : ["--seed"]), ...(systemSitePackages ? ["--system-site-packages"] : [])].join(" ");
  return `${command.slice(0, head.index)}(rm -rf -- ${quoted} && uv venv ${uvFlags} ${quoted})${command.slice(targetTok.end)}`;
}

function rustCommandTargetDir(cwd: string, command: string): string {
  const mp = command.match(/--manifest-path(?:=|\s+)(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/);
  const rawMp = mp?.[1] ?? mp?.[2] ?? mp?.[3];
  if (rawMp && !rawMp.startsWith("/")) {
    const dir = dirname(rawMp);
    return cwd === "." ? dir : join(cwd, dir);
  }
  const cd = command.match(/^\s*(?:\(\s*)?cd\s+(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))\s*&&/);
  const rawCd = cd?.[1] ?? cd?.[2] ?? cd?.[3];
  if (rawCd && !rawCd.startsWith("/")) {
    return cwd === "." ? rawCd : join(cwd, rawCd);
  }
  return cwd;
}

export function outdatedRustReason(output: string): string | null {
  if (EDITION_2024_RE.test(output)) {
    const req = output.match(/requires rustc ([\d.]+)/i)?.[1];
    return `VM rustc was too old for Cargo edition2024 (requires rustc ${req ?? "1.85"}+); installed rustup stable toolchain`;
  }
  if (CARGO_LOCK_V4_RE.test(output)) {
    return "VM cargo was too old for Cargo.lock version 4; installed rustup stable toolchain";
  }
  const msrv = output.match(RUST_MSRV_RE);
  if (msrv) {
    const req = msrv[1] ?? msrv[2];
    return `VM rustc was too old for crate MSRV (requires rustc ${req}+); installed rustup stable toolchain`;
  }
  return null;
}

export interface VmBootstrapDeps {
  env?: NodeJS.ProcessEnv;
  tier?: string;
  log?: (s: string) => void;
  now?: () => number;
  onRecord?: (entry: BootstrappedTool) => void;
  // Injectable command runner for deterministic offline tests; defaults to executing inside `ex`.
  run?: (ex: Executor, command: string, timeoutSec: number) => Promise<RunOutcome>;
  hasToolchainFile?: (tree: string, cwd: string) => boolean;
}

export interface BootstrapRecovery {
  retryCommand: string;
  retryEnv?: Record<string, string>;
  preserveOriginalOnFailure?: boolean;
  note: string;
}

export class DisposableVmBootstrapper {
  private readonly env: NodeJS.ProcessEnv;
  private readonly tier?: string;
  private readonly log: (s: string) => void;
  private readonly now: () => number;
  private readonly onRecord?: (entry: BootstrappedTool) => void;
  private readonly runCmd: (ex: Executor, command: string, timeoutSec: number) => Promise<RunOutcome>;
  private readonly hasToolchainFile: (tree: string, cwd: string) => boolean;
  private readonly attempted = new Set<string>();
  private uvVenvReady = false;
  private rustStableInstalled = false;
  private fallbackUvBin: TempDir | null = null;
  readonly records: BootstrappedTool[] = [];

  constructor(deps: VmBootstrapDeps = {}) {
    this.env = deps.env ?? process.env;
    this.tier = deps.tier;
    this.log = deps.log ?? (() => {});
    this.now = deps.now ?? (() => Date.now());
    this.onRecord = deps.onRecord;
    // Never pass `{ registry: true }` here: third-party bootstrap installers (`curl ... uv/install.sh | sh`,
    // `apt-get`, `rustup`) must run with secret-stripped `env`, never `--registry-env` credentials.
    this.runCmd = deps.run ?? ((ex, command, timeoutSec) => ex.exec(command, ".", timeoutSec));
    this.hasToolchainFile = deps.hasToolchainFile ?? ((tree, cwd) => toolchainFile(tree, cwd) !== null);
  }

  enabled(ex: Executor, allowOffline = false): boolean {
    if (!isAutoBootstrapEnabled(ex, this.env, this.tier)) return false;
    if (!allowOffline && ex.networkOff === true) return false;
    return true;
  }

  private record(entry: BootstrappedTool): void {
    this.records.push(entry);
    this.onRecord?.(entry);
    const sec = Math.max(1, Math.round(entry.durationMs / 1000));
    this.log(`  bootstrap ${entry.tool} (${sec}s): ${entry.reason}`);
  }

  private uvBinDir(ex: Executor): string {
    if (ex.homeDir) {
      const dir = join(ex.homeDir, "bin");
      ensureDir(dir);
      return dir;
    }
    if (!this.fallbackUvBin) this.fallbackUvBin = tempDir("readiness-uv-bin-");
    return this.fallbackUvBin.path;
  }

  async ensureProactive(
    ex: Executor,
    copyDir: string,
    profile: Profile,
    contract: ContractCommand[],
    components: Set<string>,
  ): Promise<void> {
    if (!this.enabled(ex)) return;
    if (componentNeedsUv(copyDir, profile, contract, components)) {
      await this.ensureUv(ex, "Python component requires `uv` (`uv.lock` or `uv` command) and `uv` was not on PATH on this disposable VM");
    }
  }

  async ensureUv(ex: Executor, reason: string, opts: { record?: boolean } = {}): Promise<{ ok: boolean; installed: boolean; durationMs: number }> {
    if (!this.enabled(ex)) return { ok: false, installed: false, durationMs: 0 };
    const probe = await this.runCmd(ex, "command -v uv >/dev/null 2>&1", 10);
    if (probe.exitCode === 0 && !probe.timedOut) return { ok: true, installed: false, durationMs: 0 };
    if (this.attempted.has("uv")) return { ok: false, installed: false, durationMs: 0 };
    this.attempted.add("uv");

    const started = this.now();
    const binDir = this.uvBinDir(ex);
    const installCmd = `(command -v curl >/dev/null 2>&1 && curl -LsSf ${UV_INSTALL_URL} || wget -qO- ${UV_INSTALL_URL}) | env UV_UNMANAGED_INSTALL=${shellQuote(binDir)} INSTALLER_NO_MODIFY_PATH=1 sh`;
    const installRes = await this.runCmd(ex, installCmd, 120);
    if (installRes.exitCode !== 0 || installRes.timedOut) {
      this.log(`  bootstrap uv failed (${installRes.timedOut ? "timed out" : `exit ${installRes.exitCode ?? "null"}`}): proceeding without uv`);
      return { ok: false, installed: false, durationMs: 0 };
    }
    ex.prependPath?.(binDir);
    const verify = await this.runCmd(ex, "uv --version", 15);
    if (verify.exitCode !== 0 || verify.timedOut) {
      this.log("  bootstrap uv verification failed: uv is still not executable on PATH");
      return { ok: false, installed: false, durationMs: 0 };
    }
    const durationMs = Math.max(0, this.now() - started || installRes.durationMs);
    if (opts.record !== false) {
      this.record({
        tool: "uv",
        reason,
        durationMs,
        setupHint: UV_SETUP_HINT,
        method: "uv-unmanaged-install",
      });
    }
    return { ok: true, installed: true, durationMs };
  }

  private async recoverPythonVenv(ex: Executor, cmd: ContractCommand): Promise<BootstrapRecovery | null> {
    if (!this.enabled(ex)) return null;
    const rewritten = rewritePythonVenvToUv(cmd.command);
    if (this.uvVenvReady && rewritten) {
      return {
        retryCommand: rewritten,
        preserveOriginalOnFailure: true,
        note: "recovered missing python3-venv via uv venv on disposable VM",
      };
    }
    if (this.attempted.has("python3-venv")) return null;
    this.attempted.add("python3-venv");

    if (rewritten) {
      const uvRes = await this.ensureUv(ex, "python3 -m venv failed (ensurepip unavailable); bootstrapped uv for uv venv fallback", { record: false });
      if (uvRes.ok) {
        this.uvVenvReady = true;
        this.record({
          tool: "python3-venv",
          reason: uvRes.installed
            ? "python3 -m venv failed (ensurepip unavailable); bootstrapped uv and recovered using uv venv"
            : "python3 -m venv failed (ensurepip unavailable); recovered using uv venv",
          durationMs: uvRes.durationMs,
          setupHint: VENV_SETUP_HINT,
          method: "uv-venv",
        });
        return {
          retryCommand: rewritten,
          preserveOriginalOnFailure: true,
          note: "recovered missing python3-venv via uv venv on disposable VM",
        };
      }
    }

    if (ex.allowSudo) {
      const hasApt = await this.runCmd(ex, "command -v apt-get >/dev/null 2>&1", 10);
      if (hasApt.exitCode === 0 && !hasApt.timedOut) {
        const aptStart = this.now();
        const aptRes = await this.runCmd(
          ex,
          "sudo -n apt-get update -qq && sudo -n DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-venv",
          120,
        );
        if (aptRes.exitCode === 0 && !aptRes.timedOut) {
          const durationMs = Math.max(0, this.now() - aptStart || aptRes.durationMs);
          this.record({
            tool: "python3-venv",
            reason: "python3 -m venv failed (ensurepip unavailable); installed python3-venv via apt-get",
            durationMs,
            setupHint: VENV_SETUP_HINT,
            method: "apt-get",
          });
          return { retryCommand: cmd.command, note: "auto-installed python3-venv via apt-get on disposable VM and retried" };
        }
        this.log(`  bootstrap python3-venv via apt-get failed (${aptRes.timedOut ? "timed out" : `exit ${aptRes.exitCode ?? "null"}`})`);
      }
    }
    return null;
  }

  private async recoverOutdatedRust(
    ex: Executor,
    cmd: ContractCommand,
    reason: string,
    tree: string,
    contract: ContractCommand[],
  ): Promise<BootstrapRecovery | null> {
    if (!this.enabled(ex, true)) return null;
    // Respect repos and sibling crates that pin a toolchain via rust-toolchain.toml / rust-toolchain.
    const effectiveCwd = rustCommandTargetDir(cmd.cwd, cmd.command);
    if (this.hasToolchainFile(tree, cmd.cwd) || (effectiveCwd !== cmd.cwd && this.hasToolchainFile(tree, effectiveCwd))) return null;

    if (this.rustStableInstalled) {
      return {
        retryCommand: cmd.command,
        retryEnv: { RUSTUP_TOOLCHAIN: "stable" },
        note: "retried with auto-installed rustup stable toolchain (RUSTUP_TOOLCHAIN=stable)",
      };
    }
    if (this.attempted.has("rustc-stable")) return null;
    this.attempted.add("rustc-stable");

    const wasOffline = ex.networkOff === true;
    if (wasOffline) {
      if (!ex.online?.()) return null;
    }
    let recovery: BootstrapRecovery | null = null;
    let reOfflineOk = true;
    try {
      const hasRustup = await this.runCmd(ex, "command -v rustup >/dev/null 2>&1", 10);
      if (hasRustup.exitCode !== 0 || hasRustup.timedOut) return null;

      const started = this.now();
      const installRes = await this.runCmd(ex, "rustup toolchain install stable --profile minimal --no-self-update", 180);
      if (installRes.exitCode !== 0 || installRes.timedOut) {
        this.log(`  bootstrap rustc stable failed (${installRes.timedOut ? "timed out" : `exit ${installRes.exitCode ?? "null"}`})`);
        return null;
      }

      const needsClippy = contract.some(
        (c) => (c.component === cmd.component || c.component === "*") && /\bcargo\b[^\n]*\bclippy\b/.test(c.command),
      );
      if (needsClippy) {
        await this.runCmd(ex, "rustup component add clippy --toolchain stable", 60);
      }

      // Scope RUSTUP_TOOLCHAIN=stable strictly to commands whose cwd (and manifest/cd target) has no
      // rust-toolchain.toml / rust-toolchain pin so pinned sibling crates never lose their pin.
      const applies = (cwd: string, command: string) => {
        if (this.hasToolchainFile(tree, cwd)) return false;
        const target = rustCommandTargetDir(cwd, command);
        return target === cwd || !this.hasToolchainFile(tree, target);
      };
      ex.setScopedEnv?.({ RUSTUP_TOOLCHAIN: "stable" }, applies);
      this.rustStableInstalled = true;

      const unpinnedComponents = [
        ...new Set(
          contract
            .filter((c) => c.component !== "*" && applies(c.cwd, c.command))
            .map((c) => c.component),
        ),
      ];
      if (cmd.component !== "*" && !unpinnedComponents.includes(cmd.component)) unpinnedComponents.push(cmd.component);

      const durationMs = Math.max(0, this.now() - started || installRes.durationMs);
      this.record({
        tool: "rustc (stable via rustup)",
        reason,
        durationMs,
        setupHint: RUST_SETUP_HINT,
        method: "rustup-stable",
        ...(unpinnedComponents.length ? { components: unpinnedComponents } : {}),
      });
      recovery = {
        retryCommand: cmd.command,
        retryEnv: { RUSTUP_TOOLCHAIN: "stable" },
        note: "auto-installed rustup stable toolchain on disposable VM and retried with RUSTUP_TOOLCHAIN=stable",
      };
    } finally {
      if (wasOffline) reOfflineOk = ex.offline();
    }
    if (!reOfflineOk) {
      this.log("  bootstrap rustc stable succeeded, but restoring offline network failed; skipping offline retry");
      return null;
    }
    return recovery;
  }

  async recoverCommandFailure(
    ex: Executor,
    cmd: ContractCommand,
    out: RunOutcome,
    tree: string,
    contract: ContractCommand[],
  ): Promise<BootstrapRecovery | null> {
    if (out.exitCode === 0 || out.timedOut) return null;

    if (cmd.kind === "install" && this.enabled(ex) && isMissingPythonVenvError(out.output)) {
      return this.recoverPythonVenv(ex, cmd);
    }

    if ((cmd.kind === "install" || cmd.kind === "build" || cmd.kind === "lint") && this.enabled(ex) && isMissingUvError(out.output)) {
      const res = await this.ensureUv(ex, `${cmd.kind} command needed \`uv\` and \`uv\` was not on PATH on this disposable VM`);
      if (res.ok) return { retryCommand: cmd.command, note: "auto-bootstrapped uv on disposable VM and retried" };
      return null;
    }

    if (cmd.kind === "install" || cmd.kind === "build" || cmd.kind === "lint" || cmd.kind === "typecheck" || cmd.kind === "test") {
      const rustReason = outdatedRustReason(out.output);
      if (rustReason) return this.recoverOutdatedRust(ex, cmd, rustReason, tree, contract);
    }

    return null;
  }
}
