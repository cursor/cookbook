import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Site } from "../mutate.ts";
import { exists, readText } from "../util.ts";
import { isMakeTestInvocation, isNonHermeticCommand, isRunnableCiCommand, splitLeadingEnv, workflowRank } from "./ci-helpers.ts";
import { sameFolder } from "./coverage.ts";
import type { Ecosystem, LanguageDef } from "./language.ts";
import { universalToolchainPin } from "./toolchain-pins.ts";

// Owned by the Go and Rust group.

function requires(tree: string, path: string): boolean {
  const mod = join(tree, path, "go.mod");
  return exists(mod) && /^require\b/m.test(readText(mod));
}

const vendored = (tree: string, path: string) => exists(join(tree, path, "vendor", "modules.txt"));

// A polyglot repo can have both a root `go.work` and a root `vendor/` directory that is NOT a Go
// workspace vendor (either no `vendor/modules.txt` or one without the `## workspace` header).
// In Go workspace mode, bare `go build`/`go vet`/`go test` fails with
// `(In workspace mode, but vendor directory is not for a workspace)` unless `-mod=readonly` is set.
export function hasNonWorkspaceRootVendor(tree: string): boolean {
  if (!exists(join(tree, "go.work")) || !exists(join(tree, "vendor"))) return false;
  const modTxt = join(tree, "vendor", "modules.txt");
  if (!exists(modTxt)) return true;
  return !/^## workspace\b/m.test(readText(modTxt));
}

const goModules: Ecosystem = {
  id: "go",
  label: "Go modules",
  lockfiles: ["go.sum", "go.mod"],
  rule: "`go mod download` with `-mod=readonly`, from a committed `go.sum` that covers every module `go.mod` requires; a committed `vendor/modules.txt` counts as the lock",
  install: (tree, path) => {
    if (vendored(tree, path)) {
      const workspaceConflict = exists(join(tree, "go.work")) && !/^## workspace\b/m.test(readText(join(tree, path, "vendor", "modules.txt")));
      const prefix = workspaceConflict ? "GOWORK=off " : "";
      return { command: `${prefix}go mod verify && ${prefix}go list -mod=vendor ./... >/dev/null`, reason: "vendored modules in vendor/, checked against go.sum", frozen: true };
    }
    if (!requires(tree, path)) return { command: "GOFLAGS=-mod=readonly go mod download", reason: "go.mod requires no modules", frozen: true };
    return exists(join(tree, path, "go.sum"))
      ? { command: "GOFLAGS=-mod=readonly go mod download", reason: "download of the modules go.sum pins, without changing go.mod", frozen: true }
      : { command: "go mod download", reason: "no go.sum, so the install can't be frozen", frozen: false };
  },
  unpinned: (tree, path) => (requires(tree, path) && !exists(join(tree, path, "go.sum")) && !vendored(tree, path) ? "go.mod requires modules but no go.sum is committed" : null),
};

// The CI configs and task files that say which checks a project runs, relative to the tree: at the
// root, and in the component's folder.
export function taskFiles(tree: string, dir: string): string[] {
  const out: string[] = [];
  for (const d of dir === "." ? ["."] : [".", dir]) {
    const rel = (f: string) => (d === "." ? f : `${d}/${f}`);
    for (const f of [".circleci/config.yml", ".gitlab-ci.yml", "Makefile", "justfile", "Justfile", "Taskfile.yml", "magefile.go"]) if (exists(join(tree, d, f))) out.push(rel(f));
    const wf = join(tree, d, ".github", "workflows");
    if (exists(wf)) for (const f of readdirSync(wf).filter((x) => /\.ya?ml$/.test(x)).sort()) out.push(rel(`.github/workflows/${f}`));
  }
  return out;
}

