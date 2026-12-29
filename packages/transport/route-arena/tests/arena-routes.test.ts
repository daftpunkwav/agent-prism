/**
 * @file arena routes tests
 * @description Locks the arena route surface: meta, human channel, column logs, judging, and SSE streams.
 */

import { describe, expect, it, vi } from "vitest";
import { createHttpApplication, type HttpApplicationDeps } from "@agentprism/http-runtime";
import { registerArenaRoutes } from "../src/arena.js";

function testDeps() {
  const deps = {
    settings: {
      corsOrigins: "",
      frontendPort: 3000,
      apiToken: "",
      maxRequestSize: 1024 * 1024,
      backendHost: "127.0.0.1",
      backendPort: 8281,
      maxConcurrentRuns: 2,
      sseHeartbeatMs: 60_000,
    },
    clock: { now: () => 1_700_000_000_000 },
    arena: {
      getMeta: vi.fn(async () => ({ dimensions: [{ id: "framework" }] })),
      answerQuestion: vi.fn(async () => undefined),
      pendingAsks: vi.fn(async () => [{ agentId: "a1", questions: [] }]),
      stopColumn: vi.fn(async () => undefined),
      // The run route validates the comparison axis before opening the stream.
      assertKnownDimension: vi.fn(),
      listTemplates: vi.fn(() => [{ id: "t1", question: "q", suggested_dimension: null, suggested_selections: [], category: "open" }]),
      judge: vi.fn(() => ({ results: {} })),
      judgeAsync: vi.fn(async () => ({ results: {} })),
      run: async function* () {
        yield { type: "complete", pipeline: "col-a", turn: 1 };
      },
    },
    arenaLogs: {
      columnLogs: vi.fn(() => ({ wire: [], events: [], truncated: false })),
    },
    matrix: {
      runMatrix: async function* () {
        yield { kind: "progress", template_id: "t1", status: "running" };
        yield { kind: "report", report: { cells: [] } };
      },
    },
    selection: {
      listScenarios: vi.fn(() => [{ id: "support_reply", name: "Support" }]),
      prepare: vi.fn(() => ({ scenario: { name: "s" }, candidates: [] })),
      runSelection: vi.fn(async function* () {
        yield { type: "selection_progress", task_id: "t1", trial: 1, status: "started", error: "" };
        yield { type: "selection_report", report: { id: "sel-1" } };
      }),
    },
  } as unknown as HttpApplicationDeps;
  const app = createHttpApplication(deps);
  registerArenaRoutes(app, deps);
  return { app, deps };
}

