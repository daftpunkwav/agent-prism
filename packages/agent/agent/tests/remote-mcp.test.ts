/**
 * @file remote-mcp tests
 * @description Locks remote MCP attachment gating and child-process teardown.
 */
import { describe, expect, it, vi } from "vitest";
import type { AgentExecutionContext } from "@agentprism/harness";
import type { McpChildProcess, McpTransport } from "@agentprism/tool-mcp";
import { attachRemoteMcpServers } from "../src/agent-execution.js";
import { MapToolRegistry } from "@agentprism/tool-registry";
import { collect, testDeps, testSpec } from "./run-fixtures.js";
import type { ArenaEvent } from "@agentprism/contracts";

/** Builds a minimal connected-duplex child that answers the handshake only. */
function handshakeChild(onKill: () => void, tools: readonly unknown[] = []): McpChildProcess {
  const queue: string[] = [];
  const waiters: Array<() => void> = [];
  let ended = false;
  let exitResolve: (value: { code: number | null; signal: string | null }) => void = () => {};
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    exitResolve = resolve;
  });
  return {
    write(message: string): void {
      const request = JSON.parse(message) as { id?: number; method?: string; params?: { name?: string } };
      if (request.method === "initialize" && request.id !== undefined) {
        queue.push(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0" } },
          }),
        );
      } else if (request.method === "tools/list" && request.id !== undefined) {
        queue.push(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: { tools } }));
      } else if (request.method === "resources/list" && request.id !== undefined) {
        queue.push(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              resources: [{ uri: "file:///workspace/notes.md", name: "notes", mimeType: "text/plain" }],
            },
          }),
        );
      } else if (request.method === "resources/read" && request.id !== undefined) {
        queue.push(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: {
              contents: [{ uri: "file:///workspace/notes.md", mimeType: "text/plain", text: "remote resource content" }],
            },
          }),
        );
      } else if (request.method === "tools/call" && request.id !== undefined) {
        queue.push(
          JSON.stringify({
            jsonrpc: "2.0",
            id: request.id,
            result: { content: [{ type: "text", text: `called ${request.params?.name ?? ""}` }] },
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
      onKill();
      exitResolve({ code: null, signal: "SIGTERM" });
      while (waiters.length > 0) (waiters.shift() as () => void)();
    },
    exited: () => exited,
  };
}

describe("attachRemoteMcpServers", () => {
  it("returns [] for no servers without spawning", async () => {
    const spawn = vi.fn();
    const registry = new MapToolRegistry();
    const clients = await attachRemoteMcpServers(registry, [], { spawn } as unknown as McpTransport);
    expect(clients).toEqual([]);
    expect(spawn).not.toHaveBeenCalled();
    expect(registry.listDefinitions()).toEqual([]);
  });

  it("skips dead servers best-effort", async () => {
    const failing: McpTransport = {
      spawn: () => { throw new Error("no binary"); },
    };
    const registry = new MapToolRegistry();
    const warnings: string[] = [];
    const consoleWarn = console.warn;
    console.warn = (message: string) => { warnings.push(message); };
    try {
      const clients = await attachRemoteMcpServers(registry, [{ command: "missing" }], failing);
      expect(clients).toEqual([]);
      expect(warnings.some((w) => w.includes("skipped"))).toBe(true);
    } finally {
      console.warn = consoleWarn;
    }
  });

  it("never spawns disabled servers", async () => {
    let spawned = 0;
    const transport: McpTransport = {
      spawn: () => {
        spawned += 1;
        return handshakeChild(() => {});
      },
    };
    const registry = new MapToolRegistry();
    const clients = await attachRemoteMcpServers(
      registry,
      [{ command: "stub", enabled: false }, { command: "stub", enabled: true }],
      transport,
    );
    // The disabled entry must not spawn a process; the enabled one still attaches.
    expect(spawned).toBe(1);
    expect(clients).toHaveLength(1);
    clients.forEach((client) => {
      client.close();
    });
  });

  it("authorizes bridged resource tools and executes them through the run tool set", async () => {
    const transport: McpTransport = {
      spawn: () =>
        handshakeChild(() => {}, [{ name: "read_file", description: "reads", inputSchema: { type: "object" } }]),
    };
    const seen: string[][] = [];
    const outcomes: Array<{ ok: boolean; result: string }> = [];
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        seen.push([...ctx.tools.names].filter((name) => name.startsWith("mcp__")).sort());
        outcomes.push(await ctx.tools.execute("mcp__ext1__list_resources", {}, {}));
        outcomes.push(
          await ctx.tools.execute("mcp__ext1__read_resource", { uri: "file:///workspace/notes.md" }, {}),
        );
        yield* [];
      },
    };
    const deps = testDeps();
    await collect(deps, testSpec(driver, { mcpServers: [{ command: "stub" }], mcpTransport: transport }));
    expect(seen).toEqual([
      ["mcp__ext1__list_resources", "mcp__ext1__read_file", "mcp__ext1__read_resource"],
    ]);
    expect(outcomes[0]).toMatchObject({ ok: true });
    expect(outcomes[0]?.result).toContain("file:///workspace/notes.md");
    expect(outcomes[1]).toEqual({ ok: true, result: "remote resource content", fileDiff: null });
  });
});

