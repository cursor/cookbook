# What the audit supports

> Preview: agent-readiness 0.3 is pre-1.0; results and scoring may change.

A running list of the stacks and machines the audit has been checked on, and of what the scripts do with tools and files they recognize. The checks themselves are described in [checks.md](checks.md). Every entry sits in one tier and names the fixture (under `support/fixtures/` in the accelerator) or the pinned public repo that shows how the audit behaves on it. `scripts/lib/support.ts` holds the same list, and a test fails when the two drift apart.

- **Supported:** the audit installs, builds and tests it, and gives a level.
- **Not yet supported:** the scan recognises it and gives no level for it, because a specific piece is missing. The report says "isn't supported yet" with the reason, and links here.
- **Not assessed:** the scan lists it by name with its share of recent changes, and gives no level. The audit has no install, test or planted-fault support for it. For a machine, nothing has proved how the audit behaves on it.

A component outside the supported tier never sets the repo level. When it holds a share of recent changes, part 1 of the report says how much. The sections after the tiers say how supported tools, agent assets and services are handled: lint and format tools run check-only, vendored skills are skipped, and the environment draft starts Postgres and Redis. Anything not listed here hasn't been tried: the scan may not recognise it, so check part 5 of the report for what it found.

## Supported

| Id | Stack or machine | What the scan looks for | Notes | Proven by |
|---|---|---|---|---|
| `npm` | Node with npm | `package.json`, with `package-lock.json` for a frozen install | | `fixtures/healthy-node`, `sindresorhus/slugify@3b17b2e` |
| `npm-workspaces` | npm workspaces | `workspaces` in the root `package.json` | | `fixtures/monorepo-mixed`, `fixtures/sampled-scope` |
| `pnpm` | Node with pnpm | `pnpm-lock.yaml`, `pnpm-workspace.yaml` or a `pnpm@` pin | | `fixtures/standalone-nested-mixed`, `t3-oss/create-t3-turbo@8f945b7` |
| `yarn` | Node with Yarn 1 | `yarn.lock` from Yarn 1, or a `yarn@1` pin | | `fixtures/yarn-classic` |
| `pip` | Python with pip | `requirements.txt`, `pyproject.toml` or `setup.py` | | `fixtures/python-unpinned` |
| `uv` | Python with uv | `uv.lock` in a single project | | `encode/starlette@2745bbc` |
| `uv-workspace` | A uv workspace | `[tool.uv.workspace]` in a `pyproject.toml` | each member is a component; one frozen install syncs every member from the root uv.lock, with the dev group and any test group | `fixtures/uv-workspace` |
| `poetry` | Poetry | `poetry.lock`, or `[tool.poetry]` in `pyproject.toml` | the audit adds the Poetry that wrote poetry.lock to its Python image, from PyPI, and installs into .venv | `fixtures/poetry-only`, `python-poetry/cleo@fd264ef` |
| `bun` | Bun | `bun.lock`, `bun.lockb` or a `bun@` pin | the audit adds the pinned Bun to its Node image, from the npm registry | `fixtures/bun-lock`, `elysiajs/elysia@e037eca` |
| `yarn-berry` | Yarn 2 or later | a `yarn@2` or later pin, `.yarnrc.yml`, or a Berry `yarn.lock` | Corepack runs the pinned Yarn, or Yarn hands over to the yarnPath release; the install is immutable | `fixtures/yarn-berry` |
| `php` | PHP | `composer.json`, or `.php` files in a top-level folder | runs in the official Composer image whose PHP (8.5, 8.4 or 8.3) composer.json's require.php allows; extensions beyond that image's must be added by the repo's .cursor/environment.json | `fixtures/php-composer`, `symfony/demo@f42980c` |
| `ruby` | Ruby | `Gemfile`, or `.rb` files in a top-level folder | runs in the official Ruby image (3.2 to 4.0) the repo's .ruby-version, .tool-versions or Gemfile names; Bundler switches to the version Gemfile.lock was bundled with | `fixtures/ruby-bundler`, `Shopify/packwerk@31e5342` |
| `go` | Go | `go.mod`, or `.go` files in a top-level folder | a go.mod folder is a component, run in the first pinned golang image at or above its go line (the newest without one): `go build`, `go test`, and `go vet` where the repo runs it, with faults planted only in the module's packages that have tests | `fixtures/go-inventory`, `google/uuid@2d3c2a9` |
| `rust` | Rust | `Cargo.toml`, or `.rs` files in a top-level folder | a Cargo.toml folder is a component, and a workspace root covers every member (`--workspace`); it runs in the pinned rust image of the release its toolchain file names (the newest otherwise, with rustup adding any other channel): `cargo build`, `cargo test`, and `cargo clippy` where the repo runs it, with faults planted only in member source files that hold their own tests, or in every source file of a member tested only from tests/ | `fixtures/rust-pricing`, `BurntSushi/ripgrep@91f5d22` |
| `jvm` | Java or Kotlin on the JVM | `pom.xml`, `build.gradle` or `build.gradle.kts`, or `.java`, `.kt` or `.scala` files | | `fixtures/java-maven`, `fixtures/kotlin-gradle`, `spring-projects/spring-petclinic@500158f`, `mockito/mockito-kotlin@5969d27` |
| `dotnet` | .NET | `.sln`, `.slnx`, `.csproj`, `.fsproj` or `.vbproj`, or `.cs` or `.fs` files | | `fixtures/dotnet-xunit`, `fixtures/nested-apps-dotnet`, `fixtures/standalone-nested-mixed`, `fixtures/dotnet-ios-monorepo`, `TheAlgorithms/C-Sharp@6d3b02a` |
| `docker` | Docker | `docker info` | | `tests/fixtures.test.ts` |
| `no-container` | No container runtime on Linux or macOS | Docker doesn't answer, or the audit's container doesn't start | nothing runs outside a container without the user's yes: Level 1 is unproven on this machine, and the report says why | `fixtures/declared-image-missing-toolchain`, `fixtures/sudo-start`, `tests/safety.test.ts` |
| `host-mode` | Host mode on Linux or macOS, with --allow-host | the user said yes to running the repo's commands outside a container | only on the user's yes; the repo's commands run in a copy with a throwaway home and no account credentials, but can read this user's local files, so on a machine the audit doesn't detect as a disposable VM Level 1 can't be proved there | `tests/safety.test.ts` |
| `disposable-vm` | Host mode on a disposable machine | the machine shows one clear sign of a Cursor Cloud Agent VM, a container or a GitHub-hosted runner (the README lists them), which needs no --allow-host; or the user answered `readiness disposable --answer yes` when the audit couldn't tell | automatic where a clear sign shows, otherwise only on the user's yes; a pass there proves Level 1 and Level 2 when the machine shows a clear sign of a Cursor Cloud Agent VM, a container or a GitHub-hosted runner and cuts the tests' network (when the VM cannot cut the network, Level 2 is blocked and confidence is capped at medium) | `tests/proof-environments.test.ts` |

