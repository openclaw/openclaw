import { randomUUID } from "node:crypto";
import type { AgentMessage } from "../../agents/runtime/index.js";
import { attachSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { persistSessionTranscriptTurn } from "./session-accessor.js";
import { sanitizeTranscriptMessageForStorage } from "./session-accessor.sqlite-transcript-store.js";
import type {
  SessionTranscriptTurnPersistOptions,
  SessionTranscriptWriteScope,
  TranscriptMessageAppendResult,
} from "./session-accessor.types.js";
import {
  captureExternalSessionCommitGuard,
  type SessionSourceAssertion,
} from "./session-source-authority.js";
import { saveWhenStorageAllows } from "./storage-wait.js";

type SessionTurnHistoryMessage = AgentMessage & { idempotencyKey: string; __openclaw?: unknown };

export type SessionTurnHistory = {
  /**
   * Saves one message, or a tool call with its results, after everything queued before it.
   * `itemIds` are the live assistant stream items the saved text replaces on screen, for the
   * whole call or chosen for each message. Chosen ones are replaced even if already saved.
   * With `onlyUnsaved`, a message whose key is already saved is skipped and left out of the result.
   * `prepare` runs once for each message that is not saved yet. If it drops one, nothing is saved
   * and the result is empty. Saved messages are returned as they were saved.
   * With `independent`, a dropped message is left out and the others are still saved.
   * A failed save rejects every later append of this turn, unless `source` refused it.
   */
  append: <T extends SessionTurnHistoryMessage>(
    messages: readonly T[],
    options?: { itemIds?: SessionTranscriptTurnPersistOptions["assistantItemIds"] } & (
      | { onlyUnsaved?: boolean; prepare?: undefined; independent?: undefined }
      | {
          onlyUnsaved?: undefined;
          prepare: (message: T) => T | undefined;
          independent?: boolean;
        }
    ),
  ) => Promise<TranscriptMessageAppendResult<AgentMessage>[]>;
  /**
   * Runs a user message's own save after everything queued before it.
   * While the save waits, `persist` runs again, so it must be safe to repeat.
   */
  user: (persist: () => Promise<unknown>) => Promise<void>;
};

/**
 * Saves a turn's messages to the session in the order they complete, each once.
 * While the database is locked or the disk is full, a save waits until `signal` aborts.
 */
export function createSessionTurnHistory(
  params: SessionTranscriptWriteScope & {
    sessionId: string;
    runId?: string;
    config?: OpenClawConfig;
    cwd?: string;
    source?: SessionSourceAssertion;
    signal?: AbortSignal;
  },
): SessionTurnHistory {
  const { runId, config, cwd, source, signal, ...scope } = params;
  let queue: Promise<unknown> = Promise.resolve();
  let failure: { error: unknown } | undefined;
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queue.then(task);
    queue = run.catch(() => {});
    return run;
  };
  return {
    append: (messages, options) =>
      enqueue(async () => {
        if (failure) {
          throw failure.error;
        }
        const prepare = options?.prepare;
        const dropped = new Error("The message was dropped before it was saved");
        const separate = Boolean(options?.onlyUnsaved || options?.independent);
        const prepared = new Map<number, SessionTurnHistoryMessage | undefined>();
        const prepareOnce = (index: number) => {
          if (prepared.has(index)) {
            return prepared.get(index);
          }
          const message = prepare?.(messages[index]!);
          if (!message && !separate) {
            throw dropped;
          }
          const ready =
            message &&
            attachSessionTranscriptRunId(sanitizeTranscriptMessageForStorage(message), runId);
          prepared.set(index, ready);
          return ready;
        };
        try {
          const turn = await saveWhenStorageAllows(
            () =>
              persistSessionTranscriptTurn(scope, {
                config,
                cwd,
                runId,
                expectedSessionId: scope.sessionId,
                expectedLifecycleRevision: scope.expectedLifecycleRevision,
                expectedWriterRunId: scope.expectedWriterRunId,
                atomicGroup: !separate,
                groupCommit: options?.onlyUnsaved || undefined,
                assertCurrent: separate ? source : undefined,
                updateMode: "inline",
                assistantItemIds: options?.itemIds,
                messages: messages.map((message, index) => ({
                  eventId: randomUUID(),
                  message: sanitizeTranscriptMessageForStorage(message),
                  now: Date.now(),
                  ...(prepare || (source && !separate)
                    ? {
                        workerPreparation: {
                          ...(prepare
                            ? { prepareMessageAfterIdempotencyCheck: () => prepareOnce(index) }
                            : {}),
                          ...(separate
                            ? {}
                            : {
                                beforeFreshMessageCommit: captureExternalSessionCommitGuard(source),
                              }),
                        },
                      }
                    : {}),
                  ...(options?.onlyUnsaved
                    ? {
                        predicate: {
                          kind: "message-unsaved" as const,
                          idempotencyKey: message.idempotencyKey,
                        },
                      }
                    : {}),
                })),
              }),
            signal,
          );
          if (turn.rejectedReason || (!separate && turn.messages.length !== messages.length)) {
            throw new Error("Session changed before the turn was saved", {
              cause: turn.rejectedReason,
            });
          }
          // SAFETY: Each result carries the message this call supplied.
          return turn.messages as TranscriptMessageAppendResult<AgentMessage>[];
        } catch (error) {
          if (error === dropped) {
            return [];
          }
          source?.();
          failure = { error };
          throw error;
        }
      }),
    user: (persist) =>
      enqueue(async () => {
        await saveWhenStorageAllows(persist, signal);
      }),
  };
}
