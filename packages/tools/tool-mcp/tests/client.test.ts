/**
 * @file client test
 * @description Locks MCP handshake, listing, calls, timeouts, and server errors.
 */
import { describe, expect, it } from "vitest";
import { MapToolRegistry } from "@agentprism/tool-registry";
import {
  MCP_LATEST_PROTOCOL_VERSION,
  MCP_MAX_LIST_PAGES,
  MCP_SUPPORTED_PROTOCOL_VERSIONS,
  McpClient,
  McpError,
  mcpContentToText,
} from "../src/client.js";
import { registerRemoteMcpTools, remoteToolName } from "../src/remote-tools.js";
import { MAX_MCP_TEXT_CHARS } from "../src/text-bound.js";
import { MAX_FRAME_BUFFER_CHARS, frameMessage, FrameDecoder } from "../src/transport.js";
import type { McpChildProcess, McpTransport } from "../src/transport.js";

/** In-memory duplex: scripted replies per method, observable writes. */
function fakeTransport(
  handlers: Record<string, (params: Record<string, unknown>) => unknown>,
  options: { malformed?: boolean; neverReply?: boolean; silentMethods?: readonly string[]; onKill?: () => void } = {},
): McpTransport & { writes: string[] } {
  const writes: string[] = [];
  return {
    writes,
    spawn: (): McpChildProcess => {
      const pending: string[] = [];
      const waiters: Array<() => void> = [];
      let ended = false;
      const wake = (): void => {
        while (pending.length > 0 && waiters.length > 0) (waiters.shift() as () => void)();
      };
      return {
        write(message: string): void {
          writes.push(message);
          if (options.neverReply) return;
          const request = JSON.parse(message) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (request.id === undefined || request.method === undefined) return;
          // Method-level silence: models a remote call that never answers while
          // the rest of the server keeps working (cancel-latency cases).
          if (options.silentMethods?.includes(request.method) === true) return;
          const respond = (payload: unknown): void => {
            const body = JSON.stringify({ jsonrpc: "2.0", id: request.id, ...(payload as Record<string, unknown>) });
            pending.push(options.malformed === true ? body.slice(0, 10) : body);
            wake();
          };
          const handler = handlers[request.method];
          if (handler === undefined) {
            respond({ error: { code: -32601, message: "Method not found" } });
            return;
          }
          try {
            respond({ result: handler(request.params ?? {}) });
          } catch (error) {
            respond({ error: { code: -32000, message: (error as Error).message } });
          }
        },
        async *messages(): AsyncGenerator<string> {
          for (;;) {
            const next = pending.shift();
            if (next !== undefined) {
              if (options.malformed === true) {
                // Malformed bodies are skipped by the client pump; end the stream.
                return;
              }
              yield next;
              continue;
            }
            if (ended) return;
            await new Promise<void>((resolve) => waiters.push(resolve));
          }
        },
        kill(): void {
          ended = true;
          options.onKill?.();
          while (waiters.length > 0) (waiters.shift() as () => void)();
        },
        exited: async () => ({ code: 0, signal: null }),
      };
    },
  };
}

const TOOLS = [
  { name: "read_file", description: "reads", inputSchema: { type: "object" } },
  { name: "boom", description: "fails", inputSchema: { type: "object" } },
];

