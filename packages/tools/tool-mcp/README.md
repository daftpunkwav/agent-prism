# `@agentprism/tool-mcp`

MCP attachment seam: in-process filesystem/fetch capability servers bridged as tools.

- `McpPolicy` (`off`/`fs`/`full`) selects which servers attach; `mcpToolsForPolicy` lists them.
- `registerMcpTools(registry, policy)` bridges server handlers into a `ToolRegistry` with `mcp__` names.
- Depends only on `contracts`; servers run in-process against the column workspace (no sockets, no external processes).
- `local-capabilities`/`policy-bridge` (formerly `servers`/`bridge`): the in-process tool
  definitions and their policy mapping — no sockets; real external processes live in
  `transport`/`client` plus the `mcp-servers-store` registry.
- `transport`/`client`/`remote-tools`: JSON-RPC 2.0 stdio client for external MCP
  servers plus registry bridging under `mcp__<server>__<tool>` names. `initialize`
  requests `2025-11-25` and only accepts a server reply in the supported set
  (`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05`, `2024-10-07`), so
  older servers downgrade to a version they support; any other, missing, or
  non-string version fails the handshake closed. `tools/list` and
  `resources/list` follow `nextCursor` until it is absent, null, or empty,
  forward it as `cursor`, and fail closed on a non-string cursor, a cursor
  repeated within one call, or more than `MCP_MAX_LIST_PAGES` (100) pages; each
  page keeps the per-request timeout. `tools/call` and `resources/read` remain
  single requests with the existing timeout and abort handling.
- `remote-tools` parses the boolean `tools/list` annotations (`readOnlyHint`,
  `destructiveHint`, `idempotentHint`, `openWorldHint`). Only
  `readOnlyHint === true` registers a tool with `mutatesWorkspace: false`; a
  missing annotation or any other value keeps `mutatesWorkspace: true`, so RAG
  invalidation stays conservative. Annotations are advisory metadata: they never
  gate authorization or approval, and the per-server `tools` allowlist still
  filters bridged server tools.
- Every attached server also registers read-only
  `mcp__<tag>__list_resources` and `mcp__<tag>__read_resource` tools
  (`mutatesWorkspace: false`) unless a resource bridge name collides with a
  bridged server tool; on collision the server tool wins and the resource bridge
  entry is skipped. Listings collapse untrusted metadata onto one row per
  resource, binary or unknown `resources/read` content becomes an omission note,
  and resource text is bounded to 16 KiB by the shared `text-bound` helper.
- `config`: parses the `MCP_SERVERS` env JSON and throws on invalid input. The local
  runtime attaches configured servers to top-level runs best-effort (arena, thread, and
  matrix columns, plus Builder turns whose composition enables the MCP policy); dead
  servers warn and are skipped. Nested runs inherit files, not processes.
- `mcp-servers-store`: the operator-managed registry behind
  `GET`/`PUT /api/settings/mcp`. The env parse seeds it only while
  `data/mcp_servers.json` does not exist yet; after that the file wins. Every save
  re-validates through the shared env parser and hot-applies by mutating one shared
  array in place, so per-run consumers reload without a restart. A corrupt store file
  warns with `[mcp-store]` and falls back to the env seed. Server entries accept two
  display fields beyond the env shape: `name` (settings-view label) and `enabled`
  (disabled servers persist but never attach to runs).
