/**
 * @file selection contract tests
 * @description Locks selection schema validation: scenario/task rules, candidate ids,
 *              execution ceiling, stream events, and the optional judge score.
 */

import { describe, expect, it } from "vitest";
import {
  ArenaRunRequestSchema,
  JudgeResultSchema,
  MAX_RUN_CANDIDATES,
  PipelineConfigSchema,
  SELECTION_MAX_EXECUTIONS,
  SELECTION_MAX_TASKS,
  SelectionRunRequestSchema,
  SelectionScenarioInputSchema,
  SelectionScenarioSchema,
  SelectionStreamEventSchema,
  SelectionTaskInputSchema,
} from "@agentprism/contracts";

function inlineTask(id: string, question = "q") {
  return { id, question, judge: { type: "keyword", any_of: ["ok"] }, weight: 1, critical: false };
}

describe("selection task input", () => {
  it("accepts inline question + judge and fills defaults", () => {
    const parsed = SelectionTaskInputSchema.parse({
      id: "t1",
      question: "What is 2 + 2?",
      judge: { type: "numeric", operator: "==", value: 4 },
    });
    expect(parsed.weight).toBe(1);
    expect(parsed.critical).toBe(false);
    expect(parsed.judge?.operator).toBe("==");
    expect(parsed.judge?.numeric_match).toBe("any");
  });

  it("accepts a template reference without inline prompt", () => {
    const parsed = SelectionTaskInputSchema.parse({ id: "t1", template_id: "json_profile" });
    expect(parsed.template_id).toBe("json_profile");
    expect(parsed.question).toBeUndefined();
  });

  it("rejects a template reference combined with an inline question", () => {
    const parsed = SelectionTaskInputSchema.safeParse({
      id: "t1",
      template_id: "json_profile",
      question: "override",
    });
    expect(parsed.success).toBe(false);
  });

  it("requires template_id or both inline question and judge", () => {
    expect(SelectionTaskInputSchema.safeParse({ id: "t1" }).success).toBe(false);
    expect(SelectionTaskInputSchema.safeParse({ id: "t1", question: "q" }).success).toBe(false);
    expect(SelectionTaskInputSchema.safeParse({ id: "t1", judge: { type: "none" } }).success).toBe(false);
  });
});

describe("selection scenario input", () => {
  it("fills description, repetitions, and constraint defaults", () => {
    const parsed = SelectionScenarioInputSchema.parse({
      name: "Support",
      tasks: [inlineTask("t1"), inlineTask("t2")],
    });
    expect(parsed.description).toBe("");
    expect(parsed.repetitions).toBe(1);
    expect(parsed.tasks).toHaveLength(2);
  });

  it("rejects duplicate task ids", () => {
    const parsed = SelectionScenarioInputSchema.safeParse({
      name: "Support",
      tasks: [inlineTask("t1"), inlineTask("t1")],
    });
    expect(parsed.success).toBe(false);
  });

  it("rejects an all-zero task weight sum and all-zero objective weights", () => {
    const noTaskWeight = SelectionScenarioInputSchema.safeParse({
      name: "Support",
      tasks: [{ ...inlineTask("t1"), weight: 0 }],
    });
    expect(noTaskWeight.success).toBe(false);
    const noObjectiveWeight = SelectionScenarioInputSchema.safeParse({
      name: "Support",
      tasks: [inlineTask("t1")],
      objectives: { quality: 0, cost: 0, latency: 0, reliability: 0 },
    });
    expect(noObjectiveWeight.success).toBe(false);
  });
});

