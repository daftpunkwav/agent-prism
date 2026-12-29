# Business-fit agent selection

Sources of truth: `packages/contracts/contracts/src/selection.ts` (schemas, the
`SelectionScorer` port), `packages/evaluation/evaluation/src/selection.ts` (scoring),
`packages/application/application/src/selection-service.ts` (orchestration), and
`packages/arena/arena-dimensions/src/business-scenarios.ts` (preset scenarios).

## Concept

Agent Prism ranks **candidate agents for a concrete business**. The three units are:

- **Scenario**: a named business task suite. Each task carries its prompt and a judge
  (`JudgeSpec`), plus a weight and a critical flag. A scenario also fixes the objective
  weights, optional hard constraints, and the repetition count.
- **Candidate**: a named, complete `PipelineConfig` snapshot (framework, model, prompt,
  tools, memory, policies, and budgets together), with optional vendor/version/pricing
  metadata. Its id is the aggregation key for events and reports, so it uses the
  identifier grammar `[A-Za-z0-9][A-Za-z0-9._-]*` and must be unique within a request.
- **Trial**: one candidate × task × repetition execution. The service runs one task
  across all eligible candidates as a single arena run with one column per candidate,
  judges each column's answer, and records the evidence.

A selection request is either an inline `scenario` or a built-in `scenario_id`, never
both. Limits: at most 8 candidates, 16 tasks, 5 repetitions, and 128 total executions
(`tasks × repetitions × candidates`).

## Preset scenarios

| id | Business area | Tasks |
|---|---|---|
| `support_reply` | Billing-dispute customer support | triage JSON, policy-compliant reply, escalation decision, reply-quality rubric |
| `invoice_extraction` | Accounts-payable invoice processing | field extraction JSON, payment terms, discrepancy total, discrepancy note rubric |
| `policy_research` | Employee handbook research | parental leave, travel approvals JSON, meal allowance, exception guidance rubric |
| `sales_analysis` | Quarterly sales analysis | annual total, weakest quarter, average quarter, executive summary rubric |

`GET /api/arena/selection/scenarios` returns the resolved catalog (templates expanded,
defaults materialized). `GET /api/arena/templates` still lists the single-question
comparison templates.

## Request and response

