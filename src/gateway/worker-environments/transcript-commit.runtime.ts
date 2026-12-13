import { stableStringify } from "@openclaw/normalization-core";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { BoundAgentRunSessionTarget } from "../../agents/run-session-target.types.js";
import { sanitizeTranscriptMessage } from "../../agents/transcript-sanitize.js";
import type { SessionTranscriptWriteScope } from "../../config/sessions/session-accessor.sqlite-contract.js";
import { publishSessionEntryWorkerMetadataInvalidation } from "../../config/sessions/session-accessor.sqlite-entry-cache-publication.js";
import { publishTranscriptUpdate } from "../../config/sessions/session-accessor.sqlite-events.js";
import {
  resolveSqliteTranscriptScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { sanitizeTranscriptMessageForStorage } from "../../config/sessions/session-accessor.sqlite-transcript-store.js";
import { getSessionActorStorageBinding } from "../../config/sessions/session-actor-storage-binding.js";
import { readSessionActorStorageResult } from "../../config/sessions/session-actor-storage-result.js";
import { restoreSessionColdTranscript } from "../../config/sessions/session-cold-storage.js";
import type { SessionPendingInputAuthorityFacts } from "../../config/sessions/session-pending-input-authority.js";
import type { SessionPendingInputWorkerReceipt } from "../../config/sessions/session-pending-input.types.js";
import { readActiveTranscriptEntryAnchorAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { startSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import { applyAssistantDeliveryDirectives } from "../../config/sessions/transcript-assistant-delivery.js";
import { captureSessionTranscriptTargetBinding } from "../../config/sessions/transcript-target-binding.js";
import {
  captureOwnedTranscriptWriteAssertion,
  withOwnedSessionTranscriptWriterFence,
} from "../../config/sessions/transcript-write-context.js";
import { sha256Base64Url, sha256Hex } from "../../infra/crypto-digest.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { runtimeProcessEntrypoints } from "../../infra/runtime-process-entrypoints.js";
import { resolveRuntimeWorkerUrl } from "../../infra/runtime-worker-url.js";
import { createSqliteLifecycleAggregateError } from "../../infra/sqlite-lifecycle-errors.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  attachSessionTranscriptRunId,
  resolveTerminalAssistantTranscriptRunId,
} from "../../sessions/transcript-events.js";
import { captureOpenClawAgentDatabaseExecutionAsync } from "../../state/openclaw-agent-execution.js";
import { openOpenClawAgentSqliteWorkerStore } from "../../state/openclaw-agent-worker-store.js";
import { readTranscriptMessageIdempotencyKey } from "../session-transcript-entry-message.js";
import type { WorkerConnectionIdentity } from "./connection-identity.js";
import { prepareWorkerTurnTranscriptMessage } from "./placement-turn-claim-events.js";
import type {
  WorkerTranscriptCommitInput,
  WorkerTranscriptCommitOutcome,
  WorkerTranscriptCommitStore,
} from "./transcript-commit-ledger.js";
import { isCommittedAgentMessage } from "./transcript-commit-policy.js";
import type { WorkerTranscriptCommitApplication } from "./transcript-commit.js";
import type {
  ApplyTranscriptCommitResult,
  CommittedAgentMessage,
  TranscriptCommitInput,
} from "./transcript-commit.types.js";
import type { WorkerTranscriptOperations } from "./transcript-commit.worker.js";
import { captureWorkerTurnSteering } from "./worker-turn-run-owner.js";
import type { WorkerSteerCustody } from "./worker-turn-steering.js";

const log = createSubsystemLogger("gateway/worker-transcript");
const moduleUrl = resolveRuntimeWorkerUrl(runtimeProcessEntrypoints.workerTranscriptCommit);

async function applyWorkerTranscriptCommit(params: {
  assertCurrent: () => undefined;
  assertOwned: ReturnType<typeof captureOwnedTranscriptWriteAssertion>;
  identity: WorkerConnectionIdentity;
  messages: readonly CommittedAgentMessage[];
  assistantItemIds: ReadonlyMap<string, string>;
  steerIdentities: ReadonlyMap<string, string>;
  /** Pending custody each steer row consumes in this same write, by its idempotency key. */
  custodies: ReadonlyMap<string, WorkerSteerCustody>;
  recoverPersistedBatch: boolean;
  memoryReceipt?: WorkerTranscriptCommitInput;
  requestedBaseLeafId: string | null;
  runId: string | null;
  target: BoundAgentRunSessionTarget;
}): Promise<ApplyTranscriptCommitResult & { memoryOutcome?: WorkerTranscriptCommitOutcome }> {
  const target = withOwnedSessionTranscriptWriterFence<
    BoundAgentRunSessionTarget & SessionTranscriptWriteScope
  >({
    ...captureSessionTranscriptTargetBinding(params.target),
    expectedLifecycleRevision: params.target.expectedLifecycleRevision,
    expectedWriterRunId: params.target.expectedWriterRunId,
  });
  const assertCurrent = () => {
    params.assertCurrent();
    params.assertOwned();
    for (const custody of params.custodies.values()) {
      custody.assertCurrent();
    }
  };
  const custody: {
    idempotencyKey: string;
    facts: WorkerSteerCustody["facts"];
    relocation?: string;
  }[] = [];
  for (const [idempotencyKey, { facts, relocation }] of params.custodies) {
    custody.push(
      relocation === undefined ? { idempotencyKey, facts } : { idempotencyKey, facts, relocation },
    );
  }
  const publishCustody = (
    receipts: readonly { idempotencyKey: string; receipt: SessionPendingInputWorkerReceipt }[],
  ) => {
    for (const { idempotencyKey, receipt } of receipts) {
      params.custodies.get(idempotencyKey)?.publish(receipt);
    }
  };
  const custodyOwners = [...params.custodies.values()];
  /** Each consumed input's write runs under its current authority, like its local write. */
  const withCustodyCurrent = async (
    run: () => Promise<ApplyTranscriptCommitResult>,
    index = 0,
  ): Promise<ApplyTranscriptCommitResult> => {
    const owner = custodyOwners[index];
    return owner ? await owner.withCurrent(() => withCustodyCurrent(run, index + 1)) : await run();
  };
  assertCurrent();
  const normalizedMessages = params.messages.map((message) =>
    attachSessionTranscriptRunId(sanitizeTranscriptMessage(message), params.runId),
  );
  const { env: _env, ...scope } = target;
  const input: TranscriptCommitInput = {
    scope,
    messages: params.messages,
    lifecycleRevision: target.expectedLifecycleRevision,
    requestedBaseLeafId: params.requestedBaseLeafId,
    recoverPersistedBatch: params.recoverPersistedBatch,
    runId: params.runId,
    cwd: process.cwd(),
  };
  const prepareFresh = (recoveredCount: number) => {
    const messages = normalizedMessages.slice(recoveredCount);
    if (!messages.every(isCommittedAgentMessage)) {
      return undefined;
    }
    return messages.map((message) => {
      if (message.role === "assistant") {
        Object.assign(message, prepareWorkerTurnTranscriptMessage(params.identity, message));
        applyAssistantDeliveryDirectives(message);
      }
      return sanitizeTranscriptMessageForStorage(message);
    });
  };
  let applied: ApplyTranscriptCommitResult;
  let memoryOutcome: WorkerTranscriptCommitOutcome | undefined;
  const memory = getSessionActorStorageBinding(target);
  if (memory) {
    const preparedMessages = prepareFresh(0);
    if (!preparedMessages) {
      return { ok: false, reason: "invalid-batch" };
    }
    const { scope: _scope, ...batch } = input;
    if (!params.memoryReceipt) {
      throw new Error("Memory transcript commit requires its batch receipt");
    }
    const outcome = await memory.actor.storage!.mutate(
      {
        type: "session.workerTranscript.commit",
        input: {
          scope: target,
          batch,
          preparedMessages,
          receipt: params.memoryReceipt,
          ...(custody.length > 0 ? { custody } : {}),
        },
      },
      {
        ...memory.authority,
        assertCurrent() {
          memory.authority.assertCurrent();
          assertCurrent();
        },
        authorize(stage, facts, publication) {
          memory.authority.authorize(stage, facts, publication);
          if (
            isRecord(publication) &&
            publication.kind === "session-message" &&
            publication.check === "pending"
          ) {
            // SAFETY: The memory actor publishes the transaction's pending-input authority facts.
            const authority = publication.authority as
              | SessionPendingInputAuthorityFacts
              | undefined;
            for (const owner of params.custodies.values()) {
              owner.assertCurrent(authority, assertCurrent);
            }
          }
        },
      },
    );
    const committed = readSessionActorStorageResult(outcome);
    applied = committed.result;
    memoryOutcome = committed.outcome;
    publishCustody(committed.custody ?? []);
  } else {
    const options = toDatabaseOptions(resolveSqliteTranscriptScope(target));
    await restoreSessionColdTranscript(target, assertCurrent);
    assertCurrent();
    const execution = await captureOpenClawAgentDatabaseExecutionAsync(options);
    let worker:
      | Awaited<ReturnType<typeof openOpenClawAgentSqliteWorkerStore<WorkerTranscriptOperations>>>
      | undefined;
    let outcome: { ok: true; value: ApplyTranscriptCommitResult } | { ok: false; error: unknown };
    try {
      worker = await openOpenClawAgentSqliteWorkerStore<WorkerTranscriptOperations>(
        options,
        { execution },
        { moduleUrl, input: undefined },
      );
      const store = worker;
      const value = await withCustodyCurrent(() =>
        store.run(async (writer): Promise<ApplyTranscriptCommitResult> => {
          const databaseIdentity = execution.fileIdentity;
          if (!databaseIdentity) {
            throw new Error("Worker transcript has no prepared database identity");
          }
          const plan = await writer.execute({
            type: "transcript.prepare",
            input: { ...input, scope: { ...scope, storePath: databaseIdentity.nativeLocation } },
          });
          assertCurrent();
          if (!plan.ok || plan.messages.length === input.messages.length) {
            return plan;
          }
          const messages = prepareFresh(plan.messages.length);
          if (!messages) {
            return { ok: false, reason: "invalid-batch" };
          }
          assertCurrent();
          const committed = await writer.execute({
            type: "transcript.commit",
            input: { messages, ...(custody.length > 0 ? { custody } : {}) },
          });
          publishCustody(committed.custody ?? []);
          if (
            committed.result.ok &&
            committed.result.messages.some((message) => message.appended)
          ) {
            publishSessionEntryWorkerMetadataInvalidation({
              agentId: target.agentId,
              storePath: execution.path,
              databaseIdentity: databaseIdentity.physicalIdentity,
              sessionKey: target.sessionKey,
              entry: committed.entry,
              fullEntry: committed.entry,
            });
          }
          if (committed.projectionNeedsReconcile) {
            startSessionTranscriptIndexReconcile({
              ...options,
              preferredSessionId: target.sessionId,
            });
          }
          return committed.result;
        }, assertCurrent),
      );
      outcome = { ok: true, value };
    } catch (error) {
      outcome = { ok: false, error };
    }
    const cleanupFailures: unknown[] = [];
    for (const close of [() => worker?.close(), () => execution.release()]) {
      try {
        await close();
      } catch (error) {
        cleanupFailures.push(error);
      }
    }
    if (cleanupFailures.length > 0) {
      const cleanupError = createSqliteLifecycleAggregateError(
        [...(outcome.ok ? [] : [outcome.error]), ...cleanupFailures],
        "Worker transcript operation and cleanup failed",
        outcome.ok ? cleanupFailures[0] : (outcome.error ?? cleanupFailures[0]),
      );
      if (!outcome.ok) {
        throw cleanupError;
      }
      try {
        log.warn(
          `Worker transcript completed before cleanup failed: ${formatErrorMessage(cleanupError)}`,
        );
      } catch {
        // A diagnostic failure cannot erase the committed batch receipt.
      }
    }
    if (!outcome.ok) {
      throw outcome.error;
    }
    applied = outcome.value;
  }
  return { ...applied, ...(memoryOutcome ? { memoryOutcome } : {}) };
}

async function publishWorkerTranscriptCommit(
  applied: ApplyTranscriptCommitResult,
  params: Pick<
    Parameters<typeof applyWorkerTranscriptCommit>[0],
    "assertCurrent" | "assertOwned" | "assistantItemIds" | "runId" | "target"
  >,
): Promise<void> {
  if (!applied.ok) {
    return;
  }
  for (const message of applied.messages) {
    const itemId =
      message.message.role === "assistant"
        ? params.assistantItemIds.get(readTranscriptMessageIdempotencyKey(message.message) ?? "")
        : undefined;
    // Pending recovery can find a committed row whose original publication was lost.
    // A recovered sequence certifies active-branch membership; abandoned rows stay silent.
    if (!message.appended && (!itemId || message.messageSeq === undefined)) {
      continue;
    }
    const runId = resolveTerminalAssistantTranscriptRunId(message.message, params.runId);
    params.assertCurrent();
    params.assertOwned();
    await publishTranscriptUpdate(params.target, {
      lifecycleRevision: applied.lifecycleRevision,
      message: message.message,
      messageId: message.messageId,
      messageSeq: message.messageSeq,
      ...(itemId ? { assistantItemIds: [itemId] } : {}),
      ...(runId ? { runId } : {}),
    });
  }
}

export async function commitWorkerTranscript(
  store: WorkerTranscriptCommitStore | undefined,
  sessionId: string,
  params: Parameters<WorkerTranscriptCommitApplication>[0],
): Promise<WorkerTranscriptCommitOutcome> {
  const input: WorkerTranscriptCommitInput = {
    environmentId: params.identity.environmentId,
    sessionId,
    runEpoch: params.request.runEpoch,
    seq: params.request.seq,
    requestHash: sha256Hex(
      stableStringify({ baseLeafId: params.request.baseLeafId, messages: params.request.messages }),
    ),
  };
  const target = withOwnedSessionTranscriptWriterFence({
    ...captureSessionTranscriptTargetBinding(params.sessionTarget),
    expectedLifecycleRevision: params.sessionTarget.expectedLifecycleRevision,
    expectedWriterRunId: params.sessionTarget.expectedWriterRunId,
  });
  const assertOwned = captureOwnedTranscriptWriteAssertion(target);
  const assistantItemIds = new Map<string, string>();
  const steerIdentities = new Map<string, string>();
  const custodies = new Map<string, WorkerSteerCustody>();
  const steering = captureWorkerTurnSteering(params.identity);
  // Correlation belongs to the commit receipt, never stored or provider-visible content.
  const messages = params.request.messages.map((message, index) => {
    const idempotencyKey = `worker-commit-${sha256Base64Url(
      [sessionId, params.request.runEpoch, params.request.seq, index].join("\0"),
    )}`;
    if (message.role === "assistant") {
      const { itemId, ...assistant } = structuredClone(message);
      if (itemId) {
        assistantItemIds.set(idempotencyKey, itemId);
      }
      return { ...assistant, idempotencyKey };
    }
    if (message.role === "user") {
      const { steerIdentity, ...user } = structuredClone(message);
      const row = { ...user, idempotencyKey };
      if (!steerIdentity) {
        return row;
      }
      // Before preparation, so batch recovery and consumption read the same key.
      const prepared: { message: CommittedAgentMessage; custody?: WorkerSteerCustody } =
        steering?.prepareCommittedMessage(steerIdentity, row) ?? { message: row };
      steerIdentities.set(prepared.message.idempotencyKey, steerIdentity);
      if (prepared.custody) {
        custodies.set(prepared.message.idempotencyKey, prepared.custody);
      }
      return prepared.message;
    }
    return { ...structuredClone(message), idempotencyKey };
  });
  const { env: _env, ...anchorScope } = target;
  // Settles before the ACK cursor: a committed steer must never return to the queue.
  const committed = async (outcome: WorkerTranscriptCommitOutcome) => {
    if (outcome.ok) {
      for (const [index, message] of messages.entries()) {
        const steerIdentity = steerIdentities.get(message.idempotencyKey);
        const entryId = outcome.result.entryIds[index];
        if (!steerIdentity || !entryId) {
          continue;
        }
        try {
          await steering?.settleCommitted(steerIdentity, message, () =>
            readActiveTranscriptEntryAnchorAsync({ ...anchorScope, entryId }),
          );
        } catch (error) {
          log.warn(`Worker steering settlement failed: ${formatErrorMessage(error)}`);
        }
      }
    }
    await params.onCommitted?.(outcome);
  };
  const application = {
    assertCurrent: params.assertCurrent,
    assertOwned,
    identity: params.identity,
    messages,
    assistantItemIds,
    steerIdentities,
    custodies,
    requestedBaseLeafId: params.request.baseLeafId,
    runId: params.identity.runId,
    target,
  };
  if (getSessionActorStorageBinding(target)) {
    const applied = await applyWorkerTranscriptCommit({
      ...application,
      recoverPersistedBatch: false,
      memoryReceipt: input,
    });
    try {
      if (!applied.memoryOutcome) {
        throw new Error("Memory transcript commit omitted its batch receipt");
      }
      await committed(applied.memoryOutcome);
      return applied.memoryOutcome;
    } finally {
      await publishWorkerTranscriptCommit(applied, application);
    }
  }
  if (!store) {
    throw new Error("Durable transcript commit requires its ledger");
  }
  const complete = async (outcome: WorkerTranscriptCommitOutcome) => {
    const completed = await store.complete({ ...input, outcome }, params.assertCurrent);
    await committed(completed);
    return completed;
  };
  params.assertCurrent();
  const started = await store.begin(input, params.assertCurrent);
  if (started.kind === "replay") {
    params.assertCurrent();
    await committed(started.outcome);
    return started.outcome;
  }
  if (started.kind === "rejected") {
    params.assertCurrent();
    return { ok: false, reason: "invalid-batch" };
  }

  let authorityFailure: { error: unknown } | undefined;
  let applied: ApplyTranscriptCommitResult;
  try {
    applied = await applyWorkerTranscriptCommit({
      ...application,
      assertCurrent: () => {
        try {
          params.assertCurrent();
        } catch (error) {
          authorityFailure = { error };
          throw error;
        }
      },
      recoverPersistedBatch: started.kind === "recover",
    });
  } catch (error) {
    // A callback refusal has rolled back the agent transaction. Free only
    // this invocation's fresh reservation; unknown commit outcomes must recover.
    if (started.kind === "claimed" && authorityFailure && authorityFailure.error === error) {
      await store.discardUncommitted(input);
    }
    throw error;
  }
  try {
    if (!applied.ok) {
      return await complete({ ok: false, reason: applied.reason });
    }
    const entryIds = applied.messages.map((message) => message.messageId);
    const newLeafId = entryIds.at(-1);
    if (entryIds.length !== messages.length || !newLeafId) {
      return await complete({ ok: false, reason: "invalid-batch" });
    }
    return await complete({ ok: true, result: { entryIds, newLeafId } });
  } finally {
    // Publication can replace the claim, and still runs if replay bookkeeping fails.
    await publishWorkerTranscriptCommit(applied, application);
  }
}