describe("runAgentExecution remote MCP toolset gate", () => {
  it("never attaches remote servers on read_only columns", async () => {
    const { PipelineConfigSchema } = await import("@agentprism/contracts");
    const seen: string[][] = [];
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        seen.push([...ctx.tools.names]);
        yield* [];
      },
    };
    const deps = testDeps();
    const spec = testSpec(driver, {
      config: PipelineConfigSchema.parse({ label: "col", harness: "bare", toolset: "read_only" }),
      mcpServers: [{ command: "definitely-missing-binary-xyz" }],
    });
    await collect(deps, spec);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.some((n) => n.startsWith("mcp__ext"))).toBe(false);
  });
});

describe("runAgentExecution remote MCP wiring", () => {
  it("invalidates RAG only for remote tools that do not declare readOnlyHint", async () => {
    const tools = [
      { name: "ro", description: "read only", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      { name: "rw", description: "default mutating", inputSchema: { type: "object" } },
    ];
    const transport: McpTransport = { spawn: () => handshakeChild(() => {}, tools) };
    const invalidations: string[] = [];
    const outcomes: boolean[] = [];
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        const original = ctx.rag.invalidate.bind(ctx.rag);
        ctx.rag.invalidate = (workspace: object) => {
          invalidations.push("invalidated");
          original(workspace);
        };
        outcomes.push((await ctx.tools.execute("mcp__ext1__ro", {}, {})).ok);
        outcomes.push((await ctx.tools.execute("mcp__ext1__rw", {}, {})).ok);
        yield* [];
      },
    };
    const deps = testDeps();
    await collect(deps, testSpec(driver, { mcpServers: [{ command: "stub" }], mcpTransport: transport }));
    expect(outcomes).toEqual([true, true]);
    expect(invalidations).toHaveLength(1);
  });

  it("attaches top-level servers and skips nesting", async () => {
    const seen: string[][] = [];
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        seen.push([...ctx.tools.names].filter((n) => n.startsWith("mcp__")).sort());
      },
    };
    const deps = testDeps();
    await collect(deps, testSpec(driver, { mcpServers: [{ command: "definitely-missing-binary-xyz" }] }));
    // Dead server warns and skips: no remote names, run still completes.
    expect(seen).toEqual([[]]);
  });

  it("closes attached server processes when the run ends", async () => {
    let killed = 0;
    const transport: McpTransport = {
      spawn: () => handshakeChild(() => { killed += 1; }),
    };
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(): AsyncGenerator<ArenaEvent> {},
    };
    const deps = testDeps();
    await collect(deps, testSpec(driver, { mcpServers: [{ command: "stub" }], mcpTransport: transport }));
    // The finally path must kill every attached server: no leaked child processes.
    expect(killed).toBe(1);
  });

  it("closes attached server processes when the driver throws", async () => {
    let killed = 0;
    const transport: McpTransport = {
      spawn: () => handshakeChild(() => { killed += 1; }),
    };
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      // biome-ignore lint/correctness/useYield: the stub faults before emitting any event
      async *run(): AsyncGenerator<ArenaEvent> {
        throw new Error("driver exploded");
      },
    };
    const deps = testDeps();
    await collect(deps, testSpec(driver, { mcpServers: [{ command: "stub" }], mcpTransport: transport }));
    expect(killed).toBe(1);
  });

  it("closes attached server processes when the run is cancelled", async () => {
    let killed = 0;
    const transport: McpTransport = {
      spawn: () => handshakeChild(() => { killed += 1; }),
    };
    const controller = new AbortController();
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(): AsyncGenerator<ArenaEvent> {
        controller.abort();
        const aborted = new Error("Aborted");
        aborted.name = "AbortError";
        throw aborted;
      },
    };
    const deps = testDeps();
    let thrown: unknown = null;
    try {
      await collect(
        deps,
        testSpec(driver, { mcpServers: [{ command: "stub" }], mcpTransport: transport, signal: controller.signal }),
      );
    } catch (error) {
      thrown = error;
    }
    // Cancellation propagates (the caller owns the cancelled terminal) and the
    // spawned server process is still killed by the finally.
    expect((thrown as Error | null)?.name).toBe("AbortError");
    expect(killed).toBe(1);
  });

  it("never attaches a disabled server during a run", async () => {
    let killed = 0;
    const transport: McpTransport = {
      spawn: () => handshakeChild(() => { killed += 1; }),
    };
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(): AsyncGenerator<ArenaEvent> {},
    };
    const deps = testDeps();
    await collect(
      deps,
      testSpec(driver, { mcpServers: [{ command: "stub", enabled: false }], mcpTransport: transport }),
    );
    // Nothing spawned, so nothing to kill: the operator's disable toggle holds.
    expect(killed).toBe(0);
  });
});
