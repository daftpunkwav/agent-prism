# `@agentprism/agent`

Single-column execution lifecycle: runs one column by composing the harness with the tool seam. Framework-agnostic.

`session_query` reads only ledger rows stamped with the execution's ownership scope (arena run, builder session, or thread id); foreign rows answer the same unknown error as missing ones and an execution without a scope fails closed. Delegated runs derive their tool names from the parent's policy-applied set before top-level-only remote MCP servers attach, and delegation hooks return structured receipts so a failed child surfaces `ok:false` while keeping readable text; scatter voting ignores failed tasks.

## Dependencies

- Runtime: `contracts / runtime / telemetry / harness / sandbox / tool-registry / tool-builtins / tool-mcp`.
