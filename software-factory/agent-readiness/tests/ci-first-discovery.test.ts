import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { attribute } from "../skill/agent-readiness/scripts/lib/attribute.ts";
import { discoverContract, toolSetup } from "../skill/agent-readiness/scripts/lib/contract.ts";
import { diagnose } from "../skill/agent-readiness/scripts/lib/diagnose.ts";
import { instructionKey } from "../skill/agent-readiness/scripts/lib/instructions.ts";
import { isRunnableCiCommand } from "../skill/agent-readiness/scripts/lib/languages/ci-helpers.ts";
import { phpImage } from "../skill/agent-readiness/scripts/lib/languages/php.ts";
import { buildProfile } from "../skill/agent-readiness/scripts/lib/profile.ts";
import { latestRubricVersion, loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import type { ContractCommand } from "../skill/agent-readiness/scripts/lib/types.ts";

const rubric = loadRubric(latestRubricVersion());

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "readiness-ci-first-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  return dir;
}

function contractOf(files: Record<string, string>) {
  const dir = repo(files);
  const profile = buildProfile(dir, dir, rubric);
  const contract = discoverContract(profile, dir, rubric, []);
  return { dir, profile, contract };
}

const byKind = (contract: ContractCommand[], kind: ContractCommand["kind"]) => contract.find((c) => c.kind === kind);

const csproj = (testPkg = false) =>
  `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net8.0</TargetFramework></PropertyGroup>${testPkg ? '<ItemGroup><PackageReference Include="xunit" Version="2.9.0" /></ItemGroup>' : ""}</Project>`;

describe("Class 2: .NET CI-first Make / task-runner discovery and no false Level 0 on SDK fallback", () => {
  test("prefers CI make test target over dotnet test --no-restore and adds make to tool setup", () => {
    const { dir, profile, contract } = contractOf({
      "App.sln": "",
      "src/App/App.csproj": csproj(),
      "src/App/Calc.cs": "public class Calc { public int Add(int a, int b) => a + b; }\n",
      "tests/App.Tests/App.Tests.csproj": csproj(true),
      "tests/App.Tests/CalcTests.cs": "public class CalcTests {}\n",
      Makefile: "test:\n\tAPP_ENV=test dotnet test App.sln\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "on: [push]",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    env:",
        "      DOTNET_CLI_TELEMETRY_OPTOUT: '1'",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - run: make test",
      ].join("\n"),
    });
    const t = byKind(contract, "test")!;
    assert.equal(t.command, "make test");
    assert.equal(t.tier, "ci");
    assert.equal(t.confidence, "declared");
    assert.equal(t.source, ".github/workflows/ci.yml:10");
    assert.equal(t.env?.DOTNET_CLI_TELEMETRY_OPTOUT, "1");
    assert.ok(toolSetup(profile, dir).some((s) => s.tool === "make"), "make is installed into the .NET SDK container");
  });

  test("preserves CI dotnet test flags and skips Windows-only jobs", () => {
    const { contract } = contractOf({
      "App.sln": "",
      "tests/App.Tests/App.Tests.csproj": csproj(true),
      "tests/App.Tests/CalcTests.cs": "public class CalcTests {}\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  windows:",
        "    runs-on: windows-latest",
        "    steps:",
        "      - run: dotnet test --framework net48",
        "  linux:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: dotnet test App.sln --configuration Release --filter Category!=Integration",
      ].join("\n"),
    });
    const t = byKind(contract, "test")!;
    assert.equal(t.command, "dotnet test App.sln --configuration Release --filter Category!=Integration --no-restore");
    assert.equal(t.tier, "ci");
    assert.equal(t.confidence, "declared");
  });

  test("marks SDK fallback as guessed with ciAlternative and leaves named test failures undetermined instead of sealing Level 0", () => {
    const { contract } = contractOf({
      "App.sln": "",
      "tests/App.Tests/App.Tests.csproj": csproj(true),
      "tests/App.Tests/CalcTests.cs": "public class CalcTests {}\n",
      Makefile: "test-linux:\n\tdotnet test App.sln\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: make ${{ matrix.target }}",
      ].join("\n"),
    });
    const t = byKind(contract, "test")!;
    assert.equal(t.command, "dotnet test --no-restore");
    assert.equal(t.tier, "convention");
    assert.equal(t.confidence, "guessed");
    assert.equal(t.ciAlternative, "make ${{ matrix.target }}");

    const output = "  Failed App.Tests.EnvTests.RequiresMakefileSetup [12 ms]\nFailed!  - Failed:     1, Passed:    10, Skipped:     0, Total:    11\n";
    const diag = diagnose(output, false, "test", 1);
    const verdict = attribute({
      result: "fail",
      kind: "test",
      where: "container",
      diagnosis: diag,
      summary: "dotnet test failed",
      outputTail: output,
      context: {
        toolchain: { ok: true, what: ".NET SDK 8.0" },
        pinned: true,
        tier: t.tier,
        confidence: t.confidence,
        ciTaskRunner: t.ciAlternative,
        counts: { passed: 10, failed: 1, total: 11 },
      },
    });
    assert.ok(verdict);
    assert.equal(verdict.verdict, "undetermined");
    assert.match(verdict.detail, /make \$\{\{ matrix\.target \}\}/);

    // Without a conflicting CI task runner, the same named test failure still attributes to the repo.
    const directVerdict = attribute({
      result: "fail",
      kind: "test",
      where: "container",
      diagnosis: diag,
      summary: "dotnet test failed",
      outputTail: output,
      context: {
        toolchain: { ok: true, what: ".NET SDK 8.0" },
        pinned: true,
        tier: "ci",
        confidence: "declared",
        counts: { passed: 10, failed: 1, total: 11 },
      },
    });
    assert.ok(directVerdict);
    assert.equal(directVerdict.verdict, "repo");
  });
});

