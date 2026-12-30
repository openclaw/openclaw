import { asNonNegativeInteger } from "@openclaw/normalization-core/number-coercion";
import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isOffsetInProtectedRanges,
  type PlainTextToolCallNameMatcher,
  type PlainTextToolCallProtectedRangeResolver,
} from "./contracts.js";
import { skipLineIndentation, skipWhitespace, utf8ByteLengthWithinLimit } from "./grammar.js";
import { scanPlainTextToolCall } from "./payload.js";
import type { PlainTextToolCallMessageProjection } from "./promote.js";
import {
  advanceProtectionScanState,
  createProtectionScanState,
  resolveProtectionFastPath,
} from "./protection-fast-path.js";
import {
  createCandidateScanView,
  createForcedScrubSnapshot,
  createRangeRemover,
  extractStandaloneCandidate,
  findCandidateCallSequences,
  findPotentialCallStart,
  findTrailingCallPrefix,
  nextAtLineStart,
  orderByContentIndex,
  scanHasNamedCandidate,
  type StandalonePlainTextToolCallCandidate,
  type TextRange,
} from "./stream-normalizer-snapshot.js";
import {
  consumeOverCapSuppressor,
  createOverCapSuppressor,
  MAX_PAYLOAD_BYTES,
  type OverCapSuppressor,
} from "./stream-normalizer-suppression.js";

export { projectScrubbedPlainTextToolCallMessage } from "./stream-normalizer-snapshot.js";
export type { PlainTextToolCallNameMatcher } from "./contracts.js";

export type PlainTextToolCallMessageNormalization =
  | (PlainTextToolCallMessageProjection & { kind: "promoted" | "scrubbed" })
  | undefined;

type QueueTiming =
  | ((group: object, source: object, start: number, end: number) => void)
  | { record(group: object, source: object, end: number): void };

export type PlainTextToolCallStreamNormalizerOptions = {
  resolveQueueToolTiming?: () => QueueTiming | undefined;
  projectEventTiming?: (
    source: object,
    target: Record<string, unknown>,
    replayed: boolean,
    queued?: { last: object; observed?: boolean },
  ) => void;
  createPromotedToolCallEvents(message: Record<string, unknown>): Iterable<unknown>;
  matcher: PlainTextToolCallNameMatcher;
  resolveProtectedRanges?: PlainTextToolCallProtectedRangeResolver;
  protectedRangesFenceCompatible?: boolean;
  normalizeTerminalMessage(params: {
    allowPromotion: boolean;
    message: unknown;
    preserveEmptyTextBlocks?: boolean;
  }): PlainTextToolCallMessageNormalization;
  stopAfterDone?: boolean;
};

const MAX_PENDING_EVENTS = 256;
const MAX_PROTECTION_CONTEXT_CHARS = 1_000_000;

type CandidatePendingState = {
  buffer: string;
  bufferBytes: number;
  entryBytes: number;
  entries?: Record<string, unknown>[];
  entryOffsets: WeakMap<Record<string, unknown>, number>;
  kind: "candidate";
  nextScanChars: number;
  parts: StandalonePlainTextToolCallCandidate["parts"];
  sequenceOverCap: boolean;
  snapshotOffset: number;
  template: Record<string, unknown>;
  templates: Map<number, Record<string, unknown>>;
};

type SuppressingPendingState = {
  entryBytes: number;
  entries?: Record<string, unknown>[];
  kind: "suppressing";
  suppressor?: OverCapSuppressor;
};

type PendingState = CandidatePendingState | SuppressingPendingState;

function eventContentIndex(event: Record<string, unknown>): number {
  return asNonNegativeInteger(event.contentIndex) ?? 0;
}

function isTextStreamEvent(event: Record<string, unknown>): boolean {
  return event.type === "text_start" || event.type === "text_delta" || event.type === "text_end";
}

type PrecedingContextVerdict = { precedingLength: number; trusted: boolean };

function resolvePartialProtectionCheck(params: {
  authoritative: boolean;
  candidate: StandalonePlainTextToolCallCandidate;
  incoming: string;
  part: TextRange;
  resolveProtectedRanges: PlainTextToolCallProtectedRangeResolver;
}): ((offset: number) => boolean) | undefined {
  const { candidate, part } = params;
  const blockText = candidate.text.slice(part.start, part.end);
  const incomingStart = params.authoritative ? 0 : blockText.length - params.incoming.length;
  if (
    incomingStart < 0 ||
    (params.authoritative ? blockText !== params.incoming : !blockText.endsWith(params.incoming))
  ) {
    return undefined;
  }
  const protectedRanges = params.resolveProtectedRanges(candidate.text);
  return (offset) =>
    isOffsetInProtectedRanges(part.start + incomingStart + offset, protectedRanges);
}

function eventTemplate(event: Record<string, unknown>): Record<string, unknown> {
  const template = { ...event };
  delete template.content;
  delete template.delta;
  delete template.partial;
  return template;
}

function createSyntheticTextDelta(
  template: Record<string, unknown>,
  text: string,
  partial?: Record<string, unknown>,
): Record<string, unknown> {
  return {
    ...eventTemplate(template),
    type: "text_delta",
    delta: text,
    ...(partial ? { partial } : {}),
  };
}

function cappedUtf8ByteLength(text: string): number {
  return (
    utf8ByteLengthWithinLimit(text, 0, text.length, MAX_PAYLOAD_BYTES) ?? MAX_PAYLOAD_BYTES + 1
  );
}

