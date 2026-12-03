import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { discoverContract, makeTestTarget } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { assignShares, normRelPath, unquoteGitPath } from "../skill/agent-readiness/scripts/lib/discover/ownership.ts";
import type { ChangeCounts, Satellite } from "../skill/agent-readiness/scripts/lib/discover/ownership.ts";
import { ecosystemOf } from "../skill/agent-readiness/scripts/lib/languages/index.ts";
import { buildProfile, discoverLayout } from "../skill/agent-readiness/scripts/lib/profile.ts";
import type { Component } from "../skill/agent-readiness/scripts/lib/types.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { listFiles } from "../skill/agent-readiness/scripts/lib/util.ts";
import { fixtureNames, materialize } from "../support/tools/fixture.ts";

const rubric = loadRubric(latestRubricVersion());
const older = loadRubric("2026-11-beta");

function tree(files: Record<string, string>, opts: { git?: boolean } = {}): string {
  const dir = join(mkdtempSync(join(tmpdir(), "readiness-placement-")), "repo");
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

const layout = (dir: string) => discoverLayout(dir, listFiles(dir, { includeHidden: true }), "repo");
const node = (name: string, scripts: Record<string, string> = { test: "node --test" }) => JSON.stringify({ name, version: "1.0.0", scripts });

describe("every manifest is placed", () => {
  test("in every fixture, each folder holding a manifest is placed exactly once, and none is left unplaced", () => {
    for (const name of fixtureNames()) {
      const repo = materialize(name);
      const { units } = layout(repo);
      const paths = units.map((u) => u.path);
      assert.equal(new Set(paths).size, paths.length, `${name}: a folder placed twice`);
      assert.deepEqual(units.filter((u) => u.placement === "unplaced").map((u) => u.manifest), [], name);
      for (const u of units) if (u.placement === "member" || u.placement === "satellite") assert.ok(u.of === undefined || paths.includes(u.of) || u.of === ".", `${name}: ${u.path} belongs to ${u.of}, which isn't placed`);
    }
  });

  test("a manifest under vendored or test-data folders is excluded, and one inside a project's build is a member of it", () => {
    const { units } = layout(tree({ "go.mod": "module app\n\ngo 1.22\n", "main.go": "package main\n", "testdata/proj/package.json": node("proj"), "scripts/requirements.txt": "x==1\n", "scripts/tool.py": "x = 1\n" }));
    const by = Object.fromEntries(units.map((u) => [u.path, [u.placement, u.of ?? null]]));
    assert.deepEqual(by["testdata/proj"], ["excluded", null]);
    assert.deepEqual(by["."], ["component", null]);
  });
});

describe("nested modules", () => {
  test("every go.mod is a module of its own; one under a hint folder is a satellite whose manifest is its go.mod", () => {
    const { components, satellites } = layout(tree({ "go.mod": "module ledger\n\ngo 1.22\n", "ledger.go": "package ledger\n", "exp/go.mod": "module ledger/exp\n\ngo 1.22\n", "exp/batch.go": "package exp\n", "benchmarks/go.mod": "module ledger/benchmarks\n\ngo 1.22\n", "benchmarks/apex_test.go": "package benchmarks\n" }));
    assert.deepEqual(components.map((c) => [c.path, c.manifest]), [[".", "go.mod"], ["exp", "exp/go.mod"]]);
    assert.deepEqual(satellites.map((s) => [s.path, s.manifest]), [["benchmarks", "benchmarks/go.mod"]]);
  });

  test("a go.mod with no Go source under it only keeps its folder out of the module, so it is no component", () => {
    const { components, units } = layout(tree({ "go.mod": "module zap\n\ngo 1.22\n", "zap.go": "package zap\n", "assets/go.mod": "module zap/assets\n", "assets/logo.png": "png" }));
    assert.deepEqual(components.map((c) => c.path), ["."]);
    assert.deepEqual(units.find((u) => u.path === "assets")?.placement, "member");
  });

  test("a nested crate outside any workspace is a component; a workspace's members and the crates it excludes are not", () => {
    const lone = layout(tree({ "Cargo.toml": "[package]\nname = \"pricing\"\n", "src/lib.rs": "\n", "exp/Cargo.toml": "[package]\nname = \"exp\"\n", "exp/src/lib.rs": "\n" }));
    assert.deepEqual(lone.components.map((c) => c.path), [".", "exp"]);
    const ws = layout(tree({ "Cargo.toml": "[workspace]\nmembers = [\"crates/*\"]\nexclude = [\"crates/legacy\"]\n", "crates/core/Cargo.toml": "[package]\nname = \"core\"\n", "crates/core/src/lib.rs": "\n", "crates/legacy/Cargo.toml": "[package]\nname = \"legacy\"\n", "crates/legacy/src/lib.rs": "\n" }));
    assert.deepEqual(ws.components.map((c) => c.path), ["."]);
    assert.deepEqual(ws.units.filter((u) => u.path.startsWith("crates/")).map((u) => [u.path, u.placement, u.of]), [["crates/core", "member", "."], ["crates/legacy", "member", "."]]);
  });
});

describe("workspaces", () => {
  test("an app at the root of a pnpm workspace is a component beside the members, and members report the root lockfile", () => {
    const { components } = layout(tree({ "package.json": node("web-app"), "pnpm-workspace.yaml": "packages:\n  - packages/*\n", "pnpm-lock.yaml": "lockfileVersion: '9.0'\n", "src/index.js": "export {};\n", "packages/api/package.json": node("api"), "packages/api/src/index.js": "export {};\n" }));
    assert.deepEqual(components.map((c) => [c.path, c.lockfile]), [[".", "pnpm-lock.yaml"], ["packages/api", "pnpm-lock.yaml"]]);
  });

  test("members with no test script of their own are members of a root that runs the tests; a root that only runs its members' scripts is no component", () => {
    const runs = layout(tree({ "package.json": JSON.stringify({ name: "mono", workspaces: ["packages/*"], scripts: { test: "vitest" } }), "package-lock.json": "{}", "packages/cli/package.json": node("cli", {}), "packages/cli/src/a.test.ts": "\n", "packages/write/package.json": node("write") }));
    assert.deepEqual(runs.components.map((c) => c.path), [".", "packages/write"]);
    assert.deepEqual(runs.members.map((m) => [m.path, m.of]), [["packages/cli", "."]]);
    const delegates = layout(tree({ "package.json": JSON.stringify({ name: "mono", workspaces: ["packages/*"], scripts: { test: "npm run test --workspaces" } }), "package-lock.json": "{}", "scripts/lint.mjs": "\n", "packages/a/package.json": node("a") }));
    assert.deepEqual(delegates.components.map((c) => c.path), ["packages/a"]);
  });

  test("a root with tests of its own beside its members is a component, even when its test script runs the members'", () => {
    const { components } = layout(tree({ "package.json": JSON.stringify({ name: "servers", workspaces: ["src/*"], scripts: { test: "npm run test --workspaces", "test:scripts": "node --test scripts/" } }), "package-lock.json": "{}", "scripts/verify.mjs": "\n", "scripts/verify.test.mjs": "\n", "src/a/package.json": node("a") }));
    assert.deepEqual(components.map((c) => c.path), [".", "src/a"]);
  });

  test("a Lerna monorepo with no workspaces field takes its packages from lerna.json", () => {
    const { components } = layout(tree({ "package.json": JSON.stringify({ name: "mono", scripts: { test: "lerna run test" } }), "package-lock.json": "{}", "lerna.json": JSON.stringify({ packages: ["packages/*"] }), "packages/a/package.json": node("a"), "packages/b/package.json": node("b") }));
    assert.deepEqual(components.map((c) => c.path), ["packages/a", "packages/b"]);
  });

  test("a committed build folder with its own lockfile is a project; build output without one isn't", () => {
    const dir = tree({ "services/build/package.json": node("build"), "services/build/package-lock.json": "{}", "services/build/src/index.js": "\n", "web/package.json": node("web"), "web/package-lock.json": "{}", "web/dist/package.json": node("bundle") }, { git: true });
    const profile = buildProfile(dir, dir, rubric);
    assert.deepEqual(profile.components.map((c) => c.path).sort(), ["services/build", "web"]);
    assert.ok(profile.components.find((c) => c.path === "services/build")!.changes > 0, "a component under build/ owns its own changes");
  });
});

describe("folder-name hints and shares", () => {
  const plugins = { "package.json": JSON.stringify({ name: "mono", workspaces: ["packages/*", "plugins/*"] }), "package-lock.json": "{}", "packages/core/package.json": node("core"), "packages/core/index.js": "\n", "plugins/auth/package.json": node("auth"), "plugins/auth/a.js": "\n", "plugins/auth/b.js": "\n", "plugins/cache/package.json": node("cache"), "plugins/cache/a.js": "\n", "plugins/cache/b.js": "\n" };

  test("a plugins/ folder holding most of the changes stays components; without the history, or under 2026-11-beta, the hint demotes it", () => {
    const dir = tree(plugins, { git: true });
    assert.deepEqual(buildProfile(dir, dir, rubric).components.map((c) => c.path), ["packages/core", "plugins/auth", "plugins/cache"]);
    assert.deepEqual(buildProfile(dir, dir, older).components.map((c) => c.path), ["packages/core"]);
    assert.deepEqual(layout(dir).components.map((c) => c.path), ["packages/core"]);
  });

  test("shares are of every counted change, and what no component or satellite holds is the unowned share", () => {
    const dir = tree({ "app/package.json": node("app"), "app/package-lock.json": "{}", "app/a.js": "\n", "app/b.js": "\n", "docs/guide.md": "#\n", "README.md": "#\n", "examples/demo/package.json": node("demo"), "examples/demo/package-lock.json": "{}" }, { git: true });
    const profile = buildProfile(dir, dir, rubric);
    const app = profile.components.find((c) => c.path === "app")!;
    const demo = profile.satellites.find((s) => s.path === "examples/demo")!;
    assert.equal(profile.ownership!.changes, 6, "lockfiles don't count");
    assert.deepEqual([app.changeShare, demo.changeShare, profile.ownership!.unownedShare], [0.5, 0.167, 0.333]);
    assert.deepEqual([...profile.ownership!.unownedTop].sort(), ["README.md", "docs/"]);
    assert.equal(buildProfile(dir, dir, older).components.find((c) => c.path === "app")!.changeShare, 1, "2026-11-beta's shares are of owned changes");
  });

  test("weighty examples, benchmarks, tooling, scripts, docs and website stay satellites even above 50% of changes", () => {
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ name: "mono", workspaces: ["packages/*", "examples/*", "benchmarks/*", "bench/*", "tooling/*", "scripts/*", "docs", "website"] }),
      "package-lock.json": "{}",
      "packages/core/package.json": node("core"),
      "packages/core/index.js": "\n",
      "examples/demo/package.json": node("demo"),
      "benchmarks/perf/package.json": node("perf"),
      "bench/micro/package.json": node("micro"),
      "tooling/lint/package.json": node("lint"),
      "scripts/release/package.json": node("release"),
      "docs/package.json": node("docs"),
      "website/package.json": node("website"),
      "packages/core-example/package.json": node("core-example"),
      "packages/core-benchmarks/package.json": node("core-benchmarks"),
    };
    for (const sat of ["examples/demo", "benchmarks/perf", "bench/micro", "tooling/lint", "scripts/release", "docs", "website", "packages/core-example", "packages/core-benchmarks"]) {
      for (let i = 0; i < 4; i++) files[`${sat}/f${i}.js`] = `export const x = ${i};\n`;
    }
    const dir = tree(files, { git: true });
    const profile = buildProfile(dir, dir, rubric);
    assert.deepEqual(profile.components.map((c) => c.path), ["packages/core"]);
    const sats = profile.satellites.map((s) => s.path).sort();
    assert.deepEqual(sats, ["bench/micro", "benchmarks/perf", "docs", "examples/demo", "packages/core-benchmarks", "packages/core-example", "scripts/release", "tooling/lint", "website"]);
  });

  test("tools/ stays a satellite beside a root component or without a test script, while a standalone tested tools/cli stays a component", () => {
    const withRootFiles: Record<string, string> = {
      "go.mod": "module app\n\ngo 1.22\n",
      "main.go": "package main\n",
      "tools/gen/package.json": node("gen"),
      "tools/gen/package-lock.json": "{}",
    };
    for (let i = 0; i < 8; i++) withRootFiles[`tools/gen/f${i}.js`] = `export const n = ${i};\n`;
    const withRootDir = tree(withRootFiles, { git: true });
    const withRootProfile = buildProfile(withRootDir, withRootDir, rubric);
    assert.deepEqual(withRootProfile.components.map((c) => c.path), ["."]);
    assert.deepEqual(withRootProfile.satellites.map((s) => s.path), ["tools/gen"]);
    assert.equal(withRootProfile.ownership!.unownedShare, 0);

    const noRootFiles: Record<string, string> = {
      "package.json": JSON.stringify({ name: "mono", workspaces: ["packages/*", "tools/*"] }),
      "package-lock.json": "{}",
      "packages/core/package.json": node("core"),
      "packages/core/index.js": "\n",
      "tools/codegen/package.json": node("codegen", { build: "node gen.js" }),
      "tools/cli/package.json": node("cli", { test: "node --test" }),
      "tools/cli/index.js": "\n",
    };
    const noRootDir = tree(noRootFiles, { git: true });
    const noRootProfile = buildProfile(noRootDir, noRootDir, rubric);
    assert.deepEqual(noRootProfile.components.map((c) => c.path).sort(), ["packages/core", "tools/cli"]);
    assert.deepEqual(noRootProfile.satellites.map((s) => s.path), ["tools/codegen"]);

    const manifestlessTools = layout(tree({
      "packages/a/package.json": node("a"),
      "packages/a/package-lock.json": "{}",
      "packages/b/package.json": node("b"),
      "packages/b/package-lock.json": "{}",
      "tools/gen.rb": "puts 1\n",
    }));
    assert.deepEqual(manifestlessTools.components.map((c) => c.path).sort(), ["packages/a", "packages/b"]);
    assert.deepEqual(manifestlessTools.satellites.map((s) => s.path), ["tools"]);
  });

  test("auxiliary Node packages alongside a primary non-Node project stay satellites while real locked frontends stay components", () => {
    const goDir = tree({
      "go.mod": "module svc\n\ngo 1.22\n",
      "main.go": "package main\n",
      "helper/package.json": JSON.stringify({ name: "helper", devDependencies: { prettier: "^3.0.0" } }),
      "docs/package.json": node("docs"),
      "docs/package-lock.json": "{}",
      "docs/index.md": "# docs\n",
      "ui/package.json": JSON.stringify({ name: "ui", dependencies: { svelte: "^5.0.0" }, scripts: { test: "vitest run" } }),
      "ui/package-lock.json": "{}",
      "ui/src/App.svelte": "<main/>\n",
    }, { git: true });
    const goProfile = buildProfile(goDir, goDir, rubric);
    assert.deepEqual(goProfile.components.map((c) => c.path).sort(), [".", "ui"]);
    assert.deepEqual(goProfile.satellites.map((s) => s.path).sort(), ["docs", "helper"]);

    const pyDir = tree({
      "pyproject.toml": '[project]\nname = "svc"\n',
      "src/svc/__init__.py": "\n",
      "lint-tools/package.json": JSON.stringify({ name: "lint-tools", devDependencies: { eslint: "^9.0.0", prettier: "^3.0.0" } }),
      "lint-tools/package-lock.json": "{}",
      "lint-tools/eslint.config.mjs": "export default [];\n",
    }, { git: true });
    const pyProfile = buildProfile(pyDir, pyDir, rubric);
    assert.deepEqual(pyProfile.components.map((c) => c.path), ["."]);
    assert.deepEqual(pyProfile.satellites.map((s) => s.path), ["lint-tools"]);

    const dotnetDir = tree({
      "Shop.slnx": '<Solution><Project Path="src/Shop/Shop.csproj" /></Solution>\n',
      "src/Shop/Shop.csproj": '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup></Project>\n',
      "src/Shop/Program.cs": "class Program {}\n",
      "package.json": JSON.stringify({ name: "e2e-harness", devDependencies: { "@playwright/test": "^1.48.0" }, scripts: { e2e: "playwright test" } }),
      "package-lock.json": "{}",
      "e2e/home.spec.ts": "export {};\n",
    }, { git: true });
    const dotnetProfile = buildProfile(dotnetDir, dotnetDir, rubric);
    assert.deepEqual(dotnetProfile.components.map((c) => [c.path, c.manifest]), [[".", "Shop.slnx"]]);
    assert.equal(dotnetProfile.satellites.some((s) => s.path === "."), false, "no colliding root satellite beside a root component");
  });
});

