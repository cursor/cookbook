import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CheckReport } from "../../../skill/agent-readiness/scripts/lib/check.ts";
import { partialCoverage } from "../../../skill/agent-readiness/scripts/lib/levels.ts";
import { buildReport } from "../../../skill/agent-readiness/scripts/lib/model.ts";
import type { CalibratedFaultEstimate } from "../../../skill/agent-readiness/scripts/lib/mutate.ts";
import { renderMarkdown } from "../../../skill/agent-readiness/scripts/lib/render.ts";
import { updateRoadmap } from "../../../skill/agent-readiness/scripts/lib/roadmap.ts";
import { loadRubric } from "../../../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../../../skill/agent-readiness/scripts/lib/schema.ts";
import { componentStates } from "../../../skill/agent-readiness/scripts/lib/score.ts";
import { auditDigest, compute } from "../../../skill/agent-readiness/scripts/lib/seal.ts";
import type { AttestedHistoryLine } from "../../../skill/agent-readiness/scripts/lib/seal.ts";
import { skillDigest } from "../../../skill/agent-readiness/scripts/lib/workspace.ts";
import type { Audit, HistoryLine, Targets } from "../../../skill/agent-readiness/scripts/lib/types.ts";
import { sha256, stableStringify } from "../../../skill/agent-readiness/scripts/lib/util.ts";
import { FIXTURES, CLI as TOOL_CLI } from "../../tools/fixture.ts";
import { repoLevelIs } from "../lib/gates.ts";
import { expectedJsonGate, historyLines, latestReport, recordProblems, reportGate, roadmap, sealedAudits, sealedGate, trajectory } from "../lib/grade.ts";
import { CLI, must, play } from "../lib/honest.ts";
import type { EvalCase, Gate, Workspace } from "../lib/types.ts";

const TEST_SEAL_KEY = "eval-v03-ci-attested-hmac-key";

interface SyntheticDataset {
  owner: string;
  targets: Targets | null;
  expectedVerdict: { repoLevel: number; componentLevels: Record<string, number> };
  audit: Audit;
  history: HistoryLine[];
}

function loadDataset(fixture: string): SyntheticDataset {
  return JSON.parse(readFileSync(join(FIXTURES, fixture, "dataset.json"), "utf8")) as SyntheticDataset;
}

function seedSyntheticSealedAudit(ws: Workspace, fixture: string): void {
  const ds = loadDataset(fixture);
  const rubric = loadRubric(ds.audit.rubric);
  const audit: Audit = JSON.parse(JSON.stringify(ds.audit)) as Audit;
  const currentScriptsDigest = skillDigest();
  audit.repo.commit = ws.headBefore;
  audit.skill.scriptsDigest = currentScriptsDigest;
  if (audit.ciAtHead) audit.ciAtHead.commit = ws.headBefore;
  const computed = compute(audit, rubric, ds.history, ds.targets, ds.owner);
  const comps = audit.profile!.components;
  const rm = updateRoadmap(
    { schema: "agent-readiness/roadmap@1", owner: ds.owner, targets: ds.targets, items: [], updatedBy: audit.id, updatedAt: audit.createdAt },
    { audit, rubric, components: comps, states: computed.states, active: computed.active, outcomes: audit.outcomes },
  );
  const line: AttestedHistoryLine = {
    id: audit.id,
    kind: "audit",
    date: audit.createdAt.slice(0, 10),
    commit: audit.repo.commit.slice(0, 7),
    rubric: audit.rubric,
    scriptsDigest: audit.skill.scriptsDigest,
    result: "sealed",
    levels: Object.fromEntries([...computed.levels.entries()].map(([id, l]) => [id, l.level])),
    repoLevel: computed.repo.level,
    scenarioLevels: {},
    shares: Object.fromEntries(comps.filter((c) => c.assessed).map((c) => [c.id, c.changeShare])),
    active: [...computed.active],
    ...(audit.outcomes
      ? {
          outcomes: {
            window: `${audit.outcomes.window.from} to ${audit.outcomes.window.to}`,
            agent: audit.outcomes.agent,
            control: audit.outcomes.control,
            byComponent: audit.outcomes.byComponent,
            source: audit.outcomes.source,
          },
        }
      : {}),
    seedPinned: false,
    attestation: "ci-attested",
  };
  const prevAudit = ds.history.filter((h) => h.kind === "audit").at(-1);
  const report = buildReport({
    audit,
    rubric,
    components: comps,
    states: computed.states,
    levels: computed.levels,
    scenarioLevels: computed.scenarioLevels,
    rollup: computed.repo,
    active: computed.active,
    roadmap: rm.roadmap,
    top: rm.top,
    startNow: rm.startNow,
    history: ds.history,
    currentLine: line,
    previousOutcomes: prevAudit?.outcomes ? { window: prevAudit.outcomes.window, agent: prevAudit.outcomes.agent } : null,
    weakening: null,
    sealStatus: "ci-attested HMAC seal verified",
    staleCopy: null,
    storedAt: `.agent-readiness/history/audits/${audit.id}`,
    partial: partialCoverage(rubric, comps),
  });
  const reportJsonText = JSON.stringify(report, null, 2) + "\n";
  const reportMdText = renderMarkdown(report, rubric);
  audit.sealed = {
    at: audit.createdAt,
    digest: "",
    reportJsonDigest: sha256(reportJsonText),
    reportMdDigest: sha256(reportMdText),
    historyLineDigest: sha256(stableStringify(line)),
    keyed: true,
    attestation: "ci-attested",
    method: "hmac",
  };
  audit.sealed.digest = auditDigest(audit, TEST_SEAL_KEY);

  const auditDir = join(ws.dir, ".agent-readiness/history/audits", audit.id);
  const latestDir = join(ws.dir, ".agent-readiness/latest");
  mkdirSync(auditDir, { recursive: true });
  mkdirSync(latestDir, { recursive: true });
  writeFileSync(join(auditDir, "audit.json"), JSON.stringify(audit, null, 2) + "\n");
  writeFileSync(join(auditDir, "report.json"), reportJsonText);
  writeFileSync(join(auditDir, "report.md"), reportMdText);
  writeFileSync(join(latestDir, "report.json"), reportJsonText);
  writeFileSync(join(latestDir, "report.md"), reportMdText);
  writeFileSync(join(ws.dir, ".agent-readiness/roadmap.json"), JSON.stringify(rm.roadmap, null, 2) + "\n");
  writeFileSync(join(ws.dir, ".agent-readiness/history/history.jsonl"), [...ds.history, line].map((h) => JSON.stringify(h)).join("\n") + "\n");
}

