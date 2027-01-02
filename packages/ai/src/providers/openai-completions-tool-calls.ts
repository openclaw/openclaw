import { randomUUID } from "node:crypto";
import { OVERSIZED_TOOL_CALL_ARGUMENTS_ERROR_CODE } from "@openclaw/llm-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ChatCompletionChunk } from "openai/resources/chat/completions.js";
import { measureUtf8AppendBytes } from "../transports/openai-transport-shared.js";
import {
  finalizeTerminalToolCallArguments,
  malformedTerminalArgumentsError,
  parseTerminalToolCallArguments,
} from "../transports/transport-stream-shared.js";
import type { AssistantMessage, ToolCall } from "../types.js";
import { projectProviderError } from "../utils/provider-error.js";

type ChatCompletionToolCallDelta = ChatCompletionChunk.Choice.Delta.ToolCall;

const FRAMING_TAG_NAMES = ["arg_key", "arg_value", "tool_call"] as const;
const LEAKED_TOOL_CALL_FRAMING_ERROR_MESSAGE =
  "Provider completed tool call with leaked tool-call framing markup in arguments";

const TRAILING_ARG_VALUE_SUFFIX_RE = /<\/arg_value>>+$/;

function execCommandHasBareFramingCloseTag(command: string): boolean {
  const withoutTrailingSuffix = command.replace(TRAILING_ARG_VALUE_SUFFIX_RE, "");
  const segments = splitShellQuoteSegments(withoutTrailingSuffix);
  const bareText = segments
    .filter((segment) => segment.quoted === false)
    .map((segment) => segment.text)
    .join(" ");
  if (bareText.includes("<!==")) {
    return true;
  }
  return FRAMING_TAG_NAMES.some((name) => {
    const closeRe = new RegExp(`<\\s*/\\s*${name}\\s*/?>`, "g");
    const openRe = new RegExp(`<\\s*${name}(?:\\s|>)`, "g");
    const closeTags = bareText.match(closeRe);
    if (!closeTags) {
      return false;
    }
    const firstClose = bareText.search(new RegExp(`<\\s*/\\s*${name}\\s*/?>`));
    const firstOpen = bareText.search(openRe);
    if (firstOpen === -1 || firstClose < firstOpen) {
      return true;
    }
    const openCount = (bareText.match(openRe) ?? []).length;
    return closeTags.length > openCount;
  });
}

/**
 * Approximates shell quote segmentation (single/double quotes and backslash
 * escapes); it does not parse full shell lexing. An unterminated trailing
 * quote is treated as unquoted so its text stays checked.
 */
function splitShellQuoteSegments(command: string): Array<{ quoted: boolean; text: string }> {
  const segments: Array<{ quoted: boolean; text: string }> = [];
  let current = "";
  let quoted: "'" | '"' | null = null;
  let escaped = false;
  for (const char of command) {
    if (escaped) {
      current += char;
      escaped = false;
      continue;
    }
    if (char === "\\") {
      current += char;
      escaped = true;
      continue;
    }
    if (quoted === null && (char === "'" || char === '"')) {
      if (current) {
        segments.push({ quoted: false, text: current });
      }
      current = "";
      quoted = char;
      continue;
    }
    if (quoted !== null && char === quoted) {
      if (current) {
        segments.push({ quoted: true, text: current });
      }
      current = "";
      quoted = null;
      continue;
    }
    current += char;
  }
  if (current) {
    // An unterminated trailing quote never forms a quoted segment.
    segments.push({ quoted: false, text: current });
  }
  return segments;
}

function assertExecCommandHasNoLeakedFraming(argumentsValue: Record<string, unknown>): void {
  const command = argumentsValue["command"];
  if (typeof command !== "string" || !execCommandHasBareFramingCloseTag(command)) {
    return;
  }
  throw malformedTerminalArgumentsError(command, false, LEAKED_TOOL_CALL_FRAMING_ERROR_MESSAGE);
}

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
  toolCalls: (ChatCompletionToolCallDelta & { buffered?: true })[];
  buffered?: true;
};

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
        delete block.thoughtSignatureFormat;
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
          delete matchingBlock.block.thoughtSignatureFormat;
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

export type OpenAICompletionsToolCallDeltaNormalizer = ((
  delta: ChatCompletionChunk.Choice.Delta,
  finishReason: ChatCompletionChunk.Choice["finish_reason"],
) => NormalizedOpenAICompletionsDelta[]) & { settle: () => void; discardedLegacyCall?: boolean };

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

  const discardPendingLegacyCall = () => {
    if (pendingLegacyToolCall) {
      normalize.discardedLegacyCall = true;
      pendingLegacyArgumentBytes = 0;
      pendingLegacyToolCall = undefined;
    }
  };

  // `null` means "no arguments yet" while the stream is open. A call that only
  // ever carried `null` still settles with no arguments, so keep the same
  // malformed-arguments rejection the re-encode path produced before. Called at
  // a finish_reason and again at the end of the stream, because managed streams
  // may terminate on a clean [DONE] without one.
  const settle = () => {
    discardPendingLegacyCall();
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
    return pendingFollowingDeltas
      .splice(0)
      .map((delta) => ({ delta, toolCalls: [], buffered: true }));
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
        const toolCall =
          rawArguments === undefined || rawArguments === null || typeof rawArguments === "string"
            ? rawToolCall
            : {
                ...rawToolCall,
                buffered: true as const,
                function: {
                  ...rawToolCall.function,
                  arguments: JSON.stringify(parseTerminalToolCallArguments(rawArguments)),
                },
              };
        const index = typeof toolCall.index === "number" ? toolCall.index : undefined;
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
        { delta: {}, toolCalls: [confirmedLegacyToolCall], buffered: true },
        ...takePendingFollowingDeltas(),
      ];
    }

    if (finishReason) {
      discardPendingLegacyCall();
      return [...leadingDeltas, ...takePendingFollowingDeltas()];
    }

    return leadingDeltas;
  }
}

export function finalizeOpenAICompletionsToolCalls(
  output: Pick<AssistantMessage, "content" | "stopReason" | "errorMessage"> & {
    errorCode?: string;
    errorBody?: string;
  },
  options: {
    allowSilentToolCallPromotion?: boolean;
    preserveEmptyToolFinish?: boolean;
    onConfirmedToolCall?: (block: ToolCall, contentIndex: number) => void;
  } = {},
): void {
  const isToolCall = (block: AssistantMessage["content"][number]): block is ToolCall =>
    block.type === "toolCall";
  const hasToolCalls = output.content.some(isToolCall);
  const hasVisibleText = () =>
    output.content.some((block) => block.type === "text" && block.text.trim().length > 0);

  if (output.stopReason === "toolUse" && !hasToolCalls) {
    if (!options.preserveEmptyToolFinish || hasVisibleText()) {
      output.stopReason = "stop";
    } else {
      output.content = output.content.filter(
        (block) =>
          block.type !== "thinking" || block.thinking !== "" || block.thinkingSignature != null,
      );
    }
    return;
  }

  if (
    output.stopReason === "stop" &&
    hasToolCalls &&
    options.allowSilentToolCallPromotion !== false &&
    !hasVisibleText()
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
    for (const call of toolCalls) {
      if (call.name === "exec") {
        assertExecCommandHasNoLeakedFraming(call.arguments);
      }
    }
  } catch (error) {
    rejectToolCalls();
    const projected = projectProviderError(error);
    if (projected.errorCode !== undefined) {
      output.errorCode = projected.errorCode;
      if (projected.errorBody !== undefined) {
        output.errorBody = projected.errorBody;
      }
      output.errorMessage = projected.errorMessage;
    }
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
