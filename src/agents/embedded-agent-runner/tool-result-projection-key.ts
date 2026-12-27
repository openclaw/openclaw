import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  isOwnedTranscriptPayload,
  retainOwnedTranscriptPayload,
} from "../../config/sessions/transcript-json.js";
import { sha256Base64Url } from "../../infra/crypto-digest.js";
import {
  freezeJsonSnapshot,
  isDeeplyFrozenPlainData,
  memoizeFrozenPlainDataProjection,
} from "../../shared/immutable-data.js";
import type { AgentMessage } from "../runtime/index.js";
import type { ToolResultPromptProjectionState } from "./session-prompt-state.js";

export const TOOL_RESULT_PROJECTION_KEY = Symbol("toolResultProjectionKey");

export function getToolResultProjectionBaseKey(message: AgentMessage): string | undefined {
  if (message.role !== "toolResult") {
    return undefined;
  }
  return toolResultBaseKey(message.toolCallId, message.timestamp);
}

function toolResultBaseKey(toolCallId: string, timestamp: number) {
  const timestampKey = typeof timestamp === "number" ? `:${timestamp}` : "";
  if (typeof toolCallId === "string" && toolCallId.length > 0) {
    return `tool:${toolCallId}${timestampKey}`;
  }
  return typeof timestamp === "number" ? `timestamp:${timestamp}` : undefined;
}

export function matchesRecordedToolResult(
  replay: AgentMessage | undefined,
  recorded: Extract<AgentMessage, { role: "toolResult" }>,
) {
  if (replay?.role !== "toolResult" || recorded.toolName !== replay.toolName) {
    return false;
  }
  const key = TOOL_RESULT_PROJECTION_KEY in replay ? replay[TOOL_RESULT_PROJECTION_KEY] : undefined;
  if (typeof key === "string" && TOOL_RESULT_PROJECTION_KEY in recorded) {
    return key === recorded[TOOL_RESULT_PROJECTION_KEY];
  }
  const base = toolResultBaseKey(recorded.toolCallId, replay.timestamp);
  return (
    (recorded.toolCallId === replay.toolCallId ||
      (typeof key === "string" && (key === base || key.startsWith(`fallback:${base}:`)))) &&
    isDeepStrictEqual(recorded.content, replay.content)
  );
}

export function getToolResultProjectionKeys(
  messages: AgentMessage[],
  projectionState: ToolResultPromptProjectionState,
): Array<string | undefined> {
  const baseKeys = messages.map((message) => getToolResultProjectionBaseKey(message));
  const baseKeyCounts = new Map<string, number>();
  for (const baseKey of baseKeys) {
    if (baseKey) {
      const count = (baseKeyCounts.get(baseKey) ?? 0) + 1;
      baseKeyCounts.set(baseKey, count);
      if (count > 1) {
        projectionState.ambiguousBaseKeys.add(baseKey);
      }
    }
  }
  const occurrences = new Map<string, number>();
  return baseKeys.map((baseKey, index) => {
    const message = messages[index];
    if (
      message &&
      TOOL_RESULT_PROJECTION_KEY in message &&
      typeof message[TOOL_RESULT_PROJECTION_KEY] === "string"
    ) {
      return message[TOOL_RESULT_PROJECTION_KEY];
    }
    if (baseKey && !projectionState.ambiguousBaseKeys.has(baseKey)) {
      return baseKey;
    }
    if (!message || message.role !== "toolResult") {
      return undefined;
    }
    // SAFETY: Imported transcript messages may carry an entry id; only a string id is accepted below.
    const messageId = (message as { id?: unknown }).id;
    const sourceIdentity =
      typeof messageId === "string" && messageId.length > 0
        ? `id:${messageId}`
        : `text:${hashToolResultText(message)}`;
    const fallbackBase = `fallback:${baseKey ?? "tool"}:${sourceIdentity}`;
    const occurrence = occurrences.get(fallbackBase) ?? 0;
    occurrences.set(fallbackBase, occurrence + 1);
    const key = `${fallbackBase}:${occurrence}`;
    const previousSource = baseKey ? projectionState.sourceHashByKey.get(baseKey) : undefined;
    if (baseKey && previousSource && previousSource === hashToolResultText(message)) {
      const replacement = projectionState.replacements.get(baseKey);
      if (replacement) {
        projectionState.replacements.set(key, replacement);
        projectionState.replacements.delete(baseKey);
      }
      projectionState.sourceHashByKey.set(key, previousSource);
      projectionState.sourceHashByKey.delete(baseKey);
      if (projectionState.frozen.delete(baseKey)) {
        projectionState.frozen.add(key);
      }
    }
    return key;
  });
}

const canonicalProjectionKeyScope = {};
const boundProjectionKeys = new WeakMap<
  AgentMessage,
  WeakMap<object, { key: string; message: AgentMessage }>
>();

export function bindToolResultPromptProjectionKeys(
  messages: AgentMessage[],
  projectionState: ToolResultPromptProjectionState,
): AgentMessage[] {
  const keys = getToolResultProjectionKeys(messages, projectionState);
  return messages.map((message, index) => {
    const key = keys[index];
    if (!key) {
      return message;
    }
    const scope =
      key === getToolResultProjectionBaseKey(message)
        ? canonicalProjectionKeyScope
        : projectionState;
    let bound = boundProjectionKeys.get(message);
    const cached = bound?.get(scope);
    if (cached?.key === key) {
      return cached.message;
    }
    const projected = Object.assign({}, message, { [TOOL_RESULT_PROJECTION_KEY]: key });
    const owned =
      isOwnedTranscriptPayload(message) && Object.getPrototypeOf(projected) === Object.prototype;
    if (owned || isDeeplyFrozenPlainData(message)) {
      if (owned) {
        retainOwnedTranscriptPayload(Object.freeze(projected));
      } else {
        freezeJsonSnapshot(projected);
      }
      if (!bound) {
        bound = new WeakMap();
        boundProjectionKeys.set(message, bound);
      }
      bound.set(scope, { key, message: projected });
    }
    return projected;
  });
}

export function getToolResultTextBlocks(message: AgentMessage): string[] {
  if (message.role !== "toolResult") {
    return [];
  }
  const content = message.content;
  return Array.isArray(content)
    ? content.flatMap((block) =>
        isRecord(block) && block.type === "text"
          ? [typeof block.text === "string" ? block.text : ""]
          : [],
      )
    : [];
}

export const hashToolResultText = memoizeFrozenPlainDataProjection(
  (message: AgentMessage): string =>
    sha256Base64Url(JSON.stringify(getToolResultTextBlocks(message))),
);
