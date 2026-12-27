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

type CodeRun = { index: number; close: number | undefined };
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
  accept: (first: number, column: number, last: number, closeColumn: number) => boolean,
) {
  let parents: Container[] | undefined;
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
      acceptSpan(open, close) {
        const first = lineAt(open);
        const column = open - offset;
        const last = lineAt(close);
        return first === last || accept(first, column, last, close - offset);
      },
    });
  };
  for (const [index, line] of lines.entries()) {
    const { startsBlock, separate, containers } = readBlockLine(line, parents);
    if (startsBlock || separate) {
      scanBlock(index);
      start = separate ? index + 1 : index;
      parents = separate ? undefined : containers;
    }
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
  let next = 0;
  let columns = 0;
  const nextRow = () => {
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
  const admitBefore = (limit: number) => {
    while (next < limit) {
      const entry = nextRow();
      if (!entry) {
        columns = 0;
        next++;
        continue;
      }
      result.set(next++, entry.row);
      if (entry.delimiter) {
        columns = entry.delimiter.cells.length;
        result.set(next++, { raw: entry.delimiter.raw, cells: [] });
      }
    }
  };
  if (rows.some(isTableDelimiter) && lines.some((line) => line.includes("`"))) {
    scanMultilineCode(lines, (first, column, last, closeColumn) => {
      admitBefore(first);
      const opening = next === first ? nextRow()?.row : undefined;
      if (opening && column >= (opening.raw[0]?.length ?? 0)) {
        return false;
      }
      const line = lines[last] ?? "";
      const markers: CodeRun[] = [];
      scanInline(line, { runs: markers });
      const marker = markers.find((candidate) => candidate.index === closeColumn);
      if (!marker) {
        return true;
      }
      const attached = closeColumn > 0 && !/[\s|]/.test(line.charAt(closeColumn - 1));
      if (!attached) {
        const closing = rows[last];
        if (closing && closing.raw.length > 1 && marker.close !== undefined) {
          return false;
        }
        if (
          opening &&
          columns > 0 &&
          rows
            .slice(first, last + 1)
            .some(
              (row) =>
                isTableDelimiter(row) ||
                (row && row.cells.length > 1 && !row.raw[0]?.trim() && !row.raw.at(-1)?.trim()),
            )
        ) {
          return false;
        }
      }
      columns = 0;
      next = last + 1;
      return true;
    });
  }
  admitBefore(lines.length);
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
  const withoutCode = stripLinks(withoutFences, {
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
  let flattened = withoutCode
    .replace(/^ {0,3}>[>\t ]*/gm, (prefix) => expandTabs(prefix).replace(QUOTE_PREFIX, ""))
    .replace(/^[\t ]{0,3}(?:#{1,6}|[-+*]|\d+[.)])\s+/gm, "");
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
const CONTAINER = /( *)(?:(> ?)|(?:[-+*]|(\d{1,9})[.)])(?:[ \t]+|(?=[\r\n]|$)))/y;
const HEADING = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const BLOCK_DIVIDER = /^ {0,3}(?:=+|-+|([-*_])(?:[ \t]*\1){2,})$/;

function readBlockLine(line: string, parents: Container[] | undefined) {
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
    if (quote) {
      if (indent.length >= 4) {
        break;
      }
      startsBlock ||= parent !== "quote";
      containers.push("quote");
      quoteStart = offset;
    } else {
      if (
        !startsBlock &&
        typeof parent !== "number" &&
        (indent.length >= 4 ||
          Number(ordinal ?? 1) !== 1 ||
          !expanded.slice(CONTAINER.lastIndex).trim())
      ) {
        break;
      }
      startsBlock = true;
      const width = expandTabs(marker[0], offset - quoteStart).length;
      if (width - marker[0].trimEnd().length > 4) {
        const content = "    " + expanded.slice(CONTAINER.lastIndex);
        return { content, containers, startsBlock, separate: true };
      }
      containers.push(width);
      if (indent.length >= 4) {
        break;
      }
    }
    offset = CONTAINER.lastIndex;
  }
  const content = offset === 0 ? line : expanded.slice(offset);
  const body = content.trimEnd();
  const separate = !body || HEADING.test(body) || BLOCK_DIVIDER.test(body);
  return { content, containers, startsBlock, separate };
}

export function stripInlineLinks(text: string, options: LinkOptions = {}): string {
  return stripLinks(text, options);
}

function flattenCells(cells: string[]): string {
  return cells.join(" ").replace(/\\\|/g, "|");
}

function stripLinks(text: string, options: LinkOptions & { flatten?: boolean }): string {
  if (!text.includes("`") || !/[\r\n]/.test(text)) {
    const stripped = stripLinksInBlock(text, options);
    if (!options.flatten || !stripped.includes("|") || !/[\r\n]/.test(stripped)) {
      return stripped;
    }
    const lines = stripped.split(/\r\n?|\n/);
    for (const [index, row] of collectTableRows(lines)) {
      lines[index] = flattenCells(row.cells);
    }
    return lines.join("\n");
  }

  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/);
  const tableRows = text.includes("|") ? collectTableRows(lines) : undefined;
  let output = "";
  let block = "";
  let parents: Container[] | undefined;
  for (const [index, line] of lines.entries()) {
    const table = tableRows?.get(index);
    const { content, containers, startsBlock, separate } = readBlockLine(line, parents);
    if (block && (table || separate || startsBlock)) {
      output += stripLinksInBlock(block, options);
      block = "";
    }
    parents = table || separate ? undefined : startsBlock ? containers : parents;
    if (table) {
      const cells = options.flatten ? table.cells : table.raw;
      const parts = cells.map((part) => stripLinksInBlock(part, options));
      output += options.flatten ? flattenCells(parts) + "\n" : parts.join("|");
    } else if (separate) {
      output += stripLinksInBlock(options.flatten ? content : line, options);
    } else {
      block += options.flatten ? content : line;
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
    runs?: CodeRun[];
    acceptSpan?: (open: number, close: number) => boolean;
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
        if (close !== undefined && options.acceptSpan?.(index, close) === false) {
          index = close - 1;
          continue;
        }
        options.runs?.push({ index, close });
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
