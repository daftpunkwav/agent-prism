/**
 * @file safe-fetch policy tests
 * @description Drives the SSRF-guarded fetch loop over mocked DNS and fetch.
 *
 * Responsibilities:
 * - Pin string-level URL validation and DNS-rebinding rejection per resolved hop
 * - Pin manual redirect following with per-hop re-validation and the loop ceiling
 * - Pin the capped body reader: truncation, abort release, and the null-body fallback
 *
 * No network access: global fetch and node:dns/promises are mocked, responses
 * are real Response objects so the streaming reader path runs for real.
 */

import { beforeEach, afterEach, describe, expect, it, vi, type Mock } from "vitest";
import { lookup } from "node:dns/promises";
import { fetch as undiciFetch } from "undici";
import { UrlValidationError } from "@agentprism/contracts";
import { safeFetchText } from "@agentprism/tool-builtins";
import { SAFE_FETCH_MAX_REDIRECTS } from "../src/definitions/safe-fetch.js";

vi.mock("node:dns/promises", () => ({ lookup: vi.fn() }));
// Keep the real Agent (the dispatcher under test) and stub only the network call.
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  return { ...actual, fetch: vi.fn() };
});

const mockLookup = vi.mocked(lookup);
// Global Response mocks are runtime-compatible with undici's Response type.
const mockFetch = vi.mocked(undiciFetch) as unknown as Mock;

/** A lookup stub returning the given addresses for every hostname. */
function resolvesTo(...addresses: string[]): void {
  mockLookup.mockResolvedValue(addresses.map((address) => ({ address, family: 4 })) as never);
}

const RESPONSE_HEADERS = { "content-type": "text/plain" };

