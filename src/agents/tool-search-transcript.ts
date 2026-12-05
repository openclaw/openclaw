import { isProxy } from "node:util/types";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { copyInternalToolResultState } from "../../packages/agent-core/src/internal-hooks.js";
import {
  isExternalContentFramed,
  markExternalContentFramed,
} from "../security/external-content.js";
import { markOwnedTranscriptPayload } from "../shared/transcript-payload-ownership.js";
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
    // JSON decoding owns this graph; enumerate it without a values array per object.
    for (const key in value) {
      if (Object.hasOwn(value, key)) {
        freezeJsonSnapshot(Reflect.get(value, key));
      }
    }
  }
  return Object.freeze(value);
}

// A tool can rewrite its result after jsonResult. Reuse the producer's text
// only if native serialization still reaches exactly that plain text content.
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

/** Capture a stable JSON-safe result before delayed transcript settlement. */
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
    // `details` presence selects callValue unwrapping. JSON serialization drops
    // an explicit undefined, so restore that marker before freezing the envelope.
    snapshot.details =
      result.details === undefined ? undefined : toToolSearchJsonSafe(result.details);
  }
  if (reusedText) {
    snapshot.content = [{ type: "text", text }];
  }
  if (isExternalContentFramed(result)) {
    markExternalContentFramed(snapshot);
  }
  const target = freezeJsonSnapshot(snapshot) as AgentToolResult<unknown>;
  // The envelope may retain undefined details; only its sealed JSON children are canonical.
  for (const key in snapshot) {
    const value = Object.hasOwn(snapshot, key) ? snapshot[key] : undefined;
    if (value && typeof value === "object") {
      markOwnedTranscriptPayload(value);
    }
  }
  return transferMcpCodeModeGuestResult(result, copyInternalToolResultState(result, target));
}
