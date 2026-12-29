import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, test } from "node:test";
import { inventory as assetInventory } from "../skill/agent-readiness/scripts/lib/assets.ts";
import { checkCodeownersCoverage, evaluateBlastRadius } from "../skill/agent-readiness/scripts/lib/blast-radius.ts";
import { addContractCommand, discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { isDatabaseMigrationFile } from "../skill/agent-readiness/scripts/lib/discover/inventory.ts";
import { evidenceKey } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import { goToolchainEnv, isCurrentPlatformGoFile } from "../skill/agent-readiness/scripts/lib/languages/go.ts";
import { ecosystemOf } from "../skill/agent-readiness/scripts/lib/languages/index.ts";
import { settleByOf } from "../skill/agent-readiness/scripts/lib/model.ts";
import { targetFiles } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import { componentPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { buildProfile, classifyProfileArchetypes, isPinnedSemver, stripGoCommentsAndStrings } from "../skill/agent-readiness/scripts/lib/profile.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { tail } from "../skill/agent-readiness/scripts/lib/redact.ts";
import { renderMarkdown } from "../skill/agent-readiness/scripts/lib/render.ts";
import { updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { checkCounts, componentStates, repoStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import { checkOfflineStubs } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { refreshTargetedTestsSignal } from "../skill/agent-readiness/scripts/lib/signals.ts";
import { instructionItems, isRiskyCommand, safetyScan } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { ContractCommand, Evidence, Signal } from "../skill/agent-readiness/scripts/lib/types.ts";
import { listFiles } from "../skill/agent-readiness/scripts/lib/util.ts";
import { makeAudit, reportFor } from "./helpers.ts";

// Regressions for destructive instruction replay, Go GOTOOLCHAIN, service archetype
// classification, satellites, lockfile checks, and report rendering.

const rubric = loadRubric(latestRubricVersion());
const tempDirs: string[] = [];

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "field-batch-3-"));
  tempDirs.push(dir);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

function makeClassification(overrides: Partial<ArchetypeClassification> & Pick<ArchetypeClassification, "component" | "archetype">): ArchetypeClassification {
  return {
    path: ".",
    source: "structural",
    exempt: overrides.archetype === "library" ? "library_component" : null,
    requiresServiceGates: overrides.archetype === "service" || overrides.archetype === "app",
    signals: [],
    backingStores: [],
    externalApis: [],
    settleBy: null,
    ...overrides,
  };
}

after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

describe("destructive instruction replay & bare prose commands", () => {
  test("blocks destructive make target names, Makefile recipes, package.json scripts, and shell scripts", () => {
    const dir = repo({
      Makefile: [
        "clean-test:",
        "\t@echo cleaning",
        "safe-looking:",
        "\tkill -9 1234 || true",
        "\tumount /run/sandbox-mount",
        "\trm -rf /run/sandbox-state",
        "unit:",
        "\tgo test ./...",
      ].join("\n"),
      "package.json": JSON.stringify({
        name: "demo",
        scripts: {
          "reset:db": "echo resetting",
          "check-env": "rm -rf /tmp/* && pkill -9 worker",
          test: "node --test",
        },
      }),
      "scripts/cleanup.sh": "#!/bin/sh\numount /mnt/data\nrm -rf /var/tmp/state\n",
      "scripts/test.sh": "#!/bin/sh\n# rm -rf / is just a comment\necho ok\n",
    });

    assert.equal(isRiskyCommand("make clean-test", dir, "."), true);
    assert.equal(isRiskyCommand("make destroy-env", dir, "."), true);
    assert.equal(isRiskyCommand("make nuke", dir, "."), true);
    assert.equal(isRiskyCommand("make purge-cache", dir, "."), true);
    assert.equal(isRiskyCommand("make teardown", dir, "."), true);
    assert.equal(isRiskyCommand("make wipe", dir, "."), true);
    assert.equal(isRiskyCommand("make safe-looking", dir, "."), true);
    assert.equal(isRiskyCommand("npm run reset:db", dir, "."), true);
    assert.equal(isRiskyCommand("npm run check-env", dir, "."), true);
    assert.equal(isRiskyCommand("./scripts/cleanup.sh", dir, "."), true);

    assert.equal(isRiskyCommand("make unit", dir, "."), false);
    assert.equal(isRiskyCommand("npm run test", dir, "."), false);
    assert.equal(isRiskyCommand("./scripts/test.sh", dir, "."), false);
  });

  test("instructionItems marks destructive targets as risky and bare 'go fix' prose as mention", () => {
    const dir = repo({
      "go.mod": "module example.com/app\n\ngo 1.23\n",
      "main.go": "package main\nfunc main() {}\n",
      Makefile: "clean-test:\n\trm -rf /run/test\ntest:\n\tgo test ./...\n",
      "AGENTS.md": [
        "# Agents",
        "Run `make clean-test` to tear down stale mounts.",
        "Modernize with `go fix` before opening a PR.",
        "Run `make test` to verify changes.",
      ].join("\n"),
    });
    const profile = buildProfile(dir, dir, rubric);
    const items = instructionItems(dir, profile);
    const cleanItem = items.find((i) => i.text === "make clean-test");
    const goFixItem = items.find((i) => i.text === "go fix");
    const testItem = items.find((i) => i.text === "make test");

    assert.ok(cleanItem);
    assert.equal(cleanItem.category, "risky");
    assert.equal(cleanItem.rule, "risky");

    assert.ok(goFixItem);
    assert.equal(goFixItem.rule, "mention");

    assert.ok(testItem);
    assert.equal(testItem.category, "replay");
  });
});

describe("Go two-component GOTOOLCHAIN & sub-component doctor cwd", () => {
  test("goToolchainEnv sets GOTOOLCHAIN=go1.X.0+auto when go.mod uses two-component go X.Y newer than host and respects GOTOOLCHAIN=local", () => {
    const newerTwoComp = repo({ "go.mod": "module example.com/app\n\ngo 1.24 // minimum version\n" });
    assert.deepEqual(goToolchainEnv(newerTwoComp, ".", 22, undefined), { GOTOOLCHAIN: "go1.24.0+auto" });
    assert.equal(goToolchainEnv(newerTwoComp, ".", 22, "local"), undefined);
    assert.equal(goToolchainEnv(newerTwoComp, ".", 24, undefined), undefined);
    assert.equal(goToolchainEnv(newerTwoComp, ".", 25, undefined), undefined);

    const threeComp = repo({ "go.mod": "module example.com/app\n\ngo 1.24.2\n" });
    assert.equal(goToolchainEnv(threeComp, ".", 22, undefined), undefined);

    const explicitToolchain = repo({ "go.mod": "module example.com/app\n\ngo 1.24\n\ntoolchain go1.24.1\n" });
    assert.equal(goToolchainEnv(explicitToolchain, ".", 22, undefined), undefined);
  });

  test("discoverContract runs per-component doctor commands in the component's own cwd", () => {
    const dir = repo({
      "go.mod": "module example.com/root\n\ngo 1.24\n",
      "main.go": "package root\n",
      "sub/go.mod": "module example.com/root/sub\n\ngo 1.24\n",
      "sub/sub.go": "package sub\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const cmds = discoverContract(profile, dir, rubric, []);
    const subDoctor = cmds.find((c) => c.kind === "doctor" && c.component === "sub");
    assert.ok(subDoctor, "expected doctor command for nested sub component");
    assert.equal(subDoctor.cwd, "sub");
  });
});

describe("systemic service archetype over-classification & DB migration detection", () => {
  test("stripGoCommentsAndStrings ignores ListenAndServe inside comments and string literals", () => {
    const src = [
      '// Example: http.ListenAndServe(":8080", r)',
      '/* http.ListenAndServe(":9090", nil) */',
      'const doc = `http.ListenAndServe(":3000", h)`',
      'const s = "grpc.NewServer()"',
      "package router",
    ].join("\n");
    const stripped = stripGoCommentsAndStrings(src);
    assert.doesNotMatch(stripped, /ListenAndServe|NewServer/);
    assert.match(stripped, /package router/);
  });

  test("Go router library, .proto-only schema module, and cobra gRPC client CLI are not misclassified as service", () => {
    const libDir = repo({
      "go.mod": "module example.com/router\n\ngo 1.23\n",
      "router.go": 'package router\n// http.ListenAndServe(":8080", NewRouter())\nfunc NewRouter() int { return 1 }\n',
      "_examples/hello/main.go": 'package main\nimport "net/http"\nfunc main() { _ = http.ListenAndServe(":8080", nil) }\n',
    });
    const libProfile = buildProfile(libDir, libDir, rubric);
    const libClass = Object.values(classifyProfileArchetypes(libDir, libProfile, listFiles(libDir))).find((c) => c.path === ".");
    assert.equal(libClass?.archetype, "library");

    const protoDir = repo({
      "go.mod": "module example.com/schema\n\ngo 1.23\n\nrequire google.golang.org/grpc v1.65.0\n",
      "types/service.proto": 'syntax = "proto3";\nservice Echo { rpc Ping(Req) returns (Resp); }\n',
      "types/echo.go": "package types\ntype Req struct{}\n",
    });
    const protoProfile = buildProfile(protoDir, protoDir, rubric);
    const protoClass = Object.values(classifyProfileArchetypes(protoDir, protoProfile, listFiles(protoDir))).find((c) => c.path === ".");
    assert.equal(protoClass?.archetype, "library");

    const cliDir = repo({
      "go.mod": "module example.com/mycli\n\ngo 1.23\n\nrequire (\n\tgithub.com/spf13/cobra v1.8.0\n\tgoogle.golang.org/grpc v1.65.0\n)\n",
      "cmd/mycli/main.go": 'package main\nimport "github.com/spf13/cobra"\nfunc main() { _ = &cobra.Command{} }\n',
      "proto/api.proto": 'syntax = "proto3";\nservice Remote { rpc Call(A) returns (B); }\n',
    });
    const cliProfile = buildProfile(cliDir, cliDir, rubric);
    const cliClass = Object.values(classifyProfileArchetypes(cliDir, cliProfile, listFiles(cliDir))).find((c) => c.path === ".");
    assert.equal(cliClass?.archetype, "cli");

    const svcDir = repo({
      "go.mod": "module example.com/api\n\ngo 1.23\n",
      "cmd/server/main.go": 'package main\nimport "net/http"\nfunc main() { _ = http.ListenAndServe(":8080", nil) }\n',
    });
    const svcProfile = buildProfile(svcDir, svcDir, rubric);
    const svcClass = Object.values(classifyProfileArchetypes(svcDir, svcProfile, listFiles(svcDir))).find((c) => c.path === ".");
    assert.equal(svcClass?.archetype, "service");
  });

  test("Python library with uvicorn only in dev requirements.txt stays library", () => {
    const dir = repo({
      "pyproject.toml": [
        "[project]",
        'name = "netclient"',
        'version = "1.0.0"',
        'dependencies = ["anyio>=4.0", "certifi"]',
      ].join("\n"),
      "requirements.txt": "-e .\npytest==8.0.0\nuvicorn==0.30.0\n",
      "netclient/__init__.py": "def fetch(url: str) -> str:\n    return url\n",
      "tests/test_client.py": "import uvicorn\ndef test_ok():\n    assert True\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const cls = Object.values(classifyProfileArchetypes(dir, profile, listFiles(dir))).find((c) => c.path === ".");
    assert.equal(cls?.archetype, "library");
  });

  test("JS/TS published package with exports + peerDependencies and server dep stays library", () => {
    const dir = repo({
      "package.json": JSON.stringify({
        name: "@framework/core",
        version: "1.0.0",
        exports: { ".": "./dist/index.js" },
        peerDependencies: { react: "^18.0.0" },
        dependencies: { "@apollo/server": "^4.0.0", express: "^4.19.0" },
      }),
      "src/index.ts": "export function createConfig() { return {}; }\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const cls = Object.values(classifyProfileArchetypes(dir, profile, listFiles(dir))).find((c) => c.path === ".");
    assert.equal(cls?.archetype, "library");
  });

  test("isDatabaseMigrationFile rejects YAML config migrators and accepts real DB migrations", () => {
    const dir = repo({
      "pkg/config/migration/v1.go": "package migration\n// Migrates YAML config schema v1 to v2\nfunc MigrateYAML() {}\n",
      "migrations/20250101_create_users.sql": "CREATE TABLE users (id INT PRIMARY KEY);\n",
      "db/migrate/001_add_orders.rb": "class AddOrders < ActiveRecord::Migration[7.0]\nend\n",
      "alembic/versions/0001_init.py": "from alembic import op\ndef upgrade(): pass\n",
    });
    assert.equal(isDatabaseMigrationFile("pkg/config/migration/v1.go", dir), false);
    assert.equal(isDatabaseMigrationFile("migrations/20250101_create_users.sql", dir), true);
    assert.equal(isDatabaseMigrationFile("db/migrate/001_add_orders.rb", dir), true);
    assert.equal(isDatabaseMigrationFile("alembic/versions/0001_init.py", dir), true);
  });
});

describe("satellites, vendor exclusions, lockfile truth, OS-aware Go faults", () => {
  test("classifies _examples, script (singular), and tests2 as satellites and excludes vendor/ from assets & safetyScan", () => {
    const dir = repo({
      "go.mod": "module example.com/proj\n\ngo 1.23\n",
      "go.sum": "example.com/dep v1.0.0 h1:abc=\n",
      "pkg.go": "package proj\n",
      "_examples/basic/go.mod": "module example.com/proj/examples/basic\n\ngo 1.23\n",
      "_examples/basic/main.go": "package main\nfunc main() {}\n",
      "script/go.mod": "module example.com/proj/script\n\ngo 1.23\n",
      "script/gen.go": "package main\nfunc main() {}\n",
      "tests2/package.json": JSON.stringify({ name: "tests2", scripts: { test: "echo ok" } }),
      "vendor/github.com/third/AGENTS.md": "# Vendored instructions\n",
      "vendor/github.com/third/Makefile": "all:\n\tsudo rm -rf /\n",
      "vendor/github.com/third/secret.go": 'package third\nconst k = "ghp_123456789012345678901234567890123456"\n',
      ".github/skills/verify/SKILL.md": "---\nname: verify\n---\nRun tests.\n",
      "skills/release/SKILL.md": "---\nname: release\n---\nTag release.\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const satPaths = new Set(profile.satellites.map((s) => s.path));
    assert.ok(satPaths.has("_examples/basic"));
    assert.ok(satPaths.has("script"));
    assert.ok(satPaths.has("tests2"));

    const rootComp = profile.components.find((c) => c.path === ".");
    assert.equal(rootComp?.lockfile, "go.sum");

    const assets = assetInventory(dir, dir, []);
    assert.equal(assets.some((a) => a.path.startsWith("vendor/")), false);
    assert.equal(assets.some((a) => a.path === ".github/skills/verify/SKILL.md" && a.kind === "skill"), true);
    assert.equal(assets.some((a) => a.path === "skills/release/SKILL.md" && a.kind === "skill"), true);

    const findings = safetyScan(dir, profile);
    // Secret scanning keeps vendor/ as non-blocking `secret-not-shipped`; vendor Makefiles are excluded.
    assert.equal(findings.some((f) => f.file === "vendor/github.com/third/secret.go" && f.kind === "secret" && f.blocking === false), true);
    assert.equal(findings.some((f) => f.file === "vendor/github.com/third/Makefile"), false);
  });

  test("pip.unpinned flags -e .[dev] alongside unpinned pyproject.toml while keeping pinned requirements.txt valid", () => {
    const pipEco = ecosystemOf("pip");
    assert.ok(pipEco?.unpinned);

    const editableDir = repo({
      "pyproject.toml": '[project]\nname = "demo"\ndependencies = ["httpx>=0.27"]\n',
      "requirements.txt": "-e .[dev]\npytest==8.0.0\n",
    });
    assert.match(pipEco.unpinned(editableDir, ".") ?? "", /editable project \(-e\)/);

    const pyprojectOnlyDir = repo({
      "pyproject.toml": '[project]\nname = "demo"\ndependencies = ["requests>=2.0"]\n',
    });
    assert.ok(pipEco.unpinned(pyprojectOnlyDir, ".") !== null);

    const pinnedDir = repo({
      "requirements.txt": "pytest==8.0.0\nhttpx==0.27.2\n",
    });
    assert.equal(pipEco.unpinned(pinnedDir, "."), null);
  });

  test("isCurrentPlatformGoFile filters mismatched GOOS filenames and //go:build constraints", () => {
    const dir = repo({
      "net_windows.go": "package net\n",
      "net_darwin_arm64.go": "package net\n",
      "net_linux.go": "package net\n",
      "net_unix.go": "package net\n",
      "win_tagged.go": "//go:build windows\n\npackage net\n",
      "legacy_darwin.go": "// +build darwin\n\npackage net\n",
      "portable_nonwin.go": "//go:build !windows\n\npackage net\n",
      "portable.go": "package net\n",
    });
    assert.equal(isCurrentPlatformGoFile(dir, "net_windows.go", "linux"), false);
    assert.equal(isCurrentPlatformGoFile(dir, "net_darwin_arm64.go", "linux"), false);
    assert.equal(isCurrentPlatformGoFile(dir, "win_tagged.go", "linux"), false);
    assert.equal(isCurrentPlatformGoFile(dir, "legacy_darwin.go", "linux"), false);

    assert.equal(isCurrentPlatformGoFile(dir, "net_linux.go", "linux", "x64"), true);
    assert.equal(isCurrentPlatformGoFile(dir, "net_unix.go", "linux", "x64"), true);
    assert.equal(isCurrentPlatformGoFile(dir, "net_unix.go", "win32", "x64"), false);
    assert.equal(isCurrentPlatformGoFile(dir, "portable_nonwin.go", "linux", "x64"), true);
    assert.equal(isCurrentPlatformGoFile(dir, "portable.go", "linux", "x64"), true);
    assert.equal(isCurrentPlatformGoFile(dir, "net_darwin_arm64.go", "darwin", "arm64"), true);
    assert.equal(isCurrentPlatformGoFile(dir, "net_darwin_arm64.go", "darwin", "x64"), false);
  });
});

describe("contract add, targeted_tests refresh, toolchain & script discovery", () => {
  test("contract add accepts package.json:<line>, YAML folded/block run scalars with env prefixes, and per-kind dedup", () => {
    const dir = repo({
      "package.json": [
        "{",
        '  "name": "demo",',
        '  "scripts": {',
        '    "test": "node --test",',
        '    "check": "tsc --noEmit"',
        "  }",
        "}",
      ].join("\n"),
      "src/index.js": "export const x = 1;\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: >-",
        "          CI=1",
        "          npm run test",
        "      - run: |",
        "          ./scripts/check",
      ].join("\n"),
      "scripts/check": "#!/bin/sh\nruff check .\nmypy .\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const compId = profile.components[0].id;
    const contract: ContractCommand[] = [];
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null);

    const addedPkg = addContractCommand(
      contract,
      { component: compId, kind: "test", cwd: ".", command: "npm run test", source: "package.json:4", reason: "pkg script" },
      profile,
      read,
    );
    assert.equal(addedPkg.kind, "test");

    const addedFolded = addContractCommand(
      contract,
      { component: compId, kind: "test", cwd: ".", command: "CI=1 npm run test", source: ".github/workflows/ci.yml:7", reason: "folded CI run" },
      profile,
      read,
    );
    assert.equal(addedFolded.command, "CI=1 npm run test");

    // Same script registered for both lint and typecheck must not deduplicate across kinds.
    const addedLint = addContractCommand(
      contract,
      { component: compId, kind: "lint", cwd: ".", command: "./scripts/check", source: ".github/workflows/ci.yml:10", reason: "lint check" },
      profile,
      read,
    );
    const addedTypecheck = addContractCommand(
      contract,
      { component: compId, kind: "typecheck", cwd: ".", command: "./scripts/check", source: ".github/workflows/ci.yml:10", reason: "typecheck" },
      profile,
      read,
    );
    assert.equal(addedLint.kind, "lint");
    assert.equal(addedTypecheck.kind, "typecheck");
    assert.equal(contract.filter((c) => c.command === "./scripts/check").length, 2);

    // Distinct canary kinds running the same script must not supersede each other in evidenceKey.
    const tcCanaryKey = evidenceKey({ checkId: "verify.canonical_interface", condition: "commands", component: compId, command: "./scripts/check", cwd: ".", where: "container", canary: { kind: "typecheck", file: "a.py", line: "x: int = ''" } });
    const lintCanaryKey = evidenceKey({ checkId: "verify.canonical_interface", condition: "commands", component: compId, command: "./scripts/check", cwd: ".", where: "container", canary: { kind: "lint", file: "a.py", line: "import sys" } });
    assert.notEqual(tcCanaryKey, lintCanaryKey);

    // refreshTargetedTestsSignal clears stale "no test command" once a test command is present.
    const auditLike: { profile: typeof profile; contract: ContractCommand[]; signals: Signal[] } = {
      profile,
      contract: [addedPkg],
      signals: [{ id: "targeted_tests", label: "Targeted tests", found: false, detail: `${compId}: no test command` }],
    };
    refreshTargetedTestsSignal(auditLike);
    const sig = auditLike.signals.find((s) => s.id === "targeted_tests");
    assert.ok(sig);
    assert.equal(sig.found, true);
    assert.doesNotMatch(sig.detail, /no test command/);
  });

  test("isPinnedSemver honors component engines.node >=22.14.0 while rejecting bare major >= 18", () => {
    assert.equal(isPinnedSemver(">=22.14.0"), true);
    assert.equal(isPinnedSemver(">= 20.11"), true);
    assert.equal(isPinnedSemver(">= 18"), false);
    assert.equal(isPinnedSemver("*"), false);

    const dir = repo({
      "go.mod": "module example.com/cli\n\ngo 1.24\n",
      "main.go": "package main\nfunc main() {}\n",
      "ui/package.json": JSON.stringify({ name: "ui", engines: { node: ">=22.14.0" }, scripts: { test: "node --test" } }),
      "ui/package-lock.json": JSON.stringify({ name: "ui", lockfileVersion: 3 }),
      "ui/index.js": "export const x = 1;\n",
      "ui/index.test.js": "import test from 'node:test'; test('ok', () => {});\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    assert.equal(profile.toolchain.pinned, true);
    assert.ok(profile.toolchain.files.some((p) => p.includes("engines.node")));
  });

  test("discovers root workspace scripts & check=tsc typecheck for JS monorepo, Go .golangci.yml fallback, and Python venv fallback", () => {
    const jsMono = repo({
      "package.json": JSON.stringify({
        name: "mono",
        private: true,
        workspaces: ["packages/*"],
        scripts: {
          build: "tsup",
          lint: "eslint .",
          check: "tsc --noEmit",
          test: "vitest run",
        },
      }),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "packages/core/package.json": JSON.stringify({ name: "@mono/core", version: "1.0.0" }),
      "packages/core/src/index.ts": "export const x = 1;\n",
      "packages/core/src/index.test.ts": "export {};\n",
    });
    const monoProfile = buildProfile(jsMono, jsMono, rubric);
    const monoCmds = discoverContract(monoProfile, jsMono, rubric, []);
    assert.ok(monoCmds.some((c) => c.kind === "typecheck" && c.command.includes("check")));
    assert.ok(monoCmds.some((c) => c.kind === "build" && c.cwd === "."));
    assert.ok(monoCmds.some((c) => c.kind === "lint" && c.cwd === "."));

    const goDir = repo({
      "go.mod": "module example.com/svc\n\ngo 1.23\n",
      "go.sum": "example.com/a v1.0.0 h1:xyz=\n",
      ".golangci.yml": "linters:\n  enable:\n    - govet\n",
      "main.go": "package svc\n",
    });
    const goProfile = buildProfile(goDir, goDir, rubric);
    const goCmds = discoverContract(goProfile, goDir, rubric, []);
    const goLint = goCmds.find((c) => c.kind === "lint");
    assert.ok(goLint);
    assert.equal(goLint.command, "go vet ./...");

    const pyEco = ecosystemOf("pip");
    const pyDir = repo({
      "pyproject.toml": '[project]\nname = "demo"\ndependencies = []\n',
      "requirements.txt": "pytest==8.0.0\n",
    });
    const pyInstall = pyEco?.install(pyDir, ".", { ignoreScripts: false });
    assert.ok(pyInstall?.command.includes("virtualenv") && pyInstall.command.includes("uv venv"));
  });
});

describe("offline stubs, diagnose, tail, blast-radius, counts, roadmap & render", () => {
  test("checkOfflineStubs avoids false Python 'responses' credit and extracts contactedHost from tracebacks", () => {
    const goDir = repo({
      "go.mod": "module example.com/svc\n\ngo 1.23\n",
      "handler.go": "package svc\n// responses are cached\n",
    });
    const goCheck = checkOfflineStubs({
      classification: makeClassification({ component: "root", archetype: "service", externalApis: ["https://api.example.com"] }),
      policy: componentPolicy(null, "root"),
      tree: goDir,
      files: listFiles(goDir),
      networkOff: true,
      offlineTestPassed: false,
      offlineTestOutput: 'Get "https://api.example.com/v1/items": dial tcp: lookup api.example.com: no such host',
    });
    assert.equal(goCheck.outcome, "not_met");
    const stubs = (goCheck.details.stubFrameworks as string[] | undefined) ?? [];
    assert.equal(stubs.includes("responses"), false);
    assert.equal(goCheck.details.contactedHost, "api.example.com");
  });

  test("diagnose skips Go passing === RUN lines and pnpm postinstall wrappers; tail preserves --- FAIL blocks", () => {
    const goOut = [
      "=== RUN   TestAlpha",
      "--- PASS: TestAlpha (0.01s)",
      "=== RUN   TestBeta",
      "    beta_test.go:42: expected 200, got 500",
      "--- FAIL: TestBeta (0.02s)",
      "FAIL\texample.com/pkg\t0.03s",
    ].join("\n");
    const goDiag = diagnose(goOut, false, "test", 1);
    assert.doesNotMatch(goDiag?.detail ?? "", /^=== RUN|^--- PASS/);

    const pnpmOut = [
      "packages/app postinstall: DOMException [InvalidStateError]: Worker closed unexpectedly",
      "packages/app postinstall: Failed",
      "ELIFECYCLE Command failed with exit code 1.",
    ].join("\n");
    const pnpmDiag = diagnose(pnpmOut, false, "install", 1);
    assert.match(pnpmDiag?.detail ?? "", /DOMException/);

    const bigGoOut = [
      "=== RUN   TestBroken",
      "    broken_test.go:19: expected true, got false",
      "--- FAIL: TestBroken (0.01s)",
      ...Array.from({ length: 300 }, (_, i) => `=== RUN   TestPass${i}\n--- PASS: TestPass${i} (0.00s)`),
      "FAIL\texample.com/pkg\t1.20s",
    ].join("\n");
    const tailed = tail(bigGoOut, 1200);
    assert.match(tailed, /--- FAIL: TestBroken/);
    assert.match(tailed, /broken_test\.go:19/);
  });

  test("blast-radius checks only existing sensitive files, ignores CHANGELOG.md/CODEOWNERS, and uses 'not met'", () => {
    const dir = repo({
      ".github/CODEOWNERS": "* @org/maintainers\n",
      ".github/workflows/ci.yml": "name: CI\npermissions:\n  contents: read\non: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo ok\n",
      "CHANGELOG.md": "# Changelog\nAuthentication fixes.\n",
      "src/index.ts": "export const ok = true;\n",
    });
    const files = listFiles(dir, { includeHidden: true });
    const cov = checkCodeownersCoverage(dir, files);
    const uncoveredPaths = new Set(cov.uncovered.map((u) => u.path));
    assert.equal(uncoveredPaths.has(".cursor/environment.json"), false);
    assert.equal(uncoveredPaths.has(".agent-readiness/policy.json"), false);
    assert.equal(uncoveredPaths.has("CHANGELOG.md"), false);
    assert.equal(uncoveredPaths.has(".github/CODEOWNERS"), false);

    const br = evaluateBlastRadius(dir, { ciFiles: [".github/workflows/ci.yml"] });
    assert.doesNotMatch(br.summary, /not_met/);
  });

  test("2027-01 check counts, singular grammar, 0-fault wording, monotonic roadmap steps, single L3/L4 boilerplate, and satellite grouping", () => {
    const audit = makeAudit({
      rubric: rubric.version,
      components: [{ id: "app", share: 1, test: "not_run" }],
      toolchainPinned: false,
      instructions: [
        { id: "ins-1", source: "AGENTS.md", line: 3, kind: "command", text: "npm run dev", category: "long_running", staticResult: "pass", result: "not_run" },
      ],
    });
    audit.profile!.satellites = Array.from({ length: 14 }, (_, i) => ({
      path: `examples/ex-${i}`,
      manifest: `examples/ex-${i}/package.json`,
      toolchain: "node",
      reason: "example directory",
    }));
    const installEv = audit.evidence.find((e) => e.condition === "clean.install")!;
    installEv.result = "fail";
    installEv.exitCode = 1;
    installEv.outputTail = "The virtual environment was not created successfully because ensurepip is not available. On Debian/Ubuntu systems, you need to install the python3.12-venv package";
    installEv.diagnosis = { cause: "missing_tool", detail: "ensurepip is not available (install python3.12-venv)" };
    installEv.attribution = { verdict: "environment", basis: "known_cause", detail: "missing python3-venv", grounds: [{ kind: "static_fact", at: "python3", rule: "ensurepip missing" }] };
    audit.evidence.push({
      id: "ev-ci",
      at: "2026-12-08T00:00:00Z",
      auditId: audit.id,
      commit: audit.repo.commit,
      checkId: "verify.ci_parity",
      condition: "ci_at_head",
      component: "*",
      strength: "static",
      where: "static",
      result: "pass",
      summary: "CI matches HEAD",
    } as Evidence);
    audit.blastRadius = {
      outcome: "not_met",
      summary: "blast radius not met: missing branch protection",
      branchProtection: { outcome: "not_met", source: "none", detail: "no ruleset" },
      codeowners: { outcome: "not_met", present: false, path: null, ruleCount: 0, sensitiveFilesChecked: 0, uncovered: [], detail: "missing CODEOWNERS" },
      ciPermissions: { outcome: "pass", workflowsChecked: 0, broadPermissionWorkflows: [], staticCloudSecretWorkflows: [], oidcWorkflows: [], detail: "ok" },
    } as NonNullable<typeof audit.blastRadius>;

    const brCounts = checkCounts(audit, rubric, "safety.blast_radius");
    assert.equal(brCounts.failed, 1);
    const ciCounts = checkCounts(audit, rubric, "verify.ci_parity");
    assert.equal(ciCounts.passed, 1);

    const rStates = repoStates(audit, rubric);
    assert.match(rStates.instructions.reason, /\b1 wasn't run\b/);
    assert.doesNotMatch(rStates.instructions.reason, /\b1 weren't run\b/);

    const states = new Map(audit.profile!.components.map((c) => [c.id, componentStates(audit, rubric, c.id)]));
    const { roadmap } = updateRoadmap(null, {
      audit,
      rubric,
      components: audit.profile!.components,
      active: new Set(["app"]),
      states,
      outcomes: null,
    });
    const orders = roadmap.items.map((i) => i.order);
    assert.deepEqual(orders, [...orders].sort((a, b) => a - b));

    const r = reportFor(audit);
    const appRow = r.components.included.find((c) => c.id === "app");
    if (appRow?.settleBy) {
      assert.doesNotMatch(appRow.settleBy.text, /readiness contract add/);
      assert.match(appRow.settleBy.text, /python3.*venv/i);
    }

    const md = renderMarkdown(r, rubric);
    assert.doesNotMatch(md, /\b1 weren't run\b/);
    const l34Matches = md.match(/Levels 3 and 4 are measured from merged agent pull requests/g) ?? [];
    assert.ok(l34Matches.length <= 1, `expected <=1 Level 3/4 boilerplate sentence, got ${l34Matches.length}`);
    assert.match(md, /examples\/\* \(14 satellites\)/);
  });
});

describe("anti-spoofing, Python services, pip-compile, Go build tags, exempt counts & guards", () => {
  test("contract add rejects arbitrary unverified leading VAR=val env assignments while allowing repo-declared env", () => {
    const dir = repo({
      "package.json": JSON.stringify({ name: "demo", scripts: { test: "node --test" } }),
      "src/index.js": "export const x = 1;\n",
      "README.md": "# Demo\n\nRun `pytest tests` to test.\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: CI=1 npm run test",
      ].join("\n"),
    });
    const profile = buildProfile(dir, dir, rubric);
    const compId = profile.components[0].id;
    const read = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null);

    // Every unverified env injection must fail checkSource.
    for (const bad of [
      "PYTEST_ADDOPTS=--collect-only pytest tests",
      "PYTEST_ADDOPTS='-k nothing_matches' pytest tests",
      "NODE_OPTIONS=--require=./x.js pytest tests",
    ]) {
      assert.throws(() => addContractCommand([], { component: compId, kind: "test", cwd: ".", command: bad, source: "README.md:3", reason: "spoof" }, profile, read));
    }
    assert.throws(() => addContractCommand([], { component: compId, kind: "test", cwd: ".", command: "NODE_OPTIONS=--eval=process.exit(0) npm run test", source: "agent", reason: "spoof" }, profile, read));

    // Exact repo-declared env and dropping repo-declared env remain accepted.
    const exact = addContractCommand([], { component: compId, kind: "test", cwd: ".", command: "CI=1 npm run test", source: ".github/workflows/ci.yml:7", reason: "ci" }, profile, read);
    assert.equal(exact.command, "CI=1 npm run test");
    const dropped = addContractCommand([], { component: compId, kind: "test", cwd: ".", command: "npm run test", source: ".github/workflows/ci.yml:7", reason: "ci" }, profile, read);
    assert.equal(dropped.command, "npm run test");
  });

  test("Python services with [project] dynamic dependencies or name-only [project] + requirements.txt stay service", () => {
    const dynamicDir = repo({
      "pyproject.toml": [
        "[project]",
        'name = "dyn-api"',
        'version = "1.0.0"',
        'dynamic = ["dependencies"]',
        "[tool.setuptools.dynamic]",
        'dependencies = { file = ["requirements.txt"] }',
      ].join("\n"),
      "requirements.txt": "fastapi==0.115.0\nuvicorn==0.30.0\n",
      "svc/main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
    });
    const dynProfile = buildProfile(dynamicDir, dynamicDir, rubric);
    const dynCls = Object.values(classifyProfileArchetypes(dynamicDir, dynProfile, listFiles(dynamicDir))).find((c) => c.path === ".");
    assert.equal(dynCls?.archetype, "service");

    const nameOnlyDir = repo({
      "pyproject.toml": '[project]\nname = "web-svc"\nversion = "0.1.0"\n\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\n',
      "requirements.txt": "flask==3.0.0\ngunicorn==22.0.0\n",
      "app/__init__.py": "from flask import Flask\napp = Flask(__name__)\n",
    });
    const nameProfile = buildProfile(nameOnlyDir, nameOnlyDir, rubric);
    const nameCls = Object.values(classifyProfileArchetypes(nameOnlyDir, nameProfile, listFiles(nameOnlyDir))).find((c) => c.path === ".");
    assert.equal(nameCls?.archetype, "service");

    // Empty `dependencies = []` (the `uv init` default) must NOT suppress sibling requirements.txt
    // or bypass the source-import scan.
    const emptyDepsSvcDir = repo({
      "pyproject.toml": '[project]\nname = "uv-api"\nversion = "0.1.0"\ndependencies = []\n',
      "requirements.txt": "fastapi==0.115.0\nuvicorn==0.30.0\n",
      "svc/main.py": "from fastapi import FastAPI\napp = FastAPI()\n",
    });
    const emptyDepsSvcProfile = buildProfile(emptyDepsSvcDir, emptyDepsSvcDir, rubric);
    const emptyDepsSvcCls = Object.values(classifyProfileArchetypes(emptyDepsSvcDir, emptyDepsSvcProfile, listFiles(emptyDepsSvcDir))).find((c) => c.path === ".");
    assert.equal(emptyDepsSvcCls?.archetype, "service");

    const emptyDepsLibDir = repo({
      "pyproject.toml": '[project]\nname = "uv-lib"\nversion = "0.1.0"\ndependencies = []\n',
      "requirements.txt": "uvicorn==0.30.0\n",
      "mylib/__init__.py": "def add(a: int, b: int) -> int:\n    return a + b\n",
    });
    const emptyDepsLibProfile = buildProfile(emptyDepsLibDir, emptyDepsLibDir, rubric);
    const emptyDepsLibCls = Object.values(classifyProfileArchetypes(emptyDepsLibDir, emptyDepsLibProfile, listFiles(emptyDepsLibDir))).find((c) => c.path === ".");
    assert.equal(emptyDepsLibCls?.archetype, "library");

    const staticDepsSvcDir = repo({
      "pyproject.toml": '[project]\nname = "static-api"\nversion = "0.1.0"\ndependencies = ["fastapi>=0.115"]\n',
      "svc/__init__.py": "VERSION = '0.1.0'\n",
    });
    const staticDepsSvcProfile = buildProfile(staticDepsSvcDir, staticDepsSvcDir, rubric);
    const staticDepsSvcCls = Object.values(classifyProfileArchetypes(staticDepsSvcDir, staticDepsSvcProfile, listFiles(staticDepsSvcDir))).find((c) => c.path === ".");
    assert.equal(staticDepsSvcCls?.archetype, "service");
  });

  test("pip.unpinned accepts pip-compile lockfiles with -e . while flagging unpinned editable extras and wildcard ==1.*", () => {
    const pipEco = ecosystemOf("pip");
    assert.ok(pipEco?.unpinned);

    const pipCompileDir = repo({
      "pyproject.toml": '[project]\nname = "svc"\ndependencies = ["requests>=2.28", "click>=8"]\n',
      "requirements.txt": "-e .\nrequests==2.31.0\nclick==8.1.7\nurllib3==2.2.0\n",
    });
    assert.equal(pipEco.unpinned(pipCompileDir, "."), null);

    const unpinnedExtraDir = repo({
      "pyproject.toml": '[project]\nname = "svc"\ndependencies = ["requests==2.31.0"]\n\n[project.optional-dependencies]\ndev = ["pytest>=8.0"]\n',
      "requirements.txt": "-e .[dev]\nrequests==2.31.0\n",
    });
    assert.match(pipEco.unpinned(unpinnedExtraDir, ".") ?? "", /editable project \(-e\)/);

    const wildcardDir = repo({
      "pyproject.toml": '[project]\nname = "svc"\ndependencies = ["httpcore==1.*"]\n',
      "requirements.txt": "-e .\npytest==8.0.0\n",
    });
    assert.match(pipEco.unpinned(wildcardDir, ".") ?? "", /editable project \(-e\)/);
  });

  test("isCurrentPlatformGoFile evaluates negated parenthesized //go:build expressions, GOARCH suffixes, unix tags, and container target OS", () => {
    const dir = repo({
      "go.mod": "module example.com/plat\n\ngo 1.23\n",
      "pkg_test.go": "package plat\nimport \"testing\"\nfunc TestOk(t *testing.T) {}\n",
      "neg_group.go": "//go:build !(windows || darwin)\n\npackage plat\nfunc A() int { return 1 }\n",
      "neg_single.go": "//go:build !(windows)\n\npackage plat\nfunc B() int { return 2 }\n",
      "neg_linux.go": "//go:build !(linux || darwin)\n\npackage plat\nfunc C() int { return 3 }\n",
      "unix_tag.go": "//go:build unix\n\npackage plat\nfunc D() int { return 4 }\n",
      "arch_s390x.go": "package plat\nfunc E() int { return 5 }\n",
      "arch_arm64.go": "package plat\nfunc F() int { return 6 }\n",
      "host_linux.go": "package plat\nfunc G() int { return 7 }\n",
      "host_darwin.go": "package plat\nfunc H() int { return 8 }\n",
    });
    assert.equal(isCurrentPlatformGoFile(dir, "neg_group.go", "linux", "x64"), true);
    assert.equal(isCurrentPlatformGoFile(dir, "neg_group.go", "darwin", "arm64"), false);
    assert.equal(isCurrentPlatformGoFile(dir, "neg_single.go", "linux", "x64"), true);
    assert.equal(isCurrentPlatformGoFile(dir, "neg_single.go", "win32", "x64"), false);
    assert.equal(isCurrentPlatformGoFile(dir, "neg_linux.go", "linux", "x64"), false);
    assert.equal(isCurrentPlatformGoFile(dir, "unix_tag.go", "linux", "x64"), true);
    assert.equal(isCurrentPlatformGoFile(dir, "unix_tag.go", "win32", "x64"), false);
    assert.equal(isCurrentPlatformGoFile(dir, "arch_s390x.go", "linux", "x64"), false);
    assert.equal(isCurrentPlatformGoFile(dir, "arch_arm64.go", "linux", "x64"), false);
    assert.equal(isCurrentPlatformGoFile(dir, "arch_arm64.go", "linux", "arm64"), true);

    const profile = buildProfile(dir, dir, rubric);
    const comp = profile.components[0];
    const linuxTargets = targetFiles(dir, comp, { platform: "linux", arch: "x64" });
    assert.ok(linuxTargets.includes("host_linux.go"));
    assert.ok(linuxTargets.includes("neg_group.go"));
    assert.equal(linuxTargets.includes("host_darwin.go"), false);
    assert.equal(linuxTargets.includes("arch_s390x.go"), false);
  });

  test("exempt service.* / api.* evidence rows count as skipped (not passed) in checkCounts", () => {
    const audit = makeAudit({ rubric: rubric.version, components: [{ id: "lib", share: 1 }] });
    audit.evidence.push({
      id: "ev-exempt-1",
      checkId: "service.boot_smoke",
      condition: "service.boot_smoke",
      component: "lib",
      strength: "static",
      where: "static",
      result: "not_run",
      exempt: "library_component",
      summary: "exempt: library_component",
      at: "2026-12-09T00:00:00Z",
    });
    audit.evidence.push({
      id: "ev-exempt-2",
      checkId: "service.boot_smoke",
      condition: "service.boot_smoke",
      component: "cli",
      strength: "static",
      where: "static",
      result: "not_run",
      exempt: "cli_component",
      summary: "exempt: cli_component",
      at: "2026-12-09T00:00:00Z",
    });
    const counts = checkCounts(audit, rubric, "service.boot_smoke");
    assert.equal(counts.passed, 0);
    assert.equal(counts.skipped, 2);
  });

  test("settleByOf ignores passing install output mentioning postinstall and prioritizes missing-test-command advice", () => {
    const audit = makeAudit({ rubric: rubric.version, components: [{ id: "app", share: 1, test: "not_run" }] });
    const installEv = audit.evidence.find((e) => e.condition === "clean.install")!;
    installEv.result = "pass";
    installEv.outputTail = "packages/app postinstall: Done in 1.2s";
    const r = reportFor(audit);
    const advice = settleByOf(
      { audit, rubric } as Parameters<typeof settleByOf>[0],
      [{ component: "app", state: "unknown", reason: "undetermined: couldn't tell how its tests run" }],
    );
    assert.ok(r);
    assert.equal(advice?.kind, "add_command");
    assert.match(advice?.text ?? "", /readiness contract add --kind test/);
  });

  test("isRiskyCommand hardens cleanup, split rm -r -f, kill -KILL, docker compose down -v, make -f, and prereq chains", () => {
    const dir = repo({
      Makefile: [
        "cleanup:",
        "\t@echo cleaning",
        "cleanup-danger:",
        "\trm -rf /run/sandbox",
        "test-env: wipe-mounts",
        "\t@echo running",
        "wipe-mounts:",
        "\tumount /mnt/sandbox",
        "cycle-a: cycle-b",
        "\t@echo a",
        "cycle-b: cycle-a",
        "\t@echo b",
        "recurse:",
        "\t$(MAKE) cleanup-danger",
      ].join("\n"),
      "clean.mk": "test:\n\t@echo safe test\n",
    });
    assert.equal(isRiskyCommand("make cleanup", dir, "."), true);
    assert.equal(isRiskyCommand("make test-env", dir, "."), true);
    assert.equal(isRiskyCommand("make recurse", dir, "."), true);
    assert.equal(isRiskyCommand("make cycle-a", dir, "."), false);
    assert.equal(isRiskyCommand("make -f clean.mk test", dir, "."), false);
    assert.equal(isRiskyCommand("rm -r -f /tmp/work", dir, "."), true);
    assert.equal(isRiskyCommand('rm -rf "$HOME/cache"', dir, "."), true);
    assert.equal(isRiskyCommand("rm -rf -- ~", dir, "."), true);
    assert.equal(isRiskyCommand("kill -KILL 9999", dir, "."), true);
    assert.equal(isRiskyCommand("docker compose down -v", dir, "."), true);
    assert.equal(isRiskyCommand("docker system prune -f", dir, "."), true);
  });

  test("isRiskyCommand applies target-name heuristic only to direct invocations, not benign transitive Make prereqs or nested npm scripts", () => {
    const dir = repo({
      Makefile: [
        "clean:",
        "\trm -rf build",
        "clean-test:",
        "\t@echo wiping test state",
        "clean-danger:",
        "\trm -rf /run/app",
        "test: clean",
        "\tgo test ./...",
        "ci:",
        "\t$(MAKE) clean",
        "\tgo test ./...",
        "test-danger: clean-danger",
        "\tgo test ./...",
        "test-kill:",
        "\t$(MAKE) reset-proc",
        "reset-proc:",
        "\tkill -9 1234",
      ].join("\n"),
      "package.json": JSON.stringify({
        name: "app",
        scripts: {
          cleanup: "rimraf dist",
          "reset-cache": "rm -rf .cache",
          "cleanup-danger": "docker compose down -v",
          test: "npm run cleanup && jest",
          verify: "npm run reset-cache && vitest run",
          "test-danger": "npm run cleanup-danger && jest",
        },
      }),
    });
    // Benign transitive Make prereq / recursive $(MAKE) and nested npm cleanup scripts are NOT risky.
    assert.equal(isRiskyCommand("make test", dir, "."), false);
    assert.equal(isRiskyCommand("make ci", dir, "."), false);
    assert.equal(isRiskyCommand("npm test", dir, "."), false);
    assert.equal(isRiskyCommand("npm run verify", dir, "."), false);

    // Direct destructive-named targets/scripts ARE still risky.
    assert.equal(isRiskyCommand("make clean-test", dir, "."), true);
    assert.equal(isRiskyCommand("make clean", dir, "."), true);
    assert.equal(isRiskyCommand("npm run cleanup", dir, "."), true);

    // Transitive bodies containing real destructive commands ARE still risky.
    assert.equal(isRiskyCommand("make test-danger", dir, "."), true);
    assert.equal(isRiskyCommand("make test-kill", dir, "."), true);
    assert.equal(isRiskyCommand("npm run test-danger", dir, "."), true);
  });

  test("checkOfflineStubs filters DOC_HOST in contactedHost fallback and empty CODEOWNERS fails blast-radius", () => {
    const dir = repo({
      ".github/CODEOWNERS": "# empty\n",
      "src/index.ts": "export const x = 1;\n",
    });
    const cov = checkCodeownersCoverage(dir, listFiles(dir, { includeHidden: true }));
    assert.equal(cov.outcome, "not_met");
    assert.equal(cov.rulesCount, 0);

    const stubCheck = checkOfflineStubs({
      classification: makeClassification({ component: "root", archetype: "service", externalApis: ["https://api.example.com"] }),
      policy: componentPolicy(null, "root"),
      tree: dir,
      files: listFiles(dir),
      networkOff: true,
      offlineTestPassed: false,
      offlineTestOutput: "See https://jestjs.io/docs/getting-started\nError: getaddrinfo ENOTFOUND",
    });
    assert.equal(stubCheck.outcome, "not_met");
    assert.equal(stubCheck.details.contactedHost, null);
  });
});
