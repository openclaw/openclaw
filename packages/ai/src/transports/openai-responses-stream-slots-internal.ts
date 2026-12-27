import { recordAssistantEventSnapshot } from "@openclaw/llm-core/event-stream";
import type { ResponseReasoningItem } from "openai/resources/responses/responses.js";
import { isRefusalMessageItem } from "../providers/openai-responses-message-text.js";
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
};

type ResponsesOutputState = {
  type: string;
  callId?: string | null;
  outputIndex?: number;
  contentIndex: number;
  completed: boolean;
  completedProse?: string;
};

export type ResponsesOutputTracker = ReturnType<typeof createResponsesOutputTracker>;

export const RESPONSES_BOOKKEEPING_TIMEOUT_MS = 15 * 60_000;

export function createResponsesOutputTracker(
  message: Pick<AssistantMessage, "content">,
  options?: Pick<
    ResponsesStreamOptions,
    | "canRetryIdentityConflict"
    | "onProviderToolResult"
    | "projectSnapshotText"
    | "requestObservation"
  >,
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
  let observedOutput = false;
  type Snapshot = {
    timestamp: number;
    kind: "initial" | "subsequent";
    confirmed: boolean;
    completedPart?: boolean;
  };
  let snapshot: Snapshot | undefined;
  let candidates: Set<Snapshot> | undefined;
  const byItem = new WeakMap<object, Map<string, Snapshot>>();
  let hasConfirmedSnapshot = false;
  let completionParts: WeakMap<object, Map<number, string>> | undefined;
  const selectSnapshot = (next: Snapshot | undefined) => {
    snapshot = next;
    if (next?.confirmed) {
      candidates = undefined;
      completionParts = undefined;
    }
    if (options?.requestObservation) {
      options.requestObservation.snapshot = next && { kind: next.kind, timestamp: next.timestamp };
    }
  };
  let terminalAllowsRetry = false;
  const identity = (item: ResponsesOutputIdentityItem): string | undefined => {
    if ((item.type === "reasoning" || item.type === "message") && item.id) {
      return `${item.type}:${item.id}`;
    }
    const callId = item.call_id ?? item.id;
    return item.type === "function_call" && callId ? `function_call:${callId}` : undefined;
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
    const output = peek(item, outputIndex);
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
    observeTextSnapshot(
      item: object,
      content: readonly unknown[],
      partText: (part: unknown) => string,
      update?: { index: number; text: string; completed: boolean },
    ) {
      if (hasConfirmedSnapshot || (update && (typeof update.text !== "string" || !update.text))) {
        return;
      }
      const parts = !update || options?.projectSnapshotText ? content.map(partText) : [];
      const seed = update?.text ?? parts.join("");
      if (!seed) {
        return;
      }
      let visible = seed;
      if (options?.projectSnapshotText) {
        const completed = completionParts?.get(item);
        let prefix: string;
        if (completed || (update && update.index !== parts.length)) {
          const indexed = new Map(parts.entries());
          completed?.forEach((text, index) => indexed.set(index, text));
          if (update) {
            indexed.set(update.index, update.text);
          }
          prefix = [...indexed]
            .toSorted(([a], [b]) => a - b)
            .map(([, value]) => value)
            .join("");
        } else {
          prefix = update ? parts.join("") + seed : seed;
        }
        let offset = 0;
        const partEnds =
          !update && parts.length > 1 ? parts.map((part) => (offset += part.length)) : undefined;
        const projected = options.projectSnapshotText(prefix, partEnds);
        if (!prefix || projected === "") {
          if (update?.completed && parts[update.index] !== update.text) {
            const overlays = completed ?? new Map<number, string>();
            overlays.set(update.index, update.text);
            (completionParts ??= new WeakMap()).set(item, overlays);
          }
          return;
        }
        if (
          projected !== undefined &&
          partEnds &&
          partEnds.at(-1) === projected.length &&
          partEnds.every((end, index) => Number.isInteger(end) && end >= (partEnds[index - 1] ?? 0))
        ) {
          let start = 0;
          for (const end of partEnds) {
            if (end > start) {
              this.observeSnapshot(item, projected.slice(start, end));
            }
            start = end;
          }
          return;
        }
        if (projected && !projected.includes(seed)) {
          visible = options.projectSnapshotText(seed) || projected;
        }
      }
      if (!update && parts.length > 1) {
        for (const part of parts) {
          const fragment = options?.projectSnapshotText?.(part) ?? part;
          if (fragment && visible.includes(fragment)) {
            this.observeSnapshot(item, fragment);
          }
        }
        if (visible === seed) {
          return;
        }
      }
      this.observeSnapshot(item, visible, update?.completed);
    },
    observeSnapshot(item?: object, seed?: string, completedPart = false) {
      if (hasConfirmedSnapshot) {
        return;
      }
      const prior = item && seed ? byItem.get(item)?.get(seed) : undefined;
      if (prior) {
        prior.completedPart ||= completedPart;
        return;
      }
      const candidate: Snapshot = {
        kind: observedOutput ? "subsequent" : "initial",
        timestamp: Date.now(),
        confirmed: !item,
        completedPart,
      };
      hasConfirmedSnapshot = candidate.confirmed;
      if (item && seed) {
        const entries = byItem.get(item) ?? new Map<string, Snapshot>();
        entries.set(seed, candidate);
        byItem.set(item, entries);
      }
      if (item || candidates) {
        (candidates ??= new Set()).add(candidate);
      }
      if (!snapshot) {
        selectSnapshot(candidate);
      }
    },
    completeSnapshot(
      item: ResponsesOutputIdentityItem,
      completed: ResponsesOutputIdentityItem,
      text: string,
    ) {
      const entries = byItem.get(item);
      if (!entries || !candidates) {
        return;
      }
      byItem.delete(item);
      const sameMessage = !item.id || !completed.id || item.id === completed.id;
      const visible =
        item.type === "message" ? (options?.projectSnapshotText?.(text) ?? text) : text;
      for (const [seed, candidate] of entries) {
        if (sameMessage && visible.includes(seed)) {
          candidate.confirmed = true;
          hasConfirmedSnapshot = true;
        } else {
          candidates.delete(candidate);
        }
      }
      selectSnapshot(candidates.values().next().value);
    },
    settleSnapshots() {
      if (candidates) {
        selectSnapshot(
          [...candidates].find((candidate) => candidate.confirmed || candidate.completedPart),
        );
      }
    },
    trackStream(sink: ResponsesEventSink): ResponsesEventSink {
      return {
        push(event) {
          visibleTextEmitted ||=
            (event.type === "text_delta" && event.delta.length > 0) ||
            (event.type === "text_end" && event.content.length > 0);
          observedOutput ||=
            visibleTextEmitted ||
            (event.type === "thinking_delta" && event.delta.trim().length > 0) ||
            (event.type === "thinking_end" && event.content.trim().length > 0) ||
            (event.type === "toolcall_delta" && event.delta.length > 0) ||
            event.type === "toolcall_end";
          const outgoing = detachPartialSnapshot(event);
          if (snapshot) {
            recordAssistantEventSnapshot(outgoing, snapshot.timestamp, !snapshot.confirmed);
          }
          sink.push(outgoing);
        },
      };
    },
    observeEvent(
      event: OpenAIResponsesStreamEvent,
      outputSlots: Pick<ReturnType<typeof createResponsesOutputSlotTracker>, "resolveOutputItem">,
    ): boolean {
      currentEventType = event.type;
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
          terminalHasRefusal ||= isRefusalMessageItem(item);
        }
        terminalAllowsRetry =
          event.type === "response.completed" &&
          event.response.status === "completed" &&
          event.response.error == null &&
          event.response.incomplete_details == null &&
          !terminalHasRefusal;
      }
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
      if (completedProse !== undefined) {
        output.completedProse = completedProse;
      }
      if (item.call_id) {
        output.callId = item.call_id;
      }
      if (outputIndex !== undefined) {
        output.outputIndex = outputIndex;
        outputs.set(outputIndex, output);
      }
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
>(slot: TSlot, delta: string, materialize: (slot: TSlot, buffered: boolean) => void): void {
  const offset = slot.pendingText?.length ?? 0;
  slot.pendingText = `${slot.pendingText ?? ""}${delta}`;
  const priorText = slot.collapseCandidate?.rendered.prose ?? "";
  if (
    offset >= priorText.length ||
    priorText.startsWith(delta.slice(0, priorText.length - offset), offset)
  ) {
    return;
  }
  materialize(slot, offset > 0);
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
