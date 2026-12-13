import { resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import {
  Agent as CoreAgent,
  type AgentOptions as CoreAgentOptions,
} from "../../packages/agent-core/src/agent.js";
import type { CompactionSettings } from "../../packages/agent-core/src/index.js";
import type { AgentCoreRuntimeDeps } from "../../packages/agent-core/src/runtime-deps.js";
import type { CompleteSimpleFn, StreamFn } from "../../packages/llm-core/src/index.js";
import { isSqliteTranscriptMutationConflict } from "../config/sessions/session-mutation-conflict-error.js";
import { isLocalStorageOutcomeError } from "../infra/sqlite-error-diagnostics.js";
import { runPluginStreamConsumer } from "../plugins/plugin-instance-scope.js";
import { PluginCapabilityRemovedError } from "../plugins/removed-capability-error.js";
import { completeSimple, streamSimple } from "./llm.js";

/** Runtime adapter that lets the package agent-core use OpenClaw LLM helpers. */
export const openClawAgentCoreRuntime = {
  isLocalError: (error: unknown) => {
    if (isLocalStorageOutcomeError(error)) {
      return true;
    }
    try {
      return isSqliteTranscriptMutationConflict(error);
    } catch {
      // Optional conflict diagnostics must not replace an ordinary tool failure.
      return false;
    }
  },
  runStream: runPluginStreamConsumer,
  completeSimple: ((model, context, options) =>
    completeSimple(model, context, options)) satisfies CompleteSimpleFn,
  streamSimple: ((model, context, options) =>
    streamSimple(model, context, options)) satisfies StreamFn,
} satisfies AgentCoreRuntimeDeps;

/** Agent-core class preconfigured with OpenClaw runtime dependencies. */
export class Agent extends CoreAgent {
  constructor(options: CoreAgentOptions = {}) {
    super({ runtime: openClawAgentCoreRuntime, ...options });
  }
}

export { runAgentLoop } from "../../packages/agent-core/src/index.js";
// Documented proxy stream API stays until this entrypoint's announced
// public demotion window (registry: plugin-sdk-agent-core-public-demotion).
export { streamProxy } from "../agents/runtime/proxy.js";
export type { ProxyAssistantMessageEvent, ProxyStreamOptions } from "../agents/runtime/proxy.js";

const COMPACTION_SUMMARY_REPLACEMENT =
  "OpenClaw compaction now writes one checkpoint with the session model. Compact a session through the Gateway `sessions.compact` method, or own compaction in a context engine plugin.";

/**
 * Shipped in the agent-core SDK; kept importable so existing plugins still load. The sampling
 * summarizer behind it was removed, so a call fails with `PLUGIN_CAPABILITY_REMOVED`.
 */
export function compact(..._args: unknown[]): never {
  throw new PluginCapabilityRemovedError("agent-core compact()", COMPACTION_SUMMARY_REPLACEMENT);
}

/** See {@link compact}. */
export function generateSummary(..._args: unknown[]): never {
  throw new PluginCapabilityRemovedError(
    "agent-core generateSummary()",
    COMPACTION_SUMMARY_REPLACEMENT,
  );
}

/** True when `contextTokens` crosses the compaction threshold of `contextWindow`. */
export function shouldCompact(
  contextTokens: number,
  contextWindow: number,
  settings: CompactionSettings,
): boolean {
  if (!settings.enabled || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    return false;
  }
  return (
    contextTokens >
    resolveCompactionThreshold({
      contextWindowTokens: contextWindow,
      reserveTokensFloor: settings.reserveTokens,
    })
  );
}

export {
  bashExecutionToText,
  buildSessionContext,
  calculateContextTokens,
  collectEntriesForBranchSummaryFromBranches,
  convertToLlm,
  estimateContextTokens,
  estimateTokens,
  findCutPoint,
  findTurnStartIndex,
  generateBranchSummary,
  getLastAssistantUsage,
  prepareBranchEntries,
  prepareCompaction,
  serializeConversation,
  uuidv7,
  BRANCH_SUMMARY_PREFIX,
  BRANCH_SUMMARY_SUFFIX,
  COMPACTION_SUMMARY_PREFIX,
  COMPACTION_SUMMARY_SUFFIX,
  DEFAULT_COMPACTION_SETTINGS,
  IMAGE_BLOCK_TOKENS,
} from "../../packages/agent-core/src/index.js";
export type {
  AfterToolCallResult,
  AfterToolOutcomeContext,
  AgentEvent,
  AgentMessage,
  AfterToolCallContext,
  AgentOptions,
  AgentState,
  AgentTool,
  AgentToolProgress,
  AgentToolResult,
  AgentToolUpdateCallback,
  BashExecutionMessage,
  BranchPreparation,
  BranchSummaryDetails,
  BranchSummaryResult,
  CompactionDetails,
  CompactionPreparation,
  CompactionResult,
  CompactionSettings,
  ContextUsageEstimate,
  FileOperations,
  Result,
  SessionTreeEntry,
  StreamFn,
  ThinkingLevel,
  ToolExecutionMode,
} from "../../packages/agent-core/src/index.js";
