import { prependSystemPromptAdditionAfterCacheBoundary } from "@openclaw/ai/internal/shared";
import type { OpenClawConfig } from "../../config/config.js";
import { selectBoundedContextStart } from "../../config/sessions/session-bounded-context-selection.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { runWithSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import type { MemoryCitationsMode } from "../../config/types.memory.js";
import { boundContextEngineAssembly } from "../../context-engine/bounded-context.js";
import {
  OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
  type ContextEngineHostSupport,
} from "../../context-engine/host-compat.js";
import { resolveContextEngineTranscriptByteLimit } from "../../context-engine/registry.js";
import { buildContextEngineRuntimeSettings } from "../../context-engine/runtime-settings.js";
import type {
  AssembleResult,
  ContextEngine,
  ContextEngineRuntimeContext,
  ContextEngineRuntimeSettings,
  ContextEngineSessionTarget,
} from "../../context-engine/types.js";
import { runWithPreparedMemoryPromptSection } from "../../plugins/memory-state.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import {
  readRunOperatorAuthority,
  runWithPreparedRunSourceScope,
  type AdmittedRunContext,
  type PreparedAgentRunAdmission,
} from "../admitted-run-context.js";
import { DEFAULT_CONTEXT_TOKENS } from "../defaults.js";
import { runContextEngineMaintenance } from "../embedded-agent-runner/context-engine-maintenance.js";
import {
  attachCompactionAccountingRecorder,
  readCompactionAccountingRecorder,
} from "../embedded-agent-runner/run/compaction-accounting-bridge.js";
import { estimateRenderedLlmBoundaryTokenPressure } from "../embedded-agent-runner/run/preemptive-compaction.js";
import { resolveAssembledRetryTurn } from "../embedded-agent-runner/tool-result-context-guard.js";
import { stripRuntimeContextCustomMessages } from "../internal-runtime-context.js";
import type { AgentMessage } from "../runtime/index.js";
import { sanitizeToolUseResultPairingForModel } from "../session-transcript-repair.js";
import {
  collectMessageTokenPressureFact,
  createFixedRequestTokenEstimator,
  createFreshLlmBoundaryTokenEstimator,
  estimateVariableRequestTokens,
  type FixedRequestTokenPressure,
} from "../sessions/context-token-pressure.js";
import {
  completedTurnMessageAnchor,
  type CompletedTurnMessageAnchor,
} from "../sessions/session-manager-message-anchor.js";
import {
  clearContextEngineAssemblySnapshot,
  readContextEngineAssemblyBudget,
  recordContextEngineAssemblySnapshot,
  type ContextEngineAssemblySnapshot,
} from "./context-engine-assembly-attempt.js";
import type { ContextEngineTurnAttemptFacts } from "./context-engine-turn-attempt.js";
import { captureContextEngineTurnOperatorSource } from "./context-engine-turn-authority.js";

export {
  buildAfterTurnRuntimeContext as buildHarnessContextEngineRuntimeContext,
  buildAfterTurnRuntimeContextFromUsage as buildHarnessContextEngineRuntimeContextFromUsage,
} from "../embedded-agent-runner/run/attempt-prompt-helpers.js";

function preparePreTurnRuntimeContext(
  runtimeContext: ContextEngineRuntimeContext | undefined,
  source: HarnessSourceScope,
): ContextEngineRuntimeContext | undefined {
  if (!runtimeContext) {
    return runtimeContext;
  }
  const { rewriteTranscriptEntries: _rewriteTranscriptEntries, ...fenced } = runtimeContext;
  attachCompactionAccountingRecorder(fenced, {
    ...readCompactionAccountingRecorder(runtimeContext),
    ...(source.admittedRunContext || source.preparedRunAdmission
      ? { operatorAuthority: readRunOperatorAuthority(source) }
      : {}),
  });
  return fenced;
}

