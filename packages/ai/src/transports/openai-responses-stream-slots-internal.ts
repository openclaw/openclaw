import { isDeepStrictEqual } from "node:util";
import type {
  ResponseOutputItem,
  ResponseReasoningItem,
} from "openai/resources/responses/responses.js";
import type { AssistantMessage, TextContent } from "../types.js";
import { isResponsesTerminalEventType } from "./openai-responses-contracts.js";
import {
  isResponsesProviderTool,
  ResponsesOutputIdentityError,
} from "./openai-responses-stream-errors.js";
import type {
  ResponsesEventSink,
  ResponsesThinkingBlock,
  TextBlockReference,
} from "./openai-responses-stream-terminal-internal.js";
import type {
  OpenAIResponsesStreamEvent,
  ResponsesStreamOptions,
} from "./openai-responses-stream-types-internal.js";
import { detachPartialSnapshot } from "./openai-transport-shared.js";

export type ResponsesStreamOutputSlot<TMessage, TToolCall> =
  | {
      type: "thinking";
      item: ResponseReasoningItem;
      block: ResponsesThinkingBlock;
      contentIndex: number;
      outputIndex: number | undefined;
    }
  | {
      type: "text";
      item: TMessage;
      block: TextContent | null;
      contentIndex: number | undefined;
      outputIndex: number | undefined;
      pendingText: string | null;
      collapseCandidate: TextBlockReference | null;
    }
  | { type: "toolCall"; toolCall: TToolCall };

type ResponsesOutputIdentityItem = {
  type: string;
  id?: string | null;
  call_id?: string | null;
  content?: readonly unknown[] | null;
  phase?: string | null;
  role?: string;
};

type ResponsesOutputState = {
  type: string;
  callId?: string | null;
  outputIndex?: number;
  contentIndex: number;
  completed: boolean;
  completedProse?: string;
  completedItem?: ResponsesOutputIdentityItem;
};

export type ResponsesOutputTracker = ReturnType<typeof createResponsesOutputTracker>;

// Long hidden reasoning may emit only bookkeeping; Codex treats every SSE event as liveness.
export const RESPONSES_BOOKKEEPING_TIMEOUT_MS = 15 * 60_000;

