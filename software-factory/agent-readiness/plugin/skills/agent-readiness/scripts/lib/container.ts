import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute } from "node:path";
import { IDLE_MARK, IDLE_OFFLINE, OOM_MARK } from "./diagnose.ts";
import { pinnedRef } from "./images.ts";
import { GIT_IDENTITY_CONFIG, METADATA_HOSTS, METADATA_IPS, REGISTRY_FILES_ENV, isMetadataAddress, metadataBlockScript, metadataProbeScript, normalizedEnv, parseMetadataProbe, registryFileMounts, stripMetadataFromNoProxy } from "./proofenv.ts";
import type { MetadataEgressCheck, RegistryFileMount } from "./proofenv.ts";
import { runCommand } from "./run.ts";
import type { RunOutcome } from "./run.ts";
import { onTeardown, ownerGone } from "./teardown.ts";
import { fail, randomHex, shellQuote } from "./util.ts";

export { METADATA_HOSTS, METADATA_IPS, isMetadataAddress };
export type { MetadataEgressCheck };

export interface Runtime {
  bin: string;
}

// Only these runtimes: any other program given as --runtime would have its exit codes recorded as
// clean-container results. Podman isn't offered until a fixture run tests it, so auto never picks it
// and asking for it is refused rather than recorded as clean-container proof.
export const RUNTIMES = ["auto", "docker", "none"];
export const PODMAN_REFUSED = "Podman isn't supported yet: no fixture run has tested it, so its results can't count as clean-container proof. Use Docker (--runtime docker or auto), or --runtime none.";

export function detectRuntime(preference: string = "auto"): Runtime | null {
  if (preference === "podman") fail(PODMAN_REFUSED);
  if (!RUNTIMES.includes(preference)) fail(`--runtime takes ${RUNTIMES.join(", ")}; got ${preference}.`);
  if (preference === "none") return null;
  const r = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: 20000 });
  return r.status === 0 ? { bin: "docker" } : null;
}

// Fast bounded availability check for pre-init probing (never throws, respects SA_READINESS_RUNTIME=none).
export function dockerAvailable(timeoutMs: number = 1000): boolean {
  if ((process.env.SA_READINESS_RUNTIME || "auto") === "none") return false;
  const r = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8", timeout: timeoutMs });
  return r.status === 0;
}

// Labels on every container an audit starts: the process that started it and the machine it ran on,
// so the next init or replay can remove one whose process was killed before it could.
export const OWNER_PID_LABEL = "sa.readiness.pid";
export const OWNER_HOST_LABEL = "sa.readiness.host";
export const AUDIT_ID_LABEL = "sa.readiness.audit";
export const SIDECAR_ROLE_LABEL = "sa.readiness.role";
export const DOCKER_SOCKET_MOUNT_REFUSED = "mounting /var/run/docker.sock or another container runtime socket into a container is forbidden";

export function isDockerSocketPath(p: string): boolean {
  const norm = p.trim().toLowerCase().replace(/\\/g, "/");
  return /(?:^|\/)(?:docker|podman|containerd)\.sock$/.test(norm) || norm.includes("/var/run/docker.sock");
}

export function internalNetworkName(auditId: string): string {
  const safe = auditId.toLowerCase().replace(/[^a-z0-9_.-]/g, "-").slice(0, 48) || "run";
  return `readiness-net-${safe}`;
}

export function createInternalNetworkArgs(networkName: string, auditId: string): string[] {
  return [
    "network",
    "create",
    "--internal",
    "--label",
    `${OWNER_PID_LABEL}=${process.pid}`,
    "--label",
    `${OWNER_HOST_LABEL}=${hostname()}`,
    "--label",
    `${AUDIT_ID_LABEL}=${auditId}`,
    "--label",
    `${SIDECAR_ROLE_LABEL}=network`,
    networkName,
  ];
}

export function createInternalNetwork(runtime: Runtime, networkName: string, auditId: string): { ok: boolean; output: string } {
  const r = spawnSync(runtime.bin, createInternalNetworkArgs(networkName, auditId), { encoding: "utf8", timeout: 30000 });
  return { ok: r.status === 0, output: (r.stdout ?? "") + (r.stderr ?? "") };
}

export function removeNetwork(runtime: Runtime, networkName: string): { ok: boolean; output: string } {
  const r = spawnSync(runtime.bin, ["network", "rm", networkName], { encoding: "utf8", timeout: 30000 });
  return { ok: r.status === 0, output: (r.stdout ?? "") + (r.stderr ?? "") };
}

export function connectNetworkArgs(networkName: string, containerName: string, aliases: string[] = []): string[] {
  return ["network", "connect", ...aliases.flatMap((a) => ["--alias", a]), networkName, containerName];
}

export function connectNetwork(runtime: Runtime, networkName: string, containerName: string, aliases: string[] = []): { ok: boolean; output: string } {
  const r = spawnSync(runtime.bin, connectNetworkArgs(networkName, containerName, aliases), { encoding: "utf8", timeout: 30000 });
  return { ok: r.status === 0, output: (r.stdout ?? "") + (r.stderr ?? "") };
}

export function disconnectNetworkByName(runtime: Runtime, networkName: string, containerName: string): { ok: boolean; output: string } {
  const r = spawnSync(runtime.bin, disconnectArgs(containerName, networkName), { encoding: "utf8", timeout: 30000 });
  return { ok: r.status === 0, output: (r.stdout ?? "") + (r.stderr ?? "") };
}

export function pullImageRef(runtime: Runtime, imageRef: string, timeoutMs: number = pullTimeoutMs()): { ok: boolean; output: string } {
  const ref = pinnedRef(imageRef);
  if (spawnSync(runtime.bin, ["image", "inspect", "--format", "{{.Id}}", ref], { encoding: "utf8", timeout: 30000 }).status === 0) {
    return { ok: true, output: "" };
  }
  const r = spawnSync(runtime.bin, ["pull", ref], { encoding: "utf8", timeout: timeoutMs });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") {
    return { ok: false, output: `pulling ${ref} timed out` };
  }
  return { ok: r.status === 0, output: (r.stdout ?? "") + (r.stderr ?? "") };
}

export interface SidecarContainerSpec {
  name: string;
  alias: string;
  image: string;
  network: string;
  auditId: string;
  tmpfs?: string[];
  tmpfsSizeMb?: number;
  memoryMb?: number;
  cpus?: number | null;
  pids?: number;
  env?: Record<string, string>;
  readOnlyMounts?: { hostPath: string; containerPath: string }[];
  command?: string[];
}

