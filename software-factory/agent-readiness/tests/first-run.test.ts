import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { PNPM_STORE, startArgs } from "../skill/agent-readiness/scripts/lib/container.ts";
import { scrubbedEnv } from "../skill/agent-readiness/scripts/lib/run.ts";
import { computeOutcomes, fetchPrs } from "../skill/agent-readiness/scripts/lib/outcomes.ts";
import { isShallow, lastChanged, workspaceDirs } from "../skill/agent-readiness/scripts/lib/util.ts";
import { codeSeed, exportTree, faultKey } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { chooseSites } from "../skill/agent-readiness/scripts/lib/mutate.ts";
import type { Component } from "../skill/agent-readiness/scripts/lib/types.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { makeAudit } from "./helpers.ts";
import { SKILL, commitAll, materialize, readiness } from "../support/tools/fixture.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "first-run-"));
const sh = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "protocol.file.allow=always", ...args], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function repoWith(files: Record<string, string>): string {
  const dir = tmp();
  sh(dir, "init", "-q");
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), text);
  }
  commitAll(dir, "init");
  return dir;
}

const head = (repo: string) => sh(repo, "rev-parse", "HEAD").trim();

function fakeGh(script: string): { restore: () => void } {
  const bin = tmp();
  writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash\n${script}\nexit 1\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const old = process.env.PATH;
  process.env.PATH = `${bin}:${old}`;
  return { restore: () => (process.env.PATH = old) };
}

const page = (nodes: unknown[], next: string | null = null, total = nodes.length) => ({ totalCount: total, pageInfo: { hasNextPage: next !== null, endCursor: next }, nodes });
const gqlPr = (n: number, extra: Record<string, unknown> = {}) => ({
  number: n,
  headRefName: `cursor/pr-${n}`,
  createdAt: "2026-11-10T00:00:00Z",
  mergedAt: null,
  state: "OPEN",
  author: { __typename: "User", login: "dev" },
  labels: { nodes: [] },
  changesRequested: { totalCount: 0 },
  files: page([{ path: "api/a.js" }]),
  commits: page([{ commit: { oid: `sha${n}`, message: "x" } }]),
  ...extra,
});

