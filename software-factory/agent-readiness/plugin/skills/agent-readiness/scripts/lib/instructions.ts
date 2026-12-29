import { dirname, join, normalize } from "node:path";
import { attribute, attributes } from "./attribute.ts";
import { BUNDLE_GAP, diagnose } from "./diagnose.ts";
import { addEvidence } from "./evidence.ts";
import { redact, tail } from "./redact.ts";
import { charge, overBudget } from "./replay.ts";
import type { Budget, Executor } from "./replay.ts";
import { SUDO_SHIM_MARK } from "./run.ts";
import { loadRubric } from "./rubric.ts";
import { isRiskyCommand, makeRecipe } from "./static.ts";
import { CUT_OFF } from "./scope.ts";
import type { Audit, Diagnosis, InstructionItem } from "./types.ts";
import { existsExact, sha256 } from "./util.ts";
import { applyWaivers } from "./waivers.ts";

export const INSTRUCTION_TIMEOUT_SEC = 300;

const CLI_RUNNERS = new Set(["python", "python3", "node", "tsx", "ts-node"]);
const CLI_VALUE_OPTS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--env-file", "-W", "-X"]);
const MUTATING_SUBCOMMAND = /^(add|create|new|set|put|post|update|upsert|edit|patch|rotate|delete|del|remove|rm|destroy|revoke|unset|clear|reset|migrate|seed|import|push|publish|deploy|sync|apply|write|grant|invite|enable|disable|register|unregister|init|setup|install|uninstall)$/i;

export interface MutatingCli {
  runner: string[];
  script: string;
  subcommand: string;
  flags: string[];
}

