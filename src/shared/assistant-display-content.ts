import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AssistantMessage } from "../llm/types.js";
import {
  isAssistantTextContentBlockType,
  parseAssistantTextSignature,
  resolveAssistantContentPhase,
} from "./assistant-text-signature.js";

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

export function readAssistantDisplayContent(message: unknown): Record<string, unknown>[] {
  const record = asOptionalRecord(message);
  if (!record) {
    return [];
  }
  const display = record[ASSISTANT_DISPLAY_CONTENT_FIELD];
  const content = Array.isArray(display) ? display : record.content;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

export function rewriteAssistantDisplayText(
  block: Record<string, unknown>,
  text: string,
  source = block,
) {
  const { textSignature: _, ...rest } = block;
  const signature = parseAssistantTextSignature(source);
  return signature?.phase
    ? { ...rest, text, textSignature: JSON.stringify({ v: 1, ...signature }) }
    : { ...rest, text };
}

function isUnsignedText(block: unknown): block is Record<string, unknown> & { text: string } {
  return (
    isRecord(block) &&
    block.type === "text" &&
    typeof block.text === "string" &&
    block.textSignature === undefined
  );
}

function restoreFinalFragments(content: unknown, display: unknown[]) {
  if (
    !Array.isArray(content) ||
    !display.some(isUnsignedText) ||
    resolveAssistantContentPhase(display) !== "commentary"
  ) {
    return display;
  }
  const owners = new Map<string, Record<string, unknown> | undefined>();
  for (const block of content) {
    if (
      !isRecord(block) ||
      !isAssistantTextContentBlockType(block.type) ||
      typeof block.text !== "string"
    ) {
      continue;
    }
    const source =
      parseAssistantTextSignature(block)?.phase === "final_answer" && /\bMEDIA:/iu.test(block.text)
        ? block
        : undefined;
    for (const line of new Set(block.text.split(/\r?\n/u))) {
      owners.set(line, owners.has(line) ? undefined : source);
    }
  }
  return display.map((block) => {
    if (!isUnsignedText(block)) {
      return block;
    }
    const lines = block.text.split(/\r?\n/u).filter((line) => line.trim());
    const first = lines[0];
    const source = first && owners.get(first);
    if (!source || !lines.every((line) => owners.get(line) === source)) {
      return block;
    }
    return rewriteAssistantDisplayText(block, block.text, source);
  });
}

export function projectAssistantDisplayContent(
  message: Record<string, unknown>,
): Record<string, unknown> {
  const display = message[ASSISTANT_DISPLAY_CONTENT_FIELD];
  if (message.role !== "assistant" || !Array.isArray(display)) {
    return message;
  }
  const { [ASSISTANT_DISPLAY_CONTENT_FIELD]: _, ...rest } = message;
  return { ...rest, content: restoreFinalFragments(message.content, display) };
}
