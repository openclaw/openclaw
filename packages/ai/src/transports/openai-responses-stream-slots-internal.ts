import { isDeepStrictEqual } from "node:util";
import { recordAssistantEventSnapshot } from "@openclaw/llm-core/event-stream";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { ResponseReasoningItem } from "openai/resources/responses/responses.js";
import { isRefusalMessageItem } from "../providers/openai-responses-message-text.js";
import type { AssistantMessage, TextContent, ToolCall } from "../types.js";
import { parseJsonObjectPreservingUnsafeIntegers } from "./json-unsafe-integers.js";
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

export function retainsResponsesToolArguments(
  source: string,
  raw: string,
  accepted?: ToolCall["arguments"],
) {
  if (raw.startsWith(source)) {
    return true;
  }
  const original = parseJsonObjectPreservingUnsafeIntegers(source);
  return (
    original !== null &&
    isDeepStrictEqual(original, accepted ?? parseJsonObjectPreservingUnsafeIntegers(raw))
  );
}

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

type SnapshotPart = {
  text: string;
  index: number;
  refusal: boolean;
  itemId?: string;
  revision?: true;
};
function sameIdentity(a: string | null | undefined, b: string | null | undefined) {
  return !a || !b || a === b;
}
type Snapshot = {
  timestamp: number;
  ordinal: number;
  kind: "initial" | "subsequent";
  confirmed: boolean;
  part?: SnapshotPart;
  source?: TextOrigin;
  slotIndex?: number;
  compactable?: boolean;
  projected?: true;
  previewAt?: number | null;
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

type TextRange = { candidate: Snapshot; start: number; end: number };
type TextVisibility = Map<Snapshot, "visible" | "ambiguous" | "hidden">;

type TextOrigin = SnapshotPart & {
  next?: TextOrigin;
  align?: ReturnType<typeof alignTextParts>;
};

type SnapshotHistory = {
  entries: Snapshot[];
  slotEntries?: Snapshot[];
  current?: Map<number, TextOrigin>;
  priorParts?: TextOrigin[];
  lastIndex?: number;
};

function latestTextParts(entries: Snapshot[], current?: ReadonlyMap<number, SnapshotPart>) {
  const parts = new Map(current);
  for (const { part } of entries) {
    if (part) {
      parts.set(part.index, part);
    }
  }
  return { parts, ordered: [...parts.values()].toSorted((a, b) => a.index - b.index) };
}

function firstVisibleSnapshot(candidates: Iterable<Snapshot>, visibility: TextVisibility) {
  let first: Snapshot | undefined;
  let uncertain: Snapshot | undefined;
  for (const candidate of candidates) {
    if (candidate.confirmed || visibility.get(candidate) === "visible") {
      first = candidate;
      break;
    }
    if (visibility.get(candidate) === "ambiguous") {
      uncertain ??= candidate;
    }
  }

  return { first, uncertain };
}

type TrimmedSeed = { text: string; inside: number };

function recoverTrimmedSeeds(
  entries: Snapshot[],
  project: NonNullable<ResponsesStreamOptions["projectSnapshotText"]>,
) {
  const { parts, ordered } = latestTextParts(entries);
  const recovered = new Map<SnapshotPart, TrimmedSeed>();
  recoverTrimmedParts(ordered, project, recovered);
  for (const { part } of entries) {
    if (part && parts.get(part.index) !== part) {
      recoverTrimmedParts([part], project, recovered);
    }
  }
  return recovered;
}

function recoverTrimmedParts(
  ordered: SnapshotPart[],
  project: NonNullable<ResponsesStreamOptions["projectSnapshotText"]>,
  recovered: Map<SnapshotPart, TrimmedSeed>,
) {
  const raw = ordered.map((part) => part.text).join("");
  let offset = 0;
  const ends = ordered.map((part) => (offset += part.text.length));
  const text = project(raw, ends);
  if (!text || text.length >= raw.length || ends.at(-1) !== text.length) {
    return;
  }
  const ranges: number[] = [];
  const fragments: { part: SnapshotPart; retained: TrimmedSeed }[] = [];
  offset = 0;
  for (const [index, part] of ordered.entries()) {
    const fragment = text.slice(ends[index - 1] ?? 0, ends[index]);
    if (fragment && fragment.length < part.text.length) {
      for (
        let inside = part.text.indexOf(fragment);
        inside >= 0;
        inside = part.text.indexOf(fragment, inside + 1)
      ) {
        ranges.push(
          offset,
          offset + inside,
          offset + inside + fragment.length,
          offset + part.text.length,
        );
        fragments.push({ part, retained: { text: fragment, inside } });
      }
    }
    offset += part.text.length;
  }
  if (ranges.length && project(raw, ranges) === text) {
    for (const [index, fragment] of fragments.entries()) {
      const i = 4 * index;
      if (ranges[i] === ranges[i + 1] && ranges[i + 2] === ranges[i + 3]) {
        recovered.set(fragment.part, fragment.retained);
      }
    }
  }
}

function contiguousTextParts(parts: SnapshotPart[]) {
  const runs: { refusal: boolean; offset: number; text: string }[] = [];
  let offset = 0;
  for (const part of parts) {
    const previous = runs.at(-1);
    if (previous && previous.refusal === part.refusal) {
      previous.text += part.text;
    } else {
      runs.push({ refusal: part.refusal, offset, text: part.text });
    }
    offset += part.text.length;
  }
  return runs;
}

function sharedPrefixLength(raw: string, final: string) {
  const limit = Math.min(raw.length, final.length);
  let length = 0;
  while (length < limit && raw[length] === final[length]) {
    length++;
  }
  return length;
}

function uniquePosition(text: string, source: string) {
  if (!source) {
    return undefined;
  }
  const at = text.indexOf(source);
  return at >= 0 && !text.includes(source, at + 1) ? at : undefined;
}

function retainedPrefix(text: string, context: string, minimum: number) {
  if (context.length === minimum || text.includes(context)) {
    return context;
  }
  let upper = Math.min(text.length, context.length);
  let lower = minimum;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (text.includes(context.slice(0, middle))) {
      lower = middle;
    } else {
      upper = middle - 1;
    }
  }
  return context.slice(0, lower);
}

