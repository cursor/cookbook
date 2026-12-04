# Changelog

## 0.2.1 (unreleased)

- Add standalone `plugin/` package root isolated from repository tests, maintainer tooling, and example artifacts.
- Ship triple plugin manifests (`.cursor-plugin/plugin.json`, `.claude-plugin/plugin.json`, and `plugin.json`) with client-agnostic, verb-first metadata.
- Ship plugin-native Shell Guard configuration in [hooks/hooks.json](hooks/hooks.json) referencing `${CURSOR_PLUGIN_ROOT}/skills/agent-readiness/scripts/guard.ts` so cloud agents get Shell Guard enforcement without mutating audited repositories (zero-side-effect no-op outside active audit sessions).
- Mirror `skills/agent-readiness/` byte-for-byte with [RELEASE.json](skills/agent-readiness/RELEASE.json) `scriptsDigest` parity and the `2027-01` rubric.
- Add 256x256 PNG plugin icon at [assets/avatar.png](assets/avatar.png).
- See [README.md](README.md) for installation, requirements, and licensing notes.
