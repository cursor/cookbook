import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from "node:path";
import { readText, shellQuote } from "../util.ts";

// Ways to find the source a test covers when tests don't import files by relative path, as Go,
// Rust, Java, Kotlin, C#, PHP and Ruby tests don't. A language's `mutation.covered` combines them.
// Every path is relative to the tree, and every result is sorted, so the same code gives the same
// faults on every machine.

const stem = (f: string) => basename(f).replace(/\.[^.]+$/, "");

// Sources in the folder of any test: a Go test sits in the package it tests.
export function sameFolder(tests: string[], files: string[], isSource: (f: string) => boolean): string[] {
  const dirs = new Set(tests.map((t) => dirname(t)));
  return files.filter((f) => isSource(f) && dirs.has(dirname(f))).sort();
}

// The affixes test files add to the name of what they test: FooTest, FooTests, FooSpec, FooIT,
// foo_test, foo_spec, test_foo.
export const TEST_AFFIXES: RegExp[] = [/Tests?$/, /Spec$/, /IT$/, /_test$/, /_spec$/, /^test_/];

// The folder a test or source file sits in, with the layout's test and source roots taken out, so a
// test and the code it tests give the same key: src/test/java/a/b and src/main/java/a/b give a/b,
// tests/Unit/Http and src/Http give Http, tests/Shop.Tests/Orders and src/Shop/Orders give
// Shop/Orders, spec/models and app/models give models.
const ROOT_SEGMENTS = new Set(["src", "lib", "app", "test", "tests", "spec", "specs", "unit", "integration", "functional", "feature", "features"]);

export function mirroredFolder(path: string): string {
  const dir = dirname(path) === "." ? "" : dirname(path);
  const parts = dir.split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    // Maven and Gradle source sets: src/<set>/<language>/...
    if (parts[i] === "src" && /^(main|test|it|integrationTest|testFixtures)$/.test(parts[i + 1] ?? "") && /^(java|kotlin|scala|groovy)$/.test(parts[i + 2] ?? "")) {
      i += 2;
      continue;
    }
    if (ROOT_SEGMENTS.has(parts[i].toLowerCase())) continue;
    const project = parts[i].replace(/\.(Unit|Integration|Functional|Acceptance)?Tests?$/, "");
    if (project) out.push(project);
  }
  return out.join("/");
}

// Sources named after a test, wherever they are: OrderTest.java covers Order.java, cart_spec.rb
// covers cart.rb. When no test names a source, as when tests are named by feature
// (IntegrationTests.cs, jwt_spec.rb for lib/jwt/encode.rb), each test covers instead the sources in
// a folder its name names, else those in its mirrored folder (mirroredFolder), else those under
// it. The fallback applies only then, so a component whose tests name their sources keeps exactly
// those targets.
export function namedAfter(tests: string[], files: string[], isSource: (f: string) => boolean, affixes: RegExp[] = TEST_AFFIXES): string[] {
  const sources = files.filter(isSource);
  const bareNames = (t: string) => {
    const s = stem(t);
    return affixes.map((a) => s.replace(a, "")).filter((b) => b && b !== s).map((b) => b.toLowerCase());
  };
  const named = sources.filter((f) => tests.some((t) => bareNames(t).includes(stem(f).toLowerCase())));
  if (named.length || tests.length === 0) return named.sort();
  const out = new Set<string>();
  for (const t of tests) {
    const bare = bareNames(t);
    const inFolder = sources.filter((f) => dirname(f).split("/").some((d) => bare.includes(d.toLowerCase())));
    const key = mirroredFolder(t);
    const same = sources.filter((f) => mirroredFolder(f) === key);
    const under = same.length || !key ? same : sources.filter((f) => mirroredFolder(f).startsWith(`${key}/`));
    for (const f of inFolder.length ? inFolder : under) out.add(f);
  }
  return [...out].sort();
}

// Sources that hold their own tests, such as a Rust file with a #[cfg(test)] module.
export function withInlineTests(tree: string, files: string[], isSource: (f: string) => boolean, marker: RegExp): string[] {
  return files.filter((f) => isSource(f) && marker.test(readText(join(tree, f)))).sort();
}

