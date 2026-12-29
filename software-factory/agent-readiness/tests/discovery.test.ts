import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { buildProfile, classifyComponentArchetype, classifyProfileArchetypes, detectBackingStores, detectExternalApis, discoverLayout } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { loadPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { capCutFolders, capCutReason, sampledScope } from "../skill/agent-readiness/scripts/lib/scope.ts";
import { listFiles, listFilesScoped } from "../skill/agent-readiness/scripts/lib/util.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric(latestRubricVersion());

function tree(files: Record<string, string>, opts: { git?: boolean } = {}): string {
  const dir = join(mkdtempSync(join(tmpdir(), "readiness-discovery-")), "repo");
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

// The shape of open-telemetry/opentelemetry-demo: a root package.json with only markdownlint, and
// services in many languages under src/, some Python ones with only a requirements.txt.
const otelDemo: Record<string, string> = {
  "package.json": JSON.stringify({ name: "opentelemetry-demo", private: true, devDependencies: { "markdownlint-cli": "^0.50.0" } }),
  "package-lock.json": "{}",
  "README.md": "# Demo\n",
  "src/agent/requirements.txt": "openai==1.0.0\n",
  "src/agent/run.py": "print('agent')\n",
  "src/load-generator/requirements.txt": "locust==2.0.0\n",
  "src/load-generator/locustfile.py": "print('load')\n",
  "src/flagd-ui/mix.exs": "defmodule FlagdUi.MixProject do\n  def project, do: [app: :flagd_ui, version: \"0.1.0\"]\nend\n",
  "src/flagd-ui/mix.lock": "%{}\n",
  "src/flagd-ui/lib/flagd_ui.ex": "defmodule FlagdUi do\nend\n",
  "src/checkout/go.mod": "module checkout\n\ngo 1.22\n",
  "src/checkout/main.go": "package main\n",
  "src/payment/package.json": JSON.stringify({ name: "payment", scripts: { test: "node --test" } }),
  "src/payment/package-lock.json": "{}",
  "src/payment/index.js": "module.exports = 1;\n",
  "src/telemetry-docs/requirements.txt": "mkdocs==1.6.0\n",
  "src/telemetry-docs/mkdocs.yml": "site_name: docs\n",
};

describe("polyglot monorepo discovery", () => {
  test("requirements-only Python and Elixir services next to a tooling-only root are components, and the root isn't", () => {
    const { components, satellites } = layout(tree(otelDemo));
    const byPath = new Map(components.map((c) => [c.path, c]));
    assert.equal(byPath.get("src/agent")?.stack, "pip");
    assert.equal(byPath.get("src/load-generator")?.stack, "pip");
    assert.equal(byPath.get("src/flagd-ui")?.stack, "elixir");
    assert.equal(byPath.get("src/flagd-ui")?.lockfile, "src/flagd-ui/mix.lock");
    assert.match(byPath.get("src/flagd-ui")!.notAssessedReason!, /Elixir/);
    assert.equal(byPath.get("src/checkout")?.stack, "go");
    assert.equal(byPath.get("src/payment")?.stack, "npm");
    assert.equal(byPath.has("."), false, "a root with only markdownlint can't take the repo's changes and set its level");
    assert.equal(byPath.has("src/telemetry-docs"), false, "a requirements.txt with no Python next to it is a docs build, not a service");
    const root = satellites.find((s) => s.path === ".");
    assert.match(root!.reason, /only repo tooling \(markdownlint-cli\)/);
  });

  test("a root package with dependencies, a test script or source of its own stays a component", () => {
    const extras: Record<string, string>[] = [
      { "package.json": JSON.stringify({ name: "app", dependencies: { express: "4.0.0" } }) },
      { "package.json": JSON.stringify({ name: "app", scripts: { test: "node --test" } }) },
      { "package.json": JSON.stringify({ name: "app" }), "lib/index.js": "module.exports = 1;\n" },
    ];
    for (const extra of extras) {
      const { components } = layout(tree({ ...otelDemo, ...extra }));
      assert.ok(components.some((c) => c.path === "."), Object.keys(extra).join(", "));
    }
  });

  test("next to a Python root, a nested requirements-only folder is still part of it", () => {
    const { components } = layout(tree({ "pyproject.toml": "[project]\nname = \"app\"\n", "app/main.py": "x = 1\n", "scripts/requirements.txt": "requests==2.0.0\n", "scripts/tool.py": "x = 1\n" }));
    assert.deepEqual(components.map((c) => c.path), ["."]);
  });

  test("a Python docs build under docs/ is a satellite, not a component that has no tests", () => {
    const { components, satellites } = layout(tree({ ...otelDemo, "docs/requirements.txt": "sphinx==7.0.0\n", "docs/conf.py": "project = 'x'\n" }));
    assert.equal(components.some((c) => c.path === "docs"), false);
    assert.match(satellites.find((s) => s.path === "docs")!.reason, /documentation build/);
  });
});

// The shape of a shallow torvalds/linux clone: huge deep trees that sort first (arch, drivers), core
// folders after them (fs, kernel, mm), and a Python docs build under Documentation/.
function kernelShaped(): Record<string, string> {
  const files: Record<string, string> = {
    "Makefile": "all:\n",
    "Documentation/sphinx/requirements.txt": "sphinx==7.0.0\n",
    "Documentation/sphinx/kerneldoc.py": "x = 1\n",
    "fs/ext4/inode.c": "int x;\n",
    "kernel/sched/core.c": "int x;\n",
    "mm/slab.c": "int x;\n",
  };
  for (let i = 0; i < 30; i++) files[`arch/x86/kernel/cpu/f${i}.c`] = "int x;\n";
  for (let i = 0; i < 30; i++) files[`drivers/gpu/drm/amd/f${i}.c`] = "int x;\n";
  return files;
}

describe("a file cap on a large tree", () => {
  test("the listing drops the deepest files of every folder, not whole folders that sort late, and names what it cut", () => {
    const dir = tree(kernelShaped());
    const { files, cut } = listFilesScoped(dir, { maxFiles: 20 });
    assert.equal(files.length, 20);
    for (const f of ["fs/ext4/inode.c", "kernel/sched/core.c", "mm/slab.c", "Documentation/sphinx/kerneldoc.py"]) assert.ok(files.includes(f), `${f} is listed`);
    assert.deepEqual(cut, ["arch", "drivers"]);
    assert.deepEqual(files, [...files].sort((a, b) => (a.split("/").join("\0") < b.split("/").join("\0") ? -1 : 1)), "files come back in a depth-first walk's order");
    assert.deepEqual(listFilesScoped(dir).cut, [], "under the cap nothing is cut");
  });

  test("a folder the cap cut short is listed with its share of changes, and the report's sampled scope names it", () => {
    const dir = tree(kernelShaped(), { git: true });
    const profile = buildProfile(dir, dir, rubric, "HEAD", 20);
    const cut = profile.components.filter((c) => c.notAssessedReason === capCutReason(20));
    assert.deepEqual(cut.map((c) => c.path), ["arch", "drivers"]);
    assert.deepEqual(cut.map((c) => c.changeShare), [0.455, 0.455], "their changes come from git, not the capped listing, as shares of every change");
    const sphinx = profile.components.find((c) => c.path === "Documentation/sphinx");
    assert.ok(sphinx && sphinx.changeShare < 0.1, "the docs build no longer gets every change");
    const audit = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
    audit.profile = { ...profile, scope: { boundMinutes: 3, files: 20, fileCap: 20, secrets: { scanned: 20, total: 20 }, assetHistory: { read: 0, total: 0 } } };
    assert.equal(sampledScope(audit), "the scan stopped at 20 files, before it listed everything in arch and drivers, which aren't assessed");
    assert.deepEqual(capCutFolders(audit), ["arch", "drivers"], "the scan's log names the same folders");
    assert.deepEqual(capCutFolders({ profile: { ...audit.profile, scope: { ...audit.profile.scope!, fileCap: null } } }), []);
  });
});

describe("native mobile apps and Xcode projects", () => {
  const xcode = (dir: string) => ({
    [`${dir}Pantry.xcodeproj/project.pbxproj`]: "// !$*UTF8*$!\n{ objects = { }; }\n",
    [`${dir}Pantry.xcodeproj/project.xcworkspace/contents.xcworkspacedata`]: "<Workspace/>\n",
    [`${dir}Pantry/AppDelegate.swift`]: "import UIKit\n",
    [`${dir}PantryTests/PantryTests.swift`]: "import XCTest\n",
    [`${dir}Pods/Alamofire/Source/AF.swift`]: "public enum AF {}\n",
    [`${dir}Podfile`]: "pod 'Alamofire'\n",
  });

  test("an Xcode project at the root is one component named after it, with its target folders and Pods/ inside it", () => {
    const { components } = layout(tree(xcode("")));
    assert.deepEqual(components.map((c) => [c.id, c.path, c.stack, c.manifest]), [["Pantry", ".", "xcode", "Pantry.xcodeproj/project.pbxproj"]]);
    assert.match(components[0].notAssessedReason!, /it needs macOS with Xcode.*blocked on this machine rather than broken\. Read from its files without running anything: it has a Podfile and no committed Podfile\.lock; no \.xcode-version pins the Xcode version$/);
  });

  test("a Gemfile next to an Xcode project is its fastlane or CocoaPods tooling, not the component (kickstarter/ios-oss@2090757)", () => {
    const { components } = layout(tree({ ...xcode(""), Gemfile: "source 'https://rubygems.org'\ngem 'fastlane'\n", "Gemfile.lock": "GEM\n", "Library/Format.swift": "struct Format {}\n" }));
    assert.deepEqual(components.map((c) => [c.id, c.stack]), [["Pantry", "xcode"]]);
  });

  test("a native ios/ app next to a backend is a component; under a React Native or Flutter project it stays the shell", () => {
    const native = layout(tree({ ...xcode("ios/"), "backend/go.mod": "module backend\n\ngo 1.22\n", "backend/main.go": "package main\n" }));
    assert.deepEqual(native.components.map((c) => [c.id, c.stack]).sort(), [["backend", "go"], ["ios", "xcode"]]);
    assert.deepEqual(native.satellites, []);
    const roots: Record<string, string>[] = [{ "package.json": JSON.stringify({ name: "app", dependencies: { "react-native": "0.76.0" } }), "package-lock.json": "{}" }, { "pubspec.yaml": "name: app\n" }];
    for (const root of roots) {
      const shell = layout(tree({ ...xcode("ios/"), ...root }));
      assert.ok(!shell.components.some((c) => c.stack === "xcode"), "no Xcode component");
      assert.deepEqual(shell.satellites.map((s) => s.path), ["ios"]);
    }
  });
});

describe("component archetype classification (D3=A)", () => {
  test("classifies pure libraries as exempt: library_component even when devDependencies hold vite/react-dom and scripts hold dev/preview", () => {
    const dir = tree({
      "package.json": JSON.stringify({
        name: "state-lib",
        exports: "./dist/index.js",
        types: "./dist/index.d.ts",
        devDependencies: { vite: "5.0.0", "react-dom": "19.0.0" },
        scripts: { dev: "vite", preview: "vite preview", test: "vitest run" },
      }),
      "package-lock.json": "{}",
      "src/index.ts": "export const create = () => 1;\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const cls = classifyComponentArchetype(dir, profile.components[0], listFiles(dir, { includeHidden: true }));
    assert.equal(cls.archetype, "library");
    assert.equal(cls.exempt, "library_component");
    assert.equal(cls.requiresServiceGates, false);
  });

  test("classifies cli, service, app, policy overrides, and genuinely ambiguous components with settleBy", () => {
    const cliDir = tree({
      "package.json": JSON.stringify({ name: "my-cli", bin: { mycli: "./bin/cli.js" }, scripts: { test: "node --test" } }),
      "package-lock.json": "{}",
      "bin/cli.js": "#!/usr/bin/env node\n",
    });
    const cliProfile = buildProfile(cliDir, cliDir, rubric);
    const cliCls = classifyComponentArchetype(cliDir, cliProfile.components[0], listFiles(cliDir, { includeHidden: true }));
    assert.equal(cliCls.archetype, "cli");
    assert.equal(cliCls.requiresServiceGates, false);

    const svcDir = tree({
      "package.json": JSON.stringify({
        name: "billing-svc",
        dependencies: { fastify: "5.0.0", pg: "8.13.0", stripe: "14.0.0", axios: "1.7.0" },
        scripts: { start: "node server.js", test: "node --test" },
      }),
      "package-lock.json": "{}",
      "migrations/001.sql": "CREATE TABLE invoices (id INT);\n",
      "server.js": "export const run = () => {};\n",
    });
    const svcFiles = listFiles(svcDir, { includeHidden: true });
    const svcProfile = buildProfile(svcDir, svcDir, rubric);
    const svcCls = classifyComponentArchetype(svcDir, svcProfile.components[0], svcFiles);
    assert.equal(svcCls.archetype, "service");
    assert.equal(svcCls.exempt, null);
    assert.equal(svcCls.requiresServiceGates, true);
    assert.deepEqual(detectBackingStores(svcDir, svcProfile.components[0], svcFiles), ["postgres"]);
    assert.deepEqual(detectExternalApis(svcDir, svcProfile.components[0], svcFiles), ["stripe"]);

    const appDir = tree({
      "package.json": JSON.stringify({ name: "portal", dependencies: { next: "15.0.0", "react-dom": "19.0.0" }, scripts: { dev: "next dev", test: "vitest run" } }),
      "package-lock.json": "{}",
      "next.config.mjs": "export default {};\n",
    });
    const appProfile = buildProfile(appDir, appDir, rubric);
    assert.equal(classifyComponentArchetype(appDir, appProfile.components[0], listFiles(appDir, { includeHidden: true })).archetype, "app");

    const ambiguousDir = tree({
      "package.json": JSON.stringify({
        name: "dual-pkg",
        exports: "./dist/index.js",
        dependencies: { express: "4.21.0" },
        scripts: { test: "node --test" },
      }),
      "package-lock.json": "{}",
      "Dockerfile": "FROM node:22\nEXPOSE 3000\nCMD [\"node\", \"server.js\"]\n",
    });
    const ambFiles = listFiles(ambiguousDir, { includeHidden: true });
    const ambProfile = buildProfile(ambiguousDir, ambiguousDir, rubric);
    const ambCls = classifyComponentArchetype(ambiguousDir, ambProfile.components[0], ambFiles);
    assert.equal(ambCls.archetype, "undetermined");
    assert.equal(ambCls.settleBy?.kind, "fix_map");
    assert.match(ambCls.settleBy?.text ?? "", /policy\.json/);

    // Policy override settles the ambiguous component cleanly.
    mkdirSync(join(ambiguousDir, ".agent-readiness"), { recursive: true });
    writeFileSync(
      join(ambiguousDir, ".agent-readiness/policy.json"),
      JSON.stringify({ schema: "agent-readiness/policy@1", components: { "dual-pkg": { archetype: "library" } } }),
    );
    const settled = classifyProfileArchetypes(ambiguousDir, ambProfile, ambFiles, [], loadPolicy(ambiguousDir, ambProfile))["dual-pkg"];
    assert.equal(settled.archetype, "library");
    assert.equal(settled.source, "policy");
    assert.equal(settled.exempt, "library_component");
  });
});
