import { readdirSync } from "node:fs";
import { basename, dirname, join, posix } from "node:path";
import { exists, listFiles, readText } from "../util.ts";
import { ciForPath, ciMakeTest, ciTaskRunnerTest, isMakeTestInvocation, isNonHermeticCommand, isRunnableCiCommand, splitLeadingEnv, workflowRank } from "./ci-helpers.ts";
import { namedAfter } from "./coverage.ts";
import { cLikeQuoted, cLikeSites } from "./jvm.ts";
import type { ContractContext, DraftCommand, Ecosystem, LanguageDef, ToolSetup } from "./language.ts";
import { universalToolchainPin } from "./toolchain-pins.ts";

// Microsoft's install script, pinned to a commit of dotnet/install-scripts and checked against its
// digest before it runs as root in the audit's container: the pattern the audit flags in a repo's
// own setup (a script piped from the network into a shell) never runs unchecked here. The commit is
// the one dot.net/v1/dotnet-install.sh served on Nov 27, 2026.
export const DOTNET_INSTALL_SCRIPT = {
  url: "https://raw.githubusercontent.com/dotnet/install-scripts/ee83f9c42135205be4e0503bd472b6f99c9b7d51/src/dotnet-install.sh",
  sha256: "082f7685e156738a1b2e2ed8381a621870d4ce8e8c59278034556f05c186eb2e",
};
const FETCH_INSTALL_SCRIPT = `curl -fsSL ${DOTNET_INSTALL_SCRIPT.url} -o /tmp/dotnet-install.sh && echo "${DOTNET_INSTALL_SCRIPT.sha256}  /tmp/dotnet-install.sh" | sha256sum -c --quiet -`;

// Owned by the Java, Kotlin and .NET group. C# projects built with the .NET SDK are scored.

const PROJECT = /\.(csproj|fsproj|vbproj)$/;
const SOLUTION = /\.slnx?$/;
const OUTPUT = /(^|\/)(bin|obj)\//;

// .NET Framework target monikers: net20 to net481. Modern .NET has a dot (net8.0).
const NETFX = /^net\d{2,3}$/;

// What makes a project build or run only on Windows, or null when the .NET SDK in a Linux
// container builds and tests it: "pre-SDK .NET Framework 4.8 format", "Windows Forms", "net48".
export function windowsOnly(text: string, packagesConfig: boolean): string | null {
  const sdkStyle = /<Project\b[^>]*\bSdk\s*=/.test(text) || /<Sdk\s+Name\s*=/.test(text) || /<Import\b[^>]*\bSdk\s*=/.test(text);
  const v = text.match(/<TargetFrameworkVersion>\s*v?([\d.]+)/)?.[1];
  if (!sdkStyle && (v || /schemas\.microsoft\.com\/developer\/msbuild\/2003/.test(text))) return `pre-SDK .NET Framework${v ? ` ${v}` : ""} format`;
  if (/<UseWindowsForms>\s*true/i.test(text)) return "Windows Forms";
  if (/<UseWPF>\s*true/i.test(text)) return "WPF";
  const tfms = [...text.matchAll(/<TargetFrameworks?>([^<]+)</g)].flatMap((m) => m[1].split(";").map((t) => t.trim()).filter(Boolean));
  if (tfms.length && tfms.every((t) => NETFX.test(t) || /-windows/.test(t))) return tfms.join(", ");
  if (packagesConfig) return "packages.config";
  return null;
}

const projectFiles = (tree: string, path: string) => listFiles(join(tree, path)).filter((f) => PROJECT.test(f) && !OUTPUT.test(f));

// The folder's projects that need Windows, relative to the folder, each with why.
export function windowsProjects(tree: string, path: string): { file: string; why: string }[] {
  return projectFiles(tree, path).flatMap((f) => {
    const why = windowsOnly(readText(join(tree, path, f)), exists(join(tree, path, dirname(f), "packages.config")));
    return why ? [{ file: f, why }] : [];
  });
}

// The projects a Linux container can build: every project unless some need Windows.
function portable(tree: string, path: string): string[] {
  const windows = new Set(windowsProjects(tree, path).map((p) => p.file));
  return projectFiles(tree, path).filter((f) => !windows.has(f));
}

// Projects that reference packages, each with whether a packages.lock.json sits next to it.
function projects(tree: string, path: string): { file: string; locked: boolean }[] {
  return portable(tree, path)
    .filter((f) => /<PackageReference\b/.test(readText(join(tree, path, f))))
    .map((f) => ({ file: f, locked: exists(join(tree, path, dirname(f), "packages.lock.json")) }));
}

const XML_COMMENT = /<!--[\s\S]*?-->/g;
const EXACT_NUGET_VERSION = /^\d+(?:\.\d+){1,3}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// Exact pinned NuGet version: 2..4 numeric segments with optional prerelease/build metadata, or
// NuGet's exact-match bracket form `[1.2.3]`. Rejects floating `*`, ranges, and unresolved props.
export function isExactNugetVersion(raw: string): boolean {
  const v = raw.trim();
  if (!v || v.includes("*") || v.includes(",") || v.includes("$(")) return false;
  if (v.startsWith("[") || v.startsWith("(") || v.endsWith("]") || v.endsWith(")")) {
    if (!v.startsWith("[") || !v.endsWith("]")) return false;
    return EXACT_NUGET_VERSION.test(v.slice(1, -1).trim());
  }
  return EXACT_NUGET_VERSION.test(v);
}