// The files under a component's folder, excluding any files inside discovered child components.
export function inComponent(files: string[], path: string, excludeDirs?: readonly string[]): string[] {
  const base = path === "." ? files : files.filter((f) => f.startsWith(`${path}/`));
  if (!excludeDirs?.length) return base;
  const prefixes = excludeDirs
    .filter((d) => d && d !== "." && d !== path && (path === "." || d.startsWith(`${path}/`)))
    .map((d) => `${d.replace(/\/+$/, "")}/`);
  return prefixes.length ? base.filter((f) => !prefixes.some((p) => f.startsWith(p))) : base;
}

// --- Diff-scoped untested-line spans & native coverage parsing ---

export interface LineSpan {
  start: number;
  end: number;
}

export interface FileLineCoverage {
  covered: Set<number>;
  uncovered: Set<number>;
}

export interface UntestedFileSpan {
  file: string;
  lines: number[];
  spans: LineSpan[];
  formatted: string[];
}

export type CoverageFormat = "lcov" | "go-cover" | "cobertura" | "json" | "node-text";

export interface CoveragePlan {
  runner: "node-test" | "vitest" | "jest" | "pytest" | "go" | "cargo" | "dotnet";
  command: string;
  format: CoverageFormat;
  // File or directory where the runner writes its coverage report (always inside an OS temp dir).
  outputPath: string;
  // Optional Go module prefix stripped from go coverprofile entries.
  modulePath?: string;
}