export function sidecarStartArgs(spec: SidecarContainerSpec): string[] {
  for (const mount of spec.readOnlyMounts ?? []) {
    if (isDockerSocketPath(mount.hostPath) || isDockerSocketPath(mount.containerPath)) {
      fail(DOCKER_SOCKET_MOUNT_REFUSED);
    }
  }
  const memoryMb = Math.max(64, Math.min(4096, Math.round(spec.memoryMb ?? 512)));
  const pids = Math.max(64, Math.min(2048, Math.round(spec.pids ?? 256)));
  const tmpfsSizeMb = Math.max(32, Math.min(1024, Math.round(spec.tmpfsSizeMb ?? 256)));
  const args: string[] = [
    "run",
    "-d",
    "--rm",
    "--name",
    spec.name,
    "--network",
    spec.network,
    "--network-alias",
    spec.alias,
    "--label",
    `${OWNER_PID_LABEL}=${process.pid}`,
    "--label",
    `${OWNER_HOST_LABEL}=${hostname()}`,
    "--label",
    `${AUDIT_ID_LABEL}=${spec.auditId}`,
    "--label",
    `${SIDECAR_ROLE_LABEL}=sidecar`,
    "--security-opt",
    "no-new-privileges",
    "--init",
    ...metadataBlockArgs(),
    "--memory",
    `${memoryMb}m`,
    "--memory-swap",
    `${memoryMb}m`,
    "--pids-limit",
    String(pids),
  ];
  if (spec.cpus && spec.cpus > 0) args.push("--cpus", String(spec.cpus));
  for (const mountPath of spec.tmpfs ?? []) {
    args.push("--tmpfs", `${mountPath}:rw,size=${tmpfsSizeMb}m`);
  }
  for (const mount of spec.readOnlyMounts ?? []) {
    args.push("-v", `${mount.hostPath}:${mount.containerPath}:ro`);
  }
  for (const [k, v] of Object.entries(spec.env ?? {})) {
    args.push("-e", `${k}=${v}`);
  }
  args.push(pinnedRef(spec.image));
  if (spec.command?.length) args.push(...spec.command);
  return args;
}

export function startSidecarContainer(runtime: Runtime, spec: SidecarContainerSpec): { ok: boolean; output: string; name: string } {
  const args = sidecarStartArgs(spec);
  const r = spawnSync(runtime.bin, args, { encoding: "utf8", timeout: 120000 });
  return { ok: r.status === 0, output: (r.stdout ?? "") + (r.stderr ?? ""), name: spec.name };
}

export function stopSidecarContainer(runtime: Runtime, name: string): { ok: boolean; output: string } {
  const r = spawnSync(runtime.bin, ["rm", "-f", name], { encoding: "utf8", timeout: 60000 });
  return { ok: r.status === 0, output: (r.stdout ?? "") + (r.stderr ?? "") };
}

export function execInContainer(runtime: Runtime, name: string, command: string, timeoutMs = 30000): { ok: boolean; exitCode: number | null; output: string } {
  const r = spawnSync(runtime.bin, ["exec", name, "sh", "-c", command], { encoding: "utf8", timeout: timeoutMs });
  return { ok: r.status === 0, exitCode: r.status, output: (r.stdout ?? "") + (r.stderr ?? "") };
}

export function listAuditContainers(runtime: Runtime, auditId: string): string[] {
  const ps = spawnSync(runtime.bin, ["ps", "-a", "--filter", `label=${AUDIT_ID_LABEL}=${auditId}`, "--format", "{{.Names}}"], { encoding: "utf8", timeout: 30000 });
  if (ps.status !== 0) return [];
  return ps.stdout.split("\n").map((n) => n.trim()).filter(Boolean);
}

export function listAuditNetworks(runtime: Runtime, auditId: string): string[] {
  const ls = spawnSync(runtime.bin, ["network", "ls", "--filter", `label=${AUDIT_ID_LABEL}=${auditId}`, "--format", "{{.Name}}"], { encoding: "utf8", timeout: 30000 });
  if (ls.status !== 0) return [];
  return ls.stdout.split("\n").map((n) => n.trim()).filter(Boolean);
}

export function removeOrphanedNetworks(): string[] {
  const runtime = detectRuntime("auto");
  if (!runtime) return [];
  const ls = spawnSync(runtime.bin, ["network", "ls", "--filter", `label=${OWNER_PID_LABEL}`, "--format", "{{.Name}}"], { encoding: "utf8", timeout: 30000 });
  if (ls.status !== 0) return [];
  const removed: string[] = [];
  for (const name of ls.stdout.split("\n").map((n) => n.trim()).filter((n) => n.startsWith("readiness-net-"))) {
    const info = spawnSync(runtime.bin, ["network", "inspect", "-f", `{{index .Labels "${OWNER_PID_LABEL}"}}\t{{index .Labels "${OWNER_HOST_LABEL}"}}`, name], { encoding: "utf8", timeout: 30000 });
    if (info.status !== 0) continue;
    const [pid, host] = info.stdout.trim().split("\t");
    if (!ownerGone(Number(pid), host ?? "")) continue;
    if (spawnSync(runtime.bin, ["network", "rm", name], { encoding: "utf8", timeout: 30000 }).status === 0) removed.push(`network ${name}`);
  }
  return removed;
}

// Containers whose starting process is gone, whatever their age: an audit stopped by a signal it
// couldn't catch. A container another audit is still using keeps running.
export function removeOrphanedContainers(): string[] {
  const runtime = detectRuntime("auto");
  if (!runtime) return [];
  const listArgs = ["ps", "-a", "--filter", `label=${OWNER_PID_LABEL}`, "--format", `{{.Names}}\t{{.Label "${OWNER_PID_LABEL}"}}\t{{.Label "${OWNER_HOST_LABEL}"}}`];
  let ps = spawnSync(runtime.bin, listArgs, { encoding: "utf8", timeout: 30000 });
  if (ps.status !== 0) ps = spawnSync(runtime.bin, listArgs, { encoding: "utf8", timeout: 30000 });
  if (ps.status !== 0) return [];
  const removed: string[] = [];
  for (const line of ps.stdout.split("\n").filter(Boolean)) {
    const [name, pid, host] = line.split("\t");
    if (!name?.startsWith("readiness-") || !ownerGone(Number(pid), host ?? "")) continue;
    let rm = spawnSync(runtime.bin, ["rm", "-f", name], { encoding: "utf8", timeout: 60000 });
    if (rm.status !== 0) {
      const still = spawnSync(runtime.bin, ["ps", "-a", "--filter", `name=^${name}$`, "--format", "{{.Names}}"], { encoding: "utf8", timeout: 15000 });
      if (still.status === 0 && still.stdout.trim() === name) {
        rm = spawnSync(runtime.bin, ["rm", "-f", name], { encoding: "utf8", timeout: 60000 });
      }
    }
    if (rm.status === 0) removed.push(`container ${name}`);
  }
  return removed;
}

// Containers an audit left behind: named for an audit, other than `keep`'s, and older than
// `olderThanMs`, so another repo's audit running on this machine now keeps its own. Removed, and
// their names returned.
export function removeLeftoverContainers(olderThanMs: number, keep: string | null, now = Date.now()): string[] {
  const runtime = detectRuntime("auto");
  if (!runtime) return [];
  const ps = spawnSync(runtime.bin, ["ps", "-a", "--filter", "name=readiness-aud-", "--format", "{{.Names}}"], { encoding: "utf8", timeout: 30000 });
  const names = ps.status === 0 ? ps.stdout.split("\n").map((n) => n.trim()).filter((n) => n.startsWith("readiness-aud-") && !(keep && n.startsWith(`readiness-${keep}-`))) : [];
  const removed: string[] = [];
  for (const name of names) {
    const created = Date.parse(spawnSync(runtime.bin, ["inspect", "-f", "{{.Created}}", name], { encoding: "utf8", timeout: 30000 }).stdout.trim());
    if (!(now - created > olderThanMs)) continue;
    if (spawnSync(runtime.bin, ["rm", "-f", name], { encoding: "utf8", timeout: 60000 }).status === 0) removed.push(`container ${name}`);
  }
  return removed;
}

