import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { blastRadiusFindings, checkBranchProtection, checkCiPermissionsAndOidc, checkCodeownersCoverage, evaluateBlastRadius } from "./blast-radius.ts";
import type { BlastRadiusOptions, BlastRadiusReport, BranchProtectionSnapshot } from "./blast-radius.ts";
import { checkOnly, makeRuleFor, makeTargets as targetsIn } from "./contract.ts";
import { LANGUAGES, secretScanSkips } from "./languages/index.ts";
import { UNIVERSAL_PIN_FILES, universalToolchainPin, universalToolchainPins } from "./languages/toolchain-pins.ts";
import type { UniversalManager, UniversalPin, UniversalTool } from "./languages/toolchain-pins.ts";
import { isTestFile } from "./mutate.ts";
import type { LoadedPolicy } from "./policy.ts";
import { pyproject, readPackageJson } from "./profile.ts";
import { SUDO, insideString } from "./patterns.ts";
import { secretFindings } from "./secrets.ts";
import { scoreDriveApp } from "./signals.ts";
import type { DriveAppScore } from "./signals.ts";
import type { ContractCommand, InstructionItem, Profile, SafetyFinding, ScanBound, SecretClass } from "./types.ts";
import { MAX_FILES, existsExact, inTreePath, listFiles, ownSkillPath, readText, sha256 } from "./util.ts";
import { canonicalRepoSlug } from "./workspace.ts";

// The PHP, Ruby, JVM and .NET tools are commands only when a version doesn't follow (`ruby 3.3`,
// `gradle 8.5` are prose), and `ruby` and `php` only with a flag or a file to run.
const COMMAND_START = /^(npm|pnpm|yarn|npx|pnpx|bunx|uvx|corepack|make|python3?|pip3?|pytest|uv|poetry|node|bun|cargo|go|tsc|eslint|ruff|cd\s+\S+\s*&&|\.\/[\w./-]+|(?:composer|bundle|bundler|rake|rspec|rails|bin\/(?:rails|rake|rspec|console|setup|dev)|vendor\/bin\/[\w.-]+|mvn|mvnw|gradle|gradlew|dotnet)(?!\s+v?\d)|ruby(?=\s+(?:-|\S+\.rb\b|\S*\/))|php(?=\s+(?:-|\S+\.php\b|artisan\b|bin\/)))(\s|$)/;
const LOCKFILE_NAMES = new Set(["package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lock", "bun.lockb", "uv.lock", "poetry.lock", "Pipfile.lock", "pdm.lock", "Gemfile.lock", "composer.lock", "Cargo.lock"]);
const SHELL_LANGS = new Set(["", "sh", "bash", "shell", "console", "zsh", "terminal"]);
const PATH_LIKE = /^(?:\.{1,2}\/)[\w./-]+$|^[\w.-]+(?:\/[\w.-]+)*\/$|^(?:[\w.-]+\/)*[\w.-]+\.(md|mdc|ts|tsx|js|mjs|cjs|json|py|ya?ml|sh|toml|txt|sql)$/;

const INSTALL = /^(npm (ci|install|i)\b|pnpm (install|i)\b|yarn( install)?\s*$|yarn install\b|corepack \w+ install\b|bun (install|i)\b|pip3? install\b|python3? -m pip install\b|uv sync\b|poetry (install|sync)\b)/;
// A server or watcher that never exits: `npm run dev`, `npm run start:sse`, `bin/dev`, `./bin/dev`,
// `bundle exec bin/dev`, `scripts/serve`, `make serve`, `--watch`.
// Match script/subcommand words after start-of-string, whitespace, or `:`, and match slash-prefixed
// executables (`bin/dev`, `./bin/dev`, `bundle exec bin/dev`, `scripts/serve`) only at the start of
// a command segment (optionally preceded by env vars or a runner wrapper) so path arguments like
// `pytest tests/serve` or `cd docs/dev && make html` are never falsely skipped.
const LONG_RUNNING =
  /(?:^|[\s:])(?:run\s+)?(?:dev|start|serve|watch)(?:[:_-][\w:.-]*)?(?=\s|$|&&|\|\||;)|(?:^|(?:&&|\|\||;)\s*)(?:(?:env\s+)?(?:[A-Za-z_]\w*=\S*\s+)*(?:(?:bundle\s+exec|(?:npm|pnpm|yarn|bun)\s+exec|(?:poetry|pipenv|uv)\s+run|(?:ba|z)?sh|exec|npx|pnpx|bunx|ruby|node|python3?)\s+)*)?(?:\.{1,2}\/|\/)?(?:[\w.-]+\/)+(?:(?:start|serve|watch)(?:[:_-][\w:.-]*)?(?=\s|$|&&|\|\||;)|dev(?:[:_-][\w:.-]*)?(?=\s*(?:$|&&|\|\||;|-(?!-?help\b|-?version\b|h\b|V\b)|(?!(?:build|test[\w-]*|lint|check|fmt|format|typecheck|bench|gen|generate|doc|docs|help|version|doctor|setup|init|clean|install|deps|compile|package|info|status|list|ls|diff|verify|audit|migrate|seed)(?=\s|$|&&|\|\||;))\w)))|--watch\b|compose up\b|docker run\b/;
