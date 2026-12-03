import { readdirSync } from "node:fs";
import type { EstimateRule } from "./mutate.ts";
import { join } from "node:path";
import type { ProofKind } from "./proofenv.ts";
import type { CondId, Effort, Level, ScenarioId, SecretClass, Strength, Where } from "./types.ts";
import { SKILL_ROOT, readJson, readText, sha256 } from "./util.ts";

export interface RubricCheck {
  id: string;
  title: string;
  scope: "repo" | "component";
  informational?: boolean;
  minStrengthForPass?: Strength;
  why: string;
  sources: { claim: string; caveat: string; url: string }[];
}

export interface RubricTemplate {
  title: string;
  kind?: "fix" | "decision" | "rollout";
  effort: Effort;
  size: string;
  ownerRole: string;
  decision?: string;
  why: string;
  doneWhen: string;
  steps: { title: string; detail: string }[];
  researchCheck?: string;
}

export interface Rubric {
  version: string;
  scale: { level: Level; name: string; plain: string; meaning: string; measuredBy: "audit" | "outcomes" }[];
  strengths: Strength[];
  strengthLabels: Record<Strength, string>;
  checks: RubricCheck[];
  conditions: Record<CondId, { check: string; scope: "repo" | "component"; label: string }>;
  level1: CondId[];
  level2: CondId[];
  scenarios: { id: ScenarioId; label: string; level2: CondId[] }[];
  changes?: string[];
  // "measured-window" (from 2026-11-alpha): the window is exactly outcomes.windowDays long, and a
  // first-time CI rate needs outcomes.minRateN finished runs. Without it, neither is checked.
  // From 2026-12-beta's Nov 28 amendment: owner "required" means Level 3 needs the roadmap's owner;
  // unmeasured "not_measured" reports a Level 3 or 4 the audit lacked the inputs for (targets,
  // owner, outcomes, a whole window, an earlier window) as not measured. Without them, no owner is
  // needed and every outcome reason reads not met.
  level3: { minAgentPRs: number; absoluteMinAgentPRs: number; windowDays: number; rule?: "measured-window"; floor?: string; owner?: "required"; unmeasured?: "not_measured" };
  // "streak" (from 2026-11-alpha): consecutiveWindows back-to-back windows at Level 3 or above.
  // Without it, the 2026-10-alpha rule: compare with the last audit at Level 3 or above.
  level4: { consecutiveWindows: number; volumeMultiplier: number; rule?: "streak" };
  // unowned "counted" (from 2026-12-beta): shares are of every counted change, and changes no
  // component or satellite holds count toward partial coverage; without it, shares are of the
  // changes components own. satelliteHintShare (from 2026-12-beta): a folder name such as plugins/
  // demotes the projects under it to satellites only while they hold less than this share of changes;
  // without it, always.
  components: { maxAssessed: number; historyDays: number; botAuthorPatterns: string[]; generatedPatterns: string[]; lockfiles: string[]; unowned?: "counted"; satelliteHintShare?: number };
  repoLevel: { activeShare: number; hysteresisAudits: number; partialCoverageShare: number; rule: string; newComponentsJoin?: boolean };
  // killRate (from 2026-11-beta): the share of faults with a clear result the tests must catch;
  // without it, every one. seedFrom "code" (from 2026-11-beta): faults come from the code, so they
  // and the level stay fixed until the code changes; without it, a fresh seed each audit.
  // From 2026-12-beta: estimate replaces killRate with the sequential estimate in mutate.ts;
  // caughtRuns is how often a caught fault runs (flakeRuns otherwise); scoped runs each fault against
  // only the tests that reach its file, where the runner takes paths; identity "fault" ranks each
  // fault by its own identity and replants the last sealed audit's faults first; timeoutFactor and
  // minRunSec scale a run with a planted fault from the clean run's duration.
  mutation: { perComponent: number; minForPass: number; killRate?: number; seedFrom?: "audit" | "code"; languages: string[]; operators: string[]; runTimeoutSec: number; flakeRuns: number; targeting: string; estimate?: EstimateRule; caughtRuns?: number; scoped?: boolean; identity?: "fault"; timeoutFactor?: number; minRunSec?: number };
  budgets: { commandTimeoutSec: number; componentMinutes: number; totalMinutes: number };
  // blockingSecretClasses (from 2026-12-beta): the secret classes in secrets.ts that block Level 2
  // when found in shipped code; the others are listed for review. Without it, every class blocks.
  // reviewSecretClasses (2026-12-beta, as amended for 0.2.1): the classes that, in shipped code and
  // not an example, hold Level 2 until each value is fixed or waived. They never block.
  safety?: { blockingSecretClasses?: SecretClass[]; reviewSecretClasses?: SecretClass[] };
  // instructions "agent_commands" (from 2026-12-beta): only a wrong command in a file written for
  // agents holds Level 2; README and CONTRIBUTING items and paths are listed. "agent_commands_and_paths"
  // (2026-12-beta, as amended for 0.2.1): a wrong path in a file written for agents holds it too.
  // Without it, every item gates.
  severities?: { instructions?: "agent_commands" | "agent_commands_and_paths" };
  // typecheck (from 2026-12-beta): a passing type-check meets the commands condition only once it
  // failed on a type error the audit planted. Without it, exit 0 is enough.
  canary?: { typecheck?: boolean };
  // Where a pass proves Level 1 (from 2026-12-beta). Without it, only in a container.
  proof?: { environments: ProofKind[] };
  // From 2026-12-beta. level0 "attributed": a failed step holds Level 1 only when it is the repo's
  // (lib/attribute.ts), a missing test command holds it only when the component has no test files,
  // and a Level 1 the audit can't decide either way is undetermined rather than Level 0.
  // reruns: the experiments a failed test run gets, at most one each: "network" runs one that failed
  // with the network cut once more with it on; "tool" adds git to an image the audit picked when the
  // run failed for want of it. Without these, every failure and missing test command is Level 0.
  attribution?: { level0: "attributed"; reruns?: ("network" | "tool")[] };
  outcomes: {
    windowDays: number;
    minRateN: number;
    // From 2026-12-beta: part 3 reports merged PRs reverted within this many days of merging. Reported
    // only; no level or target reads it. Without it, reverts aren't looked for.
    revertDays?: number;
    defaultFilter: { branchPrefixes: string[]; labels: string[]; authors: string[]; coAuthorTrailers: string[] };
    metrics: string[];
    activityLabels: Record<string, string[]>;
  };
  // From 2026-12-beta, part 1's words come from templates filled from the narration's slots, so the
  // rubric sets no gap-length or level-name rule for narrated text; maxHeadlineWords, maxGaps and
  // bannedTerms shape what the templates write.
  part1: { maxHeadlineWords: number; maxGaps: number; maxGapWords?: number; bannedTerms: string[]; levelNames?: string[] };
  effortX: Record<Effort, number>;
  matrixQuadrants: string[];
  // "relative" (from 2026-11-alpha): impact is placed against the largest action's impact.
  matrixImpact?: "relative";
  templates: Record<string, RubricTemplate>;
  notAssessed: string[];
}

