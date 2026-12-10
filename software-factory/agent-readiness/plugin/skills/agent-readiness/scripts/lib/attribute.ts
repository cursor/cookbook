import { basename, join } from "node:path";
import { PYTHON_MISSING_MODULE, compilerError, diagnose, failingTests, missingModuleName, testCounts } from "./diagnose.ts";
import { isPythonCommand } from "./languages/python.ts";
import type { Rubric } from "./rubric.ts";
import type { Attribution, CommandKind, CommandTier, Diagnosis, Evidence, Ground, GroundRun, Where } from "./types.ts";

// Whose failure a failed step is. A failure is the repo's only with a ground: a static fact of the
// audited commit, an experiment the audit ran, or a faithful run, one that failed on its own terms
// in an environment shown to match what the repo declares. A failure a known machine cause explains
// is the environment's; anything else is undetermined and says what would settle it. A pattern may
// clear a result or supply a ground when it matches something positive; a non-match never accuses.

export function attributes(rubric: Rubric): boolean {
  return rubric.attribution?.level0 === "attributed";
}

// The tools that run tests. Missing one means the install left it out, which is the audit's choice of
// install as much as the repo's.
const TEST_RUNNERS = new Set(["pytest", "tox", "nox", "unittest", "nose", "nose2", "vitest", "jest", "mocha", "ava", "tap", "uvu", "jasmine", "karma", "phpunit", "pest", "rspec", "minitest"]);

function runnerOf(d: Diagnosis): string | null {
  if (d.cause !== "missing_module" && d.cause !== "missing_tool") return null;
  const name = d.detail.replace(/^module /, "").replace(/ is (?:missing|not installed)$/, "").split(/[/.]/)[0];
  return TEST_RUNNERS.has(name) ? name : null;
}

// What the replay knows about the run beyond its output, for the faithful-run preconditions.
export interface GroundContext {
  // F2: the toolchain is the one the repo declares, or why that isn't shown.
  toolchain: { ok: true; what: string } | { ok: false; why: string };
  // Whether the repo pins its toolchain in a file the scan read.
  pinned: boolean;
  // F3: where the command came from.
  tier?: CommandTier;
  confidence?: "declared" | "derived" | "guessed";
  // When a convention fallback ran while CI specifies a different task-runner entry point.
  ciTaskRunner?: string;
  // The test runner's counts, by the component's own language rule.
  counts?: { passed: number; failed: number; total: number } | null;
  // When a missing_module diagnosis names a module that belongs to the repo itself (e.g. a
  // missing submodule of a repo-local Python package).
  ownModule?: boolean;
  // Network-offline experiment context when attributing an offline-confirmation failure.
  offlineControl?: string;
  offlineRuns?: GroundRun[];
}

export interface AttributionInput {
  result: Evidence["result"];
  kind?: CommandKind;
  where: Where;
  network?: "cut" | "on";
  command?: string;
  blocked?: string;
  diagnosis?: Diagnosis;
  timedOut?: boolean;
  summary: string;
  outputTail?: string;
  // Rows that are themselves a static read or an experiment.
  condition?: Evidence["condition"];
  canary?: Evidence["canary"];
  context?: GroundContext;
}

// Who picked the image: "repo" when the repo declared it. Unknown counts as the audit's choice.
export type ImageSource = "audit" | "override" | "repo" | null | undefined;

// What a diagnosis cause can say on its own. machine: a known limit of this machine or of a choice
// the audit made. access: a credential or registry the audit wasn't given. open: the repo's only
// with a ground. A new cause doesn't compile until it has a row.
type Policy = "machine" | "access" | "open";
const CAUSE_POLICY: Record<Diagnosis["cause"], Policy> = {
  missing_tool: "machine",
  permission: "machine",
  resource: "machine",
  missing_ref: "machine",
  interactive: "machine",
  registry: "access",
  credential: "access",
  network: "open",
  timeout: "open",
  compile: "open",
  missing_module: "open",
  missing_library: "open",
  service: "open",
  unknown: "open",
};

// The setup steps that run with the network on, where a network error is the machine's.
const ONLINE = new Set<CommandKind>(["doctor", "install", "build", "start"]);

