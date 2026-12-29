import { dirname, join } from "node:path";
import { exists, readJson, readText } from "../util.ts";

// One shared cross-language toolchain pin rule for universal version managers:
// mise.toml, .mise.toml, .tool-versions (asdf/mise/rtx), and package.json's volta field.
export const UNIVERSAL_PIN_FILES = ["mise.toml", ".mise.toml", ".tool-versions", "package.json"] as const;

export type UniversalTool =
  | "node"
  | "bun"
  | "pnpm"
  | "yarn"
  | "npm"
  | "python"
  | "go"
  | "rust"
  | "java"
  | "maven"
  | "gradle"
  | "dotnet"
  | "php"
  | "ruby";

export type UniversalManager = "mise" | "tool-versions" | "volta";

export interface UniversalPin {
  tool: UniversalTool;
  file: string;
  version: string;
  manager: UniversalManager;
}

const TOOL_ALIASES: Record<UniversalTool, readonly string[]> = {
  node: ["node", "nodejs"],
  bun: ["bun"],
  pnpm: ["pnpm"],
  yarn: ["yarn"],
  npm: ["npm"],
  python: ["python", "python3"],
  go: ["go", "golang"],
  rust: ["rust", "rustc"],
  java: ["java", "jdk"],
  maven: ["maven", "mvn"],
  gradle: ["gradle"],
  dotnet: ["dotnet", "dotnet-core"],
  php: ["php"],
  ruby: ["ruby"],
};

const ALIAS_TO_TOOL = new Map<string, UniversalTool>(
  (Object.entries(TOOL_ALIASES) as [UniversalTool, readonly string[]][]).flatMap(([tool, aliases]) =>
    aliases.map((alias) => [alias, tool] as const),
  ),
);

const UNPINNED_SENTINEL = /^(?:latest|system|auto|none)$/i;

function cleanPinVersion(raw: string | undefined): string | null {
  if (!raw) return null;
  const v = raw.trim();
  if (!v || UNPINNED_SENTINEL.test(v)) return null;
  return v;
}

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

// Extracts the version string from a mise.toml / .mise.toml value:
// `"22"`, `'3.12'`, `["22.14.0", "20"]`, or `{ version = "22.14.0", ... }`.
function parseMiseValue(rhs: string): string | null {
  const trimmed = rhs.trim();
  const str = trimmed.match(/^["']([^"']+)["']$/);
  if (str) return cleanPinVersion(str[1]);
  if (trimmed.startsWith("[")) {
    const first = trimmed.match(/["']([^"']+)["']/);
    return cleanPinVersion(first?.[1]);
  }
  if (trimmed.startsWith("{")) {
    const ver = trimmed.match(/\bversion\s*=\s*["']([^"']+)["']/);
    return cleanPinVersion(ver?.[1]);
  }
  return null;
}

function canonicalTool(rawKey: string): UniversalTool | null {
  const normalized = rawKey.trim().toLowerCase().replace(/^["']|["']$/g, "");
  // Handle mise backend prefixes like `core:node` or `asdf:python`.
  const bare = normalized.includes(":") ? normalized.slice(normalized.lastIndexOf(":") + 1) : normalized;
  return ALIAS_TO_TOOL.get(bare) ?? null;
}

export function parseMisePins(text: string): Map<UniversalTool, string> {
  const out = new Map<UniversalTool, string>();
  let section = "";
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    const header = line.match(/^\[([^\]]+)\]$/);
    if (header) {
      section = header[1].trim().toLowerCase();
      continue;
    }
    if (section !== "" && section !== "tools") continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const tool = canonicalTool(line.slice(0, eq));
    if (!tool || out.has(tool)) continue;
    const version = parseMiseValue(line.slice(eq + 1));
    if (version) out.set(tool, version);
  }
  return out;
}

export function parseToolVersionsPins(text: string): Map<UniversalTool, string> {
  const out = new Map<UniversalTool, string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 2) continue;
    const tool = canonicalTool(parts[0]);
    if (!tool || out.has(tool)) continue;
    const version = cleanPinVersion(parts[1]);
    if (version) out.set(tool, version);
  }
  return out;
}

const VOLTA_TOOLS: readonly UniversalTool[] = ["node", "npm", "pnpm", "yarn"];

export function parseVoltaPins(pkg: { volta?: Record<string, unknown> } | null): Map<UniversalTool, string> {
  const out = new Map<UniversalTool, string>();
  if (!pkg?.volta || typeof pkg.volta !== "object" || Array.isArray(pkg.volta)) return out;
  for (const tool of VOLTA_TOOLS) {
    const raw = pkg.volta[tool];
    if (typeof raw !== "string") continue;
    const version = cleanPinVersion(raw);
    if (version) out.set(tool, version);
  }
  return out;
}

function searchDirs(dir: string): string[] {
  const dirs: string[] = [];
  let cur = dir === "" ? "." : dir;
  while (true) {
    if (!dirs.includes(cur)) dirs.push(cur);
    if (cur === "." || cur === "" || cur === "/") break;
    const next = dirname(cur);
    if (next === cur) break;
    cur = next === "" ? "." : next;
  }
  if (!dirs.includes(".")) dirs.push(".");
  return dirs;
}

function relPath(dir: string, name: string): string {
  return dir === "." ? name : `${dir}/${name}`;
}

function readVolta(tree: string, dir: string): Map<UniversalTool, string> {
  const p = join(tree, dir, "package.json");
  if (!exists(p)) return new Map();
  try {
    return parseVoltaPins(readJson<{ volta?: Record<string, unknown> }>(p));
  } catch {
    return new Map();
  }
}

function pinsInDir(tree: string, dir: string): UniversalPin[] {
  const found: UniversalPin[] = [];
  const seen = new Set<UniversalTool>();
  const add = (tool: UniversalTool, version: string, file: string, manager: UniversalManager) => {
    if (seen.has(tool)) return;
    seen.add(tool);
    found.push({ tool, file, version, manager });
  };
  for (const miseName of ["mise.toml", ".mise.toml"] as const) {
    const full = join(tree, dir, miseName);
    if (!exists(full)) continue;
    for (const [tool, version] of parseMisePins(readText(full))) {
      add(tool, version, relPath(dir, miseName), "mise");
    }
  }
  const tvFull = join(tree, dir, ".tool-versions");
  if (exists(tvFull)) {
    for (const [tool, version] of parseToolVersionsPins(readText(tvFull))) {
      add(tool, version, relPath(dir, ".tool-versions"), "tool-versions");
    }
  }
  for (const [tool, version] of readVolta(tree, dir)) {
    add(tool, version, `${relPath(dir, "package.json")} volta`, "volta");
  }
  return found;
}

// Finds a universal version-manager pin for `tool`, checking `dir` and walking up to the repo root.
export function universalToolchainPin(tree: string, dir: string, tool: UniversalTool): UniversalPin | null {
  for (const d of searchDirs(dir)) {
    const hit = pinsInDir(tree, d).find((p) => p.tool === tool);
    if (hit) return hit;
  }
  return null;
}

// Lists every universal version-manager pin visible from `dir` (nearest definition per tool wins).
export function universalToolchainPins(tree: string, dir: string): UniversalPin[] {
  const byTool = new Map<UniversalTool, UniversalPin>();
  for (const d of searchDirs(dir)) {
    for (const pin of pinsInDir(tree, d)) {
      if (!byTool.has(pin.tool)) byTool.set(pin.tool, pin);
    }
  }
  return [...byTool.values()];
}
