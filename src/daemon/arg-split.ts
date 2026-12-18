import { isUtf8 } from "node:buffer";

const systemdEscapes: Record<string, string> = { s: " ", n: "\n", r: "\r", t: "\t" };

type ArgSplitEscapeMode = "none" | "backslash" | "backslash-c-unescape" | "backslash-quote-only";
type ArgSplitQuoteChar = '"' | "'";
type ArgSplitQuoteStart = "anywhere" | "item-start";

export function splitArgsPreservingQuotes(
  value: string,
  options?: {
    escapeMode?: ArgSplitEscapeMode;
    quoteChars?: readonly ArgSplitQuoteChar[];
    quoteStart?: ArgSplitQuoteStart;
  },
): string[] {
  const args: string[] = [];
  let current: string | null = null;
  let quoteChar: ArgSplitQuoteChar | null = null;
  const escapeMode = options?.escapeMode ?? "none";
  const cUnescape = escapeMode === "backslash-c-unescape";
  const quoteChars = new Set<ArgSplitQuoteChar>(options?.quoteChars ?? ['"']);
  const quoteStart = options?.quoteStart ?? "anywhere";

  for (let i = 0; i < value.length; i++) {
    const char = value.charAt(i);
    if (
      char === "\\" &&
      (escapeMode === "backslash" ||
        cUnescape ||
        (escapeMode === "backslash-quote-only" && value[i + 1] === '"'))
    ) {
      if (i + 1 < value.length) {
        const next = value.charAt(i + 1);
        current ??= "";
        if (cUnescape && next === "x") {
          const hexRun = /(?:\\x(?!00)[0-9a-fA-F]{2})+/y;
          hexRun.lastIndex = i;
          const run = hexRun.exec(value)?.[0];
          if (run) {
            const bytes = Buffer.from(run.replaceAll("\\x", ""), "hex");
            current += isUtf8(bytes) ? bytes.toString() : run;
            i = hexRun.lastIndex - 1;
            continue;
          }
        }
        current += cUnescape ? (systemdEscapes[next] ?? next) : next;
        i++;
      }
      continue;
    }
    if (quoteChars.has(char as ArgSplitQuoteChar)) {
      if (quoteChar === char) {
        quoteChar = null;
        continue;
      }
      if (!quoteChar && (quoteStart === "anywhere" || !current)) {
        quoteChar = char as ArgSplitQuoteChar;
        current ??= "";
        continue;
      }
    }
    if (!quoteChar && /\s/.test(char)) {
      if (current !== null) {
        args.push(current);
        current = null;
      }
      continue;
    }
    current = (current ?? "") + char;
  }
  if (current !== null) {
    args.push(current);
  }
  return args;
}