describe("Class 2: Ruby bare rake fidelity and CI / Rakefile default over rspec", () => {
  const lock = (gems: string[]) => `GEM\n  remote: https://rubygems.org/\n  specs:\n${gems.map((g) => `    ${g} (1.0.0)\n`).join("")}\n`;

  test("preserves CI bare rake without appending test", () => {
    const { contract } = contractOf({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "Gemfile.lock": lock(["rake", "minitest"]),
      Rakefile: 'require "rake/testtask"\nRake::TestTask.new(:test)\ntask default: :test\n',
      "test/a_test.rb": "",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bundle exec rubocop",
        "      - run: bundle exec rake",
      ].join("\n"),
    });
    const t = byKind(contract, "test")!;
    assert.equal(t.command, "bundle exec rake");
    assert.equal(t.tier, "ci");
    assert.equal(t.source, ".github/workflows/ci.yml:7");
  });

  test("wraps bare CI rake with bundle exec without appending test, and does not override with rspec", () => {
    const { contract } = contractOf({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "Gemfile.lock": lock(["rake", "rspec-core"]),
      Rakefile: "require 'rspec/core/rake_task'\nRSpec::Core::RakeTask.new(:spec)\ntask default: [:spec, :integration]\n",
      "spec/a_spec.rb": "",
      ".github/workflows/test.yml": [
        "name: Test",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: rake",
      ].join("\n"),
    });
    const t = byKind(contract, "test")!;
    assert.equal(t.command, "bundle exec rake");
    assert.equal(t.tier, "ci");
  });

  test("prefers Rakefile default task over narrower bundle exec rspec when default runs multiple suites or customized RSpec task", () => {
    const multi = contractOf({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "Gemfile.lock": lock(["rake", "rspec-core"]),
      Rakefile: "require 'rspec/core/rake_task'\nRSpec::Core::RakeTask.new(:spec)\ntask :extra_suite do; end\ntask default: %i[spec extra_suite]\n",
      "spec/a_spec.rb": "",
    });
    assert.equal(byKind(multi.contract, "test")!.command, "bundle exec rake");

    const customized = contractOf({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\n',
      "Gemfile.lock": lock(["rake", "rspec-core"]),
      Rakefile: "require 'rspec/core/rake_task'\nRSpec::Core::RakeTask.new(:spec) do |t|\n  t.rspec_opts = '--tag ~slow'\nend\ntask default: :spec\n",
      "spec/a_spec.rb": "",
    });
    assert.equal(byKind(customized.contract, "test")!.command, "bundle exec rake");

    const mixed = contractOf({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "rspec"\ngem "minitest"\n',
      "Gemfile.lock": lock(["rake", "rspec-core", "minitest"]),
      Rakefile: "require 'rake/testtask'\nRake::TestTask.new(:test)\ntask default: :test\n",
      "spec/a_spec.rb": "",
      "test/a_test.rb": "",
    });
    assert.equal(byKind(mixed.contract, "test")!.command, "bundle exec rake");
  });
});

