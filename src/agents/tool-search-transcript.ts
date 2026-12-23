import { isProxy } from "node:util/types";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { copyInternalToolResultState } from "../../packages/agent-core/src/internal-hooks.js";
import { markOwnedTranscriptPayload } from "../shared/transcript-payload-ownership.js";
import { conversationReadActivity } from "./knowledge-scribe-scope.js";
import { transferMcpCodeModeGuestResult } from "./mcp-content.js";
import type { AgentToolResult } from "./runtime/index.js";
import { toToolSearchJsonSafe } from "./tool-search-json.js";
import { readEncodedToolResultText } from "./tools/tool-results.js";

function freezeJsonSnapshot(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    for (const nested of value) {
      freezeJsonSnapshot(nested);
    }
  } else {
    for (const key in value) {
      if (Object.hasOwn(value, key)) {
        freezeJsonSnapshot(Reflect.get(value, key));
      }
    }
  }
  return Object.freeze(value);
}

function isEncodedTextContent(content: unknown, text: string): boolean {
  if (!Array.isArray(content) || isProxy(content) || content.length !== 1) {
    return false;
  }
  const block: unknown = Object.getOwnPropertyDescriptor(content, "0")?.value;
  if (
    !isRecord(block) ||
    isProxy(block) ||
    Object.getPrototypeOf(block) !== Object.prototype ||
    "toJSON" in block
  ) {
    return false;
  }
  const keys = Object.keys(block);
  return (
    keys.length === 2 &&
    keys[0] === "type" &&
    keys[1] === "text" &&
    Object.getOwnPropertyDescriptor(block, "type")?.value === "text" &&
    Object.getOwnPropertyDescriptor(block, "text")?.value === text
  );
}

export function snapshotToolSearchTargetTranscriptResult(
  result: AgentToolResult<unknown>,
): AgentToolResult<unknown> {
  const hasDetails = "details" in result;
  const text = readEncodedToolResultText(result);
  let atRoot = true;
  let serializeOwnEnvelope = false;
  let reusedText = false;
  const snapshot = toToolSearchJsonSafe(
    result,
    text === undefined
      ? undefined
      : function (key, value) {
          if (atRoot) {
            atRoot = false;
            serializeOwnEnvelope = value === result;
          } else if (
            serializeOwnEnvelope &&
            key === "content" &&
            this === result &&
            isEncodedTextContent(value, text)
          ) {
            reusedText = true;
            return [];
          }
          return value;
        },
  );
  if (!isRecord(snapshot)) {
    throw new Error("Tool Search target result could not be captured for transcript projection.");
  }
  if (hasDetails && !("details" in snapshot)) {
    snapshot.details =
      result.details === undefined ? undefined : toToolSearchJsonSafe(result.details);
  }
  if (reusedText) {
    snapshot.content = [{ type: "text", text }];
  }
  const target = freezeJsonSnapshot(snapshot) as AgentToolResult<unknown>;
  for (const key in snapshot) {
    const value = Object.hasOwn(snapshot, key) ? snapshot[key] : undefined;
    if (value && typeof value === "object") {
      markOwnedTranscriptPayload(value);
    }
  }
  if (isRecord(result.details) && isRecord(target.details)) {
    const read = conversationReadActivity.get(result.details);
    if (read) {
      conversationReadActivity.set(target.details, read);
    }
  }
  return transferMcpCodeModeGuestResult(result, copyInternalToolResultState(result, target));
}
