import {
  asOptionalObjectRecord,
  asOptionalRecord,
} from "@openclaw/normalization-core/record-coerce";
import { bindDictationInputPart } from "./dictation.js";

export function flattenCompletionMessagesToStringContent(messages: unknown[]): unknown[] {
  return messages.map((message) => {
    const record = asOptionalObjectRecord(message);
    const content = record?.content;
    if (!Array.isArray(content)) {
      return message;
    }
    const textParts: string[] = [];
    for (const item of content) {
      const part = asOptionalObjectRecord(item);
      if (part?.type !== "text" || typeof part.text !== "string") {
        return message;
      }
      textParts.push(part.text);
    }
    return {
      ...record,
      content: textParts.join("\n"),
    };
  });
}

export function stripCompletionMessagesToRoleContent(messages: unknown[]): unknown[] {
  return messages.map((message) => {
    const record = asOptionalRecord(message);
    if (!record) {
      return message;
    }
    const projected = {
      ...(Object.hasOwn(record, "role") ? { role: record.role } : {}),
      ...(Object.hasOwn(record, "content") ? { content: record.content } : {}),
    };
    bindDictationInputPart(record, projected);
    return projected;
  });
}
