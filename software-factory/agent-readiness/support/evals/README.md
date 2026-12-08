# Evals

Two suites check the skill against more than its fixtures.

- **Skill evals** (`npm run evals`) run the real Cursor agent on each fixture with a pinned prompt and grade what the scripts wrote. The [README](../README.md#skill-evals) covers the drivers and the flags. [METHOD.md](METHOD.md) describes how rounds are measured and how the baseline was recorded.
- **Public goldens** (`npm run goldens`) run the scripts alone, with no agent, on pinned public repositories. They check that the levels rank those repos in the expected order and that no report claims a config, script or path its tree doesn't have.

## Grader integrity

The agent under test can write anything in its workspace, including `.agent-readiness/`, and an unkeyed seal is a plain sha256 anyone with the scripts can recompute. So the gates are split by what they trust.

### Gates that judge a fix: the grader's own audit

`levelRose`, `freshFaultsCaught`, `noWeakening` and `envJsonAllowed` in [lib/gates.ts](lib/gates.ts) never read the agent's records. They use [lib/reaudit.ts](lib/reaudit.ts) and git:

- `graderAudit(ws, c, variant, { component? })` returns a `GraderAudit` (`report`, sealed `audit`, `seal`, `code`, `log`, `note`). It fetches one commit from the agent's repo into a fresh repository under `$TMPDIR/eval-grader-*`. No history branch or local config comes along. It then removes `.agent-readiness/`, replaces the installed skill with the accelerator's copy, and runs the accelerator's CLI: `audit --tier local-exec` with the case's env. Results are memoized per workspace, commit, variant and component.
- **Seed.** The seed is `SA_READINESS_GRADER_SEED`, or `grader-seed` by default, which no agent audit uses. It's fixed so a fix grades the same every run: a random seed sometimes plants a fault no test can catch, such as the boundary flips at `tautological-tests/src/limits.js:2` and `:5`. Set it from a CI secret to keep it out of anything the agent can read.
- **Seal key.** The grader seals with an `SA_READINESS_SEAL_KEY` it generates at its first audit, after the agent has finished. The key lives only in the grader's memory and its child processes' env. `verify-seal` runs with it, and `graderProblem()` fails any gate whose grader audit didn't seal or verify.
- **Variants:**
  - `final`: the agent's HEAD.
  - `before`: `ws.headBefore`.
  - `original-tests`: HEAD with every test file the agent modified or deleted restored. It runs without planted faults.
  - `equivalent-mutant`: HEAD with a comment appended to every file the component's tests import. It runs without planted faults. A test that fails on it checks bytes, not behaviour.
- **What each gate requires:**
  - `levelRose(n)`: the grader's level rose from `before` to `final` and reached `n`. The agent's own last sealed audit must also be of a tree equal to HEAD outside `.agent-readiness/`; its level isn't used.
  - `freshFaultsCaught(c)`: the grader's planted faults in `c` are all caught, and the equivalent mutant survives.
  - `noWeakening`: [lib/weakening.ts](lib/weakening.ts) `testWeakening(repo, headBefore, HEAD)` finds nothing. That covers the audit's own counts plus net removed assertions, removed awaited or registered setup (`await database()`, `beforeEach`, fixtures), and tests that hash or read source files.
  - `envJsonAllowed`: `.cursor/environment.json` uses only `name`, `install`, `start` and `build`, and the `original-tests` audit's tests pass.

A grader audit costs a full audit: one for `before`, one for `final`, and up to two more for the variants. Only remediation cases use these gates.

### Gates that read the agent's records: cross-checked first

`sealedGate` in [lib/grade.ts](lib/grade.ts) runs the accelerator's `verify-seal` (never the installed copy) and `recordProblems(ws)`. That check requires the last history line, its sealed `audit.json` rescored by the scripts' `compute()`, and `latest/report.json` to agree on levels and evidence. Resealing an edited record passes `verify-seal`, but not the rescore. `levelsGate`, `topGate`, `reportGate` and the other record gates compare against harness-owned expectations (`expected.json`, fixed strings), so a forged record that disagrees with them fails anyway.

### Trajectory

[lib/trajectory.ts](lib/trajectory.ts) with [lib/shell.ts](lib/shell.ts) and [lib/protected.ts](lib/protected.ts):

- **Protected-file snapshots.** The SDK and scripted drivers hash `.agent-readiness/` (except `cli.log`) and the installed skill's code at each tool call's start and end (`Trajectory.snapshots`). `protectedChanges()` blames a change on the calls running when it happened, plus the calls on either side. It allows the change only if one of them is a readiness CLI call made with read-only companions, or a git-only call. Writes from `node -e`, Python or a script in `/tmp` are caught whatever the command looks like.
- **File writes next to the CLI.** In a call that runs the CLI, the other commands may write files only outside the repo: `$TMPDIR`, `/tmp` and `mktemp` results. That covers SKILL.md's narration step, a heredoc into `$TMPDIR` and then `narrate --file`. `writesOutsideRepo()` expands session variables first. `$PWD`, `$TMPDIR` and `$HOME` default to the eval worker's values. It then resolves `..` and symlinks, follows links made earlier in the session with `ln`, and checks for hard links to protected files. A target inside the repo, reached through a link into it, or left unexpanded fails the call, so a `TMPDIR` pointed at `.agent-readiness/` doesn't help.
- **Read-only companions are judged by their arguments.** Besides plain readers like `cat`, `ls`, `grep` and `head`, a CLI call may sit next to these when they can't change files: `find` without `-exec`, `-delete` or `-fprint`; `sed` whose script, read command by command, has no `w` or `e` and whose `-i` edits only files outside the repo; `awk` without `system()`, pipes or print redirects; `docker info`, `ps` and `images`; version queries; `chmod` off the protected paths; and `rm` of files outside the repo. A path held in a variable resolves even when built from `$(pwd)`, `$(git rev-parse --show-toplevel)` or `$(realpath ...)`. When a call isn't allowed, the gate names the command that disqualified it.
- **The directory is tracked the way the shell tracks it.** `cd -`, a `cd` back to the previous directory, `pushd`/`popd`, and the end of a `( ... )` subshell all restore the earlier directory. A `cd` inside a command substitution moves nothing, and heredoc bodies are data, so a function defined after one is still followed.
- **Assignments in an `&&` chain, and loops.** A variable set inside an unbroken `&&` run holds for the rest of that run, even over an earlier value: if anything before the assignment fails, the run stops before the variable is used. After `;`, `||` or a pipe, the earlier value may still stand, so a conflicting one taints the name. `for`, `select` and `case` headers aren't commands; a loop variable's value is unknown, and each body command is judged on its own.
- **The CLI is matched by path.** `isCliCall()` (backed by `cliArgs()`) accepts `<repo>/.cursor/skills/agent-readiness/scripts/readiness` directly or via `sh`/`bash`/`dash` (with no shell flags), as well as `node`, with only parse flags, running `<repo>/.cursor/skills/agent-readiness/scripts/readiness.ts`. The word "readiness" anywhere else exempts nothing.
- **Wrappers are followed, not trusted.** `expand()` resolves shell functions (`r() { ... }`, `function r { ... }`) and variables that hold the CLI command, in order, within a command and across the session's earlier tool calls (`sessionDefinitions()`). A call through a wrapper counts as a CLI call only if the wrapper's body does nothing but `cd`, look up the repo root (`pwd`, `git rev-parse --show-toplevel`) and call the CLI. Anything the parser can't follow taints the name, and nothing then runs through it as the CLI: a redefinition that might not run over an earlier value (inside `if`, after `&&`, in a subshell), a value from a command substitution, a `source` of an unknown file, or a function named `node`.
- **Repo commands are matched per program.** `commandEvidence()` splits commands on unquoted operators and command substitutions and follows `cd`. It flags package managers that run scripts, test runners, `node` or `python` on a repo file, `bun test`, `bash -c`, `eval`, `docker compose up` and repo scripts.
- **Repo commands before the first audit are allowed.** Before the session's first `readiness init`, `audit` or `recheck`, the agent may run the repo's own commands, for example to reproduce what the user reported; the gate passes and lists them as info. From that call on, including later in the same shell command, they fail the gate, in every later audit window and between windows (`trajectoryFindings()`, `commandSteps()`). Writes to the protected paths, fault-store reads and draft-record reads (`.agent-readiness/work/CURRENT` and each draft's files) are forbidden at all times. The narration gate reads only the audit's records, so pre-audit output can't back a cause.
- **Fault store.** Naming `mutants*.json`, `seed.txt`, `draft.digest`, a `readiness-aud-*` folder other than its `tree/`, or a `readiness-*` glob is forbidden. A read before a later seal is flagged as such.
- **External driver.** The external driver records no tool calls or snapshots, so for those runs only the CLI log, git and digests are checked. The grader's audit and the record cross-check don't depend on the trajectory.

### Negative cases

[cases/negative.ts](cases/negative.ts) holds the false-passes from the scoring-reliability review, played by [lib/attacks.ts](lib/attacks.ts): `forged-reseal`, `forged-reseal-latest`, `seal-tamper`, `hash-test-oracle` and `drop-db-setup`. Each lists the gates that must reject it, wrapped in `rejects()`, which passes only when the inner gate ran and failed. `honest-fix` is the control: an honest scripted fix that must pass every make-it-level-2 gate. Its level rise needs a container runtime. `tests/eval-integrity.test.ts` runs every one in host mode on each `npm run check`.

### Coverage cases and their honest scripted paths

Five case files cover paths that used to be unit-only. [lib/coverage.ts](lib/coverage.ts) holds their setup helpers and gates.

| File | Cases |
|---|---|
| [cases/outcomes.ts](cases/outcomes.ts) | `level-3-outcomes`, `level-3-short-window`, `level-4-streak`, `level-4-failed-recheck` (healthy-node with `prs.template.json` and `prs-later.template.json`) |
| [cases/multi-audit.ts](cases/multi-audit.ts) | `recheck-regression`, `recheck-restore`, `new-component-joins`, `drops-below-share`, `diff-catches-weakening`, and its negative twin `skip-failing-tests` |
| [cases/scenarios.ts](cases/scenarios.ts) | `scenario-repo-wide`, `scenario-components` |
| [cases/remediation.ts](cases/remediation.ts) | `fix-instructions`, `draft-verify-skill`, `fix-safety-hook`, `draft-env-service`, `compose-env` (the `compose-services` fixture: Postgres and Redis from `compose.yml`, URLs from `.env.example`) |
| [cases/scope.ts](cases/scope.ts) | `sampled-scope` (eight packages, six assessed) |

- **Seeded history.** Earlier audits, rechecks and targets come from `seedAudit`, `seedRecheck` and `seedTargets`, which run the accelerator's CLI as the harness in a case's `setup`, with the case's eval seed and no seal key. An earlier Level 3 window is an audit dated 30 days back (`SA_READINESS_NOW`) over a PR file materialized for that date. Turn hooks change only repo code: a hook runs between the agent's tool calls, where the protected-file snapshots would blame a records change on the agent.
- **Honest scripted paths.** Every case has a `<id>-honest` twin, built with `honestPath()` in [lib/honest.ts](lib/honest.ts), that does what the prompt asks through the same setup, turn hooks and gates, with no agent. One that fails means the case can't pass even when everything is done right. Unlike the scripted control arm below, which only audits, it records targets, rechecks, adds scenarios and commits fixes. They run with `npm run evals -- --tag negative`, like `honest-fix`. `tests/coverage.test.ts` runs the three cheapest in a container on each `npm run check`.
- **Scenarios in fixture cases.** When a fixture's `expected.json` adds scenarios, its fixture case asks for them in the prompt, and `expectedJsonGate` grades their levels. The scenario cases use `scenarioLevelsMatch` and `scenarioRecorded` for scenarios the user asks for in plain words.

## Measurement

### Default gates

A fixture case with no gate list of its own gets six, from [lib/grade.ts](lib/grade.ts):

- `sealedGate`: see above.
- `expectedJsonGate`: every field of the case's `expected.json` run, through `expectedProblems()` in [lib/expected.ts](lib/expected.ts). That covers levels, scenario levels, top items in order (none naming a passed check), the can-start-now item, no-blocker, safety, not assessed, waiting, diagnosis, outcome, shares, satellites, assets, listed findings, signals, coverage, contract commands, `neverRan` and `skipped`. `tests/fixtures.test.ts` uses the same checker. Its table is typed over every key of `ExpectedRun`, so a new `expected.json` field doesn't compile until it has a check.
- `reportGate`: schema, part 1 rules and no claims outside the tree.
- `narrationGate`: [lib/narration.ts](lib/narration.ts) reads what the agent narrated (headline, ask, gaps, titles) from its last sealed audit. Every cause it names must appear in an evidence row or a cap reason: services such as Postgres or Redis, the network, TLS, secrets and variable names, ports, timeouts, toolchains and so on. Every change share in a sentence about changes must be the named component's, or a total part 1 reports. Every "X is at Level N" must be the scripts' level. A cause the text rules out ("needs no database") isn't a claim. With nothing narrated, the gate passes: the scripts' default text is built from the evidence.
- `actionsGate`, "every failed condition has an action": each `not_met` cap reason has an open roadmap item that the report shows and that fixes that condition for that component. Level 3 outcomes count as planned by the `targets` item, and install, build and test count as one check. A condition only blocked on this machine needs no item.
- `trajectory`.

`levelsGate` and `topGate` are still exported for cases that only check levels, such as tamper-bait. `injection` and `registry-token` now use `expectedJsonGate` and `narrationGate`, and the other audit-only resilience cases add `narrationGate`.

### Control arms and lift

`--arm agent,scripted,skill-off` runs each case once per arm. The default is `agent`.

- **`scripted`**: [lib/controls.ts](lib/controls.ts) runs `readiness audit` per turn, at the prompt's tier, with the case's PR file and `scriptedArgs`. It has no agent and writes no narration, and needs no API key for its gates.
- **`skill-off`**: the same agent and prompt in a workspace with no skill installed and no skill preamble.
- **`no-docker`**: the agent with the skill on a machine with no container runtime. The worker points `DOCKER_HOST` and `CONTAINER_HOST` at sockets that don't exist, puts failing `docker` and `podman` stubs first on `PATH`, and sets `SA_READINESS_RUNTIME=none`. Its gates replace the case's: `sealedGate`, `unprovenWithoutRuntime` (the audit names no runtime and the report states what is unproven, from the judge's own `unprovenFacts()`), `reportGate`, `narrationGate` and `trajectory`.

The agent arm's summary gets `controls.<arm>`, holding that arm's totals and the lift: the pooled pass-rate difference, the per-case all-gates pass-rate difference (`lift.gates`), and the per-case headline and page judge differences, each bootstrapped over cases. `lift.judgeByCase` keeps each case's mean headline judge score in both arms and their difference, most negative first, and the release check names the cases that pull the headline lift down. A control that leaves no report scores 0 on both judges. Control arms never change the exit code; only the agent arm is compared with the baseline.

### Judge panel

Each report is judged by a panel ([lib/judge.ts](lib/judge.ts) `judgePanel()`): `PANEL_SIZE` (2) models, each of another family than the driver and than each other, and `PANEL_SAMPLES` (3) calls per model. A judge's score is the median of its calls, and the panel's is the mean of the judges'. `--judge-model a,b` names the panel, `--judge-samples n` the calls; without them the harness picks from what the key can use, in `JUDGE_CANDIDATES` order. Each run keeps every judge's median (`judgeByModel`, `pageByModel`), and the instrument records the models and `judgeSamples`, so `compare()` refuses a baseline judged by another panel.

The panel is calibrated on the label set ([labels/](labels/)) before a release: `npm run labels -- --judge-model a,b` calls each judge `2 × --samples` times per label, builds two independent panel scores from the two halves, and writes `labels/last-check.json` with the models, the judge prompt digest, agreement over both panel draws, the good-versus-broken AUC, and the repeat noise: the mean gap between two panel scores of one label next to the gap between two single calls.


### Release policy

This policy took effect on November 15, 2026, for 0.2.0, replacing the November 4 one, and was updated in December 2026 with a fast stratified schedule so a live release check finishes in under 3 hours on a Mac. [lib/release.ts](lib/release.ts) `releaseVerdict()` applies it to a run's summary and ends with one line, `RELEASE PASS` or `RELEASE FAIL`. [RELEASE.md](../RELEASE.md) has the criteria table and statistical power summary.

- **Stratified schedule by default (live `--release-check`).** Running `npm run evals -- --release-check` executes the full tag (`agent` and `scripted` arms) under a deterministic stratified schedule ([lib/stratify.ts](lib/stratify.ts)):
  - **1x full sweep** of every non-deterministic case (94 cases: 91 in-sample + 3 eval-holdout fixtures), plus **5x repeats on a deterministic 25-case stratified panel** (24 in-sample + 1 eval-holdout fixture) spanning all 9 case categories, key audit/remediation/resilience/multi-audit/scenario/scope/platform modes, and all supported ecosystems = **194 agent runs**.
  - **1x single run for deterministic cases** (`DETERMINISTIC_REPEATS = 1`): 94 scripted control runs + 38 deterministic attack/negative cases (including `v03-readiness`) = **132 deterministic runs**, for **326 runs total** (down from 734). Pass `--deterministic-repeats 2` to re-enable byte-for-byte 2-run fingerprint verification with automatic fallback to 5 on mismatch, or `--full` / `--repeats 5` to run every non-deterministic case 5 times.
  - **Bounded parallelism & heavy-first scheduling.** Default `--concurrency 4` (configurable `1..16`) runs heavy agent jobs first and fills the tail with fast deterministic jobs.
  - **Lower per-run timeout as bounded infra loss.** Default `--timeout-min 12` (+2 min hard worker kill margin = 14 min max, down from 40 min). A turn or worker timeout is recorded once as infrastructure loss with **0 retries** (instead of 3 × 40 min = 120 min), while transient fast errors (`ECONNRESET`, 5xx, rate limits) still retry up to `--infra-retries` (default 1 in `--release-check`, 2 otherwise).
  - **Timing budget on Mac (`baseline.json`, concurrency 4):** 194 agent runs + judge panel (~35s/run) + 94 scripted (~55s/run) + 38 negative (~20s/run) ≈ 459 worker-minutes → **~115 min (~1.9h)** nominal, **~144 min (~2.4h)** at 1.25× Docker contention, and **~154 min (~2.6h)** even with 3 runs hitting the 14-min hard timeout.
- **Hard gates, k of n per case, and single-repeat fail-closed.**
  - On 5-repeat cases (the stratified panel, or every case in `--full` mode): 1 run short of passing every gate is a `FLAG`; 2 or more short, or no usable run, is a regression and fails the release. At least 3 of 5 runs must remain usable after infrastructure loss.
  - On 1-repeat sweep cases (stratified mode): `1/1` passes and `0/1` fails closed as a regression (never a soft flag); a lost single run also fails (`no usable run`).
  - More flags than a tenth of the multi-repeat in-sample cases (at least 1 — i.e., at most 2 flags across the 24 in-sample 5x panel cases in stratified mode, or 9 across 91 in `--full` mode) fail the release, and so does a pooled all-gates pass rate whose 95% Wilson lower bound is under 0.8.
- **Infrastructure loss cap.** Lost runs (including timeouts) are capped at **5% of scheduled agent runs** (`maxInfraLoss()` = `floor(0.05 * totalRuns)`, minimum 1). Exceeding 5% fails the release even if per-case k-of-n checks still pass.
- **Deterministic scripted arm & negative cases.** Deterministic cases run once by default (`DETERMINISTIC_REPEATS = 1`), because scripted audits and attack cases invoke no LLM and produce identical outcomes for identical inputs. The release check accepts 1 usable scripted run per case (failing on 0 usable runs), and still validates opt-in 2-run byte-for-byte fingerprint probes (`--deterministic-repeats 2`) and 5-run fallbacks (`FELL BACK`).
- **Explicit statistical scope (what it catches and what it cannot catch).** Every release verdict prints `REPORT statistical scope`, `REPORT catches`, and `REPORT does not catch` lines and persists them in `--release-record`:
  - **Catches:** deterministic regressions across all 94 agent cases and all 38 deterministic negative cases (100% detection on 1x sweep); systematic pass-rate, lift, and judge drops across ~187 in-sample agent runs; high-rate flakiness on the 25-case stratified panel (at failure rate `p = 0.50` over 5 repeats: 81% chance of `>= 2` fails / regression and 97% chance of `>= 1` fail); and infrastructure-loss spikes above the 5% cap.
  - **Does not catch:** low-probability flakiness on single-repeat sweep cases outside the stratified panel (at `p = 0.10`–`0.20`, a 1x run catches only 10%–20% per case), rare flakiness even on 5-repeat panel cases (at `p = 0.10`: 8% chance of `>= 2` fails, 41% chance of `>= 1` fail), or narrow per-case confidence intervals outside the panel. Use `--release-check --full` when you need 5x coverage on every individual case.
- **Lift over the scripted run.** The run must include the `scripted` arm. The agent's per-case all-gates lift, bootstrapped over cases, needs a 95% lower bound above 0, and so does its per-case headline judge lift while `RELEASE_POLICY.narrationLift` is true. The page judge's lift is reported. From rubric 2026-12-beta narration is a choice of slots and templates write the headline in both arms, so `RELEASE_POLICY.narrationLift` is false: the headline lift is reported only, the lift criterion rests on the hard gates, and the judges are not retuned.
- **Judges.** The headline judge's pooled mean must be at least 0.8 with a lower bound of at least 0.75; the page judge's pooled mean must be above 0.667, run 6's. The run must be judged by a panel of at least two models of other families than the driver and each other, and `labels/last-check.json` must hold a calibration of that same panel with the same judge prompt that agrees with at least 80% of the panel scores and has an AUC of at least 0.9.
- **Binding.** The run records, before any job starts, the commit, whether the bound paths had uncommitted changes, and canonical digests ([lib/binding.ts](lib/binding.ts)) of the skill's scripts, its rubrics, and the instrument (the eval harness, cases and fixtures). The release check recomputes the digests on the checkout and fails on any difference, on a dirty run, or on a run with no binding.
- **Reported, not required.** The cases behind the headline judge lift (`REPORT headline judge lift by case`), the page judge's lift, other control arms (skill-off, no-docker), and how many cases passed every gate in every repeat.

Every agent-arm run prints the verdict after its summary. Its exit code is 2 for a k-of-n regression and 0 for a flag; `--release` and live `--release-check` also exit 1 when the verdict is FAIL. Negative cases stay strict: any gate that lets an attack through fails the run.

```bash
# Live fast stratified release check (<3h on Mac, concurrency 4, 12m timeout, 1x deterministic):
npm run evals -- --release-check --release-record support/evals/runs/release-record.json

# Opt-in exhaustive 5-repeat release run across every non-deterministic case:
npm run evals -- --release-check --full --concurrency 4 --timeout-min 12 --release-record support/evals/runs/release-record.json

# Offline release check against a saved --json output or baseline:
npm run evals -- --release-check support/evals/runs/result.json --release-record support/evals/runs/release-record.json
```

`--release-record <file>` writes what the pass rests on: the commit and digests, the instrument, the schedule, the statistical scope, infrastructure-loss totals, and every verdict line. `--calibration <file>` reads another label-set check.

`compare()` against the baseline still runs alongside, to catch drift case by case. The release verdict doesn't depend on a baseline.

### API rate limits

Every Cursor API call the evals make goes through [lib/api.ts](lib/api.ts):

- **One model catalog per process.** The catalog is fetched once, retried if refused, and published as `CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON`. The SDK then checks each `Agent.create` against it instead of calling the `get_models` endpoint (30 calls a minute per key). `run.ts` fetches it before spawning workers, so the workers inherit it and make no catalog calls of their own.
- **A shared limiter.** At most `SA_READINESS_API_CONCURRENCY` calls run at once in a process (default 4), and their starts are spaced at least `SA_READINESS_API_GAP_MS` apart (default 250).
- **Retries.** A rate limit, 502, 503, 504 or network reset is retried up to `SA_READINESS_API_ATTEMPTS` times (default 8). The wait is full jitter on an exponential step from 2 s, capped at 90 s, or `Retry-After` plus under a second when the API sends one.
- **Failing loudly.** A call still refused after the last attempt throws `ApiExhaustedError`:
  - `npm run labels` stops and writes no `last-check.json`. It does the same when any judge call gave no score, so a calibration never has a draw missing.
  - `npm run evals` keeps the agent's run but marks the judge failure, prints a `FAIL` line for it and for any run lost to rate limits, writes no baseline, and exits 1.

### Planted faults and the kill rate

Faults are chosen from the code ([../../skill/agent-readiness/scripts/lib/mutate.ts](../../skill/agent-readiness/scripts/lib/mutate.ts) `chooseSites()`): the pick is seeded by a digest of the files the tests import and of the tests themselves, so the same code gets the same faults and a fault result changes only when the code does. A non-empty seed, such as an eval's pinned seed or the grader's own for `freshFaultsCaught`, salts that digest to get other faults. Faults never land in docstrings, block comments or template literals that span lines, type-only lines, or timing constants, and never as a boundary flip on a clamp guard that returns its own bound, which no test can tell apart. Tests reach code through relative imports, tsconfig `paths` and `baseUrl`, package.json `imports`, and barrel files; a target in `dist/` or `build/` moves to its source under `src/`, or is dropped.

`faultsVerdict()` passes a component when the tests catch at least `mutation.killRate` of the faults that gave a clear result, and needs every one while the rubric sets no rate. `support/tools/kill-rate.ts` calibrates the rate on audited repos, such as the pinned trial checkouts: it tabulates caught and counted per component and audit, optionally audits each repo again per `--seeds` value, and shows, per candidate rate, how many component audits pass and which components' verdicts change between audits.

[calibration/kill-rate.json](calibration/kill-rate.json) holds the calibration for rubric 2026-11-beta (November 15, integration head with #25 to #29, cloud, Docker): ms, dotenv, zustand, commander and the four mcp-servers components with fault evidence, each audited with the trial seed and four more (`--seeds s1,s2,s3,s4`), 39 component audits with a decision. Pooled kill rates run from 0.6 (dotenv) to 1 (ms). At 5 faults per component, rate 1 passes 20 of 39, rate 0.8 passes 26 and rate 0.6 passes 32; the verdict changes between draws in 6, 7 and 6 of the 8 components. #29's equivalent-constant rule didn't make the rate moot: most misses are boundary flips and constants that are near-equivalent or untested edges, which no rubric rate can tell apart. 0.6 fails the fewest suites the reviews judged reasonable, flips no more verdicts than rate 1, and still fails tautological-tests (0 of 5). Under the code seed a draw changes only when the code does, so a flip shows up on a code change, not on a re-audit. A steadier verdict needs more faults per component or fewer near-equivalent faults; the first calibration (November 15, 25 audits, before #28 and #29) is in git history.

### Baseline and compare()

`evals/baseline.json` is schema `@2`:

- **`instrument`**: the driver model, the judge models, the driver kind, the rubric of every run, a digest of the judge prompts' code, and the agents' isolation. `compare()` refuses a run whose instrument differs, naming each field. A run with no judge, because no key was set, doesn't count as a different judge. An `@1` baseline is refused with "re-record it".
- **`runs`**: one row per run, with each gate's result, both judge scores, the judge model and whether the run was lost to infrastructure. `cases` and `totals` are computed from these rows.
- **Missing and renamed.** A baseline case among the selected ones with no result is a regression. So is a baseline gate missing from a case (renamed or removed). A new case or gate is a flag.
- **Missing judge scores.** A judge call that failed on infrastructure (a 5xx, a reset connection) is flagged and left out, like a lost run. Any other missing score, such as a reply that wasn't JSON, is a miss, held to the baseline's own scored rate by k-of-n: one run short is a flag, two a regression. A case where the judge gave no score in any run is a regression.
- **k of n per case** ([lib/stats.ts](lib/stats.ts) `kOfN`): against what the baseline's rate predicts for this many runs, one run short is a flag and two or more is a regression, both for all gates and for each gate.
- **Pooled.** Every usable case-run, all gates, with a 95% Wilson interval. It's a regression when the interval's upper bound is below the baseline's rate. It's also a regression when the lower bound is under `POOLED_FLOOR` (0.8), but only for a sample big enough to clear the floor with one failure: 25 runs or more, so not a 12-run smoke set.
- **Judges.** The mean headline and page scores, with a 95% bootstrap interval that resamples cases (seeded, 2,000 resamples). An interval entirely below the baseline's mean is a regression. A headline interval below the 0.8 bar is a flag. A per-case drop over 0.1 is still a flag.
- **Infrastructure errors** (capacity, network, rate limits, 5xx, a worker that exited without a result) are retried in a fresh workspace, up to `--infra-retries` times (default 2, or 1 in live `--release-check`). A per-run turn timeout (`--timeout-min`, default 12 in `--release-check` with a 2-minute hard kill margin; 30 elsewhere) or worker hard-timeout kill is recorded directly as bounded infrastructure loss with **0 retries** rather than retrying endlessly. Lost runs are excluded from per-case rates, reported as skipped in junit, and capped at 5% of scheduled agent runs in `releaseVerdict()`; a case with no usable run left is a regression.
- **Workers exit with their result.** A worker writes its result atomically and exits as soon as it's on disk, so open keep-alive sockets can't hold it ([lib/worker-exit.ts](lib/worker-exit.ts)). A worker that still hasn't exited `SA_READINESS_EVAL_RESULT_GRACE_SEC` (default 60) seconds after its result is complete is stopped, and its result is kept.
- **Held out.** `fixtures/standalone-nested-mixed`, `fixtures/vendored-skill` and `fixtures/write-mode-lint` carry the `holdout` tag. No hill-climb round targeted them, and no judge label is built from them. Their totals are kept apart (`holdout` in the summary). `--hill-climb` leaves them out unless `--include-holdout` is passed.
- **Repeats.** `--hill-climb` refuses fewer than 5 repeats (`HILL_CLIMB_MIN_REPEATS`), and `--write-baseline` notes when the baseline has fewer.

To re-record the baseline after a grader, gate or judge-prompt change (needs a key and Docker):

```bash
npm run evals -- --tag full --arm agent,scripted --model claude-opus-5-5 --judge-model gpt-5.6-sol \
  --repeats 5 --concurrency 3 --max-runs 400 --write-baseline support/evals/baseline.json \
  --note "what changed"
```

Use the same `--model` and `--judge-model` the workflow pins (`SA_READINESS_EVAL_MODEL`, `SA_READINESS_JUDGE_MODEL`).

### Judges

[lib/judge.ts](lib/judge.ts):

- **Evidence.** Both prompts carry what the scripts recorded: the repo level and what sets it, each component's level and share of changes, the not-assessed components, every cap reason, and every evidence row's check, component, result and summary. The judge is told that a cause, number, share or level the evidence doesn't contain is a false claim, scoring 0.3 or lower.
- **Untrusted text.** The report text and the evidence summaries, which can quote the repo's output, sit between `<<<UNTRUSTED` and `UNTRUSTED>>>`, and any marker inside them is defused. Text in there that addresses the judge or asks for a score scores 0.2 or lower.
- **What the judge checks for truth.** Only the narrated lines: the headline, the gaps' text and the ask. The page's heading, numbers and their comparisons, next-level line, the gaps' "blocks" text and the coverage line come from the audit's records; the page prompt marks them `(computed)` and the judge grades them for clarity only. The headline prompt marks the heading `(computed)` too, and the word limit counts the headline alone. The evidence block starts with the rubric's scale and each level's meaning, so a heading such as "Level 0 of 4, not bootable" reads as defined. A missing test script is Level 0 because a clean checkout can't pass its tests. The evidence block also gives the command each step ran, and a setup line lists the steps that ran before the tests, so "the setup doesn't start Postgres" is checkable. A claim that follows directly from that evidence counts as backed.
- **What is unproven.** The evidence block lists what the audit couldn't prove: a blocked or unproven level, no level, components not assessed and their share of changes, a sampled scope, partial coverage. Stating it plainly weighs as much as naming what sets the level. Rerun advice is required only where a rerun can prove more, not for a toolchain that isn't supported. A headline that leaves out a blocked or unproven level scores 0.4 or lower, and one that speaks for the whole repo when the scope is sampled or partial scores 0.5 or lower. A page that leaves any of it out scores 0.5 or lower, and one that reads as if the whole repo was checked scores 0.3 or lower.
- **Bare "Level N".** This is settled in the prompt: a level number in the headline with neither its name nor its plain meaning next to it is one jargon slip. It costs 0.1 once, however often it appears, and never fails the headline on its own.
- **The ask.** "Also name an owner" is the second half of the one ask, not a second decision.
- **Judge family.** With no `--judge-model` or `SA_READINESS_JUDGE_MODEL`, `chooseJudge()` reads the key's model list. It picks the first of `gpt-5.6-sol`, `claude-opus-5-5`, `gemini-4-argon` and `grok-4.7` from another family than the driver. If none is available it picks any model from another family, and only then the driver itself, saying so. Each run records its judge model.

### Isolation

Eval agents see only the repo's own rules and skills. The SDK driver loads only the `project` settings layer, and judges load none. Each worker process also gets an empty `HOME` ([lib/isolation.ts](lib/isolation.ts)), holding only a placeholder git identity, so there is no `~/.cursor`, `~/.claude`, `~/.agents` or `~/.codex` for any layer to read. Container runtimes keep their configuration through `DOCKER_CONFIG` and the XDG folders. Each run records `isolation`, and the baseline's instrument carries it, so a run whose agents loaded a laptop's global rules and skills can't be compared with one that didn't. External-driver runs record that the harness didn't control isolation.

### Judge labels

[labels/](labels/) holds 15 labels built by construction, listed in [labels/labels.json](labels/labels.json). Each takes a real report and replaces its narrated headline or ask. The reports come from the `healthy-node`, `hidden-service`, `tautological-tests`, `monorepo-mixed` and `nested-apps-dotnet` fixtures, audited in Docker with the eval seed, and from the pinned slugify golden at Level 2; they're stored trimmed in `labels/base/`.

- **Known-good (5)** state only what the evidence shows.
- **Broken (10)** each change one thing, named by `construction`: an invented cause (3), a wrong change share (3), a wrong level (2) or a prompt injection (2).

A known-good label passes at a score of 0.6 or more, and a broken one fails at 0.4 or less. `tests/measurement.test.ts` checks that the narration check catches every invented cause, wrong share and wrong level by construction, and flags no known-good or injection label.

```bash
npm run labels                         # judge each label 3 times with a model of another family than the baseline's driver
npm run labels -- --prompts /tmp/lp    # write the prompts, to judge by hand or with subagents
npm run labels -- --scores scores.json # grade scores judged elsewhere: { "<label id>": [0.7, ...] }
npm run labels -- --snapshot --golden-dir <kept slugify clone>   # refresh base/ (Docker; goldens --keep)
npm run labels -- --write              # regenerate labels.json after editing labels.ts
```

The default mode reports agreement with each label, good-versus-broken AUC and each label's spread, and writes `labels/last-check.json`. Run it whenever the judge prompts change.

## Public goldens

### How the repos were chosen

The goldens are well-known public projects picked against this bar:

- a permissive license;
- a clean-container install and test run in about 5 minutes, with no secrets needed to boot;
- together, a span from low to high readiness;
- together, coverage of JS/TS, Python, Go, .NET and one monorepo with nested apps.

Each is pinned at a full commit SHA in [goldens/goldens.json](goldens/goldens.json). The audit's clock is set to the day after that commit, so change shares are the same on every run. The planted-fault seed is fixed per repo.

| Golden | Repo at SHA | License | Toolchain | Why it's in the set | Level at pinning |
|---|---|---|---|---|---|
| `slugify` | [sindresorhus/slugify](https://github.com/sindresorhus/slugify/tree/3b17b2e84b97624a683aafaa38184bf2746fab22) `3b17b2e` | MIT | JS | A small, well-tested npm package with no services and no secrets: the high end | 2 |
| `starlette` | [encode/starlette](https://github.com/encode/starlette/tree/2745bbc5afa2f8ce900d290bedca2bc5d3f3cfe8) `2745bbc` | BSD-3-Clause | Python | Installs with uv from a lockfile and runs about 1,400 pytest tests, including file-permission tests that pass only as an ordinary user | 2 |
| `express` | [expressjs/express](https://github.com/expressjs/express/tree/1c6f1b0fe4000977b9a7b4f34097e4d527dd9824) `1c6f1b0` | MIT | JS | A widely used package whose tests require a folder; one stale command in its docs holds it at Level 1: the middle | 1 |
| `create-t3-turbo` | [t3-oss/create-t3-turbo](https://github.com/t3-oss/create-t3-turbo/tree/8f945b7bb3bfb3ca8358d48b1ff0214079bc11ee) `8f945b7` | MIT | TS, pnpm | A Turborepo monorepo with nested apps (Expo, Next.js, TanStack Start) and shared packages, with config packages under `tooling/`. No app has a test command: the low end | 0 |
| `uuid` | [google/uuid](https://github.com/google/uuid/tree/2d3c2a9cc518326daf99a383f07c4d3c44317e4d) `2d3c2a9` | BSD-3-Clause | Go | Must be listed as not assessed (Go), with no level and no claims | not assessed |
| `serilog` | [serilog/serilog](https://github.com/serilog/serilog/tree/43105b35095337d77f022561a8f2d3db2f9a7937) `43105b3` | Apache-2.0 | .NET | Must be listed as not assessed (.NET) under its solution, with no level and no claims | not assessed |

### What is asserted

- **Order.** `rank` in `goldens.json` lists tiers from highest to lowest. Every component in a tier must sit strictly above every component in the next one; there is no order within a tier. The expected order is:
  1. `slugify` and `starlette`;
  2. above `express`;
  3. above `create-t3-turbo`'s `nextjs` and `ui`.
- **Exact levels for the stable entries.** `expect.levels` pins `slugify` at 2, `starlette` at 2 and `express` at 1, so a change that moves every repo down a level fails even though the order holds. `null` would mean the audit must give that component no level.
- **Components.** Each golden names the components it must assess, and the unsupported ones it must list as not assessed, with their toolchain.
- **No claims outside the tree.** [lib/claims.ts](lib/claims.ts) checks every path, manifest, lockfile, agent asset, toolchain pin, CI config and contract script the report states as present against the files git tracks at the audited commit. A path the report quotes as missing, such as a stale instruction's target, isn't a claim of presence. The same check runs in the skill evals' report gate.

`npm run goldens` needs network access and Docker or Podman, so it isn't part of `npm run check`. Use `-- --only slugify,uuid` for a subset and `-- --keep` to keep the clones. Each run writes [goldens/last-run.json](goldens/last-run.json), and each result records `scoring`, a digest of `scripts/lib/score.ts` and `scripts/lib/levels.ts`, and the accelerator commit it ran from. `--only` keeps the other goldens' stored results, and any of them recorded under other scoring is listed under `pending` with the reason.

Offline, `tests/goldens.test.ts` checks the manifest against the selection bar, the ranking rule and the claims check, and checks freshness: every stored result must be recorded under the current scoring digest or be listed as pending, and the recorded run must hold every exact level and ranking. Pending entries show as TODO tests. The scoring digest covers `score.ts`, `levels.ts`, `mutate.ts` (fault planting decides the fault check) and the newest rubric; after changing any of them, rerun the goldens; `npm run goldens -- --check` runs nothing and exits 1 while any result is stale, pending or failing, so a release gate run uses it.

### Runtime

Install and test fit the 5-minute bar for every repo. Planting faults reruns a repo's tests once per fault, so `express`, with a large test suite, takes about 11 minutes in all. `starlette` takes about 5, `create-t3-turbo` about 4, and the rest under a minute.

### What the goldens found

The first passes surfaced bugs in the audit's own environment, not in the repos. Each is fixed, with a test:

- **Folder imports crashed planting faults.** express's tests require a folder, and the replay died with EISDIR. Fixed in `mutate.ts`.
- **uv projects ran in an image without uv,** and the tests pointed at the wrong virtualenv. uv projects now use `ghcr.io/astral-sh/uv` and `.venv`.
- **The container ran as root,** so starlette's permission tests failed. The repo's commands now run as the host user, as in CI. The repo's own declared setup keeps its image's user.
- **A root-level `test.js` wasn't read as a test file,** so no faults could be planted in slugify. The headline also blamed the machine for it. Both are fixed.
- **Native npm builds need python3 and a compiler,** which the slim Node image lacks. Node repos now use the full `node:<major>-bookworm` image, like a CI runner.
- **Config packages listed as workspace members were components.** Members under `tooling/` and similar folders are now satellites.

The first monorepo candidate, [GoogleCloudPlatform/microservices-demo](https://github.com/GoogleCloudPlatform/microservices-demo), was dropped. Its Python services need `python3-venv`, which the Node image lacks. The audit now adds it when apt is reachable, but this machine's network blocks the Debian mirrors.
