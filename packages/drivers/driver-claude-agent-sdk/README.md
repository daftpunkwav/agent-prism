# `@agentprism/driver-claude-agent-sdk`

Claude Agent SDK driver: the Claude Code agent loop in a subprocess, with the
Arena tools served over an in-process MCP server.

- `frameworkId: claude_agent_sdk`, banner `[Claude Agent SDK]`.
- Requires an Anthropic-format provider endpoint (`api_format: anthropic_messages`):
  the CLI performs its own model calls. The column's base URL, API key and model are
  passed as `ANTHROPIC_BASE_URL`, `ANTHROPIC_API_KEY` and `ANTHROPIC_MODEL`; the child
  receives only a minimal allowlist of process-mechanics variables (PATH, system/temp
  directories, locale, user profile). Other host credentials, `CLAUDE_CODE_*`
  overrides, `NODE_OPTIONS` and unrelated provider settings are not inherited.
- Claude Code built-in tools are disabled (`tools: []`); the registry is exposed as an
  in-process MCP server named `arena` and pre-approved, so every tool call runs through
  `tools.execute` on the same guarded path as the other columns.
- Permission mode is `dontAsk` (deny rather than prompt): there is no human at the CLI.
- The CLI takes one prompt, so prior turns travel as a `[Conversation so far]` transcript
  block in front of this turn's request (`promptWithHistory`); the assistant turns cannot
  be replayed as messages the way an in-process column replays them.
- `settingSources: []` keeps a developer's own CLAUDE.md/settings out of a comparison run.
- The CLI is resolved from `ARENA_CLAUDE_CODE_PATH`, else from an npm global prefix,
  a pnpm global store (`PNPM_HOME`/platform default, package tree under
  `<home>/global/<major>/node_modules`), or a PATH launcher. On Windows only real
  executables (`bin/claude.exe`) are accepted; extensionless shell shims and
  `.cmd`/`.ps1` wrappers are not spawnable without a shell. The SDK's ~245 MB
  per-platform binary is skipped in `pnpm-workspace.yaml`
  (`ignoredOptionalDependencies`) — remove an entry there to use the bundled binary instead.
- The CLI owns its run loop: the shared context pipeline (`applyContextPipeline`) is not
  called, so the column's `context` strategy and strategy-effectiveness rows do not apply.

## Dependencies

- Runtime: `contracts / driver-run-support / harness`, plus `@anthropic-ai/claude-agent-sdk`, `@modelcontextprotocol/sdk`, and `zod` (the MCP tool server).
