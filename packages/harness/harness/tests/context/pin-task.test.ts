/**
 * @file pin-task tests
 * @description Locks task preservation across trimming strategies: a long tool loop
 *              must keep the current user question and the system task anchor.
 */

import { describe, expect, it } from "vitest";
import type { LlmMessage } from "@agentprism/contracts";
import { prepareMessagesForLlm, type AssembleOptions } from "../../src/context/messages.js";
import { finishContextPipeline } from "../../src/context/pipeline.js";

function longToolLoop(): LlmMessage[] {
  const messages: LlmMessage[] = [
    { role: "system", content: "SYSTEM" },
    { role: "user", content: "THE-TASK" },
  ];
  for (let index = 0; index < 8; index += 1) {
    messages.push({
      role: "assistant",
      content: "",
      toolCalls: [{ id: `call-${index}`, name: "read", args: { path: "file.txt" } }],
    });
    messages.push({ role: "tool", content: `result-${index}`, toolCallId: `call-${index}`, name: "read" });
  }
  return messages;
}

function hasTask(messages: LlmMessage[]): boolean {
  return messages.some((message) => message.role === "user" && message.content === "THE-TASK");
}

describe("task preservation across context strategies", () => {
  const cases: Array<[string, AssembleOptions]> = [
    ["sliding", { windowSize: 4 }],
    ["tool_tail", { windowSize: 4 }],
    ["summary", { windowSize: 4 }],
    ["vector", { windowSize: 4 }],
    ["hybrid", { windowSize: 4 }],
    ["token_budget", { tokenBudgetChars: 30, tokenBudgetKeepTurns: 1 }],
    ["budget", { budgetTokens: 12 }],
    ["checkpoint", { compactTargetTokens: 40 }],
  ];
  for (const [strategy, options] of cases) {
    it(`keeps the current user task under ${strategy}`, () => {
      const prepared = prepareMessagesForLlm(longToolLoop(), strategy, options);
      expect(hasTask(prepared)).toBe(true);
      expect(prepared.length).toBeLessThan(longToolLoop().length);
    });
  }

  it("keeps exactly one copy when the window already contains the task", () => {
    const prepared = prepareMessagesForLlm(longToolLoop(), "sliding", { windowSize: 100 });
    expect(prepared.filter((message) => message.role === "user" && message.content === "THE-TASK")).toHaveLength(1);
  });

  it("restores the system task anchor after trimming dropped the original user message", () => {
    const prepared = prepareMessagesForLlm(longToolLoop(), "sliding");
    const grounded = finishContextPipeline(prepared);
    const system = grounded[0];
    expect(system?.role).toBe("system");
    if (system?.role !== "system") throw new Error("system missing");
    expect(system.content).toContain("[Unique task]");
    expect(system.content).toContain("THE-TASK");
  });

  it("does not pin an injected [Task anchor] user message", () => {
    const messages: LlmMessage[] = [
      { role: "system", content: "SYSTEM" },
      { role: "user", content: "THE-TASK" },
      { role: "user", content: "[Task anchor] injected" },
      ...Array.from({ length: 8 }, (_, index) => [
        {
          role: "assistant" as const,
          content: "",
          toolCalls: [{ id: `call-${index}`, name: "read", args: {} }],
        },
        { role: "tool" as const, content: "ok", toolCallId: `call-${index}`, name: "read" },
      ]).flat(),
    ];
    const prepared = prepareMessagesForLlm(messages, "sliding");
    expect(hasTask(prepared)).toBe(true);
    expect(prepared.some((message) => message.role === "user" && message.content === "[Task anchor] injected")).toBe(false);
  });
});
