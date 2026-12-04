# Maintainer support

> Preview: agent-readiness 0.3 is pre-1.0; results and scoring may change.

This folder is for people who change the agent-readiness skill and need to validate those changes. End users only need the skill under `../skill/agent-readiness/` and the example reports under `../examples/`.

| Path | Purpose |
|---|---|
| `evals/` | Skill evals against `@cursor/sdk`, negative cases, baseline, METHOD.md, the hill-climb log HILLCLIMB.md, goldens and labels |
| `fixtures/` | Tiny repos with planted defects and `expected.json` (diagnostic ground truth), or `truth.json` in the holdout's schema for guard fixtures whose fix hasn't landed |
| `holdout/` | The blind holdout's frozen protocol, schemas, scorer and thresholds, the adapter from a report to an observation, and the collision log; no holdout repository is named here |
| `tools/` | Sample-report generator, fixture helpers, release-manifest writer, env-prefix scanner, CI skip check, known-failures harness, instrument-freeze check and assertion ledger, CI docs-only scope |
| `trials/` | Real public repos pinned at fixed commits, with each one's recorded result, truth (`truth/<id>.json`) and false instruction finding ceiling |
| `examples/github-workflows/` | Example CI for static checks, scheduled recheck and skill evals |
| `PRODUCT.md`, `RELEASE.md` | Product notes and release-gate policy. The rules for changing the accelerator are in [../AGENTS.md](../AGENTS.md), at the example root, so they load wherever you work |

## Commands (from the example root)

```bash
npm ci
npm run check
npm run trials             # needs Docker and network; about 3.5 hours serial on a CI runner, or SA_TRIALS_SHARD=k/4 for one shard of about an hour
npm run evals -- --tag smoke
npm run evals -- --tag negative
npm run goldens
npm run sample
npm run release-manifest   # after changing skill scripts, rubric, schemas or templates
npm run evals -- --release-check support/evals/runs/result.json
```

`npm run evals` needs a `CURSOR_API_KEY` for agent arms. Compare against `support/evals/baseline.json`. See [evals/README.md](evals/README.md) and [RELEASE.md](RELEASE.md).

## Adding a language

A language is one file in `../skill/agent-readiness/scripts/lib/languages/`, listed once in `index.ts`, implementing `LanguageDef` from `language.ts`. Nothing outside that folder should need to change. If a check elsewhere needs a fact about your language, add it to `LanguageChecks` in `language.ts` and give it in every language file instead of testing the language by name.

