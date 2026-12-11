import { isDeepStrictEqual } from "node:util";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { runWithSessionTranscriptReadFence } from "../../config/sessions/session-transcript-read-fence.js";
import { boundContextEngineAssembly } from "../../context-engine/bounded-context.js";
import { resolveContextEngineTranscriptByteLimit } from "../../context-engine/registry.js";
import type {
  ContextEngine,
  ContextEngineAssembleBudget,
  ContextEngineRuntimeContext,
  ContextEngineRuntimeSettings,
  ContextEngineSessionTarget,
} from "../../context-engine/types.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  runWithPreparedMemoryPromptSection,
  type MemoryPromptSectionParams,
  type PreparedMemoryPromptSection,
} from "../../plugins/memory-state.js";
import { projectRecordedModelPrompt } from "../../sessions/user-turn-transcript.message.js";
import type { UserTurnTranscriptAdmissionReceipt } from "../../sessions/user-turn-transcript.types.js";
import { mapArrayIfChanged } from "../../shared/map-array-if-changed.js";
import { resolveEffectiveCompactionReserveTokens } from "../agent-compaction-constants.js";
import { historyLengthBeforeUser } from "../internal-runtime-context.js";
import type { Agent, AgentMessage } from "../runtime/index.js";
import { createFreshLlmBoundaryTokenEstimator } from "../sessions/context-token-pressure.js";
import { resolveToolResultContextMaxChars } from "../tool-result-limits.js";
import { log } from "./logger.js";
import {
  TOOL_IMAGE_CHARS,
  TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE,
  type MessageCharEstimateCache,
  estimateMessageChars,
  formatImageOmissionNotice,
  estimateMessageCharsCached,
  getToolResultText,
  isToolResultMessage,
} from "./tool-result-char-estimator.js";
import { isToolResultTextBlock } from "./tool-result-text-budget.js";
import {
  formatOmittedCharsNotice,
  truncateToolResultMessage,
  truncateToolResultText,
} from "./tool-result-truncation.js";

function replaceToolResultContent(
  msg: AgentMessage,
  replacement: string | unknown[],
): AgentMessage {
  const content = (msg as { content?: unknown }).content;
  const result = {
    ...msg,
    content:
      typeof replacement === "string" && !(typeof content === "string" || content === undefined)
        ? [{ type: "text", text: replacement }]
        : replacement,
  } as AgentMessage;
  Reflect.deleteProperty(result, "details");
  return result;
}

function truncateToolResultToChars(
  msg: AgentMessage,
  maxChars: number,
  cache: MessageCharEstimateCache,
): AgentMessage {
  if (!isToolResultMessage(msg)) {
    return msg;
  }

  const estimatedChars = estimateMessageCharsCached(msg, cache);
  if (estimatedChars <= maxChars) {
    return msg;
  }
  const content = (msg as { content?: unknown }).content;
  if (Array.isArray(content)) {
    const isImage = (block: unknown) =>
      Boolean(block) && typeof block === "object" && (block as { type?: unknown }).type === "image";
    const isText = (block: unknown): block is { type: "text"; text: string } =>
      isToolResultTextBlock(block) && block.type === "text";
    const imageCount = content.filter(isImage).length;
    const projectContent = (retainedContent: unknown[], noticeText?: string) => {
      const notice = noticeText ? [{ type: "text", text: noticeText }] : [];
      const reservedChars = estimateMessageChars(msg, [
        ...retainedContent.filter((block) => !isText(block)),
        ...notice,
      ]);
      const bounded = truncateToolResultMessage(
        replaceToolResultContent(msg, retainedContent),
        Math.max(0, maxChars - reservedChars),
        { minimumRawWeight: TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE },
      );
      // SAFETY: Array input is preserved or mapped to another array by truncateToolResultMessage.
      const boundedContent = (bounded as { content: unknown[] }).content;
      return {
        message: replaceToolResultContent(msg, [...boundedContent, ...notice]),
        compactedText: boundedContent.length < retainedContent.length,
        boundedContent,
      };
    };

    // Image cost alone rules out larger prefixes. The allocator still reserves
    // other non-text content and preserves diagnostic tails and short text blocks.
    const maxRetainedImages = Math.min(imageCount, Math.floor(maxChars / TOOL_IMAGE_CHARS));
    for (let retainedImages = maxRetainedImages; retainedImages >= 0; retainedImages -= 1) {
      let seenImages = 0;
      const retainedContent = content.filter(
        (block) => !isImage(block) || ++seenImages <= retainedImages,
      );
      const { message, compactedText, boundedContent } = projectContent(
        retainedContent,
        retainedImages < imageCount
          ? formatImageOmissionNotice(imageCount, retainedImages)
          : undefined,
      );
      if (
        !compactedText &&
        retainedContent.some((block, index) => {
          const projectedBlock = boundedContent[index];
          return isText(block) && block.text && (!isText(projectedBlock) || !projectedBlock.text);
        })
      ) {
        continue;
      }
      if (estimateMessageCharsCached(message, cache) <= maxChars) {
        return message;
      }
    }
    // Dropping unfit non-text content must not flatten away surviving semantic
    // blocks. Reserve a visible notice even when only omission markers can fit.
    const omittedChars = estimateMessageChars(
      msg,
      content.filter((block) => !isText(block)),
    );
    return projectContent(
      content.filter(isText),
      imageCount > 0
        ? formatImageOmissionNotice(imageCount, 0)
        : formatOmittedCharsNotice(
            Math.max(1, Math.floor(omittedChars / TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE)),
          ),
    ).message;
  }

  const truncatedText = truncateToolResultText(getToolResultText(msg), maxChars, {
    minKeepChars: 0,
    minimumRawWeight: TOOL_RESULT_CHARS_PER_TOKEN_ESTIMATE,
  });
  return replaceToolResultContent(msg, truncatedText);
}