The frozen installs are `npm ci`, `pnpm install --frozen-lockfile`, `yarn install --frozen-lockfile` (Yarn 1) or `--immutable` (Yarn 2 or later), `bun install --frozen-lockfile`, `uv sync --frozen` and `poetry sync` (`poetry install --sync` before Poetry 2). The audit's images don't ship Bun or Poetry, so before the install it adds the version the repo pins, with the network on. Bun's version comes from `packageManager` or `engines.bun`, and Poetry's from the header of `poetry.lock`. When it can't add one, for example because the registry is blocked, the install is blocked on this machine rather than failed, and the report gives no level for it. A repo's own declared image never gets a tool added: one missing there is the repo's to add.

Container-mode Ruby verifies structural CI equivalence (pinned Ruby version, frozen `Gemfile.lock`, compatible `PLATFORMS`, matching `BUNDLED WITH`, isolated gem state, and matching CI setup) and reports undetermined when equivalence isn't proved; to run Ruby in host mode on a laptop or declared VM instead, use `--runtime none --allow-host`.

Java and Kotlin run in an Eclipse Temurin image of the JDK line the build pins (`.java-version`, the Maven release or the Gradle toolchain; the next LTS above it, 21 when nothing pins one), through the committed Maven or Gradle Wrapper, or in the `maven` or `gradle` image when there is none. A JDK another toolchain asks for beyond that one (a second Gradle `JavaLanguageVersion.of(N)` or `jvmToolchain(N)`, such as a test module's 17 next to a root's 21, or a Maven Toolchains or Surefire `jdkToolchain` version) is copied in from its pinned Eclipse Temurin image with the network on, before the install, and registered in Gradle's `org.gradle.java.installations.paths` and Maven's `toolchains.xml`, so no toolchain is downloaded once the network is off; the report's replay environment names each JDK added and the file that asked for it. Every JVM command sets `user.home` to the audit's home, so the Maven and Gradle caches sit in the same place whichever user the container runs as. Maven's build loads Surefire's test provider without running a test, and Gradle's install downloads every configuration's files, so the tests and planted faults run offline. C# runs in the .NET SDK image that `global.json` pins, or that the newest target framework needs; a folder with no test project (the test SDK, xUnit, NUnit, MSTest or TUnit) gets no test command. Before the install the audit adds what the image lacks, with the network on: the exact SDK `global.json` pins when the image's doesn't satisfy its roll-forward policy, the older .NET runtimes the test projects also target (such as net8.0 next to net10.0), and clang and zlib1g-dev for a NativeAOT project. When one can't be added, the commands that need it are blocked on this machine, not failed; a missing NativeAOT linker in the audit's image reads the same way. Builds that need more than the rubric's limits get a 20-minute command limit and a 45-minute component budget (`fixtures/java-maven`, `fixtures/kotlin-gradle`, `fixtures/dotnet-xunit`).