type HarnessRuntimeSettingsParams = HarnessSourceScope & {
  runtimeSettings?: ContextEngineRuntimeSettings;
  contextEngineHostSupport?: ContextEngineHostSupport;
  harnessId?: string | null;
  runtimeId?: string | null;
  providerId?: string | null;
  requestedModelId?: string | null;
  modelId?: string | null;
  modelFamily?: string | null;
  tokenBudget?: number | null;
  maxOutputTokens?: number | null;
  fallbackReason?: string | null;
  degradedReason?: string | null;
  contextEngine?: ContextEngine;
};

type HarnessSourceScope = {
  admittedRunContext?: AdmittedRunContext;
  preparedRunAdmission?: PreparedAgentRunAdmission;
};

function runWithHarnessSourceFence<T>(
  params: HarnessSourceScope & { transcriptReadFence?: UserTurnTranscriptAdmissionReceipt },
  run: () => Promise<T>,
): Promise<T> {
  return runWithSessionTranscriptReadFence(params.transcriptReadFence, () =>
    runWithPreparedRunSourceScope(params, run),
  );
}

function buildHarnessContextEngineRuntimeSettings(
  params: HarnessRuntimeSettingsParams,
  tokenBudget = params.tokenBudget,
  maxOutputTokens = params.maxOutputTokens,
): ContextEngineRuntimeSettings {
  if (params.runtimeSettings !== undefined && params.runtimeSettings !== null) {
    return params.runtimeSettings;
  }
  const selectedId = params.contextEngine?.info.id;
  return buildContextEngineRuntimeSettings({
    contextEngineHost: params.contextEngineHostSupport ?? OPENCLAW_EMBEDDED_CONTEXT_ENGINE_HOST,
    harnessId: params.harnessId,
    runtimeId: params.runtimeId,
    provider: params.providerId,
    requestedModel: params.requestedModelId,
    resolvedModel: params.modelId ?? params.requestedModelId,
    modelFamily: params.modelFamily ?? null,
    selectedContextEngineId: selectedId,
    contextEngineSelectionSource:
      selectedId === "legacy" ? "default" : selectedId ? "configured" : "unknown",
    promptTokenBudget: tokenBudget,
    maxOutputTokens,
    fallbackReason: params.fallbackReason,
    degradedReason: params.degradedReason,
  });
}

export async function bootstrapHarnessContextEngine(
  params: Omit<HarnessRuntimeSettingsParams, "modelFamily"> & {
    hadSessionFile: boolean;
    sessionId: string;
    sessionKey?: string;
    sessionTarget?: ContextEngineSessionTarget;
    sessionFile: string;
    sessionManager?: unknown;
    runtimeContext?: ContextEngineRuntimeContext;
    transcriptReadFence?: UserTurnTranscriptAdmissionReceipt;
    runMaintenance?: typeof runHarnessContextEngineMaintenance;
    config?: OpenClawConfig;
    warn: (message: string) => void;
  },
): Promise<void> {
  if (
    !params.hadSessionFile ||
    !(params.contextEngine?.bootstrap || params.contextEngine?.maintain)
  ) {
    return;
  }
  await runWithHarnessSourceFence(params, async () => {
    try {
      const runtimeSettings = buildHarnessContextEngineRuntimeSettings(params);
      const runtimeContext = preparePreTurnRuntimeContext(params.runtimeContext, params);
      if (typeof params.contextEngine?.bootstrap === "function") {
        await params.contextEngine.bootstrap({
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          sessionTarget: params.sessionTarget,
          sessionFile: params.sessionFile,
          runtimeSettings,
          runtimeContext,
        });
      }
      await (params.runMaintenance ?? runHarnessContextEngineMaintenance)({
        contextEngine: params.contextEngine,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
        sessionTarget: params.sessionTarget,
        sessionFile: params.sessionFile,
        reason: "bootstrap",
        sessionManager: params.sessionManager,
        runtimeContext,
        runtimeSettings,
        config: params.config,
      });
    } catch (bootstrapErr) {
      params.warn(`context engine bootstrap failed: ${String(bootstrapErr)}`);
    }
  });
}

type HarnessContextEngineAssemblyParams = Omit<
  HarnessRuntimeSettingsParams,
  "modelId" | "tokenBudget"