// The images built from a repo's declared environment, which only speed up the next audit.
export function removeEnvImages(): string[] {
  const runtime = detectRuntime("auto");
  if (!runtime) return [];
  const ls = spawnSync(runtime.bin, ["images", "--format", "{{.Repository}}:{{.Tag}}", "--filter", "reference=readiness-env-*"], { encoding: "utf8", timeout: 30000 });
  const refs = ls.status === 0 ? ls.stdout.split("\n").map((n) => n.trim()).filter((n) => n.startsWith("readiness-env-")) : [];
  return refs.filter((ref) => spawnSync(runtime.bin, ["rmi", ref], { encoding: "utf8", timeout: 60000 }).status === 0).map((ref) => `image ${ref}`);
}

export function buildImage(runtime: Runtime, contextDir: string, dockerfile: string, tag: string): { ok: boolean; output: string } {
  const r = spawnSync(runtime.bin, ["build", "-q", "-t", tag, "-f", dockerfile, contextDir], { encoding: "utf8", timeout: 1800000, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, output: (r.stdout ?? "") + (r.stderr ?? "") };
}

export interface Limits {
  cpus: number | null;
  memoryMb: number;
  pids: number;
}

const GIB = 1024 * 1024 * 1024;

// What a replay may use: three quarters of the machine the runtime reports (Docker Desktop's VM on a
// Mac, not the Mac), between 2 and 16 GiB of memory with no swap on top, and 4096 processes. A CPU
// limit is set only when the runtime says how many it has, since asking for more fails the start.
export function limitsFor(ncpu: number | null, memBytes: number | null): Limits {
  const cpus = ncpu && ncpu > 0 ? Math.max(1, Math.min(ncpu, Math.floor(ncpu * 0.75) || 1)) : null;
  const mem = memBytes && memBytes > 0 ? Math.floor(memBytes * 0.75) : 8 * GIB;
  return { cpus, memoryMb: Math.round(Math.min(16 * GIB, Math.max(2 * GIB, mem)) / (1024 * 1024)), pids: 4096 };
}

// `readiness replay --memory MB` sets this, for a build or test suite that needs more than the
// default share of the runtime's memory.
export const MEMORY_ENV = "SA_READINESS_MEMORY_MB";

export function memoryOverride(env: Record<string, string | undefined> = process.env): number | null {
  const v = env[MEMORY_ENV];
  if (!v) return null;
  const mb = Number(v);
  if (!Number.isInteger(mb) || mb < 256) fail(`--memory takes a whole number of MB, at least 256; got ${v}.`);
  return mb;
}

export function probeLimits(runtime: Runtime): Limits {
  const r = spawnSync(runtime.bin, ["info", "--format", "{{.NCPU}} {{.MemTotal}}"], { encoding: "utf8", timeout: 20000 });
  const [ncpu, mem] = r.status === 0 ? r.stdout.trim().split(/\s+/).map(Number) : [NaN, NaN];
  const limits = limitsFor(Number.isFinite(ncpu) ? ncpu : null, Number.isFinite(mem) ? mem : null);
  const asked = memoryOverride();
  return asked ? { ...limits, memoryMb: asked } : limits;
}

// Behind a proxy or TLS inspection, installs need the same settings the host has. A CA variable
// names a host path, so that file is mounted read-only at the same path.
export const NETWORK_ENV = ["HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"];
export const CA_ENV = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "REQUESTS_CA_BUNDLE", "PIP_CERT"];

// Every capability is dropped, then the few the audit's own setup needs as root are added back:
// installing packages (apt drops to its own user, dpkg sets owners and modes) and killing a
// timed-out command. The repo's commands run as an ordinary user with no-new-privileges, so they
// hold none of them.
export const CAPS_ADDED = ["CHOWN", "DAC_OVERRIDE", "FOWNER", "FSETID", "KILL", "SETGID", "SETUID"];

// The pnpm store lives in the container's home: on its own pnpm would put it at the root of the
// bind-mounted work tree, where lint and the snapshot of the tree would see it. pnpm 11 reads only
// pnpm_config_*, older pnpm only npm_config_*, so both are set.
export const PNPM_STORE = "/tmp/home/.pnpm-store";

// How long a first pull of an image may take, apart from starting the container.
export const PULL_MINUTES_ENV = "SA_READINESS_PULL_MINUTES";
export function pullTimeoutMs(env: Record<string, string | undefined> = process.env): number {
  const m = Number(env[PULL_MINUTES_ENV]);
  return (Number.isFinite(m) && m > 0 ? m : 30) * 60000;
}

// How long a container may live: past it, its `sleep` ends and --rm removes it, so one an audit
// couldn't stop still goes away on its own.
export const DEFAULT_LIFETIME_SEC = 4 * 3600;

// Hostname blackholes added at container start so DNS-based cloud metadata lookups resolve to
// loopback without requiring NET_ADMIN.
export const METADATA_ADD_HOSTS = ["metadata.google.internal:127.0.0.1", "metadata.goog:127.0.0.1"] as const;

export function metadataBlockArgs(): string[] {
  return METADATA_ADD_HOSTS.flatMap((entry) => ["--add-host", entry]);
}

// Tag for the throwaway post-install snapshot image used to run offline confirmation in a fresh
// container after an online retry so online-warmed caches never mask a network dependency.
export function postInstallImageTag(name: string, revision = "latest"): string {
  const safe = name.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
  const rev = revision.toLowerCase().replace(/[^a-z0-9_.-]/g, "-") || "latest";
  return `readiness-postinstall-${safe}:${rev}`;
}

// Deterministic UTF-8 locale inside audit containers, with safe fallback to C when the image
// doesn't ship C.UTF-8 so locale-dependent sorting/encoding never causes flaky audit diffs.
export const CONTAINER_LOCALE = "C.UTF-8";
export const FALLBACK_LOCALE = "C";

export function containerLocaleEnv(locale: string = CONTAINER_LOCALE): Record<string, string> {
  return { LANG: locale, LC_ALL: locale };
}

export function localeProbeCommand(): string {
  return `if command -v locale >/dev/null 2>&1; then if locale -a 2>/dev/null | grep -qiE '^c\\.utf-?8$'; then echo ${CONTAINER_LOCALE}; else echo ${FALLBACK_LOCALE}; fi; else w=$(LC_ALL=${CONTAINER_LOCALE} LANG=${CONTAINER_LOCALE} bash -c 'true' 2>&1); if [ -z "$w" ]; then echo ${CONTAINER_LOCALE}; else echo ${FALLBACK_LOCALE}; fi; fi`;
}

export function parseLocaleProbe(ok: boolean, output: string): string {
  if (!ok) return FALLBACK_LOCALE;
  const last = output.trim().split(/\r?\n/).pop()?.trim() ?? "";
  return last === CONTAINER_LOCALE ? CONTAINER_LOCALE : FALLBACK_LOCALE;
}

