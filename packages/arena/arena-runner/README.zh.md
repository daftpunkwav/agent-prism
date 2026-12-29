# `@agentprism/arena-runner`

> 语言：**简体中文** | [English](README.md)

并行多列执行：`ArenaRunner`，负责 breaker、semaphore 与 event-channel 编排；
column-factory port 以 `ColumnRuntimeFactory` 存在于 contracts。一次 run 既可走单轴路由，
也可接受具名整 agent 候选（完整 `PipelineConfig` 快照，以 candidate id 作为列标签）。

## 依赖

- Runtime：`contracts / runtime / agent / tool-mcp`，加上 `arena-dimensions` 的类型。