> & {
  sessionId: string;
  sessionKey?: string;
  agentId?: string;
  messages: AgentMessage[];
  tokenBudget?: number;
  availableTools?: Set<string>;
  citationsMode?: MemoryCitationsMode;
  sandboxed?: boolean;
  memoryProjectKey?: string;
  modelId: string;
  prompt?: string;
  beforePrompt?: () => Promise<void>;
  runtimeContext?: ContextEngineRuntimeContext;
  transcriptReadFence?: UserTurnTranscriptAdmissionReceipt;
  promptBudget?: {
    contextTokens?: number;
    reserveTokens: number;
    inputTokens?: number;
    systemPrompt: string;
    compactedRetry?: Pick<
      Parameters<typeof createFreshLlmBoundaryTokenEstimator>[0],
      "estimateMessage" | "tools"
    >;
    prompt: string;
  };
};

export async function assembleHarnessContextEngine(params: HarnessContextEngineAssemblyParams) {
  clearContextEngineAssemblySnapshot();
  const contextEngine = params.contextEngine;
  if (!contextEngine) {
    return undefined;
  }
  const assembled = await runWithHarnessSourceFence(params, async () => {
    const tokenBudget = resolveAssemblyHistoryTokenBudget(params);
    const assembly = await assembleHarnessContextEngineWithinSourceScope(
      params,
      contextEngine,
      tokenBudget,
    );
    const bounded = boundContextEngineAssembly(
      assembly.result,
      params.contextEngineHostSupport?.id === "codex-app-server" &&
        params.runtimeId === "codex" &&
        !contextEngine.info.ownsCompaction
        ? undefined
        : resolveContextEngineTranscriptByteLimit(contextEngine),
      tokenBudget,
    );
    return { result: bounded, snapshot: assembly.snapshot };
  });
  recordContextEngineAssemblySnapshot(assembled.snapshot);
  return assembled.result;
}

function resolveAssemblyHistoryTokenBudget(
  params: HarnessContextEngineAssemblyParams,
  fixedTokenPressure?: FixedRequestTokenPressure,
  inputTokens = params.promptBudget?.inputTokens ?? 0,
) {
  const explicitBudget = params.runtimeSettings?.limits.promptTokenBudget ?? params.tokenBudget;
  const tokenBudget =
    params.tokenBudget === undefined
      ? explicitBudget
      : explicitBudget === undefined
        ? params.tokenBudget
        : Math.min(params.tokenBudget, explicitBudget);
  if (!params.promptBudget) {
    return tokenBudget;
  }
  const { contextTokens, reserveTokens, systemPrompt, prompt } = params.promptBudget;
  const budget = Math.max(1, Math.floor(contextTokens ?? DEFAULT_CONTEXT_TOKENS));
  const historyBudget = Math.max(
    1,
    Math.max(1, budget - Math.max(0, Math.floor(reserveTokens))) -
      Math.max(0, Math.floor(inputTokens)) -
      estimateRenderedLlmBoundaryTokenPressure({ systemPrompt, prompt, fixedTokenPressure }),
  );
  return tokenBudget === undefined ? historyBudget : Math.min(tokenBudget, historyBudget);
}

