import type { CondId } from "./types.ts";

export const AR01 = "AR-01@0.5";

// The AR-01 prompt each condition answers, as `report.json` cites it: a versioned prompt id, never a
// level. Only report.json carries it; the rendered report doesn't show it. `offline` is the Level 2
// condition that the tests pass with the network cut, and `heldOut` the held-out check on recent
// merged changes, reported only. Levels 3 and 4 from PR outcomes answer no AR-01 prompt.
export const AR01_CITES: Record<CondId | "offline" | "heldOut", string> = {
  "clean.install": `${AR01} Q1`,
  "clean.build": `${AR01} Q1`,
  "clean.test": `${AR01} Q1`,
  "clean.offline": `${AR01} Q3`,
  toolchain: `${AR01} Q1`,
  commands: `${AR01} Q2`,
  lockfile: `${AR01} Q2`,
  offline: `${AR01} Q3`,
  faults: `${AR01} Q3`,
  instructions: `${AR01} Q4`,
  safety: `${AR01} Q5`,
  heldOut: `${AR01} Q6`,
};

export function citeOf(condition: string): string | null {
  return Object.hasOwn(AR01_CITES, condition) ? AR01_CITES[condition as keyof typeof AR01_CITES] : null;
}
