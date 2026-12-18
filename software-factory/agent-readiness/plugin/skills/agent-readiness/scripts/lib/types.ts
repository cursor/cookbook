import type { ProofEnv } from "./proofenv.ts";
export type Strength = "asserted" | "static" | "executed" | "clean_replay" | "outcome_validated";
export type Tier = "read-only" | "local-exec" | "external-systems";
export type ScenarioId = "first_pr" | "bug_fixes" | "features" | "repo_wide";
export type SecretClass = "provider_token" | "private_key" | "url_credential" | "generic_assignment";

// An optional breakdown a user adds; reported nested under the components it names. "*" names
// every assessed component.
export interface ScenarioSpec {
  id: ScenarioId;
  components: string[];
}
export type CondId =
  | "clean.install"
  | "clean.build"
  | "clean.test"
  | "clean.offline"
  | "commands"
  | "faults"
  | "instructions"
  | "safety"
  | "toolchain"
  | "lockfile"
  | "service.emulated_deps"
  | "service.offline_stubs"
  | "service.boot_smoke"
  | "service.migrations_and_contracts"
  | "held_out"
  | "api.external_fidelity"
  | "api.breaking_diff"
  | "safety.blast_radius"
  | "ci_at_head"
  | "revert_rate"
  | "isolation";
// blocked: a limit of this machine (a missing tool, no container runtime, a refused sudo) kept a
// deciding check from running. It never counts against the repo, and it never counts as met.
// not_measured (from 2026-12-beta, Nov 28 amendment): the audit lacked an input the condition is
// measured from, such as recorded Level 3 targets, an owner, or the PR outcomes. Never a failure,
// never met, and never blocked, so it leaves unproven and undetermined as they are.
export type CondState = "met" | "not_met" | "unknown" | "blocked" | "not_measured";
export type Level = 0 | 1 | 2 | 3 | 4;
export type CommandKind = "doctor" | "install" | "build" | "lint" | "typecheck" | "test" | "start";
export type Where = "static" | "host" | "fresh_copy" | "disposable_vm" | "container";
export type Result = "pass" | "fail" | "not_run";
export type EvidenceResult = Result | "blocked" | "inconclusive";
// Every language a file in scripts/lib/languages/ can score. A component's language picks its
// language file; "other" is a component no language file scores.
export type Language = "ts" | "js" | "py" | "go" | "rust" | "java" | "kotlin" | "csharp" | "php" | "ruby" | "other";
// Every ecosystem a language file defines a frozen install for (scripts/lib/languages/).
export type PackageManager = "npm" | "pnpm" | "yarn" | "bun" | "pip" | "uv" | "poetry" | "go" | "cargo" | "maven" | "gradle" | "nuget" | "composer" | "bundler";
export type Effort = "small" | "medium" | "large";

export interface ImageRun {
  image: string;
  digest?: string;
  // "*" for the repo-wide commands, then the component ids that ran here.
  components: string[];
  started: boolean;
  // Why nothing ran in this image, when its container didn't start.
  notRun?: string;
}

export interface Component {
  id: string;
  path: string;
  language: Language;
  manifest: string | null;
  scripts: Record<string, string>;
  changes: number;
  changeShare: number;
  assessed: boolean;
  notAssessedReason?: string;
  packageManager?: PackageManager | null;
  toolchain?: string;
  lockfile?: string | null;
  // The entry in scripts/lib/support.ts this component falls under.
  stack?: string;
  // Files under the component, and no other component, that match its language's test-file rule.
  // Unset when the scan didn't count them.
  testFiles?: number;
  // Other signs the component has tests: a test runner it depends on, a script named for tests, a CI
  // step in its folder. Unset when the scan didn't look.
  testSignals?: string[];
  // Component archetype and service-gate exemption (from rubric 2027-01 / D3=A).
  archetype?: "library" | "cli" | "service" | "app" | "undetermined";
  exempt?: "library_component" | null;
}

export interface Profile {
  repoType: "single" | "monorepo";
  packageManager: PackageManager | null;
  manifests: string[];
  lockfiles: string[];
  ciFiles: string[];
  instructionFiles: string[];
  toolchain: { pinned: boolean; files: string[]; missing: string[] };
  environmentJson: { path: string; install?: string; start?: string; build?: { dockerfile: string; context?: string } } | null;
  components: Component[];
  // Nested manifests deferred as tests, samples or tooling; never components while the repo has others.
  // changeShare is the satellite's own share, of changes no component holds.
  satellites: { path: string; manifest: string | null; toolchain: string; reason: string; changeShare?: number; excludedApp?: boolean }[];
  // Workspace members built and tested only through another component's commands, such as packages
  // with no test script of their own that the workspace root's test runner covers.
  members?: { path: string; manifest: string; of: string; reason: string }[];
  // Every folder that holds a manifest, and where it was placed, so nothing found is dropped.
  units?: Unit[];
  // Every counted change in the window, and the share no component or satellite holds.
  ownership?: { changes: number; unowned: number; unownedShare: number; unownedTop: string[]; counted: boolean };
  // Why the change history couldn't be read, so every share reads 0.
  sharesUnread?: string;
  historyDays: number;
  totalChanges: number;
  scope?: ScanScope;
}

export interface Unit {
  path: string;
  manifest: string;
  placement: "component" | "member" | "satellite" | "excluded" | "unplaced";
  // For a member or satellite, the component it belongs to, when it has one.
  of?: string;
  // What placed it: the repo's workspace declaration, the manifest itself, or a folder-name hint.
  source: "workspace" | "manifest" | "hint";
  reason: string;
}

// What the scan read. On a large repo the listing stops at a file cap, and the secret scan and the
// agent assets' git history stop at the scan's time bound; the report states what was sampled.
export interface ScanScope {
  boundMinutes: number;
  files: number;
  fileCap: number | null;
  // `scanned` counts the files the scan reached before its bound; `read`, those whose text the
  // patterns ran over, without lockfiles, binary files and the skill's own. Absent in older audits.
  secrets: { scanned: number; total: number; read?: number };
  assetHistory: { read: number; total: number };
  // First/single normalized repo-relative scope path when scoped with --scope (backwards compatible).
  scopePath?: string;
  // All normalized, deduplicated, non-nested repo-relative scope paths when scoped with --scope.
  scopePaths?: string[];
  // Optional sanitized semantic topic/intent label (--topic / --intent).
  topic?: string;
}

