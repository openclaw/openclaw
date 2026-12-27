import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { onAgentEventForRun } from "../../../infra/agent-events.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { captureSessionTarget } from "../../../sessions/session-controller.lifecycle.js";
import { getRpcSourceForGateway } from "../../../sessions/session-controller.rpc-sources.js";
import {
  getAttachedBackend,
  getSessionControllerOperation,
} from "../../../sessions/session-controller.state.js";
import { onInternalSessionTranscriptUpdate } from "../../../sessions/transcript-events.js";
import { extractAssistantPhaseText } from "../../../shared/chat-message-content.js";
import {
  REALTIME_VOICE_AGENT_CONSULT_NO_ANSWER_TEXT,
  REALTIME_VOICE_AGENT_CONSULT_PROGRESS_INSTRUCTION,
} from "../../../talk/agent-consult-tool.js";
import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import { resolveOwnedActiveTalkRunTarget } from "../run-ownership.js";
import { buildAlreadyDeliveredToolResult, speakConsultReply } from "./forced-consults.js";
import { submitTalkRealtimeRelayToolResult } from "./operations.js";
import { suppressedToolResultOptions } from "./provider-results.js";
import { relaySessions, type RelaySession } from "./state.js";

async function submitRelayResult(
  session: RelaySession,
  callId: string,
  result: unknown,
  options: Parameters<typeof submitTalkRealtimeRelayToolResult>[0]["options"],
): Promise<void> {
  try {
    await submitTalkRealtimeRelayToolResult({
      relaySessionId: session.id,
      connId: session.connId,
      callId,
      result,
      options,
    });
  } catch (error) {
    session.context.logGateway.warn(
      `realtime relay steered reply was not delivered: ${formatErrorMessage(error)}`,
    );
  }
}

function findForcedConsult(session: RelaySession, callId: string) {
  return session.harness.forcedConsults.handles().find((handle) => handle.id === callId);
}