function policyOf(d: Diagnosis, kind: CommandKind | undefined, auditsImage: boolean): Policy {
  // A tool missing from the repo's own declared image is the repo's to add, if the run shows it.
  if (d.cause === "missing_tool" && !auditsImage) return "open";
  if (d.cause === "network" && kind && ONLINE.has(kind)) return "machine";
  if (d.cause === "timeout" && kind === "install") return "machine";
  return CAUSE_POLICY[d.cause];
}

// The package manager's own root error about the repo's manifest or lockfile.
const INSTALL_SIGNATURE = /npm ci` can only install packages when your package\.json and package-lock\.json|\bERESOLVE\b|\bETARGET\b|No matching version found for|ERR_PNPM_OUTDATED_LOCKFILE|ERR_PNPM_NO_MATCHING_VERSION|ERR_PNPM_LOCKFILE_CONFIG_MISMATCH|The lockfile would have been modified by this install|Your lockfile needs to be updated|lockfile needs to be updated, but yarn was run with `--frozen-lockfile`|lockfile had changes, but lockfile is frozen|ResolutionImpossible|No matching distribution found for|pyproject\.toml changed significantly since poetry\.lock|failed to select a version for the requirement|updates to go\.mod needed|missing go\.sum entry|The lock file is not up to date with the latest changes in composer\.json|Could not find gem '[^']+' in|NU1605|NU1101|NU1004/;
// A linter's diagnostic: ESLint's "line:col  error", Biome's "file:line:col lint/...|format|parse",
// or oxlint's box-drawn source span. Paths allow Next.js/SvelteKit route segments like (main) and [id].
const LINT_PATH = String.raw`[\w./@+()[\]-]+`;
const LINT_EXT = String.raw`(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|cs|php|swift|vue|svelte|css|scss|less|jsonc?|mdx?|html)`;
const LINT_DIAGNOSTIC = new RegExp(
  String.raw`^\s+\d+:\d+\s+error\b|^${LINT_PATH}\.${LINT_EXT}:\d+:\d+\s+(?:lint\/|format\b|parse\b|assist\/|organizeImports\b)|^\s*(?:╭─|┌─|-->\s*)\[?${LINT_PATH}\.${LINT_EXT}:\d+:\d+\]?`,
  "m",
);
const PRETTIER_WARN_FILE = new RegExp(String.raw`^\[warn\]\s+${LINT_PATH}\.${LINT_EXT}\s*$`, "m");
// A diagnostic that names a file: "path/to/x.ts(3,7): error", "src/a.py:12:5: E501".
const FILE_DIAGNOSTIC = new RegExp(
  String.raw`^${LINT_PATH}\.\w{1,6}[(:]\d+[,:]\d+\)?:?\s+(?:-\s+)?(?:error|E\d{3}|F\d{3}|warning)\b|^(?:\[ERROR\]\s+)?${LINT_PATH}\.\w{1,6}:\[\d+,\d+\]\s+\S`,
  "m",
);
// A diagnostic in the "file: message" form many linters and scripts print: `pricing.js: remove console.log`.
const FILE_MESSAGE = new RegExp(String.raw`^\s*${LINT_PATH}\.${LINT_EXT}(?::\d+){0,2}:\s+\S`, "m");
// A module the run couldn't load that is a file in the work tree, as the container mounts it or relative
// to the command's folder: the repo's own file is missing.
const OWN_MODULE = /^module (?:\/work\/|\.\.?\/)\S+ is missing$/;
// Paths the audit owns: its temp home, its caches, and the toolchains it fetched there.
const AUDIT_PATH = /(?:readiness-home-|\/\.cache\/corepack\/|\/corepack\/v\d+\/)/;

function testSignature(ev: AttributionInput, d: Diagnosis, out: string, strict: boolean): string | null {
  if (d.cause === "service") return `${d.detail} in a test run`;
  if (/^the runner reported \d+ failing tests but exited 0$/.test(d.detail)) return d.detail;
  const counts = ev.context?.counts ?? testCounts(out);
  const named = failingTests(out);
  if (strict && !(counts && counts.passed > 0)) return null;
  if (counts && counts.failed > 0 && counts.total > 0) return `${counts.failed} of ${counts.total} tests failed by name`;
  if (named.length) return `${named.length} ${named.length === 1 ? "test" : "tests"} failed by name (${named[0]})`;
  return null;
}

function installSignature(d: Diagnosis, out: string): string | null {
  return INSTALL_SIGNATURE.test(out) || INSTALL_SIGNATURE.test(d.detail) ? "the package manager's own error about the repo's manifest or lockfile" : null;
}

function codeSignature(d: Diagnosis, out: string, lint: boolean): string | null {
  if (/so it rewrites code instead of checking it$/.test(d.detail)) return d.detail;
  if (d.cause === "compile") return `a compiler diagnostic: ${d.detail}`;
  if (d.fromTool && d.cause === "unknown") return `the build tool's own root error: ${d.detail.slice(0, 120)}`;
  const compiled = compilerError(out);
  if (compiled) return `a compiler diagnostic: ${compiled.slice(0, 120)}`;
  const prettier = lint && PRETTIER_WARN_FILE.test(out) && /Code style issues found/i.test(out);
  if (FILE_DIAGNOSTIC.test(out) || FILE_MESSAGE.test(out) || (lint && LINT_DIAGNOSTIC.test(out)) || prettier) return `a ${lint ? "linter" : "tool"} diagnostic that names a file`;
  return null;
}

