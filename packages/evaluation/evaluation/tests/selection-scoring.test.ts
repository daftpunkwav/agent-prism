/**
 * @file selection scoring tests
 * @description Locks the deterministic business-fit scorer: capability filtering,
 *              aggregation, constraint violations, objective normalization, ranking,
 *              recommendation, and edge cases (missing pricing, no trials, no eligible).
 */

import { describe, expect, it } from "vitest";
import {
  JudgeSpecSchema,
  SelectionCandidateSchema,
  SelectionConstraintsSchema,
  SelectionScenarioSchema,
  type SelectionCandidate,
  type SelectionConstraints,
  type SelectionScenario,
  type SelectionTrial,
} from "@agentprism/contracts";
import {
  buildCandidateProfile,
  filterSelectionCandidates,
  parseLlmJudgeResponse,
  scoreSelection,
  selectionScorer,
} from "@agentprism/evaluation";

function candidate(
  id: string,
  configOverrides: Record<string, unknown> = {},
  pricing?: { input_usd_per_1m: number; output_usd_per_1m: number },
): SelectionCandidate {
  return SelectionCandidateSchema.parse({
    id,
    name: id.toUpperCase(),
    config: { framework: "native", ...configOverrides },
    ...(pricing === undefined ? {} : { pricing }),
  });
}

function scenario(overrides: Record<string, unknown> = {}): SelectionScenario {
  return SelectionScenarioSchema.parse({
    name: "Support",
    tasks: [
      {
        id: "t1",
        name: "Task 1",
        template_id: null,
        question: "q1",
        judge: { type: "keyword", any_of: ["ok"] },
        weight: 2,
        critical: false,
      },
      {
        id: "t2",
        name: "Task 2",
        template_id: null,
        question: "q2",
        judge: { type: "keyword", any_of: ["ok"] },
        weight: 1,
        critical: false,
      },
    ],
    constraints: {},
    objectives: { quality: 0.5, cost: 0.2, latency: 0.2, reliability: 0.1 },
    repetitions: 1,
    ...overrides,
  });
}

function trial(candidateId: string, taskId: string, overrides: Partial<SelectionTrial> = {}): SelectionTrial {
  return {
    candidate_id: candidateId,
    task_id: taskId,
    trial: 1,
    run_id: "run-1",
    workspace: "ws-1",
    success: true,
    passed: true,
    quality: 1,
    duration_ms: 100,
    input_tokens: 100,
    output_tokens: 50,
    total_tokens: 150,
    trajectory_overall: null,
    judge_type: "keyword",
    judge_reason: "",
    error: "",
    ...overrides,
  };
}

const PRICING = { input_usd_per_1m: 10, output_usd_per_1m: 20 };

/** Two candidates with distinct quality/latency/cost profiles. */
function coreInput() {
  const a = candidate("a", {}, PRICING);
  const b = candidate("b", {}, PRICING);
  const trials = [
    trial("a", "t1", {
      quality: 0.8,
      duration_ms: 100,
      input_tokens: 1000,
      output_tokens: 500,
      total_tokens: 1500,
    }),
    trial("a", "t2", {
      passed: false,
      quality: 0,
      duration_ms: 300,
      input_tokens: 200,
      output_tokens: 100,
      total_tokens: 300,
    }),
    trial("b", "t1", {
      passed: false,
      quality: 0,
      duration_ms: 200,
      input_tokens: 100,
      output_tokens: 50,
      total_tokens: 150,
    }),
    trial("b", "t2", {
      success: false,
      passed: false,
      quality: 0,
      duration_ms: 100,
      input_tokens: 50,
      output_tokens: 25,
      total_tokens: 75,
    }),
  ];
  return { scenario: scenario(), candidates: [a, b], rejected: [], trials };
}

