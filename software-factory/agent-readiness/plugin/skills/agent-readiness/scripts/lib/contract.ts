import { isAbsolute, join, normalize, relative } from "node:path";
import { LANGUAGES, ecosystemOf, languageOf } from "./languages/index.ts";
import type { ContractContext, SharedRootHooks, ToolchainCopy, ToolSetup } from "./languages/language.ts";
import { POETRY_ENV, VENV, poetryVersion, testGroups, venvBinOf } from "./languages/python.ts";
import { bundleGemfileOfCommand, rubyLockfileFor } from "./languages/ruby.ts";
import type { Rubric } from "./rubric.ts";
import type { CommandKind, Component, ContractCommand, PackageManager, Profile, SafetyFinding } from "./types.ts";
import { containedPath, exists, fail, readText } from "./util.ts";
import { ciCommands, ciEnvFor, ciTestScript, scriptCalled } from "./plan/ci.ts";
import type { CiCommand } from "./plan/ci.ts";
import { DELEGATES, readPackageJson } from "./profile.ts";
import { HOME_DIR } from "./container.ts";

export { POETRY_ENV, VENV, poetryVersion, testGroups };
export { nodeMajor, rootTestRunner } from "./languages/node.ts";
export { requiredPython } from "./languages/python.ts";
export type { ToolchainCopy, ToolSetup };

// The ecosystem's frozen install, from its language file.
function frozenInstall(pm: Profile["packageManager"], tree: string, path: string, ignoreScripts: boolean, ci?: CiCommand[]): { command: string; reason: string } {
  return ecosystemOf(pm)?.install(tree, path, { ignoreScripts, ci }) ?? { command: "true", reason: "no package manager found" };
}

// A component a language file's replay hooks install, build and test in an image of its own.
export function hooked(c: Component) {
  return languageOf(c.language)?.replay;
}

// A component that shares the repo root's install and image unless it has a lockfile of its own.
function sharedOf(c: Component): SharedRootHooks | undefined {
  return languageOf(c.language)?.sharedRoot;
}

const SHARED = LANGUAGES.filter((l) => l.sharedRoot);

// The toolchains the components one image runs use: the shared-root languages' checks for the
// package managers they name, then each hooked component's own.
function doctorCommand(profile: Profile, comps: Component[]): string {
  const pms = new Set(comps.map((c) => c.packageManager ?? profile.packageManager).filter((x): x is PackageManager => Boolean(x)));
  const parts = SHARED.flatMap((l) => l.sharedRoot!.doctor(pms, comps));
  for (const c of comps) {
    const doctor = hooked(c)?.doctor;
    if (doctor && !parts.includes(doctor)) parts.push(doctor);
  }
  return parts.length ? parts.join(" && ") : SHARED.find((l) => l.sharedRoot!.fallback)!.sharedRoot!.fallback!.doctor;
}

// The script a command runs, so `pnpm test` and `corepack pnpm run test` count as one command.
function scriptOf(command: string): string | null {
  const m = command.trim().replace(/^corepack\s+/, "").match(/^(npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)(\s|$)/);
  if (!m) return null;
  return ["install", "ci", "add", "exec", "dlx", "x"].includes(m[2]) ? null : m[2];
}

// Lint and format commands that rewrite files when asked to: `biome check --write`, `eslint --fix`,
// `prettier --write`, `ruff format`. A check has to leave the code as it found it, or it rewrites
// the copy that faults are planted in and passes because it fixed what it should have reported.
const WRITE_FLAG = /^(--fix|--write|--unsafe-fixes|--apply|--apply-unsafe|--fix-type(=.*)?)$/;
const LAUNCHERS = new Set(["npx", "bunx", "pnpx"]);
const LAUNCHER_PAIRS = /^(pnpm|yarn|npm|bun) (exec|dlx|x)$|^(uv|poetry|pdm|hatch|pipenv) run$|^python3? -m$/;
const SEPARATOR = /(\s*(?:&&|\|\||;|\|)\s*)/;
const MAX_SCRIPT_DEPTH = 4;

export interface CheckOnly {
  command: string;
  // What changed, for the reason: "without --write", "ruff format with --check".
  changes: string[];
}

function toolAt(words: string[]): number {
  let i = 0;
  while (i < words.length) {
    if (/^[A-Za-z_]\w*=/.test(words[i]) || LAUNCHERS.has(words[i])) i++;
    else if (i + 1 < words.length && LAUNCHER_PAIRS.test(`${words[i]} ${words[i + 1]}`)) i += 2;
    else if (i > 0 && (words[i].startsWith("-") || words[i] === "--")) i++;
    else break;
  }
  return i;
}

function toolName(word: string | undefined): string {
  return (word ?? "").replace(/^@biomejs\//, "").split("/").pop()!.replace(/@[^@]*$/, "");
}

// One command with its write flags removed, or switched to the tool's check mode.
function checkOnlySegment(segment: string, changes: string[]): string {
  const words = segment.trim().split(/\s+/).filter(Boolean);
  const at = toolAt(words);
  const tool = toolName(words[at]);
  const has = (...flags: string[]) => words.some((w) => flags.includes(w));
  const out: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i];
    if (i <= at) {
      out.push(w);
      continue;
    }
    if (WRITE_FLAG.test(w) || (tool === "biome" && w === "--unsafe") || (tool === "prettier" && w === "-w")) {
      if (tool === "prettier" && !has("--check", "-c", "--list-different", "-l") && !out.includes("--check")) {
        out.push("--check");
        changes.push("prettier with --check");
      }
      changes.push(`without ${w}`);
      if (w === "--fix-type") i++;
      continue;
    }
    out.push(w);
  }
  const sub = out[at + 1];
  const insert = (flag: string, after: number) => {
    if (has("--version", "-V", "--help", "-h")) return;
    out.splice(after + 1, 0, flag);
    changes.push(`${words.slice(at, after + 1).join(" ")} with ${flag}`);
  };
  const rename = (to: string) => {
    changes.push(`${tool} ${to} instead of ${tool} ${sub}`);
    out[at + 1] = to;
  };
  if (tool === "ruff" && sub === "format" && !has("--check", "--diff")) insert("--check", at + 1);
  if (tool === "black" && !has("--check", "--diff")) insert("--check", at);
  if (tool === "isort" && !has("--check", "--check-only", "-c", "--diff")) insert("--check-only", at);
  if (tool === "dprint" && sub === "fmt") rename("check");
  if (tool === "sqlfluff" && sub === "fix") rename("lint");
  if (tool === "cargo" && sub === "fmt" && !has("--check")) insert("--check", at + 1);
  if (tool === "cargo" && /^\+\S+$/.test(sub) && words[at + 2] === "fmt" && !has("--check")) insert("--check", at + 2);
  if (tool === "rustfmt" && !has("--check")) insert("--check", at);
  return out.join(" ");
}

