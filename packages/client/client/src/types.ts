/**
 * @file types
 * @description Client-side contract views mirrored from server Zod schemas.
 *
 * Responsibilities:
 * - Re-export @agentprism/contracts types so client and server stay in sync
 * - Declare the two frontend-local shapes (ProjectCreate, report payload alias)
 */

import type { RuntimeKnobFieldMeta, RuntimeKnobs } from "@agentprism/contracts";

export type {
  ArenaEvent,
  ArenaMeta,
  RuntimeKnobFieldMeta,
  RuntimeKnobs,
  AskUserQuestion,
  BaselineField,
  BaselineFieldOption,
  BaselineOverrides,
  ChatMessage,
  ColumnSession,
  DimensionId,
  DimensionMeta,
  DimensionOption,
  EndpointThinkingAxes,
  JudgeResult,
  JudgeSpec,
  LlmEndpointPublic,
  PipelineMetrics,
  PipelineRunResult,
  Project,
  RunAttachment,
  SessionEntry,
  SessionKind,
  SessionRecord,
  SessionStatus,
  TaskTemplate,
  ThinkingLevel,
  ThreadCreateRequest,
  ThreadDetail,
  ThreadForkRequest,
  ThreadRunRequest,
  ThreadView,
  TokenStats,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceFileUpsert,
} from "@agentprism/contracts";

export type { ComparisonReport as ComparisonReportPayload } from "@agentprism/contracts";
/** Business-fit selection contracts: scenarios, candidates, trials, reports, and stream events. */
export type {
  SelectionCandidate,
  SelectionCandidateProfile,
  SelectionCandidateResult,
  SelectionConstraints,
  SelectionObjective,
  SelectionPricing,
  SelectionProgress,
  SelectionReport,
  SelectionRunRequest,
  SelectionScenario,
  SelectionScenarioInput,
  SelectionScoringResult,
  SelectionStreamEvent,
  SelectionTask,
  SelectionTaskInput,
  SelectionTaskResult,
  SelectionTrial,
  SelectionWeights,
} from "@agentprism/contracts";
// Run-log read view + envelope: contract single source (contracts/run-logs), consumed by the frontend through this outlet.
export type { ColumnLogs, LlmWireRecord, WireLogEntry } from "@agentprism/contracts";
// History-mode capture helpers: contract single source (contracts/history-mode), used by arena session accumulation.
export { extractToolRounds, renderToolActivity } from "@agentprism/contracts";
export type { ToolRound, HistoryMode } from "@agentprism/contracts";
// Wire caps + clamp for rounds riding on the arena request (contracts/arena), the client transcript's trim budget.
export { clampToolRoundsForWire, MAX_TOOL_ROUNDS_CHARS, toolRoundChars } from "@agentprism/contracts";

/** Builder contracts: block composition, sessions, trace entries, stream chunks. */
export type {
  BuilderCapabilityBlockId,
  BuilderCatalog,
  BuilderChatMessage,
  BuilderComposition,
  BuilderCompositionInput,
  BuilderCompositionPatch,
  BuilderCreateRequest,
  BuilderEndpointBlock,
  BuilderPatchRequest,
  BuilderSessionDetail,
  BuilderSessionView,
  BuilderStreamChunk,
  BuilderSwapResult,
  BuilderToolBlock,
  BuilderTraceEntry,
  BuilderTraceKind,
  BuilderTraceRecord,
  BuilderTurnMeta,
  LlmWireMessage,
  LlmWireRequest,
  LlmWireResponse,
  LlmWireResponseTrace,
  LlmWireToolCall,
} from "@agentprism/contracts";
export type { ProviderConfigPublic as ProviderConfig } from "@agentprism/contracts";

/** Provider update payloads and connection-test results: contract single source (contracts/provider), consumed by the frontend through this outlet. */
export type {
  ConnectionTestResult,
  LlmEndpointUpdate,
  LlmEndpointUpdateInput,
  ProviderConfigUpdate,
  ProviderConfigUpdateInput,
} from "@agentprism/contracts";

/** Dimension mapping constants: contract single source (contracts/dimension-field), consumed by the frontend through this outlet. */
export { BUILDER_CUSTOM_BLOCK_PREFIX, customBlockDimension, customFieldDimension, customFieldKey, DIMENSION_FIELD, DIMENSION_IDS, dimensionFieldName } from "@agentprism/contracts";

/** Unified clamp ranges for decode-default editing controls: contract single source (contracts/decode-options), shared by both editors. */
export { DECODE_FIELD_RANGES } from "@agentprism/contracts";

/** Session character budget and the tool registry: contract single source, consumed by frontend trimming and Trace classification. */
export { MAX_HISTORY_CHARS, MAX_COLUMN_SESSION_MESSAGES, TOOL_NAMES_BY_TOOLSET } from "@agentprism/contracts";

/** Brand constants such as the default provider name: contract single source (contracts/provider), consumed by frontend placeholder copy — hardcoding is forbidden. */
export { DEFAULT_PROVIDER_NAME, DEFAULT_MODEL_ID } from "@agentprism/contracts";

/** Thinking-level allowlist and budget-mode applicability: contract single source, consumed by the settings editors. */
export { effectiveThinkingLevel, servableThinkingLevels, thinkingBudgetApplicable } from "@agentprism/contracts";

/** Framework protocol rule: contract single source, consumed by the builder palette. */
export { apiFormatSatisfies, requiredApiFormat } from "@agentprism/contracts";

export interface ProjectCreate {
  name: string;
  question: string;
  dimension: string;
  pipeline_labels: string[];
  workspace_names?: string[];
}

/** Runtime knobs GET/PUT payload: current values plus UI field metadata. */
export interface RuntimeKnobsPayload {
  knobs: RuntimeKnobs;
  fields: RuntimeKnobFieldMeta[];
}

/** Memory store status: entry counts and persistence paths. */
export interface MemoryStatus {
  episodicCount: number;
  semanticCount: number;
  episodicPath: string;
  semanticPath: string;
}
