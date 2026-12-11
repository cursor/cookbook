// The programs that run a repo's own code, by how a command line names them. The shell guard
// (guard.ts) refuses them on the host during an audit, and the eval grader
// (support/evals/lib/shell.ts) blames a run for them, so both read this one table. It imports
// nothing, so the guard hook still loads only itself, session.ts and this file.

// Words in front of a command that run the rest of the line as the command.
export const WRAPPERS = new Set(["time", "nohup", "command", "exec", "builtin", "nice", "sudo", "doas", "xargs", "stdbuf", "caffeinate"]);
// npm subcommands, with npm's own aliases and typos, that run a script or an install.
export const NPM_RUNS = new Set(["test", "t", "tst", "run", "run-script", "rum", "urn", "start", "stop", "restart", "ci", "clean-install", "install", "i", "in", "ins", "inst", "insta", "instal", "isnt", "isntal", "isntall", "add", "it", "cit", "install-test", "install-ci-test", "clean-install-test", "exec", "x", "rebuild", "rb", "explore", "pack", "publish"]);
// pnpm, Yarn and Bun run any other first word as a script, so these are the ones that don't.
export const PM_HARMLESS = new Set(["--version", "-v", "-V", "--help", "-h", "help", "info", "view", "why", "list", "ls", "config", "outdated", "audit", "store", "bin", "root", "licenses", "env"]);
// Deno subcommands that run code.
export const DENO_RUNS = new Set(["test", "run", "task", "bench", "compile", "install"]);
// Programs that run the repo's code whatever follows them.
export const RUNNERS = new Set(["npx", "pnpx", "bunx", "pytest", "py.test", "tox", "nox", "make", "gmake", "tsc", "vitest", "jest", "mocha", "ava", "tap", "playwright", "cypress", "eslint", "biome", "prettier", "ruff", "mypy", "pyright", "flake8", "black", "rspec", "phpunit", "rake", "gradle", "gradlew", "mvn", "mvnw", "turbo", "nx", "lerna", "tsx", "ts-node", "jasmine", "karma", "nodemon"]);
// Toolchains that run the repo's code only through one of BUILD_SUBS (and `uv pip`).
export const BUILD_TOOLS = new Set(["cargo", "go", "dotnet", "swift", "uv", "poetry", "pipenv", "pdm", "hatch", "rye", "composer", "bundle", "mix"]);
export const BUILD_SUBS = new Set(["test", "run", "build", "bench", "generate", "vet", "check", "exec", "task", "install", "sync", "compile"]);
export const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

// --- Structured test-runner output parsing (JUnit XML & JSON) ---

export type StructuredTestFormat =
  | "junit-xml"
  | "jest-json"
  | "vitest-json"
  | "pytest-json"
  | "go-test-json"
  | "cargo-test-json"
  | "node-test-json";

export type FailureKind = "assertion" | "load_error" | "other";

export interface StructuredTestCase {
  name: string;
  suite?: string;
  file?: string;
  outcome: "passed" | "failed" | "skipped" | "error";
  failureKind?: FailureKind;
  message?: string;
  durationMs?: number;
}

export interface StructuredTestSummary {
  format: StructuredTestFormat;
  total: number;
  passed: number;
  failed: number;
  errors: number;
  skipped: number;
  cases: StructuredTestCase[];
  hasAssertionFailure: boolean;
  hasLoadError: boolean;
}

const LOAD_ERROR_PATTERNS =
  /ERR_MODULE_NOT_FOUND|Cannot find module|Cannot find package|does not provide an export named|SyntaxError|ERR_REQUIRE_ESM|ImportError|ModuleNotFoundError|ERROR collecting|errors? during collection|build failed|compilation failed|cannot compile|could not compile|undefined:|not found in this scope|unresolved import|TS\d{4}:/i;

