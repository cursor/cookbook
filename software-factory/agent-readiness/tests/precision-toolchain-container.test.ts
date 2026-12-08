import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { applySelectiveRepoWideAttribution, attributeRepoWideFailure, namedComponentsInOutput } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { CONTAINER_LOCALE, FALLBACK_LOCALE, HOME_DIR, containerLocaleEnv, freshOfflineStartArgs, localeProbeCommand, parseLocaleProbe, startArgs } from "../skill/agent-readiness/scripts/lib/container.ts";
import { addEvidence } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import { guardDecision } from "../skill/agent-readiness/scripts/lib/guard.ts";
import { dotnet, sdkFor } from "../skill/agent-readiness/scripts/lib/languages/dotnet.ts";
import { go, goImage } from "../skill/agent-readiness/scripts/lib/languages/go.ts";
import { jdkFor, jvm } from "../skill/agent-readiness/scripts/lib/languages/jvm.ts";
import { node } from "../skill/agent-readiness/scripts/lib/languages/node.ts";
import { php } from "../skill/agent-readiness/scripts/lib/languages/php.ts";
import { python } from "../skill/agent-readiness/scripts/lib/languages/python.ts";
import { ruby, rubyImage } from "../skill/agent-readiness/scripts/lib/languages/ruby.ts";
import { rust, rustImage } from "../skill/agent-readiness/scripts/lib/languages/rust.ts";
import { parseMisePins, parseToolVersionsPins, parseVoltaPins, universalToolchainPin, universalToolchainPins } from "../skill/agent-readiness/scripts/lib/languages/toolchain-pins.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { REGISTRY_FILES_ENV, REGISTRY_MOUNT_DIR, formatRegistryFilesEnv, normalizedEnv, parseRegistryFileSpec, registryFileMounts, resolveRegistryFile } from "../skill/agent-readiness/scripts/lib/proofenv.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { applyUniversalToolchainPins } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { Audit, ContractCommand, Evidence } from "../skill/agent-readiness/scripts/lib/types.ts";
import { loadDraft, saveDraft } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { materialize, readiness } from "../support/tools/fixture.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric("2027-01");
const HOST = { SA_READINESS_ALLOW_HOST: "1" };

function tempTree(files: Record<string, string>, opts: { git?: boolean } = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "readiness-ptc-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  if (opts.git) {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "commit", "-q", "-m", "initial"], { cwd: dir });
  }
  return dir;
}