// The first task file that runs a check, such as `go vet`: the audit runs a linter only when the
// repo does, as it runs a Node package's lint only when the package declares one.
function hasGoSource(dir: string, depth = 0): boolean {
  let names: string[];
  try {
    names = readdirSync(dir, { withFileTypes: true }).map((e) => (e.isDirectory() ? `${e.name}/` : e.name));
  } catch {
    return false;
  }
  if (names.some((n) => n.endsWith(".go"))) return true;
  return depth < 8 && names.some((n) => n.endsWith("/") && !/^(\.|vendor\/|testdata\/)/.test(n) && hasGoSource(join(dir, n.slice(0, -1)), depth + 1));
}

export function declaredBy(tree: string, dir: string, check: RegExp): string | null {
  return taskFiles(tree, dir).find((f) => check.test(readText(join(tree, f)))) ?? null;
}

// The files whose nearest `manifest` (go.mod, Cargo.toml) is in a folder `accept` takes, so faults
// go only in code the component's own commands build and test, never in a nested module or crate.
export function ownedFiles(tree: string, files: string[], manifest: string, accept: (dir: string) => boolean): string[] {
  const owner = new Map<string, string | null>();
  const nearest = (dir: string): string | null => {
    if (!owner.has(dir)) owner.set(dir, exists(join(tree, dir, manifest)) ? dir : dir === "." ? null : nearest(dirname(dir)));
    return owner.get(dir)!;
  };
  return files.filter((f) => {
    const d = nearest(dirname(f));
    return d !== null && accept(d);
  });
}

// Fault sites for a language with C-like operators whose `if` takes no parentheses, as Go and Rust
// write it. Each language says which lines hold no behaviour, where its strings are, and which
// condition heads may be negated.
export interface BraceSyntax {
  skip: RegExp;
  inString(line: string, index: number): boolean;
  // Group 1 is everything before the condition, group 2 the condition, group 3 the opening brace.
  head: RegExp;
  // A condition that can't be negated as a whole, such as Rust's `if let` pattern.
  keepCondition?: RegExp;
}

type Draft = Omit<Site, "file" | "line">;

const BOUNDARY: Record<string, string> = { "<": "<=", "<=": "<", ">": ">=", ">=": ">" };

// A delay, timeout or retry interval one unit longer behaves the same to any test that isn't timing
// the code, so the mutant could only survive.
const TIMING = /(sleep|delay|timeout|deadline|interval|backoff|\bttl\b|time\.(Nanosecond|Microsecond|Millisecond|Second|Minute|Hour)|Duration::from_)/i;

// Where the code on a line ends: at a `//` comment outside a string.
function codeEnd(line: string, syn: BraceSyntax): number {
  for (let i = line.indexOf("//"); i >= 0; i = line.indexOf("//", i + 2)) if (!syn.inString(line, i)) return i;
  return line.length;
}

function first(line: string, re: RegExp, syn: BraceSyntax, end: number): RegExpExecArray | null {
  const g = new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g");
  let m: RegExpExecArray | null;
  while ((m = g.exec(line)) && m.index < end) if (!syn.inString(line, m.index)) return m;
  return null;
}

