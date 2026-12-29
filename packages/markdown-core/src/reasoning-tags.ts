import {
  findNextLineEnding,
  isInsideCode,
  parseMarkdownOwnership,
  parseReasoningTagAt,
  parseReasoningTagName,
  reduceReasoningText,
  scanReasoningTags,
  type ReasoningTagTextDelta as ParsedDelta,
  type ReductionState,
} from "./reasoning-tag-parser.js";

export {
  findMarkdownCodeRegions,
  parseMarkdownOwnership,
  scanReasoningTags,
} from "./reasoning-tag-parser.js";
export type ReasoningTagTextDelta = ParsedDelta & { bufferedPrefixLength?: number };

const MARKDOWN_CONTAINER_LINE_RE = /^(?: {0,3}(?:>|[-+*][\t ]|\d{1,9}[.)][\t ]))/mu;

function endsBlankBlock(text: string): boolean {
  let cursor = text.length - 1;
  if (text[cursor] === "\n") {
    cursor -= text[cursor - 1] === "\r" ? 2 : 1;
  } else if (text[cursor] === "\r") {
    cursor -= 1;
  } else {
    return false;
  }
  while (text[cursor] === " " || text[cursor] === "\t") {
    cursor -= 1;
  }
  return text[cursor] === "\n" || text[cursor] === "\r";
}

type PendingTagProbe = {
  nameResolved: boolean;
  quote?: '"' | "'";
  resolved: boolean;
  scannedThrough: number;
  start: number;
};

