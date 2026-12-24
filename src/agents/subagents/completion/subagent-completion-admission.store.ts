import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { appendSessionTranscriptReport } from "../../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context-store.js";
import type { DeliveryQueueStoredStatus } from "../../../infra/delivery-queue-sqlite.kernel.js";
import type { QueuedSessionDelivery } from "../../../infra/session-delivery-queue.records.js";
import type { SessionDeliveryWorkerOperations } from "../../../infra/session-delivery-queue.worker.js";
import type { OpenClawStateDatabaseOptions } from "../../../state/openclaw-state-db.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { buildAnnounceIdempotencyKey } from "../../announce-idempotency.js";
import type { SubagentAnnounceDeliveryResult } from "../announce/subagent-announce-dispatch.js";
import { readSubagentRunAnnounceResult } from "../announce/subagent-announce-output.js";
import { retireSubagentCompletionControllerInput } from "../registry/subagent-controller-inputs.js";
import { ensureDeliveryState } from "../registry/subagent-delivery-state.js";
import { SUBAGENT_ENDED_REASON_KILLED } from "../registry/subagent-lifecycle-events.js";
import { subagentRegistryLog } from "../registry/subagent-registry-lifecycle-log.js";
import {
  getSubagentRunsForChildSession,
  subagentRuns,
} from "../registry/subagent-registry-memory.js";
import {
  mutateSubagentRuns,
  runSubagentRegistryWorkerWrite,
  SubagentRegistryMutationRejectedError,
  SubagentRegistryCommitReceiptError,
} from "../registry/subagent-registry-persistence.js";
import { isCanonicalSubagentRunRecord } from "../registry/subagent-registry.store.codec.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import {
  buildRequesterSettleWakeIdentity,
  sameRequesterSettleRunIdentity,
  captureRequesterSettleWakeProgress,
} from "../registry/subagent-requester-settle-identity.js";
import {
  compareSubagentRunGeneration,
  isSameSubagentRunOwner,
} from "../registry/subagent-run-generation.js";
import { retiredCancellationEndedAt } from "./subagent-completion-mutation.kernel.js";
import type {
  BlockSubagentCompletionRequest,
  RequesterWakeCommittedWrite,
  RequesterWakeMutation,
  SubagentCompletionMutation,
  SubagentCompletionMutationResult,
  SubagentCompletionRecord,
} from "./subagent-completion-mutation.types.js";
import { buildSubagentCompletionFailureNotice } from "./subagent-completion-notice-text.js";
import { resolveSubagentCompletionResultText } from "./subagent-completion-result.js";

export class SubagentCompletionSourceChangedError extends SubagentRegistryMutationRejectedError {}
class SubagentRequesterWakeProgressChangedError extends SubagentCompletionSourceChangedError {}

type AdmissionReceipt =
  SessionDeliveryWorkerOperations["sessionDelivery.admitSubagentCompletion"]["output"];
type MutationReceipt = SubagentCompletionMutationResult & { writeId: string };

