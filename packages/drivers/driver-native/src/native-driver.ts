/**
 * @file native-driver
 * @description In-house agent loop: call model, run tools, repeat.
 *
 * Responsibilities:
 * - Drive the native main loop over context.llm (LlmAdapter) and LlmMessage[]
 * - Gate tool binding per reasoning phase via the reasoning state machine
 *
 * No LangChain types in this driver.
 */

import type { AgentDriver, ArenaEvent, LlmAssistantMessage, LlmMessage } from "@agentprism/contracts";
import {
  PIPELINE_BANNER_PREFIX,
  arenaErrorEvent,
  completeEvent,
  sanitizeErrorMessage,
  tokenUpdateEvent,
} from "@agentprism/contracts";
import { buildMetrics } from "@agentprism/telemetry";
import {
  buildInitialMessages,
  buildSystemUser,
  createColumnSnippetRetriever,
  type AgentExecutionContext,
} from "@agentprism/harness";
import { afterLlm, createReasoningState, isFinished } from "./reasoning-state.js";
import { runSelfConsistencyLoop } from "./self-consistency.js";
import { eventOf, formatCapabilityPluginIds, StepBudgetExhaustedError, stepBudgetFor, totWidth } from "@agentprism/driver-run-support";
import { collectPriorToolNames, executeToolCalls, isToolBatchMessage } from "./tool-batch.js";
import { streamLlmTurn } from "./stream-turn.js";

function isAssistantMessage(item: ArenaEvent | LlmAssistantMessage): item is LlmAssistantMessage {
  return "role" in item && item.role === "assistant";
}

/** Native Driver: in-house agent main loop on LlmAdapter. */
export class NativeDriver implements AgentDriver {
  readonly frameworkId = "native";
  readonly displayName = "Native Agent";

  async *run(context: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
    const { config, tracker, workspace } = context;
    const label = config.label;
    const workspaceName = workspace.name;
    const started = context.clock.now();
    const stats = { step: 0, turns: 0, toolCalls: 0 };

    try {
      yield* this.runLoop(context, { label, workspaceName, started, stats });
    } catch (error) {
      // Cancellation is not a column failure: the abort error leaves untouched, exactly
      // like every other backend's abort path (agent-execution owns the cancelled
      // terminal), so a stopped column never emits a stale error event.
      if ((error as Error)?.name === "AbortError") throw error;
      // Server-side detail log; the client-facing event stays sanitized. Converging
      // here (instead of letting the throw escape) keeps the harness retry loop alive:
      // verification/loop.ts only retries after seeing error + complete(false).
      console.error(`[native-driver] column "${label}" failed:`, error);
      yield arenaErrorEvent({
        pipeline: label,
        workspace: workspaceName,
        message: error instanceof StepBudgetExhaustedError ? error.message : sanitizeErrorMessage(error),
        turn: context.turn,
        timestamp: context.clock.now(),
        agentId: context.identity.agentId,
      });
      yield completeEvent({
        pipeline: label,
        workspace: workspaceName,
        metrics: buildMetrics(tracker, {
          success: false,
          durationMs: context.clock.now() - started,
          toolCalls: stats.toolCalls,
          steps: stats.turns,
        }),
        token_stats: tracker.asDict(),
        turn: context.turn,
        runId: context.identity.runId,
        agentId: context.identity.agentId,
        timestamp: context.clock.now(),
      });
    }
  }

  /** The main loop; any throw propagates to `run`'s catch above. */
  private async *runLoop(
    context: AgentExecutionContext,
    progress: { label: string; workspaceName: string; started: number; stats: { step: number; turns: number; toolCalls: number } },
  ): AsyncGenerator<ArenaEvent> {
    const { config, question, history, tracker, workspace } = context;
    const { label, workspaceName, started, stats } = progress;
    const reasoning = createReasoningState(config.reasoning, { totWidth: totWidth() });
    const retrieveSnippets = createColumnSnippetRetriever(context.rag, workspace);
    const toolDefinitions = context.tools.registry.listDefinitions();

    const { system, user } = buildSystemUser(context);
    tracker.seedPrompt(system, user);
    yield tokenUpdateEvent({ pipeline: label, token_stats: tracker.asDict(), workspace: workspaceName });
    yield eventOf({
      type: "thought",
      pipeline: label,
      step: 0,
      content:
        `${PIPELINE_BANNER_PREFIX.native} reasoning=${config.reasoning} · prompt=${config.prompt_profile} · ` +
        `context=${config.context} · harness=${config.harness} · ` +
        `temp=${config.temperature} · model=${config.model_id} · ` +
        `max_steps=${config.max_steps} · toolset=${config.toolset} · ` +
        `mcp=${String((config as Record<string, unknown>)["mcp_policy"] ?? "off")} · ` +
        `skill=${String((config as Record<string, unknown>)["skill_policy"] ?? "on_demand")} · ` +
        `orchestration=${String((config as Record<string, unknown>)["orchestration"] ?? "direct")} · ` +
        `history_mode=${String((config as Record<string, unknown>)["history_mode"] ?? "minimal")} · ` +
        formatCapabilityPluginIds(config),
      workspace: workspaceName,
    });

    const messages: LlmMessage[] = buildInitialMessages(system, user, history);
    // An unlimited budget keeps the loop running until the model stops calling
    // tools, the run is aborted, or a call times out.
    const maxSteps = stepBudgetFor(config.max_steps);

    if (config.reasoning === "self_consistency") {
      // N independent react attempts (fresh message lists) then a majority vote;
      // the complete/metrics tail below is shared with the single-run path.
      const budgetExhausted = yield* runSelfConsistencyLoop({
        context,
        system,
        user,
        history,
        maxSteps,
        stats,
        retrieveSnippets,
        toolDefinitions,
      });
      if (budgetExhausted) throw new StepBudgetExhaustedError(config.max_steps);
    } else {
      while (stats.turns < maxSteps && !isFinished(reasoning)) {
        let response: LlmAssistantMessage | null = null;
        for await (const item of streamLlmTurn(
          context,
          messages,
          reasoning,
          stats,
          retrieveSnippets,
          toolDefinitions,
        )) {
          if (isAssistantMessage(item)) {
            response = item;
          } else {
            yield item;
          }
        }
        if (response === null) break;

        const priorToolNames = collectPriorToolNames(messages);
        messages.push(response);
        const hadTools = (response.toolCalls ?? []).length > 0;

        if (!hadTools) {
          afterLlm(reasoning, response, false);
          continue;
        }
        for await (const item of executeToolCalls(context, response, question, priorToolNames, stats)) {
          if (isToolBatchMessage(item)) {
            messages.push(item);
          } else {
            yield item;
          }
        }
        afterLlm(reasoning, response, true);
      }
      if (!isFinished(reasoning) && stats.turns >= maxSteps) {
        throw new StepBudgetExhaustedError(config.max_steps);
      }
    }

    yield completeEvent({
      pipeline: label,
      workspace: workspaceName,
      metrics: buildMetrics(tracker, {
        success: true,
        durationMs: context.clock.now() - started,
        toolCalls: stats.toolCalls,
        steps: stats.turns,
      }),
      token_stats: tracker.asDict(),
      turn: context.turn,
      runId: context.identity.runId,
      agentId: context.identity.agentId,
      timestamp: context.clock.now(),
    });
  }
}