function serverHandlers(): Record<string, (params: Record<string, unknown>) => unknown> {
  return {
    initialize: () => ({ protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0" } }),
    "tools/list": () => ({ tools: TOOLS }),
    "tools/call": (params) => {
      if ((params as { name?: string }).name === "boom") return { isError: true, content: [{ type: "text", text: "kaboom" }] };
      return { content: [{ type: "text", text: `contents of ${JSON.stringify((params as { arguments?: unknown }).arguments)}` }] };
    },
    "resources/list": () => ({
      resources: [
        { uri: "file:///workspace/notes.md", name: "notes", description: "run notes", mimeType: "text/markdown" },
        { uri: "file:///workspace/plan.md", name: "plan" },
      ],
    }),
    "resources/read": (params) => ({
      contents: [{ uri: (params as { uri?: string }).uri ?? "", mimeType: "text/markdown", text: "hello context" }],
    }),
  };
}

/** Valid initialize result for negotiation tests. */
function initializeResult(protocolVersion: unknown = MCP_LATEST_PROTOCOL_VERSION): Record<string, unknown> {
  return { protocolVersion, capabilities: {}, serverInfo: { name: "fake", version: "0" } };
}

describe("McpClient", () => {
  it("handshakes, lists, and calls tools", async () => {
    const transport = fakeTransport(serverHandlers());
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      expect(transport.writes.some((w) => w.includes("notifications/initialized"))).toBe(true);
      const tools = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(["read_file", "boom"]);
      expect(await client.callTool("read_file", { path: "a" })).toContain("a");
      await expect(client.callTool("boom", {})).rejects.toThrow(McpError);
    } finally {
      client.close();
    }
  });

  it("times out and surfaces unknown methods", async () => {
    const hanging = fakeTransport({}, { neverReply: true });
    await expect(McpClient.connect(hanging, { command: "fake", timeoutMs: 30 })).rejects.toThrow(/timed out|handshake/);
    const transport = fakeTransport({
      initialize: () => ({ protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0" } }),
    });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      await expect(client.callTool("nope", {})).rejects.toThrow(McpError);
    } finally {
      client.close();
    }
  });

  /**
   * A server that died after the handshake must fail later requests fast with
   * "server stream ended" instead of burning the full per-request timeout on a
   * dead pipe. The pump resets when the stream ends so a later request re-pumps
   * and observes the ended transport immediately.
   */
  it("fails a post-mortem request fast instead of burning the timeout", async () => {
    let child: McpChildProcess | null = null;
    const queue: string[] = [];
    const waiters: Array<() => void> = [];
    let ended = false;
    const wake = (): void => {
      while (queue.length > 0 && waiters.length > 0) (waiters.shift() as () => void)();
    };
    const transport: McpTransport = {
      spawn: () => {
        child = {
          write(message: string): void {
            if (ended) return;
            const request = JSON.parse(message) as { id?: number };
            if (request.id === undefined) return;
            queue.push(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0" } },
              }),
            );
            wake();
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
            while (waiters.length > 0) (waiters.shift() as () => void)();
          },
          exited: async () => ({ code: 0, signal: null }),
        };
        return child;
      },
    };
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1500 });
    // The server dies right after the handshake; let the pump observe the ended
    // stream and settle before the next request (the regression case).
    (child as unknown as McpChildProcess).kill();
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await expect(client.listTools()).rejects.toThrow(/server stream ended/);
  });

  /**
   * A server-initiated request answered while the child's pipe is already broken
   * makes the pump's own write throw. The pump promise is never awaited, so that
   * exception must be caught (and logged) instead of escaping as an unhandled
   * rejection that crashes the host.
   */
  it("catches a pump-side write failure instead of leaking an unhandled rejection", async () => {
    const rejections: unknown[] = [];
    const onRejection = (reason: unknown): void => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onRejection);
    let writes = 0;
    const queue: string[] = [];
    const waiters: Array<() => void> = [];
    const wake = (): void => {
      while (queue.length > 0 && waiters.length > 0) (waiters.shift() as () => void)();
    };
    const transport: McpTransport = {
      spawn: () => ({
        write(message: string): void {
          writes += 1;
          const request = JSON.parse(message) as { id?: number };
          if (writes === 1) {
            // Handshake reply.
            queue.unshift(
              JSON.stringify({
                jsonrpc: "2.0",
                id: request.id,
                result: { protocolVersion: "2024-11-05", capabilities: {}, serverInfo: { name: "fake", version: "0" } },
              }),
            );
            wake();
            return;
          }
          if (writes === 2) {
            // With the handshake notification the server sends a request of its
            // own; the client answers through a pipe that is already broken.
            queue.push(JSON.stringify({ jsonrpc: "2.0", id: 77, method: "roots/list", params: {} }));
            wake();
            return;
          }
          throw new Error("EPIPE: pipe broken");
        },
        async *messages(): AsyncGenerator<string> {
          for (;;) {
            const next = queue.shift();
            if (next !== undefined) {
              yield next;
              continue;
            }
            await new Promise<void>((resolve) => waiters.push(resolve));
          }
        },
        kill(): void {},
        exited: async () => ({ code: 0, signal: null }),
      }),
    };
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      // Let the pump reach the server-initiated request and hit the throwing write.
      await new Promise<void>((resolve) => setTimeout(resolve, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onRejection);
      client.close();
    }
  });
});

