import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { CAPS_ADDED, ContainerSession, detectRuntime, freshOfflineStartArgs, freshOnlineStartArgs, hostUser, limitsFor, postInstallImageTag, wipeOnlineCachesCommand } from "../skill/agent-readiness/scripts/lib/container.ts";
import { diagnose, registryFetch } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { componentLevel, statesOf } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { restoreHomeCaches, snapshotHomeCaches, wipeOnlineCaches } from "../skill/agent-readiness/scripts/lib/proofenv.ts";
import { OFFLINE_CONFIRMED, checkExecutors, confirmationEvidence, containerExecutor, evidenceFromPhase, newBudget, runContract, vmExecutor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor, Executors } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { Audit, Evidence } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const next = loadRubric("2026-12-beta");
const beta = loadRubric("2026-11-beta");

const states = (audit: Audit, rubric = next) => componentStates(audit, rubric, "app");
const level = (audit: Audit, rubric = next) => componentLevel(rubric, statesOf(states(audit, rubric)));

// The app's test run as the replay records it: failed with the network cut, then the later rows.
function onlyOnline(rows: { online: Evidence["result"][]; confirm?: Evidence["result"]; fetchFrom?: string }): Audit {
  const audit = makeAudit({ rubric: "2026-12-beta", components: [{ id: "app", share: 1, faults: "pass" }] });
  const first = audit.evidence.find((e) => e.condition === "clean.test")!;
  Object.assign(first, {
    result: "fail",
    summary: "test failed: a test tried to reach the network, which is off while tests run",
    diagnosis: { cause: "network", detail: rows.fetchFrom ? `the test run tried to fetch a dependency or plugin from ${rows.fetchFrom}` : "a test tried to reach the network, which is off while tests run", ...(rows.fetchFrom ? { fetchFrom: rows.fetchFrom } : {}) },
    attribution: { verdict: "environment", basis: "experiment", changed: "network", detail: "the tests passed when run again with the network on" },
  });
  let prev = first;
  for (const result of rows.online) {
    const row: Evidence = { ...first, id: `ev-0${audit.evidence.length + 10}`, result, network: "on", summary: `test ${result}, with the network on`, diagnosis: undefined, attribution: undefined, supersededBy: undefined };
    prev.supersededBy = row.id;
    audit.evidence.push(row);
    prev = row;
  }
  if (rows.confirm) {
    audit.evidence.push({ id: "ev-090", checkId: "bootstrap.cold_replay", condition: "clean.offline", component: "app", strength: "clean_replay", where: "container", result: rows.confirm, command: first.command, cwd: "app", summary: `confirmation ${rows.confirm}`, at: first.at, ...(rows.confirm === "fail" ? { attribution: { verdict: "repo" as const, basis: "experiment" as const, changed: "network" as const, detail: OFFLINE_CONFIRMED } } : {}) });
  }
  return audit;
}

