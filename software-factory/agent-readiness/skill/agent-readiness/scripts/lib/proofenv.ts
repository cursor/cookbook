import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fail, nowIso, shellQuote } from "./util.ts";
import type { Executor } from "./replay.ts";
import type { Rubric } from "./rubric.ts";

// Where a level is proved, and the audit's proof that the place works. Before any repo command
// runs, a canary checks the environment itself: the work tree is there and writable, commands run
// as the user they should, and git has an identity. A canary that fails blocks every condition
// with the reason, so a broken environment never reads as a broken repo.

export type ProofKind = "container" | "disposable_vm" | "host";
export type CanaryId = "mount_visible" | "mount_writable" | "run_user" | "network_cut" | "git_identity";

export interface CanaryCheck {
  id: CanaryId;
  ok: boolean;
  detail: string;
}

export interface Canary {
  ok: boolean;
  checks: CanaryCheck[];
}

export interface ProofEnv {
  kind: ProofKind;
  // The runtime and image, or the kind of VM.
  id: string;
  imageSource: "audit" | "repo" | "override" | null;
  // For a disposable VM: what showed this machine is one.
  detectedBy?: string[];
  // Whether the test phase ran with the network cut; null until it runs.
  network: "cut" | "on" | null;
  canary: Canary;
  // Whether a pass here proves Level 1 under the audit's rubric.
  proves: boolean;
}

export interface VmDetection {
  // How the machine was found disposable: a sign of a Cursor Cloud Agent VM, a container, an
  // ephemeral CI runner, or the user's answer to the audit's question.
  kind: "cursor_cloud_agent" | "container" | "ci_runner" | "declared";
  label: string;
  // The signs that fired, or "declared by the user" with their words.
  signals: string[];
}

// Turns detection off, so a run on a cloud VM reads as host mode. It can only take proof away,
// never give it: the test suite and the eval grader's re-audits set it, so a graded result is the
// same on every machine.
export const VM_DETECT_ENV = "SA_READINESS_VM_DETECT";

export interface MachineProbe {
  env: NodeJS.ProcessEnv;
  platform: string;
  isFile: (p: string) => boolean;
  isSocket: (p: string) => boolean;
  read: (p: string) => string;
}

const safe = <T>(f: () => T, fallback: T): T => {
  try {
    return f();
  } catch {
    return fallback;
  }
};

export const thisMachine = (): MachineProbe => ({
  env: process.env,
  platform: process.platform,
  isFile: (p) => safe(() => statSync(p).isFile(), false),
  isSocket: (p) => safe(() => statSync(p).isSocket(), false),
  read: (p) => safe(() => readFileSync(p, "utf8"), ""),
});

// Whether this machine is disposable, in three outcomes (Andrew, Nov 27). Detected: one clear sign
// is enough, and the report names it. Unclear: a Linux machine with no clear sign, which the agent
// asks the user about once (`readiness disposable`). Not a question: another OS, or detection off.
// Any one sign can be faked by whoever sets one variable or makes one file, which the README says;
// these lists are the one place to tighten it.
type Sign = { kind: VmDetection["kind"]; name: string; seen: (m: MachineProbe) => boolean };
const CLEAR_SIGNS: Sign[] = [
  { kind: "cursor_cloud_agent", name: "the agent daemon in /exec-daemon", seen: (m) => m.isFile("/exec-daemon/exec-daemon") && m.isFile("/exec-daemon/exec_daemon_version") },
  { kind: "cursor_cloud_agent", name: "CLOUD_AGENT_* secret-list variables", seen: (m) => ["CLOUD_AGENT_INJECTED_SECRET_NAMES", "CLOUD_AGENT_ALL_SECRET_NAMES"].some((k) => m.env[k] !== undefined) },
  { kind: "cursor_cloud_agent", name: "the pod's init as process 1", seen: (m) => m.read("/proc/1/cmdline").split("\0").some((a) => a === "/pod-daemon") },
  { kind: "cursor_cloud_agent", name: "the pod's identity socket at /run/cursor/api.sock", seen: (m) => m.isSocket("/run/cursor/api.sock") },
  { kind: "container", name: "/.dockerenv", seen: (m) => m.isFile("/.dockerenv") },
  { kind: "container", name: "/run/.containerenv", seen: (m) => m.isFile("/run/.containerenv") },
  { kind: "container", name: "a container runtime's cgroup for process 1", seen: (m) => /\b(docker|kubepods|containerd|libpod|lxc)\b/.test(m.read("/proc/1/cgroup")) },
  { kind: "ci_runner", name: "a GitHub-hosted Actions runner (RUNNER_ENVIRONMENT=github-hosted)", seen: (m) => m.env.GITHUB_ACTIONS === "true" && m.env.RUNNER_ENVIRONMENT === "github-hosted" },
];
// Hints that a machine may be disposable but don't show it: every Linux VM and WSL2 report them.
const HINTS: { name: string; seen: (m: MachineProbe) => boolean }[] = [
  { name: "a CPU that reports a hypervisor", seen: (m) => /^flags\s*:.*\bhypervisor\b/m.test(m.read("/proc/cpuinfo")) },
  { name: "WSL", seen: (m) => /microsoft/i.test(m.read("/proc/version")) },
];
const LABELS: Record<VmDetection["kind"], string> = { cursor_cloud_agent: "a Cursor Cloud Agent VM", container: "a container", ci_runner: "an ephemeral CI runner", declared: "a machine the user declared disposable" };