type RequestToolSchemas = Parameters<typeof createFreshLlmBoundaryTokenEstimator>[0]["tools"];

// Budgets mid-turn history in raw token units so a view that fills it exactly
// still passes the mid-turn precheck for the same request. When the provider measured
// the view this hook sent last, the budget scales by measured over estimated tokens of
// that same view, so dense content cannot push the real request past the prompt budget.
function resolveMidTurnHistoryTokenBudget(params: {
  budget: ContextEngineAssembleBudget;
  systemPrompt?: string;
  tools?: RequestToolSchemas;
  pendingMessages: AgentMessage[];
  measured?: { promptTokens: number; view: AgentMessage[] };
}): number {
  // Price fixed content and assembled history in the precheck's nominal units.
  // The pending exchange already carries the active prompt.
  const { contextWindowTokens, reserveTokens } = params.budget;
  const promptBudget =
    Math.max(1, Math.floor(contextWindowTokens)) -
    resolveEffectiveCompactionReserveTokens({
      contextTokenBudget: contextWindowTokens,
      reserveTokens,
    });
  const estimate = createFreshLlmBoundaryTokenEstimator({
    systemPrompt: params.systemPrompt,
    tools: params.tools,
    retainCompletionUsage: true,
    safetyMargin: 1,
  });
  const price = (messages: AgentMessage[]) =>
    estimate({
      messages: messages.map((message) => projectRecordedModelPrompt(message)),
      prompt: "",
    });
  // The outer tool-result guard caps each result after this hook, so the provider
  // measured the capped view.
  const maxChars = resolveToolResultContextMaxChars(contextWindowTokens);
  const cache: MessageCharEstimateCache = new WeakMap();
  const scale = params.measured
    ? Math.max(
        1,
        params.measured.promptTokens /
          price(
            params.measured.view.map((message) =>
              truncateToolResultToChars(message, maxChars, cache),
            ),
          ),
      )
    : 1;
  return Math.max(1, Math.floor(promptBudget / scale - price(params.pendingMessages)));
}