function textGap(source: string, destination: string, sourceStart: number, from: number) {
  let leading = sharedPrefixLength(source, destination);
  let trailing = 0;
  const shared = Math.min(source.length, destination.length);
  while (
    trailing < shared &&
    source[source.length - trailing - 1] === destination[destination.length - trailing - 1]
  ) {
    trailing++;
  }
  if (trailing > leading) {
    leading = Math.min(leading, shared - trailing);
  } else {
    trailing = Math.min(trailing, shared - leading);
  }
  const unmatched = source.slice(leading, source.length - trailing);
  const available = destination.slice(leading, destination.length - trailing);
  const sequence = retainedPrefix(available, unmatched, 1);
  const shift =
    uniquePosition(unmatched, sequence) === 0 ? uniquePosition(available, sequence) : undefined;
  return {
    source,
    destination,
    sourceStart,
    from,
    leading,
    trailing,
    shift,
    sequenceEnd: leading + sequence.length,
  };
}

function alignTextParts(
  input: SnapshotPart[],
  after: SnapshotPart[],
  unclaimedParts?: Set<number>,
) {
  const runs = contiguousTextParts(after);
  const kinds = new Set(runs.filter((run) => run.text.length > 0).map((run) => run.refusal));
  const before = input.every((part) => kinds.has(part.refusal))
    ? input
    : input.map((part) => (kinds.has(part.refusal) ? part : sourcePart(undefined, part.index)));
  const raw = before.map((part) => part.text).join("");
  const final = after.map((part) => part.text).join("");
  const locate = (part: SnapshotPart, fragment = part.text) => {
    let at: number | undefined;
    for (const run of runs) {
      if (run.refusal !== part.refusal || !fragment) {
        continue;
      }
      const start = run.text.indexOf(fragment);
      if (start < 0) {
        continue;
      }
      if (at !== undefined || run.text.includes(fragment, start + 1)) {
        return undefined;
      }
      at = run.offset + start;
    }
    return at;
  };
  const accepts = (part: SnapshotPart, offset: number, length: number) =>
    runs.some(
      (run) =>
        run.refusal === part.refusal &&
        run.offset <= offset &&
        offset + length <= run.offset + run.text.length,
    );
  if (raw === final) {
    let end = 0;
    const offsets = before.map((part) => {
      const start = end;
      end += part.text.length;
      return start;
    });
    return (index: number, fragment: string, inside: number) => {
      const part = before[index];
      const base = offsets[index];
      if (!part || base === undefined || inside < 0 || !part.text.startsWith(fragment, inside)) {
        return undefined;
      }
      return accepts(part, base + inside, fragment.length) ? base + inside : undefined;
    };
  }
  let embedded = uniquePosition(final, raw);
  let sourceOffset = 0;
  let target = 0;
  let reservedEnd = 0;
  const positions = before.map((part, index) => {
    const indexed = after[index];
    const sameKind = part.refusal === indexed?.refusal;
    const exact = sameKind && indexed?.text === part.text && part.text.length > 0;
    if (
      embedded !== undefined &&
      exact &&
      (target < embedded || target + part.text.length > embedded + raw.length)
    ) {
      embedded = undefined;
    }
    const position = {
      part,
      base: sourceOffset,
      reservedEnd,
      indexedEnd: target + (indexed?.text.length ?? 0),
      exact,
      shortened:
        sameKind && indexed?.text && part.text.startsWith(indexed.text)
          ? { at: target, length: indexed.text.length }
          : undefined,
      at: sameKind && part.text && indexed?.text.startsWith(part.text) ? target : undefined,
      sourceEnd: raw.length,
      to: final.length,
    };
    sourceOffset += part.text.length;
    target += indexed?.text.length ?? 0;
    if (exact) {
      reservedEnd = target;
    }
    return position;
  });
  if (positions.every(({ part, at }) => !part.text || at !== undefined)) {
    return (index: number, fragment: string, inside: number) => {
      const position = positions[index];
      return position?.at !== undefined &&
        inside >= 0 &&
        position.part.text.startsWith(fragment, inside)
        ? position.at + inside
        : undefined;
    };
  }
  let crossed = false;
  positions.reduceRight(
    (next, position) => {
      const { part, base } = position;
      position.sourceEnd = next.base;
      position.to = next.at;
      const adjacent = next.at - part.text.length;
      let at = position.at;
      if (embedded !== undefined) {
        const occurrence = embedded + base;
        if (
          at === undefined ||
          !next.indexed ||
          occurrence < at ||
          occurrence + part.text.length > position.indexedEnd
        ) {
          at = occurrence;
        }
      } else if (
        !position.exact &&
        (at === undefined || !next.indexed) &&
        next.base < raw.length &&
        base + part.text.length === next.base &&
        adjacent >= 0 &&
        final.startsWith(part.text, adjacent)
      ) {
        at = adjacent;
      } else if (at !== undefined && !position.exact && base + part.text.length < next.base) {
        const available = final.slice(position.reservedEnd, next.at);
        const context = retainedPrefix(available, raw.slice(base, next.base), part.text.length);
        if (context.length > part.text.length && uniquePosition(raw, context) === base) {
          const shift = uniquePosition(available, context);
          if (shift !== undefined) {
            at = position.reservedEnd + shift;
          }
        }
      } else if (at === undefined && uniquePosition(raw, part.text) === base) {
        at = locate(part);
      }
      if (
        at !== undefined &&
        part.text &&
        (embedded !== undefined || at >= position.reservedEnd) &&
        at + part.text.length <= next.at &&
        accepts(part, at, part.text.length)
      ) {
        const indexed = position.at === at;
        position.at = at;
        return { base, at, indexed };
      }
      crossed ||= at !== undefined && at + part.text.length > next.at;
      position.at = undefined;
      return next;
    },
    { base: raw.length, at: final.length, indexed: false },
  );
  if (crossed) {
    const located: { index: number; start: number; end: number }[] = [];
    let missing = 0;
    for (const [index, { part, base }] of positions.entries()) {
      if (!part.text || !final.includes(part.text)) {
        missing++;
        continue;
      }
      const start = locate(part);
      if (start === undefined || uniquePosition(raw, part.text) !== base) {
        break;
      }
      located.push({ index, start, end: start + part.text.length });
    }
    if (located.length + missing === positions.length) {
      located.sort((a, b) => a.start - b.start);
      if (located.every(({ start }, i) => start >= (located[i - 1]?.end ?? 0))) {
        for (const { index, start } of located) {
          const position = positions[index];
          if (position) {
            position.at = start;
          }
        }
      }
    }
  }
  let previousSourceEnd = 0;
  let previousTargetEnd = 0;
  let gap: ReturnType<typeof textGap> | undefined;
  const gaps = positions.map(({ part, base, at, sourceEnd, to, indexedEnd }, index) => {
    if (at !== undefined) {
      previousSourceEnd = base + part.text.length;
      previousTargetEnd = at + part.text.length;
      gap = undefined;
      return undefined;
    }
    gap ??= textGap(
      raw.slice(previousSourceEnd, sourceEnd),
      final.slice(previousTargetEnd, to),
      previousSourceEnd,
      previousTargetEnd,
    );
    const indexed = after[index];
    if (
      unclaimedParts &&
      indexed &&
      indexedEnd - indexed.text.length >= previousTargetEnd + gap.leading &&
      indexedEnd <= to - gap.trailing
    ) {
      unclaimedParts.add(index);
    }
    return gap;
  });
  return (index: number, fragment: string, inside: number) => {
    const position = positions[index];
    if (!position || inside < 0 || !fragment || !position.part.text.startsWith(fragment, inside)) {
      return undefined;
    }
    const { part, base, at, to } = position;
    const fits = (offset: number) => accepts(part, offset, fragment.length);
    if (at !== undefined) {
      return fits(at + inside) ? at + inside : undefined;
    }
    if (uniquePosition(raw, fragment) === base + inside) {
      const offset = locate(part, fragment);
      if (
        offset !== undefined &&
        offset >= position.reservedEnd &&
        positions.every(
          (other) =>
            other.at === undefined ||
            offset + fragment.length <= other.at ||
            offset >= other.at + other.part.text.length,
        )
      ) {
        return offset;
      }
    }
    const window = gaps[index];
    if (!window) {
      return undefined;
    }
    const { source, destination, sourceStart, from, leading, trailing } = window;
    const start = base + inside - sourceStart;
    if (
      window.shift !== undefined &&
      start >= leading &&
      start + fragment.length <= window.sequenceEnd
    ) {
      const offset = from + window.shift + start;
      return fits(offset) ? offset : undefined;
    }
    const unclaimed = start >= leading && start + fragment.length <= source.length - trailing;
    const left = unclaimed ? leading : 0;
    const right = unclaimed ? trailing : 0;
    const available = destination.slice(left, destination.length - right);
    const retained = retainedPrefix(available, part.text.slice(inside), fragment.length);
    if (uniquePosition(source.slice(left, source.length - right), retained) === start - left) {
      const offset = uniquePosition(available, retained);
      if (offset !== undefined && fits(from + left + offset)) {
        return from + left + offset;
      }
      if (retained.length > fragment.length && !available.startsWith(retained)) {
        return undefined;
      }
    }
    const prefix = start + fragment.length <= leading;
    const suffix = start >= source.length - trailing;
    if (prefix) {
      return fits(from + start) ? from + start : undefined;
    }
    if (
      suffix &&
      uniquePosition(destination, source.slice(source.length - trailing)) !== undefined
    ) {
      const offset = to - source.length + start;
      return fits(offset) ? offset : undefined;
    }
    const { shortened } = position;
    if (
      shortened &&
      shortened.at >= from + leading &&
      shortened.at + shortened.length <= to - trailing &&
      inside + fragment.length <= shortened.length
    ) {
      return shortened.at + inside;
    }
    return undefined;
  };
}

