import { readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { LANGUAGES, ecosystemOf, languageOf as languageFile, languageOfStack, lockfileNames, manifestRules, rootAppRules, sourceRules } from "./languages/index.ts";
import type { LanguageDef } from "./languages/language.ts";
import { NODE_LOCKFILES, readPackageJson, yarnBerry, yarnPath, yarnPinned } from "./languages/node.ts";
import { PY_LOCKFILES, UV_WORKSPACE, pyproject, uvWorkspaceMembers } from "./languages/python.ts";
import type { Rubric } from "./rubric.ts";
import { notSupportedReason, stack, supported } from "./support.ts";
import type { Component, ContractCommand, Language, PackageManager, Profile, SettleBy, Unit } from "./types.ts";
import { capCutReason } from "./scope.ts";
import { MAX_FILES, containedPath, exists, listFilesScoped, ownSkillPath, readJson, readText, workspaceDirs } from "./util.ts";
import { OUTPUT_SEGMENT, SKIP_SEGMENT, componentFiles, inventory, namesByDir, pythonManifest, skipSegment, structuralArtifacts } from "./discover/inventory.ts";
import { componentPolicy } from "./policy.ts";
import type { Archetype, LoadedPolicy } from "./policy.ts";
import { assignShares, changeCounts, shareUnder } from "./discover/ownership.ts";
import type { ChangeCounts } from "./discover/ownership.ts";
import { isCiFile } from "./plan/ci.ts";
import { ownTestFiles } from "./plan/test-files.ts";
import { isNonProductPath, isTestFile } from "./languages/test-paths.ts";

export { pyproject, readPackageJson, uvWorkspaceMembers, yarnBerry };

// Returns the unsupported JS package manager name (e.g. "nub@0.8.3") when package.json declares
// a packageManager outside the supported Node managers (npm, pnpm, yarn, bun).
export function unsupportedNodePackageManager(tree: string): string | null {
  if (!exists(join(tree, "package.json"))) return null;
  const raw = (readPackageJson(tree)?.packageManager ?? "").trim();
  if (!raw) return null;
  const m = raw.match(/^([a-z0-9._-]+)@/i);
  if (!m) return null;
  const name = m[1].toLowerCase();
  if (name === "npm" || name === "pnpm" || name === "yarn" || name === "bun") return null;
  return raw;
}

function ciPackageManagerHint(tree: string, candidates: readonly ("bun" | "pnpm" | "yarn" | "npm")[]): ("bun" | "pnpm" | "yarn" | "npm") | null {
  const wfDir = join(tree, ".github", "workflows");
  if (!exists(wfDir)) return null;
  let entries: string[];
  try {
    entries = readdirSync(wfDir).filter((f) => /\.ya?ml$/i.test(f));
  } catch {
    return null;
  }
  if (entries.length === 0) return null;
  const text = entries.map((f) => readText(join(wfDir, f))).join("\n");
  const scores = new Map<"bun" | "pnpm" | "yarn" | "npm", number>();
  const bump = (pm: "bun" | "pnpm" | "yarn" | "npm", weight: number) => {
    if (candidates.includes(pm)) scores.set(pm, (scores.get(pm) ?? 0) + weight);
  };
  for (const m of text.matchAll(/\bcache:\s*['"]?(npm|pnpm|yarn|bun)['"]?/gi)) bump(m[1].toLowerCase() as "bun" | "pnpm" | "yarn" | "npm", 3);
  if (/\boven-sh\/setup-bun\b/i.test(text)) bump("bun", 3);
  if (/\bpnpm\/action-setup\b/i.test(text)) bump("pnpm", 3);
  if (/\bnpm\s+(?:ci|install|run|test)\b/.test(text)) bump("npm", 2);
  if (/\bpnpm\s+(?:install|i|run|test)\b/.test(text)) bump("pnpm", 2);
  if (/\byarn\s+(?:install|run|test|--frozen-lockfile)\b/.test(text)) bump("yarn", 2);
  if (/\bbun\s+(?:install|i|run|test)\b/.test(text)) bump("bun", 2);
  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (ranked.length === 0) return null;
  if (ranked.length === 1 || ranked[0][1] > ranked[1][1]) return ranked[0][0];
  return null;
}

export function detectPackageManager(tree: string): PackageManager | null {
  if (exists(join(tree, "package.json"))) {
    const pm = (readPackageJson(tree)?.packageManager ?? "").trim();
    if (/^bun@/i.test(pm)) return "bun";
    if (/^pnpm@/i.test(pm)) return "pnpm";
    if (/^yarn@/i.test(pm)) return "yarn";
    if (/^npm@/i.test(pm)) return "npm";
    if (unsupportedNodePackageManager(tree)) return null;
  }
  const jsLockCandidates: ("bun" | "pnpm" | "yarn" | "npm")[] = [];
  if (exists(join(tree, "bun.lock")) || exists(join(tree, "bun.lockb"))) jsLockCandidates.push("bun");
  if (exists(join(tree, "pnpm-lock.yaml"))) jsLockCandidates.push("pnpm");
  if (exists(join(tree, "yarn.lock"))) jsLockCandidates.push("yarn");
  if (exists(join(tree, "package-lock.json"))) jsLockCandidates.push("npm");
  if (jsLockCandidates.length > 1) {
    const hinted = ciPackageManagerHint(tree, jsLockCandidates);
    if (hinted) return hinted;
  }
  if (jsLockCandidates.length > 0) return jsLockCandidates[0];
  if (exists(join(tree, "package.json"))) return "npm";
  if (exists(join(tree, "uv.lock")) || UV_WORKSPACE.test(pyproject(tree))) return "uv";
  if (exists(join(tree, "poetry.lock")) || /^\[tool\.poetry\]/m.test(pyproject(tree))) return "poetry";
  if (exists(join(tree, "pyproject.toml")) || exists(join(tree, "requirements.txt")) || exists(join(tree, "setup.py"))) return "pip";
  return null;
}

const PACKAGE_STACKS = ["npm", "npm-workspaces", "pnpm", "yarn", "yarn-berry", "yarn-berry-unpinned", "bun", "pip", "uv", "uv-workspace", "poetry"] as const;

// The support entry a Node or Python component falls under, from its own package manager or the root's.
function stackOf(tree: string, c: Component, rootPm: PackageManager | null, workspaceMember: boolean): (typeof PACKAGE_STACKS)[number] {
  const pm = c.packageManager ?? rootPm;
  if (c.language === "py") {
    if (pm === "poetry") return "poetry";
    if ((UV_WORKSPACE.test(pyproject(tree)) && (c.path === "." || workspaceMember)) || UV_WORKSPACE.test(pyproject(join(tree, c.path)))) return "uv-workspace";
    return pm === "uv" ? "uv" : "pip";
  }
  if (pm === "bun") return "bun";
  if (pm === "yarn") return !yarnBerry(tree, c.path) ? "yarn" : yarnPinned(tree, c.path) ? "yarn-berry" : "yarn-berry-unpinned";
  if (pm === "pnpm") return "pnpm";
  return workspaceMember ? "npm-workspaces" : "npm";
}

function workspacePatterns(tree: string): string[] {
  const pkg = readPackageJson(tree);
  const ws = pkg?.workspaces;
  const fromPkg = Array.isArray(ws) ? ws : ws?.packages ?? [];
  // A Lerna monorepo with no workspaces field lists its packages in lerna.json, packages/* by default.
  if (!fromPkg.length && pkg && !exists(join(tree, "pnpm-workspace.yaml")) && exists(join(tree, "lerna.json"))) {
    try {
      const lerna = readJson<{ packages?: string[] }>(join(tree, "lerna.json"));
      return Array.isArray(lerna.packages) && lerna.packages.length ? lerna.packages : ["packages/*"];
    } catch {
      return ["packages/*"];
    }
  }
  const pnpmFile = join(tree, "pnpm-workspace.yaml");
  const fromPnpm: string[] = [];
  if (exists(pnpmFile)) {
    let inPackages = false;
    for (const line of readText(pnpmFile).split("\n")) {
      if (/^packages\s*:/.test(line)) {
        inPackages = true;
        continue;
      }
      if (inPackages) {
        const m = line.match(/^\s*-\s*(?:'([^']+)'|"([^"]+)"|([^#\s][^#]*?))\s*(?:#.*)?$/);
        const entry = m?.[1] ?? m?.[2] ?? m?.[3]?.trim();
        if (entry) fromPnpm.push(entry);
        else if (/^\S/.test(line)) inPackages = false;
      }
    }
  }
  return [...fromPkg, ...fromPnpm];
}

interface DirLangIndex {
  tsDirs: Set<string>;
  pyDirs: Set<string>;
  byTop: Map<string, string[]>;
}

function buildDirLangIndex(files: string[]): DirLangIndex {
  const tsDirs = new Set<string>();
  const pyDirs = new Set<string>();
  const byTop = new Map<string, string[]>();
  const markAncestors = (set: Set<string>, f: string) => {
    set.add(".");
    let idx = f.lastIndexOf("/");
    while (idx > 0) {
      const dir = f.slice(0, idx);
      if (set.has(dir)) break;
      set.add(dir);
      idx = dir.lastIndexOf("/");
    }
  };
  for (const f of files) {
    const slash = f.indexOf("/");
    if (slash > 0) {
      const top = f.slice(0, slash);
      const list = byTop.get(top);
      if (list) list.push(f);
      else byTop.set(top, [f]);
    }
    if (/\.(ts|tsx|mts|cts)$/.test(f) && !f.endsWith(".d.ts")) markAncestors(tsDirs, f);
    else if (f.endsWith(".py")) markAncestors(pyDirs, f);
  }
  return { tsDirs, pyDirs, byTop };
}

function languageOf(tree: string, path: string, files: string[], langIndex?: DirLangIndex): Language {
  if (langIndex) {
    if (langIndex.tsDirs.has(path)) return "ts";
    if (exists(join(tree, path, "package.json"))) return "js";
    if (langIndex.pyDirs.has(path)) return "py";
    return "other";
  }
  const inside = files.filter((f) => path === "." || f.startsWith(path + "/"));
  if (inside.some((f) => /\.(ts|tsx|mts|cts)$/.test(f) && !f.endsWith(".d.ts"))) return "ts";
  if (exists(join(tree, path, "package.json"))) return "js";
  if (inside.some((f) => f.endsWith(".py"))) return "py";
  return "other";
}

// Source with no manifest, listed by the top-level folder that holds it.
const UNSUPPORTED = sourceRules();

function sanitizeId(name: string): string {
  return name.replace(/^@[^/]+\//, "").replace(/[^A-Za-z0-9._-]/g, "-") || "root";
}

// Every language file's lockfile names, so a component reports the one it has.
const LOCKFILES = lockfileNames();
// Pods/ and Carthage/ hold an Xcode app's vendored dependencies, often committed, and DerivedData/ its build output.
const VENDORED = /^(Pods|Carthage|DerivedData)$/;
// An Xcode project or workspace is a folder of its own files; the scan sees it as one name, and
// the file git tracks inside it is the manifest.
const XCODE_BUNDLE = /\.(xcodeproj|xcworkspace)$/;
const XCODE_MANIFEST: Record<string, string> = { xcodeproj: "project.pbxproj", xcworkspace: "contents.xcworkspacedata" };

// Manifests of every language file, by rank: a solution file claims its folder before a project
// file does, and a folder of .tf files is a Terraform module at any depth.
const UNSUPPORTED_MANIFESTS = manifestRules();

interface FoundManifest {
  dir: string;
  kind: "js" | "py" | "other";
  manifest: string;
  stack?: string;
  language?: LanguageDef;
}

const within = (dir: string, parent: string) => parent === "." || dir === parent || dir.startsWith(parent + "/");

// A folder a component already holds, with the kind of manifest it has.
interface Claim {
  path: string;
  kind: "js" | "py" | "other";
}

const claimKind = (c: { language?: Language; manifest?: string | null }): Claim["kind"] => (c.manifest?.endsWith("package.json") ? "js" : c.language === "py" ? "py" : "other");
const deepestFound = (xs: FoundManifest[], dir: string) => xs.filter((x) => within(dir, x.dir)).sort((a, b) => b.dir.length - a.dir.length)[0];

// Folders that hold tests, samples, benchmarks or repo tooling rather than the product. A manifest
// there stays a satellite regardless of change share, and becomes a component only when the repo
// has nothing else to assess.
export const UNAMBIGUOUS_SATELLITE_SEGMENT = /^_?(?:tests?\d*|__tests__|specs?|e2e|samples?|examples?|demos?|codelabs?|installers?|bench|benches|benchmarks?|tooling|dev|scripts?|fuzz|build-logic|buildSrc)$/i;
// Folder names that are usually satellites, unless the folder holds enough of the repo's changes
// that it is the product (such as a plugins/ folder holding most of the work).
const AMBIGUOUS_SATELLITE_SEGMENT = /^(plugins?|utils?|configs?)$/i;
const SATELLITE_SEGMENT = /^_?(?:tests?\d*|__tests__|specs?|e2e|samples?|examples?|demos?|codelabs?|installers?|bench|benches|benchmarks?|plugins?|utils?|configs?|tooling|dev|scripts?|fuzz|build-logic|buildSrc)$/i;
const EXAMPLE_SEGMENT = /^_?(?:samples?|examples?|demos?|bench|benches|benchmarks?)$/i;
const TOOLS_SEGMENT = /^tools$/i;
const SATELLITE_SUFFIX = /(?:[-._])(examples?|samples?|demos?|benchmarks?|benches)$/i;
// Packaging and mobile platform folders, such as a Homebrew formula next to a Rust CLI or the
// android/ shell of a Flutter app, hold another toolchain's files without being another product.
const PACKAGING_SEGMENT = /^(HomebrewFormula|Formula|pkg|packaging|android|ios|debian|rpm|snap)$/;
const MOBILE_SEGMENT = /^(android|ios)$/;

// An android/ or ios/ folder is a cross-platform app's shell only when the folder holding it is a
// React Native, Capacitor or Flutter project; next to anything else it is a native app of its own.
// In Go repos, `pkg/` is the standard library code layout, never packaging.
function packagingSegment(tree: string, dir: string, stack?: string): string | undefined {
  const parts = dir.split("/");
  const i = parts.findIndex((s) => PACKAGING_SEGMENT.test(s) && !(s === "pkg" && (stack === "go" || exists(join(tree, dir, "go.mod")))));
  if (i < 0) return undefined;
  if (!MOBILE_SEGMENT.test(parts[i])) return parts[i];
  const parent = parts.slice(0, i).join("/") || ".";
  return exists(join(tree, parent, "package.json")) || exists(join(tree, parent, "pubspec.yaml")) ? parts[i] : undefined;
}
const CONFIG_PACKAGE = /^(@[^/]+\/)?((eslint|prettier|stylelint|babel|jest|vitest|tsconfig|typescript)-config(-[\w.-]+)?|eslint-config|tsconfig|config)$/;

// A documentation or website folder next to the product is a docs build, not a product component.
const DOCS_SEGMENT = /^(docs?(?:[-._]v?\d+)?|documentation|website)$/i;

const SATELLITE_HOLDS = "tests, samples or tooling";
const PACKAGING_HOLDS = "packaging or a mobile platform shell";

const hasTestScript = (scripts: Record<string, string> | undefined) => Boolean(scripts?.test && !/no test specified/.test(scripts.test));

// A folder-name hint that the project is a satellite, and the folder the hint names, whose share of
// changes decides whether an ambiguous hint holds.
interface Hint {
  reason: string;
  folder: string;
  overridable: boolean;
  excludedApp?: boolean;
}

interface HintContext extends LayoutOptions {
  hasRoot?: boolean;
  files?: string[];
}

function satelliteHint(tree: string, m: FoundManifest, ctx: HintContext = {}): Hint | null {
  const parts = m.dir.split("/");
  const upTo = (s: string) => parts.slice(0, parts.indexOf(s) + 1).join("/");
  const unambiguous = parts.find((s) => UNAMBIGUOUS_SATELLITE_SEGMENT.test(s));
  if (unambiguous) return { reason: `it sits under ${unambiguous}/, which usually holds ${SATELLITE_HOLDS} rather than the product`, folder: upTo(unambiguous), overridable: false };
  const ambiguous = parts.find((s) => AMBIGUOUS_SATELLITE_SEGMENT.test(s));
  if (ambiguous) return { reason: `it sits under ${ambiguous}/, which usually holds ${SATELLITE_HOLDS} rather than the product`, folder: upTo(ambiguous), overridable: true };
  const toolsSeg = parts.find((s) => TOOLS_SEGMENT.test(s));
  if (toolsSeg && (ctx.hasRoot || (m.kind === "js" && !hasTestScript(readPackageJson(join(tree, m.dir))?.scripts)))) {
    return { reason: `it sits under ${toolsSeg}/, which usually holds ${SATELLITE_HOLDS} rather than the product`, folder: upTo(toolsSeg), overridable: false };
  }
  const docs = parts.find((s) => DOCS_SEGMENT.test(s));
  if (docs) {
    const docsPkg = m.kind === "js" ? readPackageJson(join(tree, m.dir)) : null;
    const isRunnableDocsApp = Boolean(
      m.kind === "js"
        ? hasTestScript(docsPkg?.scripts) || Boolean(docsPkg?.scripts?.build)
        : m.kind === "py",
    );
    return { reason: `it sits under ${docs}/, which usually holds the documentation build rather than the product`, folder: upTo(docs), overridable: isRunnableDocsApp, ...(isRunnableDocsApp ? { excludedApp: true } : {}) };
  }
  const last = parts[parts.length - 1];
  if (last && SATELLITE_SUFFIX.test(last)) return { reason: `${last} looks like a sample, demo or benchmark rather than the product`, folder: m.dir, overridable: false };
  const packaging = m.kind === "other" ? packagingSegment(tree, m.dir, m.stack) : undefined;
  if (packaging) return { reason: `it sits under ${packaging}/, which usually holds ${PACKAGING_HOLDS} rather than the product`, folder: upTo(packaging), overridable: false };
  const name = m.kind === "js" ? readPackageJson(join(tree, m.dir))?.name : undefined;
  if (name && CONFIG_PACKAGE.test(name)) return { reason: `${name} is a shared config package, not a product`, folder: m.dir, overridable: false };
  if (m.kind === "js" && ctx.files) {
    const tools = toolingOnlyPackage(tree, m.dir, ctx.files, []);
    if (tools) return { reason: `it holds only tooling (${tools.slice(0, 3).join(", ")}${tools.length > 3 ? ` and ${tools.length - 3} more` : ""}) rather than product code`, folder: m.dir, overridable: false };
  }
  return null;
}

export interface LayoutOptions {
  // The share of every counted change under a folder, once the history has been read.
  shareOf?: (dir: string) => number;
  // An ambiguous hint demotes only while the folder it names holds less than this share.
  hintShare?: number;
}

// A hint demotes a project to a satellite; ambiguous folder names such as plugins/ stay components
// when the folder holds enough of the changes.
function satelliteDecision(tree: string, m: FoundManifest, opts: HintContext = {}): { reason: string; excludedApp?: boolean } | null {
  const hint = satelliteHint(tree, m, opts);
  if (!hint) return null;
  if (hint.overridable && opts.shareOf && opts.hintShare !== undefined && opts.shareOf(hint.folder) >= opts.hintShare) return null;
  return { reason: hint.reason, ...(hint.excludedApp ? { excludedApp: true } : {}) };
}

// A manifest that only lists other projects, such as a Dart workspace's root pubspec.yaml.
function workspaceOnly(tree: string, manifestPath: string, language: LanguageDef): boolean {
  return Boolean(language.detect.workspaceOnly?.(manifestPath, readText(join(tree, manifestPath))));
}

// Several solution or project files in one folder: the one named after the folder or repo, else
// a modern .slnx over .sln when both sit side-by-side, else the shortest name, so ShareX isn't
// named after ShareX.ImageEditor.sln and microsoft/terminal prefers OpenConsole.slnx over Scratch.sln.
function pickManifest(names: string[], preferred: string): string {
  const stem = (n: string) => n.replace(/\.\w+$/, "").toLowerCase();
  const sorted = [...names].sort((a, b) => {
    if (a === "main.tf") return -1;
    if (b === "main.tf") return 1;
    const aSlnx = a.endsWith(".slnx");
    const bSlnx = b.endsWith(".slnx");
    if (aSlnx !== bSlnx && names.some((n) => n.endsWith(".sln"))) return aSlnx ? -1 : 1;
    return a.length - b.length || a.localeCompare(b);
  });
  return sorted.find((n) => stem(n) === preferred.toLowerCase()) ?? sorted[0];
}

// Every manifest in the tree, at any depth, outside workspace members. A supported package owns
// the folders under it; one nested in an unsupported project (a web client inside a .NET project)
// is still its own component, and so is a nested project the language builds apart, such as a nested
// go.mod. Next to a root package of the same language, only nested packages with their own lockfile
// count; a Python service next to a Node root can't be part of it.
function discoverManifests(tree: string, files: string[], claimed: Claim[], hasRoot: boolean, rootPy: boolean, repoName: string, opts: LayoutOptions, seeds: FoundManifest[] = []): { found: FoundManifest[]; satellites: (FoundManifest & { reason: string; excludedApp?: boolean })[] } {
  const byDir = new Map<string, string[]>();
  for (const [dir, names] of namesByDir(files)) if (!skipSegment(dir, LOCKFILES.some((l) => names.includes(l)))) byDir.set(dir, names);
  const found: FoundManifest[] = [];
  const satellites: (FoundManifest & { reason: string; excludedApp?: boolean })[] = [];
  const add = (m: FoundManifest, ctx: HintContext) => {
    const decision = m.dir === "." ? null : satelliteDecision(tree, m, ctx);
    if (decision) satellites.push({ ...m, ...decision });
    else found.push(m);
  };
  for (const dir of [...byDir.keys()].sort((a, b) => (a === "." ? -1 : b === "." ? 1 : a.split("/").length - b.split("/").length || a.localeCompare(b)))) {
    const names = byDir.get(dir)!;
    const has = (n: string) => names.includes(n);
    const claim = deepest(claimed, dir);
    if (claim?.path === dir) continue;
    const hasAnyRoot = hasRoot || found.some((f) => f.dir === ".");
    const ctx: HintContext = { ...opts, hasRoot: hasAnyRoot, files };
    // The deepest project holding the folder: a component already placed, or a Node or Python
    // manifest found above it. A web client inside an unsupported project is still its own.
    const package_ = deepestFound([...found, ...satellites].filter((f) => f.kind !== "other"), dir);
    const outer = [claim, package_ && { path: package_.dir, kind: package_.kind }].filter((x): x is Claim => Boolean(x)).sort((a, b) => b.path.length - a.path.length)[0];
    // A Node package with its own lockfile inside a Python project, such as a UI inside a Python
    // package, is a project of its own, and so is a locked Python project inside a Node package.
    const free = (kind: "js" | "py") => !outer || (outer.kind !== "other" && outer.kind !== kind && (kind === "js" ? NODE_LOCKFILES : PY_LOCKFILES).some(has));
    if (dir !== "." && has("package.json") && free("js")) {
      const m: FoundManifest = { dir, kind: "js", manifest: `${dir}/package.json` };
      const decision = satelliteDecision(tree, m, ctx);
      if (decision) {
        satellites.push({ ...m, ...decision });
        continue;
      }
      if (!hasAnyRoot || NODE_LOCKFILES.some(has)) {
        found.push(m);
        continue;
      }
    }
    const py = pythonManifest(names);
    if (dir !== "." && py && free("py")) {
      const m: FoundManifest = { dir, kind: "py", manifest: `${dir}/${py}` };
      const decision = satelliteDecision(tree, m, ctx);
      if (decision) {
        satellites.push({ ...m, ...decision });
        continue;
      }
      if (!hasRoot || !rootPy || PY_LOCKFILES.some(has)) {
        found.push(m);
        continue;
      }
    }
    if (claim) continue;
    const rule = UNSUPPORTED_MANIFESTS.find((u) => names.some((n) => u.match.test(n)));
    if (!rule || (dir === "." && hasRoot)) continue;
    const enclosing = [...seeds.filter((s) => s.language === rule.language), ...found, ...satellites].filter((f) => within(dir, f.dir)).sort((a, b) => b.dir.length - a.dir.length)[0];
    const apart = enclosing && enclosing.kind === "other" && enclosing.language === rule.language && Boolean(rule.language.detect.ownUnit?.(tree, enclosing.dir, dir));
    if (enclosing && !apart) continue;
    const picked = pickManifest(names.filter((n) => rule.match.test(n)), dir === "." ? repoName : basename(dir));
    const bundle = picked.match(XCODE_BUNDLE)?.[1];
    const project = bundle ? `${picked}/${XCODE_MANIFEST[bundle]}` : picked;
    const manifest = dir === "." ? project : `${dir}/${project}`;
    if (workspaceOnly(tree, manifest, rule.language)) continue;
    add({ dir, kind: "other", manifest, stack: rule.language.detect.refine?.(manifest, readText(join(tree, manifest)), tree) ?? rule.stack, language: rule.language }, ctx);
  }
  return { found, satellites };
}

// The name a root-level project gives itself, so a Go module isn't called "go". A root with no
// name of its own, such as a Terraform module, takes the repo's.
function projectName(tree: string, manifest: string, repoName: string): string {
  const text = exists(join(tree, manifest)) ? readText(join(tree, manifest)) : "";
  if (manifest === "pyproject.toml") return text.match(/^name\s*=\s*["']([^"']+)["']/m)?.[1] ?? repoName;
  for (const l of LANGUAGES) {
    const named = l.detect.projectName?.(tree, manifest, text, repoName);
    if (named) return named;
  }
  return repoName;
}

export function lockfileIn(tree: string, dir: string, language?: Language, pm?: PackageManager | null): string | null {
  const candidates = (() => {
    if (pm) {
      const eco = ecosystemOf(pm);
      if (eco?.lockfiles.length) return eco.lockfiles;
    }
    if (language === "js" || language === "ts") return NODE_LOCKFILES;
    if (language === "py") return PY_LOCKFILES;
    if (language && language !== "other") {
      const lang = languageFile(language);
      if (lang?.detect.lockfiles?.length) return lang.detect.lockfiles;
    }
    return LOCKFILES;
  })();
  const name = candidates.find((l) => exists(join(tree, dir, l)));
  return name ? (dir === "." ? name : `${dir}/${name}`) : null;
}

export function discoverComponents(tree: string, files: string[], repoName?: string): Component[] {
  return discoverLayout(tree, files, repoName).components;
}

// A test script that runs the members' own scripts rather than a test runner over the code.
export const DELEGATES = /--workspaces?\b|(^|\s)-ws\b|(^|\s)(-r|--recursive)\b|--filter\b|\b(turbo|lerna|nx|wsrun|ultra)\b|\bworkspaces\s+(foreach|run)\b/;
const SCRIPT_CALL = /^(?:npm\s+run(?:-script)?|pnpm(?:\s+run)?|yarn(?:\s+run)?|bun\s+run)\s+([\w:.-]+)\s*$/;

// The test runner the workspace root runs itself, following a script that only calls another one.
function rootRunsTests(scripts: Record<string, string> | undefined): boolean {
  let script = scripts?.test;
  for (let hop = 0; script && hop < 3; hop++) {
    if (/no test specified/.test(script) || DELEGATES.test(script)) return false;
    const next = script.trim().match(SCRIPT_CALL)?.[1];
    if (!next || !scripts?.[next]) return true;
    script = scripts[next];
  }
  return false;
}

// A workspace member whose test script, past the scripts it only calls, hands over to another
// language's build tool on a manifest in the same folder, such as `"test": "pnpm run rust:test"` and
// `"rust:test": "cargo test --locked"` next to Cargo.toml: a project of that language, tested its way.
function wrappedProject(tree: string, dir: string, names: string[], scripts: Record<string, string>): { manifest: string; stack: string } | null {
  let body = scripts.test;
  for (let hop = 0; body && hop < 3; hop++) {
    const next = body.trim().match(SCRIPT_CALL)?.[1];
    if (!next || !scripts[next]) break;
    body = scripts[next];
  }
  if (!body || /no test specified/.test(body)) return null;
  for (const rule of UNSUPPORTED_MANIFESTS) {
    const runners = rule.language.detect.runners;
    const name = names.filter((n) => rule.match.test(n)).sort()[0];
    if (!runners || !name || !runners.test(body) || !rule.language.replay) continue;
    const manifest = `${dir}/${name}`;
    return { manifest, stack: rule.language.detect.refine?.(manifest, readText(join(tree, manifest)), tree) ?? rule.stack };
  }
  return null;
}

const JS_TEST = /(^|\/)(__tests__\/.+|[^/]+\.(test|spec)\.[cm]?[jt]sx?)$/;

// Tests of the root's own outside its members, such as the repo's scripts with their tests. A lint
// script with no tests beside it is tooling, not a project.
function rootTests(files: string[], elsewhere: string[]): boolean {
  return files.some((f) => JS_TEST.test(f) && !f.split("/").slice(0, -1).some((s) => s.startsWith(".") || SKIP_SEGMENT.test(s)) && !elsewhere.some((p) => within(f, p)));
}

const ROOT_APP_MANIFESTS: { names: string[]; match?: RegExp; stack: string; toolchain: string; suffix: string; language?: LanguageDef }[] = [
  { names: ["pyproject.toml", "setup.py", "requirements.txt"], stack: "python-behind-root-package", toolchain: "Python", suffix: "python" },
  ...rootAppRules(),
];

// A project in a language file's stack: scored when the stack is in the supported tier and the file
// has replay hooks, otherwise listed by name and share with the reason it isn't.
function languageComponent(tree: string, base: { id: string; path: string; manifest: string | null }, stackId: string, toolchain?: string): Component {
  const comp = { ...base, scripts: {}, changes: 0, changeShare: 0, assessed: false, toolchain: toolchain ?? stack(stackId).label, stack: stackId };
  const lang = languageOfStack(stackId);
  if (lang?.replay && supported(stackId)) {
    if (!base.manifest) return { ...comp, language: "other", notAssessedReason: `${stack(stackId).label} source with no manifest of its own, so the audit has nothing to install or test it from` };
    const c = lang.replay.classify(tree, base.path, base.manifest);
    return { ...comp, language: c.language, packageManager: c.packageManager };
  }
  const notes = lang?.detect.notes?.(tree, base.path, stackId) ?? [];
  return { ...comp, language: "other", notAssessedReason: `${notSupportedReason(stackId)}${notes.length ? `. Read from its files without running anything: ${notes.join("; ")}` : ""}` };
}

// A root package.json often holds only release tooling or a frontend bundle for the real app at the
// root, such as Django, Laravel or Rails. That app is listed with its own share of changes.
function rootApps(tree: string, files: string[], repoName: string): Component[] {
  const out: Component[] = [];
  const hasPy = files.some((f) => f.endsWith(".py") && !f.split("/").some((s) => SKIP_SEGMENT.test(s)));
  const rootNames = files.filter((f) => !f.includes("/"));
  for (const r of ROOT_APP_MANIFESTS) {
    const matched = r.match ? rootNames.filter((n) => r.match!.test(n)) : [];
    const manifest = r.names.find((n) => exists(join(tree, n))) ?? (matched.length ? pickManifest(matched, repoName) : undefined);
    if (!manifest || (r.suffix === "python" && !hasPy)) continue;
    const id = sanitizeId(projectName(tree, manifest, repoName));
    if (r.suffix === "python") out.push({ id, path: ".", language: "py", manifest, scripts: {}, changes: 0, changeShare: 0, assessed: false, toolchain: r.toolchain, stack: r.stack, notAssessedReason: notSupportedReason(r.stack) });
    else out.push(languageComponent(tree, { id, path: ".", manifest }, r.language?.detect.refine?.(manifest, readText(join(tree, manifest)), tree) ?? r.stack, r.toolchain));
  }
  return out;
}

const JS_SOURCE = /\.(c|m)?[jt]sx?$/;
const JS_CONFIG = /(^|\/)[^/]*(\.config|rc)\.(c|m)?[jt]s$/;

const NON_JS_MANIFEST_FILE = /^(?:Cargo\.toml|go\.mod|pyproject\.toml|setup\.py|pom\.xml|build\.gradle(?:\.kts)?|Gemfile|composer\.json|Package\.swift|pubspec\.yaml|mix\.exs)$|\.(?:cs|fs|vb)proj$/;

// A package.json that holds only repo or auxiliary tooling (such as markdownlint, prettier,
// release-it or a Playwright e2e harness): no runtime dependencies, entry points or test script,
// and no JS/TS product source or nested non-JS app manifest (e.g. `src-tauri/Cargo.toml`).
// Returns the devDependency names, or null when it is a real package.
function toolingOnlyPackage(tree: string, dir: string, files: string[], elsewhere: string[]): string[] | null {
  const pkg = readPackageJson(dir === "." ? tree : join(tree, dir)) as (ReturnType<typeof readPackageJson> & Record<string, unknown>) | null;
  if (!pkg) return null;
  const deps = ["dependencies", "peerDependencies", "optionalDependencies"].some((k) => Object.keys((pkg[k] as Record<string, string> | undefined) ?? {}).length > 0);
  const entry = ["main", "module", "exports", "bin", "types", "browser"].some((k) => pkg[k] !== undefined);
  const test = hasTestScript(pkg.scripts);
  if (deps || entry || test) return null;
  const prefix = dir === "." ? "" : `${dir}/`;
  const ownSource = files.some((f) => {
    if (prefix && !f.startsWith(prefix)) return false;
    const rel = prefix ? f.slice(prefix.length) : f;
    const parentSegs = rel.split("/").slice(0, -1);
    if (parentSegs.some((s) => s.startsWith(".") || SKIP_SEGMENT.test(s) || SATELLITE_SEGMENT.test(s) || DOCS_SEGMENT.test(s) || TOOLS_SEGMENT.test(s))) return false;
    if (elsewhere.some((p) => within(f, p))) return false;
    if (dir !== "." && rel.includes("/") && NON_JS_MANIFEST_FILE.test(basename(rel))) return true;
    if (!JS_SOURCE.test(rel) || rel.endsWith(".d.ts") || JS_CONFIG.test(rel)) return false;
    return true;
  });
  const tools = Object.keys((pkg.devDependencies as Record<string, string> | undefined) ?? {});
  return ownSource || tools.length === 0 ? null : tools;
}

function toolingOnlyRoot(tree: string, files: string[], others: Component[], elsewhere: string[]): string[] | null {
  return toolingOnlyPackage(tree, ".", files, [...others.filter((c) => c.path !== ".").map((c) => c.path), ...elsewhere]);
}

export interface Layout {
  components: Component[];
  satellites: Profile["satellites"];
  members: NonNullable<Profile["members"]>;
  excluded: string[];
  units: Unit[];
}

const deepest = <T extends { path: string }>(xs: T[], dir: string) => xs.filter((x) => within(dir, x.path)).sort((a, b) => b.path.length - a.path.length)[0];

// Where every folder that holds a manifest ended up. Each is placed exactly once; one that nothing
// accounts for is "unplaced", which the report lists rather than dropping it.
function placeUnits(files: string[], layout: Omit<Layout, "units">, workspace: { members: Set<string>; excluded: string[] }): Unit[] {
  const { components, satellites, members } = layout;
  return inventory(files, LOCKFILES).map((e): Unit => {
    const at = { path: e.dir, manifest: e.manifest };
    const comp = components.find((c) => c.path === e.dir && c.manifest);
    if (comp) return { ...at, placement: "component", source: workspace.members.has(e.dir) ? "workspace" : "manifest", reason: comp.notAssessedReason ? `a component, not assessed: ${comp.notAssessedReason}` : "a component" };
    const member = members.find((m) => m.path === e.dir);
    if (member) return { ...at, placement: "member", of: member.of, source: "workspace", reason: member.reason };
    const sat = satellites.find((x) => x.path === e.dir);
    if (sat) return { ...at, placement: "satellite", ...(deepest(components, e.dir) ? { of: deepest(components, e.dir).path } : {}), source: "hint", reason: sat.reason };
    if (e.skippedBy) return { ...at, placement: "excluded", source: "hint", reason: `it sits under ${e.skippedBy}/, which holds vendored, generated or test files` };
    if (workspace.excluded.some((d) => within(e.dir, d))) return { ...at, placement: "excluded", source: "workspace", reason: "the workspace leaves it out" };
    const owner = deepest(components, e.dir);
    if (owner) return { ...at, placement: "member", of: owner.path, source: "manifest", reason: `it sits inside ${owner.path === "." ? "the root project" : owner.path} and isn't a project of its own` };
    const satOwner = deepest(satellites, e.dir);
    if (satOwner) return { ...at, placement: "satellite", source: "hint", reason: `it sits inside ${satOwner.path}, ${satOwner.reason.replace(/^it /, "which ")}` };
    if (e.dir === ".") return { ...at, placement: "satellite", source: "workspace", reason: "the workspace root, which lists the projects under it" };
    return { ...at, placement: "unplaced", source: "manifest", reason: "the scan couldn't place it" };
  });
}

export function discoverLayout(tree: string, files: string[], repoName = basename(tree), opts: LayoutOptions = {}): Layout {
  const langIndex = buildDirLangIndex(files);
  const comps: Component[] = [];
  const memberSatellites: Profile["satellites"] = [];
  const memberList: Layout["members"] = [];
  const members = new Set<string>();
  const patterns = workspacePatterns(tree);
  // Folders the workspace leaves out on purpose aren't components of their own either.
  const included = patterns.filter((p) => !p.trim().startsWith("!"));
  const listed = included.length ? workspaceDirs(tree, patterns) : [];
  const excludedDirs = included.length < patterns.length ? workspaceDirs(tree, included).filter((d) => !listed.includes(d)) : [];
  if (included.length) {
    const all = listed.filter((d) => exists(join(tree, d, "package.json")));
    const rootPkg = readPackageJson(tree);
    const rootProject = Boolean(rootPkg) && !all.includes(".") && (rootRunsTests(rootPkg?.scripts) || rootTests(files, [...all, ...excludedDirs]));
    const wsCtx: HintContext = { ...opts, hasRoot: rootProject || all.includes("."), files };
    // Workspace members under tooling/ or examples/ are satellites too, unless nothing else exists.
    const reasons = new Map(all.map((d) => [d, d === "." ? null : satelliteDecision(tree, { dir: d, kind: "js", manifest: `${d}/package.json` }, wsCtx)]));
    const product = all.filter((d) => !reasons.get(d));
    const dirs = product.length ? product : all;
    if (product.length) for (const d of all.filter((x) => reasons.get(x))) {
      const dec = reasons.get(d)!;
      memberSatellites.push({ path: d, manifest: `${d}/package.json`, toolchain: "Node", ...dec });
    }
    // The workspace root is a project of its own beside its members when it runs a test runner itself,
    // as an app at the root of a pnpm workspace does, or has tests of its own. Members with no test
    // script of their own are then built and tested through the root's test run.
    const rootRuns = rootProject && rootRunsTests(rootPkg?.scripts);
    const rootId = sanitizeId(rootPkg?.name ?? "root");
    if (rootProject) comps.push({ id: rootId, path: ".", language: languageOf(tree, ".", files, langIndex), manifest: "package.json", scripts: rootPkg?.scripts ?? {}, changes: 0, changeShare: 0, assessed: false });
    const names = namesByDir(files);
    for (const dir of dirs) {
      const pkg = readPackageJson(join(tree, dir));
      members.add(dir);
      const wraps = dir === "." ? null : wrappedProject(tree, dir, names.get(dir) ?? [], pkg?.scripts ?? {});
      if (wraps) {
        comps.push(languageComponent(tree, { id: sanitizeId(basename(dir)), path: dir, manifest: wraps.manifest }, wraps.stack));
        continue;
      }
      if (rootRuns && dir !== "." && !hasTestScript(pkg?.scripts)) {
        memberList.push({ path: dir, manifest: `${dir}/package.json`, of: ".", reason: "it has no test script of its own, so the workspace root's test run covers it" });
        continue;
      }
      comps.push({
        id: dir === "." ? sanitizeId(pkg?.name ?? "root") : sanitizeId(basename(dir)),
        path: dir,
        language: languageOf(tree, dir, files, langIndex),
        manifest: dir === "." ? "package.json" : `${dir}/package.json`,
        scripts: pkg?.scripts ?? {},
        changes: 0,
        changeShare: 0,
        assessed: false,
      });
    }
  } else if (exists(join(tree, "package.json"))) {
    const pkg = readPackageJson(tree);
    comps.push({ id: sanitizeId(pkg?.name ?? "root"), path: ".", language: languageOf(tree, ".", files, langIndex), manifest: "package.json", scripts: pkg?.scripts ?? {}, changes: 0, changeShare: 0, assessed: false });
  } else if (exists(join(tree, "pyproject.toml")) || exists(join(tree, "setup.py")) || exists(join(tree, "requirements.txt"))) {
    const manifest = exists(join(tree, "pyproject.toml")) ? "pyproject.toml" : exists(join(tree, "setup.py")) ? "setup.py" : "requirements.txt";
    const pyName = exists(join(tree, "pyproject.toml")) ? readText(join(tree, "pyproject.toml")).match(/^name\s*=\s*["']([^"']+)["']/m)?.[1] : undefined;
    comps.push({ id: sanitizeId(pyName ?? "app"), path: ".", language: "py", manifest, scripts: {}, changes: 0, changeShare: 0, assessed: false });
    const uvMembers = uvWorkspaceMembers(tree);
    // A workspace root with no [project] of its own is virtual: only its members are projects.
    if (uvMembers.length && !/^\[project\]/m.test(pyproject(tree))) comps.pop();
    // Members under dev/, scripts/ or docs/ are tooling, as in a Node workspace, unless nothing else is.
    const uvCtx: HintContext = { ...opts, hasRoot: comps.some((c) => c.path === "."), files };
    const uvReasons = new Map(uvMembers.map((d) => [d, satelliteDecision(tree, { dir: d, kind: "py", manifest: `${d}/pyproject.toml` }, uvCtx)]));
    const uvProduct = uvMembers.some((d) => !uvReasons.get(d));
    for (const dir of uvMembers) {
      members.add(dir);
      const dec = uvReasons.get(dir);
      if (uvProduct && dec) {
        memberSatellites.push({ path: dir, manifest: `${dir}/pyproject.toml`, toolchain: "Python", ...dec });
        continue;
      }
      const name = pyproject(join(tree, dir)).match(/^name\s*=\s*["']([^"']+)["']/m)?.[1];
      comps.push({ id: sanitizeId(name ?? basename(dir)), path: dir, language: "py", manifest: `${dir}/pyproject.toml`, scripts: {}, changes: 0, changeShare: 0, assessed: false });
    }
  }
  const hasRoot = comps.some((c) => c.path === ".");
  if (exists(join(tree, "package.json"))) {
    const apps = rootApps(tree, files, repoName);
    const jsRoot = comps.find((c) => c.path === "." && c.manifest === "package.json");
    // A root package without a test script of its own goes with the app at the root, such as Django or
    // Laravel: it isn't assessed apart from that app, so its missing tests never read as the repo's.
    const unscored = apps.filter((a) => a.notAssessedReason);
    if (jsRoot && unscored.length && !hasTestScript(jsRoot.scripts)) {
      jsRoot.notAssessedReason = `it goes with the ${unscored[0].toolchain} app at the root, which isn't supported yet, so it isn't assessed on its own`;
    }
    for (const app of apps) {
      if (comps.some((c) => c.id === app.id)) app.id = sanitizeId(`${app.id}-${ROOT_APP_MANIFESTS.find((r) => r.stack === app.stack)!.suffix}`);
      comps.push(app);
    }
  }
  const rootPy = comps.some((c) => c.path === "." && c.language === "py");
  // A project of another language at the root, beside the root package.json, owns its language's
  // projects under it, as it would with no package.json: a solution's .csproj files are its members.
  const seeds: FoundManifest[] = comps.filter((c) => c.path === "." && c.stack && c.manifest && c.manifest !== "package.json" && languageOfStack(c.stack)).map((c) => ({ dir: ".", kind: "other", manifest: c.manifest!, stack: c.stack, language: languageOfStack(c.stack) }));
  for (const s of seeds) {
    const comp = comps.find((c) => c.path === "." && c.manifest === s.manifest)!;
    if (comp.notAssessedReason) continue;
    for (const p of s.language?.detect.parts?.(tree, ".") ?? []) comps.push(languageComponent(tree, { id: sanitizeId(basename(p.path)), path: p.path, manifest: p.manifest }, p.stack));
  }
  const claims: Claim[] = [...comps.filter((c) => c.path !== ".").map((c) => ({ path: c.path, kind: claimKind(c) })), ...memberSatellites.map((s) => ({ path: s.path, kind: claimKind({ manifest: s.manifest, language: s.toolchain === "Python" ? "py" : undefined }) })), ...memberList.map((m) => ({ path: m.path, kind: claimKind(m) })), ...excludedDirs.map((d) => ({ path: d, kind: "other" as const }))];
  const { found, satellites } = discoverManifests(tree, files, claims, hasRoot, rootPy, repoName, opts, seeds);
  const deferred = comps.length === 0 && found.length === 0;
  for (const m of deferred ? satellites : found) {
    const pkg = m.kind === "js" ? readPackageJson(join(tree, m.dir)) : null;
    let id = sanitizeId(m.dir === "." ? projectName(tree, m.manifest, repoName) : basename(m.dir));
    if (comps.some((c) => c.id === id)) id = sanitizeId(m.dir.replace(/\//g, "-"));
    if (m.kind === "other") {
      const comp = languageComponent(tree, { id, path: m.dir, manifest: m.manifest }, m.stack!);
      comps.push(comp);
      if (comp.notAssessedReason) continue;
      for (const p of m.language?.detect.parts?.(tree, m.dir) ?? []) {
        let partId = sanitizeId(basename(p.path));
        if (comps.some((c) => c.id === partId)) partId = sanitizeId(p.path.replace(/\//g, "-"));
        comps.push(languageComponent(tree, { id: partId, path: p.path, manifest: p.manifest }, p.stack));
      }
    } else {
      comps.push({ id, path: m.dir, language: m.kind === "js" ? languageOf(tree, m.dir, files, langIndex) : "py", manifest: m.manifest, scripts: pkg?.scripts ?? {}, changes: 0, changeShare: 0, assessed: false, packageManager: detectPackageManager(join(tree, m.dir)) });
    }
  }
  // A tooling-only root would take every change outside the projects and set the level with no tests.
  const jsRoot = comps.find((c) => c.path === "." && c.manifest === "package.json");
  const otherComps = comps.filter((c) => c !== jsRoot && c.stack !== "python-behind-root-package");
  if (!included.length && jsRoot && otherComps.length > 0) {
    const tools = toolingOnlyRoot(tree, files, otherComps, [...memberSatellites.map((s) => s.path), ...satellites.map((s) => s.dir)]);
    if (tools) {
      comps.splice(comps.indexOf(jsRoot), 1);
      if (!comps.some((c) => c.path === ".")) {
        memberSatellites.push({ path: ".", manifest: "package.json", toolchain: "Node", reason: `it holds only repo tooling (${tools.slice(0, 3).join(", ")}${tools.length > 3 ? ` and ${tools.length - 3} more` : ""}) and no product code, so the projects under it are the components` });
      }
    }
  }
  const rootPm = detectPackageManager(tree);
  const rootUnsupportedPm = unsupportedNodePackageManager(tree);
  // A workspace member installs from the workspace root's lockfile.
  for (const c of comps) {
    const isJs = c.language === "ts" || c.language === "js";
    const cPm = isJs ? (c.packageManager ?? rootPm) : c.packageManager ?? (c.language === "py" ? rootPm : null);
    c.lockfile = lockfileIn(tree, c.path, c.language, cPm) ?? (members.has(c.path) ? lockfileIn(tree, ".", c.language, cPm) : null);
    if (isJs && !c.notAssessedReason) {
      const unsup = unsupportedNodePackageManager(join(tree, c.path)) ?? (c.path === "." || members.has(c.path) ? rootUnsupportedPm : null);
      if (unsup) {
        c.notAssessedReason = `packageManager "${unsup}" isn't supported yet (supported Node package managers: npm, pnpm, yarn, bun)`;
      }
    }
    if (c.stack || c.language === "other") continue;
    c.stack = stackOf(tree, c, rootPm, members.has(c.path) && c.path !== ".");
    if (!supported(c.stack) && !c.notAssessedReason) c.notAssessedReason = notSupportedReason(c.stack);
  }
  const satelliteList: Profile["satellites"] = [...memberSatellites, ...(deferred ? [] : satellites.map((s) => ({ path: s.dir, manifest: s.manifest, toolchain: s.kind === "js" ? "Node" : s.kind === "py" ? "Python" : stack(s.stack!).label, reason: s.reason, ...(s.excludedApp ? { excludedApp: true } : {}) })))];
  // Unsupported source with no manifest, such as infra/*.tf, is listed by its top-level folder,
  // next to a root package too, so the root doesn't take its share of changes.
  const rootOnly = comps.length > 0 && comps.every((c) => c.path === ".");
  const rootStacks = new Set(comps.filter((c) => c.path === ".").map((c) => c.stack));
  const claimed = new Set([...comps.map((c) => c.path), ...satelliteList.map((s) => s.path), ...memberList.map((m) => m.path)].map((p) => p.split("/")[0]));
  const topDirs = [...langIndex.byTop.keys()].filter((d) => !d.startsWith(".") && !claimed.has(d) && !VENDORED.test(d) && !OUTPUT_SEGMENT.test(d));
  for (const dir of topDirs.sort()) {
    const inside = langIndex.byTop.get(dir) ?? [];
    const hit = UNSUPPORTED.find((u) => inside.some((f) => u.ext.test(f)));
    if (!hit) continue;
    // A root project's own folders, such as a Go root's packages or a PHP app's tests/, are part of
    // it; only its examples are listed apart.
    // By language, so a root build a language file refined (a Gradle build applying the Android
    // plugin) still owns its source folders.
    if ([...rootStacks].some((s) => sameLanguage(s, hit.stack)) && !EXAMPLE_SEGMENT.test(dir)) continue;
    const holds = SATELLITE_SEGMENT.test(dir) ? SATELLITE_HOLDS : DOCS_SEGMENT.test(dir) ? "the documentation build" : TOOLS_SEGMENT.test(dir) ? "repo tooling" : packagingSegment(tree, dir) ? PACKAGING_HOLDS : null;
    if (holds && comps.length > 0) {
      // No manifest of its own: the folder is listed, never one of its source files as if it were one.
      satelliteList.push({ path: dir, manifest: null, toolchain: stack(hit.stack).label, reason: `it sits under ${dir}/, which usually holds ${holds} rather than the product` });
      continue;
    }
    if (rootOnly && NOT_A_PROJECT.test(dir)) continue;
    comps.push({ ...languageComponent(tree, { id: sanitizeId(dir), path: dir, manifest: null }, hit.stack), lockfile: null });
  }
  const layout = { components: uniqueIds(comps), satellites: satelliteList, members: memberList, excluded: excludedDirs };
  return { ...layout, units: placeUnits(files, layout, { members, excluded: excludedDirs }) };
}

function sameLanguage(a: string | undefined, b: string): boolean {
  const la = languageOfStack(a);
  return a === b || (la !== undefined && la === languageOfStack(b));
}

// Every support entry the scan can put a component in; tests/supported.test.ts checks each is listed.
// A language file that refines a manifest's stack can assign any of its stacks.
export const DETECTED_STACKS: string[] = [...new Set([...PACKAGE_STACKS, ...UNSUPPORTED.map((u) => u.stack), ...UNSUPPORTED_MANIFESTS.map((u) => u.stack), ...ROOT_APP_MANIFESTS.map((r) => r.stack), ...LANGUAGES.filter((l) => l.detect.refine).flatMap((l) => l.stacks.map((s) => s.id))])];

// Folders that hold a root package's own tests, docs and samples rather than another project.
const NOT_A_PROJECT = /^(tests?|spec|__tests__|examples?|samples?|docs?|fixtures?|vendor|third_party|node_modules|scripts|tools|tooling|bin)$/;

// Two folders with one name, such as apps/api and services/api, would merge into one component.
function uniqueIds(comps: Component[]): Component[] {
  const count = new Map<string, number>();
  for (const c of comps) count.set(c.id, (count.get(c.id) ?? 0) + 1);
  const taken = new Set<string>();
  for (const c of comps) {
    if ((count.get(c.id) ?? 0) > 1 && c.path !== ".") c.id = sanitizeId(c.path.replace(/\//g, "-"));
    let id = c.id;
    for (let i = 2; taken.has(id); i++) id = `${c.id}-${i}`;
    c.id = id;
    taken.add(id);
  }
  return comps;
}

// An open-ended major-only lower bound (e.g. ">= 18", "> 18", "*", "latest") does not pin a runtime version;
// minor/patch lower bounds like ">=22.14.0" follow npm's engines.node convention and count as pinned.
export function isPinnedSemver(range: string | undefined): boolean {
  if (!range) return false;
  const trimmed = range.trim();
  if (!trimmed) return false;
  if (/^(?:\*|x|X|latest|>=?\s*v?\d+)$/i.test(trimmed)) return false;
  return true;
}

function nodePins(tree: string, dir: string, pm: PackageManager | null, label: string, found: string[], missing: string[]): void {
  const pkg = readPackageJson(join(tree, dir));
  const prefix = dir === "." ? "" : `${dir}/`;
  // A Bun project runs on Bun, so the Bun version is the pin that matters.
  if (pm === "bun") {
    const bunPin = [".bun-version", ".tool-versions"].find((f) => exists(join(tree, dir, f)) || exists(join(tree, f)));
    if (/^bun@/.test(pkg?.packageManager ?? "")) found.push(`${prefix}package.json packageManager`);
    else if (isPinnedSemver(pkg?.engines?.bun)) found.push(`${prefix}package.json engines.bun`);
    else if (bunPin) found.push(exists(join(tree, dir, bunPin)) ? `${prefix}${bunPin}` : bunPin);
    else missing.push(`the Bun version${label} (packageManager or engines.bun in package.json)`);
    return;
  }
  const nodePin = [".nvmrc", ".node-version", ".tool-versions"].find((f) => exists(join(tree, dir, f)) || exists(join(tree, f)));
  if (nodePin) found.push(exists(join(tree, dir, nodePin)) ? `${prefix}${nodePin}` : nodePin);
  else if (isPinnedSemver(pkg?.engines?.node)) found.push(`${prefix}package.json engines.node`);
  else if (pkg?.volta?.node) found.push(`${prefix}package.json volta`);
  else missing.push(`the Node version${label} (.nvmrc or engines.node)`);
  if (pm === "pnpm" || pm === "yarn") {
    const path = pm === "yarn" ? yarnPath(tree, dir) : null;
    if ((pkg?.packageManager ?? "").toLowerCase().startsWith(`${pm}@`)) found.push(`${prefix}package.json packageManager`);
    else if (path) found.push(`${path} yarnPath`);
    else missing.push(`the ${pm} version${label} (packageManager in package.json)`);
  }
}

// Versions the repo's declared image pins, which count the same as a pin file.
function dockerfilePins(tree: string, dockerfile: string | undefined): { node: boolean; pm: Set<string>; python: boolean } {
  const out = { node: false, pm: new Set<string>(), python: false };
  if (!dockerfile || !exists(join(tree, ".cursor", dockerfile))) return out;
  let path: string;
  try {
    path = containedPath(tree, [".cursor", dockerfile], ".cursor/environment.json");
  } catch {
    return out;
  }
  const text = readText(path);
  out.node = /^\s*FROM\s+(?:\S+\/)?node:\d/im.test(text) || /^\s*(ARG|ENV)\s+NODE_(VERSION|MAJOR)[= ]\s*\d/im.test(text);
  out.python = /^\s*FROM\s+(?:\S+\/)?python:\d/im.test(text) || /^\s*(ARG|ENV)\s+PYTHON_(VERSION|MAJOR)[= ]\s*\d/im.test(text);
  for (const m of text.matchAll(/\b(?:corepack\s+(?:prepare|install\s+-g)|npm\s+(?:i|install)\s+-g)\s+(pnpm|yarn)@\d/g)) out.pm.add(m[1]);
  for (const m of text.matchAll(/^\s*(?:ARG|ENV)\s+(PNPM|YARN)_VERSION[= ]\s*\S/gim)) out.pm.add(m[1].toLowerCase());
  return out;
}

function toolchain(tree: string, files: string[], pm: PackageManager | null, components: Component[], dockerfile?: string) {
  const found: string[] = [];
  let missing: string[] = [];
  const activeComponents = components.some((c) => c.assessed) ? components.filter((c) => c.assessed) : components;
  const nodeLang = (c: Component) => c.language === "ts" || c.language === "js";
  const hasRootNodeWorkspace = Boolean(readPackageJson(tree)?.workspaces) || exists(join(tree, "pnpm-workspace.yaml"));
  const isNode =
    exists(join(tree, "package.json")) &&
    (activeComponents.length === 0 ||
      activeComponents.some((c) => nodeLang(c) && (c.path === "." || !c.packageManager || hasRootNodeWorkspace)));
  // Python's pin matters when an assessed Python component is built and tested, not because a .py file
  // sits in testdata/, an example, a helper script, or an unassessed excluded component.
  const isPy = activeComponents.length ? activeComponents.some((c) => c.language === "py") : files.some((f) => f.endsWith(".py") && !isNonProductPath(f) && !isTestFile(f));
  if (isNode) nodePins(tree, ".", pm, "", found, missing);
  for (const c of activeComponents.filter((x) => x.path !== "." && nodeLang(x))) {
    if (c.packageManager || !isNode) nodePins(tree, c.path, c.packageManager ?? null, ` for ${c.id}`, found, missing);
  }
  if (isPy) {
    if (exists(join(tree, ".python-version")) || activeComponents.some((c) => c.language === "py" && c.path !== "." && exists(join(tree, c.path, ".python-version")))) {
      found.push(".python-version");
    } else if (activeComponents.some((c) => c.language === "py") || !exists(join(tree, "package.json"))) {
      missing.push("the Python version (.python-version)");
    }
  }
  // A language file pins its own toolchain, such as the go line in go.mod.
  for (const c of activeComponents) {
    const lang = languageFile(c.language);
    if (!lang?.replay) continue;
    const p = lang.replay.pins(tree, c.path);
    found.push(...p.found);
    missing.push(...p.missing.map((m) => (activeComponents.length > 1 ? `${m} for ${c.id}` : m)));
  }
  const pins = dockerfilePins(tree, dockerfile);
  const image = `.cursor/${dockerfile}`;
  missing = missing.filter((m) => !(pins.node && /the Node version/.test(m)) && !(pins.python && /the Python version/.test(m)) && ![...pins.pm].some((p) => m.startsWith(`the ${p} version`)));
  if (pins.node) found.push(`${image} (Node)`);
  if (pins.python) found.push(`${image} (Python)`);
  for (const p of pins.pm) found.push(`${image} (${p})`);
  if (found.length === 0 && missing.length === 0) missing.push("a toolchain version this rubric can read (.nvmrc, engines.node, .python-version or the declared image)");
  return { pinned: missing.length === 0 && found.length > 0, files: [...new Set(found)], missing };
}

// Files written for agents: what they say is what an agent will do.
const AGENT_PATTERNS: RegExp[] = [
  /(^|\/)AGENTS\.md$/,
  /(^|\/)CLAUDE\.md$/,
  /^\.cursorrules$/,
  /^\.cursor\/rules\/.+\.(mdc|md)$/,
  /^\.github\/copilot-instructions\.md$/,
  /^\.github\/instructions\/.+\.instructions\.md$/,
  /^\.(cursor|claude|agents)\/skills\/[^/]+\/SKILL\.md$/,
];

const INSTRUCTION_PATTERNS: RegExp[] = [...AGENT_PATTERNS, /^(\.github\/|docs\/)?CONTRIBUTING\.md$/i, /^README\.md$/i];

export function agentFacing(file: string): boolean {
  return AGENT_PATTERNS.some((p) => p.test(file));
}

// Agent instructions and contributor guides come first and the README last, so a README command
// they already give is checked once, where it's written for people working on the repo.
function instructionRank(f: string): number {
  if (/^README\.md$/i.test(f)) return 2;
  if (/(^|\/)SKILL\.md$/.test(f)) return 1;
  return 0;
}

const INSTRUCTION_SKIP_DIR = /^(?:codelabs?|examples?|samples?|demos?)$/i;

export function instructionFiles(files: string[]): string[] {
  return files
    .filter((f) => {
      if (!INSTRUCTION_PATTERNS.some((p) => p.test(f)) || ownSkillPath(f)) return false;
      if (/^\.(cursor|claude|agents)\/skills\//.test(f)) return true;
      const dirs = f.split("/").slice(0, -1);
      if (dirs.some((s) => (SKIP_SEGMENT.test(s) && !s.startsWith(".")) || INSTRUCTION_SKIP_DIR.test(s))) return false;
      return true;
    })
    .map((f, i) => ({ f, i }))
    .sort((a, b) => instructionRank(a.f) - instructionRank(b.f) || a.i - b.i)
    .map((x) => x.f);
}

// Genuine ecosystem lockfiles (Go, Rust, Ruby, PHP, JVM, .NET, Bun, etc.) beyond the rubric's
// JS/Python list, excluding manifest/CPM files (`go.mod`, `Directory.Packages.props`), so frozen
// installs and `.cursor/environment.json` overrides recognize real lockfiles without passing manifest-only repos.
const LATER_LOCKFILES = [...new Set(LANGUAGES.flatMap((l) => l.detect.lockfiles ?? []).filter((f) => f !== "Directory.Packages.props"))];

const RUNNER_DEPS = /^(vitest|jest|mocha|jasmine|ava|tap|uvu|karma|@playwright\/test|cypress|pytest|nose2?|tox|nox|rspec|minitest|phpunit\/phpunit|pestphp\/pest)$/;

// What else says a component has tests, besides files matching its test-file rule: a test runner
// among its dependencies, a script named for tests, or a CI step that runs in its folder. "No tests"
// stands only when none of these is there.
function testSignals(tree: string, c: Component, ci: string[]): string[] {
  const out = Object.entries(c.scripts ?? {})
    .filter(([n, body]) => /^(test|spec)/i.test(n) && !/no test specified/i.test(body ?? ""))
    .map(([n]) => `a "${n}" script`);
  const isJs = c.language === "js" || c.language === "ts";
  const pkg = isJs ? readPackageJson(join(tree, c.path)) : null;
  const deps = Object.keys({ ...(pkg?.dependencies ?? {}), ...(pkg?.devDependencies ?? {}) }).filter((d) => RUNNER_DEPS.test(d));
  const py = c.language === "py" && exists(join(tree, c.path, "pyproject.toml")) ? readText(join(tree, c.path, "pyproject.toml")) : "";
  for (const m of py.matchAll(/["']?\b(pytest|nose2|tox|nox)\b/g)) deps.push(m[1]);
  out.push(...[...new Set(deps)].map((d) => `${d} among its dependencies`));
  if (c.path !== ".") {
    const at = c.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const step = new RegExp(`(working-directory:\\s*\\.?/?${at}\\b|cd\\s+\\.?/?${at}\\b)[^\\n]*(?:\\n[^\\n]*){0,6}\\btest`, "i");
    const hit = ci.find((f) => step.test(readText(join(tree, f))));
    if (hit) out.push(`a CI step in ${hit} that runs in ${c.path}`);
  }
  return out;
}

export function buildProfile(repo: string, tree: string, rubric: Rubric, commit = "HEAD", maxFiles = MAX_FILES): Profile {
  const { files, cut } = listFilesScoped(tree, { includeHidden: true, maxFiles, outputDirs: true });
  const pm = detectPackageManager(tree);
  const counts: ChangeCounts = changeCounts(repo, rubric, commit);
  const hintShare = rubric.components.satelliteHintShare;
  const { components, satellites, members, excluded, units } = discoverLayout(tree, files, basename(repo), hintShare === undefined ? {} : { shareOf: (d) => shareUnder(counts, d), hintShare });
  // A folder the file cap left partly unlisted may hold projects the scan never saw. Unless a
  // component already covers it, it's listed with its own share of changes, so it can't vanish.
  for (const dir of cut.filter((d) => !components.some((c) => c.path !== "." && within(c.path, d)))) {
    let id = sanitizeId(dir);
    for (let i = 2; components.some((c) => c.id === id); i++) id = `${sanitizeId(dir)}-${i}`;
    components.push({ id, path: dir, language: "other", manifest: null, scripts: {}, changes: 0, changeShare: 0, assessed: false, lockfile: null, notAssessedReason: capCutReason(maxFiles) });
  }
  const excludedUnits = [...new Set([...units.filter((u) => u.placement === "excluded").map((u) => u.path), ...excluded])];
  const unitFiles = units
    .filter((u) => u.path === "." && u.placement === "satellite" && u.manifest)
    .flatMap((u) => [u.manifest!, ...(u.manifest === "package.json" ? ["pnpm-workspace.yaml", "lerna.json"] : [])]);
  const ownership = assignShares(components, satellites, counts, rubric, { members, excluded: excludedUnits, unitFiles });
  const totalChanges = ownership.counted ? ownership.changes : components.reduce((s, c) => s + c.changes, 0);
  const supported = components.filter((c) => !c.notAssessedReason && rubric.mutation.languages.includes(c.language === "other" ? "x" : c.language));
  for (const c of components) {
    if (!c.notAssessedReason && c.language === "other") c.notAssessedReason = "no supported toolchain found";
    // A supported stack whose language an older rubric doesn't list: say so, rather than no reason.
    else if (!c.notAssessedReason && !rubric.mutation.languages.includes(c.language)) c.notAssessedReason = `${c.stack ? stack(c.stack).label : c.language} isn't scored under rubric ${rubric.version}`;
  }
  // At an equal share, a package with a test script goes before one without, so a cap that falls
  // among packages with no recent changes keeps the ones that can be tested.
  const untested = (c: Component) => (c.language === "ts" || c.language === "js") && !hasTestScript(c.scripts);
  supported.sort((a, b) => b.changeShare - a.changeShare || Number(untested(a)) - Number(untested(b)));
  supported.slice(0, rubric.components.maxAssessed).forEach((c) => (c.assessed = true));
  supported.slice(rubric.components.maxAssessed).forEach((c) => (c.notAssessedReason = `outside the ${rubric.components.maxAssessed} most active components`));
  if (rubric.attribution) {
    const ci = files.filter((f) => isCiFile(f, tree));
    for (const c of components.filter((x) => x.assessed)) {
      c.testFiles = ownTestFiles(files, { components, satellites }, c);
      c.testSignals = testSignals(tree, c, ci);
    }
  }
  const envPath = join(tree, ".cursor", "environment.json");
  let environmentJson: Profile["environmentJson"] = null;
  if (exists(envPath)) {
    try {
      const env = readJson<{ install?: string; start?: string; build?: { dockerfile?: string; context?: string } }>(envPath);
      environmentJson = { path: ".cursor/environment.json", install: env.install, start: env.start, build: env.build?.dockerfile ? { dockerfile: env.build.dockerfile, context: env.build.context } : undefined };
    } catch {
      environmentJson = { path: ".cursor/environment.json" };
    }
  }
  return {
    ...(counts.failed ? { sharesUnread: counts.failed } : {}),
    repoType: components.filter((c) => c.manifest).length > 1 ? "monorepo" : "single",
    packageManager: pm,
    manifests: files.filter((f) => /(^|\/)(package\.json|pyproject\.toml|setup\.py|requirements[^/]*\.txt|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|Gemfile|composer\.json|Package\.swift|pubspec\.yaml|[^/]+\.(csproj|fsproj|vbproj|sln))$/.test(f) && !f.split("/").slice(0, -1).some((s) => SKIP_SEGMENT.test(s))),
    lockfiles: files.filter((f) => [...rubric.components.lockfiles, ...LATER_LOCKFILES].includes(basename(f)) && (dirname(f) === "." || components.some((c) => c.packageManager && c.path === dirname(f)))),
    ciFiles: files.filter((f) => isCiFile(f, tree)),
    instructionFiles: instructionFiles(files),
    toolchain: toolchain(tree, files.filter((f) => !f.split("/").slice(0, -1).some((s) => OUTPUT_SEGMENT.test(s))), pm, components, environmentJson?.build?.dockerfile),
    environmentJson,
    components,
    satellites,
    members,
    units,
    ownership,
    historyDays: rubric.components.historyDays,
    totalChanges,
  };
}

export type ComponentArchetype = Archetype;
export type ClassifiedArchetype = Archetype | "undetermined";
export type ServiceExemption = "library_component";

export interface ArchetypeClassification {
  component: string;
  path: string;
  archetype: ClassifiedArchetype;
  source: "policy" | "structural";
  exempt: ServiceExemption | null;
  requiresServiceGates: boolean | null;
  signals: string[];
  backingStores: string[];
  externalApis: string[];
  settleBy: SettleBy | null;
}

const NODE_SERVICE_DEPS = new Set([
  "express",
  "fastify",
  "koa",
  "hono",
  "@nestjs/core",
  "@hapi/hapi",
  "hapi",
  "restify",
  "@grpc/grpc-js",
  "apollo-server",
  "@apollo/server",
  "graphql-yoga",
  "@trpc/server",
  "bullmq",
  "agenda",
  "@temporalio/worker",
  "socket.io",
]);

const WS_SERVER_EXPLICIT = /\b(?:WebSocketServer|ws\.Server|WebSocket\.Server)\b/;
const WS_SERVER_IMPORT = /\bimport\s*\{[^}]*\bServer\b[^}]*\}\s*from\s*["']ws["']|\b(?:const|let|var)\s*\{[^}]*\bServer\b[^}]*\}\s*=\s*require\(\s*["']ws["']\s*\)|\brequire\(\s*["']ws["']\s*\)\.Server\b/;

function fileUsesWsServer(text: string): boolean {
  if (WS_SERVER_EXPLICIT.test(text)) return true;
  if (/\bnew\s+(?:\w+\.)?Server\s*\(/.test(text) && WS_SERVER_IMPORT.test(text)) return true;
  const alias =
    text.match(/\bimport\s+(?:\*\s+as\s+)?([A-Za-z_$][\w$]*)\s+from\s+["']ws["']/)?.[1] ??
    text.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*require\(\s*["']ws["']\s*\)/)?.[1];
  if (!alias) return false;
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\bnew\\s+${escaped}\\.Server\\s*\\(`).test(text);
}

const NODE_APP_DEPS = new Set([
  "next",
  "nuxt",
  "@remix-run/react",
  "@sveltejs/kit",
  "astro",
  "gatsby",
  "electron",
  "react-native",
  "expo",
  "@angular/core",
]);

const NODE_DEV_APP_DEPS = new Set(["vite", "react-dom", "vue", "svelte", "next", "nuxt", "astro", "@sveltejs/kit", "storybook", "@storybook/react"]);
const NODE_CLI_DEPS = new Set(["commander", "yargs", "oclif", "@oclif/core", "cac", "citty", "meow", "clipanion", "ink", "inquirer", "@clack/prompts"]);

const PY_SERVICE_DEPS = /\b(fastapi|flask|starlette|tornado|aiohttp|sanic|litestar|falcon|grpcio)\b/i;
// What runs a Python service or worker, rather than the framework it is written in.
const PY_SERVER_RUNNERS = /\b(uvicorn|gunicorn|hypercorn|daphne|waitress|granian|celery|dramatiq)\b/i;
// Trove classifier a package published as a library declares.
const PY_LIBRARY_CLASSIFIER = /Topic :: Software Development :: Libraries/;
const PY_APP_DEPS = /\b(django|streamlit|gradio|dash|panel)\b/i;
const GO_SERVICE_DEPS = /\b(github\.com\/gin-gonic\/gin|github\.com\/labstack\/echo|github\.com\/gofiber\/fiber|github\.com\/go-chi\/chi|github\.com\/gorilla\/mux|google\.golang\.org\/grpc)\b/;
const GO_CLI_DEPS = /\b(github\.com\/spf13\/cobra|github\.com\/urfave\/cli)\b/;
const RUST_SERVICE_DEPS = /^\s*(axum|actix-web|rocket|warp|tonic|poem|salvo)\s*=/m;
const RUST_CLI_DEPS = /^\s*(clap|structopt|argh|bpaf)\s*=/m;
const JVM_SERVICE_DEPS = /\b(spring-boot-starter-web|spring-boot-starter-webflux|spring-boot-starter-graphql|io\.quarkus|io\.micronaut|ktor-server|dropwizard-core)\b/;
const DOTNET_SERVICE_DEPS = /\b(Microsoft\.NET\.Sdk\.Web|Microsoft\.AspNetCore|Grpc\.AspNetCore)\b/;
const PHP_SERVICE_DEPS = /\b(laravel\/framework|symfony\/framework-bundle|slim\/slim|cakephp\/cakephp)\b/;
const RUBY_SERVICE_DEPS = /\b(rails|sinatra|hanami|grape|sidekiq|puma)\b/;

const BACKING_STORE_PATTERNS: { store: string; re: RegExp }[] = [
  { store: "postgres", re: /(?<![\w-])@prisma\/client\b|\b(pg|postgres|postgresql|psycopg2?|asyncpg|pgx|lib\/pq|npgsql|org\.postgresql|spring-boot-starter-data-jpa|typeorm|sequelize|drizzle-orm|knex|sqlalchemy|sqlx|diesel)\b/i },
  { store: "mysql", re: /\b(mysql2?|mariadb|pymysql|go-sql-driver\/mysql|mysql-connector)\b/i },
  { store: "mongodb", re: /\b(mongodb|mongoose|pymongo|motor|mongo-driver|spring-boot-starter-data-mongodb)\b/i },
  { store: "redis", re: /(?<![\w-])@upstash\/redis\b|\b(ioredis|redis\/rueidis|redis|go-redis|lettuce-core|jedis|stackexchange\.redis)\b/i },
  { store: "kafka", re: /\b(kafkajs|confluent-kafka|redpanda|segmentio\/kafka-go|rdkafka|spring-kafka|aiokafka)\b/i },
  { store: "minio", re: /(?<![\w-])@aws-sdk\/client-s3\b|\b(minio|boto3|aws-sdk-go.*\/s3)\b/i },
  { store: "rabbitmq", re: /\b(amqplib|pika|rabbitmq|amqp091-go|spring-boot-starter-amqp)\b/i },
  { store: "elasticsearch", re: /(?<![\w-])@elastic\/elasticsearch\b|\b(elasticsearch|opensearch)\b/i },
  { store: "mailpit", re: /\b(mailpit|nodemailer|smtp)\b/i },
];

// Specific external vendor SDKs (never generic HTTP clients like fetch, axios, requests, net/http).
const EXTERNAL_VENDOR_SDKS: { vendor: string; re: RegExp }[] = [
  { vendor: "stripe", re: /\b(stripe|stripe-go|stripe-java|Stripe\.net)\b/i },
  { vendor: "plaid", re: /\b(plaid|plaid-python|plaid-go)\b/i },
  { vendor: "twilio", re: /\b(twilio|twilio-go)\b/i },
  { vendor: "sendgrid", re: /(?<![\w-])@sendgrid\/mail\b|\bsendgrid\b/i },
  { vendor: "auth0", re: /(?<![\w-])@auth0\/|\b(auth0|express-oauth2-jwt-bearer)\b/i },
  { vendor: "okta", re: /(?<![\w-])@okta\/|\bokta-sdk\b/i },
  { vendor: "openai", re: /(?<![\w-])@openai\/|\bopenai\b/i },
  { vendor: "anthropic", re: /(?<![\w-])@anthropic-ai\/sdk\b|\banthropic\b/i },
  { vendor: "slack", re: /(?<![\w-])@slack\/web-api\b|\b(slack_sdk|slack-go\/slack|slack-go)\b/i },
  { vendor: "github", re: /(?<![\w-])@octokit\/|\b(pygithub|go-github)\b/i },
  { vendor: "braintree", re: /(?<![\w@/-])(?:braintree|braintree-web|braintree-web-drop-in|braintree_ruby|braintree-java)(?![\w/-])/i },
  { vendor: "adyen", re: /(?<![\w-])@adyen\/api-library\b|\badyen\b/i },
  { vendor: "supabase", re: /(?<![\w-])@supabase\/supabase-js\b/i },
];

function stripTomlComment(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

// True when `]` closes a TOML array outside quoted strings (so PEP 508 extras like
// `"uvicorn[standard]>=0.30"` never terminate `[project] dependencies` early).
function hasUnquotedCloseBracket(line: string): boolean {
  return line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "").includes("]");
}

export function extractPyprojectRuntimeDeps(text: string): string {
  const out: string[] = [];
  const lines = text.split("\n");
  let section = "";
  let inArray = false;
  for (const raw of lines) {
    const clean = stripTomlComment(raw);
    const trimmed = clean.trim();
    if (!trimmed) continue;
    if (!inArray) {
      const header = trimmed.match(/^\[([^\]]+)\]$/);
      if (header) {
        section = header[1].trim();
        inArray = false;
        continue;
      }
    }
    if (section === "project") {
      if (inArray) {
        out.push(trimmed);
        if (hasUnquotedCloseBracket(trimmed)) inArray = false;
        continue;
      }
      const depMatch = trimmed.match(/^dependencies\s*=\s*(\[.*)$/);
      if (depMatch) {
        out.push(depMatch[1]);
        if (!hasUnquotedCloseBracket(depMatch[1])) inArray = true;
      }
    } else if (section === "tool.poetry.dependencies") {
      if (!/^python\s*=/.test(trimmed)) out.push(trimmed);
    } else if (section === "tool.flit.metadata") {
      if (inArray) {
        out.push(trimmed);
        if (hasUnquotedCloseBracket(trimmed)) inArray = false;
        continue;
      }
      const reqMatch = trimmed.match(/^requires\s*=\s*(\[.*)$/);
      if (reqMatch) {
        out.push(reqMatch[1]);
        if (!hasUnquotedCloseBracket(reqMatch[1])) inArray = true;
      }
    }
  }
  return out.join("\n");
}

function hasStaticPyprojectRuntimeDeps(text: string): boolean {
  const chunk = extractPyprojectRuntimeDeps(text);
  if (!chunk.trim()) return false;
  // Empty `[project] dependencies = []` or `[tool.flit.metadata] requires = []` (e.g. `uv init`
  // default) carries no quoted dependency entries and must not suppress sibling requirements*.txt
  // or the source-import check. Poetry dependencies use `pkg = ...` lines (single `=`, not `==`).
  return /["'][^"']+["']/.test(chunk) || /^[A-Za-z0-9._-]+\s*=(?!=)/m.test(chunk);
}

// The modules go.mod requires directly. An `// indirect` requirement is a dependency of a dependency,
// which says nothing about what the module itself does: a CLI that pulls in a registry client gets
// its HTTP router too.
function extractGoModRequires(text: string): string {
  const out: string[] = [];
  const lines = text.split("\n");
  let inBlock = false;
  for (const raw of lines) {
    if (/\/\/\s*indirect\b/.test(raw)) continue;
    const clean = raw.replace(/\/\/.*$/, "").trim();
    if (!clean) continue;
    if (inBlock) {
      if (clean === ")") {
        inBlock = false;
        continue;
      }
      out.push(clean);
      continue;
    }
    if (/^require\s*\($/.test(clean)) {
      inBlock = true;
      continue;
    }
    const single = clean.match(/^require\s+(.+)$/);
    if (single && !single[1].startsWith("(")) out.push(single[1]);
  }
  return out.join("\n");
}

function extractCargoRuntimeDeps(text: string): string {
  const out: string[] = [];
  const lines = text.split("\n");
  let inRuntimeDeps = false;
  for (const raw of lines) {
    const clean = raw.replace(/#.*$/, "");
    const trimmed = clean.trim();
    if (!trimmed) continue;
    const header = trimmed.match(/^\[([^\]]+)\]$/);
    if (header) {
      const sec = header[1].trim();
      const subDep = sec.match(/^(?:target\.[^.]+\.)?dependencies\.([A-Za-z0-9_-]+)$/);
      if (subDep) {
        out.push(`${subDep[1]} = {}`);
        inRuntimeDeps = false;
      } else {
        inRuntimeDeps = sec === "dependencies" || /^target\..+\.dependencies$/.test(sec);
      }
      continue;
    }
    if (inRuntimeDeps) out.push(clean);
  }
  return out.join("\n");
}

function extractPomRuntimeDeps(text: string): string {
  const withoutComments = text.replace(/<!--[\s\S]*?-->/g, "");
  const withoutManaged = withoutComments.replace(/<dependencyManagement\b[^>]*>[\s\S]*?<\/dependencyManagement>/gi, "");
  const out: string[] = [];
  for (const block of withoutManaged.matchAll(/<dependencies\b[^>]*>([\s\S]*?)<\/dependencies>/gi)) {
    for (const dep of block[1].matchAll(/<dependency\b[^>]*>([\s\S]*?)<\/dependency>/gi)) {
      if (/<scope>\s*test\s*<\/scope>/i.test(dep[1])) continue;
      out.push(dep[1]);
    }
  }
  return out.join("\n");
}

function extractGradleRuntimeDeps(text: string): string {
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const trimmed = raw.replace(/\/\/.*$/, "").trim();
    if (/^(?:implementation|api|runtimeOnly|compileOnly|compile)\b/.test(trimmed)) out.push(trimmed);
  }
  return out.join("\n");
}

function extractRuntimeManifestChunk(rel: string, text: string): string {
  const lower = rel.toLowerCase();
  if (lower.endsWith("pyproject.toml")) return extractPyprojectRuntimeDeps(text);
  if (/(?:^|\/)requirements[^/]*\.txt$/.test(lower)) {
    return text
      .split("\n")
      .map((l) => l.replace(/#.*$/, "").trim())
      .filter((l) => Boolean(l) && !l.startsWith("-"))
      .join("\n");
  }
  if (lower.endsWith("go.mod")) return extractGoModRequires(text);
  if (lower.endsWith("cargo.toml")) return extractCargoRuntimeDeps(text);
  if (lower.endsWith("pom.xml")) return extractPomRuntimeDeps(text);
  if (lower.endsWith("build.gradle") || lower.endsWith("build.gradle.kts")) return extractGradleRuntimeDeps(text);
  if (lower.endsWith("composer.json")) {
    try {
      const doc = JSON.parse(text) as { require?: Record<string, string> };
      return Object.keys(doc.require ?? {}).join("\n");
    } catch {
      return "";
    }
  }
  if (/\.(?:cs|fs|vb)proj$/.test(lower)) {
    return text
      .split("\n")
      .filter((l) => /<Project\b[^>]*\bSdk=|<PackageReference\b|<FrameworkReference\b/i.test(l))
      .join("\n");
  }
  return text;
}

function parseTomlStringArray(section: string, key: string): string[] {
  const m = section.match(new RegExp(`^\\s*${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, "m"));
  if (!m) return [];
  return [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1].replace(/^\.\//, "").replace(/\/$/, ""));
}

function cargoGlobMatch(pattern: string, target: string): boolean {
  const re = new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]+")}$`);
  return re.test(target);
}

function cargoWorkspaceSpec(cargoText: string): { hasWorkspace: boolean; members: string[]; exclude: string[] } {
  const m = cargoText.match(/^\[workspace\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m);
  if (!m) return { hasWorkspace: false, members: [], exclude: [] };
  return {
    hasWorkspace: true,
    members: parseTomlStringArray(m[1], "members"),
    exclude: parseTomlStringArray(m[1], "exclude"),
  };
}

function manifestsForLanguage(language: Language): string[] {
  switch (language) {
    case "py":
      return ["pyproject.toml", "requirements.txt"];
    case "go":
      return ["go.mod"];
    case "rust":
      return ["Cargo.toml"];
    case "java":
    case "kotlin":
      return ["pom.xml", "build.gradle", "build.gradle.kts"];
    case "php":
      return ["composer.json"];
    case "ruby":
      return ["Gemfile"];
    case "csharp":
    case "js":
    case "ts":
      return [];
    case "other":
      return ["pyproject.toml", "requirements.txt", "go.mod", "Cargo.toml", "pom.xml", "build.gradle", "build.gradle.kts", "composer.json", "Gemfile"];
    default: {
      const _never: never = language;
      return _never;
    }
  }
}

function manifestBlobFor(tree: string, comp: Component, files: string[], foldedMemberDirs: string[] = []): { runtimeText: string; allText: string; pkg: (ReturnType<typeof readPackageJson> & Record<string, unknown>) | null; pyProjectHasStaticDeps: boolean } {
  const dir = comp.path === "." ? tree : join(tree, comp.path);
  const isJsComp = comp.language === "js" || comp.language === "ts" || comp.manifest?.endsWith("package.json");
  const pkg = isJsComp ? (readPackageJson(dir) as (ReturnType<typeof readPackageJson> & Record<string, unknown>) | null) : null;
  if (pkg) {
    const runtimeSet = new Set(Object.keys((pkg.dependencies as Record<string, string> | undefined) ?? {}));
    const devSet = new Set(Object.keys((pkg.devDependencies as Record<string, string> | undefined) ?? {}));
    const peerSet = new Set(Object.keys((pkg.peerDependencies as Record<string, string> | undefined) ?? {}));
    for (const mdir of foldedMemberDirs) {
      const mpkg = readPackageJson(join(tree, mdir)) as (ReturnType<typeof readPackageJson> & Record<string, unknown>) | null;
      if (!mpkg) continue;
      for (const d of Object.keys((mpkg.dependencies as Record<string, string> | undefined) ?? {})) runtimeSet.add(d);
      for (const d of Object.keys((mpkg.devDependencies as Record<string, string> | undefined) ?? {})) devSet.add(d);
      for (const d of Object.keys((mpkg.peerDependencies as Record<string, string> | undefined) ?? {})) peerSet.add(d);
    }
    const runtimeDeps = [...runtimeSet].join("\n");
    const devDeps = [...devSet].join("\n");
    const peerDeps = [...peerSet].join("\n");
    return { runtimeText: runtimeDeps, allText: `${runtimeDeps}\n${devDeps}\n${peerDeps}`, pkg, pyProjectHasStaticDeps: false };
  }
  const candidates: string[] = [];
  if (comp.manifest && exists(join(tree, comp.manifest))) candidates.push(comp.manifest);
  for (const name of manifestsForLanguage(comp.language)) {
    const rel = comp.path === "." ? name : `${comp.path}/${name}`;
    if (!candidates.includes(rel) && exists(join(tree, rel))) candidates.push(rel);
  }
  // Include .csproj files under the component for .NET solutions.
  if (comp.language === "csharp" || comp.language === "other") {
    for (const f of files) {
      if ((comp.path === "." || f.startsWith(`${comp.path}/`)) && /\.(?:cs|fs|vb)proj$/.test(f) && !candidates.includes(f)) {
        candidates.push(f);
      }
    }
  }
  const selected = candidates.slice(0, 12);
  const allChunks: string[] = [];
  const runtimeChunks: string[] = [];
  let pyProjectHasStaticDeps = false;
  if (comp.language === "py") {
    const pyproj = selected.find((rel) => /(?:^|\/)pyproject\.toml$/i.test(rel));
    if (pyproj) {
      const text = readText(join(tree, pyproj));
      pyProjectHasStaticDeps = hasStaticPyprojectRuntimeDeps(text);
    }
  }
  for (const rel of selected) {
    const text = readText(join(tree, rel));
    allChunks.push(text);
    // When pyproject.toml declares static non-empty runtime dependencies, a sibling requirements.txt
    // is commonly a dev/test environment file (e.g. installing uvicorn for test fixtures) rather
    // than the package's own runtime dependencies. When pyproject.toml uses dynamic dependencies,
    // an empty `dependencies = []` array (e.g. `uv init`), or omits runtime dependencies, keep
    // requirements.txt so services declaring deps there aren't lost.
    if (pyProjectHasStaticDeps && /(?:^|\/)requirements[^/]*\.txt$/i.test(rel)) continue;
    const runtimeChunk = extractRuntimeManifestChunk(rel, text);
    if (runtimeChunk) runtimeChunks.push(runtimeChunk);
  }
  return { runtimeText: runtimeChunks.join("\n"), allText: allChunks.join("\n"), pkg: null, pyProjectHasStaticDeps };
}

// Whether a store or vendor client is named as a package rather than as the host or org/owner
// segment of a VCS module path: `github.com/minio/sha256-simd` is a hashing library published by
// the `minio` org, and `go.mongodb.org/other` names a host, while `@redis/client`, `rabbitmq/amqp`,
// `github.com/minio/minio-go/v7`, `github.com/aws/aws-sdk-go/service/s3/s3manager`,
// `github.com/jackc/pgx/pgxpool`, and `github.com/segmentio/kafka-go/sasl` are real clients.
const VCS_HOST_SEG = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i;

function namesPackage(re: RegExp, text: string): boolean {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  for (const m of text.matchAll(g)) {
    const start = m.index!;
    const end = start + m[0].length;
    let tokStart = start;
    while (tokStart > 0 && !/[\s"'`<>()[\]{},;:=]/.test(text[tokStart - 1])) tokStart--;
    let tokEnd = end;
    while (tokEnd < text.length && !/[\s"'`<>()[\]{},;:=]/.test(text[tokEnd])) tokEnd++;
    const token = text.slice(tokStart, tokEnd);
    const segs = token.split("/");
    if (segs.length >= 2 && VCS_HOST_SEG.test(segs[0]) && !m[0].includes("/")) {
      const hostEnd = tokStart + segs[0].length;
      if (start < hostEnd) continue;
      if (segs.length >= 3) {
        const ownerStart = hostEnd + 1;
        const ownerEnd = ownerStart + segs[1].length;
        if (start >= ownerStart && end <= ownerEnd && !/^v\d+$/.test(segs[2])) continue;
      }
    }
    return true;
  }
  return false;
}

export function detectBackingStores(tree: string, comp: Component, files: string[], policy: LoadedPolicy | null = null, foldedMemberDirs: string[] = []): string[] {
  const found = new Set<string>();
  const resolved = componentPolicy(policy, comp.id);
  for (const s of resolved.backingStores) found.add(s);
  const { runtimeText } = manifestBlobFor(tree, comp, files, foldedMemberDirs);
  for (const p of BACKING_STORE_PATTERNS) {
    if (namesPackage(p.re, runtimeText)) found.add(p.store);
  }
  const artifacts = structuralArtifacts(files, comp.path, [], [], tree);
  for (const cf of artifacts.composeFiles) {
    const text = readText(join(tree, cf));
    for (const p of BACKING_STORE_PATTERNS) {
      if (p.re.test(text)) found.add(p.store);
    }
  }
  return [...found].sort();
}

export function detectExternalApis(tree: string, comp: Component, files: string[], policy: LoadedPolicy | null = null, foldedMemberDirs: string[] = []): string[] {
  const found = new Set<string>();
  const resolved = componentPolicy(policy, comp.id);
  if (resolved.externalApis === "none") return [];
  const { runtimeText } = manifestBlobFor(tree, comp, files, foldedMemberDirs);
  for (const v of EXTERNAL_VENDOR_SDKS) {
    if (namesPackage(v.re, runtimeText)) found.add(v.vendor);
  }
  return [...found].sort();
}

function makeSettleHint(compId: string, reason: string): SettleBy {
  return {
    kind: "fix_map",
    text: `${reason}. Set components.${compId}.archetype to "library", "cli", "service", or "app" in .agent-readiness/policy.json to settle it.`,
  };
}

// Strips Go line comments, block comments, raw string literals, quoted strings, and rune literals
// so doc examples like `// http.ListenAndServe(":3333", r)` are never mistaken for live server code.
export function stripGoCommentsAndStrings(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "`") {
      i++;
      while (i < src.length && src[i] !== "`") i++;
      i++;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < src.length && src[i] !== q) {
        if (src[i] === "\\") i++;
        i++;
      }
      i++;
      out += " ";
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

export function classifyComponentArchetype(
  tree: string,
  comp: Component,
  files: string[],
  contract: ContractCommand[] = [],
  policy: LoadedPolicy | null = null,
  otherComponentDirs: string[] = [],
  foldedMemberDirs: string[] = [],
): ArchetypeClassification {
  const resolved = componentPolicy(policy, comp.id);
  const backingStores = detectBackingStores(tree, comp, files, policy, foldedMemberDirs);
  const externalApis = detectExternalApis(tree, comp, files, policy, foldedMemberDirs);

  if (resolved.archetype) {
    const archetype = resolved.archetype;
    return {
      component: comp.id,
      path: comp.path,
      archetype,
      source: "policy",
      exempt: archetype === "library" ? "library_component" : null,
      requiresServiceGates: archetype === "service" || archetype === "app",
      signals: [`policy override (${archetype}) in .agent-readiness/policy.json`],
      backingStores,
      externalApis,
      settleBy: null,
    };
  }

  const artifacts = structuralArtifacts(files, comp.path, otherComponentDirs, [], tree);
  const ownedFiles = componentFiles(files, comp.path, otherComponentDirs);
  const { runtimeText, allText, pkg, pyProjectHasStaticDeps } = manifestBlobFor(tree, comp, ownedFiles, foldedMemberDirs);

  const serviceSignals: string[] = [];
  const appSignals: string[] = [];
  const cliSignals: string[] = [];
  const librarySignals: string[] = [];
  const ambiguousDevSignals: string[] = [];

  if (resolved.servicesFile) serviceSignals.push(`policy servicesFile (${resolved.servicesFile})`);
  if (resolved.readinessProbe) serviceSignals.push("policy readinessProbe");
  if (resolved.backingStores.length > 0) serviceSignals.push(`policy backingStores (${resolved.backingStores.join(", ")})`);
  if (artifacts.migrations.length > 0) serviceSignals.push(`database migrations (${artifacts.migrations[0]})`);
  if (artifacts.composeFiles.length > 0) serviceSignals.push(`compose file (${artifacts.composeFiles[0]})`);
  // Config/plugin JSON Schemas (*.schema.json) are used by editors, CLIs, and libraries, not only
  // network services; protobuf specs indicate a service only when a .proto declares a `service` block.
  const serviceApiSpec = artifacts.apiSpecs.find((f) => {
    if (/\.schema\.json$/i.test(f)) return false;
    if (/\.proto$/i.test(f)) return /\bservice\s+[A-Za-z_]\w*\s*\{/.test(readText(join(tree, f)));
    return true;
  });
  if (serviceApiSpec) serviceSignals.push(`API spec (${serviceApiSpec})`);
  // A Dockerfile that exposes a port or checks its own health runs something to serve; an ENTRYPOINT
  // or CMD alone doesn't say so, since a CLI's image has one too (`CMD ["--help"]`).
  const servingDockerfile = artifacts.dockerfiles
    .map((df) => ({ df, m: readText(join(tree, df)).match(/^\s*(EXPOSE|HEALTHCHECK)\b/m) }))
    .find((x) => x.m !== null);
  if (servingDockerfile) {
    const what = servingDockerfile.m![1] === "EXPOSE" ? "exposes a port" : "declares a healthcheck";
    serviceSignals.push(`Dockerfile that ${what} (${servingDockerfile.df})`);
  }
  if (contract.some((c) => c.component === comp.id && c.kind === "start")) {
    serviceSignals.push("contract start command");
  }

  if (pkg) {
    const memberPkgs = foldedMemberDirs
      .map((mdir) => readPackageJson(join(tree, mdir)) as (ReturnType<typeof readPackageJson> & Record<string, unknown>) | null)
      .filter((m): m is ReturnType<typeof readPackageJson> & Record<string, unknown> => m !== null);
    const runtimeDeps = [...new Set([
      ...Object.keys((pkg.dependencies as Record<string, string> | undefined) ?? {}),
      ...memberPkgs.flatMap((m) => Object.keys((m.dependencies as Record<string, string> | undefined) ?? {})),
    ])];
    const devDeps = [...new Set([
      ...Object.keys((pkg.devDependencies as Record<string, string> | undefined) ?? {}),
      ...memberPkgs.flatMap((m) => Object.keys((m.devDependencies as Record<string, string> | undefined) ?? {})),
    ])];
    const peerDeps = Object.keys((pkg.peerDependencies as Record<string, string> | undefined) ?? {});
    const scripts = (pkg.scripts as Record<string, string> | undefined) ?? {};
    const memberHasStart = memberPkgs.some((m) => {
      const ms = (m.scripts as Record<string, string> | undefined) ?? {};
      return Boolean(ms.start);
    });
    const memberHasBin = memberPkgs.some((m) => Boolean(m.bin && (typeof m.bin === "string" || Object.keys(m.bin as Record<string, string>).length > 0)));

    const hasBin = Boolean(pkg.bin && (typeof pkg.bin === "string" || Object.keys(pkg.bin as Record<string, string>).length > 0)) || memberHasBin;
    const hasExportsOrTypes = Boolean(pkg.exports || pkg.types || pkg.typings || peerDeps.length > 0);
    // `ws` is used by both WebSocket clients (SDKs, CLIs) and WebSocket servers. Count it as a
    // runtime server dependency only when server usage or a non-library/non-CLI `start` script exists.
    let hasWsServer = false;
    if (runtimeDeps.includes("ws")) {
      if (!hasBin && !hasExportsOrTypes && Boolean(scripts.start || memberHasStart)) {
        hasWsServer = true;
      } else {
        let wsBytes = 0;
        const MAX_WS_SCAN_BYTES = 16 * 1024 * 1024;
        for (const f of ownedFiles) {
          if (!/\.[cm]?[jt]sx?$/i.test(f) || isTestFile(f) || isNonProductPath(comp.path === "." ? f : f.slice(comp.path.length + 1))) continue;
          if (wsBytes >= MAX_WS_SCAN_BYTES) break;
          const text = readText(join(tree, f));
          wsBytes += text.length;
          if (fileUsesWsServer(text)) {
            hasWsServer = true;
            break;
          }
        }
      }
    }
    const svcDep = runtimeDeps.find((d) => NODE_SERVICE_DEPS.has(d)) ?? (hasWsServer ? "ws" : undefined);
    // A published npm framework/SDK library with `exports` + `peerDependencies` and no `start`
    // script or deployment artifacts (e.g. a CMS/GraphQL toolkit depending on `@apollo/server`)
    // is a library rather than a standalone runnable service.
    const isPublishedFrameworkLib =
      Boolean(pkg.exports && peerDeps.length > 0) &&
      !scripts.start &&
      !memberHasStart &&
      artifacts.composeFiles.length === 0 &&
      !servingDockerfile &&
      !contract.some((c) => c.component === comp.id && c.kind === "start");
    if (svcDep && !isPublishedFrameworkLib) serviceSignals.push(`runtime server dependency (${svcDep})`);
    const isElectronApp = Boolean(
      runtimeDeps.includes("electron") ||
        /\belectron\b/.test(scripts.start ?? "") ||
        (devDeps.includes("electron") && (pkg.private === true || !hasExportsOrTypes)),
    );
    const appDep = runtimeDeps.find((d) => NODE_APP_DEPS.has(d));
    if (isElectronApp) appSignals.push("Electron desktop app");
    else if (appDep) appSignals.push(`runtime app dependency (${appDep})`);
    const hasWebBundler = [...runtimeDeps, ...devDeps].some((d) => /^(?:webpack|webpack-dev-server|vite|parcel|react-scripts)$/.test(d));
    const isWebSpaApp = Boolean(
      runtimeDeps.includes("react-dom") &&
        !pkg.exports &&
        !pkg.main &&
        !pkg.module &&
        (!peerDeps.length || pkg.private === true || hasWebBundler),
    );
    if (isWebSpaApp) {
      appSignals.push("runtime react-dom dependency");
    }
    if (artifacts.appConfigs.length > 0) appSignals.push(`app config (${artifacts.appConfigs[0]})`);

    if (hasBin) cliSignals.push("package.json bin entry");
    const cliDep = runtimeDeps.find((d) => NODE_CLI_DEPS.has(d));
    // Do not let a helper CLI dep like `yargs` turn a React/Webpack web app or server without a
    // `bin` entry into a CLI.
    if (cliDep && (hasBin || (!svcDep && appSignals.length === 0 && !isWebSpaApp))) cliSignals.push(`CLI dependency (${cliDep})`);

    // A runnable server with `start` + server dep/backing store whose only packaging field is a
    // compiled entry `"main"` (e.g. `"main": "dist/index.cjs"`) is a runnable service, not a library.
    const isRunnableMainServer = Boolean(
      (scripts.start || memberHasStart) &&
        (Boolean(svcDep) || backingStores.length > 0) &&
        !pkg.exports &&
        !pkg.module &&
        !pkg.types &&
        !pkg.typings &&
        peerDeps.length === 0,
    );
    // Electron apps declare `"main"` as the Electron entry point rather than an npm library export.
    const isPrivateApp = pkg.private === true && (isElectronApp || Boolean(appDep) || Boolean(svcDep) || isWebSpaApp);
    const hasLibraryPackaging = !isElectronApp && !isPrivateApp && !isRunnableMainServer && !isWebSpaApp && Boolean(pkg.exports || pkg.main || pkg.module || pkg.types || pkg.typings || peerDeps.length > 0);
    if (hasLibraryPackaging && !hasBin) {
      const fields: string[] = (["exports", "main", "module", "types", "typings"] as const).filter((k) => Boolean(pkg[k]));
      if (peerDeps.length > 0) fields.push("peerDependencies");
      librarySignals.push(`library packaging (${fields.slice(0, 3).join(", ")})`);
    }
    const devScript = ["start", "serve", "dev", "preview"].find((s) => Boolean(scripts[s]));
    const devFramework = devDeps.find((d) => NODE_DEV_APP_DEPS.has(d));
    const isFrontendDevStart = Boolean(
      isWebSpaApp ||
        (devFramework &&
          /^(?:vite|react-dom|vue|svelte|storybook|@storybook\/react)$/.test(devFramework) &&
          !svcDep &&
          backingStores.length === 0 &&
          artifacts.composeFiles.length === 0 &&
          !servingDockerfile &&
          /\b(?:vite|webpack|react-scripts|parcel|storybook|workspace\s+\S+\s+start)\b/.test(scripts.start ?? "")),
    );
    if ((scripts.start || memberHasStart) && (!hasLibraryPackaging || isRunnableMainServer) && !hasBin && !isElectronApp && !isFrontendDevStart) {
      serviceSignals.push(scripts.start ? "package.json start script" : "workspace member start script");
    } else if (isFrontendDevStart && !isWebSpaApp && appSignals.length === 0) {
      appSignals.push(`frontend dev server (${devFramework})`);
    } else if (devScript && devFramework && !hasLibraryPackaging && !svcDep && !appDep && !isElectronApp && !hasBin && !isFrontendDevStart) {
      ambiguousDevSignals.push(`\`${devScript}\` script with devDependency ${devFramework} and no library packaging or runtime server dependency`);
    }
  } else if (comp.language === "py") {
    const runner = runtimeText.match(PY_SERVER_RUNNERS)?.[1];
    const framework = runtimeText.match(PY_SERVICE_DEPS)?.[1];
    // A package published as a library (`Topic :: Software Development :: Libraries`) that builds on
    // a web framework, as a framework or an extension does, is a library: it names the framework, but
    // nothing in it runs a server (even when it ships a helper console_scripts CLI).
    const publishedLibrary = /^\[build-system\]/m.test(allText) && PY_LIBRARY_CLASSIFIER.test(allText);
    let svcHit = runner ?? (framework && !(publishedLibrary && serviceSignals.length === 0) ? framework : undefined);
    // If a server dep came from requirements.txt because pyproject.toml has no static runtime
    // dependencies (no pyproject.toml, dynamic dependencies, empty `dependencies = []`, or empty
    // `[project]`), verify non-test Python source files actually import or serve a server
    // framework/runner before demoting or classifying as a service; only demote when the full
    // non-test Python tree was scanned.
    if (svcHit && !pyProjectHasStaticDeps) {
      const pySources = ownedFiles.filter((f) => f.endsWith(".py") && !isTestFile(f) && !isNonProductPath(comp.path === "." ? f : f.slice(comp.path.length + 1)));
      if (pySources.length > 0) {
        let importsServer = false;
        let bytesRead = 0;
        let scannedAll = true;
        const MAX_PY_SCAN_BYTES = 4 * 1024 * 1024;
        for (const f of pySources) {
          if (bytesRead >= MAX_PY_SCAN_BYTES) {
            scannedAll = false;
            break;
          }
          const text = readText(join(tree, f));
          bytesRead += text.length;
          if (PY_SERVER_RUNNERS.test(text) || PY_SERVICE_DEPS.test(text)) {
            importsServer = true;
            break;
          }
        }
        if (!importsServer && scannedAll) svcHit = undefined;
      }
    }
    if (svcHit) serviceSignals.push(`Python server dependency (${svcHit})`);
    // Do not classify a Python framework/library repo as an `app` merely because its root workspace
    // pyproject.toml lists its own published package (e.g. `streamlit` with `[tool.uv.sources]`).
    const ownPyNames = new Set(
      [
        comp.id.toLowerCase(),
        ...[...allText.matchAll(/^name\s*=\s*["']([^"']+)["']/gm)].map((m) => m[1].toLowerCase()),
        ...[...allText.matchAll(/^\s*([A-Za-z0-9._-]+)\s*=\s*\{[^}]*\bpath\s*=/gm)].map((m) => m[1].toLowerCase()),
      ].filter(Boolean),
    );
    const appHit = runtimeText.match(PY_APP_DEPS)?.[1];
    if (appHit && !ownPyNames.has(appHit.toLowerCase())) appSignals.push(`Python app framework (${appHit})`);
    if (artifacts.appConfigs.some((f) => /(^|\/)manage\.py$/.test(f))) appSignals.push("Django manage.py");
    const hasConsoleScripts = /^\[project\.scripts\]|^\[tool\.poetry\.scripts\]|console_scripts/m.test(allText);
    const isFrameworkLib = publishedLibrary && (/Framework ::/.test(allText) || !/Environment :: Console/.test(allText));
    if (publishedLibrary && !svcHit && !appHit && serviceSignals.length === 0 && (framework || isFrameworkLib || !hasConsoleScripts)) {
      librarySignals.push(
        framework
          ? `Python package [build-system] published as a library (classifiers), built on ${framework} with no server runner, start command or deployment artifact`
          : "Python package [build-system] published as a library (classifiers)",
      );
    } else {
      if (hasConsoleScripts) cliSignals.push("Python console_scripts entry point");
      if (/^\[build-system\]/m.test(allText) && !svcHit && !appHit && !hasConsoleScripts) {
        librarySignals.push("Python package [build-system]");
      }
    }
  } else if (comp.language === "go") {
    const svcHit = runtimeText.match(GO_SERVICE_DEPS)?.[1];
    const cliHit = runtimeText.match(GO_CLI_DEPS)?.[1];
    const isProductGo = (f: string) => {
      if (!f.endsWith(".go") || f.endsWith("_test.go") || /(^|\/)(?:vendor|testdata|_examples|examples)\//.test(f)) return false;
      const rel = comp.path === "." ? f : f.slice(comp.path.length + 1);
      return !isNonProductPath(rel);
    };
    const goSourceFiles = ownedFiles.filter((f) => isProductGo(f) && !f.endsWith(".pb.go"));
    // In Go, `internal/` packages cannot be imported or installed as public binaries by external
    // callers; `package main` files under `internal/`, `tools/`, `hack/`, or `scripts/` are
    // repo-internal helper generators, not public CLI entry points.
    const isCliEntryGo = (f: string) => {
      if (!isProductGo(f)) return false;
      const rel = comp.path === "." ? f : f.slice(comp.path.length + 1);
      return !/(?:^|\/)(?:internal|tools|hack|scripts?)\//.test(rel);
    };
    const hasMain =
      artifacts.entryPoints.some((f) => f.endsWith("main.go") && isCliEntryGo(f)) ||
      goSourceFiles.some((f) => isCliEntryGo(f) && /^package\s+main\b/m.test(readText(join(tree, f))));
    // Check server listeners across all non-test, non-generated, non-satellite Go files (stripping
    // comments and string literals so doc comments like `// http.ListenAndServe(":3333", r)` never
    // trigger false service classifications).
    let hasServerListen = false;
    let scannedAllGo = true;
    let bytesScanned = 0;
    const MAX_GO_LISTEN_BYTES = 16 * 1024 * 1024;
    for (const f of goSourceFiles) {
      if (bytesScanned >= MAX_GO_LISTEN_BYTES) {
        scannedAllGo = false;
        break;
      }
      const raw = readText(join(tree, f));
      bytesScanned += raw.length;
      if (!/(?:\.ListenAndServe(?:TLS)?\s*\(|\bhttp\.Serve(?:TLS)?\s*\(|\bgrpc\.NewServer\s*\()/.test(raw)) continue;
      const code = stripGoCommentsAndStrings(raw);
      if (/\.ListenAndServe(?:TLS)?\s*\(|\bhttp\.Serve(?:TLS)?\s*\(|\bgrpc\.NewServer\s*\(/.test(code)) {
        hasServerListen = true;
        break;
      }
    }
    const hasExternalServiceAnchor =
      Boolean(resolved.servicesFile) ||
      Boolean(resolved.readinessProbe) ||
      resolved.backingStores.length > 0 ||
      artifacts.migrations.length > 0 ||
      artifacts.composeFiles.length > 0 ||
      Boolean(servingDockerfile) ||
      contract.some((c) => c.component === comp.id && c.kind === "start");
    // Pure Go libraries and .proto-only schema modules have no non-satellite `package main` and no
    // server listener; client-only CLIs (cobra/urfave/cli) using grpc as a client also have no
    // server listener. Never classify either as a runnable network service.
    const isPureGoLibrary = !hasMain && !hasServerListen && !hasExternalServiceAnchor;
    const isGrpcClientOnlyOnCli =
      Boolean(cliHit) &&
      scannedAllGo &&
      !hasServerListen &&
      (!svcHit || svcHit === "google.golang.org/grpc") &&
      !hasExternalServiceAnchor;
    if (isPureGoLibrary || isGrpcClientOnlyOnCli) {
      for (let i = serviceSignals.length - 1; i >= 0; i--) {
        if (serviceSignals[i].startsWith("API spec (") && serviceSignals[i].includes(".proto)")) serviceSignals.splice(i, 1);
      }
    } else {
      if (svcHit && (hasMain || hasServerListen || hasExternalServiceAnchor)) serviceSignals.push(`Go server dependency (${svcHit})`);
      if (hasServerListen && (hasMain || hasExternalServiceAnchor)) serviceSignals.push("Go HTTP/gRPC server listener");
    }
    if (cliHit) cliSignals.push(`Go CLI dependency (${cliHit})`);
    if (hasMain && serviceSignals.length === 0) cliSignals.push("Go main package entry point");
    if (!hasMain && serviceSignals.length === 0) librarySignals.push("Go library module (no package main)");
  } else if (comp.language === "rust") {
    const svcHit = runtimeText.match(RUST_SERVICE_DEPS)?.[1];
    if (svcHit) serviceSignals.push(`Rust server crate (${svcHit})`);
    const compDir = comp.path === "." ? tree : join(tree, comp.path);
    const rootCargo = exists(join(compDir, "Cargo.toml")) ? readText(join(compDir, "Cargo.toml")) : "";
    const ws = cargoWorkspaceSpec(rootCargo);
    // Ignore nested src/main.rs files under tests/, excluded/non-member Cargo workspace paths, or
    // nested non-workspace crates explicitly marked publish = false.
    const rustMainEntries = artifacts.entryPoints.filter((f) => {
      if (!f.endsWith("src/main.rs")) return false;
      const rel = comp.path === "." ? f : f.slice(comp.path.length + 1);
      if (rel === "src/main.rs") return true;
      const crateDir = rel.replace(/\/src\/main\.rs$/, "");
      if (/^tests?(?:\/|$)/.test(crateDir)) return false;
      if (ws.hasWorkspace) {
        if (ws.exclude.some((p) => cargoGlobMatch(p, crateDir))) return false;
        if (ws.members.length > 0 && !ws.members.some((p) => cargoGlobMatch(p, crateDir))) return false;
        return true;
      }
      const nestedCargoPath = join(compDir, crateDir, "Cargo.toml");
      if (exists(nestedCargoPath) && /^\s*publish\s*=\s*false\b/m.test(readText(nestedCargoPath))) return false;
      return true;
    });
    const hasMainRs = rustMainEntries.length > 0 || /^\[\[bin\]\]/m.test(allText);
    const hasLibRs = artifacts.entryPoints.some((f) => f.endsWith("src/lib.rs")) || /^\[lib\]/m.test(allText);
    const cliHit = runtimeText.match(RUST_CLI_DEPS)?.[1];
    if (cliHit) cliSignals.push(`Rust CLI crate (${cliHit})`);
    if (hasMainRs && serviceSignals.length === 0) cliSignals.push("Rust binary entry point (src/main.rs or [[bin]])");
    if (hasLibRs && !hasMainRs && serviceSignals.length === 0) librarySignals.push("Rust library crate (src/lib.rs)");
  } else if (comp.language === "java" || comp.language === "kotlin") {
    const svcHit = runtimeText.match(JVM_SERVICE_DEPS)?.[1];
    if (svcHit) serviceSignals.push(`JVM server dependency (${svcHit})`);
    if (/java-library|maven-publish|<packaging>\s*jar\s*<\/packaging>/i.test(allText) || (serviceSignals.length === 0 && !/application/.test(allText))) {
      librarySignals.push("JVM library artifact");
    }
  } else if (comp.language === "csharp") {
    const svcHit = runtimeText.match(DOTNET_SERVICE_DEPS)?.[1];
    if (svcHit) serviceSignals.push(`.NET web/service SDK (${svcHit})`);
    const isExe = /<OutputType>\s*Exe\s*<\/OutputType>|<PackAsTool>\s*true\s*<\/PackAsTool>/i.test(allText);
    if (isExe && serviceSignals.length === 0) cliSignals.push(".NET executable/tool project");
    if (!isExe && serviceSignals.length === 0) librarySignals.push(".NET class library project");
  } else if (comp.language === "php") {
    const svcHit = runtimeText.match(PHP_SERVICE_DEPS)?.[1];
    if (svcHit) serviceSignals.push(`PHP web framework (${svcHit})`);
    if (artifacts.appConfigs.some((f) => /(^|\/)(?:artisan|bin\/console)$/.test(f))) appSignals.push("PHP application entry");
    if (/"type"\s*:\s*"library"/.test(allText) && serviceSignals.length === 0 && appSignals.length === 0) librarySignals.push('composer.json type "library"');
  } else if (comp.language === "ruby") {
    const svcHit = runtimeText.match(RUBY_SERVICE_DEPS)?.[1];
    if (svcHit) serviceSignals.push(`Ruby web framework (${svcHit})`);
    if (artifacts.appConfigs.some((f) => f.endsWith("config/application.rb"))) appSignals.push("Rails config/application.rb");
    if (ownedFiles.some((f) => f.endsWith(".gemspec")) && serviceSignals.length === 0 && appSignals.length === 0) librarySignals.push("Ruby gemspec library");
  }

  const hasRuntimeService = serviceSignals.length > 0;
  const hasRuntimeApp = appSignals.length > 0;
  const hasCli = cliSignals.length > 0;
  const hasLib = librarySignals.length > 0;

  // Conflicting library packaging + runtime service/app signals -> genuinely ambiguous.
  if (hasLib && (hasRuntimeService || hasRuntimeApp)) {
    const combined = [...librarySignals, ...serviceSignals, ...appSignals];
    return {
      component: comp.id,
      path: comp.path,
      archetype: "undetermined",
      source: "structural",
      exempt: null,
      requiresServiceGates: null,
      signals: combined,
      backingStores,
      externalApis,
      settleBy: makeSettleHint(comp.id, `Conflicting archetype signals (${librarySignals[0]} vs ${(serviceSignals[0] ?? appSignals[0])})`),
    };
  }

  // Ambiguous dev-script + devDependency web framework with no library metadata or runtime server.
  if (ambiguousDevSignals.length > 0 && !hasRuntimeService && !hasRuntimeApp && !hasLib && !hasCli) {
    return {
      component: comp.id,
      path: comp.path,
      archetype: "undetermined",
      source: "structural",
      exempt: null,
      requiresServiceGates: null,
      signals: ambiguousDevSignals,
      backingStores,
      externalApis,
      settleBy: makeSettleHint(comp.id, `Ambiguous archetype: ${ambiguousDevSignals[0]}`),
    };
  }

  if (hasRuntimeApp && !hasRuntimeService) {
    return {
      component: comp.id,
      path: comp.path,
      archetype: "app",
      source: "structural",
      exempt: null,
      requiresServiceGates: true,
      signals: appSignals,
      backingStores,
      externalApis,
      settleBy: null,
    };
  }
  if (hasRuntimeService) {
    const archetype: Archetype = hasRuntimeApp && artifacts.appConfigs.length > 0 ? "app" : "service";
    return {
      component: comp.id,
      path: comp.path,
      archetype,
      source: "structural",
      exempt: null,
      requiresServiceGates: true,
      signals: [...serviceSignals, ...appSignals],
      backingStores,
      externalApis,
      settleBy: null,
    };
  }
  if (hasCli) {
    return {
      component: comp.id,
      path: comp.path,
      archetype: "cli",
      source: "structural",
      exempt: null,
      requiresServiceGates: false,
      signals: cliSignals,
      backingStores,
      externalApis,
      settleBy: null,
    };
  }
  if (hasLib) {
    return {
      component: comp.id,
      path: comp.path,
      archetype: "library",
      source: "structural",
      exempt: "library_component",
      requiresServiceGates: false,
      signals: librarySignals,
      backingStores,
      externalApis,
      settleBy: null,
    };
  }

  // Fallback for a plain source package with no runtime server, app config, CLI entry, or dev ambiguity.
  return {
    component: comp.id,
    path: comp.path,
    archetype: "library",
    source: "structural",
    exempt: "library_component",
    requiresServiceGates: false,
    signals: ["no server, app, or CLI entry points detected"],
    backingStores,
    externalApis,
    settleBy: null,
  };
}

export function classifyProfileArchetypes(
  tree: string,
  profile: Profile,
  files: string[],
  contract: ContractCommand[] = [],
  policy: LoadedPolicy | null = null,
): Record<string, ArchetypeClassification> {
  // Exclude other components, satellites (e.g. packages/docs), and excluded units when scanning a
  // parent component's structural artifacts so a docs site never leaks into a library root.
  const excludedDirs = [
    ...profile.components.map((c) => c.path),
    ...profile.satellites.filter((s) => s.path !== ".").map((s) => s.path),
    ...(profile.units ?? []).filter((u) => u.placement === "excluded" && u.path !== ".").map((u) => u.path),
  ];
  const out: Record<string, ArchetypeClassification> = {};
  for (const c of profile.components) {
    const foldedMemberDirs = (profile.members ?? []).filter((m) => m.of === c.path).map((m) => m.path);
    out[c.id] = classifyComponentArchetype(tree, c, files, contract, policy, excludedDirs, foldedMemberDirs);
  }
  return out;
}