// Starts a fresh container from a committed post-install snapshot with `--network none` so the
// confirmation run starts completely offline with no online-warmed container caches.
export function freshOfflineStartArgs(name: string, snapshotImage: string, hostDir: string, limits: Limits | null = null, lifetimeSec = DEFAULT_LIFETIME_SEC, locale: string = CONTAINER_LOCALE): string[] {
  const args = [
    "run",
    "-d",
    "--rm",
    "--network",
    "none",
    "--name",
    name,
    "--label",
    `${OWNER_PID_LABEL}=${process.pid}`,
    "--label",
    `${OWNER_HOST_LABEL}=${hostname()}`,
    "-v",
    `${hostDir}:/work`,
    "-w",
    "/work",
    "-e",
    "CI=1",
    "-e",
    `HOME=${HOME_DIR}`,
    "-e",
    `npm_config_store_dir=${PNPM_STORE}`,
    "-e",
    `pnpm_config_store_dir=${PNPM_STORE}`,
  ];
  args.push("--cap-drop=ALL", ...CAPS_ADDED.map((c) => `--cap-add=${c}`), "--security-opt", "no-new-privileges", "--init");
  args.push(...metadataBlockArgs());
  for (const [k, v] of Object.entries({ ...normalizedEnv(GIT_CONFIG), ...containerLocaleEnv(locale) })) args.push("-e", `${k}=${v}`);
  if (limits) {
    if (limits.cpus) args.push("--cpus", String(limits.cpus));
    args.push("--memory", `${limits.memoryMb}m`, "--memory-swap", `${limits.memoryMb}m`, "--pids-limit", String(limits.pids));
  }
  args.push(snapshotImage, "sleep", String(Math.max(60, Math.round(lifetimeSec))));
  return args;
}

// Starts a fresh online container from a committed post-install snapshot when reconnecting after
// `confirmInFreshContainer()` replaced the container with `--network none` (which Docker forbids
// reattaching to `bridge`).
export function freshOnlineStartArgs(name: string, snapshotImage: string, hostDir: string, limits: Limits | null = null, lifetimeSec = DEFAULT_LIFETIME_SEC, locale: string = CONTAINER_LOCALE, env: Record<string, string | undefined> = process.env, pathExists: (p: string) => boolean = existsSync): string[] {
  const args = [
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "--label",
    `${OWNER_PID_LABEL}=${process.pid}`,
    "--label",
    `${OWNER_HOST_LABEL}=${hostname()}`,
    "-v",
    `${hostDir}:/work`,
    "-w",
    "/work",
    "-e",
    "CI=1",
    "-e",
    `HOME=${HOME_DIR}`,
    "-e",
    `npm_config_store_dir=${PNPM_STORE}`,
    "-e",
    `pnpm_config_store_dir=${PNPM_STORE}`,
  ];
  args.push("--cap-drop=ALL", ...CAPS_ADDED.map((c) => `--cap-add=${c}`), "--security-opt", "no-new-privileges", "--init");
  args.push(...metadataBlockArgs());
  for (const [k, v] of Object.entries({ ...normalizedEnv(GIT_CONFIG), ...containerLocaleEnv(locale) })) args.push("-e", `${k}=${v}`);
  if (limits) {
    if (limits.cpus) args.push("--cpus", String(limits.cpus));
    args.push("--memory", `${limits.memoryMb}m`, "--memory-swap", `${limits.memoryMb}m`, "--pids-limit", String(limits.pids));
  }
  for (const key of NETWORK_ENV) {
    const val = env[key];
    if (!val) continue;
    if ((key === "NO_PROXY" || key === "no_proxy") && val.split(",").some((part) => isMetadataAddress(part))) {
      const cleaned = stripMetadataFromNoProxy(val);
      if (cleaned) args.push("-e", `${key}=${cleaned}`);
    } else {
      args.push("-e", key);
    }
  }
  for (const key of CA_ENV) {
    const path = env[key];
    if (!path || !isAbsolute(path) || !pathExists(path)) continue;
    args.push("-e", key, "-v", `${path}:${path}:ro`);
  }
  args.push(snapshotImage, "sleep", String(Math.max(60, Math.round(lifetimeSec))));
  return args;
}

// Fallback cache-wipe command when a fresh snapshot container cannot be created: deletes files
// created in HOME_DIR or /tmp caches after `markerFile` (stamped before the online retry).
export function wipeOnlineCachesCommand(markerFile: string): string {
  const m = shellQuote(markerFile);
  return `if [ -f ${m} ]; then find ${HOME_DIR} /tmp/cache -maxdepth 8 -type f -newer ${m} -delete 2>/dev/null; find ${HOME_DIR} -depth -type d -empty -delete 2>/dev/null; rm -f ${m}; fi; true`;
}

export function startArgs(name: string, image: string, hostDir: string, limits: Limits | null = null, env: Record<string, string | undefined> = process.env, pathExists: (p: string) => boolean = existsSync, lifetimeSec = DEFAULT_LIFETIME_SEC, locale: string = CONTAINER_LOCALE, registryMounts?: readonly RegistryFileMount[]): string[] {
  const args = ["run", "-d", "--rm", "--name", name, "--label", `${OWNER_PID_LABEL}=${process.pid}`, "--label", `${OWNER_HOST_LABEL}=${hostname()}`, "-v", `${hostDir}:/work`, "-w", "/work", "-e", "CI=1", "-e", `HOME=${HOME_DIR}`, "-e", `npm_config_store_dir=${PNPM_STORE}`, "-e", `pnpm_config_store_dir=${PNPM_STORE}`];
  args.push("--cap-drop=ALL", ...CAPS_ADDED.map((c) => `--cap-add=${c}`), "--security-opt", "no-new-privileges");
  // An init as PID 1 reaps orphaned processes. Without it a killed child stays a zombie, and a test
  // that checks its process tree was stopped (kill -0) sees it as still running.
  args.push("--init", ...metadataBlockArgs());
  for (const [k, v] of Object.entries({ ...normalizedEnv(GIT_CONFIG), ...containerLocaleEnv(locale) })) args.push("-e", `${k}=${v}`);
  if (limits) {
    if (limits.cpus) args.push("--cpus", String(limits.cpus));
    args.push("--memory", `${limits.memoryMb}m`, "--memory-swap", `${limits.memoryMb}m`, "--pids-limit", String(limits.pids));
  }
  for (const key of NETWORK_ENV) {
    const val = env[key];
    if (!val) continue;
    if ((key === "NO_PROXY" || key === "no_proxy") && val.split(",").some((part) => isMetadataAddress(part))) {
      const cleaned = stripMetadataFromNoProxy(val);
      if (cleaned) args.push("-e", `${key}=${cleaned}`);
    } else {
      args.push("-e", key);
    }
  }
  for (const key of CA_ENV) {
    const path = env[key];
    if (!path || !isAbsolute(path) || !pathExists(path)) continue;
    args.push("-e", key, "-v", `${path}:${path}:ro`);
  }
  const mounts = registryMounts ?? (env[REGISTRY_FILES_ENV] ? registryFileMounts(env, { homeDir: HOME_DIR }) : []);
  for (const mount of mounts) {
    if (isDockerSocketPath(mount.hostPath) || isDockerSocketPath(mount.containerPath)) {
      fail(DOCKER_SOCKET_MOUNT_REFUSED);
    }
    args.push("-v", `${mount.hostPath}:${mount.containerPath}:ro`);
    for (const [k, v] of Object.entries(mount.env ?? {})) {
      args.push("-e", `${k}=${v}`);
    }
  }
  args.push(pinnedRef(image), "sleep", String(Math.max(60, Math.round(lifetimeSec))));
  return args;
}

