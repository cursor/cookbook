import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { weakening, weakeningFlags, weakeningText } from "../skill/agent-readiness/scripts/lib/diff.ts";
import { level3Run } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { outcomeYardstick } from "../skill/agent-readiness/scripts/lib/model.ts";
import { evidenceLabel, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { sealStatusFor } from "../skill/agent-readiness/scripts/lib/seal.ts";
import type { HistoryLine } from "../skill/agent-readiness/scripts/lib/types.ts";
import { releaseManifest, skillDigest } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { makeAudit, reportFor, stats } from "./helpers.ts";

const rubric = loadRubric("2026-12-beta");

function repoWith(files: Record<string, string>): { dir: string; commit: (files: Record<string, string | null>) => string; first: string } {
  const dir = mkdtempSync(join(tmpdir(), "report-labels-"));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  const write = (fs: Record<string, string | null>) => {
    for (const [rel, text] of Object.entries(fs)) {
      if (text === null) execFileSync("rm", ["-f", join(dir, rel)]);
      else {
        mkdirSync(join(dir, rel, ".."), { recursive: true });
        writeFileSync(join(dir, rel), text);
      }
    }
    git("add", "-A");
    git("commit", "-qm", "change");
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const first = write(files);
  return { dir, commit: write, first };
}

describe("evidence rows say where they ran (architecture review 5a)", () => {
  test("a row from a disposable VM reads 'ran on a disposable VM', never 'ran in a clean container'", () => {
    assert.equal(evidenceLabel(rubric, { strength: "clean_replay", where: "disposable_vm" }), "ran on a disposable VM");
    assert.equal(evidenceLabel(rubric, { strength: "clean_replay", where: "container" }), "ran in a clean container");
    const audit = makeAudit({ components: [{ id: "app", share: 1, where: "disposable_vm" }] });
    const rows = reportFor(audit).details.evidence.filter((e) => e.where !== "not run" && audit.evidence.find((x) => x.id === e.id)?.where === "disposable_vm");
    assert.ok(rows.length > 0);
    for (const r of rows) assert.equal(r.where, "ran on a disposable VM", r.id);
  });
});

describe("Levels 3 and 4 show what they are measured against (architecture review 7)", () => {
  test("the yardstick names the team's targets and the agent-PR filter, and says when targets aren't recorded", () => {
    const targets = { mergeRate: 0.7, firstPass: 0.6, maxChangesRequested: 0.3, minAgentPrs: 20 };
    assert.equal(
      outcomeYardstick(targets, "head branch starting with cursor/", rubric),
      "Levels 3 and 4 are measured against the team's targets: a merge rate of at least 70%, a first-time CI pass rate of at least 60% and change requests on at most 30% of agent PRs, over at least 20 agent PRs; agent PRs are the ones matched by head branch starting with cursor/",
    );
    assert.match(outcomeYardstick(null, null, rubric), /targets, which aren't recorded in this roadmap .*readiness roadmap targets.*; agent PRs are the ones the outcomes step's filter matches/);
    assert.doesNotMatch(outcomeYardstick(targets, null, rubric), /\bnot met\b|\bmet\b/, "it names the yardstick, never a result");
  });

  test("the report carries it beside the Level 3 and 4 rows", () => {
    const legacy = reportFor(makeAudit({ rubric: "2026-12-beta", components: [{ id: "app", share: 1 }] }));
    assert.match(legacy.details.levelRules.levels3and4 ?? "", /^Levels 3 and 4 are measured against the team's targets/);
    const current = reportFor(makeAudit({ rubric: "2027-01", components: [{ id: "app", share: 1 }] }));
    assert.match(current.details.levelRules.levels3and4 ?? "", /^Level 3 is scored on held-out Q6/);
  });

  test("a window from an audit whose clock SA_READINESS_NOW set never counts toward a production Level 4", () => {
    const control = stats(40, 35, 30, 5);
    const window = (id: string, w: string, extra: Partial<HistoryLine> = {}): HistoryLine => ({ id, kind: "audit", date: w.slice(-10), commit: "x", rubric: "2026-12-beta", scriptsDigest: "x", result: "sealed", levels: { web: 3 }, repoLevel: 3, scenarioLevels: {}, shares: { web: 1 }, active: ["web"], seedPinned: false, outcomes: { window: w, agent: stats(20, 18, 16, 2), control, byComponent: { web: stats(20, 18, 16, 2) }, source: "gh" }, ...extra });
    const history = [window("a1", "2026-09-01 to 2026-09-30"), window("a2", "2026-10-01 to 2026-10-31", { clockPinned: true })];
    assert.equal(level3Run(history, "web", { production: true }).length, 0, "the shifted-clock window ends the run");
    assert.equal(level3Run(history, "web", { production: false }).length, 2, "an eval run still reads both");
  });
});

describe("the weakened-test check says what it can't read, and flags waiver and config changes (architecture review 8, 12)", () => {
  test("a Go repo's deleted test file is seen, and skip markers are said to be unchecked for Go", () => {
    const r = repoWith({ "go.mod": "module x\n", "store/store.go": "package store\n", "store/store_test.go": "package store\n" });
    const to = r.commit({ "store/store_test.go": null, "go.sum": "x v1\n" });
    const w = weakening(r.dir, r.first, to, ["go"]);
    assert.deepEqual(w.deletedTestFiles, ["store/store_test.go"]);
    assert.deepEqual(w.lockfileChanged, ["go.sum"]);
    assert.deepEqual(w.notChecked, ["Go"]);
    const text = weakeningText(w);
    assert.match(text, /No skip markers were added in the languages checked\. Removed test cases and skip markers are not checked for Go\./);
    assert.ok(weakeningFlags(w).includes("deleted test files"));
  });

  test("a JavaScript repo keeps the all-clear, with no 'not checked' note", () => {
    const r = repoWith({ "package.json": "{}", "src/a.test.js": "test('a', () => {});\n" });
    const to = r.commit({ "src/a.test.js": "test('a', () => {});\ntest('b', () => {});\n" });
    const text = weakeningText(weakening(r.dir, r.first, to, ["js"]));
    assert.match(text, /No skip markers were added\./);
    assert.doesNotMatch(text, /not checked for/);
  });

  test("a change to the committed waivers or command config is flagged in diff and in the report's weakening text", () => {
    const r = repoWith({ "package.json": "{}" });
    const to = r.commit({ ".agent-readiness/waivers.json": "{\"waivers\":[]}\n", ".agent-readiness/config.json": "{}\n" });
    const w = weakening(r.dir, r.first, to, ["js"]);
    assert.deepEqual(w.auditFilesChanged.sort(), [".agent-readiness/config.json", ".agent-readiness/waivers.json"]);
    assert.ok(weakeningFlags(w).some((f) => /waivers\.json/.test(f) && /config\.json/.test(f)));
    assert.match(weakeningText(w), /Changed, so a level may have risen without a test changing: .*waivers\.json/);
  });
});

describe("the safety check says where install hooks aren't read (architecture review 8)", () => {
  test("a Go component's safety result names Go as not checked; a Node-only repo's doesn't", () => {
    const go = makeAudit({ components: [{ id: "svc", share: 1 }] });
    go.profile!.components[0].language = "go";
    const safety = (a: typeof go) => reportFor(a).details.checks.find((c) => c.id === "safety.execution_boundary")!.result;
    assert.match(safety(go), /install hooks and deploy scripts in manifests are not checked for Go/);
    assert.doesNotMatch(safety(makeAudit({ components: [{ id: "app", share: 1 }] })), /not checked/);
  });
});

describe("the manifest names a release candidate until the tag exists (architecture review 21)", () => {
  test("the seal status reflects whether the bundled manifest is a release candidate", () => {
    const manifest = releaseManifest();
    assert.ok(manifest, "bundled RELEASE.json should load");
    const isCandidate = Boolean(manifest.candidate);
    assert.match(
      sealStatusFor(skillDigest(), false),
      isCandidate
        ? /^Scripts match the agent-readiness-v[\d.]+ release candidate manifest bundled with this copy; that release isn't tagged yet, and the seal is an unkeyed digest/
        : /^Scripts match the agent-readiness-v[\d.]+ manifest bundled with this copy; the published release isn't checked here, and the seal is an unkeyed digest/,
    );
  });
});