export async function recordRequiredCompletionNotice(
  entry: SubagentRunRecord,
  reason: string,
  batch: readonly SubagentRunRecord[] = [entry],
  kind: "failed" | "delayed" | "result" = "failed",
): Promise<void> {
  const wake = entry.requesterSettleWake;
  if (
    kind !== "result" &&
    subagentRuns.get(entry.runId)?.delivery?.status === "delivered" &&
    (kind === "delayed" || !wake?.requesterYieldBatch)
  ) {
    return;
  }
  subagentRegistryLog.warn(`Subagent completion delivery ${kind}`, {
    runId: entry.runId,
    requesterSessionKey: entry.requesterSessionKey,
    reason,
  });
  if (
    entry.expectsCompletionMessage !== true ||
    entry.execution.status !== "terminal" ||
    entry.pauseReason === "sessions_yield"
  ) {
    return;
  }
  // An intentional stop with nothing captured has nothing to show; live siblings still do.
  const shown =
    kind === "result"
      ? batch
      : batch.filter(
          (child) =>
            child.endedReason !== SUBAGENT_ENDED_REASON_KILLED ||
            child.suppressAnnounceReason === "steer-restart" ||
            resolveSubagentCompletionResultText(child) !== undefined,
        );
  if (shown.length === 0) {
    return;
  }
  // Share the yielded requester's failure identity with its lifecycle settlement.
  const noticeId =
    wake?.requesterYieldBatch || batch.length > 1
      ? (wake?.requesterRunId ??
        buildAnnounceIdempotencyKey(
          `${
            buildRequesterSettleWakeIdentity({
              requesterSessionKey: entry.requesterSessionKey,
              requesterAgentId: entry.requesterAgentId,
              batchRunIds: wake?.batchRunIds ?? batch.map((member) => member.runId),
              rearmGeneration: wake?.rearmGeneration,
            }).batchKey
          }:delivery-failure`,
        ))
      : `subagent-delivery-failure:${entry.taskRunId ?? entry.runId}:${entry.delivery?.generation ?? 1}`;
  // Independently admitted partitions contain different saved results, even within one wake.
  const runId =
    kind === "result"
      ? buildAnnounceIdempotencyKey(
          `${noticeId}:result:${batch
            .map((child) => child.runId)
            .toSorted()
            .join(",")}`,
        )
      : noticeId;
  // Report delivery state without borrowing its retired execution authority.
  // Address the current chat, including a compaction successor; deletion and Stop get no notice.
  const requester = {
    agentId: entry.requesterAgentId,
    sessionKey: entry.requesterSessionKey,
    storePath: entry.requesterStorePath,
  };
  const current = await readSessionEntryReadOnlyInWorker(requester);
  if (!current?.sessionId || current.status === "killed") {
    return;
  }
  const customType = kind === "delayed" ? "subagent-delivery-delayed" : "subagent-completion";
  const findings =
    kind === "result"
      ? (
          await Promise.all(
            batch.map(async (child) => {
              const outcome = child.execution.outcome;
              return [
                `Child ${child.childSessionKey} (run ${child.runId})`,
                outcome?.status === "error"
                  ? outcome.error === "Gateway stopped"
                    ? "Interrupted by Gateway restart; not resumed."
                    : outcome.error
                  : outcome?.status,
                (await readSubagentRunAnnounceResult(child)).text,
              ]
                .filter(Boolean)
                .join("\n\n");
            }),
          )
        ).join("\n\n")
      : buildSubagentCompletionFailureNotice(shown, kind);
  const result = await runWithoutOwnedSessionTranscriptWrites(() =>
    appendSessionTranscriptReport(
      {
        ...requester,
        sessionId: current.sessionId,
        expectedLifecycleRevision: current.lifecycleRevision,
      },
      {
        kind: "custom",
        customTypes: [customType],
        selectReport: (latest) =>
          isRecord(latest?.details) && latest.details.runId === runId
            ? undefined
            : {
                customType,
                display: true,
                excludeFromContext:
                  kind !== "failed" ||
                  batch.every((child) => child.delivery?.requesterDelivery?.state === "consumed"),
                content: findings,
                details: { runId, childRunId: entry.runId, error: reason },
              },
      },
    ),
  );
  if (!result.ok) {
    throw new Error(`Child result failure notice could not be appended: ${result.error.code}`);
  }
}

function parseAcknowledgedRecord(value: unknown): SubagentCompletionRecord {
  if (
    !isRecord(value) ||
    !isCanonicalSubagentRunRecord(value.subagent) ||
    typeof value.subagent.runId !== "string" ||
    !value.subagent.runId ||
    typeof value.subagent.childSessionKey !== "string" ||
    !value.subagent.childSessionKey ||
    typeof value.subagent.requesterSessionKey !== "string" ||
    !value.subagent.requesterSessionKey ||
    (value.cleanupHandled !== undefined && typeof value.cleanupHandled !== "boolean")
  ) {
    throw new Error("Subagent completion acknowledgment has an invalid native record");
  }
  return {
    subagent: value.subagent,
    cleanupHandled: value.cleanupHandled,
  };
}

function parseAdmissionReceipt(value: unknown, writeId: string, runId: string): AdmissionReceipt {
  if (
    !isRecord(value) ||
    value.writeId !== writeId ||
    typeof value.claimed !== "boolean" ||
    typeof value.status !== "string"
  ) {
    throw new Error("Subagent completion acknowledgment does not identify its write");
  }
  const record = parseAcknowledgedRecord(value.record);
  if (record.subagent.runId !== runId) {
    throw new Error("Subagent completion acknowledged another native owner");
  }
  return { writeId, claimed: value.claimed, status: value.status, record };
}

