import { AsyncLocalStorage } from "node:async_hooks";
import { note as clackNote } from "@clack/prompts";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { iterateGraphemes, visibleWidth } from "./ansi.js";
import { resolveNoteOutput } from "./note-output.js";
import { stylePromptTitle } from "./prompt-style.js";

const MIN_NOTE_COLUMNS = 80;
const FILE_LIKE_RE = /^[a-zA-Z0-9._-]+$/;
const suppressNotesStorage = new AsyncLocalStorage<boolean>();

function isSuppressedByEnv(value: string | undefined): boolean {
  const normalized = normalizeLowercaseStringOrEmpty(value);
  return (
    Boolean(normalized) && normalized !== "0" && normalized !== "false" && normalized !== "off"
  );
}

function wrapLine(line: string, maxWidth: number): string[] {
  if (line.trim().length === 0) {
    return [line];
  }
  const match = line.match(/^(\s*)([-*\u2022]\s+)?(.*)$/);
  const indent = match?.[1] ?? "";
  const bullet = match?.[2] ?? "";
  const content = match?.[3] ?? "";
  const firstPrefix = `${indent}${bullet}`;
  const nextPrefix = `${indent}${bullet ? " ".repeat(bullet.length) : ""}`;
  const firstWidth = Math.max(10, maxWidth - visibleWidth(firstPrefix));
  const nextWidth = Math.max(10, maxWidth - visibleWidth(nextPrefix));

  // Printable ASCII width equals length; reuse that fact for every word and candidate.
  const isPrintableAscii = /^[\u0020-\u007E]*$/.test(content);
  let wordEnd = 0;
  const lines: string[] = [];
  let current = "";
  let prefix = firstPrefix;
  let available = firstWidth;

  for (const wordMatch of content.matchAll(/\S+/g)) {
    const word = wordMatch[0];
    const whitespace = content.slice(wordEnd, wordMatch.index);
    const separator = /^ +$/.test(whitespace) ? whitespace : " ";
    wordEnd = wordMatch.index + word.length;
    if (current) {
      const candidate = `${current}${separator}${word}`;
      if ((isPrintableAscii ? candidate.length : visibleWidth(candidate)) <= available) {
        current = candidate;
        continue;
      }
      lines.push(prefix + current);
      current = "";
      prefix = nextPrefix;
      available = nextWidth;
    }

    // Preserve common file-like tokens (for example administrators_authorized_keys).
    if (
      (isPrintableAscii ? word.length : visibleWidth(word)) > available &&
      !word.includes("/") &&
      !word.includes("\\") &&
      !(word.includes("_") && FILE_LIKE_RE.test(word))
    ) {
      // Measure whole graphemes in visible columns so CJK/emoji do not overflow.
      // Keep this word's initial budget for all fragments, even when the next prefix differs.
      let currentWidth = 0;
      for (const grapheme of iterateGraphemes(word)) {
        const width = visibleWidth(grapheme);
        if (current && currentWidth + width > available) {
          lines.push(prefix + current);
          prefix = nextPrefix;
          current = "";
          currentWidth = 0;
        }
        current += grapheme;
        currentWidth += width;
      }
      lines.push(prefix + current);
      current = "";
      prefix = nextPrefix;
      available = nextWidth;
      continue;
    }
    current = word;
  }

  if (current || lines.length === 0) {
    lines.push(prefix + current);
  }

  return lines;
}

function coerceNoteMessage(message: unknown): string {
  if (typeof message === "string") {
    return message;
  }
  if (typeof message === "number" || typeof message === "boolean" || typeof message === "bigint") {
    return String(message);
  }
  if (message instanceof Error) {
    return message.message ? `${message.name}: ${message.message}` : message.name;
  }
  return "";
}

export function wrapNoteMessage(
  message: unknown,
  options: { maxWidth?: number; columns?: number } = {},
): string {
  const text = coerceNoteMessage(message);
  const columns = options.columns ?? resolveNoteColumns(process.stdout.columns);
  const maxWidth = options.maxWidth ?? Math.max(40, Math.min(88, columns - 10));
  return text
    .split(/\r\n?|[\n\u2028\u2029]/u)
    .flatMap((line) => wrapLine(line, maxWidth))
    .join("\n");
}

export function resolveNoteColumns(columns: number | undefined): number {
  if (!Number.isFinite(columns) || !columns || columns < MIN_NOTE_COLUMNS) {
    return MIN_NOTE_COLUMNS;
  }
  return columns;
}

export function resolveNoteOutputColumns(message: string, columns: number): number {
  const widestLine = message
    .split("\n")
    .reduce((max, line) => Math.max(max, visibleWidth(line)), 0);
  return Math.max(columns, widestLine + 6);
}

function createNoteOutput(output: NodeJS.WriteStream, columns: number): NodeJS.WriteStream {
  if (output.columns === columns) {
    return output;
  }
  const adaptedOutput = Object.create(output) as NodeJS.WriteStream;
  Object.defineProperty(adaptedOutput, "columns", {
    value: columns,
    configurable: true,
  });
  adaptedOutput.write = output.write.bind(output);
  return adaptedOutput;
}

function shouldSuppressNotes(): boolean {
  return (
    suppressNotesStorage.getStore() === true ||
    isSuppressedByEnv(process.env.OPENCLAW_SUPPRESS_NOTES)
  );
}

/** Preserve shell syntax and here-document delimiters when the operator copies a command. */
export function noteCommandBlock(commands: string) {
  if (!shouldSuppressNotes()) {
    resolveNoteOutput().write(`
${commands}

`);
  }
}

export function noteToStream(
  message: unknown,
  title: string | undefined,
  output: NodeJS.WriteStream,
) {
  if (shouldSuppressNotes()) {
    return;
  }
  const columns = resolveNoteColumns(output.columns);
  const wrappedMessage = wrapNoteMessage(message, { columns });
  clackNote(wrappedMessage, stylePromptTitle(title), {
    output: createNoteOutput(output, resolveNoteOutputColumns(wrappedMessage, columns)),
  });
}

export function note(message: unknown, title?: string) {
  noteToStream(message, title, resolveNoteOutput());
}

export function withSuppressedNotes<T>(callback: () => T): T {
  return suppressNotesStorage.run(true, callback);
}
