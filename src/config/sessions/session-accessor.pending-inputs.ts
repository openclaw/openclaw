import { randomUUID } from "node:crypto";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import { decodeRequesterOrigin, type RequesterOrigin } from "../../agents/requester-origin.js";
import {
  normalizeMessageClientSources,
  readMessageClientSources,
} from "../../chat/message-client-source.js";
import * as origin from "../../gateway/operator-run-recovery-source.codec.js";
import { MAX_PAYLOAD_BYTES } from "../../gateway/payload-limits.js";
import {
  getAgentEventLifecycleGeneration,
  assertAgentRunLifecycleGenerationCurrent,
} from "../../infra/agent-events.js";
import { observeDiagnosticsTimelinePhases } from "../../infra/diagnostics-timeline.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { cancelSelfSnoozeForUserInput } from "../../sessions/session-self-snooze.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { rethrowIncognitoSessionError } from "../../state/incognito-session-error.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import {
  preparePendingInputRequest,
  resolveCommittedPendingInputRequestHash,
  resolvePendingInputReplayRequest,
  matchesSessionPendingInputRequest,
  type PendingInputRequest,
} from "./session-accessor.pending-input-request.js";
import {
  prepareCurrentSessionPendingInputDedupeRecovery,
  hasRegisteredSessionPendingInputOwner,
  registerSessionPendingInputOwner,
  releaseSessionPendingInputOwner,
  assertRegisteredSessionPendingInputOwner,
  assertSessionPendingInputLifetimeCurrent,
  runWithSessionPendingInput,
  runWithSessionPendingInputPersistence,
  withSessionPendingInputRelocation,
  type SessionPendingInput,
  type SessionPendingInputPage,
} from "./session-accessor.sqlite-pending-inputs.js";
import {
  resolveSqliteSessionKey,
  resolveSqliteWriteAdmissionScope,
  toDatabaseOptions,
} from "./session-accessor.sqlite-scope.js";
import { sanitizeTranscriptMessageForStorage } from "./session-accessor.sqlite-transcript-store.js";
import {
  captureSessionActorStorageOwner,
  runWithSessionActorStorage,
} from "./session-actor-storage-binding.js";
import { getSessionInputActor } from "./session-input-actor.js";
import type { SessionInputLifecycleAdmission } from "./session-input-lifecycle.js";
import {
  withCurrentPendingInputAuthority,
  type SessionPendingInputAuthority,
} from "./session-pending-input-authority.js";
import { SessionPendingInputCustodyError } from "./session-pending-input-custody-error.js";
import type { SessionPendingInputEndCause } from "./session-pending-input-end-cause.types.js";
import {
  bindPendingInputMentionInvitation,
  finishPendingInputSources,
  releasePendingInputSources,
  relinquishPendingInputSources,
  settlePendingInputReceipts,
} from "./session-pending-input-live-owner.js";
import type { PendingInputCustodyGrant } from "./session-pending-input-operations.types.js";
import type { SessionPendingInputOwner } from "./session-pending-input-owner.types.js";
import type { SessionPendingInputReceipt } from "./session-pending-input-receipt.types.js";
import { preparePendingInputStore, type PendingInputScope } from "./session-pending-input-store.js";
import {
  consumedPendingInputReceipt,
  isFinalInputCompletion,
  isRetryableSessionPendingInputEndCause,
  parseSessionPendingInputMessage,
} from "./session-pending-input-value.js";
import type { PreparedSessionMentionInvitation } from "./session-sharing-authority.types.js";
import {
  runWithSessionSourceScope,
  type SessionSourceAssertion,
} from "./session-source-authority.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";
import { readMessageIdempotencyKey } from "./transcript-message-identity.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";

export { withSessionPendingInputRelocation };
export { prepareForeignLiveSessionPendingInputEntries } from "./session-pending-input-live-read.js";
export type { SessionPendingInput, SessionPendingInputPage, SessionPendingInputReceipt };

const receiptOwners = new WeakMap<SessionPendingInputReceipt, SessionPendingInputOwner>();
const withdrawnOwners = new WeakSet<SessionPendingInputOwner>();

