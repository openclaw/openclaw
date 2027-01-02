import { createSubsystemLogger } from "openclaw/plugin-sdk/runtime-env";
import { TerminalStates, type CallRecord, type EndReason } from "../types.js";
import type { CallManagerContext } from "./context.js";
import { copyCallRecord, transitionState } from "./state.js";
import { persistCallRecord } from "./store.js";
import { clearMaxDurationTimer, rejectTranscriptWaiter } from "./timers.js";

const log = createSubsystemLogger("voice-call/lifecycle");

export async function finalizeCall(params: {
  ctx: Pick<
    CallManagerContext,
    | "activeCalls"
    | "onCallUpdated"
    | "providerCallIdMap"
    | "storePath"
    | "stateRuntime"
    | "transcriptWaiters"
    | "maxDurationTimers"
    | "notifyHangupTimers"
  >;
  call: CallRecord;
  preparedCall?: CallRecord;
  endReason: EndReason;
  endedAt?: number;
  transcriptRejectReason?: string;
}): Promise<void> {
  const { ctx, call, endReason } = params;
  if (ctx.activeCalls.get(call.callId) !== call) {
    return;
  }
  if (!TerminalStates.has(call.state)) {
    const next = copyCallRecord(params.preparedCall ?? call);
    next.endedAt = params.endedAt ?? Date.now();
    next.endReason = endReason;
    transitionState(next, endReason);
    await persistCallRecord(ctx.storePath, next, ctx.stateRuntime);
    Object.assign(call, next);
    log.info(
      `[voice-call] Call finalized callId=${call.callId} providerCallId=${call.providerCallId ?? "unknown"} endReason=${endReason}`,
    );
  }

  detachCall(ctx, call, params.transcriptRejectReason ?? `Call ended: ${endReason}`);
  void ctx.onCallUpdated?.(call);
}

export function detachCall(
  ctx: Pick<
    CallManagerContext,
    | "activeCalls"
    | "providerCallIdMap"
    | "transcriptWaiters"
    | "maxDurationTimers"
    | "notifyHangupTimers"
  >,
  call: CallRecord,
  reason: string,
) {
  clearMaxDurationTimer(ctx, call.callId);
  const notifyTimer = ctx.notifyHangupTimers.get(call.callId);
  if (notifyTimer) {
    clearTimeout(notifyTimer);
    ctx.notifyHangupTimers.delete(call.callId);
  }
  rejectTranscriptWaiter(ctx, call.callId, reason);

  ctx.activeCalls.delete(call.callId);
  if (call.providerCallId && ctx.providerCallIdMap.get(call.providerCallId) === call.callId) {
    ctx.providerCallIdMap.delete(call.providerCallId);
  }
}
