/**
 * @file policy-sections
 * @description Prompt notes for MCP, skill, and orchestration policies.
 *
 * Responsibilities:
 * - Render fail-closed policy lines for mcp/skill/orchestration selections,
 *   naming only tools actually registered for the run
 * - Keep bodies generic (skill runbook text arrives via the execution context)
 *
 * Unknown policy tokens fail closed to the documented defaults (off/direct/on_demand
 * handling lives with the callers); these helpers only render known tokens.
 */

const MCP_FILESYSTEM_TOOLS = ["mcp__fs_list", "mcp__fs_read"] as const;

/**
 * MCP attachment note. Only names present in `toolNames` (the run's registered
 * set) are announced: a nested run or explicit allowlist that lacks a server
 * tool must not be told it is attached. Empty when off/unknown or nothing from
 * the policy's servers is registered.
 */
export function mcpPolicyNote(policy: string | null | undefined, toolNames: ReadonlySet<string>): string {
  if (policy !== "fs" && policy !== "full") return "";
  const filesystemTools = MCP_FILESYSTEM_TOOLS.filter((name) => toolNames.has(name));
  const fetchTools = policy === "full" && toolNames.has("mcp__fetch_url") ? ["mcp__fetch_url"] : [];
  if (filesystemTools.length === 0 && fetchTools.length === 0) return "";
  const serverNames = [
    filesystemTools.length > 0 ? "filesystem" : "",
    fetchTools.length > 0 ? "fetch" : "",
  ].filter((name) => name !== "");
  const names = [...filesystemTools, ...fetchTools];
  return `\n\n[MCP: ${serverNames.join(" + ")} server${serverNames.length > 1 ? "s" : ""} attached (${names.join(", ")}). Prefer MCP tools when they suffice; builtins remain available.]`;
}

/**
 * Skill policy note. "off" only tells the model skills are disabled when the
 * skill tool is actually absent; "preloaded" only points at the preloaded block
 * when it was mounted. Empty for on_demand/unknown.
 */
export function skillPolicyNote(
  policy: string | null | undefined,
  toolNames: ReadonlySet<string>,
  preloaded = false,
): string {
  if (policy === "off") {
    if (toolNames.has("skill")) return "";
    return "\n\n[Skills disabled for this run: do not call the skill tool; work from the base prompt only.]";
  }
  if (policy === "preloaded") {
    // The note mentions the skill tool; emit it only when the run both mounted
    // the preloaded block and registered that tool.
    if (!preloaded || !toolNames.has("skill")) return "";
    return "\n\n[Skills preloaded below: runbooks are already in context; do not re-read them via the skill tool unless you need a workspace override.]";
  }
  return "";
}

/**
 * Orchestration discipline note (empty for direct). The discipline names a
 * tool; the note is emitted only when that tool is registered, so read-only or
 * delegated runs are never told to call a tool they do not have.
 */
export function orchestrationNote(mode: string | null | undefined, toolNames: ReadonlySet<string>): string {
  if (mode === "plan_first" && toolNames.has("plan")) {
    return "\n\n[Discipline: plan-first. Call the plan tool (propose) before editing code, then execute the recorded plan.]";
  }
  if (mode === "goal_first" && toolNames.has("goal")) {
    return "\n\n[Discipline: goal-first. Call the goal tool (set) with the objective and done criteria first, then execute toward it.]";
  }
  return "";
}