async function assembleHarnessContextEngineWithinSourceScope(
  params: HarnessContextEngineAssemblyParams,
  contextEngine: ContextEngine,
  tokenBudget: number | undefined,
  inputMessages = params.messages,
) {
  const maxOutputTokens = params.promptBudget
    ? Math.max(0, Math.floor(params.promptBudget.reserveTokens))
    : params.maxOutputTokens;
  const messages = inputMessages.slice();
  const runtimeSettings = buildHarnessContextEngineRuntimeSettings(
    params,
    tokenBudget,
    maxOutputTokens,
  );
  const snapshot: ContextEngineAssemblySnapshot = {
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    provider: params.providerId,
    modelId: params.modelId,
    tokenBudget,
  };
  const runtimeContext = preparePreTurnRuntimeContext(params.runtimeContext, params);
  const assemble = async () => {
    if (params.prompt !== undefined && params.beforePrompt) {
      await params.beforePrompt();
    }
    return contextEngine.assemble({
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      messages,
      tokenBudget,
      ...(params.availableTools ? { availableTools: params.availableTools } : {}),
      ...(params.citationsMode ? { citationsMode: params.citationsMode } : {}),
      model: params.modelId,
      runtimeSettings: {
        ...runtimeSettings,
        limits: { ...runtimeSettings.limits, promptTokenBudget: tokenBudget ?? null },
      },
      runtimeContext,
      ...(params.prompt !== undefined ? { prompt: params.prompt } : {}),
    });
  };
  const result =
    contextEngine.info.id === "legacy"
      ? await assemble()
      : await runWithPreparedMemoryPromptSection(
          {
            availableTools: params.availableTools ?? new Set(),
            citationsMode: params.citationsMode,
            agentId: params.agentId ?? resolveAgentIdFromSessionKey(params.sessionKey),
            agentSessionKey: params.sessionKey,
            sandboxed: params.sandboxed,
            projectKey: params.memoryProjectKey,
          },
          assemble,
        );
  return { result: ensureAssembleResultShape(result, contextEngine.info.id), snapshot };
}

type PreparedHarnessContextEnginePrompt = {
  estimateFixedRequest: ReturnType<typeof createFixedRequestTokenEstimator>;
  messages: AgentMessage[];
  systemPrompt: string;
  contextEnginePromptAuthority: NonNullable<AssembleResult["promptAuthority"]>;
  unwindowedContextEngineMessagesForPrecheck?: AgentMessage[];
};

