import { randomUUID } from "node:crypto";
import {
  persistSessionTranscriptTurn,
  type SessionTranscriptTurnPersistOptions,
  type TranscriptMessageAppendResult,
} from "../config/sessions/session-accessor.js";
import { readActiveTranscriptEntryAnchorAsync } from "../config/sessions/session-transcript-anchor-read.js";
import { waitForSessionTranscriptProjection } from "../config/sessions/session-transcript-reconcile.js";
import { captureOwnedTranscriptWriteAssertion } from "../config/sessions/transcript-write-context.js";
import { observeDiagnosticsTimelinePhases } from "../infra/diagnostics-timeline.js";
import type { PersistedUserTurnMessage } from "./user-turn-input.types.js";
import { isUserMessage, resolvePersistedUserTurnMessage } from "./user-turn-transcript.message.js";
import { preparePersistedUserTurnMessageForTranscriptWrite } from "./user-turn-transcript.metadata.js";
import type {
  PersistUserTurnTranscriptParams,
  UserTurnOriginalInputCommit,
  UserTurnTranscriptPersistResult,
  UserTurnTranscriptTarget,
  UserTurnTranscriptTargetResolver,
} from "./user-turn-transcript.types.js";

export type CommittedUserTurnTranscript = TranscriptMessageAppendResult<PersistedUserTurnMessage> &
  Pick<UserTurnTranscriptPersistResult, "sessionEntry">;

export async function resolveUserTurnTranscriptTarget(
  target: UserTurnTranscriptTargetResolver,
): Promise<UserTurnTranscriptTarget | undefined> {
  return typeof target === "function" ? await target() : target;
}

export function admittedUserTurnResult(
  committed: CommittedUserTurnTranscript,
  logicalTurnId: string,
  sessionKey: string,
): UserTurnTranscriptPersistResult | undefined {
  if (!committed.anchor) {
    return undefined;
  }
  return {
    ...committed,
    admission: { ...committed.anchor, logicalTurnId, role: "user" },
    sessionFile: sessionKey,
  };
}

export async function resolveCommittedUserTurnTranscript(
  originalCommit: CommittedUserTurnTranscript,
  params: PersistUserTurnTranscriptParams,
): Promise<UserTurnTranscriptPersistResult | undefined> {
  let committed = originalCommit;
  if (!committed.anchor) {
    using phase = observeDiagnosticsTimelinePhases("persist.transcript.projection");
    const assertCurrent = captureOwnedTranscriptWriteAssertion(params);
    await waitForSessionTranscriptProjection(params);
    phase.mark("persist.transcript.anchor");
    const anchor = await readActiveTranscriptEntryAnchorAsync({
      ...params,
      entryId: committed.messageId,
    });
    assertCurrent();
    if (anchor) {
      committed = { ...committed, anchor };
    }
  }
  return admittedUserTurnResult(committed, params.logicalTurnId ?? randomUUID(), params.sessionKey);
}

function originalInputCommit(
  message: PersistedUserTurnMessage,
  anchor: UserTurnOriginalInputCommit["anchor"],
  entry: CommittedUserTurnTranscript["sessionEntry"],
): UserTurnOriginalInputCommit {
  return {
    message,
    anchor,
    ...(entry?.sessionId === anchor.sessionId
      ? { sessionOccurrence: { lifecycleRevision: entry.lifecycleRevision } }
      : {}),
  };
}

export async function persistUserTurnTranscript(
  params: PersistUserTurnTranscriptParams & {
    onCommitted?: (
      committed: CommittedUserTurnTranscript,
      acceptCompletion: (complete: () => Promise<void>) => void,
    ) => void;
  },
): Promise<UserTurnTranscriptPersistResult | undefined> {
  const message = resolvePersistedUserTurnMessage(params);
  if (!message) {
    return undefined;
  }
  let committedWithoutAnchor = false;

  const turn = await persistSessionTranscriptTurn(
    {
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      sessionEntry: params.sessionEntry,
      sessionStore: params.sessionStore,
      storePath: params.storePath,
      agentId: params.agentId,
      threadId: params.threadId,
    },
    {
      cwd: params.cwd,
      // SAFETY: Recorder targets carry the host's loaded config; their public contract keeps it opaque.
      config: params.config as SessionTranscriptTurnPersistOptions["config"],
      expectedSessionId: params.expectedSessionId,
      initialSessionEntry: params.initialSessionEntry,
      expectedSessionState: params.expectedSessionState,
      sessionLifecyclePatch: params.sessionLifecyclePatch,
      updateMode: params.updateMode ?? "inline",
      onMessageCommitted: (result, acceptCompletion, committedTurn) => {
        if (!isUserMessage(result.message)) {
          return;
        }
        if (committedTurn) {
          params.onCommitted?.(
            { ...result, message: result.message, ...committedTurn },
            acceptCompletion,
          );
        }
        if (!result.appended) {
          return;
        }
        if (result.anchor) {
          params.onOriginalInputCommitted?.(
            originalInputCommit(result.message, result.anchor, committedTurn?.sessionEntry),
          );
        } else {
          committedWithoutAnchor = true;
        }
      },
      messages: [
        {
          message,
          idempotencyLookup: "scan",
          workerPreparation: {
            beforeFreshMessageCommit: params.beforeFreshMessageCommit,
            prepareMentionInvitation: params.prepareMentionInvitation
              ? (candidate) =>
                  isUserMessage(candidate)
                    ? params.prepareMentionInvitation?.(candidate)
                    : undefined
              : undefined,
            prepareMessageAfterIdempotencyCheck: (candidate) =>
              preparePersistedUserTurnMessageForTranscriptWrite(
                // SAFETY: Preparation receives the typed user message above; goal preparation only adds metadata.
                candidate as PersistedUserTurnMessage,
                params,
              ),
          },
        },
      ],
    },
  );
  const result = turn.messages[0];
  if (!result || !isUserMessage(result.message)) {
    return undefined;
  }
  const appended = await resolveCommittedUserTurnTranscript(
    {
      ...result,
      message: result.message,
      sessionEntry: turn.sessionEntry,
    },
    params,
  );
  if (!appended) {
    return undefined;
  }
  if (committedWithoutAnchor && appended.appended) {
    params.onOriginalInputCommitted?.(
      originalInputCommit(appended.message, appended.admission, turn.sessionEntry),
    );
  }

  return appended;
}
