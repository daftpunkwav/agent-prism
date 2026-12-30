/**
 * @file session-query test
 * @description Locks the live session_query tool: list/read with caps, port failures loud.
 */
import { describe, expect, it } from "vitest";
import type { AgentExecutionContext } from "@agentprism/harness";
import type { ArenaEvent, SessionListFilter, SessionQueryPort } from "@agentprism/contracts";
import { collect, testDeps, testSpec } from "./run-fixtures.js";

const OWNER = "scope-1";

function port(seenFilters: SessionListFilter[] = []): SessionQueryPort {
  return {
    listSessions: async (filter = {}) => {
      seenFilters.push(filter);
      return [
        { id: "s1", kind: "arena", title: "Prime race", status: "completed", createdAt: 1, updatedAt: 2, summary: "all passed", metadata: {}, entryCount: 1, owner: OWNER },
        { id: "s2", kind: "agent", title: "Nightly", status: "active", createdAt: 3, updatedAt: 4, summary: null, metadata: {}, entryCount: 0, owner: "scope-2" },
      ];
    },
    getSession: async (id: string) => {
      if (id !== "s1") return null;
      return {
        record: { id: "s1", kind: "arena", title: "Prime race", status: "completed", createdAt: 1, updatedAt: 2, summary: "all passed", metadata: {}, entryCount: 1, owner: OWNER },
        entries: [{ sessionId: "s1", seq: 0, at: 2, kind: "verdict", content: "PASS" }],
      };
    },
    readSessionBlob: async (id: string, seq: number) => {
      if (id === "s1" && seq === 7) return "line1\nline2\nline3";
      return null;
    },
  };
}