function alignTextSnapshots(
  settled: ReadonlyMap<number, TextOrigin>,
  priorParts: readonly TextOrigin[] | undefined,
  parts: SnapshotPart[],
  projected: boolean,
) {
  const ordered: SnapshotPart[] = [];
  const slots = new Map<TextOrigin, number>();
  const sources = [...(priorParts ?? []), ...settled.values()];
  for (const part of sources.toSorted((a, b) => a.index - b.index)) {
    while (ordered.length < part.index && ordered.length < parts.length) {
      ordered.push(sourcePart(undefined, ordered.length));
    }
    slots.set(part, ordered.length);
    ordered.push(part);
  }
  let terminal: ReturnType<typeof alignTextParts> | undefined;
  const compacted = parts.length === 1 ? parts[0] : undefined;
  const exact = compacted?.text
    ? ordered.filter((part) => part.refusal === compacted.refusal && part.text === compacted.text)
    : [];
  const owner = exact.length === 1 ? exact[0] : undefined;
  const unclaimedParts = new Set<number>();
  return (origin: TextOrigin, fragment: string, inside: number) => {
    if (inside < 0 || !origin.text.startsWith(fragment, inside)) {
      return undefined;
    }
    let source = origin;
    let at = inside;
    while (source.next) {
      const successor = source.next;
      let next = (source.align ??= alignTextParts([source], [successor]))(0, fragment, at);
      if (
        next === undefined &&
        !projected &&
        successor.refusal === origin.refusal &&
        uniquePosition(source.text, fragment) === at
      ) {
        const samePart = successor.text.indexOf(fragment);
        if (samePart >= 0) {
          next = samePart;
        }
      }
      if (next === undefined) {
        return undefined;
      }
      source = successor;
      at = next;
    }
    const slot = slots.get(source);
    if (slot === undefined) {
      return undefined;
    }
    if (owner) {
      return source === owner && owner.text.startsWith(fragment, at) ? at : undefined;
    }
    const indexed = parts[origin.index];
    const retained = indexed?.refusal === origin.refusal && indexed.text.includes(fragment);
    terminal ??= alignTextParts(ordered, parts, unclaimedParts);
    const match = terminal(slot, fragment, at);
    if (
      !projected &&
      ordered.length === 1 &&
      parts.length > 1 &&
      origin === source &&
      source.text === fragment &&
      indexed &&
      match !== undefined &&
      match > 0 &&
      match >= indexed.text.length
    ) {
      return undefined;
    }
    if (
      match === undefined &&
      retained &&
      uniquePosition(source.text, fragment) === at &&
      (unclaimedParts.has(origin.index) ||
        (ordered.length === 1 &&
          parts.length === 1 &&
          source === origin &&
          source.text === fragment)) &&
      (!projected || (origin.revision && source === origin && source.text === fragment))
    ) {
      return indexed;
    }
    return match;
  };
}

