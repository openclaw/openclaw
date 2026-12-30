import { parseNonNegativeByteSize } from "../config/byte-size.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";

export const BOUNDED_CONTEXT_NOTICE =
  "⚠️ Continuing with bounded recent context. Older history outside that window is omitted for this turn; resend any earlier details needed for your request. Full history remains saved.";

export function resolveMaxActiveTranscriptBytes(cfg?: OpenClawConfig): number | undefined {
  const parsed = parseNonNegativeByteSize(
    cfg?.agents?.defaults?.compaction?.maxActiveTranscriptBytes,
  );
  return typeof parsed === "number" && parsed > 0 ? parsed : undefined;
}
