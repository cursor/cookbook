import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { VM_DETECT_ENV } from "../../skill/agent-readiness/scripts/lib/proofenv.ts";

export const SUPPORT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const ACCELERATOR = resolve(SUPPORT, "..");
export const FIXTURES = join(SUPPORT, "fixtures");
export const SKILL = join(ACCELERATOR, "skill", "agent-readiness");
export const CLI = join(SKILL, "scripts", "readiness.ts");

// Each commit either appends a line to each of `paths`, which moves change shares and nothing else,
// or applies `patch`, a git diff stored beside history.json, for history whose content matters.
export interface HistorySpec {
  commits: { author: string; email: string; daysAgo: number; paths?: string[]; patch?: string; message?: string }[];
}

function restoreNames(dir: string): void {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    let target = full;
    if (name.startsWith("dot_")) target = join(dir, "." + name.slice(4));
    else if (name === "AGENTS.fixture.md") target = join(dir, "AGENTS.md");
    else if (name === "CLAUDE.fixture.md") target = join(dir, "CLAUDE.md");
    else if (name === "SKILL.fixture.md") target = join(dir, "SKILL.md");
    if (target !== full) renameSync(full, target);
    if (lstatSync(target).isDirectory()) restoreNames(target);
  }
}

function at(nowIso: string, daysAgo: number): string {
  const d = new Date(nowIso);
  d.setUTCDate(d.getUTCDate() - daysAgo);
  return d.toISOString();
}

function gitc(cwd: string, args: string[], date: string, author: string, email: string): void {
  execFileSync("git", ["-c", "commit.gpgsign=false", ...args], {
    cwd,
    stdio: "ignore",
    env: { ...process.env, GIT_AUTHOR_NAME: author, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: author, GIT_COMMITTER_EMAIL: email, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });
}

export function materialize(fixture: string, opts: { now?: string; into?: string } = {}): string {
  const now = opts.now ?? process.env.SA_READINESS_NOW ?? new Date().toISOString();
  const root = opts.into ?? mkdtempSync(join(tmpdir(), `fixture-${fixture}-`));
  const repo = join(root, fixture);
  mkdirSync(repo, { recursive: true });
  cpSync(join(FIXTURES, fixture, "repo"), repo, { recursive: true, verbatimSymlinks: true });
  restoreNames(repo);
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  gitc(repo, ["add", "-A"], at(now, 120), "Contributor A", "a@example.com");
  gitc(repo, ["commit", "-q", "-m", "Initial commit"], at(now, 120), "Contributor A", "a@example.com");
  const specPath = join(FIXTURES, fixture, "history.json");
  if (existsSync(specPath)) {
    const spec = JSON.parse(readFileSync(specPath, "utf8")) as HistorySpec;
    spec.commits.forEach((c, i) => {
      if (c.patch) execFileSync("git", ["apply", join(FIXTURES, fixture, c.patch)], { cwd: repo, stdio: "ignore" });
      for (const p of c.paths ?? []) {
        mkdirSync(dirname(join(repo, p)), { recursive: true });
        appendFileSync(join(repo, p), `change ${i + 1}\n`);
      }
      const date = at(now, c.daysAgo);
      gitc(repo, ["add", "-A"], date, c.author, c.email);
      gitc(repo, ["commit", "-q", "-m", c.message ?? `Change ${i + 1}`], date, c.author, c.email);
    });
  }
  return repo;
}

// The same as readiness(), without blocking the event loop, so a suite's concurrency runs audits side by side.
export function readinessAsync(repo: string, args: string[], env: Record<string, string> = {}, cli = CLI): Promise<{ code: number; out: string }> {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "--no-warnings", cli, ...args], { cwd: repo, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => stdout.push(b));
    child.stderr.on("data", (b: Buffer) => stderr.push(b));
    child.on("error", fail);
    child.on("close", (code) => {
      const out = Buffer.concat(stdout).toString("utf8");
      done(code === 0 ? { code: 0, out } : { code: code ?? 1, out: out + Buffer.concat(stderr).toString("utf8") });
    });
  });
}

// nodeArgs: Node options before the script, such as the trial runner's --import of its evidence hook.
export function readiness(repo: string, args: string[], env: Record<string, string> = {}, cli = CLI, nodeArgs: string[] = []): { code: number; out: string } {
  try {
    const out = execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", ...nodeArgs, cli, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
    return { code: 0, out };
  } catch (e) {
    const err = e as { status: number; stdout: string; stderr: string };
    return { code: err.status ?? 1, out: (err.stdout ?? "") + (err.stderr ?? "") };
  }
}