export async function prepareHarnessContextEnginePrompt(
  params: Parameters<typeof assembleHarnessContextEngine>[0] & {
    promptBudget: NonNullable<Parameters<typeof assembleHarnessContextEngine>[0]["promptBudget"]>;
    activeTurn?: AgentMessage[];
    registerSystemPromptTransform?: (transform: (prompt: string) => string) => void;
    repairToolUseResultPairing: boolean;
    isOpenAIResponsesApi: boolean;
    warn: (message: string) => void;
  },
): Promise<PreparedHarnessContextEnginePrompt> {
  clearContextEngineAssemblySnapshot();
  const initial: PreparedHarnessContextEnginePrompt = {
    estimateFixedRequest: createFixedRequestTokenEstimator(),
    messages: params.messages,
    systemPrompt: params.promptBudget.systemPrompt,
    contextEnginePromptAuthority: "assembled",
  };
  const repair = (messages: AgentMessage[]) =>
    params.repairToolUseResultPairing
      ? sanitizeToolUseResultPairingForModel(messages, params.isOpenAIResponsesApi)
      : messages;
  const contextEngine = params.contextEngine;
  if (!contextEngine) {
    return { ...initial, messages: repair(initial.messages) };
  }
  let snapshot: ContextEngineAssemblySnapshot | undefined;
  const prepared = await runWithHarnessSourceFence(params, async () => {
    const pipelineMessages = repair(params.messages);
    const activeTurn = params.activeTurn && repair(params.activeTurn);
    const preassemblyMessages = pipelineMessages.concat(activeTurn ?? []);
    const { compactedRetry, systemPrompt, prompt, contextTokens } = params.promptBudget;
    const limit = contextTokens ?? DEFAULT_CONTEXT_TOKENS;
    const retryEstimator = (systemPromptAddition?: string) =>
      compactedRetry &&
      createFreshLlmBoundaryTokenEstimator({
        ...compactedRetry,
        systemPrompt: prependSystemPromptAdditionAfterCacheBoundary({
          systemPrompt,
          systemPromptAddition,
        }),
        retainCompletionUsage: true,
        safetyMargin: 1,
      });
    const initialEstimate = retryEstimator();
    const original =
      initialEstimate && activeTurn ? initialEstimate({ messages: activeTurn, prompt }) : 0;
    const tokenBudget = resolveAssemblyHistoryTokenBudget(
      params,
      initial.estimateFixedRequest({ systemPrompt }),
      compactedRetry && activeTurn && original <= limit
        ? estimateVariableRequestTokens(activeTurn, "")
        : undefined,
    );
    const prepareAssembly = (assembled: AssembleResult) => {
      const addition = assembled.systemPromptAddition;
      const estimate = addition ? retryEstimator(addition) : initialEstimate;
      const full =
        addition && estimate && activeTurn ? estimate({ messages: activeTurn, prompt }) : original;
      const { start, compacted } = resolveAssembledRetryTurn(
        assembled.messages,
        params.transcriptReadFence,
        compactedRetry ? activeTurn : undefined,
        full > limit,
      );
      const history = activeTurn ? assembled.messages.slice(0, start) : assembled.messages;
      const turn = compacted ? repair(compacted) : activeTurn;
      let cut = 0;
      if (estimate && turn && history.length) {
        const remaining = limit - (compacted ? estimate({ messages: turn, prompt }) : full);
        cut = selectBoundedContextStart(history, undefined, remaining, (index) => {
          const fact = collectMessageTokenPressureFact(
            history[index]!,
            true,
            compactedRetry?.estimateMessage,
          );
          return { bytes: 0, tokens: Math.max(fact.tokens, fact.completionTokens ?? 0) };
        });
      }
      const bounded = boundContextEngineAssembly(
        { ...assembled, messages: repair(cut ? history.slice(cut) : history) },
        resolveContextEngineTranscriptByteLimit(contextEngine),
        tokenBudget,
      );
      return turn ? { ...bounded, messages: bounded.messages.concat(turn) } : bounded;
    };
    let bounded: AssembleResult;
    let handingOff = false;
    const beforePrompt = async () => {
      handingOff = true;
      await params.beforePrompt?.();
      handingOff = false;
    };
    try {
      const assembled = await assembleHarnessContextEngineWithinSourceScope(
        {
          ...params,
          beforePrompt:
            params.beforePrompt && isActiveHarnessContextEngine(contextEngine)
              ? beforePrompt
              : undefined,
        },
        contextEngine,
        tokenBudget,
        pipelineMessages,
      );
      bounded = prepareAssembly(assembled.result);
      snapshot = assembled.snapshot;
    } catch (error) {
      if (handingOff) {
        throw error;
      }
      params.warn(`context engine assemble failed, using pipeline messages: ${String(error)}`);
      bounded = prepareAssembly({ messages: pipelineMessages, estimatedTokens: 0 });
    }
    const authority = bounded.promptAuthority ?? "assembled";
    const { systemPromptAddition } = bounded;
    const compose = (base: string) =>
      prependSystemPromptAdditionAfterCacheBoundary({ systemPrompt: base, systemPromptAddition });
    if (systemPromptAddition) {
      params.registerSystemPromptTransform?.(compose);
    }
    return {
      estimateFixedRequest: initial.estimateFixedRequest,
      messages: bounded.messages,
      systemPrompt: compose(initial.systemPrompt),
      contextEnginePromptAuthority: authority,
      ...(authority === "preassembly_may_overflow"
        ? { unwindowedContextEngineMessagesForPrecheck: preassemblyMessages }
        : {}),
    };
  });
  if (snapshot) {
    recordContextEngineAssemblySnapshot(snapshot);
  }
  return prepared;
}

function ensureAssembleResultShape(result: unknown, engineId: string): AssembleResult {
  if (!result || typeof result !== "object") {
    throw new Error(
      `context engine "${engineId}" assemble() returned an invalid result: expected an object with a "messages" array (got ${describeAssembleResultType(result)})`,
    );
  }
  const candidate = result as { messages?: unknown };
  if (!Array.isArray(candidate.messages)) {
    throw new Error(
      `context engine "${engineId}" assemble() returned an invalid result: expected an object with a "messages" array (got messages of type ${describeAssembleResultType(candidate.messages)})`,
    );
  }
  return result as AssembleResult;
}

