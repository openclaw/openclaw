import { onAgentEventForRun } from "../../../infra/agent-events.js";
import { resolveClientVoiceRunBinding } from "../../../talk/client-voice-session.js";
import { resolveOwnedActiveTalkRunTarget } from "../run-ownership.js";
import {
  buildAlreadyDeliveredToolResult,
  submitForcedTalkRealtimeRelayToolResult,
} from "./forced-consults.js";
import { relaySessions, type RelaySession } from "./state.js";

const streamedRuns = new WeakMap<RelaySession, Set<string>>();

export function streamSteeredRelayReplies(session: RelaySession): void {
  const target = resolveOwnedActiveTalkRunTarget({
    clientConnId: session.connId,
    sessionTarget: session.sessionTarget,
    scope: { kind: "voice-session", voiceSessionId: session.id },
  });
  if (!target?.signal || streamedRuns.get(session)?.has(target.runId)) {
    return;
  }
  const slot = [...session.activeAgentToolCalls].find(
    ([, registration]) => registration.run.runId === target.runId && registration.isCurrent(),
  );
  const forced =
    slot && session.harness.forcedConsults.handles().find((handle) => handle.id === slot[0]);
  if (!slot || !forced) {
    return;
  }
  const registration = slot[1];
  const runs = streamedRuns.get(session) ?? new Set<string>();
  runs.add(target.runId);
  streamedRuns.set(session, runs);
  const signal = target.signal;
  const epoch = session.toolResultEpoch;
  let unsubscribe = () => {};
  const stop = () => {
    unsubscribe();
    signal.removeEventListener("abort", stop);
  };
  const deliver = (text: string) => {
    if (!text.trim()) {
      return;
    }
    const fail = () => session.failSession("Talk could not deliver the reply. Please reconnect.");
    try {
      const sent = submitForcedTalkRealtimeRelayToolResult(session, forced, {
        result: { result: text },
        options: { willContinue: true },
      });
      void Promise.resolve(sent).catch(fail);
    } catch {
      fail();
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
  unsubscribe = onAgentEventForRun(target.runId, (event) => {
    if (
      !registration.isCurrent() ||
      !target.isCurrent() ||
      signal.aborted ||
      session.toolResultEpoch !== epoch ||
      relaySessions.get(session.id) !== session ||
      (event.stream === "lifecycle" && (event.data.phase === "end" || event.data.phase === "error"))
    ) {
      stop();
      return;
    }
    const data = event.data;
    if (event.stream === "assistant") {
      if (typeof data.completedText === "string" && data.completedText.trim()) {
        deliver(data.completedText);
        cursor = undefined;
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
      }
      cursor = undefined;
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
}

export async function settleSteeredRelayConsult(runId: string, targetRunId: string): Promise<void> {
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
  const binding = source ?? target;
  const session = binding && relaySessions.get(binding.voiceSessionId);
  if (!session || !streamedRuns.get(session)?.has(targetRunId)) {
    return;
  }
  const slot = [...session.activeAgentToolCalls].find(
    ([, registration]) => registration.run.runId === runId && registration.isCurrent("completion"),
  );
  const forced =
    slot && session.harness.forcedConsults.handles().find((handle) => handle.id === slot[0]);
  if (forced) {
    await submitForcedTalkRealtimeRelayToolResult(session, forced, {
      result: buildAlreadyDeliveredToolResult(),
      options: { suppressResponse: true },
    });
  }
}
