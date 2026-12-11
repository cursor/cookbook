import { basename, join, normalize } from "node:path";
import type { CiCommand } from "../plan/ci.ts";
import { exists, listFiles, readText } from "../util.ts";

// Workflow filename ranking so primary CI/test workflows beat release, docs, lint or benchmark ones.
const PRIMARY_WORKFLOW = /(^|[-_.])(ci|test|tests|unit(?:tests?)?|check|verify|spec|rspec|phpunit|pytest)([-_.]|\.ya?ml$)/i;
const SECONDARY_WORKFLOW = /(^|[-_.])(coverage|lint|style|format|e2e(?:[-_]?tests?)?|integration(?:[-_]?tests?)?|compat|i18n|locales?|audit|security|migrations?)([-_.]|\.ya?ml$)/i;
const NON_TEST_WORKFLOW = /(^|[-_.])(release|publish|deploy|bench|benchmark|perf|performance|docs?|nightly|codeql|fuzz|docker|stale|label|triage|dependabot)([-_.]|\.ya?ml$)/i;

export function workflowRank(file: string): number {
  const name = basename(file).toLowerCase();
  if (NON_TEST_WORKFLOW.test(name)) return 3;
  if (SECONDARY_WORKFLOW.test(name)) return 2;
  if (PRIMARY_WORKFLOW.test(name)) return 0;
  return 1;
}

const NON_TEST_JOB_NAME = /(^|[-_.])(release|publish|deploy|bench|benchmarks?|perf|performance|docs?|nightly|codeql|fuzz|docker|examples?|demos?|samples?|min[-_]?deps?|oldest|lowest)([-_.]|$)/i;

// Within one workflow, how far a command is from the repo's own test step: 0 for an unconditional
// run step, more for one in a benchmark, docs, release or examples job, a schedule/dispatch-only
// workflow, one an action runs as its own input (`with: run:`), or one gated by the step's own `if:`.
export function stepRank(c: { job?: string; actionInput?: boolean; conditional?: boolean; scheduleOrDispatchOnly?: boolean }): number {
  return (c.job && NON_TEST_JOB_NAME.test(c.job) ? 4 : 0) + (c.scheduleOrDispatchOnly ? 3 : 0) + (c.actionInput ? 2 : 0) + (c.conditional ? 1 : 0);
}

const NON_HERMETIC_SCRIPT = /(?:^|[:._-])(e2e|integration|int|browser|playwright|cypress|wdio|selenium|docker|compose|smoke|system|acceptance|compat|canary|live|real|remote|bench|benchmark|perf|load|visual|storybook)(?:$|[:._-])/i;

export function isNonHermeticScript(script: string): boolean {
  return NON_HERMETIC_SCRIPT.test(script);
}

const NON_HERMETIC_CMD = /(?:^|[\s/:._=-])(e2e|integration|functional|acceptance|browser|playwright|selenium|cypress|docker|compose|live|smoke|benchmarks?|bench|fuzz)(?:$|[\s/:._=-])/i;

export function isNonHermeticCommand(cmd: string): boolean {
  return NON_HERMETIC_CMD.test(cmd);
}

export function isSecondaryCiTestSource(source: string): boolean {
  return workflowRank(source.replace(/:\d+$/, "")) >= 2;
}

const SHELL_CONTROL = /^(if|then|elif|else|fi|for|while|until|do|done|case|esac|export|set|unset|echo|printf|mkdir|rm|cp|mv|ln|chmod|chown|curl|wget|apt|apt-get|brew|sudo|true|false|exit|:)\b/;
const LEADING_ENV = /^((?:[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"[^"]*"|\S+)\s+)+)/;

export function splitLeadingEnv(cmd: string): { prefix: string; body: string } {
  const trimmed = cmd.trim();
  const m = trimmed.match(LEADING_ENV);
  if (!m) return { prefix: "", body: trimmed };
  return { prefix: m[1].trim(), body: trimmed.slice(m[1].length).trim() };
}

function hasUnsupportedShellSyntax(s: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(" || ch === ")") {
      return true;
    } else if (ch === "|" && s[i + 1] === "|") {
      // Unquoted `||` (e.g. `pytest || true`) can hide a failing test exit code.
      return true;
    } else if (ch === "&") {
      // Allow `&&`, `>&` (e.g. `2>&1`), and `&>` redirections; reject backgrounding `&` which exits 0 immediately.
      const prev = s[i - 1];
      const next = s[i + 1];
      if (prev === "&" || next === "&" || prev === ">" || next === ">") continue;
      return true;
    }
  }
  return quote !== null;
}

