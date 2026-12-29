import type {
  AssistantMessage,
  AssistantMessageEvent,
  AssistantMessageEventStreamContract,
  ThinkingContent,
  ToolCall,
} from "../types.js";

const thinkingAppends = new WeakMap<
  ThinkingContent,
  { before: string; after: string; delta: string }
>();

export function appendAssistantThinking(block: ThinkingContent, delta: string): void {
  const before = block.thinking;
  block.thinking += delta;
  thinkingAppends.set(block, { before, after: block.thinking, delta });
}

export function readAssistantThinkingAppend(
  block: ThinkingContent,
  previous: string,
): string | undefined {
  const append = thinkingAppends.get(block);
  return append?.before === previous && append.after === block.thinking ? append.delta : undefined;
}

const eventStreamCompletions = new WeakMap<object, Promise<unknown>>();
const observedToolStreams = new WeakSet<object>();
let toolInterest: import("node:async_hooks").AsyncLocalStorage<boolean> | undefined;

export function withToolPreviewInterest<T>(enabled: boolean, run: () => T): T {
  if (enabled && !toolInterest && typeof process !== "undefined") {
    const hooks = process.getBuiltinModule?.("node:async_hooks");
    if (hooks) {
      toolInterest = new hooks.AsyncLocalStorage<boolean>();
    }
  }
  return toolInterest ? toolInterest.run(enabled, run) : run();
}
export function observeStreamToolPreviews(stream: object) {
  observedToolStreams.add(stream);
}

function captureToolPreview(
  event: AssistantMessageEvent,
  identityOnly: boolean,
): ToolCall | null | undefined {
  if (
    event.type !== "toolcall_start" &&
    event.type !== "toolcall_delta" &&
    event.type !== "toolcall_end"
  ) {
    return undefined;
  }
  try {
    const block =
      event.type === "toolcall_end" ? event.toolCall : event.partial.content[event.contentIndex];
    if (block?.type !== "toolCall") {
      return null;
    }
    return {
      type: "toolCall",
      id: block.id,
      name: block.name,
      partialJson: identityOnly ? undefined : block.partialJson,
      arguments:
        identityOnly || event.type === "toolcall_delta" ? {} : structuredClone(block.arguments),
    };
  } catch {
    return null;
  }
}
type TextProjection = { text: string; end: number };
type LiveAppend = {
  first: number;
  order: number;
  end: number;
  releaseEnd?: number;
  project?: () => TextProjection;
  unverifiedText?: true;
  buffered?: boolean;
  possibleEnd?: number;
  snapshotAt?: number;
  provisional?: true;
  snapshotsSeen?: number;
  previous?: LiveAppend;
};

type ToolArrival = {
  visible: boolean;
  start: number;
  end: number;
  timing: AssistantEventTiming;
  buffered: boolean;
};
type AssistantEventTiming = {
  toolArrivals?: ToolArrival[];
  first: number;
  last: number;
  toolPreview?: ToolCall | null;
  order: number;
  lastOrder?: number;
  firstTextLength?: number;
  unverifiedText?: true;
  unverifiedTail?: true;
  bufferedTail?: boolean;
  trackTextAppends?: boolean;
  liveAppend?: LiveAppend;
  snapshotAt?: number;
  snapshotsSeen?: number;
  trailingSnapshotAt?: number;
  provisional?: true;
  pendingOutput?: "text" | "tool" | { confirmed?: boolean };
};
const assistantEventTimes = new WeakMap<object, AssistantEventTiming>();
let arrivalOrder = 0;

function textArrivals(times: AssistantEventTiming, length: number, buffered?: boolean): LiveAppend {
  const end = times.firstTextLength ?? length;
  const first = {
    first: times.first,
    order: times.order,
    buffered,
    end,
    unverifiedText: times.unverifiedText,
    snapshotAt: times.snapshotAt,
    provisional: times.provisional,
    snapshotsSeen: times.snapshotsSeen,
  };
  return end < length
    ? {
        first: times.last,
        order: times.lastOrder ?? times.order,
        end: length,
        buffered: times.bufferedTail,
        unverifiedText: times.unverifiedTail,
        snapshotAt: times.unverifiedTail ? undefined : times.trailingSnapshotAt,
        provisional: times.provisional,
        previous: first,
      }
    : first;
}

