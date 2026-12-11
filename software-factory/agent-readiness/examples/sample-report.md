# Agent readiness: monorepo-mixed

> Preview: agent-readiness 0.3 is pre-1.0; results and scoring may change.

## 1. Where am I now

**Level 1 of 4, bootable.** Unchanged since Oct 30 (up from Level 0 since baseline (Oct 27)); 2 steps closed.

**Agents can build and test api and worker, but their tests can't yet catch wrong changes, and 76% of recent changes land there. shared is already at Level 2.**

> **Next move, step 5:** Let planted faults decide api's tests. Takes api to Level 2, covering 53% of recent changes. Changes in api get a real pass-or-fail signal, so reviewers catch less by hand. Effort and owner: Medium: tests in api only. Component owner. Decision: What the untested behavior in packages/api should be.

Level ladder: 0 Not bootable → **[1 Bootable]** → 2 Verifiable → 3 Delegable → 4 Scalable

Level 1 means: a clean checkout installs, builds and passes every test. Level 2 needs: tests pass with the network cut, build, lint, type-check and test commands pass, tests catch planted faults, agent instructions are accurate, normal work needs no production access, a frozen install reproduces the lockfile, emulated backing services pass two consecutive resettable offline runs, external API calls use local offline stubs with zero public egress, the service boots offline, passes readiness, runs a smoke path, and exits cleanly and database migrations apply cleanly and API specs validate with zero drift.

Trend: ▁▂▂▂▂▂ Oct 27 Level 0 → Oct 30 Level 1 → Nov 6 Level 1 (recheck) → Nov 13 Level 1 (recheck, failed) → Nov 20 Level 1 (recheck) → Nov 30 Level 1

- **Components ready for agents:** 1 of 3. Level 2 needs 3 of 3; first audit: 0 of 3; last audit: 1 of 3.
- **Agent PRs that pass CI the first time:** 65% (11 of 17). Other PRs: 71% (27 of 38), Nov 2 to Nov 30, 2026.
- **Recent changes in components below Level 2:** 76%. Level 2 needs 0%; first audit: 96%; last audit: 78%, counting the last 90 days.

| Component | Level | Ladder 0 to 4 | Share of changes | Trend | What holds it |
|---|---|---|---|---|---|
| `api` | Level 1 | ○●○○○ | 53% | ▁▂▂▂▂▂ | tests catch planted faults: caught 5 of 5 planted faults (100%): inconclusive, between 57% and 100%, too few to tell strong tests from weak ones; at least 10 must give a clear result; each ran only the tests that import its file; a comment added to packages/api/src/orders.js left the tests passing (step 5) |
| `worker` | Level 1 | ○●○○○ | 23% | ▂▂▂▂▂▂ | tests catch planted faults: caught 0 of 10 new planted faults (0%): weak, at most 28% with 97.5% confidence; each ran only the tests that import its file; a comment added to packages/worker/src/retry.js left the tests passing; 0 of the 5 faults the last audit missed are now caught, planted again and not counted (step 4) |
| `shared` | Level 2 | ○○●○○ | 14% | ▂▄▄▂▄▄ | ready for agents |
| `infra` | not assessed: Terraform isn't supported yet | | 0% | | |

Share of changes: the component's share of changed files over the last 90 days.

- **Not assessed:** infra (no recent changes), because Terraform isn't supported yet. What the audit supports: [supported.md](../skill/agent-readiness/references/supported.md).

- **Unowned changes:** 10.1% of recent changes sit outside any component or satellite (mostly .cursor/, AGENTS.md and scripts/).

<details><summary>What this audit assumed</summary>

- **Components:** `packages/api` (packages/api/package.json); `packages/shared` (packages/shared/package.json); `packages/worker` (packages/worker/package.json); `infra` (infra/main.tf), not assessed: Terraform isn't supported yet.
- **Commands:** `bash scripts/agent-install.sh` (install; from .cursor/environment.json install); `bash scripts/agent-start.sh` (start; from .cursor/environment.json start); `npm run lint` (lint, api, in packages/api; from packages/api/package.json scripts.lint; from the manifest, declared); `npm run test` (test, api, in packages/api; from packages/api/package.json scripts.test; from the manifest, declared); `npm run lint` (lint, shared, in packages/shared; from packages/shared/package.json scripts.lint; from the manifest, declared); `npm run test` (test, shared, in packages/shared; from packages/shared/package.json scripts.test; from the manifest, declared); `npm run lint` (lint, worker, in packages/worker; from packages/worker/package.json scripts.lint; from the manifest, declared); `npm run test` (test, worker, in packages/worker; from packages/worker/package.json scripts.test; from the manifest, declared).
- **Where they ran:** docker container, node:22-bookworm; the network is on for the install and build and switched off for tests, type-checks and planted faults, so a test that needs the internet fails here.
- **Toolchains the doctor found:** node:22-bookworm: v22.23.5, 10.9.9.
- **Reruns:** every step that ran has a command in part 5 that reruns it from a clean checkout of e5640a2.

</details>

## 2. Have I improved

Since the audit on Oct 30, 2026:

- **Repo level:** Level 1 to Level 1, no change.
- No component level, condition or check changed.
- **Steps closed:** 2. Set up the service the tests expect on port 5432 for agents in api (Oct 30); 3. Fix the stale agent instructions (Oct 30). Part 5 shows what moved after them.

## 3. What moves the needle next

> **Recommendation:** Decision needed: what the untested behavior in packages/api should be.

Next: Level 2, verifiable. Met: tests pass with the network cut, lint and test commands pass, agent instructions are accurate, normal work needs no production access, a frozen install reproduces the lockfile, emulated backing services pass two consecutive resettable offline runs, external API calls use local offline stubs with zero public egress, the service boots offline, passes readiness, runs a smoke path, and exits cleanly and database migrations apply cleanly and API specs validate with zero drift. Not yet: api and worker tests catch planted faults.

- **Step 5: Let planted faults decide api's tests.** Blocks Level 2 for api.
- **Step 4: Make worker's tests catch wrong behavior.** Blocks Level 2 for worker.
- **Step 6: Enforce branch protection, CODEOWNERS, and minimal CI permissions.** Blocks Level 3 for shared.

### Step 5: Let planted faults decide api's tests (do first)

- **How it moves the needle:** Takes api to Level 2, covering 53% of recent changes. Changes in api get a real pass-or-fail signal, so reviewers catch less by hand.
- **Why it matters:** The planted-fault check that Level 2 needs decided nothing for api: caught 5 of 5 planted faults (100%): inconclusive, between 57% and 100%, too few to tell strong tests from weak ones; at least 10 must give a clear result; each ran only the tests that import its file; a comment added to packages/api/src/orders.js left the tests passing.
- **Effort and owner:** Medium: tests in api only. Component owner.
- **Risk:** high — Weak fault detection (53% of recent changes) lets regressions pass green CI without catching them.
- **Decision needed:** What the untested behavior in packages/api should be.
- **Evidence:** `ev-019`

### Step 4: Make worker's tests catch wrong behavior (then)

- **How it moves the needle:** Takes worker to Level 2, covering 23% of recent changes. Changes in worker get a real pass-or-fail signal, so reviewers catch less by hand.
- **Why it matters:** The audit planted 15 faults in worker in a throwaway copy, and the tests caught 0.
- **Effort and owner:** Medium: tests in worker only. Component owner.
- **Risk:** medium — Planted faults survive (23% of recent changes), leaving logic branches unverified by the test suite.
- **Decision needed:** What the untested behavior in packages/worker/src/retry.js should be.
- **Evidence:** `ev-021`

### Step 6: Enforce branch protection, CODEOWNERS, and minimal CI permissions (then)

- **How it moves the needle:** Takes shared to Level 3 together with Bring agent PR 14-day revert rate within the Level 3 ceiling, covering 14% of recent changes. Branch protection, CODEOWNERS, and minimal CI permissions bound the blast radius of delegated agent PRs.
- **Why it matters:** Level 3 requires programmatic blast-radius controls: protected default branch, CODEOWNERS over sensitive paths, and minimal CI job permissions with OIDC.
- **Effort and owner:** Small: repository governance and workflow permissions. Security owner.
- **Risk:** high — Missing branch protection, CODEOWNERS coverage, or minimal CI permissions expands the blast radius of delegated agent PRs.