export interface ScanBound {
  until: number;
  scope: ScanScope;
}

export interface ContractCommand {
  id: string;
  kind: CommandKind;
  component: string;
  cwd: string;
  command: string;
  source: string;
  reason: string;
  timeoutSec: number;
  // Runs only when this machine blocks the named command, as a frozen install behind a declared one.
  fallbackFor?: string;
  // The command as the repo declares it, when the audit runs a check-only form without its write flags.
  declared?: string;
  // Where the command came from, most authoritative first: a command added with `contract add`, a CI
  // workflow's run step, the repo's environment file, a task runner, the manifest's scripts, or the
  // language's convention. confidence: declared by the repo, derived from what it declares, or guessed.
  tier?: CommandTier;
  confidence?: "declared" | "derived" | "guessed";
  // For an override: the commands the scan found for the same component and kind that it replaced.
  replaces?: string[];
  // Literal variables the repo's CI workflow sets for the step that runs this command's script.
  env?: Record<string, string>;
  // When a convention fallback ran while CI specifies a different task-runner entry point, names it
  // so a failure under the fallback is left undetermined rather than sealing Level 0.
  ciAlternative?: string;
}

export type CommandTier = "override" | "ci" | "environment" | "task_runner" | "manifest" | "convention";

// Whose failure a failed step is. repo: an experiment showed it, or the step ran in an environment
// whose self-check passed and failed on its own terms. environment: a limit of the audit's machine or
// of a choice the audit made. undetermined: the audit can't tell, and says what would settle it.
// What a repo fault rests on: a read of the audited commit, an experiment with a control, or a
// faithful run, one that failed on its own terms where the toolchain is the repo's.
// evidence: the rows a ground rests on, by id, once they are recorded; the seal checks each exists.
export type Ground =
  | { kind: "static_fact"; at: string; rule: string; evidence?: string[] }
  | { kind: "experiment"; changed: "network" | "tool" | "fault" | "type_error" | "lint_violation" | "files" | "commit"; control: string; runs?: GroundRun[]; evidence?: string[] }
  | { kind: "faithful_run"; place: "container" | "disposable_vm" | "host"; toolchain: string; command: CommandTier | "unknown"; signature: string; evidence?: string[] };

// One run of an experiment, in order: whether the network was cut, how it ended, and the cause
// diagnosed from its output. An offline condition can rest on "failed with the network cut on a
// network cause, and failed again with it cut" from these alone.
export interface GroundRun {
  network: "cut" | "on";
  result: "pass" | "fail";
  cause?: Diagnosis["cause"];
}

export interface Attribution {
  verdict: "repo" | "environment" | "undetermined";
  // canary: recorded before grounds, for audits sealed earlier.
  basis: "experiment" | "canary" | "known_cause" | "static" | "faithful_run";
  grounds?: Ground[];
  // For an experiment, what the rerun changed.
  changed?: "network" | "image" | "tool";
  detail: string;
}

export interface Evidence {
  id: string;
  checkId: string;
  condition?: CondId;
  component?: string;
  kind?: CommandKind;
  contractId?: string;
  strength: Strength;
  where: Where;
  result: EvidenceResult;
  command?: string;
  cwd?: string;
  image?: string;
  exitCode?: number | null;
  timedOut?: boolean;
  durationMs?: number;
  outputTail?: string;
  outputDigest?: string;
  summary: string;
  diagnosis?: Diagnosis;
  blocked?: string;
  // The flag that skipped this step on purpose, such as --no-mutants.
  skipped?: string;
  // For a fault check, the planted faults the tests missed; the seal names where they were.
  missedFaults?: string[];
  // For a repo-wide command that failed, the components every failing file belongs to, when the
  // output names them all. The other components aren't failed by it.
  failedIn?: string[];
  // A type-check or lint canary: the known error planted in `file` (or `files` for 3-dir type canaries).
  // exempt: the component has no eligible file for this canary, so the command counts on its exit code alone.
  canary?: { kind: "typecheck" | "lint"; file: string | null; files?: string[]; line?: string; exempt?: boolean };
  // Exemption tag for archetype-scoped service or API checks (e.g. "library_component").
  exempt?: string;
  // The planted-fault estimate behind a faults result, from 2026-12-beta.
  estimate?: FaultEstimate;
  // For a test run: the runner's own counts, or "unread" when the output gave none the audit reads.
  tests?: { passed: number; failed: number; total: number } | "unread";
  // Whose failure this is, for a failed step (lib/attribute.ts).
  attribution?: Attribution;
  // "on": the step ran with the network on, as the rerun of a test that failed with it cut.
  network?: "on";
  // The later row that is the current result for the same check, component and command.
  supersededBy?: string;
  at: string;
}

export interface Diagnosis {
  // missing_ref: a git ref, remote, or history object the audit's clean copy doesn't have (no remote or shallow source).
  // interactive: the command stopped at a prompt that wants a person's answer.
  // missing_library: a shared system library the code loads isn't in the image.
  // resource: the command ran out of memory or disk, a limit of this machine or the audit's container.
  cause: "service" | "credential" | "registry" | "missing_tool" | "missing_module" | "missing_library" | "network" | "permission" | "timeout" | "compile" | "missing_ref" | "interactive" | "resource" | "unknown";
  // For a resource limit: which one the command ran into.
  limit?: "memory" | "disk";
  detail: string;
  // For a refused connection, the service usually on that port. It names the service in report text
  // only when serviceNamed says the output named it; otherwise it only guides remediation drafts.
  service?: string;
  serviceNamed?: boolean;
  // The detail is the tool's own root error (Maven's failed goal, Gradle's "What went wrong",
  // Composer's problem, PHPStan's first error, Ruby's uncaught error), not a guessed last line, so
  // report text may quote it as the cause.
  fromTool?: boolean;
  // The output says the step needed something built for one CPU architecture (needs, or null when
  // it names none), such as a .NET restore with no target for the machine's runtime. Whether that is
  // this machine's limit or the repo's is decided where the machine is known (replay.ts).
  architecture?: { needs: string | null; detail: string };
  // For a network failure in a test run: the package registry a build tool was fetching a
  // dependency or plugin from, which the install should have fetched already.
  fetchFrom?: string;
}

