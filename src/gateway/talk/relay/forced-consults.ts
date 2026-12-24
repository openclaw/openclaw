import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  buildRealtimeVoiceAgentConsultWorkingResponse,
} from "../../../talk/agent-consult-tool.js";
import { buildRealtimeVoiceAgentCancelProviderResult } from "../../../talk/agent-run-control-shared.js";
import type { RealtimeVoiceAgentControlResult } from "../../../talk/agent-run-control.js";
import { readSpeakableRealtimeVoiceToolResult } from "../../../talk/consult-question.js";
import type { RealtimeVoiceForcedConsultHandle } from "../../../talk/forced-consult-coordinator.js";
import type { RealtimeVoiceToolResultOptions } from "../../../talk/provider-types.js";
import {
  broadcastToolResultToOwner,
  clearRelayAgentToolCall,
  completeAfterToolResultSubmissions,
  reportToolResultFailure,
  submitFinalProviderToolResult,
  suppressedToolResultOptions,
  trackToolResultCompletion,
} from "./provider-results.js";
import {
  broadcastToOwner,
  ensureRelayTurn,
  noFallbackRelayOutputFlush,
  relaySessions,
  resolveRelayProviderToolCallId,
  type TerminalProviderResult,
  type RelayAgentControlProviderSubmission,
  type RelaySession,
} from "./state.js";

const FORCED_CONSULT_FALLBACK_DELAY_MS = 200;
const FORCED_CONSULT_RESULT_MAX_CHARS = 1_800;

const FORCED_CONSULT_CHECKING_PROMPT = [
  "Briefly tell the person that you are checking with OpenClaw.",
  "Do not answer the request yet. Wait for the OpenClaw result before giving the actual answer.",
].join(" ");

function buildForcedConsultSpeechPrompt(text: string): string {
  return [
    "OpenClaw finished checking. Speak this result naturally and concisely.",
    "Do not mention tool calls, JSON, or internal routing.",
    "",
    text,
  ].join("\n");
}

export function buildAlreadyDeliveredToolResult(): Record<string, string> {
  return {
    status: "already_delivered",
    message: "OpenClaw already delivered this consult result internally. Do not repeat it.",
  };
}

function completeForcedTerminalProviderResult(
  session: RelaySession,
  callId: string,
  terminal: TerminalProviderResult,
  submission: void | Promise<void>,
  onAccepted: () => void | Promise<void>,
): void | Promise<void> {
  const clearTerminal = () => {
    if (session.terminalProviderResults.get(callId) === terminal) {
      session.terminalProviderResults.delete(callId);
    }
  };
  const completion = completeAfterToolResultSubmissions(session, [submission], () => {
    clearTerminal();
    return onAccepted();
  });
  return trackToolResultCompletion(
    session.pendingFinalToolResults,
    callId,
    completion?.finally(clearTerminal),
  );
}

export function submitRelayAgentControlProviderResults(
  session: RelaySession,
  result: RealtimeVoiceAgentControlResult,
  turnId: string,
): RelayAgentControlProviderSubmission | undefined {
  if (result.mode !== "cancel" || !result.ok || !result.providerResult) {
    return undefined;
  }
  const providerResult = result.providerResult;
  const epoch = session.toolResultEpoch;
  const callIds = [...session.activeAgentToolCalls.keys()];
  const activeCallIds = callIds.filter((callId) => !session.pendingFinalToolResults.has(callId));
  const submissions: Array<void | Promise<void>> = callIds
    .map((callId) => session.pendingFinalToolResults.get(callId))
    .filter((pending): pending is Promise<void> => pending !== undefined);
  const toolResultOptions = suppressedToolResultOptions(session);
  let providerResponseStarted = toolResultOptions === undefined && submissions.length > 0;
  const finalizeAgentCall = (callId: string, forcedConsult?: RealtimeVoiceForcedConsultHandle) => {
    if (session.toolResultEpoch !== epoch) {
      return;
    }
    if (forcedConsult) {
      session.harness.forcedConsults.markCancelled(forcedConsult);
    }
    broadcastToolResultToOwner(session, {
      callId,
      turnId,
      result: providerResult,
      final: true,
    });
    clearRelayAgentToolCall(session, callId);
    session.toolCalls.markAgentCompleted([callId]);
  };
  for (const callId of activeCallIds) {
    const forcedConsult = session.harness.forcedConsults
      .handles()
      .find((handle) => handle.id === callId);
    if (forcedConsult) {
      const nativeCallIds = session.harness.forcedConsults.nativeCallIds(forcedConsult);
      providerResponseStarted ||= toolResultOptions === undefined && nativeCallIds.length > 0;
      const terminal: TerminalProviderResult = {
        result: providerResult,
        options: toolResultOptions,
        turnId,
        epoch,
      };
      session.terminalProviderResults.set(callId, terminal);
      const drained = drainForcedTerminalProviderResultsAfterPending(
        session,
        forcedConsult,
        terminal,
      );
      const tracked = completeForcedTerminalProviderResult(session, callId, terminal, drained, () =>
        finalizeAgentCall(callId, forcedConsult),
      );
      submissions.push(tracked);
      continue;
    }
    providerResponseStarted ||= toolResultOptions === undefined;
    const submitted = submitFinalProviderToolResult({
      session,
      callId,
      result: providerResult,
      options: toolResultOptions,
      onAccepted: () => finalizeAgentCall(callId),
    });
    submissions.push(trackToolResultCompletion(session.pendingFinalToolResults, callId, submitted));
  }
  const completion = completeAfterToolResultSubmissions(session, submissions, () => {});
  return {
    ...(completion ? { completion } : {}),
    providerResponseStarted,
  };
}

