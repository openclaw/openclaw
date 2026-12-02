import { jsonStringByteLengthUpToLimit } from "../infra/json-utf8-bytes.js";

/** Charge a bounded display row independently of its discarded payload. */
export const MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES = 256 * 1024;
export const TRANSCRIPT_OVERSIZED_MESSAGE_PLACEHOLDER = "[chat.history omitted: message too large]";

/** Retain bounded row identity without copying the oversized display payload. */
export function oversizedTranscriptStandIn(identity: {
  id?: string | null;
  parentId?: string | null;
  type?: string | null;
  role?: string | null;
}): Record<string, unknown> {
  // Four encoded identity fields share less than half the charged record budget.
  // Omit an oversized field whole; truncating it would invent a different identity.
  const maxFieldBytes = MAX_OVERSIZED_TRANSCRIPT_RECORD_BYTES / 8;
  const bounded = (value: string | null | undefined) =>
    value && jsonStringByteLengthUpToLimit(value, maxFieldBytes) <= maxFieldBytes
      ? value
      : undefined;
  const id = bounded(identity.id);
  const parentId = bounded(identity.parentId);
  const type = bounded(identity.type);
  return {
    ...(type ? { type } : {}),
    ...(id ? { id } : {}),
    ...(parentId ? { parentId } : {}),
    message: {
      role: bounded(identity.role) ?? "assistant",
      content: [{ type: "text", text: TRANSCRIPT_OVERSIZED_MESSAGE_PLACEHOLDER }],
      __openclaw: { truncated: true, reason: "oversized" },
    },
  };
}
