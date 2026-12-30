/**
 * @file self-critique-driver test
 * @description Locks per-batch critic scoring and redirect budgets.
 */
import { describe, expect, it } from "vitest";
import type { ArenaEvent, LlmAdapter, LlmInvokeResult, LlmStreamPart, ToolDefinition } from "@agentprism/contracts";
import { PipelineConfigSchema } from "@agentprism/contracts";
import { RagStoreCache } from "@agentprism/harness";
import type { AgentExecutionContext } from "@agentprism/harness";
import { MapToolRegistry } from "@agentprism/tool-registry";
import { TokenTracker } from "@agentprism/telemetry";
import { SystemClock } from "@agentprism/runtime";
import { parseCriticVerdict, SelfCritiqueDriver } from "../src/self-critique-driver.js";

function stubLlm(invokes: string[], streams: Array<{ text?: string; toolCalls?: LlmInvokeResult["toolCalls"] }>): LlmAdapter {
  let invokeAt = 0;
  let streamAt = 0;
  return {
    async invoke(): Promise<LlmInvokeResult> {
      const text = invokes[Math.min(invokeAt++, invokes.length - 1)] ?? "";
      // Critic calls report vendor usage like a real provider response does.
      return { text, toolCalls: [], usage: { prompt_tokens: 11, completion_tokens: 7 } };
    },
    async *stream(): AsyncGenerator<LlmStreamPart> {
      const reply = streams[Math.min(streamAt++, streams.length - 1)] ?? {};
      if (reply.text) yield { text: reply.text };
      if (reply.toolCalls) yield { toolCalls: reply.toolCalls };
    },
  };
}

function contextWith(llm: LlmAdapter, reasoning: string = "react", maxSteps: number = 6): AgentExecutionContext {
  const registry = new MapToolRegistry();
  registry.register({
    name: "read",
    description: "read",
    jsonSchema: { type: "object", properties: {} },
    mutatesWorkspace: false,
    execute: async () => ({ result: "content", fileDiff: null, ok: true }),
  } as ToolDefinition);
  const names = new Set(["read"]);
  const workspace = { name: "ws", cwd: () => "/tmp/ws", fs: {} } as unknown as AgentExecutionContext["workspace"];
  return {
    identity: { agentId: "a", runId: "r" },
    config: PipelineConfigSchema.parse({ label: "col", harness: "bare", max_steps: maxSteps, reasoning }),
    question: "q",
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
  };
}

async function collect(ctx: AgentExecutionContext): Promise<ArenaEvent[]> {
  const events: ArenaEvent[] = [];
  for await (const event of new SelfCritiqueDriver().run(ctx)) events.push(event);
  return events;
}

describe("parseCriticVerdict", () => {
  it("parses scores and notes, rejecting malformed replies", () => {
    expect(parseCriticVerdict("SCORE: 8\nNEXT: DONE")).toEqual({ score: 8, note: "NEXT: DONE", done: true });
    expect(parseCriticVerdict("score: 3\nnext: retry the write")).toEqual({
      score: 3,
      note: "next: retry the write",
      done: false,
    });
    expect(parseCriticVerdict("looks fine")).toBeNull();
  });

  it("reads DONE only as the next action, never as a word inside prose", () => {
    expect(parseCriticVerdict("SCORE: 2\nNEXT: the script is half done")?.done).toBe(false);
    expect(parseCriticVerdict("SCORE: 2\nNEXT: rewrite the DONE flag in main()")?.done).toBe(false);
    expect(parseCriticVerdict("SCORE: 5\nDONE")?.done).toBe(true);
    expect(parseCriticVerdict("SCORE: 5\nNEXT: DONE, then summarize")?.done).toBe(true);
    expect(parseCriticVerdict("SCORE: 5")?.done).toBe(false);
  });
});