function markBuffered(event: object): void {
  const existing = Object.getOwnPropertyDescriptor(event, "buffered");
  if (existing?.value === true && (!existing.enumerable || !existing.configurable)) {
    return;
  }
  Object.defineProperty(event, "buffered", {
    value: true,
    enumerable: false,
    configurable: true,
    writable: true,
  });
}

function replayTiming(times: AssistantEventTiming): AssistantEventTiming {
  return {
    first: times.last,
    last: times.last,
    order: times.lastOrder ?? times.order,
    snapshotAt: times.snapshotAt ?? times.trailingSnapshotAt,
    snapshotsSeen: times.snapshotsSeen,
    provisional: times.provisional,
    pendingOutput: times.pendingOutput,
  };
}

export function getAssistantEventTimes(event: object) {
  return assistantEventTimes.get(event);
}

export function prepareAssistantTextProjection(
  event: Record<string, unknown>,
  observeTiming = true,
) {
  const times = assistantEventTimes.get(event);
  if (times?.liveAppend) {
    return times;
  }
  if (
    !times?.firstTextLength ||
    times.pendingOutput ||
    typeof event.delta !== "string" ||
    times.firstTextLength >= event.delta.length
  ) {
    return observeTiming ? times : undefined;
  }
  if (!observeTiming) {
    assistantEventTimes.set(event, {
      first: times.last,
      last: times.last,
      order: times.lastOrder ?? times.order,
      snapshotsSeen: times.snapshotsSeen,
      unverifiedText: true,
    });
    return undefined;
  }
  const tracked = {
    ...times,
    firstTextLength: 0,
    liveAppend: textArrivals(times, event.delta.length, event.buffered === true),
  };
  assistantEventTimes.set(event, tracked);
  return tracked;
}

export function recordAssistantEventSnapshot(
  event: object,
  snapshotAt: number | undefined,
  provisional = false,
  pendingOutput?: AssistantEventTiming["pendingOutput"],
  snapshotsSeen?: number,
  trackTextAppends: boolean | { held: number; length: number } = false,
): void {
  const now = Date.now();
  const order = ++arrivalOrder;
  assistantEventTimes.set(event, {
    order,
    first: now,
    last: now,
    snapshotAt,
    snapshotsSeen,
    provisional: provisional || undefined,
    pendingOutput,
    trackTextAppends: Boolean(trackTextAppends),
    ...(typeof trackTextAppends === "object"
      ? {
          firstTextLength: 0,
          liveAppend: {
            order,
            first: now,
            end: trackTextAppends.length,
            previous: {
              order,
              first: now,
              end: trackTextAppends.held,
              buffered: true,
              releaseEnd: trackTextAppends.length,
            },
          },
        }
      : {}),
  });
}

