import { resolveCompactionThreshold } from "@openclaw/ai/internal/shared";
import { runAgentLoop as runCoreAgentLoop } from "../../packages/agent-core/src/agent-loop.js";
import {
  Agent as CoreAgent,
  type AgentOptions as CoreAgentOptions,
} from "../../packages/agent-core/src/agent.js";
import type { CompactionSettings } from "../../packages/agent-core/src/index.js";
import type { AgentCoreRuntimeDeps } from "../../packages/agent-core/src/runtime-deps.js";
import type { AgentEvent, AgentMessage } from "../../packages/agent-core/src/types.js";
import type {
  CompleteSimpleFn,
  StreamFn,
  ImageContent,
} from "../../packages/llm-core/src/index.js";
import { isSqliteTranscriptMutationConflict } from "../config/sessions/session-mutation-conflict-error.js";
import { isLocalStorageOutcomeError } from "../infra/sqlite-error-diagnostics.js";
import { runPluginStreamConsumer } from "../plugins/plugin-instance-scope.js";
import { PluginCapabilityRemovedError } from "../plugins/removed-capability-error.js";
import { createSdkCompletionStream, replaceAssistantFragments } from "./agent-core-completions.js";
import { completeSimple, streamSimple } from "./llm.js";

export const openClawAgentCoreRuntime = {
  isLocalError: (error: unknown) => {
    if (isLocalStorageOutcomeError(error)) {
      return true;
    }
    try {
      return isSqliteTranscriptMutationConflict(error);
    } catch {
      return false;
    }
  },
  runStream: runPluginStreamConsumer,
  completeSimple: ((model, context, options) =>
    completeSimple(model, context, options)) satisfies CompleteSimpleFn,
  streamSimple: ((model, context, options) =>
    streamSimple(model, context, options)) satisfies StreamFn,
} satisfies AgentCoreRuntimeDeps;

export class Agent extends CoreAgent {
  private readonly finishCompletion: () => Promise<void>;
  private readonly completionListeners = new Set<
    (event: AgentEvent, signal: AbortSignal) => Promise<void> | void
  >();

  constructor(options: CoreAgentOptions = {}) {
    super({ runtime: openClawAgentCoreRuntime, ...options });
    let activeSignal: AbortSignal;
    const stream = createSdkCompletionStream(
      async (event) => {
        for (const listener of this.completionListeners) {
          await listener(event, activeSignal);
        }
      },
      (parts, message) => {
        this.state.messages = replaceAssistantFragments(this.state.messages, parts, message);
      },
    );
    this.finishCompletion = async () => {
      await stream.flush();
    };
    super.subscribe(async (event, signal) => {
      activeSignal = signal;
      await stream.accept(event);
    });
  }

  override async prompt(message: AgentMessage | AgentMessage[]): Promise<void>;
  override async prompt(input: string, images?: ImageContent[]): Promise<void>;
  override async prompt(
    input: string | AgentMessage | AgentMessage[],
    images?: ImageContent[],
  ): Promise<void> {
    try {
      if (typeof input === "string") {
        await super.prompt(input, images);
      } else {
        await super.prompt(input);
      }
    } finally {
      if (!this.state.isStreaming) {
        await this.finishCompletion();
      }
    }
  }
  override async continue(): Promise<void> {
    try {
      await super.continue();
    } finally {
      if (!this.state.isStreaming) {
        await this.finishCompletion();
      }
    }
  }

  override subscribe(
    listener: (event: AgentEvent, signal: AbortSignal) => Promise<void> | void,
  ): () => void {
    this.completionListeners.add(listener);
    return () => {
      this.completionListeners.delete(listener);
    };
  }
}

export async function runAgentLoop(...args: Parameters<typeof runCoreAgentLoop>) {
  const [prompts, context, config, emit, signal, streamFn, runtime] = args;
  const stream = createSdkCompletionStream(emit);
  try {
    await runCoreAgentLoop(
      prompts,
      context,
      config,
      (event) => stream.accept(event),
      signal,
      streamFn,
      runtime,
    );
  } finally {
    await stream.flush();
  }
  return stream.messages;
}
export { streamProxy } from "../agents/runtime/proxy.js";
export type { ProxyAssistantMessageEvent, ProxyStreamOptions } from "../agents/runtime/proxy.js";

const COMPACTION_SUMMARY_REPLACEMENT =
  "OpenClaw compaction now writes one checkpoint with the session model. Compact a session through the Gateway `sessions.compact` method, or own compaction in a context engine plugin.";

export function compact(..._args: unknown[]): never {
  throw new PluginCapabilityRemovedError("agent-core compact()", COMPACTION_SUMMARY_REPLACEMENT);
}

export function generateSummary(..._args: unknown[]): never {
  throw new PluginCapabilityRemovedError(
    "agent-core generateSummary()",
    COMPACTION_SUMMARY_REPLACEMENT,
  );
}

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
