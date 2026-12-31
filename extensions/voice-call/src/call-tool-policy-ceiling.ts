import type { CallRecord } from "./types.js";

function readSessionKey(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/**
 * The session whose group tool policy caps this call's agent turns: the conversation that
 * originally placed it. Inbound calls, including callbacks, keep their own policy.
 */
export function readCallToolPolicyCeilingSessionKey(
  call: Pick<CallRecord, "direction" | "metadata">,
): string | undefined {
  if (call.direction === "inbound") {
    return undefined;
  }
  return (
    readSessionKey(call.metadata?.originRequesterSessionKey) ??
    readSessionKey(call.metadata?.requesterSessionKey)
  );
}

/** Call metadata can restrict a turn, never grant owner authority. */
export function readCallOwnerCeiling(
  call: Pick<CallRecord, "direction" | "metadata">,
): false | undefined {
  return call.direction === "inbound" || call.metadata?.senderIsOwner === false ? false : undefined;
}