1. Copy the closest file: `go.ts` for a toolchain with its own image, `others.ts` for a language the scan recognizes but doesn't score. Set `id` (the file name), `label`, `codes` and `stacks`. A new code goes in the `Language` union in `scripts/lib/types.ts`, and a new ecosystem id in `PackageManager`. Both also go in the records in `tests/languages.test.ts`.
2. `detect`: the manifests and sources that make a folder a project, with ranks, and the lockfile names.
3. `ecosystems`: one per package manager, with its lockfiles, its frozen `install`, `unpinned`, and a `rule` sentence that matches its row in `references/levels.md`.
4. `checks`: every rule. Use `null` where the language has none, so the report says "not checked for <label>" instead of an all-clear:
   - `weakening.isTest` (which files are tests) and `weakening.markers` (skip markers and test cases) for `readiness diff`
   - `lockfiles.diff` (changes `readiness diff` lists), `lockfiles.secretScanSkips` (`[]` when none), and `lockfiles.foreign` (the lockfile a PR adds when it switches package managers)
   - `manifestScripts` (install hooks, sudo, network pipes and deploys in the manifest's scripts)
   - `tool` (the first program of a command line that belongs to this language)
   - `countedTests` (the files that show the run plan a component has tests; the fault hooks' `isTest` when there are hooks)
   - `ciTest` (the test command the repo's CI runs for a component, which outranks the manifest's)
5. `mutation`, or `null` when faults aren't planted: which files are tests and sources, which sources the tests cover, the fault sites on a line, the lines that are text rather than code, and how to tell a planted fault compiles. Without `sites` and `quoted`, the C-like rules in `fault-sites.ts` apply.
6. `replay`, required before any stack is `supported`: `classify`, `image` and `images` (each digest also goes in `scripts/lib/images.ts`), `doctor`, `pins` and `commands`. A new language gets `replay`: each component installs in its own folder and runs in its own image. `sharedRoot` is the other model, where components share the repo root's install and image unless they commit a lockfile of their own. Only Node and Python use it.
   Optional: `output` (runner totals and build-tool root errors that `diagnose.ts` reads from any command's output) and `hostGap` (a toolchain on the host older than the committed files need).
7. Proof: a fixture under `fixtures/` with an `expected.json`, a `tests/lang-<id>.test.ts`, a pinned public repo in the stack's `proof`, and the stack's row in `references/supported.md`.
8. Run `npm run check`. `tests/languages.test.ts` fails if a rule is undeclared or has the wrong shape, if a code or ecosystem is missing from the unions, if a rubric counts a lockfile no language declares, or if a language file imports anything at runtime beyond its folder, `util.ts` and `patterns.ts`. Then run `npm run release-manifest`.

## Pinned trial repos

`npm run trials` audits each repo in `trials/trials.json` at its pinned commit, with the skill copied into the repo as the quickstart does, a fixed seed and a fixed clock. A run fails when its result differs from the one recorded, or when its false instruction findings (failing items not listed in `realInstructionFindings`) rise above the recorded ceiling. After a change that moves a result on purpose, re-record with `SA_TRIALS_RECORD=1 npm run trials` and say why in the PR. Each trial's truth, written from the repo and its upstream CI in the holdout's schema (`trials/truth/<id>.json`, see [holdout/PROTOCOL.md](holdout/PROTOCOL.md)), is scored on every run by the holdout's scorer, one guard per critical event and rate; a guard the tool doesn't meet yet is listed in `../tests/known-failures.json`. `SA_TRIALS_ONLY=zustand,zap` runs a subset. Results that depend on blocked hosts (`egress`) are recorded separately for open and restricted networks.

A trial's other fields:

- `tier: "read-only"` scans a repo too large to audit in the run, without running its code. Its truth still scores discovery, placement, test commands, the unowned share and safety findings; R3 needs a container run, so it counts nothing there.
- `tracking` maps a truth guard to why it misses: the guard prints `tracking miss: <trial> <guard> (<why>): ...` and doesn't fail the run. It is only for a miss that comes from a feature the tool doesn't support yet, such as task-graph builds, and such a guard is never listed in `known-failures.json`. A tracking guard that meets its truth prints that it can leave tracking.
- `alsoRun` audits the trial again with no container runtime (`none`, the same on every machine) or in host mode (`host`, recorded by the environment the audit reports: `host/disposable_vm` on a Cursor Cloud Agent VM, `host/host` elsewhere). A machine with no host-mode result recorded for its environment prints what it saw instead of failing.
- `perPr: "read-only"` scans a trial in the per-PR run whose full audit runs to its time budget (sentry-javascript). `SA_TRIALS_FULL=1` runs the full audit, as the nightly CI run and the final-head serial pass do. The scan is recorded under `read-only/<network>` with its own `perPrMinutes`.
- `minutes` is the wall time of the trial's audits on CI's runners, where the shards run. `SA_TRIALS_SHARD=k/n` runs the k-th of n shards, split by these minutes (`trials/shards.ts`); `SA_TRIALS_RECORD=minutes` checks every result as usual and rewrites only the minutes; a result recording leaves them alone.
- `budgetEdge` marks a trial whose result a time budget decides. Each outcome is recorded on its own, under `<network>/budget-cut` when the audit's own evidence shows the budget cut a command or the planted faults, and under `<network>` when it didn't, so a slower runner can't turn the trial red and a faster one can't hide a change. Shards started side by side on one machine share a lock in `SA_TRIALS_CACHE`: `SA_TRIALS_HOST_SLOTS` audits run at once (1 by default), and a `budgetEdge` trial waits until it runs alone. Shards on separate machines, as in CI, don't affect each other.

Each audit prints a line as soon as it is checked (`trial <id> (<key>, <minutes> min): ...`), so a red shard shows its cause before the job ends.

When CI workflows (`.github/workflows/agent-readiness.yml` at the cookbook root) are enabled on a development fork, CI runs `npm run check`, and `npm run trials` in four shards on separate runners, with Docker, and `tools/no-skips.sh` fails the run when any test or trial is skipped. `npm test` runs on three runners, one `--test-shard` each (`SA_TEST_SHARD=2/3 npm test` runs one locally); `tools/test-shards.ts` then checks, from each shard's per-file counts (`tools/shard-reporter.ts`), that every test file in `tests/` ran in exactly one shard. Upstream `cursor/cookbook` ships without `.github/workflows/agent-readiness*.yml` to keep upstream CI untouched; offline validation results bound to the release digests are recorded in [`VALIDATION.json`](VALIDATION.json).

### Evidence replay

A pull request's trials replay what the base branch recorded, through the pull request's own scoring, levels and report code (`trials/evidence.ts`, `trials/evidence-hook.ts`). Only the trial runner can do this: it loads the hook with `--import`, and the shipped CLI has no flag, variable or path that reads a recording.

- `SA_TRIALS_EVIDENCE=record` (CI sets it on a push to a base branch, and refuses it on any other run) runs every trial live and records each container call the audit makes, with its raw result, plus the audit's reads of its copy of the repo after a container ran there. Each recording is replayed at once with the same code; only one that gives back the same `report.json` is marked replayable. The store goes to `SA_TRIALS_EVIDENCE_DIR` and is uploaded as the run's `trial-evidence-*` artifacts.
- `SA_TRIALS_EVIDENCE=replay` (CI sets it on pull requests only, with the artifacts of the push run at the base tip) replays a trial when its recording is replayable, its pinned inputs are unchanged and the executor files listed in `EXECUTOR_PATHS` are byte for byte the base's. Any other trial, and every `alsoRun` variant, runs live. A store inside the repository, from a pull request's run, from another branch or from a local recording is refused.
- A replay fails closed: a call the recording doesn't have (another command, image, option or planted fault), a recorded result under a time limit it wouldn't have finished in, or a recorded call never made ends the audit, and the trial runs live instead.
- A replayed `report.json` is compared whole with the base's. A pull request that changes reports on purpose lists each change in its description: `Report change: <trial id or *> <path>`, where `executive` covers everything under it. Every other assertion runs as it does live.
- Scheduled (nightly) and dispatched runs set neither and stay live, as does a full run (`SA_TRIALS_FULL=1`, the final head's serial pass) and any local run without the variable.