function stripXmlComments(text: string): string {
  return text.replace(XML_COMMENT, "");
}

function xmlAttr(attrs: string, name: string): string | null {
  const m = attrs.match(new RegExp(`(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i"));
  return m ? (m[1] ?? m[2] ?? "").trim() : null;
}

function xmlChild(body: string, name: string): string | null {
  const m = body.match(new RegExp(`<${name}\\b[^>]*>([^<]*)</${name}>`, "i"));
  return m ? m[1].trim() : null;
}

function collectMsbuildProps(text: string, props: Map<string, string>): void {
  const clean = stripXmlComments(text);
  for (const pg of clean.matchAll(/<PropertyGroup\b[^>]*>([\s\S]*?)<\/PropertyGroup>/gi)) {
    for (const m of pg[1].matchAll(/<([A-Za-z_][\w.-]*)\b[^>]*>([^<]*)<\/\1>/g)) {
      const val = m[2].trim();
      if (val) props.set(m[1].toLowerCase(), val);
    }
  }
}

function parseXmlItems(text: string, tag: string): { include: string | null; update: string | null; remove: string | null; version: string | null; versionOverride: string | null }[] {
  const clean = stripXmlComments(text);
  const re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, "gi");
  const out: { include: string | null; update: string | null; remove: string | null; version: string | null; versionOverride: string | null }[] = [];
  for (const m of clean.matchAll(re)) {
    const attrs = m[1] ?? "";
    const body = m[2] ?? "";
    out.push({
      include: xmlAttr(attrs, "Include"),
      update: xmlAttr(attrs, "Update"),
      remove: xmlAttr(attrs, "Remove"),
      version: xmlAttr(attrs, "Version") ?? (body ? xmlChild(body, "Version") : null),
      versionOverride: xmlAttr(attrs, "VersionOverride") ?? (body ? xmlChild(body, "VersionOverride") : null),
    });
  }
  return out;
}

function resolveMsbuildProp(raw: string, props: Map<string, string>): string {
  let cur = raw.trim();
  for (let i = 0; i < 8; i++) {
    const next = cur.replace(/\$\(([A-Za-z_][\w.-]*)\)/g, (full, name: string) => props.get(name.toLowerCase()) ?? full);
    if (next === cur) break;
    cur = next;
  }
  return cur.trim();
}

function ancestorDirs(path: string, projFile: string): string[] {
  const combined = posix.normalize(posix.join(path === "." ? "" : path, dirname(projFile)));
  if (!combined || combined === ".") return ["."];
  const parts = combined.split("/").filter(Boolean);
  const out = ["."];
  for (let i = 0; i < parts.length; i++) out.push(parts.slice(0, i + 1).join("/"));
  return out;
}

export interface DotnetPinStatus {
  locked: boolean;
  exactPinned: boolean;
  usesCpm: boolean;
  unpinned: { project: string; packageId: string; version: string }[];
}

// D2 = A: a .NET component is reproducibly pinned when every portable project referencing packages
// either has a committed packages.lock.json or pins every PackageReference (inline or via Central
// Package Management in Directory.Packages.props / MSBuild version props) to an exact version with
// zero floating `*` versions or open ranges.
export function dotnetPinStatus(tree: string, path: string): DotnetPinStatus {
  const all = projects(tree, path);
  if (all.length === 0) return { locked: true, exactPinned: true, usesCpm: false, unpinned: [] };
  if (all.every((p) => p.locked)) return { locked: true, exactPinned: true, usesCpm: false, unpinned: [] };

  let usesCpm = false;
  const unpinned: { project: string; packageId: string; version: string }[] = [];

  for (const proj of all) {
    if (proj.locked) continue;
    const dirs = ancestorDirs(path, proj.file);
    const props = new Map<string, string>();
    const cpm = new Map<string, string>();
    const globalRefs: { id: string; version: string | null }[] = [];

    const extraPropDirs = [...new Set([".", path])];
    for (const base of extraPropDirs) {
      for (const extra of ["eng/Versions.props", "build/Versions.props"]) {
        const full = join(tree, base, extra);
        if (exists(full)) collectMsbuildProps(readText(full), props);
      }
    }

    for (const d of dirs) {
      for (const name of ["Directory.Build.props", "Versions.props", "Directory.Packages.props", "Packages.props"]) {
        const full = join(tree, d, name);
        if (!exists(full)) continue;
        const text = readText(full);
        collectMsbuildProps(text, props);
        if (name === "Directory.Packages.props" || name === "Packages.props") {
          const clean = stripXmlComments(text);
          if (/<PackageVersion\b|<GlobalPackageReference\b|<ManagePackageVersionsCentrally>\s*true\s*</i.test(clean)) {
            usesCpm = true;
          }
          for (const item of parseXmlItems(text, "PackageVersion")) {
            if (item.remove) continue;
            const ids = (item.include ?? item.update ?? "").split(";").map((s) => s.trim()).filter(Boolean);
            for (const id of ids) {
              if (item.version !== null) cpm.set(id.toLowerCase(), item.version);
            }
          }
          for (const item of parseXmlItems(text, "GlobalPackageReference")) {
            if (item.remove) continue;
            const ids = (item.include ?? "").split(";").map((s) => s.trim()).filter(Boolean);
            for (const id of ids) globalRefs.push({ id, version: item.version });
          }
        }
      }
    }

    const projText = readText(join(tree, path, proj.file));
    collectMsbuildProps(projText, props);

    for (const ref of parseXmlItems(projText, "PackageReference")) {
      if (ref.remove) continue;
      if (!ref.include && !ref.update) continue;
      if (ref.update && !ref.include && ref.version === null && ref.versionOverride === null) continue;
      const ids = (ref.include ?? ref.update ?? "").split(";").map((s) => s.trim()).filter(Boolean);
      for (const id of ids) {
        const rawVer = ref.versionOverride ?? ref.version ?? cpm.get(id.toLowerCase()) ?? null;
        if (rawVer === null || !rawVer.trim()) {
          unpinned.push({ project: proj.file, packageId: id, version: "(unpinned)" });
          continue;
        }
        const resolved = resolveMsbuildProp(rawVer, props);
        if (!isExactNugetVersion(resolved)) {
          unpinned.push({ project: proj.file, packageId: id, version: resolved });
        }
      }
    }

    for (const g of globalRefs) {
      if (g.version === null || !g.version.trim()) {
        unpinned.push({ project: proj.file, packageId: g.id, version: "(unpinned)" });
        continue;
      }
      const resolved = resolveMsbuildProp(g.version, props);
      if (!isExactNugetVersion(resolved)) {
        unpinned.push({ project: proj.file, packageId: g.id, version: resolved });
      }
    }
  }

  return { locked: false, exactPinned: unpinned.length === 0, usesCpm, unpinned };
}

// The folder's projects its solutions list, relative to the folder, or null with no solution that
// lists one of them. A project outside them, such as a stale benchmark or Arcade's vendored eng/common
// tooling, isn't part of the repo's build.
function solutionProjects(tree: string, path: string): Set<string> | null {
  const listed = readdirSync(join(tree, path))
    .filter((n) => SOLUTION.test(n))
    .flatMap((n) => [...readText(join(tree, path, n)).matchAll(/<Project\s+Path="([^"]+)"|^Project\("[^"]*"\)\s*=\s*"[^"]*",\s*"([^"]+\.(?:cs|fs|vb)proj)"/gm)].map((m) => posix.normalize((m[1] ?? m[2]).replace(/\\/g, "/"))));
  const own = projectFiles(tree, path).filter((f) => listed.includes(f));
  return own.length ? new Set(own) : null;
}

const DOTNET_SAT = /^(?:samples?|examples?|demos?)$/i;
const isDotnetSatellite = (f: string) => f.split("/").slice(0, -1).some((s) => DOTNET_SAT.test(s));

function solutionHasWindowsNativeProjects(tree: string, path: string): boolean {
  return readdirSync(join(tree, path))
    .filter((n) => SOLUTION.test(n))
    .some((n) => /\.(?:vcxproj|wapproj|vdproj)\b/i.test(readText(join(tree, path, n))));
}

// What the repo's build covers: the projects its solution lists, or every project with no solution.
function inBuild(tree: string, path: string): (file: string) => boolean {
  const listed = solutionProjects(tree, path);
  return (f) => !listed || listed.has(f);
}

const buildWindows = (tree: string, path: string) => windowsProjects(tree, path).filter((p) => inBuild(tree, path)(p.file));

// What `dotnet` builds in a folder: nothing to name when the folder has one solution or project,
// else the one named after the folder, or the shortest name, as the scan names the component. A
// solution that also holds Windows-only projects can't be built whole on Linux, so the portable
// projects no other portable project references are named instead, and build the rest through
// their references.
function targets(tree: string, path: string): string[] {
  if (buildWindows(tree, path).length) {
    const own = portable(tree, path).filter(inBuild(tree, path));
    const referenced = new Set(own.flatMap((f) => [...readText(join(tree, path, f)).matchAll(/<ProjectReference\s+Include="([^"]+)"/g)].map((m) => posix.normalize(posix.join(dirname(f), m[1].replace(/\\/g, "/"))))));
    return own.filter((f) => !referenced.has(f)).sort().map((f) => ` ${f}`);
  }
  const names = readdirSync(join(tree, path)).filter((n) => SOLUTION.test(n) || PROJECT.test(n));
  const solutions = names.filter((n) => SOLUTION.test(n));
  const pool = solutions.length ? solutions : names;
  if (pool.length <= 1 && names.length <= 1) return [""];
  const folder = basename(path === "." ? tree : path).toLowerCase();
  const pick = pool.find((n) => n.replace(/\.\w+$/, "").toLowerCase() === folder) ?? [...pool].sort((a, b) => a.length - b.length || a.localeCompare(b))[0];
  return [pick ? ` ${pick}` : ""];
}

const each = (verb: string, on: string[], rest: string) => on.map((t) => `dotnet ${verb}${t}${rest}`).join(" && ");

const nuget: Ecosystem = {
  id: "nuget",
  label: "NuGet",
  lockfiles: ["packages.lock.json"],
  rule: "`dotnet restore --locked-mode` with a committed `packages.lock.json` next to every project that references packages, or exact pinned `PackageReference` / `Directory.Packages.props` versions with zero floating `*` or range versions",
  install: (tree, path) => {
    const status = dotnetPinStatus(tree, path);
    const on = targets(tree, path);
    if (status.locked) {
      return { command: each("restore", on, " --locked-mode"), reason: "locked restore from each project's packages.lock.json", frozen: true };
    }
    if (status.exactPinned) {
      return {
        command: each("restore", on, ""),
        reason: status.usesCpm ? "every package pins an exact version via Directory.Packages.props / PackageReference (no floating versions)" : "every PackageReference pins an exact version (no floating versions)",
        frozen: true,
      };
    }
    return { command: each("restore", on, ""), reason: "some projects have floating or unpinned package versions and no packages.lock.json, so the restore can't be frozen", frozen: false };
  },
  unpinned: (tree, path) => {
    const all = projects(tree, path);
    const status = dotnetPinStatus(tree, path);
    if (status.locked || status.exactPinned) return null;
    const badProjects = new Set(status.unpinned.map((u) => u.project));
    const sample = status.unpinned[0];
    return `${badProjects.size} of ${all.length} projects that reference packages ${badProjects.size === 1 ? "has" : "have"} floating or unpinned versions and no packages.lock.json (${sample.project}: ${sample.packageId} ${sample.version})`;
  },
};

// Only the folder's own files: a solution next to its projects' folders.
function soleProject(tree: string, manifest: string): boolean {
  const dirEntries = readdirSync(join(tree, dirname(manifest)));
  if (SOLUTION.test(manifest)) return dirEntries.filter((n) => SOLUTION.test(n)).length === 1;
  const ext = manifest.match(/\.\w+$/)![0];
  return dirEntries.filter((n) => n.endsWith(ext)).length === 1;
}

// The SDK lines the audit has an image for.
export const SDKS = [8, 9, 10];
const DEFAULT_SDK = 8;

function globalJson(tree: string, path: string): string | null {
  for (const dir of [path, "."]) {
    const f = join(tree, dir, "global.json");
    if (exists(f)) return dir === "." ? "global.json" : `${dir}/global.json`;
  }
  return null;
}

// The one SDK each pinned image ships (`dotnet --list-sdks` at the digest in IMAGES).
export const IMAGE_SDK: Record<number, string> = { 8: "8.0.428", 9: "9.0.321", 10: "10.0.404" };

type Version = [number, number, number];
const parse = (v: string): Version | null => {
  const m = v.match(/^(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const atLeast = (a: Version, b: Version) => a[0] !== b[0] ? a[0] > b[0] : a[1] !== b[1] ? a[1] > b[1] : a[2] >= b[2];

// Whether an installed SDK satisfies global.json's version under its rollForward policy, as the
// .NET host decides it. The default policy is `patch`: the same feature band (8.0.1xx), at that
// patch or later.
export function sdkSatisfies(installed: string, requested: string, rollForward = "patch"): boolean {
  const have = parse(installed);
  const want = parse(requested);
  if (!have || !want) return false;
  const band = (v: Version) => Math.floor(v[2] / 100);
  const sameMinor = have[0] === want[0] && have[1] === want[1];
  switch (rollForward) {
    case "disable":
      return installed === requested;
    case "patch":
    case "latestPatch":
      return sameMinor && band(have) === band(want) && have[2] >= want[2];
    case "feature":
    case "latestFeature":
      return sameMinor && atLeast(have, want);
    case "minor":
    case "latestMinor":
      return have[0] === want[0] && atLeast(have, want);
    case "major":
    case "latestMajor":
      return atLeast(have, want);
    default:
      return false;
  }
}

function sdkPin(tree: string, path: string): { version: string; rollForward: string } | null {
  const pin = globalJson(tree, path);
  if (!pin) return null;
  const text = readText(join(tree, pin));
  const version = text.match(/"version"\s*:\s*"([^"]+)"/)?.[1];
  return version ? { version, rollForward: text.match(/"rollForward"\s*:\s*"([^"]+)"/)?.[1] ?? "patch" } : null;
}

// The SDK global.json or universal version manager pins, else the newest target framework the projects name (net8.0, net9.0).
export function sdkFor(tree: string, path: string): number {
  const pin = globalJson(tree, path);
  const fromGlobal = pin ? Number(readText(join(tree, pin)).match(/"version"\s*:\s*"(\d+)\./)?.[1] ?? NaN) : NaN;
  const fromUni = Number(universalToolchainPin(tree, path, "dotnet")?.version.match(/^(\d+)(?:\.|$)/)?.[1] ?? NaN);
  const pinned = Number.isFinite(fromGlobal) ? fromGlobal : fromUni;
  const frameworks = portable(tree, path)
    .flatMap((f) => [...readText(join(tree, path, f)).matchAll(/<TargetFrameworks?>([^<]+)</g)].flatMap((m) => [...m[1].matchAll(/\bnet(\d+)\.\d/g)].map((x) => Number(x[1]))));
  const want = Number.isFinite(pinned) ? pinned : frameworks.length ? Math.max(...frameworks) : DEFAULT_SDK;
  return SDKS.find((v) => v >= want) ?? SDKS[SDKS.length - 1];
}

// VSTest prints one line per test project; Microsoft.Testing.Platform prints a summary.
export function dotnetTestCounts(output: string): { passed: number; failed: number; total: number } | null {
  const text = output.replace(/\x1b\[[0-9;]*m/g, "");
  const vstest = [...text.matchAll(/(?:Passed|Failed)!\s+-\s+Failed:\s+(\d+),\s+Passed:\s+(\d+),\s+Skipped:\s+(\d+),\s+Total:\s+(\d+)/g)];
  if (vstest.length) {
    let passed = 0;
    let failed = 0;
    for (const m of vstest) {
      failed += Number(m[1]);
      passed += Number(m[2]);
    }
    return { passed, failed, total: passed + failed };
  }
  const mtp = [...text.matchAll(/total:\s+(\d+)\s*\n\s*failed:\s+(\d+)\s*\n\s*succeeded:\s+(\d+)/g)];
  if (mtp.length) {
    let passed = 0;
    let failed = 0;
    for (const m of mtp) {
      failed += Number(m[2]);
      passed += Number(m[3]);
    }
    return { passed, failed, total: passed + failed };
  }
  const legacyTotal = [...text.matchAll(/^\s*Total tests:\s+(\d+)\s*$/gm)];
  if (legacyTotal.length) {
    const sum = (re: RegExp) => [...text.matchAll(re)].reduce((n, m) => n + Number(m[1]), 0);
    const passed = sum(/^\s*Passed:\s+(\d+)\s*$/gm);
    const failed = sum(/^\s*Failed:\s+(\d+)\s*$/gm);
    return { passed, failed, total: passed + failed };
  }
  if (/^Test Run (?:Failed|Aborted)\./m.test(text)) return { passed: 0, failed: 1, total: 1 };
  if (/No test is available in /i.test(text)) return { passed: 0, failed: 0, total: 0 };
  return null;
}

const isTest = (f: string) => /\.cs$/.test(f) && !OUTPUT.test(f) && (/(^|\/)[^/]*tests?(\/|$)/i.test(dirname(f)) || /(?:Tests?|Specs?)\.cs$/.test(f));
const isSource = (f: string) => /\.cs$/.test(f) && !isTest(f) && !OUTPUT.test(f) && !/(\.Designer|\.g|\.g\.i|AssemblyInfo|GlobalUsings)\.cs$/.test(f) && !/(^|\/)Migrations\//.test(f);

// A project `dotnet test` runs: one with the test SDK, a test framework or the testing platform.
// A folder without one has no tests to run, as a Node package without a test script has none.
const TEST_PROJECT = /<IsTestProject>\s*true|Include="(Microsoft\.NET\.Test\.Sdk|xunit(\.v3)?|NUnit|MSTest(\.TestFramework|\.Sdk)?|TUnit|Microsoft\.Testing\.Platform)"|Sdk="MSTest\.Sdk/i;

// The .NET majors the test projects run on, from target frameworks with no Condition, so a
// Windows-only net48 is left out.
export function testRuntimes(tree: string, path: string): number[] {
  const majors = new Set<number>();
  for (const f of testProjects(tree, path)) {
    for (const m of readText(join(tree, path, f)).matchAll(/<TargetFrameworks?>([^<]+)</g)) for (const t of m[1].matchAll(/\bnet(\d+)\.\d/g)) majors.add(Number(t[1]));
  }
  return [...majors].sort((a, b) => a - b);
}

export function aotProjects(tree: string, path: string): string[] {
  return portable(tree, path).filter((f) => /<PublishAot>\s*true\s*</i.test(readText(join(tree, path, f))));
}

// The Arcade SDK, which dotnet/* repos build with, makes a project named *.Tests, *.UnitTests or
// *.IntegrationTests a test project and adds its test packages itself, so its .csproj names none.
const ARCADE_TEST_NAME = /\.(Tests|UnitTests|IntegrationTests)\.(cs|fs|vb)proj$/;
const ARCADE = /Microsoft\.DotNet\.Arcade\.Sdk/;

function usesArcade(tree: string, path: string): boolean {
  const dirs = path === "." ? ["."] : [path, "."];
  return dirs.some((d) => ["global.json", "Directory.Build.props"].some((f) => exists(join(tree, d, f)) && ARCADE.test(readText(join(tree, d, f)))));
}

function hasTestProps(tree: string, path: string, proj: string): boolean {
  const root = join(tree, path);
  let cur = dirname(proj);
  while (true) {
    const props = join(root, cur === "." ? "" : cur, "Directory.Build.props");
    if (exists(props) && TEST_PROJECT.test(readText(props))) return true;
    if (cur === "." || cur === "") break;
    const next = dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  return false;
}

function testProjects(tree: string, path: string): string[] {
  const arcade = usesArcade(tree, path);
  return portable(tree, path).filter((f) => TEST_PROJECT.test(readText(join(tree, path, f))) || hasTestProps(tree, path, f) || (arcade && ARCADE_TEST_NAME.test(f)));
}

const DOTNET_TEST_CI = /^dotnet\s+test(?:\s|$)/;
const DOTNET_MAKE_RUNNER = /(?:\bdotnet|\$\(?DOTNET\)?)\s+test\b|\b(xunit|nunit|vstest)\b/i;
const WINDOWS_TFM_ARG = /(?:^|\s)(?:-f|--framework)(?:=|\s+)['"]?(?:net[1-4]\d+|[^\s'"]*-windows)['"]?(?:\s|$)/i;

type DotnetCiMatch =
  | { kind: "adopted"; command: string; source: string; env: Record<string, string>; reason: string }
  | { kind: "fallback_warning"; command: string; source: string };

function ciDotnetTest(tree: string, path: string, ctx?: ContractContext): DotnetCiMatch | null {
  const steps = ciForPath(ctx?.ci(), tree, path);
  if (!steps.length) return null;
  const runner = ciTaskRunnerTest(steps, tree, path, DOTNET_MAKE_RUNNER);
  if (runner?.runnable) {
    return { kind: "adopted", command: runner.command, source: runner.source, env: runner.env, reason: "the test command CI runs" };
  }
  for (const c of steps) {
    if (workflowRank(c.file) >= 3 || !isRunnableCiCommand(c.command)) continue;
    const { body } = splitLeadingEnv(c.command);
    if (!DOTNET_TEST_CI.test(body) || WINDOWS_TFM_ARG.test(body)) continue;
    const cmd = /--no-restore\b/.test(body) ? c.command.trim() : `${c.command.trim()} --no-restore`;
    return { kind: "adopted", command: cmd, source: `${c.file}:${c.line}`, env: c.env, reason: "the dotnet test command CI runs" };
  }
  if (runner) return { kind: "fallback_warning", command: runner.command, source: runner.source };
  return null;
}

function dotnetCommands(tree: string, path: string, ctx?: ContractContext): DraftCommand[] {
  const on = targets(tree, path);
  const windows = buildWindows(tree, path);
  const left = windows.length ? `; ${windows.map((p) => basename(p.file)).join(", ")} ${windows.length === 1 ? "needs" : "need"} Windows and ${windows.length === 1 ? "is" : "are"} listed apart` : "";
  const ci = ciDotnetTest(tree, path, ctx);
  const out: DraftCommand[] = [{ kind: "build", command: each("build", on, " --no-restore"), source: "readiness", reason: `the .NET SDK's build of the restored projects${left}` }];
  if (ci?.kind === "adopted") {
    out.push({ kind: "test", command: ci.command, source: ci.source, reason: ci.reason, tier: "ci", confidence: "declared", env: ci.env });
    return out;
  }
  const fallback = ci?.kind === "fallback_warning" ? { confidence: "guessed" as const, ciAlternative: ci.command, note: `; CI runs \`${ci.command}\` (${ci.source}), so this SDK fallback can't seal Level 0` } : null;
  const tests = testProjects(tree, path).filter(inBuild(tree, path));
  const modern = modernFrameworks(tree, path, tests);
  if (modern) out.push({ kind: "test", command: tests.map((t) => `dotnet test ${t} --no-restore --framework ${modern.get(t)}`).join(" && "), source: "readiness", reason: `the .NET SDK's test run of ${tests.length === 1 ? tests[0] : `${tests.length} test projects`}, offline, each on its .NET target, since a test project also targets .NET Framework, whose tests run only on Windows${left}${fallback?.note ?? ""}`, ...(fallback ? { tier: "convention", confidence: fallback.confidence, ciAlternative: fallback.ciAlternative } : {}) });
  else if (tests.length) out.push({ kind: "test", command: each("test", windows.length ? tests.map((t) => ` ${t}`) : on, " --no-restore"), source: "readiness", reason: `the .NET SDK's test run of ${tests.length === 1 ? tests[0] : `${tests.length} test projects`}, offline${left}${fallback?.note ?? ""}`, ...(fallback ? { tier: "convention", confidence: fallback.confidence, ciAlternative: fallback.ciAlternative } : {}) });
  return out;
}

// `net472`, or a property such as `$(NetFrameworkMinimum)`: a target `dotnet test` can't run off Windows.
const FRAMEWORK_TARGET = /^net(4\d*|[1-3]\d)$|^\$\([^)]*Framework[^)]*\)$/i;
const MODERN_TARGET = /^net\d+\.\d+$|^\$\((?![^)]*(Framework|Standard))[^)]*\)$/i;

