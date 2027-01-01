import { randomUUID } from "node:crypto";
import type { AgentMessage } from "../../agents/runtime/index.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { persistSessionTranscriptTurn } from "./session-accessor.js";
import { sanitizeTranscriptMessageForStorage } from "./session-accessor.sqlite-transcript-store.js";
import type {
  SessionTranscriptWriteScope,
  TranscriptMessageAppendResult,
} from "./session-accessor.types.js";
import type { SessionSourceAssertion } from "./session-source-authority.js";
import { saveWhenStorageAllows } from "./storage-wait.js";

type SessionTurnHistoryMessage = AgentMessage & { idempotencyKey: string; __openclaw?: unknown };

export type SessionTurnHistory = {
  /**
   * Saves one message, or a tool call with its results, after everything queued before it.
   * `itemIds` are the live assistant stream items the saved text replaces on screen.
   * With `onlyUnsaved`, a message whose key is already saved is skipped and left out of the result.
   * A failed save rejects every later append of this turn, unless `source` refused it.
   */
  append: (
    messages: readonly SessionTurnHistoryMessage[],
    options?: { itemIds?: readonly string[]; onlyUnsaved?: boolean },
  ) => Promise<TranscriptMessageAppendResult<AgentMessage>[]>;
  /** Runs a user message's own save after everything queued before it. */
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
    source?: SessionSourceAssertion;
    signal?: AbortSignal;
  },
): SessionTurnHistory {
  const { runId, config, source, signal, ...scope } = params;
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
        try {
          const turn = await saveWhenStorageAllows(
            () =>
              persistSessionTranscriptTurn(scope, {
                config,
                runId,
                expectedSessionId: scope.sessionId,
                atomicGroup: !options?.onlyUnsaved,
                updateMode: "inline",
                assistantItemIds: options?.itemIds,
                messages: messages.map((message) => ({
                  eventId: randomUUID(),
                  message: sanitizeTranscriptMessageForStorage(message),
                  now: Date.now(),
                  ...(source ? { preparation: { source } } : {}),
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
          if (
            turn.rejectedReason ||
            (!options?.onlyUnsaved && turn.messages.length !== messages.length)
          ) {
            throw new Error("Session changed before the turn was saved");
          }
          // SAFETY: Each result carries the message this call supplied.
          return turn.messages as TranscriptMessageAppendResult<AgentMessage>[];
        } catch (error) {
          source?.();
          failure = { error };
          throw error;
        }
      }),
    user: (persist) =>
      enqueue(async () => {
        await persist();
      }),
  };
}