describe("arena routes", () => {
  it("serves meta, pending asks, and templates", async () => {
    const { app, deps } = testDeps();
    expect((await (await app.request("/api/arena/meta")).json()).dimensions).toHaveLength(1);
    expect((await (await app.request("/api/arena/pending-asks")).json()).pending).toHaveLength(1);
    expect((await (await app.request("/api/arena/templates")).json()).templates).toHaveLength(1);
    expect(deps.arena.listTemplates).toHaveBeenCalledOnce();
  });

  it("maps the human channel: answer and per-column stop", async () => {
    const { app, deps } = testDeps();
    const answer = await app.request("/api/arena/answer", {
      method: "POST",
      body: JSON.stringify({ agent_id: "a1", question_id: "q1", answer: "yes" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(await answer.json()).toEqual({ ok: true });
    expect(deps.arena.answerQuestion).toHaveBeenCalledWith("a1", "q1", "yes");

    const stop = await app.request("/api/arena/stop-column", {
      method: "POST",
      body: JSON.stringify({ agent_id: "a1" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(await stop.json()).toEqual({ ok: true });
    expect(deps.arena.stopColumn).toHaveBeenCalledWith("a1");
  });

  it("requires workspace and label for column logs", async () => {
    const { app, deps } = testDeps();
    const bad = await app.request("/api/arena/column-logs");
    expect(bad.status).toBe(400);

    const ok = await app.request("/api/arena/column-logs?workspace=ws-a&label=Native");
    expect(ok.status).toBe(200);
    expect(deps.arenaLogs.columnLogs).toHaveBeenCalledWith("ws-a", "Native");
  });

  it("serves sync and async judging", async () => {
    const { app, deps } = testDeps();
    const body = { template_id: "t1", answers: { Native: "answer" } };
    const sync = await app.request("/api/arena/judge", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });
    expect(sync.status).toBe(200);
    expect(deps.arena.judge).toHaveBeenCalledWith("t1", { Native: "answer" });

    const async = await app.request("/api/arena/judge-async", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });
    expect(async.status).toBe(200);
    expect(deps.arena.judgeAsync).toHaveBeenCalledOnce();
  });

  it("streams the run as SSE arena events", async () => {
    const { app } = testDeps();
    const res = await app.request("/api/arena/run", {
      method: "POST",
      body: JSON.stringify({ question: "q", dimension: "framework", selections: ["native"], messages: [] }),
      headers: { "Content-Type": "application/json" },
    });
    const text = await res.text();
    expect(text).toContain("event: arena");
    expect(text).toContain('"pipeline":"col-a"');
  });

  it("streams matrix progress and the terminal report", async () => {
    const { app } = testDeps();
    const res = await app.request("/api/arena/matrix", {
      method: "POST",
      body: JSON.stringify({ cells: [{ template_id: "t1" }] }),
      headers: { "Content-Type": "application/json" },
    });
    const text = await res.text();
    expect(text).toContain('"type":"matrix_progress"');
    expect(text).toContain('"type":"matrix_report"');
  });

  it("lists selection scenarios and streams selection progress plus the report", async () => {
    const { app, deps } = testDeps();
    const selection = (deps as unknown as {
      selection: {
        listScenarios: ReturnType<typeof vi.fn>;
        prepare: ReturnType<typeof vi.fn>;
        runSelection: ReturnType<typeof vi.fn>;
      };
    }).selection;
    const scenarios = await app.request("/api/arena/selection/scenarios");
    expect(scenarios.status).toBe(200);
    expect((await scenarios.json()).scenarios).toHaveLength(1);
    expect(selection.listScenarios).toHaveBeenCalledOnce();

    const res = await app.request("/api/arena/selection/run", {
      method: "POST",
      body: JSON.stringify({
        scenario_id: "support_reply",
        candidates: [{ id: "a", config: { framework: "native" } }],
      }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).toContain("event: selection");
    expect(text).toContain('"type":"selection_progress"');
    expect(text).toContain('"type":"selection_report"');
    expect(selection.prepare).toHaveBeenCalledOnce();
    expect(selection.runSelection).toHaveBeenCalledOnce();
  });

  it("validates a selection request before opening its stream", async () => {
    const { app, deps } = testDeps();
    const selection = (deps as unknown as {
      selection: { prepare: ReturnType<typeof vi.fn>; runSelection: ReturnType<typeof vi.fn> };
    }).selection;
    selection.prepare.mockImplementation(() => {
      throw new Error("validation failed");
    });
    const res = await app.request("/api/arena/selection/run", {
      method: "POST",
      body: JSON.stringify({
        scenario_id: "support_reply",
        candidates: [{ id: "a", config: { framework: "native" } }],
      }),
      headers: { "Content-Type": "application/json" },
    });
    expect(res.status).not.toBe(200);
    const text = await res.text();
    expect(text).not.toContain("event: selection");
    expect(selection.runSelection).not.toHaveBeenCalled();
  });

  it("skips the dimension assertion for named-candidate runs but keeps it for axis runs", async () => {
    const { app, deps } = testDeps();
    const run = await app.request("/api/arena/run", {
      method: "POST",
      body: JSON.stringify({
        question: "q",
        candidates: [{ id: "a", config: { framework: "native" } }],
        messages: [],
      }),
      headers: { "Content-Type": "application/json" },
    });
    expect(run.status).toBe(200);
    expect(deps.arena.assertKnownDimension).not.toHaveBeenCalled();

    const axisRun = await app.request("/api/arena/run", {
      method: "POST",
      body: JSON.stringify({
        question: "q",
        dimension: "framework",
        selections: ["native"],
        messages: [],
      }),
      headers: { "Content-Type": "application/json" },
    });
    expect(axisRun.status).toBe(200);
    expect(deps.arena.assertKnownDimension).toHaveBeenCalledWith("framework");
  });
});
