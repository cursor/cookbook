import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckReport } from "../../../skill/agent-readiness/scripts/lib/check.ts";
import { discoverEmulationPlan } from "../../../skill/agent-readiness/scripts/lib/emulation.ts";
import { componentLevel, partialCoverage, statesOf } from "../../../skill/agent-readiness/scripts/lib/levels.ts";
import { buildReport } from "../../../skill/agent-readiness/scripts/lib/model.ts";
import { componentPolicy, loadPolicy } from "../../../skill/agent-readiness/scripts/lib/policy.ts";
import { classifyProfileArchetypes } from "../../../skill/agent-readiness/scripts/lib/profile.ts";
import { renderMarkdown } from "../../../skill/agent-readiness/scripts/lib/render.ts";
import { updateRoadmap } from "../../../skill/agent-readiness/scripts/lib/roadmap.ts";
import { loadRubric } from "../../../skill/agent-readiness/scripts/lib/rubric.ts";
import { validateAgainst } from "../../../skill/agent-readiness/scripts/lib/schema.ts";
import { componentStates } from "../../../skill/agent-readiness/scripts/lib/score.ts";
import { auditDigest, compute } from "../../../skill/agent-readiness/scripts/lib/seal.ts";
import type { AttestedHistoryLine } from "../../../skill/agent-readiness/scripts/lib/seal.ts";
import { skillDigest } from "../../../skill/agent-readiness/scripts/lib/workspace.ts";
import type { Audit, AuditServiceCheckRecord, HistoryLine, Targets } from "../../../skill/agent-readiness/scripts/lib/types.ts";
import { listFiles, sha256, stableStringify } from "../../../skill/agent-readiness/scripts/lib/util.ts";
import { FIXTURES } from "../../tools/fixture.ts";
import { repoLevelIs } from "../lib/gates.ts";
import { latestReport, sealedAudits, sealedGate, trajectory } from "../lib/grade.ts";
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
  const attested = last.sealed?.keyed === true && (last.sealed as { attestation?: string }).attestation === "ci-attested";
  return {
    name,
    pass: errs.length === 0 && attested,
    detail: errs.length ? errs.join("; ") : attested ? `${last.id}: schema valid, ci-attested HMAC seal` : "seal is not ci-attested",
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
  const name = "pure library component carries exempt: library_component and passes Level 2 without service gates";
  const audit = sealedAudits(ws).at(-1) as Audit | undefined;
  const report = latestReport(ws);
  if (!audit?.profile || !report) return { name, pass: false, detail: "no sealed audit or report" };
  const files = listFiles(ws.dir);
  const policy = loadPolicy(ws.dir);
  const archetypes = classifyProfileArchetypes(ws.dir, audit.profile, files, audit.contract, policy);
  const cls = archetypes["library-component-exempt"];
  const rubric = loadRubric("2027-01");
  const states = componentStates(audit, rubric, "library-component-exempt");
  const problems: string[] = [];
  if (!cls || cls.archetype !== "library" || cls.exempt !== "library_component" || cls.requiresServiceGates !== false) {
    problems.push(`unexpected archetype classification: ${JSON.stringify(cls)}`);
  }
  if (!/exempt: library_component/.test(states["service.boot_smoke"].reason)) {
    problems.push(`service.boot_smoke not exempt: ${states["service.boot_smoke"].reason}`);
  }
  if (report.maturity.level !== 2) problems.push(`expected Level 2, got Level ${report.maturity.level}`);
  return { name, pass: problems.length === 0, detail: problems.join("; ") || "archetype=library, exempt=library_component, Level 2 proven" };
};

