/**
 * @file selection service tests
 * @description Locks selection orchestration: scenario preparation, template/judge
 *              validation, per-task trial execution, judging, failure isolation, abort,
 *              and streamed progress/report items.
 */

import { describe, expect, it, vi } from "vitest";
import {
  ConfigurationError,
  SelectionRunRequestSchema,
  type AnswerJudge,
  type ArenaEvent,
  type ArenaRunRequest,
  type JudgeResult,
  type PipelineMetrics,
  type SelectionRunRequest,
  type SelectionScorer,
  type SelectionScoringInput,
  type SelectionScoringResult,
  type SelectionStreamEvent,
} from "@agentprism/contracts";
import { AppError } from "../src/errors.js";
import { SelectionService } from "../src/selection-service.js";
import type { ArenaService } from "../src/arena-service.js";

function event(type: string, pipeline: string, overrides: Record<string, unknown> = {}): ArenaEvent {
  return {
    type,
    pipeline,
    workspace: `ws-${pipeline}`,
    content: "",
    tool: "",
    args: {},
    result: "",
    step: 1,
    passed: null,
    reason: "",
    metrics: null,
    message: "",
    token_stats: null,
    turn: 1,
    agentId: `agent-${pipeline}`,
    runId: "run-1",
    timestamp: 1,
    ...overrides,
  } as unknown as ArenaEvent;
}

function metrics(success = true, overrides: Partial<PipelineMetrics> = {}): PipelineMetrics {
  return {
    success,
    duration_ms: 100,
    input_tokens: 10,
    output_tokens: 5,
    total_tokens: 15,
    tool_calls: 0,
    steps: 1,
    context_window: 1000,
    max_input_tokens: 900,
    max_output_tokens: 100,
    context_usage_pct: 0,
    input_usage_pct: 0,
    ...overrides,
  };
}

const REPORT_EVENT = event("report", "system", {
  content: JSON.stringify({
    dimension: "framework",
    question: "q",
    hard_metrics: { rows: [] },
    columns: {},
    narrative: "",
    trajectories: {
      a: { overall: 0.8, passed: true, dimensions: {}, summary: "" },
      b: { overall: 0.4, passed: false, dimensions: {}, summary: "" },
    },
  }),
});

function defaultEvents(request: ArenaRunRequest): ArenaEvent[] {
  const events: ArenaEvent[] = [];
  for (const candidate of request.candidates ?? []) {
    events.push(
      event("thought", candidate.id, {
        content: candidate.id === "b" ? "FAIL answer for b" : "PASS answer for a",
      }),
    );
    events.push(event("complete", candidate.id, { metrics: metrics(true) }));
  }
  events.push(REPORT_EVENT);
  return events;
}

function scriptedArena(script?: (request: ArenaRunRequest) => ArenaEvent[]): ArenaService {
  return {
    run: vi.fn(async function* (request: ArenaRunRequest) {
      for (const item of (script ?? defaultEvents)(request)) yield item;
    }),
  } as unknown as ArenaService;
}

function fakeJudge(overrides: Partial<AnswerJudge> = {}): AnswerJudge {
  return {
    judgeAnswers: (answers: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(answers).map(([label, text]) => [
          label,
          {
            passed: text.includes("PASS"),
            reason: text.includes("PASS") ? "passed" : "failed",
            details: [],
          } satisfies JudgeResult,
        ]),
      ),
    judgeAnswersAsync: async (answers: Record<string, string>) =>
      Object.fromEntries(
        Object.entries(answers).map(([label, text]) => [
          label,
          {
            passed: text.includes("PASS"),
            reason: "llm",
            details: [],
            score: text.includes("PASS") ? 0.75 : 0.25,
          } satisfies JudgeResult,
        ]),
      ),
    ...overrides,
  };
}

const EMPTY_SCORE: SelectionScoringResult = {
  candidates: [],
  objectives_used: ["quality"],
  weights_used: { quality: 1, cost: 0, latency: 0, reliability: 0 },
  recommended_candidate_id: null,
  runner_up_candidate_id: null,
  summary: "scorer summary",
  notes: ["scorer note"],
};

