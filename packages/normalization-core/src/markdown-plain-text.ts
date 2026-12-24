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

function splitTableRow(line: string): string[] | undefined {
  if (
    !line.includes("|") ||
    /^(?: {4}| {0,3}\t)/.test(line) ||
    /^ {0,3}(?:>|#{1,6}(?:\s|$)|(?:[-+*]|\d+[.)])\s)/.test(line)
  ) {
    return undefined;
  }
  const cells: string[] = [];
  let start = 0;
  for (let index = 0; index < line.length; index += 1) {
    if (line[index] === "\\") {
      index += 1;
    } else if (line[index] === "|") {
      cells.push(line.slice(start, index).trim());
      start = index + 1;
    }
  }
  if (cells.length === 0) {
    return undefined;
  }
  cells.push(line.slice(start).trim());
  if (cells[0] === "") {
    cells.shift();
  }
  if (cells.at(-1) === "") {
    cells.pop();
  }
  return cells.length > 0 ? cells : undefined;
}

function visitTableRows(lines: string[], visit: (index: number, cells: string[]) => void): void {
  const rows = lines.map(splitTableRow);
  for (let index = 0; index < lines.length - 1; index += 1) {
    const header = rows[index];
    const delimiter = rows[index + 1];
    if (
      !header ||
      !delimiter ||
      header.length !== delimiter.length ||
      !delimiter.every((cell) => /^:?-+:?$/.test(cell))
    ) {
      continue;
    }
    visit(index, header);
    visit(++index, []);
    for (let row = rows[index + 1]; row; row = rows[index + 1]) {
      visit(++index, row);
    }
  }
}

function stripTables(text: string): string {
  if (!text.includes("|")) {
    return text;
  }
  const lines = text.split("\n");
  visitTableRows(lines, (index, cells) => {
    lines[index] = cells.join(" ").replace(/\\\|/g, "|");
  });
  return lines.join("\n");
}

const INLINE_CODE = /(`+)(?!`)([\s\S]*?[^`])\1(?!`)/;
const INLINE_CODE_OR_NUL = new RegExp("\\0|(?<!`)" + INLINE_CODE.source, "g");

export function flattenMarkdownToPlainText(text: string): string {
  const code: string[] = [];
  const withoutFences = stripCompletedLongOrTildeFences(text)
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/```/g, " ");
  const withoutCode = stripInlineLinks(withoutFences, {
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
  let flattened = stripTables(withoutCode)
    .replace(/^[\t ]{0,3}(?:>[\t ]*)+/gm, "")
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
const TABLE_CELL = /(?:\\.|[^\\|`]|`+[^\s`[\]]+`+|`+)+/g;

export function stripInlineLinks(text: string, options: LinkOptions = {}): string {
  if (!text.includes("`") || !/[\r\n]/.test(text)) {
    return stripLinksInBlock(text, options);
  }

  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/);
  const tableRows = new Set<number>();
  if (text.includes("|")) {
    visitTableRows(lines, (index) => tableRows.add(index));
  }
  let output = "";
  let block = "";
  let quoteDepth = 0;
  let listIndent = 0;
  for (const [index, line] of lines.entries()) {
    const quote = /^(?: {0,3}>[ \t]?)+/.exec(line)?.[0] ?? "";
    const depth = quote.replace(/[ \t]/g, "").length;
    const content = line.slice(quote.length).trimEnd();
    const body = content.trimStart();
    const indent = content.slice(0, content.length - body.length).replace(/\t/g, "    ").length;
    const canInterrupt = !block || indent < listIndent + 4;
    const item = canInterrupt ? LIST_ITEM.exec(body) : null;
    const startsItem =
      item && (indent < listIndent || (item[0].length < body.length && Number(item[1] ?? 1) === 1));
    const table = tableRows.has(index);
    const separate =
      table || !body || (canInterrupt && (HEADING.test(body) || BLOCK_DIVIDER.test(body)));
    const startsQuote = depth > quoteDepth || (canInterrupt && body.startsWith(">"));
    if (block && (separate || startsQuote || startsItem)) {
      output += stripLinksInBlock(block, options);
      block = "";
    }
    if (!block) {
      quoteDepth = depth;
      listIndent = item && !separate ? indent + item[0].length : 0;
    }
    if (separate) {
      output += table
        ? line.replace(TABLE_CELL, (part) => stripLinksInBlock(part, options))
        : stripLinksInBlock(line, options);
    } else {
      block += line;
    }
  }
  return output + (block ? stripLinksInBlock(block, options) : "");
}

function stripLinksInBlock(text: string, options: LinkOptions): string {
  const skips = new Map<number, number>();
  const parenClosers = matchParens(text);
  const brackets: number[] = [];
  const codeSpanOrRun = new RegExp(INLINE_CODE.source + "|`+", "y");
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (char === "`") {
      codeSpanOrRun.lastIndex = index;
      if (codeSpanOrRun.test(text)) {
        index = codeSpanOrRun.lastIndex - 1;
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
