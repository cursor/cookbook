import { insideString } from "../patterns.ts";
import type { Site } from "../mutate.ts";
import type { Language } from "../types.ts";

// The fault sites of JavaScript, TypeScript and Python lines, and the C-like rules a language file
// without sites or quoting of its own gets.

function isCommentOrImport(trimmed: string, lang: Language): boolean {
  if (lang === "py") return trimmed.startsWith("#") || /^(import |from \S+ import )/.test(trimmed) || trimmed.startsWith('"""') || trimmed.startsWith("'''");
  return trimmed.startsWith("//") || trimmed.startsWith("/*") || trimmed.startsWith("*") || /^(import |export \* from|export \{[^}]*\} from)/.test(trimmed) || /require\(/.test(trimmed);
}

// A type has no behaviour to test, and a changed literal type usually stops the code compiling.
const TYPE_ONLY = /^(export\s+)?(declare\s+|type\s+\w|interface\s+\w)/;

function firstMatch(line: string, re: RegExp): RegExpExecArray | null {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let m: RegExpExecArray | null;
  while ((m = g.exec(line))) {
    if (!insideString(line, m.index)) return m;
  }
  return null;
}

const BOUNDARY: Record<string, string> = { "<": "<=", "<=": "<", ">": ">=", ">=": ">" };

