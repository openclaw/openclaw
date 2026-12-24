import { randomUUID } from "node:crypto";
import { OVERSIZED_TOOL_CALL_ARGUMENTS_ERROR_CODE } from "@openclaw/llm-core";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readNonEmptyStringPreservingWhitespace } from "@openclaw/normalization-core/string-coerce";
import type { ChatCompletionChunk } from "openai/resources/chat/completions.js";
import { measureUtf8AppendBytes } from "../transports/openai-transport-shared.js";
import {
  finalizeTerminalToolCallArguments,
  parseTerminalToolCallArguments,
} from "../transports/transport-stream-shared.js";
import type { AssistantMessage, ToolCall } from "../types.js";

type ChatCompletionToolCallDelta = ChatCompletionChunk.Choice.Delta.ToolCall;
const MAX_BUFFERED_TOOL_CALL_ARGUMENT_BYTES = 256_000;
const MAX_BUFFERED_LEGACY_FOLLOWING_DELTA_BYTES = 256_000;
const MAX_BUFFERED_LEGACY_FOLLOWING_DELTAS = 1_024;

function oversizedToolCallArgumentsError(): Error {
  return Object.assign(new Error("Exceeded tool-call argument buffer limit"), {
    errorCode: OVERSIZED_TOOL_CALL_ARGUMENTS_ERROR_CODE,
  });
}

type NormalizedOpenAICompletionsDelta = {
  delta: ChatCompletionChunk.Choice.Delta;
  toolCalls: ChatCompletionToolCallDelta[];
};

export function extractToolCallThoughtSignature(toolCall: unknown): string | undefined {
  const tc = asOptionalRecord(toolCall);
  if (!tc) {
    return undefined;
  }
  const extra = asOptionalRecord(asOptionalRecord(tc.extra_content)?.google);
  return (
    readNonEmptyStringPreservingWhitespace(extra?.thought_signature) ??
    readNonEmptyStringPreservingWhitespace(asOptionalRecord(tc.function)?.thought_signature) ??
    readNonEmptyStringPreservingWhitespace(tc.thought_signature) ??
    // LiteLLM proxies return Gemini signatures here.
    readNonEmptyStringPreservingWhitespace(
      asOptionalRecord(tc.provider_specific_fields)?.thought_signature,
    )
  );
}

/** Keep encrypted provider reasoning attached to the first matching tool call. */
export function createOpenAIEncryptedToolCallReasoningTracker() {
  const firstBlocks = new Map<string, { block: ToolCall; signature?: string }>();
  const pendingDetails = new Map<string, string>();
  return {
    rememberToolCall(id: string, block: ToolCall, previousId = id) {
      const previous = firstBlocks.get(previousId);
      if (previousId !== id && previous?.block === block) {
        firstBlocks.delete(previousId);
        if (previous.signature && block.thoughtSignature === previous.signature) {
          delete block.thoughtSignature;
        }
      }
      if (!id || firstBlocks.has(id)) {
        return;
      }
      const pendingDetail = pendingDetails.get(id);
      firstBlocks.set(id, { block, signature: pendingDetail });
      if (pendingDetail) {
        block.thoughtSignature = pendingDetail;
        pendingDetails.delete(id);
      }
    },
    consumeDetails(details: unknown) {
      if (!Array.isArray(details)) {
        return;
      }
      for (const detail of details) {
        if (
          !isRecord(detail) ||
          detail.type !== "reasoning.encrypted" ||
          typeof detail.id !== "string" ||
          detail.id.length === 0 ||
          typeof detail.data !== "string" ||
          detail.data.length === 0
        ) {
          continue;
        }
        const serializedDetail = JSON.stringify(detail);
        const matchingBlock = firstBlocks.get(detail.id);
        if (matchingBlock) {
          matchingBlock.signature = serializedDetail;
          matchingBlock.block.thoughtSignature = serializedDetail;
        } else {
          pendingDetails.set(detail.id, serializedDetail);
        }
      }
    },
  };
}

function hasObservableContent(value: unknown): boolean {
  if (typeof value === "string") {
    return value.length > 0;
  }
  if (Array.isArray(value)) {
    return value.some(hasObservableContent);
  }
  if (isRecord(value)) {
    return Object.entries(value).some(
      ([field, nestedValue]) =>
        field !== "type" &&
        field !== "id" &&
        field !== "index" &&
        hasObservableContent(nestedValue),
    );
  }
  return false;
}

export function hasOpenAICompletionsDeltaContent(delta: ChatCompletionChunk.Choice.Delta): boolean {
  return Object.entries(delta).some(
    ([field, value]) => field !== "role" && hasObservableContent(value),
  );
}

type OpenAICompletionsToolCallDeltaNormalizer = ((
  delta: ChatCompletionChunk.Choice.Delta,
  finishReason: ChatCompletionChunk.Choice["finish_reason"],
) => NormalizedOpenAICompletionsDelta[]) & { settle: () => void };

