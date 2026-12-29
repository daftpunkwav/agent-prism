/**
 * @file runner candidate config tests
 * @description Locks whole-agent candidate routing: complete configs labelled by
 *              candidate id, per-axis fields ignored, and empty candidates fall back
 *              to the dimension router.
 */

import { describe, expect, it, vi } from "vitest";
import { PipelineConfigSchema, type ArenaRunRequest, type PipelineConfig } from "@agentprism/contracts";
import { ArenaRunner } from "../src/runner.js";

function config(label: string): PipelineConfig {
  return PipelineConfigSchema.parse({ label, framework: "native" });
}

function makeRunner(route: (dimension: string, selections: string[]) => PipelineConfig[]): ArenaRunner {
  return new ArenaRunner({
    drivers: { get: () => ({}), names: new Set() },
    router: {
      route: (dimension: string, selections: string[]) => route(dimension, selections),
    },
    workspaceRegistry: {
      traceDir: () => {
        throw new Error("no fs in tests");
      },
    },
    reportPublisher: { publish: async () => null },
    modelRuntime: { create: () => ({}) },
    idGenerator: { next: () => "id-1" },
    clock: { now: () => 1_700_000_000_000 },
    maxConcurrentRuns: 1,
  } as never);
}

function request(overrides: Partial<ArenaRunRequest>): ArenaRunRequest {
  return {
    question: "q",
    dimension: "framework",
    selections: ["native"],
    messages: [],
    interactive: false,
    ...overrides,
  } as ArenaRunRequest;
}

describe("ArenaRunner.configsFor candidate path", () => {
  it("runs each candidate's complete config labelled by candidate id", () => {
    const route = vi.fn(() => [config("router-column")]);
    const runner = makeRunner(route);
    const configs = runner.configsFor(
      request({
        temperature: 1.5,
        candidates: [
          {
            id: "c1",
            name: "Candidate 1",
            description: "",
            config: PipelineConfigSchema.parse({ framework: "plan_execute", temperature: 0.3, reasoning: "tot" }),
          },
          {
            id: "c2",
            name: "Candidate 2",
            description: "",
            config: PipelineConfigSchema.parse({ framework: "native", label: "ignored", max_steps: 20 }),
          },
        ],
      }),
    );

    expect(route).not.toHaveBeenCalled();
    expect(configs.map((entry) => entry.label)).toEqual(["c1", "c2"]);
    expect(configs[0]?.framework).toBe("plan_execute");
    expect(configs[0]?.temperature).toBe(0.3);
    expect(configs[0]?.reasoning).toBe("tot");
    expect(configs[1]?.label).toBe("c2");
    expect(configs[1]?.max_steps).toBe(20);
    // Partial candidate configs receive pipeline defaults.
    expect(configs[0]?.toolset).toBe("full");
    expect(configs[1]?.reasoning).toBe("react");
  });

  it("ignores per-axis selections and the request temperature on the candidate path", () => {
    const runner = makeRunner(() => [config("router-column")]);
    const configs = runner.configsFor(
      request({
        dimension: "temperature",
        selections: ["0.3", "0.7"],
        baseline: { framework: "native" },
        temperature: 1.1,
        candidates: [
          { id: "only", name: "", description: "", config: PipelineConfigSchema.parse({ framework: "native" }) },
        ],
      }),
    );
    expect(configs).toHaveLength(1);
    expect(configs[0]?.label).toBe("only");
    expect(configs[0]?.temperature).toBe(0);
  });

  it("falls back to the dimension router when candidates are absent or empty", () => {
    const route = vi.fn(() => [config("router-column")]);
    const runner = makeRunner(route);

    const withoutCandidates = runner.configsFor(request({ temperature: 0.5 }));
    expect(route).toHaveBeenCalledTimes(1);
    expect(withoutCandidates[0]?.label).toBe("router-column");
    expect(withoutCandidates[0]?.temperature).toBe(0.5);

    const emptyCandidates = runner.configsFor(request({ candidates: [] }));
    expect(route).toHaveBeenCalledTimes(2);
    expect(emptyCandidates[0]?.label).toBe("router-column");
  });
});