A repo with more than ten supported components is sampled: the ten with the largest share of recent changes are assessed (six under rubrics before 2026-11-beta), and the rest are listed with their share as left out. Part 1 says what the level doesn't cover, and confidence drops to medium (`fixtures/sampled-scope`).

On a large repo the scan has a time bound (`--budget-scan`, 3 minutes by default) and a streaming file bound (`--max-files`, 500,000 by default or `SA_READINESS_MAX_FILES`) with explicit telemetry whenever a tree hits the cap or skips git submodules, and the replay has `--budget-component`, `--budget-total` and `--resume` to continue interrupted multi-component runs without repeating completed components. To target one or more features, services, or subtrees inside a monorepo without scanning unrelated packages, pass repeatable or comma-separated `--scope <path>` (plus optional `--topic "<label>"` / `--intent "<label>"`) on `readiness init`, `readiness scan`, `readiness audit` or `readiness check`, or commit declared components in `.agent-readiness/policy.json` (with `path`, `include`, `exclude` and `inheritRoot`) or `.agent-readiness/components.json`. No command runs past what is left of the budget. A step the budget cuts off is blocked, not failed, whether it's the scan's secret check, an install, a test run or planted faults. So is an install that runs past its own 10-minute limit. Part 1's coverage line says what was sampled.

## Not yet supported

| Id | Stack or machine | What the scan looks for | Why not yet | Proven by |
|---|---|---|---|---|
| `yarn-berry-unpinned` | Yarn 2 or later with no version pin | Yarn 2 or later with neither a `packageManager` pin nor `yarnPath` | nothing says which Yarn to run: add packageManager to package.json or yarnPath to .yarnrc.yml | `tests/toolchains.test.ts` |
| `python-behind-root-package` | A Python app next to a root package.json | a root `pyproject.toml`, `setup.py` or `requirements.txt` beside a root `package.json` | the app and the root package share the root folder, which the audit installs once, with Node's package manager | `fixtures/python-behind-root-package`, `saleor/saleor@dfbf139` |
| `task-graph` | A package that needs a sibling package built first | a build or test that fails because a sibling workspace package's module is missing | the audit builds packages one by one, not in Turbo's or Nx's order | `fixtures/turbo-depends-on-build`, `spree/spree@cdd9a02` |
| `dotnet-windows` | A Windows-only .NET project | a solution or project folder whose every project is in the pre-SDK .NET Framework format, targets only .NET Framework (`net48`) or `-windows` frameworks, sets `UseWindowsForms` or `UseWPF`, or restores from `packages.config` | it needs Windows, since it targets .NET Framework or Windows (net48, a -windows framework, Windows Forms, WPF, classic ASP.NET or packages.config), and the audit's containers run Linux, so it's blocked on this machine rather than broken | `fixtures/dotnet-framework-windows`, `fixtures/dotnet-ios-monorepo`, `dotnet-architecture/eShopModernizing@63bc9ec`, `ShareX/ShareX@abb975d` |
| `xcode` | An Xcode app (iOS or macOS) | a `.xcworkspace` or `.xcodeproj` folder; it claims its folder before a `Package.swift` or a `Gemfile` (fastlane, CocoaPods) next to it | it needs macOS with Xcode, since only xcodebuild on a Mac builds and tests it, and the audit's containers run Linux, so it's blocked on this machine rather than broken | `fixtures/ios-xcode`, `fixtures/dotnet-ios-monorepo`, `kickstarter/ios-oss@2090757` |
| `windows` | Native Windows | `process.platform` is `win32` | the audit drives its container and host mode through bash; run it in WSL 2 | `tests/supported.test.ts`, `tests/safety.test.ts` |

