/**
 * @file tools/safe-fetch
 * @description SSRF-guarded fetch shared by web_fetch and the MCP fetch server.
 *
 * Responsibilities:
 * - Validate the URL (scheme + host) and re-validate every DNS-resolved address
 * - Pin the validated addresses at connect time so a second DNS answer cannot
 *   swap the target between the check and the socket
 * - Follow redirects manually, re-validating every hop against the same guards
 * - Read response bodies through a hard char cap (bounded memory)
 * - Resolve the body charset (BOM > header > meta sniff) before decoding
 *
 * Single source for outbound fetch policy: the string-level check cannot see
 * DNS rebinding, and redirect:"follow" would bypass any first-hop check, so
 * every fetch goes through this loop instead of a bare global fetch.
 */

import { lookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import type { LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { assertResolvedIpAllowed, UrlValidationError, validateFetchUrl, type FetchAddressPolicy } from "@agentprism/contracts";

/** Redirect hops allowed before the fetch fails; every hop is re-validated. */
export const SAFE_FETCH_MAX_REDIRECTS = 5;
/** Raw body cap in chars; bounds memory before any caller-side truncation. */
export const SAFE_FETCH_MAX_CHARS = 512 * 1024;
/** Bytes inspected for a charset declaration (BOM, meta tag, XML declaration). */
export const CHARSET_SNIFF_BYTES = 2048;

/** Result of a guarded fetch: the final response plus its capped body text. */
export interface SafeFetchResult {
  response: Response;
  /** Response body, read through the char cap (empty for unread responses). */
  text: string;
}

export interface SafeFetchOptions {
  signal: AbortSignal;
  headers?: Record<string, string>;
  /** Raw body cap in chars (default SAFE_FETCH_MAX_CHARS). */
  maxChars?: number;
  /**
   * Model-fetch address policy. Absent or empty keeps the fail-closed default:
   * loopback targets are denied unless the operator opted in.
   */
  policy?: FetchAddressPolicy;
}

/**
 * Finds the attribute value declared in the first tag opened by `openMarker`,
 * searching linearly: the body between the marker and the next ">" (what the
 * replaced `<meta[^>]+charset…>` form matched) is matched in isolation, so a
 * prefix with many openers and no attribute can no longer degrade the scan
 * quadratically. The haystack must already be lowercased; the pattern's
 * literals must be lowercase accordingly.
 */
function declaredInFirstTag(lower: string, openMarker: string, attribute: RegExp): string | undefined {
  let pos = 0;
  for (;;) {
    const open = lower.indexOf(openMarker, pos);
    if (open < 0) return undefined;
    pos = open + openMarker.length;
    const bodyEnd = lower.indexOf(">", pos);
    if (bodyEnd < 0) return undefined;
    const match = attribute.exec(lower.slice(pos, bodyEnd));
    if (match !== null) return match[1];
  }
}

/**
 * Resolves the TextDecoder label for a body: BOM first, then the Content-Type
 * charset parameter, then a meta/XML declaration sniffed in the first bytes.
 * Charset declarations are ASCII, so scanning a byte-wise projection of the
 * prefix is safe even when the body itself is encoded in GBK or similar.
 * Unknown or unsupported labels fall back to UTF-8.
 */
export function resolveCharset(contentType: string | null | undefined, prefix: Uint8Array): string {
  if (prefix.length >= 3 && prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf) return "utf-8";
  if (prefix.length >= 2 && prefix[0] === 0xff && prefix[1] === 0xfe) return "utf-16le";
  if (prefix.length >= 2 && prefix[0] === 0xfe && prefix[1] === 0xff) return "utf-16be";
  const fromHeader = /charset\s*=\s*"?([\w-]+)"?/i.exec(contentType ?? "")?.[1];
  if (fromHeader !== undefined) return normalizeCharset(fromHeader);
  let ascii = "";
  for (const byte of prefix.subarray(0, CHARSET_SNIFF_BYTES)) ascii += String.fromCharCode(byte);
  const lower = ascii.toLowerCase();
  const declared =
    declaredInFirstTag(lower, "<meta", /charset\s*=\s*["']?([\w-]+)/) ??
    declaredInFirstTag(lower, "<?xml", /encoding\s*=\s*["']([\w-]+)/);
  return declared === undefined ? "utf-8" : normalizeCharset(declared);
}

/** Validates the label against the runtime's supported encodings; unknown labels fall back to UTF-8. */
function normalizeCharset(label: string): string {
  const candidate = label.trim().toLowerCase();
  try {
    new TextDecoder(candidate);
    return candidate;
  } catch {
    return "utf-8";
  }
}

/**
 * Reads a response body up to maxChars characters, cancelling the download early
 * when the cap is reached. The charset is decided once from the first chunk, then
 * the whole body streams through one decoder, keeping multi-byte sequences that
 * split across chunk boundaries intact. Falls back to response.text() when
 * streaming is unavailable (that path always assumes UTF-8).
 */
export async function readBodyCapped(response: Response, maxChars: number, signal: AbortSignal): Promise<string> {
  const body = response.body;
  if (body === null || typeof body.getReader !== "function") {
    return (await response.text()).slice(0, maxChars);
  }
  const reader = body.getReader();
  try {
    const first = await reader.read();
    if (first.done) return "";
    const prefix = first.value ?? new Uint8Array();
    const decoder = new TextDecoder(resolveCharset(response.headers.get("content-type"), prefix));
    let text = decoder.decode(prefix, { stream: true });
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.length >= maxChars) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (signal.aborted) {
        // Same release as the cap path: a dangling download would pin the socket until GC.
        await reader.cancel().catch(() => {});
        break;
      }
    }
    text += decoder.decode();
    return text.slice(0, maxChars);
  } finally {
    reader.releaseLock();
  }
}

/** One validated connection target; family drives the pinned lookup's answer. */
interface PinnedAddress {
  address: string;
  family: 4 | 6;
}

/** IP literals skip DNS: the URL parser already canonicalized them. */
function literalAddress(url: URL): PinnedAddress | null {
  const host = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
  if (host.includes(":")) return { address: host, family: 6 };
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return { address: host, family: 4 };
  return null;
}

/**
 * Resolves and validates one hop's addresses. Resolution failures fail closed:
 * letting the fetch layer resolve instead would bypass the address guard for a
 * target whose DNS answer was never seen (fail-open on lookup errors).
 */
async function resolveAllowedAddresses(url: URL, policy: FetchAddressPolicy): Promise<PinnedAddress[]> {
  const literal = literalAddress(url);
  if (literal !== null) {
    assertResolvedIpAllowed(literal.address, "url", policy);
    return [literal];
  }
  let resolved: LookupAddress[];
  try {
    resolved = await lookup(url.hostname, { all: true });
  } catch (error) {
    throw new UrlValidationError(
      `url hostname could not be resolved: ${url.hostname} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const addresses: PinnedAddress[] = (Array.isArray(resolved) ? resolved : []).map(({ address, family }) => ({
    address,
    family: family === 6 ? 6 : 4,
  }));
  if (addresses.length === 0) throw new UrlValidationError(`url hostname resolved to no addresses: ${url.hostname}`);
  for (const { address } of addresses) assertResolvedIpAllowed(address, "url", policy);
  return addresses;
}

/**
 * net/tls lookup that answers only the addresses validated for this hop. The
 * connector's own DNS query is never issued, so a short-TTL record cannot flip
 * from a public address (checked) to a private/loopback one (connected).
 */
function pinnedLookup(addresses: readonly PinnedAddress[]): LookupFunction {
  return ((_hostname: string, options: unknown, callback?: unknown) => {
    const done = typeof options === "function" ? options : callback;
    if (typeof done !== "function") return;
    const opts = typeof options === "object" && options !== null ? (options as { all?: boolean; family?: number | string }) : {};
    const family = typeof opts.family === "number" ? opts.family : typeof opts.family === "string" ? Number(opts.family) : 0;
    const matching = family === 0 ? addresses : addresses.filter((entry) => entry.family === family);
    const usable = matching.length > 0 ? matching : addresses;
    if (opts.all === true) (done as (error: null, result: PinnedAddress[]) => void)(null, [...usable]);
    else (done as (error: null, address: string, family: number) => void)(null, usable[0]!.address, usable[0]!.family);
  }) as unknown as LookupFunction;
}

/**
 * Fetches a URL under the SSRF guard: string validation, DNS-resolution
 * re-validation, manual redirects with per-hop re-validation, and a hard body
 * cap. Throws UrlValidationError for policy failures (callers map those to
 * their own tool-result shape); network errors and non-2xx/3xx responses are
 * returned/propagated untouched so callers keep their existing error text.
 */
export async function safeFetchText(rawUrl: string, options: SafeFetchOptions): Promise<SafeFetchResult> {
  const maxChars = options.maxChars ?? SAFE_FETCH_MAX_CHARS;
  const policy = options.policy ?? {};
  let target = validateFetchUrl(rawUrl, "url", policy);
  for (let hop = 0; ; hop += 1) {
    const pinned = await resolveAllowedAddresses(target, policy);
    // One dispatcher per hop: the connector's resolver returns only the
    // addresses validated above, and nothing is pooled across redirect hops.
    const dispatcher = new Agent({ connect: { lookup: pinnedLookup(pinned) } });
    try {
      const response = (await undiciFetch(target, {
        dispatcher,
        signal: options.signal,
        redirect: "manual",
        headers: options.headers,
      })) as unknown as Response;
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch(() => {});
        if (location !== null) {
          if (hop >= SAFE_FETCH_MAX_REDIRECTS) {
            throw new UrlValidationError(`url exceeded ${SAFE_FETCH_MAX_REDIRECTS} redirects`);
          }
          target = validateFetchUrl(new URL(location, target).href, "url", policy);
          continue;
        }
        // 3xx without a location: hand it to the caller as a terminal response.
        return { response, text: "" };
      }
      const text = response.ok ? await readBodyCapped(response, maxChars, options.signal) : "";
      return { response, text };
    } finally {
      // Destroy rather than close: an unread non-2xx body must not keep the
      // dispatcher (and its socket) alive past the return.
      await dispatcher.destroy().catch(() => {});
    }
  }
}
