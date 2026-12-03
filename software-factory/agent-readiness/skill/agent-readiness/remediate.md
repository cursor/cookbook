# Remediate: fix a readiness blocker and prove it

Read this only when the user explicitly asks you to fix something, for example "fix the primary blocker" or "set up the environment for agents". An audit never remediates on its own.

The rules in [SKILL.md](SKILL.md) still hold. You don't decide that a fix worked: a new audit or a recheck does.

## Before you start

1. Take the step the user named, or the first step under "What moves the needle next" in `.agent-readiness/latest/report.md` (it is also part 1's "Next move"). Read its "Why it matters", "Done when" and steps in part 5.
2. Work on a new branch. The audit reads the committed tree of HEAD, so a fix only counts once it's committed.
3. If the item lists a decision ("Decision needed: ..."), ask the user before acting on it, unless they already gave the answer.
4. Don't run the repo's tests, build or install in your shell, not to see a failure the user reported and not to check your fix (SKILL.md rule 2). Find the cause from the failing test, the commits since the last audit (`git log`, `git show`) and the last report. The new audit's replay runs the commands in a clean container; if it still fails, `readiness status` shows the failing evidence. Running them on this machine first needs the user's yes, asked once as rule 2 says.
5. When a commit since the last audit broke a test that audit passed, and the user asks to get back to the level, restore the behaviour the test checks. Don't stop to ask whether the code or the test is right; in your reply, say that if the new behaviour was intended, the fix is to change the test to match it (never to skip it), and that a new audit proves either.

## The environment setup contract

For an item about install, build or test setup in a clean checkout, such as "Set up the service the tests expect on port 5432 for agents in api", produce committed setup files that a clean container can run:

1. `readiness draft-env --remediate` writes:
   - `scripts/agent-install.sh`: system packages, then the repo's frozen install. Safe to rerun.
   - `scripts/agent-start.sh`: starts local services and waits until they're ready (for Postgres, until `pg_isready` answers). Safe to rerun.
   - `.cursor/environment.json` with only `name`, `install` and `start`. The schema rejects other fields, so add nothing else.
   - With `--dockerfile`, also `.cursor/Dockerfile`, built from the replay's base image plus the system packages, and referenced from `environment.json` as `build`. Write one only when the user wants a custom image. If the repo already uses a devcontainer, extend that instead.

   It picks services from the audit's diagnosis and from the images in a root `compose.yml` (or `docker-compose.yml`), and starts them without Docker. When the repo has a `.env.example`, the install script copies it to `.env` if there is none. Pass `--service postgres,redis` when neither names them; `--service` replaces both lists.
2. Read both scripts. They must start only local services and name no production hosts or credentials.
3. Commit the files.
4. Prove it: run a new audit (`readiness init --force --tier <tier>`, with the same `--scenario` as before if any, `readiness scan`, `readiness replay`, `readiness seal`). The item is done only when the new report shows it closed. If the replay still fails, read the failing evidence, fix the scripts, commit, and audit again.
5. Tell the user that committing `.cursor/environment.json` doesn't change a Cloud Agent environment by itself. A team admin points the Cloud Agent environment at the file. Never claim you configured Cloud Agents.

## The verify skill

Once the component's commands pass in a clean container:

1. `readiness draft-skill --remediate` writes `.cursor/skills/verify/SKILL.md` from `templates/verify-skill.md`. It holds only commands the audit ran and saw pass, in the order doctor, install, verify, plus a failure playbook built from failures earlier audits observed. It refuses any command the audit didn't run.
2. Don't add commands by hand. To include another command, add it to the contract in a new audit and let it pass there.
3. Commit it, then prove it with `readiness recheck`, which reruns the same commands.

## Tests that don't catch planted faults

For an item like "Make worker's tests catch wrong behavior":

1. The sealed report names each missed fault's kind, file and line, so a person can see what the tests let through. Don't look for planted-fault details in `.agent-readiness/`. From rubric 2026-12-beta the next audit plants up to five of the faults the last audit missed again and reports whether they are now caught, but only faults no sealed report named as missed decide the estimate. Tests aimed only at the named lines therefore can't move a weak suite; tests that check the named files' behaviour as a whole can.
2. Decide the intended behavior of the named files with the user when it isn't obvious, then write tests that assert results and edge cases.
3. Never delete tests, add skip markers or loosen assertions. `readiness diff` flags deleted test files in every supported language, and removed test cases and new skip markers in JavaScript, TypeScript and Python. It doesn't detect a loosened assertion.
4. Prove it with a new audit: under rubric 2026-12-beta the estimate must be strong ([checks.md](references/checks.md#verifybehavioral_oracle-tests-catch-planted-faults)); under 2026-11-beta the tests must catch at least 60% of the faults planted in that component.

## A type-check that doesn't cover the code

For an item like "Make web's type-check cover src/cart.ts" (rubric 2026-12-beta):

1. The report names the file and the line the audit planted; the type-check passed with that line in place.
2. Change the checker's config, not the code: include the source in the tsconfig `include` or `files`, or in the paths mypy or pyright check, and make sure the script runs a type checker rather than only loading the code (`node --experimental-strip-types` checks no types).
3. Commit, and prove it with a new audit; don't run the type-check in your shell to try it. It plants the same error and expects the type-check to fail on it and pass once it is gone. Never make the checker skip the planted line or the named file.

## Stale agent instructions

Fix each listed item in AGENTS.md, rules, skills or the README: the wrong package manager, a script that doesn't exist, a missing path. Then prove it with a new audit; its replay reruns every instruction command.

## Safety findings

- **Committed secrets:** rotating them is the owner's decision. Never print a secret's value. Move the value to the secret store or an environment variable the code reads, and delete the literal; a source or config file the app needs stays tracked. Only a dotenv file is taken out of version control. A value listed for review rather than blocking, such as a public client key the app ships, needs a decision, not a rotation.
- **An install hook that pipes a download into a shell:** vendor the script and review it, or remove the hook.
- **Tests that read production credentials:** replace them with a fake or a sandbox value from checked-in test config.

## After the fix

1. Run `readiness diff` between the previous audit and the new one. Report the level changes and any weakened-test flags.
2. Summarize for the user: what changed, the item closed, the level before and after, and what the report now lists next.
3. Open a PR with the fix and the updated `.agent-readiness/roadmap.json` and `.agent-readiness/latest/`.
