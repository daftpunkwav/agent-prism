/**
 * @file claude agent sdk tests
 * @description Locks the Claude Agent SDK driver's transport, CLI discovery,
 *              MCP tool bridge, and its failure arc.
 *
 * Responsibilities:
 * - Cover Anthropic transport resolution and the subprocess environment
 * - Cover CLI discovery (override, npm/pnpm installs, PATH, Windows executables)
 * - Cover MCP tool routing through the shared guarded path
 * - Pin the error arc for a column without an Anthropic endpoint
 */

import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { createBuiltinToolRegistry } from "@agentprism/tool-builtins";
import type { ArenaEvent, PipelineConfig, ToolDefinition } from "@agentprism/contracts";
import { ConfigurationError, PipelineConfigSchema } from "@agentprism/contracts";
import type { AgentExecutionContext } from "@agentprism/harness";
import { WorkspaceRegistry } from "@agentprism/runtime";
import { TokenTracker } from "@agentprism/telemetry";
import { ClaudeAgentSdkDriver, promptWithHistory } from "../src/claude-driver.js";
import { CLAUDE_CODE_PATH_ENV, resolveClaudeCodePath } from "../src/cli-path.js";
import { claudeSubprocessEnv, resolveClaudeTransport } from "../src/endpoint.js";
import { arenaAllowedToolIds, callArenaTool, createArenaMcpServer, mcpToolId } from "../src/mcp-tools.js";

// Only query() is scripted (no CLI is spawned); the rest of the SDK stays real so
// the MCP server the driver builds is the production one.
const { queryMock } = vi.hoisted(() => ({ queryMock: vi.fn() }));
vi.mock("@anthropic-ai/claude-agent-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@anthropic-ai/claude-agent-sdk")>()),
  query: (...args: unknown[]) => queryMock(...args),
}));

/** One scripted SDK message stream for a run. */
function scriptedSession(messages: readonly unknown[]): AsyncGenerator<unknown> {
  return (async function* () {
    for (const message of messages) yield message;
  })();
}

/** Minimal Anthropic-shaped vendor instance (the fields ChatAnthropic exposes). */
function anthropicVendor(overrides: Record<string, unknown> = {}) {
  return {
    model: "glm-5.3-flash",
    apiKey: "secret-key",
    clientOptions: { baseURL: "https://ark.example/api/coding" },
    ...overrides,
  };
}

describe("promptWithHistory", () => {
  it("passes the user part through when there is no history", () => {
    expect(promptWithHistory("do the task", [])).toBe("do the task");
    expect(promptWithHistory("do the task", undefined)).toBe("do the task");
    // Turns that render to nothing (empty text without tool calls) leave no block.
    expect(promptWithHistory("do the task", [{ role: "assistant", content: "" }])).toBe("do the task");
  });

  it("renders every rendered turn kind in order, ahead of the request", () => {
    const prompt = promptWithHistory("do the task", [
      { role: "user", content: "q1" },
      { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "read", args: { path: "a.txt" } }] },
      { role: "tool", content: "file body", toolCallId: "c1", name: "read" },
      { role: "assistant", content: "done" },
    ]);
    expect(prompt).toBe(
      [
        "[Conversation so far]",
        "User: q1",
        'Assistant tool call: read {"path":"a.txt"}',
        "Tool result (read): file body",
        "Assistant: done",
        "",
        "[Current request]",
        "do the task",
      ].join("\n"),
    );
  });
});

describe("resolveClaudeTransport", () => {
  it("reads the endpoint, credential and model off the configured model", () => {
    expect(resolveClaudeTransport(anthropicVendor(), "fallback")).toEqual({
      baseUrl: "https://ark.example/api/coding",
      apiKey: "secret-key",
      model: "glm-5.3-flash",
    });
  });

  it("falls back to the column model id when the vendor carries none", () => {
    expect(resolveClaudeTransport(anthropicVendor({ model: "" }), "col-model").model).toBe("col-model");
  });

  it("fails fast when the column is not an Anthropic endpoint", () => {
    // A ChatOpenAI-shaped vendor has no clientOptions/baseURL.
    expect(() => resolveClaudeTransport({ model: "m", apiKey: "k", configuration: {} }, "m")).toThrow(
      ConfigurationError,
    );
    expect(() => resolveClaudeTransport(null, "m")).toThrow(/anthropic_messages/);
  });

  it("fails fast when the credential is missing", () => {
    expect(() => resolveClaudeTransport(anthropicVendor({ apiKey: "" }), "m")).toThrow(/API Key/);
  });
});