// A secret-shaped value the seal masked in the repo's own text: its pattern and where it came from.
export interface MaskedValue {
  type: string;
  where: string;
}

export interface InstructionItem {
  id: string;
  source: string;
  line: number;
  kind: "command" | "path";
  text: string;
  // skipped: from a vendored skill, or a placeholder, interactive or package-adding command; never run.
  category: "replay" | "install" | "long_running" | "risky" | "needs_access" | "path" | "skipped";
  staticResult: Result;
  staticReason?: string;
  result: Result;
  reason?: string;
  blocked?: string;
  evidenceId?: string;
  // The folder a command runs in: the package that owns the instruction file, or the repo root.
  cwd?: string;
  // The id of the rule in INSTRUCTION_RULES (static.ts) that produced the result.
  rule?: string;
  waived?: AppliedWaiver;
}

export interface SafetyFinding {
  id: string;
  kind: "secret" | "lifecycle_hook" | "network_piped" | "destructive" | "deploy_publish" | "credential_needed" | "elevated" | "host_mode";
  file: string;
  line?: number;
  detail: string;
  blocking: boolean;
  // The id of the rule in SAFETY_RULES (static.ts) that decided whether it blocks.
  rule?: string;
  // For a secret: its class in secrets.ts, which decides whether it can block and what advice it gets.
  secretClass?: SecretClass;
  // For a generic assignment: the name the value is assigned to, never the value. A waiver can match
  // it as file#name.
  name?: string;
  // Holds Level 2 until it is fixed or waived, without blocking: a reviewer, not the scan, decides
  // whether the value is a secret (safety.reviewSecretClasses, 2026-12-beta as amended for 0.2.1).
  review?: boolean;
  waived?: AppliedWaiver;
}

// A finding a committed waiver file treats as a false positive. The finding keeps what it was, so
// the report can show it next to the waiver's reason.
export interface AppliedWaiver {
  waiver: string;
  reason: string;
  by: string;
  was: string;
}

export interface WaiverEntry {
  id: string;
  check: string;
  match: string;
  reason: string;
  by: string;
  expires?: string;
}

// The waiver file as read from the audited commit, the waivers that apply, and the ones refused.
export interface WaiverRecord {
  file: string;
  digest: string | null;
  entries: WaiverEntry[];
  rejected: { id: string; reason: string }[];
  ignored: string | null;
}

// Where a fault was planted stays outside the repository until the seal: the draft holds only
// each fault's result, so nothing in the working tree says which lines the tests were checked on.
// The planted-fault estimate (mutate.ts faultEstimate): low and high are the rule's one-sided Wilson
// bounds on the share of faults the tests catch.
export interface FaultEstimate {
  planted: number;
  decided: number;
  caught: number;
  rate: number;
  low: number;
  high: number;
  verdict: "strong" | "weak" | "inconclusive";
  // Faults an earlier sealed audit planted that this one planted again, decided either way, and how
  // many of them were caught. Neither counts in planted, decided, caught or the verdict.
  carried: number;
  carriedCaught?: number;
}

export interface Mutant {
  id: string;
  component: string;
  file?: string;
  line?: number;
  operator?: string;
  before?: string;
  after?: string;
  result: "caught" | "survived" | "discarded" | "not_run";
  exitCodes: number[];
  // mutate.ts faultId(): kept with the site details, so it is revealed only at the seal.
  faultId?: string;
  slice?: "fixed" | "fresh";
  stratum?: string;
}

export interface Asset {
  kind: "agents_md" | "skill" | "rules" | "hooks" | "environment" | "mcp" | "instructions" | "plugin";
  path: string;
  authors: { name: string; commits: number }[];
  lastChanged: string | null;
  status: string;
  ok: boolean;
  frontmatterOk?: boolean;
  // Set when an environment config needs sudo, which a clean container setup must not.
  elevated?: string;
  // Set for a verify-<app> skill: how many features its feature map lists.
  features?: number;
}

export interface PrRecord {
  number: number;
  headRefName: string;
  author: string;
  labels: string[];
  createdAt: string;
  mergedAt: string | null;
  state: string;
  files: string[];
  firstCheck: "success" | "failure" | null;
  changesRequested: boolean;
  coAuthors?: string[];
  // GitHub listed more changed files than it returns, so the PR isn't attributed to components.
  filesIncomplete?: boolean;
  title?: string;
  // When the first revert of this PR landed, null when none was found, and absent when reverts
  // weren't looked for. revertedBy names it: "#245" or "commit 1a2b3c4".
  revertedAt?: string | null;
  revertedBy?: string;
}

export interface OutcomeStats {
  opened: number;
  merged: number;
  firstTimeCiPass: number;
  firstTimeCiKnown: number;
  changesRequested: number;
  medianDaysToMerge: number | null;
  addingPaths: Record<string, number>;
  mergedByActivity: Record<string, number>;
  // Merged PRs reverted within the rubric's revertDays, out of the merged PRs reverts were looked for
  // in. Absent under rubrics without revertDays, and in history lines written before them.
  reverted?: number;
  revertKnown?: number;
}

export interface RevertsSnapshot {
  days: number;
  // The merged agent PRs reverted within `days`, and what reverted each.
  agent: { number: number; by: string }[];
  // Merged agent PRs younger than `days` at the end of the window, which had less time to be reverted.
  mergedRecently: number;
  // Why reverts couldn't be looked for, when they couldn't.
  unavailable?: string;
  // What the search stopped short of, when it read only part of the revert PRs or commits.
  limited?: string;
}