describe("selection run request", () => {
  const candidate = (id: string) => ({ id, config: { framework: "native" } });

  it("accepts an inline scenario with unique candidates", () => {
    const parsed = SelectionRunRequestSchema.parse({
      scenario: { name: "Support", tasks: [inlineTask("t1")] },
      candidates: [candidate("a"), candidate("b")],
    });
    expect(parsed.candidates).toHaveLength(2);
    expect(parsed.candidates[0]?.config.label).toBe("");
    expect(parsed.candidates[1]?.config.reasoning).toBe("react");
  });

  it("accepts a built-in scenario_id", () => {
    const parsed = SelectionRunRequestSchema.parse({
      scenario_id: "support_reply",
      candidates: [candidate("a")],
    });
    expect(parsed.scenario_id).toBe("support_reply");
    expect(parsed.scenario).toBeUndefined();
  });

  it("requires exactly one of scenario and scenario_id", () => {
    expect(
      SelectionRunRequestSchema.safeParse({ candidates: [candidate("a")] }).success,
    ).toBe(false);
    expect(
      SelectionRunRequestSchema.safeParse({
        scenario: { name: "s", tasks: [inlineTask("t1")] },
        scenario_id: "support_reply",
        candidates: [candidate("a")],
      }).success,
    ).toBe(false);
  });

  it("rejects duplicate candidate ids and invalid id grammar", () => {
    expect(
      SelectionRunRequestSchema.safeParse({
        scenario: { name: "s", tasks: [inlineTask("t1")] },
        candidates: [candidate("a"), candidate("a")],
      }).success,
    ).toBe(false);
    expect(
      SelectionRunRequestSchema.safeParse({
        scenario: { name: "s", tasks: [inlineTask("t1")] },
        candidates: [{ id: "bad id", config: {} }],
      }).success,
    ).toBe(false);
  });

  it("rejects an execution count above the ceiling", () => {
    const tasks = Array.from({ length: SELECTION_MAX_TASKS }, (_, index) => inlineTask(`t${index}`));
    const parsed = SelectionRunRequestSchema.safeParse({
      scenario: { name: "s", tasks, repetitions: 5 },
      candidates: [candidate("a"), candidate("b")],
    });
    expect(SELECTION_MAX_TASKS * 5 * 2).toBeGreaterThan(SELECTION_MAX_EXECUTIONS);
    expect(parsed.success).toBe(false);
  });

  it("rejects more candidates than the run ceiling", () => {
    const candidates = Array.from({ length: MAX_RUN_CANDIDATES + 1 }, (_, index) => candidate(`c${index}`));
    expect(
      SelectionRunRequestSchema.safeParse({
        scenario: { name: "s", tasks: [inlineTask("t1")] },
        candidates,
      }).success,
    ).toBe(false);
  });
});

describe("selection report and arena run contracts", () => {
  it("parses a resolved scenario with materialized constraints and objectives", () => {
    const parsed = SelectionScenarioSchema.parse({
      name: "Support",
      tasks: [
        {
          id: "t1",
          name: "Task",
          template_id: null,
          question: "q",
          judge: { type: "keyword", any_of: ["ok"] },
          weight: 1,
          critical: false,
        },
      ],
      constraints: {},
      objectives: { quality: 0.5, cost: 0.15, latency: 0.15, reliability: 0.2 },
      repetitions: 1,
    });
    expect(parsed.constraints.require_sandbox).toBe(false);
    expect(parsed.constraints.allow_mcp).toBe(true);
    expect(parsed.constraints.critical_pass_rate).toBe(1);
    expect(parsed.id).toBe("");
  });

  it("parses progress stream events and rejects an unknown event type", () => {
    expect(
      SelectionStreamEventSchema.safeParse({
        type: "selection_progress",
        task_id: "t1",
        trial: 1,
        status: "started",
      }).success,
    ).toBe(true);
    expect(SelectionStreamEventSchema.safeParse({ type: "other" }).success).toBe(false);
  });

  it("keeps an optional graded judge score in [0, 1]", () => {
    const plain = JudgeResultSchema.parse({ passed: true, reason: "r", details: [] });
    expect(plain.score).toBeUndefined();
    expect(JudgeResultSchema.parse({ passed: true, reason: "r", details: [], score: 0.75 }).score).toBe(0.75);
    expect(JudgeResultSchema.safeParse({ passed: false, reason: "r", details: [], score: 1.5 }).success).toBe(false);
  });

  it("accepts named candidates and the narrative flag on an arena run, rejecting duplicate ids", () => {
    const base = {
      question: "q",
      narrative: false,
      candidates: [
        { id: "a", config: { framework: "native" } },
        { id: "b", config: { framework: "plan_execute" } },
      ],
    };
    const parsed = ArenaRunRequestSchema.parse(base);
    expect(parsed.candidates).toHaveLength(2);
    expect(parsed.narrative).toBe(false);
    expect(
      ArenaRunRequestSchema.safeParse({
        ...base,
        candidates: [
          { id: "a", config: {} },
          { id: "a", config: {} },
        ],
      }).success,
    ).toBe(false);
  });

  it("parses a partial candidate config through the pipeline defaults", () => {
    const config = PipelineConfigSchema.parse({ framework: "claude_agent_sdk" });
    expect(config.framework).toBe("claude_agent_sdk");
    expect(config.max_steps).toBe(10);
    expect(config.toolset).toBe("full");
  });
});
