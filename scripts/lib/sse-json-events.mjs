/**
 * @file sse-json-events
 * @description Shared server-sent-events reader for the command-line runners.
 *
 * Responsibilities:
 * - POST a JSON body to an SSE endpoint and dispatch each parsed `data:` item
 * - Preserve the abort signal, error status text, and [DONE] guard
 *
 * Constraints:
 * - Scripts-only helper: no application imports, no state beyond one request.
 */

/**
 * Posts a JSON body and dispatches every parsed SSE data item to `onEvent`.
 *
 * @param {object} options
 * @param {string} options.url
 * @param {unknown} options.body
 * @param {string} options.label Error prefix for HTTP/stream failures.
 * @param {AbortSignal} [options.signal]
 * @param {(item: unknown) => void} options.onEvent
 * @returns {Promise<void>}
 */
export async function postSseJson({ url, body, label, signal, onEvent }) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok || !res.body) {
    const text = await res.text();
    throw new Error(`${label} failed: HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop() ?? "";
    for (const block of blocks) {
      for (const line of block.split("\n")) {
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "" || payload === "[DONE]") continue;
        onEvent(JSON.parse(payload));
      }
    }
  }
}