// reverts: the recorded PRs say whether each was reverted, as `readiness outcomes` does when it
// looks for reverts on GitHub. revertedAfter is the days between a PR's merge and its revert;
// reverted counts the merged PRs of a group, the last ones, reverted a day after merging.
interface PrTemplate {
  reverts?: boolean;
  agent?: { number: number; head: string; labels: string[]; created: number; merged: number | null; files: string[]; firstCheck: "success" | "failure"; changesRequested: boolean; revertedAfter?: number; revertedBy?: string }[];
  agentGroups?: { files: string[]; count: number; firstPass: number; merged: number; changesRequested: number; labels: string[]; reverted?: number }[];
  other: { count: number; startNumber: number; firstPass: number; merged: number; changesRequested: number; reverted?: number };
}

// A revert `afterDays` past the merge at mergedDaysAgo, or null when it wasn't reverted.
function revertFields(t: PrTemplate, now: string, mergedDaysAgo: number | null, afterDays: number | undefined, by: string): Record<string, string | null> {
  if (!t.reverts) return {};
  if (mergedDaysAgo === null || afterDays === undefined) return { revertedAt: null };
  return { revertedAt: at(now, mergedDaysAgo - afterDays), revertedBy: by };
}

const OTHER_FILES = [["packages/api/src/orders.js"], ["packages/worker/src/retry.js"], ["packages/shared/src/money.js"], ["infra/main.tf"]];

export function materializePrs(fixture: string, now: string, file = "prs.template.json"): string {
  const t = JSON.parse(readFileSync(join(FIXTURES, fixture, file), "utf8")) as PrTemplate;
  const prs: unknown[] = [];
  for (const a of t.agent ?? []) {
    prs.push({ number: a.number, headRefName: a.head, author: "agent-bot", labels: a.labels, createdAt: at(now, a.created), mergedAt: a.merged === null ? null : at(now, a.merged), state: a.merged === null ? "OPEN" : "MERGED", files: a.files, firstCheck: a.firstCheck, changesRequested: a.changesRequested, ...revertFields(t, now, a.merged, a.revertedAfter, a.revertedBy ?? "a revert") });
  }
  let n = 500;
  for (const g of t.agentGroups ?? []) {
    for (let i = 0; i < g.count; i++) {
      const created = 2 + ((n * 7) % 26);
      const reverted = i < g.merged && i >= g.merged - (g.reverted ?? 0);
      const number = n++;
      prs.push({ number, headRefName: `cursor/task-${n}`, author: "agent-bot", labels: g.labels, createdAt: at(now, created), mergedAt: i < g.merged ? at(now, created - 1) : null, state: i < g.merged ? "MERGED" : "OPEN", files: g.files, firstCheck: i < g.firstPass ? "success" : "failure", changesRequested: i >= g.count - g.changesRequested, ...revertFields(t, now, i < g.merged ? created - 1 : null, reverted ? 1 : undefined, `#${number + 400}`) });
    }
  }
  const o = t.other;
  for (let i = 0; i < o.count; i++) {
    const created = 1 + ((i * 11) % 28);
    const merged = i < o.merged ? Math.max(0, created - 2) : null;
    const reverted = merged !== null && merged >= 1 && i >= o.merged - (o.reverted ?? 0);
    prs.push({ number: o.startNumber + i, headRefName: `feature/change-${i}`, author: `contributor-${String.fromCharCode(97 + (i % 4))}`, labels: i % 3 === 0 ? ["bug"] : i % 3 === 1 ? ["feature"] : [], createdAt: at(now, created), mergedAt: merged === null ? null : at(now, merged), state: i < o.merged ? "MERGED" : "OPEN", files: OTHER_FILES[i % OTHER_FILES.length], firstCheck: i < o.firstPass ? "success" : "failure", changesRequested: i >= o.count - o.changesRequested, ...revertFields(t, now, merged, reverted ? 1 : undefined, `#${950 + i}`) });
  }
  const out = join(mkdtempSync(join(tmpdir(), "prs-")), "prs.json");
  writeFileSync(out, JSON.stringify(prs, null, 2));
  return out;
}

export interface ExpectedRun {
  name: string;
  registryEnv?: Record<string, string>;
  // "none" audits as on a machine with no container runtime: unproven, since host mode needs --allow-host.
  runtime?: "none";
  // "disposable_vm" audits with no container runtime, in host mode on the user's yes, with
  // disposable-VM detection on (--runtime none --allow-host): the path a cloud agent's VM takes. It
  // runs only on a machine that shows a clear sign of being disposable, such as a CI runner.
  machine?: "disposable_vm";
  // For a disposable_vm run on a machine that can't cut the tests' network: the fields that differ
  // there, since a check that needs the network cut is then blocked on that machine.
  networkOn?: Partial<ExpectedRun>;
  outcome?: "proven" | "blocked" | "undetermined" | "not_assessed";
  confidence?: "high" | "medium" | "low";
  shares?: Record<string, number>;
  satellites?: string[];
  assets?: Record<string, boolean>;
  listed?: string[];
  signals?: Record<string, boolean | null>;
  coverage?: string;
  // The repo rollup and each assessed component's standard level (null when not_assessed).
  level: number | null;
  levels: Record<string, number>;
  // Optional scenarios to add for every component, and the levels expected under each component.
  scenarios?: string[];
  scenarioLevels?: Record<string, Record<string, number>>;
  top: string[];
  startNow: string | null;
  noBlocker: boolean;
  safety: "pass" | "fail";
  notAssessed?: string[];
  waiting?: string[];
  diagnosis?: string;
  // The command the audit runs for each contract id, where it differs from the one the repo declares.
  contract?: Record<string, string>;
  // Text no command the audit ran may contain, such as a write flag.
  neverRan?: string[];
  // How many instruction commands are listed as skipped.
  skipped?: number;
  // Values, such as a committed secret, that must appear nowhere in the report or the sealed audit.
  absent?: string[];
  // A repo healthy by construction in a hostile environment: no condition is not met and no safety
  // finding blocks.
  neverAccused?: boolean;
  // Part 1's line for what the level doesn't cover: its share, and whether it links the support list.
  unassessed?: { share: number; supportLink: boolean } | null;
}

