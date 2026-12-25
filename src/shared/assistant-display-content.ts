import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { AssistantMessage } from "../llm/types.js";

export const ASSISTANT_DISPLAY_CONTENT_FIELD = "openclawDisplayContent";

type AssistantModelContentBlock = AssistantMessage["content"][number];

function isAssistantModelContentBlock(value: unknown): value is AssistantModelContentBlock {
  const block = asOptionalRecord(value);
  if (!block) {
    return false;
  }
  if (block.type === "text") {
    return typeof block.text === "string";
  }
  if (block.type === "thinking") {
    return typeof block.thinking === "string";
  }
  return (
    block.type === "toolCall" &&
    typeof block.id === "string" &&
    typeof block.name === "string" &&
    asOptionalRecord(block.arguments) !== undefined
  );
}

export function retainAssistantModelContent(
  blocks: readonly unknown[],
): AssistantMessage["content"] {
  return blocks.filter(isAssistantModelContentBlock).map((block) => Object.assign({}, block));
}

// A verified answer can receive a partial readback on interruption and the
// complete one later. Writes and UI refreshes may finish in either order.
export function shouldUpdateSpokenResponse(current: string | undefined, incoming: string): boolean {
  return incoming.length > (current?.length ?? 0);
}

export function readAssistantSpokenResponse(message: unknown): string | undefined {
  const record = asOptionalRecord(message);
  return record?.role === "assistant"
    ? normalizeOptionalString(asOptionalRecord(record["__openclaw"])?.spokenResponse)
    : undefined;
}

export function readAssistantDisplayContent(message: unknown): Record<string, unknown>[] {
  const record = asOptionalRecord(message);
  if (!record) {
    return [];
  }
  const display = record[ASSISTANT_DISPLAY_CONTENT_FIELD];
  const content = Array.isArray(display) ? display : record.content;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

export function projectAssistantDisplayContent(
  message: Record<string, unknown>,
): Record<string, unknown> {
  const display = message[ASSISTANT_DISPLAY_CONTENT_FIELD];
  if (message.role !== "assistant" || !Array.isArray(display)) {
    return message;
  }
  const { [ASSISTANT_DISPLAY_CONTENT_FIELD]: _, ...rest } = message;
  return { ...rest, content: display };
}
