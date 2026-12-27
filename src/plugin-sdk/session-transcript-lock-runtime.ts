import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import {
  resolveSessionTranscriptRuntimeTarget,
  withTranscriptWriteLock,
  withTranscriptWriteSequence,
  type SessionTranscriptWriteLockAccessorContext,
  type TranscriptMessageAppendOptions,
  type TranscriptMessageAppendResult,
  type TranscriptUpdatePayload,
} from "../config/sessions/session-accessor.js";
import { publishTranscriptUpdate } from "../config/sessions/session-accessor.sqlite-events.js";
import { readCommittedTranscriptMessageSequence } from "../config/sessions/session-accessor.sqlite-transcript-sequences.js";
import { appendExpectedSessionTranscriptTurn } from "../config/sessions/session-accessor.sqlite-transcript-turn.js";
import type {
  LockedTranscriptMessageAppendOptions,
  SessionTranscriptWriteScope,
} from "../config/sessions/session-accessor.types.js";
import { assertLegacyTranscriptPreparation } from "../config/sessions/session-transcript-preparation.js";
import { withOwnedSessionTranscriptWriterFence } from "../config/sessions/transcript-write-context.js";
import { warnSessionTranscriptPreparationDeprecation } from "../plugins/compat/session-transcript-preparation-deprecation.js";
import { normalizeAgentId } from "../routing/session-key.js";
import { projectSessionTranscriptAppendOptions } from "./session-transcript-append-options.js";
import {
  formatSessionTranscriptMemoryHitKey,
  type SessionTranscriptMemoryHitKey,
  type SessionTranscriptReadParams,
} from "./session-transcript-memory-hit.js";

export type InternalSessionTranscriptTarget = {
  agentId: string;
  memoryKey: SessionTranscriptMemoryHitKey;
  sessionId: string;
  sessionKey: string;
  targetKind: "runtime-session";
};

export type InternalSessionTranscriptWriteLockParams = SessionTranscriptReadParams & {
  config?: TranscriptMessageAppendOptions<unknown>["config"];
};

export type InternalSessionTranscriptWriteLockContext = {
  appendMessage: <TMessage>(
    options: Omit<LockedTranscriptMessageAppendOptions<TMessage>, "config">,
  ) => Promise<TranscriptMessageAppendResult<TMessage> | undefined>;
  publishUpdate: (update?: TranscriptUpdatePayload) => Promise<void>;
  readEvents: () => Promise<unknown[]>;
  readMessageFacts: SessionTranscriptWriteLockAccessorContext["readMessageFacts"];
  target: InternalSessionTranscriptTarget;
};

export type SessionTranscriptWriteLockParams = InternalSessionTranscriptWriteLockParams;

export type SessionTranscriptWriteContext = Omit<
  InternalSessionTranscriptWriteLockContext,
  "appendMessage"
> & {
  appendMessage: <TMessage>(
    options: Omit<
      LockedTranscriptMessageAppendOptions<TMessage>,
      | "config"
      | "prepareMessageAfterIdempotencyCheck"
      | "prepareMessageAfterIdempotencyCheckAsync"
      | "beforeFreshMessageCommit"
    >,
  ) => Promise<TranscriptMessageAppendResult<TMessage> | undefined>;
};

export async function withSessionTranscriptWrite<T>(
  params: SessionTranscriptWriteLockParams,
  run: (context: SessionTranscriptWriteContext) => Promise<T> | T,
): Promise<T> {
  return await withProjectedSessionTranscriptWriteLock(
    params,
    run,
    (context) => context,
    "sequence",
  );
}

export async function withProjectedSessionTranscriptWriteLock<
  T,
  TContext extends InternalSessionTranscriptWriteLockContext,