describe("McpClient protocol negotiation", () => {
  it("requests the latest protocol version and accepts a supported downgrade", async () => {
    const transport = fakeTransport({ initialize: () => initializeResult("2024-11-05") });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const init = transport.writes
        .map((write) => JSON.parse(write) as { method?: string; params?: Record<string, unknown> })
        .find((message) => message.method === "initialize");
      expect(init?.params?.protocolVersion).toBe(MCP_LATEST_PROTOCOL_VERSION);
      expect(client.protocolVersion).toBe("2024-11-05");
      expect(transport.writes.some((write) => write.includes("notifications/initialized"))).toBe(true);
    } finally {
      client.close();
    }
  });

  it("accepts every supported protocol version", async () => {
    for (const version of MCP_SUPPORTED_PROTOCOL_VERSIONS) {
      const transport = fakeTransport({ initialize: () => initializeResult(version) });
      const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
      try {
        expect(client.protocolVersion).toBe(version);
      } finally {
        client.close();
      }
    }
  });

  it("fails closed on an unsupported protocol version and kills the server", async () => {
    let killed = 0;
    const transport = fakeTransport(
      { initialize: () => initializeResult("2099-01-01") },
      { onKill: () => { killed += 1; } },
    );
    await expect(McpClient.connect(transport, { command: "fake", timeoutMs: 1000 })).rejects.toThrow(
      /unsupported protocol version "2099-01-01"/,
    );
    expect(killed).toBe(1);
    expect(transport.writes.some((write) => write.includes("notifications/initialized"))).toBe(false);
  });

  it("fails closed when initialize omits or mistypes protocolVersion", async () => {
    for (const result of [{ capabilities: {} }, { protocolVersion: 20241105 }, null]) {
      const transport = fakeTransport({ initialize: () => result });
      await expect(McpClient.connect(transport, { command: "fake", timeoutMs: 1000 })).rejects.toThrow(
        /no protocolVersion/,
      );
    }
  });
});

describe("McpClient pagination", () => {
  const toolPage = (names: string[], nextCursor?: string): Record<string, unknown> => ({
    tools: names.map((name) => ({ name, description: name, inputSchema: { type: "object" } })),
    ...(nextCursor === undefined ? {} : { nextCursor }),
  });

  it("merges pages of tools/list and carries the server cursor", async () => {
    const cursors: Array<string | undefined> = [];
    const transport = fakeTransport({
      initialize: () => initializeResult(),
      "tools/list": (params) => {
        const cursor = typeof params.cursor === "string" ? params.cursor : undefined;
        cursors.push(cursor);
        if (cursor === undefined) return toolPage(["page1"], "cursor-2");
        if (cursor === "cursor-2") return toolPage(["page2"], "cursor-3");
        if (cursor === "cursor-3") return toolPage(["page3"]);
        throw new Error(`unexpected cursor ${String(cursor)}`);
      },
    });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const tools = await client.listTools();
      expect(tools.map((tool) => tool.name)).toEqual(["page1", "page2", "page3"]);
      expect(cursors).toEqual([undefined, "cursor-2", "cursor-3"]);
      const requests = transport.writes
        .map((write) => JSON.parse(write) as { method?: string; params?: Record<string, unknown> })
        .filter((message) => message.method === "tools/list");
      expect(requests.map((request) => request.params?.cursor)).toEqual([undefined, "cursor-2", "cursor-3"]);
    } finally {
      client.close();
    }
  });

  it("fails closed when tools/list repeats a cursor", async () => {
    let calls = 0;
    const transport = fakeTransport({
      initialize: () => initializeResult(),
      "tools/list": () => {
        calls += 1;
        return toolPage([`page${calls}`], "same-cursor");
      },
    });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      await expect(client.listTools()).rejects.toThrow(/repeated cursor "same-cursor"/);
      expect(calls).toBe(2);
    } finally {
      client.close();
    }
  });

  it("fails closed after the pagination page cap", async () => {
    let calls = 0;
    const transport = fakeTransport({
      initialize: () => initializeResult(),
      "tools/list": () => {
        calls += 1;
        return toolPage([], `cursor-${calls}`);
      },
    });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      await expect(client.listTools()).rejects.toThrow(new RegExp(`${MCP_MAX_LIST_PAGES}-page limit`));
      expect(calls).toBe(MCP_MAX_LIST_PAGES);
    } finally {
      client.close();
    }
  });

  it("fails closed on a non-string nextCursor", async () => {
    const transport = fakeTransport({
      initialize: () => initializeResult(),
      "tools/list": () => ({ tools: [], nextCursor: 42 }),
    });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      await expect(client.listTools()).rejects.toThrow(/non-string nextCursor/);
    } finally {
      client.close();
    }
  });

  it("merges pages of resources/list, forwards the cursor, and rejects loops", async () => {
    const cursors: Array<string | undefined> = [];
    const transport = fakeTransport({
      initialize: () => initializeResult(),
      "resources/list": (params) => {
        const cursor = typeof params.cursor === "string" ? params.cursor : undefined;
        cursors.push(cursor);
        if (cursor === undefined) return { resources: [{ uri: "file:///a.md", name: "a" }], nextCursor: "r2" };
        if (cursor === "r2") return { resources: [{ uri: "file:///b.md", name: "b" }] };
        throw new Error(`unexpected cursor ${String(cursor)}`);
      },
    });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const resources = await client.listResources();
      expect(resources.map((resource) => resource.uri)).toEqual(["file:///a.md", "file:///b.md"]);
      expect(cursors).toEqual([undefined, "r2"]);
    } finally {
      client.close();
    }

    let calls = 0;
    const looping = fakeTransport({
      initialize: () => initializeResult(),
      "resources/list": () => {
        calls += 1;
        return { resources: [], nextCursor: "loop" };
      },
    });
    const loopingClient = await McpClient.connect(looping, { command: "fake", timeoutMs: 1000 });
    try {
      await expect(loopingClient.listResources()).rejects.toThrow(/resources\/list repeated cursor "loop"/);
      expect(calls).toBe(2);
    } finally {
      loopingClient.close();
    }
  });
});

