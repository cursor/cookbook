import type { CondState } from "../../../skill/agent-readiness/scripts/lib/types.ts";

// Every condition state a report may carry. "not_measured" (not yet measured: the audit didn't
// gather what decides the condition, such as Level 3 outcomes) comes from a later rubric than the
// scripts here emit, so the graders accept it before any report carries it.
export type GradedState = CondState | "not_measured";

export const GRADED_STATES: readonly GradedState[] = ["met", "not_met", "unknown", "blocked", "not_measured"];

// Whether a condition in this state counts against the repo. Only "not_met" does: a blocked,
// unknown or not-yet-measured condition is a limit of the audit, never a failure of the repo.
export function failedState(state: GradedState): boolean {
  switch (state) {
    case "not_met":
      return true;
    case "met":
    case "unknown":
    case "blocked":
    case "not_measured":
      return false;
    default: {
      const unhandled: never = state;
      throw new Error(`unknown condition state "${String(unhandled)}"`);
    }
  }
}