// Every command carries an id in its environment, which its children inherit, so a command that
// times out is killed inside the container and not just its docker exec client on the host.
export const EXEC_ID = "SA_READINESS_EXEC";

// The image's PATH, saved before the login profile runs: Debian's /etc/profile resets PATH for a
// login shell, which drops what the image's ENV PATH added, such as /usr/local/go/bin,
// /usr/local/cargo/bin or the JDK's bin. The login shell still runs, for what profile.d sets up;
// the image's PATH just goes back in front.
export const IMAGE_PATH_VAR = "SA_READINESS_IMAGE_PATH";

export function loginShell(command: string, pipefail: boolean): string[] {
  const inner = `export PATH="$${IMAGE_PATH_VAR}:$PATH"; unset ${IMAGE_PATH_VAR}; ${command}`;
  return ["bash", "-c", `${IMAGE_PATH_VAR}="$PATH" exec bash${pipefail ? " -o pipefail" : ""} -lc ${shellQuote(inner)}`];
}

export function execArgs(name: string, command: string, cwd: string, user: string | null = null, env: string[] = [], execId: string | null = null): string[] {
  const dir = cwd === "." || cwd === "" ? "/work" : `/work/${cwd}`;
  const vars = [...env.flatMap((k) => ["-e", k]), ...(execId ? ["-e", `${EXEC_ID}=${execId}`] : [])];
  return ["exec", ...(user ? ["-u", user] : []), "-w", dir, ...vars, name, ...loginShell(command, true)];
}

// Prints "idle" when the command's processes used no CPU over two seconds, "busy" otherwise: user
// plus system ticks from /proc/<pid>/stat, summed over every process carrying the command's id.
export function idleCommand(execId: string): string {
  const ticks = `t=0; for p in /proc/[0-9]*; do tr '\\0' '\\n' < "$p/environ" 2>/dev/null | grep -qx '${EXEC_ID}=${execId}' || continue; s=$(sed 's/^.*) //' "$p/stat" 2>/dev/null) || continue; set -- $s; t=$((t + \${12:-0} + \${13:-0})); done; echo $t`;
  return `a=$(${ticks}); sleep 2; b=$(${ticks}); [ "$a" = "$b" ] && echo idle || echo busy`;
}

// Run as the same user as the command, which may read its processes' environment.
export function killCommand(execId: string): string {
  return `for p in /proc/[0-9]*; do tr '\\0' '\\n' < "$p/environ" 2>/dev/null | grep -qx '${EXEC_ID}=${execId}' && kill -9 "\${p#/proc/}" 2>/dev/null; done; true`;
}

// CI runs the repo's commands as an ordinary user, and tests that check file permissions only
// pass there. Root on the host means no ordinary user to borrow, so commands run as the image's.
export function hostUser(): string | null {
  const uid = process.getuid?.();
  const gid = process.getgid?.();
  return uid === undefined || uid === 0 ? null : `${uid}:${gid}`;
}

// The home every command shares, and the one the audit's own setup uses as the image's user, so
// pip, npm and the rest leave their caches there instead of root-owned files in the shared one.
export const HOME_DIR = "/tmp/home";
export const SETUP_HOME = "/tmp/readiness-setup-home";
// The audit's git identity, outside the work tree; GIT_CONFIG_SYSTEM points every command at it.
export const GIT_CONFIG = "/tmp/readiness-gitconfig";

export function imageUserArgs(name: string, command: string, env: string[] = []): string[] {
  return ["exec", "-e", `HOME=${SETUP_HOME}`, ...env.flatMap((k) => ["-e", k]), name, ...loginShell(`mkdir -p ${SETUP_HOME} && ${command}`, false)];
}

// Hands what root left under these folders to the ordinary user: only root's files, one at a time,
// never following a link and never leaving the folder's filesystem. Not `chown -R`, which as root
// would also act on whatever a link in the repo points to.
export function reclaimCommand(user: string, dirs: string[]): string {
  return `find ${dirs.join(" ")} -xdev -uid 0 -exec chown -h ${user} {} + 2>/dev/null; true`;
}

export function homeCommand(user: string | null): string {
  return `mkdir -p ${HOME_DIR} && chmod 1777 ${HOME_DIR}${user ? ` && ${reclaimCommand(user, [HOME_DIR])}` : ""}`;
}

// The ordinary user is the host's uid, which the image usually has no /etc/passwd line for (1001 on
// GitHub's runners, 501 on a Mac). Tools that look up their own user fail without one, such as the
// .NET SDK's NuGet migrations. So the audit adds one, as OpenShift does for arbitrary uids, and a
// group line when the gid has none. An image whose user can't write /etc/passwd keeps it as it is:
// prints "present", "added" or "missing".
export function userEntryCommand(user: string): string {
  const [uid, gid] = user.split(":");
  const has = (file: string, id: string) => `{ getent ${file === "/etc/passwd" ? "passwd" : "group"} ${id} >/dev/null 2>&1 || grep -q '^[^:]*:[^:]*:${id}:' ${file} 2>/dev/null; }`;
  const group = `if ! ${has("/etc/group", gid)}; then echo 'readiness:x:${gid}:' >> /etc/group 2>/dev/null || echo group-missing; fi`;
  return `if ${has("/etc/passwd", uid)}; then echo present; elif echo 'readiness:x:${uid}:${gid}:readiness:${HOME_DIR}:/bin/sh' >> /etc/passwd 2>/dev/null; then echo added; else echo missing; fi; ${group}`;
}

export type UserEntry = "present" | "added" | "missing";

export function parseUserEntry(ok: boolean, output: string): UserEntry {
  if (!ok || /\bmissing\b/.test(output)) return "missing";
  return /\badded\b/.test(output) ? "added" : "present";
}

// Streams a folder out of a created (never started) container of another image into a staging
// folder of the audit's container, as a tar through the runtime's `cp`, so nothing in either image runs.
export function copyPipeline(bin: string, source: string, from: string, target: string, stage: string): string {
  return `${shellQuote(bin)} cp ${shellQuote(`${source}:${from}`)} - | ${shellQuote(bin)} cp - ${shellQuote(`${target}:${stage}`)}`;
}

export function disconnectArgs(name: string, network = "bridge"): string[] {
  return ["network", "disconnect", network, name];
}

export function networksArgs(name: string): string[] {
  return ["inspect", "-f", "{{range $k, $v := .NetworkSettings.Networks}}{{$k}} {{end}}", name];
}

