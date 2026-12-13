import {
  isSessionRunActive,
  isSessionRunActiveForKey,
} from "../sessions/session-controller.queries.js";
import { logMessageProcessed, logMessageQueued, logSessionStateChange } from "./diagnostic.js";

type MessageLifecycleRef = {
  sessionId?: string;
  sessionKey?: string;
};

export function createDiagnosticMessageLifecycle(
  params: MessageLifecycleRef & {
    enabled: boolean;
    channel: string;
    source: string;
    runId?: string;
    chatId?: number | string;
    messageId?: number | string;
    processingReason?: string;
    startedAtMs?: number;
    trackSessionState: boolean;
    agentId?: string;
    userPrompt?: string;
  },
) {
  const startedAtMs = params.startedAtMs ?? Date.now();
  const resolveRef = (override?: MessageLifecycleRef): MessageLifecycleRef => ({
    sessionId: override?.sessionId ?? params.sessionId,
    sessionKey: override?.sessionKey ?? params.sessionKey,
  });
  const resolveState = (ref: MessageLifecycleRef, inactive: "idle" | "waiting") =>
    (
      ref.sessionKey
        ? isSessionRunActiveForKey(ref.sessionKey)
        : ref.sessionId && isSessionRunActive(ref.sessionId)
    )
      ? "processing"
      : inactive;
  // Processed events still matter without a session ref; queue-depth/state events do not.
  const canTrackSessionState = (ref: MessageLifecycleRef): boolean =>
    params.enabled && params.trackSessionState && Boolean(ref.sessionId || ref.sessionKey);

  return {
    markProcessing(): void {
      const ref = resolveRef();
      if (!canTrackSessionState(ref)) {
        return;
      }
      logMessageQueued({
        sessionId: ref.sessionId,
        sessionKey: ref.sessionKey,
        channel: params.channel,
        source: params.source,
      });
      logSessionStateChange({
        sessionId: ref.sessionId,
        sessionKey: ref.sessionKey,
        state: resolveState(ref, "waiting"),
        reason: params.processingReason,
      });
    },

    markIdle(reason?: string, override?: MessageLifecycleRef): void {
      const ref = resolveRef(override);
      if (!canTrackSessionState(ref)) {
        return;
      }
      logSessionStateChange({
        sessionId: ref.sessionId,
        sessionKey: ref.sessionKey,
        state: resolveState(ref, "idle"),
        consumeQueuedTurn: true,
        reason,
      });
    },

    markProcessed(
      outcome: "completed" | "skipped" | "error",
      options?: MessageLifecycleRef & {
        answerDelivered?: boolean;
        durationMs?: number;
        reason?: string;
        error?: string;
        userPrompt?: string;
        finalResponse?: string;
      },
    ): void {
      if (!params.enabled) {
        return;
      }
      const ref = resolveRef(options);
      logMessageProcessed({
        runId: params.runId,
        channel: params.channel,
        chatId: params.chatId,
        messageId: params.messageId,
        sessionId: ref.sessionId,
        sessionKey: ref.sessionKey,
        agentId: params.agentId,
        durationMs: options?.durationMs ?? Date.now() - startedAtMs,
        outcome,
        answerDelivered: options?.answerDelivered,
        reason: options?.reason,
        error: options?.error,
        userPrompt: options?.userPrompt ?? params.userPrompt,
        finalResponse: options?.finalResponse,
      });
    },
  };
}
