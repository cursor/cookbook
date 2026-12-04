import { codesOfTool } from "./languages/index.ts";
import type { Audit, CommandKind, ContractCommand, InstructionItem, Profile } from "./types.ts";

// The scan's default time bound (--budget-scan). A 25,000-file monorepo scans in well under it;
// what runs past it is sampled, and the report says so.
export const SCAN_BOUND_MINUTES = 3;

// Set as `blocked` on a command or planted-fault result the replay's time budget cut off.
export const BUDGET_OUT = "the audit's time budget ran out (--budget-total or --budget-component)";
export const CUT_OFF = "not replayed: cut off by the time budget (--budget-total)";

const FAULTS_CUT = /; the time budget cut off \d+ of \d+/;

const n = (x: number) => x.toLocaleString("en-US");

// The reason on a component for a top-level folder the file cap left partly unlisted.
export function capCutReason(cap: number): string {
  return `the scan stopped at its ${n(cap)}-file cap before it listed everything in this folder, so projects in it may be missing`;
}

const list = (xs: string[]) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs[xs.length - 1]}`);

// The folders the file cap cut short, largest share of changes first. The report and the scan's log
// both name these.
export function capCutFolders(audit: Pick<Audit, "profile">): string[] {
  const cap = audit.profile?.scope?.fileCap;
  if (!cap) return [];
  const reason = capCutReason(cap);
  return (audit.profile?.components ?? []).filter((c) => c.notAssessedReason === reason).sort((a, b) => b.changeShare - a.changeShare).map((c) => c.path);
}

// What the audit read only part of on a large repo, in one clause per part, or null when it read
// everything. The coverage line and the scan's log both use it.
export function sampledScope(audit: Pick<Audit, "profile" | "evidence" | "instructions">): string | null {
  const s = audit.profile?.scope;
  const parts: string[] = [];
  if (s?.fileCap) {
    const cut = capCutFolders(audit);
    const named = cut.length > 8 ? [...cut.slice(0, 8), `${cut.length - 8} more`] : cut;
    parts.push(`the scan stopped at ${n(s.fileCap)} files${cut.length ? `, before it listed everything in ${list(named)}, which ${cut.length === 1 ? "isn't" : "aren't"} assessed` : ", so it left out the deepest files of the largest folders"}`);
  }
  if (s && s.secrets.scanned < s.secrets.total) parts.push(`the secret scan read ${n(s.secrets.scanned)} of ${n(s.secrets.total)} files before the scan's ${s.boundMinutes}-minute bound`);
  if (s && s.assetHistory.read < s.assetHistory.total) parts.push(`git history was read for ${n(s.assetHistory.read)} of ${n(s.assetHistory.total)} agent assets`);
  const cut = audit.evidence.filter((e) => e.blocked === BUDGET_OUT);
  const commands = cut.filter((e) => e.condition !== "faults").length;
  const faults = [...new Set(audit.evidence.filter((e) => e.condition === "faults" && (e.blocked === BUDGET_OUT || FAULTS_CUT.test(e.summary))).map((e) => e.component ?? "*"))];
  if (commands) parts.push(`the time budget cut off ${commands} ${commands === 1 ? "command" : "commands"}`);
  if (faults.length) parts.push(`planted faults in ${faults.join(", ")} stopped at the time budget`);
  const instructions = audit.instructions.filter((i) => i.reason === CUT_OFF).length;
  if (instructions) parts.push(`${instructions} documented ${instructions === 1 ? "command wasn't" : "commands weren't"} run before the time budget ran out`);
  return parts.length ? parts.join("; ") : null;
}

// Contract commands needed for a single targeted component (`replay --component <id>`):
// keeps the component's own commands, drops other components' commands, and keeps repo-wide (`*`)
// commands only when the component actually depends on them (`start`, or a kind the component
// doesn't define itself — ignoring fallback installs that only trigger if `*` blocks).
export function componentContract(contract: ContractCommand[], componentId: string): ContractCommand[] {
  const hasOwn = (kind: CommandKind) =>
    contract.some((c) => c.component === componentId && c.kind === kind && (kind !== "install" || !c.fallbackFor));
  return contract.filter((c) => {
    if (c.component === componentId) return true;
    if (c.component !== "*") return false;
    if (c.kind === "start") return true;
    return !hasOwn(c.kind);
  });
}

// Whether a replay needs the repo-wide executor group started.
export function needsRepoWideExecutor(contract: ContractCommand[], componentId?: string): boolean {
  const active = componentId ? componentContract(contract, componentId) : contract;
  return active.some((c) => c.component === "*");
}

function insideFolder(path: string, dir: string): boolean {
  if (dir === ".") return true;
  const clean = path.replace(/^\.\//, "");
  return clean === dir || clean.startsWith(`${dir}/`);
}

function leadingCommandTool(command: string): string {
  const first = command.split(/\s*(?:&&|;|\|\|)\s*/).map((p) => p.trim()).find((p) => p && !/^cd\s/.test(p)) ?? "";
  return first.split(/\s+/).find((w) => !/^[A-Za-z_]\w*=/.test(w)) ?? "";
}

// Instruction items relevant to a single targeted component (`replay --component <id>`),
// excluding instructions owned by other components, explicitly targeting other components' folders,
// or invoking tools for an unrelated language.
export function componentInstructions(items: InstructionItem[], profile: Profile, componentId: string): InstructionItem[] {
  const target = profile.components.find((c) => c.id === componentId);
  if (!target) return items;
  const nested = profile.components.filter((c) => c.path !== ".").sort((a, b) => b.path.length - a.path.length);
  const ownerOf = (p: string) => nested.find((c) => insideFolder(p, c.path)) ?? null;
  const others = nested.filter((c) => c.id !== componentId);

  return items.filter((item) => {
    if (item.cwd && item.cwd !== ".") {
      const cwdOwner = ownerOf(item.cwd);
      if (cwdOwner && cwdOwner.id !== componentId) return false;
    }
    const sourceOwner = ownerOf(item.source);
    if (sourceOwner && sourceOwner.id !== componentId) return false;
    if (target.path !== "." && (insideFolder(item.source, target.path) || (item.cwd && insideFolder(item.cwd, target.path)))) {
      return true;
    }
    if (item.kind === "command") {
      const cdMatch = item.text.match(/(?:^|[\s;&|])cd\s+["']?([^\s"';&|]+)["']?/);
      if (cdMatch) {
        const cdDir = cdMatch[1].replace(/^\.\//, "").replace(/\/+$/, "");
        const cdOwner = ownerOf(cdDir);
        if (cdOwner && cdOwner.id !== componentId) return false;
      }
      for (const other of others) {
        const escPath = other.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const escId = other.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const mentionsOther = new RegExp(`(?:^|\\s)(?:--filter(?:=|\\s+)|-w\\s+|--workspace(?:=|\\s+)|--cwd(?:=|\\s+)|-p\\s+|--package(?:=|\\s+))["']?(?:${escPath}|${escId})["']?(?:\\s|$)`).test(item.text);
        if (mentionsOther) return false;
      }
      if (target.language !== "other") {
        const tool = leadingCommandTool(item.text);
        const codes = codesOfTool(tool);
        if (codes.length > 0 && !codes.includes(target.language)) return false;
      }
    }
    return true;
  });
}