function fakeScorer(filter?: SelectionScorer["filterCandidates"]): {
  scorer: SelectionScorer;
  scoreInputs: SelectionScoringInput[];
} {
  const scoreInputs: SelectionScoringInput[] = [];
  const scorer: SelectionScorer = {
    filterCandidates:
      filter ??
      ((candidates) => ({ eligible: [...candidates], rejected: [] })),
    score: (input) => {
      scoreInputs.push(input);
      return EMPTY_SCORE;
    },
  };
  return { scorer, scoreInputs };
}

function makeService(options: {
  arena?: ArenaService;
  judge?: AnswerJudge;
  scorer?: SelectionScorer;
} = {}): SelectionService {
  return new SelectionService({
    arena: options.arena ?? scriptedArena(),
    scorer: options.scorer ?? fakeScorer().scorer,
    answerJudge: options.judge ?? fakeJudge(),
    now: () => 1000,
    idGenerator: { next: () => "sel-1" },
  });
}

function keywordTask(id: string) {
  return { id, question: `q-${id}`, judge: { type: "keyword", any_of: ["PASS"] } };
}

function runRequest(input: {
  tasks?: unknown[];
  candidates?: unknown[];
  repetitions?: number;
  scenarioId?: string;
} = {}): SelectionRunRequest {
  const candidates = input.candidates ?? [
    { id: "a", config: { framework: "native" } },
    { id: "b", config: { framework: "native" } },
  ];
  return SelectionRunRequestSchema.parse(
    input.scenarioId === undefined
      ? {
          scenario: {
            name: "Test scenario",
            tasks: input.tasks ?? [keywordTask("t1")],
            ...(input.repetitions === undefined ? {} : { repetitions: input.repetitions }),
          },
          candidates,
        }
      : { scenario_id: input.scenarioId, candidates },
  );
}

async function collect(generator: AsyncGenerator<SelectionStreamEvent>): Promise<SelectionStreamEvent[]> {
  const items: SelectionStreamEvent[] = [];
  for await (const item of generator) items.push(item);
  return items;
}

const CANDIDATE_A = { id: "a", config: { framework: "native" } };
const CANDIDATE_B = { id: "b", config: { framework: "native" } };

