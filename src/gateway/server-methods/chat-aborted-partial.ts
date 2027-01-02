import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { Result } from "@openclaw/normalization-core/result";
import { WorkerTaskQueueAbortError } from "@openclaw/worker-runtime";
import type { ErrorShape } from "../../../packages/gateway-protocol/src/index.js";
import { isCliPartialOutputRejected } from "../../agents/failover/error.js";
import {
  isAgentRunDirectAbortReason,
  readAgentRunAbortCause,
} from "../../agents/run-termination.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { trackSessionControllerSourceWork } from "../../sessions/session-controller.mailbox.js";
import {
  getRpcSourceIdentity,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import { SessionWatchdogError } from "../../sessions/session-controller.watchdog-error.js";
import { onInternalSessionTranscriptUpdate } from "../../sessions/transcript-events.js";
import { runInDetachedAsyncContext } from "../../shared/detached-async-context.js";
import { isRequestedChatStop } from "../chat-abort-diagnostics.js";
import { chatAbortMessageKey } from "../chat-abort-message.js";
import { readSavedAssistantItemIds } from "../server-chat-transcript-publication.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import { loadGatewaySessionEntryReadOnlyInWorker } from "../session-utils.js";
import { broadcastChatError } from "./chat-broadcast.js";
import type { GatewayRequestContext } from "./types.js";

export type ChatAbortOrigin = "rpc" | "stop-command" | "placement-abandon";

export type ChatAbortSessionSnapshot = Result<
  Pick<
    Awaited<ReturnType<typeof loadGatewaySessionEntryReadOnlyInWorker>>,
    "cfg" | "storePath" | "entry" | "canonicalKey" | "agentId" | "readSource"
  >,
  unknown
>;

export async function prepareChatAbortSessionSnapshot(
  params: Parameters<typeof loadGatewaySessionEntryReadOnlyInWorker>[0],
): Promise<ChatAbortSessionSnapshot> {
  try {
    const value = await loadGatewaySessionEntryReadOnlyInWorker({
      ...params,
      reuseAdmittedStore: params.pointRead,
    });
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error };
  }
}

export type AbortedPartialSnapshot = ReturnType<typeof captureAbortedPartial>;

export function requireCapturedSessionStore(
  session: ChatAbortSessionSnapshot,
  target: { storeScope: string; physicalStorePath?: string } | undefined,
): ChatAbortSessionSnapshot {
  return session.ok &&
    target &&
    (session.value.storePath !== target.storeScope ||
      (target.physicalStorePath !== undefined &&
        session.value.readSource?.path !== target.physicalStorePath))
    ? {
        ok: false,
        error: new Error("Aborted partial target does not match the captured store"),
      }
    : session;
}

export type QueuedCollectorAbortOutcome = Result<
  { aborted: boolean; runIds: string[] },
  ErrorShape
>;

export function abortedPartialPersistenceError(
  error: unknown,
  warning: string | undefined,
): unknown {
  if (!warning) {
    return error;
  }
  const message = `${formatErrorMessage(error)} ${warning}`;
  return error instanceof SessionMutationAuthorizationChangedError
    ? new SessionMutationAuthorizationChangedError({ ...error.error, message })
    : new Error(message, { cause: error });
}

export async function settleChatAbortPersistence(
  finish: () => Promise<void>,
  failure: { error: unknown } | undefined,
): Promise<void> {
  try {
    await finish();
  } catch (error) {
    if (!failure) {
      throw error;
    }
    throw new AggregateError([failure.error, error], "Chat cancellation and persistence failed", {
      cause: error,
    });
  }
  if (failure) {
    throw failure.error;
  }
}

export function captureAbortedPartial(params: {
  runId: string;
  sessionKey: string;
  sessionId: string;
  agentId?: string;
  text: string;
  displayText?: string;
  abortOrigin: ChatAbortOrigin;
  session?: ChatAbortSessionSnapshot;
}) {
  const { runId, abortOrigin } = params;
  try {
    const session = params.session;
    if (!session) {
      throw new Error("Aborted partial transcript metadata is unavailable");
    }
    if (!session.ok) {
      throw session.error;
    }
    const { cfg, storePath, entry, canonicalKey, agentId } = session.value;
    if (entry?.sessionId !== params.sessionId) {
      throw new Error("Aborted partial transcript session changed before persistence");
    }
    return {
      runId,
      abortOrigin,
      ok: true,
      value: {
        sessionKey: canonicalKey,
        sessionId: params.sessionId,
        expectedSessionId: params.sessionId,
        expectedLifecycleRevision: entry.lifecycleRevision ?? null,
        agentId,
        storePath,
        config: cfg,
        message: params.text,
        ...(params.displayText === undefined ? {} : { displayMessage: params.displayText }),
        idempotencyKey: chatAbortMessageKey(runId),
        abortMeta: { aborted: true, origin: abortOrigin, runId },
      },
    } as const;
  } catch (error) {
    return { runId, abortOrigin, ok: false, error } as const;
  }
}

