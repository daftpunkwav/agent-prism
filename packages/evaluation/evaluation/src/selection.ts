/**
 * @file selection
 * @description Deterministic business-fit scoring for agent selection runs.
 *
 * Responsibilities:
 * - Pre-filter candidates against capability/compliance constraints
 * - Aggregate per-trial evidence into per-candidate quality/cost/latency/reliability
 * - Normalize objectives, compute composite scores, rank candidates, and recommend one
 * - Produce a stable, explanation-bearing SelectionScoringResult from recorded trials
 *
 * Constraints:
 * - Pure over its inputs: no clock, randomness, environment, or IO.
 * - Composite scores only compare eligible candidates; rejected candidates stay in
 *   the report with their violation reasons so the decision is auditable.
 */

import type {
  PipelineConfig,
  SelectionCandidate,
  SelectionCandidateProfile,
  SelectionCandidateRejection,
  SelectionCandidateResult,
  SelectionConstraints,
  SelectionObjective,
  SelectionScorer,
  SelectionScoringInput,
  SelectionScoringResult,
  SelectionTaskResult,
  SelectionTrial,
  SelectionWeights,
} from "@agentprism/contracts";

/** Fixed objective order used by every report and explanation. */
const OBJECTIVE_ORDER: readonly SelectionObjective[] = ["quality", "cost", "latency", "reliability"];

/** Rounds to four decimals for composite scores and objective components. */
function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

/** Rounds to six decimals for normalized objective weights. */
function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

/** Formats a nullable numeric metric for deterministic explanations. */
function formatMetric(value: number | null | undefined, digits = 4): string {
  return value === null || value === undefined || Number.isNaN(value) ? "n/a" : value.toFixed(digits);
}

/** Names the config fields that describe the candidate agent (report snapshot). */
export function buildCandidateProfile(config: PipelineConfig): SelectionCandidateProfile {
  return {
    framework: config.framework,
    endpoint_id: config.endpoint_id,
    model_id: config.model_id,
    reasoning: config.reasoning,
    context: config.context,
    harness: config.harness,
    prompt_profile: config.prompt_profile,
    toolset: config.toolset,
    mcp_policy: config.mcp_policy,
    skill_policy: config.skill_policy,
    approval_mode: config.approval_mode,
    sandbox_mode: config.sandbox_mode,
    orchestration: config.orchestration,
    memory: config.memory,
    history_mode: config.history_mode,
    max_steps: config.max_steps,
    thinking_level: config.thinking_level,
  };
}

/**
 * Filters candidates by capability/compliance constraints before any execution.
 * Rejected candidates never spend model calls; their reasons ride the report.
 */
export function filterSelectionCandidates(
  candidates: readonly SelectionCandidate[],
  constraints: SelectionConstraints,
): { eligible: SelectionCandidate[]; rejected: SelectionCandidateRejection[] } {
  const eligible: SelectionCandidate[] = [];
  const rejected: SelectionCandidateRejection[] = [];
  for (const candidate of candidates) {
    const reasons = capabilityViolations(candidate, constraints);
    if (reasons.length === 0) eligible.push(candidate);
    else rejected.push({ candidate_id: candidate.id, reasons });
  }
  return { eligible, rejected };
}

function capabilityViolations(candidate: SelectionCandidate, constraints: SelectionConstraints): string[] {
  const config = candidate.config;
  const reasons: string[] = [];
  if (constraints.allowed_frameworks !== undefined && !constraints.allowed_frameworks.includes(config.framework)) {
    reasons.push(`framework "${config.framework}" is not allowed`);
  }
  if (constraints.allowed_endpoints !== undefined) {
    if (config.endpoint_id === "") {
      reasons.push("endpoint_id is not pinned; allowed_endpoints cannot be verified");
    } else if (!constraints.allowed_endpoints.includes(config.endpoint_id)) {
      reasons.push(`endpoint "${config.endpoint_id}" is not allowed`);
    }
  }
  if (constraints.allowed_models !== undefined && !constraints.allowed_models.includes(config.model_id)) {
    reasons.push(`model "${config.model_id}" is not allowed`);
  }
  if (constraints.require_sandbox && config.sandbox_mode !== "os") {
    reasons.push('sandbox_mode must be "os"');
  }
  if (!constraints.allow_mcp && config.mcp_policy !== "off") {
    reasons.push('mcp_policy must be "off"');
  }
  if (!constraints.allow_memory && config.memory !== "none") {
    reasons.push('memory must be "none"');
  }
  return reasons;
}

