import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { replayInstructions } from "../skill/agent-readiness/scripts/lib/instructions.ts";
import { newBudget } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { instructionItems } from "../skill/agent-readiness/scripts/lib/static.ts";
import type { InstructionItem } from "../skill/agent-readiness/scripts/lib/types.ts";
import { makeAudit } from "./helpers.ts";

// Instruction findings the trials count as false (B4 and B5 of the 0.3 backlog sweep: airflow,
// dd-trace-go, sentry-javascript, saleor, spree) and the nested-guide path from the Sand audit, each in
// a small tree with the same shape, beside a control that must still fail.

const rubric = loadRubric();

function repo(files: Record<string, string>): string {
  const dir = join(mkdtempSync(join(tmpdir(), "instruction-precision-")), "repo");
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["-c", "user.name=Contributor A", "-c", "user.email=a@example.com", "-c", "commit.gpgsign=false", "commit", "-qm", "initial"], { cwd: dir });
  return dir;
}

function items(files: Record<string, string>, maxFiles?: number): InstructionItem[] {
  const dir = repo(files);
  return instructionItems(dir, buildProfile(dir, dir, rubric), maxFiles);
}

const failing = (all: InstructionItem[]) => all.filter((i) => i.result === "fail").map((i) => `${i.source}:${i.line} ${i.text}`);
const node = { "package.json": JSON.stringify({ name: "app", version: "1.0.0", scripts: { test: "node --test" } }), "package-lock.json": "{}\n" };

describe("paths that name another repository, a package or a bucket (B4)", () => {
  test("a path in a sentence about a bucket is the bucket's (airflow registry/AGENTS.md)", () => {
    const guide = "# Registry\n\n1. **Build**: the workflow syncs to S3.\n   - **Incremental build**: merges with data from S3.\n     The S3 sync step excludes the entire `api/providers/` subtree for non-target\n     providers to avoid overwriting real data.\n2. The other step writes `api/missing/` locally.\n";
    assert.deepEqual(failing(items({ ...node, "registry/AGENTS.md": guide })), ["registry/AGENTS.md:7 api/missing/"]);
  });

  test("a path in a sentence about the upstream package is the package's (sentry-javascript vendor-otel)", () => {
    const skill = "---\nname: vendor\n---\n\n# Vendor\n\nInclude barrel exports (`enums/index.ts`, etc.) if the upstream has them.\n\nRun `scripts/sync-upstream.sh` after.\n";
    assert.deepEqual(failing(items({ ...node, ".agents/skills/vendor/SKILL.md": skill })), [".agents/skills/vendor/SKILL.md:9 scripts/sync-upstream.sh"]);
  });

  test("a path a skill's references link on another site names that site's file (dd-trace-go otelc skill)", () => {
    const skill = "---\nname: migrate\n---\n\n# Migrate\n\nFrom the sources in `references.md`, learn:\n- otelc: every rule kind, from `docs/rules.md`.\n- ours: every flag, from `docs/flags.md`.\n";
    const refs = "# Sources\n\n- Rule format:\n  [docs/rules.md](https://github.com/example/otelc/blob/main/docs/rules.md)\n";
    assert.deepEqual(failing(items({ ...node, ".claude/skills/migrate/SKILL.md": skill, ".claude/skills/migrate/references.md": refs })), [".claude/skills/migrate/SKILL.md:9 docs/flags.md"]);
  });
});

describe("a nested guide's paths, written from its own folder", () => {
  test("are found under that folder even when the repo-wide list stops at the file cap (sand/AGENTS.md)", () => {
    const filler = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`a${i}.txt`, "x\n"]));
    const guide = "# Sand\n\nThe launcher state lives in `client/launcher/launcher-store.ts`; `client/gone/old-store.ts` was its predecessor.\n";
    const all = items({ ...node, ...filler, "sand/package.json": JSON.stringify({ name: "sand", version: "1.0.0" }), "sand/AGENTS.md": guide, "sand/src/electron-renderer/client/launcher/launcher-store.ts": "export {};\n" }, 10);
    assert.deepEqual(failing(all), ["sand/AGENTS.md:3 client/gone/old-store.ts"]);
  });
});

describe("other instruction findings that aren't wrong (B5)", () => {
  test("a link to this document's own heading by its extensionless name is a link to that section (saleor CONTRIBUTING.md)", () => {
    const guide = "# Contributing\n\n### Tests file structure\n\nOne test per file.\n\n## Testing\n\nSee the [tests file structure](./contributing#tests-file-structure).\n";
    const other = "# Agents\n\nSee the [style](./agents#no-such-section).\n";
    assert.deepEqual(failing(items({ ...node, "CONTRIBUTING.md": guide, "AGENTS.md": other })), ["AGENTS.md:3 ./agents"]);
  });

  test("a command that names an approach in prose isn't a step (saleor filter-benchmark skill)", () => {
    const skill = "---\nname: bench\n---\n\n# Bench\n\nThe `data.sql` + `make explain` approach gives JSON output. Then run `make report`.\n";
    const all = items({ ...node, ".claude/skills/bench/SKILL.md": skill });
    assert.deepEqual(failing(all), [".claude/skills/bench/SKILL.md:7 make report"]);
    assert.equal(all.find((i) => i.text === "make explain")!.rule, "mention");
  });

  test("uv's --project naming the project its --directory holds isn't a missing folder (airflow execution_api/AGENTS.md)", () => {
    const sdk = '[project]\nname = "app-task-sdk"\nversion = "1.0"\n';
    const guide = "# API\n\n```bash\nuv run --group codegen --project app-task-sdk --directory task-sdk -s dev/gen.py\nuv run --project app-other --directory task-sdk -s dev/gen.py\n```\n";
    const all = items({ "pyproject.toml": '[project]\nname = "app"\nversion = "1.0"\n', "uv.lock": "", "task-sdk/pyproject.toml": sdk, "task-sdk/dev/gen.py": "print(1)\n", "core/api/AGENTS.md": guide });
    assert.deepEqual(failing(all), ["core/api/AGENTS.md:5 uv run --project app-other --directory task-sdk -s dev/gen.py"]);
  });

  test("a table cell's `| |` is the cell separator breaking `||`, and a command (from a folder a step makes) isn't checked here (spree)", () => {
    const guide = "# Contributing\n\n`pnpm server:setup` clones the starter into `./server/`.\n\n| What changed | What to run |\n| --- | --- |\n| Gems | the next boot self-heals via `bundle check | | bundle install` |\n\nThe setup link prints again with `bin/rails spree:setup:token` (from `server/`), and `bin/rails missing:task` (from `api/`).\n";
    const all = items({ ...node, "api/README.md": "x\n", ".github/CONTRIBUTING.md": guide });
    assert.equal(all.find((i) => i.text === "bundle check | | bundle install")!.result, "not_run");
    assert.equal(all.find((i) => i.text === "bin/rails spree:setup:token")!.rule, "built-program");
    assert.equal(all.find((i) => i.text === "bin/rails missing:task")!.category, "replay");
  });
});

