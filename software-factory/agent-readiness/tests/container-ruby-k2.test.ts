import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { detectRuntime } from "../skill/agent-readiness/scripts/lib/container.ts";
import { discoverContract } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { isRunnableCiCommand } from "../skill/agent-readiness/scripts/lib/languages/ci-helpers.ts";
import { rubyTestCounts } from "../skill/agent-readiness/scripts/lib/languages/ruby.ts";
import { componentLevel, statesOf } from "../skill/agent-readiness/scripts/lib/levels.ts";
import { ciCommands } from "../skill/agent-readiness/scripts/lib/plan/ci.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { RUBY_CONTAINER_DEFERRED, evidenceFromPhase, newBudget, orderPhaseResults, replay, runContract } from "../skill/agent-readiness/scripts/lib/replay.ts";
import type { Executor } from "../skill/agent-readiness/scripts/lib/replay.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { componentStates } from "../skill/agent-readiness/scripts/lib/score.ts";
import type { Audit, Evidence } from "../skill/agent-readiness/scripts/lib/types.ts";
import { judge } from "../skill/agent-readiness/scripts/lib/verdict.ts";
import { makeAudit } from "./helpers.ts";

const rubric = loadRubric(latestRubricVersion());

function makeTempRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "container-ruby-k2-"));
  for (const [rel, text] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return dir;
}

function makeGitRepo(files: Record<string, string>): { dir: string; commit: string } {
  const dir = makeTempRepo(files);
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test User", "-c", "user.email=test@example.com", ...args], {
      cwd: dir,
      encoding: "utf8",
    }).trim();
  git("init", "-q", "-b", "main");
  git("add", ".");
  git("commit", "-q", "-m", "initial commit");
  const commit = git("rev-parse", "HEAD");
  return { dir, commit };
}

function makeAuditShell(dir: string, commit = "0000000000000000000000000000000000000000"): Audit {
  const profile = buildProfile(dir, dir, rubric);
  const contract = discoverContract(profile, dir, rubric, []);
  const audit = makeAudit({ components: [] });
  return Object.assign(audit, {
    id: `aud-ruby-k2-${Date.now()}`,
    repo: { name: "synthetic-ruby-mono", commit, dirtyTree: false },
    profile,
    contract,
    evidence: [],
    instructions: [],
    safety: [],
    mutants: [],
    environment: {
      containerRuntime: "docker",
      image: "ruby:3.4-bookworm",
      registryEnv: [],
      inheritEnv: false,
    },
  });
}

function mockContainerExecutor(
  root: string,
  handler: (command: string, cwd: string) => { exitCode: number; output: string; timedOut?: boolean },
): Executor {
  const ex: Executor = {
    where: "container",
    strength: "clean_replay",
    image: "ruby:3.4-bookworm",
    imageSource: "audit",
    root,
    networkOff: false,
    offline: () => {
      ex.networkOff = true;
      return true;
    },
    online: () => {
      ex.networkOff = false;
      return true;
    },
    exec: async (command, cwd) => {
      const res = handler(command, cwd);
      return {
        exitCode: res.exitCode,
        timedOut: res.timedOut ?? false,
        durationMs: 25,
        output: res.output,
      };
    },
    close: () => {},
  };
  return ex;
}

const GEMFILE_LOCK = [
  "GEM",
  "  remote: https://rubygems.org/",
  "  specs:",
  "    minitest (5.25.4)",
  "    rake (13.2.1)",
  "",
  "PLATFORMS",
  "  aarch64-linux",
  "  ruby",
  "  x86_64-linux",
  "",
  "DEPENDENCIES",
  "  minitest (= 5.25.4)",
  "  rake (= 13.2.1)",
  "",
  "BUNDLED WITH",
  "   2.6.9",
  "",
].join("\n");

const RSPEC_LOCK = [
  "GEM",
  "  remote: https://rubygems.org/",
  "  specs:",
  "    rake (13.2.1)",
  "    rspec-core (3.13.0)",
  "",
].join("\n");

