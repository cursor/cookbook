import { addContractCommand } from "./contract.ts";
import { POLICY_FILE, loadPolicy } from "./policy.ts";
import type { CommandKind, ContractCommand, Profile } from "./types.ts";

// A maintainer names the right install, build, lint, type-check or test command for a component
// when the scan picked a wrong one. Read from the audited commit only, as the waivers are, so
// nothing written during an audit can change what it runs. Supports .agent-readiness/policy.json
// with backwards-compatible fallback to .agent-readiness/config.json. A named command replaces
// every command the scan found of that kind for that component; the scan's own are dropped, not run.
export const CONFIG_FILE = ".agent-readiness/config.json";
export const CONFIG_SCHEMA = "agent-readiness/config@1";

export interface ConfigCommand {
  component: string;
  kind: CommandKind;
  cmd: string;
  cwd: string;
  reason: string;
  by: string;
  line: number;
  sourceFile?: string;
}

export interface CommandConfig {
  source?: string;
  digest: string | null;
  entries: ConfigCommand[];
  rejected: { at: string; reason: string }[];
  ignored: string | null;
}

// workingCopy is the repo's own config.json (and optionally policy.json), when present, so an
// uncommitted edit is named and ignored.
export function loadCommandConfig(
  tree: string,
  profile: Profile,
  workingCopy: string | null = null,
  workingPolicy: string | null = null,
): CommandConfig | null {
  const loaded = loadPolicy(tree, profile, { policy: workingPolicy, config: workingCopy });
  if (!loaded) return null;
  return {
    source: loaded.source,
    digest: loaded.digest,
    entries: loaded.commands,
    rejected: loaded.rejected,
    ignored: loaded.ignored,
  };
}

// Replaces the scan's commands with the maintainer's, by component and kind. Returns what it did,
// one line each, for the scan's log.
export function applyCommandConfig(contract: ContractCommand[], config: CommandConfig, profile: Profile): string[] {
  const log: string[] = [];
  const replaced = new Map<string, string[]>();
  for (const e of config.entries) {
    const sourceFile = e.sourceFile ?? CONFIG_FILE;
    const key = `${e.component}\u0000${e.kind}`;
    if (!replaced.has(key)) {
      const gone: string[] = [];
      for (let i = contract.length - 1; i >= 0; i--) {
        const c = contract[i];
        if (c.component === e.component && c.kind === e.kind && !isConfigCommand(c)) {
          log.push(`${sourceFile} replaces ${c.id} (\`${c.command}\`)`);
          gone.unshift(c.command);
          contract.splice(i, 1);
        }
      }
      replaced.set(key, gone);
    }
    try {
      const cmd = addContractCommand(contract, { kind: e.kind, component: e.component, cwd: e.cwd, command: e.cmd, source: `${sourceFile}:${e.line}`, reason: `${e.reason} (reviewed by ${e.by})` }, profile);
      if (replaced.get(key)!.length) cmd.replaces = [...new Set([...replaced.get(key)!, ...(cmd.replaces ?? [])])];
      log.push(`${sourceFile} adds ${cmd.id} (\`${cmd.command}\`), reviewed by ${e.by}`);
    } catch (err) {
      config.rejected.push({ at: `${sourceFile}:${e.line}`, reason: (err as Error).message });
    }
  }
  return log;
}

export function isConfigCommand(c: ContractCommand): boolean {
  return c.source.startsWith(`${CONFIG_FILE}:`) || c.source.startsWith(`${POLICY_FILE}:`);
}