/** Bind authority to the private accepted bytes, never a mutable receipt or imported transcript. */
export function bindSessionPendingInputMentionInvitation(
  receipt: SessionPendingInputReceipt,
  prepare: (message: PersistedUserTurnMessage) => PreparedSessionMentionInvitation | undefined,
): void {
  bindPendingInputMentionInvitation(receiptOwners.get(receipt), prepare);
}

/** The private accepted bytes survive mutable receipt projections and replay preparation. */
export function readSessionPendingInputRequesterOrigin(
  receipt: SessionPendingInputReceipt,
): RequesterOrigin | undefined {
  const owner = receiptOwners.get(receipt);
  if (!owner) {
    return undefined;
  }
  assertSessionPendingInputLifetimeCurrent(owner);
  return owner.requesterOrigin;
}

export function readWithdrawnSessionPendingInputId(
  receipt: SessionPendingInputReceipt | undefined,
): string | undefined {
  const owner = receipt && receiptOwners.get(receipt);
  return owner && withdrawnOwners.has(owner) ? owner.inputId : undefined;
}

function ownerReceipt(
  owner: SessionPendingInputOwner,
  queuedReplay?: true,
): SessionPendingInputReceipt {
  const message = parseSessionPendingInputMessage(owner.messageJson);
  owner.requesterOrigin ??= decodeRequesterOrigin(message["__openclaw"]?.requesterOrigin);
  const receipt: SessionPendingInputReceipt = {
    get state() {
      return !queuedReplay && (owner.consumed || owner.sources?.every((source) => source.consumed))
        ? "consumed"
        : "queued";
    },
    inputId: queuedReplay ? owner.transcriptInputId : owner.inputId,
    message,
    run: (operation) => runWithSessionPendingInput(owner, operation),
    runAsync: (operation) =>
      runWithSessionPendingInputPersistence(owner, () =>
        withCurrentPendingInputAuthority(
          (owner.sources ?? [owner]).flatMap((source) =>
            source.authority ? [source.authority] : [],
          ),
          () => assertSessionPendingInputLifetimeCurrent(owner),
          () => runWithSessionPendingInput(owner, operation),
        ),
      ),
    assertLifetimeCurrent: () => assertSessionPendingInputLifetimeCurrent(owner),
    finish: owner.finish,
    release: owner.release,
    relinquish: owner.relinquish,
  };
  receiptOwners.set(receipt, owner);
  return receipt;
}

/** Install only a private receipt's persistence context; this does not reopen execution authority. */
export function withSessionPendingInputPersistence<T>(
  receipt: SessionPendingInputReceipt,
  persist: () => T,
): T {
  const owner = receiptOwners.get(receipt);
  return owner ? runWithSessionPendingInputPersistence(owner, persist) : receipt.run(persist);
}

/** Bind one collected message to its private admitted sources without creating another durable queue. */
export function bindSessionPendingInputSources(
  receipts: readonly SessionPendingInputReceipt[],
  message: PersistedUserTurnMessage,
): SessionPendingInputReceipt | undefined {
  const sources = [
    ...new Set(
      receipts.flatMap((receipt) => {
        if (receipt.state === "consumed") {
          throw new Error("Collected input has already been consumed");
        }
        const owner = receiptOwners.get(receipt);
        // Committed replays already have a transcript entry and cannot be collected again.
        return owner && !owner.consumed ? (owner.sources ?? [owner]) : [];
      }),
    ),
  ];
  const first = sources[0];
  if (!first) {
    return undefined;
  }
  const idempotencyKey = readMessageIdempotencyKey(message);
  if (
    !idempotencyKey ||
    sources.some(
      (source) =>
        source.workerDatabasePath !== first.workerDatabasePath ||
        source.sessionId !== first.sessionId ||
        source.sessionKey !== first.sessionKey ||
        source.idempotencyKey === idempotencyKey,
    )
  ) {
    throw new Error("Collected input requires one exact session and a distinct aggregate identity");
  }
  // Collected framing still passes storage preparation; its staged sources have
  // already passed approval and must not run through another plugin hook.
  const clients = normalizeMessageClientSources(
    receipts.flatMap((receipt) => readMessageClientSources(receipt.message)),
  );
  const collectedMessage = { ...message };
  if (clients.length) {
    collectedMessage["__openclaw"] = {
      ...message["__openclaw"],
      transport: { ...asOptionalRecord(message["__openclaw"]?.transport), clients },
    };
  }
  const messageJson = JSON.stringify(sanitizeTranscriptMessageForStorage(collectedMessage));
  if (Buffer.byteLength(messageJson, "utf8") > MAX_PAYLOAD_BYTES) {
    throw new Error("Collected input exceeds the Gateway payload limit");
  }
  const aggregateInputId = randomUUID();
  const aggregateOwner: SessionPendingInputOwner = {
    ...first,
    // Source owners release their admission closures when settlement completes.
    assertCurrent: assertSessionPendingInputLifetimeCurrent.bind(undefined, first),
    assertMentionInvitationCurrent: undefined,
    authority: undefined,
    requesterOrigin: undefined,
    inputId: aggregateInputId,
    transcriptInputId: aggregateInputId,
    idempotencyKey,
    messageJson,
    sources,
    finish: finishPendingInputSources.bind(undefined, sources),
    release: releasePendingInputSources.bind(undefined, sources),
    relinquish: relinquishPendingInputSources.bind(undefined, sources),
  };
  // A timer's owner must not retain this scope's original settlement receipts.
  aggregateOwner.assertReadCurrent = assertSessionPendingInputLifetimeCurrent.bind(
    undefined,
    aggregateOwner,
  );
  const aggregate = ownerReceipt(aggregateOwner);
  aggregate.settled = () => settlePendingInputReceipts(receipts);
  return aggregate;
}