export type MachineVerdict = { outcome: "detected"; vm: VmDetection } | { outcome: "unclear"; hints: string[] } | null;

export function classifyMachine(m: MachineProbe = thisMachine()): MachineVerdict {
  if (m.env[VM_DETECT_ENV] === "off" || m.platform !== "linux") return null;
  const seen = CLEAR_SIGNS.filter((s) => s.seen(m));
  if (seen.length) return { outcome: "detected", vm: { kind: seen[0].kind, label: LABELS[seen[0].kind], signals: seen.map((s) => s.name) } };
  return { outcome: "unclear", hints: HINTS.filter((h) => h.seen(m)).map((h) => h.name) };
}

// The user's answer to the audit's question, recorded in the draft by `readiness disposable`.
export interface DisposableAnswer {
  answer: "yes" | "no";
  note: string;
  at: string;
}

export const DISPOSABLE_QUESTION = "Is this machine disposable, safe for the audit to run repo code on?";

// The one place that decides whether host mode runs on a disposable machine: a clear sign, or on an
// unclear machine the user's yes. A no, or no answer, leaves host mode, where Level 1 is unproven.
export function detectDisposableVm(m: MachineProbe = thisMachine(), answer: DisposableAnswer | null = null): VmDetection | null {
  const v = classifyMachine(m);
  if (!v) return null;
  if (v.outcome === "detected") return v.vm;
  return answer?.answer === "yes" ? { kind: "declared", label: LABELS.declared, signals: [`${DECLARED} ("${answer.note}")`] } : null;
}

// What the person at this machine types in answer to a prompt, read from the controlling terminal
// rather than stdin, so a piped "yes" can't stand in for them. Null with no controlling terminal
// (an agent's shell tool, CI) or no answer within five minutes.
export type TerminalAsk = (prompt: string) => string | null;
export const askTerminal: TerminalAsk = (prompt) => {
  const r = spawnSync("bash", ["-c", 'printf "%s" "$1" > /dev/tty && IFS= read -r -t 300 a < /dev/tty && printf "%s" "$a"', "readiness", prompt], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 310_000 });
  return r.status === 0 ? r.stdout : null;
};

// Checks an answer before `readiness disposable` records it: only on a machine the audit asks about,
// once per audit, and in the user's own words, never the question pasted back. A yes lets repo code
// prove Level 1 here, so the person confirms it at this machine's terminal, where an agent passing
// the flag in their voice can't; a no only takes proof away and needs no confirmation.
export function disposableAnswer(audit: { id: string; environment: { disposable?: DisposableAnswer } }, answer: string | undefined, note: string, clean: (s: string) => string = (s) => s, m: MachineProbe = thisMachine(), ask: TerminalAsk = askTerminal): DisposableAnswer {
  if (answer !== "yes" && answer !== "no") fail(`Pass --answer yes or --answer no: the user's answer to "${DISPOSABLE_QUESTION}"`);
  const words = note.trim();
  if (!words) fail("Pass --note with the user's own words. Record an answer only after the user gives it; never answer the question yourself.");
  const plain = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();
  if (plain(words).includes(plain(DISPOSABLE_QUESTION))) fail("The note repeats the question. Ask the user, and pass their answer in their words.");
  const v = classifyMachine(m);
  if (!v) fail("This machine isn't one the audit asks about: it isn't Linux, or SA_READINESS_VM_DETECT is off. Host mode here never proves Level 1.");
  if (v.outcome === "detected") fail(`No need to ask: the audit detected ${v.vm.label} (${v.vm.signals.join(", ")}).`);
  if (audit.environment.disposable) fail(`${audit.id} already holds the user's answer (${audit.environment.disposable.answer}); the question is asked once per audit.`);
  const kept = clean(words).slice(0, 300);
  if (answer === "yes") {
    const typed = ask(`\n${DISPOSABLE_QUESTION}\nA yes was given for you: "${kept}". Only the person this machine belongs to answers here. Type yes to confirm: `);
    if (typed === null) fail(`A yes needs the person at this machine's terminal to confirm it, and this command has none. Ask the user to run \`readiness disposable --answer yes --note "<their words>"\` in their own terminal and type yes when it asks. Nothing was recorded: without their yes, host mode runs here and Level 1 is unproven.`);
    if (!/^\s*y(es)?\s*$/i.test(typed)) fail("The yes wasn't confirmed at this machine's terminal, so nothing was recorded: host mode runs here and Level 1 is unproven.");
  }
  return { answer, note: kept, at: nowIso() };
}