describe("offline tests at Level 2 (2026-12-beta, option 5A)", () => {
  test("tests that pass in a container, whose network is cut for them, meet it", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
    assert.deepEqual([states(audit)["clean.offline"].state, states(audit)["clean.offline"].reason], ["met", "passed with the network cut"]);
    assert.equal(level(audit).level, 2);
  });

  test("a pass only with the network on fails it only when a second run with it cut fails again, citing all three runs", () => {
    const audit = onlyOnline({ online: ["pass"], confirm: "fail" });
    const s = states(audit)["clean.offline"];
    assert.equal(s.state, "not_met");
    assert.equal(s.reason, "the tests pass only with the network on: they failed with it cut, passed with it on, and failed again with it cut");
    assert.deepEqual(s.evidence, ["ev-002", "ev-013", "ev-090"]);
    assert.deepEqual(s.state === "not_met" && s.grounds, [{ kind: "experiment", changed: "network", control: "ev-013", runs: [{ network: "cut", result: "fail", cause: "network" }, { network: "on", result: "pass" }, { network: "cut", result: "fail" }], evidence: ["ev-002", "ev-013", "ev-090"] }]);
    assert.equal(states(audit)["clean.test"].state, "met", "Level 1 still holds with the network on");
    assert.deepEqual(level(audit), { level: 1, couldBe: null, missing: ["clean.offline"], unknown: [] });
    const r = reportFor(audit);
    assert.deepEqual(r.roadmap.items.filter((i) => i.status === "next" && i.id !== "owner").map((i) => i.id), ["clean.offline:app"]);
    assert.match(r.actions[0].title, /^Make app's tests pass without the network$/);
    assert.match(r.executive.headline, /^Agents can build and test app, but its tests pass only with the network on/);
    assert.equal(r.details.checks.find((c) => c.id === "bootstrap.cold_replay")!.ok, false);
  });

  test("one flaky failure with the network cut never blames the repo: a second run that passes, or none, leaves it undetermined", () => {
    for (const [audit, why] of [
      [onlyOnline({ online: ["pass"], confirm: "pass" }), /that failure was flaky rather than a need for the network/],
      [onlyOnline({ online: ["pass"] }), /the second run with it cut that would settle whether they need it didn't run/],
      [onlyOnline({ online: ["fail", "pass"] }), /passed only on a second try with it on, so they are flaky/],
    ] as const) {
      const s = states(audit)["clean.offline"];
      assert.equal(s.state, "unknown");
      assert.match(s.reason, /^undetermined: /);
      assert.match(s.reason, why);
      assert.deepEqual(level(audit), { level: 1, couldBe: 2, missing: [], unknown: ["clean.offline"] });
    }
  });

  test("a second run with the network cut that this machine blocked reads blocked, never not met", () => {
    const audit = onlyOnline({ online: ["pass"], confirm: "fail" });
    const conf = audit.evidence.find((e) => e.id === "ev-090")!;
    conf.blocked = "the test ran out of memory on this machine";
    delete conf.attribution;
    const s = states(audit)["clean.offline"];
    assert.equal(s.state, "blocked");
    assert.equal(s.reason, "the second run with the network cut was blocked on this machine (the test ran out of memory on this machine), so whether the tests need the network is unproven here");
    assert.deepEqual(s.evidence, ["ev-002", "ev-013", "ev-090"]);
    assert.deepEqual(level(audit), { level: 1, couldBe: 2, missing: [], unknown: ["clean.offline"] });
  });

  test("a test run that fetched a dependency from a package registry is an install gap, undetermined, not tests that need the network", () => {
    const audit = onlyOnline({ online: ["pass"], confirm: "fail", fetchFrom: "repo.maven.apache.org" });
    const s = states(audit)["clean.offline"];
    assert.equal(s.state, "unknown");
    assert.match(s.reason, /^undetermined: the test run fetched a dependency or plugin from repo\.maven\.apache\.org with the network cut, which is a gap in the install rather than tests that need the network/);
  });

  test("where this machine can't cut the network it is blocked, so the component reads Level 1 that could be Level 2", () => {
    const vm = makeAudit({ components: [{ id: "app", share: 1, faults: "pass", where: "disposable_vm" }] });
    for (const e of vm.evidence) e.strength = "clean_replay";
    vm.environment.proofEnv = { kind: "disposable_vm", id: "vm", imageSource: null, network: "on", canary: { ok: true, checks: [] }, proves: true };
    assert.equal(states(vm)["clean.offline"].state, "blocked");
    assert.match(states(vm)["clean.offline"].reason, /because this VM couldn't cut it/);
    assert.deepEqual(level(vm), { level: 1, couldBe: 2, missing: [], unknown: ["clean.offline"] });
    vm.environment.proofEnv.network = "cut";
    assert.equal(states(vm)["clean.offline"].state, "met");
    assert.equal(level(vm).level, 2);
  });

  test("on a VM that can't cut the network, the headline names the network as what kept Level 2 from being proved, not a container runtime", () => {
    const vm = makeAudit({ components: [{ id: "app", share: 1, faults: "pass", where: "disposable_vm" }] });
    for (const e of vm.evidence) e.strength = "clean_replay";
    vm.environment.containerRuntime = null;
    vm.environment.proofEnv = { kind: "disposable_vm", id: "vm", imageSource: null, network: "on", canary: { ok: true, checks: [] }, proves: true };
    const r = reportFor(vm);
    assert.deepEqual([r.maturity.level, r.maturity.outcome], [1, "blocked"]);
    assert.match(r.executive.headline, /^Level 2 couldn't be proved for app because the network couldn't be cut for the tests on this machine\./);
    assert.doesNotMatch(r.executive.headline, /container runtime/);
  });

  test("it follows the clean test run until that is met", () => {
    const blocked = makeAudit({ components: [{ id: "app", share: 1, test: "not_run" }] });
    blocked.evidence.find((e) => e.condition === "clean.test")!.blocked = "no container runtime on this machine";
    assert.equal(states(blocked)["clean.offline"].state, "blocked");
    const failing = makeAudit({ components: [{ id: "app", share: 1, test: "fail" }] });
    assert.equal(states(failing)["clean.offline"].state, "unknown", "never a second accusation beside the failing tests");
  });

  test("released rubrics don't read it", () => {
    const audit = onlyOnline({ online: ["pass"], confirm: "fail" });
    audit.rubric = "2026-11-beta";
    assert.equal(level(audit, beta).level, 2);
  });
});

describe("the replay's second run with the network cut", () => {
  // pocketbase@7f2773e's OAuth2 test downloads an avatar from pocketbase.io.
  const run = async (answers: { exitCode: number; output: string }[]) => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.evidence = [];
    const testCmd = audit.contract.find((c) => c.kind === "test")!;
    const network: boolean[] = [];
    let testRuns = 0;
    const ex: Executor = {
      where: "container",
      strength: "clean_replay",
      image: "golang:1.27",
      imageSource: "audit",
      root: "/work",
      exec: async (command) => {
        if (command !== testCmd.command) return { timedOut: false, durationMs: 1, exitCode: 0, output: "" };
        network.push(ex.networkOff === false);
        return { timedOut: false, durationMs: 1, ...answers[testRuns++] };
      },
      offline: () => (ex.networkOff = true),
      online: () => ((ex.networkOff = false), true),
      networkOff: null,
      close: () => {},
    };
    const results = await runContract(ex, audit.contract, { components: new Set(["app"]), budget: newBudget(10, 10), registryValues: [], reruns: ["network"] });
    for (const r of results) evidenceFromPhase(audit, ex, r, []);
    for (const r of results) confirmationEvidence(audit, ex, r, []);
    return { audit, testRuns, network, offline: states(audit)["clean.offline"], clean: states(audit)["clean.test"] };
  };
  const cut = { exitCode: 1, output: "--- FAIL: TestRecordAuthWithOAuth2 (0.01s)\n    dial tcp: lookup pocketbase.io: no such host\nFAIL\n" };
  const pass = { exitCode: 0, output: "--- PASS: TestRecordAuthWithOAuth2 (0.01s)\nok\n" };

  test("runs once more with the network cut after a pass with it on, and a second failure holds Level 2", async () => {
    const r = await run([cut, pass, cut]);
    assert.equal(r.testRuns, 3);
    assert.deepEqual(r.network, [false, true, false], "cut, on, cut again");
    assert.equal(r.clean.state, "met");
    assert.equal(r.offline.state, "not_met");
    const confirm = r.audit.evidence.find((e) => e.condition === "clean.offline")!;
    assert.deepEqual([confirm.contractId, confirm.kind, confirm.supersededBy], [undefined, undefined, undefined], "it never stands in for the command's own result");
    assert.match(confirm.summary, /^test failed again with the network cut \(.*\), after passing with it on$/);
  });

  test("a second run with the network cut that this machine blocked is recorded blocked, with no repo verdict", async () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    const cmd = audit.contract.find((c) => c.kind === "test")!;
    const ex = { where: "container", strength: "clean_replay", image: "golang:1.27" } as Executor;
    const outcome = { exitCode: 137, timedOut: false, durationMs: 1, output: "Killed" };
    const row = confirmationEvidence(audit, ex, { cmd, status: "fail", outcome, diagnosis: { cause: "network", detail: "a test tried to reach the network" }, note: "", confirmation: { cmd, status: "fail", outcome, diagnosis: { cause: "resource", detail: "the test ran out of memory", limit: "memory" }, note: "", blocked: "the test ran out of memory on this machine" } }, [])!;
    assert.deepEqual([row.result, row.blocked, row.attribution], ["fail", "the test ran out of memory on this machine", undefined]);
    assert.match(row.summary, /^test's second run with the network cut was blocked on this machine \(the test ran out of memory on this machine\)$/);
  });

  test("a second pass with the network cut is a flaky failure", async () => {
    const r = await run([cut, pass, pass]);
    assert.equal(r.offline.state, "unknown");
  });

  test("a registry fetch with the network cut gets no second run", async () => {
    const maven = { exitCode: 1, output: "[ERROR] Plugin org.apache.maven.plugins:maven-surefire-plugin:3.5.2 or one of its dependencies could not be resolved:\n[ERROR] \tCould not transfer artifact org.apache.maven.surefire:surefire-junit-platform:jar:3.5.2 from/to central (https://repo.maven.apache.org/maven2): Network is unreachable\n" };
    const r = await run([maven, pass]);
    assert.equal(r.testRuns, 2);
    assert.equal(r.offline.state, "unknown");
    assert.match(r.offline.reason, /repo\.maven\.apache\.org/);
  });
});

describe("a build tool's fetch from a package registry, told apart from tests that call the network", () => {
  test("names the registry for Maven, Gradle, Go and pip fetches", () => {
    assert.equal(registryFetch("Could not transfer artifact org.junit:junit-bom:pom:5.11.4 from/to central (https://repo.maven.apache.org/maven2): Network is unreachable"), "repo.maven.apache.org");
    assert.equal(registryFetch("> Could not GET 'https://plugins.gradle.org/m2/org/jetbrains/kotlin/jvm/x.pom'."), "plugins.gradle.org");
    assert.equal(registryFetch('go: downloading golang.org/x/text v0.3.0\nGet "https://proxy.golang.org/golang.org/x/text/@v/v0.3.0.zip": dial tcp: lookup proxy.golang.org: no such host'), "proxy.golang.org");
    assert.equal(registryFetch("Could not fetch URL https://pypi.org/simple/requests/: There was a problem confirming the ssl certificate"), "pypi.org");
    const d = diagnose("[ERROR] Could not transfer artifact a:b:jar:1 from/to central (https://repo.maven.apache.org/maven2): Network is unreachable", false, "test");
    assert.deepEqual([d.cause, d.fetchFrom], ["network", "repo.maven.apache.org"]);
  });

  test("a test's own call to a host, even a registry's, isn't a fetch by a build tool", () => {
    assert.equal(registryFetch('fetch_test.go:20: Get "https://api.stripe.com/v1": dial tcp: lookup api.stripe.com: Temporary failure in name resolution'), null);
    const node = "not ok 1 - the package registry answers\n  error: 'fetch failed'\n  cause: Error: getaddrinfo EAI_AGAIN registry.npmjs.org";
    assert.equal(registryFetch(node), null);
    assert.equal(diagnose(node, false, "test").fetchFrom, undefined);
    assert.equal(diagnose(node, false, "test").cause, "network");
  });
});

describe("fresh-container and cache-wiped offline confirmation after an online retry", () => {
  test("freshOfflineStartArgs boots the post-install snapshot with --network none and hardened limits", () => {
    const tag = postInstallImageTag("readiness-aud-123");
    assert.equal(tag, "readiness-postinstall-readiness-aud-123:latest");
    const args = freshOfflineStartArgs("readiness-aud-123-confirm", tag, "/tmp/work", limitsFor(4, 8 * 1024 ** 3));
    const pairs = args.map((a, i) => `${a} ${args[i + 1]}`);
    assert.ok(pairs.includes("--network none"), "fresh confirmation container starts offline with --network none");
    assert.ok(args.includes("--cap-drop=ALL"));
    assert.deepEqual(args.filter((a) => a.startsWith("--cap-add=")), CAPS_ADDED.map((c) => `--cap-add=${c}`));
    assert.ok(pairs.includes("--security-opt no-new-privileges"));
    assert.ok(args.includes(tag));
    assert.match(wipeOnlineCachesCommand("/tmp/.readiness-online-abc"), /-newer '\/tmp\/\.readiness-online-abc' -delete/);
  });

  test("VM home cache snapshot/restore and timestamp wipe discard online-warmed caches while keeping post-install caches", () => {
    const base = mkdtempSync(join(tmpdir(), "readiness-cache-"));
    try {
      const home = join(base, "home");
      const snap = join(base, "snap");
      mkdirSync(join(home, "cache"), { recursive: true });
      writeFileSync(join(home, "cache", "installed.tgz"), "post-install");
      assert.equal(snapshotHomeCaches(home, snap), true);

      // Simulate an online retry warming a new browser/model cache entry.
      writeFileSync(join(home, "cache", "downloaded-online.bin"), "warmed-online");
      assert.equal(existsSync(join(home, "cache", "downloaded-online.bin")), true);

      assert.equal(restoreHomeCaches(home, snap), true);
      assert.equal(existsSync(join(home, "cache", "downloaded-online.bin")), false, "online-warmed cache is gone before offline confirmation");
      assert.equal(readFileSync(join(home, "cache", "installed.tgz"), "utf8"), "post-install");

      // Timestamp-based wipe fallback deletes only entries written after the online retry started.
      const before = Date.now() - 5000;
      const oldFile = join(home, "cache", "installed.tgz");
      utimesSync(oldFile, new Date(before - 5000), new Date(before - 5000));
      writeFileSync(join(home, "cache", "late-online.bin"), "late");
      assert.equal(wipeOnlineCaches(home, before), 1);
      assert.equal(existsSync(join(home, "cache", "late-online.bin")), false);
      assert.equal(existsSync(oldFile), true);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("reconnectNetwork() starts a fresh online container from postInstallSnapshot after confirmInFreshContainer()", () => {
    const base = mkdtempSync(join(tmpdir(), "readiness-reconnect-"));
    try {
      const tag = postInstallImageTag("readiness-aud-456");
      const args = freshOnlineStartArgs("readiness-aud-456-online-abc", tag, "/tmp/work", limitsFor(4, 8 * 1024 ** 3));
      const pairs = args.map((a, i) => `${a} ${args[i + 1]}`);
      assert.ok(!pairs.includes("--network none"), "fresh online container must not pass --network none");
      assert.ok(args.includes("--cap-drop=ALL"));
      assert.deepEqual(args.filter((a) => a.startsWith("--cap-add=")), CAPS_ADDED.map((c) => `--cap-add=${c}`));
      assert.ok(pairs.includes("--security-opt no-new-privileges"));
      assert.ok(args.includes(tag));

      // Drive ContainerSession.reconnectNetwork() against a fake runtime script after freshConfirmUsed=true.
      const logFile = join(base, "calls.log");
      const bin = join(base, "fake-docker");
      writeFileSync(
        bin,
        [
          "#!/usr/bin/env bash",
          `printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}`,
          'if [ "$1" = "network" ] && [ "$2" = "connect" ]; then exit 1; fi',
          "exit 0",
        ].join("\n") + "\n",
      );
      chmodSync(bin, 0o755);

      const session = new ContainerSession({ bin }, "readiness-aud-456-confirm-aaa", "node:22-bookworm", base, [], null, limitsFor(4, 8 * 1024 ** 3));
      session.offline = true;
      session.freshConfirmUsed = true;
      session.cutFrom = ["bridge"];
      session.postInstallSnapshot = tag;

      assert.equal(session.reconnectNetwork(), true, "reconnectNetwork must succeed by starting a fresh online container");
      assert.equal(session.offline, false);
      assert.equal(session.freshConfirmUsed, false);
      assert.equal(session.reconnectedOnline, true);
      assert.match(session.name, /^readiness-aud-456-online-[0-9a-f]+$/);

      const calls = readFileSync(logFile, "utf8").trim().split("\n");
      assert.ok(calls.some((c) => c.startsWith("run -d --rm --name readiness-aud-456-online-") && !c.includes("--network none") && c.includes(tag)), calls.join("\n"));
      assert.ok(calls.some((c) => c.startsWith("rm -f readiness-aud-456-confirm-aaa")), calls.join("\n"));
      assert.ok(!calls.some((c) => c.startsWith("network connect")), "must not attempt docker network connect on a --network none container");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("B7: vmExecutor checks cloud metadata IP egress before online commands and blocks when a metadata IP is reachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "readiness-b7-meta-"));
    writeFileSync(join(dir, "package.json"), "{}");
    try {
      // 1. Default vmExecutor runs runMetadataEgressCheck() on first online command and populates metadataEgress.
      const defaultEx = vmExecutor(dir, [], false, true);
      try {
        const res = await defaultEx.exec("echo ok", ".", 10);
        assert.ok(defaultEx.metadataEgress !== null, "vmExecutor must run metadata egress check before online commands");
        assert.equal(defaultEx.metadataEgress!.blockedIps.length + defaultEx.metadataEgress!.reachableIps.length, 2);
        if (defaultEx.metadataEgress!.ok) {
          assert.equal(res.exitCode, 0);
          assert.equal(res.output.trim(), "ok");
        }
      } finally {
        defaultEx.close();
      }

      // 2. When 169.254.169.254 is reachable, vmExecutor refuses online execution and checkExecutors blocks the executor.
      let probeCalls = 0;
      const exposedEx = vmExecutor(dir, [], false, true, {
        checkMetadataEgress: async () => {
          probeCalls++;
          return {
            ok: false,
            blockedIps: ["fd00:ec2::254"],
            reachableIps: ["169.254.169.254"],
            blocked_by: "cloud metadata IP reachable during online phase (169.254.169.254)",
            detail: "cloud metadata endpoint (169.254.169.254) is reachable from the online setup environment",
          };
        },
      });
      try {
        const blockedOut = await exposedEx.exec("echo should-not-run", ".", 10);
        assert.equal(probeCalls, 1);
        assert.equal(blockedOut.exitCode, null);
        assert.match(blockedOut.output, /blocked \(cloud metadata IP reachable during online phase \(169\.254\.169\.254\)\)/);
        assert.doesNotMatch(blockedOut.output, /should-not-run/);
      } finally {
        exposedEx.close();
      }

      // 3. checkExecutors() also enforces metadata egress on disposable_vm executors and replaces exposed VMs with unavailableExecutor.
      const exposedForCheck = vmExecutor(dir, [], false, true, {
        checkMetadataEgress: async () => ({
          ok: false,
          blockedIps: ["fd00:ec2::254"],
          reachableIps: ["169.254.169.254"],
          blocked_by: "cloud metadata IP reachable during online phase (169.254.169.254)",
          detail: "cloud metadata endpoint (169.254.169.254) is reachable",
        }),
      });
      const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
      audit.environment.proofEnv = { kind: "disposable_vm", id: "cursor_cloud_agent", imageSource: null, network: null, canary: { ok: true, checks: [] }, proves: true };
      const initialExs: Executors = {
        groups: [{ ex: exposedForCheck, components: ["app"], repoWide: true }],
        forComponent: () => exposedForCheck,
        repo: exposedForCheck,
        close: () => exposedForCheck.close(),
      };
      const logs: string[] = [];
      const checked = await checkExecutors(audit, initialExs, audit.profile!, (l) => logs.push(l));
      try {
        assert.match(checked.repo.unavailable ?? "", /cloud metadata IP reachable during online phase \(169\.254\.169\.254\)/);
        assert.equal(audit.environment.proofEnv.proves, false);
        assert.ok(logs.some((l) => /failed its metadata egress check/.test(l)), logs.join("\n"));
      } finally {
        checked.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("B7: vmExecutor snapshots HOME caches before online retry and restores pre-online caches before offline confirmation", () => {
    const dir = mkdtempSync(join(tmpdir(), "readiness-b7-cache-"));
    try {
      const ex = vmExecutor(dir, [], false, true, { canCutNetwork: () => true });
      try {
        assert.ok(ex.homeDir, "vmExecutor must expose throwaway homeDir");
        const installedFile = join(ex.homeDir!, "cache", "installed.tgz");
        const onlineFile = join(ex.homeDir!, "cache", "warmed-online.bin");
        writeFileSync(installedFile, "post-install");

        // 1. Enter offline phase (first offline test run fails).
        assert.equal(ex.offline(), true);
        // 2. Re-enable network for online retry -> snapshots pre-online HOME caches.
        assert.equal(ex.online!(), true);
        // 3. Online retry warms a new cache entry inside HOME.
        writeFileSync(onlineFile, "downloaded-during-online-retry");
        assert.equal(existsSync(onlineFile), true);
        // 4. Cut network again for offline confirmation -> restores pre-online HOME snapshot.
        assert.equal(ex.offline(), true);
        assert.equal(existsSync(onlineFile), false, "online-warmed cache must be removed before offline confirmation");
        assert.equal(readFileSync(installedFile, "utf8"), "post-install", "post-install cache must be preserved");
      } finally {
        ex.close();
      }

      // Fallback path: if snapshotHome returns false, wipeOnlineCaches clears online-created files.
      let wipeCalled = false;
      const exFallback = vmExecutor(dir, [], false, true, {
        canCutNetwork: () => true,
        snapshotHome: () => false,
        wipeCaches: (homeDir, sinceMs) => {
          wipeCalled = true;
          return wipeOnlineCaches(homeDir, sinceMs);
        },
      });
      try {
        assert.equal(exFallback.offline(), true);
        assert.equal(exFallback.online!(), true);
        const lateFile = join(exFallback.homeDir!, "cache", "late-online.bin");
        writeFileSync(lateFile, "late");
        const future = new Date(Date.now() + 5000);
        utimesSync(lateFile, future, future);
        assert.equal(exFallback.offline(), true);
        assert.equal(wipeCalled, true, "wipeOnlineCaches fallback must run when snapshotHome fails");
        assert.equal(existsSync(lateFile), false);
      } finally {
        exFallback.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("B7: addTool() refreshes postInstallSnapshot before confirmInFreshContainer(), cleans up the superseded snapshot, and preserves --network none", () => {
    const base = mkdtempSync(join(tmpdir(), "readiness-addtool-ok-"));
    try {
      const logFile = join(base, "calls.log");
      const bin = join(base, "fake-docker");
      writeFileSync(
        bin,
        [
          "#!/usr/bin/env bash",
          `printf '%s\\n' "$*" >> ${JSON.stringify(logFile)}`,
          'if [ "$1" = "exec" ] && printf "%s" "$*" | grep -q "/sys/class/net"; then',
          '  echo "lo unknown"',
          "  exit 0",
          "fi",
          "exit 0",
        ].join("\n") + "\n",
      );
      chmodSync(bin, 0o755);

      const initialName = "readiness-aud-git-ok";
      const initialTag = postInstallImageTag(initialName);
      const session = new ContainerSession({ bin }, initialName, "ghcr.io/astral-sh/uv:python3.10-trixie-slim", base, [], null, limitsFor(4, 8 * 1024 ** 3));
      session.offline = true;
      session.cutFrom = ["bridge"];
      const ex = containerExecutor(session, base, "audit");

      assert.equal(ex.addTool!("git"), true, "addTool must succeed when install and snapshot refresh succeed");
      assert.equal(session.offline, true, "session must return to offline after addTool");
      assert.equal(session.freshConfirmUsed, true, "disconnectNetwork must still use confirmInFreshContainer()");
      assert.equal(session.reconnectedOnline, false);
      assert.equal(ex.networkOff, true);
      assert.ok(session.postInstallSnapshot, "updated postInstallSnapshot must be set");
      assert.notEqual(session.postInstallSnapshot, initialTag, "postInstallSnapshot must be refreshed to a new tag");
      assert.match(session.name, /^readiness-aud-git-ok-confirm-[0-9a-f]+$/);

      const updatedTag = session.postInstallSnapshot!;
      const calls = readFileSync(logFile, "utf8").trim().split("\n");
      const idxFirstCommit = calls.findIndex((c) => c === `commit ${initialName} ${initialTag}`);
      const idxInstall = calls.findIndex((c) => c.startsWith("exec ") && c.includes("command -v git"));
      const idxRefreshCommit = calls.findIndex((c) => c === `commit ${initialName} ${updatedTag}`);
      const idxRmiOld = calls.findIndex((c) => c === `rmi -f ${initialTag}`);
      const idxFreshRun = calls.findIndex((c) => c.startsWith("run -d --rm --network none --name readiness-aud-git-ok-confirm-") && c.includes(updatedTag));
      const idxRmOnline = calls.findIndex((c) => c === `rm -f ${initialName}`);

      assert.ok(idxFirstCommit >= 0, calls.join("\n"));
      assert.ok(idxInstall > idxFirstCommit, calls.join("\n"));
      assert.ok(idxRefreshCommit > idxInstall, "snapshot refresh must run after tool install");
      assert.ok(idxRmiOld > idxRefreshCommit, "superseded snapshot must be removed after refreshed snapshot commits");
      assert.ok(idxFreshRun > idxRefreshCommit, "fresh --network none container must start after refreshed snapshot commits");
      assert.ok(idxRmOnline > idxFreshRun, "online container must be destroyed after fresh --network none container starts");
      assert.ok(!calls.some((c) => c.startsWith("run -d --rm --network none") && c.includes(initialTag)), "must never boot confirm container from stale pre-addTool snapshot");

      const confirmName = session.name;
      session.remove();
      const afterRemove = readFileSync(logFile, "utf8").trim().split("\n");
      assert.equal(session.postInstallSnapshot, null);
      assert.ok(afterRemove.includes(`rm -f ${confirmName}`), afterRemove.join("\n"));
      assert.ok(afterRemove.includes(`rmi -f ${updatedTag}`), afterRemove.join("\n"));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("B7: failed addTool() or failed snapshot refresh never overwrites postInstallSnapshot and still swaps to a fresh --network none container", () => {
    const base = mkdtempSync(join(tmpdir(), "readiness-addtool-fail-"));
    try {
      // Case 1: tool install command fails (ok: false).
      const failLog = join(base, "fail-install.log");
      const failBin = join(base, "fake-docker-fail-install");
      writeFileSync(
        failBin,
        [
          "#!/usr/bin/env bash",
          `printf '%s\\n' "$*" >> ${JSON.stringify(failLog)}`,
          'if [ "$1" = "exec" ] && printf "%s" "$*" | grep -q "apt-get install"; then exit 1; fi',
          'if [ "$1" = "exec" ] && printf "%s" "$*" | grep -q "/sys/class/net"; then echo "lo unknown"; exit 0; fi',
          "exit 0",
        ].join("\n") + "\n",
      );
      chmodSync(failBin, 0o755);

      const name1 = "readiness-aud-git-fail";
      const tag1 = postInstallImageTag(name1);
      const s1 = new ContainerSession({ bin: failBin }, name1, "ghcr.io/astral-sh/uv:python3.10-trixie-slim", base, [], null, limitsFor(4, 8 * 1024 ** 3));
      s1.offline = true;
      s1.cutFrom = ["bridge"];
      const ex1 = containerExecutor(s1, base, "audit");

      assert.equal(ex1.addTool!("git"), false, "failed tool install must return false");
      assert.equal(s1.postInstallSnapshot, tag1, "failed addTool must not overwrite postInstallSnapshot");
      assert.equal(s1.offline, true);
      assert.equal(s1.freshConfirmUsed, true, "disconnectNetwork must still replace tainted online container with --network none");
      const calls1 = readFileSync(failLog, "utf8").trim().split("\n");
      assert.equal(calls1.filter((c) => c.startsWith("commit ")).length, 1, "must not re-commit snapshot when addTool fails");
      assert.ok(!calls1.some((c) => c.startsWith("rmi ")), "must not remove valid pre-addTool snapshot when addTool fails");
      assert.ok(calls1.some((c) => c.startsWith("run -d --rm --network none --name readiness-aud-git-fail-confirm-") && c.includes(tag1)), calls1.join("\n"));
      assert.ok(calls1.includes(`rm -f ${name1}`), calls1.join("\n"));

      // Case 2: tool install succeeds, but snapshot refresh commit fails.
      const commitFailLog = join(base, "fail-commit.log");
      const commitCount = join(base, "commit.count");
      const commitFailBin = join(base, "fake-docker-fail-commit");
      writeFileSync(commitCount, "0");
      writeFileSync(
        commitFailBin,
        [
          "#!/usr/bin/env bash",
          `printf '%s\\n' "$*" >> ${JSON.stringify(commitFailLog)}`,
          'if [ "$1" = "commit" ]; then',
          `  n=$(cat ${JSON.stringify(commitCount)})`,
          "  n=$((n + 1))",
          `  printf '%s' "$n" > ${JSON.stringify(commitCount)}`,
          '  if [ "$n" -ge 2 ]; then exit 1; fi',
          "fi",
          'if [ "$1" = "exec" ] && printf "%s" "$*" | grep -q "/sys/class/net"; then echo "lo unknown"; exit 0; fi',
          "exit 0",
        ].join("\n") + "\n",
      );
      chmodSync(commitFailBin, 0o755);

      const name2 = "readiness-aud-git-commitfail";
      const tag2 = postInstallImageTag(name2);
      const s2 = new ContainerSession({ bin: commitFailBin }, name2, "ghcr.io/astral-sh/uv:python3.10-trixie-slim", base, [], null, limitsFor(4, 8 * 1024 ** 3));
      s2.offline = true;
      s2.cutFrom = ["bridge"];
      const ex2 = containerExecutor(s2, base, "audit");

      assert.equal(ex2.addTool!("git"), false, "addTool must return false when snapshot refresh fails and confirm container boots from stale snapshot");
      assert.equal(s2.postInstallSnapshot, tag2, "prior snapshot stays intact when refresh commit fails");
      assert.equal(s2.freshConfirmUsed, true);
      const calls2 = readFileSync(commitFailLog, "utf8").trim().split("\n");
      assert.ok(!calls2.some((c) => c.startsWith("rmi ")), "prior snapshot must not be deleted when refresh commit fails");
      assert.ok(calls2.some((c) => c.startsWith("run -d --rm --network none --name readiness-aud-git-commitfail-confirm-") && c.includes(tag2)), calls2.join("\n"));
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  test("B7: superseded snapshot rmi failure never crashes addTool() and deferred cleanup removes prior snapshot after container exit", () => {
    const base = mkdtempSync(join(tmpdir(), "readiness-addtool-cleanup-"));
    try {
      // Part 1: rmi failure during refresh does not crash addTool() and is retried on remove().
      const rmiFailLog = join(base, "rmi-fail.log");
      const rmiFailBin = join(base, "fake-docker-rmi-fail");
      writeFileSync(
        rmiFailBin,
        [
          "#!/usr/bin/env bash",
          `printf '%s\\n' "$*" >> ${JSON.stringify(rmiFailLog)}`,
          'if [ "$1" = "rmi" ]; then exit 1; fi',
          'if [ "$1" = "exec" ] && printf "%s" "$*" | grep -q "/sys/class/net"; then echo "lo unknown"; exit 0; fi',
          "exit 0",
        ].join("\n") + "\n",
      );
      chmodSync(rmiFailBin, 0o755);

      const name1 = "readiness-aud-rmi";
      const tag1 = postInstallImageTag(name1);
      const s1 = new ContainerSession({ bin: rmiFailBin }, name1, "ghcr.io/astral-sh/uv:python3.10-trixie-slim", base, [], null, limitsFor(4, 8 * 1024 ** 3));
      s1.offline = true;
      s1.cutFrom = ["bridge"];
      const ex1 = containerExecutor(s1, base, "audit");

      assert.equal(ex1.addTool!("git"), true, "rmi failure must be best-effort and never crash addTool()");
      const updated1 = s1.postInstallSnapshot!;
      assert.notEqual(updated1, tag1);
      s1.remove();
      const calls1 = readFileSync(rmiFailLog, "utf8").trim().split("\n");
      assert.ok(calls1.filter((c) => c === `rmi -f ${tag1}`).length >= 2, "failed rmi of superseded snapshot is retried on container swap / remove");
      assert.ok(calls1.includes(`rmi -f ${updated1}`), "active snapshot is removed on session.remove()");

      // Part 2: when online container was started from the prior snapshot (freshConfirmUsed=true),
      // rmi of the prior snapshot waits until after that online container is destroyed.
      const deferLog = join(base, "defer.log");
      const deferBin = join(base, "fake-docker-defer");
      writeFileSync(
        deferBin,
        [
          "#!/usr/bin/env bash",
          `printf '%s\\n' "$*" >> ${JSON.stringify(deferLog)}`,
          'if [ "$1" = "exec" ] && printf "%s" "$*" | grep -q "/sys/class/net"; then echo "lo unknown"; exit 0; fi',
          "exit 0",
        ].join("\n") + "\n",
      );
      chmodSync(deferBin, 0o755);

      const base2 = "readiness-aud-defer";
      const priorTag = postInstallImageTag(base2);
      const s2 = new ContainerSession({ bin: deferBin }, `${base2}-confirm-aaa`, "ghcr.io/astral-sh/uv:python3.10-trixie-slim", base, [], null, limitsFor(4, 8 * 1024 ** 3));
      s2.offline = true;
      s2.freshConfirmUsed = true;
      s2.cutFrom = ["bridge"];
      s2.postInstallSnapshot = priorTag;
      const ex2 = containerExecutor(s2, base, "audit");

      assert.equal(ex2.addTool!("git"), true);
      const newTag = s2.postInstallSnapshot!;
      assert.notEqual(newTag, priorTag);
      const calls2 = readFileSync(deferLog, "utf8").trim().split("\n");
      const onlineRun = calls2.find((c) => c.startsWith(`run -d --rm --name ${base2}-online-`) && c.includes(priorTag));
      assert.ok(onlineRun, calls2.join("\n"));
      const onlineName = onlineRun!.match(/--name (\S+)/)![1];
      const idxRmOnline = calls2.indexOf(`rm -f ${onlineName}`);
      const idxRmiPrior = calls2.indexOf(`rmi -f ${priorTag}`);
      assert.ok(idxRmOnline >= 0 && idxRmiPrior > idxRmOnline, `prior snapshot rmi must run after online container removal:\n${calls2.join("\n")}`);
      s2.remove();
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  const dockerRuntime = detectRuntime("auto");
  test("B7 live Docker: addTool('git') preserves git across fresh --network none confirmation and cleans up snapshot images", { skip: dockerRuntime ? false : "no container runtime", timeout: 5 * 60 * 1000 }, async () => {
    const work = mkdtempSync(join(tmpdir(), "readiness-b7-addtool-docker-"));
    const initialName = `readiness-b7-git-${process.pid}-${Date.now()}`;
    const initialTag = postInstallImageTag(initialName);
    const session = new ContainerSession(dockerRuntime!, initialName, "python:3.12-slim", work, [], hostUser());
    const ex = containerExecutor(session, work, "audit");
    try {
      const started = session.start();
      assert.equal(started.ok, true, started.output);

      const before = await ex.exec("command -v git", ".", 30);
      assert.notEqual(before.exitCode, 0, "python:3.12-slim must start without git installed");

      assert.equal(ex.offline(), true, "initial offline cut must succeed");
      assert.equal(ex.addTool!("git"), true, "addTool('git') must install git and refresh snapshot");
      assert.equal(session.offline, true);
      assert.equal(session.freshConfirmUsed, true, "disconnectNetwork must still boot a fresh --network none container");
      assert.notEqual(session.postInstallSnapshot, initialTag, "postInstallSnapshot must point to the refreshed image");

      const netMode = spawnSync(dockerRuntime!.bin, ["inspect", "--format", "{{.HostConfig.NetworkMode}}", session.name], { encoding: "utf8", timeout: 30000 });
      assert.equal(netMode.status, 0, netMode.stderr);
      assert.equal(netMode.stdout.trim(), "none", "fresh confirmation container must run with --network none");

      const after = await ex.exec("git --version", ".", 30);
      assert.equal(after.exitCode, 0, after.output);
      assert.match(after.output, /git version /);

      const staleInspect = spawnSync(dockerRuntime!.bin, ["image", "inspect", initialTag], { encoding: "utf8", timeout: 30000 });
      assert.notEqual(staleInspect.status, 0, "superseded initial snapshot image must be removed");
    } finally {
      ex.close();
      rmSync(work, { recursive: true, force: true });
    }

    const leftoverImages = spawnSync(dockerRuntime!.bin, ["images", "-q", "--filter", `reference=readiness-postinstall-${initialName.toLowerCase()}*`], { encoding: "utf8", timeout: 30000 });
    assert.equal((leftoverImages.stdout ?? "").trim(), "", "zero snapshot images may remain after session close");
    const leftoverContainers = spawnSync(dockerRuntime!.bin, ["ps", "-a", "-q", "--filter", `name=${initialName}`], { encoding: "utf8", timeout: 30000 });
    assert.equal((leftoverContainers.stdout ?? "").trim(), "", "zero containers may remain after session close");
  });
});