describe("selective repo-wide failure attribution", () => {
  const comps = [
    { id: "api", path: "services/api", name: "@acme/api" },
    { id: "web", path: "apps/web", name: "@acme/web" },
    { id: "worker", path: "services/worker", name: "@acme/worker" },
  ];

  test("accuses only the components named by failing file paths across languages", () => {
    assert.deepEqual(namedComponentsInOutput("FAIL services/api/src/routes.test.ts > returns 200\n", ".", comps), ["api"]);
    assert.deepEqual(namedComponentsInOutput("FAILED services/worker/tests/test_jobs.py::test_retry\n", ".", comps), ["worker"]);
    assert.deepEqual(namedComponentsInOutput("apps/web/src/App.tsx(12,5): error TS2322: Type 'string' is not assignable\n", ".", comps), ["web"]);
    assert.deepEqual(namedComponentsInOutput("services/api/cmd/main.go:42:9: undefined: missingVar\n", ".", comps), ["api"]);
    assert.deepEqual(namedComponentsInOutput("error[E0425]: cannot find value\n  --> services/worker/src/lib.rs:19:5\n", ".", comps), ["worker"]);
    assert.deepEqual(namedComponentsInOutput("[ERROR] /work/services/api/src/Main.java:[10,4] cannot find symbol\n", ".", comps), ["api"]);
    assert.deepEqual(namedComponentsInOutput("  /work/services/api/Handler.cs(22,10): error CS0103: The name 'x' does not exist\n", ".", comps), ["api"]);
    assert.deepEqual(namedComponentsInOutput("rspec ./apps/web/spec/home_spec.rb:14 # renders home\n", ".", comps), ["web"]);
    assert.deepEqual(namedComponentsInOutput("PHP Parse error: syntax error in /work/services/api/index.php on line 8\n", ".", comps), ["api"]);
  });

  test("accuses only named components for monorepo task runners, Cargo, Maven, Gradle, and Go packages", () => {
    assert.deepEqual(namedComponentsInOutput("@acme/api:test: command (/work/services/api) npm run test exited (1)\n", ".", comps), ["api"]);
    assert.deepEqual(namedComponentsInOutput("Failed: @acme/web#build\n", ".", comps), ["web"]);
    assert.deepEqual(namedComponentsInOutput("services/worker test: Failed\n", ".", comps), ["worker"]);
    assert.deepEqual(namedComponentsInOutput("error: could not compile `worker` (lib)\n", ".", comps), ["worker"]);
    assert.deepEqual(namedComponentsInOutput("[ERROR] Failed to execute goal org.apache.maven.plugins:maven-surefire-plugin:3.2.5:test on project api: There are test failures.\n", ".", comps), ["api"]);
    assert.deepEqual(namedComponentsInOutput("> Task :services:api:test FAILED\n", ".", comps), ["api"]);
    assert.deepEqual(namedComponentsInOutput("FAIL\tgithub.com/acme/mono/services/api/handler\t0.015s\n", ".", comps), ["api"]);
    assert.deepEqual(namedComponentsInOutput("FAIL services/api/a.test.ts\nFAIL apps/web/b.test.ts\n", ".", comps), ["api", "web"]);
  });

  test("refuses to pin (returns null) when failures fall outside assessed components or are unrecognized", () => {
    assert.equal(namedComponentsInOutput("FAIL shared/utils.test.ts > breaks\n", ".", comps), null);
    assert.equal(namedComponentsInOutput("FAIL services/api/a.test.ts\nFAIL unknown/pkg/b.test.ts\n", ".", comps), null);
    assert.equal(namedComponentsInOutput("error: could not compile `unknown-crate`\n", ".", comps), null);
    assert.equal(namedComponentsInOutput("generic non-zero exit without file names\n", ".", comps), null);
  });

  test("attributeRepoWideFailure and applySelectiveRepoWideAttribution respect repo-fault and K2 zero-pass rules", () => {
    const repoFail = attributeRepoWideFailure(
      {
        result: "fail",
        kind: "test",
        where: "container",
        summary: "test failed",
        outputTail: "FAIL services/api/src/index.test.ts > fails\nTests  1 failed | 9 passed (10)\n",
      },
      comps,
    );
    assert.equal(repoFail.attribution?.verdict, "repo");
    assert.deepEqual(repoFail.failedIn, ["api"]);

    const zeroPass = attributeRepoWideFailure(
      {
        result: "fail",
        kind: "test",
        where: "container",
        summary: "test failed",
        outputTail: "FAIL services/api/src/index.test.ts > fails\nTests  2 failed (2)\n",
      },
      comps,
    );
    assert.equal(zeroPass.attribution?.verdict, "repo");
    assert.equal(zeroPass.failedIn, null, "0 passing tests never promotes sibling components");

    const envBlocked = attributeRepoWideFailure(
      {
        result: "fail",
        kind: "test",
        where: "container",
        blocked: "no container runtime",
        summary: "blocked",
        outputTail: "FAIL services/api/src/index.test.ts > fails\nTests  1 failed | 9 passed (10)\n",
      },
      comps,
    );
    assert.equal(envBlocked.attribution?.verdict, "environment");
    assert.equal(envBlocked.failedIn, null);

    // End-to-end integration with score.ts componentStates: only accused component fails.
    const audit = makeAudit({ components: [{ id: "api", share: 0.5 }, { id: "web", share: 0.5 }], rubric: "2027-01" });
    audit.profile!.components[0].path = "services/api";
    audit.profile!.components[1].path = "apps/web";
    const cmd: ContractCommand = { id: "cmd-repo-build", kind: "build", component: "*", cwd: ".", command: "turbo run build", source: "package.json", reason: "build", timeoutSec: 600 };
    audit.contract = [audit.contract[0], cmd];
    audit.evidence = [
      { id: "ev-001", at: audit.createdAt, checkId: "bootstrap.cold_replay", condition: "clean.install", component: "*", kind: "install", contractId: "cmd-repo-install", strength: "clean_replay", where: "container", result: "pass", command: "npm ci", summary: "install passed" },
      {
        id: "ev-002",
        at: audit.createdAt,
        checkId: "bootstrap.cold_replay",
        condition: "clean.build",
        component: "*",
        kind: "build",
        contractId: "cmd-repo-build",
        strength: "clean_replay",
        where: "container",
        result: "fail",
        command: "turbo run build",
        cwd: ".",
        summary: "build failed",
        outputTail: "services/api/src/index.ts(10,3): error TS2304: Cannot find name 'foo'.\n",
        attribution: { verdict: "repo", basis: "faithful_run", detail: "TS2304", grounds: [{ kind: "faithful_run", place: "container", toolchain: "node", command: "manifest", signature: "compiler error" }] },
      },
    ];

    const updated = applySelectiveRepoWideAttribution(audit.evidence, audit.profile!.components);
    assert.equal(updated, 1);
    assert.deepEqual((audit.evidence[1] as Evidence).failedIn, ["api"]);
    assert.match(audit.evidence[1].summary, /every failure is in api/);
    assert.equal(componentStates(audit, rubric, "api")["clean.build"].state, "not_met");
    assert.equal(componentStates(audit, rubric, "web")["clean.build"].state, "met");
  });
});

