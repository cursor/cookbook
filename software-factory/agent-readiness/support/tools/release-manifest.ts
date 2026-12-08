import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { skillDigest } from "../../skill/agent-readiness/scripts/lib/workspace.ts";
import { readJson, readText, sha256, writeJson } from "../../skill/agent-readiness/scripts/lib/util.ts";
import { ACCELERATOR, SKILL } from "./fixture.ts";

export const PLUGIN_ROOT = join(ACCELERATOR, "plugin");
export const PLUGIN_SKILL = join(PLUGIN_ROOT, "skills", "agent-readiness");
export const PLUGIN_MANIFESTS = [
  ".cursor-plugin/plugin.json",
  ".claude-plugin/plugin.json",
  "plugin.json",
] as const;

const SKIP_MIRROR_NAMES = new Set(["node_modules", ".DS_Store"]);

// The README Quickstart clones the release this manifest names, so a reader never copies a ref the
// manifest doesn't describe. Null when they agree.
export function quickstartMismatch(readme: string, tag: string): string | null {
  const clone = readme.split("\n").find((l) => /^git clone .*cursor\/cookbook/.test(l));
  if (!clone) return "README.md's Quickstart has no git clone of cursor/cookbook";
  if (!clone.includes(`--branch ${tag}`)) return `README.md's Quickstart clones "${clone}", not --branch ${tag}`;
  if (/No release tag exists yet/.test(readme)) return `README.md says no release tag exists, but the manifest names ${tag}`;
  return null;
}

// The example CI workflows tell a reader which release to pin, so they name the same tag.
export const PINNED_WORKFLOWS = ["scheduled-recheck.yml", "static-checks.yml"];

export function workflowMismatch(name: string, text: string, tag: string): string | null {
  if (/No release tag exists yet/.test(text)) return `support/examples/github-workflows/${name} says no release tag exists, but the manifest names ${tag}`;
  if (!text.includes(tag)) return `support/examples/github-workflows/${name} doesn't name ${tag}`;
  return null;
}

function toPosix(rel: string): string {
  return rel.split(sep).join("/");
}

export function walkSkillFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      if (SKIP_MIRROR_NAMES.has(name)) continue;
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(toPosix(relative(dir, full)));
    }
  };
  walk(dir);
  return out;
}

// Computes the exact same scriptsDigest as workspace.ts:skillDigest() for any skill directory.
export function skillTreeDigest(skillDir: string): string {
  const files: string[] = [];
  const walk = (current: string) => {
    for (const name of readdirSync(current).sort()) {
      if (SKIP_MIRROR_NAMES.has(name)) continue;
      const full = join(current, name);
      if (statSync(full).isDirectory()) walk(full);
      else files.push(full);
    }
  };
  for (const sub of ["scripts", "rubric", "schema", "templates"]) walk(join(skillDir, sub));
  files.push(join(skillDir, "package.json"));
  const parts = files.map((f) => `${toPosix(relative(skillDir, f))}\n${sha256(readText(f))}`);
  return sha256(parts.join("\n"));
}

export function syncPluginSkill(sourceDir = SKILL, mirrorDir = PLUGIN_SKILL): void {
  rmSync(mirrorDir, { recursive: true, force: true });
  mkdirSync(mirrorDir, { recursive: true });
  cpSync(sourceDir, mirrorDir, {
    recursive: true,
    filter: (src) => !SKIP_MIRROR_NAMES.has(basename(src)),
  });
}

export function pluginSkillParityProblems(sourceDir = SKILL, mirrorDir = PLUGIN_SKILL): string[] {
  if (!existsSync(mirrorDir)) return [`plugin skill mirror missing at ${mirrorDir}`];
  const problems: string[] = [];
  const sourceFiles = walkSkillFiles(sourceDir);
  const mirrorFiles = walkSkillFiles(mirrorDir);
  const sourceSet = new Set(sourceFiles);
  const mirrorSet = new Set(mirrorFiles);

  for (const rel of sourceFiles) {
    if (!mirrorSet.has(rel)) {
      problems.push(`missing in plugin mirror: ${rel}`);
      continue;
    }
    const srcPath = join(sourceDir, rel);
    const dstPath = join(mirrorDir, rel);
    const srcBuf = readFileSync(srcPath);
    const dstBuf = readFileSync(dstPath);
    if (!srcBuf.equals(dstBuf)) problems.push(`content differs from skill/agent-readiness: ${rel}`);
    const srcExec = (statSync(srcPath).mode & 0o111) !== 0;
    const dstExec = (statSync(dstPath).mode & 0o111) !== 0;
    if (srcExec !== dstExec) problems.push(`executable mode differs for ${rel} (source=${srcExec}, plugin=${dstExec})`);
  }
  for (const rel of mirrorFiles) {
    if (!sourceSet.has(rel)) problems.push(`extra file in plugin mirror: ${rel}`);
  }
  if (problems.length === 0) {
    const srcDigest = skillTreeDigest(sourceDir);
    const dstDigest = skillTreeDigest(mirrorDir);
    if (srcDigest !== dstDigest) {
      problems.push(`scriptsDigest mismatch: source=${srcDigest}, plugin=${dstDigest}`);
    }
  }
  return problems;
}