// How the report names why a machine counted as disposable: the signs that fired, or the user's answer.
export const DECLARED = "declared by the user";
export function vmBasis(signals: string[] | undefined): string {
  if (!signals?.length) return "";
  return signals[0].startsWith(DECLARED) ? signals.join(" and ") : `detected by ${signals.join(" and ")}`;
}

// The line a Linux run with no container runtime logs when it can't tell whether the machine is
// disposable: the question to ask, or what the recorded no means.
export function unclearMachineNote(m: MachineProbe = thisMachine(), answer: DisposableAnswer | null = null): string | null {
  const v = classifyMachine(m);
  if (v?.outcome !== "unclear") return null;
  if (answer?.answer === "no") return "The user said this machine isn't disposable, so host mode runs here and Level 1 is unproven.";
  if (answer?.answer === "yes") return null;
  const hints = v.hints.length ? ` (it shows ${v.hints.join(" and ")}, which any Linux VM does)` : "";
  return `The audit can't tell whether this machine is disposable${hints}. Ask the user once: "${DISPOSABLE_QUESTION}" Record their answer with \`readiness disposable --answer yes|no --note "<their words>"\`, where they confirm a yes at this machine's terminal, and replay; without one, host mode runs here and Level 1 is unproven.`;
}

// Which environments prove Level 1 is the rubric's: rubrics before proof.environments prove only
// in a container.
export function provesIn(rubric: Rubric, kind: ProofKind): boolean {
  return (rubric.proof?.environments ?? ["container"]).includes(kind);
}

// What the audit sets itself rather than inheriting: a git identity, so tests that commit work,
// and the time zone. Containers additionally normalize LANG/LC_ALL in container.ts; on the host
// the locale stays as the machine set it so macOS and non-C.UTF-8 hosts keep working.
// The identity is a git config file at system scope, git's lowest, so an identity a test sets in its
// own repo or home config wins, as on CI. GIT_AUTHOR_* variables would override it there.
export const GIT_IDENTITY = { name: "Agent Readiness", email: "readiness@audit.invalid" };
export const GIT_IDENTITY_CONFIG = `[user]\n\tname = ${GIT_IDENTITY.name}\n\temail = ${GIT_IDENTITY.email}\n`;
export function normalizedEnv(gitConfig: string): Record<string, string> {
  const base: Record<string, string> = { GIT_CONFIG_SYSTEM: gitConfig, TZ: "UTC" };
  // In host/VM mode (not a container's fixed GIT_CONFIG path), forward validated registry-file
  // config env vars (NPM_CONFIG_USERCONFIG, PIP_CONFIG_FILE, UV_CONFIG_FILE) directly.
  if (gitConfig !== "/tmp/readiness-gitconfig" && process.env[REGISTRY_FILES_ENV]) {
    for (const mount of registryFileMounts(process.env)) {
      if (mount.hostEnv) Object.assign(base, mount.hostEnv);
    }
  }
  return base;
}

// Private dependency registry configuration files passed via `--registry-file <path>`, mounted
// read-only inside audit containers (never copied into the repo and never logged by content).
export const REGISTRY_FILES_ENV = "SA_READINESS_REGISTRY_FILES";
export const REGISTRY_MOUNT_DIR = "/tmp/readiness-registry";
const DEFAULT_CONTAINER_HOME = "/tmp/home";