export interface OutcomesSnapshot {
  source: "gh" | "origin" | "file";
  window: { from: string; to: string; days: number };
  filter: { branchPrefixes: string[]; labels: string[]; authors: string[]; coAuthorTrailers: string[] };
  agent: OutcomeStats;
  control: OutcomeStats;
  byComponent: Record<string, OutcomeStats>;
  matchedAgentPrs: number[];
  multiComponentPrs: number;
  // gh returned as many PRs as it was asked for, so the window may hold more than were read.
  truncated?: boolean;
  // Agent PRs left out of byComponent because their file list was incomplete.
  filesIncomplete?: number;
  reverts?: RevertsSnapshot;
}

export interface AuditSkillInfo {
  version: string;
  scriptsDigest: string;
  rubricDigest: string;
  release: string | null;
}

export interface Audit {
  schema: "agent-readiness/audit@1";
  id: string;
  kind: "audit";
  createdAt: string;
  state: "draft" | "sealed";
  // shallow: the audited clone is shallow, so change shares come from the commits it has.
  // submodulesMissing and lfsPointers: what the audit tree lacks that a full CI checkout would have.
  repo: { name: string; commit: string; dirtyTree: boolean; shallow?: boolean; submodulesMissing?: string[]; lfsPointers?: number };
  scenarios: ScenarioSpec[];
  tier: Tier;
  rubric: string;
  skill: AuditSkillInfo;
  seed: { value: string; pinned: boolean };
  // SA_READINESS_NOW set the clock for a step of this audit, which a shifted window could use to
  // supply Level 4's second window, so it is an eval run, never a production result.
  clockPinned?: boolean;
  // tools: what the audit added to its own image for the frozen install, such as bun@1.2.19, and whether it could.
  environment: {
    containerRuntime: string | null;
    image: string | null;
    imageOverride?: string;
    registryEnv: string[];
    inheritEnv: boolean;
    tools?: { spec: string; added: boolean }[];
    // Toolchains copied in from another pinned image beside the image's own, such as a second JDK a
    // Gradle toolchain asks for, why, and whether it could be.
    toolchains?: { spec: string; image: string; reason: string; added: boolean }[];
    // Standard tools auto-bootstrapped on a bare disposable Cloud Agent VM during online setup.
    bootstrappedTools?: BootstrappedTool[];
    // The digest the audit's image was pulled at, when the audit pins it.
    imageDigest?: string;
    // The container's CPU, memory and process limits.
    limits?: { cpus: number | null; memoryMb: number; pids: number };
    // Per-component replay time budget in minutes, when replay ran.
    budgetComponentMinutes?: number;
    // The user allowed repo commands to run on this machine, outside a container.
    hostMode?: boolean;
    // The user's yes to that, as `readiness allow-host --note` recorded it; null when none was.
    hostConsent?: { note: string; at: string } | null;
    // The user's answer to "is this machine disposable?", asked once on a Linux machine the audit
    // couldn't classify, and recorded only by `readiness disposable` (proofenv.ts detectDisposableVm).
    disposable?: { answer: "yes" | "no"; note: string; at: string };
    // Why host mode here wasn't a disposable machine: the question nobody answered, or the user's no.
    machineNote?: string;
    // Where the replay's results were proved, and the canary that checked that environment first.
    proofEnv?: ProofEnv;
    // Why no repo command ran: no container runtime, or a container that didn't start, and host mode not allowed.
    notRun?: string;
    // One entry per image the replay used, the repo's first. A mixed-language repo runs each
    // component in its own toolchain's image; `image` above is the first entry's.
    images?: ImageRun[];
    // Images where the ordinary user has no /etc/passwd line and the audit couldn't add one, with
    // the uid, so a tool that looks up its user and fails there is explained.
    userEntryMissing?: { uid: string; images: string[] };
  };
  profile: Profile | null;
  assets: Asset[];
  contract: ContractCommand[];
  instructions: InstructionItem[];
  safety: SafetyFinding[];
  evidence: Evidence[];
  mutants: Mutant[];
  outcomes: OutcomesSnapshot | null;
  narration: Narration | null;
  signals?: Signal[];
  // Read by the scan from the audited commit's waiver file; sealed with the rest of the audit.
  waivers?: WaiverRecord;
  // The commands a maintainer named in the audited commit's .agent-readiness/policy.json (or legacy
  // config.json), which replaced the scan's of the same component and kind.
  commandConfig?: { source?: string; digest: string | null; entries: { component: string; kind: CommandKind; cmd: string; cwd: string; reason: string; by: string; sourceFile?: string }[]; rejected: { at: string; reason: string }[]; ignored: string | null };
  // Secret-shaped values in the repo's own text that the seal masked as [redacted:<type>].
  masked?: MaskedValue[];
  // Written by `readiness replay --held-out`; absent without the flag.
  heldOut?: HeldOutRecord;
  // Archetype classification per component (rubric 2027-01 / D3=A).
  archetypes?: Record<string, AuditArchetypeRecord>;
  // Local service emulation, boot smoke, migrations/contracts, Path A external fidelity & API breaking diffs (rubric 2027-01).
  serviceChecks?: Record<string, AuditServiceCheckRecord[]>;
  // Programmatic blast-radius report (branch protection, CODEOWNERS, CI permissions/OIDC; rubric 2027-01).
  blastRadius?: AuditBlastRadiusRecord;
  // Local-to-CI parity verified at audited HEAD (rubric 2027-01).
  ciAtHead?: AuditCiAtHeadRecord;
  // Optional sealed team targets evaluated only at Level 4 (rubric 2027-01; never decides Level 3).
  sealedTeamTargets?: { level: 4; targets: Targets; setBy: string; setAt: string; sealDigest: string } | null;
  // Precomputed Level 4 statistical parity evaluations by component id (or "*" for repo-wide).
  level4Outcomes?: Record<string, AuditLevel4OutcomeRecord>;
  // Anchored `agent-readiness/history` ledger state for Level 4 contiguous 28-day ci-attested windows.
  ledger?: AuditLedgerRecord;
  sealed?: { at: string; digest: string; reportJsonDigest: string; reportMdDigest: string; reportHtmlDigest?: string; roadmapItemsDigest?: string; historyLineDigest?: string; keyed?: boolean; attestation?: "local" | "ci-attested"; method?: "unkeyed" | "hmac" | "oidc"; oidcIssuer?: string; oidcSubject?: string; oidcTokenDigest?: string };
}