export class ContainerSession {
  runtime: Runtime;
  name: string;
  image: string;
  hostDir: string;
  // Passed to the setup steps only: the doctor, the installs and the audit's tool setup.
  registryEnv: string[];
  user: string | null;
  limits: Limits | null;
  // Whether the ordinary user has an /etc/passwd line in the container; null when commands run as
  // the image's own user.
  userEntry: UserEntry | null = null;
  // Set once disconnectNetwork() has cut every network.
  offline = false;
  // The networks disconnectNetwork() cut, so reconnectNetwork() can attach them again.
  cutFrom: string[] = [];
  // Audit-owned Docker --internal networks (hosting emulated sidecars) that stay attached after
  // public egress networks are detached before offline test/smoke phases.
  internalNetworks: string[] = [];
  lifetimeSec: number;
  // Processes the kernel stopped at the memory limit so far, from the container's cgroup.
  oomKills = 0;
  pullTimeoutMs = pullTimeoutMs();
  // Active container locale: C.UTF-8 when the image supports it, falling back cleanly to C.
  locale: string = CONTAINER_LOCALE;
  // Result of probing/blocking cloud metadata IPs during online setup phases.
  metadataEgress: MetadataEgressCheck | null = null;
  blockedBy: string | null = null;
  // Clean post-install snapshot image taken before an online retry so offline confirmation runs
  // in a fresh --network none container rather than reusing online-warmed caches.
  postInstallSnapshot: string | null = null;
  reconnectedOnline = false;
  freshConfirmUsed = false;
  private onlineMarker: string | null = null;
  private runningFromSnapshot: string | null = null;
  private staleSnapshots: string[] = [];
  private dropTeardown: (() => void) | null = null;

  constructor(runtime: Runtime, name: string, image: string, hostDir: string, registryEnv: string[], user: string | null = hostUser(), limits: Limits | null = null, lifetimeSec = DEFAULT_LIFETIME_SEC) {
    this.runtime = runtime;
    this.name = name;
    this.image = image;
    this.hostDir = hostDir;
    this.registryEnv = registryEnv;
    this.user = user;
    this.limits = limits;
    this.lifetimeSec = lifetimeSec;
  }

  // Pulls the image when this machine doesn't have it yet, with its own limit and the runtime's
  // progress lines on stderr: a first pull of a large image on a slow link can outlast `run`'s.
  pullImage(log: (s: string) => void = () => {}): { ok: boolean; output: string } {
    const ref = pinnedRef(this.image);
    if (spawnSync(this.runtime.bin, ["image", "inspect", "--format", "{{.Id}}", ref], { encoding: "utf8", timeout: 30000 }).status === 0) return { ok: true, output: "" };
    const limit = this.pullTimeoutMs >= 60000 ? `${Math.round(this.pullTimeoutMs / 60000)} minutes` : `${Math.round(this.pullTimeoutMs / 1000)} seconds`;
    log(`Pulling ${this.image}, which this machine doesn't have yet (up to ${limit}; ${this.runtime.bin}'s progress follows on stderr).`);
    const t0 = Date.now();
    const r = spawnSync(this.runtime.bin, ["pull", ref], { encoding: "utf8", timeout: this.pullTimeoutMs, stdio: ["ignore", 2, "pipe"] });
    if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return { ok: false, output: `the image pull didn't finish in ${limit}; pull ${ref} by hand, or set ${PULL_MINUTES_ENV} higher, and run it again` };
    if (r.status !== 0) return { ok: false, output: r.stderr ?? "" };
    log(`Pulled ${this.image} in ${Math.max(1, Math.round((Date.now() - t0) / 1000))} s.`);
    return { ok: true, output: "" };
  }

  // Attempts best-effort route/firewall blocking and probes cloud metadata IPs (169.254.169.254,
  // fd00:ec2::254). Records blockedBy cleanly if a metadata endpoint is reachable during online setup.
  enforceMetadataBlock(timeoutMs = 500): MetadataEgressCheck {
    const res = this.asImageUser(`${metadataBlockScript()}\n${metadataProbeScript(timeoutMs)}`, 15000);
    const check = parseMetadataProbe(res.output);
    this.metadataEgress = check;
    this.blockedBy = check.reachableIps.length > 0 ? check.blocked_by : null;
    return check;
  }

  start(log: (s: string) => void = () => {}): { ok: boolean; output: string; blocked_by?: string } {
    const env = { ...process.env } as Record<string, string>;
    this.dropTeardown = onTeardown(() => this.stop(60000));
    const pulled = this.pullImage(log);
    if (!pulled.ok) return pulled;
    const r = spawnSync(this.runtime.bin, startArgs(this.name, this.image, this.hostDir, this.limits, process.env, existsSync, this.lifetimeSec), { encoding: "utf8", env, timeout: 300000 });
    if (r.status === 0) {
      if (this.user) {
        const entry = this.asImageUser(userEntryCommand(this.user), 30000);
        this.userEntry = parseUserEntry(entry.ok, entry.output);
      }
      this.asImageUser(`printf %s ${shellQuote(GIT_IDENTITY_CONFIG)} > ${GIT_CONFIG} && chmod 644 ${GIT_CONFIG}`, 30000);
      this.reclaimHome();
      const loc = this.asImageUser(localeProbeCommand(), 15000);
      this.locale = parseLocaleProbe(loc.ok, loc.output);
      const meta = this.enforceMetadataBlock();
      if (!meta.ok && meta.reachableIps.length > 0) {
        this.remove();
        return { ok: false, output: meta.detail, blocked_by: meta.blocked_by ?? undefined };
      }
    }
    return { ok: r.status === 0, output: (r.stdout ?? "") + (r.stderr ?? "") };
  }

  // The repo's own declared setup runs as its image's user; everything else as the ordinary user.
  async exec(command: string, cwd: string, timeoutSec: number, opts: { imageUser?: boolean; registry?: boolean; env?: Record<string, string> } = {}): Promise<RunOutcome> {
    if (!this.offline && this.blockedBy) {
      return {
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        output: `readiness: blocked (${this.blockedBy}): ${this.metadataEgress?.detail ?? "cloud metadata endpoint reachable during online phase"}\n`,
      };
    }
    const user = opts.imageUser ? null : this.user;
    const execId = randomHex(6);
    const localeEnv = this.locale !== CONTAINER_LOCALE ? Object.entries(containerLocaleEnv(this.locale)).map(([k, v]) => `${k}=${v}`) : [];
    const env = [...localeEnv, ...(opts.registry ? this.registryEnv : []), ...Object.entries(opts.env ?? {}).map(([k, v]) => `${k}=${v}`)];
    const argv = [this.runtime.bin, ...execArgs(this.name, command, cwd, user, env, execId)].map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
    let out = await runCommand(argv, process.cwd(), process.env as Record<string, string>, timeoutSec);
    if (out.timedOut) {
      const idle = spawnSync(this.runtime.bin, ["exec", ...(user ? ["-u", user] : []), this.name, "bash", "-c", idleCommand(execId)], { encoding: "utf8", timeout: 15000 });
      if ((idle.stdout ?? "").trim() === "idle") out = { ...out, output: `${out.output}\n${IDLE_MARK}: no CPU in its last 2 seconds${this.offline ? `, ${IDLE_OFFLINE}` : ""}\n` };
      spawnSync(this.runtime.bin, ["exec", ...(user ? ["-u", user] : []), this.name, "bash", "-c", killCommand(execId)], { encoding: "utf8", timeout: 30000 });
    } else if (out.exitCode !== 0) {
      const kills = this.readOomKills();
      if (kills !== null && kills > this.oomKills) {
        out = { ...out, output: `${out.output}\n${oomNote(this.limits?.memoryMb ?? null, kills - this.oomKills)}\n` };
        this.oomKills = kills;
      }
    }
    if (opts.imageUser && this.user) {
      this.asImageUser(reclaimCommand(this.user, ["/work"]));
      this.reclaimHome();
    }
    return out;
  }