function describeAssembleResultType(value: unknown): string {
  if (value === null) {
    return "null";
  }
  if (Array.isArray(value)) {
    return "array";
  }
  return typeof value;
}

export async function finalizeHarnessContextEngineTurn(
  params: Omit<HarnessRuntimeSettingsParams, "modelFamily" | "tokenBudget"> & {
    promptError: boolean;
    aborted: boolean;
    yieldAborted: boolean;
    sessionIdUsed: string;
    sessionKey?: string;
    sessionTarget?: ContextEngineSessionTarget;
    sessionFile: string;
    messagesSnapshot: AgentMessage[];
    prePromptMessageCount: number;
    tokenBudget?: number;
    runtimeContext?: ContextEngineRuntimeContext;
    runMaintenance?: typeof runHarnessContextEngineMaintenance;
    sessionManager?: unknown;
    config?: OpenClawConfig;
    warn: (message: string) => void;
    modelContextWindow?: number;
    abortSignal?: AbortSignal;
    turnCandidate?: {
      admission?: UserTurnTranscriptAdmissionReceipt;
      terminalEntryId?: string | null;
      [completedTurnMessageAnchor]?: CompletedTurnMessageAnchor;
      record: (facts: ContextEngineTurnAttemptFacts) => void;
    };
  },
) {
  if (!params.contextEngine || params.promptError || params.aborted || params.yieldAborted) {
    return { postTurnFinalizationSucceeded: true };
  }
  if (params.turnCandidate) {
    const { admission, terminalEntryId, record } = params.turnCandidate;
    if (admission && terminalEntryId) {
      const committed = params.turnCandidate[completedTurnMessageAnchor];
      if (!committed) {
        const { waitForSessionTranscriptProjection } =
          await import("../../config/sessions/session-transcript-reconcile.js");
        await waitForSessionTranscriptProjection(admission, params.abortSignal);
        params.abortSignal?.throwIfAborted();
      }
      const terminal = committed
        ? committed.anchor
        : await readActiveTranscriptEntryAnchorAsync(
            { ...admission, entryId: terminalEntryId },
            params.abortSignal,
          );
      params.abortSignal?.throwIfAborted();
      committed?.assertCurrent();
      if (terminal) {
        record({
          boundary: { admission, terminal },
          operatorSource: captureContextEngineTurnOperatorSource(params.runtimeContext, params),
          sessionIdUsed: params.sessionIdUsed,
          sessionKey: params.sessionKey,
          sessionTarget: params.sessionTarget,
          promptError: params.promptError,
          aborted: params.aborted,
          yieldAborted: params.yieldAborted,
          runtimeContext: {
            provider: params.providerId ?? undefined,
            modelId: params.modelId ?? undefined,
            modelContextWindow: params.modelContextWindow,
            tokenBudget:
              readContextEngineAssemblyBudget({
                sessionId: params.sessionIdUsed,
                sessionKey: params.sessionKey,
                provider: params.providerId,
                modelId: params.modelId,
              }) ?? params.tokenBudget,
            ...(params.runtimeContext?.promptCache
              ? { promptCache: params.runtimeContext.promptCache }
              : {}),
          },
        });
      }
    }
    return { postTurnFinalizationSucceeded: true };
  }

  const conversationSnapshot = buildContextEngineConversationSnapshot({
    messagesSnapshot: params.messagesSnapshot,
    prePromptMessageCount: params.prePromptMessageCount,
  });
  const runtimeSettings = buildHarnessContextEngineRuntimeSettings(params);
  const runtimeContext = params.runtimeContext;
  let postTurnFinalizationSucceeded = true;

  if (typeof params.contextEngine.afterTurn === "function") {
    try {
      await params.contextEngine.afterTurn({
        sessionId: params.sessionIdUsed,
        sessionKey: params.sessionKey,
        sessionTarget: params.sessionTarget,
        sessionFile: params.sessionFile,
        messages: conversationSnapshot.messages,
        prePromptMessageCount: conversationSnapshot.prePromptMessageCount,
        tokenBudget: params.tokenBudget,
        runtimeSettings,
        runtimeContext,
      });
    } catch (afterTurnErr) {
      postTurnFinalizationSucceeded = false;
      params.warn(`context engine afterTurn failed: ${String(afterTurnErr)}`);
    }
  } else {
    const newMessages = conversationSnapshot.messages.slice(
      conversationSnapshot.prePromptMessageCount,
    );
    if (newMessages.length > 0) {
      if (typeof params.contextEngine.ingestBatch === "function") {
        try {
          await params.contextEngine.ingestBatch({
            sessionId: params.sessionIdUsed,
            sessionKey: params.sessionKey,
            messages: newMessages,
          });
        } catch (ingestErr) {
          postTurnFinalizationSucceeded = false;
          params.warn(`context engine ingest failed: ${String(ingestErr)}`);
        }
      } else {
        for (const msg of newMessages) {
          try {
            await params.contextEngine.ingest?.({
              sessionId: params.sessionIdUsed,
              sessionKey: params.sessionKey,
              message: msg,
            });
          } catch (ingestErr) {
            postTurnFinalizationSucceeded = false;
            params.warn(`context engine ingest failed: ${String(ingestErr)}`);
          }
        }
      }
    }
  }

  if (postTurnFinalizationSucceeded) {
    await (params.runMaintenance ?? runHarnessContextEngineMaintenance)({
      contextEngine: params.contextEngine,
      sessionId: params.sessionIdUsed,
      sessionKey: params.sessionKey,
      sessionTarget: params.sessionTarget,
      sessionFile: params.sessionFile,
      reason: "turn",
      sessionManager: params.sessionManager,
      runtimeContext,
      runtimeSettings,
      config: params.config,
    });
  }

  return { postTurnFinalizationSucceeded };
}

