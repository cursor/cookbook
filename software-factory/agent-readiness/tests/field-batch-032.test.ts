import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { runCheck } from "../skill/agent-readiness/scripts/lib/check.ts";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { parseNumstatPath, suppressionWarnings, weakening, weakeningFlags, weakeningText } from "../skill/agent-readiness/scripts/lib/diff.ts";
import { activeComponents } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { findInlineSuppressions, hasGeneratedHeader, isGeneratedPath } from "../skill/agent-readiness/scripts/lib/patterns.ts";
import { componentPolicy, loadPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { commandConfigNote } from "../skill/agent-readiness/scripts/lib/model.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { trippedReviewCapacityDetail, updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { checkBootSmoke } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { hasConcreteDriveSection, instructionContextBudgetSignal, scoreDriveApp, suppressionHygieneSignal } from "../skill/agent-readiness/scripts/lib/signals.ts";
import { renderVerifySkill, writeFiles } from "../skill/agent-readiness/scripts/lib/skill.ts";
import type { Level } from "../skill/agent-readiness/scripts/lib/types.ts";
import { readiness } from "../support/tools/fixture.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const rubric = loadRubric("2027-01");

function gitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ar-032-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const env = { ...process.env, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.com" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, env });
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", "init"], { cwd: dir, env });
  return dir;
}

function commitAll(dir: string, message: string): string {
  const env = { ...process.env, GIT_AUTHOR_NAME: "A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "A", GIT_COMMITTER_EMAIL: "a@example.com" };
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-qm", message], { cwd: dir, env });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function serviceClassification(component = "api"): ArchetypeClassification {
  return {
    component,
    path: ".",
    archetype: "service",
    source: "structural",
    exempt: null,
    requiresServiceGates: true,
    signals: ["http server"],
    backingStores: [],
    externalApis: [],
    settleBy: null,
  };
}

describe("0.3.2: service.boot_smoke readiness-URL reuse warning and scoring invariance", () => {
  test("normalizes URLs, warns accurately when smoke reuses the readiness probe URL, and preserves 2027-01 pass semantics", async () => {
    const port = await freePort();
    const dir = mkdtempSync(join(tmpdir(), "ar-032-boot-"));
    writeFileSync(
      join(dir, "server.mjs"),
      [
        'import { createServer } from "node:http";',
        `const srv = createServer((req, res) => {`,
        '  if (req.url === "/healthz" || req.url === "/healthz/") { res.writeHead(200); res.end("ok"); return; }',
        '  if (req.url?.startsWith("/api/items")) { res.writeHead(200); res.end(JSON.stringify({ items: ["alpha"] })); return; }',
        '  res.writeHead(404); res.end("not found");',
        `});`,
        `srv.listen(${port}, "127.0.0.1");`,
        'process.on("SIGTERM", () => srv.close(() => process.exit(0)));',
      ].join("\n"),
    );
    const policy = componentPolicy(null, "api");
    try {
      const fallbackImplicit = await checkBootSmoke({
        classification: serviceClassification(),
        policy,
        cwd: dir,
        startCommand: `${JSON.stringify(process.execPath)} server.mjs`,
        probe: { kind: "http", url: `http://127.0.0.1:${port}/healthz`, expectedStatus: 200, timeoutSec: 10, intervalMs: 50 },
        smoke: null,
        networkOff: true,
      });
      assert.equal(fallbackImplicit.outcome, "pass", fallbackImplicit.summary);
      assert.equal(fallbackImplicit.details.smokeFallbackToReadiness, true);
      assert.match(String(fallbackImplicit.details.warning ?? ""), /reused the readiness probe URL.*\/healthz/i);
      assert.doesNotMatch(String(fallbackImplicit.details.warning ?? ""), /driveCommand/i);
      assert.match(fallbackImplicit.summary, /warning: smoke check reused the readiness probe URL.*\/healthz/i);

      // localhost vs 127.0.0.1, case, trailing slash, and fragment normalize equal
      const fallbackNormalizedUrl = await checkBootSmoke({
        classification: serviceClassification(),
        policy,
        cwd: dir,
        startCommand: `${JSON.stringify(process.execPath)} server.mjs`,
        probe: { kind: "http", url: `http://127.0.0.1:${port}/healthz`, expectedStatus: 200, timeoutSec: 10, intervalMs: 50 },
        smoke: { kind: "http", url: `http://LOCALHOST:${port}/healthz/#top`, expectedStatus: 200 },
        networkOff: true,
      });
      assert.equal(fallbackNormalizedUrl.outcome, "pass", fallbackNormalizedUrl.summary);
      assert.equal(fallbackNormalizedUrl.details.smokeFallbackToReadiness, true);

      const distinctSmoke = await checkBootSmoke({
        classification: serviceClassification(),
        policy,
        cwd: dir,
        startCommand: `${JSON.stringify(process.execPath)} server.mjs`,
        probe: { kind: "http", url: `http://127.0.0.1:${port}/healthz`, expectedStatus: 200, timeoutSec: 10, intervalMs: 50 },
        smoke: { kind: "http", url: `http://127.0.0.1:${port}/api/items?limit=1`, expectedStatus: 200, bodyContains: "alpha" },
        networkOff: true,
      });
      assert.equal(distinctSmoke.outcome, "pass", distinctSmoke.summary);
      assert.equal(distinctSmoke.details.smokeFallbackToReadiness, false);
      assert.equal(distinctSmoke.details.warning, undefined);
      assert.doesNotMatch(distinctSmoke.summary, /warning:/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("component with both HTTP readinessProbe and scripts.smoke preserves exact base 2027-01 HTTP smoke precedence", async () => {
    const port = await freePort();
    const repo = gitRepo({
      "package.json": JSON.stringify({
        name: "svc-smoke-precedence",
        version: "1.0.0",
        type: "module",
        scripts: {
          start: "node src/server.mjs",
          smoke: "exit 1",
          test: "node --test",
        },
      }),
      "package-lock.json": JSON.stringify({ name: "svc-smoke-precedence", version: "1.0.0", lockfileVersion: 3, packages: {} }),
      ".nvmrc": "22\n",
      ".agent-readiness/policy.json": JSON.stringify({
        schema: "agent-readiness/policy@1",
        components: {
          "svc-smoke-precedence": {
            archetype: "service",
            readinessProbe: { kind: "http", url: `http://127.0.0.1:${port}/healthz`, expectedStatus: 200, timeoutSec: 10, intervalMs: 100 },
          },
        },
      }),
      "src/server.mjs": [
        'import { createServer } from "node:http";',
        "export function ok() { return 'ok'; }",
        `const srv = createServer((req, res) => { if (req.url === "/healthz") { res.writeHead(200); res.end(ok()); return; } res.writeHead(404); res.end(); });`,
        `if (process.argv[1]?.endsWith("server.mjs")) { srv.listen(${port}, "127.0.0.1"); process.on("SIGTERM", () => srv.close(() => process.exit(0))); }`,
      ].join("\n"),
      "test/server.test.mjs": 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { ok } from "../src/server.mjs";\ntest("ok", () => assert.equal(ok(), "ok"));\n',
    });
    try {
      const res = readiness(repo, ["audit", "--tier", "local-exec", "--runtime", "none", "--no-mutants"], {
        SA_READINESS_VM_DETECT: "on",
        GITHUB_ACTIONS: "true",
        RUNNER_ENVIRONMENT: "github-hosted",
        SA_READINESS_EVAL_SEED: "smoke-precedence",
      });
      assert.equal(res.code, 0, res.out);
      assert.match(res.out, /service\.boot_smoke\s+svc-smoke-precedence\s+pass\s+\(booted offline/);
      assert.match(res.out, /warning: smoke check reused the readiness probe URL/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("0.3.2: upgraded drive_app signal, false-positive guards, policy driveCommand, and draft-skill ## Drive", () => {
  test("recognizes anchored unified driver CLIs, control-ui harnesses, policy driveCommand, and weak bare deps, while rejecting src/db/driver.ts false positives", () => {
    const anydevRepo = gitRepo({
      "package.json": JSON.stringify({ name: "web", scripts: { test: "node --test", start: "node server.js" } }),
      "package-lock.json": "{}",
      "server.js": "export const start = () => {};\n",
      "bin/anydev": "#!/usr/bin/env bash\n# Usage: anydev --help | start | status | smoke | screenshot\necho 'anydev --help'\n",
    });
    const anydevNoCaptureRepo = gitRepo({
      "package.json": JSON.stringify({ name: "web", scripts: { test: "node --test", start: "node server.js" } }),
      "package-lock.json": "{}",
      "server.js": "export const start = () => {};\n",
      "bin/anydev": "#!/usr/bin/env bash\n# Usage: anydev --help | start | smoke\nlogger_trace() { echo 'record'; }\n",
    });
    const fpDriverRepo = gitRepo({
      "package.json": JSON.stringify({ name: "web", scripts: { test: "node --test", dev: "vite" } }),
      "package-lock.json": "{}",
      "src/db/driver.ts": "export function start() { return 'status: drive'; }\n",
      "lib/driver.py": "def status(): return 'usage'\n",
      "packages/x/src/drive.ts": "export const drive = () => 'start';\n",
    });
    const controlRepo = gitRepo({
      "package.json": JSON.stringify({ name: "web", scripts: { test: "node --test", dev: "vite" } }),
      "package-lock.json": "{}",
      "src/app.js": "export const x = 1;\n",
      "scripts/control-ui-harness.mjs": "// control-ui harness capturing aria-snapshot and screenshot\n",
    });
    const policyDriveRepo = gitRepo({
      "package.json": JSON.stringify({ name: "web", scripts: { test: "node --test", dev: "vite" } }),
      "package-lock.json": "{}",
      "src/app.js": "export const x = 1;\n",
      ".agent-readiness/policy.json": JSON.stringify({
        schema: "agent-readiness/policy@1",
        components: { web: { archetype: "app", driveCommand: "node scripts/my-runner.mjs --screenshot" } },
      }),
    });
    const bareDepRepo = gitRepo({
      "package.json": JSON.stringify({
        name: "web",
        scripts: { test: "node --test", dev: "vite" },
        devDependencies: { "@playwright/test": "^1.50.0" },
      }),
      "package-lock.json": "{}",
      "src/app.js": "export const x = 1;\n",
    });
    const cliRepo = gitRepo({
      "package.json": JSON.stringify({ name: "my-cli", bin: { "my-cli": "./bin/cli.js" }, scripts: { test: "node --test" } }),
      "package-lock.json": "{}",
      "bin/cli.js": "#!/usr/bin/env node\nconsole.log('hi');\n",
    });
    try {
      const anydevProfile = buildProfile(anydevRepo, anydevRepo, rubric);
      const anydevScore = scoreDriveApp(anydevRepo, anydevProfile, discoverContract(anydevProfile, anydevRepo, rubric, []));
      assert.equal(anydevScore.signal.found, true);
      assert.match(anydevScore.signal.detail, /anydev-style unified driver CLI, offline capture ready \(bin\/anydev\)/);
      assert.equal(anydevScore.drivers[0].tier, "strong");
      assert.equal(anydevScore.drivers[0].offlineCapture, true);

      // Generic trace/record words must NOT falsely mark offline capture ready
      const noCapProfile = buildProfile(anydevNoCaptureRepo, anydevNoCaptureRepo, rubric);
      const noCapScore = scoreDriveApp(anydevNoCaptureRepo, noCapProfile, discoverContract(noCapProfile, anydevNoCaptureRepo, rubric, []));
      assert.equal(noCapScore.signal.found, true);
      assert.equal(noCapScore.drivers[0].offlineCapture, false);
      assert.doesNotMatch(noCapScore.signal.detail, /offline capture ready/);

      // src/db/driver.ts, lib/driver.py, packages/x/src/drive.ts must NOT match as driver CLIs
      const fpProfile = buildProfile(fpDriverRepo, fpDriverRepo, rubric);
      const fpScore = scoreDriveApp(fpDriverRepo, fpProfile, discoverContract(fpProfile, fpDriverRepo, rubric, []));
      assert.equal(fpScore.signal.found, false, `unexpected driver match: ${fpScore.signal.detail}`);

      const controlProfile = buildProfile(controlRepo, controlRepo, rubric);
      const controlScore = scoreDriveApp(controlRepo, controlProfile, discoverContract(controlProfile, controlRepo, rubric, []));
      assert.equal(controlScore.signal.found, true);
      assert.match(controlScore.signal.detail, /control-ui harness, offline capture ready \(scripts\/control-ui-harness\.mjs\)/);

      const polProfile = buildProfile(policyDriveRepo, policyDriveRepo, rubric);
      const loadedPol = loadPolicy(policyDriveRepo, polProfile);
      assert.ok(loadedPol?.policy, `policy failed to load: ${JSON.stringify(loadedPol?.rejected)}`);
      assert.equal(componentPolicy(loadedPol, "web").driveCommand, "node scripts/my-runner.mjs --screenshot");
      const polScore = scoreDriveApp(policyDriveRepo, polProfile, discoverContract(polProfile, policyDriveRepo, rubric, []), loadedPol);
      assert.equal(polScore.signal.found, true);
      assert.match(polScore.signal.detail, /declared driveCommand \(`node scripts\/my-runner\.mjs --screenshot`\), offline capture ready/);

      const bareProfile = buildProfile(bareDepRepo, bareDepRepo, rubric);
      const bareScore = scoreDriveApp(bareDepRepo, bareProfile, discoverContract(bareProfile, bareDepRepo, rubric, []));
      assert.equal(bareScore.signal.found, true);
      assert.match(bareScore.signal.detail, /bare dependency only — weak/i);
      assert.equal(bareScore.drivers[0].tier, "weak");

      const cliProfile = buildProfile(cliRepo, cliRepo, rubric);
      const cliScore = scoreDriveApp(cliRepo, cliProfile, discoverContract(cliProfile, cliRepo, rubric, []));
      assert.equal(cliScore.signal.found, null);
      assert.match(cliScore.signal.detail, /every assessed component is a CLI.*control-cli/i);
    } finally {
      for (const d of [anydevRepo, anydevNoCaptureRepo, fpDriverRepo, controlRepo, policyDriveRepo, bareDepRepo, cliRepo]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("draft-skill renders ## Drive and only points to an existing features/ directory when features > 0", () => {
    const auditZeroFeatures = makeAudit({ components: [{ id: "web", share: 1, faults: "pass" }] });
    auditZeroFeatures.signals = [
      { id: "drive_app", label: "A scripted way to drive the app", found: true, detail: "anydev-style unified driver CLI, offline capture ready (bin/anydev)" },
    ];
    auditZeroFeatures.assets = [
      { kind: "skill", path: ".cursor/skills/verify-web/SKILL.md", authors: [], lastChanged: null, status: "Present", ok: true, features: 0 },
    ];
    const renderedZero = renderVerifySkill(auditZeroFeatures, rubric);
    assert.match(renderedZero.text, /^## Drive$/m);
    assert.match(renderedZero.text, /Maintain a `features\/\*\.md` map/);
    assert.doesNotMatch(renderedZero.text, /Follow the feature map under/);
    assert.equal(hasConcreteDriveSection(renderedZero.text), true);

    const auditWithFeatures = makeAudit({ components: [{ id: "web", share: 1, faults: "pass" }] });
    auditWithFeatures.signals = auditZeroFeatures.signals;
    auditWithFeatures.assets = [
      { kind: "skill", path: ".cursor/skills/verify-web/SKILL.md", authors: [], lastChanged: null, status: "Present", ok: true, features: 3 },
    ];
    const renderedWith = renderVerifySkill(auditWithFeatures, rubric);
    assert.match(renderedWith.text, /Follow the feature map under `\.cursor\/skills\/verify-web\/features\/`/);

    const stubAudit = makeAudit({ components: [{ id: "web", share: 1, faults: "pass" }] });
    stubAudit.signals = [
      { id: "drive_app", label: "A scripted way to drive the app", found: false, detail: "none", undriven: [{ id: "web", surface: "a `dev` script" }] },
    ];
    const stubRendered = renderVerifySkill(stubAudit, rubric);
    assert.match(stubRendered.text, /^## Drive$/m);
    assert.equal(hasConcreteDriveSection(stubRendered.text), false);

    // Regression: real service.boot_smoke evidence rows carry no contractId; draft-skill must still populate ## Drive
    const bootAudit = makeAudit({ components: [{ id: "svc", share: 1, faults: "pass" }] });
    bootAudit.contract.push({
      id: "cmd-svc-start",
      kind: "start",
      component: "svc",
      cwd: ".",
      command: "node src/server.mjs",
      source: "package.json scripts.start",
      reason: "start service",
      timeoutSec: 60,
    });
    bootAudit.evidence.push({
      id: "ev-901",
      checkId: "service.boot_smoke",
      condition: "service.boot_smoke",
      component: "svc",
      strength: "clean_replay",
      where: "disposable_vm",
      result: "pass",
      summary: "booted offline, passed readiness probe (HTTP 200 from http://127.0.0.1:3000/healthz), verified E2E smoke, and tore down with zero orphans",
      at: bootAudit.createdAt,
    });
    bootAudit.signals = [
      { id: "drive_app", label: "A scripted way to drive the app", found: false, detail: "none", undriven: [{ id: "svc", surface: "a `start` script" }] },
    ];
    const bootRendered = renderVerifySkill(bootAudit, rubric);
    assert.match(bootRendered.text, /```bash\nnode src\/server\.mjs\n```/);
    assert.doesNotMatch(bootRendered.text, /No app-driving smoke command passed/);
    assert.equal(hasConcreteDriveSection(bootRendered.text), true);

    // Regression: absolute --out path in writeFiles writes directly to the absolute target, not <repo>/<abs>
    const outRoot = mkdtempSync(join(tmpdir(), "ar-032-absout-"));
    const repoDir = join(outRoot, "repo");
    const absTarget = join(outRoot, "external", "SKILL.md");
    mkdirSync(repoDir, { recursive: true });
    try {
      writeFiles(repoDir, { [absTarget]: bootRendered.text }, true);
      assert.equal(existsSync(absTarget), true, "expected file at absolute --out path");
      assert.equal(readFileSync(absTarget, "utf8"), bootRendered.text);
      assert.equal(existsSync(join(repoDir, absTarget.replace(/^\/+/, ""))), false, "must not nest absolute path under repo root");
    } finally {
      rmSync(outRoot, { recursive: true, force: true });
    }
  });

  test("drive_app undriven copy and commandConfigNote report 0.3.2 options and policy.json source path", () => {
    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "web", scripts: { test: "node --test", dev: "vite" } }),
      "package-lock.json": "{}",
      "src/app.js": "export const x = 1;\n",
    });
    try {
      const profile = buildProfile(repo, repo, rubric);
      const undrivenSig = scoreDriveApp(repo, profile, discoverContract(profile, repo, rubric, [])).signal;
      assert.equal(undrivenSig.found, false);
      assert.match(undrivenSig.detail, /unified driver CLI.*policy driveCommand.*control-ui\/control-cli/);

      const audit = makeAudit({ components: [{ id: "web", share: 1, faults: "pass" }] });
      audit.signals = [undrivenSig];
      audit.commandConfig = {
        source: ".agent-readiness/policy.json",
        digest: "abc123",
        entries: [{ component: "web", kind: "test", cmd: "npm run test:ci", cwd: ".", reason: "uses CI test entry point", by: "Maintainer", sourceFile: ".agent-readiness/policy.json" }],
        rejected: [],
        ignored: null,
      };
      const note = commandConfigNote(audit.commandConfig);
      assert.match(note, /^\.agent-readiness\/policy\.json in the audited commit named/);
      assert.doesNotMatch(note, /\.agent-readiness\/config\.json/);

      const legacyNote = commandConfigNote({
        digest: "def456",
        entries: [{ component: "web", kind: "test", cmd: "npm run test:ci", cwd: ".", reason: "legacy config entry", by: "Maintainer" }],
        rejected: [],
        ignored: null,
      });
      assert.match(legacyNote, /^\.agent-readiness\/config\.json in the audited commit named/);

      const rep = reportFor(audit);
      const driveGap = rep.details.engineeringGaps?.find((g) => g.kind === "drive_app");
      assert.ok(driveGap);
      assert.match(driveGap.action, /unified driver CLI.*driveCommand.*`control-ui`\/`control-cli`/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("0.3.2: suppression_hygiene signal, generated-code exclusion, matcher edge cases, and readiness diff", () => {
  test("suppression matcher ignores JSDoc prose, handles regex apostrophes, and catches Kotlin @Suppress and Python pyright/mypy ignores", () => {
    assert.equal(findInlineSuppressions('const msg = "// eslint-disable-next-line";', "src/a.ts").length, 0);
    assert.equal(findInlineSuppressions(" * eslint-disable-next-line should never be used here", "src/a.ts").length, 0);
    assert.equal(findInlineSuppressions("const q = /'/; // eslint-disable-line", "src/a.ts")[0]?.kind, "eslint-disable");
    assert.equal(findInlineSuppressions("const x = 1; // @ts-ignore", "src/a.ts")[0]?.kind, "@ts-ignore");
    assert.equal(findInlineSuppressions("x = foo()  # type: ignore[arg-type]", "src/a.py")[0]?.kind, "# type: ignore");
    assert.equal(findInlineSuppressions("x = 1  # pyright: ignore[reportUnknownVariableType]", "src/a.py")[0]?.kind, "# pyright: ignore");
    assert.equal(findInlineSuppressions("# mypy: ignore-errors", "src/a.py")[0]?.kind, "# mypy: ignore-errors");
    assert.equal(findInlineSuppressions('@Suppress("UNUSED")', "src/App.kt")[0]?.kind, "@Suppress");
    assert.equal(findInlineSuppressions('@file:Suppress("UNUSED")', "src/App.kt")[0]?.kind, "@Suppress");
    assert.equal(findInlineSuppressions("#[allow(dead_code)]", "src/lib.rs")[0]?.kind, "#[allow]");
    assert.equal(findInlineSuppressions("func f() {} //nolint:errcheck", "pkg/a.go")[0]?.kind, "//nolint");
    assert.equal(isGeneratedPath("__generated__/schema.ts"), true);
    assert.equal(isGeneratedPath("src/types.d.ts"), true);
    assert.equal(isGeneratedPath("proto/orders.pb.go"), true);
    assert.equal(isGeneratedPath("proto/orders_pb2.py"), true);
    assert.equal(isGeneratedPath("cmd/gen/main.go"), false, "hand-written gen/ source must not be skipped by path alone");
    assert.equal(isGeneratedPath("pkg/pb/helpers.go"), false, "hand-written pb/ source must not be skipped by path alone");
    assert.equal(hasGeneratedHeader("// Code generated by protoc-gen-go. DO NOT EDIT.\npackage pb\n"), true);
    assert.equal(hasGeneratedHeader("/* @generated */\n/* eslint-disable */\nexport const x = 1;\n"), true);
  });

  test("uses density-only threshold (no false high-density on large low-density repos) and excludes generated files", () => {
    // 30 suppressions across 30 files of 2,000 lines each = 60,000 lines = 0.5/1k lines -> MUST stay found: true
    const largeFiles: Record<string, string> = {
      "package.json": JSON.stringify({ name: "large-app", scripts: { test: "node --test" } }),
      "package-lock.json": "{}",
    };
    const fileList = ["package.json", "package-lock.json"];
    const filler = Array.from({ length: 1999 }, (_, i) => `export const v${i} = ${i};`).join("\n");
    for (let i = 0; i < 30; i++) {
      const rel = `src/mod${i}.ts`;
      largeFiles[rel] = `// eslint-disable-next-line no-console\n${filler}\n`;
      fileList.push(rel);
    }
    // Add generated files and .d.ts files carrying suppressions that MUST be excluded
    largeFiles["__generated__/graphql.ts"] = "/* eslint-disable */\n// @ts-nocheck\nexport const g = 1;\n";
    largeFiles["src/api.generated.ts"] = "// eslint-disable-next-line\nexport const a = 1;\n";
    largeFiles["src/types.d.ts"] = "// @ts-nocheck\nexport declare const t: number;\n";
    largeFiles["src/codegen.ts"] = "// @generated\n/* eslint-disable */\nexport const c = 1;\n";
    fileList.push("__generated__/graphql.ts", "src/api.generated.ts", "src/types.d.ts", "src/codegen.ts");

    const repo = gitRepo(largeFiles);
    try {
      const profile = buildProfile(repo, repo, rubric);
      const sig = suppressionHygieneSignal(repo, fileList, profile);
      assert.equal(sig.found, true, `0.5/1k lines must not be flagged high density: ${sig.detail}`);
      assert.match(sig.detail, /^30 inline lint\/type suppressions across 30 files \(0\.5\/1k lines; eslint-disable: 30\)$/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("readiness diff cancels same-kind edits on already-suppressed lines, parses git renames, and excludes generated files", () => {
    assert.equal(parseNumstatPath("src/{a.ts => b.ts}"), "src/b.ts");
    assert.equal(parseNumstatPath("old.ts => new.ts"), "new.ts");
    assert.equal(parseNumstatPath("{ => src}/app.ts"), "src/app.ts");

    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }),
      "package-lock.json": "{}",
      "src/app.ts": "export function run() {\n  foo(); // eslint-disable-line no-undef\n}\n",
      "test/app.test.ts": 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("add", () => assert.equal(1 + 1, 2));\n',
    });
    try {
      const baseSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();

      // 1. Editing code on a line that already carries a suppression must produce 0 net-new suppressions
      writeFileSync(join(repo, "src/app.ts"), "export function run() {\n  bar(); // eslint-disable-line no-undef\n}\n");
      const editedSha = commitAll(repo, "edit code on already-suppressed line");
      const wEdit = weakening(repo, baseSha, editedSha, ["ts"]);
      assert.equal(wEdit.newSuppressions.length, 0, `editing suppressed line false-positived: ${JSON.stringify(wEdit.newSuppressions)}`);

      // 2. Adding a suppression inside a @generated file must produce 0 net-new suppressions
      writeFileSync(join(repo, "src/auto.ts"), "// Code generated by tool. DO NOT EDIT.\n/* eslint-disable */\nexport const x = 1;\n");
      const genSha = commitAll(repo, "add generated file with eslint-disable");
      const wGen = weakening(repo, editedSha, genSha, ["ts"]);
      assert.equal(wGen.newSuppressions.length, 0);

      // 3. Renaming a product file while adding a net-new suppression must catch it
      const firstAudit = readiness(repo, ["audit", "--tier", "read-only"]);
      assert.equal(firstAudit.code, 0, firstAudit.out);
      execFileSync("git", ["mv", "src/app.ts", "src/app-renamed.ts"], { cwd: repo });
      writeFileSync(
        join(repo, "src/app-renamed.ts"),
        "export function run() {\n  bar(); // eslint-disable-line no-undef\n  // @ts-ignore\n  return (1 as any).x;\n}\n",
      );
      const renamedSha = commitAll(repo, "rename product file and add @ts-ignore");
      const wRen = weakening(repo, genSha, renamedSha, ["ts"]);
      assert.equal(wRen.newSuppressions.length, 1);
      assert.equal(wRen.newSuppressions[0].path, "src/app-renamed.ts");
      assert.equal(wRen.newSuppressions[0].kind, "@ts-ignore");
      assert.deepEqual(weakeningFlags(wRen), []);
      assert.match(suppressionWarnings(wRen)[0], /suppression regression: 1 new inline lint\/type suppression.*src\/app-renamed\.ts/);
      assert.match(weakeningText(wRen), /Warning: 1 new inline lint\/type suppression/);

      const secondAudit = readiness(repo, ["audit", "--tier", "read-only"]);
      assert.equal(secondAudit.code, 0, secondAudit.out);
      const diffRes = readiness(repo, ["diff"]);
      assert.equal(diffRes.code, 0, diffRes.out);
      assert.match(diffRes.out, /Warning: suppression regression: 1 new inline lint\/type suppression/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("0.3.2: instruction_context_budget deduplication, Cursor scoping, and frontmatter parsing", () => {
  test("dedupes symlinks/identical mirrors, excludes copilot-instructions, parses quoted alwaysApply, and excludes empty-field / frontmatter-less rules", async () => {
    const repo = gitRepo({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }),
      "package-lock.json": "{}",
      "src/index.js": "export const ok = true;\n",
      "AGENTS.md": "word ".repeat(1100),
      ".github/copilot-instructions.md": "copilot ".repeat(1500),
      ".cursor/rules/quoted-true.mdc": '---\ndescription: Global\nalwaysApply: "true"\n---\n\n' + "rule ".repeat(200),
      ".cursor/rules/empty-fields.mdc": "---\nglobs:\ndescription:\n---\n\n" + "empty ".repeat(1000),
      ".cursor/rules/no-fm.md": "plain ".repeat(1000),
    });
    // Symlink CLAUDE.md -> AGENTS.md so double-counting would exceed 2,000 words if un-deduped
    symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"));
    try {
      const files = [
        "package.json",
        "package-lock.json",
        "src/index.js",
        "AGENTS.md",
        "CLAUDE.md",
        ".github/copilot-instructions.md",
        ".cursor/rules/quoted-true.mdc",
        ".cursor/rules/empty-fields.mdc",
        ".cursor/rules/no-fm.md",
      ];
      const sig = instructionContextBudgetSignal(repo, files);
      assert.equal(sig.found, true, `deduped Cursor budget should be 1300 words, not over budget: ${sig.detail}`);
      assert.match(sig.detail, /^1300 always-loaded words across 2 files/);
      assert.match(sig.detail, /1 duplicate\/symlinked file deduplicated/);
      assert.match(sig.detail, /2 scoped\/conditional rule files excluded/);

      // Push over 2,000 words via an always-applied .cursor/rules/ file and verify bloat signal + Layer 0 warning
      writeFileSync(join(repo, ".cursor/rules/quoted-true.mdc"), '---\ndescription: Global\nalwaysApply: "true"\n---\n\n' + "rule ".repeat(1200));
      const bloated = instructionContextBudgetSignal(repo, files);
      assert.equal(bloated.found, false);
      assert.match(bloated.detail, /^2300 always-loaded words across 2 files \(over 2000-word budget/);

      const checkRes = await runCheck({ repo, layer: "0", budgetSec: 30 });
      assert.ok(checkRes.findings.some((f) => f.id === "signal.instruction_context_budget"));
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }

    // Singular "1 word" formatting, @AGENTS.md single-line import pointer dedupe, and inline YAML comment on alwaysApply
    const ptrRepo = gitRepo({
      "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }),
      "package-lock.json": "{}",
      "AGENTS.md": "Verify.\n",
      "CLAUDE.md": "@AGENTS.md\n",
      ".cursor/rules/commented.mdc": "---\ndescription: Global\nalwaysApply: true # always loaded\n---\n\nAlways.\n",
    });
    try {
      const sig = instructionContextBudgetSignal(ptrRepo, ["AGENTS.md", "CLAUDE.md", ".cursor/rules/commented.mdc"]);
      assert.equal(sig.found, true);
      assert.match(sig.detail, /^2 always-loaded words across 2 files \(AGENTS\.md: 1 word, 1 always-applied \.cursor\/rules\/ file: 1 word; 1 duplicate\/symlinked file deduplicated\)$/);
    } finally {
      rmSync(ptrRepo, { recursive: true, force: true });
    }
  });
});

describe("0.3.2: L4 review-capacity roadmap pointer", () => {
  test("triggers on any !reviewCapacity.met (including stale open PR share), gates on proven Level 3+, and closes on recovery", () => {
    const staleAudit = makeAudit({
      rubric: "2027-01",
      components: [{ id: "app", share: 1, faults: "pass" }],
    });
    staleAudit.level4Outcomes = {
      app: {
        verdict: "not_met",
        teamTargetsApplyToLevel: 4,
        agent: { opened: 25, merged: 18 },
        control: { opened: 25, merged: 22 },
        reviewCapacity: {
          met: false,
          staleOpenRate: 0.2,
          maxStaleOpenRate: 0.15,
          reasons: ["stale open PR share (20%, 10 of 50) exceeds 15%"],
        },
        reasons: ["stale open PR share (20%, 10 of 50) exceeds 15%"],
      },
    };

    // Stale-open-PR failure is no longer dropped by regex filtering
    assert.match(trippedReviewCapacityDetail(staleAudit) ?? "", /stale open PR share/);

    // Does NOT emit Level 4 review_capacity step while component is only at Level 2
    const comps = staleAudit.profile!.components;
    const states = new Map(comps.map((c) => [c.id, componentStates(staleAudit, rubric, c.id)]));
    const active = activeComponents(rubric, comps, []);
    const atL2 = updateRoadmap(null, { audit: staleAudit, rubric, components: comps, states, active, outcomes: null, computedLevels: new Map<string, Level>([["app", 2]]) });
    assert.equal(atL2.roadmap.items.some((i) => i.id === "review_capacity:repo"), false);

    // Emits Level 4 rollout item once component is at proven Level 3+
    const atL3 = updateRoadmap(null, { audit: staleAudit, rubric, components: comps, states, active, outcomes: null, computedLevels: new Map<string, Level>([["app", 3]]) });
    const item = atL3.roadmap.items.find((i) => i.id === "review_capacity:repo");
    assert.ok(item, "expected review_capacity:repo roadmap step at Level 3+");
    assert.equal(item.kind, "rollout");
    assert.equal(item.template, "review_capacity");
    assert.match(item.why, /stale open PR share/);
    assert.match(item.unlocks, /walkthrough-artifacts.*control-ui.*control-cli/);
    assert.deepEqual(validateAgainst("roadmap", atL3.roadmap), []);

    // Recovery closes the roadmap step cleanly
    const recoveredAudit = makeAudit({
      id: "aud-2026-12-01-abc1234-0002",
      rubric: "2027-01",
      components: [{ id: "app", share: 1, faults: "pass" }],
    });
    recoveredAudit.level4Outcomes = {
      app: {
        verdict: "met",
        teamTargetsApplyToLevel: 4,
        agent: { opened: 25, merged: 23 },
        control: { opened: 25, merged: 23 },
        reviewCapacity: { met: true, latencyRatio: 1.1, maxLatencyRatio: 1.5, backlogRatio: 1.1, maxBacklogRatio: 1.5, reasons: [] },
        reasons: [],
      },
    };
    // Dropping below Level 3 must keep an already-open review_capacity step open ("later"), not falsely mark it "done"
    const droppedToL2 = updateRoadmap(atL3.roadmap, {
      audit: recoveredAudit,
      rubric,
      components: recoveredAudit.profile!.components,
      states: new Map(recoveredAudit.profile!.components.map((c) => [c.id, componentStates(recoveredAudit, rubric, c.id)])),
      active: activeComponents(rubric, recoveredAudit.profile!.components, []),
      outcomes: null,
      computedLevels: new Map<string, Level>([["app", 2]]),
    });
    assert.equal(droppedToL2.roadmap.items.find((i) => i.id === "review_capacity:repo")?.status, "later");

    const r2 = updateRoadmap(atL3.roadmap, {
      audit: recoveredAudit,
      rubric,
      components: recoveredAudit.profile!.components,
      states: new Map(recoveredAudit.profile!.components.map((c) => [c.id, componentStates(recoveredAudit, rubric, c.id)])),
      active: activeComponents(rubric, recoveredAudit.profile!.components, []),
      outcomes: null,
      computedLevels: new Map<string, Level>([["app", 3]]),
    });
    assert.equal(r2.roadmap.items.find((i) => i.id === "review_capacity:repo")?.status, "done");

    // Suppress unused helper warnings when validating report schema
    const rep = reportFor(recoveredAudit);
    assert.deepEqual(validateAgainst("report", rep), []);
    assert.match(renderMarkdown(rep, rubric), /Agent readiness:/);
  });
});
