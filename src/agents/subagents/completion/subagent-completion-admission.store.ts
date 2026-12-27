import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import { getRuntimeConfigSnapshot } from "../../../config/runtime-snapshot.js";
import {
  appendSessionTranscriptReport,
  readLatestSessionTranscriptReport,
  type SessionAccessScope,
  type SessionTranscriptWriteScope,
} from "../../../config/sessions/session-accessor.js";
import { resolveSqliteScope } from "../../../config/sessions/session-accessor.sqlite-read-scope.js";
import { toDatabaseOptions } from "../../../config/sessions/session-accessor.sqlite-scope-helpers.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { matchesSessionTranscriptRef } from "../../../config/sessions/transcript-store-identity.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context-store.js";
import { withSessionTranscriptWriteAssertion } from "../../../config/sessions/transcript-write-context.js";
import type { InternalSessionEntry } from "../../../config/sessions/types.js";
import type { DeliveryQueueStoredStatus } from "../../../infra/delivery-queue-sqlite.kernel.js";
import { collectNestedErrorCandidates } from "../../../infra/error-graph-internal.js";
import type { QueuedSessionDelivery } from "../../../infra/session-delivery-queue.records.js";
import type { SessionDeliveryWorkerOperations } from "../../../infra/session-delivery-queue.worker.js";
import { hasSqliteWorkerOutcomeUnknown } from "../../../infra/sqlite-worker-contract.js";
import { getGatewayContextResolver } from "../../../plugins/runtime/gateway-request-scope.js";
import { isIncognitoSessionKey } from "../../../routing/session-key.js";
import { isSessionRunActive } from "../../../sessions/session-controller.queries.js";
import { getReplyOperationSessionReader } from "../../../sessions/session-controller.session-reader.js";
import { findSessionControllerEntries } from "../../../sessions/session-controller.state.js";
import { SESSION_STALL_ERROR } from "../../../sessions/session-controller.watchdog-error.js";
import { createKeyedPendingPromiseTracker } from "../../../shared/pending-promises.js";
import { resolveOpenClawAgentSqlitePath } from "../../../state/openclaw-agent-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { buildAnnounceIdempotencyKey } from "../../announce-idempotency.js";
import { resolveSubagentRequesterAgentId } from "../../subagent-requester-owner.js";
import type { SubagentAnnounceDeliveryResult } from "../announce/subagent-announce-dispatch.js";
import { readSubagentRunAnnounceResult } from "../announce/subagent-announce-output.js";
import { resolveRequesterStorageKey } from "../announce/subagent-requester-store-key.js";
import { retireSubagentCompletionControllerInput } from "../registry/subagent-controller-inputs.js";
import {
  ensureDeliveryState,
  getDeliveryLastError,
  hasConsumedRequesterInput,
  isSubagentDeliveryClosed,
} from "../registry/subagent-delivery-state.js";
import {
  SUBAGENT_ENDED_REASON_KILLED,
  subagentWorkerOutcomeStatus,
} from "../registry/subagent-lifecycle-events.js";
import { subagentRegistryLog } from "../registry/subagent-registry-lifecycle-log.js";
import {
  getSubagentRunsForChildSession,
  subagentRuns,
} from "../registry/subagent-registry-memory.js";
import {
  assertSubagentRegistryWriteSourceCurrent,
  assertSubagentRegistryWriteOutcomeKnown,
  mutateSubagentRuns,
  runSubagentRegistryWorkerWrite,
  SubagentRegistryMutationRejectedError,
  SubagentRegistryCommitReceiptError,
} from "../registry/subagent-registry-persistence.js";
import { isCanonicalSubagentRunRecord } from "../registry/subagent-registry.store.codec.js";
import type { SubagentRunRecord } from "../registry/subagent-registry.types.js";
import {
  captureRequesterSettleWakeProgress,
  sameRequesterSettleRunIdentity,
} from "../registry/subagent-requester-settle-identity.js";
import { isSubagentPausedByYield } from "../registry/subagent-requester-turn-custody.js";
import {
  compareSubagentRunGeneration,
  isSameSubagentRunOwner,
} from "../registry/subagent-run-generation.js";
import { retiredCancellationEndedAt } from "./subagent-completion-mutation.kernel.js";
import type {
  RequesterWakeCommittedWrite,
  RequesterWakeMutation,
  SubagentCompletionMutation,
  SubagentCompletionMutationResult,
  SubagentCompletionRecord,
} from "./subagent-completion-mutation.types.js";
import { resolveSubagentCompletionResultText } from "./subagent-completion-result.js";