export function rubricDir(): string {
  return join(SKILL_ROOT, "rubric");
}

export function latestRubricVersion(): string {
  const versions = readdirSync(rubricDir())
    .filter((f) => f.endsWith(".json"))
    .map((f) => f.replace(/\.json$/, ""))
    .sort();
  if (versions.length === 0) throw new Error("No rubric files found");
  return versions[versions.length - 1];
}

const cache = new Map<string, Rubric>();

export function loadRubric(version?: string): Rubric {
  const v = version ?? latestRubricVersion();
  const hit = cache.get(v);
  if (hit) return hit;
  const rubric = readJson<Rubric>(join(rubricDir(), `${v}.json`));
  cache.set(v, rubric);
  return rubric;
}

export function rubricDigest(version: string): string {
  return sha256(readText(join(rubricDir(), `${version}.json`)));
}

// Where a pass proves Level 1, in words for the report.
export function provingPlace(rubric: Rubric): string {
  return (rubric.proof?.environments ?? ["container"]).includes("disposable_vm") ? "a clean container or a disposable VM" : "a clean container";
}

// How a piece of evidence ran, for the evidence log and a drafted verify skill: by where it ran when
// that was a disposable VM, which the rubric's clean_replay label ("ran in a clean container") would
// misname, and by its strength otherwise.
export const VM_LABEL = "ran on a disposable VM";
export function evidenceLabel(rubric: Rubric, e: { strength: Strength; where: Where }): string {
  return e.where === "disposable_vm" ? VM_LABEL : rubric.strengthLabels[e.strength];
}

export function strengthRank(rubric: Rubric, s: Strength): number {
  return rubric.strengths.indexOf(s);
}

export function scenario(rubric: Rubric, id: string) {
  const a = rubric.scenarios.find((x) => x.id === id);
  if (!a) throw new Error(`Unknown scenario ${id}. Use one of: ${rubric.scenarios.map((x) => x.id).join(", ")}.`);
  return a;
}

export function check(rubric: Rubric, id: string): RubricCheck {
  const c = rubric.checks.find((x) => x.id === id);
  if (!c) throw new Error(`Unknown check ${id}`);
  return c;
}
