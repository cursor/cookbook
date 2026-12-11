import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { checkCodeownersCoverage, evaluateBlastRadius } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { structuralArtifacts } from "../skill/agent-readiness/scripts/lib/discover/inventory.ts";
import { workflowRank } from "../skill/agent-readiness/scripts/lib/languages/ci-helpers.ts";
import { blockedCauses, blocksText, rerunAdvice } from "../skill/agent-readiness/scripts/lib/model.ts";
import { typeCanarySites } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import {
  buildProfile,
  classifyComponentArchetype,
  classifyProfileArchetypes,
  detectExternalApis,
  discoverLayout,
} from "../skill/agent-readiness/scripts/lib/profile.ts";
import { placeholderValue } from "../skill/agent-readiness/scripts/lib/redact.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { scrubbedEnv } from "../skill/agent-readiness/scripts/lib/run.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { extractFromMarkdown, instructionItems, isRiskyCommand } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { Evidence, RoadmapItem } from "../skill/agent-readiness/scripts/lib/types.ts";
import { listFiles } from "../skill/agent-readiness/scripts/lib/util.ts";
import { judge, verdictWord } from "../skill/agent-readiness/scripts/lib/verdict.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// Regressions for TERM passthrough, CI pip install, install failure diagnosis,
// blockedCauses, archetypes, and safety/report hygiene.

const rubric = loadRubric(latestRubricVersion());
const tempDirs: string[] = [];

function repo(files: Record<string, string>, prefix = "field-batch-4-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("TERM=dumb passthrough in scrubbedEnv", () => {
  test("normalizes TERM=dumb to xterm-256color while leaving unset TERM unset and preserving valid TERM / explicit overrides", () => {
    const prevTerm = process.env.TERM;
    try {
      process.env.TERM = "dumb";
      assert.equal(scrubbedEnv().TERM, "xterm-256color");
      assert.equal(scrubbedEnv({ inheritEnv: true }).TERM, "xterm-256color");
      assert.equal(scrubbedEnv({ extra: { TERM: "vt100" } }).TERM, "vt100");

      delete process.env.TERM;
      assert.equal(scrubbedEnv().TERM, undefined);
      assert.equal(scrubbedEnv({ inheritEnv: true }).TERM, undefined);

      process.env.TERM = "xterm-color";
      assert.equal(scrubbedEnv().TERM, "xterm-color");
      assert.equal(scrubbedEnv({ inheritEnv: true }).TERM, "xterm-color");
    } finally {
      if (prevTerm === undefined) delete process.env.TERM;
      else process.env.TERM = prevTerm;
    }
  });
});

describe("GitHub Actions ${{ ... }} expressions in CI pip install", () => {
  test("strips spaced ${{ env.DEPENDENCY_GROUP }} expressions before shellWords so no literal tokens leak into cmd-repo-install", () => {
    const dir = repo({
      "pyproject.toml": [
        "[project]",
        'name = "cli-pkg"',
        'version = "0.1.0"',
        "dependencies = []",
        "[dependency-groups]",
        'tests = ["pytest>=8.0"]',
      ].join("\n"),
      "src/cli_pkg/__init__.py": "def run() -> int:\n    return 1\n",
      "tests/test_run.py": "def test_ok():\n    assert True\n",
      ".github/workflows/test.yml": [
        "name: Test",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    env:",
        "      DEPENDENCY_GROUP: tests",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - run: pip install --group ${{ env.DEPENDENCY_GROUP }} -e . && pip install setuptools pytest-cov",
        "      - run: pytest",
      ].join("\n"),
    });

    const profile = buildProfile(dir, dir, rubric);
    const cmds = discoverContract(profile, dir, rubric, []);
    const install = cmds.find((c) => c.kind === "install");
    assert.ok(install, "expected an install command");
    assert.ok(!install.command.includes("env.DEPENDENCY_GROUP"), `leaked GHA context token: ${install.command}`);
    assert.ok(!install.command.includes("}}"), `leaked closing braces: ${install.command}`);
    assert.ok(!install.command.includes("${{"), `leaked opening braces: ${install.command}`);
    assert.ok(!/\bsetuptools\b/.test(install.command), `setuptools should be skipped from CI extras: ${install.command}`);
    assert.ok(/\bpytest-cov\b/.test(install.command), `real CI test package should be preserved: ${install.command}`);
  });
});

