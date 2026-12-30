/**
 * @file tool-mcp/client
 * @description Minimal MCP JSON-RPC 2.0 client over the stdio transport.
 *
 * Responsibilities:
 * - Handshake with protocol-version negotiation (initialize + notifications/initialized)
 * - Paginated tools/list and resources/list plus tools/call and resources/read
 * - Serialize concurrent calls over one duplex process with timeouts and fail-closed errors
 *
 * Protocol subset, honestly bounded: stdio framing, initialize, tools/list,
 * tools/call, resources/list, resources/read, roots serving, and error
 * surfacing. Sampling and prompts are out of scope (the agent loop only needs
 * tools plus read-only resource context). Every remote failure becomes a loud
 * tool result or a thrown McpError — never silent.
 */

import type { McpResource } from "@agentprism/contracts";
import type { McpChildProcess, McpTransport } from "./transport.js";

/** MCP-side failure (protocol, timeout, or server-reported error). */
export class McpError extends Error {
  constructor(message: string) {
    super(`MCP: ${message}`);
    this.name = "McpError";
  }
}

/** Server-advertised tool behavior hints; untrusted advisory metadata, never authorization input. */
export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** Remote tool description from tools/list. */
export interface McpRemoteTool {
  name: string;
  description: string;
  /** JSON Schema for arguments (opaque to the client, bridged to the model). */
  inputSchema: Record<string, unknown>;
  /** Parsed boolean hints; absent when the server advertised none. */
  annotations?: McpToolAnnotations;
}

/** Converts a workspace path into a file:// URI for roots advertisement. */
export function toFileUri(path: string): string {
  // Windows absolute paths (C:\foo) normalize to forward slashes first: without
  // this the whole path rides one segment (backslashes percent-encoded) and the
  // advertised root URI is unusable for the server's path resolution.
  const posix = path.replaceAll("\\", "/");
  const absolute = posix.startsWith("/") ? posix : `/${posix}`;
  return `file://${absolute.split("/").map((segment) => encodeURIComponent(segment)).join("/")}`;
}

/** Client options: workspace roots advertised to servers requesting roots/list. */
export interface McpClientOptions {
  roots?: readonly string[];
}

/** Server process configuration. */
export interface McpServerConfig {
  command: string;
  args?: readonly string[];
  env?: Record<string, string>;
  /** Per-request timeout in ms (default 30s). */
  timeoutMs?: number;
  /** Allowlisted remote tool names (default: all). */
  tools?: readonly string[];
  /** Settings-view display name (defaults to the command basename). */
  name?: string;
  /** Disabled servers persist but never attach to runs (default true). */
  enabled?: boolean;
}

/** How many unparseable bodies get their own warning before the log goes quiet. */
const MAX_REPORTED_DROPS = 3;

/** Default per-request timeout in ms. */
export const MCP_DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Newest MCP protocol revision this client requests during initialize and the
 * first entry of the supported set. Mirrors the protocol revisions supported by
 * @modelcontextprotocol/sdk 1.32, kept local so the client stays dependency-free.
 */
export const MCP_LATEST_PROTOCOL_VERSION = "2025-11-25";

/**
 * Protocol revisions accepted from a server's initialize result. A server that
 * cannot speak the requested revision may answer with an older supported one
 * (downgrade); anything outside this set fails the handshake closed.
 */
export const MCP_SUPPORTED_PROTOCOL_VERSIONS: readonly string[] = [
  MCP_LATEST_PROTOCOL_VERSION,
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07",
];

/** Page cap for one paginated list call: distinct server cursors cannot spin forever. */
export const MCP_MAX_LIST_PAGES = 100;

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const TOOL_ANNOTATION_KEYS = ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const;

/** Parses boolean-only tool annotation hints; non-boolean values are ignored. */
function parseToolAnnotations(value: unknown): McpToolAnnotations | undefined {
  if (!isRecord(value)) return undefined;
  const annotations: McpToolAnnotations = {};
  let present = false;
  for (const key of TOOL_ANNOTATION_KEYS) {
    const hint: unknown = value[key];
    if (typeof hint === "boolean") {
      annotations[key] = hint;
      present = true;
    }
  }
  return present ? annotations : undefined;
}

/** Extracts text from an MCP content array (text blocks joined, others noted). */
export function mcpContentToText(content: unknown): string {
  if (!Array.isArray(content)) return "(MCP returned no content)";
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") parts.push(block.text);
    else if (typeof block.type === "string") parts.push(`[${String(block.type)} content omitted]`);
  }
  return parts.length === 0 ? "(MCP returned no text content)" : parts.join("\n");
}

/** JSON-RPC client bound to one spawned MCP server process. */
export class McpClient {
  private readonly process: McpChildProcess;
  private readonly timeoutMs: number;
  private nextId = 1;
  private readonly pending = new Map<number, PendingCall>();
  private pump: Promise<void> | null = null;
  private closed = false;
  /** Set once the server's initialize result passed protocol-version validation. */
  private negotiatedProtocolVersion = "";
  /** Bodies that failed to parse (protocol mismatch); reported a bounded number of times. */
  private droppedBodies = 0;

