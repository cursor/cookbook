import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DISPOSABLE_QUESTION, canCutNetwork, classifyMachine, detectDisposableVm, disposableAnswer, parseCanary, provesIn, runCanary, unclearMachineNote } from "../skill/agent-readiness/scripts/lib/proofenv.ts";
import type { DisposableAnswer, MachineProbe, VmDetection } from "../skill/agent-readiness/scripts/lib/proofenv.ts";
import { NETWORK_ON, checkExecutors, evidenceFromPhase, hostExecutor, isTrustedDisposableVm, newBudget, recordNetwork, replay, runContract, vmExecutor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor, Executors } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { TEMP_MARK } from "../skill/agent-readiness/scripts/lib/teardown.ts";
import type { Audit } from "../skill/agent-readiness/scripts/lib/types.ts";
import { loadDraft, saveDraft } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { materialize, readiness } from "../support/tools/fixture.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric();
const CLOUD_VM: VmDetection = { kind: "cursor_cloud_agent", label: "a Cursor Cloud Agent VM", signals: ["a cloud agent pod cgroup"] };

const one = (ex: Executor): Executors => ({ groups: [{ ex, components: ["app"], repoWide: true }], forComponent: () => ex, repo: ex, close: () => ex.close() });

// An executor that answers from a script, as a runtime that misbehaves would.
function fake(where: Executor["where"], answer: (command: string) => { exitCode: number; output: string }, offline = true): Executor {
  const ex: Executor = {
    where,
    strength: where === "container" ? "clean_replay" : "executed",
    image: where === "container" ? "node:22-bookworm" : null,
    imageSource: where === "container" ? "audit" : null,
    root: mkdtempSync(join(tmpdir(), "proofenv-fake-")),
    exec: (command) => Promise.resolve({ ...answer(command), timedOut: false, durationMs: 1 }),
    offline: () => (ex.networkOff = offline),
    networkOff: null,
    close: () => {},
    runUser: "1000",
  };
  return ex;
}

const CANARY_OK = "readiness-canary mount_visible ok\nreadiness-canary mount_writable ok\nreadiness-canary run_user 1000\nreadiness-canary git_identity ok\n";

// The audit's own commands for one component, run through `ex`, scored as a seal would.
async function scored(ex: Executor, preCanary = true) {
  const audit: Audit = makeAudit({ components: [{ id: "app", share: 1 }] });
  audit.evidence = [];
  audit.environment.proofEnv = { kind: ex.where === "container" ? "container" : "host", id: "test", imageSource: ex.imageSource, network: null, canary: { ok: true, checks: [] }, proves: ex.where === "container" };
  const exs = preCanary ? await checkExecutors(audit, one(ex), audit.profile!, () => {}) : one(ex);
  const results = await runContract(exs.repo, audit.contract, { components: new Set(["app"]), budget: newBudget(15, 60), registryValues: [] });
  for (const r of results) evidenceFromPhase(audit, exs.repo, r, []);
  recordNetwork(audit, exs);
  return { audit, states: componentStates(audit, rubric, "app") };
}