export function scheduleForcedAgentConsult(session: RelaySession, question: string): void {
  if (session.harness.forcedConsults.hasRecentNativeConsult(question)) {
    return;
  }
  session.harness.forcedConsults.clearPending();
  const handle = session.harness.forcedConsults.prepare(question);
  if (!handle) {
    return;
  }
  session.harness.forcedConsults.schedule(handle, FORCED_CONSULT_FALLBACK_DELAY_MS, () => {
    if (!relaySessions.has(session.id)) {
      return;
    }
    if (!session.toolCalls.tryAdmit([handle.id])) {
      return;
    }
    const turnId = ensureRelayTurn(session);
    const callId = handle.id;
    const itemId = `forced-consult-item-${randomUUID()}`;
    session.harness.forcedConsults.markStarted(handle);
    session.harness.handleBargeIn(
      { audioPlaybackActive: true, force: true },
      noFallbackRelayOutputFlush,
    );
    broadcastToOwner(session, {
      type: "toolCall",
      itemId,
      callId,
      name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
      forced: true,
      args: {
        question: handle.question,
        context:
          "The realtime provider produced a final user transcript without invoking openclaw_agent_consult, so OpenClaw is forcing the consult for realtime Talk.",
        responseStyle: "Reply in a concise spoken tone.",
      },
      talkEvent: session.harness.talk.emit({
        type: "tool.call",
        itemId,
        callId,
        turnId,
        payload: {
          name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
          args: { question: handle.question },
          forced: true,
        },
      }),
    });
  });
}

function drainForcedTerminalProviderResults(
  session: RelaySession,
  handle: RealtimeVoiceForcedConsultHandle,
  terminal: TerminalProviderResult,
): void | Promise<void> {
  const isCurrent = () =>
    relaySessions.get(session.id) === session &&
    session.toolResultEpoch === terminal.epoch &&
    session.terminalProviderResults.get(handle.id) === terminal;
  if (!isCurrent()) {
    return;
  }
  const callIds = () =>
    terminal.nativeCallIds ?? session.harness.forcedConsults.nativeCallIds(handle);
  const submitPending = () =>
    callIds()
      .filter((callId) => !session.toolCalls.isProviderCompleted(callId))
      .map((callId) =>
        submitFinalProviderToolResult({
          session,
          callId,
          result: terminal.result,
          options: terminal.options,
        }),
      )
      .filter((submission): submission is Promise<void> => submission !== undefined);
  if (terminal.nativeCallIds) {
    const submissions = submitPending();
    if (submissions.length === 0) {
      return;
    }
    return Promise.allSettled(submissions).then(async () => {
      if (isCurrent()) {
        await Promise.allSettled(submitPending());
      }
    });
  }
  const drainDynamic = (): void | Promise<void> => {
    if (!isCurrent()) {
      return;
    }
    const submissions = submitPending();
    if (submissions.length === 0) {
      return;
    }
    return Promise.all(submissions).then(drainDynamic);
  };
  return drainDynamic();
}