describe("Container-mode Ruby K2: rubyTestCounts output parsing", () => {
  test("parses RSpec summaries with ANSI CSI, carriage returns, indentation, errors outside examples, and multi-suite runs", () => {
    assert.deepEqual(rubyTestCounts("1 example, 1 failure\n"), { passed: 0, failed: 1, total: 1 });
    assert.deepEqual(
      rubyTestCounts("0 examples, 0 failures, 2 errors occurred outside of examples\n"),
      { passed: 0, failed: 2, total: 2 },
    );
    assert.deepEqual(
      rubyTestCounts("5 examples, 0 failures, 5 pending\n"),
      { passed: 0, failed: 0, total: 5 },
    );
    assert.deepEqual(rubyTestCounts("No examples found.\n"), { passed: 0, failed: 0, total: 0 });
    assert.deepEqual(
      rubyTestCounts("...\r\x1b[K  3 examples, 1 failure\n"),
      { passed: 2, failed: 1, total: 3 },
      "carriage return, CSI erase-line, and leading spaces must not hide RSpec failures",
    );
    assert.deepEqual(
      rubyTestCounts("4 examples, 2 failures\n6 examples, 0 failures\n"),
      { passed: 8, failed: 2, total: 10 },
      "earlier failing suite must be summed with later passing suite",
    );
    assert.deepEqual(
      rubyTestCounts("An error occurred while loading ./spec/broken_spec.rb.\nLoadError: cannot load such file\n"),
      { passed: 0, failed: 1, total: 1 },
      "fatal RSpec load abort with no summary must count as a failure",
    );
    assert.deepEqual(
      rubyTestCounts("rake aborted!\nSyntaxError: unexpected end\n"),
      { passed: 0, failed: 1, total: 1 },
      "rake aborted! with no summary must count as a failure",
    );
  });

  test("parses Minitest / rails test / Test::Unit singular, no-skips, omissions, 0-run errors, and multi-suite runs", () => {
    assert.deepEqual(
      rubyTestCounts("1 run, 1 assertion, 1 failure, 0 errors, 0 skips\n"),
      { passed: 0, failed: 1, total: 1 },
      "singular Minitest summary must be parsed",
    );
    assert.deepEqual(
      rubyTestCounts("5 tests, 9 assertions, 1 failures, 0 errors\n"),
      { passed: 4, failed: 1, total: 5 },
      "Test::Unit summary without skips/pendings must be parsed",
    );
    assert.deepEqual(
      rubyTestCounts("5 tests, 0 assertions, 0 failures, 0 errors, 0 pendings, 5 omissions, 0 notifications\n"),
      { passed: 0, failed: 0, total: 5 },
      "all-omitted test-unit run must report 0 passed, not 5 passed",
    );
    assert.deepEqual(
      rubyTestCounts("0 runs, 0 assertions, 0 failures, 1 errors, 0 skips\n"),
      { passed: 0, failed: 1, total: 1 },
      "0 runs with 1 error must report total >= 1 and passed = 0 (never negative)",
    );
    assert.deepEqual(
      rubyTestCounts("  2 runs, 4 assertions, 0 failures, 1 errors, 0 skips\n10 runs, 20 assertions, 0 failures, 0 errors, 0 skips\n"),
      { passed: 11, failed: 1, total: 12 },
      "indented failing suite before passing suite must preserve the failure",
    );
  });

  test("parses Cucumber scenario summaries including failures, zero scenarios, and all-pending", () => {
    assert.deepEqual(
      rubyTestCounts("3 scenarios (1 failed, 2 passed)\n9 steps (1 failed, 8 passed)\n"),
      { passed: 2, failed: 1, total: 3 },
    );
    assert.deepEqual(rubyTestCounts("0 scenarios\n0 steps\n"), { passed: 0, failed: 0, total: 0 });
    assert.deepEqual(
      rubyTestCounts("2 scenarios (2 pending)\n4 steps (4 skipped)\n"),
      { passed: 0, failed: 0, total: 2 },
    );
  });
});

