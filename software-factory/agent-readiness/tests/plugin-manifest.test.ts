import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { describe, test } from "node:test";
import { GUARD_LOG, GUARD_STEPS } from "../skill/agent-readiness/scripts/lib/guard.ts";
import { skillDigest } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { ACCELERATOR, SKILL, materialize, readiness } from "../support/tools/fixture.ts";
import {
  PLUGIN_MANIFESTS,
  PLUGIN_ROOT,
  PLUGIN_SKILL,
  pluginManifestVersionProblems,
  pluginSkillParityProblems,
  skillTreeDigest,
  syncPluginManifestVersions,
  syncPluginSkill,
} from "../support/tools/release-manifest.ts";

interface PluginManifest {
  $schema?: string;
  name?: string;
  displayName?: string;
  version?: string;
  description?: string;
  author?: { name?: string; email?: string };
  publisher?: string;
  homepage?: string;
  repository?: string;
  license?: string;
  logo?: string;
  keywords?: string[];
  category?: string;
  tags?: string[];
  commands?: string | string[];
  agents?: string | string[];
  skills?: string | string[];
  rules?: string | string[];
  hooks?: string | Record<string, unknown>;
  variables?: Record<string, unknown>;
  mcpServers?: string | Record<string, unknown> | (string | Record<string, unknown>)[];
}

interface HooksConfig {
  version?: number;
  hooks?: Record<string, { command?: string }[]>;
}

const CURSOR_PLUGIN_ALLOWED_KEYS = new Set([
  "name",
  "displayName",
  "description",
  "version",
  "minClientVersions",
  "author",
  "publisher",
  "homepage",
  "repository",
  "license",
  "logo",
  "keywords",
  "category",
  "tags",
  "commands",
  "agents",
  "skills",
  "rules",
  "hooks",
  "variables",
  "mcpServers",
]);

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function readManifest(rel: string): PluginManifest {
  const full = join(PLUGIN_ROOT, rel);
  assert.ok(existsSync(full), `missing plugin manifest: ${rel}`);
  return JSON.parse(readFileSync(full, "utf8")) as PluginManifest;
}