export class SubagentCompletionSourceChangedError extends SubagentRegistryMutationRejectedError {}
class SubagentRequesterWakeProgressChangedError extends SubagentCompletionSourceChangedError {}

type AdmissionReceipt =
  SessionDeliveryWorkerOperations["sessionDelivery.admitSubagentCompletion"]["output"];
type MutationReceipt = SubagentCompletionMutationResult & { writeId: string };

const CHILD_STATUS_CUSTOM_TYPE = "subagent-completion";
const CHILD_STATUS_NOTICE_CUSTOM_TYPE = "subagent-completion-notice";
const MAX_CHILD_STATUS_CHARS = 8_000;
const MAX_STATUS_CHARS = 32_000;
const NEXT_ACTION =
  "If you still need this work, resume it with sessions_send or start a new child with sessions_spawn.";

async function formatChildStatus(child: SubagentRunRecord, budget: number) {
  const pauseNotice = isSubagentPausedByYield(child)
    ? child.requesterSettleWake?.pauseNotice
    : undefined;
  const outcome = child.execution.outcome;
  const ended = subagentWorkerOutcomeStatus(child.endedReason, outcome);
  const killed = ended === "killed";
  const status = pauseNotice
    ? "waiting for instructions"
    : killed
      ? `killed${outcome?.error === SESSION_STALL_ERROR ? `: ${outcome.error}` : ""}`
      : ended === "interrupted"
        ? (outcome?.error ?? "Gateway tracking interrupted; worker outcome unknown")
        : ended === "ok"
          ? "completed"
          : ended === "timeout"
            ? `timed out${outcome?.error ? `: ${outcome.error}` : ""}`
            : ended === "error"
              ? outcome?.error === "Gateway stopped"
                ? "interrupted by Gateway restart"
                : `failed: ${outcome?.error || "unknown error"}`
              : "ended with unknown status";
  const label = child.label?.trim() || child.task?.trim() || "child task";
  const nextAction = pauseNotice
    ? "Reply to the child with sessions_send to continue its task."
    : killed || ended === "interrupted" || ended === "ok"
      ? ""
      : NEXT_ACTION;
  const actionChars = nextAction ? nextAction.length + 2 : 0;
  const header = truncateUtf16Safe(
    `Child "${truncateUtf16Safe(label, 200)}" (session ${child.childSessionKey}, run ${child.runId}): ${status}`,
    Math.max(0, Math.min(1_000, budget - actionChars)),
  );
  const resultBudget = Math.max(0, budget - header.length - actionChars - 2);
  const result = pauseNotice
    ? (pauseNotice.acknowledgment ?? "")
    : killed
      ? ""
      : ((await readSubagentRunAnnounceResult(child).then(
          (prepared) => prepared.text,
          () => resolveSubagentCompletionResultText(child),
        )) ?? "");
  const shownText = result.trim();
  const note =
    child.cleanup === "delete"
      ? "\n[Result truncated.]"
      : `\n[Result truncated. Ask the child for the rest with sessions_send to ${child.childSessionKey}.]`;
  const shownResult =
    shownText.length <= resultBudget
      ? shownText
      : resultBudget > note.length
        ? `${truncateUtf16Safe(shownText, resultBudget - note.length)}${note}`
        : "";
  return {
    content: [header, shownResult, nextAction].filter(Boolean).join("\n\n"),
    needsNotice: Boolean(pauseNotice || ended !== "ok" || shownText),
  };
}

function childStatusId(shown: readonly SubagentRunRecord[]) {
  const runIds = shown
    .map(
      (child) =>
        `${child.runId}:${child.delivery?.generation ?? 1}${isSubagentPausedByYield(child) ? ":pause" : ""}`,
    )
    .toSorted();
  return buildAnnounceIdempotencyKey(`subagent-status:${runIds.join(",")}`);
}

type ChildStatusTarget = SessionTranscriptWriteScope & { sessionId: string };

export function childStatusTarget(
  requester: SessionAccessScope,
  entry: Pick<InternalSessionEntry, "sessionId" | "lifecycleRevision">,
): ChildStatusTarget {
  return {
    ...requester,
    sessionId: entry.sessionId,
    expectedLifecycleRevision: entry.lifecycleRevision,
  };
}