describe("replayed instructions that fail for a step the replay didn't take (spree)", () => {
  const ex = (output: string): Executor => ({ where: "container", strength: "clean_replay", image: "node:22", imageSource: "audit", root: mkdtempSync(join(tmpdir(), "ex-")), exec: async () => ({ exitCode: 1, output, timedOut: false, durationMs: 1 }), offline: () => true, networkOff: true, close: () => {} });
  async function replayed(text: string, output: string, guide = { made: ["server"], own: new Set(["@spree/core", "@spree/cli"]) }, scripts: Record<string, string> = {}): Promise<InstructionItem> {
    // A rubric from before attribution, so the failure reaches these rules as the trials' did, attributed to the repo.
    const audit = makeAudit({ components: [{ id: "app", share: 1 }], rubric: "2026-11-beta" });
    audit.profile!.components.push({ ...audit.profile!.components[0], id: "dashboard", path: "packages/dashboard", scripts });
    audit.instructions = [{ id: "ins-001", source: "AGENTS.md", line: 3, kind: "command", text, category: "replay", staticResult: "pass", result: "not_run", reason: "waiting for replay", cwd: "." }];
    const e = ex(output);
    await replayInstructions(audit, e, e.root, newBudget(15, 1), [], null, guide);
    return audit.instructions[0];
  }

  test("a script that changes into a folder a guide's step makes", async () => {
    const out = "$ cd server && spree seed\nsh: 1: cd: can't cd to server\n[ELIFECYCLE] Command failed with exit code 2.\n";
    assert.deepEqual([(await replayed("pnpm server:seed", out)).rule, (await replayed("pnpm server:seed", out, { made: [], own: new Set() })).result], ["built-program", "fail"]);
  });

  test("output that names a step to run first", async () => {
    for (const out of ["rake aborted!\nDatabase config not found at spec/dummy/config/database.yml. Run 'rake test_app' first.\n", "server/ missing — run pnpm server:create (or scripts/worktree/setup.sh) first.\n", "spree/api/spec/dummy missing — the e2e suite needs the API test app.\nBuild it once per worktree: cd spree/api && bundle exec rake test_app\n", "Could not load dummy application. Please ensure you have run `bundle exec rake test_app`\n\n0 examples, 0 failures, 1 error occurred outside of examples\n"]) {
      assert.equal((await replayed("pnpm wt:e2e", out)).rule, "needs-step", out);
    }
    assert.equal((await replayed("pnpm test", "not ok 1 - runs the hook first\n")).result, "fail");
  });

  test("one of the repo's own packages not built yet", async () => {
    const node = "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/work/packages/cli/dist/index.js' imported from /work/packages/cli/bin/spree.js\n";
    const vite = "[WebServer] Error: The following dependencies are imported but could not be resolved:\n[WebServer] \n[WebServer]   @spree/core (imported by /work/packages/dashboard/src/lib/x.ts)\n[WebServer] \n[WebServer] Are they installed?\nError: No tests found\n";
    const ts = "src/a.tsx(1,34): error TS2307: Cannot find module '@spree/core' or its corresponding type declarations.\n";
    const rolldown = "error during build:\nError: [vite]: Rolldown failed to resolve import \"@spree/core\" from \"/work/packages/dashboard-core/src/index.ts\".\n";
    for (const out of [node, vite, ts, rolldown]) assert.equal((await replayed("pnpm build", out)).rule, "needs-build", out);
    assert.equal((await replayed("pnpm build", "Error: Cannot find module 'left-pad'\n")).result, "fail");
  });

  test("a pnpm exec of a binary the packages run in their scripts, not the root", async () => {
    const out = "[ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL] Command \"tsc\" not found\n";
    assert.equal((await replayed("pnpm exec tsc -b", out, undefined, { typecheck: "tsc -b" })).rule, "per-package");
    assert.equal((await replayed("pnpm exec tsc -b", out)).result, "fail");
  });

  test("a script's own words for a tool the machine lacks", () => {
    assert.deepEqual(diagnose("$ scripts/worktree/dev-dashboard.sh\nportless not found — install with: npm install -g portless (Node >= 24)\n", false, "instruction", 1), { cause: "missing_tool", detail: "portless is not installed" });
  });
});
