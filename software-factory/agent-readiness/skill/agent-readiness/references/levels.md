# Levels, the rollup rule and scenarios

> Preview: agent-readiness 0.3 is pre-1.0; results and scoring may change.

Every audit reports levels in three tiers, in the report, the seal, `report.json` and the history:

1. **The repo:** one rollup level, Level 0 to 4.
2. **Each app or component the scan finds:** one standard level, Level 0 to 4. Part 5 lists every component found, included or excluded, with the reason for each exclusion.
3. **Scenarios:** optional breakdowns for a kind of work, nested under the components they cover. They appear only when someone adds them.

## The scale

| Level | Name | Measured by | Means |
|---|---|---|---|
| 0 | Not bootable | audit | A clean checkout can't install, build and pass its tests. |
| 1 | Bootable | audit | A clean checkout installs, builds and passes every test, in a clean environment: a clean container, or a disposable machine the audit detects or the user declares when asked. |
| 2 | Verifiable | audit | Agents can check their own work offline: the tests pass with the network cut, per-component lockfiles reproduce (from 2027-01, D2=A), the commands pass with type-check (up to 3 directories) and lint canaries, calibrated planted faults are caught, the instructions are accurate, normal work needs no production access, and services/apps pass resettable local emulation, offline stubs, live boot smoke, and migrations/contracts (`exempt: library_component` for pure libraries). |
| 3 | Delegable | outcomes + audit | From 2027-01: Level 2 plus scored held-out Q6 real-change verification (`>= 10` tasks, 5 clean `HEAD` runs, change-level bootstrap bounds), Path A external-API contract fidelity, API breaking-change diff checks, programmatic blast-radius controls (`safety.blast_radius`), CI-at-`HEAD` parity, a `ci-attested` seal, a recorded owner, and 14-day agent PR revert rate within ceiling (`<= 5%`). Under 2026-12-beta and earlier: agent PRs meet the team's outcome targets over at least 20 agent PRs in a 30-day window (never fewer than 10). |
| 4 | Scalable | outcomes + ledger | From 2027-01: Level 3 held across two contiguous 28-day `ci-attested` windows anchored in `agent-readiness/history` with valid weekly rechecks, at least `2x` agent PR volume growth, Newcombe-Wilson control-group statistical parity (right-censored open PRs, stale open counted unmerged, bots/drafts/non-code filtered), review-capacity and 14-day revert guards, worktree/port isolation, and any optional sealed team targets (which never decide Level 3). Under 2026-12-beta and earlier: targets held over two back-to-back 30-day windows while agent PR volume at least doubled without change requests rising. |

An audit never claims Level 3 or 4 by itself. A condition the audit couldn't run counts as not met, and the report says "could be Level N" when that's the only thing missing. A condition blocked by a limit of the machine never counts against the repo.

**Unproven on this machine** is a result of its own, not Level 0: no Level 1 condition failed, and every one left was blocked here. The report names each blocked condition and its reason. With no container runtime, or a container that doesn't start, nothing runs outside a container unless the user allows host mode (`--allow-host`), so the result is unproven, with that reason. Host mode can't prove Level 1 either, on a machine that isn't disposable: it runs on whatever this machine has installed. On a disposable machine (one the audit detects from a clear sign, or one the user declares disposable when the audit asks), host mode proves Level 1 where the rubric lists `disposable_vm` under `proof.environments`; the report says it was proved there, and "with the network on", with confidence at most medium, when the VM couldn't cut the network for the tests; from the Nov 28 amendment of 2026-12-beta, Level 2 is then blocked there ("could be Level 2"), since whether the tests pass without the network is unproven. Before any repo command, the audit checks its own environment (the work tree is there and writable, commands run as the right user, git has an identity, and in a container the network goes down for the tests); when that self-check fails, every condition it would decide is blocked, never not met.

**Undetermined** (from 2026-12-beta) is a result of its own too, beside unproven: no Level 1 condition failed for a reason in the repo, and the audit couldn't decide one that wasn't blocked here. Level 0 needs a failure that is the repo's: an experiment showed it, or the step ran in an environment whose self-check passed and failed on its own terms. A failure the audit's own choices could explain is undetermined instead: a test runner missing after the audit's install, a system library missing from an image the audit picked, or an install that fails there without saying why. A component with test files and no test command the audit found is undetermined, not "no tests"; "no tests" needs no test command and no file matching the language's test-file rule. Each failed test run gets at most one experiment: one that failed with the network cut runs once more with it on, and when it passes the failure is the environment's, Level 1 holds "with the network on" and confidence is at most medium; one that failed because git is missing from an image the audit picked runs again once the audit adds git. The report names no level for an undetermined result, and says the one fact that settles it (`settleBy`): the command the tests run with (`readiness contract add`), the image the component builds in, or a rerun. Unproven is settled by another machine; undetermined by one fact about the repo.