export function createOpenAICompletionsToolCallDeltaNormalizer(): OpenAICompletionsToolCallDeltaNormalizer {
  let sawModernToolCall = false;
  let pendingLegacyArgumentBytes = 0;
  let pendingFollowingDeltaBytes = 0;
  let pendingLegacyToolCall: ChatCompletionToolCallDelta | undefined;
  type ModernArgumentState = {
    bytes: number;
    pendingHighSurrogate: boolean;
    sawArguments: boolean;
    nullOnly: boolean;
  };
  const modernArguments = new Map<number | string, ModernArgumentState>();
  const pendingFollowingDeltas: ChatCompletionChunk.Choice.Delta[] = [];

  // `null` means "no arguments yet" while the stream is open. A call that only
  // ever carried `null` still settles with no arguments, so keep the same
  // malformed-arguments rejection the re-encode path produced before. Called at
  // a finish_reason and again at the end of the stream, because managed streams
  // may terminate on a clean [DONE] without one.
  const settle = () => {
    if ([...new Set(modernArguments.values())].some((state) => state.nullOnly)) {
      parseTerminalToolCallArguments(null);
    }
  };
  const rejectSettledNullArguments = (
    finishReason: ChatCompletionChunk.Choice["finish_reason"],
  ) => {
    if (finishReason) {
      settle();
    }
  };

  const takePendingFollowingDeltas = (): NormalizedOpenAICompletionsDelta[] => {
    pendingFollowingDeltaBytes = 0;
    return pendingFollowingDeltas.splice(0).map((delta) => ({ delta, toolCalls: [] }));
  };

  const normalize: OpenAICompletionsToolCallDeltaNormalizer = (delta, finishReason) => {
    const normalized = normalizeDelta(delta, finishReason);
    // Evaluate after this delta updated the per-call state, so a finish delta
    // that carries the real arguments in the same chunk is not rejected.
    rejectSettledNullArguments(finishReason);
    return normalized;
  };
  normalize.settle = settle;
  return normalize;

  function normalizeDelta(
    delta: ChatCompletionChunk.Choice.Delta,
    finishReason: ChatCompletionChunk.Choice["finish_reason"],
  ): NormalizedOpenAICompletionsDelta[] {
    const ordinaryDelta = { ...delta };
    delete ordinaryDelta.function_call;
    delete ordinaryDelta.tool_calls;
    if (delta.tool_calls && delta.tool_calls.length > 0) {
      const toolCalls = delta.tool_calls.map((rawToolCall) => {
        const rawArguments: unknown = rawToolCall.function?.arguments;
        // Compatible servers may send a complete object instead of string fragments.
        // Validate it before byte accounting; downstream consumers still receive JSON text.
        const toolCall =
          rawArguments === undefined || rawArguments === null || typeof rawArguments === "string"
            ? rawToolCall
            : {
                ...rawToolCall,
                function: {
                  ...rawToolCall.function,
                  arguments: JSON.stringify(parseTerminalToolCallArguments(rawArguments)),
                },
              };
        const index = typeof toolCall.index === "number" ? toolCall.index : undefined;
        // Both consumers resolve index first, then id; bind every supplied alias
        // to one byte state so compatible id-only continuations cannot reset the cap.
        const state = (index === undefined ? undefined : modernArguments.get(index)) ??
          (toolCall.id ? modernArguments.get(toolCall.id) : undefined) ?? {
            bytes: 0,
            pendingHighSurrogate: false,
            sawArguments: false,
            nullOnly: false,
          };
        if (index !== undefined) {
          modernArguments.set(index, state);
        }
        if (toolCall.id) {
          modernArguments.set(toolCall.id, state);
        }
        const argumentDelta = toolCall.function?.arguments ?? "";
        // Presence follows the normalized argument text: an object continuation
        // is serialized before this point, so it counts as received arguments
        // rather than leaving the call stuck in the null-only state.
        if (rawArguments === null) {
          state.nullOnly = !state.sawArguments;
        } else if (argumentDelta.length > 0) {
          state.sawArguments = true;
          state.nullOnly = false;
        }
        const append = measureUtf8AppendBytes(state.pendingHighSurrogate, argumentDelta);
        state.bytes += append.bytes;
        if (state.bytes > MAX_BUFFERED_TOOL_CALL_ARGUMENT_BYTES) {
          throw oversizedToolCallArgumentsError();
        }
        state.pendingHighSurrogate = append.endsWithHighSurrogate;
        return toolCall;
      });
      const precedingDeltas = takePendingFollowingDeltas();
      sawModernToolCall = true;
      pendingLegacyArgumentBytes = 0;
      pendingLegacyToolCall = undefined;
      rejectSettledNullArguments(finishReason);
      return [...precedingDeltas, { delta: ordinaryDelta, toolCalls }];
    }

    const functionCall = delta.function_call;
    if (sawModernToolCall || (!functionCall && !pendingLegacyToolCall)) {
      return [{ delta: ordinaryDelta, toolCalls: [] }];
    }

    const hadPendingLegacyCall = pendingLegacyToolCall !== undefined;
    const leadingDeltas: NormalizedOpenAICompletionsDelta[] = [];
    if (hasOpenAICompletionsDeltaContent(ordinaryDelta)) {
      if (hadPendingLegacyCall) {
        // Keep every lane behind its provisional call; publishing text early
        // permanently reverses the assistant's original tool/content order.
        const nextDeltaBytes = Buffer.byteLength(JSON.stringify(ordinaryDelta), "utf8");
        if (
          pendingFollowingDeltaBytes + nextDeltaBytes > MAX_BUFFERED_LEGACY_FOLLOWING_DELTA_BYTES ||
          pendingFollowingDeltas.length >= MAX_BUFFERED_LEGACY_FOLLOWING_DELTAS
        ) {
          throw new Error("Exceeded legacy tool-call content buffer limit");
        }
        pendingFollowingDeltaBytes += nextDeltaBytes;
        pendingFollowingDeltas.push(ordinaryDelta);
      } else {
        leadingDeltas.push({ delta: ordinaryDelta, toolCalls: [] });
      }
    }

    if (functionCall && (functionCall.name || functionCall.arguments)) {
      // Legacy events are provisional until their terminal reason confirms no
      // modern call superseded them. Coalesce fragments so hostile empty/name
      // frames cannot create an unbounded queue or quadratic terminal parsing.
      const nextFunctionName = pendingLegacyToolCall?.function?.name
        ? undefined
        : functionCall.name;
      const nextArgumentBytes =
        Buffer.byteLength(functionCall.arguments ?? "", "utf8") +
        Buffer.byteLength(nextFunctionName ?? "", "utf8");
      if (pendingLegacyArgumentBytes + nextArgumentBytes > MAX_BUFFERED_TOOL_CALL_ARGUMENT_BYTES) {
        throw oversizedToolCallArgumentsError();
      }
      pendingLegacyArgumentBytes += nextArgumentBytes;
      pendingLegacyToolCall ??= {
        index: 0,
        id: `call_${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        type: "function",
        function: {},
      };
      const pendingFunction = (pendingLegacyToolCall.function ??= {});
      if (nextFunctionName) {
        pendingFunction.name = nextFunctionName;
      }
      if (functionCall.arguments) {
        pendingFunction.arguments = (pendingFunction.arguments ?? "") + functionCall.arguments;
      }
    }

    if (!pendingLegacyToolCall) {
      return leadingDeltas.length > 0 ? leadingDeltas : [{ delta: ordinaryDelta, toolCalls: [] }];
    }

    if (finishReason === "function_call") {
      const confirmedLegacyToolCall = pendingLegacyToolCall;
      pendingLegacyToolCall = undefined;
      pendingLegacyArgumentBytes = 0;
      return [
        ...leadingDeltas,
        { delta: {}, toolCalls: [confirmedLegacyToolCall] },
        ...takePendingFollowingDeltas(),
      ];
    }

    if (finishReason) {
      pendingLegacyArgumentBytes = 0;
      pendingLegacyToolCall = undefined;
      return [...leadingDeltas, ...takePendingFollowingDeltas()];
    }

    return leadingDeltas;
  }
}

/** Publish only executable calls; streaming scratch state never belongs in replay. */
export function finalizeOpenAICompletionsToolCalls(
  output: Pick<AssistantMessage, "content" | "stopReason" | "errorMessage">,
  options: {
    allowSilentToolCallPromotion?: boolean;
    onConfirmedToolCall?: (block: ToolCall, contentIndex: number) => void;
  } = {},
): void {
  const isToolCall = (block: AssistantMessage["content"][number]): block is ToolCall =>
    block.type === "toolCall";
  const hasToolCalls = output.content.some(isToolCall);

  if (output.stopReason === "toolUse" && !hasToolCalls) {
    output.stopReason = "stop";
  }

  if (
    output.stopReason === "stop" &&
    hasToolCalls &&
    options.allowSilentToolCallPromotion !== false &&
    !output.content.some((block) => block.type === "text" && block.text.trim().length > 0)
  ) {
    output.stopReason = "toolUse";
  }

  if (output.stopReason !== "toolUse") {
    if (hasToolCalls) {
      output.content = output.content.filter((block) => !isToolCall(block));
    }
    return;
  }

  const toolCalls = output.content.filter(isToolCall);
  const rejectToolCalls = () => {
    output.stopReason = "error";
    output.errorMessage = "Provider returned an incomplete or malformed tool call";
    output.content = output.content.filter((candidate) => !isToolCall(candidate));
  };
  if (
    toolCalls.some(
      (call) =>
        typeof call.name !== "string" ||
        call.name.trim().length === 0 ||
        typeof call.partialJson !== "string" ||
        call.partialJson.trim().length === 0,
    )
  ) {
    rejectToolCalls();
    return;
  }
  try {
    finalizeTerminalToolCallArguments(toolCalls, (call) => call.partialJson);
  } catch {
    rejectToolCalls();
    return;
  }

  for (let contentIndex = 0; contentIndex < output.content.length; contentIndex += 1) {
    const block = output.content[contentIndex];
    if (!block || !isToolCall(block)) {
      continue;
    }
    delete block.partialJson;
    options.onConfirmedToolCall?.(block, contentIndex);
  }
}
