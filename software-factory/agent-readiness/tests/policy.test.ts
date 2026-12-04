import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, test } from "node:test";
import { CONFIG_FILE, applyCommandConfig, isConfigCommand, loadCommandConfig } from "../skill/agent-readiness/scripts/lib/config.ts";
import { POLICY_FILE, POLICY_SCHEMA, componentPolicy, loadPolicy, loadPolicyFromHead, parsePolicyText } from "../skill/agent-readiness/scripts/lib/policy.ts";
import { validateAgainst } from "../skill/agent-readiness/scripts/lib/schema.ts";
import type { ContractCommand, Profile } from "../skill/agent-readiness/scripts/lib/types.ts";

function makeRepo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "ar-policy-"));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  const env = { ...process.env, GIT_AUTHOR_NAME: "Contributor A", GIT_AUTHOR_EMAIL: "a@example.com", GIT_COMMITTER_NAME: "Contributor A", GIT_COMMITTER_EMAIL: "a@example.com" };
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", "init"], { cwd: dir, env });
  return dir;
}

const PROFILE: Profile = {
  repoType: "monorepo",
  packageManager: "npm",
  manifests: ["package.json", "services/api/package.json", "packages/lib/package.json"],
  lockfiles: ["package-lock.json"],
  ciFiles: [],
  instructionFiles: [],
  toolchain: { pinned: true, files: [".nvmrc"], missing: [] },
  environmentJson: null,
  components: [
    { id: "api", path: "services/api", language: "ts", manifest: "services/api/package.json", scripts: {}, changes: 10, changeShare: 0.7, assessed: true },
    { id: "lib", path: "packages/lib", language: "ts", manifest: "packages/lib/package.json", scripts: {}, changes: 4, changeShare: 0.3, assessed: true },
  ],
  satellites: [],
  historyDays: 90,
  totalChanges: 14,
};

const VALID_POLICY = {
  schema: POLICY_SCHEMA,
  owner: "Platform Engineering",
  outcomes: { windowDays: 28, minAgentPrs: 20, lookbackDays: 90, revertDays: 14, maxRevertRate: 0.05 },
  sandboxSkipTags: ["sandbox"],
  maxSkippedOffline: 5,
  components: {
    api: {
      archetype: "service",
      servicesFile: ".agent-readiness/compose.test.yml",
      readinessProbe: { kind: "http", url: "http://127.0.0.1:3000/health", expectedStatus: 200, timeoutSec: 30, intervalMs: 500 },
      backingStores: ["postgres", "redis"],
      externalApis: "contract_pinned",
      contractPath: "openapi/api.yaml",
      sandboxSkipTags: ["stripe-sandbox"],
      maxSkippedOffline: 3,
      commands: [
        { kind: "test", cmd: "npm run test:unit", reason: "default test script runs e2e against remote staging", by: "Contributor A" },
        { kind: "start", cmd: "npm run start:test", reason: "boots the service against local compose backing stores", by: "Contributor A" },
      ],
    },
    lib: {
      archetype: "library",
      externalApis: "none",
    },
  },
};

