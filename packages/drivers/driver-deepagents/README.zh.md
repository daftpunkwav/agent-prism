# `@agentprism/driver-deepagents`

> 语言：**简体中文** | [English](README.md)

Deep Agents framework driver：`deepagents` 中间件栈——规划工具、虚拟文件系统与子代理
委派——运行在 LangGraph 之上。

- `frameworkId: deepagents`，banner `[Deep Agents]`。
- 运行真实 `createDeepAgent`，模型取 Arena 的 ChatModel（`llmVendor`），注册表工具
  绑定为 LangChain StructuredTool。
- 共享上下文管线与工具漂移护栏挂在根代理与显式声明的 general-purpose 子代理上，
  因此直接运行与委派运行都保持与 LangChain 列一致的 context/harness 行为。
- 驱动显式声明 general-purpose 子代理（从而抑制框架自动添加的同名子代理），使它能
  继承上述中间件与受控文件系统后端；对匹配 harness profile 的模型，其 prompt 与
  description 复现框架解析出的 profile。规划中间件也被显式挂载：deepagents 1.17 仅对
  Codex 模型 profile 添加内置规划中间件，而本驱动对所有模型暴露 planning 工具。
- 框架静态保留自己的内置工具名（文件系统 `ls`、`read_file`、`write_file`、`edit_file`、
  `delete`、`glob`、`grep`、`execute`，异步任务 `start_async_task`、`check_async_task`、
  `update_async_task`、`cancel_async_task`、`list_async_tasks`，以及 `task`），任何重名
  工具都会被拒绝，因此本列会剔除注册表中这些同名工具，改由框架自带版本承担。
- 框架的文件中间件以只读白名单（`read_file`、`ls`、`glob`、`grep`）与共享的受控
  后端挂到 Arena 工作空间；委派给 general-purpose 子代理时保持相同根目录与 pattern
  边界。探索读取真实文件，而所有写入与 shell 调用仍走 `tools.execute`，不会绕过该列
  的工具集策略。
- deepagents 不做 token 级流式，因此当 thought 通道没有任何内容时，最后一次完整的
  模型输出会作为收尾 thought 块发出（LangGraph 列共用同一个 `modelOutputText` 兜底）。

## 依赖

- Runtime：`contracts / driver-run-support / driver-langchain / harness`，加上 `@langchain/core`、`@langchain/langgraph`、`deepagents` 与 `langchain`。
