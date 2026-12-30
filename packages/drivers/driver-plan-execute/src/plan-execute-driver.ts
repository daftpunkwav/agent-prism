/**
 * @file plan-execute-driver
 * @description Plan-Execute framework driver: planner pass then executor loop.
 *
 * Responsibilities:
 * - Run one tool-free planner call producing numbered steps
 * - Execute a ReAct executor loop pinned to the plan with bounded replans
 * - Translate turns/tools into the shared ArenaEvent stream
 *
 * Verification retries are owned by runVerificationLoop outside drivers.
 * Planner deliberation rides `reflect` events so answer extraction (which
 * prefers the last thought) never mistakes the plan for the final answer.
 */

import type {
  AgentDriver,
  ArenaEvent,
  LlmAssistantMessage,
  LlmMessage,
} from "@agentprism/contracts";
import {
  PIPELINE_BANNER_PREFIX,
  arenaErrorEvent,
  completeEvent,
  sanitizeErrorMessage,
  tokenUpdateEvent,
} from "@agentprism/contracts";
import {
  applyContextPipeline,
  buildInitialMessages,
  buildSystemUser,
  createColumnSnippetRetriever,
  recordAdapterUsage,
  type AgentExecutionContext,
} from "@agentprism/harness";
import { buildMetrics } from "@agentprism/telemetry";
import {
  collectPriorToolNames,
  executeToolCalls,
  isToolBatchMessage,
  eventOf,
  formatCapabilityPluginIds,
  parseScoreVerdict,
  StepBudgetExhaustedError,
  stepBudgetFor,
  totWidth,
} from "@agentprism/driver-run-support";
import {
  COT_PLAN_SUFFIX,
  DIRECT_PLAN_SUFFIX,
  PLAN_PHASE_SUFFIX,
  REPLAN_INSTRUCTION,
  agreedPlanMount,
  planBranchPrompt,
  planScorePrompt,
  revisedPlanMount,
} from "./prompts.js";

/** Executor state: consecutive tool-free turns plus remaining replan budgets. */
interface ExecutorState {
  quietTurns: number;
  replansLeft: number;
}

/** Replan budgets by reasoning mode (mirrors the native reflexion retry allowance). */
export function replanBudgetFor(reasoning: string): number {
  return reasoning === "reflexion" ? 2 : 1;
}

function invalidPlannerReply(detail: string): Error {
  const error = new Error(detail);
  error.name = "PlannerResponseError";
  return error;
}

async function invokePlanner(
  context: AgentExecutionContext,
  system: string,
  user: string,
  stats: { step: number; turns: number; toolCalls: number },
  maxSteps: number,
): Promise<string> {
  if (stats.turns >= maxSteps) throw new StepBudgetExhaustedError(context.config.max_steps);
  stats.turns += 1;
  const prepared = applyContextPipeline(
    [
      { role: "system", content: `${system}${PLAN_PHASE_SUFFIX}` },
      { role: "user", content: user },
    ],
    context.config.context,
    { analytics: context.contextAnalytics, ...context.contextTuning },
  );
  const result = await context.llm.invoke(prepared, { signal: context.signal });
  // Every planner call (1 direct, or width×2 under tot) is a real model call and
  // lands in the token ledger, exactly like the streamed executor turns.
  recordAdapterUsage(result.usage, context.tracker);
  return result.text.trim();
}

/**
 * Planner pass, shaped by the reasoning mode: react plans directly, cot_tool
 * reasons through the approach first, tot branches for real (totWidth
 * independent candidate calls, each scored by its own call, argmax winner),
 * reflexion plans directly (its budget shows up as extra replans instead).
 */