  asImageUser(command: string, timeoutMs = 300000, opts: { registry?: boolean } = {}): { ok: boolean; output: string } {
    const localeEnv = this.locale !== CONTAINER_LOCALE ? Object.entries(containerLocaleEnv(this.locale)).map(([k, v]) => `${k}=${v}`) : [];
    const r = spawnSync(this.runtime.bin, imageUserArgs(this.name, command, [...localeEnv, ...(opts.registry ? this.registryEnv : [])]), { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
    return { ok: r.status === 0, output: (r.stdout ?? "") + (r.stderr ?? "") };
  }

  // Copies a folder of another pinned image into this container, with the network still on for the pull.
  copyFromImage(image: string, from: string, to: string, timeoutMs = 900000): { ok: boolean; output: string } {
    const created = spawnSync(this.runtime.bin, ["create", "--name", `${this.name}-src-${randomHex(3)}`, "--label", `${OWNER_PID_LABEL}=${process.pid}`, "--label", `${OWNER_HOST_LABEL}=${hostname()}`, pinnedRef(image)], { encoding: "utf8", timeout: timeoutMs });
    if (created.status !== 0) return { ok: false, output: (created.stdout ?? "") + (created.stderr ?? "") };
    const source = created.stdout.trim().split("\n").pop()!;
    const stage = `/tmp/readiness-copy-${randomHex(3)}`;
    const drop = onTeardown(() => spawnSync(this.runtime.bin, ["rm", "-f", source], { encoding: "utf8" }));
    try {
      const mk = this.asImageUser(`mkdir -p ${stage}`, 30000);
      if (!mk.ok) return mk;
      const piped = spawnSync("bash", ["-o", "pipefail", "-c", copyPipeline(this.runtime.bin, source, from, this.name, stage)], { encoding: "utf8", timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 });
      if (piped.status !== 0) return { ok: false, output: (piped.stdout ?? "") + (piped.stderr ?? "") };
      return this.asImageUser(`mkdir -p ${shellQuote(dirname(to))} && rm -rf ${shellQuote(to)} && mv ${shellQuote(`${stage}/${basename(from)}`)} ${shellQuote(to)} && rm -rf ${stage}`, 120000);
    } finally {
      drop();
      spawnSync(this.runtime.bin, ["rm", "-f", source], { encoding: "utf8" });
    }
  }

  // Gives the shared home, and the caches a setup step left in it, back to the ordinary user.
  reclaimHome(): void {
    this.asImageUser(homeCommand(this.user));
  }

  enableCorepack(): void {
    this.asImageUser("command -v corepack >/dev/null && corepack enable >/dev/null 2>&1 || true", 60000);
  }

  private baseName(): string {
    return this.name.replace(/-(?:confirm|online)-[0-9a-f]+$/, "");
  }

  private removeSnapshotImage(tag: string): void {
    const r = spawnSync(this.runtime.bin, ["rmi", "-f", tag], { encoding: "utf8", timeout: 60000 });
    if (r.status !== 0 && !this.staleSnapshots.includes(tag)) {
      this.staleSnapshots.push(tag);
    }
  }

  private pruneStaleSnapshots(): void {
    if (!this.staleSnapshots.length) return;
    const remaining: string[] = [];
    for (const tag of this.staleSnapshots) {
      if (tag === this.postInstallSnapshot || tag === this.runningFromSnapshot) {
        remaining.push(tag);
        continue;
      }
      const r = spawnSync(this.runtime.bin, ["rmi", "-f", tag], { encoding: "utf8", timeout: 60000 });
      if (r.status !== 0) remaining.push(tag);
    }
    this.staleSnapshots = remaining;
  }

  // Captures the clean offline post-install container state right before an online retry so the
  // subsequent offline confirmation can boot a fresh --network none container from it.
  snapshotPostInstall(): boolean {
    if (!this.postInstallSnapshot) {
      const tag = postInstallImageTag(this.baseName());
      const committed = spawnSync(this.runtime.bin, ["commit", this.name, tag], { encoding: "utf8", timeout: 120000 });
      if (committed.status === 0) this.postInstallSnapshot = tag;
    }
    this.onlineMarker = `/tmp/.readiness-online-${randomHex(4)}`;
    this.asImageUser(`touch ${shellQuote(this.onlineMarker)}`, 15000);
    return Boolean(this.postInstallSnapshot);
  }

  // Re-commits the current container state as the active post-install snapshot (for example after
  // adding a missing tool such as git) so fresh offline confirmations and reconnects keep the
  // updated image. Keeps the prior snapshot intact if commit fails and cleans up the superseded
  // snapshot image once no running container references it.
  refreshPostInstallSnapshot(): boolean {
    const prev = this.postInstallSnapshot;
    const base = this.baseName();
    let tag = postInstallImageTag(base, prev ? randomHex(4) : "latest");
    while (tag === prev) tag = postInstallImageTag(base, randomHex(4));
    const committed = spawnSync(this.runtime.bin, ["commit", this.name, tag], { encoding: "utf8", timeout: 120000 });
    if (committed.status !== 0) return false;
    this.postInstallSnapshot = tag;
    if (prev && prev !== tag) {
      if (this.runningFromSnapshot === prev) {
        if (!this.staleSnapshots.includes(prev)) this.staleSnapshots.push(prev);
      } else {
        this.removeSnapshotImage(prev);
      }
    }
    return true;
  }

  // Replaces the online-tainted container with a fresh --network none container started from the
  // pre-online post-install snapshot so online-warmed caches never mask a real network dependency.
  confirmInFreshContainer(): boolean {
    if (!this.postInstallSnapshot) return false;
    const snapshot = this.postInstallSnapshot;
    const freshName = `${this.baseName()}-confirm-${randomHex(3)}`;
    const args = freshOfflineStartArgs(freshName, snapshot, this.hostDir, this.limits, this.lifetimeSec, this.locale);
    const started = spawnSync(this.runtime.bin, args, { encoding: "utf8", timeout: 120000 });
    if (started.status !== 0) return false;
    const oldName = this.name;
    this.name = freshName;
    this.runningFromSnapshot = snapshot;
    spawnSync(this.runtime.bin, ["rm", "-f", oldName], { encoding: "utf8", timeout: 60000 });
    this.pruneStaleSnapshots();
    const probe = this.asImageUser('for i in /sys/class/net/*; do [ -f "$i/operstate" ] && echo "$(basename "$i") $(cat "$i/operstate")"; done; true', 30000);
    this.offline = probe.ok && probe.output.trim().split("\n").every((l) => l.startsWith("lo ") || l.endsWith(" down"));
    this.freshConfirmUsed = this.offline;
    if (this.offline) this.onlineMarker = null;
    return this.offline;
  }

  // Attaches an audit-owned Docker --internal sidecar network to this container so sidecars remain
  // reachable by DNS alias after public networks are detached for offline tests and smoke probes.
  attachInternalNetwork(networkName: string, aliases: string[] = []): boolean {
    const res = connectNetwork(this.runtime, networkName, this.name, aliases);
    if (res.ok && !this.internalNetworks.includes(networkName)) {
      this.internalNetworks.push(networkName);
    }
    return res.ok;
  }

  // Detaches an audit-owned Docker --internal sidecar network from this container before the
  // network is removed, preventing Docker active-endpoint errors and leaked --internal networks.
  detachInternalNetwork(networkName: string): boolean {
    const res = disconnectNetworkByName(this.runtime, networkName, this.name);
    this.internalNetworks = this.internalNetworks.filter((n) => n !== networkName);
    return res.ok;
  }

  // Podman attaches to "podman" rather than "bridge", and rootless networking lists no network at
  // all, so every attached public network is cut. When no --internal sidecar network is attached,
  // every interface but loopback must be down. When --internal sidecar networks are attached, only
  // those internal networks may remain connected and cloud metadata / public egress stay blocked.
  // After an online retry (reconnectNetwork), confirmation moves to a fresh --network none container
  // from the pre-online post-install snapshot (or wipes online-warmed caches if commit wasn't possible).
  disconnectNetwork(): boolean {
    if (this.reconnectedOnline && this.internalNetworks.length === 0) {
      this.reconnectedOnline = false;
      if (this.confirmInFreshContainer()) return true;
      if (this.onlineMarker) {
        this.asImageUser(wipeOnlineCachesCommand(this.onlineMarker), 60000);
        this.onlineMarker = null;
      }
    }
    const r = spawnSync(this.runtime.bin, networksArgs(this.name), { encoding: "utf8" });
    if (r.status !== 0) return false;
    const nets = r.stdout.trim().split(/\s+/).filter(Boolean);
    const toCut = this.internalNetworks.length > 0 ? nets.filter((n) => !this.internalNetworks.includes(n)) : nets;
    if (toCut.length) this.cutFrom = toCut;
    for (const net of toCut) spawnSync(this.runtime.bin, disconnectArgs(this.name, net), { encoding: "utf8" });
    if (this.internalNetworks.length > 0) {
      const after = spawnSync(this.runtime.bin, networksArgs(this.name), { encoding: "utf8" });
      if (after.status !== 0) {
        this.offline = false;
        return false;
      }
      const remaining = after.stdout.trim().split(/\s+/).filter(Boolean);
      const onlyInternal = remaining.length > 0 && remaining.every((n) => this.internalNetworks.includes(n));
      const meta = this.enforceMetadataBlock(500);
      this.offline = onlyInternal && meta.ok;
      return this.offline;
    }
    const probe = this.asImageUser('for i in /sys/class/net/*; do [ -f "$i/operstate" ] && echo "$(basename "$i") $(cat "$i/operstate")"; done; true', 30000);
    this.offline = probe.ok && probe.output.trim().split("\n").every((l) => l.startsWith("lo ") || l.endsWith(" down"));
    return this.offline;
  }

  // Replaces a `--network none` confirmation container with a fresh online container started from
  // the post-install snapshot so subsequent phases that legitimately need network access (such as
  // planting faults for network-dependent tests) can run online without violating Docker's
  // `--network none` immutability rule.
  private reconnectInFreshContainer(): boolean {
    if (!this.postInstallSnapshot) return false;
    const snapshot = this.postInstallSnapshot;
    const freshName = `${this.baseName()}-online-${randomHex(3)}`;
    const args = freshOnlineStartArgs(freshName, snapshot, this.hostDir, this.limits, this.lifetimeSec, this.locale);
    const started = spawnSync(this.runtime.bin, args, { encoding: "utf8", timeout: 120000 });
    if (started.status !== 0) return false;
    const oldName = this.name;
    this.name = freshName;
    for (const net of this.internalNetworks) {
      connectNetwork(this.runtime, net, freshName);
    }
    const meta = this.enforceMetadataBlock();
    if (!meta.ok && meta.reachableIps.length > 0) {
      spawnSync(this.runtime.bin, ["rm", "-f", freshName], { encoding: "utf8", timeout: 60000 });
      this.name = oldName;
      return false;
    }
    this.runningFromSnapshot = snapshot;
    spawnSync(this.runtime.bin, ["rm", "-f", oldName], { encoding: "utf8", timeout: 60000 });
    this.pruneStaleSnapshots();
    this.offline = false;
    this.freshConfirmUsed = false;
    this.reconnectedOnline = true;
    return true;
  }

  // Attaches the networks disconnectNetwork() cut, for one rerun with the network on.
  reconnectNetwork(): boolean {
    if (this.freshConfirmUsed) return this.reconnectInFreshContainer();
    if (!this.cutFrom.length) return false;
    if (this.offline) this.snapshotPostInstall();
    const ok = this.cutFrom.every((net) => spawnSync(this.runtime.bin, ["network", "connect", net, this.name], { encoding: "utf8" }).status === 0);
    if (ok) {
      this.offline = false;
      this.reconnectedOnline = true;
      return true;
    }
    return this.postInstallSnapshot ? this.reconnectInFreshContainer() : false;
  }

  // The kernel's count of processes it stopped at this container's memory limit: cgroup v2's
  // memory.events, or v1's memory.oom_control. Null when neither can be read.
  readOomKills(): number | null {
    const r = spawnSync(this.runtime.bin, ["exec", this.name, "cat", "/sys/fs/cgroup/memory.events"], { encoding: "utf8", timeout: 15000 });
    const v1 = r.status === 0 ? null : spawnSync(this.runtime.bin, ["exec", this.name, "cat", "/sys/fs/cgroup/memory/memory.oom_control"], { encoding: "utf8", timeout: 15000 });
    return parseOomKills(r.status === 0 ? r.stdout : v1?.status === 0 ? v1.stdout : "");
  }

  // The work tree is the audit's throwaway copy, so what root left in it is deleted from inside the
  // container rather than handed back with a chown, and the host can then remove the folder.
  stop(timeoutMs = 300000): void {
    spawnSync(this.runtime.bin, ["exec", this.name, "find", "/work", "-mindepth", "1", "-maxdepth", "1", "-exec", "rm", "-rf", "{}", "+"], { encoding: "utf8", timeout: timeoutMs });
    this.remove();
  }

  // Removes the container and any post-install confirmation snapshot images, leaving the work tree as it is.
  remove(): void {
    this.dropTeardown?.();
    this.dropTeardown = null;
    spawnSync(this.runtime.bin, ["rm", "-f", this.name], { encoding: "utf8" });
    this.runningFromSnapshot = null;
    if (this.postInstallSnapshot) {
      spawnSync(this.runtime.bin, ["rmi", "-f", this.postInstallSnapshot], { encoding: "utf8", timeout: 60000 });
      this.postInstallSnapshot = null;
    }
    for (const tag of this.staleSnapshots) {
      spawnSync(this.runtime.bin, ["rmi", "-f", tag], { encoding: "utf8", timeout: 60000 });
    }
    this.staleSnapshots = [];
  }
}

export function parseOomKills(text: string): number | null {
  const m = text.match(/^oom_kill (\d+)$/m);
  return m ? Number(m[1]) : null;
}

// What the audit appends to a failed command's output when the kernel stopped a process at the
// container's memory limit while it ran. diagnose() reads it back as the audit's limit.
export function oomNote(memoryMb: number | null, kills: number): string {
  return `${OOM_MARK}: the kernel stopped ${kills === 1 ? "a process" : `${kills} processes`} at the container's ${memoryMb ? `${memoryMb} MB ` : ""}memory limit`;
}