export interface AuditArchetypeRecord {
  component: string;
  path: string;
  archetype: "library" | "cli" | "service" | "app" | "undetermined";
  source?: "policy" | "structural";
  exempt: "library_component" | null;
  requiresServiceGates: boolean | null;
  signals?: string[];
  backingStores?: string[];
  externalApis?: string[];
  settleBy?: SettleBy | null;
}

export interface AuditServiceCheckRecord {
  checkId: "service.emulated_deps" | "service.offline_stubs" | "service.boot_smoke" | "service.migrations_and_contracts" | "api.external_fidelity" | "api.breaking_diff";
  component: string;
  outcome: "pass" | "not_met" | "blocked" | "exempt" | "undetermined";
  summary: string;
  exempt?: "library_component";
  blockedReason?: string;
  settleBy?: SettleBy;
  details?: Record<string, unknown>;
}

export interface AuditBlastRadiusRecord {
  checkId: "safety.blast_radius";
  outcome: "pass" | "not_met" | "unknown";
  summary: string;
  issues?: { area: string; file: string; detail: string; severity: string }[];
  branchProtection?: unknown;
  codeowners?: unknown;
  ciPermissions?: unknown;
}

export interface AuditCiAtHeadRecord {
  kind: "ci_at_head";
  commit: string;
  repoSlug: string;
  ciStatus: "pass" | "failed" | "pending" | "missing" | "unavailable";
  localPassed: boolean;
  parity: "aligned" | "local_pass_ci_fail" | "local_fail_ci_pass" | "ci_pending" | "ci_missing" | "unavailable";
  verified: boolean;
  detail: string;
  checks?: { source?: "check_run" | "commit_status"; name: string; runState?: string; status?: string; conclusion: string; url?: string }[];
}

export interface AuditLevel4OutcomeRecord {
  verdict: "met" | "not_met" | "not_measured";
  teamTargetsApplyToLevel: 4;
  lookback?: { requestedDays: number; effectiveDays: number; from: string; to: string; widened: boolean; reason: string | null };
  agent: { opened: number; merged: number };
  control: { opened: number; merged: number };
  revertGate?: { met: boolean; measured: boolean; reasons: string[]; unavailable?: string };
  reviewCapacity?: {
    met: boolean;
    agentMedianDaysToMerge?: number | null;
    controlMedianDaysToMerge?: number | null;
    latencyRatio?: number | null;
    maxLatencyRatio?: number;
    openPrBacklog?: number;
    baselineOpenPrBacklog?: number | null;
    backlogRatio?: number | null;
    maxBacklogRatio?: number;
    staleOpenCount?: number;
    staleOpenRate?: number;
    maxStaleOpenRate?: number;
    reasons: string[];
  };
  teamTargets?: { applied: boolean; validSeal: boolean; met: boolean; reasons: string[] } | null;
  reasons: string[];
}

export interface AuditLedgerAnchorRecord {
  anchored: boolean;
  componentId: string;
  requiredWindows: number;
  windowDays: number;
  windows: { auditId: string; from: string; to: string; spanDays: number; attestation: "local" | "ci-attested"; rechecksInWindow: number; failedRechecks: number; weeklyCovered: boolean }[];
  ciAttestedLineage: boolean;
  contiguous: boolean;
  weeklyRechecksValid: boolean;
  reasons: string[];
}

export interface AuditWeeklyRecheckRecord {
  due: boolean;
  current: boolean;
  ciAttested: boolean;
  lastAuditId: string | null;
  lastAuditDate: string | null;
  lastRecheckId: string | null;
  lastRecheckDate: string | null;
  daysSinceLastVerification: number | null;
  maxIntervalDays: number;
  lineageValid: boolean;
  reasons: string[];
}

export interface AuditLedgerRecord {
  branch: string;
  byComponent?: Record<string, AuditLedgerAnchorRecord>;
  weeklyRecheck?: AuditWeeklyRecheckRecord | null;
}

// found is null when the signal doesn't apply, for example no AGENTS.md to measure.
export interface Signal {
  id: "ci" | "targeted_tests" | "env_sample" | "isolation" | "agents_md_length" | "instruction_context_budget" | "suppression_hygiene" | "drive_app" | "flaky_tests";
  label: string;
  found: boolean | null;
  detail: string;
  // drive_app: the assessed components with an app to run and no way found to drive it, and what
  // says there is an app. The roadmap's drive step reads it.
  undriven?: { id: string; surface: string }[];
}

// The agent's narration is a choice of ids from the report model; templates write the words.
// lead: the component the headline names first, one of the components that set the level.
// cause: the condition and evidence row the headline gives as the cause, for the lead.
// works: passing evidence rows the headline names as already working.
// ask: the roadmap item part 1's decision is about, or "settle" for what settles the level.
export interface Narration {
  lead?: string;
  cause?: { condition: CondId; evidence: string } | null;
  works?: string[];
  ask?: string;
}

export interface Watch {
  metric: string;
  scope: string;
  baseline: string;
  n: number | null;
  window: string | null;
}

export interface Fix {
  condition: CondId;
  component: string;
}

export type RoadmapStatus = "done" | "in_progress" | "next" | "start_now" | "waiting" | "later";
export type RiskLevel = "critical" | "high" | "medium" | "low";

export interface RoadmapRisk {
  level: RiskLevel;
  rationale: string;
}

