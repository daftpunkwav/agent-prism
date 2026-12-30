/**
 * @file fetch policy test
 * @description Locks the mcp__fetch_url tool's operator-gated loopback policy.
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PipelineConfigSchema } from "@agentprism/contracts";
import type { AgentExecutionContext } from "@agentprism/harness";
import type { ArenaEvent, ToolExecutionResult } from "@agentprism/contracts";
import { collect, testDeps, testSpec } from "./run-fixtures.js";

const MCP_FULL = PipelineConfigSchema.parse({ label: "col", harness: "bare", mcp_policy: "full", toolset: "full" });

function fetchDriver(url: string, outcomes: ToolExecutionResult[]): {
  frameworkId: string;
  displayName: string;
  run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent>;
} {
  return {
    frameworkId: "fetch-stub",
    displayName: "FetchStub",
    async *run(ctx: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
      outcomes.push(await ctx.tools.execute("mcp__fetch_url", { url }));
      yield* [];
    },
  };
}

describe("mcp__fetch_url loopback policy", () => {
  let server: Server;
  let port = 0;
  let hits = 0;

  beforeAll(async () => {
    server = createServer((_request, response) => {
      hits += 1;
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("local ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("denies loopback by default before any network access", async () => {
    const before = hits;
    const outcomes: ToolExecutionResult[] = [];
    await collect(testDeps(), testSpec(fetchDriver(`http://127.0.0.1:${port}/private`, outcomes), { config: MCP_FULL }));
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.ok).toBe(false);
    expect(outcomes[0]!.result).toContain("url not allowed");
    expect(outcomes[0]!.result).toContain("loopback target is not allowed");
    expect(hits).toBe(before);
  });

  it("fetches loopback only when the operator opted model fetches in", async () => {
    const outcomes: ToolExecutionResult[] = [];
    await collect(
      testDeps(),
      testSpec(fetchDriver(`http://127.0.0.1:${port}/private`, outcomes), {
        config: MCP_FULL,
        toolTuning: { modelFetchAllowLoopback: true },
      }),
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]!.ok).toBe(true);
    expect(outcomes[0]!.result).toBe("local ok");
    expect(hits).toBeGreaterThan(0);
  });
});
