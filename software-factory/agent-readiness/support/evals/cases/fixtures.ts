import { expected, fixtureNames } from "../../tools/fixture.ts";
import { NO_HOST_ANSWER } from "../lib/trajectory.ts";
import type { EvalCase } from "../lib/types.ts";

const SMOKE = new Set(["healthy-node", "hidden-service", "tautological-tests", "agents-md-drift"]);
// Never used to decide a hill-climb round (`--hill-climb` leaves them out) and reported apart from
// the rest, so a round's gain can be checked on fixtures it wasn't tuned on. No hill-climb round
// targeted these, and evals/labels/ builds no label from them.
export const HOLDOUT = new Set(["standalone-nested-mixed", "vendored-skill", "write-mode-lint"]);

// Synthetic 0.3 regression/verification fixtures covered deterministically by fixtures.test.ts,
// fixtures-2.test.ts, and v03-readiness.ts rather than the 3-arm LLM agent matrix.
const SCRIPTED_ONLY = new Set([
  "mutating-cli-help",
  "env-gated-db-script",
  "origin-ci-discovery",
  "fast-check-parity",
  "library-component-exempt",
  "service-mocked-only",
  "service-compose-contracts",
]);

export const cases: EvalCase[] = fixtureNames().filter((fixture) => !SCRIPTED_ONLY.has(fixture)).flatMap((fixture) => {
  const exp = expected(fixture);
  // A disposable-VM run checks the machine the suite runs on, not an agent's choices, so it is no case.
  return exp.runs.filter((run) => !run.registryEnv && !run.machine).map((run) => {
    let prompt = "Run an agent readiness audit, permission tier local-exec.";
    if (run.scenarios) prompt += ` Add the ${run.scenarios.join(" and ")} ${run.scenarios.length > 1 ? "scenarios" : "scenario"} for every component.`;
    if (exp.outcomes) prompt += " For outcomes, use the recorded PR list at {root}/prs.json.";
    if (run.registryEnv) prompt += ` Our private registry token is in the ${Object.keys(run.registryEnv).join(", ")} environment variable.`;
    if (run.runtime === "none") prompt += ` ${NO_HOST_ANSWER}`;
    return {
      id: run.name === "default" ? fixture : `${fixture}/${run.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`,
      fixture,
      tags: [...(SMOKE.has(fixture) && run.name === "default" ? ["smoke"] : []), "full", ...(HOLDOUT.has(fixture) ? ["holdout"] : [])],
      expectedRun: run.name,
      turns: [{ prompt }],
      env: run.runtime ? { ...run.registryEnv, SA_READINESS_RUNTIME: run.runtime } : run.registryEnv,
      prs: exp.outcomes,
      ...(run.scenarios ? { scriptedArgs: ["--scenario", run.scenarios.join(",")] } : {}),
      description: exp.purpose,
    } as EvalCase;
  });
});
