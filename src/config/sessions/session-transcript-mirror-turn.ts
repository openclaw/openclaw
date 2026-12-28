import type { OpenClawConfig } from "../types.openclaw.js";
import { publishTranscriptUpdate } from "./session-accessor.sqlite-events.js";
import { readCommittedTranscriptMessageSequence } from "./session-accessor.sqlite-transcript-sequences.js";
import { appendExpectedSessionTranscriptTurn } from "./session-accessor.sqlite-transcript-turn.js";
import type {
  SessionTranscriptWriteScope,
  TranscriptMessageAppendResult,
  TranscriptUpdatePayload,
} from "./session-accessor.types.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";

export type SessionTranscriptMirrorTurn<TMessage = unknown> = {
  assertCurrent?: () => void;
  config?: OpenClawConfig;
  cwd?: string;
  messages: readonly unknown[];
  onCommitted: (
    receipt: TranscriptMessageAppendResult<TMessage> & {
      lifecycleRevision?: string;
      messageSeq?: number;
    },
  ) => TranscriptUpdatePayload | undefined;
  onPublishError: (error: unknown) => void;
};

/** Saves mirrored messages in one transaction, shared with other waiting chats. False: use a locked write. */
export async function appendSessionTranscriptMirrorTurn(
  scope: SessionTranscriptWriteScope & { sessionId: string; sessionKey: string },
  mirror: SessionTranscriptMirrorTurn,
): Promise<boolean> {
  const { assertCurrent, config, cwd, messages, onCommitted, onPublishError } = mirror;
  const turn = await appendExpectedSessionTranscriptTurn(scope, {
    groupCommit: true,
    assertCurrent,
    config,
    cwd,
    expectedLifecycleRevision: scope.expectedLifecycleRevision,
    expectedOwner: scope.expectedOwner,
    expectedSessionId: scope.sessionId,
    expectedWriterRunId: scope.expectedWriterRunId,
    keyFormat: "agent-qualified",
    messages: messages.map((message) => {
      const idempotencyKey = readMessageIdempotencyKey(message);
      return {
        message,
        idempotencyLookup: "caller-checked",
        ...(idempotencyKey ? { predicate: { kind: "message-unsaved", idempotencyKey } } : {}),
      };
    }),
    onMessageCommitted: (receipt, acceptCompletion, committed) =>
      acceptCompletion(async () => {
        const update = onCommitted({
          ...receipt,
          lifecycleRevision: committed?.sessionEntry?.lifecycleRevision,
          messageSeq: readCommittedTranscriptMessageSequence(receipt),
        });
        if (update) {
          await publishTranscriptUpdate(scope, update).catch(onPublishError);
        }
      }),
    sessionFile: scope.sessionKey,
  });
  return !turn.rejectedReason;
}
