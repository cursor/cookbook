import { isAbsolute, join, normalize } from "node:path";
import {
  ContainerSession,
  DOCKER_SOCKET_MOUNT_REFUSED,
  createInternalNetwork,
  execInContainer,
  internalNetworkName,
  isDockerSocketPath,
  listAuditContainers,
  listAuditNetworks,
  pullImageRef,
  removeNetwork,
  startSidecarContainer,
  stopSidecarContainer,
} from "./container.ts";
import type { Runtime, SidecarContainerSpec } from "./container.ts";
import { SIDECAR_IMAGES, sidecarImageFor } from "./images.ts";
import type { SidecarServiceKey } from "./images.ts";
import type { ResolvedComponentPolicy } from "./policy.ts";
import { canCutNetwork, checkHostMetadataEgress, offlineCommand } from "./proofenv.ts";
import type { MetadataEgressCheck, VmDetection } from "./proofenv.ts";
import { serviceDefinition, serviceKey } from "./skill.ts";
import { killProcessTree, onTeardown, verifyZeroOrphans } from "./teardown.ts";
import type { TrackedProcess, ZeroOrphanReport } from "./teardown.ts";
import type { Component } from "./types.ts";
import { exists, readJson, readText } from "./util.ts";

export const COMPOSE_TEST_FILE = ".agent-readiness/compose.test.yml";
export const NESTED_RUNTIME_UNAVAILABLE = "nested_runtime_unavailable";

export interface EmulatedServiceSpec {
  name: string;
  image: string;
  serviceKey: SidecarServiceKey | null;
  env: Record<string, string>;
  tmpfs: string[];
  memoryMb: number;
  cpus: number | null;
  pids: number;
  ports: number[];
  command?: string[];
  readyCmd?: string;
  readOnlyMounts: { hostPath: string; containerPath: string }[];
}

export interface EmulationPlan {
  source: "policy_services_file" | "compose_test_file" | "environment_json" | "policy_backing_stores" | "none";
  sourceFile: string | null;
  services: EmulatedServiceSpec[];
  errors: string[];
}

function unquoteYaml(val: string): string {
  const trimmed = val.trim();
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1);
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function parseMemoryMb(raw: string): number {
  const m = raw.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*(k|m|g|kb|mb|gb)?$/);
  if (!m) return 512;
  const n = Number(m[1]);
  const unit = m[2] ?? "m";
  if (unit.startsWith("g")) return Math.round(n * 1024);
  if (unit.startsWith("k")) return Math.max(64, Math.round(n / 1024));
  return Math.round(n);
}

function safeRepoMount(tree: string, hostPart: string): string | null {
  const trimmed = hostPart.trim();
  if (!trimmed || isAbsolute(trimmed) || isDockerSocketPath(trimmed)) return null;
  const norm = normalize(trimmed.replace(/\\/g, "/"));
  if (norm === ".." || norm.startsWith("../") || norm.split("/").includes("..")) return null;
  return join(tree, norm);
}

