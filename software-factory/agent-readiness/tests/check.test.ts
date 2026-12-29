import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  CHECK_SCHEMA,
  collectDiff,
  formatCheckReport,
  missingLocalDepsFix,
  narrowTestCommand,
  parseComposeHostPorts,
  runCheck,
} from "../skill/agent-readiness/scripts/lib/check.ts";
import type { CheckReport } from "../skill/agent-readiness/scripts/lib/check.ts";
import { componentContract, componentInstructions, needsRepoWideExecutor } from "../skill/agent-readiness/scripts/lib/scope.ts";
import { replay } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { loadDraft } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import type { Component, ContractCommand, InstructionItem, Profile } from "../skill/agent-readiness/scripts/lib/types.ts";
import { commitAll, materialize, readiness } from "../support/tools/fixture.ts";

function makeTempGitRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "check-test-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  for (const [rel, content] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true });
    writeFileSync(join(dir, rel), content);
  }
  commitAll(dir, "initial commit");
  return dir;
}

describe("readiness check (unsealed fast mode, D6=A)", { concurrency: 2 }, () => {
  test("strictly unsealed and side-effect-free: never writes .agent-readiness/, roadmap.json, or cli.log and never awards a level", async () => {
    const repo = materialize("healthy-node");
    try {
      assert.equal(existsSync(join(repo, ".agent-readiness")), false);
      const r = readiness(repo, ["check", "--json"]);
      assert.equal(r.code, 0, r.out);
      const parsed = JSON.parse(r.out) as CheckReport;
      assert.equal(parsed.schema, CHECK_SCHEMA);
      assert.equal(parsed.sealed, false);
      assert.equal(parsed.level, null);
      assert.match(parsed.notice, /Unsealed fast check/i);
      assert.match(parsed.notice, /does not award a readiness level/i);
      assert.equal(parsed.ok, true);
      assert.ok(parsed.elapsedMs < 30_000, `expected <30s, got ${parsed.elapsedMs}ms`);
      assert.equal(existsSync(join(repo, ".agent-readiness")), false, "must never create .agent-readiness/");

      // Even when .agent-readiness/ already exists, readiness check must not create cli.log or mutate files inside it.
      mkdirSync(join(repo, ".agent-readiness"), { recursive: true });
      const sentinel = join(repo, ".agent-readiness", "sentinel.txt");
      writeFileSync(sentinel, "unchanged\n");
      const textRun = readiness(repo, ["check"]);
      assert.equal(textRun.code, 0, textRun.out);
      assert.match(textRun.out, /Unsealed fast check/);
      assert.match(textRun.out, /no readiness level awarded/);
      assert.deepEqual(readdirSync(join(repo, ".agent-readiness")), ["sentinel.txt"], "must not write cli.log, work/, latest/, or roadmap.json");
      assert.equal(readFileSync(sentinel, "utf8"), "unchanged\n");

      // B9: flags placed before `check` (e.g. `--repo <dir> check`, `--json check`) must also never write cli.log.
      const cliLog = join(repo, ".agent-readiness", "cli.log");
      writeFileSync(cliLog, '{"existing":1}\n{"existing":2}\n');
      for (const argv of [
        ["--repo", repo, "check"],
        [`--repo=${repo}`, "check"],
        ["--json", "check"],
        ["--repo", repo, "--json", "check", "--layer", "0"],
      ]) {
        const res = readiness(repo, argv);
        assert.equal(res.code, 0, `${argv.join(" ")}: ${res.out}`);
      }
      assert.equal(readFileSync(cliLog, "utf8"), '{"existing":1}\n{"existing":2}\n', "check with leading flags must never append to .agent-readiness/cli.log");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Layer 0 (<10s) flags unpinned toolchain, missing lockfile, blocking secrets, invalid policy.json, and stale instructions with concrete fixes and payoffs", async () => {
    const fakeToken = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const repo = makeTempGitRepo({
      "package.json": JSON.stringify({ name: "demo-app", scripts: { test: "node --test" } }, null, 2),
      "src/app.js": `export const token = "${fakeToken}";\nexport const db = process.env.APP_DATABASE_URL;\n`,
      "AGENTS.md": "# Guide\n\nRun `npm run nonexistent-script` before pushing.\n",
      ".agent-readiness/policy.json": JSON.stringify({ schema: "agent-readiness/policy@1", owner: "" }, null, 2),
    });
    try {
      const report = await runCheck({ repo, layer: "0" });
      assert.equal(report.sealed, false);
      assert.equal(report.level, null);
      assert.equal(report.layer0.ran, true);
      assert.equal(report.layer1.ran, false);
      assert.ok(report.layer0.durationMs < 10_000, `Layer 0 took ${report.layer0.durationMs}ms`);
      assert.equal(report.ok, false);

      const ids = report.findings.map((f) => f.id);
      assert.ok(ids.includes("toolchain.unpinned"), `expected toolchain.unpinned in ${ids.join(", ")}`);
      assert.ok(ids.some((id) => id.startsWith("lockfile.missing:")), `expected lockfile.missing in ${ids.join(", ")}`);
      assert.ok(ids.some((id) => id.startsWith("safety.secret:")), `expected safety.secret in ${ids.join(", ")}`);
      assert.ok(ids.some((id) => id.startsWith("policy.rejected:")), `expected policy.rejected in ${ids.join(", ")}`);
      assert.ok(ids.some((id) => id.startsWith("instructions.stale:")), `expected instructions.stale in ${ids.join(", ")}`);
      assert.ok(ids.includes("signal.env_sample"), `expected signal.env_sample in ${ids.join(", ")}`);

      for (const f of report.findings) {
        assert.ok(f.fix.length > 10, `finding ${f.id} needs concrete fix`);
        assert.ok(f.payoff.length > 10, `finding ${f.id} needs concrete payoff`);
      }

      const rendered = formatCheckReport(report);
      assert.match(rendered, /Actionable fixes/);
      assert.match(rendered, /Fix:/);
      assert.match(rendered, /Payoff:/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Layer 1 runs diff-scoped targeted tests and reports exact diff-scoped untested-line spans via native Node coverage", async () => {
    const repo = makeTempGitRepo({
      ".nvmrc": "22\n",
      "package.json": JSON.stringify(
        {
          name: "cov-demo",
          type: "module",
          scripts: {
            lint: "node -e 'process.exit(0)'",
            test: "node --test test/math.test.js test/other.test.js",
          },
        },
        null,
        2,
      ),
      "package-lock.json": JSON.stringify({ name: "cov-demo", lockfileVersion: 3, packages: {} }, null, 2),
      "src/math.js": [
        "export function score(x) {",
        "  if (x > 10) {",
        "    return x * 2;",
        "  }",
        "  return x;",
        "}",
      ].join("\n") + "\n",
      "src/other.js": "export const ping = () => 'pong';\n",
      "test/math.test.js": [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { score } from "../src/math.js";',
        'test("score small", () => assert.equal(score(3), 3));',
      ].join("\n") + "\n",
      "test/other.test.js": [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { ping } from "../src/other.js";',
        'test("ping", () => assert.equal(ping(), "pong"));',
      ].join("\n") + "\n",
    });
    try {
      // Edit src/math.js to add a new untested branch on lines 5-7 (uncommitted working tree diff).
      writeFileSync(
        join(repo, "src/math.js"),
        [
          "export function score(x) {",
          "  if (x > 10) {",
          "    return x * 2;",
          "  }",
          "  if (x < 0) {",
          "    return -x;",
          "  }",
          "  return x;",
          "}",
        ].join("\n") + "\n",
      );

      const report = await runCheck({ repo, layer: "all" });
      assert.equal(report.ok, true);
      assert.equal(report.layer1.coverageMethod, "native");
      const testRun = report.layer1.commands.find((c) => c.kind === "test");
      assert.ok(testRun, "expected test command run");
      assert.equal(testRun.narrowed, true, `expected narrowed test command, got: ${testRun.command}`);
      assert.match(testRun.command, /test\/math\.test\.js/);
      assert.doesNotMatch(testRun.command, /test\/other\.test\.js/);

      const mathSpan = report.layer1.untestedSpans.find((s) => s.file === "src/math.js");
      assert.ok(mathSpan, `expected untested span for src/math.js, got ${JSON.stringify(report.layer1.untestedSpans)}`);
      assert.ok(mathSpan.lines.includes(6), `expected line 6 (return -x) in untested lines: ${JSON.stringify(mathSpan.lines)}`);
      assert.ok(!mathSpan.lines.includes(5), "branch condition line 5 executes when score(3) runs");
      assert.match(formatCheckReport(report), /Untested changed lines/);
      assert.match(formatCheckReport(report), /src\/math\.js:6/);
      assert.equal(existsSync(join(repo, ".agent-readiness")), false);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Layer 1 falls back to 3-5 diff-scoped planted faults when native coverage is unavailable and restores files byte-for-byte", async () => {
    const repo = makeTempGitRepo({
      ".nvmrc": "22\n",
      "package.json": JSON.stringify(
        {
          name: "fallback-demo",
          type: "module",
          scripts: {
            test: "node run-tests.mjs",
          },
        },
        null,
        2,
      ),
      "package-lock.json": JSON.stringify({ name: "fallback-demo", lockfileVersion: 3, packages: {} }, null, 2),
      "src/calc.js": "export function classify(n) {\n  return n > 0 ? 1 : 0;\n}\n",
      "run-tests.mjs": 'import assert from "node:assert/strict";\nimport { classify } from "./src/calc.js";\nassert.equal(classify(5), 1);\n',
    });
    try {
      const edited = [
        "export function classify(n) {",
        "  if (n > 100) {",
        "    return 2;",
        "  }",
        "  return n > 0 ? 1 : 0;",
        "}",
      ].join("\n") + "\n";
      writeFileSync(join(repo, "src/calc.js"), edited);

      const report = await runCheck({ repo, layer: "1" });
      assert.equal(report.ok, true);
      assert.equal(report.layer1.coverageMethod, "planted-faults");
      const calcSpan = report.layer1.untestedSpans.find((s) => s.file === "src/calc.js");
      assert.ok(calcSpan && calcSpan.lines.length > 0, `expected survived planted-fault line in src/calc.js, got ${JSON.stringify(report.layer1.untestedSpans)}`);
      assert.ok(report.findings.some((f) => f.id.startsWith("coverage.fault:src/calc.js:")));
      assert.equal(readFileSync(join(repo, "src/calc.js"), "utf8"), edited, "mutated file must be restored byte-for-byte");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("collectDiff handles explicit --base, branch commits, untracked files, last commit, and clean single-commit repos gracefully", () => {
    const repo = makeTempGitRepo({ "a.js": "export const a = 1;\n" });
    try {
      // Single-commit clean repo
      const clean = collectDiff(repo);
      assert.equal(clean.mode, "clean");
      assert.deepEqual(clean.changedFiles, []);

      // Untracked file
      writeFileSync(join(repo, "new.js"), "export const x = 1;\nexport const y = 2;\n");
      const withUntracked = collectDiff(repo);
      assert.equal(withUntracked.mode, "worktree");
      assert.deepEqual(withUntracked.changedFiles, ["new.js"]);
      assert.deepEqual([...(withUntracked.addedLines.get("new.js") ?? [])], [1, 2]);

      // Commit on a branch + explicit --base main
      execFileSync("git", ["checkout", "-q", "-b", "feat/demo"], { cwd: repo });
      commitAll(repo, "add new.js");
      const onBranch = collectDiff(repo);
      assert.equal(onBranch.base, "main");
      assert.equal(onBranch.mode, "branch-and-worktree");
      assert.deepEqual(onBranch.changedFiles, ["new.js"]);

      const explicit = collectDiff(repo, "main");
      assert.equal(explicit.mode, "explicit-base");
      assert.equal(explicit.base, "main");
      assert.deepEqual(explicit.changedFiles, ["new.js"]);

      assert.throws(() => collectDiff(repo, "does-not-exist-ref"), /Unknown --base ref/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("narrowTestCommand supports Node, Vitest, Jest, pytest, Go, Cargo, and dotnet", () => {
    const repo = makeTempGitRepo({
      "package.json": JSON.stringify({ name: "multi", scripts: { test: "vitest run" } }),
      "src/auth.ts": "export const ok = true;\n",
      "test/auth.test.ts": 'import { ok } from "../src/auth.ts";\n',
      "py/pkg/calc.py": "def add(a, b): return a + b\n",
      "py/tests/test_calc.py": "from pkg.calc import add\n",
      "go-svc/go.mod": "module example.com/gosvc\ngo 1.22\n",
      "go-svc/pkg/math/math.go": "package math\n",
      "go-svc/pkg/math/math_test.go": "package math\n",
      "rust-ws/Cargo.toml": '[workspace]\nmembers = ["crates/core"]\n',
      "rust-ws/crates/core/Cargo.toml": '[package]\nname = "core-lib"\nversion = "0.1.0"\n',
      "rust-ws/crates/core/src/lib.rs": "pub fn f() -> i32 { 1 }\n",
      "net/Order.cs": "public class Order {}\n",
      "net/OrderTests.cs": "public class OrderTests {}\n",
    });
    try {
      const dummyProfile: Profile = {
        repoType: "monorepo",
        packageManager: "npm",
        manifests: [],
        lockfiles: [],
        ciFiles: [],
        instructionFiles: [],
        toolchain: { pinned: true, files: [], missing: [] },
        environmentJson: null,
        components: [],
        satellites: [],
        historyDays: 90,
        totalChanges: 1,
      };
      const mkComp = (id: string, path: string, language: Component["language"], scripts: Record<string, string> = {}): Component => ({
        id,
        path,
        language,
        manifest: null,
        scripts,
        changes: 1,
        changeShare: 1,
        assessed: true,
      });
      const mkCmd = (component: string, cwd: string, command: string): ContractCommand => ({
        id: `cmd-${component}-test`,
        kind: "test",
        component,
        cwd,
        command,
        source: "test",
        reason: "test",
        timeoutSec: 60,
      });

      const vitestComp = mkComp("web", ".", "ts", { test: "vitest run" });
      dummyProfile.components = [vitestComp];
      const vitest = narrowTestCommand(mkCmd("web", ".", "npm test"), vitestComp, repo, dummyProfile, ["src/auth.ts"]);
      assert.equal(vitest.runner, "vitest");
      assert.equal(vitest.narrowed, true);
      assert.match(vitest.command, /vitest run .*test\/auth\.test\.ts/);

      const jestComp = mkComp("web", ".", "ts", { test: "jest" });
      dummyProfile.components = [jestComp];
      const jest = narrowTestCommand(mkCmd("web", ".", "npm test"), jestComp, repo, dummyProfile, ["src/auth.ts"]);
      assert.equal(jest.runner, "jest");
      assert.equal(jest.narrowed, true);
      assert.match(jest.command, /jest .*test\/auth\.test\.ts/);

      const pyComp = mkComp("py", "py", "py");
      dummyProfile.components = [pyComp];
      const pytest = narrowTestCommand(mkCmd("py", "py", "pytest"), pyComp, repo, dummyProfile, ["py/pkg/calc.py"]);
      assert.equal(pytest.runner, "pytest");
      assert.equal(pytest.narrowed, true);
      assert.match(pytest.command, /pytest .*tests\/test_calc\.py/);

      const goComp = mkComp("go-svc", "go-svc", "go");
      dummyProfile.components = [goComp];
      const goTest = narrowTestCommand(mkCmd("go-svc", "go-svc", "go test ./..."), goComp, repo, dummyProfile, ["go-svc/pkg/math/math.go"]);
      assert.equal(goTest.runner, "go");
      assert.equal(goTest.narrowed, true);
      assert.equal(goTest.command, "go test './pkg/math'");

      const cargoComp = mkComp("rust-ws", "rust-ws", "rust");
      dummyProfile.components = [cargoComp];
      const cargo = narrowTestCommand(mkCmd("rust-ws", "rust-ws", "cargo test --workspace"), cargoComp, repo, dummyProfile, ["rust-ws/crates/core/src/lib.rs"]);
      assert.equal(cargo.runner, "cargo");
      assert.equal(cargo.narrowed, true);
      assert.equal(cargo.command, "cargo test -p 'core-lib'");

      const netComp = mkComp("net", "net", "csharp");
      dummyProfile.components = [netComp];
      const dotnet = narrowTestCommand(mkCmd("net", "net", "dotnet test"), netComp, repo, dummyProfile, ["net/Order.cs"]);
      assert.equal(dotnet.runner, "dotnet");
      assert.equal(dotnet.narrowed, true);
      assert.match(dotnet.command, /dotnet test --filter 'FullyQualifiedName~OrderTests'/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("optional --smoke skips cleanly when no local service is running, and verifies live loopback HTTP probes + contract specs", async () => {
    const repo = makeTempGitRepo({
      ".nvmrc": "22\n",
      "package.json": JSON.stringify({ name: "svc", scripts: { test: "node -e 'process.exit(0)'" } }, null, 2),
      "package-lock.json": JSON.stringify({ name: "svc", lockfileVersion: 3, packages: {} }, null, 2),
      "compose.yml": "services:\n  db:\n    image: postgres:16\n    ports:\n      - \"127.0.0.1:59432:5432\"\n",
      "openapi.json": JSON.stringify({ openapi: "3.1.0", info: { title: "svc", version: "1.0.0" }, paths: {} }, null, 2),
    });
    const server = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
      } else {
        res.writeHead(500);
        res.end("boom");
      }
    });
    try {
      assert.deepEqual(parseComposeHostPorts(readFileSync(join(repo, "compose.yml"), "utf8")), [{ host: "127.0.0.1", port: 59432, service: "db" }]);

      // Closed compose port: skipped clearly without failing.
      const skipped = await runCheck({ repo, layer: "0", smoke: true });
      assert.equal(skipped.smoke.requested, true);
      assert.ok(skipped.smoke.skippedReason && /No running local service detected/.test(skipped.smoke.skippedReason), skipped.smoke.skippedReason ?? "missing");
      assert.equal(skipped.ok, true);

      // Start an ephemeral local loopback HTTP server and point policy.json readinessProbe at it.
      await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
      const port = (server.address() as AddressInfo).port;
      mkdirSync(join(repo, ".agent-readiness"), { recursive: true });
      writeFileSync(
        join(repo, ".agent-readiness/policy.json"),
        JSON.stringify(
          {
            schema: "agent-readiness/policy@1",
            components: {
              svc: {
                archetype: "service",
                readinessProbe: { kind: "http", url: `http://127.0.0.1:${port}/health`, expectedStatus: 200 },
                contractPath: "openapi.json",
              },
            },
          },
          null,
          2,
        ),
      );
      commitAll(repo, "add policy with readinessProbe");

      const liveOk = await runCheck({ repo, layer: "0", smoke: true });
      assert.equal(liveOk.smoke.ran, true);
      assert.equal(liveOk.smoke.skippedReason, null);
      assert.ok(liveOk.smoke.endpoints.some((e) => e.kind === "http" && e.status === "pass"));
      assert.ok(liveOk.smoke.endpoints.some((e) => e.kind === "contract" && e.status === "pass"));
      assert.equal(liveOk.ok, true);

      // Point probe at failing endpoint -> concrete fail finding.
      writeFileSync(
        join(repo, ".agent-readiness/policy.json"),
        JSON.stringify(
          {
            schema: "agent-readiness/policy@1",
            components: {
              svc: {
                archetype: "service",
                readinessProbe: { kind: "http", url: `http://127.0.0.1:${port}/broken`, expectedStatus: 200 },
              },
            },
          },
          null,
          2,
        ),
      );
      commitAll(repo, "point probe at broken endpoint");

      const liveFail = await runCheck({ repo, layer: "0", smoke: true });
      assert.equal(liveFail.ok, false);
      assert.ok(liveFail.findings.some((f) => f.id === "smoke.http:svc" && f.severity === "fail"));
    } finally {
      server.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe("replay --component budget scoping (scope.ts + replay.ts)", () => {
  test("componentContract drops unrelated repo-wide and sibling commands while keeping needed shared installs", () => {
    const mk = (id: string, kind: ContractCommand["kind"], component: string, extra: Partial<ContractCommand> = {}): ContractCommand => ({
      id,
      kind,
      component,
      cwd: component === "*" ? "." : `apps/${component}`,
      command: `run-${id}`,
      source: "readiness",
      reason: "test",
      timeoutSec: 60,
      ...extra,
    });

    const standalone: ContractCommand[] = [
      mk("repo-doc", "doctor", "*"),
      mk("repo-inst", "install", "*"),
      mk("repo-lint", "lint", "*"),
      mk("repo-build", "build", "*"),
      mk("repo-test", "test", "*"),
      mk("api-inst", "install", "api"),
      mk("api-lint", "lint", "api"),
      mk("api-test", "test", "api"),
      mk("web-inst", "install", "web"),
      mk("web-test", "test", "web"),
    ];
    const forApi = componentContract(standalone, "api").map((c) => c.id);
    assert.deepEqual(forApi, ["repo-doc", "repo-build", "api-inst", "api-lint", "api-test"]);
    assert.equal(needsRepoWideExecutor(standalone, "api"), true);

    const selfContained: ContractCommand[] = [
      mk("repo-doc", "doctor", "*"),
      mk("repo-inst", "install", "*"),
      mk("api-doc", "doctor", "api"),
      mk("api-inst", "install", "api"),
      mk("api-test", "test", "api"),
    ];
    assert.deepEqual(
      componentContract(selfContained, "api").map((c) => c.id),
      ["api-doc", "api-inst", "api-test"],
    );
    assert.equal(needsRepoWideExecutor(selfContained, "api"), false);

    // Fallback install still depends on the repo-wide declared install.
    const withFallback: ContractCommand[] = [
      mk("repo-inst", "install", "*"),
      mk("api-inst", "install", "api", { fallbackFor: "repo-inst" }),
      mk("api-test", "test", "api"),
    ];
    assert.deepEqual(
      componentContract(withFallback, "api").map((c) => c.id),
      ["repo-inst", "api-inst", "api-test"],
    );
  });

  test("componentInstructions skips unrelated component instructions and unrelated language commands", () => {
    const profile: Profile = {
      repoType: "monorepo",
      packageManager: "npm",
      manifests: [],
      lockfiles: [],
      ciFiles: [],
      instructionFiles: [],
      toolchain: { pinned: true, files: [], missing: [] },
      environmentJson: null,
      components: [
        { id: "web", path: "apps/web", language: "ts", manifest: "apps/web/package.json", scripts: {}, changes: 1, changeShare: 0.5, assessed: true },
        { id: "api", path: "services/api", language: "py", manifest: "services/api/pyproject.toml", scripts: {}, changes: 1, changeShare: 0.5, assessed: true },
      ],
      satellites: [],
      historyDays: 90,
      totalChanges: 2,
    };
    const mkIns = (id: string, source: string, text: string, cwd?: string): InstructionItem => ({
      id,
      source,
      line: 1,
      kind: "command",
      text,
      category: "replay",
      staticResult: "pass",
      result: "not_run",
      ...(cwd ? { cwd } : {}),
    });
    const items: InstructionItem[] = [
      mkIns("i1", "apps/web/AGENTS.md", "npm test", "apps/web"),
      mkIns("i2", "services/api/AGENTS.md", "pytest", "services/api"),
      mkIns("i3", "AGENTS.md", "cd services/api && pytest"),
      mkIns("i4", "AGENTS.md", "pytest -q"),
      mkIns("i5", "AGENTS.md", "npm run lint"),
      mkIns("i6", "AGENTS.md", "pnpm --filter api test"),
    ];
    assert.deepEqual(
      componentInstructions(items, profile, "web").map((i) => i.id),
      ["i1", "i5"],
    );
  });

  test("replay --component skips unrelated repo-wide commands and sibling component instructions", async () => {
    const repo = makeTempGitRepo({
      ".nvmrc": "22\n",
      "apps/web/package.json": JSON.stringify(
        {
          name: "web",
          version: "1.0.0",
          type: "module",
          scripts: { test: "node --test test/web.test.js" },
        },
        null,
        2,
      ),
      "apps/web/package-lock.json": JSON.stringify(
        { name: "web", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "web", version: "1.0.0" } } },
        null,
        2,
      ),
      "apps/web/test/web.test.js": 'import test from "node:test";\ntest("ok", () => {});\n',
      "apps/api/package.json": JSON.stringify(
        {
          name: "api",
          version: "1.0.0",
          scripts: { test: "node -e 'process.exit(88)'" },
        },
        null,
        2,
      ),
      "apps/api/package-lock.json": JSON.stringify(
        { name: "api", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "api", version: "1.0.0" } } },
        null,
        2,
      ),
      "apps/api/AGENTS.md": "# API\n\n```bash\nnode -e \"process.exit(77)\"\n```\n",
    });
    try {
      assert.equal(readiness(repo, ["init", "--tier", "local-exec"]).code, 0);
      assert.equal(readiness(repo, ["scan"]).code, 0);
      const { audit, local } = loadDraft(repo);
      // Inject slow/failing repo-wide install and test commands to prove `--component web` skips them.
      audit.contract.push(
        {
          id: "cmd-repo-install-slow",
          kind: "install",
          component: "*",
          cwd: ".",
          command: "node -e 'process.exit(98)'",
          source: "test",
          reason: "repo-wide install that should be skipped when web has its own install",
          timeoutSec: 60,
        },
        {
          id: "cmd-repo-test-slow",
          kind: "test",
          component: "*",
          cwd: ".",
          command: "node -e 'process.exit(99)'",
          source: "test",
          reason: "repo-wide test that should be skipped for --component web",
          timeoutSec: 60,
        },
      );

      const logs: string[] = [];
      await replay(audit, repo, local.tree, loadRubric(audit.rubric), {
        component: "web",
        mutants: false,
        instructions: true,
        runtime: "none",
        allowHost: true,
        vm: null,
        budgetComponentMinutes: 5,
        budgetTotalMinutes: 10,
        log: (l) => logs.push(l),
      });

      assert.ok(!audit.evidence.some((e) => e.contractId === "cmd-repo-install-slow"), "repo-wide install must not run when targeted component has its own install");
      assert.ok(!audit.evidence.some((e) => e.contractId === "cmd-repo-test-slow"), "repo-wide test must not run when targeted component has its own test");
      assert.ok(!audit.evidence.some((e) => e.component === "api"), "unrelated sibling component must not run");
      assert.ok(audit.evidence.some((e) => e.component === "web" && e.kind === "test" && e.result === "pass"), `targeted component test must pass: ${logs.join("\n")}`);
      const apiIns = audit.instructions.find((i) => i.source === "apps/api/AGENTS.md");
      assert.ok(apiIns, "sibling instruction stays in audit.instructions");
      assert.equal(apiIns.result, "not_run", "sibling component instruction must not be replayed");
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("Layer 1 Fix: recommends installing dependencies when local binaries are missing (node_modules/ absent), while keeping normal lint/test advice otherwise", async () => {
    const missingBinRepo = makeTempGitRepo({
      ".nvmrc": "22\n",
      "package.json": JSON.stringify(
        {
          name: "missing-deps-app",
          scripts: {
            lint: "nonexistent-local-linter-bin .",
            typecheck: "nonexistent-local-tsc-bin --noEmit",
            test: "nonexistent-local-vitest-bin run",
          },
        },
        null,
        2,
      ),
      "package-lock.json": JSON.stringify({ name: "missing-deps-app", lockfileVersion: 3, packages: {} }, null, 2),
      "src/index.js": "export const value = 1;\n",
    });

    const pnpmMissingRepo = makeTempGitRepo({
      ".nvmrc": "22\n",
      "package.json": JSON.stringify(
        {
          name: "pnpm-missing-deps",
          packageManager: "pnpm@9.0.0",
          scripts: {
            lint: "nonexistent-local-linter-bin .",
            test: "node -e 'process.exit(0)'",
          },
        },
        null,
        2,
      ),
      "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
      "src/index.js": "export const value = 1;\n",
    });

    const normalFailRepo = makeTempGitRepo({
      ".nvmrc": "22\n",
      "package.json": JSON.stringify(
        {
          name: "real-error-app",
          scripts: {
            lint: "node -e 'console.error(\"src/index.js:1:1 error unused variable\"); process.exit(1)'",
            test: "node -e 'console.error(\"AssertionError: expected 1 to equal 2\"); process.exit(1)'",
          },
        },
        null,
        2,
      ),
      "package-lock.json": JSON.stringify({ name: "real-error-app", lockfileVersion: 3, packages: {} }, null, 2),
      "src/index.js": "export const value = 1;\n",
    });

    try {
      const missingReport = await runCheck({ repo: missingBinRepo, layer: "1" });
      assert.equal(missingReport.ok, false);
      const lintFinding = missingReport.findings.find((f) => f.id.startsWith("verify.lint:"));
      const tcFinding = missingReport.findings.find((f) => f.id.startsWith("verify.typecheck:"));
      const testFinding = missingReport.findings.find((f) => f.id.startsWith("verify.test:"));
      assert.ok(lintFinding, "expected lint failure finding");
      assert.ok(tcFinding, "expected typecheck failure finding");
      assert.ok(testFinding, "expected test failure finding");

      for (const f of [lintFinding, tcFinding, testFinding]) {
        assert.match(f.fix, /Install dependencies first \(`node_modules\/` is missing — run `npm ci`\)/);
        assert.doesNotMatch(f.fix, /fix the reported|fix the failing assertions/);
      }
      const rendered = formatCheckReport(missingReport);
      assert.match(rendered, /Fix: Install dependencies first \(`node_modules\/` is missing — run `npm ci`\)/);

      const pnpmReport = await runCheck({ repo: pnpmMissingRepo, layer: "1" });
      const pnpmLint = pnpmReport.findings.find((f) => f.id.startsWith("verify.lint:"));
      assert.ok(pnpmLint, "expected pnpm lint failure finding");
      assert.match(pnpmLint.fix, /Install dependencies first \(`node_modules\/` is missing — run `(?:corepack )?pnpm install --frozen-lockfile`\)/);

      const normalReport = await runCheck({ repo: normalFailRepo, layer: "1" });
      const normalLint = normalReport.findings.find((f) => f.id.startsWith("verify.lint:"));
      const normalTest = normalReport.findings.find((f) => f.id.startsWith("verify.test:"));
      assert.ok(normalLint && normalTest);
      assert.match(normalLint.fix, /fix the reported lint errors/);
      assert.match(normalTest.fix, /fix the failing assertions/);

      const fakeComp = { id: "app", path: ".", language: "ts", packageManager: "pnpm" } as Component;
      const fakeProfile = { packageManager: "pnpm" } as Profile;
      const pnpmInstallCmds: ContractCommand[] = [
        { id: "cmd-install", kind: "install", component: "*", cwd: ".", command: "pnpm install --frozen-lockfile", source: "readiness", reason: "", timeoutSec: 60 },
      ];
      const pnpmExecMissing = missingLocalDepsFix({
        repo: pnpmMissingRepo,
        comp: fakeComp,
        profile: fakeProfile,
        cmdCwd: ".",
        rerunCmd: "pnpm lint",
        diag: { cause: "unknown", detail: 'Command "eslint" not found' },
        exitCode: 1,
        output: 'ERR_PNPM_RECURSIVE_EXEC_FIRST_FAIL Command "eslint" not found',
        installCmds: pnpmInstallCmds,
      });
      assert.ok(pnpmExecMissing && /pnpm install --frozen-lockfile/.test(pnpmExecMissing));

      const dockerMissing = missingLocalDepsFix({
        repo: pnpmMissingRepo,
        comp: fakeComp,
        profile: fakeProfile,
        cmdCwd: ".",
        rerunCmd: "pnpm test",
        diag: { cause: "missing_tool", detail: "Docker daemon is not running on this machine" },
        exitCode: 1,
        output: "Cannot connect to the Docker daemon",
        installCmds: pnpmInstallCmds,
      });
      assert.equal(dockerMissing, null);
    } finally {
      rmSync(missingBinRepo, { recursive: true, force: true });
      rmSync(pnpmMissingRepo, { recursive: true, force: true });
      rmSync(normalFailRepo, { recursive: true, force: true });
    }
  });
});
