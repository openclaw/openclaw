import { isUtf8 } from "node:buffer";

const systemdEscapes = new Map<string, string>([
  ["a", "\u0007"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
  ["v", "\v"],
  ["\\", "\\"],
  ['"', '"'],
  ["'", "'"],
  ["s", " "],
]);

const systemdByteEscapeRe = /\\(?:x(?!00)([0-9a-fA-F]{2})|(?!000)([0-3][0-7]{2}))/y;
const systemdUnicodeEscapeRe = /\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8}))/y;

function decodePendingSystemdBytes(entries: ReadonlyArray<{ raw: string; byte: number }>): string {
  let text = "";
  for (let index = 0; index < entries.length;) {
    const first = entries[index]!.byte;
    if (first < 0x80) {
      text += String.fromCharCode(first);
      index++;
      continue;
    }
    const width =
      first >= 0xc2 && first <= 0xdf
        ? 2
        : first >= 0xe0 && first <= 0xef
          ? 3
          : first >= 0xf0 && first <= 0xf4
            ? 4
            : 0;
    if (width > 0 && index + width <= entries.length) {
      const bytes = Buffer.from(entries.slice(index, index + width).map((entry) => entry.byte));
      if (isUtf8(bytes)) {
        text += bytes.toString();
        index += width;
        continue;
      }
    }
    text += entries[index]!.raw;
    index++;
  }
  return text;
}

function decodeSystemdUnicodeEscape(
  value: string,
  start: number,
): { text: string; end: number } | null {
  systemdUnicodeEscapeRe.lastIndex = start;
  const match = systemdUnicodeEscapeRe.exec(value);
  if (!match) {
    return null;
  }
  const isWide = match[2] !== undefined;
  const codePoint = Number.parseInt(match[1] ?? match[2]!, 16);
  const valid =
    codePoint > 0 &&
    codePoint <= 0x10ffff &&
    (codePoint < 0xd800 || codePoint > 0xdfff) &&
    (!isWide || ((codePoint < 0xfdd0 || codePoint > 0xfdef) && (codePoint & 0xffff) < 0xfffe));
  return valid
    ? { text: String.fromCodePoint(codePoint), end: systemdUnicodeEscapeRe.lastIndex }
    : null;
}

type ArgSplitEscapeMode = "none" | "backslash" | "backslash-c-unescape" | "backslash-quote-only";
type ArgSplitQuoteChar = '"' | "'";
type ArgSplitQuoteStart = "anywhere" | "item-start";

export type SplitArgToken = {
  raw: string;
  value: string;
};

export function scanArgsPreservingQuotes(
  value: string,
  options?: {
    escapeMode?: ArgSplitEscapeMode;
    quoteChars?: readonly ArgSplitQuoteChar[];
    quoteStart?: ArgSplitQuoteStart;
  },
): SplitArgToken[] {
  const args: SplitArgToken[] = [];
  let current: string | null = null;
  let tokenStart = -1;
  let quoteChar: ArgSplitQuoteChar | null = null;
  const pendingBytes: Array<{ raw: string; byte: number }> = [];
  const escapeMode = options?.escapeMode ?? "none";
  const cUnescape = escapeMode === "backslash-c-unescape";
  const quoteChars = new Set<ArgSplitQuoteChar>(options?.quoteChars ?? ['"']);
  const quoteStart = options?.quoteStart ?? "anywhere";
  const isSeparator = (char: string) =>
    cUnescape ? char === " " || char === "\t" || char === "\n" || char === "\r" : /\s/.test(char);
  const flushPendingBytes = () => {
    if (pendingBytes.length > 0) {
      current = (current ?? "") + decodePendingSystemdBytes(pendingBytes);
      pendingBytes.length = 0;
    }
  };

  for (let i = 0; i < value.length; i++) {
    const char = value.charAt(i);
    if (
      char === "\\" &&
      (escapeMode === "backslash" ||
        cUnescape ||
        (escapeMode === "backslash-quote-only" && value[i + 1] === '"'))
    ) {
      if (i + 1 < value.length) {
        const atWordStart = current === null;
        if (current === null) {
          current = "";
          tokenStart = i;
        }
        const next = value.charAt(i + 1);
        if (cUnescape) {
          if (
            atWordStart &&
            !quoteChar &&
            next === ";" &&
            (i + 2 === value.length || isSeparator(value.charAt(i + 2)))
          ) {
            current += ";";
            i++;
            continue;
          }
          if (next === "x" || (next >= "0" && next <= "3")) {
            systemdByteEscapeRe.lastIndex = i;
            const match = systemdByteEscapeRe.exec(value);
            if (match) {
              const byte = match[1] ? Number.parseInt(match[1], 16) : Number.parseInt(match[2]!, 8);
              pendingBytes.push({ raw: match[0], byte });
              i = systemdByteEscapeRe.lastIndex - 1;
              continue;
            }
          }
          flushPendingBytes();
          if (next === "u" || next === "U") {
            const decoded = decodeSystemdUnicodeEscape(value, i);
            if (decoded) {
              current += decoded.text;
              i = decoded.end - 1;
              continue;
            }
          }
          current += systemdEscapes.get(next) ?? `\\${next}`;
        } else {
          current += next;
        }
        i++;
      } else if (cUnescape) {
        if (current === null) {
          current = "";
          tokenStart = i;
        }
        flushPendingBytes();
        current += "\\";
      }
      continue;
    }
    if (quoteChars.has(char as ArgSplitQuoteChar)) {
      if (quoteChar === char) {
        quoteChar = null;
        continue;
      }
      if (!quoteChar && (quoteStart === "anywhere" || (!current && pendingBytes.length === 0))) {
        quoteChar = char as ArgSplitQuoteChar;
        if (current === null) {
          current = "";
          tokenStart = i;
        }
        continue;
      }
    }
    if (!quoteChar && isSeparator(char)) {
      if (current !== null) {
        flushPendingBytes();
        args.push({ raw: value.slice(tokenStart, i), value: current });
        current = null;
        tokenStart = -1;
      }
      continue;
    }
    if (current === null) {
      current = "";
      tokenStart = i;
    }
    flushPendingBytes();
    current += char;
  }
  if (current !== null) {
    flushPendingBytes();
    args.push({ raw: value.slice(tokenStart), value: current });
  }
  return args;
}

export function splitArgsPreservingQuotes(
  value: string,
  options?: {
    escapeMode?: ArgSplitEscapeMode;
    quoteChars?: readonly ArgSplitQuoteChar[];
    quoteStart?: ArgSplitQuoteStart;
  },
): string[] {
  return scanArgsPreservingQuotes(value, options).map((token) => token.value);
}