// F4: the failure's own signature, by kind of command. A run of no known kind, such as a replayed
// instruction, may show any of them. Null when the output shows none.
function signatureOf(ev: AttributionInput, d: Diagnosis, strict: boolean): string | null {
  const out = `${ev.outputTail ?? ""}\n${d.detail}`;
  if (AUDIT_PATH.test(d.detail)) return null;
  if (d.cause === "missing_tool" || d.cause === "missing_library") return `${d.detail} from the repo's declared image`;
  if (d.cause === "missing_module" && (OWN_MODULE.test(d.detail) || ev.context?.ownModule)) return `a file of the repo's own that is missing: ${d.detail.replace(/^module /, "").replace(/ is missing$/, "")}`;
  if (ev.kind === "test") return testSignature(ev, d, out, strict);
  if (ev.kind === "install") return installSignature(d, out);
  if (ev.kind) return codeSignature(d, out, ev.kind === "lint");
  return testSignature(ev, d, out, false) ?? installSignature(d, out) ?? codeSignature(d, out, true);
}

const undetermined = (detail: string): Attribution => ({ verdict: "undetermined", basis: "known_cause", detail });

// A row recorded before grounds, with neither its output nor the replay's context: the rules it was
// attributed by then, so an audit sealed earlier reads as it did.
function networkOnDetail(detail: string): string {
  if (/, which is off while tests run\b/.test(detail)) {
    return `${detail.replace(/, which is off while tests run\b/, "")} even with the network on`;
  }
  if (/\band tests run with the network off\b/.test(detail)) {
    return detail.replace(/\band tests run with the network off\b/, "even with the network on");
  }
  if (/\b(?:even )?with the network on\b|\(with the network on\)/i.test(detail)) return detail;
  return `${detail} (with the network on)`;
}

function recorded(ev: AttributionInput, d: Diagnosis, auditsImage: boolean): Attribution {
  if (d.cause === "resource") return undetermined(`${d.detail}, a limit of this machine or the audit's container rather than of the repo`);
  const runner = ev.kind === "test" ? runnerOf(d) : null;
  if (runner) return undetermined(`the test runner ${runner} wasn't there to run the tests, so the audit's install may have left it out`);
  const containerPy = containerMissingPythonModule(ev, d);
  if (containerPy) return containerPy;
  const placePhrase = ev.where === "container" ? "the image the audit picked" : "this machine";
  const inPlacePhrase = ev.where === "container" ? "in an image the audit picked" : "on this machine";
  if (d.cause === "missing_library") return auditsImage ? undetermined(`${d.detail} from ${placePhrase}`) : { verdict: "repo", basis: "known_cause", detail: `${d.detail} from the repo's declared image` };
  if (ev.kind === "install" && d.cause === "unknown" && !d.fromTool && auditsImage) return undetermined(`the install failed ${inPlacePhrase}, and its output doesn't say why (${d.detail})`);
  if ((ev.kind === "test" || ev.kind === "typecheck") && d.cause === "network") {
    return ev.network === "on"
      ? undetermined(networkOnDetail(d.detail))
      : undetermined(`${d.detail}; a run with the network on would settle whose failure it is`);
  }
  return { verdict: "repo", basis: ev.where === "container" || ev.where === "disposable_vm" ? "canary" : "known_cause", detail: d.detail };
}