describe("one cross-language toolchain pin rule", () => {
  test("parses mise.toml, .mise.toml, .tool-versions, and package.json volta cleanly", () => {
    const mise = parseMisePins(`
      # comment
      [env]
      NODE_ENV = "test"

      [tools]
      node = "22.14.0"
      python = { version = "3.12.7" }
      golang = ["1.24.0", "1.23"]
      "core:rust" = "1.95.0"
      java = "temurin-21.0.2"
      ruby = "latest"
      php = "system"
    `);
    assert.equal(mise.get("node"), "22.14.0");
    assert.equal(mise.get("python"), "3.12.7");
    assert.equal(mise.get("go"), "1.24.0");
    assert.equal(mise.get("rust"), "1.95.0");
    assert.equal(mise.get("java"), "temurin-21.0.2");
    assert.equal(mise.get("ruby"), undefined, "latest is not a concrete pin");
    assert.equal(mise.get("php"), undefined, "system is not a concrete pin");

    const tv = parseToolVersionsPins(`
      # asdf / mise tool-versions
      nodejs 20.19.0
      python 3.11.9
      dotnet-core 9.0.100
      pnpm 9.15.0
      bun system
    `);
    assert.equal(tv.get("node"), "20.19.0");
    assert.equal(tv.get("python"), "3.11.9");
    assert.equal(tv.get("dotnet"), "9.0.100");
    assert.equal(tv.get("pnpm"), "9.15.0");
    assert.equal(tv.get("bun"), undefined);

    const volta = parseVoltaPins({ volta: { node: "22.14.0", pnpm: "9.15.0", yarn: "4.5.0" } });
    assert.equal(volta.get("node"), "22.14.0");
    assert.equal(volta.get("pnpm"), "9.15.0");
    assert.equal(volta.get("yarn"), "4.5.0");
  });

  test("recognizes universal version managers across Go, Rust, JVM, .NET, PHP, Ruby, Node, and Python", () => {
    const dir = tempTree({
      "mise.toml": '[tools]\nnode = "20.19.0"\npnpm = "9.15.0"\npython = "3.11.9"\ngo = "1.24.0"\nrust = "1.95.0"\njava = "temurin-17.0.12"\nmaven = "3.9.9"\ndotnet = "9.0.300"\nphp = "8.4.14"\nruby = "3.3.6"\n',
      "services/go-svc/go.mod": "module example.com/svc\n",
      "services/rust-svc/Cargo.toml": '[package]\nname = "svc"\nversion = "0.1.0"\n',
      "services/jvm-svc/pom.xml": "<project><artifactId>svc</artifactId></project>\n",
      "services/net-svc/Svc.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
      "services/php-svc/composer.json": '{"name":"acme/svc"}\n',
      "services/rb-svc/Gemfile": 'source "https://rubygems.org"\n',
      "services/node-svc/package.json": JSON.stringify({ name: "node-svc" }),
      "services/py-svc/pyproject.toml": '[project]\nname = "py-svc"\n',
    });
    try {
      assert.deepEqual(go.replay!.pins(dir, "services/go-svc"), { found: ["mise.toml"], missing: [] });
      assert.equal(goImage(dir, "services/go-svc"), "golang:1.24-bookworm");

      assert.deepEqual(rust.replay!.pins(dir, "services/rust-svc"), { found: ["mise.toml"], missing: [] });
      assert.equal(rustImage(dir, "services/rust-svc"), "rust:1.95-bookworm");

      assert.deepEqual(jvm.replay!.pins(dir, "services/jvm-svc"), { found: ["mise.toml", "mise.toml"], missing: [] });
      assert.equal(jdkFor(dir, "services/jvm-svc"), 17);

      assert.deepEqual(dotnet.replay!.pins(dir, "services/net-svc"), { found: ["mise.toml"], missing: [] });
      assert.equal(sdkFor(dir, "services/net-svc"), 9);

      assert.deepEqual(php.replay!.pins(dir, "services/php-svc"), { found: ["mise.toml"], missing: [] });

      assert.deepEqual(ruby.replay!.pins(dir, "services/rb-svc"), { found: ["mise.toml"], missing: [] });
      assert.equal(rubyImage(dir, "services/rb-svc"), "ruby:3.3-bookworm");

      assert.equal(node.sharedRoot!.repoImage(dir, buildProfile(dir, dir, rubric), [{ id: "node-svc", path: "services/node-svc", language: "js", manifest: "services/node-svc/package.json", scripts: {}, changes: 1, changeShare: 1, assessed: true }]), "node:20-bookworm");
      assert.equal(python.sharedRoot!.ownImage(dir, { id: "py-svc", path: "services/py-svc", language: "py", manifest: "services/py-svc/pyproject.toml", scripts: {}, changes: 1, changeShare: 1, assessed: true, packageManager: "pip" }, "node:20-bookworm"), "python:3.11-slim");

      assert.ok(universalToolchainPins(dir, "services/go-svc").length >= 10);
      assert.equal(universalToolchainPin(dir, "services/go-svc", "go")?.file, "mise.toml");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("applyUniversalToolchainPins and readiness scan credit .mise.toml, .tool-versions, and volta for Node/Python", () => {
    const pyRepo = tempTree(
      {
        ".mise.toml": '[tools]\npython = "3.12.4"\n',
        "pyproject.toml": '[project]\nname = "demo"\n',
        "app.py": "def add(a, b):\n    return a + b\n",
      },
      { git: true },
    );
    const nodeVoltaRepo = tempTree(
      {
        "package.json": JSON.stringify({ name: "volta-app", scripts: { test: "node --test" }, volta: { node: "22.14.0", pnpm: "9.15.0" } }),
        "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
        "index.js": "export const x = 1;\n",
      },
      { git: true },
    );
    try {
      const pyProfile = buildProfile(pyRepo, pyRepo, rubric);
      assert.equal(pyProfile.toolchain.pinned, false);
      const pyResolved = applyUniversalToolchainPins(pyRepo, pyProfile);
      assert.equal(pyResolved.pinned, true);
      assert.deepEqual(pyResolved.files, [".mise.toml"]);
      assert.deepEqual(pyResolved.missing, []);

      assert.equal(readiness(pyRepo, ["init", "--tier", "read-only"]).code, 0);
      assert.equal(readiness(pyRepo, ["scan"]).code, 0);
      assert.equal(loadDraft(pyRepo).audit.profile?.toolchain.pinned, true);
      assert.deepEqual(loadDraft(pyRepo).audit.profile?.toolchain.files, [".mise.toml"]);

      const voltaProfile = buildProfile(nodeVoltaRepo, nodeVoltaRepo, rubric);
      const voltaResolved = applyUniversalToolchainPins(nodeVoltaRepo, voltaProfile);
      assert.equal(voltaResolved.pinned, true);
      assert.ok(voltaResolved.files.includes("package.json volta"));
      assert.deepEqual(voltaResolved.missing, []);
    } finally {
      rmSync(pyRepo, { recursive: true, force: true });
      rmSync(nodeVoltaRepo, { recursive: true, force: true });
    }
  });
});

describe("normalized container locale", () => {
  test("startArgs and freshOfflineStartArgs set LANG=C.UTF-8 and LC_ALL=C.UTF-8 by default with fallback support", () => {
    const args = startArgs("c-locale", "node:22-bookworm", "/work", null, {});
    assert.ok(args.includes(`LANG=${CONTAINER_LOCALE}`), args.join(" "));
    assert.ok(args.includes(`LC_ALL=${CONTAINER_LOCALE}`), args.join(" "));

    const offlineArgs = freshOfflineStartArgs("c-offline", "snap:latest", "/work", null);
    assert.ok(offlineArgs.includes(`LANG=${CONTAINER_LOCALE}`), offlineArgs.join(" "));
    assert.ok(offlineArgs.includes(`LC_ALL=${CONTAINER_LOCALE}`), offlineArgs.join(" "));

    const fallbackArgs = freshOfflineStartArgs("c-fallback", "snap:latest", "/work", null, undefined, FALLBACK_LOCALE);
    assert.ok(fallbackArgs.includes(`LANG=${FALLBACK_LOCALE}`), fallbackArgs.join(" "));
    assert.ok(fallbackArgs.includes(`LC_ALL=${FALLBACK_LOCALE}`), fallbackArgs.join(" "));
    assert.deepEqual(containerLocaleEnv(FALLBACK_LOCALE), { LANG: "C", LC_ALL: "C" });
  });

  test("localeProbeCommand and parseLocaleProbe detect C.UTF-8 cleanly and fall back to C when unavailable", () => {
    assert.equal(parseLocaleProbe(true, "C.UTF-8\n"), "C.UTF-8");
    assert.equal(parseLocaleProbe(true, "C\n"), "C");
    assert.equal(parseLocaleProbe(false, "C.UTF-8\n"), "C");
    assert.equal(parseLocaleProbe(true, ""), "C");

    const r = spawnSync("bash", ["-c", localeProbeCommand()], { encoding: "utf8", timeout: 10000 });
    assert.equal(r.status, 0, r.stderr);
    const detected = parseLocaleProbe(r.status === 0, r.stdout);
    assert.ok(detected === "C.UTF-8" || detected === "C", `unexpected locale: ${detected}`);
  });
});

describe("private dependencies --registry-file and readiness rerun", () => {
  test("resolveRegistryFile maps common registry configs to read-only container mounts and env vars", () => {
    const dir = tempTree({
      ".npmrc": "//registry.internal/:_authToken=secret-token-value\n",
      ".yarnrc.yml": "npmAuthToken: secret\n",
      "pip.conf": "[global]\nindex-url = https://pypi.internal/simple\n",
      "uv.toml": 'index-url = "https://pypi.internal/simple"\n',
      ".netrc": "machine github.com login token password secret\n",
      "settings.xml": "<settings/>\n",
      "gradle.properties": "repoUser=ci\n",
      "NuGet.Config": "<configuration/>\n",
      ".cargo/credentials.toml": '[registry]\ntoken = "secret"\n',
      "auth.json": '{"http-basic":{}}\n',
      ".gemrc": "---\n:sources:\n",
      "custom-registry.cfg": "key=val\n",
    });
    try {
      const npmrc = resolveRegistryFile(join(dir, ".npmrc"), { homeDir: HOME_DIR });
      assert.equal(npmrc.kind, "npmrc");
      assert.equal(npmrc.containerPath, `${HOME_DIR}/.npmrc`);
      assert.equal(npmrc.env?.NPM_CONFIG_USERCONFIG, `${HOME_DIR}/.npmrc`);
      assert.equal(npmrc.env?.npm_config_userconfig, `${HOME_DIR}/.npmrc`);

      const pip = resolveRegistryFile(join(dir, "pip.conf"), { homeDir: HOME_DIR });
      assert.equal(pip.kind, "pip_conf");
      assert.equal(pip.containerPath, `${HOME_DIR}/.config/pip/pip.conf`);
      assert.equal(pip.env?.PIP_CONFIG_FILE, `${HOME_DIR}/.config/pip/pip.conf`);

      assert.equal(resolveRegistryFile(join(dir, "uv.toml"), { homeDir: HOME_DIR }).env?.UV_CONFIG_FILE, `${HOME_DIR}/.config/uv/uv.toml`);
      assert.equal(resolveRegistryFile(join(dir, ".netrc"), { homeDir: HOME_DIR }).containerPath, `${HOME_DIR}/.netrc`);
      assert.equal(resolveRegistryFile(join(dir, "settings.xml"), { homeDir: HOME_DIR }).containerPath, `${HOME_DIR}/.m2/settings.xml`);
      assert.equal(resolveRegistryFile(join(dir, "gradle.properties"), { homeDir: HOME_DIR }).containerPath, `${HOME_DIR}/.gradle/gradle.properties`);
      assert.equal(resolveRegistryFile(join(dir, "NuGet.Config"), { homeDir: HOME_DIR }).containerPath, `${HOME_DIR}/.nuget/NuGet/NuGet.Config`);
      assert.equal(resolveRegistryFile(join(dir, ".cargo/credentials.toml"), { homeDir: HOME_DIR }).containerPath, `${HOME_DIR}/.cargo/credentials.toml`);
      assert.equal(resolveRegistryFile(join(dir, "auth.json"), { homeDir: HOME_DIR }).containerPath, `${HOME_DIR}/.composer/auth.json`);
      assert.equal(resolveRegistryFile(join(dir, ".gemrc"), { homeDir: HOME_DIR }).containerPath, `${HOME_DIR}/.gemrc`);
      assert.equal(resolveRegistryFile(join(dir, ".yarnrc.yml"), { homeDir: HOME_DIR }).containerPath, `${HOME_DIR}/.yarnrc.yml`);
      assert.equal(resolveRegistryFile(join(dir, "custom-registry.cfg"), { homeDir: HOME_DIR }).containerPath, `${REGISTRY_MOUNT_DIR}/custom-registry.cfg`);

      const env = { [REGISTRY_FILES_ENV]: formatRegistryFilesEnv([join(dir, ".npmrc"), join(dir, "settings.xml")]) };
      const args = startArgs("c-reg", "node:22-bookworm", "/work", null, env);
      assert.ok(args.includes(`${npmrc.hostPath}:${HOME_DIR}/.npmrc:ro`), args.join(" "));
      assert.ok(args.includes(`NPM_CONFIG_USERCONFIG=${HOME_DIR}/.npmrc`), args.join(" "));
      assert.ok(args.some((a) => a.endsWith(`:${HOME_DIR}/.m2/settings.xml:ro`)), args.join(" "));

      // Fresh offline confirmation containers never mount private registry files.
      const offline = freshOfflineStartArgs("c-reg-off", "snap:latest", "/work");
      assert.ok(!offline.some((a) => a.includes(".npmrc") || a.includes("settings.xml")));

      // Host normalizedEnv forwards host config env vars when SA_READINESS_REGISTRY_FILES is set.
      const prev = process.env[REGISTRY_FILES_ENV];
      try {
        process.env[REGISTRY_FILES_ENV] = formatRegistryFilesEnv([join(dir, ".npmrc"), join(dir, "pip.conf")]);
        const hostEnv = normalizedEnv("/tmp/some-home/readiness-gitconfig");
        assert.equal(hostEnv.NPM_CONFIG_USERCONFIG, npmrc.hostPath);
        assert.equal(hostEnv.PIP_CONFIG_FILE, pip.hostPath);
        const containerGitEnv = normalizedEnv("/tmp/readiness-gitconfig");
        assert.equal(containerGitEnv.NPM_CONFIG_USERCONFIG, undefined);
      } finally {
        if (prev === undefined) delete process.env[REGISTRY_FILES_ENV];
        else process.env[REGISTRY_FILES_ENV] = prev;
      }

      assert.deepEqual(parseRegistryFileSpec("a,b"), ["a", "b"]);
      assert.deepEqual(parseRegistryFileSpec("a\nb"), ["a", "b"]);
      assert.equal(registryFileMounts(env, { homeDir: HOME_DIR }).length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects unsafe or invalid --registry-file paths", () => {
    const dir = tempTree({
      ".ssh/id_ed25519": "PRIVATE KEY\n",
      ".agent-readiness/work/audit.json": "{}\n",
      "sub/a/.npmrc": "a=1\n",
      "sub/b/.npmrc": "b=2\n",
    });
    try {
      assert.throws(() => resolveRegistryFile(join(dir, "missing.npmrc")), /does not exist/);
      assert.throws(() => resolveRegistryFile(dir), /must be a regular file/);
      assert.throws(() => resolveRegistryFile("/var/run/docker.sock"), /forbidden/);
      assert.throws(() => resolveRegistryFile(join(dir, ".ssh/id_ed25519")), /SSH/);
      assert.throws(() => resolveRegistryFile(join(dir, ".agent-readiness/work/audit.json")), /\.agent-readiness/);
      assert.throws(
        () => registryFileMounts({ [REGISTRY_FILES_ENV]: formatRegistryFilesEnv([join(dir, "sub/a/.npmrc"), join(dir, "sub/b/.npmrc")]) }),
        /same container path/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("guard allows readiness rerun with --registry-file during an open session", () => {
    const repo = materialize("healthy-node");
    assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
    const cmd = ".cursor/skills/agent-readiness/scripts/readiness rerun --registry-file ~/.npmrc --registry-env NPM_TOKEN";
    assert.equal(guardDecision({ command: cmd, cwd: repo }, {}).permission, "allow");
  });

  test("readiness rerun retries an open draft with --registry-file/--registry-env and can also rerun from a sealed audit", () => {
    const repo = materialize("healthy-node");
    const regDir = tempTree({ ".npmrc": "//registry.internal/:_authToken=super-secret-do-not-leak\n" });
    const npmrcPath = join(regDir, ".npmrc");
    try {
      // Help output documents rerun and --registry-file.
      const help = readiness(repo, ["rerun", "--help"]);
      assert.equal(help.code, 0, help.out);
      assert.match(help.out, /--registry-file/);
      assert.match(help.out, /--registry-env/);
      assert.match(help.out, /--seal/);

      // Fails cleanly when no open draft or sealed audit exists.
      const none = readiness(repo, ["rerun"]);
      assert.notEqual(none.code, 0);
      assert.match(none.out, /No open draft or sealed audit found/);

      // Open a draft, scan, record a blocked install row, then rerun with --registry-file & --registry-env.
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
      assert.equal(readiness(repo, ["scan"]).code, 0);
      const { audit, paths: p } = loadDraft(repo);
      addEvidence(audit, {
        checkId: "bootstrap.cold_replay",
        condition: "clean.install",
        component: "*",
        kind: "install",
        contractId: "cmd-repo-install",
        strength: "clean_replay",
        where: "container",
        result: "blocked",
        blocked: "registry credentials not provided",
        summary: "install blocked: registry credentials not provided",
      });
      saveDraft(p, audit);

      const rerunDraft = readiness(
        repo,
        ["rerun", "--registry-file", npmrcPath, "--registry-env", "NPM_TOKEN", "--runtime", "none", "--no-mutants", "--no-instructions"],
        { ...HOST, NPM_TOKEN: "token-val-never-logged" },
      );
      assert.equal(rerunDraft.code, 0, rerunDraft.out);
      assert.match(rerunDraft.out, /Rerunning open draft/);
      assert.match(rerunDraft.out, /Mounting read-only registry config: \.npmrc/);
      assert.ok(!rerunDraft.out.includes("super-secret-do-not-leak"), "registry file contents never logged");
      assert.ok(!rerunDraft.out.includes("token-val-never-logged"), "registry env value never logged");

      const updated = loadDraft(repo).audit;
      assert.deepEqual(updated.environment.registryEnv, ["NPM_TOKEN"]);
      const rawDraft = readFileSync(join(repo, ".agent-readiness/work", updated.id, "audit.json"), "utf8");
      assert.ok(!rawDraft.includes("super-secret-do-not-leak"), "registry file contents never written to audit.json");

      // Seal the draft, then rerun from the sealed audit without starting from scratch.
      const sealed = readiness(repo, ["seal"]);
      assert.equal(sealed.code, 0, sealed.out);
      const rerunSealed = readiness(
        repo,
        ["rerun", "--registry-file", npmrcPath, "--runtime", "none", "--no-mutants", "--no-instructions"],
        HOST,
      );
      assert.equal(rerunSealed.code, 0, rerunSealed.out);
      assert.match(rerunSealed.out, /Rerunning from sealed audit/);
      assert.match(rerunSealed.out, /Report: /);
      const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
      assert.notEqual(report.audit.id, updated.id);
    } finally {
      rmSync(regDir, { recursive: true, force: true });
    }
  });
});
