import { asOptionalObjectRecord } from "@openclaw/normalization-core/record-coerce";
import {
  parseStandalonePlainTextToolCallBlocks as parseStandaloneRepairToolCallBlocks,
  type PlainTextToolCallBlock,
  type PlainTextToolCallParseOptions,
  type PlainTextToolCallProtectedRange,
} from "../../packages/tool-call-repair/src/index.js";

export type {
  PlainTextToolCallBlock,
  PlainTextToolCallParseOptions,
  PlainTextToolCallProtectedRange,
} from "../../packages/tool-call-repair/src/index.js";

export type PlainTextToolCallStripOptions = {
  resolveProtectedRanges?: (text: string) => readonly PlainTextToolCallProtectedRange[];
};

export function parseStandalonePlainTextToolCallBlocks(
  text: string,
  options?: PlainTextToolCallParseOptions,
): PlainTextToolCallBlock[] | null {
  return parseStandaloneRepairToolCallBlocks(text, options);
}

export { stripPlainTextToolCallBlocks } from "../../packages/tool-call-repair/src/index.js";

type ToolPayloadTextBlock = {
  type: "text";
  text: string;
};

export type ToolPayloadCarrier = {
  details?: unknown;
  content?: unknown;
};

function isToolPayloadTextBlock(block: unknown): block is ToolPayloadTextBlock {
  const record = asOptionalObjectRecord(block);
  return record?.type === "text" && typeof record.text === "string";
}

export function extractToolPayload(result: ToolPayloadCarrier | null | undefined): unknown {
  if (!result) {
    return undefined;
  }
  if (result.details !== undefined) {
    return result.details;
  }
  const textBlock = Array.isArray(result.content)
    ? result.content.find(isToolPayloadTextBlock)
    : undefined;
  const text = textBlock?.text;
  if (!text) {
    return result.content ?? result;
  }
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}
