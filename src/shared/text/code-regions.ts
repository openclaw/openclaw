import { scanFenceSpans } from "../../../packages/markdown-core/src/fences.js";
import {
  findMarkdownCodeRegions as findCodeRegions,
  parseMarkdownOwnership,
} from "../../../packages/markdown-core/src/reasoning-tags.js";
import {
  advanceProtectionScanState,
  createProtectionScanState,
} from "../../../packages/tool-call-repair/src/protection-fast-path.js";

export { findCodeRegions };
export type { CodeRegion } from "./code-ranges.js";

export function createCodeRegionResolver() {
  const scan = createCodeRegionScan();
  return (text: string) => scan(text).regions;
}

type CodeRegionScan = {
  regions: ReturnType<typeof findCodeRegions>;
  definitions: readonly { identifier: string }[];
};

export function createCodeRegionScan() {
  const scans: Array<CodeRegionScan & { text: string; retainStart: number }> = [];
  return (text: string): CodeRegionScan => {
    if (!/[`~\t]| {4}/u.test(text)) {
      return { regions: [], definitions: [] };
    }
    const index = scans.findIndex((scan) => text.startsWith(scan.text));
    const previous = index < 0 ? undefined : scans.splice(index, 1)[0];
    if (previous?.text === text) {
      scans.unshift(previous);
      return previous;
    }
    const offset = previous?.retainStart ?? 0;
    const tail = text.slice(offset);
    const ownership = parseMarkdownOwnership(tail);
    const retain = ownership.definitions.length ? 0 : ownership.retainStart;
    let lineStart =
      retain === 0
        ? 0
        : Math.max(tail.lastIndexOf("\n", retain - 1), tail.lastIndexOf("\r", retain - 1)) + 1;
    if (lineStart) {
      lineStart = adjustScanLineStart(tail, lineStart, ownership.regions);
    }
    for (const region of ownership.regions) {
      region.start += offset;
      region.end += offset;
    }
    const regions = [
      ...(previous?.regions.filter((region) => region.end <= offset) ?? []),
      ...ownership.regions,
    ];
    const scan = {
      text,
      retainStart: offset + lineStart,
      regions,
      definitions: ownership.definitions,
    };
    scans.unshift(scan);
    scans.length = Math.min(scans.length, 2);
    return scan;
  };
}

export {
  createTextPartCodeRegionResolver,
  isInsideCode,
  isInsideSettledBlockCode,
  stripLinesOutsideCode,
  projectLinesOutsideCode,
} from "./code-ranges.js";

export function findCodeOwnership(
  text: string,
  options?: Parameters<typeof parseMarkdownOwnership>[1],
) {
  const { codeSpans: _codeSpans, ...ownership } = parseMarkdownOwnership(text, options);
  return {
    ...ownership,
    openDefinitionClosers: findOpenDefinitionClosers(
      text,
      ownership.retainStart,
      ownership.regions,
      ownership.definitions,
    ),
  };
}

export function createCodeOwnershipResolver() {
  let ownershipSource = "";
  let openBlock = false;
  let ownership: ReturnType<typeof findCodeOwnership> | undefined;
  return (text: string) => {
    const last = ownership?.regions.at(-1);
    const partialContainerLine =
      last?.block &&
      last.end < ownershipSource.length &&
      /^[ \t>]*$/u.test(
        ownershipSource.slice(
          Math.max(ownershipSource.lastIndexOf("\n"), ownershipSource.lastIndexOf("\r")) + 1,
        ),
      );
    if (
      ownership &&
      !partialContainerLine &&
      !text.includes("\n", ownershipSource.length) &&
      !text.includes("\r", ownershipSource.length) &&
      (!last?.block || last.end !== ownershipSource.length || openBlock) &&
      canReuseMarkdownOwnership(ownershipSource, text, ownership)
    ) {
      if (openBlock && last) {
        ownership = {
          ...ownership,
          regions: [...ownership.regions.slice(0, -1), { ...last, end: text.length }],
        };
      }
      ownershipSource = text;
      return ownership;
    }
    ownership = findCodeOwnership(text);
    ownershipSource = text;
    const tail = ownership.regions.at(-1);
    const lineStart = tail
      ? Math.max(text.lastIndexOf("\n", tail.start - 1), text.lastIndexOf("\r", tail.start - 1)) + 1
      : 0;
    const topLevel = tail && /^ {0,3}$/u.test(text.slice(lineStart, tail.start));
    openBlock = Boolean(
      tail?.block &&
      tail.end === text.length &&
      ((topLevel && scanFenceSpans(text.slice(tail.start)).state.open) ||
        /^(?: {4}|\t)/u.test(
          text.slice(Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1),
        )),
    );
    return ownership;
  };
}

export function findTextCheckpoint(
  text: string,
  referenceLength: number,
  resolveOwnership: (text: string) => ReturnType<typeof findCodeOwnership>,
): {
  offset: number;
  context: string;
  definitions?: ReturnType<typeof findCodeOwnership>["definitions"];
} {
  const state = createProtectionScanState();
  let cursor = referenceLength;
  let lastLineStart = cursor;
  let closedFence = false;
  for (let end = text.indexOf("\n", cursor); end !== -1; end = text.indexOf("\n", cursor)) {
    const line = text.slice(cursor, end + 1);
    const inFence = Boolean(state.fenceChar);
    advanceProtectionScanState(state, line);
    const bracketLine = !inFence && !state.fenceChar && /\[|^ {0,3}=+[ \t]*\r?\n$/.test(line);
    const needsParagraphContext =
      state.paragraphAmbiguous || state.structuralUnknown || bracketLine;
    let ownership: ReturnType<typeof resolveOwnership> | undefined;
    if (needsParagraphContext) {
      ownership = resolveOwnership(text);
    }
    const completedLegacyToolTag =
      bracketLine &&
      line.includes("[") &&
      !state.paragraphAmbiguous &&
      !state.structuralUnknown &&
      !/[[(]/.test(line.replace(/\[\s*\/?\s*TOOL_(?:CALL|RESULT)\s*\]/gi, "")) &&
      !ownership?.continuation &&
      ownership?.definitions.length === 0;
    if (needsParagraphContext && !completedLegacyToolTag && ownership) {
      if (ownership.continuation) {
        return { ...ownership.continuation, definitions: ownership.definitions };
      }
      const retain = ownership.retainStart;
      let start = retain === 0 ? 0 : text.lastIndexOf("\n", retain - 1) + 1;
      const startsDefinition = ownership.definitions.some(
        (definition) =>
          definition.start >= start && /^[ \t]*$/.test(text.slice(start, definition.start)),
      );
      if (!startsDefinition) {
        const adjacentDefinition = ownership.definitions.findLast(
          (definition) =>
            definition.end <= start &&
            /^[ \t]*(?:\r\n|\r|\n)[ \t]*$/.test(text.slice(definition.end, start)),
        );
        if (adjacentDefinition) {
          start = text.lastIndexOf("\n", adjacentDefinition.start - 1) + 1;
        }
      }
      const completeEnd = text.lastIndexOf("\n") + 1;
      if (
        !/\r(?!\n)/.test(text) &&
        ownership.regions.some((region) => region.block && region.start === retain)
      ) {
        const fence = scanFenceSpans(text.slice(start, completeEnd)).state.open;
        if (fence) {
          return {
            offset: completeEnd,
            context: fence.marker + "\n",
            definitions: ownership.definitions,
          };
        }
      }
      return { offset: start, context: "", definitions: ownership.definitions };
    }
    lastLineStart = cursor;
    cursor = end + 1;
    closedFence = inFence && !state.fenceChar;
  }
  if (state.fenceChar) {
    return { offset: cursor, context: state.fenceChar.repeat(state.fenceLength) + "\n" };
  }
  return { offset: closedFence ? cursor : lastLineStart, context: "" };
}

export function canReuseMarkdownOwnership(
  previousText: string,
  nextText: string,
  ownership?: ReturnType<typeof findCodeOwnership>,
): boolean {
  if (!nextText.startsWith(previousText)) {
    return false;
  }
  return canReuseMarkdownOwnershipForAppend(
    previousText,
    nextText.slice(previousText.length),
    ownership,
  );
}

export function canReuseMarkdownOwnershipForAppend(
  previousText: string,
  appended: string,
  ownership?: ReturnType<typeof findCodeOwnership>,
): boolean {
  if (!appended) {
    return true;
  }
  const previousBoundary = previousText.slice(-4);
  const boundaryContext = previousBoundary + appended;
  const completesTableAlignment = appended.includes(":") && /-+[ \t]*$/u.test(previousBoundary);
  const completesShortTableAlignment =
    /(?:-{1,2}:|:-{1,2}|:-{1,2}:)(?=[ \t]*(?:\||\r?\n|\r|$))/u.test(boundaryContext);
  if (
    /[`~\t|]| {4}/u.test(boundaryContext) ||
    (/-{3,}/u.test(boundaryContext) && !/-{3,}/u.test(previousBoundary)) ||
    completesTableAlignment ||
    completesShortTableAlignment ||
    invalidatesGfmTableDelimiter(previousText, appended)
  ) {
    return false;
  }
  if (!ownership) {
    return true;
  }
  if (/[>)]/u.test(appended) && previousText.includes("<")) {
    return false;
  }
  if (ownership.unsettledDefinitionStarts.length > 0) {
    return false;
  }

  if (ownership.unresolvedImageCodeStart !== undefined && /[\x5b\x5d():]/u.test(appended)) {
    return false;
  }

  if (
    ownership.retainStart < previousText.length &&
    completesInlineLinkTitleForAppend(previousText, appended, ownership.retainStart)
  ) {
    return false;
  }

  if (ownership.openDefinitionClosers) {
    if (ownership.openDefinitionClosers.includes("*") && /\S/u.test(appended)) {
      return false;
    }
    for (const closer of ownership.openDefinitionClosers) {
      if (closer !== "*" && appended.includes(closer)) {
        return false;
      }
    }
  }

  const suffixStart = Math.max(0, previousText.length - 2005);
  const suffix = previousText.slice(suffixStart) + appended;
  let unresolvedCandidate = false;
  forEachUnparsedDefinitionCandidate(
    suffix,
    suffixStart,
    ownership.retainStart,
    ownership.regions,
    ownership.definitions,
    () => {
      unresolvedCandidate = true;
      return false;
    },
  );
  return !unresolvedCandidate;
}