## 4. Roadmap to the max level

3 of 8 steps done. Kept in `.agent-readiness/roadmap.json`. Owner: Platform team.

### Level 1, bootable (reached)

Level 1 needs: installs in a clean environment, builds in a clean environment and passes every test in a clean environment.

- [x] Step 2: Set up the service the tests expect on port 5432 for agents in api: unlocks api to Level 1 (done Oct 30)

### Level 2, verifiable (next)

Level 2 needs: tests pass with the network cut, build, lint, type-check and test commands pass, tests catch planted faults, agent instructions are accurate, normal work needs no production access, a frozen install reproduces the lockfile, emulated backing services pass two consecutive resettable offline runs, external API calls use local offline stubs with zero public egress, the service boots offline, passes readiness, runs a smoke path, and exits cleanly and database migrations apply cleanly and API specs validate with zero drift.

- [x] Step 3: Fix the stale agent instructions: unlocks shared to Level 2 (done Oct 30)
- [ ] Step 4: Make worker's tests catch wrong behavior: unlocks worker to Level 2 (next)
- [ ] Step 5: Let planted faults decide api's tests: unlocks api to Level 2 (next, alongside step 4)

### Level 3, delegable (later)

Level 3 means: level 2 plus scored held-out real-change verification (Q6, >= 10 tasks), Path A external-API contract fidelity, API breaking-change checks, programmatic blast-radius controls, CI-at-HEAD parity, a ci-attested seal, a recorded owner, and 14-day revert rate within ceiling. Level 3 is scored on held-out Q6 (>= 10 tasks), Path A API fidelity, breaking-change diffs, blast-radius controls, CI-at-HEAD parity, a ci-attested seal, a recorded owner and 14-day revert rate <= 5%; Level 4 adds two contiguous 28-day ci-attested ledger windows with weekly rechecks, >= 2x agent PR volume and Newcombe-Wilson control-group parity; agent PRs are the ones matched by head branch starting with cursor/.

- [ ] Step 6: Enforce branch protection, CODEOWNERS, and minimal CI permissions: unlocks shared to Level 3 together with Bring agent PR 14-day revert rate within the Level 3 ceiling (next, alongside step 4)
- [ ] Step 7: Bring agent PR 14-day revert rate within the Level 3 ceiling: unlocks shared to Level 3 together with Enforce branch protection, CODEOWNERS, and minimal CI permissions (later)
- [ ] Step 8: Give agents work in shared: unlocks measured agent work in shared (in progress)

### Level 4, scalable (later)

Level 4 means: level 3 held across two contiguous 28-day ci-attested ledger windows with weekly rechecks while agent PR volume at least doubled with Newcombe-Wilson control-group parity, review-capacity and revert guards, worktree/port isolation, and any optional sealed team targets met.

Its steps are added once the level below it is reached.

### For every level

- [x] Step 1: Name an owner for agent readiness: unlocks a named owner for approvals, targets and the weekly recheck (done Oct 30)

## 5. Audit details: exact steps and everything we checked

### Measures

Confidence: high (every check that decides the level ran).

- **Components ready for agents:** 1 of 3. First audit: 0 of 3; last audit: 1 of 3.
- **Agent PRs that pass CI the first time:** 65% (11 of 17). Other PRs: 71% (27 of 38), Nov 2 to Nov 30, 2026.
- **Recent changes in components below Level 2:** 76%. First audit: 96%; last audit: 78%, counting the last 90 days.

