import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { describe, test } from "node:test";
import { gzipSync } from "node:zlib";
import {
  BASE_REFS,
  EXECUTOR_PATHS,
  HOOK,
  HOOK_CALLS_ENV,
  HOOK_MISS_ENV,
  HOOK_MODE_ENV,
  HOOK_SCRIPTS_ENV,
  MISS_EXIT,
  declaredChanges,
  diffJson,
  evidenceFile,
  evidenceMode,
  executorChanges,
  executorDigest,
  loadStore,
  notReplayable,
  sha256,
  undeclared,
  writeEvidence,
  withoutScriptsDigest,
  writeManifest,
} from "../support/trials/evidence.ts";
import type { Provenance, TrialEvidence } from "../support/trials/evidence.ts";
import { SKILL, SUPPORT } from "../support/tools/fixture.ts";

const ROOT = join(SUPPORT, "..");
const REPO = join(ROOT, "..", "..");
const SCRIPTS = join(SKILL, "scripts");
const ciPath = join(REPO, ".github/workflows/agent-readiness.yml");
const ci = existsSync(ciPath) ? readFileSync(ciPath, "utf8") : null;
const BASE = BASE_REFS[0];
const push: Provenance = { event: "push", ref: BASE, sha: "a".repeat(40), runId: "101", local: false };
const actions = { GITHUB_ACTIONS: "true" };

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sa-evidence-test-"));
}

function evidence(over: Partial<TrialEvidence> = {}): TrialEvidence {
  return { version: 1, trial: "zap", key: "any", inputs: "in", executor: "ex", plan: "p", calls: [], report: { a: 1 }, replayable: true, provenance: push, ...over };
}

// A store as a base push writes it, in a folder outside the repo.
function store(over: Partial<TrialEvidence> = {}, provenance: Provenance = push): string {
  const dir = scratch();
  writeEvidence(dir, evidence({ provenance, ...over }));
  writeManifest(dir, "1-of-1", provenance);
  return dir;
}

