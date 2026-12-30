/**
 * @file delegation policy test
 * @description Locks nested-run toolset inheritance and prompt-note truthfulness.
 */

import { describe, expect, it } from "vitest";
import { PipelineConfigSchema, type AgentDriver, type ArenaEvent, type ToolExecutionResult } from "@agentprism/contracts";
import type { AgentExecutionContext } from "@agentprism/harness";
import { buildSystemUser } from "@agentprism/harness";
import type { McpChildProcess, McpTransport } from "@agentprism/tool-mcp";
import { captureDriver, collect, testDeps, testSpec } from "./run-fixtures.js";

function thought(content: string): ArenaEvent {
  return {
    type: "thought",
    pipeline: "col",
    workspace: "",
    content,
    tool: "",
    args: {},
    result: "",
    step: 0,
    passed: null,
    reason: "",
    metrics: null,
    message: "",
    token_stats: null,
    turn: 0,
    runId: "",
    timestamp: 0,
  };
}

const isChild = (agentId: string): boolean => /\/(sub|ralph-\d+|scatter-\d+)$/.test(agentId);

function config(overrides: Record<string, unknown>): ReturnType<typeof PipelineConfigSchema.parse> {
  return PipelineConfigSchema.parse({ label: "col", harness: "bare", ...overrides });
}

interface ObservedChild {
  agentId: string;
  names: string[];
}

/** Parent runs one delegation tool; children record their effective tool names. */
function delegatingDriver(
  tool: "subagent" | "ralph_loop" | "scatter",
  args: Record<string, unknown>,
  observed: ObservedChild[],
  onParent: (outcome: ToolExecutionResult, parentNames: string[]) => void,
  onChild?: (child: ObservedChild) => void,
): AgentDriver {
  return {
    frameworkId: "policy-stub",
    displayName: "PolicyStub",
    async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
      if (isChild(ctx.identity.agentId)) {
        const child = { agentId: ctx.identity.agentId, names: [...ctx.tools.names].sort() };
        observed.push(child);
        onChild?.(child);
        yield thought("child done\nSTATUS: complete");
        return;
      }
      const outcome = await ctx.tools.execute(tool, args);
      onParent(outcome, [...ctx.tools.names].sort());
      yield* [];
    },
  };
}

describe("nested delegation inherits the parent's effective tool set", () => {
  it("carries skill-policy filtering and in-process MCP tools to every delegation kind", async () => {
    const cases: Array<{ tool: "subagent" | "ralph_loop" | "scatter"; args: Record<string, unknown>; children: number }> = [
      { tool: "subagent", args: { task: "do the thing" }, children: 1 },
      { tool: "ralph_loop", args: { objective: "finish it", max_rounds: 1 }, children: 1 },
      { tool: "scatter", args: { tasks: ["part a", "part b"] }, children: 2 },
    ];
    for (const entry of cases) {
      const observed: ObservedChild[] = [];
      let parentOutcome: ToolExecutionResult | null = null;
      await collect(
        testDeps(),
        testSpec(
          delegatingDriver(entry.tool, entry.args, observed, (outcome) => {
            parentOutcome = outcome;
          }),
          { config: config({ toolset: "full", mcp_policy: "full", skill_policy: "off" }) },
        ),
      );
      expect(observed).toHaveLength(entry.children);
      const withheld =
        entry.tool === "subagent"
          ? ["subagent"]
          : entry.tool === "ralph_loop"
            ? ["subagent", "ralph_loop"]
            : ["subagent", "ralph_loop", "scatter"];
      for (const child of observed) {
        expect(child.names).toContain("mcp__fs_list");
        expect(child.names).toContain("mcp__fs_read");
        expect(child.names).toContain("mcp__fetch_url");
        // skill_policy=off applies to sub-runs, and the active delegation chain
        // withholds its own tools (grandchildren never re-delegate).
        expect(child.names).not.toContain("skill");
        for (const name of withheld) expect(child.names).not.toContain(name);
      }
      expect(parentOutcome).not.toBeNull();
      expect((parentOutcome as ToolExecutionResult | null)?.ok).toBe(true);
    }
  });

  it("inherits only the MCP servers the parent policy actually attached", async () => {
    const observed: ObservedChild[] = [];
    let parentOutcome: ToolExecutionResult | null = null;
    await collect(
      testDeps(),
      testSpec(
        delegatingDriver("subagent", { task: "x" }, observed, (outcome) => {
          parentOutcome = outcome;
        }),
        { config: config({ toolset: "full", mcp_policy: "fs", skill_policy: "off" }) },
      ),
    );
    expect(observed).toHaveLength(1);
    expect(observed[0]!.names).toContain("mcp__fs_list");
    expect(observed[0]!.names).toContain("mcp__fs_read");
    expect(observed[0]!.names).not.toContain("mcp__fetch_url");
    expect(observed[0]!.names).not.toContain("skill");
    expect(parentOutcome).not.toBeNull();
  });

  it("never inherits top-level-only external MCP server tools", async () => {
    const observed: ObservedChild[] = [];
    let parentNames: string[] = [];
    const transport: McpTransport = {
      spawn: () => remoteChild(),
    };
    await collect(
      testDeps(),
      testSpec(
        delegatingDriver("subagent", { task: "x" }, observed, (_outcome, names) => {
          parentNames = names;
        }),
        { config: config({ toolset: "full" }), mcpServers: [{ command: "stub" }], mcpTransport: transport },
      ),
    );
    expect(parentNames).toContain("mcp__ext1__ping");
    expect(observed).toHaveLength(1);
    expect(observed[0]!.names).not.toContain("mcp__ext1__ping");
  });
});