// Inlines calls to the package's own scripts, so a flag behind `npm run lint:fix` is seen too.
function expandScripts(body: string, scripts: Record<string, string>, depth: number): string {
  if (depth > MAX_SCRIPT_DEPTH) return body;
  const parts = body.split(SEPARATOR);
  return parts
    .map((part, i) => {
      if (i % 2 === 1) return part;
      const script = scriptOf(part);
      if (!script || !(script in scripts)) return part;
      const rest = part.trim().replace(/^corepack\s+/, "").split(/\s+/);
      const extra = rest.slice(rest.indexOf(script) + 1).filter((w, j) => !(j === 0 && w === "--"));
      const inner = expandScripts([scripts[script], ...extra].join(" "), scripts, depth + 1);
      return parts.length > 1 && SEPARATOR.test(inner) ? `(${inner})` : inner;
    })
    .join("");
}

function execIn(pm: string | null, body: string): string {
  const quoted = `'${body.replace(/'/g, `'\\''`)}'`;
  if (pm === "pnpm") return `corepack pnpm exec sh -c ${quoted}`;
  if (pm === "yarn") return `corepack yarn exec sh -c ${quoted}`;
  return `npm exec -c ${quoted}`;
}

// The same check with every write flag removed. A script call is inlined and run with the
// package's binaries on PATH, as `npm run` would; anything else is rewritten in place. The command
// comes back unchanged when nothing in it writes.
export function checkOnly(command: string, scripts: Record<string, string>, pm: string | null): CheckOnly {
  const changes: string[] = [];
  const viaScript = scriptOf(command) !== null;
  const body = viaScript ? expandScripts(command, scripts, 0) : command;
  const rewritten = body
    .split(SEPARATOR)
    .map((part, i) => (i % 2 === 1 ? part : part.replace(/^(\s*\(*)(.*?)(\)*\s*)$/, (_m, open: string, inner: string, close: string) => open + checkOnlySegment(inner, changes) + close)))
    .join("");
  if (changes.length === 0) return { command, changes };
  return { command: viaScript ? execIn(pm, rewritten) : rewritten, changes: [...new Set(changes)] };
}

export function checkOnlyCommand(cmd: ContractCommand, scripts: Record<string, string>, pm: string | null): ContractCommand {
  if (cmd.kind !== "lint" && cmd.kind !== "typecheck") return cmd;
  const safe = checkOnly(cmd.command, scripts, pm);
  if (safe.changes.length === 0) return cmd;
  return { ...cmd, command: safe.command, declared: cmd.command, reason: `${cmd.reason}; run check-only (${safe.changes.join(", ")}) so it can't rewrite the code` };
}

export function hasNetworkPipedHook(findings: SafetyFinding[]): boolean {
  return findings.some((f) => f.kind === "network_piped" && LANGUAGES.some((l) => l.checks.manifestScripts?.manifest(f.file)));
}

