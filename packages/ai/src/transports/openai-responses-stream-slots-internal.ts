import { recordAssistantEventSnapshot } from "@openclaw/llm-core/event-stream";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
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

type SnapshotPart = { text: string; index: number; refusal: boolean; itemId?: string };
function sameIdentity(a: string | null | undefined, b: string | null | undefined) {
  return !a || !b || a === b;
}
type Snapshot = {
  timestamp: number;
  kind: "initial" | "subsequent";
  confirmed: boolean;
  survives?: () => boolean;
  part?: SnapshotPart;
  compactable?: boolean;
  projected?: true;
};

function sourcePart(value: unknown, index: number): SnapshotPart {
  const refusal = isRecord(value) && value.type === "refusal";
  const text = !isRecord(value)
    ? undefined
    : refusal
      ? value.refusal
      : value.type === "output_text" || value.type === "text"
        ? value.text
        : undefined;
  return { index, refusal, text: typeof text === "string" ? text : "" };
}

function retainedSource(
  seed: string,
  part: string,
  raw: string,
  offset: number,
  project: ResponsesStreamOptions["projectSnapshotText"],
): boolean {
  const start = seed ? part.indexOf(seed) : -1;
  if (start < 0 || !project) {
    return start >= 0;
  }
  const ends: number[] = [];
  for (let at = start; at >= 0; at = part.indexOf(seed, at + seed.length)) {
    ends.push(offset + at, offset + at + seed.length);
  }
  ends.push(raw.length);
  const visible = project(raw, ends, "settled");
  if (visible === undefined) {
    return true;
  }
  if (!visible) {
    return false;
  }
  if (ends.at(-1) !== visible.length) {
    const from = offset + start;
    return (
      ends.length === 3 &&
      project(raw.slice(0, from) + raw.slice(from + seed.length), undefined, "settled") !== visible
    );
  }
  for (let i = 1; i < ends.length; i += 2) {
    if (ends[i - 1] !== ends[i]) {
      return true;
    }
  }
  return false;
}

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
  let observedLiveOutput = false;
  let snapshot: Snapshot | undefined;
  let candidates: Set<Snapshot> | undefined;
  const byItem = new WeakMap<object, Snapshot[]>();
  let hasConfirmedSnapshot = false;
  let completionParts: WeakMap<object, Map<number, SnapshotPart>> | undefined;
  const selectSnapshot = (next: Snapshot | undefined) => {
    snapshot = next;
    if (next?.confirmed) {
      candidates = undefined;
      completionParts = undefined;
    }
    if (options?.requestObservation) {
      options.requestObservation.snapshot = next && {
        kind: next.kind,
        timestamp: next.timestamp,
        ...(next.projected ? { projected: true } : {}),
      };
    }
  };
  const observeProjectedEnd = (index: number, text: string) => {
    const project = options?.projectSnapshotText;
    if (!project || !options?.requestObservation || hasConfirmedSnapshot || !text.trim()) {
      return false;
    }
    const candidate: Snapshot = {
      timestamp: Date.now(),
      kind: observedLiveOutput ? "subsequent" : "initial",
      confirmed: false,
      projected: true,
      survives: () => {
        const block = message.content[index];
        return block?.type === "text" && retainedSource(text, text, block.text, 0, project);
      },
    };
    (candidates ??= new Set()).add(candidate);
    if (!snapshot && !observedLiveOutput) {
      selectSnapshot(candidate);
    }
    return true;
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
      item: ResponsesOutputIdentityItem,
      content: readonly unknown[],
      update?: SnapshotPart & { completed: boolean },
    ) {
      if (
        hasConfirmedSnapshot ||
        (update &&
          (typeof update.text !== "string" ||
            !update.text ||
            !sameIdentity(item.id, update.itemId)))
      ) {
        return;
      }
      if (!options?.projectSnapshotText) {
        for (const part of update ? [update] : content.map(sourcePart)) {
          if (part.text) {
            this.observeSnapshot(item, part, !update && content.length > 1);
          }
        }
        return;
      }
      const indexed = new Map(content.map(sourcePart).entries());
      completionParts?.get(item)?.forEach((part, index) => indexed.set(index, part));
      if (update) {
        indexed.set(update.index, update);
        if (update.completed) {
          const overlays = completionParts?.get(item) ?? new Map<number, SnapshotPart>();
          overlays.set(update.index, update);
          (completionParts ??= new WeakMap()).set(item, overlays);
        }
      }
      const parts = [...indexed.values()].toSorted((a, b) => a.index - b.index);
      const source = parts.map((part) => part.text).join("");
      if (!source) {
        return;
      }
      let offset = 0;
      const ends = parts.map((part) => (offset += part.text.length));
      const projected = options.projectSnapshotText(source, ends);
      if (projected === "") {
        return;
      }
      const mapped =
        projected !== undefined &&
        ends.at(-1) === projected.length &&
        ends.every((end, index) => Number.isInteger(end) && end >= (ends[index - 1] ?? 0));
      offset = 0;
      for (const [position, part] of parts.entries()) {
        const start = offset;
        offset += part.text.length;
        if (!part.text || (update && part.index !== update.index)) {
          continue;
        }
        const width = mapped ? (ends[position] ?? 0) - (ends[position - 1] ?? 0) : undefined;
        if (width === 0) {
          continue;
        }
        let retained = part.text;
        if (projected && width !== undefined && width < part.text.length) {
          const fragment = projected.slice(ends[position - 1] ?? 0, ends[position]);
          const inside = part.text.indexOf(fragment);
          if (inside >= 0) {
            const range = [start, start + inside, start + inside + width, offset];
            options.projectSnapshotText(source, range);
            if (range[0] === range[1] && range[2] === range[3]) {
              retained = part.text.slice(inside, inside + width);
            }
          }
        }
        this.observeSnapshot(item, { ...part, text: retained }, !update && parts.length > 1);
      }
    },
    observeSnapshot(item?: ResponsesOutputIdentityItem, part?: SnapshotPart, compactable = false) {
      if (hasConfirmedSnapshot || !sameIdentity(item?.id, part?.itemId)) {
        return;
      }
      const candidate: Snapshot = {
        kind: observedOutput ? "subsequent" : "initial",
        timestamp: Date.now(),
        confirmed: !item,
        projected: item?.type === "message" && options?.projectSnapshotText ? true : undefined,
        part,
        compactable,
      };
      hasConfirmedSnapshot = candidate.confirmed;
      if (item) {
        const entries = byItem.get(item) ?? [];
        entries.push(candidate);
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
      content: readonly unknown[] | string,
      contentIndex?: number,
    ) {
      const entries = byItem.get(item);
      if (!entries || !candidates) {
        return;
      }
      byItem.delete(item);
      const sameMessage = sameIdentity(item.id, completed.id);
      const reasoning = typeof content === "string";
      const parts = reasoning
        ? [{ text: content, index: 0, refusal: false }]
        : content.map(sourcePart);
      const raw = parts.map((part) => part.text).join("");
      const project = reasoning ? undefined : options?.projectSnapshotText;
      let offset = 0;
      const offsets = parts.map((part) => {
        const start = offset;
        offset += part.text.length;
        return start;
      });
      for (const candidate of entries) {
        const seed = candidate.part;
        const part =
          seed &&
          (parts[seed.index] ??
            (candidate.compactable && parts.length === 1 && parts[0]?.text === seed.text
              ? parts[0]
              : undefined));
        if (
          !sameMessage ||
          !seed ||
          !sameIdentity(seed.itemId, completed.id) ||
          !part?.text ||
          part.refusal !== seed.refusal ||
          !part.text.includes(seed.text)
        ) {
          candidates.delete(candidate);
          continue;
        }
        if (project && contentIndex !== undefined) {
          const partStart = offsets[part.index] ?? 0;
          candidate.survives = () => {
            const block = message.content[contentIndex];
            const finalText = block?.type === "text" ? block.text : raw;
            return retainedSource(seed.text, part.text, finalText, partStart, project);
          };
          continue;
        }
        if (retainedSource(seed.text, part.text, raw, offsets[part.index] ?? 0, project)) {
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
        const first = [...candidates].find(
          (candidate) => candidate.confirmed || candidate.survives?.(),
        );
        if (
          first &&
          !first.confirmed &&
          !first.part &&
          first.kind === "subsequent" &&
          options?.requestObservation
        ) {
          options.requestObservation.retainedTextEndAt = first.timestamp;
          selectSnapshot(undefined);
        } else {
          selectSnapshot(first);
        }
      }
    },
    trackStream(sink: ResponsesEventSink): ResponsesEventSink {
      return {
        push(event) {
          const projectedEnd =
            event.type === "text_end" && observeProjectedEnd(event.contentIndex, event.content);
          const projectedReplay =
            event.type === "text_delta" &&
            event.buffered === true &&
            options?.projectSnapshotText !== undefined &&
            options.requestObservation !== undefined;
          observedLiveOutput ||=
            (event.type === "text_delta" && !event.buffered && event.delta.length > 0) ||
            (event.type === "thinking_delta" && event.delta.trim().length > 0) ||
            (event.type === "toolcall_delta" && event.delta.length > 0);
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
          if (snapshot || projectedEnd || projectedReplay) {
            recordAssistantEventSnapshot(
              outgoing,
              snapshot?.timestamp,
              !snapshot?.confirmed,
              projectedEnd || projectedReplay,
            );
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
