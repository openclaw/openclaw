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
  let activeMemorySourceStart: number | null = null;
  let activeMemoryOutputStart: number | null = null;
  let activeMemoryOpen = false;
  let unclosedActiveMemorySourceStart: number | null = null;
  let pendingActiveMemorySourceStart: number | null = null;
  let provisionalActiveMemoryCloseStart: number | null = null;
  let provisionalActiveMemorySourceStart: number | null = null;
  let channelContextStart = 0;
  let heldBlockAnchor: TextProjectionEvictionPrefix | null = null;
  let heldLineAnchor: TextProjectionEvictionPrefix | null = null;
  let appendOnly = true;

  // Internal active-memory reparses retain the already delivered output baseline.
  const reset = (preservePublished = false) => {
    body = "";
    cursor = 0;
    lineStart = 0;
    lineBodyStart = 0;
    if (!preservePublished) {
      published = "";
    }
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
    activeMemorySourceStart = null;
    activeMemoryOutputStart = null;
    activeMemoryOpen = false;
    unclosedActiveMemorySourceStart = null;
    pendingActiveMemorySourceStart = null;
    provisionalActiveMemoryCloseStart = null;
    provisionalActiveMemorySourceStart = null;
    channelContextStart = 0;
    heldBlockAnchor = null;
    heldLineAnchor = null;
    appendOnly = true;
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
    }
  };
  const currentText = (text: string) => {
    if (provisionalActiveMemoryCloseStart !== null) {
      // The close tag is not a settled line yet; any bytes after it on the same line
      // belong to the provisional block rather than the visible prefix.
      return options?.preserveBoundaryWhitespace ? body : trimInboundStreamBoundary(body);
    }
    if (options?.withholdUnclosedActiveMemory) {
      const withheldStart =
        activeMemorySourceStart ??
        pendingActiveMemorySourceStart ??
        unclosedActiveMemorySourceStart;
      if (withheldStart !== null) {
        const prefix =
          activeMemorySourceStart !== null && activeMemoryOutputStart !== null
            ? passthroughStart !== null
              ? text.slice(passthroughStart, activeMemorySourceStart)
              : body.slice(0, activeMemoryOutputStart)
            : passthroughStart !== null
              ? text.slice(passthroughStart, withheldStart)
              : text.slice(0, withheldStart);
        return prefix.replace(/^(?:\r?\n)+/u, "");
      }
    }
    if (
      skipBlankLines &&
      removedMetadata &&
      !text.slice(cursor).includes("\n") &&
      text.slice(cursor).trim() === ""
    ) {
      // An unfinished blank tail can still gain content; withhold it until settled.
      const visible = passthroughStart !== null ? text.slice(passthroughStart, cursor) : body;
      return options?.preserveBoundaryWhitespace ? visible : trimInboundStreamBoundary(visible);
    }
    if (!removedMetadata && !metadataSentinelActive && !hasPotentialLeadingTimestamp(text)) {
      // Marker-free streams keep their requested boundary whitespace; the canonical
      // sanitizer is the identity transform there.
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
  // Canonical stripping removes leading timestamps only while the reply has no visible
  // prefix. Passthrough spans can already own that prefix, so `body` alone cannot decide.
  const hasVisiblePrefix = (text: string) => {
    if (body.length > 0) {
      return true;
    }
    return passthroughStart !== null && /[^\r\n]/.test(text.slice(passthroughStart, cursor));
  };
  // Separators consumed after a removed block belong to that block; keep them out of the
  // passthrough span so boundary whitespace stays canonical.
  const consumePassthroughSeparators = (text: string, end: number) => {
    if (passthroughStart !== null && !/[^\r\n]/.test(text.slice(passthroughStart, end))) {
      passthroughStart = end;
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
    // The only non-fenced hold is a historical requester companion waiting after a
    // qualifying JSON block. Reconstruct only the semantic state, not the payload.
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
  const settleLeadingTimestamp = (text: string) => {
    if (!holdLine) {
      return false;
    }
    const timestamp = LEADING_TIMESTAMP_PREFIX_RE.exec(text.slice(lineStart));
    if (timestamp?.index !== 0) {
      return false;
    }
    prepareCurrentLine(text);
    const timestampEnd = lineStart + timestamp[0].length;
    removedMetadata = true;
    appendOnly = false;
    resumePassthrough(timestampEnd);
    cursor = timestampEnd;
    lineStart = timestampEnd;
    lineBodyStart = body.length;
    lineMayStartMetadata = true;
    holdLine = false;
    holdLineMayBeRejected = false;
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
    // The historical companion only joins after a blank separator, so a line at the
    // fence boundary can never become part of this block.
    let line = readTextLine(text, close.next);
    while (line && line.trimmed === "") {
      line = readTextLine(text, line.next);
    }
    if (!line) {
      // The next non-empty line may still be the companion.
      return false;
    }
    if (line.start === close.next) {
      return true;
    }
    const rawLine = text.slice(line.start, line.end).replace(/\r$/u, "");
    if (line.next > text.length) {
      // The candidate line is still growing: wait only while it can become the exact hint.
      return !LEGACY_REQUESTER_PROFILE_HINT.startsWith(line.trimmed);
    }
    if (rawLine !== LEGACY_REQUESTER_PROFILE_HINT) {
      return true;
    }
    // A following line decides whether this exact hint belongs to the metadata block.
    const separator = readTextLine(text, line.next);
    if (!separator) {
      return false;
    }
    if (separator.next > text.length) {
      // A partial blank separator can still become authored prose.
      return separator.trimmed !== "";
    }
    return true;
  };

  const processCompleteLine = (text: string, newline: number): boolean => {
    const next = newline + 1;
    if (holdLine) {
      // The incomplete candidate was projected separately so prefix output stayed
      // canonical. The complete line now owns that output and replaces it atomically.
      body = body.slice(0, lineBodyStart);
      appendOnly = false;
      cursor = lineStart;
      holdLine = false;
      holdLineMayBeRejected = false;
    }
    const trimmed = text.slice(lineStart, newline).trim();

    // A block whose provisional closer was invalidated can still be closed by a later
    // exact closing line; canonical pairing then removes the whole block.
    if (pendingActiveMemorySourceStart !== null && trimmed === ACTIVE_MEMORY_CLOSE_TAG) {
      pendingActiveMemorySourceStart = null;
      unclosedActiveMemorySourceStart = null;
      reset(true);
      sourceLength = text.length;
      process(text);
      return false;
    }

    if (activeMemorySourceStart !== null) {
      if (activeMemoryOpen) {
        if (trimmed === ACTIVE_MEMORY_CLOSE_TAG) {
          if (passthroughStart !== null) {
            materializeTo(text, activeMemorySourceStart);
          } else if (activeMemoryOutputStart !== null) {
            body = body.slice(0, activeMemoryOutputStart);
          }
          removedMetadata = true;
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

    if (trimmed === ACTIVE_MEMORY_CONTEXT_HEADER && lineStart !== unclosedActiveMemorySourceStart) {
      activeMemorySourceStart = lineStart;
      activeMemoryOutputStart = body.length;
      appendOnly = false;
      advanceRaw(text, next);
      startNextLine(next);
      return true;
    }

    if (isMessageToolDeliveryHintLine(trimmed)) {
      prepareCurrentLine(text);
      removedMetadata = true;
      appendOnly = false;
      resumePassthrough(next);
      startNextLine(next);
      return true;
    }
    if (trimmed === CHANNEL_CONTEXT_HEADER) {
      prepareCurrentLine(text);
      removedMetadata = true;
      appendOnly = false;
      channelContextStart = lineStart;
      discardSuffix = true;
      // Canonical stripping removes the header and every following byte, including the
      // separator before the header. No passthrough span may own later appends.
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
      const closeLineStart = lineStart;
      const activeMemorySource = activeMemorySourceStart;
      if (passthroughStart !== null) {
        materializeTo(text, activeMemorySourceStart);
      } else if (activeMemoryOutputStart !== null) {
        body = body.slice(0, activeMemoryOutputStart);
      }
      removedMetadata = true;
      appendOnly = false;
      activeMemorySourceStart = null;
      activeMemoryOutputStart = null;
      activeMemoryOpen = false;
      cursor = text.length;
      resumePassthrough(cursor);
      lineStart = cursor;
      lineBodyStart = body.length;
      provisionalActiveMemoryCloseStart = closeLineStart;
      provisionalActiveMemorySourceStart = activeMemorySource;
      skipBlankLines = true;
      return;
    }
    if (activeMemorySourceStart !== null && !activeMemoryOpen && activeMemoryOutputStart !== null) {
      const candidate = text.slice(lineStart).trim();
      if (!ACTIVE_MEMORY_OPEN_TAG.startsWith(candidate)) {
        activeMemorySourceStart = null;
        activeMemoryOutputStart = null;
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
      // Trailing whitespace still leaves a header-shaped line canonical metadata.
      !isInboundContextHeaderLine(text.slice(lineStart).trim()) &&
      !hasPotentialLeadingTimestamp(text.slice(lineStart))
    ) {
      // Rejected candidates are ordinary prose. The earlier canonical hold replaced the
      // candidate line with its canonical projection, so restore the line's own bytes
      // before appending the settled suffix.
      holdLine = false;
      holdLineMayBeRejected = false;
      body = body.slice(0, lineBodyStart);
      appendOnly = false;
      cursor = lineStart;
    }
    if (holdLine || markerStart >= 0 || lineStartCandidate || markerTail > 0) {
      // The mutable candidate is bounded by one line. Canonicalizing that line keeps
      // every streamed prefix consistent without rescanning the settled reply.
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

      if ((cursor === 0 || removedMetadata) && !hasVisiblePrefix(text)) {
        const remaining = text.slice(cursor);
        const timestamp = LEADING_TIMESTAMP_PREFIX_RE.exec(remaining);
        if (timestamp?.index === 0) {
          const timestampEnd = cursor + timestamp[0].length;
          materializeTo(text, cursor);
          resumePassthrough(timestampEnd);
          removedMetadata = true;
          appendOnly = false;
          cursor = timestampEnd;
          lineStart = cursor;
          lineBodyStart = body.length;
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
      if (!validClose) {
        const unclosedSourceStart = provisionalActiveMemorySourceStart;
        provisionalActiveMemoryCloseStart = null;
        provisionalActiveMemorySourceStart = null;
        reset(true);
        unclosedActiveMemorySourceStart = unclosedSourceStart;
        pendingActiveMemorySourceStart = unclosedSourceStart;
        sourceLength = input.text.length;
        observeMetadataSentinel(input, true);
        process(input.text);
        return result(input, currentText(input.text), input.delta);
      }
      sourceLength = input.text.length;
      if (newline >= 0) {
        // The closing line is settled; no later byte can reject it.
        provisionalActiveMemoryCloseStart = null;
        provisionalActiveMemorySourceStart = null;
        process(input.text);
      } else {
        // Whitespace still leaves the closer provisional: a later non-whitespace byte
        // must be able to prove it authored text instead of a closing tag.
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
    if (
      activeMemorySourceStart !== null ||
      pendingActiveMemorySourceStart !== null ||
      unclosedActiveMemorySourceStart !== null ||
      provisionalActiveMemoryCloseStart !== null
    ) {
      return {
        prefix: `${ACTIVE_MEMORY_CONTEXT_HEADER}\n${ACTIVE_MEMORY_OPEN_TAG}\n`,
        order:
          provisionalActiveMemorySourceStart ??
          pendingActiveMemorySourceStart ??
          unclosedActiveMemorySourceStart ??
          activeMemorySourceStart ??
          0,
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
        // The block never settled, so no later byte can prove the tail is authored text.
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
      // The fixed timestamp grammar through minutes is 21 ASCII characters.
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
    // Complete lines follow JavaScript's line boundaries, like the canonical sentinel.
    // At EOF, don't latch: the next delta may turn Context: into ordinary inline prose.
    return contextOffset === ACTIVE_MEMORY_CONTEXT_HEADER.length;
  };
}
