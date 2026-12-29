import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { inventory } from "../skill/agent-readiness/scripts/lib/assets.ts";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { componentLevel, partialCoverage, statesOf, targetsMet } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { TYPE_CANARIES, typeCanarySite, withCanary } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { computeOutcomes, matchReverts, stats } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { updateRoadmap, watchFor } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { compareRubricVersions, latestRubricVersion, listRubricVersions, loadRubric, resolveRubricDelta, rubricDigest, rubricDir } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { compareSemver, compareUpstreamRelease, latestReleaseTag, parseSemver } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { CANARY_MISSING, componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { compute } from "../skill/agent-readiness/scripts/lib/seal.ts";
import { staticSignals } from "../skill/agent-readiness/scripts/lib/signals.ts";
import type { Audit, Component, Evidence, PrRecord } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const next = loadRubric("2026-12-beta");
const beta = loadRubric("2026-11-beta");
const DAY = 86400000;

function gitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "readiness-1212-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "initial"], { cwd: dir });
  return dir;
}

const DONE_WHEN = ["commands", "faults", "instructions"];

describe("rubric 2026-12-beta", () => {
  test("is a frozen released rubric, and lists what changed", () => {
    assert.notEqual(latestRubricVersion(), "2026-12-beta");
    assert.equal((next.changes ?? []).length, 18);
    assert.match(next.changes!.at(-1)!, /^Amended Nov 28, 2026 \(0\.2\.1\): offline tests at Level 2/);
  });

  test("is written as JSON.stringify(rubric, null, 2), so a reformat never moves its digest", () => {
    const text = readFileSync(join(rubricDir(), "2026-12-beta.json"), "utf8");
    assert.equal(JSON.stringify(JSON.parse(text), null, 2) + "\n", text);
  });

  test("changes only the type-check canary, the revert window, where a pass proves Level 1, the fault estimate, secret classes, instruction severities, three templates, three done-whens, one check's why, the not-assessed list, the unowned share, the folder-name hint's share, the Level 0 attribution rule, part 1's narration limits, the clean-environment labels, and (Nov 28) the Level 3 owner, not-yet-measured outcomes and the lockfile condition's scope, and the offline condition", () => {
    const strip = (r: typeof next) => {
      const c = structuredClone(r) as Partial<typeof next> & Record<string, unknown>;
      delete c.version;
      delete c.changes;
      delete c.canary;
      delete c.proof;
      delete c.safety;
      delete c.severities;
      delete c.attribution;
      const { owner: _o, unmeasured: _u, ...level3 } = r.level3;
      c.level3 = level3;
      c.scale = r.scale.map((x) => (x.level === 3 ? { ...x, meaning: x.meaning.replace(/, and the repo has a recorded owner\.$/, ".") } : x));
      const { killRate: _k, estimate: _e, caughtRuns: _r, scoped: _s, identity: _i, timeoutFactor: _t, minRunSec: _m, ...mutation } = r.mutation;
      c.mutation = mutation as typeof r.mutation;
      c.outcomes = { ...r.outcomes, revertDays: undefined, metrics: r.outcomes.metrics.filter((m) => m !== "reverted_within_days") };
      const { "commands:canary": _c, drive: _d, "safety:secret": _s2, "safety:review": _s3, "clean.offline": _off, ...templates } = r.templates;
      templates.owner = { ...templates.owner, why: templates.owner.why.replace(/ Level 3 needs a recorded owner\.$/, "") };
      c.level2 = r.level2.filter((k) => k !== "clean.offline");
      c.scenarios = r.scenarios.map((x) => ({ ...x, level2: x.level2.filter((k) => k !== "clean.offline") }));
      // The done-when and the step that proves it, for the steps whose done-when names a new audit.
      for (const id of DONE_WHEN) templates[id] = { ...templates[id], doneWhen: "", steps: templates[id].steps.map((s) => (/^Prove it/.test(s.title) ? { ...s, detail: "" } : s)) };
      // The Level 1 install no longer says "from the lockfile": a lockfile gates only the repo-wide scenario.
      templates["clean.install"] = { ...templates["clean.install"], title: templates["clean.install"].title.replace("install in a clean environment", "install from the lockfile in a clean container") };
      c.templates = templates;
      c.checks = r.checks.map((k) => (k.id === "verify.canonical_interface" ? { ...k, why: "" } : k));
      c.notAssessed = r.notAssessed.filter((n) => n !== "Whether the lint command catches anything");
      c.components = { ...r.components, unowned: undefined, satelliteHintShare: undefined };
      c.part1 = { maxHeadlineWords: r.part1.maxHeadlineWords, maxGaps: r.part1.maxGaps, bannedTerms: r.part1.bannedTerms };
      c.conditions = Object.fromEntries(Object.entries(r.conditions).filter(([k]) => k !== "clean.offline").map(([k, v]) => [k, { ...v, label: v.label.replace(/^installs in a clean environment$/, "installs from the lockfile in a clean environment").replace("in a clean environment", "in a clean container"), scope: k === "lockfile" ? "repo" : v.scope }])) as typeof r.conditions;
      return JSON.parse(JSON.stringify(c));
    };
    assert.deepEqual(strip(next), strip(beta));
    assert.deepEqual([next.canary?.typecheck, next.outcomes.revertDays, beta.canary, beta.outcomes.revertDays], [true, 14, undefined, undefined]);
    assert.deepEqual([next.proof?.environments, beta.proof], [["container", "disposable_vm"], undefined]);
    assert.deepEqual([next.mutation.killRate, beta.mutation.killRate, next.mutation.caughtRuns, next.mutation.scoped, next.mutation.identity, next.severities?.instructions], [undefined, 0.6, 1, true, "fault", "agent_commands_and_paths"]);
    assert.deepEqual(next.safety?.blockingSecretClasses, ["provider_token", "private_key", "url_credential"]);
    assert.deepEqual(next.safety?.reviewSecretClasses, ["generic_assignment"]);
    assert.equal(Object.keys(next.templates).indexOf("safety:review"), Object.keys(next.templates).indexOf("safety:secret") + 1);
    assert.deepEqual(next.templates["safety:secret"].steps.map((s) => s.title), ["Rotate first", "Move the values out", "Prove it"]);
    assert.equal(Object.keys(next.templates).indexOf("drive"), Object.keys(next.templates).indexOf("delegate") + 1, "the drive step comes right after giving agents work");
    assert.deepEqual([next.components.unowned, next.components.satelliteHintShare, beta.components.unowned, beta.components.satelliteHintShare], ["counted", 0.5, undefined, undefined]);
    assert.deepEqual([next.level3.owner, next.level3.unmeasured, beta.level3.owner, beta.level3.unmeasured], ["required", "not_measured", undefined, undefined]);
    assert.match(next.changes!.at(-1)!, /^Amended Nov 28, 2026/);
    assert.deepEqual([next.attribution, beta.attribution], [{ level0: "attributed", reruns: ["network", "tool"] }, undefined]);
    assert.deepEqual([next.part1.maxHeadlineWords, next.part1.maxGapWords, next.part1.levelNames, beta.part1.maxGapWords], [40, undefined, undefined, 22]);
    assert.deepEqual([next.conditions.lockfile.scope, beta.conditions.lockfile.scope], ["component", "repo"]);
    assert.deepEqual(["clean.install", "clean.build", "clean.test"].map((c) => next.conditions[c as keyof typeof next.conditions].label), ["installs in a clean environment", "builds in a clean environment", "passes every test in a clean environment"]);
    assert.deepEqual(next.conditions["clean.offline"], { check: "bootstrap.cold_replay", scope: "component", label: "tests pass with the network cut" });
    assert.deepEqual([next.level2, beta.level2.includes("clean.offline")], [["clean.offline", "commands", "faults", "instructions", "safety"], false]);
    assert.deepEqual(next.scenarios.filter((x) => x.level2.includes("clean.offline")).map((x) => x.id), ["bug_fixes", "features", "repo_wide"], "every scenario with planted faults, and not the first PR");
  });

  // Production-readiness review B6: the printed bar has to be the rule the estimate applies, and the
  // re-audit step has to say what mutation.identity "fault" does.
  test("each done-when names a new audit and the faults step states the estimate's own bar", () => {
    for (const id of DONE_WHEN) {
      const t = next.templates[id];
      assert.doesNotMatch(`${t.doneWhen} ${t.steps.map((s) => s.detail).join(" ")}`.replace(/Run `readiness run --component \{component\}` and read/, ""), /readiness run/, `${id}: a done-when never depends on host mode`);
      assert.match(t.doneWhen, /new audit|audit after the change/, id);
    }
    const faults = next.templates.faults;
    assert.match(faults.doneWhen, /rates \{component\}'s tests strong: at least 60% of planted faults caught, over enough faults to be sure/);
    assert.doesNotMatch(faults.doneWhen, /catches at least 60% of the faults/, "60% of too few faults is inconclusive, so it can't be the bar");
    const prove = faults.steps.find((s) => /new audit/.test(s.title))!.detail;
    assert.doesNotMatch(prove, /plants different faults/);
    assert.match(prove, /never redraws them/);
    assert.match(prove, /missed again first/);
    assert.equal(next.mutation.identity, "fault", "the step's wording holds only while faults are ranked by their own identity");
  });

  test("changes no component holds count toward partial coverage, where 2026-11-beta leaves them out", () => {
    const comps = [{ id: "app", path: "app", language: "ts", manifest: "app/package.json", scripts: {}, changes: 7, changeShare: 0.7, assessed: true }] as Component[];
    const ownership = { changes: 10, unowned: 3, unownedShare: 0.3, unownedTop: ["docs/"], counted: true };
    assert.deepEqual(partialCoverage(next, comps, ownership), { partial: true, unassessedShare: 0.3 });
    assert.deepEqual(partialCoverage(beta, comps, { ...ownership, counted: false }), { partial: false, unassessedShare: 0 });
  });
});

describe("revert rate (reported, never scored)", () => {
  const now = Date.now();
  const iso = (daysAgo: number) => new Date(now - daysAgo * DAY).toISOString();
  const pr = (n: number, head: string, extra: Partial<PrRecord> = {}): PrRecord => ({ number: n, headRefName: head, author: "someone", labels: [], createdAt: iso(20), mergedAt: iso(18), state: "MERGED", files: ["app/x.js"], firstCheck: "success", changesRequested: false, revertedAt: null, ...extra });
  const filter = { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] };
  const comps = () => makeAudit({ components: [{ id: "app", share: 1 }] }).profile!.components;

  test("counts merged PRs reverted within revertDays of merging, for agent and other PRs alike", () => {
    const prs = [
      pr(1, "cursor/a", { revertedAt: iso(17), revertedBy: "#9" }),
      pr(2, "cursor/b", { revertedAt: iso(1), revertedBy: "commit 1a2b3c4" }),
      pr(3, "cursor/c"),
      pr(4, "cursor/d", { mergedAt: null, state: "OPEN" }),
      pr(5, "feature/e", { revertedAt: iso(16) }),
      pr(6, "feature/f"),
    ];
    const o = computeOutcomes(prs, comps(), next, filter, 30, "file");
    assert.deepEqual([o.agent.reverted, o.agent.revertKnown], [1, 3], "#2 was reverted 17 days after merging, past the 14-day window; the open PR isn't counted");
    assert.deepEqual([o.control.reverted, o.control.revertKnown], [1, 2]);
    assert.deepEqual(o.reverts, { days: 14, agent: [{ number: 1, by: "#9" }], mergedRecently: 0 });
  });

  test("without revert fields, or under an older rubric, nothing is counted as not reverted", () => {
    const bare = [pr(1, "cursor/a", { revertedAt: undefined }), pr(2, "feature/b", { revertedAt: undefined })];
    const o = computeOutcomes(bare, comps(), next, filter, 30, "file");
    assert.equal(o.agent.revertKnown, undefined);
    assert.equal(o.reverts?.unavailable, "the recorded PR file has no revertedAt fields");
    const old = computeOutcomes([pr(1, "cursor/a", { revertedAt: iso(17) })], comps(), beta, filter, 30, "file");
    assert.deepEqual([old.agent.reverted, old.reverts], [undefined, undefined]);
    assert.match(watchFor("reverted", "repo", o, next).baseline, /^not measured \(the recorded PR file has no revertedAt fields\)$/);
  });

  test("matches revert PR bodies and titles and revert commits, only after the merge", () => {
    const targets = [
      { number: 10, title: "Fix rounding", mergedAt: "2026-11-01T00:00:00Z", mergeSha: "aaaaaaa1111111111111111111111111111111aa" },
      { number: 11, title: "Add retries", mergedAt: "2026-11-02T00:00:00Z", mergeSha: "bbbbbbb2222222222222222222222222222222bb" },
      { number: 12, title: "Cache totals", mergedAt: "2026-11-03T00:00:00Z", mergeSha: "ccccccc3333333333333333333333333333333cc" },
      { number: 13, title: "Other repo's", mergedAt: "2026-11-03T00:00:00Z", mergeSha: null },
    ];
    const found = matchReverts(
      "example-org/shop",
      targets,
      [
        { number: 20, title: "Revert \"Fix rounding\"", body: "Reverts example-org/shop#10\n\nBroke checkout.", mergedAt: "2026-11-04T00:00:00Z" },
        { number: 21, title: "Revert \"Add retries\"", body: "Retries looped.", mergedAt: "2026-11-05T00:00:00Z" },
        { number: 22, title: "Revert upstream", body: "Reverts other-org/shop#13", mergedAt: "2026-11-05T00:00:00Z" },
      ],
      [
        { oid: "ddddddd4444444444444444444444444444444dd", message: "Revert \"Cache totals\"\n\nThis reverts commit ccccccc3333333333333333333333333333333cc.", committedDate: "2026-11-06T00:00:00Z" },
        { oid: "eeeeeee5555555555555555555555555555555ee", message: "Revert an older change\n\nThis reverts commit aaaaaaa1.", committedDate: "2026-10-01T00:00:00Z" },
      ],
    );
    assert.deepEqual(Object.fromEntries(found), {
      10: { at: "2026-11-04T00:00:00Z", by: "#20" },
      11: { at: "2026-11-05T00:00:00Z", by: "#21" },
      12: { at: "2026-11-06T00:00:00Z", by: "commit ddddddd" },
    });
  });

  test("no level or target reads it: a window with every agent PR reverted still meets the Level 3 targets", () => {
    const agent = { ...stats([pr(1, "cursor/a")], next, []), opened: 20, merged: 20, firstTimeCiPass: 20, firstTimeCiKnown: 20, reverted: 20, revertKnown: 20 };
    const control = { ...agent, reverted: 0 };
    assert.deepEqual(targetsMet(next, { mergeRate: 0.7, firstPass: 0.6, maxChangesRequested: 0.3, minAgentPrs: 20 }, { agent, control }), { met: true, reasons: [] });
  });

  test("part 3 shows the row, how reverts were found, and which agent PRs were reverted", () => {
    const prs = [pr(1, "cursor/a", { revertedAt: iso(17), revertedBy: "#9" }), ...Array.from({ length: 5 }, (_, i) => pr(2 + i, "cursor/b", { mergedAt: iso(3) })), ...Array.from({ length: 5 }, (_, i) => pr(10 + i, "feature/c"))];
    const audit = makeAudit({ rubric: "2026-12-beta", components: [{ id: "app", share: 1, faults: "pass" }] });
    audit.outcomes = computeOutcomes(prs, audit.profile!.components, next, filter, 30, "file");
    const r = reportFor(audit);
    assert.deepEqual(r.details.outcomes!.series.map((s) => s.reverted?.count), [1, 0]);
    const md = renderMarkdown(r, next);
    assert.match(md, /\| Reverted within 14 days \| 17% \(1 of 6\) \| 0% \(0 of 5\) \|/);
    assert.match(md, /these are detected reverts\. 5 of the merged agent PRs merged less than 14 days before the window ended, so they had less time to be reverted\. Reported only: no level or target uses it yet\. Reverted agent PRs: #1 \(by #9\)\./);
  });
});

describe("type-check canary", () => {
  const typecheck = (audit: Audit, result: "pass" | "fail" = "pass") => {
    audit.contract.push({ id: "cmd-app-typecheck", kind: "typecheck", component: "app", cwd: "app", command: "npm run typecheck", source: "package.json scripts.typecheck", reason: "typecheck", timeoutSec: 600 });
    audit.evidence.push({ id: "ev-080", checkId: "verify.canonical_interface", condition: "commands", component: "app", kind: "typecheck", contractId: "cmd-app-typecheck", strength: "clean_replay", where: "container", result, command: "npm run typecheck", summary: `typecheck ${result}`, at: audit.createdAt });
  };
  const canary = (audit: Audit, result: Evidence["result"], extra: Partial<Evidence> = {}) =>
    audit.evidence.push({ id: "ev-081", checkId: "verify.canonical_interface", condition: "commands", component: "app", strength: "clean_replay", where: "container", result, command: "npm run typecheck", summary: `canary ${result}`, canary: { kind: "typecheck", file: "app/src/a.ts", line: TYPE_CANARIES[0].line }, at: audit.createdAt, ...extra });
  const commands = (audit: Audit) => componentStates(audit, loadRubric(audit.rubric), "app").commands;
  const level = (audit: Audit) => componentLevel(loadRubric(audit.rubric), statesOf(componentStates(audit, loadRubric(audit.rubric), "app"))).level;

  test("a type-check that passes with the planted error in place doesn't meet the commands condition", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
    typecheck(audit);
    canary(audit, "fail", { summary: "the type-check (`npm run typecheck`) passed with a type error planted in app/src/a.ts, so it doesn't check that file" });
    assert.deepEqual([commands(audit).state, commands(audit).reason], ["not_met", "the type-check (`npm run typecheck`) passed with a type error planted in app/src/a.ts, so it doesn't check that file"]);
    assert.equal(level(audit), 1);
    const r = reportFor(audit);
    assert.deepEqual(r.roadmap.items.filter((i) => i.status === "next" && i.id !== "owner").map((i) => i.id), ["commands:canary:app"]);
    assert.match(r.actions[0].title, /^Make app's type-check cover app\/src\/a\.ts$/);
    assert.match(r.executive.headline, /its type-check passes with a type error planted in the code/);
    const why = r.explanations!.find((e) => e.subject === "app: build, lint, type-check and test commands pass")!;
    assert.match(why.rule, /counts only once it fails on a known type error the audit adds/);
  });

  test("one that failed on it and passed again meets it; with no file to plant in, the exit code alone decides", () => {
    const caught = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
    typecheck(caught);
    canary(caught, "pass");
    assert.deepEqual([commands(caught).state, commands(caught).reason], ["met", "2 commands pass, and the type-check failed on a planted type error"]);
    const exempt = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
    typecheck(exempt);
    canary(exempt, "not_run", { summary: "no type error was planted: app's tests import no TypeScript or Python file, so its type-check counts on its exit code alone", canary: { kind: "typecheck", file: null, exempt: true } });
    assert.equal(commands(exempt).state, "met");
    assert.match(commands(exempt).reason, /counts on its exit code alone$/);
    assert.equal(level(exempt), 2);
  });

  test("an unfinished canary leaves it unproven, a blocked one blocked, and a failing type-check decides alone", () => {
    const missing = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
    typecheck(missing);
    assert.deepEqual([commands(missing).state, commands(missing).reason], ["unknown", CANARY_MISSING]);
    const blocked = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
    typecheck(blocked);
    canary(blocked, "not_run", { blocked: "the time budget ran out" });
    assert.equal(commands(blocked).state, "blocked");
    const failing = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
    typecheck(failing, "fail");
    assert.deepEqual([commands(failing).state, commands(failing).reason], ["not_met", "typecheck fail"]);
  });

  test("released rubrics ignore it: under 2026-11-beta exit 0 is still enough", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }], rubric: "2026-11-beta" });
    typecheck(audit);
    canary(audit, "fail");
    assert.equal(commands(audit).state, "met");
  });

  test("goes in the most recently changed TypeScript or Python file the tests import, keeping its line endings", () => {
    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "shop", type: "module", scripts: { test: "node --test", typecheck: "tsc" } }),
      "package-lock.json": "{}",
      "tsconfig.json": "{}",
      "src/old.ts": "export const a = 1;\n",
      "src/types.d.ts": "export type T = number;\n",
      "test/a.test.ts": 'import { a } from "../src/old.ts";\nimport { b } from "../src/new.ts";\n',
      "src/new.ts": "export const b = 2;\r\n",
    });
    const env = { ...process.env, GIT_AUTHOR_DATE: "2030-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" };
    writeFileSync(join(repo, "src/new.ts"), "export const b = 3;\r\n");
    execFileSync("git", ["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", "commit", "-qam", "change new"], { cwd: repo, env });
    const comp = buildProfile(repo, repo, next).components[0];
    const site = typeCanarySite(repo, repo, comp);
    assert.deepEqual(site, { file: "src/new.ts", line: TYPE_CANARIES[0].line });
    assert.equal(withCanary("export const b = 3;\r\n", site!.line), `export const b = 3;\r\n${site!.line}\r\n`);
    assert.equal(withCanary("x = 1", "y"), "x = 1\ny\n");
    const js = gitRepo({ "package.json": JSON.stringify({ name: "lib", scripts: { test: "node --test" } }), "package-lock.json": "{}", "src/a.js": "export const a = 1;\n", "test/a.test.js": 'import { a } from "../src/a.js";\n' });
    assert.equal(typeCanarySite(js, js, buildProfile(js, js, next).components[0]), null, "JavaScript gets no canary: a type-check of its .d.ts files would fail it unfairly");
  });
});