describe("Class 2: JVM / Maven CI goal and lifecycle preservation", () => {
  const pom = "<project><artifactId>demo</artifactId><properties><maven.compiler.release>17</maven.compiler.release></properties></project>";

  test("preserves CI Maven lifecycle goals (mvn clean verify) without forcing -o and warms clean in build", () => {
    const { contract } = contractOf({
      "pom.xml": pom,
      "src/main/java/App.java": "class App {}\n",
      "src/test/java/AppTest.java": "class AppTest {}\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  build:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: mvn clean compile -DskipTests",
        "      - run: mvn clean verify -Punit",
      ].join("\n"),
    });
    const b = byKind(contract, "build")!;
    const t = byKind(contract, "test")!;
    assert.match(b.command, /mvn -B -ntp clean package /);
    assert.equal(t.command, 'JAVA_TOOL_OPTIONS="-Duser.home=$HOME" mvn -B -ntp clean verify -Punit');
    assert.doesNotMatch(t.command, /\s-o(\s|$)/, "does not force -o on CI Maven commands");
    assert.equal(t.tier, "ci");
    assert.equal(t.source, ".github/workflows/ci.yml:7");
  });

  test("uses ./mvnw when wrapper exists and preserves CI flags without duplicating -B/-ntp", () => {
    const { contract } = contractOf({
      "pom.xml": pom,
      mvnw: "",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: ./mvnw -B --no-transfer-progress clean test",
      ].join("\n"),
    });
    const t = byKind(contract, "test")!;
    assert.equal(t.command, 'JAVA_TOOL_OPTIONS="-Duser.home=$HOME" ./mvnw -B --no-transfer-progress clean test');
    assert.equal(t.tier, "ci");
  });
});

describe("Class 2: PHP CI / framework CLI over composer script and lockfile PHP version matching", () => {
  test("prefers CI framework CLI (php artisan test / bin/phpunit) over composer.json scripts.test", () => {
    const laravel = contractOf({
      "composer.json": JSON.stringify({
        name: "acme/app",
        type: "project",
        require: { php: "^8.3", "laravel/framework": "^11.0" },
        "require-dev": { "phpunit/phpunit": "^11.0" },
        scripts: { test: "@php vendor/bin/phpunit --testsuite=legacy" },
      }),
      artisan: "#!/usr/bin/env php\n",
      ".github/workflows/tests.yml": [
        "name: Tests",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: php artisan test --parallel",
      ].join("\n"),
    });
    const t = byKind(laravel.contract, "test")!;
    assert.equal(t.command, "php artisan test --parallel");
    assert.equal(t.tier, "ci");
    assert.equal(t.source, ".github/workflows/tests.yml:6");

    const symfony = contractOf({
      "composer.json": JSON.stringify({
        name: "acme/sym",
        type: "project",
        require: { php: "^8.3" },
        "require-dev": { "phpunit/phpunit": "^11.0" },
        scripts: { test: "vendor/bin/phpunit" },
      }),
      "bin/phpunit": "#!/usr/bin/env php\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: ./bin/phpunit",
      ].join("\n"),
    });
    assert.equal(byKind(symfony.contract, "test")!.command, "./bin/phpunit");
  });

  test("selects Composer image matching composer.lock PHP constraints and diagnoses unresolvable PHP mismatch as missing_tool", () => {
    const lockedTo83 = repo({
      "composer.json": JSON.stringify({ require: { php: "^8.2" } }),
      "composer.lock": JSON.stringify({
        packages: [{ name: "acme/pkg", require: { php: ">=8.1 <8.4" } }],
        "packages-dev": [],
      }),
    });
    assert.equal(phpImage(lockedTo83, "."), "composer:2.7");

    const platformOverride = repo({
      "composer.json": JSON.stringify({ require: { php: "^8.2" }, config: { platform: { php: "8.4.1" } } }),
    });
    assert.equal(phpImage(platformOverride, "."), "composer:2.8");

    const installErr = diagnose(
      "Problem 1\n  - acme/pkg 1.0.0 requires php >=8.1 <8.3 -> your php version (8.5.12) does not satisfy that requirement.\n",
      false,
      "install",
      2,
    );
    assert.equal(installErr.cause, "missing_tool");
    assert.equal(installErr.detail, "PHP >=8.1 <8.3 is not installed");

    const runtimeErr = diagnose(
      'Composer detected issues in your platform: Your Composer dependencies require a PHP version ">= 8.1.0, < 8.3.0". You are running 8.5.12.\n',
      false,
      "test",
      255,
    );
    assert.equal(runtimeErr.cause, "missing_tool");
    assert.equal(runtimeErr.detail, "PHP >= 8.1.0, < 8.3.0 is not installed");
  });
});

