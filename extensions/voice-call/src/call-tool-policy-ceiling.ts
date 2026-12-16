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

/**
 * A call placed by a turn of a live outbound call inherits that call's originating conversation.
 * Callee turns run only while their call is live, so the placing call is one of the active calls.
 */
export function resolvePlacedCallOriginRequester(
  activeCalls: Iterable<CallRecord>,
  requesterSessionKey: string | undefined,
): string | undefined {
  if (!requesterSessionKey) {
    return undefined;
  }
  const placingCall = [...activeCalls]
    .filter((call) => call.sessionKey === requesterSessionKey)
    .toSorted((left, right) => right.startedAt - left.startedAt)
    .find((call) => readCallToolPolicyCeilingSessionKey(call));
  return placingCall ? readCallToolPolicyCeilingSessionKey(placingCall) : undefined;
}
