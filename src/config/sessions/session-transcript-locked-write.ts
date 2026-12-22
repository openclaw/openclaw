import { createHash } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assertDatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { runOpenClawAgentWorkerWrite } from "../../state/openclaw-agent-write-admission.js";
import type {
  SessionTranscriptWriteScope,
  TranscriptMessageAppendResult,
} from "./session-accessor.sqlite-contract.js";
import { publishTranscriptUpdate } from "./session-accessor.sqlite-events.js";
import { captureSessionPendingInputWorkerCustody } from "./session-accessor.sqlite-pending-inputs.js";
import type { SqliteTranscriptSnapshotState } from "./session-accessor.sqlite-read.js";
import {
  toDatabaseOptions,
  type ResolvedTranscriptScope,
} from "./session-accessor.sqlite-scope.js";
import { prepareTranscriptMessageAppendForWorker } from "./session-accessor.sqlite-transcript-message-append.js";
import { sanitizeTranscriptMessageForStorage } from "./session-accessor.sqlite-transcript-store.js";
import type {
  LockedTranscriptMessageAppendOptions,
  SessionTranscriptWriteLockAccessorContext,
} from "./session-accessor.types.js";
import { runSessionEntryWorkerOperation } from "./session-entry-patch.js";
import { executeSessionMessageRewriteOperation } from "./session-message-rewrite-domain.js";
import type {
  LockedTranscriptCommitted,
  SessionMessageRewriteOperations,
} from "./session-message-rewrite.worker.js";
import { SqliteTranscriptMutationConflictError } from "./session-mutation-conflict-error.js";
import type { SessionPendingInputAuthorityFacts } from "./session-pending-input-authority.js";
import {
  acceptSessionSourceValidation,
  captureExternalSessionCommitGuard,
  prepareSessionSourceAuthority,
  releaseSessionSourceAuthorities,
  type PreparedSessionSourceAuthority,
  type SessionSourceValidation,
} from "./session-source-authority.js";
import { withLockedSessionTranscriptReads } from "./session-transcript-execution-read.js";
import { withTranscriptLockSettlement } from "./session-transcript-lock-settlement.js";
import { assertLegacyTranscriptPreparation } from "./session-transcript-preparation.js";
import { startSessionTranscriptIndexReconcile } from "./session-transcript-reconcile.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";
import { withSessionHistoryWorkerDatabase } from "./session-transcript-worker-runtime.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";
import { captureOwnedTranscriptWriteAssertion } from "./transcript-write-context.js";