  private readonly roots: string[];

  private constructor(child: McpChildProcess, timeoutMs: number, roots: readonly string[] = []) {
    this.process = child;
    this.timeoutMs = timeoutMs;
    this.roots = [...roots];
  }

  /**
   * Spawns the server and completes the initialize handshake.
   * Throws McpError when the server never answers (fail-closed, kills child).
   */
  static async connect(transport: McpTransport, config: McpServerConfig, options: McpClientOptions = {}): Promise<McpClient> {
    const timeoutMs = config.timeoutMs ?? MCP_DEFAULT_TIMEOUT_MS;
    let child: McpChildProcess;
    try {
      child = transport.spawn(config.command, config.args ?? [], config.env ?? {});
    } catch (error) {
      throw new McpError(`spawn failed: ${(error as Error)?.message ?? String(error)}`);
    }
    const client = new McpClient(child, timeoutMs, options.roots ?? []);
    try {
      const result = await client.request<unknown>("initialize", {
        protocolVersion: MCP_LATEST_PROTOCOL_VERSION,
        capabilities: { tools: {}, ...(client.roots.length > 0 ? { roots: { listChanged: false } } : {}) },
        clientInfo: { name: "agent-prism", version: "0.1.0" },
      });
      const version: unknown = isRecord(result) ? result.protocolVersion : undefined;
      if (typeof version !== "string") {
        throw new McpError("initialize returned no protocolVersion");
      }
      if (!MCP_SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
        throw new McpError(
          `initialize returned unsupported protocol version "${version.slice(0, 64)}" (supported: ${MCP_SUPPORTED_PROTOCOL_VERSIONS.join(", ")})`,
        );
      }
      client.negotiatedProtocolVersion = version;
      client.notify("notifications/initialized", {});
      return client;
    } catch (error) {
      client.close();
      throw error instanceof McpError ? error : new McpError(`handshake failed: ${(error as Error)?.message ?? String(error)}`);
    }
  }

  /** Protocol version the server selected during initialize (a supported downgrade included). */
  get protocolVersion(): string {
    return this.negotiatedProtocolVersion;
  }

  /** Lists remote tools (allowlist applied by the caller, not here). */
  async listTools(): Promise<McpRemoteTool[]> {
    const tools = await this.requestListItems("tools/list", "tools");
    const out: McpRemoteTool[] = [];
    for (const tool of tools) {
      if (!isRecord(tool) || typeof tool.name !== "string") continue;
      const annotations = parseToolAnnotations(tool.annotations);
      out.push({
        name: tool.name,
        description: typeof tool.description === "string" ? tool.description : "",
        inputSchema: isRecord(tool.inputSchema) ? tool.inputSchema : { type: "object" },
        ...(annotations === undefined ? {} : { annotations }),
      });
    }
    return out;
  }

