import { appendAssistantThinking } from "@openclaw/llm-core/event-stream";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeStringifiedOptionalString,
  readStringValue,
} from "@openclaw/normalization-core/string-coerce";
import type { ResponseOutputItem } from "openai/resources/responses/responses.js";
import { observesOutputTiming } from "../provider-options.js";
import { CodexApiError } from "../providers/openai-chatgpt-responses-events.js";
import {
  extendResponsesMessageText,
  isRefusalMessageItem,
  isRefusalPart,
  renderResponsesMessageText,
  responsesTextSignature,
} from "../providers/openai-responses-message-text.js";
import {
  AZURE_RESPONSES_TEXT_CONTENT_PART_TYPE,
  OPENAI_RESPONSES_OUTPUT_TEXT_CONTENT_PART_TYPE,
  isAzureResponsesTextDeltaEvent,
  isResponsesTextContentPartType,
  resolveResponsesMessageSnapshotCollapse,
  type ResponsesTextContentPartType,
} from "../providers/openai-responses-stream-compat.js";
import {
  createResponsesToolCallTracker,
  readResponsesToolCallItemIdentity,
  type ResponsesToolCallState,
} from "../providers/openai-responses-tool-call-tracker.js";
import type { Api, AssistantMessage, Model, TextContent, ToolCall } from "../types.js";
import { appendAssistantMessageDiagnostic } from "../utils/diagnostics.js";
import {
  createToolArgumentPreviewSchedule,
  parseStreamingJson,
  type ToolArgumentPreviewSchedule,
} from "../utils/json-parse.js";
import { notifyLlmRequestActivity } from "../utils/llm-request-activity.js";
import { withFirstStreamEventTimeout } from "../utils/stream-first-event-timeout.js";
import { parseJsonObjectPreservingUnsafeIntegers } from "./json-unsafe-integers.js";
import {
  OPENAI_RESPONSES_REASONING_REPLAY_BLOCK_META_KEY,
  OpenAIResponsesWebSocketPostDispatchError,
  OpenAIResponsesWebSocketServerError,
  isResponsesTerminalEventType,
} from "./openai-responses-contracts.js";
import { normalizeResponsesFailedEvent, ResponsesStreamFailure } from "./openai-responses-debug.js";
import { encodeTextSignatureV1 } from "./openai-responses-replay-internal.js";
import { normalizeOpenAIResponsesReasoningReplayItem } from "./openai-responses-replay.js";
import { adaptResponsesStreamEvent } from "./openai-responses-stream-observer-internal.js";
import {
  appendResponsesPendingTextDelta,
  createResponsesOutputTracker,
  createResponsesOutputSlotTracker,
  readResponsesOutputIndex,
  retainsResponsesToolArguments,
  RESPONSES_BOOKKEEPING_TIMEOUT_MS,
  type ResponsesStreamOutputSlot,
} from "./openai-responses-stream-slots-internal.js";
import {
  createResponsesTerminalController,
  resolveCompletedResponsesToolCall,
  resolveResponsesToolCallId,
  type ResponsesEventSink,
  type TextBlockReference,
} from "./openai-responses-stream-terminal-internal.js";
import type {
  CompletedResponse,
  OpenAIResponsesStreamEvent,
  ResponsesStreamOptions,
  ResponsesStreamOutputMessage,
} from "./openai-responses-stream-types-internal.js";
import { readStreamErrorPayload } from "./openai-transport-shared.js";
import { iterateModelStream, transportAbortError } from "./transport-stream-shared.js";

export type { OpenAIResponsesStreamEvent } from "./openai-responses-stream-types-internal.js";

function isMessagePart(
  part: unknown,
): part is Record<string, unknown> & { type: ResponsesTextContentPartType | "refusal" } {
  return (
    isRecord(part) &&
    (part.type === OPENAI_RESPONSES_OUTPUT_TEXT_CONTENT_PART_TYPE ||
      part.type === AZURE_RESPONSES_TEXT_CONTENT_PART_TYPE ||
      part.type === "refusal")
  );
}

function snapshotText(part: unknown): string | undefined {
  if (!isMessagePart(part)) {
    return undefined;
  }
  const text = part.type === "refusal" ? part.refusal : part.text;
  return typeof text === "string" ? text : undefined;
}

function seededReasoning(part: unknown): string | undefined {
  return isRecord(part) && typeof part.text === "string" && part.text.trim()
    ? part.text
    : undefined;
}

