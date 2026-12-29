/**
 * @file selection client tests
 * @description Covers the business-selection client surface: scenario listing and
 *              the SSE selection stream (body, event dispatch, parse errors, HTTP errors, abort).
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ApiError,
  fetchSelectionScenarios,
  streamSelectionRun,
  type SelectionRunRequest,
  type SelectionScenario,
  type SelectionStreamItem,
} from "@agentprism/client";

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

function sseResponse(blocks: string[], status = 200): Response {
  const payload = blocks.map((block) => `data: ${block}\n\n`).join("");
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(payload));
      controller.close();
    },
  });
  return new Response(stream, { status, headers: { "Content-Type": "text/event-stream" } });
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>): typeof fetch {
  return vi.fn((async (url: string | URL, init?: RequestInit) => handler(String(url), init)) as unknown as typeof fetch);
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("fetchSelectionScenarios", () => {
  it("loads presets from the scenarios endpoint", async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      "fetch",
      stubFetch((url) => {
        seen.push(url);
        return jsonResponse({ scenarios: [{ id: "support_reply", name: "Support" }] });
      }),
    );
    const scenarios = await fetchSelectionScenarios();
    expect(seen).toEqual(["/api/arena/selection/scenarios"]);
    expect(scenarios).toEqual([{ id: "support_reply", name: "Support" }]);
  });

  it("throws ApiError on HTTP failure", async () => {
    vi.stubGlobal("fetch", stubFetch(() => jsonResponse({ detail: "nope" }, 500)));
    await expect(fetchSelectionScenarios()).rejects.toBeInstanceOf(ApiError);
  });
});

describe("streamSelectionRun", () => {
  const request = {
    scenario_id: "support_reply",
    candidates: [{ id: "a", config: { framework: "native" } }],
  } as unknown as SelectionRunRequest;

  it("posts the selection request and dispatches parsed items", async () => {
    const seen: Array<{ url: string; init?: RequestInit }> = [];
    const items: SelectionStreamItem[] = [];
    vi.stubGlobal(
      "fetch",
      stubFetch((url, init) => {
        seen.push({ url, init });
        return sseResponse([
          '{"type":"selection_progress","task_id":"t1","trial":1,"status":"started","error":""}',
          '{"type":"selection_report","report":{"id":"sel-1"}}',
          "[DONE]",
        ]);
      }),
    );
    await streamSelectionRun({ request, onItem: (item) => items.push(item) });
    expect(seen[0]?.url).toContain("/api/arena/selection/run");
    expect(seen[0]?.init?.method).toBe("POST");
    expect(JSON.parse(String(seen[0]?.init?.body))).toEqual(request);
    expect(items.map((item) => item.type)).toEqual(["selection_progress", "selection_report"]);
  });

  it("routes malformed data blocks to onParseError without killing the stream", async () => {
    const items: SelectionStreamItem[] = [];
    const parseErrors: string[] = [];
    vi.stubGlobal("fetch", stubFetch(() => sseResponse(["not-json", '{"type":"selection_progress"}'])));
    await streamSelectionRun({
      request,
      onItem: (item) => items.push(item),
      onParseError: (raw) => parseErrors.push(raw),
    });
    expect(parseErrors).toEqual(["not-json"]);
    expect(items).toHaveLength(1);
  });

  it("throws ApiError with the server detail when the request fails", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch(() => jsonResponse({ detail: "Unknown selection scenario" }, 422)),
    );
    await expect(streamSelectionRun({ request, onItem: () => {} })).rejects.toMatchObject({
      status: 422,
    });
  });

  it("ends silently when aborted before connecting", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      stubFetch(() => {
        controller.abort();
        return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
      }),
    );
    await expect(
      streamSelectionRun({ request, onItem: () => {}, signal: controller.signal }),
    ).resolves.toBeUndefined();
  });
});
