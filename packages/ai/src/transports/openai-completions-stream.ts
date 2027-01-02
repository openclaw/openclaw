import { randomUUID } from "node:crypto";
import type {
  AssistantMessageEvent,
  Model,
  TextContent as TextBlock,
  ThinkingContent as ThinkingBlock,
  ToolCall,
} from "@openclaw/llm-core";
import {
  appendAssistantThinking,
  getStreamTimingInterest,
  recordAssistantEventSnapshot,
} from "@openclaw/llm-core/event-stream";
import {
  asNonNegativeFiniteNumber,
  asNonNegativeInteger,
  asPositiveFiniteNumber,
} from "@openclaw/normalization-core/number-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonEmptyStringPreservingWhitespace } from "@openclaw/normalization-core/string-coerce";
import type { ChatCompletion, ChatCompletionChunk } from "openai/resources/chat/completions.js";
import { getAiTransportHost } from "../host.js";
import type { OpenAICompletionsOptions } from "../provider-options.js";
import {
  createOpenAICompletionsToolCallDeltaNormalizer,
  createOpenAIEncryptedToolCallReasoningTracker,
  finalizeOpenAICompletionsToolCalls,
  hasOpenAICompletionsDeltaContent,
} from "../providers/openai-completions-tool-calls.js";
import type { applyResponsesServiceTierPricing } from "../providers/openai-responses-shared.js";
import { mapOpenAIStopReason } from "../providers/openai-stop-reason.js";
import {
  appendAssistantMessageDiagnostic,
  recordSuppressedReasoning,
  REASONING_DISABLED_ERROR_CODE,
} from "../utils/diagnostics.js";
import {
  createToolArgumentPreviewSchedule,
  parseStreamingJson,
  type ToolArgumentPreviewSchedule,
} from "../utils/json-parse.js";
import { notifyLlmRequestActivity } from "../utils/llm-request-activity.js";
import { createDeepSeekTextFilter } from "./deepseek-text-filter.js";
import {
  detectOpenAICompletionsCompat,
  resolveCompletionsReasoningField,
} from "./openai-completions-compat.js";
import { createDsmlRecoverer } from "./openai-completions-dsml.js";
import { createGemmaToolCallRecoverer } from "./openai-completions-gemma.js";
import {
  isEchoedReasoningField,
  observesStreamedReasoning,
  requiresReasoningContentReplay,
} from "./openai-completions-reasoning-replay.js";
import { getCompat } from "./openai-transport-params.js";
import {
  isOpenAICompletionsThinkingEnabled,
  readStreamErrorPayload,
  log,
  measureUtf8AppendBytes,
  parseOpenAICompletionsUsage,
  readOpenAICompletionsContentDeltas,
  readOpenAICompletionsReasoningBatch,
  type MutableAssistantOutput,
  type OpenAICompletionsContentDelta as CompletionsReasoningDelta,
  type OpenAICompletionsTextSource,
  type OpenAIModeModel,
  detachPartialSnapshot,
} from "./openai-transport-shared.js";
import type { RecoveredTextToolCall, TextToolCallRecoveryPart } from "./text-tool-call-recovery.js";
import { iterateModelStream, throwIfModelStreamAborted } from "./transport-stream-shared.js";

let reasoningParserModule:
  | Promise<typeof import("../utils/reasoning-tag-text-partitioner.js")>
  | undefined;

type OpenAICompatibleChatCompletionChunk = Omit<ChatCompletionChunk, "choices"> & {
  choices: (ChatCompletionChunk["choices"][number] & {
    usage?: ChatCompletionChunk["usage"];
    message?: ChatCompletionChunk["choices"][number]["delta"];
  })[];
  timings?: {
    prompt_n?: number;
    predicted_n?: number;
    cache_n?: number;
    prompt_ms?: number;
    predicted_ms?: number;
    predicted_per_second?: number;
  } | null;
};

function extractToolCallThoughtSignature(toolCall: ChatCompletionChunk.Choice.Delta.ToolCall) {
  const tc = asOptionalRecord(toolCall);
  const google = asOptionalRecord(asOptionalRecord(tc?.extra_content)?.google);
  const signature = readNonEmptyStringPreservingWhitespace(google?.thought_signature);
  if (signature) {
    return { thoughtSignature: signature, thoughtSignatureFormat: "google" } as const;
  }
  const fn = readNonEmptyStringPreservingWhitespace(
    asOptionalRecord(tc?.function)?.thought_signature,
  );
  if (fn) {
    return { thoughtSignature: fn, thoughtSignatureFormat: "function" } as const;
  }
  const direct = readNonEmptyStringPreservingWhitespace(tc?.thought_signature);
  if (direct) {
    return { thoughtSignature: direct, thoughtSignatureFormat: "tool_call" } as const;
  }
  const provider = readNonEmptyStringPreservingWhitespace(
    asOptionalRecord(tc?.provider_specific_fields)?.thought_signature,
  );
  if (provider) {
    return {
      thoughtSignature: provider,
      thoughtSignatureFormat: "provider_specific_fields",
    } as const;
  }
  return undefined;
}

