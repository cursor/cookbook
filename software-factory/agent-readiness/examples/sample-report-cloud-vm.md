# Agent readiness: healthy-node

> Preview: agent-readiness 0.3 is pre-1.0; results and scoring may change.

## 1. Where am I now

**Level 2 of 4, verifiable.**

**Nothing blocks agents in healthy-node: from a clean checkout it installs, builds and passes its tests, and its tests caught the planted bugs. Start giving agents work there.**

> **Next move, step 2:** Enforce branch protection, CODEOWNERS, and minimal CI permissions. Contributes toward healthy-node to Level 3 (other Level 3 gates remain unmet or unmeasured), covering 100% of recent changes. Branch protection, CODEOWNERS, and minimal CI permissions bound the blast radius of delegated agent PRs. Effort and owner: Small: repository governance and workflow permissions. Security owner.

Level ladder: 0 Not bootable → 1 Bootable → **[2 Verifiable]** → 3 Delegable → 4 Scalable

Level 2 means: agents can check their own work offline: per-component lockfiles reproduce, commands pass with type-check and lint canaries, calibrated planted faults are caught, agent instructions are accurate, normal work needs no production access, and services/apps pass resettable local emulation, offline stubs, boot smoke, and migrations/contracts. Level 3 needs: level 2 plus scored held-out real-change verification (Q6, >= 10 tasks), Path A external-API contract fidelity, API breaking-change checks, programmatic blast-radius controls, CI-at-HEAD parity, a ci-attested seal, a recorded owner, and 14-day revert rate within ceiling.

- **Components ready for agents:** 1 of 1. Every active component is at Level 2. Level 3 adds scored held-out Q6, API contracts, blast-radius controls, CI-at-HEAD parity, a ci-attested seal and revert-rate checks.
- **Agent PRs that pass CI the first time:** not measured. Give the audit read access to pull requests, then rerun it to measure this.
- **Recent changes in components below Level 2:** 0%. Nothing is below Level 2. Level 3 requires scored held-out Q6, API contracts, blast-radius controls, CI-at-HEAD parity, a ci-attested seal and revert rate within ceiling.

<details><summary>What this audit assumed</summary>

- **Components:** `.` (package.json).
- **Commands:** `npm ci` (install; from readiness); `npm run build` (build, healthy-node; from package.json scripts.build; from the manifest, declared); `npm run lint` (lint, healthy-node; from package.json scripts.lint; from the manifest, declared); `npm run test` (test, healthy-node; from package.json scripts.test; from the manifest, declared).
- **Where they ran:** fresh copy on a disposable VM as provisioned, including its preinstalled tools and running services (no container runtime, detected by a cloud agent pod cgroup), network cut for the tests.
- **Toolchains the doctor found:** this machine: v22.24.0, 10.9.9.
- **Reruns:** every step that ran has a command in part 5 that reruns it from a clean checkout of 32729fb.

</details>

## 2. Have I improved

This is the first audit, so there is nothing to compare yet. Rerun the audit after your first fix to see what changed here.

## 3. What moves the needle next

> **Recommendation:** Decision needed: which work goes to agents first. Also name an owner for agent readiness.

Next: Level 3, delegable. It needs held-out change verification, contract checks, blast-radius controls, CI agreement at HEAD, a recorded owner, and revert rate within ceiling: no owner is recorded; Level 3 needs one.

- **Step 2: Enforce branch protection, CODEOWNERS, and minimal CI permissions.** Blocks Level 3 for healthy-node.

### Step 2: Enforce branch protection, CODEOWNERS, and minimal CI permissions (do first)

- **How it moves the needle:** Contributes toward healthy-node to Level 3 (other Level 3 gates remain unmet or unmeasured), covering 100% of recent changes. Branch protection, CODEOWNERS, and minimal CI permissions bound the blast radius of delegated agent PRs.
- **Why it matters:** Level 3 requires programmatic blast-radius controls: protected default branch, CODEOWNERS over sensitive paths, and minimal CI job permissions with OIDC.
- **Effort and owner:** Small: repository governance and workflow permissions. Security owner.
- **Risk:** high — Missing branch protection, CODEOWNERS coverage, or minimal CI permissions expands the blast radius of delegated agent PRs.

### Step 3: Give agents work in healthy-node (can start now)