function pendingEventBytes(record: Record<string, unknown>): number {
  const delta = typeof record.delta === "string" ? cappedUtf8ByteLength(record.delta) : 0;
  const content = typeof record.content === "string" ? cappedUtf8ByteLength(record.content) : 0;
  return Math.min(MAX_PAYLOAD_BYTES + 1, delta + content);
}

function pendingEntryBytes(entries: readonly Record<string, unknown>[] = []): number {
  return entries.reduce(
    (total, entry) => Math.min(MAX_PAYLOAD_BYTES + 1, total + pendingEventBytes(entry)),
    0,
  );
}

function queuePendingEvent(pending: PendingState, record: Record<string, unknown>): void {
  if (!pending.entries) {
    return;
  }
  pending.entryBytes = Math.min(
    MAX_PAYLOAD_BYTES + 1,
    pending.entryBytes + pendingEventBytes(record),
  );
  const previous = pending.entries.at(-1);
  if (
    typeof previous?.delta === "string" &&
    typeof record.delta === "string" &&
    previous.type === record.type &&
    eventContentIndex(previous) === eventContentIndex(record)
  ) {
    previous.delta += record.delta;
    if (Object.hasOwn(record, "partial")) {
      previous.partial = record.partial;
    }
    return;
  }
  const event = { ...record };
  pending.entries.push(event);
  if (pending.kind === "candidate") {
    pending.entryOffsets.set(event, pending.buffer.length);
  }
}

function appendPendingText(
  pending: CandidatePendingState,
  text: string,
  record: Record<string, unknown>,
): void {
  queuePendingEvent(pending, record);
  const contentIndex = eventContentIndex(record);
  if (text) {
    const start = pending.buffer.length;
    const high = pending.buffer.charCodeAt(pending.buffer.length - 1);
    const low = text.charCodeAt(0);
    const joinedPair = high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
    pending.bufferBytes = Math.min(
      MAX_PAYLOAD_BYTES + 1,
      pending.bufferBytes + cappedUtf8ByteLength(text) - (joinedPair ? 2 : 0),
    );
    pending.buffer += text;
    const previous = pending.parts.at(-1);
    if (previous?.contentIndex === contentIndex) {
      previous.end = pending.buffer.length;
    } else {
      pending.parts.push({ contentIndex, start, end: pending.buffer.length });
    }
  }
  pending.template = eventTemplate(record);
  pending.templates.set(contentIndex, pending.template);
}

function replayFalsePositiveCandidate(pending: CandidatePendingState): Record<string, unknown>[] {
  return pending.entries ?? [createSyntheticTextDelta(pending.template, pending.buffer)];
}

function projectEventIndex(
  event: Record<string, unknown>,
  projection: PlainTextToolCallMessageProjection,
): Record<string, unknown> | undefined {
  if (typeof event.contentIndex !== "number") {
    return event;
  }
  const contentIndex = projection.sourceToProjectedContentIndex.get(event.contentIndex);
  return contentIndex === undefined ? undefined : { ...event, contentIndex };
}

function projectedTextForEvent(
  event: Record<string, unknown>,
  projection: PlainTextToolCallMessageProjection,
): string | undefined {
  const content = asOptionalObjectRecord(projection.message)?.content;
  if (typeof content === "string") {
    return content;
  }
  const projectedIndex = projection.sourceToProjectedContentIndex.get(eventContentIndex(event));
  const block =
    Array.isArray(content) && projectedIndex !== undefined
      ? asOptionalObjectRecord(content[projectedIndex])
      : undefined;
  return block?.type === "text" && typeof block.text === "string" ? block.text : undefined;
}

type PendingClassification =
  | { kind: "false-positive" }
  | { kind: "pending" }
  | { kind: "stripped"; text: string }
  | { kind: "suppress"; suppressor: OverCapSuppressor }
  | {
      candidate: StandalonePlainTextToolCallCandidate;
      kind: "trim";
      replayedText?: string;
      removedRanges?: readonly TextRange[];
    };

function sliceCandidateFrom(
  candidate: StandalonePlainTextToolCallCandidate,
  start: number,
): StandalonePlainTextToolCallCandidate {
  return {
    text: candidate.text.slice(start),
    parts: candidate.parts
      .filter((part) => part.end > start)
      .map((part) => ({
        contentIndex: part.contentIndex,
        start: Math.max(0, part.start - start),
        end: part.end - start,
      })),
  };
}