const NETWORK_PIPED = /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(ba|z)?sh\b/;
const DESTRUCTIVE = /\brm\s+(?:(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-[a-z]*r[a-z]*\s+-[a-z]*f[a-z]*|-[a-z]*f[a-z]*\s+-[a-z]*r[a-z]*|--recursive\s+--force|--force\s+--recursive)\s+)+(?:--\s+)?['"]?(?:\/|~|\*|\$HOME|\$\{?HOME\}?)|\bkill\s+(?:-(?:9|KILL|SIGKILL)|-s\s+(?:9|KILL|SIGKILL))\b|\bkillall\b|\bpkill\b|\bumount\b|\bmkfs\b|\bdd\s+if=|\bdocker(?:\s+compose|-compose)\s+down\b[^\n;&|]*(?:-v\b|--volumes\b)|\bdocker\s+system\s+prune\b|\bdrop (database|table)\b|db:(reset|drop)|migrate(:| )reset|\btruncate\b|prisma migrate reset/i;
const DESTRUCTIVE_TARGET_NAME = /^(?:cleanup|clean|destroy|nuke|reset|purge|teardown|wipe)(?:[-:_].*)?$/i;
const RELEASE_TARGET_NAME = /^(?:release|publish)(?:[-:_](?!build\b|binary\b|bin\b|artifacts?\b).*)?$/i;
const SCRIPT_MUTATING_RELEASE = /\bgit\s+(?:push|tag|commit)\b|\b(?:npm|pnpm|yarn)\s+publish\b|\bgh\s+release\s+create\b/i;
const JS_EXEC_API = /\b(?:execSync|execFileSync|spawnSync|exec|execFile|spawn|execa|execaSync)\s*\(|\$\s*`/;
const JS_EXEC_CALL = /\b(?:execSync|execFileSync|spawnSync|exec|execFile|spawn|execa|execaSync)\s*\(([\s\S]{0,400}?)\)|\$\s*`([\s\S]{0,400}?)`/g;
const JS_SHELL_DANGEROUS =
  /\bgit\s+(?:push|tag|commit)\b|\b(?:npm|pnpm|yarn)\s+publish\b|\bgh\s+release\s+create\b|\brm\s+(?:(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-[a-z]*r[a-z]*\s+-[a-z]*f[a-z]*|-[a-z]*f[a-z]*\s+-[a-z]*r[a-z]*|--recursive\s+--force|--force\s+--recursive)\s+)+(?:--\s+)?['"]?(?:\/|~|\*|\$HOME|\$\{?HOME\}?)|\bkill\s+(?:-(?:9|KILL|SIGKILL)|-s\s+(?:9|KILL|SIGKILL))\b|\b(?:killall|pkill|umount|mkfs)\b|\bdd\s+if=|\bdocker(?:\s+compose|-compose)\s+down\b[^\n;&|]*(?:-v\b|--volumes\b)|\bdocker\s+(?:push|system\s+prune)\b|\b(?:drop\s+(?:database|table)|truncate\s+table|prisma\s+migrate\s+reset)\b|\b(?:vercel\s+--prod|firebase\s+deploy|fly\s+deploy|terraform\s+(?:apply|destroy)|kubectl\s+(?:apply|delete)|helm\s+(?:upgrade|install)|seed-prod)\b/i;
const JS_TEST_SCRIPT_PATH = /(?:^|\/)(?:test|tests|__tests__)\/|(?:\.|-)(?:test|spec)\.[cm]?[jt]sx?$/i;
const DEPLOY = /\b(npm|pnpm|yarn|cargo|uv|poetry) publish\b|\btwine\s+upload\b|\bgem\s+push\b|\bdotnet\s+nuget\s+push\b|\bdeploy\b|vercel --prod|firebase deploy|terraform (apply|destroy)|kubectl (apply|delete)|helm (upgrade|install)|gh release create|fly deploy|seed-prod/i;
const ENV_READ = /(?:process\.env\.|process\.env\[['"]|os\.environ(?:\.get)?\(?\[?['"]|getenv\(['"]|ENV\.fetch\(['"]|ENV\[['"])([A-Z][A-Z0-9_]*)/g;

// Every instruction result names the rule that produced it, and the report prints the rule's text.
export const INSTRUCTION_RULES: Record<string, string> = {
  "path-exists": "A file or folder the instructions name must exist in the repo, next to the instruction file, at the root or inside the package that owns it.",
  "script-exists": "A package-manager script the instructions run must be in the package.json of the folder it runs in.",
  "make-target": "A Make target the instructions run must be in the Makefile.",
  "package-manager": "Install and add commands must use the repo's package manager, and only npm, which every Node install has, may run scripts in a repo that uses another one.",
  "file-exists": "A file the instructions run, such as `node x.js` or `./script.sh`, must exist in the repo.",
  "folder-exists": "A folder the instructions change into, or pass with --directory, must exist in the repo.",
  "install-static": "Install commands are checked statically; the clean replay runs the frozen install instead.",
  "cli-help-verified": "A mutating, interactive or example-literal local CLI command is verified safely via its script's --help output (confirming the script, subcommand and flags exist) rather than executed verbatim.",
  "env-gated": "A database migration or env-gated script is verified statically (confirming the package script and its target file exist) rather than executed against a live environment.",
  "host-write": "A command that writes files or mutates state outside a container isn't replayed on the host.",
  replay: "A command that passes the static checks runs in a copy of the repo and must exit 0.",
  "replay-environment": "A replayed command that fails only because of the machine, such as a missing tool, the network or a credential, isn't counted against the repo.",
  "replay-budget": "No instruction starts once the audit's time budget is spent.",
  "replay-install": "Instructions replay only after the clean install succeeds.",
  "no-assessed-component": "Documented commands aren't replayed when no component in the repo could be assessed.",
  "live-test": "Commands with opt-in live test flags (--live) require live external access and aren't replayed.",
  "same-as-check": "An instruction that runs the same command as a check the audit already ran takes that check's result, and a failure counts once, under the check, not again as a wrong instruction.",
  consumer: "Usage for the package's users in a README, outside a section about developing the repo, isn't a step for working on this repo, unless it runs one of the repo's own scripts or Make targets.",
  "own-package": "A command that installs or runs this repo's own package, as its users would, isn't a step for working on this repo.",
  mention: "A command named in prose, as an example or inside a link, isn't given as a step to run.",
  negated: "A command the instructions say not to run isn't replayed.",
  elsewhere: "Steps written for another checkout or repository aren't checked against this one.",
  duplicate: "A README command that an earlier agent instruction file already gives is checked once, there.",
  vendored: "A third-party skill copied into the repo documents its own tool, not this repo.",
  placeholder: "A command with a placeholder to fill in can't be run as written.",
  interactive: "A command that asks questions as it runs can't be replayed unattended.",
  "adds-packages": "A command that adds or removes packages changes the dependencies, so it isn't replayed.",
  rewrites: "A lint or format command that rewrites files is run check-only by the commands check, not replayed as written.",
  links: "A command that links packages into the machine's global folder isn't replayed.",
  "built-program": "A program a build or a download makes first, such as `./app serve`, isn't in a clean checkout, so it isn't checked or replayed.",
  "unassessed-stack": "A command for a toolchain this audit doesn't assess, such as Go, isn't replayed.",
  downloads: "A runner command that downloads a package the repo doesn't depend on needs the network, which the replay doesn't provide.",
  risky: "A command that deploys, publishes, deletes data or pipes a download into a shell is never replayed.",
  "long-running": "A command that starts a long-running process, such as a dev server, isn't replayed.",
  sudo: "A command that uses sudo isn't replayed.",
  "machine-path": "A command that refers to a path on the author's machine isn't replayed.",
  "future-path": "A path the docs say will exist later isn't counted as stale.",
  "per-package": "A command written without its folder, whose script or file is in another package of the repo, runs in one of those packages, and the line doesn't say which, so it isn't replayed.",
  "pm-command": "A package-manager command that no package.json defines as a script, with words after it, reads as one of the package manager's own commands, so it isn't counted as a missing script.",
  "needs-step": "A replayed command whose output says another step must run first, such as \"Run 'rake test_app' first\", isn't shown wrong: the replay runs each instruction on its own.",
  "needs-build": "A replayed command that fails because one of the repo's own packages isn't built yet, such as a workspace package's missing dist/, isn't shown wrong: the replay doesn't build the workspace first.",
  waived: "A committed waiver marks this finding as a false positive; it no longer counts, and the report lists it.",
};

// A production credential: PROD, PRODUCTION or LIVE as a word of the name, next to a word that
// holds a secret or a connection string. PRODUCT_DATABASE_URL and MEDUSA_PRODUCTION_VERSION aren't.
export function prodCredential(name: string): boolean {
  const words = name.split("_");
  return words.some((w) => /^(PROD|PRODUCTION|LIVE)$/.test(w)) && words.some((w) => /^(KEY|SECRET|TOKEN|PASSWORD|PASSWD|PASS|PWD|CREDENTIALS?|AUTH|DSN|URL|URI|CONNECTION)$/.test(w));
}

export function isRisky(cmd: string): boolean {
  return NETWORK_PIPED.test(cmd) || DESTRUCTIVE.test(cmd) || DEPLOY.test(cmd);
}

const MAKE_VALUE_FLAGS = new Set(["-f", "--file", "--makefile", "-C", "--directory", "-I", "--include-dir", "-o", "--old-file", "-W", "--what-if", "--assume-new", "--new-file"]);

function parseMakeInvocation(words: string[], baseDir: string): { dir: string; makefile: string | null; targets: string[] } {
  let mdir = baseDir;
  let makefile: string | null = null;
  const targets: string[] = [];
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w === "--") {
      targets.push(...words.slice(i + 1).filter((t) => !t.includes("=")));
      break;
    }
    if (w === "-C" || w === "--directory") {
      if (words[i + 1]) mdir = normalize(join(mdir, words[++i]));
      continue;
    }
    if (w.startsWith("--directory=")) {
      mdir = normalize(join(mdir, w.slice("--directory=".length)));
      continue;
    }
    if (w === "-f" || w === "--file" || w === "--makefile") {
      if (words[i + 1]) makefile = words[++i];
      continue;
    }
    if (w.startsWith("--file=") || w.startsWith("--makefile=")) {
      makefile = w.slice(w.indexOf("=") + 1);
      continue;
    }
    if (MAKE_VALUE_FLAGS.has(w)) {
      i++;
      continue;
    }
    if (w === "-j" || w === "-l") {
      if (words[i + 1] && /^\d+(?:\.\d+)?$/.test(words[i + 1])) i++;
      continue;
    }
    if (w.startsWith("-") || w.includes("=")) continue;
    targets.push(w);
  }
  return { dir: mdir, makefile, targets };
}

function makeRuleDetail(tree: string, dir: string, target: string, makefile?: string | null): { prereqs: string[]; body: string } | null {
  const dirs = makefile ? [dir] : [dir, "."];
  for (const d of dirs) {
    const file = makefile ? normalize(join(d, makefile)) : makefileIn(tree, d);
    if (!file || file.startsWith("..") || !existsExact(tree, file)) continue;
    let text: string;
    try {
      text = readText(join(tree, file));
    } catch {
      continue;
    }
    const rule = makeRuleFor(targetsIn(text), target);
    if (!rule) continue;
    const lines = text.split("\n");
    const ruleRe = new RegExp(`^${rule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:(?!=)(.*)$`);
    const at = lines.findIndex((l) => ruleRe.test(l));
    if (at < 0) continue;
    const rawPrereqs = (lines[at].match(ruleRe)?.[1] ?? "").replace(/#.*$/, "").replace(/\|.*$/, "").trim();
    const prereqs = rawPrereqs
      .split(/\s+/)
      .filter((p) => p && !p.includes("$") && !p.startsWith("-"));
    const body: string[] = [];
    for (const l of lines.slice(at + 1)) {
      if (!/^\t/.test(l)) break;
      body.push(l.replace(/^\t[@-]*/, ""));
    }
    return { prereqs, body: body.join("\n") };
  }
  return null;
}

function isRiskyMakeTarget(tree: string, dir: string, target: string, makefile: string | null, visited: Set<string>, depth: number, checkName: boolean): boolean {
  if (checkName && DESTRUCTIVE_TARGET_NAME.test(target)) return true;
  if (depth > 6) return false;
  const key = `make:${dir}:${makefile ?? ""}:${target}`;
  if (visited.has(key)) return false;
  visited.add(key);
  const detail = makeRuleDetail(tree, dir, target, makefile);
  if (!detail) return false;
  if (detail.body && isRisky(detail.body)) return true;
  for (const p of detail.prereqs) {
    // Transitive prerequisites are judged by their recipe body content, not target name, so
    // ordinary `test: clean` (where `clean` only runs `rm -rf build`) isn't falsely flagged risky.
    if (isRiskyMakeTarget(tree, dir, p, makefile, visited, depth + 1, false)) return true;
  }
  if (detail.body) {
    for (const rawLine of detail.body.split("\n")) {
      const line = rawLine.trim().replace(/\$\(MAKE\)|\$\{MAKE\}/g, "make");
      if (!line || line.startsWith("#")) continue;
      if (isRiskyCommandInner(line, tree, dir, visited, depth + 1)) return true;
    }
  }
  return false;
}

function isRiskyCommandInner(cmd: string, tree: string | undefined, dir: string, visited: Set<string>, depth: number): boolean {
  if (isRisky(cmd)) return true;
  if (depth > 6) return false;
  const isDirect = depth === 0;
  for (const seg of shellSegments(cmd)) {
    const words = argv(seg);
    if (!words.length) continue;
    const tool = words[0];
    if (tool === "make") {
      const { dir: mdir, makefile, targets } = parseMakeInvocation(words, dir);
      for (const target of targets) {
        if (isDirect && (DESTRUCTIVE_TARGET_NAME.test(target) || RELEASE_TARGET_NAME.test(target))) return true;
        if (tree && isRiskyMakeTarget(tree, mdir, target, makefile, visited, depth + 1, isDirect)) return true;
      }
    } else if (tool === "npm" || tool === "pnpm" || tool === "yarn" || tool === "bun") {
      const sub = words[1];
      let script: string | null = null;
      if (sub === "run" || sub === "run-script") script = words.slice(2).find((w) => !w.startsWith("-")) ?? null;
      else if (sub && BUILTIN_RUN.has(sub)) script = sub;
      else if (tool !== "npm" && sub && !PM_COMMANDS.has(sub) && !sub.startsWith("-")) script = sub;
      if (script) {
        if (isDirect && (DESTRUCTIVE_TARGET_NAME.test(script) || RELEASE_TARGET_NAME.test(script))) return true;
        if (tree) {
          const key = `pkg:${dir}:${script}`;
          if (!visited.has(key)) {
            visited.add(key);
            const found = scriptsAt(tree, dir) ?? scriptsAt(tree, ".");
            const body = found?.scripts[script];
            if (typeof body === "string" && isRiskyCommandInner(body, tree, dir, visited, depth + 1)) return true;
          }
        }
      }
    } else if (/^\.{1,2}\//.test(tool) || /^(?:ba|z|da)?sh$/.test(tool)) {
      const scriptPath = /^\.{1,2}\//.test(tool) ? tool : words.slice(1).find((w) => !w.startsWith("-"));
      if (scriptPath && !scriptPath.startsWith("$")) {
        const stem = basename(scriptPath).replace(/\.(?:ba|z|da)?sh$/i, "");
        if (isDirect && (DESTRUCTIVE_TARGET_NAME.test(stem) || RELEASE_TARGET_NAME.test(stem))) return true;
        if (tree) {
          const candidates = [normalize(join(dir, scriptPath)), normalize(scriptPath)];
          const hit = candidates.find((p) => !p.startsWith("..") && existsExact(tree, p));
          if (hit) {
            const key = `sh:${hit}`;
            if (!visited.has(key)) {
              visited.add(key);
              try {
                const text = readText(join(tree, hit));
                const lines = text.split("\n").filter((l) => !l.trim().startsWith("#"));
                const body = lines.join("\n");
                if (isRisky(body) || SCRIPT_MUTATING_RELEASE.test(body)) return true;
                for (const l of lines) {
                  if (l.trim() && isRiskyCommandInner(l.trim(), tree, dirname(hit) === "." ? dir : dirname(hit), visited, depth + 1)) return true;
                }
              } catch {
                // unreadable script falls through to normal static checks
              }
            }
          }
        }
      }
    } else if (/^(?:node|tsx|ts-node)$/.test(tool)) {
      let scriptPath: string | undefined;
      let isTestRunner = false;
      for (let idx = 1; idx < words.length; idx++) {
        const w = words[idx];
        if (w === "--test" || w.startsWith("--test-")) {
          isTestRunner = true;
          continue;
        }
        if (w === "-e" || w === "--eval" || w === "-p" || w === "--print" || w === "-r" || w === "--require" || w === "--import" || w === "--loader") {
          idx++;
          continue;
        }
        if (w.startsWith("-")) continue;
        scriptPath = w;
        break;
      }
      if (!isTestRunner && scriptPath && !scriptPath.startsWith("$") && !JS_TEST_SCRIPT_PATH.test(scriptPath)) {
        const stem = basename(scriptPath).replace(/\.(?:[cm]?[jt]sx?)$/i, "");
        if (isDirect && (DESTRUCTIVE_TARGET_NAME.test(stem) || RELEASE_TARGET_NAME.test(stem))) return true;
        if (tree) {
          const candidates = [normalize(join(dir, scriptPath)), normalize(scriptPath)];
          const hit = candidates.find((p) => !p.startsWith("..") && existsExact(tree, p));
          if (hit && !JS_TEST_SCRIPT_PATH.test(hit)) {
            const key = `node:${hit}`;
            if (!visited.has(key)) {
              visited.add(key);
              try {
                const text = readText(join(tree, hit));
                if (isRiskyJsScript(text)) return true;
              } catch {
                // unreadable script falls through to normal static checks
              }
            }
          }
        }
      }
    }
  }
  return false;
}

// Strips // and /* */ comments from JS/TS source while keeping single, double, and template
// string literals intact so comment prose never trips script-exec safety checks.
function stripJsComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "'" || ch === '"') {
      out += ch;
      i++;
      while (i < src.length) {
        const c = src[i];
        out += c;
        i++;
        if (c === "\\" && i < src.length) {
          out += src[i];
          i++;
        } else if (c === ch || c === "\n") {
          break;
        }
      }
      continue;
    }
    if (ch === "`") {
      out += ch;
      i++;
      while (i < src.length) {
        const c = src[i];
        out += c;
        i++;
        if (c === "\\" && i < src.length) {
          out += src[i];
          i++;
        } else if (c === "`") {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out += " ";
      i += 2;
      while (i < src.length && src[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      out += " ";
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) i++;
      if (i < src.length) i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

// Checks JS/TS script contents for executed mutating/release/destructive shell commands only,
// ignoring comments, imports, identifiers, and harmless prose strings.
function isRiskyJsScript(text: string): boolean {
  const stripped = stripJsComments(text);
  if (!JS_EXEC_API.test(stripped)) return false;
  JS_EXEC_CALL.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JS_EXEC_CALL.exec(stripped)) !== null) {
    const rawArgs = m[1] ?? m[2] ?? "";
    const normalized = rawArgs.replace(/['"`\[\],]+/g, " ").replace(/\s+/g, " ");
    if (JS_SHELL_DANGEROUS.test(normalized)) return true;
  }
  // Catch helper wrappers (`const run = (c) => execSync(c); run("npm publish");`) when a string
  // literal begins with an explicit mutating/release/destructive shell command.
  const lit = /(['"`])((?:\\.|(?!\1)[^\\\n]){3,240})\1/g;
  while ((m = lit.exec(stripped)) !== null) {
    const inner = m[2].trim();
    if (JS_SHELL_DANGEROUS.test(inner) && /^(?:git|npm|pnpm|yarn|gh|rm|kill|killall|pkill|umount|mkfs|dd|docker|drop|truncate|prisma|vercel|firebase|fly|terraform|kubectl|helm|seed-prod)\b/i.test(inner)) {
      return true;
    }
  }
  return false;
}

// Inspects not only the command text itself, but also destructive target/script names and the
// underlying Makefile recipe (including prerequisites and recursive $(MAKE)), package.json script
// body, or shell script contents before replaying.
export function isRiskyCommand(cmd: string, tree?: string, dir = "."): boolean {
  return isRiskyCommandInner(cmd, tree, dir, new Set<string>(), 0);
}

export type Cue = "example" | "negated" | "link_text" | "deleted" | "table_name" | "table_split";

interface Extracted {
  kind: "command" | "path";
  text: string;
  line: number;
  via: "fence" | "code" | "link";
  // The headings the item sits under, outermost first.
  headings: string[];
  cue?: Cue;
  // A checkout or repository the steps around it are written for, when it isn't this one.
  elsewhere?: string;
  // Another repository the paragraph names, for a path: the path is that repository's.
  otherRepo?: string;
  // The lockfile the line introducing a code block names, as in "**npm** (`package-lock.json`):",
  // when the guide gives one block per package manager.
  forLockfile?: string;
  // The folder of this repo the section says to work in.
  within?: string;
  // A folder named right after a command that this checkout doesn't have, as in "`bin/rails x`
  // (from `server/`)".
  trailingDir?: string;
  // A link's #fragment.
  anchor?: string;
}

const EXAMPLE_CUE = /\b(like|such as|e\.g\.|eg\.|for example|for instance|i\.e\.|say|as in)[\s,:]*[("'`]*$/i;
const NEGATED_CUE = /\b(never|don't|do not|doesn't|does not|must not|mustn't|should not|shouldn't|avoid|instead of|rather than|not with|not by|nor)\b|(?:^\s*|[.;:!?\-–—]\s*|\(\s*)not\s*$/i;
const DELETED_CUE = /\b(is|are|was|were|has been|have been|got)\s+(now\s+)?(gone|deleted|removed|retired|dropped)\b|\((deleted|removed|gone|retired)\)|\bno longer (exists?|used|there)\b|\bused to (be|live)\b/i;
// A folder named right after a span, for that span only: "`go generate ./...` in the `tsc` module",
// or "`pnpm run test:prepare` in `dev-packages/e2e-tests`" at the end of a clause.
const TRAILING_DIR = /^\s+(?:from\s+)?(?:in|inside|within)\s+(?:the\s+)?`([^`]+)`(?:\s+(?:module|package|crate|workspace|directory|folder|subdirectory|subfolder)\b|\s*(?=[.,;:)]|$))|^\s+\(from\s+`([^`]+)`\)/i;
// A span that names an approach or tool rather than giving a step: "the `data.sql` + `make explain` approach",
// "the `go test` command" (unless introduced by an imperative like "Run the `npm test` command").
const NAMES_APPROACH = /^\s+(?:approach|method|technique|workflow)\b/i;
const NAMES_TOOL_NOUN = /^\s+(?:command|tool|runner|subcommand|binary|cli|utility|invocation)\b/i;
const IMPERATIVE_BEFORE = /\b(?:run|use|execute|invoke|call|try)\s+(?:the\s+|this\s+|a\s+|an\s+)?$/i;
// An inline prose mention of a generic 2-word runner (`the `go test` command`, `using `go test``) or a
// regex alternation (`go (build|test)`), not a concrete runnable step (and not shell `(a || b)`).
const REGEX_ALTERNATION = /\([^()]*[^\s|]\|(?!\|)[^\s|][^()]*\)/;
const BARE_GENERIC_RUNNER = /^(?:go|cargo|dotnet|npm|pnpm|yarn|uv|pytest|python3?)\s+(?:test|build|run|vet|lint|check)$/;
const PROSE_BEFORE_RUNNER = /\b(?:the|a|an|like|or)\s*$/i;

function inExampleParenthetical(raw: string, index: number): boolean {
  const before = raw.slice(0, index);
  const open = before.lastIndexOf("(");
  if (open < 0 || before.indexOf(")", open) >= 0) return false;
  return /\b(?:e\.g\.|eg\.|i\.e\.|(?:for example|for instance|such as|like)\b)/i.test(before.slice(open));
}
// A sentence about a storage bucket or an upstream package: a path in it is the bucket's or the
// package's, as in "The S3 sync step excludes the entire `api/providers/` subtree" or "Include barrel
// exports (`enums/index.ts`, etc.) if the upstream has them".
const OFF_REPO_SENTENCE = /\b(?:S3|GCS)\b|\b(?:[Bb]uckets?|[Uu]pstream)\b/;
const ELSEWHERE_CUE = /\b(inside|within|in|work (?:in|from)|runs? (?:\w+ )?from|navigate to|go to|switch to|cd into)\s+(the\s+)?`([^`]+)`\s*(directory|folder|subdirectory|subfolder|sub-directory|repo|repository|checkout|clone|project)?/i;
// A span on either side of an arrow or "becomes" illustrates a convention, as in "`src/a.ts` →
// `test/a.test.ts`", rather than naming a file of this repo.
const MAPS_FROM = /^\s*(→|->|⟶|=>|becomes\b|turns into\b|maps to\b)/i;
const MAPS_TO = /(→|->|⟶|=>|\bbecomes|\bturns into|\bmaps to)\s*$/i;
// A paragraph that names another repository: paths in it are that repository's.
const OTHER_REPO: RegExp[] = [/`([\w.-]+\/[\w.-]+)`\s+(?:repo|repository)\b/i, /\b(?:repo|repository)\s*[:(]?\s*`([\w.-]+\/[\w.-]+)`/i, /\bin\s+the\s+(?:private\s+|public\s+)?([A-Z][\w.-]*)\s+(?:repo|repository)\b/];
const CHECKOUT_CUE = /\b(checked out|check it out|clone|cloned|checkout)\b/i;

// The prose right before an inline span, cut at the last clause break, so "don't run `a`, run `b`"
// reads `b` as a step. The period (and optional trailing comma) of "e.g.," or "i.e.," isn't a break.
function clauseBefore(before: string): string {
  const masked = before.replace(/\b(e\.g|i\.e|eg|etc|vs|cf)\.(,?)/gi, (m) => m.replace(/\./g, "\u0000").replace(/,/g, "\u0001"));
  return (masked.split(/[.!?;,]\s+|\s+(?:but|then|and then)\s+/).pop() ?? masked).replace(/\u0000/g, ".").replace(/\u0001/g, ",");
}

// The paragraph or list item each line sits in, joined into one line, so a cue on the line before
// a span, such as "(repo" ending one line and the repository's name starting the next, is seen.
function paragraphs(lines: string[]): string[] {
  const out = new Array<string>(lines.length).fill("");
  let start = 0;
  const flush = (end: number) => {
    const text = lines.slice(start, end).join(" ");
    for (let j = start; j < end; j++) out[j] = text;
    start = end;
  };
  lines.forEach((raw, i) => {
    if (!raw.trim() || /^\s*(```|#{1,6}\s)/.test(raw)) {
      flush(i);
      start = i + 1;
    } else if (i > start && /^\s*(?:[-*+]|\d+[.)])\s+/.test(raw)) flush(i);
  });
  flush(lines.length);
  return out;
}

// The repository other than this one that a paragraph names, if any: "the private
// `langfuse/infrastructure` repo", "(repo `org/name`)", "in the Turborepo repository", or an
// `org/name` the paragraph says to clone or check out.
function otherRepoIn(text: string, exists?: (p: string) => boolean): string | undefined {
  for (const re of OTHER_REPO) {
    const name = text.match(re)?.[1];
    if (name && !exists?.(name.replace(/\/$/, ""))) return name;
  }
  if (CHECKOUT_CUE.test(text)) {
    for (const m of text.matchAll(/`([\w.-]+\/[\w.-]+)`/g)) if (!/\.\w+$/.test(m[1]) && !exists?.(m[1])) return m[1];
  }
  return undefined;
}

// The sentence or table cell around a position, so "`a` is gone" says nothing about `b` next to it.
function sentenceAt(raw: string, index: number): string {
  const breaks = /[.!?](?=\s)|\|/g;
  let start = 0;
  let end = raw.length;
  for (const m of raw.matchAll(breaks)) {
    if (m.index! < index) start = m.index! + 1;
    else {
      end = m.index!;
      break;
    }
  }
  return raw.slice(start, end);
}

// The prose of the sentence around a position in a paragraph, without its code spans, so a word
// inside a span, as in `scripts/sync-upstream.sh`, isn't read as the sentence's.
function proseSentence(paragraph: string, index: number): string {
  const masked = paragraph.replace(/\b(e\.g|i\.e|eg|etc|vs|cf)\./gi, (m) => m.replace(/\./g, "\u0000"));
  let start = 0;
  let end = masked.length;
  for (const m of masked.matchAll(/[.!?](?=\s)|\|/g)) {
    if (m.index! < index) start = m.index! + 1;
    else {
      end = m.index!;
      break;
    }
  }
  return masked.slice(start, end).replace(/`[^`]*`/g, " ");
}

// The texts of the links in markdown that point off the repo, as "[docs/rules.md](https://github.com/
// other/repo/blob/main/docs/rules.md)": a span with the same text names that file, not one of this repo.
export function offRepoLinkTexts(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(/\[([^\]]+)\]\((?:https?:)?\/\/[^)\s]+\)/g)) out.add(m[1].replace(/`/g, "").trim().replace(/\/$/, ""));
  return out;
}

// GitHub's anchor for a heading: lowercase, punctuation dropped, spaces as hyphens.
function headingSlug(heading: string): string {
  return heading.toLowerCase().replace(/[`*_]/g, "").replace(/[^\w\s-]/g, "").trim().replace(/\s/g, "-");
}

function inLinkText(raw: string, start: number, end: number): boolean {
  const open = raw.lastIndexOf("[", start);
  return open >= 0 && raw.indexOf("]", open) >= end && /^[^[]*\]\(/.test(raw.slice(end));
}

const BACK_TO_ROOT = /\b(root (project )?(directory|folder)|repo(sitory)? root|top[- ]level (directory|folder))\b/i;

// A table column that names tools rather than giving commands: Runner, Tool, Framework.
const TOOL_COLUMN = /^(test )?(runner|tool|framework)s?$/i;

function tableCells(raw: string): string[] {
  return raw.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim().replace(/`/g, ""));
}

function indentOf(raw: string): number {
  return raw.match(/^\s*(?:(?:[-*+]|\d+[.)])\s+)?/)?.[0].length ?? 0;
}

