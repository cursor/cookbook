# Cursor Cookbook

This repo contains small examples for building with Cursor.

## Cursor Hooks

Cursor Hooks let you run custom checks and workflows around agent events such as prompt submission, shell commands, file edits, and agent completion.

### [Hooks examples](hooks)

A guided project hook setup for audit logging, sensitive prompt guards, and follow-up checks that keep Cursor skills aligned with code changes.

## Cursor Plugins

### [Slice Loop](plugins/slice-loop)

A plugin that adds a test-driven, autonomous build loop to any codebase: plan, scaffold failing tests, implement, validate, review, and reflect. `/create-loop` adapts the template skills to the project, and the `implement-slice` subagent runs the loop end to end and hands back a compressed review packet with a verdict, acceptance-criteria table, screenshots, and recordings.

## Cloud Agents

### [Self-hosted Cloud Agents lab](self-hosted-cloud-agent)

Run Cursor Cloud Agent workers on customer-managed AWS infrastructure with examples for EC2 + Docker and ECS/Fargate.

## Software Factory

Tools and templates for preparing repos and teams to ship work with coding agents.

### [Agent readiness](software-factory/agent-readiness)

A copyable Cursor skill that audits a repository for what would stop a coding agent: it runs install, build and test in a clean container, plants faults the tests should catch, and seals a leveled report. It needs Node 22.14 or later. Create the repo's skills folder with `mkdir -p .cursor/skills`, then copy [`skill/agent-readiness`](software-factory/agent-readiness/skill/agent-readiness) into it; see the [quickstart](software-factory/agent-readiness/README.md#quickstart).

> Preview: agent-readiness 0.3 is pre-1.0; results and scoring may change.

## Cursor SDK

The Cursor SDK is the TypeScript API for running Cursor's coding agent from your own apps, scripts, and workflows. It supports the same agent across local workspaces and cloud runtimes, streams agent events as runs progress, and lets you manage prompts, models, cancellation, artifacts, and conversation state from code.

To run the SDK examples, create a Cursor API key from the [Cursor integrations dashboard](https://cursor.com/dashboard/integrations), then set it as `CURSOR_API_KEY`.

### [Quickstart](sdk/quickstart)

A minimal Node.js example that creates a local agent, sends one prompt, and streams the response.

### [Prototyping tool](sdk/app-builder)

A web app for spinning up agents to scaffold new projects and iterate on ideas in a sandboxed cloud environment.

### [Kanban board](sdk/agent-kanban)

A kanban board for viewing Cursor Cloud Agents, grouping them by status or repository, previewing artifacts, and creating new cloud agents from a repository and prompt.

### [Coding agent CLI](sdk/coding-agent-cli)

A minimal command-line interface that lets you spawn Cursor agents from your terminal.

### [DAG task runner](sdk/dag-task-runner)

Decompose a task into a JSON DAG, fan it out across local subagents, and stream live status into a Cursor Canvas that hot-reloads on every state change. Ships as both a runnable example and a copyable Cursor skill at [`.cursor/skills/dag-task-runner`](.cursor/skills/dag-task-runner).

### [Perl bridge adapter](sdk/perl-bridge-adapter)

A miniature Cursor SDK in Perl on the open [`sdk.v1` bridge](https://github.com/cursor/sdk-bridge). Shows how to spawn `cursor-sdk-bridge`, speak Connect JSON, and run one local agent turn without a first-party SDK.

Learn more in the [Cursor SDK TypeScript docs](https://cursor.com/docs/sdk/typescript) and the [SDK Bridge docs](https://cursor.com/docs/sdk/bridge).

## xAI API

### [Grok Coding Agent CLI](sdk/grok-coding-agent-cli)

An educational Python coding-agent loop that uses an xAI Console API key,
defaults to `grok-4.6`, and provides workspace-scoped file and shell tools.

### [Grok Voice Patient Intake](voice-agents/grok-patient-intake)

A LiveKit voice agent that uses xAI's native realtime speech-to-speech model
for a fictional family-medicine intake and appointment workflow.
