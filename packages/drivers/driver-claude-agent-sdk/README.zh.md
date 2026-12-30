# `@agentprism/driver-claude-agent-sdk`

> 语言：**简体中文** | [English](README.md)

Claude Agent SDK driver：在子进程中运行 Claude Code 的 agent 循环，Arena 工具经
进程内 MCP server 提供。

- `frameworkId: claude_agent_sdk`，banner `[Claude Agent SDK]`。
- 需要 Anthropic 格式的 Provider 端点（`api_format: anthropic_messages`）：模型调用
  由 CLI 自己发起。列上的 base URL、API Key 与 model 以 `ANTHROPIC_BASE_URL`、
  `ANTHROPIC_API_KEY`、`ANTHROPIC_MODEL` 注入子进程；子进程只继承最小白名单中的
  进程运行变量（PATH、系统/临时目录、locale、用户目录）。其余宿主凭据、
  `CLAUDE_CODE_*` 覆盖项、`NODE_OPTIONS` 与无关 Provider 配置不会被继承。
- Claude Code 内置工具全部关闭（`tools: []`）；注册表以进程内 MCP server（名为 `arena`）
  暴露并预先放行，因此每次工具调用都经 `tools.execute`，与其他列走同一受控路径。
- 权限模式为 `dontAsk`（无人应答，直接拒绝而非弹窗）。
- CLI 只接受一段 prompt，因此历史轮次以 `[Conversation so far]` transcript 块前置在
  本轮请求之前（`promptWithHistory`）；assistant 轮无法像进程内列那样以消息回放。
- `settingSources: []` 确保开发者本机的 CLAUDE.md/settings 不会混进对比运行。
- CLI 解析顺序：`ARENA_CLAUDE_CODE_PATH` → 全局 npm prefix → pnpm 全局 store
  （`PNPM_HOME`/平台默认目录下的 `<home>/global/<major>/node_modules` 包树）→
  PATH 上的启动器。Windows 只接受真实可执行文件（`bin/claude.exe`）；无扩展名
  shell shim 与 `.cmd`/`.ps1` wrapper 无法在没有 shell 的情况下启动，会被跳过。
  SDK 自带的每平台 ~245 MB 二进制已在 `pnpm-workspace.yaml`
  （`ignoredOptionalDependencies`）中跳过——想改回内置二进制，删掉对应条目即可。
- run loop 由 CLI 自己持有：不调用共享 context pipeline（`applyContextPipeline`），
  因此该列的 `context` strategy 与 strategy-effectiveness 行不适用。

## 依赖

- Runtime：`contracts / driver-run-support / harness`，加上 `@anthropic-ai/claude-agent-sdk`、`@modelcontextprotocol/sdk` 与 `zod`（MCP tool server）。