describe("policy application and prompt notes agree with registered tools", () => {
  it("applies skill_policy=off and MCP policy to an explicit allowlist without broadening it", async () => {
    const namesFor = async (policy: string): Promise<string[]> => {
      let seen: string[] = [];
      await collect(
        testDeps(),
        testSpec(
          captureDriver((ctx) => {
            seen = [...ctx.tools.names].sort();
          }),
          {
            config: config({ toolset: "full", mcp_policy: policy, skill_policy: "off" }),
            toolNames: ["read", "skill", "mcp__fs_read", "mcp__fetch_url"],
          },
        ),
      );
      return seen;
    };
    expect(await namesFor("full")).toEqual(["mcp__fetch_url", "mcp__fs_read", "read"]);
    // Policy off never lets an allowlist turn an MCP tool back on.
    expect(await namesFor("off")).toEqual(["read"]);
  });

  it("nested runs of an explicit allowlist inherit only allowed MCP names", async () => {
    const observed: ObservedChild[] = [];
    let parentNames: string[] = [];
    await collect(
      testDeps(),
      testSpec(
        delegatingDriver("subagent", { task: "x" }, observed, (_outcome, names) => {
          parentNames = names;
        }),
        {
          config: config({ toolset: "read_only", mcp_policy: "fs", skill_policy: "off" }),
          toolNames: ["read", "subagent", "mcp__fs_read"],
        },
      ),
    );
    expect(parentNames).toEqual(["mcp__fs_read", "read", "subagent"]);
    expect(observed).toHaveLength(1);
    expect(observed[0]!.names).toEqual(["mcp__fs_read", "read"]);
  });

  it("read_only with mcp_policy=full exposes only the filesystem server and says so", async () => {
    let seen: string[] = [];
    let system = "";
    await collect(
      testDeps(),
      testSpec(
        captureDriver((ctx) => {
          seen = [...ctx.tools.names].sort();
          system = buildSystemUser(ctx).system;
        }),
        { config: config({ toolset: "read_only", mcp_policy: "full", skill_policy: "off", orchestration: "plan_first" }) },
      ),
    );
    expect(seen).toContain("mcp__fs_list");
    expect(seen).toContain("mcp__fs_read");
    expect(seen).not.toContain("mcp__fetch_url");
    expect(seen).not.toContain("plan");
    expect(seen).not.toContain("skill");
    // The notes follow the registered set: fetch and plan are never advertised
    // when the toolset did not attach them.
    expect(system).toContain("mcp__fs_read");
    expect(system).not.toContain("mcp__fetch_url");
    expect(system).not.toContain("plan-first");
  });

  it("read_only sub-runs never inherit fetch MCP or plan/goal tools", async () => {
    const observed: ObservedChild[] = [];
    let parentNames: string[] = [];
    await collect(
      testDeps(),
      testSpec(
        delegatingDriver("subagent", { task: "x" }, observed, (_outcome, names) => {
          parentNames = names;
        }),
        { config: config({ toolset: "read_only", mcp_policy: "full", skill_policy: "off", orchestration: "goal_first" }) },
      ),
    );
    expect(parentNames).toContain("mcp__fs_read");
    expect(parentNames).not.toContain("mcp__fetch_url");
    expect(parentNames).not.toContain("goal");
    expect(observed).toHaveLength(1);
    expect(observed[0]!.names).toContain("mcp__fs_read");
    expect(observed[0]!.names).not.toContain("mcp__fetch_url");
    expect(observed[0]!.names).not.toContain("skill");
    expect(observed[0]!.names).not.toContain("goal");
    expect(observed[0]!.names).not.toContain("plan");
  });
});

/** Minimal MCP child answering the handshake with one advertised tool. */
function remoteChild(): McpChildProcess {
  const queue: string[] = [];
  const waiters: Array<() => void> = [];
  let ended = false;
  let exitResolve: (value: { code: number | null; signal: string | null }) => void = () => {};
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    exitResolve = resolve;
  });
  return {
    write(message: string): void {
      const request = JSON.parse(message) as { id?: number; method?: string };
      if (request.method === "initialize" && request.id !== undefined) {
        queue.push(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { protocolVersion: "2025-11-25" } }));
      } else if (request.method === "tools/list" && request.id !== undefined) {
        queue.push(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: { tools: [{ name: "ping", description: "ping tool", inputSchema: { type: "object", properties: {} } }] },
          }),
        );
      }
      while (waiters.length > 0) (waiters.shift() as () => void)();
    },
    async *messages(): AsyncGenerator<string> {
      for (;;) {
        const next = queue.shift();
        if (next !== undefined) {
          yield next;
          continue;
        }
        if (ended) return;
        await new Promise<void>((resolve) => waiters.push(resolve));
      }
    },
    kill(): void {
      ended = true;
      exitResolve({ code: null, signal: "SIGTERM" });
      while (waiters.length > 0) (waiters.shift() as () => void)();
    },
    exited: () => exited,
  };
}