// Styling values no reasonable test checks, such as `margin: 0` in an inline style or a JSX
// `strokeWidth={2}`. A changed constant there is noise, not a gap in the tests.
const CSS_KEY = /\b(margin\w*|padding\w*|width|height|min(Width|Height)|max(Width|Height)|top|left|right|bottom|inset|gap|rowGap|columnGap|font(Size|Weight)|lineHeight|letterSpacing|opacity|zIndex|flex(Grow|Shrink|Basis)?|order|border\w*|outline\w*|grid(Column|Row)\w*|elevation|transition\w*|animation\w*)\s*:\s*['"]?-?\d/;
const JSX_PRESENTATION = /\b(style|sx|className|width|height|size|strokeWidth|spacing|elevation|tabIndex|rows|cols)=\{\s*\{?[^}]*\d/;

export function cosmetic(line: string): boolean {
  return CSS_KEY.test(line) || JSX_PRESENTATION.test(line) || /\bstyle=\{\{/.test(line);
}

// A delay, timeout or cache lifetime one unit longer behaves the same to any test that isn't timing
// the code, so the mutant is equivalent in practice and can only survive.
const TIMING = /(setTimeout|setInterval|\bsleep|delay|timeout|debounce|throttle|interval|backoff|\bttl\b|maxAge|max_age|\bexpires?\b)/i;

// Conditions with no behaviour a test can observe by flipping: a type checker's import guard
// (`if TYPE_CHECKING:`), which runs only under the checker, platform/version compatibility guards
// (`sys.version_info`, `sys.platform`, `os.name`, `platform.system()`), and a script's entry guard
// (`if __name__ == "__main__":`, `if (!module.parent)`, `require.main === module`), which flipped
// starts the program, or its server, on import and hangs the run instead of failing a test.
const UNOBSERVABLE_GUARD = /\bTYPE_CHECKING\b|\b__name__\s*==\s*["']__main__["']|\bmodule\.parent\b|\brequire\.main\s*===?\s*module\b|\bimport\.meta\.main\b|\bsys\.version_info\b|\bsys\.platform\b|\bos\.name\b|\bplatform\.system\s*\(/;

// Whether a line's brackets close on it: a statement continued on the next line (`raise Error(`)
// can't be replaced by one that ends here.
function closesOnLine(line: string): boolean {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    if (insideString(line, i)) continue;
    const ch = line[i];
    if (ch === "#") break;
    if ("([{".includes(ch)) depth++;
    else if (")]}".includes(ch)) depth--;
  }
  return depth === 0 && !/\\\s*$/.test(line);
}

export function sitesForLine(line: string, lang: Language): Omit<Site, "file" | "line">[] {
  const trimmed = line.trim();
  if (!trimmed || isCommentOrImport(trimmed, lang)) return [];
  if (lang !== "py" && TYPE_ONLY.test(trimmed)) return [];
  const out: Omit<Site, "file" | "line">[] = [];
  const b = firstMatch(line, / (<=|>=|<|>) /);
  if (b) out.push({ operator: "boundary_flip", before: line, after: line.slice(0, b.index) + ` ${BOUNDARY[b[1]]} ` + line.slice(b.index + b[0].length) });
  if (lang === "py") {
    const m = line.match(/^(\s*)(if|elif|while) (.+):\s*$/);
    if (m && !UNOBSERVABLE_GUARD.test(m[3])) out.push({ operator: "negate_condition", before: line, after: `${m[1]}${m[2]} not (${m[3]}):` });
  } else {
    const m = firstMatch(line, /\b(if|while) \(/);
    if (m && !UNOBSERVABLE_GUARD.test(line)) {
      const start = m.index + m[0].length;
      let depth = 1;
      let i = start;
      for (; i < line.length && depth > 0; i++) {
        if (line[i] === "(") depth++;
        else if (line[i] === ")") depth--;
      }
      if (depth === 0) {
        const cond = line.slice(start, i - 1);
        out.push({ operator: "negate_condition", before: line, after: line.slice(0, start) + `!(${cond})` + line.slice(i - 1) });
      }
    }
  }
  const s = firstMatch(line, / ([+-]) 1(?![\d.])/);
  if (s) out.push({ operator: "shift_by_one", before: line, after: line.slice(0, s.index) + ` ${s[1] === "+" ? "-" : "+"} 1` + line.slice(s.index + s[0].length) });
  const r = lang === "py" ? firstMatch(line, /\breturn (True|False)\b/) : firstMatch(line, /\breturn (true|false)\b/);
  if (r) {
    const swapped = { true: "false", false: "true", True: "False", False: "True" }[r[1]] as string;
    out.push({ operator: "swap_return", before: line, after: line.slice(0, r.index) + `return ${swapped}` + line.slice(r.index + r[0].length) });
  }
  const indent = line.match(/^\s*/)?.[0] ?? "";
  if (lang === "py") {
    if (/^raise\b/.test(trimmed) && closesOnLine(line)) out.push({ operator: "drop_throw_or_return", before: line, after: `${indent}pass` });
  } else if (/^throw\b.*;\s*$/.test(trimmed) || /^return;\s*$/.test(trimmed)) {
    out.push({ operator: "drop_throw_or_return", before: line, after: `${indent}void 0;` });
  }
  const c = firstMatch(line, /(?<![\w.$])(\d+)(?![\w.])/);
  if (c && !/^\s*(case |default)/.test(line) && !cosmetic(line) && !TIMING.test(line)) {
    const n = Number(c[1]);
    if (Number.isSafeInteger(n)) out.push({ operator: "change_constant", before: line, after: line.slice(0, c.index) + String(n + 1) + line.slice(c.index + c[0].length) });
  }
  return out.filter((x) => x.after !== x.before);
}

// The 0-based lines a fault must never land on because some of the line is text, not code: a
// block comment, docstring, triple-quoted string or template literal that spans lines. Strings
// and comments that open and close on one line are left to sitesForLine.
export function quotedLines(text: string, lang: Language): Set<number> {
  const out = new Set<number>();
  let line = 0;
  let opened = -1;
  const span = (from: number, to: number) => {
    if (to > from) for (let l = from; l <= to; l++) out.add(l);
  };
  const n = text.length;
  if (lang === "py") {
    for (let i = 0; i < n; i++) {
      const ch = text[i];
      if (ch === "\n") line++;
      else if (ch === "#") {
        while (i + 1 < n && text[i + 1] !== "\n") i++;
      } else if (text.startsWith('"""', i) || text.startsWith("'''", i)) {
        const q = text.slice(i, i + 3);
        opened = line;
        for (i += 3; i < n && !text.startsWith(q, i); i++) {
          if (text[i] === "\\") i++;
          if (text[i] === "\n") line++;
        }
        i += 2;
        span(opened, line);
      } else if (ch === "'" || ch === '"') {
        for (i++; i < n && text[i] !== ch && text[i] !== "\n"; i++) if (text[i] === "\\") i++;
        if (text[i] === "\n") line++;
      }
    }
    return out;
  }
  // JS and TS. A stack of the template literals still open; each entry counts the braces of the
  // `${...}` it is in, so a backtick inside an interpolation opens a nested template.
  const templates: { start: number; braces: number; inExpr: boolean }[] = [];
  let prev = "";
  for (let i = 0; i < n; i++) {
    const ch = text[i];
    const top = templates.at(-1);
    if (ch === "\n") {
      line++;
      continue;
    }
    if (top && !top.inExpr) {
      if (ch === "\\") i++;
      else if (ch === "`") {
        templates.pop();
        span(top.start, line);
        prev = "`";
      } else if (ch === "$" && text[i + 1] === "{") {
        top.inExpr = true;
        top.braces = 0;
        i++;
      }
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") continue;
    if (ch === "/" && text[i + 1] === "/") {
      while (i + 1 < n && text[i + 1] !== "\n") i++;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      opened = line;
      for (i += 2; i < n && !text.startsWith("*/", i); i++) if (text[i] === "\n") line++;
      i++;
      span(opened, line);
      continue;
    }
    if (ch === "'" || ch === '"') {
      for (i++; i < n && text[i] !== ch && text[i] !== "\n"; i++) if (text[i] === "\\") i++;
      if (text[i] === "\n") line++;
      prev = ch;
      continue;
    }
    // A regex literal can hold quotes and backticks; it starts where an operand is expected.
    if (ch === "/" && (prev === "" || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev))) {
      let inClass = false;
      for (i++; i < n && text[i] !== "\n"; i++) {
        if (text[i] === "\\") i++;
        else if (text[i] === "[") inClass = true;
        else if (text[i] === "]") inClass = false;
        else if (text[i] === "/" && !inClass) break;
      }
      if (text[i] === "\n") line++;
      prev = "/";
      continue;
    }
    if (ch === "`") {
      templates.push({ start: line, braces: 0, inExpr: false });
      continue;
    }
    if (top?.inExpr) {
      if (ch === "{") top.braces++;
      else if (ch === "}") {
        if (top.braces === 0) {
          top.inExpr = false;
          continue;
        }
        top.braces--;
      }
    }
    prev = ch;
  }
  for (const t of templates) span(t.start, line);
  return out;
}

// Language-agnostic file strata for D4=B stratified sampling: boundary-critical files (auth,
// middleware, routes, handlers, controllers, DB/repositories/models) are sampled proportionally
// alongside general source files without adding per-framework AST mutators.
export type FileStratum = "auth_middleware" | "route_handler" | "db_model" | "general";

export const FILE_STRATA: readonly FileStratum[] = ["auth_middleware", "route_handler", "db_model", "general"];

const AUTH_MIDDLEWARE_TOKENS = new Set([
  "auth",
  "authn",
  "authz",
  "authentication",
  "authorization",
  "middleware",
  "middlewares",
  "guard",
  "guards",
  "permission",
  "permissions",
  "policy",
  "policies",
  "rbac",
  "acl",
  "security",
  "session",
  "sessions",
  "oauth",
  "oidc",
  "jwt",
  "csrf",
  "cors",
]);

const ROUTE_HANDLER_TOKENS = new Set([
  "route",
  "routes",
  "router",
  "routers",
  "handler",
  "handlers",
  "controller",
  "controllers",
  "endpoint",
  "endpoints",
  "resolver",
  "resolvers",
  "view",
  "views",
  "api",
  "apis",
  "http",
  "grpc",
  "rpc",
  "graphql",
  "webhook",
  "webhooks",
]);

const DB_MODEL_TOKENS = new Set([
  "db",
  "database",
  "databases",
  "repo",
  "repos",
  "repository",
  "repositories",
  "model",
  "models",
  "entity",
  "entities",
  "dao",
  "daos",
  "store",
  "stores",
  "storage",
  "persistence",
  "query",
  "queries",
  "sql",
  "orm",
  "prisma",
  "drizzle",
  "sequelize",
  "typeorm",
  "sqlalchemy",
  "migration",
  "migrations",
  "schema",
  "schemas",
]);

function pathTokens(filePath: string): string[] {
  const clean = filePath.replace(/\\/g, "/");
  const segments = clean.split("/").filter(Boolean);
  const tokens: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const seg = i === segments.length - 1 ? segments[i].replace(/\.[^.]+$/, "") : segments[i];
    const split = seg
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean);
    tokens.push(...split);
  }
  return tokens;
}

export function fileStratum(filePath: string): FileStratum {
  const tokens = pathTokens(filePath);
  if (tokens.some((t) => AUTH_MIDDLEWARE_TOKENS.has(t))) return "auth_middleware";
  if (tokens.some((t) => ROUTE_HANDLER_TOKENS.has(t))) return "route_handler";
  if (tokens.some((t) => DB_MODEL_TOKENS.has(t))) return "db_model";
  return "general";
}

function dedupePick<T extends { file: string; line: number }>(sites: T[], count: number): T[] {
  const picked: T[] = [];
  const usedLines = new Set<string>();
  for (const s of sites) {
    if (picked.length >= count) break;
    const key = `${s.file}:${s.line}`;
    if (usedLines.has(key)) continue;
    usedLines.add(key);
    picked.push(s);
  }
  for (const s of sites) {
    if (picked.length >= count) break;
    if (!picked.includes(s)) picked.push(s);
  }
  return picked;
}

// Proportionally samples up to `count` sites across present file strata while preserving each
// stratum's internal ranking and interleaving boundary strata across batches. When every site falls
// in a single stratum (e.g., pure libraries with only general files), preserves the exact input order.
export function stratifySites<T extends { file: string; line: number }>(sites: T[], count: number): T[] {
  if (count <= 0 || sites.length === 0) return [];
  const target = Math.min(count, sites.length);
  const buckets = new Map<FileStratum, T[]>();
  const filesByStratum = new Map<FileStratum, Set<string>>();
  for (const s of sites) {
    const st = fileStratum(s.file);
    let list = buckets.get(st);
    if (!list) {
      list = [];
      buckets.set(st, list);
      filesByStratum.set(st, new Set());
    }
    list.push(s);
    filesByStratum.get(st)!.add(s.file);
  }
  const present = FILE_STRATA.filter((st) => (buckets.get(st)?.length ?? 0) > 0);
  if (present.length <= 1) return dedupePick(sites, target);

  const totalFiles = present.reduce((sum, st) => sum + filesByStratum.get(st)!.size, 0);
  const shares = new Map<FileStratum, number>();
  const quota = new Map<FileStratum, number>();
  const ensureFloor = target >= present.length;
  for (const st of present) {
    const cap = buckets.get(st)!.length;
    const share = (filesByStratum.get(st)!.size / totalFiles) * target;
    shares.set(st, share);
    const base = st !== "general" && ensureFloor ? Math.max(1, Math.floor(share)) : Math.floor(share);
    quota.set(st, Math.min(cap, base));
  }

  let allocated = present.reduce((sum, st) => sum + quota.get(st)!, 0);
  while (allocated > target) {
    const trim = [...present].reverse().find((st) => quota.get(st)! > (st !== "general" && ensureFloor ? 1 : 0));
    if (!trim) break;
    quota.set(trim, quota.get(trim)! - 1);
    allocated--;
  }
  while (allocated < target) {
    const candidates = present.filter((st) => quota.get(st)! < buckets.get(st)!.length);
    if (candidates.length === 0) break;
    candidates.sort((a, b) => {
      const remA = shares.get(a)! - quota.get(a)!;
      const remB = shares.get(b)! - quota.get(b)!;
      if (Math.abs(remB - remA) > 1e-12) return remB - remA;
      return FILE_STRATA.indexOf(a) - FILE_STRATA.indexOf(b);
    });
    const next = candidates[0];
    quota.set(next, quota.get(next)! + 1);
    allocated++;
  }

  const picked: T[] = [];
  const usedLines = new Set<string>();
  const pickedSet = new Set<T>();
  const taken = new Map<FileStratum, number>(present.map((st) => [st, 0]));
  const cursor = new Map<FileStratum, number>(present.map((st) => [st, 0]));

  const nextFromStratum = (st: FileStratum, allowSameLine: boolean): T | null => {
    const list = buckets.get(st)!;
    let i = cursor.get(st)!;
    while (i < list.length) {
      const s = list[i++];
      if (pickedSet.has(s)) continue;
      const key = `${s.file}:${s.line}`;
      if (!allowSameLine && usedLines.has(key)) continue;
      cursor.set(st, i);
      return s;
    }
    cursor.set(st, list.length);
    return null;
  };

  // Interleave across strata proportionally so early batches cover every present boundary stratum.
  while (picked.length < target) {
    const eligible = present.filter((st) => taken.get(st)! < quota.get(st)! && cursor.get(st)! < buckets.get(st)!.length);
    if (eligible.length === 0) break;
    eligible.sort((a, b) => {
      const ratioA = (quota.get(a)! - taken.get(a)!) / Math.max(1, quota.get(a)!);
      const ratioB = (quota.get(b)! - taken.get(b)!) / Math.max(1, quota.get(b)!);
      if (Math.abs(ratioB - ratioA) > 1e-12) return ratioB - ratioA;
      return FILE_STRATA.indexOf(a) - FILE_STRATA.indexOf(b);
    });
    let progressed = false;
    for (const st of eligible) {
      const s = nextFromStratum(st, false);
      if (s) {
        picked.push(s);
        pickedSet.add(s);
        usedLines.add(`${s.file}:${s.line}`);
        taken.set(st, taken.get(st)! + 1);
        progressed = true;
        break;
      }
    }
    if (!progressed) break;
  }

  // Backfill any unfilled slots (e.g., if one stratum had fewer unique lines than its quota).
  for (const allowSameLine of [false, true]) {
    if (picked.length >= target) break;
    for (const s of sites) {
      if (picked.length >= target) break;
      if (pickedSet.has(s)) continue;
      const key = `${s.file}:${s.line}`;
      if (!allowSameLine && usedLines.has(key)) continue;
      picked.push(s);
      pickedSet.add(s);
      usedLines.add(key);
    }
  }
  return picked;
}

export const SENTINEL_OPERATOR_PRIORITY: readonly string[] = [
  "drop_throw_or_return",
  "swap_return",
  "negate_condition",
  "boundary_flip",
  "shift_by_one",
  "change_constant",
];

// Picks one high-signal sentinel site from a source file's candidate sites for reach verification.
export function pickSentinelSite<T extends Pick<Site, "operator" | "line">>(sites: readonly T[]): T | null {
  if (sites.length === 0) return null;
  const rank = (op: string) => {
    const i = SENTINEL_OPERATOR_PRIORITY.indexOf(op);
    return i < 0 ? SENTINEL_OPERATOR_PRIORITY.length : i;
  };
  return [...sites].sort((a, b) => rank(a.operator) - rank(b.operator) || a.line - b.line)[0];
}
