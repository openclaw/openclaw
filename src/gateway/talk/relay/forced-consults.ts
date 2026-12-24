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
import type {
  InternalRealtimeVoiceBridge,
  InternalRealtimeVoiceToolResultOptions,
} from "../../../talk/provider-internal.js";
import {
  CANCELLED_CONSULT_MESSAGE,
  broadcastToolResultToOwner,
  clearRelayAgentToolCall,
  completeAfterToolResultSubmissions,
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
  type ForcedTerminalProviderResult,
  type RelayAgentControlProviderSubmission,
  type RelaySession,
} from "./state.js";

const FORCED_CONSULT_FALLBACK_DELAY_MS = 200;
export const FORCED_CONSULT_RESULT_MAX_CHARS = 1_800;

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

function buildLaterTextSpeechPrompt(text: string): string {
  return [
    "OpenClaw is still working and adds this. Speak it naturally and concisely, without repeating what you already said.",
    "Do not answer it, and do not mention tool calls, JSON, or internal routing.",
    "",
    readSpeakableRealtimeVoiceToolResult(
      { result: text },
      { maxChars: FORCED_CONSULT_RESULT_MAX_CHARS },
    ),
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
  terminal: ForcedTerminalProviderResult,
  submission: void | Promise<void>,
  onAccepted: () => void,
): void | Promise<void> {
  const clearTerminal = () => {
    if (session.forcedTerminalProviderResults.get(callId) === terminal) {
      session.forcedTerminalProviderResults.delete(callId);
    }
  };
  const completion = completeAfterToolResultSubmissions(session, [submission], () => {
    clearTerminal();
    onAccepted();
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
      const terminal: ForcedTerminalProviderResult = {
        result: providerResult,
        options: toolResultOptions,
        turnId,
        epoch,
      };
      session.forcedTerminalProviderResults.set(callId, terminal);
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
  terminal: ForcedTerminalProviderResult,
): void | Promise<void> {
  const isCurrent = () =>
    relaySessions.get(session.id) === session &&
    session.toolResultEpoch === terminal.epoch &&
    session.forcedTerminalProviderResults.get(handle.id) === terminal;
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
          signal: terminal.signal,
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
  terminal: ForcedTerminalProviderResult,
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

/** False if a sent text can get lost without notice, or if the provider takes no text at all. */
export function confirmsRelaySpeech(session: RelaySession): boolean {
  const bridge: InternalRealtimeVoiceBridge = session.bridge.bridge;
  return bridge.submitUserMessage !== undefined;
}

/**
 * Checked right after the result was submitted. False if the provider may still hold it for a
 * reconnect without telling, so that it can get lost unnoticed.
 */
export function confirmsRelayToolResult(session: RelaySession, callId: string): boolean {
  const bridge: InternalRealtimeVoiceBridge = session.bridge.bridge;
  const forced = session.harness.forcedConsults.handles().some(({ id }) => id === callId);
  return (
    bridge.isConnected() ||
    (forced ? confirmsRelaySpeech(session) : bridge.heldToolResultDelivery !== undefined)
  );
}

/** Settles once the provider sent the text; aborting takes back a text it still holds. */
function submitRelaySpeech(
  session: RelaySession,
  prompt: string,
  signal: AbortSignal,
): void | Promise<void> {
  const bridge: InternalRealtimeVoiceBridge = session.bridge.bridge;
  if (!bridge.submitUserMessage) {
    session.bridge.sendUserMessage(prompt);
    return;
  }
  ensureRelayTurn(session);
  return bridge.submitUserMessage(prompt, { signal });
}

export function speakRelayLaterText(
  session: RelaySession,
  text: string,
  signal: AbortSignal,
): void | Promise<void> {
  return submitRelaySpeech(session, buildLaterTextSpeechPrompt(text), signal);
}

/** Settles once the provider sent the answer; rejects when a live session refused it. */
function speakForcedConsultResult(
  session: RelaySession,
  handle: RealtimeVoiceForcedConsultHandle,
  terminal: ForcedTerminalProviderResult,
  text: string,
): void | Promise<void> {
  const isCurrent = () =>
    relaySessions.get(session.id) === session && session.toolResultEpoch === terminal.epoch;
  if (
    terminal.signal?.aborted ||
    !isCurrent() ||
    session.forcedTerminalProviderResults.get(handle.id) !== terminal
  ) {
    return;
  }
  const withdrawal = new AbortController();
  terminal.withdrawSpeech = () => withdrawal.abort();
  terminal.signal?.addEventListener("abort", terminal.withdrawSpeech, { once: true });
  return submitRelaySpeech(session, buildForcedConsultSpeechPrompt(text), withdrawal.signal)?.catch(
    (error: unknown) => {
      // Like a tool result, an answer that outlived the provider context does not fail the call.
      if (isCurrent() || relaySessions.get(session.id) !== session) {
        throw error;
      }
    },
  );
}

export function submitForcedTalkRealtimeRelayToolResult(
  session: RelaySession,
  forcedConsult: RealtimeVoiceForcedConsultHandle,
  params: {
    result: unknown;
    options?: InternalRealtimeVoiceToolResultOptions;
    signal?: AbortSignal;
  },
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
    const providerResult = buildRealtimeVoiceAgentCancelProviderResult(CANCELLED_CONSULT_MESSAGE);
    const existing = session.forcedTerminalProviderResults.get(forcedConsult.id);
    const terminal: ForcedTerminalProviderResult =
      existing?.epoch === session.toolResultEpoch
        ? existing
        : {
            result: providerResult,
            options: suppressedToolResultOptions(session),
            turnId,
            epoch: session.toolResultEpoch,
          };
    session.forcedTerminalProviderResults.set(forcedConsult.id, terminal);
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
    if (!suppressResponse && asOptionalRecord(params.result)?.status === "working") {
      session.bridge.sendUserMessage(FORCED_CONSULT_CHECKING_PROMPT);
    }
    broadcastToolResultToOwner(session, {
      callId,
      turnId,
      result: params.result,
      forced: true,
      final: false,
    });
    return;
  }
  const text = readSpeakableRealtimeVoiceToolResult(params.result, {
    maxChars: FORCED_CONSULT_RESULT_MAX_CHARS,
  });
  const providerOptions = suppressedToolResultOptions(session);
  const providerResult = providerOptions ? buildAlreadyDeliveredToolResult() : params.result;
  const terminal: ForcedTerminalProviderResult = {
    result: providerResult,
    options: providerOptions ?? (params.options?.preferSilent ? { preferSilent: true } : undefined),
    turnId,
    epoch: session.toolResultEpoch,
    signal: params.signal,
  };
  session.forcedTerminalProviderResults.set(forcedConsult.id, terminal);
  const speak = () => {
    const hasNativeCalls = session.harness.forcedConsults.nativeCallIds(forcedConsult).length > 0;
    if (!suppressResponse && text && (!hasNativeCalls || providerOptions)) {
      return speakForcedConsultResult(session, forcedConsult, terminal, text);
    }
  };
  // A matching native call can join while the provider still holds the spoken answer.
  const settleJoinedCalls = () => {
    terminal.result = buildAlreadyDeliveredToolResult();
    terminal.options = providerOptions ?? { preferSilent: true };
    return drainForcedTerminalProviderResults(session, forcedConsult, terminal);
  };
  const drained = drainForcedTerminalProviderResults(session, forcedConsult, terminal);
  const spoken = drained ? drained.then(speak) : speak();
  const submission = spoken?.then(settleJoinedCalls);
  return completeForcedTerminalProviderResult(session, callId, terminal, submission, () => {
    if (session.toolResultEpoch !== terminal.epoch) {
      return;
    }
    const aborted = params.signal?.aborted === true;
    if (aborted) {
      session.harness.forcedConsults.markCancelled(forcedConsult);
    } else {
      session.harness.forcedConsults.markDelivered(forcedConsult);
    }
    clearRelayAgentToolCall(session, callId);
    if (!session.toolCalls.markAgentCompleted([callId])) {
      return;
    }
    broadcastToolResultToOwner(session, {
      callId,
      turnId,
      result: aborted
        ? buildRealtimeVoiceAgentCancelProviderResult(CANCELLED_CONSULT_MESSAGE)
        : params.result,
      forced: true,
      final: true,
    });
  });
}
