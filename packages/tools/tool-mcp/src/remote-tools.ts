/**
 * @file tool-mcp/remote-tools
 * @description Bridges stdio MCP server tools into a ToolRegistry.
 *
 * Responsibilities:
 * - List remote tools and resources through an McpClient and register delegating definitions
 * - Enforce server allowlists and name namespacing (`mcp__<server>__<tool>`)
 * - Expose each server's resources as read-only list/read tools in the same namespace
 * - Map untrusted tool annotations conservatively onto mutatesWorkspace
 *
 * Remote names carry the server tag so traces show exactly which process
 * served each call. Registration is explicit per server (no ambient
 * discovery): the host owns server lifecycles and calls this per client.
 * Server annotations are advisory metadata: only readOnlyHint === true clears
 * mutatesWorkspace (affecting RAG invalidation, never authorization or
 * approval), and the tool allowlist still gates every bridged server tool.
 */

import type { McpResource, ToolDefinition, ToolExecutionResult, ToolRegistry } from "@agentprism/contracts";
import { McpClient, McpError } from "./client.js";
import { boundMcpText } from "./text-bound.js";

/**
 * Max remote tool name length accepted (over-long names fail registration).
 * Every model provider constrains tool names to `^[a-zA-Z0-9_-]{1,64}$`; a longer
 * bridged name is rejected upstream and fails the whole request, not just the tool.
 */
export const REMOTE_TOOL_NAME_LIMIT = 64;

/** Bridged descriptions are third-party model-facing text: bound the blurb. */
const REMOTE_TOOL_DESCRIPTION_LIMIT = 500;

/** Provider-safe server tag segment shared by tool and resource bridge names. */
function sanitizedServerTag(serverTag: string): string {
  return serverTag.trim().replace(/[^a-z0-9_-]/gi, "").slice(0, 32) || "server";
}

/**
 * Namespaces a remote tool under its server (`mcp__<server>__<tool>`).
 * The tool segment is sanitized to the same provider grammar as the tag: names
 * carrying dots, spaces, or non-ASCII (legal for MCP servers) would otherwise
 * ride into the provider payload verbatim and invalidate the request.
 */
export function remoteToolName(serverTag: string, toolName: string): string {
  const tool = toolName.trim().replace(/[^a-z0-9_-]/gi, "_") || "tool";
  return `mcp__${sanitizedServerTag(serverTag)}__${tool}`;
}

/** Namespaces a read-only resource bridge tool under its server. */
function remoteResourceToolName(serverTag: string, action: "list_resources" | "read_resource"): string {
  return `mcp__${sanitizedServerTag(serverTag)}__${action}`;
}

/**
 * Awaits one remote call while honoring the caller's cancellation.
 *
 * The MCP subset has no cancel notification, so a cancelled run can only stop
 * *waiting*: the server-side call keeps running and its late reply is discarded
 * by the client (close() rejects it). Without this race a stopped column would
 * sit on the remote call until its per-request timeout (30s default) before any
 * teardown — cancellation must not be bounded by a remote budget. AbortError is
 * thrown exactly like a cancelled builtin (bash/registry contract), so drivers
 * converge the run instead of feeding "aborted" text back to the model.
 */
function callWithAbort<T>(call: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal === undefined) return call;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      const aborted = new Error("Aborted");
      aborted.name = "AbortError";
      reject(aborted);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    call.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Runs one remote call and maps its outcome to a model-facing tool result.
 * Aborts win before any request; McpErrors become loud error results; other
 * failures (including AbortError raised while waiting) propagate unchanged.
 */
async function runRemoteCall<T>(
  call: () => Promise<T>,
  signal: AbortSignal | undefined,
  format: (value: T) => string,
): Promise<ToolExecutionResult> {
  if (signal?.aborted) {
    return { result: "Error: aborted", fileDiff: null, ok: false, code: "aborted" };
  }
  try {
    const value = await callWithAbort(call(), signal);
    return { result: format(value), fileDiff: null, ok: true };
  } catch (error) {
    if (error instanceof McpError) {
      return { result: `Error: ${error.message}`, fileDiff: null, ok: false, code: "workspace_error" };
    }
    throw error;
  }
}