export function createResponsesOutputTracker(
  message: Pick<AssistantMessage, "content">,
  options?: Pick<ResponsesStreamOptions, "canRetryIdentityConflict" | "onProviderToolResult">,
) {
  let observedSearches: Set<string> | undefined;
  const observeCompletedSearch = (id: string): void => {
    if (!options?.onProviderToolResult || !id || observedSearches?.has(id)) {
      return;
    }
    (observedSearches ??= new Set()).add(id);
    options.onProviderToolResult({ toolName: "web_search", resultContentSource: "network" });
  };
  const outputs = new Map<string | number, ResponsesOutputState>();
  let currentEventType = "unknown";
  let providerToolObserved = false;
  let visibleTextEmitted = false;
  let terminalAllowsRetry = false;
  const identity = (item: ResponsesOutputIdentityItem): string | undefined => {
    if ((item.type === "reasoning" || item.type === "message") && item.id) {
      return `${item.type}:${item.id}`;
    }
    const callId = item.call_id ?? item.id;
    return item.type === "function_call" && callId ? `function_call:${callId}` : undefined;
  };
  let terminalPrefix = 0;
  const reconcileTerminalPrefix = (items: ResponseOutputItem[]): void => {
    if (
      !terminalAllowsRetry ||
      providerToolObserved ||
      items[0]?.type !== "reasoning" ||
      outputs.get(0)?.type === "reasoning"
    ) {
      return;
    }
    const prefix = items.findIndex((item) => item.type !== "reasoning");
    if (prefix <= 0 || !outputs.has(0)) {
      return;
    }
    const count = items.length - prefix;
    for (const state of outputs.values()) {
      if (
        state.outputIndex === undefined ||
        state.outputIndex >= count ||
        outputs.get(state.outputIndex) !== state
      ) {
        return;
      }
    }
    const ids = new Set<string>();
    const prefixIds = new Set<string>();
    const calls = new Set<string>();
    for (const [index, item] of items.entries()) {
      if (!("id" in item) || !item.id || ids.has(item.id)) {
        return;
      }
      ids.add(item.id);
      if (index < prefix) {
        if (item.type !== "reasoning" || (item.status && item.status !== "completed")) {
          return;
        }
        prefixIds.add(item.id);
        continue;
      }
      const state = outputs.get(index - prefix);
      const prior = state?.completedItem;
      if (!state?.completed || !prior?.id || prefixIds.has(prior.id) || item.type !== prior.type) {
        return;
      }
      if (item.type === "message") {
        if (
          item.status !== "completed" ||
          item.id !== prior.id ||
          item.role !== prior.role ||
          item.phase !== prior.phase ||
          !isDeepStrictEqual(item.content, prior.content)
        ) {
          return;
        }
      } else if (item.type === "function_call") {
        const block = message.content[state.contentIndex];
        if (
          block?.type !== "toolCall" ||
          !item.call_id ||
          item.call_id !== prior.call_id ||
          calls.has(item.call_id) ||
          prefixIds.has(item.call_id) ||
          (item.id !== prior.id && item.id !== item.call_id) ||
          (item.status && item.status !== "completed") ||
          item.name !== block.name ||
          item.arguments !==
            (block.argumentsSignature?.value === JSON.stringify(block.arguments)
              ? block.argumentsSignature.raw
              : JSON.stringify(block.arguments))
        ) {
          return;
        }
        calls.add(item.call_id);
      } else {
        return;
      }
    }
    terminalPrefix = prefix;
  };
  const peek = (item: ResponsesOutputIdentityItem, outputIndex?: number) => {
    const key = identity(item);
    const output =
      (outputIndex === undefined ? undefined : outputs.get(outputIndex)) ??
      (key === undefined ? undefined : outputs.get(key));
    if (
      !output ||
      (outputIndex !== undefined &&
        output.outputIndex !== undefined &&
        output.outputIndex !== outputIndex)
    ) {
      return undefined;
    }
    return output;
  };
  const get = (item: ResponsesOutputIdentityItem, outputIndex?: number) => {
    if (terminalPrefix && outputIndex !== undefined && outputIndex < terminalPrefix) {
      return undefined;
    }
    const output = peek(item, outputIndex === undefined ? undefined : outputIndex - terminalPrefix);
    if (!output) {
      return undefined;
    }
    if (
      output.type !== item.type ||
      (output.callId && item.call_id && output.callId !== item.call_id)
    ) {
      throw new ResponsesOutputIdentityError({
        outputIndex,
        expectedType: output.type,
        actualType: item.type,
        completed: output.completed,
        completedToolCall: [...outputs.values()].some(
          (candidate) => candidate.type === "function_call" && candidate.completed,
        ),
        eventType: currentEventType,
        retrySafe:
          options?.canRetryIdentityConflict?.() === true &&
          !providerToolObserved &&
          !visibleTextEmitted &&
          terminalAllowsRetry &&
          !message.content.some((block) => block.type === "text" && block.text.length > 0),
      });
    }
    return output;
  };
  return {
    trackStream(sink: ResponsesEventSink): ResponsesEventSink {
      return {
        push(event) {
          // A later snapshot can clear text that has already reached the consumer.
          visibleTextEmitted ||=
            (event.type === "text_delta" && event.delta.length > 0) ||
            (event.type === "text_end" && event.content.length > 0);
          sink.push(detachPartialSnapshot(event));
        },
      };
    },
    observeEvent(
      event: OpenAIResponsesStreamEvent,
      outputSlots: Pick<ReturnType<typeof createResponsesOutputSlotTracker>, "resolveOutputItem">,
    ): boolean {
      currentEventType = event.type;
      // An earlier conflict cannot establish whether a later terminal will reject the response.
      terminalAllowsRetry = false;
      if (
        event.type === "response.output_item.added" ||
        event.type === "response.output_item.done"
      ) {
        providerToolObserved ||= isResponsesProviderTool(event.item);
        if (
          event.type === "response.output_item.done" &&
          event.item.type === "web_search_call" &&
          event.item.status === "completed"
        ) {
          observeCompletedSearch(event.item.id);
        }
      } else if (event.type === "response.web_search_call.completed") {
        providerToolObserved = true;
        observeCompletedSearch(event.item_id);
      } else if (
        event.type === "response.completed" ||
        event.type === "response.incomplete" ||
        event.type === "response.failed"
      ) {
        let terminalHasRefusal = false;
        for (const item of event.response.output ?? []) {
          providerToolObserved ||= isResponsesProviderTool(item);
          if (item.type === "web_search_call" && item.status === "completed") {
            observeCompletedSearch(item.id);
          }
          terminalHasRefusal ||=
            item.type === "message" && (item.content ?? []).some((part) => part.type === "refusal");
        }
        terminalAllowsRetry =
          event.type === "response.completed" &&
          event.response.status === "completed" &&
          event.response.error == null &&
          event.response.incomplete_details == null &&
          !terminalHasRefusal;
      }
      // Physical activity always preserves liveness; only advancing output
      // resets progress. Peek must not preempt the reducer's identity validators.
      if (event.type.endsWith(".delta") && "delta" in event) {
        return typeof event.delta === "string" && event.delta.length > 0;
      }
      if (
        (event.type === "response.output_item.added" ||
          event.type === "response.output_item.done") &&
        (event.item.type === "reasoning" ||
          event.item.type === "message" ||
          event.item.type === "function_call")
      ) {
        const previous = peek(event.item, readResponsesOutputIndex(event));
        return event.type === "response.output_item.added"
          ? previous === undefined && !outputSlots.resolveOutputItem(event, event.item)
          : previous?.completed !== true;
      }
      return isResponsesTerminalEventType(event.type);
    },
    get,
    reconcileTerminalPrefix,
    isTerminalPrefix: (index: number) => index < terminalPrefix,
    set(
      item: ResponsesOutputIdentityItem,
      contentIndex: number,
      outputIndex?: number,
      completed = false,
      completedProse?: string,
    ): void {
      const output: ResponsesOutputState = get(item, outputIndex) ?? {
        type: item.type,
        contentIndex,
        completed,
      };
      Object.assign(output, { contentIndex, completed });
      if (completed && (item.type === "message" || item.type === "function_call")) {
        output.completedItem = item;
      }
      if (completedProse !== undefined) {
        // Collapsed message items share a public block, not their completed prose.
        output.completedProse = completedProse;
      }
      if (item.call_id) {
        output.callId = item.call_id;
      }
      if (outputIndex !== undefined) {
        output.outputIndex = outputIndex;
        outputs.set(outputIndex, output);
      }
      // Output positions survive encrypted ID rotation. Aliases retain the
      // supported unindexed stream contract without owning lifecycle state.
      const key = identity(item);
      if (key !== undefined) {
        outputs.set(key, output);
      }
    },
  };
}

