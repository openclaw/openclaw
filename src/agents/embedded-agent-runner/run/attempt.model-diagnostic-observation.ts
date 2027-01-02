import type { ProviderRequestObservation } from "@openclaw/ai/internal/shared";
import type { ProviderAcceptance } from "@openclaw/ai/transports";
import { getAssistantEventTimes } from "@openclaw/llm-core/event-stream";
import { asNonNegativeFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isOwnedTranscriptPayload } from "../../../config/sessions/transcript-json.js";
import type {
  DiagnosticEventInput,
  DiagnosticModelCallContent,
} from "../../../infra/diagnostic-events.js";
import {
  cloneDiagnosticContentValue,
  type DiagnosticModelContentCapturePolicy,
} from "../../../infra/diagnostic-llm-content.js";
import { emitCoreSemanticRunProgressDiagnosticEvent } from "../../../infra/diagnostic-semantic-run-progress.js";
import type { DiagnosticEmbeddedRunOwner } from "../../../logging/diagnostic-run-activity.js";
import type { StreamFn } from "../../runtime/index.js";
import { derivePromptTokens, normalizeUsage, type UsageLike } from "../../usage.js";
import {
  ModelToolPreviews,
  isNormalizedToolCall,
} from "./attempt.model-diagnostic-tool-previews.js";

type ModelCallRequestContext = Partial<Parameters<StreamFn>[1]>;

export type ModelCallEventBase = Omit<
  Extract<DiagnosticEventInput, { type: "model.call.started" }>,
  "type"
>;
type ModelCallPromptStats = NonNullable<
  Extract<DiagnosticEventInput, { type: "model.call.started" }>["promptStats"]
>;
type ModelCallUsage = NonNullable<
  Extract<DiagnosticEventInput, { type: "model.call.completed" }>["usage"]
>;
type OutputArrival = {
  elapsed: number;
  buffered: boolean;
  order?: number;
  delivery?: number;
  snapshotsSeen?: number;
  ordinal?: number;
  pendingSnapshotAtMs?: number;
};
function earlierOutput(current: OutputArrival | undefined, next: OutputArrival): OutputArrival {
  if (!current || next.elapsed < current.elapsed) {
    return next;
  }
  if (next.ordinal !== undefined && current.snapshotsSeen !== undefined) {
    if (next.ordinal > current.snapshotsSeen) {
      return current;
    }
    return next.elapsed === current.elapsed ? next : { ...next, elapsed: current.elapsed };
  }
  if (next.elapsed > current.elapsed) {
    return current;
  }
  if (current.ordinal !== undefined && next.snapshotsSeen !== undefined) {
    return current.ordinal <= next.snapshotsSeen ? current : next;
  }
  if (next.order !== undefined && current.order !== undefined && next.order !== current.order) {
    return next.order < current.order ? next : current;
  }
  if (next.delivery !== undefined && next.delivery === current.delivery && next.buffered) {
    return next;
  }
  return (next.delivery ?? Infinity) < (current.delivery ?? Infinity) ? next : current;
}

type ModelCallObservationState = {
  requestPayloadBytes?: number;
  providerAcceptanceKind?: ProviderAcceptance["kind"];
  responseStatus?: number;
  responseStreamBytes: number;
  lastProviderActivityAtMs?: number;
  producerStopAtMs?: number;
  terminalReason?: "stop" | "length" | "toolUse" | "error" | "aborted";
  timeToFirstByteMs?: number;
  timeToFirstTextDeltaMs?: number;
  firstOutput?: OutputArrival;
  chunkSnapshot?: OutputArrival;
  pendingOutput?: OutputArrival;
  delivery: number;
  retainedTools?: Map<number, string>;
  previews?: ModelToolPreviews;
  resultObserved?: boolean;
  terminalBoundMs?: number;
  completionTerminal?: { output: unknown; elapsed: number };
  pendingTools?: Array<
    OutputArrival & {
      acceptance: { confirmed?: boolean };
      contentIndex: number;
      implicit: boolean;
      id?: string;
      name?: string;
    }
  >;
  providerProcessingMs?: number;
  responseModel?: string;
  reasoningSuppressed?: boolean;
  modelContent?: DiagnosticModelCallContent;
  outputMessages?: unknown[];
  usage?: ModelCallUsage;
  contentCapture?: DiagnosticModelContentCapturePolicy;
  semanticProgressEmitted?: boolean;
  terminalEventEmitted?: boolean;
  terminalError?: Error;
  terminalSucceeded?: boolean;
  suppressPluginHooks?: boolean;
};