/** Aggregated numeric evidence for one candidate before constraint evaluation. */
interface CandidateAggregate {
  taskResults: SelectionTaskResult[];
  trials: SelectionTrial[];
  quality: number | null;
  pass_rate: number | null;
  success_rate: number | null;
  mean_latency_ms: number | null;
  p95_latency_ms: number | null;
  mean_input_tokens: number | null;
  mean_output_tokens: number | null;
  mean_total_tokens: number | null;
  mean_cost_usd: number | null;
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

/** Nearest-rank p95: sorted ascending, index = ceil(0.95 * n) - 1. */
function p95(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1));
  return sorted[index] as number;
}

function trialCost(trial: SelectionTrial, candidate: SelectionCandidate): number | null {
  if (candidate.pricing === undefined) return null;
  return (
    (trial.input_tokens * candidate.pricing.input_usd_per_1m +
      trial.output_tokens * candidate.pricing.output_usd_per_1m) /
    1_000_000
  );
}

function aggregateCandidate(input: SelectionScoringInput, candidate: SelectionCandidate): CandidateAggregate {
  const scenario = input.scenario;
  const knownTaskIds = new Set(scenario.tasks.map((task) => task.id));
  const trials = input.trials
    .filter((trial) => trial.candidate_id === candidate.id && knownTaskIds.has(trial.task_id))
    .slice()
    .sort((a, b) => {
      const taskIndexA = scenario.tasks.findIndex((task) => task.id === a.task_id);
      const taskIndexB = scenario.tasks.findIndex((task) => task.id === b.task_id);
      return taskIndexA - taskIndexB || a.trial - b.trial;
    });
  const weightSum = scenario.tasks.reduce((sum, task) => sum + task.weight, 0);
  const taskResults: SelectionTaskResult[] = scenario.tasks.map((task) => {
    const taskTrials = trials.filter((trial) => trial.task_id === task.id);
    return {
      task_id: task.id,
      weight: task.weight,
      critical: task.critical,
      trials: taskTrials.length,
      pass_rate: mean(taskTrials.map((trial) => (trial.passed ? 1 : 0))),
      success_rate: mean(taskTrials.map((trial) => (trial.success ? 1 : 0))),
      quality: mean(taskTrials.map((trial) => trial.quality)),
      mean_latency_ms: mean(taskTrials.map((trial) => trial.duration_ms)),
    };
  });

  if (trials.length === 0) {
    return {
      taskResults,
      trials,
      quality: null,
      pass_rate: null,
      success_rate: null,
      mean_latency_ms: null,
      p95_latency_ms: null,
      mean_input_tokens: null,
      mean_output_tokens: null,
      mean_total_tokens: null,
      mean_cost_usd: null,
    };
  }

  // Missing task trials count as failures: quality/pass are weighted over the
  // planned task set, and reliability over the planned task x repetition count.
  let weightedQuality = 0;
  let weightedPass = 0;
  for (const result of taskResults) {
    weightedQuality += result.weight * (result.quality ?? 0);
    weightedPass += result.weight * (result.pass_rate ?? 0);
  }
  const planned = scenario.tasks.length * scenario.repetitions;
  const successes = trials.filter((trial) => trial.success).length;
  const costs = trials.map((trial) => trialCost(trial, candidate)).filter((cost): cost is number => cost !== null);

  return {
    taskResults,
    trials,
    quality: weightSum <= 0 ? 0 : weightedQuality / weightSum,
    pass_rate: weightSum <= 0 ? 0 : weightedPass / weightSum,
    success_rate: planned <= 0 ? null : successes / planned,
    mean_latency_ms: mean(trials.map((trial) => trial.duration_ms)),
    p95_latency_ms: p95(trials.map((trial) => trial.duration_ms)),
    mean_input_tokens: mean(trials.map((trial) => trial.input_tokens)),
    mean_output_tokens: mean(trials.map((trial) => trial.output_tokens)),
    mean_total_tokens: mean(trials.map((trial) => trial.total_tokens)),
    mean_cost_usd: mean(costs),
  };
}