function usageCounters(usage: ChatCompletionChunk["usage"]) {
  return usage
    ? ([
        ["prompt", usage.prompt_tokens],
        ["completion", usage.completion_tokens],
        ["total", usage.total_tokens],
        ["reasoning", usage.completion_tokens_details?.reasoning_tokens],
      ] as const)
    : [];
}

function readCompletionsChunk(chunk: OpenAICompatibleChatCompletionChunk) {
  const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
  const delta = choice?.delta ?? choice?.message;
  return {
    choice,
    delta,
    usage: chunk.usage || choice?.usage,
    hasOutput: Boolean(
      choice?.finish_reason ||
      (delta && (delta.tool_calls?.length || hasOpenAICompletionsDeltaContent(delta))),
    ),
  };
}

export async function* observeOpenAICompletionsProgress<
  T extends ChatCompletionChunk | ChatCompletion,
>(responseStream: AsyncIterable<T>, signal?: AbortSignal): AsyncGenerator<T> {
  const maxUsageTokens = { prompt: 0, completion: 0, total: 0, reasoning: 0 };
  for await (const rawChunk of responseStream) {
    throwIfModelStreamAborted(signal);
    if (rawChunk && typeof rawChunk === "object") {
      const { hasOutput, usage } = readCompletionsChunk(
        rawChunk as OpenAICompatibleChatCompletionChunk,
      );
      let hasUsageProgress = false;
      for (const [counter, reported] of usageCounters(usage)) {
        const tokens = asPositiveFiniteNumber(reported) ?? 0;
        if (tokens > maxUsageTokens[counter]) {
          maxUsageTokens[counter] = tokens;
          hasUsageProgress = true;
        }
      }
      notifyLlmRequestActivity(signal, hasUsageProgress || hasOutput);
    }
    yield rawChunk;
  }
}