describe("safeFetchText", () => {
  beforeEach(() => {
    mockLookup.mockReset();
    resolvesTo("93.184.216.34"); // public IP: passes the resolved-address guard
    mockFetch.mockReset();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("rejects non-http URL schemes before any fetch", async () => {
    await expect(
      safeFetchText("ftp://example.com/file", { signal: new AbortController().signal }),
    ).rejects.toThrow(UrlValidationError);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("reads a successful body through the streaming reader", async () => {
    mockFetch.mockResolvedValue(new Response("hello world", { status: 200, headers: RESPONSE_HEADERS }) as never);
    const { response, text } = await safeFetchText("https://example.com/", { signal: new AbortController().signal });
    expect(response.status).toBe(200);
    expect(text).toBe("hello world");
    // The request rides a dedicated dispatcher pinned to validated addresses.
    expect(mockFetch).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ dispatcher: expect.anything(), redirect: "manual" }),
    );
  });

  it("falls back to response.text() when the body is not a stream", async () => {
    const bare = { ok: true, status: 200, body: null, text: async () => "fallback body" } as unknown as Response;
    mockFetch.mockResolvedValue(bare as never);
    const { text } = await safeFetchText("https://example.com/", { signal: new AbortController().signal });
    expect(text).toBe("fallback body");
  });

  it("caps the streamed body at maxChars and cancels the download", async () => {
    mockFetch.mockResolvedValue(
      new Response("a".repeat(1000), { status: 200, headers: RESPONSE_HEADERS }) as never,
    );
    const { text } = await safeFetchText("https://example.com/", {
      signal: new AbortController().signal,
      maxChars: 16,
    });
    expect(text).toHaveLength(16);
  });

  it("releases the download when the signal aborts mid-read", async () => {
    mockFetch.mockResolvedValue(
      new Response("partial", { status: 200, headers: RESPONSE_HEADERS }) as never,
    );
    const controller = new AbortController();
    controller.abort();
    const { text } = await safeFetchText("https://example.com/", { signal: controller.signal });
    expect(text).toBe("partial");
  });

  it("rejects when a name host resolves into a forbidden range (DNS rebinding)", async () => {
    resolvesTo("10.0.0.5");
    await expect(
      safeFetchText("https://example.com/", { signal: new AbortController().signal }),
    ).rejects.toThrow(/resolves to a forbidden address/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("follows redirects and re-validates the DNS answer of every hop", async () => {
    mockFetch
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://example.com/next" } }))
      .mockResolvedValueOnce(new Response("after redirect", { status: 200, headers: RESPONSE_HEADERS }));
    const { response, text } = await safeFetchText("https://example.com/old", {
      signal: new AbortController().signal,
    });
    expect(text).toBe("after redirect");
    expect(response.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockLookup).toHaveBeenCalledTimes(2);
  });

  it("rejects a redirect whose target is a forbidden IP literal", async () => {
    mockFetch.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "http://10.0.0.9/secret" } }) as never,
    );
    await expect(
      safeFetchText("https://example.com/old", { signal: new AbortController().signal }),
    ).rejects.toThrow(UrlValidationError);
  });

  it("fails after exceeding the redirect ceiling", async () => {
    mockFetch.mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "https://example.com/loop" } }) as never,
    );
    await expect(
      safeFetchText("https://example.com/start", { signal: new AbortController().signal }),
    ).rejects.toThrow(`url exceeded ${SAFE_FETCH_MAX_REDIRECTS} redirects`);
    expect(mockFetch).toHaveBeenCalledTimes(SAFE_FETCH_MAX_REDIRECTS + 1);
  });

  it("returns a location-less 3xx as a terminal empty-body response", async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 304 }) as never);
    const { response, text } = await safeFetchText("https://example.com/", { signal: new AbortController().signal });
    expect(response.status).toBe(304);
    expect(text).toBe("");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("returns non-2xx/3xx responses untouched with an empty body", async () => {
    mockFetch.mockResolvedValue(new Response("nope", { status: 500 }) as never);
    const { response, text } = await safeFetchText("https://example.com/", { signal: new AbortController().signal });
    expect(response.status).toBe(500);
    expect(text).toBe("");
  });

  it("fails closed when DNS lookup fails instead of fetching", async () => {
    mockLookup.mockRejectedValue(new Error("getaddrinfo ENOTFOUND"));
    mockFetch.mockRejectedValue(new Error("getaddrinfo ENOTFOUND example.com"));
    await expect(
      safeFetchText("https://missing.invalid/", { signal: new AbortController().signal }),
    ).rejects.toThrow(/could not be resolved: missing\.invalid/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("denies loopback targets by default without touching DNS or the network", async () => {
    for (const url of ["http://127.0.0.1:8080/", "http://localhost:8080/", "https://[::1]/"]) {
      await expect(
        safeFetchText(url, { signal: new AbortController().signal }),
      ).rejects.toThrow(/loopback target is not allowed/);
    }
    expect(mockLookup).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("validates a public IPv6 literal without DNS and pins the literal", async () => {
    mockFetch.mockResolvedValue(new Response("v6 ok", { status: 200, headers: RESPONSE_HEADERS }) as never);
    const { text } = await safeFetchText("https://[2606:4700::1111]/", { signal: new AbortController().signal });
    expect(text).toBe("v6 ok");
    expect(mockLookup).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("denies a name host that resolves to loopback unless the operator opted in", async () => {
    resolvesTo("127.0.0.1");
    await expect(
      safeFetchText("https://example.com/", { signal: new AbortController().signal }),
    ).rejects.toThrow(/resolves to a loopback address/);
    expect(mockFetch).not.toHaveBeenCalled();

    mockFetch.mockResolvedValue(new Response("local body", { status: 200, headers: RESPONSE_HEADERS }) as never);
    const { text } = await safeFetchText("https://example.com/", {
      signal: new AbortController().signal,
      policy: { allowLoopback: true },
    });
    expect(text).toBe("local body");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("rejects an empty DNS answer fail-closed", async () => {
    mockLookup.mockResolvedValue([] as never);
    await expect(
      safeFetchText("https://example.com/", { signal: new AbortController().signal }),
    ).rejects.toThrow(/resolved to no addresses/);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
