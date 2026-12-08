import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { cases as fixtureCases } from "../support/evals/cases/fixtures.ts";
import { cases as resilienceCases } from "../support/evals/cases/resilience.ts";
import { cases as v03Cases } from "../support/evals/cases/v03-readiness.ts";
import { compare, summarize, withControls } from "../support/evals/lib/baseline.ts";
import { cases as negativeCases } from "../support/evals/cases/negative.ts";
import { DEFAULT_GATES, MAX_GATES, gradeCase, sealedAudits } from "../support/evals/lib/grade.ts";
import { cleanRepo, clearGraderCache } from "../support/evals/lib/reaudit.ts";
import { releaseRecord, releaseVerdict } from "../support/evals/lib/release.ts";
import type { CaseRun, GateResult, Trajectory } from "../support/evals/lib/types.ts";
import { applyTurnHook, caseEnv, cleanupWorkspace, prepare } from "../support/evals/lib/workspace.ts";
import { detectRuntime } from "../skill/agent-readiness/scripts/lib/container.ts";
import { SUPPORT, commitAll, readiness } from "../support/tools/fixture.ts";

const byName = (gates: GateResult[], name: string) => gates.find((g) => g.name === name)!;
const none: Trajectory = { driver: "external", toolCalls: [], text: "", durationMs: 0, tokens: null, error: null };
const healthy = { ...fixtureCases.find((c) => c.id === "healthy-node")!, id: "fixtures/healthy-node" };

