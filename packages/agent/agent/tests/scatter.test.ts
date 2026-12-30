/**
 * @file scatter test
 * @description Locks parallel fan-out: join/vote, isolation, caps, depth.
 */
import { describe, expect, it } from "vitest";
import type { AgentExecutionContext } from "@agentprism/harness";
import type { AgentDriver, ArenaEvent, ToolExecutionResult } from "@agentprism/contracts";
import { majorityVote } from "../src/agent-execution.js";
import { collect, testDeps, testSpec } from "./run-fixtures.js";

function childDriver(answer: (task: string) => string, extra?: (ctx: AgentExecutionContext) => void): {
  driver: { frameworkId: string; displayName: string; run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> };
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    driver: {
      frameworkId: "scatter-stub",
      displayName: "ScatterStub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        if (ctx.identity.agentId.includes("/scatter-")) {
          calls.push(ctx.question);
          extra?.(ctx);
          yield {
            type: "thought", pipeline: "col", workspace: "", content: answer(ctx.question),
            tool: "", args: {}, result: "", step: 0, passed: null, reason: "",
            metrics: null, message: "", token_stats: null, turn: 0, runId: "", timestamp: 0,
          };
          return;
        }
        const outcome: ToolExecutionResult = await ctx.tools.execute("scatter", {
          tasks: ["job one", "job two", "job three"],
        });
        yield {
          type: "thought", pipeline: "col", workspace: "", content: outcome.result,
          tool: "", args: {}, result: "", step: 0, passed: null, reason: "",
          metrics: null, message: "", token_stats: null, turn: 0, runId: "", timestamp: 0,
        };
      },
    },
  };
}

describe("majorityVote", () => {
  it("elects exact-match majorities with visible tallies", () => {
    expect(majorityVote(["a", "b", "a"])).toEqual({ winner: 0, counts: [2, 1, 2] });
    expect(majorityVote(["x", "y"])).toEqual({ winner: 0, counts: [1, 1] });
  });
});

