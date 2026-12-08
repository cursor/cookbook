import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { ecosystemOf } from "../skill/agent-readiness/scripts/lib/languages/index.ts";
import { activeComponents } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { updateRoadmap } from "../skill/agent-readiness/scripts/lib/roadmap.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { ALL_COMPONENT_CONDS, ALL_REPO_CONDS, componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { Audit, Result } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit, reportFor } from "./helpers.ts";

const rubric = loadRubric(latestRubricVersion());

// Two components with the standard Level 2 evidence, and a lockfile row of their own for each.
function twoComponents(rows: Record<string, Result>, repoRow?: "pass" | "fail"): Audit {
  const audit = makeAudit({ components: [{ id: "api", share: 0.6, faults: "pass" }, { id: "web", share: 0.4, faults: "pass" }], ...(repoRow ? { lockfile: repoRow } : {}) });
  for (const [component, result] of Object.entries(rows)) {
    audit.evidence.push({ id: `ev-lock-${component}`, at: "2026-10-27T15:00:00.000Z", checkId: "bootstrap.cold_replay", condition: "lockfile", component, strength: "clean_replay", where: "container", result, summary: result === "fail" ? `${component}: no lockfile is committed` : "frozen install reproduced the lockfile" });
  }
  return audit;
}

const roadmapOf = (audit: Audit) => {
  const comps = audit.profile!.components;
  return updateRoadmap(null, { audit, rubric, components: comps, states: new Map(comps.filter((c) => c.assessed).map((c) => [c.id, componentStates(audit, rubric, c.id)])), active: activeComponents(rubric, comps, []), outcomes: audit.outcomes });
};

describe("the lockfile condition, per component", () => {
  test("is a component condition of the latest rubric", () => {
    assert.equal(rubric.conditions.lockfile.scope, "component");
    assert.ok(ALL_COMPONENT_CONDS.includes("lockfile"));
    assert.ok(!ALL_REPO_CONDS.includes("lockfile"));
  });

  test("one unpinned component fails only its own condition", () => {
    const audit = twoComponents({ api: "pass", web: "fail" });
    assert.equal(componentStates(audit, rubric, "api").lockfile.state, "met");
    assert.equal(componentStates(audit, rubric, "web").lockfile.state, "not_met");
    assert.equal(componentStates(audit, rubric, "web").lockfile.reason, "web: no lockfile is committed");
  });

  test("an audit replayed before the condition was per component reads its one repo row for every component", () => {
    const audit = twoComponents({}, "fail");
    for (const id of ["api", "web"]) assert.equal(componentStates(audit, rubric, id).lockfile.state, "not_met");
    const mixed = twoComponents({ api: "pass" }, "fail");
    assert.equal(componentStates(mixed, rubric, "api").lockfile.state, "met", "a component's own row outranks the repo's");
    assert.equal(componentStates(mixed, rubric, "web").lockfile.state, "not_met");
  });

  test("gates standard Level 2 under 2027-01 (D2=A) while staying non-gating under frozen 2026-12-beta", () => {
    const audit2027 = twoComponents({ api: "pass", web: "fail" });
    assert.deepEqual(reportFor(audit2027).components.included.map((c) => [c.id, c.level]), [["api", 2], ["web", 1]]);
    const audit2026 = twoComponents({ api: "fail", web: "fail" });
    audit2026.rubric = "2026-12-beta";
    assert.deepEqual(reportFor(audit2026).components.included.map((c) => [c.id, c.level]), [["api", 2], ["web", 2]]);
  });

  test("the roadmap keeps one repo item when every component fails alike, and names the component otherwise", () => {
    assert.deepEqual(roadmapOf(twoComponents({}, "fail")).roadmap.items.filter((i) => i.template === "lockfile").map((i) => i.id), ["lockfile:repo"]);
    const one = roadmapOf(twoComponents({ api: "pass", web: "fail" })).roadmap.items.filter((i) => i.template === "lockfile");
    assert.deepEqual(one.map((i) => [i.id, i.title]), [["lockfile:web", "Make web's install reproducible from a lockfile"]]);
  });

  test("the cold replay check names the components whose lockfile fails", () => {
    const row = (audit: Audit) => reportFor(audit).details.checks.find((c) => c.id === "bootstrap.cold_replay")!.result;
    assert.match(row(twoComponents({ api: "pass", web: "fail" })), /lockfile: web: web: no lockfile is committed/);
    assert.match(row(twoComponents({}, "fail")), /lockfile: lockfile fail/);
  });
});

describe("pip pins only with requirements.txt", () => {
  const unpinned = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "ar-pip-"));
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    return ecosystemOf("pip")!.unpinned(dir, ".");
  };
  const pyproject = "[project]\nname = 'calc'\ndependencies = ['requests>=2']\n";

  test("a pyproject.toml alone no longer counts as pinned", () => {
    assert.equal(unpinned({ "pyproject.toml": pyproject }), "pyproject.toml doesn't pin exact versions, and no pinned requirements.txt or lockfile is committed");
    assert.equal(unpinned({ "pyproject.toml": pyproject, "requirements.txt": "# none\n" }), "pyproject.toml doesn't pin exact versions, and no pinned requirements.txt or lockfile is committed");
  });

  test("a requirements.txt that pins every package with == still counts, beside a pyproject.toml or alone", () => {
    assert.equal(unpinned({ "pyproject.toml": pyproject, "requirements.txt": "requests==2.32.3\n" }), null);
    assert.equal(unpinned({ "requirements.txt": "requests==2.32.3\n-e .\n" }), null);
    assert.match(unpinned({ "requirements.txt": "requests>=2\n" }) ?? "", /doesn't pin exact versions for 1 of 1 packages/);
    assert.equal(unpinned({}), "no requirements file or lockfile");
  });
});

