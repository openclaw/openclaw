import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { onAgentEventForRun } from "../../../infra/agent-events.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { onInternalSessionTranscriptUpdate } from "../../../sessions/transcript-events.js";
import { extractAssistantPhaseText } from "../../../shared/chat-message-content.js";
import {
  REALTIME_VOICE_AGENT_CONSULT_PROGRESS_INSTRUCTION,
  REALTIME_VOICE_AGENT_CONSULT_UNFINISHED_TEXT,
} from "../../../talk/agent-consult-tool.js";
import { buildRealtimeVoiceAgentCancelProviderResult } from "../../../talk/agent-run-control-shared.js";
import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import { resolveOwnedActiveTalkRunTarget } from "../run-ownership.js";
import { buildAlreadyDeliveredToolResult, speakConsultReply } from "./forced-consults.js";
import { submitTalkRealtimeRelayToolResult } from "./operations.js";
import { suppressedToolResultOptions } from "./provider-results.js";
import { ensureRelayTurn, relaySessions, type RelaySession } from "./state.js";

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
  if (!target?.signal || !slot || slot[0] === followUpCallId) {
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
  const isLive = () =>
    session.toolResultEpoch === epoch && relaySessions.get(session.id) === session;
  if (!forcedConsult && session.bridge.bridge.supportsToolResultSuppression) {
    registration.speakSteeredResult = (text, progress, sentReply) =>
      session.outputOwnership.speak(
        () => {
          speakConsultReply(session, text, undefined, progress);
          if (progress) {
            registration.onSteeredLineSent?.();
          }
        },
        () => !signal.aborted && isLive(),
        progress && !sentReply,
      );
  }
  const settleFollowUps = (result: object, spokenResult?: unknown) => {
    const spokenId =
      spokenResult === undefined
        ? undefined
        : [...followUps].findLast((id) => !session.toolCalls.isAgentCompleted(id));
    if (spokenId) {
      ensureRelayTurn(session);
    }
    for (const id of followUps) {
      const pending = session.activeAgentToolCalls.get(id);
      if (pending) {
        delete pending.awaitingSteeredAnswer;
      }
      const forced = findForcedConsult(session, id);
      if (forced && spokenId && id !== spokenId) {
        session.harness.forcedConsults.markCancelled(forced);
      }
      void submitRelayResult(
        session,
        id,
        id === spokenId
          ? spokenResult
          : {
              ...result,
              ...(session.toolCalls.isUpdated(id) ? { reason: "steered_follow_up" } : {}),
            },
        id === spokenId
          ? undefined
          : forced
            ? { suppressResponse: true }
            : suppressedToolResultOptions(session),
      );
    }
    followUps.clear();
  };
  registration.onSteeredLineSent = () => {
    for (const id of followUps) {
      const forced = findForcedConsult(session, id);
      session.toolCalls.markUpdated([
        id,
        ...(forced ? session.harness.forcedConsults.nativeCallIds(forced) : []),
      ]);
    }
  };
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
    } else if (failed && isLive()) {
      settleFollowUps(
        buildRealtimeVoiceAgentCancelProviderResult(
          "OpenClaw cancelled this consult before completion. Do not restart it.",
        ),
        { result: REALTIME_VOICE_AGENT_CONSULT_UNFINISHED_TEXT },
      );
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
      !isLive() ||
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
