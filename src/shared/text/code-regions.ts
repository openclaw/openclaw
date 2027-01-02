import { scanFenceSpans } from "../../../packages/markdown-core/src/fences.js";
import {
  findMarkdownCodeRegions as findCodeRegions,
  parseMarkdownOwnership,
} from "../../../packages/markdown-core/src/reasoning-tags.js";
import {
  advanceProtectionScanState,
  createProtectionScanState,
} from "../../../packages/tool-call-repair/src/protection-fast-path.js";
import { isInsideCode } from "./code-ranges.js";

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
    const ownership = findCodeOwnership(tail);
    const retain = ownership.definitions.length ? 0 : ownership.retainStart;
    let lineStart =
      retain === 0
        ? 0
        : Math.max(tail.lastIndexOf("\n", retain - 1), tail.lastIndexOf("\r", retain - 1)) + 1;
    if (lineStart) {
      const line = tail.slice(lineStart);
      const adjacent = !/\r?\n[ \t]*\r?\n$/u.test(tail.slice(0, lineStart));
      const afterCode = ownership.regions.some(
        (region) =>
          region.block &&
          region.end < lineStart &&
          lineStart - region.end <= 2 &&
          /^\r?\n$/u.test(tail.slice(region.end, lineStart)),
      );
      if (
        /^(?: {4}| {0,3}\t)/u.test(line) ||
        (adjacent && (!line.includes("\n") || (afterCode && !/^(?:~~~|```)/u.test(line))))
      ) {
        lineStart = 0;
      }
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
  return ownership;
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

  let suffixStart = Math.max(0, previousText.length - 2005);
  if (ownership.retainStart < suffixStart && /["')>]/u.test(appended)) {
    suffixStart = ownership.retainStart;
  }
  const unresolvedImageCodeStart = ownership.unresolvedImageCodeStart;
  if (unresolvedImageCodeStart !== undefined && /[>\r\n]/u.test(appended)) {
    forEachReferenceDefinitionCandidate(previousText, (definitionStart) => {
      if (definitionStart >= unresolvedImageCodeStart) {
        suffixStart = Math.min(suffixStart, definitionStart);
        return false;
      }
      return true;
    });
  }
  const suffix = previousText.slice(suffixStart) + appended;
  let unresolvedCandidate = false;
  forEachReferenceDefinitionCandidate(suffix, (candidateStart) => {
    const definitionStart = suffixStart + candidateStart;
    if (
      definitionStart < ownership.retainStart ||
      isInsideCode(definitionStart, ownership.regions)
    ) {
      return true;
    }
    const alreadyParsed = ownership.definitions.some(
      (definition) =>
        definition.start >= definitionStart && definition.start <= definitionStart + 3,
    );
    if (!alreadyParsed) {
      unresolvedCandidate = true;
      return false;
    }
    return true;
  });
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

function forEachReferenceDefinitionCandidate(text: string, visit: (labelStart: number) => boolean) {
  let lineStart = 0;
  while (lineStart <= text.length) {
    const lineEnd = findLineEnd(text, lineStart);
    const labelStart = findReferenceDefinitionLabelStart(text, lineStart, lineEnd);
    if (labelStart >= 0 && hasReferenceDefinitionColon(text, labelStart) && !visit(labelStart)) {
      return;
    }

    if (lineEnd >= text.length) {
      return;
    }
    lineStart = lineEnd + (text[lineEnd] === "\r" && text[lineEnd + 1] === "\n" ? 2 : 1);
  }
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

function hasReferenceDefinitionColon(text: string, labelStart: number) {
  let cursor = labelStart + 1;
  let labelCharacters = 0;
  while (cursor < text.length && labelCharacters < 1999) {
    const codePoint = text.codePointAt(cursor);
    if (codePoint === undefined) {
      return false;
    }
    const width = codePoint > 0xffff ? 2 : 1;
    if (codePoint === 0x5d) {
      return labelCharacters > 0 && text[cursor + 1] === ":";
    }
    if (codePoint === 0x5c) {
      cursor += width;
      const escaped = text.codePointAt(cursor);
      if (escaped === undefined) {
        return false;
      }
      cursor += escaped > 0xffff ? 2 : 1;
    } else {
      cursor += width;
    }
    labelCharacters += 1;
  }
  return false;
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