function invalidatesGfmTableDelimiter(previousText: string, appended: string) {
  const appendedLineEnd = findLineEnd(appended, 0);
  if (appendedLineEnd === 0 || /^[ \t]*$/u.test(appended.slice(0, appendedLineEnd))) {
    return false;
  }

  const tailStart = Math.max(0, previousText.length - 2048);
  const tail = previousText.slice(tailStart);
  if (!/[-:|][ \t]*$/u.test(tail)) {
    return false;
  }
  const delimiterBreak = Math.max(tail.lastIndexOf("\r"), tail.lastIndexOf("\n"));
  if (delimiterBreak < 0) {
    return (
      tailStart > 0 &&
      /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/u.test(
        stripBlockquotePrefixes(tail),
      )
    );
  }
  const delimiterStart = delimiterBreak + 1;
  const delimiterRow = stripBlockquotePrefixes(tail.slice(delimiterStart));
  if (!/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/u.test(delimiterRow)) {
    return false;
  }

  const headerEnd =
    tail[delimiterBreak] === "\n" && tail[delimiterBreak - 1] === "\r"
      ? delimiterBreak - 1
      : delimiterBreak;
  const headerBreak = Math.max(
    tail.lastIndexOf("\r", headerEnd - 1),
    tail.lastIndexOf("\n", headerEnd - 1),
  );
  if (headerBreak < 0 && tailStart > 0) {
    return true;
  }
  return Boolean(stripBlockquotePrefixes(tail.slice(headerBreak + 1, headerEnd)).trim());
}