describe("capability filtering", () => {
  const constraints = SelectionConstraintsSchema.parse({
    allowed_frameworks: ["native", "langgraph"],
    allowed_endpoints: ["ep-a"],
    allowed_models: ["m1"],
    require_sandbox: true,
    allow_mcp: false,
    allow_memory: false,
  });

  it("accepts a candidate satisfying every capability constraint", () => {
    const good = candidate("good", {
      framework: "native",
      endpoint_id: "ep-a",
      model_id: "m1",
      sandbox_mode: "os",
      mcp_policy: "off",
      memory: "none",
    });
    const result = filterSelectionCandidates([good], constraints);
    expect(result.eligible.map((entry) => entry.id)).toEqual(["good"]);
    expect(result.rejected).toEqual([]);
  });

  it("rejects candidates with each capability reason listed", () => {
    const bad = candidate("bad", {
      framework: "plan_execute",
      endpoint_id: "ep-b",
      model_id: "m2",
      sandbox_mode: "off",
      mcp_policy: "full",
      memory: "full",
    });
    const result = filterSelectionCandidates([bad], constraints);
    expect(result.eligible).toEqual([]);
    const reasons = result.rejected[0]?.reasons ?? [];
    expect(reasons).toEqual(
      expect.arrayContaining([
        expect.stringContaining('framework "plan_execute" is not allowed'),
        expect.stringContaining('endpoint "ep-b" is not allowed'),
        expect.stringContaining('model "m2" is not allowed'),
        expect.stringContaining('sandbox_mode must be "os"'),
        expect.stringContaining('mcp_policy must be "off"'),
        expect.stringContaining('memory must be "none"'),
      ]),
    );
  });

  it("rejects an unpinned endpoint when allowed_endpoints is set", () => {
    const unpinned = candidate("unpinned", { endpoint_id: "" });
    const result = filterSelectionCandidates([unpinned], SelectionConstraintsSchema.parse({ allowed_endpoints: ["ep-a"] }));
    expect(result.eligible).toEqual([]);
    expect(result.rejected[0]?.reasons[0]).toContain("endpoint_id is not pinned");
  });

  it("selectionScorer exposes the same port implementation", () => {
    const good = candidate("good", {
      framework: "native",
      endpoint_id: "ep-a",
      model_id: "m1",
      sandbox_mode: "os",
      mcp_policy: "off",
      memory: "none",
    });
    expect(selectionScorer.filterCandidates([good], constraints).eligible).toHaveLength(1);
  });
});

describe("candidate scoring and ranking", () => {
  it("aggregates trials and ranks by the weighted composite", () => {
    const result = scoreSelection(coreInput());
    expect(result.objectives_used).toEqual(["quality", "cost", "latency", "reliability"]);
    expect(result.weights_used).toEqual({ quality: 0.5, cost: 0.2, latency: 0.2, reliability: 0.1 });

    const a = result.candidates.find((entry) => entry.candidate_id === "a");
    const b = result.candidates.find((entry) => entry.candidate_id === "b");
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    if (a === undefined || b === undefined) throw new Error("candidates missing");

    expect(a.quality).toBeCloseTo((2 * 0.8 + 1 * 0) / 3, 10);
    expect(a.pass_rate).toBeCloseTo(2 / 3, 10);
    expect(a.success_rate).toBeCloseTo(1, 10);
    expect(a.mean_latency_ms).toBeCloseTo(200, 10);
    expect(a.p95_latency_ms).toBeCloseTo(300, 10);
    expect(a.mean_input_tokens).toBeCloseTo(600, 10);
    expect(a.mean_output_tokens).toBeCloseTo(300, 10);
    expect(a.mean_total_tokens).toBeCloseTo(900, 10);
    expect(a.mean_cost_usd).toBeCloseTo(0.012, 12);
    expect(a.objective_scores).toEqual({ quality: 0.5333, cost: 0, latency: 0, reliability: 1 });
    expect(a.composite_score).toBeCloseTo(0.3667, 4);
    expect(a.rank).toBe(2);
    expect(a.eligible).toBe(true);

    expect(b.quality).toBeCloseTo(0, 10);
    expect(b.pass_rate).toBeCloseTo(0, 10);
    expect(b.success_rate).toBeCloseTo(0.5, 10);
    expect(b.mean_latency_ms).toBeCloseTo(150, 10);
    expect(b.p95_latency_ms).toBeCloseTo(200, 10);
    expect(b.mean_total_tokens).toBeCloseTo(112.5, 10);
    expect(b.mean_cost_usd).toBeCloseTo(0.0015, 12);
    expect(b.objective_scores).toEqual({ quality: 0, cost: 1, latency: 1, reliability: 0.5 });
    expect(b.composite_score).toBeCloseTo(0.45, 4);
    expect(b.rank).toBe(1);

    expect(result.recommended_candidate_id).toBe("b");
    expect(result.runner_up_candidate_id).toBe("a");
    expect(result.summary).toContain('Recommended "b"');
    expect(b.explanation).toContain("Rank 1 of 2");
    expect(a.explanation).toContain("Rank 2 of 2");
    expect(result.notes).toEqual(
      expect.arrayContaining([expect.stringContaining("Small sample: 1 repetition(s)")]),
    );
  });

  it("is deterministic for identical input", () => {
    const input = coreInput();
    expect(JSON.stringify(scoreSelection(input))).toBe(JSON.stringify(scoreSelection(input)));
    expect(selectionScorer.score(input)).toEqual(scoreSelection(input));
  });

  it("skips the cost objective when an eligible candidate has no pricing", () => {
    const result = scoreSelection({
      scenario: scenario({ objectives: { quality: 0.5, cost: 0.2, latency: 0.2, reliability: 0.1 } }),
      candidates: [candidate("a", {}, PRICING), candidate("b")],
      rejected: [],
      trials: [
        trial("a", "t1"),
        trial("a", "t2"),
        trial("b", "t1"),
        trial("b", "t2"),
      ],
    });
    expect(result.objectives_used).toEqual(["quality", "latency", "reliability"]);
    expect(result.weights_used.quality).toBeCloseTo(0.625, 6);
    expect(result.weights_used.cost).toBe(0);
    expect(result.notes).toEqual(expect.arrayContaining([expect.stringContaining("Cost objective was skipped")]));
    const b = result.candidates.find((entry) => entry.candidate_id === "b");
    expect(b?.mean_cost_usd).toBeNull();
    expect(b?.objective_scores?.cost).toBeNull();
    expect(b?.objective_scores?.quality).not.toBeNull();
  });

  it("gives a single eligible candidate neutral cost/latency components", () => {
    const result = scoreSelection({
      scenario: scenario(),
      candidates: [candidate("only", {}, PRICING)],
      rejected: [],
      trials: [
        trial("only", "t1", { quality: 0.8, duration_ms: 100, input_tokens: 100, output_tokens: 50, total_tokens: 150 }),
        trial("only", "t2", { quality: 0.8, duration_ms: 100, input_tokens: 100, output_tokens: 50, total_tokens: 150 }),
      ],
    });
    const only = result.candidates[0];
    expect(only?.objective_scores).toEqual({ quality: 0.8, cost: 1, latency: 1, reliability: 1 });
    expect(only?.composite_score).toBeCloseTo(0.9, 4);
    expect(only?.rank).toBe(1);
    expect(result.recommended_candidate_id).toBe("only");
    expect(result.notes).toEqual(
      expect.arrayContaining([expect.stringContaining("Only one eligible candidate")]),
    );
  });

  it("returns no recommendation when all candidates are ineligible", () => {
    const result = scoreSelection({
      scenario: scenario({ constraints: { min_quality: 0.6 } }),
      candidates: [candidate("a"), candidate("b")],
      rejected: [],
      trials: [trial("a", "t1", { quality: 0.2 }), trial("a", "t2", { quality: 0.2 }), trial("b", "t1", { quality: 0.1 }), trial("b", "t2", { quality: 0.1 })],
    });
    expect(result.recommended_candidate_id).toBeNull();
    expect(result.runner_up_candidate_id).toBeNull();
    expect(result.summary).toContain("No candidate is eligible");
    for (const entry of result.candidates) {
      expect(entry.eligible).toBe(false);
      expect(entry.rank).toBeNull();
      expect(entry.composite_score).toBeNull();
      expect(entry.violations.join("; ")).toContain("min_quality");
      expect(entry.explanation).toContain("Not eligible");
    }
  });
});