function parseMutationReceipt(
  value: unknown,
  writeId: string,
  runIds: readonly string[],
  transferred?: readonly SubagentRunRecord[],
): MutationReceipt {
  const remaining = transferred ? new Set(runIds) : undefined;
  const owners = transferred && new Map(transferred.map((entry) => [entry.runId, entry]));
  const acceptRun = (id: string) => (remaining ? remaining.delete(id) : runIds.includes(id));
  if (
    !isRecord(value) ||
    value.writeId !== writeId ||
    (typeof value.applied !== "boolean" && value.applied !== null) ||
    !Array.isArray(value.records) ||
    !Array.isArray(value.retiredRunIds) ||
    !value.retiredRunIds.every((id): id is string => typeof id === "string" && acceptRun(id))
  ) {
    throw new Error("Subagent completion mutation acknowledgment does not identify its write");
  }
  const records = value.records.map((record) => {
    const acknowledged = parseAcknowledgedRecord(record);
    const expected = owners?.get(acknowledged.subagent.runId);
    if (
      !acceptRun(acknowledged.subagent.runId) ||
      (owners &&
        (!expected ||
          !sameRequesterSettleRunIdentity(acknowledged.subagent, expected) ||
          !sameCompletionCancellationOwner(acknowledged.subagent, expected)))
    ) {
      throw new Error("Subagent completion acknowledged another native owner");
    }
    return acknowledged;
  });
  if (
    remaining &&
    (value.applied !== true ||
      remaining.size ||
      records.length + value.retiredRunIds.length !== runIds.length)
  ) {
    throw new Error("Requester completion transfer omitted an admitted run");
  }
  return { writeId, applied: value.applied, records, retiredRunIds: value.retiredRunIds };
}

function hasNewerGeneration(current: SubagentRunRecord): boolean {
  return [...getSubagentRunsForChildSession(current.childSessionKey, current.childAgentId)].some(
    (candidate) => compareSubagentRunGeneration(candidate, current) > 0,
  );
}

export async function admitSubagentCompletionDelivery(params: {
  runId: string;
  plan: (current: SubagentRunRecord) => {
    queueEntry: QueuedSessionDelivery;
    subagent: SubagentRunRecord;
  };
  context: OpenClawStateWorkerContext;
  assertCurrent: () => void;
}): Promise<{
  id: string;
  claimed: boolean;
  status: DeliveryQueueStoredStatus;
  subagent: SubagentRunRecord;
}> {
  const expected = subagentRuns.get(params.runId);
  if (!expected) {
    throw new SubagentCompletionSourceChangedError("Subagent completion owner is unavailable");
  }
  return mutateSubagentRuns(
    [params.runId],
    (rows) => {
      const current = currentCompletionOwner(rows, expected);
      if (hasNewerGeneration(current)) {
        throw new SubagentCompletionSourceChangedError("Subagent completion source was replaced");
      }
      const prepared = params.plan(current);
      return {
        value: {
          id: prepared.queueEntry.id,
          claimed: false,
          status: "pending",
          subagent: current,
        },
        expected: current,
        ...prepared,
      };
    },
    {
      context: params.context,
      assertCurrent() {
        params.assertCurrent();
        if (!isSameSubagentRunOwner(subagentRuns.get(expected.runId), expected)) {
          throw new SubagentCompletionSourceChangedError(
            "Subagent completion owner changed before admission",
          );
        }
      },
      async commit(planned, authority) {
        const input = {
          writeId: randomUUID(),
          expected: planned.expected,
          subagent: planned.subagent,
          queueEntry: planned.queueEntry,
        };
        const receipt = await runSubagentRegistryWorkerWrite<AdmissionReceipt>(
          params.context,
          () => ({
            kind: "completion",
            writeId: input.writeId,
            assertCurrent: authority.assertCurrent,
            execute: (scope) =>
              scope.execute({ type: "sessionDelivery.admitSubagentCompletion", input }),
            decodeCommitted: (value) => parseAdmissionReceipt(value, input.writeId, params.runId),
          }),
        );
        const subagent = {
          ...receipt.record.subagent,
          cleanupHandled: planned.expected.cleanupHandled,
        };
        return {
          value: {
            id: planned.queueEntry.id,
            claimed: receipt.claimed,
            status: receipt.status,
            subagent,
          },
          postimages: new Map([[params.runId, subagent]]),
        };
      },
    },
  );
}

type CompletionMutationOptions = {
  context?: OpenClawStateWorkerContext;
  databaseOptions?: OpenClawStateDatabaseOptions;
  assertCurrent?: () => void;
};

