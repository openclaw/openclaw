import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import type { SqliteWorkerStore } from "../../infra/sqlite-worker-contract.js";
import {
  hasSqliteWorkerOutcomeUnknown,
  wrapSqliteWorkerError,
} from "../../infra/sqlite-worker-contract.js";
import type {
  SqliteWorkerAdmissionRequest,
  SqliteWorkerOperationAdmission,
} from "../../infra/sqlite-worker-operation-admission.js";
import type { RetainedWorkerTransactionAdmission } from "../../infra/sqlite-worker-operation-settlement.js";
import { createSqliteWorkerTransferCollector } from "../../infra/sqlite-worker-transfer.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { freezeTrustedJsonSnapshot } from "../../shared/immutable-data.js";
import {
  parseConversationPublications,
  retainConversationWorkerPublication,
} from "./session-accessor.sqlite-conversation-publication.js";
import { publishRetainedSessionEntryChange } from "./session-accessor.sqlite-entry-cache-publication-state.js";
import { projectSessionSharingEntry } from "./session-accessor.sqlite-entry-cache.types.js";
import { retainSessionEntryWorkerPublication } from "./session-accessor.sqlite-entry-worker-publication.js";
import { publishCommittedSessionIdentity } from "./session-accessor.sqlite-identity.js";
import {
  captureSessionEntryMaintenanceAgeChange,
  publishSessionEntryMaintenanceAgeChanges,
} from "./session-accessor.sqlite-maintenance-age.js";
import type {
  SessionActorAuthority,
  SessionActorAuthorityFacts,
  SessionActorCommandContext,
  SessionActorCommitObserver,
  SessionActorOperations,
  SessionActorOutcome,
  SessionActorPhase,
  SessionActorPhaseInputs,
  SessionActorPhaseResults,
  SessionActorTarget,
  SessionActorWorkerInput,
} from "./session-actor-contract.js";
import type { SessionActorExecutor, SessionActorExecutorGuards } from "./session-actor-executor.js";
import { SessionActorReadInvalidatedError } from "./session-actor-read-error.js";
import {
  restoreSessionActorCommittedOutcome,
  type SessionActorCommittedWireOutcome,
  type SessionActorEntryReference,
} from "./session-actor-receipt.js";
import type { createSessionActorReplica } from "./session-actor-replica.js";
import { sessionMemberAccessFacts } from "./session-member-access-facts.js";
import {
  captureSessionSourceEffectAssertion,
  retainPendingSessionSourceEffect,
  publishSessionSourceEffects,
} from "./session-source-effects.js";
import { publishCommittedSessionTranscriptReceipts } from "./session-transcript-authority.js";

type NativeAdmission = {
  admission: Pick<SqliteWorkerOperationAdmission, "committed" | "settlement"> &
    Partial<Pick<SqliteWorkerOperationAdmission, "failure" | "failureSource">>;
  retained: RetainedWorkerTransactionAdmission;
};

export type SessionActorTransport = {
  /** Selected at database acquisition; unscoped session keys cannot supply this identity. */
  readonly agentId: string;
  /** The existing physical writer queue owns serialization, including warm reads. */
  run<T>(
    operation: (scope: {
      execute: SqliteWorkerStore<SessionActorOperations>["execute"];
    }) => Promise<T>,
    authorize: (
      request: SqliteWorkerAdmissionRequest,
      native: NativeAdmission,
      grant: () => boolean,
    ) => void,
    concurrentBoardReads?: "transcript-only",
    source?: Pick<SessionActorAuthority, "readCustody" | "workspaceEvidence">,
  ): Promise<T>;
  /** Read-only committed evidence; follow-up work runs after releasing the command FIFO. */
  afterCommitted?<Value extends SessionActorPhaseResults[SessionActorPhase]>(
    outcome: Extract<SessionActorOutcome<Value>, { kind: "committed" }>,
  ): Promise<{ value: Value } | void>;
  /** Backend lifetime retention is independent of its per-command writer FIFO. */
  retain?<T>(operation: () => Promise<T>): Promise<T>;
  release(): Promise<void>;
};

