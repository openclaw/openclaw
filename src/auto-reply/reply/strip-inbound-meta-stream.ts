import { safeParseJsonRecord } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  createConditionalTextProjector,
  type TextFilter,
  type TextProjection,
  type TextProjectionEvictionPrefix,
  type TextProjector,
} from "../../shared/text/text-projection.js";
import { MESSAGE_TOOL_DELIVERY_HINTS } from "./delivery-hints.js";
import {
  metadataBlockEnd,
  stripInboundMetadata,
  stripTrailingLineBreaks,
} from "./strip-inbound-meta-block.js";
import {
  ACTIVE_MEMORY_CLOSE_TAG,
  ACTIVE_MEMORY_CONTEXT_HEADER,
  ACTIVE_MEMORY_OPEN_TAG,
  CHANNEL_CONTEXT_HEADER,
  EVICTED_REQUESTER_PROFILE_HEADER,
  INBOUND_CONTEXT_MARKER,
  INBOUND_METADATA_SENTINELS,
  LEADING_TIMESTAMP_PREFIX_RE,
  LEGACY_REQUESTER_PROFILE_HINT,
  findTextLine,
  hasPotentialLeadingTimestamp,
  isInboundContextHeaderLine,
  isMessageToolDeliveryHintLine,
  readTextLine,
  skipEmptyLines,
  trimInboundStreamBoundary,
  type TextLine,
} from "./strip-inbound-meta-shared.js";

function isPotentialDeliveryHintLine(line: string): boolean {
  const candidate = line.trimStart().trimEnd();
  return MESSAGE_TOOL_DELIVERY_HINTS.some((hint) => hint.startsWith(candidate));
}

function isPotentialActiveMemoryHeader(line: string): boolean {
  const candidate = line.trimStart().trimEnd();
  return ACTIVE_MEMORY_CONTEXT_HEADER.startsWith(candidate);
}

function suffixThatMayStartMarker(text: string): number {
  for (
    let length = Math.min(INBOUND_CONTEXT_MARKER.length - 1, text.length);
    length > 0;
    length--
  ) {
    if (INBOUND_CONTEXT_MARKER.startsWith(text.slice(-length))) {
      return length;
    }
  }
  return 0;
}

/**
 * Consume complete inbound metadata blocks once and retain only the current line or
 * unfinished block that can still change. The canonical stream can otherwise rescan
 * every preceding byte after its first metadata marker appears.
 */