describe("policy.schema.json validation", () => {
  test("accepts a complete policy document with http, tcp, and command readiness probes", () => {
    assert.deepEqual(validateAgainst("policy", VALID_POLICY), []);
    const tcpPolicy = structuredClone(VALID_POLICY);
    (tcpPolicy.components.api as Record<string, unknown>).readinessProbe = { kind: "tcp", host: "127.0.0.1", port: 5432, timeoutSec: 15 };
    assert.deepEqual(validateAgainst("policy", tcpPolicy), []);
    const cmdPolicy = structuredClone(VALID_POLICY);
    (cmdPolicy.components.api as Record<string, unknown>).readinessProbe = { kind: "command", cmd: "curl -fsS http://127.0.0.1:3000/ready", timeoutSec: 20 };
    assert.deepEqual(validateAgainst("policy", cmdPolicy), []);
  });

  test("rejects unknown fields, invalid archetypes, invalid externalApis, invalid probes, and short command reasons", () => {
    assert.ok(validateAgainst("policy", { ...VALID_POLICY, extraField: true }).some((e) => e.includes("unexpected property extraField")));
    assert.ok(validateAgainst("policy", { schema: POLICY_SCHEMA, components: { api: { archetype: "microservice" } } }).some((e) => e.includes("not in enum")));
    assert.ok(validateAgainst("policy", { schema: POLICY_SCHEMA, components: { api: { externalApis: "live_prod" } } }).some((e) => e.includes("not in enum")));
    assert.ok(validateAgainst("policy", { schema: POLICY_SCHEMA, components: { api: { readinessProbe: { url: "ftp://example.com/health" } } } }).length > 0);
    assert.ok(validateAgainst("policy", { schema: POLICY_SCHEMA, outcomes: { windowDays: 3 } }).some((e) => e.includes("below minimum 7")));
    assert.ok(validateAgainst("policy", { schema: POLICY_SCHEMA, commands: [{ component: "api", kind: "test", cmd: "npm test", reason: "too short", by: "A" }] }).some((e) => e.includes("shorter than 10")));
  });
});

