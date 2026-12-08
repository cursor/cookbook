import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import {
  RUBY_ISOLATION_ROOT,
  ciRubyDivergence,
  isFrozenRubyInstall,
  parseBundlerVersion,
  parseGemfileLock,
  parseRubyProbe,
  rubyContainerEnv,
  rubyContainerEquivalenceGap,
  rubyIsolationDirs,
  rubyPlatformCompatible,
  rubyStaticHygieneGap,
  rubyVersionDrift,
} from "../skill/agent-readiness/scripts/lib/languages/ruby.ts";

function makeTempRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ruby-equiv-"));
  for (const [rel, text] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  }
  return dir;
}

const GOOD_LOCK = [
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

const GOOD_PROBE_OUTPUT = [
  "OUTER_RUBYOPT=",
  "OUTER_RUBYLIB=",
  `OUTER_GEM_HOME=${RUBY_ISOLATION_ROOT}/gem-home`,
  `OUTER_GEM_PATH=${RUBY_ISOLATION_ROOT}/gem-home`,
  "OUTER_BUNDLE_PATH=",
  "RUBY=3.4.12",
  "BUNDLER=2.6.9",
  "PLATFORM=x86_64-linux",
  `BUNDLE_PATH=${RUBY_ISOLATION_ROOT}/gem-home`,
  "DEFAULT_DIR=/usr/local/lib/ruby/gems/3.4.0",
  `SPEC_DIRS=${RUBY_ISOLATION_ROOT}/gem-home/gems/rake-13.2.1,/usr/local/lib/ruby/gems/3.4.0/gems/minitest-5.25.4`,
].join("\n");

describe("Container-mode Ruby K2 equivalence invariants", () => {
  test("parses Gemfile.lock, Bundler version, runtime probe, and isolation env/dirs", () => {
    assert.deepEqual(parseGemfileLock(GOOD_LOCK), {
      bundledWith: "2.6.9",
      platforms: ["aarch64-linux", "ruby", "x86_64-linux"],
      rubyVersion: null,
    });
    assert.equal(parseBundlerVersion("ruby 3.4.12\nBundler version 2.6.9\n"), "2.6.9");
    const probe = parseRubyProbe(GOOD_PROBE_OUTPUT);
    assert.ok(probe);
    assert.equal(probe.ruby, "3.4.12");
    assert.equal(probe.bundler, "2.6.9");
    assert.equal(probe.platform, "x86_64-linux");
    assert.equal(probe.specDirs.length, 2);
    assert.ok(rubyIsolationDirs().every((d) => d.startsWith(RUBY_ISOLATION_ROOT)));
    assert.equal(rubyContainerEnv()["GEM_HOME"], `${RUBY_ISOLATION_ROOT}/gem-home`);
    assert.equal(isFrozenRubyInstall("BUNDLE_FROZEN=true bundle install"), true);
    assert.equal(isFrozenRubyInstall("bundle install --frozen"), true);
    assert.equal(isFrozenRubyInstall("bundle install"), false);
  });

  test("enforces Ruby pin, frozen install, PLATFORMS, BUNDLED WITH, gem isolation, and CI equivalence", () => {
    const good = makeTempRepo({
      ".ruby-version": "3.4.12\n",
      Gemfile: 'source "https://rubygems.org"\ngem "rake"\ngem "minitest"\n',
      "Gemfile.lock": GOOD_LOCK,
    });
    const probe = parseRubyProbe(GOOD_PROBE_OUTPUT)!;
    const baseInput = {
      tree: good,
      dir: ".",
      actualRuby: "3.4.12",
      doctorOutput: "ruby 3.4.12\nBundler version 2.6.9\n",
      probe,
      inheritEnv: false,
      installRun: { command: "BUNDLE_FROZEN=true bundle install", passed: true },
      testRuns: [{ command: "bundle exec rake test", source: "Rakefile", tier: "task_runner" }],
    };
    try {
      assert.equal(rubyContainerEquivalenceGap(baseInput), null, "provably equivalent Ruby passes");
      assert.match(
        rubyContainerEquivalenceGap({ ...baseInput, installRun: { command: "bundle install", passed: true } }) ?? "",
        /frozen mode/,
      );
      assert.match(
        rubyContainerEquivalenceGap({ ...baseInput, inheritEnv: true }) ?? "",
        /host environment inheritance/,
      );
      assert.match(
        rubyContainerEquivalenceGap({ ...baseInput, probe: { ...probe, bundler: "2.5.0" } }) ?? "",
        /BUNDLED WITH 2\.6\.9/,
      );
      assert.match(
        rubyContainerEquivalenceGap({ ...baseInput, probe: { ...probe, outerGemHome: "/usr/local/bundle" } }) ?? "",
        /GEM_HOME/,
      );
      assert.match(
        rubyContainerEquivalenceGap({ ...baseInput, probe: { ...probe, specDirs: ["/usr/local/bundle/gems/foo-1.0"] } }) ?? "",
        /non-isolated path/,
      );
      assert.match(
        rubyContainerEquivalenceGap({ ...baseInput, probe: { ...probe, outerRubyopt: "-rfoo" } }) ?? "",
        /unexpected RUBYOPT/,
      );
    } finally {
      rmSync(good, { recursive: true, force: true });
    }
  });

  test("catches PLATFORMS mismatch, static hygiene leaks, and missing BUNDLED WITH", () => {
    assert.match(rubyPlatformCompatible(["arm64-darwin-23"]) ?? "", /does not include x86_64-linux or ruby/);
    assert.match(rubyPlatformCompatible(["x86_64-linux"], "aarch64-linux") ?? "", /container platform \(aarch64-linux\)/);
    assert.equal(rubyPlatformCompatible(["x86_64-linux", "aarch64-linux"], "arm64-linux"), null);

    const dirty = makeTempRepo({
      ".bundle/config": "---\nBUNDLE_PATH: vendor/bundle\n",
      ".ruby-version": "3.4.12\n",
    });
    const noBundledWith = makeTempRepo({
      ".ruby-version": "3.4.12\n",
      Gemfile: 'source "https://rubygems.org"\n',
      "Gemfile.lock": GOOD_LOCK.replace(/BUNDLED WITH[\s\S]*$/, ""),
    });
    const minorCi = makeTempRepo({
      ".ruby-version": "3.4.1\n",
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    strategy:",
        "      matrix:",
        "        ruby: ['3.3', '3.4']",
        "    steps:",
        "      - uses: ruby/setup-ruby@v1",
        "        with:",
        "          ruby-version: ${{ matrix.ruby }}",
        "      - run: bundle exec rspec",
      ].join("\n"),
    });
    try {
      assert.match(rubyStaticHygieneGap(dirty, ".") ?? "", /\.bundle\/config/);
      assert.match(
        rubyContainerEquivalenceGap({
          tree: noBundledWith,
          dir: ".",
          actualRuby: "3.4.12",
          doctorOutput: "Bundler version 2.6.9\n",
          installRun: { command: "BUNDLE_FROZEN=true bundle install", passed: true },
          testRuns: [{ command: "bundle exec rake test", source: "Rakefile", tier: "task_runner" }],
        }) ?? "",
        /no `BUNDLED WITH` version/,
      );
      assert.equal(rubyVersionDrift(minorCi, ".", "ruby 3.4.12"), null, "minor-only CI matrix permits patch within minor");
    } finally {
      for (const d of [dirty, noBundledWith, minorCi]) rmSync(d, { recursive: true, force: true });
    }
  });

  test("ciRubyDivergence flags CI services, custom containers, setup steps, dynamic env, bare command wrapping, and unsupported CI", () => {
    const svcRepo = makeTempRepo({
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    services:",
        "      postgres:",
        "        image: postgres:16",
        "    steps:",
        "      - run: bundle exec rspec",
      ].join("\n"),
    });
    const dynAndBare = makeTempRepo({
      ".github/workflows/ci.yml": [
        "name: CI",
        "jobs:",
        "  test:",
        "    runs-on: ubuntu-latest",
        "    steps:",
        "      - run: bundle exec rails db:prepare",
        "      - run: rspec",
      ].join("\n"),
    });
    const circleRepo = makeTempRepo({ ".circleci/config.yml": "version: 2.1\n" });
    try {
      assert.match(
        ciRubyDivergence(svcRepo, ".", [{ command: "bundle exec rspec", source: ".github/workflows/ci.yml:9", tier: "ci" }]) ?? "",
        /declares services \(postgres\)/,
      );
      assert.match(
        ciRubyDivergence(dynAndBare, ".", [{ command: "bundle exec rspec", source: ".github/workflows/ci.yml:7", tier: "ci" }]) ?? "",
        /runs setup step `bundle exec rails db:prepare`/,
      );
      assert.match(
        ciRubyDivergence(circleRepo, ".", [{ command: "bundle exec rspec", source: "Gemfile.lock", tier: "convention" }]) ?? "",
        /\.circleci\/config\.yml/,
      );
    } finally {
      for (const d of [svcRepo, dynAndBare, circleRepo]) rmSync(d, { recursive: true, force: true });
    }
  });
});
