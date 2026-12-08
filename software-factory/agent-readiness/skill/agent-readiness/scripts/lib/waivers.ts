import { join } from "node:path";
import type { Rubric } from "./rubric.ts";
import { SECRET_WAIVER_DIGEST_PREFIX, secretValueDigest, secretValuesAt } from "./secrets.ts";
import type { Audit, CondId, SafetyFinding, SecretClass, WaiverEntry, WaiverRecord } from "./types.ts";
import { addDays, exists, git, readText, sha256, today as currentToday } from "./util.ts";

// A repo lists findings it has reviewed as false positives here. The audit reads the file from the
// audited commit only, never from the working copy, so nothing written during an audit, by the
// agent or anyone else, can waive a finding in it.
export const WAIVER_FILE = ".agent-readiness/waivers.json";
export const WAIVER_SCHEMA = "agent-readiness/waivers@1";
export const MAX_WAIVERS = 200;
export const MAX_WAIVER_DAYS = 180;
export const MIN_SALT_LENGTH = 8;
const MAX_BYTES = 256 * 1024;
const CONFIG_FILE = ".agent-readiness/config.json";
const DIGEST_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const BLOCKING_SECRET_CLASSES = new Set<SecretClass>(["provider_token", "private_key", "url_credential"]);

export interface GitProvenance {
  commit: string;
  authorName: string;
  authorEmail: string;
  author: string;
  date: string;
}

export interface EntryProvenance {
  id: string;
  file: string;
  line?: number;
  git: GitProvenance | null;
  // True when the waiver was committed in the same commit that introduced/last modified the waived
  // finding's file/line (self-reviewed in the same commit).
  sameCommitSelfReviewed?: boolean;
  warning?: string;
}

export type ValueBoundWaiverEntry = WaiverEntry & {
  valueDigest?: string;
  salt?: string;
  provenance?: EntryProvenance;
};

export type ProvenancedWaiverRecord = Omit<WaiverRecord, "entries"> & {
  entries: ValueBoundWaiverEntry[];
  provenance?: EntryProvenance[];
  warnings?: string[];
};

// Only findings that sit on top of Level 1 can be waived: wrong instructions and safety findings.
const WAIVABLE: Record<string, CondId> = {
  "context.instructions_verified": "instructions",
  "safety.execution_boundary": "safety",
};

function empty(file: string, ignored: string | null, digest: string | null = null): WaiverRecord {
  return { file, digest, entries: [], rejected: [], ignored };
}

function normalizeDigest(raw: string): string | null {
  const m = raw.trim().match(DIGEST_RE);
  return m ? `${SECRET_WAIVER_DIGEST_PREFIX}${m[1].toLowerCase()}` : null;
}

