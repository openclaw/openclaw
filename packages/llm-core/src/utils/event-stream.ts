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

type StreamTimingContext = () => { observeOutputTiming?: boolean } | undefined;
const streamStateKey = Symbol.for("openclaw.llmCore.streamTiming");
function createStreamState(readTimingContext?: StreamTimingContext) {
  return {
    eventStreamCompletions: new WeakMap<
      object,
      {
        result: Promise<unknown>;
        pending?: () => readonly (AssistantMessageEvent | undefined)[];
        observe?: (event: AssistantMessageEvent) => void;
        endedAt?: number;
      }
    >(),
    streamInterest: new WeakMap<object, { enabled?: boolean }>(),
    assistantEventTimes: new WeakMap<object, StoredTiming | undefined>(),
    readTimingContext,
    arrivalOrder: 0,
  };
}
const scope: typeof globalThis & { [streamStateKey]?: ReturnType<typeof createStreamState> } =
  globalThis;
const streamState = (scope[streamStateKey] ??= createStreamState());
const { eventStreamCompletions, streamInterest, assistantEventTimes } = streamState;

export function bindStreamTimingContext(read: StreamTimingContext) {
  streamState.readTimingContext = read;
}

function streamTimingState(stream: object) {
  let state = streamInterest.get(stream);
  if (!state) {
    state = {};
    streamInterest.set(stream, state);
  }
  return state;
}

export function setStreamTimingInterest(stream: object, enabled: boolean) {
  streamTimingState(stream).enabled ||= enabled;
}

export function getStreamTimingInterest(stream: object) {
  return (
    streamInterest.get(stream)?.enabled ?? streamState.readTimingContext?.()?.observeOutputTiming
  );
}

export function shareStreamTimingInterest(source: object, target: object) {
  const state = streamTimingState(source);
  const targetInterest = streamInterest.get(target)?.enabled;
  if (targetInterest !== undefined) {
    state.enabled ||= targetInterest;
  }
  streamInterest.set(target, state);
}

export function captureStreamToolTiming(stream: object, requested: boolean | undefined) {
  if (requested !== undefined) {
    setStreamTimingInterest(stream, requested);
  }
  return {
    projectEventTiming: copyAssistantEventTimes,
    captureQueuedEvent: (source: Record<string, unknown>) =>
      createQueueCapture(source, getStreamTimingInterest(stream)),
  };
}

