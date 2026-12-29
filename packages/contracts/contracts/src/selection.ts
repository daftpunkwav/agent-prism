/**
 * @file selection
 * @description Business-fit selection contracts: scenario/task inputs, candidate
 *              definitions, trial evidence, aggregate results, and the scorer port.
 *
 * Responsibilities:
 * - Define the selection request/response schemas shared by API, client, and CLI
 * - Define the deterministic scoring input/output shapes and the SelectionScorer port
 * - Carry no IO: the scorer implementation is injected at the composition root
 *
 * Constraints:
 * - Depends only on zod and sibling contract modules; no @agentprism/* import.
 * - Every business scenario is expressed as tasks with a judge and a weight so a
 *   selection decision is reproducible from its recorded trials.
 */

import { z } from "zod";
import {
  ArenaCandidateSchema,
  MAX_RUN_CANDIDATES,
  PipelineConfigSchema,
  QUESTION_MAX_CHARS,
  JudgeSpecSchema,
} from "./arena.js";

/** Maximum tasks in one business scenario. */
export const SELECTION_MAX_TASKS = 16;
/** Maximum repetitions of the whole task set per candidate (small-sample reliability). */
export const SELECTION_MAX_REPETITIONS = 5;
/** Hard ceiling on task x candidate x repetition executions in one selection run. */
export const SELECTION_MAX_EXECUTIONS = 128;
/** Algorithm version recorded on every report; bump when scoring semantics change. */
export const SELECTION_ALGORITHM_VERSION = "selection-v1";

/** One objective in the multi-objective ranking. */
export const SelectionObjectiveSchema = z.enum(["quality", "cost", "latency", "reliability"]);
export type SelectionObjective = z.infer<typeof SelectionObjectiveSchema>;

/** Objective weights; relative values, normalized over the objectives actually used. */
export const SelectionWeightsSchema = z.object({
  quality: z.number().min(0).max(100),
  cost: z.number().min(0).max(100),
  latency: z.number().min(0).max(100),
  reliability: z.number().min(0).max(100),
});
export type SelectionWeights = z.infer<typeof SelectionWeightsSchema>;

export const DEFAULT_SELECTION_WEIGHTS: SelectionWeights = {
  quality: 0.5,
  cost: 0.15,
  latency: 0.15,
  reliability: 0.2,
};

/** Operator-supplied token pricing (USD per million tokens); absent means cost is not scored. */
export const SelectionPricingSchema = z.object({
  input_usd_per_1m: z.number().min(0),
  output_usd_per_1m: z.number().min(0),
});
export type SelectionPricing = z.infer<typeof SelectionPricingSchema>;

/** One candidate agent: a complete pipeline config snapshot plus display and pricing metadata. */
export const SelectionCandidateSchema = ArenaCandidateSchema.extend({
  version: z.string().max(64).default(""),
  vendor: z.string().max(120).default(""),
  pricing: SelectionPricingSchema.optional(),
});
export type SelectionCandidate = z.infer<typeof SelectionCandidateSchema>;

/** Hard business constraints. Capability constraints filter before execution; metric constraints after. */
export const SelectionConstraintsSchema = z.object({
  allowed_frameworks: z.array(z.string().min(1).max(64)).max(32).optional(),
  allowed_endpoints: z.array(z.string().min(1).max(200)).max(32).optional(),
  allowed_models: z.array(z.string().min(1).max(200)).max(32).optional(),
  require_sandbox: z.boolean().default(false),
  allow_mcp: z.boolean().default(true),
  allow_memory: z.boolean().default(true),
  min_quality: z.number().min(0).max(1).optional(),
  min_pass_rate: z.number().min(0).max(1).optional(),
  min_success_rate: z.number().min(0).max(1).optional(),
  /** Minimum weighted pass rate required on tasks flagged critical; 1 = every critical task must pass. */
  critical_pass_rate: z.number().min(0).max(1).default(1),
  max_mean_latency_ms: z.number().min(0).optional(),
  max_mean_total_tokens: z.number().min(0).optional(),
  max_mean_cost_usd: z.number().min(0).optional(),
});
export type SelectionConstraints = z.infer<typeof SelectionConstraintsSchema>;