const MODEL_CALL_SEMANTIC_PROGRESS_REASON = "model_call:semantic_result";

type PromptStringLengths = Map<string, WeakMap<object, { text: string; chars: number }>>;
type PromptStringLengthPass = {
  previous: PromptStringLengths;
  current: PromptStringLengths;
  owned: WeakMap<object, number>;
};

function jsonLength(
  value: unknown,
  utf8: boolean,
  promptStringLengths?: PromptStringLengthPass,
): number | undefined {
  try {
    let omittedChars = 0;
    const serialized = JSON.stringify(value, function (this: object, key, part: unknown) {
      if (
        !utf8 &&
        promptStringLengths &&
        part !== null &&
        typeof part === "object" &&
        isOwnedTranscriptPayload(part)
      ) {
        const chars = promptStringLengths.owned.get(part) ?? jsonLength(part, false);
        if (chars !== undefined) {
          promptStringLengths.owned.set(part, chars);
          omittedChars += chars - 2;
          return "";
        }
      }
      if (typeof part !== "string" || part.length < 4096) {
        return part;
      }
      const cached = !utf8 ? promptStringLengths?.previous.get(key)?.get(this) : undefined;
      let chars = cached?.text === part ? cached.chars : undefined;
      if (chars === undefined) {
        const encoded = JSON.stringify(part);
        chars = (utf8 ? Buffer.byteLength(encoded, "utf8") : encoded.length) - 2;
      }
      if (!utf8 && promptStringLengths) {
        const holders = promptStringLengths.current.get(key) ?? new WeakMap();
        holders.set(this, cached?.text === part ? cached : { text: part, chars });
        promptStringLengths.current.set(key, holders);
      }
      omittedChars += chars;
      return "";
    });
    return serialized === undefined
      ? undefined
      : omittedChars + (utf8 ? Buffer.byteLength(serialized, "utf8") : serialized.length);
  } catch {
    return undefined;
  }
}

function responseStreamChunkByteLength(chunk: unknown): number | undefined {
  try {
    if (!isRecord(chunk)) {
      return jsonLength(chunk, true);
    }
    const type = chunk.type;
    if (
      (type === "text_delta" || type === "thinking_delta" || type === "toolcall_delta") &&
      typeof chunk.delta === "string"
    ) {
      return Buffer.byteLength(chunk.delta, "utf8");
    }
    if (!("partial" in chunk) && !("buffered" in chunk)) {
      return jsonLength(chunk, true);
    }
    const { partial: _partial, buffered: _buffered, ...snapshotlessChunk } = chunk;
    return jsonLength(snapshotlessChunk, true);
  } catch {
    return undefined;
  }
}

function streamContextModelContentFields(
  policy: DiagnosticModelContentCapturePolicy | undefined,
  streamContext: ModelCallRequestContext,
): DiagnosticModelCallContent | undefined {
  if (!policy?.anyModelContent) {
    return undefined;
  }
  const content = {
    ...(policy.inputMessages && streamContext.messages
      ? { inputMessages: cloneDiagnosticContentValue(streamContext.messages) }
      : {}),
    ...(policy.systemPrompt && streamContext.systemPrompt !== undefined
      ? { systemPrompt: streamContext.systemPrompt }
      : {}),
    ...(policy.toolDefinitions && streamContext.tools
      ? { toolDefinitions: cloneDiagnosticContentValue(streamContext.tools) }
      : {}),
  };
  return Object.keys(content).length > 0 ? content : undefined;
}

export function createModelPromptStats() {
  let previous: PromptStringLengths = new Map();
  const owned = new WeakMap<object, number>();
  return (streamContext: ModelCallRequestContext) => {
    const current: PromptStringLengths = new Map();
    const stats = streamContextModelPromptStats(streamContext, { previous, current, owned });
    previous = current;
    return stats;
  };
}

