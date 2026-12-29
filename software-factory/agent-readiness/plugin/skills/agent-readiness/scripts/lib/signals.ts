import { realpathSync } from "node:fs";
import { join } from "node:path";
import { verifySkills } from "./assets.ts";
import { isNonProductPath, isTestFile } from "./languages/test-paths.ts";
import { PRODUCT_SOURCE_EXT, findInlineSuppressions, hasGeneratedHeader, isGeneratedPath } from "./patterns.ts";
import type { LoadedPolicy } from "./policy.ts";
import { POLICY_FILE, componentPolicy } from "./policy.ts";
import { classifyProfileArchetypes, extractPyprojectRuntimeDeps, readPackageJson } from "./profile.ts";
import type { ContractCommand, Profile, Signal } from "./types.ts";
import { listFiles, ownSkillPath, readText, sha256, wordCount } from "./util.ts";

// Static signals for part 4. They inform; none sets a level. Only drive_app adds a roadmap item, a
// later rollout step for a component already at Level 2.

const SKIP = /(^|\/)(node_modules|dist|build|vendor|fixtures?|testdata|bin|obj|target|\.git)\//;
const SOURCE = /\.(m?[jt]sx?|cjs|py|cs|go|rb|rs|swift)$/;
const ENV_READS = [
  /process\.env\.([A-Z][A-Z0-9_]+)/g,
  /process\.env\[["']([A-Z][A-Z0-9_]+)["']\]/g,
  /os\.environ(?:\.get)?\(\s*["']([A-Z][A-Z0-9_]+)["']/g,
  /os\.environ\[["']([A-Z][A-Z0-9_]+)["']\]/g,
  /os\.getenv\(\s*["']([A-Z][A-Z0-9_]+)["']/g,
  /os\.Getenv\(\s*"([A-Z][A-Z0-9_]+)"/g,
  /Environment\.GetEnvironmentVariable\(\s*"([A-Z][A-Z0-9_]+)"/g,
  /\b(?:std::)?env::(?:var|var_os)\(\s*"([A-Z][A-Z0-9_]+)"/g,
  /ProcessInfo\.processInfo\.environment\[\s*"([A-Z][A-Z0-9_]+)"\s*\]/g,
];
const RUST_COMPILE_ENV_READ = /\b(?:option_env|env)!\(\s*"([A-Z][A-Z0-9_]+)"/g;
// Set by Cargo itself during `cargo build` / `cargo test`, never user runtime config.
const CARGO_COMPILE_ENV = /^(?:CARGO_|OUT_DIR$|TARGET$|PROFILE$|OPT_LEVEL$|HOST$|NUM_JOBS$|RUSTC(?:_|$))/;
// Set by every shell, test runner, or CI runner, so reading them says nothing about the repo's own config.
const AMBIENT = new Set(["NODE_ENV", "CI", "HOME", "PATH", "PWD", "USER", "SHELL", "LANG", "TZ", "TMPDIR", "TERM", "DEBUG", "GITHUB_STEP_SUMMARY"]);
const ENV_SAMPLE = /(^|\/)(\.env\.(example|sample|template|dist|defaults)|\.env-example|example\.env|env\.example|sample\.env)$/;
// Test runners that take a file or a name pattern, so an agent can run only the tests it touched.
const TARGETED: { re: RegExp; how: string }[] = [
  { re: /\bnode\b[^&|;]*--test\b/, how: "node --test takes file paths" },
  { re: /\bvitest\b/, how: "vitest takes a file or a name filter" },
  { re: /\bjest\b/, how: "jest takes a file pattern" },
  { re: /\bmocha\b/, how: "mocha takes file paths" },
  { re: /\bpytest\b/, how: "pytest takes a file or -k" },
  { re: /\bunittest\b/, how: "unittest takes a module" },
  { re: /\b(ava|tap|uvu)\b/, how: "the runner takes file paths" },
  { re: /\bmvnw?\b[^&|;]*\btest\b/, how: "Maven runs one test class with -Dtest=Class" },
  { re: /\bgradlew?\b[^&|;]*\b(test|jvmTest)\b/, how: "Gradle runs one test class with --tests" },
  { re: /\bdotnet\b[^&|;]*\btest\b/, how: "dotnet test runs a subset with --filter" },
  { re: /\bgo\b[^&|;]*\btest\b/, how: "go test takes a package path and -run" },
  { re: /\bcargo\b[^&|;]*\b(test|nextest)\b/, how: "cargo test takes a test name filter" },
  { re: /\b(phpunit|pest)\b/, how: "phpunit takes a file or --filter, as Pest does" },
  { re: /\brspec\b/, how: "rspec takes a spec file path" },
  { re: /\bruby\b[^&|;]*-I\s*test\b|\brails\s+test\b|\brake\s+test\b/, how: "minitest runs one file with ruby -Itest, rails test or rake test TEST=" },
];
const FIXED_PORT = /(?:--port[= ]|\s-p\s+(?!(?:\d{1,3}\.){3}\d{1,3}:)|\bPORT=|localhost:|127\.0\.0\.1:|0\.0\.0\.0:)(\d{2,5})(?!\.\d)\b/;
const COMPOSE_PORT = /^\s*-\s*["']?(?:[\d.]+:)?(\d{2,5}):\d{2,5}/m;
const ABSOLUTE_PATH = /(\/Users\/[\w.-]+\/|\/home\/[\w.-]+\/|[A-Z]:\\{1,2}Users\\{1,2})/;
const LONG_AGENTS_MD = 900;
const ALWAYS_LOADED_WORD_BUDGET = 2000;
const MAX_ALWAYS_APPLIED_RULES = 8;
const HIGH_SUPPRESSION_PER_KLOC = 5;
const HIGH_SUPPRESSION_MIN_COUNT = 3;

function envSignal(tree: string, files: string[]): Signal {
  const reads = new Set<string>();
  for (const f of files.filter((x) => SOURCE.test(x) && !SKIP.test(x) && !isTestFile(x) && !isNonProductPath(x))) {
    const text = readText(join(tree, f));
    const isRustBuildScript = /(?:^|\/)build\.rs$/.test(f);
    for (const re of ENV_READS) {
      for (const m of text.matchAll(re)) {
        if (AMBIENT.has(m[1])) continue;
        if (isRustBuildScript && CARGO_COMPILE_ENV.test(m[1])) continue;
        reads.add(m[1]);
      }
    }
    if (f.endsWith(".rs")) {
      for (const m of text.matchAll(RUST_COMPILE_ENV_READ)) {
        if (!AMBIENT.has(m[1]) && !CARGO_COMPILE_ENV.test(m[1])) reads.add(m[1]);
      }
    }
  }
  const samples = files.filter((f) => ENV_SAMPLE.test(f) && !SKIP.test(f));
  const names = [...reads].sort();
  const shown = `${names.slice(0, 5).join(", ")}${names.length > 5 ? ` and ${names.length - 5} more` : ""}`;
  if (names.length === 0) return { id: "env_sample", label: "Sample env file", found: samples.length ? true : null, detail: samples.length ? `${samples.join(", ")}; the code reads no environment variables of its own` : "the code reads no environment variables of its own" };
  const vars = (n: number) => `${n} environment ${n === 1 ? "variable" : "variables"}`;
  if (samples.length === 0) return { id: "env_sample", label: "Sample env file", found: false, detail: `none, though the code reads ${vars(names.length)} (${shown})` };
  const defined = new Set(samples.flatMap((f) => [...readText(join(tree, f)).matchAll(/^\s*(?:#\s*)?(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/gm)].map((m) => m[1])));
  const missing = names.filter((n) => !defined.has(n));
  const missingShown = `${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""}`;
  return {
    id: "env_sample",
    label: "Sample env file",
    found: missing.length === 0,
    detail: missing.length === 0 ? `${samples.join(", ")} names all ${vars(names.length)} the code reads (${shown})` : `${samples.join(", ")} leaves out ${missing.length} of the ${vars(names.length)} the code reads (${missingShown})`,
  };
}

const NON_PRODUCT_SIGNAL_DIR = /(^|\/)(?:examples?|samples?|demos?|codelabs?|docs?(?:[-._]v?\d+)?|documentation|website)\//i;

function isExcludedSignalPath(f: string, profile: Profile): boolean {
  if (SKIP.test(f) || NON_PRODUCT_SIGNAL_DIR.test(f)) return true;
  if (profile.satellites.some((s) => s.path !== "." && (f === s.path || f.startsWith(`${s.path}/`)))) return true;
  if ((profile.units ?? []).some((u) => u.placement === "excluded" && u.path !== "." && (f === u.path || f.startsWith(`${u.path}/`)))) return true;
  return false;
}

function isolationSignal(tree: string, files: string[], profile: Profile): Signal {
  const hits: string[] = [];
  const check = (where: string, text: string) => {
    const port = text.match(FIXED_PORT);
    if (port) hits.push(`${where} uses fixed port ${port[1]}`);
    const abs = text.match(ABSOLUTE_PATH);
    if (abs) hits.push(`${where} uses the absolute path ${abs[1]}`);
  };
  const activeScopes = (profile.scope?.scopePaths ?? (profile.scope?.scopePath ? [profile.scope.scopePath] : [])).filter((s) => s && s !== ".");
  const inActiveScope = (rel: string) =>
    activeScopes.length === 0 || activeScopes.some((sp) => rel === sp || rel.startsWith(`${sp}/`));
  for (const m of profile.manifests.filter((x) => x.endsWith("package.json") && !isExcludedSignalPath(x, profile) && inActiveScope(x))) {
    const pkg = readPackageJson(join(tree, m.replace(/\/?package\.json$/, "") || "."));
    for (const [name, cmd] of Object.entries(pkg?.scripts ?? {})) check(`${m} scripts.${name}`, cmd);
  }
  if (activeScopes.length === 0) {
    const env = profile.environmentJson;
    if (env?.install) check(`${env.path} install`, env.install);
    if (env?.start) check(`${env.path} start`, env.start);
  }
  const stripNonExecLines = (text: string) =>
    text
      .split("\n")
      .filter((l) => {
        const trimmed = l.trim();
        return !trimmed.startsWith("#") && !/^(?:echo|printf)\b/.test(trimmed);
      })
      .join("\n");
  for (const f of files.filter((x) => (/(^|\/)Makefile$/.test(x) || /^(scripts|\.cursor)\/[^/]+\.sh$/.test(x)) && !isExcludedSignalPath(x, profile) && inActiveScope(x))) check(f, stripNonExecLines(readText(join(tree, f))));
  for (const f of files.filter((x) => /(^|\/)(docker-)?compose[^/]*\.ya?ml$/.test(x) && !isExcludedSignalPath(x, profile) && inActiveScope(x))) {
    for (const port of readText(join(tree, f)).matchAll(new RegExp(COMPOSE_PORT.source, "gm"))) {
      hits.push(`${f} publishes fixed host port ${port[1]}`);
    }
  }
  const unique = [...new Set(hits)];
  return {
    id: "isolation",
    label: "Worktree and port isolation",
    found: unique.length === 0,
    detail: unique.length ? `${unique.slice(0, 5).join("; ")}${unique.length > 5 ? `; and ${unique.length - 5} more` : ""}. Two agents in separate worktrees would collide` : "no fixed ports or machine-specific absolute paths in the setup and scripts",
  };
}

export function targetedSignal(profile: Profile, contract: ContractCommand[]): Signal {
  const comps = profile.components.filter((c) => c.assessed);
  if (comps.length === 0) return { id: "targeted_tests", label: "A way to run one test file", found: null, detail: "no component was assessed" };
  const parts = comps.map((c) => {
    const test = contract.find((k) => k.component === c.id && k.kind === "test") ?? contract.find((k) => k.component === "*" && k.kind === "test");
    const cmdText = test?.command ?? "";
    const scriptMatch = cmdText.match(/^(?:corepack\s+)?(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?([A-Za-z0-9:._-]+)(?:\s|$)/);
    const resolvedScript = scriptMatch && scriptMatch[1] in (c.scripts ?? {}) ? c.scripts[scriptMatch[1]] : undefined;
    const script = resolvedScript ?? c.scripts.test ?? cmdText;
    const hit = TARGETED.find((t) => t.re.test(script) || t.re.test(cmdText));
    return { id: c.id, ok: Boolean(test && hit), text: !test ? `${c.id}: no test command` : hit ? `${c.id}: ${hit.how}` : `${c.id}: its test command shows no way to run one file` };
  });
  return { id: "targeted_tests", label: "A way to run one test file", found: parts.every((p) => p.ok), detail: parts.map((p) => p.text).join("; ") };
}

export function refreshTargetedTestsSignal(audit: { profile: Profile | null; contract: ContractCommand[]; signals?: Signal[] }): void {
  if (!audit.profile) return;
  const fresh = targetedSignal(audit.profile, audit.contract);
  if (!audit.signals) {
    audit.signals = [fresh];
    return;
  }
  const idx = audit.signals.findIndex((s) => s.id === "targeted_tests");
  if (idx >= 0) audit.signals[idx] = fresh;
  else audit.signals.push(fresh);
}

// Ways to start an app and use it as a user would, so an agent can show a change working in it.
const DRIVER_FILES: { re: RegExp; what: string; checkCapture?: boolean }[] = [
  { re: /(^|\/)playwright\.config\.(m?[jt]s|cjs)$/, what: "Playwright config", checkCapture: true },
  { re: /(^|\/)cypress\.config\.(m?[jt]s|cjs)$|(^|\/)cypress\.json$/, what: "Cypress config", checkCapture: true },
  { re: /(^|\/)wdio\.conf\.(m?[jt]s|cjs)$/, what: "WebdriverIO config", checkCapture: true },
  { re: /(^|\/)scripts?\/[^/]*smoke[^/]*\.(sh|m?[jt]s|cjs|py)$/i, what: "smoke script", checkCapture: true },
];
// Unified driver CLIs must live at repo root or under bin/, scripts/, or tools/ (never under src/ or lib/).
const UNIFIED_CLI_FILE = /^(?:(?:(?:packages|apps|services)\/[^/]+\/)?(?:bin|scripts|tools)\/)?(?:anydev|devctl|appctl|app-cli|drive(?:r)?|verify-app)(?:\.(?:sh|bash|m?[jt]s|cjs|py))?$/i;
const UNIFIED_CLI_BIN_OR_SCRIPT = /^(?:anydev|devctl|appctl|app-cli|drive|app:drive|verify:app|dev:cli)$/i;
const UNIFIED_CLI_SIGNAL = /^#!|--help\b|\busage:[ \t]|\b(?:subcommands?|argparse|commander|yargs)\b|process\.argv|\bcase\s+"?\$1"?\s+in\b/im;
const CONTROL_HARNESS_FILE = /(^|\/)(?:\.(?:cursor|claude|agents|github)\/skills\/(control-(?:ui|cli))\/SKILL\.md|(?:scripts|tools|bin)\/[^/]*(control-(?:ui|cli))[^/]*\.(?:sh|bash|m?[jt]s|cjs|py))$/i;
const OFFLINE_CAPTURE_RE = /\b(?:screenshot|screenshots|aria-snapshot|dom-snapshot|walkthrough-artifacts|record-?screen|playwright-cli|control-ui|control-cli)\b|\b(?:screenshot|video|trace)\s*:\s*["']?(?:on|retain-on-failure|only-on-failure|true)\b|\b(?:save|take|write|capture)[_-]?(?:screenshot|snapshot|transcript|recording)\b/i;
const DRIVER_DEPS: Record<string, string> = { "@playwright/test": "Playwright", playwright: "Playwright", cypress: "Cypress", webdriverio: "WebdriverIO", puppeteer: "Puppeteer", "node-pty": "a terminal harness (node-pty)" };
const PY_DRIVERS = /^\s*["']?(pytest-playwright|playwright|selenium|pexpect)\b/im;
const DRIVER_SCRIPT = /^(e2e|test:e2e|smoke|test:smoke)$/;
// What says a component is an app someone runs, rather than a library.
const APP_SCRIPTS = ["start", "dev", "serve", "preview"];
const APP_DEPS = ["next", "react-dom", "vite", "express", "fastify", "koa", "hono", "@nestjs/core", "vue", "svelte", "@angular/core", "electron", "react-native"];
const PY_APPS = /^\s*["']?(fastapi|flask|django|starlette|streamlit)\b/im;

function within(c: { path: string }, f: string): boolean {
  return c.path === "." || f.startsWith(`${c.path}/`);
}

// A `dev` script whose command is a compiler/watcher/runner alias (e.g. `tsc -w`, `nub --conditions ...`,
// `tsup --watch`) rather than a web/app dev server does not turn a library into a runnable app.
const APP_DEV_CMD = /\b(next|nuxt|vite|astro|svelte|remix|webpack|parcel|storybook|electron|expo|react-native|nodemon|uvicorn|gunicorn|flask|django|manage\.py|rails|nest|wrangler|netlify|vercel)\b/i;

function appSurface(tree: string, files: string[], c: Profile["components"][number], contract: ContractCommand[]): string | null {
  const isJs = c.language === "js" || c.language === "ts";
  if (isJs) {
    const dir = c.path === "." ? tree : join(tree, c.path);
    const pkg = readPackageJson(dir);
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
    const dep = APP_DEPS.find((d) => d in deps);
    const script = APP_SCRIPTS.find((s) => {
      const cmd = pkg?.scripts?.[s];
      if (!cmd) return false;
      if (s === "dev" && !dep && !APP_DEV_CMD.test(cmd)) return false;
      return true;
    });
    if (script) return `a \`${script}\` script`;
    if (dep) return `it depends on ${dep}`;
  }
  if (contract.some((k) => k.component === c.id && k.kind === "start")) return "a start command";
  if (c.language === "py") {
    const manifests = ["pyproject.toml", "requirements.txt"].map((m) => (c.path === "." ? m : `${c.path}/${m}`)).filter((m) => files.includes(m));
    for (const m of manifests) {
      const raw = readText(join(tree, m));
      const ownName = m.endsWith("pyproject.toml") ? raw.match(/^\s*name\s*=\s*["']([^"']+)["']/m)?.[1]?.toLowerCase() : undefined;
      const runtimeDeps = m.endsWith("pyproject.toml") ? extractPyprojectRuntimeDeps(raw) : raw;
      const hit = runtimeDeps.match(PY_APPS)?.[1];
      if (hit && hit.toLowerCase() !== ownName) return `it depends on ${hit}`;
    }
    if (files.includes(c.path === "." ? "manage.py" : `${c.path}/manage.py`)) return "a Django manage.py";
  }
  return null;
}

const DRIVE_STUB_BODY = /^(?:no app-driving|this repository has no standalone runtime app surface)/i;

// Returns true when a verify skill's `## Drive` section contains concrete steps or commands rather
// than a generated stub placeholder.
export function hasConcreteDriveSection(markdown: string): boolean {
  const lines = markdown.split("\n");
  const start = lines.findIndex((l) => /^#+\s*Drive\b/.test(l));
  if (start < 0) return false;
  const bodyLines: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,6}\s+/.test(lines[i])) break;
    bodyLines.push(lines[i]);
  }
  const body = bodyLines.join("\n").trim();
  if (!body || DRIVE_STUB_BODY.test(body)) return false;
  return /```|^\s*(?:[-*+]|\d+[.)])\s+\S|https?:\/\/|localhost|127\.0\.0\.1|\b(?:curl|playwright|cypress|smoke|anydev|control-ui|control-cli)\b/im.test(body) || body.length >= 20;
}

export interface DetectedDriver {
  path: string;
  what: string;
  tier: "strong" | "scripted" | "weak";
  offlineCapture?: boolean;
  componentId?: string;
}

// Each driver found, and where: a file under a component applies to it, one outside every
// component (a root config, a repo-level verify skill) to all of them.
function drivers(tree: string, files: string[], profile: Profile, policy: LoadedPolicy | null = null): DetectedDriver[] {
  const out: DetectedDriver[] = [];
  const seenPaths = new Set<string>();
  const push = (d: DetectedDriver) => {
    const key = `${d.componentId ?? ""}:${d.path}:${d.what}`;
    if (seenPaths.has(key)) return;
    seenPaths.add(key);
    out.push(d);
  };

  if (policy?.policy?.components) {
    const wildDrive = policy.policy.components["*"]?.driveCommand;
    if (wildDrive) {
      const cap = OFFLINE_CAPTURE_RE.test(wildDrive);
      push({ path: POLICY_FILE, what: `declared driveCommand (\`${wildDrive}\`)${cap ? ", offline capture ready" : ""}`, tier: "strong", offlineCapture: cap });
    }
    for (const c of profile.components.filter((x) => x.assessed)) {
      const ownDrive = policy.policy.components[c.id]?.driveCommand;
      if (ownDrive) {
        const cap = OFFLINE_CAPTURE_RE.test(ownDrive);
        push({ path: c.path === "." ? POLICY_FILE : `${c.path}/${POLICY_FILE}`, componentId: c.id, what: `declared driveCommand (\`${ownDrive}\`)${cap ? ", offline capture ready" : ""}`, tier: "strong", offlineCapture: cap });
      }
    }
  }

  for (const v of verifySkills(files)) {
    const text = readText(join(tree, v.path));
    const drives = v.features > 0 || hasConcreteDriveSection(text);
    if (drives) {
      push({
        path: v.path,
        what: v.features ? `a verify skill with a feature map of ${v.features} ${v.features === 1 ? "feature" : "features"}` : "a verify skill with a Drive section",
        tier: v.features > 0 ? "strong" : "scripted",
        offlineCapture: v.features > 0 || OFFLINE_CAPTURE_RE.test(text),
      });
    }
  }

  const SKIP_DRIVER_DIR = /(^|\/)(node_modules|dist|build|vendor|fixtures?|testdata|obj|target|\.git)\//;
  for (const f of files.filter((x) => !SKIP_DRIVER_DIR.test(x))) {
    const ctrl = f.match(CONTROL_HARNESS_FILE);
    if (ctrl) {
      const kind = (ctrl[2] ?? ctrl[3] ?? "control-ui").toLowerCase();
      const text = readText(join(tree, f));
      const cap = OFFLINE_CAPTURE_RE.test(text);
      push({
        path: f,
        what: `${kind === "control-cli" ? "control-cli terminal harness" : "control-ui harness"}${cap ? ", offline capture ready" : ""}`,
        tier: "strong",
        offlineCapture: cap,
      });
      continue;
    }
    if (UNIFIED_CLI_FILE.test(f) && !isTestFile(f)) {
      const text = readText(join(tree, f));
      if (UNIFIED_CLI_SIGNAL.test(text)) {
        const cap = OFFLINE_CAPTURE_RE.test(text);
        push({
          path: f,
          what: `anydev-style unified driver CLI${cap ? ", offline capture ready" : ""}`,
          tier: "strong",
          offlineCapture: cap,
        });
        continue;
      }
    }
    if (SKIP.test(f)) continue;
    const hit = DRIVER_FILES.find((d) => d.re.test(f));
    if (hit) {
      const text = hit.checkCapture ? readText(join(tree, f)) : "";
      const cap = hit.checkCapture ? OFFLINE_CAPTURE_RE.test(text) : false;
      push({
        path: f,
        what: `${hit.what}${cap ? ", offline capture ready" : ""}`,
        tier: "scripted",
        offlineCapture: cap,
      });
    }
  }

  for (const m of profile.manifests.filter((x) => /(^|\/)package\.json$/.test(x))) {
    const dirRel = m.replace(/\/?package\.json$/, "") || ".";
    const pkg = readPackageJson(join(tree, dirRel));
    const binEntries = typeof pkg?.bin === "string" ? [[pkg.name ?? "cli", pkg.bin]] : Object.entries((pkg?.bin as Record<string, string> | undefined) ?? {});
    const driverBin = binEntries.find(([name]) => UNIFIED_CLI_BIN_OR_SCRIPT.test(name));
    if (driverBin) {
      const targetRel = dirRel === "." ? driverBin[1].replace(/^\.\//, "") : `${dirRel}/${driverBin[1].replace(/^\.\//, "")}`;
      const targetText = files.includes(targetRel) ? readText(join(tree, targetRel)) : "";
      const cap = OFFLINE_CAPTURE_RE.test(targetText);
      push({ path: m, what: `anydev-style unified driver CLI (\`${driverBin[0]}\`)${cap ? ", offline capture ready" : ""}`, tier: "strong", offlineCapture: cap });
    }
    const cliScript = Object.entries(pkg?.scripts ?? {}).find(([name, cmd]) => UNIFIED_CLI_BIN_OR_SCRIPT.test(name) || /\b(?:control-ui|control-cli|playwright-cli)\b/i.test(cmd));
    if (cliScript) {
      const isControl = /\b(control-(?:ui|cli))\b/i.exec(cliScript[1])?.[1]?.toLowerCase();
      const cap = OFFLINE_CAPTURE_RE.test(cliScript[1]);
      push({
        path: m,
        what: isControl
          ? `${isControl === "control-cli" ? "control-cli terminal harness" : "control-ui harness"} via \`${cliScript[0]}\` script${cap ? ", offline capture ready" : ""}`
          : `unified driver script \`${cliScript[0]}\`${cap ? ", offline capture ready" : ""}`,
        tier: "strong",
        offlineCapture: cap,
      });
    }
    const script = Object.entries(pkg?.scripts ?? {}).find(([name, cmd]) => DRIVER_SCRIPT.test(name) || /\b(playwright|cypress|wdio)\b/.test(cmd));
    if (script) {
      const cap = OFFLINE_CAPTURE_RE.test(script[1]);
      push({ path: m, what: `the \`${script[0]}\` script${cap ? ", offline capture ready" : ""}`, tier: "scripted", offlineCapture: cap });
    }
    const hasDirDriver = out.some((d) => dirRel === "." ? !d.path.includes("/") || d.path === m : d.path.startsWith(`${dirRel}/`));
    const deps = { ...pkg?.dependencies, ...pkg?.devDependencies };
    const dep = Object.keys(DRIVER_DEPS).find((d) => d in deps);
    if (dep && !hasDirDriver && !script && !cliScript && !driverBin) {
      const isPty = dep === "node-pty";
      push({
        path: m,
        what: isPty ? DRIVER_DEPS[dep] : `${DRIVER_DEPS[dep]} (bare dependency only — weak; add config, specs, or a driver CLI)`,
        tier: isPty ? "scripted" : "weak",
      });
    }
  }
  for (const m of files.filter((x) => /(^|\/)(pyproject\.toml|requirements[^/]*\.txt)$/.test(x) && !SKIP.test(x))) {
    const dirRel = m.includes("/") ? m.slice(0, m.lastIndexOf("/")) : ".";
    const hasDirDriver = out.some((d) => (dirRel === "." ? true : d.path.startsWith(`${dirRel}/`)));
    const hit = readText(join(tree, m)).match(PY_DRIVERS)?.[1];
    if (hit && !hasDirDriver) {
      const isPty = hit === "pexpect";
      const name = isPty ? "a terminal harness (pexpect)" : hit === "selenium" ? "Selenium" : "Playwright";
      push({
        path: m,
        what: isPty ? name : `${name} (bare dependency only — weak; add specs or a driver CLI)`,
        tier: isPty ? "scripted" : "weak",
      });
    }
  }
  return out;
}

export function instructionContextBudgetSignal(tree: string, files: string[]): Signal {
  // Scope always-loaded context budget to Cursor-loaded root files and alwaysApply .cursor/rules/
  // (excluding other harnesses such as .github/copilot-instructions.md). Deduplicate symlinked,
  // byte-identical, or single-line `@<file>` import-pointer mirrors (such as CLAUDE.md -> @AGENTS.md)
  // so shared files are counted once.
  const rootFiles = ["AGENTS.md", "CLAUDE.md", ".cursorrules"].filter((f) => files.includes(f));
  const ruleFiles = files.filter((f) => /^\.cursor\/rules\/.+\.(?:mdc|md)$/i.test(f));

  const alwaysRuleEntries: { path: string; body: string }[] = [];
  let conditionalRules = 0;

  for (const f of ruleFiles) {
    const raw = readText(join(tree, f));
    const fm = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    const fmText = fm?.[1] ?? "";
    const body = fm ? raw.slice(fm[0].length) : raw;
    // In Cursor, only rules with explicit `alwaysApply: true` in frontmatter are loaded on every turn;
    // files with `alwaysApply: false`, globs/description, or no frontmatter are manual or conditional.
    const explicitAlways = Boolean(fm) && /^\s*alwaysApply\s*:[ \t]*["']?true["']?(?:[ \t]*#[^\r\n]*)?[ \t]*$/im.test(fmText);
    if (explicitAlways) {
      alwaysRuleEntries.push({ path: f, body });
    } else {
      conditionalRules++;
    }
  }

  const candidatePaths = new Set<string>([...rootFiles, ...alwaysRuleEntries.map((r) => r.path)]);
  const alwaysLoaded: { path: string; words: number; isRule: boolean }[] = [];
  const seenRealPaths = new Set<string>();
  const seenHashes = new Set<string>();
  let dedupedCount = 0;

  const isImportPointerToCounted = (relPath: string, body: string): boolean => {
    const trimmed = body.trim();
    const m = trimmed.match(/^@([^\s]+)$/);
    if (!m) return false;
    const target = m[1].replace(/^\.\//, "");
    return target !== relPath && candidatePaths.has(target);
  };

  const tryCount = (relPath: string, body: string, isRule: boolean): void => {
    if (isImportPointerToCounted(relPath, body)) {
      dedupedCount++;
      return;
    }
    const full = join(tree, relPath);
    let real = full;
    try {
      real = realpathSync(full);
    } catch {
      // Keep logical path if realpath fails.
    }
    const digest = sha256(body.trim());
    if (seenRealPaths.has(real) || seenHashes.has(digest)) {
      dedupedCount++;
      return;
    }
    seenRealPaths.add(real);
    seenHashes.add(digest);
    alwaysLoaded.push({ path: relPath, words: wordCount(body), isRule });
  };

  for (const f of rootFiles) {
    tryCount(f, readText(join(tree, f)), false);
  }
  for (const r of alwaysRuleEntries) {
    tryCount(r.path, r.body, true);
  }

  const label = "Always-loaded instruction context budget";
  if (alwaysLoaded.length === 0) {
    return {
      id: "instruction_context_budget",
      label,
      found: null,
      detail:
        conditionalRules > 0
          ? `0 always-loaded instruction files (${conditionalRules} scoped/conditional .cursor/rules/ ${conditionalRules === 1 ? "file" : "files"})`
          : "no always-loaded instruction files at root or in .cursor/rules/",
    };
  }

  const fmtWords = (n: number) => `${n} ${n === 1 ? "word" : "words"}`;
  const totalWords = alwaysLoaded.reduce((s, x) => s + x.words, 0);
  const rootEntries = alwaysLoaded.filter((x) => !x.isRule);
  const alwaysRules = alwaysLoaded.filter((x) => x.isRule);
  const rulesWords = alwaysRules.reduce((s, x) => s + x.words, 0);
  const parts: string[] = rootEntries.map((r) => `${r.path}: ${fmtWords(r.words)}`);
  if (alwaysRules.length > 0) {
    parts.push(`${alwaysRules.length} always-applied .cursor/rules/ ${alwaysRules.length === 1 ? "file" : "files"}: ${fmtWords(rulesWords)}`);
  }
  const extraNotes: string[] = [];
  if (dedupedCount > 0) extraNotes.push(`${dedupedCount} duplicate/symlinked ${dedupedCount === 1 ? "file" : "files"} deduplicated`);
  if (conditionalRules > 0) extraNotes.push(`${conditionalRules} scoped/conditional rule ${conditionalRules === 1 ? "file" : "files"} excluded`);
  const extraSuffix = extraNotes.length > 0 ? `; ${extraNotes.join("; ")}` : "";
  const overWords = totalWords > ALWAYS_LOADED_WORD_BUDGET;
  const overCount = alwaysRules.length > MAX_ALWAYS_APPLIED_RULES;
  const overBudget = overWords || overCount;
  const reason = overWords
    ? `over ${ALWAYS_LOADED_WORD_BUDGET}-word budget`
    : `over ${MAX_ALWAYS_APPLIED_RULES} always-applied rules`;

  return {
    id: "instruction_context_budget",
    label,
    found: !overBudget,
    detail: overBudget
      ? `${totalWords} always-loaded ${totalWords === 1 ? "word" : "words"} across ${alwaysLoaded.length} ${alwaysLoaded.length === 1 ? "file" : "files"} (${reason}; ${parts.join(", ")}${extraSuffix}); trim or ablate always-applied rules, scope them with globs, or promote mechanical rules to lint/CI`
      : `${totalWords} always-loaded ${totalWords === 1 ? "word" : "words"} across ${alwaysLoaded.length} ${alwaysLoaded.length === 1 ? "file" : "files"} (${parts.join(", ")}${extraSuffix})`,
  };
}

export function suppressionHygieneSignal(tree: string, files: string[], profile: Profile): Signal {
  const activeScopes = (profile.scope?.scopePaths ?? (profile.scope?.scopePath ? [profile.scope.scopePath] : [])).filter((s) => s && s !== ".");
  const inActiveScope = (rel: string) =>
    activeScopes.length === 0 || activeScopes.some((sp) => rel === sp || rel.startsWith(`${sp}/`));
  const productFiles = files.filter(
    (f) => PRODUCT_SOURCE_EXT.test(f) && !isTestFile(f) && !isNonProductPath(f) && !isExcludedSignalPath(f, profile) && !isGeneratedPath(f) && inActiveScope(f),
  );

  const label = "Inline suppression hygiene";
  if (productFiles.length === 0) {
    return { id: "suppression_hygiene", label, found: null, detail: "no non-test product source files scanned" };
  }

  let scannedFiles = 0;
  let productLines = 0;
  let total = 0;
  let filesWith = 0;
  const byKind = new Map<string, number>();

  for (const f of productFiles) {
    const raw = readText(join(tree, f));
    if (hasGeneratedHeader(raw)) continue;
    scannedFiles++;
    const lines = raw.split("\n");
    let fileHits = 0;
    for (const line of lines) {
      if (line.trim().length > 0) productLines++;
      const hits = findInlineSuppressions(line, f);
      for (const h of hits) {
        total++;
        fileHits++;
        byKind.set(h.kind, (byKind.get(h.kind) ?? 0) + 1);
      }
    }
    if (fileHits > 0) filesWith++;
  }

  if (scannedFiles === 0 || productLines === 0) {
    return { id: "suppression_hygiene", label, found: null, detail: "no non-empty product source lines scanned" };
  }

  const perKloc = Math.round((total / productLines) * 10000) / 10;
  const highDensity = total >= HIGH_SUPPRESSION_MIN_COUNT && perKloc >= HIGH_SUPPRESSION_PER_KLOC;
  if (total === 0) {
    return {
      id: "suppression_hygiene",
      label,
      found: true,
      detail: `0 inline lint/type suppressions across ${scannedFiles} product source ${scannedFiles === 1 ? "file" : "files"} (${productLines} lines)`,
    };
  }

  const breakdown = [...byKind.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 4)
    .map(([k, n]) => `${k}: ${n}`)
    .join(", ");

  return {
    id: "suppression_hygiene",
    label,
    found: !highDensity,
    detail: highDensity
      ? `${total} inline lint/type suppressions across ${filesWith} ${filesWith === 1 ? "file" : "files"} (${perKloc}/1k lines — high density; ${breakdown}); fix root causes or tighten lint/type rules instead of adding inline overrides`
      : `${total} inline lint/type ${total === 1 ? "suppression" : "suppressions"} across ${filesWith} ${filesWith === 1 ? "file" : "files"} (${perKloc}/1k lines; ${breakdown})`,
  };
}

// Matches CI test invocations (e.g. `npm test`, `pytest`, `go test`, `node --test`, `tox`, `nox`)
// while excluding JS/TS RegExp `.test(...)` method calls and `.test.` filename suffixes.
const CI_TEST_SIGNAL = /(?<![.\w$])(?:\b(?:pytest|vitest|jest|mocha|rspec|phpunit|unittest|nextest|tox|nox)\b|\btest\b(?!\s*\())/;

export function ciMentionsTests(text: string): boolean {
  return CI_TEST_SIGNAL.test(text);
}

export function staticSignals(
  tree: string,
  profile: Profile,
  contract: ContractCommand[],
  policy: LoadedPolicy | null = null,
  providedFiles?: string[],
): Signal[] {
  // The installed copy of this skill reads its own SA_READINESS_* settings; that is not the repo's code.
  const files = (providedFiles ?? listFiles(tree, { includeHidden: true })).filter((f) => !ownSkillPath(f));
  const ciHasTests = profile.ciFiles.some((f) => /(?:^|\/)tests?\.ya?ml$/i.test(f) || ciMentionsTests(readText(join(tree, f))));
  const ci: Signal = profile.ciFiles.length
    ? { id: "ci", label: "CI config", found: true, detail: `${profile.ciFiles.slice(0, 3).join(", ")}${profile.ciFiles.length > 3 ? ` and ${profile.ciFiles.length - 3} more` : ""}${ciHasTests ? ", and it runs tests" : ", though none of it mentions tests"}` }
    : { id: "ci", label: "CI config", found: false, detail: "no GitHub Actions, GitLab CI, CircleCI or Buildkite config" };
  const agentsMd = files.find((f) => f === "AGENTS.md");
  const words = agentsMd ? wordCount(readText(join(tree, agentsMd))) : 0;
  const length: Signal = agentsMd
    ? { id: "agents_md_length", label: "AGENTS.md length", found: words <= LONG_AGENTS_MD, detail: `${words} words${words > LONG_AGENTS_MD ? `, over ${LONG_AGENTS_MD}; agents load all of it on every task` : ""}` }
    : { id: "agents_md_length", label: "AGENTS.md length", found: null, detail: "no AGENTS.md at the root" };
  const contextBudget = instructionContextBudgetSignal(tree, files);
  const suppressions = suppressionHygieneSignal(tree, files, profile);
  const drive = scoreDriveApp(tree, profile, contract, policy, files).signal;
  return [ci, targetedSignal(profile, contract), envSignal(tree, files), isolationSignal(tree, files, profile), length, contextBudget, suppressions, drive];
}

export interface DriveAppScore {
  signal: Signal;
  score: number | null;
  applicableApps: string[];
  drivenApps: string[];
  undriven: { id: string; surface: string }[];
  exemptLibraries: string[];
  drivers: DetectedDriver[];
}

// Scores the Drive-the-app signal using archetype classification (exempting pure libraries) and
// verifying that every runnable service/app component has a concrete scripted driver or verify
// skill Drive section.
export function scoreDriveApp(
  tree: string,
  profile: Profile,
  contract: ContractCommand[],
  policy: LoadedPolicy | null = null,
  providedFiles?: string[],
): DriveAppScore {
  const files = (providedFiles ?? listFiles(tree, { includeHidden: true })).filter((f) => !ownSkillPath(f));
  const label = "A scripted way to drive the app";
  const archetypes = classifyProfileArchetypes(tree, profile, files, contract, policy);
  const comps = profile.components.filter((c) => c.assessed);
  if (comps.length === 0) {
    return {
      signal: { id: "drive_app", label, found: null, detail: "no component was assessed" },
      score: null,
      applicableApps: [],
      drivenApps: [],
      undriven: [],
      exemptLibraries: [],
      drivers: [],
    };
  }
  const found = drivers(tree, files, profile, policy);
  const owner = (path: string) => comps.filter((c) => c.path !== "." && within(c, path)).sort((a, b) => b.path.length - a.path.length)[0];
  const isDriven = (c: (typeof comps)[number]) =>
    Boolean(componentPolicy(policy, c.id).driveCommand) ||
    found.some((d) => (d.componentId ? d.componentId === c.id : within(c, d.path) || !owner(d.path)));

  const exemptLibraries: string[] = [];
  const exemptClis: string[] = [];
  const applicableApps: string[] = [];
  const drivenApps: string[] = [];
  const undriven: { id: string; surface: string }[] = [];

  for (const c of comps) {
    const cls = archetypes[c.id];
    const surface = appSurface(tree, files, c, contract);
    const hasExplicitLibrarySignal = cls?.source === "policy" || (cls?.signals.some((s) => s !== "no server, app, or CLI entry points detected") ?? false);
    if (cls?.exempt === "library_component" && (hasExplicitLibrarySignal || surface === null)) {
      exemptLibraries.push(c.id);
      continue;
    }
    if (cls?.archetype === "cli" && surface === null) {
      exemptClis.push(c.id);
      continue;
    }
    const runnable = cls?.archetype === "service" || cls?.archetype === "app" || surface !== null;
    if (!runnable) continue;
    applicableApps.push(c.id);
    if (isDriven(c)) drivenApps.push(c.id);
    else undriven.push({ id: c.id, surface: surface ?? cls?.signals[0] ?? cls?.archetype ?? "app" });
  }

  const shown = found.slice(0, 4).map((d) => `${d.what} (${d.path})`).join("; ") + (found.length > 4 ? `; and ${found.length - 4} more` : "");
  const gaps = undriven.map((u) => `${u.id} (${u.surface})`).join(", ");
  const signal: Signal =
    found.length === 0 && applicableApps.length === 0
      ? {
          id: "drive_app",
          label,
          found: null,
          detail:
            exemptLibraries.length > 0 && exemptClis.length === 0 && exemptLibraries.length === comps.length
              ? "no app to drive: every assessed component is an exempt pure library"
              : exemptClis.length > 0 && exemptLibraries.length === 0 && exemptClis.length === comps.length
                ? "no app to drive: every assessed component is a CLI (optional: add a control-cli or PTY terminal harness for interactive flows)"
                : exemptLibraries.length > 0 || exemptClis.length > 0
                  ? "no app to drive: every assessed component is a library or CLI"
                  : "no app to drive: no component has a start, dev, serve or preview script, a start command or a web framework",
        }
      : found.length === 0
        ? {
            id: "drive_app",
            label,
            found: false,
            detail: `none: no unified driver CLI, policy driveCommand, control-ui/control-cli harness, Playwright/Cypress/WebdriverIO specs, verify skill, smoke script or terminal harness, though there is an app to run in ${gaps}`,
            undriven,
          }
        : {
            id: "drive_app",
            label,
            found: undriven.length === 0,
            detail: `${shown}${undriven.length ? `; none for ${gaps}` : ""}`,
            ...(undriven.length ? { undriven } : {}),
          };

  const score = applicableApps.length === 0 ? null : drivenApps.length / applicableApps.length;
  return {
    signal,
    score,
    applicableApps,
    drivenApps,
    undriven,
    exemptLibraries,
    drivers: found,
  };
}
