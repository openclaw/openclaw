import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import {
  buildAlreadyDeliveredToolResult,
  submitForcedTalkRealtimeRelayToolResult,
} from "./forced-consults.js";
import {
  broadcastToolResultToOwner,
  clearRelayAgentToolCall,
  submitFinalProviderToolResult,
} from "./provider-results.js";
import { ensureRelayTurn, relaySessions } from "./state.js";

export async function settleInjectedRelayConsult(
  runId: string,
  targetRunId: string,
): Promise<void> {
  const source = resolveClientVoiceRunBinding(runId);
  const target = resolveClientVoiceRunBinding(targetRunId);
  if (
    source &&
    target &&
    (source.voiceSessionId !== target.voiceSessionId ||
      source.agentId !== target.agentId ||
      source.sessionKey !== target.sessionKey)
  ) {
    return;
  }
  const binding = target ?? source;
  if (!binding) {
    return;
  }
  const session = relaySessions.get(binding.voiceSessionId);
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
  const result = buildAlreadyDeliveredToolResult();
  if (forced) {
    await submitForcedTalkRealtimeRelayToolResult(session, forced, {
      result,
      options: { suppressResponse: true },
    });
    return;
  }
  const epoch = session.toolResultEpoch;
  const turnId = ensureRelayTurn(session);
  await submitFinalProviderToolResult({ session, callId, result, silent: true });
  if (
    relaySessions.get(session.id) !== session ||
    session.toolResultEpoch !== epoch ||
    !registration.isCurrent("completion")
  ) {
    return;
  }
  if (!session.toolCalls.markAgentCompleted([callId])) {
    return;
  }
  broadcastToolResultToOwner(session, {
    callId,
    turnId,
    result,
    final: true,
  });
  clearRelayAgentToolCall(session, callId);
}