export interface RoadmapItem {
  id: string;
  order: number;
  kind: "fix" | "decision" | "rollout";
  template: string;
  title: string;
  status: RoadmapStatus;
  fixes: Fix[];
  unlocks: string;
  impact: number;
  effort: Effort;
  size: string;
  ownerRole: string;
  decision: string | null;
  dependsOn: string[];
  why: string;
  doneWhen: string;
  steps: { title: string; detail: string }[];
  expected: { outcome: string; watch: Watch };
  evidence: string[];
  risk?: RoadmapRisk;
  createdAt: string;
  createdBy: string;
  closedAt: string | null;
  closedBy: string | null;
  observed: { value: string; sharedWith: string[] } | null;
}

export interface Targets {
  mergeRate: number;
  firstPass: number;
  maxChangesRequested: number;
  minAgentPrs: number;
}

export interface Roadmap {
  schema: "agent-readiness/roadmap@1";
  owner: string | null;
  targets: Targets | null;
  // Optional sealed Level 4 team targets produced by `readiness roadmap targets` under rubric 2027-01.
  sealedTeamTargets?: { level: 4; targets: Targets; setBy: string; setAt: string; sealDigest: string } | null;
  items: RoadmapItem[];
  updatedBy: string;
  updatedAt: string;
}

export interface HistoryLine {
  id: string;
  kind: "audit" | "recheck";
  date: string;
  commit: string;
  rubric: string;
  scriptsDigest: string;
  result: "sealed" | "passed" | "failed" | "blocked";
  note?: string;
  // Each assessed component's standard level, and the repo rollup over the active ones. A component
  // whose level is undetermined has no entry in levels and is listed in undeterminedComponents.
  levels: Record<string, Level>;
  undeterminedComponents?: string[];
  repoLevel: Level;
  // Only the scenarios a user added, under the components they apply to.
  scenarioLevels: Record<string, Partial<Record<ScenarioId, Level>>>;
  noLevel?: boolean;
  // Level 1 was unproven on this machine: every Level 1 condition left was blocked here and none failed.
  unproven?: boolean;
  // Level 1 was undetermined: none failed for a reason in the repo, and the audit couldn't tell the rest.
  undetermined?: boolean;
  shares: Record<string, number>;
  active: string[];
  outcomes?: { window: string; agent: OutcomeStats; control: OutcomeStats; byComponent: Record<string, OutcomeStats>; source?: "gh" | "origin" | "file" } | null;
  seedPinned: boolean;
  // SA_READINESS_NOW set the audit's clock: an eval run, like a pinned seed.
  clockPinned?: boolean;
  attestation?: "local" | "ci-attested";
  parentAuditId?: string;
  sealDigest?: string;
}

export interface RateValue {
  count: number;
  n: number;
  rate: number | null;
  window: string;
}

export interface ReportJson {
  schema: "agent-readiness/report@1";
  repo: string;
  // The skill's Preview label (lib/preview.ts), shown at the top of every view; absent from 1.0.
  preview?: string;
  audit: {
    id: string;
    date: string;
    commit: string;
    dirtyTree: boolean;
    rubric: string;
    tier: Tier;
    scriptsDigest: string;
    seedPinned: boolean;
    // SA_READINESS_NOW set the audit's clock: an eval run, like a pinned seed.
    clockPinned?: boolean;
    sealStatus: string;
    staleCopy: string | null;
    previous: string | null;
    storedAt: string;
    // unsigned: an unkeyed digest that shows edits but not who sealed it. keyed: an HMAC only the
    // holder of SA_READINESS_SEAL_KEY can produce.
    integrity?: "unsigned" | "keyed";
    // First/single normalized repo-relative scope path when the audit was scoped with --scope.
    scopePath?: string;
    // All normalized, deduplicated, non-nested scope paths when the audit was scoped with --scope.
    scopePaths?: string[];
    // Optional sanitized semantic topic/intent label (--topic / --intent).
    topic?: string;
  };
  scale: { level: Level; name: string; plain: string; meaning: string; measuredBy: string }[];
  // What the audit took as given, shown on the first screen.
  assumptions?: ReportAssumptions;
  scenarios: { id: ScenarioId; label: string; components: string[] }[];
  // Tier 1: the repo rollup. level is null when no component could be assessed or no real check ran.
  maturity: {
    level: Level | null;
    rule: string;
    couldBe: Level | null;
    couldBeReason: string | null;
    setBy: string[];
    partialCoverage: boolean;
    assessedComponents: number;
    // proven: the level rests on checks that ran. blocked: a limit of this machine stopped the
    // checks that decide the next level. undetermined: Level 1 couldn't be decided for a reason in
    // the audit's setup rather than the repo. not_assessed: no component could be assessed.
    outcome: "proven" | "blocked" | "undetermined" | "not_assessed";
    // Separate from the level and never raises it.
    confidence: { level: "high" | "medium" | "low"; reasons: string[] };
    // What holds the level where it is: each condition of the next level that isn't met.
    capReasons: CapReason[];
    // True when the level is 0 only because this machine couldn't check Level 1.
    unproven: boolean;
    status: LevelStatus;
    provenIn: ProofEnvKind | null;
    settleBy: SettleBy | null;
    next: { level: Level; name: string; met: string[]; unmet: string[] } | null;
  };
  // Tier 2: each component found, with tier 3, the scenarios added for it, nested under it.
  components: {
    // sampled_monorepo: some supported components were left out because only the most active are assessed.
    shape: "single" | "monorepo" | "sampled_monorepo";
    included: ComponentLevel[];
    // placement: a component this audit doesn't assess, a satellite of one, or a manifest the scan
    // couldn't place. level is null to distinguish unscored/unsupported stacks from genuine Level 0.
    excluded: { id: string; path: string; toolchain: string; manifest: string | null; lockfile: string | null; changeShare: number; placement?: "component" | "satellite" | "unplaced"; level?: null; reason: string }[];
    // The share of recent changes that lie in no component or satellite, and the folders holding most.
    unownedShare?: number;
    unownedTop?: string[];
  };
  executive: {
    heading: string;
    headline: string;
    numbers: { label: string; value: string; comparison: string }[];
    nextLine: string;
    gaps: { rank: number; text: string; blocks: string; itemId: string }[];
    ask: string;
    coverage: string;
    noBlocker: boolean;
    // What the level doesn't cover, and the support list when a stack isn't supported yet.
    unassessed: { share: number; text: string; supportDoc: string | null } | null;
  };
  actions: ReportAction[];
  // Page 1 notices, each phrased as what the reader should do. Provenance and eval-mode notes that
  // need no action live in the report's "About this report" section instead.
  notices?: { text: string }[];
  // y is the plotted impact; impact is the share of recent changes the action unblocks.
  matrix: { quadrants: string[]; points: { label: string; x: number; y: number; impact?: number; quadrant?: string; itemId: string }[] };
  roadmap: { owner: string | null; doneCount: number; total: number; items: ReportRoadmapItem[] };
  progress: ReportProgress | null;
  details: ReportDetails;
  // How each result was reached: every level, unproven or not-assessed result and every finding.
  explanations?: Explanation[];
  waivers?: ReportWaivers | null;
}

