import type { AgentMessage } from "../../packages/agent-core/src/types.js";
import type { NormalizedUsage } from "../agents/usage.js";
import type { MemoryCitationsMode } from "../config/types.memory.js";

export type AssembleResult = {
  messages: AgentMessage[];
  estimatedTokens: number;
  promptAuthority?: "assembled" | "preassembly_may_overflow";
  systemPromptAddition?: string;
  contextProjection?: ContextEngineProjection;
  requestCompaction?: boolean;
};

export type ContextEngineAssembleBudget = {
  contextWindowTokens: number;
  reserveTokens: number;
  promptTokens: number;
  source: "provider_context_usage" | "transcript_estimate";
  measuredTokens?: number;
  compactionDeclined: boolean;
};

export type ContextEngineProjection = {
  mode: "per_turn" | "thread_bootstrap";
  epoch?: string;
  fingerprint?: string;
};

export type ContextEngineOperation = "agent-run" | "manual-compact" | "subagent-spawn";

type ContextEngineRuntimeMode = "normal" | "fallback" | "degraded";

export type ContextEngineSelectionSource = "configured" | "default" | "unknown";

export type ContextEngineRuntimeReasonCode =
  | "provider_timeout"
  | "provider_unavailable"
  | "rate_limited"
  | "context_overflow"
  | "runtime_unavailable"
  | "unknown";

export type ContextEngineHostCapability =
  | "bootstrap"
  | "assemble-before-prompt"
  | "after-turn"
  /** agent_end names the candidate's logicalTurnId (contextEngineTurn); commitTurn's advancementKey is that id. */
  | "agent-end-context-engine-turn-v1"
  | "maintain"
  | "compact"
  | "runtime-llm-complete"
  | "thread-bootstrap-projection";

export type ContextEngineHostRequirements = {
  requiredCapabilities: ContextEngineHostCapability[];
  unsupportedMessage?: string;
};

export type ContextEngineRuntimeSettings = {
  schemaVersion: 1;
  runtime: {
    host: "openclaw";
    mode: ContextEngineRuntimeMode;
    harnessId: string | null;
    runtimeId: string | null;
  };
  model: {
    requested: string | null;
    resolved: string | null;
    provider: string | null;
    family: string | null;
  };
  contextEngineSelection: {
    selectedId: string | null;
    source: ContextEngineSelectionSource;
  };
  executionHost: {
    id: string | null;
    label: string | null;
  };
  limits: {
    promptTokenBudget: number | null;
    maxOutputTokens: number | null;
  };
  diagnostics: {
    fallbackReason: ContextEngineRuntimeReasonCode | null;
    degradedReason: ContextEngineRuntimeReasonCode | null;
  };
};

export type CompactResult = {
  ok: boolean;
  compacted: boolean;
  reason?: string;
  result?: {
    summary?: string;
    firstKeptEntryId?: string;
    tokensBefore: number;
    tokensAfter?: number;
    details?: unknown;
    sessionId?: string;
    sessionTarget?: ContextEngineSessionTarget;
    /**
     * Raw session file path after compaction.
     *
     * @deprecated Use `sessionTarget`. Shipped plugin-sdk contract: released
     * third-party context engines (v2026.6.x and earlier) report rotated
     * transcripts through this field. Remove once typed session targets are
     * the only successor contract.
     */
    sessionFile?: string;
  };
};

export function resolveCompactionSuccessorTranscript(result: CompactResult): {
  sessionId?: string;
  sessionFile?: string;
} {
  const target = result.result?.sessionTarget;
  return {
    sessionId: target?.sessionId ?? result.result?.sessionId,
    sessionFile: result.result?.sessionFile,
  };
}

export type IngestResult = {
  ingested: boolean;
};

export type IngestBatchResult = {
  ingestedCount: number;
};

export type BootstrapResult = {
  bootstrapped: boolean;
  importedMessages?: number;
  reason?: string;
};

export type ContextEngineInfo = {
  id: string;
  name: string;
  version?: string;
  acceptedHostParams?: string[];
  transcriptSemantics?: {
    currentTurnFence?: "before-current-turn-entry-v1";
    turnAdvancementIdempotency?: "atomic-idempotent-v1";
  };
  ownsCompaction?: boolean;
  activeTurnProjection?: "tool-results";
  turnMaintenanceMode?: "foreground" | "background";
  hostRequirements?: Partial<Record<ContextEngineOperation, ContextEngineHostRequirements>>;
};

export type SubagentSpawnPreparation = {
  rollback: () => void | Promise<void>;
};

export type SubagentEndReason = "deleted" | "completed" | "swept" | "released";

export type TranscriptRewriteReplacement = {
  entryId: string;
  message: AgentMessage;
};

type TranscriptRewriteRequest = {
  replacements: TranscriptRewriteReplacement[];
  allowedRewriteSuffixEntryIds?: string[];
};

export type TranscriptRewriteResult = {
  changed: boolean;
  bytesFreed: number;
  rewrittenEntries: number;
  reason?: string;
};

export type ContextEngineMaintenanceResult = TranscriptRewriteResult;

type ContextEnginePromptCacheRetention = "none" | "short" | "long" | "in_memory" | "24h";

type ContextEnginePromptCacheUsage = Pick<
  NormalizedUsage,
  "input" | "output" | "cacheRead" | "cacheWrite" | "contextUsage" | "total"
>;

type ContextEnginePromptCacheObservationChangeCode =
  | "historyRewrite"
  | "compaction"
  | "pruning"
  | "runtimeContextCarrier"
  | "aggregateToolResultTruncation"
  | "cacheRetention"
  | "model"
  | "streamStrategy"
  | "systemPrompt"
  | "systemPromptSuffix"
  | "tools"
  | "transport";