describe("change-share path attribution and unowned remainder", () => {
  const comp = (id: string, path: string): Component => ({ id, path, language: "ts", manifest: `${path}/package.json`, scripts: {}, changes: 0, changeShare: 0, assessed: true });

  test("unquoteGitPath and normRelPath handle git C-quoting, renames, backslashes, ./ prefixes and trailing slashes", () => {
    assert.equal(unquoteGitPath('"packages/i18n/caf\\303\\251.ts"'), "packages/i18n/café.ts");
    assert.equal(unquoteGitPath('"docs/file \\"q\\".md"'), 'docs/file "q".md');
    assert.equal(normRelPath('"packages/i18n/caf\\303\\251.ts"'), "packages/i18n/café.ts");
    assert.equal(normRelPath("packages/old/a.ts => packages/app/a.ts"), "packages/app/a.ts");
    assert.equal(normRelPath("packages/{old => app}/src/b.ts"), "packages/app/src/b.ts");
    assert.equal(normRelPath("./packages\\app//src/c.ts/"), "packages/app/src/c.ts");
    assert.equal(normRelPath("./"), ".");
  });

  test("git commits with non-ASCII and quoted paths under listed units leave 0 unowned share even when core.quotePath=true", () => {
    const dir = tree({
      "package.json": JSON.stringify({ name: "mono", workspaces: ["packages/*", "docs"] }),
      "package-lock.json": "{}",
      "packages/i18n/package.json": node("i18n"),
      "packages/i18n/src/café.ts": "export const x = 1;\n",
      "docs/package.json": node("docs", {}),
      "docs/日本語.md": "# ガイド\n",
    }, { git: true });
    execFileSync("git", ["config", "core.quotePath", "true"], { cwd: dir });
    writeFileSync(join(dir, "packages/i18n/src/café.ts"), "export const x = 2;\n");
    writeFileSync(join(dir, "docs/日本語.md"), "# ガイド v2\n");
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "commit", "-q", "-m", "update utf8 files"], { cwd: dir });

    const profile = buildProfile(dir, dir, rubric);
    assert.equal(profile.ownership!.unownedShare, 0);
    assert.deepEqual(profile.ownership!.unownedTop, []);
    assert.ok(profile.components.find((c) => c.path === "packages/i18n")!.changeShare > 0);
    assert.ok((profile.satellites.find((s) => s.path === "docs")!.changeShare ?? 0) > 0);
  });

  test("assignShares attributes normalized, renamed, cased, nested, member and excluded-unit paths with 0 unowned remainder", () => {
    const comps = [comp("app", "./packages/app/"), comp("nested", "packages/app/sub")];
    const satellites: Satellite[] = [
      { path: ".", manifest: "package.json", toolchain: "Node", reason: "root tooling" },
      { path: "x/", manifest: "x/package.json", toolchain: "Node", reason: "single-char satellite" },
    ];
    const counts: ChangeCounts = {
      byFile: new Map([
        ['"packages/app/caf\\303\\251.ts"', 2],
        ["packages/{old => app}/src/a.ts", 1],
        ["./packages\\app\\sub\\b.ts", 2],
        ["Packages/App/CaseMatch.ts", 1],
        ["lib/member/m.ts", 1],
        ["x/tool.ts", 2],
        ["README.md", 1],
      ]),
      total: 10,
      generated: new Map(),
    };
    const ownership = assignShares(comps, satellites, counts, rubric, {
      members: [{ path: "lib/member", manifest: "lib/member/package.json", of: "packages/app", reason: "covered by app" }],
    });
    assert.equal(ownership.unownedShare, 0);
    assert.equal(comps[0].changes, 5, "app gets quoted, renamed, cased and member changes");
    assert.equal(comps[1].changes, 2, "nested component wins over enclosing app");
    assert.equal(satellites[1].changeShare, 0.2, "1-char satellite x beats root satellite .");
    assert.equal(satellites[0].changeShare, 0.1, "root satellite . takes README.md");
  });

  test("files under excluded units (fixtures/, workspace exclusions) do not leak into unownedShare while truly unowned files still do", () => {
    const dir = tree({
      "package.json": JSON.stringify({ name: "mono", workspaces: ["packages/*", "!packages/legacy"] }),
      "package-lock.json": "{}",
      "packages/app/package.json": node("app"),
      "packages/app/index.js": "export const a = 1;\n",
      "packages/legacy/package.json": node("legacy"),
      "packages/legacy/old.js": "export const b = 1;\n",
      "fixtures/sample/package.json": node("sample"),
      "fixtures/sample/data.js": "export const c = 1;\n",
    }, { git: true });
    const profile = buildProfile(dir, dir, rubric);
    assert.equal(profile.ownership!.unownedShare, 0);
    assert.deepEqual(profile.ownership!.unownedTop, []);

    writeFileSync(join(dir, "orphan.md"), "unowned\n");
    execFileSync("git", ["add", "-A"], { cwd: dir });
    execFileSync("git", ["-c", "commit.gpgsign=false", "-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "commit", "-q", "-m", "add unowned file"], { cwd: dir });
    const withOrphan = buildProfile(dir, dir, rubric);
    assert.ok(withOrphan.ownership!.unownedShare > 0);
    assert.deepEqual(withOrphan.ownership!.unownedTop, ["orphan.md"]);
  });
});