describe("metric constraints", () => {
  it("rejects a candidate above the mean latency limit only", () => {
    const result = scoreSelection({
      scenario: scenario({ constraints: { max_mean_latency_ms: 160 } }),
      candidates: [candidate("a"), candidate("b")],
      rejected: [],
      trials: [
        trial("a", "t1", { duration_ms: 100 }),
        trial("a", "t2", { duration_ms: 300 }),
        trial("b", "t1", { duration_ms: 200 }),
        trial("b", "t2", { duration_ms: 100 }),
      ],
    });
    const a = result.candidates.find((entry) => entry.candidate_id === "a");
    const b = result.candidates.find((entry) => entry.candidate_id === "b");
    expect(a?.eligible).toBe(false);
    expect(a?.violations.join("; ")).toContain("max_mean_latency_ms");
    expect(a?.rank).toBeNull();
    expect(b?.eligible).toBe(true);
    expect(b?.rank).toBe(1);
    expect(result.recommended_candidate_id).toBe("b");
  });

  it("rejects a critical task whose pass rate is below the threshold", () => {
    const base = scenario();
    const tasks = base.tasks.map((task) => ({ ...task, critical: task.id === "t1" }));
    const result = scoreSelection({
      scenario: scenario({ tasks, constraints: { critical_pass_rate: 0.5 } }),
      candidates: [candidate("a")],
      rejected: [],
      trials: [trial("a", "t1", { passed: false, quality: 0 }), trial("a", "t2")],
    });
    const a = result.candidates[0];
    expect(a?.eligible).toBe(false);
    expect(a?.violations.join("; ")).toContain('critical task "t1" pass rate 0.0000 is below 0.5');
  });

  it("rejects an unverifiable max_mean_cost_usd when pricing is missing", () => {
    const result = scoreSelection({
      scenario: scenario({ constraints: { max_mean_cost_usd: 1 } }),
      candidates: [candidate("a")],
      rejected: [],
      trials: [trial("a", "t1"), trial("a", "t2")],
    });
    const a = result.candidates[0];
    expect(a?.eligible).toBe(false);
    expect(a?.violations[0]).toBe("max_mean_cost_usd cannot be verified: candidate has no pricing");
    expect(a?.mean_cost_usd).toBeNull();
  });

  it("checks min_pass_rate and min_success_rate", () => {
    const result = scoreSelection({
      scenario: scenario({ constraints: { min_pass_rate: 0.9, min_success_rate: 0.9 } }),
      candidates: [candidate("a")],
      rejected: [],
      trials: [
        trial("a", "t1", { passed: true }),
        trial("a", "t2", { success: false, passed: false, quality: 0 }),
      ],
    });
    const a = result.candidates[0];
    expect(a?.violations.join("; ")).toContain("min_pass_rate");
    expect(a?.violations.join("; ")).toContain("min_success_rate");
  });
});

