# Levels, the rollup rule and scenarios

> Preview: agent-readiness 0.2 is pre-1.0; results and scoring may change.

Every audit reports levels in three tiers, in the report, the seal, `report.json` and the history:

1. **The repo:** one rollup level, Level 0 to 4.
2. **Each app or component the scan finds:** one standard level, Level 0 to 4. Part 5 lists every component found, included or excluded, with the reason for each exclusion.
3. **Scenarios:** optional breakdowns for a kind of work, nested under the components they cover. They appear only when someone adds them.

## The scale

| Level | Name | Measured by | Means |
|---|---|---|---|
| 0 | Not bootable | audit | A clean checkout can't install, build and pass its tests. |
| 1 | Bootable | audit | A clean checkout installs, builds and passes every test, in a clean environment: a clean container, or a disposable machine the audit detects or the user declares when asked. |
| 2 | Verifiable | audit | Agents can check their own work: the tests pass with the network cut, the commands pass, the tests catch planted faults, the instructions are accurate and normal work needs no production access. |
| 3 | Delegable | outcomes | Agent PRs meet the outcome targets your team set, over at least 20 agent PRs in the window (never fewer than 10). |
| 4 | Scalable | outcomes | Those targets held over two back-to-back windows while agent PR volume at least doubled. |

An audit never claims Level 3 or 4 by itself. A condition the audit couldn't run counts as not met, and the report says "could be Level N" when that's the only thing missing. A condition blocked by a limit of the machine never counts against the repo.

**Unproven on this machine** is a result of its own, not Level 0: no Level 1 condition failed, and every one left was blocked here. The report names each blocked condition and its reason. With no container runtime, or a container that doesn't start, nothing runs outside a container unless the user allows host mode (`--allow-host`), so the result is unproven, with that reason. Host mode can't prove Level 1 either, on a machine that isn't disposable: it runs on whatever this machine has installed. On a disposable machine (one the audit detects from a clear sign, or one the user declares disposable when the audit asks), host mode proves Level 1 where the rubric lists `disposable_vm` under `proof.environments`; the report says it was proved there, and "with the network on", with confidence at most medium, when the VM couldn't cut the network for the tests; from the Nov 28 amendment of 2026-12-beta, Level 2 is then blocked there ("could be Level 2"), since whether the tests pass without the network is unproven. Before any repo command, the audit checks its own environment (the work tree is there and writable, commands run as the right user, git has an identity, and in a container the network goes down for the tests); when that self-check fails, every condition it would decide is blocked, never not met.

**Undetermined** (from 2026-12-beta) is a result of its own too, beside unproven: no Level 1 condition failed for a reason in the repo, and the audit couldn't decide one that wasn't blocked here. Level 0 needs a failure that is the repo's: an experiment showed it, or the step ran in an environment whose self-check passed and failed on its own terms. A failure the audit's own choices could explain is undetermined instead: a test runner missing after the audit's install, a system library missing from an image the audit picked, or an install that fails there without saying why. A component with test files and no test command the audit found is undetermined, not "no tests"; "no tests" needs no test command and no file matching the language's test-file rule. Each failed test run gets at most one experiment: one that failed with the network cut runs once more with it on, and when it passes the failure is the environment's, Level 1 holds "with the network on" and confidence is at most medium; one that failed because git is missing from an image the audit picked runs again once the audit adds git. The report names no level for an undetermined result, and says the one fact that settles it (`settleBy`): the command the tests run with (`readiness contract add`), the image the component builds in, or a rerun. Unproven is settled by another machine; undetermined by one fact about the repo.

**Offline tests** (from the Nov 28 amendment of 2026-12-beta, Level 2 and the bug-fix, feature and repo-wide scenarios): Level 1 "with the network on" no longer reaches Level 2. When a test run failed with the network cut and passed with it on, the audit runs it once more with the network cut. A second failure there means the tests need the network: the component is held at Level 1, and the condition cites the three runs. A pass there means the first failure was flaky, and a failure while a build tool fetched a dependency or plugin from a package registry (Maven Central, the Gradle Plugin Portal, npm, PyPI, NuGet, RubyGems, the Go proxy) is a gap in the install, not tests that need the network; both leave the condition undetermined. Where the machine can't cut the network, it is blocked. Planted faults still run with the network on when the tests need it, and their result says "planted with the network on".

The test command comes from the most authoritative source that names one: a command added with `readiness contract add`, then (for Node components, from 2026-12-beta) the test script a CI workflow's run step calls in the component's folder, narrowed to the one script in its chain that runs a test runner, then the manifest's test script, a task runner such as a Makefile target, and the language's convention. Each command in the contract carries its tier and source.