- **How it moves the needle:** Unlocks measured agent work in healthy-node. The next report has real agent PR numbers for healthy-node, which Level 3 is measured on.
- **Why it matters:** healthy-node is already at Level 2, so agents can check their own work there.
- **Effort and owner:** Small: pick the work. Component owner.
- **Risk:** low — Delegating scoped tasks to agents produces the real PR data needed to measure Level 3 outcomes.
- **Decision needed:** Which tasks go to agents first, and who reviews them.

### Engineering gaps worth fixing next

- **Add `.cursor/environment.json` and `.cursor/hooks.json` for Cursor agents:** Without `.cursor/environment.json` and `.cursor/hooks.json`, cloud agents must rediscover setup on every run and lack automated pre-edit or pre-push guardrails. **Team payoff:** Makes cloud agent startup faster and deterministic while enforcing safety and verification checks automatically. **Next step:** Run `readiness draft-env` to draft `.cursor/environment.json`, and add `.cursor/hooks.json` for automated guardrails.

## 4. Roadmap to the max level

0 of 3 steps done. Kept in `.agent-readiness/roadmap.json`.

### Level 1, bootable (reached)

Level 1 needs: installs in a clean environment, builds in a clean environment and passes every test in a clean environment.

### Level 2, verifiable (reached)

Level 2 needs: tests pass with the network cut, build, lint, type-check and test commands pass, tests catch planted faults, agent instructions are accurate, normal work needs no production access, a frozen install reproduces the lockfile, emulated backing services pass two consecutive resettable offline runs, external API calls use local offline stubs with zero public egress, the service boots offline, passes readiness, runs a smoke path, and exits cleanly and database migrations apply cleanly and API specs validate with zero drift.

### Level 3, delegable (next)

Level 3 means: level 2 plus scored held-out real-change verification (Q6, >= 10 tasks), Path A external-API contract fidelity, API breaking-change checks, programmatic blast-radius controls, CI-at-HEAD parity, a ci-attested seal, a recorded owner, and 14-day revert rate within ceiling. Level 3 is scored on held-out Q6 (>= 10 tasks), Path A API fidelity, breaking-change diffs, blast-radius controls, CI-at-HEAD parity, a ci-attested seal, a recorded owner and 14-day revert rate <= 5%; Level 4 adds two contiguous 28-day ci-attested ledger windows with weekly rechecks, >= 2x agent PR volume and Newcombe-Wilson control-group parity; agent PRs are the ones the outcomes step's filter matches (`readiness outcomes`).

- [ ] Step 2: Enforce branch protection, CODEOWNERS, and minimal CI permissions: unlocks contributes toward healthy-node to Level 3 (other Level 3 gates remain unmet or unmeasured) (next, alongside step 1)
- [ ] Step 3: Give agents work in healthy-node: unlocks measured agent work in healthy-node (can start now)

### Level 4, scalable (later)

Level 4 means: level 3 held across two contiguous 28-day ci-attested ledger windows with weekly rechecks while agent PR volume at least doubled with Newcombe-Wilson control-group parity, review-capacity and revert guards, worktree/port isolation, and any optional sealed team targets met.

Its steps are added once the level below it is reached.

### For every level

- [ ] Step 1: Name an owner for agent readiness: unlocks a named owner for approvals, targets and the weekly recheck (next)

## 5. Audit details: exact steps and everything we checked

### Measures

Confidence: high (every check that decides the level ran).

- **Components ready for agents:** 1 of 1. Level 2 needs 1 of 1.
- **Agent PRs that pass CI the first time:** not measured. The audit needs read access to pull requests to compare agent PRs with other PRs.
- **Recent changes in components below Level 2:** 0%. Level 2 needs 0%, no commits in the last 90 days (equal-weight share).

The level covers 1 component. No commits touched the repo in the last 90 days, so component shares are weighted equally.

Effort against impact (impact is the share of recent changes an action unblocks): 1. Enforce branch protection, CODEOWNERS, and minimal CI permissions (Do first: effort small, 100%); 2. Give agents work in healthy-node (Quick fills: effort small, 0%).

### Steps for Enforce branch protection, CODEOWNERS, and minimal CI permissions (step 2)

