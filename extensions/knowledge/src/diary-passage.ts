import { createHash } from "node:crypto";
import { REMEMBER_EXCERPT_MAX_BYTES } from "./remember-contract.js";

export type DiaryPosition = {
  sha256: string;
  start: number;
  end: number;
  startLine: number;
  endLine: number;
  uniqueQuote: boolean;
  heading: string;
  context: string;
  offset: number;
  coversHeading: boolean;
  coversDiary: boolean;
};

function diaryMarker(line: string, anchor = ""): string | undefined {
  const text = line.trimEnd();
  if (text === "---" || /^<!-- openclaw:dreaming:diary:(?:start|end) -->$/.test(text)) {
    return "";
  }
  if (
    (!anchor.startsWith("*") && /^#{1,6}[ \t]+\S/.test(text)) ||
    /^\*(?:[A-Z][a-z]+ \d{1,2}, \d{4}|\d{4}-\d{2}-\d{2})(?:,? [^*]+)?\*$/.test(text)
  ) {
    return text;
  }
  return undefined;
}

export class DiaryLines {
  private tail: Buffer = Buffer.alloc(0);
  private anchor = "";
  private entry = 0;
  private number = 1;
  private lineStart = true;
  private first = true;
  private afterDivider = false;

  *read(chunk?: Uint8Array) {
    const input = chunk && Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const bytes = input
      ? this.tail.length
        ? Buffer.concat([this.tail, input])
        : input
      : this.tail;
    let from = 0;
    while (from < bytes.length) {
      const newline = bytes.indexOf(10, from);
      if (chunk && newline < 0 && bytes.length - from <= REMEMBER_EXCERPT_MAX_BYTES) {
        break;
      }
      const end = newline < 0 ? bytes.length : newline + 1;
      const part = bytes.subarray(from, end);
      const line =
        this.lineStart && part.length <= REMEMBER_EXCERPT_MAX_BYTES
          ? part.toString("utf8")
          : undefined;
      const marker =
        line === undefined
          ? undefined
          : diaryMarker(this.first ? line.replace(/^\uFEFF/u, "") : line, this.anchor);
      if (marker !== undefined) {
        if (!(this.afterDivider && marker)) {
          this.entry++;
        }
        this.anchor = marker;
        this.afterDivider = marker === "";
      } else if (line === undefined || line.trim()) {
        this.afterDivider = false;
      }
      yield {
        bytes: part,
        anchor: this.anchor,
        entry: this.entry,
        number: this.number,
        prose: marker === undefined && (line === undefined || Boolean(line.trim())),
      };
      this.first = false;
      this.lineStart = newline >= 0;
      this.number += Number(this.lineStart);
      from = end;
    }
    this.tail = Buffer.from(bytes.subarray(from));
  }
}

export function diaryHeading(anchor: string) {
  return (
    (anchor.length > 1000 ? createHash("sha256").update(anchor).digest("hex") : anchor) ||
    "DREAMS.md"
  );
}