export type RegistryFileKind =
  | "npmrc"
  | "yarnrc"
  | "pip_conf"
  | "uv_toml"
  | "netrc"
  | "maven_settings"
  | "gradle_properties"
  | "nuget_config"
  | "cargo_config"
  | "composer_auth"
  | "gemrc"
  | "custom";

export interface RegistryFileMount {
  hostPath: string;
  containerPath: string;
  kind: RegistryFileKind;
  env?: Record<string, string>;
  hostEnv?: Record<string, string>;
}

const FORBIDDEN_REGISTRY_FILE = [
  { re: /(?:^|\/)(?:docker|podman|containerd)\.sock$/i, why: "mounting container runtime sockets is forbidden" },
  { re: /\/var\/run\/docker\.sock/i, why: "mounting /var/run/docker.sock is forbidden" },
  { re: /(?:^|\/)\.ssh(?:\/|$)/i, why: "SSH directory files cannot be mounted via --registry-file" },
  { re: /(?:^|\/)id_(?:rsa|ed25519|ecdsa|dsa)(?:\.pub)?$/i, why: "SSH keys cannot be mounted via --registry-file" },
  { re: /^\/etc\/g?shadow$/i, why: "system credential databases cannot be mounted via --registry-file" },
  { re: /(?:^|\/)\.agent-readiness(?:\/|$)/i, why: "audit records under .agent-readiness/ cannot be mounted via --registry-file" },
] as const;

function classifyRegistryFile(fullPath: string): RegistryFileKind {
  const name = basename(fullPath);
  const lower = name.toLowerCase();
  const parent = basename(dirname(fullPath)).toLowerCase();
  if (lower === ".npmrc" || lower === "npmrc") return "npmrc";
  if (lower === ".yarnrc.yml" || lower === ".yarnrc") return "yarnrc";
  if (lower === "pip.conf" || lower === "pip.ini") return "pip_conf";
  if (lower === "uv.toml") return "uv_toml";
  if (lower === ".netrc" || lower === "netrc") return "netrc";
  if (lower === "settings.xml") return "maven_settings";
  if (lower === "gradle.properties") return "gradle_properties";
  if (lower === "nuget.config") return "nuget_config";
  if (lower === "credentials.toml" || lower === "cargo-config.toml" || ((lower === "config.toml" || lower === "credentials") && parent === ".cargo")) return "cargo_config";
  if (lower === "auth.json") return "composer_auth";
  if (lower === ".gemrc" || lower === "gemrc") return "gemrc";
  return "custom";
}

function mountSpecFor(kind: RegistryFileKind, hostPath: string, homeDir: string): Pick<RegistryFileMount, "containerPath" | "env" | "hostEnv"> {
  const name = basename(hostPath);
  switch (kind) {
    case "npmrc": {
      const containerPath = `${homeDir}/.npmrc`;
      return {
        containerPath,
        env: { NPM_CONFIG_USERCONFIG: containerPath, npm_config_userconfig: containerPath },
        hostEnv: { NPM_CONFIG_USERCONFIG: hostPath, npm_config_userconfig: hostPath },
      };
    }
    case "yarnrc":
      return { containerPath: `${homeDir}/${name.toLowerCase() === ".yarnrc" ? ".yarnrc" : ".yarnrc.yml"}` };
    case "pip_conf": {
      const containerPath = `${homeDir}/.config/pip/pip.conf`;
      return {
        containerPath,
        env: { PIP_CONFIG_FILE: containerPath },
        hostEnv: { PIP_CONFIG_FILE: hostPath },
      };
    }
    case "uv_toml": {
      const containerPath = `${homeDir}/.config/uv/uv.toml`;
      return {
        containerPath,
        env: { UV_CONFIG_FILE: containerPath },
        hostEnv: { UV_CONFIG_FILE: hostPath },
      };
    }
    case "netrc":
      return { containerPath: `${homeDir}/.netrc` };
    case "maven_settings":
      return { containerPath: `${homeDir}/.m2/settings.xml` };
    case "gradle_properties":
      return { containerPath: `${homeDir}/.gradle/gradle.properties` };
    case "nuget_config":
      return { containerPath: `${homeDir}/.nuget/NuGet/NuGet.Config` };
    case "cargo_config": {
      const targetName = name.toLowerCase() === "cargo-config.toml" ? "config.toml" : name;
      return { containerPath: `${homeDir}/.cargo/${targetName}` };
    }
    case "composer_auth":
      return { containerPath: `${homeDir}/.composer/auth.json` };
    case "gemrc":
      return { containerPath: `${homeDir}/.gemrc` };
    case "custom": {
      const safeName = name.replace(/[^A-Za-z0-9._-]/g, "_") || "registry.conf";
      return { containerPath: `${REGISTRY_MOUNT_DIR}/${safeName}` };
    }
    default: {
      const _exhaustive: never = kind;
      throw new Error(`Unhandled registry file kind: ${String(_exhaustive)}`);
    }
  }
}