describe("a scripted way to drive the app (informational)", () => {
  const signal = (repo: string) => {
    const profile = buildProfile(repo, repo, next);
    return staticSignals(repo, profile, discoverContract(profile, repo, next, [])).find((s) => s.id === "drive_app")!;
  };
  const app = { "package.json": JSON.stringify({ name: "web", scripts: { test: "vitest run", dev: "vite" } }), "package-lock.json": "{}", "src/a.js": "export const a = 1;\n" };

  test("an app with nothing to drive it is a gap, a library has nothing to drive, and a harness or verify skill counts", () => {
    const bare = signal(gitRepo(app));
    assert.deepEqual([bare.found, bare.undriven], [false, [{ id: "web", surface: "a `dev` script" }]]);
    assert.match(bare.detail, /^none: no unified driver CLI, policy driveCommand, control-ui\/control-cli harness, Playwright\/Cypress\/WebdriverIO specs, verify skill, smoke script or terminal harness, though there is an app to run in web \(a `dev` script\)$/);
    const lib = signal(gitRepo({ "package.json": JSON.stringify({ name: "lib", scripts: { test: "node --test" } }), "package-lock.json": "{}", "src/a.js": "export const a = 1;\n" }));
    assert.equal(lib.found, null);
    const pw = signal(gitRepo({ ...app, "playwright.config.ts": "export default {};\n" }));
    assert.deepEqual([pw.found, pw.detail, pw.undriven], [true, "Playwright config (playwright.config.ts)", undefined]);
    const skill = gitRepo({ ...app, ".cursor/skills/verify-web/SKILL.md": "---\nname: verify-web\ndescription: Drive the web app.\n---\n\n## Launch\n", ".cursor/skills/verify-web/features/checkout.md": "# Checkout\n", ".cursor/skills/verify-web/features/login.md": "# Login\n" });
    assert.deepEqual([signal(skill).found, signal(skill).detail], [true, "a verify skill with a feature map of 2 features (.cursor/skills/verify-web/SKILL.md)"]);
    assert.match(inventory(skill, skill, []).find((a) => a.path === ".cursor/skills/verify-web/SKILL.md")!.status, /; a verify skill, with a feature map of 2 features$/);
    const drafted = signal(gitRepo({ ...app, ".cursor/skills/verify/SKILL.md": "---\nname: verify\ndescription: Commands.\n---\n\n## Verify\n" }));
    assert.equal(drafted.found, false, "the audit's own drafted verify skill only runs commands, so it doesn't drive the app");
  });

  test("adds a later roadmap step after giving agents work, sets no level, and isn't in released rubrics", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
    audit.signals = [{ id: "drive_app", label: "A scripted way to drive the app", found: false, detail: "none", undriven: [{ id: "app", surface: "a `dev` script" }] }];
    const r = reportFor(audit);
    assert.equal(r.maturity.level, 2);
    const ids = r.roadmap.items.map((i) => i.id);
    assert.ok(ids.indexOf("drive:app") > ids.indexOf("delegate:app"), ids.join(", "));
    const step = r.roadmap.items.find((i) => i.id === "drive:app")!;
    assert.deepEqual([step.status, step.level, step.title], ["later", null, "Give agents a way to drive app"]);
    assert.ok(!r.actions.some((a) => a.itemId === "drive:app"), "never one of part 1's actions");
    assert.match(renderMarkdown(r, next), /Only the drive-the-app signal can add a roadmap step: a later one, for a component already at Level 2\./);
    const older = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }], rubric: "2026-11-beta" });
    older.signals = audit.signals;
    assert.ok(!reportFor(older).roadmap.items.some((i) => i.id === "drive:app"), "released rubrics have no drive step");
  });

  test("the step closes once the next audit finds a way to drive the component", () => {
    const ctx = (signals: Audit["signals"]) => {
      const audit = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
      audit.signals = signals;
      const c = compute(audit, next, [], null);
      return { audit, rubric: next, components: audit.profile!.components, states: c.states, active: c.active, outcomes: null };
    };
    const first = updateRoadmap(null, ctx([{ id: "drive_app", label: "A scripted way to drive the app", found: false, detail: "none", undriven: [{ id: "app", surface: "a `dev` script" }] }])).roadmap;
    assert.equal(first.items.find((i) => i.id === "drive:app")?.status, "later");
    const second = updateRoadmap(first, ctx([{ id: "drive_app", label: "A scripted way to drive the app", found: true, detail: "Playwright config (playwright.config.ts)" }])).roadmap;
    assert.equal(second.items.find((i) => i.id === "drive:app")?.status, "done");
  });
});

