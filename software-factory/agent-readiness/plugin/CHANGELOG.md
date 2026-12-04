# Changelog

## 0.3.0 (unreleased)

- Bump plugin package and triple manifests (`.cursor-plugin/plugin.json`, `.claude-plugin/plugin.json`, `plugin.json`) to `0.3.0` (`agent-readiness-v0.3.0` release candidate).
- Sync [skills/agent-readiness/](skills/agent-readiness/SKILL.md) byte-for-byte with rubric `2027-01`, widened `details.heldOut.scored` report schema, `0.3` preview banners, and regenerated [RELEASE.json](skills/agent-readiness/RELEASE.json) `scriptsDigest`.
- Ship complete `0.3.0` skill capabilities: single `2027-01` rubric (per-component lockfiles at Level 2, archetype-scoped service emulation/boot/contracts + native cloud-VM/CI Testcontainers, calibrated AR-01 Q3 + lint/3-dir type-check canaries, scored Level 3 Q6/Path A/blast-radius/CI-at-HEAD, statistical ledgered Level 4), fast unsealed `readiness check`, cloud-VM auto-trust & field-test fixes, security/evidence hardening, and user-clarity reporting.
- Keep plugin-native Shell Guard hooks in [hooks/hooks.json](hooks/hooks.json) referencing `${CURSOR_PLUGIN_ROOT}/skills/agent-readiness/scripts/guard.ts` as a zero-side-effect no-op outside active audit sessions.

## 0.2.1 (unreleased)

- Add standalone `plugin/` package root isolated from repository tests, maintainer tooling, and example artifacts.
- Ship triple plugin manifests (`.cursor-plugin/plugin.json`, `.claude-plugin/plugin.json`, and `plugin.json`) with client-agnostic, verb-first metadata.
- Ship plugin-native Shell Guard configuration in [hooks/hooks.json](hooks/hooks.json) referencing `${CURSOR_PLUGIN_ROOT}/skills/agent-readiness/scripts/guard.ts` so cloud agents get Shell Guard enforcement without mutating audited repositories (zero-side-effect no-op outside active audit sessions).
- Mirror `skills/agent-readiness/` byte-for-byte with [RELEASE.json](skills/agent-readiness/RELEASE.json) `scriptsDigest` parity and the `2027-01` rubric.
- Add 256x256 PNG plugin icon at [assets/avatar.png](assets/avatar.png).
- See [README.md](README.md) for installation, requirements, and licensing notes.