/** One callback retains its canonical writer through reads and accepted settlement. */
export async function withWorkerTranscriptWriteLock<T>(
  scope: SessionTranscriptWriteScope &
    ResolvedTranscriptScope & { env: NodeJS.ProcessEnv; path: string; storePath: string },
  ownerScope: SessionTranscriptWriteScope,
  run: (context: SessionTranscriptWriteLockAccessorContext) => Promise<T> | T,
  native: <R>(
    scope: SessionTranscriptWriteScope,
    run: (context: SessionTranscriptWriteLockAccessorContext) => Promise<R> | R,
    alreadyLocked?: boolean,
    snapshot?: SqliteTranscriptSnapshotState,
    onSnapshot?: (snapshot: SqliteTranscriptSnapshotState | undefined) => void,
    ownerScope?: SessionTranscriptWriteScope,
  ) => Promise<R>,
): Promise<T> {
  // Ownership keeps the caller's locator while storage retains its physical pin.
  // Replacing either with the other rejects valid owners or reroutes awaited writes.
  const assertOwned = captureOwnedTranscriptWriteAssertion(ownerScope);
  const custody = captureSessionPendingInputWorkerCustody();
  const database = { ...toDatabaseOptions(scope), path: scope.path };
  const execution = await captureOpenClawAgentDatabaseExecutionAsync(
    database,
    {},
    "observed-absence",
  );
  const identity = execution.capturedIdentity;
  const resolved: ResolvedTranscriptScope = {
    agentId: scope.agentId,
    databaseAgentId: scope.databaseAgentId,
    env: captureSessionTranscriptStorageEnvironment(scope.env),
    path: scope.path,
    ownerStorePath: scope.ownerStorePath,
    sessionKey: scope.sessionKey,
    sessionId: scope.sessionId,
  };
  const fenced = scope;
  let releaseExecution = true;
  try {
    const owned = await prepareSessionSourceAuthority(assertOwned);
    if (owned.nativeSource) {
      // Released synchronous callbacks remain through 2026-12-31, then retire in January 2027 stable.
      try {
        execution.assertCurrent();
        releaseExecution = false;
        await execution.release();
        assertDatabasePathIdentity(scope.path, identity);
        return await native(fenced, run, false, undefined, undefined, ownerScope);
      } finally {
        await owned.release?.();
      }
    }
    let freshSource: PreparedSessionSourceAuthority | undefined;
    let fresh = false;
    let custodyRequired = false;
    const assertCurrent = () => {
      execution.assertCurrent();
      owned.assertCurrent();
      if (fresh) {
        freshSource?.assertCurrent();
      }
    };
    releaseExecution = false;
    const result = await runSessionEntryWorkerOperation<
      LockedTranscriptCommitted,
      { value: T } | LockedTranscriptCommitted
    >({
      database,
      agentId: resolved.agentId,
      assertCurrent,
      candidateKind: "session-transcript-locked",
      retainedExecution: execution,
      releaseSource: () =>
        releaseSessionSourceAuthorities([{ release: () => execution.release() }, owned]),
      prepareWorker: (writer, source) => ({
        async prepare() {
          const { restoreSessionColdTranscript, SessionColdSourceReboundError } =
            await import("./session-cold-storage.js");
          assertCurrent();
          const assertRestorationCurrent = () => {
            execution.assertCurrent();
            (owned.assertPreparedCurrent ?? owned.assertCurrent)();
          };
          try {
            await restoreSessionColdTranscript(
              fenced,
              assertRestorationCurrent,
              {
                target: resolved,
                acceptSourceValidation: (validation) =>
                  acceptSessionSourceValidation(owned, validation),
                readMetadata: async () => {
                  const metadata = await runOpenClawAgentWorkerWrite(database, () =>
                    writer.runExisting(source, (worker) =>
                      executeSessionMessageRewriteOperation(worker, database.agentId, {
                        type: "session.transcript.lock.cold",
                        input: { scope: resolved, readCustody: source.readCustody },
                      }),
                    ),
                  );
                  if (!metadata) {
                    throw new Error("Locked transcript lost its admitted database");
                  }
                  return metadata;
                },
              },
              {
                kind: "locked",
                agentId: resolved.agentId,
                sessionKey: resolved.sessionKey,
                sources: owned.checks.map((check) => check.predicate),
                fence: {
                  expectedOwner: fenced.expectedOwner,
                  expectedLifecycleRevision: fenced.expectedLifecycleRevision,
                  expectedWriterRunId: fenced.expectedWriterRunId,
                },
              },
            );
          } catch (error) {
            if (error instanceof SessionColdSourceReboundError) {
              const { index, facts } = error.refusal;
              const check = Number.isInteger(index) && index >= 0 ? owned.checks[index] : undefined;
              check?.refuse(facts);
              throw new Error("Cold transcript source refusal omitted its prepared assertion", {
                cause: error,
              });
            }
            throw error;
          }
          assertCurrent();
        },
        beforeWrite: assertCurrent,
      }),
      onTransactionFacts(facts) {
        if (!isRecord(facts)) {
          return false;
        }
        if (facts.kind === "session-transcript-lock-source") {
          fresh = facts.fresh === true;
          const authority = fresh ? freshSource : owned;
          if (authority) {
            acceptSessionSourceValidation(
              authority,
              // SAFETY: The paired worker supplies these source indices and matches from its transaction.
              facts.sourceValidation as SessionSourceValidation,
            );
            authority.assertCurrent();
          }
          return true;
        }
        if (facts.kind === "session-transcript-lock-custody") {
          if (!custody) {
            throw new Error("Locked transcript has no pending-input custody");
          }
          custodyRequired = true;
          custody.assertCurrent(
            // SAFETY: The paired worker supplies current facts when custody has prepared authority.
            facts.authority as SessionPendingInputAuthorityFacts | undefined,
            assertCurrent,
          );
          return true;
        }
        return false;
      },
      assertCandidate(candidate) {
        if (custodyRequired) {
          custody?.assertCurrent(candidate.authority, assertCurrent);
        }
      },
      onAcknowledged(candidate) {
        if (candidate.custody) {
          custody?.publish(candidate.custody);
        }
        if (candidate.projectionNeedsReconcile) {
          startSessionTranscriptIndexReconcile({
            ...database,
            preferredSessionId: resolved.sessionId,
          });
        }
      },
      onCommitted: (candidate) => candidate,
      async run(worker, commit) {
        const claim = execution.captureGenerationClaim();
        const target = {
          scope: resolved,
          fence: {
            expectedWriterRunId: fenced.expectedWriterRunId,
            expectedLifecycleRevision: fenced.expectedLifecycleRevision,
            expectedOwner: fenced.expectedOwner,
          },
          sources: owned.checks.map((check) => check.predicate),
        };
        let snapshot: SqliteTranscriptSnapshotState | undefined;
        // Match readTranscriptEventRowsDigest without cloning the entire prefix to the writer.
        const snapshotWitness = () => {
          if (snapshot?.kind !== "current") {
            return snapshot;
          }
          const hash = createHash("sha256");
          for (const row of snapshot.rows) {
            hash.update(JSON.stringify([row.seq, row.eventJson]));
          }
          return {
            kind: "current" as const,
            digest: { count: snapshot.rows.length, sha256: hash.digest("hex") },
            lastSeq: snapshot.rows.at(-1)?.seq,
          };
        };
        const value = await withTranscriptLockSettlement((queue) => {
          const queued = <R>(operation: () => Promise<R>, signal?: AbortSignal): Promise<R> =>
            queue(() => {
              assertCurrent();
              return operation();
            }, signal);
          const mutate = async (
            input: SessionMessageRewriteOperations["session.transcript.lock.commit"]["input"],
          ) => {
            const receipt = await commit(() =>
              executeSessionMessageRewriteOperation(worker, database.agentId, {
                type: "session.transcript.lock.commit",
                input,
              }),
            );
            if (!("kind" in receipt)) {
              throw new Error("Locked transcript omitted its committed receipt");
            }
            // Transport preserves anchor fields but not their frozen state.
            if (receipt.result?.anchor) {
              Object.freeze(receipt.result.anchor);
            }
            if (receipt.snapshot?.kind === "appended") {
              if (snapshot?.kind !== "current") {
                throw new Error("Locked transcript append omitted its checked prefix");
              }
              snapshot = { kind: "current", rows: snapshot.rows.concat(receipt.snapshot.rows) };
            } else {
              snapshot = receipt.snapshot;
            }
            return receipt;
          };
          // Source authority and message preparation can both read this writer.
          // Settle their reads before commit without queuing behind the append itself.
          const prepareWithLockedReads = <R>(prepare: () => Promise<R>) =>
            withTranscriptLockSettlement((queueRead) =>
              withLockedSessionTranscriptReads(
                {
                  canonicalPath: identity.canonicalPath,
                  claim,
                  worker,
                  assertCurrent,
                  queue: queueRead,
                },
                prepare,
              ),
            );
          const append = async <TMessage>(
            options: LockedTranscriptMessageAppendOptions<TMessage>,
            sequenced: boolean,
          ) => {
            assertLegacyTranscriptPreparation(fenced, options);
            const {
              config,
              message: originalMessage,
              preparation,
              prepareMessageAfterIdempotencyCheck: legacyPrepare,
              prepareMessageAfterIdempotencyCheckAsync,
              beforeFreshMessageCommit,
              ...serializable
            } = options;
            if (preparation && (legacyPrepare || beforeFreshMessageCommit)) {
              throw new Error(
                "Choose preparation or the legacy transcript callback form, not both.",
              );
            }
            const prepare = preparation?.prepareMessage ?? prepareMessageAfterIdempotencyCheckAsync;
            const source = preparation?.source ?? beforeFreshMessageCommit;
            const freshGuard = captureExternalSessionCommitGuard(source);
            const input = {
              ...target,
              options: {
                ...serializable,
                // Replay and suppression must not serialize discarded custom JSON values.
                message:
                  originalMessage === undefined
                    ? undefined
                    : originalMessage === null
                      ? null
                      : {
                          role:
                            isRecord(originalMessage) && originalMessage.role === "user"
                              ? ("user" as const)
                              : undefined,
                          idempotencyKey:
                            isRecord(originalMessage) &&
                            typeof originalMessage.idempotencyKey === "string"
                              ? originalMessage.idempotencyKey
                              : undefined,
                        },
              },
              snapshot: snapshotWitness(),
              custody: custody?.facts,
              relocation: custody?.relocation,
            };
            const expected =
              prepare ||
              source ||
              (custody &&
                input.options.message?.role === "user" &&
                typeof input.options.message.idempotencyKey === "string")
                ? await executeSessionMessageRewriteOperation(worker, database.agentId, {
                    type: "session.transcript.lock.prepare",
                    input,
                  })
                : undefined;
            const authority = await prepareWithLockedReads(() =>
              prepareSessionSourceAuthority(
                expected?.pending || expected?.existing ? undefined : freshGuard,
              ),
            );
            if (freshGuard?.nativeSource || authority.nativeSource || (legacyPrepare && !prepare)) {
              // Released synchronous callbacks remain through 2026-12-31, then retire in January 2027 stable.
              try {
                return await native(
                  fenced,
                  async (context) =>
                    sequenced
                      ? context.appendMessageWithMessageSequence(options)
                      : { result: await context.appendMessage(options) },
                  true,
                  snapshot,
                  (next) => {
                    snapshot = next;
                  },
                  ownerScope,
                );
              } finally {
                await authority.release?.();
              }
            }
            fresh = false;
            freshSource = authority;
            try {
              let message: TMessage | undefined = originalMessage;
              if (prepare && expected && !expected.pending && !expected.existing) {
                message = await prepareWithLockedReads(() => prepare(originalMessage));
              }
              assertCurrent();
              const preparedMessageJson =
                expected?.pending || (prepare && expected?.existing)
                  ? undefined
                  : isRecord(message)
                    ? prepareTranscriptMessageAppendForWorker({ message, config }).messageJson
                    : JSON.stringify(sanitizeTranscriptMessageForStorage(message));
              const receipt = await mutate({
                ...input,
                kind: "message",
                freshSources: authority.checks.map((check) => check.predicate),
                freshAuthorityPrepared: !source || (!expected?.pending && !expected?.existing),
                sequenced,
                preparedMessageJson,
                ...(prepare && expected
                  ? {
                      preparation: {
                        prepared: !expected.pending && !expected.existing,
                        version: expected.version,
                      },
                    }
                  : {}),
              });
              return {
                lifecycleRevision: receipt.lifecycleRevision,
                messageSeq: receipt.messageSeq,
                // SAFETY: The paired command returns this append's generic message after storage redaction.
                result: receipt.result as TranscriptMessageAppendResult<TMessage> | undefined,
              };
            } finally {
              fresh = false;
              freshSource = undefined;
              await authority.release?.();
            }
          };
          return withLockedSessionTranscriptReads(
            {
              canonicalPath: identity.canonicalPath,
              claim,
              worker,
              assertCurrent,
              queue: queued,
            },
            () =>
              run({
                publishUpdate: (update) => queued(() => publishTranscriptUpdate(fenced, update)),
                readEvents: () =>
                  queued(async () => {
                    const read = await withSessionHistoryWorkerDatabase(
                      database,
                      (owner) =>
                        owner.readTranscript({
                          caller: "history-mutation",
                          includeEventJson: true,
                          target: {
                            agentId: resolved.agentId,
                            sessionId: resolved.sessionId,
                            sessionKey: resolved.sessionKey,
                            storePath: scope.path,
                            env: resolved.env,
                          },
                          resolvedScope: resolved,
                          expectedIdentity: identity,
                        }),
                      sessionStoreLane,
                    );
                    assertCurrent();
                    if (read.kind !== "full") {
                      throw new Error("Locked transcript read requires its complete history");
                    }
                    const { events, eventJson, eventSeqs } = read.snapshot;
                    if (
                      !eventJson ||
                      !eventSeqs ||
                      eventSeqs.length !== events.length ||
                      eventJson.length !== events.length
                    ) {
                      throw new Error("Locked transcript read omitted its source rows");
                    }
                    snapshot = {
                      kind: "current",
                      rows: eventJson.map((json, index) => ({
                        eventJson: json,
                        seq: eventSeqs[index]!,
                      })),
                    };
                    return events;
                  }),
                readMessageFacts: (params) =>
                  queued(async () => {
                    const facts = await executeSessionMessageRewriteOperation(
                      worker,
                      database.agentId,
                      {
                        type: "session.transcript.lock.facts",
                        input: {
                          ...target,
                          idempotencyKeys: params.idempotencyKeys,
                          maxMessageBytes: params.maxMessageBytes,
                          activeBranchOnly: params.activeBranchOnly,
                          sourceRunId: params.sourceRunId,
                        },
                      },
                    );
                    assertCurrent();
                    for (const anchor of facts.anchorsByIdempotencyKey.values()) {
                      Object.freeze(anchor);
                    }
                    return facts;
                  }),
                appendMessage: (options) =>
                  queued(async () => (await append(options, false)).result),
                appendMessageWithMessageSequence: (options) => queued(() => append(options, true)),
                replaceEvents: (events) =>
                  queued(async () => {
                    if (snapshot?.kind === "stale") {
                      throw new SqliteTranscriptMutationConflictError(resolved.sessionId);
                    }
                    await mutate({
                      ...target,
                      kind: "replace",
                      events,
                      snapshot: snapshotWitness(),
                    });
                  }),
              }),
          );
        });
        execution.assertCurrent();
        return { value };
      },
    });
    if (!("value" in result)) {
      throw new Error("Locked transcript omitted its callback result");
    }
    return result.value;
  } finally {
    if (releaseExecution) {
      await execution.release();
    }
  }
}