**Offline tests** (from the Nov 28 amendment of 2026-12-beta, Level 2 and the bug-fix, feature and repo-wide scenarios): Level 1 "with the network on" no longer reaches Level 2. When a test run failed with the network cut and passed with it on, the audit runs it once more with the network cut. A second failure there means the tests need the network: the component is held at Level 1, and the condition cites the three runs. A pass there means the first failure was flaky, and a failure while a build tool fetched a dependency or plugin from a package registry (Maven Central, the Gradle Plugin Portal, npm, PyPI, NuGet, RubyGems, the Go proxy) is a gap in the install, not tests that need the network; both leave the condition undetermined. Where the machine can't cut the network, it is blocked. Planted faults still run with the network on when the tests need it, and their result says "planted with the network on".

The test command comes from the most authoritative source that names one: a command added with `readiness contract add`, then (for Node components, from 2026-12-beta) the test script a CI workflow's run step calls in the component's folder, narrowed to the one script in its chain that runs a test runner, then the manifest's test script, a task runner such as a Makefile target, and the language's convention. Each command in the contract carries its tier and source.

## A component's standard level

- **Level 1:** the frozen install, the build and every test pass in a clean environment: a clean container, or (from rubric 2026-12-beta) a disposable machine the audit detects or the user declares when asked.
- **Level 2:** Level 1, plus:
  - **Offline tests (`clean.offline`):** every test passes with the network cut.
  - **Per-component lockfiles (`lockfile`, from 2027-01, D2=A):** the component's frozen install reproduces its committed lockfile or pinned versions (Maven/Gradle fixed non-dynamic versions or lockfile; `.NET` `packages.lock.json` or exact pinned `PackageReference` / `Directory.Packages.props` with zero floating `*` or range versions). Under 2026-12-beta, `lockfile` gates only the `repo_wide` scenario.
  - **Commands & canaries (`commands`):** build, lint, type-check and test commands pass at `HEAD`. From 2026-12-beta a passing type-check must fail on a planted type error; from 2027-01 the type-check canary samples up to 3 distinct directories (`canary.typecheckDirs`) and a passing lint command must fail on a planted lint violation (`canary.lint`).
  - **Calibrated planted faults (`faults`):** from 2027-01, AR-01 calibrated batch-only sequential estimate (`strongLow: 0.5`, `strongRate: 0.65`, `weakHigh: 0.6`, `strongConfidence: 0.975`, `weakConfidence: 0.975`, `minDecided: 10`, `maxDecided: 30`, `maxPlanted: 40`, `batchOnly: true`), 25% fresh-salt slice with panel-overfitting warnings, persistent missed sites across audits, source-file reach counts, and stratified file sampling over route/handler/auth/DB files using core language-agnostic operators (D4=B). Under 2026-12-beta, the sequential estimate uses 40%/60%/70% bounds; earlier rubrics use fixed kill rates.
  - **Accurate instructions (`instructions`):** commands and code-span/link paths in agent-facing files (root and active assessed components) are accurate.
  - **No production access (`safety`):** no blocking secrets, unreviewed secret-like values in shipped code, production credential reads, or network-piped install hooks.
  - **Archetype-scoped local service verification (from 2027-01, D3=A):** for `service` and `app` components, four offline gates must pass: `service.emulated_deps` (two consecutive clean offline runs proving resettable state against local emulated backing services), `service.offline_stubs` (outbound external APIs stubbed locally with zero public egress), `service.boot_smoke` (real offline boot, readiness probe, at least one smoke path, zero-orphan teardown), and `service.migrations_and_contracts` (migrations from an empty emulated DB plus check-only OpenAPI/Protobuf/GraphQL/JSON Schema validation and drift). Pure libraries record `exempt: library_component`; CLI components are exempt from service runtime gates; genuinely ambiguous components remain `undetermined` with `settleBy` until declared in `.agent-readiness/policy.json`. Testcontainers-only repos run natively on trusted disposable cloud VMs/CI and report `blocked (nested_runtime_unavailable)` on laptops without mounting `/var/run/docker.sock`.