describe("proof environments", () => {
  // A Linux machine with only the files, sockets, variables and texts given.
  const machine = (over: Partial<{ env: NodeJS.ProcessEnv; files: string[]; sockets: string[]; texts: Record<string, string>; platform: string }> = {}): MachineProbe => ({
    env: over.env ?? {},
    platform: over.platform ?? "linux",
    isFile: (p) => (over.files ?? []).includes(p),
    isSocket: (p) => (over.sockets ?? []).includes(p),
    read: (p) => over.texts?.[p] ?? "",
  });
  const draft = (disposable?: DisposableAnswer) => ({ id: "aud-x", environment: { ...(disposable ? { disposable } : {}) } });

  test("detected: any one clear sign of a Cursor VM, a container or an ephemeral CI runner, and the detection names it", () => {
    const one: [string, VmDetection["kind"], MachineProbe][] = [
      ["a cloud agent pod cgroup", "cursor_cloud_agent", machine({ env: { CURSOR_AGENT: "1" }, texts: { "/proc/1/cgroup": "0::/pod-abc123\n" } })],
      ["CURSOR_CLOUD_AGENT environment variable", "cursor_cloud_agent", machine({ env: { CURSOR_CLOUD_AGENT: "1" } })],
      ["/.dockerenv", "container", machine({ files: ["/.dockerenv"] })],
      ["/run/.containerenv", "container", machine({ files: ["/run/.containerenv"] })],
      ["a container runtime's cgroup for process 1", "container", machine({ texts: { "/proc/1/cgroup": "0::/kubepods/besteffort/pod1/abc\n" } })],
      ["a GitHub-hosted Actions runner (RUNNER_ENVIRONMENT=github-hosted)", "ci_runner", machine({ env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted" } })],
    ];
    for (const [sign, kind, m] of one) {
      assert.deepEqual(classifyMachine(m), { outcome: "detected", vm: { kind, label: detectDisposableVm(m)!.label, signals: [sign] } }, sign);
      assert.equal(unclearMachineNote(m), null, sign);
    }
    assert.equal(detectDisposableVm(machine({ env: { CURSOR_AGENT: "1" } })), null, "CURSOR_AGENT alone on plain Linux isn't enough");
    assert.equal(detectDisposableVm(machine({ env: { GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "self-hosted" } })), null, "a self-hosted runner isn't known to be ephemeral");

    // Docker devcontainer with tini PID 1 + CURSOR_AGENT=1 must stay `container` (never `cursor_cloud_agent` with allowSudo).
    const devcontainer = machine({ env: { CURSOR_AGENT: "1" }, files: ["/.dockerenv"], texts: { "/proc/1/cmdline": "/usr/bin/tini\0--\0/bin/sh\0", "/proc/1/cgroup": "0::/\n" } });
    assert.deepEqual(classifyMachine(devcontainer), { outcome: "detected", vm: { kind: "container", label: "a container", signals: ["/.dockerenv"] } }, "Docker devcontainer with tini stays container");

    // Kubernetes/containerd dev workspace with private cgroup namespace, tini PID 1, no /.dockerenv, and CURSOR_AGENT=1 must stay `unclear` (never auto-trusted `cursor_cloud_agent`).
    const k8sWorkspace = machine({ env: { CURSOR_AGENT: "1" }, texts: { "/proc/1/cmdline": "/usr/bin/tini\0--\0/bin/sh\0", "/proc/1/cgroup": "0::/\n", "/proc/self/cgroup": "0::/\n" } });
    assert.deepEqual(classifyMachine(k8sWorkspace), { outcome: "unclear", hints: [] }, "Kubernetes dev workspace with tini and private cgroup stays unclear");
    assert.equal(detectDisposableVm(k8sWorkspace), null, "Kubernetes dev workspace with tini is not auto-trusted as disposable");
  });

  test("unclear: a hypervisor flag, WSL or a plain Linux box asks the user once, and a yes is declared by the user", () => {
    for (const [what, m, hint] of [
      ["a hypervisor flag", machine({ texts: { "/proc/cpuinfo": "flags\t\t: fpu hypervisor\n" } }), /it shows a CPU that reports a hypervisor/],
      ["WSL", machine({ texts: { "/proc/version": "Linux version 5.15.167.4-microsoft-standard-WSL2" } }), /it shows WSL/],
      ["a plain Linux box", machine(), /can't tell whether this machine is disposable\. Ask/],
    ] as const) {
      assert.deepEqual(classifyMachine(m)?.outcome, "unclear", what);
      assert.equal(detectDisposableVm(m), null, `${what}: no answer, no disposable machine`);
      const note = unclearMachineNote(m) ?? "";
      assert.match(note, hint, what);
      assert.ok(note.includes(`Ask the user once: "${DISPOSABLE_QUESTION}"`) && note.includes("readiness disposable --answer yes|no"), what);
      const yes = disposableAnswer(draft(), "yes", "yes, it's a throwaway box", undefined, m, () => "yes");
      assert.deepEqual(detectDisposableVm(m, yes), { kind: "declared", label: "a machine the user declared disposable", signals: [`declared by the user ("yes, it's a throwaway box")`] }, what);
      assert.equal(unclearMachineNote(m, yes), null);
    }
  });

  test("no answer possible: without an answer, or after a no, host mode runs and Level 1 stays unproven", () => {
    const m = machine();
    assert.equal(detectDisposableVm(m, null), null);
    const no = disposableAnswer(draft(), "no", "no, that's my workstation", undefined, m);
    assert.equal(detectDisposableVm(m, no), null);
    assert.match(unclearMachineNote(m, no) ?? "", /said this machine isn't disposable, so host mode runs here and Level 1 is unproven/);
    assert.equal(classifyMachine(machine({ platform: "darwin" })), null, "a Mac is never asked about");
    assert.equal(classifyMachine(machine({ env: { SA_READINESS_VM_DETECT: "off" } })), null, "the opt-out only takes proof away");
  });

  test("an answer the agent writes itself is refused: the question pasted back, no words, a second answer, a detected machine, or a variable", () => {
    const m = machine();
    assert.throws(() => disposableAnswer(draft(), "yes", DISPOSABLE_QUESTION, undefined, m), /repeats the question/);
    assert.throws(() => disposableAnswer(draft(), "yes", `Yes. ${DISPOSABLE_QUESTION.toLowerCase()} Yes`, undefined, m), /repeats the question/);
    assert.throws(() => disposableAnswer(draft(), "yes", "  ", undefined, m), /user's own words/);
    assert.throws(() => disposableAnswer(draft(), "maybe", "sure", undefined, m), /--answer yes or --answer no/);
    assert.throws(() => disposableAnswer(draft({ answer: "no", note: "no", at: "t" }), "yes", "actually yes", undefined, m), /asked once per audit/);
    assert.throws(() => disposableAnswer(draft(), "yes", "yes", undefined, machine({ files: ["/.dockerenv"] })), /No need to ask: the audit detected a container/);
    assert.equal(detectDisposableVm(machine({ env: { SA_READINESS_DISPOSABLE: "1", SA_READINESS_VM_DETECT: "on" } })), null, "no variable declares one");
  });

  test("a yes counts only when the person confirms it at this machine's terminal; a no never asks", () => {
    const m = machine();
    const prompts: string[] = [];
    const typed = (reply: string | null) => (prompt: string) => (prompts.push(prompt), reply);
    assert.throws(() => disposableAnswer(draft(), "yes", "yes, it's a throwaway box", undefined, m, typed(null)), /needs the person at this machine's terminal[\s\S]*in their own terminal[\s\S]*Level 1 is unproven/, "no terminal: the agent's own yes is refused");
    assert.match(prompts[0], new RegExp(DISPOSABLE_QUESTION.replace(/\?/, "\\?")));
    assert.ok(prompts[0].includes(`"yes, it's a throwaway box"`), "the prompt shows the words the agent passed");
    for (const reply of ["", "no", "n", "yes please do not"]) assert.throws(() => disposableAnswer(draft(), "yes", "yes", undefined, m, typed(reply)), /wasn't confirmed at this machine's terminal/, JSON.stringify(reply));
    for (const reply of ["yes", " Y ", "YES\n"]) assert.equal(disposableAnswer(draft(), "yes", "yes", undefined, m, typed(reply)).answer, "yes", JSON.stringify(reply));
    const never = () => assert.fail("asked the terminal");
    assert.equal(disposableAnswer(draft(), "no", "no, that's my workstation", undefined, m, never).answer, "no", "a no only takes proof away, so it isn't confirmed");
    assert.throws(() => disposableAnswer(draft(), "yes", DISPOSABLE_QUESTION, undefined, m, never), /repeats the question/, "a refused answer never reaches the terminal");
    assert.throws(() => disposableAnswer(draft({ answer: "no", note: "no", at: "t" }), "yes", "actually yes", undefined, m, never), /asked once per audit/);
  });

  test("the terminal confirmation reads the controlling terminal, never stdin, so a piped yes is no answer", async () => {
    const lib = join(import.meta.dirname, "../skill/agent-readiness/scripts/lib/proofenv.ts");
    const code = `const { askTerminal } = await import(${JSON.stringify(lib)}); process.stdout.write(JSON.stringify(askTerminal("q? ")));`;
    // detached: a session of its own, with no controlling terminal, as an agent's shell tool has.
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", code], { detached: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stdin.end("yes\n");
    const out: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    const status = await new Promise<number | null>((done) => child.on("close", done));
    assert.equal(status, 0);
    assert.equal(Buffer.concat(out).toString("utf8"), "null");
  });

  test("an answer written into the draft by hand, or through the command without the user's words, never counts", () => {
    const repo = materialize("healthy-node");
    assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
    const pasted = readiness(repo, ["disposable", "--answer", "yes", "--note", DISPOSABLE_QUESTION]);
    assert.notEqual(pasted.code, 0);
    assert.match(pasted.out, /repeats the question/);
    const id = readFileSync(join(repo, ".agent-readiness/work/CURRENT"), "utf8").trim();
    const f = join(repo, ".agent-readiness/work", id, "audit.json");
    const d = JSON.parse(readFileSync(f, "utf8")) as Audit;
    d.environment.disposable = { answer: "yes", note: "yes", at: d.createdAt };
    writeFileSync(f, JSON.stringify(d, null, 2));
    const r = readiness(repo, ["scan"]);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /audit\.json was edited outside the scripts/);
  });

  test("whether a disposable VM proves Level 1 is the rubric's: older rubrics prove only in a container", () => {
    assert.equal(provesIn(loadRubric("2026-11-beta"), "disposable_vm"), false);
    assert.equal(provesIn(loadRubric("2026-11-beta"), "container"), true);
    assert.deepEqual(rubric.proof?.environments, ["container", "disposable_vm"], `${latestRubricVersion()} lists where a pass proves Level 1`);
    assert.equal(provesIn(rubric, "host"), false);
  });

  test("the canary fails on an empty work tree, a read-only one, the wrong user or no git identity", async () => {
    const empty = mkdtempSync(join(tmpdir(), "proofenv-empty-"));
    const c1 = await runCanary(hostExecutor(empty, [], false, "fresh_copy", true), String(process.getuid!()));
    assert.deepEqual(c1.checks.filter((c) => !c.ok).map((c) => c.id), ["mount_visible"]);
    const full = mkdtempSync(join(tmpdir(), "proofenv-full-"));
    writeFileSync(join(full, "package.json"), "{}");
    const ok = await runCanary(hostExecutor(full, [], false, "fresh_copy", true), String(process.getuid!()));
    assert.ok(ok.ok, JSON.stringify(ok.checks));
    assert.deepEqual(parseCanary(CANARY_OK.replace("mount_writable ok", "mount_writable fail the work tree is read-only"), "1000").checks.filter((c) => !c.ok).map((c) => c.detail), ["the work tree is read-only"]);
    assert.match(parseCanary(CANARY_OK, "1001").checks.find((c) => c.id === "run_user")!.detail, /ran as uid 1000, not 1001/);
    assert.equal(parseCanary(CANARY_OK.replace("git_identity ok", "git_identity fail git has no identity"), "1000").ok, false);
    assert.equal(parseCanary("", "1000").ok, false, "an environment that doesn't answer fails");
  });

  for (const [name, broken] of [
    ["an empty mount", CANARY_OK.replace("mount_visible ok", "mount_visible fail the work tree is empty")],
    ["a read-only mount", CANARY_OK.replace("mount_writable ok", "mount_writable fail the work tree is read-only")],
    ["the wrong user", CANARY_OK.replace("run_user 1000", "run_user 0")],
  ] as const) {
    test(`a runtime with ${name} blocks every condition and never fails one`, async () => {
      const ran: string[] = [];
      const ex = fake("container", (cmd) => (cmd.includes("readiness-canary") ? { exitCode: 0, output: broken } : (ran.push(cmd), { exitCode: 1, output: "npm ERR! enoent" })));
      const { audit, states } = await scored(ex);
      assert.deepEqual(ran, [], "no repo command ran");
      for (const k of ["clean.install", "clean.build", "clean.test", "commands"] as const) assert.equal(states[k].state === "not_met" && states[k].reason.includes("no test command"), false, k);
      for (const k of ["clean.install", "clean.test"] as const) {
        assert.equal(states[k].state, "blocked", `${k}: ${states[k].reason}`);
        assert.match(states[k].reason, /failed its self-check/);
      }
      assert.equal(audit.environment.proofEnv!.canary.ok, false);
      assert.equal(audit.environment.proofEnv!.proves, false);
    });
  }

  test("a container whose network won't go down blocks the offline phase, a failing test included", async () => {
    const ex = fake("container", (cmd) => (cmd.includes("readiness-canary") ? { exitCode: 0, output: CANARY_OK } : cmd === "npm test" ? { exitCode: 1, output: "1 failing" } : { exitCode: 0, output: "ok" }), false);
    const { audit, states } = await scored(ex);
    assert.equal(states["clean.install"].state, "met", "the install ran with the network on, as it should");
    assert.equal(states["clean.test"].state, "blocked", states["clean.test"].reason);
    assert.ok(audit.evidence.filter((e) => e.kind === "test").every((e) => e.blocked === NETWORK_ON));
    assert.deepEqual(audit.environment.proofEnv!.canary.checks.find((c) => c.id === "network_cut"), { id: "network_cut", ok: false, detail: "the container's network wouldn't go down" });
    assert.equal(audit.environment.proofEnv!.proves, false);
  });

  test("the audit sets git's identity and the time zone, so a test that commits passes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "proofenv-git-"));
    const ex = hostExecutor(dir, [], false, "fresh_copy", true);
    const out = await ex.exec("git init -q . && git commit -q --allow-empty -m 'from a test' && git log -1 --format='%an <%ae>' && date +%Z", ".", 60);
    assert.equal(out.exitCode, 0, out.output);
    const lines = out.output.trim().split("\n");
    assert.equal(lines[0], "Agent Readiness <readiness@audit.invalid>");
    assert.equal(lines[1], "UTC");
  });

  test("an identity a test sets in its own repo's config wins over the audit's, as on CI", async () => {
    const dir = mkdtempSync(join(tmpdir(), "proofenv-git-own-"));
    const ex = hostExecutor(dir, [], false, "fresh_copy", true);
    const out = await ex.exec("git init -q . && git config user.name 'Test User' && git config user.email test@example.com && git commit -q --allow-empty -m 'from a test' && git log -1 --format='%an <%ae>|%cn <%ce>'", ".", 60);
    assert.equal(out.exitCode, 0, out.output);
    assert.equal(out.output.trim(), "Test User <test@example.com>|Test User <test@example.com>");
  });

  test("a VM cuts the network for the tests where it can, as the same user with loopback up, and says so where it can't", async () => {
    const dir = mkdtempSync(join(tmpdir(), "proofenv-net-"));
    writeFileSync(join(dir, "f"), "x");
    const ex = vmExecutor(dir, [], false, true);
    assert.equal(ex.where, "disposable_vm");
    assert.equal(ex.strength, "clean_replay");
    const before = await ex.exec("id -u", ".", 30);
    const cut = ex.offline();
    assert.equal(cut, canCutNetwork());
    assert.equal(ex.networkOff, cut);
    const after = await ex.exec("id -u; touch mine && chmod 000 mine && (cat mine 2>/dev/null && echo readable || echo denied); python3 -c \"import socket;s=socket.socket();s.bind(('127.0.0.1',0));s.listen();socket.create_connection(s.getsockname());print('loopback')\"", ".", 30);
    const lines = after.output.trim().split("\n");
    assert.equal(lines[0], before.output.trim(), "same user");
    assert.equal(lines[1], "denied", "no capability lets a test read a file it may not");
    assert.equal(lines[2], "loopback");
    if (cut) {
      const outside = await ex.exec("python3 -c \"import socket;socket.create_connection(('1.1.1.1',53),2)\" && echo online || echo offline", ".", 30);
      assert.equal(outside.output.trim().split("\n").pop(), "offline");
    }
  });

  for (const vm of [CLOUD_VM, null]) {
    test(vm ? "healthy-node with no container runtime proves Level 1 on a detected disposable VM" : "healthy-node with no container runtime stays unproven on a machine that isn't a disposable VM", { timeout: 5 * 60 * 1000 }, async () => {
      const repo = materialize("healthy-node");
      for (const step of [["init", "--tier", "local-exec"], ["scan"]]) assert.equal(readiness(repo, step).code, 0, step.join(" "));
      const { audit, local, paths: p } = loadDraft(repo);
      const log: string[] = [];
      await replay(audit, repo, local.tree, loadRubric(audit.rubric), { runtime: "none", allowHost: true, vm, mutants: false, instructions: false, budgetComponentMinutes: 15, budgetTotalMinutes: 60, log: (l) => log.push(l) });
      saveDraft(p, audit);
      const sealed = readiness(repo, ["seal"]);
      assert.equal(sealed.code, 0, sealed.out);
      const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
      const id = report.audit.id as string;
      const stored = JSON.parse(readFileSync(join(repo, ".agent-readiness/history/audits", id, "audit.json"), "utf8")) as Audit;
      const pe = stored.environment.proofEnv!;
      const row = report.components.included.find((c: { id: string }) => c.id === stored.profile!.components.find((x) => x.assessed)!.id);
      assert.equal(pe.canary.ok, true, JSON.stringify(pe.canary));
      if (vm) {
        assert.equal(pe.kind, "disposable_vm", log.join("\n"));
        assert.equal(pe.proves, true);
        assert.deepEqual(pe.detectedBy, CLOUD_VM.signals);
        assert.equal(pe.network, canCutNetwork() ? "cut" : "on");
        assert.ok(row.level >= 1 && !row.unproven, `${row.level} ${row.unproven}: ${JSON.stringify(row.capReasons)}`);
        assert.ok(stored.evidence.filter((e) => e.kind === "test").every((e) => e.where === "disposable_vm" && e.strength === "clean_replay"));
        assert.match(readFileSync(join(repo, ".agent-readiness/latest/report.md"), "utf8"), /fresh copy on a disposable VM/);
        if (pe.network === "on") assert.equal(report.maturity.confidence.level === "high", false, "network on caps confidence");
      } else {
        assert.equal(pe.kind, "host");
        assert.equal(pe.proves, false);
        assert.ok(row.unproven || row.level === null || row.level < 1, JSON.stringify(row));
      }
    });
  }

  test("cleanup removes stray drafts and old temp trees, never the open draft or another audit's fresh tree", () => {
    const repo = materialize("healthy-node");
    const tmp = mkdtempSync(join(tmpdir(), "proofenv-cleanup-"));
    assert.equal(readiness(repo, ["init", "--tier", "local-exec"], { TMPDIR: tmp }).code, 0);
    const open = readFileSync(join(repo, ".agent-readiness/work/CURRENT"), "utf8").trim();
    mkdirSync(join(repo, ".agent-readiness/work/aud-2026-01-01-0000000-dead"), { recursive: true });
    const old = join(tmp, "readiness-replay-old");
    const fresh = join(tmp, "readiness-replay-fresh");
    mkdirSync(old);
    mkdirSync(fresh);
    for (const d of [old, fresh]) writeFileSync(join(d, TEMP_MARK), "");
    const past = new Date(Date.now() - 6 * 3600e3);
    utimesSync(old, past, past);
    const r = readiness(repo, ["cleanup"], { TMPDIR: tmp });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /draft aud-2026-01-01-0000000-dead/);
    assert.equal(existsSync(join(repo, ".agent-readiness/work", open, "audit.json")), true, "the open draft stays");
    assert.equal(existsSync(old), false);
    assert.equal(existsSync(fresh), true, "a tree younger than a session may be another audit's");
    const tree = JSON.parse(readFileSync(join(repo, ".agent-readiness/work", open, "local.json"), "utf8")).tree as string;
    assert.equal(existsSync(tree), true);
    execFileSync("git", ["status", "--porcelain"], { cwd: repo });
  });

  test("auto-detected disposable cloud VMs run without --allow-host, host_mode, or medium confidence cap; declared VMs keep all three", { timeout: 5 * 60 * 1000 }, async () => {
    const declaredVm: VmDetection = { kind: "declared", label: "a machine the user declared disposable", signals: ['declared by the user ("my box")'] };
    assert.equal(isTrustedDisposableVm(CLOUD_VM, rubric), true);
    assert.equal(isTrustedDisposableVm(declaredVm, rubric), false);
    assert.equal(isTrustedDisposableVm(null, rubric), false);
    assert.equal(isTrustedDisposableVm(CLOUD_VM, loadRubric("2026-11-beta")), false);

    // Auto-detected cloud VM without --allow-host
    const repo = materialize("healthy-node");
    for (const step of [["init", "--tier", "local-exec"], ["scan"]]) assert.equal(readiness(repo, step).code, 0, step.join(" "));
    const { audit, local, paths: p } = loadDraft(repo);
    await replay(audit, repo, local.tree, loadRubric(audit.rubric), { runtime: "none", allowHost: false, vm: CLOUD_VM, mutants: false, instructions: false, budgetComponentMinutes: 15, budgetTotalMinutes: 60, log: () => {} });
    saveDraft(p, audit);
    assert.equal(readiness(repo, ["seal"]).code, 0);
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
    const stored = JSON.parse(readFileSync(join(repo, ".agent-readiness/history/audits", report.audit.id, "audit.json"), "utf8")) as Audit;
    assert.equal(stored.environment.hostMode, undefined, "no hostMode flag on auto-detected cloud VM");
    assert.equal(stored.safety.find((s) => s.kind === "host_mode"), undefined, "no host_mode safety finding");
    assert.equal(stored.environment.proofEnv?.kind, "disposable_vm");
    assert.equal(stored.environment.proofEnv?.proves, true);
    assert.ok(stored.evidence.filter((e) => e.kind === "test").every((e) => e.where === "disposable_vm" && e.strength === "clean_replay"));
    if (stored.environment.proofEnv?.network === "cut") {
      assert.ok(!report.maturity.confidence.reasons.some((r: string) => /disposable VM as provisioned/.test(r)), "auto-detected cloud VM has no disposable-VM confidence cap");
    }

    // User-declared VM still requires --allow-host, emits host_mode, and caps confidence at medium
    const declaredRepo = materialize("healthy-node");
    for (const step of [["init", "--tier", "local-exec"], ["scan"]]) assert.equal(readiness(declaredRepo, step).code, 0, step.join(" "));
    const dBlocked = loadDraft(declaredRepo);
    await replay(dBlocked.audit, declaredRepo, dBlocked.local.tree, loadRubric(dBlocked.audit.rubric), { runtime: "none", allowHost: false, vm: declaredVm, mutants: false, instructions: false, budgetComponentMinutes: 15, budgetTotalMinutes: 60, log: () => {} });
    assert.ok(dBlocked.audit.environment.notRun?.includes("--allow-host"), "declared VM without --allow-host must not run");

    const dAllowed = loadDraft(declaredRepo);
    await replay(dAllowed.audit, declaredRepo, dAllowed.local.tree, loadRubric(dAllowed.audit.rubric), { runtime: "none", allowHost: true, vm: declaredVm, mutants: false, instructions: false, budgetComponentMinutes: 15, budgetTotalMinutes: 60, log: () => {} });
    saveDraft(dAllowed.paths, dAllowed.audit);
    assert.equal(readiness(declaredRepo, ["seal"]).code, 0);
    const dReport = JSON.parse(readFileSync(join(declaredRepo, ".agent-readiness/latest/report.json"), "utf8"));
    const dStored = JSON.parse(readFileSync(join(declaredRepo, ".agent-readiness/history/audits", dReport.audit.id, "audit.json"), "utf8")) as Audit;
    assert.equal(dStored.environment.hostMode, true);
    assert.ok(dStored.safety.some((s) => s.kind === "host_mode"));
    if (dStored.environment.proofEnv?.network === "cut") {
      assert.ok(dReport.maturity.confidence.reasons.some((r: string) => /user-declared disposable VM/.test(r)), JSON.stringify(dReport.maturity.confidence));
    } else {
      assert.equal(dReport.maturity.confidence.level, "low", JSON.stringify(dReport.maturity.confidence));
      assert.ok(dReport.maturity.confidence.reasons.some((r: string) => /blocked on this machine/.test(r)), JSON.stringify(dReport.maturity.confidence));
    }
    assert.notEqual(dReport.maturity.confidence.level, "high");
  });
});
