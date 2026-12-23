import { buildRealtimeVoiceAgentCancelProviderResult } from "../../../talk/agent-run-control-shared.js";
import { readSpeakableRealtimeVoiceToolResult } from "../../../talk/consult-question.js";
import type { RealtimeVoiceToolResultOptions } from "../../../talk/provider-types.js";
import { buildRelayConsultSpeechPrompt, getRelayRunSpeech } from "./run-speech.js";
import {
  broadcastToOwner,
  hasRelayAgentRunRegistrations,
  relaySessions,
  resolveRelayProviderToolCallId,
  type RelaySession,
} from "./state.js";

export function suppressedToolResultOptions(
  session: RelaySession,
): RealtimeVoiceToolResultOptions | undefined {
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
  if (params.final) {
    session.runSpeech?.finishCall(params.callId);
  }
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

export function submitFinalProviderToolResult(params: {
  session: RelaySession;
  callId: string;
  result: unknown;
  options?: RealtimeVoiceToolResultOptions;
  onAccepted?: () => void;
  onSubmitted?: () => void;
  withinSpeechTurn?: true;
  silent?: boolean;
}): void | Promise<void> {
  const epoch = params.session.toolResultEpoch;
  const providerCallId = resolveRelayProviderToolCallId(params.session, params.callId);
  const speech = getRelayRunSpeech(params.session);
  const speakRetiredResult = () => {
    const text = readSpeakableRealtimeVoiceToolResult(params.result);
    if (text && !params.silent && params.options?.suppressResponse !== true) {
      params.session.bridge.sendUserMessage(buildRelayConsultSpeechPrompt(text));
    } else {
      speech.responseDone(true);
    }
  };
  if (!params.withinSpeechTurn && speech.takeRetiredProviderCall(providerCallId)) {
    return speech.submit(
      () => {
        speakRetiredResult();
        params.onAccepted?.();
      },
      { isCurrent: () => !params.session.toolCalls.isAgentCompleted(params.callId) },
    );
  }
  if (params.session.toolCalls.isProviderCompleted(providerCallId)) {
    if (
      relaySessions.get(params.session.id) === params.session &&
      params.session.toolResultEpoch === epoch
    ) {
      if (!speech.isRetiredProviderCall(providerCallId)) {
        params.onSubmitted?.();
      }
      params.onAccepted?.();
    }
    return;
  }
  const pending = params.session.pendingProviderToolResults.get(params.callId);
  if (pending) {
    return pending;
  }
  const options = params.silent ? suppressedToolResultOptions(params.session) : params.options;
  const send = (): void | Promise<void> => {
    if (params.session.toolCalls.isProviderCompleted(providerCallId)) {
      if (!speech.isRetiredProviderCall(providerCallId)) {
        params.onSubmitted?.();
      }
      return;
    }
    const submitted = params.session.bridge.submitToolResult(
      providerCallId,
      params.result,
      options,
    );
    if (submitted) {
      return submitted.then(() => params.onSubmitted?.());
    }
    params.onSubmitted?.();
  };
  const submit = () =>
    params.withinSpeechTurn
      ? send()
      : speech.submit(
          () => {
            if (speech.takeRetiredProviderCall(providerCallId)) {
              speakRetiredResult();
              return;
            }
            if (params.session.toolCalls.isProviderCompleted(providerCallId)) {
              speech.responseDone(true);
            }
            return send();
          },
          {
            muted: params.silent,
            noResponse: options?.suppressResponse === true,
            isCurrent: () => !params.session.toolCalls.isAgentCompleted(params.callId),
          },
        );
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
      await params.session.bridge.submitToolResult(
        providerCallId,
        buildRealtimeVoiceAgentCancelProviderResult(
          "OpenClaw cancelled this consult before completion. Do not restart it.",
        ),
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
  const completion = submission.then((submitted) => {
    if (submitted !== false) {
      accept();
    }
  });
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
