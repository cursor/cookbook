import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

// The audit's session: a lease that says an audit is under way in this checkout, so the guard
// enforces only while one is. `readiness session start` opens it at preflight, before `init`;
// `init` attaches its draft. The seal, `session end` and expiry release it. A lease counts only
// while it hasn't expired and, once a draft is attached, while that draft exists, so a crash, a
// deleted draft or a half-written file can never hold the repo. The guard loads this file, so it
// depends on nothing but Node.

export const SESSION_FILE = ".agent-readiness/work/session.json";
// Long enough for an audit with its diagnosis, short enough that a session left behind lets go the
// same day. Every write to the draft renews it.
export const LEASE_HOURS = 4;

// The user's yes to running repo commands outside a container, for this session's audit only.
export interface ExecutionGrant {
  scope: "host";
  note: string;
  at: string;
}

export interface Session {
  schema: "agent-readiness/session@1";
  id: string;
  startedAt: string;
  expiresAt: string;
  auditId: string | null;
  grant: ExecutionGrant | null;
}

export interface Lease {
  session: Session | null;
  valid: boolean;
  // Why there is no valid lease, when there isn't.
  why: string | null;
}

const file = (repo: string) => join(repo, SESSION_FILE);
const draftExists = (repo: string, id: string) => existsSync(join(repo, ".agent-readiness", "work", id, "audit.json"));
const iso = (ms: number) => new Date(ms).toISOString();

export function readSession(repo: string): Session | null {
  try {
    const s = JSON.parse(readFileSync(file(repo), "utf8")) as Session;
    return s && s.schema === "agent-readiness/session@1" && typeof s.expiresAt === "string" ? s : null;
  } catch {
    return null;
  }
}

export function lease(repo: string, now = Date.now()): Lease {
  const session = readSession(repo);
  if (!session) return { session: null, valid: false, why: existsSync(file(repo)) ? "the session file can't be read" : "no session is open" };
  if (!(Date.parse(session.expiresAt) > now)) return { session, valid: false, why: `the session expired at ${session.expiresAt}` };
  if (session.auditId && !draftExists(repo, session.auditId)) return { session, valid: false, why: `its draft ${session.auditId} no longer exists` };
  return { session, valid: true, why: null };
}

function write(repo: string, s: Session): Session {
  mkdirSync(dirname(file(repo)), { recursive: true });
  writeFileSync(file(repo), JSON.stringify(s, null, 2) + "\n");
  return s;
}

// Opens a session, or renews the valid one. An expired or broken one is replaced, keeping nothing.
export function startSession(repo: string, now = Date.now()): { session: Session; renewed: boolean } {
  const l = lease(repo, now);
  if (l.valid && l.session) return { session: write(repo, { ...l.session, expiresAt: iso(now + LEASE_HOURS * 3600e3) }), renewed: true };
  const s: Session = { schema: "agent-readiness/session@1", id: `ses-${randomBytes(4).toString("hex")}`, startedAt: iso(now), expiresAt: iso(now + LEASE_HOURS * 3600e3), auditId: null, grant: null };
  return { session: write(repo, s), renewed: false };
}

// `init` attaches its draft to the open session, or opens one. The user's yes carries over: it was
// given for the audit this session is for.
export function attachAudit(repo: string, auditId: string, now = Date.now()): Session {
  const { session } = startSession(repo, now);
  return write(repo, { ...session, auditId });
}

export function renewSession(repo: string, now = Date.now()): void {
  const l = lease(repo, now);
  if (l.valid && l.session) write(repo, { ...l.session, expiresAt: iso(now + LEASE_HOURS * 3600e3) });
}

export function recordGrant(repo: string, note: string, at: string, now = Date.now()): Session {
  const { session } = startSession(repo, now);
  return write(repo, { ...session, grant: { scope: "host", note, at } });
}

export function endSession(repo: string): boolean {
  const had = existsSync(file(repo));
  rmSync(file(repo), { force: true });
  return had;
}

// Whether a valid session holds the user's yes.
export function grantRecorded(repo: string, now = Date.now()): boolean {
  const l = lease(repo, now);
  return l.valid && Boolean(l.session?.grant);
}

// --- Weekly ci-attested recheck & agent-readiness/history ledger helpers ---
// Kept Node-only so guard.ts still loads only itself, session.ts, and runners.ts.