describe("SelectionService.prepare", () => {
  it("resolves an inline scenario with defaults and tasks", () => {
    const service = makeService();
    const prepared = service.prepare(runRequest({ tasks: [keywordTask("t1"), keywordTask("t2")] }));
    expect(prepared.scenario.name).toBe("Test scenario");
    expect(prepared.scenario.description).toBe("");
    expect(prepared.scenario.repetitions).toBe(1);
    expect(prepared.scenario.constraints).toEqual({
      require_sandbox: false,
      allow_mcp: true,
      allow_memory: true,
      critical_pass_rate: 1,
    });
    expect(prepared.scenario.objectives).toEqual({ quality: 0.5, cost: 0.15, latency: 0.15, reliability: 0.2 });
    expect(prepared.scenario.tasks[0]).toEqual({
      id: "t1",
      name: "t1",
      template_id: null,
      question: "q-t1",
      judge: expect.objectContaining({ type: "keyword", min_hits: 1 }),
      weight: 1,
      critical: false,
    });
    expect(prepared.candidates.map((entry) => entry.id)).toEqual(["a", "b"]);
    expect(prepared.candidates[0]?.config.framework).toBe("native");
  });

  it("resolves a built-in scenario_id", () => {
    const service = makeService();
    const prepared = service.prepare(runRequest({ scenarioId: "support_reply" }));
    expect(prepared.scenario.id).toBe("support_reply");
    expect(prepared.scenario.tasks.length).toBeGreaterThanOrEqual(3);
    expect(prepared.scenario.tasks.every((task) => task.question.length > 0)).toBe(true);
  });

  it("materializes template references", () => {
    const service = makeService();
    const prepared = service.prepare(runRequest({ tasks: [{ id: "x", template_id: "json_profile" }] }));
    const task = prepared.scenario.tasks[0];
    expect(task?.template_id).toBe("json_profile");
    expect(task?.question).toContain("JSON object");
    expect(task?.name).toBe("JSON structured output");
    expect(task?.judge.type).toBe("json");
  });

  it("rejects an unknown template, an unknown scenario, and a none judge with 422", () => {
    const service = makeService();
    const unknownTemplate = () => service.prepare(runRequest({ tasks: [{ id: "x", template_id: "nope" }] }));
    expect(unknownTemplate).toThrow(AppError);
    try {
      unknownTemplate();
    } catch (error) {
      expect((error as AppError).status).toBe(422);
      expect((error as AppError).message).toContain('Unknown template "nope"');
    }
    try {
      service.prepare(runRequest({ scenarioId: "does_not_exist" }));
      throw new Error("expected prepare to throw");
    } catch (error) {
      expect((error as AppError).status).toBe(422);
      expect((error as AppError).message).toContain('Unknown selection scenario "does_not_exist"');
    }
    try {
      service.prepare(
        runRequest({ tasks: [{ id: "x", question: "q", judge: { type: "none" } }] }),
      );
      throw new Error("expected prepare to throw");
    } catch (error) {
      expect((error as AppError).status).toBe(422);
      expect((error as AppError).message).toContain('no automatic judge');
    }
  });

  it("rejects an LLM task when no judge adapter is wired", () => {
    const service = makeService({ judge: fakeJudge({ judgeAnswersAsync: undefined }) });
    const request = runRequest({
      tasks: [{ id: "x", question: "q", judge: { type: "llm", rubric: "quality", passing_score: 0.5 } }],
    });
    try {
      service.prepare(request);
      throw new Error("expected prepare to throw");
    } catch (error) {
      expect((error as AppError).status).toBe(422);
      expect((error as AppError).message).toContain("LLM judge");
    }
  });

  it("rejects an inline scenario above the execution ceiling supplied through scenario fields", () => {
    // The schema already rejects this on the route; prepare re-checks template-resolved
    // counts and stays consistent for direct callers.
    const tasks = Array.from({ length: 16 }, (_, index) => keywordTask(`t${index}`));
    expect(() => SelectionRunRequestSchema.parse({
      scenario: { name: "s", tasks, repetitions: 5 },
      candidates: [CANDIDATE_A, CANDIDATE_B],
    })).toThrow();
    const service = makeService();
    const rawRequest = {
      scenario: { name: "s", tasks, repetitions: 5 },
      candidates: [CANDIDATE_A, CANDIDATE_B],
    } as unknown as SelectionRunRequest;
    try {
      service.prepare(rawRequest);
      throw new Error("expected prepare to throw");
    } catch (error) {
      expect((error as AppError).status).toBe(422);
      expect((error as AppError).message).toContain("above the limit of 128");
    }
  });
});

describe("SelectionService.listScenarios", () => {
  it("lists resolved preset scenarios and returns clones", () => {
    const service = makeService({ judge: fakeJudge({ judgeAnswersAsync: undefined }) });
    const scenarios = service.listScenarios();
    expect(scenarios.map((entry) => entry.id)).toEqual([
      "support_reply",
      "invoice_extraction",
      "policy_research",
      "sales_analysis",
    ]);
    expect(scenarios.every((entry) => entry.tasks.length > 0)).toBe(true);
    expect(scenarios.every((entry) => entry.tasks.every((task) => task.judge.type !== "none"))).toBe(true);
    expect(scenarios[0]?.description).toContain("Billing-dispute");
    const invoice = scenarios.find((entry) => entry.id === "invoice_extraction");
    expect(invoice?.constraints.min_quality).toBe(0.4);

    scenarios[0]!.name = "mutated";
    expect(service.listScenarios()[0]?.name).toBe("Customer support reply");
  });
});