async function plannerPass(
  context: AgentExecutionContext,
  system: string,
  user: string,
  stats: { step: number; turns: number; toolCalls: number },
  maxSteps: number,
): Promise<string> {
  const reasoning = context.config.reasoning;
  const invoke = (prompt: string): Promise<string> => invokePlanner(context, system, prompt, stats, maxSteps);
  if (reasoning === "tot") {
    const width = totWidth();
    const candidates: string[] = [];
    for (let index = 0; index < width; index += 1) {
      const candidate = (await invoke(`${user}${planBranchPrompt(index, width)}`)).trim();
      if (candidate !== "") candidates.push(candidate);
    }
    if (candidates.length === 0) throw invalidPlannerReply("planner returned no candidate plans");
    const scores: number[] = [];
    for (const candidate of candidates) {
      const verdict = await invoke(planScorePrompt(user, candidate));
      const score = parseScoreVerdict(verdict);
      if (score === null) throw invalidPlannerReply("planner score reply was not parseable");
      scores.push(score);
    }
    let best = 0;
    for (let index = 1; index < scores.length; index += 1) {
      if ((scores[index] ?? 0) > (scores[best] ?? 0)) best = index;
    }
    return candidates[best] ?? "";
  }
  if (reasoning === "cot_tool") {
    const plan = (await invoke(`${user}${COT_PLAN_SUFFIX}`)).trim();
    if (plan === "") throw invalidPlannerReply("planner returned an empty plan");
    return plan;
  }
  const plan = (await invoke(`${user}${DIRECT_PLAN_SUFFIX}`)).trim();
  if (plan === "") throw invalidPlannerReply("planner returned an empty plan");
  return plan;
}

/** Streams one executor turn; yields events plus the completed assistant message. */
async function* streamExecutorTurn(
  context: AgentExecutionContext,
  messages: LlmMessage[],
  stats: { step: number; turns: number; toolCalls: number },
  retrieveSnippets: (query: string) => string,
): AsyncGenerator<ArenaEvent | LlmAssistantMessage> {
  const { config, workspace } = context;
  const label = config.label;
  const workspaceName = workspace.name;
  const prepared = applyContextPipeline(messages, config.context, {
    retrieveSnippets,
    analytics: context.contextAnalytics,
    ...context.contextTuning,
  });
  const definitions = context.tools.registry.listDefinitions();
  stats.step += 1;
  stats.turns += 1;
  const streamStep = stats.step;
  yield eventOf({ type: "step_start", pipeline: label, step: streamStep, content: "", workspace: workspaceName });
  let text = "";
  const toolCalls: NonNullable<LlmAssistantMessage["toolCalls"]> = [];
  for await (const part of context.llm.stream(prepared, {
    tools: definitions.length > 0 ? definitions : undefined,
    signal: context.signal,
  })) {
    // Provider usage rides the adapter stream's final part, not a text or tool part.
    if (part.usage !== undefined) recordAdapterUsage(part.usage, context.tracker);
    if (part.thinking !== undefined && part.thinking !== "") {
      yield eventOf({ type: "thinking", pipeline: label, step: streamStep, content: part.thinking, workspace: workspaceName });
    }
    if (part.text !== undefined && part.text !== "") {
      text += part.text;
      yield eventOf({ type: "thought_delta", pipeline: label, step: streamStep, content: part.text, workspace: workspaceName });
    }
    if (part.toolCalls !== undefined && part.toolCalls.length > 0) toolCalls.push(...part.toolCalls);
  }
  yield eventOf({ type: "thought_end", pipeline: label, step: streamStep, content: "", workspace: workspaceName });
  yield { role: "assistant", content: text, toolCalls: toolCalls.length > 0 ? toolCalls : undefined };
}

function isAssistantMessage(item: ArenaEvent | LlmAssistantMessage): item is LlmAssistantMessage {
  return "role" in item && item.role === "assistant";
}

/** Plan-Execute driver: planner pass then a plan-pinned executor ReAct loop. */
export class PlanExecuteDriver implements AgentDriver {
  readonly frameworkId = "plan_execute";
  readonly displayName = "Plan-Execute";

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
      console.error(`[plan-execute-driver] column "${label}" failed:`, error);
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

