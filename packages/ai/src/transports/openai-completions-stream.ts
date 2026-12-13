import { randomUUID } from "node:crypto";
import type {
  AssistantMessageEvent,
  Model,
  TextContent as TextBlock,
  ThinkingContent as ThinkingBlock,
  ToolCall,
} from "@openclaw/llm-core";
import { appendAssistantThinking } from "@openclaw/llm-core/event-stream";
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
import { detectOpenAICompletionsCompat } from "./openai-completions-compat.js";
import { createDsmlRecoverer } from "./openai-completions-dsml.js";
import { createGemmaToolCallRecoverer } from "./openai-completions-gemma.js";
import { requiresReasoningContentReplay } from "./openai-completions-reasoning-replay.js";
import { getCompat } from "./openai-transport-params.js";
import {
  isOpenAICompletionsThinkingEnabled,
  log,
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
    // Some compatible providers attach usage per choice instead of per chunk.
    usage?: ChatCompletionChunk["usage"];
    // Some compatible providers stream a complete message in place of delta.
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

function extractToolCallThoughtSignature(toolCall: unknown): string | undefined {
  const tc = toolCall as Record<string, unknown> | undefined;
  if (!tc) {
    return undefined;
  }
  const extra = (tc.extra_content as Record<string, unknown> | undefined)?.google as
    | Record<string, unknown>
    | undefined;
  return (
    readNonEmptyStringPreservingWhitespace(extra?.thought_signature) ??
    readNonEmptyStringPreservingWhitespace(
      (tc.function as { thought_signature?: unknown } | undefined)?.thought_signature,
    ) ??
    readNonEmptyStringPreservingWhitespace(tc.thought_signature) ??
    // LiteLLM proxies return Gemini signatures here.
    readNonEmptyStringPreservingWhitespace(
      asOptionalRecord(tc.provider_specific_fields)?.thought_signature,
    )
  );
}

export async function* observeOpenAICompletionsProgress<
  T extends ChatCompletionChunk | ChatCompletion,
>(responseStream: AsyncIterable<T>, signal?: AbortSignal): AsyncGenerator<T> {
  const maxUsageTokens = { prompt: 0, completion: 0, total: 0, reasoning: 0 };
  for await (const rawChunk of responseStream) {
    throwIfModelStreamAborted(signal);
    if (rawChunk && typeof rawChunk === "object") {
      const chunk = rawChunk as OpenAICompatibleChatCompletionChunk;
      const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
      const usage = chunk.usage || choice?.usage;
      let hasUsageProgress = false;
      // Cumulative snapshots can repeat or regress; billing metadata is not model work.
      for (const [counter, reported] of [
        ["prompt", usage?.prompt_tokens],
        ["completion", usage?.completion_tokens],
        ["total", usage?.total_tokens],
        ["reasoning", usage?.completion_tokens_details?.reasoning_tokens],
      ] as const) {
        const tokens = asPositiveFiniteNumber(reported) ?? 0;
        if (tokens > maxUsageTokens[counter]) {
          maxUsageTokens[counter] = tokens;
          hasUsageProgress = true;
        }
      }
      const rawChoiceDelta = choice?.delta ?? choice?.message;
      // Observe physical arrivals before buffering and hidden-reasoning filtering.
      notifyLlmRequestActivity(
        signal,
        Boolean(
          hasUsageProgress ||
          choice?.finish_reason ||
          (rawChoiceDelta &&
            (rawChoiceDelta.tool_calls?.length ||
              hasOpenAICompletionsDeltaContent(rawChoiceDelta))),
        ),
      );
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
    applyServiceTierPricing?: typeof applyResponsesServiceTierPricing;
    strictReasoningTags?: boolean;
    sawStreamDONE?: () => boolean;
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
  const emitReasoning = options?.emitReasoning ?? true;
  const openAIModel = model as OpenAIModeModel;
  const compat = getCompat(openAIModel);
  const visibleReasoningDetailTypes = new Set(compat.visibleReasoningDetailTypes);
  const deepSeekTextFilter = compat.emitsDsmlToolCalls ? createDeepSeekTextFilter() : null;
  const deepSeekToolCallRecoverer =
    !directMode && compat.emitsDsmlToolCalls ? createDsmlRecoverer() : null;
  const gemmaToolCallRecoverer =
    !directMode && /gemma-?4/i.test(model.id) ? createGemmaToolCallRecoverer() : null;
  const reasoningTagTextPartitioner = createReasoningTagTextPartitioner();
  if (options?.strictReasoningTags) {
    reasoningTagTextPartitioner.markStrict();
  }
  type ToolCallBlock = ToolCall & { partialJson: string };
  let currentBlock: TextBlock | ThinkingBlock | ToolCallBlock | null = null;
  const directContent: { block: TextBlock | ThinkingBlock | null } = { block: null };
  let currentTextSource: OpenAICompletionsTextSource | undefined;
  let sawReasoning = false;
  let suppressedReasoning = false;
  let pendingPostToolCallDeltas: CompletionsReasoningDelta[] = [];
  let pendingPostToolCallBytes = 0;
  const toolCallBlocksByIndex = new Map<number, ToolCallBlock>();
  const toolCallBlocksById = new Map<string, ToolCallBlock>();
  const encryptedReasoning = createOpenAIEncryptedToolCallReasoningTracker();
  // Preview schedules are per active tool call; WeakMap keys die with the block.
  const toolArgumentPreviewSchedules = new WeakMap<ToolCallBlock, ToolArgumentPreviewSchedule>();
  const blockIndices = new WeakMap<TextBlock | ThinkingBlock | ToolCallBlock, number>();
  const normalizeToolCallDeltas = createOpenAICompletionsToolCallDeltaNormalizer();
  let finishReason: string | undefined;
  let sawNativeToolCallDelta = false;
  const blockIndex = () =>
    directMode && currentBlock && currentBlock.type !== "toolCall"
      ? (blockIndices.get(currentBlock) ?? output.content.length - 1)
      : output.content.length - 1;
  let chunkPushedEvent = false;
  const pushStreamEvent = (event: AssistantMessageEvent) => {
    chunkPushedEvent = true;
    stream.push(detachPartialSnapshot(event));
  };
  const appendToolCallBlock = (block: ToolCallBlock) => {
    output.content.push(block);
    blockIndices.set(block, output.content.length - 1);
    pushStreamEvent({
      type: "toolcall_start",
      contentIndex: blockIndices.get(block) ?? -1,
      partial: output,
    });
  };
  const queuePostToolCallDelta = (next: CompletionsReasoningDelta) => {
    const nextBytes = Buffer.byteLength(next.text, "utf8");
    if (pendingPostToolCallBytes + nextBytes > MAX_POST_TOOL_CALL_BUFFER_BYTES) {
      throw new Error("Exceeded post-tool-call delta buffer limit");
    }
    pendingPostToolCallBytes += nextBytes;
    const previous = pendingPostToolCallDeltas[pendingPostToolCallDeltas.length - 1];
    if (
      !previous ||
      previous.kind !== next.kind ||
      (previous.kind === "text" && next.kind === "text" && previous.source !== next.source) ||
      (previous.kind === "thinking" &&
        next.kind === "thinking" &&
        previous.signature !== next.signature)
    ) {
      pendingPostToolCallDeltas.push(next);
      return;
    }
    previous.text += next.text;
  };
  const appendContentDelta = (delta: CompletionsReasoningDelta) => {
    flushPendingPostToolCallDeltas();
    if (directMode && directContent.block?.type === delta.kind) {
      currentBlock = directContent.block;
    }
    if (
      delta.kind === "text" &&
      currentBlock?.type === "text" &&
      currentTextSource !== delta.source
    ) {
      currentBlock = null;
    }
    if (!currentBlock || currentBlock.type !== delta.kind) {
      options?.beforeContentBlock?.(delta.kind);
      if (delta.kind === "text") {
        currentBlock = { type: "text", text: "" };
        currentTextSource = delta.source;
      } else {
        currentBlock = {
          type: "thinking",
          thinking: "",
          ...(delta.signature ? { thinkingSignature: delta.signature } : {}),
        };
      }
      if (directMode) {
        directContent.block = currentBlock;
      }
      output.content.push(currentBlock);
      blockIndices.set(currentBlock, output.content.length - 1);
      pushStreamEvent({ type: `${delta.kind}_start`, contentIndex: blockIndex(), partial: output });
    }
    if (currentBlock.type === "thinking") {
      appendAssistantThinking(currentBlock, delta.text);
    } else {
      currentBlock.text += delta.text;
    }
    const event = { contentIndex: blockIndex(), delta: delta.text };
    if (delta.kind === "thinking") {
      pushStreamEvent({ type: "thinking_delta", ...event, partial: output });
    } else {
      pushStreamEvent({ type: "text_delta", ...event, ...(directMode ? { partial: output } : {}) });
    }
  };
  const flushPendingPostToolCallDeltas = () => {
    if (currentBlock?.type === "toolCall" || pendingPostToolCallDeltas.length === 0) {
      return;
    }
    const bufferedDeltas = pendingPostToolCallDeltas;
    // Detach the buffer so each append below sees an empty queue.
    pendingPostToolCallDeltas = [];
    pendingPostToolCallBytes = 0;
    for (const delta of bufferedDeltas) {
      if (delta.kind === "text" || emitReasoning) {
        appendContentDelta(delta);
      }
    }
  };
  const appendVisibleTextDelta = (text: string) => {
    if (!text) {
      return;
    }
    if (currentBlock?.type === "toolCall" && !directMode) {
      queuePostToolCallDelta({ kind: "text", text });
    } else {
      appendContentDelta({ kind: "text", text });
    }
  };
  const appendReasoningDeltas = (reasoningDeltas: readonly CompletionsReasoningDelta[]) => {
    for (const delta of reasoningDeltas) {
      if (delta.kind === "thinking" && !emitReasoning) {
        continue;
      }
      if (currentBlock?.type === "toolCall" && !directMode) {
        queuePostToolCallDelta({ ...delta });
        continue;
      }
      appendContentDelta(
        delta.kind === "thinking" &&
          directMode &&
          model.provider === "opencode-go" &&
          delta.signature === "reasoning"
          ? { ...delta, signature: "reasoning_content" }
          : delta,
      );
    }
  };
  const recoveredToolCallBlocks = new Set<ToolCall>();
  const appendRecoveredToolCall = (toolCall: RecoveredTextToolCall) => {
    if (currentBlock?.type === "toolCall") {
      currentBlock = null;
      flushPendingPostToolCallDeltas();
    }
    const block: ToolCallBlock = {
      type: "toolCall",
      // Recovered text has no provider call id. A response-local counter would alias a
      // later assistant response and could collapse distinct mutating calls.
      id: `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
      name: toolCall.name,
      arguments: toolCall.arguments,
      partialJson: toolCall.partialJson,
    };
    recoveredToolCallBlocks.add(block);
    currentBlock = block;
    appendToolCallBlock(block);
    pushStreamEvent({
      type: "toolcall_delta",
      contentIndex: blockIndices.get(block) ?? -1,
      delta: toolCall.partialJson,
      partial: output,
    });
  };
  const appendRecoveredParts = (recoveredParts: readonly TextToolCallRecoveryPart[]) => {
    for (const recoveredPart of recoveredParts) {
      if (recoveredPart.kind === "toolCall") {
        appendRecoveredToolCall(recoveredPart);
        continue;
      }
      const parts = deepSeekTextFilter?.push(recoveredPart.text) ?? [recoveredPart.text];
      for (const part of parts) {
        appendVisibleTextDelta(part);
      }
    }
  };
  const appendPartitionedVisibleDelta = (delta: { kind: "text" | "thinking"; text: string }) => {
    if (delta.kind === "text") {
      appendRecoveredParts(
        deepSeekToolCallRecoverer?.push(delta.text) ?? [{ kind: "text", text: delta.text }],
      );
    } else if (delta.text) {
      // Inline tags stay hidden even on non-thinking rows, but retain their presence.
      recordSuppressedReasoning(output);
    }
  };
  const emitReasoningUsageActivity = (hasReasoningUsageActivity: boolean) => {
    if (directMode || !hasReasoningUsageActivity || chunkPushedEvent || !emitReasoning) {
      return;
    }
    const latestBlock = output.content[output.content.length - 1];
    if (currentBlock?.type === "text" || currentBlock?.type === "toolCall") {
      return;
    }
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
  // Recover raw arguments before reasoning-tag filtering can alter their bytes.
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
    flushReasoningTagTextPartitioner();
    if (currentBlock?.type !== "text") {
      return;
    }
    currentBlock = null;
    if (directMode) {
      directContent.block = null;
    }
    currentTextSource = undefined;
  };
  const beginReasoning = (hasFollowingVisibleText: boolean) => {
    // Native reasoning makes unclosed reasoning tags private, without changing
    // the delivery phase of any visible text already emitted.
    sawReasoning = true;
    // Let following text finish syntax already owned by the Markdown
    // parser; otherwise packet batching cannot erase a lane boundary.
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
  for await (const rawChunk of events) {
    throwIfModelStreamAborted(options?.signal);
    chunkPushedEvent = false;
    if (!rawChunk || typeof rawChunk !== "object") {
      continue;
    }
    const chunk = rawChunk as OpenAICompatibleChatCompletionChunk;
    serviceTier = chunk.service_tier ?? serviceTier;
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
    let usage = chunk.usage || choice?.usage;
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
        // llama.cpp's prompt_n excludes reused tokens; OpenAI's prompt_tokens includes them.
        const promptTokens = prompt + (cached ?? 0);
        usage = {
          prompt_tokens: promptTokens,
          completion_tokens: completion,
          total_tokens: promptTokens + completion,
          prompt_tokens_details: cached === undefined ? undefined : { cached_tokens: cached },
        };
      }
    }
    const rawChoiceDelta = choice?.delta ?? choice?.message;
    // Transport heartbeats can carry placeholder ids/models. Attribute only
    // chunks with response evidence, before buffering or hiding reasoning.
    const hasResponseEvidence = Boolean(
      choice?.finish_reason ||
      (rawChoiceDelta &&
        (rawChoiceDelta.tool_calls?.length || hasOpenAICompletionsDeltaContent(rawChoiceDelta))) ||
      asNonNegativeFiniteNumber(usage?.prompt_tokens) !== undefined ||
      asNonNegativeFiniteNumber(usage?.completion_tokens) !== undefined ||
      asNonNegativeFiniteNumber(usage?.total_tokens) !== undefined ||
      asNonNegativeFiniteNumber(usage?.completion_tokens_details?.reasoning_tokens) !== undefined,
    );
    if (hasResponseEvidence) {
      output.responseId ||= chunk.id;
      // Preserve actual routed/alias models without reporting the requested id twice.
      if (typeof chunk.model === "string" && chunk.model.length > 0 && chunk.model !== model.id) {
        output.responseModel ||= chunk.model;
      }
    }
    // llama.cpp attaches final timings to the usage-only chunk when requested.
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
      });
      if (serviceTier && output.usage.cost.totalOrigin !== "provider-billed") {
        options?.applyServiceTierPricing?.(output.usage, serviceTier, model);
      }
      const terminalUsage = Boolean(
        finishReason || choice?.finish_reason || chunk.choices?.length === 0,
      );
      const completeCounts = [usage.prompt_tokens, usage.completion_tokens].every(
        (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
      );
      output.usage.usageReport = {
        state: terminalUsage && completeCounts ? "available" : "unavailable",
      };
    }
    if (!choice) {
      emitReasoningUsageActivity(hasReasoningUsageActivity);
      continue;
    }
    if (choice.finish_reason) {
      const finishReasonResult = mapOpenAIStopReason(choice.finish_reason, {
        allowSingularToolCall: true,
      });
      output.stopReason = finishReasonResult.stopReason;
      finishReason = finishReasonResult.stopReason;
      if (finishReasonResult.errorMessage) {
        output.errorMessage = finishReasonResult.errorMessage;
      }
    }
    if (!rawChoiceDelta) {
      emitReasoningUsageActivity(hasReasoningUsageActivity);
      continue;
    }
    for (const normalizedDelta of normalizeToolCallDeltas(rawChoiceDelta, choice.finish_reason)) {
      const choiceDelta = normalizedDelta.delta;
      const deltaFields = choiceDelta as Record<string, unknown>;
      if (typeof deltaFields.reasoning_opaque === "string" && deltaFields.reasoning_opaque) {
        reasoningOpaque = deltaFields.reasoning_opaque;
      }
      const reasoningBatch = readOpenAICompletionsReasoningBatch(
        deltaFields,
        visibleReasoningDetailTypes,
      );
      const reasoningDeltas = reasoningBatch.deltas;
      const hasReasoningThinking = reasoningBatch.hasThinking;
      if (hasReasoningThinking && !emitReasoning && !suppressedReasoning) {
        suppressedReasoning = true;
        recordSuppressedReasoning(output);
      }
      // Share the content/refusal owner to avoid duplicate mirrored refusals.
      const contentDeltas = readOpenAICompletionsContentDeltas(
        choiceDelta.content,
        choiceDelta.refusal,
        reasoningBatch.mirroredThinking,
      );
      const lastVisibleTextIndex = contentDeltas.findLastIndex((delta) => delta.kind === "text");
      const hasSameChunkVisibleText = reasoningBatch.hasVisibleText || lastVisibleTextIndex !== -1;
      if (hasReasoningThinking) {
        beginReasoning(hasSameChunkVisibleText);
        appendReasoningDeltas(reasoningDeltas);
      }
      for (const [contentDeltaIndex, contentDelta] of contentDeltas.entries()) {
        if (contentDelta.kind === "text") {
          const parts = gemmaToolCallRecoverer?.push(contentDelta.text) ?? [contentDelta];
          for (const part of parts) {
            for (const routedDelta of reasoningTagTextPartitioner.pushVisible(part.text)) {
              appendPartitionedVisibleDelta(routedDelta);
            }
          }
        } else {
          const hasLaterVisibleText = contentDeltaIndex < lastVisibleTextIndex;
          beginReasoning(hasLaterVisibleText);
          if (!emitReasoning && !suppressedReasoning) {
            suppressedReasoning = true;
            recordSuppressedReasoning(output);
          }
          if (emitReasoning) {
            if (currentBlock?.type === "toolCall" && !directMode) {
              queuePostToolCallDelta(contentDelta);
            } else {
              appendContentDelta(contentDelta);
            }
          }
        }
      }
      if (!hasReasoningThinking) {
        appendReasoningDeltas(reasoningDeltas);
      }
      const toolCallDeltas = normalizedDelta.toolCalls;
      if (toolCallDeltas.length > 0) {
        // Native calls own mixed streams; emit pending raw text in its original position.
        flushGemmaToolCallRecoverer(false);
        sawNativeToolCallDelta = true;
        flushReasoningTagTextPartitioner(false);
        for (const toolCall of toolCallDeltas) {
          const streamIndex = typeof toolCall.index === "number" ? toolCall.index : undefined;
          let block =
            streamIndex !== undefined ? toolCallBlocksByIndex.get(streamIndex) : undefined;
          if (!block && toolCall.id) {
            block = toolCallBlocksById.get(toolCall.id);
          }
          if (!block) {
            if (currentBlock?.type === "toolCall") {
              currentBlock = null;
              flushPendingPostToolCallDeltas();
            }
            const initialSig = directMode ? undefined : extractToolCallThoughtSignature(toolCall);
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
              ...(initialSig ? { thoughtSignature: initialSig } : {}),
            };
            encryptedReasoning.rememberToolCall(block.id, block);
            toolArgumentPreviewSchedules.set(block, createToolArgumentPreviewSchedule());
            appendToolCallBlock(block);
          }
          if (streamIndex !== undefined && !toolCallBlocksByIndex.has(streamIndex)) {
            toolCallBlocksByIndex.set(streamIndex, block);
          }
          if (toolCall.id) {
            const previousId = block.id;
            if (!directMode || !block.id) {
              block.id = toolCall.id;
            }
            toolCallBlocksById.set(toolCall.id, block);
            if (block.id === toolCall.id) {
              encryptedReasoning.rememberToolCall(toolCall.id, block, previousId);
            }
          }
          currentBlock = block;
          // Mirror the pinned OpenAI SDK and the managed transport: a nonempty
          // function-name snapshot replaces the stored name so fragmented or
          // corrected streamed names cannot freeze on the first fragment. In
          // direct mode the first tool identity is authoritative, so only a
          // continuation whose id explicitly conflicts with the established
          // block keeps the first name; an absent id is treated as a
          // continuation (the block was already resolved by index or id above),
          // matching how the pinned SDK accumulates a later name-only frame.
          const conflictingId = directMode && block.id && toolCall.id && block.id !== toolCall.id;
          if (toolCall.function?.name && !conflictingId) {
            block.name = toolCall.function.name;
          }
          const deltaSig = directMode ? undefined : extractToolCallThoughtSignature(toolCall);
          if (deltaSig) {
            block.thoughtSignature = deltaSig;
          }
          const toolArgumentsDelta = toolCall.function?.arguments;
          if (toolArgumentsDelta) {
            block.partialJson += toolArgumentsDelta;
            // Preview refresh is scheduled geometrically; the terminal
            // finalize re-parses the full buffer authoritatively either way.
            if (toolArgumentPreviewSchedules.get(block)?.(block.partialJson.length)) {
              block.arguments = parseStreamingJson(block.partialJson);
            }
          }
          if (toolArgumentsDelta || directMode) {
            pushStreamEvent({
              type: "toolcall_delta",
              contentIndex: blockIndices.get(block) ?? -1,
              delta: toolArgumentsDelta ?? "",
              partial: output,
            });
          }
        }
      }
      encryptedReasoning.consumeDetails(deltaFields.reasoning_details);
    }
    flushPendingPostToolCallDeltas();
    emitReasoningUsageActivity(hasReasoningUsageActivity);
  }
  // The SDK can end an aborted SSE iterator normally; cancellation must win
  // before buffered terminal markers can promote provisional tool calls.
  throwIfModelStreamAborted(options?.signal);
  if (!finishReason && (directMode || options?.sawStreamDONE?.() === false)) {
    throw new Error("Stream ended without finish_reason");
  }
  flushGemmaToolCallRecoverer();
  flushReasoningTagTextPartitioner();
  appendRecoveredParts(deepSeekToolCallRecoverer?.flush() ?? []);
  for (const part of deepSeekTextFilter?.flush() ?? []) {
    appendVisibleTextDelta(part);
  }
  currentBlock = null;
  flushPendingPostToolCallDeltas();
  // Native calls supersede recovered previews before any toolcall_end authorizes execution.
  if (sawNativeToolCallDelta && recoveredToolCallBlocks.size > 0) {
    output.content = output.content.filter(
      (block) => block.type !== "toolCall" || !recoveredToolCallBlocks.has(block),
    );
  }
  // Only an explicit stop or observed SSE terminal may authorize silent tool calls.
  finalizeOpenAICompletionsToolCalls(output, {
    allowSilentToolCallPromotion:
      finishReason === "stop" || (sawNativeToolCallDelta && (options?.sawStreamDONE?.() ?? false)),
    onConfirmedToolCall(block, contentIndex) {
      if (directMode) {
        return;
      }
      pushStreamEvent({
        type: "toolcall_end",
        contentIndex,
        toolCall: block,
        partial: output,
      });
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
      // A normal reasoning-only stop cannot recover without changing this model row.
      // Preserve the existing length-stop handling and its output-limit guidance.
      if (output.stopReason === "stop") {
        Object.assign(error, { code: REASONING_DISABLED_ERROR_CODE });
      }
      throw error;
    }
  }
}

// One hint per provider/model per process, capped so a long-lived Gateway that
// cycles through many custom models cannot grow the memo without bound.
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
  // Effort controls generation, not the reasoning needed to replay a tool turn.
  if (
    model.compat?.requiresReasoningContentOnAssistantMessages ||
    requiresReasoningContentReplay(model.id)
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
