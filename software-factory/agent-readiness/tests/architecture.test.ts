import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { architectureGap, diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { environmentLimit } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { ContractCommand } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit } from "./helpers.ts";

// dotnet/command-line-api@1b0c04a on an Apple Silicon Mac (internal/coo64-release-run): `dotnet
// restore` passed, then the build and every test run failed. dotnet-suggest.Tests builds
// dotnet-suggest and EndToEndTestApp for $(NETCoreSdkPortableRuntimeIdentifier), the machine's own
// runtime, while their RuntimeIdentifiers list linux-x64 and no linux-arm64, and NuGet's restore
// never sees that reference's AdditionalProperties. A restore inside `dotnet build` fails the same
// way, so the audit's separate restore isn't the cause; on x64 the same commit is Level 2.
const NETSDK1047 = (project: string, path: string) =>
  `/usr/share/dotnet/sdk/12.0.100-alpha.1.26555.106/Sdks/Microsoft.NET.Sdk/targets/Microsoft.PackageDependencyResolution.targets(266,5): error NETSDK1047: Assets file '/work/artifacts/obj/${project}/project.assets.json' doesn't have a target for 'net10.0/linux-arm64'. Ensure that restore has run and that you have included 'net10.0' in the TargetFrameworks for your project. You may also need to include 'linux-arm64' in your project's RuntimeIdentifiers. [/work/src/${path}]`;
const BUILD = [
  "  System.CommandLine -> /work/artifacts/bin/System.CommandLine/Debug/net10.0/System.CommandLine.dll",
  "  dotnet-suggest -> /work/artifacts/bin/dotnet-suggest/Debug/net10.0/dotnet-suggest.dll",
  NETSDK1047("dotnet-suggest", "System.CommandLine.Suggest/dotnet-suggest.csproj"),
  "  System.CommandLine.Tests -> /work/artifacts/bin/System.CommandLine.Tests/Debug/net10.0/System.CommandLine.Tests.dll",
  "",
  "Build FAILED.",
  "",
  NETSDK1047("dotnet-suggest", "System.CommandLine.Suggest/dotnet-suggest.csproj"),
  "    0 Warning(s)",
  "    1 Error(s)",
  "",
  "Time Elapsed 00:00:05.68",
].join("\n");
const TEST = [
  "Passed!  - Failed:     0, Passed:    30, Skipped:     0, Total:    30, Duration: 81 ms - System.CommandLine.StaticCompletions.Tests.dll (net10.0)",
  "  dotnet-suggest -> /work/artifacts/bin/dotnet-suggest/Debug/net10.0/dotnet-suggest.dll",
  NETSDK1047("EndToEndTestApp", "System.CommandLine.Suggest.Tests/EndToEndTestApp/EndToEndTestApp.csproj"),
  NETSDK1047("dotnet-suggest", "System.CommandLine.Suggest/dotnet-suggest.csproj"),
].join("\n");

const cmd = (kind: ContractCommand["kind"]): ContractCommand => ({ id: `cmd-x-${kind}`, kind, component: "System.CommandLine", cwd: ".", command: `dotnet ${kind} --no-restore`, source: "readiness", reason: "x", timeoutSec: 60 });
const image = { where: "container" as const, image: "mcr.microsoft.com/dotnet/sdk:10.0", imageSource: "audit" as const };