export function followSteeredRelayRun(session: RelaySession, followUpCallId?: string): void {
  const target = resolveOwnedActiveTalkRunTarget({
    clientConnId: session.connId,
    sessionTarget: session.sessionTarget,
    scope: { kind: "voice-session", voiceSessionId: session.id },
  });
  const activeRun = target && session.activeAgentRuns.get(target.runId);
  const slot = [...session.activeAgentToolCalls].find(
    ([, { run, isCurrent }]) => run === activeRun && isCurrent(),
  );
  if (followUpCallId && (!slot || slot[0] === followUpCallId)) {
    followJoinedRun(session, followUpCallId);
    return;
  }
  if (!target?.signal || !slot) {
    return;
  }
  const [callId, registration] = slot;
  const forcedConsult = findForcedConsult(session, callId);
  if (!forcedConsult && session.bridge.bridge.supportsToolResultContinuation !== true) {
    return;
  }
  session.outputOwnership.orderSpeech();
  const followUp = followUpCallId ? session.activeAgentToolCalls.get(followUpCallId) : undefined;
  if (followUp && followUpCallId) {
    followUp.awaitingSteeredAnswer = true;
  }
  const following = registration.steering;
  if (following) {
    if (followUpCallId) {
      following.add(followUpCallId);
    }
    return;
  }
  const followUps = new Set(followUpCallId ? [followUpCallId] : []);
  registration.steering = followUps;
  const { signal } = target;
  const epoch = session.toolResultEpoch;
  if (!forcedConsult && session.bridge.bridge.supportsToolResultSuppression) {
    registration.speakSteeredResult = (text, progress, sentReply) =>
      session.outputOwnership.speak(
        () => {
          speakConsultReply(session, text, undefined, progress);
          if (progress) {
            registration.onSteeredLineSent?.();
          }
        },
        () =>
          !signal.aborted &&
          session.toolResultEpoch === epoch &&
          relaySessions.get(session.id) === session,
        progress && !sentReply,
      );
  }
  const settleFollowUps = (result: unknown, audible = false) => {
    for (const id of followUps) {
      const pending = session.activeAgentToolCalls.get(id);
      if (pending) {
        delete pending.awaitingSteeredAnswer;
      }
      void submitRelayResult(
        session,
        id,
        result,
        audible
          ? undefined
          : findForcedConsult(session, id)
            ? { suppressResponse: true }
            : suppressedToolResultOptions(session),
      );
    }
    followUps.clear();
  };
  registration.onSteeredLineSent = () => settleFollowUps(buildAlreadyDeliveredToolResult());
  const deliver = (text: string, sentReply = false) => {
    if (text.trim()) {
      void submitRelayResult(
        session,
        callId,
        {
          result: text,
          instruction: REALTIME_VOICE_AGENT_CONSULT_PROGRESS_INSTRUCTION,
          ...(sentReply ? { sentReply } : {}),
        },
        { willContinue: true },
      );
    }
  };
  let cursor: { itemId?: string; text: string; start: number } | undefined;
  const flush = () => {
    if (cursor) {
      const text = cursor.text.slice(cursor.start);
      cursor.start = cursor.text.length;
      deliver(text);
    }
  };
  const unsubscribes: Array<() => void> = [];
  const onAbort = () => stop();
  const stop = (failed = false) => {
    for (const unsubscribe of unsubscribes.splice(0)) {
      unsubscribe();
    }
    signal.removeEventListener("abort", onAbort);
    if (signal.aborted && forcedConsult) {
      session.harness.forcedConsults.markCancelled(forcedConsult);
    }
    if (signal.aborted) {
      settleFollowUps({ status: "cancelled" });
    } else if (failed) {
      settleFollowUps({ result: REALTIME_VOICE_AGENT_CONSULT_NO_ANSWER_TEXT }, true);
    } else {
      settleFollowUps(buildAlreadyDeliveredToolResult());
    }
  };
  unsubscribes.push(
    onInternalSessionTranscriptUpdate(({ agentId, sessionKey, message }) => {
      const mirror = asOptionalRecord(asOptionalRecord(message)?.openclawDeliveryMirror);
      if (
        agentId === session.sessionTarget.agentId &&
        sessionKey === session.sessionTarget.canonicalKey &&
        mirror?.kind === "message-tool-source-reply" &&
        mirror.final === false
      ) {
        flush();
        deliver(extractAssistantPhaseText(message) ?? "", true);
      }
    }),
  );
  const unsubscribeEvents = onAgentEventForRun(target.runId, ({ stream, data }) => {
    if (
      !registration.isCurrent() ||
      !target.isCurrent() ||
      session.toolResultEpoch !== epoch ||
      relaySessions.get(session.id) !== session ||
      (stream === "lifecycle" && (data.phase === "end" || data.phase === "error"))
    ) {
      stop(stream === "lifecycle" && data.phase === "error");
      return;
    }
    if (stream === "assistant") {
      if (typeof data.completedText === "string" && data.completedText.trim()) {
        deliver(data.completedText);
        if (cursor) {
          cursor.start = cursor.text.length;
        }
        return;
      }
      const delta = typeof data.delta === "string" ? data.delta : undefined;
      if (typeof data.text !== "string" && delta === undefined) {
        return;
      }
      const itemId = typeof data.itemId === "string" ? data.itemId : undefined;
      if (cursor && cursor.itemId !== itemId) {
        flush();
        cursor = undefined;
      }
      const text = typeof data.text === "string" ? data.text : (cursor?.text ?? "") + delta;
      const start = cursor
        ? text.startsWith(cursor.text.slice(0, cursor.start))
          ? cursor.start
          : 0
        : delta && data.replace !== true && text.endsWith(delta)
          ? text.length - delta.length
          : 0;
      cursor = { itemId, text, start };
    } else if (stream === "item" && data.kind === "preamble" && data.phase === "end") {
      const sameItem = typeof data.itemId === "string" && cursor?.itemId === data.itemId;
      const delivered =
        sameItem && cursor && cursor.text.length > 0 && cursor.start === cursor.text.length;
      if (!sameItem) {
        flush();
      } else if (cursor) {
        cursor.start = cursor.text.length;
      }
      if (!delivered && typeof data.progressText === "string") {
        deliver(data.progressText);
        if (typeof data.itemId === "string") {
          cursor = {
            itemId: data.itemId,
            text: data.progressText,
            start: data.progressText.length,
          };
        }
      }
    } else if (
      (stream === "tool" || (stream === "item" && data.kind === "tool")) &&
      data.phase === "start"
    ) {
      flush();
    }
  });
  unsubscribes.push(unsubscribeEvents);
  signal.addEventListener("abort", onAbort, { once: true });
}

function followJoinedRun(session: RelaySession, followUpCallId: string): void {
  const followUp = session.activeAgentToolCalls.get(followUpCallId);
  if (!followUp) {
    return;
  }
  const { agentId, canonicalKey, storePath } = session.sessionTarget;
  const target = captureSessionTarget({ storeScope: storePath, sessionKey: canonicalKey, agentId });
  const operation = getSessionControllerOperation(canonicalKey, target);
  const input = getRpcSourceForGateway(
    followUp.run.runId,
    session.context.resolveGatewayContext,
    target,
  )?.input;
  const joinedRunId = operation && getAttachedBackend(operation)?.runId;
  if (
    joinedRunId &&
    (input?.consumingTurnSettlement ?? input?.claim?.operation?.ownerSettlement) ===
      operation.ownerSettlement
  ) {
    session.lateResults.join(followUp.run.runId, joinedRunId);
  }
}

export function followSteeredRelayConsult(runId: string): void {
  const binding = resolveClientVoiceRunBinding(runId);
  const session = binding && relaySessions.get(binding.voiceSessionId);
  const followUpRun = session?.activeAgentRuns.get(runId);
  if (!session || !followUpRun) {
    return;
  }
  const followUpCallId = [...session.activeAgentToolCalls].find(
    ([, { run, isCurrent }]) => run === followUpRun && isCurrent("completion"),
  )?.[0];
  if (followUpCallId) {
    followSteeredRelayRun(session, followUpCallId);
  }
}
