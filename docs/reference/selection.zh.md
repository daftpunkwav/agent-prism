# 业务适配型 agent 选型

权威来源：`packages/contracts/contracts/src/selection.ts`（schema 与 `SelectionScorer`
port）、`packages/evaluation/evaluation/src/selection.ts`（评分）、
`packages/application/application/src/selection-service.ts`（编排）以及
`packages/arena/arena-dimensions/src/business-scenarios.ts`（预设场景）。

## 概念

Agent Prism 为**具体业务**对候选 agent 排序。三个基本单元：

- **场景（Scenario）**：具名的业务任务集。每个任务包含 prompt 与 judge（`JudgeSpec`），
  并有权重与 critical 标记；场景同时确定目标权重、可选硬约束与重复次数。
- **候选（Candidate）**：具名的完整 `PipelineConfig` 快照（framework、model、prompt、
  tools、memory、策略与预算整体），可带 vendor/version/pricing 元数据。其 id 是事件与报告
  的聚合键，使用标识符语法 `[A-Za-z0-9][A-Za-z0-9._-]*`，在同一请求内必须唯一。
- **Trial**：一次候选 × 任务 × 重复执行。服务将单个任务在全部合格候选上作为一次 arena run
  执行（每个候选一列），对每列答案判分并记录证据。

选型请求使用内联 `scenario` 或内置 `scenario_id`，二者恰好其一。上限：至多 8 个候选、
16 个任务、5 次重复，以及总计 128 次执行（`tasks × repetitions × candidates`）。

## 预设场景

| id | 业务领域 | 任务 |
|---|---|---|
| `support_reply` | 账单争议客服 | 工单分类 JSON、合规回复、升级判断、回复质量 rubric |
| `invoice_extraction` | 应付账款发票处理 | 字段抽取 JSON、付款条款、差额数值、差额说明 rubric |
| `policy_research` | 员工手册检索 | 育儿假、差旅审批 JSON、餐补、例外指引 rubric |
| `sales_analysis` | 季度销售分析 | 年度总额、最弱季度、季度均值、执行摘要 rubric |

`GET /api/arena/selection/scenarios` 返回已解析的目录（模板展开、默认值填充）。
`GET /api/arena/templates` 仍列出用于单问题对比的模板。

## 请求与响应

```jsonc
{
  "scenario_id": "support_reply",        // 或 "scenario": { "name": "...", "tasks": [...] }
  "candidates": [
    {
      "id": "native-react",
      "name": "Native ReAct agent",
      "version": "1",
      "config": { "framework": "native", "reasoning": "react" }
    }
  ]
}
```

`POST /api/arena/selection/run` 以 SSE 事件名 `"selection"` 流式返回：

- `selection_progress`：`{ type, task_id, trial, status: "started" | "scored" | "failed", error }`
- `selection_report`：`{ type, report }`，携带最终 `SelectionReport`
- 流内失败复用 system error event 形状；请求被 abort 时不产出报告。

准备阶段（场景解析、模板查找、judge 类型检查、执行上限）在开流前完成，因此非法请求返回
HTTP 422 而不是流内错误。内置场景使用内联任务；内联场景可用 `template_id` 引用模板（任务
不能把 `template_id` 与内联 `question`/`judge` 混用）。judge 类型为 `none` 的任务不可评分，
会被拒绝。LLM judge 任务要求组合根已接线异步 judge 适配器。

`ArenaRunRequest` 新增两个供选型使用的可选字段：`candidates`（具名整 agent pipeline；
单轴路由字段被忽略）与 `narrative`（批处理 trial 可设为 `false` 跳过 LLM 对比叙述）。两者
均向后兼容。

## Trial 证据

| 字段 | 来源 |
|---|---|
| `success` | 该列 `complete.metrics.success === true` |
| `passed` | `success && judge.passed` —— 执行失败绝不通过 |
| `quality` | `success ? (judge.score ?? (passed ? 1 : 0)) : 0`；确定性 judge 不带 `score`，LLM judge 报告 `[0, 1]` 的 rubric 分数 |
| `duration_ms`、token | 该列 `complete.metrics` |
| `trajectory_overall` | run 的 `report` 事件 `trajectories[candidate_id].overall`（缺失为 null） |
| `run_id`、`workspace` | 该列事件，用于定位 trace 与 workspace |
| `error`、`judge_reason` | 列错误事件与 judge 判定文本 |

无法执行的 trial（run 抛错、judge 抛错，abort 除外）记录为失败 trial、质量为零并带上错误，
选型会继续下一个 trial。被 abort 的选型抛出 `AbortError`、不产出报告、不参与评分。