// workingCopy is the repo's own file, when it exists, so an uncommitted edit is named and refused.
export function loadWaivers(tree: string, rubric: Rubric, today: string, workingCopy: string | null = null): WaiverRecord | null {
  const path = join(tree, WAIVER_FILE);
  if (!exists(path)) return workingCopy !== null ? empty(WAIVER_FILE, `${WAIVER_FILE} isn't in the audited commit, so it was ignored; commit it to use it`) : null;
  const text = readText(path);
  const digest = sha256(text);
  const changed = workingCopy !== null && workingCopy !== text ? `; the working copy's ${WAIVER_FILE} differs from the audited commit, and only the committed one counts` : "";
  if (text.length > MAX_BYTES) return empty(WAIVER_FILE, `${WAIVER_FILE} is over ${MAX_BYTES / 1024} KB, so it was ignored${changed}`, digest);
  let doc: { schema?: unknown; waivers?: unknown };
  try {
    doc = JSON.parse(text);
  } catch {
    return empty(WAIVER_FILE, `${WAIVER_FILE} isn't valid JSON, so it was ignored${changed}`, digest);
  }
  if (!doc || typeof doc !== "object" || doc.schema !== WAIVER_SCHEMA || !Array.isArray(doc.waivers)) {
    return empty(WAIVER_FILE, `${WAIVER_FILE} needs "schema": "${WAIVER_SCHEMA}" and a "waivers" list, so it was ignored${changed}`, digest);
  }
  const level1Checks = new Set(rubric.level1.map((c) => rubric.conditions[c].check));
  const maxExpiry = addDays(today, MAX_WAIVER_DAYS);
  const record: ProvenancedWaiverRecord = { file: WAIVER_FILE, digest, entries: [], rejected: [], ignored: changed ? changed.slice(2) : null };
  const ids = new Set<string>();
  (doc.waivers as unknown[]).forEach((raw, i) => {
    const w = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const id = typeof w.id === "string" && w.id.trim() ? w.id.trim() : `#${i + 1}`;
    const reject = (reason: string) => record.rejected.push({ id, reason });
    const str = (k: string) => (typeof w[k] === "string" ? (w[k] as string).trim() : "");
    const unknown = Object.keys(w).filter((k) => !["id", "check", "match", "reason", "by", "expires", "valueDigest", "salt"].includes(k));
    if (ids.has(id)) return reject("another waiver has the same id");
    ids.add(id);
    if (record.entries.length >= MAX_WAIVERS) return reject(`over the limit of ${MAX_WAIVERS} waivers`);
    if (unknown.length) return reject(`unknown field ${unknown.join(", ")}`);
    const check = str("check");
    if (level1Checks.has(check)) return reject("Level 1 checks can't be waived");
    if (!WAIVABLE[check]) return reject(`only ${Object.keys(WAIVABLE).join(" and ")} findings can be waived`);
    const match = str("match");
    if (!/^[^\s:#][^:#]*(:\d+|#[^\s:#]+)?$/.test(match)) return reject('"match" must be a file, file:line or file#name, such as README.md:72 or src/config.py#API_KEY');
    if (match.includes("#") && WAIVABLE[check] !== "safety") return reject('"match" as file#name names a secret-like value, so it fits only safety.execution_boundary findings');
    if (str("reason").length < 10) return reject('"reason" must say why the finding is a false positive, in at least 10 characters');
    if (!str("by")) return reject('"by" must name the person who reviewed the finding');
    const expires = str("expires");
    if (expires && !/^\d{4}-\d{2}-\d{2}$/.test(expires)) return reject('"expires" must be a date, such as 2027-05-15');
    if (expires && expires < today) return reject(`it expired on ${expires}`);
    if (expires && expires > maxExpiry) return reject(`"expires" (${expires}) exceeds the ${MAX_WAIVER_DAYS}-day maximum (latest allowed: ${maxExpiry})`);
    const rawDigest = str("valueDigest");
    const salt = str("salt");
    if (salt && !rawDigest) return reject('"salt" requires "valueDigest"');
    let valueDigest: string | undefined;
    if (rawDigest) {
      if (WAIVABLE[check] !== "safety") return reject('"valueDigest" fits only safety.execution_boundary findings');
      const normalized = normalizeDigest(rawDigest);
      if (!normalized) return reject('"valueDigest" must be a 64-hex SHA-256 digest (optionally prefixed with sha256:)');
      if (salt.length < MIN_SALT_LENGTH) return reject(`"salt" must be at least ${MIN_SALT_LENGTH} characters when "valueDigest" is set`);
      if (!expires) return reject(`value-bound secret waivers require "expires" within ${MAX_WAIVER_DAYS} days`);
      valueDigest = normalized;
    }
    const entry: ValueBoundWaiverEntry = {
      id,
      check,
      match,
      reason: str("reason"),
      by: str("by"),
      ...(expires ? { expires } : {}),
      ...(valueDigest ? { valueDigest, salt } : {}),
    };
    record.entries.push(entry);
  });
  return record;
}

export function parseMatchTarget(match: string): { file: string; line?: number; name?: string } {
  const hash = match.indexOf("#");
  if (hash >= 0) return { file: match.slice(0, hash), name: match.slice(hash + 1) };
  const [file, lineStr] = match.split(":");
  return { file, ...(lineStr !== undefined ? { line: Number(lineStr) } : {}) };
}

// file, file:line, or file#name for a value assigned to that name, which a line shift doesn't orphan.
function matches(match: string, file: string, line: number | undefined, name?: string): boolean {
  const hash = match.indexOf("#");
  if (hash >= 0) return match.slice(0, hash) === file && match.slice(hash + 1) === name;
  const [f, l] = match.split(":");
  return f === file && (l === undefined || Number(l) === line);
}

function isBlockingSecretFinding(f: SafetyFinding): boolean {
  if (f.kind !== "secret") return false;
  if (f.blocking) return true;
  return f.secretClass !== undefined && BLOCKING_SECRET_CLASSES.has(f.secretClass);
}

function pushRejection(record: WaiverRecord, id: string, reason: string): void {
  if (!record.rejected.some((r) => r.id === id && r.reason === reason)) record.rejected.push({ id, reason });
}

function digestMatchesAt(tree: string | undefined, finding: SafetyFinding, expectedDigest: string, salt: string): { ok: boolean; reason?: string } {
  if (!tree) return { ok: false, reason: "salted valueDigest could not be verified without the audited commit tree" };
  if (!finding.line) return { ok: false, reason: `cannot verify valueDigest for ${finding.file}: finding has no line number` };
  const full = join(tree, finding.file);
  if (!exists(full)) return { ok: false, reason: `cannot verify valueDigest: ${finding.file} is not in the audited commit` };
  const values = secretValuesAt(readText(full), finding.line, finding.name);
  if (values.some((v) => secretValueDigest(v, salt) === expectedDigest)) return { ok: true };
  return { ok: false, reason: `valueDigest does not match the value at ${finding.file}:${finding.line}` };
}

export interface ApplyWaiversOptions {
  tree?: string;
  today?: string;
}

// Marks every finding a waiver names. A waived finding stops counting, keeps what it was, and is
// listed in the report with the waiver's reason; a waiver that names nothing is listed as unused.
// Blocking secret classes refuse bare file or file:line waivers and require a verified salted
// valueDigest with an expiry within MAX_WAIVER_DAYS (180 days).
export function applyWaivers(audit: Audit, opts: ApplyWaiversOptions = {}): void {
  const record = audit.waivers as ProvenancedWaiverRecord | undefined;
  if (!record) return;
  const todayStr = opts.today ?? currentToday();
  const maxExpiry = addDays(todayStr, MAX_WAIVER_DAYS);
  for (const w of record.entries) {
    if (WAIVABLE[w.check] === "instructions") {
      for (const item of audit.instructions.filter((i) => i.result === "fail" && !i.waived && matches(w.match, i.source, i.line))) {
        item.waived = { waiver: w.id, reason: w.reason, by: w.by, was: `wrong: ${item.reason ?? item.staticReason ?? "it failed"}` };
        item.result = "not_run";
        item.category = "skipped";
        item.reason = `waived by ${w.id} in ${record.file}: ${w.reason}`;
        item.rule = "waived";
        const ev = audit.evidence.find((e) => e.id === item.evidenceId);
        if (ev && !ev.summary.includes("waived")) ev.summary += `; waived by ${w.id}`;
      }
    } else {
      for (const f of audit.safety.filter((s) => (s.blocking || s.review) && !s.waived && matches(w.match, s.file, s.line, s.name))) {
        const blockingSecret = isBlockingSecretFinding(f);
        if (blockingSecret) {
          if (!w.match.includes(":") && !w.match.includes("#")) {
            pushRejection(record, w.id, `bare file waiver "${w.match}" is refused on blocking secret classes; pin to file:line or file#name with a salted valueDigest and expires within ${MAX_WAIVER_DAYS} days`);
            continue;
          }
          if (!w.valueDigest || !w.salt) {
            pushRejection(record, w.id, `bare file or file:line waiver "${w.match}" is refused on blocking secret classes; bind it to a salted valueDigest with expires within ${MAX_WAIVER_DAYS} days`);
            continue;
          }
          if (!w.expires || w.expires < todayStr || w.expires > maxExpiry) {
            pushRejection(record, w.id, `blocking secret waivers require "expires" within ${MAX_WAIVER_DAYS} days (on or before ${maxExpiry})`);
            continue;
          }
          const verified = digestMatchesAt(opts.tree, f, w.valueDigest, w.salt);
          if (!verified.ok) {
            pushRejection(record, w.id, verified.reason!);
            continue;
          }
        } else if (w.valueDigest && w.salt) {
          const verified = digestMatchesAt(opts.tree, f, w.valueDigest, w.salt);
          if (!verified.ok) {
            pushRejection(record, w.id, verified.reason!);
            continue;
          }
        }
        f.waived = { waiver: w.id, reason: w.reason, by: w.by, was: `${f.blocking ? "blocking" : "held for review"}: ${f.detail}` };
        f.blocking = false;
        delete f.review;
        f.rule = "waived";
      }
    }
  }
  const waivedSafety = audit.safety.filter((s) => s.waived).length;
  if (waivedSafety) {
    for (const ev of audit.evidence.filter((e) => e.checkId === "safety.execution_boundary" && e.where === "static" && !e.summary.includes("waived"))) {
      const left = audit.safety.filter((s) => s.blocking).length;
      ev.summary += `; ${waivedSafety} waived in ${record.file}${left ? "" : ", so none blocks"}`;
    }
  }
}

// The waivers that named at least one finding, by id.
export function usedWaivers(audit: Audit): Set<string> {
  return new Set([...audit.instructions.map((i) => i.waived?.waiver), ...audit.safety.map((s) => s.waived?.waiver)].filter((x): x is string => Boolean(x)));
}

// Derives git author and commit provenance for a tracked file (and optional 1-based line) at `commit`.
// Uses `git blame --porcelain` when a line is given, falling back to `git log -1` for file-level history.
export function gitLineProvenance(repo: string, file: string, line?: number, commit = "HEAD"): GitProvenance | null {
  if (line !== undefined && line >= 1) {
    const blame = git(["blame", "--porcelain", "-L", `${line},${line}`, commit, "--", file], repo);
    if (blame.ok && blame.stdout.trim()) {
      const out = blame.stdout.split("\n");
      const sha = out[0]?.split(" ")[0] ?? "";
      if (/^[0-9a-f]{40}$/i.test(sha) && !/^0{40}$/.test(sha)) {
        const field = (prefix: string) => out.find((l) => l.startsWith(prefix))?.slice(prefix.length).trim() ?? "";
        const authorName = field("author ");
        const authorEmail = field("author-mail ").replace(/^<|>$/g, "");
        const authorTime = Number(field("author-time "));
        const date = Number.isFinite(authorTime) && authorTime > 0 ? new Date(authorTime * 1000).toISOString() : "";
        return { commit: sha, authorName, authorEmail, author: authorEmail ? `${authorName} <${authorEmail}>` : authorName, date };
      }
    }
  }
  const log = git(["log", "-1", "--format=%H%n%an%n%ae%n%cI", commit, "--", file], repo);
  if (!log.ok || !log.stdout.trim()) return null;
  const [sha, authorName = "", authorEmail = "", date = ""] = log.stdout.trim().split("\n");
  if (!/^[0-9a-f]{40}$/i.test(sha ?? "")) return null;
  return { commit: sha, authorName, authorEmail, author: authorEmail ? `${authorName} <${authorEmail}>` : authorName, date };
}

function findEntryLine(text: string, needle: string): number | undefined {
  const quoted = JSON.stringify(needle);
  const lines = text.split("\n");
  const idx = lines.findIndex((l) => l.includes(quoted));
  return idx >= 0 ? idx + 1 : undefined;
}

// Computes git author + commit provenance for every waiver entry and flags same-commit self-reviewed
// waivers (where the waiver entry was introduced in the exact same commit as the finding it waives).
export function waiverProvenance(repo: string, commit: string, record: WaiverRecord, tree?: string): EntryProvenance[] {
  const waiverPath = tree ? join(tree, record.file) : join(repo, record.file);
  const waiverText = exists(waiverPath) ? readText(waiverPath) : "";
  return record.entries.map((w) => {
    const entryLine = waiverText ? (findEntryLine(waiverText, w.id) ?? findEntryLine(waiverText, w.match)) : undefined;
    const waiverGit = gitLineProvenance(repo, record.file, entryLine, commit);
    const target = parseMatchTarget(w.match);
    const findingGit = gitLineProvenance(repo, target.file, target.line, commit);
    const sameCommit = Boolean(waiverGit && findingGit && waiverGit.commit === findingGit.commit);
    const warning = sameCommit
      ? `waiver ${w.id} was added in the same commit (${waiverGit!.commit.slice(0, 7)}) as ${w.match} by ${waiverGit!.author} (self-reviewed)`
      : undefined;
    return {
      id: w.id,
      file: record.file,
      ...(entryLine !== undefined ? { line: entryLine } : {}),
      git: waiverGit,
      ...(sameCommit ? { sameCommitSelfReviewed: true, warning } : {}),
    };
  });
}

// Attaches git provenance and same-commit self-review warnings onto a WaiverRecord and its entries.
export function attachWaiverProvenance(record: WaiverRecord, repo: string, commit: string, tree?: string): EntryProvenance[] {
  const prov = waiverProvenance(repo, commit, record, tree);
  const provRecord = record as ProvenancedWaiverRecord;
  provRecord.provenance = prov;
  const warnings = prov.map((p) => p.warning).filter((w): w is string => Boolean(w));
  if (warnings.length) provRecord.warnings = warnings;
  provRecord.entries.forEach((entry, idx) => {
    if (prov[idx]) entry.provenance = prov[idx];
  });
  return prov;
}

// Computes git author + commit provenance for every entry in .agent-readiness/config.json.
export function configProvenance(repo: string, commit: string, entries: { component: string; kind: string; cmd: string; line?: number }[], tree?: string): EntryProvenance[] {
  const cfgPath = tree ? join(tree, CONFIG_FILE) : join(repo, CONFIG_FILE);
  const cfgText = exists(cfgPath) ? readText(cfgPath) : "";
  return entries.map((e, i) => {
    const line = e.line ?? (cfgText ? findEntryLine(cfgText, e.cmd) : undefined);
    const entryGit = gitLineProvenance(repo, CONFIG_FILE, line, commit);
    return {
      id: `${e.component}:${e.kind}#${i + 1}`,
      file: CONFIG_FILE,
      ...(line !== undefined ? { line } : {}),
      git: entryGit,
    };
  });
}

// Attaches git author + commit provenance onto audit.commandConfig entries when present.
export function attachConfigProvenance(audit: Audit, repo: string, commit: string, tree?: string): EntryProvenance[] {
  if (!audit.commandConfig?.entries.length) return [];
  const prov = configProvenance(repo, commit, audit.commandConfig.entries, tree);
  (audit.commandConfig as Audit["commandConfig"] & { provenance?: EntryProvenance[] }).provenance = prov;
  return prov;
}
