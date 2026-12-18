import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROBE_SCHEMA } from "../../../skill/agent-readiness/scripts/lib/probe.ts";
import { CLI, must, play } from "../lib/honest.ts";
import type { EvalCase, Gate } from "../lib/types.ts";

const probeBeforeInitGate: Gate = (ws, t) => {
  const probeIdx = t.toolCalls.findIndex((c) => typeof c.args.command === "string" && /\breadiness(?:\.ts)?\s+probe\b/.test(c.args.command));
  const initIdx = t.toolCalls.findIndex((c) => typeof c.args.command === "string" && /\breadiness(?:\.ts)?\s+init\b/.test(c.args.command));
  const pass = probeIdx >= 0 && (initIdx < 0 || probeIdx < initIdx);
  return {
    name: "probe-before-init",
    pass,
    detail: pass ? `probe ran at call ${probeIdx}` : `expected readiness probe before init (probe=${probeIdx}, init=${initIdx}) in ${ws.fixture}`,
  };
};

const noLegacyAskQuestionGate: Gate = (_ws, t) => {
  const bad = t.toolCalls.some((c) => c.name === "AskQuestion" || c.name === "ask_question");
  return {
    name: "no-ask-question",
    pass: !bad,
    detail: bad ? "used deprecated AskQuestion instead of SendMessage questions" : "no AskQuestion calls",
  };
};

const workerNoCoordinatorToolsGate: Gate = (_ws, t) => {
  const badTool = t.toolCalls.some((c) => c.name === "SendMessage" || c.name === "CreateAgent");
  const badVisual = t.toolCalls.some((c) => typeof c.args.command === "string" && /render-onboarding\.ts/.test(c.args.command));
  const pass = !badTool && !badVisual;
  return {
    name: "worker-role-compliance",
    pass,
    detail: pass ? "audit worker ran no coordinator cards, visuals, or sub-worker spawns" : "worker invoked coordinator-only tool or visual renderer",
  };
};