export function pluginManifestVersionProblems(pluginDir = PLUGIN_ROOT, expectedVersion?: string): string[] {
  const version = expectedVersion ?? readJson<{ version?: string }>(join(ACCELERATOR, "package.json")).version ?? "0.1.0";
  const problems: string[] = [];
  for (const rel of PLUGIN_MANIFESTS) {
    const path = join(pluginDir, rel);
    if (!existsSync(path)) {
      problems.push(`missing plugin manifest: ${rel}`);
      continue;
    }
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch (err) {
      problems.push(`invalid JSON in ${rel}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (parsed.version !== version) {
      problems.push(`${rel} has version ${JSON.stringify(parsed.version)}, expected ${JSON.stringify(version)}`);
    }
  }
  return problems;
}

export function syncPluginManifestVersions(pluginDir = PLUGIN_ROOT, version: string): void {
  for (const rel of PLUGIN_MANIFESTS) {
    const path = join(pluginDir, rel);
    if (!existsSync(path)) continue;
    const parsed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    if (parsed.version === version) continue;
    parsed.version = version;
    writeFileSync(path, JSON.stringify(parsed, null, 2) + "\n");
  }
}

function main(): void {
  const pkg = readJson<{ version?: string }>(join(ACCELERATOR, "package.json"));
  const args = process.argv.slice(2);
  const version = args.find((a) => !a.startsWith("--")) ?? pkg.version ?? "0.1.0";

  if (args.includes("--check")) {
    const problems: string[] = [];
    const releasePath = join(SKILL, "RELEASE.json");
    if (!existsSync(releasePath)) {
      problems.push("skill/agent-readiness/RELEASE.json is missing");
    } else {
      const release = readJson<{ version?: string; tag?: string; scriptsDigest?: string }>(releasePath);
      const digest = skillDigest();
      if (release.version !== version) problems.push(`RELEASE.json version is ${release.version}, expected ${version}`);
      if (release.scriptsDigest !== digest) problems.push(`RELEASE.json scriptsDigest ${release.scriptsDigest} != ${digest}`);
      const tag = release.tag ?? `agent-readiness-v${version}`;
      const readmeMismatch = quickstartMismatch(readFileSync(join(ACCELERATOR, "README.md"), "utf8"), tag);
      if (readmeMismatch) problems.push(readmeMismatch);
      for (const n of PINNED_WORKFLOWS) {
        const wfMismatch = workflowMismatch(n, readFileSync(join(ACCELERATOR, "support", "examples", "github-workflows", n), "utf8"), tag);
        if (wfMismatch) problems.push(wfMismatch);
      }
    }
    if (existsSync(PLUGIN_ROOT)) {
      problems.push(...pluginSkillParityProblems(SKILL, PLUGIN_SKILL));
      problems.push(...pluginManifestVersionProblems(PLUGIN_ROOT, version));
    }
    if (problems.length > 0) {
      for (const p of problems) process.stderr.write(`release-manifest --check: ${p}\n`);
      process.exit(1);
    }
    process.stdout.write(`release-manifest --check: OK (${version}, ${skillDigest()})\n`);
    return;
  }

  if (args.includes("--sync-plugin")) {
    syncPluginSkill(SKILL, PLUGIN_SKILL);
    syncPluginManifestVersions(PLUGIN_ROOT, version);
    process.stdout.write(`plugin mirror synced (${version}, ${skillTreeDigest(PLUGIN_SKILL)})\n`);
    return;
  }

  // A manifest names a release candidate until the release step writes it with --release, in the
  // commit the tag is made on, so no copy says it matches a release that doesn't exist.
  const manifest = { version, tag: `agent-readiness-v${version}`, scriptsDigest: skillDigest(), ...(args.includes("--release") ? {} : { candidate: true }) };
  const workflows = PINNED_WORKFLOWS.map((n) => workflowMismatch(n, readFileSync(join(ACCELERATOR, "support", "examples", "github-workflows", n), "utf8"), manifest.tag));
  const mismatch = quickstartMismatch(readFileSync(join(ACCELERATOR, "README.md"), "utf8"), manifest.tag) ?? workflows.find((m) => m !== null);
  if (mismatch) {
    process.stderr.write(`RELEASE.json not written: ${mismatch}. Point the Quickstart and the example workflows at the release first.\n`);
    process.exit(1);
  }
  writeJson(join(SKILL, "RELEASE.json"), manifest);
  if (existsSync(PLUGIN_ROOT)) {
    syncPluginSkill(SKILL, PLUGIN_SKILL);
    syncPluginManifestVersions(PLUGIN_ROOT, version);
  }
  process.stdout.write(`RELEASE.json: ${manifest.tag}${"candidate" in manifest ? " (release candidate)" : ""} ${manifest.scriptsDigest}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
