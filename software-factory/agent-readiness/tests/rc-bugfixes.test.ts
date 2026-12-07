import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { diagnose, failingTests, missingRef } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { componentPolicy } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import type { ArchetypeClassification } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { environmentLimit, outputTail } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { checkEmulatedDeps, checkOfflineStubs, detectMigrationCommand } from "../skill/agent-readiness/scripts/lib/service-checks.ts";
import { ciMentionsTests, staticSignals } from "../skill/agent-readiness/scripts/lib/signals.ts";
import type { ContractCommand } from "../skill/agent-readiness/scripts/lib/types.ts";

function makeTempTree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "rc-bugfixes-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

function serviceClassification(overrides: Partial<ArchetypeClassification> = {}): ArchetypeClassification {
  return {
    component: "app",
    path: ".",
    archetype: "service",
    source: "structural",
    exempt: null,
    requiresServiceGates: true,
    signals: ["runtime server dependency (express)"],
    backingStores: [],
    externalApis: [],
    settleBy: null,
    ...overrides,
  };
}

describe("shallow-clone git history diagnosis, TAP output, and offline stubs", () => {
  const testCmd: ContractCommand = {
    id: "test:app",
    kind: "test",
    component: "app",
    cwd: ".",
    command: "npm test",
    source: "package.json",
    reason: "package.json scripts.test",
    tier: "manifest",
    confidence: "declared",
    timeoutSec: 300,
  };
  const containerExec = { where: "container" as const, image: "node:22-bookworm", imageSource: "audit" as const };

  test("missingRef and diagnose recognize missing git commit SHAs and ancestor refs from a 1-commit clone as environment limits", () => {
    const cases = [
      "Command failed: git show abc1234:config.json\nfatal: invalid object name 'abc1234'.\n",
      "fatal: bad object 0123456789abcdef0123456789abcdef01234567\n",
      "fatal: ambiguous argument 'HEAD~1': unknown revision or path not in the working tree.\n",
      "fatal: invalid object name 'HEAD^'.\n",
      "fatal: ambiguous argument 'abcdef1..HEAD': unknown revision or path not in the working tree.\n",
      "fatal: path 'config.json' exists on disk, but not in '0123456789abcdef0123456789abcdef01234567'\n",
    ];
    for (const out of cases) {
      assert.ok(missingRef(out), `expected missingRef to match: ${out}`);
      const d = diagnose(out, false, "test");
      assert.equal(d.cause, "missing_ref", out);
      assert.match(d.detail, /shallow one-commit clone/);
      assert.ok(environmentLimit(containerExec, testCmd, d, []), "environmentLimit blocks missing git history object");
      const attr = attribute({
        result: "fail",
        kind: "test",
        where: "container",
        command: "npm test",
        diagnosis: d,
        summary: d.detail,
        outputTail: out,
        context: { toolchain: { ok: true, what: "node:22" }, pinned: true, tier: "manifest", confidence: "declared" },
      });
      assert.equal(attr?.verdict, "environment", "missing git history object must never attribute as repo fault");
    }
  });

  test("diagnose extracts actual error line from Node TAP block scalar rather than Node stack frame", () => {
    const tap = [
      "TAP version 13",
      "ok 1 - passes quickly",
      "not ok 2 - runs external helper",
      "  ---",
      "  duration_ms: 42.5",
      "  type: 'test'",
      "  location: '/work/tests/helper.test.ts:14:3'",
      "  failureType: 'testCodeFailure'",
      "  error: |-",
      "    Command failed: ./scripts/check.sh --strict",
      "    validation failed on line 12",
      "  code: 'ERR_TEST_FAILURE'",
      "  name: 'Error'",
      "  stack: |-",
      "    checkExecSyncError (node:child_process:916:11)",
      "    execFileSync (node:child_process:988:15)",
      "    TestContext.<anonymous> (/work/tests/helper.test.ts:18:10)",
      "  ...",
      "# tests 2",
      "# pass 1",
      "# fail 1",
    ].join("\n");

    const d = diagnose(tap, false, "test");
    assert.equal(d.cause, "unknown");
    assert.doesNotMatch(d.detail, /checkExecSyncError|node:child_process/);
    assert.match(d.detail, /Command failed: \.\/scripts\/check\.sh --strict/);
  });

  test("failingTests parses Node TAP leaf test names and skips suite wrappers and skipped directives", () => {
    const tap = [
      "TAP version 13",
      "# Subtest: history suite",
      "    ok 1 - reads HEAD",
      "    not ok 2 - compares parent commit",
      "      ---",
      "      type: 'test'",
      "      error: 'boom'",
      "      ...",
      "    not ok 3 - ignored todo # TODO pending",
      "    1..3",
      "not ok 1 - history suite",
      "  ---",
      "  type: 'suite'",
      "  ...",
      "not ok 2 - validates config",
      "  ---",
      "  type: 'test'",
      "  error: 'bad config'",
      "  ...",
      "1..2",
    ].join("\n");

    assert.deepEqual(failingTests(tap), ["compares parent commit", "validates config"]);
  });

  test("outputTail surfaces early TAP failing test names and error block when passing lines fill the last 4 KB", () => {
    const failing = [
      "TAP version 13",
      "not ok 1 - reads historical commit via git show",
      "  ---",
      "  type: 'test'",
      "  error: |-",
      "    Command failed: git show abc1234:schema.json",
      "    fatal: invalid object name 'abc1234'.",
      "  ...",
    ].join("\n");
    const passing = Array.from({ length: 160 }, (_, i) => `ok ${i + 2} - passing unit test number ${i + 2} with extra padding text`).join("\n");
    const full = `${failing}\n${passing}\n# tests 161\n# pass 160\n# fail 1\n`;
    assert.ok(full.length > 5000);

    const kept = outputTail(full);
    assert.match(kept, /Failing tests \(1\): reads historical commit via git show/);
    assert.match(kept, /fatal: invalid object name 'abc1234'/);
    assert.match(kept, /# fail 1/);
  });

  test("checkOfflineStubs does not emit a bogus not_met when tests fail on missing_ref or non-network errors", () => {
    const dir = makeTempTree({ "package.json": JSON.stringify({ dependencies: { express: "4.18.0" } }) });
    const policy = componentPolicy(null, "app");
    try {
      const missingHistoryOut = "not ok 1 - inspects history\n  ---\n  error: |-\n    Command failed: git show abc1234:file.txt\n    fatal: invalid object name 'abc1234'.\n  ...\n";
      const onMissingRef = checkOfflineStubs({
        classification: serviceClassification(),
        policy,
        tree: dir,
        files: ["package.json"],
        networkOff: true,
        offlineTestOutput: missingHistoryOut,
        offlineTestPassed: false,
      });
      assert.equal(onMissingRef.outcome, "blocked", onMissingRef.summary);
      assert.equal(onMissingRef.blockedReason, "missing_ref");

      const onAssertionFail = checkOfflineStubs({
        classification: serviceClassification(),
        policy,
        tree: dir,
        files: ["package.json"],
        networkOff: true,
        offlineTestOutput: "not ok 1 - adds numbers\n  ---\n  error: 'AssertionError: 1 !== 2'\n  ...\n",
        offlineTestPassed: false,
      });
      assert.equal(onAssertionFail.outcome, "undetermined", onAssertionFail.summary);

      const onSkipFailure = checkOfflineStubs({
        classification: serviceClassification(),
        policy,
        tree: dir,
        files: ["package.json"],
        networkOff: true,
        offlineTestOutput: "# tests 4\n# pass 1\n# skipped 3\n",
        offlineTestPassed: true,
        skipFailureReason: "offline tests skipped 75% of tests",
      });
      assert.equal(onSkipFailure.outcome, "not_met");
      assert.match(onSkipFailure.summary, /skipped 75%/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("checkEmulatedDeps returns blocked rather than not_met when tests hit missing_ref", async () => {
    const dir = makeTempTree({ "package.json": JSON.stringify({ dependencies: { express: "4.18.0" } }) });
    const policy = componentPolicy(null, "app");
    try {
      const res = await checkEmulatedDeps({
        classification: serviceClassification(),
        policy,
        tree: dir,
        testFiles: [],
        networkOff: true,
        hasEmulatedDeps: false,
        runOnce: async () => ({
          exitCode: 1,
          timedOut: false,
          durationMs: 25,
          output: "fatal: invalid object name 'abc1234'.\n",
        }),
        resetDeps: () => ({ ok: true }),
      });
      assert.equal(res.outcome, "blocked");
      assert.equal(res.blockedReason, "missing_ref");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("CI config signal ignores JS/TS RegExp .test() calls", () => {
  test("ciMentionsTests rejects .test() RegExp calls and .test. filenames while matching real test runners", () => {
    const negatives = [
      'const isMain = /^main$/.test(ctx.branch);\nexport default { jobs: { build: { run: "pnpm build" } } };\n',
      'const RE = /foo/;\nif (RE.test(name) || pattern?.test(val) || re.test (x)) console.log("ok");\n',
      'const skip = /\.test\.ts$/.test(filePath);\nexport default { jobs: { lint: { run: "pnpm lint" } } };\n',
    ];
    for (const text of negatives) {
      assert.equal(ciMentionsTests(text), false, `expected negative for: ${text}`);
    }

    const positives = [
      "jobs:\n  ci:\n    steps:\n      - run: npm test\n",
      'export default { jobs: { ci: { run: "pnpm test" } } };\n',
      "script:\n  - pytest -q\n",
      "steps:\n  - run: go test ./...\n",
      "steps:\n  - run: cargo test --workspace\n",
      "steps:\n  - run: node --test tests/*.test.ts\n",
      "steps:\n  - run: npx vitest run\n",
      "steps:\n  - run: dotnet test\n",
      "steps:\n  - run: ./mvnw test\n",
    ];
    for (const text of positives) {
      assert.equal(ciMentionsTests(text), true, `expected positive for: ${text}`);
    }
  });

  test("staticSignals reports origin.ci.ts with only RegExp .test() calls as not mentioning tests", () => {
    const dir = makeTempTree({
      "package.json": JSON.stringify({ name: "sample-app", version: "1.0.0", scripts: { build: "tsc" } }),
      "origin.ci.ts": [
        "const RELEASE_BRANCH = /^release\\//;",
        "export default {",
        "  jobs: {",
        '    build: { when: (branch: string) => RELEASE_BRANCH.test(branch), run: "npm run build" },',
        "  },",
        "};",
      ].join("\n"),
    });
    try {
      const rubric = loadRubric("2027-01");
      const profile = buildProfile(dir, dir, rubric);
      const ci = staticSignals(dir, profile, []).find((s) => s.id === "ci")!;
      assert.equal(ci.found, true);
      assert.match(ci.detail, /origin\.ci\.ts, though none of it mentions tests/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("detectMigrationCommand recognizes general migration runner scripts while skipping non-apply scripts", () => {
  test("matches db:<verb>-migrations and canonical apply scripts, excludes generators and rollbacks", () => {
    const dir = makeTempTree({ "package.json": "{}" });
    try {
      assert.equal(detectMigrationCommand(dir, ".", { "db:run-migrations": "node scripts/migrate.mjs" }), "npm run db:run-migrations");
      assert.equal(detectMigrationCommand(dir, ".", { "db:apply-migrations": "node scripts/migrate.mjs" }), "npm run db:apply-migrations");
      assert.equal(detectMigrationCommand(dir, ".", { "db:deploy-migrations": "node scripts/migrate.mjs" }), "npm run db:deploy-migrations");
      assert.equal(detectMigrationCommand(dir, ".", { "migrations:up": "knex migrate:latest" }), "npm run migrations:up");
      assert.equal(detectMigrationCommand(dir, ".", { "drizzle:migrate": "drizzle-kit migrate" }), "npm run drizzle:migrate");
      assert.equal(
        detectMigrationCommand(dir, ".", { "db:migrate:create": "knex migrate:make", "db:migrate": "knex migrate:latest" }),
        "npm run db:migrate",
      );

      assert.equal(detectMigrationCommand(dir, ".", { "db:migrate:create": "knex migrate:make" }), null);
      assert.equal(detectMigrationCommand(dir, ".", { "migrate:rollback": "knex migrate:rollback" }), null);
      assert.equal(detectMigrationCommand(dir, ".", { "migrate:down": "knex migrate:down" }), null);
      assert.equal(detectMigrationCommand(dir, ".", { "migrate:dev": "prisma migrate dev" }), null);
      assert.equal(detectMigrationCommand(dir, ".", { "migrate:status": "prisma migrate status" }), null);
      assert.equal(detectMigrationCommand(dir, ".", { "db:generate-migrations": "drizzle-kit generate" }), null);
      assert.equal(detectMigrationCommand(dir, ".", { "test:migrations": "node --test migrations.test.ts" }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
