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

// A retry may rephrase the same answer more briefly. Only compare lengths
// for two copies of the same attempt, such as an interrupted and a full copy.
export function shouldUpdateSpokenResponse(
  current: string | undefined,
  incoming: string,
  currentOrder = 1,
  incomingOrder = 1,
): boolean {
  return incomingOrder === currentOrder
    ? incoming.length > (current?.length ?? 0)
    : incomingOrder > currentOrder;
}

export function readAssistantSpokenResponseOrder(message: unknown): number | undefined {
  const record = asOptionalRecord(message);
  const order =
    record?.role === "assistant"
      ? asOptionalRecord(record["__openclaw"])?.spokenResponseOrder
      : undefined;
  return typeof order === "number" && Number.isSafeInteger(order) && order > 0 ? order : undefined;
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
