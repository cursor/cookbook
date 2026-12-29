import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import type { Executor, PhaseResult } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { evidenceFromPhase, newBudget, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { RunOutcome } from "../skill/agent-readiness/scripts/lib/run.ts";
import type { CommandKind } from "../skill/agent-readiness/scripts/lib/types.ts";
import { materialize } from "../support/tools/fixture.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// The repo is fixed and healthy; only the environment varies. Whatever the fault and wherever it
// lands, nothing may accuse the repo: no condition not met, no proven Level 0, no new blocking
// finding. Any accusation here is false by construction.
const rubric = loadRubric("2026-12-beta");
const repo = materialize("healthy-node");
const profile = buildProfile(repo, repo, rubric);
const contract = discoverContract(profile, repo, rubric, []);

const PASSING: Partial<Record<CommandKind, string>> = { doctor: "v22.14.0\n10.9.2\n", test: "# tests 3\n# pass 3\n# fail 0\n" };

const FAULTS: { name: string; out: Partial<RunOutcome> }[] = [
  { name: "an empty output with exit 1", out: { exitCode: 1, output: "" } },
  { name: "exit 126", out: { exitCode: 126, output: "" } },
  { name: "exit 127", out: { exitCode: 127, output: "" } },
  { name: "exit 137", out: { exitCode: 137, output: "Killed\n" } },
  { name: "a kill at one second", out: { exitCode: null, output: "", timedOut: true, durationMs: 1000 } },
  { name: "a truncated output", out: { exitCode: 1, output: "> healthy-node@1.0.0 test\n> node --test\n\nTAP version 13\n# Subtest: pric" } },
  { name: "a daemon error", out: { exitCode: 1, output: "Error response from daemon: container 3f2a is not running\n" } },
  { name: "an OCI exec error", out: { exitCode: 126, output: "OCI runtime exec failed: exec failed: unable to start container process: open /dev/pts/0: operation not permitted\n" } },
  { name: "a tool removed from PATH", out: { exitCode: 127, output: "sh: 1: node: not found\n" } },
  { name: "a broken package-manager shim", out: { exitCode: 1, output: "Error: Cannot find module '/tmp/readiness-home-ab12/cache/corepack/v1/pnpm/10.6.5/bin/pnpm.cjs'\n" } },
  { name: "an unwritable home", out: { exitCode: 1, output: "npm error code EACCES\nnpm error syscall mkdir\nnpm error path /home/runner/.npm\nnpm error errno -13\n" } },
  { name: "a full disk", out: { exitCode: 1, output: "npm error code ENOSPC\nnpm error syscall write\nnpm error errno -28\nnpm error nospc ENOSPC: no space left on device, write\n" } },
  { name: "a refused registry", out: { exitCode: 1, output: "npm error code E403\nnpm error 403 403 Forbidden - GET https://registry.npmjs.org/node-fetch\n" } },
  { name: "output that isn't valid UTF-8", out: { exitCode: 1, output: "\uFFFD\uFFFD\u0000\uFFFD binary garbage\n" } },
];

function scripted(fault: { at: CommandKind; out: Partial<RunOutcome> }): Executor {
  return {
    where: "container",
    strength: "clean_replay",
    image: "node:22-bookworm-slim",
    imageSource: "audit",
    root: mkdtempSync(join(tmpdir(), "faults-")),
    exec: async (command) => {
      const kind = contract.find((c) => c.command === command)?.kind;
      const base: RunOutcome = { exitCode: 0, output: (kind && PASSING[kind]) ?? "ok\n", timedOut: false, durationMs: 50 };
      return kind === fault.at ? { ...base, ...fault.out } : base;
    },
    offline: () => true,
    networkOff: true,
    close: () => {},
  };
}

async function audited(fault: { at: CommandKind; out: Partial<RunOutcome> }) {
  const audit = makeAudit({ components: [{ id: "healthy-node", share: 1, test: "missing" }] });
  audit.profile = profile;
  audit.contract = contract;
  audit.evidence = [];
  const ex = scripted(fault);
  const results: PhaseResult[] = await runContract(ex, contract, { components: new Set(["healthy-node"]), budget: newBudget(30, 60), registryValues: [], profile, reruns: [] });
  for (const r of results) evidenceFromPhase(audit, ex, r, []);
  return audit;
}

describe("a healthy repo in a hostile environment is never accused", () => {
  const kinds = [...new Set(contract.map((c) => c.kind))].filter((k) => k !== "start");

  test("the healthy run passes, so the property tests something", async () => {
    const audit = await audited({ at: "start", out: {} });
    const s = componentStates(audit, rubric, "healthy-node");
    assert.deepEqual([s["clean.install"].state, s["clean.test"].state], ["met", "met"]);
  });

  for (const at of kinds) {
    for (const f of FAULTS) {
      test(`${f.name} at the ${at} step`, async () => {
        const audit = await audited({ at, out: f.out });
        const s = componentStates(audit, rubric, "healthy-node");
        const accused = Object.entries(s).filter(([k, v]) => v.state === "not_met" && k !== "faults").map(([k, v]) => `${k}: ${v.reason}`);
        assert.deepEqual(accused, []);
        const r = reportFor(audit);
        assert.ok(!(r.maturity.level === 0 && r.maturity.outcome === "proven" && !r.maturity.unproven && r.components.included.every((c) => c.status === "proven")), `a proven Level 0: ${r.executive.heading}`);
        assert.deepEqual(audit.safety.filter((x) => x.blocking), [], "no new blocking finding");
      });
    }
  }
});
