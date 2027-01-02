import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { isAssistantTextContentBlockType } from "../../shared/chat-message-content.js";

function mapText(message: Record<string, unknown>, replace: (text: string) => string) {
  const result = { ...message };
  if (typeof result.content === "string") {
    result.content = replace(result.content);
  } else if (Array.isArray(result.content)) {
    result.content = result.content.map((block: unknown) => {
      const item = asOptionalRecord(block);
      return item && isAssistantTextContentBlockType(item.type) && typeof item.text === "string"
        ? { ...item, text: replace(item.text) }
        : block;
    });
  }
  if (typeof result.text === "string") {
    result.text = replace(result.text);
  }
  return result;
}

export class HistoryMessagePieces {
  readonly id = randomUUID();
  readonly total: number;
  private readonly fields: string[] = [];

  constructor(private readonly message: Record<string, unknown>) {
    mapText(message, (text) => {
      this.fields.push(text);
      return text;
    });
    this.total = this.fields.reduce((total, text) => total + text.length, 0);
  }

  cursor(position: number) {
    return `${this.id}:${position}`;
  }

  position(cursor: string) {
    if (!cursor.startsWith(`${this.id}:`)) {
      return undefined;
    }
    const position = Number(cursor.slice(this.id.length + 1));
    return Number.isSafeInteger(position) &&
      position >= 0 &&
      position < this.total &&
      this.boundary(position)
      ? position
      : undefined;
  }

  private boundary(position: number) {
    let remaining = position;
    for (const text of this.fields) {
      if (remaining <= text.length) {
        const before = text.charCodeAt(remaining - 1);
        const after = text.charCodeAt(remaining);
        return !(before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff);
      }
      remaining -= text.length;
    }
    return false;
  }

  private slice(start: number, end: number) {
    let offset = 0;
    return mapText(this.message, (text) => {
      const value = text.slice(Math.max(0, start - offset), Math.max(0, end - offset));
      offset += text.length;
      return value;
    });
  }

  take(
    start: number,
    maxChars: number,
    fits: (message: Record<string, unknown>, end: number) => boolean,
  ) {
    let low = start + 1;
    let high = Math.min(this.total, start + maxChars);
    let accepted: { message: Record<string, unknown>; end: number } | undefined;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const end = this.boundary(middle) ? middle : middle - 1;
      const message = this.slice(start, end);
      if (end > start && fits(message, end)) {
        accepted = { message, end };
        low = middle + 1;
      } else if (end <= start) {
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return accepted;
  }
}