export function updateAssistantTextPrefix(
  event: Record<string, unknown>,
  length: number,
  liveRange?: number[],
  projectPrefix?: (
    sourceEnd: number,
    outputStart: number,
    sourceStart: number,
    standalone?: string,
  ) => TextProjection,
) {
  const times = assistantEventTimes.get(event);
  if (times?.firstTextLength === undefined) {
    return;
  }
  if (times.liveAppend && liveRange) {
    const arrivals: LiveAppend[] = [];
    for (let next: LiveAppend | undefined = times.liveAppend; next; next = next.previous) {
      arrivals.push(next);
    }
    let live: LiveAppend | undefined;
    let first: LiveAppend | undefined;
    let offset = 0;
    for (let i = arrivals.length - 1; i >= 0; i--) {
      const part = arrivals[i];
      const start = liveRange[offset];
      const latestStart = liveRange[offset + 1];
      const end = liveRange[offset + 2];
      const latestEnd = liveRange[offset + 3];
      offset += 2;
      if (
        !part ||
        start === undefined ||
        (!first && start !== latestStart) ||
        end === undefined ||
        latestEnd === undefined
      ) {
        break;
      }
      if (latestEnd <= start) {
        continue;
      }
      const sourceStart = part.previous?.end ?? times.firstTextLength;
      const sourceEnd = part.releaseEnd ?? part.end;
      const previous = part.project;
      const project = projectPrefix
        ? () => {
            const prior = previous?.();
            return projectPrefix(prior?.end ?? sourceEnd, start, sourceStart, prior?.text);
          }
        : undefined;
      let proof = !first ? project?.() : undefined;
      const unproven = proof !== undefined && proof.end <= start;
      if (unproven && typeof event.delta === "string") {
        proof = { text: event.delta, end: event.delta.length };
      }
      live = {
        first: unproven ? times.last : part.first,
        order: unproven ? (times.lastOrder ?? times.order) : part.order,
        buffered: part.buffered,
        unverifiedText: unproven ? true : part.unverifiedText,
        snapshotAt: unproven ? undefined : part.snapshotAt,
        provisional: part.provisional,
        snapshotsSeen: part.snapshotsSeen,
        end,
        possibleEnd: latestEnd,
        project: proof ? () => proof : project,
        previous: live,
      };
      first ??= live;
    }
    if (length === 0 && !live) {
      markBuffered(event);
      assistantEventTimes.set(event, { ...replayTiming(times), pendingOutput: undefined });
    } else {
      if (length === 0 && first) {
        if (first.buffered) {
          markBuffered(event);
        } else {
          delete event.buffered;
        }
      }
      assistantEventTimes.set(event, {
        ...times,
        first: length === 0 && first ? first.first : times.first,
        order: length === 0 && first ? first.order : times.order,
        pendingOutput: length ? times.pendingOutput : undefined,
        snapshotAt: length ? times.snapshotAt : first?.snapshotAt,
        provisional: length ? times.provisional : first?.provisional,
        trailingSnapshotAt: undefined,
        firstTextLength: length,
        unverifiedText: length === 0 ? first?.unverifiedText : times.unverifiedText,
        liveAppend: live,
      });
    }
    return;
  }
  const verified =
    length && projectPrefix ? projectPrefix(times.firstTextLength, 0, 0).end : length;
  if (verified === 0) {
    markBuffered(event);
    assistantEventTimes.set(event, replayTiming(times));
  } else if (times.firstTextLength !== verified) {
    assistantEventTimes.set(event, { ...times, firstTextLength: verified });
  }
}

const queuedToolArrivals = new WeakMap<object, ToolArrival[]>();

export function queueToolTiming(group: object, source: object, start: number, end: number) {
  const timing = assistantEventTimes.get(source);
  if (!timing) {
    return;
  }
  const ranges = queuedToolArrivals.get(group) ?? [];
  const previous = ranges.at(-1);
  const buffered = "buffered" in source && source.buffered === true;
  const visible =
    "delta" in source && typeof source.delta === "string" && source.delta.trim().length > 0;
  if (
    previous &&
    previous.visible &&
    typeof timing.pendingOutput === "object" &&
    timing.pendingOutput === previous.timing.pendingOutput &&
    timing.toolPreview?.id === previous.timing.toolPreview?.id &&
    timing.toolPreview?.name === previous.timing.toolPreview?.name &&
    timing.snapshotAt === undefined &&
    previous.timing.snapshotAt === undefined &&
    buffered === previous.buffered &&
    previous.end === start
  ) {
    previous.end = end;
    return;
  }
  ranges.push({ start, end, timing, buffered, visible });
  if (!previous) {
    queuedToolArrivals.set(group, ranges);
  }
}