export const HISTORY_BRANCH_NAME = "agent-readiness/history";
export const WEEKLY_RECHECK_DAYS = 7;
export const LEVEL4_WINDOW_DAYS = 28;
export const LEVEL4_REQUIRED_WINDOWS = 2;

export type LedgerAttestation = "local" | "ci-attested";

export interface LedgerEntry {
  id: string;
  kind: "audit" | "recheck";
  date: string;
  commit: string;
  rubric: string;
  scriptsDigest: string;
  result: "sealed" | "passed" | "failed" | "blocked";
  note?: string;
  levels: Record<string, number>;
  repoLevel: number;
  noLevel?: boolean;
  unproven?: boolean;
  undetermined?: boolean;
  seedPinned: boolean;
  clockPinned?: boolean;
  attestation?: LedgerAttestation;
  parentAuditId?: string;
  sealDigest?: string;
  ciAtHeadVerified?: boolean;
  outcomes?: {
    window: string;
    source?: "gh" | "origin" | "file";
    agent?: { opened: number; merged: number };
    control?: { opened: number; merged: number };
    byComponent?: Record<string, { opened: number; merged: number }>;
  } | null;
}

export interface HistoryLedgerReadResult {
  branch: string;
  source: "local_branch" | "remote_branch" | "merged" | "local_file" | "none";
  entries: LedgerEntry[];
  parseErrors: string[];
}

export interface LineageValidationResult {
  valid: boolean;
  attestedAudits: LedgerEntry[];
  attestedRechecks: LedgerEntry[];
  unattestedIds: string[];
  evalIds: string[];
  reasons: string[];
}

export interface WeeklyRecheckStatus {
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

export interface ContiguousWindow {
  auditId: string;
  from: string;
  to: string;
  spanDays: number;
  attestation: LedgerAttestation;
  rechecksInWindow: number;
  failedRechecks: number;
  weeklyCovered: boolean;
}

export interface Level4LedgerAnchor {
  anchored: boolean;
  componentId: string;
  requiredWindows: number;
  windowDays: number;
  windows: ContiguousWindow[];
  ciAttestedLineage: boolean;
  contiguous: boolean;
  weeklyRechecksValid: boolean;
  reasons: string[];
}

export function isEntryCiAttested(entry: Pick<LedgerEntry, "attestation">): boolean {
  return entry.attestation === "ci-attested";
}

function dayMs(isoDate: string): number {
  return Date.parse(isoDate.length === 10 ? `${isoDate}T00:00:00Z` : isoDate);
}

function daysBetween(fromIso: string, toIso: string): number {
  const diff = dayMs(toIso) - dayMs(fromIso);
  return Number.isFinite(diff) ? Math.round((diff / 86_400_000) * 100) / 100 : NaN;
}

function parseWindowRange(windowText: string | undefined): { from: string; to: string; spanDays: number } | null {
  if (!windowText) return null;
  const parts = windowText.split(" to ").map((s) => s.trim());
  if (parts.length !== 2 || !/^\d{4}-\d{2}-\d{2}$/.test(parts[0]) || !/^\d{4}-\d{2}-\d{2}$/.test(parts[1])) return null;
  const spanDays = daysBetween(parts[0], parts[1]);
  if (!Number.isFinite(spanDays) || spanDays < 0) return null;
  return { from: parts[0], to: parts[1], spanDays };
}

export function parseLedgerJsonl(text: string): { entries: LedgerEntry[]; parseErrors: string[] } {
  const entries: LedgerEntry[] = [];
  const parseErrors: string[] = [];
  const seen = new Set<string>();

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw) continue;
    try {
      const obj = JSON.parse(raw) as LedgerEntry;
      if (!obj || typeof obj.id !== "string" || (obj.kind !== "audit" && obj.kind !== "recheck") || typeof obj.date !== "string") {
        parseErrors.push(`line ${i + 1}: missing required ledger fields (id, kind, date)`);
        continue;
      }
      if (seen.has(obj.id)) continue;
      seen.add(obj.id);
      entries.push(obj);
    } catch {
      parseErrors.push(`line ${i + 1}: invalid JSON`);
    }
  }

  entries.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  return { entries, parseErrors };
}

