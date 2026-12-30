/**
 * @file native driver tests
 * @description Locks tool-free phase guards and max_steps failure semantics for the native loop.
 *
 * Responsibilities:
 * - Ignore unexpected provider tool calls in tool-free phases without executing them
 * - Report budget exhaustion as an error plus failed complete while natural last-turn answers succeed
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ArenaEvent, LlmAdapter, LlmInvokeResult, LlmStreamPart, ToolDefinition } from "@agentprism/contracts";
import { PipelineConfigSchema, extractAnswerFromEvents } from "@agentprism/contracts";
import { RagStoreCache } from "@agentprism/harness";
import type { AgentExecutionContext } from "@agentprism/harness";
import { MapToolRegistry } from "@agentprism/tool-registry";
import { TokenTracker } from "@agentprism/telemetry";
import { SystemClock } from "@agentprism/runtime";
import { NativeDriver } from "../src/native-driver.js";

/** Scripted LLM: one streamed part sequence per model call, repeating the last. */
function scriptedLlm(replies: Array<{ text?: string; toolCalls?: LlmInvokeResult["toolCalls"] }>): LlmAdapter {
  let streamAt = 0;
  return {
    async invoke(): Promise<LlmInvokeResult> {
      return { text: "", toolCalls: [] };
    },
    async *stream(): AsyncGenerator<LlmStreamPart> {
      const reply = replies[Math.min(streamAt++, replies.length - 1)] ?? {};
      if (reply.text !== undefined) yield { text: reply.text };
      if (reply.toolCalls !== undefined) yield { toolCalls: reply.toolCalls };
    },
  };
}

function contextWith(
  llm: LlmAdapter,
  reasoning: string,
  maxSteps: number = 8,
): AgentExecutionContext & { execute: ReturnType<typeof vi.fn> } {
  const registry = new MapToolRegistry();
  const definition: ToolDefinition = {
    name: "read",
    description: "read",
    jsonSchema: { type: "object", properties: {} },
    mutatesWorkspace: false,
    execute: async () => ({ result: "file", fileDiff: null, ok: true }),
  };
  registry.register(definition);
  const workspace = { name: "ws", cwd: () => "/tmp/ws", fs: {} } as unknown as AgentExecutionContext["workspace"];
  const execute = vi.fn(async () => ({ result: "file", fileDiff: null, ok: true }));
  return {
    identity: { agentId: "a", runId: "r" },
    config: PipelineConfigSchema.parse({ label: "col", harness: "bare", max_steps: maxSteps, reasoning }),
    question: "do the task",
    history: [],
    turn: 1,
    workspace,
    tracker: new TokenTracker({ contextWindow: 100000 }),
    clock: new SystemClock(),
    rag: new RagStoreCache(),
    llm,
    llmVendor: null,
    tools: { registry, names: new Set(["read"]), execute },
    execute,
  } as unknown as AgentExecutionContext & { execute: ReturnType<typeof vi.fn> };
}

async function collect(ctx: AgentExecutionContext): Promise<ArenaEvent[]> {
  const events: ArenaEvent[] = [];
  for await (const event of new NativeDriver().run(ctx)) events.push(event);
  return events;
}

describe("NativeDriver tool-free phases and budget", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("ignores tool calls returned during the CoT think phase and advances to act", async () => {
    const llm = scriptedLlm([
      { text: "reasoning only", toolCalls: [{ id: "c1", name: "read", args: {} }] },
      { text: "final answer" },
    ]);
    const ctx = contextWith(llm, "cot_tool");
    const events = await collect(ctx);
    expect(ctx.execute).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "action")).toBe(false);
    expect(events.some((event) => event.type === "reflect" && event.content.includes("ignored 1 tool call"))).toBe(true);
    expect(extractAnswerFromEvents(events)).toBe("final answer");
    expect(events.find((event) => event.type === "complete")?.metrics?.success).toBe(true);
  });

  it("ignores tool calls returned while scoring a ToT branch", async () => {
    vi.stubEnv("ARENA_TOT_WIDTH", "1");
    const llm = scriptedLlm([
      { text: "Plan A" },
      { text: "SCORE: 8", toolCalls: [{ id: "c1", name: "read", args: {} }] },
      { text: "final answer" },
    ]);
    const ctx = contextWith(llm, "tot");
    const events = await collect(ctx);
    expect(ctx.execute).not.toHaveBeenCalled();
    expect(events.some((event) => event.type === "action")).toBe(false);
    expect(events.some((event) => event.type === "reflect" && event.content.includes("tool-free phase"))).toBe(true);
    expect(extractAnswerFromEvents(events)).toBe("final answer");
  });

  it("fails with an error when max_steps stops a loop that still wants tools", async () => {
    const llm = scriptedLlm([{ toolCalls: [{ id: "c1", name: "read", args: {} }] }]);
    const events = await collect(contextWith(llm, "react", 1));
    expect(events.some((event) => event.type === "error" && event.message.includes("step budget exhausted"))).toBe(true);
    const complete = events.find((event) => event.type === "complete");
    expect(complete?.metrics?.steps).toBe(1);
    expect(complete?.metrics?.success).toBe(false);
  });

  it("keeps a natural answer on the last allowed turn successful", async () => {
    const events = await collect(contextWith(scriptedLlm([{ text: "done at the limit" }]), "react", 1));
    expect(events.some((event) => event.type === "error")).toBe(false);
    const complete = events.find((event) => event.type === "complete");
    expect(complete?.metrics?.success).toBe(true);
    expect(extractAnswerFromEvents(events)).toBe("done at the limit");
  });
});