describe("Class 2: Python module test discovery and CI test extras / dependency groups install", () => {
  test("discovers python -m <package>.tests from CI workflows and from project layout", () => {
    const fromCi = contractOf({
      "pyproject.toml": '[project]\nname = "mylib"\nversion = "1.0.0"\n',
      "mylib/__init__.py": "",
      "mylib/tests/__init__.py": "",
      "mylib/tests/__main__.py": "import unittest\nunittest.main()\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: python3 -m mylib.tests -v",
      ].join("\n"),
    });
    const ciTest = byKind(fromCi.contract, "test")!;
    assert.equal(ciTest.command, ".readiness-venv/bin/python -m mylib.tests -v");
    assert.equal(ciTest.tier, "ci");
    assert.equal(ciTest.source, ".github/workflows/ci.yml:6");

    const fromLayout = contractOf({
      "pyproject.toml": '[project]\nname = "mylib"\nversion = "1.0.0"\n',
      "src/mylib/__init__.py": "",
      "src/mylib/tests/__init__.py": "",
      "src/mylib/tests/__main__.py": "import unittest\nunittest.main()\n",
    });
    assert.equal(byKind(fromLayout.contract, "test")!.command, ".readiness-venv/bin/python -m mylib.tests");
  });

  test("pip install includes CI test extras and test requirement files even alongside requirements.txt", () => {
    const { contract } = contractOf({
      "pyproject.toml": '[project]\nname = "app"\nversion = "1.0.0"\n[project.optional-dependencies]\ntest = ["pytest>=8"]\nlint = ["ruff"]\n',
      "requirements.txt": "requests==2.32.0\n",
      "requirements-test.txt": "pytest-cov==5.0.0\n",
      "app/__init__.py": "",
      "tests/test_app.py": "",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: pip install -e '.[test]' -r requirements-test.txt",
        "      - run: pytest",
      ].join("\n"),
    });
    const inst = byKind(contract, "install")!;
    assert.match(inst.command, /-r requirements\.txt/);
    assert.match(inst.command, /-r requirements-test\.txt/);
    assert.match(inst.command, /-e '\.\[test\]'/);
    assert.equal(byKind(contract, "test")!.command, ".readiness-venv/bin/python -m pytest");
  });

  test("uv sync includes CI and pyproject test extras, non-dev pytest groups, and --with test runners", () => {
    const withExtra = contractOf({
      "pyproject.toml": '[project]\nname = "svc"\nversion = "1.0.0"\n[project.optional-dependencies]\ntest = ["pytest>=8"]\n',
      "uv.lock": "version = 1\n",
      "svc/__init__.py": "",
      "tests/test_svc.py": "",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: uv sync --python ${{ matrix.python-version }} --extra test",
        "      - run: uv run --extra test pytest -q",
      ].join("\n"),
    });
    assert.equal(byKind(withExtra.contract, "install")!.command, "uv sync --frozen --extra test");
    assert.equal(byKind(withExtra.contract, "test")!.command, ".venv/bin/python -m pytest -q");

    const withCustomGroup = contractOf({
      "pyproject.toml": '[project]\nname = "svc"\nversion = "1.0.0"\n[dependency-groups]\nci = ["pytest>=8"]\n',
      "uv.lock": "version = 1\n",
      "svc/__init__.py": "",
      "tests/test_svc.py": "",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: uv sync --group ci",
        "      - run: uv run pytest",
      ].join("\n"),
    });
    assert.equal(byKind(withCustomGroup.contract, "install")!.command, "uv sync --frozen --group ci");

    const withRunnerFlag = contractOf({
      "pyproject.toml": '[project]\nname = "svc"\nversion = "1.0.0"\n',
      "uv.lock": "version = 1\n",
      "svc/__init__.py": "",
      "tests/test_svc.py": "",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: uv run --with pytest pytest -q",
      ].join("\n"),
    });
    assert.equal(byKind(withRunnerFlag.contract, "install")!.command, "uv sync --frozen && uv pip install --python .venv/bin/python 'pytest'");
  });

  test("poetry sync includes optional Poetry test groups and CI --with / --extras flags", () => {
    const poetryLock = "# This file is automatically @generated by Poetry 2.2.1 and should not be changed by hand.\npackage = []\n";
    const { contract } = contractOf({
      "pyproject.toml": [
        "[tool.poetry]",
        'name = "pkg"',
        'version = "1.0.0"',
        "",
        "[tool.poetry.group.test]",
        "optional = true",
        "",
        "[tool.poetry.group.test.dependencies]",
        'pytest = "^8.0"',
        "",
        "[tool.poetry.extras]",
        'speedups = ["orjson"]',
      ].join("\n"),
      "poetry.lock": poetryLock,
      "pkg/__init__.py": "",
      "tests/test_pkg.py": "",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: poetry install --with test -E speedups",
        "      - run: poetry run pytest -v",
      ].join("\n"),
    });
    assert.equal(byKind(contract, "install")!.command, "POETRY_VIRTUALENVS_IN_PROJECT=true poetry sync --with test --extras speedups --no-interaction -v");
    assert.equal(byKind(contract, "test")!.command, ".venv/bin/python -m pytest -v");
  });
});

