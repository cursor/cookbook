# Agent Readiness

> Preview: agent-readiness 0.3 is pre-1.0; results and scoring may change.

A Cursor skill that finds what would stop a coding agent in a repository, and helps fix the two things that matter most: a working environment and a way to verify changes.

![Part 1 of the 0.3.2 sample report in light mode: Level 1 of 4, scored Level 0 to 4 ladder, next move, three headline numbers, component table with inconclusive api faults, and recheck trend](docs/sample-report.png)

> Part 1 of [`examples/sample-report.html`](examples/sample-report.html), the sealed `0.3.2` HTML report (`Rubric 2027-01`) for a three-package monorepo fixture. The same sealed data is also written as Markdown and JSON.

It answers one question: what level is this repo at, and each app or component in it, and what are the top three things holding them back? Each of the three comes with a fix that can be proved and the outcome it should deliver.

It is not a gate to pass before you start using agents. When it finds no blocker, the report says so and recommends starting to delegate.

## Cursor Project workflow (default)

In Cursor Projects, `agent-readiness` runs as a guided 4-step workflow ([references/project-mode.md](skill/agent-readiness/references/project-mode.md)) coordinated across isolated Cloud Agent workers. Nothing in the audited repository changes during an audit; fixes and PRs happen only after explicit approval.

![Step 1 Cursor Project onboarding card rendered by render-onboarding.ts in light host mode](docs/project-onboarding-step1.png)

1. **Step 0: Silent read-only pre-flight.** Before running `readiness init`, the coordinator runs `readiness probe --json` (strictly read-only, zero `.agent-readiness/` writes) to measure tracked files, manifests, 90-day active `scopeCandidates`, and environment signals (deepening shallow clones read-only with `git fetch --shallow-since="95 days ago"` when needed for activity ranking). It packs the verified skill bundle as a single immutable content-addressed tarball (`internal/agent-readiness-<version>-<digest8>.tar.gz`, keyed by `RELEASE.json`) so cross-VM workers unpack to local `/tmp/` without FUSE directory moves or multi-file store writes, and creates one tracked outcome task.
2. **Step 1: Confirm scope and goal.** The coordinator renders a run-scoped deterministic inline HTML onboarding card via `scripts/render-onboarding.ts` (unique `--root-id`, plain human chips) and sends a 1 to 2 stop `SendMessage` question card: a 1-click confirmation card on small clean repos (`full_repo`), or a ranked multi-select `--scope` card (`allow_multiple: true`) on large or mixed-stack monorepos (`recommend_scope`).
3. **Step 2: Run clean audit on a cloud worker.** The coordinator writes `<store>/internal/worker-contract.md` pinning the repository URL, probed commit SHA, and bundle tarball path, then delegates execution to a dedicated Cloud Agent worker. The worker unpacks the bundle to local VM disk (`/tmp/agent-readiness-<version>-<digest8>/`), runs `init`, `scan` (pausing for a coordinator decision if `scanAdvisory` recommends `reinit_scope` or `narrow_component` before a long `replay`), `replay`, `outcomes`, `seal`, and `verify-seal`, copies the reports to the Project Library (`docs/`), and archives the sealed baseline as one immutable tarball (`<store>/internal/agent-readiness-runs/<audit-id>.tar.gz`).
4. **Step 3 and Step 4: Review grade and choose next step.** The coordinator renders the Step 4 progress card, links the sealed Markdown and HTML reports in `docs/`, summarizes the level and top blockers in plain words, and sends a `SendMessage` approval card backed by the baseline tarball: open a `.cursor/environment.json` setup PR, start guided remediation, open a PR committing the sealed baseline, re-audit another `--scope` or scenario, or stop at the Library report only.