## 评分算法（`selection-v1`）

1. **能力预过滤**（`SelectionScorer.filterCandidates`）在任何模型调用前执行。约束：
   `allowed_frameworks`、`allowed_endpoints`（未 pin 的 `endpoint_id` 视为无法校验而拒绝）、
   `allowed_models`、`require_sandbox`（要求 `sandbox_mode === "os"`）、`allow_mcp`（为 false
   时要求 `mcp_policy === "off"`）与 `allow_memory`（为 false 时要求 `memory === "none"`）。
   被拒候选保留原因且不执行。
2. **聚合**：
   - 任务质量 / 通过率：该任务全部 trial 的平均；
   - 候选质量与通过率：按计划任务集的任务权重加权平均（缺失 trial 记 0）；
   - 成功率：成功 trial 数除以计划数 `tasks × repetitions`；
   - 平均时延 / token：已记录 trial 的算术平均；p95 使用 nearest-rank
     （`index = ceil(0.95 × n) - 1`）；
   - 平均成本：每个 trial 的 `input_tokens × input_usd_per_1m / 1e6 + output_tokens ×
     output_usd_per_1m / 1e6`，对 trial 平均；无定价表时为 null。
3. **指标约束**（执行后）：`min_quality`、`min_pass_rate`、`min_success_rate`、
   `critical_pass_rate`（默认 1，作用于每个 critical 任务）、`max_mean_latency_ms`、
   `max_mean_total_tokens`、`max_mean_cost_usd`（无定价时无法校验，视为违规）。存在任一
   违规的候选不合格。
4. **目标归一化**仅在合格候选间进行：
   - `quality` 与 `reliability`（成功率）本身就是绝对值 `[0, 1]`；
   - `latency` 与 `cost` 为越低越好的 min-max 归一化；全等区间映射为 1，唯一合格候选取中性
     值 1；
   - 权重为 0 的目标，以及任一合格候选缺少定价时的 cost，不参与本次评分，其余权重重新
     归一化。若没有任何加权目标剩余，则回退到 quality 并记录 note；
   - `composite = Σ 归一化权重 × 分量`，四舍五入到 4 位小数。
5. **排序与推荐**：合格候选按综合分降序，再按平均时延升序、平均成本升序、candidate id
   升序排列。第一为 `recommended_candidate_id`，第二为 `runner_up_candidate_id`。不合格
   候选的 `rank`、`composite_score`、`objective_scores` 均为 null。
6. **Notes 与解释**：notes 记录 cost 目标被跳过、回退 quality、小样本
   （`repetitions < 3`）与唯一合格候选的中性归一化。每个候选带确定性解释（排名、综合分、
   各分量、加权质量、时延、token、成本或违规原因）。

评分器是纯函数：相同输入产生相同结果。报告记录场景、候选配置/定价、每个 trial、
`objectives_used`、`weights_used`、`algorithm_version` 以及起止时间。

## CLI

```bash
pnpm dev:server
node scripts/select-agent.mjs --spec examples/selection/support-reply.json \
  --out selection-report.json --md selection-report.md \
  [--base http://localhost:8281] [--timeout-ms 1800000]
```

spec 即选型请求（示例见 `examples/selection/support-reply.json`）。脚本打印进度与排名表，
并可写出完整 JSON 报告与 Markdown 报告。每个候选 trial 都会消耗模型调用，因此需要已配置
provider。

## 示例：内联业务场景

```jsonc
{
  "scenario": {
    "name": "退款请求分流",
    "description": "客服收件箱分流与回复任务。",
    "tasks": [
      {
        "id": "classify",
        "question": "把这条客户消息分类为包含 intent 与 urgency 的 JSON 对象。",
        "judge": { "type": "json", "required_fields": ["intent", "urgency"] },
        "weight": 2,
        "critical": true
      },
      {
        "id": "reply-quality",
        "question": "写一条简洁、合规的回复。",
        "judge": { "type": "llm", "rubric": "确认问题、说明后续步骤、避免过度承诺。", "passing_score": 0.65 },
        "weight": 1
      }
    ],
    "constraints": { "min_quality": 0.6, "max_mean_latency_ms": 60000 },
    "objectives": { "quality": 0.6, "cost": 0.15, "latency": 0.1, "reliability": 0.15 },
    "repetitions": 1
  },
  "candidates": [
    { "id": "native", "config": { "framework": "native" } },
    { "id": "plan", "config": { "framework": "plan_execute" } }
  ]
}
```