function addTextRanges(
  ranges: TextRange[],
  candidate: Snapshot,
  part: string,
  offset: number,
  seed: string,
) {
  if (!seed) {
    return;
  }
  for (let at = part.indexOf(seed); at >= 0; at = part.indexOf(seed, at + 1)) {
    ranges.push({ candidate, start: offset + at, end: offset + at + seed.length });
    if (at === 0) {
      break;
    }
  }
}

function settleTextRanges(
  raw: string,
  ranges: TextRange[],
  project: NonNullable<ResponsesStreamOptions["projectSnapshotText"]>,
  visibility: TextVisibility,
) {
  const positions = new Set<number>();
  for (const { start, end } of ranges) {
    positions.add(start);
    positions.add(end);
  }
  const sorted = [...positions].toSorted((a, b) => a - b);
  const ends = sorted.flatMap((position) => [position, position]);
  ends.push(raw.length);
  const visible = project(raw, ends, "settled");
  if (visible !== undefined && !/\S/u.test(visible)) {
    return;
  }
  const mapped = new Map<number, { lower: number; upper: number }>();
  if (visible !== undefined && ends.at(-1) === visible.length) {
    sorted.forEach((position, i) => {
      const lower = ends[i * 2];
      const upper = ends[i * 2 + 1];
      if (
        lower !== undefined &&
        upper !== undefined &&
        lower >= 0 &&
        lower <= upper &&
        upper <= visible.length
      ) {
        mapped.set(position, { lower, upper });
      }
    });
  }
  for (const { candidate, start, end } of ranges) {
    const from = mapped.get(start);
    const to = mapped.get(end);
    const status =
      (!candidate.part && start === 0 && end === raw.length && visible) ||
      (visible !== undefined && from && to && /\S/u.test(visible.slice(from.upper, to.lower)))
        ? "visible"
        : visible === undefined || !from || !to || /\S/u.test(visible.slice(from.lower, to.upper))
          ? "ambiguous"
          : "hidden";
    const previous = visibility.get(candidate);
    visibility.set(candidate, previous && previous !== status ? "ambiguous" : status);
  }
}