function isPythonModuleFailure(ev: AttributionInput): boolean {
  return isPythonCommand(ev.command) || PYTHON_MISSING_MODULE.test(`${ev.summary}\n${ev.outputTail ?? ""}`);
}

function hostMissingPythonModule(ev: AttributionInput, d: Diagnosis): Attribution | null {
  if (ev.where === "container" || ev.where === "static") return null;
  const mod = missingModuleName(d);
  if (!mod || OWN_MODULE.test(d.detail) || ev.context?.ownModule) return null;
  if (!isPythonModuleFailure(ev)) return null;
  return { verdict: "environment", basis: "known_cause", detail: `Python module ${mod} is not installed on this machine` };
}

function containerMissingPythonModule(ev: AttributionInput, d: Diagnosis): Attribution | null {
  if (ev.where !== "container" || ev.kind !== "test") return null;
  const mod = missingModuleName(d);
  if (!mod || OWN_MODULE.test(d.detail) || ev.context?.ownModule) return null;
  if (!isPythonModuleFailure(ev)) return null;
  return undetermined(`Python module ${mod} wasn't installed in the container, so the audit's install may have left it out`);
}

// The verdict for a failure no experiment has decided. null for a step that didn't fail.
export function attribute(ev: AttributionInput, imageSource?: ImageSource): Attribution | null {
  if (ev.result !== "fail") return null;
  if (ev.blocked) return { verdict: "environment", basis: "known_cause", detail: ev.blocked };
  // Rows that are already a ground: a read of the audited commit, planted faults, a planted type
  // error, a frozen install compared with the lockfile.
  if (ev.where === "static") return { verdict: "repo", basis: "static", detail: ev.summary, grounds: [{ kind: "static_fact", at: "the audited commit", rule: ev.condition ?? "static" }] };
  if (ev.canary) return { verdict: "repo", basis: "experiment", detail: ev.summary, grounds: [ev.canary.kind === "lint" ? { kind: "experiment", changed: "lint_violation", control: "the lint command passed with the line removed" } : { kind: "experiment", changed: "type_error", control: "the type-check passed with the line removed" }] };
  if (ev.condition === "faults") return { verdict: "repo", basis: "experiment", detail: ev.summary, grounds: [{ kind: "experiment", changed: "fault", control: "the tests passed on the unchanged code and on a comment-only control before any fault was planted" }] };
  if (ev.condition === "lockfile") return { verdict: "repo", basis: "experiment", detail: ev.summary, grounds: [{ kind: "experiment", changed: "files", control: "the lockfile's digest before the install" }] };
  if (ev.condition === "clean.offline") return offlineVerdict(ev.context?.offlineRuns ?? [], ev.summary, ev.context?.offlineControl ?? "the run with the network on passed");
  const d = ev.diagnosis ?? diagnose(`${ev.summary}\n${ev.outputTail ?? ""}`, Boolean(ev.timedOut), ev.kind ?? "test");
  const hostPy = hostMissingPythonModule(ev, d);
  if (hostPy) return hostPy;
  const auditsImage = ev.where !== "container" || imageSource !== "repo";
  if (!ev.context && ev.outputTail === undefined) return recorded(ev, d, auditsImage);
  const runner = ev.kind === "test" ? runnerOf(d) : null;
  if (runner) return undetermined(`the test runner ${runner} wasn't there to run the tests, so the audit's install may have left it out`);
  const containerPy = containerMissingPythonModule(ev, d);
  if (containerPy) return containerPy;
  // F5: a known machine cause, or access the audit wasn't given.
  const policy = policyOf(d, ev.kind, auditsImage);
  if (policy === "machine") return d.cause === "resource" ? undetermined(`${d.detail}, a limit of this machine or the audit's container rather than of the repo`) : { verdict: "environment", basis: "known_cause", detail: d.detail };
  if (policy === "access") return { verdict: "environment", basis: "known_cause", detail: `${d.detail}: it needs access the audit wasn't given` };
  const placePhrase = ev.where === "container" ? "the image the audit picked" : "this machine";
  const inPlacePhrase = ev.where === "container" ? "in an image the audit picked" : "on this machine";
  if (d.cause === "missing_library" && auditsImage) return undetermined(`${d.detail} from ${placePhrase}`);
  if ((ev.kind === "test" || ev.kind === "typecheck") && d.cause === "network") {
    return ev.network === "on"
      ? undetermined(networkOnDetail(d.detail))
      : undetermined(`${d.detail}; a run with the network on would settle whose failure it is`);
  }
  const ctx = ev.context;
  // F2: the toolchain is the one the repo declares.
  if (ctx && auditsImage && !ctx.toolchain.ok) return undetermined(`${d.detail}, but ${ctx.toolchain.why} ${ev.where === "container" ? "in the image the audit picked" : "on this machine"}, so it may not be the toolchain the repo uses`);
  const wholesale = ev.kind === "install" || ev.kind === "build";
  const explicitLockfileDrift =
    ev.kind === "install" &&
    (ev.where !== "container"
      ? /npm ci` can only install packages when your package\.json and package-lock\.json|ERR_PNPM_OUTDATED_LOCKFILE|The lockfile would have been modified by this install|Your lockfile needs to be updated|lockfile had changes, but lockfile is frozen|pyproject\.toml changed significantly since poetry\.lock|missing go\.sum entry|The lock file is not up to date with the latest changes in composer\.json/i
      : /npm ci` can only install packages when your package\.json and package-lock\.json|pyproject\.toml changed significantly since poetry\.lock|missing go\.sum entry|The lock file is not up to date with the latest changes in composer\.json/i
    ).test(`${ev.outputTail ?? ""}\n${d.detail}`);
  // F3: the repo declares the command.
  if (ctx?.tier === "convention" && ctx.ciTaskRunner) return undetermined(`${d.detail}, from a convention fallback while CI runs \`${ctx.ciTaskRunner}\`; run CI's entry point to settle whether the repo's tests pass`);
  if (ctx?.confidence === "guessed") return undetermined(`${d.detail}, from a command the audit guessed (${ctx.tier ?? "convention"}) rather than one the repo declares`);
  const strict = ctx?.tier === "convention";
  // F4: the failure is the repo's own.
  const signature = signatureOf(ev, d, strict);
  const buildOut = `${ev.outputTail ?? ""}\n${d.detail}`;
  const deterministicBuildSignature =
    ev.kind === "build" &&
    Boolean(signature) &&
    (/\berror TS\d{4}\b/.test(buildOut) || (d.cause === "compile" && /(?:^|\n)(?!.*node_modules\/)[^\n]*\.(?:[cm]?[jt]sx?|vue|svelte)[(:]\d/.test(buildOut)));
  if (ctx && auditsImage && !ctx.pinned && wholesale && !explicitLockfileDrift && !deterministicBuildSignature) {
    return undetermined(ev.where === "container" ? `the ${ev.kind} failed (${d.detail}) in an image the audit picked, and the repo pins no toolchain version; pin it, or declare the image it builds in` : `the ${ev.kind} failed (${d.detail}) on this machine, and the repo pins no toolchain version; pin the toolchain version`);
  }
  if (!signature) {
    const said = /^>\s|^no output$/.test(d.detail) ? "it stopped without printing a failure of its own" : d.detail;
    return undetermined(ev.kind === "install" && !d.fromTool ? `the install failed ${inPlacePhrase}, and its output doesn't say why (${said})` : `${said}; the output names no failure of the repo's own, such as a failing test or a compiler error in its files`);
  }
  const place = ev.where === "container" || ev.where === "disposable_vm" ? ev.where : "host";
  const ground: Ground = { kind: "faithful_run", place, toolchain: ctx?.toolchain.ok ? ctx.toolchain.what : ev.where === "container" ? (auditsImage ? "the audit's image" : "the repo's declared image") : "this machine's toolchain", command: ctx?.tier ?? "unknown", signature };
  return { verdict: "repo", basis: "faithful_run", detail: d.detail, grounds: [ground] };
}

// The attribution a scored failure carries: its own, or one worked out from what it recorded.
export function attributionOf(ev: Evidence): Attribution | null {
  return ev.attribution ?? attribute(ev);
}

// An offline-network confirmation failure: tests failed with the network cut, passed with it on,
// and failed again with it cut, feeding the three-run offline experiment into failing-verdict grounds.
export function offlineVerdict(runs: GroundRun[], detail: string, control = "the run with the network on passed", evidence?: string[]): Attribution {
  return {
    verdict: "repo",
    basis: "experiment",
    changed: "network",
    detail,
    grounds: [{ kind: "experiment", changed: "network", control, ...(runs.length ? { runs } : {}), ...(evidence?.length ? { evidence } : {}) }],
  };
}

// After a rerun with the network on: the failure was the cut network's when the rerun passed. When
// the rerun failed too, the rerun is judged on its own terms like any run, so a second failure
// for a reason the audit can't pin on the repo, such as a rate limit, doesn't accuse it.
// runs: every run of the experiment, the first with the network cut, so the ground records them.
export function networkVerdict(first: Attribution | null, rerunPassed: boolean, rerun: Attribution | null, rerunDetail: string, runs: GroundRun[] = [], evidence?: string[], kind: CommandKind = "test"): Attribution {
  const subject = kind === "typecheck" ? "the type-check" : kind === "lint" ? "the lint command" : kind === "build" ? "the build" : "the tests";
  const pronoun = kind === "test" ? "they need" : "it needs";
  const onlineDetail = networkOnDetail(rerunDetail);
  if (rerunPassed) return { verdict: "environment", basis: "experiment", changed: "network", detail: `${subject} passed when run again with the network on, so ${pronoun} the network rather than failing on ${kind === "test" ? "their" : "its"} own` };
  if (first && first.verdict === "environment") return first;
  if (rerun?.verdict === "repo") return { ...rerun, basis: "experiment", changed: "network", detail: `${subject} failed again with the network on (${onlineDetail})`, grounds: [...(rerun.grounds ?? []), { kind: "experiment", changed: "network", control: "the run with the network cut", ...(runs.length ? { runs } : {}), ...(evidence?.length ? { evidence } : {}) }] };
  return { verdict: "undetermined", basis: "experiment", changed: "network", detail: `${subject} failed with the network cut and again with it on: ${networkOnDetail(rerun?.detail ?? rerunDetail)}` };
}

// Whether a failed test run is worth one rerun with the network on: it ran with the network cut, and
// no known limit of this machine already explains it.
export function rerunsOnline(first: Attribution | null): boolean {
  if (!first) return false;
  if (first.verdict === "environment") return false;
  return first.verdict === "repo" || /network|names no failure of the repo's own/.test(first.detail);
}

export interface ComponentRef {
  id: string;
  path: string;
  name?: string;
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

// Failing file paths emitted by test runners, compilers, and linters across supported languages.
const SELECTIVE_FAILING_FILE: readonly RegExp[] = [
  /^\s*(?:FAIL|×|✗|❯)\s+(\S+?\.[cm]?[jt]sx?)\b/gm,
  /^(?:FAILED|ERROR)\s+(?:collecting\s+)?(\S+?\.py)(?:::|\s|$)/gm,
  /^(\S+?\.(?:[cm]?tsx?|vue|svelte))[(:]\d+[,:]\d+\)?:?\s+(?:-\s+)?error\b/gm,
  /^(\/?\S+?\.[cm]?[jt]sx?)\n(?:\s+\d+:\d+\s+(?:warning|error)\b.*\n)*?\s+\d+:\d+\s+error\b/gm,
  /^(\/?\S+?\.(?:[cm]?[jt]sx?|jsonc?|css|scss|less|vue|svelte)):\d+:\d+\s+(?:lint\/|format\b|parse\b|assist\/|organizeImports\b)/gm,
  /^\[warn\]\s+(\S+?\.(?:[cm]?[jt]sx?|jsonc?|css|scss|less|vue|svelte|mdx?|html))\s*$/gm,
  /^\s*(?:\.\/)?(\/?[\w./-]+\.go):\d+(?::\d+)?:\s+\S/gm,
  /^\s*-->\s+(\/?[\w./-]+\.rs):\d+:\d+/gm,
  /^(?:\[ERROR\]\s+)?(\/?[\w./-]+\.(?:java|kt)):[\[:]?\d+[,:]\d+\]?:?\s+/gm,
  /^e:\s+(?:file:\/\/)?(\/?[\w./-]+\.kt):\d+:\d+\s+/gm,
  /^\s*(\/?[\w./-]+\.(?:cs|fs|vb))\(\d+,\d+\):\s+error\b/gm,
  /^\s*Failed!\s+[^\n]*\[(\/?[\w./-]+\.(?:cs|fs|vb)proj)\]\s*$/gm,
  /^\s*rspec\s+(?:\.\/)?([\w./-]+_spec\.rb):\d+\b/gm,
  /^(?:PHP\s+)?(?:Parse|Fatal)\s+error:[^\n]*\sin\s+(\/?[\w./-]+\.php)\s+on\s+line\s+\d+/gm,
];

// Monorepo task-runner / build-tool diagnostics that name a failing component/project directly.
const SELECTIVE_NAMED_TARGET: readonly RegExp[] = [
  /^\s*([@a-zA-Z0-9._/-]+):(?:build|test|lint|typecheck|check):\s+(?:ERROR:|command\b[^\n]*\bexited\b)/gm,
  /^\s*Failed:\s+([@a-zA-Z0-9._/-]+)#(?:build|test|lint|typecheck|check)\b/gm,
  /^([\w./-]+)\s+(?:test|build|lint|typecheck):\s+Failed\b/gm,
  /^npm\s+(?:ERR!|error)\s+Workspace\s+([@a-zA-Z0-9._/-]+)/gm,
  /^error:\s+could not compile\s+`([\w.-]+)`/gm,
  /^\[ERROR\]\s+Failed to execute goal\b[^\n]*?\bon project\s+([\w.-]+):/gm,
  /^>\s+Task\s+:([\w:-]+):(?:test|check|compile\w*|build|lint\w*)\s+FAILED\b/gm,
];

// Go package summary failure lines: `FAIL\tgithub.com/org/repo/services/api\t0.02s`.
const GO_PKG_FAIL = /^FAIL\t(\S+)(?:\s|$)/gm;

// Any other FAIL/FAILED/ERROR-collecting line naming a path-like target means failures exist
// outside what we recognized, so we refuse to pin failures to a subset of components.
const UNRECOGNIZED_FAIL_LINE = /^\s*(?:FAIL|FAILED|ERROR\s+collecting)\s+([^\s:]+\/[^\s:]+|[^\s:]+\.\w+)(?:::|\s|$)/gm;

const SELECTIVE_KINDS = new Set<CommandKind>(["build", "lint", "typecheck", "test"]);

function matchNamedComponent(token: string, components: readonly ComponentRef[]): string | null {
  const norm = token.trim().replace(/^\.\//, "").replace(/\/+$/, "");
  if (!norm) return null;
  const gradlePath = norm.includes(":") ? norm.replace(/^:+/, "").replace(/:/g, "/") : null;
  const bareScope = norm.startsWith("@") && norm.includes("/") ? norm.slice(norm.indexOf("/") + 1) : null;
  const matches = components.filter((c) => {
    if (c.id === norm || (c.name && c.name === norm)) return true;
    if (c.path !== "." && (c.path === norm || basename(c.path) === norm)) return true;
    if (gradlePath && c.path !== "." && (c.path === gradlePath || basename(c.path) === gradlePath)) return true;
    if (bareScope && (c.id === bareScope || (c.path !== "." && basename(c.path) === bareScope))) return true;
    return false;
  });
  return matches.length === 1 ? matches[0].id : null;
}

function matchGoPackage(pkgPath: string, byDepth: readonly ComponentRef[]): string | null {
  const norm = pkgPath.trim().replace(/\/+$/, "");
  for (const c of byDepth) {
    if (norm === c.path || norm.endsWith(`/${c.path}`) || norm.includes(`/${c.path}/`)) return c.id;
  }
  return null;
}

// Extracts the specific components named by a repo-wide failure's output.
// Returns sorted unique component IDs only when every failing file/target maps cleanly to known
// components with no unrecognized failures outside them; otherwise returns null so all components
// remain covered rather than falsely exonerating a broken one.
export function namedComponentsInOutput(
  output: string,
  cwd: string,
  components: readonly ComponentRef[],
  root = "/work",
): string[] | null {
  const clean = output.replace(ANSI_RE, "");
  const files = new Set<string>();
  for (const re of SELECTIVE_FAILING_FILE) {
    for (const m of clean.matchAll(re)) files.add(m[1]);
  }
  const namedTargets = new Set<string>();
  for (const re of SELECTIVE_NAMED_TARGET) {
    for (const m of clean.matchAll(re)) namedTargets.add(m[1]);
  }
  const goPkgs = new Set<string>();
  for (const m of clean.matchAll(GO_PKG_FAIL)) goPkgs.add(m[1]);

  if (files.size === 0 && namedTargets.size === 0 && goPkgs.size === 0) return null;

  for (const m of clean.matchAll(UNRECOGNIZED_FAIL_LINE)) {
    const raw = m[1];
    if (!files.has(raw) && !goPkgs.has(raw)) return null;
  }

  const owners = new Set<string>();
  const byDepth = components.filter((c) => c.path !== ".").sort((a, b) => b.path.length - a.path.length);

  for (const f of files) {
    const cleanFile = f.replace(/\\/g, "/");
    const absolute = [`${root}/`, "/work/"].find((p) => cleanFile.startsWith(p));
    const rel = (absolute ? cleanFile.slice(absolute.length) : cleanFile).replace(/^\.\//, "");
    const path = absolute || cwd === "." || cwd === "" ? rel : join(cwd, rel);
    const owner = byDepth.find((c) => path === c.path || path.startsWith(`${c.path}/`));
    if (!owner) return null;
    owners.add(owner.id);
  }

  for (const pkg of goPkgs) {
    const owner = matchGoPackage(pkg, byDepth);
    if (!owner) return null;
    owners.add(owner);
  }

  for (const target of namedTargets) {
    const owner = matchNamedComponent(target, components);
    if (!owner) return null;
    owners.add(owner);
  }

  return owners.size > 0 ? [...owners].sort() : null;
}

export interface RepoWideAttributionOptions {
  cwd?: string;
  root?: string;
  imageSource?: ImageSource;
  counts?: { passed: number; failed: number; total: number } | null;
}

// Attributes a repo-wide failure and selectively accuses only the components named in its output
// when the verdict is a repo fault and every failure maps cleanly (with K2 zero-pass protection).
export function attributeRepoWideFailure(
  ev: AttributionInput,
  components: readonly ComponentRef[],
  opts: RepoWideAttributionOptions = {},
): { attribution: Attribution | null; failedIn: string[] | null } {
  const attribution = attribute(ev, opts.imageSource);
  if (!attribution || attribution.verdict !== "repo") return { attribution, failedIn: null };
  if (ev.kind && !SELECTIVE_KINDS.has(ev.kind)) return { attribution, failedIn: null };
  const out = ev.outputTail ?? ev.summary;
  if (ev.kind === "test") {
    const counts = opts.counts !== undefined ? opts.counts : (ev.context?.counts ?? testCounts(out));
    if (counts !== null && counts.passed === 0) return { attribution, failedIn: null };
  }
  const failedIn = namedComponentsInOutput(out, opts.cwd ?? ".", components, opts.root ?? "/work");
  return { attribution, failedIn };
}

// Retrofits selective repo-wide attribution onto failed repo-wide (`component === "*"`) evidence
// rows that don't yet carry `failedIn`, accusing only the components named in their output.
export function applySelectiveRepoWideAttribution(
  evidence: Evidence[],
  components: readonly ComponentRef[],
  root = "/work",
): number {
  let updated = 0;
  for (const ev of evidence) {
    if (ev.component !== "*" || ev.blocked || ev.failedIn?.length) continue;
    if (ev.kind && !SELECTIVE_KINDS.has(ev.kind)) continue;
    const attr = attributionOf(ev);
    if (!attr || attr.verdict !== "repo") continue;
    if (ev.kind === "test" && ev.tests && ev.tests !== "unread" && ev.tests.passed === 0) continue;
    const out = ev.outputTail ?? ev.summary;
    const failedIn = namedComponentsInOutput(out, ev.cwd ?? ".", components, root);
    if (!failedIn?.length) continue;
    ev.failedIn = failedIn;
    const note = `; every failure is in ${failedIn.join(", ")}`;
    if (!ev.summary.includes(note)) ev.summary += note;
    updated++;
  }
  return updated;
}
