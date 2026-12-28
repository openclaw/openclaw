import { stableStringify } from "@openclaw/normalization-core/stable-stringify";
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
type TextProjection = { text: string; end: number };
type LiveAppend = {
  first: number;
  end: number;
  releaseEnd?: number;
  project?: () => TextProjection;
  buffered?: boolean;
  possibleEnd?: number;
  snapshotsSeen?: number;
  previous?: LiveAppend;
};

type AssistantEventTiming = {
  first: number;
  last: number;
  firstTextLength?: number;
  singleLiveTail?: boolean;
  trackTextAppends?: boolean;
  liveAppend?: LiveAppend;
  snapshotAt?: number;
  snapshotsSeen?: number;
  trailingSnapshotAt?: number;
  provisional?: true;
  pendingOutput?: "text" | "tool" | { confirmed?: boolean };
};
const assistantEventTimes = new WeakMap<object, AssistantEventTiming>();

function textArrivals(times: AssistantEventTiming, length: number, buffered?: boolean): LiveAppend {
  const end = times.firstTextLength ?? length;
  const first = { first: times.first, buffered, end, snapshotsSeen: times.snapshotsSeen };
  return end < length
    ? { first: times.last, end: length, buffered: !times.singleLiveTail, previous: first }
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
    snapshotAt: times.snapshotAt ?? times.trailingSnapshotAt,
    snapshotsSeen: times.snapshotsSeen,
    provisional: times.provisional,
    pendingOutput: times.pendingOutput,
  };
}

export function getAssistantEventTimes(event: object) {
  return assistantEventTimes.get(event);
}