// Zero-dependency compose parser for `.agent-readiness/compose.test.yml` (and policy servicesFile).
// Enforces non-privileged --internal sidecar invariants: rejects `privileged: true`,
// `network_mode: host`, Docker socket mounts, and volume paths outside the repository.
export function parseComposeTestFile(tree: string, relPath = COMPOSE_TEST_FILE): { services: EmulatedServiceSpec[]; errors: string[] } {
  const full = join(tree, relPath);
  if (!exists(full)) return { services: [], errors: [`compose file not found: ${relPath}`] };
  const text = readText(full);
  const lines = text.split("\n");
  const errors: string[] = [];
  const rawServices: {
    name: string;
    image?: string;
    env: Record<string, string>;
    tmpfs: string[];
    ports: number[];
    command?: string[];
    readyCmd?: string;
    memoryMb?: number;
    cpus?: number;
    readOnlyMounts: { hostPath: string; containerPath: string }[];
  }[] = [];

  let inServices = false;
  let servicesIndent = -1;
  let current: (typeof rawServices)[number] | null = null;
  let serviceIndent = -1;
  let section: "environment" | "tmpfs" | "ports" | "volumes" | "healthcheck" | "command" | "deploy" | null = null;
  let sectionIndent = -1;

  for (const rawLine of lines) {
    if (!rawLine.trim() || /^\s*#/.test(rawLine)) continue;
    const indent = rawLine.match(/^(\s*)/)?.[1].length ?? 0;
    const trimmed = rawLine.trim();

    if (/^services\s*:\s*$/.test(trimmed)) {
      inServices = true;
      servicesIndent = indent;
      current = null;
      section = null;
      continue;
    }
    if (inServices && indent <= servicesIndent && !trimmed.startsWith("-")) {
      inServices = false;
      current = null;
      section = null;
      continue;
    }
    if (!inServices) continue;

    if (current && indent <= serviceIndent && !trimmed.startsWith("-")) {
      current = null;
      section = null;
    }

    if (!current) {
      const m = trimmed.match(/^([a-zA-Z0-9._-]+)\s*:\s*$/);
      if (m) {
        current = { name: m[1], env: {}, tmpfs: [], ports: [], readOnlyMounts: [] };
        rawServices.push(current);
        serviceIndent = indent;
        section = null;
      }
      continue;
    }

    if (section && indent <= sectionIndent && !trimmed.startsWith("-")) {
      section = null;
    }

    if (!section) {
      const kv = trimmed.match(/^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1];
      const val = kv[2].trim();
      if (key === "image" && val) {
        current.image = unquoteYaml(val);
      } else if (key === "privileged" && /^(true|yes|1)$/i.test(unquoteYaml(val))) {
        errors.push(`service "${current.name}" requests privileged mode, which is forbidden for local emulation`);
      } else if (key === "network_mode" && /^(host|container:)/i.test(unquoteYaml(val))) {
        errors.push(`service "${current.name}" uses network_mode ${unquoteYaml(val)}; sidecars must run on the audit --internal network`);
      } else if (key === "mem_limit" && val) {
        current.memoryMb = parseMemoryMb(unquoteYaml(val));
      } else if (key === "cpus" && val) {
        const c = Number(unquoteYaml(val));
        if (Number.isFinite(c) && c > 0) current.cpus = c;
      } else if (key === "command") {
        if (val) {
          const clean = unquoteYaml(val);
          if (clean.startsWith("[") && clean.endsWith("]")) {
            current.command = clean
              .slice(1, -1)
              .split(",")
              .map((s) => unquoteYaml(s))
              .filter(Boolean);
          } else {
            current.command = clean.split(/\s+/).filter(Boolean);
          }
        } else {
          section = "command";
          sectionIndent = indent;
        }
      } else if (key === "tmpfs") {
        if (val) current.tmpfs.push(unquoteYaml(val).split(":")[0]);
        else {
          section = "tmpfs";
          sectionIndent = indent;
        }
      } else if (key === "environment" || key === "ports" || key === "volumes" || key === "healthcheck" || key === "deploy") {
        section = key;
        sectionIndent = indent;
      }
      continue;
    }

    if (section === "environment") {
      if (trimmed.startsWith("-")) {
        const entry = unquoteYaml(trimmed.slice(1));
        const eq = entry.indexOf("=");
        if (eq > 0) current.env[entry.slice(0, eq).trim()] = entry.slice(eq + 1);
      } else {
        const eq = trimmed.indexOf(":");
        if (eq > 0) current.env[trimmed.slice(0, eq).trim()] = unquoteYaml(trimmed.slice(eq + 1));
      }
    } else if (section === "tmpfs") {
      if (trimmed.startsWith("-")) {
        const target = unquoteYaml(trimmed.slice(1)).split(":")[0];
        if (target) current.tmpfs.push(target);
      }
    } else if (section === "ports") {
      if (trimmed.startsWith("-")) {
        const rawPort = unquoteYaml(trimmed.slice(1));
        const parts = rawPort.split(":");
        const containerPort = Number(parts[parts.length - 1].replace(/\/(tcp|udp)$/, ""));
        if (Number.isInteger(containerPort) && containerPort > 0) current.ports.push(containerPort);
      }
    } else if (section === "volumes") {
      if (trimmed.startsWith("-")) {
        const spec = unquoteYaml(trimmed.slice(1));
        const parts = spec.split(":");
        if (parts.length >= 2) {
          const hostSrc = parts[0];
          const containerDst = parts[1];
          if (isDockerSocketPath(hostSrc) || isDockerSocketPath(containerDst)) {
            errors.push(`service "${current.name}": ${DOCKER_SOCKET_MOUNT_REFUSED}`);
          } else if (hostSrc.startsWith(".") || hostSrc.includes("/")) {
            const safeHost = safeRepoMount(tree, hostSrc);
            if (!safeHost) {
              errors.push(`service "${current.name}" mounts host path "${hostSrc}" outside the repository`);
            } else {
              current.readOnlyMounts.push({ hostPath: safeHost, containerPath: containerDst });
            }
          }
        }
      }
    } else if (section === "healthcheck") {
      const testMatch = trimmed.match(/^test\s*:\s*(.+)$/);
      if (testMatch) {
        const rawTest = testMatch[1].trim();
        if (rawTest.startsWith("[") && rawTest.endsWith("]")) {
          const items = rawTest
            .slice(1, -1)
            .split(",")
            .map((s) => unquoteYaml(s))
            .filter(Boolean);
          if (items[0] === "CMD-SHELL" && items[1]) current.readyCmd = items[1];
          else if (items[0] === "CMD" && items.length > 1) current.readyCmd = items.slice(1).join(" ");
        } else {
          current.readyCmd = unquoteYaml(rawTest);
        }
      }
    } else if (section === "command") {
      if (trimmed.startsWith("-")) {
        current.command = [...(current.command ?? []), unquoteYaml(trimmed.slice(1))];
      }
    } else if (section === "deploy") {
      const memMatch = trimmed.match(/^memory\s*:\s*(.+)$/);
      if (memMatch) current.memoryMb = parseMemoryMb(unquoteYaml(memMatch[1]));
      const cpuMatch = trimmed.match(/^cpus\s*:\s*(.+)$/);
      if (cpuMatch) {
        const c = Number(unquoteYaml(cpuMatch[1]));
        if (Number.isFinite(c) && c > 0) current.cpus = c;
      }
    }
  }

  const services: EmulatedServiceSpec[] = [];
  for (const s of rawServices) {
    if (!s.image) {
      errors.push(`service "${s.name}" has no image specified`);
      continue;
    }
    const baseName = s.image.split("/").pop()?.split(":")[0] ?? s.image;
    const detectedKey = serviceKey(baseName) as SidecarServiceKey | null;
    const defaults = detectedKey ? sidecarImageFor(detectedKey) : null;
    services.push({
      name: s.name,
      image: s.image,
      serviceKey: detectedKey,
      env: { ...(defaults?.env ?? {}), ...s.env },
      tmpfs: s.tmpfs.length > 0 ? s.tmpfs : [...(defaults?.tmpfs ?? ["/tmp"])],
      memoryMb: s.memoryMb ?? defaults?.memoryMb ?? 512,
      cpus: s.cpus ?? 1,
      pids: defaults?.pids ?? 256,
      ports: s.ports.length > 0 ? s.ports : [...(defaults?.ports ?? [])],
      ...(s.command ? { command: s.command } : defaults?.command ? { command: [...defaults.command] } : {}),
      ...(s.readyCmd ? { readyCmd: s.readyCmd } : defaults?.readyCmd ? { readyCmd: defaults.readyCmd } : {}),
      readOnlyMounts: s.readOnlyMounts,
    });
  }

  return { services, errors };
}

interface EnvJsonServiceInput {
  name?: string;
  image?: string;
  env?: Record<string, string>;
  tmpfs?: string[];
  memoryMb?: number;
  command?: string[];
  readyCmd?: string;
}

export function parseEnvironmentServices(tree: string): { services: EmulatedServiceSpec[]; errors: string[] } {
  const envFile = join(tree, ".cursor", "environment.json");
  if (!exists(envFile)) return { services: [], errors: [] };
  let parsed: { services?: unknown };
  try {
    parsed = readJson<{ services?: unknown }>(envFile);
  } catch {
    return { services: [], errors: [] };
  }
  if (!parsed.services) return { services: [], errors: [] };
  const rawList: (string | EnvJsonServiceInput)[] = Array.isArray(parsed.services)
    ? parsed.services
    : typeof parsed.services === "object"
      ? Object.entries(parsed.services as Record<string, EnvJsonServiceInput>).map(([name, val]) => ({ ...val, name: val.name ?? name }))
      : [];

  const services: EmulatedServiceSpec[] = [];
  const errors: string[] = [];
  for (const item of rawList) {
    if (typeof item === "string") {
      const k = serviceKey(item) as SidecarServiceKey | null;
      if (!k || !(k in SIDECAR_IMAGES)) {
        errors.push(`unsupported service "${item}" in .cursor/environment.json services`);
        continue;
      }
      const def = sidecarImageFor(k);
      services.push({
        name: k,
        image: def.image,
        serviceKey: k,
        env: { ...def.env },
        tmpfs: [...def.tmpfs],
        memoryMb: def.memoryMb,
        cpus: 1,
        pids: def.pids,
        ports: [...def.ports],
        ...(def.command ? { command: [...def.command] } : {}),
        readyCmd: def.readyCmd,
        readOnlyMounts: [],
      });
    } else if (item && typeof item === "object") {
      const key = (item.name ? serviceKey(item.name) : null) ?? (item.image ? serviceKey(item.image) : null);
      const def = key && key in SIDECAR_IMAGES ? sidecarImageFor(key as SidecarServiceKey) : null;
      const image = item.image ?? def?.image;
      const name = item.name ?? key ?? "service";
      if (!image) {
        errors.push(`service "${name}" in .cursor/environment.json services has no image`);
        continue;
      }
      services.push({
        name,
        image,
        serviceKey: (key as SidecarServiceKey | null) ?? null,
        env: { ...(def?.env ?? {}), ...(item.env ?? {}) },
        tmpfs: item.tmpfs?.length ? [...item.tmpfs] : [...(def?.tmpfs ?? ["/tmp"])],
        memoryMb: item.memoryMb ?? def?.memoryMb ?? 512,
        cpus: 1,
        pids: def?.pids ?? 256,
        ports: [...(def?.ports ?? [])],
        ...(item.command ? { command: [...item.command] } : def?.command ? { command: [...def.command] } : {}),
        ...(item.readyCmd ? { readyCmd: item.readyCmd } : def?.readyCmd ? { readyCmd: def.readyCmd } : {}),
        readOnlyMounts: [],
      });
    }
  }
  return { services, errors };
}

export function discoverEmulationPlan(tree: string, policy: ResolvedComponentPolicy | null = null): EmulationPlan {
  if (policy?.servicesFile) {
    const parsed = parseComposeTestFile(tree, policy.servicesFile);
    return { source: "policy_services_file", sourceFile: policy.servicesFile, services: parsed.services, errors: parsed.errors };
  }
  if (exists(join(tree, COMPOSE_TEST_FILE))) {
    const parsed = parseComposeTestFile(tree, COMPOSE_TEST_FILE);
    return { source: "compose_test_file", sourceFile: COMPOSE_TEST_FILE, services: parsed.services, errors: parsed.errors };
  }
  const envSvc = parseEnvironmentServices(tree);
  if (envSvc.services.length > 0 || envSvc.errors.length > 0) {
    return { source: "environment_json", sourceFile: ".cursor/environment.json", services: envSvc.services, errors: envSvc.errors };
  }
  if (policy?.backingStores.length) {
    const services: EmulatedServiceSpec[] = [];
    const errors: string[] = [];
    for (const store of policy.backingStores) {
      const k = serviceKey(store) as SidecarServiceKey | null;
      if (!k || !(k in SIDECAR_IMAGES)) {
        errors.push(`no built-in sidecar image for backing store "${store}"`);
        continue;
      }
      const def = sidecarImageFor(k);
      services.push({
        name: k,
        image: def.image,
        serviceKey: k,
        env: { ...def.env },
        tmpfs: [...def.tmpfs],
        memoryMb: def.memoryMb,
        cpus: 1,
        pids: def.pids,
        ports: [...def.ports],
        ...(def.command ? { command: [...def.command] } : {}),
        readyCmd: def.readyCmd,
        readOnlyMounts: [],
      });
    }
    return { source: "policy_backing_stores", sourceFile: ".agent-readiness/policy.json", services, errors };
  }
  return { source: "none", sourceFile: null, services: [], errors: [] };
}

export interface SidecarStartResult {
  ok: boolean;
  network: string;
  containers: { service: string; containerName: string; ready: boolean }[];
  metadataCheck?: MetadataEgressCheck;
  error?: string;
}

// Host-orchestrated Docker --internal sidecar cluster. All container CLI calls go strictly through
// container.ts so container.ts remains the sole caller of container runtimes.
export class SidecarCluster {
  readonly auditId: string;
  readonly network: string;
  readonly specs: EmulatedServiceSpec[];
  private runtime: Runtime;
  private containers: { service: string; containerName: string }[] = [];
  private attachedDetachers: (() => void)[] = [];
  private networkCreated = false;
  private dropTeardown: (() => void) | null = null;

  constructor(runtime: Runtime, auditId: string, specs: EmulatedServiceSpec[]) {
    this.runtime = runtime;
    this.auditId = auditId;
    this.network = internalNetworkName(auditId);
    this.specs = specs;
  }

  // Pre-pulls every sidecar image during the online_safe phase while verifying cloud metadata IPs
  // remain blocked on this machine.
  prepullOnlineSafe(opts: { skipMetadataCheck?: boolean; timeoutMs?: number } = {}): { ok: boolean; metadataCheck?: MetadataEgressCheck; error?: string } {
    let metadataCheck: MetadataEgressCheck | undefined;
    if (!opts.skipMetadataCheck) {
      metadataCheck = checkHostMetadataEgress(500);
      if (!metadataCheck.ok && metadataCheck.reachableIps.length > 0) {
        return { ok: false, metadataCheck, error: metadataCheck.blocked_by ?? metadataCheck.detail };
      }
    }
    for (const svc of this.specs) {
      const pulled = pullImageRef(this.runtime, svc.image, opts.timeoutMs);
      if (!pulled.ok) return { ok: false, metadataCheck, error: `failed to pre-pull sidecar image ${svc.image}: ${pulled.output.trim().slice(0, 200)}` };
    }
    return { ok: true, metadataCheck };
  }

  private sidecarSpecFor(svc: EmulatedServiceSpec, suffix = ""): SidecarContainerSpec {
    const safeService = svc.name.toLowerCase().replace(/[^a-z0-9_.-]/g, "-");
    const safeAudit = this.auditId.toLowerCase().replace(/[^a-z0-9_.-]/g, "-").slice(0, 32);
    return {
      name: `readiness-sidecar-${safeAudit}-${safeService}${suffix}`,
      alias: svc.name,
      image: svc.image,
      network: this.network,
      auditId: this.auditId,
      tmpfs: svc.tmpfs,
      memoryMb: svc.memoryMb,
      cpus: svc.cpus,
      pids: svc.pids,
      env: svc.env,
      readOnlyMounts: svc.readOnlyMounts,
      command: svc.command,
    };
  }

  private waitReady(containerName: string, readyCmd: string | undefined, timeoutSec: number): boolean {
    if (!readyCmd) return true;
    const deadline = Date.now() + Math.max(1, timeoutSec) * 1000;
    const shared = new Int32Array(new SharedArrayBuffer(4));
    while (Date.now() < deadline) {
      const probe = execInContainer(this.runtime, containerName, readyCmd, 5000);
      if (probe.ok) return true;
      Atomics.wait(shared, 0, 0, 250);
    }
    return false;
  }

  start(opts: { readyTimeoutSec?: number } = {}): SidecarStartResult {
    this.dropTeardown = onTeardown(() => {
      this.stop();
    });
    const net = createInternalNetwork(this.runtime, this.network, this.auditId);
    if (!net.ok) {
      return { ok: false, network: this.network, containers: [], error: `failed to create --internal network ${this.network}: ${net.output.trim().slice(0, 200)}` };
    }
    this.networkCreated = true;
    return this.startContainers(opts.readyTimeoutSec ?? 30);
  }

  private startContainers(readyTimeoutSec: number): SidecarStartResult {
    const started: { service: string; containerName: string; ready: boolean }[] = [];
    for (const svc of this.specs) {
      const spec = this.sidecarSpecFor(svc);
      const res = startSidecarContainer(this.runtime, spec);
      if (!res.ok) {
        this.stop();
        return { ok: false, network: this.network, containers: started, error: `failed to start sidecar ${svc.name} (${svc.image}): ${res.output.trim().slice(0, 200)}` };
      }
      this.containers.push({ service: svc.name, containerName: res.name });
      const ready = this.waitReady(res.name, svc.readyCmd, readyTimeoutSec);
      started.push({ service: svc.name, containerName: res.name, ready });
      if (!ready) {
        this.stop();
        return { ok: false, network: this.network, containers: started, error: `sidecar ${svc.name} did not become ready within ${readyTimeoutSec}s` };
      }
    }
    return { ok: true, network: this.network, containers: started };
  }

  // Registers a callback to detach an attached test container from this --internal network before
  // `docker network rm` runs during teardown.
  registerAttached(detach: () => void): void {
    this.attachedDetachers.push(detach);
  }

  // Attaches a test container session to the --internal network, then detaches public networks so
  // offline test/smoke phases can reach ONLY loopback + internal sidecars.
  attachAndDetachPublic(session: ContainerSession): boolean {
    if (!session.attachInternalNetwork(this.network)) return false;
    this.registerAttached(() => {
      session.detachInternalNetwork(this.network);
    });
    return session.disconnectNetwork();
  }

  // Stops and recreates every tmpfs-backed sidecar cleanly between consecutive offline runs so
  // Run 2 proves resettable state from a fresh empty backing store.
  resetState(readyTimeoutSec = 30): SidecarStartResult {
    for (const c of [...this.containers].reverse()) {
      stopSidecarContainer(this.runtime, c.containerName);
    }
    this.containers = [];
    return this.startContainers(readyTimeoutSec);
  }

  stop(): void {
    this.dropTeardown?.();
    this.dropTeardown = null;
    for (const detach of [...this.attachedDetachers].reverse()) {
      try {
        detach();
      } catch {
        // Best-effort detach before removing the --internal network.
      }
    }
    this.attachedDetachers = [];
    for (const c of [...this.containers].reverse()) {
      stopSidecarContainer(this.runtime, c.containerName);
    }
    this.containers = [];
    if (this.networkCreated) {
      removeNetwork(this.runtime, this.network);
      this.networkCreated = false;
    }
  }

  stopAndVerifyZeroOrphans(): ZeroOrphanReport {
    this.stop();
    const leftoverContainers = listAuditContainers(this.runtime, this.auditId).map((n) => `container ${n}`);
    const leftoverNetworks = listAuditNetworks(this.runtime, this.auditId).map((n) => `network ${n}`);
    return verifyZeroOrphans([], () => [...leftoverContainers, ...leftoverNetworks]);
  }
}

// Native loopback service orchestration for Docker-less disposable VMs. Wraps commands inside
// `unshare -n` (loopback-only network namespace) when the host kernel supports it.
export interface LoopbackPlan {
  services: SidecarServiceKey[];
  isolatedNamespace: boolean;
  startScript: string;
  stopScript: string;
}

export function buildLoopbackServicePlan(services: SidecarServiceKey[], opts: { isolateNetwork?: boolean; platform?: string } = {}): LoopbackPlan {
  const isolate = opts.isolateNetwork ?? canCutNetwork(opts.platform);
  const defs = services.map((k) => serviceDefinition(k)).filter((d): d is NonNullable<ReturnType<typeof serviceDefinition>> => Boolean(d));
  const startBody = defs
    .map(
      (d) =>
        `${d.start}\nfor i in $(seq 1 30); do\n  if ${d.ready}; then break; fi\n  sleep 1\n  if [ "$i" = 30 ]; then echo "${d.label} did not become ready on loopback" >&2; exit 1; fi\ndone`,
    )
    .join("\n");
  const stopBody = defs.map((d) => d.stop ?? "true").join("\n");
  return {
    services,
    isolatedNamespace: isolate,
    startScript: startBody || "true",
    stopScript: stopBody || "true",
  };
}

// Wraps a command plus its native loopback services into a single `unshare -n` loopback-only
// invocation so Docker-less disposable VMs keep services and tests 100% offline.
export function wrapLoopbackIsolatedCommand(services: SidecarServiceKey[], innerCommand: string, isolateNetwork = canCutNetwork()): string {
  const plan = buildLoopbackServicePlan(services, { isolateNetwork });
  const script = `set -e\ncleanup() {\n${plan.stopScript}\n}\ntrap cleanup EXIT INT TERM\n${plan.startScript}\n${innerCommand}`;
  return isolateNetwork ? offlineCommand(script) : script;
}

export function stopTrackedLoopbackProcesses(tracked: TrackedProcess[]): ZeroOrphanReport {
  for (const proc of [...tracked].reverse()) {
    killProcessTree(proc.pid, 1500, proc.pgid);
  }
  return verifyZeroOrphans(tracked);
}

// D7: Testcontainers detection and execution policy (without DinD and without docker.sock mounts).
export type TestcontainersEcosystem = "dotnet" | "java" | "go" | "node" | "python";

export interface TestcontainersDetection {
  detected: boolean;
  ecosystems: TestcontainersEcosystem[];
  evidence: string[];
}

const TESTCONTAINERS_PATTERNS: { ecosystem: TestcontainersEcosystem; file: RegExp; re: RegExp; label: string }[] = [
  { ecosystem: "dotnet", file: /(?:^|\/)(?:[^/]+\.(?:cs|fs|vb)proj|Directory\.Packages\.props)$/i, re: /\b(?:Testcontainers|DotNet\.Testcontainers)\b/, label: ".NET Testcontainers" },
  { ecosystem: "java", file: /(?:^|\/)(?:pom\.xml|build\.gradle(?:\.kts)?|libs\.versions\.toml)$/i, re: /\borg\.testcontainers\b|\btestcontainers\b/i, label: "Java/JVM Testcontainers" },
  { ecosystem: "go", file: /(?:^|\/)go\.mod$/i, re: /\bgithub\.com\/testcontainers\/testcontainers-go\b/, label: "Go Testcontainers" },
  { ecosystem: "node", file: /(?:^|\/)package\.json$/i, re: /"(?:@testcontainers\/[^"]+|testcontainers)"/, label: "Node Testcontainers" },
  { ecosystem: "python", file: /(?:^|\/)(?:pyproject\.toml|requirements[^/]*\.txt|setup\.cfg|setup\.py)$/i, re: /\btestcontainers\b/i, label: "Python Testcontainers" },
];