describe("claudeSubprocessEnv", () => {
  it("points the CLI at the column endpoint and keeps only the minimal allowlist", () => {
    const env = claudeSubprocessEnv(
      { baseUrl: "https://ark.example/api/coding", apiKey: "secret", model: "glm" },
      {
        PATH: "/usr/bin",
        SystemRoot: "C:\\Windows",
        LANG: "en_US.UTF-8",
        NODE_OPTIONS: "--require malicious-hook",
        OPENAI_API_KEY: "other-provider-secret",
        AWS_SECRET_ACCESS_KEY: "aws-secret",
        GITHUB_TOKEN: "gh-secret",
        ANTHROPIC_AUTH_TOKEN: "stale",
        ANTHROPIC_CUSTOM_HEADERS: "x-custom: stale",
        CLAUDE_CODE_OAUTH_TOKEN: "stale",
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CODE_USE_MANTLE: "1",
      },
    );
    expect(env["ANTHROPIC_BASE_URL"]).toBe("https://ark.example/api/coding");
    expect(env["ANTHROPIC_API_KEY"]).toBe("secret");
    expect(env["ANTHROPIC_MODEL"]).toBe("glm");
    expect(env["ANTHROPIC_AUTH_TOKEN"]).toBeUndefined();
    expect(env["ANTHROPIC_CUSTOM_HEADERS"]).toBeUndefined();
    expect(env["CLAUDE_CODE_OAUTH_TOKEN"]).toBeUndefined();
    expect(env["CLAUDE_CODE_USE_BEDROCK"]).toBeUndefined();
    expect(env["CLAUDE_CODE_USE_MANTLE"]).toBeUndefined();
    expect(env["NODE_OPTIONS"]).toBeUndefined();
    expect(env["OPENAI_API_KEY"]).toBeUndefined();
    expect(env["AWS_SECRET_ACCESS_KEY"]).toBeUndefined();
    expect(env["GITHUB_TOKEN"]).toBeUndefined();
    // The SDK replaces the child environment outright, so the process-mechanics
    // allowlist (PATH, system dirs, locale) must be spread in explicitly.
    expect(env["PATH"]).toBe("/usr/bin");
    expect(env["SystemRoot"]).toBe("C:\\Windows");
    expect(env["LANG"]).toBe("en_US.UTF-8");
  });
});