/** Collapses untrusted metadata onto one list row (no extra rows or control whitespace). */
function oneRow(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Formats advertised resources as bounded text rows for the model. */
function formatResourceList(resources: readonly McpResource[]): string {
  if (resources.length === 0) return "(no resources advertised)";
  const rows = resources.map((resource) => {
    const mime = resource.mimeType === undefined || resource.mimeType === "" ? "" : ` [${oneRow(resource.mimeType)}]`;
    const description =
      resource.description === undefined || resource.description.trim() === "" ? "" : ` — ${oneRow(resource.description)}`;
    return `- ${oneRow(resource.uri)} (${oneRow(resource.name)})${mime}${description}`;
  });
  return boundMcpText(rows.join("\n"));
}

/**
 * Read-only resource tools for one server: list advertised resources and read
 * one by URI. They share the server namespace and are registered alongside the
 * bridged tools; both are non-mutating and bound their output.
 */
function remoteResourceToolDefinitions(client: McpClient, serverTag: string): ToolDefinition[] {
  return [
    {
      name: remoteResourceToolName(serverTag, "list_resources"),
      description: `MCP server ${serverTag}: list the resources this server advertises (read-only).`,
      jsonSchema: { type: "object", properties: {}, additionalProperties: false },
      mutatesWorkspace: false,
      execute: async (_workspace, _args, signal) =>
        runRemoteCall(() => client.listResources(), signal, formatResourceList),
    },
    {
      name: remoteResourceToolName(serverTag, "read_resource"),
      description: `MCP server ${serverTag}: read a resource URI (discover URIs with list_resources) and return its text content (read-only).`,
      jsonSchema: {
        type: "object",
        properties: { uri: { type: "string", description: "Resource URI from list_resources" } },
        required: ["uri"],
        additionalProperties: false,
      },
      mutatesWorkspace: false,
      execute: async (_workspace, args, signal) => {
        const uri = typeof args.uri === "string" ? args.uri.trim() : "";
        if (uri === "") {
          return {
            result: "Error: uri must be a non-empty resource URI from list_resources",
            fileDiff: null,
            ok: false,
            code: "workspace_error",
          };
        }
        return runRemoteCall(() => client.readResource(uri), signal, boundMcpText);
      },
    },
  ];
}

/**
 * Registers a connected server's tools into the registry.
 * @returns Sorted registered names. Throws McpError when listing fails.
 */
export async function registerRemoteMcpTools(
  registry: ToolRegistry,
  client: McpClient,
  serverTag: string,
  allowlist?: readonly string[],
): Promise<string[]> {
  const allowed = allowlist === undefined ? null : new Set(allowlist);
  const registered: string[] = [];
  const seen = new Set<string>();
  for (const remote of await client.listTools()) {
    if (allowed !== null && !allowed.has(remote.name)) continue;
    const name = remoteToolName(serverTag, remote.name);
    // Sanitizing maps distinct remote names onto one bridged name ("a.b" and "a/b"
    // both become "a_b"): registering the second would silently shadow the first,
    // so the model would call one tool and reach the other.
    if (name.length > REMOTE_TOOL_NAME_LIMIT || seen.has(name)) continue;
    seen.add(name);
    const definition: ToolDefinition = {
      name,
      description: `MCP server ${serverTag}: ${(remote.description || remote.name).slice(0, REMOTE_TOOL_DESCRIPTION_LIMIT)}`,
      jsonSchema: remote.inputSchema,
      // Server hints are untrusted advisory metadata. Only an explicit
      // readOnlyHint === true opts out of RAG invalidation; missing or
      // non-read-only hints stay conservative. Hints never gate authorization or
      // approval: the allowlist above and the agent's approval gate are the only
      // policy controls, and neither reads annotations.
      mutatesWorkspace: remote.annotations?.readOnlyHint !== true,
      execute: async (_workspace, args, signal) =>
        runRemoteCall(() => client.callTool(remote.name, args), signal, (text) => text),
    };
    registry.register(definition);
    registered.push(name);
  }
  for (const definition of remoteResourceToolDefinitions(client, serverTag)) {
    // A server tool may already own the bridged name: the tool wins and the
    // resource bridge entry is skipped, so the model never reaches the wrong
    // handler under a colliding name.
    if (definition.name.length > REMOTE_TOOL_NAME_LIMIT || seen.has(definition.name)) continue;
    seen.add(definition.name);
    registry.register(definition);
    registered.push(definition.name);
  }
  return registered.sort();
}
