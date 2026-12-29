import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { faultReachLine, truncateSummary } from "../skill/agent-readiness/scripts/lib/format.ts";
import { activeComponents } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { faultReachOf } from "../skill/agent-readiness/scripts/lib/model.ts";
import { AR01_Q3_ESTIMATE_RULE, AR01_Q3_MIN_FOR_PASS, allSites, calibratedFaultEstimate, faultId, sourceFileReach } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import type { CalibratedFaultEstimate } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { renderHtml } from "../skill/agent-readiness/scripts/lib/render-html.ts";
import {
  disambiguatedFaultId,
  missedSitesFromMutantsDisambiguated,
  newBudget,
  plantFaults,
  reconcilePersistentMissedSitesDisambiguated,
  revealMutants,
  siteFaultIdMap,
} from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { renderRoadmapRisk, updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { Audit } from "../skill/agent-readiness/scripts/lib/types.ts";
import { loadDraft, paths, saveDraft } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { readiness } from "../support/tools/fixture.ts";
import { instruction, makeAudit, reportFor } from "./helpers.ts";

function makeTempGitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "mutation-ux-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Contributor A"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "a@example.com"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: dir });
  return dir;
}

describe("Bug 1: planted vs reached source-file count", () => {
  test("faultReachOf, model.ts check result, format.ts faultReachLine, Markdown and HTML report planted count distinctly from verified reached count", () => {
    const audit = makeAudit({
      id: "aud-reach-planted",
      rubric: "2027-01",
      components: [{ id: "app", share: 1, faults: "fail" }],
    });
    const reach = sourceFileReach(
      ["src/store.ts", "src/router.ts", "src/auth.ts", "src/cache.ts", "src/metrics.ts"],
      [
        { file: "src/store.ts", result: "caught" },
        { file: "src/router.ts", result: "survived" },
        { file: "src/auth.ts", result: "survived" },
      ],
    );
    assert.equal(reach.planted, 3);
    assert.equal(reach.reached, 1);
    assert.equal(reach.total, 5);

    const faultEv = audit.evidence.find((e) => e.component === "app" && e.condition === "faults")!;
    faultEv.estimate = calibratedFaultEstimate({
      caught: 4,
      decided: 12,
      rule: AR01_Q3_ESTIMATE_RULE,
      minForPass: AR01_Q3_MIN_FOR_PASS,
      reach,
    });

    assert.deepEqual(faultReachOf(faultEv), { reached: 1, planted: 3, total: 5 });

    const rubric = loadRubric("2027-01");
    const report = reportFor(audit);
    assert.deepEqual(validateAgainst("report", report), []);
    assert.deepEqual(report.components.included[0].faultReach, { reached: 1, planted: 3, total: 5 });

    const oracleCheck = report.details.checks.find((c) => c.id === "verify.behavioral_oracle")!;
    assert.match(oracleCheck.result, /faults planted in 3 of 5 source files, 1 verified reached/);

    const reachLine = faultReachLine(report);
    assert.equal(reachLine, "Fault reach: app: faults planted in 3 of 5 source files (1 of 5 verified reached by caught faults).");

    const md = renderMarkdown(report, rubric);
    const html = renderHtml(report);
    assert.match(md, /Fault reach: app: faults planted in 3 of 5 source files \(1 of 5 verified reached by caught faults\)\./);
    assert.match(html, /Fault reach: app: faults planted in 3 of 5 source files \(1 of 5 verified reached by caught faults\)\./);
    assert.doesNotMatch(md, /faults planted in 1 of 5 source files/);
    assert.doesNotMatch(html, /faults planted in 1 of 5 source files/);
  });

  test("handles 0 caught faults in planted files without reporting 0 planted files", () => {
    const audit = makeAudit({
      id: "aud-reach-zero-caught",
      rubric: "2027-01",
      components: [{ id: "app", share: 1, faults: "fail" }],
    });
    const reach = sourceFileReach(
      ["src/store.ts", "src/router.ts", "src/auth.ts"],
      [
        { file: "src/store.ts", result: "survived" },
        { file: "src/router.ts", result: "survived" },
      ],
    );
    const faultEv = audit.evidence.find((e) => e.component === "app" && e.condition === "faults")!;
    faultEv.estimate = calibratedFaultEstimate({
      caught: 0,
      decided: 10,
      rule: AR01_Q3_ESTIMATE_RULE,
      minForPass: AR01_Q3_MIN_FOR_PASS,
      reach,
    });
    const report = reportFor(audit);
    assert.equal(faultReachLine(report), "Fault reach: app: faults planted in 2 of 3 source files (0 of 3 verified reached by caught faults).");
  });
});