describe("install failure diagnosis & npm 10 stderr handling", () => {
  test("non-fatal npm warn EBADENGINE does not mask fatal npm error code EUSAGE lockfile mismatch", () => {
    const output = [
      "npm warn EBADENGINE Unsupported engine {",
      "npm warn EBADENGINE   package: 'demo@1.0.0',",
      "npm warn EBADENGINE   required: { node: '^20.16.0' },",
      "npm warn EBADENGINE   current: { node: 'v22.22.2', npm: '10.9.7' }",
      "npm warn EBADENGINE }",
      "npm error code EUSAGE",
      "npm error",
      "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.",
      "npm error Missing: @scope/pkg@1.2.3 from lock file",
      "npm error",
      "npm error Clean install a project",
      "npm error A complete log of this run can be found in: /tmp/readiness-home-abc/_logs/2026-12-09-debug-0.log",
    ].join("\n");

    const diag = diagnose(output, false, "install", 1);
    assert.notEqual(diag.cause, "missing_tool", "non-fatal EBADENGINE warning must not mask fatal EUSAGE");
    assert.ok(!diag.detail.includes("Unsupported engine"), `expected lockfile detail, got: ${diag.detail}`);
    assert.ok(
      diag.detail.includes("in sync") || diag.detail.includes("Missing: @scope/pkg"),
      `expected substantive npm error line instead of debug log path, got: ${diag.detail}`,
    );
    assert.ok(!diag.detail.includes("_logs/"), `must not fall back to deleted npm debug log: ${diag.detail}`);
  });

  test("diagnoses git+SSH Permission denied (publickey) cleanly as registry auth failure", () => {
    const output = [
      "npm error code 128",
      "npm error An unknown git error occurred",
      "npm error command git --no-replace-objects ls-remote ssh://git@github.com/org/private-lib.git",
      "npm error git@github.com: Permission denied (publickey).",
      "npm error fatal: Could not read from remote repository.",
      "npm error",
      "npm error Please make sure you have the correct access rights",
      "npm error and the repository exists.",
      "npm error A complete log of this run can be found in: /tmp/readiness-home-xyz/_logs/debug-0.log",
    ].join("\n");

    const diag = diagnose(output, false, "install", 128);
    assert.equal(diag.cause, "registry");
    assert.match(diag.detail, /git\/SSH credentials|Permission denied \(publickey\)/i);
    assert.match(diag.detail, /org\/private-lib/i);
  });

  test("generic npm error code 1 does not suppress a genuine EBADENGINE Node version diagnosis", () => {
    const output = [
      "npm warn EBADENGINE Unsupported engine {",
      "npm warn EBADENGINE   package: 'native-app@1.0.0',",
      "npm warn EBADENGINE   required: { node: '>=22.0.0' },",
      "npm warn EBADENGINE   current: { node: 'v18.19.0', npm: '10.2.4' }",
      "npm warn EBADENGINE }",
      "npm error code 1",
      "npm error path /tmp/app/node_modules/native-addon",
      "npm error command failed",
      "npm error A complete log of this run can be found in:",
      "npm error /tmp/readiness-home-abc/_logs/2026-12-09-debug-0.log",
    ].join("\n");

    const diag = diagnose(output, false, "install", 1);
    assert.equal(diag.cause, "missing_tool");
    assert.match(diag.detail, /Node >=22\.0\.0 is not installed/);
  });

  test("extracts substantive npm 10 error lines instead of falling back to deleted debug log path", () => {
    const output = [
      "npm error code ERESOLVE",
      "npm error ERESOLVE unable to resolve dependency tree",
      "npm error Found: react@18.3.1",
      "npm error Could not resolve dependency: peer react@\"^17.0.0\" from legacy-widget@2.0.0",
      "npm error A complete log of this run can be found in:",
      "npm error /tmp/readiness-home-123/_logs/2026-12-09T00_00_00_000Z-debug-0.log",
    ].join("\n");

    const diag = diagnose(output, false, "install", 1);
    assert.ok(
      diag.detail.includes("Could not resolve dependency") || diag.detail.includes("ERESOLVE"),
      `expected substantive npm 10 error text, got: ${diag.detail}`,
    );
    assert.ok(!diag.detail.includes("debug-0.log"), `must not surface deleted debug log path: ${diag.detail}`);
  });
});

