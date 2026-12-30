/**
 * @file autogen-driver test
 * @description Locks group-chat rounds: selection, tool proxy, termination, budgets.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ArenaEvent, LlmAdapter, LlmInvokeResult, LlmStreamPart, ToolDefinition } from "@agentprism/contracts";
import { ConfigurationError, extractAnswerFromEvents, PipelineConfigSchema, sanitizeErrorMessage } from "@agentprism/contracts";
import { RagStoreCache } from "@agentprism/harness";
import type { AgentExecutionContext } from "@agentprism/harness";
import { MapToolRegistry } from "@agentprism/tool-registry";
import { TokenTracker } from "@agentprism/telemetry";
import { SystemClock } from "@agentprism/runtime";
import { AutogenDriver, prewarmFrameworkRuntime, reviewerBudgetFor } from "../src/autogen-driver.js";
import { AUTOGEN_TERMINATE_KEYWORD } from "../src/group-chat.js";

/** Scripted LLM: queued invoke replies (selections) and stream replies (speaker turns). */
function stubLlm(invokes: string[], streams: Array<{ text?: string; toolCalls?: Array<{ id: string; name: string; args: Record<string, unknown> }> }>): LlmAdapter {
  let invokeAt = 0;
  let streamAt = 0;
  return {
    async invoke(): Promise<LlmInvokeResult> {
      const text = invokes[Math.min(invokeAt++, invokes.length - 1)] ?? "";
      // Selection calls report vendor usage like a real provider response does.
      return { text, toolCalls: [], usage: { input_tokens: 111, output_tokens: 22 } };
    },
    async *stream(): AsyncGenerator<LlmStreamPart> {
      const reply = streams[Math.min(streamAt++, streams.length - 1)] ?? {};
      if (reply.text) yield { text: reply.text };
      if (reply.toolCalls) yield { toolCalls: reply.toolCalls };
    },
  };
}

function readTool(): ToolDefinition {
  return {
    name: "read",
    description: "read",
    jsonSchema: { type: "object", properties: {} },
    mutatesWorkspace: false,
    execute: async () => ({ result: "file content here", fileDiff: null, ok: true }),
  };
}

function contextWith(llm: LlmAdapter, reasoning: string = "react"): AgentExecutionContext {
  const registry = new MapToolRegistry();
  const tool = readTool();
  registry.register(tool);
  const names = new Set(["read"]);
  const workspace = { name: "ws", cwd: () => "/tmp/ws", fs: {} } as unknown as AgentExecutionContext["workspace"];
  return {
    identity: { agentId: "a", runId: "r" },
    config: PipelineConfigSchema.parse({ label: "col", harness: "bare", max_steps: 16, reasoning }),
    question: "write hi.txt",
    history: [],
    turn: 1,
    workspace,
    tracker: new TokenTracker({ contextWindow: 100000 }),
    clock: new SystemClock(),
    rag: new RagStoreCache(),
    llm,
    llmVendor: null,
    tools: {
      registry,
      names,
      execute: (name: string, args: Record<string, unknown>) => registry.execute(workspace, name, args, { authorizedNames: names }),
    },
  } as AgentExecutionContext;
}

async function collect(driver: AutogenDriver, ctx: AgentExecutionContext): Promise<ArenaEvent[]> {
  const events: ArenaEvent[] = [];
  for await (const event of driver.run(ctx)) events.push(event);
  return events;
}

