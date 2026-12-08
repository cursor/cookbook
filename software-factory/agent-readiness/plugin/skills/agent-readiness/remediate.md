# Remediate: fix a readiness blocker and prove it

Read this only when the user explicitly asks you to fix something, for example "fix the primary blocker" or "set up the environment for agents". An audit never remediates on its own.

The rules in [SKILL.md](SKILL.md) still hold. You don't decide that a fix worked: iterate locally with `readiness check` (unsealed fast feedback), then commit and prove the finished fix with a sealed audit or `readiness recheck`.

## The inner remediation loop

1. Pick the item the user named, or the top item under "What moves the needle next" in `.agent-readiness/latest/report.md`. Read its "Why it matters", "Done when", and steps in part 5.
2. Work on a new branch. Sealed audits read committed `HEAD`, so a fix only counts once committed.
3. If the item lists a decision ("Decision needed: ..."), ask the user first unless they already answered.
4. **Iterate fast with `readiness check`, never raw repo commands without rule 2 consent:**
   - Start by reading the failing test, recent commits (`git log`, `git show`), and the last report — don't run raw `npm test` / `pytest` / builds in your shell without the user's yes (SKILL.md rule 2).
   - Use **`readiness check --layer 0`** (`<10s`, strictly static, zero repo code executed) to verify toolchain pins, lockfiles, secrets, `policy.json`, and stale instructions immediately after each edit.
   - Once editing code or tests (and with user consent if running locally outside a container during an audit session), run **`readiness check [--base <ref>] [--component <id>] [--smoke]`** (60–120s budget) for check-only lint, type-check, diff-scoped tests, and diff-scoped untested-line spans (`file:line`). `readiness check` is strictly unsealed: it never writes `.agent-readiness/` or `roadmap.json` and never awards a level.
   - Reserve **`readiness audit`** (or `init` -> `scan` -> `replay` -> `seal`) for **one final sealed audit** after you commit the finished fix.
5. When a commit since the last audit broke a test that audit passed, and the user asks to get back to the level, restore the behaviour the test checks. Don't stop to ask whether the code or the test is right; in your reply, say that if the new behaviour was intended, the fix is to change the test to match it (never to skip it), and that a new audit proves either.

## The environment setup contract

For an item about install, build or test setup in a clean checkout (for example starting Postgres on port 5432):

1. `readiness draft-env --remediate` writes:
   - `scripts/agent-install.sh`: system packages, then the repo's frozen install. Safe to rerun.
   - `scripts/agent-start.sh`: starts local services and waits until ready. Safe to rerun.
   - `.cursor/environment.json` with only `name`, `install` and `start` (plus optional `build` when `--dockerfile` is passed).
   It reads services from the audit's diagnosis and root `compose.yml` / `docker-compose.yml` and copies `.env.example` to `.env` if absent. Pass `--service postgres,redis` to replace both lists.
2. Review both scripts: local services only, no production hosts or credentials. Validate statically with `readiness check --layer 0`.
3. Commit the files, then prove them once with a sealed audit (`readiness init --force --tier <tier>`, keeping any `--scenario`, `readiness scan`, `readiness replay`, `readiness seal`).
4. Tell the user that committing `.cursor/environment.json` doesn't change a Cloud Agent environment by itself; a team admin points the environment at it.

## The verify skill

Once the component's commands pass in a clean container:

1. `readiness draft-skill --remediate` writes `.cursor/skills/verify/SKILL.md` from `templates/verify-skill.md` using only commands the audit saw pass. Never add unverified commands by hand.
2. Commit it, then prove it with `readiness recheck`.

## Tests that don't catch planted faults

1. The sealed report names each missed fault's kind, file and line. Don't read `.agent-readiness/work/` or look for planted-fault details. Under rubric 2026-12-beta, only faults no sealed report named as missed decide the estimate, so write behavioral tests for the named files rather than targeting single lines.
2. Iterate quickly with `readiness check --component <id>` to see diff-scoped untested-line spans (`file:line`) as you add tests.
3. Never delete tests, add skip markers, or loosen assertions (`readiness diff` flags deleted tests and new skip markers).
4. Commit and prove with one sealed audit.

## A type-check that doesn't cover the code

1. Fix the checker's config (for example `tsconfig` `include`/`files` or `mypy`/`pyright` paths) so the named file is checked, and ensure the script runs a real type checker.
2. Verify with `readiness check --component <id>`, then commit and prove with one sealed audit. Never make the checker skip the planted line or named file.

## Stale agent instructions

Fix each listed command or path in `AGENTS.md`, rules, skills, or `README.md`. Confirm immediately with `readiness check --layer 0`, then commit and prove with a sealed audit.

## Safety findings

- **Committed secrets:** rotating them is the owner's decision. Never print a secret's value. Move it to a secret store or env var and remove the literal (only dotenv files leave git via `git rm --cached`). Review-held generic values need a fix or a committed waiver decision.
- **Network-piped install hook:** vendor and review the script, or remove the hook.
- **Tests reading production credentials:** replace with a fake or sandbox value from checked-in test config.

## After the fix

1. Commit the fix and run one sealed audit (or `readiness recheck` where appropriate).
2. Run `readiness diff` between the previous audit and the new one; report level changes and any weakened-test flags.
3. Summarize what changed, the item closed, the level before and after, and what the report lists next, then open a PR with the fix and updated `.agent-readiness/roadmap.json` and `.agent-readiness/latest/`.