export function createResponsesOutputTracker(
  message: Pick<AssistantMessage, "content" | "stopReason">,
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
  let deferredTool:
    | { contentIndex: number; ordinal: number; timestamp: number; kind: "initial" | "subsequent" }
    | undefined;
  let snapshotCount = 0;
  let candidates: Set<Snapshot> | undefined;
  const byItem = new WeakMap<object, SnapshotHistory>();
  const canObserve = (item: object) => {
    if (!snapshot?.confirmed) {
      return true;
    }
    const first = candidates ? byItem.get(item)?.entries[0] : undefined;
    return first !== undefined && first.ordinal < snapshot.ordinal;
  };
  const publishSnapshot = (next: Snapshot | undefined, ordinal = next?.ordinal) => {
    if (options?.requestObservation) {
      options.requestObservation.snapshotOrdinal = ordinal;
      options.requestObservation.snapshot = next && {
        kind: next.kind,
        timestamp: next.timestamp,
        ...(next.projected ? { projected: true } : {}),
      };
    }
  };
  const groups = new Map<number, TextRange[]>();
  const includeText = (key: number, candidate: Snapshot, part: string, offset = 0, seed = part) => {
    const group = groups.get(key) ?? [];
    addTextRanges(group, candidate, part, offset, seed);
    groups.set(key, group);
  };
  const observeProjectedEnd = (index: number, text: string) => {
    const project = options?.projectSnapshotText;
    if (!project || !options?.requestObservation || snapshot?.confirmed || !text.trim()) {
      return false;
    }
    const candidate: Snapshot = {
      ordinal: ++snapshotCount,
      timestamp: Date.now(),
      kind: observedLiveOutput ? "subsequent" : "initial",
      confirmed: false,
      projected: true,
    };
    includeText(index, candidate, text);
    (candidates ??= new Set()).add(candidate);
    if (!snapshot && !observedLiveOutput) {
      snapshot = candidate;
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
  const lastTextIndex = (item: ResponsesOutputIdentityItem, count: number) =>
    byItem.get(item)?.lastIndex ?? Math.max(0, count - 1);
  return {
    lastTextIndex,
    observeTextDelta(
      item: ResponsesOutputIdentityItem,
      count: number,
      created: boolean,
      event: { type: string; delta: string; content_index?: number },
    ) {
      const project = options?.projectSnapshotText;
      if (!options?.requestObservation) {
        return;
      }
      const history = byItem.get(item);
      if (!history) {
        return;
      }
      const index = event.content_index ?? (created ? count - 1 : lastTextIndex(item, count));
      if (!Number.isSafeInteger(index) || index < 0) {
        return;
      }
      if (created) {
        history.lastIndex = index;
      }
      if (!history.current || !event.delta) {
        return;
      }
      const { entries } = history;
      const owner = entries[0];
      if (project && owner?.projected && owner.previewAt === undefined) {
        const { parts, ordered } = latestTextParts(entries, history.current);
        const ranges: TextRange[] = [];
        const offsets = new Map<number, number>();
        let offset = 0;
        for (const part of ordered) {
          offsets.set(part.index, offset);
          offset += part.text.length;
        }
        const previews: TextVisibility = new Map();
        for (const candidate of entries) {
          const seed = candidate.part;
          const part = seed && parts.get(seed.index);
          if (part && seed && seed.refusal === part.refusal) {
            addTextRanges(ranges, candidate, part.text, offsets.get(part.index) ?? 0, seed.text);
          }
        }
        settleTextRanges(
          ordered.map((part) => part.text).join(""),
          ranges,
          (text, ends) => project(text, ends),
          previews,
        );
        const { first, uncertain } = firstVisibleSnapshot(entries, previews);
        owner.previewAt = first?.timestamp ?? uncertain?.timestamp ?? null;
      }
      const refusal = event.type === "response.refusal.delta";
      const current = history.current.get(index);
      if (current && current.refusal === refusal) {
        current.text += event.delta;
      } else {
        if (current) {
          (history.priorParts ??= []).push(current);
        }
        history.current.set(index, { index, refusal, text: event.delta });
      }
    },
    observeTextSnapshot(
      item: ResponsesOutputIdentityItem,
      content: readonly unknown[],
      update?: SnapshotPart,
    ) {
      if (!options?.requestObservation || !canObserve(item)) {
        return;
      }
      if (
        update &&
        (!Number.isSafeInteger(update.index) ||
          update.index < 0 ||
          !sameIdentity(item.id, update.itemId))
      ) {
        return;
      }
      if (update && !update.revision && !update.text && !byItem.has(item)) {
        byItem.set(item, { entries: [], lastIndex: update.index });
        return;
      }
      if (update && update.text && content.length && !byItem.get(item)?.current) {
        const pending: SnapshotHistory = byItem.get(item) ?? { entries: [] };
        pending.current = new Map(content.map(sourcePart).entries());
        byItem.set(item, pending);
      }
      if (update?.revision && update.text === "") {
        const history = byItem.get(item);
        if (!history) {
          return;
        }
        history.current?.delete(update.index);
        if (history.priorParts) {
          history.priorParts = history.priorParts.filter((part) => part.index !== update.index);
        }
        history.entries = history.entries.filter((entry) => {
          if (entry.part?.index !== update.index) {
            return true;
          }
          if (entry.slotIndex !== undefined) {
            (history.slotEntries ??= []).push(entry);
          }
          candidates?.delete(entry);
          return false;
        });
        if (snapshot && !candidates?.has(snapshot)) {
          snapshot = candidates?.values().next().value;
        }
        return;
      }
      for (const part of update ? [update] : content.map(sourcePart)) {
        if (typeof part.text === "string" && part.text) {
          const slotIndex = update ? (update.revision ? undefined : content.length) : part.index;
          this.observeSnapshot(item, part, !update && content.length > 1, slotIndex);
        }
      }
      const history = byItem.get(item);
      if (history && !update?.revision) {
        history.lastIndex = update?.index ?? content.length - 1;
      }
    },
    observeToolArguments(item: ResponsesOutputIdentityItem | undefined, value: unknown) {
      if (item && typeof value === "string" && value.trim()) {
        this.observeSnapshot(item, { text: value, index: 0, refusal: false });
      }
    },
    observeDeferredTool(contentIndex: number) {
      const request = options?.requestObservation;
      if (!request) {
        return;
      }
      (request.deferredToolIndices ??= new Set()).add(contentIndex);
      if (snapshot?.confirmed) {
        return;
      }
      const timestamp = Date.now();
      const ordinal = ++snapshotCount;
      (request.toolSnapshots ??= []).push({ contentIndex, ordinal, timestamp });
      deferredTool ??= {
        contentIndex,
        ordinal,
        timestamp,
        kind: observedOutput ? "subsequent" : "initial",
      };
    },
    observeSnapshot(
      item: ResponsesOutputIdentityItem,
      part: SnapshotPart,
      compactable = false,
      slotIndex?: number,
    ) {
      if (
        !options?.requestObservation ||
        !canObserve(item) ||
        !sameIdentity(item.id, part.itemId)
      ) {
        return;
      }
      const candidate: Snapshot = {
        ordinal: ++snapshotCount,
        kind: observedOutput ? "subsequent" : "initial",
        timestamp: Date.now(),
        confirmed: false,
        projected: item.type === "message" && options.projectSnapshotText ? true : undefined,
        part,
        compactable,
        slotIndex,
      };
      const history: SnapshotHistory = byItem.get(item) ?? { entries: [] };
      if (item.type === "message") {
        const current = (history.current ??= new Map<number, TextOrigin>());
        const previous = current.get(part.index);
        const source: TextOrigin = { ...part };
        if (previous) {
          if (
            part.revision ||
            (previous.refusal === part.refusal && part.text.startsWith(previous.text))
          ) {
            previous.next = source;
          } else {
            (history.priorParts ??= []).push(previous);
          }
        }
        current.set(part.index, source);
        candidate.source = source;
      }
      history.entries.push(candidate);
      byItem.set(item, history);
      if (item.type !== "function_call") {
        (candidates ??= new Set()).add(candidate);
        snapshot ??= candidate;
      }
    },
    completeSnapshot(
      item: ResponsesOutputIdentityItem,
      completed: ResponsesOutputIdentityItem,
      content: readonly unknown[] | string | Pick<ToolCall, "arguments" | "argumentsSignature">,
      contentIndex?: number,
    ) {
      const history = byItem.get(item);
      if (!history) {
        return;
      }
      const fromSlot = "content" in item && item.content === content;
      const entries =
        fromSlot && history.slotEntries
          ? [...history.entries, ...history.slotEntries].toSorted((a, b) => a.ordinal - b.ordinal)
          : history.entries;
      byItem.delete(item);
      if (!entries.length) {
        return;
      }
      const sameMessage = sameIdentity(item.id, completed.id);
      if (typeof content !== "string" && "arguments" in content) {
        if (
          contentIndex === undefined ||
          !sameMessage ||
          !sameIdentity(item.call_id, completed.call_id) ||
          !options?.requestObservation
        ) {
          return;
        }
        const raw = content.argumentsSignature?.raw ?? JSON.stringify(content.arguments);
        const retained = entries.find(
          ({ part }) =>
            part?.text && retainsResponsesToolArguments(part.text, raw, content.arguments),
        );
        if (retained) {
          (options.requestObservation.toolSnapshots ??= []).push({
            contentIndex,
            ordinal: retained.ordinal,
            timestamp: retained.timestamp,
          });
        }
        return;
      }
      if (fromSlot && history.slotEntries?.length) {
        candidates = new Set(
          [
            ...(candidates ?? (snapshot?.confirmed ? [snapshot] : [])),
            ...history.slotEntries,
          ].toSorted((a, b) => a.ordinal - b.ordinal),
        );
      }
      if (!candidates) {
        return;
      }
      const reasoning = typeof content === "string";
      const parts = reasoning
        ? [{ text: content.trim() ? content : "", index: 0, refusal: false }]
        : content.map(sourcePart);
      let trimmed: Map<SnapshotPart, TrimmedSeed> | undefined;
      const project = reasoning ? undefined : options?.projectSnapshotText;
      const current = fromSlot ? undefined : history.current;
      let offset = 0;
      const offsets = parts.map((part) => {
        const start = offset;
        offset += part.text.length;
        return start;
      });
      const alignment = current
        ? alignTextSnapshots(current, history.priorParts, parts, Boolean(project))
        : undefined;
      for (const candidate of entries) {
        const seed = candidate.part;
        if (
          !sameMessage ||
          !seed ||
          !sameIdentity(seed.itemId, completed.id) ||
          (!project && !/\S/u.test(seed.text))
        ) {
          candidates.delete(candidate);
          continue;
        }
        if (fromSlot) {
          const slot = candidate.slotIndex === undefined ? undefined : parts[candidate.slotIndex];
          if (!slot || slot.refusal !== seed.refusal || !slot.text.startsWith(seed.text)) {
            candidates.delete(candidate);
            continue;
          }
          if (project) {
            if (contentIndex !== undefined) {
              includeText(contentIndex, candidate, seed.text, offsets[slot.index]);
            }
            continue;
          }
        } else if (alignment && candidate.source) {
          let retained = seed.text;
          let at = alignment(candidate.source, retained, 0);
          if (at === undefined && project) {
            trimmed ??= recoverTrimmedSeeds(entries, project);
            const fragment = trimmed.get(seed);
            if (fragment) {
              retained = fragment.text;
              at = alignment(candidate.source, retained, fragment.inside);
            }
          }
          if (at === undefined) {
            candidates.delete(candidate);
            continue;
          }
          if (project) {
            if (contentIndex !== undefined) {
              if (typeof at === "number") {
                includeText(contentIndex, candidate, retained, at);
              } else {
                includeText(contentIndex, candidate, at.text, offsets[at.index], retained);
              }
            }
            continue;
          }
        } else {
          const indexed = parts[seed.index];
          const part =
            indexed ?? (candidate.compactable && parts.length === 1 ? parts[0] : undefined);
          if (!part?.text || part.refusal !== seed.refusal) {
            candidates.delete(candidate);
            continue;
          }
          let retained = seed.text;
          if (project && !part.text.includes(retained)) {
            trimmed ??= recoverTrimmedSeeds(entries, project);
            retained = trimmed.get(seed)?.text ?? retained;
          }
          if (indexed ? !part.text.includes(retained) : part.text !== retained) {
            candidates.delete(candidate);
            continue;
          }
          if (project) {
            if (contentIndex !== undefined) {
              includeText(contentIndex, candidate, part.text, offsets[part.index], retained);
            }
            continue;
          }
        }
        candidate.confirmed = true;
        if (!snapshot?.confirmed || candidate.ordinal <= snapshot.ordinal) {
          snapshot = candidate;
          if (options?.requestObservation) {
            const { kind, timestamp, ordinal } = candidate;
            options.requestObservation.confirmedSnapshot = { kind, timestamp, ordinal };
          }
        }
      }
      const earliest = candidates.values().next().value;
      if (earliest?.confirmed) {
        candidates = undefined;
      } else if (!snapshot?.confirmed) {
        snapshot = earliest;
      }
    },
    settleSnapshots() {
      if (candidates) {
        const visibility: TextVisibility = new Map();
        if (options?.projectSnapshotText) {
          for (const [key, ranges] of groups) {
            const block = message.content[key];
            if (block?.type === "text") {
              settleTextRanges(block.text, ranges, options.projectSnapshotText, visibility);
            }
          }
        }
        const { first, uncertain } = firstVisibleSnapshot(candidates, visibility);
        if (uncertain) {
          publishSnapshot({
            ordinal: uncertain.ordinal,
            timestamp: first?.timestamp ?? Date.now(),
            kind: uncertain.kind,
            confirmed: false,
            projected: true,
          });
        } else if (
          first &&
          !first.confirmed &&
          !first.part &&
          first.kind === "subsequent" &&
          options?.requestObservation
        ) {
          options.requestObservation.retainedTextEndAt = first.timestamp;
          publishSnapshot(undefined, first.ordinal);
        } else {
          publishSnapshot(first);
        }
      } else if (snapshot?.confirmed) {
        publishSnapshot(snapshot);
      }
      const request = options?.requestObservation;
      if (
        request &&
        deferredTool &&
        message.stopReason === "toolUse" &&
        request.snapshotOrdinal === undefined
      ) {
        request.snapshot = deferredTool;
        request.snapshotOrdinal = deferredTool.ordinal;
      }
    },
    trackStream(sink: ResponsesEventSink) {
      return {
        push(
          event: Parameters<ResponsesEventSink["push"]>[0],
          item?: ResponsesOutputIdentityItem,
          argumentTiming?: { confirmed?: boolean },
        ) {
          visibleTextEmitted ||=
            (event.type === "text_delta" && event.delta.length > 0) ||
            (event.type === "text_end" && event.content.length > 0);
          if (!options?.requestObservation) {
            sink.push(detachPartialSnapshot(event));
            return;
          }
          const projectedEnd =
            event.type === "text_end" && observeProjectedEnd(event.contentIndex, event.content);
          const projectedReplay =
            event.type === "text_delta" &&
            event.buffered === true &&
            options?.projectSnapshotText !== undefined;
          const pendingOutput = projectedEnd || projectedReplay ? "text" : argumentTiming;
          observedLiveOutput ||=
            (event.type === "text_delta" && !event.buffered && event.delta.length > 0) ||
            (event.type === "thinking_delta" && event.delta.trim().length > 0) ||
            (event.type === "toolcall_delta" && !event.buffered && event.delta.length > 0);
          observedOutput ||=
            visibleTextEmitted ||
            (event.type === "thinking_delta" && event.delta.trim().length > 0) ||
            (event.type === "thinking_end" && event.content.trim().length > 0) ||
            (event.type === "toolcall_delta" && event.delta.length > 0) ||
            event.type === "toolcall_end";
          const outgoing = detachPartialSnapshot(event);
          const local = item && options.projectSnapshotText;
          const selected = local ? byItem.get(item)?.entries[0] : snapshot;
          if (selected || pendingOutput || "delta" in event) {
            recordAssistantEventSnapshot(
              outgoing,
              selected?.previewAt === null
                ? undefined
                : (selected?.previewAt ?? selected?.timestamp),
              !selected?.confirmed,
              pendingOutput,
              snapshotCount,
              event.type === "text_delta" &&
                !event.buffered &&
                Boolean(options.projectSnapshotText),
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