function streamContextModelPromptStats(
  streamContext: ModelCallRequestContext,
  promptStringLengths?: PromptStringLengthPass,
): ModelCallPromptStats | undefined {
  const { messages, tools, systemPrompt } = streamContext;
  const inputMessagesChars = messages
    ? jsonLength(messages, false, promptStringLengths)
    : undefined;
  const toolDefinitionsChars = tools ? jsonLength(tools, false, promptStringLengths) : undefined;
  const systemPromptChars = systemPrompt?.length;
  if (messages === undefined && tools === undefined && systemPrompt === undefined) {
    return undefined;
  }
  const totalChars =
    (inputMessagesChars ?? 0) + (systemPromptChars ?? 0) + (toolDefinitionsChars ?? 0);
  return {
    ...(messages ? { inputMessagesCount: messages.length } : {}),
    ...(inputMessagesChars !== undefined ? { inputMessagesChars } : {}),
    ...(systemPromptChars !== undefined ? { systemPromptChars } : {}),
    ...(tools ? { toolDefinitionsCount: tools.length } : {}),
    ...(toolDefinitionsChars !== undefined ? { toolDefinitionsChars } : {}),
    totalChars,
  };
}

function isSuccessfulModelStop(reason: unknown): reason is "stop" | "length" | "toolUse" {
  return reason === "stop" || reason === "length" || reason === "toolUse";
}

function observeModelCallTerminalMessage(
  state: ModelCallObservationState,
  value: unknown,
  observeTiming: boolean,
): void {
  if (!isRecord(value)) {
    return;
  }
  let rawUsage: unknown;
  try {
    rawUsage = value.usage;
    const responseModel = value.responseModel;
    if (typeof responseModel === "string" && responseModel.trim()) {
      state.responseModel = responseModel.trim();
    }
    state.reasoningSuppressed ||=
      value.role === "assistant" &&
      Array.isArray(value.diagnostics) &&
      value.diagnostics.some(
        (entry: unknown) => isRecord(entry) && entry.type === "reasoning_suppressed",
      );
    const timing = Array.isArray(value.diagnostics)
      ? value.diagnostics.findLast(
          (entry: unknown) => isRecord(entry) && entry.type === "provider_timing",
        )
      : undefined;
    if (isRecord(timing) && isRecord(timing.details)) {
      state.providerProcessingMs = asNonNegativeFiniteNumber(timing.details.processingMs);
    }
    const stopReason = value.stopReason;
    state.previews?.retain(value);
    state.retainedTools = undefined;
    if (value.role === "assistant" && isSuccessfulModelStop(stopReason)) {
      state.terminalSucceeded = true;
      state.terminalReason = stopReason;
    }
    if (
      observeTiming &&
      value.role === "assistant" &&
      Array.isArray(value.content) &&
      (stopReason === "length" || (stopReason === "stop" && state.pendingTools))
    ) {
      const retained = new Map<number, string>();
      let hasTools = false;
      for (const [index, item] of value.content.entries()) {
        if (isRecord(item) && item.type === "toolCall") {
          hasTools = true;
          if (item.async === true && typeof item.id === "string") {
            retained.set(index, item.id);
          }
        }
      }
      if (stopReason === "length" || hasTools) {
        state.retainedTools = retained;
      }
    }
    if (value.role === "assistant" && (stopReason === "error" || stopReason === "aborted")) {
      state.terminalReason = stopReason;
      state.terminalError ??= Object.assign(
        new Error(typeof value.errorMessage === "string" ? value.errorMessage : stopReason),
        { code: stopReason === "aborted" ? "ABORT_ERR" : value.errorCode },
      );
    }
  } catch {
    return;
  }
  const usage = isRecord(rawUsage) ? normalizeUsage(rawUsage as UsageLike) : undefined;
  if (usage) {
    const promptTokens = derivePromptTokens(usage);
    state.usage = { ...usage, ...(promptTokens !== undefined ? { promptTokens } : {}) };
  }
}