describe("trial evidence: who may write it", () => {
  test("only a push to a base branch records; a pull request asking to is refused", () => {
    assert.equal(evidenceMode({ ...actions, SA_TRIALS_EVIDENCE: "record", GITHUB_EVENT_NAME: "push", GITHUB_REF: BASE }, "x").mode, "record");
    for (const [event, ref] of [["pull_request", "refs/pull/90/merge"], ["push", "refs/heads/cursor/some-feature"], ["schedule", BASE], ["workflow_dispatch", BASE]]) {
      assert.throws(() => evidenceMode({ ...actions, SA_TRIALS_EVIDENCE: "record", GITHUB_EVENT_NAME: event, GITHUB_REF: ref }, "x"), /only a push to a base branch \(.+\) records trial evidence/, `${event} on ${ref}`);
    }
  });

  test("nightly, dispatched (final-head) and base-push runs stay live even when asked to replay", () => {
    for (const event of ["schedule", "workflow_dispatch", "push"]) {
      assert.equal(evidenceMode({ ...actions, SA_TRIALS_EVIDENCE: "replay", GITHUB_EVENT_NAME: event, GITHUB_REF: BASE }, "x").mode, "live", event);
    }
    assert.equal(evidenceMode({ ...actions, SA_TRIALS_EVIDENCE: "replay", GITHUB_EVENT_NAME: "pull_request" }, "x").mode, "replay");
    assert.equal(evidenceMode({ ...actions, SA_TRIALS_EVIDENCE: "replay", GITHUB_EVENT_NAME: "pull_request", SA_TRIALS_FULL: "1" }, "x").mode, "live", "a full run");
    assert.equal(evidenceMode({ SA_TRIALS_EVIDENCE: "replay", SA_TRIALS_FULL: "1" }, "x").mode, "live", "the final head's serial pass on a VM");
    assert.equal(evidenceMode({}, "x").mode, "live", "unset means live");
    assert.throws(() => evidenceMode({ SA_TRIALS_EVIDENCE: "seal" }, "x"), /takes record or replay/);
  });

  test("the workflow records only on a push, replays only on a pull request, uploads only from a push and downloads only a base push run", () => {
    if (!ci) return;
    assert.match(ci, /SA_TRIALS_EVIDENCE: \$\{\{ github\.event_name == 'push' && 'record' \|\| github\.event_name == 'pull_request' && 'replay' \|\| '' \}\}/);
    assert.match(ci, /schedule:\n\s+- cron:/, "a nightly schedule, which sets neither");
    const upload = ci.slice(ci.indexOf("Upload the recorded evidence"));
    assert.match(upload.slice(0, 200), /if: always\(\) && github\.event_name == 'push'/);
    const download = ci.slice(ci.indexOf("The base's recorded evidence"), ci.indexOf("Where a push records evidence"));
    assert.match(download, /if: github\.event_name == 'pull_request'/);
    assert.match(download, /event=push&branch=\$BASE_REF&head_sha=\$BASE_SHA/);
    assert.match(download, /select\(\.event == \\"push\\" and \.head_branch == \\"\$BASE_REF\\"/);
    assert.equal((ci.match(/name: trial-evidence-/g) ?? []).length, 1, "nothing else uploads evidence");
    assert.equal((ci.match(/trial-evidence-\*/g) ?? []).length, 1, "only the pull request's step downloads it");
  });
});

describe("trial evidence: a pull request can't supply its own", () => {
  test("a store inside the repository under test is refused, wherever it claims to come from", () => {
    const dir = join(ROOT, "support", "trials", `evidence-test-${process.pid}`);
    try {
      writeEvidence(dir, evidence());
      writeManifest(dir, "1-of-1", push);
      const got = loadStore(dir, REPO, actions);
      assert.ok("refused" in got && /inside the repository under test/.test(got.refused));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("in CI, a store from a pull request's run, another branch or a local recording is refused", () => {
    for (const p of [{ ...push, event: "pull_request", ref: "refs/pull/90/merge" }, { ...push, ref: "refs/heads/cursor/pr-branch" }, { ...push, event: "local", ref: "", local: true }]) {
      const got = loadStore(store({}, p), REPO, actions);
      assert.ok("refused" in got && /wasn't written by a push to a base branch/.test(got.refused), JSON.stringify(p));
    }
    const ok = loadStore(store(), REPO, actions);
    assert.ok("trials" in ok && ok.trials.has("zap"));
  });

  test("a file changed after its manifest, or one from another run, is refused", () => {
    const dir = store();
    writeFileSync(evidenceFile(dir, "zap"), gzipSync(JSON.stringify(evidence({ report: { forged: true } }))));
    const tampered = loadStore(dir, REPO, actions);
    assert.ok("refused" in tampered && /doesn't match its digest/.test(tampered.refused));

    const mixed = store();
    const other = evidence({ trial: "dotenv", provenance: { ...push, runId: "999" } });
    writeEvidence(mixed, other);
    const m = JSON.parse(readFileSync(join(mixed, "manifest-1-of-1.json"), "utf8"));
    m.files["dotenv.json.gz"] = sha256(readFileSync(evidenceFile(mixed, "dotenv")));
    writeFileSync(join(mixed, "manifest-1-of-1.json"), JSON.stringify(m));
    const got = loadStore(mixed, REPO, actions);
    assert.ok("refused" in got && /doesn't belong to the run its manifest names/.test(got.refused));
  });

  test("a recording that didn't replay faithfully on the base, or whose trial inputs changed, isn't replayed", () => {
    assert.equal(notReplayable(evidence(), "in", "ex"), null);
    assert.match(notReplayable(undefined, "in", "ex")!, /no recording/);
    assert.match(notReplayable(evidence({ replayable: false, why: "report.json differs" }), "in", "ex")!, /didn't replay faithfully/);
    assert.match(notReplayable(evidence(), "other commit", "ex")!, /pinned inputs/);
  });
});

describe("trial evidence: executor and container changes run live", () => {
  test("the executor paths cover the container, the process runner, the replay machinery and the workflow", () => {
    for (const p of ["skill/agent-readiness/scripts/lib/container.ts", "skill/agent-readiness/scripts/lib/run.ts", "skill/agent-readiness/scripts/lib/images.ts", "skill/agent-readiness/scripts/lib/proofenv.ts", "support/trials/evidence-hook.ts", "support/trials/evidence.ts", "support/trials/trials.test.ts"]) {
      assert.ok(EXECUTOR_PATHS.includes(`software-factory/agent-readiness/${p}`), p);
      assert.ok(existsSync(join(ROOT, p)), `${p} exists`);
    }
    assert.ok(EXECUTOR_PATHS.includes(".github/workflows/agent-readiness.yml"));
    assert.deepEqual(executorChanges(["software-factory/agent-readiness/skill/agent-readiness/scripts/lib/levels.ts", "software-factory/agent-readiness/skill/agent-readiness/scripts/lib/container.ts"]), ["software-factory/agent-readiness/skill/agent-readiness/scripts/lib/container.ts"]);
  });

  test("changing or deleting any executor file changes the digest, and a recording under the old one runs live", () => {
    const copy = scratch();
    for (const p of EXECUTOR_PATHS) if (existsSync(join(REPO, p))) cpSync(join(REPO, p), join(copy, p), { recursive: true });
    const before = executorDigest(copy);
    assert.equal(before, executorDigest(REPO), "a copy of the same files has the same digest");
    for (const p of EXECUTOR_PATHS.filter((p) => existsSync(join(copy, p)))) {
      const file = join(copy, p);
      const text = readFileSync(file, "utf8");
      writeFileSync(file, `${text}\n// changed\n`);
      const changed = executorDigest(copy);
      assert.notEqual(changed, before, p);
      assert.match(notReplayable(evidence({ executor: before }), "in", changed)!, /executor or replay file changed/);
      writeFileSync(file, text);
    }
    rmSync(join(copy, EXECUTOR_PATHS[2]));
    assert.notEqual(executorDigest(copy), before, "a deleted file");
  });
});

describe("trial evidence: the whole report.json is compared", () => {
  test("every differing path is found, and only declared ones pass", () => {
    const base = { maturity: { level: 2, couldBe: null }, executive: { headline: "a" }, components: { included: [{ id: "x", level: 2 }, { id: "y", level: 1 }] } };
    const pr = { maturity: { level: 1, couldBe: null }, executive: { headline: "b" }, components: { included: [{ id: "x", level: 2 }] }, extra: true };
    const diff = diffJson(base, pr);
    assert.deepEqual(diff, ["components.included[1]", "executive.headline", "extra", "maturity.level"]);
    assert.deepEqual(diffJson(base, structuredClone(base)), []);
    const declared = declaredChanges("Why: wording.\n\nReport change: * executive\n- Report change: zap maturity.level\nReport change: dotenv extra\n");
    assert.deepEqual(undeclared("zap", diff, declared), ["components.included[1]", "extra"]);
    assert.deepEqual(undeclared("dotenv", diff, declared), ["components.included[1]", "maturity.level"]);
    assert.deepEqual(undeclared("zap", ["maturity.levelCap"], declared), ["maturity.levelCap"], "a path covers what's under it, not a longer name");
  });

  test("each report's own scripts digest is set aside, and nothing else", () => {
    const report = (digest: string, label: string) => ({ audit: { scriptsDigest: digest }, details: { record: [{ label: "Skill digest", value: digest.slice(0, 12) }, { label, value: "x" }] } });
    const a = "a".repeat(64);
    const b = "b".repeat(64);
    assert.deepEqual(diffJson(withoutScriptsDigest(report(a, "Seal")), withoutScriptsDigest(report(b, "Seal"))), []);
    assert.deepEqual(diffJson(withoutScriptsDigest(report(a, "Seal")), withoutScriptsDigest(report(b, "Sealed"))), ["details.record[1].label"]);
    assert.equal(withoutScriptsDigest(null), null);
  });
});

// The hook against a real ContainerSession, with a fake docker on PATH for the recording and none at
// all for the replay, which therefore runs nothing.
const DRIVER = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ContainerSession, removeOrphanedContainers } from ${JSON.stringify(join(SCRIPTS, "lib", "container.ts"))};
const [root, plant, limit, extra] = process.argv.slice(2);
// Housekeeping that depends on the machine: live when recording, nothing to remove in a replay.
removeOrphanedContainers();
const s = new ContainerSession({ bin: "docker" }, "readiness-aud-test-1", "node:24-bookworm", root, [], null, null);
const started = s.start();
if (plant) writeFileSync(join(root, "src.js"), plant);
const r = await s.exec("npm test", ".", Number(limit || 60));
if (plant) writeFileSync(join(root, "src.js"), "module.exports = 1;\\n");
const out = { started: started.ok, exit: r.exitCode, output: r.output.trim(), installed: existsSync(join(root, "node_modules", ".bin", "tsc")) };
if (extra) await s.exec("npm run lint", ".", 60);
process.stdout.write(JSON.stringify(out));
`;

function fakeDocker(dir: string, root: string): string {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  // "exec" creates what an install would and reports a test result that depends on the planted file.
  writeFileSync(join(bin, "docker"), `#!/usr/bin/env bash\ncase "$1" in\n  exec) mkdir -p ${root}/node_modules/.bin && touch ${root}/node_modules/.bin/tsc; if grep -q broken ${root}/src.js 2>/dev/null; then echo "1 failed"; exit 1; fi; echo "3 passed" ;;\n  *) echo ok ;;\nesac\n`);
  chmodSync(join(bin, "docker"), 0o755);
  return bin;
}

function freshRoot(dir: string, name: string): string {
  const root = join(dir, name);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, "src.js"), "module.exports = 1;\n");
  return root;
}

function drive(dir: string, mode: "record" | "replay" | null, root: string, args: string[], path: string): { code: number; out: string; miss: string | null } {
  const driver = join(dir, "driver.ts");
  writeFileSync(driver, DRIVER);
  const calls = join(dir, "calls.json");
  const miss = join(dir, "miss");
  rmSync(miss, { force: true });
  const env: Record<string, string> = { ...(process.env as Record<string, string>), PATH: path };
  if (mode) Object.assign(env, { [HOOK_MODE_ENV]: mode, [HOOK_CALLS_ENV]: calls, [HOOK_MISS_ENV]: miss, [HOOK_SCRIPTS_ENV]: SCRIPTS });
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", ...(mode ? ["--import", HOOK] : []), driver, root, ...args], { encoding: "utf8", env });
  return { code: r.status ?? -1, out: r.stdout, miss: existsSync(miss) ? readFileSync(miss, "utf8") : null };
}

describe("trial evidence: the replay fails closed", () => {
  const dir = scratch();
  const root = join(dir, "copy");
  const noDocker = "/usr/bin:/bin";
  const record = (args: string[]) => {
    const r = freshRoot(dir, "copy");
    const got = drive(dir, "record", r, args, `${fakeDocker(dir, r)}:${process.env.PATH}`);
    assert.equal(got.code, 0, got.out);
    return got.out;
  };

  test("a recording replays with no container runtime at all, including what the install put in the copy", () => {
    const live = record(["broken = true;"]);
    assert.deepEqual(JSON.parse(live), { started: true, exit: 1, output: "1 failed", installed: true });
    freshRoot(dir, "copy");
    const replayed = drive(dir, "replay", root, ["broken = true;"], noDocker);
    assert.equal(replayed.miss, null);
    assert.equal(replayed.out, live, "the same result, and node_modules/.bin/tsc as the live run saw it");
    assert.equal(existsSync(join(root, "node_modules")), false, "nothing ran in the replay's copy");
  });

  test("another planted fault is a command the recording doesn't have: the audit ends at once", () => {
    record(["broken = true;"]);
    freshRoot(dir, "copy");
    const got = drive(dir, "replay", root, ["module.exports = 2;"], noDocker);
    assert.equal(got.code, MISS_EXIT);
    assert.equal(got.out, "", "no result reaches the caller");
    assert.match(got.miss!, /^not in the evidence store: .*"npm test".*src\.js/);
  });

  test("a command the recording never saw, or one it saw but the replay never makes, abandons the replay", () => {
    record([""]);
    freshRoot(dir, "copy");
    const extra = drive(dir, "replay", root, ["", "60", "lint"], noDocker);
    assert.equal(extra.code, MISS_EXIT);
    assert.match(extra.miss!, /not in the evidence store: .*npm run lint/);

    record(["", "60", "lint"]);
    freshRoot(dir, "copy");
    const fewer = drive(dir, "replay", root, [""], noDocker);
    assert.match(fewer.miss!, /^recorded but never made \(1\), first: .*npm run lint/);
  });

  test("a recorded result doesn't stand under a time limit it wouldn't have finished in", () => {
    record([""]);
    freshRoot(dir, "copy");
    const got = drive(dir, "replay", root, ["", "0"], noDocker);
    assert.equal(got.code, MISS_EXIT);
    assert.match(got.miss!, /recorded under another time limit/);
  });
});

describe("trial evidence: never in the shipped CLI", () => {
  test("nothing the customer copies names the replay, its variables or its hook", () => {
    const found: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (/SA_TRIALS|evidence-hook|trials\/evidence|support\/trials/.test(readFileSync(p, "utf8"))) found.push(relative(ROOT, p));
      }
    };
    walk(SKILL);
    assert.deepEqual(found, []);
    assert.ok(!relative(SKILL, HOOK).startsWith("skill") && relative(SKILL, HOOK).startsWith(".."), "the hook lives outside the skill");
  });

  test("the replay variables alone do nothing to the shipped CLI: a recording can't become a sealed audit", () => {
    const dir = scratch();
    const miss = join(dir, "miss");
    writeFileSync(join(dir, "calls.json"), "[]");
    const env = { ...process.env, [HOOK_MODE_ENV]: "replay", [HOOK_CALLS_ENV]: join(dir, "calls.json"), [HOOK_MISS_ENV]: miss, [HOOK_SCRIPTS_ENV]: SCRIPTS, SA_TRIALS_EVIDENCE: "replay", SA_TRIALS_EVIDENCE_DIR: dir };
    const help = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(SCRIPTS, "readiness.ts"), "--help"], { encoding: "utf8", env });
    assert.equal(existsSync(miss), false, "the hook didn't load");
    assert.match(help.stdout + help.stderr, /audit/, "the help printed");
    assert.doesNotMatch(help.stdout + help.stderr, /SA_TRIALS|evidence store|trial evidence|--evidence|--recording|--import/i, "no option offers it");
  });
});
