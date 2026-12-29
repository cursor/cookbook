import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ContainerSession, HOME_DIR, SETUP_HOME, detectRuntime, homeCommand, hostUser, imageUserArgs } from "../skill/agent-readiness/scripts/lib/container.ts";
import { containerImage, discoverContract, requiredPython } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose, permissionLimit } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { lockedEngineGap, olderThanRange } from "../skill/agent-readiness/scripts/lib/languages/node.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { NESTED_RUNTIME_UNAVAILABLE, environmentLimit } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { SUPPORTED_SERVICES, composeServices, renderEnvFiles, serviceKey } from "../skill/agent-readiness/scripts/lib/skill.ts";
import type { ContractCommand } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit } from "./helpers.ts";
import { materialize, readiness } from "../support/tools/fixture.ts";

const rubric = loadRubric("2026-11-alpha");
const cmd = (kind: ContractCommand["kind"]): ContractCommand => ({ id: `cmd-app-${kind}`, kind, component: "app", cwd: ".", command: "x", source: "readiness", reason: "x", timeoutSec: 600 });
const audit = { where: "container" as const, image: "node:22-bookworm", imageSource: "audit" as const };
const repoImage = { ...audit, imageSource: "repo" as const };

function tree(files: Record<string, string>): string {
  const dir = join(mkdtempSync(join(tmpdir(), "readiness-env-")), "repo");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

// Output from real-repo runs (Cleo and the FastAPI template).
const POETRY_VERBOSE = `  | All attempts to connect to pypi.org failed.
  |
  | Probable Causes:
  |  - the server is not responding to requests at the moment
  | Exception:
  |     | ("Connection broken: PermissionError(13, 'Permission denied')", PermissionError(13, 'Permission denied'))`;
const NPM_ROOT_CACHE = `npm error code EEXIST
npm error Your cache folder contains root-owned files, due to a bug in
npm error previous versions of npm which has since been addressed.
npm error To permanently fix this problem, please run:
npm error   sudo chown -R 501:20 "/tmp/home/.npm"`;
const NPM_EACCES = `npm error code EACCES
npm error syscall mkdir
npm error path /tmp/home/.npm/_cacache/index-v5/3c
npm error errno -13`;
const PIP_MISMATCH = "ERROR: Package 'app' requires a different Python: 3.11.2 not in '<4.0,>=3.14'";
const PLAYWRIGHT = `Error: browserType.launch: Executable doesn't exist at /tmp/home/.cache/ms-playwright/chromium_headless_shell-1187/chrome-linux/headless_shell
╔════════════════════════════════════════════════════════════╗
║ Looks like Playwright was just installed or updated.       ║
║ Please run the following command to download new browsers: ║
║     npx playwright install                                 ║
╚════════════════════════════════════════════════════════════╝`;

describe("a home or cache directory the audit's user can't write is this machine's limit", () => {
  test("Poetry's PermissionError, npm's root-owned cache and EACCES on a cache path are permission, not network or unknown", () => {
    assert.deepEqual(diagnose(POETRY_VERBOSE, false, "install"), { cause: "permission", detail: "a permission error on a cache or home directory, which the tool reported as a failed connection" });
    assert.deepEqual(diagnose(NPM_ROOT_CACHE, false, "build"), { cause: "permission", detail: "the npm cache in the home directory belongs to another user" });
    assert.deepEqual(diagnose(NPM_EACCES, false, "install"), { cause: "permission", detail: "the audit's user can't write /tmp/home/.npm/_cacache/index-v5/3c, a home or cache directory" });
    assert.equal(diagnose("PermissionError: [Errno 13] Permission denied: '/tmp/home/.cache/pypoetry/virtualenvs'", false, "install").cause, "permission");
    for (const kind of ["install", "build", "test"] as const) assert.equal(environmentLimit(repoImage, cmd(kind), diagnose(NPM_ROOT_CACHE, false, kind), []), "the npm cache in the home directory belongs to another user on this machine", `${kind} is blocked, even in the repo's own image`);
  });

  test("a permission error on the repo's own files is still the repo's, and Poetry's bare connection failure is network", () => {
    assert.notEqual(diagnose("Error: EACCES: permission denied, open '/work/src/config.json'", false, "test").cause, "permission");
    assert.deepEqual(diagnose("  | All attempts to connect to pypi.org failed.", false, "install"), { cause: "network", detail: "a network connection failed" });
  });

  test("the audit's own setup gets its own HOME, and the shared one goes back to the ordinary user", () => {
    const args = imageUserArgs("c", "npm install -g bun@1");
    assert.deepEqual(args.slice(0, 4), ["exec", "-e", `HOME=${SETUP_HOME}`, "c"]);
    assert.notEqual(SETUP_HOME, HOME_DIR);
    assert.equal(homeCommand("501:20"), `mkdir -p ${HOME_DIR} && chmod 1777 ${HOME_DIR} && find ${HOME_DIR} -xdev -uid 0 -exec chown -h 501:20 {} + 2>/dev/null; true`);
    assert.equal(homeCommand(null), `mkdir -p ${HOME_DIR} && chmod 1777 ${HOME_DIR}`);
  });

  test("Poetry installs verbosely, so a failed download says why", () => {
    const dir = tree({ "pyproject.toml": "[tool.poetry]\nname = \"cleo\"\n", "poetry.lock": "# This file is automatically @generated by Poetry 2.2.1 and should not be changed by hand.\n", "cleo/__init__.py": "" });
    const contract = discoverContract(buildProfile(dir, dir, rubric), dir, rubric, []);
    assert.equal(contract.find((c) => c.id === "cmd-repo-install")?.command, "POETRY_VIRTUALENVS_IN_PROJECT=true poetry sync --no-interaction -v");
  });
});

describe("a Python or Playwright the image doesn't have is blocked, not a repo failure", () => {
  test("requires-python the image can't satisfy is a missing tool, blocked in the audit's image", () => {
    const d = diagnose(PIP_MISMATCH, false, "install");
    assert.deepEqual(d, { cause: "missing_tool", detail: "Python <4.0,>=3.14 is not installed" });
    assert.equal(environmentLimit(audit, cmd("install"), d, []), "Python <4.0,>=3.14 is not installed in the audit's image (node:22-bookworm)");
    assert.equal(environmentLimit(repoImage, cmd("install"), d, []), undefined, "the repo's own image is the repo's to fix");
    assert.equal(diagnose("error: No interpreter found for Python >=3.14 in virtual environments, managed installations, or search path", false, "install").detail, "Python >=3.14 is not installed");
    assert.equal(diagnose("The currently activated Python version 3.12.3 is not supported by the project (>=3.14).", false, "install").detail, "Python >=3.14 is not installed");
  });

  test("the audit picks a Python image new enough for requires-python", () => {
    const uv = tree({ "pyproject.toml": "[project]\nname = \"app\"\nrequires-python = \">=3.14,<4.0\"\n", "uv.lock": "", "app/main.py": "" });
    assert.equal(requiredPython(uv), "3.14");
    assert.equal(containerImage(buildProfile(uv, uv, rubric), uv), "ghcr.io/astral-sh/uv:python3.14-trixie-slim");
    const poetry = tree({ "pyproject.toml": "[tool.poetry]\nname = \"app\"\n\n[tool.poetry.dependencies]\npython = \"^3.13\"\n", "poetry.lock": "", "app/main.py": "" });
    assert.equal(containerImage(buildProfile(poetry, poetry, rubric), poetry), "python:3.13-slim");
    const old = tree({ "pyproject.toml": "[project]\nname = \"app\"\nrequires-python = \">=3.9\"\n", "requirements.txt": "", "app/main.py": "" });
    assert.equal(containerImage(buildProfile(old, old, rubric), old), "python:3.12-slim", "an older floor keeps the default");
    const pinned = tree({ "pyproject.toml": "[project]\nname = \"app\"\nrequires-python = \">=3.14\"\n", ".python-version": "3.13\n", "uv.lock": "", "app/main.py": "" });
    assert.equal(containerImage(buildProfile(pinned, pinned, rubric), pinned), "ghcr.io/astral-sh/uv:python3.13-trixie-slim", ".python-version wins");
  });

  test("Playwright's missing browsers are a missing tool, blocked in the audit's image", () => {
    const d = diagnose(PLAYWRIGHT, false, "test");
    assert.deepEqual(d, { cause: "missing_tool", detail: "Playwright's browsers are not installed" });
    assert.equal(environmentLimit(audit, cmd("test"), d, []), "Playwright's browsers are not installed in the audit's image (node:22-bookworm)");
  });
});

// zustand and umami on a Cursor VM or a GitHub runner with Node 22.14: green upstream and in a
// container, a false Level 0 in host mode.
describe("host mode on a Node or corepack older than the repo's dependencies is blocked, not a repo failure", () => {
  const vm = { where: "disposable_vm" as const, image: null, imageSource: null };

  test("an engines range is too old only below every alternative's floor", () => {
    assert.equal(olderThanRange("v22.14.0", ">=22.19.0"), true);
    assert.equal(olderThanRange("v22.14.0", "^22.22.2 || ^24.15.0 || >=26.0.0"), true);
    assert.equal(olderThanRange("v22.23.4", "^22.22.2 || ^24.15.0 || >=26.0.0"), false);
    assert.equal(olderThanRange("v22.14.0", "^20.19.0 || >=22.12.0"), false);
    assert.equal(olderThanRange("v22.14.0", ">=10 <16"), false, "a stale upper bound is never a gap");
    assert.equal(olderThanRange("v22.14.0", "*"), false);
  });

  test("the nearest pnpm or npm lockfile names the locked package the machine's Node is too old for", () => {
    const pnpm = tree({ "pnpm-lock.yaml": "lockfileVersion: '9.0'\n\npackages:\n\n  jsdom@31.0.0:\n    resolution: {integrity: sha512-x}\n    engines: {node: '^22.22.2 || ^24.15.0 || >=26.0.0'}\n\n  '@types/node@25.9.9':\n    resolution: {integrity: sha512-y}\n", "packages/app/package.json": "{}" });
    assert.deepEqual(lockedEngineGap(pnpm, "packages/app", "v22.14.0"), { pkg: "jsdom 31.0.0", range: "^22.22.2 || ^24.15.0 || >=26.0.0" });
    assert.equal(lockedEngineGap(pnpm, ".", "v24.15.0"), null);
    const npm = materialize("host-node-too-old");
    assert.deepEqual(lockedEngineGap(npm, ".", "v22.14.0"), { pkg: "vendor/fetch-compat 8.0.0", range: ">=99.0.0" });
    assert.equal(lockedEngineGap(materialize("healthy-node"), ".", "v22.14.0"), null);
  });

  test("in host mode, tests that fail on a Node older than a locked dependency allows are blocked on this machine, and the audit gives no Level 0", () => {
    const repo = materialize("host-node-too-old");
    const r = readiness(repo, ["audit", "--tier", "local-exec"], { SA_READINESS_EVAL_SEED: "fixture-seed", SA_READINESS_RUNTIME: "none", SA_READINESS_ALLOW_HOST: "1" });
    assert.equal(r.code, 0, r.out.slice(-3000));
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness", "latest", "report.json"), "utf8"));
    const audit = JSON.parse(readFileSync(join(repo, report.audit.storedAt, "audit.json"), "utf8"));
    const test = (audit.evidence as { kind?: string; result: string; blocked?: string; supersededBy?: string }[]).find((e) => e.kind === "test" && !e.supersededBy)!;
    assert.equal(test.result, "fail");
    assert.match(test.blocked ?? "", new RegExp(`^Node >=99\\.0\\.0, which the locked vendor/fetch-compat 8\\.0\\.0 needs, is not installed; Node ${process.version.replace(/\./g, "\\.")} is on this machine$`));
    assert.equal(report.components.included.find((c: { id: string }) => c.id === "host-node-too-old").unproven, true, report.executive.heading);
    assert.match(report.executive.heading, /^Unproven on this machine/);
  });

  test("a corepack that can't start the package manager it fetched is a missing tool, blocked on this machine", () => {
    const out = "! The local project doesn't define a 'packageManager' field. Corepack will now add one referencing pnpm@12.23.0+sha512.02da.\n\nnode:internal/modules/cjs/loader:1228\n  throw err;\n  ^\n\nError: Cannot find module '/tmp/readiness-home-xZ6CBv/cache/corepack/v1/pnpm/12.23.0/bin/pnpm.cjs'\n    at Function._resolveFilename (node:internal/modules/cjs/loader:1225:15)\n  code: 'MODULE_NOT_FOUND',\n";
    const d = diagnose(out, false, "install");
    assert.deepEqual(d, { cause: "missing_tool", detail: "a corepack that can run pnpm 12.23.0 is not installed" });
    assert.equal(environmentLimit(vm, cmd("install"), d, []), "a corepack that can run pnpm 12.23.0 is not installed on this machine");
  });

  test("Testcontainers missing-Docker test failure attributes as blocked (nested_runtime_unavailable)", () => {
    const out = "java.lang.IllegalStateException: Could not find a valid Docker environment. Please see logs and check configuration";
    const d = diagnose(out, false, "test");
    const blocked = environmentLimit(audit, cmd("test"), d, [], "x64", { output: out });
    assert.ok(blocked?.startsWith(NESTED_RUNTIME_UNAVAILABLE), blocked);
  });

  test("draft-env expands supported services beyond Postgres/Redis to MySQL, MongoDB, Kafka, MinIO, Mailpit, WireMock, and Prism", () => {
    for (const key of ["postgres", "redis", "mysql", "mongodb", "kafka", "minio", "mailpit", "wiremock", "prism"]) {
      assert.ok(SUPPORTED_SERVICES.includes(key), key);
    }
    assert.equal(serviceKey("redpandadata/redpanda"), "kafka");
    assert.equal(serviceKey("axllent/mailpit"), "mailpit");
    assert.equal(serviceKey("mailhog/mailhog"), null);
    assert.equal(serviceKey("wiremock/wiremock"), "wiremock");
    assert.equal(serviceKey("stoplight/prism"), "prism");

    const dir = tree({
      ".agent-readiness/compose.test.yml": [
        "services:",
        "  mysql:",
        "    image: mysql:8.4",
        "  mongo:",
        "    image: mongo:7",
        "  broker:",
        "    image: redpandadata/redpanda:v24.2.10",
        "  s3:",
        "    image: minio/minio:latest",
        "  mail:",
        "    image: axllent/mailpit:v1.21",
        "  stubs:",
        "    image: wiremock/wiremock:3.9.2",
        "  mock:",
        "    image: stoplight/prism:5.11.0",
      ].join("\n"),
    });
    const found = composeServices(dir);
    assert.equal(found?.file, ".agent-readiness/compose.test.yml");
    assert.deepEqual(found?.services, ["mysql", "mongodb", "kafka", "minio", "mailpit", "wiremock", "prism"]);

    const rendered = renderEnvFiles(makeAudit({ components: [{ id: "api", share: 1 }] }), ["mysql", "mongodb", "kafka", "minio", "mailpit", "wiremock", "prism"], { dockerfile: true });
    assert.match(rendered.files["scripts/agent-start.sh"], /mysqladmin/);
    assert.match(rendered.files["scripts/agent-start.sh"], /mongod/);
    assert.match(rendered.files["scripts/agent-start.sh"], /redpanda/);
    assert.match(rendered.files["scripts/agent-start.sh"], /minio/);
    assert.match(rendered.files["scripts/agent-start.sh"], /mailpit/);
    assert.match(rendered.files["scripts/agent-start.sh"], /wiremock/);
    assert.match(rendered.files["scripts/agent-start.sh"], /prism/);
  });
});

const runtime = detectRuntime("auto");
const user = hostUser();

describe("permissionLimit under C.UTF-8 curly quotes", () => {
  test("recognizes GNU coreutils curly quotes and backticks around home and cache paths", () => {
    const samples = [
      ["mkdir: cannot create directory \u2018/tmp/home/.npm/_cacache/x\u2019: Permission denied\n", "/tmp/home/.npm/_cacache/x"],
      ["mkdir: cannot create directory \u201c/home/readiness/.cache/pip\u201d: Permission denied\n", "/home/readiness/.cache/pip"],
      ["mkdir: cannot create directory `/tmp/home/.local/share': Permission denied\n", "/tmp/home/.local/share"],
    ] as const;
    for (const [msg, expectedPath] of samples) {
      const detail = permissionLimit(msg);
      assert.ok(detail && detail.includes(expectedPath), `${msg} -> ${detail}`);
      assert.equal(diagnose(msg, false, "build").cause, "permission");
    }
  });
});

describe("in a container, setup as root leaves the shared home writable", { skip: !runtime ? "no container runtime" : !user ? "running as root, so commands run as the image's user" : false }, () => {
  test("caches a root setup step writes don't block the ordinary user", { timeout: 120000 }, async () => {
    const work = mkdtempSync(join(tmpdir(), "readiness-env-work-"));
    const session = new ContainerSession(runtime!, `readiness-env-test-${process.pid}`, "node:22-bookworm-slim", work, [], user);
    assert.ok(session.start().ok, "container starts");
    try {
      const setup = session.asImageUser('mkdir -p "$HOME/.npm/_cacache" "$HOME/.cache/pip" && echo "$HOME"');
      assert.equal(setup.output.trim(), SETUP_HOME, "setup writes its caches outside the shared home");
      // Docker Desktop runs exec with umask 022, so caches root writes are closed to other users.
      session.asImageUser(`umask 022 && mkdir -p ${HOME_DIR}/.npm/_cacache ${HOME_DIR}/.cache/pip`);
      const before = await session.exec('mkdir -p "$HOME/.npm/_cacache/x"', ".", 60);
      assert.notEqual(before.exitCode, 0, "a root-owned cache shuts the ordinary user out");
      assert.equal(diagnose(before.output, false, "build").cause, "permission");
      session.reclaimHome();
      const out = await session.exec('mkdir -p "$HOME/.npm/_cacache/x" "$HOME/.cache/pypoetry" && npm cache verify >/dev/null && echo ok', ".", 60);
      assert.equal(out.exitCode, 0, out.output);
      assert.match(out.output, /ok/);
    } finally {
      session.stop();
    }
  });

  test("a test that commits gets the audit's git identity, and one that sets its own keeps it", { timeout: 120000 }, async () => {
    const work = mkdtempSync(join(tmpdir(), "readiness-env-git-"));
    const session = new ContainerSession(runtime!, `readiness-env-git-${process.pid}`, "node:22-bookworm", work, [], user);
    assert.ok(session.start().ok, "container starts");
    try {
      const fallback = await session.exec("cd \"$(mktemp -d)\" && git init -q && git commit -q --allow-empty -m x && git log -1 --format='%an <%ae>'", ".", 60);
      assert.equal(fallback.output.trim(), "Agent Readiness <readiness@audit.invalid>", fallback.output);
      const own = await session.exec("cd \"$(mktemp -d)\" && git init -q && git config user.name 'Test User' && git config user.email test@example.com && git commit -q --allow-empty -m x && git log -1 --format='%an <%ae>'", ".", 60);
      assert.equal(own.output.trim(), "Test User <test@example.com>", own.output);
    } finally {
      session.stop();
    }
  });
});