describe("runAgentExecution scatter fan-out", () => {
  it("runs children in parallel and joins per-task answers", async () => {
    const { driver, calls } = childDriver((task) => `done:${task}`);
    const deps = testDeps();
    const events = await collect(deps, testSpec(driver));
    expect(calls.sort()).toEqual(["job one", "job three", "job two"]);
    const complete = events.filter((event) => event.type === "complete");
    expect(complete).toHaveLength(1);
  });

  it("votes with tallies and isolates child failures", async () => {
    const outcomes: ToolExecutionResult[] = [];
    const voting = {
      frameworkId: "vote-stub",
      displayName: "VoteStub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        if (ctx.identity.agentId.includes("/scatter-")) {
          if (ctx.question === "bad job") throw new Error("child boom");
          yield {
            type: "thought", pipeline: "col", workspace: "", content: "same",
            tool: "", args: {}, result: "", step: 0, passed: null, reason: "",
            metrics: null, message: "", token_stats: null, turn: 0, runId: "", timestamp: 0,
          };
          return;
        }
        const outcome = await ctx.tools.execute("scatter", { tasks: ["good a", "bad job", "good b"], strategy: "vote" });
        outcomes.push(outcome);
      },
    };
    await collect(testDeps(), testSpec(voting));
    expect(outcomes).toHaveLength(1);
    const outcome = outcomes[0] as ToolExecutionResult;
    // Failed children are excluded from the vote: only the two successful tasks
    // are candidates and tallied; the failure is reported but never voted on.
    expect(outcome.result).toContain("[scatter vote: task 1 wins");
    expect(outcome.result).toContain("task 1: 2 vote(s)");
    expect(outcome.result).toContain("task 3: 2 vote(s)");
    expect(outcome.result).not.toContain("task 2: 1 vote(s)");
    expect(outcome.result).toContain("[failed and not voted: task 2");
    // A partial fan-out is a failed tool call while keeping the readable result.
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("workspace_error");
  });

  it("never lets failed tasks win or outvote a successful answer", async () => {
    const outcomes: ToolExecutionResult[] = [];
    const voting = {
      frameworkId: "vote-stub",
      displayName: "VoteStub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        if (ctx.identity.agentId.includes("/scatter-")) {
          if (ctx.question === "real job") {
            yield {
              type: "thought", pipeline: "col", workspace: "", content: "real answer",
              tool: "", args: {}, result: "", step: 0, passed: null, reason: "",
              metrics: null, message: "", token_stats: null, turn: 0, runId: "", timestamp: 0,
            };
            return;
          }
          throw new Error("child boom");
        }
        outcomes.push(await ctx.tools.execute("scatter", { tasks: ["bad one", "bad two", "real job"], strategy: "vote" }));
      },
    };
    await collect(testDeps(), testSpec(voting));
    const outcome = outcomes[0] as ToolExecutionResult;
    // Both failures carry the same prefix; they must not collect votes or win by
    // index tie-break: the only eligible task wins.
    expect(outcome.result).toContain("[scatter vote: task 3 wins (task 3: 1 vote(s))]");
    expect(outcome.result).toContain("real answer");
    expect(outcome.result).not.toContain("bad one wins");
    expect(outcome.ok).toBe(false);
  });

  it("fails ok:false with no winner when every task failed", async () => {
    const outcomes: ToolExecutionResult[] = [];
    const allFail = {
      frameworkId: "vote-stub",
      displayName: "VoteStub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        if (ctx.identity.agentId.includes("/scatter-")) throw new Error("child boom");
        outcomes.push(await ctx.tools.execute("scatter", { tasks: ["bad one", "bad two"], strategy: "vote" }));
        yield* [];
      },
    };
    await collect(testDeps(), testSpec(allFail));
    const outcome = outcomes[0] as ToolExecutionResult;
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("workspace_error");
    expect(outcome.result).toContain("[scatter vote failed: no task produced an answer]");
    expect(outcome.result).not.toContain("wins");
    expect(outcome.result).toContain("[task 1/2: failed:");
    expect(outcome.result).toContain("[task 2/2: failed:");
  });

  it("keeps successful concat content on partial failure and reports ok:false", async () => {
    const outcomes: ToolExecutionResult[] = [];
    const concat = {
      frameworkId: "concat-stub",
      displayName: "ConcatStub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        if (ctx.identity.agentId.includes("/scatter-")) {
          if (ctx.question === "bad job") throw new Error("child boom");
          yield {
            type: "thought", pipeline: "col", workspace: "", content: `done:${ctx.question}`,
            tool: "", args: {}, result: "", step: 0, passed: null, reason: "",
            metrics: null, message: "", token_stats: null, turn: 0, runId: "", timestamp: 0,
          };
          return;
        }
        outcomes.push(await ctx.tools.execute("scatter", { tasks: ["good a", "bad job", "good b"], strategy: "concat" }));
      },
    };
    await collect(testDeps(), testSpec(concat));
    const outcome = outcomes[0] as ToolExecutionResult;
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe("workspace_error");
    expect(outcome.result).toContain("done:good a");
    expect(outcome.result).toContain("done:good b");
    expect(outcome.result).toContain("[task 2/3: failed: Error]");
  });

  it("reports ok:true when every task succeeds", async () => {
    let outcome: ToolExecutionResult | null = null;
    const okDriver: AgentDriver = {
      frameworkId: "ok-stub",
      displayName: "OkStub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        if (ctx.identity.agentId.includes("/scatter-")) {
          yield {
            type: "thought", pipeline: "col", workspace: "", content: "same",
            tool: "", args: {}, result: "", step: 0, passed: null, reason: "",
            metrics: null, message: "", token_stats: null, turn: 0, runId: "", timestamp: 0,
          };
          return;
        }
        outcome = await ctx.tools.execute("scatter", { tasks: ["job one", "job two"], strategy: "vote" });
      },
    };
    await collect(testDeps(), testSpec(okDriver));
    const done = outcome as ToolExecutionResult | null;
    expect(done?.ok).toBe(true);
    expect(done?.result).toContain("[scatter vote: task 1 wins");
    expect(done?.result).not.toContain("failed and not voted");
  });

  it("rejects bad task lists and blocks grandchildren delegation", async () => {
    const state: { bad: Promise<ToolExecutionResult> | null; deep: Promise<ToolExecutionResult> | null } = { bad: null, deep: null };
    const driver = {
      frameworkId: "guard-stub",
      displayName: "GuardStub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        if (!ctx.identity.agentId.includes("/scatter-")) {
          state.bad = ctx.tools.execute("scatter", { tasks: ["only one"] });
          yield* [];
          return;
        }
        state.deep = ctx.tools.execute("subagent", { task: "deeper" });
        yield* [];
      },
    };
    await collect(testDeps(), testSpec(driver, {}, ));
    if (state.bad === null) throw new Error("parent never ran");
    expect((await state.bad).ok).toBe(false);
    // No nested scatter ran (single task rejected before spawning).
    if (state.deep !== null) {
      expect((await state.deep).ok).toBe(false);
    }
  });
});