const ASSERTION_PATTERNS =
  /ERR_ASSERTION|AssertionError|ComparisonFailure|ExpectationError|AssertionFailed|assertion `[^`]+` failed|assertion failed|^E\s+assert\b|\bexpect\s*\(.*\)\.|Expected:[\s\S]*?Received:|assert_eq!|assert_ne!|panic:.*assert|not equal|toEqual|toBe|toMatch|toStrictEqual|toContain|toThrow|Equal\(/m;

export function classifyFailureText(text: string): FailureKind {
  if (!text) return "other";
  if (LOAD_ERROR_PATTERNS.test(text)) return "load_error";
  if (ASSERTION_PATTERNS.test(text)) return "assertion";
  return "other";
}

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

function xmlAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  for (const m of tag.matchAll(/([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    attrs[m[1]] = unescapeXml(m[2] ?? m[3] ?? "");
  }
  return attrs;
}

function summarizeCases(format: StructuredTestFormat, cases: StructuredTestCase[], extraLoadError = false): StructuredTestSummary {
  let passed = 0;
  let failed = 0;
  let errors = 0;
  let skipped = 0;
  let hasAssertionFailure = false;
  let hasLoadError = extraLoadError;
  for (const c of cases) {
    switch (c.outcome) {
      case "passed":
        passed++;
        break;
      case "failed":
        failed++;
        if (c.failureKind === "assertion") hasAssertionFailure = true;
        if (c.failureKind === "load_error") hasLoadError = true;
        break;
      case "error":
        errors++;
        if (c.failureKind === "load_error") hasLoadError = true;
        else if (c.failureKind === "assertion") hasAssertionFailure = true;
        break;
      case "skipped":
        skipped++;
        break;
      default: {
        const never: never = c.outcome;
        throw new Error(`unhandled test outcome: ${String(never)}`);
      }
    }
  }
  return {
    format,
    total: cases.length,
    passed,
    failed,
    errors,
    skipped,
    cases,
    hasAssertionFailure,
    hasLoadError,
  };
}

// Parses JUnit XML test reports (pytest --junitxml, vitest --reporter=junit, jest-junit,
// gotestsum --junitfile, cargo-nextest junit, etc.), including XML embedded in stdout.
export function parseJunitXml(output: string): StructuredTestSummary | null {
  const start = output.search(/<testsuites?\b/);
  if (start < 0) return null;
  const endTag = output.indexOf("</testsuites>", start);
  const singleEnd = output.lastIndexOf("</testsuite>");
  const end = endTag >= 0 ? endTag + "</testsuites>".length : singleEnd >= 0 ? singleEnd + "</testsuite>".length : output.length;
  const xml = output.slice(start, end);
  if (!/<testsuites?\b/.test(xml)) return null;

  const cases: StructuredTestCase[] = [];
  const suiteStack: string[] = [];
  let parsedAnyCase = false;

  // Walk testsuite open/close tags and testcase elements in document order.
  const tokenRe = /<testsuite\b([^>]*)>|<\/testsuite>|<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g;
  for (const m of xml.matchAll(tokenRe)) {
    const full = m[0];
    if (full === "</testsuite>") {
      suiteStack.pop();
      continue;
    }
    if (full.startsWith("<testsuite")) {
      const attrs = xmlAttrs(m[1] ?? "");
      suiteStack.push(attrs.name ?? "");
      continue;
    }
    parsedAnyCase = true;
    const attrs = xmlAttrs(m[2] ?? "");
    const body = m[3] ?? "";
    const name = attrs.name ?? "unnamed";
    const suite = attrs.classname || suiteStack[suiteStack.length - 1] || undefined;
    const file = attrs.file || undefined;
    const timeSec = attrs.time !== undefined ? Number(attrs.time) : NaN;
    const durationMs = Number.isFinite(timeSec) ? Math.round(timeSec * 1000) : undefined;

    const failureMatch = body.match(/<failure\b([^>]*?)(?:\/>|>([\s\S]*?)<\/failure>)/);
    const errorMatch = body.match(/<error\b([^>]*?)(?:\/>|>([\s\S]*?)<\/error>)/);
    const skippedMatch = body.match(/<skipped\b([^>]*?)(?:\/>|>([\s\S]*?)<\/skipped>)/);

    if (failureMatch) {
      const fAttrs = xmlAttrs(failureMatch[1] ?? "");
      const fText = `${fAttrs.type ?? ""} ${fAttrs.message ?? ""} ${unescapeXml(failureMatch[2] ?? "")}`.trim();
      const fk = classifyFailureText(fText);
      cases.push({
        name,
        ...(suite ? { suite } : {}),
        ...(file ? { file } : {}),
        outcome: "failed",
        // In JUnit XML, <failure> (vs <error>) specifically denotes an assertion failure unless it's a load error.
        failureKind: fk === "load_error" ? "load_error" : "assertion",
        message: (fAttrs.message || unescapeXml(failureMatch[2] ?? "").trim()).slice(0, 400),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
    } else if (errorMatch) {
      const eAttrs = xmlAttrs(errorMatch[1] ?? "");
      const eText = `${eAttrs.type ?? ""} ${eAttrs.message ?? ""} ${unescapeXml(errorMatch[2] ?? "")}`.trim();
      cases.push({
        name,
        ...(suite ? { suite } : {}),
        ...(file ? { file } : {}),
        outcome: "error",
        failureKind: classifyFailureText(eText),
        message: (eAttrs.message || unescapeXml(errorMatch[2] ?? "").trim()).slice(0, 400),
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
    } else if (skippedMatch) {
      cases.push({
        name,
        ...(suite ? { suite } : {}),
        ...(file ? { file } : {}),
        outcome: "skipped",
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
    } else {
      cases.push({
        name,
        ...(suite ? { suite } : {}),
        ...(file ? { file } : {}),
        outcome: "passed",
        ...(durationMs !== undefined ? { durationMs } : {}),
      });
    }
  }

  if (parsedAnyCase) return summarizeCases("junit-xml", cases);

  // Empty or aggregate-only <testsuite tests="..." failures="..." errors="..." skipped="..."/>
  const suiteMatches = [...xml.matchAll(/<testsuite\b([^>]*)\/?>/g)];
  if (!suiteMatches.length) return null;
  let total = 0;
  let failed = 0;
  let errors = 0;
  let skipped = 0;
  for (const sm of suiteMatches) {
    const a = xmlAttrs(sm[1] ?? "");
    if (a.tests === undefined) continue;
    total += Number(a.tests) || 0;
    failed += Number(a.failures) || 0;
    errors += Number(a.errors) || 0;
    skipped += Number(a.skipped ?? a.disabled) || 0;
  }
  const passed = Math.max(0, total - failed - errors - skipped);
  return {
    format: "junit-xml",
    total,
    passed,
    failed,
    errors,
    skipped,
    cases: [],
    hasAssertionFailure: failed > 0,
    hasLoadError: false,
  };
}

function tryParseJsonObject(output: string): Record<string, unknown> | null {
  const trimmed = output.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // Fall through to scan for an embedded top-level JSON object.
  }
  const first = trimmed.indexOf("{");
  const last = trimmed.lastIndexOf("}");
  if (first >= 0 && last > first) {
    try {
      const parsed: unknown = JSON.parse(trimmed.slice(first, last + 1));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
  }
  return null;
}

function parseJestOrVitestJson(obj: Record<string, unknown>): StructuredTestSummary | null {
  if (!Array.isArray(obj.testResults) || typeof obj.numTotalTests !== "number") return null;
  const isVitest = "snapshot" in obj && typeof obj.startTime === "number" && !("numRuntimeErrorTestSuites" in obj);
  const format: StructuredTestFormat = isVitest ? "vitest-json" : "jest-json";
  const cases: StructuredTestCase[] = [];
  let extraLoadError = false;

  for (const rawSuite of obj.testResults as unknown[]) {
    if (!rawSuite || typeof rawSuite !== "object") continue;
    const suite = rawSuite as Record<string, unknown>;
    const file = typeof suite.name === "string" ? suite.name : undefined;
    const assertions = Array.isArray(suite.assertionResults) ? (suite.assertionResults as Record<string, unknown>[]) : [];
    const suiteMsg = typeof suite.message === "string" ? suite.message : "";
    if (assertions.length === 0 && suite.status === "failed") {
      const fk = classifyFailureText(suiteMsg);
      if (fk === "load_error") extraLoadError = true;
      cases.push({
        name: file ?? "suite",
        ...(file ? { file } : {}),
        outcome: fk === "load_error" ? "error" : "failed",
        failureKind: fk === "other" && suiteMsg ? "load_error" : fk,
        message: suiteMsg.slice(0, 400),
      });
      continue;
    }
    for (const a of assertions) {
      const name = (typeof a.fullName === "string" && a.fullName) || (typeof a.title === "string" && a.title) || "unnamed";
      const st = typeof a.status === "string" ? a.status : "";
      const msgs = Array.isArray(a.failureMessages) ? a.failureMessages.map(String).join("\n") : "";
      const durationMs = typeof a.duration === "number" ? Math.round(a.duration) : undefined;
      if (st === "passed") {
        cases.push({ name, ...(file ? { file } : {}), outcome: "passed", ...(durationMs !== undefined ? { durationMs } : {}) });
      } else if (st === "failed") {
        const fk = classifyFailureText(msgs);
        cases.push({
          name,
          ...(file ? { file } : {}),
          outcome: "failed",
          failureKind: fk === "load_error" ? "load_error" : "assertion",
          message: msgs.slice(0, 400),
          ...(durationMs !== undefined ? { durationMs } : {}),
        });
      } else {
        cases.push({ name, ...(file ? { file } : {}), outcome: "skipped", ...(durationMs !== undefined ? { durationMs } : {}) });
      }
    }
  }
  return summarizeCases(format, cases, extraLoadError);
}

function parsePytestJson(obj: Record<string, unknown>): StructuredTestSummary | null {
  if (!Array.isArray(obj.tests) && !Array.isArray(obj.collectors)) return null;
  if (!("summary" in obj) && !("created" in obj) && !("root" in obj)) return null;
  const cases: StructuredTestCase[] = [];
  let extraLoadError = false;

  if (Array.isArray(obj.collectors)) {
    for (const rawCol of obj.collectors as unknown[]) {
      if (!rawCol || typeof rawCol !== "object") continue;
      const col = rawCol as Record<string, unknown>;
      if (col.outcome === "failed") {
        extraLoadError = true;
        const msg = typeof col.longrepr === "string" ? col.longrepr : "";
        cases.push({
          name: typeof col.nodeid === "string" ? col.nodeid : "collector",
          outcome: "error",
          failureKind: "load_error",
          message: msg.slice(0, 400),
        });
      }
    }
  }

  if (Array.isArray(obj.tests)) {
    for (const rawTest of obj.tests as unknown[]) {
      if (!rawTest || typeof rawTest !== "object") continue;
      const t = rawTest as Record<string, unknown>;
      const nodeid = typeof t.nodeid === "string" ? t.nodeid : "unnamed";
      const file = nodeid.includes("::") ? nodeid.split("::")[0] : undefined;
      const out = typeof t.outcome === "string" ? t.outcome : "";
      const call = t.call && typeof t.call === "object" ? (t.call as Record<string, unknown>) : null;
      const setup = t.setup && typeof t.setup === "object" ? (t.setup as Record<string, unknown>) : null;
      const longrepr =
        (typeof call?.longrepr === "string" ? call.longrepr : "") ||
        (typeof setup?.longrepr === "string" ? setup.longrepr : "");
      const dur = typeof call?.duration === "number" ? Math.round(call.duration * 1000) : undefined;

      if (out === "passed") {
        cases.push({ name: nodeid, ...(file ? { file } : {}), outcome: "passed", ...(dur !== undefined ? { durationMs: dur } : {}) });
      } else if (out === "failed") {
        const fk = classifyFailureText(longrepr);
        cases.push({
          name: nodeid,
          ...(file ? { file } : {}),
          outcome: "failed",
          failureKind: fk === "load_error" ? "load_error" : fk === "other" && !longrepr ? "assertion" : fk,
          message: longrepr.slice(0, 400),
          ...(dur !== undefined ? { durationMs: dur } : {}),
        });
      } else if (out === "error") {
        const fk = classifyFailureText(longrepr);
        cases.push({
          name: nodeid,
          ...(file ? { file } : {}),
          outcome: "error",
          failureKind: fk,
          message: longrepr.slice(0, 400),
          ...(dur !== undefined ? { durationMs: dur } : {}),
        });
      } else {
        cases.push({ name: nodeid, ...(file ? { file } : {}), outcome: "skipped", ...(dur !== undefined ? { durationMs: dur } : {}) });
      }
    }
  }

  return summarizeCases("pytest-json", cases, extraLoadError);
}

function parseNdjsonEvents(output: string): StructuredTestSummary | null {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.startsWith("{") && l.endsWith("}"));
  if (!lines.length) return null;

  const events: Record<string, unknown>[] = [];
  for (const line of lines) {
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) events.push(parsed as Record<string, unknown>);
    } catch {
      // Ignore non-JSON lines mixed into stdout.
    }
  }
  if (!events.length) return null;

  // Go `go test -json` events: { Action, Package, Test?, Output?, Elapsed? }
  const goEvents = events.filter((e) => typeof e.Action === "string" && (typeof e.Package === "string" || typeof e.ImportPath === "string"));
  if (goEvents.length > 0) {
    const outputByTest = new Map<string, string[]>();
    const cases: StructuredTestCase[] = [];
    let extraLoadError = false;
    for (const e of goEvents) {
      const action = String(e.Action);
      const pkg = typeof e.Package === "string" ? e.Package : String(e.ImportPath ?? "");
      const testName = typeof e.Test === "string" ? e.Test : "";
      const key = `${pkg}::${testName}`;
      if (action === "build-fail" || action === "build-output") {
        const out = typeof e.Output === "string" ? e.Output : "";
        if (action === "build-fail") {
          extraLoadError = true;
          cases.push({ name: pkg || "build", suite: pkg, outcome: "error", failureKind: "load_error", message: out.slice(0, 400) });
        } else if (out) {
          const list = outputByTest.get(key) ?? [];
          list.push(out);
          outputByTest.set(key, list);
        }
        continue;
      }
      if (action === "output" && typeof e.Output === "string") {
        const list = outputByTest.get(key) ?? [];
        list.push(e.Output);
        outputByTest.set(key, list);
        continue;
      }
      if (!testName) continue;
      const elapsedMs = typeof e.Elapsed === "number" ? Math.round(e.Elapsed * 1000) : undefined;
      if (action === "pass") {
        cases.push({ name: testName, suite: pkg, outcome: "passed", ...(elapsedMs !== undefined ? { durationMs: elapsedMs } : {}) });
      } else if (action === "fail") {
        const text = (outputByTest.get(key) ?? []).join("");
        const fk = classifyFailureText(text);
        const isPanic = /\bpanic:/i.test(text) && fk !== "assertion";
        cases.push({
          name: testName,
          suite: pkg,
          outcome: "failed",
          failureKind: fk === "load_error" ? "load_error" : isPanic ? "other" : "assertion",
          message: text.trim().slice(0, 400),
          ...(elapsedMs !== undefined ? { durationMs: elapsedMs } : {}),
        });
      } else if (action === "skip") {
        cases.push({ name: testName, suite: pkg, outcome: "skipped", ...(elapsedMs !== undefined ? { durationMs: elapsedMs } : {}) });
      }
    }
    if (cases.length > 0 || extraLoadError) return summarizeCases("go-test-json", cases, extraLoadError);
  }

  // Cargo libtest JSON events: { type: "test", event: "ok"|"failed"|"ignored", name, stdout? }
  const cargoEvents = events.filter((e) => e.type === "test" && typeof e.event === "string" && typeof e.name === "string");
  if (cargoEvents.length > 0) {
    const cases: StructuredTestCase[] = [];
    for (const e of cargoEvents) {
      const ev = String(e.event);
      if (ev === "started") continue;
      const name = String(e.name);
      const stdout = typeof e.stdout === "string" ? e.stdout : "";
      const execTime = typeof e.exec_time === "number" ? Math.round(e.exec_time * 1000) : undefined;
      if (ev === "ok") {
        cases.push({ name, outcome: "passed", ...(execTime !== undefined ? { durationMs: execTime } : {}) });
      } else if (ev === "failed") {
        const fk = classifyFailureText(stdout);
        cases.push({
          name,
          outcome: "failed",
          failureKind: fk === "load_error" ? "load_error" : fk === "other" && /panicked at/i.test(stdout) && !/assert/i.test(stdout) ? "other" : "assertion",
          message: stdout.trim().slice(0, 400),
          ...(execTime !== undefined ? { durationMs: execTime } : {}),
        });
      } else if (ev === "ignored") {
        cases.push({ name, outcome: "skipped", ...(execTime !== undefined ? { durationMs: execTime } : {}) });
      }
    }
    if (cases.length > 0) return summarizeCases("cargo-test-json", cases);
  }

  // Node test runner JSON events: { type: "test:pass"|"test:fail", data: { name, details? } }
  const nodeEvents = events.filter((e) => (e.type === "test:pass" || e.type === "test:fail") && e.data && typeof e.data === "object");
  if (nodeEvents.length > 0) {
    const cases: StructuredTestCase[] = [];
    for (const e of nodeEvents) {
      const d = e.data as Record<string, unknown>;
      const name = typeof d.name === "string" ? d.name : "unnamed";
      const file = typeof d.file === "string" ? d.file : undefined;
      const details = d.details && typeof d.details === "object" ? (d.details as Record<string, unknown>) : null;
      const dur = typeof details?.duration_ms === "number" ? Math.round(details.duration_ms) : undefined;
      if (d.skip) {
        cases.push({ name, ...(file ? { file } : {}), outcome: "skipped", ...(dur !== undefined ? { durationMs: dur } : {}) });
      } else if (e.type === "test:pass") {
        cases.push({ name, ...(file ? { file } : {}), outcome: "passed", ...(dur !== undefined ? { durationMs: dur } : {}) });
      } else {
        const err = details?.error && typeof details.error === "object" ? JSON.stringify(details.error) : String(details?.error ?? "");
        cases.push({
          name,
          ...(file ? { file } : {}),
          outcome: "failed",
          failureKind: classifyFailureText(err),
          message: err.slice(0, 400),
          ...(dur !== undefined ? { durationMs: dur } : {}),
        });
      }
    }
    if (cases.length > 0) return summarizeCases("node-test-json", cases);
  }

  return null;
}

export function parseJsonTestOutput(output: string): StructuredTestSummary | null {
  const obj = tryParseJsonObject(output);
  if (obj) {
    const jv = parseJestOrVitestJson(obj);
    if (jv) return jv;
    const py = parsePytestJson(obj);
    if (py) return py;
  }
  return parseNdjsonEvents(output);
}

// Parses structured JUnit XML or JSON runner output from pytest, node --test, vitest, jest,
// go test -json, and cargo test JSON. Returns null when output is plain unstructured text.
export function parseStructuredTestOutput(output: string): StructuredTestSummary | null {
  if (!output) return null;
  if (output.includes("<testsuite")) {
    const xml = parseJunitXml(output);
    if (xml) return xml;
  }
  return parseJsonTestOutput(output);
}

// --- Multi-runner test narrowing (pytest, node --test, vitest, jest, go test, cargo test) ---

export type SupportedTestRunner = "pytest" | "node-test" | "vitest" | "jest" | "go" | "cargo";

export interface NarrowedRunnerCommand {
  runner: SupportedTestRunner;
  command: string;
  targets: string[];
}

export interface NarrowRunnerOptions {
  // package.json scripts map for unwrapping `npm test`, `npm run <name>`, `pnpm`, `yarn`, `bun`.
  scripts?: Record<string, string>;
  // Resolves a Cargo crate name for a repo-relative Rust file when workspace-scoped.
  crateForFile?: (file: string) => string | null;
}

const UNSAFE_SHELL_META = /[|&;<>()$`"'\\]/;
const UNSAFE_SHELL_CHARS = /[|&;<>()$`"'\\*?]/;
const SAFE_REL_PATH = /^[\w./@+-]+$/;
const SAFE_PATH_GLOB = /^[\w./@+*?-]+$/;

const PYTEST_VALUE_FLAGS = new Set(["-k", "-m", "-c", "-p", "-n", "-o", "-W", "-r", "--rootdir", "--config-file", "--deselect", "--ignore", "--ignore-glob", "--junitxml", "--cov", "--cov-report", "--import-mode", "--maxfail", "--tb", "--dist", "--json-report-file"]);
const NODE_TEST_VALUE_FLAGS = new Set(["--test-reporter", "--test-reporter-destination", "--test-name-pattern", "--test-concurrency", "--import", "--require", "-r", "--loader", "--experimental-loader", "--conditions", "-C"]);
const VITEST_VALUE_FLAGS = new Set(["-c", "--config", "-r", "--root", "-t", "--testNamePattern", "--reporter", "--outputFile", "--environment", "--pool", "--maxThreads", "--minThreads", "--maxConcurrency", "--project", "--dir", "--mode"]);
const JEST_VALUE_FLAGS = new Set(["-c", "--config", "-t", "--testNamePattern", "--testPathPattern", "--testPathIgnorePatterns", "--reporters", "--outputFile", "--maxWorkers", "-w", "--env", "--selectProjects", "--projects", "--rootDir"]);
const GO_TEST_VALUE_FLAGS = new Set(["-run", "-skip", "-bench", "-timeout", "-count", "-parallel", "-tags", "-mod", "-cpu", "-coverprofile", "-covermode", "-coverpkg", "-o", "-ldflags", "-gcflags", "-exec"]);
const CARGO_TEST_VALUE_FLAGS = new Set(["-p", "--package", "--exclude", "--bin", "--bins", "--example", "--examples", "--test", "--bench", "--manifest-path", "--target", "--target-dir", "--features", "--profile", "-j", "--jobs", "--color", "--message-format"]);

function normSlash(p: string): string {
  const clean = p.replace(/\\/g, "/").replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  return clean || ".";
}

function toRelativeTarget(cwd: string, file: string): string | null {
  const base = normSlash(cwd);
  const f = normSlash(file);
  if (f.split("/").includes("..")) return null;
  const rel = base === "." ? f : f.startsWith(`${base}/`) ? f.slice(base.length + 1) : null;
  if (!rel || !SAFE_REL_PATH.test(rel)) return null;
  return rel;
}

function dirOf(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? "." : path.slice(0, idx) || ".";
}

function baseName(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx < 0 ? path : path.slice(idx + 1);
}

function unwrapPackageScript(command: string, scripts?: Record<string, string>): { pm: "npm" | "pnpm" | "yarn" | "bun"; name: string; script: string } | null {
  if (!scripts) return null;
  const trimmed = command.trim();
  const npmMatch = trimmed.match(/^(?:corepack\s+)?npm\s+(?:test|t|run\s+([\w:.-]+)|run-script\s+([\w:.-]+))$/);
  if (npmMatch) {
    const name = npmMatch[1] ?? npmMatch[2] ?? "test";
    const script = scripts[name];
    return script ? { pm: "npm", name, script: script.trim() } : null;
  }
  const otherMatch = trimmed.match(/^(?:corepack\s+)?(pnpm|yarn|bun)\s+(?:run\s+)?([\w:.-]+)$/);
  if (otherMatch) {
    const pm = otherMatch[1] as "pnpm" | "yarn" | "bun";
    const name = otherMatch[2];
    const script = scripts[name];
    return script ? { pm, name, script: script.trim() } : null;
  }
  return null;
}

function findDirectRunner(words: string[]): { runner: SupportedTestRunner; index: number } | null {
  if (!words.length) return null;
  const first = baseName(words[0]);
  if (first === "go" && words[1] === "test") return { runner: "go", index: 1 };
  if (first === "cargo" && words[1] === "test") return { runner: "cargo", index: 1 };
  if (/^node(js)?$/.test(first) && words.includes("--test")) return { runner: "node-test", index: 0 };

  for (let i = 0; i < words.length; i++) {
    const b = baseName(words[i]);
    if (b === "pytest" || b === "py.test") return { runner: "pytest", index: i };
    if (/^python(\d+(\.\d+)*)?$/.test(b) && words[i + 1] === "-m" && words[i + 2] === "pytest") {
      return { runner: "pytest", index: i + 2 };
    }
    if (b === "vitest") return { runner: "vitest", index: i };
    if (b === "jest") return { runner: "jest", index: i };
  }
  return null;
}

function hasPositionalArgs(words: string[], startIndex: number, valueFlags: Set<string>, allowedBare: Set<string> = new Set()): boolean {
  for (let i = startIndex + 1; i < words.length; i++) {
    const w = words[i];
    if (allowedBare.has(w)) continue;
    if (w.startsWith("-")) {
      if (!w.includes("=") && valueFlags.has(w)) i++;
      continue;
    }
    return true;
  }
  return false;
}

function stripSafeNodeTestGlobs(words: string[]): string[] | null {
  const kept: string[] = [words[0]];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w === "--test" || w.startsWith("-")) {
      if (/[*?]/.test(w)) return null;
      kept.push(w);
      if (!w.includes("=") && NODE_TEST_VALUE_FLAGS.has(w) && i + 1 < words.length) {
        const val = words[++i];
        if (/[*?]/.test(val)) return null;
        kept.push(val);
      }
      continue;
    }
    if (SAFE_PATH_GLOB.test(w) && !w.split("/").includes("..")) continue;
    return null;
  }
  return kept;
}

export function detectTestRunner(command: string, scripts?: Record<string, string>): SupportedTestRunner | null {
  const trimmed = command.trim();
  if (!trimmed || UNSAFE_SHELL_META.test(trimmed)) return null;
  const unwrapped = unwrapPackageScript(trimmed, scripts);
  const target = unwrapped ? unwrapped.script : trimmed;
  if (UNSAFE_SHELL_META.test(target)) return null;
  const words = target.split(/\s+/).filter(Boolean);
  const found = findDirectRunner(words);
  if (!found) return null;
  if (found.runner === "node-test") {
    return stripSafeNodeTestGlobs(words) ? "node-test" : null;
  }
  if (UNSAFE_SHELL_CHARS.test(target)) return null;
  return found.runner;
}

function narrowDirect(command: string, cwd: string, tests: string[], opts: NarrowRunnerOptions): NarrowedRunnerCommand | null {
  const trimmed = command.trim();
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (!words.length || words.some((w) => UNSAFE_SHELL_META.test(w))) return null;
  const found = findDirectRunner(words);
  if (!found) return null;
  if (found.runner !== "node-test" && words.some((w) => UNSAFE_SHELL_CHARS.test(w))) return null;

  const relTests: string[] = [];
  for (const t of tests) {
    const rel = toRelativeTarget(cwd, t);
    if (!rel) return null;
    relTests.push(rel);
  }

  switch (found.runner) {
    case "pytest": {
      if (hasPositionalArgs(words, found.index, PYTEST_VALUE_FLAGS)) return null;
      return {
        runner: "pytest",
        command: relTests.length ? `${trimmed} ${relTests.join(" ")}` : trimmed,
        targets: relTests,
      };
    }
    case "node-test": {
      const kept = stripSafeNodeTestGlobs(words);
      if (!kept) return null;
      const base = kept.join(" ");
      return {
        runner: "node-test",
        command: relTests.length ? `${base} ${relTests.join(" ")}` : trimmed,
        targets: relTests,
      };
    }
    case "vitest": {
      const hasRunSub = words.slice(found.index + 1).includes("run");
      if (hasPositionalArgs(words, found.index, VITEST_VALUE_FLAGS, new Set(["run"]))) return null;
      const prefix = hasRunSub ? trimmed : `${trimmed} run`;
      return {
        runner: "vitest",
        command: relTests.length ? `${prefix} ${relTests.join(" ")}` : prefix,
        targets: relTests,
      };
    }
    case "jest": {
      if (hasPositionalArgs(words, found.index, JEST_VALUE_FLAGS)) return null;
      if (!relTests.length) return { runner: "jest", command: trimmed, targets: [] };
      const hasFlag = words.includes("--runTestsByPath");
      const suffix = hasFlag ? relTests.join(" ") : `--runTestsByPath ${relTests.join(" ")}`;
      return {
        runner: "jest",
        command: `${trimmed} ${suffix}`,
        targets: relTests,
      };
    }
    case "go": {
      // Preserve flags after `go test`, strip existing package selectors (`./...`, `./pkg/...`).
      const kept: string[] = ["go", "test"];
      for (let i = found.index + 1; i < words.length; i++) {
        const w = words[i];
        if (w.startsWith("-")) {
          kept.push(w);
          if (!w.includes("=") && GO_TEST_VALUE_FLAGS.has(w) && i + 1 < words.length) kept.push(words[++i]);
        }
      }
      if (!relTests.length) return { runner: "go", command: trimmed, targets: [] };
      const pkgs = [...new Set(relTests.map((t) => {
        const d = dirOf(t);
        return d === "." ? "." : `./${d}`;
      }))].sort();
      return {
        runner: "go",
        command: `${kept.join(" ")} ${pkgs.join(" ")}`,
        targets: pkgs,
      };
    }
    case "cargo": {
      // Preserve cargo flags before `--` and reject unsafe trailing filter chains.
      const sepIdx = words.indexOf("--");
      const cargoPart = sepIdx >= 0 ? words.slice(0, sepIdx) : words;
      if (hasPositionalArgs(cargoPart, found.index, CARGO_TEST_VALUE_FLAGS)) return null;
      if (!relTests.length) return { runner: "cargo", command: trimmed, targets: [] };

      const extraArgs: string[] = [];
      const hasPackageFlag = cargoPart.some((w) => w === "-p" || w === "--package" || w.startsWith("--package="));
      const hasExcludeFlag = cargoPart.some((w) => w === "--exclude" || w.startsWith("--exclude="));
      const crates =
        !hasPackageFlag && !hasExcludeFlag && opts.crateForFile
          ? [...new Set(tests.map((t) => opts.crateForFile!(t)).filter((c): c is string => Boolean(c && SAFE_REL_PATH.test(c))))].sort()
          : [];
      for (const c of crates) extraArgs.push("-p", c);
      const basePart = crates.length > 0 ? cargoPart.filter((w) => w !== "--workspace" && w !== "--all") : cargoPart;

      const integrationTargets: string[] = [];
      const unitFilters: string[] = [];
      for (const rel of relTests) {
        const intMatch = rel.match(/(?:^|\/)tests\/([^/]+)\.rs$/);
        if (intMatch) {
          integrationTargets.push(intMatch[1]);
        } else if (rel.endsWith(".rs")) {
          const stem = baseName(rel).replace(/\.rs$/, "");
          if (stem && stem !== "lib" && stem !== "main" && stem !== "mod") unitFilters.push(stem);
        }
      }
      const uniqueInt = [...new Set(integrationTargets)].sort();
      const uniqueUnit = [...new Set(unitFilters)].sort();
      const targets: string[] = [];
      for (const t of uniqueInt) {
        extraArgs.push("--test", t);
        targets.push(`--test:${t}`);
      }
      if (uniqueUnit.length > 0 && uniqueInt.length === 0) {
        extraArgs.push("--lib", ...uniqueUnit);
        targets.push(...uniqueUnit);
      }
      if (!extraArgs.length) return { runner: "cargo", command: trimmed, targets: relTests };
      const base = basePart.join(" ");
      return {
        runner: "cargo",
        command: `${base} ${extraArgs.join(" ")}`,
        targets: targets.length ? targets : relTests,
      };
    }
    default: {
      const never: never = found.runner;
      throw new Error(`unhandled test runner: ${String(never)}`);
    }
  }
}

// Narrows a test command across pytest, node --test, vitest, jest, go test, and cargo test.
// When `tests` is empty, acts as a capability check returning the runner and base command if supported.
export function narrowRunnerCommand(
  command: string,
  cwd: string,
  tests: string[],
  opts: NarrowRunnerOptions = {},
): NarrowedRunnerCommand | null {
  const unwrapped = unwrapPackageScript(command, opts.scripts);
  if (unwrapped) {
    const scoped = narrowDirect(unwrapped.script, cwd, tests, opts);
    if (!scoped) return null;
    const unwrappedWords = unwrapped.script.split(/\s+/).filter(Boolean);
    const needsGlobUnwrap =
      scoped.runner === "node-test" &&
      (stripSafeNodeTestGlobs(unwrappedWords)?.length ?? 0) !== unwrappedWords.length;
    if (!scoped.command.startsWith(unwrapped.script) || needsGlobUnwrap) {
      // Replacing the package script with a direct runner invocation skips npm lifecycle hooks
      // (`pre`/`post`, such as `pretest: tsc`). Refuse to unwrap when either hook is defined.
      if (opts.scripts?.[`pre${unwrapped.name}`] || opts.scripts?.[`post${unwrapped.name}`]) return null;
      if (!scoped.command.startsWith(unwrapped.script)) return scoped;
    }
    const trimmed = command.trim();
    const suffix = scoped.command.slice(unwrapped.script.length).trim();
    if (!suffix) return { runner: scoped.runner, command: trimmed, targets: scoped.targets };
    const sep = unwrapped.pm === "npm" ? " -- " : " ";
    return {
      runner: scoped.runner,
      command: `${trimmed}${sep}${suffix}`,
      targets: scoped.targets,
    };
  }
  return narrowDirect(command, cwd, tests, opts);
}