export function copyAssistantEventTimes(
  source: object,
  target: Record<string, unknown>,
  replayed = false,
  projection?: ((tool: ToolCall) => void) | { last: object },
): void {
  const times = assistantEventTimes.get(source);
  const queued = typeof projection === "object" ? projection : undefined;
  const buffered = (replayed || (queued && !times)) && typeof target.delta === "string";
  if (
    buffered ||
    target.buffered === true ||
    ("buffered" in source &&
      source.buffered === true &&
      "type" in source &&
      source.type === target.type)
  ) {
    markBuffered(target);
  }
  if (times) {
    if (queued) {
      const last = assistantEventTimes.get(queued.last);
      const arrivals = queuedToolArrivals.get(queued);
      assistantEventTimes.set(target, {
        ...times,
        toolPreview: arrivals?.[0]?.timing.toolPreview ?? times.toolPreview,
        last: last?.last ?? times.last,
        lastOrder: last?.lastOrder ?? last?.order ?? times.lastOrder,
        toolArrivals: arrivals && arrivals.length > 1 ? arrivals : times.toolArrivals,
      });
    } else if (
      typeof projection === "function" &&
      (times.toolPreview || times.toolArrivals) &&
      !buffered
    ) {
      const toolPreview = times.toolPreview ? { ...times.toolPreview } : times.toolPreview;
      if (toolPreview) {
        projection(toolPreview);
      }
      const toolArrivals = times.toolArrivals?.map((part) => {
        if (!part.timing.toolPreview) {
          return part;
        }
        const projected = { ...part.timing.toolPreview };
        projection(projected);
        return { ...part, timing: { ...part.timing, toolPreview: projected } };
      });
      assistantEventTimes.set(target, { ...times, toolPreview, toolArrivals });
    } else {
      assistantEventTimes.set(target, buffered ? replayTiming(times) : times);
    }
  }
}

export function getEventStreamCompletion(stream: object): Promise<unknown> | undefined {
  return eventStreamCompletions.get(stream);
}

export function bindAssistantMessageEventStream(
  source: AssistantMessageEventStreamContract,
  run: <T>(operation: () => T) => T,
  options?: { result?: () => Promise<AssistantMessage> },
): AssistantMessageEventStreamContract {
  const push = source.push.bind(source);
  const end = source.end.bind(source);
  const result = options?.result ?? source.result.bind(source);
  const iterate = source[Symbol.asyncIterator].bind(source);
  const bound: AssistantMessageEventStreamContract = {
    push: (event) => run(() => push(event)),
    end: (message) => run(() => end(message)),
    result: () => run(result),
    [Symbol.asyncIterator]: () => {
      const iterator = run(iterate);
      const finish = iterator.return?.bind(iterator);
      const fail = iterator.throw?.bind(iterator);
      return {
        [Symbol.asyncIterator]() {
          return this;
        },
        next: (...args) => run(() => iterator.next(...args)),
        ...(finish ? { return: (value?: unknown) => run(() => finish(value)) } : {}),
        ...(fail ? { throw: (error?: unknown) => run(() => fail(error)) } : {}),
      };
    },
  };
  const completion = eventStreamCompletions.get(source);
  if (completion) {
    eventStreamCompletions.set(bound, completion);
  }
  return bound;
}

export class EventStream<T, R = T> implements AsyncIterable<T> {
  protected queue: (T | undefined)[] = [];
  private queueHead = 0;
  private waiting: ((value: IteratorResult<T>) => void)[] = [];
  protected done = false;
  private resultSettled = false;
  private finalResultPromise: Promise<R>;
  private resolveFinalResult!: (result: R) => void;
  private rejectFinalResult!: (error: Error) => void;
  private isComplete: (event: T) => boolean;
  private extractResult: (event: T) => R;

  constructor(isComplete: (event: T) => boolean, extractResult: (event: T) => R) {
    this.isComplete = isComplete;
    this.extractResult = extractResult;
    this.finalResultPromise = new Promise((resolve, reject) => {
      this.resolveFinalResult = resolve;
      this.rejectFinalResult = reject;
    });
    eventStreamCompletions.set(this, this.finalResultPromise);
  }

  push(event: T): void {
    if (this.done) {
      return;
    }

    if (this.isComplete(event)) {
      this.done = true;
      this.resultSettled = true;
      this.resolveFinalResult(this.extractResult(event));
    }

    const waiter = this.waiting.shift();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      this.queue.push(event);
    }
  }

  end(result?: R): void {
    this.done = true;
    if (result !== undefined) {
      this.resultSettled = true;
      this.resolveFinalResult(result);
    } else if (!this.resultSettled) {
      this.resultSettled = true;
      void this.finalResultPromise.catch(() => {});
      this.rejectFinalResult(
        new Error("event stream ended without a terminal event or final result"),
      );
    }
    for (const waiter of this.waiting) {
      waiter({ value: undefined, done: true });
    }
    this.waiting = [];
  }

  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    while (true) {
      if (this.queueHead < this.queue.length) {
        const event = this.queue[this.queueHead] as T;
        this.queue[this.queueHead] = undefined;
        this.queueHead += 1;
        if (this.queueHead >= 1024 && this.queueHead * 2 >= this.queue.length) {
          this.queue = this.queue.slice(this.queueHead);
          this.queueHead = 0;
        }
        yield event;
      } else if (this.done) {
        return;
      } else {
        const result = await new Promise<IteratorResult<T>>((resolve) => {
          this.waiting.push(resolve);
        });
        if (result.done) {
          return;
        }
        yield result.value;
      }
    }
  }

  result(): Promise<R> {
    return this.finalResultPromise;
  }
}