describe("Container-mode Ruby K2: CI extraction, filtering, and 2-component command planning", () => {
  test("preserves cwd across multi-line run blocks, strips literal subshells without leaking cwd, and handles defaults.run with shell before working-directory", () => {
    const dir = makeTempRepo({
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test-multiline:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: |",
        "          cd alpha",
        "          bundle exec rspec",
        "      - run: |",
        "          (cd beta && bundle exec rake test)",
        "          bundle exec rubocop",
        "      - run: |",
        '          cd "$DYNAMIC_DIR"',
        "          bundle exec rspec",
        "  test-defaults:",
        "    runs-on: ubuntu-latest",
        "    defaults:",
        "      run:",
        "        shell: bash",
        "        working-directory: gamma",
        "    steps:",
        "      - run: bundle exec rspec",
      ].join("\n"),
    });
    try {
      const cmds = ciCommands(dir, [".github/workflows/ci.yml"]);
      assert.ok(
        cmds.some((c) => c.cwd === "alpha" && c.command === "bundle exec rspec"),
        `multi-line cd alpha must propagate to bundle exec rspec; got ${JSON.stringify(cmds)}`,
      );
      assert.ok(
        cmds.some((c) => c.cwd === "beta" && c.command === "bundle exec rake test"),
        `literal subshell (cd beta && ...) must recover command cleanly; got ${JSON.stringify(cmds)}`,
      );
      assert.ok(
        cmds.some((c) => c.cwd === "." && c.command === "bundle exec rubocop"),
        "subshell cd beta must not leak to the next line",
      );
      assert.ok(
        !cmds.some((c) => c.cwd === "." && c.command === "bundle exec rspec"),
        "dynamic cd \"$DYNAMIC_DIR\" must not misattribute following line to repo root",
      );
      assert.ok(
        cmds.some((c) => c.cwd === "gamma" && c.command === "bundle exec rspec"),
        "defaults.run.working-directory after shell: bash must be read",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects exit-code-masking backgrounding and non-test / dry-run / dummy setup Ruby CI commands", () => {
    assert.equal(isRunnableCiCommand("bundle exec rspec &"), false);
    assert.equal(isRunnableCiCommand("bundle exec rspec || true"), false);
    assert.equal(isRunnableCiCommand("bundle exec rspec 2>&1"), true);

    const dir = makeTempRepo({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "Gemfile.lock": RSPEC_LOCK,
      "spec/app_spec.rb": "RSpec.describe('x') {}\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bundle exec rake -T",
        "      - run: bundle exec rake --dry-run",
        "      - run: bundle exec rspec --dry-run",
        "      - run: bundle exec rspec --version",
        "      - run: bundle exec rake test:dummy",
        "      - run: bundle exec ruby -c spec/app_spec.rb",
        "      - run: bundle exec rspec &",
        "      - run: bundle exec rspec",
      ].join("\n"),
    });
    try {
      const profile = buildProfile(dir, dir, rubric);
      const contract = discoverContract(profile, dir, rubric, []);
      const tests = contract.filter((c) => c.kind === "test");
      assert.deepEqual(
        tests.map((t) => t.command),
        ["bundle exec rspec"],
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("discovers full suite over earlier narrow subset, emits sibling hermetic suites with unique IDs, and keeps K1 safety", () => {
    const dir = makeTempRepo({
      "alpha/Gemfile": 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "alpha/Gemfile.lock": RSPEC_LOCK,
      "alpha/lib/calc.rb": "module Calc; def self.add(a, b); a + b; end; end\n",
      "alpha/spec/unit/calc_spec.rb": "RSpec.describe(Calc) {}\n",
      "alpha/spec/models/extra_spec.rb": "RSpec.describe('extra') {}\n",
      "beta/Gemfile": 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "beta/Gemfile.lock": RSPEC_LOCK,
      "beta/lib/score.rb": "module Score; def self.ok(n); n > 0; end; end\n",
      "beta/spec/smoke_spec.rb": "RSpec.describe(Score) {}\n",
      "beta/spec/full_spec.rb": "RSpec.describe('full') {}\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - name: Alpha unit",
        "        working-directory: alpha",
        "        run: bundle exec rspec spec/unit",
        "      - name: Alpha models",
        "        working-directory: alpha",
        "        run: bundle exec rspec spec/models",
        "      - name: Alpha system (non-hermetic)",
        "        working-directory: alpha",
        "        run: bundle exec rspec spec/system",
        "      - name: Beta smoke then full",
        "        working-directory: beta",
        "        run: bundle exec rspec spec/smoke_spec.rb",
        "      - name: Beta full",
        "        working-directory: beta",
        "        run: bundle exec rspec",
      ].join("\n"),
    });
    try {
      const profile = buildProfile(dir, dir, rubric);
      const contract = discoverContract(profile, dir, rubric, []);
      const alphaTests = contract.filter((c) => c.component === "alpha" && c.kind === "test");
      const betaTests = contract.filter((c) => c.component === "beta" && c.kind === "test");

      assert.deepEqual(
        alphaTests.map((t) => t.command),
        ["bundle exec rspec spec/unit", "bundle exec rspec spec/models"],
        "both hermetic sibling suites must be retained while separate non-hermetic spec/system is excluded",
      );
      assert.equal(new Set(alphaTests.map((t) => t.id)).size, 2, "sibling test commands must have distinct contract IDs");
      assert.deepEqual(
        betaTests.map((t) => t.command),
        ["bundle exec rspec"],
        "unfiltered full rspec suite must win over an earlier narrow single-file smoke spec",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves bundle exec rake for multi-line and %i(...) Rakefile default tasks", () => {
    const dir = makeTempRepo({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "Gemfile.lock": RSPEC_LOCK,
      Rakefile: [
        "require 'rspec/core/rake_task'",
        "RSpec::Core::RakeTask.new(:spec)",
        "task :extra_suite do; end",
        "task default: [",
        "  :spec,",
        "  :extra_suite,",
        "]",
      ].join("\n"),
      "spec/a_spec.rb": "RSpec.describe('a') {}\n",
    });
    const dir2 = makeTempRepo({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "Gemfile.lock": RSPEC_LOCK,
      Rakefile: "require 'rspec/core/rake_task'\nRSpec::Core::RakeTask.new(:spec)\ntask :extra do; end\ntask :default => %i(spec extra)\n",
      "spec/a_spec.rb": "RSpec.describe('a') {}\n",
    });
    try {
      const c1 = discoverContract(buildProfile(dir, dir, rubric), dir, rubric, []).find((k) => k.kind === "test");
      const c2 = discoverContract(buildProfile(dir2, dir2, rubric), dir2, rubric, []).find((k) => k.kind === "test");
      assert.equal(c1?.command, "bundle exec rake");
      assert.equal(c2?.command, "bundle exec rake");
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(dir2, { recursive: true, force: true });
    }
  });
});

describe("Container-mode Ruby K2: 2-component replay & verdict level cap", () => {
  test("2-component Ruby repo where first CI suite passes and second CI suite fails caps BOTH components at Level 0 (never Level 2)", async () => {
    const dir = makeTempRepo({
      "alpha/Gemfile": 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "alpha/Gemfile.lock": RSPEC_LOCK,
      "alpha/lib/calc.rb": "module Calc\n  def self.add(a, b)\n    a + b\n  end\nend\n",
      "alpha/spec/unit/calc_spec.rb": "RSpec.describe(Calc) {}\n",
      "alpha/spec/core/broken_spec.rb": "RSpec.describe('broken') {}\n",
      "beta/Gemfile": 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "beta/Gemfile.lock": RSPEC_LOCK,
      "beta/lib/score.rb": "module Score\n  def self.valid?(n)\n    n > 0\n  end\nend\n",
      "beta/spec/unit/score_spec.rb": "RSpec.describe(Score) {}\n",
      "beta/spec/core/broken_spec.rb": "RSpec.describe('broken') {}\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: |",
        "          cd alpha",
        "          bundle exec rspec spec/unit",
        "          bundle exec rspec spec/core",
        "      - run: |",
        "          cd beta",
        "          bundle exec rspec spec/unit",
        "          bundle exec rspec spec/core",
      ].join("\n"),
    });
    try {
      const audit = makeAuditShell(dir);
      const ex = mockContainerExecutor(dir, (command) => {
        if (command.includes("--version")) return { exitCode: 0, output: "ruby 3.4.12\nBundler version 2.6.9\n" };
        if (command.includes("bundle install")) return { exitCode: 0, output: "Bundle complete!\n" };
        if (command.includes("spec/unit")) return { exitCode: 0, output: "3 examples, 0 failures\n" };
        if (command.includes("spec/core")) return { exitCode: 1, output: "1 example, 1 failure\n" };
        return { exitCode: 0, output: "1 example, 0 failures\n" };
      });
      const components = new Set(["alpha", "beta"]);
      const results = await runContract(ex, audit.contract, {
        components,
        budget: newBudget(15, 60),
        registryValues: [],
        tree: dir,
        profile: audit.profile,
      });
      for (const r of orderPhaseResults(results)) evidenceFromPhase(audit, ex, r, []);

      for (const id of ["alpha", "beta"]) {
        const states = componentStates(audit, rubric, id);
        assert.equal(states["clean.test"].state, "not_met", `${id} clean.test must be not_met when sibling CI suite fails`);
        const lvl = componentLevel(rubric, statesOf(states));
        assert.equal(lvl.level, 0, `${id} must cap at Level 0 (got Level ${lvl.level})`);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("2-component Ruby repo exiting 0 with disguised Ruby test failures never records pass or seals Level 1/2", async () => {
    const dir = makeTempRepo({
      "alpha/Gemfile": 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "alpha/Gemfile.lock": GEMFILE_LOCK,
      "alpha/Rakefile": 'require "rake/testtask"\nRake::TestTask.new(:test)\ntask default: :test\n',
      "alpha/lib/calc.rb": "module Calc; end\n",
      "alpha/test/calc_test.rb": "# test\n",
      "beta/Gemfile": 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "beta/Gemfile.lock": RSPEC_LOCK,
      "beta/Rakefile": "require 'rspec/core/rake_task'\nRSpec::Core::RakeTask.new(:spec)\ntask default: :spec\n",
      "beta/lib/score.rb": "module Score; end\n",
      "beta/spec/score_spec.rb": "# spec\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - working-directory: alpha",
        "        run: bundle exec rake test",
        "      - working-directory: beta",
        "        run: bundle exec rspec",
      ].join("\n"),
    });
    try {
      const audit = makeAuditShell(dir);
      const ex = mockContainerExecutor(dir, (command, cwd) => {
        if (command.includes("--version")) return { exitCode: 0, output: "ruby 3.4.12\nBundler version 2.6.9\n" };
        if (command.includes("bundle install")) return { exitCode: 0, output: "Bundle complete!\n" };
        if (cwd === "alpha") {
          // Exits 0 despite singular Minitest failure before a passing sub-suite
          return { exitCode: 0, output: "1 run, 1 assertion, 1 failure, 0 errors, 0 skips\n3 runs, 6 assertions, 0 failures, 0 errors, 0 skips\n" };
        }
        // Exits 0 despite carriage-return + CSI prefixed RSpec failure before a passing sub-suite
        return { exitCode: 0, output: "...\r\x1b[K  2 examples, 1 failure\n4 examples, 0 failures\n" };
      });
      const results = await runContract(ex, audit.contract, {
        components: new Set(["alpha", "beta"]),
        budget: newBudget(15, 60),
        registryValues: [],
        tree: dir,
        profile: audit.profile,
      });
      for (const r of orderPhaseResults(results)) evidenceFromPhase(audit, ex, r, []);

      for (const id of ["alpha", "beta"]) {
        const testEv = audit.evidence.find((e) => e.component === id && e.kind === "test")!;
        assert.equal(testEv.result, "fail", `${id} must record result: "fail" when output contains failures despite exit 0`);
        const states = componentStates(audit, rubric, id);
        assert.equal(states["clean.test"].state, "not_met");
        assert.equal(componentLevel(rubric, statesOf(states)).level, 0);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("verdict.ts judge refuses contradictory pass evidence with non-zero exitCode, timedOut, or failed tests with null exitCode", () => {
    const base: Evidence = {
      id: "ev-001",
      checkId: "bootstrap.cold_replay",
      condition: "clean.test",
      component: "alpha",
      kind: "test",
      contractId: "cmd-alpha-test",
      strength: "clean_replay",
      where: "container",
      result: "pass",
      summary: "test passed",
      at: "2026-12-01T00:00:00.000Z",
    };
    assert.equal(judge({ ...base, exitCode: 1 }, rubric).verdict, "repo_fault");
    assert.equal(judge({ ...base, timedOut: true, exitCode: null }, rubric).verdict, "repo_fault");
    assert.equal(
      judge({ ...base, exitCode: null, tests: { passed: 2, failed: 1, total: 3 } }, rubric).verdict,
      "repo_fault",
    );
  });
});

describe("Container-mode Ruby K2: real Docker 2-component synthetic fixture", () => {
  const runtime = detectRuntime("auto");

  test(
    "2-component Ruby monorepo in real Docker container does not seal Level 2 when a sibling CI suite fails",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const makeComponent = (mod: string, fn: string) => ({
        Gemfile: 'source "https://rubygems.org"\n\ngem "rake", "13.2.1"\ngem "minitest", "5.25.4"\n',
        "Gemfile.lock": GEMFILE_LOCK,
        Rakefile: [
          'require "rake/testtask"',
          "namespace :test do",
          "  Rake::TestTask.new(:unit) do |t|",
          '    t.libs << "lib" << "test"',
          '    t.test_files = FileList["test/unit_test.rb"]',
          "  end",
          "  Rake::TestTask.new(:extra) do |t|",
          '    t.libs << "lib" << "test"',
          '    t.test_files = FileList["test/extra_test.rb"]',
          "  end",
          "end",
        ].join("\n"),
        [`lib/${mod}.rb`]: [
          `module ${mod[0].toUpperCase()}${mod.slice(1)}`,
          `  def self.${fn}(n)`,
          "    return 0 if n <= 0",
          "    return 10 if n >= 10",
          "    n * 2",
          "  end",
          "end",
        ].join("\n"),
        "test/unit_test.rb": [
          'require "minitest/autorun"',
          `require "${mod}"`,
          `class ${mod[0].toUpperCase()}${mod.slice(1)}UnitTest < Minitest::Test`,
          "  def test_bounds",
          `    assert_equal 0, ${mod[0].toUpperCase()}${mod.slice(1)}.${fn}(0)`,
          `    assert_equal 10, ${mod[0].toUpperCase()}${mod.slice(1)}.${fn}(10)`,
          `    assert_equal 6, ${mod[0].toUpperCase()}${mod.slice(1)}.${fn}(3)`,
          "  end",
          "end",
        ].join("\n"),
        "test/extra_test.rb": [
          'require "minitest/autorun"',
          `class ${mod[0].toUpperCase()}${mod.slice(1)}ExtraTest < Minitest::Test`,
          "  def test_failing_suite",
          "    assert_equal 99, 1",
          "  end",
          "end",
        ].join("\n"),
      });

      const prefix = (dir: string, files: Record<string, string>) =>
        Object.fromEntries(Object.entries(files).map(([k, v]) => [`${dir}/${k}`, v]));

      const { dir, commit } = makeGitRepo({
        ".ruby-version": "3.4.12\n",
        ...prefix("alpha", makeComponent("calc", "score")),
        ...prefix("beta", makeComponent("meter", "rate")),
        ".github/workflows/ci.yml": [
          "name: CI",
          "on: [push]",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - name: Alpha tests",
          "        run: |",
          "          cd alpha",
          "          bundle exec rake test:unit",
          "          bundle exec rake test:extra",
          "      - name: Beta tests",
          "        run: |",
          "          cd beta",
          "          bundle exec rake test:unit",
          "          bundle exec rake test:extra",
        ].join("\n"),
      });
      const tree = join(mkdtempSync(join(tmpdir(), "ruby-k2-tree-")), "tree");
      try {
        const audit = makeAuditShell(dir, commit);
        const log: string[] = [];
        await replay(audit, dir, tree, rubric, {
          mutants: true,
          instructions: false,
          runtime: "auto",
          budgetComponentMinutes: 10,
          budgetTotalMinutes: 20,
          log: (line) => log.push(line),
        });
        for (const id of ["alpha", "beta"]) {
          const states = componentStates(audit, rubric, id);
          assert.equal(states["clean.test"].state, "unknown", `${id}: ${log.join("\n")}`);
          assert.equal(states["clean.test"].reason, `undetermined: ${RUBY_CONTAINER_DEFERRED}`, `${id}: ${log.join("\n")}`);
          const lvl = componentLevel(rubric, statesOf(states));
          assert.equal(lvl.undetermined, true, `${id} must be undetermined\n${log.join("\n")}`);
          assert.equal(lvl.level, 0, `${id} must not seal Level 1/2\n${log.join("\n")}`);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(dirname(tree), { recursive: true, force: true });
      }
    },
  );

  test(
    "2-component Ruby monorepo in real Docker container does not seal Level 2 when Rake exits 0 after a failing sub-suite",
    {
      skip: runtime ? false : "no container runtime: this replay needs docker or podman",
      timeout: 10 * 60 * 1000,
    },
    async () => {
      const makeComponent = (mod: string, fn: string) => ({
        Gemfile: 'source "https://rubygems.org"\n\ngem "rake", "13.2.1"\ngem "minitest", "5.25.4"\n',
        "Gemfile.lock": GEMFILE_LOCK,
        Rakefile: [
          "task :test do",
          '  puts "1 run, 1 assertion, 1 failure, 0 errors, 0 skips"',
          '  sh "ruby -Ilib -Itest test/unit_test.rb"',
          "end",
          "task default: :test",
        ].join("\n"),
        [`lib/${mod}.rb`]: [
          `module ${mod[0].toUpperCase()}${mod.slice(1)}`,
          `  def self.${fn}(n)`,
          "    return 0 if n <= 0",
          "    return 10 if n >= 10",
          "    n * 2",
          "  end",
          "end",
        ].join("\n"),
        "test/unit_test.rb": [
          'require "minitest/autorun"',
          `require "${mod}"`,
          `class ${mod[0].toUpperCase()}${mod.slice(1)}UnitTest < Minitest::Test`,
          "  def test_bounds",
          `    assert_equal 0, ${mod[0].toUpperCase()}${mod.slice(1)}.${fn}(0)`,
          `    assert_equal 10, ${mod[0].toUpperCase()}${mod.slice(1)}.${fn}(10)`,
          `    assert_equal 6, ${mod[0].toUpperCase()}${mod.slice(1)}.${fn}(3)`,
          "  end",
          "end",
        ].join("\n"),
      });

      const prefix = (dir: string, files: Record<string, string>) =>
        Object.fromEntries(Object.entries(files).map(([k, v]) => [`${dir}/${k}`, v]));

      const { dir, commit } = makeGitRepo({
        ".ruby-version": "3.4.12\n",
        ...prefix("alpha", makeComponent("calc", "score")),
        ...prefix("beta", makeComponent("meter", "rate")),
        ".github/workflows/ci.yml": [
          "name: CI",
          "on: [push]",
          "jobs:",
          "  test:",
          "    runs-on: ubuntu-latest",
          "    steps:",
          "      - working-directory: alpha",
          "        run: bundle exec rake test",
          "      - working-directory: beta",
          "        run: bundle exec rake test",
        ].join("\n"),
      });
      const tree = join(mkdtempSync(join(tmpdir(), "ruby-k2-exit0-tree-")), "tree");
      try {
        const audit = makeAuditShell(dir, commit);
        const log: string[] = [];
        await replay(audit, dir, tree, rubric, {
          mutants: true,
          instructions: false,
          runtime: "auto",
          budgetComponentMinutes: 10,
          budgetTotalMinutes: 20,
          log: (line) => log.push(line),
        });
        for (const id of ["alpha", "beta"]) {
          const states = componentStates(audit, rubric, id);
          assert.equal(states["clean.test"].state, "unknown", `${id}: ${log.join("\n")}`);
          assert.equal(states["clean.test"].reason, `undetermined: ${RUBY_CONTAINER_DEFERRED}`, `${id}: ${log.join("\n")}`);
          const lvl = componentLevel(rubric, statesOf(states));
          assert.equal(lvl.undetermined, true, `${id} must be undetermined\n${log.join("\n")}`);
          assert.equal(lvl.level, 0, `${id} must not seal Level 1/2\n${log.join("\n")}`);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(dirname(tree), { recursive: true, force: true });
      }
    },
  );
});