/** Metric constraints checked after execution; empty means the candidate is eligible. */
function metricViolations(
  input: SelectionScoringInput,
  aggregate: CandidateAggregate,
): string[] {
  const constraints = input.scenario.constraints;
  const reasons: string[] = [];
  if (
    constraints.min_quality !== undefined &&
    (aggregate.quality === null || aggregate.quality < constraints.min_quality)
  ) {
    reasons.push(`quality ${formatMetric(aggregate.quality)} is below min_quality ${constraints.min_quality}`);
  }
  if (
    constraints.min_pass_rate !== undefined &&
    (aggregate.pass_rate === null || aggregate.pass_rate < constraints.min_pass_rate)
  ) {
    reasons.push(`pass rate ${formatMetric(aggregate.pass_rate)} is below min_pass_rate ${constraints.min_pass_rate}`);
  }
  if (
    constraints.min_success_rate !== undefined &&
    (aggregate.success_rate === null || aggregate.success_rate < constraints.min_success_rate)
  ) {
    reasons.push(
      `success rate ${formatMetric(aggregate.success_rate)} is below min_success_rate ${constraints.min_success_rate}`,
    );
  }
  for (const task of input.scenario.tasks) {
    if (!task.critical) continue;
    const taskResult = aggregate.taskResults.find((result) => result.task_id === task.id);
    const passRate = taskResult?.pass_rate ?? 0;
    if (passRate < constraints.critical_pass_rate) {
      reasons.push(
        `critical task "${task.id}" pass rate ${formatMetric(passRate)} is below ${constraints.critical_pass_rate}`,
      );
    }
  }
  if (
    constraints.max_mean_latency_ms !== undefined &&
    (aggregate.mean_latency_ms === null || aggregate.mean_latency_ms > constraints.max_mean_latency_ms)
  ) {
    reasons.push(
      `mean latency ${formatMetric(aggregate.mean_latency_ms, 0)}ms exceeds max_mean_latency_ms ${constraints.max_mean_latency_ms}`,
    );
  }
  if (
    constraints.max_mean_total_tokens !== undefined &&
    (aggregate.mean_total_tokens === null || aggregate.mean_total_tokens > constraints.max_mean_total_tokens)
  ) {
    reasons.push(
      `mean tokens ${formatMetric(aggregate.mean_total_tokens, 0)} exceeds max_mean_total_tokens ${constraints.max_mean_total_tokens}`,
    );
  }
  if (constraints.max_mean_cost_usd !== undefined) {
    if (aggregate.mean_cost_usd === null) {
      reasons.push("max_mean_cost_usd cannot be verified: candidate has no pricing");
    } else if (aggregate.mean_cost_usd > constraints.max_mean_cost_usd) {
      reasons.push(
        `mean cost $${formatMetric(aggregate.mean_cost_usd, 6)} exceeds max_mean_cost_usd ${constraints.max_mean_cost_usd}`,
      );
    }
  }
  return reasons;
}

/** Lower-is-better min-max normalization; a flat range or missing value maps to neutral 1 / 0. */
function normalizeLower(value: number | null, values: readonly number[]): number {
  if (value === null) return 0;
  if (values.length === 0) return 1;
  const min = Math.min(...values);
  const max = Math.max(...values);
  if (max <= min) return 1;
  return (max - value) / (max - min);
}

function baseResult(
  candidate: SelectionCandidate,
  overrides: Partial<SelectionCandidateResult>,
): SelectionCandidateResult {
  return {
    candidate_id: candidate.id,
    name: candidate.name,
    version: candidate.version,
    vendor: candidate.vendor,
    profile: buildCandidateProfile(candidate.config),
    config: candidate.config,
    pricing: candidate.pricing ?? null,
    ran: true,
    eligible: false,
    violations: [],
    quality: null,
    pass_rate: null,
    success_rate: null,
    mean_latency_ms: null,
    p95_latency_ms: null,
    mean_input_tokens: null,
    mean_output_tokens: null,
    mean_total_tokens: null,
    mean_cost_usd: null,
    objective_scores: null,
    composite_score: null,
    rank: null,
    task_results: [],
    trials: [],
    explanation: "",
    ...overrides,
  };
}