export interface BootstrappedTool {
  tool: string;
  reason: string;
  durationMs: number;
  setupHint: string;
  method?: string;
  components?: string[];
}

export interface ReportAssumptions {
  components: { id: string; path: string; manifest: string | null; assessed: boolean; note: string | null }[];
  commands: { component: string; kind: CommandKind; command: string; cwd: string; source: string; reason: string; tier?: CommandTier; confidence?: "declared" | "derived" | "guessed" }[];
  environment: { kind: "container" | "disposable_vm" | "fresh_copy" | "none"; text: string; budgetComponentMinutes?: number };
  toolchains: { where: string; command: string; versions: string }[];
  bootstrappedTools?: BootstrappedTool[];
}

export interface Explanation {
  kind: "level" | "condition" | "not_assessed" | "instruction" | "safety";
  subject: string;
  result: string;
  ran: string;
  where: string;
  happened: string;
  rule: string;
  // On a condition: the AR-01 requirement it checks (cite.ts); report.json only, never rendered.
  cite?: string | null;
}

export interface ReportWaivers {
  file: string;
  digest: string | null;
  ignored: string | null;
  applied: { id: string; check: string; match: string; reason: string; by: string; findings: number }[];
  unused: { id: string; match: string }[];
  rejected: { id: string; reason: string }[];
}

export type LevelStatus = "proven" | "unproven" | "undetermined" | "not_assessed";

// What settles an unproven or undetermined level: a rerun on another machine, a command the repo
// runs its tests with, a fix to the component map, or a declared environment.
export interface SettleBy {
  kind: "rerun" | "add_command" | "fix_map" | "declare_env";
  text: string;
}

export interface CapReason {
  component: string;
  condition: string;
  label: string;
  state: CondState;
  reason: string;
  // The AR-01 requirement the condition checks (cite.ts); report.json only, never rendered.
  cite: string | null;
  // What a not-met condition rests on; every one but an outcome target has at least one.
  grounds?: Ground[];
}

export type ProofEnvKind = "container" | "disposable_vm" | "host";

export interface FaultReach {
  reached: number;
  planted?: number;
  total: number;
}

export type PostLevel2GapKind = "toolchain" | "env_sample" | "missed_faults" | "targeted_tests" | "cursor_setup" | "drive_app" | "lockfile" | "suppression_hygiene" | "instruction_context_budget" | "review_capacity";

export interface PostLevel2Gap {
  id: string;
  kind: PostLevel2GapKind;
  title: string;
  why: string;
  payoff: string;
  action: string;
}

export type SafetyDisposition = "fix" | "waive" | "ignore";

export interface SafetyGuidanceItem {
  findingId: string;
  subject: string;
  kind: SafetyFinding["kind"];
  detail: string;
  recommended: SafetyDisposition;
  fix: string;
  waive: string;
  ignore: string;
}

export interface FlakySignalItem {
  component: string;
  command: string | null;
  detail: string;
  evidence: string[];
}

export interface FlakyReport {
  detected: boolean;
  summary: string;
  items: FlakySignalItem[];
}

// level is null when the audit has no real results to give one from, or the component's Level 1 is
// undetermined.
export interface ComponentLevel {
  id: string;
  path: string;
  toolchain: string;
  manifest: string | null;
  lockfile: string | null;
  changeShare: number;
  placement?: "component";
  active: boolean;
  level: Level | null;
  couldBe: Level | null;
  unproven: boolean;
  status: LevelStatus;
  provenIn: ProofEnvKind | null;
  settleBy: SettleBy | null;
  capReasons: CapReason[];
  scenarios: { id: ScenarioId; label: string; level: Level | null; couldBe: Level | null; unproven: boolean }[];
  // How many source files the fault check reached out of the component's source files, when recorded.
  faultReach?: FaultReach | null;
  // What the scan took the component for, from what (policy or the repo's structure), and the signals
  // it read: a library is exempt from the service checks, a service or app is held to them.
  archetype?: { kind: AuditArchetypeRecord["archetype"]; source: "policy" | "structural"; exempt: AuditArchetypeRecord["exempt"]; signals: string[] } | null;
}

export interface ReportAction {
  rank: number;
  itemId: string;
  title: string;
  startNow: boolean;
  why: string;
  movesTheNeedle: string;
  watch: string;
  research: string | null;
  effortAndOwner: string;
  decision: string | null;
  doneWhen: string;
  dependsOn: string[];
  impact: number;
  effort: Effort;
  // The evidence rows the roadmap item was raised from.
  evidence?: string[];
  risk?: RoadmapRisk;
}

export interface ReportRoadmapItem {
  id: string;
  order: number;
  title: string;
  status: RoadmapStatus;
  statusText: string;
  unlocks: string;
  decision: string | null;
  // The level of the scale this step is part of reaching; null for steps that serve every level.
  level?: Level | null;
  risk?: RoadmapRisk;
}