describe("D2 = A per-component lockfile rules across Maven, Gradle, and .NET", () => {
  const makeDir = (files: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "ar-d2a-"));
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, f)), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    return dir;
  };
  const check = (pm: "maven" | "gradle" | "nuget", files: Record<string, string>) => {
    const dir = makeDir(files);
    const eco = ecosystemOf(pm)!;
    return { ...eco.install(dir, ".", { ignoreScripts: false }), unpinned: eco.unpinned(dir, ".") };
  };

  test("Maven and Gradle keep fixed non-dynamic versions OR lockfile", () => {
    const fixedPom = "<project><dependencies><dependency><groupId>a</groupId><artifactId>b</artifactId><version>1.2.3</version></dependency></dependencies></project>";
    const rangePom = "<project><dependencies><dependency><groupId>a</groupId><artifactId>b</artifactId><version>[1.0,2.0)</version></dependency></dependencies></project>";
    assert.deepEqual([check("maven", { "pom.xml": fixedPom }).frozen, check("maven", { "pom.xml": fixedPom }).unpinned], [true, null]);
    assert.equal(check("maven", { "pom.xml": rangePom }).frozen, false);

    assert.equal(check("gradle", { "build.gradle.kts": 'dependencies { implementation("com.squareup.okio:okio:3.9.0") }\n' }).unpinned, null);
    assert.notEqual(check("gradle", { "build.gradle.kts": "", "gradle/libs.versions.toml": '[versions]\nokio = "3.+"\n' }).unpinned, null);
    assert.equal(check("gradle", { "build.gradle.kts": "", "gradle/libs.versions.toml": '[versions]\nokio = "3.+"\n', "gradle.lockfile": "" }).unpinned, null);
  });

  test(".NET accepts packages.lock.json OR exact pinned PackageReference / Directory.Packages.props with zero floating * versions", () => {
    const exactProj = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Serilog" Version="4.0.0" /><PackageReference Include="Xunit" Version="[2.9.3]" /></ItemGroup></Project>';
    const floatingProj = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Serilog" Version="4.*" /></ItemGroup></Project>';
    const rangeProj = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="Serilog" Version="[4.0.0, 5.0.0)" /></ItemGroup></Project>';
    const cpmProj = '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="System.CommandLine" /></ItemGroup></Project>';

    assert.deepEqual([check("nuget", { "src/App/App.csproj": exactProj }).frozen, check("nuget", { "src/App/App.csproj": exactProj }).unpinned], [true, null]);
    assert.equal(check("nuget", { "src/App/App.csproj": exactProj }).command, "dotnet restore");

    const lockedFloating = check("nuget", { "src/App/App.csproj": floatingProj, "src/App/packages.lock.json": "{}" });
    assert.deepEqual([lockedFloating.command, lockedFloating.frozen, lockedFloating.unpinned], ["dotnet restore --locked-mode", true, null]);

    const badFloat = check("nuget", { "src/App/App.csproj": floatingProj });
    assert.equal(badFloat.frozen, false);
    assert.match(badFloat.unpinned ?? "", /Serilog 4\.\*/);

    const badRange = check("nuget", { "src/App/App.csproj": rangeProj });
    assert.equal(badRange.frozen, false);
    assert.match(badRange.unpinned ?? "", /Serilog \[4\.0\.0, 5\.0\.0\)/);

    const cpmExact = check("nuget", {
      "Directory.Packages.props": '<Project><PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup><ItemGroup><PackageVersion Include="System.CommandLine" Version="2.0.0-beta4.22272.1" /></ItemGroup></Project>',
      "src/Cli/Cli.csproj": cpmProj,
    });
    assert.deepEqual([cpmExact.frozen, cpmExact.unpinned], [true, null]);
    assert.match(cpmExact.reason, /Directory\.Packages\.props/);

    const cpmFloating = check("nuget", {
      "Directory.Packages.props": '<Project><ItemGroup><PackageVersion Include="System.CommandLine" Version="2.0.*" /></ItemGroup></Project>',
      "src/Cli/Cli.csproj": cpmProj,
    });
    assert.equal(cpmFloating.frozen, false);
    assert.match(cpmFloating.unpinned ?? "", /System\.CommandLine 2\.0\.\*/);

    const arcadeProps = check("nuget", {
      "eng/Versions.props": '<Project><PropertyGroup><XUnitVersion>2.9.3</XUnitVersion></PropertyGroup></Project>',
      "src/Cli/Cli.csproj": '<Project Sdk="Microsoft.NET.Sdk"><ItemGroup><PackageReference Include="xunit" Version="$(XUnitVersion)" /></ItemGroup></Project>',
    });
    assert.deepEqual([arcadeProps.frozen, arcadeProps.unpinned], [true, null]);
  });
});
