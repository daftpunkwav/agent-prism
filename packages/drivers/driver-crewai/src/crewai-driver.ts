/**
 * @file crewai-driver
 * @description CrewAI-pattern framework driver: role crew running a task pipeline.
 *
 * Responsibilities:
 * - Pick the runtime per run: the Python framework bridge when the probe finds
 *   an interpreter with the crewai package, the pattern fallback otherwise
 * - Run the sequential task pipeline (research → implement → verify) with role
 *   workers, or the hierarchical process under ARENA_CREWAI_PROCESS=hierarchical
 * - Keep task boundaries and manager delegations on reflect events; worker
 *   thoughts carry the answer (the pipeline ends on the reviewer's turn)
 * - Translate crew work into the shared ArenaEvent stream
 *
 * Faithful-pattern implementation of CrewAI's crew/task/process model on the
 * arena's shared ports (same tools, workspace, telemetry); not vendor code.
 * max_steps budgets every crew LLM call. Verification retries are owned by
 * runVerificationLoop outside drivers. Reflexion grants one extra turn per task.
 */

import type { AgentDriver, ArenaEvent, LlmAssistantMessage, LlmMessage, ToolDefinition } from "@agentprism/contracts";
import {
  ConfigurationError,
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
  eventOf,
  executeToolCalls,
  formatCapabilityPluginIds,
  probeFrameworkRuntime,
  runtimeFromEnv,
  StepBudgetExhaustedError,
  stepBudgetFor,
} from "@agentprism/driver-run-support";
import { bootstrapScriptPath, runCrewaiFrameworkBridge } from "./crewai-bridge.js";
import {
  MANAGER_INSTRUCTION,
  SEQUENTIAL_TASKS,
  CREW_ROLES,
  crewProcess,
  parseManagerAssignment,
  roleByKey,
  roleInstruction,
  type CrewProcess,
  type CrewRole,
} from "./crew.js";
import {
  CREW_FINAL_TASK,
  CREW_PROGRESS_EXPECTED,
  CREW_VERIFY_EXPECTED,
  MANAGER_DONE_TASK,
  TOOL_RESULTS_CONTINUE_NOTE,
  taskOutputNote,
  workerReportsNote,
} from "./prompts.js";

/** Worker turns allowed per sequential task (bounded so one task cannot eat the budget). */
export function taskTurnCapFor(reasoning: string): number {
  return reasoning === "reflexion" ? 4 : 3;
}

/**
 * Fire-and-forget startup prewarm of the runtime probe. The outcome lands in the
 * module-wide probe cache (python-probe.ts), so the first auto-mode run picks the
 * interpreter at zero probe cost instead of awaiting one full framework import on
 * the request path. `ts` pins the pattern fallback, which never probes, so the
 * spawn is skipped. Callers must not await this on a request path; the promise
 * never rejects.
 */
export function prewarmFrameworkRuntime(): Promise<string | null> {
  if (runtimeFromEnv(process.env["ARENA_CREWAI_RUNTIME"]) === "ts") return Promise.resolve(null);
  return probeFrameworkRuntime("crewai");
}

interface DriverStats {
  step: number;
  turns: number;
  toolCalls: number;
}

function isAssistantMessage(item: ArenaEvent | LlmAssistantMessage): item is LlmAssistantMessage {
  return "role" in item && item.role === "assistant";
}

function isToolMessage(
  item: ArenaEvent | { role: string },
): item is { role: "tool"; content: string; toolCallId: string; name?: string } {
  return "role" in item && item.role === "tool";
}