describe("version-ordered rubric loader and base-plus-delta store", () => {
  test("released rubrics keep exact byte digests untouched", () => {
    const expected: Record<string, string> = {
      "2026-10-alpha": "31fa515a4a6534af355c6eff1cee4265631560acf72705c6f7f3a2b13b8e903b",
      "2026-11-alpha": "a294a6f6484e43165327514a06f8ef4db3a01e97f4b01a0c1a31950822e7d302",
      "2026-11-beta": "94ab585ab38c8238bce13b4131db8ba1e9752ea1a56821619856a533b72d294a",
      "2026-12-beta": "1e5a8c061f7c064c5d0e0492a3103172d055cc6a3d04d7f545f32e3c8acdc917",
    };
    const versions = listRubricVersions();
    for (const [v, digest] of Object.entries(expected)) {
      assert.ok(versions.includes(v), `${v} must remain listed`);
      assert.equal(rubricDigest(v), digest, `${v} digest must remain frozen`);
    }
  });

  test("orders final releases after prereleases and compares numeric suffixes numerically", () => {
    const ordered = [
      "2026-10-alpha",
      "2026-11-alpha",
      "2026-11-beta",
      "2026-12-beta",
      "2026-12",
      "2027-01-alpha",
      "2027-01-beta",
      "2027-01-beta.2",
      "2027-01-beta.10",
      "2027-01-rc1",
      "2027-01-rc2",
      "2027-01-rc10",
      "2027-01",
    ];
    const shuffled = [...ordered].reverse();
    assert.deepEqual(shuffled.sort(compareRubricVersions), ordered);
    assert.ok(compareRubricVersions("2026-12-beta", "2026-12") < 0, "final release beats beta (unlike string sort)");

    const dir = mkdtempSync(join(tmpdir(), "ar-rubric-order-"));
    for (const v of ["2026-12-beta", "2026-12"]) {
      writeFileSync(join(dir, `${v}.json`), JSON.stringify({ ...next, version: v }, null, 2) + "\n");
    }
    assert.equal(latestRubricVersion(dir), "2026-12");
  });

  test("resolves base-plus-delta rubrics with nested merges, array replacement, $delete, and cycle detection", () => {
    const dir = mkdtempSync(join(tmpdir(), "ar-rubric-delta-"));
    writeFileSync(join(dir, "2026-12-beta.json"), readFileSync(join(rubricDir(), "2026-12-beta.json"), "utf8"));
    const delta = {
      version: "2027-01",
      extends: "2026-12-beta",
      changes: ["First 0.3 rubric cut"],
      level2: [...next.level2, "lockfile"],
      outcomes: { windowDays: 28 },
      part1: { maxHeadlineWords: 45 },
      canary: { typecheck: { $delete: true } },
    };
    writeFileSync(join(dir, "2027-01.json"), JSON.stringify(delta, null, 2) + "\n");

    assert.equal(latestRubricVersion(dir), "2027-01");
    const resolved = loadRubric("2027-01", dir);
    assert.equal(resolved.version, "2027-01");
    assert.equal((resolved as unknown as Record<string, unknown>).extends, undefined);
    assert.deepEqual(resolved.changes, ["First 0.3 rubric cut"]);
    assert.ok(resolved.level2.includes("lockfile"));
    assert.equal(resolved.outcomes.windowDays, 28);
    assert.equal(resolved.outcomes.minRateN, next.outcomes.minRateN, "inherited sibling keys stay intact");
    assert.equal(resolved.part1.maxHeadlineWords, 45);
    assert.deepEqual(resolved.part1.bannedTerms, next.part1.bannedTerms);
    assert.equal(resolved.canary?.typecheck, undefined, "$delete removes an inherited optional key");

    const manual = resolveRubricDelta(next, delta);
    assert.deepEqual(resolved, manual);
    assert.equal(rubricDigest("2026-12-beta", dir), rubricDigest("2026-12-beta"));
    const d1 = rubricDigest("2027-01", dir);
    assert.equal(d1.length, 64);

    // Chained delta and cycle detection
    writeFileSync(join(dir, "2027-02.json"), JSON.stringify({ version: "2027-02", extends: "2027-01", outcomes: { revertDays: 21 } }, null, 2) + "\n");
    assert.equal(loadRubric("2027-02", dir).outcomes.windowDays, 28);
    assert.equal(loadRubric("2027-02", dir).outcomes.revertDays, 21);

    writeFileSync(join(dir, "2027-03.json"), JSON.stringify({ version: "2027-03", extends: "2027-04" }));
    writeFileSync(join(dir, "2027-04.json"), JSON.stringify({ version: "2027-04", extends: "2027-03" }));
    assert.throws(() => loadRubric("2027-03", dir), /Circular rubric inheritance/);
  });
});

