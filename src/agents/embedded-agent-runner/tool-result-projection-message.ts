import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { freezeJsonSnapshot, isDeeplyFrozenPlainData } from "../../shared/immutable-data.js";
import type { AgentMessage } from "../runtime/index.js";
import type { ToolResultPromptProjection } from "./cache-ttl-checkpoint.js";
import {
  getToolResultTextBlocks,
  hashToolResultText,
  TOOL_RESULT_PROJECTION_KEY,
} from "./tool-result-projection-key.js";

function mergeProjectedToolResultMessage(
  message: AgentMessage,
  projection: ToolResultPromptProjection,
  sourceHash: string | undefined,
): AgentMessage {
  if (message.role !== "toolResult") {
    return message;
  }
  const currentContent = message.content;
  if (
    !Array.isArray(currentContent) ||
    (projection.cacheTtl && !Array.isArray(projection.content))
  ) {
    const content = projection.cacheTtl
      ? projection.content
      : projection.texts.map((text) => ({ type: "text" as const, text }));
    return { ...message, content };
  }
  if (sourceHash && hashToolResultText(message) !== sourceHash) {
    return message;
  }
  if (projection.cacheTtl) {
    return { ...message, content: projection.content };
  }
  const projectedText = projection.texts;
  const sourceTextCount = getToolResultTextBlocks(message).length;
  if (
    projectedText.length > sourceTextCount ||
    (!sourceHash && projectedText.length !== sourceTextCount)
  ) {
    return message;
  }
  let textIndex = 0;
  const mergedContent = currentContent.flatMap((block) => {
    if (!isRecord(block) || block.type !== "text") {
      return [block];
    }
    const text = projectedText[textIndex++];
    return text === undefined ? [] : [Object.assign({}, block, { text })];
  });
  return { ...message, content: mergedContent };
}

const projectedToolResults = new WeakMap<
  AgentMessage,
  WeakMap<
    object,
    {
      key: string | undefined;
      sourceHash: string | undefined;
      cacheTtl: "soft" | "hard" | undefined;
      message: AgentMessage;
    }
  >
>();

export function projectToolResultMessage(
  source: AgentMessage,
  projected: ToolResultPromptProjection,
  key: string | undefined,
  sourceHash: string | undefined,
): AgentMessage {
  const payload = projected.cacheTtl ? projected.content : projected.texts;
  const immutable =
    Array.isArray(payload) && isDeeplyFrozenPlainData(source) && isDeeplyFrozenPlainData(payload);
  let cache = immutable ? projectedToolResults.get(source) : undefined;
  const cached = cache?.get(payload);
  if (
    cached &&
    cached.key === key &&
    cached.sourceHash === sourceHash &&
    cached.cacheTtl === projected.cacheTtl
  ) {
    return cached.message;
  }
  let message = mergeProjectedToolResultMessage(source, projected, sourceHash);
  if (key && projected.cacheTtl && message !== source) {
    message = Object.assign({}, message, { [TOOL_RESULT_PROJECTION_KEY]: key });
  }
  if (immutable) {
    if (!cache) {
      cache = new WeakMap();
      projectedToolResults.set(source, cache);
    }
    cache.set(payload, {
      key,
      sourceHash,
      cacheTtl: projected.cacheTtl,
      message: freezeJsonSnapshot(message),
    });
  }
  return message;
}