export class AssistantMessageEventStream
  extends EventStream<AssistantMessageEvent, AssistantMessage>
  implements AssistantMessageEventStreamContract
{
  private activeThinkingBlocks?: Set<ThinkingContent>;
  override push(
    input: AssistantMessageEvent,
    timing?:
      | number
      | { snapshotAt: number; provisional?: true }
      | {
          trackTextAppends: true | { held: number; length: number };
          snapshotAt?: number;
          provisional?: true;
        }
      | { toolAcceptance: { confirmed?: boolean } },
  ): void {
    let event = input;
    if (
      "buffered" in input &&
      input.buffered === true &&
      Object.prototype.propertyIsEnumerable.call(input, "buffered")
    ) {
      event = { ...input };
      copyAssistantEventTimes(input, event);
    }
    const toolEvent =
      !this.done &&
      (event.type === "toolcall_start" ||
        event.type === "toolcall_delta" ||
        event.type === "toolcall_end");
    const interested = toolEvent && (observedToolStreams.has(this) || toolInterest?.getStore());
    if (!this.done && !assistantEventTimes.has(event)) {
      if (typeof timing === "object" && "trackTextAppends" in timing) {
        recordAssistantEventSnapshot(
          event,
          timing.snapshotAt,
          timing.provisional,
          undefined,
          undefined,
          timing.trackTextAppends,
        );
      } else {
        const now = typeof timing === "number" ? timing : Date.now();
        const snapshot = typeof timing === "object" && "snapshotAt" in timing ? timing : undefined;
        assistantEventTimes.set(event, {
          order: ++arrivalOrder,
          toolPreview: toolEvent && !interested ? null : undefined,
          first: now,
          last: now,
          snapshotAt: snapshot?.snapshotAt,
          provisional: snapshot?.provisional,
          pendingOutput:
            typeof timing === "object" && "toolAcceptance" in timing
              ? timing.toolAcceptance
              : undefined,
        });
      }
    }
    if (toolEvent) {
      const observed = assistantEventTimes.get(event);
      if (observed && observed.toolPreview === undefined) {
        assistantEventTimes.set(event, {
          ...observed,
          toolPreview: interested
            ? captureToolPreview(event, typeof observed.pendingOutput === "object")
            : null,
        });
      }
    }
    if (!this.done && event.type === "text_delta" && !event.partial) {
      const previous = this.queue[this.queue.length - 1];
      if (
        previous?.type === "text_delta" &&
        !previous.partial &&
        previous.contentIndex === event.contentIndex
      ) {
        const first = previous.delta ? previous : event;
        const start = assistantEventTimes.get(first);
        const end = assistantEventTimes.get(event);
        const combined = { ...event, delta: previous.delta + event.delta };
        if (first.buffered) {
          markBuffered(combined);
        }
        if (start && end) {
          const tracking =
            start.trackTextAppends || end.trackTextAppends || start.liveAppend || end.liveAppend;
          const mixed = Boolean(previous.buffered) !== Boolean(event.buffered);
          const firstTracked = (tracking || mixed) && !start.pendingOutput;
          let liveAppend = start.liveAppend;
          if (
            (start.pendingOutput === "text" || firstTracked) &&
            !end.pendingOutput &&
            event.delta &&
            previous.delta
          ) {
            liveAppend ??= firstTracked
              ? textArrivals(start, previous.delta.length, previous.buffered)
              : undefined;
            if (end.liveAppend || end.firstTextLength) {
              const additions: LiveAppend[] = [];
              const incoming =
                end.liveAppend ?? textArrivals(end, event.delta.length, event.buffered);
              for (let part: LiveAppend | undefined = incoming; part; part = part.previous) {
                additions.push(part);
              }
              if (end.liveAppend && end.firstTextLength) {
                additions.push({
                  first: end.first,
                  order: end.order,
                  end: end.firstTextLength,
                  unverifiedText: end.unverifiedText,
                  snapshotAt: end.snapshotAt,
                  provisional: end.provisional,
                  buffered: event.buffered,
                  snapshotsSeen: end.snapshotsSeen,
                });
              }
              const prefix = previous.delta;
              for (const part of additions.toReversed()) {
                const project = part.project;
                liveAppend = {
                  ...part,
                  end: prefix.length + part.end,
                  possibleEnd:
                    part.possibleEnd === undefined ? undefined : prefix.length + part.possibleEnd,
                  releaseEnd:
                    part.releaseEnd === undefined ? undefined : prefix.length + part.releaseEnd,
                  project: project
                    ? () => {
                        const projection = project();
                        return {
                          text: prefix + projection.text,
                          end: prefix.length + projection.end,
                        };
                      }
                    : undefined,
                  previous: liveAppend,
                };
              }
            } else {
              liveAppend = {
                first: end.first,
                order: end.order,
                buffered: event.buffered,
                unverifiedText: end.unverifiedText,
                snapshotAt: end.snapshotAt,
                provisional: end.provisional,
                end: combined.delta.length,
                snapshotsSeen: end.snapshotsSeen,
                previous: liveAppend,
              };
            }
          }
          assistantEventTimes.set(combined, {
            first: start.first,
            order: start.order,
            lastOrder: end.lastOrder ?? end.order,
            last: end.last,
            bufferedTail: event.buffered,
            unverifiedTail:
              !liveAppend &&
              (end.unverifiedText ||
                start.firstTextLength !== undefined ||
                end.firstTextLength !== undefined)
                ? true
                : undefined,
            unverifiedText: start.unverifiedText,
            firstTextLength:
              liveAppend && !start.liveAppend
                ? firstTracked
                  ? 0
                  : previous.delta.length
                : (start.firstTextLength ?? first.delta.length),
            liveAppend,
            pendingOutput: start.pendingOutput,
            snapshotsSeen: start.snapshotsSeen,
            snapshotAt: start.snapshotAt,
            trailingSnapshotAt:
              start.trailingSnapshotAt ?? end.snapshotAt ?? end.trailingSnapshotAt,
            provisional:
              start.snapshotAt !== undefined || start.trailingSnapshotAt !== undefined
                ? start.provisional
                : end.provisional,
          });
        }
        this.queue[this.queue.length - 1] = combined;
        return;
      }
    }
    if (event.type === "thinking_delta" || event.type === "thinking_end") {
      const block = event.partial.content[event.contentIndex];
      if (block?.type === "thinking") {
        if (this.done || event.type === "thinking_end") {
          thinkingAppends.delete(block);
          this.activeThinkingBlocks?.delete(block);
        } else if (thinkingAppends.has(block)) {
          (this.activeThinkingBlocks ??= new Set()).add(block);
        }
      }
    }
    if (event.type === "done" || event.type === "error") {
      this.clearThinkingAppends(event.type === "done" ? event.message : event.error);
    }
    super.push(event);
  }

  override end(result?: AssistantMessage): void {
    this.clearThinkingAppends(result);
    super.end(result);
  }

  private clearThinkingAppends(message?: AssistantMessage): void {
    for (const block of message?.content ?? []) {
      if (block.type === "thinking") {
        thinkingAppends.delete(block);
      }
    }
    for (const block of this.activeThinkingBlocks ?? []) {
      thinkingAppends.delete(block);
    }
    this.activeThinkingBlocks = undefined;
  }

  constructor() {
    super(
      (event) => event.type === "done" || event.type === "error",
      (event) => {
        if (event.type === "done") {
          return event.message;
        } else if (event.type === "error") {
          return event.error;
        }
        throw new Error("Unexpected event type for final result");
      },
    );
    if (toolInterest?.getStore()) {
      observeStreamToolPreviews(this);
    }
  }
}

export function createAssistantMessageEventStream(): AssistantMessageEventStream {
  return new AssistantMessageEventStream();
}