describe("Ruby CI-first regression guards (mastodon, packwerk, spree)", () => {
  test("ignores non-test rake tasks in check-i18n.yml and picks bin/flatware rspec from test-ruby.yml", () => {
    const { contract } = contractOf({
      Gemfile: 'source "https://rubygems.org"\ngem "rspec-rails"\ngem "flatware-rspec"\n',
      "Gemfile.lock": "GEM\n  specs:\n    rspec-rails (7.0.0)\n    rake (13.2.1)\n",
      "spec/models/account_spec.rb": "RSpec.describe 'Account' do; end\n",
      ".github/workflows/check-i18n.yml": [
        "name: Check I18n",
        "jobs:",
        "  check:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bin/rake repo:check_locales_files",
        "      - run: bin/rake yaml:lint",
      ].join("\n"),
      ".github/workflows/test-migrations.yml": [
        "name: Migrations",
        "jobs:",
        "  migrations:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: |",
        "          bin/rails db:create",
        "          bin/rails tests:migrations:prepare_database",
      ].join("\n"),
      ".github/workflows/test-ruby.yml": [
        "name: Ruby Testing",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: |",
        "          bin/rails db:setup",
        "          bin/flatware fan bin/rails db:test:prepare",
        "      - run: bin/flatware rspec",
        "  e2e:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bin/rspec spec/system --tag streaming",
      ].join("\n"),
    });
    const t = byKind(contract, "test")!;
    assert.equal(t.command, "bin/flatware rspec");
    assert.equal(t.source, ".github/workflows/test-ruby.yml:9");
  });

  test("bin/rake test, bundle exec rake test, and rake test share an instructionKey (packwerk README.md:70)", () => {
    const dir = repo({
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\n',
      "test/sample_test.rb": "",
      ".github/workflows/ci.yml": "name: CI\njobs:\n  tests:\n    runs-on: ubuntu-latest\n    steps:\n      - run: bin/rake test\n",
    });
    const profile = buildProfile(dir, dir, rubric);
    const contract = discoverContract(profile, dir, rubric, []);
    assert.equal(byKind(contract, "test")!.command, "bin/rake test");
    assert.equal(instructionKey("bin/rake test", dir, "."), instructionKey("rake test", dir, "."));
    assert.equal(instructionKey("bin/rake test", dir, "."), instructionKey("bundle exec rake test", dir, "."));
    assert.equal(instructionKey("bin/rake", dir, "."), instructionKey("bundle exec rake", dir, "."));
    assert.equal(instructionKey("bin/rails test", dir, "."), instructionKey("rails test", dir, "."));
    assert.notEqual(instructionKey("bin/rake", dir, "."), instructionKey("rake test", dir, "."));
  });

  test("rejects subshell-split fragments and non-test rake tasks like test_app (spree)", () => {
    assert.equal(isRunnableCiCommand("bundle exec rake test_app)"), false);
    assert.equal(isRunnableCiCommand('(cd "$suite_dir"'), false);
    assert.equal(isRunnableCiCommand('pytest -k "not (slow or flaky)"'), true);

    const { contract } = contractOf({
      "spree/Gemfile": "eval_gemfile('common_spree_dependencies.rb')\ngemspec\n",
      "spree/spree.gemspec": 'Gem::Specification.new { |s| s.name = "spree" }\n',
      "spree/lib/spree.rb": "module Spree; end\n",
      ".github/workflows/tests.yml": [
        "name: Tests",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - name: Generate test app",
        "        working-directory: spree",
        "        run: |",
        '          (cd "$suite_dir" && bundle exec rake test_app)',
        '          (cd "$suite_dir" && bundle exec rake parallel_setup[4])',
        '          (cd "$suite_dir" && bundle exec rspec && echo done)',
      ].join("\n"),
    });
    const spreeTest = contract.find((k) => k.cwd === "spree" && k.kind === "test");
    assert.equal(spreeTest, undefined);
  });
});