export function braceSites(line: string, syn: BraceSyntax): Draft[] {
  const trimmed = line.trim();
  if (!trimmed || /^(\/\/|\/\*|\*)/.test(trimmed) || syn.skip.test(trimmed)) return [];
  const end = codeEnd(line, syn);
  const out: Draft[] = [];
  const at = (index: number, length: number, text: string) => line.slice(0, index) + text + line.slice(index + length);
  const b = first(line, / (<=|>=|<|>) /, syn, end);
  if (b) out.push({ operator: "boundary_flip", before: line, after: at(b.index, b[0].length, ` ${BOUNDARY[b[1]]} `) });
  const h = line.slice(0, end).match(syn.head);
  if (h && !syn.inString(line, h[1].length)) {
    let [, pre, cond] = h;
    // Go's `if v, ok := m[k]; ok {`: only the part after the init statement is the condition.
    const semi = cond.lastIndexOf(";");
    if (semi >= 0 && !syn.inString(line, pre.length + semi)) {
      pre += cond.slice(0, semi + 1) + " ";
      cond = cond.slice(semi + 1).trim();
    }
    if (cond && !cond.includes("{") && !syn.keepCondition?.test(cond)) out.push({ operator: "negate_condition", before: line, after: `${pre}!(${cond})${line.slice(h[0].length - h[3].length)}` });
  }
  const s = first(line, / ([+-]) 1(?![\d.])/, syn, end);
  if (s) out.push({ operator: "shift_by_one", before: line, after: at(s.index, s[0].length, ` ${s[1] === "+" ? "-" : "+"} 1`) });
  const r = first(line, /\breturn (true|false)\b/, syn, end);
  if (r) out.push({ operator: "swap_return", before: line, after: at(r.index, r[0].length, `return ${r[1] === "true" ? "false" : "true"}`) });
  const c = first(line, /(?<![\w.$])(\d+)(?![\w.])/, syn, end);
  const goErrorZeroReturn = c?.[1] === "0" && /\breturn\b[^;]*,\s*(?!nil\b)(?:err\w*|[\w.]*Err[\w.]*|fmt\.Errorf|errors\.|io\.EOF)/.test(line);
  if (c && !/^(case |default\b)/.test(trimmed) && !TIMING.test(line) && !goErrorZeroReturn) {
    const n = Number(c[1]);
    if (Number.isSafeInteger(n)) out.push({ operator: "change_constant", before: line, after: at(c.index, c[0].length, String(n + 1)) });
  }
  return out.filter((x) => x.after !== x.before);
}

// Whether index `at` of a Go line is inside a string, raw string or rune literal.
export function goInString(line: string, at: number): boolean {
  let quote: string | null = null;
  for (let i = 0; i < at; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\" && quote !== "`") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
    else if (ch === "/" && line[i + 1] === "/") return false;
  }
  return quote !== null;
}

const GO_SYNTAX: BraceSyntax = {
  skip: /^(package |import\b|\/\/go:|\/\/ \+build)/,
  inString: goInString,
  head: /^(\s*(?:\}\s*else\s+)?if\s+)(.+?)(\s*\{\s*)$/,
};

// 0-based lines inside a block comment or a raw string that spans lines.
export function goQuoted(text: string): Set<number> {
  const out = new Set<number>();
  const span = (from: number, to: number) => {
    for (let l = from; to > from && l <= to; l++) out.add(l);
  };
  let line = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "\n") line++;
    else if (ch === "/" && text[i + 1] === "/") {
      while (i + 1 < text.length && text[i + 1] !== "\n") i++;
    } else if (ch === "/" && text[i + 1] === "*") {
      const from = line;
      for (i += 2; i < text.length && !text.startsWith("*/", i); i++) if (text[i] === "\n") line++;
      i++;
      span(from, line);
    } else if (ch === "`") {
      const from = line;
      for (i++; i < text.length && text[i] !== "`"; i++) if (text[i] === "\n") line++;
      span(from, line);
    } else if (ch === '"' || ch === "'") {
      for (i++; i < text.length && text[i] !== ch && text[i] !== "\n"; i++) if (text[i] === "\\") i++;
      if (text[i] === "\n") line++;
    }
  }
  return out;
}

// Pinned on Nov 15, 2026 (`docker buildx imagetools inspect`): multi-arch indexes with amd64 and arm64.
const GO_IMAGES: Record<string, string> = {
  "golang:1.21-bookworm": "sha256:c6a5b9308b3f3095e8fde83c8bf4d68bd101fce606c1a0a1394522542509dda9",
  "golang:1.22-bookworm": "sha256:3d699e4d15d0f8f13c9195c0632a16702b8cbdece2955af1c23b37ae5d55a253",
  "golang:1.23-bookworm": "sha256:167053a2bb901972bf2c1611f8f52c44d5fe7e762e5cab213708d82c421614db",
  "golang:1.24-bookworm": "sha256:1a6d4452c65dea36aac2e2d606b01b4a029ec90cc1ae53890540ce6173ea77ac",
  "golang:1.25-bookworm": "sha256:3b4a11519ad929d1e1d261a12cff056f0c85b735253d7d861346b9c6f8b36437",
  "golang:1.26-bookworm": "sha256:dc40a13b61304647ed7e5d581d246b86413dfc29d63c6d018310feb93cd98fc0",
  "golang:1.27-bookworm": "sha256:4fa7c968ba93f1635670522dbb01a2c78150443e1385746924566079f36570ea",
};
const GO_MINORS = Object.keys(GO_IMAGES).map((t) => Number(t.match(/1\.(\d+)/)![1]));