function assertSafeRegistryPath(p: string): void {
  const norm = p.replace(/\\/g, "/");
  for (const rule of FORBIDDEN_REGISTRY_FILE) {
    if (rule.re.test(norm)) fail(`--registry-file refused (${p}): ${rule.why}.`);
  }
}

export function parseRegistryFileSpec(raw: string | readonly string[] | undefined): string[] {
  if (!raw) return [];
  const items: readonly string[] = typeof raw === "string" ? (raw.includes("\n") ? raw.split("\n") : raw.split(",")) : raw;
  return items.map((s) => s.trim()).filter(Boolean);
}

export function formatRegistryFilesEnv(files: readonly string[]): string {
  return files.join("\n");
}

export interface ResolveRegistryFileOptions {
  homeDir?: string;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

export function resolveRegistryFile(inputPath: string, opts: ResolveRegistryFileOptions = {}): RegistryFileMount {
  const trimmed = inputPath.trim();
  if (!trimmed) fail("--registry-file takes a file path.");
  const hostHome = (opts.env ?? process.env).HOME ?? "";
  const expanded = trimmed.startsWith("~/") && hostHome ? join(hostHome, trimmed.slice(2)) : trimmed;
  const candidate = resolve(opts.cwd ?? process.cwd(), expanded);
  assertSafeRegistryPath(candidate);
  if (!existsSync(candidate)) fail(`--registry-file path does not exist: ${trimmed}`);
  const real = realpathSync(candidate);
  assertSafeRegistryPath(real);
  let st;
  try {
    st = statSync(real);
  } catch {
    fail(`--registry-file path cannot be read: ${trimmed}`);
  }
  if (!st.isFile()) fail(`--registry-file must be a regular file, not a directory or special file: ${trimmed}`);
  const kind = classifyRegistryFile(real);
  const spec = mountSpecFor(kind, real, opts.homeDir ?? DEFAULT_CONTAINER_HOME);
  return { hostPath: real, kind, ...spec };
}

export function registryFileMounts(
  env: Record<string, string | undefined> = process.env,
  opts: ResolveRegistryFileOptions = {},
): RegistryFileMount[] {
  const raw = env[REGISTRY_FILES_ENV];
  if (!raw?.trim()) return [];
  const entries = parseRegistryFileSpec(raw);
  const mounts: RegistryFileMount[] = [];
  const byTarget = new Map<string, string>();
  for (const entry of entries) {
    const mount = resolveRegistryFile(entry, { ...opts, env });
    const prev = byTarget.get(mount.containerPath);
    if (prev && prev !== mount.hostPath) {
      fail(`--registry-file mounts ${prev} and ${mount.hostPath} to the same container path (${mount.containerPath}); pass only one file for that registry.`);
    }
    if (!prev) {
      byTarget.set(mount.containerPath, mount.hostPath);
      mounts.push(mount);
    }
  }
  return mounts;
}

const MARK = "readiness-canary";
export function canaryScript(): string {
  return [
    `if [ -n "$(ls -A . 2>/dev/null)" ]; then echo "${MARK} mount_visible ok"; else echo "${MARK} mount_visible fail the work tree is empty"; fi`,
    `f=".${MARK}-$$"; if ( : > "$f" ) 2>/dev/null; then rm -f "$f"; echo "${MARK} mount_writable ok"; else echo "${MARK} mount_writable fail the work tree is read-only"; fi`,
    `echo "${MARK} run_user $(id -u)"`,
    `if ! command -v git >/dev/null 2>&1; then echo "${MARK} git_identity ok git isn't installed"; elif git var GIT_AUTHOR_IDENT >/dev/null 2>&1; then echo "${MARK} git_identity ok"; else echo "${MARK} git_identity fail git has no identity"; fi`,
  ].join("\n");
}

export function parseCanary(output: string, expectUid: string | null): Canary {
  const lines = new Map<string, string>();
  for (const m of output.matchAll(new RegExp(`^${MARK} (\\w+) ?(.*)$`, "gm"))) lines.set(m[1], m[2].trim());
  const status = (id: CanaryId, missing: string): CanaryCheck => {
    const v = lines.get(id);
    if (v === undefined) return { id, ok: false, detail: missing };
    const [word, ...rest] = v.split(" ");
    return { id, ok: word === "ok", detail: rest.join(" ") || (word === "ok" ? "ok" : "failed") };
  };
  const uid = lines.get("run_user");
  const user: CanaryCheck =
    uid === undefined || !/^\d+$/.test(uid)
      ? { id: "run_user", ok: false, detail: "the run user couldn't be read" }
      : expectUid !== null && uid !== expectUid
        ? { id: "run_user", ok: false, detail: `commands ran as uid ${uid}, not ${expectUid}` }
        : { id: "run_user", ok: true, detail: `uid ${uid}` };
  const noAnswer = "the environment didn't answer";
  const checks = [status("mount_visible", noAnswer), status("mount_writable", noAnswer), user, status("git_identity", noAnswer)];
  return { ok: checks.every((c) => c.ok), checks };
}

export async function runCanary(ex: Executor, expectUid: string | null): Promise<Canary> {
  if (ex.unavailable) return { ok: true, checks: [] };
  const out = await ex.exec(canaryScript(), ".", 60);
  return parseCanary(out.output, expectUid);
}

export function canaryFailure(c: Canary): string {
  return `the audit's environment failed its self-check (${c.checks.filter((k) => !k.ok).map((k) => `${k.id.replace(/_/g, " ")}: ${k.detail}`).join("; ")}), so nothing it ran could count for or against the repo`;
}

// On a VM the test phase runs with the network cut, in a network namespace of its own with only
// loopback up, as the same user and with no capabilities: the namespace's capabilities raise
// loopback and are dropped before the command starts, so a test that expects a permission error
// still gets one. Where the kernel or the tools don't allow it, the tests run with the network on,
// and the report says so.
const LOOPBACK_UP = "import fcntl,socket,struct;s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM);f=struct.unpack('16sH',fcntl.ioctl(s,0x8913,struct.pack('16sH',b'lo',0)))[1];fcntl.ioctl(s,0x8914,struct.pack('16sH',b'lo',f|1))";
const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
export function offlineCommand(command: string): string {
  const inner = `python3 -c ${quote(LOOPBACK_UP)} && exec setpriv --inh-caps=-all --ambient-caps=-all -- bash -o pipefail -c "$0"`;
  return `exec unshare -n --map-current-user --keep-caps -- bash -c ${quote(inner)} ${quote(command)}`;
}

export function canCutNetwork(platform: string = process.platform): boolean {
  if (platform !== "linux") return false;
  const probe = `python3 -c ${quote("import socket;s=socket.socket();s.bind(('127.0.0.1',0));s.listen();socket.create_connection(s.getsockname())")} && ! python3 -c ${quote("import socket;socket.create_connection(('1.1.1.1',53),2)")} 2>/dev/null`;
  const r = spawnSync("bash", ["-c", offlineCommand(probe)], { encoding: "utf8", timeout: 20000 });
  return r.status === 0;
}

// Cloud instance metadata endpoints (AWS/GCP/Azure/DigitalOcean IPv4 link-local and AWS IPv6 IMDS).
// Online setup phases (install, build, start) must not expose these endpoints to untrusted repo code.
export const METADATA_IPS = ["169.254.169.254", "fd00:ec2::254"] as const;
export const METADATA_HOSTS = ["metadata.google.internal", "metadata.goog", "metadata"] as const;

export interface MetadataEgressCheck {
  ok: boolean;
  blockedIps: string[];
  reachableIps: string[];
  blocked_by: string | null;
  detail: string;
}

const METADATA_IPV6_RE = /^fd00:(?:0*ec2):(?:0+:){0,5}(?:0*)254$/i;

// Recognizes cloud metadata IPs and hostnames in bare, bracketed, host:port, or URL forms.
export function isMetadataAddress(target: string): boolean {
  let raw = target.trim().toLowerCase();
  if (!raw) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//.test(raw)) {
    try {
      raw = new URL(raw).hostname.toLowerCase();
    } catch {
      return false;
    }
  }
  if (raw.startsWith("[")) {
    const close = raw.indexOf("]");
    raw = close >= 0 ? raw.slice(1, close) : raw.slice(1);
  } else if (raw.includes(":") && !raw.includes("::")) {
    // Strip IPv4/hostname :port, keeping full IPv6 literals intact.
    const parts = raw.split(":");
    if (parts.length === 2 && /^\d+$/.test(parts[1])) raw = parts[0];
  }
  raw = raw.replace(/\.$/, "");
  if (raw === "169.254.169.254" || raw === "::ffff:169.254.169.254" || raw === "fd00:ec2::254") return true;
  if (METADATA_IPV6_RE.test(raw)) return true;
  if ((METADATA_HOSTS as readonly string[]).includes(raw)) return true;
  // CIDR or subnet containing 169.254.169.254 (e.g. 169.254.0.0/16 or 169.254.169.254/32).
  if (/^169\.254\.(?:169\.254(?:\/32)?|0\.0\/16)$/.test(raw)) return true;
  return false;
}