describe("task runners and test extras", () => {
  test("a Make target that runs the tests through a target it depends on or calls is found, with its line", () => {
    assert.deepEqual(makeTestTarget(".PHONY: test\ntest:\n\tnpm run test:unit\n"), { target: "test", line: 2 });
    assert.deepEqual(makeTestTarget("all: build\n\ntest: lint unit\n\nunit:\n\t@go test ./...\n"), { target: "test", line: 3 });
    assert.deepEqual(makeTestTarget("check:\n\t$(MAKE) -s cover\ncover:\n\tpytest --cov\n"), { target: "check", line: 1 });
    assert.equal(makeTestTarget("test:\n\techo nothing here\n"), null);
    assert.equal(makeTestTarget("build:\n\tgo build ./...\n"), null);
  });

  test("a package with only a test:unit script, run by make test, gets make test as its test command", () => {
    const dir = tree({ "package.json": node("billing", { "test:unit": "node --test test/" }), "package-lock.json": "{}", Makefile: ".PHONY: test\ntest:\n\tnpm run test:unit\n", "test/a.test.js": "\n" });
    const test = discoverContract(buildProfile(dir, dir, rubric), dir, rubric, []).find((c) => c.kind === "test")!;
    assert.deepEqual([test.command, test.source], ["make test", "Makefile:2"]);
  });

  test("tox runs the tests when the repo configures it and declares pytest nowhere else, and the install adds tox", () => {
    const dir = tree({ "pyproject.toml": "[project]\nname = \"pricing\"\n", "tox.ini": "[testenv]\ndeps = pytest\ncommands = pytest test/\n", "src/pricing/__init__.py": "\n", "test/test_a.py": "\n" });
    const cmds = discoverContract(buildProfile(dir, dir, rubric), dir, rubric, []);
    assert.match(cmds.find((c) => c.kind === "test")!.command, /-m tox$/);
    assert.match(cmds.find((c) => c.kind === "install")!.command, / tox$/);
  });

  test("the install includes the optional-dependency extra that declares pytest", () => {
    const dir = tree({ "pyproject.toml": "[project]\nname = \"pricing\"\n\n[project.optional-dependencies]\ntest = [\"pytest>=8\"]\ndocs = [\"sphinx\"]\n", "src/pricing/__init__.py": "\n" });
    assert.match(ecosystemOf("pip")!.install(dir, ".", { ignoreScripts: false }).command, / -e '\.\[test\]'$/);
  });
});
