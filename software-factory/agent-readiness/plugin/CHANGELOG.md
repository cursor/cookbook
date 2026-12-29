# Changelog

## 0.3.2 (unreleased)

- Bump plugin package and triple manifests (`.cursor-plugin/plugin.json`, `.claude-plugin/plugin.json`, `plugin.json`) to `0.3.2` (`agent-readiness-v0.3.2`) and sync [skills/agent-readiness/](skills/agent-readiness/SKILL.md) byte-for-byte with updated [RELEASE.json](skills/agent-readiness/RELEASE.json).
- Add non-rubric-breaking `0.3.2` improvements on `Rubric 2027-01`: `service.boot_smoke` readiness-URL reuse warning, upgraded `drive_app` detection (`anydev`-style unified driver CLIs, `control-ui`/`control-cli` harnesses, offline capture readiness, policy `driveCommand`) and `draft-skill` `## Drive` template, `suppression_hygiene` signal + `readiness diff` suppression regression warning, `instruction_context_budget` always-loaded Cursor rules signal, and Level 4 review-capacity roadmap pointers (`walkthrough-artifacts`, `control-ui`, `control-cli`).

## 0.3.0 (2026-12-07)

- Bump plugin package and triple manifests (`.cursor-plugin/plugin.json`, `.claude-plugin/plugin.json`, `plugin.json`) to `0.3.0` (`agent-readiness-v0.3.0`) with SPDX `"license": "MIT"` and [LICENSE](LICENSE) (`MIT License`, `Copyright (c) 2026 Cursor`) aligned with `cursor/plugins`.
- Sync [skills/agent-readiness/](skills/agent-readiness/SKILL.md) byte-for-byte with rubric `2027-01`, widened `details.heldOut.scored` report schema, aligned `sealed.method` + OIDC fields in `audit.schema.json`, `0.3` preview banners, and regenerated [RELEASE.json](skills/agent-readiness/RELEASE.json) `scriptsDigest`.
- Wire full `0.3.0` skill behavior end-to-end: single `2027-01` rubric (per-component lockfiles at Level 2, archetype-scoped service emulation/boot/contracts + native cloud-VM/CI Testcontainers, calibrated AR-01 Q3 25% fresh-salt slice + persistent missed sites + source-file reach + lint/3-dir type-check canaries, scored Level 3 Q6 `--held-out` / Path A / breaking-diff / blast-radius / CI-at-HEAD, statistical ledgered Level 4 with `ci-attested` `recheck()` lineage, `policy.json` `owner`/`outcomes`/`sandboxSkipTags`, `readiness validate --kind policy`, archetype-aware `scoreDriveApp`), fast unsealed `readiness check`, universal monorepo `--scope` / `--topic` / `--resume`, `--registry-file` / `readiness rerun`, cloud-VM auto-trust, and security/evidence hardening.
- Keep plugin-native Shell Guard hooks in [hooks/hooks.json](hooks/hooks.json) referencing `${CURSOR_PLUGIN_ROOT}/skills/agent-readiness/scripts/guard.ts` as a zero-side-effect no-op outside active audit sessions.

## 0.2.1 (unreleased)

- Add standalone `plugin/` package root isolated from repository tests, maintainer tooling, and example artifacts.
- Ship triple plugin manifests (`.cursor-plugin/plugin.json`, `.claude-plugin/plugin.json`, and `plugin.json`) with client-agnostic, verb-first metadata.
- Ship plugin-native Shell Guard configuration in [hooks/hooks.json](hooks/hooks.json) referencing `${CURSOR_PLUGIN_ROOT}/skills/agent-readiness/scripts/guard.ts` so cloud agents get Shell Guard enforcement without mutating audited repositories (zero-side-effect no-op outside active audit sessions).
- Mirror `skills/agent-readiness/` byte-for-byte with [RELEASE.json](skills/agent-readiness/RELEASE.json) `scriptsDigest` parity and the `2027-01` rubric.
- Add 256x256 PNG plugin icon at [assets/avatar.png](assets/avatar.png).
- See [README.md](README.md) for installation, requirements, and licensing notes.