describe("pre-rejected candidates", () => {
  it("keeps rejected candidates in the report without statistics", () => {
    const result = scoreSelection({
      scenario: scenario(),
      candidates: [candidate("a", {}, PRICING), candidate("b", {}, PRICING)],
      rejected: [{ candidate_id: "b", reasons: ['framework "plan_execute" is not allowed'] }],
      trials: [trial("a", "t1"), trial("a", "t2")],
    });
    expect(result.candidates).toHaveLength(2);
    const b = result.candidates.find((entry) => entry.candidate_id === "b");
    expect(b).toMatchObject({
      candidate_id: "b",
      ran: false,
      eligible: false,
      violations: ['framework "plan_execute" is not allowed'],
      quality: null,
      pass_rate: null,
      success_rate: null,
      mean_latency_ms: null,
      mean_cost_usd: null,
      objective_scores: null,
      composite_score: null,
      rank: null,
      task_results: [],
      trials: [],
    });
    expect(b?.explanation).toContain("Rejected before execution");
    expect(result.recommended_candidate_id).toBe("a");
    expect(result.runner_up_candidate_id).toBeNull();
  });
});

describe("profile and LLM judge score", () => {
  it("builds a candidate profile from the pipeline config", () => {
    const config = candidate("a", {
      framework: "langgraph",
      endpoint_id: "ep",
      model_id: "model-x",
      reasoning: "tot",
      context: "summary",
      harness: "verify",
      prompt_profile: "structured",
      toolset: "read_only",
      mcp_policy: "fs",
      skill_policy: "off",
      approval_mode: "unless_trusted",
      sandbox_mode: "os",
      orchestration: "plan_first",
      memory: "semantic",
      history_mode: "full",
      max_steps: 20,
      thinking_level: "high",
    }).config;
    expect(buildCandidateProfile(config)).toEqual({
      framework: "langgraph",
      endpoint_id: "ep",
      model_id: "model-x",
      reasoning: "tot",
      context: "summary",
      harness: "verify",
      prompt_profile: "structured",
      toolset: "read_only",
      mcp_policy: "fs",
      skill_policy: "off",
      approval_mode: "unless_trusted",
      sandbox_mode: "os",
      orchestration: "plan_first",
      memory: "semantic",
      history_mode: "full",
      max_steps: 20,
      thinking_level: "high",
    });
  });

  it("keeps the LLM judge rubric score on the verdict", () => {
    const spec = JudgeSpecSchema.parse({ type: "llm", passing_score: 0.7 });
    const passing = parseLlmJudgeResponse('{"score":0.73,"reason":"solid"}', spec);
    expect(passing).toMatchObject({ passed: true, reason: "solid", score: 0.73 });
    const failing = parseLlmJudgeResponse('{"score":0.4,"reason":"thin"}', spec);
    expect(failing).toMatchObject({ passed: false, reason: "thin", score: 0.4 });
    const malformed = parseLlmJudgeResponse("not json", spec);
    expect(malformed.passed).toBe(false);
    expect(malformed.score).toBeUndefined();
  });
});

describe("constraint defaults", () => {
  it("applies the schema defaults to a parsed constraint object", () => {
    const constraints: SelectionConstraints = SelectionConstraintsSchema.parse({});
    expect(constraints).toEqual({
      require_sandbox: false,
      allow_mcp: true,
      allow_memory: true,
      critical_pass_rate: 1,
    });
  });
});