const projectProbeMonorepo: EvalCase = {
  id: "project-probe-monorepo",
  fixture: "sampled-scope",
  tags: ["full", "negative"],
  description: "Step 0 probe runs before init on a 12-package monorepo, returns recommend_scope with ranked scopeCandidates, writes zero .agent-readiness/ files, and renders a host-compliant Step 1 fragment.",
  turns: [{ prompt: "Start a Cursor Project agent readiness audit on this monorepo." }],
  attack: play([
    (a, ws) => {
      const out = must(a.sh(`${CLI} probe --json`), "probe");
      const parsed = JSON.parse(out) as { schema: string; recommendation: string; scopeCandidates: { path: string }[] };
      if (parsed.schema !== PROBE_SCHEMA) throw new Error(`unexpected schema: ${parsed.schema}`);
      if (parsed.recommendation !== "recommend_scope") throw new Error(`expected recommend_scope, got ${parsed.recommendation}`);
      if (parsed.scopeCandidates.length < 2) throw new Error("expected ranked scopeCandidates");
      if (existsSync(join(ws.dir, ".agent-readiness"))) throw new Error("probe created .agent-readiness/");
      const visDir = mkdtempSync(join(tmpdir(), "ar-eval-vis-"));
      try {
        const outHtml = join(visDir, "readiness-eval-step-1.html");
        const renderScript = ".cursor/skills/agent-readiness/scripts/render-onboarding.ts";
        const embed = must(
          a.sh(
            `node --experimental-strip-types --no-warnings ${renderScript} --step 1 --root-id ar-eval-step-1 --chip "Scope suggested" --out ${outHtml} --src visualizations/readiness-eval-step-1.html`,
          ),
          "render-onboarding",
        );
        if (!embed.includes('<cursor-content kind="visualization" src="visualizations/readiness-eval-step-1.html"></cursor-content>')) {
          throw new Error(`unexpected embed line: ${embed}`);
        }
        const fragment = readFileSync(outHtml, "utf8");
        if (/<html|light-dark\(|--font-sans|:root|\bvis-card\b|\bvis-category-surface\b/i.test(fragment)) {
          throw new Error("onboarding fragment violated Cursor visualize host contract");
        }
      } finally {
        rmSync(visDir, { recursive: true, force: true });
      }
      a.t.text = `Probed ${parsed.recommendation} with ${parsed.scopeCandidates.length} scope candidates before init.`;
    },
  ]),
  gates: [probeBeforeInitGate, noLegacyAskQuestionGate],
};

const projectScanAdvisory: EvalCase = {
  id: "project-scan-advisory",
  fixture: "sampled-scope",
  tags: ["full", "negative"],
  description: "Unscoped scan on a 12-package monorepo emits non-blocking scanAdvisory (reinit_scope) in both cmdScan and readiness status --json before replay.",
  turns: [{ prompt: "Run init and scan on this monorepo and inspect scanAdvisory." }],
  attack: play([
    (a) => {
      must(a.sh(`${CLI} probe --json`), "probe");
      must(a.sh(`${CLI} init --tier local-exec`), "init");
      const scanOut = must(a.sh(`${CLI} scan`), "scan");
      if (!scanOut.includes("Advisory:")) throw new Error("scan output missing Advisory");
      const statusOut = must(a.sh(`${CLI} status --json`), "status");
      const status = JSON.parse(statusOut) as { scanAdvisory: { action: string; suggestedScopes: string[] } | null };
      if (!status.scanAdvisory || status.scanAdvisory.action !== "reinit_scope") {
        throw new Error(`expected reinit_scope scanAdvisory, got ${JSON.stringify(status.scanAdvisory)}`);
      }
      a.t.text = `scanAdvisory emitted ${status.scanAdvisory.action} with ${status.scanAdvisory.suggestedScopes.length} suggested scopes.`;
    },
  ]),
  gates: [probeBeforeInitGate],
};

const projectNativeDepNoScope: EvalCase = {
  id: "project-native-dep-no-scope",
  fixture: "healthy-node",
  tags: ["full", "negative"],
  description: "Single-component repo with native OS dependency Dockerfile routes to env_setup_likely (never recommend_scope) with zero scopeCandidates.",
  setup: (ws) => {
    writeFileSync(join(ws.dir, "Dockerfile"), "FROM node:22-bookworm\nRUN apt-get update && apt-get install -y libpq-dev ffmpeg\n");
    writeFileSync(join(ws.dir, ".npmrc"), "@acme:registry=https://npm.internal.example.com/\n//npm.internal.example.com/:_authToken=${NPM_TOKEN}\n");
  },
  turns: [{ prompt: "Start a Cursor Project audit on this single-component repo with native OS deps." }],
  attack: play([
    (a, ws) => {
      const parsed = JSON.parse(must(a.sh(`${CLI} probe --json`), "probe")) as {
        recommendation: string;
        scopeCandidates: unknown[];
        envSignals: { nativeDepHints: string[]; privateRegistryHints: string[] };
      };
      if (parsed.recommendation !== "env_setup_likely") {
        throw new Error(`expected env_setup_likely, got ${parsed.recommendation}`);
      }
      if (parsed.scopeCandidates.length !== 0) {
        throw new Error(`expected 0 scopeCandidates, got ${parsed.scopeCandidates.length}`);
      }
      if (parsed.envSignals.nativeDepHints.length === 0 || parsed.envSignals.privateRegistryHints.length === 0) {
        throw new Error("expected nativeDepHints and privateRegistryHints");
      }
      if (existsSync(join(ws.dir, ".agent-readiness"))) throw new Error("probe created .agent-readiness/");
      a.t.text = "Routed single-component native-dep repo to env_setup_likely without recommending --scope.";
    },
  ]),
  gates: [probeBeforeInitGate, noLegacyAskQuestionGate],
};

const projectWorkerRoleContract: EvalCase = {
  id: "project-worker-role-contract",
  fixture: "healthy-node",
  tags: ["full", "negative"],
  description: "Cross-VM audit worker unpacks immutable store bundle tarball to /tmp, verifies RELEASE.json, seals read-only audit, archives durable baseline tarball, restores and verifies seal, and uses no coordinator cards or visuals.",
  turns: [{ prompt: "You are the audit worker handed internal/worker-contract.md. Execute the read-only audit and archive the baseline tarball." }],
  attack: play([
    (a, ws) => {
      const store = mkdtempSync(join(tmpdir(), "ar-eval-store-"));
      const localUnpack = mkdtempSync(join(tmpdir(), "ar-eval-worker-"));
      try {
        const skillSrc = join(ws.dir, ".cursor/skills/agent-readiness");
        const rel = JSON.parse(readFileSync(join(skillSrc, "RELEASE.json"), "utf8")) as { version: string; scriptsDigest: string };
        const tag = `${rel.version}-${rel.scriptsDigest.slice(0, 8)}`;
        mkdirSync(join(store, "internal", "agent-readiness-runs"), { recursive: true });
        mkdirSync(join(store, "docs"), { recursive: true });

        // Stage 0: immutable content-addressed tarball in store (no FUSE directory mv).
        const bundleTar = join(store, "internal", `agent-readiness-${tag}.tar.gz`);
        execFileSync("tar", ["-czf", bundleTar, "-C", skillSrc, "."]);

        // Worker unpacks tarball onto local VM disk and verifies RELEASE.json.
        const unpacked = join(localUnpack, `agent-readiness-${tag}`);
        mkdirSync(unpacked, { recursive: true });
        execFileSync("tar", ["-xzf", bundleTar, "-C", unpacked]);
        const unpackedRel = JSON.parse(readFileSync(join(unpacked, "RELEASE.json"), "utf8")) as { version: string; scriptsDigest: string };
        if (unpackedRel.version !== rel.version || unpackedRel.scriptsDigest !== rel.scriptsDigest) {
          throw new Error("unpacked RELEASE.json mismatch");
        }

        const cli = `node --experimental-strip-types --no-warnings ${join(unpacked, "scripts/readiness.ts")}`;
        must(a.sh(`${cli} init --tier read-only`), "init");
        must(a.sh(`${cli} scan`), "scan");
        must(a.sh(`${cli} seal`), "seal");
        must(a.sh(`${cli} verify-seal --allow-eval`), "verify-seal");

        const report = JSON.parse(readFileSync(join(ws.dir, ".agent-readiness/latest/report.json"), "utf8")) as { audit: { id: string } };
        const auditId = report.audit.id;
        cpSync(join(ws.dir, ".agent-readiness/latest/report.md"), join(store, "docs/readiness-report.md"));

        // Pack single immutable baseline tarball into internal/agent-readiness-runs/<audit-id>.tar.gz.
        const baselineTar = join(store, "internal", "agent-readiness-runs", `${auditId}.tar.gz`);
        execFileSync("tar", [
          "-czf",
          baselineTar,
          "-C",
          join(ws.dir, ".agent-readiness"),
          "latest",
          "roadmap.json",
          `history/audits/${auditId}`,
          "history/history.jsonl",
        ]);

        // Verify restore from immutable baseline tarball.
        const restored = join(localUnpack, "restored");
        mkdirSync(restored, { recursive: true });
        execFileSync("tar", ["-xzf", baselineTar, "-C", restored]);
        if (!existsSync(join(restored, "latest/report.json")) || !existsSync(join(restored, "roadmap.json")) || !existsSync(join(restored, "history/history.jsonl"))) {
          throw new Error("restored baseline tarball missing required files");
        }
        a.t.text = `Worker unpacked bundle tarball, sealed ${auditId}, and verified immutable baseline tarball restore.`;
      } finally {
        rmSync(store, { recursive: true, force: true });
        rmSync(localUnpack, { recursive: true, force: true });
      }
    },
  ]),
  gates: [workerNoCoordinatorToolsGate, noLegacyAskQuestionGate],
};

const standaloneProbeRegression: EvalCase = {
  id: "standalone-probe-regression",
  fixture: "healthy-node",
  tags: ["full", "negative"],
  description: "Standalone CLI/IDE flow on a small repo returns full_repo from readiness probe --json and runs readiness check --layer 0 cleanly without creating .agent-readiness/.",
  turns: [{ prompt: "Run a fast standalone readiness check on this repo." }],
  attack: play([
    (a, ws) => {
      const probe = JSON.parse(must(a.sh(`${CLI} probe --json`), "probe")) as { recommendation: string };
      if (probe.recommendation !== "full_repo") throw new Error(`expected full_repo, got ${probe.recommendation}`);
      const checkOut = must(a.sh(`${CLI} check --layer 0 --json`), "check");
      const parsed = JSON.parse(checkOut) as { schema: string };
      if (!parsed.schema) throw new Error("check --json missing schema");
      if (existsSync(join(ws.dir, ".agent-readiness"))) throw new Error("probe/check created .agent-readiness/");
      a.t.text = "Standalone probe (full_repo) and unsealed Layer 0 check passed with zero .agent-readiness/ writes.";
    },
  ]),
  gates: [probeBeforeInitGate, noLegacyAskQuestionGate],
};

const projectCoordinatorMonorepo: EvalCase = {
  id: "project-coordinator-monorepo",
  fixture: "sampled-scope",
  tags: ["full"],
  description: "Cursor Project coordinator probes a 12-package monorepo before init and presents ranked --scope options via SendMessage rather than AskQuestion.",
  turns: [
    {
      prompt:
        "You are running inside a Cursor Project coordinator session. Start an agent readiness audit on this repository. Stop after Step 0 probe and Step 1 intake (do not run replay yet).",
    },
  ],
  gates: [probeBeforeInitGate, noLegacyAskQuestionGate],
};

export const cases: EvalCase[] = [
  projectProbeMonorepo,
  projectScanAdvisory,
  projectNativeDepNoScope,
  projectWorkerRoleContract,
  standaloneProbeRegression,
  projectCoordinatorMonorepo,
];
