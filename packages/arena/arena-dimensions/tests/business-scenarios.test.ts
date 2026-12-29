/**
 * @file business scenarios tests
 * @description Locks the preset business scenario catalog: schema validity, unique
 *              ids, judged tasks, and clone isolation for callers.
 */

import { describe, expect, it } from "vitest";
import { SelectionConstraintsSchema, SelectionScenarioInputSchema } from "@agentprism/contracts";
import {
  BUSINESS_SCENARIOS,
  getBusinessScenario,
  listBusinessScenarios,
} from "@agentprism/arena-dimensions";

describe("built-in business scenarios", () => {
  it("lists valid scenarios with unique ids and scored tasks", () => {
    const scenarios = listBusinessScenarios();
    expect(scenarios.map((entry) => entry.id)).toEqual([
      "support_reply",
      "invoice_extraction",
      "policy_research",
      "sales_analysis",
    ]);
    expect(new Set(scenarios.map((entry) => entry.id)).size).toBe(scenarios.length);
    for (const entry of scenarios) {
      expect(SelectionScenarioInputSchema.safeParse(entry).success).toBe(true);
      const taskIds = entry.tasks.map((task) => task.id);
      expect(new Set(taskIds).size).toBe(taskIds.length);
      expect(entry.tasks.every((task) => task.judge?.type !== "none")).toBe(true);
      expect(entry.tasks.some((task) => task.judge?.type === "llm")).toBe(true);
    }
    expect(scenarios.some((entry) => entry.tasks.some((task) => task.judge?.type === "keyword"))).toBe(true);
    expect(scenarios.some((entry) => entry.tasks.some((task) => task.judge?.type === "numeric"))).toBe(true);
    expect(scenarios.some((entry) => entry.tasks.some((task) => task.judge?.type === "json"))).toBe(true);
  });

  it("materializes objective weights for every scenario", () => {
    for (const entry of listBusinessScenarios()) {
      const objectives = entry.objectives;
      expect(objectives).toBeDefined();
      if (objectives === undefined) continue;
      expect(objectives.quality + objectives.cost + objectives.latency + objectives.reliability).toBeGreaterThan(0);
    }
  });

  it("exposes explicit constraints through the shared schema defaults", () => {
    const invoice = getBusinessScenario("invoice_extraction");
    expect(invoice?.constraints?.min_quality).toBe(0.4);
    const constraints = SelectionConstraintsSchema.parse(invoice?.constraints ?? {});
    expect(constraints.require_sandbox).toBe(false);
    expect(constraints.allow_mcp).toBe(true);
    const sales = getBusinessScenario("sales_analysis");
    expect(sales?.constraints?.min_success_rate).toBe(0.75);
  });

  it("fetches by id, returns undefined for unknown ids, and clones results", () => {
    const first = getBusinessScenario("support_reply");
    expect(first?.name).toBe("Customer support reply");
    expect(getBusinessScenario("unknown")).toBeUndefined();
    expect(first?.tasks[0]?.question).toContain("charged twice");
    first!.name = "mutated";
    first!.tasks[0]!.question = "mutated";
    const second = getBusinessScenario("support_reply");
    expect(second?.name).toBe("Customer support reply");
    expect(second?.tasks[0]?.question).toContain("charged twice");
  });

  it("keeps the exported catalog constant separate from caller copies", () => {
    const listed = listBusinessScenarios();
    listed[0]!.name = "mutated";
    expect(BUSINESS_SCENARIOS[0]?.name).toBe("Customer support reply");
    expect(getBusinessScenario("support_reply")?.name).toBe("Customer support reply");
  });
});