type MutationPublication = { applied: boolean | null; publication: "published" | "unchanged" };

function sameCompletionCancellationOwner(
  current: SubagentRunRecord,
  expected: SubagentRunRecord,
): boolean {
  return (
    isDeepStrictEqual(current.killIntent, expected.killIntent) &&
    current.killReconciliation?.killedAt === expected.killReconciliation?.killedAt &&
    Boolean(current.killReconciliation?.taskCancellationAccepted) ===
      Boolean(expected.killReconciliation?.taskCancellationAccepted) &&
    Boolean(current.killReconciliation?.suppressTaskDelivery) ===
      Boolean(expected.killReconciliation?.suppressTaskDelivery) &&
    current.killReconciliation?.supersededAt === expected.killReconciliation?.supersededAt &&
    (current.endedReason === SUBAGENT_ENDED_REASON_KILLED) ===
      (expected.endedReason === SUBAGENT_ENDED_REASON_KILLED)
  );
}

function currentCompletionOwner(
  rows: ReadonlyMap<string, SubagentRunRecord>,
  expected: SubagentRunRecord,
): SubagentRunRecord {
  const current = rows.get(expected.runId);
  if (
    !current ||
    !isSameSubagentRunOwner(current, expected) ||
    !sameRequesterSettleRunIdentity(current, expected) ||
    current.execution.lifecycleGeneration !== expected.execution.lifecycleGeneration ||
    !isDeepStrictEqual(current.childSessionIdentity, expected.childSessionIdentity) ||
    !sameCompletionCancellationOwner(current, expected) ||
    current.suppressAnnounceReason !== expected.suppressAnnounceReason
  ) {
    throw new SubagentCompletionSourceChangedError(
      "Subagent completion owner changed before mutation",
    );
  }
  return current;
}

async function mutateCompletion(
  entries: readonly SubagentRunRecord[],
  plan: (rows: ReadonlyMap<string, SubagentRunRecord>) => SubagentCompletionMutation,
  options: CompletionMutationOptions & {
    onCommitted?: (
      receipt: SubagentCompletionMutationResult,
      mutation: SubagentCompletionMutation,
    ) => void;
    onPublished?: (applied: boolean | null) => void;
  } = {},
): Promise<MutationPublication> {
  const runIds = entries.map((entry) => entry.runId);
  const context =
    options.context ??
    captureOpenClawStateWorkerContext({
      path: options.databaseOptions?.database?.path ?? options.databaseOptions?.path,
      env: options.databaseOptions?.env,
    });
  const result = await mutateSubagentRuns(
    runIds,
    (rows) => {
      const value: {
        applied: boolean | null;
        receiptRetentionFailure?: { error: unknown };
      } = { applied: null };
      return { value, mutation: plan(rows) };
    },
    {
      context,
      assertCurrent() {
        options.assertCurrent?.();
        for (const expected of entries) {
          const current = subagentRuns.get(expected.runId);
          if (current && !isSameSubagentRunOwner(current, expected)) {
            throw new SubagentCompletionSourceChangedError(
              "Subagent completion owner changed before mutation",
            );
          }
        }
      },
      onPublished(_postimages, value) {
        if (value.receiptRetentionFailure) {
          throw value.receiptRetentionFailure.error;
        }
        options.onPublished?.(value.applied);
      },
      async commit(planned, authority) {
        const input = {
          writeId: randomUUID(),
          mutation: planned.mutation,
        };
        const receipt = await runSubagentRegistryWorkerWrite<MutationReceipt>(context, () => ({
          kind:
            input.mutation.kind === "requesterWake" || input.mutation.kind === "requesterBatch"
              ? "requester"
              : "completion",
          writeId: input.writeId,
          assertCurrent: authority.assertCurrent,
          execute: (scope) =>
            scope.execute({ type: "sessionDelivery.mutateSubagentCompletion", input }),
          decodeCommitted: (value, transferred) =>
            parseMutationReceipt(value, input.writeId, runIds, transferred ? entries : undefined),
        }));
        const postimages = new Map<string, SubagentRunRecord | null>();
        for (const runId of receipt.retiredRunIds) {
          postimages.set(runId, null);
        }
        for (const { subagent, cleanupHandled } of receipt.records) {
          postimages.set(subagent.runId, { ...subagent, cleanupHandled });
        }
        if (receipt.applied === true && postimages.size !== runIds.length) {
          throw new SubagentRegistryCommitReceiptError(
            new Error("Subagent completion acknowledged an incomplete native publication"),
          );
        }
        // Retain known commits before source retirement can refuse their publication.
        let receiptRetentionFailure: { error: unknown } | undefined;
        try {
          options.onCommitted?.(receipt, planned.mutation);
        } catch (error) {
          // A custody callback failure cannot discard already committed postimages.
          receiptRetentionFailure = { error };
        }
        return {
          value: {
            applied: receipt.applied,
            receiptRetentionFailure,
          },
          postimages,
        };
      },
    },
  );
  return {
    applied: result.applied,
    publication: result.applied === true ? "published" : "unchanged",
  };
}

