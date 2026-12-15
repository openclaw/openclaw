import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME,
  buildRealtimeVoiceAgentConsultWorkingResponse,
} from "../../../talk/agent-consult-tool.js";
import { buildRealtimeVoiceAgentCancelProviderResult } from "../../../talk/agent-run-control-shared.js";
import type { RealtimeVoiceAgentControlResult } from "../../../talk/agent-run-control.js";
import {
  readRealtimeVoiceConsultQuestion,
  readSpeakableRealtimeVoiceToolResult,
} from "../../../talk/consult-question.js";
import type { RealtimeVoiceForcedConsultHandle } from "../../../talk/forced-consult-coordinator.js";
import type { RealtimeVoiceToolResultOptions } from "../../../talk/provider-types.js";
import {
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

const MAX_TRACKED_USER_AUDIO_ITEMS = 32;

function normalizeItemId(itemId: string | undefined): string | undefined {
  const trimmed = itemId?.trim();
  return trimmed ? trimmed : undefined;
}

function rememberBoundedItemId(set: Set<string>, itemId: string): void {
  if (set.has(itemId)) {
    return;
  }
  set.add(itemId);
  while (set.size > MAX_TRACKED_USER_AUDIO_ITEMS) {
    const oldest = set.values().next().value;
    if (oldest === undefined) {
      break;
    }
    set.delete(oldest);
  }
}

function enqueueUnclaimedUserAudioItemId(session: RelaySession, itemId: string | undefined): void {
  const normalized = normalizeItemId(itemId);
  if (!normalized) {
    return;
  }
  const correlation = session.forcedConsultCorrelation;
  if (
    correlation.claimedUserAudioItemIds.has(normalized) ||
    correlation.unclaimedUserAudioItemIds.includes(normalized)
  ) {
    return;
  }
  correlation.unclaimedUserAudioItemIds.push(normalized);
  while (correlation.unclaimedUserAudioItemIds.length > MAX_TRACKED_USER_AUDIO_ITEMS) {
    correlation.unclaimedUserAudioItemIds.shift();
  }
}

export function noteRelayUserAudioInputCommitted(
  session: RelaySession,
  itemId: string | undefined,
): void {
  enqueueUnclaimedUserAudioItemId(session, itemId);
}

export function noteRelayUserTranscriptEvent(
  session: RelaySession,
  itemId: string | undefined,
): void {
  const normalized = normalizeItemId(itemId);
  session.forcedConsultCorrelation.activeTranscriptItemId = normalized;
  enqueueUnclaimedUserAudioItemId(session, normalized);
}

export function clearRelayActiveTranscriptItemId(session: RelaySession): void {
  session.forcedConsultCorrelation.activeTranscriptItemId = undefined;
}

export function consumeRelayActiveTranscriptItemId(session: RelaySession): string | undefined {
  const itemId = session.forcedConsultCorrelation.activeTranscriptItemId;
  session.forcedConsultCorrelation.activeTranscriptItemId = undefined;
  return itemId;
}

export function noteRelayTriggeredResponseRequest(session: RelaySession): void {
  session.forcedConsultCorrelation.pendingRelayResponseRequested = true;
}

export function noteRelayResponseStarted(session: RelaySession, responseSeq: number): void {
  const correlation = session.forcedConsultCorrelation;
  if (correlation.activeResponse?.seq === responseSeq) {
    return;
  }
  if (correlation.pendingRelayResponseRequested) {
    correlation.pendingRelayResponseRequested = false;
    correlation.activeResponse = { seq: responseSeq, origin: "relay" };
    return;
  }
  const pending = session.pendingForcedConsult;
  const committedItemId = correlation.unclaimedUserAudioItemIds.shift();
  if (committedItemId) {
    rememberBoundedItemId(correlation.claimedUserAudioItemIds, committedItemId);
    correlation.activeResponse = {
      seq: responseSeq,
      origin: "user-audio",
      inputItemId: committedItemId,
    };
    if (
      pending &&
      pending.awaitingUserResponse &&
      (!pending.inputItemId || pending.inputItemId === committedItemId)
    ) {
      pending.inputItemId ??= committedItemId;
      pending.boundResponseSeq = responseSeq;
      pending.awaitingUserResponse = false;
    }
    return;
  }
  if (pending && pending.awaitingUserResponse && !pending.inputItemId) {
    correlation.activeResponse = {
      seq: responseSeq,
      origin: "user-audio",
    };
    pending.boundResponseSeq = responseSeq;
    pending.awaitingUserResponse = false;
    return;
  }
  correlation.activeResponse = {
    seq: responseSeq,
    origin: "unknown",
  };
}

export function noteRelayResponseFinished(session: RelaySession, responseSeq: number): void {
  const correlation = session.forcedConsultCorrelation;
  if (correlation.activeResponse?.seq === responseSeq) {
    correlation.activeResponse = undefined;
  }
  if (session.pendingForcedConsult?.boundResponseSeq === responseSeq) {
    session.pendingForcedConsult.boundResponseSeq = undefined;
  }
}

export function recordNativeConsultForActiveUserInput(session: RelaySession, args: unknown): void {
  const record = asOptionalRecord(args);
  if (!record || !readRealtimeVoiceConsultQuestion(record)) {
    return;
  }
  const active = session.forcedConsultCorrelation.activeResponse;
  if (
    active &&
    active.seq === session.outputOwnership.responseSeq &&
    active.origin === "user-audio" &&
    active.inputItemId
  ) {
    rememberBoundedItemId(
      session.forcedConsultCorrelation.consultedUserAudioItemIds,
      active.inputItemId,
    );
  }
}

export function clearPendingForcedConsult(session: RelaySession, handleId?: string): void {
  if (!handleId || session.pendingForcedConsult?.handle.id === handleId) {
    session.pendingForcedConsult = undefined;
  }
}

export function cancelCorrelatedPendingForcedConsult(
  session: RelaySession,
  args: unknown,
): boolean {
  const pending = session.pendingForcedConsult;
  const active = session.forcedConsultCorrelation.activeResponse;
  if (
    !pending ||
    pending.boundResponseSeq === undefined ||
    pending.boundResponseSeq !== session.outputOwnership.responseSeq ||
    !active ||
    active.seq !== session.outputOwnership.responseSeq ||
    active.origin !== "user-audio" ||
    (pending.inputItemId && active.inputItemId && pending.inputItemId !== active.inputItemId)
  ) {
    return false;
  }
  const record = asOptionalRecord(args);
  if (!record || !readRealtimeVoiceConsultQuestion(record)) {
    return false;
  }
  session.pendingForcedConsult = undefined;
  session.harness.forcedConsults.cancelPending(pending.handle);
  return true;
}

export function scheduleForcedAgentConsult(
  session: RelaySession,
  question: string,
  inputItemId?: string,
): void {
  const normalizedItemId = normalizeItemId(inputItemId);
  if (
    normalizedItemId &&
    session.forcedConsultCorrelation.consultedUserAudioItemIds.has(normalizedItemId)
  ) {
    return;
  }
  if (session.harness.forcedConsults.hasRecentNativeConsult(question)) {
    return;
  }
  const previous = session.pendingForcedConsult;
  const hadUnrespondedPending = previous !== undefined && previous.boundResponseSeq === undefined;
  session.pendingForcedConsult = undefined;
  session.harness.forcedConsults.clearPending();
  const handle = session.harness.forcedConsults.prepare(question);
  if (!handle) {
    return;
  }
  const active = session.forcedConsultCorrelation.activeResponse;
  const matchesActiveUserResponse =
    normalizedItemId !== undefined &&
    session.outputOwnership.phase === "owned" &&
    active !== undefined &&
    active.seq === session.outputOwnership.responseSeq &&
    active.origin === "user-audio" &&
    active.inputItemId === normalizedItemId;
  session.pendingForcedConsult = {
    handle,
    ...(normalizedItemId ? { inputItemId: normalizedItemId } : {}),
    ...(matchesActiveUserResponse
      ? { boundResponseSeq: active.seq, awaitingUserResponse: false }
      : {
          awaitingUserResponse:
            normalizedItemId !== undefined ||
            (!hadUnrespondedPending && session.outputOwnership.phase === "unowned"),
        }),
  };
  session.harness.forcedConsults.schedule(handle, FORCED_CONSULT_FALLBACK_DELAY_MS, () => {
    clearPendingForcedConsult(session, handle.id);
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

export function submitForcedTalkRealtimeRelayToolResult(
  session: RelaySession,
  forcedConsult: RealtimeVoiceForcedConsultHandle,
  params: {
    result: unknown;
    options?: RealtimeVoiceToolResultOptions;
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
    const providerResult = buildRealtimeVoiceAgentCancelProviderResult(
      "OpenClaw cancelled this consult before completion. Do not restart it.",
    );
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
      noteRelayTriggeredResponseRequest(session);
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
    options: providerOptions,
    turnId,
    epoch: session.toolResultEpoch,
  };
  session.forcedTerminalProviderResults.set(forcedConsult.id, terminal);
  const submission = drainForcedTerminalProviderResults(session, forcedConsult, terminal);
  return completeForcedTerminalProviderResult(session, callId, terminal, submission, () => {
    if (session.toolResultEpoch !== terminal.epoch) {
      return;
    }
    session.harness.forcedConsults.markDelivered(forcedConsult);
    clearRelayAgentToolCall(session, callId);
    if (!session.toolCalls.markAgentCompleted([callId])) {
      return;
    }
    const hasNativeCalls = session.harness.forcedConsults.nativeCallIds(forcedConsult).length > 0;
    if (!suppressResponse && text && (!hasNativeCalls || providerOptions)) {
      noteRelayTriggeredResponseRequest(session);
      session.bridge.sendUserMessage(buildForcedConsultSpeechPrompt(text));
    }
    broadcastToolResultToOwner(session, {
      callId,
      turnId,
      result: params.result,
      forced: true,
      final: true,
    });
  });
}
