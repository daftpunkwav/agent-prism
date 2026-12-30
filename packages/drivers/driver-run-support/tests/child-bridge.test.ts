// @vitest-environment node
/**
 * @file child-bridge tests
 * @description Covers the NDJSON bridge engine with a fake bootstrap: event
 *              pass-through, tool round-trip, llm round-trip, final answer,
 *              the failure paths (missing final, abort, oversized protocol
 *              line, host handler failure), and the idle watchdog.
 */

import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_BRIDGE_IDLE_TIMEOUT_MS,
  DEFAULT_BRIDGE_MAX_LINE_BYTES,
  runChildBridge,
  type ChildBridgeOptions,
  type ChildBridgeOutcome,
} from "@agentprism/driver-run-support";
import { fileURLToPath } from "node:url";

const FAKE_BOOTSTRAP = fileURLToPath(new URL("./fake-bootstrap.mjs", import.meta.url));

function baseOptions(overrides: Record<string, unknown> = {}): ChildBridgeOptions {
  return {
    command: process.execPath,
    args: [FAKE_BOOTSTRAP, JSON.stringify(overrides)],
    cwd: process.cwd(),
    start: {
      type: "start",
      question: "q?",
      tools: [{ name: "read", description: "reads", parameters: { type: "object", properties: {} } }],
      maxSteps: 6,
    },
    handlers: {
      llmComplete: async () => JSON.stringify({ content: "model says hi", toolCalls: [] }),
      toolExecute: async (request: { name: string; args: string }) => `ran ${request.name}`,
    },
    onEvent: undefined,
  };
}