describe("mcpContentToText", () => {
  it("joins text blocks and notes others", () => {
    expect(mcpContentToText([{ type: "text", text: "hi" }])).toBe("hi");
    expect(mcpContentToText([{ type: "image" }])).toContain("omitted");
    expect(mcpContentToText("nope")).toContain("no content");
  });
});

describe("McpClient resources", () => {
  it("lists resources and reads text content", async () => {
    const transport = fakeTransport(serverHandlers());
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const resources = await client.listResources();
      expect(resources).toHaveLength(2);
      expect(resources[0]).toMatchObject({ uri: "file:///workspace/notes.md", name: "notes" });
      expect(await client.readResource("file:///workspace/notes.md")).toContain("hello context");
    } finally {
      client.close();
    }
  });

  it("returns a sentinel for empty resource content", async () => {
    const handlers = serverHandlers();
    handlers["resources/read"] = () => ({ contents: [] });
    const transport = fakeTransport(handlers);
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      expect(await client.readResource("file:///empty.md")).toContain("empty");
    } finally {
      client.close();
    }
  });

  it("formats binary and unknown content blocks as omissions", async () => {
    const handlers = serverHandlers();
    handlers["resources/read"] = () => ({
      contents: [
        { uri: "file:///a.bin", mimeType: "application/octet-stream", blob: "AAAA" },
        { uri: "file:///b.txt", mimeType: "text/plain", text: "plain text" },
        { uri: "file:///c.weird", mimeType: "application/x-custom" },
      ],
    });
    const transport = fakeTransport(handlers);
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const out = await client.readResource("file:///bundle");
      expect(out).toContain("binary resource content omitted (application/octet-stream)");
      expect(out).toContain("plain text");
      expect(out).toContain("resource content omitted (application/x-custom)");
    } finally {
      client.close();
    }
  });

  it("fails closed when resources/read returns no contents array", async () => {
    const handlers = serverHandlers();
    handlers["resources/read"] = () => ({});
    const transport = fakeTransport(handlers);
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      await expect(client.readResource("file:///broken")).rejects.toThrow(/no contents array/);
    } finally {
      client.close();
    }
  });
});

describe("McpClient tool annotations", () => {
  it("parses boolean-only annotation hints and ignores non-boolean values", async () => {
    const tools = [
      {
        name: "full",
        description: "all hints",
        inputSchema: { type: "object" },
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
          title: "ignored",
        },
      },
      {
        name: "partial",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: "yes", destructiveHint: true, idempotentHint: 1 },
      },
      { name: "none", inputSchema: { type: "object" } },
      { name: "wrong-shape", inputSchema: { type: "object" }, annotations: "readOnly" },
    ];
    const transport = fakeTransport({ ...serverHandlers(), "tools/list": () => ({ tools }) });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const parsed = await client.listTools();
      const annotationsOf = (name: string) => parsed.find((tool) => tool.name === name)?.annotations;
      expect(annotationsOf("full")).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      });
      expect(annotationsOf("partial")).toEqual({ destructiveHint: true });
      expect(annotationsOf("none")).toBeUndefined();
      expect(annotationsOf("wrong-shape")).toBeUndefined();
    } finally {
      client.close();
    }
  });
});

