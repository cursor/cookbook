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

export const RUBY_ISOLATION_ROOT = "/tmp/readiness-ruby";

export function rubyIsolationDirs(): string[] {
  return [
    RUBY_ISOLATION_ROOT,
    `${RUBY_ISOLATION_ROOT}/gem-home`,
    `${RUBY_ISOLATION_ROOT}/spec-cache`,
    `${RUBY_ISOLATION_ROOT}/bundle-config`,
    `${RUBY_ISOLATION_ROOT}/bundle-home`,
    `${RUBY_ISOLATION_ROOT}/bundle-cache`,
    `${RUBY_ISOLATION_ROOT}/bundle-plugin`,
  ];
}

// Isolated Ruby/Bundler container environment: redirects GEM_HOME, GEM_PATH, and Bundler
// config/cache away from /usr/local/bundle and $HOME/.gem into an empty per-container directory.
// Leaving BUNDLE_PATH unset lets Ruby's own Gem.default_dir satisfy locked default/bundled gems
// offline (identical to pristine CI at the exact same Ruby version), while `bundle exec` enforces
// strict Gemfile.lock isolation and the post-test probe allowlists every resolved spec directory.
export function rubyContainerEnv(): Record<string, string> {
  return Object.fromEntries([
    ["GEM_HOME", `${RUBY_ISOLATION_ROOT}/gem-home`],
    ["GEM_PATH", `${RUBY_ISOLATION_ROOT}/gem-home`],
    ["GEM_SPEC_CACHE", `${RUBY_ISOLATION_ROOT}/spec-cache`],
    ["BUNDLE_APP_CONFIG", `${RUBY_ISOLATION_ROOT}/bundle-config`],
    ["BUNDLE_USER_HOME", `${RUBY_ISOLATION_ROOT}/bundle-home`],
    ["BUNDLE_USER_CACHE", `${RUBY_ISOLATION_ROOT}/bundle-cache`],
    ["BUNDLE_USER_CONFIG", `${RUBY_ISOLATION_ROOT}/bundle-home/config`],
    ["BUNDLE_USER_PLUGIN", `${RUBY_ISOLATION_ROOT}/bundle-plugin`],
    ["BUNDLE_SILENCE_ROOT_WARNING", "1"],
  ]);
}

export const RUBY_PROBE_COMMAND =
  `printf 'OUTER_RUBYOPT=%s\\nOUTER_RUBYLIB=%s\\nOUTER_GEM_HOME=%s\\nOUTER_GEM_PATH=%s\\nOUTER_BUNDLE_PATH=%s\\n' "\${RUBYOPT:-}" "\${RUBYLIB:-}" "\${GEM_HOME:-}" "\${GEM_PATH:-}" "\${BUNDLE_PATH:-}" && ` +
  `bundle exec ruby -rbundler -e 'puts "RUBY=#{RUBY_VERSION}"; puts "BUNDLER=#{Bundler::VERSION}"; puts "PLATFORM=#{RUBY_PLATFORM}"; puts "BUNDLE_PATH=#{Bundler.bundle_path}"; puts "DEFAULT_DIR=#{Gem.default_dir}"; puts "SPEC_DIRS=#{Bundler.load.specs.map(&:full_gem_path).uniq.join(",")}"'`;

export interface RubyRuntimeProbe {
  ruby: string | null;
  bundler: string | null;
  platform: string | null;
  bundlePath: string | null;
  defaultDir: string | null;
  specDirs: string[];
  outerRubyopt: string;
  outerRubylib: string;
  outerGemHome: string;
  outerGemPath: string;
  outerBundlePath: string;
}

export function parseRubyProbe(output: string | null | undefined): RubyRuntimeProbe | null {
  if (!output) return null;
  const fields = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (/^[A-Z_]+$/.test(key)) fields.set(key, line.slice(idx + 1).trim());
  }
  const ruby = fields.get("RUBY") || null;
  const bundlerVer = fields.get("BUNDLER") || null;
  if (!ruby && !bundlerVer) return null;
  const specDirsRaw = fields.get("SPEC_DIRS") ?? "";
  return {
    ruby,
    bundler: bundlerVer,
    platform: fields.get("PLATFORM") || null,
    bundlePath: fields.get("BUNDLE_PATH") || null,
    defaultDir: fields.get("DEFAULT_DIR") || null,
    specDirs: specDirsRaw ? specDirsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [],
    outerRubyopt: fields.get("OUTER_RUBYOPT") ?? "",
    outerRubylib: fields.get("OUTER_RUBYLIB") ?? "",
    outerGemHome: fields.get("OUTER_GEM_HOME") ?? "",
    outerGemPath: fields.get("OUTER_GEM_PATH") ?? "",
    outerBundlePath: fields.get("OUTER_BUNDLE_PATH") ?? "",
  };
}

export interface GemfileLockInfo {
  bundledWith: string | null;
  platforms: string[];
  rubyVersion: string | null;
}

export function parseGemfileLock(text: string): GemfileLockInfo {
  const bundledWith = text.match(/^BUNDLED WITH\r?\n[ \t]+(\d+\.\d+(?:\.\d+(?:\.[a-z0-9]+)?)?)/m)?.[1] ?? null;
  const rubyVersion = text.match(/^RUBY VERSION\r?\n[ \t]+ruby (\d+\.\d+(?:\.\d+)?)/m)?.[1] ?? null;
  const platforms: string[] = [];
  const platBlock = text.match(/^PLATFORMS\r?\n((?:[ \t]+\S[^\r\n]*(?:\r?\n|$))+)/m)?.[1];
  if (platBlock) {
    for (const line of platBlock.split(/\r?\n/)) {
      const p = line.trim();
      if (p) platforms.push(p);
    }
  }
  return { bundledWith, platforms, rubyVersion };
}

export function parseBundlerVersion(text: string | null | undefined): string | null {
  if (!text) return null;
  return (
    text.match(/\bBundler\s+version\s+(\d+\.\d+(?:\.\d+(?:\.[a-z0-9]+)?)?)/i)?.[1] ??
    text.match(/^(\d+\.\d+\.\d+(?:\.[a-z0-9]+)?)$/)?.[1] ??
    null
  );
}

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

export interface WorkflowEnvEntry {
  name: string;
  raw: string;
  line: number;
  dynamic: boolean;
}

export interface WorkflowStepInfo {
  line: number;
  endLine: number;
  cwd: string | null;
  uses?: string;
  with: Record<string, string>;
  run: { line: number; text: string; cwd: string }[];
  env: Record<string, string>;
  dynamicEnv: WorkflowEnvEntry[];
}

export interface WorkflowJobInfo {
  file: string;
  job: string;
  startLine: number;
  endLine: number;
  nonLinux: boolean;
  services: string[];
  containerImage: string | null;
  matrix: Record<string, string[]>;
  env: Record<string, string>;
  dynamicEnv: WorkflowEnvEntry[];
  steps: WorkflowStepInfo[];
}