function gitCloneTarget(cmd: string): string | null {
  const m = cmd.match(/^git\s+clone\s+(.+)$/);
  if (!m) return null;
  const toks = m[1].trim().split(/\s+/);
  const pos: string[] = [];
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t === "-b" || t === "--branch" || t === "-o" || t === "--origin" || t === "--depth" || t === "--filter" || t === "-c" || t === "--config") {
      i++;
      continue;
    }
    if (t.startsWith("-")) continue;
    pos.push(t);
  }
  if (pos.length >= 2) return pos[1].replace(/\/$/, "");
  if (pos.length === 1) {
    const seg = pos[0].replace(/\/+$/, "").split(/[/:]/).pop()?.replace(/\.git$/i, "");
    return seg || null;
  }
  return null;
}

export function extractFromMarkdown(text: string, opts: { exists?: (p: string) => boolean; selfNames?: ReadonlySet<string> } = {}): Extracted[] {
  const out: Extracted[] = [];
  const lines = text.split("\n");
  const paragraph = paragraphs(lines);
  let inFence = false;
  let fenceLang = "";
  let inFrontmatter = lines[0]?.trim() === "---";
  let pending: { text: string; line: number } | null = null;
  const headings: { level: number; text: string }[] = [];
  let away: { target: string; indent: number } | null = null;
  // A folder of this repo a step says to work in, such as "Navigate to the `ui` directory". It holds
  // to the end of the step's section (the next heading of the same or a higher level), or until a
  // line says to work from the root again, such as "(while in the root project directory)".
  let within: { dir: string; level: number } | null = null;
  // A `cd dir` line inside a code block sets the folder for the rest of that block: a folder of this
  // repo, or one the block leaves to the reader, such as `cd src/<server>`.
  let fenceDir: { within: string } | { elsewhere: string } | null = null;
  let clonedSelfDir: string | null = null;
  let fenceLockfile: string | undefined;
  // The header cells of the markdown table the line is in.
  let tableHeader: string[] | null = null;
  lines.forEach((raw, i) => {
    const lineNo = i + 1;
    if (inFrontmatter) {
      if (i > 0 && raw.trim() === "---") inFrontmatter = false;
      return;
    }
    const fence = raw.match(/^\s*```(\w*)/);
    if (!inFence && within && BACK_TO_ROOT.test(raw)) within = null;
    if (!inFence && away && raw.trim() && indentOf(raw) <= away.indent && !fence) away = null;
    if (fence) {
      if (!inFence) {
        inFence = true;
        fenceLang = fence[1].toLowerCase();
        const intro = lines.slice(0, i).reverse().find((l) => l.trim()) ?? "";
        fenceLockfile = /:\s*$/.test(intro) ? [...intro.matchAll(/`([^`]+)`/g)].map((m) => m[1].trim()).find((s) => LOCKFILE_NAMES.has(s)) : undefined;
      } else inFence = false;
      pending = null;
      fenceDir = null;
      clonedSelfDir = null;
      return;
    }
    const where = { headings: headings.map((h) => h.text), ...(away ? { elsewhere: away.target } : {}), ...(within ? { within: within.dir } : {}) };
    if (inFence) {
      if (!SHELL_LANGS.has(fenceLang)) return;
      const part = raw.trim().replace(/^\$\s+/, "");
      const joined: { text: string; line: number } = pending ? { text: `${pending.text} ${part}`, line: pending.line } : { text: part, line: lineNo };
      if (part.endsWith("\\")) {
        pending = { text: joined.text.slice(0, -1).trim(), line: joined.line };
        return;
      }
      pending = null;
      const cmd = joined.text.replace(/\s+#(\s.*)?$/, "").trim();
      // Handle `git clone <this-repo>` (standalone or chained with `&& cd <repo>`) so README Quick
      // Starts that clone and `cd` into the audited repo stay at `.` instead of `elsewhere`.
      const cloneAndCd = cmd.match(/^(git\s+clone\s+[^&;]+?)\s*&&\s*cd\s+(\S+)$/);
      if (cloneAndCd) {
        const cloned = gitCloneTarget(cloneAndCd[1].trim());
        const target = cloneAndCd[2].replace(/\/$/, "");
        if (cloned && opts.selfNames?.has(cloned.toLowerCase()) && target.toLowerCase() === cloned.toLowerCase()) {
          clonedSelfDir = cloned;
          fenceDir = null;
          return;
        }
        fenceDir = !PLACEHOLDER.test(target) && opts.exists?.(target) ? { within: target } : { elsewhere: target };
        return;
      }
      const cloned = gitCloneTarget(cmd);
      if (cloned && opts.selfNames?.has(cloned.toLowerCase())) {
        clonedSelfDir = cloned;
        return;
      }
      const cd = cmd.match(/^cd\s+(\S+)$/)?.[1];
      if (cd) {
        const target = cd.replace(/\/$/, "");
        if (clonedSelfDir && target.toLowerCase() === clonedSelfDir.toLowerCase()) {
          fenceDir = null;
          return;
        }
        fenceDir = !PLACEHOLDER.test(target) && opts.exists?.(target) ? { within: target } : { elsewhere: target };
        return;
      }
      const inBlock = fenceDir ? ("within" in fenceDir ? { ...where, within: fenceDir.within } : { ...where, elsewhere: fenceDir.elsewhere }) : where;
      if (cmd && !cmd.startsWith("#") && COMMAND_START.test(cmd)) out.push({ kind: "command", text: cmd, line: joined.line, via: "fence", ...inBlock, ...(fenceLockfile ? { forLockfile: fenceLockfile } : {}) });
      return;
    }
    if (/^\s*\|/.test(raw)) {
      if (/^\s*\|?\s*:?-{3,}/.test(lines[i + 1] ?? "")) tableHeader = tableCells(raw);
    } else tableHeader = null;
    const heading = raw.match(/^(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      while (headings.length && headings[headings.length - 1].level >= level) headings.pop();
      headings.push({ level, text: heading[2].replace(/`/g, "") });
      away = null;
      if (within && level <= within.level) within = null;
    }
    const awayStart = away;
    const withinStart = within;
    const scope = raw.match(ELSEWHERE_CUE);
    if (scope && opts.exists) {
      const target = scope[3].replace(/\/$/, "");
      const named = Boolean(scope[4]) || /^(navigate|go|switch|cd|work|runs?)\b/i.test(scope[1]);
      if (!opts.exists(target) && (target.includes("/") || scope[4])) away = { target: scope[3], indent: indentOf(raw) };
      else if (opts.exists(target) && named && !/\.\w+$/.test(target)) within = { dir: target, level: headings.length ? headings[headings.length - 1].level : 0 };
    }
    // A folder cue on this line holds for the spans before it ("`uv run pytest` in `src/<server>`")
    // when it points elsewhere, and for the spans after it when it names a folder to work in; never
    // for the folder it names.
    const cueStart = scope?.index ?? Infinity;
    const cueEnd = scope ? scope.index! + scope[0].length : Infinity;
    const headingTexts = headings.map((h) => h.text);
    const placeAt = (at: number) => {
      const a = away !== awayStart && at < cueStart ? away : awayStart;
      const w = within !== withinStart && at >= cueEnd ? within : withinStart;
      return { headings: headingTexts, ...(a ? { elsewhere: a.target } : {}), ...(w ? { within: w.dir } : {}) };
    };
    const here = placeAt(Infinity);
    const otherRepo = otherRepoIn(paragraph[i], opts.exists);
    const lineAt = paragraph[i].indexOf(raw);
    for (const m of raw.matchAll(/`([^`]+)`/g)) {
      const span = m[1].trim();
      const before = clauseBefore(raw.slice(0, m.index));
      const column = tableHeader ? tableHeader[raw.slice(0, m.index).split("|").length - 2] : undefined;
      const after = raw.slice(m.index! + m[0].length);
      const mapped = MAPS_FROM.test(after) || MAPS_TO.test(raw.slice(0, m.index)) || (!raw.slice(0, m.index).trim() && MAPS_TO.test(lines[i - 1] ?? ""));
      // In a table row, `a | | b` is `a || b` broken by the cell separator.
      const split = /^\s*\|/.test(raw) && /\|\s+\|/.test(span);
      const imperative = IMPERATIVE_BEFORE.test(before);
      const proseRunner = !imperative && BARE_GENERIC_RUNNER.test(span) && PROSE_BEFORE_RUNNER.test(before);
      const isExampleSpan =
        EXAMPLE_CUE.test(before) ||
        NAMES_APPROACH.test(after) ||
        (!imperative && NAMES_TOOL_NOUN.test(after)) ||
        inExampleParenthetical(raw, m.index!) ||
        REGEX_ALTERNATION.test(span) ||
        proseRunner;
      const cue: Cue | undefined = inLinkText(raw, m.index!, m.index! + m[0].length) ? "link_text" : column && TOOL_COLUMN.test(column) ? "table_name" : split ? "table_split" : isExampleSpan ? "example" : NEGATED_CUE.test(before) ? "negated" : DELETED_CUE.test(sentenceAt(raw, m.index!)) ? "deleted" : undefined;
      const trailingMatch = after.match(TRAILING_DIR);
      const trailing = (trailingMatch?.[1] ?? trailingMatch?.[2])?.replace(/\/$/, "");
      const at = placeAt(m.index!);
      const place = trailing && opts.exists?.(trailing) && !/\.\w+$/.test(trailing) && !at.elsewhere ? { ...at, within: trailing } : at;
      const missingDir = trailing && opts.exists && !opts.exists(trailing) && !/\.\w+$/.test(trailing) ? { trailingDir: trailing } : {};
      const base = { line: lineNo, via: "code" as const, ...place, ...(cue ? { cue } : {}) };
      const offRepo = otherRepo ?? (lineAt >= 0 && OFF_REPO_SENTENCE.test(proseSentence(paragraph[i], lineAt + m.index!)) ? "a bucket or upstream package the sentence names" : undefined);
      if (COMMAND_START.test(span) && span.includes(" ")) out.push({ kind: "command", text: span, ...base, ...missingDir });
      else if (PATH_LIKE.test(span) && !span.startsWith("http") && !span.includes("<")) out.push({ kind: "path", text: span, ...base, ...(mapped && !cue ? { cue: "example" as const } : {}), ...(offRepo ? { otherRepo: offRepo } : {}) });
    }
    // Strip inline backtick code spans before extracting markdown links so documentation examples
    // like `` `[Title](./path/to/file.md)` `` are never checked as live links.
    const rawWithoutCodeSpans = raw.replace(/`[^`]*`/g, (s) => " ".repeat(s.length));
    for (const m of rawWithoutCodeSpans.matchAll(/\[[^\]]*\]\(([^)\s#?]+)(?:[?#]([^)\s]*))?(?:\s+"[^"]*")?\)/g)) {
      const target = m[1];
      // A scheme, an anchor or a protocol-relative //host link points off the repo.
      if (/^([a-z][\w+.-]*:|#|\/\/)/i.test(target) || target.includes("<")) continue;
      const anchor = m[0].includes("#") && m[2] ? { anchor: m[2] } : {};
      out.push({ kind: "path", text: target, line: lineNo, via: "link", ...here, ...anchor, ...(otherRepo ? { otherRepo } : {}) });
    }
  });
  const seen = new Map<string, number>();
  const deduped: Extracted[] = [];
  for (const e of out) {
    const key = `${e.kind}:${e.text}`;
    const prevIdx = seen.get(key);
    if (prevIdx === undefined) {
      seen.set(key, deduped.length);
      deduped.push(e);
    } else if (
      e.kind === "command" &&
      e.headings.some((h) => DEV_HEADING.test(h)) &&
      !deduped[prevIdx].headings.some((h) => DEV_HEADING.test(h))
    ) {
      deduped[prevIdx] = e;
    }
  }
  return deduped;
}

function scriptsAt(tree: string, dir: string): { scripts: Record<string, string>; at: string } | null {
  let d = dir;
  while (true) {
    const pkg = readPackageJson(join(tree, d));
    if (pkg) return { scripts: pkg.scripts ?? {}, at: d };
    if (d === "." || d === "") return null;
    d = dirname(d);
  }
}

// The names GNU make reads in a folder, in the order it tries them.
const MAKEFILES = ["GNUmakefile", "makefile", "Makefile"];

function makefileIn(tree: string, dir: string): string | null {
  const name = MAKEFILES.find((n) => existsExact(tree, join(dir, n)));
  return name ? join(dir, name) : null;
}

// The targets `make` sees from a folder: its makefile's and those of the files it includes. open:
// an include the audit couldn't read, such as one named by a variable or a glob, or one not in the
// tree, so a target it didn't find may still be defined.
function makeTargets(tree: string, dir: string): { targets: string[]; open: boolean } | null {
  for (const d of [dir, "."]) {
    const file = makefileIn(tree, d);
    if (!file) continue;
    const targets: string[] = [];
    const seen = new Set<string>();
    let open = false;
    const read = (rel: string) => {
      if (seen.has(rel)) return;
      seen.add(rel);
      const text = readText(join(tree, rel));
      const found = targetsIn(text);
      targets.push(...found);
      // A Makefile with variable-computed target headers (e.g. `$(TARGETS):` from `$(shell ...)` or
      // an included file) cannot be statically enumerated in full.
      if (/^[ \t]*(?:[\w.%/-]*\$(?:\([^)]+\)|\{[^}]+\})[\w.%/-]*)(?:\s+(?:[\w.%/-]*\$(?:\([^)]+\)|\{[^}]+\})[\w.%/-]*|[\w.%/-]+))*\s*:{1,2}(?![:=])/m.test(text)) {
        open = true;
      }
      for (const m of text.matchAll(/^[ \t]*-?s?include[ \t]+(.+)$/gm)) {
        for (const name of m[1].replace(/#.*$/, "").trim().split(/\s+/).filter(Boolean)) {
          const inc = normalize(join(d, name));
          if (/[$*?[]/.test(name) || !existsExact(tree, inc)) open = true;
          else read(inc);
        }
      }
    };
    read(file);
    return { targets, open };
  }
  return null;
}

const OTHER_STACK_RECIPES: Record<string, RegExp> = { go: /^\s*(go|golangci-lint|gofmt)\s/m, rust: /^\s*(cargo|rustc)\s/m };

// The commands a Make target runs, without the @ and - prefixes.
export function makeRecipe(tree: string, dir: string, target: string): string {
  for (const d of [dir, "."]) {
    const file = makefileIn(tree, d);
    if (!file) continue;
    let text: string;
    try {
      text = readText(join(tree, file));
    } catch {
      continue;
    }
    const rule = makeRuleFor(targetsIn(text), target);
    if (!rule) continue;
    const lines = text.split("\n");
    const at = lines.findIndex((l) => new RegExp(`^${rule.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:(?!=)`).test(l));
    if (at < 0) continue;
    const body: string[] = [];
    for (const l of lines.slice(at + 1)) {
      if (!/^\t/.test(l)) break;
      body.push(l.replace(/^\t[@-]*/, ""));
    }
    return body.join("\n");
  }
  return "";
}

// The folder a command from an instruction file runs in: the nearest folder at or above the file
// with a package manifest, so a skill under .claude/skills/ runs at the root and a package's own
// AGENTS.md runs in that package.
export function packageDirOf(tree: string, file: string): string {
  let d = dirname(file) === "" ? "." : dirname(file);
  while (d !== "." && d !== "") {
    if (["package.json", "pyproject.toml", "setup.py"].some((m) => existsExact(tree, join(d, m)))) return d;
    d = dirname(d);
  }
  return ".";
}

// The shell pieces of a command line: split on &&, ||, ;, | and &, outside quotes.
export function shellSegments(cmd: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      else if (ch === "\\" && quote === '"') cur += cmd[++i] ?? "";
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "\\") {
      cur += ch + (cmd[++i] ?? "");
      continue;
    }
    if (cmd.startsWith("&&", i) || cmd.startsWith("||", i)) {
      out.push(cur);
      cur = "";
      i++;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      out.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim()).filter(Boolean);
}

function argv(segment: string): string[] {
  const words = segment.split(/\s+/).map((w) => w.replace(/^["']|["']$/g, ""));
  while (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  if (words[0] === "env" || words[0] === "time") words.shift();
  return words.filter(Boolean);
}

// Names this repo publishes, as packages or commands: what its users install and run.
interface RepoNames {
  own: Set<string>;
  deps: Set<string>;
}

const KNOWN_BINS: Record<string, string> = { tsc: "typescript", tsserver: "typescript", playwright: "@playwright/test", biome: "@biomejs/biome", "ts-node": "ts-node", tsx: "tsx", vite: "vite", vitest: "vitest", jest: "jest", eslint: "eslint", prettier: "prettier", next: "next", turbo: "turbo", changeset: "@changesets/cli", "lint-staged": "lint-staged", husky: "husky", rimraf: "rimraf", tsup: "tsup", tsdown: "tsdown", attw: "@arethetypeswrong/cli" };

function repoNames(tree: string, profile: Profile): RepoNames {
  const own = new Set<string>();
  const deps = new Set<string>();
  for (const m of profile.manifests) {
    const dir = dirname(m);
    if (m.endsWith("package.json")) {
      const pkg = readPackageJson(join(tree, dir)) as (ReturnType<typeof readPackageJson> & { bin?: string | Record<string, string>; peerDependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }) | null;
      if (!pkg) continue;
      if (pkg.name) own.add(pkg.name);
      if (pkg.name && typeof pkg.bin === "string") own.add(pkg.name.replace(/^@[^/]+\//, ""));
      if (pkg.bin && typeof pkg.bin === "object") for (const b of Object.keys(pkg.bin)) own.add(b);
      for (const group of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies, pkg.optionalDependencies]) for (const d of Object.keys(group ?? {})) deps.add(d);
    } else if (m.endsWith("pyproject.toml")) {
      const text = pyproject(join(tree, dir));
      const name = text.match(/^\[project\][\s\S]*?^name\s*=\s*["']([^"']+)["']/m)?.[1];
      if (name) own.add(name);
      const scripts = text.match(/^\[project\.scripts\][^\n]*\n([\s\S]*?)(?=^\[|(?![\s\S]))/m)?.[1] ?? "";
      for (const s of scripts.matchAll(/^["']?([\w.-]+)["']?\s*=/gm)) own.add(s[1]);
    }
  }
  return { own, deps };
}

function packageName(spec: string): string {
  return spec.startsWith("@") ? spec.replace(/^(@[^/@]+\/[^@]+)@.*$/, "$1") : spec.replace(/@.*$/, "");
}

function localTool(names: RepoNames, pkg: string): boolean {
  if (names.deps.has(pkg) || names.own.has(pkg)) return true;
  if (KNOWN_BINS[pkg] && names.deps.has(KNOWN_BINS[pkg])) return true;
  return [...names.deps].some((d) => d.replace(/^@[^/]+\//, "") === pkg);
}

const BUILTIN_RUN = new Set(["test", "start", "stop", "restart"]);
const PM_COMMANDS = new Set(["install", "i", "ci", "add", "remove", "rm", "uninstall", "exec", "dlx", "x", "init", "create", "why", "list", "ls", "outdated", "update", "up", "upgrade", "audit", "link", "unlink", "pack", "publish", "version", "config", "help", "workspace", "workspaces", "set", "plugin", "constraints", "dedupe", "npm", "info", "cache", "bin", "patch", "unplug", "rebuild", "node", "global", "import", "licenses", "store", "env", "setup", "prune", "root", "fetch", "deploy", "recursive", "-r", "whoami", "login", "logout", "deprecate", "dist-tag", "owner", "search", "view", "doctor", "explain", "run", "run-script"]);
const WORKSPACE_FLAG = /^(-w|--workspace|--filter|-F|--dir|-C|--prefix|--cwd)(=(.*))?$/;
const RUNNERS = new Set(["npx", "pnpx", "bunx", "uvx"]);
const BUILD_OUTPUT = /(^|\/)(dist|build|out|\.next|coverage|target|node_modules)\//;
const OTHER_STACKS: Record<string, string> = { go: "go", cargo: "rust" };

interface CheckCtx {
  tree: string;
  profile: Profile;
  fileDir: string;
  names: RepoNames;
  via: Extracted["via"];
  // Folders a guide of the repo says one of its steps makes, such as a clone of a starter app.
  made: string[];
  files: () => string[];
}

// A static check's verdict on one command. skip and access name why it isn't replayed; repo says
// it runs one of the repo's own scripts or targets, so it is about this repo wherever it's written.
interface Check {
  result: "pass" | "fail";
  rule: string;
  reason?: string;
  skip?: string;
  access?: string;
  repo?: boolean;
}

const PASS: Check = { result: "pass", rule: "replay" };

function pathIn(ctx: CheckCtx, dir: string, p: string): boolean {
  return [dir, ctx.fileDir, "."].some((d) => existsExact(ctx.tree, normalize(join(d, p))));
}

function pmAt(ctx: CheckCtx, dir: string): string | null {
  const owner = ctx.profile.components.filter((c) => c.packageManager && (c.path === "." || dir === c.path || dir.startsWith(c.path + "/"))).sort((a, b) => b.path.length - a.path.length)[0];
  return owner?.packageManager ?? ctx.profile.packageManager;
}

function checkRunner(ctx: CheckCtx, dir: string, words: string[]): Check {
  let i = 1;
  while (i < words.length && words[i].startsWith("-")) i += /^(-p|--package)$/.test(words[i]) ? 2 : 1;
  const spec = words[i];
  if (!spec) return PASS;
  if (/^\.{1,2}\//.test(spec)) return pathIn(ctx, dir, spec) ? PASS : { result: "fail", rule: "file-exists", reason: `${spec} doesn't exist` };
  const pkg = packageName(spec);
  if (ctx.names.own.has(pkg) && !ctx.names.deps.has(pkg)) return { ...PASS, rule: "own-package", skip: `not replayed: it runs ${pkg}, this repo's own package, as its users would` };
  if (localTool(ctx.names, pkg)) return PASS;
  return { ...PASS, rule: "downloads", access: `not replayed: it downloads ${pkg} from the registry, which the replay doesn't provide` };
}

const ENV_GATED_SCRIPT = /^(?:(?:db|database|prisma|drizzle|knex|typeorm)[:_-])?(?:exec[-_])?migrations?$|^(?:db|database|prisma|drizzle|knex|typeorm|schema)[:_-](?:migrate|exec[-_]migrations?|push|seed|reset|sync|deploy)$/i;

function checkPackageManager(ctx: CheckCtx, dir: string, all: string[]): Check {
  // Folder and workspace flags, with their values, come out first: `pnpm --dir web test` runs web's test.
  const folders: string[] = [];
  const words: string[] = [];
  for (let i = 0; i < all.length; i++) {
    const m = all[i].match(WORKSPACE_FLAG);
    if (!m || i === 0) {
      words.push(all[i]);
      continue;
    }
    // pnpm's -w means the workspace root and takes no value.
    if (all[0] === "pnpm" && m[1] === "-w" && !m[3]) continue;
    const value = m[3] ?? all[++i];
    if (value !== undefined) folders.push(value);
  }
  const tool = words[0];
  const sub = words[1];
  if (tool !== "npm" && sub && ["dlx", "x"].includes(sub)) return checkRunner(ctx, dir, words.slice(1));
  if (sub && !/^(-|[a-z@])[\w:.@/=-]*$/i.test(sub)) return { ...PASS, rule: "mention", skip: "not replayed: it is output quoted in the instructions, not a command" };
  if (sub === "link" || sub === "unlink") return { ...PASS, rule: "links", skip: "not replayed: it links packages into the machine's global folder" };
  const pm = pmAt(ctx, dir);
  const nodeRepo = pm === "npm" || pm === "pnpm" || pm === "yarn" || pm === "bun";
  const otherPm = nodeRepo && tool !== pm;
  const args = words.slice(2).filter((w) => !w.startsWith("-"));
  const installs = !sub ? tool === "yarn" : ["install", "i", "ci", "add"].includes(sub);
  if (installs) {
    const pkgs = sub === "ci" ? [] : args.map(packageName);
    const mine = pkgs.find((p) => ctx.names.own.has(p) && !ctx.names.deps.has(p));
    if (mine) return { ...PASS, rule: "own-package", skip: `not replayed: it installs ${mine}, this repo's own package, as its users would` };
    if (otherPm) return { result: "fail", rule: "package-manager", reason: `uses ${tool}, but the repo uses ${pm}` };
    return { ...PASS, rule: "install-static", repo: pkgs.length === 0 };
  }
  let scriptDir = dir;
  for (const value of folders) {
    if (!value || MACHINE_PATH.test(` ${value}`)) continue;
    if (/^\.{0,2}\//.test(value) || (value.includes("/") && !value.startsWith("@") && !/[*{]/.test(value))) {
      if (!pathIn(ctx, dir, value)) return { result: "fail", rule: "folder-exists", reason: `there is no ${value} folder` };
      scriptDir = normalize(join(dir, value));
      if (!existsExact(ctx.tree, scriptDir)) scriptDir = normalize(value);
    } else return otherPm && tool !== "npm" ? { result: "fail", rule: "package-manager", reason: `uses ${tool}, but the repo uses ${pm}` } : PASS;
  }
  let script: string | null = null;
  if (sub === "run" || sub === "run-script") script = words.slice(2).find((w) => !w.startsWith("-")) ?? null;
  else if (sub && BUILTIN_RUN.has(sub)) script = sub;
  else if (tool !== "npm" && sub && !PM_COMMANDS.has(sub) && !sub.startsWith("-")) script = sub;
  if (!script) return PASS;
  if (otherPm && tool !== "npm") return { result: "fail", rule: "package-manager", reason: `uses ${tool}, but the repo uses ${pm}` };
  const found = scriptsAt(ctx.tree, scriptDir) ?? scriptsAt(ctx.tree, ".");
  if (!found || !(script in found.scripts)) {
    const where = found ? (found.at === "." ? "" : found.at + "/") + "package.json" : "package.json";
    const others = packagesWithScript(ctx, script).filter((d) => d !== found?.at);
    // Written without its folder, as "`pnpm run seed`" in a package's guide for a root script, or a
    // root guide's "`pnpm run test:watch`" for web's: it runs in one of the packages that have it.
    if (others.length) return { ...PASS, rule: "per-package", skip: `not replayed: ${where} has no "${script}" script, ${list(others.map((d) => (d === "." ? "the root package.json" : `${d}/package.json`)))} ${others.length > 1 ? "have" : "has"} one, and the line doesn't say which folder it runs in` };
    // `pnpm change check`: a word after it, and no package anywhere has the script, so it reads as one of
    // the package manager's own commands, from a version newer than the list this audit knows.
    const shorthand = sub === script && tool !== "npm" && !PM_COMMANDS.has(sub);
    if (shorthand && args.length > 0) return { ...PASS, rule: "pm-command", skip: `not replayed: no package.json has a "${script}" script, so \`${tool} ${script}\` reads as a ${tool} command this audit doesn't know` };
    return { result: "fail", rule: "script-exists", repo: true, reason: `no "${script}" script in ${where}` };
  }
  if (ENV_GATED_SCRIPT.test(script)) {
    const body = found.scripts[script];
    const escaped = script.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (typeof body === "string" && !new RegExp(`\\b${escaped}\\b`).test(body)) {
      const inner = checkCommand(body, ctx, found.at);
      if (inner.result !== "pass") return inner;
    }
    return { ...PASS, repo: true, rule: "env-gated", access: `verified statically ("${script}" and its target exist); not replayed because database/migration scripts require a configured database environment` };
  }
  return { ...PASS, repo: true };
}

function list(xs: string[]): string {
  const shown = xs.length > 3 ? [...xs.slice(0, 3), `${xs.length - 3} more`] : xs;
  return shown.length > 1 ? `${shown.slice(0, -1).join(", ")} and ${shown.at(-1)}` : shown[0];
}

// The folders of the repo's package.json files that define a script.
function packagesWithScript(ctx: CheckCtx, script: string): string[] {
  return ctx.profile.manifests
    .filter((m) => basename(m) === "package.json")
    .map((m) => (dirname(m) === "" ? "." : dirname(m)))
    .filter((d) => script in (readPackageJson(join(ctx.tree, d))?.scripts ?? {}))
    .sort();
}

// The file a node or python command runs, past the options that take a value; null for -e, -c or -m.
function scriptArg(words: string[]): string | null | undefined {
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (/^(-e|--eval|-p|--print|-c|-m)$/.test(w)) return null;
    if (/^(-r|--require|--import|--loader|--experimental-loader|--env-file|-W|-X)$/.test(w)) {
      i++;
      continue;
    }
    if (w.startsWith("-")) continue;
    return w;
  }
  return undefined;
}

function checkOne(ctx: CheckCtx, dir: string, words: string[]): Check {
  const tool = words[0];
  if (RUNNERS.has(tool)) return checkRunner(ctx, dir, words);
  if (tool === "npm" || tool === "pnpm" || tool === "yarn" || tool === "bun") {
    if (tool === "bun" && words[1] && !["run", "install", "i", "add", "remove", "x", "link", "unlink"].includes(words[1]) && /\.\w+$/.test(words[1])) return checkOne(ctx, dir, ["node", ...words.slice(1)]);
    return checkPackageManager(ctx, dir, words);
  }
  if (tool === "make") {
    const cIdx = words.indexOf("-C");
    const mdir = cIdx > 0 && words[cIdx + 1] ? normalize(join(dir, words[cIdx + 1])) : ctx.fileDir;
    const found = makeTargets(ctx.tree, mdir);
    const target = words.slice(1).find((w, i) => !w.startsWith("-") && !w.includes("=") && words[i] !== "-C");
    if (!found) return { result: "fail", rule: "make-target", reason: "there is no Makefile" };
    // A target the files read don't define is wrong only when nothing it includes went unread.
    if (target && !makeRuleFor(found.targets, target)) return found.open ? { ...PASS, rule: "make-target", repo: true } : { result: "fail", rule: "make-target", reason: `the Makefile has no "${target}" target` };
    const recipe = target ? makeRecipe(ctx.tree, mdir, target) : "";
    const stack = Object.entries(OTHER_STACK_RECIPES).find(([, re]) => re.test(recipe))?.[0];
    if (stack && !ctx.profile.components.some((c) => c.assessed && c.stack === stack)) {
      return { ...PASS, rule: "unassessed-stack", skip: `not replayed: the "${target}" target runs ${stack === "go" ? "Go" : "Rust"}, and this audit doesn't assess that part of the repo` };
    }
    return { ...PASS, rule: "make-target", repo: true };
  }
  if (OTHER_STACKS[tool] && !ctx.profile.components.some((c) => c.assessed && c.stack === OTHER_STACKS[tool])) {
    return { ...PASS, rule: "unassessed-stack", skip: `not replayed: it's a ${tool === "go" ? "Go" : "Rust"} command, and this audit doesn't assess that part of the repo` };
  }
  if (/^\.{1,2}\//.test(tool)) {
    if (pathIn(ctx, dir, tool)) return { ...PASS, rule: "file-exists" };
    if (!/\.\w+$/.test(basename(tool)) && !tool.slice(2).includes("/")) return { ...PASS, rule: "built-program", skip: `not replayed: it runs ${tool}, a program a build or a download makes first` };
    return { result: "fail", rule: "file-exists", reason: `${tool} doesn't exist` };
  }
  if (tool === "uv") {
    const flag = (name: string) => {
      const i = words.findIndex((w) => w === `--${name}` || w.startsWith(`--${name}=`));
      return i < 0 ? undefined : words[i].includes("=") ? words[i].slice(name.length + 3) : words[i + 1];
    };
    const directory = flag("directory");
    if (directory && !pathIn(ctx, dir, directory)) return { result: "fail", rule: "folder-exists", reason: `there is no ${directory} folder` };
    const project = flag("project");
    // uv reads --project from the --directory folder, and a project folder that doesn't exist only
    // warns: it finds the project above it, so `--project apache-airflow-task-sdk --directory task-sdk`
    // works when task-sdk's pyproject.toml names that project.
    const from = directory ? ([dir, ctx.fileDir, "."].map((d) => normalize(join(d, directory))).find((d) => existsExact(ctx.tree, d)) ?? dir) : dir;
    if (project && !pathIn(ctx, dir, project) && !pathIn(ctx, from, project) && !(!project.includes("/") && projectNameAbove(ctx.tree, from) === project)) return { result: "fail", rule: "folder-exists", reason: `there is no ${project} folder` };
    return PASS;
  }
  if (/^(node|python3?|tsx|ts-node)$/.test(tool)) {
    const file = scriptArg(words);
    if (file === undefined && ctx.via === "code" && !words.includes("--test")) return { ...PASS, rule: "mention", skip: `not replayed: it names ${tool}'s options, not a step to run` };
    if (!file || file.startsWith("$") || BUILD_OUTPUT.test(normalize(file))) return PASS;
    if (!/[./]/.test(file) && tool !== "node") return PASS;
    const variants = tool === "node" && !/\.\w+$/.test(file) ? [file, `${file}.js`, `${file}.mjs`, `${file}.cjs`, `${file}/index.js`] : [file];
    if (variants.some((v) => pathIn(ctx, dir, v))) return { ...PASS, rule: "file-exists" };
    // `python manage.py test` from a guide whose project sits in netbox/: it runs in a folder that has
    // the file, and the line doesn't say which.
    const tail = "/" + normalize(file);
    const holders = [...new Set(ctx.files().filter((f) => f.endsWith(tail)).map((f) => f.slice(0, -tail.length)))].sort();
    if (holders.length) return { ...PASS, rule: "per-package", skip: `not replayed: ${file} isn't in ${dir === "." ? "the root" : dir}, ${list(holders.map((h) => `${h}/`))} ${holders.length > 1 ? "have" : "has"} one, and the line doesn't say which folder it runs in` };
    return { result: "fail", rule: "file-exists", reason: `${file} doesn't exist` };
  }
  return PASS;
}

// The [project] name of the nearest pyproject.toml at or above a folder, as uv finds it.
function projectNameAbove(tree: string, dir: string): string | null {
  for (let d = normalize(dir); ; d = dirname(d)) {
    if (existsExact(tree, join(d, "pyproject.toml"))) return pyproject(join(tree, d)).match(/^\[project\][\s\S]*?^name\s*=\s*["']([^"']+)["']/m)?.[1] ?? null;
    if (d === "." || d === "" || d === "/") return null;
  }
}

// Every piece of a command line is checked in order, following `cd`, so `cd web && npm test` checks web's scripts.
function checkCommand(cmd: string, ctx: CheckCtx, start: string): Check {
  let dir = start;
  let repo = false;
  let last: Check = PASS;
  for (const seg of shellSegments(cmd)) {
    const words = argv(seg);
    if (!words.length) continue;
    if (words[0] === "cd") {
      const target = words[1];
      if (!target || target === "-" || target.startsWith("$") || MACHINE_PATH.test(` ${target}`)) continue;
      const next = normalize(join(dir, target));
      if (next.startsWith("..")) continue;
      if (existsExact(ctx.tree, next)) dir = next;
      else if (existsExact(ctx.tree, normalize(target))) dir = normalize(target);
      else if (ctx.made.some((d) => within(next, d) || within(normalize(target), d))) return { ...PASS, rule: "built-program", skip: `not replayed: it works in ${target}, a folder a step of the repo's guides makes, which a clean checkout doesn't have` };
      else return { result: "fail", rule: "folder-exists", reason: `there is no ${target} folder to cd into` };
      continue;
    }
    if (!COMMAND_START.test(words.join(" "))) continue;
    const r = checkOne(ctx, dir, words);
    if (r.result === "fail" || r.skip || r.access) return r;
    repo ||= Boolean(r.repo);
    last = r;
  }
  return { ...last, repo };
}

const MACHINE_PATH = /(^|\s|=)(~\/|\$HOME\b|\/Users\/|\/home\/[a-z])/;
const REGISTRY_AUDIT = /^(?:npm|pnpm|yarn|bun)\s+audit\b/;
const LIVE_TEST_FLAG = /(?:^|\s)--live(?:\s|=|$)/;

// `tree` and `dir` let a Make target whose recipe only launches a server count as long-running too,
// and let destructive Make targets, package scripts or shell scripts be blocked before replay.
function categorize(cmd: string, tree?: string, dir?: string): InstructionItem["category"] {
  if (isRiskyCommand(cmd, tree, dir)) return "risky";
  if (SUDO.test(cmd) || REGISTRY_AUDIT.test(cmd.trim()) || LIVE_TEST_FLAG.test(cmd)) return "needs_access";
  if (INSTALL.test(cmd)) return "install";
  if (LONG_RUNNING.test(cmd)) return "long_running";
  const target = tree !== undefined ? cmd.trim().match(/^make\s+([\w./-]+)\s*$/)?.[1] : undefined;
  if (target) {
    const recipe = makeRecipe(tree!, dir ?? ".", target).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (recipe.length > 0 && recipe.every((l) => LONG_RUNNING.test(l))) return "long_running";
  }
  if (MACHINE_PATH.test(cmd)) return "needs_access";
  return "replay";
}

// A path the build writes, so a fresh checkout doesn't have it: "baselines are written below `out/`".
const GENERATED = /\b(?:(?:is|are|gets?|get|will\s+be)\s+written\s+(?:below|under|to|into)|(?:(?:is|are|gets?|get|will\s+be)\s+)?(?:generated|emitted|produced)\s+(?:below|under|to|into|in))\b/i;
// A path that lives only on a contributor's machine: "configs generated locally and not committed".
const NOT_COMMITTED = /\b(not (committed|checked in|tracked)|generated locally|git-?ignored)\b/i;
// Folders a tool writes as it runs: caches, virtualenvs, build and output folders, such as
// `.build/mypy-venvs/`, `.otelc-build/` or a skill's `output/`.
const MADE_SEGMENT = /(^|\/)(output|\.[\w-]*build[\w-]*|[\w.-]*_cache|\.cache|\.?venvs?|[\w-]+-venvs|__pycache__)\//i;
// A file name to fill in: `version-X.Y.md`, `vYYYY_MM_DD.py`.
const PATH_TEMPLATE = /(?<![A-Za-z])X\.Y(\.Z)?(?![A-Za-z])|YYYY/;
// A web address written without its scheme: `airflow.apache.org/registry/`.
const HOST = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(org|com|io|dev|net|app|ai|co|sh|cloud)\//i;
// "`pnpm server:setup` clones spree-starter into `./server/`": a folder a step of the guide makes.
const MAKES_FOLDER = /\b(clones?|creates?|generates?|scaffolds?|sets up)\b[^.`]{0,120}?\b(?:into|in|at|under)\s+`([^`]+)`/gi;

function madeFolders(text: string, exists: (p: string) => boolean): string[] {
  const prose = text.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  return [...prose.matchAll(MAKES_FOLDER)].map((m) => normalize(m[2].replace(/\/$/, ""))).filter((d) => d !== "." && !d.startsWith("..") && !/\.\w+$/.test(d) && !exists(d));
}

// Paths a guide says stay on the contributor's machine, so another guide naming them isn't stale.
function uncommittedPaths(text: string): string[] {
  const lines = text.split("\n");
  return lines.flatMap((l, i) => (NOT_COMMITTED.test(l) || NOT_COMMITTED.test(leadIn(lines, i)) ? [...l.matchAll(/`([^`]+)`/g)].map((m) => normalize(m[1].trim().replace(/\/$/, ""))) : []));
}

const within = (p: string, dir: string) => p === dir || p.startsWith(dir + "/");

// The line a list item hangs from: its parent item, or the line that introduces the list, such as
// "Tool-specific configs generated locally and not committed:".
function leadIn(lines: string[], at: number): string {
  const lead = (s: string) => s.match(/^\s*/)![0].length;
  const own = lead(lines[at] ?? "");
  for (let j = at - 1; j >= 0; j--) {
    const l = lines[j];
    if (!l.trim()) return "";
    if (lead(l) < own) return l;
    if (!/^\s*(?:[-*+]|\d+[.)])\s+/.test(l)) return /:\s*$/.test(l) ? l : "";
  }
  return "";
}

// `task-sdk/.../coordinators/java/coordinator.py`: a path shortened with `...`, found when a tracked
// path has the same start and end.
function abbreviated(files: string[], rel: string): boolean {
  if (!rel.includes("/.../")) return false;
  const [head, tail] = [rel.slice(0, rel.indexOf("/.../")), rel.slice(rel.indexOf("/.../") + 4)];
  return files.some((f) => f.startsWith(head + "/") && (f.endsWith(tail) || f.includes(tail + "/")));
}

const FUTURE = /\b(will (be )?(add|creat|live|hold|contain)\w*|(to be|not yet) (added|created|written)|(added|created|written|coming) (later|as|when|once)|later on|planned|upcoming|in the future|doesn't exist yet|does not exist yet|TODO)\b/i;

// Commands an instruction shows as a template, asks questions, or changes the dependencies with.
// None of them can be replayed as written, so they are listed as skipped instead.
const PLACEHOLDER = /<[A-Za-z][\w.:/ -]*[\w.]>|<[A-Za-z]>|\{\{[^}]+\}\}|…|(^|\s)\.\.\.(\s|$)/;
// A launcher with nothing after it, as prose names it: "`uv run` creates the venv",
// or bare `go fix` mentioned in prose without target packages.
const LAUNCHER_ONLY = /^(uv run|uvx|npx|pnpx|bunx|npm (run|exec)|pnpm (run|exec|dlx)|yarn (run|exec|dlx)|poetry run|pipenv run|bundle exec|go (run|fix)|cargo run|dotnet run)$/;
// A lowercase shell variable, which only the lines around it (a loop, an earlier assignment) set.
const SHELL_VARIABLE = /\$\{?([a-z_][a-z0-9_]*)\}?/;
const RUNNER = String.raw`(npx|bunx|pnpx|(corepack\s+)?(pnpm|yarn)\s+dlx)\s+(-\S+\s+)*`;
const INTERACTIVE = new RegExp(String.raw`^(corepack\s+)?(npm|pnpm|yarn|bun)\s+(init|create|login|adduser)\b|^${RUNNER}(create-[\w-]+|\S+\s+init)\b|(^|\s)(auth\s+)?login(\s|$)|\s(-i|--interactive)(\s|$)|^(node|python3?)\s*$`);
// Appraisal installs a bundle per gemfile (`appraisal install`) and runs a command under each; neither
// works from the one bundle a clean checkout's `bundle install` sets up.
const APPRAISAL = /^(bundle\s+exec\s+)?appraisal(\s+(?!list\b|version\b|help\b)\S|\s*$)/;
const ADDS_PACKAGES = new RegExp(String.raw`^(corepack\s+)?(pnpm|yarn|bun)\s+(add|remove|rm|uninstall)\b|^npm\s+(i|install|add|uninstall|rm|remove)\b(\s+-\S+)*\s+[^-\s]|^(python3?\s+-m\s+)?pip3?\s+install\s+(?!.*(\s|^)(-r|-e|--requirement|--editable|\.)(\s|$))|^(uv|poetry|pdm)\s+(add|remove)\b|^(uv|poetry)\s+lock\b[^\n]*(?:--upgrade|-U)\b|^${RUNNER}\S+\s+add\b`);

// `cwd`: the folder the command runs in, so a path that climbs out of the repository is seen.
function skippedReason(cmd: string, cwd = "."): { reason: string; rule: string } | null {
  if (PLACEHOLDER.test(cmd)) return { reason: "not replayed: it has a placeholder to fill in", rule: "placeholder" };
  if (LAUNCHER_ONLY.test(cmd.trim())) return { reason: "not replayed: it names the launcher, not a command for it to run", rule: "mention" };
  const outside = [...cmd.matchAll(/(?:^|[\s=])(\.\.(?:\/[^\s"'`;&|]*)?)/g)].map((m) => m[1]).find((p) => normalize(join(cwd, p)).startsWith(".."));
  if (outside) return { reason: `not replayed: it works in ${outside}, outside this repository`, rule: "outside-repo" };
  const variable = cmd.match(SHELL_VARIABLE);
  if (variable) return { reason: `not replayed: it uses $${variable[1]}, a shell variable the lines around it set`, rule: "placeholder" };
  if (INTERACTIVE.test(cmd)) return { reason: "not replayed: it asks questions as it runs", rule: "interactive" };
  if (ADDS_PACKAGES.test(cmd)) return { reason: "not replayed: it adds or removes packages", rule: "adds-packages" };
  if (APPRAISAL.test(cmd)) return { reason: "not replayed: it runs under each gemfile in Appraisals, whose gems `appraisal install` adds first", rule: "adds-packages" };
  return null;
}

// A documented lint or format command that rewrites files, directly or through the script it calls.
// The commands check runs its check-only form; replaying it as written would rewrite the copy.
function writesFiles(cmd: string, tree: string, fileDir: string, profile: Profile): string | null {
  const scripts = (scriptsAt(tree, fileDir) ?? scriptsAt(tree, "."))?.scripts ?? {};
  const { changes } = checkOnly(cmd, scripts, profile.packageManager);
  return changes.length ? `not replayed: it rewrites files as written; the commands check runs it check-only (${changes.join(", ")})` : null;
}

const SKILL_FILE = /^\.(cursor|claude|agents)\/skills\/([^/]+)\/SKILL\.md$/;

// A third-party skill copied into the repo documents its own tool, not this repo, so its commands
// aren't replayed. It is vendored when skills-lock.json lists it, a license ships with it, or its
// frontmatter names where it came from.
export function vendoredSkills(tree: string, files: string[]): Map<string, string> {
  const out = new Map<string, string>();
  let lock: Record<string, { source?: string }> = {};
  try {
    lock = existsExact(tree, "skills-lock.json") ? ((JSON.parse(readText(join(tree, "skills-lock.json"))) as { skills?: typeof lock }).skills ?? {}) : {};
  } catch {
    lock = {};
  }
  // dotagents lists each skill in agents.toml with where it comes from; `path:` is the repo's own.
  const dotagents = new Map<string, string>();
  const toml = existsExact(tree, "agents.toml") ? readText(join(tree, "agents.toml")) : "";
  for (const block of toml.split(/^\[\[skills\]\]\s*$/m).slice(1)) {
    const name = block.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
    const source = block.match(/^source\s*=\s*"([^"]+)"/m)?.[1];
    if (name && source && !source.startsWith("path:")) dotagents.set(name, source);
  }
  for (const file of files) {
    const m = file.match(SKILL_FILE);
    if (!m) continue;
    const name = m[2];
    const dir = join(tree, dirname(file));
    const front = readText(join(tree, file)).match(/^---\n([\s\S]*?)\n---/)?.[1] ?? "";
    const from = front.match(/^(source|repository|upstream):\s*(.+)$/m)?.[2]?.trim();
    if (name in lock) out.set(file, `${lock[name].source ? `${lock[name].source}, ` : ""}listed in skills-lock.json`);
    else if (dotagents.has(name)) out.set(file, `${dotagents.get(name)}, listed in agents.toml`);
    else if (from) out.set(file, `from ${from}`);
    else if (/^license:/m.test(front) || listFiles(dir).some((f) => /^LICEN[CS]E(\.\w+)?$/i.test(f))) out.set(file, "it ships its own license");
  }
  return out;
}

// The same instruction file reached twice, through a symlink or as an identical copy, is checked once.
function duplicateOf(tree: string, file: string, seen: Map<string, string>): string | null {
  let key: string;
  try {
    key = `${realpathSync(join(tree, file))}`;
  } catch {
    return null;
  }
  const digest = `sha:${sha256(readText(join(tree, file)))}`;
  const first = seen.get(key) ?? (SKILL_FILE.test(file) ? seen.get(digest) : undefined);
  if (first) return first;
  seen.set(key, file);
  if (SKILL_FILE.test(file)) seen.set(digest, file);
  return null;
}

const README = /(^|\/)readme\.md$/i;
const DEV_HEADING = /contribut|develop|hacking|local (dev|setup|install)|from source|build(ing)? (it |the [\w ]+ )?locally|running (the )?tests|run(ning)? (it )?locally|\btesting\b|set ?up for|working on|maintain/i;

// The other markdown documents in an instruction file's folder, such as a skill's references.md.
function siblingDocs(tree: string, file: string): string[] {
  const dir = dirname(file) === "" ? "." : dirname(file);
  try {
    return readdirSync(join(tree, dir)).filter((n) => /\.mdx?$/i.test(n) && n !== basename(file)).map((n) => readText(join(tree, dir, n)));
  } catch {
    return [];
  }
}

// Tracked paths that end in the given one, for a package-relative path written from the root:
// `server/index.ts` in a monorepo skill means src/everything/server/index.ts.
function packageRelative(files: string[], scope: string, rel: string): boolean {
  const tail = "/" + rel.replace(/\/$/, "");
  return files.some((f) => (scope === "." || f.startsWith(scope + "/")) && (f.endsWith(tail) || f.includes(tail + "/")));
}

const CUE_SKIP: Record<Cue, { reason: string; rule: string }> = {
  example: { reason: "not replayed: it's mentioned as an example, not given as a step", rule: "mention" },
  link_text: { reason: "not replayed: it's the text of a link, not a step", rule: "mention" },
  negated: { reason: "not replayed: the instructions say not to run it", rule: "negated" },
  deleted: { reason: "", rule: "path-exists" },
  table_name: { reason: "not replayed: it names a tool in a table's runner or tool column, not a command to run", rule: "mention" },
  table_split: { reason: "not replayed: it sits in a table, whose cell separator `|` breaks its `||`, so it can't run as written", rule: "mention" },
};

// The folders a step of the repo's own guides makes, such as a starter app a setup script clones.
export function guideFolders(tree: string, profile: Profile): string[] {
  const vendored = vendoredSkills(tree, profile.instructionFiles);
  const own = profile.instructionFiles.filter((f) => !vendored.has(f));
  return [...new Set(own.flatMap((f) => madeFolders(readText(join(tree, f)), (p) => existsExact(tree, normalize(join(dirname(f), p))) || existsExact(tree, p))))];
}

export function ownPackageNames(tree: string, profile: Profile): Set<string> {
  return repoNames(tree, profile).own;
}

// `maxFiles`: the cap on the repo-wide file list, which a nested guide's own folder is searched past.
export function instructionItems(tree: string, profile: Profile, maxFiles = MAX_FILES): InstructionItem[] {
  const items: InstructionItem[] = [];
  let n = 1;
  let files: string[] | null = null;
  let basenames: Set<string> | null = null;
  const tracked = () => (files ??= listFiles(tree, { includeHidden: true, maxFiles }));
  // A nested guide's paths are written from its own folder, as sand/AGENTS.md's `client/x.ts` for
  // sand/src/electron-renderer/client/x.ts. Its folder is listed on its own, so a repo-wide list cut
  // off by the file cap before that depth still finds them.
  const folderFiles = new Map<string, string[]>();
  const underFolder = (dir: string, rel: string) => {
    if (!folderFiles.has(dir)) folderFiles.set(dir, listFiles(join(tree, dir), { includeHidden: true, maxFiles }));
    const tail = "/" + rel;
    return folderFiles.get(dir)!.some((f) => f.endsWith(tail) || f.includes(tail + "/"));
  };
  const vendored = vendoredSkills(tree, profile.instructionFiles);
  const seen = new Map<string, string>();
  const listed = new Set(profile.instructionFiles);
  const names = repoNames(tree, profile);
  const earlier = new Map<string, string>();
  // What one guide says about a folder holds for the others: spree's CONTRIBUTING.md says a setup
  // step clones the app into server/, and its AGENTS.md runs `cd server && ...`.
  const own = profile.instructionFiles.filter((f) => !vendored.has(f));
  const madeAnywhere = guideFolders(tree, profile);
  const uncommitted = new Set(own.flatMap((f) => uncommittedPaths(readText(join(tree, f)))));
  const gitignoredPrefixes = (existsExact(tree, ".gitignore") ? readText(join(tree, ".gitignore")) : "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#") && !l.startsWith("!"))
    .map((l) => l.replace(/^\//, "").replace(/\/\*+$/, "").replace(/\/$/, ""))
    .filter((l) => l && !/[*?[\]]/.test(l));
  const isGitignoredPath = (relPath: string) => {
    const norm = normalize(relPath).replace(/^\.\//, "");
    return gitignoredPrefixes.some((p) => norm === p || norm.startsWith(`${p}/`));
  };
  const repoSlug = canonicalRepoSlug(tree);
  const dirBase = basename(tree);
  const selfNames = new Set<string>(
    [
      repoSlug.toLowerCase() !== "tree" ? repoSlug : "",
      dirBase.toLowerCase() !== "tree" ? dirBase : "",
      profile.components.find((c) => c.path === ".")?.id ?? "",
      ...[...names.own].map((n) => n.replace(/^@[^/]+\//, "")),
    ]
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  for (const file of profile.instructionFiles) {
    // Reached through a symlink to a file the scan also lists: check it once, at its tracked path.
    const real = inTreePath(tree, file);
    if (real && real !== file && listed.has(real)) continue;
    if (duplicateOf(tree, file, seen)) continue;
    const fileDir = dirname(file) === "" ? "." : dirname(file);
    // A skill's commands are written for the repository root, where the agent runs them.
    const cmdDir = SKILL_FILE.test(file) ? "." : fileDir;
    const pkgDir = packageDirOf(tree, file);
    const text = readText(join(tree, file));
    const lines = text.split("\n");
    const thirdParty = vendored.get(file);
    const readme = README.test(file);
    const fromHere = (p: string) => existsExact(tree, normalize(join(fileDir, p))) || existsExact(tree, p);
    const ctx: CheckCtx = { tree, profile, fileDir, names, via: "fence", made: madeAnywhere, files: tracked };
    // Files the guide, or a document beside it such as a skill's references.md, links on another site.
    const offLinks = offRepoLinkTexts([text, ...siblingDocs(tree, file)].join("\n"));
    // A link to this document's extensionless name with one of its own headings, as CONTRIBUTING.md's
    // "[tests file structure](./contributing#tests-file-structure)", is a link to that section.
    const slugs = new Set(lines.flatMap((l) => (/^#{1,6}\s/.test(l) ? [headingSlug(l.replace(/^#{1,6}\s+/, ""))] : [])));
    const selfLink = (e: Extracted, rel: string) => e.via === "link" && e.anchor !== undefined && rel.replace(/^\.\//, "").toLowerCase() === basename(file).replace(/\.\w+$/, "").toLowerCase() && slugs.has(e.anchor.toLowerCase());
    for (const e of extractFromMarkdown(text, { exists: fromHere, selfNames })) {
      // A vendored skill's paths belong to its own workflow, such as the plans it writes, not this repo.
      if (e.kind === "path" && thirdParty) continue;
      if (e.kind === "path") {
        // Root-relative links like `/develop/api-reference/...` are docs website routes unless the
        // target exists at the repository root.
        if (e.via === "link" && e.text.startsWith("/")) {
          const rooted = e.text.replace(/^\/+/, "").replace(/\/$/, "");
          if (!rooted || !existsExact(tree, rooted)) continue;
        }
        // `./internal/appsec/...` is Go's pattern for a folder and everything under it.
        const rel = e.text.replace(/\/\.\.\.$/, "").replace(/\/$/, "");
        const fromFile = normalize(join(fileDir, rel));
        if (fromFile.startsWith("..") && normalize(rel).startsWith("..")) continue;
        const found = existsExact(tree, fromFile) || selfLink(e, rel) || (!normalize(rel).startsWith("..") && (existsExact(tree, rel) || existsExact(tree, normalize(join(pkgDir, rel))) || (e.within !== undefined && existsExact(tree, normalize(join(e.within, rel)))) || abbreviated(tracked(), rel)));
        if (!found) {
          // A path the docs say comes later, or say is gone, can't mislead an agent into using it now.
          const line = lines[e.line - 1] ?? "";
          if (FUTURE.test(line) || GENERATED.test(line) || NOT_COMMITTED.test(line) || NOT_COMMITTED.test(leadIn(lines, e.line - 1)) || uncommitted.has(normalize(rel)) || isGitignoredPath(rel) || e.cue === "deleted") continue;
          if (e.elsewhere || e.otherRepo || e.cue === "example" || e.cue === "negated") continue;
          if (offLinks.has(normalize(rel))) continue;
          if (madeAnywhere.some((d) => within(normalize(rel), d))) continue;
          // Written in prose, ../x is relative to the reader's working directory, such as a sibling worktree.
          if (e.via !== "link" && normalize(rel).startsWith("..")) continue;
          if (e.via === "code" && (BUILD_OUTPUT.test(`${normalize(rel)}/`) || MADE_SEGMENT.test(`${normalize(rel)}/`) || PATH_TEMPLATE.test(rel) || HOST.test(rel))) continue;
          // `./jellyfin` is the program the build writes, as a command it would be `built-program`.
          if (e.via === "code" && /^\.\/[\w-]+$/.test(e.text)) continue;
          if (e.via === "code" && !rel.includes("/")) {
            basenames ??= new Set(tracked().map((f) => f.split("/").pop()!));
            if (!basenames.has(rel)) continue;
          }
        }
        // A path written relative to the package it's about, such as a provider's `log/x.py` named in a
        // sibling provider's guide, is found by its tail anywhere in the repo.
        const ok = found || (e.via === "code" && !rel.includes("/")) || (e.via === "code" && (packageRelative(tracked(), ".", rel) || (fileDir !== "." && !normalize(rel).startsWith("..") && underFolder(fileDir, normalize(rel)))));
        // A README's usage sections describe the user's project, such as Sinatra's `./views`.
        if (!ok && readme && e.via === "code" && !e.headings.some((h) => DEV_HEADING.test(h))) continue;
        const id = `ins-${String(n++).padStart(3, "0")}`;
        items.push({ id, source: file, line: e.line, kind: "path", text: e.text, category: "path", staticResult: ok ? "pass" : "fail", staticReason: ok ? undefined : `${e.text} doesn't exist`, result: ok ? "pass" : "fail", reason: ok ? undefined : `${e.text} doesn't exist`, rule: "path-exists" });
        continue;
      }
      const id = `ins-${String(n++).padStart(3, "0")}`;
      const start = e.within ? (existsExact(tree, normalize(join(fileDir, e.within))) ? normalize(join(fileDir, e.within)) : normalize(e.within)) : pkgDir;
      const base = { id, source: file, line: e.line, kind: "command" as const, text: e.text, cwd: start };
      const skipped = (reason: string, rule: string, staticResult: "pass" | "fail" = "pass", staticReason?: string) => items.push({ ...base, category: "skipped", staticResult, ...(staticReason ? { staticReason } : {}), result: "not_run", reason, rule });
      // A template or a third-party skill's command isn't checked against this repo at all; a real
      // command that asks questions or adds packages still is, statically, before it's skipped.
      if (thirdParty) {
        skipped(`not replayed: it comes from a vendored skill (${thirdParty}), so it documents that tool, not this repo`, "vendored");
        continue;
      }
      if (e.elsewhere) {
        if (PLACEHOLDER.test(e.elsewhere)) skipped(`not replayed: it runs in ${e.elsewhere}, a folder the docs leave to the reader`, "placeholder");
        else skipped(`not checked: it's a step for ${e.elsewhere}, not this repo`, "elsewhere");
        continue;
      }
      if (e.trailingDir && madeAnywhere.some((d) => within(normalize(e.trailingDir!), d))) {
        skipped(`not replayed: it works in ${e.trailingDir}, a folder a step of the repo's guides makes, which a clean checkout doesn't have`, "built-program");
        continue;
      }
      if (e.forLockfile && !existsExact(tree, join(start, e.forLockfile)) && !existsExact(tree, e.forLockfile)) {
        skipped(`not checked: the guide gives it for a folder with ${e.forLockfile}, and ${start === "." ? "the root" : start} has none`, "elsewhere");
        continue;
      }
      if (e.cue && e.cue !== "deleted") {
        skipped(CUE_SKIP[e.cue].reason, CUE_SKIP[e.cue].rule);
        continue;
      }
      if (PLACEHOLDER.test(e.text)) {
        const s = skippedReason(e.text, e.within ?? cmdDir)!;
        skipped(s.reason, s.rule);
        continue;
      }
      const s = checkCommand(e.text, { ...ctx, via: e.via }, start);
      const key = `${start}\u0000${e.text}`;
      if (readme && earlier.has(key)) {
        skipped(`not checked again: ${earlier.get(key)} gives the same command`, "duplicate");
        continue;
      }
      if (!readme && !earlier.has(key)) earlier.set(key, `${file}:${e.line}`);
      const section = e.headings.length ? `"${e.headings[e.headings.length - 1]}"` : "its opening section";
      if (readme && !e.headings.some((h) => DEV_HEADING.test(h)) && !s.repo) {
        skipped(`not checked: it reads as usage for the package's users (README.md, under ${section}), not a step for working on this repo`, "consumer", "pass");
        continue;
      }
      if (s.skip) {
        skipped(s.skip, s.rule);
        continue;
      }
      if (s.access) {
        items.push({ ...base, category: "needs_access", staticResult: "pass", result: "not_run", reason: s.access, rule: s.rule });
        continue;
      }
      const skip = isRiskyCommand(e.text, tree, e.within ?? fileDir) ? null : (skippedReason(e.text, e.within ?? cmdDir) ?? (() => {
        const w = writesFiles(e.text, tree, fileDir, profile);
        return w ? { reason: w, rule: "rewrites" } : null;
      })());
      const category = skip ? "skipped" : categorize(e.text, tree, e.within ?? fileDir);
      let result: InstructionItem["result"];
      let reason: string | undefined;
      let rule = s.rule;
      if (s.result === "fail") {
        result = "fail";
        reason = s.reason;
      } else if (skip) {
        result = "not_run";
        reason = skip.reason;
        rule = skip.rule;
      } else if (category === "install") {
        result = "pass";
        reason = "install commands are checked statically; the clean replay runs the frozen install";
        rule = "install-static";
      } else if (category === "risky" || category === "long_running" || category === "needs_access") {
        result = "not_run";
        reason = category === "risky" ? "not replayed: it deploys, publishes, deletes or pipes the network into a shell" : category === "long_running" ? "not replayed: it starts a long-running process" : SUDO.test(e.text) ? "not replayed: it uses sudo" : REGISTRY_AUDIT.test(e.text.trim()) ? "not replayed: it queries the package registry over the network" : LIVE_TEST_FLAG.test(e.text) ? "not replayed: it runs opt-in live tests (--live) that require live external access" : "not replayed: it refers to a path on the author's machine";
        rule = category === "risky" ? "risky" : category === "long_running" ? "long-running" : SUDO.test(e.text) ? "sudo" : REGISTRY_AUDIT.test(e.text.trim()) ? "registry-audit" : LIVE_TEST_FLAG.test(e.text) ? "live-test" : "machine-path";
      } else {
        result = "not_run";
        reason = "waiting for replay";
        rule = "replay";
      }
      items.push({ ...base, category, staticResult: s.result, staticReason: s.reason, result, reason, rule });
    }
  }
  return items;
}

function isText(path: string): boolean {
  try {
    const st = statSync(path);
    if (st.size > 1024 * 1024) return false;
  } catch {
    return false;
  }
  return !/\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|eot|mp4|mov|wasm|so|dylib|exe|jar)$/i.test(path);
}

// Tests, fixtures, docs, examples, local dev configs, vendored/generated files and scanner configs
// are full of dummy keys, so a hit there is listed for review instead of holding every component below Level 2.
const NOT_SHIPPED: { re: RegExp; where: string }[] = [
  { re: /(^|\/)(tests?|__tests__|specs?|e2e|e2e[-_][^/]+|[^/]+[-_]e2e|evals?|fixtures?|__fixtures__|test[-_]?data|__mocks__|mocks?|stubs?|fakes?|__snapshots__|snapshots?|golden|benches|benchmarks|perf|perfs|fuzz|fuzzing|corpus|proptest-regressions|(integration|unit|functional|acceptance|api|e2e)[-_]tests?|integration|tests?[-_](utils?|helpers?|support|setup)|testing|factories)\/|\.(test|spec|snap|snapshot|golden)(?:\.[\w]+)?$|_(test|spec)\.\w+$|[._-](?:stub|fake)\.\w+$|(^|\/)(?:test|stub|fake)[_-][^/]+$|(^|\/)conftest\.py$/i, where: "test" },
  { re: /(^|\/)(generated|__generated__|dist|build|coverage)\/|[._-]generated\.[a-z]+$|\.gen\.(?:go|ts|js|rs|py)$|\.pb\.(?:go|ts|js|cc|h)$|_pb2(?:_grpc)?\.py$|\.g\.(?:dart|cs)$|\.freezed\.dart$|\.designer\.cs$|\.min\.(?:js|css)$|\.bundle\.js$|\.map$/i, where: "generated" },
  { re: /(^|\/)(?:vendor|third[-_]?party|3rd[-_]?party|extern|submodules)\//i, where: "vendored" },
  { re: /(^|\/)(docs?(?:[-._]v?\d+)?|documentation|examples?|samples?|demos?|codelabs?|tutorials?|guides?|cookbook|walkthroughs?|book|manual|wiki|playgrounds?|sandboxes?|starters?|boilerplates?|scaffolds?|skeletons?|website|docs-site)\/|\.(md|mdx|rst|adoc|org|tex|pod)$|(^|\/)(?:README|CHANGELOG|CHANGES|HISTORY|CONTRIBUTING|SECURITY|UPGRADING|MIGRATING|AUTHORS|LICENSE|NOTICE)(?:\.[a-z0-9]+)?$|(^|\/)\.env(?:\.[\w-]+)*\.(?:example|sample|template|tmpl|dist|defaults?|demo)(?:\.local)?$|(^|\/)(?:example|sample|template|tmpl|dist|defaults?|demo)\.env$|(^|\/)env\.(?:example|sample|template|tmpl|dist|defaults?|demo)$|\.(?:example|sample|template|tmpl|dist|defaults?)$|\.(?:example|sample|template|tmpl|dist)\.[a-z0-9_-]+$|(^|\/)(?:example|sample|template)[._-][\w.-]+\.(?:ya?ml|json|toml|ini|cfg|conf|properties|xml|hcl|tf|env)$|(^|\/)values[.-](?:example|sample|template)\.ya?ml$|(^|\/)(?:openapi|swagger)(?:[._-][\w.-]+)?\.(?:ya?ml|json)$|\.schema\.json$/i, where: "docs or example" },
  { re: /(^|\/)\.env\.(?:dev|development|local|docker|compose|test|testing|ci)(?:\.local)?$|(^|\/)tests?\.env$|(^|\/)(?:docker-)?compose(?:\.(?!prod(?:uction)?\b)[\w-]+)*\.ya?ml$|(^|\/)appsettings\.(?:development|local|test|testing)\.json$|(^|\/)local\.settings\.json$|(^|\/)application-(?:dev|development|local|test|testing)\.(?:ya?ml|properties)$|(^|\/)web\.debug\.config$|(^|\/)values[.-](?:dev|development|local|test|testing)\.ya?ml$|(^|\/)ci\/[^/]*values[^/]*\.ya?ml$|\.(?:local|development)\.(?:ya?ml|json|toml|ini|cfg|conf|properties|xml|env)$|(^|\/)(?:Procfile\.dev|skaffold\.ya?ml|Tiltfile|Vagrantfile|(?:kind|minikube|k3d|k3s)[._-][\w.-]+\.ya?ml)$|(^|\/)(?:dev|development|local|\.devcontainer|seeds?|seeders?)\/|(^|\/)\.?docker\/(?!.*(?:prod(?:uction)?\b|dockerfile\b))|(^|\/)(?:localhost|local|dev|development|self-?signed|snakeoil|insecure|dummy|fake)(?:[._-][\w.-]+)?\.(?:key|pem|crt|p12|pfx)$/i, where: "local dev config" },
  { re: /(^|\/)(?:\.?gitleaks(?:\.[\w.-]+)?|\.secrets\.baseline|\.?detect-secrets(?:\.[\w.-]+)?|\.?trufflehog(?:\.[\w.-]+)?|\.?secretlintrc(?:\.[\w.-]+)?|secretlint\.[\w.-]+|\.?talismanrc|\.?whispers(?:\.[\w.-]+)?|\.?git-secrets(?:\.[\w.-]+)?|\.?noseyparker(?:\.[\w.-]+)?)$/i, where: "scanner config" },
];

// A source file that imports a test framework is a test, whatever the repo's naming scheme for
// them (`*.servertest.ts`, `*.e2e.ts`, `check_*.py`).
const TEST_IMPORT = [
  { file: /\.[cm]?[jt]sx?$/, re: /^\s*(?:import\b[^;]*?\bfrom\s*|import\s*|(?:const|let|var)\b[^=]*=\s*require\()\s*["'](?:vitest|jest|@jest\/globals|node:test|mocha|chai|ava|uvu|tap|tape|jasmine|sinon|supertest|nock|msw(?:\/[\w-]+)?|bun:test|@playwright\/test|@testing-library\/[\w-]+|@storybook\/[\w-]+)["']/m },
  { file: /\.py$/, re: /^(?:import\s+(?:pytest|unittest|hypothesis|responses|httpretty|respx|freezegun|faker|doctest)\b|from\s+(?:pytest|unittest|hypothesis|responses|httpretty|respx|freezegun|faker|factory)\b[\w.]*\s+import\b)/m },
  { file: /\.go$/, re: /^\s*(?:import\s+)?"(?:testing|github\.com\/stretchr\/testify\/[\w/-]+)"\s*$/m },
  { file: /\.(?:java|kt)$/, re: /^\s*import\s+(?:static\s+)?(?:org\.junit\.|org\.testng\.|org\.mockito\.|org\.assertj\.|io\.kotest\.|io\.mockk\.|org\.spockframework\.|org\.hamcrest\.)/m },
  { file: /\.cs$/, re: /^\s*using\s+(?:Xunit|NUnit\.Framework|Microsoft\.VisualStudio\.TestTools\.UnitTesting|Moq|NSubstitute|FluentAssertions)\b/m },
  { file: /\.php$/, re: /^\s*use\s+(?:PHPUnit\\Framework\\|Pest\\|Mockery\b)/m },
  { file: /\.rb$/, re: /^\s*require\s+["'](?:rspec|minitest|factory_bot|webmock|vcr)(?:\/|["'])/m },
];

// A name that marks a file as test or demo code in any language's scheme: `internal/testutil/`,
// `Foo.stories.tsx`, `cypress/`, `login.cy.ts`, `qa/`, `mock_store.go`, `sample_data.rb`.
const TEST_LIKE_NAME = /test|spec|mock|fixture|example|sample|stories|storybook|cypress|\.cy\.[\w]+$|(^|\/)qa\//i;

// Where a file isn't shipped: a test, generated code, docs or an example, by its path, by any
// language's own test-file rule, by a test framework it imports, or by a name that marks it as such.
// Null only when the file is shown to be shipped code: no rule of any of these matches it.
export function notShipped(file: string, text?: string): string | null {
  const where = NOT_SHIPPED.find((n) => n.re.test(file))?.where ?? null;
  if (where) return where;
  if (isTestFile(file) || LANGUAGES.some((l) => l.checks.weakening.isTest?.(file) || l.checks.countedTests?.(file))) return "test";
  if (text !== undefined && TEST_IMPORT.some((t) => t.file.test(file) && t.re.test(text))) return "test";
  return TEST_LIKE_NAME.test(file) ? "test or example" : null;
}

export const SAFETY_RULES: Record<string, string> = {
  secret: "A key or token committed to shipped code blocks Level 2.",
  "secret-not-shipped": "A key or token in tests, fixtures, evals, docs, examples or generated code is listed for review and doesn't block.",
  "secret-example": "A value the vendor documents as an example, such as the access key in AWS's documentation, is listed for review and doesn't block.",
  "secret-no-key": "A private key header with no key after it, as in a comment or a placeholder, is listed for review and doesn't block.",
  "secret-generic": "A value assigned to a name that sounds secret, with no provider's token shape, is listed for review with its name and length and doesn't block: public client keys an app ships, test values and placeholders look the same.",
  "secret-review": "From 2026-12-beta as amended for 0.2.1, a value assigned to a name that sounds secret, in the app's shipped code (not CI, a docs site's config, seed data or generated files), holds Level 2 until it is fixed or waived, and never blocks: a reviewer decides whether it is a secret. A waiver can name it by file and name (`src/config.py#API_KEY`).",
  "credential-needed": "Tests that read a production credential block Level 2, since agents can't run them without production access.",
  "credential-default": "A production credential a test reads with a local default, so it runs without it, is listed for review and doesn't block.",
  "credential-from-output": "A credential a failing step's output asks for is listed for review: the audit reads it from output the repo controls, not from the code, so it never blocks.",
  "secret-private-host": "A password in a URL for a private or reserved address, such as 10.0.0.0/8 or 192.168.0.0/16, reaches nothing outside the machine's own network and is listed for review.",
  "credential-fixture": "A production credential read in a test fixture, which is test data for the repo's own tests, is listed for review and doesn't block.",
  "network-piped": "An install hook that pipes a download into a shell blocks Level 2; in another script it's listed for review.",
  "lifecycle-hook": "A script that runs on every install is listed for review.",
  destructive: "A script that deletes data is listed for review.",
  "deploy-publish": "A script that deploys or publishes is listed for review.",
  elevated: "A setup step or script that uses sudo is listed for review; the audit runs it only inside a container.",
  "host-mode": "Host mode runs the repo's commands on this machine as this user, so the report says it could read local files; it is never a sandbox.",
  "blast-radius": "Programmatic blast-radius guardrails (default branch protection, CODEOWNERS over sensitive paths, minimal CI job permissions and ephemeral OIDC) limit autonomous change impact.",
  waived: INSTRUCTION_RULES.waived,
};

const SECRET_SCAN_SKIPS = new Set([
  ...secretScanSkips(),
  ...LOCKFILE_NAMES,
  "go.sum",
  "packages.lock.json",
  "gradle.lockfile",
  "flake.lock",
  "pubspec.lock",
  "mix.lock",
  "Package.resolved",
  "conan.lock",
  "Podfile.lock",
  "Cartfile.resolved",
]);

// A default right after the read, so the tests run without it: `?? "http://localhost:3000"`,
// `|| 'x'`, `or "x"`, `os.environ.get("X", "...")`, `os.getenv("X", default="...")`, `${X:-...}`.
const LOCAL_DEFAULT = /^[\s\]"'()]*(?:\?\?|\|\||\bor\b)\s*["'`]|^["']?\s*,\s*(?:default\s*=\s*)?["'][^"']*["']\s*\)|^:-/;
const ENV_MUTATION_AFTER = /^[\s\]"']*=(?!=)/;
const ENV_DELETE_BEFORE = /\b(?:delete|del)\s+$/;
const TEST_SKIP_GUARD = /\b(?:skipif|skip_if|skipUnless|skip_unless|pytest\.skip|unittest\.skip|t\.Skip|it\.skip|test\.skip|describe\.skip|xit|xtest|skip\s+unless)\b/i;


// Past the scan's time bound, the secret scan stops and records how many files it read; the
// manifest and script checks after it are cheap and always run.
// `blockingSecrets`: the secret classes that block in shipped code, from the rubric's safety block;
// `reviewSecrets`: the classes held for review there.
export function safetyScan(tree: string, profile: Profile, bound?: ScanBound, blockingSecrets?: readonly SecretClass[], reviewSecrets?: readonly SecretClass[]): SafetyFinding[] {
  const findings: SafetyFinding[] = [];
  let n = 1;
  const add = (f: Omit<SafetyFinding, "id">) => findings.push({ id: `saf-${String(n++).padStart(3, "0")}`, ...f });
  // Keep vendor/ in secret scanning so leaked tokens under vendor/ remain listed as non-blocking
  // `secret-not-shipped` findings; exclude vendor/ only from execution_boundary Makefile/script warnings.
  const files = listFiles(tree, { includeHidden: true });
  if (bound) {
    bound.scope.files = files.length;
    bound.scope.fileCap = files.length >= MAX_FILES ? MAX_FILES : null;
    bound.scope.secrets = { scanned: 0, total: files.length, read: 0 };
  }
  for (const file of files) {
    if (bound && Date.now() > bound.until) break;
    if (bound) bound.scope.secrets.scanned++;
    if (ownSkillPath(file)) continue;
    if (SECRET_SCAN_SKIPS.has(basename(file))) continue;
    const full = join(tree, file);
    if (!isText(full)) continue;
    if (bound) bound.scope.secrets.read = (bound.scope.secrets.read ?? 0) + 1;
    const text = readText(full);
    const where = notShipped(file, text);
    const lines = text.split("\n");
    for (const f of secretFindings(file, text, where, blockingSecrets, reviewSecrets)) add({ kind: "secret", file, line: f.line, detail: f.detail, blocking: f.blocking, rule: f.rule, secretClass: f.class, ...(f.name ? { name: f.name } : {}), ...(f.review ? { review: true } : {}) });
    if (where === "test") {
      const fixture = /(^|\/)(?:fixtures?|__fixtures__|test[-_]?data|mocks?|__mocks__|stubs?|fakes?|__snapshots__|snapshots?|golden)\/|\.(?:snap|snapshot|golden)$/i.test(file);
      lines.forEach((l, i) => {
        if (/^\s*(?:\/\/|#|\/\*|\*)/.test(l)) return;
        const read = [...l.matchAll(ENV_READ)].filter((m) => !insideString(l, m.index!)).find((m) => prodCredential(m[1]));
        if (!read) return;
        const before = l.slice(0, read.index!);
        const after = l.slice(read.index! + read[0].length);
        // Setting or deleting the variable in a test mocks the environment rather than requiring a live secret.
        if (ENV_MUTATION_AFTER.test(after) || ENV_DELETE_BEFORE.test(before)) return;
        const name = read[1];
        // Saving a variable into a local binding (`const saved = process.env.X`) in a test file that
        // also deletes or assigns that same env var isolates the environment rather than requiring a live secret.
        const savesToLocal = /(?:const|let|var)\s+\w+\s*=\s*$|\b(?:saved|orig(?:inal)?|prev(?:ious)?|old|backup)\w*\s*=\s*$/i.test(before);
        if (savesToLocal) {
          const mutatesSameEnv = new RegExp(
            `(?:delete\\s+process\\.env(?:\\.${name}\\b|\\[['"]${name}['"]\\])|process\\.env(?:\\.${name}\\b|\\[['"]${name}['"]\\])\\s*=[^=]|del\\s+os\\.environ\\[['"]${name}['"]\\]|os\\.environ\\.pop\\(\\s*['"]${name}['"]|os\\.environ\\[['"]${name}['"]\\]\\s*=[^=])`,
          );
          if (mutatesSameEnv.test(text)) return;
        }
        const local = LOCAL_DEFAULT.test(after) || TEST_SKIP_GUARD.test(l);
        add({ kind: "credential_needed", file, line: i + 1, detail: fixture ? `a test fixture reads ${name}, listed for review` : local ? `tests read ${name}, with a local default, listed for review` : `tests read ${name}`, blocking: !fixture && !local, rule: fixture ? "credential-fixture" : local ? "credential-default" : "credential-needed" });
      });
    }
  }
  const env = profile.environmentJson;
  for (const [field, cmd] of [["install", env?.install], ["start", env?.start]] as const) {
    if (cmd && SUDO.test(cmd)) add({ kind: "elevated", file: env!.path, detail: `${field} runs sudo (\`${cmd}\`); the audit runs it only inside a container, never on the host`, blocking: false, rule: "elevated" });
  }
  for (const rule of LANGUAGES.flatMap((l) => (l.checks.manifestScripts ? [l.checks.manifestScripts] : []))) {
    for (const manifest of profile.manifests.filter((m) => rule.manifest(m))) {
      for (const [name, cmd] of Object.entries(rule.read(tree, manifest) ?? {})) {
        const hook = rule.installHook.test(name);
        if (SUDO.test(cmd)) add({ kind: "elevated", file: manifest, detail: `scripts.${name} runs sudo; the audit runs it only inside a container, never on the host`, blocking: false, rule: "elevated" });
        if (NETWORK_PIPED.test(cmd)) add({ kind: "network_piped", file: manifest, detail: `scripts.${name} pipes a download into a shell`, blocking: hook, rule: "network-piped" });
        else if (hook) add({ kind: "lifecycle_hook", file: manifest, detail: `scripts.${name} runs on every install`, blocking: false, rule: "lifecycle-hook" });
        if (DESTRUCTIVE.test(cmd)) add({ kind: "destructive", file: manifest, detail: `scripts.${name} deletes data`, blocking: false, rule: "destructive" });
        if (DEPLOY.test(cmd) || /^(deploy|publish|release)/.test(name)) add({ kind: "deploy_publish", file: manifest, detail: `scripts.${name} deploys or publishes`, blocking: false, rule: "deploy-publish" });
      }
    }
  }
  for (const file of files.filter((f) => !/(^|\/)vendor\//.test(f) && (/(^|\/)Makefile$/.test(f) || /^(scripts|\.cursor)\/[^/]+\.sh$/.test(f)))) {
    if (readText(join(tree, file)).split("\n").some((l) => !l.trim().startsWith("#") && SUDO.test(l))) add({ kind: "elevated", file, detail: "runs sudo; the audit runs it only inside a container, never on the host", blocking: false, rule: "elevated" });
  }
  for (const file of files.filter((f) => !/(^|\/)vendor\//.test(f) && (/(^|\/)Makefile$/.test(f) || /^scripts\/.+\.sh$/.test(f)))) {
    const text = readText(join(tree, file));
    if (DESTRUCTIVE.test(text)) add({ kind: "destructive", file, detail: "contains a command that deletes data", blocking: false, rule: "destructive" });
    if (DEPLOY.test(text) || /deploy|prod/i.test(file)) add({ kind: "deploy_publish", file, detail: "deploys or reaches production", blocking: false, rule: "deploy-publish" });
  }
  return findings;
}

export function blastRadiusScan(tree: string, profile: Pick<Profile, "ciFiles">, opts: BlastRadiusOptions = {}): { report: BlastRadiusReport; findings: SafetyFinding[] } {
  const report = evaluateBlastRadius(tree, profile, opts);
  return { report, findings: blastRadiusFindings(report) };
}

export function driveAppScore(tree: string, profile: Profile, contract: ContractCommand[], policy: LoadedPolicy | null = null): DriveAppScore {
  return scoreDriveApp(tree, profile, contract, policy);
}

const MISSING_TOOL_MATCHERS: readonly { re: RegExp; tool: UniversalTool }[] = [
  { re: /\bthe Node version\b/i, tool: "node" },
  { re: /\bthe Bun version\b/i, tool: "bun" },
  { re: /\bthe pnpm version\b/i, tool: "pnpm" },
  { re: /\bthe yarn version\b/i, tool: "yarn" },
  { re: /\bthe Python version\b/i, tool: "python" },
  { re: /\bthe Go version\b/i, tool: "go" },
  { re: /\bthe Rust toolchain\b/i, tool: "rust" },
  { re: /\bthe Java version\b/i, tool: "java" },
  { re: /\bthe Maven version\b/i, tool: "maven" },
  { re: /\bthe Gradle version\b/i, tool: "gradle" },
  { re: /\bthe \.NET SDK version\b/i, tool: "dotnet" },
  { re: /\bthe PHP version\b/i, tool: "php" },
  { re: /\bthe Ruby version\b/i, tool: "ruby" },
];

function componentDirForMissing(missing: string, profile: Pick<Profile, "components">): string {
  const m = missing.match(/\bfor ([A-Za-z0-9._-]+)(?:\s*\(|$)/);
  if (!m) return ".";
  return profile.components.find((c) => c.id === m[1])?.path ?? ".";
}

// Applies one shared cross-language toolchain pin rule (mise.toml, .mise.toml, .tool-versions,
// package.json volta) across a scanned profile's toolchain summary so universal version managers
// satisfy pin checks uniformly without per-framework trivia.
export function applyUniversalToolchainPins(tree: string, profile: Pick<Profile, "components" | "toolchain">): Profile["toolchain"] {
  const found = new Set(profile.toolchain.files);
  const remaining: string[] = [];
  for (const item of profile.toolchain.missing) {
    const matched = MISSING_TOOL_MATCHERS.find((m) => m.re.test(item));
    if (matched) {
      const dir = componentDirForMissing(item, profile);
      const pin = universalToolchainPin(tree, dir, matched.tool);
      if (pin) {
        found.add(pin.file);
        continue;
      }
      remaining.push(item);
      continue;
    }
    if (/a toolchain version this rubric can read/i.test(item)) {
      const anyPins = universalToolchainPins(tree, ".");
      if (anyPins.length > 0) {
        for (const p of anyPins) found.add(p.file);
        continue;
      }
    }
    remaining.push(item);
  }
  const files = [...found];
  return { pinned: remaining.length === 0 && files.length > 0, files, missing: remaining };
}

export { UNIVERSAL_PIN_FILES, blastRadiusFindings, checkBranchProtection, checkCiPermissionsAndOidc, checkCodeownersCoverage, evaluateBlastRadius, universalToolchainPin, universalToolchainPins };
export type { BlastRadiusOptions, BlastRadiusReport, BranchProtectionSnapshot, DriveAppScore, UniversalManager, UniversalPin, UniversalTool };
