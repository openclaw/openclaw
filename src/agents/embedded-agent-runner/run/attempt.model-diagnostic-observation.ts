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
type ModelCallObservationState = {
  requestPayloadBytes?: number;
  providerAcceptanceKind?: ProviderAcceptance["kind"];
  responseStatus?: number;
  responseStreamBytes: number;
  lastProviderActivityAtMs?: number;
  lastStreamActivityAtMs?: number;
  terminalReason?: "stop" | "length" | "toolUse" | "error" | "aborted";
  timeToFirstByteMs?: number;
  bufferedResponse?: { observedAtMs?: number; outputObserved: boolean; toolIndex?: number };
  pendingSnapshotAtMs?: number;
  snapshotsAtFirstLive?: number;
  pendingOutputBoundMs?: number;
  retainedTools?: Map<number, string>;
  previews?: ModelToolPreviews;
  resultObserved?: boolean;
  terminalBoundMs?: number;
  pendingTools?: Array<{
    acceptance: { confirmed?: boolean };
    elapsed: number;
    buffered: boolean;
    snapshotsSeen?: number;
    contentIndex: number;
    implicit: boolean;
    id?: string;
    name?: string;
  }>;
  timeToFirstTokenMs?: number;
  timeToFirstTokenUpperBoundMs?: number;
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

function observeModelCallTerminalMessage(state: ModelCallObservationState, value: unknown): void {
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
    if (
      value.role === "assistant" &&
      (stopReason === "stop" || stopReason === "length" || stopReason === "toolUse")
    ) {
      state.terminalSucceeded = true;
      state.terminalReason = stopReason;
    }
    if (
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
): void {
  if (!isRecord(chunk)) {
    return;
  }
  let message: unknown;
  try {
    const type = chunk.type;
    if (
      elapsed < (state.timeToFirstTokenMs ?? state.timeToFirstTokenUpperBoundMs ?? Infinity) &&
      (type === "text_end" || (type === "thinking_end" && !isRedactedThinkingEvent(chunk))) &&
      typeof chunk.content === "string" &&
      chunk.content.trim().length > 0
    ) {
      state.timeToFirstTokenMs = undefined;
      state.timeToFirstTokenUpperBoundMs = elapsed;
    }
    message = type === "done" ? chunk.message : type === "error" ? chunk.error : undefined;
  } catch {
    return;
  }
  if (message !== undefined) {
    observeModelCallTerminalMessage(state, message);
    if (
      state.timeToFirstTokenMs === undefined &&
      state.timeToFirstTokenUpperBoundMs === undefined &&
      modelCallResultOutput(message)
    ) {
      state.terminalBoundMs = elapsed;
    }
    if (state.contentCapture?.outputMessages) {
      state.outputMessages = [cloneDiagnosticContentValue(message)];
    }
  }
}

function observeModelResponse(
  state: ModelCallObservationState,
  startedAt: number,
  value: unknown,
  kind: "chunk" | "result",
  captureByteStats: boolean,
  observeTiming = false,
): number {
  const now = Date.now();
  const timing = kind === "chunk" && isRecord(value) ? getAssistantEventTimes(value) : undefined;
  const elapsed = Math.max(0, (timing?.first ?? now) - startedAt);
  const toolIndex =
    kind === "chunk" &&
    isRecord(value) &&
    typeof value.contentIndex === "number" &&
    (value.type === "toolcall_start" ||
      value.type === "toolcall_delta" ||
      value.type === "toolcall_end")
      ? value.contentIndex
      : undefined;
  const snapshotAt =
    timing?.snapshotAt !== undefined && !timing.provisional && timing.snapshotAt <= timing.first
      ? timing.snapshotAt
      : undefined;
  const decision =
    observeTiming && toolIndex !== undefined && isRecord(value)
      ? typeof timing?.pendingOutput === "object"
        ? timing.pendingOutput
        : (state.previews ??= new ModelToolPreviews()).observe(
            value,
            toolIndex,
            timing?.toolPreview,
          )
      : undefined;
  const toolSnapshot = decision ? snapshotAt : undefined;
  if (kind === "chunk" && !state.terminalEventEmitted) {
    state.lastStreamActivityAtMs = Math.max(
      state.lastStreamActivityAtMs ?? startedAt,
      timing?.last ?? now,
    );
    if (
      toolIndex === undefined &&
      snapshotAt !== undefined &&
      snapshotAt < (state.bufferedResponse?.observedAtMs ?? Infinity) &&
      (state.timeToFirstTokenMs === undefined ||
        snapshotAt < startedAt + state.timeToFirstTokenMs ||
        state.pendingSnapshotAtMs === snapshotAt)
    ) {
      state.bufferedResponse = {
        observedAtMs: snapshotAt,
        outputObserved: true,
        toolIndex,
      };
    }
  }
  if (!state.terminalEventEmitted && (kind === "chunk" || state.terminalReason === undefined)) {
    state.lastProviderActivityAtMs = now;
  }
  state.timeToFirstByteMs ??= Math.max(0, now - startedAt);
  if (kind === "chunk") {
    if (state.previews && isRecord(value) && value.type === "start") {
      state.previews.reset();
    }
    if (toolIndex !== undefined && isRecord(value)) {
      const observed = state.timeToFirstTokenMs ?? state.timeToFirstTokenUpperBoundMs;
      const arrival = toolSnapshot === undefined ? elapsed : Math.max(0, toolSnapshot - startedAt);
      if (
        decision &&
        (observed === undefined || arrival < observed) &&
        ((value.type === "toolcall_delta" &&
          typeof value.delta === "string" &&
          value.delta.trim().length > 0) ||
          (value.type === "toolcall_start" && value.buffered === true) ||
          (value.type === "toolcall_end" && isNormalizedToolCall(value.toolCall)))
      ) {
        const tools = (state.pendingTools ??= []);
        const previous = tools.at(-1);
        const implicit = typeof timing?.pendingOutput !== "object";
        const captured = timing?.toolPreview;
        const partial =
          implicit || captured !== undefined || value.type === "toolcall_end"
            ? undefined
            : value.partial;
        const block: unknown =
          captured !== undefined
            ? captured
            : value.type === "toolcall_end"
              ? value.toolCall
              : isRecord(partial) && Array.isArray(partial.content)
                ? partial.content[toolIndex]
                : undefined;
        const identity = !implicit && isNormalizedToolCall(block) ? block : undefined;
        if (
          !previous ||
          previous.acceptance !== decision ||
          previous.contentIndex !== toolIndex ||
          previous.id !== identity?.id ||
          previous.name !== identity?.name ||
          arrival < previous.elapsed
        ) {
          tools.push({
            acceptance: decision,
            elapsed: arrival,
            buffered:
              toolSnapshot !== undefined ||
              value.type !== "toolcall_delta" ||
              value.buffered === true,
            snapshotsSeen: timing?.snapshotsSeen,
            contentIndex: toolIndex,
            implicit,
            id: identity?.id,
            name: identity?.name,
          });
        }
      }
    } else if (timing?.pendingOutput && isRecord(value)) {
      const text = value.type === "text_end" ? value.content : value.delta;
      if (
        state.timeToFirstTokenMs === undefined &&
        state.timeToFirstTokenUpperBoundMs === undefined &&
        typeof text === "string" &&
        text.trim()
      ) {
        state.pendingOutputBoundMs ??= elapsed;
      }
    } else {
      observeOutputMessageContent(state, value, elapsed);
    }
  } else {
    observeModelCallTerminalMessage(state, value);
    if (state.contentCapture?.outputMessages && state.outputMessages === undefined) {
      state.outputMessages = [cloneDiagnosticContentValue(value)];
    }
  }
  if (captureByteStats && (kind === "chunk" || state.responseStreamBytes === 0)) {
    const bytes = kind === "chunk" ? responseStreamChunkByteLength(value) : jsonLength(value, true);
    if (bytes !== undefined) {
      state.responseStreamBytes += bytes;
    }
  }
  return elapsed;
}

function modelCallResultOutput(
  result: unknown,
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
      result.stopReason === "toolUse" && result.content.some(isNormalizedToolCall);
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
    if (
      result.content.some(
        (item: unknown) => isRecord(item) && item.async === true && isNormalizedToolCall(item),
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
      const timing = isRecord(chunk) ? getAssistantEventTimes(chunk) : undefined;
      const elapsed = observeModelResponse(
        state,
        startedAt,
        chunk,
        "chunk",
        params.captureByteStats,
        observeTiming,
      );
      if (
        !output ||
        (isRecord(chunk) && chunk.type === "toolcall_delta") ||
        (timing?.pendingOutput && !timing.liveAppend) ||
        (isRecord(chunk) &&
          chunk.type === "thinking_delta" &&
          (isRedactedThinkingEvent(chunk) ||
            (typeof chunk.delta === "string" && !chunk.delta.trim()))) ||
        state.terminalEventEmitted ||
        (state.timeToFirstTokenMs !== undefined && state.timeToFirstTokenMs <= elapsed) ||
        (state.timeToFirstTokenUpperBoundMs !== undefined &&
          state.timeToFirstTokenUpperBoundMs <= elapsed)
      ) {
        return;
      }
      if (
        (state.bufferedResponse &&
          state.bufferedResponse.toolIndex === undefined &&
          (state.bufferedResponse.observedAtMs ?? startedAt) <= startedAt + elapsed) ||
        (timing?.pendingOutput !== "text" && isRecord(chunk) && chunk.buffered === true)
      ) {
        state.timeToFirstTokenMs = undefined;
        state.timeToFirstTokenUpperBoundMs = elapsed;
      } else {
        state.timeToFirstTokenUpperBoundMs = undefined;
        let live = timing?.liveAppend;
        while (live?.previous) {
          live = live.previous;
        }
        state.timeToFirstTokenMs = live ? Math.max(0, live.first - startedAt) : elapsed;
        state.snapshotsAtFirstLive = live?.snapshotsSeen ?? timing?.snapshotsSeen;
        if (
          timing?.provisional &&
          timing.snapshotsSeen === undefined &&
          timing.snapshotAt !== undefined &&
          timing.snapshotAt <= timing.first
        ) {
          state.pendingSnapshotAtMs = timing.snapshotAt;
        }
      }
    },
    observeFinalResult(eventBase: ModelCallEventBase, startedAt: number, result: unknown) {
      const elapsed = observeModelResponse(
        state,
        startedAt,
        result,
        "result",
        params.captureByteStats,
      );
      const output = modelCallResultOutput(result);
      state.resultObserved = true;
      if (output && state.timeToFirstTokenMs === undefined) {
        state.timeToFirstTokenUpperBoundMs ??= state.terminalBoundMs ?? elapsed;
      }
      state.terminalBoundMs = undefined;
      if (!state.semanticProgressEmitted && output === "semantic") {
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
      let { timeToFirstTokenMs, timeToFirstTokenUpperBoundMs, snapshotsAtFirstLive } = state;
      timeToFirstTokenUpperBoundMs ??= state.terminalBoundMs;
      let interruptedOutput = settled ? undefined : state.pendingOutputBoundMs;
      const eligible = (index: number | undefined) => {
        if (index === undefined) {
          return true;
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
      let selectedToolAt: number | undefined;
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
        const confirmed = candidate.acceptance.confirmed;
        if (
          candidate.elapsed > (timeToFirstTokenMs ?? timeToFirstTokenUpperBoundMs ?? Infinity) ||
          confirmed === false ||
          (settled && !confirmed)
        ) {
          continue;
        }
        if (!settled || (candidate.implicit && !state.resultObserved)) {
          interruptedOutput = Math.min(interruptedOutput ?? candidate.elapsed, candidate.elapsed);
        } else if (selectedToolAt === undefined || candidate.elapsed < selectedToolAt) {
          selectedToolAt = candidate.elapsed;
          snapshotsAtFirstLive = candidate.snapshotsSeen;
          timeToFirstTokenMs = candidate.buffered ? undefined : candidate.elapsed;
          timeToFirstTokenUpperBoundMs = candidate.buffered ? candidate.elapsed : undefined;
        }
      }
      const snapshot =
        settled && request.retainedTextEndAt !== undefined
          ? { kind: "subsequent", timestamp: request.retainedTextEndAt, projected: true }
          : settled || !request.snapshot?.projected
            ? request.snapshot
            : undefined;
      const snapshotBeforeLive =
        request.snapshotOrdinal !== undefined && snapshotsAtFirstLive !== undefined
          ? request.snapshotOrdinal <= snapshotsAtFirstLive
          : snapshot?.kind !== "subsequent" ||
            timeToFirstTokenMs === undefined ||
            ((snapshot.projected || request.snapshotOrdinal !== undefined) &&
              snapshot.timestamp < startedAt + timeToFirstTokenMs) ||
            snapshot.timestamp === state.pendingSnapshotAtMs;
      let buffered =
        (eligible(state.bufferedResponse?.toolIndex) &&
        (timeToFirstTokenMs === undefined ||
          (state.bufferedResponse?.observedAtMs ?? startedAt) <= startedAt + timeToFirstTokenMs)
          ? state.bufferedResponse
          : undefined) ??
        (snapshot && snapshotBeforeLive
          ? { observedAtMs: snapshot.timestamp, outputObserved: snapshot.kind !== "buffered" }
          : undefined);
      for (const tool of request.toolSnapshots ?? []) {
        if (
          eligible(tool.contentIndex) &&
          (timeToFirstTokenMs === undefined ||
            (snapshotsAtFirstLive !== undefined
              ? tool.ordinal <= snapshotsAtFirstLive
              : tool.timestamp < startedAt + timeToFirstTokenMs)) &&
          (buffered?.observedAtMs === undefined || tool.timestamp < buffered.observedAtMs)
        ) {
          buffered = { observedAtMs: tool.timestamp, outputObserved: true };
        }
      }
      const first = buffered || interruptedOutput !== undefined ? undefined : timeToFirstTokenMs;
      const observedBound =
        timeToFirstTokenUpperBoundMs ??
        (buffered || interruptedOutput !== undefined ? timeToFirstTokenMs : undefined);
      const deliveryBound =
        interruptedOutput === undefined
          ? observedBound
          : Math.min(interruptedOutput, observedBound ?? interruptedOutput);
      const observedAt = buffered?.observedAtMs;
      let upperBound = deliveryBound;
      if (observedAt !== undefined && observedAt >= startedAt && observedAt <= Date.now()) {
        const elapsed = observedAt - startedAt;
        if (deliveryBound !== undefined) {
          upperBound = Math.min(deliveryBound, elapsed);
        } else if (buffered?.outputObserved) {
          upperBound = elapsed;
        }
      }
      return {
        ...(first !== undefined ? { timeToFirstTokenMs: first } : {}),
        ...(first !== undefined && settled
          ? {
              generationDurationMs: Math.max(
                0,
                (state.lastStreamActivityAtMs ?? startedAt) - startedAt - first,
              ),
            }
          : {}),
        ...(upperBound !== undefined ? { timeToFirstTokenUpperBoundMs: upperBound } : {}),
        ...(state.usage ? { usage: state.usage } : {}),
        ...(state.responseModel ? { responseModel: state.responseModel } : {}),
      };
    },
  };
}