export function discoverContract(profile: Profile, tree: string, rubric: Rubric, safety: SafetyFinding[]): ContractCommand[] {
  const cmds: ContractCommand[] = [];
  const timeout = rubric.budgets.commandTimeoutSec;
  const pm = profile.packageManager;
  const assessed = profile.components.filter((c) => c.assessed);
  if (assessed.length === 0) return cmds;
  // One doctor per image: the repo's image proves the toolchains of the components that run in it,
  // and each other image proves its own component's.
  const plan = imagePlan(profile, tree);
  const inRepoImage = assessed.filter((c) => plan[0].components.includes(c.id));
  if (inRepoImage.length) cmds.push({ id: "cmd-repo-doctor", kind: "doctor", component: "*", cwd: inRepoImage.length === 1 ? inRepoImage[0].path : ".", command: doctorCommand(profile, inRepoImage), source: "readiness", reason: "the toolchains the assessed components use are present", timeoutSec: 60 });
  for (const g of plan.slice(1)) {
    for (const c of assessed.filter((x) => g.components.includes(x.id))) cmds.push({ id: `cmd-${c.id}-doctor`, kind: "doctor", component: c.id, cwd: c.path, command: doctorCommand(profile, [c]), source: "readiness", reason: `the toolchain ${c.id} uses is present`, timeoutSec: 60 });
  }
  let ciRead: ReturnType<typeof ciCommands> | null = null;
  const ci = () => (ciRead ??= ciCommands(tree, profile.ciFiles ?? []));
  const ignoreScripts = hasNetworkPipedHook(safety);
  const hookNote = ignoreScripts ? "; install hooks skipped because one pipes the network into a shell" : "";
  const own = assessed.filter((c) => hooked(c));
  const standalone = assessed.filter((c) => !hooked(c) && c.packageManager && c.path !== ".");
  const shared = assessed.filter((c) => !own.includes(c) && !standalone.includes(c));
  const declared = profile.environmentJson?.install;
  const expandDeclaredText = (cmd: string): string => {
    const parts = [cmd];
    for (const m of cmd.matchAll(/(?:^|[\s;&|])(?:\.\/)?((?:\.cursor|scripts?)\/[\w./-]+\.(?:sh|bash|zsh))/g)) {
      try {
        const p = containedPath(tree, [m[1]], ".cursor/environment.json");
        if (exists(p)) parts.push(readText(p));
      } catch {
        continue;
      }
    }
    return parts.join("\n");
  };
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const mentionsPath = (text: string, p: string): boolean => {
    const norm = p.replace(/^\.\/|\/+$/g, "");
    if (!norm || norm === ".") return false;
    return new RegExp(`(?:^|[\\s/"'=:(\`])(?:\\./)?${escapeRe(norm)}(?:$|[\\s/"'=;)\`])`).test(text);
  };
  const declaredText = declared ? expandDeclaredText(declared) : "";
  const declaredCoversStandalone = (c: Component): boolean => {
    if (!declared) return false;
    if (c.path === ".") return true;
    if (mentionsPath(declaredText, c.path)) return true;
    const pmOf = c.packageManager ?? null;
    if (c.language === "ts" || c.language === "js" || ["npm", "pnpm", "yarn", "bun"].includes(pmOf ?? "")) {
      return /\b(?:npm|pnpm|yarn|bun|corepack)\b/.test(declaredText);
    }
    if (c.language === "py" || ["pip", "poetry", "uv", "pipenv", "pdm"].includes(pmOf ?? "")) {
      return /\b(?:uv|poetry|pip3?|pipenv|pdm|python3?\s+-m\s+pip)\b/.test(declaredText);
    }
    if (c.language === "go" || pmOf === "go") return /\bgo\s+(?:mod|build|test|get)\b/.test(declaredText);
    if (c.language === "rust" || pmOf === "cargo") return /\bcargo\b/.test(declaredText);
    if (c.language === "ruby" || pmOf === "bundler") return /\bbundl(?:e|er)\b/.test(declaredText);
    if (c.language === "php" || pmOf === "composer") return /\bcomposer\b/.test(declaredText);
    return false;
  };
  if (declared) cmds.push({ id: "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: declared, source: ".cursor/environment.json install", reason: "the repo's declared install", timeoutSec: timeout });
  // Behind a declared install, the frozen installs run only if this machine blocks it, so one
  // component's missing toolchain doesn't keep the others from being checked. Standalone components
  // whose ecosystem and path aren't touched by the declared install keep their own direct install.
  const fallbackFor = declared ? "cmd-repo-install" : undefined;
  if ((pm && (shared.length > 0 || declared)) || (!declared && standalone.length === 0 && own.length === 0)) {
    const install = frozenInstall(pm, tree, ".", ignoreScripts, ci());
    cmds.push({ id: declared ? "cmd-repo-frozen-install" : "cmd-repo-install", kind: "install", component: "*", cwd: ".", command: install.command, source: "readiness", reason: install.reason + hookNote, timeoutSec: timeout, ...(fallbackFor ? { fallbackFor } : {}) });
  }
  for (const c of standalone) {
    const install = frozenInstall(c.packageManager ?? null, tree, c.path, ignoreScripts, ci());
    const fb = fallbackFor && declaredCoversStandalone(c) ? fallbackFor : undefined;
    if (install.command.trim()) cmds.push({ id: `cmd-${c.id}-install`, kind: "install", component: c.id, cwd: c.path, command: install.command, source: "readiness", reason: `${install.reason} in ${c.path}${hookNote}`, timeoutSec: timeout, ...(fb ? { fallbackFor: fb } : {}) });
  }
  for (const c of own) {
    const install = frozenInstall(c.packageManager ?? null, tree, c.path, ignoreScripts, ci());
    const where = c.path === "." ? "" : ` in ${c.path}`;
    const fb = fallbackFor && declaredCoversStandalone(c) ? fallbackFor : undefined;
    if (install.command.trim()) cmds.push({ id: `cmd-${c.id}-install`, kind: "install", component: c.id, cwd: c.path, command: install.command, source: "readiness", reason: `${install.reason}${where}`, timeoutSec: commandTimeout(rubric, c), ...(fb ? { fallbackFor: fb } : {}) });
  }
  if (profile.environmentJson?.start) {
    cmds.push({ id: "cmd-repo-start", kind: "start", component: "*", cwd: ".", command: profile.environmentJson.start, source: ".cursor/environment.json start", reason: "the repo's declared services", timeoutSec: 180 });
  }
  const ctx: ContractContext = {
    tree,
    profile,
    rubric,
    timeoutSec: timeout,
    ci,
    ciTestScript: (path, scripts) => ciTestScript(ci(), path, scripts, DELEGATES),
    ciEnvFor: (path, script, source) => ciEnvFor(ci(), path, script, source),
    scriptCalled,
    checkOnly: checkOnlyCommand,
    makeTestTarget,
  };
  const CHECK_KINDS = new Set<CommandKind>(["build", "lint", "typecheck", "test"]);
  const keepDiscovered = (cmd: ContractCommand, scripts: Record<string, string>): boolean => {
    if (!CHECK_KINDS.has(cmd.kind)) return true;
    return !isTrivialCommand(cmd.declared ?? cmd.command, scripts) && !isTrivialCommand(cmd.command, scripts);
  };
  for (const c of own) {
    for (const d of hooked(c)!.commands(tree, c, ctx)) {
      const cwd = d.cwd && d.cwd !== "." ? (c.path === "." ? d.cwd : `${c.path}/${d.cwd}`) : c.path;
      const baseId = `cmd-${c.id}-${d.kind}`;
      let id = baseId;
      let n = 2;
      while (cmds.some((k) => k.id === id)) id = `${baseId}-${n++}`;
      const candidate = checkOnlyCommand(
        {
          id,
          kind: d.kind,
          component: c.id,
          cwd,
          command: d.command,
          source: d.source,
          reason: d.reason,
          timeoutSec: commandTimeout(rubric, c),
          tier: d.tier ?? "convention",
          confidence: d.confidence ?? "derived",
          ...(d.env && Object.keys(d.env).length ? { env: d.env } : {}),
          ...(d.ciAlternative ? { ciAlternative: d.ciAlternative } : {}),
        },
        {},
        null,
      );
      if (keepDiscovered(candidate, c.scripts)) cmds.push(candidate);
    }
  }
  for (const c of assessed) {
    for (const candidate of sharedOf(c)?.commands(tree, c, ctx) ?? []) {
      if (keepDiscovered(candidate, c.scripts)) cmds.push(candidate);
    }
  }
  // From 2026-12-beta a component's commands run with the literal variables CI sets for the step
  // that runs its tests, such as a placeholder database URL its build and tests read.
  if (rubric.attribution) {
    for (const c of assessed) {
      const test = cmds.find((k) => k.component === c.id && k.kind === "test");
      if (!test) continue;
      const testEnv = sharedOf(c)?.testEnv;
      const env = testEnv ? testEnv(c, test, ctx) : test.tier === "ci" ? { ...ctx.ciEnvFor(test.cwd, null, test.source), ...test.env } : {};
      if (!Object.keys(env).length) continue;
      const names = Object.keys(env).sort().join(", ");
      for (const k of cmds.filter((x) => (x.component === c.id && (x.kind !== "test" || x.id === test.id || x.tier !== "ci")) || (c.path === "." && x.component === "*" && x.kind !== "doctor"))) {
        k.env = { ...env, ...k.env };
        if (!k.reason.includes("CI sets")) k.reason += `, with the variables CI sets for it (${names})`;
      }
    }
  }
  // Propagate inline or step-level BUNDLE_GEMFILE from a Ruby component's primary CI test command
  // to its install command so `bundle install` targets the exact Gemfile/lockfile the tests use.
  for (const c of assessed.filter((x) => x.language === "ruby")) {
    const test = cmds.find((k) => k.component === c.id && k.kind === "test" && k.tier === "ci");
    if (!test) continue;
    const gemfile = bundleGemfileOfCommand(test.command, test.env);
    if (!gemfile) continue;
    const install = cmds.find((k) => k.component === c.id && k.kind === "install" && k.source === "readiness");
    if (!install) continue;
    const gemfileVar = "BUNDLE_GEMFILE";
    install.env = { [gemfileVar]: gemfile, ...install.env };
    const lock = rubyLockfileFor(tree, install.cwd, gemfile);
    const where = install.cwd === "." ? "" : ` in ${install.cwd}`;
    if (lock) {
      install.command = "BUNDLE_FROZEN=true bundle install";
      install.reason = `frozen install from ${lock}${where}`;
    } else {
      install.command = "bundle install";
      install.reason = `no ${gemfile}.lock, so the install can't be frozen${where}`;
    }
  }
  // A component below the root with no test command may be tested by the root's run, scoped to it.
  const rootPkgScripts = readPackageJson(tree)?.scripts ?? {};
  const rootScripts = profile.components.find((x) => x.path === ".")?.scripts ?? rootPkgScripts;
  for (const c of assessed.filter((x) => x.path !== "." && !cmds.some((k) => k.component === x.id && k.kind === "test"))) {
    const scoped = sharedOf(c)?.scopedTest?.(tree, c, ctx);
    if (scoped && keepDiscovered(scoped, rootScripts)) cmds.push(scoped);
  }
  // In a JS/TS workspace monorepo where members define no per-package scripts (all orchestration
  // lives in root package.json), discover root workspace build/lint/typecheck/test scripts.
  // Under --scope, skip repo-wide root workspace scripts when scoped members already define their
  // own check commands so unrelated out-of-scope workspaces are not swept by root lint/build runs.
  const isScoped = Boolean(profile.scope?.scopePaths?.length || profile.scope?.scopePath);
  const assessedNodeMembers = assessed.filter((c) => (c.language === "js" || c.language === "ts") && c.path !== ".");
  const hasRootNodeComp = assessed.some((c) => (c.language === "js" || c.language === "ts") && c.path === ".");
  const scopedMembersHaveOwnChecks =
    isScoped &&
    assessedNodeMembers.some((m) =>
      cmds.some((k) => k.component === m.id && (k.kind === "build" || k.kind === "lint" || k.kind === "typecheck" || k.kind === "test")),
    );
  if (assessedNodeMembers.length > 0 && !hasRootNodeComp && !scopedMembersHaveOwnChecks && Object.keys(rootPkgScripts).length > 0 && (pm === "npm" || pm === "pnpm" || pm === "yarn" || pm === "bun")) {
    const runRoot = (script: string) => (pm === "pnpm" ? `corepack pnpm run ${script}` : pm === "yarn" ? `corepack yarn run ${script}` : pm === "bun" ? `bun run ${script}` : `npm run ${script}`);
    const aliases: Record<"build" | "lint" | "typecheck" | "test", string[]> = {
      build: ["build"],
      lint: ["lint"],
      typecheck: ["typecheck", "type-check", "check-types", "test:types", "tsc"],
      test: ["test"],
    };
    const placeholderTest = /no test specified|^\s*(true|:|\/bin\/true|exit(\s+0)?|echo\b.*|printf\b.*)\s*$/;
    for (const kind of ["build", "lint", "typecheck", "test"] as const) {
      if (cmds.some((k) => k.kind === kind && (k.component === "*" || assessedNodeMembers.some((m) => m.id === k.component)))) continue;
      let script = aliases[kind].find((s) => rootPkgScripts[s] && !(kind === "test" && placeholderTest.test(rootPkgScripts[s])));
      let source = script ? `package.json scripts.${script}` : "";
      let reason = `discovered root workspace ${kind} script`;
      if (!script && kind === "typecheck" && rootPkgScripts.check && /\btsc\b/.test(rootPkgScripts.check)) {
        script = "check";
        source = "package.json scripts.check";
      }
      if (!script && kind === "test" && rubric.attribution) {
        const fromCi = ciTestScript(ci(), ".", rootPkgScripts, DELEGATES);
        if (fromCi && rootPkgScripts[fromCi.script] && !placeholderTest.test(rootPkgScripts[fromCi.script])) {
          script = fromCi.script;
          source = fromCi.source;
          reason = "the root workspace test script CI runs";
        }
      }
      if (!script) continue;
      const candidate = checkOnlyCommand(
        { id: `cmd-repo-${kind}`, kind, component: "*", cwd: ".", command: runRoot(script), source, reason, timeoutSec: timeout, tier: source.startsWith("package.json") ? "manifest" : "ci", confidence: "declared" },
        rootPkgScripts,
        pm,
      );
      if (keepDiscovered(candidate, rootPkgScripts)) cmds.push(candidate);
    }
  }
  return cmds;
}

// Replay runs only commands for "*" and assessed components, so anything else would be dropped silently.
export function checkComponent(profile: Profile | null, component: string): void {
  if (!profile) fail("Run `readiness scan` first: commands are added to the components it found.");
  if (component === "*") return;
  const c = profile.components.find((x) => x.id === component);
  const assessed = profile.components.filter((x) => x.assessed).map((x) => x.id);
  const choices = `Use * for a repo-wide command${assessed.length ? ` or one of: ${assessed.join(", ")}` : ""}.`;
  if (!c) fail(`No component named ${component}. ${choices}`);
  if (!c.assessed) fail(`${component} isn't assessed (${c.notAssessedReason ?? "not supported"}), so replay wouldn't run its commands. ${choices}`);
}

// Reads a file as it is in the audited commit, or null when the commit doesn't have it.
export type CommitReader = (path: string) => string | null;

function escapes(path: string): boolean {
  return isAbsolute(path) || normalize(path).split(/[\\/]/).includes("..");
}

// Explicit targets and pattern rules such as `test-%`, including multi-target headers, `##`
// documented targets (`server: ## Build server`), and simple `$(VAR):` / `${VAR}:` target lists,
// but not `VAR := value`.
export function makeTargets(text: string | null): string[] {
  if (!text) return [];
  const vars = new Map<string, string>();
  const lines = text.split("\n");
  for (const rawLine of lines) {
    const clean = rawLine.replace(/#.*$/, "");
    const assign = clean.match(/^\s*([A-Za-z_][\w-]*)\s*(?:::=|:=|\?=|\+=|=)\s*(.+?)\s*$/);
    if (!assign) continue;
    const prev = vars.get(assign[1]);
    vars.set(assign[1], clean.includes("+=") && prev ? `${prev} ${assign[2]}` : assign[2]);
  }
  const out: string[] = [];
  for (const rawLine of lines) {
    const clean = rawLine.replace(/#.*$/, "");
    const m = clean.match(/^((?:[\w.%/-]+|\$\([A-Za-z_][\w-]*\)|\$\{[A-Za-z_][\w-]*\})(?:\s+(?:[\w.%/-]+|\$\([A-Za-z_][\w-]*\)|\$\{[A-Za-z_][\w-]*\}))*)\s*:{1,2}(?![:=])/);
    if (!m) continue;
    const expanded = m[1].replace(/\$(?:\(([A-Za-z_][\w-]*)\)|\{([A-Za-z_][\w-]*)\})/g, (_, a, b) => vars.get(a ?? b) ?? "");
    for (const t of expanded.split(/\s+/)) if (t) out.push(t);
  }
  return out;
}

const TEST_RUN = /\b(npm|pnpm|yarn|bun)\s+(run\s+)?test[\w:.-]*|\b(pytest|vitest|jest|mocha|tox|nox|phpunit|pest|rspec|rake)\b|\b(go|cargo|dotnet|mix)\s+test\b|\bnode\s+--test\b|\bpython3?\s+-m\s+(pytest|unittest|[\w.]+\.tests?)\b|\b(?:bin\/rails|php\s+artisan)\s+test\b|\b(?:mvnw?|gradlew?)\b[^\n]*\b(test|verify|check)\b/;
const MAKE_CALL = /(?:\$\(MAKE\)|\$\{MAKE\}|\bmake)\s+(?:-\S+\s+)*([\w./-]+)/g;

// The Make target that runs the tests, as `make test` does when its recipe, or a target it depends on
// or calls with $(MAKE), runs a test runner. With the line of the target, for the contract's source.
export function makeTestTarget(text: string | null): { target: string; line: number } | null {
  if (!text) return null;
  const lines = text.split("\n");
  const rules = new Map<string, { line: number; deps: string[]; recipe: string[] }>();
  let current: { line: number; deps: string[]; recipe: string[] } | null = null;
  lines.forEach((l, i) => {
    const head = l.match(/^([\w./-]+(?:\s+[\w./-]+)*)\s*:(?!=)(.*)$/);
    if (head) {
      current = { line: i + 1, deps: head[2].replace(/[|;].*$/, "").trim().split(/\s+/).filter(Boolean), recipe: head[2].includes(";") ? [head[2].split(";").slice(1).join(";")] : [] };
      for (const t of head[1].split(/\s+/)) if (!rules.has(t)) rules.set(t, current);
    } else if (current && l.startsWith("\t")) current.recipe.push(l.trim().replace(/^[@+-]+/, ""));
    else if (l.trim() && !l.startsWith("#")) current = null;
  });
  const runs = (target: string, seen: Set<string>): boolean => {
    const rule = rules.get(target);
    if (!rule || seen.has(target)) return false;
    seen.add(target);
    if (rule.recipe.some((r) => TEST_RUN.test(r))) return true;
    const called = rule.recipe.flatMap((r) => [...r.matchAll(MAKE_CALL)].map((m) => m[1]));
    return [...rule.deps, ...called].some((t) => runs(t, seen));
  };
  for (const target of ["test", "tests", "check"]) if (runs(target, new Set())) return { target, line: rules.get(target)!.line };
  return null;
}

// Whether `make name` has a rule: a target of that name, or a pattern rule whose % matches a non-empty stem.
export function makeRuleFor(targets: string[], name: string): string | undefined {
  return targets.find((t) => t === name) ?? targets.find((t) => t.includes("%") && new RegExp(`^${t.split("%", 2).map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".+")}$`).test(name));
}

// Commands that pass whatever the repo does, so they can never stand in for a check.
export const TRIVIAL = /^\s*(true|:|\/bin\/true|exit(\s+0)?|echo\b.*|printf\b.*|sleep\s+\d+|test\s+\S+|\[[^\]]*\])\s*$/;
const HIDES_FAILURE = /^(?:true|:|\/bin\/true|exit(?:\s+0)?)$/;
const CHAINED = /\|\||&&|;|\||`|\$\(|\n/;

// Splits a shell command at top-level (unquoted) operators while preserving operator tokens.
function splitShellOps(command: string): { parts: string[]; ops: string[] } {
  const parts: string[] = [];
  const ops: string[] = [];
  let quote: "'" | '"' | null = null;
  let buf = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < command.length) {
        buf += ch + command[++i];
      } else {
        if (ch === quote) quote = null;
        buf += ch;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < command.length) {
      buf += ch + command[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      buf += ch;
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      parts.push(buf.trim());
      ops.push(two);
      buf = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|") {
      parts.push(buf.trim());
      ops.push(ch);
      buf = "";
      continue;
    }
    buf += ch;
  }
  parts.push(buf.trim());
  return { parts, ops };
}

function stripOuterParens(s: string): string {
  let out = s.trim();
  while (out.startsWith("(") && out.endsWith(")")) out = out.slice(1, -1).trim();
  return out;
}

// Returns a reason when `raw` (or the manifest script it invokes) is a trivial no-op or hides its
// own failure, or null when it is a real check command.
export function isTrivialCommand(raw: string, scripts: Record<string, string> = {}): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return "passes whatever the repo does";
  const body = scriptOf(trimmed) !== null ? expandScripts(trimmed, scripts, 0).trim() : trimmed;
  const unwrapped = stripOuterParens(body);
  const { parts, ops } = splitShellOps(unwrapped);
  if (ops.length === 0) return TRIVIAL.test(unwrapped) ? "passes whatever the repo does" : null;
  const lastOp = ops[ops.length - 1];
  const lastPart = stripOuterParens(parts[parts.length - 1] ?? "");
  if (lastOp === "||" && HIDES_FAILURE.test(lastPart)) return "hides its own failure";
  if (ops.every((op) => op === "&&" || op === ";")) {
    const nonEmpty = parts.map(stripOuterParens).filter(Boolean);
    if (nonEmpty.length > 0 && nonEmpty.every((p) => TRIVIAL.test(p))) return "passes whatever the repo does";
  }
  return null;
}

function stripInlineShellComment(s: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "#" && i > 0 && /\s/.test(s[i - 1])) {
      return s.slice(0, i).trim();
    }
  }
  return s.trim();
}

// The commands the cited line writes: in a code span, after a CI `run:`, or the whole line, each
// split at && and ; with a leading `cd <dir>` and inline `#` comments dropped.
function commandsOn(line: string): string[] {
  const spans = [...line.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim());
  // A YAML key that holds a command: a workflow's `run:`, a pre-commit hook's `entry:`, a task
  // runner's `cmd:` or `command:`.
  const run = line.match(/^\s*-?\s*(?:run|entry|cmd|command|script):\s*(.+)$/)?.[1]?.trim().replace(/^(['"])(.*)\1$/, "$2");
  // A manifest's script entry, such as `"test": "node --test test/",` in package.json.
  const entry = line.match(/^\s*"[\w:.-]+"\s*:\s*("(?:[^"\\]|\\.)*")\s*,?\s*$/)?.[1];
  const script = entry ? (JSON.parse(entry) as string).trim() : null;
  const whole = [...spans, ...(run ? [run] : []), ...(script ? [script] : []), line.trim().replace(/^[-*]\s+/, "").replace(/^\$\s+/, "")].map(stripInlineShellComment);
  const all = [...whole, ...whole.flatMap((c) => c.split(/\s*(?:&&|;)\s*/)).filter((c) => !/^cd\s/.test(c))].map(stripInlineShellComment).filter(Boolean);
  // The same command without trailing `$VAR` arguments or tox `{posargs}` placeholders, which pass
  // extra flags set elsewhere (a CI matrix, a script's "$@"): leaving them out runs the command every cell runs.
  const trimmedVars = all
    .map((c) => c.replace(/\s+\{(?:posargs|env)(?::[^}]*)?\}/g, "").replace(/(?:\s+"?\$(?:\{[\w@]+\}|[\w@]+)"?)+$/, "").trim())
    .filter((c, i) => c && c !== all[i]);
  return [...all, ...trimmedVars];
}

// Every command, from the CLI or a committed config.json: one that passes whatever the repo does
// can never stand in for a check.
function refuseTrivial(raw: string, scripts: Record<string, string> = {}): void {
  const command = raw.trim();
  const reason = isTrivialCommand(command, scripts);
  if (reason) fail(`\`${command}\` ${reason}, so it can't be a check.`);
}

// A bare script call, with nothing after the script name that could change what it checks.
const BARE_SCRIPT = /^(corepack\s+)?(npm|pnpm|yarn|bun)\s+(run(-script)?\s+)?[\w:.-]+$/;
const ENV_ASSIGN_TOKEN = /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)$/;
const LEADING_ENV = /^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)\s+)+/;

function stripLeadingEnvAssignments(cmd: string): string {
  return cmd.trim().replace(LEADING_ENV, "").trim();
}

function splitLeadingEnvTokens(cmd: string): { env: string[]; body: string } {
  const trimmed = cmd.trim();
  const m = trimmed.match(LEADING_ENV);
  if (!m) return { env: [], body: trimmed };
  const prefix = m[0];
  const env = [...prefix.matchAll(/[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|[^\s]+)/g)].map((x) => x[0]).filter((t) => ENV_ASSIGN_TOKEN.test(t));
  return { env, body: trimmed.slice(prefix.length).trim() };
}

// Extracts commands from a YAML folded/literal block scalar (`run: >-`, `run: |`, etc.) when the
// cited line is either the scalar header or the first line inside a folded block.
function yamlBlockCommands(lines: string[], idx: number): string[] {
  const line = lines[idx] ?? "";
  const header = line.match(/^(\s*)(?:-\s+)?(?:run|entry|cmd|command|script):\s*([>|])[-+]?\s*(?:#.*)?$/);
  const out: string[] = [];
  if (header) {
    const baseIndent = header[1].length;
    const folded = header[2] === ">";
    const block: string[] = [];
    for (let i = idx + 1; i < lines.length; i++) {
      const l = lines[i];
      if (!l.trim()) {
        if (block.length) block.push("");
        continue;
      }
      const indent = l.match(/^\s*/)![0].length;
      if (indent <= baseIndent) break;
      block.push(l.trim());
    }
    const nonEmpty = block.filter(Boolean);
    if (nonEmpty.length) {
      if (folded) out.push(nonEmpty.join(" ").replace(/\s+/g, " ").trim());
      else {
        out.push(...nonEmpty);
        const joined = nonEmpty.map((l) => l.replace(/\\$/, "").trim()).join(" ").replace(/\s+/g, " ").trim();
        if (joined) out.push(joined);
      }
    }
    return out;
  }
  // Citing a line inside a folded `run: >-` block: walk up to see if the parent key is a folded scalar,
  // and include the full folded block as well as the single line.
  const myIndent = line.match(/^\s*/)![0].length;
  for (let i = idx - 1; i >= 0; i--) {
    const prev = lines[i];
    if (!prev.trim()) continue;
    const prevIndent = prev.match(/^\s*/)![0].length;
    if (prevIndent < myIndent) {
      if (/^\s*(?:-\s+)?(?:run|entry|cmd|command|script):\s*[>|][-+]?\s*(?:#.*)?$/.test(prev)) {
        return yamlBlockCommands(lines, i);
      }
      break;
    }
  }
  return out;
}

// The repo has to define a command before it joins the contract: the cited line of the audited
// commit names it, or it runs a manifest script or Make target. Otherwise anything, even `true`,
// could stand in for the tests.
function checkSource(read: CommitReader, profile: Profile, input: { component: string; cwd: string; command: string; source: string }): void {
  const command = input.command.trim();
  const { env: cmdEnv, body: cmdBody } = splitLeadingEnvTokens(command);
  const hasCmdEnv = cmdEnv.length > 0;
  const script = scriptOf(command);
  const cited = input.source.match(/^(.+):(\d+)$/);
  if (cited) {
    if (escapes(cited[1])) fail(`--source ${input.source} points outside the repository.`);
    const text = read(cited[1]);
    if (text === null) fail(`--source ${input.source}: ${cited[1]} isn't in the audited commit.`);
    const lines = text.split("\n");
    const idx = Number(cited[2]) - 1;
    const line = lines[idx] ?? "";
    const yamlExtra = /\.ya?ml$/i.test(cited[1]) ? yamlBlockCommands(lines, idx) : [];
    const on = [...commandsOn(line), ...yamlExtra.flatMap((c) => commandsOn(c))];
    const onNormalized = on.map((c) => c.replace(/\s+/g, " ").trim());
    const normCmd = command.replace(/\s+/g, " ").trim();
    const normCmdBody = cmdBody.replace(/\s+/g, " ").trim();
    // Exactly what the line says, or the same command dropping repo-declared leading env vars.
    // Never accept env assignments that aren't present verbatim on the cited line (e.g.
    // PYTEST_ADDOPTS=--collect-only or NODE_OPTIONS=...), since they can turn a check into a no-op.
    const exact = onNormalized.some((c) => {
      if (c === normCmd) return true;
      const citedParts = splitLeadingEnvTokens(c);
      if (citedParts.body !== normCmdBody) return false;
      return cmdEnv.every((tok) => citedParts.env.includes(tok));
    });
    if (!exact && CHAINED.test(command)) fail(`\`${command}\` chains commands; add each one the repo defines on its own, citing where with --source file:line.`);
    // package.json script entry line (e.g. `"typecheck": "tsc --noEmit"` for `--cmd "npm run typecheck" --source package.json:8`).
    const pkgScriptKey = /(?:^|\/)package\.json$/i.test(cited[1]) ? line.match(/^\s*"([\w:.-]+)"\s*:\s*"/)?.[1] : null;
    const pkgScriptMatch = Boolean(!hasCmdEnv && pkgScriptKey && script !== null && BARE_SCRIPT.test(command) && pkgScriptKey === script);
    // Makefile target definition line (e.g. `test:`, `unit-test: deps`, or `server: ## Build binary`).
    const makeCited = !hasCmdEnv && /(?:^|\/)(?:GNUmakefile|makefile|Makefile)$/.test(cited[1]) ? command.match(/^make\s+([\w./-]+)$/) : null;
    const makeTargetMatch = Boolean(makeCited && makeRuleFor(makeTargets(lines.slice(idx, idx + 2).join("\n")), makeCited[1]));
    // pyproject.toml tool config (`[tool.pytest...]`, `[tool.mypy]`, or TOML string-array command like `["pytest", "-v", "--tb=short"]` / `["mypy"]`).
    let tomlRunnerMatch = false;
    if (!hasCmdEnv && /(?:^|\/)pyproject\.toml$/i.test(cited[1]) && !CHAINED.test(command)) {
      const stripped = command.replace(/^(?:(?:\.?\/)?\.venv\/bin\/)?(?:python3?\s+-m\s+|uv\s+run\s+(?:--[\w-]+(?:\s+\S+)?\s+)*)?/, "").trim();
      const runner = stripped.split(/\s+/)[0] ?? "";
      if (/^(?:pytest|mypy|ruff|pyright|flake8|tox|nox|unittest|black|isort)$/.test(runner)) {
        const quotedTokens = [...line.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]);
        const joinedArray = quotedTokens.join(" ");
        const sectionHeader = line.trim().match(/^\[tool\.([a-z0-9_-]+)(?:[.\]])/i)?.[1]?.toLowerCase();
        const extraArgs = stripped.split(/\s+/).slice(1);
        const plainPathsOnly = extraArgs.every((a) => !a.startsWith("-") && /^[A-Za-z0-9_./-]+$/.test(a));
        if (sectionHeader === runner && plainPathsOnly) tomlRunnerMatch = true;
        else if (quotedTokens.length > 0 && (quotedTokens[0] === runner && (stripped === runner || joinedArray === stripped || joinedArray.startsWith(`${stripped} `)))) tomlRunnerMatch = true;
        else if (quotedTokens.includes(runner) && stripped === runner) tomlRunnerMatch = true;
      }
    }
    const onNoEnv = onNormalized.map(stripLeadingEnvAssignments);
    const named =
      exact ||
      pkgScriptMatch ||
      makeTargetMatch ||
      tomlRunnerMatch ||
      (!hasCmdEnv && script !== null && BARE_SCRIPT.test(command) && onNoEnv.some((c) => scriptOf(c) === script));
    if (!named) fail(`--source ${input.source} doesn't name \`${command}\`. Cite the line where the repo documents or runs it.`);
    return;
  }
  if (CHAINED.test(command)) fail(`\`${command}\` chains commands; add each one the repo defines on its own, citing where with --source file:line.`);
  if (script && !BARE_SCRIPT.test(command)) fail(`\`${command}\` passes extra arguments to the ${script} script; add the script as the repo defines it.`);
  const comp = profile.components.find((c) => c.id === input.component);
  const make = command.match(/^make\s+([\w./-]+)$/);
  if (script && (comp?.scripts[script] || profile.components.some((c) => c.path === input.cwd && c.scripts[script]))) return;
  if (make && makeRuleFor(makeTargets(read(join(input.cwd, "Makefile"))), make[1])) return;
  fail(`\`${command}\` doesn't run a script or Make target the repo defines. Add only commands the repo defines, and cite where with --source file:line.`);
}

export const COMMAND_KINDS: CommandKind[] = ["doctor", "install", "build", "lint", "typecheck", "test", "start"];
const KIND_ALIASES: Record<string, CommandKind> = { "type-check": "typecheck", type_check: "typecheck", types: "typecheck", tsc: "typecheck", tests: "test" };

// The kind as the contract stores it. Spellings people use for a type-check are accepted; anything
// else is refused, since an unknown kind would never map to a check and be dropped from the replay.
export function commandKind(kind: string): CommandKind {
  const k = kind.trim().toLowerCase();
  if ((COMMAND_KINDS as string[]).includes(k)) return k as CommandKind;
  if (KIND_ALIASES[k]) return KIND_ALIASES[k];
  return fail(`--kind ${kind} isn't a kind the audit runs. Use one of: ${COMMAND_KINDS.join(", ")}.`);
}

export function addContractCommand(cmds: ContractCommand[], rawInput: { kind: CommandKind | string; component: string; cwd: string; command: string; source: string; reason: string; timeoutSec?: number }, profile: Profile | null, read?: CommitReader): ContractCommand {
  const input = { ...rawInput, kind: commandKind(rawInput.kind) };
  checkComponent(profile, input.component);
  if (!input.reason.trim()) fail("contract add needs --reason");
  // From the CLI a command is the agent's (`agent`) or the repo's (`file:line`); the scan's own
  // sources aren't for the agent to claim.
  const sources = read ? /^(agent|[^:\s]+:\d+)$/ : /^(agent|[^:]+:\d+|readiness|[^\s]+ scripts\.[\w:-]+)$/;
  if (!sources.test(input.source)) fail("--source must be `agent` or a file:line where the command was found");
  if (escapes(input.cwd)) fail(`--cwd ${input.cwd} points outside the repository, which the audit refuses.`);
  const citedFile = input.source.match(/^(.+):\d+$/)?.[1];
  if (citedFile && escapes(citedFile)) fail(`--source ${input.source} points outside the repository.`);
  const dir = (d: string) => d.replace(/^\.\//, "").replace(/\/+$/, "") || ".";
  const script = scriptOf(input.command);
  const bare = (cmd: string) =>
    cmd
      .trim()
      .replace(/^export\s+PATH="\$PWD\/[^"]*:\$PATH"(?:\s+VIRTUAL_ENV="\$PWD\/[^"]*")?;\s+/, "")
      .replace(/^PATH="\$PWD\/[^"]*:\$PATH"\s+/, "");
  const same = cmds.find((c) => c.component === input.component && c.kind === input.kind && dir(c.cwd) === dir(input.cwd) && (bare(c.command) === bare(input.command) || (script !== null && scriptOf(c.command) === script)));
  if (same) fail(`${same.id} already runs ${script ? `the ${script} script` : "this command"} for ${input.component === "*" ? "the repo" : input.component} (\`${same.command}\`), so it would run twice. Leave it out of the contract.`);
  const comp = profile?.components.find((c) => c.id === input.component) ?? profile?.components.find((c) => dir(c.path) === dir(input.cwd));
  refuseTrivial(input.command, comp?.scripts ?? {});
  if (read && profile) checkSource(read, profile, input);
  const base = `cmd-${input.component === "*" ? "repo" : input.component}-${input.kind}`;
  let id = base;
  let i = 2;
  while (cmds.some((c) => c.id === id)) id = `${base}-${i++}`;
  const cmd = withGoTestFlags(withVenvPath(checkOnlyCommand({ id, timeoutSec: input.timeoutSec ?? 600, ...input, tier: "override", confidence: input.source === "agent" ? "guessed" : "declared" }, comp?.scripts ?? {}, comp?.packageManager ?? profile?.packageManager ?? null), comp, profile));
  cmds.push(cmd);
  const kept = applyOverrides(cmds);
  cmds.splice(0, cmds.length, ...kept);
  return cmd;
}

// Ensure user-added `go test` overrides disable Go's test cache (`-count=1`) and emit per-test
// pass/fail counts (`-v`, unless `-json` is already requested) so network experiments and test
// counts remain accurate.
function withGoTestFlags(cmd: ContractCommand): ContractCommand {
  if (cmd.kind !== "test") return cmd;
  const { env, body } = splitLeadingEnvTokens(cmd.command);
  if (!/^go\s+test(?:\s|$)/.test(body)) return cmd;
  const flags: string[] = [];
  if (!/(?:^|\s)(?:-v|-test\.v|-json)(?:\s|$)/.test(body)) flags.push("-v");
  if (!/(?:^|\s)-count(?:=|\s|$)/.test(body)) flags.push("-count=1");
  if (!flags.length) return cmd;
  const updated = body.replace(/^go\s+test\b/, `go test ${flags.join(" ")}`);
  return { ...cmd, command: env.length ? `${env.join(" ")} ${updated}` : updated };
}

// A Python component's tools (ruff, mypy, pytest) live in the virtualenv the audit's install makes,
// which nothing activates: a command the repo documents bare, such as `mypy pkg` or
// `bash scripts/lint.sh`, would find none of them. It runs with that virtualenv exported first on
// PATH (and VIRTUAL_ENV set) so chained commands (`&&`, `;`, `|`) keep it too; install/doctor steps
// and commands that name their interpreter or runner already are left alone.
function withVenvPath(cmd: ContractCommand, comp: Component | undefined, profile: Profile | null): ContractCommand {
  if (cmd.kind === "install" || cmd.kind === "doctor") return cmd;
  const bin = comp ? venvBinOf(comp, profile?.packageManager ?? null) : null;
  if (!bin || /^(?:export\s+)?PATH=/.test(cmd.command) || /(?:^|[\s/])(?:\.venv|\.readiness-venv)\/bin\//.test(cmd.command) || /^(?:uv|uvx|poetry|pdm|pipenv|hatch)\s/.test(cmd.command)) return cmd;
  const rel = relative(normalize(cmd.cwd), bin) || ".";
  const venvRoot = rel.replace(/\/bin$/, "") || ".";
  return {
    ...cmd,
    command: `export PATH="$PWD/${rel}:$PATH" VIRTUAL_ENV="$PWD/${venvRoot}"; ${cmd.command}`,
    reason: `${cmd.reason}; runs with ${comp!.id}'s virtualenv (${bin}) first on PATH`,
  };
}

// A command added with `contract add` or the reviewed command config is the most authoritative
// source for its component and kind (references/levels.md), so it replaces what the scan found for
// the same pair rather than running beside it: otherwise the scan's command still decides the tests,
// the flake guard, the service checks and the planted faults. Each override records the commands it
// replaced, so the report says "replaces" only when it did. A fallback for a replaced command goes
// with it. Doctor commands (version probes) and install commands (which create virtualenvs and
// caches that scanned checks rely on) are never dropped by `contract add`; maintainers override
// installs via `.agent-readiness/policy.json`.
export function applyOverrides(cmds: ContractCommand[]): ContractCommand[] {
  const key = (c: ContractCommand) => `${c.component}\u0000${c.kind}`;
  const overrides = new Map<string, ContractCommand[]>();
  for (const c of cmds) if (c.tier === "override" && c.kind !== "doctor" && c.kind !== "install") overrides.set(key(c), [...(overrides.get(key(c)) ?? []), c]);
  const dropped = new Set<string>();
  for (const c of cmds) {
    const by = overrides.get(key(c));
    if (!by || c.tier === "override") continue;
    dropped.add(c.id);
    for (const o of by) if (!(o.replaces ?? []).includes(c.command)) o.replaces = [...(o.replaces ?? []), c.command];
  }
  return cmds.filter((c) => !dropped.has(c.id) && !(c.fallbackFor && dropped.has(c.fallbackFor)));
}

// The package managers of the assessed components, each with the folder that pins its version.
function assessedManagers(profile: Profile, only?: Set<string>): Map<PackageManager, string> {
  const out = new Map<PackageManager, string>();
  for (const c of profile.components.filter((x) => x.assessed && !hooked(x) && (!only || only.has(x.id)))) {
    const pm = c.packageManager ?? profile.packageManager;
    if (pm && !out.has(pm)) out.set(pm, c.packageManager && c.path !== "." ? c.path : ".");
  }
  return out;
}

// Tools a frozen install needs that the audit's base images don't ship, such as Bun in the Node image
// and Poetry in the Python one: the shared-root languages' for the package managers their components
// use, then each hooked component's own. Each goes in at the version the repo pins, as the image's
// own user and with the network on, before the install runs. Without it the install is blocked, not
// failed. `only` limits it to the components one image runs.
export function toolSetup(profile: Profile, tree: string, only?: Set<string>, contract?: ContractCommand[]): ToolSetup[] {
  const pms = assessedManagers(profile, only);
  const out: ToolSetup[] = SHARED.flatMap((l) => l.sharedRoot!.setup(tree, pms, HOME_DIR));
  for (const c of profile.components.filter((x) => x.assessed && (!only || only.has(x.id)))) {
    for (const t of hooked(c)?.setup?.(tree, c.path, contract) ?? []) if (!out.some((o) => o.spec === t.spec)) out.push(t);
  }
  return out;
}

// Toolchains the components one image runs need beside the image's own, such as a second JDK, each
// copied in once from its own pinned image.
export function toolchainCopies(profile: Profile, tree: string, only?: Set<string>): ToolchainCopy[] {
  const out: ToolchainCopy[] = [];
  for (const c of profile.components.filter((x) => x.assessed && (!only || only.has(x.id)))) {
    for (const t of hooked(c)?.toolchains?.(tree, c.path) ?? []) if (!out.some((o) => o.to === t.to)) out.push(t);
  }
  return out;
}

// A command's limit: the rubric's, or the floor a slow toolchain's language file raises it to.
export function commandTimeout(rubric: Rubric, c: Component): number {
  return Math.max(rubric.budgets.commandTimeoutSec, hooked(c)?.budget?.commandTimeoutSec ?? 0);
}

// The repo's image: the one the repo-wide commands, and the components of shared-root languages that
// share the root's toolchain, run in. The fallback language decides when no other does.
export function containerImage(profile: Profile, tree: string): string {
  const standalone = profile.components.filter((c) => c.packageManager && c.path !== "." && sharedOf(c));
  const order = [...SHARED.filter((l) => !l.sharedRoot!.fallback), ...SHARED.filter((l) => l.sharedRoot!.fallback)];
  for (const l of order) {
    const image = l.sharedRoot!.repoImage(tree, profile, standalone);
    if (image) return image;
  }
  return fail("no language file decides the repo's image");
}

// A component's own image when it differs from the repo's: a hooked language's, or one with its
// own package manager that its shared-root language says can't run in the repo's image.
function componentImage(tree: string, c: Component, repoImage: string): string | null {
  const hooks = hooked(c);
  if (hooks) return hooks.image(tree, c.path);
  if (c.path === "." || !c.packageManager) return null;
  return sharedOf(c)?.ownImage(tree, c, repoImage) ?? null;
}

export interface ImageGroup {
  image: string;
  // The assessed components that run here. The first group also runs the repo-wide commands.
  components: string[];
}

// Which image each assessed component runs in, the repo's image first. A repo that declares its own
// environment, or a run given --image, runs everything in that one image, as the repo set it up.
export function imagePlan(profile: Profile, tree: string, single?: string): ImageGroup[] {
  const repoImage = single ?? containerImage(profile, tree);
  const one = Boolean(single || profile.environmentJson?.install || profile.environmentJson?.build);
  const groups: ImageGroup[] = [{ image: repoImage, components: [] }];
  for (const c of profile.components.filter((x) => x.assessed)) {
    const image = (one ? null : componentImage(tree, c, repoImage)) ?? repoImage;
    let g = groups.find((x) => x.image === image);
    if (!g) groups.push((g = { image, components: [] }));
    g.components.push(c.id);
  }
  return groups;
}