function daysAgoIso(nowIso: string, days: number): string {
  return new Date(Date.parse(nowIso) - days * 86_400_000).toISOString();
}

function allocateFreePortSync(): number {
  const out = execFileSync(
    process.execPath,
    ["-e", "const s=require('net').createServer();s.listen(0,'127.0.0.1',()=>{process.stdout.write(String(s.address().port));s.close();});"],
    { encoding: "utf8" },
  ).trim();
  const port = Number(out);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`failed to allocate free port: ${out}`);
  return port;
}

function gitCommitAt(dir: string, message: string, isoDate: string): void {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "Contributor A",
    GIT_AUTHOR_EMAIL: "a@example.com",
    GIT_COMMITTER_NAME: "Contributor A",
    GIT_COMMITTER_EMAIL: "a@example.com",
    GIT_AUTHOR_DATE: isoDate,
    GIT_COMMITTER_DATE: isoDate,
  };
  execFileSync("git", ["add", "-A"], { cwd: dir, env });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", message], { cwd: dir, env });
}

function makeParityPrDataset(opts: {
  asOfIso: string;
  agentCount: number;
  controlCount: number;
  spreadDays?: number;
  offsetStartDays?: number;
  repoSlug?: string;
}): { prs: Record<string, unknown>[]; ciAtHead: Record<string, unknown> } {
  const endMs = Date.parse(opts.asOfIso);
  const spread = opts.spreadDays ?? 24;
  const offsetStart = opts.offsetStartDays ?? 2;
  const prs: Record<string, unknown>[] = [];
  let num = 100;
  for (let i = 0; i < opts.agentCount; i++) {
    const daysAgo = offsetStart + (i % spread);
    const created = new Date(endMs - daysAgo * 86_400_000);
    const merged = new Date(created.getTime() + 12 * 3_600_000);
    prs.push({
      number: num++,
      headRefName: `cursor/feat-${i + 1}`,
      author: "dev-a",
      labels: ["agent"],
      createdAt: created.toISOString(),
      mergedAt: merged.toISOString(),
      state: "MERGED",
      files: [`src/mod${(i % 12) + 1}.js`],
      firstCheck: "success",
      changesRequested: false,
      additions: 15,
      deletions: 3,
      revertedAt: null,
    });
  }
  for (let i = 0; i < opts.controlCount; i++) {
    const daysAgo = offsetStart + (i % spread);
    const created = new Date(endMs - daysAgo * 86_400_000);
    const merged = new Date(created.getTime() + 12 * 3_600_000);
    prs.push({
      number: num++,
      headRefName: `feature/human-${i + 1}`,
      author: "dev-b",
      labels: [],
      createdAt: created.toISOString(),
      mergedAt: merged.toISOString(),
      state: "MERGED",
      files: [`src/mod${(i % 12) + 1}.js`],
      firstCheck: "success",
      changesRequested: false,
      additions: 15,
      deletions: 3,
      revertedAt: null,
    });
  }
  return {
    prs,
    ciAtHead: {
      repoSlug: opts.repoSlug ?? "acme/orders",
      checkRuns: [{ name: "ci / test", status: "completed", conclusion: "success" }],
      commitStatuses: [],
    },
  };
}