/** One task definition: either a reference to a built-in template or an inline prompt + judge. */
export const SelectionTaskInputSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().max(120).optional(),
    template_id: z.string().min(1).max(100).optional(),
    question: z.string().min(1).max(QUESTION_MAX_CHARS).optional(),
    judge: JudgeSpecSchema.optional(),
    weight: z.number().min(0).max(100).default(1),
    critical: z.boolean().default(false),
  })
  .superRefine((task, ctx) => {
    if (task.template_id !== undefined) {
      if (task.question !== undefined || task.judge !== undefined) {
        ctx.addIssue({
          code: "custom",
          message: "A task with template_id must not also carry an inline question or judge",
          path: [],
        });
      }
      return;
    }
    if (task.question === undefined) {
      ctx.addIssue({ code: "custom", message: "A task needs template_id or an inline question", path: ["question"] });
    }
    if (task.judge === undefined) {
      ctx.addIssue({ code: "custom", message: "A task needs template_id or an inline judge", path: ["judge"] });
    }
  });
export type SelectionTaskInput = z.infer<typeof SelectionTaskInputSchema>;

/** A task after template resolution: always carries the concrete question and judge used. */
export const SelectionTaskSchema = z.object({
  id: z.string().min(1).max(64),
  name: z.string().max(120).default(""),
  template_id: z.string().min(1).max(100).nullable().default(null),
  question: z.string().min(1).max(QUESTION_MAX_CHARS),
  judge: JudgeSpecSchema,
  weight: z.number().min(0).max(100),
  critical: z.boolean().default(false),
});
export type SelectionTask = z.infer<typeof SelectionTaskSchema>;

/** Business scenario input: a named task suite plus constraints, weights, and repetitions. */
export const SelectionScenarioInputSchema = z
  .object({
    id: z.string().min(1).max(64).optional(),
    name: z.string().min(1).max(200),
    description: z.string().max(4000).default(""),
    tasks: z.array(SelectionTaskInputSchema).min(1).max(SELECTION_MAX_TASKS),
    constraints: SelectionConstraintsSchema.optional(),
    objectives: SelectionWeightsSchema.optional(),
    repetitions: z.number().int().min(1).max(SELECTION_MAX_REPETITIONS).default(1),
  })
  .superRefine((scenario, ctx) => {
    const seen = new Set<string>();
    let weightSum = 0;
    for (const [index, task] of scenario.tasks.entries()) {
      if (seen.has(task.id)) {
        ctx.addIssue({ code: "custom", message: `Duplicate task id "${task.id}"`, path: ["tasks", index, "id"] });
      }
      seen.add(task.id);
      weightSum += task.weight;
    }
    if (weightSum <= 0) {
      ctx.addIssue({ code: "custom", message: "Task weights must sum to a positive value", path: ["tasks"] });
    }
    if (scenario.objectives !== undefined) {
      const sum =
        scenario.objectives.quality + scenario.objectives.cost + scenario.objectives.latency + scenario.objectives.reliability;
      if (sum <= 0) {
        ctx.addIssue({ code: "custom", message: "Objective weights must sum to a positive value", path: ["objectives"] });
      }
    }
  });
export type SelectionScenarioInput = z.infer<typeof SelectionScenarioInputSchema>;

/** A resolved scenario: templates expanded and defaults materialized; recorded on reports. */
export const SelectionScenarioSchema = z.object({
  id: z.string().max(64).default(""),
  name: z.string().min(1).max(200),
  description: z.string().max(4000).default(""),
  tasks: z.array(SelectionTaskSchema).min(1).max(SELECTION_MAX_TASKS),
  constraints: SelectionConstraintsSchema,
  objectives: SelectionWeightsSchema,
  repetitions: z.number().int().min(1).max(SELECTION_MAX_REPETITIONS),
});
export type SelectionScenario = z.infer<typeof SelectionScenarioSchema>;