Standalone IDE, CLI, and single-agent sessions skip `references/project-mode.md` and run the same CLI directly (see [Quickstart](#quickstart) below).

## Components

The coordinator or agent drives the CLI; the scripts produce every result and seal it.

```mermaid
flowchart TB
  user(["Engineer"]) -->|asks for an audit| agent["Cursor Project coordinator<br/>or standalone agent"]
  agent -->|Step 0 pre-flight| probe["readiness probe --json<br/>read-only size, scope and env clues"]
  agent -->|Step 1 visual| card["scripts/render-onboarding.ts<br/>inline 4-step progress card"]
  agent -->|Step 2 clean worker or local CLI| cli["readiness CLI<br/>scripts/readiness.ts"]

  subgraph scripts["Skill scripts: own every result"]
    scan["Scan + scanAdvisory<br/>components, assets, signals, safety"]
    contract["Verification contract<br/>install, build, lint, typecheck, test"]
    replay["Replay<br/>clean container or disposable VM,<br/>network off for tests"]
    faults["Planted faults + canaries<br/>do tests, lint and typecheck catch them?"]
    score["Score<br/>levels from Rubric 2027-01"]
    seal["Seal<br/>digest of scripts and rubric"]
    scan --> contract --> replay --> faults --> score --> seal
  end

  cli --> scan
  replay <--> runtime[("Docker, or a disposable VM")]
  rubric[["rubric/2027-01.json"]] -.-> score
  prs[("Agent PRs via gh or origin<br/>external-systems tier")] -.-> score
  agent -.->|picks narration IDs| seal
  seal --> report["report.html, report.md, report.json<br/>.agent-readiness/latest/"]
  seal --> roadmap["roadmap.json and history archive"]
```

## How it works

- **It scores only what it ran.** Scripts install, build and test the repo in a clean container or detected disposable VM, plant faults its tests should catch, plant type errors (up to 3 directories) and a lint canary, and replay every command in AGENTS.md, rules, skills and the README. The presence of a file never passes a check.
- **The agent can't grade its own work.** The skill's scripts create the evidence, choose the planted faults, compute every level and seal the audit with a digest of the scripts and rubric. The agent picks the scope, explains the result and stops. The seed and where faults were planted stay outside the repository until the seal, and a hand edit to the draft audit is refused at the next step. In CI, `SA_READINESS_SEAL_KEY` keys the seal (or `SA_READINESS_OIDC_TOKEN` provides CI OIDC attestation), and wherever the key is set `verify-seal` accepts only keyed seals. The key never reaches the repo's code. Treat a `ci-attested` seal from CI as the production result.
- **What an unkeyed local audit guards, and what it doesn't.** Without `SA_READINESS_SEAL_KEY` the seal is a plain digest of the audit. It shows an edit made after the seal, and every step refuses a draft edited by hand or one whose temp folder is gone. It doesn't stop anyone who can run the scripts from editing them and resealing, from committing a waiver or a `.agent-readiness/policy.json` (or legacy `config.json`) entry under any name (the `by` field is typed, not checked; `readiness diff` and part 2 of the report flag every change to either file), or from faking a sign of a disposable machine. The report says where each command came from, so a guessed or overridden command is visible, but no unkeyed seal proves who ran the audit or that nobody intervened.
- **Honest verdicts: `undetermined` beside `unproven`.** Every step resolves to passed, failed, blocked, undetermined or not run. "Failed" means a repo defect with grounds; "blocked" means a machine or access limit; "undetermined" means no Level 1 check failed but a deciding check could not be settled (such as a zero-test run or an inconclusive planted-fault sample). An undetermined or unproven result names no false Level 0 and says what settles it.
- **Levels follow the work, in three tiers.** The repo gets one rollup level. Each app or component the scan finds gets one standard level, and part 5 of the report lists every component included or left out, with the reason. Scenarios, such as bug fixes or repo-wide changes, are optional breakdowns nested under the components they cover, present only when someone adds them. A monorepo can be at Level 2 in one package and not bootable in another.
- **The rollup rule is explicit.** The repo level is the lowest standard level among active components: the assessed ones with at least 10% of changes over 90 days, where a component joins or leaves that set only after two audits on the same side of the line. Components the audit can't assess never set it, and scenarios never change it. With no real check result there is no level at any tier. See [references/levels.md](skill/agent-readiness/references/levels.md).
- **It keeps score over time.** A roadmap with stable item IDs, a weekly `ci-attested` recheck (`readiness recheck`), `readiness diff` regression checks (weakened tests and net-new inline lint/type suppressions), and agent PR outcomes against other PRs show whether fixes paid off. Under rubric `2027-01`, the 14-day agent PR revert rate (`<= 5%`) gates Levels 3 and 4 alongside statistical control-group parity and ledger continuity.

| Level | Name | Measured by |
|---|---|---|
| 0 | Not bootable | audit |
| 1 | Bootable: a clean checkout installs, builds and passes every test | audit |
| 2 | Verifiable: offline tests pass, per-component lockfiles reproduce, commands pass with type-check (up to 3 dirs) and lint canaries, calibrated planted faults are caught, instructions are accurate, normal work needs no production access, and services/apps pass offline emulation, stubs, boot smoke and migrations/contracts | audit |
| 3 | Delegable: Level 2 plus scored held-out Q6 (`--held-out`, `>= 10` tasks), Path A external-API contract fidelity, API breaking-change diff checks, programmatic blast-radius controls, CI-at-`HEAD` parity, a `ci-attested` seal, a recorded owner and 14-day revert rate `<= 5%` | audit + outcomes |
| 4 | Scalable: Level 3 held across two contiguous 28-day `ci-attested` windows in `agent-readiness/history` with weekly rechecks while agent PR volume at least doubled with Newcombe-Wilson control-group parity, review-capacity and revert guards, worktree/port isolation and any optional sealed team targets | outcomes + ledger |

An audit never claims Level 3 or 4 without `ci-attested` evidence (keyed HMAC via `SA_READINESS_SEAL_KEY` or CI OIDC via `SA_READINESS_OIDC_TOKEN`) and external-systems verification (`--held-out` plus `--tier external-systems`). Optional team targets apply only at Level 4 under `2027-01` (legacy `2026-12-beta` audits continue to render with their historical experimental Level 3 and 4 rules).

### What `0.3.2` adds on `Rubric 2027-01`

`0.3.2` keeps `Rubric 2027-01` scoring unchanged while adding the Project-first workflow and four non-gating diagnostics:

- **Cursor Project entry point, `readiness probe --json`, `scanAdvisory`, and `scripts/render-onboarding.ts`:** fast read-only pre-flight before `init`, deterministic inline onboarding cards, post-`scan` scope/component advisories before `replay`, and immutable tarball bundle and baseline archiving for cross-VM workers.
- **`service.boot_smoke` readiness-reuse warning and upgraded `drive_app`:** `service.boot_smoke` emits an informational warning when a smoke check only reuses the readiness probe HTTP URL instead of exercising a separate smoke path; `drive_app` recognizes `.agent-readiness/policy.json` `driveCommand`, `anydev`-style unified driver CLIs, `control-ui`/`control-cli` harnesses, and offline capture readiness; and `readiness draft-skill` writes a concrete `## Drive` template.
- **Inline suppression hygiene (`suppression_hygiene`) and `readiness diff` warning:** counts inline lint and type suppressions and density per 1,000 product source lines (informational), and emits a non-gating `readiness diff` warning when commits add net-new suppressions in product code.
- **Always-loaded instruction context budget (`instruction_context_budget`) and Level 4 review-capacity pointer:** totals always-loaded words across Cursor-loaded root instruction files and explicit `alwaysApply: true` `.cursor/rules/` files (deduplicated), and adds a Level 4 rollout roadmap pointer (`walkthrough-artifacts`, `control-ui`, `control-cli`, `verify-<app>` feature maps) when a Level 3+ component trips the review-capacity guard.

## Requirements

- **Node.js 22.14 or later** (type stripping; no runtime npm dependencies for the skill itself).
- **Docker** to prove Level 1 in a clean container. Podman isn't offered until a fixture run tests it. Without a container runtime the result is unproven on laptops. `--allow-host` runs the repo's commands in a scrubbed throwaway copy on the host instead; that copy can still read local files, so it is not a sandbox and needs the user's approval.
- **Or a disposable machine.** On an auto-detected disposable cloud VM or CI runner, scrubbed clean-replay checks prove Level 1 (and Level 2 when network isolation is available) automatically without requiring `--allow-host`. The audit classifies machines in one of three ways:
  - **Detected** from one clear sign, which the report names: a Cursor Cloud Agent VM (`CURSOR_AGENT=1` with a cloud agent pod cgroup, `pod-*` in `/proc/1/cgroup` or a `cursor-agent` segment in `/proc/self/cgroup`, falling back to `unclear` if the runtime changes, or the explicit `CURSOR_CLOUD_AGENT=1` opt-in), a container (`/.dockerenv`, `/run/.containerenv`, or a container runtime's cgroup for process 1), or a GitHub-hosted Actions runner. These trusted disposable environments run automatically with scrubbed env and network isolation (`unshare -rn`) where supported.
  - **Asked** on any other Linux machine, such as a VM that only reports a hypervisor, WSL 2, a self-hosted runner or a plain Linux box. The agent asks the user once: "Is this machine disposable, safe for the audit to run repo code on?" A yes, recorded with `readiness disposable --answer yes --note "<their words>"`, is sealed with the audit, and the report says the machine was declared disposable by the user. The agent never answers it itself, and the command enforces that: it records a yes only when the person types yes at this machine's terminal (read from the terminal, not stdin), so with no terminal, as in an agent's shell tool, the user runs the command in their own. A no needs no confirmation, since it only takes proof away.
  - **Neither:** without an answer, after a no, or on macOS, host mode requires `--allow-host` and Level 1 stays unproven on that machine.

  One sign, or one answer, is easy to fake, so the report always says how the machine was found disposable. Every row from it reads "ran on a disposable VM", never "clean container": the machine is proved as provisioned, with its preinstalled tools and running services. Nobody may be there to answer a cloud agent, so give the yes in the request ("you may run this repo's commands on this VM"); the report's "About this report" quotes the recorded yes, or says none was recorded. The tests run with the network cut where the machine allows it; where it doesn't, the report says Level 1 was proved with the network on.
- **Large monorepos get a sampled level (or use `--scope`).** At most ten components are assessed per audit. They run one after another, within 15 minutes each and 60 in all, so the later ones can be cut off. Run `readiness probe --json` first to inspect active `scopeCandidates`, or use `--scope <path>` to target specific subtrees. When no component holds 10% of the changes, the largest one sets the repo level. Building packages in Turborepo or Nx dependency order isn't supported, so a package that needs a sibling built first is blocked. File listing stops at 50,000 files, and Bazel, Pants and Buck workspaces aren't recognised. The report says "sampled" and "partial coverage" when this applies; [supported.md](skill/agent-readiness/references/supported.md) has the details.
- Before any repo command, the audit checks its own environment: the work tree is there and writable, commands run as the right user, git has an identity, and in a container the network goes down for the tests. When that self-check fails, every check it would decide is blocked, never counted against the repo.
- Offline and air-gapped hosts: the audit pulls its base images by pinned digest (the list is in `skill/agent-readiness/scripts/lib/images.ts`), and for some stacks adds tools from the network as it sets up: Bun from npm, Poetry from PyPI, git and python3-venv from apt, and a pinned .NET SDK through Microsoft's install script. An offline audit works when those images are already in the runtime's cache and the stack needs none of those additions; otherwise the step that needed the network is blocked, never counted against the repo. `--image <ref>` replays on an approved internal image, but it forces that one image for every component, so a mixed-language repo needs one image with every toolchain. Pass `--registry-env` for named install credentials (names are recorded; values never are). Tests always run with networking off. Sample reports under [examples/](examples/) open offline (HTML is self-contained: inline CSS and SVG, no scripts, nothing fetched).

## Quickstart

Check the Node version first. The skill needs 22.14 or later and stops with a message on anything older:

```bash
node -e 'const [a, b] = process.versions.node.split(".").map(Number); if (a < 22 || (a === 22 && b < 14)) { console.error(`Node ${process.versions.node}: agent-readiness needs 22.14 or later`); process.exit(1); }'
```

Copy the skill into the repository you want to audit, from that repository's root (or install the standalone plugin in [plugin/README.md](plugin/README.md) so no skill files are vendored into the repo):

```bash
git clone --depth 1 --branch agent-readiness-v0.3.2 https://github.com/cursor/cookbook /tmp/cookbook
git -C /tmp/cookbook rev-parse HEAD    # the commit the release tag points to: note it, it's your pin
mkdir -p .cursor/skills
cp -R /tmp/cookbook/software-factory/agent-readiness/skill/agent-readiness .cursor/skills/
```

**Installing for other agent clients.** The skill follows the portable Agent Skills layout (`SKILL.md` with `name: agent-readiness` matching its folder name), and the audit scripts automatically exclude copies in `.cursor/skills/`, `.claude/skills/`, and `.agents/skills/` from asset inventories, change shares, and secret scans:

| Client | Install path |
|---|---|
| Cursor | `.cursor/skills/agent-readiness/` |
| Claude Code | `.claude/skills/agent-readiness/` |
| Agent Skills standard (`.agents/`) | `.agents/skills/agent-readiness/` |

For `.claude/skills/` or `.agents/skills/`, copy the same folder from `/tmp/cookbook` into that directory instead:

```bash
# Claude Code
mkdir -p .claude/skills && cp -R /tmp/cookbook/software-factory/agent-readiness/skill/agent-readiness .claude/skills/

# Clients reading .agents/skills/
mkdir -p .agents/skills && cp -R /tmp/cookbook/software-factory/agent-readiness/skill/agent-readiness .agents/skills/
```

Any skills folder your agent reads works. The skill carries its own `package.json`, so it runs whatever module type the repo's `package.json` sets. Copy the whole folder: the seal checks a digest of the scripts, rubric and `package.json`. If you copy the skill into `.cursor/skills/` (or `.claude/skills/` / `.agents/skills/`), ignore that folder in your host repository's linter config (for example, add `.cursor/**` to `ignores` in an ESLint 9 flat config) so host lint rules do not lint vendored skill scripts or tempt edits that invalidate `scriptsDigest`, or install via the standalone local plugin path in [plugin/README.md](plugin/README.md) so no skill files are copied into the repository at all. Commit the copy with the commit hash `rev-parse` printed in the message, and use that same hash as `SA_ACCELERATOR_REF` in the [example CI workflows](support/examples/github-workflows/), so CI runs and verifies the release you copied. The clone takes the release tag that `skill/agent-readiness/RELEASE.json` names; pin the commit it points to rather than a branch or the tag, since a commit can't move.

**License.** The standalone [agent-readiness plugin](plugin/) is licensed under the [MIT License](plugin/LICENSE) (`MIT`, aligned with [cursor/plugins](https://github.com/cursor/plugins)); the parent `cursor/cookbook` repository root doesn't carry a repository-wide license file yet.

Then ask your Cursor Project coordinator or standalone agent in that repo: "Run an agent readiness audit." To see one kind of work broken out, ask for it, for example "and break out bug fixes for web".

### CLI walkthrough (standalone Linux and macOS)

From the repository root, use the POSIX launcher (it picks the right Node 22.14 to 22.17 vs. 22.18+ flags automatically; pass `<command> --help` for per-command options and examples):

```bash
# 1. Strictly read-only pre-flight before init (no .agent-readiness/ writes)
.cursor/skills/agent-readiness/scripts/readiness probe --json

# 2. Fast unsealed local check (60-120s inner loop, never writes .agent-readiness/)
.cursor/skills/agent-readiness/scripts/readiness check

# 3. Full one-shot sealed audit
.cursor/skills/agent-readiness/scripts/readiness audit --tier local-exec
```

For step-by-step control (the flow Cloud Agent workers and monorepo audits use), run `init`, `scan`, `replay`, and `seal` separately so you can inspect `scanAdvisory` in `readiness scan` / `readiness status --json` before committing to a long replay, then compare sealed runs with `readiness diff`:

```bash
.cursor/skills/agent-readiness/scripts/readiness init --tier local-exec
.cursor/skills/agent-readiness/scripts/readiness scan
.cursor/skills/agent-readiness/scripts/readiness status --json   # check scanAdvisory (reinit_scope or narrow_component)
.cursor/skills/agent-readiness/scripts/readiness replay          # or --component <id> / --resume
.cursor/skills/agent-readiness/scripts/readiness seal
.cursor/skills/agent-readiness/scripts/readiness verify-seal
.cursor/skills/agent-readiness/scripts/readiness diff            # level changes, weakened tests, net-new suppressions
```

To target specific monorepo subtrees or a semantic change goal, pass repeatable `--scope` and `--topic`:

```bash
.cursor/skills/agent-readiness/scripts/readiness audit --tier local-exec \
  --scope services/billing --scope libs/db --topic "Notification updates"
```

On Windows (or when invoking Node directly), run `scripts/readiness.ts` with `node`:

```bash
node --experimental-strip-types --no-warnings .cursor/skills/agent-readiness/scripts/readiness.ts audit --tier local-exec
```

The audit reads the committed tree only: it checks out the recorded commit into a temporary folder with its own standalone `.git` preserving the source checkout's history, tags, local branches, and default `origin/*` tracking refs (without copying `.git/config`, remote credentials, hooks, or untracked/dirty files), plus any submodules and Git LFS files this checkout already has. On a shallow clone it says so, since change shares then come from the commits the clone has; run `git fetch --shallow-since="95 days ago"` or `git fetch --unshallow` first for the full 90-day window.

**Optional: the shell guard.** `readiness guard install` adds a shell hook to `.cursor/hooks.json` and keeps that file out of git (through the checkout's `info/exclude`, which works in a worktree too), so an audit never counts it as one of the repo's agent assets. It enforces only while an audit's session is open: from `readiness session start`, or `init`, until the seal, `readiness session end` or the session's expiry four hours after its last step. In a session it refuses the repo's own install, build and test commands on this machine until the user's yes is recorded with `readiness allow-host`, and at any time once the draft is open, and it refuses reads of the draft's records and of the audit's planted faults in its temp folder; outside a session it refuses nothing, so the repo works as before once the audit is sealed. A `.cursor/hooks.json` the repo already commits is left alone, and the command prints the hook to add. New agent sessions on this machine load it. Because the hooks file stays out of git, a Cursor cloud agent, which starts from the committed tree, never loads it (use the standalone `plugin/` package for plugin-native `${CURSOR_PLUGIN_ROOT}` Shell Guard hooks). `readiness guard uninstall` puts `.cursor/hooks.json` and the exclude file back as they were, byte for byte when nothing else in the file changed, and `readiness guard status` runs the hook once to say whether it answers, and whether it is enforcing.

**Leftovers.** `init --force` and the seal remove the abandoned draft and its temporary tree. An audit that is stopped (Ctrl-C, a shell timeout, a cancelled CI job) removes its containers, its temporary copies and its host-mode home on the way out, and each container ends on its own once the budget and its setup time have passed. Anything a killed audit still left is removed by the next `init`, `replay` or `recheck` on the machine, whatever its age. The base images the audit pulled, often several gigabytes, stay in Docker's image cache for the next audit; `docker image ls` lists them and `docker image rm <image>` removes one. `readiness cleanup` removes what a crashed audit left: this repo's drafts no session holds, and the temporary folders and containers audits name as theirs once they are older than a session; `--images` also removes the images built from a repo's declared environment.

**Repo policy and command overrides (`.agent-readiness/policy.json`).** A maintainer can commit `.agent-readiness/policy.json` (read strictly from `HEAD`, validated with `readiness validate .agent-readiness/policy.json --kind policy`) to declare component archetypes, `owner`, `outcomes` window/revert settings, local sidecar `servicesFile`, `readinessProbe`, `driveCommand`, `externalApis`/`contractPath`, `sandboxSkipTags`, or command overrides with a reason and reviewer. Legacy `.agent-readiness/config.json` command overrides remain supported; "About this report" lists active overrides and `readiness diff` flags changes to either file. See [references/report.md](skill/agent-readiness/references/report.md#command-config).

**A finding is a false positive?** A maintainer lists it in `.agent-readiness/waivers.json`, committed to the repo, with a reason and a reviewer. Only instruction and safety findings can be waived, never a Level 1 check; waived findings are listed in part 5. The format is in [references/report.md](skill/agent-readiness/references/report.md#waivers).

## Reading the report

`.agent-readiness/latest/` holds the report three ways, all from the same sealed data: `report.json`, `report.md`, and `report.html`, a self-contained page that opens offline and in light mode, with a dark-mode switch in its header, and prints in light. Both views run in the same order, five parts and a closing note:

1. **Where am I now.** Only what the reader acts on: a notice when something needs doing, the level and what changed (including baseline and last-audit deltas), the agent's one-message headline, the next move with what it unlocks, the level ladder (Levels 0 to 4 scored under `2027-01`; legacy `2026-*` audits mark Levels 3 and 4 experimental), three numbers compared with the next level, for a monorepo each component with its level, change share, trend and what holds it, unowned code share, and the folded "What this audit assumed" block.
2. **Have I improved.** What changed since the last audit: level changes, conditions now met or now failing, checks that flipped, weakened-test and suppression regression flags, and the steps closed. A first audit says so.
3. **What moves the needle next.** The one ask, what the next level still needs, at most three gaps, and each step (numbered as in the roadmap) with its risk rating, what it unlocks, its effort, the evidence behind it and when it's done.
4. **Roadmap to the max level.** The steps for each level up to Level 4, and the ones that serve every level.
5. **Audit details.** The measures, coverage and history, exact steps, every check with why it matters and its evidence (including `service.boot_smoke` warnings), levels by component with any scenarios nested under each, the repo level and its rule, agent PR outcomes, agent assets and their authors, informational signals (`instruction_context_budget`, `suppression_hygiene`, `drive_app`, `flaky_tests`), and the evidence log.
6. **About this report.** Provenance, the seal status and eval-mode notes.

![Part 5 informational signals table from the 0.3.2 sample report showing always-loaded instruction context budget, inline suppression hygiene, drive_app, and flaky test reruns](docs/sample-report-signals.png)

`report.json` (schema `agent-readiness/report@1`) is the view model. The markdown, the HTML page and any other renderer are views of it. See [references/report.md](skill/agent-readiness/references/report.md). Example sealed reports sit under [examples/](examples/).

## Records

- **On main:** `.agent-readiness/roadmap.json` (the ordered path, owner and optional Level 4 targets) and `.agent-readiness/latest/` (the latest report). One small commit per audit.
- **On the `agent-readiness/history` branch, or CI artifacts:** the sealed `audits/<id>/` folders and `history.jsonl`, one line per audit and recheck. `readiness history push --push` writes them; the scheduled recheck appends there only.
- **In a Cursor Project store:** `<store>/docs/readiness-report.{md,html}` for reading in the Library, and `<store>/internal/agent-readiness-runs/<audit-id>.tar.gz` as the immutable baseline archive for later setup PRs, baseline PRs, or remediation workers.

Redaction runs before every write, and a final secret scan blocks anything bound for history.

## Fixing what it finds

Say "fix the primary blocker" (or choose remediation on the Step 4 approval card in a Cursor Project). The skill then loads [remediate.md](skill/agent-readiness/remediate.md), iterates locally with `readiness check`, and proves each committed fix with a sealed audit:

- **An environment setup:** install and start scripts and a `.cursor/environment.json` that uses only `name`, `install` and `start`, proved by a new audit in a clean container. Committing the file doesn't configure Cloud Agents by itself; a team admin points the environment at it.
- **A verify skill:** `.cursor/skills/verify/SKILL.md`, written by `readiness draft-skill` from commands the audit ran and saw pass, with a failure playbook from failures the audits observed and a `## Drive` section template pointing to non-health flows, `verify-<app>/features/*.md` feature maps, and companion proof skills (`control-ui`, `control-cli`, `walkthrough-artifacts`). It refuses commands the audit didn't run.

Tests added to catch planted faults are proved against a fresh set of faults the fixing session never saw.

## Enterprise repos

- **Private registries:** `--registry-env NPM_TOKEN,PIP_INDEX_URL` passes named variables to the install, and repeatable `--registry-file ~/.npmrc` (plus `pip.conf`, `.netrc`, `settings.xml`, `NuGet.Config`) mounts private registry config files read-only inside the clean environment. Names are recorded and secret values never are; `readiness rerun --registry-file ... --registry-env ...` retries a blocked component without starting over. Without credentials, a 401 reads "registry credentials not provided", and a "not found" for a scoped npm package or from an internal Maven, NuGet, Python or Go registry says the package looks private and to pass its credential.
- **Network:** tests run with networking off after the install (using `--internal` sidecar networks for local emulated backing services). Container runs block cloud instance metadata endpoints (`169.254.169.254` and `fd00:ec2::254`) during installs and strip secret-named environment variables even under `--inherit-env`. In host or disposable-VM mode, services started for the audit are tracked and torn down with zero-orphan verification when the replay ends.
- **Base images:** `--image <ref>` replays on an approved internal image. A repo-declared `.cursor/Dockerfile` in `environment.json` is built and used. An image the machine doesn't have yet is pulled first, with its progress on stderr, for up to 30 minutes (`SA_READINESS_PULL_MINUTES` sets the limit).
- **No container runtime:** nothing runs and the result is unproven on this machine, unless `--allow-host` lets the replay use a fresh copy on the host, and then part 1 says Level 1 can't be proved on that machine, except on a disposable machine the audit detects or the user declares when asked, where it can. A tool the host lacks, and every step behind it, is reported as blocked on this machine, never as a repo defect, and commands that use `sudo` are listed by the safety check and never run on the host. When nothing produced a real result, the report gives no level and says why.
- **Budgets:** `--budget-component` and `--budget-total` (15 and 60 minutes). The total covers the instruction replay too. Anything cut off counts as not run.
- **Memory and disk:** each container gets three quarters of the memory Docker reports, between 2 and 16 GiB; `--memory <MB>` sets it. A build or test the memory limit or a full disk stops is blocked on this machine, with how to raise the limit, never the repo's failure.
- **Temp folder and disk:** the audit works in the system temp folder (`TMPDIR` moves it, for example to a larger disk; on some Linux distributions `/tmp` is in memory). At its peak it holds about two copies of the committed tree (hardlinking immutable `.git/objects/pack/*` files on the same filesystem so packfiles aren't duplicated) plus every dependency the install brings in. Before each copy it checks the free space against the tree and `.git/objects` size, falling back to a one-commit shallow export if full history won't fit, and stops with what it needs if even that doesn't fit. On a blobless partial clone (`--filter=blob:none`), the checkout keeps a one-commit fetch so historical blobs aren't lazily pulled over the network, and the size check is skipped since git can't give sizes without that fetch.
- **Write-mode lint:** lint and type-check run check-only, without `--write` or `--fix`, and lint runs before the build, so the audit doesn't rewrite the copy it plants faults in. See [supported.md](skill/agent-readiness/references/supported.md).

## Permission tiers

| Tier | Runs repo code | Reads forge PRs and CI |
|---|---|---|
| `read-only` | no | no |
| `local-exec` (default) | in a clean container or scrubbed copy | no |
| `external-systems` | yes | PR outcomes and CI parity through `gh` or `origin`, published release manifest |

Repo commands get an allowlisted environment: `PATH`, a temporary `HOME` and isolated package caches. `--inherit-env` passes the user's environment and should only be used with their approval.

## Develop and validate

```bash
npm ci
npm run check   # typecheck and unit tests; fixture audits need Docker
```

Maintainer evals, fixtures, baselines, goldens, labels, sample regeneration, release-gate tooling and example CI workflows live under [support/](support/). See [support/README.md](support/README.md). Rules for changing the skill, its tests and its tooling are in [AGENTS.md](AGENTS.md).