The level covers 3 components and ignores infra (0% of changes, Terraform isn't supported yet). Tests and planted faults ran in a clean container with the network switched off, so a test that needs the internet fails here. Listed for review, not blocking: runs sudo; the audit runs it only inside a container, never on the host (scripts/agent-install.sh); runs sudo; the audit runs it only inside a container, never on the host (scripts/agent-start.sh). Agent PRs are matched by head branch starting with cursor/.

### Levels over time

| Date | Record | Repo | api | shared | worker |
|---|---|---|---|---|---|
| Oct 27 | audit | 0 | 0 | 1 | 1 |
| Oct 30 | audit | 1 | 1 | 2 | 1 |
| Nov 6 | recheck | 1 | 1 | 2 | 1 |
| Nov 13 | recheck failed, npm run lint failed: src/money.js: remove console.log | 1 | 1 | 1 | 1 |
| Nov 20 | recheck | 1 | 1 | 2 | 1 |
| Nov 30 | audit | 1 | 1 | 2 | 1 |

A failed recheck lowers a level and a later passing recheck restores it. Only an audit can raise a level above the last audit.

### What each closed step was expected to move, and what moved after it

| Step | Closed | Expected | Observed after |
|---|---|---|---|
| 2. Set up the service the tests expect on port 5432 for agents in api | Oct 30 | Agents can run api's checks before they push, so fewer agent PRs fail CI the first time. Watch: Share of agent PRs touching api that pass CI the first time, 1 of 5 (too few for a rate). | 1 of 5 (too few for a rate) to 7 of 9 (too few for a rate) (closed with step 3) |
| 3. Fix the stale agent instructions | Oct 30 | Agents stop following stale steps, such as running pnpm in a repo that doesn't use it. Watch: Agent PRs that add a stray pnpm-lock.yaml, 1 of 9 (too few for a rate). | 1 of 9 (too few for a rate) to 0% (0 of 17) (closed with step 2) |

Movement after a step closed, not proof that the step caused it. Each step shows its own measure; steps closed in the same audit share the window after it, so a change can't be credited to one of them.

No test files changed since the last audit. No test files were deleted. No test cases were removed overall. No skip markers were added. The CI workflow is unchanged. The lockfile is unchanged.

Effort against impact (impact is the share of recent changes an action unblocks): 1. Let planted faults decide api's tests (Do first: effort medium, 53%); 2. Make worker's tests catch wrong behavior (Quick fills: effort medium, 23%); 3. Enforce branch protection, CODEOWNERS, and minimal CI permissions (Do first: effort small, 14% shared).

### Steps for Let planted faults decide api's tests (step 5)

- **What to watch:** Share of agent PRs touching api where a reviewer requested changes. Baseline: 2 of 5 (too few for a rate), Sep 29 to Oct 27, 2026. Now: 1 of 9 (too few for a rate), Nov 2 to Nov 30, 2026.
- **Done when:** An audit after the change rates api's tests strong: at least 65% of planted faults caught, over enough faults to be sure.

1. **Decide the intended behavior.** For the files named here, write down what correct behavior is, including edge cases.
2. **Write tests that pin it down.** Assert results and edge cases, not just that code runs.
3. **Prove it with a new audit.** Run a new audit. Each fault is ranked by its own file, line and operator, so editing the tests never redraws them: the next audit plants the faults this one missed again first, then at least one batch of faults no report has named, so tests aimed only at the named faults don't carry a weak suite.
4. **Review.** `readiness diff` flags any deleted test or new skip marker, so nothing was weakened to pass.

### Steps for Make worker's tests catch wrong behavior (step 4)

- **What to watch:** Share of agent PRs touching worker where a reviewer requested changes. Baseline: 2 of 3 (too few for a rate), Sep 29 to Oct 27, 2026. Now: 3 of 6 (too few for a rate), Nov 2 to Nov 30, 2026.
- **Done when:** An audit after the change rates worker's tests strong: at least 65% of planted faults caught, over enough faults to be sure.

1. **Decide the intended behavior.** For the files named here, write down what correct behavior is, including edge cases.
2. **Write tests that pin it down.** Assert results and edge cases, not just that code runs.
3. **Prove it with a new audit.** Run a new audit. Each fault is ranked by its own file, line and operator, so editing the tests never redraws them: the next audit plants the faults this one missed again first, then at least one batch of faults no report has named, so tests aimed only at the named faults don't carry a weak suite.
4. **Review.** `readiness diff` flags any deleted test or new skip marker, so nothing was weakened to pass.

### Steps for Enforce branch protection, CODEOWNERS, and minimal CI permissions (step 6)

- **What to watch:** Share of merged agent PRs reverted soon after merging. Baseline: 1 of 7 (too few for a rate), Sep 29 to Oct 27, 2026. Now: 8% (1 of 13), Nov 2 to Nov 30, 2026.
- **Done when:** A new audit confirms branch protection, sensitive-path CODEOWNERS coverage, and minimal CI permissions/OIDC.

1. **Protect the default branch.** Require pull requests and status checks before merge and disable force pushes.
2. **Cover sensitive paths in CODEOWNERS.** Add owners for `.cursor/`, `.agent-readiness/`, auth, migrations, and infrastructure paths.
3. **Scope CI permissions.** Declare explicit minimal `permissions:` blocks in workflows and prefer OIDC over long-lived static deploy secrets.

### Everything we checked, and why

| Check | Why it matters | Result | Evidence |
|---|---|---|---|
| Components and where changes land (`scope.profile`) | Levels follow the work, so the audit finds each package, its archetype, and its share of recent changes. | 4 components found, 3 assessed |  |
| Agent assets in the repo (`scope.agent_assets`) | Shows what agent setup already exists and who maintains it. Not scored. | 5 assets, 3 authors |  |
| Setup works from a clean checkout (`bootstrap.cold_replay`) | Every agent starts from a clean checkout, so setup that only works on a prepared machine breaks every agent run. In the BootstrapAgent study, a reusable, verified setup cut later agents' token use by 25.9% and build time by 22.3%. Measured on the study's benchmark repositories. ([source](https://arxiv.org/abs/2605.15815)) | passed: api, shared and worker | `ev-002`, `ev-004`, `ev-005`, `ev-009`, `ev-010`, `ev-011` and 4 more |
| Build, lint, type-check and test commands pass (`verify.canonical_interface`) | Agents need one known way to check their own work; a type-check counts only once it fails on type errors planted across up to 3 directories, and lint counts only once it fails on a planted violation. | passed: api, shared and worker | `ev-006`, `ev-007`, `ev-008`, `ev-010`, `ev-011`, `ev-012` and 3 more |
| Tests catch planted faults (`verify.behavioral_oracle`) | Green tests aren't proof that a change is right; calibrated batch-only fault planting with a 25% fresh-salt slice and stratified sampling tests real behavioral catch rate. OpenAI estimated about 30% of SWE-Bench Pro's 731 public tasks were broken, including low-coverage tests that let incomplete fixes pass. An audit of one benchmark, not of customer repositories. ([source](https://openai.com/index/separating-signal-from-noise-coding-evaluations)) | api: caught 5 of 5 planted faults (faults planted in 1 of 1 source file); shared: caught 10 of 10 planted faults (faults planted in 1 of 1 source file); worker: caught 0 of 10 new planted faults (faults planted in 1 of 1 source file, 0 verified reached) | `ev-019`, `ev-020`, `ev-021` |
| Agent instructions are accurate (`context.instructions_verified`) | Agents follow AGENTS.md, rules and skills literally, so a stale command costs more than a missing one. No outcome study yet measures how much these files help. | 7 of 7 instruction items check out | `ev-022`, `ev-023`, `ev-024`, `ev-025`, `ev-026` |
| Normal work needs no production access (`safety.execution_boundary`) | Agents run with whatever access setup gives them, so normal work must never need production credentials. | passed; 2 items listed for review | `ev-001` |
| Emulated backing services are offline and resettable (`service.emulated_deps`) | Mocked-only unit tests let broken database, cache, and queue integrations pass; two consecutive clean offline runs against local emulated services prove resettable state. | exempt (library): api, shared and worker |  |
| External API calls use local offline stubs (`service.offline_stubs`) | Default test suites must stay 100% offline with zero public egress, using local stubs such as WireMock, Prism, MSW, or VCR. | exempt (library): api, shared and worker |  |
| Service boots offline and passes a live smoke check (`service.boot_smoke`) | Unit tests can pass while the service fails to start or serve requests; booting offline, passing readiness, running a smoke path, and tearing down cleanly proves runtime health. | exempt (library): api, shared and worker |  |
| Migrations and API contracts validate cleanly (`service.migrations_and_contracts`) | Applying migrations from an empty emulated database and validating OpenAPI, Protobuf, GraphQL, or JSON Schema specs catches schema drift before merge. | exempt (library): api, shared and worker |  |
| Tests catch faults on recent real changes (Q6) (`verify.held_out_changes`) | Synthetic faults alone cannot verify real-world change coverage; scored held-out Q6 checks at least 10 recent production changes with change-level bootstrap bounds and 5 clean HEAD runs. | not yet measured: api, shared and worker |  |
| External API stubs match pinned upstream contracts (`api.external_fidelity`) | Local stubs drift from real upstream APIs over time; Path A contract-pinned emulation and spec-drift verification keep offline mocks honest. | exempt (library): api, shared and worker |  |
| Exposed APIs have no unannounced breaking changes (`api.breaking_diff`) | Autonomous edits can accidentally break API consumers unless OpenAPI, Protobuf, GraphQL, or JSON Schema diffs check backward compatibility. | exempt (library): api, shared and worker |  |
| Programmatic blast-radius controls are enforced (`safety.blast_radius`) | Delegated agent PRs require mechanical guardrails: branch protection, CODEOWNERS over sensitive paths, and minimal CI permissions with OIDC. | branch protection unknown; no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml); CI permissions/OIDC not met | `ev-003` |
| Local checks match GitHub CI at HEAD (`verify.ci_parity`) | When local checks pass while CI at HEAD fails (or vice versa), agents cannot trust their local signal before opening a PR. | CI-at-HEAD parity hasn't been verified |  |

Not assessed by this rubric version, which is different from unknown: the quality of error messages, how easily code can be found and controlled external-sandbox egress proxy for live third-party vendor APIs (planned for 0.4).

### Levels by component

Repo shape: monorepo. Each component gets one standard level; scenarios someone added appear under the components they cover.

| Component | Path | Toolchain | Manifest | Lockfile | Share of changes | Level |
|---|---|---|---|---|---|---|
| `api` | `packages/api` | Node | `packages/api/package.json` | `package-lock.json` | 53% | 1 Bootable (could be 2) |
| `api` › Bug fixes | | | | | | 1 Bootable (could be 2) |
| `shared` | `packages/shared` | Node | `packages/shared/package.json` | `package-lock.json` | 14% | 2 Verifiable |
| `shared` › Bug fixes | | | | | | 2 Verifiable |
| `worker` | `packages/worker` | Node | `packages/worker/package.json` | `package-lock.json` | 23% | 1 Bootable |
| `worker` › Bug fixes | | | | | | 1 Bootable |
| `infra` | `infra` | Terraform | `infra/main.tf` | none | 0% | not assessed: Terraform isn't supported yet |

Repo level: 1 Bootable. The repo level is the lowest level among active components, the assessed components with at least 10% of changes over 90 days; a component joins or leaves that set only after two audits on the same side of the line, except that one the last audit didn't have joins at once; when no assessed component reaches 10%, the largest sets it; and components the audit can't assess never set it.

Unowned code share: 10.1% of recent changes sit outside any component or satellite (mostly .cursor/, AGENTS.md and scripts/).

Archetypes: api: library, exempt from the service checks (from the repo's structure: no server, app, or CLI entry points detected); shared: library, exempt from the service checks (from the repo's structure: no server, app, or CLI entry points detected); worker: library, exempt from the service checks (from the repo's structure: no server, app, or CLI entry points detected). Set components.<id>.archetype in .agent-readiness/policy.json to correct one.

Fault reach: api: faults planted in 1 of 1 source file; shared: faults planted in 1 of 1 source file; worker: faults planted in 1 of 1 source file (0 of 1 verified reached by caught faults).

What holds the repo at Level 1:

- `api`: tests catch planted faults, not proven (caught 5 of 5 planted faults (100%): inconclusive, between 57% and 100%, too few to tell strong tests from weak ones; at least 10 must give a clear result; each ran only the tests that import its file; a comment added to packages/api/src/orders.js left the tests passing).
- `worker`: tests catch planted faults, not met (caught 0 of 10 new planted faults (0%): weak, at most 28% with 97.5% confidence; each ran only the tests that import its file; a comment added to packages/worker/src/retry.js left the tests passing; 0 of the 5 faults the last audit missed are now caught, planted again and not counted; missed: change_constant at packages/worker/src/retry.js:43, change_constant at packages/worker/src/retry.js:32, change_constant at packages/worker/src/retry.js:16, negate_condition at packages/worker/src/retry.js:26, boundary_flip at packages/worker/src/retry.js:9, boundary_flip at packages/worker/src/retry.js:12, negate_condition at packages/worker/src/retry.js:53, swap_return at packages/worker/src/retry.js:37, negate_condition at packages/worker/src/retry.js:36, change_constant at packages/worker/src/retry.js:46, negate_condition at packages/worker/src/retry.js:29, boundary_flip at packages/worker/src/retry.js:43, negate_condition at packages/worker/src/retry.js:9, change_constant at packages/worker/src/retry.js:20, change_constant at packages/worker/src/retry.js:30).

- **Standard level:** Level 1 needs: installs in a clean environment, builds in a clean environment and passes every test in a clean environment. Level 2 needs: tests pass with the network cut, build, lint, type-check and test commands pass, tests catch planted faults, agent instructions are accurate, normal work needs no production access, a frozen install reproduces the lockfile, emulated backing services pass two consecutive resettable offline runs, external API calls use local offline stubs with zero public egress, the service boots offline, passes readiness, runs a smoke path, and exits cleanly and database migrations apply cleanly and API specs validate with zero drift.
- **Bug fixes scenario:** Level 2 needs: tests pass with the network cut, build, lint, type-check and test commands pass, tests catch planted faults and normal work needs no production access.

### Agent PR outcomes

Nov 2 to Nov 30, 2026. Agent PRs are matched by head branch starting with cursor/. Source: a recorded PR file.

| Measure | Agent PRs | Other PRs | Agent PRs, Sep 29 to Oct 27, 2026 |
|---|---|---|---|
| Opened | 17 | 38 | 9 |
| Merged | 77% (13 of 17) | 87% (33 of 38) | 7 of 9 (too few for a rate) |
| Passed CI the first time | 65% (11 of 17) | 71% (27 of 38) | 3 of 9 (too few for a rate) |
| Reviewer requested changes | 24% (4 of 17) | 16% (6 of 38) | 4 of 9 (too few for a rate) |
| Median days to merge | 1 | 2 | 2 |
| Reverted within 14 days | 8% (1 of 13) | 3% (1 of 33) | 1 of 7 (too few for a rate) |

| Component | Agent PRs | Passed CI the first time | Changes requested |
|---|---|---|---|
| `api` | 9 | 7 of 9 (too few for a rate) | 1 of 9 (too few for a rate) |
| `shared` | 3 | 3 of 3 (too few for a rate) | 0 of 3 (too few for a rate) |
| `worker` | 6 | 2 of 6 (too few for a rate) | 3 of 6 (too few for a rate) |

1 agent PR touched more than one component, so the component rows can add up to more than the total. A trend, not attribution. Model updates or a different mix of tasks could account for part of the change.

Matched PRs: #500, #501, #502, #503, #504, #505, #506, #507, #508, #509, #510, #511, #512, #513, #514, #515, #516.

Reverted within 14 days counts merged PRs whose first revert landed within 14 days of the merge. A revert is a merged PR whose body says "Reverts #123" or whose title is Revert "<the PR's title>", or a commit on the default branch that says "This reverts commit <the merge commit>"; a revert squashed without that line isn't seen, so these are detected reverts. 4 of the merged agent PRs merged less than 14 days before the window ended, so they had less time to be reverted. Scored at Level 3 (ceiling 5%) and Level 4. Reverted agent PRs: #512 (by #912).

### Agent assets already in the repo

| Asset | Path | Authors | Last changed | Status |
|---|---|---|---|---|
| environment | `.cursor/environment.json` | Contributor B | Oct 29 | Present |
| rules | `.cursor/rules/style.mdc` | Contributor A | Jun 29 | Replays |
| skill | `.cursor/skills/release-notes/SKILL.md` | Contributor A, Contributor B, Contributor C | Oct 29 | Present |
| skill | `.cursor/skills/verify/SKILL.md` | Contributor B | Oct 30 | Replays |
| agents_md | `AGENTS.md` | Contributor B, Contributor A | Oct 29 | Replays |

Missing: hooks.

### Other signals (informational, not scored)

| Signal | Found | Detail |
|---|---|---|
| CI config | yes | .github/workflows/ci.yml, and it runs tests |
| A way to run one test file | yes | api: node --test takes file paths; shared: node --test takes file paths; worker: node --test takes file paths |
| Sample env file | n/a | the code reads no environment variables of its own |
| Worktree and port isolation | yes | no fixed ports or machine-specific absolute paths in the setup and scripts |
| AGENTS.md length | yes | 35 words |
| A scripted way to drive the app | n/a | no app to drive: every assessed component is an exempt pure library |
| Flaky test reruns | no | no flaky test reruns observed during this audit |

These don't set a level. Only the drive-the-app signal can add a roadmap step: a later one, for a component already at Level 2.

### How each result was reached

Every level, every unproven or not-assessed result and every finding, with what ran, where it ran, what happened and the rule that produced the result.

#### Levels

| Result for | Result | What ran | Where it ran | What happened | Rule |
|---|---|---|---|---|---|
| repo | Level 1 | the level rules over the active components, api, shared and worker | in a clean docker container (node:22-bookworm) | Set by api and worker, held by api: tests catch planted faults, not proven (caught 5 of 5 planted faults (100%): inconclusive, between 57% and 100%, too few to tell strong tests from weak ones; at least 10 must give a clear result; each ran only the tests that import its file; a comment added to packages/api/src/orders.js left the tests passing) and worker: tests catch planted faults, not met (caught 0 of 10 new planted faults (0%): weak, at most 28% with 97.5% confidence; each ran only the tests that import its file; a comment added to packages/worker/src/retry.js left the tests passing; 0 of the 5 faults the last audit missed are now caught, planted again and not counted; missed: change_constant at packages/worker/src/retry.js:43, change_constant at packages/worker/src/retry.js:32, change_constant at packages/worker/src/retry.js:16, negate_condition at packages/worker/src/retry.js:26, boundary_flip at packages/worker/src/retry.js:9, boundary_flip at packages/worker/src/retry.js:12, negate_condition at packages/worker/src/retry.js:53, swap_return at packages/worker/src/retry.js:37, negate_condition at packages/worker/src/retry.js:36, change_constant at packages/worker/src/retry.js:46, negate_condition at packages/worker/src/retry.js:29, boundary_flip at packages/worker/src/retry.js:43, negate_condition at packages/worker/src/retry.js:9, change_constant at packages/worker/src/retry.js:20, change_constant at packages/worker/src/retry.js:30). | The repo level is the lowest level among active components, the assessed components with at least 10% of changes over 90 days; a component joins or leaves that set only after two audits on the same side of the line, except that one the last audit didn't have joins at once; when no assessed component reaches 10%, the largest sets it; and components the audit can't assess never set it. |
| api | Level 1 (could be 2) | `node --version && npm --version` (pass), `bash scripts/agent-install.sh` (pass), `npm ci` (not run), `bash scripts/agent-start.sh` (pass), `npm run lint` in `packages/api` (pass) and `npm run test` in `packages/api` (pass) | in a clean docker container (node:22-bookworm) | Held at Level 1 by tests catch planted faults: not proven (caught 5 of 5 planted faults (100%): inconclusive, between 57% and 100%, too few to tell strong tests from weak ones; at least 10 must give a clear result; each ran only the tests that import its file; a comment added to packages/api/src/orders.js left the tests passing) | Level 1 needs: installs in a clean environment, builds in a clean environment and passes every test in a clean environment. Level 2 needs: tests pass with the network cut, build, lint, type-check and test commands pass, tests catch planted faults, agent instructions are accurate, normal work needs no production access, a frozen install reproduces the lockfile, emulated backing services pass two consecutive resettable offline runs, external API calls use local offline stubs with zero public egress, the service boots offline, passes readiness, runs a smoke path, and exits cleanly and database migrations apply cleanly and API specs validate with zero drift. A component's level is the highest whose conditions are all met; Level 3 and 4 also need agent PR outcomes against targets. |
| shared | Level 2 | `node --version && npm --version` (pass), `bash scripts/agent-install.sh` (pass), `npm ci` (not run), `bash scripts/agent-start.sh` (pass), `npm run lint` in `packages/shared` (pass) and `npm run test` in `packages/shared` (pass) | in a clean docker container (node:22-bookworm) | Held at Level 2 by a CI-attested seal: not yet measured (Level 3 requires a ci-attested seal (keyed HMAC or OIDC); this audit has a local unkeyed seal), tests catch faults on recent real changes (Q6): not yet measured (held-out Q6 real-change verification hasn't been measured (requires >= 10 tasks)), branch protection, CODEOWNERS, and minimal CI permissions are enforced: not met (safety.blast_radius not met: branch protection unknown; no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml); CI permissions/OIDC not met), local checks agree with CI at HEAD: not yet measured (CI-at-HEAD parity hasn't been verified) and 14-day agent PR revert rate stays within ceiling: not yet measured (14-day revert rate hasn't been measured) | Level 1 needs: installs in a clean environment, builds in a clean environment and passes every test in a clean environment. Level 2 needs: tests pass with the network cut, build, lint, type-check and test commands pass, tests catch planted faults, agent instructions are accurate, normal work needs no production access, a frozen install reproduces the lockfile, emulated backing services pass two consecutive resettable offline runs, external API calls use local offline stubs with zero public egress, the service boots offline, passes readiness, runs a smoke path, and exits cleanly and database migrations apply cleanly and API specs validate with zero drift. A component's level is the highest whose conditions are all met; Level 3 and 4 also need agent PR outcomes against targets. |
| worker | Level 1 | `node --version && npm --version` (pass), `bash scripts/agent-install.sh` (pass), `npm ci` (not run), `bash scripts/agent-start.sh` (pass), `npm run lint` in `packages/worker` (pass) and `npm run test` in `packages/worker` (pass) | in a clean docker container (node:22-bookworm) | Held at Level 1 by tests catch planted faults: not met (caught 0 of 10 new planted faults (0%): weak, at most 28% with 97.5% confidence; each ran only the tests that import its file; a comment added to packages/worker/src/retry.js left the tests passing; 0 of the 5 faults the last audit missed are now caught, planted again and not counted; missed: change_constant at packages/worker/src/retry.js:43, change_constant at packages/worker/src/retry.js:32, change_constant at packages/worker/src/retry.js:16, negate_condition at packages/worker/src/retry.js:26, boundary_flip at packages/worker/src/retry.js:9, boundary_flip at packages/worker/src/retry.js:12, negate_condition at packages/worker/src/retry.js:53, swap_return at packages/worker/src/retry.js:37, negate_condition at packages/worker/src/retry.js:36, change_constant at packages/worker/src/retry.js:46, negate_condition at packages/worker/src/retry.js:29, boundary_flip at packages/worker/src/retry.js:43, negate_condition at packages/worker/src/retry.js:9, change_constant at packages/worker/src/retry.js:20, change_constant at packages/worker/src/retry.js:30) | Level 1 needs: installs in a clean environment, builds in a clean environment and passes every test in a clean environment. Level 2 needs: tests pass with the network cut, build, lint, type-check and test commands pass, tests catch planted faults, agent instructions are accurate, normal work needs no production access, a frozen install reproduces the lockfile, emulated backing services pass two consecutive resettable offline runs, external API calls use local offline stubs with zero public egress, the service boots offline, passes readiness, runs a smoke path, and exits cleanly and database migrations apply cleanly and API specs validate with zero drift. A component's level is the highest whose conditions are all met; Level 3 and 4 also need agent PR outcomes against targets. |
| infra | not assessed | nothing: the audit runs commands only for assessed components | not run | Terraform isn't supported yet | Only components on a supported toolchain are assessed, up to the 10 most active by share of recent changes; the support list says which toolchains are supported. |

#### Conditions

| Result for | Result | What ran | Where it ran | What happened | Rule |
|---|---|---|---|---|---|
| api: installs in a clean environment | met | `bash scripts/agent-install.sh` (pass) | in a clean docker container (node:22-bookworm) | install passed | Level 1 needs it: installs in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| api: builds in a clean environment | met | `bash scripts/agent-install.sh` (pass) | in a clean docker container (node:22-bookworm) | no build step; follows the install | Level 1 needs it: builds in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| api: passes every test in a clean environment | met | `npm run test` in `packages/api` (pass) | in a clean docker container (node:22-bookworm) | test passed (1 of 1 tests) | Level 1 needs it: passes every test in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. Tests run with the container's network switched off, so a test that needs the internet fails. |
| api: tests pass with the network cut | met | `npm run test` in `packages/api` (pass) | in a clean docker container (node:22-bookworm) | passed with the network cut | Level 2 needs it: tests pass with the network cut (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. Tests run with the container's network switched off, so a test that needs the internet fails. |
| api: build, lint, type-check and test commands pass | met | `npm run lint` in `packages/api` (pass) and `npm run test` in `packages/api` (pass) | in a clean docker container (node:22-bookworm) | 2 commands pass, and the lint command failed on a planted lint violation | Level 2 needs it: build, lint, type-check and test commands pass (Build, lint, type-check and test commands pass). Met means it ran at the strength the check requires and passed. A type-check that passes counts only once it fails on a known type error the audit adds, in a throwaway copy, to the most recently changed TypeScript or Python file the tests import, and passes again once the line is removed; a component whose tests import neither counts on the exit code alone. A lint command that passes counts only once it fails on a planted lint violation in a throwaway copy and passes again once the line is removed; a component with no eligible file counts on the exit code alone. |
| api: tests catch planted faults | not proven | caught 5 of 5 planted faults (100%): inconclusive, between 57% and 100%, too few to tell strong tests from weak ones; at least 10 must give a clear result; each ran only the tests that import its file; a comment added to packages/api/src/orders.js left the tests passing | in a clean docker container (node:22-bookworm) | caught 5 of 5 planted faults (100%): inconclusive, between 57% and 100%, too few to tell strong tests from weak ones; at least 10 must give a clear result; each ran only the tests that import its file; a comment added to packages/api/src/orders.js left the tests passing | Level 2 needs it: tests catch planted faults (Tests catch planted faults). Not proven means it didn't run, or ran below the strength the check requires. Tests run with the container's network switched off, so a test that needs the internet fails. |
| repo: agent instructions are accurate | met | `npm run lint -w api` (pass), `npm run test -w shared` (pass), `npm test` (pass), `node --version && npm --version` (pass), and 1 more | in a clean docker container (node:22-bookworm) | 7 instruction items check out | Level 2 needs it: agent instructions are accurate (Agent instructions are accurate). Met means it ran at the strength the check requires and passed. |
| repo: normal work needs no production access | met | nothing ran for it | read from the audited commit's files, nothing ran | no blocking safety findings from 12 secret patterns over 37 files; 2 items listed for review | Level 2 needs it: normal work needs no production access (Normal work needs no production access). Met means it ran at the strength the check requires and passed. |
| api: a frozen install reproduces the lockfile | met | frozen install reproduced the lockfile | in a clean docker container (node:22-bookworm) | frozen install reproduced the lockfile | Level 2 needs it: a frozen install reproduces the lockfile (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| api: emulated backing services pass two consecutive resettable offline runs | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (api is a pure library) | Level 2 needs it: emulated backing services pass two consecutive resettable offline runs (Emulated backing services are offline and resettable). Met means it ran at the strength the check requires and passed. |
| api: external API calls use local offline stubs with zero public egress | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (api is a pure library) | Level 2 needs it: external API calls use local offline stubs with zero public egress (External API calls use local offline stubs). Met means it ran at the strength the check requires and passed. |
| api: the service boots offline, passes readiness, runs a smoke path, and exits cleanly | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (api is a pure library) | Level 2 needs it: the service boots offline, passes readiness, runs a smoke path, and exits cleanly (Service boots offline and passes a live smoke check). Met means it ran at the strength the check requires and passed. |
| api: database migrations apply cleanly and API specs validate with zero drift | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (api is a pure library) | Level 2 needs it: database migrations apply cleanly and API specs validate with zero drift (Migrations and API contracts validate cleanly). Met means it ran at the strength the check requires and passed. |
| api: tests catch faults on recent real changes (Q6) | not yet measured | nothing ran for it | not run | held-out Q6 real-change verification hasn't been measured | Level 3 needs it: tests catch faults on recent real changes (Q6) (Tests catch faults on recent real changes (Q6)). Not yet measured means the audit lacked an input the condition is measured from; that never counts against the repo. |
| api: external API stubs match pinned upstream contracts (Path A) | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (api is a pure library) | Level 3 needs it: external API stubs match pinned upstream contracts (Path A) (External API stubs match pinned upstream contracts). Met means it ran at the strength the check requires and passed. |
| api: exposed API specs pass breaking-change diff checks | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (api is a pure library) | Level 3 needs it: exposed API specs pass breaking-change diff checks (Exposed APIs have no unannounced breaking changes). Met means it ran at the strength the check requires and passed. |
| repo: branch protection, CODEOWNERS, and minimal CI permissions are enforced | not met | safety.blast_radius (not_met) | read from the audited commit's files, nothing ran | branch protection unknown; no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml); CI permissions/OIDC not met | Level 3 needs it: branch protection, CODEOWNERS, and minimal CI permissions are enforced (Programmatic blast-radius controls are enforced). Not met means it ran and failed, or the repo lacks what it needs. |
| repo: local checks agree with CI at HEAD | not yet measured | nothing ran for it | read from the audited commit's files, nothing ran | CI-at-HEAD parity hasn't been verified | Level 3 needs it: local checks agree with CI at HEAD (Local checks match GitHub CI at HEAD). Not yet measured means the audit lacked an input the condition is measured from; that never counts against the repo. |
| repo: 14-day agent PR revert rate stays within ceiling | not met | 13 merged agent PRs checked for reverts | read from a recorded PR file | 14-day agent PR revert rate 8% (1 of 13) exceeds ceiling 5% | Level 3 needs it: 14-day agent PR revert rate stays within ceiling (Programmatic blast-radius controls are enforced). Not met means it ran and failed, or the repo lacks what it needs. |
| repo: worktree and port isolation holds under concurrent runs | met | worktree and port isolation scan | read from the audited commit's files, nothing ran | no fixed ports or machine-specific absolute paths in the setup and scripts | Level 4 needs it: worktree and port isolation holds under concurrent runs (Programmatic blast-radius controls are enforced). Met means it ran at the strength the check requires and passed. |
| repo: toolchain versions are pinned | met | nothing ran for it | read from the audited commit's files, nothing ran | pinned in .nvmrc | Reported with Level 1; no level waits on it alone: toolchain versions are pinned (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| shared: installs in a clean environment | met | `bash scripts/agent-install.sh` (pass) | in a clean docker container (node:22-bookworm) | install passed | Level 1 needs it: installs in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| shared: builds in a clean environment | met | `bash scripts/agent-install.sh` (pass) | in a clean docker container (node:22-bookworm) | no build step; follows the install | Level 1 needs it: builds in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| shared: passes every test in a clean environment | met | `npm run test` in `packages/shared` (pass) | in a clean docker container (node:22-bookworm) | test passed (7 of 7 tests) | Level 1 needs it: passes every test in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. Tests run with the container's network switched off, so a test that needs the internet fails. |
| shared: tests pass with the network cut | met | `npm run test` in `packages/shared` (pass) | in a clean docker container (node:22-bookworm) | passed with the network cut | Level 2 needs it: tests pass with the network cut (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. Tests run with the container's network switched off, so a test that needs the internet fails. |
| shared: build, lint, type-check and test commands pass | met | `npm run lint` in `packages/shared` (pass) and `npm run test` in `packages/shared` (pass) | in a clean docker container (node:22-bookworm) | 2 commands pass, and the lint command failed on a planted lint violation | Level 2 needs it: build, lint, type-check and test commands pass (Build, lint, type-check and test commands pass). Met means it ran at the strength the check requires and passed. A type-check that passes counts only once it fails on a known type error the audit adds, in a throwaway copy, to the most recently changed TypeScript or Python file the tests import, and passes again once the line is removed; a component whose tests import neither counts on the exit code alone. A lint command that passes counts only once it fails on a planted lint violation in a throwaway copy and passes again once the line is removed; a component with no eligible file counts on the exit code alone. |
| shared: tests catch planted faults | met | caught 10 of 10 planted faults (100%): strong, at least 72% with 97.5% confidence (tried: negate_condition, drop_throw_or_return, boundary_flip, change_constant); each ran only the tests that import its file; a comment added to packages/shared/src/money.js left the tests passing | in a clean docker container (node:22-bookworm) | caught 10 of 10 planted faults (100%): strong, at least 72% with 97.5% confidence (tried: negate_condition, drop_throw_or_return, boundary_flip, change_constant); each ran only the tests that import its file; a comment added to packages/shared/src/money.js left the tests passing | Level 2 needs it: tests catch planted faults (Tests catch planted faults). Met means it ran at the strength the check requires and passed. Tests run with the container's network switched off, so a test that needs the internet fails. |
| shared: a frozen install reproduces the lockfile | met | frozen install reproduced the lockfile | in a clean docker container (node:22-bookworm) | frozen install reproduced the lockfile | Level 2 needs it: a frozen install reproduces the lockfile (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| shared: emulated backing services pass two consecutive resettable offline runs | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (shared is a pure library) | Level 2 needs it: emulated backing services pass two consecutive resettable offline runs (Emulated backing services are offline and resettable). Met means it ran at the strength the check requires and passed. |
| shared: external API calls use local offline stubs with zero public egress | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (shared is a pure library) | Level 2 needs it: external API calls use local offline stubs with zero public egress (External API calls use local offline stubs). Met means it ran at the strength the check requires and passed. |
| shared: the service boots offline, passes readiness, runs a smoke path, and exits cleanly | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (shared is a pure library) | Level 2 needs it: the service boots offline, passes readiness, runs a smoke path, and exits cleanly (Service boots offline and passes a live smoke check). Met means it ran at the strength the check requires and passed. |
| shared: database migrations apply cleanly and API specs validate with zero drift | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (shared is a pure library) | Level 2 needs it: database migrations apply cleanly and API specs validate with zero drift (Migrations and API contracts validate cleanly). Met means it ran at the strength the check requires and passed. |
| shared: tests catch faults on recent real changes (Q6) | not yet measured | nothing ran for it | not run | held-out Q6 real-change verification hasn't been measured | Level 3 needs it: tests catch faults on recent real changes (Q6) (Tests catch faults on recent real changes (Q6)). Not yet measured means the audit lacked an input the condition is measured from; that never counts against the repo. |
| shared: external API stubs match pinned upstream contracts (Path A) | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (shared is a pure library) | Level 3 needs it: external API stubs match pinned upstream contracts (Path A) (External API stubs match pinned upstream contracts). Met means it ran at the strength the check requires and passed. |
| shared: exposed API specs pass breaking-change diff checks | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (shared is a pure library) | Level 3 needs it: exposed API specs pass breaking-change diff checks (Exposed APIs have no unannounced breaking changes). Met means it ran at the strength the check requires and passed. |
| worker: installs in a clean environment | met | `bash scripts/agent-install.sh` (pass) | in a clean docker container (node:22-bookworm) | install passed | Level 1 needs it: installs in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| worker: builds in a clean environment | met | `bash scripts/agent-install.sh` (pass) | in a clean docker container (node:22-bookworm) | no build step; follows the install | Level 1 needs it: builds in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| worker: passes every test in a clean environment | met | `npm run test` in `packages/worker` (pass) | in a clean docker container (node:22-bookworm) | test passed (3 of 3 tests) | Level 1 needs it: passes every test in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. Tests run with the container's network switched off, so a test that needs the internet fails. |
| worker: tests pass with the network cut | met | `npm run test` in `packages/worker` (pass) | in a clean docker container (node:22-bookworm) | passed with the network cut | Level 2 needs it: tests pass with the network cut (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. Tests run with the container's network switched off, so a test that needs the internet fails. |
| worker: build, lint, type-check and test commands pass | met | `npm run lint` in `packages/worker` (pass) and `npm run test` in `packages/worker` (pass) | in a clean docker container (node:22-bookworm) | 2 commands pass, and the lint command failed on a planted lint violation | Level 2 needs it: build, lint, type-check and test commands pass (Build, lint, type-check and test commands pass). Met means it ran at the strength the check requires and passed. A type-check that passes counts only once it fails on a known type error the audit adds, in a throwaway copy, to the most recently changed TypeScript or Python file the tests import, and passes again once the line is removed; a component whose tests import neither counts on the exit code alone. A lint command that passes counts only once it fails on a planted lint violation in a throwaway copy and passes again once the line is removed; a component with no eligible file counts on the exit code alone. |
| worker: tests catch planted faults | not met | caught 0 of 10 new planted faults (0%): weak, at most 28% with 97.5% confidence; each ran only the tests that import its file; a comment added to packages/worker/src/retry.js left the tests passing; 0 of the 5 faults the last audit missed are now caught, planted again and not counted; missed: change_constant at packages/worker/src/retry.js:43, change_constant at packages/worker/src/retry.js:32, change_constant at packages/worker/src/retry.js:16, negate_condition at packages/worker/src/retry.js:26, boundary_flip at packages/worker/src/retry.js:9, boundary_flip at packages/worker/src/retry.js:12, negate_condition at packages/worker/src/retry.js:53, swap_return at packages/worker/src/retry.js:37, negate_condition at packages/worker/src/retry.js:36, change_constant at packages/worker/src/retry.js:46, negate_condition at packages/worker/src/retry.js:29, boundary_flip at packages/worker/src/retry.js:43, negate_condition at packages/worker/src/retry.js:9, change_constant at packages/worker/src/retry.js:20, change_constant at packages/worker/src/retry.js:30 | in a clean docker container (node:22-bookworm) | caught 0 of 10 new planted faults (0%): weak, at most 28% with 97.5% confidence; each ran only the tests that import its file; a comment added to packages/worker/src/retry.js left the tests passing; 0 of the 5 faults the last audit missed are now caught, planted again and not counted; missed: change_constant at packages/worker/src/retry.js:43, change_constant at packages/worker/src/retry.js:32, change_constant at packages/worker/src/retry.js:16, negate_condition at packages/worker/src/retry.js:26, boundary_flip at packages/worker/src/retry.js:9, boundary_flip at packages/worker/src/retry.js:12, negate_condition at packages/worker/src/retry.js:53, swap_return at packages/worker/src/retry.js:37, negate_condition at packages/worker/src/retry.js:36, change_constant at packages/worker/src/retry.js:46, negate_condition at packages/worker/src/retry.js:29, boundary_flip at packages/worker/src/retry.js:43, negate_condition at packages/worker/src/retry.js:9, change_constant at packages/worker/src/retry.js:20, change_constant at packages/worker/src/retry.js:30 | Level 2 needs it: tests catch planted faults (Tests catch planted faults). Not met means it ran and failed, or the repo lacks what it needs. Tests run with the container's network switched off, so a test that needs the internet fails. |
| worker: a frozen install reproduces the lockfile | met | frozen install reproduced the lockfile | in a clean docker container (node:22-bookworm) | frozen install reproduced the lockfile | Level 2 needs it: a frozen install reproduces the lockfile (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| worker: emulated backing services pass two consecutive resettable offline runs | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (worker is a pure library) | Level 2 needs it: emulated backing services pass two consecutive resettable offline runs (Emulated backing services are offline and resettable). Met means it ran at the strength the check requires and passed. |
| worker: external API calls use local offline stubs with zero public egress | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (worker is a pure library) | Level 2 needs it: external API calls use local offline stubs with zero public egress (External API calls use local offline stubs). Met means it ran at the strength the check requires and passed. |
| worker: the service boots offline, passes readiness, runs a smoke path, and exits cleanly | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (worker is a pure library) | Level 2 needs it: the service boots offline, passes readiness, runs a smoke path, and exits cleanly (Service boots offline and passes a live smoke check). Met means it ran at the strength the check requires and passed. |
| worker: database migrations apply cleanly and API specs validate with zero drift | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (worker is a pure library) | Level 2 needs it: database migrations apply cleanly and API specs validate with zero drift (Migrations and API contracts validate cleanly). Met means it ran at the strength the check requires and passed. |
| worker: tests catch faults on recent real changes (Q6) | not yet measured | nothing ran for it | not run | held-out Q6 real-change verification hasn't been measured | Level 3 needs it: tests catch faults on recent real changes (Q6) (Tests catch faults on recent real changes (Q6)). Not yet measured means the audit lacked an input the condition is measured from; that never counts against the repo. |
| worker: external API stubs match pinned upstream contracts (Path A) | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (worker is a pure library) | Level 3 needs it: external API stubs match pinned upstream contracts (Path A) (External API stubs match pinned upstream contracts). Met means it ran at the strength the check requires and passed. |
| worker: exposed API specs pass breaking-change diff checks | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (worker is a pure library) | Level 3 needs it: exposed API specs pass breaking-change diff checks (Exposed APIs have no unannounced breaking changes). Met means it ran at the strength the check requires and passed. |

#### Agent instructions

<details><summary>Every instruction item</summary>

| Result for | Result | What ran | Where it ran | What happened | Rule |
|---|---|---|---|---|---|
| .cursor/rules/style.mdc:6 | checks out | `npm run lint -w api` | in a clean docker container (node:22-bookworm) | it exited 0 | A command that passes the static checks runs in a copy of the repo and must exit 0. |
| AGENTS.md:3 | checks out | checked that `packages/` exists | read from the audited commit's files, nothing ran | it exists | A file or folder the instructions name must exist in the repo, next to the instruction file, at the root or inside the package that owns it. |
| AGENTS.md:5 | checks out | `npm ci` | read from the audited commit's files, nothing ran | install commands are checked statically; the clean replay runs the frozen install | Install commands are checked statically; the clean replay runs the frozen install instead. |
| AGENTS.md:6 | checks out | `npm run test -w shared` | in a clean docker container (node:22-bookworm) | it exited 0 | A command that passes the static checks runs in a copy of the repo and must exit 0. |
| AGENTS.md:7 | checks out | `npm test` | in a clean docker container (node:22-bookworm) | it exited 0 | A command that passes the static checks runs in a copy of the repo and must exit 0. |
| .cursor/skills/verify/SKILL.md:15 | checks out | `node --version && npm --version` | in a clean docker container (node:22-bookworm) | it exited 0 | A command that passes the static checks runs in a copy of the repo and must exit 0. |
| .cursor/skills/verify/SKILL.md:70 | checks out | `npm run test` | in a clean docker container (node:22-bookworm) | it exited 0 | A command that passes the static checks runs in a copy of the repo and must exit 0. |

</details>

#### Safety findings

| Result for | Result | What ran | Where it ran | What happened | Rule |
|---|---|---|---|---|---|
| scripts/agent-install.sh | listed for review | the secret and script scan | read from the audited commit's files, nothing ran | runs sudo; the audit runs it only inside a container, never on the host | A setup step or script that uses sudo is listed for review; the audit runs it only inside a container. |
| scripts/agent-start.sh | listed for review | the secret and script scan | read from the audited commit's files, nothing ran | runs sudo; the audit runs it only inside a container, never on the host | A setup step or script that uses sudo is listed for review; the audit runs it only inside a container. |

#### Non-blocking safety guidance (fix / waive / ignore)

| Finding | Recommended | Fix | Waive | Ignore |
|---|---|---|---|---|
| scripts/agent-install.sh (runs sudo; the audit runs it only inside a container, never on the host) | fix | Remove sudo/root commands from repo setup scripts or bake system dependencies into the container image. | Commit a waiver in .agent-readiness/waivers.json (match: "scripts/agent-install.sh", expires <= 180 days) if root setup is restricted to a dedicated VM bootstrap script. | Only ignore if the elevated step is unused by agent setup and never invoked by install or test commands. |
| scripts/agent-start.sh (runs sudo; the audit runs it only inside a container, never on the host) | fix | Remove sudo/root commands from repo setup scripts or bake system dependencies into the container image. | Commit a waiver in .agent-readiness/waivers.json (match: "scripts/agent-start.sh", expires <= 180 days) if root setup is restricted to a dedicated VM bootstrap script. | Only ignore if the elevated step is unused by agent setup and never invoked by install or test commands. |

### Evidence log

<details><summary>All evidence</summary>

| ID | Check | Component | What ran | Result |
|---|---|---|---|---|
| `ev-001` | `safety.execution_boundary` | repo | (read from files) | pass: no blocking findings; 2 items listed for review |
| `ev-002` | `bootstrap.cold_replay` | repo | (read from files) | pass: toolchain pinned in .nvmrc |
| `ev-003` | `safety.blast_radius` | repo | (read from files) | fail: branch protection unknown; no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml); CI permissions/OIDC not met |
| `ev-004` | `bootstrap.cold_replay` | repo | node --version && npm --version (ran in a clean container, under 1 s) | pass: doctor passed |
| `ev-005` | `bootstrap.cold_replay` | repo | bash scripts/agent-install.sh (ran in a clean container, 11 s) | pass: install passed |
| `ev-006` | `verify.canonical_interface` | api | npm run lint (ran in a clean container, under 1 s) | pass: lint passed |
| `ev-007` | `verify.canonical_interface` | shared | npm run lint (ran in a clean container, under 1 s) | pass: lint passed |
| `ev-008` | `verify.canonical_interface` | worker | npm run lint (ran in a clean container, under 1 s) | pass: lint passed |
| `ev-009` | `bootstrap.cold_replay` | repo | bash scripts/agent-start.sh (ran in a clean container, 2 s) | pass: start passed |
| `ev-010` | `bootstrap.cold_replay` | api | npm run test (ran in a clean container, under 1 s) | pass: test passed (1 of 1 tests) |
| `ev-011` | `bootstrap.cold_replay` | shared | npm run test (ran in a clean container, under 1 s) | pass: test passed (7 of 7 tests) |
| `ev-012` | `bootstrap.cold_replay` | worker | npm run test (ran in a clean container, under 1 s) | pass: test passed (3 of 3 tests) |
| `ev-013` | `bootstrap.cold_replay` | api | (ran in a clean container) | pass: frozen install reproduced the lockfile |
| `ev-014` | `bootstrap.cold_replay` | shared | (ran in a clean container) | pass: frozen install reproduced the lockfile |
| `ev-015` | `bootstrap.cold_replay` | worker | (ran in a clean container) | pass: frozen install reproduced the lockfile |
| `ev-016` | `verify.canonical_interface` | api | npm run lint (ran in a clean container) | pass: the lint command (`npm run lint`) failed on a lint violation planted in packages/api/src/orders.js and passed again once it was removed |
| `ev-017` | `verify.canonical_interface` | shared | npm run lint (ran in a clean container) | pass: the lint command (`npm run lint`) failed on a lint violation planted in packages/shared/src/money.js and passed again once it was removed |
| `ev-018` | `verify.canonical_interface` | worker | npm run lint (ran in a clean container) | pass: the lint command (`npm run lint`) failed on a lint violation planted in packages/worker/src/retry.js and passed again once it was removed |
| `ev-019` | `verify.behavioral_oracle` | api | (ran in a clean container) | inconclusive: caught 5 of 5 planted faults (100%): inconclusive, between 57% and 100%, too few to tell strong tests from weak ones; at least 10 must give a clear result; each ran only the tests that import its file; a comment added to… |
| `ev-020` | `verify.behavioral_oracle` | shared | (ran in a clean container) | pass: caught 10 of 10 planted faults (100%): strong, at least 72% with 97.5% confidence (tried: negate_condition, drop_throw_or_return, boundary_flip, change_constant); each ran only the tests that import its file; a comment added to… |
| `ev-021` | `verify.behavioral_oracle` | worker | (ran in a clean container) | fail: caught 0 of 10 new planted faults (0%): weak, at most 28% with 97.5% confidence; each ran only the tests that import its file; a comment added to packages/worker/src/retry.js left the tests passing; 0 of the 5 faults the last audit missed… |
| `ev-022` | `context.instructions_verified` | repo | npm run lint -w api (ran in a clean container, under 1 s) | pass: .cursor/rules/style.mdc:6 `npm run lint -w api` replays |
| `ev-023` | `context.instructions_verified` | repo | npm run test -w shared (ran in a clean container, under 1 s) | pass: AGENTS.md:6 `npm run test -w shared` replays |
| `ev-024` | `context.instructions_verified` | repo | npm test (ran in a clean container, under 1 s) | pass: AGENTS.md:7 `npm test` replays |
| `ev-025` | `context.instructions_verified` | repo | node --version && npm --version (ran in a clean container, under 1 s) | pass: .cursor/skills/verify/SKILL.md:15 `node --version && npm --version` replays |
| `ev-026` | `context.instructions_verified` | repo | npm run test (ran in a clean container, under 1 s) | pass: .cursor/skills/verify/SKILL.md:70 `npm run test` replays |

Rerun a step from a clean checkout of `e5640a2`. Each command keeps the network on, where the audit ran tests and planted faults offline, and it writes into the folder it runs in: run it in a fresh clone, not your working checkout.

- `ev-004`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && node --version && npm --version'\'''`
- `ev-005`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh'\'''`
- `ev-006`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && (cd packages/api && npm run lint)'\'''`
- `ev-007`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && (cd packages/shared && npm run lint)'\'''`
- `ev-008`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && (cd packages/worker && npm run lint)'\'''`
- `ev-009`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && bash scripts/agent-start.sh'\'''`
- `ev-010`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && (cd packages/api && npm run test)'\'''`
- `ev-011`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && (cd packages/shared && npm run test)'\'''`
- `ev-012`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && (cd packages/worker && npm run test)'\'''`
- `ev-022`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && npm run lint -w api'\'''`
- `ev-023`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && npm run test -w shared'\'''`
- `ev-024`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && npm test'\'''`
- `ev-025`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && node --version && npm --version'\'''`
- `ev-026`: `docker run --rm --user "$(id -u):$(id -g)" -e HOME=/tmp/home -e CI=1 -v "$PWD":/work -w /work node:22-bookworm@sha256:e13726ca604184d7a91fcacab1fc09eefd642dc28e79ac34e85540dd93b78cfb bash -c 'SA_READINESS_IMAGE_PATH="$PATH" exec bash -lc '\''export PATH="$SA_READINESS_IMAGE_PATH:$PATH"; unset SA_READINESS_IMAGE_PATH; mkdir -p "$HOME" && bash scripts/agent-install.sh && npm run test'\'''`

</details>

Evidence strength, weakest to strongest: stated in docs, read from files, ran on host, ran in a clean container or on a disposable VM, confirmed by outcomes. A check passes only at its required strength.

## About this report

Audited Nov 30, 2026 at e5640a2. Eval run with a pinned seed; not a production result. Eval run with its clock set by SA_READINESS_NOW; not a production result. Outcomes come from a recorded PR file, not GitHub; not a production result. Scripts match the agent-readiness-v0.3.1 manifest bundled with this copy; the published release isn't checked here, and the seal is an unkeyed digest (local, not ci-attested), which shows edits but not who sealed it.

- **Audit:** aud-2026-11-30-e5640a2-1300
- **Commit:** e5640a2 (clean tree)
- **Rubric:** 2027-01
- **Permission tier:** local-exec
- **Seal:** Scripts match the agent-readiness-v0.3.1 manifest bundled with this copy; the published release isn't checked here, and the seal is an unkeyed digest (local, not ci-attested), which shows edits but not who sealed it
- **Integrity:** unsigned: the seal is a digest that shows edits, but anyone with the scripts could reseal an edited audit
- **Skill digest:** 49688fc1b87d
- **Planted faults:** seed pinned (eval run; not a production result)
- **Replay environment:** docker container, node:22-bookworm; the network is on for the install and build and switched off for tests, type-checks and planted faults, so a test that needs the internet fails here
- **Environment self-check:** passed: mount visible, mount writable, run user, git identity, network cut
- **Stored in:** .agent-readiness/history/audits/aud-2026-11-30-e5640a2-1300

---

Generated from `report.json` by the agent-readiness skill; `report.html` is the same report as a page. For signed reports, set SA_READINESS_SEAL_KEY from a CI secret where the audit runs.
