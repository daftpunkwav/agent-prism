/**
 * @file selection-service
 * @description Business-fit selection use case: resolve a scenario, execute every
 *              eligible candidate through the arena, judge answers, and publish a
 *              deterministic ranked selection report.
 *
 * Responsibilities:
 * - Resolve inline/built-in scenarios and template references before streaming
 * - Pre-filter candidates through the injected SelectionScorer
 * - Run task x repetition trials with whole-candidate pipelines and collect evidence
 * - Judge answers through the AnswerJudge port and hand trials to the scorer
 * - Emit progress + one final SelectionReport over the SSE stream contract
 *
 * Constraints:
 * - Application layer: no imports of evaluation/harness/provider implementations;
 *   scoring and judging arrive through the injected ports.
 * - A cancelled selection yields no report (parallel to MatrixService abort rules).
 */

import {
  ComparisonReportSchema,
  DEFAULT_SELECTION_WEIGHTS,
  SELECTION_ALGORITHM_VERSION,
  SELECTION_MAX_EXECUTIONS,
  SelectionConstraintsSchema,
  SelectionScenarioInputSchema,
  extractAnswerFromEvents,
  sanitizeErrorMessage,
  type AnswerJudge,
  type ArenaEvent,
  type ArenaRunRequest,
  type IdGenerator,
  type JudgeResult,
  type JudgeSpec,
  type SelectionCandidate,
  type SelectionRunRequest,
  type SelectionScenario,
  type SelectionScenarioInput,
  type SelectionScorer,
  type SelectionStreamEvent,
  type SelectionTask,
  type SelectionTrial,
} from "@agentprism/contracts";
import {
  getBusinessScenario,
  getTemplate,
  listBusinessScenarios,
} from "@agentprism/arena-dimensions";
import { AppError, firstIssueMessage } from "./errors.js";
import type { ArenaService } from "./arena-service.js";

export interface SelectionServiceDeps {
  arena: ArenaService;
  scorer: SelectionScorer;
  answerJudge: AnswerJudge;
  now: () => number;
  idGenerator: IdGenerator;
}

/** A validated selection request ready to execute. */
export interface PreparedSelection {
  scenario: SelectionScenario;
  candidates: SelectionCandidate[];
}

/** Column evidence collected from one arena run. */
interface TrialRunOutcome {
  answers: Record<string, string>;
  metrics: Map<string, ArenaRunRequestMetricsLike>;
  trajectories: Map<string, number>;
  errors: Map<string, string>;
  runId: string;
  workspaces: Map<string, string>;
}

type ArenaRunRequestMetricsLike = NonNullable<
  Extract<ArenaEvent, { type: "complete" }>["metrics"]
>;

function abortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

/** One failed trial placeholder: a column that could not run never scores. */
function failedTrial(candidate: SelectionCandidate, task: SelectionTask, trial: number, error: string): SelectionTrial {
  return {
    candidate_id: candidate.id,
    task_id: task.id,
    trial,
    run_id: "",
    workspace: "",
    success: false,
    passed: false,
    quality: 0,
    duration_ms: 0,
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    trajectory_overall: null,
    judge_type: task.judge.type,
    judge_reason: "",
    error: error.slice(0, 500),
  };
}

/** Business-fit selection use case. */
export class SelectionService {
  private readonly deps: SelectionServiceDeps;

  constructor(deps: SelectionServiceDeps) {
    this.deps = deps;
  }