/**
 * Scores candidates from recorded trials: applies capability pre-filter rejections,
 * computes per-candidate aggregates, enforces metric constraints, normalizes the
 * objectives across eligible candidates, ranks, and explains the recommendation.
 */
export function scoreSelection(input: SelectionScoringInput): SelectionScoringResult {
  const scenario = input.scenario;
  const constraints = scenario.constraints;
  const weights = scenario.objectives;
  const notes: string[] = [];
  const rejectedById = new Map(input.rejected.map((rejection) => [rejection.candidate_id, rejection.reasons]));

  const aggregates = new Map<string, CandidateAggregate>();
  const results: SelectionCandidateResult[] = [];
  for (const candidate of input.candidates) {
    const preReasons = rejectedById.get(candidate.id);
    if (preReasons !== undefined) {
      results.push(
        baseResult(candidate, {
          ran: false,
          eligible: false,
          violations: [...preReasons],
          explanation: `Rejected before execution: ${preReasons.join("; ")}.`,
        }),
      );
      continue;
    }
    const aggregate = aggregateCandidate(input, candidate);
    aggregates.set(candidate.id, aggregate);
    const violations = metricViolations(input, aggregate);
    results.push(
      baseResult(candidate, {
        eligible: violations.length === 0,
        violations,
        quality: aggregate.quality,
        pass_rate: aggregate.pass_rate,
        success_rate: aggregate.success_rate,
        mean_latency_ms: aggregate.mean_latency_ms,
        p95_latency_ms: aggregate.p95_latency_ms,
        mean_input_tokens: aggregate.mean_input_tokens,
        mean_output_tokens: aggregate.mean_output_tokens,
        mean_total_tokens: aggregate.mean_total_tokens,
        mean_cost_usd: aggregate.mean_cost_usd,
        task_results: aggregate.taskResults,
        trials: aggregate.trials,
      }),
    );
  }

  const eligible = results.filter((result) => result.eligible);
  const costAvailable = eligible.length > 0 && eligible.every((result) => result.mean_cost_usd !== null);
  let objectivesUsed: SelectionObjective[] = OBJECTIVE_ORDER.filter(
    (objective) => weights[objective] > 0 && (objective !== "cost" || costAvailable),
  );
  if (!costAvailable && weights.cost > 0) {
    notes.push(
      eligible.length === 0
        ? "Cost objective was not used: no eligible candidate has pricing."
        : "Cost objective was skipped: at least one eligible candidate has no pricing.",
    );
  }
  if (objectivesUsed.length === 0) {
    objectivesUsed = ["quality"];
    notes.push("All weighted objectives were unavailable; ranking falls back to quality.");
  }
  const usedWeightSum = objectivesUsed.reduce((sum, objective) => sum + weights[objective], 0);
  const normalizedWeights: SelectionWeights = {
    quality: 0,
    cost: 0,
    latency: 0,
    reliability: 0,
  };
  for (const objective of objectivesUsed) {
    normalizedWeights[objective] = weights[objective] / usedWeightSum;
  }
  const weightsUsed: SelectionWeights = {
    quality: round6(normalizedWeights.quality),
    cost: round6(normalizedWeights.cost),
    latency: round6(normalizedWeights.latency),
    reliability: round6(normalizedWeights.reliability),
  };

  if (scenario.repetitions < 3 && eligible.length > 0) {
    notes.push(
      `Small sample: ${scenario.repetitions} repetition(s) per task; latency and reliability differences are indicative only.`,
    );
  }
  if (eligible.length === 1) {
    notes.push("Only one eligible candidate; relative latency/cost normalization is neutral.");
  }

  const latencyValues = eligible
    .map((result) => result.mean_latency_ms)
    .filter((value): value is number => value !== null);
  const costValues = eligible
    .map((result) => result.mean_cost_usd)
    .filter((value): value is number => value !== null);

  for (const result of eligible) {
    const components: Record<SelectionObjective, number> = {
      quality: result.quality ?? 0,
      cost: normalizeLower(result.mean_cost_usd, costValues),
      latency: normalizeLower(result.mean_latency_ms, latencyValues),
      reliability: result.success_rate ?? 0,
    };
    const objectiveScores: SelectionCandidateResult["objective_scores"] = {
      quality: null,
      cost: null,
      latency: null,
      reliability: null,
    };
    let composite = 0;
    for (const objective of objectivesUsed) {
      objectiveScores[objective] = round4(components[objective]);
      composite += normalizedWeights[objective] * components[objective];
    }
    result.objective_scores = objectiveScores;
    result.composite_score = round4(composite);
  }

  const ranked = [...eligible].sort((a, b) => {
    const scoreDiff = (b.composite_score ?? 0) - (a.composite_score ?? 0);
    if (scoreDiff !== 0) return scoreDiff;
    const latencyA = a.mean_latency_ms ?? Number.POSITIVE_INFINITY;
    const latencyB = b.mean_latency_ms ?? Number.POSITIVE_INFINITY;
    if (latencyA !== latencyB) return latencyA - latencyB;
    const costA = a.mean_cost_usd ?? Number.POSITIVE_INFINITY;
    const costB = b.mean_cost_usd ?? Number.POSITIVE_INFINITY;
    if (costA !== costB) return costA - costB;
    return a.candidate_id < b.candidate_id ? -1 : a.candidate_id > b.candidate_id ? 1 : 0;
  });
  ranked.forEach((result, index) => {
    result.rank = index + 1;
  });

  const recommended = ranked[0]?.candidate_id ?? null;
  const runnerUp = ranked[1]?.candidate_id ?? null;

  for (const result of results) {
    if (!result.ran) continue;
    if (!result.eligible) {
      result.explanation = `Not eligible: ${result.violations.join("; ")}. Composite score not computed.`;
      continue;
    }
    const scores = result.objective_scores;
    const componentText = OBJECTIVE_ORDER.map(
      (objective) => `${objective}=${formatMetric(scores?.[objective] ?? null)}`,
    ).join(", ");
    result.explanation =
      `Rank ${result.rank ?? 0} of ${eligible.length} eligible candidate(s). ` +
      `Composite ${formatMetric(result.composite_score)} (${componentText}). ` +
      `Weighted quality ${formatMetric(result.quality)} over ${result.trials.length} trial(s); ` +
      `mean latency ${formatMetric(result.mean_latency_ms, 0)} ms; ` +
      `mean tokens ${formatMetric(result.mean_total_tokens, 0)}; ` +
      `mean cost $${formatMetric(result.mean_cost_usd, 6)}.`;
  }

  const trialsRecorded = results.reduce((sum, result) => sum + result.trials.length, 0);
  let summary: string;
  if (recommended === null) {
    const rejectedBefore = results.filter((result) => !result.ran).length;
    const evaluated = results.length - rejectedBefore;
    summary =
      `No candidate is eligible: ${rejectedBefore} candidate(s) rejected before execution and ` +
      `${evaluated} evaluated candidate(s) violated a hard constraint.`;
  } else {
    const best = results.find((result) => result.candidate_id === recommended);
    summary =
      `Recommended "${recommended}" with composite ${formatMetric(best?.composite_score ?? null)} ` +
      `out of ${eligible.length} eligible candidate(s); ${trialsRecorded} trial(s) across ` +
      `${scenario.tasks.length} task(s).`;
  }

  return {
    candidates: results,
    objectives_used: objectivesUsed,
    weights_used: weightsUsed,
    recommended_candidate_id: recommended,
    runner_up_candidate_id: runnerUp,
    summary,
    notes,
  };
}

/** The injected SelectionScorer implementation (pure; safe to share across runs). */
export const selectionScorer: SelectionScorer = {
  filterCandidates: filterSelectionCandidates,
  score: scoreSelection,
};
