# `@agentprism/driver-openai-agents`

OpenAI Agents SDK driver: the SDK's own run loop and tool dispatch over the Arena
model and tool ports.

- `frameworkId: openai_agents`, banner `[OpenAI Agents SDK]`.
- `ArenaModel` implements the SDK's public `Model` interface over the
  framework-neutral `LlmAdapter`, so provider configuration, wire capture and the
  token ledger stay identical to every other column.
- Registry tools bind as function tools; every call routes through `tools.execute`
  with the same drift guard and result reminder the LangChain column uses.
- Model settings (temperature, max tokens, thinking) come from the configured
  column model; SDK-side `modelSettings` are not re-applied.
- Every model call runs the shared context pipeline (`applyContextPipeline`) with the
  column's context strategy, snippet retrieval, analytics, tuning and active custom
  dimensions, so the `context` dimension and strategy-effectiveness rows apply like the
  other in-process columns.

## Dependencies

- Runtime: `contracts / driver-run-support / harness`, plus `@openai/agents` and `zod`.
