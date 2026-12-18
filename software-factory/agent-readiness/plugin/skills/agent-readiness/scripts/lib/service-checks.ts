import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createConnection } from "node:net";
import { basename, dirname, join } from "node:path";
import { diagnose, failingTestHost, failingTestNetworkHost, failingTests, testCounts } from "./diagnose.ts";
import { structuralArtifacts } from "./discover/inventory.ts";
import { NESTED_RUNTIME_UNAVAILABLE, evaluateSandboxSkips } from "./emulation.ts";
import type { SandboxSkipEvaluation, TestcontainersPolicy } from "./emulation.ts";
import type { ExternalApiMode, ReadinessProbe, ResolvedComponentPolicy } from "./policy.ts";
import { detectPackageManager } from "./profile.ts";
import type { ArchetypeClassification, ServiceExemption } from "./profile.ts";
import { disposeHome, runCommand, scrubbedEnv } from "./run.ts";
import type { RunOutcome } from "./run.ts";
import { killProcessTree, onTeardown, verifyZeroOrphans } from "./teardown.ts";
import type { TrackedProcess, ZeroOrphanReport } from "./teardown.ts";
import type { ContractCommand, PackageManager, SettleBy } from "./types.ts";
import { exists, git, readText, shellQuote } from "./util.ts";

export type ServiceCheckId =
  | "service.emulated_deps"
  | "service.offline_stubs"
  | "service.boot_smoke"
  | "service.migrations_and_contracts"
  | "api.external_fidelity"
  | "api.breaking_diff";

export type ServiceCheckOutcome = "pass" | "not_met" | "blocked" | "exempt" | "undetermined";

export interface ServiceCheckReport {
  checkId: ServiceCheckId;
  component: string;
  outcome: ServiceCheckOutcome;
  summary: string;
  exempt?: ServiceExemption;
  blockedReason?: string;
  settleBy?: SettleBy;
  details: Record<string, unknown>;
}

function exemptLibrary(checkId: ServiceCheckId, component: string): ServiceCheckReport {
  return {
    checkId,
    component,
    outcome: "exempt",
    exempt: "library_component",
    summary: `${component} is a pure library component (exempt: library_component)`,
    details: { archetype: "library" },
  };
}

function undeterminedArchetype(checkId: ServiceCheckId, cls: ArchetypeClassification): ServiceCheckReport {
  return {
    checkId,
    component: cls.component,
    outcome: "undetermined",
    summary: `${cls.component} has an undetermined archetype; declare components.${cls.component}.archetype in .agent-readiness/policy.json`,
    ...(cls.settleBy ? { settleBy: cls.settleBy } : {}),
    details: { signals: cls.signals },
  };
}

function checkArchetypeApplicability(checkId: ServiceCheckId, cls: ArchetypeClassification, allowCli = false): ServiceCheckReport | null {
  switch (cls.archetype) {
    case "library":
      return exemptLibrary(checkId, cls.component);
    case "cli":
      if (!allowCli) {
        return {
          checkId,
          component: cls.component,
          outcome: "exempt",
          summary: `${cls.component} is a CLI component with no service runtime requirements`,
          details: { archetype: "cli" },
        };
      }
      return null;
    case "undetermined":
      return undeterminedArchetype(checkId, cls);
    case "service":
    case "app":
      return null;
    default: {
      const _exhaustive: never = cls.archetype;
      return _exhaustive;
    }
  }
}

// ---------------------------------------------------------------------------
// 1. service.emulated_deps: 2 consecutive clean offline runs proving resettable state
// ---------------------------------------------------------------------------

export interface EmulatedDepsRunInput {
  classification: ArchetypeClassification;
  policy: ResolvedComponentPolicy;
  tree: string;
  testFiles: string[];
  networkOff: boolean;
  hasEmulatedDeps: boolean;
  testcontainersPolicy?: TestcontainersPolicy;
  runOnce: (runIndex: 1 | 2) => Promise<RunOutcome>;
  resetDeps: () => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  // Compose files the component already commits, such as develop/docker-compose/docker-compose.yml.
  composeFiles?: string[];
}

