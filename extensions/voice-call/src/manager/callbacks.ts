import type { VoiceCallConfig } from "../config.js";
import type { CallRecord } from "../types.js";
import type { CallManagerContext } from "./context.js";
import { getCallHistoryFromStore, MAX_CALL_RECORD_EVENTS } from "./store.js";

type CallbackContext = Pick<
  CallManagerContext,
  "config" | "storePath" | "stateRuntime" | "activeCalls"
>;

export function callbacksAdmitted(config: VoiceCallConfig): boolean {
  return (
    config.realtime.enabled && config.inboundPolicy === "allowlist" && config.callbacks.enabled
  );
}

export async function findRecentOutboundCallback(
  ctx: CallbackContext,
  from?: string,
): Promise<CallRecord | undefined> {
  if (!callbacksAdmitted(ctx.config) || !from || !/^\+[1-9]\d{1,14}$/.test(from)) {
    return undefined;
  }
  const history = await getCallHistoryFromStore(
    ctx.storePath,
    MAX_CALL_RECORD_EVENTS,
    ctx.stateRuntime,
  );
  const latest = new Map(history.map((call) => [call.callId, call]));
  for (const call of ctx.activeCalls.values()) {
    latest.set(call.callId, call);
  }
  const now = Date.now();
  const cutoff = now - ctx.config.callbacks.windowMinutes * 60_000;
  const match = [...latest.values()]
    .filter(
      (call) =>
        call.direction === "outbound" &&
        call.providerCallId &&
        call.to === from &&
        call.startedAt >= cutoff &&
        call.startedAt <= now,
    )
    .toSorted((a, b) => b.startedAt - a.startedAt)[0];
  if (
    match?.metadata?.requesterConsult === true &&
    typeof match.metadata.callbackAgentId === "string"
  ) {
    return {
      ...match,
      agentId: match.metadata.callbackAgentId,
    };
  }
  return match;
}

export function buildCallbackMetadata(
  original: CallRecord,
  config: VoiceCallConfig,
): NonNullable<CallRecord["metadata"]> {
  const brief = { ...config.callbacks.brief };
  return {
    callbackOfCallId: original.callId,
    ...(original.metadata?.brief ? { callbackOriginalBrief: original.metadata.brief } : {}),
    ...(original.metadata?.requesterConsult === true
      ? {
          callbackReportKey:
            original.metadata.callbackRequesterKey ?? original.metadata.requesterSessionKey,
        }
      : original.metadata?.requesterSessionKey
        ? { requesterSessionKey: original.metadata.requesterSessionKey }
        : {}),
    ...(original.metadata?.sessionCreation
      ? { sessionCreation: original.metadata.sessionCreation }
      : {}),
    initialMessage:
      config.callbacks.greeting ||
      "Hello, I can take a message for the owner. They will follow up.",
    brief,
    ...(brief.maxDurationSeconds
      ? { maxDurationSeconds: Math.min(brief.maxDurationSeconds, config.maxDurationSeconds) }
      : {}),
  };
}