/** Streams one worker turn; yields events plus the completed assistant message. */
async function* streamWorkerTurn(
  context: AgentExecutionContext,
  messages: LlmMessage[],
  stats: DriverStats,
  retrieveSnippets: (query: string) => string,
  toolDefinitions: readonly ToolDefinition[],
  instruction: string,
): AsyncGenerator<ArenaEvent | LlmAssistantMessage> {
  const { config, workspace } = context;
  const label = config.label;
  const workspaceName = workspace.name;
  const prepared = applyContextPipeline(
    [...messages, { role: "user", content: instruction }],
    config.context,
    { retrieveSnippets, analytics: context.contextAnalytics, ...context.contextTuning },
  );
  const definitions = toolDefinitions.length > 0 ? toolDefinitions : undefined;
  stats.step += 1;
  stats.turns += 1;
  const streamStep = stats.step;
  yield eventOf({ type: "step_start", pipeline: label, step: streamStep, content: "", workspace: workspaceName });
  let text = "";
  const toolCalls: NonNullable<LlmAssistantMessage["toolCalls"]> = [];
  for await (const part of context.llm.stream(prepared, {
    tools: definitions,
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

interface WorkerOutcome {
  text: string;
  /** False when the worker finished the pass without calling tools. */
  usedTools: boolean;
  /** True when the per-call step budget cut off a pass this turn still needed. */
  budgetExhausted: boolean;
}

/**
 * Runs one worker turn (plus a result-consuming pass when tools were used);
 * yields events, returns the worker's report and appends to the transcript.
 * Both turns respect the per-call step budget.
 */
async function* runWorker(
  context: AgentExecutionContext,
  messages: LlmMessage[],
  stats: DriverStats,
  retrieveSnippets: (query: string) => string,
  toolDefinitions: readonly ToolDefinition[],
  question: string,
  maxSteps: number,
  instruction: string,
): AsyncGenerator<ArenaEvent, WorkerOutcome> {
  let response: LlmAssistantMessage | null = null;
  for await (const item of streamWorkerTurn(context, messages, stats, retrieveSnippets, toolDefinitions, instruction)) {
    if (isAssistantMessage(item)) response = item;
    else yield item;
  }
  if (response === null) return { text: "", usedTools: false, budgetExhausted: false };
  const priorToolNames = collectPriorToolNames(messages);
  messages.push(response);
  if ((response.toolCalls ?? []).length === 0) {
    return { text: response.content, usedTools: false, budgetExhausted: false };
  }
  for await (const item of executeToolCalls(context, response, question, priorToolNames, stats)) {
    if (isToolMessage(item)) messages.push(item);
    else yield item;
  }
  // Tool rounds continue with one result-consuming pass — but only within budget.
  if (stats.turns >= maxSteps) {
    return { text: response.content, usedTools: true, budgetExhausted: true };
  }
  let followUp: LlmAssistantMessage | null = null;
  for await (const item of streamWorkerTurn(context, messages, stats, retrieveSnippets, toolDefinitions, TOOL_RESULTS_CONTINUE_NOTE)) {
    if (isAssistantMessage(item)) followUp = item;
    else yield item;
  }
  if (followUp === null) return { text: response.content, usedTools: true, budgetExhausted: false };
  // The follow-up batch's prior calls include the first response and its tool
  // results (not the follow-up's own calls); refresh before pushing it.
  const followUpPriorToolNames = collectPriorToolNames(messages);
  messages.push(followUp);
  // A follow-up that wants more tools must have them executed here: pushing an
  // assistant message with tool calls but no tool results makes the transcript
  // invalid and the next LLM call fails with a provider 400.
  if ((followUp.toolCalls ?? []).length > 0) {
    for await (const item of executeToolCalls(context, followUp, question, followUpPriorToolNames, stats)) {
      if (isToolMessage(item)) messages.push(item);
      else yield item;
    }
  }
  return { text: followUp.content, usedTools: true, budgetExhausted: stats.turns >= maxSteps };
}

/** Runs one manager delegation call (hierarchical process); yields events, returns the raw reply. */
async function* runManagerCall(
  context: AgentExecutionContext,
  messages: LlmMessage[],
  stats: DriverStats,
  retrieveSnippets: (query: string) => string,
): AsyncGenerator<ArenaEvent, string> {
  const { config, workspace } = context;
  stats.step += 1;
  stats.turns += 1;
  const step = stats.step;
  yield eventOf({ type: "step_start", pipeline: config.label, step, content: "", workspace: workspace.name });
  const prepared = applyContextPipeline(
    [...messages, { role: "user", content: MANAGER_INSTRUCTION }],
    config.context,
    { retrieveSnippets, analytics: context.contextAnalytics, ...context.contextTuning },
  );
  const result = await context.llm.invoke(prepared, { signal: context.signal });
  const text = result.text;
  // The header contract: every model call lands in the token ledger, the
  // manager delegation call included (it consumes a step slot and real tokens).
  recordAdapterUsage(result.usage, context.tracker);
  yield eventOf({
    type: "reflect",
    pipeline: config.label,
    step,
    content: `[CrewAI manager] ${text.trim().slice(0, 300)}`,
    workspace: workspace.name,
  });
  return text;
}

/** CrewAI-pattern driver: a role crew running a task pipeline. */
export class CrewAIDriver implements AgentDriver {
  readonly frameworkId = "crewai";
  readonly displayName = "CrewAI Crew";

  /**
   * Runtime picker: the real CrewAI framework (Python bridge) when the
   * interpreter and the crewai package are available, the TypeScript pattern
   * fallback otherwise. ARENA_CREWAI_RUNTIME forces a side; `python` fails
   * closed when the probe finds nothing.
   */
  async *run(context: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
    const runtime = runtimeFromEnv(process.env["ARENA_CREWAI_RUNTIME"]);
    // Async probe: awaits instead of blocking the server event loop on the
    // first post-start run (see python-probe.ts).
    const interpreter = runtime === "ts" ? null : await probeFrameworkRuntime("crewai");
    if (interpreter !== null) {
      yield* runCrewaiFrameworkBridge({
        context,
        interpreter,
        bootstrapPath: bootstrapScriptPath(import.meta.url),
      });
      return;
    }
    if (runtime === "python") {
      // ConfigurationError, not a plain Error: the message is authored for the
      // operator (install hint + README) and the sanitizer passes it through to
      // the client, whereas a plain Error would surface as "Error".
      throw new ConfigurationError(
        "ARENA_CREWAI_RUNTIME=python requires a Python interpreter with the crewai package " +
          "(pip install -r packages/drivers/driver-crewai/python/requirements.txt); " +
          "see packages/drivers/driver-crewai/README.md",
      );
    }
    yield* this.runPatternFallback(context);
  }

  /** TypeScript pattern fallback: neutral-transcript crew pipeline. */
  private async *runPatternFallback(context: AgentExecutionContext): AsyncGenerator<ArenaEvent> {
    const { config, question, history, tracker, workspace } = context;
    const label = config.label;
    const workspaceName = workspace.name;
    const started = context.clock.now();
    const stats: DriverStats = { step: 0, turns: 0, toolCalls: 0 };
    const retrieveSnippets = createColumnSnippetRetriever(context.rag, workspace);
    const toolDefinitions = context.tools.registry.listDefinitions();
    const { system, user } = buildSystemUser(context);
    tracker.seedPrompt(system, user);
    yield tokenUpdateEvent({ pipeline: label, token_stats: tracker.asDict(), workspace: workspaceName });
    const process: CrewProcess = crewProcess();
    yield eventOf({
      type: "thought",
      pipeline: label,
      step: 0,
      content:
        `${PIPELINE_BANNER_PREFIX.crewai} ${process} process · reasoning=${config.reasoning} · prompt=${config.prompt_profile} · ` +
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
    const messages: LlmMessage[] = buildInitialMessages(system, user, history);
    const taskTurnCap = taskTurnCapFor(config.reasoning);
    let budgetExhausted = false;

    try {
      if (process === "sequential") {
        let tasksCompleted = 0;
        for (let index = 0; index < SEQUENTIAL_TASKS.length && stats.turns < maxSteps; index += 1) {
          const task = SEQUENTIAL_TASKS[index] as (typeof SEQUENTIAL_TASKS)[number];
          const role = roleByKey(task.role);
          yield eventOf({
            type: "reflect",
            pipeline: label,
            step: stats.step,
            content: `[CrewAI crew] task ${index + 1}/${SEQUENTIAL_TASKS.length} → ${role.role}: ${task.task}`,
            workspace: workspaceName,
          });
          let output = "";
          let taskBudgetExhausted = false;
          let taskFinished = false;
          for (let turn = 0; turn < taskTurnCap && stats.turns < maxSteps; turn += 1) {
            const outcome = yield* runWorker(context, messages, stats, retrieveSnippets, toolDefinitions, question, maxSteps, roleInstruction(role, task.task, task.expectedOutput));
            output = outcome.text;
            if (outcome.budgetExhausted) {
              taskBudgetExhausted = true;
              break;
            }
            // A tool-free worker pass completes the task's expected output.
            if (!outcome.usedTools) {
              taskFinished = true;
              break;
            }
          }
          if (taskBudgetExhausted || (!taskFinished && stats.turns >= maxSteps)) {
            budgetExhausted = true;
            break;
          }
          tasksCompleted += 1;
          if (output !== "") {
            messages.push({ role: "user", content: taskOutputNote(role.role, output) });
            yield eventOf({
              type: "reflect",
              pipeline: label,
              step: stats.step,
              content: `[CrewAI crew] ${role.role} output ready (${output.length} chars).`,
              workspace: workspaceName,
            });
          }
        }
        if (tasksCompleted < SEQUENTIAL_TASKS.length) budgetExhausted = true;
      } else {
        // Hierarchical: the manager delegates one member per round; CREW_COMPLETE
        // or the step budget ends the crew, then the reviewer wraps up. The round
        // cap mirrors the sequential branch's bound (members × per-task turns), so
        // an unlimited step budget still cannot loop forever on a manager that
        // never declares completion.
        const managerRoundCap = CREW_ROLES.length * taskTurnCap;
        let lastRole: CrewRole["key"] = "researcher";
        let managerCompleted = false;
        for (let round = 0; round < managerRoundCap && stats.turns < maxSteps; round += 1) {
          const managerReply = yield* runManagerCall(context, messages, stats, retrieveSnippets);
          const assignment = parseManagerAssignment(managerReply);
          if (assignment === null) {
            const error = new Error("manager reply was not a valid delegation or completion");
            error.name = "ManagerResponseError";
            throw error;
          }
          const role = roleByKey(assignment.role);
          lastRole = role.key;
          if (assignment.complete) {
            // The manager declared completion; the reviewer still verifies the
            // work and produces the final answer (the pipeline's closing pass).
            if (stats.turns >= maxSteps) {
              budgetExhausted = true;
              break;
            }
            const reviewer = roleByKey("reviewer");
            const outcome = yield* runWorker(context, messages, stats, retrieveSnippets, toolDefinitions, question, maxSteps, roleInstruction(reviewer, MANAGER_DONE_TASK, CREW_VERIFY_EXPECTED));
            if (outcome.budgetExhausted) budgetExhausted = true;
            // The reviewer already ran as the closing pass; the post-loop
            // fallback must not run it a second time.
            lastRole = "reviewer";
            managerCompleted = !budgetExhausted;
            break;
          }
          if (stats.turns >= maxSteps) {
            budgetExhausted = true;
            break;
          }
          const outcome = yield* runWorker(context, messages, stats, retrieveSnippets, toolDefinitions, question, maxSteps, roleInstruction(role, assignment.task, CREW_PROGRESS_EXPECTED));
          if (outcome.budgetExhausted) {
            budgetExhausted = true;
            break;
          }
          if (outcome.text !== "") {
            messages.push({ role: "user", content: workerReportsNote(role.role, outcome.text) });
          }
        }
        if (!managerCompleted && stats.turns >= maxSteps) budgetExhausted = true;
        if (!budgetExhausted && lastRole !== "reviewer") {
          if (stats.turns >= maxSteps) {
            budgetExhausted = true;
          } else {
            const reviewer = roleByKey("reviewer");
            const outcome = yield* runWorker(context, messages, stats, retrieveSnippets, toolDefinitions, question, maxSteps, roleInstruction(reviewer, CREW_FINAL_TASK, CREW_VERIFY_EXPECTED));
            if (outcome.budgetExhausted) budgetExhausted = true;
          }
        }
      }
      if (budgetExhausted) throw new StepBudgetExhaustedError(config.max_steps);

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
    } catch (error) {
      // Cancellation is not a column failure: the abort error leaves untouched,
      // exactly like every other backend's abort path (agent-execution owns the
      // cancelled terminal).
      if ((error as Error)?.name === "AbortError") throw error;
      // Server-side detail log; the client-facing event stays sanitized.
      console.error(`[crewai-driver] column "${label}" failed:`, error);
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
}
