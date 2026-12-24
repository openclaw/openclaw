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

type TableRow = { raw: string[]; cells: string[] };

function crossesTableCells(line: string, start: number, span: RegExpExecArray): boolean {
  const [match, , literal] = span;
  if (!literal?.includes("|")) {
    return false;
  }
  const content = literal.trim();
  const enclosesCell = content.length > 1 && content.startsWith("|") && content.endsWith("|");
  const crossesLink = literal.includes("](") && stripLinksInBlock(literal, {}) !== literal;
  if (!enclosesCell && !crossesLink) {
    return false;
  }
  if (crossesLink && (content.startsWith("|") || content.endsWith("|"))) {
    return true;
  }
  return (
    line.slice(start, span.index).trim().length > 0 ||
    !/^\s*(?:\||$)/.test(line.slice(span.index + match.length))
  );
}

function splitTableRow(line: string): TableRow | undefined {
  if (
    !line.includes("|") ||
    /^(?: {4}| {0,3}\t)/.test(line) ||
    /^ {0,3}(?:>|#{1,6}(?:\s|$)|(?:[-+*]|\d+[.)])\s)/.test(line)
  ) {
    return undefined;
  }
  const raw: string[] = [];
  let start = 0;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === "\\") {
      index += 1;
    } else if (line[index] === "`") {
      CODE_SPAN_OR_RUN.lastIndex = index;
      const span = CODE_SPAN_OR_RUN.exec(line);
      if (span) {
        const run = span[1] && crossesTableCells(line, start, span) ? span[1] : span[0];
        index += run.length - 1;
      }
    } else if (line[index] === "|") {
      raw.push(line.slice(start, index));
      start = index + 1;
    }
  }
  if (raw.length === 0) {
    return undefined;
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

function collectTableRows(lines: string[]): Map<number, TableRow> {
  const result = new Map<number, TableRow>();
  const rows = lines.map(splitTableRow);
  for (let index = 0; index < lines.length - 1; index += 1) {
    const header = rows[index];
    const delimiter = rows[index + 1];
    if (
      !header ||
      !delimiter ||
      header.cells.length !== delimiter.cells.length ||
      !delimiter.cells.every((cell) => /^:?-+:?$/.test(cell))
    ) {
      continue;
    }
    result.set(index, header);
    result.set(++index, { raw: delimiter.raw, cells: [] });
    for (let row = rows[index + 1]; row; row = rows[index + 1]) {
      result.set(++index, row);
    }
  }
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
          const unquoted = literal.replace(/([\r\n])(?: {0,3}>[ \t]?)+/g, "$1");
          return `\0${code.push(unquoted) - 1}\0`;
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

const LIST_ITEM = /^(?:[-+*]|(\d{1,9})[.)])(?:[ \t]+|$)/;
const HEADING = /^#{1,6}(?:[ \t]|$)/;
const BLOCK_DIVIDER = /^(?:=+|-+|([-*_])(?:[ \t]*\1){2,})[ \t]*$/;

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
  let quoteDepth = 0;
  let listIndent = 0;
  for (const [index, line] of lines.entries()) {
    const expanded = line.replace(/^[> \t]+/, (prefix) => expandTabs(prefix));
    const quote = QUOTE_PREFIX.exec(expanded)?.[0] ?? "";
    const markers = quote.match(/ {0,3}> ?/g);
    const depth = markers?.length ?? 0;
    const content = expanded.slice(quote.length).trimEnd();
    const body = content.trimStart();
    const indent = content.length - body.length;
    const canInterrupt = !block || indent < listIndent + 4;
    const item = canInterrupt ? LIST_ITEM.exec(body) : null;
    const startsItem =
      item && (indent < listIndent || (item[0].length < body.length && Number(item[1] ?? 1) === 1));
    const nestedItem = startsItem && indent >= 4 && listIndent > 0 && indent >= listIndent;
    const table = tableRows?.get(index);
    const separate =
      table !== undefined ||
      !body ||
      (canInterrupt && (HEADING.test(body) || BLOCK_DIVIDER.test(body)));
    const startsQuote = depth > quoteDepth || (canInterrupt && body.startsWith(">"));
    if (block && (separate || startsQuote || startsItem)) {
      output += stripLinksInBlock(block, options);
      block = "";
    }
    if (!block) {
      quoteDepth = depth;
      listIndent = 0;
      if (item && !separate) {
        const quoteWidth = markers?.at(-1)?.length ?? 0;
        listIndent = indent + expandTabs(item[0], quoteWidth + indent).length;
      }
    }
    if (table) {
      const cells = options.flatten ? table.cells : table.raw;
      const parts = cells.map((part) => stripLinksInBlock(part, options));
      output += options.flatten ? flattenCells(parts) + "\n" : parts.join("|");
    } else if (separate) {
      output += stripLinksInBlock(line, options);
    } else {
      block += options.flatten && nestedItem ? expanded.slice(quote.length + indent) : line;
    }
  }
  return output + (block ? stripLinksInBlock(block, options) : "");
}

function stripLinksInBlock(text: string, options: LinkOptions): string {
  const skips = new Map<number, number>();
  const parenClosers = matchParens(text);
  const brackets: number[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (char === "`") {
      CODE_SPAN_OR_RUN.lastIndex = index;
      if (CODE_SPAN_OR_RUN.test(text)) {
        index = CODE_SPAN_OR_RUN.lastIndex - 1;
      }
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