export async function settleSubagentCompletionDelivery(
  params: { subagent: SubagentRunRecord; queueId: string } & CompletionMutationOptions,
): Promise<void> {
  await mutateCompletion(
    [params.subagent],
    (rows) => {
      const current = currentCompletionOwner(rows, params.subagent);
      if (current.delivery?.generation !== params.subagent.delivery?.generation) {
        throw new SubagentCompletionSourceChangedError(
          "Subagent completion delivery generation changed",
        );
      }
      // The registry freezes the source row; only delivery changes here.
      const subagent = {
        ...current,
        delivery: current.delivery && { ...current.delivery },
      };
      const delivery = ensureDeliveryState(subagent);
      if (delivery.status !== "delivered" || delivery.queueId !== undefined) {
        const now = Date.now();
        Object.assign(delivery, {
          status: "delivered",
          disposition: "delivered",
          deliveredAt: now,
          announcedAt: now,
          lastError: undefined,
          nextAttemptAt: undefined,
          queueId: undefined,
          payload: undefined,
        });
      }
      return { kind: "settle", queueId: params.queueId, expected: current, subagent };
    },
    params,
  );
}

export async function blockSubagentCompletionDelivery(
  params: BlockSubagentCompletionRequest &
    CompletionMutationOptions & { requesterBatch?: readonly SubagentRunRecord[] },
): Promise<boolean> {
  const {
    context: _context,
    databaseOptions: _databaseOptions,
    assertCurrent: _assertCurrent,
    requesterBatch: _requesterBatch,
    ...request
  } = params;
  const result = await mutateCompletion(
    [params.subagent],
    (rows) => {
      const current = currentCompletionOwner(rows, params.subagent);
      if ((current.delivery?.generation ?? 1) !== (params.subagent.delivery?.generation ?? 1)) {
        throw new SubagentCompletionSourceChangedError(
          "Subagent completion delivery generation changed",
        );
      }
      return { kind: "block", params: { ...request, subagent: current }, now: Date.now() };
    },
    {
      ...params,
      onPublished(applied) {
        if (
          applied === true &&
          (params.suspendedReason ||
            params.operatorAuthorityUnavailable ||
            params.disposition === "permanent_failure")
        ) {
          // The durable outcome precedes releasing the completion input.
          retireSubagentCompletionControllerInput(params.subagent);
        }
      },
    },
  );
  if (result.applied && (params.suspendedReason || params.disposition === "permanent_failure")) {
    await recordRequiredCompletionNotice(
      params.subagent,
      params.reason,
      params.requesterBatch,
      params.suspendedReason === "expiry" ? "delayed" : "failed",
    );
  }
  return result.applied === true;
}

export async function reconcileRetiredSubagentCancellation(
  expected: SubagentRunRecord,
  now: number,
): Promise<boolean | undefined> {
  const endedAt = retiredCancellationEndedAt(expected, now);
  if (endedAt === undefined || !expected.killReconciliation) {
    return undefined;
  }
  try {
    const result = await mutateCompletion([expected], (rows) => {
      const current = currentCompletionOwner(rows, expected);
      if (retiredCancellationEndedAt(current, now) !== endedAt || hasNewerGeneration(current)) {
        throw new SubagentCompletionSourceChangedError("Subagent completion source was replaced");
      }
      return { kind: "reconcileCancelled", expected: current, now };
    });
    return result.applied ?? undefined;
  } catch (error) {
    if (error instanceof SubagentCompletionSourceChangedError) {
      return false;
    }
    throw error;
  }
}