describe("SelfCritiqueDriver", () => {
  it("scores batches and finishes when the critic is satisfied", async () => {
    const llm = stubLlm(["SCORE: 7\nNEXT: DONE"], [
      { text: "acting", toolCalls: [{ id: "c1", name: "read", args: {} }] },
      { text: "final answer here" },
    ]);
    const events = await collect(contextWith(llm));
    const types = events.map((e) => e.type);
    expect(types).toContain("action");
    expect(types).toContain("reflect");
    expect(types).toContain("complete");
    const verdicts = events.filter((e) => e.type === "reflect").map((e) => e.content);
    expect(verdicts.some((c) => c.includes("Critic score 7"))).toBe(true);
    const complete = events.find((e) => e.type === "complete");
    expect(complete?.metrics?.success).toBe(true);
    // Two executor turns plus both per-batch critic calls.
    expect(complete?.metrics?.steps).toBe(4);
  });

  it("keeps looping after a tool batch when max_steps is the unlimited sentinel", async () => {
    const llm = stubLlm(["SCORE: 9\nNEXT: DONE"], [
      { text: "writing the script", toolCalls: [{ id: "c1", name: "read", args: {} }] },
      { text: "final answer" },
    ]);
    const events = await collect(contextWith(llm, "react", -1));
    expect(events.filter((e) => e.type === "step_start")).toHaveLength(2);
  });

  it("redirects on low scores within budget", async () => {
    const llm = stubLlm(
      ["SCORE: 2\nNEXT: actually write the file", "SCORE: 9\nNEXT: DONE"],
      [
        { text: "vague", toolCalls: [{ id: "c1", name: "read", args: {} }] },
        { text: "concrete work" },
      ],
    );
    const events = await collect(contextWith(llm));
    const verdicts = events.filter((e) => e.type === "reflect").map((e) => e.content);
    expect(verdicts.some((c) => c.includes("Critic redirect 1/2"))).toBe(true);
    expect(events.some((e) => e.type === "complete")).toBe(true);
  });

  it("redirects a low-scoring tool-free turn whose note merely mentions being done", async () => {
    const llm = stubLlm(
      ["SCORE: 2\nNEXT: the task is half done", "SCORE: 9\nNEXT: DONE"],
      [{ text: "no work yet" }, { text: "final answer" }],
    );
    const events = await collect(contextWith(llm));
    const verdicts = events.filter((e) => e.type === "reflect").map((e) => e.content);
    expect(verdicts.some((c) => c.includes("Critic redirect 1/2"))).toBe(true);
    expect(events.filter((e) => e.type === "step_start")).toHaveLength(2);
  });

  it("emits temp/model/max_steps in the Step-0 config banner", async () => {
    const llm = stubLlm(["SCORE: 9\nNEXT: DONE"], [{ text: "final answer" }]);
    const events = await collect(contextWith(llm));
    const banner = events.find((e) => e.type === "thought");
    expect(banner?.content).toContain("temp=0");
    expect(banner?.content).toContain("model=");
    expect(banner?.content).toContain("max_steps=6");
  });

  it("records every critic call in the token ledger", async () => {
    // Tool batch (critic #1) then a tool-free turn (critic #2): both are real
    // model calls, so both must land in the run's token stats.
    const llm = stubLlm(["SCORE: 9\nNEXT: DONE", "SCORE: 9\nNEXT: DONE"], [
      { text: "work", toolCalls: [{ id: "c1", name: "read", args: {} }] },
      { text: "final answer" },
    ]);
    const events = await collect(contextWith(llm));
    const complete = events.find((e) => e.type === "complete");
    expect(complete?.token_stats?.input_tokens).toBe(22);
    expect(complete?.token_stats?.output_tokens).toBe(14);
  });

  it("fails the column when a critic call throws instead of treating it as done", async () => {
    let streamCalls = 0;
    const base = stubLlm(["SCORE: 9\nNEXT: DONE"], [{ text: "final answer" }]);
    const llm: LlmAdapter = {
      invoke: async () => {
        throw new Error("critic down");
      },
      async *stream(messages, options) {
        streamCalls += 1;
        yield* base.stream(messages, options);
      },
    };
    const events = await collect(contextWith(llm));
    expect(streamCalls).toBe(1);
    expect(events.some((e) => e.type === "error")).toBe(true);
    const complete = events.find((e) => e.type === "complete");
    expect(complete?.metrics?.success).toBe(false);
  });

  it("fails the column when the critic replies without a parseable score", async () => {
    const llm = stubLlm(["looks fine to me"], [{ text: "final answer" }]);
    const events = await collect(contextWith(llm));
    expect(events.some((e) => e.type === "error" && e.message.includes("CriticResponseError"))).toBe(true);
    const complete = events.find((e) => e.type === "complete");
    expect(complete?.metrics?.success).toBe(false);
  });

  it("counts critic calls against max_steps and fails when the budget stops the loop", async () => {
    const llm = stubLlm(["SCORE: 9\nNEXT: DONE"], [
      { text: "still working", toolCalls: [{ id: "c1", name: "read", args: {} }] },
    ]);
    const events = await collect(contextWith(llm, "react", 2));
    const complete = events.find((e) => e.type === "complete");
    expect(complete?.metrics?.steps).toBe(2);
    expect(complete?.metrics?.success).toBe(false);
    expect(events.some((e) => e.type === "error" && e.message.includes("step budget exhausted"))).toBe(true);
  });
});

describe("criticBudgetFor", () => {
  it("grants reflexion one extra redirect", async () => {
    const { criticBudgetFor } = await import("../src/self-critique-driver.js");
    expect(criticBudgetFor("react")).toBe(2);
    expect(criticBudgetFor("reflexion")).toBe(3);
  });

  it("reflexion sustains three low-score redirects", async () => {
    const llm = stubLlm(
      ["SCORE: 1\nNEXT: try harder", "SCORE: 1\nNEXT: try again", "SCORE: 1\nNEXT: last try", "SCORE: 9\nNEXT: DONE"],
      [{ text: "w1" }, { text: "w2" }, { text: "w3" }, { text: "w4" }, { text: "final" }],
    );
    const events = await collect(contextWith(llm, "reflexion", 12));
    const verdicts = events.filter((e) => e.type === "reflect").map((e) => e.content);
    expect(verdicts.some((c) => c.includes("Critic redirect 3/3"))).toBe(true);
    expect(events.find((e) => e.type === "complete")?.metrics?.success).toBe(true);
  });
});