function isRedactedThinkingEvent(chunk: Record<string, unknown>): boolean {
  const partial = chunk.partial;
  if (
    !isRecord(partial) ||
    !Array.isArray(partial.content) ||
    typeof chunk.contentIndex !== "number"
  ) {
    return false;
  }
  const block: unknown = partial.content[chunk.contentIndex];
  return isRecord(block) && block.type === "thinking" && block.redacted === true;
}

function observeOutputMessageContent(
  state: ModelCallObservationState,
  chunk: unknown,
  elapsed: number,
  observeTiming: boolean,
  deferredTools: ReadonlySet<number> | undefined,
  order: number | undefined,
): void {
  if (!isRecord(chunk)) {
    return;
  }
  let message: unknown;
  try {
    const type = chunk.type;
    if (
      observeTiming &&
      (type === "text_end" || (type === "thinking_end" && !isRedactedThinkingEvent(chunk))) &&
      typeof chunk.content === "string" &&
      chunk.content.trim().length > 0
    ) {
      state.firstOutput = earlierOutput(state.firstOutput, {
        elapsed,
        buffered: true,
        order,
        delivery: state.delivery,
      });
    }
    message = type === "done" ? chunk.message : type === "error" ? chunk.error : undefined;
  } catch {
    return;
  }
  if (message !== undefined) {
    observeModelCallTerminalMessage(state, message, observeTiming);
    if (observeTiming && !state.firstOutput && modelCallResultOutput(message, deferredTools)) {
      state.terminalBoundMs = elapsed;
    }
    if (state.contentCapture?.outputMessages) {
      state.outputMessages = [cloneDiagnosticContentValue(message)];
    }
  }
}

function toolPreviewBlock(
  event: Record<string, unknown>,
  index: number,
  captured: NonNullable<ReturnType<typeof getAssistantEventTimes>>["toolPreview"],
) {
  if (captured !== undefined) {
    return isNormalizedToolCall(captured) ? captured : undefined;
  }
  const partial = event.type === "toolcall_end" ? undefined : event.partial;
  const block: unknown =
    event.type === "toolcall_end"
      ? event.toolCall
      : isRecord(partial) && Array.isArray(partial.content)
        ? partial.content[index]
        : undefined;
  return isNormalizedToolCall(block) ? block : undefined;
}

function confirmedSnapshotAt(timing: ReturnType<typeof getAssistantEventTimes>) {
  return timing?.snapshotAt !== undefined &&
    !timing.provisional &&
    timing.snapshotAt <= timing.first
    ? timing.snapshotAt
    : undefined;
}

function observeToolArrival(
  state: ModelCallObservationState,
  startedAt: number,
  toolIndex: number,
  value: Record<string, unknown>,
  timing: ReturnType<typeof getAssistantEventTimes>,
  elapsed: number,
) {
  const acceptance = typeof timing?.pendingOutput === "object" ? timing.pendingOutput : undefined;
  const decision =
    acceptance ??
    (state.previews ??= new ModelToolPreviews()).observe(
      value,
      toolIndex,
      toolPreviewBlock(value, toolIndex, timing?.toolPreview),
    );
  const toolSnapshot = confirmedSnapshotAt(timing);
  const arrival = toolSnapshot === undefined ? elapsed : Math.max(0, toolSnapshot - startedAt);
  if (
    decision &&
    ((value.type === "toolcall_delta" &&
      typeof value.delta === "string" &&
      value.delta.trim().length > 0) ||
      (value.type === "toolcall_start" && value.buffered === true) ||
      (value.type === "toolcall_end" && isNormalizedToolCall(value.toolCall)))
  ) {
    const tools = (state.pendingTools ??= []);
    const previous = tools.at(-1);
    const identity = acceptance
      ? toolPreviewBlock(value, toolIndex, timing?.toolPreview)
      : undefined;
    const candidate = {
      acceptance: decision,
      elapsed: arrival,
      order: timing?.order,
      delivery: state.delivery,
      buffered:
        toolSnapshot !== undefined || value.type !== "toolcall_delta" || value.buffered === true,
      snapshotsSeen: timing?.snapshotsSeen,
      contentIndex: toolIndex,
      implicit: acceptance === undefined,
      id: identity?.id,
      name: identity?.name,
    };
    if (
      previous &&
      previous.acceptance === decision &&
      previous.contentIndex === toolIndex &&
      previous.id === candidate.id &&
      previous.name === candidate.name
    ) {
      if (earlierOutput(previous, candidate) === candidate) {
        tools[tools.length - 1] = candidate;
      }
    } else {
      tools.push(candidate);
    }
  }
}