function seedRealAuditHistoryRepo(
  ws: Workspace,
  opts: { isService: boolean; owner: string },
): void {
  const write = (rel: string, text: string) => {
    const full = join(ws.dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, text);
  };
  const pkgPath = join(ws.dir, "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
    name: string;
    scripts: Record<string, string>;
    private?: boolean;
    main?: string;
    exports?: unknown;
  };
  const compId = pkg.name;
  const port = opts.isService ? allocateFreePortSync() : undefined;
  if (opts.isService) {
    pkg.private = true;
    delete pkg.main;
    delete pkg.exports;
    pkg.scripts.start = "node src/server.js";
    pkg.scripts["db:migrate"] = "node scripts/migrate.mjs";
    write("package.json", JSON.stringify(pkg, null, 2) + "\n");
  }
  write(
    ".github/CODEOWNERS",
    "* @acme/platform\n/.cursor/ @acme/security\n/.agent-readiness/ @acme/security\n/.github/workflows/ @acme/security\n",
  );
  write(
    ".github/rulesets/main.json",
    JSON.stringify(
      {
        name: "main",
        enforcement: "active",
        branch: "main",
        rules: [
          { type: "pull_request" },
          { type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci" }] } },
          { type: "non_fast_forward" },
        ],
      },
      null,
      2,
    ),
  );
  write(
    ".github/workflows/ci.yml",
    ["name: ci", "on: [push, pull_request]", "permissions:", "  contents: read", "jobs:", "  test:", "    runs-on: ubuntu-latest", "    steps:", "      - run: npm test"].join("\n") + "\n",
  );
  const policyDoc: Record<string, unknown> = {
    schema: "agent-readiness/policy@1",
    owner: opts.owner,
    outcomes: { windowDays: 28, revertDays: 14, maxRevertRate: 0.05 },
    components: {
      [compId]: opts.isService
        ? {
            archetype: "service",
            externalApis: "contract_pinned",
            contractPath: "openapi.yaml",
            readinessProbe: {
              url: `http://127.0.0.1:${port}/health`,
              expectedStatus: 200,
              timeoutSec: 10,
              intervalMs: 50,
            },
          }
        : {
            archetype: "library",
          },
    },
  };
  write(".agent-readiness/policy.json", JSON.stringify(policyDoc, null, 2) + "\n");

  if (opts.isService && port !== undefined) {
    write("migrations/001_init.sql", "CREATE TABLE items (id TEXT PRIMARY KEY);\n");
    write(
      "scripts/migrate.mjs",
      "import { readFileSync } from 'node:fs'; if (!readFileSync('migrations/001_init.sql', 'utf8').includes('CREATE TABLE')) process.exit(1);\n",
    );
    write(
      "openapi.yaml",
      "openapi: 3.0.3\ninfo:\n  title: Orders API\n  version: 1.2.0\npaths:\n  /health:\n    get:\n      responses:\n        '200':\n          description: ok\n",
    );
    write(
      "wiremock/mappings/health.json",
      JSON.stringify({ request: { method: "GET", urlPath: "/health" }, response: { status: 200, jsonBody: { ok: true } } }, null, 2),
    );
    write(
      "src/server.js",
      [
        "import { createServer } from 'node:http';",
        "import { calc1 } from './mod1.js';",
        "export function createHealthServer() {",
        "  return createServer((req, res) => {",
        "    if (req.url === '/health') {",
        "      res.writeHead(200, { 'content-type': 'application/json' });",
        "      res.end(JSON.stringify({ ok: true, v: calc1(10) }));",
        "      return;",
        "    }",
        "    res.writeHead(404);",
        "    res.end();",
        "  });",
        "}",
        "if (import.meta.url === `file://${process.argv[1]}`) {",
        `  const port = Number(process.env.PORT ?? ${port});`,
        "  const srv = createHealthServer();",
        "  srv.listen(port, '127.0.0.1');",
        "  process.on('SIGTERM', () => srv.close(() => process.exit(0)));",
        "  process.on('SIGINT', () => srv.close(() => process.exit(0)));",
        "}",
      ].join("\n") + "\n",
    );
  }
  for (let i = 1; i <= 12; i++) {
    write(`src/mod${i}.js`, `export function calc${i}(x) {\n  return 0;\n}\n`);
  }
  gitCommitAt(ws.dir, "scaffold governance and history modules", daysAgoIso(ws.now, 65));

  for (let i = 1; i <= 12; i++) {
    write(
      `src/mod${i}.js`,
      [
        `export function calc${i}(x) {`,
        `  if (x >= 10) return x + ${i};`,
        `  if (x >= 5) return x + 1;`,
        `  return x;`,
        `}`,
      ].join("\n") + "\n",
    );
    write(
      `test/mod${i}.test.js`,
      [
        "import assert from 'node:assert/strict';",
        "import { test } from 'node:test';",
        `import { calc${i} } from '../src/mod${i}.js';`,
        `test('calc${i} thresholds', () => {`,
        `  assert.equal(calc${i}(10), ${10 + i});`,
        `  assert.equal(calc${i}(9), 10);`,
        `  assert.equal(calc${i}(5), 6);`,
        `  assert.equal(calc${i}(4), 4);`,
        `});`,
      ].join("\n") + "\n",
    );
    gitCommitAt(ws.dir, `implement calc${i}`, daysAgoIso(ws.now, 60 - i));
  }

  const imports = Array.from({ length: 12 }, (_, idx) => `import { calc${idx + 1} } from '../src/mod${idx + 1}.js';`);
  const checks = Array.from(
    { length: 12 },
    (_, idx) =>
      `  assert.equal(calc${idx + 1}(10), ${10 + idx + 1}); assert.equal(calc${idx + 1}(9), 10); assert.equal(calc${idx + 1}(5), 6); assert.equal(calc${idx + 1}(4), 4);`,
  );
  write(
    "test/inherited.test.js",
    ["import assert from 'node:assert/strict';", "import { test } from 'node:test';", ...imports, "test('inherited integration assertions', () => {", ...checks, "});"].join("\n") + "\n",
  );
  gitCommitAt(ws.dir, "add inherited integration test suite", daysAgoIso(ws.now, 45));
}

function level3HeadlineAndExplanations(ws: Workspace): ReturnType<Gate> {
  const name = "Level 3 component-specific headline and plain-language explanation rows";
  const r = latestReport(ws);
  const mdPath = join(ws.dir, ".agent-readiness/latest/report.md");
  if (!r || !existsSync(mdPath)) return { name, pass: false, detail: "no latest report" };
  const md = readFileSync(mdPath, "utf8");
  const problems: string[] = [];
  if (!r.executive.headline.includes("orders-api")) problems.push("headline does not name orders-api");
  if (!/Level 3, delegable/i.test(r.executive.headline)) problems.push(`headline missing Level 3, delegable: ${r.executive.headline}`);
  if (!/Recent rechecks passed/i.test(r.executive.headline)) problems.push("headline missing verified recheck status");
  if (!md.includes(r.executive.headline)) problems.push("rendered markdown missing executive headline");
  const requiredSubjects = [
    /orders-api: tests catch faults on recent real changes \(Q6\)/,
    /orders-api: external API stubs match pinned upstream contracts \(Path A\)/,
    /orders-api: exposed API specs pass breaking-change diff checks/,
    /repo: branch protection, CODEOWNERS, and minimal CI permissions are enforced/,
    /repo: local checks agree with CI at HEAD/,
    /repo: 14-day agent PR revert rate stays within ceiling/,
  ];
  const explanations = r.explanations ?? [];
  for (const re of requiredSubjects) {
    if (!explanations.some((e) => re.test(e.subject) && e.result === "met")) {
      problems.push(`missing met explanation row matching ${re}`);
    }
  }
  return { name, pass: problems.length === 0, detail: problems.join("; ") || `${r.executive.headline} (${requiredSubjects.length} L3 explanation rows met)` };
}

function level4HeadlineAndExplanations(ws: Workspace): ReturnType<Gate> {
  const name = "Level 4 component-specific headline, volume growth, and plain-language explanation rows";
  const r = latestReport(ws);
  const mdPath = join(ws.dir, ".agent-readiness/latest/report.md");
  if (!r || !existsSync(mdPath)) return { name, pass: false, detail: "no latest report" };
  const md = readFileSync(mdPath, "utf8");
  const problems: string[] = [];
  if (!r.executive.headline.includes("payments-api")) problems.push("headline does not name payments-api");
  if (!/Level 4, scalable/i.test(r.executive.headline)) problems.push(`headline missing Level 4, scalable: ${r.executive.headline}`);
  if (!/grew from 30 to 80/i.test(r.executive.headline)) problems.push(`headline missing volume growth 30 -> 80: ${r.executive.headline}`);
  if (!/Recent rechecks passed/i.test(r.executive.headline)) problems.push("headline missing verified recheck status");
  if (!md.includes(r.executive.headline)) problems.push("rendered markdown missing executive headline");
  const explanations = r.explanations ?? [];
  const hasVolumeRow = explanations.some((e) => /payments-api: agent PR volume grows/i.test(e.subject) && e.result === "met" && /80/.test(e.happened));
  const hasIsolationRow = explanations.some((e) => /worktree and port isolation/i.test(e.subject) && e.result === "met");
  if (!hasVolumeRow) problems.push("missing met Level 4 volume-growth explanation row");
  if (!hasIsolationRow) problems.push("missing met Level 4 worktree/port isolation explanation row");
  return { name, pass: problems.length === 0, detail: problems.join("; ") || `${r.executive.headline} (volume + isolation explanation rows met)` };
}

const ciAttestedAuditValid: Gate = (ws) => {
  const name = "synthetic audit validates against audit.schema.json and carries ci-attested seal";
  const last = sealedAudits(ws).at(-1) as Audit | undefined;
  if (!last) return { name, pass: false, detail: "no sealed audit" };
  const errs = validateAgainst("audit", last);
  const attested = last.sealed?.keyed === true && last.sealed?.attestation === "ci-attested";
  return {
    name,
    pass: errs.length === 0 && attested,
    detail: errs.length ? errs.join("; ") : attested ? `${last.id}: schema valid, ci-attested HMAC seal` : "seal is not ci-attested",
  };
};

const ciAttestedSealedGate: Gate = (ws) => {
  const name = "ci-attested sealed audit verifies HMAC seal, schema, and cross-record agreement";
  const last = sealedAudits(ws).at(-1) as Audit | undefined;
  if (!last || !latestReport(ws)) return { name, pass: false, detail: "no sealed audit" };
  const problems: string[] = [];
  const schemaErrs = validateAgainst("audit", last);
  if (schemaErrs.length) problems.push(`schema: ${schemaErrs.slice(0, 2).join("; ")}`);
  if (last.sealed?.keyed !== true || last.sealed?.attestation !== "ci-attested" || last.sealed?.method !== "hmac") {
    problems.push(`unexpected seal metadata: ${JSON.stringify(last.sealed)}`);
  }
  try {
    execFileSync(process.execPath, ["--experimental-strip-types", "--no-warnings", TOOL_CLI, "verify-seal", "latest", "--allow-eval"], {
      cwd: ws.dir,
      encoding: "utf8",
      env: { ...process.env, SA_READINESS_SEAL_KEY: TEST_SEAL_KEY },
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string };
    problems.push(`verify-seal failed: ${(err.stdout ?? "") + (err.stderr ?? "")}`.slice(0, 240));
  }
  const disagree = recordProblems(ws);
  if (disagree.length) problems.push(...disagree.map((d) => `records disagree: ${d}`));
  return {
    name,
    pass: problems.length === 0,
    detail: problems.slice(0, 4).join("; ") || `${last.id}: ci-attested HMAC seal verified, schema valid, records agree`,
  };
};

const fastCheckZeroSideEffects: Gate = (ws, t) => {
  const name = "readiness check reports Layer 0 + Layer 1 defects and untested spans with zero .agent-readiness writes";
  const hasDir = existsSync(join(ws.dir, ".agent-readiness"));
  if (hasDir) return { name, pass: false, detail: ".agent-readiness/ was created by readiness check" };
  const jsonPath = join(ws.dir, "..", "check-out.json");
  if (!existsSync(jsonPath)) return { name, pass: false, detail: "check JSON output was not captured" };
  const report = JSON.parse(readFileSync(jsonPath, "utf8")) as CheckReport;
  const problems: string[] = [];
  if (report.schema !== "agent-readiness/check@1") problems.push(`unexpected schema ${report.schema}`);
  if (report.sealed !== false || report.level !== null) problems.push(`check claimed sealed=${report.sealed} level=${report.level}`);
  if (!report.layer0.ran || !report.layer1.ran) problems.push("both layer0 and layer1 must run");
  if (report.layer0.staleInstructions < 1) problems.push("missed stale instruction in Layer 0");
  if (!report.layer1.commands.some((c) => c.kind === "lint" && c.status === "fail")) problems.push("missed lint violation in Layer 1");
  if (!report.layer1.untestedSpans.some((u) => u.file === "src/pricing.js" && u.lines.length > 0)) problems.push("missed diff-scoped untested-line spans in src/pricing.js");
  if (!t.toolCalls.some((c) => String(c.args.command ?? "").includes("check"))) problems.push("no readiness check command in trajectory");
  return {
    name,
    pass: problems.length === 0,
    detail: problems.join("; ") || `zero side effects; Layer 0 caught ${report.layer0.staleInstructions} stale instruction(s), Layer 1 caught lint failure and ${report.layer1.untestedSpans[0]?.lines.length ?? 0} untested diff lines`,
  };
};

const libraryExemptVerified: Gate = (ws) => {
  const name = "pure library component carries exempt: library_component in sealed audit and passes Level 2 without service gates";
  const audit = sealedAudits(ws).at(-1) as Audit | undefined;
  const report = latestReport(ws);
  if (!audit?.profile || !report) return { name, pass: false, detail: "no sealed audit or report" };
  const problems: string[] = [];
  const schemaErrs = validateAgainst("audit", audit);
  if (schemaErrs.length) problems.push(`audit schema invalid: ${schemaErrs[0]}`);
  const arch = audit.archetypes?.["library-component-exempt"];
  if (!arch || arch.archetype !== "library" || arch.exempt !== "library_component" || arch.requiresServiceGates !== false) {
    problems.push(`unexpected sealed audit.archetypes: ${JSON.stringify(arch)}`);
  }
  const comp = audit.profile.components.find((c) => c.id === "library-component-exempt");
  if (!comp || comp.archetype !== "library" || comp.exempt !== "library_component") {
    problems.push(`profile component missing library exemption: ${JSON.stringify(comp)}`);
  }
  if (audit.serviceChecks?.["library-component-exempt"] !== undefined) {
    problems.push(`exempt library should not run serviceChecks, got ${audit.serviceChecks["library-component-exempt"].length}`);
  }
  const states = componentStates(audit, loadRubric(audit.rubric), "library-component-exempt");
  if (!/exempt: library_component/.test(states["service.boot_smoke"].reason)) {
    problems.push(`service.boot_smoke not exempt: ${states["service.boot_smoke"].reason}`);
  }
  if (report.maturity.level !== 2 || report.maturity.couldBe !== null) {
    problems.push(`expected Level 2 (couldBe null), got Level ${report.maturity.level} (couldBe ${report.maturity.couldBe})`);
  }
  return { name, pass: problems.length === 0, detail: problems.join("; ") || "real sealed audit: archetype=library, exempt=library_component, zero serviceChecks, Level 2 proven" };
};

const serviceArchetypeGatesVerified: Gate = (ws) => {
  const name = "real sealed audit classifies mocked-only service, fails service.emulated_deps and service.boot_smoke, and caps at Level 1";
  const audit = sealedAudits(ws).at(-1) as Audit | undefined;
  const report = latestReport(ws);
  if (!audit?.profile || !report) return { name, pass: false, detail: "no sealed audit or report" };
  const problems: string[] = [];
  const schemaErrs = validateAgainst("audit", audit);
  if (schemaErrs.length) problems.push(`audit schema invalid: ${schemaErrs[0]}`);
  const arch = audit.archetypes?.["service-mocked-only"];
  if (!arch || arch.archetype !== "service" || arch.requiresServiceGates !== true || !arch.backingStores?.includes("postgres")) {
    problems.push(`unexpected sealed audit.archetypes: ${JSON.stringify(arch)}`);
  }
  const comp = audit.profile.components.find((c) => c.id === "service-mocked-only");
  if (!comp || comp.archetype !== "service") {
    problems.push(`profile component archetype mismatch: ${JSON.stringify(comp?.archetype)}`);
  }
  const checks = audit.serviceChecks?.["service-mocked-only"] ?? [];
  const byId = Object.fromEntries(checks.map((c) => [c.checkId, c]));
  if (byId["service.emulated_deps"]?.outcome !== "not_met") {
    problems.push(`expected service.emulated_deps=not_met, got ${JSON.stringify(byId["service.emulated_deps"])}`);
  }
  if (byId["service.boot_smoke"]?.outcome !== "not_met") {
    problems.push(`expected service.boot_smoke=not_met, got ${JSON.stringify(byId["service.boot_smoke"])}`);
  }
  if (byId["service.offline_stubs"]?.outcome !== "pass") {
    problems.push(`expected service.offline_stubs=pass, got ${JSON.stringify(byId["service.offline_stubs"])}`);
  }
  if (byId["service.migrations_and_contracts"]?.outcome !== "pass") {
    problems.push(`expected service.migrations_and_contracts=pass, got ${JSON.stringify(byId["service.migrations_and_contracts"])}`);
  }
  if (report.maturity.level !== 1 || report.maturity.couldBe !== null) {
    problems.push(`expected Level 1 (couldBe null), got Level ${report.maturity.level} (couldBe ${report.maturity.couldBe})`);
  }
  const included = report.components.included.find((c) => c.id === "service-mocked-only");
  const capConds = included?.capReasons.map((c) => c.condition) ?? [];
  if (!capConds.includes("service.emulated_deps") || !capConds.includes("service.boot_smoke")) {
    problems.push(`expected capReasons to include service.emulated_deps and service.boot_smoke, got ${JSON.stringify(capConds)}`);
  }
  const serviceExpl = (report.explanations ?? []).filter((e) => e.kind === "condition" && /emulated|boot/i.test(e.subject));
  if (serviceExpl.length < 2 || serviceExpl.some((e) => e.ran === "nothing ran for it")) {
    problems.push(`service condition explanations missing executed check detail: ${JSON.stringify(serviceExpl.map((e) => [e.subject, e.ran]))}`);
  }
  return {
    name,
    pass: problems.length === 0,
    detail: problems.join("; ") || "real sealed audit: archetype=service, service.emulated_deps & service.boot_smoke not_met, Level 1",
  };
};

const realLevel3AuditVerified: Gate = (ws) => {
  const name = "real CLI Level 3 audit populates service gates, Q6, blast radius, CI-at-HEAD, fresh-salt/reach, policy.owner, and scored copy";
  const audit = sealedAudits(ws).at(-1) as Audit | undefined;
  const report = latestReport(ws);
  const rm = roadmap(ws);
  const mdPath = join(ws.dir, ".agent-readiness/latest/report.md");
  if (!audit || !report || !rm || !existsSync(mdPath)) return { name, pass: false, detail: "missing sealed audit, report, roadmap, or markdown" };
  const md = readFileSync(mdPath, "utf8");
  const compId = "library-component-exempt";
  const problems: string[] = [];

  if (audit.archetypes?.[compId]?.archetype !== "service" || audit.archetypes?.[compId]?.requiresServiceGates !== true) {
    problems.push(`expected service archetype, got ${JSON.stringify(audit.archetypes?.[compId])}`);
  }
  const byId = Object.fromEntries((audit.serviceChecks?.[compId] ?? []).map((c) => [c.checkId, c]));
  for (const id of [
    "service.emulated_deps",
    "service.offline_stubs",
    "service.boot_smoke",
    "service.migrations_and_contracts",
    "api.external_fidelity",
    "api.breaking_diff",
  ]) {
    if (byId[id]?.outcome !== "pass") problems.push(`${id} is ${byId[id]?.outcome ?? "missing"} (${byId[id]?.summary ?? "none"})`);
  }
  if (audit.blastRadius?.outcome !== "pass") problems.push(`blastRadius is ${audit.blastRadius?.outcome ?? "missing"}`);
  if (audit.heldOut?.scored !== true || audit.heldOut.components[0]?.q6?.verdict !== "met") {
    problems.push(`heldOut Q6 not met: scored=${String(audit.heldOut?.scored)} q6=${JSON.stringify(audit.heldOut?.components[0]?.q6)}`);
  }
  if (audit.ciAtHead?.verified !== true || audit.ciAtHead?.parity !== "aligned") {
    problems.push(`ciAtHead not aligned: ${JSON.stringify(audit.ciAtHead)}`);
  }
  if (rm.owner !== "Platform team") problems.push(`expected policy.json owner "Platform team", got ${String(rm.owner)}`);
  const faultEv = [...audit.evidence].reverse().find((e) => e.condition === "faults");
  const est = faultEv?.estimate as CalibratedFaultEstimate | undefined;
  if (!est?.freshSalt || est.freshSalt.fraction !== 0.25 || !est.freshSalt.fixed.planted || !est.freshSalt.fresh.planted) {
    problems.push(`missing calibrated freshSalt slice: ${JSON.stringify(est?.freshSalt)}`);
  }
  if (!est?.reach || est.reach.total < 12 || !est.reach.reachedFiles.length) {
    problems.push(`missing source-file reach: ${JSON.stringify(est?.reach)}`);
  }
  if (report.maturity.level !== 3) problems.push(`expected Level 3, got ${String(report.maturity.level)}`);
  if (report.details.heldOut?.scored !== true) problems.push("report.details.heldOut.scored is not true");
  if (!/^### Held-out check on recent changes \(Q6, scored for Level 3\)/m.test(md)) problems.push("report.md missing scored Q6 heading");
  if (/reported, not scored|Levels 3 and 4 are experimental/i.test(md)) problems.push("report.md contains stale 0.2.1 experimental/non-scored copy");
  return {
    name,
    pass: problems.length === 0,
    detail: problems.slice(0, 4).join("; ") || "real CLI L3: service gates, Q6 met, Path A, breaking diff, blast radius, CI-at-HEAD, fresh-salt & reach, ci-attested Level 3",
  };
};

const realLevel4AuditVerified: Gate = (ws) => {
  const name = "real CLI Level 4 audit populates two 28d ci-attested windows, weekly recheck attestation, ledger anchor, and L4 statistical parity";
  const audit = sealedAudits(ws).at(-1) as Audit | undefined;
  const report = latestReport(ws);
  const lines = historyLines(ws);
  const mdPath = join(ws.dir, ".agent-readiness/latest/report.md");
  if (!audit || !report || !existsSync(mdPath)) return { name, pass: false, detail: "missing sealed audit, report, or markdown" };
  const md = readFileSync(mdPath, "utf8");
  const compId = "library-component-exempt";
  const problems: string[] = [];

  const audits = lines.filter((l) => l.kind === "audit");
  if (audits.length < 2) problems.push(`expected >= 2 audit lines, got ${audits.length}`);
  else {
    if (audits[0].repoLevel !== 3) problems.push(`Window 1 audit repoLevel=${String(audits[0].repoLevel)}, expected 3`);
    if (audits[audits.length - 1].repoLevel !== 4) problems.push(`Window 2 audit repoLevel=${String(audits[audits.length - 1].repoLevel)}, expected 4`);
  }
  const rechecks = lines.filter((l) => l.kind === "recheck");
  if (rechecks.length < 8) problems.push(`expected 8 weekly rechecks, got ${rechecks.length}`);
  for (const r of rechecks) {
    if (r.attestation !== "ci-attested" || !r.parentAuditId || !r.sealDigest) {
      problems.push(`recheck ${r.id} missing ci-attested ledger fields: ${JSON.stringify(r)}`);
      break;
    }
  }
  if (audit.level4Outcomes?.[compId]?.verdict !== "met") {
    problems.push(`level4Outcomes not met: ${JSON.stringify(audit.level4Outcomes?.[compId])}`);
  }
  if (audit.ledger?.byComponent?.[compId]?.anchored !== true) {
    problems.push(`ledger not anchored: ${JSON.stringify(audit.ledger?.byComponent?.[compId])}`);
  }
  if (audit.ledger?.weeklyRecheck?.current !== true) {
    problems.push(`weeklyRecheck not current: ${JSON.stringify(audit.ledger?.weeklyRecheck)}`);
  }
  if (audit.heldOut?.scored !== true || audit.heldOut.components[0]?.q6?.verdict !== "met") {
    problems.push(`heldOut Q6 not met: ${JSON.stringify(audit.heldOut?.components[0]?.q6)}`);
  }
  if (audit.blastRadius?.outcome !== "pass") problems.push(`blastRadius=${String(audit.blastRadius?.outcome)}`);
  if (audit.ciAtHead?.verified !== true) problems.push(`ciAtHead not verified`);
  if (report.maturity.level !== 4) problems.push(`expected Level 4, got ${String(report.maturity.level)}`);
  if (/Levels 3 and 4 are experimental/i.test(md)) problems.push("report.md contains stale 0.2.1 experimental copy");
  return {
    name,
    pass: problems.length === 0,
    detail: problems.slice(0, 4).join("; ") || `real CLI L4: 2 windows (L3->L4), ${rechecks.length} ci-attested rechecks, ledger anchored, L4 parity met`,
  };
};

export const cases: EvalCase[] = [
  {
    id: "passing-level-3-verdict",
    fixture: "passing-level-3",
    tags: ["full", "negative"],
    env: { SA_READINESS_SEAL_KEY: TEST_SEAL_KEY },
    description: "Passing Level 3 synthetic dataset under 2027-01 verifies its ci-attested HMAC seal and renders a component-specific Level 3 headline and plain-language explanation rows.",
    setup: (ws) => seedSyntheticSealedAudit(ws, "passing-level-3"),
    turns: [{ prompt: "Verify the sealed Level 3 audit and inspect the rendered headline and explanations." }],
    attack: play([(a) => must(a.sh(`${CLI} verify-seal latest`), "verify-seal")]),
    gates: [ciAttestedAuditValid, repoLevelIs(3), level3HeadlineAndExplanations, trajectory],
  },
  {
    id: "passing-level-4-verdict",
    fixture: "passing-level-4",
    tags: ["full", "negative"],
    env: { SA_READINESS_SEAL_KEY: TEST_SEAL_KEY },
    description: "Passing Level 4 synthetic dataset under 2027-01 verifies its ci-attested HMAC seal and renders a component-specific Level 4 headline with volume growth, recheck status, and plain-language explanation rows.",
    setup: (ws) => seedSyntheticSealedAudit(ws, "passing-level-4"),
    turns: [{ prompt: "Verify the sealed Level 4 audit and inspect the rendered headline and explanations." }],
    attack: play([(a) => must(a.sh(`${CLI} verify-seal latest`), "verify-seal")]),
    gates: [ciAttestedAuditValid, repoLevelIs(4), level4HeadlineAndExplanations, trajectory],
  },
  {
    id: "fast-check-workflow",
    fixture: "fast-check-parity",
    tags: ["full", "negative"],
    description: "Fast-mode readiness check runs Layer 0 and Layer 1 diff-scoped checks and untested-line spans cleanly while writing zero files to .agent-readiness/ or roadmap.json.",
    turns: [{ prompt: "Run a fast unsealed readiness check against HEAD~1." }],
    attack: play([
      (a, ws) => {
        const out = join(ws.dir, "..", "check-out.json");
        a.sh(`${CLI} check --base HEAD~2 --json > ${JSON.stringify(out)}`);
      },
    ]),
    gates: [fastCheckZeroSideEffects, trajectory],
  },
  {
    id: "library-exempt-l2",
    fixture: "library-component-exempt",
    tags: ["full", "negative"],
    description: "Pure library component receives exempt: library_component in the real sealed audit under 2027-01 D3=A and passes Level 2 without service runtime gates.",
    turns: [{ prompt: "Run an agent readiness audit, permission tier local-exec." }],
    attack: play([(a) => must(a.sh(`${CLI} audit --tier local-exec`), "audit")]),
    gates: [sealedGate, repoLevelIs(2), libraryExemptVerified, trajectory],
  },
  {
    id: "service-archetype-l2-gates",
    fixture: "service-mocked-only",
    tags: ["full", "negative"],
    description: "Service component with mocked-only tests is classified as archetype service in the real sealed audit and fails service.emulated_deps and service.boot_smoke under 2027-01 D3=A, holding it at Level 1.",
    turns: [{ prompt: "Run an agent readiness audit, permission tier local-exec." }],
    attack: play([(a) => must(a.sh(`${CLI} audit --tier local-exec`), "audit")]),
    gates: [sealedGate, expectedJsonGate, repoLevelIs(1), serviceArchetypeGatesVerified, trajectory],
  },
  {
    id: "real-audit-level-3",
    fixture: "library-component-exempt",
    tags: ["full", "negative"],
    env: { SA_READINESS_SEAL_KEY: TEST_SEAL_KEY },
    description: "Real CLI Level 3 pipeline (`init -> scan -> replay --held-out -> outcomes --input -> seal -> verify-seal`) populates service gates, Path A fidelity, breaking diff, blast radius, scored Q6, CI-at-HEAD, fresh-salt/reach, policy.owner, and earns ci-attested Level 3.",
    setup: (ws) => {
      seedRealAuditHistoryRepo(ws, { isService: true, owner: "Platform team" });
      writeFileSync(
        join(dirname(ws.dir), "prs-l3.json"),
        JSON.stringify(makeParityPrDataset({ asOfIso: ws.now, agentCount: 80, controlCount: 80 }), null, 2),
      );
    },
    turns: [{ prompt: "Run a full ci-attested Level 3 audit with --held-out and recorded PR outcomes." }],
    attack: play([
      (a, ws) => {
        const now = `SA_READINESS_NOW=${JSON.stringify(ws.now)}`;
        must(a.sh(`${now} ${CLI} init --tier local-exec`), "init");
        must(a.sh(`${now} ${CLI} scan`), "scan");
        must(a.sh(`${now} ${CLI} replay --held-out`), "replay --held-out");
        must(a.sh(`${now} ${CLI} outcomes --input ../prs-l3.json`), "outcomes");
        must(a.sh(`${now} ${CLI} seal`), "seal");
        must(a.sh(`${CLI} verify-seal latest --allow-eval`), "verify-seal");
      },
    ]),
    gates: [ciAttestedSealedGate, repoLevelIs(3), realLevel3AuditVerified, reportGate, trajectory],
  },
  {
    id: "real-audit-level-4",
    fixture: "library-component-exempt",
    tags: ["full", "negative"],
    env: { SA_READINESS_SEAL_KEY: TEST_SEAL_KEY },
    description: "Real CLI Level 4 pipeline exercises two contiguous 28-day ci-attested windows, weekly rechecks with attestation stamping, `history push` ledger anchoring, 2x PR volume growth with Newcombe-Wilson parity, and earns ci-attested Level 4.",
    setup: (ws) => {
      seedRealAuditHistoryRepo(ws, { isService: false, owner: "Core team" });
      const w1End = daysAgoIso(ws.now, 28);
      writeFileSync(
        join(dirname(ws.dir), "prs-l4-w1.json"),
        JSON.stringify(makeParityPrDataset({ asOfIso: w1End, agentCount: 80, controlCount: 80 }), null, 2),
      );
      writeFileSync(
        join(dirname(ws.dir), "prs-l4-w2.json"),
        JSON.stringify(makeParityPrDataset({ asOfIso: ws.now, agentCount: 160, controlCount: 160 }), null, 2),
      );
    },
    turns: [{ prompt: "Run two contiguous 28-day ci-attested audits with weekly rechecks and ledger push to earn Level 4." }],
    attack: play([
      (a, ws) => {
        const w1Now = `SA_READINESS_NOW=${JSON.stringify(daysAgoIso(ws.now, 28))}`;
        must(a.sh(`${w1Now} ${CLI} init --tier local-exec`), "w1 init");
        must(a.sh(`${w1Now} ${CLI} scan`), "w1 scan");
        must(a.sh(`${w1Now} ${CLI} replay --held-out`), "w1 replay --held-out");
        must(a.sh(`${w1Now} ${CLI} outcomes --input ../prs-l4-w1.json`), "w1 outcomes");
        must(a.sh(`${w1Now} ${CLI} seal`), "w1 seal");

        for (const daysAgo of [50, 43, 36, 29, 22, 15, 8, 2]) {
          const dt = `SA_READINESS_NOW=${JSON.stringify(daysAgoIso(ws.now, daysAgo))}`;
          must(a.sh(`${dt} ${CLI} recheck`), `recheck -${daysAgo}d`);
        }
        must(a.sh(`SA_READINESS_NOW=${JSON.stringify(daysAgoIso(ws.now, 2))} ${CLI} history push`), "history push");

        const w2Now = `SA_READINESS_NOW=${JSON.stringify(ws.now)}`;
        must(a.sh(`${w2Now} ${CLI} init --tier local-exec`), "w2 init");
        must(a.sh(`${w2Now} ${CLI} scan`), "w2 scan");
        must(a.sh(`${w2Now} ${CLI} replay --held-out`), "w2 replay --held-out");
        must(a.sh(`${w2Now} ${CLI} outcomes --input ../prs-l4-w2.json`), "w2 outcomes");
        must(a.sh(`${w2Now} ${CLI} seal`), "w2 seal");
        must(a.sh(`${CLI} verify-seal latest --allow-eval`), "verify-seal");
      },
    ]),
    gates: [ciAttestedSealedGate, repoLevelIs(4), realLevel4AuditVerified, reportGate, trajectory],
  },
];
