// Q3 settlement for delegate claims whose admission cannot be proven (RFC
// docs/design/continue-work-signal-v2.md §5.4.4): the record fails with its
// attempts kept and owes exactly one `[continuation:delegate-spawn-interrupted]`
// notice, whose queue insert and obligation clear commit together (§5.4.2).
import { prepareSessionDeliveryEnqueue } from "../../infra/session-delivery-queue-storage.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  scheduleCommittedContinuationNotice,
  surfaceDurableContinuationNotice,
} from "./continuation-notice-surface.js";
import { settleContinuationNotice } from "./custody/custody-store.js";
import {
  buildContinuationSpawnInterruptedNotice,
  type ContinuationSpawnInterruptedSource,
} from "./custody/spawn-interrupted-notice.js";
import {
  decodeDelegateState,
  getDelegateRecord,
  listDelegateRecords,
  updateDelegateRecord,
  type DelegateCustodyRecord,
} from "./delegate-flow-store.js";
import { captureContinuationQueueContext } from "./queue-context.js";
import {
  captureOwnerlessNoticeAuthority,
  loadRequesterSessionEntryInWorker,
  matchesRequesterOccurrence,
  resolveClaimedRequesterOccurrence,
} from "./requester-occurrence.js";
import type { PendingContinuationDelegate } from "./types.js";

const log = createSubsystemLogger("continuation/delegate-store");

/**
 * Terminalize a claim whose child admission cannot be proven (RFC §5.4.4, Q3):
 * the record fails with its attempts kept, owes exactly one
 * `[continuation:delegate-spawn-interrupted]` notice, and is never spawned
 * again. The obligation and its delivery are separate commits, as for the work
 * notice; a crash between them leaves the obligation for recovery.
 */
export async function terminalizeInterruptedDelegateClaim(
  delegate: Pick<PendingContinuationDelegate, "flowId" | "expectedRevision">,
  options: { collision?: boolean; ownerAgentId?: string } = {},
): Promise<boolean> {
  const current = delegate.flowId ? await getDelegateRecord(delegate.flowId) : undefined;
  if (!current || current.revision !== delegate.expectedRevision) {
    return false;
  }
  if (options.collision) {
    log.warn(
      `[continuation:delegate-run-id-collision] flowId=${current.recordId} a subagent run under a recorded child run id belongs to another requester; not adopted`,
    );
  }
  const failed = await updateDelegateRecord({
    record: current,
    patch: {
      status: "failed",
      phase: "Delegate spawn interrupted before admission could be proven",
      failureReason: "spawn-interrupted",
      terminalNoticePending: "delegate-spawn-interrupted",
    },
  });
  if (!failed.applied) {
    return false;
  }
  await deliverOwedDelegateNotice(
    failed.record,
    options.ownerAgentId ? { ownerAgentId: options.ownerAgentId } : {},
  );
  return true;
}

function interruptedNoticeSource(
  record: DelegateCustodyRecord,
): ContinuationSpawnInterruptedSource {
  return {
    kind: "record",
    recordId: record.recordId,
    childRunIds: record.spawnAttempts.map((attempt) => attempt.childRunId),
  };
}

/**
 * Deliver an owed interrupted-spawn notice: the notice row insert and the
 * obligation clear commit together (RFC §5.4.2). Returns the queue entry ID
 * the notice lives in, or undefined when nothing was owed.
 */