  /** Built-in business scenarios, resolved (templates expanded, defaults materialized). */
  listScenarios(): SelectionScenario[] {
    const scenarios: SelectionScenario[] = [];
    for (const input of listBusinessScenarios()) {
      try {
        scenarios.push(this.resolveScenario(input, false));
      } catch (error) {
        console.warn(
          `[selection] Built-in scenario "${input.id ?? input.name}" skipped: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return scenarios;
  }

  /**
   * Validates and resolves a selection request before its stream opens:
   * inline vs built-in scenario, template references, judge availability, and
   * the execution ceiling. Unknown/invalid input becomes a 422 AppError.
   */
  prepare(request: SelectionRunRequest): PreparedSelection {
    let input: SelectionScenarioInput;
    if (request.scenario !== undefined) {
      const parsed = SelectionScenarioInputSchema.safeParse(request.scenario);
      if (!parsed.success) throw AppError.unprocessable(firstIssueMessage(parsed.error));
      input = parsed.data;
    } else {
      const scenarioId = request.scenario_id ?? "";
      const builtIn = getBusinessScenario(scenarioId);
      if (builtIn === undefined) {
        throw AppError.unprocessable(`Unknown selection scenario "${scenarioId}"`);
      }
      input = builtIn;
    }
    const scenario = this.resolveScenario(input, true);
    const executions = scenario.tasks.length * scenario.repetitions * request.candidates.length;
    if (executions > SELECTION_MAX_EXECUTIONS) {
      throw AppError.unprocessable(
        `Selection executes ${executions} runs, above the limit of ${SELECTION_MAX_EXECUTIONS}`,
      );
    }
    return { scenario, candidates: request.candidates };
  }

  /** Resolves template references and materializes defaults; optionally checks judge availability. */
  private resolveScenario(input: SelectionScenarioInput, requireJudgeAdapter: boolean): SelectionScenario {
    const tasks = input.tasks.map((task) => {
      let question: string;
      let judge: JudgeSpec;
      let name: string;
      if (task.template_id !== undefined) {
        const template = getTemplate(task.template_id);
        if (template === undefined) {
          throw AppError.unprocessable(
            `Unknown template "${task.template_id}" referenced by task "${task.id}"`,
          );
        }
        name = task.name ?? template.name;
        question = template.question;
        judge = template.judge;
      } else {
        name = task.name ?? task.id;
        question = task.question ?? "";
        judge = task.judge as JudgeSpec;
      }
      if (judge.type === "none") {
        throw AppError.unprocessable(
          `Task "${task.id}" has no automatic judge (type "none"); a scored selection needs a judge`,
        );
      }
      if (requireJudgeAdapter && judge.type === "llm" && this.deps.answerJudge.judgeAnswersAsync === undefined) {
        throw AppError.unprocessable(
          `Task "${task.id}" uses the LLM judge, but no judge adapter is wired at the composition root`,
        );
      }
      return {
        id: task.id,
        name,
        template_id: task.template_id ?? null,
        question,
        judge,
        weight: task.weight,
        critical: task.critical,
      };
    });
    return {
      id: input.id ?? "",
      name: input.name,
      description: input.description,
      tasks,
      constraints: input.constraints ?? SelectionConstraintsSchema.parse({}),
      objectives: input.objectives ?? DEFAULT_SELECTION_WEIGHTS,
      repetitions: input.repetitions,
    };
  }

  /**
   * Executes the selection and streams progress + one final report. A cancelled
   * selection throws AbortError and yields no report; per-trial failures are
   * recorded as failed trials and never score as passes.
   */
  async *runSelection(
    request: SelectionRunRequest,
    options: { signal?: AbortSignal } = {},
  ): AsyncGenerator<SelectionStreamEvent> {
    const prepared = this.prepare(request);
    const { scenario, candidates } = prepared;
    const startedAt = this.deps.now();
    const filtered = this.deps.scorer.filterCandidates(candidates, scenario.constraints);
    const eligible = filtered.eligible;
    const trials: SelectionTrial[] = [];

    if (eligible.length > 0) {
      for (const task of scenario.tasks) {
        for (let repetition = 1; repetition <= scenario.repetitions; repetition += 1) {
          if (options.signal?.aborted) throw abortError();
          yield { type: "selection_progress", task_id: task.id, trial: repetition, status: "started", error: "" };
          let outcome: TrialRunOutcome | null = null;
          try {
            outcome = await this.runTrial(task, eligible, options.signal);
          } catch (error) {
            if (options.signal?.aborted) throw error;
            const message = sanitizeErrorMessage(error).slice(0, 300);
            yield { type: "selection_progress", task_id: task.id, trial: repetition, status: "failed", error: message };
            for (const candidate of eligible) {
              trials.push(failedTrial(candidate, task, repetition, message));
            }
            continue;
          }
          if (options.signal?.aborted) throw abortError();
          try {
            const answers: Record<string, string> = {};
            for (const candidate of eligible) {
              answers[candidate.id] = outcome.answers[candidate.id] ?? "";
            }
            const verdicts = await this.judgeTask(task, answers);
            for (const candidate of eligible) {
              const metrics = outcome.metrics.get(candidate.id) ?? null;
              const success = metrics?.success === true;
              const verdict: JudgeResult =
                verdicts[candidate.id] ?? { passed: false, reason: "Judge produced no verdict", details: [] };
              const passed = success && verdict.passed;
              trials.push({
                candidate_id: candidate.id,
                task_id: task.id,
                trial: repetition,
                run_id: outcome.runId,
                workspace: outcome.workspaces.get(candidate.id) ?? "",
                success,
                passed,
                quality: success ? (verdict.score ?? (verdict.passed ? 1 : 0)) : 0,
                duration_ms: Math.max(0, metrics?.duration_ms ?? 0),
                input_tokens: Math.max(0, metrics?.input_tokens ?? 0),
                output_tokens: Math.max(0, metrics?.output_tokens ?? 0),
                total_tokens: Math.max(0, metrics?.total_tokens ?? 0),
                trajectory_overall: outcome.trajectories.get(candidate.id) ?? null,
                judge_type: task.judge.type,
                judge_reason: verdict.reason.slice(0, 500),
                error: (outcome.errors.get(candidate.id) ?? "").slice(0, 500),
              });
            }
            yield { type: "selection_progress", task_id: task.id, trial: repetition, status: "scored", error: "" };
          } catch (error) {
            if (options.signal?.aborted) throw error;
            const message = sanitizeErrorMessage(error).slice(0, 300);
            yield { type: "selection_progress", task_id: task.id, trial: repetition, status: "failed", error: message };
            for (const candidate of eligible) {
              trials.push(failedTrial(candidate, task, repetition, message));
            }
          }
        }
      }
    }
    if (options.signal?.aborted) throw abortError();

    const scoring = this.deps.scorer.score({
      scenario,
      candidates,
      rejected: filtered.rejected,
      trials,
    });
    yield {
      type: "selection_report",
      report: {
        ...scoring,
        id: this.deps.idGenerator.next(),
        algorithm_version: SELECTION_ALGORITHM_VERSION,
        started_at: startedAt,
        finished_at: this.deps.now(),
        scenario,
      },
    };
  }

  /** Runs one task across all eligible candidates as one arena run (one column per candidate). */
  private async runTrial(
    task: SelectionTask,
    eligible: readonly SelectionCandidate[],
    signal: AbortSignal | undefined,
  ): Promise<TrialRunOutcome> {
    const request: ArenaRunRequest = {
      question: task.question,
      dimension: "framework",
      selections: [],
      messages: [],
      interactive: false,
      narrative: false,
      candidates: eligible.map((candidate) => ({
        id: candidate.id,
        name: candidate.name,
        description: candidate.description,
        config: candidate.config,
      })),
    };
    const byPipeline = new Map<string, ArenaEvent[]>();
    const metrics = new Map<string, ArenaRunRequestMetricsLike>();
    const errors = new Map<string, string>();
    const workspaces = new Map<string, string>();
    const trajectories = new Map<string, number>();
    let runId = "";
    for await (const event of this.deps.arena.run(request, { signal })) {
      if (runId === "" && event.runId !== "") runId = event.runId;
      if (event.pipeline !== "" && event.pipeline !== "system") {
        const list = byPipeline.get(event.pipeline) ?? [];
        list.push(event);
        byPipeline.set(event.pipeline, list);
        if (event.workspace !== "") workspaces.set(event.pipeline, event.workspace);
        if (event.type === "complete" && event.metrics !== null) {
          metrics.set(event.pipeline, event.metrics);
        }
        if (event.type === "error" && event.message !== "") {
          errors.set(event.pipeline, `${errors.get(event.pipeline) ?? ""}${errors.get(event.pipeline) ? " | " : ""}${event.message}`.slice(0, 500));
        }
      }
      if (event.type === "report" && event.content !== "") {
        try {
          const parsed = ComparisonReportSchema.safeParse(JSON.parse(event.content));
          if (parsed.success) {
            for (const [label, trajectory] of Object.entries(parsed.data.trajectories ?? {})) {
              if (!trajectories.has(label)) trajectories.set(label, trajectory.overall);
            }
          }
        } catch {
          // A malformed report event only loses the optional trajectory signal.
        }
      }
    }
    const answers: Record<string, string> = {};
    for (const [label, events] of byPipeline) {
      answers[label] = extractAnswerFromEvents(events);
    }
    return { answers, metrics, trajectories, errors, runId, workspaces };
  }

  /** Judges one task's answers; LLM rules require the injected async adapter. */
  private async judgeTask(
    task: SelectionTask,
    answers: Record<string, string>,
  ): Promise<Record<string, JudgeResult>> {
    if (task.judge.type === "llm") {
      const asyncJudge = this.deps.answerJudge.judgeAnswersAsync;
      if (asyncJudge === undefined) {
        throw new Error(`No judge adapter is wired for LLM task "${task.id}"`);
      }
      return asyncJudge(answers, task.judge, { question: task.question });
    }
    return this.deps.answerJudge.judgeAnswers(answers, task.judge);
  }
}