/** POST /api/arena/selection body: a scenario (inline or built-in id) and the candidate agents to rank. */
export const SelectionRunRequestSchema = z
  .object({
    scenario: SelectionScenarioInputSchema.optional(),
    scenario_id: z.string().min(1).max(64).optional(),
    candidates: z.array(SelectionCandidateSchema).min(1).max(MAX_RUN_CANDIDATES),
  })
  .superRefine((request, ctx) => {
    if ((request.scenario === undefined) === (request.scenario_id === undefined)) {
      ctx.addIssue({
        code: "custom",
        message: "Provide exactly one of scenario (inline) or scenario_id (built-in)",
        path: [],
      });
    }
    const seen = new Set<string>();
    for (const [index, candidate] of request.candidates.entries()) {
      if (seen.has(candidate.id)) {
        ctx.addIssue({
          code: "custom",
          message: `Duplicate candidate id "${candidate.id}"`,
          path: ["candidates", index, "id"],
        });
      }
      seen.add(candidate.id);
    }
    if (request.scenario !== undefined) {
      const executions =
        request.scenario.tasks.length * request.scenario.repetitions * request.candidates.length;
      if (executions > SELECTION_MAX_EXECUTIONS) {
        ctx.addIssue({
          code: "custom",
          message: `Selection executes ${executions} runs, above the limit of ${SELECTION_MAX_EXECUTIONS}`,
          path: [],
        });
      }
    }
  });
export type SelectionRunRequest = z.infer<typeof SelectionRunRequestSchema>;

/** Raw evidence for one candidate x task x repetition execution. */
export const SelectionTrialSchema = z.object({
  candidate_id: z.string(),
  task_id: z.string(),
  trial: z.number().int().min(1),
  run_id: z.string().default(""),
  workspace: z.string().default(""),
  /** Whether the column completed successfully (complete.metrics.success). */
  success: z.boolean(),
  /** A failed execution never passes, regardless of the answer text. */
  passed: z.boolean(),
  /** Graded quality in [0, 1]: failed = 0, else judge score or 1/0 from passed. */
  quality: z.number().min(0).max(1),
  duration_ms: z.number().min(0),
  input_tokens: z.number().min(0),
  output_tokens: z.number().min(0),
  total_tokens: z.number().min(0),
  trajectory_overall: z.number().min(0).max(1).nullable().default(null),
  judge_type: z.string().default("none"),
  judge_reason: z.string().default(""),
  error: z.string().default(""),
});
export type SelectionTrial = z.infer<typeof SelectionTrialSchema>;

/** The resolved configuration fields that describe the candidate agent (report snapshot). */
export const SelectionCandidateProfileSchema = z.object({
  framework: z.string(),
  endpoint_id: z.string(),
  model_id: z.string(),
  reasoning: z.string(),
  context: z.string(),
  harness: z.string(),
  prompt_profile: z.string(),
  toolset: z.string(),
  mcp_policy: z.string(),
  skill_policy: z.string(),
  approval_mode: z.string(),
  sandbox_mode: z.string(),
  orchestration: z.string(),
  memory: z.string(),
  history_mode: z.string(),
  max_steps: z.number(),
  thinking_level: z.string(),
});
export type SelectionCandidateProfile = z.infer<typeof SelectionCandidateProfileSchema>;

/** Aggregated evidence for one candidate on one task. */
export const SelectionTaskResultSchema = z.object({
  task_id: z.string(),
  weight: z.number().min(0),
  critical: z.boolean(),
  trials: z.number().int().min(0),
  pass_rate: z.number().min(0).max(1).nullable(),
  success_rate: z.number().min(0).max(1).nullable(),
  quality: z.number().min(0).max(1).nullable(),
  mean_latency_ms: z.number().min(0).nullable(),
});
export type SelectionTaskResult = z.infer<typeof SelectionTaskResultSchema>;