  /** The planner + executor body; any throw propagates to `run`'s catch above. */
  private async *runLoop(
    context: AgentExecutionContext,
    progress: { label: string; workspaceName: string; started: number; stats: { step: number; turns: number; toolCalls: number } },
  ): AsyncGenerator<ArenaEvent> {
    const { config, question, history, tracker, workspace } = context;
    const { label, workspaceName, started, stats } = progress;
    const retrieveSnippets = createColumnSnippetRetriever(context.rag, workspace);
    const { system, user } = buildSystemUser(context);
    tracker.seedPrompt(system, user);
    yield tokenUpdateEvent({ pipeline: label, token_stats: tracker.asDict(), workspace: workspaceName });
    yield eventOf({
      type: "thought",
      pipeline: label,
      step: 0,
      content:
        `${PIPELINE_BANNER_PREFIX.plan_execute} planner+executor · reasoning=${config.reasoning} · prompt=${config.prompt_profile} · ` +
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

    const maxSteps = stepBudgetFor(config.max_steps);
    let plan = "";
    plan = await plannerPass(context, system, user, stats, maxSteps);
    const state: ExecutorState = { quietTurns: 0, replansLeft: replanBudgetFor(config.reasoning) };
    const messages: LlmMessage[] = buildInitialMessages(
      system,
      plan === "" ? user : `${user}\n\n${agreedPlanMount(plan)}`,
      history,
    );
    if (plan !== "") {
      yield eventOf({ type: "reflect", pipeline: label, step: 0, content: `[Plan-Execute plan]\n${plan}`, workspace: workspaceName });
    }

    let finishedNaturally = false;
    while (stats.turns < maxSteps) {
      let response: LlmAssistantMessage | null = null;
      for await (const item of streamExecutorTurn(context, messages, stats, retrieveSnippets)) {
        if (isAssistantMessage(item)) response = item;
        else yield item;
      }
      if (response === null) break;
      // Collect the drift-guard history BEFORE pushing this response: the guard must
      // not see the current batch's own tool names as prior history (see tool-batch.ts).
      const priorToolNames = collectPriorToolNames(messages);
      messages.push(response);
      const hadTools = (response.toolCalls ?? []).length > 0;
      if (!hadTools) {
        state.quietTurns += 1;
        if (state.quietTurns >= 2 && state.replansLeft > 0) {
          state.replansLeft -= 1;
          if (stats.turns >= maxSteps) throw new StepBudgetExhaustedError(config.max_steps);
          stats.turns += 1;
          const replanned = await context.llm.invoke(
            applyContextPipeline(
              [...messages, { role: "user", content: REPLAN_INSTRUCTION }],
              config.context,
              { retrieveSnippets, analytics: context.contextAnalytics, ...context.contextTuning },
            ),
            { signal: context.signal },
          );
          recordAdapterUsage(replanned.usage, context.tracker);
          const revised = replanned.text.trim();
          if (revised === "") {
            const error = new Error("replan returned an empty plan");
            error.name = "PlannerResponseError";
            throw error;
          }
          plan = revised;
          messages.push({ role: "user", content: revisedPlanMount(revised) });
          yield eventOf({ type: "reflect", pipeline: label, step: stats.step, content: `[Plan-Execute replan]\n${revised}`, workspace: workspaceName });
          state.quietTurns = 0;
          continue;
        }
        if (state.quietTurns >= 3) {
          finishedNaturally = true;
          break;
        }
        continue;
      }
      state.quietTurns = 0;
      // Shared batch executor (same authorization, drift guard, outcome events, and
      // error convergence as every other backend).
      for await (const item of executeToolCalls(context, response, question, priorToolNames, stats)) {
        if (isToolBatchMessage(item)) messages.push(item);
        else yield item;
      }
    }
    if (!finishedNaturally && stats.turns >= maxSteps) {
      throw new StepBudgetExhaustedError(config.max_steps);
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
