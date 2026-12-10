import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { inventory, missingAssets } from "../skill/agent-readiness/scripts/lib/assets.ts";
import { detectRuntime } from "../skill/agent-readiness/scripts/lib/container.ts";
import { paths, saveDraft } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { SKILL, commitAll, materialize, readiness } from "../support/tools/fixture.ts";

// These replays exercise host mode, which runs only on the user's yes.
const HOST = { SA_READINESS_ALLOW_HOST: "1" };

function hostAudit(fixture: string, extra: string[] = [], env: Record<string, string> = {}) {
  const repo = materialize(fixture);
  const r = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none", ...extra], { ...HOST, ...env });
  assert.equal(r.code, 0, r.out);
  return repo;
}

const sealedDir = (repo: string) => {
  const dir = join(repo, ".agent-readiness/history/audits");
  return join(dir, readdirSync(dir).sort().pop()!);
};

describe("CLI", { concurrency: 4 }, () => {
  test("without a container runtime, Level 1 can't be proved and the report says why", () => {
    const repo = hostAudit("healthy-node");
    const r = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
    assert.equal(r.maturity.level, 0);
    assert.equal(r.maturity.couldBe, 1);
    assert.equal(r.components.included[0].couldBe, 1);
    assert.ok(r.details.record.some((x: { value: string }) => x.value.includes("fresh copy on the host")));
    const status = readFileSync(join(sealedDir(repo), "audit.json"), "utf8");
    assert.match(status, /"where": "fresh_copy"/);
  });

  test("empty SA_READINESS_IMAGE and SA_READINESS_RUNTIME mean the defaults", { skip: detectRuntime("auto") ? false : "no container runtime" }, () => {
    const repo = materialize("healthy-node");
    const r = readiness(repo, ["audit", "--tier", "local-exec", "--no-mutants"], { SA_READINESS_IMAGE: "", SA_READINESS_RUNTIME: "" });
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /Could not start a container|No container runtime/);
  });

  test("contract add and run refuse components the scan didn't find or can't assess", () => {
    const repo = materialize("nested-apps-swift");
    assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
    assert.equal(readiness(repo, ["scan"]).code, 0);
    const add = (component: string) => readiness(repo, ["contract", "add", "--kind", "typecheck", "--component", component, "--cmd", "npm run lint", "--source", "agent", "--reason", "the documented check"]);
    const unknown = add("storefront");
    assert.notEqual(unknown.code, 0);
    assert.match(unknown.out, /No component named storefront\. Use \* for a repo-wide command or one of: admin-web, buyer-web\./);
    const skipped = add("commerce-core");
    assert.notEqual(skipped.code, 0);
    assert.match(skipped.out, /commerce-core isn't assessed \(Swift isn't supported yet\), so replay wouldn't run its commands/);
    assert.equal(add("buyer-web").code, 0);
    const run = readiness(repo, ["run", "--component", "storefront"], HOST);
    assert.notEqual(run.code, 0);
    assert.match(run.out, /No component named storefront/);
    const duplicate = readiness(repo, ["contract", "add", "--kind", "test", "--component", "buyer-web", "--cwd", "apps/buyer-web", "--cmd", "npm test", "--source", "README.md:3", "--reason", "the documented test command"]);
    assert.notEqual(duplicate.code, 0);
    assert.match(duplicate.out, /cmd-buyer-web-test already runs the test script for buyer-web \(`npm run test`\), so it would run twice/);
    const status = readiness(repo, ["status"]);
    assert.match(status.out, /Part 1 now: /, "status shows the part 1 the seal would build, so narration can use its ids");
    assert.match(status.out, /Repo level: not assessed/, "before anything ran, status gives no level");
    assert.match(status.out, /buyer-web: not assessed/);
    const json = readiness(repo, ["status", "--json"]).out;
    assert.match(json, /no blocking findings; 1 item listed for review/);
    assert.doesNotMatch(json, /blocked: blocked:/);
    const scenario = readiness(repo, ["scenario", "add", "bug_fixes", "--components", "commerce-core"]);
    assert.notEqual(scenario.code, 0);
    assert.match(scenario.out, /commerce-core isn't assessed \(Swift isn't supported yet\), so it has no level for a scenario to break down\. Use one of: admin-web, buyer-web\./);
    assert.doesNotMatch(scenario.out, /replay/);
  });

  test("status words every tier as the report does", () => {
    const repo = materialize("healthy-node");
    for (const args of [["init", "--tier", "local-exec"], ["scan"], ["scenario", "add", "bug_fixes", "--components", "healthy-node"], ["replay", "--runtime", "none", "--no-mutants"]]) assert.equal(readiness(repo, args, HOST).code, 0, args.join(" "));
    const status = readiness(repo, ["status"]).out;
    assert.match(status, /Repo level: Unproven on this machine \(could be 1\)/);
    assert.match(status, /healthy-node: Unproven on this machine \(could be 1\); scenarios bug_fixes Unproven on this machine \(could be 1\)/);
    assert.doesNotMatch(status, /level Level/);
  });

  test("--no-mutants is disclosed with its own reason, not as a blocked check", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"]);
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
    assert.equal(report.details.checks.find((c: { id: string }) => c.id === "verify.behavioral_oracle").result, "healthy-node: planted faults skipped by --no-mutants");
    assert.ok(report.details.record.some((x: { label: string; value: string }) => x.label === "Planted faults" && x.value === "not planted: --no-mutants skipped them, so no fault check ran"));
    assert.ok(!report.components.included[0].capReasons.some((c: { condition: string; state: string }) => c.condition === "faults" && c.state === "blocked"));
  });

  test("an error while planting faults is contained: the other results are kept and the fault check says why", () => {
    const repo = materialize("healthy-node");
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    const stamp = "node -e \"const fs=require('fs');for(const f of fs.readdirSync('src'))fs.writeFileSync('src/'+f,'// built\\n'+fs.readFileSync('src/'+f,'utf8'))\"";
    writeFileSync(join(repo, "package.json"), JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, build: stamp } }, null, 2));
    commitAll(repo, "Stamp sources at build time");
    const r = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none"], HOST);
    assert.equal(r.code, 0, r.out);
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
    const evidence = report.details.evidence as { summary: string; result: string }[];
    assert.ok(evidence.some((e) => e.summary.startsWith("test passed")), "the test results are kept");
    assert.ok(evidence.some((e) => /^planting faults failed: Line \d+ of src\/\S+ changed since the site was chosen$/.test(e.summary)), JSON.stringify(evidence.map((e) => e.summary)));
  });

  test("scan offers external-systems when agents already open PRs here", () => {
    const repo = materialize("healthy-node");
    writeFileSync(join(repo, "notes.md"), "x\n");
    commitAll(repo, "Merge pull request #12 from example/cursor/fix-rounding");
    assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
    const scan = readiness(repo, ["scan"]);
    assert.match(scan.out, /Agent work in the history \(1 agent branch merge\)\. Offer --tier external-systems/);
  });

  test("in host mode, a missing tool blocks the checks, and with every Level 1 check blocked the result is unproven, not a level", () => {
    const repo = materialize("healthy-node");
    mkdirSync(join(repo, ".cursor"));
    writeFileSync(join(repo, ".cursor/environment.json"), JSON.stringify({ install: "readiness-test-missing-toolchain restore && npm ci" }));
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ ...pkg, scripts: { ...pkg.scripts, preinstall: "readiness-test-missing-toolchain check" } }, null, 2));
    commitAll(repo, "Declare the install");
    const r = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none", "--no-mutants"], HOST);
    assert.equal(r.code, 0, r.out);
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
    assert.deepEqual([report.maturity.outcome, report.maturity.unproven], ["blocked", true]);
    assert.equal(report.maturity.confidence.level, "low");
    assert.equal(report.executive.heading, "Unproven on this machine: no Level 1 check failed, and 3 were blocked here");
    assert.deepEqual(report.actions, [], "no fix is offered for a limit of this machine");
    assert.match(report.executive.headline, /^Level 1 couldn't be proved for healthy-node because this machine has no container runtime and readiness-test-missing-toolchain is not installed on this machine\./);
    assert.match(report.executive.coverage, /Level 1 isn't provable on this machine: it has no container runtime, so setup ran in a fresh copy on the host\./);
    assert.match(report.executive.coverage, /On this machine readiness-test-missing-toolchain is not installed, an environment limit rather than a repo defect\./);
    assert.ok(report.maturity.capReasons.every((c: { state: string }) => c.state === "blocked"));
    assert.ok(report.details.evidence.some((e: { result: string }) => e.result === "blocked"));
    assert.ok(report.details.evidence.filter((e: { result: string }) => e.result === "not_run").every((e: { where: string }) => e.where === "not run"), "a step that never ran doesn't say where it ran");
    assert.deepEqual(report.components.included.map((c: { level: number | null; unproven: boolean }) => [c.level, c.unproven]), [[0, true]]);
  });

  test("when one app's toolchain blocks the shared install, the other apps still install, run and get planted faults on their own", () => {
    const repo = materialize("nested-apps-dotnet");
    // A tool no machine has stands in for the .NET SDK, so the test doesn't depend on the runner.
    writeFileSync(join(repo, ".cursor/environment.json"), JSON.stringify({ install: "readiness-test-dotnet restore services/commerce-core/CommerceCore.csproj && cd apps/buyer-web && npm ci" }));
    // Ensure admin-web has enough plantable sites for 2027-01's calibrated 10-fault Q3 look while remaining untested.
    const rolesFile = join(repo, "apps/admin-web/src/roles.js");
    writeFileSync(
      rolesFile,
      readFileSync(rolesFile, "utf8") +
        "\nexport function canDelete(role, count) {\n  if (role === \"admin\" && count > 0) return true;\n  if (count >= 10) return false;\n  return role === \"owner\";\n}\nexport function maxBatch(n) {\n  if (n < 1) return 1;\n  if (n > 50) return 50;\n  return n + 1;\n}\n",
    );
    commitAll(repo, "Install through one script");
    const r = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none"], HOST);
    assert.equal(r.code, 0, r.out);
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
    const ev = (component: string, kind: string) => report.details.evidence.filter((e: { component: string; ran: string; summary: string }) => e.component === component && (e.summary.startsWith(kind) || e.summary.includes(kind)));
    assert.ok(report.details.evidence.some((e: { result: string; summary: string }) => e.result === "blocked" && /readiness-test-dotnet is not installed/.test(e.summary)), "the shared install is blocked by the missing toolchain");
    for (const app of ["buyer-web", "admin-web"]) {
      assert.ok(ev(app, "install passed").length > 0, `${app} installed on its own`);
      assert.ok(ev(app, "test passed").length > 0, `${app}'s tests ran`);
      assert.ok(ev(app, "planted faults").length > 0, `${app} got planted faults`);
      assert.ok(ev(app, "test passed (").some((e: { summary: string }) => /^test passed \(\d+ of \d+ tests\)$/.test(e.summary)), `${app}'s test count is in the report`);
    }
    assert.ok(report.details.evidence.some((e: { summary: string }) => /^caught 0 of \d+ planted faults(, below the \d+% the rubric requires| \(0%\): weak, at most \d+% with (?:95|97\.5)% confidence)?(; each ran only the tests that import its file)?(; a comment added to \S+ left the tests passing)?; missed: \w+ at apps\/admin-web\/src\/roles\.js:\d+/.test(e.summary)), "the missed faults are named by operator and line");
    const faultsItem = report.roadmap.items.find((i: { id: string; status: string }) => i.id === "faults:admin-web");
    assert.ok(faultsItem, "the test gap is planned in the roadmap");
    assert.equal(report.actions[0].startNow, true, "top Level 2 gap can start now, without the clean container");
    assert.match(report.executive.gaps[0].blocks, /^Can start now; blocks Level 2 for (?:admin-web|buyer-web)/);
    assert.equal(report.maturity.outcome, "blocked", "real results exist, and Level 1 still needs a clean container");
    // The .NET services have no test project, a gap no machine can unblock, so the repo is not bootable rather than unproven.
    assert.equal(report.executive.heading, "Level 0 of 4, not bootable; Level 1 isn't met, and some of its checks were blocked on this machine");
    const included = report.components.included as { id: string; level: number; capReasons: { state: string; condition?: string }[] }[];
    assert.deepEqual(Object.fromEntries(included.map((c) => [c.id, c.level])), { "admin-web": 0, "buyer-web": 0, "commerce-core": 0, "identity-dev": 0 });
    for (const app of ["buyer-web", "admin-web"]) assert.ok(included.find((c) => c.id === app)!.capReasons.every((x) => x.state === "blocked"), `${app} is held back only by what this machine blocks`);
    // Whether this machine has a .NET SDK only changes why the services' own installs are blocked here
    // (a missing tool, or host mode), not that they are.
    for (const service of ["commerce-core", "identity-dev"]) {
      assert.ok(included.find((c) => c.id === service)!.capReasons.some((x) => x.state === "blocked" && x.condition === "clean.install"), `${service}'s clean install is blocked on this machine`);
      assert.ok(ev(service, "no test command found").length > 0, `${service} has no test project`);
    }
  });

  test("a sealed audit refuses further writes", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"]);
    const r = readiness(repo, ["record", "--check", "scope.profile", "--result", "pass", "--summary", "x"]);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /No draft audit is open/);
    const sealed = JSON.parse(readFileSync(join(sealedDir(repo), "audit.json"), "utf8"));
    assert.throws(() => saveDraft(paths(repo), sealed), /sealed and refuses further writes/);
  });

  test("verify-seal passes, then catches an edited audit and an edited report", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"]);
    assert.equal(readiness(repo, ["verify-seal"]).code, 0);
    const f = join(sealedDir(repo), "audit.json");
    const original = readFileSync(f, "utf8");
    writeFileSync(f, original.replace('"tier": "local-exec"', '"tier": "read-only"'));
    const edited = readiness(repo, ["verify-seal"]);
    assert.equal(edited.code, 2);
    assert.match(edited.out, /edited after sealing/);
    writeFileSync(f, original);
    writeFileSync(join(sealedDir(repo), "report.md"), "# all green\n");
    assert.equal(readiness(repo, ["verify-seal"]).code, 2);
  });

  test("a pinned eval seed is labeled and never passes as a production result", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"], { SA_READINESS_EVAL_SEED: "eval-1" });
    const r = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
    assert.equal(r.audit.seedPinned, true);
    assert.match(readFileSync(join(repo, ".agent-readiness/latest/report.md"), "utf8"), /pinned seed; not a production result/);
    assert.equal(readiness(repo, ["verify-seal"]).code, 3);
    assert.equal(readiness(repo, ["verify-seal", "--allow-eval"]).code, 0);
  });

  test("tiers and modes refuse what they don't allow", () => {
    const repo = materialize("healthy-node");
    readiness(repo, ["init", "--tier", "read-only"]);
    readiness(repo, ["scan"]);
    assert.match(readiness(repo, ["replay"]).out, /read-only tier doesn't run repo code/);
    assert.match(readiness(repo, ["record", "--check", "verify.behavioral_oracle", "--result", "pass", "--strength", "executed", "--summary", "I checked"]).out, /can't create executed evidence/);
    assert.match(readiness(repo, ["outcomes"]).out, /needs the external-systems tier/);
    assert.match(readiness(repo, ["roadmap", "targets", "--merge-rate", "0.7", "--first-pass", "0.6", "--max-changes-requested", "0.3", "--min-prs", "5"]).out, /can't go below 10/);
    assert.equal(readiness(repo, ["roadmap", "targets", "--merge-rate", "0.7", "--first-pass", "0.6", "--max-changes-requested", "0.3"]).code, 0);
    assert.match(readiness(repo, ["draft-skill"]).out, /pass --remediate/);
    assert.match(readiness(repo, ["assets", "--org", "example-org"]).out, /needs --tier external-systems/);
    assert.match(readiness(repo, ["init", "--registry-env", "npm_token=abc"]).out, /takes variable names, not values/);
  });

  test("draft-env writes only allowed files once, and draft-skill writes only passing commands", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"]);
    assert.equal(readiness(repo, ["draft-env", "--remediate"]).code, 0);
    const env = JSON.parse(readFileSync(join(repo, ".cursor/environment.json"), "utf8"));
    assert.deepEqual(Object.keys(env).sort(), ["install", "name", "start"]);
    assert.match(readiness(repo, ["draft-env", "--remediate"]).out, /already exists/);
    assert.equal(readiness(repo, ["draft-skill", "--remediate"]).code, 0);
    const skill = readFileSync(join(repo, ".cursor/skills/verify/SKILL.md"), "utf8");
    assert.match(skill, /^---\nname: verify\ndescription: /);
    assert.match(skill, /npm run lint/);
    assert.match(readiness(repo, ["draft-skill", "--remediate", "--force", "--include", "cmd-made-up"]).out, /no passing run/);
  });

  test("feedback bundles hold the check, digests and note, and no source code", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"]);
    const r = readiness(repo, ["feedback", "bootstrap.cold_replay", "--note", "Our CI uses a different image"]);
    assert.equal(r.code, 0, r.out);
    const dir = join(repo, ".agent-readiness/feedback");
    const bundle = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), "utf8"));
    assert.equal(bundle.check, "bootstrap.cold_replay");
    assert.equal(bundle.rubric, "2027-01");
    assert.ok(!JSON.stringify(bundle).includes("outputTail"));
    assert.ok(!JSON.stringify(bundle).includes("isAdult"));
  });

  test("history goes to its own branch and the roadmap and latest report stay for main", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"]);
    assert.match(readiness(repo, ["history", "push"]).out, /committed history to agent-readiness\/history/);
    const files = execFileSync("git", ["ls-tree", "-r", "--name-only", "agent-readiness/history"], { cwd: repo, encoding: "utf8" });
    assert.match(files, /history\.jsonl/);
    assert.match(files, /audits\/aud-.*\/audit\.json/);
    assert.equal(readFileSync(join(repo, ".agent-readiness/.gitignore"), "utf8"), "work/\nhistory/\nfeedback/\ncli.log\n");
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
    assert.match(status, /\.agent-readiness\//);
    execFileSync("git", ["add", ".agent-readiness"], { cwd: repo });
    const staged = execFileSync("git", ["diff", "--cached", "--name-only"], { cwd: repo, encoding: "utf8" }).split("\n").filter(Boolean).sort();
    assert.deepEqual(staged, [".agent-readiness/.gitignore", ".agent-readiness/latest/report.html", ".agent-readiness/latest/report.json", ".agent-readiness/latest/report.md", ".agent-readiness/roadmap.json"]);
  });

  test("a run that starts from the history branch appends to it instead of replacing it", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"]);
    readiness(repo, ["history", "push"]);
    rmSync(join(repo, ".agent-readiness/history"), { recursive: true });
    assert.equal(readiness(repo, ["audit", "--runtime", "none", "--no-mutants"], HOST).code, 0);
    readiness(repo, ["history", "push"]);
    const lines = execFileSync("git", ["show", "agent-readiness/history:history.jsonl"], { cwd: repo, encoding: "utf8" }).trim().split("\n");
    assert.equal(lines.length, 2);
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
    assert.equal(report.progress.history.length, 2);
  });

  test("diff flags weakened tests between two audits", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"]);
    const f = join(repo, "test/pricing.test.js");
    writeFileSync(f, readFileSync(f, "utf8").replace('test("discount takes 10 off from 100"', 'test.skip("discount takes 10 off from 100"'));
    commitAll(repo, "Skip a test");
    assert.equal(readiness(repo, ["audit", "--runtime", "none", "--no-mutants"], HOST).code, 0);
    const d = readiness(repo, ["diff"]);
    assert.equal(d.code, 1);
    assert.match(d.out, /new skip markers/);
    const report = readFileSync(join(repo, ".agent-readiness/latest/report.md"), "utf8");
    assert.match(report, /New skip or only markers: `test\/pricing\.test\.js`/);
  });

  test("validate and version", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"]);
    assert.match(readiness(repo, ["validate", ".agent-readiness/latest/report.json"]).out, /valid report/);
    assert.match(readiness(repo, ["validate", ".agent-readiness/roadmap.json"]).out, /valid roadmap/);
    writeFileSync(join(repo, "bad.json"), JSON.stringify({ schema: "agent-readiness/report@1" }));
    assert.match(readiness(repo, ["validate", "bad.json"]).out, /not a valid report/);
    const release = JSON.parse(readFileSync(join(import.meta.dirname, "..", "skill", "agent-readiness", "RELEASE.json"), "utf8")) as { version: string; tag: string };
    assert.ok(readiness(repo, ["version"]).out.startsWith(`agent-readiness skill ${release.version} (${release.tag}), rubric 2027-01\n`));
  });

  test("version --upstream compares tags by semver rather than string sort", () => {
    const repo = materialize("healthy-node");
    const release = JSON.parse(readFileSync(join(import.meta.dirname, "..", "skill", "agent-readiness", "RELEASE.json"), "utf8")) as { version: string; tag: string };
    assert.notEqual(readiness(repo, ["version", "--upstream", "example/cookbook"]).code, 0);

    const runWithTags = (names: string[]) => {
      const bin = mkdtempSync(join(tmpdir(), "fake-gh-"));
      try {
        const fakeGh = join(bin, "gh");
        writeFileSync(fakeGh, `#!/bin/sh\nprintf '%s\\n' '${JSON.stringify(names.map((name) => ({ name })))}'\n`);
        chmodSync(fakeGh, 0o755);
        return readiness(repo, ["version", "--upstream", "example/cookbook", "--tier", "external-systems"], { PATH: `${bin}:${process.env.PATH ?? ""}` });
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    };

    const stale = runWithTags(["agent-readiness-v0.9.0", "agent-readiness-v0.10.0", release.tag, "agent-readiness-vnext"]);
    assert.equal(stale.code, 0, stale.out);
    assert.match(stale.out, new RegExp(`STALE: this copy is ${release.tag.replace(/\./g, "\\.")}; example/cookbook has agent-readiness-v0\\.10\\.0\\.`));

    const preTag = release.tag.includes("-") ? "agent-readiness-v0.1.1" : `${release.tag}-rc.1`;
    const upToDate = runWithTags([release.tag, preTag, "agent-readiness-v0.1.0", "other-v9.9.9"]);
    assert.equal(upToDate.code, 0, upToDate.out);
    assert.match(upToDate.out, new RegExp(`Up to date with example/cookbook \\(${release.tag.replace(/\./g, "\\.")}\\)\\.`));

    const ahead = runWithTags(["agent-readiness-v0.1.0", preTag]);
    assert.equal(ahead.code, 0, ahead.out);
    assert.match(ahead.out, new RegExp(`Ahead of example/cookbook: this copy is ${release.tag.replace(/\./g, "\\.")}; latest release there is ${preTag.replace(/\./g, "\\.")}\\.`));

    const none = runWithTags(["other-v1.0.0", "agent-readiness-vnext"]);
    assert.equal(none.code, 0, none.out);
    assert.match(none.out, /No agent-readiness release tags in example\/cookbook\./);
  });

  test("roadmap risk prints deterministic risk ratings and supports --all and --json", () => {
    const repo = hostAudit("healthy-node", ["--no-mutants"]);
    const help = readiness(repo, ["roadmap", "--help"]);
    assert.equal(help.code, 0, help.out);
    assert.match(help.out, /risk \[--all\] \[--json\]/);
    assert.match(help.out, /--all\s+Include completed items \(with risk\)/);

    const open = readiness(repo, ["roadmap", "risk"]);
    assert.equal(open.code, 0, open.out);
    assert.match(open.out, /^Roadmap risk: \d+ open items? \(/);
    assert.match(open.out, /\[LOW\] Step \d+/);

    const openJson = readiness(repo, ["roadmap", "risk", "--json"]);
    assert.equal(openJson.code, 0, openJson.out);
    const parsedOpen = JSON.parse(openJson.out) as { schema: string; owner: string | null; counts: Record<string, number>; items: { id: string; status: string; risk: string }[] };
    assert.equal(parsedOpen.schema, "agent-readiness/roadmap-risk@1");
    assert.ok(parsedOpen.items.length > 0);
    assert.ok(parsedOpen.items.every((i) => i.status !== "done"));

    // Mark an item done in roadmap.json to verify default excludes done and --all includes it.
    const rmPath = join(repo, ".agent-readiness/roadmap.json");
    const rm = JSON.parse(readFileSync(rmPath, "utf8")) as { owner: string | null; items: { id: string; status: string }[] };
    rm.owner = "Platform team";
    rm.items[0].status = "done";
    const doneId = rm.items[0].id;
    writeFileSync(rmPath, JSON.stringify(rm, null, 2) + "\n");

    const withoutAll = JSON.parse(readiness(repo, ["roadmap", "risk", "--json"]).out) as { owner: string | null; items: { id: string; status: string }[] };
    assert.equal(withoutAll.owner, "Platform team");
    assert.ok(!withoutAll.items.some((i) => i.id === doneId), "default excludes done items");

    const withAll = readiness(repo, ["roadmap", "risk", "--all", "--json"]);
    assert.equal(withAll.code, 0, withAll.out);
    const parsedAll = JSON.parse(withAll.out) as { items: { id: string; status: string }[] };
    assert.ok(parsedAll.items.some((i) => i.id === doneId && i.status === "done"), "--all includes done items");

    const emptyRepo = materialize("healthy-node");
    const emptyRisk = readiness(emptyRepo, ["roadmap", "risk"]);
    assert.equal(emptyRisk.code, 0, emptyRisk.out);
    assert.equal(emptyRisk.out.trim(), "Roadmap risk: no open items.");
  });
});