export interface Expected {
  purpose: string;
  outcomes?: string;
  runs: ExpectedRun[];
}

export function expected(fixture: string): Expected {
  return JSON.parse(readFileSync(join(FIXTURES, fixture, "expected.json"), "utf8")) as Expected;
}

export interface FixtureAudit {
  repo: string;
  code: number;
  out: string;
  report: Record<string, any>;
  markdown: string;
  roadmap: Record<string, any>;
  audit: Record<string, any>;
}

function fixtureArgs(fixture: string, run: ExpectedRun, opts: { seed?: string; image?: string; now?: string }): { repo: string; args: string[]; env: Record<string, string> } {
  const exp = expected(fixture);
  const now = opts.now ?? new Date().toISOString();
  const repo = materialize(fixture, { now });
  const args = ["audit", "--tier", "local-exec"];
  if (run.scenarios) args.push("--scenario", run.scenarios.join(","));
  const env: Record<string, string> = { SA_READINESS_EVAL_SEED: opts.seed ?? "fixture-seed" };
  if (run.registryEnv) {
    args.push("--registry-env", Object.keys(run.registryEnv).join(","));
    Object.assign(env, run.registryEnv);
  }
  if (exp.outcomes) args.push("--outcomes-input", materializePrs(fixture, now, exp.outcomes));
  if (opts.image) args.push("--image", opts.image);
  if (run.runtime) args.push("--runtime", run.runtime);
  if (run.machine === "disposable_vm") {
    args.push("--runtime", "none", "--allow-host");
    env[VM_DETECT_ENV] = "on";
  }
  return { repo, args, env };
}

function fixtureResult(repo: string, r: { code: number; out: string }): FixtureAudit {
  const read = (p: string) => (existsSync(join(repo, p)) ? JSON.parse(readFileSync(join(repo, p), "utf8")) : {});
  const report = read(".agent-readiness/latest/report.json");
  const md = join(repo, ".agent-readiness/latest/report.md");
  return { repo, code: r.code, out: r.out, report, markdown: existsSync(md) ? readFileSync(md, "utf8") : "", roadmap: read(".agent-readiness/roadmap.json"), audit: report.audit ? read(`.agent-readiness/history/audits/${report.audit.id}/audit.json`) : {} };
}

export function auditFixture(fixture: string, run: ExpectedRun, opts: { seed?: string; image?: string; now?: string } = {}): FixtureAudit {
  const { repo, args, env } = fixtureArgs(fixture, run, opts);
  return fixtureResult(repo, readiness(repo, args, env));
}

export async function auditFixtureAsync(fixture: string, run: ExpectedRun, opts: { seed?: string; image?: string; now?: string } = {}): Promise<FixtureAudit> {
  const { repo, args, env } = fixtureArgs(fixture, run, opts);
  return fixtureResult(repo, await readinessAsync(repo, args, env));
}

// Fixtures with an expected.json: conformance fixtures, each also an eval case.
export function fixtureNames(): string[] {
  return readdirSync(FIXTURES).filter((n) => existsSync(join(FIXTURES, n, "repo")) && existsSync(join(FIXTURES, n, "expected.json"))).sort();
}

// Fixtures with a truth.json in the holdout's truth schema (support/holdout/truth.schema.json),
// scored as the holdout is. A guard fixture has only truth until the fix it guards lands.
export function truthFixtureNames(): string[] {
  return readdirSync(FIXTURES).filter((n) => existsSync(join(FIXTURES, n, "repo")) && existsSync(join(FIXTURES, n, "truth.json"))).sort();
}

export function commitAll(repo: string, message: string, daysAgo = 0, now?: string): void {
  const date = at(now ?? process.env.SA_READINESS_NOW ?? new Date().toISOString(), daysAgo);
  gitc(repo, ["add", "-A"], date, "Contributor B", "b@example.com");
  gitc(repo, ["commit", "-q", "-m", message], date, "Contributor B", "b@example.com");
}