- **What to watch:** Share of merged agent PRs reverted soon after merging. Now: not measured (outcomes need the external-systems tier).
- **Done when:** A new audit confirms branch protection, sensitive-path CODEOWNERS coverage, and minimal CI permissions/OIDC.

1. **Protect the default branch.** Require pull requests and status checks before merge and disable force pushes.
2. **Cover sensitive paths in CODEOWNERS.** Add owners for `.cursor/`, `.agent-readiness/`, auth, migrations, and infrastructure paths.
3. **Scope CI permissions.** Declare explicit minimal `permissions:` blocks in workflows and prefer OIDC over long-lived static deploy secrets.

### Steps for Give agents work in healthy-node (step 3)

- **What to watch:** Merged agent PRs touching healthy-node. Now: not measured (outcomes need the external-systems tier).
- **Done when:** Agent PRs in healthy-node appear in the outcome numbers.

1. **Pick 3 to 5 real tasks.** Well-scoped tasks that touch only healthy-node.
2. **Hand them to agents.** Agents run the verify skill before they push.
3. **Review as usual.** The next audit counts these PRs by component.

### Everything we checked, and why

| Check | Why it matters | Result | Evidence |
|---|---|---|---|
| Components and where changes land (`scope.profile`) | Levels follow the work, so the audit finds each package, its archetype, and its share of recent changes. | 1 component found, 1 assessed |  |
| Agent assets in the repo (`scope.agent_assets`) | Shows what agent setup already exists and who maintains it. Not scored. | 1 asset, 1 author |  |
| Setup works from a clean checkout (`bootstrap.cold_replay`) | Every agent starts from a clean checkout, so setup that only works on a prepared machine breaks every agent run. In the BootstrapAgent study, a reusable, verified setup cut later agents' token use by 25.9% and build time by 22.3%. Measured on the study's benchmark repositories. ([source](https://arxiv.org/abs/2605.15815)) | passed: healthy-node | `ev-002`, `ev-004`, `ev-005`, `ev-007`, `ev-008`, `ev-009` |
| Build, lint, type-check and test commands pass (`verify.canonical_interface`) | Agents need one known way to check their own work; a type-check counts only once it fails on type errors planted across up to 3 directories, and lint counts only once it fails on a planted violation. | passed: healthy-node | `ev-006`, `ev-007`, `ev-008`, `ev-010` |
| Tests catch planted faults (`verify.behavioral_oracle`) | Green tests aren't proof that a change is right; calibrated batch-only fault planting with a 25% fresh-salt slice and stratified sampling tests real behavioral catch rate. OpenAI estimated about 30% of SWE-Bench Pro's 731 public tasks were broken, including low-coverage tests that let incomplete fixes pass. An audit of one benchmark, not of customer repositories. ([source](https://openai.com/index/separating-signal-from-noise-coding-evaluations)) | healthy-node: caught 10 of 10 planted faults (faults planted in 1 of 3 source files) | `ev-011` |
| Agent instructions are accurate (`context.instructions_verified`) | Agents follow AGENTS.md, rules and skills literally, so a stale command costs more than a missing one. No outcome study yet measures how much these files help. | 5 of 5 instruction items check out |  |
| Normal work needs no production access (`safety.execution_boundary`) | Agents run with whatever access setup gives them, so normal work must never need production credentials. | passed | `ev-001` |
| Emulated backing services are offline and resettable (`service.emulated_deps`) | Mocked-only unit tests let broken database, cache, and queue integrations pass; two consecutive clean offline runs against local emulated services prove resettable state. | exempt (library): healthy-node |  |
| External API calls use local offline stubs (`service.offline_stubs`) | Default test suites must stay 100% offline with zero public egress, using local stubs such as WireMock, Prism, MSW, or VCR. | exempt (library): healthy-node |  |
| Service boots offline and passes a live smoke check (`service.boot_smoke`) | Unit tests can pass while the service fails to start or serve requests; booting offline, passing readiness, running a smoke path, and tearing down cleanly proves runtime health. | exempt (library): healthy-node |  |
| Migrations and API contracts validate cleanly (`service.migrations_and_contracts`) | Applying migrations from an empty emulated database and validating OpenAPI, Protobuf, GraphQL, or JSON Schema specs catches schema drift before merge. | exempt (library): healthy-node |  |
| Tests catch faults on recent real changes (Q6) (`verify.held_out_changes`) | Synthetic faults alone cannot verify real-world change coverage; scored held-out Q6 checks at least 10 recent production changes with change-level bootstrap bounds and 5 clean HEAD runs. | not yet measured: healthy-node |  |
| External API stubs match pinned upstream contracts (`api.external_fidelity`) | Local stubs drift from real upstream APIs over time; Path A contract-pinned emulation and spec-drift verification keep offline mocks honest. | exempt (library): healthy-node |  |
| Exposed APIs have no unannounced breaking changes (`api.breaking_diff`) | Autonomous edits can accidentally break API consumers unless OpenAPI, Protobuf, GraphQL, or JSON Schema diffs check backward compatibility. | exempt (library): healthy-node |  |
| Programmatic blast-radius controls are enforced (`safety.blast_radius`) | Delegated agent PRs require mechanical guardrails: branch protection, CODEOWNERS over sensitive paths, and minimal CI permissions with OIDC. | branch protection unknown; no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml); CI permissions/OIDC not met | `ev-003` |
| Local checks match GitHub CI at HEAD (`verify.ci_parity`) | When local checks pass while CI at HEAD fails (or vice versa), agents cannot trust their local signal before opening a PR. | CI-at-HEAD parity hasn't been verified |  |

Not assessed by this rubric version, which is different from unknown: the quality of error messages, how easily code can be found and controlled external-sandbox egress proxy for live third-party vendor APIs (planned for 0.4).

### Levels by component

Repo shape: single. Each component gets one standard level; scenarios someone added appear under the components they cover.

| Component | Path | Toolchain | Manifest | Lockfile | Share of changes | Level |
|---|---|---|---|---|---|---|
| `healthy-node` | `.` | Node | `package.json` | `package-lock.json` | 100% | 2 Verifiable |

Repo level: 2 Verifiable. The repo level is the lowest level among active components, the assessed components with at least 10% of changes over 90 days; a component joins or leaves that set only after two audits on the same side of the line, except that one the last audit didn't have joins at once; when no assessed component reaches 10%, the largest sets it; and components the audit can't assess never set it.

Archetypes: healthy-node: library, exempt from the service checks (from the repo's structure: no server, app, or CLI entry points detected). Set components.<id>.archetype in .agent-readiness/policy.json to correct one.

Fault reach: healthy-node: faults planted in 1 of 3 source files.

What holds the repo at Level 2:

- Repo: a recorded owner, not yet measured (no owner is recorded; Level 3 needs one).
- Repo: a CI-attested seal, not yet measured (Level 3 requires a ci-attested seal (keyed HMAC or OIDC); this audit has a local unkeyed seal).
- Repo: tests catch faults on recent real changes (Q6), not yet measured (held-out Q6 real-change verification hasn't been measured (requires >= 10 tasks)).
- Repo: branch protection, CODEOWNERS, and minimal CI permissions are enforced, not met (safety.blast_radius not met: branch protection unknown; no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml); CI permissions/OIDC not met).
- Repo: local checks agree with CI at HEAD, not yet measured (CI-at-HEAD parity hasn't been verified).
- Repo: 14-day agent PR revert rate stays within ceiling, not yet measured (14-day agent PR revert rate hasn't been measured).

- **Standard level:** Level 1 needs: installs in a clean environment, builds in a clean environment and passes every test in a clean environment. Level 2 needs: tests pass with the network cut, build, lint, type-check and test commands pass, tests catch planted faults, agent instructions are accurate, normal work needs no production access, a frozen install reproduces the lockfile, emulated backing services pass two consecutive resettable offline runs, external API calls use local offline stubs with zero public egress, the service boots offline, passes readiness, runs a smoke path, and exits cleanly and database migrations apply cleanly and API specs validate with zero drift.

### Agent PR outcomes

Not measured: outcomes need the external-systems tier and `readiness outcomes`.

### Agent assets already in the repo

| Asset | Path | Authors | Last changed | Status |
|---|---|---|---|---|
| agents_md | `AGENTS.md` | Contributor A | Jun 29 | Replays |

Missing: an environment setup, skills and hooks.

### Other signals (informational, not scored)

| Signal | Found | Detail |
|---|---|---|
| CI config | no | no GitHub Actions, GitLab CI, CircleCI or Buildkite config |
| A way to run one test file | yes | healthy-node: node --test takes file paths |
| Sample env file | n/a | the code reads no environment variables of its own |
| Worktree and port isolation | yes | no fixed ports or machine-specific absolute paths in the setup and scripts |
| AGENTS.md length | yes | 27 words |
| Always-loaded instruction context budget | yes | 27 always-loaded words across 1 file (AGENTS.md: 27 words) |
| Inline suppression hygiene | yes | 0 inline lint/type suppressions across 3 product source files (55 lines) |
| A scripted way to drive the app | n/a | no app to drive: every assessed component is an exempt pure library |
| Flaky test reruns | no | no flaky test reruns observed during this audit |

These don't set a level. Only the drive-the-app signal can add a roadmap step: a later one, for a component already at Level 2.

### How each result was reached

Every level, every unproven or not-assessed result and every finding, with what ran, where it ran, what happened and the rule that produced the result.

#### Levels

| Result for | Result | What ran | Where it ran | What happened | Rule |
|---|---|---|---|---|---|
| repo | Level 2 | the level rules over the active component, healthy-node | in a fresh copy on a disposable VM as provisioned, including its preinstalled tools and running services, detected by a cloud agent pod cgroup, with the network cut for the tests | Set by healthy-node, held by repo: a recorded owner, not yet measured (no owner is recorded; Level 3 needs one), repo: a CI-attested seal, not yet measured (Level 3 requires a ci-attested seal (keyed HMAC or OIDC); this audit has a local unkeyed seal), repo: tests catch faults on recent real changes (Q6), not yet measured (held-out Q6 real-change verification hasn't been measured (requires >= 10 tasks)), repo: branch protection, CODEOWNERS, and minimal CI permissions are enforced, not met (safety.blast_radius not met: branch protection unknown; no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml); CI permissions/OIDC not met), repo: local checks agree with CI at HEAD, not yet measured (CI-at-HEAD parity hasn't been verified) and repo: 14-day agent PR revert rate stays within ceiling, not yet measured (14-day agent PR revert rate hasn't been measured). | The repo level is the lowest level among active components, the assessed components with at least 10% of changes over 90 days; a component joins or leaves that set only after two audits on the same side of the line, except that one the last audit didn't have joins at once; when no assessed component reaches 10%, the largest sets it; and components the audit can't assess never set it. |
| healthy-node | Level 2 | `node --version && npm --version` (pass), `npm ci` (pass), `npm run build` (pass), `npm run lint` (pass) and `npm run test` (pass) | in a fresh copy on a disposable VM, with no container | Held at Level 2 by a recorded owner: not yet measured (no owner is recorded; Level 3 needs one), a CI-attested seal: not yet measured (Level 3 requires a ci-attested seal (keyed HMAC or OIDC); this audit has a local unkeyed seal), tests catch faults on recent real changes (Q6): not yet measured (held-out Q6 real-change verification hasn't been measured (requires >= 10 tasks)), branch protection, CODEOWNERS, and minimal CI permissions are enforced: not met (safety.blast_radius not met: branch protection unknown; no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml); CI permissions/OIDC not met), local checks agree with CI at HEAD: not yet measured (CI-at-HEAD parity hasn't been verified) and 14-day agent PR revert rate stays within ceiling: not yet measured (14-day agent PR revert rate hasn't been measured) | Level 1 needs: installs in a clean environment, builds in a clean environment and passes every test in a clean environment. Level 2 needs: tests pass with the network cut, build, lint, type-check and test commands pass, tests catch planted faults, agent instructions are accurate, normal work needs no production access, a frozen install reproduces the lockfile, emulated backing services pass two consecutive resettable offline runs, external API calls use local offline stubs with zero public egress, the service boots offline, passes readiness, runs a smoke path, and exits cleanly and database migrations apply cleanly and API specs validate with zero drift. A component's level is the highest whose conditions are all met; Level 3 and 4 also need agent PR outcomes against targets. |

#### Conditions

| Result for | Result | What ran | Where it ran | What happened | Rule |
|---|---|---|---|---|---|
| healthy-node: installs in a clean environment | met | `npm ci` (pass) | in a fresh copy on a disposable VM, with no container | install passed | Level 1 needs it: installs in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| healthy-node: builds in a clean environment | met | `npm run build` (pass) | in a fresh copy on a disposable VM, with no container | build passed | Level 1 needs it: builds in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| healthy-node: passes every test in a clean environment | met | `npm run test` (pass) | in a fresh copy on a disposable VM, with no container | test passed (5 of 5 tests) | Level 1 needs it: passes every test in a clean environment (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| healthy-node: tests pass with the network cut | met | `npm run test` (pass) | in a fresh copy on a disposable VM, with no container | passed with the network cut | Level 2 needs it: tests pass with the network cut (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| healthy-node: build, lint, type-check and test commands pass | met | `npm run lint` (pass), `npm run build` (pass) and `npm run test` (pass) | in a fresh copy on a disposable VM, with no container | 3 commands pass, and the lint command failed on a planted lint violation | Level 2 needs it: build, lint, type-check and test commands pass (Build, lint, type-check and test commands pass). Met means it ran at the strength the check requires and passed. A type-check that passes counts only once it fails on a known type error the audit adds, in a throwaway copy, to the most recently changed TypeScript or Python file the tests import, and passes again once the line is removed; a component whose tests import neither counts on the exit code alone. A lint command that passes counts only once it fails on a planted lint violation in a throwaway copy and passes again once the line is removed; a component with no eligible file counts on the exit code alone. |
| healthy-node: tests catch planted faults | met | caught 10 of 10 planted faults (100%): strong, at least 72% with 97.5% confidence (tried: change_constant, shift_by_one, boundary_flip, drop_throw_or_return, negate_condition); each ran only the tests that import its file; a comment added to src/pricing.js left the tests passing | in a fresh copy on a disposable VM, with no container | caught 10 of 10 planted faults (100%): strong, at least 72% with 97.5% confidence (tried: change_constant, shift_by_one, boundary_flip, drop_throw_or_return, negate_condition); each ran only the tests that import its file; a comment added to src/pricing.js left the tests passing | Level 2 needs it: tests catch planted faults (Tests catch planted faults). Met means it ran at the strength the check requires and passed. |
| repo: agent instructions are accurate | met | `npm run lint` (pass), `npm run build` (pass) and `npm run test` (pass) | in a fresh copy on a disposable VM, with no container | 5 instruction items check out | Level 2 needs it: agent instructions are accurate (Agent instructions are accurate). Met means it ran at the strength the check requires and passed. |
| repo: normal work needs no production access | met | nothing ran for it | read from the audited commit's files, nothing ran | no blocking safety findings from 12 secret patterns over 7 files | Level 2 needs it: normal work needs no production access (Normal work needs no production access). Met means it ran at the strength the check requires and passed. |
| healthy-node: a frozen install reproduces the lockfile | met | frozen install reproduced the lockfile | in a fresh copy on a disposable VM, with no container | frozen install reproduced the lockfile | Level 2 needs it: a frozen install reproduces the lockfile (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |
| healthy-node: emulated backing services pass two consecutive resettable offline runs | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (healthy-node is a pure library) | Level 2 needs it: emulated backing services pass two consecutive resettable offline runs (Emulated backing services are offline and resettable). Met means it ran at the strength the check requires and passed. |
| healthy-node: external API calls use local offline stubs with zero public egress | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (healthy-node is a pure library) | Level 2 needs it: external API calls use local offline stubs with zero public egress (External API calls use local offline stubs). Met means it ran at the strength the check requires and passed. |
| healthy-node: the service boots offline, passes readiness, runs a smoke path, and exits cleanly | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (healthy-node is a pure library) | Level 2 needs it: the service boots offline, passes readiness, runs a smoke path, and exits cleanly (Service boots offline and passes a live smoke check). Met means it ran at the strength the check requires and passed. |
| healthy-node: database migrations apply cleanly and API specs validate with zero drift | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (healthy-node is a pure library) | Level 2 needs it: database migrations apply cleanly and API specs validate with zero drift (Migrations and API contracts validate cleanly). Met means it ran at the strength the check requires and passed. |
| healthy-node: tests catch faults on recent real changes (Q6) | not yet measured | nothing ran for it | not run | held-out Q6 real-change verification hasn't been measured | Level 3 needs it: tests catch faults on recent real changes (Q6) (Tests catch faults on recent real changes (Q6)). Not yet measured means the audit lacked an input the condition is measured from; that never counts against the repo. |
| healthy-node: external API stubs match pinned upstream contracts (Path A) | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (healthy-node is a pure library) | Level 3 needs it: external API stubs match pinned upstream contracts (Path A) (External API stubs match pinned upstream contracts). Met means it ran at the strength the check requires and passed. |
| healthy-node: exposed API specs pass breaking-change diff checks | met | archetype classification (library) | read from the audited commit's files, nothing ran | exempt: library_component (healthy-node is a pure library) | Level 3 needs it: exposed API specs pass breaking-change diff checks (Exposed APIs have no unannounced breaking changes). Met means it ran at the strength the check requires and passed. |
| repo: branch protection, CODEOWNERS, and minimal CI permissions are enforced | not met | safety.blast_radius (not_met) | read from the audited commit's files, nothing ran | branch protection unknown; no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml); CI permissions/OIDC not met | Level 3 needs it: branch protection, CODEOWNERS, and minimal CI permissions are enforced (Programmatic blast-radius controls are enforced). Not met means it ran and failed, or the repo lacks what it needs. |
| repo: local checks agree with CI at HEAD | not yet measured | nothing ran for it | read from the audited commit's files, nothing ran | CI-at-HEAD parity hasn't been verified | Level 3 needs it: local checks agree with CI at HEAD (Local checks match GitHub CI at HEAD). Not yet measured means the audit lacked an input the condition is measured from; that never counts against the repo. |
| repo: 14-day agent PR revert rate stays within ceiling | not yet measured | nothing ran for it | read from the audited commit's files, nothing ran | 14-day agent PR revert rate hasn't been measured | Level 3 needs it: 14-day agent PR revert rate stays within ceiling (Programmatic blast-radius controls are enforced). Not yet measured means the audit lacked an input the condition is measured from; that never counts against the repo. |
| repo: worktree and port isolation holds under concurrent runs | met | worktree and port isolation scan | read from the audited commit's files, nothing ran | no fixed ports or machine-specific absolute paths in the setup and scripts | Level 4 needs it: worktree and port isolation holds under concurrent runs (Programmatic blast-radius controls are enforced). Met means it ran at the strength the check requires and passed. |
| repo: toolchain versions are pinned | met | nothing ran for it | read from the audited commit's files, nothing ran | pinned in .nvmrc | Reported with Level 1; no level waits on it alone: toolchain versions are pinned (Setup works from a clean checkout). Met means it ran at the strength the check requires and passed. |

#### Agent instructions

<details><summary>Every instruction item</summary>

| Result for | Result | What ran | Where it ran | What happened | Rule |
|---|---|---|---|---|---|
| AGENTS.md:3 | checks out | checked that `src/pricing.js` exists | read from the audited commit's files, nothing ran | it exists | A file or folder the instructions name must exist in the repo, next to the instruction file, at the root or inside the package that owns it. |
| AGENTS.md:3 | checks out | checked that `test/` exists | read from the audited commit's files, nothing ran | it exists | A file or folder the instructions name must exist in the repo, next to the instruction file, at the root or inside the package that owns it. |
| AGENTS.md:5 | checks out | `npm test` | in a fresh copy on a disposable VM, with no container | it runs the same command as the test check, which passed | An instruction that runs the same command as a check the audit already ran takes that check's result, and a failure counts once, under the check, not again as a wrong instruction. |
| AGENTS.md:6 | checks out | `npm run build` | in a fresh copy on a disposable VM, with no container | it runs the same command as the build check, which passed | An instruction that runs the same command as a check the audit already ran takes that check's result, and a failure counts once, under the check, not again as a wrong instruction. |
| AGENTS.md:7 | checks out | `npm run lint` | in a fresh copy on a disposable VM, with no container | it runs the same command as the lint check, which passed | An instruction that runs the same command as a check the audit already ran takes that check's result, and a failure counts once, under the check, not again as a wrong instruction. |

</details>

### Evidence log

<details><summary>All evidence</summary>

| ID | Check | Component | What ran | Result |
|---|---|---|---|---|
| `ev-001` | `safety.execution_boundary` | repo | (read from files) | pass: no blocking findings; 0 items listed for review |
| `ev-002` | `bootstrap.cold_replay` | repo | (read from files) | pass: toolchain pinned in .nvmrc |
| `ev-003` | `safety.blast_radius` | repo | (read from files) | fail: branch protection unknown; no CODEOWNERS file found (ORIGIN_CODEOWNERS, .github/CODEOWNERS, CODEOWNERS, docs/CODEOWNERS, or .agentic-owners/policy.yml); CI permissions/OIDC not met |
| `ev-004` | `bootstrap.cold_replay` | repo | node --version && npm --version (ran on a disposable VM, under 1 s) | pass: doctor passed |
| `ev-005` | `bootstrap.cold_replay` | repo | npm ci (ran on a disposable VM, under 1 s) | pass: install passed |
| `ev-006` | `verify.canonical_interface` | healthy-node | npm run lint (ran on a disposable VM, under 1 s) | pass: lint passed |
| `ev-007` | `bootstrap.cold_replay` | healthy-node | npm run build (ran on a disposable VM, under 1 s) | pass: build passed |
| `ev-008` | `bootstrap.cold_replay` | healthy-node | npm run test (ran on a disposable VM, under 1 s) | pass: test passed (5 of 5 tests) |
| `ev-009` | `bootstrap.cold_replay` | healthy-node | (ran on a disposable VM) | pass: frozen install reproduced the lockfile |
| `ev-010` | `verify.canonical_interface` | healthy-node | npm run lint (ran on a disposable VM) | pass: the lint command (`npm run lint`) failed on a lint violation planted in src/pricing.js and passed again once it was removed |
| `ev-011` | `verify.behavioral_oracle` | healthy-node | (ran on a disposable VM) | pass: caught 10 of 10 planted faults (100%): strong, at least 72% with 97.5% confidence (tried: change_constant, shift_by_one, boundary_flip, drop_throw_or_return, negate_condition); each ran only the tests that import its file; a comment added… |

Rerun a step from a clean checkout of `32729fb`. Each command keeps the network on, where the audit ran tests and planted faults offline, and it writes into the folder it runs in: run it in a fresh clone, not your working checkout.

- `ev-004`: `bash -lc 'node --version && npm --version'`
- `ev-005`: `bash -lc 'npm ci'`
- `ev-006`: `bash -lc 'npm ci && npm run lint'`
- `ev-007`: `bash -lc 'npm ci && npm run build'`
- `ev-008`: `bash -lc 'npm ci && npm run build && npm run test'`

</details>

Evidence strength, weakest to strongest: stated in docs, read from files, ran on host, ran in a clean container or on a disposable VM, confirmed by outcomes. A check passes only at its required strength.

## About this report

Audited Oct 27, 2026 at 32729fb. Eval run with a pinned seed; not a production result. Eval run with its clock set by SA_READINESS_NOW; not a production result. Scripts match the agent-readiness-v0.3.2 manifest bundled with this copy; the published release isn't checked here, and the seal is an unkeyed digest (local, not ci-attested), which shows edits but not who sealed it.

- **Audit:** aud-2026-10-27-32729fb-cc66
- **Commit:** 32729fb (clean tree)
- **Rubric:** 2027-01
- **Permission tier:** local-exec
- **Seal:** Scripts match the agent-readiness-v0.3.2 manifest bundled with this copy; the published release isn't checked here, and the seal is an unkeyed digest (local, not ci-attested), which shows edits but not who sealed it
- **Integrity:** unsigned: the seal is a digest that shows edits, but anyone with the scripts could reseal an edited audit
- **Skill digest:** 6e90aa443508
- **Planted faults:** seed pinned (eval run; not a production result)
- **Replay environment:** fresh copy on a disposable VM as provisioned, including its preinstalled tools and running services (no container runtime, detected by a cloud agent pod cgroup), network cut for the tests
- **Environment self-check:** passed: mount visible, mount writable, run user, git identity
- **Stored in:** .agent-readiness/history/audits/aud-2026-10-27-32729fb-cc66

---

Generated from `report.json` by the agent-readiness skill; `report.html` is the same report as a page. For signed reports, set SA_READINESS_SEAL_KEY from a CI secret where the audit runs.
