/**
 * @file tool-batch
 * @description Shared driver tool-batch executor for neutral-transcript backends.
 *
 * Responsibilities:
 * - Collect prior tool names for context
 * - Run tool calls sequentially in request order, emitting action/observation events
 * - Append LlmToolMessage results for the caller's message list
 *
 * LangChain-free; used by the native driver and the autogen/crewai backends.
 */

import type {
  ArenaEvent,
  LlmAssistantMessage,
  LlmMessage,
  LlmToolMessage,
  ToolExecutionResult,
} from "@agentprism/contracts";
import { OBSERVATION_MAX_CHARS, sanitizeErrorMessage } from "@agentprism/contracts";
import { blockedToolMessageContent, injectToolResultReminder, type AgentExecutionContext } from "@agentprism/harness";
import { eventOf, emitToolOutcomeEvents, normalizeActionArgs, canonicalToolName } from "./event-translation.js";

/**
 * Type guard for the tool-message half of `executeToolCalls`' output, so every
 * caller splits the yielded union the same way.
 */
export function isToolBatchMessage(item: ArenaEvent | LlmToolMessage): item is LlmToolMessage {
  return "role" in item && item.role === "tool";
}

/**
 * Collects tool names already used in the message history. Call BEFORE pushing
 * the current response onto the list so its own tool names stay out of the result.
 */
export function collectPriorToolNames(messages: LlmMessage[]): string[] {
  const names: string[] = [];
  for (const message of messages) {
    if (message.role !== "assistant" || message.toolCalls === undefined) continue;
    for (const call of message.toolCalls) names.push(call.name);
  }
  return names;
}

/**
 * Executes a batch of toolCalls: emits Arena events and yields LlmToolMessages.
 *
 * Timing contract: `priorToolNames` must be collected from the message list
 * BEFORE the caller pushes `response` onto it — the drift guard must not see
 * the current call's own tool names as prior history (see collectPriorToolNames;
 * every neutral-transcript loop follows this order).
 */
export async function* executeToolCalls(
  context: AgentExecutionContext,
  response: LlmAssistantMessage,
  question: string,
  priorToolNames: string[],
  stats: { step: number; turns: number; toolCalls: number },
): AsyncGenerator<ArenaEvent | LlmToolMessage> {
  const { config, workspace, tools } = context;
  const label = config.label;
  const workspaceName = workspace.name;

  for (const call of response.toolCalls ?? []) {
    const name = canonicalToolName(tools.names, call.name);
    const args = call.args;
    if (!tools.names.has(name)) {
      yield {
        role: "tool",
        content: injectToolResultReminder(`Error: tool ${name} is not authorized`, question),
        toolCallId: call.id,
        name,
      };
      continue;
    }
    const blocked = blockedToolMessageContent(question, name, args, priorToolNames, context.config.harness);
    if (blocked !== null) {
      yield { role: "tool", content: blocked, toolCallId: call.id, name };
      continue;
    }
    stats.toolCalls += 1;
    stats.step += 1;
    yield eventOf({ type: "action", pipeline: label, step: stats.step, tool: name, args: normalizeActionArgs(name, args), workspace: workspaceName });

    let execution: ToolExecutionResult;
    try {
      execution = await tools.execute(name, args, { signal: context.signal });
    } catch (error) {
      if ((error as Error)?.name === "AbortError") throw error;
      execution = {
        result: `Error: tool ${name} failed: ${sanitizeErrorMessage(error)}`,
        fileDiff: null,
        ok: false,
        code: "workspace_error",
      };
    }
    const { result, fileDiff } = execution;
    for (const event of emitToolOutcomeEvents(label, workspaceName, stats.step, name, { result, fileDiff })) {
      yield event;
    }
    stats.step += 1;
    yield eventOf({
      type: "observation",
      pipeline: label,
      step: stats.step,
      result: result.slice(0, OBSERVATION_MAX_CHARS),
      // The structured verdict travels with the result so scoring does not have to
      // guess from the text.
      ok: execution.ok,
      workspace: workspaceName,
    });

    // Only the model-facing ToolMessage gets the task anchor; the observation
    // event above keeps the raw outcome for logs and scoring.
    yield { role: "tool", content: injectToolResultReminder(result, question), toolCallId: call.id, name };
  }
}