const WF_RUN = /^(\s*)(-\s+)?run:\s*(.*)$/;
const WF_WORKDIR = /^\s*(?:-\s+)?working-directory:\s*(.+?)\s*$/;
const WF_ENV = /^(\s*)(?:-\s+)?env:\s*$/;
const WF_VAR = /^\s*([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/;
const wfIndentOf = (l: string) => l.length - l.trimStart().length;
const wfUnquote = (s: string) => s.replace(/^(['"])(.*)\1$/, "$2").trim();

function wfCleanDir(dir: string): string | null {
  const d = wfUnquote(dir.replace(/\s+#.*$/, ""));
  if (!d || d.includes("${{") || d.includes("$")) return null;
  const n = normalize(d).replace(/\/+$/, "");
  return n === "" || n === "." || n === "./" ? "." : n.replace(/^\.\//, "");
}

function wfJobEnd(lines: string[], jobStart: number, jobIndent = 2): number {
  for (let j = jobStart + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (wfIndentOf(l) <= jobIndent) return j;
  }
  return lines.length;
}

function wfReadEnvBlock(lines: string[], at: number, col: number): { literal: Record<string, string>; dynamic: WorkflowEnvEntry[] } {
  const literal: Record<string, string> = {};
  const dynamic: WorkflowEnvEntry[] = [];
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (wfIndentOf(l) <= col) break;
    const m = l.match(WF_VAR);
    if (!m) continue;
    const raw = wfUnquote(m[2].replace(/\s+#.*$/, ""));
    if (!raw) continue;
    if (/[$`|>]/.test(raw.charAt(0)) || raw.includes("$")) {
      dynamic.push({ name: m[1], raw, line: j + 1, dynamic: true });
    } else {
      literal[m[1]] = raw;
    }
  }
  return { literal, dynamic };
}

function wfReadYamlMapping(lines: string[], at: number, col: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (wfIndentOf(l) <= col) break;
    const m = l.match(/^\s*([\w.-]+):\s*(.*?)\s*$/);
    if (!m) continue;
    out[m[1]] = wfUnquote(m[2].replace(/\s+#.*$/, ""));
  }
  return out;
}

function wfParseJobMatrix(lines: string[], jobStart: number, end: number): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const add = (key: string, val: string) => {
    const cleaned = wfUnquote(val.replace(/\s+#.*$/, ""));
    if (!cleaned) return;
    (out[key] ??= []);
    if (!out[key].includes(cleaned)) out[key].push(cleaned);
  };
  for (let i = jobStart + 1; i < end; i++) {
    const m = lines[i].match(/^(\s*)matrix:\s*$/);
    if (!m) continue;
    const matrixIndent = m[1].length;
    for (let j = i + 1; j < end; j++) {
      const l = lines[j];
      if (!l.trim() || l.trim().startsWith("#")) continue;
      const ind = wfIndentOf(l);
      if (ind <= matrixIndent) break;
      const kv = l.match(/^(\s*)([\w-]+):\s*(.*)$/);
      if (!kv) continue;
      const keyIndent = kv[1].length;
      const key = kv[2];
      const rhs = kv[3].trim();
      if (key === "exclude") {
        while (j + 1 < end && (!lines[j + 1].trim() || lines[j + 1].trim().startsWith("#") || wfIndentOf(lines[j + 1]) > keyIndent)) j++;
        continue;
      }
      if (key === "include") {
        for (let k = j + 1; k < end; k++) {
          const il = lines[k];
          if (!il.trim() || il.trim().startsWith("#")) continue;
          if (wfIndentOf(il) <= keyIndent) break;
          const pair = il.match(/^\s*(?:-\s+)?([\w-]+):\s*(.+?)\s*$/);
          if (pair) add(pair[1], pair[2]);
          j = k;
        }
        continue;
      }
      if (rhs.startsWith("[")) {
        const inside = rhs.replace(/^\[/, "").replace(/\].*$/, "");
        for (const item of inside.split(",")) add(key, item.trim());
        continue;
      }
      if (!rhs) {
        for (let k = j + 1; k < end; k++) {
          const il = lines[k];
          if (!il.trim() || il.trim().startsWith("#")) continue;
          if (wfIndentOf(il) <= keyIndent) break;
          const item = il.match(/^\s*-\s*(.+?)\s*$/);
          if (item) add(key, item[1]);
          j = k;
        }
      }
    }
  }
  return out;
}

function wfReadDefaultWorkdir(lines: string[], from: number, to: number, baseIndent: number): string | null {
  for (let j = from; j < to; j++) {
    const l = lines[j];
    if (!l.trim() || l.trim().startsWith("#")) continue;
    if (wfIndentOf(l) === baseIndent && /^\s*defaults:\s*$/.test(l)) {
      for (let k = j + 1; k < to; k++) {
        if (lines[k].trim() && wfIndentOf(lines[k]) <= baseIndent) break;
        if (!/^\s*run:\s*$/.test(lines[k])) continue;
        const runIndent = wfIndentOf(lines[k]);
        for (let r = k + 1; r < to; r++) {
          if (lines[r].trim() && wfIndentOf(lines[r]) <= runIndent) break;
          const m = lines[r].match(WF_WORKDIR);
          if (m) return wfCleanDir(m[1]);
        }
      }
    }
  }
  return null;
}

function wfStepCommands(lines: string[], at: number, keyCol: number, value: string): { line: number; text: string }[] {
  if (!/^[|>][-+]?\s*$/.test(value)) return value.trim() ? [{ line: at + 1, text: wfUnquote(value) }] : [];
  const out: { line: number; text: string }[] = [];
  let pending: { line: number; text: string } | null = null;
  for (let j = at + 1; j < lines.length; j++) {
    const l = lines[j];
    if (l.trim() && wfIndentOf(l) <= keyCol) break;
    const t = l.trim();
    if (!t || t.startsWith("#")) continue;
    if (pending) pending.text += ` ${t.replace(/\\$/, "").trim()}`;
    else pending = { line: j + 1, text: t.replace(/\\$/, "").trim() };
    if (!t.endsWith("\\")) {
      out.push(pending);
      pending = null;
    }
  }
  if (pending) out.push(pending);
  return out;
}

function wfSplitShellCommands(text: string): string[] {
  const parts: string[] = [];
  let quote: "'" | '"' | null = null;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === ";") {
      const seg = text.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    } else if (ch === "&" && text[i + 1] === "&") {
      const seg = text.slice(start, i).trim();
      if (seg) parts.push(seg);
      i++;
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function wfUnwrapSubshell(raw: string): { text: string; subshell: boolean } {
  const s = raw.trim();
  if (!s.startsWith("(") || !s.endsWith(")")) return { text: s, subshell: false };
  let quote: "'" | '"' | null = null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
    } else if (quote === '"') {
      if (ch === "\\") i++;
      else if (ch === '"') quote = null;
    } else if (ch === "\\") {
      i++;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0 && i < s.length - 1) return { text: s, subshell: false };
    }
  }
  return depth === 0 ? { text: s.slice(1, -1).trim(), subshell: true } : { text: s, subshell: false };
}

export function parseWorkflowJobs(tree: string, ciFiles?: string[]): WorkflowJobInfo[] {
  const files = (
    ciFiles
      ? ciFiles.filter((f) => f.startsWith(".github/workflows/"))
      : exists(join(tree, ".github", "workflows"))
        ? listFiles(join(tree, ".github", "workflows")).filter((f) => /\.ya?ml$/.test(f)).map((f) => `.github/workflows/${f}`)
        : []
  ).sort();
  const out: WorkflowJobInfo[] = [];
  for (const file of files) {
    const full = join(tree, file);
    if (!exists(full)) continue;
    const lines = readText(full).split("\n");
    const wfEnv: Record<string, string> = {};
    const wfDynamic: WorkflowEnvEntry[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (/^env:\s*$/.test(lines[i])) {
        const parsed = wfReadEnvBlock(lines, i, 0);
        Object.assign(wfEnv, parsed.literal);
        wfDynamic.push(...parsed.dynamic);
      }
    }
    const wfDefaultDir = wfReadDefaultWorkdir(lines, 0, lines.length, 0);
    let jobsLine = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^jobs:\s*$/.test(lines[i])) {
        jobsLine = i;
        break;
      }
    }
    if (jobsLine === -1) continue;
    let jobIndent = -1;
    for (let i = jobsLine + 1; i < lines.length; i++) {
      const l = lines[i];
      if (!l.trim() || l.trim().startsWith("#")) continue;
      if (wfIndentOf(l) === 0) break;
      if (jobIndent === -1) jobIndent = wfIndentOf(l);
      if (wfIndentOf(l) !== jobIndent) continue;
      const jm = l.match(/^\s*([\w-]+):\s*$/);
      if (!jm) continue;
      const job = jm[1];
      const end = wfJobEnd(lines, i, jobIndent);
      const jobPropIndent = (() => {
        for (let k = i + 1; k < end; k++) {
          if (lines[k].trim() && !lines[k].trim().startsWith("#")) return wfIndentOf(lines[k]);
        }
        return jobIndent + 2;
      })();
      let nonLinux = false;
      const services: string[] = [];
      let containerImage: string | null = null;
      const env: Record<string, string> = { ...wfEnv };
      const dynamicEnv: WorkflowEnvEntry[] = [...wfDynamic];
      let stepsLine = -1;
      for (let k = i + 1; k < end; k++) {
        const kl = lines[k];
        if (!kl.trim() || kl.trim().startsWith("#")) continue;
        if (wfIndentOf(kl) !== jobPropIndent) continue;
        const ro = kl.match(/^\s*runs-on:\s*(.+?)\s*$/);
        if (ro) {
          const val = wfUnquote(ro[1].replace(/\s+#.*$/, ""));
          if (/\b(windows|macos)\b/i.test(val) && !/\b(ubuntu|linux)\b|\$\{\{/i.test(val)) nonLinux = true;
          continue;
        }
        if (/^\s*services:\s*$/.test(kl)) {
          let svcIndent = -1;
          for (let s = k + 1; s < end; s++) {
            const sl = lines[s];
            if (!sl.trim() || sl.trim().startsWith("#")) continue;
            const ind = wfIndentOf(sl);
            if (ind <= jobPropIndent) break;
            if (svcIndent === -1) svcIndent = ind;
            if (ind === svcIndent) {
              const sm = sl.match(/^\s*([\w.-]+):\s*/);
              if (sm && !services.includes(sm[1])) services.push(sm[1]);
            }
          }
          continue;
        }
        const cm = kl.match(/^\s*container:\s*(.*?)\s*$/);
        if (cm) {
          const inline = wfUnquote(cm[1].replace(/\s+#.*$/, ""));
          if (inline) containerImage = inline;
          else {
            const map = wfReadYamlMapping(lines, k, jobPropIndent);
            if (map.image) containerImage = map.image;
          }
          continue;
        }
        if (/^\s*env:\s*$/.test(kl)) {
          const parsed = wfReadEnvBlock(lines, k, jobPropIndent);
          Object.assign(env, parsed.literal);
          dynamicEnv.push(...parsed.dynamic);
          continue;
        }
        if (/^\s*steps:\s*$/.test(kl)) stepsLine = k;
      }
      const jobDefaultDir = wfReadDefaultWorkdir(lines, i + 1, end, jobPropIndent) ?? wfDefaultDir ?? ".";
      const matrix = wfParseJobMatrix(lines, i, end);
      const steps: WorkflowStepInfo[] = [];
      if (stepsLine !== -1) {
        let stepDashIndent = -1;
        for (let k = stepsLine + 1; k < end; k++) {
          const kl = lines[k];
          if (!kl.trim() || kl.trim().startsWith("#")) continue;
          const ind = wfIndentOf(kl);
          if (ind <= jobPropIndent) break;
          if (stepDashIndent === -1 && /^\s*-\s/.test(kl)) stepDashIndent = ind;
          if (ind !== stepDashIndent || !/^\s*-\s/.test(kl)) continue;
          let sEnd = end;
          for (let n = k + 1; n < end; n++) {
            const nl = lines[n];
            if (!nl.trim() || nl.trim().startsWith("#")) continue;
            const nInd = wfIndentOf(nl);
            if (nInd < stepDashIndent || (nInd === stepDashIndent && /^\s*-\s/.test(nl))) {
              sEnd = n;
              break;
            }
          }
          const keyCol = stepDashIndent + 2;
          let cwd: string | null = jobDefaultDir;
          let uses: string | undefined;
          let withMap: Record<string, string> = {};
          const stepLitEnv: Record<string, string> = {};
          const stepDynEnv: WorkflowEnvEntry[] = [];
          const runCmds: { line: number; text: string; cwd: string }[] = [];
          for (let s = k; s < sEnd; s++) {
            const sl = lines[s];
            const isFirst = s === k;
            const atKey = isFirst || wfIndentOf(sl) === keyCol;
            if (!atKey) continue;
            const wd = sl.match(WF_WORKDIR);
            if (wd && (!isFirst || /^\s*-\s+working-directory:/.test(sl))) cwd = wfCleanDir(wd[1]);
            const um = sl.match(/^\s*(?:-\s+)?uses:\s*(.+?)\s*$/);
            if (um) uses = wfUnquote(um[1].replace(/\s+#.*$/, ""));
            if (/^\s*(?:-\s+)?with:\s*$/.test(sl)) withMap = wfReadYamlMapping(lines, s, keyCol);
            if (WF_ENV.test(sl)) {
              const parsed = wfReadEnvBlock(lines, s, keyCol);
              Object.assign(stepLitEnv, parsed.literal);
              stepDynEnv.push(...parsed.dynamic);
            }
          }
          for (let s = k; s < sEnd; s++) {
            const sl = lines[s];
            const isFirst = s === k;
            const atKey = isFirst || wfIndentOf(sl) === keyCol;
            if (!atKey) continue;
            const rm = sl.match(WF_RUN);
            if (rm && cwd !== null) {
              let curCwd: string | null = cwd;
              for (const c of wfStepCommands(lines, s, keyCol, rm[3])) {
                if (curCwd === null) break;
                const { text: lineText, subshell } = wfUnwrapSubshell(c.text);
                let localCwd: string = curCwd;
                for (const part of wfSplitShellCommands(lineText)) {
                  const cd = part.match(/^\(?\s*cd\s+(.+)$/);
                  if (cd) {
                    const target = wfUnquote(cd[1].trim());
                    const next: string | null = !target || target === "-" || target.startsWith("-") ? null : wfCleanDir(join(localCwd, target));
                    if (next === null) {
                      if (!subshell) curCwd = null;
                      break;
                    }
                    localCwd = next;
                    if (!subshell) curCwd = next;
                    continue;
                  }
                  runCmds.push({ line: c.line, text: part, cwd: localCwd });
                }
              }
            }
          }
          steps.push({ line: k + 1, endLine: sEnd, cwd, ...(uses ? { uses } : {}), with: withMap, run: runCmds, env: stepLitEnv, dynamicEnv: stepDynEnv });
        }
      }
      out.push({ file, job, startLine: i + 1, endLine: end, nonLinux, services, containerImage, matrix, env, dynamicEnv, steps });
    }
  }
  return out;
}

export interface CiRubyPinInfo {
  versions: string[];
  unresolvedVersions: string[];
  bundlerPins: string[];
}

function readLocalActionRubyVersions(tree: string, uses: string): { versions: string[]; unresolved: string[]; bundlers: string[] } {
  const versions: string[] = [];
  const unresolved: string[] = [];
  const bundlers: string[] = [];
  if (!uses.startsWith("./")) return { versions, unresolved, bundlers };
  const base = join(tree, uses.slice(2));
  const actionFile = exists(join(base, "action.yml")) ? join(base, "action.yml") : exists(join(base, "action.yaml")) ? join(base, "action.yaml") : null;
  if (!actionFile) return { versions, unresolved, bundlers };
  const text = readText(actionFile);
  for (const m of text.matchAll(/^\s*ruby-version:\s*(.+?)\s*$/gm)) {
    const raw = unquoteYaml(m[1].replace(/\s+#.*$/, ""));
    const ver = mriVersionToken(raw);
    if (ver) versions.push(ver);
    else if (raw) unresolved.push(raw);
  }
  for (const m of text.matchAll(/^\s*bundler:\s*(.+?)\s*$/gm)) {
    const raw = unquoteYaml(m[1].replace(/\s+#.*$/, ""));
    if (raw && raw.toLowerCase() !== "gemfile.lock" && raw.toLowerCase() !== "default") bundlers.push(raw);
  }
  return { versions, unresolved, bundlers };
}

function extractRubyPinsFromJobs(tree: string, jobs: WorkflowJobInfo[]): CiRubyPinInfo {
  const versions: string[] = [];
  const unresolvedVersions: string[] = [];
  const bundlerPins: string[] = [];
  const addVer = (v: string) => {
    if (!versions.includes(v)) versions.push(v);
  };
  const addUnresolved = (v: string) => {
    if (!unresolvedVersions.includes(v)) unresolvedVersions.push(v);
  };
  const addBundler = (v: string) => {
    if (!bundlerPins.includes(v)) bundlerPins.push(v);
  };
  for (const job of jobs) {
    if (job.containerImage) {
      const cm = job.containerImage.match(/(?:^|\/)ruby:(\d+\.\d+(?:\.\d+)?)(?=-|$)/i);
      if (cm) addVer(cm[1]);
    }
    for (const step of job.steps) {
      if (step.uses?.startsWith("./")) {
        const local = readLocalActionRubyVersions(tree, step.uses);
        for (const v of local.versions) addVer(v);
        for (const u of local.unresolved) addUnresolved(u);
        for (const b of local.bundlers) addBundler(b);
      }
      const rvRaw = step.with["ruby-version"];
      if (rvRaw) {
        const matrixRef = rvRaw.match(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/);
        if (matrixRef) {
          const vals = job.matrix[matrixRef[1]] ?? [];
          let found = false;
          for (const val of vals) {
            const ver = mriVersionToken(val);
            if (ver) {
              addVer(ver);
              found = true;
            } else {
              addUnresolved(val);
            }
          }
          if (!found && vals.length === 0) addUnresolved(rvRaw);
        } else {
          const ver = mriVersionToken(rvRaw);
          if (ver) addVer(ver);
          else addUnresolved(rvRaw);
        }
      }
      const rvf = step.with["ruby-version-file"];
      if (rvf && !rvf.includes("$")) {
        const rel = step.cwd && step.cwd !== "." && !exists(join(tree, rvf)) ? join(step.cwd, rvf) : rvf;
        const content = exists(join(tree, rel)) ? readText(join(tree, rel)).trim() : "";
        const ver = mriVersionToken(content);
        if (ver) addVer(ver);
        else if (content) addUnresolved(content);
      }
      const bundlerRaw = step.with["bundler"];
      if (bundlerRaw) {
        const clean = bundlerRaw.trim();
        if (clean && clean.toLowerCase() !== "gemfile.lock" && clean.toLowerCase() !== "default") {
          const matrixRef = clean.match(/\$\{\{\s*matrix\.([\w-]+)\s*\}\}/);
          if (matrixRef) {
            for (const val of job.matrix[matrixRef[1]] ?? []) addBundler(val);
          } else {
            addBundler(clean);
          }
        }
      }
    }
  }
  return { versions, unresolvedVersions, bundlerPins };
}

export function ciRubyPinInfo(tree: string, ciFiles?: string[], dir?: string): CiRubyPinInfo {
  const jobs = parseWorkflowJobs(tree, ciFiles).filter((j) => workflowRank(j.file) <= 1 && !j.nonLinux);
  if (dir && dir !== ".") {
    const scoped = jobs.filter((j) =>
      j.steps.some((s) => s.cwd === dir || s.run.some((r) => r.cwd === dir)),
    );
    if (scoped.length > 0) return extractRubyPinsFromJobs(tree, scoped);
  }
  return extractRubyPinsFromJobs(tree, jobs);
}

// Concrete MRI Ruby versions declared by `ruby/setup-ruby` or `container: ruby:...` in primary Linux CI workflows.
export function ciRubyVersions(tree: string, ciFiles?: string[]): string[] {
  return ciRubyPinInfo(tree, ciFiles).versions;
}

function miseRubyVersion(tree: string, dir: string): { file: string; version: string } | null {
  for (const name of [".mise.toml", "mise.toml"]) {
    const text = read(tree, dir, name);
    if (!text) continue;
    const m = text.match(/^\s*ruby\s*=\s*["']([^"']+)["']/m);
    if (m) return { file: dir === "." ? name : `${dir}/${name}`, version: m[1].trim() };
  }
  return null;
}

function gemspecRubyReqs(tree: string, dir: string): { file: string; reqs: string[] }[] {
  const full = join(tree, dir);
  if (!exists(full)) return [];
  const out: { file: string; reqs: string[] }[] = [];
  for (const f of readdirSync(full).filter((n) => n.endsWith(".gemspec")).sort()) {
    const text = read(tree, dir, f);
    const m = text.match(/required_ruby_version\s*=\s*([^\n#]+)/);
    if (!m) continue;
    const reqs = [...m[1].matchAll(/["']([^"']+)["']/g)].map((x) => x[1]).filter((s) => /\d+\.\d+/.test(s));
    if (reqs.length) out.push({ file: dir === "." ? f : `${dir}/${f}`, reqs });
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
    const mise = miseRubyVersion(tree, d);
    if (mise && /^\d+\.\d+/.test(mise.version.replace(/^ruby-/, ""))) return { file: mise.file, version: mise.version.replace(/^ruby-/, "") };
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

function satisfiesRubyConstraint(actual: RubyVersion, raw: string, strictPatch = false): boolean {
  const m = raw.trim().match(/^(~>|>=|<=|!=|>|<|=)?\s*(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return true;
  const op = m[1] ?? "=";
  const req: RubyVersion = { major: Number(m[2]), minor: Number(m[3]), patch: m[4] !== undefined ? Number(m[4]) : null };
  switch (op) {
    case "=":
      if (actual.major !== req.major || actual.minor !== req.minor) return false;
      if (strictPatch && req.patch !== null && actual.patch !== null) return actual.patch === req.patch;
      return true;
    case "!=":
      if (req.patch !== null && actual.patch !== null) return actual.major !== req.major || actual.minor !== req.minor || actual.patch !== req.patch;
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

export interface RubyVersionDriftOptions {
  requirePin?: boolean;
  strictPatch?: boolean;
  lockfile?: string;
}

// Checks whether the Ruby version actually running in the container matches what the repo and its
// CI pin (.ruby-version, .tool-versions, .mise.toml, Gemfile `ruby`, gemspec `required_ruby_version`,
// Gemfile.lock RUBY VERSION, or CI `ruby-version` / `ruby-version-file` / `container: ruby:...`).
// When CI pins minor-only (e.g. "4.0"), patch differences within that minor are allowed; when CI
// or a standalone repo pins an exact patch (e.g. "3.4.2"), strictPatch requires an exact patch match.
export function rubyVersionDrift(
  tree: string,
  dir: string,
  actualRuby: string | null | undefined,
  ciFiles?: string[],
  opts: RubyVersionDriftOptions = {},
): string | null {
  const strictPatch = opts.strictPatch ?? true;
  const actual = parseRubyVersion(actualRuby);
  if (!actual) return opts.requirePin ? "container Ruby version could not be verified against repo or CI pins" : null;
  const actualLabel = formatRubyVersion(actual);
  const ciInfo = ciRubyPinInfo(tree, ciFiles, dir);
  const ciVers = ciInfo.versions;
  const ciAllowsMinorOnly = ciVers.some((v) => {
    const cv = parseRubyVersion(v);
    return cv !== null && cv.patch === null && actual.major === cv.major && actual.minor === cv.minor;
  });
  let sawPin = ciVers.length > 0;

  for (const d of [...new Set([dir, "."])]) {
    const at = (f: string) => (d === "." ? f : `${d}/${f}`);
    const rvRaw = read(tree, d, ".ruby-version").trim();
    if (rvRaw) {
      sawPin = true;
      if (/^(jruby|truffleruby|mruby)/i.test(rvRaw)) {
        return `container ran MRI Ruby ${actualLabel}, but ${at(".ruby-version")} pins ${rvRaw}`;
      }
      const rv = parseRubyVersion(rvRaw.replace(/^ruby-/, ""));
      if (rv) {
        if (actual.major !== rv.major || actual.minor !== rv.minor) {
          return `container ran Ruby ${actualLabel}, but ${at(".ruby-version")} pins Ruby ${rvRaw}`;
        }
        if (strictPatch && !ciAllowsMinorOnly && rv.patch !== null && actual.patch !== null && actual.patch !== rv.patch) {
          return `container ran Ruby ${actualLabel}, but ${at(".ruby-version")} pins exact Ruby ${rvRaw}`;
        }
        break;
      }
    }
    const tvRaw = read(tree, d, ".tool-versions").match(/^ruby\s+(\S+)/m)?.[1];
    if (tvRaw) {
      sawPin = true;
      if (/^(jruby|truffleruby|mruby)/i.test(tvRaw)) {
        return `container ran MRI Ruby ${actualLabel}, but ${at(".tool-versions")} pins ${tvRaw}`;
      }
      const tv = parseRubyVersion(tvRaw.replace(/^ruby-/, ""));
      if (tv) {
        if (actual.major !== tv.major || actual.minor !== tv.minor) {
          return `container ran Ruby ${actualLabel}, but ${at(".tool-versions")} pins Ruby ${tvRaw}`;
        }
        if (strictPatch && !ciAllowsMinorOnly && tv.patch !== null && actual.patch !== null && actual.patch !== tv.patch) {
          return `container ran Ruby ${actualLabel}, but ${at(".tool-versions")} pins exact Ruby ${tvRaw}`;
        }
        break;
      }
    }
    const mise = miseRubyVersion(tree, d);
    if (mise) {
      sawPin = true;
      if (/^(jruby|truffleruby|mruby)/i.test(mise.version)) {
        return `container ran MRI Ruby ${actualLabel}, but ${mise.file} pins ${mise.version}`;
      }
      const mv = parseRubyVersion(mise.version.replace(/^ruby-/, ""));
      if (mv) {
        if (actual.major !== mv.major || actual.minor !== mv.minor) {
          return `container ran Ruby ${actualLabel}, but ${mise.file} pins Ruby ${mise.version}`;
        }
        if (strictPatch && !ciAllowsMinorOnly && mv.patch !== null && actual.patch !== null && actual.patch !== mv.patch) {
          return `container ran Ruby ${actualLabel}, but ${mise.file} pins exact Ruby ${mise.version}`;
        }
        break;
      }
    }
    const gfLine = read(tree, d, "Gemfile").match(/^\s*ruby\s*(?:\(\s*)?(["'][^"']+["'](?:\s*,\s*["'][^"']+["'])*)/m)?.[1];
    if (gfLine) {
      const reqs = [...gfLine.matchAll(/["']([^"']+)["']/g)].map((m) => m[1]).filter((s) => /\d+\.\d+/.test(s));
      if (reqs.length) sawPin = true;
      for (const req of reqs) {
        if (!satisfiesRubyConstraint(actual, req, strictPatch && !ciAllowsMinorOnly)) {
          return `container ran Ruby ${actualLabel}, which does not satisfy ${at("Gemfile")}'s \`ruby "${req}"\``;
        }
      }
      if (reqs.length) break;
    }
    for (const gs of gemspecRubyReqs(tree, d)) {
      for (const req of gs.reqs) {
        if (!satisfiesRubyConstraint(actual, req, false)) {
          return `container ran Ruby ${actualLabel}, which does not satisfy ${gs.file}'s \`required_ruby_version\` (${req})`;
        }
      }
    }
  }
  const lockName = opts.lockfile ?? "Gemfile.lock";
  const lockRaw = parseGemfileLock(read(tree, dir, lockName)).rubyVersion;
  if (lockRaw) {
    sawPin = true;
    const lv = parseRubyVersion(lockRaw);
    if (lv) {
      const lockFile = dir === "." ? lockName : `${dir}/${lockName}`;
      if (actual.major !== lv.major || actual.minor !== lv.minor) {
        return `container ran Ruby ${actualLabel}, but ${lockFile} was bundled with Ruby ${lockRaw}`;
      }
      if (strictPatch && !ciAllowsMinorOnly && lv.patch !== null && actual.patch !== null && actual.patch !== lv.patch) {
        return `container ran Ruby ${actualLabel}, but ${lockFile} was bundled with exact Ruby ${lockRaw}`;
      }
    }
  }
  if (ciVers.length > 0) {
    const matchesAny = ciVers.some((v) => {
      const cv = parseRubyVersion(v);
      if (!cv) return false;
      if (actual.major !== cv.major || actual.minor !== cv.minor) return false;
      if (strictPatch && cv.patch !== null && actual.patch !== null) return actual.patch === cv.patch;
      return true;
    });
    if (!matchesAny) {
      return `container ran Ruby ${actualLabel}, but CI tests on Ruby ${ciVers.join(", ")}`;
    }
  } else if (ciInfo.unresolvedVersions.length > 0) {
    return `CI declares a non-MRI or dynamic Ruby version (${ciInfo.unresolvedVersions.join(", ")}) that container Ruby ${actualLabel} cannot verify`;
  }
  if (opts.requirePin && !sawPin) {
    return `no Ruby version pin exists in the repo or CI workflows, so container Ruby ${actualLabel} is not provably equivalent to CI`;
  }
  return null;
}

function normalizeRubyPlatform(platform: string): string {
  const lower = platform.toLowerCase();
  if (/^(?:aarch64|arm64)-linux/.test(lower)) return "aarch64-linux";
  if (/^(?:x86_64|amd64)-linux/.test(lower)) return "x86_64-linux";
  return lower;
}

export function rubyPlatformCompatible(platforms: string[], containerPlatform?: string | null): string | null {
  if (platforms.length === 0) {
    return "Gemfile.lock declares no PLATFORMS, so cross-platform gem resolution cannot be verified";
  }
  const hasRuby = platforms.some((p) => p === "ruby");
  const hasLinuxX64 = platforms.some((p) => /^x86_64-linux(?:$|-)/.test(p));
  if (!hasRuby && !hasLinuxX64) {
    return `Gemfile.lock PLATFORMS (${platforms.join(", ")}) does not include x86_64-linux or ruby, so container resolution may not match Linux CI`;
  }
  if (containerPlatform) {
    const norm = normalizeRubyPlatform(containerPlatform);
    const matchesContainer = hasRuby || platforms.some((p) => normalizeRubyPlatform(p) === norm || p.startsWith(`${norm}-`));
    if (!matchesContainer) {
      return `container platform (${norm}) is not listed in Gemfile.lock PLATFORMS (${platforms.join(", ")}), so gem resolution may differ from CI`;
    }
  }
  return null;
}

function dirHasEntries(path: string): boolean {
  if (!exists(path)) return false;
  try {
    return readdirSync(path).length > 0;
  } catch {
    return false;
  }
}

export function rubyStaticHygieneGap(tree: string, dir: string): string | null {
  for (const d of [...new Set([dir, "."])]) {
    const at = (f: string) => (d === "." ? f : `${d}/${f}`);
    if (dirHasEntries(join(tree, d, "vendor", "bundle"))) {
      return `committed ${at("vendor/bundle")} exists in the checkout, so container gem state may differ from a clean CI install`;
    }
    if (dirHasEntries(join(tree, d, "vendor", "cache"))) {
      return `committed ${at("vendor/cache")} exists in the checkout, so container gem installation may use cached gems rather than a clean CI resolution`;
    }
    if (exists(join(tree, d, ".bundle", "config"))) {
      return `committed ${at(".bundle/config")} exists in the checkout; container isolation overrides Bundler app config so behavior may diverge from CI`;
    }
  }
  return null;
}

const SERVICE_ACTION = /\b(postgres|postgresql|mysql|mariadb|redis|mongo|mongodb|memcached|elasticsearch|opensearch|rabbitmq|kafka|clickhouse|localstack|minio|docker\/setup-)\b/i;
const UNMODELED_SETUP_RUN =
  /\b(?:docker[\s-]+compose\b|service\s+\S+\s+start\b|systemctl\s+start\b|pg_ctl\b|redis-server\b|mysqld\b|mongod\b|memcached\b|(?:rails|rake)\s+db:(?:prepare|create|migrate|schema:load|structure:load|seed|reset|setup|test:prepare)\b|rake\s+(?:compile|build|test_app|dummy)\b|(?:^|\/)bin\/setup\b|apt(?:-get)?\s+install\b|apk\s+add\b|(?:yum|dnf)\s+install\b|psql\b|createdb\b|mysql\s|sqlite3\s|cmake\b|cargo\s+build\b|(?:yarn|npm|pnpm)\s+(?:run\s+)?build\b|bundle\s+config\s+(?:set\s+)?(?:--(?:local|global)\s+)?(?:without|with|path|gemfile|frozen|deployment|local)\b|bundle\s+install\b[^\n]*(?:--without|--with|--gemfile|--local|--path))|(?:^|\s)(?:cp|mv|ln\s+-s)\s+\S+\s+\S*config\//i;
const IGNORED_CI_ENV = /^(?:CI|GITHUB_|ACTIONS_|RUNNER_|FORCE_COLOR|NO_COLOR|CLICOLOR|TERM|HOME|PATH)$/;
const UNSUPPORTED_CI_CONFIGS = [
  ".circleci/config.yml",
  ".gitlab-ci.yml",
  ".travis.yml",
  ".buildkite/pipeline.yml",
  ".buildkite/pipeline.yaml",
  "Jenkinsfile",
  "azure-pipelines.yml",
];

function jobMatchesRubyComponent(
  job: WorkflowJobInfo,
  dir: string,
  testRuns: { command: string; source: string; tier?: string }[],
): boolean {
  for (const t of testRuns) {
    if (t.tier !== "ci") continue;
    const m = t.source.match(/^(.+):(\d+)$/);
    if (!m) continue;
    const line = Number(m[2]);
    if (m[1] === job.file && line >= job.startLine && line <= job.endLine) return true;
  }
  return job.steps.some((s) =>
    s.run.some((r) => r.cwd === dir && (isRubyTestCommand(r.text) || /\bbundle\s+(?:install|exec)\b/.test(r.text))),
  );
}

function isTrivialMatrixGemfile(name: string, raw: string, job: WorkflowJobInfo, activeGemfile: string): boolean {
  if (name !== "BUNDLE_GEMFILE") return false;
  const m = raw.match(/^\$\{\{\s*matrix\.([\w-]+)\s*\}\}$/);
  if (!m) return false;
  const vals = job.matrix[m[1]] ?? [];
  if (vals.length !== 1) return false;
  const want = activeGemfile || "Gemfile";
  return vals[0] === want;
}

export function ciRubyDivergence(
  tree: string,
  dir: string,
  testRuns: { command: string; source: string; tier?: string; env?: Record<string, string> }[],
  ciFiles?: string[],
  activeGemfile = "",
  actualBundler?: string | null,
): string | null {
  const jobs = parseWorkflowJobs(tree, ciFiles).filter((j) => workflowRank(j.file) <= 1 && !j.nonLinux);
  if (jobs.length === 0) {
    const otherCi = UNSUPPORTED_CI_CONFIGS.find((f) => exists(join(tree, f)));
    if (otherCi) {
      return `repo uses ${otherCi}, whose Ruby version, services, and setup steps the container cannot verify for CI equivalence`;
    }
    return null;
  }
  const matching = jobs.filter((j) => jobMatchesRubyComponent(j, dir, testRuns));
  if (matching.length === 0) {
    if (testRuns.every((t) => t.tier !== "ci")) {
      const anyRubyCi = jobs.some((j) =>
        j.steps.some(
          (s) =>
            (s.uses && /ruby\/setup-ruby/i.test(s.uses)) ||
            s.run.some((r) => r.cwd === dir && /\b(bundle|rake|rspec|rails\s+test|minitest)\b/.test(r.text)),
        ),
      );
      if (anyRubyCi) {
        return `primary Linux CI runs Ruby steps for ${dir === "." ? "the repo" : dir}, but the container ran a convention fallback command instead of CI's test command`;
      }
    }
    return null;
  }

  for (const job of matching) {
    if (job.services.length > 0) {
      return `CI job \`${job.job}\` (${job.file}:${job.startLine}) declares services (${job.services.join(", ")}) that the container does not run`;
    }
    if (job.containerImage && !/^(?:docker\.io\/)?(?:library\/)?ruby:/i.test(job.containerImage)) {
      return `CI job \`${job.job}\` (${job.file}:${job.startLine}) runs in custom container image \`${job.containerImage}\`, which may differ from the audit's Ruby image`;
    }
    const jobPins = extractRubyPinsFromJobs(tree, [job]);
    for (const bp of jobPins.bundlerPins) {
      if (!actualBundler || bp !== actualBundler) {
        return `CI job \`${job.job}\` (${job.file}:${job.startLine}) pins Bundler \`${bp}\` via setup-ruby, which does not match container Bundler ${actualBundler ?? "unknown"}`;
      }
    }
    for (const [k, v] of Object.entries(job.env)) {
      if (
        /^BUNDLE_(?:WITHOUT|WITH|PATH|LOCAL__|CONFIG|MIRROR__)/.test(k) ||
        /^GEM_(?:HOME|PATH|SPEC_CACHE)$/.test(k)
      ) {
        return `CI job \`${job.job}\` sets \`${k}=${v}\` (${job.file}:${job.startLine}), which changes Bundler/gem resolution compared to the container install`;
      }
    }
    for (const dyn of job.dynamicEnv) {
      if (isTrivialMatrixGemfile(dyn.name, dyn.raw, job, activeGemfile)) continue;
      return `CI sets dynamic environment variable \`${dyn.name}\` (${job.file}:${dyn.line}) that the container cannot reproduce`;
    }

    let lastTestStepIdx = -1;
    for (let si = 0; si < job.steps.length; si++) {
      const step = job.steps[si];
      const matchesTest = testRuns.some((t) => {
        if (t.tier !== "ci") return false;
        const m = t.source.match(/^(.+):(\d+)$/);
        if (!m || m[1] !== job.file) return false;
        const line = Number(m[2]);
        return line >= step.line && line <= step.endLine;
      });
      if (matchesTest) {
        lastTestStepIdx = si;
        for (const dyn of step.dynamicEnv) {
          if (isTrivialMatrixGemfile(dyn.name, dyn.raw, job, activeGemfile)) continue;
          return `CI test step sets dynamic environment variable \`${dyn.name}\` (${job.file}:${dyn.line}) that the container cannot reproduce`;
        }
      }
    }

    const setupBound = lastTestStepIdx === -1 ? job.steps.length : lastTestStepIdx;
    for (let si = 0; si < setupBound; si++) {
      const step = job.steps[si];
      if (step.uses && SERVICE_ACTION.test(step.uses)) {
        return `CI job \`${job.job}\` runs service action \`${step.uses}\` (${job.file}:${step.line}) that the container does not reproduce`;
      }
      for (const r of step.run) {
        if (r.cwd !== dir && r.cwd !== ".") continue;
        if (UNMODELED_SETUP_RUN.test(r.text)) {
          return `CI job \`${job.job}\` runs setup step \`${r.text}\` (${job.file}:${r.line}) before tests, which the container did not reproduce`;
        }
      }
    }

    for (const t of testRuns) {
      if (t.tier !== "ci") continue;
      const m = t.source.match(/^(.+):(\d+)$/);
      if (!m || m[1] !== job.file) continue;
      const line = Number(m[2]);
      if (line < job.startLine || line > job.endLine) continue;
      const step = job.steps.find((s) => line >= s.line && line <= s.endLine);
      const expectedEnv = { ...job.env, ...(step?.env ?? {}) };
      for (const [k, v] of Object.entries(expectedEnv)) {
        if (IGNORED_CI_ENV.test(k)) continue;
        if ((t.env?.[k] ?? undefined) !== v) {
          return `CI sets \`${k}\` for \`${t.command}\` (${job.file}:${line}), which was not passed identically to the container test run`;
        }
      }
      const origRun = step?.run.find((r) => r.line === line && r.cwd === dir) ?? step?.run.find((r) => r.line === line);
      if (origRun) {
        const origBody = splitLeadingEnv(origRun.text).body;
        const execBody = splitLeadingEnv(t.command).body;
        if (!/^bundle\s+exec\s+/.test(origBody) && /^bundle\s+exec\s+/.test(execBody)) {
          return `CI runs bare \`${origRun.text}\` (${job.file}:${line}), but the container wrapped it with \`bundle exec\`, so resolution may differ from a clean CI run`;
        }
      }
    }
  }
  return null;
}

export function isFrozenRubyInstall(command: string | undefined, env?: Record<string, string>): boolean {
  if (!command) return false;
  if (/(?:^|\s)(?:BUNDLE_FROZEN|BUNDLE_DEPLOYMENT)=(?:true|1)(?:\s|$)/i.test(command)) return true;
  if (/(?:^|\s)--(?:frozen|deployment)(?:\s|$)/.test(command)) return true;
  const frozenEnv = env?.["BUNDLE_FROZEN"] ?? env?.["BUNDLE_DEPLOYMENT"] ?? "";
  return /^(?:true|1)$/i.test(frozenEnv);
}

export interface RubyEquivalenceInput {
  tree: string;
  dir: string;
  ciFiles?: string[];
  actualRuby: string | null | undefined;
  doctorOutput?: string | null;
  probe?: RubyRuntimeProbe | null;
  inheritEnv?: boolean;
  installRun?: { command: string; env?: Record<string, string>; passed: boolean } | null;
  testRuns: { command: string; source: string; tier?: string; env?: Record<string, string> }[];
}

// Structural equivalence rule for container-mode Ruby components: a Ruby component may only seal
// a proven Level 1/2 in container mode when lockfile, Ruby version, Bundler version, gem isolation,
// and CI job setup are all provably equivalent to a clean CI run; otherwise seal undetermined.
export function rubyContainerEquivalenceGap(input: RubyEquivalenceInput): string | null {
  const { tree, dir, ciFiles, probe, inheritEnv, installRun, testRuns } = input;
  const primaryTest = testRuns[0];
  const activeGemfile = primaryTest ? bundleGemfileOfCommand(primaryTest.command, primaryTest.env) : "";
  const lockRel = rubyLockfileFor(tree, dir, activeGemfile || undefined);

  // 1. Exact Ruby version pin matching CI / repo (unpinned or mismatched -> undetermined).
  const actualRuby = probe?.ruby ?? input.actualRuby;
  const drift = rubyVersionDrift(tree, dir, actualRuby, ciFiles, {
    requirePin: true,
    strictPatch: true,
    lockfile: lockRel ?? undefined,
  });
  if (drift) return drift;

  // 2. Frozen lockfile install against a committed Gemfile.lock (no unlocked/floating resolution).
  const expectedLock = activeGemfile ? `${activeGemfile}.lock` : "Gemfile.lock";
  if (!lockRel) {
    return `no committed ${expectedLock} exists in ${dir === "." ? "the repo" : dir}, so container gem resolution is unlocked and not provably equivalent to CI`;
  }
  if (!installRun?.passed || !isFrozenRubyInstall(installRun.command, installRun.env)) {
    return "the Ruby install did not run in frozen mode (`BUNDLE_FROZEN=true` / `--frozen`) against the committed lockfile, so resolved gems may differ from CI";
  }

  // 3. Lockfile PLATFORMS compatibility (e.g. Mac arm64 Docker vs Linux x86_64 CI).
  const lock = parseGemfileLock(read(tree, dir, lockRel));
  const platGap = rubyPlatformCompatible(lock.platforms, probe?.platform);
  if (platGap) return platGap;

  // 4. Exact Bundler version pin matching Gemfile.lock's BUNDLED WITH.
  const actualBundler = probe?.bundler ?? parseBundlerVersion(input.doctorOutput);
  if (!lock.bundledWith) {
    return `${dir === "." ? lockRel : `${dir}/${lockRel}`} has no \`BUNDLED WITH\` version, so Bundler version equivalence to CI cannot be verified`;
  }
  if (!actualBundler) {
    return `container Bundler version could not be verified against ${lockRel}'s \`BUNDLED WITH ${lock.bundledWith}\``;
  }
  if (actualBundler !== lock.bundledWith) {
    return `container ran Bundler ${actualBundler}, but ${lockRel} specifies \`BUNDLED WITH ${lock.bundledWith}\``;
  }

  // 5. Clean gem state with no preexisting/shared/cached gem leakage.
  if (inheritEnv) {
    return "container ran with host environment inheritance enabled, which can leak host Ruby/Bundler state not present in CI";
  }
  const hygieneGap = rubyStaticHygieneGap(tree, dir);
  if (hygieneGap) return hygieneGap;
  if (probe) {
    if (!probe.bundlePath || !probe.bundlePath.startsWith(`${RUBY_ISOLATION_ROOT}/`)) {
      return `Bundler bundle path (${probe.bundlePath ?? "unset"}) was not isolated under ${RUBY_ISOLATION_ROOT}`;
    }
    if (!probe.outerGemHome || !probe.outerGemHome.startsWith(`${RUBY_ISOLATION_ROOT}/`)) {
      return `container GEM_HOME (${probe.outerGemHome || "unset"}) was not isolated under ${RUBY_ISOLATION_ROOT}`;
    }
    if (probe.outerGemPath) {
      const badGemPath = probe.outerGemPath
        .split(":")
        .map((p) => p.trim())
        .filter(Boolean)
        .find((p) => !p.startsWith(`${RUBY_ISOLATION_ROOT}/`));
      if (badGemPath) {
        return `container GEM_PATH includes non-isolated directory (${badGemPath}), which can leak preexisting or shared gems`;
      }
    }
    if (probe.outerBundlePath && !probe.outerBundlePath.startsWith(`${RUBY_ISOLATION_ROOT}/`)) {
      return `container BUNDLE_PATH (${probe.outerBundlePath}) was not isolated under ${RUBY_ISOLATION_ROOT}`;
    }
    const isAllowedSpecDir = (d: string): boolean => {
      if (/(?:^|\/)vendor\/(?:bundle|cache)(?:\/|$)/.test(d)) return false;
      if (d === RUBY_ISOLATION_ROOT || d.startsWith(`${RUBY_ISOLATION_ROOT}/`)) return true;
      if (probe.defaultDir && (d === probe.defaultDir || d.startsWith(`${probe.defaultDir}/`))) return true;
      if (d === "/work" || d.startsWith("/work/")) return true;
      return false;
    };
    const leakedSpec = probe.specDirs.find((d) => !isAllowedSpecDir(d));
    if (leakedSpec) {
      return `Bundler resolved gems from non-isolated path (${leakedSpec}), which may not exist in a clean CI run`;
    }
    const declaredRubyopt = testRuns.some((t) => Boolean(t.env?.["RUBYOPT"]));
    if (probe.outerRubyopt && !declaredRubyopt) {
      return `unexpected RUBYOPT (${probe.outerRubyopt}) leaked into the container environment`;
    }
    const declaredRubylib = testRuns.some((t) => Boolean(t.env?.["RUBYLIB"]));
    if (probe.outerRubylib && !declaredRubylib) {
      return `unexpected RUBYLIB (${probe.outerRubylib}) leaked into the container environment`;
    }
  }

  // 6. No unmodeled CI services, custom containers, setup steps, dynamic/missing env, or rewritten bare commands.
  const ciGap = ciRubyDivergence(tree, dir, testRuns, ciFiles, activeGemfile, actualBundler);
  if (ciGap) return ciGap;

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
  return env?.["BUNDLE_GEMFILE"] ?? "";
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