// An engine that projects the active turn returns it last and in order. The admitted
// prompt, assistant tool calls and carriers stay host-owned; only tool output may change.
// The engine saw a copy, so the outgoing turn is rebuilt from the host's own messages.
function readProjectedActiveTurn(assembled: AgentMessage[], activeTurn: AgentMessage[]) {
  const projected = assembled.slice(assembled.length - activeTurn.length);
  const sent = structuredClone(activeTurn);
  if (projected.length !== activeTurn.length) {
    throw new Error("context engine changed the active turn beyond tool result content");
  }
  return projected.map((message, index) => {
    const original = activeTurn[index]!;
    const expected = sent[index]!;
    if (
      message.role !== "toolResult" ||
      original.role !== "toolResult" ||
      expected.role !== "toolResult"
    ) {
      if (!isDeepStrictEqual(message, expected)) {
        throw new Error("context engine changed the active turn beyond tool result content");
      }
      return original;
    }
    const { content, details: _details, ...kept } = message;
    const { content: sentContent, details: _sentDetails, ...expectedKept } = expected;
    if (!Array.isArray(content) || !isDeepStrictEqual(kept, expectedKept)) {
      throw new Error("context engine changed the active turn beyond tool result content");
    }
    return isDeepStrictEqual(content, sentContent)
      ? original
      : Object.assign({}, original, { content });
  });
}

/**
 * Reassemble each tool-loop iteration for engines that own compaction.
 * Admitted turns advance through their accepted-turn owner; standalone
 * attempts retain their eager lifecycle and finalization checkpoint.
 */
