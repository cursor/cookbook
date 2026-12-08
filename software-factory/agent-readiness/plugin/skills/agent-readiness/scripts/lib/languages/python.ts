import { readdirSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { CiCommand } from "../plan/ci.ts";
import type { Component, ContractCommand, Profile } from "../types.ts";
import { exists, lastNumber, readText, shellQuote, workspaceDirs } from "../util.ts";
import { ciForPath, ciMakeTest, isRunnableCiCommand, makefileTargetCommands, splitLeadingEnv, workflowRank } from "./ci-helpers.ts";
import { quotedLines, sitesForLine } from "./fault-sites.ts";
import { importedFiles, plantable, reachingTests } from "./imports.ts";
import type { ContractContext, Ecosystem, LanguageDef } from "./language.ts";
import { typecheckProbe } from "./probes.ts";
import { isPythonTestFile } from "./test-paths.ts";
import { universalToolchainPin } from "./toolchain-pins.ts";

export const VENV = ".readiness-venv";

// Poetry's venv goes in the project, where the test command finds it without Poetry.
export const POETRY_ENV = "POETRY_VIRTUALENVS_IN_PROJECT=true";

export function pyproject(dir: string): string {
  return exists(join(dir, "pyproject.toml")) ? readText(join(dir, "pyproject.toml")) : "";
}

export const UV_WORKSPACE = /^\[tool\.uv\.workspace\]/m;

// The folders a root pyproject.toml's [tool.uv.workspace] lists, less its excludes, each with its
// own pyproject.toml. They share the root's uv.lock and .venv.
export function uvWorkspaceMembers(tree: string): string[] {
  const section = pyproject(tree).match(/^\[tool\.uv\.workspace\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m)?.[1];
  if (section === undefined) return [];
  const list = (key: string) => [...(section.match(new RegExp(`^${key}\\s*=\\s*\\[([\\s\\S]*?)\\]`, "m"))?.[1] ?? "").matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
  return workspaceDirs(tree, [...list("members"), ...list("exclude").map((p) => `!${p}`)], (d) => d !== "." && exists(join(tree, d, "pyproject.toml")));
}

// PEP 735 groups that hold a test runner. uv installs the dev group by default; any other test
// group (by name or because it declares pytest) has to be asked for, and only where some project
// in the lock defines it.
const TEST_GROUP = /^(test|tests|testing)$/;
const DOCS_GROUP = /^(docs?|documentation|lint|style|format|typing|typecheck)$/i;
const SAFE_NAME = /^[\w.-]+$/;
const SAFE_PKG = /^[A-Za-z0-9][A-Za-z0-9._-]*(?:\[[A-Za-z0-9._,-]+\])?(?:[<>=!~]=?[\w.*+-]+(?:,[<>=!~]=?[\w.*+-]+)*)?$/;
const PYTEST_PKG_SPEC = /^pytest(?:-[\w-]+)?(?:\[|\s|[<>=!~;]|$)/i;

function tomlSection(text: string, header: string): string {
  const escaped = header.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.match(new RegExp(`^\\[${escaped}\\][^\\n]*\\n([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, "m"))?.[1] ?? "";
}

// Reads top-level quoted string items from a `[...]` list starting at `openIndex`, respecting
// quotes, `#` comments, nested `[...]` brackets, and (optionally) `{...}` inline tables.
function readBracketedList(text: string, openIndex: number, skipBraces = false): { items: string[]; endIndex: number } {
  const items: string[] = [];
  let depth = 1;
  let braceDepth = 0;
  let i = openIndex + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "#") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      let j = i + 1;
      let val = "";
      while (j < text.length) {
        if ((q === '"' || !skipBraces) && text[j] === "\\" && j + 1 < text.length) {
          val += text[j + 1];
          j += 2;
          continue;
        }
        if (text[j] === q) break;
        val += text[j];
        j++;
      }
      if (depth === 1 && braceDepth === 0) items.push(val.trim());
      i = j + 1;
      continue;
    }
    if (ch === "[") depth++;
    else if (ch === "]") depth--;
    else if (skipBraces && ch === "{") braceDepth++;
    else if (skipBraces && ch === "}" && braceDepth > 0) braceDepth--;
    i++;
  }
  return { items, endIndex: i };
}

// Parses `key = [ ... ]` entries inside a TOML section without stopping at `]` inside quoted
// requirement strings such as `"uvicorn[standard]>=0.30"`.
function tomlArrayEntries(section: string): { key: string; items: string[] }[] {
  const out: { key: string; items: string[] }[] = [];
  const head = /^([\w.-]+)\s*=\s*\[/gm;
  let m: RegExpExecArray | null;
  while ((m = head.exec(section)) !== null) {
    const { items, endIndex } = readBracketedList(section, m.index + m[0].length - 1, true);
    out.push({ key: m[1], items });
    head.lastIndex = endIndex;
  }
  return out;
}

function setupCfgText(dir: string): string {
  return exists(join(dir, "setup.cfg")) ? readText(join(dir, "setup.cfg")) : "";
}

function hasInstallableSetupCfg(dir: string): boolean {
  return /^\[(metadata|options)\]/m.test(setupCfgText(dir));
}

function setupCfgExtras(dir: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const section = tomlSection(setupCfgText(dir), "options.extras_require");
  if (!section) return out;
  let current: string | null = null;
  for (const raw of section.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const kv = line.match(/^([\w.-]+)\s*=\s*(.*)$/);
    if (kv) {
      current = kv[1];
      const items = kv[2].trim() ? [kv[2].trim()] : [];
      out.set(current, [...(out.get(current) ?? []), ...items]);
    } else if (current && /^\s+/.test(line)) {
      out.set(current, [...(out.get(current) ?? []), line.trim()]);
    } else {
      current = null;
    }
  }
  return out;
}

function setupPyExtras(dir: string): { extras: Map<string, string[]>; testsRequire: string[] } {
  const extras = new Map<string, string[]>();
  const testsRequire: string[] = [];
  const f = join(dir, "setup.py");
  if (!exists(f)) return { extras, testsRequire };
  const text = readText(f);
  const er = text.match(/\bextras_require\s*=\s*\{/);
  if (er && er.index !== undefined) {
    let i = er.index + er[0].length;
    let depth = 1;
    const start = i;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (ch === "#") {
        const nl = text.indexOf("\n", i);
        i = nl < 0 ? text.length : nl + 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        const q = ch;
        i++;
        while (i < text.length && text[i] !== q) i += text[i] === "\\" ? 2 : 1;
        i++;
        continue;
      }
      if (ch === "{") depth++;
      else if (ch === "}") depth--;
      i++;
    }
    const body = text.slice(start, Math.max(start, i - 1));
    const entry = /["']([\w.-]+)["']\s*:\s*\[/g;
    let em: RegExpExecArray | null;
    while ((em = entry.exec(body)) !== null) {
      extras.set(em[1], readBracketedList(body, em.index + em[0].length - 1).items);
    }
  }
  const tr = text.match(/\btests_require\s*=\s*\[/);
  if (tr && tr.index !== undefined) {
    for (const item of readBracketedList(text, tr.index + tr[0].length - 1).items) {
      const cleaned = item.split(";")[0].trim();
      if (SAFE_PKG.test(cleaned)) testsRequire.push(cleaned);
    }
  }
  return { extras, testsRequire };
}

function hatchTestDeps(dir: string): { features: string[]; packages: string[] } {
  const text = pyproject(dir);
  const features = new Set<string>();
  const packages = new Set<string>();
  for (const env of ["default", "test", "tests", "hatch-test"]) {
    const sec = tomlSection(text, `tool.hatch.envs.${env}`);
    if (!sec) continue;
    for (const { key, items } of tomlArrayEntries(sec)) {
      if (key === "features") {
        for (const f of items) if (SAFE_NAME.test(f)) features.add(f);
      } else if (key === "dependencies" || key === "extra-dependencies") {
        for (const raw of items) {
          const pkg = raw.split(";")[0].trim();
          if (pkg && !pkg.includes("{") && !pkg.includes("$") && SAFE_PKG.test(pkg)) packages.add(pkg);
        }
      }
    }
  }
  return { features: [...features].sort(), packages: [...packages].sort() };
}

function pdmDevDeps(dir: string): string[] {
  const sec = tomlSection(pyproject(dir), "tool.pdm.dev-dependencies");
  if (!sec) return [];
  const entries = tomlArrayEntries(sec);
  const picked = entries.filter((e) => TEST_GROUP.test(e.key) || e.items.some((i) => PYTEST_PKG_SPEC.test(i)));
  const selected = picked.length ? picked : entries.filter((e) => e.key === "dev");
  const pkgs = new Set<string>();
  for (const e of selected) {
    for (const raw of e.items) {
      const pkg = raw.split(";")[0].trim();
      if (SAFE_PKG.test(pkg)) pkgs.add(pkg);
    }
  }
  return [...pkgs].sort();
}

function uvLegacyDevDeps(dir: string): string[] {
  const sec = tomlSection(pyproject(dir), "tool.uv");
  if (!sec) return [];
  const entry = tomlArrayEntries(sec).find((e) => e.key === "dev-dependencies");
  if (!entry) return [];
  const pkgs = new Set<string>();
  for (const raw of entry.items) {
    const pkg = raw.split(";")[0].trim();
    if (SAFE_PKG.test(pkg)) pkgs.add(pkg);
  }
  return [...pkgs].sort();
}

function uvDisablesDevGroup(dir: string): boolean {
  const sec = tomlSection(pyproject(dir), "tool.uv");
  if (!sec) return false;
  const entry = tomlArrayEntries(sec).find((e) => e.key === "default-groups");
  if (entry) return !entry.items.includes("dev");
  return /^default-groups\s*=\s*["']none["']/m.test(sec);
}

export type DependencyGroupItem =
  | { kind: "dep"; value: string }
  | { kind: "include"; group: string };

export interface ParsedDependencyGroup {
  name: string;
  items: DependencyGroupItem[];
  unresolved: boolean;
}

export interface ResolvedDependencyGroups {
  packages: string[];
  missing: string[];
  unresolved: boolean;
}

// PEP 735 / PEP 503 group name normalization.
export function normalizeGroupName(name: string): string {
  return name.trim().toLowerCase().replace(/[-_.]+/g, "-");
}

function decodeTomlEscape(text: string, slashIdx: number): { ch: string; next: number } {
  const esc = text[slashIdx + 1];
  switch (esc) {
    case '"':
      return { ch: '"', next: slashIdx + 2 };
    case "\\":
      return { ch: "\\", next: slashIdx + 2 };
    case "n":
      return { ch: "\n", next: slashIdx + 2 };
    case "r":
      return { ch: "\r", next: slashIdx + 2 };
    case "t":
      return { ch: "\t", next: slashIdx + 2 };
    case "b":
      return { ch: "\b", next: slashIdx + 2 };
    case "f":
      return { ch: "\f", next: slashIdx + 2 };
    case "u": {
      const hex = text.slice(slashIdx + 2, slashIdx + 6);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) return { ch: String.fromCharCode(parseInt(hex, 16)), next: slashIdx + 6 };
      return { ch: esc, next: slashIdx + 2 };
    }
    case "U": {
      const hex = text.slice(slashIdx + 2, slashIdx + 10);
      if (/^[0-9a-fA-F]{8}$/.test(hex)) {
        const cp = parseInt(hex, 16);
        if (cp <= 0x10ffff) return { ch: String.fromCodePoint(cp), next: slashIdx + 10 };
      }
      return { ch: esc, next: slashIdx + 2 };
    }
    default:
      return { ch: esc ?? "", next: Math.min(text.length, slashIdx + 2) };
  }
}

function readTomlString(text: string, start: number): { value: string; end: number } | null {
  const q = text[start];
  if (q !== '"' && q !== "'") return null;
  const triple = q + q + q;
  if (text.startsWith(triple, start)) {
    let i = start + 3;
    if (text[i] === "\r" && text[i + 1] === "\n") i += 2;
    else if (text[i] === "\n") i += 1;
    let val = "";
    while (i < text.length) {
      if (q === '"' && text[i] === "\\") {
        // Line-ending backslash trims trailing horizontal whitespace, newline, and subsequent whitespace.
        const lineCont = text.slice(i + 1).match(/^[ \t]*\r?\n[ \t\r\n]*/);
        if (lineCont) {
          i += 1 + lineCont[0].length;
          continue;
        }
        const dec = decodeTomlEscape(text, i);
        val += dec.ch;
        i = dec.next;
        continue;
      }
      if (text.startsWith(triple, i)) {
        let extra = 0;
        while (extra < 2 && text[i + 3 + extra] === q) extra++;
        if (extra > 0) val += q.repeat(extra);
        return { value: val, end: i + 3 + extra };
      }
      val += text[i++];
    }
    return { value: val, end: text.length };
  }
  let i = start + 1;
  let val = "";
  while (i < text.length) {
    const ch = text[i];
    if (q === '"' && ch === "\\" && i + 1 < text.length) {
      const dec = decodeTomlEscape(text, i);
      val += dec.ch;
      i = dec.next;
      continue;
    }
    if (ch === q) return { value: val, end: i + 1 };
    if (ch === "\n" || ch === "\r") return { value: val, end: i };
    val += ch;
    i++;
  }
  return { value: val, end: text.length };
}

function skipTomlWsAndComments(text: string, i: number, allowNewlines = true): number {
  while (i < text.length) {
    const ch = text[i];
    if (ch === " " || ch === "\t" || (allowNewlines && (ch === "\n" || ch === "\r"))) {
      i++;
      continue;
    }
    if (ch === "#") {
      const nl = text.indexOf("\n", i);
      if (nl < 0) return text.length;
      i = allowNewlines ? nl + 1 : nl;
      continue;
    }
    break;
  }
  return i;
}

function skipBalanced(text: string, start: number, open: string, close: string): number {
  let depth = 1;
  let i = start + 1;
  while (i < text.length && depth > 0) {
    const ch = text[i];
    if (ch === "#") {
      const nl = text.indexOf("\n", i);
      i = nl < 0 ? text.length : nl + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const str = readTomlString(text, i);
      i = str ? str.end : i + 1;
      continue;
    }
    if (ch === open) depth++;
    else if (ch === close) depth--;
    i++;
  }
  return i;
}

function readInlineIncludeGroup(text: string, openBrace: number): { group: string | null; end: number; unresolved: boolean } {
  const end = skipBalanced(text, openBrace, "{", "}");
  const inner = text.slice(openBrace + 1, Math.max(openBrace + 1, end - 1));
  let i = skipTomlWsAndComments(inner, 0, true);
  let key: string | null = null;
  if (inner[i] === '"' || inner[i] === "'") {
    const ks = readTomlString(inner, i);
    if (ks) {
      key = ks.value;
      i = ks.end;
    }
  } else {
    const km = inner.slice(i).match(/^[A-Za-z0-9_-]+/);
    if (km) {
      key = km[0];
      i += km[0].length;
    }
  }
  if (key !== "include-group") return { group: null, end, unresolved: true };
  i = skipTomlWsAndComments(inner, i, true);
  if (inner[i] !== "=") return { group: null, end, unresolved: true };
  i = skipTomlWsAndComments(inner, i + 1, true);
  const vs = readTomlString(inner, i);
  if (!vs) return { group: null, end, unresolved: true };
  i = skipTomlWsAndComments(inner, vs.end, true);
  if (inner[i] === ",") i = skipTomlWsAndComments(inner, i + 1, true);
  if (i < inner.length) return { group: null, end, unresolved: true };
  const target = vs.value.trim();
  return target ? { group: target, end, unresolved: false } : { group: null, end, unresolved: true };
}

// Parses PEP 735 `[dependency-groups]` entries from `pyproject.toml`, preserving declaration order
// of requirement strings and `{ include-group = "..." }` tables across multi-line arrays, comments,
// quoted group keys, and nested brackets inside extras.
export function parseDependencyGroups(tomlText: string): Map<string, ParsedDependencyGroup> {
  const out = new Map<string, ParsedDependencyGroup>();
  const header = tomlText.match(/^[ \t]*\[dependency-groups\][ \t]*(?:#[^\n]*)?(?:\r?\n|$)/m);
  if (!header || header.index === undefined) return out;
  let i = header.index + header[0].length;
  while (i < tomlText.length) {
    i = skipTomlWsAndComments(tomlText, i, true);
    if (i >= tomlText.length) break;
    if (tomlText[i] === "[") break;
    let key: string | null = null;
    if (tomlText[i] === '"' || tomlText[i] === "'") {
      const ks = readTomlString(tomlText, i);
      if (ks) {
        key = ks.value.trim();
        i = ks.end;
      }
    } else {
      const km = tomlText.slice(i).match(/^[A-Za-z0-9_-]+/);
      if (km) {
        key = km[0];
        i += km[0].length;
      }
    }
    if (!key) {
      const nl = tomlText.indexOf("\n", i);
      i = nl < 0 ? tomlText.length : nl + 1;
      continue;
    }
    i = skipTomlWsAndComments(tomlText, i, false);
    if (tomlText[i] !== "=") {
      const nl = tomlText.indexOf("\n", i);
      i = nl < 0 ? tomlText.length : nl + 1;
      continue;
    }
    i = skipTomlWsAndComments(tomlText, i + 1, true);
    if (tomlText[i] !== "[") {
      const nl = tomlText.indexOf("\n", i);
      i = nl < 0 ? tomlText.length : nl + 1;
      continue;
    }
    i++;
    const items: DependencyGroupItem[] = [];
    let unresolved = false;
    while (i < tomlText.length) {
      i = skipTomlWsAndComments(tomlText, i, true);
      if (i >= tomlText.length) {
        unresolved = true;
        break;
      }
      const ch = tomlText[i];
      if (ch === ",") {
        i++;
        continue;
      }
      if (ch === "]") {
        i++;
        break;
      }
      if (ch === '"' || ch === "'") {
        const str = readTomlString(tomlText, i);
        if (str) {
          items.push({ kind: "dep", value: str.value });
          i = str.end;
        } else {
          unresolved = true;
          i++;
        }
        continue;
      }
      if (ch === "{") {
        const inc = readInlineIncludeGroup(tomlText, i);
        if (inc.group) items.push({ kind: "include", group: inc.group });
        if (inc.unresolved) unresolved = true;
        i = inc.end;
        continue;
      }
      if (ch === "[") {
        unresolved = true;
        i = skipBalanced(tomlText, i, "[", "]");
        continue;
      }
      unresolved = true;
      while (i < tomlText.length && tomlText[i] !== "," && tomlText[i] !== "]" && tomlText[i] !== "\n") i++;
    }
    const norm = normalizeGroupName(key);
    if (norm) out.set(norm, { name: key, items, unresolved });
  }
  return out;
}

function sanitizePep508Requirement(raw: string): string | null {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(raw)) return null;
  const cleaned = raw.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  // Valid PEP 508 requirements begin with a distribution name ([A-Za-z0-9]), never a `-` CLI flag.
  if (!/^[A-Za-z0-9]/.test(cleaned)) return null;
  return cleaned;
}

// Resolves one or more PEP 735 dependency groups from `pyproject.toml`, expanding nested
// `{ include-group = "..." }` references with cycle protection and PEP 503 name normalization.
export function resolveDependencyGroups(tomlText: string, groupNames: string[]): ResolvedDependencyGroups {
  const parsed = parseDependencyGroups(tomlText);
  const packages: string[] = [];
  const seenPkg = new Set<string>();
  const missing: string[] = [];
  const seenMissing = new Set<string>();
  const visited = new Set<string>();
  let unresolved = false;

  const visit = (rawName: string) => {
    const norm = normalizeGroupName(rawName);
    if (visited.has(norm)) return;
    const entry = parsed.get(norm);
    if (!entry) {
      if (!seenMissing.has(norm)) {
        seenMissing.add(norm);
        missing.push(rawName);
      }
      unresolved = true;
      return;
    }
    visited.add(norm);
    if (entry.unresolved) unresolved = true;
    for (const item of entry.items) {
      if (item.kind === "include") {
        visit(item.group);
      } else {
        const spec = sanitizePep508Requirement(item.value);
        if (!spec) {
          unresolved = true;
          continue;
        }
        if (!seenPkg.has(spec)) {
          seenPkg.add(spec);
          packages.push(spec);
        }
      }
    }
  };

  for (const name of groupNames) visit(name);
  return { packages, missing, unresolved };
}

function declaredGroupMap(tree: string, dirs: string[]): Map<string, string> {
  const groups = new Map<string, string>();
  for (const d of dirs) {
    for (const [norm, entry] of parseDependencyGroups(pyproject(join(tree, d)))) {
      if (!groups.has(norm)) groups.set(norm, entry.name);
    }
  }
  return groups;
}

function declaredExtras(tree: string, dirs: string[]): Set<string> {
  const extras = new Set<string>();
  for (const d of dirs) {
    const full = join(tree, d);
    const text = pyproject(full);
    for (const sec of ["project.optional-dependencies", "tool.poetry.extras"]) {
      for (const m of tomlSection(text, sec).matchAll(/^([\w.-]+)\s*=/gm)) extras.add(m[1]);
    }
    for (const k of setupCfgExtras(full).keys()) extras.add(k);
    for (const k of setupPyExtras(full).extras.keys()) extras.add(k);
  }
  return extras;
}

function poetryGroups(dir: string): { all: Set<string>; optionalTests: string[] } {
  const text = pyproject(dir);
  const all = new Set<string>();
  const optional = new Set<string>();
  const hasPytest = new Set<string>();
  for (const m of text.matchAll(/^\[tool\.poetry\.group\.([\w.-]+)\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/gm)) {
    all.add(m[1]);
    if (/^\s*optional\s*=\s*true\b/m.test(m[2])) optional.add(m[1]);
  }
  for (const m of text.matchAll(/^\[tool\.poetry\.group\.([\w.-]+)\.dependencies\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/gm)) {
    all.add(m[1]);
    if (/^\s*pytest(?:-[\w-]+)?\s*=/m.test(m[2])) hasPytest.add(m[1]);
  }
  for (const entry of parseDependencyGroups(text).values()) {
    all.add(entry.name);
    optional.add(entry.name);
    if (entry.items.some((it) => it.kind === "dep" && PYTEST_PKG_SPEC.test(it.value))) hasPytest.add(entry.name);
  }
  const optionalTests = [...optional].filter((g) => TEST_GROUP.test(g) || hasPytest.has(g)).sort();
  return { all, optionalTests };
}

export function testGroups(tree: string, dirs: string[]): string[] {
  const groups = new Set<string>();
  for (const d of dirs) {
    for (const [norm, entry] of parseDependencyGroups(pyproject(join(tree, d)))) {
      const directPytest = entry.items.some((it) => it.kind === "dep" && PYTEST_PKG_SPEC.test(it.value));
      if (TEST_GROUP.test(entry.name) || (norm !== "dev" && directPytest)) groups.add(entry.name);
    }
  }
  return [...groups].sort();
}

// Unlike uv, pip does not install PEP 735's `dev` dependency group by default.
function pipTestGroups(tree: string, dirs: string[]): string[] {
  const groups = new Set<string>();
  let devName: string | null = null;
  const perDir: { text: string; parsed: Map<string, ParsedDependencyGroup> }[] = [];
  for (const d of dirs) {
    const text = pyproject(join(tree, d));
    const parsed = parseDependencyGroups(text);
    perDir.push({ text, parsed });
    for (const [norm, entry] of parsed) {
      if (norm === "dev" && devName === null) devName = entry.name;
      const directPytest = entry.items.some((it) => it.kind === "dep" && PYTEST_PKG_SPEC.test(it.value));
      if (TEST_GROUP.test(entry.name) || directPytest) groups.add(entry.name);
    }
  }
  if (groups.size === 0) {
    for (const { text, parsed } of perDir) {
      for (const entry of parsed.values()) {
        if (DOCS_GROUP.test(entry.name)) continue;
        if (resolveDependencyGroups(text, [entry.name]).packages.some((p) => PYTEST_PKG_SPEC.test(p))) groups.add(entry.name);
      }
    }
  }
  if (groups.size === 0 && devName) groups.add(devName);
  return [...groups].sort();
}

// The Poetry that wrote poetry.lock, from its header, so the install reads the lock the same way.
export function poetryVersion(dir: string): string | null {
  const f = join(dir, "poetry.lock");
  return exists(f) ? (readText(f).match(/@generated by Poetry (\d+\.\d+\.\d+)/)?.[1] ?? null) : null;
}

export const PY_LOCKFILES = ["uv.lock", "poetry.lock", "Pipfile.lock", "pdm.lock"];

const NO_LOCKFILE = "no lockfile is committed";

const STANDARD_DEV_REQS = [
  "requirements-dev.txt",
  "requirements_dev.txt",
  "dev-requirements.txt",
  "dev_requirements.txt",
  "requirements-test.txt",
  "requirements_test.txt",
  "test-requirements.txt",
  "test_requirements.txt",
  "requirements/test.txt",
  "requirements/tests.txt",
  "requirements/testing.txt",
  "requirements/dev.txt",
];

const TOX_CONFIG = (dir: string) => exists(join(dir, "tox.ini")) || exists(join(dir, "tox.toml")) || /^\[tool\.tox\]/m.test(pyproject(dir));

// The extras of pyproject.toml, setup.cfg and setup.py that name a test group or declare pytest.
export function testExtras(dir: string): string[] {
  const found = new Set<string>();
  const text = pyproject(dir);
  for (const sec of ["project.optional-dependencies", "tool.poetry.extras"]) {
    for (const { key, items } of tomlArrayEntries(tomlSection(text, sec))) {
      if (TEST_GROUP.test(key) || items.some((i) => PYTEST_PKG_SPEC.test(i))) found.add(key);
    }
  }
  for (const [key, items] of setupCfgExtras(dir)) {
    if (TEST_GROUP.test(key) || items.some((i) => PYTEST_PKG_SPEC.test(i))) found.add(key);
  }
  for (const [key, items] of setupPyExtras(dir).extras) {
    if (TEST_GROUP.test(key) || items.some((i) => PYTEST_PKG_SPEC.test(i))) found.add(key);
  }
  return [...found].sort();
}

interface CiInstallHints {
  extras: Set<string>;
  groups: Set<string>;
  allExtras: boolean;
  allGroups: boolean;
  reqFiles: string[];
  installsProject: boolean;
  withPackages: Set<string>;
  pipPackages: Set<string>;
}

const DOCS_REQ = /(^|\/)docs?\//i;
const NON_TEST_JOB = /^(lint|linter|format|fmt|style|docs?|documentation|publish|release|deploy|typecheck|typing|mypy|ruff|flake8|black|pre-commit|codeql|security|label|stale|build-docs)$/i;
const SKIP_CI_PKGS = new Set(["pip", "uv", "poetry", "pipx", "twine", "build", "flit", "hatch", "pdm", "pipenv", "pre-commit", "ruff", "black", "isort", "flake8", "mypy", "pyright", "pylint", "bandit", "sphinx", "mkdocs", "wheel"]);
const PIP_VALUE_FLAGS = new Set([
  "-c", "--constraint", "-t", "--target", "-i", "--index-url", "--extra-index-url", "-f", "--find-links",
  "--python", "-p", "--python-version", "--platform", "--implementation", "--abi", "--cache-dir", "--src",
  "--prefix", "--root", "-C", "--config-settings", "--global-option", "--install-option", "--build-option",
  "--only-binary", "--no-binary", "--prefer-binary", "--report", "--log", "--proxy", "--cert", "--client-cert",
  "--trusted-host", "--timeout", "--retries", "--exclude", "--overrides", "--keyring-provider",
]);

function shellWords(cmd: string): string[] {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
    } else if (quote === '"') {
      if (ch === "\\" && i + 1 < cmd.length) {
        cur += cmd[++i];
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
    } else if (ch === "\\" && i + 1 < cmd.length) {
      cur += cmd[++i];
      inWord = true;
    } else if (/\s/.test(ch)) {
      if (inWord) {
        words.push(cur);
        cur = "";
        inWord = false;
      }
    } else {
      cur += ch;
      inWord = true;
    }
  }
  if (inWord) words.push(cur);
  return words;
}

function basePkgName(spec: string): string {
  return spec.split(/[\[<>=!~;\s]/)[0].toLowerCase().replace(/_/g, "-");
}

function addLocalProjectSpec(arg: string, hints: CiInstallHints): boolean {
  const ex = arg.match(/^(?:\.\/|\.)\[([^\]]+)\]$/);
  if (ex) {
    for (const e of ex[1].split(",").map((s) => s.trim())) if (SAFE_NAME.test(e)) hints.extras.add(e);
    hints.installsProject = true;
    return true;
  }
  if (arg === "." || arg === "./") {
    hints.installsProject = true;
    return true;
  }
  return false;
}

function parseGroupSpec(raw: string): { filePath: string; group: string } | null {
  const colon = raw.lastIndexOf(":");
  if (colon >= 0) {
    const file = raw.slice(0, colon).replace(/^\.\//, "");
    const group = raw.slice(colon + 1);
    if (!group || !SAFE_NAME.test(group)) return null;
    return { filePath: file || "pyproject.toml", group };
  }
  return SAFE_NAME.test(raw) ? { filePath: "pyproject.toml", group: raw } : null;
}

function parsePipInstallWords(words: string[], startIdx: number, dir: string, reqSeen: Set<string>, hints: CiInstallHints): void {
  const addReqFile = (raw: string) => {
    const f = raw.replace(/^\.\//, "");
    if (!f.includes("$") && !f.includes("{") && !DOCS_REQ.test(f) && exists(join(dir, f)) && !reqSeen.has(f)) {
      reqSeen.add(f);
      hints.reqFiles.push(f);
    }
  };
  const addGroup = (raw: string | undefined) => {
    if (!raw) return;
    const parsed = parseGroupSpec(raw);
    if (parsed && parsed.filePath === "pyproject.toml") hints.groups.add(parsed.group);
  };
  for (let i = startIdx; i < words.length; i++) {
    const w = words[i];
    if (!w) continue;
    if (w === "-e" || w === "--editable") {
      if (i + 1 < words.length) addLocalProjectSpec(words[++i], hints);
      continue;
    }
    if (w.startsWith("--editable=")) {
      addLocalProjectSpec(w.slice("--editable=".length), hints);
      continue;
    }
    if (w.startsWith("-e") && w.length > 2) {
      addLocalProjectSpec(w.slice(2), hints);
      continue;
    }
    if (w === "-r" || w === "--requirement") {
      if (i + 1 < words.length) addReqFile(words[++i]);
      continue;
    }
    if (w.startsWith("--requirement=")) {
      addReqFile(w.slice("--requirement=".length));
      continue;
    }
    if (w.startsWith("-r") && w.length > 2) {
      addReqFile(w.slice(2));
      continue;
    }
    if (w === "--group" || w === "--only-group") {
      addGroup(words[++i]);
      continue;
    }
    if (w.startsWith("--group=") || w.startsWith("--only-group=")) {
      addGroup(w.slice(w.indexOf("=") + 1));
      continue;
    }
    if (w === "--all-groups") {
      hints.allGroups = true;
      continue;
    }
    if (PIP_VALUE_FLAGS.has(w)) {
      i++;
      continue;
    }
    if (w.startsWith("-")) continue;
    if (addLocalProjectSpec(w, hints)) continue;
    if (w.includes("/") || w.includes("\\") || w.includes(":") || w.includes("$") || w.includes("{")) continue;
    if (SAFE_PKG.test(w) && !SKIP_CI_PKGS.has(basePkgName(w))) hints.pipPackages.add(w);
  }
}

function collectInstallBody(body: string, dir: string, reqSeen: Set<string>, hints: CiInstallHints): void {
  const words = shellWords(body);
  if (words.length === 0) return;

  // pip install / python3(.X) -m pip install / uv pip install / .venv/bin/pip install
  let pipStart = -1;
  if (/^(?:[\w./-]*\/)?pip(?:3(?:\.\d+)?)?$/.test(words[0]) && words[1] === "install") {
    pipStart = 2;
  } else if (words[0] === "uv" && words[1] === "pip" && words[2] === "install") {
    pipStart = 3;
  } else if (/^(?:[\w./-]*\/)?python(?:3(?:\.\d+)?)?$/.test(words[0])) {
    const mIdx = words.indexOf("-m");
    if (mIdx > 0 && mIdx + 2 < words.length && /^pip(?:3(?:\.\d+)?)?$/.test(words[mIdx + 1]) && words[mIdx + 2] === "install") {
      pipStart = mIdx + 3;
    }
  } else if (words[0] === "poetry" && words[1] === "run" && /^pip(?:3(?:\.\d+)?)?$/.test(words[2] ?? "") && words[3] === "install") {
    pipStart = 4;
  }
  if (pipStart >= 0) {
    parsePipInstallWords(words, pipStart, dir, reqSeen, hints);
    return;
  }

  // uv sync / uv run
  const isUvSync = words[0] === "uv" && words[1] === "sync";
  const isUvRun = words[0] === "uv" && words[1] === "run";
  if (isUvSync || isUvRun) {
    const isTestRun = isUvRun && /\b(pytest|unittest|tox|nox|manage\.py\s+test|-m\s+[\w.]+\.tests?)\b/.test(body);
    for (let i = 2; i < words.length; i++) {
      const w = words[i];
      if (w === "--") break;
      if (w === "--all-extras") hints.allExtras = true;
      else if (w === "--all-groups") hints.allGroups = true;
      else if (w === "--extra" && i + 1 < words.length) {
        if (SAFE_NAME.test(words[++i])) hints.extras.add(words[i]);
      } else if (w.startsWith("--extra=")) {
        const e = w.slice("--extra=".length);
        if (SAFE_NAME.test(e)) hints.extras.add(e);
      } else if ((w === "--group" || w === "--only-group") && i + 1 < words.length) {
        if (SAFE_NAME.test(words[++i])) hints.groups.add(words[i]);
      } else if (w.startsWith("--group=") || w.startsWith("--only-group=")) {
        const g = w.slice(w.indexOf("=") + 1);
        if (SAFE_NAME.test(g)) hints.groups.add(g);
      } else if (isTestRun && w === "--with" && i + 1 < words.length) {
        for (const p of words[++i].split(",").map((s) => s.trim())) {
          if (SAFE_PKG.test(p) && !SKIP_CI_PKGS.has(basePkgName(p))) hints.withPackages.add(p);
        }
      } else if (isTestRun && w.startsWith("--with=")) {
        for (const p of w.slice("--with=".length).split(",").map((s) => s.trim())) {
          if (SAFE_PKG.test(p) && !SKIP_CI_PKGS.has(basePkgName(p))) hints.withPackages.add(p);
        }
      } else if (isTestRun && (w === "--with-requirements" || w.startsWith("--with-requirements="))) {
        const raw = w.includes("=") ? w.slice("--with-requirements=".length) : (words[++i] ?? "");
        const f = raw.replace(/^\.\//, "");
        if (f && !f.includes("$") && !f.includes("{") && !DOCS_REQ.test(f) && exists(join(dir, f)) && !reqSeen.has(f)) {
          reqSeen.add(f);
          hints.reqFiles.push(f);
        }
      }
    }
    return;
  }

  // poetry install / poetry sync
  if (words[0] === "poetry" && (words[1] === "install" || words[1] === "sync")) {
    for (let i = 2; i < words.length; i++) {
      const w = words[i];
      if (w === "--all-extras") hints.allExtras = true;
      else if (w === "--all-groups") hints.allGroups = true;
      else if ((w === "--with" || w === "--only") && i + 1 < words.length) {
        for (const g of words[++i].split(",").map((s) => s.trim())) {
          if (g !== "main" && SAFE_NAME.test(g)) hints.groups.add(g);
        }
      } else if (w.startsWith("--with=") || w.startsWith("--only=")) {
        for (const g of w.slice(w.indexOf("=") + 1).split(",").map((s) => s.trim())) {
          if (g !== "main" && SAFE_NAME.test(g)) hints.groups.add(g);
        }
      } else if ((w === "-E" || w === "--extras") && i + 1 < words.length) {
        for (const e of words[++i].split(/[\s,]+/).map((s) => s.trim())) if (SAFE_NAME.test(e)) hints.extras.add(e);
      } else if (w.startsWith("--extras=")) {
        for (const e of w.slice("--extras=".length).split(/[\s,]+/).map((s) => s.trim())) if (SAFE_NAME.test(e)) hints.extras.add(e);
      }
    }
    return;
  }

  // flit install
  if (words[0] === "flit" && words[1] === "install") {
    hints.installsProject = true;
    for (let i = 2; i < words.length; i++) {
      const w = words[i];
      if (w === "--deps=all" || (w === "--deps" && words[i + 1] === "all")) hints.allExtras = true;
      else if (w === "--deps=develop" || (w === "--deps" && words[i + 1] === "develop")) hints.extras.add("test");
      else if (w === "--extras" && i + 1 < words.length) {
        const val = words[++i];
        if (val === "all") hints.allExtras = true;
        else for (const e of val.split(",").map((s) => s.trim())) if (SAFE_NAME.test(e)) hints.extras.add(e);
      } else if (w.startsWith("--extras=")) {
        const val = w.slice("--extras=".length);
        if (val === "all") hints.allExtras = true;
        else for (const e of val.split(",").map((s) => s.trim())) if (SAFE_NAME.test(e)) hints.extras.add(e);
      }
    }
    return;
  }

  // pdm install
  if (words[0] === "pdm" && words[1] === "install") {
    hints.installsProject = true;
    for (let i = 2; i < words.length; i++) {
      const w = words[i];
      if (w === "-d" || w === "--dev") hints.groups.add("dev");
      else if ((w === "-G" || w === "--group") && i + 1 < words.length) {
        const g = words[++i];
        if (g === ":all") hints.allGroups = true;
        else if (SAFE_NAME.test(g)) hints.groups.add(g);
      } else if (w.startsWith("--group=") || (w.startsWith("-G") && w.length > 2)) {
        const g = w.startsWith("--group=") ? w.slice("--group=".length) : w.slice(2);
        if (g === ":all") hints.allGroups = true;
        else if (SAFE_NAME.test(g)) hints.groups.add(g);
      }
    }
  }
}

const PY_MAKE_RUNNER = /\b(pytest|unittest|manage\.py\s+test|tox|nox|python3?\s+-m\s+[\w.]+\.tests?)\b/;

function ciPythonInstall(ci: CiCommand[] | undefined, tree: string, paths: string[]): CiInstallHints {
  const hints: CiInstallHints = { extras: new Set(), groups: new Set(), allExtras: false, allGroups: false, reqFiles: [], installsProject: false, withPackages: new Set(), pipPackages: new Set() };
  const reqSeen = new Set<string>();
  for (const path of paths) {
    const dir = join(tree, path);
    const steps = ciForPath(ci, tree, path).filter((c) => workflowRank(c.file) < 3);
    const testJobs = new Set<string>();
    for (const c of steps) {
      if (!c.job) continue;
      if (matchCiPython(c, "python3") !== null) {
        testJobs.add(`${c.file}\u0000${c.job}`);
      } else if (ciMakeTest([c], tree, path, PY_MAKE_RUNNER) !== null) {
        testJobs.add(`${c.file}\u0000${c.job}`);
      }
    }
    for (const c of steps) {
      if (testJobs.size > 0 && c.job) {
        if (!testJobs.has(`${c.file}\u0000${c.job}`)) continue;
      } else if (c.job && NON_TEST_JOB.test(c.job)) {
        continue;
      }
      const { body } = splitLeadingEnv(c.command);
      const makeMatch = body.match(/^make(?:\s+(?:-[CfIoW]\s+\S+|-j\d*|-[a-zA-Z]+|--[\w-]+(?:=\S+)?|[A-Za-z_]\w*=\S+))*\s+([\w./-]+)(?:\s|$)/);
      if (makeMatch) {
        for (const recipeCmd of makefileTargetCommands(tree, path, makeMatch[1])) {
          collectInstallBody(splitLeadingEnv(recipeCmd).body, dir, reqSeen, hints);
        }
        continue;
      }
      collectInstallBody(body, dir, reqSeen, hints);
    }
  }
  return hints;
}

function allReqTexts(dir: string): string {
  const files = ["requirements.txt", ...STANDARD_DEV_REQS, "pyproject.toml", "setup.cfg", "setup.py"];
  return files.map((f) => (exists(join(dir, f)) ? readText(join(dir, f)) : "")).join("\n");
}

// tox runs the tests when the repo configures it and declares pytest nowhere else.
export function toxRuns(dir: string): boolean {
  const reqs = allReqTexts(dir);
  return TOX_CONFIG(dir) && !/pytest/.test(reqs) && !exists(join(dir, "pytest.ini")) && !exists(join(dir, "conftest.py"));
}

function formatPipPkg(p: string): string {
  return /[^\w.-]/.test(p) ? shellQuote(p) : p;
}

function isInstallablePyproject(dir: string): boolean {
  const text = pyproject(dir);
  return /^\[(project|build-system|tool\.poetry)\]/m.test(text);
}

const pip: Ecosystem = {
  id: "pip",
  label: "pip",
  lockfiles: [],
  rule: "`pip install` into a fresh virtualenv from a `requirements.txt` that pins every package with `==`; a `pyproject.toml` alone installs but doesn't pin",
  install: (tree, path, { ci }) => {
    const dir = join(tree, path);
    const hints = ciPythonInstall(ci, tree, [path]);
    const hasPyproject = exists(join(dir, "pyproject.toml"));
    const hasSetupPy = exists(join(dir, "setup.py"));
    const hasSetupCfg = hasInstallableSetupCfg(dir);
    const hasPackage = hasPyproject || hasSetupPy || hasSetupCfg;
    const knownExtras = hasPackage ? declaredExtras(tree, [path]) : new Set<string>();
    const knownGroupMap = hasPyproject ? declaredGroupMap(tree, [path]) : new Map<string, string>();
    const hatch = hasPyproject ? hatchTestDeps(dir) : { features: [], packages: [] };
    const setupPy = hasSetupPy ? setupPyExtras(dir) : { extras: new Map(), testsRequire: [] };
    const allExtrasList = hints.allExtras ? [...knownExtras].filter((e) => !DOCS_GROUP.test(e)) : [];
    const extras = [
      ...new Set([
        ...testExtras(dir),
        ...hatch.features.filter((f) => knownExtras.has(f)),
        ...allExtrasList,
        ...[...hints.extras].filter((e) => !hasPackage || knownExtras.size === 0 || knownExtras.has(e)),
      ]),
    ].sort();
    const ciGroups = [...hints.groups].map((g) => knownGroupMap.get(normalizeGroupName(g))).filter((g): g is string => g !== undefined).sort();
    const allGroupsList = hints.allGroups ? [...knownGroupMap.values()].filter((g) => !DOCS_GROUP.test(g)) : [];
    const groups = [...new Set([...ciGroups, ...allGroupsList, ...(ciGroups.length || allGroupsList.length ? [] : pipTestGroups(tree, [path]))])].sort();
    const reqList: string[] = [];
    const addReq = (f: string) => {
      if (exists(join(dir, f)) && !reqList.includes(f)) reqList.push(f);
    };
    addReq("requirements.txt");
    for (const f of STANDARD_DEV_REQS) addReq(f);
    for (const f of hints.reqFiles) addReq(f);
    const reqFlags = reqList.map((f) => ` -r ${/[^\w./-]/.test(f) ? shellQuote(f) : f}`).join("");
    const installableProject = hasSetupPy || hasSetupCfg || (hasPyproject && isInstallablePyproject(dir));
    const hasSrcLayout = exists(join(dir, "src")) && hasPyDir(join(dir, "src"));
    const needProject = hasPackage && (groups.length === 0 || installableProject) && (!exists(join(dir, "requirements.txt")) || extras.length > 0 || hints.installsProject || (hasSrcLayout && installableProject));
    const project = needProject ? (extras.length ? ` -e '.[${extras.join(",")}]'` : " -e .") : "";
    const baseReq = exists(join(dir, "requirements.txt")) ? `${reqFlags}${project}` : `${project}${reqFlags}`;

    const ciTest = ciPythonTest(ciForPath(ci, tree, path), tree, path, `${VENV}/bin/python`, `${VENV}/bin`);
    const extraPkgSet = new Set<string>([
      ...hints.pipPackages,
      ...hints.withPackages,
      ...setupPy.testsRequire,
      ...hatch.packages,
      ...(hasPyproject ? pdmDevDeps(dir) : []),
      ...(hasPyproject ? uvLegacyDevDeps(dir) : []),
    ]);
    const needTox = toxRuns(dir) || Boolean(ciTest && /\s-m\s+tox\b/.test(ciTest.command));
    const needNox = Boolean(ciTest && /\s-m\s+nox\b/.test(ciTest.command));
    if (needTox && ![...extraPkgSet].some((p) => basePkgName(p) === "tox")) extraPkgSet.add("tox");
    if (needNox && ![...extraPkgSet].some((p) => basePkgName(p) === "nox")) extraPkgSet.add("nox");
    const extraPkgs = [...extraPkgSet].sort();
    const extraFlags = extraPkgs.map((p) => ` ${formatPipPkg(p)}`).join("");
    const pipBase = `${VENV}/bin/pip install -q --disable-pip-version-check`;

    let command: string;
    if (groups.length === 0) {
      command = `python3 -m venv ${VENV} && ${pipBase}${baseReq}${extraFlags}`;
    } else {
      // pip added PEP 735 `--group` in 25.1; probe support in the venv so older pip (such as
      // ensurepip in python:3.9..3.13 images) falls back cleanly to resolved packages or a pip upgrade.
      const groupFlags = groups.map((g) => ` --group ${formatPipPkg(g)}`).join("");
      const nativeInstall = `${pipBase}${baseReq}${groupFlags}${extraFlags}`;
      const resolved = resolveDependencyGroups(pyproject(dir), groups);
      const fallbackPkgs = [...new Set([...extraPkgs, ...resolved.packages])];
      const fallbackExtraFlags = fallbackPkgs.map((p) => ` ${formatPipPkg(p)}`).join("");
      const resolvedInstall = baseReq || fallbackExtraFlags ? `${pipBase}${baseReq}${fallbackExtraFlags}` : "true";
      const upgradeAndInstall = `${pipBase} --upgrade 'pip>=25.1' && ${nativeInstall}`;
      const fallbackInstall = resolved.unresolved
        ? (resolved.packages.length > 0 ? `(${upgradeAndInstall}) || ${resolvedInstall}` : upgradeAndInstall)
        : resolvedInstall;
      command = `python3 -m venv ${VENV} && case "$(${VENV}/bin/pip install --help 2>/dev/null)" in *"--group "*|*"--group="*) ${nativeInstall} ;; *) ${fallbackInstall} ;; esac`;
    }

    const why = [
      extras.length ? `with the ${extras.join(" and ")} ${extras.length > 1 ? "extras" : "extra"}` : "",
      groups.length ? `with the ${groups.join(" and ")} ${groups.length > 1 ? "groups" : "group"}` : "",
      needTox ? "with tox, which runs the tests" : "",
    ].filter(Boolean).join(", ");
    return { command, reason: `virtualenv install from requirements${why ? `, ${why}` : ""}`, frozen: true };
  },
  unpinned: (tree, path) => {
    const req = join(tree, path, "requirements.txt");
    const lines = exists(req) ? readText(req).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#") && !l.startsWith("-")) : [];
    const loose = lines.filter((l) => !l.includes("=="));
    if (lines.length === 0) return exists(join(tree, path, "pyproject.toml")) ? "pyproject.toml doesn't pin exact versions, and no pinned requirements.txt or lockfile is committed" : "no requirements file or lockfile";
    if (loose.length > 0) return `requirements.txt doesn't pin exact versions for ${loose.length} of ${lines.length} packages`;
    return null;
  },
};

const uv: Ecosystem = {
  id: "uv",
  label: "uv",
  lockfiles: ["uv.lock"],
  rule: "`uv sync --frozen` from a committed `uv.lock`, every workspace member with the dev group and any test group",
  install: (tree, path, { ci }) => {
    const dir = join(tree, path);
    const members = uvWorkspaceMembers(dir);
    const dirs = [".", ...members];
    const ciPaths = path === "." ? dirs : [path, ...members.map((m) => `${path}/${m}`)];
    const hints = ciPythonInstall(ci, tree, ciPaths);
    const knownGroupMap = declaredGroupMap(dir, dirs);
    const knownExtras = declaredExtras(dir, dirs);
    const autoGroups = testGroups(dir, dirs);
    const devDisabled = knownGroupMap.has("dev") && dirs.some((d) => uvDisablesDevGroup(join(dir, d)));
    const devGroupName = knownGroupMap.get("dev") ?? "dev";
    const ciGroups = [...hints.groups]
      .map((g) => knownGroupMap.get(normalizeGroupName(g)))
      .filter((g): g is string => g !== undefined && (normalizeGroupName(g) !== "dev" || devDisabled));
    const names = [...new Set([...autoGroups, ...(devDisabled ? [devGroupName] : []), ...ciGroups])].sort();
    const autoExtras = [...new Set(dirs.flatMap((d) => testExtras(join(dir, d))))];
    const ciExtras = [...hints.extras].filter((e) => knownExtras.has(e));
    const extras = [...new Set([...autoExtras, ...ciExtras])].sort();
    const useAllGroups = hints.allGroups && knownGroupMap.size > 0;
    const useAllExtras = hints.allExtras && knownExtras.size > 0;
    const groupFlags = useAllGroups ? " --all-groups" : names.map((g) => ` --group ${g}`).join("");
    const extraFlags = useAllExtras ? " --all-extras" : extras.map((e) => ` --extra ${e}`).join("");
    const all = members.length ? " --all-packages" : "";
    const withPkgs = [...new Set([...hints.withPackages, ...hints.pipPackages])].sort();
    const uvReqFlags = hints.reqFiles.map((f) => `-r ${/[^\w./-]/.test(f) ? shellQuote(f) : f}`);
    const uvPipArgs = [...uvReqFlags, ...withPkgs.map((p) => shellQuote(p))];
    const extraInstall = uvPipArgs.length ? ` && uv pip install --python .venv/bin/python ${uvPipArgs.join(" ")}` : "";
    const what = members.length ? "every workspace member from the root uv.lock" : "uv.lock";
    const parts = [
      useAllGroups ? "with all dependency groups" : names.length ? `with the dev group and the ${names.join(" and ")} ${names.length > 1 ? "groups" : "group"}` : "",
      useAllExtras ? "with all extras" : extras.length ? `with the ${extras.join(" and ")} ${extras.length > 1 ? "extras" : "extra"}` : "",
    ].filter(Boolean);
    const suffix = parts.length ? `, ${parts.join(", ")}` : "";
    return exists(join(dir, "uv.lock"))
      ? { command: `uv sync --frozen${all}${groupFlags}${extraFlags}${extraInstall}`, reason: `frozen install of ${what}${suffix}`, frozen: true }
      : { command: `uv sync${all}${groupFlags}${extraFlags}${extraInstall}`, reason: "no uv.lock, so the install can't be frozen", frozen: false };
  },
  unpinned: (tree, path) => (exists(join(tree, path, "uv.lock")) ? null : NO_LOCKFILE),
};

const poetry: Ecosystem = {
  id: "poetry",
  label: "Poetry",
  lockfiles: ["poetry.lock"],
  rule: "`poetry sync` (`poetry install --sync` before Poetry 2) from a committed `poetry.lock`, with the Poetry that wrote it",
  install: (tree, path, { ci }) => {
    const dir = join(tree, path);
    const hints = ciPythonInstall(ci, tree, [path]);
    const pg = poetryGroups(dir);
    const pgByNorm = new Map([...pg.all].map((g) => [normalizeGroupName(g), g]));
    const knownExtras = declaredExtras(tree, [path]);
    const withGroups = [...new Set([...pg.optionalTests, ...[...hints.groups].map((g) => pgByNorm.get(normalizeGroupName(g))).filter((g): g is string => g !== undefined)])].sort();
    const extras = [...new Set([...testExtras(dir), ...hints.extras])].filter((e) => knownExtras.has(e)).sort();
    const major = Number(poetryVersion(dir)?.split(".")[0] ?? 2);
    const nonDocsAll = [...pg.all].filter((g) => !DOCS_GROUP.test(g)).sort();
    const groupFlag = hints.allGroups && pg.all.size > 0
      ? (major >= 2 ? " --all-groups" : nonDocsAll.length ? ` --with ${nonDocsAll.join(",")}` : "")
      : withGroups.length ? ` --with ${withGroups.join(",")}` : "";
    const extraFlag = hints.allExtras && knownExtras.size > 0 ? " --all-extras" : extras.map((e) => ` --extras ${e}`).join("");
    const poetryCfg = exists(join(dir, "poetry.toml")) ? readText(join(dir, "poetry.toml")) : "";
    const poetryEnv = /^\s*create\s*=\s*false\b/m.test(poetryCfg) ? `${POETRY_ENV} POETRY_VIRTUALENVS_CREATE=true` : POETRY_ENV;
    const extraPipPkgs = [...hints.pipPackages].sort();
    const extraPip = extraPipPkgs.length ? ` && .venv/bin/pip install -q --disable-pip-version-check ${extraPipPkgs.map(formatPipPkg).join(" ")}` : "";
    if (!exists(join(dir, "poetry.lock"))) return { command: `${poetryEnv} poetry install${groupFlag}${extraFlag} --no-interaction -v${extraPip}`, reason: "no poetry.lock, so the install can't be frozen", frozen: false };
    // Both refuse a poetry.lock that no longer matches pyproject.toml; Poetry 2 renamed install --sync to sync.
    // -v prints the cause behind "All attempts to connect to pypi.org failed", such as a PermissionError.
    return { command: `${poetryEnv} poetry ${major >= 2 ? "sync" : "install --sync"}${groupFlag}${extraFlag} --no-interaction -v${extraPip}`, reason: "frozen install from poetry.lock, with every non-optional group", frozen: true };
  },
  unpinned: (tree, path) => (exists(join(tree, path, "poetry.lock")) ? null : NO_LOCKFILE),
};

const UV_RUN_PREFIX = /^uv\s+run(?:\s+(?:--(?:frozen|locked|no-sync|all-extras|all-groups|all-packages|no-dev|dev|no-default-groups|isolated|exact|inexact|offline|no-editable|no-project|active|quiet|verbose)|-[qv]|(?:--(?:extra|group|only-group|with|with-requirements|python|directory|package|project)|-p)\s+(?:'[^']*'|"[^"]*"|\S+)|--(?:extra|group|only-group|with|with-requirements|python|directory|package|project)=(?:'[^']*'|"[^"]*"|\S+)))*(?:\s+--)?\s+/;
const POETRY_RUN_PREFIX = /^(?:poetry|pdm|pipenv)\s+run\s+/;
const COVERAGE_RUN_PREFIX = /^(?:(?:(?:\.\/)?\.?venv\/bin\/)?python(?:3(?:\.\d+)?)?\s+-m\s+)?(?:(?:\.\/)?\.?venv\/bin\/)?coverage\s+run(?:\s+(?:--[\w-]+(?:=(?:'[^']*'|"[^"]*"|\S+)|\s+(?:'[^']*'|"[^"]*"|[^-\s]\S*))?|-(?!m\b)[a-zA-Z]+))*\s+/;
const TOX_LINT_ONLY = /(?:^|\s)(?:-e|-s|--session)(?:=|\s+)['"]?(?:lint|flake8|mypy|ruff|black|isort|format|fmt|docs?|typecheck|typing|style|pre-commit)['"]?(?=\s|$)/i;
const IGNORED_PY_DIRS = new Set(["tests", "test", "docs", "doc", "scripts", "examples", "benchmarks", "build", "dist", "node_modules", "venv", ".venv", ".readiness-venv"]);
const NON_SOURCE_PY_DIRS = new Set(["node_modules", "venv", ".venv", ".readiness-venv", "__pycache__", "build", "dist", ".git", ".tox", ".nox", ".pytest_cache"]);
const PYTHON_COMMAND = /(?:^|[\s/])(?:python(?:3(?:\.\d+)?)?|pytest|tox|nox|uv|poetry|pdm|pipenv|hatch)\b|\bmanage\.py\b/i;
const VENV_EXEC = /^((?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)*)((?:\.\.\/)*(?:\.venv|\.readiness-venv)\/bin)\/python\b/;

export function isPythonCommand(command: string | undefined): boolean {
  return Boolean(command && PYTHON_COMMAND.test(command));
}

// Puts the container virtualenv's bin directory first on PATH and sets VIRTUAL_ENV so tests that
// spawn `python`, `pytest`, or installed console entry points resolve into the installed venv.
export function withVenvPath(command: string): string {
  const m = command.match(VENV_EXEC);
  if (!m || /\bPATH=/.test(m[1])) return command;
  const venvBin = m[2];
  const venvRoot = venvBin.replace(/\/bin$/, "");
  return `export PATH="$PWD/${venvBin}:$PATH" VIRTUAL_ENV="$PWD/${venvRoot}"; ${command}`;
}

const UNSUPPORTED_GROUP_OPTION =
  /(?:no such option|unrecognized (?:arguments?|options?)|unexpected argument|unknown (?:option|flag)|invalid option)\s*:?\s*['"]?--(?:all-groups|(?:only-)?group)(?:=[^\s'"]*)?['"]?|the\s+['"]--(?:all-groups|(?:only-)?group)['"]\s+option does not exist|['"]--(?:all-groups|(?:only-)?group)['"]\s+(?:is not|isn't)\s+(?:a\s+)?(?:valid|supported|recognized)\s+(?:option|flag|argument)/i;

// Whether an installer's output indicates it rejected a PEP 735 group flag (`--group`,
// `--only-group`, or `--all-groups`) as an unsupported CLI option (e.g., pip < 25.1).
export function isUnsupportedGroupOption(output: string): boolean {
  return UNSUPPORTED_GROUP_OPTION.test(output);
}

interface ShellToken {
  raw: string;
  value: string;
}

function tokenizeShellRaw(segment: string): ShellToken[] {
  const tokens: ShellToken[] = [];
  let i = 0;
  while (i < segment.length) {
    while (i < segment.length && /\s/.test(segment[i])) i++;
    if (i >= segment.length) break;
    const start = i;
    let value = "";
    let quote: "'" | '"' | null = null;
    while (i < segment.length) {
      const ch = segment[i];
      if (quote === "'") {
        if (ch === "'") quote = null;
        else value += ch;
        i++;
      } else if (quote === '"') {
        if (ch === "\\" && i + 1 < segment.length) {
          value += segment[i + 1];
          i += 2;
        } else if (ch === '"') {
          quote = null;
          i++;
        } else {
          value += ch;
          i++;
        }
      } else if (ch === "'" || ch === '"') {
        quote = ch;
        i++;
      } else if (ch === "\\" && i + 1 < segment.length) {
        value += segment[i + 1];
        i += 2;
      } else if (/\s/.test(ch)) {
        break;
      } else {
        value += ch;
        i++;
      }
    }
    tokens.push({ raw: segment.slice(start, i), value });
  }
  return tokens;
}

function splitShellSegments(command: string): { text: string; sep: string }[] {
  const out: { text: string; sep: string }[] = [];
  let segStart = 0;
  let quote: "'" | '"' | null = null;
  let parenDepth = 0;
  let caseDepth = 0;
  let atCmdStart = true;

  const isBoundary = (idx: number) => idx < 0 || idx >= command.length || /[\s;&|()]/.test(command[idx]);

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < command.length) {
        i++;
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      i++;
      atCmdStart = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      atCmdStart = false;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      atCmdStart = true;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      atCmdStart = false;
      continue;
    }
    if (parenDepth === 0) {
      if (atCmdStart && command.startsWith("case", i) && isBoundary(i - 1) && /\s/.test(command[i + 4] ?? "")) {
        caseDepth++;
        atCmdStart = false;
        i += 3;
        continue;
      }
      if (caseDepth > 0 && command.startsWith("esac", i) && isBoundary(i - 1) && isBoundary(i + 4)) {
        caseDepth--;
        atCmdStart = false;
        i += 3;
        continue;
      }
    }
    if (parenDepth === 0 && caseDepth === 0) {
      if (command.startsWith("&&", i) || command.startsWith("||", i)) {
        out.push({ text: command.slice(segStart, i).trim(), sep: ` ${command.slice(i, i + 2)} ` });
        i += 1;
        segStart = i + 1;
        atCmdStart = true;
        continue;
      }
      if (ch === ";") {
        out.push({ text: command.slice(segStart, i).trim(), sep: "; " });
        segStart = i + 1;
        atCmdStart = true;
        continue;
      }
    }
    if (!/\s/.test(ch)) atCmdStart = false;
  }
  const tail = command.slice(segStart).trim();
  if (tail || out.length === 0) out.push({ text: tail, sep: "" });
  return out;
}

function safeRelativeToml(workDir: string, filePath: string): string | null {
  const norm = normalize(filePath);
  if (isAbsolute(norm) || norm === ".." || norm.split(/[\\/]/).includes("..")) return null;
  const full = join(workDir, norm);
  return exists(full) ? readText(full) : null;
}

const PROACTIVE_GROUP_CASE = /^case\s+"\$\([^)]*pip[^)]*\s+install\s+--help[^)]*\)"\s+in\s+\*"--group "\*\|\*"--group="\*\)\s+[\s\S]+?\s+;;\s+\*\)\s+([\s\S]+?)\s+;;\s+esac$/;
const ENV_ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const VENV_PIP_BIN = /^(?:\.\/)?(?:\.\.\/)*[\w.-]+\/bin\/pip(?:3(?:\.\d+)?)?$/;
const VENV_PY_BIN = /^(?:\.\/)?(?:\.\.\/)*[\w.-]+\/bin\/python(?:3(?:\.\d+)?)?$/;

export interface GroupInstallFallback {
  command: string;
  upgradeCommand?: string;
  groups: string[];
  resolvedPackages: string[];
  unresolved: boolean;
}

// Rewrites an install command whose installer rejected `--group` / `--only-group` / `--all-groups`
// by resolving the requested PEP 735 `[dependency-groups]` from `pyproject.toml` into explicit
// package arguments (and offering an in-venv `pip>=25.1` upgrade fallback if any group is unresolved).
export function rewriteUnsupportedGroupInstall(command: string, workDir: string): GroupInstallFallback | null {
  const segments = splitShellSegments(command);
  const rewrittenSegs: { text: string; sep: string }[] = [];
  const upgradeSegs: { text: string; sep: string }[] = [];
  const allGroups: string[] = [];
  const allResolved: string[] = [];
  const seenResolved = new Set<string>();
  let anyChanged = false;
  let anyUpgrade = false;
  let anyUnresolved = false;
  let curDir = workDir;

  for (const seg of segments) {
    const caseMatch = seg.text.match(PROACTIVE_GROUP_CASE);
    if (caseMatch) {
      anyChanged = true;
      rewrittenSegs.push({ text: caseMatch[1].trim(), sep: seg.sep });
      upgradeSegs.push({ text: caseMatch[1].trim(), sep: seg.sep });
      continue;
    }

    const tokens = tokenizeShellRaw(seg.text);
    let idx = 0;
    const envRaw: string[] = [];
    while (idx < tokens.length && ENV_ASSIGN.test(tokens[idx].value)) {
      envRaw.push(tokens[idx].raw);
      idx++;
    }
    const rest = tokens.slice(idx);
    if (rest.length === 2 && rest[0].value === "cd") {
      const target = normalize(rest[1].value);
      if (!isAbsolute(target) && target !== ".." && !target.split(/[\\/]/).includes("..")) {
        curDir = join(curDir, target);
      }
    }
    type InstallerKind = "pip" | "uv-sync" | "poetry";
    let kind: InstallerKind | null = null;
    let argsStart = -1;
    let venvPipUpgrade: string | null = null;

    if (rest.length >= 2 && /^(?:[\w./-]*\/)?pip(?:3(?:\.\d+)?)?$/.test(rest[0].value) && rest[1].value === "install") {
      kind = "pip";
      argsStart = 2;
      if (VENV_PIP_BIN.test(rest[0].value)) venvPipUpgrade = `${rest[0].raw} install -q --disable-pip-version-check --upgrade 'pip>=25.1'`;
    } else if (rest.length >= 3 && rest[0].value === "uv" && rest[1].value === "pip" && rest[2].value === "install") {
      kind = "pip";
      argsStart = 3;
    } else if (rest.length >= 4 && /^(?:[\w./-]*\/)?python(?:3(?:\.\d+)?)?$/.test(rest[0].value)) {
      const mIdx = rest.findIndex((t) => t.value === "-m");
      if (mIdx > 0 && mIdx + 2 < rest.length && /^pip(?:3(?:\.\d+)?)?$/.test(rest[mIdx + 1].value) && rest[mIdx + 2].value === "install") {
        kind = "pip";
        argsStart = mIdx + 3;
        if (VENV_PY_BIN.test(rest[0].value)) venvPipUpgrade = `${rest[0].raw} -m pip install -q --disable-pip-version-check --upgrade 'pip>=25.1'`;
      }
    } else if (rest.length >= 4 && rest[0].value === "poetry" && rest[1].value === "run" && /^pip(?:3(?:\.\d+)?)?$/.test(rest[2].value) && rest[3].value === "install") {
      kind = "pip";
      argsStart = 4;
    } else if (rest.length >= 2 && rest[0].value === "uv" && rest[1].value === "sync") {
      kind = "uv-sync";
      argsStart = 2;
    } else if (rest.length >= 2 && rest[0].value === "poetry" && (rest[1].value === "install" || rest[1].value === "sync")) {
      kind = "poetry";
      argsStart = 2;
    }

    if (!kind || argsStart < 0) {
      rewrittenSegs.push(seg);
      upgradeSegs.push(seg);
      continue;
    }

    const prefixTokens = [...envRaw, ...rest.slice(0, argsStart).map((t) => t.raw)];
    const kept: string[] = [];
    const keptValues = new Set<string>();
    const requestedByFile = new Map<string, string[]>();
    let wantAllGroups = false;
    let sawGroupFlag = false;
    let segUnresolved = false;
    let hasKeptTarget = false;
    let afterDoubleDash = false;

    const addGroupRequest = (raw: string | undefined) => {
      if (!raw) {
        segUnresolved = true;
        return;
      }
      const parsed = parseGroupSpec(raw);
      if (!parsed) {
        segUnresolved = true;
        return;
      }
      const list = requestedByFile.get(parsed.filePath) ?? [];
      if (!list.includes(parsed.group)) list.push(parsed.group);
      requestedByFile.set(parsed.filePath, list);
      if (!allGroups.includes(parsed.group)) allGroups.push(parsed.group);
    };

    for (let i = argsStart; i < rest.length; i++) {
      const t = rest[i];
      const w = t.value;
      if (afterDoubleDash) {
        kept.push(t.raw);
        keptValues.add(w);
        hasKeptTarget = true;
        continue;
      }
      if (w === "--") {
        afterDoubleDash = true;
        kept.push(t.raw);
        continue;
      }
      if (w === "--group" || w === "--only-group") {
        sawGroupFlag = true;
        addGroupRequest(rest[++i]?.value);
        continue;
      }
      if (w.startsWith("--group=") || w.startsWith("--only-group=")) {
        sawGroupFlag = true;
        addGroupRequest(w.slice(w.indexOf("=") + 1));
        continue;
      }
      if (w === "--all-groups") {
        sawGroupFlag = true;
        wantAllGroups = true;
        continue;
      }
      kept.push(t.raw);
      keptValues.add(w);
      if (kind === "pip") {
        if (w === "-e" || w === "--editable" || w === "-r" || w === "--requirement") {
          hasKeptTarget = true;
          if (i + 1 < rest.length) {
            kept.push(rest[++i].raw);
            keptValues.add(rest[i].value);
          }
        } else if (w.startsWith("--editable=") || w.startsWith("--requirement=") || (w.startsWith("-e") && w.length > 2) || (w.startsWith("-r") && w.length > 2)) {
          hasKeptTarget = true;
        } else if (PIP_VALUE_FLAGS.has(w)) {
          if (i + 1 < rest.length) kept.push(rest[++i].raw);
        } else if (!w.startsWith("-")) {
          hasKeptTarget = true;
        }
      }
    }

    if (!sawGroupFlag) {
      rewrittenSegs.push(seg);
      upgradeSegs.push(seg);
      continue;
    }

    anyChanged = true;
    const segPkgs: string[] = [];
    const segPkgSeen = new Set<string>();

    if (wantAllGroups) {
      const text = safeRelativeToml(curDir, "pyproject.toml");
      if (text === null) {
        segUnresolved = true;
      } else {
        const names = [...parseDependencyGroups(text).values()].map((g) => g.name);
        if (names.length === 0) segUnresolved = true;
        const list = requestedByFile.get("pyproject.toml") ?? [];
        for (const n of names) {
          if (!list.includes(n)) list.push(n);
          if (!allGroups.includes(n)) allGroups.push(n);
        }
        requestedByFile.set("pyproject.toml", list);
      }
    }

    for (const [filePath, groupNames] of requestedByFile) {
      const text = safeRelativeToml(curDir, filePath);
      if (text === null) {
        segUnresolved = true;
        continue;
      }
      const res = resolveDependencyGroups(text, groupNames);
      if (res.unresolved) segUnresolved = true;
      for (const pkg of res.packages) {
        if (!segPkgSeen.has(pkg)) {
          segPkgSeen.add(pkg);
          segPkgs.push(pkg);
        }
        if (!seenResolved.has(pkg)) {
          seenResolved.add(pkg);
          allResolved.push(pkg);
        }
      }
    }

    if (segUnresolved) anyUnresolved = true;
    const pkgArgs = segPkgs.filter((p) => !keptValues.has(p)).map(formatPipPkg);

    let rewrittenText: string;
    switch (kind) {
      case "pip": {
        if (!hasKeptTarget && pkgArgs.length === 0) {
          rewrittenText = "true";
        } else {
          rewrittenText = [...prefixTokens, ...kept, ...pkgArgs].join(" ");
        }
        break;
      }
      case "uv-sync": {
        const base = [...prefixTokens, ...kept].join(" ");
        rewrittenText = pkgArgs.length ? `${base} && uv pip install --python .venv/bin/python ${pkgArgs.join(" ")}` : base;
        break;
      }
      case "poetry": {
        const base = [...prefixTokens, ...kept].join(" ");
        rewrittenText = pkgArgs.length ? `${base} && .venv/bin/pip install -q --disable-pip-version-check ${pkgArgs.join(" ")}` : base;
        break;
      }
      default: {
        const _exhaustive: never = kind;
        rewrittenText = _exhaustive;
      }
    }

    rewrittenSegs.push({ text: rewrittenText, sep: seg.sep });
    if (venvPipUpgrade) {
      anyUpgrade = true;
      const prefix = envRaw.length ? `${envRaw.join(" ")} ` : "";
      upgradeSegs.push({ text: `${prefix}${venvPipUpgrade} && ${seg.text}`, sep: seg.sep });
    } else {
      upgradeSegs.push({ text: rewrittenText, sep: seg.sep });
    }
  }

  if (!anyChanged) return null;
  const joinSegs = (segs: { text: string; sep: string }[]) => segs.map((s) => `${s.text}${s.sep}`).join("").trim();
  return {
    command: joinSegs(rewrittenSegs),
    ...(anyUpgrade ? { upgradeCommand: joinSegs(upgradeSegs) } : {}),
    groups: allGroups,
    resolvedPackages: allResolved,
    unresolved: anyUnresolved,
  };
}

function hasPyDir(p: string): boolean {
  if (!exists(p)) return false;
  try {
    return readdirSync(p, { withFileTypes: true }).some((e) => (e.isFile() && e.name.endsWith(".py")) || (e.isDirectory() && !e.name.startsWith(".") && exists(join(p, e.name, "__init__.py"))));
  } catch {
    return false;
  }
}

// Whether a missing Python module refers to the repo's own code rather than an uninstalled
// third-party package: a file path in the work tree, a missing submodule of a package or source
// directory present in the tree, or the project's own declared package name when absent on disk.
export function isRepoLocalPythonModule(root: string | undefined, cwd: string | undefined, mod: string): boolean {
  if (/^(?:\/work\/|\.\.?\/)/.test(mod)) return true;
  if (!/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*$/.test(mod)) return false;
  if (!root) return false;
  const parts = mod.split(".");
  const top = parts[0];
  if (NON_SOURCE_PY_DIRS.has(top)) return false;
  const dir = join(root, cwd ?? ".");
  const bases = [dir, join(dir, "src"), join(dir, "lib")];
  if (cwd && cwd !== ".") bases.push(root, join(root, "src"), join(root, "lib"));
  const topExistsIn = (base: string) => exists(join(base, top, "__init__.py")) || exists(join(base, `${top}.py`)) || hasPyDir(join(base, top));
  if (parts.length > 1) {
    for (const base of bases) {
      if (!topExistsIn(base)) continue;
      const target = join(base, ...parts);
      if (!exists(`${target}.py`) && !exists(join(target, "__init__.py"))) return true;
    }
    return false;
  }
  const text = pyproject(dir);
  const projectName = (tomlSection(text, "project").match(/^name\s*=\s*["']([^"']+)["']/m)?.[1] ?? tomlSection(text, "tool.poetry").match(/^name\s*=\s*["']([^"']+)["']/m)?.[1])?.replace(/-/g, "_");
  if (projectName && projectName === top && !bases.some(topExistsIn)) return true;
  return false;
}

function matchCiPython(c: CiCommand, pythonBin: string): string | null {
  if (workflowRank(c.file) >= 3 || !isRunnableCiCommand(c.command)) return null;
  const { prefix, body } = splitLeadingEnv(c.command);
  const withPrefix = (cmd: string) => (prefix ? `${prefix} ${cmd}` : cmd);
  const unwrapped = body.replace(UV_RUN_PREFIX, "").replace(POETRY_RUN_PREFIX, "").trim();
  const covUnwrapped = COVERAGE_RUN_PREFIX.test(unwrapped) ? unwrapped.replace(COVERAGE_RUN_PREFIX, "").trim() : null;
  if (covUnwrapped) {
    const covMod = covUnwrapped.match(/^(-m\s+(?:pytest|unittest|[\w.]+\.tests?)(?:\s+.*)?)$/);
    if (covMod) return withPrefix(`${pythonBin} ${covMod[1]}`);
    const covDjango = covUnwrapped.match(/^((?:[\w./-]+\/)?manage\.py\s+test(?:\s+.*)?)$/);
    if (covDjango) return withPrefix(`${pythonBin} ${covDjango[1]}`);
  }
  const VENV_PREFIX = /^(?:(?:\.\/)?\.?venv\/bin\/)?/;
  const stripped = unwrapped.replace(VENV_PREFIX, "");
  // `python -m <package>.tests` / `python3 -m <package>.tests` / `python -m unittest ...` / `python -m pytest ...`
  const pyMod = stripped.match(/^python(?:3(?:\.\d+)?)?\s+((?:-[A-Za-z0-9]+(?:\s+\S+)?\s+)*-m\s+(?:pytest|unittest|[\w.]+\.tests?)(?:\s+.*)?)$/);
  if (pyMod) return withPrefix(`${pythonBin} ${pyMod[1]}`);
  // Direct `pytest ...`
  const pytest = stripped.match(/^pytest(?:\s+(.*))?$/);
  if (pytest) return withPrefix(pytest[1] ? `${pythonBin} -m pytest ${pytest[1]}` : `${pythonBin} -m pytest`);
  // Django `python manage.py test ...`
  const django = stripped.match(/^python(?:3(?:\.\d+)?)?\s+((?:[\w./-]+\/)?manage\.py\s+test(?:\s+.*)?)$/);
  if (django) return withPrefix(`${pythonBin} ${django[1]}`);
  // `tox` / `nox` (non-lint)
  const toxNox = stripped.match(/^(?:python(?:3(?:\.\d+)?)?\s+-m\s+)?(tox|nox)(?:\s+(.*))?$/);
  if (toxNox && !TOX_LINT_ONLY.test(toxNox[2] ?? "")) {
    return withPrefix(toxNox[2] ? `${pythonBin} -m ${toxNox[1]} ${toxNox[2]}` : `${pythonBin} -m ${toxNox[1]}`);
  }
  // `hatch test ...` or `hatch run ... pytest ...`
  const hatchRun = stripped.match(/^hatch\s+run(?:\s+[\w.:-]+)?\s+(pytest(?:\s+.*)?|python(?:3(?:\.\d+)?)?\s+-m\s+(?:pytest|unittest)(?:\s+.*)?)$/);
  if (hatchRun) {
    const inner = hatchRun[1];
    const pm = inner.match(/^pytest(?:\s+(.*))?$/);
    if (pm) return withPrefix(pm[1] ? `${pythonBin} -m pytest ${pm[1]}` : `${pythonBin} -m pytest`);
    const mm = inner.match(/^python(?:3(?:\.\d+)?)?\s+(-m\s+.*)$/);
    if (mm) return withPrefix(`${pythonBin} ${mm[1]}`);
  }
  const hatchTest = stripped.match(/^hatch\s+test(?:\s+(.*))?$/);
  if (hatchTest) return withPrefix(hatchTest[1] ? `${pythonBin} -m pytest ${hatchTest[1]}` : `${pythonBin} -m pytest`);
  return null;
}

const NON_HERMETIC_PY = /(?:^|[\s/:._=-])(e2e|integration|functional|acceptance|browser|playwright|selenium|cypress|docker|compose|live|smoke|benchmark|bench)(?:$|[\s/:._=-])/i;

function ciPythonTest(steps: CiCommand[], tree: string, path: string, pythonBin: string, venvBinDir: string): { command: string; source: string; env: Record<string, string> } | null {
  const hits = steps
    .map((c, index) => ({ c, index, cmd: matchCiPython(c, pythonBin) }))
    .filter((x): x is { c: CiCommand; index: number; cmd: string } => x.cmd !== null)
    .sort((a, b) => workflowRank(a.c.file) - workflowRank(b.c.file) || Number(NON_HERMETIC_PY.test(a.cmd)) - Number(NON_HERMETIC_PY.test(b.cmd)) || a.index - b.index);
  if (hits[0]) return { command: hits[0].cmd, source: `${hits[0].c.file}:${hits[0].c.line}`, env: hits[0].c.env };
  const make = ciMakeTest(steps, tree, path, /\b(pytest|unittest|manage\.py\s+test|tox|nox|python3?\s+-m\s+[\w.]+\.tests?)\b/);
  if (make) {
    return { command: `PATH="$PWD/${venvBinDir}:$PATH" ${make.command}`, source: make.source, env: make.env };
  }
  return null;
}

// Package-scoped test module (`<pkg>/tests/__main__.py` or `<pkg>/tests.py` with `__main__`), in
// root or `src/` layout, for repos invoked via `python -m <pkg>.tests`.
function pythonModuleTest(dir: string): string | null {
  const candidates: string[] = [];
  for (const base of [dir, join(dir, "src")]) {
    if (!exists(base)) continue;
    let entries;
    try {
      entries = readdirSync(base, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith(".") || e.name.startsWith("_") || IGNORED_PY_DIRS.has(e.name)) continue;
      if (!/^[A-Za-z_]\w*$/.test(e.name)) continue;
      const pkgDir = join(base, e.name);
      if (!exists(join(pkgDir, "__init__.py"))) continue;
      if (exists(join(pkgDir, "tests", "__main__.py"))) candidates.push(`${e.name}.tests`);
      else if (exists(join(pkgDir, "tests.py")) && /__main__|unittest\.main/.test(readText(join(pkgDir, "tests.py")))) candidates.push(`${e.name}.tests`);
    }
  }
  const unique = [...new Set(candidates)];
  return unique.length === 1 ? unique[0] : null;
}

// uv sync and Poetry install into .venv; a uv workspace has one, at its root.
function pythonTest(tree: string, path: string, pm: Profile["packageManager"], workspaceMember: boolean, ctx?: ContractContext): { command: string; source?: string; reason?: string; tier: "ci" | "convention"; confidence: "declared" | "derived"; env?: Record<string, string> } | null {
  const dir = join(tree, path);
  const up = workspaceMember ? path.split("/").map(() => "..").join("/") + "/" : "";
  const venvBinDir = pm === "uv" || pm === "poetry" ? `${up}.venv/bin` : `${VENV}/bin`;
  const python = `${venvBinDir}/python`;
  const ci = ciPythonTest(ciForPath(ctx?.ci(), tree, path), tree, path, python, venvBinDir);
  if (ci) return { command: ci.command, source: ci.source, reason: "the test command CI runs", tier: "ci", confidence: "declared", env: ci.env };
  // A workspace member runs the root's pytest when the root declares it.
  const dirs = workspaceMember ? [dir, tree] : [dir];
  const reqs = dirs.map(allReqTexts).join("\n");
  if (PYTEST_DECLARED.test(reqs) || dirs.some((d) => exists(join(d, "pytest.ini")) || exists(join(d, "conftest.py")))) return { command: `${python} -m pytest -q`, tier: "convention", confidence: "derived" };
  const project = djangoProject(dir);
  if (project === ".") return { command: `${python} manage.py test`, tier: "convention", confidence: "derived" };
  if (project) return { command: `${python} ${project}/manage.py test ${project}/`, tier: "convention", confidence: "derived" };
  if (pm === "pip" && toxRuns(dir)) return { command: `${python} -m tox`, tier: "convention", confidence: "derived" };
  const modTest = pythonModuleTest(dir);
  if (modTest) return { command: `${python} -m ${modTest}`, tier: "convention", confidence: "derived" };
  if (exists(join(dir, "tests"))) return { command: `${python} -m unittest discover -s tests -t .`, tier: "convention", confidence: "derived" };
  return null;
}

// pytest as a dependency or its config table, not a word such as `.pytest_cache` in an exclude list.
const PYTEST_DECLARED = /(?<![\w.-])pytest(?:-[\w-]+)?(?!\w)|^\[tool\.pytest\b/m;

// The folder of a Django project's manage.py: the component's own, or the one folder below it that
// holds the project, as netbox/manage.py does. Django's own runner runs its tests.
function djangoProject(dir: string): string | null {
  if (exists(join(dir, "manage.py"))) return ".";
  const below = readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith(".") && exists(join(dir, d.name, "manage.py")));
  return below.length === 1 ? below[0].name : null;
}

const DEFAULT_PYTHON = "3.12";
const PYTHON_VERSIONS = ["3.9", "3.10", "3.11", "3.12", "3.13", "3.14"];

function pythonSpec(dir: string): string | null {
  const text = pyproject(dir);
  const poetry = text.match(/^\[tool\.poetry\.dependencies\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m)?.[1] ?? "";
  return text.match(/^requires-python\s*=\s*["']([^"']+)["']/m)?.[1] ?? poetry.match(/^python\s*=\s*["']([^"']+)["']/m)?.[1] ?? null;
}

// The lowest Python a project's requires-python, or Poetry's python dependency, allows.
export function requiredPython(dir: string): string | null {
  const spec = pythonSpec(dir);
  const m = spec?.match(/(?:>=|\^|~=|==|~)\s*(\d+)\.(\d+)/);
  return m ? `${m[1]}.${m[2]}` : null;
}

const newer = (a: string, b: string) => {
  const [x, y] = [a, b].map((v) => v.split(".").map(Number));
  return x[0] !== y[0] ? x[0] > y[0] : x[1] > y[1];
};

function cmpMinor(a: [number, number], b: [number, number]): number {
  return a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1];
}

// Whether a pinned Python major.minor satisfies a PEP 440 / Poetry constraint such as ">=3.9,<3.12"
// or "~=3.11.0". Unrecognized clauses are ignored so they never falsely exclude the default image.
function pythonAllows(spec: string, version: string): boolean {
  const [vmaj, vmin] = version.split(".").map(Number);
  const v: [number, number] = [vmaj, vmin];
  for (const raw of spec.split(",")) {
    const clause = raw.trim();
    if (!clause) continue;
    const m = clause.match(/^(>=|<=|!=|==|~=|~|\^|>|<)\s*(\d+)\.(\d+)(?:\.(\d+|\*))?/);
    if (!m) continue;
    const op = m[1];
    const t: [number, number] = [Number(m[2]), Number(m[3])];
    const patch = m[4];
    const c = cmpMinor(v, t);
    switch (op) {
      case ">=":
        if (c < 0) return false;
        break;
      case ">":
        if (patch && patch !== "*" && Number(patch) >= 0 ? c < 0 : c <= 0) return false;
        break;
      case "<=":
        if (c > 0) return false;
        break;
      case "<":
        if (patch && patch !== "*" && Number(patch) > 0 ? c > 0 : c >= 0) return false;
        break;
      case "==":
        if (c !== 0) return false;
        break;
      case "!=":
        if ((!patch || patch === "*") && c === 0) return false;
        break;
      case "~=":
      case "~":
        if (patch && patch !== "*" ? c !== 0 : v[0] !== t[0] || c < 0) return false;
        break;
      case "^":
        if (v[0] !== t[0] || c < 0) return false;
        break;
      default:
        break;
    }
  }
  return true;
}

// The default Python when compatible, else the closest pinned Python that satisfies every
// project's requires-python constraint (including upper bounds such as "<3.12").
function pythonFor(dirs: string[]): string {
  const specs = dirs.map(pythonSpec).filter((s): s is string => s !== null);
  if (specs.length) {
    const compat = PYTHON_VERSIONS.filter((v) => specs.every((s) => pythonAllows(s, v)));
    if (compat.includes(DEFAULT_PYTHON)) return DEFAULT_PYTHON;
    if (compat.length) {
      const below = compat.filter((v) => newer(DEFAULT_PYTHON, v));
      return below.length ? below[below.length - 1] : compat[0];
    }
  }
  return dirs.map(requiredPython).filter((v): v is string => v !== null).reduce((best, v) => (newer(v, best) ? v : best), DEFAULT_PYTHON);
}

function pythonImage(tree: string, dir: string, pm: Profile["packageManager"]): string {
  const file = [dir, "."].map((d) => join(tree, d, ".python-version")).find(exists);
  const pv = file ? readText(file).trim().match(/^(\d+\.\d+)/)?.[1] : null;
  const uni = !pv ? universalToolchainPin(tree, dir, "python")?.version.match(/^(\d+\.\d+)/)?.[1] ?? null : null;
  const version = pv ?? uni ?? pythonFor([join(tree, dir)]);
  return pm === "uv" ? `ghcr.io/astral-sh/uv:python${version}-trixie-slim` : `python:${version}-slim`;
}

const PY_MANAGERS = new Set<Profile["packageManager"]>(["pip", "uv", "poetry"]);

function pythonCommands(tree: string, c: Component, ctx: ContractContext): ContractCommand[] {
  const test = pythonTest(tree, c.path, c.packageManager ?? ctx.profile.packageManager, c.stack === "uv-workspace" && c.path !== "." && !c.packageManager, ctx);
  return test
    ? [
        {
          id: `cmd-${c.id}-test`,
          kind: "test",
          component: c.id,
          cwd: c.path,
          command: test.command,
          source: test.source ?? c.manifest ?? "readiness",
          reason: test.reason ?? "discovered test runner",
          timeoutSec: ctx.timeoutSec,
          tier: test.tier,
          confidence: test.confidence,
          ...(test.env && Object.keys(test.env).length ? { env: test.env } : {}),
        },
      ]
    : [];
}

// pytest and unittest. Picks whichever summary appears last in stdout and reads unittest's FAILED
// status only after that final `Ran N tests in` line.
function pythonTestCounts(raw: string): { passed: number; failed: number; total: number } | null {
  const text = raw.replace(/\x1b\[[0-9;]*m/g, "");
  const candidates: { index: number; counts: { passed: number; failed: number; total: number } }[] = [];
  const pytestMatches = [...text.matchAll(/((?:\d+\s+(?:failed|passed|errors?|skipped|xfailed|xpassed|deselected|warnings?)(?:,\s*)?)+)\s+in\s+[\d.]+s\b/g)];
  for (let i = pytestMatches.length - 1; i >= 0; i--) {
    const m = pytestMatches[i];
    const part = (re: RegExp) => Number(m[1].match(re)?.[1] ?? 0);
    const passed = part(/(\d+)\s+passed\b/);
    const failed = part(/(\d+)\s+failed\b/) + part(/(\d+)\s+errors?\b/);
    const skipped = part(/(\d+)\s+skipped\b/);
    if (passed + failed + skipped > 0) {
      candidates.push({ index: m.index!, counts: { passed, failed, total: passed + failed } });
      break;
    }
  }
  const ranMatch = [...text.matchAll(/^Ran (\d+) tests? in /gm)].pop();
  if (ranMatch) {
    const idx = ranMatch.index!;
    const ran = Number(ranMatch[1]);
    const tail = text.slice(idx + ranMatch[0].length);
    const failed = (lastNumber(tail, /FAILED \((?:failures=(\d+))/m) ?? 0) + (lastNumber(tail, /FAILED \([^)]*errors=(\d+)/m) ?? 0);
    const skipped = lastNumber(tail, /(?:OK|FAILED) \([^)]*skipped=(\d+)/m) ?? 0;
    candidates.push({ index: idx, counts: { passed: Math.max(0, ran - failed - skipped), failed, total: ran } });
  }
  if (candidates.length) return candidates.reduce((best, cur) => (cur.index > best.index ? cur : best)).counts;
  if (/\bno tests ran in [\d.]+s\b/i.test(text)) return { passed: 0, failed: 0, total: 0 };
  return null;
}

export const python: LanguageDef = {
  id: "python",
  label: "Python",
  codes: ["py"],
  stacks: [
    { id: "pip", label: "Python with pip", kind: "stack", tier: "supported", proof: ["fixtures/python-unpinned"] },
    { id: "uv", label: "Python with uv", kind: "stack", tier: "supported", proof: ["encode/starlette@2745bbc"] },
    { id: "poetry", label: "Poetry", kind: "stack", tier: "supported", reason: "the audit adds the Poetry that wrote poetry.lock to its Python image, from PyPI, and installs into .venv", proof: ["fixtures/poetry-only", "python-poetry/cleo@fd264ef"] },
    { id: "uv-workspace", label: "A uv workspace", kind: "stack", tier: "supported", reason: "each member is a component; one frozen install syncs every member from the root uv.lock, with the dev group and any test group", proof: ["fixtures/uv-workspace"] },
  ],
  detect: { lockfiles: PY_LOCKFILES },
  ecosystems: [pip, uv, poetry],
  checks: {
    weakening: {
      isTest: isPythonTestFile,
      markers: { skip: /@pytest\.mark\.(skip|xfail)|\bpytest\.skip\(|@unittest\.skip/, testCase: /^\s*def test_|^\s*async def test_/ },
    },
    lockfiles: {
      // pip pins in requirements.txt, which is its lockfile.
      diff: ["uv.lock", "poetry.lock", "Pipfile.lock", "pdm.lock", "requirements.txt"],
      secretScanSkips: ["uv.lock", "poetry.lock", "pdm.lock"],
      foreign: null,
    },
    manifestScripts: null,
    tool: /^(python3?|pip3?|pytest|uv|uvx|poetry|pdm|hatch|tox|nox)$/,
    countedTests: isPythonTestFile,
    ciTest: (comp, ctx) => {
      const steps = ctx.ci().filter((c) => c.cwd === comp.path && !c.nonLinux);
      const hits = steps
        .map((c, index) => ({ c, index, cmd: matchCiPython(c, "python3") }))
        .filter((x): x is { c: CiCommand; index: number; cmd: string } => x.cmd !== null)
        .sort((a, b) => workflowRank(a.c.file) - workflowRank(b.c.file) || Number(NON_HERMETIC_PY.test(a.cmd)) - Number(NON_HERMETIC_PY.test(b.cmd)) || a.index - b.index);
      if (hits[0]) return { command: hits[0].cmd, source: `${hits[0].c.file}:${hits[0].c.line}` };
      return null;
    },
  },
  mutation: {
    isTest: isPythonTestFile,
    isSource: plantable,
    covered: (tree, comp, tests) => importedFiles(tree, comp, tests, "py"),
    sites: (line) => sitesForLine(line, "py"),
    quoted: (text) => quotedLines(text, "py"),
    reaching: (tree, comp, tests) => reachingTests(tree, comp, tests, "py"),
    compileProbe: (comp, { contract }) => typecheckProbe(comp, contract),
  },
  sharedRoot: {
    repoImage: (tree, profile, standalone) => {
      if (PY_MANAGERS.has(profile.packageManager)) return pythonImage(tree, ".", profile.packageManager);
      if (!profile.packageManager && standalone.length > 0 && standalone.every((c) => c.language === "py")) return `python:${pythonFor(standalone.map((c) => join(tree, c.path)))}-slim`;
      return null;
    },
    ownImage: (tree, comp, repoImage) => (repoImage.startsWith("node:") ? pythonImage(tree, comp.path, comp.packageManager ?? null) : null),
    doctor: (pms, comps) => {
      const parts: string[] = [];
      if (pms.has("pip") || pms.has("uv") || pms.has("poetry") || comps.some((c) => c.language === "py")) parts.push("python3 --version");
      if (pms.has("uv")) parts.push("uv --version");
      if (pms.has("poetry")) parts.push("poetry --version");
      return parts;
    },
    // Poetry in the Python image, the version that wrote poetry.lock; plus `make` when CI invokes a Makefile test target.
    setup: (tree, pms) => {
      const out: { tool: string; spec: string; install: string }[] = [];
      const poetryDir = pms.get("poetry");
      if (poetryDir !== undefined) {
        const version = poetryVersion(join(tree, poetryDir));
        const spec = version ? `poetry==${version}` : "poetry";
        const venv = "/opt/readiness-poetry";
        out.push({ tool: "poetry", spec, install: `python3 -m venv ${venv} && ${venv}/bin/pip install -q --disable-pip-version-check ${shellQuote(spec)} && ln -sf ${venv}/bin/poetry /usr/local/bin/poetry` });
      }
      const pyDirs = [...new Set([...pms.entries()].filter(([pm]) => PY_MANAGERS.has(pm as Profile["packageManager"])).map(([, d]) => d))];
      if (pyDirs.some((d) => ciMakeTest(ciForPath(undefined, tree, d), tree, d, /\b(pytest|unittest|manage\.py\s+test|tox|nox|python3?\s+-m\s+[\w.]+\.tests?)\b/) !== null)) {
        out.push({ tool: "make", spec: "make", install: "command -v make >/dev/null || (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq make >/dev/null)" });
      }
      return out;
    },
    commands: pythonCommands,
    // Python components in the Node image, as with --image, need the venv module it lacks.
    foreignImage: (image) => (image.startsWith("node:") ? { command: "python3 -m venv /tmp/venv-probe >/dev/null 2>&1 || (apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-venv >/dev/null)", added: "Added python3-venv to the Node image for the Python components.", failed: "Couldn't add python3-venv for the Python components" } : null),
  },
  output: { testCounts: pythonTestCounts },
};
