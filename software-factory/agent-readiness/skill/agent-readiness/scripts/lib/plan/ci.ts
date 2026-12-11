import { dirname, normalize } from "node:path";
import { isNonHermeticScript, parseWorkflowCommands, workflowRank } from "../languages/ci-helpers.ts";
import { readInTreeRegularFile } from "../util.ts";

// The commands a repo's CI runs, read from the run steps of its GitHub workflows line by line. The
// skill has no YAML parser, so only `run:` steps are read, each with its working directory and the
// line it starts on, and a step whose directory is a workflow expression is left out.

export interface CiCommand {
  file: string;
  line: number;
  // Line number of the enclosing `run:` key, so commands from the same run step can be grouped.
  stepLine?: number;
  cwd: string;
  command: string;
  // The literal variables the workflow, its job and the step set; values that read secrets,
  // expressions or other variables are left out.
  env: Record<string, string>;
  // True when the enclosing job's `runs-on` targets only Windows or macOS, not Linux.
  nonLinux?: boolean;
  // The enclosing GitHub Actions job key when present.
  job?: string;
  // The step has its own `if:`, so it runs only in some matrix cells or events, not on every run.
  conditional?: boolean;
  // The step's `if:` expression text when present, stripped of `${{ ... }}` wrappers.
  ifExpr?: string;
  // A `run:` input to an action (under `with:`), which the action runs its own way, not a run step.
  actionInput?: boolean;
  // True when the workflow's top-level `on:` triggers only on schedule/dispatch/non-PR events (no push/pull_request).
  scheduleOrDispatchOnly?: boolean;
}

const BUILDKITE_PIPELINE_YAML = /^\.buildkite\/(?:.+\/)?[^/]+\.ya?ml$/i;
const BUILDKITE_EXCLUDED = /^\.buildkite\/(?:.+\/)?(?:tests?|testdata|fixtures?|__fixtures__|__tests__)\//i;