// Every case in this file covers the TypeScript pattern fallback. Pin the runtime:
// on a machine whose interpreter can import autogen_agentchat the driver would
// otherwise route every column through the Python bridge (which has its own suite
// in autogen-live-bridge.test.ts), and the suite would depend on the machine's
// Python environment.
beforeEach(() => {
  vi.stubEnv("ARENA_AUTOGEN_RUNTIME", "ts");
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("AutogenDriver", () => {

  it("alternates coder/reviewer rounds until the reviewer terminates", async () => {
    const llm = stubLlm(
      ["coder", "reviewer", "coder", "reviewer"],
      [
        { text: "checking the file", toolCalls: [{ id: "c1", name: "read", args: { path: "hi.txt" } }] },
        { text: "not done yet, one more pass" },
        { text: "final answer: artifact ready" },
        { text: `${AUTOGEN_TERMINATE_KEYWORD}: complete and verified` },
      ],
    );
    const events = await collect(new AutogenDriver(), contextWith(llm));
    const types = events.map((event) => event.type);
    expect(types).toContain("action");
    expect(types).toContain("observation");
    expect(types).toContain("complete");
    // Selections and critiques ride reflect; the coder's final reply stays the answer.
    const reflects = events.filter((event) => event.type === "reflect").map((event) => event.content);
    expect(reflects.filter((content) => content.includes("speaker: coder")).length).toBe(2);
    expect(reflects.filter((content) => content.includes("speaker: reviewer")).length).toBe(2);
    expect(reflects.some((content) => content.includes("[AutoGen reviewer]"))).toBe(true);
    expect(extractAnswerFromEvents(events)).toBe("final answer: artifact ready");
    const complete = events.find((event) => event.type === "complete");
    expect(complete?.metrics?.success).toBe(true);
    expect(complete?.metrics?.tool_calls).toBe(1);
    // Two rounds of selection + speaker: 8 LLM calls, then termination.
    expect(complete?.metrics?.steps).toBe(8);
    // All four selection calls land in the ledger (111/22 each), so the token
    // stats cover the group chat's real spend, not just the speaker turns.
    expect(complete?.metrics?.input_tokens).toBe(444);
    expect(complete?.metrics?.output_tokens).toBe(88);
  });

  it("stops immediately when the first reviewer speech terminates the chat", async () => {
    const llm = stubLlm(
      ["reviewer"],
      [{ text: `${AUTOGEN_TERMINATE_KEYWORD}: nothing to do` }],
    );
    const events = await collect(new AutogenDriver(), contextWith(llm));
    const complete = events.find((event) => event.type === "complete");
    expect(complete?.metrics?.success).toBe(true);
    // One selection call + one reviewer speech, nothing else.
    expect(complete?.metrics?.steps).toBe(2);
  });

  it("mirrors the terminating verdict onto thoughts when the coder left a stale intent", async () => {
    const verdict = `${AUTOGEN_TERMINATE_KEYWORD}: result is 42 minutes`;
    const llm = stubLlm(
      ["coder", "reviewer"],
      [
        { text: "I will fetch the time now", toolCalls: [{ id: "c1", name: "read", args: { path: "hi.txt" } }] },
        { text: verdict },
      ],
    );
    const events = await collect(new AutogenDriver(), contextWith(llm));
    // The coder's last speech predates the tool result, so the verdict is the
    // chat's only result and must win answer extraction.
    expect(extractAnswerFromEvents(events)).toBe(verdict);
    const complete = events.find((event) => event.type === "complete");
    expect(complete?.metrics?.success).toBe(true);
  });

  it("fails the column when the selection reply names no participant", async () => {
    const llm = stubLlm(
      ["the task looks fine"],
      [{ text: "doing the work now" }],
    );
    const events = await collect(new AutogenDriver(), contextWith(llm));
    expect(extractAnswerFromEvents(events)).toBe("");
    expect(events.some((event) => event.type === "error" && event.message.includes("SpeakerSelectionError"))).toBe(true);
    const complete = events.find((event) => event.type === "complete");
    expect(complete?.metrics?.success).toBe(false);
  });

  it("fails the column when the selection call throws", async () => {
    let streamCalls = 0;
    const llm: LlmAdapter = {
      invoke: async () => {
        throw new Error("selection down");
      },
      async *stream(): AsyncGenerator<LlmStreamPart> {
        streamCalls += 1;
      },
    };
    const events = await collect(new AutogenDriver(), contextWith(llm));
    expect(streamCalls).toBe(0);
    expect(events.some((event) => event.type === "error")).toBe(true);
    const complete = events.find((event) => event.type === "complete");
    expect(complete?.metrics?.success).toBe(false);
  });

  it("reports an unsuccessful complete when max_steps stops the group chat", async () => {
    const llm = stubLlm(["coder"], [{ text: "working", toolCalls: [{ id: "c1", name: "read", args: {} }] }]);
    const context = contextWith(llm);
    context.config = PipelineConfigSchema.parse({ label: "col", harness: "bare", max_steps: 2 });
    const events = await collect(new AutogenDriver(), context);
    expect(events.some((event) => event.type === "error" && event.message.includes("step budget exhausted"))).toBe(true);
    const complete = events.find((event) => event.type === "complete");
    expect(complete?.metrics?.steps).toBe(2);
    expect(complete?.metrics?.success).toBe(false);
  });

  it("grants reflexion one extra reviewer speech", () => {
    expect(reviewerBudgetFor("react")).toBe(2);
    expect(reviewerBudgetFor("reflexion")).toBe(3);
  });

  it("emits temp/model/max_steps in the Step-0 config banner", async () => {
    const llm = stubLlm(
      ["reviewer"],
      [{ text: `${AUTOGEN_TERMINATE_KEYWORD}: nothing to do` }],
    );
    const events = await collect(new AutogenDriver(), contextWith(llm));
    const banner = events.find((event) => event.type === "thought");
    expect(banner?.content).toContain("temp=0");
    expect(banner?.content).toContain("model=");
    expect(banner?.content).toContain("max_steps=16");
  });
});

describe("AutogenDriver runtime picker", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("fails closed when ARENA_AUTOGEN_RUNTIME=python and the probe finds no interpreter", async () => {
    vi.stubEnv("ARENA_AUTOGEN_RUNTIME", "python");
    // A nonexistent interpreter makes the probe fail deterministically on any
    // machine, installed framework or not.
    vi.stubEnv("ARENA_PYTHON", "definitely-not-a-real-interpreter-xyz");
    const failure = await collect(new AutogenDriver(), contextWith(stubLlm([], []))).catch(
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ConfigurationError);
    // The install hint is authored for the operator: the shared sanitizer must
    // keep it in the client-facing error event instead of collapsing to "Error".
    expect(sanitizeErrorMessage(failure)).toContain("ARENA_AUTOGEN_RUNTIME=python requires a Python interpreter");
  });

  it("runs the pattern fallback without probing under ARENA_AUTOGEN_RUNTIME=ts", async () => {
    vi.stubEnv("ARENA_AUTOGEN_RUNTIME", "ts");
    const llm = stubLlm(
      ["reviewer"],
      [{ text: `${AUTOGEN_TERMINATE_KEYWORD}: nothing to do` }],
    );
    const events = await collect(new AutogenDriver(), contextWith(llm));
    // Pattern-fallback markers: the speaker-selection reflects only the
    // TypeScript loop emits.
    const reflects = events.filter((event) => event.type === "reflect").map((event) => event.content);
    expect(reflects.some((content) => content.includes("speaker: reviewer"))).toBe(true);
    const complete = events.find((event) => event.type === "complete");
    expect(complete?.metrics?.success).toBe(true);
  });

  it("prewarm resolves to the probed interpreter (null for a missing one)", async () => {
    // auto exercises the real probe path; the bogus interpreter keeps the
    // outcome deterministic on any machine (the probe cache keys on the
    // interpreter name, so no installed-framework machine can flip this).
    vi.stubEnv("ARENA_AUTOGEN_RUNTIME", "auto");
    vi.stubEnv("ARENA_PYTHON", "definitely-not-a-real-interpreter-xyz");
    await expect(prewarmFrameworkRuntime()).resolves.toBeNull();
  });

  it("prewarm skips the probe entirely under ARENA_AUTOGEN_RUNTIME=ts", async () => {
    vi.stubEnv("ARENA_AUTOGEN_RUNTIME", "ts");
    // Contract: resolves null without touching an interpreter (no spawn to observe;
    // the ts knob makes the null outcome unconditional and instant).
    await expect(prewarmFrameworkRuntime()).resolves.toBeNull();
  });
});