async function prepareChildStatus(shown: readonly SubagentRunRecord[]) {
  const runId = childStatusId(shown);
  const budget = Math.min(
    MAX_CHILD_STATUS_CHARS,
    Math.floor((MAX_STATUS_CHARS - 2 * (shown.length - 1)) / shown.length),
  );
  const reports = await Promise.all(shown.map((child) => formatChildStatus(child, budget)));
  const content = reports.map((report) => report.content).join("\n\n");
  return {
    runId,
    content,
    noticeChildren: shown.filter((_, index) => reports[index]?.needsNotice),
  };
}

function matchesChildStatus(
  latest: { details?: unknown; content: unknown } | undefined,
  runId: string,
  content: string,
) {
  return isRecord(latest?.details) && latest.details.runId === runId && latest.content === content;
}

function hasUnreportedChildStatus(child: SubagentRunRecord): boolean {
  return (
    child.expectsCompletionMessage !== false &&
    child.execution.status === "terminal" &&
    (!isSubagentPausedByYield(child) || Boolean(child.requesterSettleWake?.pauseNotice)) &&
    !hasConsumedRequesterInput(child) &&
    child.delivery?.status !== "delivered"
  );
}

function canSettleChildStatus(expected: SubagentRunRecord): boolean {
  const current = subagentRuns.get(expected.runId);
  return Boolean(
    current &&
    isSameSubagentRunOwner(current, expected) &&
    current.delivery?.status !== "not_required" &&
    (!isSubagentDeliveryClosed(current) || current.delivery?.queueId !== undefined),
  );
}

// Use the same turn ownership as isSessionRunActive. Appends still require a fresh store read.
function hasRunningRequester(child: SubagentRunRecord, requesterSessionKey: string): boolean {
  const { completionRequesterSessionId, requesterAgentId, requesterStorePath } = child;
  if (
    !completionRequesterSessionId ||
    !requesterStorePath ||
    !requesterAgentId ||
    subagentRuns.get(child.runId) !== child
  ) {
    return false;
  }
  return findSessionControllerEntries(requesterSessionKey).some(
    ({ target, active }) =>
      target?.agentId === requesterAgentId &&
      target.sessionKey === requesterSessionKey &&
      active?.hasOwnedSessionId(completionRequesterSessionId) &&
      (!active.resetTriggered ||
        matchesSessionTranscriptRef(
          { sessionKey: active.key, sessionId: active.sessionId },
          requesterSessionKey,
          completionRequesterSessionId,
        )) &&
      !active.abortSignal.aborted &&
      (getReplyOperationSessionReader(active)?.database.path ??
        target.physicalStorePath ??
        target.storeScope) === requesterStorePath,
  );
}

const historyWrites = createKeyedPendingPromiseTracker<unknown>();

function trackHistoryWrite<T>(children: readonly SubagentRunRecord[], append: () => Promise<T>) {
  const write = runWithoutOwnedSessionTranscriptWrites(append);
  for (const child of children) {
    void historyWrites.track(child.runId, write);
  }
  return write;
}

async function appendChildStatusToRequester(
  batch: readonly SubagentRunRecord[],
  reason: string | undefined,
  assertCurrent: () => void,
): Promise<"requesterBusy" | undefined> {
  const shown = batch.filter(hasUnreportedChildStatus);
  const first = shown[0];
  if (!first) {
    return undefined;
  }
  const cfg = getRuntimeConfigSnapshot() ?? {};
  const requesterAgentId = resolveSubagentRequesterAgentId(cfg, first);
  const requesterSessionKey = resolveRequesterStorageKey(
    cfg,
    first.requesterSessionKey,
    requesterAgentId,
  );
  if (hasRunningRequester(first, requesterSessionKey)) {
    assertCurrent();
    return "requesterBusy";
  }
  const requester = {
    agentId: requesterAgentId,
    sessionKey: requesterSessionKey,
    storePath: first.requesterStorePath,
  };
  // Older rows may omit their store path. Select once before reading so the
  // read, transcript assertion and append use the same logical store scope.
  const scope = {
    ...requester,
    storePath: requester.storePath?.trim()
      ? requester.storePath
      : resolveOpenClawAgentSqlitePath(toDatabaseOptions(resolveSqliteScope(requester))),
  };
  const current = await readSessionEntryReadOnlyInWorker(scope);
  assertCurrent();
  if (!current?.sessionId) {
    return undefined;
  }
  // An active run keeps its history in memory. A row written now would appear
  // mid-history on its next run and change every later message position.
  if (isSessionRunActive(current.sessionId)) {
    return "requesterBusy";
  }
  const target = childStatusTarget(scope, current);
  const status = await prepareChildStatus(shown);
  const { runId, content } = status;
  const result = await trackHistoryWrite(shown, () =>
    withSessionTranscriptWriteAssertion(target, assertCurrent, () =>
      appendSessionTranscriptReport(target, {
        kind: "custom",
        customTypes: [CHILD_STATUS_CUSTOM_TYPE],
        customRunId: runId,
        selectReport: (latest) =>
          matchesChildStatus(latest, runId, content)
            ? undefined
            : {
                customType: CHILD_STATUS_CUSTOM_TYPE,
                display: false,
                content,
                details: { runId, childRunIds: shown.map((child) => child.runId) },
              },
      }),
    ),
  );
  if (!result.ok) {
    throw new Error(
      `Child status could not be appended to requester history: ${result.error.code}`,
    );
  }
  subagentRegistryLog.info("Subagent status appended to requester history", {
    requesterSessionKey: first.requesterSessionKey,
    runIds: shown.map((child) => child.runId),
    ...(reason ? { deliveryError: reason } : {}),
  });
  await appendChildStatusNotice(target, status, batch.length === 1, assertCurrent);
  return undefined;
}