function drainForcedTerminalProviderResultsAfterPending(
  session: RelaySession,
  handle: RealtimeVoiceForcedConsultHandle,
  terminal: TerminalProviderResult,
): void | Promise<void> {
  const pending = (terminal.nativeCallIds ?? session.harness.forcedConsults.nativeCallIds(handle))
    .map((callId) => session.pendingProviderToolResults.get(callId))
    .filter((submission): submission is Promise<void> => submission !== undefined);
  if (pending.length === 0) {
    return drainForcedTerminalProviderResults(session, handle, terminal);
  }
  return Promise.allSettled(pending).then(() => {
    if (relaySessions.get(session.id) === session && session.toolResultEpoch === terminal.epoch) {
      return drainForcedTerminalProviderResults(session, handle, terminal);
    }
  });
}

export function submitRealtimeAgentConsultWorkingResponse(
  session: RelaySession,
  callId: string,
  turnId = ensureRelayTurn(session),
): void | Promise<void> {
  if (!session.bridge.bridge.supportsToolResultContinuation) {
    return;
  }
  const epoch = session.toolResultEpoch;
  const submission = session.bridge.submitToolResult(
    resolveRelayProviderToolCallId(session, callId),
    buildRealtimeVoiceAgentConsultWorkingResponse("person"),
    { willContinue: true },
  );
  const completion = completeAfterToolResultSubmissions(session, [submission], () => {
    if (session.toolResultEpoch !== epoch) {
      return;
    }
    broadcastToOwner(session, {
      type: "toolResult",
      callId,
      talkEvent: session.harness.talk.emit({
        type: "tool.progress",
        callId,
        turnId,
        payload: { name: REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME, status: "working" },
      }),
    });
  });
  return trackToolResultCompletion(session.pendingWorkingToolResults, callId, completion);
}

function sendForcedSpeech(
  session: RelaySession,
  callId: string,
  text: string,
): void | Promise<void> {
  const epoch = session.toolResultEpoch;
  const send = () =>
    session.outputOwnership.submitWhenIdle(
      () => session.bridge.sendUserMessage(text),
      () =>
        relaySessions.get(session.id) === session &&
        !session.closing &&
        session.toolResultEpoch === epoch &&
        !session.toolCalls.isAgentCompleted(callId) &&
        !session.toolCalls.hasCancelled(callId),
      () => session.bridge.bridge.isConnected(),
    );
  const pending = session.pendingWorkingToolResults.get(callId);
  return pending ? pending.then(send, send) : send();
}