// When a test project targets .NET Framework beside .NET, `dotnet test` aborts the .NET Framework run
// on Linux, so each test project runs on one .NET target: the newest it names, or the value of the
// MSBuild property it names, as the Arcade SDK's `$(NetMinimum)`, read when the command runs. Null
// when no test project targets .NET Framework, or one names no .NET target.
function modernFrameworks(tree: string, path: string, tests: string[]): Map<string, string> | null {
  const targetsOf = (t: string) => [...readText(join(tree, path, t)).matchAll(/<TargetFrameworks?>([^<]+)</g)].flatMap((m) => m[1].split(";").map((s) => s.trim()).filter(Boolean));
  if (!tests.some((t) => targetsOf(t).some((f) => FRAMEWORK_TARGET.test(f)))) return null;
  const out = new Map<string, string>();
  for (const t of tests) {
    const modern = targetsOf(t).filter((f) => MODERN_TARGET.test(f));
    const literal = modern.filter((f) => !f.startsWith("$")).sort((a, b) => Number(b.slice(3)) - Number(a.slice(3)))[0];
    const property = modern.find((f) => f.startsWith("$"))?.slice(2, -1);
    if (literal) out.set(t, literal);
    else if (property) out.set(t, `"$(dotnet msbuild ${t} -getProperty:${property} -nologo)"`);
    else return null;
  }
  return out;
}