export async function processCompletionsStream(
  responseStream: AsyncIterable<ChatCompletionChunk | ChatCompletion>,
  output: MutableAssistantOutput,
  model: Model,
  stream: { push(event: AssistantMessageEvent): void },
  options?: {
    signal?: AbortSignal;
    emitReasoning?: boolean;
    bufferedChunkCount?: number;
    trackTextAppends?: boolean;
    applyServiceTierPricing?: typeof applyResponsesServiceTierPricing;
    strictReasoningTags?: boolean;
    getDoneAt?: () => number | undefined;
    onRefusal?: () => void;
    cacheWriteTtl?: "5m" | "1h";
  } & (
    | {
        mode: "direct";
        beforeContentBlock: (nextType: "text" | "thinking" | "toolCall") => void;
      }
    | { mode?: "managed"; beforeContentBlock?: never }
  ),
) {
  const { createReasoningTagTextPartitioner } = await (reasoningParserModule ??=
    import("../utils/reasoning-tag-text-partitioner.js"));
  const MAX_POST_TOOL_CALL_BUFFER_BYTES = 256_000;
  const directMode = options?.mode === "direct";
  const interest = getStreamTimingInterest(stream);
  const trackTiming = options?.trackTextAppends ?? interest;
  const emitReasoning = options?.emitReasoning ?? true;
  const openAIModel = model as OpenAIModeModel;
  const compat = getCompat(openAIModel);
  const visibleReasoningDetailTypes = new Set(compat.visibleReasoningDetailTypes);
  const deepSeekTextFilter = compat.emitsDsmlToolCalls ? createDeepSeekTextFilter() : null;
  const deepSeekToolCallRecoverer =
    !directMode && compat.emitsDsmlToolCalls ? createDsmlRecoverer() : null;
  const gemmaToolCallRecoverer =
    !directMode && /gemma-?4/i.test(model.id) ? createGemmaToolCallRecoverer() : null;
  const reasoningTagTextPartitioner = createReasoningTagTextPartitioner({ markBufferedText: true });
  if (options?.strictReasoningTags) {
    reasoningTagTextPartitioner.markStrict();
  }
  type ToolCallBlock = ToolCall & { partialJson: string };
  let currentBlock: TextBlock | ThinkingBlock | ToolCallBlock | null = null;
  const directContent: { block: TextBlock | ThinkingBlock | null } = { block: null };
  let currentTextSource: OpenAICompletionsTextSource | undefined;
  let sawReasoning = false;
  let suppressedReasoning = false;
  const pendingPostToolCallDeltas: CompletionsReasoningDelta[] = [];
  let pendingPostToolCallBytes = 0;
  let pendingHighSurrogate = false;
  const toolCallBlocksByIndex = new Map<number, ToolCallBlock>();
  const toolCallBlocksById = new Map<string, ToolCallBlock>();
  const encryptedReasoning = createOpenAIEncryptedToolCallReasoningTracker();
  const toolArgumentPreviewSchedules = new WeakMap<ToolCallBlock, ToolArgumentPreviewSchedule>();
  const blockIndices = new WeakMap<TextBlock | ThinkingBlock | ToolCallBlock, number>();
  const normalizeToolCallDeltas = createOpenAICompletionsToolCallDeltaNormalizer();
  let finishReason: string | undefined;
  let terminalAt: number | undefined;
  let sawNativeToolCallDelta = false;
  const nativeToolAcceptance: { confirmed?: boolean } = {};
  const recoveredToolAcceptance: { confirmed?: boolean } = {};
  const rejectToolPreviews = () => {
    nativeToolAcceptance.confirmed = false;
    recoveredToolAcceptance.confirmed = false;
  };
  let chunkPushedEvent = false;
  let bufferedOutput = false;
  const replayBufferedOutput = (emit: () => void) => {
    const previous = bufferedOutput;
    bufferedOutput = true;
    try {
      emit();
    } finally {
      bufferedOutput = previous;
    }
  };
  const pushStreamEvent = (event: AssistantMessageEvent, recoveredAt?: number, held = 0) => {
    chunkPushedEvent = true;
    if (bufferedOutput && "delta" in event) {
      event.buffered = true;
    }
    const outgoing = detachPartialSnapshot(event);
    if (interest !== false && outgoing.type === "toolcall_delta") {
      recordAssistantEventSnapshot(
        outgoing,
        recoveredAt,
        true,
        recoveredAt === undefined ? nativeToolAcceptance : recoveredToolAcceptance,
      );
    } else if (interest !== false && recoveredAt !== undefined) {
      recordAssistantEventSnapshot(outgoing, recoveredAt);
    } else if (outgoing.type === "text_delta") {
      const mixed = !bufferedOutput && held > 0 && held < outgoing.delta.length;
      if (mixed || ((!directMode || held > 0) && trackTiming !== false)) {
        recordAssistantEventSnapshot(
          outgoing,
          undefined,
          false,
          undefined,
          undefined,
          mixed
            ? { held, length: outgoing.delta.length, deliveryOnly: !trackTiming }
            : trackTiming
              ? true
              : "deferred",
        );
      }
    }
    stream.push(outgoing);
  };
  const appendBlock = (block: TextBlock | ThinkingBlock | ToolCallBlock) => {
    const contentIndex = output.content.push(block) - 1;
    blockIndices.set(block, contentIndex);
    const type = block.type === "toolCall" ? "toolcall_start" : (`${block.type}_start` as const);
    pushStreamEvent({ type, contentIndex, partial: output });
    return contentIndex;
  };
  const observeOnly = !directMode && observesStreamedReasoning(model);
  const appendContentDelta = (delta: CompletionsReasoningDelta & { held?: number }) => {
    if (delta.kind === "thinking" && !emitReasoning) {
      return;
    }
    if (delta.kind === "thinking" && observeOnly && !isEchoedReasoningField(delta.signature)) {
      if (delta.text) {
        noteSuppressedReasoning(true);
      }
      return;
    }
    if (!directMode && currentBlock?.type === "toolCall") {
      const previous = pendingPostToolCallDeltas.at(-1);
      const coalesce =
        previous !== undefined &&
        (delta.kind === "text"
          ? previous.kind === "text" && previous.source === delta.source
          : previous.kind === "thinking" && previous.signature === delta.signature);
      const append = measureUtf8AppendBytes(coalesce && pendingHighSurrogate, delta.text);
      if (pendingPostToolCallBytes + append.bytes > MAX_POST_TOOL_CALL_BUFFER_BYTES) {
        throw new Error("Exceeded post-tool-call delta buffer limit");
      }
      pendingPostToolCallBytes += append.bytes;
      pendingHighSurrogate = append.endsWithHighSurrogate;
      if (coalesce) {
        previous.text += delta.text;
      } else {
        pendingPostToolCallDeltas.push(delta);
      }
      return;
    }
    if (directMode && directContent.block?.type === delta.kind) {
      currentBlock = directContent.block;
    }
    const signature =
      delta.kind !== "thinking"
        ? undefined
        : directMode
          ? resolveCompletionsReasoningField(model.provider, delta.signature)
          : delta.signature;
    if (
      currentBlock?.type !== delta.kind ||
      (delta.kind === "text" && currentTextSource !== delta.source) ||
      (observeOnly &&
        currentBlock.type === "thinking" &&
        signature &&
        currentBlock.thinkingSignature &&
        currentBlock.thinkingSignature !== signature)
    ) {
      options?.beforeContentBlock?.(delta.kind);
      if (delta.kind === "text") {
        currentBlock = { type: "text", text: "" };
        currentTextSource = delta.source;
      } else {
        currentBlock = {
          type: "thinking",
          thinking: "",
          ...(signature ? { thinkingSignature: signature } : {}),
        };
      }
      if (directMode) {
        directContent.block = currentBlock;
      }
      appendBlock(currentBlock);
    }
    const event = { contentIndex: blockIndices.get(currentBlock) ?? -1, delta: delta.text };
    if (currentBlock.type === "thinking") {
      if (signature && !currentBlock.thinkingSignature) {
        currentBlock.thinkingSignature = signature;
      }
      appendAssistantThinking(currentBlock, delta.text);
      pushStreamEvent({ type: "thinking_delta", ...event, partial: output });
    } else {
      currentBlock.text += delta.text;
      pushStreamEvent(
        {
          type: "text_delta",
          ...event,
          ...(delta.held ? { buffered: true } : {}),
          ...(directMode ? { partial: output } : {}),
        },
        undefined,
        delta.held,
      );
    }
  };
  const finishToolCallContent = () => {
    if (currentBlock?.type !== "toolCall") {
      return;
    }
    currentBlock = null;
    replayBufferedOutput(() => pendingPostToolCallDeltas.forEach(appendContentDelta));
    pendingPostToolCallDeltas.length = 0;
    pendingPostToolCallBytes = 0;
    pendingHighSurrogate = false;
  };
  const appendVisibleTextDelta = (text: string, held = 0) => {
    if (text) {
      appendContentDelta({ kind: "text", text, held });
    }
  };
  const recoveredToolCallBlocks = new Map<ToolCall, number>();
  const appendRecoveredToolCall = (toolCall: RecoveredTextToolCall) => {
    finishToolCallContent();
    const block: ToolCallBlock = {
      type: "toolCall",
      id: `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      name: toolCall.name,
      arguments: toolCall.arguments,
      partialJson: toolCall.partialJson,
    };
    const recoveredAt = Date.now();
    recoveredToolCallBlocks.set(block, recoveredAt);
    currentBlock = block;
    const contentIndex = appendBlock(block);
    pushStreamEvent(
      {
        type: "toolcall_delta",
        contentIndex,
        delta: toolCall.partialJson,
        buffered: true,
        partial: output,
      },
      recoveredAt,
    );
  };
  const appendRecoveredParts = (
    recoveredParts: readonly TextToolCallRecoveryPart[],
    bufferedPrefixLength = 0,
  ) => {
    let held = bufferedPrefixLength;
    for (const recoveredPart of recoveredParts) {
      if (recoveredPart.kind === "toolCall") {
        appendRecoveredToolCall(recoveredPart);
        held = 0;
        continue;
      }
      const parts = deepSeekTextFilter?.push(
        recoveredPart.text,
        Math.min(held, recoveredPart.text.length),
      ) ?? [recoveredPart.text];
      for (const [index, part] of parts.entries()) {
        appendVisibleTextDelta(
          part,
          deepSeekTextFilter?.bufferedPrefixLength(index, part.length) ??
            Math.min(held, part.length),
        );
      }
      held = Math.max(0, held - recoveredPart.text.length);
    }
  };
  const appendPartitionedVisibleDelta = (delta: {
    kind: "text" | "thinking";
    text: string;
    bufferedPrefixLength?: number;
  }) => {
    if (delta.kind === "text") {
      const held =
        (deepSeekToolCallRecoverer?.pendingLength() ?? 0) + (delta.bufferedPrefixLength ?? 0);
      appendRecoveredParts(
        deepSeekToolCallRecoverer?.push(delta.text) ?? [{ kind: "text", text: delta.text }],
        held,
      );
    } else if (delta.text) {
      recordSuppressedReasoning(output);
    }
  };
  const emitReasoningUsageActivity = (hasReasoningUsageActivity: boolean) => {
    if (directMode || !hasReasoningUsageActivity || chunkPushedEvent || !emitReasoning) {
      return;
    }
    const latestBlock = currentBlock ?? output.content.at(-1);
    if (latestBlock?.type === "text" || latestBlock?.type === "toolCall") {
      return;
    }
    appendContentDelta({ kind: "thinking", text: "" });
  };
  const flushReasoningTagTextPartitioner = (allowRecovery = true) => {
    const recoverUnclosed =
      allowRecovery &&
      !sawReasoning &&
      output.stopReason !== "length" &&
      output.stopReason !== "error" &&
      output.stopReason !== "aborted";
    for (const delta of reasoningTagTextPartitioner.flush({ recoverUnclosed })) {
      appendPartitionedVisibleDelta(delta);
    }
  };
  const flushGemmaToolCallRecoverer = (allowRecovery = true) => {
    for (const part of gemmaToolCallRecoverer?.flush(allowRecovery) ?? []) {
      if (part.kind === "toolCall") {
        appendRecoveredToolCall(part);
      } else {
        for (const delta of reasoningTagTextPartitioner.pushVisible(part.text)) {
          appendPartitionedVisibleDelta(delta);
        }
      }
    }
  };
  const sealTextBeforeReasoning = () => {
    if (currentBlock?.type !== "text" && !reasoningTagTextPartitioner.hasPending()) {
      return;
    }
    replayBufferedOutput(flushReasoningTagTextPartitioner);
    if (currentBlock?.type !== "text") {
      return;
    }
    currentBlock = null;
    if (directMode) {
      directContent.block = null;
    }
    currentTextSource = undefined;
  };
  const noteSuppressedReasoning = (observed = false) => {
    if ((observed || !emitReasoning) && !suppressedReasoning) {
      suppressedReasoning = true;
      recordSuppressedReasoning(output);
    }
  };
  const beginReasoning = (hasFollowingVisibleText: boolean) => {
    sawReasoning = true;
    if (!hasFollowingVisibleText || !reasoningTagTextPartitioner.hasPendingSyntax()) {
      sealTextBeforeReasoning();
    }
  };
  const events = directMode ? responseStream : iterateModelStream(responseStream, options?.signal);
  let serviceTier: ChatCompletionChunk["service_tier"];
  let maxReasoningTokens = 0;
  let reasoningOpaque: string | undefined;
  let providerProcessingMs: number | undefined;
  let generationTokensPerSecond: number | undefined;
  let bufferedChunks = options?.bufferedChunkCount ?? 0;
  const reduceChunk = (rawChunk: ChatCompletionChunk | ChatCompletion) => {
    try {
      const replayed = bufferedChunks > 0;
      if (replayed) {
        bufferedChunks--;
      }
      chunkPushedEvent = false;
      if (!rawChunk || typeof rawChunk !== "object") {
        return;
      }
      const chunk = rawChunk as OpenAICompatibleChatCompletionChunk;
      serviceTier = chunk.service_tier ?? serviceTier;
      const {
        choice,
        delta: rawChoiceDelta,
        hasOutput,
        usage: chunkUsage,
      } = readCompletionsChunk(chunk);
      let usage = chunkUsage;
      if (
        !usage &&
        chunk.timings &&
        output.usage.usageReport?.state !== "available" &&
        (choice?.finish_reason || (finishReason && chunk.choices?.length === 0))
      ) {
        const prompt = asNonNegativeInteger(chunk.timings.prompt_n);
        const completion = asNonNegativeInteger(chunk.timings.predicted_n);
        const cached = asNonNegativeInteger(chunk.timings.cache_n);
        if (prompt !== undefined && completion !== undefined) {
          const promptTokens = prompt + (cached ?? 0);
          usage = {
            prompt_tokens: promptTokens,
            completion_tokens: completion,
            total_tokens: promptTokens + completion,
            prompt_tokens_details: cached === undefined ? undefined : { cached_tokens: cached },
          };
        }
      }
      // A reported zero identifies a response, but only increasing counts signal progress.
      const hasResponseEvidence =
        hasOutput ||
        usageCounters(usage).some(([, value]) => asNonNegativeFiniteNumber(value) !== undefined);
      if (hasResponseEvidence) {
        output.responseId ||= chunk.id;
        if (typeof chunk.model === "string" && chunk.model.length > 0 && chunk.model !== model.id) {
          output.responseModel ||= chunk.model;
        }
      }
      if (
        chunk.timings !== undefined &&
        (choice?.finish_reason ||
          (Array.isArray(chunk.choices) && chunk.choices.length === 0 && chunk.usage))
      ) {
        const promptMs = asNonNegativeFiniteNumber(chunk.timings?.prompt_ms);
        const predictedMs = asNonNegativeFiniteNumber(chunk.timings?.predicted_ms);
        generationTokensPerSecond = asPositiveFiniteNumber(chunk.timings?.predicted_per_second);
        providerProcessingMs =
          promptMs !== undefined && predictedMs !== undefined
            ? asNonNegativeFiniteNumber(promptMs + predictedMs)
            : undefined;
      }
      const reasoningTokens =
        asPositiveFiniteNumber(usage?.completion_tokens_details?.reasoning_tokens) ?? 0;
      const hasReasoningUsageActivity = reasoningTokens > maxReasoningTokens;
      maxReasoningTokens = Math.max(maxReasoningTokens, reasoningTokens);
      if (usage) {
        output.usage = parseOpenAICompletionsUsage(usage, model, {
          includeReasoningTokens: !directMode,
          cacheWriteTtl: options?.cacheWriteTtl,
        });
        if (serviceTier && output.usage.cost.totalOrigin !== "provider-billed") {
          options?.applyServiceTierPricing?.(output.usage, serviceTier, model);
        }
        const terminalUsage = Boolean(
          finishReason || choice?.finish_reason || chunk.choices?.length === 0,
        );
        const completeCounts = [usage.prompt_tokens, usage.completion_tokens].every(
          (value) => asNonNegativeFiniteNumber(value) !== undefined,
        );
        output.usage.usageReport = {
          state: terminalUsage && completeCounts ? "available" : "unavailable",
        };
      }
      if (choice?.finish_reason) {
        terminalAt ??= Date.now();
        const finishReasonResult = mapOpenAIStopReason(choice.finish_reason, {
          allowSingularToolCall: true,
        });
        finishReason = finishReasonResult.stopReason;
        output.stopReason = finishReasonResult.stopReason;
        if (finishReason !== "stop" && finishReason !== "toolUse") {
          rejectToolPreviews();
        }
        if (finishReasonResult.errorMessage) {
          output.errorMessage = finishReasonResult.errorMessage;
        }
      }
      if (!choice || !rawChoiceDelta) {
        emitReasoningUsageActivity(hasReasoningUsageActivity);
        return;
      }
      for (const normalizedDelta of normalizeToolCallDeltas(rawChoiceDelta, choice.finish_reason)) {
        bufferedOutput = replayed || !choice.delta || normalizedDelta.buffered === true;
        const choiceDelta = normalizedDelta.delta;
        const deltaFields = choiceDelta as Record<string, unknown>;
        if (typeof deltaFields.reasoning_opaque === "string" && deltaFields.reasoning_opaque) {
          reasoningOpaque = deltaFields.reasoning_opaque;
        }
        const reasoningBatch = readOpenAICompletionsReasoningBatch(
          observeOnly &&
            Array.isArray(deltaFields.reasoning_details) &&
            Object.entries(deltaFields).some(([key, value]) => isEchoedReasoningField(key) && value)
            ? {
                ...deltaFields,
                reasoning_details: deltaFields.reasoning_details.filter(
                  (detail: { type?: unknown }) =>
                    detail?.type !== "reasoning.text" && detail?.type !== "reasoning.summary",
                ),
              }
            : deltaFields,
          visibleReasoningDetailTypes,
          observeOnly,
        );
        const contentDeltas = readOpenAICompletionsContentDeltas(
          choiceDelta.content,
          choiceDelta.refusal,
          reasoningBatch.mirroredThinking,
        );
        if (contentDeltas.some((delta) => delta.kind === "text" && delta.source === "refusal")) {
          options?.onRefusal?.();
        }
        const lastVisibleTextIndex = contentDeltas.findLastIndex((delta) => delta.kind === "text");
        if (reasoningBatch.hasThinking) {
          noteSuppressedReasoning();
          beginReasoning(reasoningBatch.hasVisibleText || lastVisibleTextIndex !== -1);
          reasoningBatch.deltas.forEach(appendContentDelta);
        }
        for (const [contentDeltaIndex, contentDelta] of contentDeltas.entries()) {
          if (contentDelta.kind === "text") {
            const bufferedPrefixLength = gemmaToolCallRecoverer?.pendingLength();
            const parts = gemmaToolCallRecoverer?.push(contentDelta.text) ?? [contentDelta];
            for (const part of parts) {
              for (const routedDelta of reasoningTagTextPartitioner.pushVisible(
                part.text,
                bufferedPrefixLength,
              )) {
                appendPartitionedVisibleDelta(routedDelta);
              }
            }
          } else {
            beginReasoning(contentDeltaIndex < lastVisibleTextIndex);
            noteSuppressedReasoning();
            appendContentDelta(contentDelta);
          }
        }
        if (!reasoningBatch.hasThinking) {
          reasoningBatch.deltas.forEach(appendContentDelta);
        }
        const toolCallDeltas = normalizedDelta.toolCalls;
        if (toolCallDeltas.length > 0) {
          replayBufferedOutput(() => {
            flushGemmaToolCallRecoverer(false);
            sawNativeToolCallDelta = true;
            recoveredToolAcceptance.confirmed = false;
            flushReasoningTagTextPartitioner(false);
            for (const part of deepSeekTextFilter?.settle() ?? []) {
              appendVisibleTextDelta(part);
            }
          });
          for (const toolCall of toolCallDeltas) {
            const streamIndex = typeof toolCall.index === "number" ? toolCall.index : undefined;
            let block =
              streamIndex !== undefined ? toolCallBlocksByIndex.get(streamIndex) : undefined;
            if (!block && toolCall.id) {
              block = toolCallBlocksById.get(toolCall.id);
            }
            const deltaSig = extractToolCallThoughtSignature(toolCall);
            if (!block) {
              finishToolCallContent();
              options?.beforeContentBlock?.("toolCall");
              if (directMode && directContent.block?.type === "thinking") {
                directContent.block = null;
              }
              block = {
                type: "toolCall",
                id: toolCall.id || "",
                name: toolCall.function?.name || "",
                arguments: {},
                partialJson: "",
                ...deltaSig,
              };
              encryptedReasoning.rememberToolCall(block.id, block);
              toolArgumentPreviewSchedules.set(block, createToolArgumentPreviewSchedule());
              appendBlock(block);
            }
            if (streamIndex !== undefined) {
              toolCallBlocksByIndex.set(streamIndex, block);
            }
            const conflictingId = directMode && block.id && toolCall.id && block.id !== toolCall.id;
            if (toolCall.id) {
              toolCallBlocksById.set(toolCall.id, block);
              if (!conflictingId) {
                const previousId = block.id;
                block.id = toolCall.id;
                encryptedReasoning.rememberToolCall(toolCall.id, block, previousId);
              }
            }
            currentBlock = block;
            if (toolCall.function?.name && !conflictingId) {
              block.name = toolCall.function.name;
            }
            if (deltaSig && !conflictingId) {
              Object.assign(block, deltaSig);
            }
            const toolArgumentsDelta = toolCall.function?.arguments;
            if (toolArgumentsDelta) {
              block.partialJson += toolArgumentsDelta;
              if (toolArgumentPreviewSchedules.get(block)?.(block.partialJson.length)) {
                block.arguments = parseStreamingJson(block.partialJson);
              }
            }
            if (toolArgumentsDelta || directMode) {
              pushStreamEvent({
                type: "toolcall_delta",
                contentIndex: blockIndices.get(block) ?? -1,
                delta: toolArgumentsDelta ?? "",
                ...(toolCall.buffered === true ? { buffered: true } : {}),
                partial: output,
              });
            }
          }
        }
        encryptedReasoning.consumeDetails(deltaFields.reasoning_details);
      }
      emitReasoningUsageActivity(hasReasoningUsageActivity);
    } catch (error) {
      rejectToolPreviews();
      throw error;
    }
  };
  try {
    for await (const rawChunk of events) {
      throwIfModelStreamAborted(options?.signal);
      reduceChunk(rawChunk);
    }
  } catch (error) {
    if (readStreamErrorPayload(error) !== undefined) {
      rejectToolPreviews();
    }
    throw error;
  }
  throwIfModelStreamAborted(options?.signal);
  const doneAt = options?.getDoneAt?.();
  if (!finishReason && (directMode || (options?.getDoneAt && doneAt === undefined))) {
    throw new Error("Stream ended without finish_reason");
  }
  // Managed streams can end on a clean [DONE] without a finish_reason; settle
  // there too so a call that only ever carried `null` keeps its typed error.
  rejectToolPreviews();
  normalizeToolCallDeltas.settle();
  replayBufferedOutput(() => {
    flushGemmaToolCallRecoverer();
    flushReasoningTagTextPartitioner();
    appendRecoveredParts(deepSeekToolCallRecoverer?.flush() ?? []);
    for (const part of deepSeekTextFilter?.flush() ?? []) {
      appendVisibleTextDelta(part);
    }
    finishToolCallContent();
  });
  if (sawNativeToolCallDelta && recoveredToolCallBlocks.size > 0) {
    output.content = output.content.filter(
      (block) => block.type !== "toolCall" || !recoveredToolCallBlocks.has(block),
    );
  }
  finalizeOpenAICompletionsToolCalls(output, {
    preserveEmptyToolFinish:
      !normalizeToolCallDeltas.discardedLegacyCall &&
      !sawReasoning &&
      !output.diagnostics?.some((entry) => entry.type === "reasoning_suppressed"),
    allowSilentToolCallPromotion:
      finishReason === "stop" || (sawNativeToolCallDelta && doneAt !== undefined),
    onConfirmedToolCall(block, contentIndex) {
      const recoveredAt = recoveredToolCallBlocks.get(block);
      if (recoveredAt === undefined) {
        nativeToolAcceptance.confirmed = true;
      } else {
        recoveredToolAcceptance.confirmed = true;
      }
      if (directMode) {
        return;
      }
      pushStreamEvent(
        {
          type: "toolcall_end",
          contentIndex,
          toolCall: block,
          partial: output,
        },
        recoveredAt,
      );
    },
  });
  if (reasoningOpaque && output.stopReason !== "error" && output.stopReason !== "aborted") {
    const holder = output.content.find((block) => block.type === "thinking");
    const thinkingSignature = JSON.stringify({
      reasoning_opaque: reasoningOpaque,
      ...(holder?.thinkingSignature ? { field: holder.thinkingSignature } : {}),
    });
    if (holder) {
      holder.thinkingSignature = thinkingSignature;
    } else if (output.content.length > 0) {
      output.content.push({ type: "thinking", thinking: "", thinkingSignature });
    }
  }
  output.usage.usageReport ??= { state: "unavailable" };
  if (
    (!output.usage.contextUsage || output.usage.usageReport.state === "unavailable") &&
    !options?.signal?.aborted &&
    output.stopReason !== "error" &&
    output.stopReason !== "aborted"
  ) {
    output.usage.contextUsage = { state: "unavailable" };
    if (!compat.supportsUsageInStreaming) {
      warnMissingStreamingUsage(openAIModel);
    }
  }
  if (providerProcessingMs !== undefined) {
    appendAssistantMessageDiagnostic(output, {
      type: "provider_timing",
      timestamp: Date.now(),
      details: { processingMs: providerProcessingMs },
    });
  }
  if (
    generationTokensPerSecond !== undefined &&
    getAiTransportHost().isLocalGenerationModel?.(model, output.responseModel)
  ) {
    output.usage.generationTokensPerSecond = generationTokensPerSecond;
  }
  if (suppressedReasoning && !model.reasoning) {
    const error = recordSuppressedReasoning(output);
    if (error) {
      if (output.stopReason === "stop") {
        Object.assign(error, { code: REASONING_DISABLED_ERROR_CODE });
      }
      throw error;
    }
  }
  return terminalAt ?? doneAt;
}

const MAX_MISSING_USAGE_HINT_KEYS = 256;
const missingUsageHintKeys = new Set<string>();

function warnMissingStreamingUsage(model: OpenAIModeModel) {
  if (detectOpenAICompletionsCompat(model).capabilities.endpointClass !== "custom") {
    return;
  }
  const key = `${model.provider}/${model.id}`;
  if (missingUsageHintKeys.has(key) || missingUsageHintKeys.size >= MAX_MISSING_USAGE_HINT_KEYS) {
    return;
  }
  missingUsageHintKeys.add(key);
  log.warn(
    `${key} returned no token usage; context size is estimated and token accounting is unavailable. ` +
      "If this endpoint supports stream_options.include_usage, set compat.supportsUsageInStreaming: true " +
      `on the model in models.providers.${model.provider}.models.`,
    { provider: model.provider, model: model.id },
  );
}

export function shouldEmitOpenAICompletionsReasoning(
  model: OpenAIModeModel,
  options: OpenAICompletionsOptions | undefined,
  mode: "direct" | "managed" = "managed",
) {
  if (
    model.compat?.requiresReasoningContentOnAssistantMessages ||
    requiresReasoningContentReplay(model.id) ||
    observesStreamedReasoning(model)
  ) {
    return true;
  }
  if (!model.reasoning) {
    return false;
  }
  const effort =
    options?.reasoningEffort ?? (mode === "managed" ? (options?.reasoning ?? "high") : undefined);
  return Boolean(effort && isOpenAICompletionsThinkingEnabled(effort));
}