export async function checkEmulatedDeps(input: EmulatedDepsRunInput): Promise<ServiceCheckReport> {
  const gate = checkArchetypeApplicability("service.emulated_deps", input.classification, input.classification.backingStores.length > 0);
  if (gate) return gate;

  if (input.testcontainersPolicy?.mode === "blocked") {
    return {
      checkId: "service.emulated_deps",
      component: input.classification.component,
      outcome: "blocked",
      blockedReason: NESTED_RUNTIME_UNAVAILABLE,
      summary: input.testcontainersPolicy.detail,
      details: { mode: input.testcontainersPolicy.mode },
    };
  }

  if (!input.networkOff) {
    return {
      checkId: "service.emulated_deps",
      component: input.classification.component,
      outcome: "blocked",
      blockedReason: "network_not_cut",
      summary: "public network was not cut before running emulated-dependency tests",
      details: { networkOff: false },
    };
  }

  if (input.classification.backingStores.length > 0 && !input.hasEmulatedDeps && input.testcontainersPolicy?.mode !== "native_disposable_vm") {
    return {
      checkId: "service.emulated_deps",
      component: input.classification.component,
      outcome: "not_met",
      summary: `${input.classification.component} depends on backing stores (${input.classification.backingStores.join(", ")}) with no local emulation config (.agent-readiness/compose.test.yml or .cursor/environment.json services)${input.composeFiles?.length ? `; the repo already has ${input.composeFiles.slice(0, 3).join(", ")}, which components.${input.classification.component}.servicesFile in .agent-readiness/policy.json can name` : ""}`,
      details: { backingStores: input.classification.backingStores, hasEmulatedDeps: false, ...(input.composeFiles?.length ? { composeFiles: input.composeFiles } : {}) },
    };
  }

  const runs: { run: 1 | 2; exitCode: number | null; timedOut: boolean; durationMs: number; skipCheck: SandboxSkipEvaluation }[] = [];

  for (const idx of [1, 2] as const) {
    if (idx === 2) {
      const reset = await input.resetDeps();
      if (!reset.ok) {
        return {
          checkId: "service.emulated_deps",
          component: input.classification.component,
          outcome: "not_met",
          summary: `emulated dependency state reset failed before run 2: ${reset.error ?? "unknown error"}`,
          details: { runs, resetOk: false },
        };
      }
    }
    const out = await input.runOnce(idx);
    const skipCheck = evaluateSandboxSkips({
      output: out.output,
      policy: input.policy,
      tree: input.tree,
      testFiles: input.testFiles,
      hasDependencies: input.classification.backingStores.length > 0 || input.hasEmulatedDeps,
    });
    const passed = out.exitCode === 0 && !out.timedOut && skipCheck.ok;
    const failedNames = !passed ? failingTests(out.output) : [];
    const outputTail = !passed && out.output ? out.output.replace(/\x1b\[[0-9;]*m/g, "").trim().slice(-1000) : undefined;
    runs.push({
      run: idx,
      exitCode: out.exitCode,
      timedOut: out.timedOut,
      durationMs: out.durationMs,
      skipCheck,
      ...(failedNames.length > 0 ? { failingTests: failedNames.slice(0, 10) } : {}),
      ...(outputTail ? { outputTail } : {}),
    });
    if (!passed) {
      if (out.timedOut && out.byBudget) {
        return {
          checkId: "service.emulated_deps",
          component: input.classification.component,
          outcome: "blocked",
          blockedReason: "time_budget",
          summary: `emulated-dependency check blocked: offline run ${idx} hit the audit time budget`,
          details: { runs, stateResetVerified: false, networkOff: true, ...(outputTail ? { outputTail } : {}) },
        };
      }
      if (out.timedOut) {
        return {
          checkId: "service.emulated_deps",
          component: input.classification.component,
          outcome: "not_met",
          summary:
            idx === 2
              ? "run 1 passed, but run 2 timed out after state reset; emulated state is not cleanly resettable"
              : "offline run 1 against emulated dependencies timed out",
          details: { runs, stateResetVerified: false, networkOff: true, ...(outputTail ? { outputTail } : {}) },
        };
      }
      const diag = diagnose(out.output, out.timedOut, "test", out.exitCode);
      if (skipCheck.ok && diag.cause === "missing_ref") {
        return {
          checkId: "service.emulated_deps",
          component: input.classification.component,
          outcome: "blocked",
          blockedReason: "missing_ref",
          summary: `emulated-dependency check blocked: ${diag.detail}`,
          details: { runs, stateResetVerified: false, networkOff: true, ...(outputTail ? { outputTail } : {}) },
        };
      }
      const failedHint = failedNames.length > 0 && !diag.detail.includes(failedNames[0]) ? ` (${failedNames[0]})` : "";
      const reason = !skipCheck.ok
        ? skipCheck.reason
        : idx === 2
          ? `run 1 passed, but run 2 failed after state reset (${diag.detail}${failedHint}); emulated state is not cleanly resettable`
          : `offline run 1 against emulated dependencies did not pass (${diag.detail}${failedHint})`;
      return {
        checkId: "service.emulated_deps",
        component: input.classification.component,
        outcome: "not_met",
        summary: reason,
        details: {
          runs,
          stateResetVerified: false,
          networkOff: true,
          ...(failedNames.length > 0 ? { failingTests: failedNames.slice(0, 10) } : {}),
          ...(outputTail ? { outputTail } : {}),
        },
      };
    }
    const parsedCounts = testCounts(out.output);
    const hasPassingTests = Boolean(parsedCounts && parsedCounts.total > 0);
    if (!hasPassingTests && input.testFiles.length === 0 && /\[no test files\]|0 tests?\b|ran 0 tests|collected 0 items/i.test(out.output)) {
      return {
        checkId: "service.emulated_deps",
        component: input.classification.component,
        outcome: "undetermined",
        summary: "no tests ran (0 of 0) to verify emulated dependencies",
        details: { runs, stateResetVerified: false, networkOff: true },
      };
    }
  }

  return {
    checkId: "service.emulated_deps",
    component: input.classification.component,
    outcome: "pass",
    summary: `2 consecutive clean offline runs passed with resettable emulated state (${input.classification.backingStores.join(", ") || "local deps"})`,
    details: { runs, stateResetVerified: true, networkOff: true },
  };
}

// ---------------------------------------------------------------------------
// 2. service.offline_stubs: zero public egress with WireMock/Prism/MSW/VCR/local stubs
// ---------------------------------------------------------------------------

const STUB_TOOL_PATTERNS: { tool: string; re: RegExp; fileFilter?: RegExp }[] = [
  { tool: "wiremock", re: /\bwiremock\b/i },
  { tool: "prism", re: /\b(?:@stoplight\/prism|stoplight\/prism|prism\s+mock)\b/i },
  { tool: "msw", re: /["']msw["']|\bfrom\s+["']msw(?:\/node)?["']|\bsetupServer\s*\(/ },
  { tool: "vcr", re: /\b(?:vcrpy|pytest-recording|@pytest\.mark\.vcr|VCR\.use_cassette|go-vcr|betamax|pollyjs|@pollyjs\/core)\b/i },
  { tool: "nock", re: /["']nock["']|\bnock\s*\(/ },
  // Scope Python `responses` / `respx` / `httpretty` and Ruby `webmock` to their ecosystems and
  // actual import/dependency/API patterns so English words like "responses" in Go/JS never match.
  {
    tool: "responses",
    re: /(?:^|\n)\s*(?:import\s+(?:responses|respx|httpretty)\b|from\s+(?:responses|respx|httpretty)\b|@responses\.activate\b|responses\.(?:add|get|post|put|delete|patch|RequestsMock)\b|["']?(?:responses|respx|httpretty)(?:==|>=|~=|[<>\s"'\[])|\b(?:respx|httpretty)\.(?:mock|register_uri|enable)\b)/m,
    fileFilter: /(?:\.py|(?:^|\/)(?:pyproject\.toml|requirements[^/]*\.txt))$/i,
  },
  {
    tool: "webmock",
    re: /\b(?:webmock|WebMock\.(?:stub_request|disable_net_connect))\b/,
    fileFilter: /(?:\.rb|(?:^|\/)Gemfile)$/i,
  },
];

const STUB_DIR_PATTERN = /(^|\/)(?:wiremock|__mocks__|cassettes|vcr_cassettes|stubs|mocks\/handlers|prism)\//i;
const LIVE_KEY_IN_STUB = /\b(?:sk_live_|pk_live_|rk_live_)[A-Za-z0-9]{10,}\b/;

export interface OfflineStubsDetection {
  tools: string[];
  stubFiles: string[];
  liveKeyFiles: string[];
}

export function detectOfflineStubs(tree: string, compPath: string, files: string[]): OfflineStubsDetection {
  const prefix = compPath === "." ? "" : `${compPath}/`;
  const scoped = files.filter((f) => !prefix || f.startsWith(prefix) || f === ".agent-readiness/compose.test.yml");
  const tools = new Set<string>();
  const stubFiles: string[] = [];
  const liveKeyFiles: string[] = [];

  for (const rel of scoped) {
    if (STUB_DIR_PATTERN.test(rel)) stubFiles.push(rel);
    const interesting =
      STUB_DIR_PATTERN.test(rel) ||
      /(?:^|\/)(?:package\.json|pyproject\.toml|requirements[^/]*\.txt|go\.mod|pom\.xml|build\.gradle(?:\.kts)?|Cargo\.toml|Gemfile|composer\.json|[^/]+\.csproj|\.agent-readiness\/compose\.test\.ya?ml)$/.test(rel) ||
      /(?:\.test\.|\.spec\.|_test\.|test_)/.test(rel);
    if (!interesting) continue;
    const full = join(tree, rel);
    if (!exists(full)) continue;
    const text = readText(full);
    for (const p of STUB_TOOL_PATTERNS) {
      if (p.fileFilter && !p.fileFilter.test(rel)) continue;
      if (p.re.test(text)) tools.add(p.tool);
    }
    if (STUB_DIR_PATTERN.test(rel) && LIVE_KEY_IN_STUB.test(text)) {
      liveKeyFiles.push(rel);
    }
  }
  return { tools: [...tools].sort(), stubFiles: stubFiles.slice(0, 50), liveKeyFiles };
}

export interface OfflineStubsCheckInput {
  classification: ArchetypeClassification;
  policy: ResolvedComponentPolicy;
  tree: string;
  files: string[];
  networkOff: boolean;
  offlineTestOutput: string;
  offlineTestPassed: boolean;
  offlineTestTimedOut?: boolean;
  offlineTestCompileFailed?: boolean;
  hasTestCommand?: boolean;
  offlineTestCounts?: { passed: number; failed: number; total: number } | "unread" | null;
  offlineTestBlocked?: string | null;
  offlineTestFailedOnlyOffline?: boolean;
  skipFailureReason?: string | null;
}

const OFFLINE_TEST_ENV_CAUSES = new Set([
  "missing_ref",
  "missing_tool",
  "permission",
  "resource",
  "interactive",
  "registry",
  "credential",
]);

export function checkOfflineStubs(input: OfflineStubsCheckInput): ServiceCheckReport {
  const gate = checkArchetypeApplicability("service.offline_stubs", input.classification, input.classification.externalApis.length > 0);
  if (gate) return gate;

  if (!input.networkOff) {
    return {
      checkId: "service.offline_stubs",
      component: input.classification.component,
      outcome: "blocked",
      blockedReason: "network_not_cut",
      summary: "cannot verify zero public egress because the network was not cut",
      details: { networkOff: false },
    };
  }

  const detected = detectOfflineStubs(input.tree, input.classification.path ?? ".", input.files);
  if (detected.liveKeyFiles.length > 0) {
    return {
      checkId: "service.offline_stubs",
      component: input.classification.component,
      outcome: "not_met",
      summary: `live/production key pattern detected inside local stub files (${detected.liveKeyFiles.join(", ")})`,
      details: { ...detected, networkOff: true },
    };
  }

  if (input.skipFailureReason) {
    return {
      checkId: "service.offline_stubs",
      component: input.classification.component,
      outcome: "not_met",
      summary: input.skipFailureReason,
      details: { ...detected, networkOff: true },
    };
  }

  const diag = input.offlineTestPassed ? null : diagnose(input.offlineTestOutput, Boolean(input.offlineTestTimedOut), "test");
  // Do not mark service.offline_stubs not_met when the test suite never ran because compilation or
  // a native build script (e.g. Cargo build.rs) failed, or when the suite timed out.
  if (!input.offlineTestPassed && !input.offlineTestFailedOnlyOffline) {
    if (input.offlineTestTimedOut) {
      return {
        checkId: "service.offline_stubs",
        component: input.classification.component,
        outcome: "undetermined",
        summary: `offline stubs could not be verified because the test run timed out (${diag?.detail ?? "the test step ran out of time"})`,
        details: { ...detected, networkOff: true, timedOut: true },
      };
    }
    if (
      input.offlineTestCompileFailed ||
      diag?.cause === "compile" ||
      /error: failed to run custom build command for|error: could not compile `[^`]+`/i.test(input.offlineTestOutput)
    ) {
      return {
        checkId: "service.offline_stubs",
        component: input.classification.component,
        outcome: "undetermined",
        summary: `offline stubs could not be verified because the test build did not compile (${diag?.detail ?? "build failed"})`,
        details: { ...detected, networkOff: true, testDiagnosis: diag?.detail ?? null },
      };
    }
  }
  let contactedHost = input.offlineTestPassed ? null : failingTestHost(input.offlineTestOutput);
  // When an offline test explicitly fails on a network/DNS error (e.g. `http://example.com`
  // failing name resolution), extract the non-loopback, non-doc HTTP URL host from the failing
  // output as well (filtering DOC_HOST and help lines so docs URLs are never misreported).
  if (!input.offlineTestPassed && !contactedHost && (diag?.cause === "network" || input.offlineTestFailedOnlyOffline)) {
    contactedHost = failingTestNetworkHost(input.offlineTestOutput);
  }
  if (!input.offlineTestPassed && (contactedHost || diag?.cause === "network" || input.offlineTestFailedOnlyOffline)) {
    return {
      checkId: "service.offline_stubs",
      component: input.classification.component,
      outcome: "not_met",
      summary: contactedHost
        ? `offline tests attempted public egress to ${contactedHost}; replace live external calls with WireMock, Prism, MSW, or VCR stubs`
        : `offline tests attempted public network access (${diag?.detail ?? "network error"}); stub external APIs locally`,
      details: { ...detected, contactedHost, networkOff: true },
    };
  }

  const callsExternal = input.classification.externalApis.length > 0 || (input.policy.externalApis && input.policy.externalApis !== "none");
  if (callsExternal && detected.tools.length === 0 && detected.stubFiles.length === 0) {
    return {
      checkId: "service.offline_stubs",
      component: input.classification.component,
      outcome: "not_met",
      summary: `${input.classification.component} depends on external APIs (${input.classification.externalApis.join(", ") || input.policy.externalApis}) but declares no local stubbing harness (WireMock, Prism, MSW, VCR, or local stub fixtures)`,
      details: { externalApis: input.classification.externalApis, ...detected, networkOff: true },
    };
  }

  if (input.hasTestCommand === false) {
    if (!callsExternal) {
      return {
        checkId: "service.offline_stubs",
        component: input.classification.component,
        outcome: "pass",
        summary: `${input.classification.component} declares no external APIs requiring offline stubs`,
        details: { ...detected, networkOff: true, staticNoDeps: true },
      };
    }
    return {
      checkId: "service.offline_stubs",
      component: input.classification.component,
      outcome: "not_met",
      summary: `no test command found for ${input.classification.component} to verify offline stubs`,
      details: { ...detected, networkOff: true },
    };
  }

  if (!input.offlineTestPassed) {
    if (input.offlineTestBlocked || (diag && OFFLINE_TEST_ENV_CAUSES.has(diag.cause))) {
      const reason = input.offlineTestBlocked ?? diag!.detail;
      return {
        checkId: "service.offline_stubs",
        component: input.classification.component,
        outcome: "blocked",
        blockedReason: diag && OFFLINE_TEST_ENV_CAUSES.has(diag.cause) ? diag.cause : "test_blocked",
        summary: `offline stubs could not be verified because the test run was blocked (${reason})`,
        details: { ...detected, networkOff: true, blockedBy: reason },
      };
    }
    return {
      checkId: "service.offline_stubs",
      component: input.classification.component,
      outcome: "undetermined",
      summary: `offline stubs could not be verified because the test suite failed for a non-network reason (${diag?.detail ?? "non-zero exit"})`,
      details: { ...detected, networkOff: true, testDiagnosis: diag?.detail ?? null },
    };
  }

  if (input.offlineTestPassed) {
    const counts = input.offlineTestCounts;
    const zeroFromCounts = counts && counts !== "unread" ? counts.total === 0 : null;
    const hasPassingRun = /^(?:ok\s+\S+|---\s+PASS:|PASS\b|\d+\s+passed\b)/m.test(input.offlineTestOutput);
    const zeroFromOutput = !hasPassingRun && /\[no test files\]|ran 0 tests|collected 0 items/i.test(input.offlineTestOutput);
    if (zeroFromCounts === true || (zeroFromCounts === null && zeroFromOutput)) {
      return {
        checkId: "service.offline_stubs",
        component: input.classification.component,
        outcome: "undetermined",
        summary: "offline stubs could not be verified because no tests ran (0 of 0)",
        details: { ...detected, networkOff: true },
      };
    }
  }

  const stubLabel = detected.tools.length > 0 ? detected.tools.join(", ") : "zero external API dependencies";
  return {
    checkId: "service.offline_stubs",
    component: input.classification.component,
    outcome: "pass",
    summary: `verified zero public egress offline (${stubLabel})`,
    details: { ...detected, externalApis: input.classification.externalApis, networkOff: true },
  };
}

// ---------------------------------------------------------------------------
// 3. service.boot_smoke: real offline boot, readiness probe, >=1 E2E smoke path, zero-orphan teardown
// ---------------------------------------------------------------------------

export interface SmokeRequestSpec {
  kind: "http" | "command";
  url?: string;
  method?: string;
  expectedStatus?: number;
  bodyContains?: string;
  cmd?: string;
  cwd?: string;
}

export type BootSmokeExec = (
  command: string,
  cwd: string,
  timeoutSec: number,
  opts?: { env?: Record<string, string> },
) => Promise<RunOutcome>;

export interface BootSmokeInput {
  classification: ArchetypeClassification;
  policy: ResolvedComponentPolicy;
  cwd: string;
  startCommand: string | null;
  probe: ReadinessProbe | null;
  smoke: SmokeRequestSpec | null;
  networkOff: boolean;
  env?: Record<string, string>;
  extraOrphans?: () => string[];
  // Optional sandboxed executor (container or disposable VM) so untrusted repo code never runs on
  // the raw host or sees raw host process.env.
  exec?: BootSmokeExec;
  execCwd?: string;
  // Optional overrides for deterministic unit testing without spawning real OS processes.
  probeFn?: (probe: ReadinessProbe) => Promise<{ ok: boolean; detail: string }>;
  smokeFn?: (smoke: SmokeRequestSpec) => Promise<{ ok: boolean; detail: string }>;
}

export function httpProbeOnce(urlStr: string, expectedStatus = 200, timeoutMs = 2000): Promise<{ ok: boolean; statusCode: number | null; body: string; error?: string }> {
  return new Promise((resolve) => {
    let parsed: URL;
    try {
      parsed = new URL(urlStr);
    } catch {
      resolve({ ok: false, statusCode: null, body: "", error: `invalid URL: ${urlStr}` });
      return;
    }
    const requester = parsed.protocol === "https:" ? httpsRequest : httpRequest;
    const req = requester(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === "https:" ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: "GET",
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const code = res.statusCode ?? null;
          const body = Buffer.concat(chunks).toString("utf8").slice(0, 8192);
          const ok = code !== null && (expectedStatus ? code === expectedStatus : code >= 200 && code < 400);
          resolve({ ok, statusCode: code, body });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (err) => {
      resolve({ ok: false, statusCode: null, body: "", error: err.message });
    });
    req.end();
  });
}

export function tcpProbeOnce(host: string, port: number, timeoutMs = 1500): Promise<{ ok: boolean; error?: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean, error?: string) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(error ? { ok, error } : { ok });
    };
    const sock = createConnection({ host, port });
    sock.setTimeout(timeoutMs, () => finish(false, "timeout"));
    sock.once("connect", () => finish(true));
    sock.once("error", (err) => finish(false, err.message));
  });
}

async function runSingleReadinessProbe(probe: ReadinessProbe, cwd: string, env: Record<string, string>): Promise<{ ok: boolean; detail: string }> {
  if ("url" in probe) {
    const r = await httpProbeOnce(probe.url, probe.expectedStatus ?? 200, 2000);
    return {
      ok: r.ok,
      detail: r.ok ? `HTTP ${r.statusCode} from ${probe.url}` : `HTTP probe ${probe.url} failed (${r.error ?? `status ${r.statusCode}`})`,
    };
  }
  if ("port" in probe) {
    const host = probe.host ?? "127.0.0.1";
    const r = await tcpProbeOnce(host, probe.port, 1500);
    return {
      ok: r.ok,
      detail: r.ok ? `TCP ${host}:${probe.port} listening` : `TCP probe ${host}:${probe.port} failed (${r.error ?? "refused"})`,
    };
  }
  const out = await runCommand(probe.cmd, cwd, env, 15);
  return {
    ok: out.exitCode === 0 && !out.timedOut,
    detail: out.exitCode === 0 ? `probe command exited 0` : `probe command exited ${out.exitCode ?? "timeout"}`,
  };
}

async function waitForReadiness(
  probe: ReadinessProbe,
  cwd: string,
  env: Record<string, string>,
  probeFn?: (probe: ReadinessProbe) => Promise<{ ok: boolean; detail: string }>,
): Promise<{ ok: boolean; detail: string; attempts: number }> {
  const timeoutSec = probe.timeoutSec ?? 30;
  const intervalMs = probe.intervalMs ?? 250;
  const deadline = Date.now() + timeoutSec * 1000;
  let attempts = 0;
  let lastDetail = "probe did not run";
  while (Date.now() <= deadline) {
    attempts++;
    const res = probeFn ? await probeFn(probe) : await runSingleReadinessProbe(probe, cwd, env);
    lastDetail = res.detail;
    if (res.ok) return { ok: true, detail: res.detail, attempts };
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return { ok: false, detail: `readiness probe timed out after ${timeoutSec}s (${lastDetail})`, attempts };
}

async function runSmokeRequest(smoke: SmokeRequestSpec, defaultCwd: string, env: Record<string, string>): Promise<{ ok: boolean; detail: string }> {
  switch (smoke.kind) {
    case "http": {
      if (!smoke.url) return { ok: false, detail: "HTTP smoke check missing url" };
      const res = await httpProbeOnce(smoke.url, smoke.expectedStatus ?? 200, 10000);
      if (!res.ok) return { ok: false, detail: `smoke GET ${smoke.url} failed (${res.error ?? `status ${res.statusCode}`})` };
      if (smoke.bodyContains && !res.body.includes(smoke.bodyContains)) {
        return { ok: false, detail: `smoke GET ${smoke.url} response body did not contain ${JSON.stringify(smoke.bodyContains)}` };
      }
      return { ok: true, detail: `smoke HTTP ${res.statusCode} from ${smoke.url}` };
    }
    case "command": {
      if (!smoke.cmd) return { ok: false, detail: "command smoke check missing cmd" };
      const out = await runCommand(smoke.cmd, smoke.cwd ?? defaultCwd, env, 60);
      return {
        ok: out.exitCode === 0 && !out.timedOut,
        detail: out.exitCode === 0 ? `smoke command passed in ${out.durationMs}ms` : `smoke command exited ${out.exitCode ?? "timeout"}`,
      };
    }
    default: {
      const _exhaustive: never = smoke.kind;
      return _exhaustive;
    }
  }
}

const BOOT_SMOKE_BEGIN = "__READINESS_BOOT_SMOKE_BEGIN__";
const BOOT_SMOKE_LOG = "__READINESS_BOOT_SMOKE_LOG__";
const BOOT_SMOKE_END = "__READINESS_BOOT_SMOKE_END__";

function buildProbeSnippet(probe: ReadinessProbe): string {
  if ("url" in probe) {
    const expected = probe.expectedStatus ?? 200;
    return `http_probe ${shellQuote(probe.url)} ${shellQuote(String(expected))} "" 2000`;
  }
  if ("port" in probe) {
    const host = probe.host ?? "127.0.0.1";
    return `tcp_probe ${shellQuote(host)} ${shellQuote(String(probe.port))} 1500`;
  }
  return `cmd_probe ${shellQuote(probe.cmd)} ""`;
}

function buildSmokeSnippet(smoke: SmokeRequestSpec): string {
  switch (smoke.kind) {
    case "http": {
      if (!smoke.url) return `DETAIL="HTTP smoke check missing url"; return 1`;
      const expected = smoke.expectedStatus ?? 200;
      return `http_probe ${shellQuote(smoke.url)} ${shellQuote(String(expected))} ${shellQuote(smoke.bodyContains ?? "")} 10000`;
    }
    case "command": {
      if (!smoke.cmd) return `DETAIL="command smoke check missing cmd"; return 1`;
      return `cmd_probe ${shellQuote(smoke.cmd)} ${shellQuote(smoke.cwd ?? "")}`;
    }
    default: {
      const _exhaustive: never = smoke.kind;
      return _exhaustive;
    }
  }
}

export function buildBootSmokeScript(startCommand: string, probe: ReadinessProbe, smoke: SmokeRequestSpec): string {
  const timeoutSec = Math.max(1, Math.round(probe.timeoutSec ?? 30));
  const intervalMs = Math.max(50, Math.round(probe.intervalMs ?? 250));
  const sleepSec = (intervalMs / 1000).toFixed(3);
  const probeSnippet = buildProbeSnippet(probe);
  const smokeSnippet = buildSmokeSnippet(smoke);

  return [
    "set +e",
    'LOG_FILE=$(mktemp "${TMPDIR:-/tmp}/readiness-boot-XXXXXX.log")',
    'SVC_PID=""',
    'EARLY_EXIT=0',
    'EARLY_CODE=""',
    'PROBE_OK=0',
    'PROBE_ATTEMPTS=0',
    'PROBE_DETAIL="probe did not run"',
    'SMOKE_OK=0',
    'SMOKE_DETAIL="not run"',
    'ORPHANS=""',
    'DETAIL=""',
    "teardown_svc() {",
    '  if [ -n "$SVC_PID" ]; then',
    '    kill -TERM -- -"$SVC_PID" 2>/dev/null || true',
    '    kill -TERM "$SVC_PID" 2>/dev/null || true',
    "    for _w in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do",
    '      kill -0 "$SVC_PID" 2>/dev/null || break',
    "      sleep 0.075 2>/dev/null || sleep 1",
    "    done",
    '    if kill -0 "$SVC_PID" 2>/dev/null; then',
    '      kill -KILL -- -"$SVC_PID" 2>/dev/null || true',
    '      kill -KILL "$SVC_PID" 2>/dev/null || true',
    "      sleep 0.15 2>/dev/null || sleep 1",
    "    fi",
    '    wait "$SVC_PID" 2>/dev/null || true',
    "  fi",
    "}",
    'cleanup_all() { teardown_svc; rm -f "$LOG_FILE"; }',
    "trap cleanup_all EXIT INT TERM",
    "now_ms() {",
    '  local ms; ms=$(date +%s%3N 2>/dev/null)',
    '  case "$ms" in *[!0-9]*|"") echo $(( $(date +%s) * 1000 )) ;; *) echo "$ms" ;; esac',
    "}",
    "http_probe() {",
    '  local url="$1" expected="$2" contains="$3" tms="$4"',
    "  if command -v node >/dev/null 2>&1; then",
    `    DETAIL=$(node -e 'const u=new URL(process.argv[1]),exp=Number(process.argv[2]),need=process.argv[3],tms=Number(process.argv[4]);const m=u.protocol==="https:"?require("node:https"):require("node:http");const req=m.request({hostname:u.hostname,port:u.port||(u.protocol==="https:"?443:80),path:u.pathname+u.search,method:"GET",timeout:tms},(res)=>{const c=[];res.on("data",(d)=>c.push(d));res.on("end",()=>{const code=res.statusCode??0,body=Buffer.concat(c).toString("utf8").slice(0,8192);const ok=exp?code===exp:(code>=200&&code<400);if(!ok){console.log("HTTP "+code+" from "+u.href);process.exit(1);}if(need&&!body.includes(need)){console.log("HTTP "+code+" body missing "+JSON.stringify(need));process.exit(1);}console.log("HTTP "+code+" from "+u.href);process.exit(0);});});req.on("timeout",()=>req.destroy(new Error("timeout")));req.on("error",(e)=>{console.log("HTTP probe "+u.href+" failed ("+e.message+")");process.exit(1);});req.end();' "$url" "$expected" "$contains" "$tms" 2>&1)`,
    "    return $?",
    "  fi",
    "  if command -v python3 >/dev/null 2>&1; then",
    `    DETAIL=$(python3 -c 'import sys,urllib.request,urllib.error\nurl,exp,need,tms=sys.argv[1],int(sys.argv[2]),sys.argv[3],int(sys.argv[4])/1000.0\ntry:\n  with urllib.request.urlopen(url,timeout=tms) as r:\n    code=r.getcode();body=r.read(8192).decode("utf-8","replace")\nexcept urllib.error.HTTPError as e:\n  code=e.code;body=e.read(8192).decode("utf-8","replace")\nexcept Exception as e:\n  print(f"HTTP probe {url} failed ({e})");sys.exit(1)\nok=(code==exp) if exp else (200<=code<400)\nif not ok:\n  print(f"HTTP {code} from {url}");sys.exit(1)\nif need and need not in body:\n  print(f"HTTP {code} body missing {need!r}");sys.exit(1)\nprint(f"HTTP {code} from {url}")' "$url" "$expected" "$contains" "$tms" 2>&1)`,
    "    return $?",
    "  fi",
    "  if command -v curl >/dev/null 2>&1; then",
    '    local body_file; body_file=$(mktemp "${TMPDIR:-/tmp}/readiness-http-XXXXXX")',
    '    local code; code=$(curl -sS -o "$body_file" -w "%{http_code}" --max-time $(( (tms + 999) / 1000 )) "$url" 2>/dev/null)',
    '    local rc=$?',
    '    if [ "$rc" -ne 0 ] || [ -z "$code" ] || [ "$code" = "000" ]; then rm -f "$body_file"; DETAIL="HTTP probe $url failed (curl exit $rc)"; return 1; fi',
    '    local ok=0',
    '    if [ "$expected" -gt 0 ] 2>/dev/null; then [ "$code" -eq "$expected" ] && ok=1; else [ "$code" -ge 200 ] && [ "$code" -lt 400 ] && ok=1; fi',
    '    if [ "$ok" -ne 1 ]; then rm -f "$body_file"; DETAIL="HTTP $code from $url"; return 1; fi',
    '    if [ -n "$contains" ] && ! grep -Fq -- "$contains" "$body_file"; then rm -f "$body_file"; DETAIL="HTTP $code response body did not contain $contains"; return 1; fi',
    '    rm -f "$body_file"; DETAIL="HTTP $code from $url"; return 0',
    "  fi",
    '  DETAIL="no HTTP probe client (node, python3, or curl) available"; return 1',
    "}",
    "tcp_probe() {",
    '  local host="$1" port="$2" tms="$3"',
    "  if command -v node >/dev/null 2>&1; then",
    `    DETAIL=$(node -e 'const net=require("node:net");const h=process.argv[1],p=Number(process.argv[2]),t=Number(process.argv[3]);const s=net.createConnection({host:h,port:p});s.setTimeout(t,()=>{s.destroy();console.log("TCP "+h+":"+p+" timeout");process.exit(1);});s.once("connect",()=>{s.destroy();console.log("TCP "+h+":"+p+" listening");process.exit(0);});s.once("error",(e)=>{console.log("TCP "+h+":"+p+" failed ("+e.message+")");process.exit(1);});' "$host" "$port" "$tms" 2>&1)`,
    "    return $?",
    "  fi",
    "  if command -v python3 >/dev/null 2>&1; then",
    `    DETAIL=$(python3 -c 'import socket,sys\nh,p,t=sys.argv[1],int(sys.argv[2]),int(sys.argv[3])/1000.0\ntry:\n  s=socket.create_connection((h,p),timeout=t);s.close();print(f"TCP {h}:{p} listening")\nexcept Exception as e:\n  print(f"TCP {h}:{p} failed ({e})");sys.exit(1)' "$host" "$port" "$tms" 2>&1)`,
    "    return $?",
    "  fi",
    '  if (exec 3<>"/dev/tcp/$host/$port") 2>/dev/null; then DETAIL="TCP $host:$port listening"; return 0; fi',
    '  DETAIL="TCP $host:$port failed"; return 1',
    "}",
    "cmd_probe() {",
    '  local cmd="$1" subcwd="$2"',
    '  if [ -n "$subcwd" ]; then (cd "$subcwd" && bash -c "$cmd") >/dev/null 2>&1; else bash -c "$cmd" >/dev/null 2>&1; fi',
    '  local rc=$?',
    '  if [ "$rc" -eq 0 ]; then DETAIL="command exited 0"; return 0; fi',
    '  DETAIL="command exited $rc"; return 1',
    "}",
    "probe_once() {",
    `  ${probeSnippet}`,
    "}",
    "smoke_once() {",
    `  ${smokeSnippet}`,
    "}",
    "if command -v setsid >/dev/null 2>&1; then",
    `  setsid bash -c ${shellQuote(startCommand)} >"$LOG_FILE" 2>&1 </dev/null &`,
    "else",
    "  set -m",
    `  bash -c ${shellQuote(startCommand)} >"$LOG_FILE" 2>&1 </dev/null &`,
    "fi",
    "SVC_PID=$!",
    `DEADLINE=$(( $(now_ms) + ${timeoutSec * 1000} ))`,
    "while [ $(now_ms) -le $DEADLINE ]; do",
    '  if ! kill -0 "$SVC_PID" 2>/dev/null; then',
    "    EARLY_EXIT=1",
    '    wait "$SVC_PID" 2>/dev/null',
    "    EARLY_CODE=$?",
    "    break",
    "  fi",
    "  PROBE_ATTEMPTS=$((PROBE_ATTEMPTS + 1))",
    "  if probe_once; then",
    "    PROBE_OK=1",
    '    PROBE_DETAIL="$DETAIL"',
    "    break",
    "  fi",
    '  PROBE_DETAIL="$DETAIL"',
    `  sleep ${sleepSec} 2>/dev/null || sleep 1`,
    "done",
    'if [ "$PROBE_OK" -eq 1 ] && [ "$EARLY_EXIT" -eq 0 ]; then',
    '  if ! kill -0 "$SVC_PID" 2>/dev/null; then',
    "    EARLY_EXIT=1",
    '    wait "$SVC_PID" 2>/dev/null',
    "    EARLY_CODE=$?",
    "  else",
    "    if smoke_once; then",
    "      SMOKE_OK=1",
    '      SMOKE_DETAIL="smoke $DETAIL"',
    "    else",
    '      SMOKE_DETAIL="smoke failed ($DETAIL)"',
    "    fi",
    "  fi",
    "fi",
    "teardown_svc",
    'if [ -n "$SVC_PID" ]; then',
    '  if kill -0 "$SVC_PID" 2>/dev/null; then ORPHANS="service:$SVC_PID"; fi',
    "  if command -v ps >/dev/null 2>&1; then",
    '    PG_LEFT=$(ps -o pid= -g "$SVC_PID" 2>/dev/null | tr -s " \\n" " " | xargs echo)',
    '    for _p in $PG_LEFT; do',
    '      if [ "$_p" != "$$" ] && [ "$_p" != "$PPID" ] && kill -0 "$_p" 2>/dev/null; then',
    '        ORPHANS="${ORPHANS:+$ORPHANS,}pgid:$_p"',
    "      fi",
    "    done",
    "  fi",
    "fi",
    'SVC_PID=""',
    `echo ${shellQuote(BOOT_SMOKE_BEGIN)}`,
    'echo "EARLY_EXIT=$EARLY_EXIT"',
    'echo "EARLY_CODE=$EARLY_CODE"',
    'echo "PROBE_OK=$PROBE_OK"',
    'echo "PROBE_ATTEMPTS=$PROBE_ATTEMPTS"',
    'printf "PROBE_DETAIL=%s\\n" "$(printf "%s" "$PROBE_DETAIL" | tr "\\r\\n" "  ")"',
    'echo "SMOKE_OK=$SMOKE_OK"',
    'printf "SMOKE_DETAIL=%s\\n" "$(printf "%s" "$SMOKE_DETAIL" | tr "\\r\\n" "  ")"',
    'echo "ORPHANS=$ORPHANS"',
    `echo ${shellQuote(BOOT_SMOKE_LOG)}`,
    'tail -c 1000 "$LOG_FILE" 2>/dev/null || true',
    'echo ""',
    `echo ${shellQuote(BOOT_SMOKE_END)}`,
  ].join("\n");
}

interface ParsedBootSmoke {
  earlyExit: boolean;
  earlyExitCode: number | null;
  probeOk: boolean;
  probeAttempts: number;
  probeDetail: string;
  smokeOk: boolean;
  smokeDetail: string;
  orphans: string[];
  bootLogTail: string;
}

function parseBootSmokeOutput(output: string): ParsedBootSmoke | null {
  const bIdx = output.lastIndexOf(BOOT_SMOKE_BEGIN);
  const lIdx = output.lastIndexOf(BOOT_SMOKE_LOG);
  const eIdx = output.lastIndexOf(BOOT_SMOKE_END);
  if (bIdx === -1 || lIdx === -1 || eIdx === -1 || !(bIdx < lIdx && lIdx < eIdx)) return null;
  const metaBlock = output.slice(bIdx + BOOT_SMOKE_BEGIN.length, lIdx);
  const logBlock = output.slice(lIdx + BOOT_SMOKE_LOG.length, eIdx).trim();
  const fields: Record<string, string> = {};
  for (const line of metaBlock.split(/\r?\n/)) {
    const eq = line.indexOf("=");
    if (eq > 0) fields[line.slice(0, eq).trim()] = line.slice(eq + 1).trim();
  }
  const earlyExitCodeRaw = fields.EARLY_CODE ?? "";
  return {
    earlyExit: fields.EARLY_EXIT === "1",
    earlyExitCode: earlyExitCodeRaw !== "" && Number.isFinite(Number(earlyExitCodeRaw)) ? Number(earlyExitCodeRaw) : null,
    probeOk: fields.PROBE_OK === "1",
    probeAttempts: Number(fields.PROBE_ATTEMPTS ?? 0) || 0,
    probeDetail: fields.PROBE_DETAIL || "probe did not run",
    smokeOk: fields.SMOKE_OK === "1",
    smokeDetail: fields.SMOKE_DETAIL || "not run",
    orphans: (fields.ORPHANS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    bootLogTail: logBlock.slice(-1000),
  };
}

export async function checkBootSmoke(input: BootSmokeInput): Promise<ServiceCheckReport> {
  const gate = checkArchetypeApplicability("service.boot_smoke", input.classification, Boolean(input.policy.readinessProbe));
  if (gate) return gate;

  if (!input.networkOff) {
    return {
      checkId: "service.boot_smoke",
      component: input.classification.component,
      outcome: "blocked",
      blockedReason: "network_not_cut",
      summary: "service.boot_smoke must execute strictly offline with public network cut",
      details: { networkOff: false },
    };
  }

  if (!input.startCommand) {
    return {
      checkId: "service.boot_smoke",
      component: input.classification.component,
      outcome: "not_met",
      summary: `${input.classification.component} has no start command declared to boot the service offline`,
      details: { booted: false, probePassed: false, smokePassed: false, zeroOrphans: true },
    };
  }

  const probe = input.probe ?? input.policy.readinessProbe ?? null;
  if (!probe) {
    return {
      checkId: "service.boot_smoke",
      component: input.classification.component,
      outcome: "not_met",
      summary: `${input.classification.component} has no readiness probe declared (set components.${input.classification.component}.readinessProbe in .agent-readiness/policy.json)`,
      details: { booted: false, probePassed: false, smokePassed: false, zeroOrphans: true },
    };
  }

  const normalizeHttpUrl = (raw: string): string => {
    try {
      const u = new URL(raw.trim());
      const host = u.hostname.toLowerCase() === "localhost" || u.hostname === "[::1]" ? "127.0.0.1" : u.hostname.toLowerCase();
      const port = u.port || (u.protocol === "https:" ? "443" : "80");
      const path = (u.pathname || "/").replace(/\/+$/, "") || "/";
      return `${u.protocol}//${host}:${port}${path}${u.search}`;
    } catch {
      return raw.trim().replace(/\/+$/, "").toLowerCase();
    }
  };
  const smokeFallbackToReadiness =
    "url" in probe &&
    (!input.smoke ||
      (input.smoke.kind === "http" &&
        typeof input.smoke.url === "string" &&
        (!input.smoke.method || input.smoke.method.toUpperCase() === "GET") &&
        normalizeHttpUrl(input.smoke.url) === normalizeHttpUrl(probe.url)));
  const fallbackWarning =
    smokeFallbackToReadiness && "url" in probe
      ? `smoke check reused the readiness probe URL (${probe.url}) rather than a separate smoke path; verify a real user or API journey offline (for example via a verify-<app> skill or unified driver CLI)`
      : null;
  const smoke: SmokeRequestSpec | null =
    input.smoke ?? ("url" in probe ? { kind: "http", url: probe.url, expectedStatus: probe.expectedStatus ?? 200 } : null);
  if (!smoke) {
    return {
      checkId: "service.boot_smoke",
      component: input.classification.component,
      outcome: "not_met",
      summary: `${input.classification.component} has no end-to-end smoke request or smoke script configured`,
      details: { booted: false, probePassed: false, smokePassed: false, zeroOrphans: true },
    };
  }

  const t0 = Date.now();

  // Sandboxed Executor mode (Docker --internal container or disposable VM with unshare -rn + scrubbedEnv):
  // runs service start, readiness probe, smoke check, and teardown inside the isolated executor.
  if (input.exec && !input.probeFn && !input.smokeFn) {
    const script = buildBootSmokeScript(input.startCommand, probe, smoke);
    const timeoutSec = Math.max(30, Math.round((probe.timeoutSec ?? 30) + 75));
    const out = await input.exec(script, input.execCwd ?? ".", timeoutSec, input.env ? { env: input.env } : undefined);
    const durationMs = Date.now() - t0;
    const parsed = parseBootSmokeOutput(out.output);
    const extraOrphans = input.extraOrphans ? input.extraOrphans() : [];
    const orphans = [...new Set([...(parsed?.orphans ?? []), ...extraOrphans])];

    if (out.timedOut || !parsed) {
      return {
        checkId: "service.boot_smoke",
        component: input.classification.component,
        outcome: "not_met",
        summary: out.timedOut
          ? `service boot & smoke timed out after ${timeoutSec}s inside isolated executor`
          : `service boot & smoke runner exited abnormally (exit ${out.exitCode ?? "unknown"})`,
        details: {
          booted: false,
          earlyExitCode: out.exitCode,
          probePassed: false,
          probeDetail: out.timedOut ? "timed out" : "runner exited abnormally",
          probeAttempts: 0,
          smokePassed: false,
          smokeDetail: "not run",
          zeroOrphans: orphans.length === 0,
          orphans,
          durationMs,
          bootLogTail: out.output.slice(-1000),
        },
      };
    }

    const details = {
      booted: !parsed.earlyExit || parsed.probeOk,
      earlyExitCode: parsed.earlyExitCode,
      probePassed: parsed.probeOk,
      probeDetail: parsed.probeDetail,
      probeAttempts: parsed.probeAttempts,
      smokePassed: parsed.smokeOk,
      smokeDetail: parsed.smokeDetail,
      smokeFallbackToReadiness,
      ...(fallbackWarning ? { warning: fallbackWarning } : {}),
      zeroOrphans: orphans.length === 0,
      orphans,
      durationMs,
      bootLogTail: parsed.bootLogTail,
    };

    if (!parsed.probeOk) {
      return {
        checkId: "service.boot_smoke",
        component: input.classification.component,
        outcome: "not_met",
        summary: parsed.earlyExit
          ? `service exited early (code ${parsed.earlyExitCode}) before readiness probe passed`
          : `service failed readiness probe: ${parsed.probeDetail}`,
        details,
      };
    }
    if (!parsed.smokeOk) {
      return {
        checkId: "service.boot_smoke",
        component: input.classification.component,
        outcome: "not_met",
        summary: `service booted and passed readiness probe, but end-to-end smoke path failed: ${parsed.smokeDetail}`,
        details,
      };
    }
    if (orphans.length > 0) {
      return {
        checkId: "service.boot_smoke",
        component: input.classification.component,
        outcome: "not_met",
        summary: `service boot & smoke passed, but teardown left ${orphans.length} orphan(s): ${orphans.join(", ")}`,
        details,
      };
    }
    return {
      checkId: "service.boot_smoke",
      component: input.classification.component,
      outcome: "pass",
      summary: `booted offline, passed readiness probe (${parsed.probeDetail}), verified E2E smoke (${parsed.smokeDetail}), and tore down with zero orphans${fallbackWarning ? ` (warning: ${fallbackWarning})` : ""}`,
      details,
    };
  }

  // Direct loopback mode (unit tests or explicit host-loopback callers): NEVER forward raw host
  // process.env into untrusted repo code; always scrub env with a throwaway HOME.
  const runEnv = scrubbedEnv({ inheritEnv: false, extra: input.env ?? {} });
  const child = spawn("bash", ["-c", input.startCommand], {
    cwd: input.cwd,
    env: runEnv,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const tracked: TrackedProcess[] = child.pid ? [{ pid: child.pid, pgid: child.pid, label: `service:${input.classification.component}` }] : [];
  let exitedEarly = false;
  let earlyExitCode: number | null = null;
  let bootLog = "";
  child.stdout?.on("data", (d: Buffer) => {
    if (bootLog.length < 4096) bootLog += d.toString("utf8");
  });
  child.stderr?.on("data", (d: Buffer) => {
    if (bootLog.length < 4096) bootLog += d.toString("utf8");
  });
  child.once("exit", (code) => {
    exitedEarly = true;
    earlyExitCode = code;
  });

  const teardown = () => {
    for (const proc of tracked) killProcessTree(proc.pid, 1500, proc.pgid);
  };
  const drop = onTeardown(teardown);

  let probeResult = { ok: false, detail: "not run", attempts: 0 };
  let smokeResult = { ok: false, detail: "not run" };
  let orphanReport: ZeroOrphanReport = { clean: true, orphans: [] };

  try {
    probeResult = await waitForReadiness(probe, input.cwd, runEnv, input.probeFn);
    if (probeResult.ok && !exitedEarly) {
      smokeResult = input.smokeFn ? await input.smokeFn(smoke) : await runSmokeRequest(smoke, input.cwd, runEnv);
    }
  } finally {
    drop();
    teardown();
    if (!exitedEarly) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 200);
        child.once("exit", () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    orphanReport = verifyZeroOrphans(tracked, input.extraOrphans);
    disposeHome(runEnv);
  }

  const durationMs = Date.now() - t0;
  const details = {
    booted: !exitedEarly || probeResult.ok,
    earlyExitCode,
    probePassed: probeResult.ok,
    probeDetail: probeResult.detail,
    probeAttempts: probeResult.attempts,
    smokePassed: smokeResult.ok,
    smokeDetail: smokeResult.detail,
    smokeFallbackToReadiness,
    ...(fallbackWarning ? { warning: fallbackWarning } : {}),
    zeroOrphans: orphanReport.clean,
    orphans: orphanReport.orphans,
    durationMs,
    bootLogTail: bootLog.slice(-1000),
  };

  if (!probeResult.ok) {
    return {
      checkId: "service.boot_smoke",
      component: input.classification.component,
      outcome: "not_met",
      summary: exitedEarly
        ? `service exited early (code ${earlyExitCode}) before readiness probe passed`
        : `service failed readiness probe: ${probeResult.detail}`,
      details,
    };
  }
  if (!smokeResult.ok) {
    return {
      checkId: "service.boot_smoke",
      component: input.classification.component,
      outcome: "not_met",
      summary: `service booted and passed readiness probe, but end-to-end smoke path failed: ${smokeResult.detail}`,
      details,
    };
  }
  if (!orphanReport.clean) {
    return {
      checkId: "service.boot_smoke",
      component: input.classification.component,
      outcome: "not_met",
      summary: `service boot & smoke passed, but teardown left ${orphanReport.orphans.length} orphan(s): ${orphanReport.orphans.join(", ")}`,
      details,
    };
  }

  return {
    checkId: "service.boot_smoke",
    component: input.classification.component,
    outcome: "pass",
    summary: `booted offline, passed readiness probe (${probeResult.detail}), verified E2E smoke (${smokeResult.detail}), and tore down with zero orphans${fallbackWarning ? ` (warning: ${fallbackWarning})` : ""}`,
    details,
  };
}

// ---------------------------------------------------------------------------
// 4. service.migrations_and_contracts: DB migrations from empty DB + check-only spec validation & drift
// ---------------------------------------------------------------------------

export type SpecKind = "openapi" | "protobuf" | "graphql" | "json_schema";

export interface DiscoveredSpec {
  path: string;
  kind: SpecKind;
}

export interface SpecValidationResult {
  path: string;
  kind: SpecKind;
  ok: boolean;
  errors: string[];
  version?: string | null;
}

export function classifySpecFile(relPath: string): SpecKind | null {
  if (/(^|\/)(?:openapi|swagger)(?:[._-][\w.-]+)?\.(?:ya?ml|json)$/i.test(relPath)) return "openapi";
  if (/\.proto$/i.test(relPath)) return "protobuf";
  if (/\.(?:graphql|gql)$/i.test(relPath)) return "graphql";
  if (/\.schema\.json$/i.test(relPath)) return "json_schema";
  return null;
}

const WORKER_ONLY_DEP = /\((?:bullmq|agenda|@temporalio\/worker|celery|dramatiq)\)/i;
const HTTP_API_SERVICE_SIGNAL =
  /(?:runtime server dependency|Python server dependency|Go server dependency|Go HTTP\/gRPC server listener|Rust server crate|JVM server dependency|\.NET web\/service SDK|PHP web framework|Ruby web framework|policy readinessProbe|exposes a port)/i;
const WORKER_ONLY_COMPONENT = /(?:^|\/)(?:workers?|jobs?|cron|schedulers?|consumers?|queues?)$/i;

export function isHttpApiService(classification: { archetype: ArchetypeClassification["archetype"]; component: string; path?: string; signals?: readonly string[] }): boolean {
  if (classification.archetype !== "service") return false;
  const signals = classification.signals ?? [];
  if (signals.some((s) => HTTP_API_SERVICE_SIGNAL.test(s) && !WORKER_ONLY_DEP.test(s))) return true;
  if (signals.length === 0) {
    return !WORKER_ONLY_COMPONENT.test(classification.component) && !WORKER_ONLY_COMPONENT.test(classification.path ?? "");
  }
  return false;
}

function rootSpecMatchesComponent(specPath: string, compPath: string): boolean {
  const token = basename(compPath).toLowerCase();
  if (!token || token === ".") return false;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[/_.-])${escaped}(?:[/_.-]|$)`, "i").test(specPath);
}

export interface RootApiSpecContext {
  allowRootFallback?: boolean;
  otherComponentPaths?: readonly string[];
  siblingHttpServicePaths?: readonly string[];
}

const SHARED_ROOT_SPEC_PATH = /^(?:[^/]+|(?:docs?|api|apis|spec|specs|openapi|contracts|schemas|swagger)\/.+)$/i;

export function discoverApiSpecs(files: string[], compPath: string, opts: RootApiSpecContext = {}): DiscoveredSpec[] {
  const own = structuralArtifacts(files, compPath).apiSpecs;
  let paths = own;
  if (paths.length === 0 && compPath !== "." && opts.allowRootFallback) {
    const others = (opts.otherComponentPaths ?? []).filter((p) => p !== compPath);
    if (!others.includes(".")) {
      // Only consider specs at the repo root, inside shared top-level spec directories, or
      // explicitly named after this component so unrelated sibling folders never leak into scope.
      const rootSpecs = structuralArtifacts(files, ".", [compPath, ...others]).apiSpecs.filter(
        (rel) => SHARED_ROOT_SPEC_PATH.test(rel) || rootSpecMatchesComponent(rel, compPath),
      );
      const otherHttpWithoutOwnSpec = (opts.siblingHttpServicePaths ?? []).filter(
        (p) => p !== compPath && p !== "." && structuralArtifacts(files, p, [compPath, ...others].filter((x) => x !== p)).apiSpecs.length === 0,
      );
      paths = otherHttpWithoutOwnSpec.length === 0 ? rootSpecs : rootSpecs.filter((rel) => rootSpecMatchesComponent(rel, compPath));
    }
  }
  const out: DiscoveredSpec[] = [];
  for (const rel of paths) {
    const kind = classifySpecFile(rel);
    if (kind) out.push({ path: rel, kind });
  }
  return out;
}

// Zero-dep check-only structural validators for OpenAPI, Protobuf, GraphQL, and JSON Schema.
export function validateApiSpecText(path: string, kind: SpecKind, text: string): SpecValidationResult {
  const errors: string[] = [];
  let version: string | null = null;
  const trimmed = text.trim();
  if (!trimmed) {
    return { path, kind, ok: false, errors: ["spec file is empty"], version: null };
  }

  switch (kind) {
    case "openapi": {
      if (path.toLowerCase().endsWith(".json")) {
        try {
          const doc = JSON.parse(trimmed) as Record<string, unknown>;
          const specVer = typeof doc.openapi === "string" ? doc.openapi : typeof doc.swagger === "string" ? doc.swagger : null;
          if (!specVer) errors.push('missing top-level "openapi" or "swagger" version field');
          const info = doc.info as Record<string, unknown> | undefined;
          if (!info || typeof info !== "object" || typeof info.title !== "string" || typeof info.version !== "string") {
            errors.push('missing required "info.title" or "info.version"');
          } else {
            version = info.version;
          }
          if (!doc.paths || typeof doc.paths !== "object") errors.push('missing top-level "paths" object');
        } catch (e) {
          errors.push(`invalid JSON: ${(e as Error).message}`);
        }
      } else {
        if (!/^(?:openapi|swagger)\s*:\s*["']?[23]\.\d+/m.test(trimmed)) {
          errors.push('missing top-level "openapi: 3.x" or "swagger: 2.0" declaration');
        }
        if (!/^info\s*:/m.test(trimmed)) errors.push('missing top-level "info:" section');
        const verMatch = trimmed.match(/^\s+version\s*:\s*["']?([^\s"'#]+)/m);
        if (!verMatch) errors.push('missing "info.version" field');
        else version = verMatch[1];
        if (!/^paths\s*:/m.test(trimmed)) errors.push('missing top-level "paths:" section');
      }
      break;
    }
    case "protobuf": {
      const syn = trimmed.match(/^\s*syntax\s*=\s*"(proto2|proto3)"\s*;/m);
      const ed = trimmed.match(/^\s*edition\s*=\s*"([^"]+)"\s*;/m);
      if (!syn && !ed) errors.push('missing protobuf syntax ("proto2"/"proto3") or edition declaration');
      const pkg = trimmed.match(/^\s*package\s+([\w.]+)\s*;/m);
      if (pkg) version = pkg[1];
      const opens = (trimmed.match(/\{/g) ?? []).length;
      const closes = (trimmed.match(/\}/g) ?? []).length;
      if (opens !== closes) errors.push(`unbalanced braces (${opens} "{" vs ${closes} "}")`);
      if (!/\b(?:message|service|enum|extend)\s+[A-Za-z_.][\w.]*\s*\{/.test(trimmed)) {
        errors.push("no message, service, enum, or extend definition found");
      }
      break;
    }
    case "graphql": {
      const opens = (trimmed.match(/\{/g) ?? []).length;
      const closes = (trimmed.match(/\}/g) ?? []).length;
      if (opens !== closes) errors.push(`unbalanced braces (${opens} "{" vs ${closes} "}")`);
      if (!/\b(?:type|interface|input|enum|union|scalar|schema)\s+[A-Za-z_]\w*/.test(trimmed)) {
        errors.push("no GraphQL type or schema definition found");
      }
      break;
    }
    case "json_schema": {
      try {
        const doc = JSON.parse(trimmed) as Record<string, unknown>;
        if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
          errors.push("JSON Schema root must be an object");
        } else {
          if (typeof doc.$schema !== "string" && typeof doc.type !== "string" && !doc.properties && !doc.$defs && !doc.definitions) {
            errors.push('JSON Schema missing "$schema", "type", or "properties"');
          }
          if (typeof doc.$id === "string") version = doc.$id;
          else if (typeof doc.version === "string") version = doc.version;
        }
      } catch (e) {
        errors.push(`invalid JSON: ${(e as Error).message}`);
      }
      break;
    }
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }

  return { path, kind, ok: errors.length === 0, errors, version };
}

const CANONICAL_MIGRATION_SCRIPT = /^(?:db:migrate|migrate[:_-](?:db|deploy|up|latest|run|apply)|migrations[:_-](?:db|deploy|up|latest|run|apply)|(?:prisma|drizzle|knex|typeorm|sequelize|kysely|mikro-orm):migrate)$/i;
const DB_NAMESPACE_MIGRATION_SCRIPT = /^(?:db|prisma|drizzle|knex|typeorm|sequelize|kysely|mikro-orm):/i;
const MIGRATION_TOKEN = /(?:^|[:_-])migrat(?:e|ions?)(?:$|[:_-])/i;
const NON_APPLY_MIGRATION_SCRIPT = /(?:^|[:_-])(?:create|new|make|gen|generate|dev|down|rollback|revert|undo|reset|drop|status|diff|check|lint|test|seed|format|init|squash|dry|combine|concat|merge|bundle|export|dump|print|list|verify)(?:$|[:_-])/i;
const NON_DB_MIGRATION_SCRIPT_NAME = /(?:^|[:_-])(?:media|assets?|content|images?|imgs?|photos?|videos?|files?|blobs?|s3|cdn|static|i18n|locales?|translations?|docs?|posts?|pages?|themes?|styles?|css|icons?|fonts?|config|settings?|state|flags?|routes?|urls?|links?|cache|logs?|analytics|metrics|v\d+[-_]to[-_]v\d+|[a-z0-9]+-to-[a-z0-9]+)(?:$|[:_-])/i;
const NON_DB_MIGRATION_BODY = /\b(?:ng\s+update|nx\s+migrate|svelte-migrate|jscodeshift|codemod|next\s+codemod|@next\/codemod|@angular\/cli|migrate-only)\b/i;
const CUSTOM_MIGRATION_SCRIPT_NAME = /^(?:migrate|migrations?|migrate[:_-](?:prod|production|staging|stage|local|ci|all|sql))$/i;
const CUSTOM_DB_MIGRATION_BODY = /(?:^|[\s/'"`])(?:(?:db|database|sql|migrations?|prisma|drizzle|knex)\/[^\s'"]*(?:migrat|up|apply)|(?:scripts?|tools?|bin)\/[^\s'"]*migrat[^\s'"]*\.(?:[cm]?[jt]s|py|rb|sh))\b/i;
const KNOWN_DB_MIGRATION_TOOL = /\b(?:prisma|drizzle-kit|knex|typeorm|sequelize(?:-cli)?|kysely|mikro-orm|dbmate|goose|atlas|alembic|flyway|liquibase|sqlx|umzug|node-pg-migrate|graphile-migrate|slonik|supabase\s+db|rails\s+db:migrate|manage\.py\s+migrate)\b/i;
const MIGRATION_DIR_CANDIDATES = ["migrations", "db/migrations", "prisma/migrations", "supabase/migrations", "src/migrations", "sql/migrations", "database/migrations", "alembic/versions"];
const MIGRATION_FILE_EXT = /\.(?:sql|[cm]?[jt]s|py|rb)$/i;
const ROOT_MIGRATION_FILE = /^(?:supabase\/migrations|migrations|prisma\/migrations|db\/migrations)\/.+\.(?:sql|[cm]?[jt]s|py|rb)$/i;
const DB_SIGNAL = /\b(?:prisma|drizzle|typeorm|sequelize|knex|alembic|sqlalchemy|django|activerecord|supabase|postgres|postgresql|mysql|sqlite|mariadb|mongo|mongodb|sqlx|diesel|gorm)\b/i;

export interface RootMigrationContext {
  allowRootFallback?: boolean;
  otherComponentPaths?: readonly string[];
  hasMigrationCommand?: boolean;
  siblingHasMigrationCommand?: boolean;
}

export function hasDatabaseSignals(classification: ArchetypeClassification, migrationCommand?: string | null): boolean {
  return (
    classification.backingStores.length > 0 ||
    Boolean(migrationCommand) ||
    classification.signals.some((s) => DB_SIGNAL.test(s))
  );
}

export function hasRootMigratingSibling(
  files: string[],
  components: readonly { id: string; path: string }[],
  compId: string,
  migrationCommandByComp: ReadonlyMap<string, string | null>,
  tree?: string,
): boolean {
  return components.some((c) => {
    if (c.id === compId || c.path === ".") return false;
    if (!migrationCommandByComp.get(c.id)) return false;
    const nestedOthers = components.filter((x) => x.id !== c.id).map((x) => x.path);
    return structuralArtifacts(files, c.path, nestedOthers, [], tree).migrations.length === 0;
  });
}

export function componentMigrationFiles(files: string[], compPath: string, opts: RootMigrationContext = {}): string[] {
  const own = structuralArtifacts(files, compPath).migrations;
  if (own.length > 0 || compPath === ".") return own;
  if (!opts.allowRootFallback) return [];
  if (!opts.hasMigrationCommand && opts.siblingHasMigrationCommand) return [];
  const others = (opts.otherComponentPaths ?? []).filter((p) => p !== compPath);
  return files.filter((f) => ROOT_MIGRATION_FILE.test(f) && !others.some((p) => p === "." || f.startsWith(`${p}/`)));
}

type JsPackageManager = "npm" | "pnpm" | "yarn" | "bun";

function isJsPackageManager(pm: PackageManager | null | undefined): pm is JsPackageManager {
  return pm === "npm" || pm === "pnpm" || pm === "yarn" || pm === "bun";
}

function resolveMigrationJsPm(tree: string, compPath: string, explicitPm?: PackageManager | null): JsPackageManager {
  if (isJsPackageManager(explicitPm)) return explicitPm;
  const dir = compPath === "." ? tree : join(tree, compPath);
  const fromDir = detectPackageManager(dir);
  const dirHasOwnLock =
    exists(join(dir, "package-lock.json")) ||
    exists(join(dir, "pnpm-lock.yaml")) ||
    exists(join(dir, "yarn.lock")) ||
    exists(join(dir, "bun.lock")) ||
    exists(join(dir, "bun.lockb"));
  if (fromDir === "pnpm" || fromDir === "yarn" || fromDir === "bun") return fromDir;
  if (dirHasOwnLock && isJsPackageManager(fromDir)) return fromDir;
  if (compPath !== ".") {
    const fromRoot = detectPackageManager(tree);
    if (isJsPackageManager(fromRoot)) return fromRoot;
  }
  return isJsPackageManager(fromDir) ? fromDir : "npm";
}

function runJsMigrationScript(pm: JsPackageManager, script: string): string {
  switch (pm) {
    case "pnpm":
      return `corepack pnpm run ${script}`;
    case "yarn":
      return `corepack yarn run ${script}`;
    case "bun":
      return `bun run ${script}`;
    case "npm":
      return `npm run ${script}`;
    default: {
      const _exhaustive: never = pm;
      return _exhaustive;
    }
  }
}

function execJsMigrationTool(pm: JsPackageManager, toolCmd: string): string {
  switch (pm) {
    case "pnpm":
      return `corepack pnpm exec ${toolCmd}`;
    case "yarn":
      return `corepack yarn exec ${toolCmd}`;
    case "bun":
      return `bunx ${toolCmd}`;
    case "npm":
      return `npx ${toolCmd}`;
    default: {
      const _exhaustive: never = pm;
      return _exhaustive;
    }
  }
}

function dirHasMigrationFiles(dir: string): boolean {
  for (const rel of MIGRATION_DIR_CANDIDATES) {
    const full = join(dir, rel);
    if (!exists(full)) continue;
    try {
      const entries = readdirSync(full, { withFileTypes: true });
      for (const e of entries) {
        if (e.isFile() && MIGRATION_FILE_EXT.test(e.name)) return true;
        if (e.isDirectory()) {
          const sub = readdirSync(join(full, e.name));
          if (sub.some((f) => MIGRATION_FILE_EXT.test(f))) return true;
        }
      }
    } catch {
      // Ignore unreadable directories.
    }
  }
  return false;
}

export function detectMigrationCommand(
  tree: string,
  compPath: string,
  scripts: Record<string, string> = {},
  packageManager?: PackageManager | null,
  opts: { hasMigrationFiles?: boolean } = {},
): string | null {
  const dir = compPath === "." ? tree : join(tree, compPath);
  const hasFiles = opts.hasMigrationFiles ?? dirHasMigrationFiles(dir);
  const names = Object.keys(scripts);
  const isNonDb = (name: string) => {
    const body = scripts[name] ?? "";
    return NON_DB_MIGRATION_SCRIPT_NAME.test(name) || NON_DB_MIGRATION_BODY.test(body);
  };
  const migScript =
    names.find((k) => CANONICAL_MIGRATION_SCRIPT.test(k) && !isNonDb(k)) ??
    names.find((k) => DB_NAMESPACE_MIGRATION_SCRIPT.test(k) && MIGRATION_TOKEN.test(k) && !NON_APPLY_MIGRATION_SCRIPT.test(k) && !isNonDb(k)) ??
    names.find((k) => !NON_APPLY_MIGRATION_SCRIPT.test(k) && !isNonDb(k) && CUSTOM_MIGRATION_SCRIPT_NAME.test(k) && (KNOWN_DB_MIGRATION_TOOL.test(scripts[k] ?? "") || CUSTOM_DB_MIGRATION_BODY.test(scripts[k] ?? "") || hasFiles));
  const jsPm = resolveMigrationJsPm(tree, compPath, packageManager);
  if (migScript) return runJsMigrationScript(jsPm, migScript);
  if (exists(join(dir, "prisma", "schema.prisma"))) return execJsMigrationTool(jsPm, "prisma migrate deploy");
  if (exists(join(dir, "alembic.ini"))) return "alembic upgrade head";
  if (exists(join(dir, "knexfile.js")) || exists(join(dir, "knexfile.ts"))) return execJsMigrationTool(jsPm, "knex migrate:latest");
  if (exists(join(dir, "manage.py"))) return "python3 manage.py migrate --noinput";
  if (exists(join(dir, "bin", "rails"))) return "bundle exec rails db:migrate";
  if (exists(join(dir, "artisan"))) return "php artisan migrate --force";
  return null;
}

export interface MigrationsAndContractsInput {
  classification: ArchetypeClassification;
  tree: string;
  files: string[];
  migrationCommand?: string | null;
  otherComponentPaths?: readonly string[];
  siblingHasMigrationCommand?: boolean;
  siblingHttpServicePaths?: readonly string[];
  resetEmptyDb?: () => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  runMigration?: (cmd: string) => Promise<RunOutcome>;
  checkDrift?: () => Promise<{ clean: boolean; changedFiles: string[] }> | { clean: boolean; changedFiles: string[] };
}

export async function checkMigrationsAndContracts(input: MigrationsAndContractsInput): Promise<ServiceCheckReport> {
  const gate = checkArchetypeApplicability("service.migrations_and_contracts", input.classification);
  if (gate) return gate;

  const compPath = input.classification.path ?? ".";
  const allowRootFallback = hasDatabaseSignals(input.classification, input.migrationCommand);
  const migrations = componentMigrationFiles(input.files, compPath, {
    allowRootFallback,
    otherComponentPaths: input.otherComponentPaths,
    hasMigrationCommand: Boolean(input.migrationCommand),
    siblingHasMigrationCommand: input.siblingHasMigrationCommand,
  });
  const specs = discoverApiSpecs(input.files, compPath, {
    allowRootFallback: isHttpApiService(input.classification),
    otherComponentPaths: input.otherComponentPaths,
    siblingHttpServicePaths: input.siblingHttpServicePaths,
  });
  const hasMigrations = migrations.length > 0 || Boolean(input.migrationCommand);

  let migrationOk = true;
  let ranMigration = false;
  let migrationDetail = "no database migrations declared";
  if (hasMigrations) {
    if (!input.migrationCommand || !input.runMigration) {
      migrationOk = false;
      migrationDetail = `found migration files (${migrations[0] ?? "migrations"}) but no migration command or runner configured`;
    } else {
      if (input.resetEmptyDb) {
        const reset = await input.resetEmptyDb();
        if (!reset.ok) {
          return {
            checkId: "service.migrations_and_contracts",
            component: input.classification.component,
            outcome: "not_met",
            summary: `failed to reset emulated database to empty state before migrations: ${reset.error ?? "unknown error"}`,
            details: { migrationOk: false, ranMigration: false, specResults: [] },
          };
        }
      }
      ranMigration = true;
      const out = await input.runMigration(input.migrationCommand);
      migrationOk = out.exitCode === 0 && !out.timedOut;
      migrationDetail = migrationOk
        ? `migrations applied cleanly from empty DB via \`${input.migrationCommand}\``
        : `migration command \`${input.migrationCommand}\` failed (exit ${out.exitCode ?? "timeout"})`;
    }
  }

  const specResults: SpecValidationResult[] = [];
  for (const spec of specs) {
    const full = join(input.tree, spec.path);
    if (!exists(full)) continue;
    specResults.push(validateApiSpecText(spec.path, spec.kind, readText(full)));
  }
  const invalidSpecs = specResults.filter((s) => !s.ok);

  let driftClean = true;
  let changedFiles: string[] = [];
  if (input.checkDrift) {
    const drift = await input.checkDrift();
    driftClean = drift.clean;
    changedFiles = drift.changedFiles;
  }

  const details = {
    hasMigrations,
    ranMigration,
    migrationOk,
    migrationDetail,
    specsChecked: specResults.length,
    specResults,
    driftClean,
    changedFiles,
  };

  if (!migrationOk) {
    return {
      checkId: "service.migrations_and_contracts",
      component: input.classification.component,
      outcome: "not_met",
      summary: migrationDetail,
      details,
    };
  }
  if (invalidSpecs.length > 0) {
    const first = invalidSpecs[0];
    return {
      checkId: "service.migrations_and_contracts",
      component: input.classification.component,
      outcome: "not_met",
      summary: `API spec validation failed in ${first.path}: ${first.errors.join("; ")}`,
      details,
    };
  }
  if (!driftClean) {
    return {
      checkId: "service.migrations_and_contracts",
      component: input.classification.component,
      outcome: "not_met",
      summary: `contract/schema drift detected after check-only validation (${changedFiles.slice(0, 5).join(", ")})`,
      details,
    };
  }

  const parts: string[] = [];
  if (hasMigrations) parts.push(migrationDetail);
  if (specResults.length > 0) parts.push(`${specResults.length} API spec(s) validated with zero drift`);
  if (parts.length === 0) parts.push("no database migrations or API specs declared");

  return {
    checkId: "service.migrations_and_contracts",
    component: input.classification.component,
    outcome: "pass",
    summary: parts.join("; "),
    details,
  };
}

// ---------------------------------------------------------------------------
// 5. L3 External-API Fidelity (D5=A Path A) & API Breaking-Change Diff Checks
// ---------------------------------------------------------------------------

export interface OpenApiParsed {
  version: string | null;
  paths: Map<string, Map<string, { requiredParams: Set<string>; requiredBodyFields: Set<string>; responseCodes: Set<string> }>>;
}

const HTTP_METHODS = new Set(["get", "post", "put", "patch", "delete", "options", "head"]);

function parseOpenApiLightweight(path: string, text: string): OpenApiParsed {
  const paths = new Map<string, Map<string, { requiredParams: Set<string>; requiredBodyFields: Set<string>; responseCodes: Set<string> }>>();
  let version: string | null = null;

  if (path.toLowerCase().endsWith(".json")) {
    try {
      const doc = JSON.parse(text) as {
        info?: { version?: string };
        paths?: Record<string, Record<string, { parameters?: { name?: string; required?: boolean }[]; requestBody?: { content?: Record<string, { schema?: { required?: string[] } }> }; responses?: Record<string, unknown> }>>;
      };
      version = doc.info?.version ?? null;
      for (const [route, ops] of Object.entries(doc.paths ?? {})) {
        if (!ops || typeof ops !== "object") continue;
        const opMap = new Map<string, { requiredParams: Set<string>; requiredBodyFields: Set<string>; responseCodes: Set<string> }>();
        for (const [method, op] of Object.entries(ops)) {
          const m = method.toLowerCase();
          if (!HTTP_METHODS.has(m) || !op || typeof op !== "object") continue;
          const requiredParams = new Set((op.parameters ?? []).filter((p) => p.required && p.name).map((p) => p.name!));
          const requiredBodyFields = new Set<string>();
          for (const media of Object.values(op.requestBody?.content ?? {})) {
            for (const reqField of media.schema?.required ?? []) requiredBodyFields.add(reqField);
          }
          const responseCodes = new Set(Object.keys(op.responses ?? {}));
          opMap.set(m, { requiredParams, requiredBodyFields, responseCodes });
        }
        paths.set(route, opMap);
      }
      return { version, paths };
    } catch {
      return { version: null, paths };
    }
  }

  // Lightweight YAML parser for OpenAPI 3.x/Swagger 2.0 paths, methods, required params/body, responses.
  const lines = text.split("\n");
  version = text.match(/^\s+version\s*:\s*["']?([^\s"'#]+)/m)?.[1] ?? null;
  let inPaths = false;
  let pathsIndent = -1;
  let currentPath: string | null = null;
  let pathIndent = -1;
  let currentMethod: string | null = null;
  let methodIndent = -1;
  let inRequiredList = false;
  let reqIndent = -1;
  let inResponses = false;
  let respIndent = -1;

  for (const raw of lines) {
    if (!raw.trim() || /^\s*#/.test(raw)) continue;
    const indent = raw.match(/^(\s*)/)?.[1].length ?? 0;
    const trimmed = raw.trim();

    if (/^paths\s*:\s*$/.test(trimmed)) {
      inPaths = true;
      pathsIndent = indent;
      currentPath = null;
      currentMethod = null;
      continue;
    }
    if (inPaths && indent <= pathsIndent) {
      inPaths = false;
      currentPath = null;
      currentMethod = null;
      continue;
    }
    if (!inPaths) continue;

    if (currentPath && indent <= pathIndent) {
      currentPath = null;
      currentMethod = null;
      inRequiredList = false;
      inResponses = false;
    }
    if (currentMethod && indent <= methodIndent) {
      currentMethod = null;
      inRequiredList = false;
      inResponses = false;
    }
    if (inRequiredList && indent <= reqIndent && !trimmed.startsWith("-")) inRequiredList = false;
    if (inResponses && indent <= respIndent) inResponses = false;

    if (!currentPath) {
      const m = trimmed.match(/^["']?(\/[^"':\s]*)["']?\s*:\s*$/);
      if (m) {
        currentPath = m[1];
        pathIndent = indent;
        paths.set(currentPath, new Map());
      }
      continue;
    }

    if (!currentMethod) {
      const m = trimmed.match(/^([a-z]+)\s*:\s*$/i);
      if (m && HTTP_METHODS.has(m[1].toLowerCase())) {
        currentMethod = m[1].toLowerCase();
        methodIndent = indent;
        paths.get(currentPath)!.set(currentMethod, {
          requiredParams: new Set(),
          requiredBodyFields: new Set(),
          responseCodes: new Set(),
        });
      }
      continue;
    }

    const op = paths.get(currentPath)!.get(currentMethod)!;
    if (/^required\s*:\s*\[([^\]]+)\]$/.test(trimmed)) {
      const items = trimmed
        .match(/^required\s*:\s*\[([^\]]+)\]$/)![1]
        .split(",")
        .map((s) => s.trim().replace(/^["']|["']$/g, ""))
        .filter(Boolean);
      for (const f of items) op.requiredBodyFields.add(f);
    } else if (/^required\s*:\s*$/.test(trimmed)) {
      inRequiredList = true;
      reqIndent = indent;
    } else if (inRequiredList && trimmed.startsWith("-")) {
      const f = trimmed.slice(1).trim().replace(/^["']|["']$/g, "");
      if (f) op.requiredBodyFields.add(f);
    } else if (/^responses\s*:\s*$/.test(trimmed)) {
      inResponses = true;
      respIndent = indent;
    } else if (inResponses) {
      const code = trimmed.match(/^["']?([1-5]\d\d|default)["']?\s*:/);
      if (code) op.responseCodes.add(code[1]);
    }
  }
  return { version, paths };
}

export interface BreakingChange {
  spec: string;
  kind: SpecKind;
  rule: string;
  detail: string;
}

export function diffOpenApiBreaking(specPath: string, baseText: string, headText: string): BreakingChange[] {
  const base = parseOpenApiLightweight(specPath, baseText);
  const head = parseOpenApiLightweight(specPath, headText);
  const changes: BreakingChange[] = [];

  for (const [route, baseOps] of base.paths) {
    const headOps = head.paths.get(route);
    if (!headOps) {
      changes.push({ spec: specPath, kind: "openapi", rule: "endpoint_removed", detail: `removed API path ${route}` });
      continue;
    }
    for (const [method, baseOp] of baseOps) {
      const headOp = headOps.get(method);
      if (!headOp) {
        changes.push({ spec: specPath, kind: "openapi", rule: "operation_removed", detail: `removed operation ${method.toUpperCase()} ${route}` });
        continue;
      }
      for (const param of headOp.requiredParams) {
        if (!baseOp.requiredParams.has(param)) {
          changes.push({ spec: specPath, kind: "openapi", rule: "required_param_added", detail: `added required parameter "${param}" on ${method.toUpperCase()} ${route}` });
        }
      }
      for (const field of headOp.requiredBodyFields) {
        if (!baseOp.requiredBodyFields.has(field)) {
          changes.push({ spec: specPath, kind: "openapi", rule: "required_field_added", detail: `added required request field "${field}" on ${method.toUpperCase()} ${route}` });
        }
      }
      for (const code of baseOp.responseCodes) {
        if (code.startsWith("2") && !headOp.responseCodes.has(code)) {
          changes.push({ spec: specPath, kind: "openapi", rule: "success_response_removed", detail: `removed ${code} response on ${method.toUpperCase()} ${route}` });
        }
      }
    }
  }
  return changes;
}

interface ProtoParsed {
  messages: Map<string, Map<string, { type: string; tag: number }>>;
  services: Map<string, Map<string, { req: string; res: string }>>;
}

function parseProtoLightweight(text: string): ProtoParsed {
  const clean = text.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
  const messages = new Map<string, Map<string, { type: string; tag: number }>>();
  const services = new Map<string, Map<string, { req: string; res: string }>>();

  for (const m of clean.matchAll(/\bmessage\s+([A-Za-z_]\w*)\s*\{([^}]*)\}/g)) {
    const fields = new Map<string, { type: string; tag: number }>();
    for (const f of m[2].matchAll(/\b(?:(?:repeated|optional|required)\s+)?([\w.<>,\s]+?)\s+([A-Za-z_]\w*)\s*=\s*(\d+)\s*(?:\[[^\]]*\])?\s*;/g)) {
      const type = f[1].trim().replace(/\s+/g, " ");
      if (type === "reserved" || type === "option") continue;
      fields.set(f[2], { type, tag: Number(f[3]) });
    }
    messages.set(m[1], fields);
  }

  for (const s of clean.matchAll(/\bservice\s+([A-Za-z_]\w*)\s*\{([^}]*)\}/g)) {
    const rpcs = new Map<string, { req: string; res: string }>();
    for (const r of s[2].matchAll(/\brpc\s+([A-Za-z_]\w*)\s*\(\s*(?:stream\s+)?([\w.]+)\s*\)\s*returns\s*\(\s*(?:stream\s+)?([\w.]+)\s*\)/g)) {
      rpcs.set(r[1], { req: r[2], res: r[3] });
    }
    services.set(s[1], rpcs);
  }
  return { messages, services };
}

export function diffProtobufBreaking(specPath: string, baseText: string, headText: string): BreakingChange[] {
  const base = parseProtoLightweight(baseText);
  const head = parseProtoLightweight(headText);
  const changes: BreakingChange[] = [];

  for (const [msgName, baseFields] of base.messages) {
    const headFields = head.messages.get(msgName);
    if (!headFields) {
      changes.push({ spec: specPath, kind: "protobuf", rule: "message_removed", detail: `removed protobuf message ${msgName}` });
      continue;
    }
    for (const [fieldName, baseField] of baseFields) {
      const headField = headFields.get(fieldName);
      if (!headField) {
        changes.push({ spec: specPath, kind: "protobuf", rule: "field_removed", detail: `removed field ${msgName}.${fieldName} (tag ${baseField.tag})` });
      } else {
        if (headField.tag !== baseField.tag) {
          changes.push({ spec: specPath, kind: "protobuf", rule: "field_tag_changed", detail: `changed wire tag of ${msgName}.${fieldName} from ${baseField.tag} to ${headField.tag}` });
        }
        if (headField.type !== baseField.type) {
          changes.push({ spec: specPath, kind: "protobuf", rule: "field_type_changed", detail: `changed type of ${msgName}.${fieldName} from ${baseField.type} to ${headField.type}` });
        }
      }
    }
  }

  for (const [svcName, baseRpcs] of base.services) {
    const headRpcs = head.services.get(svcName);
    if (!headRpcs) {
      changes.push({ spec: specPath, kind: "protobuf", rule: "service_removed", detail: `removed protobuf service ${svcName}` });
      continue;
    }
    for (const [rpcName, baseRpc] of baseRpcs) {
      const headRpc = headRpcs.get(rpcName);
      if (!headRpc) {
        changes.push({ spec: specPath, kind: "protobuf", rule: "rpc_removed", detail: `removed RPC ${svcName}.${rpcName}` });
      } else if (headRpc.req !== baseRpc.req || headRpc.res !== baseRpc.res) {
        changes.push({
          spec: specPath,
          kind: "protobuf",
          rule: "rpc_signature_changed",
          detail: `changed RPC ${svcName}.${rpcName} signature from (${baseRpc.req}) -> (${baseRpc.res}) to (${headRpc.req}) -> (${headRpc.res})`,
        });
      }
    }
  }
  return changes;
}

export function diffGraphqlBreaking(specPath: string, baseText: string, headText: string): BreakingChange[] {
  const parseTypes = (src: string): Map<string, Set<string>> => {
    const clean = src.replace(/#[^\n]*/g, "");
    const out = new Map<string, Set<string>>();
    for (const m of clean.matchAll(/\b(type|interface|input|enum)\s+([A-Za-z_]\w*)(?:\s+implements\s+[^{]+)?\s*\{([^}]*)\}/g)) {
      const kind = m[1];
      const fields = new Set<string>();
      if (kind === "enum") {
        for (const tok of m[3].matchAll(/\b([A-Za-z_]\w*)\b/g)) fields.add(tok[1]);
      } else {
        for (const f of m[3].matchAll(/\b([A-Za-z_]\w*)\s*(?:\([^)]*\))?\s*:/g)) fields.add(f[1]);
      }
      out.set(m[2], fields);
    }
    return out;
  };
  const base = parseTypes(baseText);
  const head = parseTypes(headText);
  const changes: BreakingChange[] = [];
  for (const [typeName, baseFields] of base) {
    const headFields = head.get(typeName);
    if (!headFields) {
      changes.push({ spec: specPath, kind: "graphql", rule: "type_removed", detail: `removed GraphQL type ${typeName}` });
      continue;
    }
    for (const f of baseFields) {
      if (!headFields.has(f)) {
        changes.push({ spec: specPath, kind: "graphql", rule: "field_removed", detail: `removed GraphQL field ${typeName}.${f}` });
      }
    }
  }
  return changes;
}

function normalizeJsonSchemaType(t: unknown): string {
  if (Array.isArray(t)) return [...new Set(t.map((x) => String(x)))].sort().join("|");
  return String(t);
}

function formatJsonSchemaType(t: unknown): string {
  return Array.isArray(t) ? `[${t.map((x) => String(x)).join(", ")}]` : String(t);
}

export function diffJsonSchemaBreaking(specPath: string, baseText: string, headText: string): BreakingChange[] {
  let base: Record<string, unknown>;
  let head: Record<string, unknown>;
  try {
    base = JSON.parse(baseText) as Record<string, unknown>;
    head = JSON.parse(headText) as Record<string, unknown>;
  } catch {
    return [{ spec: specPath, kind: "json_schema", rule: "invalid_schema", detail: `failed to parse JSON Schema ${specPath}` }];
  }
  const changes: BreakingChange[] = [];
  const baseProps = (base.properties as Record<string, { type?: string | string[] }> | undefined) ?? {};
  const headProps = (head.properties as Record<string, { type?: string | string[] }> | undefined) ?? {};
  const baseReq = new Set((base.required as string[] | undefined) ?? []);
  const headReq = new Set((head.required as string[] | undefined) ?? []);

  for (const [prop, bDef] of Object.entries(baseProps)) {
    const hDef = headProps[prop];
    if (!hDef) {
      changes.push({ spec: specPath, kind: "json_schema", rule: "property_removed", detail: `removed JSON Schema property "${prop}"` });
    } else if (bDef?.type !== undefined && hDef?.type !== undefined && normalizeJsonSchemaType(bDef.type) !== normalizeJsonSchemaType(hDef.type)) {
      changes.push({ spec: specPath, kind: "json_schema", rule: "property_type_changed", detail: `changed JSON Schema property "${prop}" type from ${formatJsonSchemaType(bDef.type)} to ${formatJsonSchemaType(hDef.type)}` });
    }
  }
  for (const req of headReq) {
    if (!baseReq.has(req)) {
      changes.push({ spec: specPath, kind: "json_schema", rule: "required_property_added", detail: `added newly required JSON Schema property "${req}"` });
    }
  }
  return changes;
}

export function diffSpecBreaking(specPath: string, kind: SpecKind, baseText: string, headText: string): BreakingChange[] {
  switch (kind) {
    case "openapi":
      return diffOpenApiBreaking(specPath, baseText, headText);
    case "protobuf":
      return diffProtobufBreaking(specPath, baseText, headText);
    case "graphql":
      return diffGraphqlBreaking(specPath, baseText, headText);
    case "json_schema":
      return diffJsonSchemaBreaking(specPath, baseText, headText);
    default: {
      const _exhaustive: never = kind;
      return _exhaustive;
    }
  }
}

export interface ApiBreakingDiffInput {
  classification: ArchetypeClassification;
  repo: string;
  tree: string;
  files: string[];
  otherComponentPaths?: readonly string[];
  siblingHttpServicePaths?: readonly string[];
  baseRef?: string;
  headRef?: string;
  // Optional pre-supplied base file texts for unit testing without git history.
  baseTexts?: Record<string, string>;
}

export function checkApiBreakingDiff(input: ApiBreakingDiffInput): ServiceCheckReport {
  const gate = checkArchetypeApplicability("api.breaking_diff", input.classification);
  if (gate) return gate;

  const specs = discoverApiSpecs(input.files, input.classification.path ?? ".", {
    allowRootFallback: isHttpApiService(input.classification),
    otherComponentPaths: input.otherComponentPaths,
    siblingHttpServicePaths: input.siblingHttpServicePaths,
  });
  if (specs.length === 0) {
    return {
      checkId: "api.breaking_diff",
      component: input.classification.component,
      outcome: "exempt",
      summary: `${input.classification.component} declares no OpenAPI, Protobuf, GraphQL, or JSON Schema specs`,
      details: { specsChecked: 0, breakingChanges: [] },
    };
  }

  const baseRef = input.baseRef ?? "HEAD~1";
  const headRef = input.headRef ?? "HEAD";
  const allChanges: BreakingChange[] = [];
  let compared = 0;

  for (const spec of specs) {
    let baseText: string | null = input.baseTexts?.[spec.path] ?? null;
    if (baseText === null) {
      const r = git(["show", `${baseRef}:${spec.path}`], input.repo);
      baseText = r.ok ? r.stdout : null;
    }
    if (baseText === null) continue;
    const headFull = join(input.tree, spec.path);
    let headText: string | null = exists(headFull) ? readText(headFull) : null;
    if (headText === null) {
      const r = git(["show", `${headRef}:${spec.path}`], input.repo);
      headText = r.ok ? r.stdout : null;
    }
    if (headText === null) {
      allChanges.push({ spec: spec.path, kind: spec.kind, rule: "spec_deleted", detail: `API spec ${spec.path} was deleted` });
      compared++;
      continue;
    }
    compared++;
    if (baseText === headText) continue;
    allChanges.push(...diffSpecBreaking(spec.path, spec.kind, baseText, headText));
  }

  if (allChanges.length > 0) {
    return {
      checkId: "api.breaking_diff",
      component: input.classification.component,
      outcome: "not_met",
      summary: `${allChanges.length} breaking API change(s) detected against ${baseRef}: ${allChanges.slice(0, 3).map((c) => c.detail).join("; ")}`,
      details: { baseRef, headRef, specsCompared: compared, breakingChanges: allChanges },
    };
  }

  return {
    checkId: "api.breaking_diff",
    component: input.classification.component,
    outcome: "pass",
    summary: compared > 0 ? `0 breaking API changes across ${compared} spec(s) compared to ${baseRef}` : `no prior baseline specs at ${baseRef}; ${specs.length} spec(s) valid at ${headRef}`,
    details: { baseRef, headRef, specsCompared: compared, breakingChanges: [] },
  };
}

// L3 External-API Fidelity (D5=A, 0.3 scope — Path A contract-pinned local emulation & spec-drift).
export interface ExternalFidelityInput {
  classification: ArchetypeClassification;
  policy: ResolvedComponentPolicy;
  tree: string;
  files: string[];
  otherComponentPaths?: readonly string[];
  siblingHttpServicePaths?: readonly string[];
}

function extractWireMockStubRoutes(tree: string, stubFiles: string[]): { file: string; method: string; route: string }[] {
  const routes: { file: string; method: string; route: string }[] = [];
  for (const rel of stubFiles) {
    if (!rel.endsWith(".json")) continue;
    const full = join(tree, rel);
    if (!exists(full)) continue;
    try {
      const doc = JSON.parse(readText(full)) as { request?: { method?: string; url?: string; urlPath?: string; urlPathPattern?: string } };
      const req = doc.request;
      if (!req) continue;
      const route = req.urlPath ?? req.url?.split("?")[0] ?? req.urlPathPattern;
      if (route && route.startsWith("/")) {
        routes.push({ file: rel, method: (req.method ?? "GET").toLowerCase(), route });
      }
    } catch {
      // Ignore non-WireMock JSON files.
    }
  }
  return routes;
}

export function checkExternalApiFidelity(input: ExternalFidelityInput): ServiceCheckReport {
  const gate = checkArchetypeApplicability("api.external_fidelity", input.classification, input.classification.externalApis.length > 0);
  if (gate) return gate;

  const mode: ExternalApiMode | undefined = input.policy.externalApis;
  const hasExternal = input.classification.externalApis.length > 0 || (mode !== undefined && mode !== "none");

  if (!hasExternal) {
    return {
      checkId: "api.external_fidelity",
      component: input.classification.component,
      outcome: "exempt",
      summary: `${input.classification.component} calls no external vendor APIs`,
      details: { externalApis: [], mode: mode ?? "none" },
    };
  }

  if (mode === "sandbox_verified" && !input.policy.contractPath) {
    return {
      checkId: "api.external_fidelity",
      component: input.classification.component,
      outcome: "undetermined",
      summary: `Path B controlled external-sandbox egress proxy is deferred to 0.4; set components.${input.classification.component}.contractPath for Path A contract-pinned local emulation in 0.3`,
      settleBy: {
        kind: "fix_map",
        text: `Set components.${input.classification.component}.externalApis to "contract_pinned" with a pinned contractPath in .agent-readiness/policy.json.`,
      },
      details: { mode, externalApis: input.classification.externalApis },
    };
  }

  const contractPath =
    input.policy.contractPath ??
    discoverApiSpecs(input.files, input.classification.path ?? ".", {
      allowRootFallback: isHttpApiService(input.classification),
      otherComponentPaths: input.otherComponentPaths,
      siblingHttpServicePaths: input.siblingHttpServicePaths,
    })[0]?.path ??
    null;
  if (!contractPath) {
    return {
      checkId: "api.external_fidelity",
      component: input.classification.component,
      outcome: "not_met",
      summary: `${input.classification.component} calls external APIs (${input.classification.externalApis.join(", ")}) with no version-pinned local contract (set components.${input.classification.component}.contractPath in .agent-readiness/policy.json)`,
      details: { externalApis: input.classification.externalApis, contractPath: null },
    };
  }

  const fullContract = join(input.tree, contractPath);
  if (!exists(fullContract)) {
    return {
      checkId: "api.external_fidelity",
      component: input.classification.component,
      outcome: "not_met",
      summary: `declared contractPath ${contractPath} does not exist in the repository`,
      details: { contractPath },
    };
  }

  const kind = classifySpecFile(contractPath) ?? "openapi";
  const text = readText(fullContract);
  const validation = validateApiSpecText(contractPath, kind, text);
  if (!validation.ok) {
    return {
      checkId: "api.external_fidelity",
      component: input.classification.component,
      outcome: "not_met",
      summary: `pinned contract ${contractPath} failed validation: ${validation.errors.join("; ")}`,
      details: { contractPath, validation },
    };
  }

  if (!validation.version) {
    return {
      checkId: "api.external_fidelity",
      component: input.classification.component,
      outcome: "not_met",
      summary: `contract ${contractPath} has no pinned version metadata (e.g. info.version or package version)`,
      details: { contractPath, validation },
    };
  }

  // Check local WireMock stub routes against the pinned OpenAPI contract to detect stub-vs-spec drift.
  const stubs = detectOfflineStubs(input.tree, input.classification.path ?? ".", input.files);
  const driftedStubs: string[] = [];
  if (kind === "openapi") {
    const parsed = parseOpenApiLightweight(contractPath, text);
    const stubRoutes = extractWireMockStubRoutes(input.tree, stubs.stubFiles);
    for (const sr of stubRoutes) {
      const pathOps = parsed.paths.get(sr.route);
      if (!pathOps) {
        driftedStubs.push(`${sr.file}: ${sr.method.toUpperCase()} ${sr.route} is not in ${contractPath}`);
      } else if (sr.method !== "any" && !pathOps.has(sr.method)) {
        driftedStubs.push(`${sr.file}: method ${sr.method.toUpperCase()} on ${sr.route} is not in ${contractPath}`);
      }
    }
  }

  if (driftedStubs.length > 0) {
    return {
      checkId: "api.external_fidelity",
      component: input.classification.component,
      outcome: "not_met",
      summary: `local stub drift against pinned contract ${contractPath}: ${driftedStubs.slice(0, 3).join("; ")}`,
      details: { contractPath, version: validation.version, driftedStubs, stubs },
    };
  }

  return {
    checkId: "api.external_fidelity",
    component: input.classification.component,
    outcome: "pass",
    summary: `Path A contract-pinned local emulation verified against ${contractPath} (version ${validation.version}) with zero stub drift`,
    details: { contractPath, version: validation.version, stubs, mode: mode ?? "contract_pinned" },
  };
}

// Helper for locating a component's start command in contract/policy.
export function startCommandFor(contract: ContractCommand[], compId: string): ContractCommand | null {
  return contract.find((c) => c.component === compId && c.kind === "start") ?? contract.find((c) => c.component === "*" && c.kind === "start") ?? null;
}

export function componentBaseDir(tree: string, compPath: string): string {
  return compPath === "." ? tree : join(tree, compPath);
}

export function specParentDir(specPath: string): string {
  return dirname(specPath);
}