export function submitForcedTalkRealtimeRelayToolResult(
  session: RelaySession,
  forcedConsult: RealtimeVoiceForcedConsultHandle,
  params: { result: unknown; options?: RealtimeVoiceToolResultOptions },
): void | Promise<void> {
  const callId = forcedConsult.id;
  const cancelled = session.harness.forcedConsults.isCancelled(forcedConsult);
  const turnId = cancelled
    ? (session.toolCalls.cancelledTurnId(callId) ?? session.harness.talk.activeTurnId)
    : ensureRelayTurn(session);
  if (!turnId) {
    throw new Error("Cancelled realtime consult is missing its original turn");
  }
  if (cancelled) {
    const providerResult = buildRealtimeVoiceAgentCancelProviderResult(
      "OpenClaw cancelled this consult before completion. Do not restart it.",
    );
    const existing = session.terminalProviderResults.get(forcedConsult.id);
    const terminal: TerminalProviderResult =
      existing?.epoch === session.toolResultEpoch
        ? existing
        : {
            result: providerResult,
            options: suppressedToolResultOptions(session),
            turnId,
            epoch: session.toolResultEpoch,
          };
    session.terminalProviderResults.set(forcedConsult.id, terminal);
    const drained = drainForcedTerminalProviderResultsAfterPending(
      session,
      forcedConsult,
      terminal,
    );
    return completeForcedTerminalProviderResult(session, callId, terminal, drained, () => {
      if (session.toolResultEpoch !== terminal.epoch) {
        return;
      }
      session.harness.forcedConsults.markCancelled(forcedConsult);
      clearRelayAgentToolCall(session, callId);
      session.toolCalls.deleteCancelled(callId);
      if (!session.toolCalls.markAgentCompleted([callId])) {
        return;
      }
      broadcastToolResultToOwner(session, {
        callId,
        turnId,
        result: providerResult,
        forced: true,
        final: true,
      });
    });
  }
  const suppressResponse = params.options?.suppressResponse === true;
  const final = params.options?.willContinue !== true;
  if (!final) {
    const epoch = session.toolResultEpoch;
    const pendingSpeech = session.pendingWorkingToolResults.get(callId);
    const working = asOptionalRecord(params.result)?.status === "working";
    const text = readSpeakableRealtimeVoiceToolResult(params.result, {
      maxChars: FORCED_CONSULT_RESULT_MAX_CHARS,
    });
    const nativeCalls = !suppressedToolResultOptions(session)
      ? session.harness.forcedConsults
          .nativeCallIds(forcedConsult)
          .filter(
            (id) =>
              !session.toolCalls.isProviderCompleted(id) &&
              !session.pendingProviderToolResults.has(id),
          )
      : [];
    const submissions =
      suppressResponse || (working ? nativeCalls.length > 0 : !text)
        ? []
        : nativeCalls.length
          ? nativeCalls.map((id) => {
              if (session.bridge.bridge.supportsToolResultContinuation !== true) {
                return submitFinalProviderToolResult({
                  session,
                  callId: id,
                  result: params.result,
                });
              }
              const send = (): void | Promise<void> => {
                if (
                  relaySessions.get(session.id) === session &&
                  session.toolResultEpoch === epoch &&
                  !session.toolCalls.isAgentCompleted(callId) &&
                  !session.toolCalls.hasCancelled(callId) &&
                  !session.toolCalls.isProviderCompleted(id)
                ) {
                  return session.bridge.submitToolResult(id, params.result, { willContinue: true });
                }
              };
              const pending = session.pendingWorkingToolResults.get(id);
              return trackToolResultCompletion(
                session.pendingWorkingToolResults,
                id,
                pendingSpeech || pending
                  ? Promise.allSettled([pendingSpeech, pending]).then(send)
                  : send(),
              );
            })
          : [
              sendForcedSpeech(
                session,
                callId,
                working ? FORCED_CONSULT_CHECKING_PROMPT : buildForcedConsultSpeechPrompt(text!),
              ),
            ];
    const completion = completeAfterToolResultSubmissions(
      session,
      [pendingSpeech?.catch(() => undefined), ...submissions],
      () => {
        if (session.harness.forcedConsults.isCancelled(forcedConsult)) {
          return;
        }
        broadcastToolResultToOwner(session, {
          callId,
          turnId,
          result: params.result,
          forced: true,
          final: false,
        });
      },
    );
    const tracked = trackToolResultCompletion(
      session.pendingWorkingToolResults,
      callId,
      completion,
    );
    if (working) {
      void tracked?.catch(() => reportToolResultFailure(session, epoch));
      return;
    }
    return tracked;
  }
  const text = readSpeakableRealtimeVoiceToolResult(params.result, {
    maxChars: FORCED_CONSULT_RESULT_MAX_CHARS,
  });
  const providerOptions = suppressedToolResultOptions(session);
  const deliveredNativeCallIds = new Set(
    session.harness.forcedConsults
      .nativeCallIds(forcedConsult)
      .filter(
        (id) =>
          session.toolCalls.isProviderCompleted(id) || session.pendingProviderToolResults.has(id),
      ),
  );
  const providerResult = providerOptions ? buildAlreadyDeliveredToolResult() : params.result;
  const terminal: TerminalProviderResult = {
    result: providerResult,
    options: providerOptions,
    turnId,
    epoch: session.toolResultEpoch,
  };
  session.terminalProviderResults.set(forcedConsult.id, terminal);
  const pending = session.bridge.bridge.supportsToolResultContinuation
    ? session.pendingWorkingToolResults.get(callId)
    : undefined;
  const submit = () => drainForcedTerminalProviderResults(session, forcedConsult, terminal);
  const submission = pending ? pending.then(submit, submit) : submit();
  return completeForcedTerminalProviderResult(
    session,
    callId,
    terminal,
    submission,
    (): void | Promise<void> => {
      if (session.toolResultEpoch !== terminal.epoch) {
        return;
      }
      const hasNativeCalls = session.harness.forcedConsults
        .nativeCallIds(forcedConsult)
        .some((id) => !deliveredNativeCallIds.has(id));
      const speech =
        !suppressResponse && text && (!hasNativeCalls || providerOptions)
          ? sendForcedSpeech(session, callId, buildForcedConsultSpeechPrompt(text))
          : undefined;
      return completeAfterToolResultSubmissions(
        session,
        [speech, session.pendingWorkingToolResults.get(callId)?.catch(() => undefined)],
        () => {
          if (session.toolResultEpoch !== terminal.epoch) {
            return;
          }
          session.harness.forcedConsults.markDelivered(forcedConsult);
          clearRelayAgentToolCall(session, callId);
          if (!session.toolCalls.markAgentCompleted([callId])) {
            return;
          }
          broadcastToolResultToOwner(session, {
            callId,
            turnId,
            result: params.result,
            forced: true,
            final: true,
          });
        },
      );
    },
  );
}
