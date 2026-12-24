import { onAgentEventForRun } from "../../../infra/agent-events.js";
import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import { resolveOwnedActiveTalkRunTarget } from "../run-ownership.js";
import { buildAlreadyDeliveredToolResult } from "./forced-consults.js";
import { submitTalkRealtimeRelayToolResult } from "./operations.js";
import { reportToolResultFailure, suppressedToolResultOptions } from "./provider-results.js";
import { ensureRelayTurn, relaySessions, type RelaySession } from "./state.js";

type PrepareAcknowledgment = () => (text: string) => void;
const streamedRuns = new WeakMap<RelaySession, Map<string, PrepareAcknowledgment>>();

export function streamSteeredRelayReplies(
  session: RelaySession,
): ((text: string) => void) | undefined {
  const target = resolveOwnedActiveTalkRunTarget({
    clientConnId: session.connId,
    sessionTarget: session.sessionTarget,
    scope: { kind: "voice-session", voiceSessionId: session.id },
  });
  if (!target?.signal) {
    return undefined;
  }
  const existing = streamedRuns.get(session)?.get(target.runId);
  if (existing) {
    return existing();
  }
  const run = session.activeAgentRuns.get(target.runId);
  const slot = [...session.activeAgentToolCalls].find(
    ([, registration]) => registration.run === run && registration.isCurrent(),
  );
  const forced =
    slot && session.harness.forcedConsults.handles().find((handle) => handle.id === slot[0]);
  if (!slot || (!forced && session.bridge.bridge.supportsToolResultContinuation !== true)) {
    return undefined;
  }
  const registration = slot[1];
  const signal = target.signal;
  const epoch = session.toolResultEpoch;
  const current = () =>
    !signal.aborted &&
    session.toolResultEpoch === epoch &&
    relaySessions.get(session.id) === session;
  let replies = 0;
  let unsubscribe = () => {};
  const stop = () => {
    unsubscribe();
    signal.removeEventListener("abort", stop);
  };
  const fail = () => reportToolResultFailure(session, epoch);
  const deliver = (text: string, acknowledgment = false) => {
    if (!text.trim() || !registration.isCurrent("completion") || !current()) {
      return;
    }
    if (!acknowledgment) {
      replies += 1;
    }
    try {
      const sent = submitTalkRealtimeRelayToolResult({
        relaySessionId: session.id,
        connId: session.connId,
        callId: slot[0],
        result: { result: text },
        options: { willContinue: true },
      });
      void sent?.catch(fail);
    } catch {
      fail();
    }
  };
  const prepareAcknowledgment: PrepareAcknowledgment = () => {
    const before = replies;
    return (text) => (replies === before ? deliver(text, true) : undefined);
  };
  const runs = streamedRuns.get(session) ?? new Map<string, PrepareAcknowledgment>();
  runs.set(target.runId, prepareAcknowledgment);
  streamedRuns.set(session, runs);
  let cursor: { itemId?: string; text: string; start: number } | undefined;
  const flush = () => {
    if (cursor) {
      const text = cursor.text.slice(cursor.start);
      cursor.start = cursor.text.length;
      deliver(text);
    }
  };
  unsubscribe = onAgentEventForRun(target.runId, (event) => {
    if (
      !registration.isCurrent() ||
      !target.isCurrent() ||
      !current() ||
      (event.stream === "lifecycle" && (event.data.phase === "end" || event.data.phase === "error"))
    ) {
      stop();
      return;
    }
    const data = event.data;
    if (event.stream === "assistant") {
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
    } else if (event.stream === "item" && data.kind === "preamble" && data.phase === "end") {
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
      }
    } else if (
      (event.stream === "tool" || (event.stream === "item" && data.kind === "tool")) &&
      data.phase === "start"
    ) {
      flush();
    }
  });
  signal.addEventListener("abort", stop, { once: true });
  return prepareAcknowledgment();
}

export async function settleSteeredRelayConsult(runId: string, targetRunId: string): Promise<void> {
  const source = resolveClientVoiceRunBinding(runId);
  const target = resolveClientVoiceRunBinding(targetRunId);
  const targetSession = target && relaySessions.get(target.voiceSessionId);
  const binding = source ?? target;
  const session = binding && relaySessions.get(binding.voiceSessionId);
  if (
    !session ||
    !streamedRuns.get(session)?.has(targetRunId) ||
    (source &&
      target &&
      (session !== targetSession ||
        source.agentId !== target.agentId ||
        source.sessionKey !== target.sessionKey))
  ) {
    return;
  }
  const run = session.activeAgentRuns.get(runId);
  const slot = [...session.activeAgentToolCalls].find(
    ([, registration]) => registration.run === run && registration.isCurrent("completion"),
  );
  const forced =
    slot && session.harness.forcedConsults.handles().find((handle) => handle.id === slot[0]);
  if (slot) {
    const epoch = session.toolResultEpoch;
    const result = buildAlreadyDeliveredToolResult();
    const options = forced ? { suppressResponse: true } : suppressedToolResultOptions(session);
    try {
      await submitTalkRealtimeRelayToolResult({
        relaySessionId: session.id,
        connId: session.connId,
        callId: slot[0],
        result,
        options,
      });
    } catch {
      if (
        !forced &&
        relaySessions.get(session.id) === session &&
        session.toolResultEpoch === epoch
      ) {
        session.terminalProviderResults.set(slot[0], {
          result,
          options,
          epoch,
          turnId: ensureRelayTurn(session),
        });
      }
      reportToolResultFailure(session, epoch);
    }
  }
}