describe("blockedCauses, settleBy on unproven, toolchain attribution & per-component blocked install", () => {
  test("blockedCauses humanizes internal service/evidence blocked codes and never emits raw snake_case tokens", () => {
    const rawCodes = [
      "install_blocked",
      "test_blocked",
      "nested_runtime_unavailable",
      "time_budget",
      "timeout",
      "network_not_cut",
      "sidecar_unavailable",
      "missing_ref",
      "future_internal_code",
    ];
    for (const code of rawCodes) {
      const audit = makeAudit({
        components: [{ id: "app", share: 1, where: "fresh_copy", test: "not_run" }],
      });
      audit.evidence = [
        {
          id: `ev-${code}`,
          kind: "test",
          component: "app",
          checkId: "bootstrap.test_runs",
          condition: "clean.test",
          strength: "executed",
          command: "npm test",
          where: "fresh_copy",
          result: "blocked",
          exitCode: null,
          timedOut: code === "timeout",
          durationMs: 10,
          summary: `blocked: ${code}`,
          outputTail: "",
          blocked: code,
          at: "2026-12-09T00:00:00Z",
        },
      ];
      const causes = blockedCauses({
        audit,
        components: [],
        noResults: true,
        rubric,
      } as unknown as Parameters<typeof blockedCauses>[0]);
      for (const c of causes) {
        assert.doesNotMatch(c, /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/, `blockedCauses leaked raw snake_case code for ${code}: ${c}`);
      }
      if (["time_budget", "timeout", "network_not_cut", "sidecar_unavailable", "missing_ref"].includes(code)) {
        assert.equal(causes.length, 1, `expected humanized cause for ${code}, got ${JSON.stringify(causes)}`);
      }
      const rep = reportFor(audit);
      assert.doesNotMatch(rep.executive.headline, new RegExp(`\\b${code}\\b`), `report headline leaked raw code ${code}: ${rep.executive.headline}`);
    }
  });

  test("rerunAdvice recommends enabling Docker in Cloud Agent environment or Docker-enabled CI when disposable_vm hits nested_runtime_unavailable", () => {
    const vmProofEnv = {
      kind: "disposable_vm" as const,
      id: "cursor_cloud_agent",
      imageSource: null,
      detectedBy: ["a cloud agent pod cgroup"],
      network: "cut" as const,
      canary: { ok: true, checks: [] },
      proves: true,
    };
    const vmAudit = makeAudit({
      components: [{ id: "api", share: 1, where: "disposable_vm", test: "pass", faults: "pass" }],
    });
    vmAudit.environment.containerRuntime = null;
    vmAudit.environment.proofEnv = vmProofEnv;
    vmAudit.archetypes = {
      api: {
        component: "api",
        path: ".",
        archetype: "service",
        source: "structural",
        exempt: null,
        requiresServiceGates: true,
        signals: ["http-server"],
        backingStores: ["postgres"],
        externalApis: [],
      },
    };
    vmAudit.serviceChecks = {
      api: [
        {
          checkId: "service.emulated_deps",
          component: "api",
          outcome: "blocked",
          blockedReason: "nested_runtime_unavailable",
          summary: "emulated sidecars (postgres:16) require Docker or native loopback binaries unavailable on this machine",
        },
        { checkId: "service.offline_stubs", component: "api", outcome: "pass", summary: "ok" },
        { checkId: "service.boot_smoke", component: "api", outcome: "pass", summary: "ok" },
        { checkId: "service.migrations_and_contracts", component: "api", outcome: "pass", summary: "ok" },
      ],
    };
    vmAudit.evidence.push({
      id: "ev-emu-blocked",
      kind: "test",
      component: "api",
      checkId: "service.emulated_deps",
      condition: "service.emulated_deps",
      strength: "executed",
      where: "disposable_vm",
      result: "not_run",
      blocked: "nested_runtime_unavailable",
      summary: "emulated sidecars (postgres:16) require Docker or native loopback binaries unavailable on this machine",
      at: "2026-12-11T00:00:00Z",
    });

    const vmAdvice = rerunAdvice({ audit: vmAudit } as unknown as Parameters<typeof rerunAdvice>[0], [], "prove it", ["api"]);
    assert.equal(vmAdvice, "Enable Docker in the Cloud Agent environment or rerun in Docker-enabled CI to prove it.");

    const rep = reportFor(vmAudit);
    assert.match(rep.executive.headline, /Enable Docker in the Cloud Agent environment or rerun in Docker-enabled CI to prove it\./);
    assert.ok(rep.executive.headline.length <= 400, `headline exceeded 400 chars: ${rep.executive.headline.length}`);
    assert.doesNotMatch(rep.executive.headline, /nested_runtime_unavailable/);
    assert.doesNotMatch(rep.executive.headline, /A rerun where these checks can run/);

    // Non-VM host without Docker keeps its existing message.
    const hostAudit = makeAudit({ components: [{ id: "api", share: 1, where: "fresh_copy", test: "not_run" }] });
    hostAudit.environment.containerRuntime = null;
    hostAudit.environment.proofEnv = { kind: "host", id: "host", imageSource: null, network: "on", canary: { ok: true, checks: [] }, proves: false };
    assert.equal(
      rerunAdvice({ audit: hostAudit } as unknown as Parameters<typeof rerunAdvice>[0], [], "prove it"),
      "A rerun where Docker is available, such as CI, can prove it.",
    );

    // Disposable VM blocked by a non-Docker cause (e.g. time_budget) keeps generic advice, and per-component scoping holds.
    const budgetAudit = makeAudit({ components: [{ id: "cli", share: 1, where: "disposable_vm", test: "not_run" }] });
    budgetAudit.environment.containerRuntime = null;
    budgetAudit.environment.proofEnv = vmProofEnv;
    assert.equal(
      rerunAdvice({ audit: budgetAudit } as unknown as Parameters<typeof rerunAdvice>[0], ["the audit time budget ran out"], "prove it", ["cli"]),
      "A rerun where these checks can run can prove it.",
    );
    assert.equal(
      rerunAdvice({ audit: vmAudit } as unknown as Parameters<typeof rerunAdvice>[0], ["the audit time budget ran out"], "prove it", ["cli"]),
      "A rerun where these checks can run can prove it.",
    );
  });
  test("filters internal blocked codes from headline and runs settleByOf for unproven python3-venv runs", () => {
    const audit = makeAudit({
      components: [{ id: "app", share: 1, where: "fresh_copy", test: "not_run" }],
    });
    audit.profile!.components[0].language = "py";
    audit.profile!.components[0].manifest = "pyproject.toml";
    audit.evidence = [
      {
        id: "ev-install",
        kind: "install",
        component: "*",
        checkId: "bootstrap.cold_replay",
        condition: "clean.install",
        strength: "executed",
        command: "python3 -m venv .venv && .venv/bin/pip install -e .",
        where: "fresh_copy",
        result: "blocked",
        exitCode: 1,
        timedOut: false,
        durationMs: 120,
        summary: "install blocked: python3-venv missing",
        outputTail: "The virtual environment was not created successfully because ensurepip is not available. On Debian/Ubuntu systems, you need to install the python3-venv package.",
        diagnosis: {
          cause: "missing_tool",
          detail: "python3-venv (ensurepip is not available)",
        },
        blocked: "python3-venv is missing on this host",
        at: "2026-12-09T00:00:00Z",
      },
      {
        id: "ev-test",
        kind: "test",
        component: "app",
        checkId: "bootstrap.cold_replay",
        condition: "clean.test",
        strength: "executed",
        command: "pytest",
        where: "fresh_copy",
        result: "blocked",
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        summary: "test blocked",
        outputTail: "",
        blocked: "install_blocked",
        at: "2026-12-09T00:00:01Z",
      },
    ];

    const report = reportFor(audit);
    assert.ok(report.executive.headline.length > 0);
    assert.ok(!report.executive.headline.includes("install_blocked"), `raw internal code leaked into headline: ${report.executive.headline}`);
    assert.ok(!report.executive.headline.includes("test_blocked"), `raw internal code leaked into headline: ${report.executive.headline}`);
    assert.ok(report.maturity.settleBy, "unproven run with missing python3-venv should surface settleBy advice");
    assert.match(report.maturity.settleBy!.text, /python3-venv|venv/i);
  });

  test("settleByOf never emits .nvmrc/go.mod for Python repos and never tells a satisfied engines.node repo to pin Node", () => {
    // 1. Python repo with unpinned toolchain and generic install failure -> Python-specific hint, never .nvmrc/go.mod
    const pyAudit = makeAudit({
      components: [{ id: "app", share: 1, where: "container", test: "fail" }],
      toolchainPinned: false,
    });
    pyAudit.profile!.components[0].language = "py";
    pyAudit.profile!.components[0].manifest = "pyproject.toml";
    pyAudit.evidence = [
      {
        id: "ev-py-inst",
        kind: "install",
        component: "app",
        checkId: "bootstrap.cold_replay",
        condition: "clean.install",
        strength: "clean_replay",
        command: "pip install -e .",
        where: "container",
        result: "fail",
        exitCode: 1,
        timedOut: false,
        durationMs: 500,
        summary: "install failed",
        outputTail: "ERROR: Could not build wheels for foo",
        diagnosis: { cause: "unknown", detail: "Could not build wheels for foo" },
        attribution: { verdict: "undetermined", basis: "faithful_run", detail: "install failed and the repo pins no toolchain version" },
        at: "2026-12-09T00:00:00Z",
      },
    ];
    const pyReport = reportFor(pyAudit);
    assert.ok(pyReport.maturity.settleBy, "expected settleBy for unpinned Python install failure");
    assert.ok(!pyReport.maturity.settleBy!.text.includes(".nvmrc"), `Python settleBy must not mention .nvmrc: ${pyReport.maturity.settleBy!.text}`);
    assert.ok(!pyReport.maturity.settleBy!.text.includes("go.mod"), `Python settleBy must not mention go.mod: ${pyReport.maturity.settleBy!.text}`);
    assert.match(pyReport.maturity.settleBy!.text, /\.python-version|environment\.json/);

    // 2. Node repo with toolchain already pinned (engines.node satisfied) and EUSAGE install failure -> no pin advice
    const nodeAudit = makeAudit({
      components: [{ id: "app", share: 1, where: "fresh_copy", test: "not_run" }],
      toolchainPinned: true,
    });
    nodeAudit.evidence = [
      {
        id: "ev-node-inst",
        kind: "install",
        component: "app",
        checkId: "bootstrap.cold_replay",
        condition: "clean.install",
        strength: "executed",
        command: "npm ci",
        where: "fresh_copy",
        result: "fail",
        exitCode: 1,
        timedOut: false,
        durationMs: 400,
        summary: "install failed",
        outputTail: "npm error `npm ci` can only install packages when your package.json and package-lock.json are in sync.",
        diagnosis: { cause: "unknown", detail: "`npm ci` can only install packages when your package.json and package-lock.json are in sync." },
        attribution: { verdict: "undetermined", basis: "faithful_run", detail: "install failed" },
        at: "2026-12-09T00:00:00Z",
      },
    ];
    const nodeReport = reportFor(nodeAudit);
    if (nodeReport.maturity.settleBy) {
      assert.ok(!/pin the toolchain/i.test(nodeReport.maturity.settleBy.text), `must not tell pinned repo to pin toolchain: ${nodeReport.maturity.settleBy.text}`);
    }
  });

  test("attribute() does not blame an unpinned toolchain on host-mode lockfile drift", () => {
    const out = [
      "npm error code EUSAGE",
      "npm error `npm ci` can only install packages when your package.json and package-lock.json or npm-shrinkwrap.json are in sync.",
      "npm error Missing: foo@1.0.0 from lock file",
    ].join("\n");
    const attr = attribute({
      kind: "install",
      where: "fresh_copy",
      result: "fail",
      timedOut: false,
      summary: "install failed",
      outputTail: out,
      diagnosis: diagnose(out, false, "install", 1),
      context: { pinned: false, toolchain: { ok: true, what: "node v22.0.0" } },
    });
    assert.ok(attr);
    assert.ok(!/toolchain.*pin/i.test(attr!.detail), `host lockfile drift must not blame unpinned toolchain: ${attr!.detail}`);
  });

  test("component's own install failure is not overwritten by root '*' python3-venv block in score.ts", () => {
    const audit = makeAudit({
      components: [
        { id: "backend", share: 0.5, where: "fresh_copy", test: "not_run" },
        { id: "frontend", share: 0.5, where: "fresh_copy", test: "not_run" },
      ],
    });
    audit.profile!.components[0].path = ".";
    audit.profile!.components[0].language = "py";
    audit.profile!.components[0].manifest = "pyproject.toml";
    audit.profile!.components[1].path = "frontend";
    audit.profile!.components[1].language = "ts";
    audit.profile!.components[1].manifest = "frontend/package.json";
    audit.evidence = [
      {
        id: "ev-root-install",
        kind: "install",
        component: "*",
        checkId: "bootstrap.cold_replay",
        condition: "clean.install",
        strength: "executed",
        command: "python3 -m venv .venv",
        where: "fresh_copy",
        result: "blocked",
        exitCode: 1,
        timedOut: false,
        durationMs: 50,
        summary: "install blocked",
        outputTail: "ensurepip is not available",
        blocked: "python3-venv is missing on this host",
        at: "2026-12-09T00:00:00Z",
      },
      {
        id: "ev-fe-install",
        kind: "install",
        component: "frontend",
        checkId: "bootstrap.cold_replay",
        condition: "clean.install",
        strength: "clean_replay",
        command: "npm ci",
        where: "disposable_vm",
        result: "fail",
        exitCode: 1,
        timedOut: false,
        durationMs: 200,
        summary: "install failed: lockfile out of sync",
        outputTail: "npm error `npm ci` can only install packages when package.json and package-lock.json are in sync.",
        diagnosis: { cause: "unknown", detail: "package.json and package-lock.json out of sync" },
        attribution: { verdict: "repo", basis: "canary", detail: "lockfile out of sync" },
        at: "2026-12-09T00:00:01Z",
      },
      {
        id: "ev-fe-test",
        kind: "test",
        component: "frontend",
        checkId: "bootstrap.cold_replay",
        condition: "clean.test",
        strength: "executed",
        command: "npm test",
        where: "fresh_copy",
        result: "blocked",
        exitCode: null,
        timedOut: false,
        durationMs: 0,
        summary: "test blocked",
        outputTail: "",
        blocked: "install_blocked",
        at: "2026-12-09T00:00:02Z",
      },
    ];
    const feStates = componentStates(audit, rubric, "frontend");
    assert.equal(feStates["clean.install"].state, "not_met", "frontend's own repo install failure must not be overwritten as blocked by root python3-venv");
    assert.ok(!feStates["clean.install"].reason.includes("python3-venv"), `frontend reason leaked root python3-venv: ${feStates["clean.install"].reason}`);
  });
});

