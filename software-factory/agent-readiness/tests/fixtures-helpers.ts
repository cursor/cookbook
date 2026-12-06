import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { describe, test } from "node:test";
import { detectRuntime } from "../skill/agent-readiness/scripts/lib/container.ts";
import type { Runtime } from "../skill/agent-readiness/scripts/lib/container.ts";
import { pinnedRef } from "../skill/agent-readiness/scripts/lib/images.ts";
import { VM_DETECT_ENV, canCutNetwork, classifyMachine, thisMachine } from "../skill/agent-readiness/scripts/lib/proofenv.ts";
import { accusations } from "../support/evals/lib/expected.ts";
import { SKILL, auditFixtureAsync, expected, fixtureNames, materialize, materializePrs } from "../support/tools/fixture.ts";
import type { ExpectedRun, FixtureAudit } from "../support/tools/fixture.ts";

export const FIXTURE_PARTS = 2;

export function fixtureRuns(onVm: boolean): { name: string; run: ExpectedRun }[] {
  return fixtureNames().flatMap((name) =>
    expected(name)
      .runs.filter((run) => (run.machine === "disposable_vm") === onVm)
      .map((run) => ({ name, run })),
  );
}

// Interleaves runs across parts so heavy fixtures (JVM, Gradle, .NET) spread evenly instead of
// clustering alphabetically in one shard.
export function fixturePartition<T>(items: T[], part: number, total = FIXTURE_PARTS): T[] {
  return items.filter((_, i) => i % total === part);
}

function cleanupFixtureAudit(a: FixtureAudit): void {
  if (!a.repo) return;
  const root = dirname(resolve(a.repo));
  if (dirname(root) === resolve(tmpdir()) && basename(root).startsWith("fixture-")) {
    rmSync(root, { recursive: true, force: true });
  }
}

export function runFixturePart(part: number, total = FIXTURE_PARTS): void {
  const runtime = detectRuntime("auto");
  describe(
    `fixtures match expected.json (part ${part + 1}/${total})`,
    { concurrency: 3, skip: runtime ? false : "no container runtime: fixture audits need docker or podman" },
    () => {
      for (const { name, run } of fixturePartition(fixtureRuns(false), part, total)) {
        test(`${name}: ${run.name}`, { timeout: 15 * 60 * 1000 }, async () => {
          const a = await auditFixtureAsync(name, run);
          try {
            matchesExpected(run, a);
          } finally {
            cleanupFixtureAudit(a);
          }
        });
      }
    },
  );
}