function forEachReferenceDefinitionCandidate(
  text: string,
  visit: (labelStart: number, colonEnd: number) => boolean,
  start = 0,
) {
  let lineStart = start;
  while (lineStart <= text.length) {
    const lineEnd = findLineEnd(text, lineStart);
    const labelStart = findReferenceDefinitionLabelStart(text, lineStart, lineEnd);
    const colonEnd = labelStart >= 0 ? findReferenceDefinitionColon(text, labelStart) : -1;
    if (colonEnd >= 0 && !visit(labelStart, colonEnd)) {
      return;
    }

    if (lineEnd >= text.length) {
      return;
    }
    lineStart = lineEnd + (text[lineEnd] === "\r" && text[lineEnd + 1] === "\n" ? 2 : 1);
  }
}

function findFirstIndexAtOrAfter<T>(
  items: readonly T[],
  target: number,
  getOffset: (item: T) => number,
) {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const item = items[mid];
    if (item !== undefined && getOffset(item) < target) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

function forEachUnparsedDefinitionCandidate(
  text: string,
  startOffset: number,
  minDefinitionStart: number,
  regions: readonly { start: number; end: number }[],
  definitions: readonly { start: number }[],
  visit: (definitionStart: number, colonEnd: number) => boolean,
  scanStart = 0,
) {
  const firstTarget = Math.max(startOffset + scanStart, minDefinitionStart);
  let regionIndex = findFirstIndexAtOrAfter(regions, firstTarget, (region) => region.end);
  let definitionIndex = findFirstIndexAtOrAfter(
    definitions,
    firstTarget,
    (definition) => definition.start,
  );
  forEachReferenceDefinitionCandidate(
    text,
    (candidateStart, colonEnd) => {
      const definitionStart = startOffset + candidateStart;
      if (definitionStart < minDefinitionStart) {
        return true;
      }
      let region = regions[regionIndex];
      while (region && region.end <= definitionStart) {
        region = regions[++regionIndex];
      }
      if (region && region.start <= definitionStart) {
        return true;
      }
      let definition = definitions[definitionIndex];
      while (definition && definition.start < definitionStart) {
        definition = definitions[++definitionIndex];
      }
      if (definition && definition.start <= definitionStart + 3) {
        return true;
      }
      return visit(definitionStart, startOffset + colonEnd);
    },
    scanStart,
  );
}

function findLineEnd(text: string, start: number) {
  let index = start;
  while (index < text.length && text[index] !== "\r" && text[index] !== "\n") {
    index += 1;
  }
  return index;
}

function findReferenceDefinitionLabelStart(text: string, lineStart: number, lineEnd: number) {
  let cursor = lineStart;
  while (cursor < lineEnd) {
    let markerStart = cursor;
    while (markerStart < lineEnd && text[markerStart] === " ") {
      markerStart += 1;
    }
    if (markerStart - cursor > 3) {
      break;
    }

    if (text[markerStart] === ">") {
      cursor = markerStart + 1;
      if (text[cursor] === " " || text[cursor] === "\t") {
        cursor += 1;
      }
      continue;
    }

    const markerEnd = listMarkerEnd(text, markerStart, lineEnd);
    if (markerEnd > markerStart) {
      cursor = markerEnd;
      while (cursor < lineEnd && (text[cursor] === " " || text[cursor] === "\t")) {
        cursor += 1;
      }
      continue;
    }
    break;
  }

  while (cursor < lineEnd && (text[cursor] === " " || text[cursor] === "\t")) {
    cursor += 1;
  }
  return text[cursor] === "[" ? cursor : -1;
}

function listMarkerEnd(text: string, start: number, lineEnd: number) {
  const first = text[start] ?? "";
  let markerEnd = start;
  if (first === "-" || first === "+" || first === "*") {
    markerEnd += 1;
  } else if (first >= "0" && first <= "9") {
    while (
      markerEnd < lineEnd &&
      (text[markerEnd] ?? "") >= "0" &&
      (text[markerEnd] ?? "") <= "9"
    ) {
      markerEnd += 1;
    }
    const delimiter = text[markerEnd] ?? "";
    if (markerEnd - start > 9 || (delimiter !== "." && delimiter !== ")")) {
      return start;
    }
    markerEnd += 1;
  } else {
    return start;
  }
  const trailingSpace = text[markerEnd];
  return trailingSpace === " " || trailingSpace === "\t" ? markerEnd : start;
}

function findReferenceDefinitionColon(text: string, labelStart: number) {
  let cursor = labelStart + 1;
  let labelCharacters = 0;
  while (cursor < text.length && labelCharacters < 1999) {
    const codePoint = text.codePointAt(cursor);
    if (codePoint === undefined) {
      return -1;
    }
    const width = codePoint > 0xffff ? 2 : 1;
    if (codePoint === 0x5d) {
      return labelCharacters > 0 && text[cursor + 1] === ":" ? cursor + 2 : -1;
    }
    if (codePoint === 0x5c) {
      cursor += width;
      const escaped = text.codePointAt(cursor);
      if (escaped === undefined) {
        return -1;
      }
      cursor += escaped > 0xffff ? 2 : 1;
    } else {
      cursor += width;
    }
    labelCharacters += 1;
  }
  return -1;
}

function completesInlineLinkTitleForAppend(
  previousText: string,
  appended: string,
  retainStart: number,
) {
  const appendedBoundary = appended.includes(">") ? stripBlockquotePrefixes(appended) : appended;
  if (!/["']\s*\)|\)\s*\)|^\s*\)/u.test(appendedBoundary)) {
    return false;
  }
  const previousBoundary = trailingBlockquoteBoundary(previousText, 64);
  const closesAtBoundary =
    /["']\s*\)/u.test(appendedBoundary) ||
    (/["']\s*$/u.test(previousBoundary) && /^\s*\)/u.test(appendedBoundary)) ||
    /\)\s*\)/u.test(appendedBoundary) ||
    (/\)\s*$/u.test(previousBoundary) && /^\s*\)/u.test(appendedBoundary));
  if (!closesAtBoundary) {
    return false;
  }

  const sourceStart = Math.min(retainStart, previousText.length);
  const previousSource = previousText.slice(sourceStart);
  return /\]\([\s\S]*?\s["'(][\s\S]*$/u.test(previousSource);
}

function stripBlockquotePrefixes(text: string) {
  return text.replace(/(^|\r\n|\n|\r)[ \t]*>(?:[ \t]{0,4}>)*[ \t]{0,3}/gu, "$1");
}

function trailingBlockquoteBoundary(text: string, limit: number) {
  const raw = text.slice(-limit * 8);
  return (raw.includes(">") ? stripBlockquotePrefixes(raw) : raw).slice(-limit);
}

function lineEndingWidth(text: string, index: number) {
  if (text[index] === "\n") {
    return 1;
  }
  if (text[index] !== "\r") {
    return 0;
  }
  return text[index + 1] === "\n" ? 2 : 1;
}

function isClosedTopLevelFence(tail: string, region: { start: number; end: number }) {
  const prevLineStart =
    Math.max(tail.lastIndexOf("\n", region.start - 1), tail.lastIndexOf("\r", region.start - 1)) +
    1;
  if (
    region.start !== prevLineStart &&
    (prevLineStart > 0 || !/^ {0,3}$/u.test(tail.slice(0, region.start)))
  ) {
    return false;
  }
  const source = tail.slice(region.start, region.end);
  return /^(?:```|~~~)/u.test(source) && !scanFenceSpans(source).state.open;
}

function stepBackLineBreak(text: string, index: number) {
  if (index > 0 && text[index - 1] === "\n") {
    return index > 1 && text[index - 2] === "\r" ? index - 2 : index - 1;
  }
  return index > 0 && text[index - 1] === "\r" ? index - 1 : index;
}

function precedingNonBlankBlock(text: string, minStart: number, end: number) {
  let cursor = Math.max(minStart, stepBackLineBreak(text, end));
  while (cursor > minStart) {
    const lineStart = Math.max(
      minStart,
      Math.max(text.lastIndexOf("\n", cursor - 1), text.lastIndexOf("\r", cursor - 1)) + 1,
    );
    if (!/^[ \t]*$/u.test(text.slice(lineStart, cursor))) {
      break;
    }
    cursor = Math.max(minStart, stepBackLineBreak(text, lineStart));
  }
  let blockStart = cursor;
  while (blockStart > minStart) {
    const lineEnd =
      blockStart === cursor ? cursor : Math.max(minStart, stepBackLineBreak(text, blockStart));
    if (lineEnd <= minStart && blockStart !== cursor) {
      break;
    }
    const lineStart = Math.max(
      minStart,
      Math.max(text.lastIndexOf("\n", lineEnd - 1), text.lastIndexOf("\r", lineEnd - 1)) + 1,
    );
    if (/^[ \t]*$/u.test(text.slice(lineStart, lineEnd))) {
      break;
    }
    blockStart = lineStart;
  }
  return text.slice(blockStart, cursor);
}

function isProvisionalAdjacentBlockLine(line: string) {
  return (
    /^[ \t]*$/u.test(line) ||
    /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u.test(line) ||
    /^ {0,3}(?:[-+*]|\d{1,9}[.)]|#{1,6})$/u.test(line)
  );
}

function adjustScanLineStart(
  tail: string,
  lineStart: number,
  regions: readonly { start: number; end: number; block: boolean }[],
) {
  const line = tail.slice(lineStart);
  const adjacent = !/(?:\r\n|\n|\r)[ \t]*(?:\r\n|\n|\r)$/u.test(tail.slice(0, lineStart));
  const lastCode = regions.findLast((region) => region.block && region.end <= lineStart);
  const closedTopLevelFence = Boolean(lastCode && isClosedTopLevelFence(tail, lastCode));
  if (
    lastCode &&
    closedTopLevelFence &&
    /^(?:(?:\r\n|\n|\r)[ \t]*)*$/u.test(tail.slice(lastCode.end, lineStart))
  ) {
    return lineStart;
  }
  const fallback =
    lastCode && closedTopLevelFence ? lastCode.end + lineEndingWidth(tail, lastCode.end) : 0;
  if (/^(?: {4}| {0,3}\t)/u.test(line)) {
    if (
      adjacent ||
      /^(?:[ \t]|(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$))/mu.test(
        precedingNonBlankBlock(tail, fallback, lineStart),
      )
    ) {
      return fallback;
    }
    return lineStart;
  }
  if (!adjacent) {
    return lineStart;
  }
  const prevCode =
    lastCode &&
    lineStart - lastCode.end <= 2 &&
    /^(?:\r\n|\n|\r)?$/u.test(tail.slice(lastCode.end, lineStart))
      ? lastCode
      : undefined;
  if (prevCode) {
    const prevLineStart =
      Math.max(
        tail.lastIndexOf("\n", prevCode.start - 1),
        tail.lastIndexOf("\r", prevCode.start - 1),
      ) + 1;
    if (/^(?: {4}| {0,3}\t)/u.test(tail.slice(prevLineStart, prevCode.start + 4))) {
      return /^ {0,3}(?:(?!1[.)](?:[ \t\r\n]|$))\d{1,9}(?:[.)](?:[ \t\r\n]|$)|$)|[ \t]*$)/u.test(
        line,
      )
        ? fallback
        : lineStart;
    }
    const source = tail.slice(prevLineStart, prevCode.end);
    const stripped = source.includes(">")
      ? stripBlockquotePrefixes(source)
      : tail.slice(prevCode.start, prevCode.end);
    return scanFenceSpans(stripped).state.open ? fallback : lineStart;
  }
  return !/[\r\n]/u.test(line) && isProvisionalAdjacentBlockLine(line) ? fallback : lineStart;
}

function skipHorizontalWhitespace(text: string, start: number) {
  let cursor = start;
  while (cursor < text.length && (text[cursor] === " " || text[cursor] === "\t")) {
    cursor += 1;
  }
  return cursor;
}

function skipDefinitionContinuationPrefix(text: string, start: number) {
  let cursor = start;
  while (cursor < text.length) {
    let marker = cursor;
    while (marker < text.length && marker - cursor < 3 && text[marker] === " ") {
      marker += 1;
    }
    if (text[marker] === ">") {
      cursor = marker + 1;
      if (text[cursor] === " " || text[cursor] === "\t") {
        cursor += 1;
      }
      continue;
    }
    break;
  }
  return skipHorizontalWhitespace(text, cursor);
}

function findOpenDefinitionCloser(text: string, colonEnd: number, existingClosers: string) {
  let cursor = skipHorizontalWhitespace(text, colonEnd);
  const firstBreak = lineEndingWidth(text, cursor);
  if (firstBreak > 0) {
    cursor = skipDefinitionContinuationPrefix(text, cursor + firstBreak);
  }
  if (cursor >= text.length) {
    return "*";
  }

  if (text[cursor] === "<") {
    cursor += 1;
    let escaped = false;
    let closed = false;
    while (cursor < text.length) {
      const ch = text[cursor];
      if (ch === "\n" || ch === "\r") {
        return "";
      }
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === ">") {
        closed = true;
        cursor += 1;
        break;
      } else if (ch === "<") {
        return "";
      }
      cursor += 1;
    }
    if (!closed) {
      return ">";
    }
    if (cursor >= text.length) {
      return "";
    }
  } else {
    let parenDepth = 0;
    let destinationCharacters = 0;
    let escaped = false;
    while (cursor < text.length) {
      const code = text.charCodeAt(cursor);
      const ch = text[cursor];
      if (escaped) {
        if (code <= 0x20 || code === 0x7f) {
          break;
        }
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (code <= 0x20 || code === 0x7f) {
        break;
      } else if (ch === "(") {
        parenDepth += 1;
        if (parenDepth > 32) {
          return "";
        }
      } else if (ch === ")") {
        if (parenDepth === 0) {
          return "";
        }
        parenDepth -= 1;
      }
      cursor += 1;
      destinationCharacters += 1;
    }
    if (destinationCharacters === 0) {
      return "";
    }
    if (parenDepth > 0) {
      return cursor >= text.length ? ")" : "";
    }
    if (cursor >= text.length) {
      return "";
    }
  }

  const beforeTitle = cursor;
  cursor = skipHorizontalWhitespace(text, cursor);
  const secondBreak = lineEndingWidth(text, cursor);
  if (secondBreak > 0) {
    cursor = skipDefinitionContinuationPrefix(text, cursor + secondBreak);
  } else if (cursor === beforeTitle) {
    return "";
  }
  if (cursor >= text.length) {
    return "";
  }

  const opening = text[cursor];
  if (opening !== '"' && opening !== "'" && opening !== "(") {
    return "";
  }
  const closing = opening === "(" ? ")" : opening;
  if (existingClosers.includes(closing)) {
    return "";
  }
  let escaped = false;
  for (cursor += 1; cursor < text.length; cursor += 1) {
    const breakWidth = lineEndingWidth(text, cursor);
    if (breakWidth > 0) {
      const nextLine = skipDefinitionContinuationPrefix(text, cursor + breakWidth);
      if (lineEndingWidth(text, nextLine) > 0) {
        return "";
      }
      escaped = false;
      cursor += breakWidth - 1;
      continue;
    }
    const ch = text[cursor];
    if (escaped) {
      escaped = false;
    } else if (ch === "\\") {
      escaped = true;
    } else if (ch === closing) {
      return "";
    } else if (opening === "(" && ch === "(") {
      return "";
    }
  }
  return closing;
}

function findOpenDefinitionClosers(
  text: string,
  retainStart: number,
  regions: readonly { start: number; end: number }[],
  definitions: readonly { start: number }[],
) {
  if (
    retainStart >= text.length ||
    !text.includes("[", retainStart) ||
    !text.includes(":", retainStart)
  ) {
    return "";
  }
  let closers = "";
  forEachUnparsedDefinitionCandidate(
    text,
    0,
    retainStart,
    regions,
    definitions,
    (_definitionStart, colonEnd) => {
      const closer = findOpenDefinitionCloser(text, colonEnd, closers);
      if (closer && !closers.includes(closer)) {
        closers += closer;
        if (closers.length >= 5) {
          return false;
        }
      }
      return true;
    },
    retainStart,
  );
  return closers;
}