// The facts about a Windows-only component read from its files, since nothing of it runs here.
function windowsNotes(tree: string, path: string): string[] {
  const projs = windowsProjects(tree, path);
  const byWhy = new Map<string, string[]>();
  for (const p of projs) byWhy.set(p.why, [...(byWhy.get(p.why) ?? []), basename(p.file).replace(PROJECT, "")]);
  const out = ["Windows-only: " + [...byWhy].map(([why, names]) => `${names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0]} (${why})`).join(", ")];
  const configs = projs.filter((p) => exists(join(tree, path, dirname(p.file), "packages.config"))).length;
  if (configs) out.push(`${configs === 1 ? "its packages.config pins" : `the packages.config of ${configs} projects pin`} exact package versions`);
  const refs = projs.filter((p) => /<PackageReference\b/.test(readText(join(tree, path, p.file))));
  const open = refs.filter((p) => !exists(join(tree, path, dirname(p.file), "packages.lock.json")));
  if (open.length) out.push(`${open.length} of ${refs.length} projects that reference packages have no packages.lock.json`);
  else if (refs.length) out.push("every project that references packages has a packages.lock.json");
  return out;
}

const IMAGES: Record<string, string> = {
  "mcr.microsoft.com/dotnet/sdk:8.0": "sha256:1b955f179b02df4f0eb5fadedaa898cbe44d620a64aab52eec72c8e91d1355b5",
  "mcr.microsoft.com/dotnet/sdk:9.0": "sha256:1dfdb27e9c2c345cb598925ccf6b13719ecfebea8467bd4745c23a3c108cdf84",
  "mcr.microsoft.com/dotnet/sdk:10.0": "sha256:fe0fd4e93bd2fbb47c883b7a6369e5c8d3db8bf01cdc5981f6ee35fbdf3ff4fb",
};