type TransportScope = Parameters<Parameters<SessionActorTransport["run"]>[0]>[0];

const executePhase: {
  [Phase in SessionActorPhase]: (
    scope: TransportScope,
    input: SessionActorWorkerInput<Phase>,
  ) => Promise<SessionActorOperations[`session.actor.${Phase}`]["output"]>;
} = {
  acceptInput: (scope, input) => scope.execute({ type: "session.actor.acceptInput", input }),
  adoptRun: (scope, input) => scope.execute({ type: "session.actor.adoptRun", input }),
  appendToolResult: (scope, input) =>
    scope.execute({ type: "session.actor.appendToolResult", input }),
  appendTranscriptEvent: (scope, input) =>
    scope.execute({ type: "session.actor.appendTranscriptEvent", input }),
  completeTurn: (scope, input) => scope.execute({ type: "session.actor.completeTurn", input }),
  deliverySettled: (scope, input) =>
    scope.execute({ type: "session.actor.deliverySettled", input }),
  patch: (scope, input) => scope.execute({ type: "session.actor.patch", input }),
};

function errorFacts(error: unknown) {
  return error instanceof Error
    ? { name: error.name, message: error.message }
    : { name: "Error", message: "Session actor operation failed" };
}

/** SQLite admission and settlement stay with the durable transport. */
export function createSqliteSessionActorExecutor(
  params: {
    target: SessionActorTarget;
    transport: SessionActorTransport;
    replica: ReturnType<typeof createSessionActorReplica>;
  } & SessionActorExecutorGuards,
): SessionActorExecutor {
  const { target } = params;
  let fenced: Extract<SessionActorOutcome<never>, { kind: "unknown" }>["error"] | undefined;
  const authorize = (
    authority: SessionActorAuthority,
    observe?: (
      native: NativeAdmission,
      publication: unknown,
      stage: "transaction" | "commit",
      snapshot: SessionActorAuthorityFacts & { writeToken?: string },
    ) => void,
    beforeFinalGrant?: (conversationPublication: unknown) => void,
    entryReference?: () => SessionActorEntryReference | undefined,
  ) => {
    let actorAdmissionSeen = false;
    return (
      request: SqliteWorkerAdmissionRequest,
      native: NativeAdmission,
      grant: () => boolean,
    ) => {
      params.assertAccepted();
      authority.assertCurrent();
      const facts =
        isRecord(request.facts) &&
        request.facts.kind !== "session-actor-admission" &&
        Object.hasOwn(request.facts, "publication")
          ? request.facts.publication
          : request.facts;
      if (isRecord(facts) && facts.kind === "session-actor-admission") {
        const projected = facts.snapshot;
        if (
          (request.stage !== "transaction" && request.stage !== "commit") ||
          (projected !== true &&
            (!isRecord(projected) || !isDeepStrictEqual(projected.target, target)))
        ) {
          throw new Error("Session actor admission belongs to another target");
        }
        let snapshot;
        if (projected === true) {
          const preimage = entryReference?.();
          if (!preimage || (!actorAdmissionSeen && request.stage === "commit")) {
            throw new Error("Session actor admission entry reference is unavailable");
          }
          snapshot = { target: preimage.target, entry: preimage.entry };
        } else {
          // SAFETY: The paired worker constructs the snapshot for the checked target.
          snapshot = projected as SessionActorAuthorityFacts & { writeToken?: string };
        }
        actorAdmissionSeen = true;
        const publication = facts.publication;
        observe?.(native, publication, request.stage, snapshot);
        authority.authorize(
          request.stage,
          snapshot,
          isRecord(publication) && publication.kind === "session-actor-outcome"
            ? publication.publication
            : publication,
        );
      } else if (
        actorAdmissionSeen &&
        (request.stage === "commit" || (request.stage === "transaction" && facts !== undefined))
      ) {
        throw new Error("Session actor command omitted its admission evidence");
      }
      authority.assertCurrent();
      params.assertAccepted();
      if (
        request.stage === "commit" &&
        isRecord(facts) &&
        facts.kind === "session-actor-admission" &&
        facts.final === true
      ) {
        beforeFinalGrant?.(facts.conversationPublication);
      }
      if (!grant()) {
        throw new Error("Session actor authority expired");
      }
    };
  };
  const read = async (authority: SessionActorAuthority) => {
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await params.transport.run(
          async (scope) => {
            params.assertReadable();
            authority.assertCurrent();
            let snapshot = params.replica.read();
            if (!snapshot) {
              const install = params.replica.beginRead();
              snapshot = await scope.execute({ type: "session.actor.read", input: { target } });
              install(snapshot);
              // Disclose the immutable installed revision, including a superseding receipt.
              snapshot = params.replica.read();
            }
            if (!snapshot) {
              throw new SessionActorReadInvalidatedError();
            }
            fenced = undefined;
            params.assertReadable();
            authority.assertCurrent();
            authority.authorize("commit", snapshot);
            authority.assertCurrent();
            params.assertReadable();
            // Policy callbacks do not write session state. A synchronous bookkeeping
            // change during authorization is visible to the next read.
            return snapshot;
          },
          authorize(authority),
          undefined,
          authority,
        );
      } catch (error) {
        // No command was accepted. Reenter the physical FIFO once with fresh
        // caller authority after a newer publication revoked the read.
        if (attempt > 0 || !(error instanceof SessionActorReadInvalidatedError)) {
          throw error;
        }
      }
    }
  };
  const command = async <Phase extends SessionActorPhase>(
    name: Phase,
    input: SessionActorCommandContext & SessionActorPhaseInputs[Phase],
    authority: SessionActorAuthority,
    observer?: SessionActorCommitObserver<SessionActorPhaseResults[Phase]>,
  ): Promise<SessionActorOutcome<SessionActorPhaseResults[Phase]>> => {
    const sourceAssertion = captureSessionSourceEffectAssertion(() => authority.assertCurrent());
    const commandAuthority: SessionActorAuthority = {
      assertCurrent: sourceAssertion,
      authorize: (stage, facts, publication) => authority.authorize(stage, facts, publication),
    };
    const pendingSourceOwner = {};
    let releasePendingSource: (() => void) | undefined;
    const captured = input;
    type Outcome = SessionActorOutcome<SessionActorPhaseResults[Phase]>;
    let native: NativeAdmission | undefined;
    let previousEntry: SessionActorAuthorityFacts["entry"];
    let capturedPreviousEntry = false;
    let entryReference: SessionActorEntryReference | undefined;
    let running: Promise<Outcome> | undefined;
    let committed: Extract<Outcome, { kind: "committed" }> | undefined;
    let candidate: unknown;
    const conversation =
      target.database.kind === "file"
        ? retainConversationWorkerPublication(
            target.database.physicalIdentity,
            target.database.nativeLocation,
          )
        : undefined;
    const transfer = createSqliteWorkerTransferCollector("outcome", (value) => {
      if (candidate !== undefined) {
        throw new Error("Session actor transferred more than one outcome");
      }
      candidate = value;
    });
    const unknown = (error: unknown): Outcome => {
      if (target.database.kind === "file") {
        publishRetainedSessionEntryChange(
          target.database.physicalIdentity,
          target.sessionKey,
          undefined,
          previousEntry,
          false,
        );
      }
      return {
        kind: "unknown",
        target,
        commandId: captured.commandId,
        error: { ...errorFacts(error), cause: error },
      };
    };
    const preserveFailure = (error: unknown, origin?: "response"): Outcome => {
      if (!committed) {
        return unknown(error);
      }
      const failure = { ...errorFacts(error), ...(origin ? { origin } : {}) };
      committed = {
        ...committed,
        failure: committed.failure
          ? {
              name: "AggregateError",
              message: `${committed.failure.message}; ${failure.message}`,
            }
          : failure,
      };
      return committed;
    };
    let outcome: Outcome;
    try {
      outcome = await params.transport.run(
        (scope) => {
          running = (async (): Promise<Outcome> => {
            using phase = observeDiagnosticsTimelinePhases("session.actor.command.commit");
            if (fenced) {
              return unknown(
                new Error("Session actor requires reconciliation before another command", {
                  cause: fenced.cause,
                }),
              );
            }
            const pending = params.replica.beginCommand();
            entryReference = pending.preimage;
            const reply = await executePhase[name](scope, {
              ...captured,
              target,
              entryReference: entryReference?.writeToken,
              reusePreparedAppendMessage: observer?.preparedAppendMessage
                ? (true as const)
                : undefined,
            }).then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => ({ ok: false as const, error }),
            );
            const unconfirmed = (message: string, settlementFailure?: unknown) => {
              const facts = reply.ok ? { message } : errorFacts(reply.error);
              return unknown(
                Object.assign(
                  wrapSqliteWorkerError(
                    facts.message,
                    undefined,
                    reply.ok
                      ? reply.value.kind !== "committed"
                        ? reply.value.error
                        : undefined
                      : reply.error,
                    settlementFailure,
                  ),
                  facts,
                ),
              );
            };
            let result: Outcome;
            if (native) {
              const settled = await native.retained.settled;
              const witness = native.admission.committed?.facts;
              const evidence =
                isRecord(witness) && witness.kind === "session-actor-committed-transfer"
                  ? transfer.completed && witness.transferId === transfer.id
                    ? candidate
                    : undefined
                  : witness;
              const receipt = isRecord(evidence) ? evidence.receipt : undefined;
              if (
                isRecord(evidence) &&
                evidence.kind === "committed" &&
                isRecord(receipt) &&
                receipt.kind === "session-actor-committed" &&
                receipt.commandId === captured.commandId &&
                receipt.phaseId === captured.phaseId &&
                receipt.phase === name
              ) {
                committed = restoreSessionActorCommittedOutcome(
                  // SAFETY: The paired worker constructs the typed result; native admission validates its settlement envelope.
                  evidence as SessionActorCommittedWireOutcome<SessionActorPhaseResults[Phase]>,
                  capturedPreviousEntry ? entryReference : undefined,
                  observer?.preparedAppendMessage,
                );
                if (!reply.ok) {
                  preserveFailure(reply.error, "response");
                } else if (reply.value.kind === "committed" && reply.value.failure) {
                  committed = { ...committed, failure: reply.value.failure };
                }
                result = committed;
                phase.mark("session.actor.command.publication");
                try {
                  conversation?.settle(committed.receipt.conversationPublication);
                  const metadata = committed.receipt.entryMetadata;
                  // Retained effect predicates must observe this commit before its callbacks.
                  if (target.database.kind === "file") {
                    const entry = committed.receipt.postimage.entry;
                    publishRetainedSessionEntryChange(
                      target.database.physicalIdentity,
                      target.sessionKey,
                      entry ? projectSessionSharingEntry(entry) : undefined,
                      previousEntry,
                      true,
                      entry,
                      entry,
                      new Set(
                        committed.receipt.postimage.members.map((member) => member.identityId),
                      ),
                      sessionMemberAccessFacts(committed.receipt.postimage.members),
                    );
                    if (entry && (previousEntry || !metadata?.length)) {
                      // Metadata publication owns initial age facts; later settlement can release claims.
                      const change = captureSessionEntryMaintenanceAgeChange({
                        sessionKey: target.sessionKey,
                        entry,
                        previousEntry,
                      });
                      if (!isDeepStrictEqual(change.entry, change.previousEntry)) {
                        publishSessionEntryMaintenanceAgeChanges(target.database.physicalIdentity, [
                          change,
                        ]);
                      }
                    }
                  }
                  // Partial transcript publication precedes installation of the full actor replica.
                  const transcriptChanges = publishCommittedSessionTranscriptReceipts(
                    committed.receipt.transcript.authorityReceipts,
                  );
                  if (target.database.kind === "file") {
                    publishSessionSourceEffects(sourceAssertion, {
                      agentId: params.transport.agentId,
                      storePath: target.database.nativeLocation,
                      databaseIdentity: target.database.physicalIdentity,
                      changes: transcriptChanges,
                    });
                  }
                  try {
                    // Publish committed row facts before observers read the resident list.
                    if (target.database.kind === "file" && metadata?.length) {
                      // Terminal accounting may change the row without appending a transcript event.
                      const databaseIdentity = target.database.physicalIdentity;
                      const agentId = resolveAgentIdFromSessionKey(
                        target.sessionKey,
                        params.transport.agentId,
                      );
                      const publication = retainSessionEntryWorkerPublication({
                        sourceAssertion,
                        agentId,
                        storePath: target.database.nativeLocation,
                        databaseIdentity,
                      });
                      publication.beginChanges(
                        metadata.flatMap((entryReceipt) => [...entryReceipt.facts.keys()]),
                      );
                      try {
                        publication.settleMetadata(metadata, [], (previous, current) =>
                          publishCommittedSessionIdentity(
                            agentId,
                            databaseIdentity,
                            previous,
                            current,
                          ),
                        );
                      } finally {
                        publication.settle(undefined, false);
                      }
                    }
                  } finally {
                    // Input custody must still be recorded if publication notification fails.
                    observer?.committed(committed);
                  }
                } catch (error) {
                  result = preserveFailure(error);
                }
              } else if (
                witness === undefined &&
                reply.ok &&
                (reply.value.kind === "rolled-back" || reply.value.kind === "stale-version") &&
                (settled.kind === "not-entered" ||
                  native.admission.settlement?.kind === "completed")
              ) {
                const failure = native.admission.failure;
                result =
                  native.admission.failureSource === "protocol" ||
                  hasSqliteWorkerOutcomeUnknown(failure)
                    ? unknown(failure)
                    : failure === undefined
                      ? reply.value
                      : { kind: "rolled-back", error: errorFacts(failure) };
              } else {
                result = unconfirmed(
                  "Unconfirmed actor settlement",
                  settled.kind !== "completed" ? settled.error : undefined,
                );
              }
            } else if (!reply.ok) {
              // Actor mutations require host admission after hydration. A worker
              // lost before that grant cannot have applied this command.
              // This command did not run, but its carrier can retain an earlier uncertain write.
              result = {
                kind: "rolled-back",
                error: reply.error instanceof Error ? reply.error : errorFacts(reply.error),
              };
            } else if (reply.value.kind === "rolled-back") {
              result = reply.value;
            } else {
              result = unconfirmed("Actor command omitted native settlement");
            }
            if (result.kind !== "committed") {
              conversation?.settle(undefined, result.kind === "unknown");
            }
            if (result.kind === "unknown") {
              // Fence the FIFO with the initiating failure, not a later reconciliation refusal.
              fenced ??= result.error;
            }
            if (result.kind === "stale-version") {
              try {
                authority.assertCurrent();
                authority.authorize("commit", result.postimage);
                authority.assertCurrent();
                params.assertAccepted();
              } catch (error) {
                result = { kind: "rolled-back", error: errorFacts(error) };
              }
            }
            try {
              if (!pending.settle(result)) {
                params.replica.invalidate();
              }
              if (!native) {
                // Rejected before transaction admission can mean eviction or a new
                // worker epoch; a retained old version must not mask that miss.
                params.replica.invalidate();
              }
            } catch (error) {
              params.replica.invalidate();
              result = preserveFailure(error);
            }
            return result;
          })();
          return running;
        },
        authorize(
          commandAuthority,
          (admission, publication, stage, snapshot) => {
            native = admission;
            // Compound phases and transfer frames carry later snapshots of the same transaction.
            if (stage === "transaction" && !capturedPreviousEntry) {
              previousEntry = snapshot.entry;
              capturedPreviousEntry = true;
              if (snapshot.writeToken !== undefined) {
                entryReference = {
                  target: snapshot.target,
                  entry: freezeTrustedJsonSnapshot(snapshot.entry),
                  writeToken: snapshot.writeToken,
                };
              }
            }
            if (isRecord(publication) && publication.kind === "session-actor-outcome") {
              transfer.accept(publication.transfer);
            }
          },
          (publication) => {
            const receipts = parseConversationPublications(publication);
            if (!receipts) {
              throw new Error("Session actor commit omitted its conversation publication");
            }
            conversation?.begin(receipts);
            if (target.database.kind === "file") {
              releasePendingSource?.();
              releasePendingSource = retainPendingSessionSourceEffect(
                {
                  owner: pendingSourceOwner,
                  agentId: params.transport.agentId,
                  storePath: target.database.nativeLocation,
                  databaseIdentity: target.database.physicalIdentity,
                  keys: [target.sessionKey],
                },
                sourceAssertion,
              );
            }
          },
          () => entryReference,
        ),
        (name === "appendTranscriptEvent" || name === "appendToolResult") &&
          "append" in captured &&
          captured.append !== undefined &&
          captured.append.initialization === undefined &&
          !captured.reducers?.length
          ? "transcript-only"
          : undefined,
        authority,
      );
    } catch (error) {
      // A transport timeout is not native settlement. The accepted callback keeps
      // custody through its actual drain, even if the surrounding transport fails.
      if (running) {
        try {
          outcome = await running;
          if (outcome.kind === "committed") {
            outcome = preserveFailure(error);
          }
        } catch (settlementError) {
          if (native) {
            await native.retained.settled;
          }
          outcome = preserveFailure(settlementError);
        }
      } else {
        outcome = hasSqliteWorkerOutcomeUnknown(error)
          ? unknown(error)
          : {
              kind: "rolled-back",
              error: errorFacts(error),
            };
      }
      if (outcome.kind !== "committed") {
        conversation?.settle(undefined, outcome.kind === "unknown");
      }
      params.replica.invalidate();
    } finally {
      releasePendingSource?.();
    }
    if (outcome.kind === "committed" && params.transport.afterCommitted) {
      try {
        const prepared = await params.transport.afterCommitted(outcome);
        if (prepared) {
          committed = { ...outcome, value: prepared.value };
          outcome = committed;
        }
      } catch (error) {
        outcome = preserveFailure(error);
      }
    }
    if (outcome.kind === "unknown") {
      fenced ??= outcome.error;
      params.replica.invalidate();
    }
    return outcome;
  };
  const snapshot = <State extends SessionActorAuthorityFacts>(
    authority: SessionActorAuthority,
    readFacts: () => State | undefined,
  ): State | undefined => {
    params.assertReadable();
    authority.assertCurrent();
    const installed = fenced ? undefined : readFacts();
    if (installed) {
      authority.authorize("commit", installed);
      authority.assertCurrent();
      params.assertReadable();
    }
    return installed;
  };
  return {
    snapshot: (authority) => snapshot(authority, params.replica.read),
    snapshotEntry: (authority) => snapshot(authority, params.replica.readEntry),
    read,
    command,
    retain: params.transport.retain?.bind(params.transport),
    async release() {
      params.replica.close();
      await params.transport.release();
    },
  };
}