export function splitShellWords(cmd: string): string[] | null {
  if (/[;&|`<>]|\$\(/.test(cmd)) return null;
  const out: string[] = [];
  let cur = "";
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote) return null;
  if (cur) out.push(cur);
  return out;
}

export function parseMutatingCli(cmd: string, copyDir: string, cwd: string): MutatingCli | null {
  const words = splitShellWords(cmd.trim());
  if (!words || words.length < 2) return null;
  while (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  if (words[0] === "env") words.shift();
  if (words.length < 2) return null;

  let runner: string[];
  let script: string;
  let rest: string[];
  if (CLI_RUNNERS.has(words[0])) {
    let idx = -1;
    for (let i = 1; i < words.length; i++) {
      const w = words[i];
      if (/^(-e|--eval|-p|--print|-c|-m)$/.test(w)) return null;
      if (CLI_VALUE_OPTS.has(w)) {
        i++;
        continue;
      }
      if (w.startsWith("-")) continue;
      idx = i;
      break;
    }
    if (idx < 0 || idx + 1 >= words.length) return null;
    runner = words.slice(0, idx);
    script = words[idx];
    rest = words.slice(idx + 1);
  } else if (words[0].startsWith("./") || words[0].includes("/")) {
    runner = [];
    script = words[0];
    rest = words.slice(1);
  } else {
    return null;
  }

  const rel = normalize(script);
  if (!existsExact(copyDir, join(cwd, rel)) && !existsExact(copyDir, rel)) return null;
  const subcommand = rest[0];
  if (!subcommand || !/^[a-z][a-z0-9_-]*$/i.test(subcommand) || !MUTATING_SUBCOMMAND.test(subcommand)) return null;

  const flags: string[] = [];
  for (let i = 1; i < rest.length; i++) {
    const tok = rest[i];
    if (tok === "--") break;
    if (tok.startsWith("--") && tok.length > 2) {
      const name = tok.includes("=") ? tok.slice(0, tok.indexOf("=")) : tok;
      if (!flags.includes(name)) flags.push(name);
    } else if (/^-[A-Za-z]$/.test(tok)) {
      if (!flags.includes(tok)) flags.push(tok);
    }
  }
  return { runner, script, subcommand, flags };
}

export function tokenInHelp(help: string, token: string): boolean {
  const esc = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])${esc}(?![\\w-])`).test(help);
}

interface HelpProbeCacheEntry {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  redacted: string;
  evidenceId?: string;
}

async function runHelpProbe(ex: Executor, budget: Budget, cwd: string, probeCmd: string, limit: number, registryValues: string[], helpCache: Map<string, HelpProbeCacheEntry>): Promise<HelpProbeCacheEntry> {
  const cacheKey = `${ex.image ?? ex.where}\u0000${cwd}\u0000${probeCmd}`;
  const cached = helpCache.get(cacheKey);
  if (cached) return cached;
  const out = await ex.exec(probeCmd, cwd, limit);
  charge(budget, "*", out.durationMs);
  const entry: HelpProbeCacheEntry = { exitCode: out.exitCode, timedOut: out.timedOut, durationMs: out.durationMs, redacted: redact(out.output, registryValues) };
  helpCache.set(cacheKey, entry);
  return entry;
}

async function verifyMutatingCli(audit: Audit, ex: Executor, budget: Budget, item: InstructionItem, cli: MutatingCli, cwd: string, leftSec: number, registryValues: string[], helpCache: Map<string, HelpProbeCacheEntry>): Promise<void> {
  const limit = Math.min(INSTRUCTION_TIMEOUT_SEC, leftSec);
  const probeCmd = [...cli.runner, cli.script, cli.subcommand, "--help"].join(" ");
  const out = await runHelpProbe(ex, budget, cwd, probeCmd, limit, registryValues, helpCache);
  item.cwd = cwd;
  item.rule = "cli-help-verified";

  if (out.timedOut && overBudget(budget, "*")) {
    item.result = "not_run";
    item.reason = CUT_OFF;
    item.rule = "replay-budget";
    return;
  }

  if (out.exitCode === 0 && !out.timedOut) {
    const missing = cli.flags.filter((f) => !tokenInHelp(out.redacted, f));
    const ok = missing.length === 0;
    if (ok && out.evidenceId) {
      item.result = "pass";
      item.reason = cli.flags.length
        ? `verified safely via \`${probeCmd}\` (subcommand and flags ${cli.flags.join(", ")} exist)`
        : `verified safely via \`${probeCmd}\` (subcommand exists)`;
      item.evidenceId = out.evidenceId;
      return;
    }
    const ev = addEvidence(audit, {
      checkId: "context.instructions_verified",
      condition: "instructions",
      strength: ex.strength,
      where: ex.where,
      result: ok ? "pass" : "fail",
      command: ok ? probeCmd : item.text,
      cwd,
      image: ex.image ?? undefined,
      exitCode: out.exitCode,
      timedOut: out.timedOut,
      durationMs: out.durationMs,
      outputTail: tail(out.redacted, 1500),
      outputDigest: sha256(out.redacted),
      summary: `${item.source}:${item.line} \`${item.text}\` ${ok ? `verified safely via \`${probeCmd}\`` : `fails flag check via \`${probeCmd}\`: missing ${missing.join(", ")}`}`,
    });
    if (ok) out.evidenceId = ev.id;
    item.result = ok ? "pass" : "fail";
    item.reason = ok
      ? cli.flags.length
        ? `verified safely via \`${probeCmd}\` (subcommand and flags ${cli.flags.join(", ")} exist)`
        : `verified safely via \`${probeCmd}\` (subcommand exists)`
      : `documented flag ${missing.join(", ")} not found in \`${probeCmd}\` output`;
    item.evidenceId = ev.id;
    return;
  }

  if (!out.timedOut && /(?:invalid choice|unknown (?:sub)?command|unrecognized arguments|no such command|not a .* command)/i.test(out.redacted)) {
    const ev = addEvidence(audit, {
      checkId: "context.instructions_verified",
      condition: "instructions",
      strength: ex.strength,
      where: ex.where,
      result: "fail",
      command: item.text,
      cwd,
      image: ex.image ?? undefined,
      exitCode: out.exitCode,
      timedOut: out.timedOut,
      durationMs: out.durationMs,
      outputTail: tail(out.redacted, 1500),
      outputDigest: sha256(out.redacted),
      summary: `${item.source}:${item.line} \`${item.text}\` fails subcommand check via \`${probeCmd}\``,
    });
    item.result = "fail";
    item.reason = `subcommand "${cli.subcommand}" rejected by \`${probeCmd}\``;
    item.evidenceId = ev.id;
    return;
  }

  const topCmd = [...cli.runner, cli.script, "--help"].join(" ");
  const topOut = await runHelpProbe(ex, budget, cwd, topCmd, limit, registryValues, helpCache);
  if (topOut.timedOut && overBudget(budget, "*")) {
    item.result = "not_run";
    item.reason = CUT_OFF;
    item.rule = "replay-budget";
    return;
  }
  if (topOut.exitCode === 0 && !topOut.timedOut) {
    const hasSub = tokenInHelp(topOut.redacted, cli.subcommand);
    if (hasSub && topOut.evidenceId) {
      item.result = "pass";
      item.reason = `verified safely via \`${topCmd}\` (subcommand "${cli.subcommand}" exists)`;
      item.evidenceId = topOut.evidenceId;
      return;
    }
    const ev = addEvidence(audit, {
      checkId: "context.instructions_verified",
      condition: "instructions",
      strength: ex.strength,
      where: ex.where,
      result: hasSub ? "pass" : "fail",
      command: hasSub ? topCmd : item.text,
      cwd,
      image: ex.image ?? undefined,
      exitCode: topOut.exitCode,
      timedOut: topOut.timedOut,
      durationMs: topOut.durationMs,
      outputTail: tail(topOut.redacted, 1500),
      outputDigest: sha256(topOut.redacted),
      summary: `${item.source}:${item.line} \`${item.text}\` ${hasSub ? `verified safely via \`${topCmd}\`` : `fails: subcommand "${cli.subcommand}" not found in \`${topCmd}\``}`,
    });
    if (hasSub) topOut.evidenceId = ev.id;
    item.result = hasSub ? "pass" : "fail";
    item.reason = hasSub
      ? `verified safely via \`${topCmd}\` (subcommand "${cli.subcommand}" exists)`
      : `subcommand "${cli.subcommand}" not found in \`${topCmd}\` output`;
    item.evidenceId = ev.id;
    return;
  }

  const why = diagnose(topOut.redacted, topOut.timedOut, "instruction", topOut.exitCode);
  if (why.cause === "missing_tool" && (ex.where !== "container" || ex.imageSource !== "repo")) {
    const where = why.detail.endsWith(BUNDLE_GAP) ? "here" : ex.where === "container" ? `in the audit's image (${ex.image})` : "on this machine";
    item.result = "not_run";
    item.reason = `not replayed: ${why.detail} ${where}, an environment limit rather than a repo defect`;
    item.blocked = `${why.detail} ${where}`;
    item.rule = "replay-environment";
    return;
  }
  item.category = "skipped";
  item.result = "not_run";
  item.reason = `not replayed: mutating CLI command does not support --help verification`;
}

// Flags, redirects, or commands that write files or mutate state when replayed outside a container.
const HOST_WRITE_FLAG = /(?:^|\s)(?:--update(?:-[\w-]+)?|--write|--fix(?:-[\w-]+)?|--in-place|--overwrite|--save|--apply|--autofix|--format(?!=check))(?:=|\s|$)/i;
const HOST_WRITE_REDIRECT = /(?:^|[^0-9&])>>?\s*(?!\/dev\/null\b|&\d\b)\S/;
const HOST_WRITE_SUBCMD = /^(?:go\s+generate|prisma\s+(?:generate|migrate|db\s+push)|drizzle-kit\s+(?:generate|push|migrate)|dbt\s+(?:run|build|seed|deps|compile|docs\s+generate))\b/i;
const HOST_WRITE_SCRIPT = /^(?:corepack\s+)?(?:npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)/;
const WRITE_SCRIPT_NAME = /(?:^|[:_-])(?:update|write|fix|fmt|format|gen|generate|codegen|sync|seed|migrate|bootstrap|setup|scaffold)(?:$|[:_-])/i;
const CHECK_ONLY_RUNNER = /^(?:tsc|eslint|biome|prettier|vitest|jest|mocha|ava|tap|pytest|ruff|mypy|pyright|oxlint|stylelint|svelte-check|vue-tsc|next|astro|knip|depcheck|attw|publint)$/;

export function isHostWritingInstruction(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  if (HOST_WRITE_REDIRECT.test(trimmed)) return true;
  if (HOST_WRITE_FLAG.test(trimmed)) return true;
  if (HOST_WRITE_SUBCMD.test(trimmed)) return true;
  const words = splitShellWords(trimmed);
  if (!words?.length) return false;
  while (words.length > 1 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0])) words.shift();
  const tool = words[0];
  if (tool === "npx" || tool === "pnpx" || tool === "bunx" || tool === "uvx") {
    let i = 1;
    while (i < words.length && words[i].startsWith("-")) i += /^(-p|--package)$/.test(words[i]) ? 2 : 1;
    const pkg = (words[i] ?? "").replace(/^@[^/]+\//, "").replace(/@.*$/, "");
    if (pkg && !CHECK_ONLY_RUNNER.test(pkg)) return true;
  }
  const pm = trimmed.match(HOST_WRITE_SCRIPT);
  if (pm) {
    const script = pm[1];
    if (WRITE_SCRIPT_NAME.test(script) && !/(?:^|[:_-])check(?:$|[:_-])/i.test(script)) return true;
  }
  return false;
}

// Flags of the test runners below that take the next word as their value.
const VALUE_FLAGS = new Set(["-run", "-skip", "-timeout", "-tags", "-p", "-parallel", "-count", "-coverprofile", "-covermode", "-coverpkg", "-bench", "-benchtime", "-exec", "--package", "-p", "--features", "--target", "--manifest-path", "-k", "-m", "--project", "--configuration", "-c", "--filter", "--framework", "--format", "-f", "--require", "-r", "--tag", "-t", "--seed"]);

// What a test run selects, without its flags: the tool and the packages or paths it names.
// `go test ./...` and `go test -count=1 -v ./...` are one run; so are `pytest` and
// `uv run pytest -q`, `./gradlew test` and `gradle test --no-daemon`.
export function testRunKey(cmd: string): string | null {
  const words = cmd.trim().split(/\s+/).filter((w) => !/^[A-Za-z_]\w*=/.test(w));
  while (words.length > 1 && /^(uv|poetry|pipenv|hatch|pdm) run$|^bundle exec$/.test(`${words[0]} ${words[1]}`)) words.splice(0, 2);
  const tool = words[0]?.replace(/^\.\//, "").replace(/^.*\/(python3?|pytest|phpunit|rspec|rake|rails)$/, "$1");
  const positional = (from: number) => {
    const out: string[] = [];
    for (let i = from; i < words.length; i++) {
      const w = words[i];
      if (w === "--") break;
      if (w.startsWith("-")) {
        if (VALUE_FLAGS.has(w)) i++;
        continue;
      }
      out.push(w);
    }
    return out.sort().join(" ");
  };
  if (tool === "go" && words[1] === "test") {
    const mode = words.includes("-short") || words.includes("-test.short") ? ":short" : "";
    return `go-test${mode}:${positional(2) || "."}`;
  }
  if (tool === "cargo" && words[1] === "test") {
    // Which packages run is part of what the run selects. Bare `cargo test` and `cargo test --workspace`
    // both select the whole workspace when no `-p` or positional target is given.
    const picked = words.flatMap((w, i) => (w === "-p" || w === "--package" ? [`p=${words[i + 1]}`] : w.startsWith("--package=") ? [`p=${w.slice(10)}`] : w === "--workspace" || w === "--all" ? ["workspace"] : [])).sort().join(" ");
    const pos = positional(2);
    const scope = (picked === "" || picked === "workspace") && pos === "" ? "workspace" : picked;
    return `cargo-test:${scope}|${pos}`;
  }
  if (tool === "pytest") return `pytest:${positional(1)}`;
  if (/^python3?$/.test(tool ?? "") && words[1] === "-m" && words[2] === "pytest") return `pytest:${positional(3)}`;
  if (/^(mvn|mvnw)$/.test(tool ?? "")) return `maven:${positional(1)}`;
  if (/^(gradle|gradlew)$/.test(tool ?? "")) return `gradle:${positional(1)}`;
  if (tool === "dotnet" && (words[1] === "test" || words[1] === "build")) return `dotnet-${words[1]}:${positional(2)}`;
  if ((tool === "cargo" || tool === "go") && words[1] === "build") return `${tool}-build:${positional(2)}`;
  if (tool === "phpunit") return `phpunit:${positional(1)}`;
  if (tool === "rspec") return `rspec:${positional(1)}`;
  if (tool === "rake" && words[1] === "test") return "rake:test";
  if (tool === "rake" && positional(1) === "") return "rake:default";
  if (tool === "rails" && words[1] === "test") return `rails-test:${positional(2)}`;
  // `composer test`, `composer run test` and `composer run-script --timeout=0 test` run one script.
  if (tool === "composer") {
    const rest = words.slice(1).filter((w) => !w.startsWith("-"));
    const script = rest[0] === "run" || rest[0] === "run-script" ? rest[1] : rest[0];
    if (script && !["install", "update", "require", "remove", "dump-autoload", "validate", "create-project"].includes(script)) return `composer-script:${script}`;
  }
  return null;
}

// `npm test`, `npm run test` and `pnpm test` all run the test script; a test runner's command is
// keyed by what it selects; anything else compares as written.
function commandKey(cmd: string): string {
  const m = cmd.trim().match(/^(npm|pnpm|yarn|bun)\s+(?:run(?:-script)?\s+)?([\w:.-]+)\s*$/);
  if (m && !["install", "i", "ci", "add"].includes(m[2])) return `script:${m[2]}`;
  return testRunKey(cmd) ?? cmd.trim().replace(/\s+/g, " ");
}

// The key a documented command is compared with the contract's by, following a one-line Make target.
export function instructionKey(text: string, tree: string, cwd: string): string {
  return commandKey(throughMake(text, tree, cwd));
}

// `make test` whose recipe is one command is that command, so its result is the check's too.
function throughMake(text: string, tree: string, cwd: string): string {
  const target = text.trim().match(/^make\s+([\w./-]+)\s*$/)?.[1];
  if (!target) return text;
  const lines = makeRecipe(tree, cwd, target).split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
  return lines.length === 1 ? lines[0] : text;
}

function sameAsCheck(audit: Audit, text: string, cwd: string, tree: string): { id: string; kind: string; result: string; blocked?: string; timedOut?: boolean } | null {
  const key = instructionKey(text, tree, cwd);
  for (const k of audit.contract) {
    if (k.kind === "start" || k.kind === "doctor" || commandKey(k.declared ?? k.command) !== key || normalize(k.cwd) !== normalize(cwd)) continue;
    const ev = [...audit.evidence].reverse().find((e) => e.contractId === k.id && e.where !== "static");
    if (ev) return { id: ev.id, kind: k.kind === "typecheck" ? "type-check" : k.kind, result: ev.result, blocked: ev.blocked, timedOut: ev.timedOut };
  }
  return null;
}

// Documented commands run one by one in the replay copy, inside the audit's overall time budget:
// each gets what is left of it, and none starts once it is spent.
// What a tool prints when the folder it runs in has no manifest, and which manifest that is.
const NO_MANIFEST: [RegExp, string][] = [
  [/No `pyproject\.toml` found in current directory or any parent directory/, "pyproject.toml"],
  [/could not find `Cargo\.toml` in/, "Cargo.toml"],
  [/go\.mod file not found in current directory or any parent directory/, "go.mod"],
  [/Composer could not find a composer\.json file/, "composer.json"],
  [/Could not locate Gemfile/, "Gemfile"],
  [/there is no POM in this directory/, "pom.xml"],
  [/npm (?:error|ERR!) (?:code ENOENT|enoent)[\s\S]{0,400}?package\.json/, "package.json"],
];

// The packages a command that needs a manifest the working folder lacks could have meant.
export function packageCommand(output: string, audit: Audit, tree: string, cwd: string): { manifest: string; paths: string[] } | null {
  const manifest = NO_MANIFEST.find(([re]) => re.test(output))?.[1];
  if (!manifest || existsExact(tree, join(cwd, manifest))) return null;
  const paths = (audit.profile?.components ?? []).filter((c) => c.path !== cwd && c.manifest !== null && c.manifest.split("/").pop() === manifest).map((c) => c.path).sort();
  return paths.length ? { manifest, paths } : null;
}

// A `pnpm exec` of a binary the folder it ran in doesn't have, which packages of the repo run in their
// scripts: "`pnpm exec tsc -b`" in a guide for the packages/ folder runs in one of them.
export function packageBinary(output: string, text: string, audit: Audit, cwd: string): { bin: string; paths: string[] } | null {
  if (!/^(corepack\s+)?pnpm\s+exec\s/.test(text.trim())) return null;
  const bin = output.match(/Command "([\w.-]+)" not found/)?.[1];
  if (!bin) return null;
  const runs = new RegExp(`(^|[\\s;&|(])${bin.replace(/[.]/g, "\\.")}(\\s|$)`);
  const paths = (audit.profile?.components ?? []).filter((c) => c.path !== cwd && Object.values(c.scripts ?? {}).some((s) => runs.test(s))).map((c) => c.path).sort();
  return paths.length ? { bin, paths } : null;
}

// Output that says another step comes first: "Run 'rake test_app' first.", "Build the test app first:",
// "server/ missing — run pnpm server:create (or scripts/worktree/setup.sh) first.", "Build it once per
// worktree: …", "Please ensure you have run `bundle exec rake test_app`". Only as a sentence of its own,
// so a test named "runs the hook first" isn't read as one.
const NEEDS_STEP = /(?:^|[.:]\s+|\s[—–]\s+)(?:run|build|create|generate)\b[^\n]{0,100}?\b(?:first\b|once per\b)|\b(?:ensure|make sure) you(?: have|'ve) run\b[^\n]{0,100}/im;
// A shell that couldn't change into a folder: dash's "can't cd to server", bash's "cd: server: No such file".
const CD_FAILED = /\bcan't cd to ([^\s:]+)|\bcd: ([^\s:]+): No such file or directory/;

// The modules a failure names as missing that are the repo's own packages or a workspace package's
// build output: `@spree/core` from TypeScript or Vite, or /work/packages/cli/dist/index.js from Node.
export function unbuiltOwnModule(output: string, own: Set<string>, copyDir: string, diagnosed?: string): string | null {
  const matched = [
    ...output.matchAll(/Cannot find (?:module|package) '([^'\n]+)'/g),
    ...output.matchAll(/ERR_MODULE_NOT_FOUND[^\n']*'([^'\n]+)'/g),
    ...output.matchAll(/url: 'file:\/\/([^'\n]+)'/g),
    ...output.matchAll(/^(?:\[\w+\])?\s+(@?[\w.-]+(?:\/[\w.-]+)*) \(imported by /gm),
  ].map((m) => m[1]);
  const named = diagnosed ? [diagnosed, ...matched] : matched;
  return (
    named.find((m) => {
      if (m.startsWith("/")) return [`${copyDir}/`, "/work/"].some((root) => m.startsWith(root)) && /\/(dist|build|lib|out)\//.test(m);
      const pkg = m.startsWith("@") ? m.split("/").slice(0, 2).join("/") : m.split("/")[0];
      return own.has(pkg);
    }) ?? null
  );
}

// A failure that comes from a step the replay didn't take rather than from the instruction: a
// per-package binary run from the wrong folder, a folder a guide's step makes, a step the output
// names as coming first, or one of the repo's own packages not built yet.
function missedStep(output: string, why: Diagnosis, text: string, audit: Audit, cwd: string, copyDir: string, guide: GuideFacts): Pick<InstructionItem, "category" | "reason" | "rule"> | null {
  const binary = packageBinary(output, text, audit, cwd);
  if (binary) {
    const holders = binary.paths.length > 3 ? `${binary.paths.slice(0, 3).join(", ")} and ${binary.paths.length - 3} more` : binary.paths.join(", ");
    return { category: "skipped", reason: `not replayed: ${cwd === "." ? "the root" : cwd} has no ${binary.bin}, ${holders} run it in their scripts, and the line doesn't say which folder it runs in`, rule: "per-package" };
  }
  const cdTo = output.match(CD_FAILED);
  const madeDir = cdTo ? normalize((cdTo[1] ?? cdTo[2]).replace(/\/$/, "")) : null;
  if (madeDir && guide.made.some((d) => madeDir === d || madeDir.startsWith(d + "/"))) {
    return { category: "skipped", reason: `not replayed to the end: it works in ${madeDir}, a folder a step of the repo's guides makes, which a clean checkout doesn't have`, rule: "built-program" };
  }
  const step = output.match(NEEDS_STEP);
  if (step) return { category: "skipped", reason: `not replayed to the end: its output says another step comes first ("${step[0].replace(/^[\s.:—–]+/, "").trim()}"), and the replay runs each instruction on its own`, rule: "needs-step" };
  const unbuilt = unbuiltOwnModule(output, guide.own, copyDir, why.cause === "missing_module" ? why.detail.replace(/^module (.*) is missing$/, "$1") : undefined);
  if (unbuilt) return { category: "replay", reason: `not proven: ${unbuilt} is missing, one of the repo's own packages or its build output, and the replay doesn't build the workspace before an instruction`, rule: "needs-build" };
  return null;
}

// `guide`: the folders a step of the repo's guides makes, and the repo's own package names, read from
// the audited tree, so a failure that comes from a step the replay didn't take isn't counted as wrong.
export interface GuideFacts {
  made: string[];
  own: Set<string>;
}

const INSTRUCTION_PHASE_BUDGET_MS = 3 * 60 * 1000;

// `executors`: one executor for every command, or a choice per command, so a command runs in the image
// of the component it targets.
export async function replayInstructions(
  audit: Audit,
  executors: Executor | ((cwd: string, command: string) => Executor),
  copyDir: string,
  budget: Budget,
  registryValues: string[],
  notInstalled: { blocked?: string } | null | ((cwd: string, command: string) => { blocked?: string } | null),
  guide: GuideFacts = { made: [], own: new Set() },
): Promise<void> {
  const ran = new Map<string, InstructionItem>();
  const helpCache = new Map<string, HelpProbeCacheEntry>();
  const attributed = attributes(loadRubric(audit.rubric));
  const phaseStartedAt = Date.now();
  const phaseCapMs = Math.min(INSTRUCTION_PHASE_BUDGET_MS, Math.max(30_000, Math.floor(budget.totalMs / 4)));
  for (const item of audit.instructions.filter((i) => (i.category === "replay" || (i.category === "skipped" && i.rule === "same-as-check")) && i.staticResult === "pass")) {
    const wanted = item.cwd ?? (dirname(item.source) === "" ? "." : dirname(item.source));
    const cwd = existsExact(copyDir, wanted) ? wanted : ".";
    const itemNotInstalled = typeof notInstalled === "function" ? notInstalled(cwd, item.text) : notInstalled;
    if (itemNotInstalled) {
      item.result = "not_run";
      item.reason = itemNotInstalled.blocked ? "not replayed because the install was blocked on this machine" : "not replayed because the install failed";
      item.blocked = itemNotInstalled.blocked;
      item.rule = "replay-install";
      continue;
    }
    const totalLeftMs = budget.totalMs - (Date.now() - budget.startedAt);
    const phaseLeftMs = phaseCapMs - (Date.now() - phaseStartedAt);
    const leftSec = Math.floor(Math.min(totalLeftMs, phaseLeftMs) / 1000);
    if (overBudget(budget, "*") || leftSec < 1) {
      item.result = "not_run";
      item.reason = CUT_OFF;
      item.rule = "replay-budget";
      continue;
    }
    const ex = typeof executors === "function" ? executors(cwd, item.text) : executors;
    // The same command in the same folder and image runs once in this phase: a second document that
    // gives it shares the first one's result and evidence.
    const key = `${ex.image ?? ex.where}\u0000${cwd}\u0000${item.text}`;
    const earlier = ran.get(key);
    if (earlier) {
      Object.assign(item, { cwd, result: earlier.result, reason: earlier.reason, rule: earlier.rule, evidenceId: earlier.evidenceId, blocked: earlier.blocked, category: earlier.category });
      continue;
    }
    await replayOne(audit, item, ex, cwd, copyDir, budget, registryValues, leftSec, attributed, guide, helpCache);
    ran.set(key, item);
  }
  applyWaivers(audit);
}

// One documented command, run in the replay copy and judged; its result goes on the item.
// attributed: the rubric's rule that a failure is the repo's only when nothing the audit chose explains it.
async function replayOne(audit: Audit, item: InstructionItem, ex: Executor, cwd: string, copyDir: string, budget: Budget, registryValues: string[], leftSec: number, attributed: boolean, guide: GuideFacts, helpCache: Map<string, HelpProbeCacheEntry>): Promise<void> {
  // Defense in depth: never execute a destructive command, target, or script even if a saved audit
  // marked it as replayable.
  if (isRiskyCommand(item.text, copyDir, cwd)) {
    item.cwd = cwd;
    item.category = "risky";
    item.result = "not_run";
    item.rule = "risky";
    item.reason = "not replayed: it deploys, publishes, deletes or runs a destructive target/script";
    return;
  }
  // The same command a check already ran, such as `npm run test` next to the test check's
  // `npm test`: its result is that check's, counted once, there.
  const same = sameAsCheck(audit, item.text, cwd, copyDir);
  if (same) {
    item.cwd = cwd;
    if (same.result === "pass") {
      item.category = "replay";
      item.result = "pass";
      item.reason = `it runs the same command as the ${same.kind} check, which passed`;
      item.rule = "same-as-check";
      item.evidenceId = same.id;
    } else {
      const outcome = same.blocked ? "was blocked" : same.timedOut ? "timed out" : same.result === "fail" ? "failed" : "didn't run";
      item.category = "skipped";
      item.result = "not_run";
      item.reason = `not replayed again: it runs the same command as the ${same.kind} check, which ${outcome}; that result counts under the ${same.kind} check`;
      item.rule = "same-as-check";
    }
    return;
  }
  if (item.category === "skipped" && item.rule === "same-as-check") {
    item.category = "replay";
    item.rule = undefined;
  }
  const mutating = parseMutatingCli(item.text, copyDir, cwd);
  if (mutating) {
    await verifyMutatingCli(audit, ex, budget, item, mutating, cwd, leftSec, registryValues, helpCache);
    return;
  }
  if (ex.where !== "container" && isHostWritingInstruction(item.text)) {
    item.cwd = cwd;
    item.category = "skipped";
    item.result = "not_run";
    item.rule = "host-write";
    item.reason = "not replayed on the host: it appears to write or mutate files/state, which the audit skips outside a container";
    return;
  }
  const limit = Math.min(INSTRUCTION_TIMEOUT_SEC, leftSec);
  const out = await ex.exec(item.text, cwd, limit);
  charge(budget, "*", out.durationMs);
  const ok = out.exitCode === 0 && !out.timedOut;
  const redacted = redact(out.output, registryValues);
  const why = ok ? null : diagnose(redacted, out.timedOut, "instruction", out.exitCode);
  item.cwd = cwd;
  item.rule = "replay-environment";
  if (!ok && ex.where !== "container" && out.output.includes(SUDO_SHIM_MARK)) {
    item.result = "not_run";
    item.reason = "not replayed: it uses sudo, which the audit never runs on the host";
    item.blocked = "it uses sudo, which the audit never runs on the host";
    return;
  }
  // A per-package command written without its folder, such as "run `uv lock` in that server", fails
  // at the root for want of the package's manifest. It belongs to one of the packages that have one,
  // and the line doesn't say which, so it can't be replayed as written.
  const packages = ok ? null : packageCommand(out.output, audit, copyDir, cwd);
  if (packages) {
    item.category = "skipped";
    item.result = "not_run";
    item.reason = `not replayed: it runs in one of the packages that have a ${packages.manifest} (${packages.paths.join(", ")}), and the line doesn't say which`;
    item.rule = "per-package";
    return;
  }
  if (why?.cause === "missing_ref") {
    item.result = "not_run";
    item.reason = `not replayed to the end: ${why.detail}, an environment limit rather than a repo defect`;
    item.blocked = why.detail;
    return;
  }
  if (why?.cause === "interactive") {
    item.category = "skipped";
    item.result = "not_run";
    item.reason = `not replayed: ${why.detail}`;
    item.rule = "interactive";
    return;
  }
  if (why?.cause === "resource") {
    item.result = "not_run";
    item.reason = `not replayed to the end: ${why.detail} on this machine, an environment limit rather than a repo defect`;
    item.blocked = `${why.detail} on this machine`;
    return;
  }
  if (why?.cause === "permission") {
    item.result = "not_run";
    item.reason = `not replayed: ${why.detail} on this machine, an environment limit rather than a repo defect`;
    item.blocked = `${why.detail} on this machine`;
    return;
  }
  if (why?.cause === "missing_tool" && (ex.where !== "container" || ex.imageSource !== "repo")) {
    const where = why.detail.endsWith(BUNDLE_GAP) ? "here" : ex.where === "container" ? `in the audit's image (${ex.image})` : "on this machine";
    item.result = "not_run";
    item.reason = `not replayed: ${why.detail} ${where}, an environment limit rather than a repo defect`;
    item.blocked = `${why.detail} ${where}`;
    return;
  }
  if (why && (why.cause === "credential" || why.cause === "network" || why.cause === "service" || why.cause === "registry")) {
    item.category = "needs_access";
    item.result = "not_run";
    item.reason = `not replayed: it ${why.cause === "network" ? "needs the network" : why.detail}, which the replay doesn't provide`;
    return;
  }
  // A timeout the budget forced is the audit's limit, not a slow instruction.
  if (out.timedOut && overBudget(budget, "*")) {
    item.result = "not_run";
    item.reason = CUT_OFF;
    item.rule = "replay-budget";
    return;
  }
  // On an untrusted host the copy isn't a clean environment: a failure there can come from this
  // machine, so it leaves the instruction unproven rather than wrong. Detected disposable cloud VMs
  // with clean_replay strength are trusted clean environments.
  const cleanEnv = ex.where === "container" || (ex.where === "disposable_vm" && ex.strength === "clean_replay");
  if (!ok && !cleanEnv) {
    item.result = "not_run";
    item.reason = `not proven: it failed in a fresh copy on this machine (${why!.detail}), and only a clean container or detected disposable VM can show an instruction is wrong`;
    item.blocked = "it ran on this machine, not in a clean container";
    return;
  }
  // A command that is still running at the limit, such as a full pre-push gate, isn't shown wrong.
  if (out.timedOut) {
    item.category = "long_running";
    item.result = "not_run";
    item.reason = `not replayed to the end: it was still running after ${limit} seconds, the limit for one instruction`;
    item.rule = "long-running";
    return;
  }
  // The same gate as a check's failure: one the audit's image or machine could explain leaves the
  // instruction unproven, not wrong.
  const owner = ok || !attributed ? null : attribute({ result: "fail", where: ex.where, diagnosis: why!, timedOut: out.timedOut, summary: why!.detail, outputTail: redacted }, ex.imageSource);
  const held = owner && owner.verdict !== "repo" ? owner : null;
  const ev = addEvidence(audit, {
    checkId: "context.instructions_verified",
    condition: "instructions",
    strength: ex.strength,
    where: ex.where,
    result: ok ? "pass" : "fail",
    command: item.text,
    cwd,
    image: ex.image ?? undefined,
    exitCode: out.exitCode,
    timedOut: out.timedOut,
    durationMs: out.durationMs,
    outputTail: tail(redacted, 1500),
    outputDigest: sha256(redacted),
    summary: `${item.source}:${item.line} \`${item.text}\` ${ok ? "replays" : "fails: " + why!.detail}`,
    ...(owner ? { attribution: owner } : {}),
  });
  if (held) {
    item.result = "not_run";
    item.reason = `not proven: it failed (${why!.detail}), and ${held.detail}, so only a run that rules that out can show the instruction is wrong`;
    if (held.verdict === "environment") item.blocked = held.detail;
    item.rule = "replay";
    item.evidenceId = ev.id;
    return;
  }
  const notShown = ok ? null : missedStep(redacted, why!, item.text, audit, cwd, copyDir, guide);
  if (notShown) {
    Object.assign(item, notShown, { result: "not_run", evidenceId: ev.id });
    return;
  }
  item.result = ok ? "pass" : "fail";
  item.reason = ok ? undefined : why!.detail;
  item.rule = "replay";
  item.evidenceId = ev.id;
}

