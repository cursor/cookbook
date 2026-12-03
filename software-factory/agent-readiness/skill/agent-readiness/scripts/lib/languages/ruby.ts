import { readdirSync } from "node:fs";
import { join, normalize } from "node:path";
import type { Site } from "../mutate.ts";
import type { CiCommand } from "../plan/ci.ts";
import type { Component } from "../types.ts";
import { exists, listFiles, readText } from "../util.ts";
import { ciForPath, ciMakeTest, isRunnableCiCommand, splitLeadingEnv, workflowRank } from "./ci-helpers.ts";
import { inComponent, namedAfter } from "./coverage.ts";
import type { ContractContext, DraftCommand, Ecosystem, LanguageDef } from "./language.ts";

// Owned by the PHP and Ruby group.

export const RUBY_CONTAINER_DEFERRED = "Ruby container verification deferred to 0.3; use --runtime none (host)";

const bundler: Ecosystem = {
  id: "bundler",
  label: "Bundler",
  lockfiles: ["Gemfile.lock"],
  rule: "`bundle install` in frozen mode (`BUNDLE_FROZEN=true`) from a committed `Gemfile.lock`",
  install: (tree, path) =>
    exists(join(tree, path, "Gemfile.lock"))
      ? { command: "BUNDLE_FROZEN=true bundle install", reason: "frozen install from Gemfile.lock", frozen: true }
      : { command: "bundle install", reason: "no Gemfile.lock, so the install can't be frozen", frozen: false },
  unpinned: (tree, path) => (exists(join(tree, path, "Gemfile.lock")) ? null : "no Gemfile.lock is committed"),
};

// The official Ruby images on Debian bookworm, which have the compilers native gems need. Read with
// `docker buildx imagetools inspect` on Nov 15, 2026.
const RUBY_IMAGES: Record<string, string> = {
  "ruby:3.2-bookworm": "sha256:bf13a46a498fb4055d0e52495c351a2648c8bc8d41b473ee3f734041a74c7f56",
  "ruby:3.3-bookworm": "sha256:ae098d019fd2995e6cb82e16a87529348ba26a7c83ad6189937decc2846b0730",
  "ruby:3.4-bookworm": "sha256:d7c312a48736dd291d7ce043c847f04dfde9bdf7334491ca6a545a4a184395be",
  "ruby:4.0-bookworm": "sha256:862aacfe5415f2dcb399677d9139963ef4cd989140096cf723a91256ae8a9de3",
  // Exact patches, for a repo that pins one the minor's image above isn't: Bundler refuses a Gemfile
  // whose `ruby` names another patch. Read the same way on Nov 27, 2026.
  "ruby:4.0.10-bookworm": "sha256:a74fe73b00b18a1d329486025f4753d4f4b051fa763b8e08a3d0da9d81f26080",
};
const RUBY_MINORS = ["3.2", "3.3", "3.4", "4.0"];
const DEFAULT_RUBY = "3.4";

const read = (tree: string, dir: string, name: string) => (exists(join(tree, dir, name)) ? readText(join(tree, dir, name)) : "");

export interface RubyVersion {
  major: number;
  minor: number;
  patch: number | null;
}

export function parseRubyVersion(text: string | null | undefined): RubyVersion | null {
  if (!text) return null;
  const m =
    text.match(/\bruby\s+(\d+)\.(\d+)(?:\.(\d+))?/i) ??
    text.match(/\bruby:(\d+)\.(\d+)(?:\.(\d+))?(?=-|$)/i) ??
    text.match(/(?:^|\s)(\d+)\.(\d+)(?:\.(\d+))?(?:\s|$)/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: m[3] !== undefined ? Number(m[3]) : null };
}

function formatRubyVersion(v: RubyVersion): string {
  return v.patch !== null ? `${v.major}.${v.minor}.${v.patch}` : `${v.major}.${v.minor}`;
}

