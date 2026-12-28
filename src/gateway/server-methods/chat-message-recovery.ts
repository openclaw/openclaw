import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { jsonUtf8Bytes } from "../../infra/json-utf8-bytes.js";
import { readChatMessageRecovery } from "../../shared/chat-history-parts.js";
import {
  augmentChatHistoryWithCanvasBlocks,
  projectChatDisplayMessages,
} from "../chat-display-projection.js";
import { MAX_PAYLOAD_BYTES } from "../payload-limits.js";

type ProjectionOptions = NonNullable<Parameters<typeof projectChatDisplayMessages>[1]>;

export function prepareChatMessageRecovery(
  message: Record<string, unknown>,
  source: Record<string, unknown>,
  options: ProjectionOptions,
  current: boolean,
) {
  const original = asOptionalRecord(message["__openclaw"]) ?? {};
  const { recovery: _recovery, ...metadata } = original;
  const clean = Object.hasOwn(original, "recovery")
    ? { ...message, __openclaw: metadata }
    : message;
  if (metadata.truncated === true) {
    return clean;
  }
  const { openclawStreamFallback: _fallback, ...safeSource } = source;
  const rows = augmentChatHistoryWithCanvasBlocks(
    projectChatDisplayMessages([safeSource], { ...options, includeCommentaryLineRanges: true }),
  );
  const segments: { itemId: unknown; end: number; startLine: unknown; endLine: unknown }[] = [];
  let end = 0;
  for (const value of rows) {
    const row = asOptionalRecord(value);
    const fallback = asOptionalRecord(row?.openclawStreamFallback);
    if (!row || fallback?.source !== "segment") {
      break;
    }
    end += Array.isArray(row.content)
      ? row.content.length
      : typeof row.content === "string"
        ? 1
        : 0;
    segments.push({
      itemId: fallback.itemId,
      end,
      startLine: fallback.startLine,
      endLine: fallback.endLine,
    });
  }
  const candidate = { ...clean, __openclaw: { ...metadata, recovery: { current, segments } } };
  const parts = readChatMessageRecovery(candidate)?.parts;
  const valid =
    parts?.length === rows.length &&
    rows.every((value, i) => {
      const row = asOptionalRecord(value);
      const content = Array.isArray(row?.content)
        ? row.content
        : [{ type: "text", text: row?.content }];
      return (
        row &&
        (i < segments.length || !row.openclawStreamFallback) &&
        isDeepStrictEqual(asOptionalRecord(parts[i])?.content, content)
      );
    });
  const recovered = valid
    ? candidate
    : current
      ? { ...clean, __openclaw: { ...metadata, recovery: { current } } }
      : clean;
  return jsonUtf8Bytes(recovered) <= MAX_PAYLOAD_BYTES - 1024 ? recovered : clean;
}