// Reads history.jsonl from the `agent-readiness/history` branch (local + remote) and optional local
// history directory, deduplicating by entry id in chronological date order.
export function readHistoryLedger(
  repo: string,
  opts: { branch?: string; remote?: string; localHistoryFile?: string } = {},
): HistoryLedgerReadResult {
  const branch = opts.branch ?? HISTORY_BRANCH_NAME;
  const remote = opts.remote ?? "origin";
  const showRef = (ref: string): string | null => {
    const r = spawnSync("git", ["show", `${ref}:history.jsonl`], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    return r.status === 0 ? (r.stdout ?? "") : null;
  };

  const localBranch = showRef(branch);
  const remoteBranch = showRef(`${remote}/${branch}`);
  const localPath = opts.localHistoryFile ?? join(repo, ".agent-readiness", "history", "history.jsonl");
  const localFile = existsSync(localPath) ? readFileSync(localPath, "utf8") : null;

  const chunks = [remoteBranch, localBranch, localFile].filter((c): c is string => c !== null && c.trim().length > 0);
  if (chunks.length === 0) {
    return { branch, source: "none", entries: [], parseErrors: [] };
  }

  const parsed = parseLedgerJsonl(chunks.join("\n"));
  const sourceCount = [localBranch, remoteBranch, localFile].filter((c) => c !== null && c.trim().length > 0).length;
  const source: HistoryLedgerReadResult["source"] =
    sourceCount > 1 ? "merged" : localBranch ? "local_branch" : remoteBranch ? "remote_branch" : "local_file";

  return { branch, source, entries: parsed.entries, parseErrors: parsed.parseErrors };
}

// Builds a weekly recheck ledger entry with explicit attestation & parent audit lineage.
export function buildRecheckLedgerEntry(input: {
  id: string;
  date: string;
  commit: string;
  rubric: string;
  scriptsDigest: string;
  result: "passed" | "failed" | "blocked";
  levels: Record<string, number>;
  repoLevel: number;
  attestation: LedgerAttestation;
  parentAuditId?: string;
  sealDigest?: string;
  ciAtHeadVerified?: boolean;
  note?: string;
  noLevel?: boolean;
  seedPinned?: boolean;
  clockPinned?: boolean;
}): LedgerEntry {
  return {
    id: input.id,
    kind: "recheck",
    date: input.date,
    commit: input.commit,
    rubric: input.rubric,
    scriptsDigest: input.scriptsDigest,
    result: input.result,
    ...(input.note ? { note: input.note } : {}),
    levels: input.levels,
    repoLevel: input.repoLevel,
    ...(input.noLevel ? { noLevel: true } : {}),
    seedPinned: input.seedPinned ?? false,
    ...(input.clockPinned ? { clockPinned: true } : {}),
    attestation: input.attestation,
    ...(input.parentAuditId ? { parentAuditId: input.parentAuditId } : {}),
    ...(input.sealDigest ? { sealDigest: input.sealDigest } : {}),
    ...(input.ciAtHeadVerified !== undefined ? { ciAtHeadVerified: input.ciAtHeadVerified } : {}),
    outcomes: null,
  };
}

// Validates ci-attested seal lineage across audits and rechecks in the history ledger.
export function validateCiAttestedLineage(
  entries: readonly LedgerEntry[],
  opts: { requireProduction?: boolean } = {},
): LineageValidationResult {
  const requireProduction = opts.requireProduction !== false;
  const attestedAudits: LedgerEntry[] = [];
  const attestedRechecks: LedgerEntry[] = [];
  const unattestedIds: string[] = [];
  const evalIds: string[] = [];
  const reasons: string[] = [];
  const auditById = new Map<string, LedgerEntry>();

  const ordered = [...entries].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  for (const e of ordered) {
    const isEval = Boolean(e.seedPinned || e.clockPinned || e.outcomes?.source === "file");
    if (requireProduction && isEval) {
      evalIds.push(e.id);
      reasons.push(`${e.id} (${e.kind}) is an eval or recorded-file run and cannot anchor production lineage`);
      continue;
    }
    if (!e.scriptsDigest || !e.commit) {
      unattestedIds.push(e.id);
      reasons.push(`${e.id} (${e.kind}) is missing scriptsDigest or commit provenance`);
      continue;
    }
    if (!isEntryCiAttested(e)) {
      unattestedIds.push(e.id);
      reasons.push(`${e.id} (${e.kind}) has ${e.attestation ?? "local"} attestation; ci-attested seal is required`);
      continue;
    }
    if (e.kind === "audit") {
      auditById.set(e.id, e);
      attestedAudits.push(e);
    } else {
      if (e.parentAuditId) {
        const parent = auditById.get(e.parentAuditId);
        if (!parent) {
          reasons.push(`recheck ${e.id} references parent audit ${e.parentAuditId}, which is missing or not ci-attested`);
          continue;
        }
        if (e.date < parent.date) {
          reasons.push(`recheck ${e.id} (${e.date}) predates its parent audit ${parent.id} (${parent.date})`);
          continue;
        }
      }
      attestedRechecks.push(e);
    }
  }

  return {
    valid: reasons.length === 0 && attestedAudits.length > 0,
    attestedAudits,
    attestedRechecks,
    unattestedIds,
    evalIds,
    reasons,
  };
}

// Reports whether a repo's weekly ci-attested recheck is current or due as of `asOf`.
export function weeklyRecheckStatus(
  entries: readonly LedgerEntry[],
  opts: { asOf?: string; maxIntervalDays?: number; requireCiAttested?: boolean } = {},
): WeeklyRecheckStatus {
  const asOf = (opts.asOf ?? new Date().toISOString().slice(0, 10)).slice(0, 10);
  const maxIntervalDays = opts.maxIntervalDays ?? WEEKLY_RECHECK_DAYS;
  const requireCiAttested = opts.requireCiAttested !== false;
  const ordered = [...entries].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const reasons: string[] = [];

  const audits = ordered.filter((e) => e.kind === "audit" && !e.noLevel);
  const rechecks = ordered.filter((e) => e.kind === "recheck");
  const lastAudit = audits[audits.length - 1] ?? null;
  const lastRecheck = rechecks[rechecks.length - 1] ?? null;

  if (!lastAudit) {
    return {
      due: true,
      current: false,
      ciAttested: false,
      lastAuditId: null,
      lastAuditDate: null,
      lastRecheckId: lastRecheck?.id ?? null,
      lastRecheckDate: lastRecheck?.date ?? null,
      daysSinceLastVerification: null,
      maxIntervalDays,
      lineageValid: false,
      reasons: ["no sealed audit exists in history yet"],
    };
  }

  const auditAttested = isEntryCiAttested(lastAudit);
  if (requireCiAttested && !auditAttested) {
    reasons.push(`latest audit ${lastAudit.id} is not ci-attested`);
  }

  // Only rechecks on or after the latest audit count toward verifying it.
  const recentRechecks = rechecks.filter((r) => r.date >= lastAudit.date);
  const latestRelevantRecheck = recentRechecks[recentRechecks.length - 1] ?? null;
  let lineageValid = !requireCiAttested || auditAttested;

  if (latestRelevantRecheck) {
    if (latestRelevantRecheck.parentAuditId && latestRelevantRecheck.parentAuditId !== lastAudit.id) {
      lineageValid = false;
      reasons.push(`latest recheck ${latestRelevantRecheck.id} points to ${latestRelevantRecheck.parentAuditId} instead of ${lastAudit.id}`);
    }
    if (requireCiAttested && !isEntryCiAttested(latestRelevantRecheck)) {
      lineageValid = false;
      reasons.push(`latest recheck ${latestRelevantRecheck.id} is not ci-attested`);
    }
    if (latestRelevantRecheck.result === "failed") {
      reasons.push(`latest weekly recheck ${latestRelevantRecheck.id} failed on ${latestRelevantRecheck.date}`);
    } else if (latestRelevantRecheck.result === "blocked" || latestRelevantRecheck.noLevel) {
      reasons.push(`latest weekly recheck ${latestRelevantRecheck.id} was blocked on ${latestRelevantRecheck.date}`);
    }
  }

  const passingRechecks = recentRechecks.filter(
    (r) => r.result === "passed" && !r.noLevel && (!requireCiAttested || isEntryCiAttested(r)),
  );
  const lastVerifiedDate =
    passingRechecks.length > 0
      ? passingRechecks[passingRechecks.length - 1].date
      : !requireCiAttested || auditAttested
        ? lastAudit.date
        : null;

  const daysSince = lastVerifiedDate ? daysBetween(lastVerifiedDate, asOf) : null;
  if (daysSince === null || !Number.isFinite(daysSince)) {
    reasons.push("no ci-attested verification date is recorded");
  } else if (daysSince > maxIntervalDays) {
    reasons.push(`last verified ci-attested check was ${Math.floor(daysSince)} days ago (${lastVerifiedDate}); weekly recheck requires <= ${maxIntervalDays} days`);
  }

  const ciAttested = auditAttested && (!latestRelevantRecheck || isEntryCiAttested(latestRelevantRecheck));
  const current = reasons.length === 0;
  return {
    due: !current,
    current,
    ciAttested,
    lastAuditId: lastAudit.id,
    lastAuditDate: lastAudit.date,
    lastRecheckId: latestRelevantRecheck?.id ?? null,
    lastRecheckDate: latestRelevantRecheck?.date ?? null,
    daysSinceLastVerification: daysSince !== null && Number.isFinite(daysSince) ? daysSince : null,
    maxIntervalDays,
    lineageValid,
    reasons,
  };
}

// Verifies that passing weekly rechecks cover every `<= maxIntervalDays` span from `fromDate` to `toDate`.
function hasWeeklyCoverage(
  fromDate: string,
  toDate: string,
  checkpoints: readonly string[],
  maxIntervalDays: number,
): boolean {
  const points = [fromDate, ...checkpoints.filter((d) => d >= fromDate && d <= toDate), toDate].sort();
  for (let i = 1; i < points.length; i++) {
    const gap = daysBetween(points[i - 1], points[i]);
    if (!Number.isFinite(gap) || gap > maxIntervalDays) return false;
  }
  return true;
}

// Validates that `agent-readiness/history` anchors Level 4's two contiguous 28-day windows with
// valid ci-attested seal lineage and continuous weekly recheck coverage.
export function evaluateLevel4Ledger(
  entries: readonly LedgerEntry[],
  componentId: string,
  opts: {
    windowDays?: number;
    requiredWindows?: number;
    maxGapDays?: number;
    maxRecheckIntervalDays?: number;
    requireCiAttested?: boolean;
    requireWeeklyRechecks?: boolean;
    requireProduction?: boolean;
  } = {},
): Level4LedgerAnchor {
  const windowDays = opts.windowDays ?? LEVEL4_WINDOW_DAYS;
  const requiredWindows = opts.requiredWindows ?? LEVEL4_REQUIRED_WINDOWS;
  const maxGapDays = opts.maxGapDays ?? 1;
  const maxRecheckIntervalDays = opts.maxRecheckIntervalDays ?? WEEKLY_RECHECK_DAYS;
  const requireCiAttested = opts.requireCiAttested !== false;
  const requireWeeklyRechecks = opts.requireWeeklyRechecks !== false;
  const requireProduction = opts.requireProduction !== false;

  const ordered = [...entries].sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
  const reasons: string[] = [];

  // Select eligible L3+ audits for `componentId` walking newest-to-oldest, stopping at any break.
  const selectedAudits: { entry: LedgerEntry; range: { from: string; to: string; spanDays: number } }[] = [];
  let ciAttestedLineage = true;

  for (let i = ordered.length - 1; i >= 0; i--) {
    const e = ordered[i];
    if (e.kind === "recheck") {
      if (e.result === "failed" && !e.noLevel && (e.levels[componentId] ?? 0) < 3) {
        if (selectedAudits.length < requiredWindows) {
          reasons.push(`failed recheck ${e.id} on ${e.date} broke the Level 3+ streak for ${componentId}`);
        }
        break;
      }
      continue;
    }
    if (e.noLevel || (e.levels[componentId] ?? 0) < 3) {
      if (selectedAudits.length > 0 && selectedAudits.length < requiredWindows) {
        reasons.push(`audit ${e.id} on ${e.date} was below Level 3 for ${componentId}, ending the streak`);
      }
      break;
    }
    if (requireProduction && (e.seedPinned || e.clockPinned || e.outcomes?.source === "file")) {
      reasons.push(`audit ${e.id} is an eval or recorded-file run and cannot anchor production Level 4 windows`);
      break;
    }
    if (requireCiAttested && !isEntryCiAttested(e)) {
      ciAttestedLineage = false;
      reasons.push(`audit ${e.id} has ${e.attestation ?? "local"} attestation; ci-attested seal is required for Level 4 ledger windows`);
      break;
    }
    const range = parseWindowRange(e.outcomes?.window);
    if (!range) {
      reasons.push(`audit ${e.id} has no valid outcomes window range`);
      break;
    }
    if (range.spanDays < windowDays) {
      reasons.push(`audit ${e.id} window (${range.from} to ${range.to}, ${range.spanDays}d) is shorter than the required ${windowDays} days`);
      continue;
    }
    // Skip intra-window re-audits whose window overlaps the newer selected window.
    const newer = selectedAudits[0];
    if (newer && range.to > newer.range.from) continue;

    selectedAudits.unshift({ entry: e, range });
    if (selectedAudits.length >= requiredWindows) break;
  }

  const rechecks = ordered.filter((e) => e.kind === "recheck");
  const windows: ContiguousWindow[] = selectedAudits.map(({ entry, range }) => {
    const inWin = rechecks.filter((r) => r.date >= range.from && r.date <= range.to);
    const failedRechecks = inWin.filter((r) => r.result === "failed" && !r.noLevel && (r.levels[componentId] ?? 0) < 3).length;
    const passingAttestedDates = inWin
      .filter((r) => r.result === "passed" && !r.noLevel && (!requireCiAttested || isEntryCiAttested(r)))
      .map((r) => r.date);
    const weeklyCovered = !requireWeeklyRechecks || (failedRechecks === 0 && hasWeeklyCoverage(range.from, range.to, passingAttestedDates, maxRecheckIntervalDays));
    return {
      auditId: entry.id,
      from: range.from,
      to: range.to,
      spanDays: range.spanDays,
      attestation: entry.attestation ?? "local",
      rechecksInWindow: inWin.length,
      failedRechecks,
      weeklyCovered,
    };
  });

  if (windows.length < requiredWindows) {
    reasons.push(`found ${windows.length} qualifying ${windowDays}-day ${windows.length === 1 ? "window" : "windows"} for ${componentId}; Level 4 requires ${requiredWindows} contiguous windows`);
  }

  let contiguous = windows.length >= requiredWindows;
  for (let i = 1; i < windows.length; i++) {
    const gap = daysBetween(windows[i - 1].to, windows[i].from);
    if (!Number.isFinite(gap) || gap < 0 || gap > maxGapDays) {
      contiguous = false;
      reasons.push(`gap of ${gap} days between window ${windows[i - 1].auditId} (ended ${windows[i - 1].to}) and ${windows[i].auditId} (started ${windows[i].from}) exceeds ${maxGapDays}-day contiguity limit`);
    }
  }

  let weeklyRechecksValid = windows.length >= requiredWindows;
  for (const w of windows) {
    if (w.failedRechecks > 0) {
      weeklyRechecksValid = false;
      reasons.push(`window ${w.auditId} (${w.from} to ${w.to}) had ${w.failedRechecks} failed weekly rechecks`);
    } else if (!w.weeklyCovered) {
      weeklyRechecksValid = false;
      reasons.push(`window ${w.auditId} (${w.from} to ${w.to}) lacks continuous weekly ci-attested rechecks (<= ${maxRecheckIntervalDays} days between checks)`);
    }
  }

  // Also verify every recheck inside the anchored windows has ci-attested lineage when required.
  if (requireCiAttested && windows.length > 0) {
    const spanStart = windows[0].from;
    const spanEnd = windows[windows.length - 1].to;
    const unattestedRechecks = rechecks.filter((r) => r.date >= spanStart && r.date <= spanEnd && !isEntryCiAttested(r));
    if (unattestedRechecks.length > 0) {
      ciAttestedLineage = false;
      reasons.push(`rechecks in Level 4 span are not ci-attested: ${unattestedRechecks.map((r) => r.id).join(", ")}`);
    }
  }

  const anchored = windows.length >= requiredWindows && ciAttestedLineage && contiguous && weeklyRechecksValid && reasons.length === 0;
  return {
    anchored,
    componentId,
    requiredWindows,
    windowDays,
    windows,
    ciAttestedLineage,
    contiguous,
    weeklyRechecksValid,
    reasons,
  };
}