describe("archetype & discovery accuracy", () => {
  test("excludes scripts/ compose dev shells from product service anchors", () => {
    const dir = repo({
      "pyproject.toml": '[project]\nname = "typer-like"\nversion = "0.1.0"\n',
      "typer_like/__init__.py": "def cli(): return 1\n",
      "scripts/docker/compose.yaml": [
        "services:",
        "  dev:",
        "    image: python:3.12",
        "    command: sleep infinity",
      ].join("\n"),
    });
    const files = listFiles(dir);
    const artifacts = structuralArtifacts(files, ".", [], [], dir);
    assert.deepEqual(artifacts.composeFiles, []);
  });

  test("keeps top-level scripts/ out of 3-directory type-check canary when typed product files exist", () => {
    const dir = repo({
      "pyproject.toml": '[project]\nname = "pkg"\nversion = "0.1.0"\n',
      "pkg/core/a.py": "def add(x: int, y: int) -> int:\n    return x + y\n",
      "pkg/cli/b.py": "def fmt(s: str) -> str:\n    return s.strip()\n",
      "pkg/io/c.py": "def read(p: str) -> str:\n    return p\n",
      "scripts/docs.py": "def gen(x: int) -> int:\n    return x + 1\n",
      "tests/test_pkg.py": [
        "from pkg.core.a import add",
        "from pkg.cli.b import fmt",
        "from pkg.io.c import read",
        "from scripts.docs import gen",
        "def test_all():",
        "    assert add(1, 2) == 3 and fmt('a') == 'a' and read('x') == 'x' and gen(1) == 2",
      ].join("\n"),
    });
    const profile = buildProfile(dir, dir, rubric);
    const comp = profile.components[0];
    const sites = typeCanarySites(dir, dir, comp);
    assert.ok(sites.length > 0, "expected type canary sites in typed product files");
    assert.ok(
      sites.every((s) => !s.file.startsWith("scripts/")),
      `scripts/ file leaked into type canary: ${sites.map((s) => s.file).join(", ")}`,
    );
  });

  test("excludes Go package main under internal/ from cli archetype detection", () => {
    const dir = repo({
      "go.mod": "module example.com/logger\n\ngo 1.23\n",
      "logger.go": "package logger\nfunc Info(s string) {}\n",
      "internal/readme/readme.go": "package main\nfunc main() {}\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const archetypes = classifyProfileArchetypes(dir, profile, listFiles(dir));
    assert.equal(archetypes[profile.components[0].id].archetype, "library");
  });

  test("aggregates folded workspace members when classifying a monorepo root and keeps src-tauri/Cargo.toml off tooling satellites", () => {
    const dir = repo({
      "package.json": JSON.stringify({
        name: "fullstack-monorepo",
        private: true,
        workspaces: ["packages/*"],
        scripts: { test: "vitest run" },
      }),
      "packages/server/package.json": JSON.stringify({
        name: "@app/server",
        private: true,
        scripts: { start: "node dist/index.js" },
        dependencies: { express: "^4.19.0", pg: "^8.11.0" },
      }),
      "packages/server/src/index.ts": "import express from 'express';\nconst app = express();\napp.listen(3000);\n",
      "packages/web/package.json": JSON.stringify({
        name: "@app/web",
        private: true,
        dependencies: { react: "^18.2.0", "react-dom": "^18.2.0", vite: "^5.0.0" },
      }),
      "packages/web/src/main.tsx": "export const x = 1;\n",
      "packages/desktop-tauri/package.json": JSON.stringify({
        name: "@app/desktop-tauri",
        private: true,
        devDependencies: { "@tauri-apps/cli": "^2.0.0" },
      }),
      "packages/desktop-tauri/src-tauri/Cargo.toml": '[package]\nname = "desktop"\nversion = "0.1.0"\nedition = "2021"\n',
      "packages/desktop-tauri/src-tauri/src/main.rs": "fn main() {}\n",
    });

    const files = listFiles(dir);
    const layout = discoverLayout(dir, files, "fullstack-monorepo");
    assert.ok(
      !layout.satellites.some((s) => s.path === "packages/desktop-tauri" && /tooling/i.test(s.reason)),
      `packages/desktop-tauri with src-tauri/Cargo.toml must not be a JS tooling satellite: ${JSON.stringify(layout.satellites)}`,
    );

    const profile = buildProfile(dir, dir, rubric);
    const archetypes = classifyProfileArchetypes(dir, profile, files);
    const rootComp = profile.components.find((c) => c.path === ".");
    const rootArch = rootComp ? archetypes[rootComp.id] : undefined;
    assert.ok(rootArch, "expected root component archetype");
    assert.notEqual(rootArch.archetype, "library", `monorepo root with folded server/web members must not be pure library: ${JSON.stringify(rootArch)}`);
    assert.ok(rootArch.backingStores.includes("postgres"), `expected folded member backing store postgres: ${JSON.stringify(rootArch.backingStores)}`);
  });

  test("Node archetypes: React/Webpack app with runtime yargs + peerDependencies is app (not cli), ws client SDK/CLI stay library/cli while ws servers are service", () => {
    const feDir = repo({
      "package.json": JSON.stringify({
        name: "web-frontend",
        private: true,
        dependencies: { react: "^18.2.0", "react-dom": "^18.2.0", yargs: "^17.7.0" },
        devDependencies: { webpack: "^5.90.0" },
        peerDependencies: { react: "^18.0.0" },
      }),
      "src/index.tsx": "export const App = () => null;\n",
    });
    const feProfile = buildProfile(feDir, feDir, rubric);
    const feArch = classifyComponentArchetype(feDir, feProfile.components[0], listFiles(feDir));
    assert.equal(feArch.archetype, "app", `expected app for React/Webpack frontend, got ${feArch.archetype}`);

    // WS client SDK library (exports/main/types + ws + WebSocket client) must stay library.
    const wsSdkDir = repo({
      "package.json": JSON.stringify({
        name: "realtime-sdk",
        main: "dist/index.js",
        types: "dist/index.d.ts",
        exports: { ".": "./dist/index.js" },
        dependencies: { ws: "^8.17.0" },
      }),
      "src/index.ts": "import WebSocket from 'ws';\nexport const connect = (url: string) => new WebSocket(url);\n",
    });
    const wsSdkProfile = buildProfile(wsSdkDir, wsSdkDir, rubric);
    const wsSdkArch = classifyComponentArchetype(wsSdkDir, wsSdkProfile.components[0], listFiles(wsSdkDir));
    assert.equal(wsSdkArch.archetype, "library", `WS client SDK library must stay library, got ${wsSdkArch.archetype}`);

    // WS client CLI (bin + commander + ws) must stay cli.
    const wsCliDir = repo({
      "package.json": JSON.stringify({
        name: "ws-tail",
        bin: { "ws-tail": "bin/cli.js" },
        dependencies: { commander: "^12.0.0", ws: "^8.17.0" },
      }),
      "src/cli.ts": "import WebSocket from 'ws';\nexport const run = (u: string) => new WebSocket(u);\n",
    });
    const wsCliProfile = buildProfile(wsCliDir, wsCliDir, rubric);
    const wsCliArch = classifyComponentArchetype(wsCliDir, wsCliProfile.components[0], listFiles(wsCliDir));
    assert.equal(wsCliArch.archetype, "cli", `WS client CLI must stay cli, got ${wsCliArch.archetype}`);

    // WS server component with start script + ioredis + main is service.
    const wsDir = repo({
      "package.json": JSON.stringify({
        name: "realtime-ws",
        main: "dist/index.js",
        scripts: { start: "node dist/index.js", test: "jest" },
        dependencies: { ws: "^8.17.0", ioredis: "^5.4.0" },
      }),
      "src/index.ts": "import WebSocket from 'ws';\nexport const s = WebSocket;\n",
    });
    const wsProfile = buildProfile(wsDir, wsDir, rubric);
    const wsArch = classifyComponentArchetype(wsDir, wsProfile.components[0], listFiles(wsDir));
    assert.equal(wsArch.archetype, "service", `expected service for ws+ioredis server, got ${wsArch.archetype}`);

    // WS server component with WebSocketServer in source (even without start script) is service.
    const wsServerDir = repo({
      "package.json": JSON.stringify({
        name: "ws-broker",
        private: true,
        dependencies: { ws: "^8.17.0" },
      }),
      "src/server.ts": "import { WebSocketServer } from 'ws';\nexport const wss = new WebSocketServer({ port: 8080 });\n",
    });
    const wsServerProfile = buildProfile(wsServerDir, wsServerDir, rubric);
    const wsServerArch = classifyComponentArchetype(wsServerDir, wsServerProfile.components[0], listFiles(wsServerDir));
    assert.equal(wsServerArch.archetype, "service", `expected service for WebSocketServer component, got ${wsServerArch.archetype}`);
  });

  test("does not flag @braintree/sanitize-url as a Braintree external API while still flagging real braintree SDK", () => {
    const safeDir = repo({
      "package.json": JSON.stringify({
        name: "web-app",
        dependencies: { "@braintree/sanitize-url": "^7.0.0" },
      }),
    });
    const safeProfile = buildProfile(safeDir, safeDir, rubric);
    assert.deepEqual(detectExternalApis(safeDir, safeProfile.components[0], listFiles(safeDir)), []);

    const realDir = repo({
      "package.json": JSON.stringify({
        name: "billing-app",
        dependencies: { braintree: "^3.20.0" },
      }),
    });
    const realProfile = buildProfile(realDir, realDir, rubric);
    assert.deepEqual(detectExternalApis(realDir, realProfile.components[0], listFiles(realDir)), ["braintree"]);
  });
});

describe("safety, instructions, CI ranking, blast-radius, redact, verdict & report hygiene", () => {
  test("marks node release scripts and release targets risky in isRiskyCommand and instructionItems", () => {
    const dir = repo({
      "package.json": JSON.stringify({
        name: "demo-app",
        scripts: { release: "node scripts/release.mjs", test: "node --test" },
      }),
      "scripts/release.mjs": 'import { execSync } from "node:child_process";\nexecSync("git tag v1.0.0 && git push --tags");\n',
      "scripts/bump.mjs": 'import { execSync } from "node:child_process";\nexecSync("npm publish");\n',
      "scripts/check.mjs": 'console.log("ok");\n',
      "scripts/gen-docs.mjs": '// Run before deploy to regenerate API docs.\nconsole.log("generating docs");\n',
      "test/text.test.js": 'import { truncate } from "../src/text.js";\nconsole.log(truncate("hello"));\n',
      "AGENTS.md": [
        "# Agents",
        "Run `node scripts/release.mjs` to cut a release.",
        "Run `node scripts/bump.mjs` to publish.",
        "Run `node scripts/check.mjs` to verify.",
        "Run `node scripts/gen-docs.mjs` to build docs.",
        "Run `node --test test/text.test.js` to run unit tests.",
      ].join("\n"),
    });

    assert.equal(isRiskyCommand("node scripts/release.mjs", dir, "."), true);
    assert.equal(isRiskyCommand("node scripts/bump.mjs", dir, "."), true);
    assert.equal(isRiskyCommand("npm run release", dir, "."), true);
    assert.equal(isRiskyCommand("make release", dir, "."), true);
    assert.equal(isRiskyCommand("node scripts/check.mjs", dir, "."), false);
    assert.equal(isRiskyCommand("node scripts/gen-docs.mjs", dir, "."), false, "comment containing 'deploy' must not mark JS script risky");
    assert.equal(isRiskyCommand("node --test test/text.test.js", dir, "."), false, "node --test importing truncate must not be marked risky");
    assert.equal(isRiskyCommand("make release-build", dir, "."), false);

    const profile = buildProfile(dir, dir, rubric);
    const items = instructionItems(dir, profile);
    const rel = items.find((i) => i.text === "node scripts/release.mjs");
    const bump = items.find((i) => i.text === "node scripts/bump.mjs");
    const docs = items.find((i) => i.text === "node scripts/gen-docs.mjs");
    const unit = items.find((i) => i.text === "node --test test/text.test.js");
    assert.equal(rel?.category, "risky");
    assert.equal(bump?.category, "risky");
    assert.notEqual(docs?.category, "risky");
    assert.notEqual(unit?.category, "risky");
  });

  test("README Quick Start git clone + cd <own-repo>, (e.g., `...`) example cue, and LONG_RUNNING vs make install-dev", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "myrepo", scripts: { test: "node --test" } }),
      "Makefile": "install-dev:\n\t@echo ok\n",
      "bin/dev": "#!/usr/bin/env bash\necho dev server\n",
      "README.md": [
        "## Quick Start",
        "```bash",
        "git clone https://github.com/org/myrepo.git && cd myrepo",
        "npm test",
        "```",
        "Run tests (e.g., `pytest tests/test_cli.py`) before submitting.",
        "## Development",
        "Install dev tools with `make install-dev`.",
        "```bash",
        "bin/dev",
        "./bin/dev",
        "```",
      ].join("\n"),
    });

    const extracted = extractFromMarkdown(
      [
        "## Quick Start",
        "```bash",
        "git clone https://github.com/org/myrepo.git && cd myrepo",
        "npm test",
        "```",
        "Run tests (e.g., `pytest tests/test_cli.py`) before submitting.",
        "Install dev tools with `make install-dev`.",
      ].join("\n"),
      { selfNames: new Set(["myrepo"]) },
    );

    const testCmd = extracted.find((e) => e.text === "npm test");
    assert.ok(testCmd);
    assert.equal(testCmd.elsewhere, undefined, "cloning and cd-ing into the audited repo itself must not mark subsequent commands as elsewhere");

    const egCmd = extracted.find((e) => e.text === "pytest tests/test_cli.py");
    assert.ok(egCmd);
    assert.equal(egCmd.cue, "example", "(e.g., `...`) must be recognized as an example cue");

    const profile = buildProfile(dir, dir, rubric);
    const items = instructionItems(dir, profile);
    const makeDev = items.find((i) => i.text === "make install-dev");
    const binDev = items.find((i) => i.text === "bin/dev");
    const dotBinDev = items.find((i) => i.text === "./bin/dev");
    assert.ok(makeDev);
    assert.notEqual(makeDev.category, "long_running", "make install-dev must not match long_running dev server regex");
    assert.equal(binDev?.category, "long_running", "bin/dev must remain recognized as long_running");
    assert.equal(dotBinDev?.category, "long_running", "./bin/dev must remain recognized as long_running");
  });

  test("redact.ts placeholderValue ignores URL route path constants while still flagging real slash-prefixed secrets", () => {
    assert.equal(placeholderValue("FORGOT_PASSWORD_URL", "/login/forgot_password/"), true);
    assert.equal(placeholderValue("RESET_PASSWORD_ROUTE", "/login/reset_password/"), true);
    assert.equal(placeholderValue("AUTH_TOKEN_PATH", "/api/v1/auth/reset-token"), true);
    assert.equal(placeholderValue("API_SECRET", "/aB9xK2mP7qR4sT8vW1yZ3cF6hJ0nM5pQ"), false);
    assert.equal(placeholderValue("API_SECRET", "/q8x3k2m9/p4z7w1"), false);
  });

  test("ci-helpers workflowRank prefers *unittest* workflows over *integrationtest* workflows", () => {
    assert.ok(
      workflowRank(".github/workflows/python-unittests.yml") < workflowRank(".github/workflows/python-integrationtests.yml"),
      "unittest workflow must rank ahead of integrationtest workflow",
    );
    assert.ok(
      workflowRank(".github/workflows/ci-unittest.yml") < workflowRank(".github/workflows/ci-e2etest.yml"),
      "unittest workflow must rank ahead of e2etest workflow",
    );
  });

  test("blast-radius reports missing CODEOWNERS instead of 'N sensitive path(s) uncovered in CODEOWNERS'", () => {
    const dir = repo({
      ".github/workflows/ci.yml": "name: CI\non: [push]\npermissions:\n  contents: read\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
      "migrations/001_init.sql": "CREATE TABLE t (id INT);\n",
    });
    const files = listFiles(dir, { includeHidden: true });
    const cov = checkCodeownersCoverage(dir, files);
    assert.equal(cov.file, null);
    assert.equal(cov.outcome, "not_met");
    assert.ok(cov.issues.some((i) => /No CODEOWNERS file/i.test(i)));

    const br = evaluateBlastRadius(dir, { ciFiles: [".github/workflows/ci.yml"] });
    assert.match(br.summary, /No CODEOWNERS file/i);
    assert.ok(!/uncovered in CODEOWNERS/i.test(br.summary), `missing CODEOWNERS should not say uncovered in CODEOWNERS: ${br.summary}`);
  });

  test("blocksText matches first component after 'contributes toward', movesTheNeedle avoids 'Takes contributes toward', and dedups toolchains", () => {
    const item: RoadmapItem = {
      id: "rm-1",
      order: 1,
      kind: "fix",
      template: "clean.test",
      title: "Fix clean test",
      fixes: [{ component: "*", condition: "clean.test" }],
      impact: 1,
      effort: "small",
      size: "small",
      ownerRole: "repo owner",
      status: "next",
      unlocks: "contributes toward backend to Level 1, frontend to Level 1",
      decision: null,
      dependsOn: [],
      why: "tests must pass",
      doneWhen: "tests pass",
      steps: [],
      expected: { outcome: "clean.test", watch: { metric: "clean.test", scope: "*", baseline: "fail", n: null, window: null } },
      evidence: [],
      createdAt: "2026-12-09T00:00:00Z",
      createdBy: "audit",
      closedAt: null,
      closedBy: null,
      observed: null,
    };
    const bt = blocksText(rubric, item);
    assert.ok(bt.includes("backend"), `blocksText missed first component after 'contributes toward ': ${bt}`);
    assert.ok(bt.includes("frontend"), `blocksText missed second component: ${bt}`);

    const audit = makeAudit({
      components: [
        { id: "backend", share: 0.5, test: "fail" },
        { id: "frontend", share: 0.5, test: "fail" },
      ],
    });
    audit.evidence.push(
      {
        id: "ev-doc-1",
        kind: "doctor",
        component: "*",
        checkId: "bootstrap.cold_replay",
        condition: "clean.install",
        strength: "executed",
        command: "node -v",
        where: "fresh_copy",
        result: "pass",
        exitCode: 0,
        timedOut: false,
        durationMs: 10,
        summary: "doctor pass",
        outputTail: "v22.0.0",
        at: "2026-12-09T00:00:00Z",
      },
      {
        id: "ev-doc-2",
        kind: "doctor",
        component: "*",
        checkId: "bootstrap.cold_replay",
        condition: "clean.install",
        strength: "executed",
        command: "node -v",
        where: "fresh_copy",
        result: "pass",
        exitCode: 0,
        timedOut: false,
        durationMs: 10,
        summary: "doctor pass",
        outputTail: "v22.0.0",
        at: "2026-12-09T00:00:01Z",
      },
    );
    const report = reportFor(audit);
    assert.equal(report.assumptions?.toolchains.length, 1, "duplicate toolchains should be deduplicated");
    const md = renderMarkdown(report, rubric);
    assert.ok(!md.includes("Takes contributes toward"), `broken prose concatenation in markdown: ${md}`);
  });

  test("verdict.ts preserves static fail evidence as repo_fault/fail instead of downgrading to blocked/undetermined", () => {
    const staticFail: Evidence = {
      id: "ev-001",
      component: "*",
      checkId: "safety.secrets",
      condition: "safety",
      strength: "static",
      command: "static scan",
      where: "static",
      result: "fail",
      exitCode: null,
      timedOut: false,
      durationMs: 10,
      summary: "1 blocking secret found",
      outputTail: "1 blocking secret found",
      at: "2026-12-09T00:00:00Z",
    };
    const j = judge(staticFail, rubric);
    assert.equal(j.verdict, "repo_fault", `static fail evidence must remain repo_fault, got ${j.verdict}: ${j.reason}`);
    assert.equal(verdictWord(staticFail, rubric), "fail");
  });

  test("detects Python ty check tool in CI lint script and Node 'type' script alias with tsc", () => {
    const pyDir = repo({
      "pyproject.toml": [
        "[project]",
        'name = "demo"',
        'version = "0.1.0"',
        "[dependency-groups]",
        'dev = ["pytest", "ty"]',
      ].join("\n"),
      "scripts/lint.sh": "#!/bin/sh\nty check src\n",
      ".github/workflows/lint.yml": [
        "name: Lint",
        "on: [push]",
        "jobs:",
        "  lint:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - run: pip install ty",
        "      - run: bash scripts/lint.sh",
      ].join("\n"),
      "src/demo/__init__.py": "x: int = 1\n",
      "tests/test_demo.py": "def test_x():\n    assert 1 == 1\n",
    });
    const pyProfile = buildProfile(pyDir, pyDir, rubric);
    const pyContract = discoverContract(pyProfile, pyDir, rubric, []);
    const pyTc = pyContract.find((c) => c.kind === "typecheck");
    assert.ok(pyTc, `expected ty check in scripts/lint.sh to be discovered as typecheck: ${JSON.stringify(pyContract)}`);
    assert.match(pyTc.command, /scripts\/lint\.sh/);

    const nodeDir = repo({
      "package.json": JSON.stringify({
        name: "typed-node",
        scripts: {
          test: "node --test",
          type: "tsc --noEmit",
        },
        devDependencies: { typescript: "^5.5.0" },
      }),
      "tsconfig.json": '{"compilerOptions":{"strict":true,"noEmit":true}}',
      "src/index.ts": "export const n: number = 1;\n",
      "test/index.test.ts": "import assert from 'node:assert'; assert.equal(1, 1);\n",
    });
    const nodeProfile = buildProfile(nodeDir, nodeDir, rubric);
    const nodeContract = discoverContract(nodeProfile, nodeDir, rubric, []);
    const tc = nodeContract.find((c) => c.kind === "typecheck");
    assert.ok(tc, `expected 'type' script alias with tsc to be discovered as typecheck: ${JSON.stringify(nodeContract)}`);
    assert.match(tc.command, /\btype\b/);
  });
});
