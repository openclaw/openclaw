import { expectDefined } from "@openclaw/normalization-core";
import { markdownToIRWithMeta } from "../../../packages/markdown-core/src/ir.js";
import {
  canReuseMarkdownOwnership,
  canReuseMarkdownOwnershipForAppend,
  findCodeOwnership,
  findCodeRegions,
} from "./code-regions.js";
import type { TextProjector } from "./text-projection-types.js";

function collapsePlainDuplicateParagraphs(text: string): string {
  return createDuplicateParagraphProjector(false)({ text, delta: null }).text;
}

export function collapseDuplicateParagraphs(
  text: string,
  protectedRegions?: ReturnType<typeof findCodeRegions>,
): string {
  const collapsed = collapsePlainDuplicateParagraphs(text);
  if (collapsed === text) {
    return text;
  }
  const regions = protectedRegions ?? findCodeRegions(text);
  if (regions.length === 0) {
    return collapsed;
  }
  let marker = "\0";
  while (text.includes(marker)) {
    marker += "\0";
  }
  const inlineTokens = new Map<string, string>();
  let masked = "";
  let cursor = 0;
  const protectedText = regions.map((region, index) => {
    const source = text.slice(region.start, region.end);
    let token = `${marker}${index}${marker}`;
    if (!region.block) {
      token = inlineTokens.get(source) ?? token;
      inlineTokens.set(source, token);
    }
    masked += text.slice(cursor, region.start) + token;
    cursor = region.end;
    return source;
  });
  return collapsePlainDuplicateParagraphs(masked + text.slice(cursor)).replace(
    new RegExp(`${marker}(\\d+)${marker}`, "g"),
    (_token, index: string) => expectDefined(protectedText[Number(index)], "protected code text"),
  );
}

const listMarker = /^([ \t]*(?:[-+*]|\d{1,9}[.)]))(?:[ \t\r\n]+|$)/u;

function mayContinueItem(line: string, first: string, last: string) {
  const indent = /^[ \t]+/u.exec(line)?.[0];
  return (
    indent &&
    (indent.includes("\t") ||
      [first, last].some((item) => indent.length > (listMarker.exec(item)?.[1]?.length ?? 0)))
  );
}

function createListOwnerMatcher() {
  let start = 0;
  let context = "";
  return (source: string, previous: number, current: number, paragraph: string) => {
    const previousLine = source.lastIndexOf("\n", previous - 1) + 1;
    const currentLine = source.lastIndexOf("\n", current - 1) + 1;
    if (source.slice(previousLine, previous) === source.slice(currentLine, current)) {
      return true;
    }
    const offset = start - context.length;
    const probe = context + source.slice(start, current) + paragraph.trimStart();
    const items = markdownToIRWithMeta(probe).ir.listItems ?? [];
    const left = items.find((item) => item.sourceMarker?.start === previous - offset);
    const right = items.find((item) => item.sourceMarker?.start === current - offset);
    if (left && previousLine > start) {
      start = previousLine;
      context = "";
      let before = previousLine - offset;
      for (const { sourceMarker: marker, sourceContent: content, markerOnly } of items) {
        if (!marker || !content || marker.start >= before || content.end <= previous - offset) {
          continue;
        }
        before = probe.lastIndexOf("\n", marker.start - 1) + 1;
        const prefix = probe.slice(before, markerOnly ? marker.end : content.start);
        context = prefix + (markerOnly ? " x" : "x") + "\n\n" + context;
      }
    }
    return left?.listId === right?.listId;
  };
}

function normalizeDuplicateParagraph(paragraph: string, protectCode = true): string {
  const content = paragraph.trimStart();
  if (!protectCode || !content.includes("`")) {
    return content.replace(/\s+/g, " ");
  }
  const text = content.replace(listMarker, "$1 ");
  let normalized = "";
  let cursor = 0;
  for (const region of findCodeRegions(text)) {
    normalized += text.slice(cursor, region.start).replace(/\s+/g, " ");
    normalized += text.slice(region.start, region.end);
    cursor = region.end;
  }
  return normalized + text.slice(cursor).replace(/\s+/g, " ");
}