function captureToolPreview(
  event: Extract<
    AssistantMessageEvent,
    { type: "toolcall_start" | "toolcall_delta" | "toolcall_end" }
  >,
  identityOnly: boolean,
): ToolCall | null {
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
type TextProjection = { text: string; end: number; arrival?: TextArrival; copiedEnd?: number };
export type AssistantTextSlice = {
  end: number;
  owner: number;
  requiredFrom?: number;
  requiredTo?: number;
  available?: number[];
};
type TextArrival = {
  pendingOutput?: "text" | "tool" | { confirmed?: boolean };
  replayGroup?: object;
  first: number;
  order: number;
  unverifiedText?: true;
  buffered?: boolean;
  snapshotAt?: number;
  provisional?: true;
  snapshotsSeen?: number;
};
type TextRelease = {
  held: number;
  length: number;
  deliveryOnly?: boolean;
  trimmedSuffix?: boolean;
};
type TextAppend = TextArrival & {
  end: number;
  reconstructed?: true;
  releaseEnd?: number;
  trimmedRelease?: number;
  project?: () => TextProjection;
  previous?: TextAppend;
};

type ToolArrival = {
  visible: boolean;
  start: number;
  end: number;
  timing: AssistantEventTiming;
  buffered: boolean;
};
type AssistantEventTiming = TextArrival & {
  toolArrivals?: ToolArrival[];
  last: number;
  toolPreview?: ToolCall | null;
  lastOrder?: number;
  firstTextLength?: number;
  tail?: TextArrival;
  trackTextAppends?: boolean | "deferred";
  compactText?: boolean;
  textAppends?: TextAppend;
  deferredText?:
    | (() => AssistantEventTiming)
    | { left: AssistantEventTiming; join: (left: AssistantEventTiming) => AssistantEventTiming };
};
type StoredTiming = AssistantEventTiming | (() => AssistantEventTiming | undefined);

function materializeTiming(input: AssistantEventTiming): AssistantEventTiming {
  if (!input.deferredText) {
    return input;
  }
  const joins: ((left: AssistantEventTiming) => AssistantEventTiming)[] = [];
  let current = input;
  while (current.deferredText && typeof current.deferredText !== "function") {
    joins.push(current.deferredText.join);
    current = current.deferredText.left;
  }
  let resolved = current.deferredText?.() ?? current;
  for (const join of joins.toReversed()) {
    resolved = join(resolved);
  }
  return resolved;
}

function peekAssistantTiming(event: object) {
  const timing = assistantEventTimes.get(event);
  return typeof timing === "function" ? undefined : timing;
}

function readStoredTiming(timing: StoredTiming | undefined) {
  return typeof timing === "function" ? timing() : timing;
}

function resolveAssistantTiming(event: object, stored = assistantEventTimes.get(event)) {
  const timing = readStoredTiming(stored);
  const resolved = timing && materializeTiming(timing);
  if (resolved !== stored) {
    assistantEventTimes.set(event, resolved);
  }
  return resolved;
}

function orderedAppends(tail: TextAppend | undefined): TextAppend[] {
  const parts: TextAppend[] = [];
  for (let part = tail; part; part = part.previous) {
    parts.push(part);
  }
  return parts.toReversed();
}

function combineTextTiming(
  start: AssistantEventTiming,
  end: AssistantEventTiming,
  prefix: string,
  suffix: string,
  prefixBuffered?: boolean,
  suffixBuffered?: boolean,
): AssistantEventTiming {
  const suffixLength = suffix.length;
  const latest = start.last > end.last ? start : end;
  const leadingBlank =
    start.compactText ||
    ((start.firstTextLength ?? prefix.length) === prefix.length && !/\S/u.test(prefix));
  const trackTextAppends =
    start.trackTextAppends === true ||
    end.trackTextAppends === true ||
    start.trackTextAppends ||
    end.trackTextAppends;
  const tracking =
    trackTextAppends ||
    (start.textAppends && !start.compactText) ||
    end.textAppends ||
    start.pendingOutput ||
    end.pendingOutput ||
    start.snapshotAt !== undefined ||
    end.snapshotAt !== undefined ||
    Boolean(prefixBuffered) !== Boolean(suffixBuffered);
  const compactText =
    leadingBlank &&
    !tracking &&
    !end.firstTextLength &&
    !start.deferredText &&
    !end.deferredText &&
    !start.replayGroup &&
    !end.replayGroup;
  let textAppends = start.textAppends;
  if (compactText && suffixLength) {
    const previous = textAppends ?? textArrivals(start, prefix.length, prefixBuffered);
    const length = prefix.length + suffixLength;
    if (!previous.previous && !/\S/u.test(suffix)) {
      textAppends = { ...unverifiedArrival(latest, prefixBuffered), end: length };
    } else if (previous.previous?.previous) {
      textAppends = {
        ...unverifiedArrival(latest, suffixBuffered),
        end: length,
        previous: previous.previous,
      };
    } else {
      textAppends = { ...textArrival(end, suffixBuffered), end: length, previous };
    }
  } else if ((tracking || leadingBlank) && suffixLength) {
    textAppends ??= textArrivals(
      start,
      prefix.length,
      prefixBuffered,
      end.trackTextAppends === true ? undefined : true,
    );
    if (end.textAppends || end.firstTextLength) {
      const incoming = end.textAppends ?? textArrivals(end, suffixLength, suffixBuffered);
      for (const part of orderedAppends(incoming)) {
        const project = part.project;
        textAppends = {
          ...part,
          end: prefix.length + part.end,
          releaseEnd: part.releaseEnd === undefined ? undefined : prefix.length + part.releaseEnd,
          project: project
            ? () => {
                const projection = project();
                return {
                  ...projection,
                  copiedEnd:
                    projection.copiedEnd === undefined
                      ? undefined
                      : prefix.length + projection.copiedEnd,
                  text: prefix + projection.text,
                  end: prefix.length + projection.end,
                };
              }
            : undefined,
          previous: textAppends,
        };
      }
    } else {
      const snapshotOnly =
        !start.replayGroup &&
        start.textAppends &&
        !start.trackTextAppends &&
        !end.trackTextAppends &&
        !start.pendingOutput &&
        !end.pendingOutput &&
        end.snapshotAt === undefined &&
        (start.snapshotAt !== undefined || start.textAppends.snapshotAt !== undefined);
      textAppends = {
        ...textArrival(end, suffixBuffered),
        unverifiedText: snapshotOnly ? true : end.unverifiedText,
        end: prefix.length + suffixLength,
        previous: textAppends,
      };
    }
  }
  const firstBuffered = prefix ? prefixBuffered : suffixBuffered;
  const combined: AssistantEventTiming = {
    ...textArrival(start, firstBuffered),
    lastOrder: latest.lastOrder ?? latest.order,
    last: latest.last,
    compactText,
    trackTextAppends: trackTextAppends || (leadingBlank && !compactText ? "deferred" : undefined),
    tail: textAppends
      ? undefined
      : start.firstTextLength !== undefined || end.firstTextLength !== undefined
        ? unverifiedArrival(latest, suffixBuffered)
        : textArrival(end, suffixBuffered),
    firstTextLength: textAppends ? 0 : (start.firstTextLength ?? (prefix.length || suffixLength)),
    textAppends,
  };
  if (start.deferredText || end.deferredText) {
    combined.deferredText = {
      left: start,
      join: (left) =>
        combineTextTiming(
          left,
          materializeTiming(end),
          prefix,
          suffix,
          prefixBuffered,
          suffixBuffered,
        ),
    };
  }
  return combined;
}

function textArrival(times: TextArrival, buffered = times.buffered): TextArrival {
  const { first, order, unverifiedText, snapshotAt, provisional, snapshotsSeen, replayGroup } =
    times;
  return {
    first,
    order,
    buffered,
    unverifiedText,
    snapshotAt,
    provisional,
    snapshotsSeen,
    replayGroup,
    pendingOutput: times.pendingOutput,
  };
}

function unverifiedArrival(times: AssistantEventTiming, buffered?: boolean): TextArrival {
  return {
    first: times.last,
    order: times.lastOrder ?? times.order,
    unverifiedText: true,
    buffered,
    snapshotsSeen: times.snapshotsSeen,
  };
}

function textArrivals(
  times: AssistantEventTiming,
  length: number,
  buffered?: boolean,
  reconstructed?: true,
): TextAppend {
  const end = times.firstTextLength ?? length;
  const first = { ...textArrival(times, buffered), end };
  return end < length && times.tail
    ? { ...times.tail, end: length, reconstructed, previous: first }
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
  if (times.deferredText) {
    const raw = { ...times, deferredText: undefined };
    return { ...replayTiming(raw), deferredText: () => replayTiming(materializeTiming(times)) };
  }
  const replayGroup = {};
  const first = times.last;
  const order = times.lastOrder ?? times.order;
  let textAppends: TextAppend | undefined;
  for (const part of orderedAppends(times.textAppends)) {
    const project = part.project;
    textAppends = {
      ...part,
      first,
      order,
      project:
        project && part.snapshotAt !== undefined
          ? () => {
              const verified = project();
              return verified.arrival
                ? {
                    ...verified,
                    arrival: { ...verified.arrival, first, order, buffered: true, replayGroup },
                  }
                : verified;
            }
          : undefined,
      buffered: true,
      replayGroup,
      previous: textAppends,
    };
  }
  return {
    ...textArrival(times, true),
    first,
    last: first,
    order,
    replayGroup,
    trackTextAppends: times.trackTextAppends,
    ...(textAppends ? { textAppends, firstTextLength: times.firstTextLength } : {}),
  };
}

function releaseStart(part: TextAppend) {
  if (part.trimmedRelease !== undefined) {
    for (
      let prior = part.previous;
      prior?.trimmedRelease === part.trimmedRelease;
      prior = prior.previous
    ) {
      if (prior.buffered) {
        return prior;
      }
    }
  }
  return part;
}

function firstVisibleAppend(
  event: object,
  times: AssistantEventTiming | undefined,
  mode: "visible" | "settled" | "live" = "visible",
) {
  if (!times?.textAppends || !("delta" in event) || typeof event.delta !== "string") {
    return undefined;
  }
  const offset = event.delta.search(/\S/u);
  if (offset < 0 || (mode === "visible" && offset === 0)) {
    return undefined;
  }
  let first: TextAppend | undefined;
  for (
    let part: TextAppend | undefined = times.textAppends;
    part && part.end > offset;
    part = part.previous
  ) {
    if (
      mode === "visible" ||
      (!part.pendingOutput &&
        (mode !== "live" || (!part.unverifiedText && !releaseStart(part).buffered)) &&
        /\S/u.test(event.delta.slice(part.previous?.end ?? 0, part.end)))
    ) {
      first = part;
    }
  }
  return first && (mode !== "visible" || first.previous) ? releaseStart(first) : undefined;
}

export function getAssistantEventTimes(
  event: object,
  observeTiming = true,
):
  | (AssistantEventTiming & {
      pendingSnapshotAt?: number;
      settledText?: TextArrival;
      liveTextAt?: number;
    })
  | undefined {
  if (!observeTiming) {
    return peekAssistantTiming(event);
  }
  const raw = resolveAssistantTiming(event);
  if (!raw) {
    return undefined;
  }
  const visible = firstVisibleAppend(event, raw);
  const selected = visible ? { ...raw, ...textArrival(visible, Boolean(visible.buffered)) } : raw;
  const settledText =
    selected.pendingOutput === "text" ? firstVisibleAppend(event, selected, "settled") : undefined;
  const first = settledText ?? selected;
  const liveTextAt =
    first.buffered || first.unverifiedText || ("buffered" in event && event.buffered === true)
      ? firstVisibleAppend(event, selected, "live")?.first
      : undefined;
  const times =
    settledText || liveTextAt !== undefined ? { ...selected, settledText, liveTextAt } : selected;
  if (!times.replayGroup || !times.textAppends) {
    if (times.pendingOutput === "text" && times.snapshotAt !== undefined && !times.provisional) {
      return { ...times, pendingSnapshotAt: times.snapshotAt, snapshotAt: undefined };
    }
    return times;
  }
  const candidates: TextAppend[] = [];
  for (let part: TextAppend | undefined = times.textAppends; part; part = part.previous) {
    if (
      part.replayGroup === times.replayGroup &&
      part.snapshotAt !== undefined &&
      !part.unverifiedText
    ) {
      candidates.push(part);
    }
  }
  const ordered = candidates.toSorted(
    (a, b) =>
      Number(Boolean(a.provisional)) - Number(Boolean(b.provisional)) ||
      (a.snapshotAt ?? Infinity) - (b.snapshotAt ?? Infinity),
  );
  let pendingSnapshotAt: number | undefined;
  let origin: TextArrival | undefined;
  for (const part of ordered) {
    if (pendingSnapshotAt !== undefined && part.pendingOutput === "text" && !part.provisional) {
      continue;
    }
    const proof = part.project?.();
    const verified = proof?.arrival ?? part;
    const start = part.previous?.end ?? times.firstTextLength ?? 0;
    const end = Math.min(part.end, proof?.end ?? part.end);
    if (
      verified.snapshotAt === undefined ||
      verified.unverifiedText ||
      end <= start ||
      ("delta" in event &&
        typeof event.delta === "string" &&
        !/\S/u.test(event.delta.slice(start, end)))
    ) {
      continue;
    }
    if (verified.pendingOutput === "text" && !verified.provisional) {
      pendingSnapshotAt = Math.min(pendingSnapshotAt ?? verified.snapshotAt, verified.snapshotAt);
    } else {
      origin = verified;
      break;
    }
  }
  return {
    ...times,
    pendingSnapshotAt,
    snapshotAt: origin?.snapshotAt,
    snapshotsSeen: origin?.snapshotsSeen ?? times.snapshotsSeen,
    provisional: origin?.provisional,
  };
}

function prepareAssistantTextProjection(
  event: Record<string, unknown>,
  times: AssistantEventTiming,
  observeTiming: boolean,
  defer: (source: object) => () => object,
): AssistantEventTiming {
  const delta = event.delta;
  if ((times.firstTextLength === undefined && !times.deferredText) || typeof delta !== "string") {
    return times;
  }
  if (!observeTiming && times.trackTextAppends !== true) {
    let deferredText: AssistantEventTiming["deferredText"];
    if (times.deferredText || (times.firstTextLength ?? 0) < delta.length) {
      const original = { type: "text_delta", delta };
      copyAssistantEventTimes(event, original);
      const project = defer(original);
      let resolved: AssistantEventTiming | undefined;
      deferredText = () =>
        (resolved ??= peekAssistantTiming(project()) ?? { ...times, deferredText: undefined });
    }
    for (let part = times.textAppends; part; part = part.previous) {
      if (
        Boolean(part.buffered) !== Boolean(event.buffered) ||
        part.pendingOutput !== times.pendingOutput
      ) {
        return deferredText ? { ...times, deferredText } : times;
      }
    }
    const arrival =
      (times.firstTextLength ?? 0) < delta.length ? unverifiedArrival(times) : textArrival(times);
    return {
      ...arrival,
      last: times.last,
      lastOrder: times.lastOrder,
      pendingOutput: times.pendingOutput,
      deferredText,
    };
  }
  if (
    times.textAppends ||
    !times.firstTextLength ||
    times.pendingOutput ||
    times.firstTextLength >= delta.length
  ) {
    return times;
  }
  return {
    ...times,
    firstTextLength: 0,
    textAppends: textArrivals(times, delta.length, event.buffered === true),
  };
}

export function recordAssistantToolSnapshot(
  stream: object,
  event: object,
  acceptance: { confirmed?: boolean } | undefined,
): void {
  if (getStreamTimingInterest(stream) !== false) {
    recordAssistantEventSnapshot(event, undefined, true, acceptance);
  }
}

export function recordAssistantEventSnapshot(
  event: object,
  snapshotAt: number | undefined,
  provisional = false,
  pendingOutput?: AssistantEventTiming["pendingOutput"],
  snapshotsSeen?: number,
  trackTextAppends: boolean | TextRelease | "deferred" = false,
): void {
  const now = Date.now();
  const order = ++streamState.arrivalOrder;
  const arrival: TextArrival = {
    order,
    first: now,
    snapshotAt,
    snapshotsSeen,
    provisional: provisional || undefined,
  };
  const release = typeof trackTextAppends === "object" ? trackTextAppends : undefined;
  const trimmedRelease = release?.trimmedSuffix ? order : undefined;
  assistantEventTimes.set(event, {
    ...arrival,
    last: now,
    pendingOutput,
    trackTextAppends:
      typeof trackTextAppends === "object" ? !trackTextAppends.deliveryOnly : trackTextAppends,
    ...(release
      ? {
          firstTextLength: 0,
          textAppends: {
            order,
            first: now,
            snapshotsSeen,
            end: release.length,
            trimmedRelease,
            previous: {
              ...arrival,
              end: release.held,
              buffered: true,
              releaseEnd: release.length,
              trimmedRelease,
            },
          },
        }
      : {}),
  });
}

type PrefixProjection = (
  sourceEnd: number,
  outputStart: number,
  sourceStart: number,
  standalone?: string,
  reconstructed?: boolean,
) => TextProjection;

export function assistantTextProjection(
  event: Record<string, unknown>,
  observeTiming: boolean,
  defer: (source: object) => () => object,
) {
  const stored = assistantEventTimes.get(event);
  if (!stored) {
    return undefined;
  }
  const raw = typeof stored === "function" ? undefined : stored;
  const input =
    observeTiming || raw?.trackTextAppends === true ? resolveAssistantTiming(event, stored) : raw;
  if (!input) {
    return undefined;
  }
  const timing = prepareAssistantTextProjection(event, input, observeTiming, defer);
  if (timing !== input) {
    assistantEventTimes.set(event, timing);
  }
  const originals = timing.textAppends && orderedAppends(timing.textAppends);
  return {
    length: timing.firstTextLength,
    detailed: observeTiming || timing.trackTextAppends === true,
    arrivals: originals?.map(({ end }, owner) => ({ end, owner })),
    finish(length: number, slices?: AssistantTextSlice[], project?: PrefixProjection) {
      updateAssistantTextPrefix(event, timing, length, originals, slices, project);
    },
  };
}

function updateAssistantTextPrefix(
  event: Record<string, unknown>,
  times: AssistantEventTiming,
  length: number,
  originals?: TextAppend[],
  slices?: AssistantTextSlice[],
  projectPrefix?: PrefixProjection,
) {
  if (event.delta === "") {
    assistantEventTimes.set(event, { ...unverifiedArrival(times), last: times.last });
    return;
  }
  if (times.firstTextLength === undefined) {
    return;
  }
  if (originals && slices) {
    const nextLive: number[] = [];
    let liveIndex = Infinity;
    for (let i = originals.length - 1; i >= 0; i--) {
      nextLive[i] = liveIndex;
      if (!originals[i]?.pendingOutput) {
        liveIndex = i;
      }
    }

    const delta = typeof event.delta === "string" ? event.delta : "";
    const visibleOffset = delta.search(/\S/u);
    let live: TextAppend | undefined;
    let first: TextAppend | undefined;
    let foundLive = false;
    for (const [i, { end, owner, available, requiredFrom, requiredTo }] of slices.entries()) {
      const part = originals[owner];
      const start = slices[i - 1]?.end ?? 0;
      if (!part || end <= start) {
        continue;
      }
      const sourceStart = part.previous?.end ?? times.firstTextLength;
      const includesLive =
        part.pendingOutput === "text" && (nextLive[owner] ?? Infinity) <= (requiredTo ?? owner);
      const availableBy = (index: number, firstAt: number) => {
        for (let j = requiredFrom ?? owner; j < index; j++) {
          const prerequisite = originals[j];
          if (prerequisite && prerequisite.first > firstAt) {
            return false;
          }
        }
        return true;
      };
      const projectThrough = projectPrefix
        ? (candidate: TextAppend): TextProjection => {
            const prior = candidate.project?.();
            const result = projectPrefix(
              prior?.end ?? candidate.releaseEnd ?? candidate.end,
              start,
              sourceStart,
              prior?.text,
              candidate.reconstructed,
            );
            return prior?.arrival ? { ...result, arrival: prior.arrival } : result;
          }
        : undefined;
      const sharesEarlierOutput = (
        earlier: TextProjection,
        later: TextProjection,
        offset: number,
      ) =>
        later.copiedEnd !== undefined &&
        (earlier.end > offset || later.copiedEnd < later.text.length) &&
        later.copiedEnd > offset &&
        earlier.text.startsWith(later.text.slice(offset, later.copiedEnd), offset);
      const complete = (offset: number, origin: TextArrival): TextProjection | undefined => {
        if (available === undefined || !projectThrough) {
          return undefined;
        }
        for (const index of available) {
          const completed = originals[index];
          if (!completed || completed.pendingOutput) {
            continue;
          }
          const candidate = projectThrough(completed);
          const evidence = candidate.arrival ?? completed;
          if (candidate.end <= offset || evidence.first < origin.first) {
            continue;
          }
          if (!availableBy(index, evidence.first)) {
            continue;
          }
          return {
            ...candidate,
            arrival: {
              ...textArrival(origin),
              first: evidence.first,
              order: evidence.order,
              unverifiedText:
                evidence.buffered ||
                evidence.unverifiedText ||
                (end === offset + 1 && (candidate.text.codePointAt(offset) ?? 0) > 0xffff)
                  ? true
                  : origin.unverifiedText,
              snapshotAt: undefined,
              provisional: undefined,
            },
          };
        }
        return undefined;
      };
      const project = projectThrough
        ? (): TextProjection => {
            const projected = projectThrough(part);
            const arrival = projected.arrival ?? part;
            if (projected.end > start && availableBy(owner, arrival.first)) {
              if (
                part.previous &&
                part.previous.order !== part.order &&
                requiredFrom !== undefined &&
                requiredFrom < owner &&
                sharesEarlierOutput(projectThrough(part.previous), projected, start)
              ) {
                return { ...projected, arrival: { ...textArrival(arrival), unverifiedText: true } };
              }
              return projected;
            }
            return complete(start, arrival) ?? { ...projected, end: 0 };
          }
        : undefined;
      let proof =
        (!first || (!foundLive && !part.pendingOutput)) && /\S/u.test(delta.slice(start, end))
          ? project?.()
          : undefined;
      let arrival = proof?.arrival ?? textArrival(part);
      let offset = start;
      const retain = (limit: number, projection?: TextProjection) => {
        const suppliedByLive =
          includesLive && (arrival.unverifiedText || arrival.order !== part.order);
        const pendingOutput = suppliedByLive ? undefined : part.pendingOutput;
        foundLive ||= !pendingOutput && /\S/u.test(delta.slice(offset, limit));
        live = {
          ...arrival,
          replayGroup: part.replayGroup,
          reconstructed: part.reconstructed,
          trimmedRelease: part.trimmedRelease,
          pendingOutput,
          end: limit,
          project: projection ? () => projection : project,
          previous: live,
        };
        if (limit > visibleOffset) {
          first ??= releaseStart(live);
        }
        offset = limit;
      };
      if (proof && proof.end > start && proof.end < end) {
        retain(proof.end, proof);
      }
      if (proof && offset > start) {
        const completed = complete(offset, arrival);
        if (completed?.arrival) {
          proof = completed;
          arrival = completed.arrival;
        }
      }
      const unproven = !projectPrefix || (proof !== undefined && proof.end <= offset);
      if (unproven && typeof event.delta === "string") {
        arrival = unverifiedArrival(times, part.buffered);
        proof = { text: event.delta, end: event.delta.length };
        if (part.replayGroup && projectThrough && part.first < times.last) {
          let last = owner;
          while (originals[last + 1]?.replayGroup === part.replayGroup) {
            last++;
          }
          const boundary = originals[last];
          if (boundary && boundary !== part) {
            const group = projectThrough(boundary);
            if (group.end > offset) {
              proof = group;
              arrival = { ...arrival, first: part.first, order: part.order };
            }
          }
        }
      }
      retain(end, proof);
    }
    if (length === 0 && !live) {
      assistantEventTimes.set(event, {
        ...unverifiedArrival(times),
        last: times.last,
        pendingOutput: originals.every((part) => part.pendingOutput === "text")
          ? "text"
          : undefined,
      });
    } else {
      if (length === 0 && first) {
        if (first.buffered) {
          markBuffered(event);
        } else {
          delete event.buffered;
        }
      }
      const projected = {
        ...times,
        ...textArrival(length === 0 && first ? first : times),
        trackTextAppends:
          times.trackTextAppends || (visibleOffset === -1 ? ("deferred" as const) : undefined),
        compactText: undefined,
        tail: undefined,
        firstTextLength: length,
        textAppends: live,
      };
      assistantEventTimes.set(event, projected);
    }
    return;
  }
  const verified =
    length && projectPrefix ? projectPrefix(times.firstTextLength, 0, 0).end : length;
  if (verified === 0) {
    assistantEventTimes.set(event, {
      ...unverifiedArrival(times),
      last: times.last,
      pendingOutput: times.pendingOutput,
    });
  } else if (times.firstTextLength !== verified) {
    assistantEventTimes.set(event, { ...times, firstTextLength: verified });
  }
}

type PassiveRange = { start: number; end: number; timing: StoredTiming };
function createQueueCapture(initial: Record<string, unknown>, interest: boolean | undefined) {
  let first = initial;
  let passive: PassiveRange[] | undefined;
  let arrivals: ToolArrival[] | undefined;
  let last = first;
  let firstVisible = interest === true ? false : undefined;
  return {
    project(target: Record<string, unknown>) {
      const delta = target.delta;
      const times =
        interest === true
          ? resolveAssistantTiming(first)
          : last !== first && typeof delta === "string" && delta
            ? passive && passiveQueueTiming(passive, delta, assistantEventTimes.get(first))
            : assistantEventTimes.get(first);
      const final = times && assistantEventTimes.get(last);
      transferEventTiming(
        first,
        target,
        "queue",
        times,
        times &&
          ((input) => {
            const end = final === times ? input : readStoredTiming(final);
            return {
              ...input,
              toolPreview: arrivals?.[0]?.timing.toolPreview ?? input.toolPreview,
              last: end?.last ?? input.last,
              lastOrder: end?.lastOrder ?? end?.order ?? input.lastOrder,
              toolArrivals: arrivals && arrivals.length > 1 ? arrivals : input.toolArrivals,
            };
          }),
      );
    },
    append(source: Record<string, unknown>, merged: Record<string, unknown>) {
      last = source;
      if (
        (source.type !== "toolcall_delta" && source.type !== "thinking_delta") ||
        typeof source.delta !== "string" ||
        typeof merged.delta !== "string"
      ) {
        return;
      }
      const delta = source.delta;
      const end = merged.delta.length;
      const start = end - delta.length;
      if (firstVisible === undefined && Boolean(first.buffered) !== Boolean(source.buffered)) {
        firstVisible = /\S/u.test(merged.delta.slice(0, start));
      }
      const visible =
        (firstVisible === false || (interest === true && source.type === "toolcall_delta")) &&
        /\S/u.test(delta);
      if (firstVisible === false && visible) {
        first = source;
        firstVisible = true;
      }
      if (!delta || interest === false) {
        return;
      }
      if (interest === true && source.type === "toolcall_delta") {
        const timing = resolveAssistantTiming(source);
        if (timing) {
          queueToolTiming((arrivals ??= []), timing, source.buffered === true, visible, start, end);
        }
      } else if (interest === undefined) {
        const timing = assistantEventTimes.get(source);
        if (timing) {
          (passive ??= []).push({ start, end, timing });
        }
      }
    },
  };
}

function passiveQueueTiming(
  ranges: PassiveRange[],
  delta: string,
  initial: StoredTiming | undefined,
) {
  return () => {
    const index = delta.search(/\S/u);
    const first =
      index < 0 ? initial : ranges.find((part) => part.start <= index && index < part.end)?.timing;
    return readStoredTiming(first);
  };
}

function queueToolTiming(
  ranges: ToolArrival[],
  timing: AssistantEventTiming,
  buffered: boolean,
  visible: boolean,
  start: number,
  end: number,
) {
  const previous = ranges.at(-1);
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
}

function transferEventTiming(
  source: object,
  target: Record<string, unknown>,
  delivery: "copy" | "queue" | "replay",
  times: StoredTiming | undefined,
  project?: (input: AssistantEventTiming) => AssistantEventTiming,
) {
  if (
    delivery === "replay" ||
    (delivery === "copy" && target.buffered === true) ||
    ("buffered" in source &&
      source.buffered === true &&
      "type" in source &&
      source.type === target.type)
  ) {
    markBuffered(target);
  } else if (delivery === "queue" && target.buffered === true) {
    delete target.buffered;
  }
  if (!times) {
    return;
  }
  const transform = delivery === "replay" ? replayTiming : project;
  assistantEventTimes.set(
    target,
    !transform
      ? times
      : typeof times === "function"
        ? () => {
            const input = times();
            return input && transform(input);
          }
        : transform(times),
  );
}

function projectToolPreviews(input: AssistantEventTiming, projection: (tool: ToolCall) => void) {
  if (!(input.toolPreview || input.toolArrivals)) {
    return input;
  }
  const apply = (tool: ToolCall) => {
    const copy = { ...tool };
    projection(copy);
    return copy;
  };
  return {
    ...input,
    toolPreview: input.toolPreview ? apply(input.toolPreview) : input.toolPreview,
    toolArrivals: input.toolArrivals?.map((part) =>
      part.timing.toolPreview
        ? { ...part, timing: { ...part.timing, toolPreview: apply(part.timing.toolPreview) } }
        : part,
    ),
  };
}

export function copyAssistantEventTimes(
  source: object,
  target: Record<string, unknown>,
  replayed = false,
  projection?: (tool: ToolCall) => void,
): void {
  const times = assistantEventTimes.get(source);
  transferEventTiming(
    source,
    target,
    replayed && typeof target.delta === "string" ? "replay" : "copy",
    times,
    times && projection && ((input) => projectToolPreviews(input, projection)),
  );
}

export function getEventStreamCompletion(stream: object): Promise<unknown> | undefined {
  return eventStreamCompletions.get(stream)?.result;
}

export function getEventStreamEndTime(stream: object) {
  return eventStreamCompletions.get(stream)?.endedAt;
}

export function observeCompletionStream(
  stream: object,
  observe: (event: AssistantMessageEvent) => void,
) {
  const completion = eventStreamCompletions.get(stream);
  if (!completion?.pending) {
    return undefined;
  }
  const receive = (event: AssistantMessageEvent, pending = false) => {
    try {
      if (
        pending &&
        (event.type === "text_delta" ||
          event.type === "thinking_delta" ||
          event.type === "toolcall_delta") &&
        !resolveAssistantTiming(event)
      ) {
        observe({ ...event, buffered: true });
      } else {
        observe(event);
      }
      return true;
    } catch {
      completion.observe = undefined;
      return false;
    }
  };
  setStreamTimingInterest(stream, true);
  completion.observe = receive;
  for (const event of completion.pending()) {
    if (event && !receive(event, true)) {
      break;
    }
  }
  return () => {
    completion.observe = undefined;
    return completion.endedAt;
  };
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
  shareStreamTimingInterest(source, bound);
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
  protected beforeDequeue?(event: T): void;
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
    eventStreamCompletions.set(this, { result: this.finalResultPromise });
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
      this.beforeDequeue?.(event);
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
        this.beforeDequeue?.(event);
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
  private delivery?: {
    event: AssistantMessageEvent;
    times: AssistantEventTiming;
    blankTail: boolean;
  };

  protected override beforeDequeue(event: AssistantMessageEvent) {
    if (event === this.delivery?.event) {
      assistantEventTimes.set(event, this.delivery.times);
      this.delivery = undefined;
    }
    if (event.type === "text_delta") {
      const visible = firstVisibleAppend(event, peekAssistantTiming(event));
      if (visible && Boolean(visible.buffered) !== Boolean(event.buffered)) {
        if (visible.buffered) {
          markBuffered(event);
        } else {
          delete event.buffered;
        }
      }
    }
  }

  override push(
    input: AssistantMessageEvent,
    timing?:
      | number
      | { snapshotAt: number; provisional?: true }
      | {
          trackTextAppends: true | TextRelease;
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
        event.type === "toolcall_end")
        ? event
        : undefined;
    const interested = getStreamTimingInterest(this);
    const deliveryOnly =
      typeof timing === "object" &&
      "trackTextAppends" in timing &&
      typeof timing.trackTextAppends === "object";
    if (!this.done && (interested !== false || deliveryOnly) && !assistantEventTimes.has(event)) {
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
          order: ++streamState.arrivalOrder,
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
    if (toolEvent && interested !== false) {
      const observed = peekAssistantTiming(event);
      if (observed && observed.toolPreview === undefined) {
        assistantEventTimes.set(event, {
          ...observed,
          toolPreview: interested
            ? captureToolPreview(toolEvent, typeof observed.pendingOutput === "object")
            : null,
        });
      }
    }
    if (!this.done && interested === true) {
      eventStreamCompletions.get(this)?.observe?.(event);
    }
    if (!this.done && event.type === "text_delta" && !event.partial) {
      const previous = this.queue[this.queue.length - 1];
      if (
        previous?.type === "text_delta" &&
        !previous.partial &&
        previous.contentIndex === event.contentIndex
      ) {
        if (!previous.delta) {
          this.queue[this.queue.length - 1] = event;
          return;
        }
        const combined = { ...event, delta: previous.delta + event.delta };
        if (previous.buffered) {
          markBuffered(combined);
        }
        this.queue[this.queue.length - 1] = combined;
        const delivery = this.delivery;
        let start = delivery?.times ?? peekAssistantTiming(previous);
        let end = peekAssistantTiming(event);
        if (delivery) {
          const tail = delivery.times.textAppends;
          if (
            !end &&
            tail &&
            (!event.delta ||
              (Boolean(tail.buffered) === Boolean(event.buffered) &&
                (!delivery.blankTail || !/\S/u.test(event.delta))))
          ) {
            tail.end += event.delta.length;
            delivery.event = combined;
            return;
          }
          this.delivery = undefined;
        }
        const onlyDelivery = interested === false && !end && event.delta.length > 0;
        if (
          (!start || !end) &&
          (start?.textAppends ||
            end?.textAppends ||
            Boolean(previous.buffered) !== Boolean(event.buffered))
        ) {
          const now = Date.now();
          const boundary = {
            first: now,
            last: now,
            order: ++streamState.arrivalOrder,
            unverifiedText: true as const,
          };
          start ??= boundary;
          end ??= boundary;
        }
        if (start && end) {
          const times = combineTextTiming(
            start,
            end,
            previous.delta,
            event.delta,
            previous.buffered,
            event.buffered,
          );
          if (onlyDelivery) {
            this.delivery = { event: combined, times, blankTail: !/\S/u.test(event.delta) };
          } else {
            assistantEventTimes.set(combined, times);
          }
        }
        return;
      }
    }
    if (this.delivery && !this.done) {
      this.beforeDequeue(this.delivery.event);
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
    if (
      !this.done &&
      result &&
      result.stopReason !== "error" &&
      result.stopReason !== "aborted" &&
      getStreamTimingInterest(this) !== false
    ) {
      const completion = eventStreamCompletions.get(this);
      if (completion) {
        completion.endedAt = Date.now();
      }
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
    const completion = eventStreamCompletions.get(this);
    if (completion) {
      completion.pending = () => this.queue;
    }
    const interest = streamState.readTimingContext?.()?.observeOutputTiming;
    if (interest !== undefined) {
      setStreamTimingInterest(this, interest);
    }
  }
}

export function createAssistantMessageEventStream(): AssistantMessageEventStream {
  return new AssistantMessageEventStream();
}