describe("HEAD-only policy loader and componentPolicy resolution", () => {
  test("reads committed policy from HEAD and ignores uncommitted working-tree edits", () => {
    const repo = makeRepo({
      "package.json": '{"name":"root"}\n',
      [POLICY_FILE]: JSON.stringify(VALID_POLICY, null, 2) + "\n",
    });
    const clean = loadPolicyFromHead(repo, PROFILE);
    assert.ok(clean);
    assert.equal(clean.source, POLICY_FILE);
    assert.equal(clean.ignored, null);
    assert.equal(clean.policy?.owner, "Platform Engineering");
    assert.equal(clean.commands.length, 2);
    assert.equal(clean.commands[0].cwd, "services/api");
    assert.equal(clean.commands[0].sourceFile, POLICY_FILE);

    const api = componentPolicy(clean, "api");
    assert.equal(api.archetype, "service");
    assert.equal(api.servicesFile, ".agent-readiness/compose.test.yml");
    assert.deepEqual(api.backingStores, ["postgres", "redis"]);
    assert.equal(api.externalApis, "contract_pinned");
    assert.deepEqual(api.sandboxSkipTags, ["sandbox", "stripe-sandbox"]);
    assert.equal(api.maxSkippedOffline, 3);

    const lib = componentPolicy(clean, "lib");
    assert.equal(lib.archetype, "library");
    assert.deepEqual(lib.sandboxSkipTags, ["sandbox"]);
    assert.equal(lib.maxSkippedOffline, 5);

    // Mutate working tree without committing: HEAD loader must keep committed owner and warn.
    const edited = { ...VALID_POLICY, owner: "Uncommitted Rogue Owner" };
    writeFileSync(join(repo, POLICY_FILE), JSON.stringify(edited, null, 2) + "\n");
    const afterEdit = loadPolicyFromHead(repo, PROFILE);
    assert.ok(afterEdit);
    assert.equal(afterEdit.policy?.owner, "Platform Engineering");
    assert.match(afterEdit.ignored ?? "", /working copy's \.agent-readiness\/policy\.json differs from the audited commit/);
  });

  test("ignores an uncommitted policy.json when HEAD has none", () => {
    const repo = makeRepo({ "package.json": '{"name":"root"}\n' });
    mkdirSync(join(repo, ".agent-readiness"), { recursive: true });
    writeFileSync(join(repo, POLICY_FILE), JSON.stringify(VALID_POLICY, null, 2) + "\n");
    const loaded = loadPolicyFromHead(repo, PROFILE);
    assert.ok(loaded);
    assert.equal(loaded.policy, null);
    assert.deepEqual(loaded.commands, []);
    assert.match(loaded.ignored ?? "", /\.agent-readiness\/policy\.json isn't in the audited commit/);
  });

  test("falls back to committed config.json when policy.json is absent, and policy commands supersede config commands", () => {
    const legacy = {
      schema: "agent-readiness/config@1",
      commands: [
        { component: "api", kind: "test", cmd: "npm run test:legacy", reason: "legacy config command for api tests", by: "Contributor B" },
        { component: "lib", kind: "lint", cmd: "npm run lint:ci", reason: "legacy config command for lib lint", by: "Contributor B" },
      ],
    };
    const legacyRepo = makeRepo({
      "package.json": '{"name":"root"}\n',
      [CONFIG_FILE]: JSON.stringify(legacy, null, 2) + "\n",
    });
    const fallback = loadPolicyFromHead(legacyRepo, PROFILE);
    assert.ok(fallback);
    assert.equal(fallback.source, CONFIG_FILE);
    assert.equal(fallback.policy, null);
    assert.deepEqual(fallback.commands.map((c) => [c.component, c.kind, c.cmd, c.sourceFile]), [
      ["api", "test", "npm run test:legacy", CONFIG_FILE],
      ["lib", "lint", "npm run lint:ci", CONFIG_FILE],
    ]);

    const bothRepo = makeRepo({
      "package.json": '{"name":"root"}\n',
      [POLICY_FILE]: JSON.stringify(VALID_POLICY, null, 2) + "\n",
      [CONFIG_FILE]: JSON.stringify(legacy, null, 2) + "\n",
    });
    const merged = loadPolicyFromHead(bothRepo, PROFILE);
    assert.ok(merged);
    assert.equal(merged.source, POLICY_FILE);
    assert.deepEqual(merged.commands.map((c) => [c.component, c.kind, c.cmd, c.sourceFile]), [
      ["api", "test", "npm run test:unit", POLICY_FILE],
      ["api", "start", "npm run start:test", POLICY_FILE],
      ["lib", "lint", "npm run lint:ci", CONFIG_FILE],
    ]);
  });

  test("rejects path traversal in servicesFile, contractPath, and command cwd", () => {
    const bad = {
      schema: POLICY_SCHEMA,
      components: {
        api: {
          archetype: "service",
          servicesFile: "../../etc/compose.yml",
          contractPath: "/abs/openapi.yaml",
          commands: [
            { kind: "test", cmd: "npm test", cwd: "../outside", reason: "path traversal attempt should be rejected", by: "A" },
          ],
        },
      },
    };
    const parsed = parsePolicyText(JSON.stringify(bad, null, 2), PROFILE);
    assert.equal(parsed.policy?.components?.api.servicesFile, undefined);
    assert.equal(parsed.policy?.components?.api.contractPath, undefined);
    assert.deepEqual(parsed.commands, []);
    assert.equal(parsed.rejected.length, 3);
  });

  test("wires through loadCommandConfig, applyCommandConfig, and isConfigCommand", () => {
    const dir = mkdtempSync(join(tmpdir(), "ar-policy-tree-"));
    mkdirSync(join(dir, ".agent-readiness"), { recursive: true });
    writeFileSync(join(dir, POLICY_FILE), JSON.stringify(VALID_POLICY, null, 2) + "\n");
    const loaded = loadPolicy(dir, PROFILE);
    assert.ok(loaded);
    const cfg = loadCommandConfig(dir, PROFILE);
    assert.ok(cfg);
    assert.equal(cfg.entries.length, 2);
    const contract: ContractCommand[] = [
      { id: "cmd-api-test", kind: "test", component: "api", cwd: "services/api", command: "npm test", source: "services/api/package.json scripts.test", reason: "discovered", timeoutSec: 600 },
    ];
    const log = applyCommandConfig(contract, cfg, PROFILE);
    assert.ok(log.some((l) => l.includes(`${POLICY_FILE} replaces cmd-api-test`)));
    const testCmd = contract.find((c) => c.kind === "test")!;
    assert.equal(testCmd.command, "npm run test:unit");
    assert.ok(testCmd.source.startsWith(`${POLICY_FILE}:`));
    assert.equal(isConfigCommand(testCmd), true);
  });
});