// Removes cloud metadata IPs/hosts from a comma-separated NO_PROXY value so an explicit proxy
// cannot be bypassed for metadata endpoints.
export function stripMetadataFromNoProxy(noProxy: string): string {
  return noProxy
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !isMetadataAddress(entry))
    .join(",");
}

const METADATA_MARK = "readiness-metadata";

// Best-effort in-namespace route/firewall blackhole for cloud metadata IPs when the environment
// permits network route/rule edits; harmless no-op when unprivileged.
export function metadataBlockScript(): string {
  return [
    "if command -v ip >/dev/null 2>&1; then",
    "  ip route replace blackhole 169.254.169.254/32 2>/dev/null || true",
    "  ip -6 route replace blackhole fd00:ec2::254/128 2>/dev/null || true",
    "fi",
    "if command -v iptables >/dev/null 2>&1; then",
    "  iptables -C OUTPUT -d 169.254.169.254/32 -j REJECT 2>/dev/null || iptables -I OUTPUT 1 -d 169.254.169.254/32 -j REJECT 2>/dev/null || true",
    "fi",
    "if command -v ip6tables >/dev/null 2>&1; then",
    "  ip6tables -C OUTPUT -d fd00:ec2::254/128 -j REJECT 2>/dev/null || ip6tables -I OUTPUT 1 -d fd00:ec2::254/128 -j REJECT 2>/dev/null || true",
    "fi",
    "true",
  ].join("\n");
}