function observeModelResponseChunk(
  state: ModelCallObservationState,
  startedAt: number,
  value: unknown,
  captureByteStats: boolean,
  observeTiming = false,
  deferredTools?: ReadonlySet<number>,
  timing?: ReturnType<typeof getAssistantEventTimes>,
  isolated = false,
): number {
  const now = Date.now();
  const elapsed = Math.max(0, (timing?.first ?? now) - startedAt);
  const toolIndex =
    isRecord(value) &&
    typeof value.contentIndex === "number" &&
    (value.type === "toolcall_start" ||
      value.type === "toolcall_delta" ||
      value.type === "toolcall_end")
      ? value.contentIndex
      : undefined;
  const snapshotAt = confirmedSnapshotAt(timing);
  if (!state.terminalEventEmitted) {
    state.lastProviderActivityAtMs = now;
    if (
      observeTiming &&
      isRecord(value) &&
      value.type === "done" &&
      isRecord(value.message) &&
      isSuccessfulModelStop(value.message.stopReason)
    ) {
      state.producerStopAtMs = timing?.last ?? (isolated ? undefined : now);
      if (isolated && modelCallResultOutput(value.message, deferredTools)) {
        state.completionTerminal = { output: value.message, elapsed };
      }
    }
    state.delivery++;
    if (
      timing?.pendingSnapshotAt !== undefined &&
      timing.pendingSnapshotAt >= startedAt &&
      timing.pendingSnapshotAt <= timing.first
    ) {
      state.pendingOutput = earlierOutput(state.pendingOutput, {
        elapsed: timing.pendingSnapshotAt - startedAt,
        buffered: true,
        order: timing.order,
        delivery: state.delivery,
      });
    }
    if (toolIndex === undefined && snapshotAt !== undefined && snapshotAt >= startedAt) {
      state.chunkSnapshot = earlierOutput(state.chunkSnapshot, {
        elapsed: snapshotAt - startedAt,
        buffered: true,
        order: timing?.order,
        delivery: state.delivery,
      });
    }
  }
  if (!isolated) {
    state.timeToFirstByteMs ??= Math.max(0, now - startedAt);
  }
  if (state.previews && isRecord(value) && value.type === "start") {
    state.previews.reset();
  }
  if (toolIndex !== undefined && isRecord(value)) {
    if (observeTiming) {
      const parts = timing?.toolArrivals;
      if (
        parts?.length &&
        value.type === "toolcall_delta" &&
        typeof value.delta === "string" &&
        parts.at(-1)?.end === value.delta.length
      ) {
        for (const part of parts) {
          observeToolArrival(
            state,
            startedAt,
            toolIndex,
            {
              type: value.type,
              delta: value.delta.slice(part.start, part.end),
              buffered: part.buffered,
            },
            part.timing,
            Math.max(0, part.timing.first - startedAt),
          );
        }
      } else {
        observeToolArrival(state, startedAt, toolIndex, value, timing, elapsed);
      }
    }
  } else if (timing?.pendingOutput && isRecord(value)) {
    const text = value.type === "text_end" ? value.content : value.delta;
    if (typeof text === "string" && text.trim()) {
      state.pendingOutput = earlierOutput(state.pendingOutput, {
        elapsed,
        buffered: true,
        order: timing?.order,
        delivery: state.delivery,
      });
    }
  } else if (!isolated || !isRecord(value) || (value.type !== "done" && value.type !== "error")) {
    observeOutputMessageContent(state, value, elapsed, observeTiming, deferredTools, timing?.order);
  }
  if (!isolated && captureByteStats) {
    state.responseStreamBytes += responseStreamChunkByteLength(value) ?? 0;
  }
  return elapsed;
}