export const dotnet: LanguageDef = {
  id: "dotnet",
  label: ".NET",
  codes: ["csharp"],
  stacks: [
    { id: "dotnet", label: ".NET", kind: "stack", tier: "supported", files: /\.(cs|fs|vb|csproj|fsproj|vbproj|sln|slnx|razor)$/, proof: ["fixtures/dotnet-xunit", "fixtures/nested-apps-dotnet", "fixtures/standalone-nested-mixed", "fixtures/dotnet-ios-monorepo", "TheAlgorithms/C-Sharp@6d3b02a"] },
    {
      id: "dotnet-windows",
      label: "A Windows-only .NET project",
      kind: "stack",
      tier: "not_yet",
      needs: "Windows",
      reason: "it needs Windows, since it targets .NET Framework or Windows (net48, a -windows framework, Windows Forms, WPF, classic ASP.NET or packages.config), and the audit's containers run Linux, so it's blocked on this machine rather than broken",
      files: /\.(cs|fs|vb|csproj|fsproj|vbproj|sln|slnx|razor|resx|config|xaml|aspx|cshtml|asax)$/,
      proof: ["fixtures/dotnet-framework-windows", "fixtures/dotnet-ios-monorepo", "dotnet-architecture/eShopModernizing@63bc9ec", "ShareX/ShareX@abb975d"],
    },
  ],
  detect: {
    // A solution file comes first so it groups the projects under it into one component.
    manifests: [
      { match: SOLUTION, stack: "dotnet", rank: 10 },
      { match: PROJECT, stack: "dotnet", rank: 11 },
    ],
    sources: [{ ext: /\.(cs|fs)$/, stack: "dotnet", rank: 50 }],
    // A solution at the root next to a root package.json, such as a Playwright harness beside it.
    rootApp: { names: [], match: SOLUTION, stack: "dotnet", toolchain: ".NET", suffix: "dotnet", rank: 60 },
    runners: /\bdotnet\s+test\b/,
    lockfiles: ["packages.lock.json", "Directory.Packages.props"],
    // Several solutions in one folder name the project only when one matches the repo, so ShareX
    // isn't named after ShareX.ImageEditor.sln.
    projectName: (tree, manifest, _text, repoName) => {
      if (!/\.(slnx?|csproj|fsproj|vbproj)$/.test(manifest)) return undefined;
      const stem = manifest.split("/").pop()!.replace(/\.\w+$/, "");
      return soleProject(tree, manifest) || stem.toLowerCase() === repoName.toLowerCase() ? stem : undefined;
    },
    // A folder whose every project in the build needs Windows (or has only C++/WinRT .vcxproj/.wapproj
    // solutions with no portable .NET projects) is listed as blocked here, never built to fail.
    refine: (manifest, _text, tree) => {
      if (!tree) return undefined;
      const dir = dirname(manifest);
      const inB = inBuild(tree, dir);
      const win = windowsProjects(tree, dir).filter((p) => inB(p.file) && !isDotnetSatellite(p.file));
      const port = portable(tree, dir).filter((f) => inB(f) && !isDotnetSatellite(f));
      if (win.length && !port.length) return "dotnet-windows";
      if (!port.length && solutionHasWindowsNativeProjects(tree, dir)) return "dotnet-windows";
      return undefined;
    },
    // Next to projects that build on Linux, each Windows-only project in its own folder is listed
    // apart, so its changes and its reason show, and the rest is still assessed.
    parts: (tree, dir) => {
      const inB = inBuild(tree, dir);
      if (!portable(tree, dir).filter((f) => inB(f) && !isDotnetSatellite(f)).length) return [];
      const seen = new Set<string>();
      return windowsProjects(tree, dir)
        .filter((p) => !isDotnetSatellite(p.file))
        .flatMap((p) => {
          const sub = dirname(p.file);
          if (sub === "." || seen.has(sub)) return [];
          seen.add(sub);
          return [{ path: dir === "." ? sub : `${dir}/${sub}`, manifest: dir === "." ? p.file : `${dir}/${p.file}`, stack: "dotnet-windows" }];
        });
    },
    notes: (tree, dir, stackId) => (stackId === "dotnet-windows" ? windowsNotes(tree, dir) : []),
    // A folder with a solution of its own, such as a MAUI client's, is built from that solution, apart
    // from the enclosing one, even when the enclosing solution lists its projects too.
    ownUnit: (tree, _parent, dir) => readdirSync(join(tree, dir)).some((n) => SOLUTION.test(n)),
  },
  ecosystems: [nuget],
  checks: {
    weakening: { isTest: isTest, markers: null },
    lockfiles: { diff: ["packages.lock.json", "Directory.Packages.props"], secretScanSkips: [], foreign: null },
    manifestScripts: null,
    tool: /^dotnet$/,
    countedTests: isTest,
    ciTest: (comp, ctx) => {
      const hits = ctx
        .ci()
        .filter((c) => c.cwd === comp.path && !c.nonLinux && workflowRank(c.file) < 3 && isRunnableCiCommand(c.command))
        .map((c, index) => ({ c, index }))
        .filter(({ c }) => {
          const { body } = splitLeadingEnv(c.command);
          return isMakeTestInvocation(body) || (DOTNET_TEST_CI.test(body) && !WINDOWS_TFM_ARG.test(body));
        })
        .sort((a, b) => workflowRank(a.c.file) - workflowRank(b.c.file) || Number(isNonHermeticCommand(a.c.command)) - Number(isNonHermeticCommand(b.c.command)) || a.index - b.index);
      return hits[0] ? { command: hits[0].c.command.trim(), source: `${hits[0].c.file}:${hits[0].c.line}` } : null;
    },
  },
  mutation: {
    isTest,
    isSource,
    covered: (tree, comp, tests, files) => {
      const windows = windowsProjects(tree, comp.path).filter((p) => dirname(p.file) !== ".").map((p) => posix.join(comp.path, dirname(p.file)));
      return namedAfter(tests, files.filter((f) => !windows.some((w) => f.startsWith(`${w}/`))), isSource);
    },
    sites: (line) => cLikeSites(line, true),
    quoted: (text) => cLikeQuoted(text, true),
    compileProbe: (comp) => ({ command: `dotnet build${comp.manifest ? ` ${basename(comp.manifest)}` : ""} --no-restore -v q -nologo`, cwd: comp.path }),
    compileError: (output) => /\berror CS\d{4}\b/.test(output),
  },
  replay: {
    classify: () => ({ language: "csharp", packageManager: "nuget" }),
    image: (tree, dir) => `mcr.microsoft.com/dotnet/sdk:${sdkFor(tree, dir)}.0`,
    images: IMAGES,
    doctor: "dotnet --version",
    pins: (tree, dir) => {
      const pin = globalJson(tree, dir);
      if (pin && /"version"\s*:/.test(readText(join(tree, pin)))) return { found: [pin], missing: [] };
      const uni = universalToolchainPin(tree, dir, "dotnet");
      return uni ? { found: [uni.file], missing: [] } : { found: [], missing: ["the .NET SDK version (the sdk version in global.json)"] };
    },
    commands: (tree, comp, ctx) => dotnetCommands(tree, comp.path, ctx),
    // A global.json that pins a feature band the image doesn't ship, such as 10.0.100 under the
    // default `patch` policy next to the image's 10.0.404, gets that exact SDK added from Microsoft's
    // install script, as a CI's setup-dotnet would. Where that can't be fetched the install is blocked.
    specFor: (tool) => (tool.startsWith(".NET SDK ") ? tool.replace(/^\.NET SDK /, "dotnet-sdk@") : null),
    setup: (tree, dir) => {
      const out: ToolSetup[] = [];
      const pin = sdkPin(tree, dir);
      if (pin && parse(pin.version) && !sdkSatisfies(IMAGE_SDK[sdkFor(tree, dir)], pin.version, pin.rollForward)) {
        const v = pin.version;
        out.push({ tool: `dotnet-sdk-${v}`, spec: `dotnet-sdk@${v}`, install: `${FETCH_INSTALL_SCRIPT} && bash /tmp/dotnet-install.sh --version ${v} --install-dir /usr/share/dotnet --no-path && ln -sf /usr/share/dotnet/dotnet /usr/local/bin/dotnet-sdk-${v}` });
      }
      // A test project that also targets an older .NET, such as net8.0 next to net10.0, needs that
      // runtime to run its tests; the SDK image ships only its own.
      const sdk = sdkFor(tree, dir);
      const aspnet = portable(tree, dir).some((f) => /Microsoft\.NET\.Sdk\.Web|FrameworkReference Include="Microsoft\.AspNetCore\.App"/.test(readText(join(tree, dir, f))));
      for (const major of testRuntimes(tree, dir).filter((m) => m < sdk)) {
        const runtimes = aspnet ? ["dotnet", "aspnetcore"] : ["dotnet"];
        out.push({
          tool: `dotnet-runtime-${major}.0`,
          spec: `.NET ${major}.0 runtime${aspnet ? " and ASP.NET Core runtime" : ""}`,
          install: `${FETCH_INSTALL_SCRIPT} && ${runtimes.map((r) => `bash /tmp/dotnet-install.sh --runtime ${r} --channel ${major}.0 --install-dir /usr/share/dotnet --no-path`).join(" && ")} && ln -sf /usr/share/dotnet/dotnet /usr/local/bin/dotnet-runtime-${major}.0`,
        });
      }
      // A NativeAOT project links with the platform's C toolchain, which the SDK image doesn't ship;
      // Microsoft's Linux prerequisites are clang and zlib1g-dev.
      if (aotProjects(tree, dir).length) out.push({ tool: "clang", spec: "clang and zlib1g-dev (for NativeAOT)", install: "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends clang zlib1g-dev >/dev/null" });
      // The .NET SDK image doesn't ship GNU Make; add it when CI runs a Make test target.
      if (ciMakeTest(ciForPath(undefined, tree, dir), tree, dir, DOTNET_MAKE_RUNNER)) {
        out.push({ tool: "make", spec: "make", install: "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends make >/dev/null" });
      }
      return out;
    },
    testCounts: dotnetTestCounts,
    budget: { commandTimeoutSec: 1200, componentMinutes: 45, mutationRunTimeoutSec: 900 },
  },
};
