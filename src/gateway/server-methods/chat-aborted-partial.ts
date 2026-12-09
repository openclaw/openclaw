import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { Result } from "@openclaw/normalization-core/result";
import type { ErrorShape } from "../../../packages/gateway-protocol/src/index.js";
import { isCliPartialOutputRejected } from "../../agents/failover/error.js";
import { isAgentRunDirectAbortReason } from "../../agents/run-termination.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { trackSessionControllerSourceWork } from "../../sessions/session-controller.mailbox.js";
import {
  getRpcSourceIdentity,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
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

/** Prepare fallible transcript metadata before synchronous cancellation can signal a producer. */
export async function prepareChatAbortSessionSnapshot(
  params: Parameters<typeof loadGatewaySessionEntryReadOnlyInWorker>[0],
): Promise<ChatAbortSessionSnapshot> {
  try {
    return { ok: true, value: await loadGatewaySessionEntryReadOnlyInWorker(params) };
  } catch (error) {
    return { ok: false, error };
  }
}

export type AbortedPartialSnapshot = ReturnType<typeof captureAbortedPartial>;

export type QueuedCollectorAbortOutcome = Result<
  { aborted: boolean; runIds: string[] },
  ErrorShape
>;

/** Retain a failed save when a later cancellation or terminal write also fails. */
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

/** Settle already accepted persistence even when a later cancellation effect failed. */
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

/** Snapshot the stopped reply and the session incarnation it belongs to. */
export function captureAbortedPartial(params: {
  runId: string;
  sessionKey: string;
  sessionId: string;
  agentId?: string;
  text: string;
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
    // Snapshot the incarnation the write targets. Reset can keep the SID, and
    // the guarded writer rechecks both facts inside its commit transaction.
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
        idempotencyKey: `${runId}:assistant`,
        abortMeta: { aborted: true, origin: abortOrigin, runId },
      },
    } as const;
  } catch (error) {
    // Preparation is fallible metadata I/O, never a prerequisite for cancellation.
    return { runId, abortOrigin, ok: false, error } as const;
  }
}

/**
 * Arms one fallback save for a stopped reply when the run's producer starts, so every Stop
 * route (Stop, `/stop`, access loss, parent cascade, reset) keeps the streamed partial without
 * each one capturing it. The save waits for the producer, so a native transcript row wins
 * (the transcript owner skips the fallback when the run already has a settled reply). Only
 * direct aborts save: a restart resumes or owns its own write, and a timeout owns its outcome.
 */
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
  /** The live producer; its signal or the source input's signal may carry the abort. */
  producer: {
    abortSignal: AbortSignal;
    completed: Promise<unknown>;
    /** Lets the producer's owner join the save into its own terminal settlement. */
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
    // Each signal is judged by its own reason: restarts and timeouts own their outcome.
    if (!isAgentRunDirectAbortReason(reason)) {
      return;
    }
    fired = true;
    disarm();
    try {
      // Abort listeners run inside cancellation, before the Stop path clears this buffer.
      const text = context.chatRunState.resolveBuffer(runId, { final: true }).text;
      if (!text?.trim()) {
        return;
      }
      const { sessionKey, sessionId, agentId } = getRpcSourceIdentity(entry);
      const target = entry.input.target;
      const abortOrigin: ChatAbortOrigin =
        asOptionalRecord(reason)?.gatewayStopReason === "stop" ? "stop-command" : "rpc";
      // Resolves to the user-visible warning when the partial was not saved.
      const save = context.trackExecution(async () => {
        let warning: string | undefined;
        try {
          // Session mutations wait for this source work, so the incarnation read here is
          // still the stopped run's own (a reset rotates only after the save settles).
          const session = prepareChatAbortSessionSnapshot({
            cfg: context.getRuntimeConfig(),
            key: sessionKey,
            agentId,
          });
          const producerError = await producer.completed;
          if (isCliPartialOutputRejected(producerError)) {
            return undefined;
          }
          const selected = await session;
          if (
            selected.ok &&
            target &&
            (selected.value.storePath !== target.storeScope ||
              (target.physicalStorePath !== undefined &&
                selected.value.readSource?.path !== target.physicalStorePath))
          ) {
            throw new Error("Aborted partial target does not match the captured store");
          }
          const snapshot = captureAbortedPartial({
            runId,
            sessionKey,
            sessionId,
            agentId,
            text,
            abortOrigin,
            session: selected,
          });
          const { persistAbortedPartial } = await import("./chat-transcript-persistence.js");
          warning = await persistAbortedPartial({ context, snapshot, producerSettled: true });
        } catch (error) {
          // A failed save never turns a clean Stop into a source failure.
          context.logGateway.warn(
            `chat.abort deferred transcript append failed: ${formatErrorMessage(error)}`,
          );
          warning = ABORTED_PARTIAL_PERSISTENCE_WARNING;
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
      });
      entry.adapter.abortedPartialSave = save;
      // The source settles only after this save, so reset, delete and the next turn wait for it.
      trackSessionControllerSourceWork(entry.input, save);
      producer.onSave?.(save);
    } catch (error) {
      // Saving the partial is never a prerequisite for cancellation.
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
  // A finished producer published its own terminal; a later abort has nothing to save.
  void producer.completed.then(disarm, disarm);
}

export const ABORTED_PARTIAL_PERSISTENCE_WARNING =
  "Stopped, but a reply could not be saved to history. Copy any visible text before leaving this chat.";
