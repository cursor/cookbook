import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { skillDigest } from "../../skill/agent-readiness/scripts/lib/workspace.ts";
import { readJson, writeJson } from "../../skill/agent-readiness/scripts/lib/util.ts";
import { SKILL } from "./fixture.ts";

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

function main(): void {
  const pkg = readJson<{ version?: string }>(join(SKILL, "..", "..", "package.json"));
  const args = process.argv.slice(2);
  const version = args.find((a) => !a.startsWith("--")) ?? pkg.version ?? "0.1.0";
  // A manifest names a release candidate until the release step writes it with --release, in the
  // commit the tag is made on, so no copy says it matches a release that doesn't exist.
  const manifest = { version, tag: `agent-readiness-v${version}`, scriptsDigest: skillDigest(), ...(args.includes("--release") ? {} : { candidate: true }) };
  const root = join(SKILL, "..", "..");
  const workflows = PINNED_WORKFLOWS.map((n) => workflowMismatch(n, readFileSync(join(root, "support", "examples", "github-workflows", n), "utf8"), manifest.tag));
  const mismatch = quickstartMismatch(readFileSync(join(root, "README.md"), "utf8"), manifest.tag) ?? workflows.find((m) => m !== null);
  if (mismatch) {
    process.stderr.write(`RELEASE.json not written: ${mismatch}. Point the Quickstart and the example workflows at the release first.\n`);
    process.exit(1);
  }
  writeJson(join(SKILL, "RELEASE.json"), manifest);
  process.stdout.write(`RELEASE.json: ${manifest.tag}${"candidate" in manifest ? " (release candidate)" : ""} ${manifest.scriptsDigest}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