function classifyPending(
  pending: CandidatePendingState,
  { matcher, resolveProtectedRanges }: PlainTextToolCallStreamNormalizerOptions,
  finalize = false,
): PendingClassification {
  const candidate = { text: pending.buffer, parts: pending.parts };
  const view = createCandidateScanView(candidate, resolveProtectedRanges);
  const terminalScan = scanPlainTextToolCall(view.text, skipLineIndentation(view.text, 0), {
    matcher,
    maxPayloadBytes: MAX_PAYLOAD_BYTES,
    structuralLineBreaks: view.structuralLineBreaks,
  });
  const hasNamedCandidate = scanHasNamedCandidate(terminalScan);
  const sequences = findCandidateCallSequences(view, matcher);
  const overCapRanges = sequences.filter(({ overCap }) => overCap);
  const leading = sequences[0]?.start === 0 ? sequences[0] : undefined;
  if (leading?.activeStart !== undefined && (pending.sequenceOverCap || overCapRanges.length > 0)) {
    const activeCandidate = sliceCandidateFrom(candidate, leading.activeStart);
    const suppressor = createOverCapSuppressor(
      createCandidateScanView(activeCandidate),
      matcher,
      true,
    );
    if (suppressor) {
      return { kind: "suppress", suppressor };
    }
    if (leading.activeStart > 0) {
      return { kind: "trim", candidate: activeCandidate };
    }
  }
  if (overCapRanges.length > 0) {
    const text = createRangeRemover(overCapRanges)(candidate.text);
    const suppressor = text ? undefined : createOverCapSuppressor(view, matcher);
    return suppressor ? { kind: "suppress", suppressor } : { kind: "stripped", text };
  }
  if (leading) {
    if (leading.activeStart !== undefined) {
      return !hasNamedCandidate && finalize ? { kind: "false-positive" } : { kind: "pending" };
    }
    if (skipWhitespace(candidate.text, leading.end) === candidate.text.length) {
      return pending.sequenceOverCap || pending.bufferBytes > MAX_PAYLOAD_BYTES
        ? { kind: "stripped", text: "" }
        : { kind: "pending" };
    }
    if (!finalize) {
      const activeStart =
        sequences.at(-1)?.activeStart ?? findTrailingCallPrefix(view, matcher, leading.end)?.start;
      if (activeStart !== undefined) {
        return {
          candidate: sliceCandidateFrom(candidate, activeStart),
          kind: "trim",
          replayedText: candidate.text.slice(0, activeStart),
          removedRanges: sequences,
        };
      }
    }
    return { kind: "stripped", text: createRangeRemover(sequences)(candidate.text) };
  }
  const firstSequence = sequences[0];
  if (firstSequence) {
    if (
      firstSequence.activeStart === undefined &&
      (sequences.length > 1 ||
        skipWhitespace(candidate.text, firstSequence.end) < candidate.text.length)
    ) {
      return { kind: "stripped", text: createRangeRemover(sequences)(candidate.text) };
    }
    return {
      candidate: sliceCandidateFrom(candidate, firstSequence.activeStart ?? firstSequence.start),
      kind: "trim",
      replayedText: candidate.text.slice(0, firstSequence.start),
    };
  }
  const trailingPrefix = findTrailingCallPrefix(view, matcher);
  if (trailingPrefix && trailingPrefix.start > 0 && (!finalize || trailingPrefix.named)) {
    return {
      candidate: sliceCandidateFrom(candidate, trailingPrefix.start),
      kind: "trim",
      replayedText: candidate.text.slice(0, trailingPrefix.start),
    };
  }
  if (
    terminalScan.kind === "prefix" &&
    !hasNamedCandidate &&
    pending.bufferBytes > MAX_PAYLOAD_BYTES
  ) {
    return { kind: "false-positive" };
  }
  if (terminalScan.kind === "prefix" && (!finalize || hasNamedCandidate)) {
    return { kind: "pending" };
  }
  return pending.sequenceOverCap
    ? { kind: "stripped", text: candidate.text }
    : { kind: "false-positive" };
}