describe("registerRemoteMcpTools", () => {  it("bridges remote tools with namespaced names and allowlists", async () => {
    const transport = fakeTransport(serverHandlers());
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const registry = new MapToolRegistry();
      const names = await registerRemoteMcpTools(registry, client, "fs!", ["read_file"]);
      // The allowlist gates server tools only; the fixed read-only resource
      // bridge tools are registered for every attached server.
      expect(names).toEqual(["mcp__fs__list_resources", "mcp__fs__read_file", "mcp__fs__read_resource"]);
      expect(names).toContain(remoteToolName("fs!", "read_file"));
      const readName = remoteToolName("fs!", "read_file");
      expect(readName).toBe("mcp__fs__read_file");
      const ws = { name: "ws", root: "", cwd: () => "", fs: null };
      const out = await registry.execute(ws, readName, { path: "a" }, {});
      expect(out.ok).toBe(true);
      expect(out.result).toContain("a");
    } finally {
      client.close();
    }
  });

  it("stops waiting on a remote call when the caller aborts", async () => {
    // The call itself never answers: without the abort race the bridged tool
    // would sit on the per-request timeout (30s by default) before the cancelled
    // column could tear down, and would report a timeout instead of a cancel.
    const transport = fakeTransport(serverHandlers(), { silentMethods: ["tools/call"] });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1500 });
    try {
      const registry = new MapToolRegistry();
      const names = await registerRemoteMcpTools(registry, client, "ext1", ["read_file"]);
      const ws = { name: "ws", root: "", cwd: () => "", fs: null };
      const controller = new AbortController();
      const started = Date.now();
      const call = registry.execute(ws, remoteToolName("ext1", "read_file"), { path: "a" }, { signal: controller.signal });
      expect(names).toContain(remoteToolName("ext1", "read_file"));
      setTimeout(() => controller.abort(), 10);
      await expect(call).rejects.toMatchObject({ name: "AbortError" });
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      client.close();
    }
  });

  it("sanitizes provider-invalid remote names and skips unresolvable conflicts", async () => {
    const tools = [
      { name: "issues.create", description: "dotted", inputSchema: { type: "object" } },
      { name: "issues/create", description: "slashed", inputSchema: { type: "object" } },
      { name: "x".repeat(80), description: "too long", inputSchema: { type: "object" } },
    ];
    const transport = fakeTransport({ ...serverHandlers(), "tools/list": () => ({ tools }) });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const registry = new MapToolRegistry();
      const names = await registerRemoteMcpTools(registry, client, "ext1");
      // Both dotted and slashed names sanitize to one bridged name: the first wins
      // (registering the second would point the name at the wrong tool), and the
      // 80-char name is skipped because providers reject names over 64 chars.
      expect(names).toEqual(["mcp__ext1__issues_create", "mcp__ext1__list_resources", "mcp__ext1__read_resource"]);
      expect(names.every((name) => name.length <= 64)).toBe(true);
    } finally {
      client.close();
    }
  });
});