function modelCallResultOutput(
  result: unknown,
  deferredTools?: ReadonlySet<number>,
  observeTiming = true,
): "semantic" | "reasoning" | "async-tool" | undefined {
  try {
    if (
      !isRecord(result) ||
      result.role !== "assistant" ||
      result.stopReason === "error" ||
      result.stopReason === "aborted" ||
      !Array.isArray(result.content)
    ) {
      return undefined;
    }
    const hasExecutableToolCall =
      result.stopReason === "toolUse" &&
      result.content.some(
        (item: unknown, index: number) => !deferredTools?.has(index) && isNormalizedToolCall(item),
      );
    if (
      hasExecutableToolCall ||
      result.content.some(
        (item) =>
          isRecord(item) &&
          item.type === "text" &&
          typeof item.text === "string" &&
          item.text.trim().length > 0,
      )
    ) {
      return "semantic";
    }
    if (!observeTiming) {
      return undefined;
    }
    if (
      result.content.some(
        (item: unknown, index: number) =>
          !deferredTools?.has(index) &&
          isRecord(item) &&
          item.async === true &&
          isNormalizedToolCall(item),
      )
    ) {
      return "async-tool";
    }
    return result.content.some(
      (item) =>
        isRecord(item) &&
        item.type === "thinking" &&
        item.redacted !== true &&
        typeof item.thinking === "string" &&
        item.thinking.trim().length > 0,
    )
      ? "reasoning"
      : undefined;
  } catch {
    return undefined;
  }
}