export async function deliverOwedDelegateNotice(
  record: DelegateCustodyRecord,
  options: { ownerAgentId?: string } = {},
): Promise<{ entryId: string; entryStatus: string } | undefined> {
  if (record.terminalNoticePending !== "delegate-spawn-interrupted") {
    return undefined;
  }
  const state = decodeDelegateState(record);
  const capturedOccurrence = resolveClaimedRequesterOccurrence(state);
  const recipientAuthority = capturedOccurrence
    ? state?.recipientAuthorityBinding?.interruptionRequester
    : undefined;
  const ownerless =
    !recipientAuthority && capturedOccurrence?.ownerAbsent ? capturedOccurrence : undefined;
  const queueContext = captureContinuationQueueContext();
  const readOwnerlessRequester = async (): Promise<"current" | "changed" | "unreadable"> => {
    if (!ownerless) {
      return "changed";
    }
    try {
      const entry = await loadRequesterSessionEntryInWorker(
        record.ownerSessionKey,
        options.ownerAgentId,
        () => queueContext.admission.assertCurrent(),
      );
      return matchesRequesterOccurrence(entry, ownerless) ? "current" : "changed";
    } catch {
      return "unreadable";
    }
  };
  const ownerlessRequester = await readOwnerlessRequester();
  if (ownerlessRequester === "unreadable") {
    log.warn(
      `[continuation:delegate-spawn-interrupted-notice-held] flowId=${record.recordId} session=${record.ownerSessionKey} requester occurrence is unreadable; the obligation stays for the next recovery pass`,
    );
    return undefined;
  }
  const notice = buildContinuationSpawnInterruptedNotice({
    sessionKey: record.ownerSessionKey,
    source: interruptedNoticeSource(record),
    task: state?.task ?? "",
    recipientAuthority,
    expectedRequesterOccurrence: ownerlessRequester === "current" ? ownerless : undefined,
  });
  const now = Date.now();
  const { bound } = prepareSessionDeliveryEnqueue(
    notice,
    now,
    notice.recipientAuthority || notice.expectedRequesterOccurrence ? undefined : "held",
  );
  const settled = await settleContinuationNotice({
    recordId: record.recordId,
    ownerSessionKey: record.ownerSessionKey,
    expectedRevision: record.revision,
    notice: bound,
    now,
  });
  if (settled.outcome !== "settled") {
    return undefined;
  }
  log.info(
    `[continuation:delegate-spawn-interrupted-notice] flowId=${record.recordId} session=${record.ownerSessionKey} deliveryId=${settled.entryId}`,
  );
  if (notice.expectedRequesterOccurrence) {
    const ownerlessAuthority =
      ownerless && settled.entryStatus === "pending"
        ? await captureOwnerlessNoticeAuthority(
            record.ownerSessionKey,
            options.ownerAgentId,
            ownerless,
          ).catch(() => undefined)
        : undefined;
    if (ownerlessAuthority) {
      await surfaceDurableContinuationNotice({
        entryId: settled.entryId,
        entryStatus: settled.entryStatus,
        sessionKey: record.ownerSessionKey,
        ...(options.ownerAgentId ? { ownerAgentId: options.ownerAgentId } : {}),
        text: notice.text,
        reason: "continuation-delegate-spawn-interrupted",
        ownerlessAuthority,
      });
    } else if (settled.entryStatus === "pending") {
      await scheduleCommittedContinuationNotice(settled.entryId, { queueContext });
    }
    return { entryId: settled.entryId, entryStatus: settled.entryStatus };
  }
  await surfaceDurableContinuationNotice({
    entryId: settled.entryId,
    entryStatus: settled.entryStatus,
    sessionKey: record.ownerSessionKey,
    ...(options.ownerAgentId ? { ownerAgentId: options.ownerAgentId } : {}),
    text: notice.text,
    reason: "continuation-delegate-spawn-interrupted",
    interruption: { authority: notice.recipientAuthority, inserted: settled.inserted },
  });
  return { entryId: settled.entryId, entryStatus: settled.entryStatus };
}

/** Every delegate record that still owes its interrupted-spawn notice. */
export async function listOwedDelegateNotices(): Promise<DelegateCustodyRecord[]> {
  return (await listDelegateRecords({ kinds: ["delegate"], statuses: ["failed"] })).filter(
    (record) => record.terminalNoticePending === "delegate-spawn-interrupted",
  );
}