async function appendChildStatusNotice(
  target: ChildStatusTarget,
  { runId, noticeChildren }: Awaited<ReturnType<typeof prepareChildStatus>>,
  singleChild: boolean,
  assertCurrent: () => void,
) {
  if (!noticeChildren.length || isSessionRunActive(target.sessionId)) {
    return;
  }
  const shownNotice = await trackHistoryWrite(noticeChildren, () =>
    withSessionTranscriptWriteAssertion(target, assertCurrent, () =>
      appendSessionTranscriptReport(target, {
        kind: "custom",
        customTypes: [CHILD_STATUS_NOTICE_CUSTOM_TYPE],
        customRunId: runId,
        selectReport: (latest) => {
          const unresolved = noticeChildren.flatMap((expected) => {
            const current = subagentRuns.get(expected.runId);
            return current &&
              isSameSubagentRunOwner(current, expected) &&
              (current.delivery?.generation ?? 1) === (expected.delivery?.generation ?? 1) &&
              hasUnreportedChildStatus(current) &&
              current.delivery?.disposition !== "delivered"
              ? [current]
              : [];
          });
          const child = unresolved[0];
          if (!child) {
            return undefined;
          }
          const waiting = unresolved.some(isSubagentPausedByYield);
          if (isRecord(latest?.details) && latest.details.runId === runId) {
            const legacyPause =
              typeof latest.details.waiting !== "boolean" &&
              typeof latest.content === "string" &&
              latest.content.endsWith("couldn't be delivered here. Send a message to continue.");
            if (waiting || !legacyPause) {
              return undefined;
            }
          }
          const wake = child.requesterSettleWake;
          const childSessionKey =
            singleChild &&
            (wake?.batchRunIds?.length ?? 1) === 1 &&
            child.cleanup === "keep" &&
            child.completionTarget !== "parent" &&
            (!wake?.privateInput || wake.privateInput.privateOnly === false) &&
            !isIncognitoSessionKey(child.childSessionKey)
              ? child.childSessionKey
              : undefined;
          return {
            customType: CHILD_STATUS_NOTICE_CUSTOM_TYPE,
            display: true,
            excludeFromContext: true,
            content: waiting ? "A task needs your input." : "Task update saved.",
            details: { runId, waiting, ...(childSessionKey ? { childSessionKey } : {}) },
          };
        },
      }),
    ),
  );
  if (!shownNotice.ok) {
    throw new Error(`Child status notice could not be appended: ${shownNotice.error.code}`);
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
  transferred?: true,
): MutationReceipt {
  const remaining = transferred ? new Set(runIds) : undefined;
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
    if (!acceptRun(acknowledged.subagent.runId)) {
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
  return {
    writeId,
    applied: value.applied,
    records,
    retiredRunIds: value.retiredRunIds,
  };
}

function assertLatestCompletionSource(
  current: SubagentRunRecord,
  retirement?: { now: number; endedAt: number },
): void {
  if (
    (retirement && retiredCancellationEndedAt(current, retirement.now) !== retirement.endedAt) ||
    [...getSubagentRunsForChildSession(current.childSessionKey, current.childAgentId)].some(
      (candidate) => compareSubagentRunGeneration(candidate, current) > 0,
    )
  ) {
    throw new SubagentCompletionSourceChangedError("Subagent completion source was replaced");
  }
}

function sameDeliveryGeneration(current: SubagentRunRecord, expected: SubagentRunRecord): boolean {
  return current.delivery?.generation === expected.delivery?.generation;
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
      assertLatestCompletionSource(current);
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
  assertCurrent?: () => void;
};

type CompletionMutationPublication = {
  applied: boolean | null;
  publication: "published" | "unchanged" | "requesterBusy";
};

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
): Promise<CompletionMutationPublication> {
  const runIds = entries.map((entry) => entry.runId);
  const context = options.context ?? captureOpenClawStateWorkerContext();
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
            parseMutationReceipt(value, input.writeId, runIds, transferred),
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
        let receiptRetentionFailure: { error: unknown } | undefined;
        try {
          options.onCommitted?.(receipt, planned.mutation);
        } catch (error) {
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
      if (!sameDeliveryGeneration(current, params.subagent)) {
        throw new SubagentCompletionSourceChangedError(
          "Subagent completion delivery generation changed",
        );
      }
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

function assertHistoryDeliveryGeneration(
  current: SubagentRunRecord,
  expected: SubagentRunRecord,
): void {
  if ((current.delivery?.generation ?? 1) !== (expected.delivery?.generation ?? 1)) {
    throw new SubagentCompletionSourceChangedError(
      "Subagent completion delivery generation changed",
    );
  }
}

const historySaves = createKeyedPendingPromiseTracker<unknown>();

export function listPendingSubagentHistorySaveRunIds(): string[] {
  return [...new Set([...historyWrites.keys(), ...historySaves.keys()])];
}

export async function waitForSubagentHistorySaves(
  runIds: Iterable<string>,
  onWriteWait?: (write: Promise<unknown>) => void,
): Promise<void> {
  const ids = [...runIds];
  const writes = ids.flatMap((runId) => historyWrites.pending(runId));
  if (writes.length > 0) {
    onWriteWait?.(Promise.allSettled(writes));
  }
  await Promise.allSettled([...writes, ...ids.flatMap((runId) => historySaves.pending(runId))]);
}

/** Returns "requesterBusy" while the requester runs; the child stays owed for a later retry. */
export function settleSubagentCompletionInHistory(
  params: { subagent: SubagentRunRecord } & CompletionMutationOptions,
): Promise<boolean | "requesterBusy"> {
  return historySaves.track(params.subagent.runId, settleCompletionInHistory(params));
}

async function settleCompletionInHistory(
  params: { subagent: SubagentRunRecord } & CompletionMutationOptions,
): Promise<boolean | "requesterBusy"> {
  const context = params.context ?? captureOpenClawStateWorkerContext();
  const retired = new SubagentCompletionSourceChangedError("Subagent history reply was retired");
  const assertCurrent = () => {
    assertSubagentRegistryWriteSourceCurrent(context);
    assertSubagentRegistryWriteOutcomeKnown([params.subagent.runId], context.admission);
    params.assertCurrent?.();
    const current = currentCompletionOwner(subagentRuns, params.subagent);
    const resolveGateway = getGatewayContextResolver(params.subagent);
    if (resolveGateway && !resolveGateway()) {
      throw new SubagentCompletionSourceChangedError("Subagent completion Gateway owner is closed");
    }
    assertHistoryDeliveryGeneration(current, params.subagent);
    if (!canSettleChildStatus(params.subagent)) {
      throw retired;
    }
  };
  if (!canSettleChildStatus(params.subagent)) {
    return false;
  }
  // The history entry must commit before the row can retire its result.
  try {
    const appended = await appendChildStatusToRequester(
      [params.subagent],
      getDeliveryLastError(params.subagent),
      assertCurrent,
    );
    if (appended === "requesterBusy") {
      return "requesterBusy";
    }
    return await settleSavedChildStatus({ ...params, context, assertCurrent });
  } catch (error) {
    if (
      !hasSqliteWorkerOutcomeUnknown(error) &&
      collectNestedErrorCandidates(error).includes(retired)
    ) {
      return false;
    }
    throw error;
  }
}

export async function restoreSavedChildStatuses(
  target: ChildStatusTarget,
  pending: readonly SubagentRunRecord[],
  assertCurrent: () => void,
) {
  const owed = pending.filter(
    (child) =>
      child.execution.status === "terminal" &&
      child.expectsCompletionMessage === true &&
      (child.delivery?.status === "pending" || child.delivery?.status === "in_progress") &&
      !hasConsumedRequesterInput(child) &&
      !isSubagentPausedByYield(child) &&
      canSettleChildStatus(child),
  );
  if (!owed.length) {
    return;
  }
  const report = await readLatestSessionTranscriptReport(target, [CHILD_STATUS_CUSTOM_TYPE]);
  if (!report.ok) {
    throw new Error(`Could not read saved child status: ${report.error.code}`);
  }
  const latest = report.value;
  const details = latest?.details;
  if (!isRecord(details) || !Array.isArray(details.childRunIds)) {
    return;
  }
  const saved = details.childRunIds.map((id: unknown) =>
    typeof id === "string" ? subagentRuns.get(id) : undefined,
  );
  if (
    !saved.every((child) => child !== undefined) ||
    !saved.every(
      (child) =>
        child.requesterSessionKey === target.sessionKey &&
        child.requesterAgentId === target.agentId &&
        (!child.requesterStorePath || child.requesterStorePath === target.storePath),
    )
  ) {
    return;
  }
  const matched = owed.filter((child) => saved.includes(child));
  if (!matched.length) {
    return;
  }
  const status = await prepareChildStatus(saved);
  if (!matchesChildStatus(latest, status.runId, status.content)) {
    return;
  }
  const retired = new SubagentCompletionSourceChangedError("Saved child status was retired");
  const assertHistoryCurrent = () => {
    assertCurrent();
    if (!matched.every(canSettleChildStatus)) {
      throw retired;
    }
  };
  if (!matched.every(canSettleChildStatus)) {
    return;
  }
  const visibleStatus =
    matched.length === saved.length ? status : await prepareChildStatus(matched);
  try {
    await appendChildStatusNotice(target, visibleStatus, saved.length === 1, assertHistoryCurrent);
    for (const subagent of matched) {
      await settleSavedChildStatus({ subagent, assertCurrent: assertHistoryCurrent });
    }
  } catch (error) {
    if (
      !hasSqliteWorkerOutcomeUnknown(error) &&
      collectNestedErrorCandidates(error).includes(retired)
    ) {
      return;
    }
    throw error;
  }
}

async function settleSavedChildStatus(
  params: { subagent: SubagentRunRecord } & CompletionMutationOptions,
): Promise<boolean> {
  const result = await mutateCompletion(
    [params.subagent],
    (rows) => {
      const current = currentCompletionOwner(rows, params.subagent);
      assertHistoryDeliveryGeneration(current, params.subagent);
      return { kind: "settleInHistory", subagent: current, now: Date.now() };
    },
    {
      ...params,
      onPublished(applied) {
        if (applied === true) {
          retireSubagentCompletionControllerInput(params.subagent);
        }
      },
    },
  );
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
      assertLatestCompletionSource(current, { now, endedAt });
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
    const current =
      operation === "transition" && !committed
        ? currentCompletionOwner(rows, expected)
        : rows.get(expected.runId);
    const settlesPauseNotice =
      operation === "settle" &&
      isSubagentPausedByYield(current) &&
      isSubagentPausedByYield(expected) &&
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
      (!sameDeliveryGeneration(current, expected) ||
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

export async function mutateRequesterCompletionBatch(
  params: RequesterCompletionMutationOptions & {
    entries: readonly SubagentRunRecord[];
    assertCurrent: () => void;
    operation: RequesterWakeMutation | { kind: "settle"; outcome: SubagentAnnounceDeliveryResult };
  },
): Promise<CompletionMutationPublication> {
  if (
    params.operation.kind === "settle" &&
    !params.operation.outcome.delivered &&
    !params.committed
  ) {
    const assertReportCurrent = () => {
      params.assertCurrent();
      currentRequesterEntries(subagentRuns, params.entries, "settle");
    };
    assertReportCurrent();
    // Delete cleanup may retire the last result row. Its history entry must commit first.
    const appended = await appendChildStatusToRequester(
      params.entries.map((entry) => subagentRuns.get(entry.runId) ?? entry),
      params.operation.outcome.error,
      assertReportCurrent,
    );
    if (appended === "requesterBusy") {
      return { applied: false, publication: "requesterBusy" };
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