describe("first run", { concurrency: 4 }, () => {
  test("the copied skill runs in a repo whose package.json says \"type\": \"commonjs\"", () => {
    const repo = materialize("healthy-node");
    const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
    writeFileSync(join(repo, "package.json"), JSON.stringify({ ...pkg, type: "commonjs" }, null, 2));
    commitAll(repo, "commonjs");
    const skill = join(repo, ".cursor", "skills", "agent-readiness");
    cpSync(SKILL, skill, { recursive: true });
    const r = readiness(repo, ["init", "--tier", "read-only"], {}, join(skill, "scripts", "readiness.ts"));
    assert.equal(r.code, 0, r.out);
    assert.doesNotMatch(r.out, /Cannot use import statement/);
  });

  test("a closed output pipe ends the CLI quietly instead of crashing on EPIPE", () => {
    const repo = materialize("healthy-node");
    assert.equal(readiness(repo, ["init", "--tier", "read-only"]).code, 0);
    assert.equal(readiness(repo, ["scan"]).code, 0);
    const cli = join(SKILL, "scripts", "readiness.ts");
    const r = spawnSync("bash", ["-o", "pipefail", "-c", `node --experimental-strip-types --no-warnings '${cli}' status --json | true`], { cwd: repo, encoding: "utf8" });
    assert.doesNotMatch(r.stderr, /EPIPE|Unhandled|at /);
    assert.equal(r.status, 0, r.stderr);
  });

  test("scan --strict passes once a committed waiver covers each wrong instruction, and ignores an uncommitted one", () => {
    const repo = materialize("stale-setup-docs");
    assert.equal(readiness(repo, ["init", "--tier", "read-only"]).code, 0);
    const before = readiness(repo, ["scan", "--strict"]);
    assert.equal(before.code, 1, before.out);
    const wrong = [...before.out.matchAll(/wrong instruction (\S+:\d+) /g)].map((m) => m[1]);
    assert.ok(wrong.length > 0, before.out);
    const file = join(repo, ".agent-readiness", "waivers.json");
    const waivers = { schema: "agent-readiness/waivers@1", waivers: wrong.map((match, i) => ({ id: `w${i + 1}`, check: "context.instructions_verified", match, reason: "reviewed: documented for the package's users", by: "Contributor A" })) };
    writeFileSync(file, JSON.stringify(waivers, null, 2));
    assert.equal(readiness(repo, ["init", "--tier", "read-only", "--force"]).code, 0);
    const uncommitted = readiness(repo, ["scan", "--strict"]);
    assert.equal(uncommitted.code, 1, "a waiver outside the audited commit doesn't count");
    assert.match(uncommitted.out, /isn't in the audited commit/);
    sh(repo, "add", "-f", file);
    commitAll(repo, "waive reviewed findings");
    assert.equal(readiness(repo, ["init", "--tier", "read-only", "--force"]).code, 0);
    const after = readiness(repo, ["scan", "--strict"]);
    assert.equal(after.code, 0, after.out);
    assert.match(after.out, /0 wrong/);
  });

  test("pnpm's store stays out of the work tree for pnpm 11, which reads only pnpm_config_*, as well as older pnpm", () => {
    const args = startArgs("c", "node:22", "/h", null, {});
    for (const name of ["npm_config_store_dir", "pnpm_config_store_dir"]) assert.ok(args.includes(`${name}=${PNPM_STORE}`), name);
    const env = scrubbedEnv({});
    assert.equal(env.pnpm_config_store_dir, env.npm_config_store_dir);
    assert.ok(env.pnpm_config_store_dir.startsWith(env.HOME));
  });

  test("--help documents --force on audit and --allow-host", () => {
    const top = readiness(tmp(), ["help"]);
    assert.equal(top.code, 0, top.out);
    assert.match(top.out, /\baudit\b/);
    assert.match(top.out, /\ballow-host\b/);
    const auditHelp = readiness(tmp(), ["audit", "--help"]);
    assert.equal(auditHelp.code, 0, auditHelp.out);
    assert.match(auditHelp.out, /--force/);
    assert.match(auditHelp.out, /--allow-host/);
  });
});

describe("audit tree", { concurrency: 4 }, () => {
  test("preserves source git history, relative symlinks and export-ignored files cleanly", () => {
    const repo = repoWith({ "package.json": "{}", "tests/fixtures/pm/index.js": "x\n", ".gitattributes": "tests/** export-ignore\n" });
    const first = head(repo);
    symlinkSync("pm", join(repo, "tests/fixtures/pmlink"));
    commitAll(repo, "symlink");
    const dest = join(tmp(), "tree");
    const info = exportTree(repo, head(repo), dest);
    assert.equal(info.git, true);
    assert.equal(sh(dest, "rev-parse", "HEAD").trim(), head(repo));
    assert.equal(isShallow(dest), false);
    assert.equal(sh(dest, "show", `${first}:package.json`).trim(), "{}");
    assert.equal(sh(dest, "status", "--porcelain"), "");
    assert.equal(readlinkSync(join(dest, "tests/fixtures/pmlink")), "pm");
    assert.ok(existsSync(join(dest, "tests/fixtures/pm/index.js")), "export-ignore doesn't drop files from the audit tree");
  });

  test("never runs the repo's hooks or the user's", () => {
    const repo = repoWith({ "a.txt": "a\n" });
    const marker = join(tmp(), "ran");
    const hooks = tmp();
    writeFileSync(join(hooks, "post-checkout"), `#!/bin/sh\ntouch '${marker}'\n`);
    chmodSync(join(hooks, "post-checkout"), 0o755);
    sh(repo, "config", "core.hooksPath", hooks);
    exportTree(repo, head(repo), join(tmp(), "tree"));
    assert.equal(existsSync(marker), false);
  });

  test("copies a submodule from the host's checkout and names one the host doesn't have", () => {
    const lib = repoWith({ "lib.js": "module.exports = 1;\n" });
    const repo = repoWith({ "package.json": "{}" });
    sh(repo, "submodule", "add", "-q", lib, "vendor/lib");
    sh(repo, "submodule", "add", "-q", lib, "vendor/other");
    commitAll(repo, "submodules");
    execFileSync("rm", ["-rf", join(repo, "vendor/other"), join(repo, ".git/modules/vendor/other")]);
    mkdirSync(join(repo, "vendor/other"));
    const dest = join(tmp(), "tree");
    const info = exportTree(repo, head(repo), dest);
    assert.equal(readFileSync(join(dest, "vendor/lib/lib.js"), "utf8"), "module.exports = 1;\n");
    assert.deepEqual(info.submodulesMissing, ["vendor/other"]);
  });

  test("init records a shallow clone and says what that does to change shares", () => {
    const src = materialize("healthy-node");
    writeFileSync(join(src, "NOTES.md"), "notes\n");
    commitAll(src, "second", 1);
    const repo = join(tmp(), "shallow");
    execFileSync("git", ["clone", "-q", "--depth", "1", `file://${src}`, repo]);
    const r = readiness(repo, ["init", "--tier", "read-only"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /This clone is shallow/);
    const id = readFileSync(join(repo, ".agent-readiness/work/CURRENT"), "utf8").trim();
    assert.equal(JSON.parse(readFileSync(join(repo, ".agent-readiness/work", id, "audit.json"), "utf8")).repo.shallow, true);
  });
});

describe("git helpers", () => {
  test("lastChanged dates every file from one walk", () => {
    const repo = repoWith({ "a.js": "1\n", "b.js": "1\n" });
    writeFileSync(join(repo, "a.js"), "2\n");
    commitAll(repo, "touch a", 0);
    const dates = lastChanged(repo, ["a.js", "b.js", "missing.js"]);
    assert.deepEqual([...dates.keys()].sort(), ["a.js", "b.js"]);
    assert.ok(dates.get("a.js")! >= dates.get("b.js")!);
  });

  test("the code seed holds while the code does, and a component's faults move only with its own files", () => {
    const body = (k: number) => `export function f(a, b) {\n${Array.from({ length: 12 }, (_, i) => `  if (a > ${i + k}) return b + 1;`).join("\n")}\n  return a < b;\n}\n`;
    const repo = repoWith({ "api/a.js": body(0), "api/a.test.js": 'import { f } from "./a.js";\n', "web/b.js": body(0), "web/b.test.js": 'import { f } from "./b.js";\n' });
    const c1 = head(repo);
    const key = process.env.SA_READINESS_SEAL_KEY;
    delete process.env.SA_READINESS_SEAL_KEY;
    try {
      assert.equal(codeSeed(repo, c1), "", "unpinned and unkeyed, the faults come from the code alone");
      process.env.SA_READINESS_SEAL_KEY = "ci-key";
      assert.equal(codeSeed(repo, c1), codeSeed(repo, c1));
      assert.notEqual(codeSeed(repo, c1), "");
    } finally {
      if (key === undefined) delete process.env.SA_READINESS_SEAL_KEY;
      else process.env.SA_READINESS_SEAL_KEY = key;
    }
    assert.notEqual(codeSeed(repo, c1, "pin-a"), codeSeed(repo, c1, "pin-b"));
    writeFileSync(join(repo, "web/b.js"), "2\n");
    commitAll(repo, "web");
    const c2 = head(repo);
    assert.notEqual(codeSeed(repo, c2, "pin-a"), codeSeed(repo, c1, "pin-a"), "the recorded seed is the commit's");
    assert.equal(faultKey("pin-a"), faultKey("pin-a"));
    assert.notEqual(faultKey("pin-a"), faultKey("pin-b"));
    const comp = (path: string): Component => ({ id: path, path, language: "js", manifest: `${path}/package.json`, scripts: {}, changes: 0, changeShare: 0, assessed: true });
    const pick = (path: string, commit: string) => {
      sh(repo, "checkout", "-q", commit);
      return chooseSites(repo, repo, comp(path), faultKey("pin-a"), 5, commit).map((x) => `${x.line}:${x.operator}`).join();
    };
    assert.equal(pick("api", c1), pick("api", c2), "a commit to web leaves api's faults where they were");
    writeFileSync(join(repo, "web/b.js"), body(3));
    commitAll(repo, "web again");
    const c3 = head(repo);
    assert.notEqual(pick("web", c1), pick("web", c3), "web's own change moves its faults");
  });

  test("released rubrics keep a fresh seed for every audit, and 2026-11-beta seeds from the code", () => {
    for (const v of ["2026-10-alpha", "2026-11-alpha"]) assert.notEqual(loadRubric(v).mutation.seedFrom, "code", v);
    assert.equal(loadRubric("2026-11-beta").mutation.seedFrom, "code");
  });
});

describe("workspace globs", () => {
  const tree = () => {
    const dir = tmp();
    for (const d of ["packages/a", "packages/b", "packages/nested/c", "packages/legacy", "apps/web", "apps/web/e2e", "tools/x", "node_modules/y"]) {
      mkdirSync(join(dir, d), { recursive: true });
      writeFileSync(join(dir, d, "package.json"), "{}");
    }
    mkdirSync(join(dir, "packages/empty"), { recursive: true });
    return dir;
  };
  const hasPkg = (dir: string) => (d: string) => existsSync(join(dir, d, "package.json"));

  test("* is one level, ** is any depth, and ! excludes wherever it sits in the list", () => {
    const dir = tree();
    assert.deepEqual(workspaceDirs(dir, ["packages/*"], hasPkg(dir)), ["packages/a", "packages/b", "packages/legacy"]);
    assert.deepEqual(workspaceDirs(dir, ["!packages/legacy", "packages/**"], hasPkg(dir)), ["packages/a", "packages/b", "packages/nested/c"]);
    assert.deepEqual(workspaceDirs(dir, ["**/web", "apps/web/**", "!**/e2e"], hasPkg(dir)), ["apps/web"]);
    assert.deepEqual(workspaceDirs(dir, ["{apps,tools}/*", "./packages/a/"], hasPkg(dir)), ["apps/web", "packages/a", "tools/x"]);
  });

  test("never reaches into node_modules", () => {
    const dir = tree();
    assert.ok(!workspaceDirs(dir, ["**"], hasPkg(dir)).some((d) => d.startsWith("node_modules")));
  });
});

describe("GitHub paging", () => {
  test("pages the PR search, a PR's files past 100 and every check-run page, without one huge query", async () => {
    const dir = tmp();
    const write = (name: string, value: unknown) => writeFileSync(join(dir, name), JSON.stringify({ data: value }));
    write("search1.json", { search: { issueCount: 3, pageInfo: { hasNextPage: true, endCursor: "c1" }, nodes: [gqlPr(1, { files: page([{ path: "api/a.js" }], "f1", 2) }), gqlPr(2, { author: { __typename: "Bot", login: "cursor" } })] } });
    write("search2.json", { search: { issueCount: 3, pageInfo: { hasNextPage: false, endCursor: null }, nodes: [gqlPr(3, { files: page([{ path: "web/b.js" }], null, 5000) })] } });
    write("files.json", { repository: { pullRequest: { files: page([{ path: "web/c.js" }], null, 2) } } });
    const log = join(dir, "calls.log");
    const gh = fakeGh(`echo "$*" >> '${log}'
if [ "$2" = "graphql" ]; then
  case "$*" in
    *"files(first: 100, after"*) cat '${dir}/files.json'; exit 0;;
    *"after=c1"*) cat '${dir}/search2.json'; exit 0;;
    *) cat '${dir}/search1.json'; exit 0;;
  esac
fi
if [ "$2" = "--paginate" ]; then echo 'completed success'; exit 0; fi`);
    try {
      const { prs, truncated } = await fetchPrs("example-org/example", 30);
      assert.equal(truncated, false);
      assert.deepEqual(prs.map((p) => p.number), [1, 2, 3]);
      assert.deepEqual(prs[0].files, ["api/a.js", "web/c.js"]);
      assert.equal(prs[1].author, "app/cursor");
      assert.equal(prs[2].filesIncomplete, true);
      assert.ok(prs.every((p) => p.firstCheck === "success"));
      const calls = readFileSync(log, "utf8");
      assert.doesNotMatch(calls, /pr list/);
      assert.match(calls, /n=25/);
      const comps = makeAudit({ components: [{ id: "api", share: 0.5 }, { id: "web", share: 0.5 }] }).profile!.components.map((c) => ({ ...c, path: c.id }));
      const o = computeOutcomes(prs.map((p) => ({ ...p, createdAt: new Date().toISOString() })), comps, loadRubric("2026-11-alpha"), { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] }, 30, "gh");
      assert.equal(o.filesIncomplete, 1);
      assert.equal(o.byComponent.web.opened, 1);
    } finally {
      gh.restore();
    }
  });

  test("truncated when the search holds more PRs than were read", async () => {
    const dir = tmp();
    writeFileSync(join(dir, "s.json"), JSON.stringify({ data: { search: { issueCount: 4000, pageInfo: { hasNextPage: true, endCursor: "c" }, nodes: [gqlPr(1), gqlPr(2)] } } }));
    const gh = fakeGh(`if [ "$2" = "graphql" ]; then cat '${dir}/s.json'; exit 0; fi
if [ "$2" = "--paginate" ]; then exit 0; fi`);
    try {
      const r = await fetchPrs("example-org/example", 30, 2);
      assert.equal(r.prs.length, 2);
      assert.equal(r.truncated, true);
      assert.equal(r.prs[0].firstCheck, null, "no check runs proves nothing");
    } finally {
      gh.restore();
    }
  });

  test("audit seals without outcomes when GitHub fails, so no draft is left open", () => {
    const repo = materialize("healthy-node");
    const bin = tmp();
    writeFileSync(join(bin, "gh"), `#!/usr/bin/env bash
if [ "$1" = "auth" ]; then exit 0; fi
echo "GraphQL: requesting up to 1,000,000 possible nodes which exceeds the maximum limit of 500,000." >&2
exit 1
`);
    chmodSync(join(bin, "gh"), 0o755);
    const r = readiness(repo, ["audit", "--tier", "external-systems", "--runtime", "none", "--no-mutants", "--no-instructions", "--repo-slug", "example-org/example"], { PATH: `${bin}:${process.env.PATH}` });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /outcomes weren't measured: .*500,000/);
    assert.equal(readFileSync(join(repo, ".agent-readiness/work/CURRENT"), "utf8").trim(), "");
    const report = JSON.parse(readFileSync(join(repo, ".agent-readiness/latest/report.json"), "utf8"));
    assert.ok(report.audit);
  });
});
