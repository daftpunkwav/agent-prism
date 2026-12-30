/**
 * @file tool-mcp/text-bound
 * @description Bounded model-facing MCP text with head and tail pruning.
 *
 * Responsibilities:
 * - Cap model-facing MCP payloads in characters, keeping head and tail context
 * - Share the bound between in-process capability servers and the remote bridge
 *
 * The cap is character-based and deterministic (no hashing, no file spills):
 * it bounds untrusted MCP payloads before they reach the model context.
 */

/** Default inline cap in characters (16 KiB of ASCII), matching the fs read cap. */
export const MAX_MCP_TEXT_CHARS = 16 * 1024;

/**
 * Caps text to max characters, keeping a head and a tail with a middle-prune marker.
 * @param text Text to bound.
 * @param max Maximum characters returned.
 * @returns The original text when it fits; otherwise the bounded form.
 */
export function boundMcpText(text: string, max: number = MAX_MCP_TEXT_CHARS): string {
  if (text.length <= max) return text;
  const tail = Math.min(2048, Math.floor(max / 5));
  const marker = `\n…[mcp middle pruned: ${text.length} chars]…\n`;
  const head = max - tail - marker.length;
  if (head <= 0) return `${text.slice(0, max)}\n…(truncated)`;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}