export type ContextEnginePromptCacheObservationChange = {
  code: ContextEnginePromptCacheObservationChangeCode;
  detail: string;
};

type ContextEnginePromptCacheObservation = {
  broke: boolean;
  previousCacheRead?: number;
  cacheRead?: number;
  changes?: ContextEnginePromptCacheObservationChange[];
};

export type ContextEnginePromptCacheInfo = {
  retention?: ContextEnginePromptCacheRetention;
  lastCallUsage?: ContextEnginePromptCacheUsage;
  observation?: ContextEnginePromptCacheObservation;
  lastCacheTouchAt?: number;
  expiresAt?: number;
};

type ContextEngineTranscriptStorageInfo = {
  kind: "sqlite";
};

export type ContextEngineSessionTarget = {
  agentId?: string;
  sessionId?: string;
  sessionKey?: string;
  storePath?: string;
  threadId?: string | number;
};

type ContextEngineCompactionReason = "manual" | "preflight" | "overflow" | "budget" | "timeout";

export type ContextEngineRuntimeContext = Record<string, unknown> & {
  cwd?: string;
  allowDeferredCompactionExecution?: boolean;
  tokenBudget?: number;
  agentHarnessId?: string;
  currentTokenCount?: number;
  requestFromEntryId?: string;
  promptCache?: ContextEnginePromptCacheInfo;
  transcriptStorage?: ContextEngineTranscriptStorageInfo;
  sessionTarget?: ContextEngineSessionTarget;
  rewriteTranscriptEntries?: (
    request: TranscriptRewriteRequest,
  ) => Promise<TranscriptRewriteResult>;
  llm?: {
    complete: (
      params: import("../plugins/runtime/runtime-llm.types.js").LlmCompleteParams,
    ) => Promise<import("../plugins/runtime/runtime-llm.types.js").LlmCompleteResult>;
  };
};

export interface ContextEngine {
  readonly info: ContextEngineInfo;

  bootstrap?(params: {
    sessionId: string;
    sessionKey?: string;
    sessionTarget?: ContextEngineSessionTarget;
    sessionFile: string;
    runtimeSettings?: ContextEngineRuntimeSettings;
    runtimeContext?: ContextEngineRuntimeContext;
  }): Promise<BootstrapResult>;

  maintain?(params: {
    sessionId: string;
    sessionKey?: string;
    sessionTarget?: ContextEngineSessionTarget;
    sessionFile: string;
    runtimeSettings?: ContextEngineRuntimeSettings;
    runtimeContext?: ContextEngineRuntimeContext;
    abortSignal?: AbortSignal;
  }): Promise<ContextEngineMaintenanceResult>;

  ingest(params: {
    sessionId: string;
    sessionKey?: string;
    message: AgentMessage;
  }): Promise<IngestResult>;

  ingestBatch?(params: {
    sessionId: string;
    sessionKey?: string;
    messages: AgentMessage[];
  }): Promise<IngestBatchResult>;

  afterTurn?(params: {
    sessionId: string;
    sessionKey?: string;
    sessionTarget?: ContextEngineSessionTarget;
    sessionFile: string;
    messages: AgentMessage[];
    prePromptMessageCount: number;
    autoCompactionSummary?: string;
    tokenBudget?: number;
    runtimeSettings?: ContextEngineRuntimeSettings;
    runtimeContext?: ContextEngineRuntimeContext;
  }): Promise<void>;

  commitTurn?(params: {
    advancementKey: string;
    admission: import("../config/sessions/transcript-entry-anchor.js").TranscriptTurnAdmission;
    terminal: import("../config/sessions/transcript-entry-anchor.js").TranscriptEntryAnchor;
    messages: AgentMessage[];
    sessionId: string;
    sessionKey?: string;
    sessionTarget?: ContextEngineSessionTarget;
    runtimeSettings?: ContextEngineRuntimeSettings;
    runtimeContext?: ContextEngineRuntimeContext;
  }): Promise<{ status: "committed" | "duplicate" }>;

  assemble(params: {
    sessionId: string;
    sessionKey?: string;
    messages: AgentMessage[];
    tokenBudget?: number;
    availableTools?: Set<string>;
    citationsMode?: MemoryCitationsMode;
    model?: string;
    prompt?: string;
    runtimeSettings?: ContextEngineRuntimeSettings;
    runtimeContext?: ContextEngineRuntimeContext;
    budget?: ContextEngineAssembleBudget;
  }): Promise<AssembleResult>;

  compact(params: {
    sessionId: string;
    sessionKey: string;
    agentId?: string;
    sessionTarget?: ContextEngineSessionTarget;
    tokenBudget?: number;
    force?: boolean;
    reason?: ContextEngineCompactionReason;
    currentTokenCount?: number;
    compactionTarget?: "budget" | "threshold";
    customInstructions?: string;
    runtimeSettings?: ContextEngineRuntimeSettings;
    runtimeContext?: ContextEngineRuntimeContext;
    abortSignal?: AbortSignal;
    onProgress?: () => void;
  }): Promise<CompactResult>;

  prepareSubagentSpawn?(params: {
    parentSessionKey: string;
    childSessionKey: string;
    contextMode?: "isolated" | "fork";
    parentSessionId?: string;
    parentSessionFile?: string;
    childSessionId?: string;
    childSessionFile?: string;
    ttlMs?: number;
  }): Promise<SubagentSpawnPreparation | undefined>;

  onSubagentEnded?(params: { childSessionKey: string; reason: SubagentEndReason }): Promise<void>;

  dispose?(): Promise<void>;
}