describe("registerRemoteMcpTools annotations", () => {
  it("maps mutatesWorkspace conservatively from readOnlyHint", async () => {
    const tools = [
      { name: "read_only", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
      {
        name: "explicit_rw",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      { name: "hintless", inputSchema: { type: "object" } },
      { name: "destructive_false", inputSchema: { type: "object" }, annotations: { destructiveHint: false } },
      { name: "string_hint", inputSchema: { type: "object" }, annotations: { readOnlyHint: "true" } },
    ];
    const transport = fakeTransport({ ...serverHandlers(), "tools/list": () => ({ tools }) });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const registry = new MapToolRegistry();
      await registerRemoteMcpTools(registry, client, "ext1");
      const definitions = registry.listDefinitions();
      const mutates = (name: string): boolean | undefined =>
        definitions.find((definition) => definition.name === remoteToolName("ext1", name))?.mutatesWorkspace;
      // Only an explicit readOnlyHint === true opts out of RAG invalidation.
      expect(mutates("read_only")).toBe(false);
      expect(mutates("explicit_rw")).toBe(true);
      expect(mutates("hintless")).toBe(true);
      expect(mutates("destructive_false")).toBe(true);
      expect(mutates("string_hint")).toBe(true);
    } finally {
      client.close();
    }
  });
});

describe("registerRemoteMcpTools resources", () => {
  function resourceHandlers(): Record<string, (params: Record<string, unknown>) => unknown> {
    return {
      ...serverHandlers(),
      "resources/list": (params) => {
        if (params.cursor === undefined) {
          return {
            resources: [
              {
                uri: "file:///workspace/notes.md",
                name: "notes",
                description: "line one\nline two",
                mimeType: "text/markdown",
              },
              { uri: "file:///workspace/plan.md", name: "plan" },
            ],
            nextCursor: "page-2",
          };
        }
        if (params.cursor === "page-2") {
          return { resources: [{ uri: "file:///workspace/last.md", name: "last" }] };
        }
        throw new Error(`unexpected cursor ${String(params.cursor)}`);
      },
      "resources/read": (params) => ({
        contents: [{ uri: params.uri, mimeType: "text/markdown", text: "hello context" }],
      }),
    };
  }

  it("registers read-only resource tools and serves paginated resources", async () => {
    const transport = fakeTransport(resourceHandlers());
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const registry = new MapToolRegistry();
      const names = await registerRemoteMcpTools(registry, client, "ext1");
      expect(names).toContain("mcp__ext1__list_resources");
      expect(names).toContain("mcp__ext1__read_resource");
      const definitions = registry.listDefinitions();
      expect(definitions.find((definition) => definition.name === "mcp__ext1__list_resources")?.mutatesWorkspace).toBe(false);
      expect(definitions.find((definition) => definition.name === "mcp__ext1__read_resource")?.mutatesWorkspace).toBe(false);

      const ws = { name: "ws", root: "", cwd: () => "", fs: null };
      const listed = await registry.execute(ws, "mcp__ext1__list_resources", {}, {});
      expect(listed.ok).toBe(true);
      expect(listed.result).toContain("file:///workspace/notes.md (notes) [text/markdown] — line one line two");
      expect(listed.result).toContain("file:///workspace/plan.md (plan)");
      expect(listed.result).toContain("file:///workspace/last.md (last)");

      const read = await registry.execute(ws, "mcp__ext1__read_resource", { uri: "file:///workspace/notes.md" }, {});
      expect(read.ok).toBe(true);
      expect(read.result).toBe("hello context");

      const missing = await registry.execute(ws, "mcp__ext1__read_resource", {}, {});
      expect(missing.ok).toBe(false);
      expect(missing.code).toBe("workspace_error");
      expect(missing.result).toMatch(/uri/);
    } finally {
      client.close();
    }
  });

  it("skips resource tools whose names collide with bridged server tools", async () => {
    const tools = [
      { name: "list_resources", inputSchema: { type: "object" } },
      { name: "read_resource", inputSchema: { type: "object" } },
      { name: "other", inputSchema: { type: "object" } },
    ];
    const transport = fakeTransport({ ...resourceHandlers(), "tools/list": () => ({ tools }) });
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const registry = new MapToolRegistry();
      const names = await registerRemoteMcpTools(registry, client, "ext1");
      expect(names).toEqual(["mcp__ext1__list_resources", "mcp__ext1__other", "mcp__ext1__read_resource"]);
      const definitions = registry.listDefinitions();
      const listDefinition = definitions.find((definition) => definition.name === "mcp__ext1__list_resources");
      const readDefinition = definitions.find((definition) => definition.name === "mcp__ext1__read_resource");
      // The colliding names stay bound to the server's own tools (conservatively
      // mutating because they declare no readOnlyHint), not the resource bridge.
      expect(listDefinition?.mutatesWorkspace).toBe(true);
      expect(readDefinition?.mutatesWorkspace).toBe(true);
      const ws = { name: "ws", root: "", cwd: () => "", fs: null };
      const out = await registry.execute(ws, "mcp__ext1__list_resources", {}, {});
      expect(out.ok).toBe(true);
      expect(out.result).toContain("contents of");
    } finally {
      client.close();
    }
  });

  it("keeps resource bridge names within the provider length limit for long server tags", async () => {
    const transport = fakeTransport(resourceHandlers());
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const registry = new MapToolRegistry();
      const names = await registerRemoteMcpTools(registry, client, "t".repeat(80));
      const tag = "t".repeat(32);
      expect(names).toContain(`mcp__${tag}__list_resources`);
      expect(names).toContain(`mcp__${tag}__read_resource`);
      expect(names.every((name) => name.length <= 64)).toBe(true);
    } finally {
      client.close();
    }
  });

  it("bounds read_resource output to the MCP text cap", async () => {
    const handlers = resourceHandlers();
    handlers["resources/read"] = () => ({
      contents: [{ uri: "file:///big.md", mimeType: "text/plain", text: "x".repeat(MAX_MCP_TEXT_CHARS + 5000) }],
    });
    const transport = fakeTransport(handlers);
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    try {
      const registry = new MapToolRegistry();
      await registerRemoteMcpTools(registry, client, "ext1");
      const ws = { name: "ws", root: "", cwd: () => "", fs: null };
      const out = await registry.execute(ws, "mcp__ext1__read_resource", { uri: "file:///big.md" }, {});
      expect(out.ok).toBe(true);
      expect(out.result.length).toBeLessThanOrEqual(MAX_MCP_TEXT_CHARS);
      expect(out.result).toContain("mcp middle pruned");
    } finally {
      client.close();
    }
  });

  it("surfaces resource failures and caller aborts", async () => {
    const handlers = resourceHandlers();
    handlers["resources/read"] = () => {
      throw new Error("resource denied");
    };
    const transport = fakeTransport(handlers);
    const client = await McpClient.connect(transport, { command: "fake", timeoutMs: 1000 });
    const ws = { name: "ws", root: "", cwd: () => "", fs: null };
    try {
      const registry = new MapToolRegistry();
      await registerRemoteMcpTools(registry, client, "ext1");
      const failed = await registry.execute(ws, "mcp__ext1__read_resource", { uri: "file:///secret.md" }, {});
      expect(failed.ok).toBe(false);
      expect(failed.code).toBe("workspace_error");
      expect(failed.result).toMatch(/resource denied/);
    } finally {
      client.close();
    }

    const silent = fakeTransport(resourceHandlers(), { silentMethods: ["resources/read"] });
    const silentClient = await McpClient.connect(silent, { command: "fake", timeoutMs: 1500 });
    try {
      const registry = new MapToolRegistry();
      await registerRemoteMcpTools(registry, silentClient, "ext1");
      const controller = new AbortController();
      const started = Date.now();
      const call = registry.execute(
        ws,
        "mcp__ext1__read_resource",
        { uri: "file:///workspace/notes.md" },
        { signal: controller.signal },
      );
      setTimeout(() => controller.abort(), 10);
      await expect(call).rejects.toMatchObject({ name: "AbortError" });
      expect(Date.now() - started).toBeLessThan(1000);
    } finally {
      silentClient.close();
    }
  });
});

