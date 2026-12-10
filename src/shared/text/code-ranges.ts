import { expectDefined } from "@openclaw/normalization-core";
import { findMarkdownCodeRegions as findCodeRegions } from "../../../packages/markdown-core/src/markdown-code-regions.js";

export { findCodeRegions };

/** Public range inputs need only offsets; parser-owned metadata belongs to discovered regions. */
export interface CodeRegion {
  start: number;
  end: number;
}

export function isInsideCode(pos: number, regions: CodeRegion[]): boolean {
  return regions.some((region) => pos >= region.start && pos < region.end);
}

/** Appends cannot revoke block code after its opening line; inline ownership can change. */
export function isInsideSettledBlockCode(
  pos: number,
  text: string,
  regions: ReturnType<typeof findCodeRegions>,
): boolean {
  return regions.some(
    (region) =>
      region.block &&
      region.start <= pos &&
      pos < region.end &&
      /[\r\n]/.test(text.slice(region.start, pos)),
  );
}

/** Removes control lines while retaining literal code and original line endings. */
export function stripLinesOutsideCode(
  text: string,
  shouldStrip: (line: string) => boolean,
): string {
  return projectLinesOutsideCode(text, shouldStrip, 0).text;
}

export function projectLinesOutsideCode(
  text: string,
  shouldStrip: (line: string) => boolean,
  retainStart: number,
) {
  let regions: CodeRegion[] | undefined;
  let retainedOutputStart = retainStart;
  const projected = text.replace(/[^\n]*(?:\n|$)/g, (raw: string, offset: number) => {
    const line = raw.endsWith("\n") ? raw.slice(0, -1).replace(/\r$/, "") : raw;
    if (!shouldStrip(line) || isInsideCode(offset, (regions ??= findCodeRegions(text)))) {
      return raw;
    }
    if (offset < retainStart) {
      retainedOutputStart -= raw.length;
    }
    return "";
  });
  return { text: projected, retainStart, retainedOutputStart };
}

/** Index nonempty native parts using the visible text owner's newline separator. */
export function indexTextParts(parts: readonly string[], separator = "\n") {
  const spans: Array<{ index: number; start: number; end: number }> = [];
  const texts: string[] = [];
  let offset = 0;
  parts.forEach((part, index) => {
    if (!part) {
      return;
    }
    if (spans.length) {
      offset += separator.length;
    }
    const start = offset;
    texts.push(part);
    offset += part.length;
    spans.push({ index, start, end: offset });
  });
  return { text: texts.join(separator), spans };
}

/** One canonical code scan for a stage's immutable native text parts. */
export function createTextPartCodeRegionResolver(parts: readonly string[]) {
  const source = indexTextParts(parts);
  const spans = new Map(source.spans.map((span) => [span.index, span]));
  let regions: ReturnType<typeof findCodeRegions> | undefined;
  return (index: number): ReturnType<typeof findCodeRegions> => {
    const span = spans.get(index);
    if (!span) {
      return [];
    }
    regions ??= findCodeRegions(source.text);
    let low = 0;
    let high = regions.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (expectDefined(regions[middle], "indexed code region").end <= span.start) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const result: ReturnType<typeof findCodeRegions> = [];
    for (let at = low; at < regions.length; at++) {
      const region = expectDefined(regions[at], "projected code region");
      if (region.start >= span.end) {
        break;
      }
      result.push({
        start: Math.max(0, region.start - span.start),
        end: Math.min(span.end, region.end) - span.start,
        block: region.block,
      });
    }
    return result;
  };
}

export type TextPartEdit = { start: number; end: number; text: string };

export function applyTextPartEdits(
  parts: readonly string[],
  edits: TextPartEdit[],
  separator = "\n",
): string[] {
  const source = indexTextParts(parts, separator);
  const result = [...parts];
  let editIndex = 0;
  for (const span of source.spans) {
    let cursor = span.start;
    let text = "";
    while (editIndex < edits.length) {
      const edit = expectDefined(edits[editIndex], "native text edit");
      if (edit.end <= span.start) {
        editIndex++;
        continue;
      }
      if (edit.start > span.end) {
        break;
      }
      text += source.text.slice(cursor, Math.max(cursor, Math.min(edit.start, span.end)));
      if (edit.start >= span.start) {
        text += edit.text;
      }
      cursor = Math.min(span.end, Math.max(cursor, edit.end));
      if (edit.end <= span.end) {
        editIndex++;
      } else {
        break;
      }
    }
    result[span.index] = text + source.text.slice(cursor, span.end);
  }
  if (!separator) {
    return result;
  }
  let owner = source.spans[0]?.index;
  editIndex = 0;
  for (let index = 1; index < source.spans.length; index++) {
    const before = expectDefined(source.spans[index - 1], "preceding native part");
    const next = expectDefined(source.spans[index], "following native part");
    while (
      edits[editIndex] &&
      expectDefined(edits[editIndex], "boundary text edit").end <= before.end
    ) {
      editIndex++;
    }
    const edit = edits[editIndex];
    if (owner !== undefined && edit && edit.start <= before.end && edit.end > before.end) {
      result[owner] =
        expectDefined(result[owner], "native edit owner") +
        expectDefined(result[next.index], "native edit continuation");
      result[next.index] = "";
    } else {
      owner = next.index;
    }
  }
  return result;
}
