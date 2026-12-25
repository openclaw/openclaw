import { onAgentEventForRun } from "../../../infra/agent-events.js";
import { formatErrorMessage } from "../../../infra/errors.js";
import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import { resolveOwnedActiveTalkRunTarget } from "../run-ownership.js";
import {
  buildAlreadyDeliveredToolResult,
  buildForcedConsultSpeechPrompt,
} from "./forced-consults.js";
import { submitTalkRealtimeRelayToolResult } from "./operations.js";
import { suppressedToolResultOptions } from "./provider-results.js";
import { relaySessions, type RelaySession } from "./state.js";

async function submitRelayResult(
  session: RelaySession,
  callId: string,
  result: unknown,
  options: Parameters<typeof submitTalkRealtimeRelayToolResult>[0]["options"],
): Promise<boolean> {
  try {
    await submitTalkRealtimeRelayToolResult({
      relaySessionId: session.id,
      connId: session.connId,
      callId,
      result,
      options,
    });
    return true;
  } catch (error) {
    session.context.logGateway.warn(
      `realtime relay steered reply was not delivered: ${formatErrorMessage(error)}`,
    );
    return false;
  }
}

function findForcedConsult(session: RelaySession, callId: string) {
  return session.harness.forcedConsults.handles().find((handle) => handle.id === callId);
}

export function streamSteeredRelayReplies(session: RelaySession): void {
  session.steeredRun = undefined;
  const target = resolveOwnedActiveTalkRunTarget({
    clientConnId: session.connId,
    sessionTarget: session.sessionTarget,
    scope: { kind: "voice-session", voiceSessionId: session.id },
  });
  const activeRun = target && session.activeAgentRuns.get(target.runId);
  const slot = [...session.activeAgentToolCalls].find(
    ([, { run, isCurrent }]) => run === activeRun && isCurrent(),
  );
  if (!target?.signal || !slot) {
    return;
  }
  const [callId, registration] = slot;
  const forcedConsult = findForcedConsult(session, callId);
  if (!forcedConsult && session.bridge.bridge.supportsToolResultContinuation !== true) {
    return;
  }
  session.steeredRun = registration.run;
  session.outputOwnership.orderSpeech();
  if (registration.steeredReplies) {
    return;
  }
  const replies: string[] = (registration.steeredReplies = []);
  const { signal } = target;
  const epoch = session.toolResultEpoch;
  if (!forcedConsult && session.bridge.bridge.supportsToolResultSuppression) {
    registration.speakSteeredResult = (text) =>
      session.outputOwnership.speak(
        () => session.bridge.sendUserMessage(buildForcedConsultSpeechPrompt(text)),
        () =>
          !signal.aborted &&
          session.toolResultEpoch === epoch &&
          relaySessions.get(session.id) === session,
      );
  }
  const deliver = (text: string) => {
    const reply = text.trim();
    if (reply) {
      replies.push(reply);
      void submitRelayResult(session, callId, { result: text }, { willContinue: true }).then(
        (sent) => {
          if (!sent) {
            replies.splice(replies.indexOf(reply), 1);
          }
        },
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
  let unsubscribe = () => {};
  const stop = () => {
    unsubscribe();
    signal.removeEventListener("abort", stop);
    if (signal.aborted && forcedConsult) {
      session.harness.forcedConsults.markCancelled(forcedConsult);
    }
  };
  unsubscribe = onAgentEventForRun(target.runId, ({ stream, data }) => {
    if (
      !registration.isCurrent() ||
      !target.isCurrent() ||
      session.toolResultEpoch !== epoch ||
      relaySessions.get(session.id) !== session ||
      (stream === "lifecycle" && (data.phase === "end" || data.phase === "error"))
    ) {
      stop();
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
  signal.addEventListener("abort", stop, { once: true });
}

export function settleSteeredRelayConsult(runId: string): void {
  const binding = resolveClientVoiceRunBinding(runId);
  const session = binding && relaySessions.get(binding.voiceSessionId);
  const activeRun = session?.activeAgentRuns.get(runId);
  if (!session?.steeredRun || !activeRun || session.steeredRun === activeRun) {
    return;
  }
  const callId = [...session.activeAgentToolCalls].find(
    ([, { run, isCurrent }]) => run === activeRun && isCurrent("completion"),
  )?.[0];
  if (callId) {
    void submitRelayResult(
      session,
      callId,
      buildAlreadyDeliveredToolResult(),
      findForcedConsult(session, callId)
        ? { suppressResponse: true }
        : suppressedToolResultOptions(session),
    );
  }
}