describe("FrameDecoder", () => {
  it("deframes split chunks, tolerates CRLF, and skips blank lines", () => {
    const decoder = new FrameDecoder();
    const framed = frameMessage('{"a":1}');
    const half = Math.floor(framed.length / 2);
    expect(decoder.push(framed.slice(0, half))).toEqual([]);
    expect(decoder.push(framed.slice(half))).toEqual(['{"a":1}']);
    // A CRLF writer and stray keep-alive newlines must not produce phantom bodies.
    expect(decoder.push('{"b":2}\r\n\n{"c":3}\n')).toEqual(['{"b":2}', '{"c":3}']);
  });

  it("latches overflow past the frame ceiling and stops buffering (bounded memory)", () => {
    const decoder = new FrameDecoder();
    expect(decoder.overflowed).toBe(false);
    // A legitimate huge single body stays under the ceiling and deframes fine.
    const big = "x".repeat(MAX_FRAME_BUFFER_CHARS - 1);
    expect(decoder.push(`${big}\n`)).toEqual([big]);
    expect(decoder.overflowed).toBe(false);

    // One unframed flood past the ceiling latches overflow: accumulation stops
    // (the decoder never grows past roughly the ceiling) and later chunks no-op.
    expect(decoder.push("y".repeat(MAX_FRAME_BUFFER_CHARS + 1))).toEqual([]);
    expect(decoder.overflowed).toBe(true);
    expect(decoder.push("more\n")).toEqual([]);
    expect(decoder.overflowed).toBe(true);
  });
});