function unquoteGitPath(raw: string): string {
  const s = raw.trim();
  if (!(s.startsWith('"') && s.endsWith('"'))) return s;
  return s.slice(1, -1).replace(/\\([\\"])/g, "$1");
}

function toPosix(p: string): string {
  return p.replace(/\\/g, "/");
}

// Parses `git diff -U0` output into a map from repo-relative POSIX file path to the set of
// 1-based added or modified line numbers in the new version of each file.
export function parseDiffAddedLines(diffText: string): Map<string, Set<number>> {
  const out = new Map<string, Set<number>>();
  let currentFile: string | null = null;
  let lineNo = 0;
  let inHunk = false;
  for (const raw of diffText.split(/\r?\n/)) {
    if (raw.startsWith("diff --git ")) {
      currentFile = null;
      inHunk = false;
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const target = unquoteGitPath(raw.slice(4));
      if (target === "/dev/null") {
        currentFile = null;
      } else {
        currentFile = toPosix(target.replace(/^b\//, "").replace(/^\.\//, ""));
      }
      inHunk = false;
      continue;
    }
    if (raw.startsWith("@@ ")) {
      const m = raw.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/);
      if (m && currentFile) {
        lineNo = Number(m[1]);
        const count = m[2] === undefined ? 1 : Number(m[2]);
        inHunk = count > 0;
      } else {
        inHunk = false;
      }
      continue;
    }
    if (!inHunk || !currentFile) continue;
    if (raw.startsWith("+") && !raw.startsWith("+++")) {
      let set = out.get(currentFile);
      if (!set) {
        set = new Set<number>();
        out.set(currentFile, set);
      }
      set.add(lineNo);
      lineNo++;
    } else if (raw.startsWith(" ")) {
      lineNo++;
    }
  }
  return out;
}

// Groups sorted 1-based line numbers into contiguous spans.
export function groupLineSpans(lines: Iterable<number>): LineSpan[] {
  const sorted = [...new Set([...lines].filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b);
  if (sorted.length === 0) return [];
  const spans: LineSpan[] = [];
  let start = sorted[0];
  let end = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === end + 1) {
      end = sorted[i];
    } else {
      spans.push({ start, end });
      start = sorted[i];
      end = sorted[i];
    }
  }
  spans.push({ start, end });
  return spans;
}

// Formats 1-based line numbers as compact `file:line` or `file:start-end` span labels.
export function formatLineSpans(file: string, lines: Iterable<number>): string[] {
  return groupLineSpans(lines).map((s) => (s.start === s.end ? `${file}:${s.start}` : `${file}:${s.start}-${s.end}`));
}

// Normalizes a file path emitted by a coverage tool into a repo-relative POSIX path.
export function normalizeCoveragePath(raw: string, repoRoot?: string, cwd?: string): string {
  const cleaned = raw.trim().replace(/^file:\/\//, "");
  if (!cleaned) return "";
  if (repoRoot && isAbsolute(cleaned)) {
    const rel = relative(resolve(repoRoot), resolve(cleaned));
    if (!rel.startsWith("..") && !isAbsolute(rel)) return toPosix(rel);
  }
  const relPosix = toPosix(cleaned).replace(/^\.\//, "");
  if (cwd && cwd !== "." && !relPosix.startsWith(`${toPosix(cwd)}/`) && !isAbsolute(cleaned)) {
    return toPosix(normalize(join(cwd, relPosix)));
  }
  return toPosix(normalize(relPosix)).replace(/^\.\//, "");
}

function recordLine(map: Map<string, FileLineCoverage>, file: string, line: number, hit: boolean): void {
  if (!file || !Number.isInteger(line) || line <= 0) return;
  let entry = map.get(file);
  if (!entry) {
    entry = { covered: new Set(), uncovered: new Set() };
    map.set(file, entry);
  }
  if (hit) {
    entry.covered.add(line);
    entry.uncovered.delete(line);
  } else if (!entry.covered.has(line)) {
    entry.uncovered.add(line);
  }
}

// Parses LCOV coverage output (Node --test-reporter=lcov, Vitest, Jest, cargo-llvm-cov).
export function parseLcov(lcovText: string, repoRoot?: string, cwd?: string): Map<string, FileLineCoverage> {
  const out = new Map<string, FileLineCoverage>();
  let current = "";
  for (const raw of lcovText.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("SF:")) {
      current = normalizeCoveragePath(line.slice(3), repoRoot, cwd);
    } else if (line.startsWith("DA:") && current) {
      const parts = line.slice(3).split(",");
      const num = Number(parts[0]);
      const hits = Number(parts[1]);
      if (Number.isInteger(num) && num > 0 && Number.isFinite(hits)) {
        recordLine(out, current, num, hits > 0);
      }
    } else if (line === "end_of_record") {
      current = "";
    }
  }
  return out;
}

// Parses `go test -coverprofile=...` output.
export function parseGoCoverProfile(text: string, modulePath?: string, cwd?: string): Map<string, FileLineCoverage> {
  const out = new Map<string, FileLineCoverage>();
  const prefix = modulePath ? `${modulePath.replace(/\/+$/, "")}/` : "";
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("mode:")) continue;
    const m = line.match(/^(.+):(\d+)\.\d+,(\d+)\.\d+\s+\d+\s+(\d+)$/);
    if (!m) continue;
    let file = toPosix(m[1]);
    if (prefix && file.startsWith(prefix)) file = file.slice(prefix.length);
    file = normalizeCoveragePath(file, undefined, cwd);
    const startLine = Number(m[2]);
    const endLine = Number(m[3]);
    const count = Number(m[4]);
    for (let l = startLine; l <= endLine; l++) recordLine(out, file, l, count > 0);
  }
  return out;
}

// Parses Cobertura XML output (pytest --cov --cov-report=xml, dotnet coverlet XPlat Code Coverage).
export function parseCoberturaXml(xmlText: string, repoRoot?: string, cwd?: string): Map<string, FileLineCoverage> {
  const out = new Map<string, FileLineCoverage>();
  const sources = [...xmlText.matchAll(/<source>\s*([^<]+?)\s*<\/source>/g)].map((m) => m[1].trim());
  const classRe = /<class\b([^>]*)>([\s\S]*?)<\/class>/g;
  let cm: RegExpExecArray | null;
  while ((cm = classRe.exec(xmlText))) {
    const attrs = cm[1];
    const body = cm[2];
    const fnMatch = attrs.match(/\bfilename=["']([^"']+)["']/);
    if (!fnMatch) continue;
    let rawFile = fnMatch[1];
    if (repoRoot && !isAbsolute(rawFile) && sources.length > 0) {
      for (const src of sources) {
        const candidate = resolve(src, rawFile);
        const rel = relative(resolve(repoRoot), candidate);
        if (!rel.startsWith("..") && !isAbsolute(rel)) {
          rawFile = candidate;
          break;
        }
      }
    }
    const file = normalizeCoveragePath(rawFile, repoRoot, cwd);
    const lineRe = /<line\b([^>]*)\/?>/g;
    let lm: RegExpExecArray | null;
    while ((lm = lineRe.exec(body))) {
      const la = lm[1];
      const numMatch = la.match(/\bnumber=["'](\d+)["']/);
      const hitsMatch = la.match(/\bhits=["'](\d+)["']/);
      if (!numMatch || !hitsMatch) continue;
      recordLine(out, file, Number(numMatch[1]), Number(hitsMatch[1]) > 0);
    }
  }
  return out;
}

// Parses pytest-cov / coverage.py JSON (`{ files: { path: { executed_lines, missing_lines } } }`)
// and Istanbul/V8 `coverage-final.json` (`{ path: { statementMap, s } }`).
export function parseCoverageJson(jsonText: string, repoRoot?: string, cwd?: string): Map<string, FileLineCoverage> {
  const out = new Map<string, FileLineCoverage>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return out;
  }
  if (!parsed || typeof parsed !== "object") return out;
  const obj = parsed as Record<string, unknown>;
  if (obj.files && typeof obj.files === "object" && !Array.isArray(obj.files)) {
    for (const [rawFile, info] of Object.entries(obj.files as Record<string, Record<string, unknown>>)) {
      const file = normalizeCoveragePath(rawFile, repoRoot, cwd);
      const exec = Array.isArray(info?.executed_lines) ? (info.executed_lines as number[]) : [];
      const miss = Array.isArray(info?.missing_lines) ? (info.missing_lines as number[]) : [];
      for (const n of exec) recordLine(out, file, Number(n), true);
      for (const n of miss) recordLine(out, file, Number(n), false);
    }
    return out;
  }
  for (const [rawFile, info] of Object.entries(obj)) {
    if (!info || typeof info !== "object") continue;
    const rec = info as { path?: string; statementMap?: Record<string, { start?: { line?: number }; end?: { line?: number } }>; s?: Record<string, number> };
    if (!rec.statementMap || !rec.s) continue;
    const file = normalizeCoveragePath(rec.path ?? rawFile, repoRoot, cwd);
    for (const [id, loc] of Object.entries(rec.statementMap)) {
      const hits = rec.s[id] ?? 0;
      const start = loc?.start?.line ?? 0;
      const end = loc?.end?.line ?? start;
      for (let l = start; l <= end; l++) recordLine(out, file, l, hits > 0);
    }
  }
  return out;
}

// Parses Node's built-in `--experimental-test-coverage` text table (`uncovered lines` column).
export function parseNodeTextCoverage(output: string, cwd?: string): Map<string, FileLineCoverage> {
  const out = new Map<string, FileLineCoverage>();
  const clean = output.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
  const stack: string[] = [];
  for (const raw of clean.split(/\r?\n/)) {
    const line = raw.replace(/^#\s*/, "");
    if (!line.includes("|")) continue;
    const cols = line.split("|").map((c) => c.trimEnd());
    if (cols.length < 5) continue;
    const rawName = cols[0];
    const trimmed = rawName.trim();
    if (!trimmed || trimmed === "file" || /^[-]+$/.test(trimmed) || trimmed === "all files") continue;
    const indent = rawName.length - rawName.trimStart().length;
    const depth = indent === 0 ? 0 : Math.max(1, Math.ceil(indent / 2));
    const pctCol = cols[1].trim();
    if (!pctCol) {
      stack.length = depth;
      stack[depth] = trimmed;
      continue;
    }
    stack.length = depth;
    const rel = [...stack.filter(Boolean), trimmed].join("/");
    const file = normalizeCoveragePath(rel, undefined, cwd);
    const uncoveredCol = cols[4].trim();
    if (!uncoveredCol) {
      if (!out.has(file)) out.set(file, { covered: new Set(), uncovered: new Set() });
      continue;
    }
    for (const part of uncoveredCol.split(/[\s,]+/).map((s) => s.trim()).filter(Boolean)) {
      const range = part.match(/^(\d+)-(\d+)$/);
      if (range) {
        const a = Number(range[1]);
        const b = Number(range[2]);
        for (let l = a; l <= b; l++) recordLine(out, file, l, false);
      } else if (/^\d+$/.test(part)) {
        recordLine(out, file, Number(part), false);
      }
    }
  }
  return out;
}

function lookupCoverage(coverage: Map<string, FileLineCoverage>, file: string): FileLineCoverage | undefined {
  const direct = coverage.get(file);
  if (direct) return direct;
  const suffix = `/${file}`;
  for (const [k, v] of coverage) {
    if (k.endsWith(suffix) || file.endsWith(`/${k}`)) return v;
  }
  return undefined;
}

// Intersects `git diff -U0` added/modified lines with native runner line coverage to return
// exact untested `file:line` / `file:start-end` spans.
export function intersectDiffWithCoverage(
  diffAdded: Map<string, Set<number>>,
  coverage: Map<string, FileLineCoverage>,
  opts?: { unreportedExecutableLines?: (file: string, added: Set<number>) => number[] },
): UntestedFileSpan[] {
  const results: UntestedFileSpan[] = [];
  for (const file of [...diffAdded.keys()].sort()) {
    const added = diffAdded.get(file)!;
    if (added.size === 0) continue;
    const cov = lookupCoverage(coverage, file);
    let untested: number[];
    if (cov) {
      untested = [...added].filter((l) => cov.uncovered.has(l) && !cov.covered.has(l)).sort((a, b) => a - b);
    } else if (opts?.unreportedExecutableLines) {
      untested = opts.unreportedExecutableLines(file, added).sort((a, b) => a - b);
    } else {
      continue;
    }
    if (untested.length === 0) continue;
    results.push({
      file,
      lines: untested,
      spans: groupLineSpans(untested),
      formatted: formatLineSpans(file, untested),
    });
  }
  return results;
}

// Reads coverage output produced by a CoveragePlan from disk (or stdout for node-text).
export function readCoveragePlanOutput(
  plan: CoveragePlan,
  stdout: string,
  repoRoot: string,
  cwd: string,
): Map<string, FileLineCoverage> | null {
  switch (plan.format) {
    case "lcov": {
      const candidate = existsSync(plan.outputPath) && statSync(plan.outputPath).isDirectory()
        ? join(plan.outputPath, "lcov.info")
        : plan.outputPath;
      if (!existsSync(candidate)) return null;
      const parsed = parseLcov(readText(candidate), repoRoot, cwd);
      return parsed.size > 0 ? parsed : null;
    }
    case "go-cover": {
      if (!existsSync(plan.outputPath)) return null;
      const parsed = parseGoCoverProfile(readText(plan.outputPath), plan.modulePath, cwd);
      return parsed.size > 0 ? parsed : null;
    }
    case "cobertura": {
      let target: string | null = null;
      if (existsSync(plan.outputPath)) {
        if (statSync(plan.outputPath).isFile()) target = plan.outputPath;
        else target = findFileRecursive(plan.outputPath, (name) => name.endsWith(".cobertura.xml") || name === "coverage.xml");
      }
      if (!target) return null;
      const parsed = parseCoberturaXml(readText(target), repoRoot, cwd);
      return parsed.size > 0 ? parsed : null;
    }
    case "json": {
      if (!existsSync(plan.outputPath)) return null;
      const parsed = parseCoverageJson(readText(plan.outputPath), repoRoot, cwd);
      return parsed.size > 0 ? parsed : null;
    }
    case "node-text": {
      const parsed = parseNodeTextCoverage(stdout, cwd);
      return parsed.size > 0 ? parsed : null;
    }
    default: {
      const _exhaustive: never = plan.format;
      throw new Error(`Unhandled coverage format: ${String(_exhaustive)}`);
    }
  }
}

function findFileRecursive(dir: string, match: (name: string) => boolean, depth = 0): string | null {
  if (depth > 4) return null;
  let entries: string[];
  try {
    entries = readdirSync(dir).sort();
  } catch {
    return null;
  }
  for (const name of entries) {
    const full = join(dir, name);
    try {
      const st = statSync(full);
      if (st.isFile() && match(name)) return full;
      if (st.isDirectory()) {
        const nested = findFileRecursive(full, match, depth + 1);
        if (nested) return nested;
      }
    } catch {
      continue;
    }
  }
  return null;
}

function goModulePath(repoRoot: string, cwd: string): string | undefined {
  const gomod = join(repoRoot, cwd, "go.mod");
  if (!existsSync(gomod)) return undefined;
  return readText(gomod).match(/^\s*module\s+(\S+)/m)?.[1];
}

function hasNodePackage(repoRoot: string, cwd: string, pkgName: string): boolean {
  const dirs = cwd === "." ? [repoRoot] : [join(repoRoot, cwd), repoRoot];
  return dirs.some((d) => existsSync(join(d, "node_modules", ...pkgName.split("/"))));
}

// Wraps a test command with native line-coverage flags when the runner supports fast local
// coverage without extra installs. Returns null when native coverage isn't available so callers
// can fall back to 3-5 diff-scoped planted faults.
export function buildCoveragePlan(
  command: string,
  cwd: string,
  outDir: string,
  opts?: { repoRoot?: string; modulePath?: string; checkAvailable?: (bin: string) => boolean },
): CoveragePlan | null {
  const trimmed = command.trim();
  if (!trimmed || /[|;&`<>]|\$\(/.test(trimmed)) return null;
  const words = trimmed.split(/\s+/);
  const first = basename(words[0] ?? "");

  // Node built-in test runner (`node ... --test ...`)
  if (/^node(js)?$/.test(first) && words.includes("--test")) {
    const lcovPath = join(outDir, "node.lcov");
    const hasCov = words.some((w) => w === "--experimental-test-coverage");
    const hasReporter = words.some((w) => w.startsWith("--test-reporter"));
    if (hasReporter) return null;
    const extra = [
      ...(hasCov ? [] : ["--experimental-test-coverage"]),
      "--test-reporter=lcov",
      `--test-reporter-destination=${shellQuote(lcovPath)}`,
      "--test-reporter=tap",
      "--test-reporter-destination=stdout",
    ];
    const testIdx = words.indexOf("--test");
    const rebuilt = [...words.slice(0, testIdx + 1), ...extra, ...words.slice(testIdx + 1)].join(" ");
    return { runner: "node-test", command: rebuilt, format: "lcov", outputPath: lcovPath };
  }

  // Vitest (`vitest ...`, `npx vitest ...`, `node_modules/.bin/vitest ...`)
  if (words.some((w) => /(^|\/)vitest$/.test(w))) {
    if (opts?.repoRoot && !hasNodePackage(opts.repoRoot, cwd, "@vitest/coverage-v8") && !hasNodePackage(opts.repoRoot, cwd, "@vitest/coverage-istanbul")) {
      return null;
    }
    const covDir = join(outDir, "vitest-cov");
    const rebuilt = `${trimmed} --coverage --coverage.reporter=lcov --coverage.reportsDirectory=${shellQuote(covDir)}`;
    return { runner: "vitest", command: rebuilt, format: "lcov", outputPath: covDir };
  }

  // Jest (`jest ...`, `npx jest ...`, `node_modules/.bin/jest ...`)
  if (words.some((w) => /(^|\/)jest$/.test(w))) {
    const covDir = join(outDir, "jest-cov");
    const rebuilt = `${trimmed} --coverage --coverageReporters=lcov --coverageDirectory=${shellQuote(covDir)}`;
    return { runner: "jest", command: rebuilt, format: "lcov", outputPath: covDir };
  }

  // pytest (`pytest ...`, `python -m pytest ...`, `uv run pytest ...`, `poetry run pytest ...`)
  if (words.some((w) => /(^|\/)pytest$/.test(w))) {
    const xmlPath = join(outDir, "pytest-coverage.xml");
    const rebuilt = `${trimmed} --cov=. --cov-report=xml:${shellQuote(xmlPath)}`;
    return { runner: "pytest", command: rebuilt, format: "cobertura", outputPath: xmlPath };
  }

  // Go (`go test ...`)
  if (first === "go" && words[1] === "test") {
    const profilePath = join(outDir, "go.cover");
    const rebuilt = `${words.slice(0, 2).join(" ")} -coverprofile=${shellQuote(profilePath)} ${words.slice(2).join(" ")}`.trim();
    const mod = opts?.modulePath ?? (opts?.repoRoot ? goModulePath(opts.repoRoot, cwd) : undefined);
    return { runner: "go", command: rebuilt, format: "go-cover", outputPath: profilePath, modulePath: mod };
  }

  // Cargo (`cargo test ...`) — requires cargo-llvm-cov; otherwise return null for planted-fault fallback
  if (first === "cargo" && words[1] === "test") {
    if (!opts?.checkAvailable?.("cargo-llvm-cov")) return null;
    const lcovPath = join(outDir, "cargo.lcov");
    const rebuilt = `cargo llvm-cov --lcov --output-path ${shellQuote(lcovPath)} ${words.slice(2).join(" ")}`.trim();
    return { runner: "cargo", command: rebuilt, format: "lcov", outputPath: lcovPath };
  }

  // .NET (`dotnet test ...`)
  if (first === "dotnet" && words[1] === "test") {
    const resDir = join(outDir, "dotnet-cov");
    const rebuilt = `${trimmed} --collect:"XPlat Code Coverage" --results-directory ${shellQuote(resDir)}`;
    return { runner: "dotnet", command: rebuilt, format: "cobertura", outputPath: resDir };
  }

  return null;
}

