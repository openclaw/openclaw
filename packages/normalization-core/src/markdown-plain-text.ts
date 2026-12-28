function stripCompletedLongOrTildeFences(text: string): string {
  if (!text.includes("````") && !text.includes("~~~")) {
    return text;
  }
  let open: { start: number; marker: string } | undefined;
  let cursor = 0;
  let output = "";
  const fenceLines = /(?:^|\n) {0,3}(`{3,}(?!`)|~{3,}(?!~))([^\r\n\u2028\u2029]*)\r?(?=\n|$)/g;
  for (const match of text.matchAll(fenceLines)) {
    const [, marker, trailing] = match;
    if (marker === undefined || trailing === undefined) {
      continue;
    }
    if (!open) {
      if (marker[0] === "`" && trailing.includes("`")) {
        continue;
      }
      open = { start: match.index, marker };
    } else if (
      marker[0] === open.marker[0] &&
      marker.length >= open.marker.length &&
      /^[ \t]*$/.test(trailing)
    ) {
      if (open.marker[0] === "~" || open.marker.length > 3) {
        output += text.slice(cursor, open.start) + " ";
        cursor = match.index + match[0].length;
      }
      open = undefined;
    }
  }
  return output + text.slice(cursor);
}

const INLINE_CODE = /(`+)(?!`)([\s\S]*?[^`])\1(?!`)/;
const INLINE_CODE_OR_NUL = new RegExp("\\0|(?<!`)" + INLINE_CODE.source, "g");
const CODE_SPAN_OR_RUN = new RegExp(INLINE_CODE.source + "|`+", "y");

type InlineRange = { start: number; end: number; kind: "code" | "destination" };
type TableRow = { raw: string[]; cells: string[] };
type TableSection = "header" | "body";

function splitTableRow(line: string, recoverDetached?: TableSection): TableRow | undefined {
  if (
    !line.includes("|") ||
    /^(?: {4}| {0,3}\t)/.test(line) ||
    /^ {0,3}(?:>|#{1,6}(?:\s|$)|(?:[-+*]|\d+[.)])\s)/.test(line)
  ) {
    return undefined;
  }
  const pipes: number[] = [];
  scanInline(line, { pipes, recoverDetached });
  const raw: string[] = [];
  let start = 0;
  for (const index of pipes) {
    raw.push(line.slice(start, index));
    start = index + 1;
  }
  raw.push(line.slice(start));
  const cells = raw.map((cell) => cell.trim());
  if (cells[0] === "") {
    cells.shift();
  }
  if (cells.at(-1) === "") {
    cells.pop();
  }
  return cells.length > 0 ? { raw, cells } : undefined;
}

function isTableDelimiter(row: TableRow | undefined) {
  return row?.cells.every((cell) => /^:?-+:?$/.test(cell));
}

function scanMultilineCode(
  lines: string[],
  resumeColumn: (
    first: number,
    column: number,
    last: number,
    closeColumn: number,
  ) => number | undefined,
) {
  let previous: BlockContext | undefined;
  let start = 0;
  const scanBlock = (end: number) => {
    if (end - start < 2) {
      return;
    }
    const block = lines.slice(start, end).join("");
    if (!block.includes("`") || !block.includes("|")) {
      return;
    }
    let index = start;
    let offset = 0;
    const lineAt = (position: number) => {
      while (index < end && offset + (lines[index]?.length ?? 0) <= position) {
        offset += lines[index++]?.length ?? 0;
      }
      return index;
    };
    scanInline(block, {
      resumeAt(open, close) {
        const first = lineAt(open);
        const column = open - offset;
        const last = lineAt(close);
        if (first === last) {
          return undefined;
        }
        const resume = resumeColumn(first, column, last, close - offset);
        return resume === undefined ? undefined : offset + resume;
      },
    });
  };
  for (const [index, line] of lines.entries()) {
    const current = readBlockLine(line, previous);
    if (current.startsBlock || current.separate) {
      scanBlock(index);
      start = current.separate ? index + 1 : index;
    }
    previous = current;
  }
  scanBlock(lines.length);
}

function collectTableRows(lines: string[]): Map<number, TableRow> {
  const result = new Map<number, TableRow>();
  const rows = lines.map((line) => splitTableRow(line));
  const rowAt = (index: number, columns: number, section: TableSection) => {
    let row = rows[index];
    const line = lines[index];
    if (row && row.cells.length < columns && line?.includes("`")) {
      const recovered = splitTableRow(line, section);
      if (recovered && recovered.cells.length <= columns) {
        row = recovered;
      }
    }
    return row && row.raw.length > 1 ? row : undefined;
  };
  const nextRow = (next: number, columns: number) => {
    if (columns > 0) {
      const body = rowAt(next, columns, "body");
      if (body) {
        return { row: body, delimiter: undefined };
      }
    }
    const delimiter = rows[next + 1];
    if (!delimiter || !isTableDelimiter(delimiter)) {
      return undefined;
    }
    const header = rowAt(next, delimiter.cells.length, "header");
    return header && header.cells.length === delimiter.cells.length
      ? { row: header, delimiter }
      : undefined;
  };
  let cursor = 0;
  let width = 0;
  const scanTo = (limit: number, mode: "admit" | "preview") => {
    let next = cursor;
    let columns = width;
    while (next < limit) {
      const entry = nextRow(next, columns);
      if (!entry) {
        columns = 0;
        next++;
        continue;
      }
      if (mode === "admit") {
        result.set(next, entry.row);
      }
      next++;
      if (entry.delimiter) {
        columns = entry.delimiter.cells.length;
        if (mode === "admit") {
          result.set(next, { raw: entry.delimiter.raw, cells: [] });
        }
        next++;
      }
    }
    if (mode === "admit") {
      cursor = next;
      width = columns;
    }
    return next === limit && next < lines.length ? nextRow(next, columns)?.row : undefined;
  };
  if (rows.some(isTableDelimiter) && lines.some((line) => line.includes("`"))) {
    scanMultilineCode(lines, (first, column, last, closeColumn) => {
      const opening = scanTo(first, "admit");
      const line = lines[last] ?? "";
      const ranges: InlineRange[] = [];
      scanInline(line, { ranges });
      const enclosing = ranges.find(({ start, end }) => start <= closeColumn && closeColumn < end);
      const inRow = enclosing && rows[last] && scanTo(last, "preview");
      if (
        enclosing &&
        ((opening && enclosing.kind === "destination") || (inRow && enclosing.start < closeColumn))
      ) {
        return enclosing.end;
      }
      if (opening && column >= (opening.raw[0]?.length ?? 0)) {
        return closeColumn;
      }
      const attached = /[^\s|\\]\\*$/.test(line.slice(0, closeColumn));
      if (!attached) {
        if (inRow && enclosing) {
          return closeColumn;
        }
        if (
          opening &&
          width > 0 &&
          rows
            .slice(first, last + 1)
            .some(
              (row) =>
                isTableDelimiter(row) ||
                (row && row.cells.length > 1 && !row.raw[0]?.trim() && !row.raw.at(-1)?.trim()),
            )
        ) {
          return closeColumn;
        }
      }
      width = 0;
      cursor = last + 1;
      return undefined;
    });
  }
  scanTo(lines.length, "admit");
  return result;
}

const QUOTE_PREFIX = /^(?: {0,3}> ?)+/;

function expandTabs(text: string, startColumn = 0): string {
  let extra = startColumn;
  return text.replace(/\t/g, (_, index: number) => {
    const width = 4 - ((index + extra) % 4);
    extra += width - 1;
    return " ".repeat(width);
  });
}

export function flattenMarkdownToPlainText(text: string): string {
  const code: string[] = [];
  const withoutFences = stripCompletedLongOrTildeFences(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/```/g, " ");
  const source = /[\r\n]/.test(withoutFences)
    ? withoutFences
    : withoutFences
        .replace(/^ {0,3}>[>\t ]*/, (prefix) => expandTabs(prefix).replace(QUOTE_PREFIX, ""))
        .replace(/^ {0,3}(?:#{1,6}|[-+*]|\d+[.)])\s+/, "");
  let flattened = stripLinks(source, {
    flatten: true,
    transformText: (part) =>
      part.replace(
        INLINE_CODE_OR_NUL,
        (_match, _run: string | undefined, literal: string | undefined) => {
          if (literal === undefined) {
            return "\0\0";
          }
          return `\0${code.push(literal) - 1}\0`;
        },
      ),
  });
  for (const marker of ["*", "_", "~"] as const) {
    flattened = stripEmphasis(flattened, marker);
  }
  return flattened
    .replace(/\0(\d*)\0/g, (_match, index: string) => (index ? (code[Number(index)] ?? "") : "\0"))
    .replace(/\s+/g, " ")
    .trim();
}

function stripEmphasis(text: string, marker: "*" | "_" | "~"): string {
  const widths: readonly (1 | 2)[] = marker === "~" ? [2] : [2, 1];
  const closers = { 1: 0, 2: 0 };
  const findCloser = (width: 1 | 2, start: number): number => {
    const delimiter = marker.repeat(width);
    let index = text.indexOf(delimiter, Math.max(start, closers[width]));
    while (index !== -1) {
      if (
        /\S/.test(text.charAt(index - 1)) &&
        (marker !== "_" || !/^[\p{L}\p{N}]/u.test(text.slice(index + width, index + width + 2)))
      ) {
        closers[width] = index;
        return index;
      }
      index = text.indexOf(delimiter, index + 1);
    }
    closers[width] = text.length;
    return -1;
  };
  let output = "";
  let cursor = 0;
  for (let index = text.indexOf(marker); index !== -1; index = text.indexOf(marker, index + 1)) {
    const previousWidth = (text.codePointAt(index - 2) ?? 0) > 0xffff ? 2 : 1;
    if (
      marker === "_" &&
      index !== 0 &&
      (index === cursor || /[\p{L}\p{N}]/u.test(text.slice(index - previousWidth, index)))
    ) {
      continue;
    }
    for (const width of widths) {
      const start = index + width;
      if (!text.startsWith(marker.repeat(width), index) || !/\S/.test(text.charAt(start))) {
        continue;
      }
      const end = findCloser(width, start + 1);
      if (end !== -1) {
        output += text.slice(cursor, index) + text.slice(start, end);
        cursor = end + width;
        index = cursor - 1;
        break;
      }
    }
  }
  return output + text.slice(cursor);
}

const ASCII_WHITESPACE = /[\t\n\v\f\r ]/;

function isAsciiSpaceOrControl(char: string): boolean {
  return char <= " " || char === "\x7f";
}

function matchParens(text: string): Map<number, number> {
  const closers = new Map<number, number>();
  const parens: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (isAsciiSpaceOrControl(char)) {
      parens.length = 0;
    } else if (char === "(") {
      parens.push(index);
    } else if (char === ")") {
      const opener = parens.pop();
      if (opener !== undefined) {
        closers.set(opener, index);
      }
    }
  }
  return closers;
}

const TITLE_CLOSERS: Record<string, string> = { '"': '"', "'": "'", "(": ")" };

function skipSpaces(text: string, start: number): number {
  let index = start;
  while (index < text.length && ASCII_WHITESPACE.test(text.charAt(index))) {
    index += 1;
  }
  return index;
}

function findDestinationEnd(
  text: string,
  open: number,
  parenClosers: Map<number, number>,
): number | undefined {
  let index = skipSpaces(text, open + 1);
  if (text.charAt(index) === "<") {
    index += 1;
    while (index < text.length && !"<>\n".includes(text.charAt(index))) {
      index += text.charAt(index) === "\\" ? 2 : 1;
    }
    if (text.charAt(index) !== ">") {
      return undefined;
    }
    index += 1;
  } else {
    while (
      index < text.length &&
      text.charAt(index) !== ")" &&
      !isAsciiSpaceOrControl(text.charAt(index))
    ) {
      if (text.charAt(index) === "(") {
        const closer = parenClosers.get(index);
        if (closer === undefined) {
          return undefined;
        }
        index = closer + 1;
      } else {
        index += text.charAt(index) === "\\" ? 2 : 1;
      }
    }
  }
  const titleStart = skipSpaces(text, index);
  const titleCloser = TITLE_CLOSERS[text.charAt(titleStart)];
  if (titleStart > index && titleCloser) {
    index = titleStart + 1;
    while (index < text.length && text.charAt(index) !== titleCloser) {
      if (titleCloser === ")" && text.charAt(index) === "(") {
        return undefined;
      }
      index += text.charAt(index) === "\\" ? 2 : 1;
    }
    index = skipSpaces(text, index + 1);
  } else {
    index = titleStart;
  }
  return text.charAt(index) === ")" ? index : undefined;
}

type LinkOptions = { images?: "label" | "omit"; transformText?: (text: string) => string };

type Container = "quote" | number;
type BlockContext = {
  containers: Container[];
  separate: boolean;
  emptyItem?: boolean;
  indented?: boolean;
};
const CONTAINER = /( *)(?:(> ?)|(?:[-+*]|(\d{1,9})[.)])(?:[ \t]+|(?=[\r\n]|$)))/y;
const HEADING = /^ {0,3}(?:#{1,6}(?:[ \t]+|$)|-$)/;
const BLOCK_DIVIDER = /^ {0,3}(?:=+|-+|([-*_])(?:[ \t]*\1){2,})$/;

function readBlockLine(line: string, previous: BlockContext | undefined) {
  const parents = previous?.containers;
  const expanded = line.replace(/^[> \t]+/, (prefix) => expandTabs(prefix));
  const containers: Container[] = [];
  let offset = 0;
  let quoteStart = 0;
  let startsBlock = !parents;
  while (offset < expanded.length) {
    const parent = startsBlock ? undefined : parents?.[containers.length];
    if (typeof parent === "number" && expanded.startsWith(" ".repeat(parent), offset)) {
      containers.push(parent);
      offset += parent;
      continue;
    }
    CONTAINER.lastIndex = offset;
    const marker = CONTAINER.exec(expanded);
    if (!marker) {
      break;
    }
    const [, indent = "", quote, ordinal] = marker;
    if (indent.length >= 4) {
      break;
    }
    if (quote) {
      startsBlock ||= parent !== "quote";
      containers.push("quote");
      quoteStart = offset;
    } else {
      const rest = expanded.slice(CONTAINER.lastIndex);
      const emptyItem = !rest.trim();
      if (
        !startsBlock &&
        !previous?.separate &&
        !previous?.indented &&
        typeof parent !== "number" &&
        (Number(ordinal ?? 1) !== 1 || emptyItem)
      ) {
        break;
      }
      startsBlock = true;
      const width = expandTabs(marker[0], offset - quoteStart).length;
      const markerWidth = marker[0].trimEnd().length;
      if (emptyItem || width - markerWidth > 4) {
        containers.push(markerWidth + 1);
        return {
          content: emptyItem ? rest : "    " + rest,
          containers,
          startsBlock,
          separate: true,
          emptyItem,
        };
      }
      containers.push(width);
    }
    offset = CONTAINER.lastIndex;
  }
  const content = offset === 0 ? line : expanded.slice(offset);
  const body = content.trimEnd();
  const heading = HEADING.exec(body);
  const separate = !body || Boolean(heading) || BLOCK_DIVIDER.test(body);
  if (!body && !startsBlock && parents) {
    const depth = previous?.emptyItem ? parents.length - 1 : parents.length;
    containers.length = Math.min(containers.length, depth);
    for (const parent of parents.slice(containers.length, depth)) {
      if (parent === "quote") {
        break;
      }
      containers.push(parent);
    }
  }
  startsBlock ||= Boolean(previous?.separate);
  return {
    content: heading ? content.slice(heading[0].length) : content,
    containers: !startsBlock && !separate && parents ? parents : containers,
    indented: (startsBlock || previous?.indented) && expanded.startsWith("    ", offset),
    startsBlock,
    separate,
  };
}

export function stripInlineLinks(text: string, options: LinkOptions = {}): string {
  return stripLinks(text, options);
}

function flattenCells(cells: string[]): string {
  return cells.join(" ").replace(/\\\|/g, "|");
}

function stripLinks(text: string, options: LinkOptions & { flatten?: boolean }): string {
  if ((!options.flatten && !text.includes("`")) || !/[\r\n]/.test(text)) {
    return stripLinksInBlock(text, options);
  }

  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/);
  const tableRows = text.includes("|") ? collectTableRows(lines) : undefined;
  let output = "";
  let block = "";
  let previous: BlockContext | undefined;
  for (const [index, line] of lines.entries()) {
    const table = tableRows?.get(index);
    const current = readBlockLine(line, previous);
    if (block && (table || current.separate || current.startsBlock)) {
      output += stripLinksInBlock(block, options);
      block = "";
    }
    previous = table ? undefined : current;
    if (table) {
      const cells = options.flatten ? table.cells : table.raw;
      const parts = cells.map((part) => stripLinksInBlock(part, options));
      output += options.flatten ? flattenCells(parts) + "\n" : parts.join("|");
    } else if (current.separate) {
      output += stripLinksInBlock(options.flatten ? current.content : line, options);
    } else {
      block += options.flatten ? current.content : line;
    }
  }
  return output + (block ? stripLinksInBlock(block, options) : "");
}

function endsTableCell(text: string, offset: number): boolean {
  const next = skipSpaces(text, offset);
  return next === text.length || text[next] === "|";
}

function crossesTableCells(text: string, span: RegExpExecArray, section: TableSection): boolean {
  const [match, run, literal] = span;
  if (!run || !literal || !/^\s+\|/.test(literal)) {
    return false;
  }
  let before = span.index;
  while (before > 0 && ASCII_WHITESPACE.test(text.charAt(before - 1))) {
    before--;
  }
  if (before === 0 || before === span.index || text[before - 1] === "|") {
    return false;
  }
  const end = span.index + match.length;
  if (/^[|\s]+$/.test(literal)) {
    CODE_SPAN_OR_RUN.lastIndex = end - run.length;
    const adjacent = CODE_SPAN_OR_RUN.exec(text)?.[2];
    return (
      adjacent !== undefined &&
      /^[^|\s]/.test(adjacent) &&
      /[^|\s]$/.test(adjacent) &&
      endsTableCell(text, CODE_SPAN_OR_RUN.lastIndex)
    );
  }
  if (!/[^|\s]\s+$/.test(literal) || !literal.includes("](") || !endsTableCell(text, end)) {
    return false;
  }
  const cell = literal.slice(literal.indexOf("|") + 1).trim();
  const [opening, closing] = scanInline(cell, {}).entries();
  return (
    opening?.[0] === 0 &&
    closing !== undefined &&
    (closing[1] === cell.length || (section === "header" && endsTableCell(cell, closing[1])))
  );
}

function scanInline(
  text: string,
  options: LinkOptions & {
    pipes?: number[];
    recoverDetached?: TableSection;
    ranges?: InlineRange[];
    resumeAt?: (open: number, close: number) => number | undefined;
  },
): Map<number, number> {
  const { pipes, recoverDetached } = options;
  const skips = new Map<number, number>();
  const parenClosers = matchParens(text);
  const brackets: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (char === "`") {
      CODE_SPAN_OR_RUN.lastIndex = index;
      const span = CODE_SPAN_OR_RUN.exec(text);
      if (span) {
        const [match, run] = span;
        const close = run ? index + match.length - run.length : undefined;
        if (close !== undefined) {
          const resume = options.resumeAt?.(index, close);
          if (resume !== undefined) {
            index = resume - 1;
            continue;
          }
          options.ranges?.push({ start: index, end: index + match.length, kind: "code" });
        }
        const detached = recoverDetached && run && crossesTableCells(text, span, recoverDetached);
        index += (detached ? run : match).length - 1;
      }
    } else if (char === "|") {
      pipes?.push(index);
    } else if (char === "[") {
      brackets.push(index);
    } else if (char === "]") {
      const opener = brackets.pop();
      if (opener === undefined || text.charAt(index + 1) !== "(") {
        continue;
      }
      const end = findDestinationEnd(text, index + 1, parenClosers);
      if (end === undefined) {
        continue;
      }
      options.ranges?.push({ start: index + 1, end, kind: "destination" });
      if (pipes) {
        while ((pipes.at(-1) ?? -1) > opener) {
          pipes.pop();
        }
        index = end;
        continue;
      }
      let isImage = text.charAt(opener - 1) === "!";
      if (isImage) {
        for (let backslash = opener - 2; text.charAt(backslash) === "\\"; backslash -= 1) {
          isImage = !isImage;
        }
      }
      if (isImage && options.images === "omit") {
        skips.set(opener - 1, end + 1);
      } else if (isImage || opener + 1 < index) {
        skips.set(isImage ? opener - 1 : opener, opener + 1);
        skips.set(index, end + 1);
      }
      index = end;
    }
  }
  return skips;
}

function stripLinksInBlock(text: string, options: LinkOptions): string {
  const skips = scanInline(text, options);
  if (skips.size === 0) {
    return options.transformText?.(text) ?? text;
  }
  let output = "";
  let cursor = 0;
  for (let index = 0; index < text.length; index += 1) {
    const end = skips.get(index);
    if (end !== undefined) {
      const part = text.slice(cursor, index);
      output += options.transformText?.(part) ?? part;
      cursor = end;
      index = end - 1;
    }
  }
  const tail = text.slice(cursor);
  return output + (options.transformText?.(tail) ?? tail);
}