export function detectTestcontainers(tree: string, comp?: Pick<Component, "path">, files: string[] = []): TestcontainersDetection {
  const prefix = comp && comp.path !== "." ? `${comp.path}/` : "";
  const scoped = files.filter((f) => !prefix || f.startsWith(prefix) || f === "Directory.Packages.props" || f === "pom.xml" || f === "build.gradle" || f === "build.gradle.kts" || f === "go.mod" || f === "package.json" || f === "pyproject.toml");
  const ecosystems = new Set<TestcontainersEcosystem>();
  const evidence: string[] = [];
  for (const f of scoped) {
    for (const p of TESTCONTAINERS_PATTERNS) {
      if (!p.file.test(f)) continue;
      const full = join(tree, f);
      if (!exists(full)) continue;
      if (p.re.test(readText(full))) {
        ecosystems.add(p.ecosystem);
        evidence.push(`${p.label} in ${f}`);
      }
    }
  }
  return { detected: ecosystems.size > 0, ecosystems: [...ecosystems], evidence: [...new Set(evidence)] };
}

const TESTCONTAINERS_OUTPUT_RE = /Could not find a valid Docker environment|Testcontainers[^\n]*(?:Docker|daemon|socket|ryuk)|Docker is not running[^\n]*Testcontainers|Cannot connect to the Docker daemon[^\n]*(?:testcontainers|ryuk)|org\.testcontainers\.dockerclient|DotNet\.Testcontainers[^\n]*Docker/i;