type PendingInputStageOptions = PendingInputRequest & {
  lifecycleAdmission?: SessionInputLifecycleAdmission;
  inputAlreadyAccepted?: boolean;
  onCommitted?: (receipt: SessionPendingInputReceipt) => void;
  authority?: SessionPendingInputAuthority;
  recoverySource?: origin.QueuedOperatorRecoverySource;
  trackCompletion?: boolean;
  /** A current explicit operation may retry its cancelled, unconsumed input. */
  retryCancelled?: boolean;
  /** Exact queued row authorized by its relinquished recorder or current startup replay. */
  reattachInputId?: string;
  /**
   * Durable channel redelivery mints a new run for the same source turn. It may
   * reopen only its own byte-identical attempt that was cancelled before consumption.
   */
  reclaimCancelledSourceTurn?: boolean;
  assertCurrent: () => void;
  /** Fresh source acceptance only; recorded pending and transcript inputs keep their prior consent. */
  assertFreshInputCurrent?: SessionSourceAssertion;
  assertAdmittedCurrent?: () => void;
  assertCompletionCurrent?: () => void;
};

/** Accept durable input without changing the active transcript or scheduling execution. */
export function stageSessionPendingInput(
  scope: PendingInputScope,
  options: PendingInputStageOptions,
): Promise<SessionPendingInputReceipt | undefined> {
  const captured = {
    ...scope,
    env: captureSessionTranscriptStorageEnvironment(scope.env ?? process.env),
  };
  const preparedRequest = preparePendingInputRequest(options);
  const lifecycleGeneration = getAgentEventLifecycleGeneration();
  if (
    captureSessionActorStorageOwner(scope, {
      assertCurrent: options.assertCurrent,
      authorize: options.assertCurrent,
    })
  ) {
    return preparePendingInputStore(
      captured,
      options.authority?.assertLifetimeCurrent ?? options.assertCurrent,
    ).then((store) => {
      const binding = store.sessionActor;
      if (!binding) {
        throw new Error("Incognito pending input omitted its actor");
      }
      return runWithSessionActorStorage(binding, () =>
        stagePreparedPendingInput(
          { ...captured, sessionActor: binding },
          options,
          preparedRequest,
          lifecycleGeneration,
          store,
        ),
      );
    });
  }
  return getSessionInputActor(captured).then((inputActor) => {
    const admission = inputActor ? undefined : resolveSqliteWriteAdmissionScope(captured);
    const stage = async () => {
      const store = await preparePendingInputStore(
        captured,
        options.authority?.assertLifetimeCurrent ?? options.assertCurrent,
        options.lifecycleAdmission,
      );
      const accept = () =>
        stagePreparedPendingInput(captured, options, preparedRequest, lifecycleGeneration, store);
      // Actor commands own the physical FIFO and check the admitted input's identity.
      // Holding the legacy reservation here would make native acceptance queue behind itself.
      return inputActor ? accept() : store.withAdmission(accept, admission !== undefined);
    };
    return admission
      ? runOpenClawAgentWriteAdmission(toDatabaseOptions(admission), stage)
      : stage();
  });
}

