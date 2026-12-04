import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { ContainerSession } from "../skill/agent-readiness/scripts/lib/container.ts";
import { addEvidence, evidenceStampErrors } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import type { StampedEvidence } from "../skill/agent-readiness/scripts/lib/evidence.ts";
import { appendHistory, storeAudit } from "../skill/agent-readiness/scripts/lib/history.ts";
import { checkHostMetadataEgress, isMetadataAddress, metadataProbeScript, parseMetadataProbe, stripMetadataFromNoProxy } from "../skill/agent-readiness/scripts/lib/proofenv.ts";
import { loadRubric } from "../skill/agent-readiness/scripts/lib/rubric.ts";
import { auditDigest, ciAttestedHistory, compute, consistencyErrors, isCiAttested, oidcAttestation, sealAttestationOf, sealInfo, sealStatusFor, verifySeal } from "../skill/agent-readiness/scripts/lib/seal.ts";
import type { AttestedHistoryLine, AttestedSeal } from "../skill/agent-readiness/scripts/lib/seal.ts";
import type { Audit, ReportJson } from "../skill/agent-readiness/scripts/lib/types.ts";
import { sha256, stableStringify } from "../skill/agent-readiness/scripts/lib/util.ts";
import { WAIVER_FILE, WAIVER_SCHEMA, attachConfigProvenance, attachWaiverProvenance, gitLineProvenance, loadWaivers } from "../skill/agent-readiness/scripts/lib/waivers.ts";
import type { ProvenancedWaiverRecord } from "../skill/agent-readiness/scripts/lib/waivers.ts";
import { paths, skillDigest } from "../skill/agent-readiness/scripts/lib/workspace.ts";
import { makeAudit, reportFor, stats } from "./helpers.ts";

const rubric = loadRubric("2026-12-beta");

