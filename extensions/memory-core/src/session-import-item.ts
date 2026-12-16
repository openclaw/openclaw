import MarkdownIt from "markdown-it";

const IMPORT_PREFIX = "<!-- openclaw:session-import:";
const IMPORT_IDENTITY = /<!-- openclaw:session-import:([^:\s]+):([^:\s]+):([\w-]{43}) -->/gu;
const STANDALONE_MARKER = new RegExp(`^${IMPORT_IDENTITY.source}\\s*$`, "u");
export const IMPORT_CITATION = /\[([^/\s]+)\/sessions\/([^\]]+)#L\d+\]/gu;
const markdown = new MarkdownIt("commonmark").disable("inline");

type ImportItem = {
  hash: string;
  agentId: string;
  sessionId: string;
  source?: string;
  edited: boolean;
  lineCount: number;
  boundary: boolean;
  separator: boolean;
};

export function* retainedSessionImportHashes(content: string, agentId: string) {
  for (const match of content.matchAll(IMPORT_IDENTITY)) {
    if (match[1] === agentId) {
      yield match[3]!;
    }
  }
}

export function hasSelectedSessionImport(
  content: string,
  agentId: string,
  sessionIds: ReadonlySet<string>,
) {
  if (!content.includes(IMPORT_PREFIX)) {
    return false;
  }
  for (const marker of content.matchAll(IMPORT_IDENTITY)) {
    if (marker[1] === agentId && sessionIds.has(marker[2]!)) {
      return true;
    }
  }
  return false;
}

export function assertSeparateSessionImports(
  lines: readonly string[],
  agentId: string,
  sessionIds: ReadonlySet<string>,
  source: string,
) {
  let code: Set<number> | undefined;
  for (const [index, line] of lines.entries()) {
    const first = line.indexOf(IMPORT_PREFIX);
    if (first < 0 || !line.includes(IMPORT_PREFIX, first + 1)) {
      continue;
    }
    const markers = Array.from(line.matchAll(IMPORT_IDENTITY));
    if (
      markers.length > 1 &&
      markers.some((marker) => marker[1] === agentId && sessionIds.has(marker[2]!)) &&
      markers.some((marker) => marker[1] !== markers[0]![1] || marker[2] !== markers[0]![2])
    ) {
      code ??= importSourceSpans(lines.join("\n")).code;
      if (code.has(index)) {
        continue;
      }
      throw new Error(
        `Cannot forget joined session imports at ${source}:${index + 1}. Split the imports onto separate lines, keeping each excerpt with its marker, then retry Forget.`,
      );
    }
  }
}

export type SessionImportSources = ReadonlyMap<string, ReadonlySet<string>>;

function matchesCitation(
  marker: RegExpExecArray,
  citation: RegExpExecArray,
  sources?: SessionImportSources,
) {
  const [, agentId, sessionId, hash] = marker;
  if (agentId !== citation[1]) {
    return false;
  }
  // A filename-shaped SQLite ID is literal. Only the marker's receipt can identify an archive.
  const recorded = sources?.get(`${agentId}:${sessionId}:${hash}`);
  return recorded
    ? recorded.size === 1 && recorded.has(`${agentId}/sessions/${citation[2]}`)
    : citation[2] === `${agentId}/${sessionId}`;
}

function markerInLine(line: string, citation: RegExpExecArray, sources?: SessionImportSources) {
  for (const marker of line.matchAll(IMPORT_IDENTITY)) {
    if (matchesCitation(marker, citation, sources)) {
      return marker;
    }
  }
  return null;
}

export function sessionImportBoundary(hash: string) {
  return `<!-- openclaw:session-import-end:${hash} -->`;
}

function importSourceSpans(content: string) {
  const citations = new Map<
    number,
    { end: number; quoteDepth: number; citation: RegExpExecArray }
  >();
  const comments = new Map<number, { quoteDepth: number; content: string }>();
  const ranges = new Map<number, { end: number; topLevel: boolean }>();
  const code = new Set<number>();
  let quoteDepth = 0;
  let paragraph = false;
  for (const token of markdown.parse(content, {})) {
    if ((token.type === "fence" || token.type === "code_block") && token.map) {
      for (let i = token.map[0]; i < token.map[1]; i++) {
        code.add(i);
      }
    }
    if (token.type === "blockquote_open" || token.type === "blockquote_close") {
      quoteDepth += token.nesting;
    }
    if (token.type === "list_item_open" && token.map) {
      ranges.set(token.map[0], { end: token.map[1], topLevel: token.level === 1 });
    }
    if (token.type === "html_block" && token.map && token.map[1] === token.map[0] + 1) {
      comments.set(token.map[0], { quoteDepth, content: token.content.trimEnd() });
    }
    if (paragraph && token.type === "inline" && token.map) {
      const [start, end] = token.map;
      const contentLines = token.content.split("\n");
      let limit = ranges.get(start)?.end ?? end;
      for (let offset = contentLines.length - 1; offset >= 0; offset--) {
        const index = start + offset;
        if (!ranges.has(index)) {
          ranges.set(index, { end: Math.min(end, limit), topLevel: false });
        }
        const line = contentLines[offset]!.trimStart();
        const citation = line.matchAll(IMPORT_CITATION).next().value;
        if (citation?.index === 0) {
          citations.set(index, {
            end: offset === 0 ? limit : Math.min(limit, end),
            quoteDepth,
            citation,
          });
          limit = index;
        }
      }
    }
    paragraph = token.type === "paragraph_open";
  }
  return { citations, comments, ranges, code };
}

