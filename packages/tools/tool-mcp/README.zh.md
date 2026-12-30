# `@agentprism/tool-mcp`

> 语言：**简体中文** | [English](README.md)

MCP 挂接 seam：把进程内文件系统与 fetch 能力服务器桥接为 tool。

- `McpPolicy`，取值为 `off`、`fs`、`full`，选择挂接哪些 server；
  `mcpToolsForPolicy` 列出它们。
- `registerMcpTools(registry, policy)` 把 server handler 桥接进 `ToolRegistry`，
  使用 `mcp__` 命名。
- 仅依赖 `contracts`；server 以进程内方式跑在 column workspace
  上，无 socket、无外部进程。
- `local-capabilities`、`policy-bridge`（原名 `servers`、`bridge`）：进程内 tool
  定义及其 policy 映射——无 socket；真正的外部进程在 `transport`、`client`
  与 `mcp-servers-store` 注册表。
- `transport`、`client`、`remote-tools`：用于外部 MCP server 的 JSON-RPC 2.0
  stdio client，并以 `mcp__<server>__<tool>` 命名桥接进 registry。`initialize`
  请求 `2025-11-25`，只接受受支持集合（`2025-11-25`、`2025-06-18`、
  `2025-03-26`、`2024-11-05`、`2024-10-07`）内的服务器回复，旧 server 因此可
  降级到其支持的版本；缺失、非字符串或其他版本使握手 fail-closed。
  `tools/list` 与 `resources/list` 持续跟随 `nextCursor` 直到其为缺失、null
  或空串，并把 `cursor` 原样传回；非字符串 cursor、单次调用内重复的 cursor，
  或超过 `MCP_MAX_LIST_PAGES`（100）页时 fail-closed；每一页沿用单请求超时。
  `tools/call` 与 `resources/read` 仍为单请求，沿用现有超时与 abort 处理。
- `remote-tools` 解析 `tools/list` 的布尔 annotations（`readOnlyHint`、
  `destructiveHint`、`idempotentHint`、`openWorldHint`）。仅当
  `readOnlyHint === true` 时注册 `mutatesWorkspace: false` 的工具；缺失
  annotation 或其他取值一律保持 `mutatesWorkspace: true`，RAG invalidation
  保持保守。annotations 只是提示元数据：绝不参与授权或审批，per-server 的
  `tools` allowlist 仍过滤桥接的服务器工具。
- 每个已挂接 server 还会在桥接名不与某个桥接服务器工具冲突时注册只读的
  `mcp__<tag>__list_resources` 与 `mcp__<tag>__read_resource` 工具
  （`mutatesWorkspace: false`）；名称冲突时服务器工具优先，资源桥接条目被跳过。
  资源列表把不可信元数据折叠为每条资源一行；二进制或未知的 `resources/read`
  内容变成省略说明；资源文本由共享的 `text-bound` helper 限制在 16 KiB 内。
- `config`：解析 `MCP_SERVERS` env JSON，输入非法时抛错。本地 runtime 尽力把已配置
  server 挂到顶层 run（arena/thread/matrix 列，以及把 `mcp_policy` 设为 `off` 以外
  的 Builder turn）；宕机 server 告警并跳过；嵌套 run 继承文件而不继承
  进程。
- `mcp-servers-store`：`GET`/`PUT /api/settings/mcp` 背后的运维托管 registry。仅在
  `data/mcp_servers.json` 尚不存在时用 env 解析结果播种，之后以文件为准。每次保存
  都经共享 env parser 重新校验，并原地变更同一个共享数组实现热应用，每次运行的
  消费方无需重启即可重载。store 文件损坏时以 `[mcp-store]` 告警并回退到 env 播种。
  server 条目在 env 形态之外接受两个展示字段：`name`（settings 视图显示名）与
  `enabled`（停用的 server 持久保留但不挂接到运行）。
