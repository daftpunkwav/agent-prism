# `@agentprism/driver-openai-agents`

> 语言：**简体中文** | [English](README.md)

OpenAI Agents SDK driver：SDK 自带的 run loop 与工具派发跑在 Arena 的模型与工具
端口之上。

- `frameworkId: openai_agents`，banner `[OpenAI Agents SDK]`。
- `ArenaModel` 基于框架中立的 `LlmAdapter` 实现 SDK 公开的 `Model` 接口，因此
  Provider 配置、wire 抓包与 token 台账与其他列完全一致。
- 注册表工具绑定为 function tool；每次调用都经 `tools.execute`，并使用与
  LangChain 列相同的漂移护栏与结果提醒。
- 温度/max tokens/thinking 来自列上配置好的模型，不再二次应用 SDK 侧 `modelSettings`。
- 每次模型调用都会运行共享 context pipeline（`applyContextPipeline`），接入列上的
  context strategy、snippet 检索、analytics、tuning 与生效的 custom dimensions；
  因此 `context` 维度与 strategy-effectiveness 行与其他进程内列一样适用。

## 依赖

- Runtime：`contracts / driver-run-support / harness`，加上 `@openai/agents` 与 `zod`。