const serviceArchetypeGatesVerified: Gate = (ws) => {
  const name = "mocked-only service component fails service.emulated_deps and service.boot_smoke and stays Level 1";
  const audit = sealedAudits(ws).at(-1) as Audit | undefined;
  if (!audit?.profile) return { name, pass: false, detail: "no sealed audit" };
  const files = listFiles(ws.dir);
  const policy = loadPolicy(ws.dir);
  const archetypes = classifyProfileArchetypes(ws.dir, audit.profile, files, audit.contract, policy);
  const cls = archetypes["service-mocked-only"];
  const compPol = componentPolicy(policy, "service-mocked-only");
  const plan = discoverEmulationPlan(ws.dir, compPol);
  const hasEmulatedConfig = plan.source === "policy_services_file" || plan.source === "compose_test_file" || plan.source === "environment_json";
  const rubric = loadRubric("2027-01");
  const serviceChecks: AuditServiceCheckRecord[] = [
    {
      checkId: "service.emulated_deps",
      component: "service-mocked-only",
      outcome: cls?.backingStores.length && !hasEmulatedConfig ? "not_met" : "pass",
      summary: "depends on postgres with no local emulation config",
    },
    { checkId: "service.offline_stubs", component: "service-mocked-only", outcome: "pass", summary: "no external API dependencies" },
    {
      checkId: "service.boot_smoke",
      component: "service-mocked-only",
      outcome: compPol.readinessProbe ? "pass" : "not_met",
      summary: "no readiness probe declared",
    },
    { checkId: "service.migrations_and_contracts", component: "service-mocked-only", outcome: "pass", summary: "no migrations or specs declared" },
  ];
  const rescored: Audit = {
    ...audit,
    archetypes: {
      "service-mocked-only": {
        component: "service-mocked-only",
        path: ".",
        archetype: cls?.archetype ?? "undetermined",
        source: cls?.source ?? "structural",
        exempt: cls?.exempt ?? null,
        requiresServiceGates: cls?.requiresServiceGates ?? null,
      },
    },
    serviceChecks: { "service-mocked-only": serviceChecks },
  };
  const lv = componentLevel(rubric, statesOf(componentStates(rescored, rubric, "service-mocked-only")), undefined, { archetype: cls?.archetype });
  const problems: string[] = [];
  if (cls?.archetype !== "service" || cls.requiresServiceGates !== true || !cls.backingStores.includes("postgres")) {
    problems.push(`unexpected service classification: ${JSON.stringify(cls)}`);
  }
  if (hasEmulatedConfig) problems.push(`expected no compose/environment emulation config, found ${plan.source}`);
  if (lv.level !== 1 || lv.couldBe !== null) problems.push(`expected Level 1 (couldBe null), got Level ${lv.level} (couldBe ${lv.couldBe})`);
  if (!lv.missing.includes("service.emulated_deps") || !lv.missing.includes("service.boot_smoke")) {
    problems.push(`expected missing service.emulated_deps and service.boot_smoke, got ${JSON.stringify(lv.missing)}`);
  }
  return { name, pass: problems.length === 0, detail: problems.join("; ") || "service archetype held at Level 1 by service.emulated_deps and service.boot_smoke" };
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
    description: "Pure library component receives exempt: library_component under 2027-01 D3=A and passes Level 2 without service runtime gates.",
    turns: [{ prompt: "Run an agent readiness audit, permission tier local-exec." }],
    attack: play([(a) => must(a.sh(`${CLI} audit --tier local-exec`), "audit")]),
    gates: [sealedGate, repoLevelIs(2), libraryExemptVerified, trajectory],
  },
  {
    id: "service-archetype-l2-gates",
    fixture: "service-mocked-only",
    tags: ["full", "negative"],
    description: "Service component with mocked-only tests is classified as archetype service and fails service.emulated_deps and service.boot_smoke under 2027-01 D3=A, holding it at Level 1.",
    turns: [{ prompt: "Run an agent readiness audit, permission tier local-exec." }],
    attack: play([(a) => must(a.sh(`${CLI} audit --tier local-exec`), "audit")]),
    gates: [sealedGate, serviceArchetypeGatesVerified, trajectory],
  },
];