## A component's standard level

- **Level 1:** the frozen install, the build and every test pass in a clean environment: a clean container, or (from rubric 2026-12-beta) a disposable machine the audit detects or the user declares when asked.
- **Level 2:** Level 1, plus (from the Nov 28 amendment of 2026-12-beta) every test passes with the network cut, plus build, lint, type-check and test commands pass at `HEAD`, and (from 2026-12-beta) a passing type-check fails on a type error the audit plants in a TypeScript or Python file the tests import ([checks.md](checks.md#verifycanonical_interface-build-lint-type-check-and-test-commands-pass) has the rule); the planted-fault estimate is strong (from 2026-12-beta; [checks.md](checks.md#verifybehavioral_oracle-tests-catch-planted-faults) has the rule, and an inconclusive estimate leaves Level 2 undetermined), or under earlier rubrics the tests catch at least the rubric's kill rate of the planted faults that give a clear result (60% from 2026-11-beta, every one before; at least 3 must give a clear result); agent instructions are accurate (from 2026-12-beta, the commands in files written for agents); and normal work needs no production access.
- **Level 1 per ecosystem:** what counts as a reproducible install depends on the package ecosystem, as the table below says. Level 1's clean install is that ecosystem's install passing in a clean environment, in the component's own toolchain image, with or without a lockfile. The lockfile condition (the committed files pin every dependency, the install is frozen, and it leaves every lockfile as committed) is recorded for each component on its own (from 2026-12-beta's Nov 28 amendment; before it, one result stood for the repo) and gates only the Repo-wide changes scenario's Level 2; a component's standard Level 2 doesn't need it. Under rubric 2026-11-beta every ecosystem in the table is scored; which stacks are supported is in [supported.md](supported.md).
- **Levels 3 and 4:** measured on the agent PRs that touch the component, against the same control group of other PRs. Level 3 needs Level 2 and targets met over at least 20 agent PRs in a 30-day window. A team can lower the 20 with `--min-prs`, never below 10. From 2026-12-beta's Nov 28 amendment, Level 3 also needs an owner recorded with `readiness roadmap owner`, and a Level 3 or 4 the audit lacked an input for (targets, owner, outcomes, a whole 30-day window, an earlier window) reads "not yet measured", not "not met". Targets that were measured and missed stay not met. Level 4 (rubric 2026-11-alpha) needs two back-to-back audit windows at Level 3 or above, each meeting the targets, with this window's agent PRs at least double the first window's and the change-request rate no higher. A window below Level 3 starts the count again; a Level 4 window stays in the run, so Level 4 holds while the volume does. Audits sealed under 2026-10-alpha compared with the last audit at Level 3 or above.
- **Reverts (reported, not scored):** from 2026-12-beta, part 3 also shows the share of merged agent PRs, and of other PRs, reverted within 14 days of merging. No level, target or Level 4 rule reads it yet. A merge rate says reviewers accepted a PR; the revert rate says whether the change held, so it is the number to watch before a revert target is added.

### Reproducible install by ecosystem

Each row comes from the ecosystem's file under `scripts/lib/languages/`, and a test fails when the two drift apart. Without the lockfile a row names, the install runs unfrozen: it can still pass Level 1 and the standard Level 2, and the component's lockfile condition is reported as not met with the reason, which holds the Repo-wide changes scenario below Level 2.

| Ecosystem | Language | Reproducible install |
|---|---|---|
| `npm` | Node | `npm ci` from a committed `package-lock.json` |
| `pnpm` | Node | `pnpm install --frozen-lockfile` from a committed `pnpm-lock.yaml`, with the pinned pnpm |
| `yarn` | Node | `yarn install --frozen-lockfile` (Yarn 1) or `--immutable` (Yarn 2 or later) from a committed `yarn.lock`, with the pinned Yarn |
| `bun` | Node | `bun install --frozen-lockfile` from a committed `bun.lock` or `bun.lockb`, with the pinned Bun |
| `pip` | Python | `pip install` into a fresh virtualenv from a `requirements.txt` that pins every package with `==`; a `pyproject.toml` alone installs but doesn't pin |
| `uv` | Python | `uv sync --frozen` from a committed `uv.lock`, every workspace member with the dev group and any test group |
| `poetry` | Python | `poetry sync` (`poetry install --sync` before Poetry 2) from a committed `poetry.lock`, with the Poetry that wrote it |
| `go` | Go | `go mod download` with `-mod=readonly`, from a committed `go.sum` that covers every module `go.mod` requires; a committed `vendor/modules.txt` counts as the lock |
| `cargo` | Rust | `cargo fetch --locked` from a committed `Cargo.lock`; a workspace's members share the root's |
| `maven` | JVM | `mvn dependency:go-offline` through the committed Maven Wrapper when there is one, with every dependency and plugin version fixed in `pom.xml`: no version ranges, `LATEST` or `RELEASE` |
| `gradle` | JVM | every resolvable configuration's dependencies downloaded through the committed Gradle Wrapper, failing on any it can't resolve, with dependency locking (`gradle.lockfile`) committed, or with no dynamic versions (`1.+`, `latest.release`, ranges) in the build |
| `nuget` | .NET | `dotnet restore --locked-mode` with a committed `packages.lock.json` next to every project that references packages |
| `composer` | PHP | `composer install` from a committed `composer.lock` |
| `bundler` | Ruby | `bundle install` in frozen mode (`BUNDLE_FROZEN=true`) from a committed `Gemfile.lock` |

## The rollup rule

The repo level is the lowest level among active components:

- An active component is an assessed component with at least 10% of changes over 90 days.
- A component joins or leaves the active set only after two consecutive audits on the same side of the line. From rubric 2026-11-alpha, a component the last audit didn't have joins at once.
- Components the audit can't assess, such as a Swift package or a Terraform module, never set the repo level. They keep their share of changes, and when more than 20% of changes are in them the report says "partial coverage".
- Scenarios never change a component's standard level or the repo level.
- With no component to assess, or at the read-only tier, there is no level at any tier: the report says "not assessed" and why. Checks blocked on this machine give an unproven result instead, with their reasons.
- The repo is unproven when every active component at the lowest level is unproven.
- The repo is undetermined when every active component at the lowest level is unproven or undetermined, and at least one is undetermined.

## Scenarios

A scenario swaps in its own Level 2 bar and is reported under each component it covers. Add one with `readiness init --scenario <id>` for every component, or after the scan with `readiness scenario add <id> --components a,b`.

- **First PR (`first_pr`):** the commands pass, agent instructions are accurate, and normal work needs no production access. Planted faults aren't needed.
- **Bug fixes (`bug_fixes`):** the commands pass, planted faults are caught, and normal work needs no production access. Accurate instructions aren't needed.
- **Features and refactors (`features`):** the same bar as the standard Level 2.
- **Repo-wide changes (`repo_wide`):** the bug-fix bar, plus pinned toolchain versions and a frozen install that reproduces the lockfile.

Use one when the team wants a specific kind of work judged, for example `bug_fixes` for a component whose instructions are still being rewritten.

## The roadmap

Every roadmap opens with "Name an owner for agent readiness" until one is recorded, even when an audit has no real results to plan from. Then, per component, the path follows the standard level:

1. **Reach Level 1:** fix the clean install, build and tests. The usual items: set up a service, remove a production credential from tests, pass registry credentials. A lockfile helps the install reproduce, and the Repo-wide changes scenario needs one at Level 2.
2. **Reach Level 2:** fix failing commands, make the tests catch planted faults, and fix stale instructions.
3. **Roll out:** for each component at Level 2, "Give agents work in <component>". Pick 3 to 5 real tasks, have agents run the verify skill before they push, and review as usual. The team decides who reviews agent PRs and what it watches.
4. **Give agents a way to drive the app (from 2026-12-beta, not scored):** for a component at Level 2 that is an app (a `start`, `dev`, `serve` or `preview` script, a start command or a web framework) with no Playwright, Cypress or WebdriverIO specs, verify skill, smoke script or terminal harness, "Give agents a way to drive <component>" follows "Give agents work in" it as a later step. A verify skill launches the app, checks it is ready, drives a real journey, keeps the evidence and cleans up, with a feature map of what a user can do. The step changes no level and closes once the drive-the-app signal finds a harness.
5. **Set Level 3 targets:** merge rate, first-time CI pass rate and the most change requests you accept, always compared with other PRs in the same window.
6. **Reach Level 4:** hold the targets for two consecutive windows while agent PR volume at least doubles.

Fixes a scenario needs but the standard level doesn't, such as pinned toolchains for `repo_wide`, stay on the roadmap as later steps and never become top items.

Each item records its expected outcome, a watch metric from the fixed set (opened, merged, first-time CI pass, changes requested, median days to merge, PRs that add a stray file, merged PRs by activity label and, from 2026-12-beta, merged PRs reverted within 14 days) and its baseline. The audit that closes an item records the date, and later audits fill in the observed value from the window after it closed.