>(
  params: InternalSessionTranscriptWriteLockParams,
  run: (context: TContext) => Promise<T> | T,
  projectContext: (
    context: InternalSessionTranscriptWriteLockContext,
    locked: SessionTranscriptWriteLockAccessorContext,
  ) => TContext,
  mode: "lock" | "sequence" = "lock",
  legacyMethod:
    | "withSessionTranscriptWriteLock"
    | "withCodexSessionTranscriptMirrorWriteLock" = "withSessionTranscriptWriteLock",
): Promise<T> {
  if (mode === "lock") {
    assertLegacyTranscriptPreparation(params);
    warnSessionTranscriptPreparationDeprecation(
      legacyMethod,
      legacyMethod === "withCodexSessionTranscriptMirrorWriteLock"
        ? "withCodexSessionTranscriptMirrorWrite"
        : "withSessionTranscriptWrite",
    );
  }
  const storageTarget = await resolveSessionTranscriptRuntimeTarget(params, params.config);
  const agentId = normalizeAgentId(storageTarget.agentId);
  const target: InternalSessionTranscriptTarget = {
    agentId,
    memoryKey: formatSessionTranscriptMemoryHitKey({
      agentId,
      sessionId: storageTarget.sessionId,
    }),
    sessionId: storageTarget.sessionId,
    sessionKey: storageTarget.sessionKey,
    targetKind: "runtime-session",
  };
  const boundScope = {
    ...params,
    ...storageTarget,
  };
  const queuedUpdates: Array<TranscriptUpdatePayload | undefined> = [];
  let callbackClosed = false;
  const whileOpen = <R>(operation: () => Promise<R>): Promise<R> => {
    if (callbackClosed) {
      return Promise.reject(new Error("Transcript write context is closed"));
    }
    return operation();
  };
  const guardProjectedContext = (
    locked: SessionTranscriptWriteLockAccessorContext,
  ): SessionTranscriptWriteLockAccessorContext => ({
    publishUpdate: (update) => whileOpen(() => locked.publishUpdate(update)),
    readEvents: () => whileOpen(locked.readEvents),
    readMessageFacts: (query) => whileOpen(() => locked.readMessageFacts(query)),
    replaceEvents: (events) => whileOpen(() => locked.replaceEvents(events)),
    appendMessage: (options) =>
      whileOpen(() => locked.appendMessage(projectSessionTranscriptAppendOptions(options))),
    appendMessageWithMessageSequence: (options) =>
      whileOpen(() =>
        locked.appendMessageWithMessageSequence(projectSessionTranscriptAppendOptions(options)),
      ),
  });
  const runOpen = async (context: TContext) => {
    try {
      const result = run(context);
      if (!isPromiseLike(result)) {
        callbackClosed = true;
      }
      return await result;
    } finally {
      callbackClosed = true;
    }
  };
  const write = mode === "sequence" ? withTranscriptWriteSequence : withTranscriptWriteLock;
  return await write(boundScope, async (locked) => {
    const result = await runOpen(
      projectContext(
        {
          target,
          readEvents: () => whileOpen(locked.readEvents),
          readMessageFacts: (query) => whileOpen(() => locked.readMessageFacts(query)),
          appendMessage: (options) =>
            whileOpen(() =>
              locked.appendMessage({
                ...projectSessionTranscriptAppendOptions(options),
                ...(params.config !== undefined ? { config: params.config } : {}),
              }),
            ),
          publishUpdate: (update) =>
            whileOpen(async () => {
              queuedUpdates.push(update ? { ...update } : undefined);
            }),
        },
        guardProjectedContext(locked),
      ),
    );
    for (const update of queuedUpdates) {
      await locked.publishUpdate(update);
    }
    return result;
  });
}

export type SessionTranscriptMirrorBatchParams<TMessage = unknown> =
  InternalSessionTranscriptWriteLockParams & {
    assertCurrent?: () => void;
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

export async function appendSessionTranscriptMirrorBatch(
  params: SessionTranscriptMirrorBatchParams,
): Promise<boolean> {
  const { assertCurrent, config, cwd, messages, onCommitted, onPublishError, ...requested } =
    params;
  const target = await resolveSessionTranscriptRuntimeTarget(requested, config, {
    keyFormat: "agent-qualified",
  });
  const scope: SessionTranscriptWriteScope = withOwnedSessionTranscriptWriterFence({
    ...requested,
    ...target,
  });
  const turn = await appendExpectedSessionTranscriptTurn(scope, {
    groupCommit: true,
    assertCurrent,
    config,
    cwd,
    expectedLifecycleRevision: scope.expectedLifecycleRevision,
    expectedOwner: scope.expectedOwner,
    expectedSessionId: target.sessionId,
    expectedWriterRunId: scope.expectedWriterRunId,
    keyFormat: "agent-qualified",
    messages: messages.map((message) => ({ message, idempotencyLookup: "scan" as const })),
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
    sessionFile: target.sessionKey,
  }).catch((error: unknown) => {
    if (error instanceof Error && error.name === "TranscriptTurnAdmissionConflictError") {
      return undefined;
    }
    throw error;
  });
  return turn !== undefined && !turn.rejectedReason;
}