// A CI step command that can run safely as-is in a clean container (no workflow expressions,
// unexpanded shell variables, shell control flow, subshells, or exit-code-hiding `||`).
export function isRunnableCiCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  if (trimmed.includes("${{") || /(?<!\\)\$(?:\{?[A-Za-z_]|\()/.test(trimmed) || trimmed.includes("`")) return false;
  if (hasUnsupportedShellSyntax(trimmed)) return false;
  const { body } = splitLeadingEnv(trimmed);
  if (!body || SHELL_CONTROL.test(body)) return false;
  return true;
}

const RUN = /^(\s*)(-\s+)?run:\s*(.*)$/;
const WORKDIR = /^\s*(?:-\s+)?working-directory:\s*(.+?)\s*$/;
const ENV = /^(\s*)(?:-\s+)?env:\s*$/;
const VAR = /^\s*([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/;
const RUNS_ON = /^ {4}runs-on:\s*(.+?)\s*$/;
const indentOf = (l: string) => l.length - l.trimStart().length;
const unquote = (s: string) => s.replace(/^(['"])(.*)\1$/, "$2").trim();

function cleanDir(dir: string): string | null {
  const d = unquote(dir.replace(/\s+#.*$/, ""));
  if (!d || d.includes("${{") || d.includes("$")) return null;
  const n = normalize(d).replace(/\/+$/, "");
  return n === "" || n === "." || n === "./" ? "." : n.replace(/^\.\//, "");
}

function stepStart(lines: string[], at: number, keyCol: number): number {
  let start = at;
  const dashCol = keyCol - 2;
  while (start > 0 && !(indentOf(lines[start]) === dashCol && /^\s*-\s/.test(lines[start]))) start--;
  return start;
}

// Literal values go in `out`; names set to a workflow expression (`${{ ... }}`), whose value differs
// per matrix cell or event, go in `exprs`. A narrower scope assigning a literal clears an outer expr.
function envMap(lines: string[], at: number, col: number, exprs?: Set<string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (indentOf(l) <= col) break;
    const m = l.match(VAR);
    if (!m) continue;
    const value = unquote(m[2].replace(/\s+#.*$/, ""));
    if (value && !/[$`|>]/.test(value.charAt(0)) && !value.includes("$")) {
      out[m[1]] = value;
      exprs?.delete(m[1]);
    } else if (/^\$\{\{.*\}\}$/.test(value)) {
      exprs?.add(m[1]);
    }
  }
  return out;
}

function stepEnv(lines: string[], at: number, keyCol: number, exprs?: Set<string>): Record<string, string> {
  const start = stepStart(lines, at, keyCol);
  let job = start;
  while (job > 0 && !/^ {2}[\w-]+:\s*$/.test(lines[job])) job--;
  const env: Record<string, string> = {};
  lines.forEach((l, i) => {
    if (/^env:\s*$/.test(l)) Object.assign(env, envMap(lines, i, 0, exprs));
  });
  for (let j = job + 1; j < start; j++) if (/^ {4}env:\s*$/.test(lines[j])) Object.assign(env, envMap(lines, j, 4, exprs));
  for (let j = start; j < lines.length; j++) {
    if (j > start && lines[j].trim() && indentOf(lines[j]) <= keyCol - 2) break;
    const m = lines[j].match(ENV);
    if (m && (indentOf(lines[j]) === keyCol || j === start)) Object.assign(env, envMap(lines, j, keyCol, exprs));
  }
  return env;
}

// The step's own `if:` expression when present (stripped of `${{ ... }}` wrappers), else null.
function stepCondition(lines: string[], at: number, keyCol: number): string | null {
  const start = stepStart(lines, at, keyCol);
  for (let j = start; j < lines.length; j++) {
    if (j > start && lines[j].trim() && indentOf(lines[j]) <= keyCol - 2) break;
    const m = lines[j].match(/^\s*(?:-\s+)?if:\s*(.+?)\s*$/);
    if (m && (indentOf(lines[j]) === keyCol || (j === start && /^\s*-\s+if:/.test(lines[j])))) {
      return m[1].replace(/\s+#.*$/, "").replace(/^\$\{\{\s*|\s*\}\}$/g, "").trim();
    }
  }
  return null;
}

// When a `run:` key is an action's input (under `with:`), returns the column of its `with:` key
// (the enclosing step's key column); null when it is a step's own `run:`.
function underWith(lines: string[], at: number): number | null {
  const col = indentOf(lines[at]);
  for (let j = at - 1; j >= 0; j--) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#") || indentOf(l) >= col) continue;
    const m = l.match(/^(\s*)(-\s+)?with:\s*$/);
    return m ? m[1].length + (m[2]?.length ?? 0) : null;
  }
  return null;
}

// Trailing `$NAME` or `${NAME}` arguments the workflow sets only to an expression, such as
// `pytest $PYTEST_OPTIONS` with `PYTEST_OPTIONS: ${{ matrix.extra }}`: extra flags that differ per
// matrix cell, which no clean run can resolve. The command without them is the one every cell runs.
export function dropExpressionArgs(command: string, exprs: ReadonlySet<string>): string {
  let out = command.trim();
  for (;;) {
    const m = out.match(/\s+"?\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?"?$/);
    if (!m || !exprs.has(m[1])) return out;
    out = out.slice(0, m.index).trimEnd();
  }
}

function stepDir(lines: string[], at: number, keyCol: number): string | null {
  const start = stepStart(lines, at, keyCol);
  const dashCol = keyCol - 2;
  for (let j = start; j < lines.length; j++) {
    if (j > start && lines[j].trim() && indentOf(lines[j]) <= dashCol) break;
    const m = lines[j].match(WORKDIR);
    if (m && (indentOf(lines[j]) === keyCol || (j === start && /^\s*-\s+working-directory:/.test(lines[j])))) return cleanDir(m[1]);
  }
  let job = start;
  while (job > 0 && !/^ {2}[\w-]+:\s*$/.test(lines[job])) job--;
  for (let j = job; j < start; j++) {
    if (!/^\s*defaults:\s*$/.test(lines[j])) continue;
    const defIndent = indentOf(lines[j]);
    for (let k = j + 1; k < start; k++) {
      if (lines[k].trim() && indentOf(lines[k]) <= defIndent) break;
      if (!/^\s*run:\s*$/.test(lines[k])) continue;
      const runIndent = indentOf(lines[k]);
      for (let r = k + 1; r < start; r++) {
        if (lines[r].trim() && indentOf(lines[r]) <= runIndent) break;
        const m = lines[r].match(WORKDIR);
        if (m) return cleanDir(m[1]);
      }
    }
  }
  for (let j = 0; j < job; j++) {
    if (!/^defaults:\s*$/.test(lines[j])) continue;
    for (let k = j + 1; k < job; k++) {
      if (lines[k].trim() && indentOf(lines[k]) <= 0) break;
      if (!/^\s*run:\s*$/.test(lines[k])) continue;
      const runIndent = indentOf(lines[k]);
      for (let r = k + 1; r < job; r++) {
        if (lines[r].trim() && indentOf(lines[r]) <= runIndent) break;
        const m = lines[r].match(WORKDIR);
        if (m) return cleanDir(m[1]);
      }
    }
  }
  return ".";
}

function jobName(lines: string[], at: number, keyCol: number): string | undefined {
  const start = stepStart(lines, at, keyCol);
  let job = start;
  while (job > 0 && !/^ {2}[\w-]+:\s*$/.test(lines[job])) job--;
  return lines[job]?.match(/^ {2}([\w-]+):\s*$/)?.[1];
}

function jobNonLinux(lines: string[], at: number, keyCol: number): boolean {
  const start = stepStart(lines, at, keyCol);
  let job = start;
  while (job > 0 && !/^ {2}[\w-]+:\s*$/.test(lines[job])) job--;
  for (let j = job + 1; j < start; j++) {
    const m = lines[j].match(RUNS_ON);
    if (!m) continue;
    const val = unquote(m[1].replace(/\s+#.*$/, ""));
    return /\b(windows|macos)\b/i.test(val) && !/\b(ubuntu|linux)\b|\$\{\{/i.test(val);
  }
  return false;
}

function stepCommands(lines: string[], at: number, keyCol: number, value: string): { line: number; text: string }[] {
  if (!/^[|>][-+]?\s*$/.test(value)) return value.trim() ? [{ line: at + 1, text: unquote(value) }] : [];
  const out: { line: number; text: string }[] = [];
  let pending: { line: number; text: string } | null = null;
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j];
    if (l.trim() && indentOf(l) <= keyCol) break;
    const t = l.trim();
    if (!t || t.startsWith("#")) continue;
    if (pending) pending.text += ` ${t.replace(/\\$/, "").trim()}`;
    else pending = { line: j + 1, text: t.replace(/\\$/, "").trim() };
    if (!t.endsWith("\\")) {
      out.push(pending);
      pending = null;
    }
  }
  if (pending) out.push(pending);
  return out;
}

function splitShellCommands(text: string): string[] {
  const parts: string[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ";") {
      const seg = text.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    } else if (ch === "&" && text[i + 1] === "&") {
      const seg = text.slice(start, i).trim();
      if (seg) parts.push(seg);
      i++;
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function unwrapSubshell(raw: string): { text: string; subshell: boolean } {
  const s = raw.trim();
  if (!s.startsWith("(") || !s.endsWith(")")) return { text: s, subshell: false };
  let quote: "'" | '"' | null = null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0 && i < s.length - 1) return { text: s, subshell: false };
    }
  }
  return depth === 0 ? { text: s.slice(1, -1).trim(), subshell: true } : { text: s, subshell: false };
}

const PRIMARY_TRIGGERS = new Set(["push", "pull_request", "pull_request_target", "merge_group", "workflow_call"]);

function isScheduleOrDispatchOnly(lines: string[]): boolean {
  const triggers: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(?:["']?on["']?):\s*(.*?)\s*(?:#.*)?$/);
    if (!m) continue;
    const inline = m[1].trim();
    if (inline) {
      if (inline.startsWith("[") && inline.endsWith("]")) {
        for (const item of inline.slice(1, -1).split(",")) {
          const t = unquote(item.trim());
          if (t) triggers.push(t);
        }
      } else {
        const t = unquote(inline);
        if (t) triggers.push(t);
      }
      break;
    }
    let eventIndent: number | null = null;
    for (let j = i + 1; j < lines.length; j++) {
      const l = lines[j];
      if (!l.trim() || /^\s*#/.test(l)) continue;
      const ind = indentOf(l);
      if (ind === 0) break;
      if (eventIndent === null) eventIndent = ind;
      if (ind > eventIndent) continue;
      const key = l.trim().match(/^(?:-\s*)?["']?([\w-]+)["']?(?:\s*:|$)/);
      if (key) triggers.push(key[1]);
    }
    break;
  }
  return triggers.length > 0 && !triggers.some((t) => PRIMARY_TRIGGERS.has(t));
}

export function parseWorkflowCommands(tree: string, files: string[]): CiCommand[] {
  const out: CiCommand[] = [];
  for (const file of files) {
    const path = join(tree, file);
    if (!exists(path)) continue;
    const lines = readText(path).split("\n");
    const scheduleOrDispatchOnly = isScheduleOrDispatchOnly(lines);
    lines.forEach((l, i) => {
      const m = l.match(RUN);
      if (!m) return;
      const keyCol = m[1].length + (m[2]?.length ?? 0);
      const withCol = !m[2] ? underWith(lines, i) : null;
      const actionInput = withCol !== null;
      const stepCol = withCol ?? keyCol;
      const dir = stepDir(lines, i, stepCol);
      if (dir === null) return;
      const exprs = new Set<string>();
      const env = stepEnv(lines, i, stepCol, exprs);
      const nonLinux = jobNonLinux(lines, i, stepCol);
      const ifExpr = stepCondition(lines, i, stepCol);
      const conditional = ifExpr !== null;
      const stepLine = i + 1;
      const job = jobName(lines, i, stepCol);
      let stepCwd: string | null = dir;
      for (const c of stepCommands(lines, i, keyCol, m[3])) {
        if (stepCwd === null) break;
        const { text: lineText, subshell } = unwrapSubshell(c.text);
        let cwd: string = stepCwd;
        for (const part of splitShellCommands(lineText)) {
          const cd = part.match(/^\(?\s*cd\s+(.+)$/);
          if (cd) {
            const target = unquote(cd[1].trim());
            const next: string | null = !target || target === "-" || target.startsWith("-") ? null : cleanDir(join(cwd, target));
            if (next === null) {
              if (!subshell) stepCwd = null;
              break;
            }
            cwd = next;
            if (!subshell) stepCwd = next;
            continue;
          }
          out.push({ file, line: c.line, stepLine, cwd, command: exprs.size ? dropExpressionArgs(part, exprs) : part, env, ...(nonLinux ? { nonLinux: true } : {}), ...(job ? { job } : {}), ...(conditional ? { conditional: true, ifExpr } : {}), ...(actionInput ? { actionInput: true } : {}), ...(scheduleOrDispatchOnly ? { scheduleOrDispatchOnly: true } : {}) });
        }
      }
    });
  }
  return out;
}

// Fallback reader for direct language-hook unit calls where ContractContext isn't passed.
export function readWorkflowCommands(tree: string): CiCommand[] {
  const wfDir = join(tree, ".github", "workflows");
  if (!exists(wfDir)) return [];
  const files = listFiles(wfDir).filter((f) => /\.ya?ml$/.test(f)).sort().map((f) => `.github/workflows/${f}`);
  return parseWorkflowCommands(tree, files);
}

// Linux-eligible CI commands for a component folder, ordered by workflow priority (primary CI/test
// workflows first) while preserving declaration order within each priority bucket.
export function ciForPath(ci: CiCommand[] | undefined, tree: string, path: string): CiCommand[] {
  const all = ci ?? readWorkflowCommands(tree);
  return all
    .map((c, index) => ({ c, index, rank: workflowRank(c.file) }))
    .filter(({ c }) => c.cwd === path && !c.nonLinux)
    .sort((a, b) => a.rank - b.rank || stepRank(a.c) - stepRank(b.c) || a.index - b.index)
    .map(({ c }) => c);
}

const MAKEFILES = ["GNUmakefile", "makefile", "Makefile"];

export function makefilePath(tree: string, path: string): string | null {
  for (const name of MAKEFILES) {
    const full = join(tree, path, name);
    if (exists(full)) return full;
  }
  return null;
}

interface MakeRule {
  deps: string[];
  recipe: string[];
}

function parseMakefileRules(text: string): Map<string, MakeRule> {
  const rules = new Map<string, MakeRule>();
  let current: MakeRule | null = null;
  for (const l of text.split("\n")) {
    const head = l.match(/^([\w.%/-]+(?:\s+[\w.%/-]+)*)\s*:(?!=)(.*)$/);
    if (head) {
      current = {
        deps: head[2].replace(/[|;].*$/, "").trim().split(/\s+/).filter(Boolean),
        recipe: head[2].includes(";") ? [head[2].split(";").slice(1).join(";")] : [],
      };
      for (const t of head[1].split(/\s+/)) if (!rules.has(t)) rules.set(t, current);
    } else if (current && l.startsWith("\t")) {
      current.recipe.push(l.trim().replace(/^[@+-]+/, ""));
    } else if (l.trim() && !l.startsWith("#")) {
      current = null;
    }
  }
  return rules;
}

function hasRule(rules: Map<string, MakeRule>, target: string): boolean {
  if (rules.has(target)) return true;
  for (const name of rules.keys()) {
    if (name.includes("%") && new RegExp(`^${name.split("%", 2).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`).test(target)) return true;
  }
  return false;
}

const MAKE_CALL = /(?:\$\(MAKE\)|\$\{MAKE\}|\bmake)\s+(?:-\S+\s+)*([\w./-]+)/g;

function targetRuns(rules: Map<string, MakeRule>, target: string, runnerRe: RegExp, seen = new Set<string>()): boolean {
  const rule = rules.get(target);
  if (!rule || seen.has(target)) return false;
  seen.add(target);
  if (rule.recipe.some((r) => runnerRe.test(r))) return true;
  const called = rule.recipe.flatMap((r) => [...r.matchAll(MAKE_CALL)].map((m) => m[1]));
  return [...rule.deps, ...called].some((t) => targetRuns(rules, t, runnerRe, seen));
}

// Recipe lines of a Makefile target (following prerequisite targets once), split on `&&` and `;`.
export function makefileTargetCommands(tree: string, path: string, target: string): string[] {
  const mf = makefilePath(tree, path);
  if (!mf) return [];
  const rules = parseMakefileRules(readText(mf));
  const seen = new Set<string>();
  const out: string[] = [];
  const visit = (t: string) => {
    if (seen.has(t)) return;
    seen.add(t);
    const rule = rules.get(t);
    if (!rule) return;
    for (const dep of rule.deps) visit(dep);
    for (const line of rule.recipe) {
      for (const part of line.split(/\s*(?:&&|;)\s*/).map((s) => s.trim()).filter(Boolean)) out.push(part);
    }
  };
  visit(target);
  return out;
}

const TEST_TARGET_NAME = /(^|[-_/:.])(test|tests|spec|specs|check|verify|unit|ci)([-_/:.]|$)/i;
const STRONG_TEST_NAME = /(^|[-_/:.])(test|tests|spec|specs|unit)([-_/:.]|$)/i;
const NON_TEST_TARGET = /(^|[-_/:.])(lint|fmt|format|style|clean|build|compile|install|restore|deps|docs|publish|release|deploy|docker|bench|setup|bootstrap|prepare|codegen|generate)([-_/:.]|$)/i;
const MAKE_CMD = /^make(?:\s+(?:-[CfIoW]\s+\S+|-j\d*|-[a-zA-Z]+|--[\w-]+(?:=\S+)?|[A-Za-z_]\w*=\S+))*(?:\s+([\w./-]+))?(?:\s|$)/;

export function isMakeTestInvocation(body: string): boolean {
  const m = body.match(MAKE_CMD);
  if (!m?.[1]) return false;
  return TEST_TARGET_NAME.test(m[1]) && (!NON_TEST_TARGET.test(m[1]) || STRONG_TEST_NAME.test(m[1]));
}

// Finds a runnable `make <target>` test command in CI for `path`, including the originating CI step
// so callers can rank Makefile test steps alongside direct test-runner invocations.
const OTHER_ECOSYSTEM_MAKE_RUNNER = /\b(?:yarn|npm|pnpm|bun|vitest|jest|mocha|playwright|cypress|cargo\s+test|go\s+test|dotnet\s+test|rspec|phpunit|mvn|gradle)\b/;

export function ciMakeTestHit(steps: CiCommand[], tree: string, path: string, runnerRe?: RegExp): { command: string; target: string; source: string; env: Record<string, string>; step: CiCommand; index: number } | null {
  const mf = makefilePath(tree, path);
  if (!mf) return null;
  const rules = parseMakefileRules(readText(mf));
  const defaultTarget = [...rules.keys()].find((k) => !k.startsWith(".") && !k.includes("%")) ?? null;
  const hits: { command: string; target: string; source: string; env: Record<string, string>; step: CiCommand; index: number; recipeMatch: boolean }[] = [];
  for (let index = 0; index < steps.length; index++) {
    const c = steps[index];
    if (workflowRank(c.file) >= 3) continue;
    if (!isRunnableCiCommand(c.command)) continue;
    const { body } = splitLeadingEnv(c.command);
    const m = body.match(MAKE_CMD);
    if (!m) continue;
    const target = m[1] ?? defaultTarget;
    if (!target || !hasRule(rules, target)) continue;
    const nameMatch = TEST_TARGET_NAME.test(target) && (!NON_TEST_TARGET.test(target) || STRONG_TEST_NAME.test(target));
    const recipeMatch = runnerRe ? targetRuns(rules, target, runnerRe) : false;
    if (!nameMatch && !recipeMatch) continue;
    // When searching for a specific ecosystem's runner (e.g. Python pytest/unittest), reject a
    // Makefile target whose recipe clearly runs another ecosystem (e.g. `make frontend-tests` -> yarn/vitest).
    if (runnerRe && !recipeMatch && targetRuns(rules, target, OTHER_ECOSYSTEM_MAKE_RUNNER)) continue;
    hits.push({ command: c.command.trim(), target, source: `${c.file}:${c.line}`, env: c.env, step: c, index, recipeMatch });
  }
  hits.sort((a, b) => Number(!a.recipeMatch) - Number(!b.recipeMatch) || workflowRank(a.step.file) - workflowRank(b.step.file) || stepRank(a.step) - stepRank(b.step) || a.index - b.index);
  return hits[0] ?? null;
}

// Finds a runnable `make <target>` test command in CI for `path`.
export function ciMakeTest(steps: CiCommand[], tree: string, path: string, runnerRe?: RegExp): { command: string; target: string; source: string; env: Record<string, string> } | null {
  const hit = ciMakeTestHit(steps, tree, path, runnerRe);
  return hit ? { command: hit.command, target: hit.target, source: hit.source, env: hit.env } : null;
}

function makefileHasTestRule(tree: string, path: string, runnerRe?: RegExp): boolean {
  const mf = makefilePath(tree, path);
  if (!mf) return false;
  const rules = parseMakefileRules(readText(mf));
  for (const target of rules.keys()) {
    if (target.startsWith(".")) continue;
    const nameMatch = TEST_TARGET_NAME.test(target) && (!NON_TEST_TARGET.test(target) || STRONG_TEST_NAME.test(target));
    const recipeMatch = runnerRe ? targetRuns(rules, target, runnerRe) : false;
    if (nameMatch || recipeMatch) return true;
  }
  return false;
}

const TASK_RUNNER_TEST = /^(?:make|just|task|mage|rake|cake|dotnet\s+cake|nuke|pwsh|powershell|(?:\.\/)?(?:build|test|run-tests?|ci)\.(?:sh|ps1|cmd|bat)|(?:ba)?sh\s+(?:\.\/)?[\w./-]*(?:build|test|ci)[\w./-]*\.sh)\b/i;

// Detects when CI specifies a task-runner test entry point (such as `make ...`, `just ...`,
// `./build.sh test`, `pwsh ...`) — even if it uses expressions or isn't runnable as-is — so
// a generic SDK fallback never seals false Level 0.
export function ciTaskRunnerTest(steps: CiCommand[], tree: string, path: string, runnerRe?: RegExp): { command: string; runnable: boolean; source: string; env: Record<string, string> } | null {
  const make = ciMakeTest(steps, tree, path, runnerRe);
  if (make) return { command: make.command, runnable: true, source: make.source, env: make.env };
  const hasMakeTests = makefileHasTestRule(tree, path, runnerRe);
  for (const c of steps) {
    if (workflowRank(c.file) >= 3) continue;
    const { body } = splitLeadingEnv(c.command);
    if (!TASK_RUNNER_TEST.test(body)) continue;
    const dynamicMake = /^make\b/.test(body) && !isRunnableCiCommand(c.command) && hasMakeTests;
    // Must look like a test invocation (or a dynamic `make` target on a Makefile with test targets).
    if (!dynamicMake && !/(^|[\s/:._-])(test|tests|spec|check|verify|unit|ci)([\s/:._=-]|$)/i.test(body)) continue;
    if (/\b(lint|format|fmt|style|clean|publish|release|deploy|docs|bench)\b/i.test(body) && !/\b(test|tests|spec|unit|verify)\b/i.test(body)) continue;
    const runnable = isRunnableCiCommand(c.command) && isLocalScriptPresent(body, tree, path);
    return { command: c.command.trim(), runnable, source: `${c.file}:${c.line}`, env: c.env };
  }
  return null;
}

function isLocalScriptPresent(body: string, tree: string, path: string): boolean {
  const direct = body.match(/^(\.\/[\w./-]+\.sh)(?:\s|$)/);
  if (direct) return exists(join(tree, path, direct[1].slice(2)));
  const viaSh = body.match(/^(?:ba)?sh\s+(?:\.\/)?([\w./-]+\.sh)(?:\s|$)/);
  if (viaSh) return exists(join(tree, path, viaSh[1]));
  if (/^make\b/.test(body)) return makefilePath(tree, path) !== null;
  // Other task runners (just, cake, nuke, pwsh, build.ps1) are usually not shipped in SDK base images.
  return false;
}