function gitRepo(files: Record<string, string>, author = "Contributor A <a@example.com>"): { dir: string; commit: (next: Record<string, string>, msg: string, by?: string) => string; head: string } {
  const dir = mkdtempSync(join(tmpdir(), "readiness-sec-ev-"));
  const runGit = (args: string[], by = author) => {
    const [, name = "Contributor A", email = "a@example.com"] = by.match(/^(.+?)\s*<([^>]+)>$/) ?? [];
    return execFileSync("git", ["-c", `user.name=${name}`, "-c", `user.email=${email}`, "-c", "commit.gpgsign=false", ...args], { cwd: dir, encoding: "utf8" }).trim();
  };
  runGit(["init", "-q", "-b", "main"]);
  const commit = (next: Record<string, string>, msg: string, by = author): string => {
    for (const [rel, text] of Object.entries(next)) {
      mkdirSync(join(dir, rel, ".."), { recursive: true });
      writeFileSync(join(dir, rel), text);
    }
    runGit(["add", "-A"], by);
    runGit(["commit", "-q", "-m", msg], by);
    return runGit(["rev-parse", "HEAD"], by);
  };
  const head = commit(files, "initial commit", author);
  return { dir, commit, head };
}

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature_placeholder`;
}

describe("cloud metadata IP egress detection and blocking", () => {
  test("recognizes IPv4, IPv6, bracketed, URL, and hostname cloud metadata targets", () => {
    for (const target of [
      "169.254.169.254",
      "169.254.169.254:80",
      "http://169.254.169.254/latest/meta-data/",
      "fd00:ec2::254",
      "[fd00:ec2::254]:80",
      "http://[fd00:ec2::254]/latest/meta-data/",
      "fd00:0ec2:0000:0000:0000:0000:0000:0254",
      "::ffff:169.254.169.254",
      "metadata.google.internal",
      "metadata.goog",
      "169.254.0.0/16",
    ]) {
      assert.equal(isMetadataAddress(target), true, `${target} should match`);
    }
    for (const safe of ["127.0.0.1", "localhost", "10.0.0.1", "registry.npmjs.org", "https://api.github.com"]) {
      assert.equal(isMetadataAddress(safe), false, `${safe} should not match`);
    }
  });

  test("stripMetadataFromNoProxy drops metadata entries while preserving internal hosts", () => {
    assert.equal(
      stripMetadataFromNoProxy("localhost, 169.254.169.254, [fd00:ec2::254], metadata.google.internal, .corp.internal"),
      "localhost,.corp.internal",
    );
  });

  test("parseMetadataProbe records blocked_by cleanly when a metadata IP is reachable", () => {
    const blocked = parseMetadataProbe("readiness-metadata 169.254.169.254 blocked\nreadiness-metadata fd00:ec2::254 blocked\n");
    assert.deepEqual([blocked.ok, blocked.blocked_by, blocked.reachableIps], [true, null, []]);

    const exposed = parseMetadataProbe("readiness-metadata 169.254.169.254 reachable\nreadiness-metadata fd00:ec2::254 blocked\n");
    assert.equal(exposed.ok, false);
    assert.deepEqual(exposed.reachableIps, ["169.254.169.254"]);
    assert.equal(exposed.blocked_by, "cloud metadata IP reachable during online phase (169.254.169.254)");

    const exposedBoth = parseMetadataProbe("readiness-metadata 169.254.169.254 reachable\nreadiness-metadata fd00:ec2::254 reachable\n");
    assert.equal(exposedBoth.ok, false);
    assert.deepEqual(exposedBoth.reachableIps, ["169.254.169.254", "fd00:ec2::254"]);
    assert.equal(exposedBoth.blocked_by, "cloud metadata IP reachable during online phase (169.254.169.254, fd00:ec2::254)");

    const missing = parseMetadataProbe("");
    assert.equal(missing.ok, false);
    assert.equal(missing.blocked_by, "cloud metadata egress probe did not answer");
  });

  test("metadataProbeScript probes both metadata IPs and checkHostMetadataEgress runs cleanly on this host", () => {
    const script = metadataProbeScript(300);
    assert.ok(script.includes("169.254.169.254"));
    assert.ok(script.includes("fd00:ec2::254"));
    const hostCheck = checkHostMetadataEgress(300);
    assert.equal(typeof hostCheck.ok, "boolean");
    assert.ok(hostCheck.blockedIps.length + hostCheck.reachableIps.length === 2, JSON.stringify(hostCheck));
  });

  test("ContainerSession refuses online exec when blockedBy is set from metadata reachability", async () => {
    const session = new ContainerSession({ bin: "docker" }, "readiness-meta-test", "node:22-bookworm", "/tmp", []);
    session.blockedBy = "cloud metadata IP reachable during online phase (169.254.169.254)";
    const outcome = await session.exec("npm ci", ".", 30);
    assert.equal(outcome.exitCode, null);
    assert.equal(outcome.durationMs, 0);
    assert.match(outcome.output, /blocked \(cloud metadata IP reachable during online phase \(169\.254\.169\.254\)\)/);
  });
});

describe("git provenance for waivers and config, and same-commit self-review detection", () => {
  test("flags same-commit self-reviewed waivers and attaches real git author + commit provenance", () => {
    const waiverDoc = {
      schema: WAIVER_SCHEMA,
      waivers: [
        {
          id: "w-self",
          check: "context.instructions_verified",
          match: "README.md:2",
          reason: "waived in the same commit that wrote the bad snippet",
          by: "Someone Else",
        },
      ],
    };
    const r = gitRepo(
      {
        "package.json": JSON.stringify({ name: "app" }),
        "README.md": "# App\n`yarn install`\n",
        [WAIVER_FILE]: JSON.stringify(waiverDoc, null, 2) + "\n",
      },
      "Contributor A <a@example.com>",
    );
    try {
      const record = loadWaivers(r.dir, rubric, "2026-12-03")! as ProvenancedWaiverRecord;
      const prov = attachWaiverProvenance(record, r.dir, r.head, r.dir);
      assert.equal(prov.length, 1);
      assert.equal(prov[0].git?.commit, r.head);
      assert.equal(prov[0].git?.author, "Contributor A <a@example.com>");
      assert.equal(prov[0].sameCommitSelfReviewed, true);
      assert.match(prov[0].warning ?? "", /same commit .*\(self-reviewed\)/);
      assert.equal(record.warnings?.length, 1);

      // A later commit by a different reviewer adding a second waiver for an earlier file is not same-commit self-reviewed.
      const updated = {
        schema: WAIVER_SCHEMA,
        waivers: [
          ...waiverDoc.waivers,
          {
            id: "w-later",
            check: "context.instructions_verified",
            match: "README.md:2",
            reason: "independently reviewed in a follow-up commit",
            by: "Contributor B",
          },
        ],
      };
      const secondHead = r.commit(
        {
          [WAIVER_FILE]: JSON.stringify(updated, null, 2) + "\n",
          ".agent-readiness/config.json": JSON.stringify(
            {
              schema: "agent-readiness/config@1",
              commands: [{ component: "app", kind: "test", cmd: "npm test", reason: "canonical runner", by: "Contributor B" }],
            },
            null,
            2,
          ) + "\n",
        },
        "independent review and config",
        "Contributor B <b@example.com>",
      );

      const rec2 = loadWaivers(r.dir, rubric, "2026-12-03")! as ProvenancedWaiverRecord;
      const prov2 = attachWaiverProvenance(rec2, r.dir, secondHead, r.dir);
      const later = prov2.find((p) => p.id === "w-later")!;
      assert.equal(later.git?.commit, secondHead);
      assert.equal(later.git?.author, "Contributor B <b@example.com>");
      assert.equal(later.sameCommitSelfReviewed, undefined);

      // Config provenance derives author + commit from git history.
      const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
      audit.commandConfig = {
        digest: "abc",
        entries: [{ component: "app", kind: "test", cmd: "npm test", cwd: ".", reason: "canonical runner", by: "Contributor B" }],
        rejected: [],
        ignored: null,
      };
      const cfgProv = attachConfigProvenance(audit, r.dir, secondHead, r.dir);
      assert.equal(cfgProv.length, 1);
      assert.equal(cfgProv[0].git?.commit, secondHead);
      assert.equal(cfgProv[0].git?.author, "Contributor B <b@example.com>");
      assert.equal(gitLineProvenance(r.dir, "README.md", 2, secondHead)?.commit, r.head);
    } finally {
      rmSync(r.dir, { recursive: true, force: true });
    }
  });
});

describe("evidence row stamping checked at seal time", () => {
  test("addEvidence stamps every row with auditId and commit, and mismatches/missing stamps are caught", () => {
    const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
    audit.evidence = [];
    const ev = addEvidence(audit, {
      checkId: "bootstrap.cold_replay",
      condition: "clean.test",
      component: "app",
      kind: "test",
      contractId: "cmd-app-test",
      strength: "clean_replay",
      where: "container",
      result: "pass",
      command: "npm test",
      summary: "test passed",
    });
    assert.equal(ev.auditId, audit.id);
    assert.equal(ev.commit, audit.repo.commit);
    assert.deepEqual(evidenceStampErrors(audit, { requireStamp: true }), []);

    // Tampered auditId or commit from a recycled row is rejected.
    (ev as StampedEvidence).auditId = "aud-other-0000";
    assert.match(evidenceStampErrors(audit, { requireStamp: false }).join("\n"), /stamped for audit aud-other-0000, not/);
    const report = reportFor(audit);
    assert.ok(consistencyErrors(audit, report, { schema: "agent-readiness/roadmap@1", owner: null, targets: null, items: [], updatedBy: "x", updatedAt: "" }).some((e) => /stamped for audit aud-other-0000/.test(e)));

    (ev as StampedEvidence).auditId = audit.id;
    (ev as StampedEvidence).commit = "deadbeef";
    assert.match(evidenceStampErrors(audit, { requireStamp: false }).join("\n"), /stamped for commit deadbeef, not/);

    // Missing stamp fails when requireStamp is true (enforced by seal()).
    delete (ev as StampedEvidence).commit;
    assert.deepEqual(evidenceStampErrors(audit, { requireStamp: false }), []);
    assert.match(evidenceStampErrors(audit, { requireStamp: true }).join("\n"), /missing its auditId\/commit stamp/);
  });
});

describe("ci-attested vs local unkeyed seal distinction", () => {
  test("sealInfo and oidcAttestation distinguish local, keyed HMAC, and CI OIDC seals", () => {
    const local = sealInfo({});
    assert.deepEqual(local, { attestation: "local", method: "unkeyed", keyed: false });

    const hmac = sealInfo({ SA_READINESS_SEAL_KEY: "ci-secret" });
    assert.deepEqual(hmac, { attestation: "ci-attested", method: "hmac", keyed: true });

    const futureExp = Math.floor(Date.now() / 1000) + 3600;
    const validJwt = makeJwt({ iss: "https://token.actions.githubusercontent.com", sub: "repo:acme/app:ref:refs/heads/main", exp: futureExp });
    const oidc = sealInfo({ SA_READINESS_OIDC_TOKEN: validJwt });
    assert.equal(oidc.attestation, "ci-attested");
    assert.equal(oidc.method, "oidc");
    assert.equal(oidc.keyed, false);
    assert.equal(oidc.oidc?.issuer, "https://token.actions.githubusercontent.com");
    assert.equal(oidc.oidc?.subject, "repo:acme/app:ref:refs/heads/main");
    assert.match(oidc.oidc?.tokenDigest ?? "", /^[0-9a-f]{64}$/);

    // Expired or malformed OIDC tokens are ignored (fall back to local).
    const expiredJwt = makeJwt({ iss: "https://token.actions.githubusercontent.com", sub: "repo:acme/app", exp: 1000 });
    assert.equal(oidcAttestation({ SA_READINESS_OIDC_TOKEN: expiredJwt }), null);
    assert.equal(oidcAttestation({ SA_READINESS_OIDC_TOKEN: "not-a-jwt" }), null);

    // Status lines distinguish unkeyed local from keyed HMAC and OIDC ci-attested.
    assert.match(sealStatusFor("0".repeat(64), false, "local"), /unkeyed digest \(local, not ci-attested\)/);
    assert.match(sealStatusFor("0".repeat(64), true, "ci-attested"), /keyed \(ci-attested\)/);
    assert.match(sealStatusFor("0".repeat(64), false, "ci-attested"), /ci-attested \(OIDC\)/);
  });

  test("local unkeyed history lines cannot anchor production Level 3/4 ledger runs; ci-attested lines can", () => {
    const targets = { mergeRate: 0.7, firstPass: 0.6, maxChangesRequested: 0.3, minAgentPrs: 20 };
    const control = stats(40, 35, 30, 5);
    const prev = (attestation: "local" | "ci-attested"): AttestedHistoryLine => ({
      id: `aud-${attestation}`,
      kind: "audit",
      date: "2026-09-30",
      commit: "aaa",
      rubric: "2026-12-beta",
      scriptsDigest: "x",
      result: "sealed",
      levels: { app: 3 },
      repoLevel: 3,
      scenarioLevels: {},
      shares: { app: 1 },
      active: ["app"],
      seedPinned: false,
      outcomes: { window: "2026-09-01 to 2026-09-30", agent: stats(20, 18, 16, 2), control, byComponent: { app: stats(20, 18, 16, 2) }, source: "gh" },
      attestation,
    });
    const audit = makeAudit({ components: [{ id: "app", share: 1, faults: "pass" }] });
    audit.seed.pinned = false;
    audit.outcomes = {
      source: "gh",
      window: { from: "2026-10-01", to: "2026-10-31", days: 30 },
      filter: { branchPrefixes: ["cursor/"], labels: [], authors: [], coAuthorTrailers: [] },
      agent: stats(44, 40, 36, 4),
      control,
      byComponent: { app: stats(44, 40, 36, 4) },
      matchedAgentPrs: [],
      multiComponentPrs: 0,
    };

    const withLocal = compute(audit, rubric, [prev("local")], targets, "Team A");
    assert.equal(withLocal.levels.get("app")?.level, 3, "a local unkeyed audit cannot anchor a production Level 4 window");

    const withCi = compute(audit, rubric, [prev("ci-attested")], targets, "Team A");
    assert.equal(withCi.levels.get("app")?.level, 4, "a ci-attested audit anchors the Level 4 ledger run");
  });

  test("verifySeal and ciAttestedHistory enforce evidence stamps and separate local from ci-attested seals", () => {
    const r = gitRepo({ "package.json": JSON.stringify({ name: "app" }) });
    const prevKey = process.env.SA_READINESS_SEAL_KEY;
    const prevOidc = process.env.SA_READINESS_OIDC_TOKEN;
    delete process.env.SA_READINESS_SEAL_KEY;
    delete process.env.SA_READINESS_OIDC_TOKEN;
    try {
      const p = paths(r.dir);
      const makeSealed = (id: string, mode: "local" | "oidc" | "hmac", key: string | null = null, tamperCommit = false): { audit: Audit; line: AttestedHistoryLine } => {
        const audit = makeAudit({ components: [{ id: "app", share: 1 }] });
        audit.id = id;
        audit.repo.commit = r.head;
        audit.skill.scriptsDigest = skillDigest();
        audit.evidence = [];
        const ev = addEvidence(audit, { checkId: "bootstrap.cold_replay", condition: "clean.test", component: "app", strength: "clean_replay", where: "container", result: "pass", summary: "ok" });
        if (tamperCommit) (ev as StampedEvidence).commit = "0000000000000000000000000000000000000000";
        const rep = {} as ReportJson;
        const repText = JSON.stringify(rep, null, 2) + "\n";
        const line: AttestedHistoryLine = {
          id,
          kind: "audit",
          date: "2026-12-03",
          commit: r.head,
          rubric: audit.rubric,
          scriptsDigest: audit.skill.scriptsDigest,
          result: "sealed",
          levels: { app: 1 },
          repoLevel: 1,
          scenarioLevels: {},
          shares: { app: 1 },
          active: ["app"],
          seedPinned: false,
          attestation: mode === "local" ? "local" : "ci-attested",
        };
        audit.state = "sealed";
        const sealed: AttestedSeal = {
          at: audit.createdAt,
          digest: "",
          reportJsonDigest: sha256(repText),
          reportMdDigest: sha256(""),
          reportHtmlDigest: sha256(""),
          historyLineDigest: sha256(stableStringify(line)),
          keyed: mode === "hmac",
          attestation: mode === "local" ? "local" : "ci-attested",
          attestationMethod: mode === "local" ? "unkeyed" : mode,
          ...(mode === "oidc" ? { oidcIssuer: "https://token.actions.githubusercontent.com", oidcSubject: "repo:acme/app:ref:refs/heads/main", oidcTokenDigest: sha256("tok") } : {}),
        };
        audit.sealed = sealed;
        audit.sealed.digest = auditDigest(audit, key);
        storeAudit(p, audit, rep, "", "");
        appendHistory(p, line);
        return { audit, line };
      };

      const localEntry = makeSealed("aud-local-1", "local");
      const oidcEntry = makeSealed("aud-oidc-1", "oidc");
      const tampered = makeSealed("aud-tampered-1", "oidc", null, true);

      assert.equal(sealAttestationOf(localEntry.audit.sealed), "local");
      assert.equal(isCiAttested(localEntry.audit.sealed), false);
      assert.equal(isCiAttested(oidcEntry.audit.sealed), true);

      const vLocal = verifySeal(p, "aud-local-1", { tierExternal: false });
      assert.equal(vLocal.attestation, "local");
      assert.equal(vLocal.ciAttested, false);

      const vOidc = verifySeal(p, "aud-oidc-1", { tierExternal: false });
      assert.equal(vOidc.attestation, "ci-attested");
      assert.equal(vOidc.ciAttested, true);
      assert.ok(vOidc.lines.some((l) => /ci-attested OIDC seal matches/.test(l)));

      const vTampered = verifySeal(p, "aud-tampered-1", { tierExternal: false });
      assert.equal(vTampered.ok, false);
      assert.ok(vTampered.lines.some((l) => /stamped for commit 0000000/.test(l)));

      const attestedOnly = ciAttestedHistory(p, [localEntry.line, oidcEntry.line, tampered.line]);
      assert.deepEqual(attestedOnly.map((h) => h.id), ["aud-oidc-1"]);
    } finally {
      if (prevKey !== undefined) process.env.SA_READINESS_SEAL_KEY = prevKey;
      if (prevOidc !== undefined) process.env.SA_READINESS_OIDC_TOKEN = prevOidc;
      rmSync(r.dir, { recursive: true, force: true });
    }
  });
});
