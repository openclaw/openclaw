import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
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
import { extractTextFromChatContent } from "../../shared/chat-content.js";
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
import { matchesRecordedToolResult } from "./tool-result-projection-key.js";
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

function resolveMidTurnHistoryTokenBudget(params: {
  budget: ContextEngineAssembleBudget;
  systemPrompt?: string;
  tools?: RequestToolSchemas;
  pendingMessages: AgentMessage[];
  measured?: { promptTokens: number; view: AgentMessage[] };
}): number {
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

function transcriptEntryId(message: AgentMessage) {
  const entry: unknown = Reflect.get(message, Symbol.for("lossless-claw.transcriptEntryMeta"));
  return isRecord(entry) ? entry.entryId : undefined;
}

function matchesRetryInput(original: AgentMessage, imported: AgentMessage, entryId?: string) {
  if (original.role !== "user" || imported.role !== "user") {
    return false;
  }
  const key = Reflect.get(imported, "idempotencyKey");
  if (key) {
    return key === Reflect.get(original, "idempotencyKey");
  }
  const recorded = transcriptEntryId(imported);
  if (recorded && entryId) {
    return recorded === entryId;
  }
  const source = extractTextFromChatContent(original.content);
  const text = extractTextFromChatContent(imported.content);
  if (!source || !text) {
    return isDeepStrictEqual(original.content, imported.content);
  }
  const hasImage =
    Array.isArray(original.content) && original.content.some((part) => part.type === "image");
  if (hasImage && recorded && text === source) {
    return isDeepStrictEqual(original.content, imported.content);
  }
  return text === source || (hasImage && text.startsWith(`${source} `));
}

function callArguments(message: AgentMessage | undefined) {
  return message?.role === "assistant"
    ? message.content.filter((part) => part.type === "toolCall").map((call) => call.arguments)
    : [];
}

export function resolveAssembledRetryTurn(
  messages: AgentMessage[],
  admission: UserTurnTranscriptAdmissionReceipt | undefined,
  activeTurn: AgentMessage[] | undefined,
  rebuild = true,
) {
  if (!admission?.idempotencyKey) {
    return { start: messages.length };
  }
  const anchor = messages.findLastIndex(
    (message) =>
      message.role === "user" &&
      (Reflect.get(message, "idempotencyKey") === admission.idempotencyKey ||
        (admission.entryId && transcriptEntryId(message) === admission.entryId)),
  );
  const keyed = anchor < 0 ? messages.length : anchor;
  if (!activeTurn || (!rebuild && anchor >= 0)) {
    return { start: keyed };
  }
  let end = messages.length - 1;
  let pending = activeTurn.length - 1;
  while (end >= 0 && pending >= 0 && matchesRetryInput(activeTurn[pending]!, messages[end]!)) {
    end--;
    pending--;
  }
  const matchesExchange = (index: number, imported: number) => {
    const result = messages[imported];
    return (
      result?.role === "toolResult" &&
      matchesRecordedToolResult(activeTurn[index], result) &&
      isDeepStrictEqual(callArguments(activeTurn[index - 1]), callArguments(messages[imported - 1]))
    );
  };
  const matchesLast = (_message: AgentMessage, index: number) => matchesExchange(index, end);
  const tail = activeTurn.findLastIndex(matchesLast);
  if (tail < 0 || activeTurn.findIndex(matchesLast) !== tail) {
    return { start: keyed };
  }

  const reversed: AgentMessage[] = [];
  let start = messages.length;
  let retained = 0;
  let cursor = tail + 1;
  const restoreInputs = (from: number) => {
    for (let i = cursor - 1; i >= from; i--) {
      const input = activeTurn[i]!;
      if (input.role !== "assistant" && input.role !== "toolResult") {
        reversed.push(input);
      }
    }
  };
  for (let i = end; i >= 0 && cursor > 0; i--) {
    const message = messages[i]!;
    let index = cursor - 1;
    if (message.role === "toolResult") {
      while (index >= 0 && !matchesExchange(index, i)) {
        index--;
      }
      if (index < 0) {
        if (keyed < messages.length) {
          return { start: keyed };
        }
        break;
      }
      const call = activeTurn[index - 1];
      const gap = index === tail || index + 1 !== cursor;
      if (gap && activeTurn[index + 1]?.role === "toolResult") {
        return { start: keyed };
      }
      restoreInputs(index + 1);
      const resume = index === tail && tail + 1 < activeTurn.length && call?.role === "assistant";
      reversed.push(resume ? activeTurn[index]! : message);
      if (messages[i - 1]?.role === "assistant") {
        i--;
        reversed.push(resume ? call : messages[i]!);
      }
    } else if (message.role === "user") {
      if (!rebuild && transcriptEntryId(message)) {
        break;
      }
      while (index >= 0) {
        const entryId = index === 0 ? admission.entryId : undefined;
        if (matchesRetryInput(activeTurn[index]!, message, entryId)) {
          break;
        }
        index--;
      }
      if (index < 0) {
        if (!rebuild) {
          break;
        }
        reversed.push(message);
        continue;
      }
      restoreInputs(index);
    } else {
      if (message.role !== "custom") {
        reversed.push(message);
      }
      continue;
    }
    cursor = index;
    start = i;
    retained = reversed.length;
  }
  if (!rebuild) {
    return { start };
  }
  reversed.length = retained;
  restoreInputs(0);
  const compacted = reversed.toReversed().concat(activeTurn.slice(tail + 1));
  return { start: Math.min(start, keyed), compacted };
}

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
  compactedRetry?: boolean;
  retryAdmission?: UserTurnTranscriptAdmissionReceipt;
  getCurrentUserIdempotencyKey?: () => string | undefined;
  onAfterTurnCheckpoint?: (messageCount: number) => void;
  memoryPrompt?: Omit<MemoryPromptSectionParams, "availableTools" | "agentSessionKey">;
  deferredTurn?: { prompt: string; readonly availableTools: Set<string> };
  getRuntimeContext?: (params: {
    messages: AgentMessage[];
    prePromptMessageCount: number;
  }) => ContextEngineRuntimeContext | undefined;
  getAssemblyBudget?: (messages: AgentMessage[]) => ContextEngineAssembleBudget;
  onCompactionRequest?: (requested: boolean) => void;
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
    const restoredCount = Math.min(initialCount ?? 0, providerMessages.length);
    const restored = retryKey && retryStart < restoredCount;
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
      const projecting = projectsActiveTurn && pendingMessages.length > 0;
      const budget = params.getAssemblyBudget?.(providerMessages);
      const response = transcriptMessages.findLast((message) => message.role === "assistant");
      const measuredUsage =
        response?.role === "assistant" ? response.usage?.contextUsage : undefined;
      const assemblyInput = {
        ...sessionIdentity,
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
        const { start } = resolveAssembledRetryTurn(
          history,
          params.retryAdmission,
          params.compactedRetry ? providerMessages.slice(retryStart, restoredCount) : undefined,
        );
        history = history.slice(0, start);
        history = boundContextEngineAssembly(
          { ...assembled, messages: params.repairAssembledMessages?.(history) ?? history },
          resolveContextEngineTranscriptByteLimit(contextEngine),
        ).messages;
      }
      if (projecting) {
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
      providerMessages.splice(0, providerMessages.length, ...preassemblyMessages);
      signal?.throwIfAborted();
      log.warn(
        `[context-engine] context engine ${contextEngine.info.id} mid-turn assembly failed; ` +
          `sending unassembled history error=${truncateUtf16Safe(formatErrorMessage(error), 300)}`,
      );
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
