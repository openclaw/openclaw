import { buildRealtimeVoiceAgentCancelProviderResult } from "../../../talk/agent-run-control-shared.js";
import type {
  InternalRealtimeVoiceBridge,
  InternalRealtimeVoiceToolResultOptions,
} from "../../../talk/provider-internal.js";
import {
  broadcastToOwner,
  hasRelayAgentRunRegistrations,
  relaySessions,
  resolveRelayProviderToolCallId,
  type RelaySession,
} from "./state.js";

export const CANCELLED_CONSULT_MESSAGE =
  "OpenClaw cancelled this consult before completion. Do not restart it.";

export function suppressedToolResultOptions(
  session: RelaySession,
): InternalRealtimeVoiceToolResultOptions | undefined {
  return session.bridge.bridge.supportsToolResultSuppression === false
    ? undefined
    : { suppressResponse: true };
}

export function broadcastToolResultToOwner(
  session: RelaySession,
  params: {
    callId: string;
    turnId: string;
    result: unknown;
    final: boolean;
    forced?: boolean;
  },
): void {
  const payload =
    params.forced === true ? { result: params.result, forced: true } : { result: params.result };
  broadcastToOwner(
    session,
    { type: "toolResult", callId: params.callId },
    {
      type: "tool.result",
      callId: params.callId,
      turnId: params.turnId,
      payload,
      final: params.final,
    },
  );
}

export function completeAfterToolResultSubmissions(
  session: RelaySession,
  submissions: Array<void | Promise<void>>,
  onAccepted: () => void,
): void | Promise<void> {
  const pending = submissions.filter(
    (submission): submission is Promise<void> => submission !== undefined,
  );
  const complete = () => {
    if (relaySessions.get(session.id) === session) {
      onAccepted();
    }
  };
  if (pending.length === 0) {
    complete();
    return;
  }
  return Promise.all(pending).then(complete);
}

export function trackToolResultCompletion(
  pending: Map<string, Promise<void>>,
  callId: string,
  completion: void | Promise<void>,
): void | Promise<void> {
  if (!completion) {
    return;
  }
  const tracked = completion.finally(() => {
    if (pending.get(callId) === tracked) {
      pending.delete(callId);
    }
  });
  pending.set(callId, tracked);
  return tracked;
}

/** Settles once the provider sent the result, even if it holds it for a reconnect first. */
function submitAndConfirmProviderToolResult(
  session: RelaySession,
  providerCallId: string,
  result: unknown,
  options?: InternalRealtimeVoiceToolResultOptions,
): void | Promise<void> {
  const bridge: InternalRealtimeVoiceBridge = session.bridge.bridge;
  return (
    session.bridge.submitToolResult(providerCallId, result, options) ??
    bridge.heldToolResultDelivery?.(providerCallId)
  );
}

/** Submits a result; an abort replaces it with the cancellation while the provider still holds it. */
function submitReplaceableProviderToolResult(params: {
  session: RelaySession;
  providerCallId: string;
  result: unknown;
  options?: InternalRealtimeVoiceToolResultOptions;
  signal?: AbortSignal;
}): void | Promise<void> {
  const { session, providerCallId, signal } = params;
  const submitCancellation = () =>
    submitAndConfirmProviderToolResult(
      session,
      providerCallId,
      buildRealtimeVoiceAgentCancelProviderResult(CANCELLED_CONSULT_MESSAGE),
      suppressedToolResultOptions(session),
    );
  if (signal?.aborted) {
    return submitCancellation();
  }
  const submission = submitAndConfirmProviderToolResult(
    session,
    providerCallId,
    params.result,
    params.options,
  );
  if (!submission || !signal) {
    return submission;
  }
  const bridge: InternalRealtimeVoiceBridge = session.bridge.bridge;
  let withdrawn = false;
  const withdraw = () => {
    withdrawn = bridge.withdrawToolResult?.(providerCallId) === true;
  };
  signal.addEventListener("abort", withdraw, { once: true });
  return submission
    .finally(() => signal.removeEventListener("abort", withdraw))
    .then(() => (withdrawn ? submitCancellation() : undefined));
}

export function submitFinalProviderToolResult(params: {
  session: RelaySession;
  callId: string;
  result: unknown;
  options?: InternalRealtimeVoiceToolResultOptions;
  signal?: AbortSignal;
  onAccepted?: () => void;
}): void | Promise<void> {
  const epoch = params.session.toolResultEpoch;
  const providerCallId = resolveRelayProviderToolCallId(params.session, params.callId);
  if (params.session.toolCalls.isProviderCompleted(providerCallId)) {
    if (
      relaySessions.get(params.session.id) === params.session &&
      params.session.toolResultEpoch === epoch
    ) {
      params.onAccepted?.();
    }
    return;
  }
  const pending = params.session.pendingProviderToolResults.get(params.callId);
  if (pending) {
    return pending;
  }
  const submit = () => submitReplaceableProviderToolResult({ ...params, providerCallId });
  const working = params.session.pendingWorkingToolResults.get(params.callId);
  const submitAfterWorking = async () => {
    if (relaySessions.get(params.session.id) !== params.session) {
      return false;
    }
    if (params.session.toolResultEpoch !== epoch) {
      if (!params.session.toolCalls.hasCancelled(params.callId)) {
        return false;
      }
      const cancellationEpoch = params.session.toolResultEpoch;
      await submitAndConfirmProviderToolResult(
        params.session,
        providerCallId,
        buildRealtimeVoiceAgentCancelProviderResult(CANCELLED_CONSULT_MESSAGE),
        suppressedToolResultOptions(params.session),
      );
      if (
        relaySessions.get(params.session.id) !== params.session ||
        params.session.toolResultEpoch !== cancellationEpoch
      ) {
        return false;
      }
      if (
        !params.session.toolCalls.markProviderCompleted([providerCallId]) ||
        !params.session.toolCalls.markAgentCompleted([params.callId])
      ) {
        return false;
      }
      params.session.toolCalls.deleteCancelled(params.callId);
      return false;
    }
    await submit();
    return true;
  };
  const submission = working ? working.then(submitAfterWorking, submitAfterWorking) : submit();
  const accept = () => {
    if (params.session.toolResultEpoch !== epoch) {
      return;
    }
    if (!params.session.toolCalls.markProviderCompleted([providerCallId])) {
      return;
    }
    if (relaySessions.get(params.session.id) === params.session) {
      params.onAccepted?.();
    }
  };
  if (!submission) {
    accept();
    return;
  }
  const completion = submission.then(
    (submitted) => {
      if (submitted !== false) {
        accept();
      }
    },
    (error: unknown) => {
      // A provider that lost its context cannot take the reply, but the call goes on without it.
      if (
        relaySessions.get(params.session.id) !== params.session ||
        params.session.toolResultEpoch === epoch ||
        params.session.toolCalls.hasCancelled(params.callId)
      ) {
        throw error;
      }
    },
  );
  return trackToolResultCompletion(
    params.session.pendingProviderToolResults,
    params.callId,
    completion,
  );
}

export function clearRelayAgentToolCall(session: RelaySession, callId: string): void {
  const registration = session.activeAgentToolCalls.get(callId);
  session.activeAgentToolCalls.delete(callId);
  if (!registration) {
    return;
  }
  const { run } = registration;
  if (
    session.activeAgentRuns.get(run.runId) === run &&
    !hasRelayAgentRunRegistrations(session, run)
  ) {
    session.activeAgentRuns.delete(run.runId);
  }
}