export function createDuplicateParagraphProjector(protectCode = true): TextProjector {
  let sourceTail = "";
  let activationTail = "";
  let separator: string | undefined;
  let text = "";
  let completed = "";
  let lastNormalized: string | null = null;
  let lastStart = 0;
  let lastOutputStart = 0;
  let listContinuation: string | undefined;
  let paragraphStart = 0;
  const sameList = createListOwnerMatcher();
  let pendingEmpty = 0;
  let paragraph = "";
  let pending = "";
  let normalizedLength = 0;
  let equal = false;
  let newlines = 0;
  let hasDuplicate = false;
  let wasCollapsed = false;
  let wasDuplicate = false;
  let codeProtectionRequired = false;
  let nonlocalMarkersSeen = false;
  let backticksSeen = false;
  let codeProbeTail: string | undefined;
  let previousSource = "";
  let ownership: ReturnType<typeof findCodeOwnership> | undefined;
  return (input) => {
    let appended = input.delta ?? input.text;
    if (!separator) {
      const probe = activationTail + appended;
      const boundary = /\r?\n\r?\n/.exec(probe);
      activationTail = probe.slice(-3);
      if (!boundary) {
        text = input.text;
        if (protectCode) {
          sourceTail = (sourceTail + appended).slice(-2048);
        }
        return input;
      }
      separator = boundary[0];
      appended = input.text;
    }
    let completedParagraph = false;
    let added = "";
    const sameListOwner = () =>
      !lastNormalized ||
      !listMarker.test(lastNormalized) ||
      sameList(input.text, lastStart, paragraphStart, paragraph);
    for (const part of appended.matchAll(/\n+|[^\n]+/g)) {
      if (part[0].startsWith("\n")) {
        if (newlines < 2 && newlines + part[0].length >= 2) {
          completedParagraph = true;
          const normalized = normalizeDuplicateParagraph(paragraph, protectCode);
          if (!paragraph) {
            if (lastNormalized !== null) {
              pendingEmpty++;
            }
          } else if (normalized === lastNormalized && sameListOwner()) {
            hasDuplicate = true;
            if (listMarker.test(normalized)) {
              listContinuation = paragraph;
            }
          } else {
            if (completed) {
              completed += separator;
            }
            lastOutputStart = completed.length;
            completed +=
              completed || listMarker.test(normalized) ? paragraph : paragraph.trimStart();
            lastNormalized = normalized;
          }
          lastStart = paragraphStart;
          paragraph = "";
          pending = "";
          normalizedLength = 0;
          equal = Boolean(lastNormalized);
        } else if (newlines + part[0].length < 2 && paragraph) {
          pending += part[0];
        } else if (!paragraph) {
          pending = "";
        }
        newlines += part[0].length;
        continue;
      }
      if (part[0] !== "\r") {
        newlines = 0;
      }
      const raw = part[0];
      const content = raw.trimEnd();
      if (!content) {
        pending += raw;
        continue;
      }
      const piece = pending + content;
      pending = raw.slice(content.length);
      if (!paragraph) {
        paragraphStart = input.text.length - appended.length + part.index + part[0].search(/\S/u);
        if (
          listContinuation &&
          mayContinueItem(piece, completed.slice(lastOutputStart), listContinuation)
        ) {
          completed = completed.slice(0, lastOutputStart) + listContinuation;
          completedParagraph = true;
        }
        listContinuation = undefined;
        const empty = separator.repeat(pendingEmpty);
        if (pendingEmpty) {
          completed += empty;
          pendingEmpty = 0;
          lastNormalized = "";
          equal = false;
        }
        added += completed ? empty + separator : "";
      }
      const changesCode = protectCode && !canReuseMarkdownOwnershipForAppend(paragraph, piece);
      paragraph += piece;
      added += piece;
      if (changesCode) {
        const normalized = normalizeDuplicateParagraph(paragraph);
        equal = lastNormalized?.startsWith(normalized) === true;
        normalizedLength = normalized.length;
      } else if (equal) {
        const normalized = (normalizedLength === 0 ? piece.trimStart() : piece).replace(
          /\s+/g,
          " ",
        );
        equal = lastNormalized?.startsWith(normalized, normalizedLength) === true;
        normalizedLength += normalized.length;
      }
    }
    let refreshOwnership = false;
    if (protectCode) {
      const probe = codeProbeTail === undefined ? input.text : codeProbeTail + appended;
      nonlocalMarkersSeen ||= probe.includes("[") || probe.includes("]");
      backticksSeen ||= probe.includes("`");
      if (
        nonlocalMarkersSeen &&
        backticksSeen &&
        (!ownership || !canReuseMarkdownOwnershipForAppend(previousSource, appended, ownership))
      ) {
        ownership = findCodeOwnership(input.text);
        refreshOwnership = true;
        const normalized = normalizeDuplicateParagraph(paragraph);
        equal = lastNormalized?.startsWith(normalized) === true;
        normalizedLength = normalized.length;
      }
      codeProtectionRequired ||=
        ownership?.unresolvedImageCodeStart !== undefined ||
        Boolean(ownership?.unsettledDefinitionStarts.length) ||
        /!\[|`{3,}/.test(probe) ||
        !canReuseMarkdownOwnership("", probe.replaceAll("`", ""));
      codeProbeTail = probe.slice(-3);
    }
    const duplicate =
      Boolean(paragraph) && equal && normalizedLength === lastNormalized?.length && sameListOwner();
    const collapsed = hasDuplicate || duplicate;
    let delta = input.delta;
    if (refreshOwnership || (codeProtectionRequired && nonlocalMarkersSeen && backticksSeen)) {
      const projected = collapseDuplicateParagraphs(
        input.text,
        refreshOwnership ? ownership?.regions : undefined,
      );
      delta =
        input.delta !== null && projected.startsWith(text) ? projected.slice(text.length) : null;
      text = projected;
    } else if (collapsed) {
      delta =
        input.delta === null ||
        !wasCollapsed ||
        duplicate !== wasDuplicate ||
        completedParagraph ||
        (protectCode &&
          (/\s$/.test(text) || !canReuseMarkdownOwnership(sourceTail, sourceTail + appended)))
          ? null
          : added;
      text =
        delta === null
          ? codeProtectionRequired
            ? collapseDuplicateParagraphs(input.text)
            : completed + (paragraph && !duplicate ? (completed ? separator : "") + paragraph : "")
          : text + delta;
    } else {
      text = input.text;
      if (wasCollapsed) {
        delta = null;
      }
    }
    wasCollapsed = collapsed;
    wasDuplicate = duplicate;
    previousSource = input.text;
    if (protectCode) {
      sourceTail = (sourceTail + (input.delta ?? input.text)).slice(-2048);
    }
    return { text, delta };
  };
}