export function armAbortedPartialFallback(params: {
  context: Pick<
    GatewayRequestContext,
    | "chatRunState"
    | "trackExecution"
    | "logGateway"
    | "broadcast"
    | "nodeSendToSession"
    | "agentRunSeq"
    | "getRuntimeConfig"
  >;
  runId: string;
  entry: RpcSourceRef;
  producer: {
    abortSignal: AbortSignal;
    completed: Promise<unknown>;
    onSave?: (save: Promise<unknown>) => void;
  };
}): void {
  const { context, runId, entry, producer } = params;
  const abortSignals = [producer.abortSignal, entry.input.abortSignal];
  if (entry.adapter.controlUiVisible === false || abortSignals.some((s) => s.aborted)) {
    return;
  }
  let fired = false;
  const onAbort = (reason: unknown) => {
    if (fired) {
      return;
    }
    if (!isAgentRunDirectAbortReason(reason) && !(reason instanceof SessionWatchdogError)) {
      return;
    }
    fired = true;
    disarm();
    try {
      const readBuffer = context.chatRunState.captureStoppedBuffer(runId);
      const { text } = readBuffer();
      if (!text?.trim()) {
        return;
      }
      const { sessionKey, sessionId, agentId } = getRpcSourceIdentity(entry);
      const target = entry.input.target;
      const abortOrigin: ChatAbortOrigin =
        asOptionalRecord(reason)?.gatewayStopReason === "stop" ? "stop-command" : "rpc";
      const savePartial = async () => {
        let warning: string | undefined;
        const savedItemIds: string[] = [];
        const stopListening = onInternalSessionTranscriptUpdate((update) => {
          if (
            update.target?.sessionKey !== sessionKey ||
            (agentId && update.target.agentId !== agentId)
          ) {
            return;
          }
          savedItemIds.push(...readSavedAssistantItemIds(update));
        });
        const lookup = new AbortController();
        let pending: Promise<ChatAbortSessionSnapshot> | undefined;
        try {
          pending = prepareChatAbortSessionSnapshot({
            cfg: context.getRuntimeConfig(),
            key: sessionKey,
            agentId,
            signal: lookup.signal,
            pointRead: isRequestedChatStop(readAgentRunAbortCause(reason)) ? true : undefined,
          });
          const producerError = await producer.completed;
          if (isCliPartialOutputRejected(producerError)) {
            return undefined;
          }
          const selected = requireCapturedSessionStore(await pending, target);
          pending = undefined;
          const snapshot = captureAbortedPartial({
            runId,
            sessionKey,
            sessionId,
            agentId,
            text,
            displayText: readBuffer(savedItemIds).displayText,
            abortOrigin,
            session: selected,
          });
          const { persistAbortedPartial } = await import("./chat-transcript-persistence.js");
          warning = await persistAbortedPartial({ context, snapshot, producerSettled: true });
        } catch (error) {
          context.logGateway.warn(
            `chat.abort deferred transcript append failed: ${formatErrorMessage(error)}`,
          );
          warning = ABORTED_PARTIAL_PERSISTENCE_WARNING;
        } finally {
          stopListening();
          if (pending) {
            lookup.abort(new WorkerTaskQueueAbortError("Stopped reply was discarded"));
            await pending;
          }
        }
        if (warning) {
          try {
            broadcastChatError({
              terminalEntry: undefined,
              context,
              runId,
              sessionKey,
              agentId,
              errorMessage: warning,
              stopReason: "aborted-partial-persistence-failed",
            });
          } catch (error) {
            context.logGateway.warn(
              `chat.abort persistence warning delivery failed: ${formatErrorMessage(error)}`,
            );
          }
        }
        return warning;
      };
      const save = context.trackExecution(() => runInDetachedAsyncContext(savePartial));
      entry.adapter.abortedPartialSave = save;
      trackSessionControllerSourceWork(entry.input, save);
      producer.onSave?.(save);
    } catch (error) {
      context.logGateway.warn(`chat.abort partial capture failed: ${formatErrorMessage(error)}`);
    }
  };
  const listeners = abortSignals.map((signal) => {
    const listener = () => onAbort(signal.reason);
    signal.addEventListener("abort", listener, { once: true });
    return { signal, listener };
  });
  const disarm = () => {
    for (const { signal, listener } of listeners) {
      signal.removeEventListener("abort", listener);
    }
  };
  void producer.completed.then(disarm, disarm);
}

export const ABORTED_PARTIAL_PERSISTENCE_WARNING =
  "Stopped, but a reply could not be saved to history. Copy any visible text before leaving this chat.";
