import { isDeepStrictEqual } from "node:util";
import { isMainThread } from "node:worker_threads";
import { asOptionalRecord, isRecord } from "@openclaw/normalization-core/record-coerce";
import { readSessionTranscriptRunId } from "../../sessions/transcript-events.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { prepareModelPromptProjection } from "../../sessions/user-turn-transcript.message.js";
import { isOpenClawDeliveryMirrorAssistantMessage } from "../../shared/transcript-only-openclaw-assistant.js";
import type { SessionTranscriptWriteScope } from "./session-accessor.sqlite-contract.js";
import {
  captureLifecycleDatabaseScope,
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { readActiveTranscriptEntryAnchor } from "./session-accessor.sqlite-transcript-admitted-read.js";
import {
  rewriteNativeAssistantTranscriptMessageForRun,
  rewriteNativeTranscriptMessageAtAnchor,
} from "./session-accessor.sqlite-transcript-message-rewrite.js";
import { withTranscriptWriteSequence } from "./session-accessor.sqlite-transcript-write.js";
import type { SessionTranscriptAccessScope } from "./session-accessor.types.js";
import { withSessionActorStorage } from "./session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "./session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "./session-actor-storage-result.js";
import { runSessionEntryWorkerOperation } from "./session-entry-patch.js";
import type { SessionEntryReadSource } from "./session-entry-read-source.types.js";
import { executeSessionMessageRewriteOperation } from "./session-message-rewrite-domain.js";
import type {
  SessionMessageRewriteCommitted,
  SessionMessageRewriteSelection,
} from "./session-transcript-mutation.types.js";
import { startSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import type { SessionLifecycleRevisionExpectation } from "./session-transcript-turn-lifecycle.types.js";
import { SessionTranscriptWriterClaimReboundError } from "./session-transcript-writer-claim-error.js";
import {
  sameExactTranscriptEntryAnchor,
  type TranscriptEntryAnchor,
} from "./transcript-entry-anchor.js";
import {
  assertOwnedTranscriptWriteCommit,
  captureOwnedTranscriptWriteAssertion,
  withOwnedSessionTranscriptWriterFence,
} from "./transcript-write-context.js";

type MessageRewriteResult<T> = {
  generation: string;
  messageId: string;
  message: T;
  unchanged?: true;
};

async function rewritePreparedTranscriptMessage<T>(
  params: {
    scope: SessionTranscriptWriteScope;
    readSource?: SessionEntryReadSource;
    target: SessionMessageRewriteSelection["target"];
    expectedEntry?: SessionMessageRewriteSelection["expectedEntry"];
    assertCurrent?: () => void;
  } & (
    | { prepare(message: unknown, messageId?: string): T | undefined }
    | { modelPromptProjection: string }
  ),
): Promise<MessageRewriteResult<T> | null> {
  const requested = params.readSource
    ? { ...params.scope, agentId: params.readSource.agentId, storePath: params.readSource.path }
    : params.scope;
  const assertCurrent = () => params.assertCurrent?.();
  const authority = { assertCurrent, authorize: assertCurrent };
  if (captureSessionActorStorageOwner(requested, authority)) {
    const captured = await withSessionActorStorage(
      requested,
      { authority, lifetime: { assertCurrent, assertReadable: assertCurrent } },
      async (memory) => {
        const scope = {
          ...requested,
          agentId: memory.agentId,
          storePath: memory.path,
          sessionId:
            requested.sessionId ?? memory.actor.snapshot(memory.authority)?.entry?.sessionId,
        };
        if (!scope.sessionId) {
          return { result: null };
        }
        const input = {
          scope: { ...scope, sessionId: scope.sessionId },
          target: params.target,
          expectedEntry: params.expectedEntry,
        };
        const expected = await memory.actor.storage.read(
          { type: "session.rewrite.prepare", input },
          memory.authority,
        );
        assertCurrent();
        if (!expected) {
          return { result: null };
        }
        const expectedMessageId =
          typeof expected.event.id === "string" ? expected.event.id : undefined;
        const message =
          "prepare" in params
            ? params.prepare(expected.event.message, expectedMessageId)
            : prepareModelPromptProjection(expected.event.message, params.modelPromptProjection);
        const committed = readSessionActorStorageResult(
          await memory.actor.storage.mutate(
            {
              type: "session.rewrite.commit",
              input: {
                ...input,
                expected,
                message,
                returnUnchanged: "modelPromptProjection" in params,
              },
            },
            memory.authority,
          ),
        );
        return {
          // SAFETY: The typed preparer or closed projection owns the replacement message.
          result: committed.result as MessageRewriteResult<T> | null,
        };
      },
    );
    if (!captured) {
      throw new SessionTranscriptWriterClaimReboundError();
    }
    return captured.result;
  }
  const scope = captureLifecycleDatabaseScope(
    resolveSqliteTranscriptScope(requested, params.readSource),
  );
  const database = { ...toDatabaseOptions(scope), path: scope.path };
  const selection = {
    scope,
    target: params.target,
    expectedEntry: params.expectedEntry,
  };
  return await runSessionEntryWorkerOperation<
    SessionMessageRewriteCommitted,
    MessageRewriteResult<T> | null
  >({
    database,
    agentId: scope.agentId,
    candidateKind: "session-message-rewrite",
    chatKeys: "modelPromptProjection" in params ? [scope.sessionKey] : undefined,
    assertCurrent: () => params.assertCurrent?.(),
    prepareWorker:
      selection.target.kind === "terminal-assistant"
        ? () => ({
            async prepare() {
              const { restoreSessionColdTranscript } = await import("./session-cold-storage.js");
              await restoreSessionColdTranscript({
                ...scope,
                storePath: scope.path,
              });
            },
            beforeWrite() {},
          })
        : undefined,
    async run(worker, commit) {
      if ("modelPromptProjection" in params) {
        return commit(() =>
          executeSessionMessageRewriteOperation(worker, database.agentId, {
            type: "session.messageRewrite.modelPrompt",
            input: { ...selection, modelPromptProjection: params.modelPromptProjection },
          }),
        );
      }
      const expected = await executeSessionMessageRewriteOperation(worker, database.agentId, {
        type: "session.messageRewrite.prepare",
        input: selection,
      });
      params.assertCurrent?.();
      if (!expected) {
        return null;
      }
      const expectedMessageId =
        typeof expected.event.id === "string" ? expected.event.id : undefined;
      const message = params.prepare(expected.event.message, expectedMessageId);
      params.assertCurrent?.();
      return commit(() =>
        executeSessionMessageRewriteOperation(worker, database.agentId, {
          type: "session.messageRewrite.commit",
          input: { ...selection, expected, message },
        }),
      );
    },
    onCommitted: ({ result, projectionNeedsReconcile }) => {
      if (projectionNeedsReconcile) {
        startSessionTranscriptIndexReconcile({ ...database, preferredSessionId: scope.sessionId });
      }
      // SAFETY: The typed preparer or closed projection owns the replacement message.
      return result as MessageRewriteResult<T> | null;
    },
  });
}

export function capturePreparedTranscriptModelPromptProjection(
  anchor: TranscriptEntryAnchor,
  text: string,
  assertCurrent: () => void,
) {
  return rewritePreparedTranscriptMessage<PersistedUserTurnMessage>({
    scope: anchor,
    target: { kind: "anchor", anchor, active: "sequence" },
    modelPromptProjection: text,
    assertCurrent,
  });
}

export async function rewritePreparedTranscriptMessageAtAnchor<T>(
  anchor: TranscriptEntryAnchor,
  prepare: (message: unknown) => T | undefined,
  options: Pick<
    Parameters<typeof rewritePreparedTranscriptMessage<T>>[0],
    "assertCurrent" | "expectedEntry"
  > & { active?: "exact" | "sequence"; assertNativeCurrent?: () => void } = {},
) {
  if (!isMainThread) {
    return rewriteNativeTranscriptMessageAtAnchor(anchor, (message) => {
      options.assertCurrent?.();
      options.assertNativeCurrent?.();
      if (options.active) {
        const active = readActiveTranscriptEntryAnchor(anchor);
        if (
          options.active === "exact"
            ? !sameExactTranscriptEntryAnchor(active, anchor)
            : active?.rawSeq !== anchor.rawSeq
        ) {
          throw new SessionTranscriptWriterClaimReboundError();
        }
      }
      return prepare(message);
    });
  }
  return rewritePreparedTranscriptMessage({
    ...options,
    scope: anchor,
    target: { kind: "anchor", anchor, active: options.active },
    prepare,
  });
}

export async function bindCliDeliveryMirrorCheckpoint(
  scope: SessionTranscriptWriteScope & { sessionId: string; sessionKey: string },
  key: string,
  runId: string,
  identity: { cliSessionId: string; externalId: string },
): Promise<boolean> {
  const anchor = await withTranscriptWriteSequence(scope, async (transcript) => {
    const facts = await transcript.readMessageFacts({
      idempotencyKeys: [key],
      activeBranchOnly: true,
    });
    return facts.anchorsByIdempotencyKey.get(key);
  });
  if (!anchor) {
    return false;
  }
  let alreadyBound = false;
  const committed = await rewritePreparedTranscriptMessageAtAnchor(
    anchor,
    (message) => {
      if (
        !isRecord(message) ||
        !isOpenClawDeliveryMirrorAssistantMessage(message) ||
        message.idempotencyKey !== key ||
        readSessionTranscriptRunId(message) !== runId
      ) {
        return undefined;
      }
      const meta = asOptionalRecord(message["__openclaw"]);
      if (
        meta &&
        (meta.importedFrom !== undefined ||
          meta.cliSessionId !== undefined ||
          meta.externalId !== undefined)
      ) {
        alreadyBound =
          meta.importedFrom === "claude-cli" &&
          meta.cliSessionId === identity.cliSessionId &&
          meta.externalId === identity.externalId;
        return undefined;
      }
      return { ...message, __openclaw: { ...meta, importedFrom: "claude-cli", ...identity } };
    },
    { active: "sequence", assertCurrent: captureOwnedTranscriptWriteAssertion(scope) },
  );
  return Boolean(committed) || alreadyBound;
}

export async function rewritePreparedAssistantTranscriptMessageForRun(params: {
  scope: SessionTranscriptAccessScope & SessionTranscriptWriteScope;
  readSource?: SessionEntryReadSource;
  runId: string;
  expectedLifecycleRevision: SessionLifecycleRevisionExpectation;
  rewriteMessage(message: Record<string, unknown>, messageId?: string): Record<string, unknown>;
}): Promise<{ messageId: string } | null> {
  if (!isMainThread) {
    const resolved = resolveSqliteTranscriptScope(params.scope, params.readSource);
    return rewriteNativeAssistantTranscriptMessageForRun(
      params,
      params.readSource ? resolved : undefined,
    );
  }
  const scope = withOwnedSessionTranscriptWriterFence({
    ...params.scope,
    expectedLifecycleRevision: params.expectedLifecycleRevision ?? undefined,
  });
  if (
    scope.expectedLifecycleRevision !== undefined &&
    scope.expectedLifecycleRevision !== (params.expectedLifecycleRevision ?? undefined)
  ) {
    throw new SessionTranscriptWriterClaimReboundError();
  }
  const result = await rewritePreparedTranscriptMessage({
    scope: params.scope,
    readSource: params.readSource,
    target: { kind: "terminal-assistant", runId: params.runId },
    expectedEntry: {
      lifecycleRevision: params.expectedLifecycleRevision ?? null,
      activeWriterRunId: scope.expectedWriterRunId,
      owner: scope.expectedOwner,
    },
    assertCurrent: () => assertOwnedTranscriptWriteCommit(scope),
    prepare: (message, messageId) => {
      // SAFETY: The terminal-assistant worker selector admits only record messages.
      const rewritten = params.rewriteMessage(message as Record<string, unknown>, messageId);
      return isDeepStrictEqual(message, rewritten) ? undefined : rewritten;
    },
  });
  return result ? { messageId: result.messageId } : null;
}
