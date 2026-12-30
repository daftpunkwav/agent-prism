# `@agentprism/driver-deepagents`

Deep Agents framework driver: the `deepagents` middleware stack — planning tool,
virtual filesystem and subagent delegation — over the LangGraph runtime.

- `frameworkId: deepagents`, banner `[Deep Agents]`.
- Runs the real `createDeepAgent`, with the Arena ChatModel (`llmVendor`) and the
  registry tools bound as LangChain StructuredTools.
- The shared context pipeline and tool drift guard are mounted on the root agent and on
  the explicitly declared general-purpose subagent, so direct and delegated runs share
  the context/harness behavior of the LangChain column.
- The driver declares the general-purpose subagent explicitly (suppressing the framework's
  auto-added one) so it can carry those middleware and the guarded filesystem; for
  profile-matched models its prompt and description reproduce the framework's harness
  profile. The planning middleware is mounted explicitly as well: deepagents 1.17 adds its
  built-in planning middleware only for Codex model profiles, while this driver exposes the
  planning tool to every model.
- The framework reserves its own built-in tool names (`ls`, `read_file`, `write_file`,
  `edit_file`, `delete`, `glob`, `grep`, `execute`, the async-task tools, and `task`) and
  rejects any supplied tool using one of them, so the registry tools behind those names
  are dropped for this column and the framework's own versions serve them instead.
- The framework's filesystem middleware is rooted at the Arena workspace with a read-only
  tool allowlist (`read_file`, `ls`, `glob`, `grep`) and one shared guarded backend; delegating
  to the general-purpose subagent keeps the same root and pattern bounds. Exploration reads
  real files, while every write and shell call still goes through `tools.execute` and cannot
  bypass the column's toolset policy.
- deepagents runs the model without token streaming, so the last whole model output
  is emitted as the closing thought block when nothing reached the thought channel
  (the shared `modelOutputText` fallback the LangGraph column uses too).

## Dependencies

- Runtime: `contracts / driver-run-support / driver-langchain / harness`, plus `@langchain/core`, `@langchain/langgraph`, `deepagents`, and `langchain`.
