import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import { buildAlreadyDeliveredToolResult } from "./forced-consults.js";
import {
  broadcastToolResultToOwner,
  clearRelayAgentToolCall,
  submitFinalProviderToolResult,
} from "./provider-results.js";
import { ensureRelayTurn, relaySessions, resolveRelayProviderToolCallId } from "./state.js";

export async function settleInjectedRelayConsult(
  runId: string,
  targetRunId: string,
): Promise<void> {
  const source = resolveClientVoiceRunBinding(runId);
  const target = resolveClientVoiceRunBinding(targetRunId);
  if (
    !target ||
    (source &&
      (source.voiceSessionId !== target.voiceSessionId ||
        source.agentId !== target.agentId ||
        source.sessionKey !== target.sessionKey))
  ) {
    return;
  }
  const session = relaySessions.get(target.voiceSessionId);
  if (!session?.runSpeech?.owns(targetRunId)) {
    return;
  }
  const slot = [...session.activeAgentToolCalls].find(
    ([, registration]) => registration.run.runId === runId && registration.isCurrent("completion"),
  );
  if (!slot) {
    return;
  }
  const [callId, registration] = slot;
  const forced = session.harness.forcedConsults.handles().find((handle) => handle.id === callId);
  const providerCalls = forced
    ? session.harness.forcedConsults.nativeCallIds(forced)
    : [resolveRelayProviderToolCallId(session, callId)];
  const epoch = session.toolResultEpoch;
  const turnId = ensureRelayTurn(session);
  const result = buildAlreadyDeliveredToolResult();
  for (const providerCallId of providerCalls) {
    await submitFinalProviderToolResult({ session, callId: providerCallId, result, silent: true });
  }
  if (
    relaySessions.get(session.id) !== session ||
    session.toolResultEpoch !== epoch ||
    !registration.isCurrent("completion")
  ) {
    return;
  }
  if (forced) {
    session.harness.forcedConsults.markDelivered(forced);
  }
  if (!session.toolCalls.markAgentCompleted([callId])) {
    return;
  }
  broadcastToolResultToOwner(session, {
    callId,
    turnId,
    result,
    final: true,
    forced: Boolean(forced),
  });
  clearRelayAgentToolCall(session, callId);
}