export function isTestcontainersOutputFailure(output: string): boolean {
  return TESTCONTAINERS_OUTPUT_RE.test(output);
}

export type TestcontainersPolicy =
  | { mode: "not_needed"; mountDockerSocket: false; reason: string }
  | { mode: "native_disposable_vm"; mountDockerSocket: false; reason: string }
  | { mode: "compose_sidecars"; mountDockerSocket: false; reason: string }
  | { mode: "blocked"; mountDockerSocket: false; blockedReason: typeof NESTED_RUNTIME_UNAVAILABLE; detail: string };

// D7 policy:
// - Never mounts /var/run/docker.sock into an audit container (mountDockerSocket is always false).
// - On auto-detected disposable cloud VMs / Cursor Cloud Agents / CI runners with Docker available,
//   runs Testcontainers natively against the VM's Docker daemon.
// - On developer laptops / non-disposable hosts without a compose fallback, attributes cleanly as
//   `blocked` with reason `nested_runtime_unavailable`.
export function resolveTestcontainersPolicy(opts: {
  detected: boolean;
  hasComposeFallback: boolean;
  vm: VmDetection | null;
  dockerAvailable: boolean;
}): TestcontainersPolicy {
  if (!opts.detected) {
    return { mode: "not_needed", mountDockerSocket: false, reason: "no Testcontainers usage detected" };
  }
  const trustedDisposableVm = Boolean(opts.vm && opts.vm.kind !== "declared");
  if (trustedDisposableVm && opts.dockerAvailable) {
    return {
      mode: "native_disposable_vm",
      mountDockerSocket: false,
      reason: `running Testcontainers natively against Docker on ${opts.vm!.label} without DinD or container socket mounts`,
    };
  }
  if (opts.hasComposeFallback) {
    return {
      mode: "compose_sidecars",
      mountDockerSocket: false,
      reason: "using declared --internal compose sidecars instead of nested Testcontainers",
    };
  }
  return {
    mode: "blocked",
    mountDockerSocket: false,
    blockedReason: NESTED_RUNTIME_UNAVAILABLE,
    detail:
      "Testcontainers requires a Docker daemon; on non-disposable hosts the audit never mounts /var/run/docker.sock. Run on an auto-detected disposable cloud VM / CI runner with Docker, or declare local sidecars in .agent-readiness/compose.test.yml.",
  };
}