export async function* normalizePlainTextToolCallStreamEvents(
  source: AsyncIterable<unknown>,
  options: PlainTextToolCallStreamNormalizerOptions,
): AsyncGenerator {
  let pending: PendingState | undefined;
  let overCapSequenceOpen = false;
  let scrubFuturePartials = false;
  let forceScrubTerminal = false;
  let sawStreamStart = false;
  let preserveTerminalContentIndexes = false;
  const heldTextStarts = new Map<number, Record<string, unknown>>();
  const takeTextStart = (key: number) => {
    const held = heldTextStarts.get(key);
    heldTextStarts.delete(key);
    return held;
  };
  const lineStarts = new Map<number, boolean>();
  const emittedTextUnits = new Map<number, number>();
  const blockTextUnits = new Map<number, number>();
  const protectionChunks: string[] = [];
  let protectionContextLength = 0;
  let protectionContextOverflow = false;
  let protectionBlockContentIndex: number | undefined;
  let protectionBlockStart = 0;
  let protectionBlockPrefixVerdict: PrecedingContextVerdict | undefined;
  let protectionScan = createProtectionScanState();
  let protectionScanAtBlockStart = createProtectionScanState();

  const beginProtectionBlock = (contentIndex: number) => {
    if (protectionBlockContentIndex === contentIndex) {
      return;
    }
    protectionBlockContentIndex = contentIndex;
    protectionBlockStart = protectionContextLength;
    protectionScanAtBlockStart = { ...protectionScan };
    protectionBlockPrefixVerdict = undefined;
  };
  const truncateProtectionContext = (length: number) => {
    while (protectionContextLength > length) {
      const tail = protectionChunks.at(-1);
      if (tail === undefined) {
        protectionContextLength = 0;
        return;
      }
      const retainedLength = tail.length - (protectionContextLength - length);
      if (retainedLength > 0) {
        protectionChunks[protectionChunks.length - 1] = tail.slice(0, retainedLength);
        protectionContextLength = length;
        return;
      }
      protectionChunks.pop();
      protectionContextLength -= tail.length;
    }
  };
  const advanceProtectionContext = (text: string, resetActiveBlock = false) => {
    if (!options.resolveProtectedRanges || protectionContextOverflow) {
      return;
    }
    if (resetActiveBlock) {
      truncateProtectionContext(protectionBlockStart);
      protectionScan = { ...protectionScanAtBlockStart };
    }
    if (protectionContextLength + text.length > MAX_PROTECTION_CONTEXT_CHARS) {
      protectionChunks.length = 0;
      protectionContextLength = 0;
      protectionContextOverflow = true;
      return;
    }
    if (text) {
      protectionChunks.push(text);
      advanceProtectionScanState(protectionScan, text);
    }
    protectionContextLength += text.length;
  };
  const materializeBoundedPrefix = (length: number): string => {
    let result = "";
    for (const chunk of protectionChunks) {
      if (result.length >= length) {
        break;
      }
      result += chunk;
    }
    return result.slice(0, length);
  };

  const forcedScrubSnapshot = createForcedScrubSnapshot(options);

  const scrubSnapshot = (
    value: unknown,
    preserveEmptyTextBlocks = false,
    forceKnownCandidates = false,
  ) => {
    const forced = forceKnownCandidates
      ? forcedScrubSnapshot(value, preserveEmptyTextBlocks)
      : undefined;
    if (forced) {
      return forced;
    }
    const normalized = options.normalizeTerminalMessage({
      allowPromotion: false,
      message: value,
      preserveEmptyTextBlocks,
    });
    return normalized?.kind === "scrubbed" ? normalized : undefined;
  };
  const sanitizeEventPartial = (
    record: Record<string, unknown>,
  ): Record<string, unknown> | undefined => {
    if (record.partial === undefined) {
      return record;
    }
    const projection = scrubSnapshot(record.partial, true, true);
    if (!projection) {
      return record;
    }
    const projected = projectEventIndex(record, projection);
    return projected ? { ...projected, partial: projection.message } : undefined;
  };
  const auxiliarySources = options.projectEventTiming
    ? new WeakMap<
        object,
        {
          first: Record<string, unknown>;
          last: object;
          observed: boolean;
          visible?: boolean;
          queue?: QueueTiming;
        }
      >()
    : undefined;
  const projectPendingAuxEvent = (
    event: Record<string, unknown>,
    projection?: PlainTextToolCallMessageProjection,
  ): Record<string, unknown> | undefined => {
    let eventProjection = projection ?? scrubSnapshot(event.partial, true, true);
    if (!eventProjection) {
      return event;
    }
    let projected = projectEventIndex(event, eventProjection);
    if (!projected && projection) {
      eventProjection = scrubSnapshot(event.partial, true, true);
      if (!eventProjection) {
        return undefined;
      }
      projected = projectEventIndex(event, eventProjection);
    }
    const output =
      projected && Object.hasOwn(event, "partial")
        ? { ...projected, partial: eventProjection.message }
        : projected;
    const original = auxiliarySources?.get(event);
    if (output && original) {
      auxiliarySources?.set(output, original);
    }
    return output;
  };
  const forceProjectPendingAux = (
    candidate: PendingState,
    projection?: PlainTextToolCallMessageProjection,
    retainedTextContentIndex?: number,
  ): Record<string, unknown>[] => {
    return (candidate.entries ?? []).flatMap((event) => {
      if (
        isTextStreamEvent(event) &&
        (event.type !== "text_start" || eventContentIndex(event) !== retainedTextContentIndex)
      ) {
        return [];
      }
      const projected = projectPendingAuxEvent(event, projection);
      return projected ? [projected] : [];
    });
  };

  const buildCandidateReplayChunks = (
    state: CandidatePendingState,
    replayedText: string,
  ): Array<{
    contentIndex: number;
    start: number;
    template: Record<string, unknown>;
    text: string;
  }> => {
    const boundaries = new Set<number>();
    for (const entry of state.entries ?? []) {
      const offset = state.entryOffsets.get(entry);
      if (offset !== undefined && offset > 0 && offset < replayedText.length) {
        boundaries.add(offset);
      }
    }
    const cutsByPart = [...boundaries].toSorted((left, right) => left - right);
    const chunks: Array<{
      contentIndex: number;
      start: number;
      template: Record<string, unknown>;
      text: string;
    }> = [];
    for (const part of state.parts) {
      const end = Math.min(part.end, replayedText.length);
      if (end <= part.start) {
        continue;
      }
      const blockStart = part.start === 0 ? state.snapshotOffset : 0;
      const template = state.templates.get(part.contentIndex) ?? state.template;
      let from = part.start;
      let skip = Math.max(0, (emittedTextUnits.get(part.contentIndex) ?? 0) - blockStart);
      for (const to of [...cutsByPart.filter((cut) => cut > part.start && cut < end), end]) {
        const text = replayedText.slice(from + skip, to);
        if (text) {
          chunks.push({ contentIndex: part.contentIndex, start: from, template, text });
        }
        from = to;
        skip = 0;
      }
    }
    return chunks;
  };
  const applyCandidateTrim = (
    state: CandidatePendingState,
    classification: Extract<PendingClassification, { kind: "trim" }>,
    projection?: PlainTextToolCallMessageProjection,
  ): Record<string, unknown>[] => {
    const trimmed = classification.candidate;
    const output: Record<string, unknown>[] = [];
    const replayChunks =
      classification.replayedText === undefined
        ? []
        : buildCandidateReplayChunks(state, classification.replayedText);
    const removeRanges = createRangeRemover(classification.removedRanges ?? []);
    let replayIndex = 0;
    const flushReplayBefore = (limit: number) => {
      while (replayIndex < replayChunks.length) {
        const chunk = replayChunks[replayIndex];
        if (!chunk || chunk.start >= limit) {
          return;
        }
        replayIndex += 1;
        const text = removeRanges(chunk.text, chunk.start);
        if (!text) {
          continue;
        }
        output.push(createSyntheticTextDelta(chunk.template, text));
        lineStarts.set(
          chunk.contentIndex,
          nextAtLineStart(lineStarts.get(chunk.contentIndex) ?? true, text),
        );
        advanceProtectionContext(text);
      }
    };
    for (const event of state.entries ?? []) {
      if (isTextStreamEvent(event)) {
        continue;
      }
      flushReplayBefore(state.entryOffsets.get(event) ?? Number.POSITIVE_INFINITY);
      const projected = projectPendingAuxEvent(event, projection);
      if (projected) {
        output.push(projected);
      }
    }
    flushReplayBefore(Number.POSITIVE_INFINITY);
    const trimmedOffset = state.buffer.length - trimmed.text.length;
    const retained =
      classification.replayedText !== undefined && trimmedOffset > 0
        ? state.parts.find((part) => part.end > trimmedOffset)
        : undefined;
    state.snapshotOffset = retained
      ? Math.max(
          0,
          (retained.start === 0 ? state.snapshotOffset : 0) + trimmedOffset - retained.start,
        )
      : 0;
    state.buffer = trimmed.text;
    state.bufferBytes = cappedUtf8ByteLength(trimmed.text);
    state.entries = undefined;
    state.entryBytes = 0;
    state.nextScanChars = 256;
    state.parts = trimmed.parts;
    state.sequenceOverCap = classification.replayedText === undefined;
    state.template = {
      ...state.template,
      contentIndex: trimmed.parts[0]?.contentIndex ?? state.template.contentIndex,
    };
    return output;
  };

  let projectionSource: Record<string, unknown> | undefined;
  const emit = (event: unknown, replayed = false): unknown => {
    const record = asOptionalObjectRecord(event);
    if (record && projectionSource && record !== projectionSource) {
      const original = auxiliarySources?.get(record);
      if (original) {
        options.projectEventTiming?.(original.first, record, false, original);
      } else {
        options.projectEventTiming?.(projectionSource, record, replayed);
      }
    }
    if (record?.type === "text_delta" && typeof record.delta === "string") {
      const key = eventContentIndex(record);
      emittedTextUnits.set(key, (emittedTextUnits.get(key) ?? 0) + record.delta.length);
    }
    return event;
  };
  function* emitAll(events: Iterable<unknown>) {
    for (const event of events) {
      yield emit(event, true);
    }
  }

  function* ensureStreamStart() {
    if (!sawStreamStart) {
      yield emit({ type: "start", partial: { role: "assistant", content: [] } });
      sawStreamStart = true;
    }
  }

  const terminalClassification = () =>
    pending?.kind === "candidate" ? classifyPending(pending, options, true) : undefined;
  function* drainPending(
    classification: PendingClassification | undefined,
    projection?: PlainTextToolCallMessageProjection,
    scrubbedDone = false,
  ) {
    if (!pending) {
      return;
    }
    if (pending.kind === "candidate") {
      if (classification?.kind === "trim") {
        yield* emitAll(applyCandidateTrim(pending, classification, projection));
        return;
      }
      if (!scrubbedDone && classification?.kind === "false-positive") {
        yield* emitAll(replayFalsePositiveCandidate(pending));
        return;
      }
      if (
        scrubbedDone &&
        projection &&
        (classification?.kind === "false-positive" ||
          (classification?.kind === "stripped" && classification.text))
      ) {
        const template = projectEventIndex(pending.template, projection);
        if (template) {
          const projectedText = projectedTextForEvent(pending.template, projection);
          const sanitizedText =
            projectedText ?? (classification.kind === "stripped" ? classification.text : "");
          const emittedUnits = emittedTextUnits.get(eventContentIndex(pending.template)) ?? 0;
          const novelText = sanitizedText.slice(projectedText ? emittedUnits : 0);
          if (novelText) {
            yield emit(createSyntheticTextDelta(template, novelText, projection.message), true);
          }
        }
      }
    }
    yield* emitAll(forceProjectPendingAux(pending, projection));
  }

  for await (const sourceEvent of source) {
    let record = asOptionalObjectRecord(sourceEvent);
    projectionSource = record;
    if (!record) {
      yield emit(sourceEvent);
      continue;
    }
    const type = typeof record.type === "string" ? record.type : "";
    sawStreamStart ||= type === "start";
    if (scrubFuturePartials && !pending && type !== "done" && type !== "error") {
      const sanitized = sanitizeEventPartial(record);
      if (!sanitized) {
        continue;
      }
      record = sanitized;
    }

    if (isTextStreamEvent(record)) {
      const text =
        typeof record.delta === "string"
          ? record.delta
          : typeof record.content === "string"
            ? record.content
            : undefined;
      const key = eventContentIndex(record);
      const blockLengthBefore = blockTextUnits.get(key) ?? 0;
      if (text !== undefined) {
        blockTextUnits.set(
          key,
          type === "text_delta" ? blockLengthBefore + text.length : text.length,
        );
      }
      if (type === "text_start" && !text && !pending) {
        const previous = heldTextStarts.get(key);
        if (previous) {
          yield emit(previous);
        }
        heldTextStarts.set(key, record);
        continue;
      }

      if (text === undefined) {
        if (pending?.kind === "candidate") {
          queuePendingEvent(pending, record);
        } else if (!pending) {
          const held = takeTextStart(key);
          if (held) {
            yield emit(held);
          }
          yield emit(record);
        }
        continue;
      }

      let incoming = text;
      let incomingRecord = record;
      const authoritative = type === "text_end";
      beginProtectionBlock(key);
      try {
        if (pending?.kind === "suppressing") {
          if (authoritative) {
            const projection = scrubSnapshot(
              record.partial ?? { role: "assistant", content: incoming },
              true,
              true,
            );
            yield* emitAll(forceProjectPendingAux(pending, projection));
            const projectedText = projection && projectedTextForEvent(record, projection);
            const novelText = projectedText?.slice(emittedTextUnits.get(key) ?? 0);
            if (novelText && projection) {
              yield emit(createSyntheticTextDelta(record, novelText, projection.message), true);
            }
            pending = undefined;
            scrubFuturePartials = true;
            continue;
          }
          const consumed =
            pending.suppressor && consumeOverCapSuppressor(pending.suppressor, incoming);
          if (consumed && !consumed.complete) {
            continue;
          }
          const projection = scrubSnapshot(record.partial, true, true);
          yield* emitAll(forceProjectPendingAux(pending, projection));
          pending = undefined;
          if (consumed) {
            scrubFuturePartials = true;
            overCapSequenceOpen = true;
            incoming = consumed.suffix;
            if (!incoming) {
              pending = { entryBytes: 0, kind: "suppressing" };
              continue;
            }
            incomingRecord = createSyntheticTextDelta(record, incoming, projection?.message);
          }
        }

        if (!pending) {
          const atLineStart = authoritative || overCapSequenceOpen || (lineStarts.get(key) ?? true);
          let callStart = findPotentialCallStart(incoming, atLineStart, options.matcher);
          if (callStart !== null && options.resolveProtectedRanges) {
            if (protectionContextOverflow) {
              callStart = null;
            } else {
              const carriedScan = authoritative ? protectionScanAtBlockStart : protectionScan;
              const cached = protectionBlockPrefixVerdict;
              const candidate = extractStandaloneCandidate(incomingRecord.partial);
              const part = candidate?.parts.find((entry) => entry.contentIndex === key);
              if (candidate && part && (!cached || cached.precedingLength !== part.start)) {
                const trusted =
                  part.start === protectionBlockStart &&
                  (part.start === 0 ||
                    candidate.text.slice(0, part.start) ===
                      materializeBoundedPrefix(protectionBlockStart));
                protectionBlockPrefixVerdict = { precedingLength: part.start, trusted };
              }
              let isProtectedAt =
                protectionBlockPrefixVerdict?.trusted !== false &&
                options.protectedRangesFenceCompatible
                  ? resolveProtectionFastPath(carriedScan, incoming, callStart)
                  : undefined;
              if (!isProtectedAt && candidate) {
                const span =
                  part ??
                  (candidate.parts.length === 0 && key === 0
                    ? { start: 0, end: candidate.text.length }
                    : undefined);
                if (span) {
                  isProtectedAt = resolvePartialProtectionCheck({
                    authoritative,
                    candidate,
                    incoming,
                    part: span,
                    resolveProtectedRanges: options.resolveProtectedRanges,
                  });
                }
              }
              if (!isProtectedAt) {
                const protectionPrefix = authoritative
                  ? materializeBoundedPrefix(protectionBlockStart)
                  : protectionChunks.join("");
                const protectedRanges = options.resolveProtectedRanges(
                  `${protectionPrefix}${incoming}`,
                );
                isProtectedAt = (offset) =>
                  isOffsetInProtectedRanges(protectionPrefix.length + offset, protectedRanges);
              }
              callStart = findPotentialCallStart(
                incoming,
                atLineStart,
                options.matcher,
                isProtectedAt,
              );
            }
          }
          if (callStart === null) {
            const held = takeTextStart(key);
            if (held) {
              yield emit(held);
            }
            yield emit(incomingRecord);
            if (incoming) {
              preserveTerminalContentIndexes ||= overCapSequenceOpen && key > 0;
              overCapSequenceOpen = false;
            }
            lineStarts.set(key, nextAtLineStart(atLineStart, incoming));
            advanceProtectionContext(incoming, authoritative);
            continue;
          }
          const visiblePrefix = incoming.slice(0, callStart);
          advanceProtectionContext(visiblePrefix, authoritative);
          const novelVisiblePrefix = visiblePrefix.slice(
            authoritative ? (emittedTextUnits.get(key) ?? 0) : 0,
          );
          if (novelVisiblePrefix) {
            const held = takeTextStart(key);
            if (held) {
              yield emit(held);
            }
            const visibleProjection = scrubSnapshot(incomingRecord.partial, true, true);
            const visibleTemplate = visibleProjection
              ? projectEventIndex(incomingRecord, visibleProjection)
              : incomingRecord;
            if (visibleTemplate) {
              yield emit(
                createSyntheticTextDelta(
                  visibleTemplate,
                  novelVisiblePrefix,
                  asOptionalObjectRecord(visibleProjection?.message),
                ),
                authoritative,
              );
            }
          }
          const candidateText = incoming.slice(callStart);
          const candidateRecord = { ...incomingRecord };
          if (typeof candidateRecord.delta === "string") {
            candidateRecord.delta = candidateText;
          } else if (!authoritative) {
            candidateRecord.content = candidateText;
          }
          const held = takeTextStart(key);
          const entries = [...(held ? [{ ...held }] : []), candidateRecord];
          const template = eventTemplate(candidateRecord);
          pending = {
            buffer: candidateText,
            bufferBytes: cappedUtf8ByteLength(candidateText),
            entries,
            entryBytes: pendingEntryBytes(entries),
            entryOffsets: new WeakMap(entries.map((entry) => [entry, 0])),
            kind: "candidate",
            nextScanChars: 256,
            parts: [{ contentIndex: key, start: 0, end: candidateText.length }],
            sequenceOverCap: overCapSequenceOpen,
            snapshotOffset: (authoritative ? 0 : blockLengthBefore) + callStart,
            template,
            templates: new Map([[key, template]]),
          };
          overCapSequenceOpen = false;
        } else {
          const partIndex = authoritative
            ? pending.parts.findLastIndex((part) => part.contentIndex === key)
            : -1;
          const part = pending.parts[partIndex];
          if (part) {
            const blockOffset = part.start === 0 ? pending.snapshotOffset : 0;
            const blockText = incoming.slice(blockOffset);
            const previousLength = part.end - part.start;
            const lengthDelta = blockText.length - previousLength;
            const candidateText =
              pending.buffer.slice(0, part.start) + blockText + pending.buffer.slice(part.end);
            const retained = pending.entries?.filter(
              (event) => !isTextStreamEvent(event) || event.type === "text_start",
            );
            pending.buffer = candidateText;
            pending.bufferBytes = cappedUtf8ByteLength(candidateText);
            const bufferedText = createSyntheticTextDelta(
              pending.template,
              candidateText,
              asOptionalObjectRecord(record.partial),
            );
            const snapshotText = { ...incomingRecord, content: incoming };
            pending.entries = [...(retained ?? []), bufferedText, snapshotText];
            pending.entryOffsets.set(bufferedText, 0);
            pending.entryOffsets.set(snapshotText, candidateText.length);
            pending.parts = pending.parts.map((entry, index) =>
              index < partIndex
                ? entry
                : index === partIndex
                  ? { ...entry, end: entry.start + blockText.length }
                  : {
                      ...entry,
                      start: entry.start + lengthDelta,
                      end: entry.end + lengthDelta,
                    },
            );
            pending.template = eventTemplate(incomingRecord);
            pending.templates.set(key, pending.template);
          } else {
            appendPendingText(pending, incoming, incomingRecord);
          }
          if (!incoming && !authoritative) {
            continue;
          }
        }

        const shouldClassify =
          authoritative ||
          pending.bufferBytes > MAX_PAYLOAD_BYTES ||
          pending.buffer.length <= 256 ||
          pending.buffer.length >= pending.nextScanChars;
        if (!shouldClassify) {
          continue;
        }
        const classification = classifyPending(pending, options, authoritative);
        pending.nextScanChars = Math.max(pending.buffer.length + 1, pending.nextScanChars * 2);
        if (classification.kind === "pending") {
          continue;
        }
        if (classification.kind === "trim") {
          scrubFuturePartials = true;
          const partialProjection = scrubSnapshot(record.partial, true, true);
          yield* emitAll(applyCandidateTrim(pending, classification, partialProjection));
          continue;
        }
        if (classification.kind === "suppress") {
          const entries = pending.entries?.filter((event) => !isTextStreamEvent(event));
          scrubFuturePartials = true;
          pending = {
            entries,
            entryBytes: pendingEntryBytes(entries),
            kind: "suppressing",
            suppressor: classification.suppressor,
          };
          continue;
        }
        if (classification.kind === "false-positive") {
          yield* emitAll(replayFalsePositiveCandidate(pending));
          const replayText = pending.buffer;
          pending = undefined;
          if (replayText) {
            overCapSequenceOpen = false;
            lineStarts.set(key, nextAtLineStart(lineStarts.get(key) ?? true, replayText));
            advanceProtectionContext(replayText);
          }
          continue;
        }

        scrubFuturePartials = true;
        const partialProjection = scrubSnapshot(record.partial, true, true);
        const authoritativeProjection: PlainTextToolCallMessageProjection | undefined =
          partialProjection ??
          (authoritative
            ? scrubSnapshot({ role: "assistant", content: pending.buffer }, true, true)
            : undefined);
        const projectedText: string | undefined =
          authoritativeProjection &&
          projectedTextForEvent(pending.template, authoritativeProjection);
        const sanitizedText: string = projectedText ?? classification.text;
        overCapSequenceOpen = sanitizedText.length === 0;
        const contentIndex = eventContentIndex(pending.template);
        const partial =
          partialProjection?.message ??
          (contentIndex === 0
            ? { role: "assistant", content: [{ type: "text", text: sanitizedText }] }
            : undefined);
        yield* emitAll(
          forceProjectPendingAux(
            pending,
            partialProjection,
            sanitizedText ? contentIndex : undefined,
          ),
        );
        const emittedUnits = emittedTextUnits.get(key) ?? 0;
        const novelOffset = projectedText
          ? emittedUnits
          : authoritative
            ? Math.max(0, emittedUnits - pending.snapshotOffset)
            : 0;
        const novelText = sanitizedText.slice(novelOffset);
        preserveTerminalContentIndexes ||= sanitizedText.length > 0 && contentIndex > 0;
        if (novelText) {
          yield emit(createSyntheticTextDelta(pending.template, novelText, partial), true);
        }
        lineStarts.set(key, nextAtLineStart(lineStarts.get(key) ?? true, sanitizedText));
        advanceProtectionContext(sanitizedText);
        pending = undefined;
      } finally {
        if (authoritative) {
          emittedTextUnits.delete(key);
          blockTextUnits.delete(key);
          protectionBlockContentIndex = undefined;
          protectionBlockStart = protectionContextLength;
        }
      }
      continue;
    }

    if (type === "done") {
      let normalized = options.normalizeTerminalMessage({
        allowPromotion: record.reason === "stop" || record.reason === "toolUse",
        message: record.message,
        preserveEmptyTextBlocks: preserveTerminalContentIndexes,
      });
      const terminalCandidate =
        !normalized && !forceScrubTerminal
          ? extractStandaloneCandidate(record.message, false)
          : undefined;
      if (
        forceScrubTerminal ||
        (terminalCandidate &&
          findCandidateCallSequences(
            createCandidateScanView(terminalCandidate, options.resolveProtectedRanges),
            options.matcher,
          ).some((sequence) => sequence.activeStart !== undefined))
      ) {
        const projection = scrubSnapshot(record.message, preserveTerminalContentIndexes, true);
        normalized = projection ? { kind: "scrubbed", ...projection } : undefined;
      }
      if (normalized?.kind === "promoted") {
        yield* ensureStreamStart();
        const promoted = [...options.createPromotedToolCallEvents(normalized.message)];
        const auxiliary =
          pending?.kind === "candidate" ? forceProjectPendingAux(pending, normalized) : [];
        yield* emitAll(orderByContentIndex([...promoted, ...auxiliary], normalized.message));
        yield emit({ ...record, reason: "toolUse", message: normalized.message });
      } else {
        const classification = terminalClassification();
        const projection =
          normalized ??
          (pending && classification?.kind !== "false-positive"
            ? scrubSnapshot(record.message, true, true)
            : undefined);
        yield* drainPending(classification, projection, Boolean(normalized));
        yield emit(projection ? { ...record, message: projection.message } : record);
      }
      if (options.stopAfterDone) {
        return;
      }
      pending = undefined;
      overCapSequenceOpen = false;
      scrubFuturePartials = false;
      forceScrubTerminal = false;
      sawStreamStart = false;
      preserveTerminalContentIndexes = false;
      heldTextStarts.clear();
      lineStarts.clear();
      emittedTextUnits.clear();
      blockTextUnits.clear();
      protectionChunks.length = 0;
      protectionContextLength = 0;
      protectionContextOverflow = false;
      protectionBlockContentIndex = undefined;
      protectionBlockStart = 0;
      protectionScan = createProtectionScanState();
      protectionScanAtBlockStart = createProtectionScanState();
      continue;
    }

    if (type === "error") {
      const classification = terminalClassification();
      const knownCandidate = pending !== undefined && classification?.kind !== "false-positive";
      const streamedPartial = scrubSnapshot(record.partial, true, knownCandidate);
      const streamedError = scrubSnapshot(
        record.error,
        preserveTerminalContentIndexes,
        knownCandidate,
      );
      yield* drainPending(classification, streamedPartial ?? streamedError);
      yield emit({
        ...record,
        ...(streamedPartial ? { partial: streamedPartial.message } : {}),
        ...(streamedError ? { error: streamedError.message } : {}),
      });
      return;
    }

    if (!pending) {
      for (const held of heldTextStarts.values()) {
        yield emit(held);
      }
      heldTextStarts.clear();
      yield emit(record);
      continue;
    }
    if (!pending.entries) {
      const sanitized = sanitizeEventPartial(record);
      if (sanitized) {
        yield emit(sanitized);
      }
      continue;
    }
    queuePendingEvent(pending, record);
    if (auxiliarySources && projectionSource) {
      const tail = pending.entries.at(-1);
      if (tail) {
        let timing = auxiliarySources.get(tail);
        if (!timing) {
          const queue = options.resolveQueueToolTiming?.();
          timing = {
            first: projectionSource,
            last: projectionSource,
            queue,
            observed: typeof queue === "function",
          };
          auxiliarySources.set(tail, timing);
        } else {
          timing.last = projectionSource;
        }
        if (
          !timing.visible &&
          (record.type === "toolcall_delta" || record.type === "thinking_delta") &&
          typeof record.delta === "string" &&
          typeof tail.delta === "string"
        ) {
          if (
            !timing.observed &&
            timing.visible === undefined &&
            Boolean(timing.first.buffered) !== Boolean(projectionSource.buffered)
          ) {
            const priorLength = tail.delta.length - record.delta.length;
            timing.visible = /\S/u.test(tail.delta.slice(0, priorLength));
          }
          if ((timing.observed || timing.visible === false) && record.delta.trim()) {
            timing.first = projectionSource;
            timing.visible = true;
          }
        }
        if (
          typeof timing.queue === "object" &&
          typeof tail.delta === "string" &&
          (record.type === "toolcall_delta" || record.type === "thinking_delta")
        ) {
          timing.queue.record(timing, projectionSource, tail.delta.length);
        } else if (
          typeof timing.queue === "function" &&
          record.type === "toolcall_delta" &&
          typeof record.delta === "string" &&
          typeof tail.delta === "string" &&
          record.delta
        ) {
          timing.queue(
            timing,
            projectionSource,
            tail.delta.length - record.delta.length,
            tail.delta.length,
          );
        }
      }
    }
    if (pending.entryBytes <= MAX_PAYLOAD_BYTES && pending.entries.length <= MAX_PENDING_EVENTS) {
      continue;
    }
    if (pending.kind === "candidate") {
      const classification = classifyPending(pending, options);
      if (classification.kind === "false-positive") {
        yield* emitAll(replayFalsePositiveCandidate(pending));
        advanceProtectionContext(pending.buffer);
        pending = undefined;
        continue;
      }
      if (classification.kind === "trim") {
        yield* emitAll(applyCandidateTrim(pending, classification));
      } else if (classification.kind === "suppress") {
        pending = {
          kind: "suppressing",
          entries: pending.entries,
          entryBytes: 0,
          suppressor: classification.suppressor,
        };
      }
      scrubFuturePartials = true;
    }
    forceScrubTerminal = true;
    yield* ensureStreamStart();
    yield* emitAll(forceProjectPendingAux(pending));
    pending.entries = undefined;
    pending.entryBytes = 0;
  }

  if (pending) {
    yield* drainPending(terminalClassification());
  }
  for (const held of heldTextStarts.values()) {
    yield emit(held);
  }
}