const goMod = (tree: string, dir: string) => (exists(join(tree, dir, "go.mod")) ? readText(join(tree, dir, "go.mod")) : "");

// The Go minor the module asks for: the higher of its go line and its toolchain line,
// falling back to universal version-manager pins (mise.toml, .mise.toml, .tool-versions).
export function goMinor(tree: string, dir: string): number | null {
  const text = goMod(tree, dir);
  const minors = [text.match(/^go\s+1\.(\d+)/m)?.[1], text.match(/^toolchain\s+go1\.(\d+)/m)?.[1]].filter((x): x is string => Boolean(x)).map(Number);
  if (minors.length) return Math.max(...minors);
  const uni = universalToolchainPin(tree, dir, "go")?.version.match(/^(?:go)?1\.(\d+)/)?.[1];
  return uni ? Number(uni) : null;
}

let cachedHostGoMinor: number | null | undefined;
function hostGoMinor(): number | null {
  if (cachedHostGoMinor !== undefined) return cachedHostGoMinor;
  try {
    const out = execFileSync("go", ["version"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
    const m = out.match(/\bgo1\.(\d+)/);
    cachedHostGoMinor = m ? Number(m[1]) : null;
  } catch {
    cachedHostGoMinor = null;
  }
  return cachedHostGoMinor;
}

// Go 1.22 fails with `download go1.24: toolchain not available` when a go.mod specifies a
// two-component `go 1.X` directive (with no explicit `toolchain` line) newer than the host Go
// binary. Setting `GOTOOLCHAIN=go1.X.0+auto` lets Go resolve the `.0` release cleanly while still
// allowing auto-upgrades when a dependency requires a newer patch (e.g. `go 1.X.3`). Respects an
// explicit `GOTOOLCHAIN=local` opt-out on air-gapped hosts.
export function goToolchainEnv(tree: string, dir: string, hostMinorOverride?: number | null, envGotoolchain: string | undefined = process.env.GOTOOLCHAIN): Record<string, string> | undefined {
  if (envGotoolchain === "local") return undefined;
  const text = goMod(tree, dir);
  if (!text || /^toolchain\s+/m.test(text)) return undefined;
  const twoComp = text.match(/^go\s+(1\.(\d+))\s*(?:\/\/.*)?$/m);
  if (!twoComp) return undefined;
  const modMinor = Number(twoComp[2]);
  const hostMinor = hostMinorOverride !== undefined ? hostMinorOverride : hostGoMinor();
  if (hostMinor !== null && hostMinor >= modMinor) return undefined;
  return { GOTOOLCHAIN: `go${twoComp[1]}.0+auto` };
}

const NODE_PLATFORM_TO_GOOS: Record<string, string> = {
  linux: "linux",
  darwin: "darwin",
  win32: "windows",
  freebsd: "freebsd",
  openbsd: "openbsd",
  netbsd: "netbsd",
  sunos: "solaris",
  aix: "aix",
};

const NODE_ARCH_TO_GOARCH: Record<string, string> = {
  x64: "amd64",
  arm64: "arm64",
  ia32: "386",
  arm: "arm",
  s390x: "s390x",
  ppc64: "ppc64le",
  riscv64: "riscv64",
  loong64: "loong64",
  mips: "mips",
  mipsel: "mipsle",
};

const UNIX_GOOS = new Set([
  "aix",
  "android",
  "darwin",
  "dragonfly",
  "freebsd",
  "hurd",
  "illumos",
  "ios",
  "linux",
  "netbsd",
  "openbsd",
  "solaris",
]);

const KNOWN_GOOS = new Set([
  "aix",
  "android",
  "darwin",
  "dragonfly",
  "freebsd",
  "hurd",
  "illumos",
  "ios",
  "js",
  "linux",
  "nacl",
  "netbsd",
  "openbsd",
  "plan9",
  "solaris",
  "wasip1",
  "windows",
  "zos",
]);

const KNOWN_GOARCH = new Set([
  "386",
  "amd64",
  "amd64p32",
  "arm",
  "arm64",
  "arm64be",
  "armbe",
  "loong64",
  "mips",
  "mips64",
  "mips64le",
  "mips64p32",
  "mips64p32le",
  "mipsle",
  "ppc",
  "ppc64",
  "ppc64le",
  "riscv",
  "riscv64",
  "s390",
  "s390x",
  "sparc",
  "sparc64",
  "wasm",
]);

type Tri = "T" | "F" | "U";

function triNot(v: Tri): Tri {
  return v === "T" ? "F" : v === "F" ? "T" : "U";
}

function triAnd(a: Tri, b: Tri): Tri {
  if (a === "F" || b === "F") return "F";
  if (a === "T" && b === "T") return "T";
  return "U";
}

function triOr(a: Tri, b: Tri): Tri {
  if (a === "T" || b === "T") return "T";
  if (a === "F" && b === "F") return "F";
  return "U";
}

function evalGoBuildTag(tag: string, goos: string, goarch: string): Tri {
  if (KNOWN_GOOS.has(tag)) return tag === goos ? "T" : "F";
  if (KNOWN_GOARCH.has(tag)) return tag === goarch ? "T" : "F";
  if (tag === "unix") return UNIX_GOOS.has(goos) ? "T" : "F";
  return "U";
}

// Recursive-descent 3-valued evaluator for `//go:build` boolean expressions (`||`, `&&`, `!`, `(...)`).
// Unknown custom tags evaluate to "U" (unknown); returns "F" only when the constraint is provably
// unsatisfiable on the target (goos, goarch).
function evalGoBuildExpr(expr: string, goos: string, goarch: string): Tri {
  const tokens: string[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (expr.startsWith("||", i) || expr.startsWith("&&", i)) {
      tokens.push(expr.slice(i, i + 2));
      i += 2;
      continue;
    }
    if (ch === "!" || ch === "(" || ch === ")") {
      tokens.push(ch);
      i++;
      continue;
    }
    const start = i;
    while (i < expr.length && /[A-Za-z0-9_.]/.test(expr[i])) i++;
    if (i > start) tokens.push(expr.slice(start, i));
    else return "U";
  }
  let pos = 0;
  const peek = () => tokens[pos];
  const parseOr = (): Tri => {
    let left = parseAnd();
    while (peek() === "||") {
      pos++;
      left = triOr(left, parseAnd());
    }
    return left;
  };
  const parseAnd = (): Tri => {
    let left = parseUnary();
    while (peek() === "&&") {
      pos++;
      left = triAnd(left, parseUnary());
    }
    return left;
  };
  const parseUnary = (): Tri => {
    if (peek() === "!") {
      pos++;
      return triNot(parseUnary());
    }
    if (peek() === "(") {
      pos++;
      const inner = parseOr();
      if (peek() === ")") pos++;
      return inner;
    }
    const tok = peek();
    if (!tok || tok === ")" || tok === "||" || tok === "&&") return "U";
    pos++;
    return evalGoBuildTag(tok, goos, goarch);
  };
  if (tokens.length === 0) return "U";
  return parseOr();
}

// Whether a Go file compiles on the given target platform & architecture, checking GOOS/GOARCH/unix
// filename suffixes (`*_windows.go`, `*_darwin_arm64.go`, `*_s390x.go`, `*_unix.go`) and top-of-file
// `//go:build` / `// +build` constraints.
export function isCurrentPlatformGoFile(tree: string, file: string, platform: string = process.platform, arch: string = process.arch): boolean {
  const goos = NODE_PLATFORM_TO_GOOS[platform] ?? platform;
  const goarch = NODE_ARCH_TO_GOARCH[arch] ?? arch;
  const stem = file.split("/").pop()!.replace(/(?:_test)?\.go$/, "");
  const parts = stem.split("_");
  if (parts.length >= 2) {
    const last = parts[parts.length - 1];
    const prev = parts.length >= 3 ? parts[parts.length - 2] : "";
    if (KNOWN_GOARCH.has(last) && KNOWN_GOOS.has(prev)) {
      if (prev !== goos || last !== goarch) return false;
    } else if (KNOWN_GOOS.has(last)) {
      if (last !== goos) return false;
    } else if (last === "unix") {
      if (!UNIX_GOOS.has(goos)) return false;
    } else if (KNOWN_GOARCH.has(last)) {
      if (last !== goarch) return false;
    }
  }
  const full = join(tree, file);
  if (!exists(full)) return true;
  const header = readText(full).split("\n").slice(0, 40);
  const legacyLines: string[] = [];
  for (const raw of header) {
    const line = raw.trim();
    if (/^package\s+/.test(line)) break;
    const goBuild = line.match(/^\/\/go:build\s+(.+)$/);
    if (goBuild) {
      // Per Go build constraint spec, `//go:build` takes precedence over legacy `// +build`.
      return evalGoBuildExpr(goBuild[1].trim(), goos, goarch) !== "F";
    }
    const legacyBuild = line.match(/^\/\/\s*\+build\s+(.+)$/);
    if (legacyBuild) legacyLines.push(legacyBuild[1].trim());
  }
  for (const legacy of legacyLines) {
    const groups = legacy.split(/\s+/).filter(Boolean);
    let lineVal: Tri = "F";
    for (const group of groups) {
      let groupVal: Tri = "T";
      for (const term of group.split(",").filter(Boolean)) {
        const neg = term.startsWith("!");
        const tag = neg ? term.slice(1) : term;
        const v = evalGoBuildTag(tag, goos, goarch);
        groupVal = triAnd(groupVal, neg ? triNot(v) : v);
      }
      lineVal = triOr(lineVal, groupVal);
    }
    if (lineVal === "F") return false;
  }
  return true;
}

// The image's Go never fetches a newer toolchain (GOTOOLCHAIN=local), so the image is the first
// pinned Go at or above the module's: the one it names when pinned, else the closest newer one.
export function goImage(tree: string, dir: string): string {
  const want = goMinor(tree, dir) ?? GO_MINORS.at(-1)!;
  const minor = GO_MINORS.find((m) => m >= want) ?? GO_MINORS.at(-1)!;
  return `golang:1.${minor}-bookworm`;
}

// `go test -v` prints one `--- PASS` or `--- FAIL` line per top-level test at column 0; subtests
// are indented under their parent. When every package summary is `ok` with no column-0 `FAIL`
// package line, any `--- FAIL:` came from a test's own stdout rather than a failing test.
// Otherwise package-level `FAIL\t` lines catch panics, TestMain exits and build/setup failures
// that print no `--- FAIL:` line.
export function goTestCounts(output: string): { passed: number; failed: number; total: number } | null {
  const text = output.replace(/\x1b\[[0-9;]*m/g, "");
  const passed = text.match(/^--- PASS: /gm)?.length ?? 0;
  const rawFailed = text.match(/^--- FAIL: /gm)?.length ?? 0;
  const pkgFailTabs = text.match(/^FAIL\t/gm)?.length ?? 0;
  const allPackagesOk = /^ok\s+\S+/m.test(text) && pkgFailTabs === 0 && !/^FAIL\s*$/m.test(text);
  let failed = allPackagesOk ? 0 : rawFailed;
  if (failed === 0) failed = pkgFailTabs;
  if (passed + failed > 0) return { passed, failed, total: passed + failed };
  if (!/^ok\s+\S+\s+[\d.]+s\b/m.test(text) && /\[no test files\]|\[no tests to run\]|testing: warning: no tests to run/.test(text)) {
    return { passed: 0, failed: 0, total: 0 };
  }
  return null;
}

const GENERATED = /(\.pb\.go|_gen\.go|_generated\.go|zz_generated[^/]*\.go|_string\.go)$/;
const outsideModule = (f: string) => /(^|\/)(vendor|testdata)\//.test(f);
const isGoTest = (f: string) => f.endsWith("_test.go") && !outsideModule(f);
const isGoSource = (f: string) => f.endsWith(".go") && !f.endsWith("_test.go") && !outsideModule(f) && !GENERATED.test(f);

const GO_TEST_CI = /^(?:go\s+test|gotestsum)(?:\s|$)/;

export function matchCiGoTest(cmd: string): string | null {
  if (!isRunnableCiCommand(cmd)) return null;
  const { body } = splitLeadingEnv(cmd);
  if (GO_TEST_CI.test(body) || isMakeTestInvocation(body)) return cmd.trim();
  return null;
}

export const go: LanguageDef = {
  id: "go",
  label: "Go",
  codes: ["go"],
  stacks: [{ id: "go", label: "Go", kind: "stack", tier: "supported", reason: "a go.mod folder is a component, run in the first pinned golang image at or above its go line (the newest without one): `go build`, `go test`, and `go vet` where the repo runs it, with faults planted only in the module's packages that have tests", files: /\.go$|(^|\/)go\.(mod|sum)$/, proof: ["fixtures/go-inventory", "google/uuid@2d3c2a9"] }],
  detect: {
    manifests: [{ match: /^go\.mod$/, stack: "go", rank: 20 }],
    sources: [{ ext: /\.go$/, stack: "go", rank: 20 }],
    rootApp: { names: ["go.mod"], stack: "go", toolchain: "Go", suffix: "go", rank: 30 },
    runners: /\bgo\s+test\b|\bgotestsum\b/,
    lockfiles: ["go.sum", "go.work.sum"],
    // The module path's last element, skipping a major-version suffix: github.com/x/goreleaser/v2 is
    // goreleaser, not v2.
    projectName: (_tree, manifest, text) => (manifest === "go.mod" ? text.match(/^module\s+(\S+)/m)?.[1]?.split("/").filter((p, i, all) => !(i === all.length - 1 && i > 0 && /^v\d+$/.test(p))).pop() : undefined),
    // `go test ./...` stops at a nested go.mod: that folder is another module, built and tested apart.
    // One with no Go source, such as assets/ holding only a logo, only keeps its folder out of the module.
    ownUnit: (tree, _parent, dir) => hasGoSource(join(tree, dir)),
  },
  ecosystems: [goModules],
  checks: {
    weakening: { isTest: isGoTest, markers: null },
    lockfiles: { diff: ["go.sum", "go.work.sum"], secretScanSkips: [], foreign: null },
    manifestScripts: null,
    tool: /^(go|gofmt|golangci-lint|gotestsum)$/,
    countedTests: isGoTest,
    ciTest: (comp, ctx) => {
      const hits = ctx
        .ci()
        .filter((c) => c.cwd === comp.path && !c.nonLinux && workflowRank(c.file) < 3)
        .map((c, index) => ({ c, index, cmd: matchCiGoTest(c.command) }))
        .filter((x): x is { c: typeof x.c; index: number; cmd: string } => x.cmd !== null)
        .sort((a, b) => workflowRank(a.c.file) - workflowRank(b.c.file) || Number(isNonHermeticCommand(a.cmd)) - Number(isNonHermeticCommand(b.cmd)) || a.index - b.index);
      return hits[0] ? { command: hits[0].cmd, source: `${hits[0].c.file}:${hits[0].c.line}` } : null;
    },
  },
  mutation: {
    isTest: isGoTest,
    isSource: isGoSource,
    covered: (tree, comp, tests, files, target) =>
      sameFolder(tests, ownedFiles(tree, files, "go.mod", (d) => d === comp.path), isGoSource).filter((f) => isCurrentPlatformGoFile(tree, f, target?.platform, target?.arch)),
    sites: (line) => braceSites(line, GO_SYNTAX),
    quoted: goQuoted,
    compileProbe: (comp) => ({ command: "go build ./...", cwd: comp.path }),
    compileError: (output) => /\[build failed\]|^(\.\/)?[\w./-]+\.go:\d+:\d+: /m.test(output),
  },
  replay: {
    classify: () => ({ language: "go", packageManager: "go" }),
    image: goImage,
    images: GO_IMAGES,
    doctor: "go version",
    pins: (tree, dir) => {
      const rel = dir === "." ? "go.mod" : `${dir}/go.mod`;
      if (/^go\s+1\.\d+/m.test(goMod(tree, dir))) return { found: [rel], missing: [] };
      const uni = universalToolchainPin(tree, dir, "go");
      return uni ? { found: [uni.file], missing: [] } : { found: [], missing: ["the Go version (the go line in go.mod)"] };
    },
    commands: (tree, comp) => {
      const vet = declaredBy(tree, comp.path, /\b(?:\$[({]?GO[)}]?|go)\s+vet\b/);
      // Official golang:* Docker images do not ship golangci-lint; only emit golangci-lint when
      // go.mod declares it via a `tool` directive (`go tool golangci-lint`) so `go mod download`
      // fetches it during install and it runs hermetically offline.
      const modText = goMod(tree, comp.path);
      const gclToolLine = /^\s*github\.com\/golangci\/golangci-lint(?:\/[^\s]+)?(?:\s|$)/m;
      const hasGoModGclTool =
        /^\s*tool\s+github\.com\/golangci\/golangci-lint(?:\/[^\s]+)?(?:\s|$)/m.test(modText) ||
        [...modText.matchAll(/^\s*tool\s*\(([\s\S]*?)^\s*\)/gm)].some((m) => gclToolLine.test(m[1]));
      const gclTool = !vet && hasGoModGclTool ? declaredBy(tree, comp.path, /golangci\/golangci-lint-action|\bgolangci-lint\s+run\b|\bgo\s+tool\s+golangci-lint\b/) : null;
      const gclConfig = !vet && !gclTool
        ? ([".golangci.yml", ".golangci.yaml"].map((f) => (comp.path === "." ? f : `${comp.path}/${f}`)).find((p) => exists(join(tree, p))) ??
          [".golangci.yml", ".golangci.yaml"].find((p) => exists(join(tree, p))) ?? null)
        : null;
      const modReadonlyEnv = hasNonWorkspaceRootVendor(tree) && !vendored(tree, comp.path) ? { env: { GOFLAGS: "-mod=readonly" } } : {};
      return [
        { kind: "build", command: "go build ./...", source: "readiness", reason: "the Go toolchain's build of every package in the module", ...modReadonlyEnv },
        ...(vet
          ? [{ kind: "lint" as const, command: "go vet ./...", source: vet, reason: `the repo runs go vet in ${vet}; it reports and never rewrites`, ...modReadonlyEnv }]
          : gclTool
            ? [{ kind: "lint" as const, command: "go tool golangci-lint run", source: gclTool, reason: `the repo declares golangci-lint in go.mod tools and runs it in ${gclTool}; it reports and never rewrites`, ...modReadonlyEnv }]
            : gclConfig
              ? [{ kind: "lint" as const, command: "go vet ./...", source: gclConfig, reason: `the repo configures Go linting in ${gclConfig}; go vet runs hermetically with the standard Go toolchain`, ...modReadonlyEnv }]
              : []),
        { kind: "test", command: "go test -count=1 -v ./...", source: "readiness", reason: "every package's tests, uncached, listed one per line so the report can count them; go test also runs vet's high-confidence checks", ...modReadonlyEnv },
      ];
    },
    testCounts: goTestCounts,
  },
};