A Python, PHP or Ruby app next to a root `package.json` is listed with its own share of changes. When the root package has no test script, it goes with that app and isn't assessed on its own either; the report says so, so the audit never says the repo "has no tests" because it looked only at release tooling. A sibling package that wasn't built first, and a network, TLS or proxy error or a package mirror's HTTP error during install or build, are reported as blocked, never as a repo defect.

A solution that holds both projects the .NET SDK builds on Linux and Windows-only ones is still assessed: its restore, build and test name the portable projects that no other portable project references, and each Windows-only project in its own folder is listed apart as `dotnet-windows` with its own share of changes, so it can neither fail the build nor take a planted fault. A component in `dotnet-windows` or `xcode` runs nothing; its reason in the report adds what its files say without running anything: which projects need Windows and why, whether `packages.config`, `packages.lock.json`, `Podfile.lock` or the Xcode project's `Package.resolved` pin its dependencies, and whether `.xcode-version` pins Xcode. An Xcode app's `Pods/`, `Carthage/` and `DerivedData/` folders are never components (`fixtures/dotnet-framework-windows`, `fixtures/ios-xcode`, `fixtures/dotnet-ios-monorepo`).

## Not assessed

| Id | Stack or machine | What the scan looks for | Notes | Proven by |
|---|---|---|---|---|
| `swift` | Swift | `Package.swift`, or `.swift` files in a top-level folder | | `fixtures/swift-package`, `apple/swift-argument-parser@38ca4ec` |
| `dart` | Dart | `pubspec.yaml`; a workspace's root `pubspec.yaml` lists its packages instead | | `fixtures/dart-packages`, `dart-lang/http@8c0d66a` |
| `elixir` | Elixir | `mix.exs`, or `.ex` and `.exs` files in a top-level folder | | `tests/discovery.test.ts` |
| `terraform` | Terraform | a folder of `.tf` files at any depth, the root module included | | `fixtures/terraform-modules`, `fixtures/monorepo-mixed`, `terraform-aws-modules/terraform-aws-vpc@b3abd6d` |
| `cpp` | C or C++ | a `CMakeLists.txt` or `meson.build`; `.c` and `.cc` files alone don't count, since a Node addon or Python extension holds them | the audit recognizes it and doesn't score it in this release, since builds vary too much between CMake, Meson and Make for one install and test rule | `fixtures/cpp-cmake` |
| `android` | Android | a `build.gradle` or `build.gradle.kts` that applies the Android plugin (`com.android.application` or `com.android.library`, by id, version catalog alias or buildscript classpath) | the audit recognizes a Gradle build that applies the Android plugin and doesn't score it in this release, since it needs the Android SDK, which none of the audit's images ships | `fixtures/android-gradle` |
| `podman` | Podman | `podman info` | not offered until a fixture run tests it: `--runtime auto` never picks it, and `--runtime podman` is refused | none yet |

A .NET repo with several root solutions is named after the solution that matches the repo's name, or after the repo, never after whichever solution sorts first.

Folders named `examples`, `samples`, `tests`, `bench`, `tooling`, `dev`, `scripts` and the like, and packaging or platform folders such as `HomebrewFormula`, `pkg` and `packaging`, are satellites: part 5 lists them, and they never become components while the repo has anything else to assess. That holds for the members of a uv workspace as for a Node workspace's. An `android` or `ios` folder is a satellite only when the folder holding it is a React Native, Capacitor or Flutter project (a `package.json` or `pubspec.yaml`); next to anything else, such as a .NET backend, it is a native app and a component of its own.

A project nested in a project of another kind is a component of its own when it has its own lockfile, such as a pnpm UI inside a Python package (`apache/airflow@619a787`). A workspace member whose test script only hands over to Cargo, Go, the .NET SDK, Gradle or Maven, on a manifest in the same folder, is a component of that language and tested its way (`langfuse/langfuse@c2557ba`). A root solution (`.sln` or `.slnx`) beside a root `package.json` is the .NET component, and the projects under it are its members, except a folder with a solution of its own (`dotnet/eShop@3c6e531`). With the Arcade SDK, a project named `*.Tests` is a test project, and a test project that also targets .NET Framework runs on its .NET target, since .NET Framework tests run only on Windows (`dotnet/command-line-api@1b0c04a`). A Django project with no pytest is tested with its `manage.py test`, from the folder that holds it (`netbox-community/netbox@4cfaa8f`). Where a Node image has no Corepack, as from Node 25, the audit adds it before a pnpm or Yarn install, and an exact Ruby patch the audit has an image for runs in that patch (`mastodon/mastodon@6c29cb4`).