export function createInboundMetadataStreamProjector(options?: {
  preserveBoundaryWhitespace?: boolean;
  withholdUnclosedActiveMemory?: boolean;
}): TextProjector {
  let body = "";
  let cursor = 0;
  let lineStart = 0;
  let lineBodyStart = 0;
  let published = "";
  let discardSuffix = false;
  let holdLine = false;
  let holdLineMayBeRejected = false;
  let skipBlankLines = false;
  let removedMetadata = false;
  let sourceLength = 0;
  let lineMayStartMetadata = true;
  let metadataSentinelActive = false;
  let metadataSentinelProbe = createInboundMetadataProbe();
  let passthroughStart: number | null = 0;
  let passthroughScan = 0;
  let passthroughHasVisibleText = false;
  let pendingActiveMemorySourceStart: number | null = null;
  let pendingActiveMemoryOutputStart: number | null = null;
  let activeMemorySourceStart: number | null = null;
  let activeMemoryOutputStart: number | null = null;
  let activeMemoryOpen = false;
  let provisionalActiveMemoryCloseStart: number | null = null;
  let channelContextStart = 0;
  let heldBlockAnchor: TextProjectionEvictionPrefix | null = null;
  let heldLineAnchor: TextProjectionEvictionPrefix | null = null;
  let appendOnly = true;
  let leadingTimestampConsumed = false;
  let consumingTimestampPadding = false;
  let metadataBlockRemoved = false;
  let postMetadataTimestampConsumed = false;

  const reset = () => {
    body = "";
    cursor = 0;
    lineStart = 0;
    lineBodyStart = 0;
    published = "";
    discardSuffix = false;
    holdLine = false;
    holdLineMayBeRejected = false;
    skipBlankLines = false;
    removedMetadata = false;
    sourceLength = 0;
    lineMayStartMetadata = true;
    metadataSentinelActive = false;
    metadataSentinelProbe = createInboundMetadataProbe();
    passthroughStart = 0;
    passthroughScan = 0;
    passthroughHasVisibleText = false;
    pendingActiveMemorySourceStart = null;
    pendingActiveMemoryOutputStart = null;
    activeMemorySourceStart = null;
    activeMemoryOutputStart = null;
    activeMemoryOpen = false;
    provisionalActiveMemoryCloseStart = null;
    channelContextStart = 0;
    heldBlockAnchor = null;
    heldLineAnchor = null;
    appendOnly = true;
    leadingTimestampConsumed = false;
    consumingTimestampPadding = false;
    metadataBlockRemoved = false;
    postMetadataTimestampConsumed = false;
  };

  const materializeTo = (text: string, end: number) => {
    if (passthroughStart === null) {
      return;
    }
    body += text.slice(passthroughStart, end);
    passthroughStart = null;
  };
  const resumePassthrough = (end: number) => {
    if (body.length === 0) {
      passthroughStart = end;
      passthroughScan = end;
      passthroughHasVisibleText = false;
    }
  };
  const currentText = (text: string) => {
    if (provisionalActiveMemoryCloseStart !== null) {
      const prefix =
        activeMemoryOutputStart !== null ? body.slice(0, activeMemoryOutputStart) : body;
      return options?.preserveBoundaryWhitespace ? prefix : trimInboundStreamBoundary(prefix);
    }
    if (
      options?.withholdUnclosedActiveMemory &&
      (pendingActiveMemorySourceStart !== null || activeMemorySourceStart !== null)
    ) {
      const outputStart =
        activeMemorySourceStart !== null ? activeMemoryOutputStart : pendingActiveMemoryOutputStart;
      const prefix = outputStart !== null ? body.slice(0, outputStart) : body;
      return prefix.replace(/^(?:\r?\n)+/u, "");
    }
    if (
      skipBlankLines &&
      removedMetadata &&
      !text.slice(cursor).includes("\n") &&
      text.slice(cursor).trim() === ""
    ) {
      const visible = passthroughStart !== null ? text.slice(passthroughStart, cursor) : body;
      return options?.preserveBoundaryWhitespace ? visible : trimInboundStreamBoundary(visible);
    }
    if (!removedMetadata && !metadataSentinelActive && !hasPotentialLeadingTimestamp(text)) {
      return text;
    }
    const projected =
      body.length === 0 && passthroughStart !== null ? text.slice(passthroughStart) : body;
    return options?.preserveBoundaryWhitespace ? projected : trimInboundStreamBoundary(projected);
  };
  const startNextLine = (next: number) => {
    cursor = next;
    lineStart = next;
    lineBodyStart = body.length;
    lineMayStartMetadata = true;
  };
  const advanceRaw = (text: string, end: number) => {
    if (passthroughStart === null) {
      body += text.slice(cursor, end);
    }
    cursor = end;
  };
  const scanPassthrough = (text: string, end: number) => {
    if (passthroughStart === null || passthroughHasVisibleText) {
      return;
    }
    while (passthroughScan < end) {
      const code = text.charCodeAt(passthroughScan++);
      if (code !== 10 && code !== 13) {
        passthroughHasVisibleText = true;
        return;
      }
    }
  };
  const hasVisiblePrefix = (text: string) => {
    if (body.length > 0) {
      return true;
    }
    scanPassthrough(text, cursor);
    return passthroughHasVisibleText;
  };
  const consumePassthroughSeparators = (text: string, end: number) => {
    scanPassthrough(text, end);
    if (passthroughStart !== null && !passthroughHasVisibleText) {
      passthroughStart = end;
      passthroughScan = end;
    }
  };
  const prepareCurrentLine = (text: string) => {
    const wasPassthrough = passthroughStart !== null;
    materializeTo(text, lineStart);
    if (wasPassthrough) {
      lineBodyStart = body.length;
    }
    body = body.slice(0, lineBodyStart);
  };
  const holdCurrentLine = (text: string, anchor?: TextProjectionEvictionPrefix) => {
    prepareCurrentLine(text);
    cursor = lineStart;
    holdLine = true;
    holdLineMayBeRejected = false;
    heldBlockAnchor = anchor ?? null;
    heldLineAnchor = null;
    appendOnly = false;
  };

  const contextBlockEvictionAnchor = (
    text: string,
    header: TextLine,
  ): TextProjectionEvictionPrefix => {
    const requesterProfileHeader =
      header.trimmed === `Conversation info: ${INBOUND_CONTEXT_MARKER}` ||
      header.trimmed === EVICTED_REQUESTER_PROFILE_HEADER;
    const headerLine = requesterProfileHeader
      ? EVICTED_REQUESTER_PROFILE_HEADER
      : `Sender: ${INBOUND_CONTEXT_MARKER}`;
    const first = readTextLine(text, header.next);
    const blockEnd = metadataBlockEnd(text, header);
    if (blockEnd > text.length) {
      const firstRaw = first ? text.slice(first.start, first.end).replace(/\r$/u, "") : "";
      const firstPending = Boolean(first && first.next > text.length);
      const fencePartial = firstPending && firstRaw && "```json".startsWith(firstRaw.trim());
      const fence = first?.trimmed === "```json" ? "```json\n" : firstRaw;
      if (first?.trimmed === "```json" || fencePartial) {
        return { prefix: `${headerLine}\n${fence}`, order: header.start };
      }
      return { prefix: `${headerLine}\n`, order: header.start };
    }
    const close = first?.trimmed === "```json" ? findTextLine(text, "```", first.next) : undefined;
    let candidate = "";
    if (close) {
      let line = readTextLine(text, close.next);
      while (line && line.trimmed === "") {
        line = readTextLine(text, line.next);
      }
      if (line && LEGACY_REQUESTER_PROFILE_HINT.startsWith(line.trimmed)) {
        const raw = text.slice(line.start, line.end).replace(/\r$/u, "");
        candidate =
          line.next <= text.length && raw === LEGACY_REQUESTER_PROFILE_HINT
            ? `${LEGACY_REQUESTER_PROFILE_HINT}\n`
            : line.trimmed;
      }
    }
    return {
      prefix: [headerLine, "```json", '{"requester_profile":{}}', "```", "", candidate].join("\n"),
      order: header.start,
    };
  };
  const canConsumeLeadingTimestamp = (text: string, offset: number) =>
    ((offset === 0 && !leadingTimestampConsumed) ||
      (metadataBlockRemoved && !postMetadataTimestampConsumed && !hasVisiblePrefix(text))) &&
    cursor === offset;

  const consumeLeadingTimestamp = (text: string, timestampEnd: number, offset: number) => {
    if (offset === 0) {
      leadingTimestampConsumed = true;
    } else {
      postMetadataTimestampConsumed = true;
    }
    prepareCurrentLine(text);
    removedMetadata = true;
    appendOnly = false;
    resumePassthrough(timestampEnd);
    cursor = timestampEnd;
    lineStart = timestampEnd;
    lineBodyStart = body.length;
    lineMayStartMetadata = true;
    // The timestamp prefix owns its trailing ASCII spaces; they can arrive in the next delta.
    consumingTimestampPadding = cursor === text.length;
    holdLine = false;
    holdLineMayBeRejected = false;
  };

  const settleLeadingTimestamp = (text: string) => {
    if (!holdLine || !canConsumeLeadingTimestamp(text, lineStart)) {
      return false;
    }
    const timestamp = LEADING_TIMESTAMP_PREFIX_RE.exec(text.slice(lineStart));
    if (timestamp?.index !== 0) {
      return false;
    }
    consumeLeadingTimestamp(text, lineStart + timestamp[0].length, lineStart);
    return true;
  };

  const jsonBlockLookaheadIsSettled = (text: string, header: TextLine) => {
    const first = readTextLine(text, header.next);
    if (first?.trimmed !== "```json") {
      return true;
    }
    const close = findTextLine(text, "```", first.next);
    if (!close) {
      return true;
    }
    const requesterProfileHeader =
      header.trimmed === `Conversation info: ${INBOUND_CONTEXT_MARKER}` ||
      header.trimmed === EVICTED_REQUESTER_PROFILE_HEADER;
    if (!requesterProfileHeader) {
      return true;
    }
    const parsed = safeParseJsonRecord(text.slice(first.next, close.start));
    if (
      header.trimmed !== EVICTED_REQUESTER_PROFILE_HEADER &&
      (!isRecord(parsed) ||
        !isRecord(parsed.requester_profile) ||
        "requester_profile_hint" in parsed)
    ) {
      return true;
    }
    let line = readTextLine(text, close.next);
    while (line && line.trimmed === "") {
      line = readTextLine(text, line.next);
    }
    if (!line) {
      return false;
    }
    if (line.start === close.next) {
      return true;
    }
    const rawLine = text.slice(line.start, line.end).replace(/\r$/u, "");
    if (line.next > text.length) {
      return !LEGACY_REQUESTER_PROFILE_HINT.startsWith(line.trimmed);
    }
    if (rawLine !== LEGACY_REQUESTER_PROFILE_HINT) {
      return true;
    }
    const separator = readTextLine(text, line.next);
    if (!separator) {
      return false;
    }
    if (separator.next > text.length) {
      return separator.trimmed !== "";
    }
    return true;
  };

  const processCompleteLine = (text: string, newline: number): boolean => {
    const next = newline + 1;
    if (holdLine) {
      body = body.slice(0, lineBodyStart);
      appendOnly = false;
      cursor = lineStart;
      holdLine = false;
      holdLineMayBeRejected = false;
    }
    const trimmed = text.slice(lineStart, newline).trim();

    if (activeMemorySourceStart !== null) {
      if (activeMemoryOpen) {
        if (trimmed === ACTIVE_MEMORY_CLOSE_TAG) {
          if (passthroughStart !== null) {
            materializeTo(text, activeMemorySourceStart);
          } else if (activeMemoryOutputStart !== null) {
            body = body.slice(0, activeMemoryOutputStart);
          }
          removedMetadata = true;
          metadataBlockRemoved = true;
          appendOnly = false;
          activeMemorySourceStart = null;
          activeMemoryOutputStart = null;
          activeMemoryOpen = false;
          const resumeAt = skipEmptyLines(text, next, true, true);
          resumePassthrough(resumeAt);
          startNextLine(resumeAt);
          skipBlankLines = true;
          return true;
        }
        advanceRaw(text, next);
        startNextLine(next);
        return true;
      }
      if (trimmed === ACTIVE_MEMORY_OPEN_TAG) {
        activeMemoryOpen = true;
        advanceRaw(text, next);
        startNextLine(next);
        return true;
      }
      activeMemorySourceStart = null;
      activeMemoryOutputStart = null;
      appendOnly = false;
    }

    if (pendingActiveMemorySourceStart !== null) {
      if (trimmed === ACTIVE_MEMORY_OPEN_TAG) {
        activeMemorySourceStart = pendingActiveMemorySourceStart;
        activeMemoryOutputStart = pendingActiveMemoryOutputStart;
        pendingActiveMemorySourceStart = null;
        pendingActiveMemoryOutputStart = null;
        activeMemoryOpen = true;
        advanceRaw(text, next);
        startNextLine(next);
        return true;
      }
      pendingActiveMemorySourceStart = null;
      pendingActiveMemoryOutputStart = null;
      appendOnly = false;
    }

    if (trimmed === ACTIVE_MEMORY_CONTEXT_HEADER) {
      prepareCurrentLine(text);
      pendingActiveMemorySourceStart = lineStart;
      pendingActiveMemoryOutputStart = body.length;
      appendOnly = false;
      advanceRaw(text, next);
      startNextLine(next);
      return true;
    }

    if (isMessageToolDeliveryHintLine(trimmed)) {
      prepareCurrentLine(text);
      removedMetadata = true;
      metadataBlockRemoved = true;
      appendOnly = false;
      resumePassthrough(next);
      startNextLine(next);
      return true;
    }
    if (trimmed === CHANNEL_CONTEXT_HEADER) {
      prepareCurrentLine(text);
      removedMetadata = true;
      metadataBlockRemoved = true;
      appendOnly = false;
      channelContextStart = lineStart;
      discardSuffix = true;
      body = stripTrailingLineBreaks(body);
      passthroughStart = null;
      cursor = text.length;
      return false;
    }
    if (isInboundContextHeaderLine(trimmed)) {
      prepareCurrentLine(text);
      appendOnly = false;
      const header = readTextLine(text, lineStart)!;
      const blockEnd = metadataBlockEnd(text, header);
      if (blockEnd > text.length || !jsonBlockLookaheadIsSettled(text, header)) {
        holdCurrentLine(text, contextBlockEvictionAnchor(text, header));
        return false;
      }
      removedMetadata = true;
      metadataBlockRemoved = true;
      resumePassthrough(blockEnd);
      startNextLine(blockEnd);
      return true;
    }

    advanceRaw(text, next);
    startNextLine(next);
    return true;
  };

  const processIncompleteLine = (text: string) => {
    if (
      activeMemorySourceStart !== null &&
      activeMemoryOpen &&
      text.slice(lineStart).trim() === ACTIVE_MEMORY_CLOSE_TAG
    ) {
      advanceRaw(text, text.length);
      provisionalActiveMemoryCloseStart = lineStart;
      return;
    }
    if (pendingActiveMemorySourceStart !== null) {
      const candidate = text.slice(lineStart).trim();
      if (!ACTIVE_MEMORY_OPEN_TAG.startsWith(candidate)) {
        pendingActiveMemorySourceStart = null;
        pendingActiveMemoryOutputStart = null;
        appendOnly = false;
      }
    }
    let lineStartCandidate = false;
    if (lineMayStartMetadata) {
      const startProbe = text.slice(lineStart, Math.min(text.length, lineStart + 512));
      const withoutLeading = startProbe.trimStart();
      const first = withoutLeading.charAt(0);
      if (first && first !== "C" && first !== "D") {
        lineMayStartMetadata = false;
      } else {
        const maxHint = Math.max(...MESSAGE_TOOL_DELIVERY_HINTS.map((hint) => hint.length));
        const candidate = text.slice(
          lineStart + (startProbe.length - withoutLeading.length),
          Math.min(text.length, lineStart + 512 + maxHint),
        );
        if (!isPotentialActiveMemoryHeader(candidate) && !isPotentialDeliveryHintLine(candidate)) {
          lineMayStartMetadata = false;
        } else {
          lineStartCandidate = true;
        }
      }
    }
    const markerStart = text.indexOf(
      INBOUND_CONTEXT_MARKER,
      Math.max(lineStart, cursor - INBOUND_CONTEXT_MARKER.length + 1),
    );
    const tailStart = Math.max(cursor, lineStart, text.length - INBOUND_CONTEXT_MARKER.length + 1);
    const markerTail = suffixThatMayStartMarker(text.slice(tailStart));
    if (
      holdLineMayBeRejected &&
      !lineStartCandidate &&
      markerStart < 0 &&
      markerTail === 0 &&
      !isInboundContextHeaderLine(text.slice(lineStart).trim()) &&
      !hasPotentialLeadingTimestamp(text.slice(lineStart))
    ) {
      holdLine = false;
      holdLineMayBeRejected = false;
      body = body.slice(0, lineBodyStart);
      appendOnly = false;
      cursor = lineStart;
    }
    if (holdLine || markerStart >= 0 || lineStartCandidate || markerTail > 0) {
      prepareCurrentLine(text);
      appendOnly = false;
      const candidateLine = text.slice(lineStart);
      body += stripInboundMetadata(candidateLine);
      cursor = text.length;
      holdLine = true;
      holdLineMayBeRejected = true;
      heldBlockAnchor = null;
      if (candidateLine.length <= 1024) {
        heldLineAnchor = { prefix: candidateLine, order: lineStart };
      } else {
        const marker = candidateLine.lastIndexOf(INBOUND_CONTEXT_MARKER);
        heldLineAnchor =
          marker >= 0
            ? { prefix: `x${INBOUND_CONTEXT_MARKER}`, order: lineStart + marker }
            : {
                prefix: candidateLine.slice(-INBOUND_CONTEXT_MARKER.length),
                order: text.length - INBOUND_CONTEXT_MARKER.length,
              };
      }
      return;
    }
    advanceRaw(text, text.length);
  };

  const process = (text: string) => {
    if (discardSuffix) {
      cursor = text.length;
      return;
    }
    while (cursor < text.length) {
      if (consumingTimestampPadding) {
        let next = cursor;
        while (text[next] === " ") {
          next += 1;
        }
        if (next === text.length) {
          cursor = next;
          lineStart = next;
          lineBodyStart = body.length;
          resumePassthrough(next);
          return;
        }
        consumingTimestampPadding = false;
        if (next > cursor) {
          cursor = next;
          lineStart = next;
          lineBodyStart = body.length;
          resumePassthrough(next);
        }
      }
      if (settleLeadingTimestamp(text)) {
        continue;
      }
      if (skipBlankLines) {
        const newline = text.indexOf("\n", cursor);
        if (newline < 0) {
          if (text.slice(cursor).trim() !== "") {
            skipBlankLines = false;
          } else {
            return;
          }
        } else {
          if (text.slice(cursor, newline).trim() === "") {
            consumePassthroughSeparators(text, newline + 1);
            cursor = newline + 1;
            lineStart = cursor;
            lineBodyStart = body.length;
            continue;
          }
          skipBlankLines = false;
        }
      }

      if (!hasVisiblePrefix(text) && canConsumeLeadingTimestamp(text, cursor)) {
        const remaining = text.slice(cursor);
        const timestamp = LEADING_TIMESTAMP_PREFIX_RE.exec(remaining);
        if (timestamp?.index === 0) {
          consumeLeadingTimestamp(text, cursor + timestamp[0].length, cursor);
          continue;
        }
        if (hasPotentialLeadingTimestamp(remaining)) {
          prepareCurrentLine(text);
          appendOnly = false;
          body += stripInboundMetadata(remaining);
          cursor = text.length;
          holdLine = true;
          holdLineMayBeRejected = true;
          heldBlockAnchor = null;
          heldLineAnchor = {
            prefix: remaining.length <= 64 ? remaining : remaining.slice(0, 64),
            order: cursor,
          };
          return;
        }
      }

      const newline = text.indexOf("\n", cursor);
      if (newline < 0) {
        processIncompleteLine(text);
        return;
      }
      if (!processCompleteLine(text, newline)) {
        return;
      }
    }
  };

  const result = (input: TextProjection, text: string, delta: string | null): TextProjection => {
    const previous = published;
    published = text;
    const nextDelta =
      delta === null
        ? null
        : appendOnly && text.length >= previous.length
          ? text.slice(previous.length)
          : null;
    appendOnly = true;
    return text === input.text && nextDelta === input.delta ? input : { text, delta: nextDelta };
  };

  const observeMetadataSentinel = (input: TextProjection, fullText = false) => {
    const wasActive = metadataSentinelActive;
    metadataSentinelActive = metadataSentinelProbe(
      fullText ? { text: input.text, delta: null } : input,
    );
    if (!wasActive && metadataSentinelActive) {
      appendOnly = false;
    }
  };

  let lastSource = "";
  const projector: TextProjector = (input) => {
    lastSource = input.text;
    if (input.delta === "") {
      observeMetadataSentinel(input);
      return { text: currentText(input.text), delta: "" };
    }
    if (
      input.delta !== null &&
      provisionalActiveMemoryCloseStart !== null &&
      input.text.length === sourceLength + input.delta.length
    ) {
      observeMetadataSentinel(input);
      const closeLine = input.text.slice(provisionalActiveMemoryCloseStart);
      const newline = closeLine.indexOf("\n");
      const settledLine = newline < 0 ? closeLine : closeLine.slice(0, newline);
      const validClose = settledLine.trim() === ACTIVE_MEMORY_CLOSE_TAG;
      sourceLength = input.text.length;
      if (!validClose) {
        provisionalActiveMemoryCloseStart = null;
        process(input.text);
        return result(input, currentText(input.text), input.delta);
      }
      if (newline >= 0) {
        provisionalActiveMemoryCloseStart = null;
        process(input.text);
      } else {
        advanceRaw(input.text, input.text.length);
        cursor = input.text.length;
      }
      return result(input, currentText(input.text), input.delta);
    }
    if (input.delta === null) {
      reset();
      sourceLength = input.text.length;
      observeMetadataSentinel(input);
      process(input.text);
      return result(input, currentText(input.text), null);
    }
    const replaced = input.text.length !== sourceLength + input.delta.length;
    if (replaced) {
      reset();
    }
    sourceLength = input.text.length;
    observeMetadataSentinel(input, replaced);
    process(input.text);
    return result(input, currentText(input.text), input.delta);
  };

  projector.getEvictionPrefix = () => {
    if (activeMemorySourceStart !== null || provisionalActiveMemoryCloseStart !== null) {
      return {
        prefix: `${ACTIVE_MEMORY_CONTEXT_HEADER}\n${ACTIVE_MEMORY_OPEN_TAG}\n`,
        order: activeMemorySourceStart ?? provisionalActiveMemoryCloseStart ?? 0,
      };
    }
    if (pendingActiveMemorySourceStart !== null) {
      const pendingLine = lastSource
        .slice(Math.max(lastSource.lastIndexOf("\n"), lastSource.lastIndexOf("\r")) + 1)
        .trim();
      const partialOpener =
        pendingLine && ACTIVE_MEMORY_OPEN_TAG.startsWith(pendingLine) ? pendingLine : "";
      return {
        prefix: `${ACTIVE_MEMORY_CONTEXT_HEADER}\n${partialOpener}`,
        order: pendingActiveMemorySourceStart,
      };
    }
    if (discardSuffix) {
      return { prefix: `${CHANNEL_CONTEXT_HEADER}\n`, order: channelContextStart };
    }
    if (holdLine) {
      return heldBlockAnchor ?? heldLineAnchor ?? undefined;
    }
    if (skipBlankLines) {
      return {
        prefix: `${ACTIVE_MEMORY_CONTEXT_HEADER}\n${ACTIVE_MEMORY_OPEN_TAG}\n${ACTIVE_MEMORY_CLOSE_TAG}\n`,
        order: 0,
      };
    }
    if (removedMetadata && !hasVisiblePrefix(lastSource)) {
      return { prefix: `Sender: ${INBOUND_CONTEXT_MARKER}\n\n`, order: 0 };
    }
    return undefined;
  };
  return projector;
}

