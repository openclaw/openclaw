import { expectDefined } from "@openclaw/normalization-core";
import { markdownToIRWithMeta } from "../../../packages/markdown-core/src/ir.js";
import { findMarkdownCodeRegions } from "../../../packages/markdown-core/src/markdown-code-regions.js";
import {
  canReuseMarkdownOwnership,
  canReuseMarkdownOwnershipForAppend,
  createCodeRegionResolver,
  createCodeRegionScan,
  findCodeOwnership,
  findCodeRegions,
} from "./code-regions.js";
import type { TextProjection } from "./text-projection-types.js";

type RestoreCode = (text: string) => string;
type ParagraphProjector = (input: TextProjection, restore?: RestoreCode) => TextProjection;
type CodeRegions = ReturnType<typeof findCodeRegions>;
type ListContinuation = (column: number) => "first" | "last" | "both" | "nested";
type ListPrefix = { start: number; context: string };
type PendingListItem = {
  prefix: ListPrefix;
  start: number;
  end: number;
  paragraph: string;
  gap: string;
  select: ListContinuation;
};
type ListMatch = { same: boolean; context?: string; continuation?: ListContinuation };
type ListMatches = Map<string, ListMatch>;
type Definitions = readonly { identifier: string }[];
type RegionScans = {
  definedIdentifiers: string[];
  settled: Map<number, { end: number; regions: CodeRegions }>;
  tail: ReturnType<typeof createCodeRegionResolver>;
};

function probeDuplicateParagraphs(text: string): string {
  return createDuplicateParagraphProjector("probe")({ text, delta: null }).text;
}

export function hasDuplicateParagraphCandidate(text: string, regions: CodeRegions): boolean {
  return (
    orderedListsAfterCode(text, regions).length > 0 ||
    collapseProtectedParagraphs(text, regions, probeDuplicateParagraphs) !== text
  );
}

function createPlainParagraphProjection(lists?: ListMatches) {
  let previous = "";
  let project: ParagraphProjector | undefined;
  return (text: string, restore?: RestoreCode) => {
    const delta = project && text.startsWith(previous) ? text.slice(previous.length) : null;
    if (!project || delta === null) {
      project = createDuplicateParagraphProjector("plain", lists);
    }
    previous = text;
    return project({ text, delta }, restore).text;
  };
}

export function collapseDuplicateParagraphs(text: string): string {
  const collapse = createPlainParagraphProjection();
  if (!/[`\t]|~~~| {4}/u.test(text)) {
    return collapse(text);
  }
  if (probeDuplicateParagraphs(text) === text) {
    return text;
  }
  const { regions, definitions } = findCodeOwnership(text);
  return collapseProtectedParagraphs(text, listCodeRegions(text, regions, definitions), collapse);
}

function orderedListsAfterCode(text: string, regions: CodeRegions) {
  const boundaries: number[] = [];
  const ordered = /(?:[ \t]*\r?\n)+ {0,3}\d{1,9}[.)](?:[ \t\r\n]|$)/uy;
  for (const { block, start, end } of regions) {
    if (
      block &&
      (!start || text[start - 1] === "\n") &&
      /^(?: {4}| {0,3}\t)/u.test(text.slice(start, start + 4))
    ) {
      ordered.lastIndex = end;
      if (ordered.test(text)) {
        boundaries.push(end);
      }
    }
  }
  return boundaries;
}

function listCodeRegions(
  text: string,
  regions: CodeRegions,
  definitions: Definitions,
  scans?: RegionScans,
) {
  const boundaries = orderedListsAfterCode(text, regions);
  const first = boundaries[0];
  if (
    !first ||
    !regions.some((r) => r.block && r.start >= first && /[ \t]/u.test(text.charAt(r.start)))
  ) {
    return regions;
  }
  const definedIdentifiers = definitions.map(({ identifier }) => identifier.toUpperCase());
  if (
    scans &&
    (scans.definedIdentifiers.length !== definedIdentifiers.length ||
      definedIdentifiers.some((id, i) => id !== scans.definedIdentifiers[i]))
  ) {
    scans.settled.clear();
    scans.definedIdentifiers = definedIdentifiers;
  }
  const result = regions.filter((region) => region.end <= first);
  for (const [i, start] of boundaries.entries()) {
    const end = boundaries[i + 1];
    const cached = scans?.settled.get(start);
    let parts = cached?.end === end ? cached?.regions : undefined;
    if (!parts) {
      const section = text.slice(start, end);
      parts =
        section.includes("![") && section.includes("`")
          ? findMarkdownCodeRegions(section, { definedIdentifiers })
          : end === undefined && scans
            ? scans.tail(section)
            : findCodeRegions(section);
      if (end !== undefined && scans) {
        scans.settled.set(start, { end, regions: parts });
      }
    }
    for (const region of parts) {
      result.push({ ...region, start: region.start + start, end: region.end + start });
    }
  }
  return result;
}