function inside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function extractRelativeMarkdownLinks(markdown: string): string[] {
  const withoutFences = markdown.replace(/^```[\s\S]*?^```/gm, "").replace(/`[^`]*`/g, "");
  const links: string[] = [];
  for (const m of withoutFences.matchAll(/!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const raw = m[1].trim();
    if (!raw || raw.startsWith("#") || /^[a-z][a-z0-9+.-]*:/i.test(raw)) continue;
    links.push(raw.split("#")[0]);
  }
  return links;
}

function frontmatterName(skillMd: string): string | null {
  const fm = skillMd.match(/^---\n([\s\S]*?)\n---/);
  if (!fm) return null;
  const line = fm[1].split("\n").find((l) => /^name:\s*/.test(l));
  return line ? line.replace(/^name:\s*/, "").trim().replace(/^["']|["']$/g, "") : null;
}

function parsePngIhdr(buf: Buffer): { width: number; height: number; bitDepth: number; colorType: number } {
  assert.ok(buf.length >= 33, "PNG file is too small to contain signature and IHDR");
  assert.ok(buf.subarray(0, 8).equals(PNG_SIGNATURE), "PNG signature mismatch");
  const ihdrLen = buf.readUInt32BE(8);
  assert.equal(ihdrLen, 13, "IHDR chunk length must be 13 bytes");
  assert.equal(buf.subarray(12, 16).toString("ascii"), "IHDR", "first PNG chunk must be IHDR");
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
    bitDepth: buf[24],
    colorType: buf[25],
  };
}

describe("standalone plugin root and triple manifests", () => {
  test("top-level accelerator root never carries .cursor-plugin, .claude-plugin, or plugin.json", () => {
    assert.equal(existsSync(join(ACCELERATOR, ".cursor-plugin")), false, "top-level .cursor-plugin must not exist");
    assert.equal(existsSync(join(ACCELERATOR, ".claude-plugin")), false, "top-level .claude-plugin must not exist");
    assert.equal(existsSync(join(ACCELERATOR, "plugin.json")), false, "top-level plugin.json must not exist");
    for (const excluded of ["tests", "support", "examples"]) {
      assert.equal(existsSync(join(PLUGIN_ROOT, excluded)), false, `plugin/ must not contain ${excluded}/`);
    }
  });

  test("all three manifests parse cleanly, match canonical schema conventions, and agree on name, version, description, and paths", () => {
    const pkg = JSON.parse(readFileSync(join(ACCELERATOR, "package.json"), "utf8")) as { version: string };
    const release = JSON.parse(readFileSync(join(SKILL, "RELEASE.json"), "utf8")) as { version: string };
    const cursor = readManifest(".cursor-plugin/plugin.json");
    const claude = readManifest(".claude-plugin/plugin.json");
    const standard = readManifest("plugin.json");
    const all = [
      { rel: ".cursor-plugin/plugin.json", data: cursor },
      { rel: ".claude-plugin/plugin.json", data: claude },
      { rel: "plugin.json", data: standard },
    ];

    for (const key of Object.keys(cursor)) {
      assert.ok(CURSOR_PLUGIN_ALLOWED_KEYS.has(key), `.cursor-plugin/plugin.json has unknown schema key: ${key}`);
    }
    assert.equal(standard.$schema, "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json");

    for (const { rel, data } of all) {
      assert.equal(data.name, cursor.name, `${rel}: name disagrees`);
      assert.equal(data.version, cursor.version, `${rel}: version disagrees`);
      assert.equal(data.description, cursor.description, `${rel}: description disagrees`);
      assert.deepEqual(data.author, cursor.author, `${rel}: author disagrees`);
      assert.equal(data.homepage, cursor.homepage, `${rel}: homepage disagrees`);
      assert.equal(data.repository, cursor.repository, `${rel}: repository disagrees`);
      assert.equal(data.skills, cursor.skills, `${rel}: skills path disagrees`);
      assert.equal(data.license, "MIT", `${rel}: license must be SPDX "MIT"`);
      assert.equal(data.license, cursor.license, `${rel}: license disagrees`);
    }

    assert.match(cursor.name ?? "", /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/);
    assert.equal(cursor.name, frontmatterName(readFileSync(join(PLUGIN_SKILL, "SKILL.md"), "utf8")));
    assert.equal(cursor.version, pkg.version, "manifest version must agree with package.json");
    assert.equal(cursor.version, release.version, "manifest version must agree with RELEASE.json");
    assert.ok(cursor.description && /^[A-Z][a-z]+\b/.test(cursor.description), "description should start with a verb");
    assert.doesNotMatch(cursor.description ?? "", /\bcursor\b/i, "description should stay client-agnostic");

    const pathsToCheck = [
      { label: "skills", value: typeof cursor.skills === "string" ? cursor.skills : undefined, expectDir: true },
      { label: "hooks", value: typeof cursor.hooks === "string" ? cursor.hooks : undefined, expectDir: false },
      { label: "logo", value: cursor.logo, expectDir: false },
    ];
    for (const p of pathsToCheck) {
      assert.ok(p.value, `.cursor-plugin/plugin.json must set ${p.label}`);
      const resolved = resolve(PLUGIN_ROOT, p.value);
      assert.ok(inside(PLUGIN_ROOT, resolved), `${p.label} escapes plugin/: ${p.value}`);
      assert.ok(existsSync(resolved), `${p.label} path does not exist: ${p.value}`);
      assert.equal(statSync(resolved).isDirectory(), p.expectDir, `${p.label} has wrong entry type: ${p.value}`);
    }
  });

  test("plugin/LICENSE carries the MIT License aligned with cursor/plugins and matches all three manifests", () => {
    const licensePath = join(PLUGIN_ROOT, "LICENSE");
    assert.equal(existsSync(licensePath), true, "plugin/LICENSE must exist");
    const text = readFileSync(licensePath, "utf8");
    assert.doesNotMatch(text, /\bTODO\b|release blocker|not yet chosen|no license/i, "plugin/LICENSE must not contain placeholder TODO text");
    assert.match(text, /^MIT License\n\nCopyright \(c\) 2026 Cursor\n/, "plugin/LICENSE must begin with MIT License and Cursor copyright header");
    assert.match(text, /Permission is hereby granted, free of charge, to any person obtaining a copy/, "plugin/LICENSE must include MIT permission grant");
    assert.match(text, /The above copyright notice and this permission notice shall be included in all/, "plugin/LICENSE must include MIT notice condition");
    assert.match(text, /THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND/, "plugin/LICENSE must include MIT warranty disclaimer");

    for (const rel of PLUGIN_MANIFESTS) {
      const manifest = readManifest(rel);
      assert.equal(manifest.license, "MIT", `${rel}: license SPDX field must match plugin/LICENSE ("MIT")`);
    }

    const readme = readFileSync(join(PLUGIN_ROOT, "README.md"), "utf8");
    assert.match(readme, /\bMIT\b/);
    assert.match(readme, /\[MIT License\]\(LICENSE\)|\[LICENSE\]\(LICENSE\)/);
    assert.doesNotMatch(readme, /release blocker|TODO|not yet chosen/i, "plugin/README.md must not retain stale license placeholder wording");
  });

  test("plugin/assets/avatar.png is a valid 256x256 PNG", () => {
    const avatarPath = join(PLUGIN_ROOT, "assets", "avatar.png");
    assert.ok(existsSync(avatarPath), "plugin/assets/avatar.png must exist");
    const ihdr = parsePngIhdr(readFileSync(avatarPath));
    assert.equal(ihdr.width, 256);
    assert.equal(ihdr.height, 256);
    assert.equal(ihdr.bitDepth, 8);
    assert.ok([2, 6].includes(ihdr.colorType), `unexpected PNG colorType: ${ihdr.colorType}`);
  });

  test("every relative markdown link in plugin/README.md and plugin/CHANGELOG.md resolves inside plugin/", () => {
    for (const doc of ["README.md", "CHANGELOG.md"]) {
      const full = join(PLUGIN_ROOT, doc);
      assert.ok(existsSync(full), `missing plugin/${doc}`);
      const links = extractRelativeMarkdownLinks(readFileSync(full, "utf8"));
      assert.ok(links.length > 0, `plugin/${doc} should contain at least one relative link`);
      for (const link of links) {
        const target = resolve(dirname(full), link);
        assert.ok(inside(PLUGIN_ROOT, target), `plugin/${doc} link escapes plugin/: ${link}`);
        assert.ok(existsSync(target), `plugin/${doc} broken relative link: ${link}`);
      }
    }
  });
});

describe("plugin Shell Guard hook via CURSOR_PLUGIN_ROOT", () => {
  test("plugin/hooks/hooks.json is valid, uses ${CURSOR_PLUGIN_ROOT}, and targets an existing script inside plugin/", () => {
    const hooksPath = join(PLUGIN_ROOT, "hooks", "hooks.json");
    assert.ok(existsSync(hooksPath), "plugin/hooks/hooks.json must exist");
    const cfg = JSON.parse(readFileSync(hooksPath, "utf8")) as HooksConfig;
    assert.equal(cfg.version, 1);
    const hooks = cfg.hooks;
    assert.ok(hooks, "hooks.json must define hooks");

    for (const step of GUARD_STEPS) {
      const entries: { command?: string }[] | undefined = hooks[step];
      assert.ok(Array.isArray(entries) && entries.length > 0, `hooks.json must configure ${step}`);
      for (const entry of entries) {
        assert.ok(typeof entry.command === "string", `${step} command must be a string`);
        assert.ok(entry.command.includes("${CURSOR_PLUGIN_ROOT}"), `${step} command must use \${CURSOR_PLUGIN_ROOT}`);
        const ref = entry.command.match(/\$\{CURSOR_PLUGIN_ROOT\}\/([^\s"']+)/);
        assert.ok(ref, `${step} command must reference a path under \${CURSOR_PLUGIN_ROOT}: ${entry.command}`);
        const target = resolve(PLUGIN_ROOT, ref[1]);
        assert.ok(inside(PLUGIN_ROOT, target), `${step} target escapes plugin/: ${ref[1]}`);
        assert.ok(existsSync(target), `${step} target script does not exist: ${ref[1]}`);
        assert.equal(ref[1], "skills/agent-readiness/scripts/guard.ts");
      }
    }
  });

  test("plugin hook executes via CURSOR_PLUGIN_ROOT as a zero-side-effect no-op outside sessions and enforces inside sessions", () => {
    const cfg = JSON.parse(readFileSync(join(PLUGIN_ROOT, "hooks", "hooks.json"), "utf8")) as HooksConfig;
    const shellCmd = cfg.hooks!.beforeShellExecution[0].command!;
    const readCmd = cfg.hooks!.beforeReadFile[0].command!;
    const repo = materialize("healthy-node");
    const runHook = (command: string, input: string) => {
      const r = spawnSync("sh", ["-c", command], {
        cwd: repo,
        input,
        encoding: "utf8",
        env: { ...process.env, CURSOR_PLUGIN_ROOT: PLUGIN_ROOT, SA_READINESS_ALLOW_HOST: "" },
        timeout: 20_000,
      });
      assert.equal(r.status, 0, `hook exited ${r.status}: ${r.stderr}`);
      return JSON.parse(r.stdout) as { permission: string; agent_message?: string };
    };

    try {
      const statusBefore = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, encoding: "utf8" });
      assert.deepEqual(runHook(shellCmd, JSON.stringify({ command: "npm test", cwd: repo })), { permission: "allow" });
      assert.deepEqual(runHook(readCmd, JSON.stringify({ file_path: join(repo, ".agent-readiness/work/aud-x/audit.json"), cwd: repo })), { permission: "allow" });
      assert.equal(existsSync(join(repo, GUARD_LOG)), false, "no-op hook must not create a refusal log outside a session");
      assert.equal(execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo, encoding: "utf8" }), statusBefore);

      assert.equal(readiness(repo, ["session", "start"]).code, 0);
      assert.equal(runHook(shellCmd, JSON.stringify({ command: "npm test", cwd: repo })).permission, "deny");
      assert.equal(runHook(shellCmd, JSON.stringify({ command: "git status", cwd: repo })).permission, "allow");
      assert.equal(runHook(shellCmd, JSON.stringify({ command: `"${PLUGIN_ROOT}/skills/agent-readiness/scripts/readiness" status`, cwd: repo })).permission, "allow");
      assert.equal(runHook(readCmd, JSON.stringify({ file_path: join(repo, ".agent-readiness/work/aud-x/audit.json"), cwd: repo })).permission, "deny");
      assert.equal(runHook(readCmd, JSON.stringify({ file_path: join(repo, ".agent-readiness/latest/report.md"), cwd: repo })).permission, "allow");
      assert.deepEqual(runHook(shellCmd, "not json"), { permission: "allow" });

      assert.equal(readiness(repo, ["session", "end"]).code, 0);
      assert.equal(runHook(shellCmd, JSON.stringify({ command: "npm test", cwd: repo })).permission, "allow");
    } finally {
      rmSync(dirname(repo), { recursive: true, force: true });
    }
  });
});

describe("plugin skill mirror parity and release-manifest tooling", () => {
  test("plugin/skills/agent-readiness matches skill/agent-readiness byte-for-byte with identical scriptsDigest", () => {
    assert.deepEqual(pluginSkillParityProblems(SKILL, PLUGIN_SKILL), []);
    assert.deepEqual(pluginManifestVersionProblems(PLUGIN_ROOT), []);

    const sourceDigest = skillDigest();
    const mirrorDigest = skillTreeDigest(PLUGIN_SKILL);
    assert.equal(mirrorDigest, sourceDigest);

    const sourceRelease = JSON.parse(readFileSync(join(SKILL, "RELEASE.json"), "utf8")) as { scriptsDigest: string };
    const mirrorRelease = JSON.parse(readFileSync(join(PLUGIN_SKILL, "RELEASE.json"), "utf8")) as { scriptsDigest: string };
    assert.equal(sourceRelease.scriptsDigest, sourceDigest);
    assert.equal(mirrorRelease.scriptsDigest, sourceDigest);

    const check = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", join(ACCELERATOR, "support/tools/release-manifest.ts"), "--check"], {
      cwd: ACCELERATOR,
      encoding: "utf8",
    });
    assert.equal(check.status, 0, check.stderr || check.stdout);
  });

  test("parity and version helpers detect drift and sync repairs it cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "plugin-parity-"));
    try {
      const mirror = join(tmp, "skills", "agent-readiness");
      syncPluginSkill(SKILL, mirror);
      assert.deepEqual(pluginSkillParityProblems(SKILL, mirror), []);

      writeFileSync(join(mirror, "extra.tmp"), "stale\n");
      writeFileSync(join(mirror, "SKILL.md"), "drifted\n");
      chmodSync(join(mirror, "scripts", "readiness"), 0o644);
      const drift = pluginSkillParityProblems(SKILL, mirror);
      assert.ok(drift.some((d) => d.includes("extra file in plugin mirror: extra.tmp")), drift.join("\n"));
      assert.ok(drift.some((d) => d.includes("content differs from skill/agent-readiness: SKILL.md")), drift.join("\n"));
      assert.ok(drift.some((d) => d.includes("executable mode differs for scripts/readiness")), drift.join("\n"));

      syncPluginSkill(SKILL, mirror);
      assert.deepEqual(pluginSkillParityProblems(SKILL, mirror), []);

      const fakePlugin = join(tmp, "plugin");
      for (const rel of PLUGIN_MANIFESTS) {
        const dest = join(fakePlugin, rel);
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, readFileSync(join(PLUGIN_ROOT, rel)));
      }
      assert.equal(pluginManifestVersionProblems(fakePlugin, "9.9.9").length, PLUGIN_MANIFESTS.length);
      syncPluginManifestVersions(fakePlugin, "9.9.9");
      assert.deepEqual(pluginManifestVersionProblems(fakePlugin, "9.9.9"), []);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
