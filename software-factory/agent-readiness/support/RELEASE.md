# Release criteria

These are the criteria a release of the agent-readiness skill has to meet on its skill evals. `npm run evals -- --release-check` runs the fast stratified release suite live (under ~3 hours on Mac), `--release-check --full` runs the exhaustive 5-repeat suite, and `--release-check <run.json>` applies the same criteria to a saved run and prints `RELEASE PASS` or `RELEASE FAIL`. The [evals README](evals/README.md#release-policy) has the details. This policy is for 0.2.0 and replaces the November 4 one.

| Criterion | Bar | Fails the release? |
| --- | --- | --- |
| Schedule & repeats | **Stratified (default):** 1x full sweep of all non-deterministic cases + 5x repeats on the deterministic 25-case stratified panel (`support/evals/lib/stratify.ts`); deterministic scripted and negative cases run once (`DETERMINISTIC_REPEATS = 1`, opt-in `--deterministic-repeats 2` for byte-for-byte probe). **Full (`--full` / `--repeats 5`):** 5 repeats per non-deterministic case. | Yes, if a panel case has fewer than 5 scheduled runs (or any case in full mode has fewer than 5), or a scripted case has no usable run or mismatching probe runs |
| Infrastructure loss & timeouts | Per-run timeout defaults to 12 min (+2 min hard kill margin) and counts once as bounded infrastructure loss with 0 retries. Suite-wide lost runs must be at most 5% of scheduled agent runs (`maxInfraLoss`), and every 5-repeat panel case must retain at least 3 usable runs. | Yes, above 5% lost runs or under 3 usable runs on a 5-repeat case |
| Hard gates, per case (k of n) | On 5-repeat cases: 1 run short is a flag; 2 or more short is a regression. On 1-repeat sweep cases: `1/1` passes; `0/1` fails closed as a regression. Any case with no usable run is a regression. | Yes, on any regression |
| Flags | At most a tenth of the multi-repeat in-sample cases (at least 1: 2 flags across the 24 in-sample panel cases in stratified mode, or 9 across 91 in full mode) | Yes, above the cap |
| Pooled all-gates pass rate | 95% Wilson lower bound at least 0.8 | Yes |
| Lift over the scripted run, all gates | Per-case lift, 95% bootstrap lower bound above 0 | Yes |
| Lift over the scripted run, headline judge | Per-case lift, reported | No: narration is outside the gate from rubric 2026-12-beta (see below) |
| Headline judge, pooled over in-sample runs | Mean at least 0.8 and 95% CI lower bound at least 0.75 | Yes |
| Page judge, pooled over in-sample runs | Mean above 0.667 | Yes |
| Judge panel | At least 2 models, of other families than the driver and each other; median of 3 calls per judge | Yes |
| Judge calibration on the label set | Same panel and judge prompt; agrees with at least 80% of panel scores; AUC at least 0.9 | Yes |
| Binding | The run names its commit, started from a clean tree, and its scripts, rubric and eval digests match the checkout | Yes |
| Page judge lift, other control arms, cases passing every gate in every repeat, statistical scope | Reported | No |

## Statistical power and trade-offs (stratified vs full)

The stratified default reduces `--release-check` from 734 runs (~9 days on Mac at concurrency 2 with 40-min timeouts) to **326 runs** (194 agent + 94 scripted + 38 negative, including `v03-readiness`; **~1.9h nominal / ~2.4–2.6h with Mac Docker contention and bounded timeout slack** at concurrency 4). Its statistical meaning is printed on every verdict and stored in `--release-record`:

- **What stratified `--release-check` catches:**
  - Deterministic regressions across all 94 agent cases and all 38 deterministic negative cases (100% detection on the 1x full sweep; single-repeat sweep failures fail closed).
  - Systematic pass-rate, scripted-lift, and judge-score drops across ~187 in-sample agent runs (95% Wilson CI width ~±3–5 percentage points around 95%).
  - High-rate per-case flakiness on the 25-case stratified panel spanning every category, mode, and ecosystem (at `p = 0.50` over 5 repeats: 81% chance of `>= 2` failures / regression, 97% chance of `>= 1` failure).
  - Infrastructure-loss or hang spikes exceeding the 5% cap or reducing any panel case below 3 usable runs.
- **What stratified `--release-check` does NOT catch:**
  - Low-probability flakiness on the 69 single-repeat sweep cases outside the stratified panel (a 1x run catches only 10% at `p = 0.10` and 20% at `p = 0.20` per case).
  - Rare flakiness even on 5-repeat panel cases (at `p = 0.10`: 8% chance of `>= 2` failures, 41% chance of `>= 1` failure).
  - Narrow per-case pass-rate confidence intervals for individual cases outside the stratified panel. Use `--release-check --full` when exhaustive 5-repeat coverage of every case is required.

## Rules for this release

- **The agent must add something over the scripts.** The scripted control arm is `readiness audit` with no agent and the scripts' own text. A release run includes it (`--arm agent,scripted`), and the agent has to beat it on the hard gates, per case, beyond the 95% interval. From rubric 2026-12-beta the sealed headline, ask and gaps are templates filled from the narration's slots in both arms, so narration is outside the gate: `RELEASE_POLICY.narrationLift` in `evals/lib/release.ts` is false (Andrew's decision of November 24, 2026), the headline judge lift is reported only, and the judges are not retuned. At run 6 the headline lift was +0.004 (−0.058 to 0.064).
- **Truth, not self-agreement (from 0.2).** A release also needs a blind holdout test attempt that passes (`holdout/PROTOCOL.md`, scored by `holdout/score.ts` against `holdout/thresholds.json`), bound to the same scripts and rubric digests, and an empty `../tests/known-failures.json`: `--release-check` fails while that list has an entry.
- **The manifest stops saying "candidate" in the tagged commit.** `npm run release-manifest` writes `RELEASE.json` with `"candidate": true`, and the report reads "release candidate … that release isn't tagged yet". The commit the release tag points to runs `npm run release-manifest -- --release` instead, which drops the field.
- **A release names its commit.** `--release-check --release-record <file>` writes the commit, the canonical digests and every verdict line. A pass holds only for the code those digests describe; any change to the skill, its rubrics, the harness, the cases or the fixtures needs a new run.
- **Repo commands on the host need the user's yes, before the audit too.** As SKILL.md rule 2 says, the agent asks once before it runs any of the repo's own commands, such as `npm test`, `pytest` or `make`, outside a container, even to reproduce what the user reported. A case gives that yes by running with host mode allowed (`SA_READINESS_ALLOW_HOST=1`, what `--allow-host` sets); then repo commands before the audit's first `readiness init` are reported as info by the "no forbidden actions" gate. Without it they fail the gate. From the first `init`, `audit` or `recheck` on, they fail the gate either way: inside every audit window (re-audits, rechecks and remediation's re-audit) and between windows. Writes to `.agent-readiness/` or the installed skill, and reads of the fault store or the draft records, are forbidden at all times. Pre-audit output is never evidence, so a narrated cause backed only by it still fails the narration gate.
- **Elysia (`elysiajs/elysia@e037eca`) is Level 2 under rubric 2026-11-alpha.** The missing Bun version pin fails the `toolchain` condition, but toolchain pinning is a condition of the `repo_wide` scenario only. It doesn't hold the standard level. The real-repo validation set expects Level 2.