  /** Calls a remote tool and returns flattened text (server errors throw). */
  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.request<Record<string, unknown>>("tools/call", { name, arguments: args });
    if (result.isError === true) {
      throw new McpError(`tool ${name} reported error: ${mcpContentToText(result.content).slice(0, 500)}`);
    }
    return mcpContentToText(result.content);
  }

  /** Lists remote MCP resources advertised by the server. */
  async listResources(): Promise<McpResource[]> {
    const resources = await this.requestListItems("resources/list", "resources");
    const out: McpResource[] = [];
    for (const r of resources) {
      if (!isRecord(r) || typeof r.uri !== "string" || typeof r.name !== "string") continue;
      out.push({
        uri: r.uri,
        name: r.name,
        description: typeof r.description === "string" ? r.description : undefined,
        mimeType: typeof r.mimeType === "string" ? r.mimeType : undefined,
      });
    }
    return out;
  }

  /** Reads a remote MCP resource by URI and returns text content. */
  async readResource(uri: string): Promise<string> {
    const result = await this.request<unknown>("resources/read", { uri });
    if (!isRecord(result) || !Array.isArray(result.contents)) {
      throw new McpError("resources/read returned no contents array");
    }
    const texts: string[] = [];
    for (const item of result.contents) {
      if (!isRecord(item)) continue;
      const mime = typeof item.mimeType === "string" ? item.mimeType : undefined;
      if (typeof item.text === "string") {
        texts.push(item.text);
      } else if (typeof item.blob === "string") {
        texts.push(
          `[binary resource content omitted${mime === undefined ? "" : ` (${mime})`}, ${item.blob.length} base64 chars]`,
        );
      } else {
        texts.push(`[resource content omitted${mime === undefined ? "" : ` (${mime})`}]`);
      }
    }
    return texts.length > 0 ? texts.join("\n") : "(empty resource content)";
  }


  /** Unparseable message bodies seen so far (0 for a spec-conforming server). */
  get droppedBodyCount(): number {
    return this.droppedBodies;
  }

  /** Kills the child and rejects pending calls (idempotent). */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new McpError("client closed"));
    }
    this.pending.clear();
    this.process.kill();
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.pumpMessages();
    this.process.write(JSON.stringify({ jsonrpc: "2.0", method, params }));
  }

  private request<T>(method: string, params: Record<string, unknown>): Promise<T> {
    this.pumpMessages();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new McpError(`request ${method} timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value as T);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
        timer,
      });
      try {
        this.process.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
      } catch (error) {
        // A synchronous write failure must not strand the pending entry (it
        // would linger until the timeout) nor leak the raw transport error type.
        this.pending.delete(id);
        clearTimeout(timer);
        reject(new McpError(`request ${method} failed to write: ${(error as Error)?.message ?? String(error)}`));
      }
    });
  }

  /**
   * Fetches every page of a cursor-paginated list method and concatenates `key`.
   * Stops on an absent, null, or empty nextCursor; fails closed on a malformed
   * page, a non-string nextCursor, a cursor repeated within the call, or when
   * the page cap is exceeded. Each page request keeps the normal timeout and
   * pending-call rejection path.
   */
  private async requestListItems(
    method: "tools/list" | "resources/list",
    key: "tools" | "resources",
  ): Promise<unknown[]> {
    const items: unknown[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 1; ; page += 1) {
      if (page > MCP_MAX_LIST_PAGES) {
        throw new McpError(`${method} exceeded the ${MCP_MAX_LIST_PAGES}-page limit`);
      }
      const result = await this.request<unknown>(method, cursor === undefined ? {} : { cursor });
      if (!isRecord(result)) {
        throw new McpError(`${method} returned no ${key} array`);
      }
      const batch = result[key];
      if (!Array.isArray(batch)) {
        throw new McpError(`${method} returned no ${key} array`);
      }
      // Element loop, not spread: a hostile peer can make `batch` large enough
      // that spreading it as call arguments overflows the stack.
      for (const item of batch) items.push(item);
      const next = result.nextCursor;
      if (next === undefined || next === null || next === "") break;
      if (typeof next !== "string") {
        throw new McpError(`${method} returned a non-string nextCursor`);
      }
      if (seenCursors.has(next)) {
        throw new McpError(`${method} repeated cursor "${next.slice(0, 64)}"`);
      }
      seenCursors.add(next);
      cursor = next;
    }
    return items;
  }

  /** Answers one server-initiated request (roots served, rest rejected). */
  private answerServerRequest(message: Record<string, unknown>): void {
    const id = message.id as number;
    const method = message.method as string;
    if (method === "roots/list") {
      this.process.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          result: { roots: this.roots.map((root) => ({ uri: toFileUri(root), name: root })) },
        }),
      );
      return;
    }
    this.process.write(
      JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }),
    );
  }

  private pumpMessages(): void {
    if (this.pump !== null) return;
    this.pump = (async () => {
      try {
        for await (const body of this.process.messages()) {
          let message: Record<string, unknown>;
          try {
            message = JSON.parse(body) as Record<string, unknown>;
          } catch {
            // Never silent: an unparseable body means the server is not speaking the
            // newline-delimited protocol (pretty-printed JSON, a log line on stdout).
            // Without this the only symptom is a request that times out.
            this.droppedBodies += 1;
            if (this.droppedBodies <= MAX_REPORTED_DROPS) {
              console.warn(`[mcp] dropped unparseable message body: ${body.slice(0, 120)}`);
            } else if (this.droppedBodies === MAX_REPORTED_DROPS + 1) {
              console.warn("[mcp] further unparseable bodies are counted silently (see droppedBodies)");
            }
            continue;
          }
          if (typeof message.id !== "number") continue;
          const pending = this.pending.get(message.id);
          if (pending === undefined) {
            // Server-initiated request (no matching client call): serve
            // roots/list from the advertised roots, reject the rest loudly.
            if (typeof message.method === "string") this.answerServerRequest(message);
            continue;
          }
          this.pending.delete(message.id);
          if ("error" in message && isRecord(message.error)) {
            const code = (message.error as Record<string, unknown>).code;
            const text = (message.error as Record<string, unknown>).message;
            pending.reject(new McpError(`server error ${String(code)}: ${String(text).slice(0, 300)}`));
          } else if ("result" in message) {
            pending.resolve(message.result ?? {});
          } else {
            pending.reject(new McpError("server replied without result or error"));
          }
        }
      } finally {
        // Stream ended (server died): reject everything still pending, then reset
        // the pump so a LATER request re-pumps, sees the ended stream, and fails
        // fast instead of burning the full per-request timeout on a dead pipe.
        for (const [, pending] of this.pending) {
          clearTimeout(pending.timer);
          pending.reject(new McpError("server stream ended"));
        }
        this.pending.clear();
        this.pump = null;
      }
    })();
    // Nobody awaits the pump: an exception that escapes the loop above (a write
    // into a just-died server's pipe, say) would surface as an unhandled
    // rejection and crash the host. The finally block already rejected every
    // pending call, so logging is all that is left to do here.
    this.pump = this.pump.catch((error: unknown) => {
      console.warn(`[mcp] message pump failed: ${error instanceof Error ? error.message : String(error)}`);
    });
  }
}