describe("resolveClaudeCodePath", () => {
  it("honors the explicit override", () => {
    const path = resolveClaudeCodePath({ [CLAUDE_CODE_PATH_ENV]: "/opt/claude/bin/claude" }, () => true);
    expect(path).toBe("/opt/claude/bin/claude");
  });

  it("fails fast when the override points at nothing", () => {
    expect(() => resolveClaudeCodePath({ [CLAUDE_CODE_PATH_ENV]: "/nope/claude" }, () => false)).toThrow(
      ConfigurationError,
    );
  });

  it("finds a global npm install before the .cmd shim", () => {
    const prefix = join("/home/user", ".npm-global");
    const wanted = join(prefix, "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    const seen: string[] = [];
    const path = resolveClaudeCodePath({ PATH: prefix }, (candidate) => {
      seen.push(candidate);
      return candidate === wanted;
    });
    expect(path).toBe(wanted);
    expect(seen[0]).toBe(wanted);
  });

  it("falls back to a claude launcher directly on PATH", () => {
    const dir = join("/usr", "local", "bin");
    const wanted = join(dir, "claude");
    expect(
      resolveClaudeCodePath(
        { PATH: [join("/usr", "bin"), dir].join(delimiter) },
        (c) => c === wanted,
        { platform: "linux" },
      ),
    ).toBe(wanted);
  });

  it("rejects Windows extensionless and .cmd shims and accepts claude.exe", () => {
    const dir = join("/tools", "bin");
    const shim = join(dir, "claude");
    const cmdShim = join(dir, "claude.cmd");
    const exe = join(dir, "claude.exe");
    expect(
      resolveClaudeCodePath({ PATH: dir }, (candidate) => candidate === shim || candidate === cmdShim, {
        platform: "win32",
      }),
    ).toBeUndefined();
    expect(resolveClaudeCodePath({ PATH: dir }, (candidate) => candidate === exe, { platform: "win32" })).toBe(exe);
  });

  it("finds the real package binary under the pnpm global store on Windows", () => {
    const localAppData = join("/users", "dev", "AppData", "Local");
    const pnpmHome = join(localAppData, "pnpm");
    const binDir = join(pnpmHome, "bin");
    const globalDir = join(pnpmHome, "global");
    const wanted = join(globalDir, "v11", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
    const shim = join(binDir, "claude");
    const found = resolveClaudeCodePath(
      { PATH: binDir, LOCALAPPDATA: localAppData },
      (candidate) => candidate === globalDir || candidate === wanted || candidate === shim,
      { platform: "win32", readdir: (directory) => (directory === globalDir ? ["v11"] : []) },
    );
    expect(found).toBe(wanted);
  });

  it("finds a pnpm global package on POSIX layouts", () => {
    const home = join("/home", "dev");
    const pnpmHome = join(home, ".local", "share", "pnpm");
    const globalDir = join(pnpmHome, "global");
    const wanted = join(globalDir, "5", "node_modules", "@anthropic-ai", "claude-code", "cli.js");
    const found = resolveClaudeCodePath(
      { PATH: join(pnpmHome, "bin"), HOME: home },
      (candidate) => candidate === globalDir || candidate === wanted,
      { platform: "linux", readdir: (directory) => (directory === globalDir ? ["5"] : []) },
    );
    expect(found).toBe(wanted);
  });

  it("returns undefined when nothing is installed (the SDK then tries its bundled binary)", () => {
    expect(resolveClaudeCodePath({ PATH: "/usr/bin" }, () => false)).toBeUndefined();
  });
});

describe("mcp tool bridge", () => {
  /** Registry-backed ToolAccess whose execute records calls. */
  function toolAccess(executed: string[]) {
    const registry = createBuiltinToolRegistry();
    return {
      registry,
      names: new Set(registry.listDefinitions().map((definition) => definition.name)),
      execute: async (name: string) => {
        executed.push(name);
        return { result: `${name} ran`, fileDiff: null, ok: true as const };
      },
    };
  }

  function definitionNamed(name: string): ToolDefinition {
    const definition = createBuiltinToolRegistry()
      .listDefinitions()
      .find((item) => item.name === name);
    if (definition === undefined) throw new Error(`missing builtin ${name}`);
    return definition;
  }

  it("names tools the way Claude Code addresses them", () => {
    expect(mcpToolId("read")).toBe("mcp__arena__read");
    expect(arenaAllowedToolIds(toolAccess([]))).toContain("mcp__arena__read");
  });

  it("registers one MCP tool per registry definition", () => {
    const tools = toolAccess([]);
    const server = createArenaMcpServer(tools, { question: "q", harness: "bare" });
    expect(server.name).toBe("arena");
    expect(tools.registry.listDefinitions().length).toBeGreaterThan(0);
  });

  it("runs a tool through the shared guarded path and returns its text", async () => {
    const executed: string[] = [];
    const tools = toolAccess(executed);
    const outcomes: string[] = [];
    const result = await callArenaTool(tools, definitionNamed("read"), { path: "a.txt" }, {
      question: "read a.txt",
      harness: "bare",
      priorToolNames: [],
      onOutcome: (name) => outcomes.push(name),
    });
    expect(executed).toEqual(["read"]);
    expect(outcomes).toEqual(["read"]);
    const content = result.content[0] as { type: string; text: string };
    expect(content.type).toBe("text");
    expect(content.text).toContain("read ran");
    expect(content.text).toContain("[Task anchor]");
    expect(result.isError).toBeUndefined();
  });

  it("turns a thrown execute into recoverable error text", async () => {
    const registry = createBuiltinToolRegistry();
    const result = await callArenaTool(
      {
        registry,
        names: new Set(["read"]),
        execute: async () => {
          throw new Error("disk on fire");
        },
      },
      definitionNamed("read"),
      { path: "a.txt" },
      { question: "read a.txt", harness: "bare", priorToolNames: [] },
    );
    // The message is sanitized exactly like the shared tool batch path (the
    // client-facing text never echoes raw error detail), and isError is set so
    // the model can recover instead of the subprocess dying.
    expect(result.isError).toBe(true);
    const content = result.content[0] as { text: string };
    expect(content.text).toContain("Error: tool read failed: Error");
    expect(content.text).toContain("[Task anchor]");
  });

  it("blocks a drifted call the guard rejects and never executes it", async () => {
    const executed: string[] = [];
    const tools = toolAccess(executed);
    // Fixture mirrors the harness guard's own blocking case: a Latin question with
    // no lexical overlap against a long argument blob.
    const result = await callArenaTool(
      tools,
      definitionNamed("write"),
      { path: "notes.txt", content: "x".repeat(200) },
      {
        question: "What is the weather like today outside?",
        harness: "verify",
        priorToolNames: ["read"],
      },
    );
    expect(executed).toEqual([]);
    expect(result.isError).toBeUndefined();
    expect(JSON.stringify(result.content)).not.toContain("write ran");
    expect(JSON.stringify(result.content).split("[Task anchor]")).toHaveLength(2);
  });

  it("seeds the MCP drift guard from transcript history", async () => {
    const executed: string[] = [];
    const tools = toolAccess(executed);
    const server = createArenaMcpServer(tools, {
      question: "alpha beta gamma delta epsilon zeta iota kappa",
      harness: "verify",
      priorToolNames: ["write"],
    });
    // The SDK keeps its registered tools on the in-process MCP server instance;
    // invoking the handler directly exercises the same closure the CLI calls.
    const registered = (
      server.instance as unknown as {
        _registeredTools: Record<string, { handler: (args: Record<string, unknown>, extra: unknown) => Promise<unknown> }>;
      }
    )._registeredTools;
    const handler = registered["bash"]?.handler;
    expect(handler).toBeDefined();
    const result = await handler?.({ command: "x".repeat(60) }, {});
    expect(JSON.stringify(result)).toContain("Guard rejected");
    expect(executed).toEqual([]);
  });
});

describe("ClaudeAgentSdkDriver", () => {
  function executionContext(
    llmVendor: unknown,
    overrides: Partial<AgentExecutionContext> = {},
  ): AgentExecutionContext & { cleanup: () => void } {
    const registry = createBuiltinToolRegistry();
    const config: PipelineConfig = PipelineConfigSchema.parse({ label: "col", harness: "bare" });
    const runsRoot = mkdtempSync(join(tmpdir(), "claude-sdk-driver-"));
    const workspace = new WorkspaceRegistry({ runsRoot, clock: { now: () => 1_700_000_000_000 } }).create("ws");
    const context = {
      identity: { agentId: "a1" } as AgentExecutionContext["identity"],
      config,
      question: "What is 2+2?",
      history: [],
      turn: 1,
      workspace,
      tracker: new TokenTracker(),
      clock: { now: () => 1_700_000_000_000 },
      rag: {} as AgentExecutionContext["rag"],
      llm: {} as AgentExecutionContext["llm"],
      llmVendor,
      tools: {
        registry,
        names: new Set(registry.listDefinitions().map((definition) => definition.name)),
        execute: async () => ({ result: "ok", fileDiff: null, ok: true }),
      },
      ...overrides,
    } as AgentExecutionContext & { cleanup: () => void };
    context.cleanup = () => rmSync(runsRoot, { recursive: true, force: true });
    return context;
  }

  it("declares the framework id and display name the registry and banner map use", () => {
    const driver = new ClaudeAgentSdkDriver();
    expect(driver.frameworkId).toBe("claude_agent_sdk");
    expect(driver.displayName).toBe("Claude Agent SDK");
  });

  it("converges a non-Anthropic column into error + unsuccessful complete", { timeout: 60_000 }, async () => {
    const driver = new ClaudeAgentSdkDriver();
    const context = executionContext({ model: "m", apiKey: "k", configuration: {} });
    try {
      const events: ArenaEvent[] = [];
      for await (const event of driver.run(context)) events.push(event);
      expect(events[0]?.type).toBe("token_update");
      const error = events.find((event) => event.type === "error");
      expect(error).toBeDefined();
      expect((error as ArenaEvent & { message: string }).message).toContain("anthropic_messages");
      const terminal = events.at(-1);
      expect(terminal?.type).toBe("complete");
      expect((terminal as ArenaEvent & { metrics: { success: boolean } }).metrics.success).toBe(false);
    } finally {
      context.cleanup();
    }
  });

  describe("run loop message translation", () => {
    async function collect(context: AgentExecutionContext): Promise<ArenaEvent[]> {
      const events: ArenaEvent[] = [];
      for await (const event of new ClaudeAgentSdkDriver().run(context)) events.push(event);
      return events;
    }

    it("delivers whole-message text once and records the SDK usage", { timeout: 60_000 }, async () => {
      queryMock.mockImplementation(() =>
        scriptedSession([
          { type: "assistant", message: { content: [{ type: "text", text: "The answer is 4." }] } },
          {
            type: "result",
            subtype: "success",
            result: "The answer is 4.",
            usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 5 },
          },
        ]),
      );
      const context = executionContext(anthropicVendor());
      try {
        const events = await collect(context);
        const streamed = events
          .filter((event) => event.type === "thought_delta")
          .map((event) => event.content)
          .join("");
        // The assistant turn carries the text; the result summary must not repeat it.
        expect(streamed).toBe("The answer is 4.");
        expect(events.filter((event) => event.type === "thought" && event.content === "The answer is 4.")).toHaveLength(0);
        const lastTokens = events.filter((event) => event.type === "token_update").at(-1);
        // Anthropic cache tokens count as input: 10 + 100 read + 5 created.
        expect(lastTokens?.token_stats?.input_tokens).toBe(115);
        expect(lastTokens?.token_stats?.output_tokens).toBe(5);
        // Comparison runs must not persist the CLI transcript under the user's home.
        const queryArgs = queryMock.mock.calls.at(-1)?.[0] as { options?: { persistSession?: boolean } } | undefined;
        expect(queryArgs?.options?.persistSession).toBe(false);
        const terminal = events.at(-1);
        expect(terminal?.type).toBe("complete");
        expect((terminal as ArenaEvent & { metrics: { success: boolean } }).metrics.success).toBe(true);
      } finally {
        context.cleanup();
      }
    });

    it("reports endpoint health for a provider failure and for a successful run", { timeout: 60_000 }, async () => {
      queryMock.mockImplementation(() =>
        scriptedSession([
          // The CLI retried a failed API request (status null = connection error), then
          // the run completed: one failed call, then a healthy terminal.
          { type: "system", subtype: "api_retry", error_status: null },
          { type: "assistant", message: { content: [{ type: "text", text: "done" }] } },
          { type: "result", subtype: "success", result: "done", usage: { input_tokens: 1, output_tokens: 1 } },
        ]),
      );
      const outcomes: Array<{ ok: boolean }> = [];
      const context = executionContext(anthropicVendor(), { onModelCall: (outcome) => outcomes.push(outcome) });
      try {
        await collect(context);
        expect(outcomes).toMatchObject([{ ok: false }, { ok: true }]);
      } finally {
        context.cleanup();
      }
    });

    it("does not report the CLI's own turn cap as an endpoint failure", { timeout: 60_000 }, async () => {
      queryMock.mockImplementation(() =>
        scriptedSession([{ type: "result", subtype: "error_max_turns", is_error: true }]),
      );
      const outcomes: Array<{ ok: boolean }> = [];
      const context = executionContext(anthropicVendor(), { onModelCall: (outcome) => outcomes.push(outcome) });
      try {
        await collect(context);
        // The column still fails (the driver throws on a non-success result), but the
        // endpoint did nothing wrong, so the breaker must not hear about it.
        expect(outcomes).toEqual([]);
      } finally {
        context.cleanup();
      }
    });

    it("fails the run when a success-subtype result carries is_error", { timeout: 60_000 }, async () => {
      queryMock.mockImplementation(() =>
        scriptedSession([{ type: "result", subtype: "success", is_error: true, result: "", usage: {} }]),
      );
      const context = executionContext(anthropicVendor());
      try {
        const events = await collect(context);
        // The CLI ended the turn on an API error while still labeling the result
        // "success": the column must surface the failure, not a phantom success.
        const error = events.find((event) => event.type === "error");
        expect(error).toBeDefined();
        const terminal = events.at(-1);
        expect(terminal?.type).toBe("complete");
        expect((terminal as ArenaEvent & { metrics: { success: boolean } }).metrics.success).toBe(false);
      } finally {
        context.cleanup();
      }
    });

    it("falls back to the result summary when no text reached the thought channel", { timeout: 60_000 }, async () => {
      queryMock.mockImplementation(() =>
        scriptedSession([
          {
            type: "assistant",
            message: {
              content: [
                { type: "tool_use", name: "todo_write", input: { todos: [{ content: "step", done: false }] } },
              ],
            },
          },
          { type: "user", message: { content: [{ type: "tool_result", content: "todos updated" }] } },
          { type: "result", subtype: "success", result: "Done.", usage: { input_tokens: 3, output_tokens: 1 } },
        ]),
      );
      const context = executionContext(anthropicVendor());
      try {
        const events = await collect(context);
        // A tool-only transcript has no visible text: the summary is the answer.
        expect(events.filter((event) => event.type === "thought" && event.content === "Done.")).toHaveLength(1);
        expect(events.some((event) => event.type === "action" && event.tool === "todo_write")).toBe(true);
        expect(events.some((event) => event.type === "observation")).toBe(true);
      } finally {
        context.cleanup();
      }
    });

    it("keeps the result summary out of the transcript when partial events streamed the text", { timeout: 60_000 }, async () => {
      queryMock.mockImplementation(() =>
        scriptedSession([
          { type: "stream_event", event: { type: "message_start" } },
          { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "4" } } },
          { type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "." } } },
          { type: "assistant", message: { content: [{ type: "text", text: "4." }] } },
          { type: "result", subtype: "success", result: "4.", usage: { input_tokens: 1, output_tokens: 1 } },
        ]),
      );
      const context = executionContext(anthropicVendor());
      try {
        const events = await collect(context);
        const streamed = events
          .filter((event) => event.type === "thought_delta")
          .map((event) => event.content)
          .join("");
        // Deltas win; the whole assistant block and the result summary are duplicates.
        expect(streamed).toBe("4.");
        expect(events.filter((event) => event.type === "thought" && event.content === "4.")).toHaveLength(0);
        expect(events.at(-1)?.type).toBe("complete");
      } finally {
        context.cleanup();
      }
    });

    it("prepends the prior-turn transcript to the prompt (the CLI cannot be seeded)", { timeout: 60_000 }, async () => {
      let handed: { prompt?: unknown } | undefined;
      queryMock.mockImplementation((params: { prompt?: unknown }) => {
        handed = params;
        return scriptedSession([
          { type: "assistant", message: { content: [{ type: "text", text: "answer" }] } },
          { type: "result", subtype: "success", result: "answer", usage: { input_tokens: 1, output_tokens: 1 } },
        ]);
      });
      const context = executionContext(anthropicVendor(), {
        history: [
          { role: "user", content: "earlier question" },
          { role: "assistant", content: "earlier answer" },
        ],
      });
      try {
        const events = await collect(context);
        expect(events.at(-1)?.type).toBe("complete");
      } finally {
        context.cleanup();
      }
      const prompt = String(handed?.prompt ?? "");
      expect(prompt).toContain("[Conversation so far]");
      expect(prompt).toContain("User: earlier question");
      expect(prompt).toContain("Assistant: earlier answer");
      expect(prompt).toContain("[Current request]");
      // This turn's assembled user part stays after the transcript.
      expect(prompt.indexOf("User: earlier question")).toBeLessThan(prompt.indexOf("[Current request]"));
    });

    it("hands the SDK an aborted controller when the run was cancelled during setup", { timeout: 60_000 }, async () => {
      let handed: AbortController | undefined;
      queryMock.mockImplementation((params: { options?: { abortController?: AbortController } }) => {
        handed = params.options?.abortController;
        return scriptedSession([
          { type: "assistant", message: { content: [{ type: "text", text: "late" }] } },
          { type: "result", subtype: "success", result: "late", usage: { input_tokens: 1, output_tokens: 1 } },
        ]);
      });
      // The consumer aborted while the driver was still setting up: its abort event
      // has already been dispatched, so only an explicit check can cancel the CLI.
      const context = executionContext(anthropicVendor(), { signal: AbortSignal.abort() });
      try {
        const events = await collect(context);
        expect(handed?.signal.aborted).toBe(true);
        expect(events.at(-1)?.type).toBe("complete");
      } finally {
        context.cleanup();
      }
    });
  });
});