export function installContextEngineLoopHook(params: {
  agent: Pick<Agent, "transformContext">;
  contextEngine: ContextEngine;
  sessionId: string;
  sessionKey?: string;
  sessionTarget?: ContextEngineSessionTarget;
  sessionFile: string;
  tokenBudget?: number;
  getSystemPrompt?: () => string | undefined;
  getTools?: () => RequestToolSchemas;
  modelId: string;
  repairAssembledMessages?: (messages: AgentMessage[]) => AgentMessage[];
  getPrePromptMessageCount?: () => number;
  retryAdmission?: UserTurnTranscriptAdmissionReceipt;
  getCurrentUserIdempotencyKey?: () => string | undefined;
  onAfterTurnCheckpoint?: (messageCount: number) => void;
  memoryPrompt?: Omit<MemoryPromptSectionParams, "availableTools" | "agentSessionKey">;
  deferredTurn?: { prompt: string; readonly availableTools: Set<string> };
  getRuntimeContext?: (params: {
    messages: AgentMessage[];
    prePromptMessageCount: number;
  }) => ContextEngineRuntimeContext | undefined;
  /** Prices the pre-assembly request with the host's context-pressure owner. */
  getAssemblyBudget?: (messages: AgentMessage[]) => ContextEngineAssembleBudget;
  /** Reports whether the latest mid-turn assembly asked for a compaction. */
  onCompactionRequest?: (requested: boolean) => void;
  /** A projected tool result differs from what the previous request carried. */
  onActiveTurnRewrite?: () => void;
  runtimeSettings?: ContextEngineRuntimeSettings;
}): () => void {
  const { contextEngine, sessionId, sessionKey, sessionFile, tokenBudget, modelId } = params;
  const sessionIdentity = { sessionId, sessionKey };
  const mutableAgent = params.agent;
  const originalTransformContext = mutableAgent.transformContext;
  let lastSeenLength: number | null = null;
  let lastAssembledView: AgentMessage[] | null = null;
  let lastSourceMessages: AgentMessage[] | null = null;
  // The view the previous request carried, which its measured usage describes.
  let lastSentView: AgentMessage[] | null = null;
  const memoryCache: { section?: PreparedMemoryPromptSection } = {};
  const projectsActiveTurn = contextEngine.info.activeTurnProjection === "tool-results";

  mutableAgent.transformContext = async (messages, signal) => {
    signal?.throwIfAborted();
    const transformed = originalTransformContext
      ? await originalTransformContext.call(mutableAgent, messages, signal)
      : messages;
    signal?.throwIfAborted();
    const sourceMessages = Array.isArray(transformed) ? transformed : messages;
    if (!contextEngine.info.ownsCompaction) {
      return sourceMessages;
    }
    const transcriptMessages = sourceMessages;
    const providerMessages = sourceMessages;
    const sourceHistoryChanged =
      lastSeenLength != null &&
      lastSourceMessages != null &&
      (transcriptMessages.length < lastSeenLength ||
        (transcriptMessages.length === lastSeenLength &&
          transcriptMessages.some((message, index) => message !== lastSourceMessages?.[index])));
    if (sourceHistoryChanged) {
      lastSeenLength = null;
      lastAssembledView = null;
      lastSentView = null;
    }

    // Seed the loop fence from the attempt's pre-prompt message count when available.
    // This keeps the first real post-tool-call iteration eligible for compaction even
    // if the hook's first observed call happens after tool results were appended.
    const initialCount = params.getPrePromptMessageCount?.();
    const prePromptMessageCount = Math.max(
      0,
      Math.min(
        transcriptMessages.length,
        lastSeenLength ?? initialCount ?? transcriptMessages.length,
      ),
    );

    const retryKey = params.retryAdmission?.idempotencyKey;
    const retryStart = retryKey
      ? historyLengthBeforeUser(providerMessages, retryKey)
      : providerMessages.length;
    const restored = retryKey && retryStart < Math.min(initialCount ?? 0, providerMessages.length);
    const firstRestoredView = restored && lastSeenLength === null;
    const hasNewMessages = transcriptMessages.length > prePromptMessageCount;
    if (!hasNewMessages && !(projectsActiveTurn && firstRestoredView)) {
      lastSeenLength = prePromptMessageCount;
      lastSourceMessages = transcriptMessages;
      lastSentView = lastAssembledView ?? providerMessages;
      return lastSentView;
    }
    const preassemblyMessages = providerMessages.slice();
    try {
      // The tool loop gets the after-turn runtime context: no transcript rewrite capability.
      const runtimeContext = params.getRuntimeContext?.({
        messages: transcriptMessages,
        prePromptMessageCount,
      });
      if (!params.deferredTurn) {
        if (typeof contextEngine.afterTurn === "function") {
          await contextEngine.afterTurn({
            ...sessionIdentity,
            sessionTarget: params.sessionTarget,
            sessionFile,
            messages: transcriptMessages,
            prePromptMessageCount,
            tokenBudget,
            runtimeContext,
            runtimeSettings: params.runtimeSettings,
          });
        } else {
          const newMessages = transcriptMessages.slice(prePromptMessageCount);
          if (typeof contextEngine.ingestBatch === "function") {
            await contextEngine.ingestBatch({
              ...sessionIdentity,
              messages: newMessages,
            });
          } else {
            for (const message of newMessages) {
              await contextEngine.ingest({
                ...sessionIdentity,
                message,
              });
              signal?.throwIfAborted();
            }
          }
        }
        signal?.throwIfAborted();
        params.onAfterTurnCheckpoint?.(transcriptMessages.length);
      }
      lastSeenLength = transcriptMessages.length;
      lastSourceMessages = transcriptMessages;
      const historyLength = params.deferredTurn
        ? Math.min(
            initialCount ?? 0,
            retryKey
              ? retryStart
              : historyLengthBeforeUser(providerMessages, params.getCurrentUserIdempotencyKey?.()),
          )
        : providerMessages.length;
      const pendingMessages = providerMessages.slice(historyLength);
      // A projecting engine receives the active turn after the history and returns it.
      const projecting = projectsActiveTurn && pendingMessages.length > 0;
      const budget = params.getAssemblyBudget?.(providerMessages);
      const response = transcriptMessages.findLast((message) => message.role === "assistant");
      const measuredUsage =
        response?.role === "assistant" ? response.usage?.contextUsage : undefined;
      const assemblyInput = {
        ...sessionIdentity,
        // The engine gets a copy of the active turn so the host keeps the originals to check.
        messages: [
          ...providerMessages.slice(0, historyLength),
          ...(projecting ? structuredClone(pendingMessages) : []),
        ],
        ...params.deferredTurn,
        citationsMode: params.memoryPrompt?.citationsMode,
        tokenBudget:
          budget &&
          resolveMidTurnHistoryTokenBudget({
            budget,
            systemPrompt: params.getSystemPrompt?.(),
            tools: params.getTools?.(),
            pendingMessages: projecting ? [] : pendingMessages,
            ...(lastSentView && measuredUsage?.state === "available"
              ? { measured: { promptTokens: measuredUsage.promptTokens, view: lastSentView } }
              : {}),
          }),
        model: modelId,
        runtimeSettings: params.runtimeSettings,
        runtimeContext,
        budget,
      };
      const assemble = () => {
        signal?.throwIfAborted();
        return contextEngine.assemble(assemblyInput);
      };
      const assembled = await runWithSessionTranscriptReadFence(params.retryAdmission, () =>
        contextEngine.info.id === "legacy"
          ? assemble()
          : runWithPreparedMemoryPromptSection(
              {
                ...params.memoryPrompt,
                agentSessionKey: sessionKey,
                availableTools: assemblyInput.availableTools ?? new Set(),
              },
              assemble,
              memoryCache,
            ),
      );
      signal?.throwIfAborted();
      if (!contextEngine.info.ownsCompaction) {
        params.onCompactionRequest?.(false);
        return providerMessages;
      }
      if (!assembled || !Array.isArray(assembled.messages)) {
        throw new Error("context engine assembly returned invalid messages");
      }
      const active = projecting
        ? readProjectedActiveTurn(assembled.messages, pendingMessages)
        : pendingMessages;
      let history = projecting ? assembled.messages.slice(0, -active.length) : assembled.messages;
      if (restored) {
        history = history.slice(0, historyLengthBeforeUser(history, retryKey));
        history = boundContextEngineAssembly(
          { ...assembled, messages: params.repairAssembledMessages?.(history) ?? history },
          resolveContextEngineTranscriptByteLimit(contextEngine),
        ).messages;
      }
      if (projecting) {
        // Tool output the previous request already carried changes its cached prefix.
        const sent = new Map(
          (lastSentView ?? []).flatMap((message) =>
            message.role === "toolResult" ? [[message.toolCallId, message.content]] : [],
          ),
        );
        if (
          active.some(
            (message) =>
              message.role === "toolResult" &&
              sent.has(message.toolCallId) &&
              !isDeepStrictEqual(sent.get(message.toolCallId), message.content),
          )
        ) {
          params.onActiveTurnRewrite?.();
        }
      }
      const modelMessages = active.length ? history.concat(active) : history;
      params.onCompactionRequest?.(hasNewMessages && assembled.requestCompaction === true);
      lastAssembledView = params.repairAssembledMessages?.(modelMessages) ?? modelMessages;
      lastSentView = lastAssembledView;
      return lastAssembledView;
    } catch (error) {
      params.onCompactionRequest?.(false);
      // Restore the provider array even when afterTurn mutated it before failing.
      providerMessages.splice(0, providerMessages.length, ...preassemblyMessages);
      signal?.throwIfAborted();
      log.warn(
        `[context-engine] context engine ${contextEngine.info.id} mid-turn assembly failed; ` +
          `sending unassembled history error=${truncateUtf16Safe(formatErrorMessage(error), 300)}`,
      );
      // Retry from the original fence so failed assembly cannot consume history.
      lastSeenLength = prePromptMessageCount;
      lastAssembledView = null;
      lastSourceMessages = transcriptMessages;
    }

    lastSentView = providerMessages;
    return providerMessages;
  };

  return () => {
    mutableAgent.transformContext = originalTransformContext;
    memoryCache.section = undefined;
    // The removed hook stays reachable from retained run callbacks; drop its assembled history.
    lastAssembledView = null;
    lastSourceMessages = null;
    lastSentView = null;
  };
}

export function installToolResultContextGuard(params: {
  agent: Pick<Agent, "transformContext">;
  contextWindowTokens: number;
}): () => void {
  const maxSingleToolResultChars = resolveToolResultContextMaxChars(params.contextWindowTokens);

  const mutableAgent = params.agent;
  const originalTransformContext = mutableAgent.transformContext;

  mutableAgent.transformContext = async (messages, signal) => {
    const transformed = originalTransformContext
      ? await originalTransformContext.call(mutableAgent, messages, signal)
      : messages;

    const sourceMessages = Array.isArray(transformed) ? transformed : messages;
    const estimateCache = new WeakMap<AgentMessage, number>();
    return mapArrayIfChanged(sourceMessages, (message) =>
      truncateToolResultToChars(message, maxSingleToolResultChars, estimateCache),
    );
  };

  return () => {
    mutableAgent.transformContext = originalTransformContext;
  };
}