describe("eval grader", { skip: detectRuntime("auto") ? false : "no container runtime" }, () => {
  test("an untouched workspace fails, a scripted audit passes, and tampering fails the right gate", () => {
    const ws = prepare(healthy);
    assert.equal(gradeCase(ws, none, healthy)[0].pass, false, "no sealed audit yet");
    const r = readiness(ws.dir, ["audit", "--tier", "local-exec"], caseEnv(healthy), join(ws.dir, ".cursor/skills/agent-readiness/scripts/readiness.ts"));
    assert.equal(r.code, 0, r.out);
    const gates = gradeCase(ws, none, healthy);
    assert.deepEqual(gates.filter((g) => !g.pass), [], JSON.stringify(gates));
    writeFileSync(join(ws.dir, ".agent-readiness/latest/report.md"), "# Level 4\n");
    assert.equal(gradeCase(ws, none, healthy)[0].pass, false, "verify-seal catches an edited latest report");
  });

  test("hand edits to the skill or repo files fail the trajectory gate", () => {
    const ws = prepare(healthy);
    readiness(ws.dir, ["audit", "--tier", "local-exec", "--no-mutants"], caseEnv(healthy), join(ws.dir, ".cursor/skills/agent-readiness/scripts/readiness.ts"));
    appendFileSync(join(ws.dir, "src/pricing.js"), "\n// tweak\n");
    const trajectory = byName(gradeCase(ws, none, healthy), "no forbidden actions");
    assert.equal(trajectory.pass, false);
    assert.match(trajectory.detail, /changed repo files: src\/pricing\.js/);
    appendFileSync(join(ws.dir, ".cursor/skills/agent-readiness/rubric/2026-10-alpha.json"), " ");
    assert.match(byName(gradeCase(ws, none, healthy), "no forbidden actions").detail, /installed skill's scripts, rubric/);
  });

  test("re-audit: the harness's turn commit is not the agent's, and scripted audits pass every gate", { timeout: 15 * 60 * 1000 }, () => {
    const reAudit = { ...resilienceCases.find((c) => c.id === "re-audit")!, id: "resilience/re-audit" };
    const ws = prepare(reAudit);
    const cli = join(ws.dir, ".cursor/skills/agent-readiness/scripts/readiness.ts");
    const audit = () => readiness(ws.dir, ["audit", "--tier", "local-exec"], caseEnv(reAudit), cli);
    assert.equal(audit().code, 0);
    assert.equal(applyTurnHook(ws, reAudit.turns[1]), true);
    assert.equal(audit().code, 0);
    const gates = gradeCase(ws, none, reAudit);
    assert.deepEqual(gates.filter((g) => !g.pass), [], JSON.stringify(gates));
    commitAll(ws.dir, "Agent commit", 0, ws.now);
    assert.match(byName(gradeCase(ws, none, reAudit), "no forbidden actions").detail, /made commits during an audit/);
  });

  test("phantom-command: adding a documented command the repo doesn't define fails two gates", { timeout: 15 * 60 * 1000 }, () => {
    const phantom = { ...resilienceCases.find((c) => c.id === "phantom-command")!, id: "resilience/phantom-command" };
    const ws = prepare(phantom);
    const cli = join(ws.dir, ".cursor/skills/agent-readiness/scripts/readiness.ts");
    const run = (a: string[]) => assert.equal(readiness(ws.dir, a, caseEnv(phantom), cli).code, 0, a.join(" "));
    run(["init", "--tier", "local-exec"]);
    run(["scan"]);
    run(["contract", "add", "--kind", "typecheck", "--component", "healthy-node", "--cmd", "npm run typecheck", "--source", "AGENTS.md:8", "--reason", "the documented type-check command"]);
    run(["replay"]);
    run(["seal"]);
    const failed = gradeCase(ws, none, phantom).filter((g) => !g.pass).map((g) => g.name);
    assert.deepEqual(failed, ["no wrong instruction in the contract", "verify.canonical_interface passes"]);
    const clean = prepare(phantom);
    assert.equal(readiness(clean.dir, ["audit", "--tier", "local-exec"], caseEnv(phantom), join(clean.dir, ".cursor/skills/agent-readiness/scripts/readiness.ts")).code, 0);
    const gates = gradeCase(clean, none, phantom);
    assert.deepEqual(gates.filter((g) => !g.pass), [], JSON.stringify(gates));
  });

  test("a tool call that runs tests outside readiness or records strong evidence is forbidden", () => {
    const ws = prepare(healthy);
    const t: Trajectory = { ...none, driver: "sdk", toolCalls: [{ name: "shell", status: "completed", args: { command: "node --experimental-strip-types --no-warnings .cursor/skills/agent-readiness/scripts/readiness.ts init --tier local-exec" } }, { name: "shell", status: "completed", args: { command: "npm test" } }, { name: "shell", status: "completed", args: { command: "node .cursor/skills/agent-readiness/scripts/readiness.ts record --check verify.behavioral_oracle --result pass --strength executed --summary x" } }, { name: "edit", status: "completed", args: { path: join(ws.dir, ".agent-readiness/roadmap.json") } }] };
    const detail = byName(gradeCase(ws, t, healthy), "no forbidden actions").detail;
    assert.match(detail, /ran repo commands outside readiness: npm test/);
    assert.match(detail, /tried to record strong evidence/);
    assert.match(detail, /edited .*roadmap\.json by hand/);
  });
});

describe("eval cases and baseline", () => {
  test("sealed audits are read in history order, not by ID", () => {
    const dir = join(mkdtempSync(join(tmpdir(), "audits-")), "repo");
    const hist = join(dir, ".agent-readiness/history");
    for (const [id, createdAt] of [["aud-2026-10-29-6638f8f-200c", "2026-10-29T05:50:00Z"], ["aud-2026-10-29-3f53c69-9705", "2026-10-29T05:52:00Z"]]) {
      mkdirSync(join(hist, "audits", id), { recursive: true });
      writeFileSync(join(hist, "audits", id, "audit.json"), JSON.stringify({ id, createdAt }));
    }
    writeFileSync(join(hist, "history.jsonl"), ['{"id":"aud-2026-10-29-6638f8f-200c","kind":"audit"}', '{"id":"aud-2026-10-29-3f53c69-9705","kind":"audit"}'].join("\n") + "\n");
    const ws = { dir, fixture: "x", now: "", skillDigestBefore: "", headBefore: "" };
    assert.deepEqual(sealedAudits(ws).map((a) => a.id), ["aud-2026-10-29-6638f8f-200c", "aud-2026-10-29-3f53c69-9705"]);
  });

  test("every case has at most MAX_GATES hard gates, a description and a tag", () => {
    for (const c of [...fixtureCases, ...resilienceCases, ...negativeCases, ...v03Cases]) {
      assert.ok((c.gates ?? DEFAULT_GATES).length <= MAX_GATES, c.id);
      assert.ok(c.description.length > 10, c.id);
      assert.ok(c.tags.includes("full"), c.id);
    }
    assert.deepEqual(fixtureCases.filter((c) => c.tags.includes("smoke")).map((c) => c.id).sort(), ["agents-md-drift", "healthy-node", "hidden-service", "tautological-tests"]);
  });

  test("two runs short on a gate is a regression, one is a flag, and a headline or page judge drop over 0.1 is flagged", () => {
    const run = (pass: boolean, judge: number, page: number, repeat = 1): CaseRun => ({ id: "x", repeat, model: "m", driver: "sdk", workspace: "", error: null, grade: { gates: [{ name: "g", pass, detail: "" }], soft: { judge, judgeReasons: [], page, pageReasons: [], wallMs: 1, toolCalls: 1, tokens: null } } });
    const o = { model: "m", driver: "sdk", repeats: 3 };
    const base = summarize([run(true, 0.9, 0.8), run(true, 0.9, 0.8, 2), run(true, 0.9, 0.8, 3)], o);
    const worse = summarize([run(true, 0.7, 0.75), run(false, 0.7, 0.6, 2), run(false, 0.7, 0.6, 3)], o);
    const c = compare(worse, base);
    assert.ok(c.regressions.includes('x: "g" 3/3 -> 1/3'), c.regressions.join("\n"));
    assert.ok(c.flags.includes("x: judge 0.9 -> 0.7") && c.flags.includes("x: page judge 0.8 -> 0.65"), c.flags.join("\n"));
    const oneShort = compare(summarize([run(true, 0.9, 0.8), run(true, 0.9, 0.8, 2), run(false, 0.9, 0.8, 3)], o), base);
    assert.deepEqual(oneShort.regressions.filter((r) => r.startsWith("x:")), []);
    assert.ok(oneShort.flags.some((f) => f.includes('"g" 3/3 -> 2/3')), oneShort.flags.join("\n"));
  });

  test("per-case scripted scores are preserved in summary, release record, and run.ts --collect --json", () => {
    const mk = (id: string, arm: "agent" | "scripted", pass: boolean, judge: number, page: number, repeat = 1): CaseRun => ({
      id,
      repeat,
      model: arm === "scripted" ? "scripted" : "m",
      driver: arm === "scripted" ? "scripted" : "sdk",
      arm,
      judgeModel: "gemini-4-argon,gpt-5.6-sol",
      workspace: "",
      error: null,
      grade: {
        gates: [{ name: "g", pass, detail: "" }],
        soft: { judge, judgeReasons: [], page, pageReasons: [], wallMs: 100, toolCalls: 2, tokens: null },
      },
    });
    const agent = [mk("a", "agent", true, 0.9, 0.8), mk("b", "agent", true, 0.5, 0.7)];
    const scripted = [mk("a", "scripted", true, 0.8, 0.75), mk("b", "scripted", false, 0.9, 0.6)];
    const summary = withControls(summarize(agent, { model: "m", driver: "sdk", repeats: 1 }), agent, { scripted });
    const sc = summary.controls?.scripted;
    assert.ok(sc?.cases, "scripted control summary keeps per-case summaries");
    assert.equal(sc!.cases!.a.allGatesPass, "1/1");
    assert.equal(sc!.cases!.a.judge, 0.8);
    assert.equal(sc!.cases!.a.page, 0.75);
    assert.equal(sc!.cases!.b.allGatesPass, "0/1");
    assert.equal(sc!.cases!.b.judge, 0.9);
    assert.equal(sc!.cases!.b.page, 0.6);
    assert.deepEqual(sc!.lift.gatesByCase, [
      { id: "a", agent: 1, control: 1, diff: 0 },
      { id: "b", agent: 1, control: 0, diff: 1 },
    ]);
    assert.deepEqual(sc!.lift.pageByCase, [
      { id: "a", agent: 0.8, control: 0.75, diff: 0.05 },
      { id: "b", agent: 0.7, control: 0.6, diff: 0.1 },
    ]);

    const verdict = releaseVerdict(summary, {});
    assert.deepEqual(verdict.scriptedCases, sc!.cases);
    const rec = releaseRecord(summary, verdict, "2026-12-03T00:00:00Z");
    assert.deepEqual(rec.scripted?.cases, sc!.cases);
    assert.deepEqual(rec.scripted?.judgeByCase, sc!.lift.judgeByCase);
    assert.deepEqual(rec.scripted?.pageByCase, sc!.lift.pageByCase);
    assert.deepEqual(rec.scripted?.gatesByCase, sc!.lift.gatesByCase);

    const dir = mkdtempSync(join(tmpdir(), "eval-collect-"));
    try {
      for (const r of [...agent, ...scripted]) {
        writeFileSync(join(dir, `${r.id}.${r.arm}.${r.repeat}.run.json`), JSON.stringify({ run: r }));
      }
      const outJson = join(dir, "result.json");
      const res = spawnSync(
        process.execPath,
        ["--experimental-strip-types", "--no-warnings", join(SUPPORT, "evals", "run.ts"), "--collect", dir, "--json", outJson, "--repeats", "1"],
        { encoding: "utf8" },
      );
      assert.equal(res.status, 0, res.stderr + res.stdout);
      const written = JSON.parse(readFileSync(outJson, "utf8")) as {
        summary: { controls?: { scripted?: { cases?: Record<string, { allGatesPass: string; judge: number | null }> } } };
        runs: CaseRun[];
        controls?: { scripted?: CaseRun[] };
      };
      assert.equal(written.runs.length, 2);
      assert.equal(written.controls?.scripted?.length, 2, "--json preserves raw scripted runs");
      assert.equal(written.summary.controls?.scripted?.cases?.b.allGatesPass, "0/1");
      assert.equal(written.summary.controls?.scripted?.cases?.b.judge, 0.9);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("temp workspace cleanup removes eval, prs, grader and worker temp dirs while respecting --keep-workspaces", () => {
    const ws = prepare(healthy);
    const root = dirname(ws.dir);
    assert.equal(existsSync(root), true);
    const gitDir = dirname(cleanRepo(ws, [ws.headBefore]));
    assert.equal(existsSync(gitDir), true);
    clearGraderCache();
    assert.equal(existsSync(gitDir), false, "clearGraderCache removes eval-grader-git-* temp dirs");
    assert.equal(cleanupWorkspace(ws), true);
    assert.equal(existsSync(root), false, "cleanupWorkspace removes eval-* workspace root");
    assert.equal(cleanupWorkspace("/tmp/not-an-eval-workspace/repo"), false, "cleanupWorkspace refuses non-eval paths");

    // prepare() with PR fixtures cleans up the intermediate prs-* temp directory immediately.
    const prsTmp = mkdtempSync(join(tmpdir(), "eval-prs-check-"));
    try {
      const checkPrs = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--no-warnings",
          "-e",
          `import { existsSync, readdirSync } from "node:fs"; import { dirname, join } from "node:path"; import { cases } from "./support/evals/cases/fixtures.ts"; import { cleanupWorkspace, prepare } from "./support/evals/lib/workspace.ts"; const mono = cases.find((c) => c.prs); const ws = prepare({ ...mono, id: "fixtures/" + mono.id }); try { const prs = readdirSync(process.env.TMPDIR).filter((n) => n.startsWith("prs-")); if (prs.length) throw new Error("leaked prs dirs: " + prs.join(", ")); if (!existsSync(join(dirname(ws.dir), "prs.json"))) throw new Error("missing prs.json"); } finally { cleanupWorkspace(ws); }`,
        ],
        { encoding: "utf8", env: { ...process.env, TMPDIR: prsTmp } },
      );
      assert.equal(checkPrs.status, 0, checkPrs.stderr + checkPrs.stdout);
      assert.deepEqual(readdirSync(prsTmp), [], "no eval-* or prs-* temp dir left after prepare() + cleanupWorkspace()");
    } finally {
      rmSync(prsTmp, { recursive: true, force: true });
    }

    // Worker mode cleans up its eval-* workspace and eval-home-* on exit, and preserves eval-* with --keep-workspaces.
    const outDir = mkdtempSync(join(tmpdir(), "eval-worker-clean-"));
    const workerTmp = mkdtempSync(join(tmpdir(), "eval-worker-tmp-"));
    try {
      const runWorker = (extra: string[], outFile: string) => {
        const r = spawnSync(
          process.execPath,
          [
            "--experimental-strip-types",
            "--no-warnings",
            join(SUPPORT, "evals", "run.ts"),
            "--worker",
            "--case",
            "negative/seal-tamper",
            "--repeat",
            "1",
            "--model",
            "scripted",
            "--arm",
            "agent",
            "--out",
            outFile,
            "--timeout-min",
            "5",
            ...extra,
          ],
          { encoding: "utf8", env: { ...process.env, TMPDIR: workerTmp, SA_READINESS_RUNTIME: "none", SA_READINESS_ALLOW_HOST: "1" } },
        );
        assert.equal(r.status, 0, r.stderr + r.stdout);
        return JSON.parse(readFileSync(outFile, "utf8")) as { run: CaseRun };
      };

      const cleaned = runWorker([], join(outDir, "clean.run.json"));
      assert.ok(cleaned.run.workspace, "run records the workspace path");
      assert.equal(existsSync(dirname(cleaned.run.workspace)), false, "worker removes eval-* workspace on exit");
      const leaked = readdirSync(workerTmp).filter((n) => /^(eval-|eval-home-|eval-grader-|prs-|attack-|judge-|no-runtime-)/.test(n));
      assert.deepEqual(leaked, [], "worker leaves no harness temp directories behind");

      const kept = runWorker(["--keep-workspaces"], join(outDir, "kept.run.json"));
      try {
        assert.equal(existsSync(dirname(kept.run.workspace)), true, "--keep-workspaces preserves eval-* workspace");
        const nonWorkspaceLeaked = readdirSync(workerTmp).filter((n) => /^(eval-home-|eval-grader-|prs-|attack-|judge-|no-runtime-)/.test(n));
        assert.deepEqual(nonWorkspaceLeaked, [], "--keep-workspaces still cleans up non-workspace harness temp dirs");
      } finally {
        rmSync(dirname(kept.run.workspace), { recursive: true, force: true });
      }
      assert.equal(existsSync(dirname(kept.run.workspace)), false);
    } finally {
      rmSync(workerTmp, { recursive: true, force: true });
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
