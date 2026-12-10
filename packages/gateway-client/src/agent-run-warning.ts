import type { EventFrame } from "@openclaw/gateway-protocol";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";

/** A connection can receive notices for multiple runs, even in the same session. */
export function readAcceptedRunWarning(
  event: EventFrame,
  acceptedRunId?: string,
): string | undefined {
  if (event.event !== "agent" || !acceptedRunId) {
    return undefined;
  }
  const payload = asOptionalRecord(event.payload);
  if (payload?.stream !== "notice" || payload.runId !== acceptedRunId) {
    return undefined;
  }
  const data = asOptionalRecord(payload.data);
  return data?.phase === "warning" && typeof data.message === "string" ? data.message : undefined;
}