describe("runAgentExecution session_query tool", () => {
  it("lists and reads through the injected port", async () => {
    const results: string[] = [];
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        results.push((await ctx.tools.execute("session_query", { action: "list" })).result);
        results.push((await ctx.tools.execute("session_query", { action: "read", id: "s1" })).result);
        results.push((await ctx.tools.execute("session_query", { action: "read", id: "nope" })).result);
        results.push((await ctx.tools.execute("session_query", { action: "bogus" })).result);
        yield* [];
      },
    };
    await collect(testDeps(), testSpec(driver, { sessions: port(), owner: OWNER }));
    expect(results).toHaveLength(4);
    expect(results[0]).toContain("s1 [arena/completed] Prime race");
    expect(results[1]).toContain("PASS");
    expect(results[2]).toContain("unknown session");
    expect(results[3]).toContain("must be one of list, read, read_entry");
  });

  it("reads spilled blobs with paging and loud failures", async () => {
    const results: string[] = [];
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        results.push((await ctx.tools.execute("session_query", { action: "read_entry", id: "s1", seq: 7 })).result);
        results.push((await ctx.tools.execute("session_query", { action: "read_entry", id: "s1", seq: 7, offset: 2, limit: 1 })).result);
        results.push((await ctx.tools.execute("session_query", { action: "read_entry", id: "s1", seq: 8 })).result);
        results.push((await ctx.tools.execute("session_query", { action: "read_entry", id: "s1" })).result);
        results.push((await ctx.tools.execute("session_query", { action: "read_entry" })).result);
      },
    };
    await collect(testDeps(), testSpec(driver, { sessions: port(), owner: OWNER }));
    expect(results).toHaveLength(5);
    expect(results[0]).toContain("# blob s1#7 [lines 1–3 of 3]");
    expect(results[0]).toContain("line1\nline2\nline3");
    expect(results[1]).toContain("[lines 2–2 of 3] (offset/limit to page)");
    expect(results[1]).toContain("line2");
    expect(results[1]).not.toContain("line1\n");
    expect(results[2]).toContain("unknown session/blob");
    expect(results[3]).toContain("needs a seq");
    expect(results[4]).toContain("needs an id");
  });

  it("reports unsupported blob reads when the port lacks them", async () => {
    const { readSessionBlob: _dropped, ...bare } = port();
    void _dropped;
    let outcome = "";
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        outcome = (await ctx.tools.execute("session_query", { action: "read_entry", id: "s1", seq: 0 })).result;
      },
    };
    await collect(testDeps(), testSpec(driver, { sessions: bare, owner: OWNER }));
    expect(outcome).toContain("not supported by this runtime");
  });

  it("hides rows from other ownership scopes and filters on every read", async () => {
    const seen: SessionListFilter[] = [];
    const outcomes: Array<{ result: string; ok: boolean }> = [];
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        outcomes.push(await ctx.tools.execute("session_query", { action: "list" }));
        outcomes.push(await ctx.tools.execute("session_query", { action: "read", id: "s2" }));
        outcomes.push(await ctx.tools.execute("session_query", { action: "read_entry", id: "s1", seq: 7 }));
        outcomes.push(await ctx.tools.execute("session_query", { action: "read", id: "s1" }));
        yield* [];
      },
    };
    const records = port(seen);
    const foreignRecord = {
      id: "s2", kind: "agent" as const, title: "Nightly", status: "active" as const, createdAt: 3, updatedAt: 4, summary: null, metadata: {}, entryCount: 0, owner: "scope-2",
    };
    await collect(
      testDeps(),
      testSpec(driver, {
        owner: OWNER,
        sessions: {
          ...records,
          // Deliberately ignores the owner filter: the tool layer must still drop
          // foreign rows, so a port that forgets the filter cannot leak data.
          getSession: async () => ({ record: foreignRecord, entries: [] }),
          readSessionBlob: async () => "top secret lines",
        },
      }),
    );
    expect(seen[0]).toEqual({ limit: 10, owner: OWNER });
    expect(outcomes[0]!.result).toContain("s1");
    expect(outcomes[0]!.result).not.toContain("s2");
    expect(outcomes[0]!.ok).toBe(true);
    expect(outcomes[1]!.result).toContain("unknown session");
    expect(outcomes[1]!.ok).toBe(false);
    expect(outcomes[2]!.result).toContain("unknown session/blob");
    expect(outcomes[2]!.ok).toBe(false);
    expect(outcomes[3]!.result).not.toContain("PASS");
    expect(outcomes[3]!.ok).toBe(false);
  });

  it("does not expose foreign spilled blobs through read_entry", async () => {
    let outcome: { result: string; ok: boolean } | null = null;
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        outcome = await ctx.tools.execute("session_query", { action: "read_entry", id: "s1", seq: 7 });
        yield* [];
      },
    };
    const base = port();
    await collect(
      testDeps(),
      testSpec(driver, {
        owner: OWNER,
        sessions: {
          ...base,
          getSession: async () => ({
            record: {
              id: "s1", kind: "arena", title: "Prime race", status: "completed", createdAt: 1, updatedAt: 2, summary: null, metadata: {}, entryCount: 1, owner: "scope-2",
            },
            entries: [],
          }),
          readSessionBlob: async () => "top secret lines",
        },
      }),
    );
    expect(outcome).not.toBeNull();
    expect(outcome!.result).toContain("unknown session/blob");
    expect(outcome!.result).not.toContain("top secret");
    expect(outcome!.ok).toBe(false);
  });

  it("fails closed when the execution has no ownership scope", async () => {
    const outcomes: Array<{ result: string; ok: boolean }> = [];
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        outcomes.push(await ctx.tools.execute("session_query", { action: "list" }));
        outcomes.push(await ctx.tools.execute("session_query", { action: "read", id: "s1" }));
        outcomes.push(await ctx.tools.execute("session_query", { action: "read_entry", id: "s1", seq: 7 }));
        yield* [];
      },
    };
    await collect(testDeps(), testSpec(driver, { sessions: port() }));
    for (const outcome of outcomes) {
      expect(outcome.result).toContain("no ownership scope");
      expect(outcome.ok).toBe(false);
    }
  });

  it("never exposes legacy rows without an owner", async () => {
    let outcome: { result: string; ok: boolean } | null = null;
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        outcome = await ctx.tools.execute("session_query", { action: "list" });
        yield* [];
      },
    };
    await collect(
      testDeps(),
      testSpec(driver, {
        owner: OWNER,
        sessions: {
          listSessions: async () => [
            { id: "legacy", kind: "arena", title: "Legacy row", status: "completed", createdAt: 1, updatedAt: 2, summary: null, metadata: {}, entryCount: 0 },
          ],
          getSession: async () => null,
        },
      }),
    );
    expect(outcome).not.toBeNull();
    expect(outcome!.result).toBe("(no sessions recorded)");
    expect(outcome!.ok).toBe(true);
  });

  it("stays placeholder without a port", async () => {
    let outcome = "";
    const driver = {
      frameworkId: "stub",
      displayName: "Stub",
      async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
        outcome = (await ctx.tools.execute("session_query", { action: "list" })).result;
      },
    };
    await collect(testDeps(), testSpec(driver));
    expect(outcome).toContain("only available inside a live agent execution");
  });
});