describe("runChildBridge", () => {
  it("round-trips llm and tool requests and lands on the final answer", async () => {
    const events: string[] = [];
    const outcome = await runChildBridge({
      ...baseOptions({ scenario: "happy" }),
      onEvent: (message) => {
        if (message.type === "event") events.push(message.content);
      },
    });
    expect(outcome).toEqual({ ok: true, answer: "bridge answer" });
    expect(events).toEqual(["phase-1", "assistant-1:ran read"]);
  });

  it("reports the child's error message as a failure", async () => {
    const outcome: ChildBridgeOutcome = await runChildBridge(baseOptions({ scenario: "error" }));
    expect(outcome).toEqual({ ok: false, message: "framework exploded" });
  });

  it("drops non-JSON noise and valid-JSON non-protocol lines and still lands the final answer", async () => {
    // A bare `null` line used to throw inside the async handler (unhandled
    // rejection); the guard must skip it along with scalars and arrays.
    const outcome = await runChildBridge(baseOptions({ scenario: "junk" }));
    expect(outcome).toEqual({ ok: true, answer: "bridge answer" });
  });

  it("reports a spawn failure as a failure instead of crashing the process", async () => {
    const outcome: ChildBridgeOutcome = await runChildBridge({
      ...baseOptions({ scenario: "happy" }),
      command: "definitely-not-a-real-binary-xyz",
      args: [],
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toContain("failed to run bootstrap");
    }
  });

  it("reports a failure when the child exits without a final", async () => {
    const outcome: ChildBridgeOutcome = await runChildBridge(baseOptions({ scenario: "silent" }));
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toContain("without a final answer");
    }
  });

  it("kills the child on abort and reports the abort reason as a failure", async () => {
    const controller = new AbortController();
    // Abort fires while the llm handler is still in flight: the session must
    // settle through the child kill, and the late handler result must hit the
    // guarded dead-stdin write without taking the process down.
    const timer = setTimeout(() => controller.abort(new Error("stopped by test")), 100);
    try {
      const outcome: ChildBridgeOutcome = await runChildBridge({
        ...baseOptions({ scenario: "hang" }),
        signal: controller.signal,
        handlers: {
          llmComplete: async () => {
            await new Promise((resolve) => setTimeout(resolve, 2_000));
            return JSON.stringify({ content: "too late", toolCalls: [] });
          },
          toolExecute: async () => "unused",
        },
      });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.message).toContain("stopped by test");
      }
    } finally {
      clearTimeout(timer);
    }
  }, 15_000);

  it("kills a silent child through the optional idle watchdog", async () => {
    // The "hang" scenario emits one protocol message and then goes silent: with
    // a small idle budget the watchdog (not the abort signal) must settle the
    // session as a failure.
    const outcome: ChildBridgeOutcome = await runChildBridge({
      ...baseOptions({ scenario: "hang" }),
      idleTimeoutMs: 200,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toContain("idle timeout");
    }
  }, 15_000);

  it("arms the default idle watchdog when idleTimeoutMs is omitted", async () => {
    const armed: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: (...args: unknown[]) => void,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (typeof timeout === "number") armed.push(timeout);
      return realSetTimeout(handler, timeout, ...args);
    }) as typeof setTimeout);
    try {
      const outcome = await runChildBridge(baseOptions({ scenario: "silent" }));
      expect(outcome.ok).toBe(false);
    } finally {
      spy.mockRestore();
    }
    expect(armed).toContain(DEFAULT_BRIDGE_IDLE_TIMEOUT_MS);
    // Fifteen minutes: above the bootstraps' 600 s request timeout.
    expect(DEFAULT_BRIDGE_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(15 * 60 * 1000);
  });

  it("disables the idle watchdog only when explicitly passed 0 or null", async () => {
    const armed: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: (...args: unknown[]) => void,
      timeout?: number,
      ...args: unknown[]
    ) => {
      if (typeof timeout === "number") armed.push(timeout);
      return realSetTimeout(handler, timeout, ...args);
    }) as typeof setTimeout);
    try {
      for (const idleTimeoutMs of [0, null] as const) {
        const outcome = await runChildBridge({ ...baseOptions({ scenario: "silent" }), idleTimeoutMs });
        expect(outcome.ok).toBe(false);
        if (!outcome.ok) expect(outcome.message).toContain("without a final answer");
      }
    } finally {
      spy.mockRestore();
    }
    expect(armed).not.toContain(DEFAULT_BRIDGE_IDLE_TIMEOUT_MS);
  });

  it("delivers a 2 MiB protocol line intact instead of slicing it into unparseable JSON", async () => {
    const outcome = await runChildBridge(baseOptions({ scenario: "large-final" }));
    expect(outcome.ok).toBe(true);
    if (outcome.ok) expect(outcome.answer.length).toBe(2_000_000);
  }, 30_000);

  it("fails the session and kills the child when a protocol line exceeds maxLineBytes", async () => {
    // Far above the historical 1 MiB cap, and configurable per session.
    expect(DEFAULT_BRIDGE_MAX_LINE_BYTES).toBeGreaterThanOrEqual(16 * 1024 * 1024);
    const outcome = await runChildBridge({
      ...baseOptions({ scenario: "oversized", bytes: 8192 }),
      maxLineBytes: 4096,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toContain("exceeded 4096 bytes");
      expect(outcome.message).not.toContain("must not be reported");
    }
  }, 15_000);

  it("fails the session when the llm handler throws instead of sending an empty completion", async () => {
    const events: string[] = [];
    const outcome = await runChildBridge({
      ...baseOptions({ scenario: "llm-once" }),
      handlers: {
        llmComplete: async () => {
          throw new Error("model endpoint exploded");
        },
        toolExecute: async () => "unused",
      },
      onEvent: (message) => {
        if (message.type === "event") events.push(message.content);
      },
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toContain("llm-1");
      expect(outcome.message).toContain("model endpoint exploded");
    }
    // The child never saw a (empty) llm_response, so it never finished its turn.
    expect(events).toEqual([]);
  }, 15_000);

  it("lets a host handler failure beat a final answer that already arrived", async () => {
    const outcome = await runChildBridge({
      ...baseOptions({ scenario: "final-then-llm" }),
      handlers: {
        llmComplete: async () => {
          throw new Error("late model failure");
        },
        toolExecute: async () => "unused",
      },
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toContain("late model failure");
      expect(outcome.message).not.toContain("bridge answer");
    }
  }, 15_000);

  it("keeps the abort reason when the llm handler rejects after cancellation", async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("cancelled by test")), 100);
    try {
      const outcome = await runChildBridge({
        ...baseOptions({ scenario: "hang" }),
        signal: controller.signal,
        handlers: {
          llmComplete: async () => {
            await new Promise<void>((_resolve, reject) => {
              controller.signal.addEventListener(
                "abort",
                () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
                { once: true },
              );
            });
            return "unreachable";
          },
          toolExecute: async () => "unused",
        },
      });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.message).toBe("cancelled by test");
      }
    } finally {
      clearTimeout(timer);
    }
  }, 15_000);

  it("reports the abort, not a concurrently-arrived final, when abort lands first", async () => {
    const controller = new AbortController();
    // The child writes its final and then hangs; the host aborts before the
    // child dies. The close must settle through the abort reason — a cancelled
    // session never surfaces as a successful answer.
    const timer = setTimeout(() => controller.abort(new Error("stopped after final")), 150);
    try {
      const outcome: ChildBridgeOutcome = await runChildBridge({
        ...baseOptions({ scenario: "final-then-hang" }),
        signal: controller.signal,
      });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) {
        expect(outcome.message).toContain("stopped after final");
      }
    } finally {
      clearTimeout(timer);
    }
  }, 15_000);

  it("fails a pre-aborted signal immediately without spawning the child", async () => {
    const controller = new AbortController();
    controller.abort(new Error("already stopped"));
    const outcome: ChildBridgeOutcome = await runChildBridge({
      ...baseOptions(),
      command: "definitely-not-a-real-binary-xyz",
      args: [],
      signal: controller.signal,
    });
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.message).toContain("already stopped");
      expect(outcome.message).not.toContain("failed to run bootstrap");
    }
  });

  it("strips host secrets from the child environment and forces UTF-8 pipes", async () => {
    const previous = process.env["OPENAI_API_KEY"];
    process.env["OPENAI_API_KEY"] = "sk-test-secret";
    try {
      const outcome = await runChildBridge(baseOptions({ scenario: "env" }));
      expect(outcome).toEqual({ ok: true, answer: "absent|1|utf-8" });
    } finally {
      if (previous === undefined) delete process.env["OPENAI_API_KEY"];
      else process.env["OPENAI_API_KEY"] = previous;
    }
  });
});