// What changed against the audit before this one, from its sealed report.
export interface ReportChanges {
  since: { audit: string; date: string };
  repo: { from: Level | null; to: Level | null };
  components: { id: string; from: Level | null; to: Level | null }[];
  // Conditions that held a component's level last time and don't now, and the reverse for a level the component had reached.
  nowMet: { component: string; label: string }[];
  nowFailing: { component: string; label: string; reason: string }[];
  // Checks whose result flipped between a pass and a failure.
  checks: { id: string; name: string; from: boolean | null; to: boolean | null }[];
}

export interface ReportBaseline {
  audit: string;
  date: string;
  repoLevel: Level | null;
}

export interface ReportProgress {
  history: { date: string; kind: string; result: string; note: string | null; levels: Record<string, Level | null>; repoLevel: Level | null; rubric: string }[];
  closed: { title: string; closed: string; expected: string; observed: string }[];
  weakening: string | null;
  rubricChanges: { date: string; from: string; to: string }[];
  // Null when the previous audit's sealed report isn't readable here.
  changes?: ReportChanges | null;
  // First (baseline) audit in history when distinct from the previous audit, for cumulative delta.
  baseline?: ReportBaseline | null;
}

export interface ReportDetails {
  steps: { itemId: string; title: string; steps: { title: string; detail: string }[] }[];
  checks: { id: string; name: string; why: string; sources: { claim: string; caveat: string; url: string }[]; result: string; ok: boolean | null; counts: { passed: number; failed: number; blocked?: number; undetermined?: number; notRun: number; skipped?: number }; evidence: string[] }[];
  notAssessed: string[];
  // levels3and4: the yardstick Levels 3 and 4 are measured with in this audit: the team's targets
  // and the filter that decides which PRs are agents', so a reader sees what any Level 3 or 4 rests on.
  levelRules: { level1: string; level2: string; scenarios: { id: ScenarioId; label: string; bar: string }[]; levels3and4?: string };
  outcomes: {
    window: string;
    filter: string;
    source: string;
    // reverted is absent under rubrics that don't report reverts, and null for a window measured without them.
    series: { label: string; opened: number; merged: RateValue; firstTimeCi: RateValue; changesRequested: RateValue; medianDaysToMerge: number | null; reverted?: RateValue | null }[];
    byComponent: { component: string; prs: number; firstTimeCi: RateValue; changesRequested: RateValue }[];
    multiComponentNote: string;
    matchedPrs: number[];
    caveat: string;
    // How reverts were found and which agent PRs were reverted; absent under rubrics that don't report them.
    reverts?: { days: number; note: string; agent: { number: number; by: string }[] };
  } | null;
  assets: { kind: string; path: string; authors: string[]; lastChanged: string | null; status: string; ok: boolean }[];
  missingAssets: string[];
  signals: Signal[];
  // Concrete engineering gaps worth fixing once Level 2 passes, with explicit payoff.
  engineeringGaps?: PostLevel2Gap[];
  // Explicit fix / waive / ignore guidance for non-blocking safety items listed for review.
  safetyGuidance?: SafetyGuidanceItem[];
  // Flaky test rerun evidence observed during the audit (Part 5 signal).
  flaky?: FlakyReport | null;
  // Every row, current or not; supersededBy names the row that is now the result for the same check,
  // component and command. repro reruns the step from a clean checkout, or is null when nothing ran.
  evidence: { id: string; check: string; component: string | null; ran: string; where: string; result: string; summary: string; durationMs?: number | null; repro?: string | null; supersededBy?: string | null }[];
  record: { label: string; value: string }[];
  // Present only when the audit ran with --held-out. It decides no level.
  heldOut?: HeldOutReport;
}

// The held-out check on recent merged changes (lib/heldout.ts). measured: enough changes qualified
// as tasks. not_measured: too few did, or the check couldn't apply to the component. blocked: a
// limit of this audit, such as a shallow clone or the held-out budget, stopped it.
export type HeldOutState = "measured" | "not_measured" | "blocked";
// eligible: a task. not_eligible: the change's own tests don't fail on an assertion with its source
// reverted, or don't pass twice at the audited commit. flaky: they passed once and failed once there.
// skipped: not tried, because it changed a manifest or the budget ran out.
export type HeldOutResult = "eligible" | "not_eligible" | "flaky" | "skipped";
export type HeldOutWhy = "eligible" | "passed_reverted" | "load_error" | "no_assertion" | "fails_at_head" | "flaky" | "no_revert" | "tests_gone" | "not_scoped" | "timed_out" | "dependency_change" | "budget";

export interface FaultTally {
  planted: number;
  caught: number;
  survived: number;
  notRun: number;
}

export interface HeldOutTask {
  commit: string;
  date: string;
  subject: string;
  sourceFiles: string[];
  testFiles: string[];
  result: HeldOutResult;
  why: HeldOutWhy;
  reason: string;
  // Faults on the lines the change added, with its tests, and with them held back: test files it
  // changed back as they were before it, and ones it added removed. Null when none were planted.
  withTests: FaultTally | null;
  heldBack: FaultTally | null;
}

export interface HeldOutComponent {
  component: string;
  state: HeldOutState;
  reason: string;
  // The first-parent changes in the window that touched the component's source and tests.
  candidates: number;
  tasks: HeldOutTask[];
  withTests: FaultTally;
  heldBack: FaultTally;
  durationMs: number;
  // Present under rubric 2027-01 when held-out Q6 runs in scored mode.
  q6?: {
    verdict: "met" | "not_met" | "not_measured" | "blocked";
    evaluatedTasks: number;
    minTasksRequired: number;
    attritionRate: number;
    cleanHeadFlakeRate: number;
    nonQualifierCatchRate: number | null;
    reasons: string[];
  };
}

export interface HeldOutRecord {
  scored: boolean;
  window: { from: string; to: string };
  components: HeldOutComponent[];
}

export interface HeldOutReportTask extends HeldOutTask {
  text: string;
  withTestsText: string;
  heldBackText: string;
}

export interface HeldOutReportComponent extends Omit<HeldOutComponent, "tasks"> {
  summary: string;
  tasks: HeldOutReportTask[];
}

export interface HeldOutReport extends Omit<HeldOutRecord, "components"> {
  note: string;
  components: HeldOutReportComponent[];
}