function collapseProtectedParagraphs(
  text: string,
  regions: CodeRegions,
  collapse: (text: string, restore?: RestoreCode) => string,
): string {
  if (regions.length === 0) {
    return collapse(text);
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
  const placeholder = new RegExp(`${marker}(\\d+)${marker}`, "g");
  const restore = (part: string) =>
    part.replace(placeholder, (_token, index: string) =>
      expectDefined(protectedText[Number(index)], "protected code text"),
    );
  return restore(collapse(masked + text.slice(cursor), restore));
}

const listMarker = /^([ \t>]*(?:[-+*]|\d{1,9}[.)]))(?:[ \t\r\n]+|$)/u;
const markerOnlyLine = /^(?:[ \t>]|(?:[-+*]|\d{1,9}[.)])[ \t])*(?:[-+*>]|\d{1,9}[.)])$/u;
const paragraphListMarker = new RegExp(listMarker, "mu");

function continuationColumn(line: string) {
  let column = 0;
  for (const char of line) {
    if (char !== " " && char !== "\t") {
      break;
    }
    column += char === "\t" ? 4 - (column % 4) : 1;
  }
  return column;
}

function createListOwnerMatcher(lists?: ListMatches, initialPrefix?: ListPrefix) {
  let prefix = initialPrefix ?? { start: 0, context: "" };
  return (
    completed: string,
    previous: number,
    second: string,
    gap: string,
    restore: RestoreCode = (part) => part,
  ): ListMatch => {
    const first = completed.slice(previous);
    if (
      (first === second && !first.includes("\n")) ||
      (!paragraphListMarker.test(first) && !paragraphListMarker.test(second))
    ) {
      return { same: true };
    }
    const leading = prefix.context + restore(completed.slice(prefix.start, previous));
    const left = restore(first);
    const right = restore(second);
    const leftStart = leading.length + left.search(/\S/u);
    const leftEnd = leading.length + left.length;
    const rightStart = leftEnd + gap.length + right.search(/\S/u);
    const probe = leading + left + gap + right;
    const key = `${leftStart}:${leftEnd}:${rightStart}:${probe}`;
    const cached = lists?.get(key);
    const match = cached ?? compareListParagraphs(probe, leftStart, leftEnd, rightStart);
    prefix = { start: previous, context: match.context ?? "" };
    if (lists && !cached) {
      lists.set(key, match);
    }
    return match;
  };
}

