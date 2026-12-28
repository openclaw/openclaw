import { readSessionMessageIdentity } from "@openclaw/gateway-client/browser";
import { asSafeIntegerInRange as integer } from "@openclaw/normalization-core/number-coercion";
import { asNonArrayRecord as record } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";

export function readChatMessageRecovery(
  row: Record<string, unknown>,
  anchor: unknown[] = [],
  phase?: (row: unknown) => string | null | undefined,
): { current: boolean; message: Record<string, unknown>; parts?: unknown[] } | undefined {
  const { recovery, ...meta } = record(row["__openclaw"]);
  const { current, segments } = record(recovery);
  const message = { ...row, __openclaw: meta };
  const result = { current: current === true, message };
  const { content, role, timestamp } = row;
  if (role !== "assistant" || !Array.isArray(content) || meta.truncated) {
    return segments === undefined ? result : undefined;
  }
  if (segments === undefined) {
    const first = record(anchor[0]);
    const last = record(anchor[1]);
    if (
      anchor.length !== 2 ||
      content.length !== 2 ||
      !record(last["__openclaw"]).truncated ||
      record(first["__openclaw"]).truncated
    ) {
      return result;
    }
    const body = first.content;
    const text = Array.isArray(body) && body.length === 1 ? record(body[0]).text : body;
    const item = normalizeOptionalString(record(first.openclawStreamFallback).itemId);
    const tail = { ...message, content: content.slice(1) };
    const matches = item && typeof text === "string" && record(content[0]).text === text;
    const final = matches && phase?.(tail) === "final_answer";
    return final ? { ...result, parts: [first, tail] } : result;
  }
  if (!Array.isArray(segments) || !segments.length) {
    return undefined;
  }
  const parts: unknown[] = [];
  const seen = new Set<string>();
  const { id, seq, transcriptPosition } = meta;
  const runId = readSessionMessageIdentity(row)?.runId ?? undefined;
  const base = { role, timestamp, __openclaw: { id, seq, transcriptPosition, runId } };
  let start = 0;
  for (const value of segments) {
    const part = record(value);
    const itemId = normalizeOptionalString(part.itemId);
    const end = integer(part.end, { min: start + 1, max: content.length });
    const startLine = integer(part.startLine, { min: 0 });
    const endLine = integer(part.endLine, { min: (startLine ?? 0) + 1 });
    const ranged = part.startLine !== undefined || part.endLine !== undefined;
    const invalid = ranged && (startLine === undefined || !endLine);
    if (!itemId || seen.has(itemId) || !end || invalid) {
      return undefined;
    }
    seen.add(itemId);
    const openclawStreamFallback = { source: "segment", itemId, startLine, endLine };
    parts.push({ ...base, content: content.slice(start, end), openclawStreamFallback });
    start = end;
  }
  if (start < content.length) {
    parts.push({ ...message, content: content.slice(start) });
  }
  return { ...result, parts };
}