describe("SelectionService.runSelection", () => {
  it("executes every task x repetition, judges, and emits progress plus a report", async () => {
    const arena = scriptedArena();
    const { scorer, scoreInputs } = fakeScorer();
    const service = makeService({ arena, scorer });
    const request = runRequest({
      tasks: [keywordTask("t1"), keywordTask("t2")],
      repetitions: 2,
      candidates: [CANDIDATE_A, CANDIDATE_B],
    });
    const items = await collect(service.runSelection(request));

    const progress = items.filter((item) => item.type === "selection_progress");
    const reports = items.filter((item) => item.type === "selection_report");
    expect(progress).toHaveLength(8);
    expect(progress.filter((item) => item.status === "started")).toHaveLength(4);
    expect(progress.filter((item) => item.status === "scored")).toHaveLength(4);
    expect(
      progress
        .filter((item) => item.status === "started")
        .map((item) => `${item.task_id}#${item.trial}`),
    ).toEqual(["t1#1", "t1#2", "t2#1", "t2#2"]);
    expect(reports).toHaveLength(1);
    const report = reports[0];
    if (report?.type !== "selection_report") throw new Error("report missing");
    expect(report.report.id).toBe("sel-1");
    expect(report.report.algorithm_version).toBe("selection-v1");
    expect(report.report.started_at).toBe(1000);
    expect(report.report.finished_at).toBe(1000);
    expect(report.report.scenario.name).toBe("Test scenario");
    expect(report.report.scenario.tasks).toHaveLength(2);
    expect(report.report.summary).toBe("scorer summary");
    expect(report.report.notes).toEqual(["scorer note"]);

    expect(arena.run).toHaveBeenCalledTimes(4);
    const firstRequest = (arena.run as unknown as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as ArenaRunRequest;
    expect(firstRequest.narrative).toBe(false);
    expect(firstRequest.interactive).toBe(false);
    expect(firstRequest.messages).toEqual([]);
    expect(firstRequest.question).toBe("q-t1");
    expect(firstRequest.candidates?.map((entry) => entry.id)).toEqual(["a", "b"]);

    expect(scoreInputs).toHaveLength(1);
    const scored = scoreInputs[0] as SelectionScoringInput;
    expect(scored.trials).toHaveLength(8);
    expect(scored.rejected).toEqual([]);
    expect(scored.scenario.tasks).toHaveLength(2);
    const aTask1 = scored.trials.find((entry) => entry.candidate_id === "a" && entry.task_id === "t1");
    const bTask1 = scored.trials.find((entry) => entry.candidate_id === "b" && entry.task_id === "t1");
    expect(aTask1).toMatchObject({
      trial: 1,
      run_id: "run-1",
      workspace: "ws-a",
      success: true,
      passed: true,
      quality: 1,
      duration_ms: 100,
      input_tokens: 10,
      output_tokens: 5,
      total_tokens: 15,
      trajectory_overall: 0.8,
      judge_type: "keyword",
      judge_reason: "passed",
      error: "",
    });
    expect(bTask1).toMatchObject({
      success: true,
      passed: false,
      quality: 0,
      trajectory_overall: 0.4,
      judge_reason: "failed",
    });
  });

  it("never counts a failed column as a pass even when its text passes the judge", async () => {
    const arena = scriptedArena((request) => {
      const events: ArenaEvent[] = [];
      for (const candidate of request.candidates ?? []) {
        events.push(event("thought", candidate.id, { content: "PASS answer for everyone" }));
        if (candidate.id === "b") {
          events.push(event("error", candidate.id, { message: "broken column" }));
          events.push(event("complete", candidate.id, { metrics: metrics(false) }));
        } else {
          events.push(event("complete", candidate.id, { metrics: metrics(true) }));
        }
      }
      return events;
    });
    const { scorer, scoreInputs } = fakeScorer();
    const service = makeService({ arena, scorer });
    await collect(service.runSelection(runRequest({ candidates: [CANDIDATE_A, CANDIDATE_B] })));
    const trials = (scoreInputs[0] as SelectionScoringInput).trials;
    const a = trials.find((entry) => entry.candidate_id === "a");
    const b = trials.find((entry) => entry.candidate_id === "b");
    expect(a).toMatchObject({ success: true, passed: true, quality: 1, error: "" });
    expect(b).toMatchObject({ success: false, passed: false, quality: 0, error: "broken column" });
  });

  it("uses the async judge port for LLM tasks and keeps its graded score", async () => {
    const judge = fakeJudge();
    const service = makeService({ judge });
    const request = runRequest({
      tasks: [{ id: "llm", question: "q", judge: { type: "llm", rubric: "quality", passing_score: 0.6 } }],
      candidates: [CANDIDATE_A, CANDIDATE_B],
    });
    const { scorer, scoreInputs } = fakeScorer();
    const instrumented = makeService({ judge, scorer });
    await collect(instrumented.runSelection(request));
    const trials = (scoreInputs[0] as SelectionScoringInput).trials;
    const a = trials.find((entry) => entry.candidate_id === "a");
    const b = trials.find((entry) => entry.candidate_id === "b");
    expect(a).toMatchObject({ judge_type: "llm", passed: true, quality: 0.75 });
    expect(b).toMatchObject({ judge_type: "llm", passed: false, quality: 0.25 });
    expect(service).toBeDefined();
  });

  it("records failed trials and continues when a trial run throws", async () => {
    const arena = {
      run: vi.fn(async function* () {
        throw new ConfigurationError("arena exploded");
      }),
    } as unknown as ArenaService;
    const { scorer, scoreInputs } = fakeScorer();
    const service = makeService({ arena, scorer });
    const items = await collect(
      service.runSelection(runRequest({ tasks: [keywordTask("t1"), keywordTask("t2")] })),
    );
    expect(arena.run).toHaveBeenCalledTimes(2);
    const failed = items.filter((item) => item.type === "selection_progress" && item.status === "failed");
    expect(failed).toHaveLength(2);
    expect(failed.every((item) => item.type === "selection_progress" && item.error.includes("arena exploded"))).toBe(true);
    expect(items[items.length - 1]?.type).toBe("selection_report");
    const trials = (scoreInputs[0] as SelectionScoringInput).trials;
    expect(trials).toHaveLength(4);
    expect(trials.every((entry) => entry.success === false && entry.passed === false && entry.quality === 0)).toBe(true);
    expect(trials[0]?.error).toContain("arena exploded");
  });

  it("records failed trials when the judge throws and still emits the report", async () => {
    const judge = fakeJudge({
      judgeAnswers: () => {
        throw new ConfigurationError("judge down");
      },
    });
    const { scorer, scoreInputs } = fakeScorer();
    const service = makeService({ judge, scorer });
    const items = await collect(service.runSelection(runRequest()));
    const failed = items.filter((item) => item.type === "selection_progress" && item.status === "failed");
    expect(failed).toHaveLength(1);
    const trials = (scoreInputs[0] as SelectionScoringInput).trials;
    expect(trials).toHaveLength(2);
    expect(trials.every((entry) => entry.success === false && entry.error.includes("judge down"))).toBe(true);
    expect(items[items.length - 1]?.type).toBe("selection_report");
  });

  it("skips execution for pre-rejected candidates and reports them through the scorer input", async () => {
    const arena = scriptedArena();
    const { scorer, scoreInputs } = fakeScorer((candidates) => ({
      eligible: [],
      rejected: candidates.map((candidate) => ({ candidate_id: candidate.id, reasons: ["blocked by policy"] })),
    }));
    const service = makeService({ arena, scorer });
    const items = await collect(service.runSelection(runRequest()));
    expect(arena.run).not.toHaveBeenCalled();
    expect(items).toHaveLength(1);
    expect(items[0]?.type).toBe("selection_report");
    const scored = scoreInputs[0] as SelectionScoringInput;
    expect(scored.rejected).toHaveLength(2);
    expect(scored.rejected[0]).toEqual({ candidate_id: "a", reasons: ["blocked by policy"] });
    expect(scored.trials).toEqual([]);
  });

  it("throws AbortError before any run when already cancelled and yields no report", async () => {
    const arena = scriptedArena();
    const { scorer, scoreInputs } = fakeScorer();
    const service = makeService({ arena, scorer });
    const controller = new AbortController();
    controller.abort();
    const generator = service.runSelection(runRequest(), { signal: controller.signal });
    await expect(generator.next()).rejects.toMatchObject({ name: "AbortError" });
    expect(arena.run).not.toHaveBeenCalled();
    expect(scoreInputs).toHaveLength(0);
  });

  it("stops without a report when the signal aborts during a trial", async () => {
    const controller = new AbortController();
    const arena = {
      run: vi.fn(async function* () {
        controller.abort();
      }),
    } as unknown as ArenaService;
    const { scorer, scoreInputs } = fakeScorer();
    const service = makeService({ arena, scorer });
    const generator = service.runSelection(runRequest(), { signal: controller.signal });
    const started = await generator.next();
    expect(started.value).toMatchObject({ type: "selection_progress", status: "started" });
    await expect(generator.next()).rejects.toMatchObject({ name: "AbortError" });
    expect(scoreInputs).toHaveLength(0);
  });
});
