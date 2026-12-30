/**
 * @file safe fetch pinning test
 * @description Locks connect-time address pinning against a real loopback server.
 *
 * Responsibilities:
 * - Prove the connection uses the DNS answer validated for the hop (the test
 *   hostname is not resolvable by the system resolver at all)
 * - Prove loopback stays denied by default and works only on operator opt-in
 *
 * The DNS module is mocked; the HTTP server and undici transport are real.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { lookup } from "node:dns/promises";
import { safeFetchText } from "@agentprism/tool-builtins";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));

const mockLookup = vi.mocked(lookup);

describe("safeFetchText pinned connection", () => {
  let server: Server;
  let port = 0;
  let hits: string[] = [];

  beforeAll(async () => {
    server = createServer((request, response) => {
      hits.push(`${request.headers.host}|${request.url}`);
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("pinned ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  beforeEach(() => {
    hits = [];
    mockLookup.mockReset();
  });

  it("connects the validated address for a name the system resolver cannot resolve", async () => {
    mockLookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }] as never);
    const { response, text } = await safeFetchText(`http://pinned-agent.invalid:${port}/probe`, {
      signal: AbortSignal.timeout(5_000),
      policy: { allowLoopback: true },
    });
    expect(response.status).toBe(200);
    expect(text).toBe("pinned ok");
    // Without the pinned lookup undici would ask the system resolver for the
    // .invalid name and fail; reaching the server proves the connector used the
    // address validated above.
    expect(hits).toEqual([`pinned-agent.invalid:${port}|/probe`]);
    expect(mockLookup).toHaveBeenCalledTimes(1);
  });

  it("refuses a name host that resolves to loopback by default without connecting", async () => {
    mockLookup.mockResolvedValue([{ address: "127.0.0.1", family: 4 }] as never);
    await expect(
      safeFetchText(`http://pinned-agent.invalid:${port}/probe`, { signal: AbortSignal.timeout(5_000) }),
    ).rejects.toThrow(/resolves to a loopback address/);
    expect(hits).toEqual([]);
    expect(mockLookup).toHaveBeenCalledTimes(1);
  });

  it("connects a loopback literal without DNS only when the operator opted in", async () => {
    const { text } = await safeFetchText(`http://127.0.0.1:${port}/literal`, {
      signal: AbortSignal.timeout(5_000),
      policy: { allowLoopback: true },
    });
    expect(text).toBe("pinned ok");
    expect(mockLookup).not.toHaveBeenCalled();
    expect(hits).toEqual([`127.0.0.1:${port}|/literal`]);

    await expect(
      safeFetchText(`http://127.0.0.1:${port}/literal`, { signal: AbortSignal.timeout(5_000) }),
    ).rejects.toThrow(/loopback target is not allowed/);
    expect(hits).toHaveLength(1);
  });
});