function reasoningSnapshot(event: OpenAIResponsesStreamEvent): string | undefined {
  switch (event.type) {
    case "response.content_part.added":
    case "response.content_part.done":
      return event.part?.type === "reasoning_text" ? seededReasoning(event.part) : undefined;
    case "response.reasoning_summary_part.added":
    case "response.reasoning_summary_part.done":
      return seededReasoning(event.part);
    case "response.reasoning_summary_text.done":
    case "response.reasoning_text.done":
      return seededReasoning(event);
    default:
      return undefined;
  }
}

export async function processResponsesStream<TApi extends Api>(
  openaiStream: AsyncIterable<unknown>,
  output: AssistantMessage,
  sink: ResponsesEventSink,
  model: Model<TApi>,
  input?: ResponsesStreamOptions,
) {
  const observeTiming = observesOutputTiming(input?.requestObservation);
  const options =
    input?.requestObservation && !observeTiming
      ? { ...input, requestObservation: undefined, projectSnapshotText: undefined }
      : input;
  type CompletedToolCall = Extract<ResponseOutputItem, { type: "function_call" }>;
  type StreamingToolCallBlock = ToolCall & { partialJson: string };
  type ArgumentTiming = { live: string; decision: { confirmed?: boolean } };
  type StreamingToolCallState = ResponsesToolCallState & {
    block: StreamingToolCallBlock;
    timingSource?: CompletedToolCall;
    argumentTiming?: ArgumentTiming;
    revisedArguments?: ArgumentTiming[];
    bufferedTiming?: { confirmed?: boolean };
    readonly providerName: string;
    contentIndex: number;
    previewSchedule: ToolArgumentPreviewSchedule;
  };
  type ResponsesOutputSlot = ResponsesStreamOutputSlot<
    ResponsesStreamOutputMessage,
    StreamingToolCallState
  >;
  type ThinkingOutputSlot = Extract<ResponsesOutputSlot, { type: "thinking" }>;
  type TextOutputSlot = Extract<ResponsesOutputSlot, { type: "text" }>;
  const streamingToolCalls = createResponsesToolCallTracker<StreamingToolCallState>();
  const settleArguments = (
    tool: StreamingToolCallState,
    accepted?: Pick<ToolCall, "arguments" | "argumentsSignature">,
  ) => {
    if (tool.argumentTiming || tool.revisedArguments) {
      const raw =
        accepted && (accepted.argumentsSignature?.raw ?? JSON.stringify(accepted.arguments));
      const settle = ({ live, decision }: ArgumentTiming) => {
        decision.confirmed =
          raw !== undefined && retainsResponsesToolArguments(live, raw, accepted?.arguments);
      };
      tool.revisedArguments?.forEach(settle);
      if (tool.argumentTiming) {
        settle(tool.argumentTiming);
      }
    }
    if (tool.bufferedTiming) {
      tool.bufferedTiming.confirmed = false;
    }
  };
  const settleToolTiming = () => {
    if (!options?.requestObservation) {
      return;
    }
    options.requestObservation.requireToolAdmission = true;
    if (streamingToolCalls.hasActive()) {
      for (const tool of streamingToolCalls.values()) {
        settleArguments(tool);
      }
    }
  };
  const outputSlots = createResponsesOutputSlotTracker<ResponsesOutputSlot>();
  const outputs = createResponsesOutputTracker(output, options);
  const stream = outputs.trackStream(sink);
  let terminalResult: { response: CompletedResponse | undefined; terminalAt: number } | undefined;
  let rejectedToolCall: { error: unknown } | undefined;
  let refused = false;
  let lastTextBlock: TextBlockReference | null = null;
  const blocks = output.content;
  const createTextBlock = (item: ResponsesStreamOutputMessage, text: string): TextContent => ({
    type: "text",
    text,
    ...(item.phase ? { textSignature: encodeTextSignatureV1(item.id, item.phase) } : {}),
  });
  const createOutputSlot = (
    event: object,
    item: ResponseOutputItem | ResponsesStreamOutputMessage,
  ): ResponsesOutputSlot | undefined => {
    let slot: ThinkingOutputSlot | TextOutputSlot;
    if (item.type === "reasoning") {
      slot = {
        type: "thinking",
        item,
        block: { type: "thinking", thinking: "" },
        contentIndex: blocks.length,
        outputIndex: readResponsesOutputIndex(event),
      };
      terminal.recordPendingReasoning(slot.contentIndex);
    } else if (item.type === "message") {
      const collapseCandidate = lastTextBlock;
      const block = collapseCandidate ? null : createTextBlock(item, "");
      slot = {
        type: "text",
        item,
        block,
        contentIndex: block ? blocks.length : undefined,
        outputIndex: readResponsesOutputIndex(event),
        pendingText: collapseCandidate ? "" : null,
        collapseCandidate,
      };
    } else {
      return undefined;
    }
    if (slot.block) {
      blocks.push(slot.block);
      outputs.set(slot.item, slot.contentIndex ?? blocks.length - 1, slot.outputIndex);
    }
    outputSlots.register(event, slot);
    if (slot.contentIndex !== undefined) {
      stream.push({
        type: slot.type === "thinking" ? "thinking_start" : "text_start",
        contentIndex: slot.contentIndex,
        partial: output,
      });
    }
    return slot;
  };
  const materializeDeferredTextSlot = (slot: TextOutputSlot, buffered = true): void => {
    if (slot.block || slot.pendingText === null) {
      return;
    }
    const text = slot.pendingText;
    slot.block = createTextBlock(slot.item, text);
    blocks.push(slot.block);
    slot.contentIndex = blocks.length - 1;
    outputs.set(slot.item, slot.contentIndex, slot.outputIndex);
    stream.push({ type: "text_start", contentIndex: slot.contentIndex, partial: output });
    if (text) {
      if (buffered && options?.projectSnapshotText) {
        outputs.observeTextSnapshot(slot.item, slot.item.content ?? []);
      }
      stream.push(
        {
          type: "text_delta",
          contentIndex: slot.contentIndex,
          delta: text,
          ...(buffered ? { buffered: true } : {}),
        },
        slot.item,
      );
    }
    if (lastTextBlock === slot.collapseCandidate) {
      lastTextBlock = null;
    }
    slot.pendingText = null;
    slot.collapseCandidate = null;
  };
  const materializeDeferredTextSlots = (except?: ResponsesOutputSlot): void => {
    for (const slot of outputSlots.values()) {
      if (slot !== except && slot.type === "text") {
        materializeDeferredTextSlot(slot);
      }
    }
  };
  const projectTextDelta = (slot: TextOutputSlot, delta: string): void => {
    if (slot.pendingText !== null) {
      appendResponsesPendingTextDelta(slot, delta, materializeDeferredTextSlot);
    } else if (slot.block && slot.contentIndex !== undefined) {
      slot.block.text += delta;
      stream.push(
        {
          type: "text_delta",
          contentIndex: slot.contentIndex,
          delta,
        },
        slot.item,
      );
    }
  };
  const terminal = createResponsesTerminalController({
    output,
    stream,
    model,
    options,
    outputs,
    pendingTextItem: (outputIndex) =>
      outputSlots.resolve({ output_index: outputIndex }, "text")?.item,
    toolCalls: streamingToolCalls,
    getLastTextBlock: () => lastTextBlock,
    setLastTextBlock: (block) => {
      lastTextBlock = block;
    },
  });

  const finalizeToolCall = (
    item: CompletedToolCall,
    outputIndex: number | undefined,
    streamingToolCall: StreamingToolCallState | undefined,
    validated: Pick<ToolCall, "name" | "arguments" | "argumentsSignature">,
  ): void => {
    const identity = {
      type: item.type,
      id: item.id || streamingToolCall?.itemId,
      call_id: item.call_id || streamingToolCall?.callId,
    };
    const finalOutputIndex = outputIndex ?? streamingToolCall?.outputIndex;
    if (finalOutputIndex === undefined && !identity.id && !identity.call_id) {
      if (!streamingToolCall) {
        settleToolTiming();
        throw new Error("Responses stream completed tool call without an output identity");
      }
      return;
    }
    if (streamingToolCall) {
      settleArguments(streamingToolCall, validated);
      if (streamingToolCall.timingSource) {
        outputs.completeSnapshot(
          streamingToolCall.timingSource,
          identity,
          validated,
          streamingToolCall.contentIndex,
        );
      }
      streamingToolCalls.forget(streamingToolCall);
      for (const slot of outputSlots.values()) {
        if (slot.type === "toolCall" && slot.toolCall === streamingToolCall) {
          outputSlots.forget(slot);
        }
      }
    }
    terminal.emitToolCallCompletion(identity, finalOutputIndex, streamingToolCall, {
      ...validated,
      ...(options?.asyncToolExecution && isRecord(item) && item.async === true
        ? { async: true as const }
        : {}),
    });
  };
  const prepareTerminalToolCalls = (items: ResponseOutputItem[]) => {
    const prepared = new Map<number, () => void>();
    const recovered: StreamingToolCallState[] = [];
    const callIds = new Set<string>();
    const allowUnmatchedIdentity =
      items.filter(
        (item, index) => item.type === "function_call" && !outputs.get(item, index)?.completed,
      ).length === 1;
    for (const [outputIndex, item] of items.entries()) {
      const tracked = outputs.get(item, outputIndex);
      if (item.type !== "function_call") {
        continue;
      }
      if (item.call_id && callIds.has(item.call_id)) {
        throw new Error("Responses stream repeated a terminal tool-call identity");
      }
      if (item.call_id) {
        callIds.add(item.call_id);
      }
      if (tracked?.completed) {
        continue;
      }
      const state = streamingToolCalls.resolve(
        { output_index: outputIndex },
        readResponsesToolCallItemIdentity(item),
        allowUnmatchedIdentity,
      );
      if (tracked && !state) {
        throw new Error("Responses stream completed with unresolved tool calls");
      }
      const validated = resolveCompletedResponsesToolCall(item, { name: state?.providerName });
      if (state) {
        recovered.push(state);
      }
      prepared.set(outputIndex, () => finalizeToolCall(item, outputIndex, state, validated));
    }
    if (!streamingToolCalls.hasExactlyActive(recovered)) {
      throw new Error("Responses stream completed with unresolved tool calls");
    }
    return (outputIndex: number) => {
      const complete = prepared.get(outputIndex);
      if (!complete) {
        throw new Error("Responses stream completed with unresolved tool calls");
      }
      complete();
    };
  };

  const guardedStream = iterateModelStream(
    withFirstStreamEventTimeout(openaiStream, {
      provider: model.provider,
      api: model.api,
      model: model.id,
      timeoutMs: options?.firstEventTimeoutMs ?? 0,
      stage: "responses",
      abort: options?.abortFirstEventStream,
      onTimeout: options?.onFirstEventTimeout,
      hint: "The provider may be stalled while parsing the tool payload; retry with a smaller tool surface or enable OPENCLAW_DEBUG_MODEL_PAYLOAD=tools to inspect exposed tools.",
    }),
    options?.signal,
  );
  try {
    for await (const rawEvent of guardedStream) {
      const event = adaptResponsesStreamEvent(rawEvent);
      notifyLlmRequestActivity(
        options?.signal,
        outputs.observeEvent(event, outputSlots),
        RESPONSES_BOOKKEEPING_TIMEOUT_MS,
      );
      refused ||=
        event.type === "response.refusal.delta" ||
        event.type === "response.refusal.done" ||
        ((event.type === "response.content_part.added" ||
          event.type === "response.content_part.done") &&
          isRefusalPart(event.part)) ||
        ((event.type === "response.output_item.added" ||
          event.type === "response.output_item.done") &&
          isRefusalMessageItem(event.item));
      if (
        event.type === "response.output_item.done" &&
        event.item.type === "function_call" &&
        event.item.status &&
        event.item.status !== "completed" &&
        !rejectedToolCall
      ) {
        try {
          resolveCompletedResponsesToolCall(event.item);
        } catch (error) {
          terminal.recordIncompleteToolCall(event, event.item);
          settleToolTiming();
          rejectedToolCall = { error };
        }
      }
      if (rejectedToolCall && !isResponsesTerminalEventType(event.type) && event.type !== "error") {
        continue;
      }
      const itemId =
        "item_id" in event && typeof event.item_id === "string" ? event.item_id : undefined;
      const reasoning = observeTiming ? reasoningSnapshot(event) : undefined;
      if (reasoning) {
        const slot = outputSlots.resolve(event, "thinking");
        if (slot) {
          outputs.observeSnapshot(slot.item, { text: reasoning, index: 0, refusal: false, itemId });
        }
      } else if (
        observeTiming &&
        (event.type === "response.content_part.done" ||
          event.type === "response.output_text.done" ||
          event.type === "response.refusal.done")
      ) {
        const slot = outputSlots.resolve(event, "text");
        if (slot) {
          const text =
            event.type === "response.content_part.done"
              ? snapshotText(event.part)
              : event.type === "response.refusal.done"
                ? event.refusal
                : event.text;
          if (typeof text !== "string") {
            continue;
          }
          outputs.observeTextSnapshot(slot.item, slot.item.content ?? [], {
            itemId,
            revision: true,
            index:
              event.content_index ??
              outputs.lastTextIndex(slot.item, slot.item.content?.length ?? 0),
            text,
            refusal:
              event.type === "response.refusal.done" ||
              (event.type === "response.content_part.done" && isRefusalPart(event.part)),
          });
        }
      }
      if (event.type === "response.created") {
        output.responseId = event.response.id;
      } else if (event.type === "response.output_item.added") {
        materializeDeferredTextSlots();
        const item = event.item;
        if (observeTiming && item.type === "message" && Array.isArray(item.content)) {
          if (item.content.length) {
            outputs.observeTextSnapshot(item, item.content);
          }
        } else if (observeTiming && item.type === "reasoning") {
          for (const parts of [item.summary, item.content]) {
            if (Array.isArray(parts)) {
              for (const part of parts) {
                const seed = seededReasoning(part);
                if (seed) {
                  outputs.observeSnapshot(item, { text: seed, index: 0, refusal: false });
                }
              }
            }
          }
        }
        if (item.type !== "message") {
          lastTextBlock = null;
        }
        if (item.type === "reasoning" || item.type === "message") {
          createOutputSlot(event, item);
        } else if (item.type === "function_call") {
          const toolCallBlock: StreamingToolCallBlock = {
            type: "toolCall",
            id: resolveResponsesToolCallId(item),
            name: typeof item.name === "string" ? item.name.trim() : "",
            arguments: {},
            partialJson: item.arguments || "",
          };
          const contentIndex = output.content.length;
          const toolCallState: StreamingToolCallState = {
            block: toolCallBlock,
            timingSource: options?.requestObservation ? item : undefined,
            providerName: toolCallBlock.name,
            contentIndex,
            argumentStreamReliable: true,
            argumentsStreamed: false,
            previewSchedule: createToolArgumentPreviewSchedule(),
            ...readResponsesToolCallItemIdentity(item),
          };
          streamingToolCalls.register(event, toolCallState);
          outputs.observeToolArguments(toolCallState.timingSource, item.arguments);
          if (readResponsesOutputIndex(event) !== undefined) {
            outputSlots.register(event, { type: "toolCall", toolCall: toolCallState });
          }
          output.content.push(toolCallBlock);
          outputs.set(item, contentIndex, readResponsesOutputIndex(event));
          stream.push({ type: "toolcall_start", contentIndex, partial: output });
        }
      } else if (event.type === "response.reasoning_summary_part.added") {
        const slot = outputSlots.resolve(event, "thinking");
        if (!slot) {
          continue;
        }
        slot.item.summary = slot.item.summary || [];
        slot.item.summary.push(event.part);
      } else if (
        event.type === "response.reasoning_summary_text.delta" ||
        event.type === "response.reasoning_summary_part.done" ||
        event.type === "response.reasoning_text.delta"
      ) {
        const slot = outputSlots.resolve(event, "thinking");
        if (!slot) {
          continue;
        }
        const delta = event.type === "response.reasoning_summary_part.done" ? "\n\n" : event.delta;
        if (event.type !== "response.reasoning_text.delta") {
          slot.item.summary = slot.item.summary || [];
          const lastPart = slot.item.summary[slot.item.summary.length - 1];
          if (!lastPart) {
            continue;
          }
          lastPart.text += delta;
        }
        appendAssistantThinking(slot.block, delta);
        stream.push({
          type: "thinking_delta",
          contentIndex: slot.contentIndex,
          delta,
          partial: output,
        });
      } else if (event.type === "response.content_part.added") {
        const slot = outputSlots.resolve(event, "text");
        if (!slot) {
          continue;
        }
        slot.item.content = slot.item.content || [];
        if (isMessagePart(event.part)) {
          if (observeTiming) {
            outputs.observeTextSnapshot(slot.item, slot.item.content, {
              itemId,
              index: event.content_index ?? slot.item.content.length,
              text: snapshotText(event.part) ?? "",
              refusal: isRefusalPart(event.part),
            });
          }
          slot.item.content.push(event.part);
        }
      } else if (event.type === "response.output_text.annotation.added") {
        const slot = outputSlots.resolve(event, "text");
        const part = slot?.item.content?.[event.content_index];
        if (part?.type === "output_text" && event.annotation !== null) {
          part.annotations ??= [];
          part.annotations.push(event.annotation);
        }
      } else if (
        event.type === "response.output_text.delta" ||
        isAzureResponsesTextDeltaEvent(event) ||
        event.type === "response.refusal.delta"
      ) {
        const slot = outputSlots.resolve(event, "text");
        if (!slot) {
          continue;
        }
        slot.item.content ||= [];
        const count = slot.item.content.length;
        let lastPart = slot.item.content[count - 1];
        if (event.type === "response.refusal.delta") {
          if (lastPart?.type !== "refusal") {
            lastPart = { type: "refusal", refusal: "" };
            slot.item.content.push(lastPart);
          }
          lastPart.refusal += event.delta;
        } else {
          const azure = isAzureResponsesTextDeltaEvent(event);
          if (
            !isResponsesTextContentPartType(lastPart?.type) ||
            (azure && lastPart.type !== "text")
          ) {
            lastPart = azure
              ? { type: "text", text: "" }
              : { type: "output_text", text: "", annotations: [] };
            slot.item.content.push(lastPart);
          }
          lastPart.text += event.delta;
        }
        if (observeTiming) {
          outputs.observeTextDelta(
            slot.item,
            slot.item.content.length,
            slot.item.content.length !== count,
            event,
          );
        }
        projectTextDelta(slot, event.delta);
      } else if (
        event.type === "response.function_call_arguments.delta" ||
        event.type === "response.function_call_arguments.done"
      ) {
        const toolCall = streamingToolCalls.resolve(event);
        if (!toolCall) {
          if (streamingToolCalls.hasActive()) {
            streamingToolCalls.markArgumentsUnreliable();
          }
          continue;
        }
        let delta: string | undefined;
        if (event.type === "response.function_call_arguments.delta") {
          toolCall.block.partialJson += event.delta;
          toolCall.argumentsStreamed = true;
          if (toolCall.previewSchedule(toolCall.block.partialJson.length)) {
            toolCall.block.arguments = parseStreamingJson(toolCall.block.partialJson);
          }
          delta = event.delta;
        } else {
          const previousPartialJson = toolCall.block.partialJson;
          const doneArguments = typeof event.arguments === "string" ? event.arguments : undefined;

          if (
            doneArguments !== undefined &&
            (doneArguments.length > 0 || previousPartialJson === "")
          ) {
            toolCall.block.partialJson = doneArguments;
            if (toolCall.argumentTiming && doneArguments !== previousPartialJson) {
              (toolCall.revisedArguments ??= []).push(toolCall.argumentTiming);
              toolCall.argumentTiming = undefined;
            }
            outputs.observeToolArguments(toolCall.timingSource, doneArguments);
            toolCall.block.arguments = parseStreamingJson(toolCall.block.partialJson);
            toolCall.argumentStreamReliable = true;
            toolCall.argumentsStreamed = true;
          }

          if (doneArguments?.startsWith(previousPartialJson)) {
            delta = doneArguments.slice(previousPartialJson.length) || undefined;
          }
        }
        if (delta !== undefined) {
          const buffered = event.type === "response.function_call_arguments.done";
          let decision: ArgumentTiming["decision"] | undefined;
          if (observeTiming && delta) {
            if (buffered || !delta.trim()) {
              decision = toolCall.bufferedTiming ??= {};
            } else {
              if (toolCall.argumentTiming) {
                toolCall.argumentTiming.live = toolCall.block.partialJson;
              } else {
                toolCall.argumentTiming = { live: toolCall.block.partialJson, decision: {} };
              }
              decision = toolCall.argumentTiming.decision;
            }
          }
          stream.push(
            {
              type: "toolcall_delta",
              contentIndex: toolCall.contentIndex,
              delta,
              ...(buffered ? { buffered: true } : {}),
              partial: output,
            },
            undefined,
            decision,
          );
        }
      } else if (event.type === "response.output_item.done") {
        const item = event.item;
        if (item.type !== "message") {
          lastTextBlock = null;
        }

        const existingOutputSlot = outputSlots.resolveOutputItem(event, item);
        materializeDeferredTextSlots(existingOutputSlot);
        const outputSlot = existingOutputSlot ?? createOutputSlot(event, item);
        if (item.type === "reasoning" && outputSlot?.type === "thinking") {
          const summaryText = item.summary?.map((s) => s.text).join("\n\n") || "";
          const contentText = item.content?.map((c) => c.text).join("\n\n") || "";
          outputSlot.block.thinking = summaryText || contentText || outputSlot.block.thinking;
          if (observeTiming) {
            outputs.completeSnapshot(outputSlot.item, item, outputSlot.block.thinking);
          }
          outputSlot.block.thinkingSignature = JSON.stringify(
            normalizeOpenAIResponsesReasoningReplayItem(item, model.api),
          );
          outputs.set(
            item,
            outputSlot.contentIndex,
            readResponsesOutputIndex(event) ?? outputSlot.outputIndex,
            true,
          );
          if (item.encrypted_content && options?.reasoningReplayMetadata) {
            outputSlot.block[OPENAI_RESPONSES_REASONING_REPLAY_BLOCK_META_KEY] =
              options.reasoningReplayMetadata;
          }
          stream.push({
            type: "thinking_end",
            contentIndex: outputSlot.contentIndex,
            content: outputSlot.block.thinking,
            partial: output,
          });
          outputSlots.forget(outputSlot);
        } else if (
          item.type === "message" &&
          outputSlot?.type === "text" &&
          (outputSlot.block || outputSlot.pendingText !== null)
        ) {
          const streamedText = outputSlot.pendingText ?? outputSlot.block?.text ?? "";
          const content = item.content ??
            outputSlot.item.content ?? [{ type: "text", text: streamedText }];
          const rendered = renderResponsesMessageText(content);
          const phase = item.phase ?? undefined;
          const collapse =
            outputSlot.pendingText !== null
              ? resolveResponsesMessageSnapshotCollapse({
                  prior: outputSlot.collapseCandidate && {
                    text: outputSlot.collapseCandidate.rendered.prose,
                    phase: outputSlot.collapseCandidate.phase,
                  },
                  nextText: rendered.prose,
                  nextPhase: phase,
                })
              : ({ kind: "keep" } as const);
          outputSlot.pendingText = null;
          if (collapse.kind === "extend" && outputSlot.collapseCandidate) {
            const extended = extendResponsesMessageText(
              rendered,
              outputSlot.collapseCandidate.rendered,
            );
            outputs.completeSnapshot(
              outputSlot.item,
              item,
              content,
              outputSlot.collapseCandidate.index,
            );
            outputSlot.collapseCandidate.rendered = extended;
            outputSlot.collapseCandidate.block.text = extended.text;
            outputSlot.collapseCandidate.block.textSignature = responsesTextSignature(
              item.id,
              phase,
              extended,
            );
            stream.push({
              type: "text_end",
              contentIndex: outputSlot.collapseCandidate.index,
              content: extended.text,
              partial: output,
            });
            lastTextBlock = outputSlot.collapseCandidate;
            terminal.recordCompletedText(outputSlot.collapseCandidate.index, extended);
            outputs.set(
              item,
              outputSlot.collapseCandidate.index,
              readResponsesOutputIndex(event) ?? outputSlot.outputIndex,
              true,
              rendered.prose,
            );
          } else {
            if (!outputSlot.block) {
              outputSlot.block = createTextBlock(item, "");
              blocks.push(outputSlot.block);
              outputSlot.contentIndex = blocks.length - 1;
              stream.push({
                type: "text_start",
                contentIndex: outputSlot.contentIndex,
                partial: output,
              });
            }
            outputSlot.block.text = rendered.text;
            outputSlot.block.textSignature = responsesTextSignature(item.id, phase, rendered);
            const contentIndex = outputSlot.contentIndex;
            if (contentIndex === undefined) {
              throw new Error("Responses stream finalized text without a content index");
            }
            outputs.completeSnapshot(outputSlot.item, item, content, contentIndex);
            lastTextBlock = { block: outputSlot.block, index: contentIndex, phase, rendered };
            terminal.recordCompletedText(contentIndex, rendered);
            outputs.set(
              item,
              contentIndex,
              readResponsesOutputIndex(event) ?? outputSlot.outputIndex,
              true,
              rendered.prose,
            );
            stream.push({
              type: "text_end",
              contentIndex,
              content: outputSlot.block.text,
              partial: output,
            });
          }
          outputSlots.forget(outputSlot);
        } else if (item.type === "function_call") {
          if (outputs.get(item, readResponsesOutputIndex(event))?.completed) {
            continue;
          }
          const streamingToolCall = streamingToolCalls.resolve(
            event,
            readResponsesToolCallItemIdentity(item),
          );
          if (!streamingToolCall && streamingToolCalls.hasActive()) {
            continue;
          }
          const completedArguments =
            typeof item.arguments === "string" ? item.arguments : undefined;
          if (
            streamingToolCall &&
            !streamingToolCall.argumentStreamReliable &&
            !completedArguments
          ) {
            continue;
          }
          const streamedArguments = streamingToolCall?.block.partialJson || "";
          const parsedStreamedArguments =
            streamingToolCall?.argumentStreamReliable &&
            streamingToolCall?.argumentsStreamed &&
            streamedArguments.length > 0 &&
            completedArguments !== undefined &&
            streamedArguments !== completedArguments
              ? parseJsonObjectPreservingUnsafeIntegers(streamedArguments)
              : null;
          let validated: Pick<ToolCall, "name" | "arguments" | "argumentsSignature">;
          try {
            validated = resolveCompletedResponsesToolCall(item, {
              name: streamingToolCall?.providerName,
              arguments: parsedStreamedArguments ?? (completedArguments || streamedArguments),
              rawArguments: parsedStreamedArguments ? streamedArguments : undefined,
            });
          } catch (error) {
            settleToolTiming();
            rejectedToolCall = { error };
            continue;
          }

          finalizeToolCall(item, readResponsesOutputIndex(event), streamingToolCall, validated);
        }
      } else if (event.type === "response.completed" || event.type === "response.incomplete") {
        const terminalAt = Date.now();
        settleToolTiming();
        if (refused || (event.response.output ?? []).some(isRefusalMessageItem)) {
          appendAssistantMessageDiagnostic(output, {
            type: "provider_refusal",
            timestamp: Date.now(),
            details: { provider: model.provider, category: "refusal" },
          });
        }
        terminal.finalizeResponse(event.response, event.type, rejectedToolCall);
        if (event.type === "response.completed" || output.stopReason === "length") {
          const items = event.response.output ?? [];
          const completeToolCall =
            event.type === "response.completed" ? prepareTerminalToolCalls(items) : undefined;
          terminal.recoverTerminalOutput(items, completeToolCall);
        }
        terminalResult = {
          response: event.type === "response.completed" ? event.response : undefined,
          terminalAt,
        };
        if (
          output.stopReason === "stop" &&
          output.content.some((block) => block.type === "toolCall")
        ) {
          output.stopReason = "toolUse";
        }
        break;
      } else if (event.type === "error") {
        settleToolTiming();
        const details = isRecord(event) && isRecord(event.error) ? event.error : event;
        const message = readStringValue(details.message);
        const code = normalizeStringifiedOptionalString(details.code);
        throw Object.assign(
          new Error(
            message ? (code ? `Error Code ${code}: ${message}` : message) : "Unknown error",
          ),
          { code: details.code, error: details },
        );
      } else if (event.type === "response.failed") {
        settleToolTiming();
        const failure = normalizeResponsesFailedEvent(isRecord(event) ? event : {}, model);
        terminal.finalizeFailedResponse(event.response, failure.responseId);
        throw new ResponsesStreamFailure(failure, event.response, options?.getResponseHeaders?.());
      }
    }
    if (options?.signal?.aborted) {
      throw transportAbortError(options.signal);
    }
    if (rejectedToolCall) {
      throw rejectedToolCall.error;
    }
    if (streamingToolCalls.hasActive()) {
      throw new Error("Responses stream ended with unresolved tool calls");
    }
    if (!terminalResult) {
      throw new Error("OpenAI Responses stream ended before a terminal response event");
    }
    outputs.settleSnapshots();
    if (options?.requestObservation && output.stopReason === "toolUse") {
      options.requestObservation.requireToolAdmission = false;
    }
    return terminalResult;
  } catch (error) {
    const cause = error instanceof OpenAIResponsesWebSocketPostDispatchError ? error.cause : error;
    if (
      cause instanceof OpenAIResponsesWebSocketServerError ||
      readStreamErrorPayload(cause) !== undefined ||
      (cause instanceof CodexApiError && cause.payload?.type === "error")
    ) {
      settleToolTiming();
    }
    throw error;
  } finally {
    for (const block of output.content) {
      if (block.type === "toolCall") {
        delete block.partialJson;
      }
    }
    terminal.releaseDeferredToolCompletions();
  }
}