function buildContextEngineConversationSnapshot(params: {
  messagesSnapshot: AgentMessage[];
  prePromptMessageCount: number;
}): { messages: AgentMessage[]; prePromptMessageCount: number } {
  const prePromptMessages = stripRuntimeContextCustomMessages(
    params.messagesSnapshot.slice(0, params.prePromptMessageCount),
  );
  const turnMessages = stripRuntimeContextCustomMessages(
    params.messagesSnapshot.slice(params.prePromptMessageCount),
  );
  return {
    messages: [...prePromptMessages, ...turnMessages],
    prePromptMessageCount: prePromptMessages.length,
  };
}

export async function runHarnessContextEngineMaintenance(
  params: Omit<HarnessRuntimeSettingsParams, "modelFamily"> & {
    sessionId: string;
    sessionKey?: string;
    sessionTarget?: ContextEngineSessionTarget;
    sessionFile: string;
    reason: "bootstrap" | "compaction" | "turn";
    sessionManager?: unknown;
    runtimeContext?: ContextEngineRuntimeContext;
    executionMode?: "foreground" | "background";
    onDeferredMaintenance?: (promise: Promise<void>) => void;
    withSessionManagerRewriteLock?: <T>(operation: () => Promise<T> | T) => Promise<T>;
    config?: OpenClawConfig;
  },
) {
  const runtimeSettings = buildHarnessContextEngineRuntimeSettings(params);
  return await runContextEngineMaintenance({
    contextEngine: params.contextEngine,
    sessionId: params.sessionId,
    sessionKey: params.sessionKey,
    sessionTarget: params.sessionTarget,
    sessionFile: params.sessionFile,
    reason: params.reason,
    sessionManager: params.sessionManager as Parameters<
      typeof runContextEngineMaintenance
    >[0]["sessionManager"],
    withSessionManagerRewriteLock: params.withSessionManagerRewriteLock,
    runtimeContext: params.runtimeContext,
    runtimeSettings,
    executionMode: params.executionMode,
    onDeferredMaintenance: params.onDeferredMaintenance,
    config: params.config,
  });
}

export function isActiveHarnessContextEngine(
  contextEngine: ContextEngine | undefined,
): contextEngine is ContextEngine {
  return Boolean(contextEngine && contextEngine.info.id !== "legacy");
}