- **Level 1 per ecosystem:** what counts as a reproducible install depends on the package ecosystem, as the table below says. Level 1's clean install is that ecosystem's install passing in a clean environment, in the component's own toolchain image, with or without a lockfile. From 2027-01 (D2=A), each component's `lockfile` condition gates standard Level 2 as well as the `repo_wide` scenario; under 2026-12-beta it gated only `repo_wide`. Which stacks are supported is in [supported.md](supported.md).
- **Level 3 (`2027-01` scored Level 3):** requires Level 2, a recorded owner, a `ci-attested` seal (keyed HMAC or OIDC — local unkeyed seals cannot award Level 3), scored held-out `Q6` (`>= 10` evaluated production changes, survivorship-bias denominator over all production changes, non-qualifier sampling of 3 faults on up to 10 changes, 5 clean `HEAD` runs with flake rate `<= 10%`, change-level cluster bootstrap resampling, full-suite catch `>= 65%` / LB `>= 50%` and held-back catch `>= 50%` / LB `>= 35%`), Path A External-API Fidelity (D5=A contract-pinned local emulation and spec-drift verification, `api.external_fidelity`), API breaking-change diff checks (`api.breaking_diff`), programmatic blast-radius controls (`safety.blast_radius`: default branch protection, `CODEOWNERS` over sensitive paths, minimal CI job permissions & OIDC), CI-at-`HEAD` local-to-CI parity (`ci_at_head`), and the 14-day agent PR revert-rate ceiling (`<= 5%`, `revert_rate`). Optional sealed team targets never decide Level 3. Under 2026-12-beta and earlier, Level 3 is decided by the team's PR outcome targets over at least 20 agent PRs in a 30-day window (floor 10) plus a recorded owner (from 2026-12-beta's Nov 28 amendment), and reverts are reported only.
- **Level 4 (`2027-01` statistical ledger Level 4):** requires Level 3 anchored across two contiguous 28-day `ci-attested` windows in the `agent-readiness/history` ledger with valid weekly `ci-attested` rechecks, at least `2x` agent PR volume growth over the baseline Level 3 window (floor 20, absolute minimum 10), Newcombe-Wilson control-group statistical parity (95% confidence, 5% margin on merge rate, first-time CI pass rate, and change requests; right-censoring open PRs newer than p90 time-to-merge, counting stale open PRs as unmerged, filtering bots, drafts, and non-code PRs, adaptive 90d/180d lookback), review-capacity guard (merge latency ratio `<= 1.5x` / excess `<= 1.0d`, backlog ratio `<= 1.5x`, stale open rate `<= 15%`), 14-day revert-rate ceiling & parity gate, worktree/port isolation (`isolation`, promoted from informational), and optional `sealedTeamTargets` (verified by digest and evaluated only at Level 4). Under 2026-12-beta and earlier, Level 4 uses the streak rule over two back-to-back 30-day windows with `>= 2x` volume and non-rising change requests.

### Reproducible install by ecosystem

Each row comes from the ecosystem's file under `scripts/lib/languages/`, and a test fails when the two drift apart. Without the lockfile or pinned versions a row names, the install runs unfrozen: it can still pass Level 1, and the component's `lockfile` condition is reported as not met with the reason, which holds standard Level 2 under `2027-01` (D2=A) and the `repo_wide` scenario under `2026-12-beta`.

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
| `nuget` | .NET | `dotnet restore --locked-mode` with a committed `packages.lock.json` next to every project that references packages, or exact pinned `PackageReference` / `Directory.Packages.props` versions with zero floating `*` or range versions |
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

1. **Reach Level 1:** fix the clean install, build and tests. The usual items: set up a service, remove a production credential from tests, pass registry credentials.
2. **Reach Level 2:** fix failing commands, satisfy per-component lockfiles (`2027-01`, D2=A), make tests catch calibrated planted faults and type-check/lint canaries, fix stale instructions, and (for `service`/`app` components) pass offline emulation, stubs, boot smoke, and migrations/contracts.
3. **Roll out:** for each component at Level 2, "Give agents work in <component>". Pick 3 to 5 real tasks, have agents run the verify skill before they push, and review as usual. The team decides who reviews agent PRs and what it watches.
4. **Give agents a way to drive the app (informational, pure libraries exempt):** for a runnable `service`/`app` component at Level 2 with no Playwright, Cypress or WebdriverIO specs, verify skill with a concrete `Drive` section or feature map, smoke script or terminal harness, "Give agents a way to drive <component>" follows "Give agents work in" it as a later step. The step changes no level and closes once the archetype-aware drive-the-app signal finds a harness.
5. **Reach Level 3:** record an owner (in `.agent-readiness/policy.json` or via `readiness roadmap owner`), seal with a `ci-attested` key or OIDC identity, pass scored held-out Q6 (`--held-out`, `>= 10` tasks), Path A external-API contract fidelity, API breaking-change diff checks, blast-radius controls, CI-at-`HEAD` parity, and 14-day agent PR revert rate `<= 5%`. (Under `2026-12-beta` and earlier, set team PR outcome targets instead.)
6. **Reach Level 4:** anchor Level 3 across two contiguous 28-day `ci-attested` windows in `agent-readiness/history` with weekly `ci-attested` rechecks while agent PR volume at least doubles with Newcombe-Wilson control-group parity, review-capacity and revert guards, worktree/port isolation, and any optional sealed team targets.

Fixes a scenario needs but the standard level doesn't, such as pinned toolchains for `repo_wide`, stay on the roadmap as later steps and never become top items.

Each item records its expected outcome, a watch metric from the fixed set (opened, merged, first-time CI pass, changes requested, median days to merge, PRs that add a stray file, merged PRs by activity label and, from 2026-12-beta, merged PRs reverted within 14 days) and its baseline. The audit that closes an item records the date, and later audits fill in the observed value from the window after it closed.