## Lint and format tools run check-only

Lint and type-check commands run without their write flags, so they report problems instead of rewriting the copy the audit plants faults in. A script call such as `npm run lint` is inlined, including the package scripts it calls, and run with the package's binaries on `PATH` (`npm exec -c`, `pnpm exec`, `yarn exec`).

| Tool | What the audit runs instead |
|---|---|
| any tool | removes `--fix`, `--write`, `--fix-type`, `--unsafe-fixes`, `--apply` and `--apply-unsafe` |
| Biome | also removes `--unsafe` |
| Prettier | `--check` in place of `--write` or `-w` |
| Ruff | `ruff format --check` in place of `ruff format` |
| Black | `black --check` |
| isort | `isort --check-only` |
| dprint | `dprint check` in place of `dprint fmt` |
| SQLFluff | `sqlfluff lint` in place of `sqlfluff fix` |

Anything else that still changes the repo's files fails the commands condition ("it changed N files, so it rewrites code instead of checking it"), and the files are put back before faults are planted. A tool that only writes through a config file setting, such as a formatter configured to fix on run, is caught this way rather than by name.

## Vendored agent skills

Commands in a third-party skill copied into `.agents/skills`, `.claude/skills` or `.cursor/skills` are listed as skipped and never run, and the paths they name aren't checked, because they document that tool, not this repo. A skill counts as vendored when:

- `skills-lock.json` at the repo root lists it, as the `skills` CLI writes;
- a `LICENSE` file ships in its folder, or its frontmatter has a `license` field; or
- its frontmatter names a `source`, `repository` or `upstream`.

A first-party skill has none of these, and its commands are checked and replayed like any other instruction. The same skill reached twice, through a symlink or as an identical copy, is checked once. A skill folder symlinked to another, such as `.claude/skills/x` pointing at `.agents/skills/x`, is listed once as an agent asset, at the path git tracks.

## Services tests need

When tests fail because nothing answers on a local port, the report names the port, and names the service only when the test output does. The diagnosis still records the service usually on that port, Postgres (5432), MySQL (3306), Redis (6379), MongoDB, Elasticsearch, RabbitMQ, Kafka or Memcached, for remediation. `readiness draft-env --remediate` drafts install and start scripts for Postgres and Redis. It takes them from that diagnosis and from the images in a root `compose.yml` or `docker-compose.yml`, and starts them without Docker, since an agent's machine may have none. When the repo has a `.env.example`, the install script copies it to `.env` if there is none. `--service postgres,redis` replaces both lists.

| Service | Drafted by `draft-env` | Proven by |
|---|---|---|
| Postgres | yes: apt's `postgresql`, started and waited for with `pg_isready` | `fixtures/hidden-service`, `fixtures/compose-services` |
| Redis | yes: apt's `redis-server`, started and waited for with `redis-cli ping` | `fixtures/compose-services` |
| MySQL, MongoDB, Elasticsearch, RabbitMQ, Kafka, Memcached | no: diagnosed only | none yet |

The drafted install uses apt, so the audit proves it only where Debian's package mirrors are reachable.

## Mixed-language repos

Each assessed component runs in its own toolchain's image: a Python project with its own lockfile next to Node packages gets Python's image (with uv for a uv project), and a Node project with its own lockfile next to a Python root gets Node's. The repo-wide commands run in the repo's image. A repo that declares its environment in `.cursor/environment.json`, or a run given `--image`, runs everything in that one image, as the repo set it up. The report's replay environment lists each image and what ran in it (`fixtures/mixed-images`).

## Adding an entry

1. Add a fixture under `support/fixtures/` that shows the behaviour, or pin a public repo at a SHA.
2. Add the entry to the matching table here, in the same tier, with the same reason and proof, and to the code: a language's stacks live in its own file under `scripts/lib/languages/`, and machines and entries that span languages in `scripts/lib/support.ts`.
3. Moving an entry to **Supported** needs a fixture or repo whose audit gives the expected level.