```jsonc
{
  "scenario_id": "support_reply",        // or "scenario": { "name": "...", "tasks": [...] }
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

`POST /api/arena/selection/run` streams SSE with event name `"selection"`:

- `selection_progress`: `{ type, task_id, trial, status: "started" | "scored" | "failed", error }`
- `selection_report`: `{ type, report }` with the final `SelectionReport`
- In-stream failures use the system error event shape; aborting the request yields no
  report.

Preparation (scenario resolution, template lookup, judge-type check, execution ceiling)
happens before the stream opens, so an invalid request is an HTTP 422 rather than an
in-stream error. Built-in scenarios use inline tasks; inline scenarios may reference a
template with `template_id` (a task cannot mix `template_id` with an inline
`question`/`judge`). Tasks whose judge type is `none` cannot be scored and are rejected.
LLM-judge tasks require the async judge adapter wired at the composition root.

`ArenaRunRequest` also gained two optional fields used by selection:
`candidates` (named whole-agent pipelines; per-axis routing fields are ignored) and
`narrative` (set `false` to skip the LLM comparison narrative for batch trials). Both
are backward compatible.

## Trial evidence

| Field | Source |
|---|---|
| `success` | the column's `complete.metrics.success === true` |
| `passed` | `success && judge.passed` — a failed execution never passes |
| `quality` | `success ? (judge.score ?? (passed ? 1 : 0)) : 0`; deterministic judges leave `score` absent and LLM judges report a rubric score in `[0, 1]` |
| `duration_ms`, tokens | the column's `complete.metrics` |
| `trajectory_overall` | the run's `report` event `trajectories[candidate_id].overall` (null when absent) |
| `run_id`, `workspace` | the column's events, for locating its trace and workspace |
| `error`, `judge_reason` | column error events and the judge verdict text |

A trial that cannot run (run throw, judge throw, abort excluded) is recorded as a failed
trial with zero quality and its error; the selection continues with the next trial.
An aborted selection throws `AbortError`, emits no report, and is not scored.

## Scoring algorithm (`selection-v1`)

1. **Capability pre-filter** (`SelectionScorer.filterCandidates`) runs before any model
   call. Constraints: `allowed_frameworks`, `allowed_endpoints` (an unpinned
   `endpoint_id` is rejected as unverifiable), `allowed_models`, `require_sandbox`
   (`sandbox_mode === "os"`), `allow_mcp` (`mcp_policy === "off"` when false), and
   `allow_memory` (`memory === "none"` when false). Rejected candidates keep their
   reasons and are not executed.
2. **Aggregation**:
   - task quality / pass rate: the average over that task's trials;
   - candidate quality and pass rate: the task-weighted average over the planned task
     set (missing trials count as zero);
   - success rate: successful trials divided by the planned `tasks × repetitions`;
   - mean latency/tokens: the arithmetic mean over recorded trials; p95 uses the
     nearest-rank method (`index = ceil(0.95 × n) - 1`);
   - mean cost: per-trial `input_tokens × input_usd_per_1m / 1e6 + output_tokens ×
     output_usd_per_1m / 1e6`, averaged over trials; null without a pricing table.
3. **Metric constraints** (after execution): `min_quality`, `min_pass_rate`,
   `min_success_rate`, `critical_pass_rate` (default 1, applied to every critical task),
   `max_mean_latency_ms`, `max_mean_total_tokens`, `max_mean_cost_usd` (unverifiable
   without pricing, which is a violation). A candidate with any violation is ineligible.
4. **Objective normalization** over eligible candidates only:
   - `quality` and `reliability` (success rate) are already absolute `[0, 1]` values;
   - `latency` and `cost` are lower-is-better min-max normalized; a flat range maps to
     1, and a single eligible candidate is neutral (1);
   - objectives with weight 0 and cost when any eligible candidate has no pricing are
     excluded; the remaining weights are renormalized. If no weighted objective is
     left, the score falls back to quality and records a note;
   - `composite = Σ normalized_weight × component`, rounded to four decimals.
5. **Ranking and recommendation**: eligible candidates sort by composite descending,
   then mean latency ascending, then mean cost ascending, then candidate id ascending.
   The first is `recommended_candidate_id`, the second `runner_up_candidate_id`.
   Ineligible candidates have `rank: null`, `composite_score: null`, and `objective_scores: null`.
6. **Notes and explanation**: notes record a skipped cost objective, the quality
   fallback, a small sample (`repetitions < 3`), and the single-eligible neutral case.
   Every candidate carries a deterministic explanation (rank, composite, components,
   weighted quality, latency, tokens, cost, or violation reasons).

The scorer is pure: identical input yields an identical result. The report records the
scenario, candidate configs/pricing, every trial, `objectives_used`, `weights_used`,
`algorithm_version`, and the start/finish timestamps.

## CLI

```bash
pnpm dev:server
node scripts/select-agent.mjs --spec examples/selection/support-reply.json \
  --out selection-report.json --md selection-report.md \
  [--base http://localhost:8281] [--timeout-ms 1800000]
```

The spec is a selection request (an example lives at
`examples/selection/support-reply.json`). The script prints progress and the ranking
table, and optionally writes the full JSON report and a Markdown report. It requires a
configured provider because each candidate trial spends model calls.

## Example: inline business scenario

```jsonc
{
  "scenario": {
    "name": "Refund request triage",
    "description": "A support inbox triage and reply task.",
    "tasks": [
      {
        "id": "classify",
        "question": "Classify this customer message as a JSON object with intent and urgency.",
        "judge": { "type": "json", "required_fields": ["intent", "urgency"] },
        "weight": 2,
        "critical": true
      },
      {
        "id": "reply-quality",
        "question": "Write a concise, policy-compliant reply.",
        "judge": { "type": "llm", "rubric": "Acknowledge the issue, state next steps, avoid overpromising.", "passing_score": 0.65 },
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