export function appendResponsesPendingTextDelta<
  TSlot extends {
    pendingText: string | null;
    collapseCandidate: { rendered: { prose: string } } | null;
  },
>(slot: TSlot, delta: string, materialize: (slot: TSlot) => void): void {
  const offset = slot.pendingText?.length ?? 0;
  slot.pendingText = `${slot.pendingText ?? ""}${delta}`;
  const priorText = slot.collapseCandidate?.rendered.prose ?? "";
  // Earlier deltas already matched; only compare the new overlap with the prior item.
  if (
    offset >= priorText.length ||
    priorText.startsWith(delta.slice(0, priorText.length - offset), offset)
  ) {
    return;
  }
  // Divergence means this is a distinct message; materialize its withheld delta.
  materialize(slot);
}

export function readResponsesOutputIndex(event: object): number | undefined {
  const outputIndex = (event as { output_index?: unknown }).output_index;
  return typeof outputIndex === "number" && Number.isInteger(outputIndex) && outputIndex >= 0
    ? outputIndex
    : undefined;
}

export function createResponsesOutputSlotTracker<TSlot extends { type: string }>() {
  const slots = new Map<number | undefined, TSlot>();
  return {
    register(event: object, slot: TSlot): void {
      const outputIndex = readResponsesOutputIndex(event);
      if (slots.has(outputIndex)) {
        throw new Error(
          outputIndex === undefined
            ? "Responses stream added overlapping unindexed output items"
            : `Responses stream reused active output index ${outputIndex}`,
        );
      }
      slots.set(outputIndex, slot);
    },
    resolve<TType extends TSlot["type"]>(
      event: object,
      type: TType,
    ): Extract<TSlot, { type: TType }> | undefined {
      const outputIndex = readResponsesOutputIndex(event);
      let slot = slots.get(outputIndex);
      if (outputIndex === undefined && !slot) {
        const matches = [...slots.values()].filter((candidate) => candidate.type === type);
        slot = matches.length === 1 ? matches[0] : undefined;
      }
      return slot?.type === type ? (slot as Extract<TSlot, { type: TType }>) : undefined;
    },
    get(event: object): TSlot | undefined {
      return slots.get(readResponsesOutputIndex(event));
    },
    resolveOutputItem(event: object, item: { type: string }): TSlot | undefined {
      if (item.type === "reasoning") {
        return this.resolve(event, "thinking");
      }
      if (item.type === "message") {
        return this.resolve(event, "text");
      }
      return readResponsesOutputIndex(event) === undefined ? undefined : this.get(event);
    },
    values(): TSlot[] {
      // Unindexed slots follow indexed slots regardless of admission order.
      const indexed = [...slots].filter(([index]) => index !== undefined).map(([, slot]) => slot);
      const unindexed = slots.get(undefined);
      return [...new Set([...indexed, ...(unindexed ? [unindexed] : [])])];
    },
    forget(slot: TSlot): void {
      for (const [outputIndex, candidate] of slots) {
        if (candidate === slot) {
          slots.delete(outputIndex);
        }
      }
    },
  };
}