describe("semver comparison helper for version --upstream", () => {
  test("parses plain versions and release tags and rejects malformed strings", () => {
    assert.deepEqual(parseSemver("0.2.1"), { major: 0, minor: 2, patch: 1, prerelease: [], build: null });
    assert.deepEqual(parseSemver("agent-readiness-v0.10.0-rc.2+abc"), { major: 0, minor: 10, patch: 0, prerelease: ["rc", 2], build: "abc" });
    for (const bad of ["", "1.2", "1.2.3.4", "01.2.3", "agent-readiness-vnext", "0.2.1-", "0.2.1-01"]) {
      assert.equal(parseSemver(bad), null, bad);
    }
  });

  test("orders release tags by SemVer 2.0.0 precedence instead of string sort", () => {
    const ordered = [
      "agent-readiness-v0.2.1",
      "agent-readiness-v0.3.0-alpha",
      "agent-readiness-v0.3.0-alpha.1",
      "agent-readiness-v0.3.0-alpha.beta",
      "agent-readiness-v0.3.0-beta",
      "agent-readiness-v0.3.0-beta.2",
      "agent-readiness-v0.3.0-beta.11",
      "agent-readiness-v0.3.0-rc.1",
      "agent-readiness-v0.3.0",
      "agent-readiness-v0.10.0",
      "agent-readiness-v1.0.0",
    ];
    assert.deepEqual([...ordered].reverse().sort(compareSemver), ordered);
    assert.equal(compareSemver("0.3.0+build.1", "0.3.0+build.2"), 0, "build metadata never affects precedence");
  });

  test("latestReleaseTag and compareUpstreamRelease report stale, up_to_date, ahead, and no_tags accurately", () => {
    const tags = ["agent-readiness-v0.2.1", "agent-readiness-v0.10.0", "agent-readiness-v0.3.0-rc.1", "agent-readiness-vnext", "other-v9.9.9"];
    assert.equal(latestReleaseTag(tags), "agent-readiness-v0.10.0");
    assert.deepEqual(compareUpstreamRelease("agent-readiness-v0.2.1", tags), { status: "stale", latest: "agent-readiness-v0.10.0" });
    assert.deepEqual(compareUpstreamRelease("agent-readiness-v0.10.0", tags), { status: "up_to_date", latest: "agent-readiness-v0.10.0" });
    assert.deepEqual(compareUpstreamRelease("agent-readiness-v0.11.0", tags), { status: "ahead", latest: "agent-readiness-v0.10.0" });
    assert.deepEqual(compareUpstreamRelease("agent-readiness-v0.3.0", ["other-v1.0.0"]), { status: "no_tags", latest: null });
  });
});