export async function recordFailedSessionInput(
  input: TranscriptEntryAnchor | SessionPendingInputReceipt,
  runId: string,
  lifecycleGeneration: string,
  assertCurrent: () => void,
) {
  const guard = () => {
    assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
    assertCurrent();
  };
  const idempotencyKey = `${runId}:user`;
  let target: TranscriptEntryAnchor | (PendingInputScope & { inputId: string });
  if ("entryId" in input) {
    target = input;
  } else {
    const owner = receiptOwners.get(input);
    if (
      !owner?.consumed ||
      !owner.agentId ||
      owner.idempotencyKey !== idempotencyKey ||
      owner.lifecycleGeneration !== lifecycleGeneration
    ) {
      return;
    }
    target = {
      inputId: owner.inputId,
      agentId: owner.agentId,
      sessionKey: owner.sessionKey,
      sessionId: owner.sessionId,
      storePath: owner.databasePath,
      sessionActor: owner.sessionActor,
    };
  }
  const store = await preparePendingInputStore(target, guard);
  try {
    const identity = { sessionKey: store.sessionKey, sessionId: target.sessionId, idempotencyKey };
    const saved = await store.read({ ...identity, kind: "stage", trackCompletion: true });
    if (saved.kind !== "stage" || !saved.current || saved.previous) {
      return;
    }
    const { existing, committed } = saved;
    let requestHash: string;
    if (existing) {
      if (
        !existing.consumed_event_id ||
        ("entryId" in target
          ? existing.consumed_event_id !== target.entryId
          : existing.input_id !== target.inputId)
      ) {
        return;
      }
      requestHash = existing.request_hash;
    } else {
      if (!("entryId" in target) || committed?.messageId !== target.entryId) {
        return;
      }
      requestHash = preparePendingInputRequest({ runId, message: committed.message }).requestHash;
    }
    await store.mutate(
      {
        ...identity,
        kind: "complete",
        runId,
        requestHash,
        lifecycleGeneration,
        outcome: { status: "error", reason: "failed" },
      },
      guard,
    );
  } finally {
    await store.release();
  }
}

