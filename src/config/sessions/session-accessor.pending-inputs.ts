import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.types.js";
import { decodeRequesterOrigin, type RequesterOrigin } from "../../agents/requester-origin.js";
import type { ScriptWakeOrigin } from "../../auto-reply/reply/session-event-contract.js";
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
import { scheduledNoticeWrites } from "../../infra/scheduled-notice.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../infra/sqlite-worker-contract.js";
import { cancelSelfSnoozeForUserInput } from "../../sessions/session-self-snooze.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { applyUserTurnReplacementText } from "../../sessions/user-turn-transcript.message.js";
import type { VoiceTranscriptRedelivery } from "../../sessions/user-turn-transcript.types.js";
import { rethrowIncognitoSessionError } from "../../state/incognito-session-error.js";
import { runOpenClawAgentWriteAdmission } from "../../state/openclaw-agent-write-admission.js";
import {
  preparePendingInputRequest,
  matchRedeliveredVoiceTranscript,
  resolveCommittedPendingInputRequestHash,
  resolvePendingInputReplayRequest,
  matchesSessionPendingInputRequest,
  sourceTurnMediaRequestHash,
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
import type { SessionPendingInputRow } from "./session-pending-input.types.js";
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

export function bindSessionPendingInputMentionInvitation(
  receipt: SessionPendingInputReceipt,
  prepare: (message: PersistedUserTurnMessage) => PreparedSessionMentionInvitation | undefined,
): void {
  bindPendingInputMentionInvitation(receiptOwners.get(receipt), prepare);
}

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
  const message = parseSessionPendingInputMessage(owner.messageJson, owner.redeliveredMedia);
  owner.requesterOrigin ??= decodeRequesterOrigin(message["__openclaw"]?.requesterOrigin);
  const receipt: SessionPendingInputReceipt = {
    get state() {
      return !queuedReplay && (owner.consumed || owner.sources?.every((source) => source.consumed))
        ? "consumed"
        : "queued";
    },
    inputId: queuedReplay ? owner.transcriptInputId : owner.inputId,
    sessionId: owner.sessionId,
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

export function withSessionPendingInputPersistence<T>(
  receipt: SessionPendingInputReceipt,
  persist: () => T,
): T {
  const owner = receiptOwners.get(receipt);
  return owner ? runWithSessionPendingInputPersistence(owner, persist) : receipt.run(persist);
}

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
    redeliveredMedia: undefined,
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
  scriptWakeOrigin?: ScriptWakeOrigin;
  recoverQueuedInput?: Pick<SessionPendingInputRow, "input_id" | "request_hash" | "message_json">;
  trackCompletion?: boolean;
  retryCancelled?: boolean;
  reattachInputId?: string;
  reclaimCancelledSourceTurn?: boolean;
  onCancelledSourceMismatch?: () => void;
  voiceRedelivery?: VoiceTranscriptRedelivery;
  sourceMedia?: {
    identities: unknown[];
    legacyIdentities?: unknown[];
    locations: NonNullable<SessionPendingInputOwner["redeliveredMedia"]>;
  };
  assertCurrent: () => void;
  assertFreshInputCurrent?: SessionSourceAssertion;
  assertAdmittedCurrent?: () => void;
  assertCompletionCurrent?: () => void;
};

export async function identifyChannelInputMedia(message: PersistedUserTurnMessage, cwd?: string) {
  const media = message["__openclaw"]?.media;
  return Array.isArray(media) && media.length
    ? (await import("../../media/inbound-media-identity.js")).identifyInboundMedia(media, cwd)
    : undefined;
}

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
    await (fresh && options.prepareMessageAfterIdempotencyCheck
      ? (options.authority?.prepareForSourceScope?.() ?? assertCurrent())
      : assertCurrent());
    assertAgentRunLifecycleGenerationCurrent(lifecycleGeneration);
    if (!current) {
      return undefined;
    }
    const recovery = options.recoverQueuedInput;
    const retriesCancelled =
      options.retryCancelled === true &&
      existing?.state === "cancelled" &&
      existing.end_cause !== "user-stop";
    if (
      recovery &&
      (!existing ||
        (existing.state !== "queued" && !retriesCancelled) ||
        existing.input_id !== recovery.input_id ||
        existing.request_hash !== recovery.request_hash ||
        existing.message_json !== recovery.message_json ||
        existing.consumed_event_id != null ||
        previous ||
        committed)
    ) {
      return undefined;
    }
    const replayRequest = resolvePendingInputReplayRequest(preparedRequest, previous ?? existing);
    const { message, stableMessage, owed } = replayRequest;
    let requestHash = recovery?.request_hash ?? replayRequest.requestHash;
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
    const cancelledSourceTurn =
      options.reclaimCancelledSourceTurn === true &&
      !previous &&
      existing?.state === "cancelled" &&
      isRetryableSessionPendingInputEndCause(existing.end_cause) &&
      existing.consumed_event_id == null
        ? existing
        : undefined;
    let redeliveredMedia: SessionPendingInputOwner["redeliveredMedia"];
    let reclaimedVoiceTranscript: string | undefined;
    if (
      options.reclaimCancelledSourceTurn &&
      options.sourceMedia &&
      !options.requestFingerprint &&
      !previous &&
      (fresh ||
        cancelledSourceTurn ||
        (existing?.run_id === options.runId &&
          isDeepStrictEqual(
            parseSessionPendingInputMessage(existing.message_json)["__openclaw"]?.media,
            message["__openclaw"]?.media,
          )))
    ) {
      let sourceHash = sourceTurnMediaRequestHash(message, options.sourceMedia.identities);
      // Older mixed-media receipts hashed host-staged entries as exact facts.
      if (!fresh && sourceHash !== existing?.request_hash && options.sourceMedia.legacyIdentities) {
        const legacyHash = sourceTurnMediaRequestHash(
          message,
          options.sourceMedia.legacyIdentities,
        );
        if (legacyHash === existing?.request_hash) {
          sourceHash = legacyHash;
        }
      }
      if (
        cancelledSourceTurn?.end_cause === "failed" &&
        sourceHash !== cancelledSourceTurn.request_hash &&
        options.voiceRedelivery &&
        options.sourceMedia.locations.length === 1 &&
        options.sourceMedia.locations[0]
      ) {
        const accepted = parseSessionPendingInputMessage(cancelledSourceTurn.message_json);
        reclaimedVoiceTranscript = matchRedeliveredVoiceTranscript(
          message,
          options.voiceRedelivery.transcript,
          options.sourceMedia.identities,
          accepted.content,
          cancelledSourceTurn.request_hash,
        );
        if (reclaimedVoiceTranscript !== undefined) {
          sourceHash = cancelledSourceTurn.request_hash;
        }
      }
      if (fresh || sourceHash === existing?.request_hash) {
        requestHash = sourceHash;
        if (cancelledSourceTurn) {
          redeliveredMedia = options.sourceMedia.locations;
        }
      }
    }
    const reclaimsCancelledSourceTurn = cancelledSourceTurn?.request_hash === requestHash;
    if (
      cancelledSourceTurn &&
      !reclaimsCancelledSourceTurn &&
      !committed &&
      options.onCancelledSourceMismatch
    ) {
      options.onCancelledSourceMismatch();
      return undefined;
    }
    const reopensCancelled = retriesCancelled || reclaimsCancelledSourceTurn;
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
      const canRetry =
        options.trackCompletion ||
        owed ||
        recovery !== undefined ||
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
      const settleDisposition = async () => {
        if (
          terminal &&
          owner &&
          !owner.consumed &&
          (!owner.preserveQueuedForRestart || terminal.endCause === "reset")
        ) {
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
      const replayOwner = owner;
      return Object.assign(ownerReceipt(replayOwner, true), completionMethods, {
        validateCommittedReplay: async () => {
          replayOwner.assertCurrent();
          if (!options.trackCompletion && !previous && !existing) {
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
        const assertMessageCurrent = () => {
          options.assertCurrent();
          options.assertFreshInputCurrent?.();
        };
        const beforeWrite =
          fresh && options.prepareMessageAfterIdempotencyCheck
            ? scheduledNoticeWrites.get(options.assertCurrent)
            : undefined;
        if (beforeWrite) {
          assertMessageCurrent();
          const pending = beforeWrite();
          if (pending) {
            await pending;
          }
        }
        const prepareMessage = () => {
          assertMessageCurrent();
          return options.prepareMessageAfterIdempotencyCheck!(message);
        };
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
              (options.scriptWakeOrigin ? JSON.stringify(options.scriptWakeOrigin) : undefined) ??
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
              redeliveredMedia,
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
        if (reclaimedVoiceTranscript !== undefined) {
          options.voiceRedelivery?.restore(reclaimedVoiceTranscript);
        }
        const receipt = Object.assign(ownerReceipt(owner), completionMethods);
        if (
          options.reclaimCancelledSourceTurn &&
          (identity.idempotencyKey.startsWith("channel-user:v1:") ||
            options.inputAlreadyAccepted) &&
          !options.authority &&
          !options.trackCompletion &&
          !options.requestFingerprint
        ) {
          const source = owner;
          let original = message;
          let media = options.sourceMedia;
          receipt.refreshChannelMessage = async (replacement, cwd) => {
            const check = () => {
              assertSessionPendingInputLifetimeCurrent(source);
              if (finished || source.consumed || source.settling) {
                throw new SessionPendingInputCustodyError("Channel input already settled");
              }
            };
            check();
            const candidate =
              typeof replacement === "string"
                ? applyUserTurnReplacementText(original, replacement)
                : replacement;
            if (isDeepStrictEqual(candidate, original)) {
              return;
            }
            const approved = candidate && options.prepareMessageAfterIdempotencyCheck?.(candidate);
            if (
              !candidate ||
              !approved ||
              readMessageIdempotencyKey(approved) !== identity.idempotencyKey
            ) {
              throw new SessionPendingInputCustodyError("Channel edit was not approved");
            }
            const next = JSON.stringify(sanitizeTranscriptMessageForStorage(approved));
            if (Buffer.byteLength(next, "utf8") > MAX_PAYLOAD_BYTES) {
              throw new Error("Approved pending input exceeds the Gateway payload limit");
            }
            const nextMedia =
              typeof replacement === "string"
                ? media
                : await identifyChannelInputMedia(candidate, cwd);
            const nextHash = nextMedia
              ? sourceTurnMediaRequestHash(candidate, nextMedia.identities)
              : preparePendingInputRequest({ message: candidate, runId: options.runId })
                  .requestHash;
            check();
            const expected = await store.read({
              ...identity,
              kind: "stage",
              trackCompletion: false,
            });
            check();
            if (
              expected.kind !== "stage" ||
              expected.existing?.input_id !== inputId ||
              expected.existing.state !== "queued" ||
              expected.existing.run_id !== options.runId ||
              expected.existing.request_hash !== requestHash ||
              expected.existing.lifecycle_generation !== lifecycleGeneration ||
              expected.existing.message_json !== source.messageJson ||
              expected.existing.consumed_event_id !== null
            ) {
              throw new SessionPendingInputCustodyError("Channel edit lost its queued input");
            }
            await store.mutate(
              {
                ...settlementIdentity(),
                requestHash: nextHash,
                kind: "stage",
                expected,
                trackCompletion: false,
                inputId,
                messageJson: next,
                replaceChannelMessage: true,
              },
              check,
              (facts) => {
                const updated = facts?.receipt.stagedInput;
                if (!updated) {
                  throw new SessionPendingInputCustodyError(
                    "Channel edit omitted its committed postimage",
                  );
                }
                original = candidate;
                requestHash = updated.request_hash;
                media = nextMedia;
                source.redeliveredMedia = undefined;
                source.messageJson = updated.message_json;
                receipt.message = parseSessionPendingInputMessage(
                  source.messageJson,
                  source.redeliveredMedia,
                );
              },
            );
          };
        }
        return receipt;
      },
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