describe("a sealed report of an older tree says it doesn't describe HEAD", () => {
  test("verify-seal and diff name the audited commit once HEAD's code differs, and stay quiet for a records-only commit", () => {
    const repo = materialize("healthy-node");
    assert.equal(readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none"]).code, 0);
    const note = /NOTE: aud-\S+ audited [0-9a-f]{7}; HEAD \([0-9a-f]{7}\) is 2 commits later and different code, so this report doesn't describe HEAD\. Run a new audit, or `readiness recheck`/;
    assert.doesNotMatch(readiness(repo, ["verify-seal"]).out, /doesn't describe HEAD/);
    commitAll(repo, "Commit the readiness records");
    assert.doesNotMatch(readiness(repo, ["verify-seal"]).out, /doesn't describe HEAD/, "a commit of .agent-readiness/ alone changes no code");
    const f = join(repo, "src/pricing.js");
    writeFileSync(f, readFileSync(f, "utf8").replace("if (total >= 100) {", "if (total > 100) {"));
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "commit", "-q", "-am", "Change the discount rule"], { cwd: repo });
    assert.match(readiness(repo, ["verify-seal"]).out, note);
    assert.match(readiness(repo, ["diff", "latest", "latest"]).out, note);
  });
});

const LAUNCHER = join(SKILL, "scripts", "readiness");
const ALL_COMMANDS = [
  "check", "init", "scan", "contract", "scenario", "run", "replay", "record", "outcomes", "narrate",
  "status", "seal", "audit", "verify-seal", "recheck", "diff", "history", "roadmap",
  "draft-skill", "draft-env", "assets", "feedback", "version", "validate",
  "session", "allow-host", "disposable", "guard", "cleanup",
];

describe("POSIX scripts/readiness launcher", () => {
  test("is executable and runs --help and version directly and through a symlink", () => {
    const mode = statSync(LAUNCHER).mode;
    assert.ok((mode & 0o111) !== 0, "scripts/readiness must have execute permissions");

    const direct = spawnSync(LAUNCHER, ["--help"], { encoding: "utf8" });
    assert.equal(direct.status, 0, direct.stderr);
    assert.match(direct.stdout, /readiness <command> \[options\]/);
    assert.match(direct.stdout, /readiness <command> --help/);

    const linkDir = mkdtempSync(join(tmpdir(), "readiness-link-"));
    try {
      const link = join(linkDir, "readiness");
      symlinkSync(LAUNCHER, link);
      const viaLink = spawnSync(link, ["version"], { encoding: "utf8" });
      assert.equal(viaLink.status, 0, viaLink.stderr);
      assert.match(viaLink.stdout, /^agent-readiness skill /);
    } finally {
      rmSync(linkDir, { recursive: true, force: true });
    }
  });

  test("selects --experimental-strip-types for Node 22.14-22.17 / 23.0-23.5, omits it for 22.18+ / 23.6+, and refuses <22.14", () => {
    const runWithFakeNode = (fakeVersion: string, extraArgs: string[]) => {
      const bin = mkdtempSync(join(tmpdir(), "fake-node-"));
      try {
        const fakeNode = join(bin, "node");
        writeFileSync(
          fakeNode,
          [
            "#!/bin/sh",
            'if [ "${1:-}" = "-p" ]; then',
            `  printf '%s\\n' '${fakeVersion}'`,
            "  exit 0",
            "fi",
            'printf "%s\\n" "$@"',
          ].join("\n") + "\n",
        );
        chmodSync(fakeNode, 0o755);
        return spawnSync(LAUNCHER, extraArgs, {
          encoding: "utf8",
          env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
        });
      } finally {
        rmSync(bin, { recursive: true, force: true });
      }
    };

    for (const v of ["22.14.0", "22.17.1", "23.5.0"]) {
      const r = runWithFakeNode(v, ["audit", "--tier", "local-exec", "--note", "hello world"]);
      assert.equal(r.status, 0, `${v}: ${r.stderr}`);
      const argv = r.stdout.trim().split("\n");
      assert.equal(argv[0], "--experimental-strip-types", v);
      assert.equal(argv[1], "--disable-warning=ExperimentalWarning", v);
      assert.equal(argv[2], join(SKILL, "scripts", "readiness.ts"), v);
      assert.deepEqual(argv.slice(3), ["audit", "--tier", "local-exec", "--note", "hello world"], v);
    }

    for (const v of ["22.18.0", "22.23.5", "23.6.0", "24.1.0"]) {
      const r = runWithFakeNode(v, ["status", "--json"]);
      assert.equal(r.status, 0, `${v}: ${r.stderr}`);
      const argv = r.stdout.trim().split("\n");
      assert.equal(argv[0], "--disable-warning=ExperimentalWarning", v);
      assert.equal(argv[1], join(SKILL, "scripts", "readiness.ts"), v);
      assert.deepEqual(argv.slice(2), ["status", "--json"], v);
    }

    for (const v of ["20.19.0", "22.13.9"]) {
      const r = runWithFakeNode(v, ["--help"]);
      assert.notEqual(r.status, 0, v);
      assert.match(r.stderr, /needs Node\.js 22\.14 or later/, v);
    }
  });
});

describe("layered per-subcommand --help and actionable missing-flag errors", () => {
  test("top-level help is concise and every subcommand provides focused help with 2-3 examples", () => {
    const repo = materialize("healthy-node");
    const top = readiness(repo, ["--help"]);
    assert.equal(top.code, 0, top.out);
    assert.match(top.out, /Run `readiness <command> --help`/);
    assert.doesNotMatch(top.out, /--max-changes-requested/, "top-level help stays concise instead of dumping every flag");
    assert.equal(readiness(repo, ["-h"]).out, top.out);
    assert.equal(readiness(repo, ["help"]).out, top.out);

    for (const cmd of ALL_COMMANDS) {
      const viaFlag = readiness(repo, [cmd, "--help"]);
      assert.equal(viaFlag.code, 0, `${cmd} --help failed: ${viaFlag.out}`);
      assert.match(viaFlag.out, /^Usage: readiness /, `${cmd} --help has Usage line`);
      assert.match(viaFlag.out, /\nExamples:\n/, `${cmd} --help has Examples section`);
      const examples = viaFlag.out.split("\nExamples:\n")[1].trim().split("\n").map((l) => l.trim()).filter(Boolean);
      assert.ok(examples.length >= 2 && examples.length <= 3, `${cmd} should have 2-3 examples, got ${examples.length}`);
      for (const ex of examples) assert.ok(ex.startsWith(`readiness ${cmd}`), `${cmd} example should invoke ${cmd}: ${ex}`);

      const viaShort = readiness(repo, [cmd, "-h"]);
      assert.equal(viaShort.code, 0, `${cmd} -h failed`);
      assert.equal(viaShort.out, viaFlag.out, `${cmd} -h matches --help`);

      const viaHelp = readiness(repo, ["help", cmd]);
      assert.equal(viaHelp.code, 0, `help ${cmd} failed`);
      assert.equal(viaHelp.out, viaFlag.out, `help ${cmd} matches --help`);
    }

    const unknown = readiness(repo, ["help", "not-a-cmd"]);
    assert.notEqual(unknown.code, 0);
    assert.match(unknown.out, /Unknown command not-a-cmd\. Run `readiness --help`\./);
  });

  test("missing flags and missing values print actionable messages with an example and --help hint", () => {
    const repo = materialize("healthy-node");
    assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
    assert.equal(readiness(repo, ["scan"]).code, 0);

    const missingKind = readiness(repo, ["contract", "add", "--component", "healthy-node"]);
    assert.notEqual(missingKind.code, 0);
    assert.match(missingKind.out, /Missing --kind for `readiness contract`/);
    assert.match(missingKind.out, /Example: `readiness contract add /);
    assert.match(missingKind.out, /Run `readiness contract --help` for options\./);

    const missingResult = readiness(repo, ["record", "--check", "scope.profile"]);
    assert.notEqual(missingResult.code, 0);
    assert.match(missingResult.out, /Missing --result for `readiness record`/);
    assert.match(missingResult.out, /Example: `readiness record /);
    assert.match(missingResult.out, /Run `readiness record --help` for options\./);

    const missingVal = readiness(repo, ["init", "--tier"]);
    assert.notEqual(missingVal.code, 0);
    assert.match(missingVal.out, /--tier needs a value\./);
    assert.match(missingVal.out, /Example: `readiness init --tier /);
    assert.match(missingVal.out, /Run `readiness init --help` for options\./);

    const missingAllowNote = readiness(repo, ["allow-host"]);
    assert.notEqual(missingAllowNote.code, 0);
    assert.match(missingAllowNote.out, /Missing --note/);
    assert.match(missingAllowNote.out, /Example: `readiness allow-host --note /);

    const missingFile = readiness(repo, ["validate"]);
    assert.notEqual(missingFile.code, 0);
    assert.match(missingFile.out, /Missing <file> for `readiness validate`/);
    assert.match(missingFile.out, /Example: `readiness validate /);

    const badLayer = readiness(repo, ["check", "--layer", "9"]);
    assert.notEqual(badLayer.code, 0);
    assert.match(badLayer.out, /--layer must be 0, 1 or all/);
    assert.match(badLayer.out, /readiness check --help/);

    const badBudget = readiness(repo, ["check", "--budget", "0"]);
    assert.notEqual(badBudget.code, 0);
    assert.match(badBudget.out, /--budget takes a positive number of seconds/);
  });
});

describe(".cursor-plugin asset detection", () => {
  test("recognizes .cursor-plugin/plugin.json and .cursor-plugin/marketplace.json as plugin assets", () => {
    const repo = materialize("healthy-node");
    mkdirSync(join(repo, ".cursor-plugin"), { recursive: true });
    writeFileSync(join(repo, ".cursor-plugin/plugin.json"), JSON.stringify({ name: "demo-plugin" }) + "\n");
    writeFileSync(join(repo, ".cursor-plugin/marketplace.json"), JSON.stringify({ name: "demo-marketplace", plugins: [] }) + "\n");
    writeFileSync(join(repo, ".cursor-plugin/notes.txt"), "not a manifest\n");
    mkdirSync(join(repo, "plugin/.cursor-plugin"), { recursive: true });
    writeFileSync(join(repo, "plugin/.cursor-plugin/plugin.json"), JSON.stringify({ name: "nested-plugin" }) + "\n");
    commitAll(repo, "Add Cursor plugin manifests");

    const found = inventory(repo, repo, []);
    const plugins = found.filter((a) => a.kind === "plugin");
    assert.deepEqual(
      plugins.map((a) => ({ path: a.path, ok: a.ok, status: a.status })).sort((a, b) => a.path.localeCompare(b.path)),
      [
        { path: ".cursor-plugin/marketplace.json", ok: true, status: "Present" },
        { path: ".cursor-plugin/plugin.json", ok: true, status: "Present" },
        { path: "plugin/.cursor-plugin/plugin.json", ok: true, status: "Present" },
      ],
    );
    assert.ok(!found.some((a) => a.path.endsWith("notes.txt")), "non-manifest files under .cursor-plugin/ are ignored");
    assert.ok(missingAssets(plugins).includes("an AGENTS.md"), "plugin manifests do not satisfy unrelated asset kinds");

    assert.equal(readiness(repo, ["init", "--tier", "read-only"]).code, 0);
    assert.equal(readiness(repo, ["scan"]).code, 0);
    const listed = readiness(repo, ["assets"]);
    assert.equal(listed.code, 0, listed.out);
    assert.match(listed.out, /^plugin\s+\.cursor-plugin\/plugin\.json\b/m);
    assert.match(listed.out, /^plugin\s+\.cursor-plugin\/marketplace\.json\b/m);
  });
});