describe("Bug 2: persistentMissed faultId disambiguation on identical line text", () => {
  test("distinct survived sites with identical line text in the same file never collapse and stay stable across line shifts", () => {
    const baseSource = [
      "export function first(v: number) {",
      "  if (v <= 0) return null;",
      "  return v + 1;",
      "}",
      "export function second(v: number) {",
      "  if (v <= 0) return null;",
      "  return v + 2;",
      "}",
      "export function third(v: number) {",
      "  if (v <= 0) return null;",
      "  return v + 3;",
      "}",
    ].join("\n");

    const dir = makeTempGitRepo({ "src/store.ts": baseSource });
    try {
      const sites = allSites(dir, ["src/store.ts"], "ts");
      const guardSites = sites.filter((s) => s.before.includes("return null;") && s.operator === "boundary_flip");
      assert.equal(guardSites.length, 3, "fixture must produce 3 identical-line sites in src/store.ts");

      // Legacy faultId collides on all 3 identical lines.
      assert.equal(new Set(guardSites.map(faultId)).size, 1);

      // Disambiguated map assigns 3 unique deterministic 16-hex ids, preserving base faultId for occurrence 0.
      const idMap = siteFaultIdMap(sites);
      const ids = guardSites.map((s) => idMap.get(`${s.file}:${s.line}:${s.operator}`)!);
      assert.equal(new Set(ids).size, 3);
      for (const id of ids) assert.match(id, /^[0-9a-f]{16}$/);
      assert.equal(ids[0], faultId(guardSites[0]), "first occurrence keeps base faultId");
      assert.equal(ids[1], disambiguatedFaultId(guardSites[1], 1));
      assert.equal(ids[2], disambiguatedFaultId(guardSites[2], 2));

      // Even if legacy mutants arrive with colliding faultIds, reconciliation preserves all 3 distinct sites.
      const legacyMutants = guardSites.map((s) => ({
        faultId: faultId(s),
        file: s.file,
        line: s.line,
        operator: s.operator,
        before: s.before,
        result: "survived" as const,
      }));
      const rec1 = reconcilePersistentMissedSitesDisambiguated({
        prior: [],
        currentMutants: legacyMutants,
        currentSites: sites,
        auditId: "aud-1",
      });
      assert.equal(rec1.persistent.length, 3, "all 3 identical-line survived sites must remain distinct");
      assert.deepEqual(rec1.persistent.map((p) => p.line), guardSites.map((s) => s.line));

      // Also verify fallback without currentSites (e.g. legacy prior audit mutants) never collapses.
      const fromLegacy = missedSitesFromMutantsDisambiguated(legacyMutants, "aud-1");
      assert.equal(fromLegacy.length, 3);

      // Shift all lines down by 5 unrelated lines at the top of the file: all 3 faultIds must remain stable.
      const shiftedSource = ["// header 1", "// header 2", "// header 3", "// header 4", "// header 5", baseSource].join("\n");
      writeFileSync(join(dir, "src/store.ts"), shiftedSource);
      const shiftedSites = allSites(dir, ["src/store.ts"], "ts");
      const shiftedGuards = shiftedSites.filter((s) => s.before.includes("return null;") && s.operator === "boundary_flip");
      assert.equal(shiftedGuards.length, 3);
      assert.deepEqual(shiftedGuards.map((s) => s.line), guardSites.map((s) => s.line + 5));

      const shiftedIdMap = siteFaultIdMap(shiftedSites);
      const shiftedIds = shiftedGuards.map((s) => shiftedIdMap.get(`${s.file}:${s.line}:${s.operator}`)!);
      assert.deepEqual(shiftedIds, ids, "unrelated line shifts above must preserve all disambiguated faultIds");

      // Catching occurrence #1 resolves ONLY occurrence #1; occurrences #0 and #2 stay persisted with updated line numbers.
      const rec2 = reconcilePersistentMissedSitesDisambiguated({
        prior: rec1.persistent,
        currentMutants: [
          {
            faultId: shiftedIds[1],
            file: shiftedGuards[1].file,
            line: shiftedGuards[1].line,
            operator: shiftedGuards[1].operator,
            before: shiftedGuards[1].before,
            result: "caught",
          },
        ],
        currentSites: shiftedSites,
        auditId: "aud-2",
      });
      assert.deepEqual(rec2.resolved, [ids[1]]);
      assert.deepEqual(rec2.retired, []);
      assert.equal(rec2.persistent.length, 2);
      assert.deepEqual(rec2.persistent.map((p) => p.faultId), [ids[0], ids[2]]);
      assert.deepEqual(rec2.persistent.map((p) => p.line), [guardSites[0].line + 5, guardSites[2].line + 5]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("plantFaults + revealMutants preserves all surviving identical-line sites in persistentMissed", async () => {
    const repo = makeTempGitRepo({
      "package.json": JSON.stringify({ name: "dup-app", type: "module", scripts: { test: "node --test" } }),
      "src/store.js": [
        "export function a(x) {",
        "  if (x > 10) return null;",
        "  return 1;",
        "}",
        "export function b(x) {",
        "  if (x > 10) return null;",
        "  return 2;",
        "}",
        "export function c(x) {",
        "  if (x > 10) return null;",
        "  return 3;",
        "}",
      ].join("\n"),
      "test/store.test.js": 'import { a, b, c } from "../src/store.js";\nconsole.log(a, b, c);\n',
    });
    const workParent = mkdtempSync(join(tmpdir(), "mutation-ux-tree-"));
    const tree = join(workParent, "tree");
    mkdirSync(tree, { recursive: true });
    execFileSync("cp", ["-R", join(repo, "."), tree]);
    try {
      const rubric = loadRubric("2027-01");
      const audit = makeAudit({ id: "aud-dup-e2e", rubric: "2027-01", components: [{ id: "app", share: 1 }] });
      audit.repo.commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      audit.profile!.components[0].path = ".";
      audit.profile!.components[0].manifest = "package.json";
      audit.evidence = [];
      audit.mutants = [];
      const testCmd = { id: "cmd-app-test", kind: "test" as const, component: "app", cwd: ".", command: "node --test", source: "package.json", reason: "test", timeoutSec: 30 };
      audit.contract = [testCmd];
      const ex: Executor = {
        root: tree,
        where: "container",
        strength: "clean_replay",
        image: null,
        imageSource: "audit",
        exec: async () => ({ exitCode: 0, timedOut: false, durationMs: 5, output: "# pass 1\n# fail 0\n" }),
        offline: () => true,
        networkOff: true,
        close() {},
      };
      await plantFaults(audit, repo, tree, ex, rubric, testCmd, newBudget(5, 10), () => {});
      revealMutants(audit, tree, repo);

      const survived = audit.mutants.filter((m) => m.result === "survived");
      const faultEv = audit.evidence.find((e) => e.condition === "faults")!;
      const est = faultEv.estimate as CalibratedFaultEstimate;
      assert.ok(survived.length >= 3, `expected >= 3 survived mutants, got ${survived.length}`);
      assert.equal(est.persistentMissed?.length, survived.length, "persistentMissed must match every distinct survived site");
      assert.equal(new Set(est.persistentMissed?.map((p) => p.faultId)).size, survived.length);
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(workParent, { recursive: true, force: true });
    }
  });
});

describe("Bug 3: clean word-boundary evidence summary truncation", () => {
  test("truncateSummary never slices mid-number or mid-word and appends ellipsis when clipped", () => {
    const sample = "caught 8 of 23 planted faults (35%): weak, at most 56% with 97.5% confidence; each ran only the tests that import its file; missed: 15 (the sealed report says where)";
    // Short enough for max=240: kept completely intact.
    assert.equal(truncateSummary(sample, 240), sample);
    // At max=134 (right inside "15"): must NOT clip to "missed: 1" or "missed: 1…".
    const clippedAtNumber = truncateSummary(sample, 134);
    assert.ok(clippedAtNumber.endsWith("…"), clippedAtNumber);
    assert.doesNotMatch(clippedAtNumber, /missed:\s*1…?$/);
    assert.ok(clippedAtNumber.length <= 134);
    // Mid-word cut falls back to preceding space + ellipsis.
    assert.equal(truncateSummary("alpha beta gamma delta", 15), "alpha beta…");
    // Exact word fit at budget keeps the word whole.
    assert.equal(truncateSummary("alpha 15 beta", 9), "alpha 15…");
  });

  test("report.md Evidence log truncates long summaries at word boundaries with ellipsis and preserves short fault counts", () => {
    const audit = makeAudit({
      id: "aud-trunc",
      rubric: "2027-01",
      components: [{ id: "app", share: 1, faults: "fail" }],
    });
    const faultEv = audit.evidence.find((e) => e.condition === "faults")!;
    const longMissed = Array.from({ length: 15 }, (_, i) => `swap_return at src/store.ts:${100 + i * 20}`).join(", ");
    faultEv.summary = `caught 15 of 30 planted faults (50%): weak, at most 68% with 97.5% confidence; missed: ${longMissed}`;

    const rubric = loadRubric("2027-01");
    const report = reportFor(audit);
    const md = renderMarkdown(report, rubric);
    const evLine = md.split("\n").find((l) => l.startsWith(`| \`${faultEv.id}\` |`))!;
    assert.ok(evLine, "expected Evidence log row");
    assert.match(evLine, /… \|$/, "clipped Evidence log cell must end with ellipsis");
    // Must never end with a partial line number or half-word before the ellipsis.
    assert.doesNotMatch(evLine, /:\d{1,2}… \|$/, "must not cut mid-line-number");
  });
});

describe("Bug 4: co-blocking Level 2 impact consistency", () => {
  test("co-blocking Level 2 items report their shared active change share instead of 0% alongside 100% of recent changes", () => {
    const rubric = loadRubric("2027-01");
    const stale = [instruction("fail", "pnpm test", "uses pnpm, but the repo uses npm")];
    const audit = makeAudit({
      id: "aud-coblock",
      rubric: "2027-01",
      components: [{ id: "app", share: 1, faults: "fail" }],
      instructions: stale,
    });
    const comps = audit.profile!.components;
    const states = new Map(comps.map((c) => [c.id, componentStates(audit, rubric, c.id)]));
    const rm = updateRoadmap(null, {
      audit,
      rubric,
      components: comps,
      states,
      active: activeComponents(rubric, comps, []),
      outcomes: null,
    });

    assert.deepEqual(validateAgainst("roadmap", rm.roadmap), []);
    const faultsItem = rm.roadmap.items.find((i) => i.id === "faults:app")!;
    const insItem = rm.roadmap.items.find((i) => i.id === "instructions:repo")!;
    assert.equal(faultsItem.impact, 1, "co-blocking faults:app must reflect 100% shared impact, not 0");
    assert.equal(insItem.impact, 1, "co-blocking instructions:repo must reflect 100% shared impact, not 0");
    assert.match(faultsItem.unlocks, /together with/);
    assert.match(faultsItem.risk?.rationale ?? "", /100% of recent changes/);

    const riskText = renderRoadmapRisk(rm.roadmap);
    assert.match(riskText, /impact 100% \(shared\)/);

    const report = reportFor(audit);
    assert.deepEqual(validateAgainst("report", report), []);
    const md = renderMarkdown(report, rubric);
    assert.match(md, /100% shared/);
    assert.doesNotMatch(md, /effort (small|medium|large), 0%/);
    for (const p of report.matrix.points.filter((x) => ["faults:app", "instructions:repo"].includes(x.itemId))) {
      assert.equal(p.impact, 1);
      assert.equal(p.y, 0.75);
    }
  });
});

describe("Bug 5: readiness status Ask avoids bare 'in .' for root components", () => {
  test("pre-seal status uses clean repo-root wording when mutant files are withheld, while sealed report expands concrete file paths", () => {
    const repo = makeTempGitRepo({
      "package.json": JSON.stringify({ name: "root-app", type: "module", scripts: { test: "node --test" } }),
      "src/store.js": "export function add(a, b) {\n  if (a > 0) return a + b;\n  return b;\n}\n",
      "test/store.test.js": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/store.js";\ntest("runs", () => assert.equal(typeof add(1, 2), "number"));\n',
    });
    try {
      const init = readiness(repo, ["init", "--tier", "local-exec"]);
      assert.equal(init.code, 0, init.out);
      const scan = readiness(repo, ["scan"]);
      assert.equal(scan.code, 0, scan.out);

      // Inject a pre-seal draft faults failure (mutants have NO file field before seal) and a long ev-012 summary.
      const loaded = loadDraft(repo);
      const draft = loaded.audit;
      const installCmd = draft.contract.find((c) => c.kind === "install");
      const testCmd = draft.contract.find((c) => c.kind === "test");
      draft.evidence.push(
        { id: "ev-010", checkId: "bootstrap.cold_replay", condition: "clean.install", component: "root-app", kind: "install", ...(installCmd ? { contractId: installCmd.id } : {}), strength: "clean_replay", where: "container", result: "pass", summary: "install passed", at: draft.createdAt },
        { id: "ev-011", checkId: "bootstrap.cold_replay", condition: "clean.test", component: "root-app", kind: "test", ...(testCmd ? { contractId: testCmd.id } : {}), strength: "clean_replay", where: "container", result: "pass", summary: "test passed (1 of 1 tests)", at: draft.createdAt },
        { id: "ev-012", checkId: "verify.behavioral_oracle", condition: "faults", component: "root-app", strength: "clean_replay", where: "container", result: "fail", summary: "caught 8 of 23 planted faults (35%): weak, at most 56% with 97.5% confidence; each ran only the tests that import its file; missed 15 (the sealed report says where)", at: draft.createdAt },
      );
      draft.mutants.push({ id: "mut-root-app-1", component: "root-app", result: "survived", exitCodes: [0] });
      saveDraft(paths(repo), draft);

      const status = readiness(repo, ["status"]);
      assert.equal(status.code, 0, status.out);
      assert.doesNotMatch(status.out, /in \. should be/, `status must not print bare 'in .':\n${status.out}`);
      assert.match(status.out, /what the untested behavior in the repo root should be/i, status.out);
      // Also verify Bug 3 in live CLI status output: "missed 15" is NOT clipped to "missed 1".
      assert.match(status.out, /missed 15/, status.out);
      assert.doesNotMatch(status.out, /missed 1\n/, status.out);

      // Once mutant files are revealed (as at seal time), concrete file paths expand cleanly.
      const revealed = makeAudit({
        id: "aud-revealed",
        rubric: "2027-01",
        components: [{ id: "root-app", share: 1, faults: "fail" }],
      });
      revealed.profile!.components[0].path = ".";
      revealed.mutants = [{ id: "mut-1", component: "root-app", file: "src/store.js", line: 2, operator: "boundary_flip", before: "if (a > 0) return a + b;", after: "if (a >= 0) return a + b;", result: "survived", exitCodes: [0] }];
      const sealedReport = reportFor(revealed);
      assert.match(sealedReport.executive.ask, /src\/store\.js/);
      assert.doesNotMatch(sealedReport.executive.ask, /in \. should be/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