function compareListParagraphs(
  probe: string,
  leftStart: number,
  leftEnd: number,
  rightStart: number,
) {
  const items = markdownToIRWithMeta(probe).ir.listItems ?? [];
  const leftLine = probe.lastIndexOf("\n", leftStart - 1) + 1;
  const previousEnd = probe.slice(0, leftLine).trimEnd().length;
  let context = "";
  let before = leftLine;
  for (const { sourceMarker: marker, sourceContent: content, markerOnly } of items) {
    if (!marker || !content || marker.start >= before || content.end < previousEnd) {
      continue;
    }
    before = probe.lastIndexOf("\n", marker.start - 1) + 1;
    const prefix = probe.slice(before, markerOnly ? marker.end : content.start);
    context = prefix + (markerOnly ? " x" : "x") + "\n\n" + context;
  }
  const inParagraph = (from: number, to: number) =>
    items.filter(
      ({ sourceMarker }) => sourceMarker && sourceMarker.start >= from && sourceMarker.start < to,
    );
  const left = inParagraph(leftStart, leftEnd);
  const right = inParagraph(rightStart, probe.length);
  const label = (item: (typeof items)[number]) =>
    probe.slice(item.sourceMarker?.start, item.sourceContent?.end).trimEnd().replace(/\s+/gu, " ");
  const same =
    left.length === right.length &&
    left.every((item, index) => {
      const other = right[index];
      return (
        other &&
        item.depth === other.depth &&
        (item.sourceMarker?.start !== leftStart || item.listId === other.listId) &&
        label(item) === label(other)
      );
    });
  const match: ListMatch = { same, context };
  if (same && left.some((item, i) => item.sourceIndent !== right[i]?.sourceIndent)) {
    match.continuation = (column) => {
      const role = (indent = Infinity) =>
        column < indent ? "outside" : column < indent + 4 ? "inside" : column - indent;
      if (left.every((item, i) => role(item.sourceIndent) === role(right[i]?.sourceIndent))) {
        return left.every((item) => role(item.sourceIndent) === "outside") ? "first" : "nested";
      }
      const rightLine = probe.lastIndexOf("\n", rightStart - 1) + 1;
      const replacement = probe.slice(0, leftLine) + probe.slice(rightLine);
      const moved = markdownToIRWithMeta(replacement).ir.listItems?.filter(
        (item) => item.sourceMarker && item.sourceMarker.start >= leftLine,
      );
      return moved?.length === right.length &&
        moved.every((item, i) => item.depth === right[i]?.depth)
        ? "last"
        : "both";
    };
  }
  return match;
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

export function createDuplicateParagraphProjector(
  mode: "probe" | "plain" | "stream" = "stream",
  lists?: ListMatches,
): ParagraphProjector {
  const protectCode = mode === "stream";
  let sourceTail = "";
  let activationTail = "";
  let separator: string | undefined;
  let text = "";
  let completed = "";
  let lastNormalized: string | null = null;
  let lastOutputStart = 0;
  let interveningItems = "";
  const continuations: PendingListItem[] = [];
  let sameList = createListOwnerMatcher(lists);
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
  const resolveRegions = createCodeRegionScan();
  const scans: RegionScans = {
    definedIdentifiers: [],
    settled: new Map(),
    tail: createCodeRegionResolver(),
  };
  const projectPlain = createPlainParagraphProjection(new Map());
  let protectedProse: { ranges: CodeRegions; collapsed: boolean } | undefined;
  const resolveRanges = (value: string, { regions, definitions } = resolveRegions(value)) =>
    listCodeRegions(value, regions, definitions, scans);
  const projectProtected = (value: string, ranges = resolveRanges(value)) => {
    const projected = collapseProtectedParagraphs(value, ranges, projectPlain);
    const last = ranges.at(-1);
    protectedProse =
      (!last?.block || last.end < value.length - pending.length) && !/[\r\n]/u.test(pending)
        ? { ranges, collapsed: projected !== value }
        : undefined;
    return projected;
  };
  let nonlocalMarkersSeen = false;
  let backticksSeen = false;
  let codeProbeTail: string | undefined;
  let previousSource = "";
  let ownership: ReturnType<typeof findCodeOwnership> | undefined;
  return (input, restore) => {
    if (input.delta === "" && mode === "stream") {
      return { text, delta: "" };
    }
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
    const probe = codeProbeTail === undefined ? input.text : codeProbeTail + appended;
    if (protectCode) {
      codeProtectionRequired ||=
        /!\[|`{3,}/.test(probe) || !canReuseMarkdownOwnership("", probe.replaceAll("`", ""));
    }
    const compareLists = (): ListMatch =>
      mode === "probe" || codeProtectionRequired
        ? { same: true }
        : sameList(
            completed,
            lastOutputStart,
            paragraph,
            (separator ?? "\n\n") + (restore ? restore(interveningItems) : interveningItems),
            restore,
          );
    for (const part of appended.matchAll(/\n+|[^\n]+/g)) {
      if (part[0].startsWith("\n")) {
        if (newlines < 2 && newlines + part[0].length >= 2) {
          completedParagraph = true;
          const normalized = normalizeDuplicateParagraph(paragraph, protectCode);
          const match = paragraph && normalized === lastNormalized ? compareLists() : undefined;
          if (!paragraph) {
            if (lastNormalized !== null) {
              pendingEmpty++;
            }
          } else if (match?.same) {
            hasDuplicate = true;
            if (match.continuation) {
              continuations.push({
                prefix: { start: lastOutputStart, context: match.context ?? "" },
                start: lastOutputStart,
                end: completed.length,
                paragraph,
                gap: interveningItems,
                select: match.continuation,
              });
            }
            interveningItems = "";
          } else {
            if (completed) {
              completed += separator + interveningItems;
              interveningItems = "";
            }
            lastOutputStart = completed.length;
            const preserveIndent =
              completed || listMarker.test(normalized) || (restore && normalized.startsWith("\0"));
            completed += preserveIndent ? paragraph : paragraph.trimStart();
            lastNormalized = normalized;
          }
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
      if (
        (!paragraph || piece.includes("\n")) &&
        (codeProtectionRequired || continuations.length)
      ) {
        const line = piece.slice(piece.lastIndexOf("\n") + 1);
        if (codeProtectionRequired && /^[ \t]/u.test(line)) {
          completedParagraph = true;
        }
        if (continuations.length) {
          const column = continuationColumn(restore ? restore(line) : line);
          const marker = paragraph && !paragraph.includes("\n") && listMarker.exec(paragraph)?.[0];
          const insideChild =
            marker &&
            !/[\t>]/u.test(marker) &&
            marker.length < paragraph.length &&
            column >= marker.length;
          for (let i = insideChild ? -1 : continuations.length - 1; i >= 0; i--) {
            const item = expectDefined(continuations[i], "pending list item");
            const keep = item.select(column);
            if (keep === "nested") {
              break;
            }
            if (paragraph && keep === "first") {
              continue;
            }
            continuations.splice(i, 1);
            if (keep === "first") {
              continue;
            }
            completedParagraph = true;
            const useLast = keep === "last" && (item.start > 0 || !/^[ \t]/u.test(item.paragraph));
            if (!useLast && item.end === completed.length) {
              const held = item.paragraph + separator;
              const repeat = (separator + item.gap).indexOf(separator + held);
              interveningItems =
                repeat < 0 ? item.gap + held : item.gap.slice(0, repeat + held.length);
              continue;
            }
            const start = useLast ? item.start : item.end;
            const value = useLast ? item.paragraph : separator + item.gap + item.paragraph;
            completed = completed.slice(0, start) + value + completed.slice(item.end);
            if (item.start < lastOutputStart) {
              const shift = value.length + start - item.end;
              lastOutputStart += shift;
              for (const child of continuations.slice(i)) {
                child.prefix = item.prefix;
                child.start += shift;
                child.end += shift;
              }
              sameList = createListOwnerMatcher(lists, item.prefix);
            }
          }
        }
      }
      if (!paragraph) {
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
    const buffering = mode === "stream" && !added && !completedParagraph;
    const pendingMarker =
      buffering &&
      /[-+*>.)]/u.test(paragraph.slice(-1)) &&
      markerOnlyLine.test(paragraph.slice(paragraph.lastIndexOf("\n") + 1));
    const bufferProse =
      buffering &&
      protectedProse?.collapsed &&
      wasCollapsed &&
      Boolean(paragraph) &&
      !newlines &&
      !/[\r\n]/u.test(appended) &&
      !pendingMarker &&
      !/[-:|]/u.test(paragraph.slice(-1)) &&
      !ownership?.unsettledDefinitionStarts.length;
    let refreshOwnership = false;
    if (protectCode) {
      nonlocalMarkersSeen ||= probe.includes("[") || probe.includes("]");
      backticksSeen ||= probe.includes("`");
      if (
        (pendingMarker && codeProtectionRequired && /[^ \t\r\n]/u.test(pending)) ||
        (nonlocalMarkersSeen &&
          backticksSeen &&
          !bufferProse &&
          (!ownership || !canReuseMarkdownOwnershipForAppend(previousSource, appended, ownership)))
      ) {
        ownership = findCodeOwnership(input.text);
        refreshOwnership = true;
        const normalized = normalizeDuplicateParagraph(paragraph);
        equal = lastNormalized?.startsWith(normalized) === true;
        normalizedLength = normalized.length;
      }
      codeProtectionRequired ||=
        ownership?.unresolvedImageCodeStart !== undefined ||
        Boolean(ownership?.unsettledDefinitionStarts.length);
      codeProbeTail = probe.slice(-3);
    }
    const duplicate =
      Boolean(paragraph) &&
      equal &&
      normalizedLength === lastNormalized?.length &&
      (buffering && !refreshOwnership && !codeProtectionRequired
        ? wasDuplicate
        : compareLists().same);
    const collapsed = hasDuplicate || duplicate;
    let delta = input.delta;
    if (bufferProse && collapsed) {
      delta = "";
    } else if (
      refreshOwnership ||
      (codeProtectionRequired && nonlocalMarkersSeen && backticksSeen)
    ) {
      let ranges: CodeRegions | undefined;
      if (refreshOwnership) {
        ranges = resolveRanges(input.text, ownership);
      } else if (
        protectedProse &&
        /[\p{L}\p{N}] ?$/u.test(previousSource.slice(-3)) &&
        /^[\p{L}\p{N} ]+$/u.test(appended)
      ) {
        ranges = protectedProse.ranges;
      }
      const projected = projectProtected(input.text, ranges);
      delta =
        input.delta !== null && projected.startsWith(text) ? projected.slice(text.length) : null;
      text = projected;
    } else if (collapsed) {
      delta =
        input.delta === null ||
        !wasCollapsed ||
        duplicate !== wasDuplicate ||
        completedParagraph ||
        (pending !== "" && codeProtectionRequired) ||
        (protectCode &&
          (/\s$/.test(text) || !canReuseMarkdownOwnership(sourceTail, sourceTail + appended)))
          ? null
          : added;
      text =
        delta === null
          ? codeProtectionRequired
            ? projectProtected(input.text)
            : completed +
              (paragraph && !duplicate
                ? (completed ? separator : "") + interveningItems + paragraph
                : "")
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