/** Drops an active-memory block whose closing line never arrived. */
export function stripUnclosedActiveMemorySuffix(text: string): string {
  if (!text.includes(ACTIVE_MEMORY_OPEN_TAG)) {
    return text;
  }
  let header = findTextLine(text, ACTIVE_MEMORY_CONTEXT_HEADER);
  while (header) {
    const open = readTextLine(text, header.next);
    if (open?.trimmed === ACTIVE_MEMORY_OPEN_TAG) {
      const close = findTextLine(text, ACTIVE_MEMORY_CLOSE_TAG, open.next);
      if (!close) {
        return text.slice(0, header.start);
      }
    }
    header = findTextLine(text, ACTIVE_MEMORY_CONTEXT_HEADER, header.next);
  }
  return text;
}

/** Probe appended bytes only until canonical metadata can affect the visible text. */
export function inboundMetadataTextFilter(
  streaming = false,
  options?: Parameters<typeof createInboundMetadataStreamProjector>[0],
): TextFilter {
  const transform = options?.withholdUnclosedActiveMemory
    ? (text: string) => stripUnclosedActiveMemorySuffix(stripInboundMetadata(text))
    : stripInboundMetadata;
  return {
    transform,
    create: streaming
      ? () => createInboundMetadataStreamProjector(options)
      : () => createConditionalTextProjector(transform, createInboundMetadataProbe()),
  };
}

