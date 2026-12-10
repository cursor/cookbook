import { NETWORK_ENV } from "./container.ts";
import { SECRET_ENV_NAME } from "./patterns.ts";
import { proxyPasswords, redact } from "./redact.ts";
import type { Rubric } from "./rubric.ts";
import { strengthRank } from "./rubric.ts";
import { INHERITED_SECRET_ENV } from "./run.ts";
import type { Audit, Evidence, Result, Strength } from "./types.ts";
import { fail, nowIso } from "./util.ts";

export interface EvidenceStamp {
  auditId: string;
  commit: string;
}

export type StampedEvidence = Evidence & Partial<EvidenceStamp>;

// Values to redact from command output: the registry variables, the passwords in proxy settings,
// and with --inherit-env every inherited variable whose name looks like a secret.
export function registryValuesOf(audit: Pick<Audit, "environment">): string[] {
  const names = new Set(audit.environment.registryEnv);
  if (audit.environment.inheritEnv) {
    for (const k of Object.keys(process.env)) {
      if (SECRET_ENV_NAME.test(k) || INHERITED_SECRET_ENV.test(k)) names.add(k);
    }
  }
  return [...[...names].map((k) => process.env[k] ?? ""), ...proxyPasswords(process.env, NETWORK_ENV)].filter(Boolean);
}

// What one evidence row is a result for: the same check and condition, for the same component and
// command, run the same way. A replay result and a later diagnostic run on the host stay separate,
// since a replay outranks a host run (score.ts). A row with no command and no condition, such as a
// recorded observation, is a result of its own and has no key.
export function evidenceKey(e: Pick<Evidence, "checkId" | "condition" | "component" | "contractId" | "command" | "cwd" | "where" | "canary">): string | null {
  if (!e.contractId && !e.command && !e.condition) return null;
  const lane = e.where === "container" || e.where === "fresh_copy" || e.where === "disposable_vm" ? "replay" : e.where;
  const canaryKind = e.canary ? `canary:${e.canary.kind ?? "typecheck"}` : "";
  return [e.checkId, e.condition ?? "", e.component ?? "*", e.contractId ?? e.command ?? "", e.contractId ? "" : (e.cwd ?? ""), lane, canaryKind].join("\u0000");
}

// A new result for a key supersedes the one before it, so scoring, counts and the report read only
// the current row and the log folds the earlier one under it. Every text the report can print is
// redacted here, whichever path built it: a diagnosis can quote the line of output that echoed a
// registry token. Every row is stamped with its auditId and commit so recycled or mismatched rows
// are rejected at seal time.
export function addEvidence(audit: Audit, e: Omit<Evidence, "id" | "at" | "supersededBy">): StampedEvidence {
  const values = registryValuesOf(audit);
  const clean = (text: string) => redact(text, values);
  const ev: StampedEvidence = {
    id: `ev-${String(audit.evidence.length + 1).padStart(3, "0")}`,
    at: nowIso(),
    auditId: audit.id,
    commit: audit.repo.commit,
    ...e,
    summary: clean(e.summary),
    ...(e.blocked !== undefined ? { blocked: clean(e.blocked) } : {}),
    ...(e.diagnosis ? { diagnosis: { ...e.diagnosis, detail: clean(e.diagnosis.detail) } } : {}),
    ...(e.attribution ? { attribution: { ...e.attribution, detail: clean(e.attribution.detail) } } : {}),
  };
  const key = evidenceKey(ev);
  const activeContractIds = new Set((audit.contract ?? []).map((c) => c.id));
  const evLane = ev.where === "container" || ev.where === "fresh_copy" || ev.where === "disposable_vm" ? "replay" : ev.where;
  const evCanary = ev.canary ? `canary:${ev.canary.kind ?? "typecheck"}` : "";
  const replacedCommands = new Set(ev.contractId ? (audit.contract?.find((c) => c.id === ev.contractId)?.replaces ?? []) : []);
  if (key) {
    for (const old of audit.evidence) {
      if (old.supersededBy) continue;
      if (evidenceKey(old) === key) {
        old.supersededBy = ev.id;
        continue;
      }
      // When `contract add` replaces an old command, the new command gets a fresh `contractId`
      // while the replaced command is no longer in `audit.contract`. Supersede the retired
      // command's prior evidence for the same check, condition, component, and lane so stale
      // failures don't linger in the report or score after re-replay.
      if (
        ev.contractId &&
        old.contractId &&
        old.contractId !== ev.contractId &&
        !activeContractIds.has(old.contractId) &&
        old.checkId === ev.checkId &&
        (old.condition ?? "") === (ev.condition ?? "") &&
        (old.component ?? "*") === (ev.component ?? "*") &&
        (old.where === "container" || old.where === "fresh_copy" || old.where === "disposable_vm" ? "replay" : old.where) === evLane &&
        (old.canary ? `canary:${old.canary.kind ?? "typecheck"}` : "") === evCanary
      ) {
        old.supersededBy = ev.id;
        continue;
      }
      if (
        replacedCommands.size > 0 &&
        old.condition === "clean.offline" &&
        (old.component ?? "*") === (ev.component ?? "*") &&
        old.command &&
        replacedCommands.has(old.command)
      ) {
        old.supersededBy = ev.id;
      }
    }
  }
  audit.evidence.push(ev);
  return ev;
}

// Verifies that every evidence row belongs to this audit and its audited commit.
export function evidenceStampErrors(audit: Pick<Audit, "id" | "repo" | "evidence">, opts: { requireStamp?: boolean } = {}): string[] {
  const errors: string[] = [];
  for (const row of audit.evidence as StampedEvidence[]) {
    if (row.auditId !== undefined && row.auditId !== audit.id) {
      errors.push(`evidence ${row.id} is stamped for audit ${row.auditId}, not ${audit.id}`);
    }
    if (row.commit !== undefined && row.commit !== audit.repo.commit) {
      errors.push(`evidence ${row.id} is stamped for commit ${row.commit}, not ${audit.repo.commit}`);
    }
    if (opts.requireStamp && (!row.auditId || !row.commit)) {
      errors.push(`evidence ${row.id} is missing its auditId/commit stamp`);
    }
  }
  return errors;
}

export function currentEvidence(audit: Pick<Audit, "evidence">): Evidence[] {
  return audit.evidence.filter((e) => !e.supersededBy);
}

export function recordObservation(
  audit: Audit,
  rubric: Rubric,
  input: { checkId: string; component?: string; result: Result; strength: Strength; summary: string },
): Evidence {
  if (!rubric.checks.some((c) => c.id === input.checkId)) fail(`Unknown check ${input.checkId}`);
  if (strengthRank(rubric, input.strength) > strengthRank(rubric, "static")) {
    fail(`record can't create ${input.strength} evidence. Only \`readiness run\` and \`readiness replay\` create executed or clean-replay evidence.`);
  }
  if (!input.summary.trim()) fail("record needs --summary");
  return addEvidence(audit, { checkId: input.checkId, component: input.component, strength: input.strength, where: "static", result: input.result, summary: input.summary });
}

export function latestFor(audit: Audit, pred: (e: Evidence) => boolean): Evidence | undefined {
  const hits = audit.evidence.filter(pred);
  return hits[hits.length - 1];
}