// Bounded `sandboxSkipTags` allowlist evaluation with parsed runner skipped counts.
export interface DetailedTestCounts {
  passed: number;
  failed: number;
  skipped: number;
  total: number;
}

// Parses passed, failed, skipped, and total test counts across major test runners.
export function parseSkippedTests(rawOutput: string): DetailedTestCounts | null {
  const text = rawOutput.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");

  // Node --test TAP summary: `# tests 10`, `# pass 8`, `# fail 0`, `# skipped 2`
  if (/^# tests \d+/m.test(text) && /^# pass \d+/m.test(text)) {
    const total = Number(text.match(/^# tests (\d+)/m)?.[1] ?? 0);
    const passed = Number(text.match(/^# pass (\d+)/m)?.[1] ?? 0);
    const failed = Number(text.match(/^# fail (\d+)/m)?.[1] ?? 0);
    const skipped = Number(text.match(/^# skipped (\d+)/m)?.[1] ?? 0) + Number(text.match(/^# todo (\d+)/m)?.[1] ?? 0);
    return { passed, failed, skipped, total: Math.max(total, passed + failed + skipped) };
  }

  // Vitest / Jest: `Tests: 2 skipped, 8 passed, 10 total` or `Tests  8 passed | 2 skipped (10)`
  const jestLine = text.match(/^\s*Tests:\s+([^\n]+)$/m)?.[1];
  if (jestLine) {
    const passed = Number(jestLine.match(/(\d+)\s+passed/)?.[1] ?? 0);
    const failed = Number(jestLine.match(/(\d+)\s+failed/)?.[1] ?? 0);
    const skipped = Number(jestLine.match(/(\d+)\s+(?:skipped|pending|todo)/)?.[1] ?? 0);
    const total = Number(jestLine.match(/(\d+)\s+total/)?.[1] ?? passed + failed + skipped);
    if (total > 0 || passed + failed + skipped > 0) return { passed, failed, skipped, total };
  }
  const vitestLine = text.match(/^\s*Tests\s+([^\n]+\(\d+\))\s*$/m)?.[1];
  if (vitestLine) {
    const passed = Number(vitestLine.match(/(\d+)\s+passed/)?.[1] ?? 0);
    const failed = Number(vitestLine.match(/(\d+)\s+failed/)?.[1] ?? 0);
    const skipped = Number(vitestLine.match(/(\d+)\s+(?:skipped|todo)/)?.[1] ?? 0);
    const total = Number(vitestLine.match(/\((\d+)\)\s*$/)?.[1] ?? passed + failed + skipped);
    if (total > 0 || passed + failed + skipped > 0) return { passed, failed, skipped, total };
  }

  // Pytest: `=== 8 passed, 2 skipped in 0.42s ===`, quiet-mode `8 passed, 2 skipped in 0.42s`,
  // or `2 skipped in 0.05s` (with optional minutes like `in 1m 05s`).
  const pyBanner = text.match(/=+\s*([^=\n]*?\b(?:passed|failed|skipped|errors?|deselected|xfailed)\b[^=\n]*?)\s+in\s+(?:\d+m\s*)?[\d.]+s(?:\s*\([^)]*\))?\s*=+/i)?.[1];
  const pyQuiet = text.match(/^\s*(\d+\s+(?:passed|failed|skipped|errors?|deselected|xfailed)(?:,\s*\d+\s+(?:passed|failed|skipped|errors?|deselected|xfailed|warnings?))*)\s+in\s+(?:\d+m\s*)?[\d.]+s(?:\s*\([^)]*\))?\s*$/im)?.[1];
  const pyLine = pyBanner ?? pyQuiet;
  if (pyLine) {
    const passed = Number(pyLine.match(/(\d+)\s+passed/i)?.[1] ?? 0);
    const failed = Number(pyLine.match(/(\d+)\s+(?:failed|errors?)/i)?.[1] ?? 0);
    const skipped = Number(pyLine.match(/(\d+)\s+(?:skipped|deselected|xfailed)/i)?.[1] ?? 0);
    const total = passed + failed + skipped;
    if (total > 0) return { passed, failed, skipped, total };
  }

  // .NET: `Passed! - Failed: 0, Passed: 8, Skipped: 2, Total: 10`
  const dotnetMatches = [...text.matchAll(/Failed:\s*(\d+),\s*Passed:\s*(\d+),\s*Skipped:\s*(\d+),\s*Total:\s*(\d+)/g)];
  if (dotnetMatches.length > 0) {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    let total = 0;
    for (const m of dotnetMatches) {
      failed += Number(m[1]);
      passed += Number(m[2]);
      skipped += Number(m[3]);
      total += Number(m[4]);
    }
    return { passed, failed, skipped, total };
  }

  // Maven Surefire: `Tests run: 10, Failures: 0, Errors: 0, Skipped: 2`
  const mavenMatches = [...text.matchAll(/Tests run:\s*(\d+),\s*Failures:\s*(\d+),\s*Errors:\s*(\d+),\s*Skipped:\s*(\d+)/g)];
  if (mavenMatches.length > 0) {
    const last = mavenMatches[mavenMatches.length - 1];
    const total = Number(last[1]);
    const failed = Number(last[2]) + Number(last[3]);
    const skipped = Number(last[4]);
    const passed = Math.max(0, total - failed - skipped);
    return { passed, failed, skipped, total };
  }

  // Cargo test: `test result: ok. 8 passed; 0 failed; 2 ignored; 0 measured;`
  const cargoMatches = [...text.matchAll(/test result: \w+\.\s*(\d+) passed;\s*(\d+) failed;\s*(\d+) ignored/g)];
  if (cargoMatches.length > 0) {
    let passed = 0;
    let failed = 0;
    let skipped = 0;
    for (const m of cargoMatches) {
      passed += Number(m[1]);
      failed += Number(m[2]);
      skipped += Number(m[3]);
    }
    return { passed, failed, skipped, total: passed + failed + skipped };
  }

  // Go test -v: `--- PASS:`, `--- FAIL:`, `--- SKIP:`
  if (/^\s*--- (?:PASS|FAIL|SKIP):/m.test(text)) {
    const passed = [...text.matchAll(/^\s*--- PASS:/gm)].length;
    const failed = [...text.matchAll(/^\s*--- FAIL:/gm)].length;
    const skipped = [...text.matchAll(/^\s*--- SKIP:/gm)].length;
    return { passed, failed, skipped, total: passed + failed + skipped };
  }

  // RSpec: `10 examples, 0 failures, 2 pending`
  const rspec = text.match(/(\d+)\s+examples?,\s*(\d+)\s+failures?(?:,\s*(\d+)\s+pending)?/);
  if (rspec) {
    const total = Number(rspec[1]);
    const failed = Number(rspec[2]);
    const skipped = Number(rspec[3] ?? 0);
    return { passed: Math.max(0, total - failed - skipped), failed, skipped, total };
  }

  // PHPUnit: `Tests: 10, Assertions: 20, Skipped: 2`
  const phpunit = text.match(/Tests:\s*(\d+),\s*Assertions:\s*\d+(?:[^\n]*?(?:Failures|Errors):\s*(\d+))?(?:[^\n]*?Skipped:\s*(\d+))?/);
  if (phpunit) {
    const total = Number(phpunit[1]);
    const failed = Number(phpunit[2] ?? 0);
    const skipped = Number(phpunit[3] ?? 0);
    return { passed: Math.max(0, total - failed - skipped), failed, skipped, total };
  }

  return null;
}

export function findSandboxSkipTagMatches(tree: string, testFiles: string[], tags: string[]): string[] {
  if (tags.length === 0 || testFiles.length === 0) return [];
  const matched = new Set<string>();
  const patterns = tags.map((tag) => {
    const esc = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return {
      tag,
      re: new RegExp(
        `@(?:Tag|pytest\\.mark\\.${esc}|EnabledIfEnvironmentVariable)\\s*(?:\\(\\s*["']${esc}["']|\\b)|\\[Trait\\([^\\]]*["']${esc}["']|skip(?:If|_if|Unless)?\\([^)]*${esc}|\\b(?:tag|category|group|mark)\\s*[:=(]\\s*["']?${esc}["']?|\\b${esc}\\b`,
        "i",
      ),
    };
  });
  for (const rel of testFiles.slice(0, 200)) {
    const full = join(tree, rel);
    if (!exists(full)) continue;
    const text = readText(full);
    for (const p of patterns) {
      if (!matched.has(p.tag) && p.re.test(text)) matched.add(p.tag);
    }
    if (matched.size === tags.length) break;
  }
  return [...matched].sort();
}

export interface SandboxSkipEvaluation {
  ok: boolean;
  counts: DetailedTestCounts | null;
  matchedTags: string[];
  reason: string;
}

export function evaluateSandboxSkips(opts: {
  output: string;
  policy: Pick<ResolvedComponentPolicy, "sandboxSkipTags" | "maxSkippedOffline">;
  tree: string;
  testFiles: string[];
  hasDependencies?: boolean;
}): SandboxSkipEvaluation {
  const counts = parseSkippedTests(opts.output);
  if (!counts) {
    return { ok: true, counts: null, matchedTags: [], reason: "runner output did not report skipped counts" };
  }
  if (counts.failed > 0) {
    return { ok: false, counts, matchedTags: [], reason: `${counts.failed} test(s) failed` };
  }
  if (counts.passed === 0) {
    return { ok: false, counts, matchedTags: [], reason: "0 tests passed (skipped tests cannot stand in for passing offline tests)" };
  }
  if (counts.skipped === 0) {
    return { ok: true, counts, matchedTags: [], reason: `${counts.passed} passed, 0 skipped` };
  }
  if (
    opts.hasDependencies === false &&
    opts.policy.sandboxSkipTags.length === 0 &&
    counts.passed > counts.skipped &&
    (counts.skipped <= Math.max(opts.policy.maxSkippedOffline, 5) || counts.skipped / (counts.passed + counts.skipped) <= 0.05)
  ) {
    return {
      ok: true,
      counts,
      matchedTags: [],
      reason: `${counts.passed} passed, ${counts.skipped} skipped (no backing services or external APIs detected)`,
    };
  }
  if (opts.policy.sandboxSkipTags.length === 0) {
    return {
      ok: false,
      counts,
      matchedTags: [],
      reason: `${counts.skipped} test(s) were skipped offline with no sandboxSkipTags allowlist declared in .agent-readiness/policy.json`,
    };
  }
  if (counts.skipped > opts.policy.maxSkippedOffline) {
    return {
      ok: false,
      counts,
      matchedTags: [],
      reason: `${counts.skipped} skipped test(s) exceed policy maxSkippedOffline (${opts.policy.maxSkippedOffline})`,
    };
  }
  const matchedTags = findSandboxSkipTagMatches(opts.tree, opts.testFiles, opts.policy.sandboxSkipTags);
  if (matchedTags.length === 0) {
    return {
      ok: false,
      counts,
      matchedTags: [],
      reason: `${counts.skipped} test(s) were skipped offline, but none of the declared sandboxSkipTags (${opts.policy.sandboxSkipTags.join(", ")}) appear in test files`,
    };
  }
  return {
    ok: true,
    counts,
    matchedTags,
    reason: `${counts.passed} passed, ${counts.skipped} skipped within maxSkippedOffline (${opts.policy.maxSkippedOffline}) via allowlisted tags (${matchedTags.join(", ")})`,
  };
}