export function prepareAssistantTextProjection(event: Record<string, unknown>) {
  const times = assistantEventTimes.get(event);
  if (
    !times?.firstTextLength ||
    times.liveAppend ||
    times.pendingOutput ||
    typeof event.delta !== "string" ||
    times.firstTextLength >= event.delta.length
  ) {
    return times;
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
  assistantEventTimes.set(event, {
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
            first: now,
            end: trackTextAppends.length,
            previous: {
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
        buffered: unproven || part.buffered,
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
        pendingOutput: length ? times.pendingOutput : undefined,
        firstTextLength: length,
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

export function copyAssistantEventTimes(
  source: object,
  target: Record<string, unknown>,
  replayed = false,
): void {
  const buffered = replayed && typeof target.delta === "string";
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
  const times = assistantEventTimes.get(source);
  if (times) {
    assistantEventTimes.set(target, buffered ? replayTiming(times) : times);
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

type ToolPreview = {
  id: string;
  name: string;
  raw: string;
  prefix: string;
  fragment: boolean;
  fragments?: { end: number; decision: { confirmed?: boolean } }[];
  decision: { confirmed?: boolean };
};

function confirmRetainedValues(preview: ToolPreview, text: string) {
  const fragments = preview.fragments;
  if (!fragments || !text.startsWith(preview.prefix)) {
    return;
  }
  const value = preview.prefix + preview.raw;
  let common = preview.prefix.length;
  while (common < value.length && value[common] === text[common]) {
    common++;
  }
  let index = 0;
  const tokens = /"(?:[^"\\]|\\.)*"(\s*:)?|true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/gu;
  for (const token of text.matchAll(tokens)) {
    if (token.index >= common) {
      break;
    }
    if (token[1]) {
      continue;
    }
    const quote = token[0].startsWith('"') ? 1 : 0;
    const start = Math.max(preview.prefix.length, token.index + quote);
    const end = token.index + token[0].length - quote;
    if (start >= end) {
      continue;
    }
    while (index < fragments.length) {
      const part = fragments[index];
      if (!part || part.end > common) {
        return;
      }
      const previousEnd = fragments[index - 1]?.end ?? preview.prefix.length;
      if (previousEnd >= end) {
        break;
      }
      if (part.end > start) {
        part.decision.confirmed = true;
      }
      index++;
    }
  }
}

function setPreviewDecision(preview: ToolPreview, confirmed: boolean) {
  preview.decision.confirmed = confirmed;
  for (const part of preview.fragments ?? []) {
    part.decision.confirmed = confirmed;
  }
}

function settlePreview(preview: ToolPreview, tool: ToolCall | undefined) {
  setPreviewDecision(preview, false);
  if (!tool || tool.id !== preview.id || tool.name !== preview.name || !preview.raw.trim()) {
    return;
  }
  try {
    if (!preview.fragment) {
      setPreviewDecision(preview, preview.raw === stableStringify(tool.arguments));
      return;
    }
    const value = preview.prefix + preview.raw;
    const encoded = JSON.stringify(tool.arguments);
    if (encoded.startsWith(value)) {
      setPreviewDecision(preview, true);
      return;
    }
    const sameArguments = (raw: string) => {
      try {
        const parsed: unknown = JSON.parse(raw);
        return stableStringify(parsed) === stableStringify(tool.arguments);
      } catch {
        return false;
      }
    };
    const signature = tool.argumentsSignature;
    const raw =
      signature?.value === encoded && sameArguments(signature.raw) ? signature.raw : undefined;
    if (raw?.startsWith(value) || sameArguments(value)) {
      setPreviewDecision(preview, true);
      return;
    }
    confirmRetainedValues(preview, encoded);
    if (raw) {
      confirmRetainedValues(preview, raw);
    }
  } catch {
    setPreviewDecision(preview, false);
  }
}

export class AssistantMessageEventStream
  extends EventStream<AssistantMessageEvent, AssistantMessage>
  implements AssistantMessageEventStreamContract
{
  private activeThinkingBlocks?: Set<ThinkingContent>;
  private pendingTools?: Map<number, { seed?: ToolPreview; live?: ToolPreview; end?: ToolPreview }>;

  private toolPreview(event: AssistantMessageEvent) {
    if (
      event.type !== "toolcall_delta" &&
      event.type !== "toolcall_start" &&
      event.type !== "toolcall_end"
    ) {
      return undefined;
    }
    if (
      event.type === "toolcall_end" &&
      !this.pendingTools?.has(event.contentIndex) &&
      assistantEventTimes.get(event)?.snapshotAt === undefined
    ) {
      return undefined;
    }
    const block =
      event.type === "toolcall_end" ? event.toolCall : event.partial.content[event.contentIndex];
    if (
      block?.type !== "toolCall" ||
      (event.type === "toolcall_start" && !event.buffered && !block.partialJson)
    ) {
      return undefined;
    }
    const tools = (this.pendingTools ??= new Map());
    const pending = tools.get(event.contentIndex) ?? {};
    tools.set(event.contentIndex, pending);
    const key =
      event.type === "toolcall_start" ? "seed" : event.type === "toolcall_end" ? "end" : "live";
    let preview = pending[key];
    if (!preview || preview.id !== block.id || preview.name !== block.name) {
      if (preview) {
        setPreviewDecision(preview, false);
      }
      const seed = pending.seed;
      const prefix =
        event.type === "toolcall_delta" &&
        seed?.id === block.id &&
        seed.name === block.name &&
        seed.fragment &&
        block.partialJson !== event.delta
          ? seed.raw
          : "";
      preview = {
        id: block.id,
        name: block.name,
        raw: "",
        prefix,
        fragment: event.type === "toolcall_delta",
        decision: {},
      };
      pending[key] = preview;
    }
    if (event.type === "toolcall_delta") {
      preview.raw += event.delta;
      if (!event.delta.trim()) {
        return preview.decision;
      }
      const fragments = (preview.fragments ??= []);
      const decision = fragments.length ? {} : preview.decision;
      fragments.push({ end: preview.prefix.length + preview.raw.length, decision });
      return decision;
    }
    try {
      const fragment = event.type === "toolcall_start" ? block.partialJson : undefined;
      preview.fragment = Boolean(fragment);
      preview.raw = fragment || stableStringify(block.arguments);
    } catch {
      preview.decision.confirmed = false;
    }
    return event.type === "toolcall_start" && !event.buffered ? undefined : preview.decision;
  }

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
    if (
      !this.done &&
      (event.type === "toolcall_start" ||
        event.type === "toolcall_delta" ||
        event.type === "toolcall_end")
    ) {
      const observed = assistantEventTimes.get(event);
      if (observed && !observed.pendingOutput) {
        const pendingOutput = this.toolPreview(event);
        if (pendingOutput) {
          assistantEventTimes.set(event, { ...observed, pendingOutput });
        }
      }
    } else if (
      !this.done &&
      this.pendingTools &&
      (event.type === "error" || event.type === "done" || event.type === "start")
    ) {
      this.settleToolPreviews(event.type === "done" ? event.message : undefined);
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
          const firstTracked = tracking && !start.pendingOutput;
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
                  end: end.firstTextLength,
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
                buffered: event.buffered,
                end: combined.delta.length,
                snapshotsSeen: end.snapshotsSeen,
                previous: liveAppend,
              };
            }
          }
          assistantEventTimes.set(combined, {
            first: start.first,
            last: end.last,
            singleLiveTail:
              !liveAppend &&
              start.firstTextLength === undefined &&
              end.firstTextLength === undefined &&
              !event.buffered,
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

  private settleToolPreviews(result?: AssistantMessage) {
    if (!this.pendingTools) {
      return;
    }
    for (const [index, pending] of this.pendingTools) {
      const retained = result?.content[index];
      const accepted =
        retained?.type === "toolCall" &&
        (result?.stopReason === "toolUse" ||
          ((result?.stopReason === "stop" || result?.stopReason === "length") &&
            retained.async === true))
          ? retained
          : undefined;
      for (const preview of [pending.seed, pending.live, pending.end]) {
        if (preview) {
          settlePreview(preview, accepted);
        }
      }
    }
    this.pendingTools = undefined;
  }

  override end(result?: AssistantMessage): void {
    if (result) {
      this.settleToolPreviews(result);
    }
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
  }
}

export function createAssistantMessageEventStream(): AssistantMessageEventStream {
  return new AssistantMessageEventStream();
}
