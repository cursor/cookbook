# Agent Readiness Plugin

Audit repositories for coding agent readiness with clean-container execution, planted faults, sealed rubric levels, and fast unsealed local checks.

## What this plugin ships

- **Skill (`skills/agent-readiness/`):** The self-contained, zero-runtime-dependency [Agent Readiness skill](skills/agent-readiness/SKILL.md) and its CLI (`scripts/readiness` and `scripts/readiness.ts`), rubrics, schemas, templates, [remediation guide](skills/agent-readiness/remediate.md), and reference docs ([levels](skills/agent-readiness/references/levels.md), [checks](skills/agent-readiness/references/checks.md), [report](skills/agent-readiness/references/report.md), [supported stacks](skills/agent-readiness/references/supported.md)).
- **Shell Guard hook (`hooks/hooks.json`):** Registers `beforeShellExecution` and `beforeReadFile` hooks invoking `"${CURSOR_PLUGIN_ROOT}/skills/agent-readiness/scripts/guard.ts"`. This enables Shell Guard protection in cloud agent runs without writing `.cursor/hooks.json` or `.git/info/exclude` into audited repositories. Outside an active audit session lease, the guard is a zero-side-effect no-op and allows every command and read.
- **Cross-client manifests:** `.cursor-plugin/plugin.json`, `.claude-plugin/plugin.json`, and root `plugin.json` ([Agent Plugins](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json) schema), plus the 256x256 icon at [assets/avatar.png](assets/avatar.png).

## Requirements

- **Node.js 22.14 or later** (built-in TypeScript type stripping; zero runtime npm dependencies).
- **Docker** (or an auto-detected / user-declared disposable Linux VM) to prove Level 1 and Level 2 in a clean environment.

## Local installation

Install locally without copying skill files into every repository you audit by linking or copying this `plugin/` directory to your client's local plugins directory:

```bash
mkdir -p ~/.cursor/plugins/local
ln -s /path/to/cookbook/software-factory/agent-readiness/plugin ~/.cursor/plugins/local/agent-readiness
```

Alternatively, copy `skills/agent-readiness/` into `.cursor/skills/`, `.claude/skills/`, or `.agents/skills/` inside a target repository (if you copy into a repo, ignore `.cursor/**` or the chosen skills folder in host linters such as ESLint 9 flat config to avoid linter collisions and preserve `scriptsDigest`).

## Usage

Ask your agent:

- `"Run an agent readiness audit"` for a full sealed audit producing `.agent-readiness/latest/report.{html,md,json}` and `.agent-readiness/roadmap.json`.
- `"Run a fast readiness check"` for a strictly unsealed, side-effect-free local check (`readiness check`, 60–120s budget) that never writes `.agent-readiness/` or claims a level.

See [CHANGELOG.md](CHANGELOG.md) for plugin release history and [skills/agent-readiness/RELEASE.json](skills/agent-readiness/RELEASE.json) for the bundled script digest.

## Licensing

Licensed under the [MIT License](LICENSE) (`MIT`), matching the license used by [`cursor/plugins`](https://github.com/cursor/plugins) (`Copyright (c) 2026 Cursor`).