// Fast TCP connect probe against cloud metadata IPs (169.254.169.254 and fd00:ec2::254) using
// python3, node, or bash /dev/tcp fallback so it works in any Linux container image.
export function metadataProbeScript(timeoutMs = 500): string {
  const sec = Math.max(0.2, Math.min(5, timeoutMs / 1000));
  const py = [
    "import concurrent.futures, socket",
    `TARGETS = [('169.254.169.254', socket.AF_INET), ('fd00:ec2::254', socket.AF_INET6)]`,
    "def probe(item):",
    "  ip, fam = item",
    "  s = None",
    "  try:",
    "    s = socket.socket(fam, socket.SOCK_STREAM)",
    `    s.settimeout(${sec})`,
    "    s.connect((ip, 80))",
    `    return f'${METADATA_MARK} {ip} reachable'`,
    "  except Exception:",
    `    return f'${METADATA_MARK} {ip} blocked'`,
    "  finally:",
    "    if s: s.close()",
    "with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:",
    "  for line in pool.map(probe, TARGETS): print(line)",
  ].join("\n");
  const js = [
    "const net = require('node:net');",
    `const ms = ${Math.max(200, Math.round(timeoutMs))};`,
    "const probe = (host, family) => new Promise((resolve) => {",
    "  let done = false;",
    "  const finish = (state) => { if (done) return; done = true; try { sock.destroy(); } catch {} console.log('" + METADATA_MARK + " ' + host + ' ' + state); resolve(); };",
    "  const sock = net.createConnection({ host, port: 80, family });",
    "  sock.setTimeout(ms, () => finish('blocked'));",
    "  sock.once('connect', () => finish('reachable'));",
    "  sock.once('error', () => finish('blocked'));",
    "});",
    "Promise.all([probe('169.254.169.254', 4), probe('fd00:ec2::254', 6)]);",
  ].join(" ");
  const bashFallback = [
    `if timeout 1 bash -c 'exec 3<>/dev/tcp/169.254.169.254/80' 2>/dev/null; then echo "${METADATA_MARK} 169.254.169.254 reachable"; else echo "${METADATA_MARK} 169.254.169.254 blocked"; fi`,
    `if timeout 1 bash -c 'exec 3<>/dev/tcp/fd00:ec2::254/80' 2>/dev/null; then echo "${METADATA_MARK} fd00:ec2::254 reachable"; else echo "${METADATA_MARK} fd00:ec2::254 blocked"; fi`,
  ].join("; ");
  return `if command -v python3 >/dev/null 2>&1; then python3 -c ${shellQuote(py)}; elif command -v node >/dev/null 2>&1; then node -e ${shellQuote(js)}; else ${bashFallback}; fi`;
}