// True when a YAML document declares a top-level `steps:` key (structural Buildkite pipeline check).
export function hasBuildkiteTopLevelSteps(text: string): boolean {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  return lines.some((l) => {
    const c = stripBkComment(l);
    return c.length - c.trimStart().length === 0 && /^steps\s*:\s*(?:\[.*)?$/.test(c.trim());
  });
}

export function isBuildkitePipelineFile(tree: string, file: string): boolean {
  if (!BUILDKITE_PIPELINE_YAML.test(file) || BUILDKITE_EXCLUDED.test(file)) return false;
  const text = readInTreeRegularFile(tree, file);
  return text !== null && hasBuildkiteTopLevelSteps(text);
}

// CI configuration files recognized by the scan, including GitHub Actions, GitLab CI,
// CircleCI, Buildkite YAML pipelines, and Origin CI (`origin.ci.ts`).
// When `tree` is provided, `.buildkite/` YAML files are structurally verified to contain top-level `steps:`.
export function isCiFile(file: string, tree?: string): boolean {
  if (
    /^\.github\/workflows\/.+\.ya?ml$/.test(file) ||
    file === ".gitlab-ci.yml" ||
    file === ".circleci/config.yml" ||
    /(^|\/)origin\.ci\.ts$/.test(file)
  ) {
    return true;
  }
  if (BUILDKITE_PIPELINE_YAML.test(file) && !BUILDKITE_EXCLUDED.test(file)) {
    return tree !== undefined ? isBuildkitePipelineFile(tree, file) : true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Static Origin CI (`origin.ci.ts`) & Buildkite (`.buildkite/*.yml`) extraction
// ---------------------------------------------------------------------------

function normalizeCiDir(baseCwd: string, rawDir?: string | null): string {
  if (!rawDir) return baseCwd;
  const trimmed = rawDir.trim().replace(/^["']|["']$/g, "");
  if (!trimmed || trimmed === "." || trimmed === "./") return baseCwd;
  if (trimmed.includes("$")) return baseCwd;
  const joined = baseCwd === "." || trimmed.startsWith(`${baseCwd}/`) || trimmed === baseCwd ? trimmed : `${baseCwd}/${trimmed}`;
  const norm = normalize(joined).replace(/\\/g, "/").replace(/\/+$/, "").replace(/^\.\//, "");
  return norm === "" || norm === "." ? "." : norm;
}

function splitShellCommandChain(raw: string): string[] {
  const parts: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      cur += ch;
    } else if (quote === '"') {
      if (ch === "\\" && i + 1 < raw.length) {
        cur += ch + raw[++i];
      } else {
        if (ch === '"') quote = null;
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === ";") {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
    } else if (ch === "&" && raw[i + 1] === "&") {
      if (cur.trim()) parts.push(cur.trim());
      cur = "";
      i++;
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

const ORIGIN_NOISE_CMD = /^(?:echo\b|corepack\s+enable\b|set\s+-[a-zA-Z]+\b|(?:ba|z|da|k)?sh\s+(?:\.\/)?[\w./-]*(?:deploy|publish)[\w.-]*|(?:\.\/)?[\w./-]*(?:deploy|publish)[\w.-]*\.(?:sh|bash|py|js|ts)\b)/i;

function pushChainedCommands(
  out: CiCommand[],
  seen: Set<string>,
  file: string,
  line: number,
  baseCwd: string,
  rawCmd: string,
  env: Record<string, string>,
  opts: { skipNoise?: boolean; job?: string } = {},
): void {
  let cwd = baseCwd;
  for (const seg of splitShellCommandChain(rawCmd)) {
    const cdMatch = seg.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/);
    if (cdMatch) {
      const target = cdMatch[1] ?? cdMatch[2] ?? cdMatch[3];
      if (target && !target.startsWith("/") && !target.includes("$")) {
        cwd = normalizeCiDir(cwd, target);
      }
      continue;
    }
    if (opts.skipNoise && ORIGIN_NOISE_CMD.test(seg)) continue;
    const key = `${file}:${line}:${cwd}:${seg}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      file,
      line,
      stepLine: line,
      cwd,
      command: seg,
      env: { ...env },
      ...(opts.job ? { job: opts.job } : {}),
    });
  }
}

// Strips // and /* */ comments from TypeScript source while preserving string literals and newlines
// so 1-based line numbers stay exact.
function stripTsCommentsPreservingLines(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out += ch;
      i++;
      while (i < src.length) {
        const c = src[i];
        out += c;
        if (c === "\\" && i + 1 < src.length) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === quote) break;
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += "  ";
      i += 2;
      while (i < src.length && src[i] !== "\n") {
        out += " ";
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < src.length) {
        if (src[i] === "*" && src[i + 1] === "/") {
          out += "  ";
          i += 2;
          break;
        }
        out += src[i] === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function lineNumberAt(src: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index && i < src.length; i++) {
    if (src[i] === "\n") line++;
  }
  return line;
}

function unescapeJsString(raw: string): string {
  return raw.replace(/\\(["'`\\])/g, "$1");
}

function findMatchingDelimiter(src: string, openIdx: number, openChar: string, closeChar: string): number {
  let depth = 0;
  let i = openIdx;
  while (i < src.length) {
    const ch = src[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < src.length) {
        if (src[i] === "\\") {
          i += 2;
          continue;
        }
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function findEnclosingBraceBlock(src: string, pos: number): { start: number; end: number } | null {
  let depth = 0;
  for (let i = pos - 1; i >= 0; i--) {
    const ch = src[i];
    if (ch === "}") depth++;
    else if (ch === "{") {
      if (depth === 0) {
        const end = findMatchingDelimiter(src, i, "{", "}");
        return end !== -1 ? { start: i, end } : null;
      }
      depth--;
    }
  }
  return null;
}

function resolveTsStringExpr(raw: string, consts: Map<string, string>): string | null {
  const s = raw.trim();
  const lit = s.match(/^(['"`])((?:\\.|(?!\1)[^\\])*)\1$/);
  if (lit) {
    if (lit[1] === "`" && lit[2].includes("${")) return null;
    return unescapeJsString(lit[2]);
  }
  if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(s)) {
    return consts.get(s) ?? null;
  }
  return null;
}

// Extracts top-level string properties from an object literal slice `{ ... }` without descending
// into nested objects or arrays.
function extractShallowObjectStrings(block: string, consts: Map<string, string>): Record<string, string> {
  const inner = block.slice(1, -1);
  const out: Record<string, string> = {};
  let depth = 0;
  let i = 0;
  while (i < inner.length) {
    const ch = inner[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const q = ch;
      i++;
      while (i < inner.length) {
        if (inner[i] === "\\") {
          i += 2;
          continue;
        }
        if (inner[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "{" || ch === "[" || ch === "(") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}" || ch === "]" || ch === ")") {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0) {
      const rest = inner.slice(i);
      const kv = rest.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*((?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|[A-Za-z_][A-Za-z0-9_]*))/);
      if (kv) {
        const val = resolveTsStringExpr(kv[2], consts);
        if (val !== null) out[kv[1]] = val;
        i += kv[0].length;
        continue;
      }
    }
    i++;
  }
  return out;
}

const ORIGIN_SDK_HELPERS: Record<string, string> = {
  pnpmInstall: "pnpm install --frozen-lockfile",
  pnpmTest: "pnpm test",
  pnpmTestJob: "pnpm test",
  pnpmLint: "pnpm lint",
  pnpmTypecheck: "pnpm typecheck",
  npmCi: "npm ci",
  npmTest: "npm test",
  playwrightTest: "npx playwright test",
  cargoBuild: "cargo build",
  cargoTest: "cargo test",
  clippy: "cargo clippy",
  rustLintJob: "cargo clippy",
  rustfmt: "cargo fmt --check",
  goBuild: "go build ./...",
  goTest: "go test ./...",
  goVet: "go vet ./...",
  golangciLint: "golangci-lint run",
  goLintJob: "golangci-lint run",
  pytest: "pytest",
  ruff: "ruff check .",
  pythonLintJob: "ruff check .",
  mypy: "mypy .",
};

const ORIGIN_SDK_HELPER_RE = new RegExp(`(?<!function\\s+)(?:\\b[A-Za-z_]\\w*\\.)?\\b(${Object.keys(ORIGIN_SDK_HELPERS).join("|")})\\s*\\(`, "g");

// Static-only extraction from root and nested `origin.ci.ts` files (never executes TypeScript).
export function parseOriginCiCommands(tree: string, files: string[]): CiCommand[] {
  const out: CiCommand[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    const raw = readInTreeRegularFile(tree, file);
    if (raw === null) continue;
    const src = stripTsCommentsPreservingLines(raw);
    const dir = dirname(file);
    const fileCwd = dir === "." ? "." : dir.replace(/\\/g, "/");

    const consts = new Map<string, string>();
    for (const m of src.matchAll(/\b(?:const|let)\s+([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(['"`])((?:\\.|(?!\2)[^\\])*)\2/g)) {
      if (m[2] === "`" && m[3].includes("${")) continue;
      consts.set(m[1], unescapeJsString(m[3]));
    }

    // 1. Literal `{ run: "...", workingDirectory?: "..." }` objects.
    for (const m of src.matchAll(/\brun\s*:\s*((?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|[A-Za-z_][A-Za-z0-9_]*))/g)) {
      const cmd = resolveTsStringExpr(m[1], consts);
      if (!cmd) continue;
      const idx = m.index ?? 0;
      const block = findEnclosingBraceBlock(src, idx);
      const props = block ? extractShallowObjectStrings(src.slice(block.start, block.end + 1), consts) : {};
      const wd = props.workingDirectory ?? props.cwd;
      const cwd = normalizeCiDir(fileCwd, wd);
      const line = lineNumberAt(src, idx);
      pushChainedCommands(out, seen, file, line, cwd, cmd, {}, { skipNoise: true, job: props.name });
    }

    // 2. String-literal entries inside `steps: [ ... ]` arrays.
    for (const m of src.matchAll(/\bsteps\s*:\s*\[/g)) {
      const bracketIdx = (m.index ?? 0) + m[0].length - 1;
      const endIdx = findMatchingDelimiter(src, bracketIdx, "[", "]");
      if (endIdx === -1) continue;
      const block = findEnclosingBraceBlock(src, m.index ?? 0);
      const props = block ? extractShallowObjectStrings(src.slice(block.start, block.end + 1), consts) : {};
      const cwd = normalizeCiDir(fileCwd, props.workingDirectory ?? props.cwd);

      const inner = src.slice(bracketIdx + 1, endIdx);
      let depth = 0;
      let i = 0;
      while (i < inner.length) {
        const ch = inner[i];
        if (ch === "{" || ch === "[" || ch === "(") {
          depth++;
          i++;
          continue;
        }
        if (ch === "}" || ch === "]" || ch === ")") {
          depth = Math.max(0, depth - 1);
          i++;
          continue;
        }
        if (depth === 0 && (ch === "'" || ch === '"' || ch === "`")) {
          const q = ch;
          const startPos = i;
          i++;
          let lit = "";
          while (i < inner.length) {
            if (inner[i] === "\\" && i + 1 < inner.length) {
              lit += inner[i + 1];
              i += 2;
              continue;
            }
            if (inner[i] === q) {
              i++;
              break;
            }
            lit += inner[i++];
          }
          if (!(q === "`" && lit.includes("${")) && lit.trim()) {
            const line = lineNumberAt(src, bracketIdx + 1 + startPos);
            pushChainedCommands(out, seen, file, line, cwd, lit.trim(), {}, { skipNoise: true, job: props.name });
          }
          continue;
        }
        i++;
      }
    }

    // 3. Built-in `@origin/ci` SDK helper calls.
    for (const m of src.matchAll(ORIGIN_SDK_HELPER_RE)) {
      const helperName = m[1];
      const baseCmd = ORIGIN_SDK_HELPERS[helperName];
      if (!baseCmd) continue;
      const callIdx = m.index ?? 0;
      const openParen = callIdx + m[0].length - 1;
      const closeParen = findMatchingDelimiter(src, openParen, "(", ")");
      const argSlice = closeParen !== -1 ? src.slice(openParen + 1, closeParen).trim() : "";

      let props: Record<string, string> = {};
      if (argSlice.startsWith("{") && argSlice.endsWith("}")) {
        props = extractShallowObjectStrings(argSlice, consts);
      } else {
        const objStart = argSlice.indexOf("{");
        if (objStart !== -1) {
          const objEnd = findMatchingDelimiter(argSlice, objStart, "{", "}");
          if (objEnd !== -1) props = extractShallowObjectStrings(argSlice.slice(objStart, objEnd + 1), consts);
        }
      }
      const cwd = normalizeCiDir(fileCwd, props.workingDirectory ?? props.cwd ?? props.dir);
      const command = props.script && /^pnpm/.test(helperName) ? `pnpm run ${props.script}` : baseCmd;
      const line = lineNumberAt(src, callIdx);
      pushChainedCommands(out, seen, file, line, cwd, command, {}, { skipNoise: false, job: props.name ?? helperName });
    }
  }

  return out;
}

function stripBkComment(raw: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else {
      if (ch === "'" || ch === '"') quote = ch;
      else if (ch === "#" && (i === 0 || /\s/.test(raw[i - 1]))) return raw.slice(0, i).trimEnd();
    }
  }
  return raw.trimEnd();
}

function unquoteBk(raw: string): string {
  const s = raw.trim();
  if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
    const inner = s.slice(1, -1);
    return s.startsWith('"') ? inner.replace(/\\(["\\])/g, "$1") : inner.replace(/''/g, "'");
  }
  return s;
}

function parseBkEnvBlock(lines: string[], startIdx: number, parentIndent: number): { env: Record<string, string>; nextIdx: number } {
  const env: Record<string, string> = {};
  let i = startIdx;
  while (i < lines.length) {
    const cleaned = stripBkComment(lines[i]);
    if (!cleaned.trim()) {
      i++;
      continue;
    }
    const ind = cleaned.length - cleaned.trimStart().length;
    if (ind <= parentIndent) break;
    const kv = cleaned.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (kv) {
      const val = unquoteBk(kv[2]);
      if (val && !val.includes("$") && !/^[|>`]/.test(val)) {
        env[kv[1]] = val;
      }
    }
    i++;
  }
  return { env, nextIdx: i };
}

function parseBkInlineArray(raw: string): string[] | null {
  const s = raw.trim();
  if (!s.startsWith("[") || !s.endsWith("]")) return null;
  const inner = s.slice(1, -1).trim();
  if (!inner) return [];
  const items: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      cur += ch;
    } else if (quote === '"') {
      if (ch === "\\" && i + 1 < inner.length) {
        cur += ch + inner[++i];
      } else {
        if (ch === '"') quote = null;
        cur += ch;
      }
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
    } else if (ch === ",") {
      const v = unquoteBk(cur);
      if (v) items.push(v);
      cur = "";
    } else {
      cur += ch;
    }
  }
  const tail = unquoteBk(cur);
  if (tail) items.push(tail);
  return items;
}

interface BkStep {
  job?: string;
  env: Record<string, string>;
  commands: { line: number; text: string }[];
  skippedKind: boolean;
  subSteps: BkStep[];
}

function parseBuildkiteStepList(
  lines: string[],
  startIdx: number,
  parentStepsIndent: number,
  inheritedEnv: Record<string, string>,
): { steps: BkStep[]; nextIdx: number } {
  const steps: BkStep[] = [];
  let current: BkStep | null = null;
  let stepDashIndent = -1;
  let propIndent = -1;

  const flushStep = () => {
    if (!current) return;
    if (!current.skippedKind) {
      if (current.subSteps.length > 0) {
        for (const sub of current.subSteps) {
          steps.push({
            ...sub,
            env: { ...current.env, ...sub.env },
          });
        }
      }
      if (current.commands.length > 0) {
        steps.push(current);
      }
    }
    current = null;
    propIndent = -1;
  };

  const applyStepProperty = (
    step: BkStep,
    key: string,
    val: string,
    keyIndent: number,
    lineIdx: number,
  ): number => {
    if (key === "wait" || key === "block" || key === "input" || key === "trigger") {
      step.skippedKind = true;
      return lineIdx + 1;
    }
    if (key === "key") {
      step.job = unquoteBk(val);
      return lineIdx + 1;
    }
    if (key === "label" && !step.job) {
      step.job = unquoteBk(val);
      return lineIdx + 1;
    }
    if (key === "env" && !val.trim()) {
      const parsed = parseBkEnvBlock(lines, lineIdx + 1, keyIndent);
      Object.assign(step.env, parsed.env);
      return parsed.nextIdx;
    }
    if (key === "steps" && !val.trim()) {
      const nested = parseBuildkiteStepList(lines, lineIdx + 1, keyIndent, { ...step.env });
      step.subSteps.push(...nested.steps);
      return nested.nextIdx;
    }
    if (key === "command") {
      if (/^[|>][-+]?$/.test(val.trim())) {
        let j = lineIdx + 1;
        while (j < lines.length) {
          const bl = lines[j];
          if (bl.trim() && bl.length - bl.trimStart().length <= keyIndent) break;
          const bt = stripBkComment(bl).trim();
          if (bt) step.commands.push({ line: j + 1, text: bt });
          j++;
        }
        return j;
      }
      if (val.trim()) {
        step.commands.push({ line: lineIdx + 1, text: unquoteBk(val) });
      }
      return lineIdx + 1;
    }
    if (key === "commands") {
      const inlineArr = parseBkInlineArray(val);
      if (inlineArr) {
        for (const item of inlineArr) step.commands.push({ line: lineIdx + 1, text: item });
        return lineIdx + 1;
      }
      if (!val.trim()) {
        let j = lineIdx + 1;
        while (j < lines.length) {
          const cl = stripBkComment(lines[j]);
          if (!cl.trim()) {
            j++;
            continue;
          }
          const cInd = cl.length - cl.trimStart().length;
          const ct = cl.trim();
          if (cInd < keyIndent || (cInd === keyIndent && !ct.startsWith("-"))) break;
          if (!ct.startsWith("-")) break;
          const item = unquoteBk(ct.slice(1).trim());
          if (item) step.commands.push({ line: j + 1, text: item });
          j++;
        }
        return j;
      }
      step.commands.push({ line: lineIdx + 1, text: unquoteBk(val) });
      return lineIdx + 1;
    }
    return lineIdx + 1;
  };

  let i = startIdx;
  while (i < lines.length) {
    const raw = lines[i];
    const cleaned = stripBkComment(raw);
    if (!cleaned.trim()) {
      i++;
      continue;
    }
    const ind = cleaned.length - cleaned.trimStart().length;
    const trimmed = cleaned.trim();
    const isDash = trimmed === "-" || trimmed.startsWith("- ");

    if (ind < parentStepsIndent) break;
    if (ind === parentStepsIndent && !isDash) break;
    if (stepDashIndent !== -1 && ind < stepDashIndent) break;

    if (isDash && (stepDashIndent === -1 || ind === stepDashIndent)) {
      flushStep();
      stepDashIndent = ind;
      const afterDash = trimmed.slice(1);
      const rest = afterDash.trim();
      const unq = unquoteBk(rest).toLowerCase();
      if (unq === "wait" || unq === "block" || unq === "input") {
        i++;
        continue;
      }
      current = { env: { ...inheritedEnv }, commands: [], skippedKind: false, subSteps: [] };
      if (rest) {
        const leadingSpaces = afterDash.length - afterDash.trimStart().length;
        propIndent = ind + 1 + leadingSpaces;
        const kv = rest.match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/);
        if (kv) {
          i = applyStepProperty(current, kv[1], kv[2], propIndent, i);
          continue;
        }
      }
      i++;
      continue;
    }

    if (!current || ind <= stepDashIndent) {
      i++;
      continue;
    }

    if (propIndent === -1) propIndent = ind;
    if (ind !== propIndent) {
      i++;
      continue;
    }

    const kv = trimmed.match(/^([a-zA-Z_][a-zA-Z0-9_-]*)\s*:\s*(.*)$/);
    if (!kv) {
      i++;
      continue;
    }
    i = applyStepProperty(current, kv[1], kv[2], ind, i);
  }
  flushStep();
  return { steps, nextIdx: i };
}

// Line-oriented static extractor for Buildkite YAML pipelines (`.buildkite/**/*.ya?ml`).
export function parseBuildkiteCommands(tree: string, files: string[]): CiCommand[] {
  const out: CiCommand[] = [];
  const seen = new Set<string>();

  for (const file of files) {
    const rawText = readInTreeRegularFile(tree, file);
    if (rawText === null) continue;
    const lines = rawText.replace(/\r\n/g, "\n").split("\n");

    const topEnv: Record<string, string> = {};
    for (let i = 0; i < lines.length; i++) {
      const cleaned = stripBkComment(lines[i]);
      if (!cleaned.trim()) continue;
      const ind = cleaned.length - cleaned.trimStart().length;
      if (ind === 0 && /^env\s*:\s*$/.test(cleaned.trim())) {
        const parsed = parseBkEnvBlock(lines, i + 1, 0);
        Object.assign(topEnv, parsed.env);
        i = parsed.nextIdx - 1;
      }
    }

    const stepsStart = lines.findIndex((l) => {
      const c = stripBkComment(l);
      return c.length - c.trimStart().length === 0 && /^steps\s*:\s*$/.test(c.trim());
    });
    if (stepsStart === -1) continue;

    const { steps } = parseBuildkiteStepList(lines, stepsStart + 1, 0, topEnv);

    for (const step of steps) {
      let stepCwd = ".";
      for (const entry of step.commands) {
        const cdOnly = entry.text.match(/^cd\s+(?:"([^"]+)"|'([^']+)'|(\S+))$/);
        if (cdOnly) {
          const target = cdOnly[1] ?? cdOnly[2] ?? cdOnly[3];
          if (target && !target.startsWith("/") && !target.includes("$")) stepCwd = normalizeCiDir(stepCwd, target);
          continue;
        }
        pushChainedCommands(out, seen, file, entry.line, stepCwd, entry.text, step.env, { skipNoise: false, job: step.job });
      }
    }
  }

  return out;
}

// Every command the repo's CI runs (GitHub Actions, Origin CI, and Buildkite YAML pipelines),
// split at `&&` and `;`, with `cd dir` applied.
export function ciCommands(tree: string, ciFiles: string[]): CiCommand[] {
  const ghaFiles = [...ciFiles].filter((f) => f.startsWith(".github/workflows/")).sort();
  const originCiFiles = [...ciFiles].filter((f) => /(^|\/)origin\.ci\.ts$/.test(f)).sort();
  const buildkiteFiles = [...ciFiles]
    .filter((f) => BUILDKITE_PIPELINE_YAML.test(f) && !BUILDKITE_EXCLUDED.test(f))
    .sort();
  return [
    ...parseWorkflowCommands(tree, ghaFiles),
    ...parseOriginCiCommands(tree, originCiFiles),
    ...parseBuildkiteCommands(tree, buildkiteFiles),
  ];
}

// A test runner run directly, rather than through a package script.
const DIRECT_RUNNER = /\b(pytest|vitest|jest|mocha|ava|tap|tox|nox|phpunit|rspec|uvu|jasmine|karma)\b|\b(go|cargo|dotnet|mix)\s+test\b|\bnode\s+--test\b|\bpython3?\s+-m\s+(pytest|unittest)\b/;
const SCRIPT_CALL = /^(?:corepack\s+)?(?:npm\s+(?:run(?:-script)?\s+)?|pnpm\s+(?:run\s+)?|yarn\s+(?:run\s+)?|bun\s+run\s+)([\w:.-]+)(?:\s|$)/;
const NOT_SCRIPTS = new Set(["install", "i", "ci", "add", "exec", "dlx", "x", "run", "publish", "pack", "link", "version", "audit", "outdated", "why", "list", "ls"]);
const LINKS = /\s*(?:&&|;|\|\|)\s*/;

// The package script a command calls, as `npm test`, `pnpm run test:unit` or `yarn lint` do.
export function scriptCalled(command: string): string | null {
  const m = command.trim().match(SCRIPT_CALL);
  if (!m || NOT_SCRIPTS.has(m[1])) return null;
  return m[1] === "t" ? "test" : m[1];
}

// The script of `scripts` that runs the component's own tests when `name` is called: `name` itself
// when one of its steps runs a test runner, or the one script it calls that does, so a CI step that
// runs format checks, lint and tests in a chain is narrowed to its tests. A step that runs the
// workspace members' scripts (delegates) is never the component's own run. Null when none does.
export function testScriptOf(scripts: Record<string, string>, name: string, delegates: RegExp, depth = 0): string | null {
  const body = scripts[name];
  if (!body || depth > 4 || /no test specified/.test(body)) return null;
  const links = body.split(LINKS).filter((l) => l && !delegates.test(l));
  const own = (l: string) => {
    const s = scriptCalled(l);
    return s !== null && s !== name && scripts[s] !== undefined ? s : null;
  };
  if (links.some((l) => DIRECT_RUNNER.test(l) && !own(l))) return name;
  const reached = [...new Set(links.map(own).filter((s): s is string => s !== null).map((s) => testScriptOf(scripts, s, delegates, depth + 1)).filter((s): s is string => s !== null))];
  return reached.length === 1 ? reached[0] : null;
}

// The test script CI runs for a component in its folder, with the line that runs it. Primary CI
// workflows and hermetic/unit test scripts outrank secondary (e2e, integration, release) ones.
export function ciTestScript(ci: CiCommand[], path: string, scripts: Record<string, string>, delegates: RegExp): { script: string; called: string; source: string } | null {
  const found = ci
    .filter((c) => c.cwd === path && !c.nonLinux && !c.scheduleOrDispatchOnly)
    .flatMap((c, index) => {
      const called = scriptCalled(c.command);
      const script = called && scripts[called] ? testScriptOf(scripts, called, delegates) : null;
      if (!script) return [];
      return [
        {
          script,
          called: called!,
          source: `${c.file}:${c.line}`,
          rank: workflowRank(c.file),
          nonHermetic: isNonHermeticScript(script) || isNonHermeticScript(called!),
          testNamed: /^test(?:$|[:.-])/.test(script),
          index,
        },
      ];
    })
    .sort((a, b) => a.rank - b.rank || Number(a.nonHermetic) - Number(b.nonHermetic) || Number(!a.testNamed) - Number(!b.testNamed) || a.index - b.index);
  return found[0] ? { script: found[0].script, called: found[0].called, source: found[0].source } : null;
}

// The variables CI sets for the step that runs a component's test command: the step its source line
// names, or a step in the component's folder that calls the same script.
export function ciEnvFor(ci: CiCommand[], path: string, script: string | null, source: string): Record<string, string> {
  const at = source.match(/^(.+):(\d+)$/);
  const step = (at ? ci.find((c) => c.file === at[1] && c.line === Number(at[2]) && c.cwd === path) : undefined) ?? (script ? ci.find((c) => c.cwd === path && scriptCalled(c.command) === script) : undefined);
  return step?.env ?? {};
}