function unquoteYaml(s: string): string {
  return s.replace(/^(['"])(.*)\1$/, "$2").trim();
}

function mriVersionToken(raw: string): string | null {
  const v = unquoteYaml(raw.replace(/\s+#.*$/, "")).replace(/^ruby-/, "");
  if (!v || v.includes("$") || /\b(head|jruby|truffleruby|mruby)\b/i.test(v)) return null;
  const m = v.match(/^(\d+\.\d+(?:\.\d+)?)$/);
  return m ? m[1] : null;
}

function extractMatrixRubyVersions(lines: string[], jobStart: number, stepLine: number, key: string): string[] {
  const out: string[] = [];
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const keyRe = new RegExp(`^(\\s*)${escaped}:\\s*(.*)$`);
  for (let i = jobStart + 1; i < stepLine; i++) {
    const m = lines[i].match(keyRe);
    if (!m) continue;
    const indent = m[1].length;
    const rhs = m[2].trim();
    if (rhs.startsWith("[")) {
      const inside = rhs.replace(/^\[/, "").replace(/\].*$/, "");
      for (const item of inside.split(",")) {
        const ver = mriVersionToken(item.trim());
        if (ver) out.push(ver);
      }
      continue;
    }
    if (!rhs) {
      for (let j = i + 1; j < stepLine; j++) {
        const l = lines[j];
        if (!l.trim() || l.trim().startsWith("#")) continue;
        if (l.length - l.trimStart().length <= indent) break;
        const item = l.match(/^\s*-\s*(.+)$/);
        if (!item) continue;
        const ver = mriVersionToken(item[1]);
        if (ver) out.push(ver);
      }
    }
  }
  return out;
}

// Concrete MRI Ruby versions declared by `ruby/setup-ruby` in primary Linux CI workflows.
export function ciRubyVersions(tree: string, ciFiles?: string[]): string[] {
  const files = (
    ciFiles
      ? ciFiles.filter((f) => f.startsWith(".github/workflows/"))
      : exists(join(tree, ".github", "workflows"))
        ? listFiles(join(tree, ".github", "workflows")).filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`)
        : []
  )
    .filter((f) => workflowRank(f) <= 1)
    .sort();
  const out: string[] = [];
  const add = (v: string) => {
    if (!out.includes(v)) out.push(v);
  };
  for (const file of files) {
    const full = join(tree, file);
    if (!exists(full)) continue;
    const lines = readText(full).split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/^\s*ruby-version:\s*(.+?)\s*$/);
      if (!m) continue;
      let job = i;
      while (job > 0 && !/^ {2}[\w-]+:\s*$/.test(lines[job])) job--;
      let nonLinux = false;
      for (let j = job + 1; j < i; j++) {
        const ro = lines[j].match(/^ {4}runs-on:\s*(.+?)\s*$/);
        if (!ro) continue;
        const val = unquoteYaml(ro[1].replace(/\s+#.*$/, ""));
        if (/\b(windows|macos)\b/i.test(val) && !/\b(ubuntu|linux)\b|\$\{\{/i.test(val)) nonLinux = true;
        break;
      }
      if (nonLinux) continue;
      const raw = m[1].replace(/\s+#.*$/, "").trim();
      const matrixRef = raw.match(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/);
      if (matrixRef) {
        for (const v of extractMatrixRubyVersions(lines, job, i, matrixRef[1])) add(v);
        continue;
      }
      const ver = mriVersionToken(raw);
      if (ver) add(ver);
    }
  }
  return out;
}

// The files that pin Ruby's version, the component's own before the repo root's.
function rubyPin(tree: string, dir: string): { file: string; version: string } | null {
  for (const d of [...new Set([dir, "."])]) {
    const at = (f: string) => (d === "." ? f : `${d}/${f}`);
    const rv = read(tree, d, ".ruby-version").trim().replace(/^ruby-/, "");
    if (/^\d+\.\d+/.test(rv)) return { file: at(".ruby-version"), version: rv };
    const tv = read(tree, d, ".tool-versions").match(/^ruby\s+(\d+\.\d+\S*)/m)?.[1];
    if (tv) return { file: at(".tool-versions"), version: tv };
    const gf = read(tree, d, "Gemfile").match(/^\s*ruby\s*\(?\s*["'][~>=<\s]*(\d+\.\d+[\d.]*)["']/m)?.[1];
    if (gf) return { file: at("Gemfile"), version: gf };
  }
  return null;
}

function cmpRuby(a: RubyVersion, b: RubyVersion): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== null && b.patch !== null && a.patch !== b.patch) return a.patch - b.patch;
  return 0;
}

function satisfiesRubyConstraint(actual: RubyVersion, raw: string): boolean {
  const m = raw.trim().match(/^(~>|>=|<=|!=|>|<|=)?\s*(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return true;
  const op = m[1] ?? "=";
  const req: RubyVersion = { major: Number(m[2]), minor: Number(m[3]), patch: m[4] !== undefined ? Number(m[4]) : null };
  switch (op) {
    case "=":
      return actual.major === req.major && actual.minor === req.minor;
    case "!=":
      return actual.major !== req.major || actual.minor !== req.minor;
    case ">=":
      return cmpRuby(actual, req) >= 0;
    case "<=":
      return cmpRuby(actual, req) <= 0;
    case ">":
      return cmpRuby(actual, req) > 0;
    case "<":
      return cmpRuby(actual, req) < 0;
    case "~>": {
      if (cmpRuby(actual, req) < 0) return false;
      const upper: RubyVersion = req.patch !== null ? { major: req.major, minor: req.minor + 1, patch: 0 } : { major: req.major + 1, minor: 0, patch: 0 };
      return cmpRuby(actual, upper) < 0;
    }
    default:
      return true;
  }
}

// Checks whether the Ruby version actually running in the container drifted from what the repo or
// its CI pins (.ruby-version, .tool-versions, Gemfile `ruby`, Gemfile.lock RUBY VERSION, or CI
// ruby-version). Patch differences within the same major.minor are allowed.
export function rubyVersionDrift(tree: string, dir: string, actualRuby: string | null | undefined, ciFiles?: string[]): string | null {
  const actual = parseRubyVersion(actualRuby);
  if (!actual) return null;
  const actualLabel = formatRubyVersion(actual);
  for (const d of [...new Set([dir, "."])]) {
    const at = (f: string) => (d === "." ? f : `${d}/${f}`);
    const rvRaw = read(tree, d, ".ruby-version").trim();
    if (rvRaw) {
      if (/^(jruby|truffleruby|mruby)/i.test(rvRaw)) {
        return `container ran MRI Ruby ${actualLabel}, but ${at(".ruby-version")} pins ${rvRaw}`;
      }
      const rv = parseRubyVersion(rvRaw.replace(/^ruby-/, ""));
      if (rv && (actual.major !== rv.major || actual.minor !== rv.minor)) {
        return `container ran Ruby ${actualLabel}, but ${at(".ruby-version")} pins Ruby ${rvRaw}`;
      }
      if (rv) break;
    }
    const tvRaw = read(tree, d, ".tool-versions").match(/^ruby\s+(\S+)/m)?.[1];
    if (tvRaw) {
      if (/^(jruby|truffleruby|mruby)/i.test(tvRaw)) {
        return `container ran MRI Ruby ${actualLabel}, but ${at(".tool-versions")} pins ${tvRaw}`;
      }
      const tv = parseRubyVersion(tvRaw.replace(/^ruby-/, ""));
      if (tv && (actual.major !== tv.major || actual.minor !== tv.minor)) {
        return `container ran Ruby ${actualLabel}, but ${at(".tool-versions")} pins Ruby ${tvRaw}`;
      }
      if (tv) break;
    }
    const gfLine = read(tree, d, "Gemfile").match(/^\s*ruby\s*(?:\(\s*)?(["'][^"']+["'](?:\s*,\s*["'][^"']+["'])*)/m)?.[1];
    if (gfLine) {
      const reqs = [...gfLine.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]).filter((s) => /\d+\.\d+/.test(s));
      for (const req of reqs) {
        if (!satisfiesRubyConstraint(actual, req)) {
          return `container ran Ruby ${actualLabel}, which does not satisfy ${at("Gemfile")}'s \`ruby "${req}"\``;
        }
      }
      if (reqs.length) break;
    }
  }
  const lockRaw = read(tree, dir, "Gemfile.lock").match(/^RUBY VERSION\s+ruby (\d+\.\d+(?:\.\d+)?)/m)?.[1];
  if (lockRaw) {
    const lv = parseRubyVersion(lockRaw);
    if (lv && (actual.major !== lv.major || actual.minor !== lv.minor)) {
      const lockFile = dir === "." ? "Gemfile.lock" : `${dir}/Gemfile.lock`;
      return `container ran Ruby ${actualLabel}, but ${lockFile} was bundled with Ruby ${lockRaw}`;
    }
  }
  const ciVers = ciRubyVersions(tree, ciFiles);
  if (ciVers.length > 0) {
    const matchesAny = ciVers.some((v) => {
      const cv = parseRubyVersion(v);
      return cv !== null && actual.major === cv.major && actual.minor === cv.minor;
    });
    if (!matchesAny) {
      return `container ran Ruby ${actualLabel}, but CI tests on Ruby ${ciVers.join(", ")}`;
    }
  }
  return null;
}

// The pinned version's image: its exact patch when the table has it, else its minor's; else the
// one Gemfile.lock was resolved on; else CI's Ruby version; else the default. A minor the table
// lacks gets the nearest newer one, or the newest.
export function rubyImage(tree: string, dir: string): string {
  const pinned = rubyPin(tree, dir)?.version;
  const exact = pinned?.match(/^\d+\.\d+\.\d+$/) ? `ruby:${pinned}-bookworm` : null;
  if (exact && RUBY_IMAGES[exact]) return exact;
  const ciVers = ciRubyVersions(tree);
  const ciMatch = ciVers.find((v) => RUBY_MINORS.includes(v.split(".").slice(0, 2).join("."))) ?? ciVers[0];
  const version = pinned ?? read(tree, dir, "Gemfile.lock").match(/^RUBY VERSION\s+ruby (\d+\.\d+)/m)?.[1] ?? ciMatch ?? DEFAULT_RUBY;
  const [maj, min] = version.split(".").map(Number);
  const pick = RUBY_MINORS.find((m) => {
    const [a, b] = m.split(".").map(Number);
    return a > maj || (a === maj && b >= min);
  });
  return `ruby:${pick ?? RUBY_MINORS[RUBY_MINORS.length - 1]}-bookworm`;
}

export function bundleGemfileOfCommand(command: string, env?: Record<string, string>): string {
  const inline = command.match(/(?:^|\s)BUNDLE_GEMFILE=(?:'([^']*)'|"([^"]*)"|(\S+))/);
  if (inline) return inline[1] ?? inline[2] ?? inline[3] ?? "";
  return env?.BUNDLE_GEMFILE ?? "";
}

export function rubyLockfileFor(tree: string, dir: string, bundleGemfile?: string): string | null {
  const lockRel = bundleGemfile ? normalize(`${bundleGemfile}.lock`) : "Gemfile.lock";
  return exists(join(tree, dir, lockRel)) ? lockRel : null;
}

// Gems the component's bundle holds: Gemfile.lock's specs, and the names the Gemfile and gemspecs
// declare, so a gem that commits no lock (as most libraries don't) still shows its test framework.
function gems(tree: string, dir: string): Set<string> {
  const lock = read(tree, dir, "Gemfile.lock");
  const gemspecs = exists(join(tree, dir)) ? readdirSync(join(tree, dir)).filter((f) => f.endsWith(".gemspec")) : [];
  const text = [read(tree, dir, "Gemfile"), ...gemspecs.map((f) => read(tree, dir, f))].join("\n");
  return new Set([
    ...[...lock.matchAll(/^ {4}([\w.-]+) \(/gm)].map((m) => m[1]),
    ...[...text.matchAll(/^\s*(?:gem|\w+\.add_(?:development_|runtime_)?dependency)\s*\(?\s*["']([\w.-]+)["']/gm)].map((m) => m[1]),
  ]);
}

// A tool is in the bundle under any of the gems that ship it: a Gemfile names `rspec`, `rails` or
// `sorbet`, and the lock lists the `rspec-core`, `railties` or `sorbet-static` they pull in.
const FAMILIES = {
  rspec: ["rspec", "rspec-core", "rspec-rails"],
  rails: ["rails", "railties"],
  sorbet: ["sorbet", "sorbet-static", "sorbet-static-and-runtime"],
  minitest: ["minitest", "test-unit"],
};

// The task a Rakefile defines with `Rake::TestTask.new` or `RSpec::Core::RakeTask.new`, named or
// with the class's default name.
function rakeTask(rakefile: string, cls: "Rake::TestTask" | "RSpec::Core::RakeTask"): string | null {
  const m = rakefile.match(cls === "Rake::TestTask" ? /Rake::TestTask\.new\s*(?:\(\s*[:"']([\w:-]+))?/ : /RSpec::Core::RakeTask\.new\s*(?:\(\s*[:"']([\w:-]+))?/);
  if (!m) return null;
  return m[1] ?? (cls === "Rake::TestTask" ? "test" : "spec");
}

const TEST_TASK = /task\s*\(?\s*[:"']test\b|default:\s*:test|default\s*=>\s*:test/;

const RAKE_LINT_ONLY = /^(rubocop|standard|standardrb|lint|style|format|fmt|reek|brakeman|yard|rdoc|docs?)(?::[\w:-]+)?(?:\[.*\])?$/i;
const RAKE_TEST_TASK = /^(?:test|tests|spec|specs|rspec|default|minitest|cucumber|features|unit|integration|all|ci|check|verify|parallel(?:_?(?:test|tests|spec|specs|shard|rspec))?)(?::[\w:-]+)?(?:\[.*\])?$/i;
const RAKE_TASK_NON_TEST_SUB = /:(?:lint|style|rubocop|format|fmt|setup|prepare|app|clean|clobber|docs?|reset|migrate|seed|create|drop|load|install|dummy|env|init|db)(?::[\w:-]+)?$/i;
const BARE_RAKE = /^(?:(?:bundle\s+exec\s+)?(?:(?:\.\/)?bin\/)?rake)(?:\s+(?:-[a-zA-Z]+|--[\w-]+(?:=\S+)?))*$/;
const RAKE_WITH_ARGS = /^((?:bundle\s+exec\s+)?(?:(?:\.\/)?bin\/)?rake)\s+(.+)$/;
const RSPEC_CMD = /^(?:(?:bundle\s+exec\s+)?(?:(?:\.\/)?bin\/)?(?:(?:flatware\s+)?rspec|parallel_rspec))(?:\s|$)/;
const RAILS_TEST_CMD = /^(?:(?:bundle\s+exec\s+)?(?:(?:\.\/)?bin\/)?rails)\s+test(?::[\w:]+)?(?:\s|$)/;
const OTHER_RUBY_TEST = /^(?:bundle\s+exec\s+)?(?:mtest|minitest|cucumber)(?:\s|$)|^(?:bundle\s+exec\s+)?ruby\s+[^\n]*(?:test|spec)/;
const RAKE_NOOP_FLAG = /(?:^|\s)(?:-[TPDVhnW]|--(?:tasks|prereqs|describe|version|help|dry-run|where))(?:\s|=|$)/;
const RSPEC_NOOP_FLAG = /(?:^|\s)(?:-[vh]|--(?:dry-run|version|help|init))(?:\s|=|$)/;
const RAILS_NOOP_FLAG = /(?:^|\s)(?:-[vh]|--(?:version|help))(?:\s|=|$)/;
const CUCUMBER_NOOP_FLAG = /(?:^|\s)(?:-[dvh]|--(?:dry-run|version|help))(?:\s|=|$)/;
const RUBY_NOOP_FLAG = /(?:^|\s)(?:-[cvh]|--(?:version|help))(?:\s|=|$)/;
const NON_HERMETIC_RUBY = /(?:^|[\s/:._=-])(e2e|integration|system|browser|playwright|selenium|cypress|capybara|acceptance|docker|compose|live|benchmark|bench|perf|load)(?:$|[\s/:._=-])/i;

function matchCiRubyCommand(c: CiCommand, hasGemfile: boolean): string | null {
  if (workflowRank(c.file) >= 3 || !isRunnableCiCommand(c.command)) return null;
  const { prefix, body } = splitLeadingEnv(c.command);
  const withPrefix = (cmd: string) => (prefix ? `${prefix} ${cmd}` : cmd);
  const bundleWrap = (cmd: string) => (hasGemfile && !/^(?:bundle\s+exec\s+|(?:\.\/)?bin\/)/.test(cmd) ? `bundle exec ${cmd}` : cmd);
  // Bare `rake` / `bundle exec rake` / `bin/rake`: keep verbatim without appending `test`.
  if (BARE_RAKE.test(body)) {
    if (RAKE_NOOP_FLAG.test(body)) return null;
    return withPrefix(bundleWrap(body));
  }
  const rakeArgs = body.match(RAKE_WITH_ARGS);
  if (rakeArgs) {
    if (RAKE_NOOP_FLAG.test(body)) return null;
    const tokens = rakeArgs[2].trim().split(/\s+/).filter((t) => t && !t.startsWith("-") && !/^[A-Za-z_]\w*=/.test(t));
    if (tokens.length === 0) return withPrefix(bundleWrap(body));
    if (!tokens.some((t) => RAKE_TEST_TASK.test(t) && !RAKE_TASK_NON_TEST_SUB.test(t))) return null;
    return withPrefix(bundleWrap(body));
  }
  if (RSPEC_CMD.test(body)) {
    if (RSPEC_NOOP_FLAG.test(body)) return null;
    return withPrefix(bundleWrap(body));
  }
  if (RAILS_TEST_CMD.test(body)) {
    if (RAILS_NOOP_FLAG.test(body)) return null;
    return withPrefix(bundleWrap(body));
  }
  if (OTHER_RUBY_TEST.test(body)) {
    if (/^(?:bundle\s+exec\s+)?cucumber(?:\s|$)/.test(body) && CUCUMBER_NOOP_FLAG.test(body)) return null;
    if (/^(?:bundle\s+exec\s+)?ruby\s/.test(body) && RUBY_NOOP_FLAG.test(body)) return null;
    return withPrefix(bundleWrap(body));
  }
  return null;
}

function isNonHermeticRuby(cmd: string): boolean {
  const { body } = splitLeadingEnv(cmd);
  // Strip negated RSpec tag exclusions (`--tag ~integration`, `-t ~e2e`) and `--exclude-pattern`.
  const positive = body
    .replace(/(?:^|\s)(?:--tag|-t)(?:\s+|=)['"]?~[^\s'"]+['"]?/g, " ")
    .replace(/(?:^|\s)--exclude-pattern(?:\s+|=)\S+/g, " ");
  return NON_HERMETIC_RUBY.test(positive);
}

interface RubyRunnerInfo {
  runner: string;
  narrow: boolean;
  rakeTasks: string[];
  positionalPaths: string[];
  hasPositiveTag: boolean;
  hasExclusion: boolean;
}

function normRelPath(p: string): string {
  return p.replace(/^['"]|['"]$/g, "").replace(/^\.\//, "").replace(/\/+$/, "");
}

function rubyRunnerInfo(cmd: string): RubyRunnerInfo {
  const { body } = splitLeadingEnv(cmd);
  const core = body.replace(/^bundle\s+exec\s+/, "").replace(/^(?:\.\/)?bin\//, "").trim();
  if (/^(?:(?:flatware\s+)?rspec|parallel_rspec)(?:\s|$)/.test(core)) {
    const rawArgs = core.replace(/^(?:(?:flatware\s+)?rspec|parallel_rspec)\s*/, "");
    const hasExclusion = /(?:^|\s)(?:(?:--tag|-t)(?:\s+|=)['"]?~[^\s'"]+['"]?|--exclude-pattern(?:\s+|=)\S+)/.test(rawArgs);
    const args = rawArgs
      .replace(/(?:^|\s)(?:--tag|-t)(?:\s+|=)['"]?~[^\s'"]+['"]?/g, " ")
      .replace(/(?:^|\s)(?:-f|--format|-o|--out|-r|--require|-I|--order|--seed|--profile|--deprecation-out|--failure-exit-code|--error-exit-code|--exclude-pattern)(?:\s+\S+|=\S+)/g, " ")
      .trim();
    const hasPositiveTag = /(?:^|\s)(?:--tag|-t|-e|--example|-P|--pattern)(?:\s|=|$)/.test(args);
    const positional = args
      .replace(/(?:^|\s)(?:--tag|-t|-e|--example|-P|--pattern)(?:\s+\S+|=\S+)/g, " ")
      .split(/\s+/)
      .filter((t) => t && !t.startsWith("-") && t !== "spec" && t !== "spec/" && t !== "./spec" && t !== "./spec/")
      .map(normRelPath);
    return { runner: "rspec", narrow: hasPositiveTag || positional.length > 0, rakeTasks: [], positionalPaths: positional, hasPositiveTag, hasExclusion };
  }
  if (/^rails\s+test(?::[\w:]+)?(?:\s|$)/.test(core)) {
    if (/^rails\s+test:/.test(core)) return { runner: "rails", narrow: true, rakeTasks: [], positionalPaths: [], hasPositiveTag: false, hasExclusion: false };
    const args = core.replace(/^rails\s+test\s*/, "").trim();
    const positional = args.split(/\s+/).filter((t) => t && !t.startsWith("-") && t !== "test" && t !== "test/").map(normRelPath);
    return { runner: "rails", narrow: positional.length > 0, rakeTasks: [], positionalPaths: positional, hasPositiveTag: false, hasExclusion: false };
  }
  if (/^rake(?:\s|$)/.test(core)) {
    const args = core.replace(/^rake\s*/, "").trim();
    const envScoped = /(?:^|\s)(?:TEST|TESTOPTS|SPEC|FILES)=/.test(args);
    const tokens = args.split(/\s+/).filter((t) => t && !t.startsWith("-") && !/^[A-Za-z_]\w*=/.test(t));
    const fullTask = /^(?:test|tests|spec|specs|rspec|default|all|ci|check|verify)$/i;
    const narrow = envScoped || (tokens.length > 0 && !tokens.every((t) => fullTask.test(t)));
    return { runner: "rake", narrow, rakeTasks: tokens.map((t) => t.toLowerCase()), positionalPaths: [], hasPositiveTag: false, hasExclusion: false };
  }
  if (/^cucumber(?:\s|$)/.test(core)) {
    const args = core.replace(/^cucumber\s*/, "").trim();
    const positional = args.split(/\s+/).filter((t) => t && !t.startsWith("-") && t !== "features" && t !== "features/").map(normRelPath);
    return { runner: "cucumber", narrow: positional.length > 0, rakeTasks: [], positionalPaths: positional, hasPositiveTag: false, hasExclusion: false };
  }
  if (/^ruby\s/.test(core)) return { runner: "ruby", narrow: true, rakeTasks: [], positionalPaths: [], hasPositiveTag: false, hasExclusion: false };
  return { runner: "other", narrow: false, rakeTasks: [], positionalPaths: [], hasPositiveTag: false, hasExclusion: false };
}

export function isRubyTestCommand(cmd: string | undefined): boolean {
  if (!cmd) return false;
  const { body } = splitLeadingEnv(cmd);
  return BARE_RAKE.test(body) || RAKE_WITH_ARGS.test(body) || RSPEC_CMD.test(body) || RAILS_TEST_CMD.test(body) || OTHER_RUBY_TEST.test(body) || /^bundle\s+exec\s+/.test(body);
}

function bundleGemfileOf(c: CiCommand, cmd: string): string {
  return bundleGemfileOfCommand(cmd, c.env);
}

function envKey(env: Record<string, string>): string {
  return Object.keys(env)
    .sort()
    .map((k) => `${k}=${env[k]}`)
    .join("\0");
}

function canonicalRubyCmd(cmd: string): string {
  const { prefix, body } = splitLeadingEnv(cmd);
  const core = body.replace(/^bundle\s+exec\s+/, "").replace(/^(?:\.\/)?bin\//, "").replace(/\s+/g, " ").trim();
  return prefix ? `${prefix.replace(/\s+/g, " ")} ${core}` : core;
}

function subsumesRuby(primary: RubyRunnerInfo, other: RubyRunnerInfo, primaryEnv: Record<string, string>, otherEnv: Record<string, string>): boolean {
  if (envKey(primaryEnv) !== envKey(otherEnv)) return false;
  if (primary.narrow || primary.runner !== other.runner) return false;
  if (primary.hasExclusion && !other.hasExclusion) return false;
  if (primary.runner === "rspec") {
    return !other.hasPositiveTag && other.positionalPaths.every((p) => p === "spec" || p.startsWith("spec/"));
  }
  if (primary.runner === "rails") {
    return other.positionalPaths.every((p) => p === "test" || p.startsWith("test/"));
  }
  if (primary.runner === "cucumber") {
    return other.positionalPaths.every((p) => p === "features" || p.startsWith("features/"));
  }
  if (primary.runner === "rake") {
    if (primary.rakeTasks.length === 0) return other.rakeTasks.length === 0 || other.rakeTasks.every((t) => t === "default");
    return other.rakeTasks.length > 0 && other.rakeTasks.every((t) => primary.rakeTasks.some((p) => t === p || t.startsWith(`${p}:`)));
  }
  return false;
}

function gemfileTargetsOtherComponent(dir: string, gemfile: string, otherComponentPaths: string[]): boolean {
  if (!gemfile || otherComponentPaths.length === 0) return false;
  const resolved = normRelPath(dir === "." ? gemfile : normalize(join(dir, gemfile)));
  return otherComponentPaths.some((p) => p !== "." && (resolved === p || resolved.startsWith(`${p}/`)));
}

function ciRubyTests(steps: CiCommand[], hasGemfile: boolean, tree: string, dir: string, otherComponentPaths: string[] = []): { command: string; source: string; env: Record<string, string> }[] {
  const matched = steps
    .map((c, index) => {
      const command = matchCiRubyCommand(c, hasGemfile);
      if (!command) return null;
      const gemfile = bundleGemfileOf(c, command);
      if (gemfileTargetsOtherComponent(dir, gemfile, otherComponentPaths)) return null;
      return {
        c,
        index,
        command,
        rank: workflowRank(c.file),
        nonHermetic: isNonHermeticRuby(command),
        info: rubyRunnerInfo(command),
        gemfile,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  if (matched.length === 0) {
    const make = tree ? ciMakeTest(steps, tree, dir, /\b(rake|rspec|rails\s+test|minitest)\b/) : null;
    return make ? [{ command: make.command, source: make.source, env: make.env }] : [];
  }
  const bestRank = Math.min(...matched.map((x) => x.rank));
  const inBestRank = matched.filter((x) => x.rank === bestRank);
  const sorted = [...inBestRank].sort(
    (a, b) =>
      Number(a.nonHermetic) - Number(b.nonHermetic) ||
      Number(Boolean(a.gemfile)) - Number(Boolean(b.gemfile)) ||
      Number(a.info.narrow) - Number(b.info.narrow) ||
      a.index - b.index,
  );
  const primary = sorted[0];
  const selected = inBestRank.filter((x) => {
    if (x === primary) return true;
    if (x.c.file !== primary.c.file && primary.rank !== 0) return false;
    if (x.gemfile !== primary.gemfile) return false;
    const sameStep = primary.c.stepLine !== undefined && x.c.stepLine === primary.c.stepLine && x.c.file === primary.c.file;
    if (!sameStep && !primary.nonHermetic && x.nonHermetic) return false;
    if (subsumesRuby(primary.info, x.info, primary.c.env, x.c.env)) return false;
    return true;
  });
  const seen = new Set<string>();
  const out: { command: string; source: string; env: Record<string, string> }[] = [];
  for (const x of selected) {
    const key = `${canonicalRubyCmd(x.command)}\0${envKey(x.c.env)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ command: x.command, source: `${x.c.file}:${x.c.line}`, env: x.c.env });
  }
  return out;
}

function looksLikeUnrunnableRubyTest(cmd: string): boolean {
  const { body } = splitLeadingEnv(cmd);
  if (isNonHermeticRuby(cmd)) return false;
  if (BARE_RAKE.test(body)) return !RAKE_NOOP_FLAG.test(body);
  const rakeArgs = body.match(RAKE_WITH_ARGS);
  if (rakeArgs) {
    if (RAKE_NOOP_FLAG.test(body)) return false;
    const raw = rakeArgs[2].trim();
    if (/\$\{\{|\$/.test(raw)) {
      return !/(?:^|\s)(?:lint|style|rubocop|format|fmt|setup|prepare|app|test_app|clean|docs?|migrate|seed|create|drop|install|db:)/i.test(raw);
    }
    const tokens = raw.split(/\s+/).filter((t) => t && !t.startsWith("-") && !/^[A-Za-z_]\w*=/.test(t));
    return tokens.length === 0 || tokens.some((t) => RAKE_TEST_TASK.test(t) && !RAKE_TASK_NON_TEST_SUB.test(t));
  }
  if (RSPEC_CMD.test(body)) return !RSPEC_NOOP_FLAG.test(body);
  if (RAILS_TEST_CMD.test(body)) return !RAILS_NOOP_FLAG.test(body);
  if (OTHER_RUBY_TEST.test(body)) {
    if (/^(?:bundle\s+exec\s+)?cucumber(?:\s|$)/.test(body) && CUCUMBER_NOOP_FLAG.test(body)) return false;
    if (/^(?:bundle\s+exec\s+)?ruby\s/.test(body) && RUBY_NOOP_FLAG.test(body)) return false;
    return true;
  }
  return false;
}

// Detects when primary CI defines an unrunnable hermetic Ruby test command (such as a dynamic
// matrix expression) that was skipped while a narrower or partial suite passed.
export function ciRubyDiscoveryGap(tree: string, dir: string, executedCommands: string[], ci: CiCommand[]): string | null {
  const steps = ciForPath(ci, tree, dir).filter((c) => workflowRank(c.file) <= 1);
  if (steps.length === 0 || executedCommands.length === 0) return null;
  const unrunnable = steps.filter((c) => !isRunnableCiCommand(c.command) && looksLikeUnrunnableRubyTest(c.command));
  if (unrunnable.length === 0) return null;
  const runnableCi = steps.filter((c) => matchCiRubyCommand(c, true) !== null && !isNonHermeticRuby(c.command));
  const infos = executedCommands.map((cmd) => rubyRunnerInfo(cmd));
  const allNarrow = infos.every((i) => i.narrow);
  const first = unrunnable[0];
  const dynamicGemfileOrRake = /BUNDLE_GEMFILE=.*(?:\$\{\{|\$)|(?:^|\s)rake\s+.*(?:\$\{\{|\$)/.test(first.command);
  if (allNarrow || runnableCi.length > 0 || dynamicGemfileOrRake) {
    return `CI also defines an unrunnable Ruby test step \`${first.command}\` (${first.file}:${first.line}), so passing only the executed command doesn't prove the full CI suite`;
  }
  return null;
}

const NON_HERMETIC_TEST_PATH = /(^|\/)(system|e2e|integration|acceptance|browser|features)\//i;
const RUBY_TEST_DEF = /^\s*(?:def\s+test_\w+|test\s+["'(]|should\s+["'(]|(?:it|specify|example)\s*(?:["'(]|\bdo\b|\{))/m;

// Checks whether the executed test counts and targeted paths plausibly cover the component's
// concrete hermetic Ruby test files.
export function rubyTestCoverageGap(
  tree: string,
  dir: string,
  executed: { command: string; count: number }[],
  otherComponentPaths: string[] = [],
): string | null {
  if (executed.length === 0) return null;
  const totalExecuted = executed.reduce((s, e) => s + e.count, 0);
  if (totalExecuted === 0) return "the test command ran no tests";
  const infos = executed.map((e) => rubyRunnerInfo(e.command));
  if (infos.some((i) => i.hasExclusion)) return null;
  const base = join(tree, dir);
  if (!exists(base)) return null;
  const nestedPrefixes = otherComponentPaths
    .filter((p) => p !== "." && p !== dir && (dir === "." || p.startsWith(`${dir}/`)))
    .map((p) => (dir === "." ? p : p.slice(dir.length + 1)));
  const concreteFiles = listFiles(base).filter((f) => {
    if (!RUBY_TEST.test(f) || NON_HERMETIC_TEST_PATH.test(f)) return false;
    if (nestedPrefixes.some((p) => f === p || f.startsWith(`${p}/`))) return false;
    return RUBY_TEST_DEF.test(readText(join(base, f)));
  });
  if (concreteFiles.length === 0) return null;
  if (concreteFiles.length >= 2 && totalExecuted < concreteFiles.length) {
    return `executed only ${totalExecuted} ${totalExecuted === 1 ? "test" : "tests"} across ${concreteFiles.length} hermetic Ruby test files in ${dir === "." ? "the repo" : dir}, so the full suite may not have run`;
  }
  const allPathTargeted = infos.every((i) => i.narrow && !i.hasPositiveTag && i.positionalPaths.length > 0 && (i.runner === "rspec" || i.runner === "rails" || i.runner === "cucumber"));
  if (allPathTargeted) {
    const targeted = [...new Set(infos.flatMap((i) => i.positionalPaths))];
    const uncovered = concreteFiles.filter((f) => !targeted.some((t) => f === t || f.startsWith(`${t}/`) || t.startsWith(`${f}:`)));
    if (uncovered.length > 0) {
      return `narrow test commands only targeted ${targeted.join(", ")}, leaving ${uncovered.length} other hermetic Ruby test ${uncovered.length === 1 ? "file" : "files"} (${uncovered.slice(0, 3).join(", ")}${uncovered.length > 3 ? ", …" : ""}) unexecuted`;
    }
  }
  return null;
}

function parseRakeDefault(rakefile: string): { deps: string[]; hasBlock: boolean } | null {
  const m = rakefile.match(/^\s*task\s*\(?\s*(?:default:\s*|[:'"]default['"]?\s*=>\s*)([^\n#]+)/m);
  const blockOnly = !m ? rakefile.match(/^\s*task\s*\(?\s*[:'"]default['"]?\s*\)?\s*(?:\bdo\b|\{)/m) : null;
  if (!m && !blockOnly) return null;
  if (blockOnly) return { deps: [], hasBlock: true };
  let rhs = m![1].trim();
  // Capture multi-line array or %i/%w literals when the opening delimiter isn't closed on the same line.
  const openBracket = rhs.match(/^((?:%[iIwW])?[\[\(\{<])[^\]\)\}>]*$/);
  if (openBracket && m!.index !== undefined) {
    const closeFor: Record<string, string> = { "[": "]", "(": ")", "{": "}", "<": ">" };
    const closer = closeFor[openBracket[1].slice(-1)];
    const start = m!.index + m![0].indexOf(openBracket[1]);
    const end = rakefile.indexOf(closer, start + openBracket[1].length);
    if (end !== -1) rhs = rakefile.slice(start, end + 1);
  }
  const hasBlock = /\bdo\b|\{/.test(rhs.replace(/^%[iIwW]\{[^}]*\}/, ""));
  const clean = rhs.replace(/\s*\bdo\b.*$/, "").trim();
  const pct = clean.match(/^%[iIwW][\[\(\{<]([\s\S]*?)[\]\)\}>]/);
  if (pct) return { deps: pct[1].trim().split(/\s+/).filter(Boolean), hasBlock };
  const trimmed = clean.replace(/\s*\{.*$/, "").replace(/\)\s*$/, "").trim();
  const arr = trimmed.match(/^\[([\s\S]*?)\]/);
  if (arr) {
    const deps = [...arr[1].matchAll(/[:'"]?([\w:-]+)['"]?/g)].map((x) => x[1]).filter(Boolean);
    return { deps, hasBlock };
  }
  const single = trimmed.match(/^[:'"]?([\w:-]+)['"]?$/);
  return { deps: single ? [single[1]] : [], hasBlock };
}

// True when `bundle exec rake` runs more than a single plain default task (so narrowing to
// `bundle exec rspec` or `bundle exec rake test` would drop suites, custom options or prerequisites).
function rakeDefaultPrefersBareRake(rakefile: string, rspec: string | undefined, hasSpec: boolean, rspecTask: string | null): boolean {
  const def = parseRakeDefault(rakefile);
  if (!def) return false;
  if (def.hasBlock) return true;
  const nonLint = def.deps.filter((d) => !RAKE_LINT_ONLY.test(d));
  if (nonLint.length >= 2) return true;
  const testTaskCount = [...rakefile.matchAll(/Rake::TestTask\.new\b/g)].length;
  const rspecMatches = [...rakefile.matchAll(/RSpec::Core::RakeTask\.new[^\n]*/g)];
  const rspecHasBlock = rspecMatches.some((x) => /\bdo\b|\{/.test(x[0]));
  if (rspec && hasSpec) {
    if (testTaskCount > 0 || rspecMatches.length > 1 || rspecHasBlock) return true;
    if (nonLint.length === 1 && !(rspecTask === nonLint[0] && rspecMatches.length === 1)) return true;
    return false;
  }
  return testTaskCount > 1;
}

function rubyCommands(tree: string, comp: Component, ctx?: ContractContext): DraftCommand[] {
  const dir = comp.path;
  const g = gems(tree, dir);
  const locked = exists(join(tree, dir, "Gemfile.lock"));
  const hasGemfile = exists(join(tree, dir, "Gemfile")) || locked;
  const from = (name: string) => (locked ? `Gemfile.lock ${name}` : `Gemfile or gemspec ${name}`);
  const inBundle = (family: keyof typeof FAMILIES) => FAMILIES[family].find((n) => g.has(n));
  const has = (f: string) => exists(join(tree, dir, f));
  const rakefile = read(tree, dir, "Rakefile");
  const rspec = inBundle("rspec");
  const rails = inBundle("rails");
  const rspecTask = rakeTask(rakefile, "RSpec::Core::RakeTask");
  const rspecHasBlock = /RSpec::Core::RakeTask\.new[^\n]*(?:\bdo\b|\{)/.test(rakefile);
  const testTask = rakeTask(rakefile, "Rake::TestTask") ?? (TEST_TASK.test(rakefile) ? "test" : null);
  const otherPaths = (ctx?.profile.components ?? []).filter((c) => c.path !== dir).map((c) => c.path);
  const ci = ciRubyTests(ciForPath(ctx?.ci(), tree, dir), hasGemfile, tree, dir, otherPaths);
  const out: DraftCommand[] = [];
  if (ci.length > 0) {
    for (const c of ci) {
      out.push({ kind: "test", command: c.command, source: c.source, reason: "the test command CI runs", tier: "ci", confidence: "declared", env: c.env });
    }
  } else if (g.has("rake") && rakefile && rakeDefaultPrefersBareRake(rakefile, rspec, has("spec"), rspecTask)) {
    out.push({ kind: "test", command: "bundle exec rake", source: "Rakefile", reason: "the Rakefile's default task", tier: "task_runner", confidence: "declared" });
  } else if (rspec && rspecTask && rspecHasBlock && g.has("rake")) {
    out.push({ kind: "test", command: `bundle exec rake ${rspecTask}`, source: "Rakefile", reason: "the Rakefile's RSpec task", tier: "task_runner", confidence: "declared" });
  } else if (rspec && has("spec")) out.push({ kind: "test", command: "bundle exec rspec", source: from(rspec), reason: "RSpec, which the bundle holds" });
  else if (rspec && rspecTask && g.has("rake")) out.push({ kind: "test", command: `bundle exec rake ${rspecTask}`, source: "Rakefile", reason: "the Rakefile's RSpec task" });
  else if (rails && has("bin/rails") && has("config/application.rb")) out.push({ kind: "test", command: "bin/rails test", source: "bin/rails", reason: "the Rails app's test runner" });
  else if (g.has("rake") && testTask) out.push({ kind: "test", command: `bundle exec rake ${testTask}`, source: "Rakefile", reason: "the Rakefile's test task" });
  else if (inBundle("minitest") && has("test")) {
    out.push({ kind: "test", command: `bundle exec ruby -Ilib -Itest -e 'Dir.glob("test/**/{*_test,test_*}.rb").sort.each { |f| require File.expand_path(f) }'`, source: "readiness", reason: "every test file under test/, with the bundle's test framework" });
  }
  if (g.has("standard") && !g.has("rubocop-rails-omakase")) out.push({ kind: "lint", command: "bundle exec standardrb", source: from("standard"), reason: "Standard Ruby, check-only" });
  else if (g.has("rubocop") && has(".rubocop.yml")) out.push({ kind: "lint", command: "bundle exec rubocop", source: ".rubocop.yml", reason: "RuboCop with the repo's config, without autocorrect" });
  if (inBundle("sorbet") && has("sorbet/config")) out.push({ kind: "typecheck", command: "bundle exec srb tc", source: "sorbet/config", reason: "Sorbet with the repo's config" });
  else if (g.has("steep") && has("Steepfile")) out.push({ kind: "typecheck", command: "bundle exec steep check", source: "Steepfile", reason: "Steep with the repo's Steepfile" });
  return out;
}

const ANSI_ESCAPE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;

// Minitest's `239 runs, 615 assertions, 0 failures, 0 errors, 0 skips`, RSpec's `12 examples,
// 1 failure, 2 pending`, test-unit's `5 tests, 9 assertions, 0 failures, 0 errors, 0 pendings,
// 0 omissions`, and Cucumber's `3 scenarios (1 failed, 2 passed)`. Several runs (a Rakefile or
// parallel runner with more than one summary) are summed.
export function rubyTestCounts(output: string): { passed: number; failed: number; total: number } | null {
  const text = output.replace(ANSI_ESCAPE, "").replace(/\r\n?/g, "\n");
  let passed = 0;
  let failed = 0;
  let total = 0;
  let seen = false;
  for (const m of text.matchAll(/^[ \t]*(\d+) (?:runs?|tests?), \d+ assertions?, (\d+) failures?, (\d+) errors?(?:, (\d+) (?:skips?|pendings?))?(?:, (\d+) omissions?)?(?:, \d+ notifications?)?/gm)) {
    seen = true;
    const [n, f, e, s, o] = [m[1], m[2], m[3], m[4] ?? "0", m[5] ?? "0"].map(Number);
    passed += Math.max(0, n - f - e - s - o);
    failed += f + e;
    total += Math.max(n, f + e);
  }
  for (const m of text.matchAll(/^[ \t]*(\d+) examples?, (\d+) failures?([^\n]*)/gm)) {
    seen = true;
    const n = Number(m[1]);
    const f = Number(m[2]);
    const rest = m[3] ?? "";
    const p = Number(rest.match(/,\s*(\d+)\s+pending\b/)?.[1] ?? "0");
    const e = Number(rest.match(/,\s*(\d+)\s+errors?\s+occurred\s+outside\s+of\s+examples\b/)?.[1] ?? "0");
    passed += Math.max(0, n - f - p);
    failed += f + e;
    total += n + e;
  }
  for (const m of text.matchAll(/^[ \t]*(\d+) scenarios?(?:\s*\(([^)]+)\))?[ \t]*$/gm)) {
    seen = true;
    const n = Number(m[1]);
    const details = m[2] ?? "";
    const part = (name: string) => Number(details.match(new RegExp(`\\b(\\d+)\\s+${name}\\b`))?.[1] ?? "0");
    const p = part("passed");
    const f = part("failed") + part("ambiguous") + part("undefined");
    passed += p;
    failed += f;
    total += Math.max(n, p + f);
  }
  const fatalAbort = /^[ \t]*An error occurred while loading \S+/m.test(text) || /^[ \t]*rake aborted![ \t]*$/m.test(text);
  if (seen) {
    if (fatalAbort && failed === 0) return { passed, failed: 1, total: total + 1 };
    return { passed, failed, total };
  }
  if (/^[ \t]*No examples found\.[ \t]*$/m.test(text)) return { passed: 0, failed: 0, total: 0 };
  if (fatalAbort) return { passed: 0, failed: 1, total: 1 };
  return null;
}

const RUBY_TEST = /(^|\/)(test|spec)\/(.*\/)?([^/]*_(test|spec)|test_[^/]*)\.rb$/;
const NOT_SOURCE = /(^|\/)(vendor|node_modules|test|spec|db|config|bin|tmp|log)\//;

const isTest = (f: string) => RUBY_TEST.test(f);
const isSource = (f: string) => f.endsWith(".rb") && !isTest(f) && !NOT_SOURCE.test(f);

// Where a line's code ends: at a `#` comment outside a string (`#{` inside one is interpolation).
function codeEnd(line: string): number {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === "$" || ch === "?") i++;
    else if (ch === "'" || ch === '"') quote = ch;
    else if (ch === "#") return i;
  }
  return line.length;
}

function firstCode(line: string, re: RegExp, end: number): RegExpExecArray | null {
  const g = new RegExp(re.source, "g");
  let m: RegExpExecArray | null;
  while ((m = g.exec(line)) && m.index < end) {
    let quote: string | null = null;
    for (let i = 0; i < m.index; i++) {
      if (quote) {
        if (line[i] === "\\") i++;
        else if (line[i] === quote) quote = null;
      } else if (line[i] === "'" || line[i] === '"') quote = line[i];
    }
    if (!quote) return m;
  }
  return null;
}

const SKIP_LINE = /^(#|=begin|=end|__END__|require(_relative)?\b|load\s|autoload\b|gem\s|source\s|class\s|module\s)/;
const BOUNDARY: Record<string, string> = { "<": "<=", "<=": "<", ">": ">=", ">=": ">" };
const TIMING = /(sleep|timeout|delay|ttl|expires?_in|expires?|retry|retries|backoff|interval)/i;
// A condition that continues on the next line, or a one-line `if a then b end`.
const OPEN_CONDITION = /(&&|\|\||\band|\bor|\bnot|[,(\[{=+\-*\/\\])$|\bthen\b/;

// Fault sites on one line of Ruby. Conditions have no parentheses (`if x`, `unless x`, and the
// modifier `return 0 if x`), a method's last expression is its return value, and `nil` stands in
// for a dropped `raise` or bare `return`. `while` and `until` are left alone: negating a loop
// condition mostly makes a loop that never ends, which only burns the time budget.
export function rubySites(line: string): Omit<Site, "file" | "line">[] {
  const trimmed = line.trim();
  if (!trimmed || SKIP_LINE.test(trimmed)) return [];
  const end = codeEnd(line);
  const code = line.slice(0, end).trimEnd();
  const out: Omit<Site, "file" | "line">[] = [];
  const indent = line.match(/^\s*/)?.[0] ?? "";
  const swap = (at: number, len: number, by: string) => line.slice(0, at) + by + line.slice(at + len);
  const b = firstCode(line, / (<=|>=|<|>) /, end);
  if (b) out.push({ operator: "boundary_flip", before: line, after: swap(b.index, b[0].length, ` ${BOUNDARY[b[1]]} `) });
  const c = firstCode(line, /(?<![\w.:@$])(if|elsif|unless) (?!then\b)/, end);
  if (c) {
    const start = c.index + c[0].length;
    const cond = code.slice(start).trim();
    if (cond && !OPEN_CONDITION.test(cond) && !/\bdo\b|\{\s*\|/.test(cond)) out.push({ operator: "negate_condition", before: line, after: line.slice(0, start) + `!(${cond})` + line.slice(start + code.slice(start).length) });
  }
  const s = firstCode(line, / ([+-]) 1(?![\d._])/, end);
  if (s) out.push({ operator: "shift_by_one", before: line, after: swap(s.index, s[0].length, ` ${s[1] === "+" ? "-" : "+"} 1`) });
  const r = firstCode(line, /\breturn (true|false)\b/, end);
  const flip = (v: string) => (v === "true" ? "false" : "true");
  if (r) out.push({ operator: "swap_return", before: line, after: swap(r.index, r[0].length, `return ${flip(r[1])}`) });
  else if (code.trim() === "true" || code.trim() === "false") out.push({ operator: "swap_return", before: line, after: `${indent}${flip(code.trim())}` });
  if ((/^raise\b/.test(code.trim()) && !/[,(\\]$/.test(code)) || code.trim() === "return") out.push({ operator: "drop_throw_or_return", before: line, after: `${indent}nil` });
  const k = firstCode(line, /(?<![\w.$@:?])(\d+)(?![\w.])/, end);
  if (k && !TIMING.test(code)) {
    const n = Number(k[1]);
    if (Number.isSafeInteger(n)) out.push({ operator: "change_constant", before: line, after: swap(k.index, k[1].length, String(n + 1)) });
  }
  return out.filter((x) => x.after !== x.before);
}

const PERCENT_CLOSE: Record<string, string> = { "(": ")", "[": "]", "{": "}", "<": ">" };

// 0-based lines that hold text rather than code: `=begin` blocks, heredoc bodies, strings and
// %-literals that span lines, and everything after `__END__`.
export function rubyQuoted(text: string): Set<number> {
  const out = new Set<number>();
  const lines = text.split("\n");
  let open: { close: string; nest?: string; depth: number; from: number } | null = null;
  const heredocs: { id: string; squiggly: boolean }[] = [];
  const span = (from: number, to: number) => {
    if (to > from) for (let r = from; r <= to; r++) out.add(r);
  };
  for (let l = 0; l < lines.length; l++) {
    const line = lines[l];
    if (!open && /^__END__\s*$/.test(line)) {
      span(l, lines.length - 1);
      break;
    }
    if (!open && /^=begin\b/.test(line)) {
      for (; l < lines.length && !/^=end\b/.test(lines[l]); l++) out.add(l);
      out.add(l);
      continue;
    }
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (open) {
        if (ch === "\\") i++;
        else if (open.nest && ch === open.nest) open.depth++;
        else if (line.startsWith(open.close, i) && open.depth-- === 0) {
          span(open.from, l);
          open = null;
        }
        continue;
      }
      if (ch === "#") break;
      if (ch === "$" || ch === "?") {
        i++;
        continue;
      }
      const here = line.slice(i).match(/^<<([~-]?)(["'`]?)([A-Za-z_]\w*)\2/);
      if (here && (i === 0 || /[\s(,=]/.test(line[i - 1]))) {
        heredocs.push({ id: here[3], squiggly: here[1] !== "" });
        i += here[0].length - 1;
        continue;
      }
      const pct = line.slice(i).match(/^%[qQwWiIr]?([([{<|!\/])/);
      if (pct && (i === 0 || /[\s(,=\[]/.test(line[i - 1]))) {
        const d = pct[1];
        open = { close: PERCENT_CLOSE[d] ?? d, nest: PERCENT_CLOSE[d] ? d : undefined, depth: 0, from: l };
        i += pct[0].length - 1;
        continue;
      }
      if (ch === "'" || ch === '"') open = { close: ch, depth: 0, from: l };
    }
    while (heredocs.length) {
      const h = heredocs.shift()!;
      for (l++; l < lines.length; l++) {
        out.add(l);
        if ((h.squiggly ? lines[l].trim() : lines[l]) === h.id) break;
      }
    }
  }
  if (open) span(open.from, lines.length - 1);
  return out;
}

const SYNTAX_ALL = `ruby -e 'Dir.glob("**/*.rb").reject { |f| f.start_with?("vendor/", "node_modules/", "tmp/") }.each { |f| RubyVM::InstructionSequence.compile_file(f) }'`;

export const ruby: LanguageDef = {
  id: "ruby",
  label: "Ruby",
  codes: ["ruby"],
  stacks: [
    {
      id: "ruby",
      label: "Ruby",
      kind: "stack",
      tier: "supported",
      files: /\.(rb|rake|erb|gemspec)$|(^|\/)(Gemfile|Rakefile)(\.lock)?$/,
      reason: "runs in the official Ruby image (3.2 to 4.0) the repo's .ruby-version, .tool-versions or Gemfile names; Bundler switches to the version Gemfile.lock was bundled with",
      proof: ["fixtures/ruby-bundler", "Shopify/packwerk@31e5342"],
    },
  ],
  detect: {
    manifests: [{ match: /^Gemfile$/, stack: "ruby", rank: 50 }],
    sources: [{ ext: /\.rb$/, stack: "ruby", rank: 60 }],
    rootApp: { names: ["Gemfile"], stack: "ruby", toolchain: "Ruby", suffix: "ruby", rank: 20 },
    lockfiles: ["Gemfile.lock"],
  },
  ecosystems: [bundler],
  checks: {
    weakening: { isTest: isTest, markers: null },
    lockfiles: { diff: ["Gemfile.lock"], secretScanSkips: [], foreign: null },
    manifestScripts: null,
    tool: /^(bundle|bundler|ruby|rake|rspec|rails|bin\/rails|bin\/rake)$/,
    countedTests: isTest,
    ciTest: (comp, ctx) => {
      const steps = ctx.ci().filter((c) => c.cwd === comp.path && !c.nonLinux).sort((a, b) => workflowRank(a.file) - workflowRank(b.file));
      const hit = ciRubyTests(steps, true, "", comp.path)[0];
      return hit ? { command: hit.command, source: hit.source } : null;
    },
  },
  mutation: {
    isTest,
    isSource,
    covered: (_tree, comp, tests, files) => namedAfter(tests, inComponent(files, comp.path), isSource),
    sites: rubySites,
    quoted: rubyQuoted,
    compileProbe: (comp) => ({ command: SYNTAX_ALL, cwd: comp.path }),
    compileError: (output) => /SyntaxError|syntax errors? found|syntax error,/.test(output),
  },
  replay: {
    classify: () => ({ language: "ruby", packageManager: "bundler" }),
    image: rubyImage,
    images: RUBY_IMAGES,
    doctor: "ruby --version && bundle --version",
    pins: (tree, dir) => {
      const pin = rubyPin(tree, dir);
      return pin ? { found: [pin.file], missing: [] } : { found: [], missing: ["the Ruby version (.ruby-version, or a ruby line in the Gemfile)"] };
    },
    commands: rubyCommands,
    testCounts: rubyTestCounts,
  },
};