export function createInboundMetadataProbe(): (input: TextProjection) => boolean {
  const scanOverlap = Math.max(...INBOUND_METADATA_SENTINELS.map((token) => token.length - 1));
  let active = false;
  let tail = "";
  let contextOffset = 0;
  let timestampHead: string | null = "";
  let timestampOpen = false;
  return ({ text, delta }) => {
    if (active) {
      return true;
    }
    const appended = delta ?? text;
    const scan = tail + appended;
    tail = scan.slice(-scanOverlap);
    if (INBOUND_METADATA_SENTINELS.some((token) => scan.includes(token))) {
      active = true;
      return true;
    }
    let timestampTail = appended;
    if (timestampHead !== null) {
      const needed = 21 - timestampHead.length;
      timestampHead += appended.slice(0, needed);
      timestampTail = appended.slice(needed);
      if (timestampHead.length === 21) {
        timestampOpen = LEADING_TIMESTAMP_PREFIX_RE.test(timestampHead + "]");
        timestampHead = null;
      }
    }
    if (timestampOpen && timestampTail.includes("]")) {
      active = true;
      return true;
    }
    for (const char of appended) {
      if (char === "\n" || char === "\r" || char === "\u2028" || char === "\u2029") {
        if (contextOffset === ACTIVE_MEMORY_CONTEXT_HEADER.length) {
          active = true;
          return true;
        }
        contextOffset = 0;
      } else if (char === " " || char === "\t") {
        if (contextOffset !== 0 && contextOffset !== ACTIVE_MEMORY_CONTEXT_HEADER.length) {
          contextOffset = -1;
        }
      } else if (contextOffset >= 0 && char === ACTIVE_MEMORY_CONTEXT_HEADER[contextOffset]) {
        contextOffset++;
      } else {
        contextOffset = -1;
      }
    }
    return contextOffset === ACTIVE_MEMORY_CONTEXT_HEADER.length;
  };
}