function currentRequesterEntries(
  rows: ReadonlyMap<string, SubagentRunRecord>,
  entries: readonly SubagentRunRecord[],
  operation: RequesterWakeMutation["kind"] | "settle",
  committed?: RequesterWakeCommittedWrite,
): Array<{ subagent: SubagentRunRecord }> {
  return entries.map((expected) => {
    if (!rows.has(expected.runId) && committed?.result.retiredRunIds.includes(expected.runId)) {
      return { subagent: expected };
    }
    // Terminal bookkeeping settles the owed wake, not the child's old execution custody.
    // Cleanup can change that custody while this exact wave remains owed.
    // Committed receipts validate their own postimages in the transaction owner.
    const current =
      operation === "transition" && !committed
        ? currentCompletionOwner(rows, expected)
        : rows.get(expected.runId);
    // A pause notice belongs to this child, even when a resumed sibling rekeys the cohort.
    const settlesPauseNotice =
      operation === "settle" &&
      current?.pauseReason === "sessions_yield" &&
      expected.pauseReason === "sessions_yield" &&
      current.requesterSettleWake?.pauseNotice;
    if (
      !current ||
      !isSameSubagentRunOwner(current, expected) ||
      !sameRequesterSettleRunIdentity(current, expected) ||
      (operation !== "transition" &&
        !committed &&
        (!current.requesterSettleWake ||
          current.requesterSettleWake.rearmGeneration !==
            expected.requesterSettleWake?.rearmGeneration ||
          (!settlesPauseNotice &&
            !isDeepStrictEqual(
              current.requesterSettleWake.batchRunIds?.toSorted(),
              expected.requesterSettleWake?.batchRunIds?.toSorted(),
            )) ||
          !isDeepStrictEqual(
            current.requesterSettleWake.pauseNotice,
            expected.requesterSettleWake?.pauseNotice,
          ) ||
          (current.requesterSettleWake.yieldedFinalDeliverable === true) !==
            (expected.requesterSettleWake?.yieldedFinalDeliverable === true)))
    ) {
      throw new SubagentCompletionSourceChangedError(
        "Subagent requester wake owner changed before settlement",
      );
    }
    if (
      !committed &&
      (current.delivery?.generation !== expected.delivery?.generation ||
        !sameCompletionCancellationOwner(current, expected) ||
        (operation !== "settle" &&
          !isDeepStrictEqual(
            captureRequesterSettleWakeProgress(current),
            captureRequesterSettleWakeProgress(expected),
          )))
    ) {
      throw new SubagentRequesterWakeProgressChangedError(
        "Subagent requester wake cohort changed before mutation",
      );
    }
    return { subagent: current };
  });
}

type RequesterCompletionMutationOptions = CompletionMutationOptions & {
  committed?: RequesterWakeCommittedWrite;
  onCommitted?: (write: RequesterWakeCommittedWrite) => void;
  onPublished?: () => void;
};

/** The wake episode retains this receipt until its current host owner can adopt it. */
export async function mutateRequesterCompletionBatch(
  params: RequesterCompletionMutationOptions & {
    entries: readonly SubagentRunRecord[];
    assertCurrent: () => void;
    operation: RequesterWakeMutation | { kind: "settle"; outcome: SubagentAnnounceDeliveryResult };
  },
): Promise<MutationPublication> {
  if (params.operation.kind === "settle" && !params.operation.outcome.delivered) {
    params.assertCurrent();
    // Delete cleanup may retire the last result row. Its visible outcome must commit first.
    for (const entry of params.entries) {
      await recordRequiredCompletionNotice(
        entry,
        params.operation.outcome.error ?? params.operation.outcome.disposition ?? "not delivered",
        params.entries,
      );
    }
  }
  const publication = await mutateCompletion(
    params.entries,
    (rows) => {
      const cohort = {
        entries: currentRequesterEntries(
          rows,
          params.entries,
          params.operation.kind,
          params.committed,
        ),
        committed: params.committed,
      };
      return params.operation.kind === "settle"
        ? { ...cohort, kind: "requesterBatch", outcome: params.operation.outcome, now: Date.now() }
        : { ...cohort, kind: "requesterWake", operation: params.operation };
    },
    {
      ...params,
      onPublished: () => params.onPublished?.(),
      onCommitted(result, mutation) {
        if (
          !params.committed &&
          (mutation.kind === "requesterBatch" || mutation.kind === "requesterWake")
        ) {
          params.onCommitted?.({ entries: mutation.entries, result });
        }
      },
    },
  );
  return publication;
}
