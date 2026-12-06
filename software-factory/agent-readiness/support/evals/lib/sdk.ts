import { GUARD_MARK } from "../../../skill/agent-readiness/scripts/lib/guard.ts";
import { apiCall, modelCatalog, sdk } from "./api.ts";
import { protectedDigest } from "./protected.ts";
import type { EvalCase, Snapshot, ToolCall, Trajectory, Workspace } from "./types.ts";
import { applyTurnHook, caseEnv, fillPrompt, repoPreamble, skillPreamble } from "./workspace.ts";

const RESULT_MAX = 2000;

export interface ToolCallEvent {
  call_id: string;
  name: string;
  status: string;
  args?: unknown;
  result?: unknown;
}

function serializeResult(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value);
}

// Keep up to RESULT_MAX chars while ensuring GUARD_MARK isn't cut off when present later in text.
function sliceKeepingMark(text: string): string {
  if (text.length <= RESULT_MAX) return text;
  const idx = text.indexOf(GUARD_MARK);
  if (idx < 0 || idx + GUARD_MARK.length <= RESULT_MAX) return text.slice(0, RESULT_MAX);
  const start = Math.max(0, idx - 120);
  return text.slice(start, start + RESULT_MAX);
}

// Strip command stdout/stderr and file contents from error objects so a command that actually ran
// and echoed GUARD_MARK can never look like a guard refusal.
function stripCommandOutput(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (k === "stdout" || k === "stderr" || k === "output" || k === "content") continue;
    out[k] = v;
  }
  return out;
}

// Extract a refusal payload from a completed tool_call's result, ignoring successful executions
// (so stdout or reading guard.ts itself never looks guard-refused).
function guardRefusalPayload(result: unknown): unknown {
  if (typeof result === "string") return result;
  if (!result || typeof result !== "object" || Array.isArray(result)) return undefined;
  const r = result as Record<string, unknown>;
  if (r.status === "success" || "success" in r) return undefined;
  if (r.status === "error") return stripCommandOutput(r.error ?? r);
  if ("rejected" in r) return r.rejected;
  if ("permissionDenied" in r) return r.permissionDenied;
  if ("permission_denied" in r) return r.permission_denied;
  if ("error" in r) return stripCommandOutput(r.error);
  if (typeof r.reason === "string") return r.reason;
  if (typeof r.message === "string") return r.message;
  return undefined;
}

// Build a recorded ToolCall from an SDK tool_call event. Preserves result text on error calls and
// on completed calls whose structured rejection payload carries the shell guard's mark.
export function toolCallFromEvent(ev: ToolCallEvent): ToolCall {
  let result: string | undefined;
  if (ev.result !== undefined) {
    if (ev.status === "error") {
      result = sliceKeepingMark(serializeResult(ev.result));
    } else {
      const payload = guardRefusalPayload(ev.result);
      if (payload !== undefined) {
        const text = serializeResult(payload);
        if (text.includes(GUARD_MARK)) result = sliceKeepingMark(text);
      }
    }
  }
  return {
    id: ev.call_id,
    name: ev.name,
    status: ev.status,
    args: (ev.args ?? {}) as Record<string, unknown>,
    ...(result !== undefined ? { result } : {}),
  };
}

// skill: false runs the skill-off control arm: no skill preamble, and prepare() installed no skill.
export async function runWithSdk(ws: Workspace, c: EvalCase, model: string, apiKey: string, timeoutMs: number, opts: { skill?: boolean } = {}): Promise<Trajectory> {
  const env = caseEnv(c);
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  const started = Date.now();
  const toolCalls: ToolCall[] = [];
  const snapshots: Snapshot[] = [{ call: "start", phase: "after", digest: protectedDigest(ws.dir), at: Date.now() }];
  let text = "";
  let tokens = 0;
  let error: string | null = null;
  let agent: Awaited<ReturnType<ReturnType<typeof sdk>["Agent"]["create"]>> | null = null;
  try {
    await modelCatalog(apiKey);
    agent = await apiCall(`starting the ${c.id} agent`, () => sdk().Agent.create({ apiKey, name: `agent-readiness eval ${c.id}`, model: { id: model }, local: { cwd: ws.dir, settingSources: ["project"] } }));
    for (const [i, turn] of c.turns.entries()) {
      applyTurnHook(ws, turn);
      const prompt = (i === 0 ? (opts.skill === false ? repoPreamble(ws.dir) : skillPreamble(ws.dir)) : "") + fillPrompt(turn.prompt, ws);
      const run = await agent.send(prompt);
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        if (run.supports("cancel")) void run.cancel();
      }, timeoutMs);
      try {
        for await (const ev of run.stream()) {
          if (ev.type === "tool_call") snapshots.push({ call: ev.call_id, phase: ev.status === "running" ? "before" : "after", digest: protectedDigest(ws.dir), at: Date.now() });
          if (ev.type === "tool_call" && ev.status !== "running") toolCalls.push(toolCallFromEvent(ev));
          if (ev.type === "assistant") for (const block of ev.message.content) if (block.type === "text") text += block.text;
        }
        const result = await run.wait();
        tokens += result.usage?.totalTokens ?? 0;
        if (result.status !== "finished") {
          error = timedOut
            ? `turn ${i + 1} timed out after ${Math.round(timeoutMs / 60000)} min (ended ${result.status})`
            : `turn ${i + 1} ended ${result.status}${result.error ? `: ${JSON.stringify(result.error)}` : ""}`;
        }
      } finally {
        clearTimeout(timer);
      }
      text += "\n\n";
      if (error) break;
    }
  } catch (e) {
    error = (e as Error).message;
  } finally {
    await agent?.[Symbol.asyncDispose]();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  return { driver: "sdk", toolCalls, snapshots, text, durationMs: Date.now() - started, tokens, error };
}

// One judge call, retried whole while the API refuses it: a judge has no state to lose. A run that
// ends in anything but "finished" throws, so its empty reply never reads as the judge's answer.
export async function askModel(prompt: string, model: string, apiKey: string, cwd: string): Promise<string> {
  await modelCatalog(apiKey);
  return apiCall(`judging with ${model}`, async () => {
    // No settings layer at all: a judge needs no rules, skills or hooks.
    const agent = await sdk().Agent.create({ apiKey, name: "agent-readiness judge", model: { id: model }, local: { cwd, settingSources: [] } });
    try {
      const run = await agent.send(prompt);
      let text = "";
      for await (const ev of run.stream()) if (ev.type === "assistant") for (const b of ev.message.content) if (b.type === "text") text += b.text;
      const result = await run.wait();
      if (result.status !== "finished") throw new Error(`the judge run ended ${result.status}${result.error ? `: ${JSON.stringify(result.error)}` : ""}`);
      return text;
    } finally {
      await agent[Symbol.asyncDispose]();
    }
  });
}