async function stagePreparedPendingInput(
  scope: PendingInputScope,
  options: PendingInputStageOptions,
  preparedRequest: ReturnType<typeof preparePendingInputRequest>,
  lifecycleGeneration: string,
  store: Awaited<ReturnType<typeof preparePendingInputStore>>,
): Promise<SessionPendingInputReceipt | undefined> {
  using phase = observeDiagnosticsTimelinePhases("persist.stage.read");
  let retained = false;
  let finished = false;
  let owner: SessionPendingInputOwner | undefined;
  let completion: Promise<AgentRunTerminalOutcome> | undefined;
  const assertPrepared = (
    facts: PendingInputCustodyGrant | undefined,
    guard: () => void,
    assertSourceCurrent = store.assertCurrent,
  ) => {
    using _ = observeDiagnosticsTimelinePhases("persist.stage.commitAuthority");
    if (options.authority) {
      if (!facts?.authority) {
        throw new Error("Pending input grant omitted its current session authority");
      }
      return options.authority.withPreparedCurrent(facts.authority, guard, assertSourceCurrent);
    }
    return guard();
  };
  const assertCurrent = () =>
    options.authority?.withCurrent(options.assertCurrent) ?? options.assertCurrent();
  try {
    const identity = {
      sessionKey: store.sessionKey,
      sessionId: scope.sessionId,
      idempotencyKey: preparedRequest.idempotencyKey,
    };
    const snapshot = await store.read({
      ...identity,
      kind: "stage",
      trackCompletion: options.trackCompletion === true,
    });
    if (snapshot.kind !== "stage") {
      throw new Error("Pending input read returned a different operation");
    }
    phase.mark("persist.stage.authority");
    const { current, existing, previous, committed } = snapshot;
    const fresh = current && !(existing || previous || committed);
    // Approval rechecks fresh input; replay needs a full read before disclosure.
    await (fresh && options.prepareMessageAfterIdempotencyCheck
      ? (options.authority?.prepareForSourceScope?.() ?? assertCurrent())
      : assertCurrent());
    assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
    if (!current) {
      return undefined;
    }
    const replayRequest = resolvePendingInputReplayRequest(preparedRequest, previous ?? existing);
    const { message, stableMessage, owed } = replayRequest;
    let requestHash = replayRequest.requestHash;
    if (previous && (previous.request_hash !== requestHash || previous.run_id !== options.runId)) {
      throw new Error("Input completion idempotency key conflicts with the accepted input");
    }
    if (previous && isFinalInputCompletion(previous.outcome)) {
      return consumedPendingInputReceipt(
        identity.idempotencyKey,
        message,
        "Input processing has already completed",
        previous.outcome,
      );
    }
    const assertUnowned = (
      row: Parameters<typeof hasRegisteredSessionPendingInputOwner>[1] | undefined = existing,
    ) => {
      if (row && hasRegisteredSessionPendingInputOwner(store.workerDatabasePath, row)) {
        throw new SessionPendingInputCustodyError(
          "Pending input is already admitted; wait for its current turn",
        );
      }
    };
    const reclaimsCancelledSourceTurn =
      options.reclaimCancelledSourceTurn === true &&
      !previous &&
      existing?.state === "cancelled" &&
      isRetryableSessionPendingInputEndCause(existing.end_cause) &&
      existing.consumed_event_id == null &&
      existing.request_hash === requestHash;
    // Explicit retries are caller-authorized; a recorded user Stop still wins.
    const reopensCancelled =
      existing?.state === "cancelled" &&
      ((options.retryCancelled === true && existing.end_cause !== "user-stop") ||
        reclaimsCancelledSourceTurn);
    if (existing) {
      if (
        !matchesSessionPendingInputRequest(existing, stableMessage, requestHash) ||
        (existing.run_id !== options.runId && !reclaimsCancelledSourceTurn && !owed)
      ) {
        throw new Error("Pending input idempotency key conflicts with the accepted input");
      }
      if (existing.consumed_event_id != null) {
        return consumedPendingInputReceipt(
          existing.input_id,
          parseSessionPendingInputMessage(existing.message_json),
          "Pending input has already been consumed",
        );
      }
      assertUnowned();
      // A queued row alone does not authorize retry after failed terminal settlement.
      // The original recorder or startup replay must retain this exact input ID.
      const canRetry =
        options.trackCompletion ||
        owed ||
        (existing.state === "queued" && options.reattachInputId === existing.input_id);
      if (
        (!options.requestFingerprint && !canRetry && !reclaimsCancelledSourceTurn) ||
        (existing.state !== "queued" && !reopensCancelled) ||
        (existing.lifecycle_generation === lifecycleGeneration && !canRetry && !reopensCancelled)
      ) {
        throw new Error("Pending input ownership ended; submit a new turn to continue");
      }
    }
    const settlementIdentity = () => ({
      ...identity,
      runId: options.runId,
      requestHash,
      lifecycleGeneration,
      ...(options.authority ? { authorityAgentId: scope.agentId } : {}),
    });
    const assertCompletion = () => {
      (options.assertCompletionCurrent ?? options.assertCurrent)();
      assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
      if (owner) {
        assertRegisteredSessionPendingInputOwner(owner);
      }
    };
    const completionInput = (outcome: AgentRunTerminalOutcome) => ({
      ...settlementIdentity(),
      kind: "complete" as const,
      outcome,
    });
    const complete = options.trackCompletion
      ? (outcome: AgentRunTerminalOutcome) => {
          if (finished || completion) {
            throw new Error("Input completion owner has already been released or is settling");
          }
          assertCompletion();
          return store.nativeMutation(completionInput(outcome), assertCompletion).outcome!;
        }
      : undefined;
    const completeAsync = options.trackCompletion
      ? (outcome: AgentRunTerminalOutcome) => {
          if (completion) {
            return completion;
          }
          if (finished) {
            return Promise.reject(new Error("Input completion owner has already been released"));
          }
          (options.authority?.assertLifetimeCurrent ?? assertCompletion)();
          completion = store
            .mutate(completionInput(outcome), (_, facts) => assertPrepared(facts, assertCompletion))
            .then((receipt) => {
              if (!receipt.outcome) {
                throw new Error("Input completion omitted its committed outcome");
              }
              return receipt.outcome;
            });
          return completion;
        }
      : undefined;
    const settle = (terminal?: {
      disposition: "cancelled" | "interrupted";
      endCause: SessionPendingInputEndCause;
    }) => {
      if (finished) {
        return;
      }
      finished = true;
      if (owner) {
        owner.settling = true;
      }
      // Prompt authority ends now; history custody lasts through terminal settlement.
      const settleDisposition = async () => {
        if (terminal && owner && !owner.consumed && !owner.preserveQueuedForRestart) {
          const receipt = await store.mutate(
            {
              ...settlementIdentity(),
              kind: "finish",
              inputId: owner.inputId,
              ...terminal,
            },
            () => assertRegisteredSessionPendingInputOwner(owner!),
          );
          if (receipt.withdrawnInputId === owner.inputId) {
            withdrawnOwners.add(owner);
          }
        }
      };
      const ending = completion
        ? completion
            .catch((error: unknown) => {
              rethrowIncognitoSessionError(error);
              if (hasSqliteWorkerOutcomeUnknown(error)) {
                throw error;
              }
            })
            .then(settleDisposition)
        : settleDisposition();
      store.retire(
        ending.then(
          () => {
            if (owner) {
              releaseSessionPendingInputOwner(owner);
            }
          },
          (error: unknown) => {
            if (owner && !hasSqliteWorkerOutcomeUnknown(error)) {
              releaseSessionPendingInputOwner(owner);
            }
            throw error;
          },
        ),
      );
    };
    const finish: SessionPendingInputOwner["finish"] = (disposition, endCause) =>
      settle({ disposition, endCause });
    const release = () => {
      if (!owner?.consumed) {
        throw new Error("Cannot release pending input before consumption");
      }
      settle();
    };
    store.bindCustody(() => {
      finished = true;
      if (owner) {
        releaseSessionPendingInputOwner(owner);
      }
    });
    const completionMethods = {
      ...(complete ? { complete, completeAsync } : {}),
      settled: store.settled,
    };
    const ownerScope = {
      sessionActor: scope.sessionActor,
      agentId: scope.agentId,
      databaseAgentId: store.databaseAgentId,
      sessionId: scope.sessionId,
      sessionKey: store.sessionKey,
      databasePath: store.path,
      workerDatabasePath: store.workerDatabasePath,
      idempotencyKey: identity.idempotencyKey,
      lifecycleGeneration,
      config: options.config,
      authority: options.authority,
      finish,
      release,
      relinquish: () => settle(),
    };
    if (committed) {
      // A matched receipt already proves the raw request. Its committed input owns
      // the once-only hook decision and JSON projection; only retired receipts need reconstruction.
      if (options.trackCompletion && !previous && !existing) {
        const committedHash = resolveCommittedPendingInputRequestHash(
          { ...options, message },
          committed.message,
        );
        if (!committedHash) {
          return undefined;
        }
        requestHash = committedHash;
        await assertCurrent();
      }
      owner = {
        ...ownerScope,
        inputId: randomUUID(),
        transcriptInputId: committed.messageId,
        messageJson: JSON.stringify(committed.message),
        assertCurrent: () => {
          store.assertCurrent();
          options.assertCurrent();
        },
        async assertReadCurrent() {
          await store.assertReadCurrent();
          options.assertCurrent();
        },
        consumed: true,
      };
      registerSessionPendingInputOwner(owner);
      retained = true;
      // Replays have committed bytes but still need execution and completion custody.
      const replayOwner = owner;
      return Object.assign(ownerReceipt(replayOwner, true), completionMethods, {
        validateCommittedReplay: async () => {
          replayOwner.assertCurrent();
          if (!options.trackCompletion && !previous && !existing) {
            // Staging adopted approved bytes. A completed replay must also match the raw retry;
            // unfinished current turns retain their original, once-only hook decision.
            await assertCurrent();
            resolveCommittedPendingInputRequestHash({ ...options, message }, committed.message);
            await assertCurrent();
          }
          replayOwner.assertCurrent();
        },
      });
    }
    phase.mark("persist.stage.sourceAuthority");
    return await runWithSessionSourceScope(
      existing && !owed ? undefined : options.assertFreshInputCurrent,
      async () => {
        phase.mark("persist.stage.message");
        const prepareMessage = () => {
          options.assertCurrent();
          options.assertFreshInputCurrent?.();
          return options.prepareMessageAfterIdempotencyCheck!(message);
        };
        // An adopted owed row takes the turn's bytes: a shared turn carries every result it answers.
        const prepared =
          existing && !owed
            ? parseSessionPendingInputMessage(existing.message_json)
            : options.prepareMessageAfterIdempotencyCheck
              ? options.authority
                ? await options.authority.withCurrent(prepareMessage)
                : prepareMessage()
              : message;
        if (!prepared) {
          return undefined;
        }
        const messageJson =
          (owed ? undefined : existing?.message_json) ??
          JSON.stringify(sanitizeTranscriptMessageForStorage(prepared));
        if (Buffer.byteLength(messageJson, "utf8") > MAX_PAYLOAD_BYTES) {
          throw new Error("Approved pending input exceeds the Gateway payload limit");
        }
        const inputId = existing?.input_id ?? randomUUID();
        const assertAdmittedCurrent = options.assertAdmittedCurrent ?? options.assertCurrent;
        phase.mark("persist.stage.commit");
        await store.mutate(
          {
            ...settlementIdentity(),
            kind: "stage",
            expected: snapshot,
            trackCompletion: options.trackCompletion === true,
            inputId,
            messageJson,
            originSourceJson:
              existing?.origin_source_json ??
              (options.recoverySource && options.recoverySource.kind !== "unavailable"
                ? JSON.stringify(origin.decodeQueuedOperatorRecoverySource(options.recoverySource))
                : undefined),
          },
          (_stage, facts) => {
            assertPrepared(facts, () => {
              options.assertCurrent();
              if (!existing) {
                options.assertFreshInputCurrent?.();
              }
              assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
              assertUnowned(facts?.candidate);
            });
          },
          (facts, assertSourceCurrent) => {
            using _ = observeDiagnosticsTimelinePhases("persist.stage.publication");
            const staged = facts?.receipt.stagedInput;
            if (!staged) {
              throw new SessionPendingInputCustodyError(
                "Pending input omitted its committed postimage",
              );
            }
            owner = {
              ...ownerScope,
              inputId: staged.input_id,
              transcriptInputId: staged.input_id,
              messageJson: staged.message_json,
              assertCurrent: () => {
                store.assertCurrent();
                assertAdmittedCurrent();
              },
              async assertReadCurrent() {
                await store.assertReadCurrent();
                assertAdmittedCurrent();
              },
              ...(existing ? { dedupeRetryAvailable: true as const } : {}),
            };
            // COMMIT already accepted this custody. Preserve it before fallible publication.
            registerSessionPendingInputOwner(owner);
            retained = true;
            if (fresh && !options.inputAlreadyAccepted) {
              cancelSelfSnoozeForUserInput(prepared, ownerScope);
            }
            options.onCommitted?.(Object.assign(ownerReceipt(owner), completionMethods));
            assertPrepared(
              facts,
              () => {
                options.assertCurrent();
                assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
              },
              assertSourceCurrent,
            );
          },
        );
        if (!owner) {
          throw new SessionPendingInputCustodyError(
            "Pending input did not publish its committed owner",
          );
        }
        return Object.assign(ownerReceipt(owner), completionMethods);
      },
      // Committed input now belongs to the receiver; the original source can retire.
      { checkAfter: false },
    );
  } finally {
    if (!retained) {
      await store.release();
    }
  }
}

export {
  listSessionPendingInputs,
  readSessionPendingInput,
} from "./session-pending-input-history.js";

/** The freshly staged owner may retry inbound bookkeeping once under its current admission. */
export async function prepareSessionPendingInputDedupeRecovery(
  scope: PendingInputScope,
  runId: string,
): Promise<(() => boolean) | undefined> {
  return prepareCurrentSessionPendingInputDedupeRecovery(
    { ...scope, sessionKey: resolveSqliteSessionKey(scope.sessionKey, scope.agentId) },
    runId,
  );
}

export { readSessionSubmittedInput } from "./session-pending-input-source.js";