function advancePendingTagProbe(probe: PendingTagProbe, text: string): void {
  for (const char of text) {
    if (probe.quote) {
      if (char === probe.quote) {
        probe.quote = undefined;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      probe.quote = char;
    } else if (char === ">" || char === "<") {
      probe.resolved = true;
      return;
    }
  }
}

export interface ReasoningTagTextPartitioner {
  markStrict(): void;
  push(chunk: string): ReasoningTagTextDelta[];
  pushVisible(chunk: string, bufferedPrefixLength?: number): ReasoningTagTextDelta[];
  flush(options?: { recoverUnclosed?: boolean }): ReasoningTagTextDelta[];
  hasPending(): boolean;
  hasPendingSyntax(): boolean;
  isInsideReasoning(): boolean;
}

export function createReasoningTagTextPartitioner(settings?: {
  markBufferedText?: boolean;
}): ReasoningTagTextPartitioner {
  const reduction: ReductionState = { depth: 0, visibleEver: false };
  let bufferedBefore = 0;
  let source = "";
  let endedBlankBlock = false;
  let blockStart = 0;
  let emitted = 0;
  let holdStart: number | undefined;
  let heldBacktickStart: number | undefined;
  let strictMode = false;
  let pendingTagProbe: PendingTagProbe | undefined;
  let fastPathCheckedThrough = 0;
  let fastPathCodeSafe = false;
  let nonFinalFullParses = 0;
  let nonFinalCodeSpans: Array<[number, number]> | undefined;
  let nonFinalCodeSpansEnd = 0;
  let nonFinalOpenEndedCode = false;
  let nonFinalRetainStart = 0;
  let nonFinalCloseReparseUsed = false;

  const startPendingTagProbe = (start: number, end: number) => {
    pendingTagProbe = { nameResolved: false, resolved: false, scannedThrough: end, start };
    advancePendingTagProbe(pendingTagProbe, source.slice(start + 1, end));
  };

  const compactCommittedSource = (retainStart: number) => {
    source = source.slice(retainStart);
    endedBlankBlock = endsBlankBlock(source);
    blockStart = source.length;
    emitted = source.length;
    holdStart = undefined;
    heldBacktickStart = undefined;
    pendingTagProbe = undefined;
    fastPathCheckedThrough = 0;
    fastPathCodeSafe = false;
    nonFinalFullParses = 0;
    nonFinalCodeSpans = undefined;
    nonFinalCodeSpansEnd = 0;
    nonFinalOpenEndedCode = false;
    nonFinalRetainStart = 0;
    nonFinalCloseReparseUsed = false;
  };

  const merge = (target: ReasoningTagTextDelta[], additions: ParsedDelta[], held: number) => {
    let remaining = Math.max(0, held);
    for (const addition of additions) {
      const previous = target.at(-1);
      const buffered = addition.kind === "text" ? Math.min(remaining, addition.text.length) : 0;
      if (previous?.kind === addition.kind) {
        previous.text += addition.text;
        if (buffered > 0) {
          previous.bufferedPrefixLength = (previous.bufferedPrefixLength ?? 0) + buffered;
        }
      } else {
        target.push(buffered > 0 ? { ...addition, bufferedPrefixLength: buffered } : addition);
      }
      remaining -= buffered;
    }
  };

  const mergeVisible = (output: ReasoningTagTextDelta[], text: string) => {
    merge(output, [{ kind: "text", text }], bufferedBefore - emitted);
  };

  const visibleHeldLength = (
    start: number,
    end: number,
    codeSpans: Array<[number, number]>,
    tags?: ReturnType<typeof scanReasoningTags>["tags"],
  ) => {
    if (bufferedBefore <= start) {
      return 0;
    }
    if (bufferedBefore >= end) {
      return bufferedBefore;
    }
    const boundary = bufferedBefore - start;
    let depth = reduction.depth;
    let cursor = 0;
    let visible = 0;
    for (const tag of tags ?? scanReasoningTags(source.slice(start, end), false).tags) {
      if (tag.index >= boundary) {
        break;
      }
      if (isInsideCode(start + tag.index, codeSpans) || (tag.isClose && depth === 0)) {
        continue;
      }
      if (depth === 0) {
        visible += tag.index - cursor;
      }
      if (!tag.isSelfClosing) {
        depth += tag.isClose ? -1 : 1;
      }
      cursor = tag.index + tag.text.length;
    }
    return visible + (depth === 0 ? Math.max(0, boundary - cursor) : 0);
  };

  const reduceSafePrefix = (
    start: number,
    end: number,
    probeEnd: number,
    output: ReasoningTagTextDelta[],
  ) => {
    const scan = scanReasoningTags(source.slice(start, end), false);
    const reduceEnd = scan.pendingStart === undefined ? end : start + scan.pendingStart;
    const held = visibleHeldLength(
      start,
      reduceEnd,
      [],
      scan.pendingStart === undefined ? scan.tags : undefined,
    );
    merge(
      output,
      reduceReasoningText(source.slice(start, reduceEnd), [], reduction, {
        final: false,
        mode: "visible",
        scope: "all",
      }),
      held,
    );
    emitted = reduceEnd;
    fastPathCheckedThrough = reduceEnd;
    if (scan.pendingStart !== undefined) {
      startPendingTagProbe(reduceEnd, probeEnd);
    }
    holdStart = reduction.depth > 0 || scan.pendingStart !== undefined ? emitted : undefined;
  };

  const emitSafePrefix = (limit: number, output: ReasoningTagTextDelta[], appended?: string) => {
    if (strictMode) {
      holdStart ??= emitted;
      return;
    }
    if (reduction.depth > 0) {
      holdStart ??= emitted;
      const segment = source.slice(emitted, limit);
      if (!fastPathCodeSafe || /[\r\n`]/u.test(segment)) {
        return;
      }
      reduceSafePrefix(emitted, limit, limit, output);
      return;
    }
    if (holdStart !== undefined) {
      if (
        nonFinalFullParses === 0 ||
        heldBacktickStart === undefined ||
        holdStart > heldBacktickStart
      ) {
        return;
      }
      holdStart = undefined;
    }
    const start = emitted;
    const appendedStart = source.length - (appended?.length ?? 0);
    const scanText =
      appended !== undefined && start >= appendedStart
        ? appended.slice(start - appendedStart, limit - appendedStart)
        : source.slice(start, limit);
    while (emitted < limit && holdStart === undefined) {
      const offset = emitted - start;
      const tag = scanText.indexOf("<", offset);
      const special = tag === -1 ? limit : start + tag;
      const text = scanText.slice(offset, special - start);
      if (heldBacktickStart === undefined) {
        const tick = text.indexOf("`");
        if (tick !== -1) {
          heldBacktickStart = emitted + tick;
          if (nonFinalFullParses === 0) {
            holdStart = emitted;
            return;
          }
        }
      }
      if (text) {
        mergeVisible(output, text);
        if (text.trim()) {
          reduction.visibleEver = true;
        }
        emitted = special;
      }
      if (tag === -1) {
        return;
      }
      const parsed = parseReasoningTagAt(scanText, tag, false);
      if (parsed.kind === "invalid") {
        mergeVisible(output, "<");
        reduction.visibleEver = true;
        emitted = special + 1;
        continue;
      }
      holdStart = special;
      if (parsed.kind === "pending") {
        startPendingTagProbe(special, limit);
        return;
      }
      if (heldBacktickStart !== undefined) {
        return;
      }

      if (/[\r\n]/u.test(source.slice(blockStart, special))) {
        return;
      }

      const fastPathInvalidated = /[\r\n`]/u.test(source.slice(fastPathCheckedThrough, special));
      if (!fastPathCodeSafe || fastPathInvalidated) {
        if (nonFinalFullParses >= 1) {
          return;
        }
        nonFinalFullParses += 1;
        const ownership = parseMarkdownOwnership(source.slice(0, limit));
        nonFinalCodeSpans = ownership.codeSpans;
        nonFinalCodeSpansEnd = limit;
        nonFinalOpenEndedCode = nonFinalCodeSpans.some(([, spanEnd]) => spanEnd === limit);
        nonFinalRetainStart = ownership.retainStart;
        fastPathCodeSafe =
          !source.slice(blockStart, special).includes("`") &&
          !isInsideCode(special, nonFinalCodeSpans);
      }
      if (!fastPathCodeSafe) {
        return;
      }

      const nextBacktick = source.indexOf("`", special);
      const nextCarriageReturn = source.indexOf("\r", special);
      const nextLineFeed = source.indexOf("\n", special);
      const boundaries = [nextBacktick, nextCarriageReturn, nextLineFeed].filter(
        (index) => index !== -1 && index < limit,
      );
      const safeLimit = boundaries.length > 0 ? Math.min(...boundaries) : limit;
      reduceSafePrefix(special, safeLimit, limit, output);
    }
  };

  const processBlock = (
    end: number,
    final: boolean,
    output: ReasoningTagTextDelta[],
    parsedCodeSpans?: Array<[number, number]>,
    parsedRetainStart?: number,
    recoverUnclosed = true,
  ): void => {
    const previousBlockStart = blockStart;
    let blockCodeSpans = parsedCodeSpans;
    let blockRetainStart = parsedRetainStart;
    const finalizePending = () => {
      if (!final || reduction.depth === 0) {
        return;
      }
      merge(
        output,
        reduceReasoningText("", [], reduction, {
          final: true,
          recoverUnclosed,
          mode: strictMode ? "hide" : "visible",
          scope: "all",
        }),
        bufferedBefore,
      );
    };
    if (end <= blockStart) {
      finalizePending();
      return;
    }
    if (end <= emitted) {
      finalizePending();
      blockStart = end;
      fastPathCheckedThrough = Math.max(fastPathCheckedThrough, end);
      return;
    }
    emitSafePrefix(end, output);
    if (holdStart !== undefined && holdStart < end) {
      let tags: ReturnType<typeof scanReasoningTags>["tags"] = [];
      if (!final) {
        if (pendingTagProbe && !pendingTagProbe.resolved) {
          return;
        }
        pendingTagProbe = undefined;
        const scan = scanReasoningTags(source.slice(holdStart, end), false);
        tags = scan.tags;
        const pendingStart = scan.pendingStart;
        if (pendingStart !== undefined) {
          startPendingTagProbe(holdStart + pendingStart, end);
          return;
        }
      }
      const block = source.slice(0, end);
      const start = holdStart;
      if (!blockCodeSpans) {
        const ownership = parseMarkdownOwnership(block);
        blockCodeSpans = ownership.codeSpans;
        blockRetainStart = ownership.retainStart;
      }
      const held = visibleHeldLength(start, end, blockCodeSpans, tags);
      merge(
        output,
        reduceReasoningText(block, blockCodeSpans, reduction, {
          final,
          recoverUnclosed,
          mode: strictMode ? "hide" : "visible",
          scope: "all",
          start,
        }),
        held,
      );
      emitted = end;
    } else if (emitted < end) {
      const text = source.slice(emitted, end);
      mergeVisible(output, text);
      if (text.trim()) {
        reduction.visibleEver = true;
      }
      emitted = end;
    }
    finalizePending();
    const processedText = source.slice(previousBlockStart, end);
    const lastLineStart =
      Math.max(
        source.lastIndexOf("\n", Math.max(0, end - 1)),
        source.lastIndexOf("\r", Math.max(0, end - 1)),
      ) + 1;
    const crossedLineBoundary = /[\r\n]/u.test(processedText);
    blockStart = crossedLineBoundary && lastLineStart < end ? lastLineStart : end;
    holdStart = strictMode || reduction.depth > 0 ? end : undefined;
    heldBacktickStart = undefined;
    if (reduction.depth === 0) {
      nonFinalCloseReparseUsed = false;
    }
    pendingTagProbe = undefined;
    fastPathCheckedThrough = end;
    fastPathCodeSafe =
      !final &&
      !crossedLineBoundary &&
      emitted === source.length &&
      !blockCodeSpans?.some(([, spanEnd]) => spanEnd === source.length);
    if (
      !final &&
      reduction.depth === 0 &&
      emitted === source.length &&
      endedBlankBlock &&
      !MARKDOWN_CONTAINER_LINE_RE.test(source.slice(blockRetainStart ?? 0)) &&
      !blockCodeSpans?.some(([, spanEnd]) => spanEnd === source.length)
    ) {
      compactCommittedSource(blockRetainStart ?? 0);
    }
  };

  const consume = (
    appended: string,
    strict: boolean,
    final: boolean,
    recoverUnclosed = true,
    bufferedPrefixLength = 0,
  ) => {
    strictMode ||= strict;
    const previousEndedBlankBlock = endedBlankBlock;
    bufferedBefore = settings?.markBufferedText ? source.length + bufferedPrefixLength : 0;
    source += appended;
    if (appended) {
      endedBlankBlock =
        (appended.endsWith("\n") || appended.endsWith("\r")) && endsBlankBlock(source);
    }
    const appendedBlock = appended.replace(/^(?:\r\n|\r|\n)+/u, "");
    const appendedStartsTopLevelBlock =
      previousEndedBlankBlock &&
      /^[^\t \r\n]/u.test(appendedBlock) &&
      !MARKDOWN_CONTAINER_LINE_RE.test(appendedBlock);
    if (pendingTagProbe && !pendingTagProbe.resolved) {
      advancePendingTagProbe(pendingTagProbe, source.slice(pendingTagProbe.scannedThrough));
      pendingTagProbe.scannedThrough = source.length;
      if (!pendingTagProbe.nameResolved) {
        const name = parseReasoningTagName(source, pendingTagProbe.start);
        pendingTagProbe.nameResolved = name.kind === "name";
        pendingTagProbe.resolved ||= name.kind === "invalid";
      }
    }
    if (pendingTagProbe?.resolved && holdStart !== undefined) {
      pendingTagProbe = undefined;
      holdStart = undefined;
      if (heldBacktickStart !== undefined && heldBacktickStart >= emitted) {
        heldBacktickStart = undefined;
      }
    }
    const output: ReasoningTagTextDelta[] = [];
    if (final) {
      processBlock(source.length, true, output, undefined, undefined, recoverUnclosed);
    } else {
      emitSafePrefix(source.length, output, appended);
      if (!strictMode && holdStart !== undefined && holdStart < source.length) {
        const completedBlankBlock = endedBlankBlock;
        const mayResolveHeldReasoning =
          reduction.depth > 0 &&
          !nonFinalCloseReparseUsed &&
          (appended.includes("<") || appended.includes(">")) &&
          scanReasoningTags(source.slice(holdStart), false).tags.some((tag) => tag.isClose);
        const reusableCodeSpans =
          nonFinalCodeSpansEnd === source.length ? nonFinalCodeSpans : undefined;
        const mayCloseTopLevelBlock =
          completedBlankBlock &&
          !nonFinalOpenEndedCode &&
          (appendedStartsTopLevelBlock ||
            !MARKDOWN_CONTAINER_LINE_RE.test(source.slice(nonFinalRetainStart)));
        if (
          reusableCodeSpans === undefined &&
          nonFinalFullParses >= 1 &&
          !mayCloseTopLevelBlock &&
          !mayResolveHeldReasoning
        ) {
          return output;
        }
        const ownershipStart = heldBacktickStart ?? holdStart;
        const heldLineStart =
          Math.max(
            source.lastIndexOf("\n", Math.max(0, ownershipStart - 1)),
            source.lastIndexOf("\r", Math.max(0, ownershipStart - 1)),
          ) + 1;
        const heldLineEnd = findNextLineEnding(source, ownershipStart);
        const heldLine = source.slice(
          heldLineStart,
          heldLineEnd === -1 ? source.length : heldLineEnd,
        );
        const tableLookaheadPending =
          heldLine.includes("|") &&
          (heldLineEnd === -1 ||
            findNextLineEnding(
              source,
              heldLineEnd +
                (source.charAt(heldLineEnd) === "\r" && source.charAt(heldLineEnd + 1) === "\n"
                  ? 2
                  : 1),
            ) === -1);
        const heldBacktick = heldBacktickStart !== undefined;
        let openingRunEnd = ownershipStart;
        while (source.charAt(openingRunEnd) === "`") {
          openingRunEnd += 1;
        }
        const hasLaterBacktick = !heldBacktick || source.includes("`", openingRunEnd);
        const terminatedBacktickTail = !heldBacktick || source.at(-1) !== "`";
        const shouldTryParser = pendingTagProbe
          ? pendingTagProbe.resolved
          : reduction.depth > 0
            ? appended.includes("<")
            : !heldBacktick || (hasLaterBacktick && terminatedBacktickTail) || completedBlankBlock;
        if ((shouldTryParser || mayResolveHeldReasoning) && !tableLookaheadPending) {
          if (!reusableCodeSpans) {
            nonFinalFullParses += 1;
          }
          const ownership = reusableCodeSpans ? undefined : parseMarkdownOwnership(source);
          nonFinalCloseReparseUsed ||= mayResolveHeldReasoning;
          const codeSpans = reusableCodeSpans ?? ownership?.codeSpans ?? [];
          const retainStart = reusableCodeSpans
            ? nonFinalRetainStart
            : (ownership?.retainStart ?? 0);
          nonFinalRetainStart = retainStart;
          nonFinalOpenEndedCode = codeSpans.some(([, spanEnd]) => spanEnd === source.length);
          const heldCodeSpan = codeSpans.find(
            ([start, end]) => ownershipStart >= start && ownershipStart < end,
          );
          const heldInOpenEndedCode = heldCodeSpan?.[1] === source.length;
          const stableCode = heldCodeSpan !== undefined && !heldInOpenEndedCode;
          const stableNonDelimiter =
            heldBacktick && heldCodeSpan === undefined && completedBlankBlock;
          if ((!heldBacktick && !heldInOpenEndedCode) || stableCode || stableNonDelimiter) {
            let processEnd = source.length;
            if (stableNonDelimiter || mayCloseTopLevelBlock) {
              processEnd = source.length;
            } else if (stableCode && heldCodeSpan) {
              processEnd = heldCodeSpan[1];
              if (
                mayResolveHeldReasoning &&
                ownership?.regions.some((region) => region.block && region.end === processEnd)
              ) {
                processEnd +=
                  /^(?:\r\n?|\n)(?=<\/)/u.exec(source.slice(processEnd))?.[0].length ?? 0;
              }
              while (processEnd < source.length) {
                const char = source.charAt(processEnd);
                if (char === "\r" || char === "\n" || char === "<" || char === "`") {
                  break;
                }
                processEnd += 1;
              }
            } else {
              const nextBacktick = source.indexOf("`", holdStart);
              if (nextBacktick !== -1) {
                processEnd = nextBacktick;
              }
            }
            if (processEnd > holdStart) {
              const stableTagSuffix =
                processEnd < source.length &&
                source.charAt(processEnd) === "<" &&
                !isInsideCode(processEnd, codeSpans);
              processBlock(processEnd, false, output, codeSpans, retainStart);
              if (stableTagSuffix) {
                fastPathCodeSafe = true;
                fastPathCheckedThrough = processEnd;
              }
              if (stableTagSuffix || source.charAt(processEnd) === "`") {
                emitSafePrefix(source.length, output);
              }
            }
          }
        }
      }
      if (
        holdStart === undefined &&
        reduction.depth === 0 &&
        emitted === source.length &&
        endedBlankBlock &&
        (nonFinalFullParses < 1 || (heldBacktickStart !== undefined && !nonFinalOpenEndedCode)) &&
        (appendedStartsTopLevelBlock ||
          !MARKDOWN_CONTAINER_LINE_RE.test(source.slice(nonFinalRetainStart)))
      ) {
        nonFinalFullParses += 1;
        const ownership = parseMarkdownOwnership(source);
        const codeSpans = ownership.codeSpans;
        nonFinalRetainStart = ownership.retainStart;
        nonFinalOpenEndedCode = codeSpans.some(([, spanEnd]) => spanEnd === source.length);
        if (!nonFinalOpenEndedCode) {
          compactCommittedSource(ownership.retainStart);
        }
      }
    }
    if (final) {
      compactCommittedSource(source.length);
    }
    return output;
  };

  return {
    markStrict() {
      strictMode = true;
      holdStart ??= emitted;
    },
    push(chunk) {
      return consume(chunk, true, false);
    },
    pushVisible(chunk, bufferedPrefixLength) {
      return consume(chunk, false, false, true, bufferedPrefixLength);
    },
    flush(options) {
      return consume("", strictMode, true, options?.recoverUnclosed);
    },
    hasPending() {
      return (
        (holdStart !== undefined && holdStart < source.length) ||
        reduction.depth > 0 ||
        emitted < source.length
      );
    },
    hasPendingSyntax() {
      return (
        pendingTagProbe !== undefined || heldBacktickStart !== undefined || reduction.depth > 0
      );
    },
    isInsideReasoning() {
      return reduction.depth > 0;
    },
  };
}
