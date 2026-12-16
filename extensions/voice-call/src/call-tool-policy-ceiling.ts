import type { CallRecord } from "./types.js";

type CallLookup = {
  getActiveCalls(): CallRecord[];
  getCallHistory(limit?: number): Promise<CallRecord[]>;
};

function readRequester(call: Pick<CallRecord, "metadata">): string | undefined {
  const requester = call.metadata?.requesterSessionKey;
  return typeof requester === "string" && requester.trim() ? requester.trim() : undefined;
}

export async function resolveCallToolPolicyCeilingSessionKey(
  manager: CallLookup,
  call: CallRecord,
): Promise<string | undefined> {
  // Callbacks copy the original requester but are inbound calls; they keep today's policy.
  let requester = call.direction === "inbound" ? undefined : readRequester(call);
  const seen = new Set([call.callId]);
  let placedAt = call.startedAt;
  let history: CallRecord[] | undefined;
  while (requester) {
    const sessionKey: string = requester;
    const isPlacer = (candidate: CallRecord) =>
      !seen.has(candidate.callId) &&
      candidate.sessionKey === sessionKey &&
      candidate.startedAt <= placedAt &&
      readRequester(candidate) !== undefined;
    const latest = (calls: CallRecord[]) =>
      calls.filter(isPlacer).toSorted((left, right) => right.startedAt - left.startedAt)[0];
    const placer: CallRecord | undefined =
      latest(manager.getActiveCalls()) ?? latest((history ??= await manager.getCallHistory()));
    if (!placer) {
      return sessionKey;
    }
    seen.add(placer.callId);
    placedAt = placer.startedAt;
    requester = readRequester(placer);
  }
  return undefined;
}