/** One candidate's full scored assessment. */
export const SelectionCandidateResultSchema = z.object({
  candidate_id: z.string(),
  name: z.string().default(""),
  version: z.string().default(""),
  vendor: z.string().default(""),
  profile: SelectionCandidateProfileSchema,
  config: PipelineConfigSchema,
  pricing: SelectionPricingSchema.nullable().default(null),
  /** False when a capability constraint rejected the candidate before any execution. */
  ran: z.boolean().default(true),
  eligible: z.boolean(),
  violations: z.array(z.string()).default([]),
  quality: z.number().min(0).max(1).nullable(),
  pass_rate: z.number().min(0).max(1).nullable(),
  success_rate: z.number().min(0).max(1).nullable(),
  mean_latency_ms: z.number().min(0).nullable(),
  p95_latency_ms: z.number().min(0).nullable(),
  mean_input_tokens: z.number().min(0).nullable(),
  mean_output_tokens: z.number().min(0).nullable(),
  mean_total_tokens: z.number().min(0).nullable(),
  mean_cost_usd: z.number().min(0).nullable(),
  objective_scores: z
    .object({
      quality: z.number().min(0).max(1).nullable(),
      cost: z.number().min(0).max(1).nullable(),
      latency: z.number().min(0).max(1).nullable(),
      reliability: z.number().min(0).max(1).nullable(),
    })
    .nullable(),
  composite_score: z.number().min(0).max(1).nullable(),
  rank: z.number().int().min(1).nullable(),
  task_results: z.array(SelectionTaskResultSchema),
  trials: z.array(SelectionTrialSchema),
  explanation: z.string().default(""),
});
export type SelectionCandidateResult = z.infer<typeof SelectionCandidateResultSchema>;

/** Reasons a candidate was rejected before execution. */
export const SelectionCandidateRejectionSchema = z.object({
  candidate_id: z.string(),
  reasons: z.array(z.string()),
});
export type SelectionCandidateRejection = z.infer<typeof SelectionCandidateRejectionSchema>;

/** Pure scoring result for one selection run. */
export const SelectionScoringResultSchema = z.object({
  candidates: z.array(SelectionCandidateResultSchema),
  objectives_used: z.array(SelectionObjectiveSchema),
  weights_used: SelectionWeightsSchema,
  recommended_candidate_id: z.string().nullable(),
  runner_up_candidate_id: z.string().nullable(),
  summary: z.string(),
  notes: z.array(z.string()),
});
export type SelectionScoringResult = z.infer<typeof SelectionScoringResultSchema>;

/** Final reproducible selection report (SSE tail and CLI JSON artifact). */
export const SelectionReportSchema = SelectionScoringResultSchema.extend({
  id: z.string(),
  algorithm_version: z.literal(SELECTION_ALGORITHM_VERSION),
  started_at: z.number(),
  finished_at: z.number(),
  scenario: SelectionScenarioSchema,
});
export type SelectionReport = z.infer<typeof SelectionReportSchema>;

/** Input consumed by the pure scorer: scenario, candidates, pre-rejected candidates, and every trial. */
export interface SelectionScoringInput {
  scenario: SelectionScenario;
  candidates: readonly SelectionCandidate[];
  rejected: readonly SelectionCandidateRejection[];
  trials: readonly SelectionTrial[];
}

/**
 * Scoring port implemented by evaluation and injected into the application layer.
 * Both methods are pure over their inputs; no clock, randomness, or IO.
 */
export interface SelectionScorer {
  filterCandidates(
    candidates: readonly SelectionCandidate[],
    constraints: SelectionConstraints,
  ): { eligible: SelectionCandidate[]; rejected: SelectionCandidateRejection[] };
  score(input: SelectionScoringInput): SelectionScoringResult;
}

/** GET /api/arena/selection/scenarios response. */
export const SelectionScenariosResponseSchema = z.object({
  scenarios: z.array(SelectionScenarioSchema),
});
export type SelectionScenariosResponse = z.infer<typeof SelectionScenariosResponseSchema>;

/** SSE progress item for one task x repetition (final candidate verdicts arrive with the report). */
export const SelectionProgressSchema = z.object({
  task_id: z.string(),
  trial: z.number().int().min(1),
  status: z.enum(["started", "scored", "failed"]),
  error: z.string().default(""),
});
export type SelectionProgress = z.infer<typeof SelectionProgressSchema>;

/** SSE item streamed by POST /api/arena/selection/run. */
export const SelectionStreamEventSchema = z.discriminatedUnion("type", [
  SelectionProgressSchema.extend({ type: z.literal("selection_progress") }),
  z.object({ type: z.literal("selection_report"), report: SelectionReportSchema }),
]);
export type SelectionStreamEvent = z.infer<typeof SelectionStreamEventSchema>;