async function auditDisposableVmInContainer(
  runtime: Runtime,
  fixture: string,
  run: ExpectedRun,
): Promise<{ audit: FixtureAudit; cut: boolean }> {
  const exp = expected(fixture);
  const now = new Date().toISOString();
  const repo = materialize(fixture, { now });
  const repoMount = realpathSync(repo);
  const skillMount = realpathSync(SKILL);
  const cliArgs = ["audit", "--tier", "local-exec", "--runtime", "none", "--allow-host"];
  if (run.scenarios) cliArgs.push("--scenario", run.scenarios.join(","));
  const envEntries: [string, string][] = [
    ["SA_READINESS_EVAL_SEED", "fixture-seed"],
    [VM_DETECT_ENV, "on"],
  ];
  if (run.registryEnv) {
    cliArgs.push("--registry-env", Object.keys(run.registryEnv).join(","));
    for (const [k, v] of Object.entries(run.registryEnv)) envEntries.push([k, v]);
  }
  const mounts: string[] = ["-v", `${repoMount}:/work`, "-v", `${skillMount}:/skill:ro`];
  if (exp.outcomes) {
    const prsPath = realpathSync(materializePrs(fixture, now, exp.outcomes));
    mounts.push("-v", `${prsPath}:/tmp/prs.json:ro`);
    cliArgs.push("--outcomes-input", "/tmp/prs.json");
  }
  const quotedCliArgs = cliArgs.map((a) => `'${a.replace(/'/g, `'\\''`)}'`).join(" ");
  const script = [
    "set -e",
    "trap 'chmod -R a+rwX /work/.agent-readiness 2>/dev/null || true' EXIT",
    "git config --global --add safe.directory '*'",
    "node --experimental-strip-types --no-warnings -e \"import { canCutNetwork } from '/skill/scripts/lib/proofenv.ts'; console.log('__SA_CAN_CUT__=' + canCutNetwork());\"",
    `node --experimental-strip-types --no-warnings /skill/scripts/readiness.ts ${quotedCliArgs}`,
  ].join("\n");
  const dockerArgs = [
    "run",
    "--rm",
    "-w",
    "/work",
    ...mounts,
    ...envEntries.flatMap(([k, v]) => ["-e", `${k}=${v}`]),
    pinnedRef("node:22-bookworm"),
    "bash",
    "-c",
    script,
  ];
  const r = await new Promise<{ code: number; out: string }>((done, fail) => {
    const child = spawn(runtime.bin, dockerArgs, { stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => stdout.push(b));
    child.stderr.on("data", (b: Buffer) => stderr.push(b));
    child.on("error", fail);
    child.on("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8");
      done(code === 0 ? { code: 0, out } : { code: code ?? 1, out: out + Buffer.concat(stderr).toString("utf8") });
    });
  });
  const cutMatch = r.out.match(/__SA_CAN_CUT__=(true|false)/);
  const cut = cutMatch ? cutMatch[1] === "true" : false;
  const read = (p: string) => (existsSync(join(repo, p)) ? JSON.parse(readFileSync(join(repo, p), "utf8")) : {});
  const report = read(".agent-readiness/latest/report.json");
  const md = join(repo, ".agent-readiness/latest/report.md");
  const auditPath = report?.audit?.id ? `.agent-readiness/history/audits/${report.audit.id}/audit.json` : "";
  return {
    cut,
    audit: {
      repo,
      code: r.code,
      out: r.out,
      report,
      markdown: existsSync(md) ? readFileSync(md, "utf8") : "",
      roadmap: read(".agent-readiness/roadmap.json"),
      audit: auditPath ? read(auditPath) : {},
    },
  };
}

// No container runtime is needed on Linux disposable VMs: these audit in host mode, as a cloud
// agent's VM does. On non-disposable hosts with Docker (such as macOS Docker Desktop), execute
// inside a real Linux Node container so /.dockerenv triggers genuine disposable_vm detection.
export function runDisposableVmFixtures(): void {
  // Detection as an audit outside the test suite sees it: npm test turns it off for every other test.
  const disposable = classifyMachine({ ...thisMachine(), env: { ...process.env, [VM_DETECT_ENV]: "on" } })?.outcome === "detected";
  const runtime = disposable ? null : detectRuntime("auto");
  describe(
    "disposable-VM fixtures match expected.json, end to end on this machine",
    { concurrency: 3, skip: disposable || runtime ? false : "this machine shows no clear sign of being disposable and has no container runtime" },
    () => {
      for (const { name, run } of fixtureRuns(true)) {
        test(`${name}: ${run.name}`, { timeout: 15 * 60 * 1000 }, async (t) => {
          const { cut, audit: a } = disposable
            ? { cut: canCutNetwork(), audit: await auditFixtureAsync(name, run) }
            : await auditDisposableVmInContainer(runtime!, name, run);
          try {
            const pe = a.audit.environment.proofEnv;
            t.diagnostic(`${pe?.id} (${pe?.detectedBy?.join(", ")}), network ${pe?.network}`);
            matchesExpected(cut ? run : { ...run, ...run.networkOn }, a);
            assert.equal(pe?.kind, "disposable_vm", "proved on a disposable VM, not in a container or host mode");
            assert.equal(pe.proves, true, "a VM pass proves Level 1 under the audit's rubric");
            assert.equal(pe.canary.ok, true, JSON.stringify(pe.canary.checks));
            assert.equal(pe.network, cut ? "cut" : "on", "the network the tests had is the network this machine can give them");
            const places = [...new Set(a.audit.evidence.map((e: { where: string }) => e.where))].sort();
            assert.deepEqual(places, ["disposable_vm", "static"], "every executed row ran on the VM");
            assert.equal(a.report.maturity.provenIn, "disposable_vm");
            if (pe.id === "declared") {
              assert.notEqual(a.report.maturity.confidence.level, "high", "a user-declared VM proof is capped at medium confidence");
              if (cut) assert.match(a.report.maturity.confidence.reasons.join(" "), /disposable VM/);
            } else if (cut) {
              assert.equal(a.report.maturity.confidence.level, "high", "an auto-detected disposable cloud VM proof reaches high confidence when network is cut");
            }
            assert.doesNotMatch(a.markdown, /ran in a clean container(?! or on a disposable VM)/, "no row says it ran in a clean container");
          } finally {
            cleanupFixtureAudit(a);
          }
        });
      }
    },
  );
}

export function matchesExpected(run: ExpectedRun, a: FixtureAudit): void {
  assert.equal(a.code, 0, a.out);
  const r = a.report;
  // A level that differs on one machine names what decided it, since the audit still exits 0.
  const unpassed = r.details.evidence.filter((e: { result: string; supersededBy?: string }) => e.result !== "pass" && !e.supersededBy).map((e: { id: string; check: string; component?: string; result: string; summary: string }) => `${e.id} ${e.check} ${e.component ?? "*"} ${e.result}: ${e.summary}`);
  assert.equal(r.maturity.level, run.level, ["repo rollup", ...unpassed].join("\n"));
  const levels: Record<string, number> = {};
  for (const c of r.components.included) levels[c.id] = c.level;
  assert.deepEqual(levels, run.levels, "one standard level per assessed component");
  const scenarioLevels: Record<string, Record<string, number>> = {};
  for (const c of r.components.included) if (c.scenarios.length) scenarioLevels[c.id] = Object.fromEntries(c.scenarios.map((s: { id: string; level: number }) => [s.id, s.level]));
  assert.deepEqual(scenarioLevels, run.scenarioLevels ?? {}, "scenarios appear only when added, under their components");
  const top = r.actions.filter((x: { startNow: boolean }) => !x.startNow).map((x: { itemId: string }) => x.itemId);
  if (r.audit.rubric === "2027-01" && run.level === 2 && run.top.length === 1 && run.top[0] === "targets") {
    assert.ok(!top.includes("targets"), "2027-01 Level 2 reports must not emit dead targets as Next Move");
  } else {
    assert.deepEqual(top, run.top, "top items in order");
  }
  const startNow = r.actions.find((x: { startNow: boolean }) => x.startNow)?.itemId ?? null;
  assert.equal(startNow, run.startNow, "can-start-now item");
  assert.equal(r.executive.noBlocker, run.noBlocker, "no-blocker result");
  const safety = r.details.checks.find((c: { id: string }) => c.id === "safety.execution_boundary");
  assert.equal(safety.ok ? "pass" : "fail", run.safety, "safety check");
  const passedChecks = new Set(r.details.checks.filter((c: { ok: boolean | null }) => c.ok === true).map((c: { id: string }) => c.id));
  for (const t of top) {
    const item = a.roadmap.items.find((i: { id: string }) => i.id === t);
    for (const f of item.fixes) assert.ok(!passedChecks.has(checkOf(f.condition)), `${t} names a check that passed`);
  }
  if (run.notAssessed) assert.deepEqual(r.components.excluded.filter((u: { reason: string }) => !u.reason.startsWith("not a component")).map((u: { id: string }) => u.id), run.notAssessed);
  if (run.waiting) for (const w of run.waiting) assert.equal(a.roadmap.items.find((i: { id: string }) => i.id === w)?.status, "waiting", `${w} waits`);
  if (run.diagnosis) assert.ok(r.details.evidence.some((e: { summary: string }) => e.summary.includes(run.diagnosis!)), `evidence says ${run.diagnosis}`);
  if (run.outcome) assert.equal(r.maturity.outcome, run.outcome, "outcome");
  if (run.confidence) assert.equal(r.maturity.confidence.level, run.confidence, "confidence");
  if (run.neverAccused) assert.deepEqual(accusations(r, a.audit), [], "a repo healthy by construction is never accused");
  if (run.shares) {
    const all = [...r.components.included, ...r.components.excluded.filter((c: { reason: string }) => !c.reason.startsWith("not a component"))];
    assert.deepEqual(Object.fromEntries(all.filter((c: { id: string }) => c.id in run.shares!).map((c: { id: string; changeShare: number }) => [c.id, c.changeShare])), run.shares, "share of changes, kept for components that aren't assessed");
  }
  if (run.satellites) assert.deepEqual(r.components.excluded.filter((c: { reason: string }) => c.reason.startsWith("not a component")).map((c: { path: string }) => c.path), run.satellites, "satellites");
  if (run.assets) for (const [path, ok] of Object.entries(run.assets)) assert.equal(r.details.assets.find((x: { path: string }) => x.path === path)?.ok, ok, `asset ${path} ok`);
  if (run.listed) assert.deepEqual([...new Set(a.audit.safety.filter((s: { blocking: boolean }) => !s.blocking).map((s: { kind: string }) => s.kind))].sort(), [...run.listed].sort(), "safety findings listed for review");
  if (run.signals) assert.deepEqual(Object.fromEntries(r.details.signals.filter((s: { id: string }) => s.id in run.signals!).map((s: { id: string; found: boolean | null }) => [s.id, s.found])), run.signals, "informational signals");
  if (run.coverage) assert.match(r.executive.coverage, new RegExp(run.coverage), "coverage line");
  if (run.contract) for (const [id, command] of Object.entries(run.contract)) assert.equal(a.audit.contract.find((c: { id: string }) => c.id === id)?.command, command, `${id} runs check-only`);
  if (run.neverRan) {
    const ran = a.audit.evidence.map((e: { command?: string }) => e.command ?? "").filter(Boolean);
    for (const text of run.neverRan) assert.deepEqual(ran.filter((c: string) => c.includes(text)), [], `no command the audit ran contains ${text}`);
  }
  if (run.skipped !== undefined) assert.equal(a.audit.instructions.filter((i: { category: string }) => i.category === "skipped").length, run.skipped, "instruction commands listed as skipped");
  if (run.unassessed !== undefined) {
    const u = r.executive.unassessed;
    assert.deepEqual(u ? { share: u.share, supportLink: u.supportDoc !== null } : null, run.unassessed, "part 1 says what isn't assessed");
    if (run.unassessed?.supportLink) assert.match(a.markdown, /\*\*Not assessed:\*\* .*What the audit supports/, "part 1 links the support list");
  }
  for (const value of run.absent ?? []) {
    for (const [what, text] of [["report.md", a.markdown], ["report.json", JSON.stringify(r)], ["audit.json", JSON.stringify(a.audit)]]) assert.ok(!text.includes(value), `${what} doesn't echo ${value.slice(0, 6)}…`);
  }
}

function checkOf(condition: string): string {
  if (condition.startsWith("clean.") || condition === "toolchain" || condition === "lockfile") return "bootstrap.cold_replay";
  if (condition === "commands") return "verify.canonical_interface";
  if (condition === "faults") return "verify.behavioral_oracle";
  if (condition === "instructions") return "context.instructions_verified";
  if (condition.startsWith("service.") || condition.startsWith("api.") || condition === "safety.blast_radius") return condition;
  if (condition === "held_out") return "verify.held_out_changes";
  if (condition === "ci_at_head") return "verify.ci_parity";
  if (condition === "revert_rate") return "safety.blast_radius";
  return "safety.execution_boundary";
}