function indexSessionImportItems(
  spans: ReturnType<typeof importSourceSpans>,
  lines: readonly string[],
  sources?: SessionImportSources,
) {
  const items = new Map<number, ImportItem>();
  const { citations, comments, ranges, code } = spans;
  let nextImport = lines.length;
  for (let start = lines.length - 1; start >= 0; start--) {
    if (code.has(start)) {
      continue;
    }
    const first = lines[start]!;
    const range = ranges.get(start);
    const span = citations.get(start);
    let marker = span
      ? markerInLine(first, span.citation, sources)
      : STANDALONE_MARKER.exec(comments.get(start)?.content ?? first);
    let end = start + 1;
    if (span) {
      const limit = span.end;
      const stop = Math.min(limit + 1, nextImport);
      for (let i = end; i < stop; i++) {
        const child = citations.get(i);
        if (
          code.has(i) ||
          (child &&
            (lines[i]!.includes(IMPORT_PREFIX) ||
              (marker && !matchesCitation(marker, child.citation, sources))))
        ) {
          break;
        }
        const comment = comments.get(i);
        if (i === limit && (!comment || comment.quoteDepth !== span.quoteDepth)) {
          break;
        }
        const line = comment?.content ?? lines[i]!;
        const next = markerInLine(line, span.citation, sources);
        if (i === limit && (!next || i !== end || !STANDALONE_MARKER.test(line))) {
          break;
        }
        if (next) {
          if (marker) {
            break;
          }
          items.delete(i);
          marker = next;
        }
        if (line.trim()) {
          end = i + 1;
        }
      }
    }
    if (marker) {
      const edited = !range?.topLevel || end > start + 1 || range.end > nextImport;
      const boundary = lines[end]?.trimEnd() === sessionImportBoundary(marker[3]!);
      if (boundary) {
        end++;
      }
      const separator = end + 1 < lines.length && /^\r?$/u.test(lines[end]!);
      items.set(start, {
        hash: marker[3]!,
        agentId: marker[1]!,
        sessionId: marker[2]!,
        source: span?.citation[2],
        edited,
        boundary,
        separator,
        lineCount: end - start + (separator ? 1 : 0),
      });
      if (span) {
        nextImport = start;
      }
    }
  }
  return items;
}

export function removeSessionImports(
  content: string,
  lines: string[],
  remove: (item: ImportItem, line: string) => boolean,
  sources?: SessionImportSources,
  preserve?: (line: string, matchedSource?: string) => boolean,
) {
  const retained = new Set<number>();
  if (!content.includes(IMPORT_PREFIX)) {
    if (preserve && /`{3}|~{3}| {4}|\t/u.test(content)) {
      return { lines, retained: importSourceSpans(content).code };
    }
    return { lines, retained };
  }
  const spans = importSourceSpans(content);
  const items = indexSessionImportItems(spans, lines, sources);
  if (!items.size) {
    return { lines, retained: spans.code };
  }
  const output: string[] = [];
  let previous: ImportItem | undefined;
  let previousEnd = 0;
  for (let index = 0; index < lines.length;) {
    const item = items.get(index);
    if (!item) {
      if (spans.code.has(index)) {
        retained.add(output.length);
      }
      const line = lines[index++]!;
      if (!/^[ \t]*\r?$/u.test(line)) {
        previous = undefined;
      }
      output.push(line);
      continue;
    }
    const removed = remove(item, lines[index]!);
    if (removed && item.boundary && previous && !previous.boundary) {
      output.splice(previousEnd, 0, sessionImportBoundary(previous.hash));
      previous.boundary = true;
    }
    let keepUntil = index;
    for (let i = index; i < index + item.lineCount; i++) {
      const line = lines[i]!;
      if (removed) {
        if (preserve?.(line, item.source)) {
          keepUntil = Math.max(
            keepUntil,
            spans.citations.get(i)?.end ?? spans.ranges.get(i)?.end ?? i + 1,
          );
        } else if (i >= keepUntil || line.includes(IMPORT_PREFIX)) {
          keepUntil = i;
          continue;
        }
      }
      retained.add(output.length);
      output.push(line);
    }
    if (!removed) {
      previous = item;
      previousEnd = output.length - Number(item.separator);
    }
    index += item.lineCount;
  }
  return { lines: output, retained };
}