export function parseMetadataProbe(output: string): MetadataEgressCheck {
  const states = new Map<string, "blocked" | "reachable">();
  for (const m of output.matchAll(new RegExp(`^${METADATA_MARK} (\\S+) (blocked|reachable)$`, "gm"))) {
    states.set(m[1], m[2] as "blocked" | "reachable");
  }
  const reachableIps = METADATA_IPS.filter((ip) => states.get(ip) === "reachable");
  const blockedIps = METADATA_IPS.filter((ip) => states.get(ip) === "blocked");
  if (reachableIps.length > 0) {
    const list = reachableIps.join(", ");
    return {
      ok: false,
      blockedIps,
      reachableIps,
      blocked_by: `cloud metadata IP reachable during online phase (${list})`,
      detail: `cloud metadata endpoint (${list}) is reachable from the online setup environment; block egress to 169.254.169.254 and fd00:ec2::254 before running untrusted repo setup`,
    };
  }
  if (blockedIps.length === METADATA_IPS.length) {
    return {
      ok: true,
      blockedIps,
      reachableIps: [],
      blocked_by: null,
      detail: `cloud metadata IPs blocked (${blockedIps.join(", ")})`,
    };
  }
  return {
    ok: false,
    blockedIps,
    reachableIps,
    blocked_by: "cloud metadata egress probe did not answer",
    detail: "the audit could not verify that cloud metadata IPs (169.254.169.254, fd00:ec2::254) are blocked during online setup",
  };
}

export async function runMetadataEgressCheck(ex: Executor, timeoutMs = 500): Promise<MetadataEgressCheck> {
  if (ex.unavailable) return { ok: true, blockedIps: [], reachableIps: [], blocked_by: null, detail: "skipped (executor unavailable)" };
  const out = await ex.exec(`${metadataBlockScript()}\n${metadataProbeScript(timeoutMs)}`, ".", 15);
  return parseMetadataProbe(out.output);
}

export function checkHostMetadataEgress(timeoutMs = 500): MetadataEgressCheck {
  const r = spawnSync("bash", ["-c", metadataProbeScript(timeoutMs)], { encoding: "utf8", timeout: 15000 });
  return parseMetadataProbe((r.stdout ?? "") + (r.stderr ?? ""));
}

// Snapshots a throwaway home's post-install cache state before an online retry on a Docker-less VM,
// so offline confirmation can restore the clean post-install state instead of reusing online-warmed caches.
export function snapshotHomeCaches(homeDir: string, snapshotDir: string): boolean {
  if (!existsSync(homeDir)) return false;
  try {
    rmSync(snapshotDir, { recursive: true, force: true });
    mkdirSync(snapshotDir, { recursive: true });
    cpSync(homeDir, snapshotDir, { recursive: true, verbatimSymlinks: true });
    return true;
  } catch {
    return false;
  }
}

export function restoreHomeCaches(homeDir: string, snapshotDir: string): boolean {
  if (!existsSync(snapshotDir)) return false;
  try {
    for (const entry of readdirSync(homeDir)) rmSync(join(homeDir, entry), { recursive: true, force: true });
    cpSync(snapshotDir, homeDir, { recursive: true, verbatimSymlinks: true });
    return true;
  } catch {
    return false;
  }
}

// Removes files written inside a home/cache directory after `sinceMs` (fallback when no snapshot exists).
export function wipeOnlineCaches(homeDir: string, sinceMs: number): number {
  if (!existsSync(homeDir)) return 0;
  let removed = 0;
  const walk = (dir: string) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
      } else if (st.mtimeMs > sinceMs) {
        try {
          rmSync(full, { force: true });
          removed++;
        } catch {
          // Best-effort cleanup of online-created cache entries.
        }
      }
    }
  };
  walk(homeDir);
  return removed;
}