export function createModelObserver(params: {
  diagnosticOwner?: DiagnosticEmbeddedRunOwner;
  streamContext: ModelCallRequestContext;
  contentCapture?: DiagnosticModelContentCapturePolicy;
  suppressPluginHooks?: boolean;
  suppressSessionActivity?: boolean;
  capturePromptStats: boolean;
  captureByteStats: boolean;
  measurePromptStats?: ReturnType<typeof createModelPromptStats>;
}) {
  const modelContent = streamContextModelContentFields(params.contentCapture, params.streamContext);
  const promptStats = params.capturePromptStats
    ? (params.measurePromptStats ?? streamContextModelPromptStats)(params.streamContext)
    : undefined;
  const state: ModelCallObservationState = {
    responseStreamBytes: 0,
    delivery: 0,
    modelContent,
    contentCapture: params.contentCapture,
    suppressPluginHooks: params.suppressPluginHooks,
  };
  const request: ProviderRequestObservation = {};
  return {
    state,
    request,
    promptStats,
    modelContent,
    assignRequestPayloadBytes(payload: unknown) {
      const bytes = params.captureByteStats ? jsonLength(payload, true) : undefined;
      if (bytes !== undefined) {
        state.requestPayloadBytes = bytes;
      }
    },
    observeResponseChunk(
      startedAt: number,
      chunk: unknown,
      output: boolean,
      observeTiming: boolean,
    ) {
      const text =
        observeTiming && isRecord(chunk)
          ? chunk.type === "text_delta"
            ? chunk.delta
            : chunk.type === "text_end"
              ? chunk.content
              : undefined
          : undefined;
      const blank = typeof text === "string" && !/\S/u.test(text);
      const timing =
        !blank && isRecord(chunk) ? getAssistantEventTimes(chunk, observeTiming) : undefined;
      const elapsed = observeModelResponseChunk(
        state,
        startedAt,
        chunk,
        params.captureByteStats,
        observeTiming,
        request.deferredToolIndices,
        timing,
        Boolean(request.onCompletionChunk),
      );
      if (
        !observeTiming ||
        !output ||
        blank ||
        (isRecord(chunk) && chunk.type === "toolcall_delta") ||
        (isRecord(chunk) &&
          chunk.type === "thinking_delta" &&
          (isRedactedThinkingEvent(chunk) ||
            (typeof chunk.delta === "string" && !chunk.delta.trim()))) ||
        state.terminalEventEmitted
      ) {
        return;
      }
      const live = timing?.settledText;
      if (timing?.pendingOutput && !live) {
        return;
      }
      const arrival = {
        elapsed: live ? Math.max(0, live.first - startedAt) : elapsed,
        order: live?.order ?? timing?.order,
        delivery: state.delivery,
        buffered: live
          ? live.unverifiedText === true || live.buffered === true
          : timing?.unverifiedText === true ||
            (timing?.buffered ?? (isRecord(chunk) && chunk.buffered === true)),
        snapshotsSeen: live?.snapshotsSeen ?? timing?.snapshotsSeen,
        pendingSnapshotAtMs:
          timing?.provisional &&
          timing.snapshotsSeen === undefined &&
          timing.snapshotAt !== undefined &&
          timing.snapshotAt <= timing.first
            ? timing.snapshotAt
            : undefined,
      };
      state.firstOutput = earlierOutput(state.firstOutput, arrival);
      if (
        typeof text === "string" &&
        isRecord(chunk) &&
        chunk.type === "text_delta" &&
        (!arrival.buffered || timing?.liveTextAt !== undefined)
      ) {
        state.timeToFirstTextDeltaMs ??=
          timing?.liveTextAt === undefined
            ? arrival.elapsed
            : Math.max(0, timing.liveTextAt - startedAt);
      }
    },
    observeFinalResult(eventBase: ModelCallEventBase, startedAt: number, result: unknown) {
      const observeTiming = request.observeOutputTiming === true;
      const now = Date.now();
      const elapsed = Math.max(0, now - startedAt);
      if (!state.terminalEventEmitted && state.terminalReason === undefined) {
        state.lastProviderActivityAtMs = now;
      }
      state.timeToFirstByteMs ??= elapsed;
      observeModelCallTerminalMessage(state, result, observeTiming);
      if (state.contentCapture?.outputMessages && state.outputMessages === undefined) {
        state.outputMessages = [cloneDiagnosticContentValue(result)];
      }
      if (params.captureByteStats && state.responseStreamBytes === 0) {
        state.responseStreamBytes = jsonLength(result, true) ?? 0;
      }
      const output = modelCallResultOutput(result, undefined, observeTiming);
      state.resultObserved = true;
      if (observeTiming) {
        const independent = request.deferredToolIndices
          ? modelCallResultOutput(result, request.deferredToolIndices)
          : output;
        const resultTime =
          state.completionTerminal && state.completionTerminal.output === result
            ? state.completionTerminal.elapsed
            : elapsed;
        state.terminalBoundMs = independent ? (state.terminalBoundMs ?? resultTime) : undefined;
      }
      if (
        params.suppressSessionActivity !== true &&
        !state.semanticProgressEmitted &&
        output === "semantic"
      ) {
        state.semanticProgressEmitted = true;
        emitCoreSemanticRunProgressDiagnosticEvent(
          {
            runId: eventBase.runId,
            ...(eventBase.sessionKey ? { sessionKey: eventBase.sessionKey } : {}),
            ...(eventBase.sessionId ? { sessionId: eventBase.sessionId } : {}),
            reason: MODEL_CALL_SEMANTIC_PROGRESS_REASON,
          },
          params.diagnosticOwner,
        );
      }
    },
    sizeTimingFields() {
      return {
        ...(state.requestPayloadBytes !== undefined
          ? { requestPayloadBytes: state.requestPayloadBytes }
          : {}),
        ...(state.responseStreamBytes > 0
          ? { responseStreamBytes: state.responseStreamBytes }
          : {}),
        ...(state.timeToFirstByteMs !== undefined
          ? { timeToFirstByteMs: state.timeToFirstByteMs }
          : {}),
      };
    },
    completedContent() {
      return state.modelContent || state.outputMessages
        ? {
            ...state.modelContent,
            ...(state.outputMessages ? { outputMessages: state.outputMessages } : {}),
          }
        : undefined;
    },
    terminalFields(startedAt: number, completed: boolean) {
      const settled = completed && state.terminalSucceeded;
      state.previews?.settle(request.admittedToolAt);
      state.previews = undefined;
      let selected = state.firstOutput;
      if (!settled && state.pendingOutput) {
        selected = earlierOutput(selected, state.pendingOutput);
      }
      const eligible = (index: number | undefined) => {
        if (index === undefined) {
          return true;
        }
        if (request.deferredToolIndices?.has(index)) {
          return (
            request.allowsToolTiming?.(index) ??
            (settled && (state.retainedTools?.has(index) ?? true))
          );
        }
        if (!settled && request.requireToolAdmission) {
          return request.allowsToolTiming?.(index) === true;
        }
        if (!state.retainedTools) {
          return true;
        }
        const id = state.retainedTools.get(index);
        return id !== undefined && request.allowsToolTiming?.(index, id) !== false;
      };
      for (const candidate of state.pendingTools ?? []) {
        const admitted = request.admittedToolAt?.(candidate.contentIndex);
        if (
          admitted &&
          !candidate.implicit &&
          (candidate.id !== admitted.id || candidate.name !== admitted.name)
        ) {
          continue;
        }
        if (!admitted && !eligible(candidate.contentIndex)) {
          continue;
        }
        if (
          candidate.acceptance.confirmed === false ||
          (settled && !candidate.acceptance.confirmed)
        ) {
          continue;
        }
        selected = earlierOutput(
          selected,
          !settled || (candidate.implicit && !state.resultObserved)
            ? { ...candidate, buffered: true }
            : candidate,
        );
      }
      if (state.terminalBoundMs !== undefined) {
        selected = earlierOutput(selected, { elapsed: state.terminalBoundMs, buffered: true });
      }
      const confirmed = !settled ? request.confirmedSnapshot : undefined;
      const snapshot =
        confirmed ??
        (settled && request.retainedTextEndAt !== undefined
          ? { kind: "subsequent", timestamp: request.retainedTextEndAt }
          : request.snapshot?.contentIndex === undefined &&
              (settled || !request.snapshot?.projected)
            ? request.snapshot
            : undefined);
      const snapshotOrdinal = confirmed?.ordinal ?? request.snapshotOrdinal;
      const considerSnapshot = (
        timestamp: number,
        ordinal?: number,
        delivery?: number,
        order?: number,
      ) => {
        if (timestamp >= startedAt && timestamp <= Date.now()) {
          selected = earlierOutput(selected, {
            elapsed: timestamp - startedAt,
            buffered: true,
            ordinal,
            delivery,
            order,
          });
        }
      };
      if (state.chunkSnapshot) {
        const chunk = state.chunkSnapshot;
        const timestamp = startedAt + chunk.elapsed;
        considerSnapshot(
          timestamp,
          snapshot?.timestamp === timestamp ? snapshotOrdinal : undefined,
          chunk.delivery,
          chunk.order,
        );
      }
      if (snapshot && (snapshot.kind !== "buffered" || selected)) {
        considerSnapshot(
          snapshot.timestamp,
          snapshotOrdinal,
          snapshot.kind !== "subsequent" || snapshot.timestamp === selected?.pendingSnapshotAtMs
            ? 0
            : undefined,
        );
      }
      for (const tool of request.toolSnapshots ?? []) {
        if (eligible(tool.contentIndex)) {
          considerSnapshot(tool.timestamp, tool.ordinal);
        }
      }
      const first = selected?.buffered ? undefined : selected?.elapsed;
      const upperBound = selected?.buffered ? selected.elapsed : undefined;
      const endedAt = state.producerStopAtMs ?? request.completionEndAt;
      return {
        ...(first !== undefined ? { timeToFirstTokenMs: first } : {}),
        ...(request.snapshot?.kind !== "buffered" && state.timeToFirstTextDeltaMs !== undefined
          ? { timeToFirstTextDeltaMs: state.timeToFirstTextDeltaMs }
          : {}),
        ...(first !== undefined && settled && endedAt !== undefined
          ? { generationDurationMs: Math.max(0, endedAt - startedAt - first) }
          : {}),
        ...(upperBound !== undefined ? { timeToFirstTokenUpperBoundMs: upperBound } : {}),
        ...(state.usage ? { usage: state.usage } : {}),
        ...(state.responseModel ? { responseModel: state.responseModel } : {}),
      };
    },
  };
}