describe("a failure only for this machine's CPU architecture is blocked here, not the repo's", () => {
  test("command-line-api's recorded build and test output on linux-arm64", () => {
    const build = diagnose(BUILD, false, "build", 1);
    assert.deepEqual(build, { cause: "unknown", detail: "1 Error(s)", architecture: { needs: "arm64", detail: "NETSDK1047: dotnet-suggest's restore has no net10.0/linux-arm64 target" } }, "the cause the audit recorded stays; the architecture is added to it");
    assert.equal(
      environmentLimit(image, cmd("build"), build, [], "arm64"),
      "the build failed on this machine's arm64 architecture (NETSDK1047: dotnet-suggest's restore has no net10.0/linux-arm64 target), so it can't show whether it passes on the x64 machines hosted CI uses",
    );
    const tests = diagnose(TEST, false, "test", 1);
    assert.deepEqual(tests.architecture, { needs: "arm64", detail: "NETSDK1047: EndToEndTestApp's restore has no net10.0/linux-arm64 target" });
    assert.match(environmentLimit(image, cmd("test"), tests, [], "arm64") ?? "", /^the test failed on this machine's arm64 architecture/);
    assert.match(environmentLimit({ ...image, imageSource: "repo" }, cmd("build"), build, [], "arm64") ?? "", /arm64 architecture/, "whoever picked the image, the CPU is this machine's");
  });

  test("on x64, the architecture hosted CI runs, the same error stays the repo's", () => {
    const x64 = BUILD.replaceAll("linux-arm64", "linux-x64");
    const d = diagnose(x64, false, "build", 1);
    assert.equal(d.architecture?.needs, "x64");
    assert.equal(environmentLimit(image, cmd("build"), d, [], "x64"), undefined);
    assert.equal(environmentLimit(image, cmd("build"), diagnose(BUILD, false, "build", 1), [], "x64"), undefined, "an x64 machine building for arm64 was asked to by the repo");
  });

  test("the blocked build and tests are the environment's, so the component is unproven here rather than Level 0", () => {
    const blocked = environmentLimit(image, cmd("build"), diagnose(BUILD, false, "build", 1), [], "arm64");
    assert.equal(attribute({ result: "fail", kind: "build", where: "container", summary: "1 Error(s)", diagnosis: diagnose(BUILD, false, "build", 1), blocked, outputTail: BUILD }, "audit")?.verdict, "environment");
    const audit = makeAudit({ components: [{ id: "app", share: 1, test: "fail", diagnosis: diagnose(TEST, false, "test", 1) }] });
    const row = audit.evidence.find((e) => e.kind === "test")!;
    row.blocked = environmentLimit(image, cmd("test"), row.diagnosis!, [], "arm64");
    const s = componentStates(audit, loadRubric(latestRubricVersion()), "app");
    assert.equal(s["clean.test"].state, "blocked");
    assert.match(s["clean.test"].reason, /arm64 architecture .*, a limit of the audit's environment rather than a repo defect$/);
  });

  test("other errors that name only this machine's architecture", () => {
    const needs = (out: string) => architectureGap(out)?.needs;
    assert.equal(needs("/usr/share/dotnet/sdk/10.0.404/Sdks/Microsoft.NET.Sdk/targets/Microsoft.NET.Sdk.FrameworkReferenceResolution.targets(493,5): error NETSDK1084: There is no application host available for the specified RuntimeIdentifier 'linux-musl-arm64'. [/work/src/App/App.csproj]"), "arm64");
    assert.equal(needs("Error: Cannot find module @rollup/rollup-linux-arm64-gnu. npm has a bug related to optional dependencies (https://github.com/npm/cli/issues/4828). Please try `npm i` again after removing both package-lock.json and node_modules directory."), "arm64");
    assert.equal(needs(`Error: You installed esbuild for another platform than the one you're currently using.\nThis won't work because esbuild is written with native code and needs to\ninstall a platform-specific binary executable.\n\nSpecifically the "@esbuild/darwin-arm64" package is present but this platform\nneeds the "@esbuild/linux-arm64" package instead.`), "arm64");
    assert.equal(needs("java.lang.UnsatisfiedLinkError: /tmp/libsqlite.so: /tmp/libsqlite.so: cannot open shared object file: No such file or directory (Possible cause: can't load AMD 64 .so on a AARCH64 platform)"), "arm64");
    assert.equal(needs("./tools/protoc: line 1: ./bin/protoc-gen-go: cannot execute binary file: Exec format error"), null, "a binary built for some other CPU, which the output doesn't name");
    assert.equal(environmentLimit(image, cmd("build"), diagnose("bash: ./bin/protoc-gen-go: cannot execute binary file: Exec format error", false, "build", 126), [], "arm64"), "the build failed on this machine's arm64 architecture (a program built for another CPU architecture couldn't start: exec format error), so it can't show whether it passes on the x64 machines hosted CI uses");
    assert.equal(environmentLimit(image, cmd("build"), diagnose("bash: ./bin/protoc-gen-go: cannot execute binary file: Exec format error", false, "build", 126), [], "x64"), undefined, "on x64 a binary for another CPU is the repo's");
  });

  test("errors that look alike but don't depend on the architecture stay the repo's", () => {
    assert.equal(architectureGap("error NETSDK1047: Assets file '/work/obj/project.assets.json' doesn't have a target for 'net9.0'. Ensure that restore has run and that you have included 'net9.0' in the TargetFrameworks for your project."), null, "a target framework the restore left out is the same on every machine");
    assert.equal(architectureGap("Error: Cannot find module 'left-pad'"), null);
    assert.equal(architectureGap("exec /work/scripts/start.sh: exec format error"), null, "Go's error for a script without a shebang line");
    assert.equal(diagnose("error CS0103: The name 'x' does not exist in the current context", false, "build").architecture, undefined);
  });
});
