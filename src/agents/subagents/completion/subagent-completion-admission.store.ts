import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import {
  appendSessionTranscriptReport,
  readLatestSessionTranscriptReport,
} from "../../../config/sessions/session-accessor.js";
import { readSessionEntryReadOnlyInWorker } from "../../../config/sessions/session-entry-read-runtime.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../../../config/sessions/transcript-write-context-store.js";
import type { DeliveryQueueStoredStatus } from "../../../infra/delivery-queue-sqlite.kernel.js";
import type { QueuedSessionDelivery } from "../../../infra/session-delivery-queue.records.js";
import type { SessionDeliveryWorkerOperations } from "../../../infra/session-delivery-queue.worker.js";
import { isStateDatabaseAdmissionClosedError } from "../../../infra/sqlite-error-diagnostics.js";
import { isSessionRunActive } from "../../../sessions/session-controller.queries.js";
import { waitForAgentDatabasePreparation } from "../../../state/agent-database-preparation-context.js";
import { captureOpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.js";
import type { OpenClawStateWorkerContext } from "../../../state/openclaw-state-worker-context.types.js";
import { buildAnnounceIdempotencyKey } from "../../announce-idempotency.js";
import { classifyFailoverReasonCore } from "../../failover/classify-core.js";
import type { FailoverReason } from "../../failover/signal.js";
import type { SubagentAnnounceDeliveryResult } from "../announce/subagent-announce-dispatch.js";
import { readSubagentRunAnnounceResult } from "../announce/subagent-announce-output.js";
import { retireSubagentCompletionControllerInput } from "../registry/subagent-controller-inputs.js";
import {
  ensureDeliveryState,
  getDeliveryLastError,
  hasConsumedRequesterInput,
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
// Chat-only line for an idle requester; the model reads the status entry, not this line.
const CHILD_STATUS_NOTICE_CUSTOM_TYPE = "subagent-completion-notice";
const MAX_CHILD_STATUS_CHARS = 8_000;
const MAX_STATUS_CHARS = 32_000;
const PLAIN_DELIVERY_FAILURES: Partial<Record<FailoverReason, string>> = {
  rate_limit: "the AI service reached its usage limit",
  billing: "the AI service reported a billing problem",
  overloaded: "the AI service is busy",
  auth: "OpenClaw couldn't sign in to the AI service",
  auth_permanent: "OpenClaw couldn't sign in to the AI service",
};
const NEXT_ACTION =
  "If you still need this work, resume it with sessions_send or start a new child with sessions_spawn.";

/** `budget` is this child's share of the whole entry, so a large cohort stays bounded. */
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
      ? "killed"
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
  // Every rendered part, its "\n\n" joins and the truncation note count against `budget`.
  const actionChars = nextAction ? nextAction.length + 2 : 0;
  const header = truncateUtf16Safe(
    `Child "${truncateUtf16Safe(label, 200)}" (session ${child.childSessionKey}, run ${child.runId}): ${status}`,
    Math.max(0, Math.min(1_000, budget - actionChars)),
  );
  const resultBudget = Math.max(0, budget - header.length - actionChars - 2);
  // A retired or replaced row keeps its frozen captured result.
  const result = pauseNotice
    ? (pauseNotice.acknowledgment ?? "")
    : killed
      ? ""
      : ((await readSubagentRunAnnounceResult(child).then(
          (prepared) => prepared.text,
          () => resolveSubagentCompletionResultText(child),
        )) ?? "");
  const shownText = result.trim();
  // sessions_history caps each text block, so a kept child itself is the reader for the rest;
  // delete cleanup removes the child session, leaving no reader to name.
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
    noticeLabel:
      pauseNotice || ended !== "ok" || shownText ? `"${truncateUtf16Safe(label, 80)}"` : undefined,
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

async function childStatusTarget(first: SubagentRunRecord) {
  const requester = {
    agentId: first.requesterAgentId,
    sessionKey: first.requesterSessionKey,
    storePath: first.requesterStorePath,
  };
  // Address the current chat, including a compaction successor; a deleted chat gets nothing.
  // A Stopped parent still gets the entry: Stop ends that turn, not the finished children's results.
  const current = await readSessionEntryReadOnlyInWorker(requester);
  if (!current?.sessionId) {
    return undefined;
  }
  return {
    ...requester,
    sessionId: current.sessionId,
    expectedLifecycleRevision: current.lifecycleRevision,
  };
}

/**
 * Appends the children's end state to the requester transcript as model-visible history.
 * This is the delivery; a wake turn is best-effort. Consumed input is already in history.
 */
async function appendChildStatusToRequester(
  batch: readonly SubagentRunRecord[],
  reason: string | undefined,
): Promise<void> {
  const shown = batch.filter(
    (child) =>
      child.expectsCompletionMessage !== false &&
      child.execution.status === "terminal" &&
      (!isSubagentPausedByYield(child) || Boolean(child.requesterSettleWake?.pauseNotice)) &&
      !hasConsumedRequesterInput(child) &&
      child.delivery?.status !== "delivered",
  );
  const first = shown[0];
  if (!first) {
    return;
  }
  const target = await childStatusTarget(first);
  if (!target) {
    return;
  }
  // The report owner dedupes against the latest status entry only. If the registry write after
  // this append fails and another child appends first, the retry repeats this entry. Accepted:
  // a rare repeated history line, never a lost result.
  const runId = childStatusId(shown);
  // The status entry and its notice line dedupe on the same id, so they share one check.
  const alreadyReported = (latest: { details?: unknown } | undefined) =>
    isRecord(latest?.details) && latest.details.runId === runId;
  // Children are joined by "\n\n"; reserve those separators before sharing the budget.
  const budget = Math.min(
    MAX_CHILD_STATUS_CHARS,
    Math.floor((MAX_STATUS_CHARS - 2 * (shown.length - 1)) / shown.length),
  );
  const reports = await Promise.all(shown.map((child) => formatChildStatus(child, budget)));
  const content = reports.map((report) => report.content).join("\n\n");
  const result = await runWithoutOwnedSessionTranscriptWrites(() =>
    appendSessionTranscriptReport(target, {
      kind: "custom",
      customTypes: [CHILD_STATUS_CUSTOM_TYPE],
      selectReport: (latest) =>
        alreadyReported(latest)
          ? undefined
          : {
              customType: CHILD_STATUS_CUSTOM_TYPE,
              display: false,
              content,
              details: { runId, childRunIds: shown.map((child) => child.runId) },
            },
    }),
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
  // A running requester turn reads the entry on its next model call. An idle requester has
  // nothing left to wake it, so the person gets one short line; the result stays in the entry.
  // The physical session id scopes this to this parent; raw keys like "global" are shared.
  if (isSessionRunActive(target.sessionId)) {
    return;
  }
  const noticeLabels = reports.flatMap(({ noticeLabel }) => (noticeLabel ? [noticeLabel] : []));
  if (noticeLabels.length === 0) {
    return;
  }
  const labels = noticeLabels.join(", ");
  const one = noticeLabels.length === 1;
  const waiting = shown.some(isSubagentPausedByYield);
  const failoverReason = reason ? classifyFailoverReasonCore(reason) : null;
  const plainReason = failoverReason ? PLAIN_DELIVERY_FAILURES[failoverReason] : undefined;
  const notice = waiting
    ? `${one ? "Task" : "Tasks"} ${labels} ${one ? "needs" : "need"} your input. ${one ? "Its message" : "Their messages"} couldn't be delivered here. Send a message to continue.`
    : `Couldn't deliver ${one ? `the automatic follow-up from ${labels}` : `automatic follow-ups from ${noticeLabels.length} helpers`}${plainReason ? ` because ${plainReason}` : ""}. ${one ? "Its status is" : "Their statuses are"} saved for the next turn.`;
  const shownNotice = await runWithoutOwnedSessionTranscriptWrites(() =>
    appendSessionTranscriptReport(target, {
      kind: "custom",
      customTypes: [CHILD_STATUS_NOTICE_CUSTOM_TYPE],
      selectReport: (latest) =>
        alreadyReported(latest)
          ? undefined
          : {
              customType: CHILD_STATUS_NOTICE_CUSTOM_TYPE,
              display: true,
              excludeFromContext: true,
              content: notice,
              details: { runId },
            },
    }),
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
): MutationReceipt {
  if (
    !isRecord(value) ||
    value.writeId !== writeId ||
    (typeof value.applied !== "boolean" && value.applied !== null) ||
    !Array.isArray(value.records) ||
    !Array.isArray(value.retiredRunIds) ||
    !value.retiredRunIds.every((id): id is string => typeof id === "string" && runIds.includes(id))
  ) {
    throw new Error("Subagent completion mutation acknowledgment does not identify its write");
  }
  const records = value.records.map((record) => {
    const acknowledged = parseAcknowledgedRecord(record);
    if (!runIds.includes(acknowledged.subagent.runId)) {
      throw new Error("Subagent completion acknowledged another native owner");
    }
    return acknowledged;
  });
  return {
    writeId,
    applied: value.applied,
    records,
    retiredRunIds: value.retiredRunIds,
  };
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
  assertCurrent?: () => void;
};

type CompletionMutationPublication = {
  applied: boolean | null;
  publication: "published" | "unchanged";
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
          kind: "completion",
          writeId: input.writeId,
          assertCurrent: authority.assertCurrent,
          execute: (scope) =>
            scope.execute({ type: "sessionDelivery.mutateSubagentCompletion", input }),
          decodeCommitted: (value) => parseMutationReceipt(value, input.writeId, runIds),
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

/** A delivery that never reached the requester's turn settles by appending its status. */
export async function settleSubagentCompletionInHistory(
  params: { subagent: SubagentRunRecord } & CompletionMutationOptions,
): Promise<boolean> {
  // The history entry must commit before the row can retire its result.
  await appendChildStatusToRequester([params.subagent], getDeliveryLastError(params.subagent));
  return settleSavedChildStatus(params);
}

export async function restoreSavedChildStatuses(
  runs: ReadonlyMap<string, SubagentRunRecord>,
  options: CompletionMutationOptions,
) {
  const groups = new Map<string, SubagentRunRecord[]>();
  for (const child of runs.values()) {
    if (
      child.execution.status !== "terminal" ||
      child.expectsCompletionMessage !== true ||
      (child.delivery?.status !== "pending" && child.delivery?.status !== "in_progress") ||
      hasConsumedRequesterInput(child) ||
      isSubagentPausedByYield(child)
    ) {
      continue;
    }
    const key = JSON.stringify([
      child.requesterAgentId,
      child.requesterStorePath,
      child.requesterSessionKey,
    ]);
    const group = groups.get(key) ?? [];
    group.push(child);
    groups.set(key, group);
  }
  for (const children of groups.values()) {
    options.assertCurrent?.();
    const first = children[0]!;
    let details: unknown;
    try {
      if (first.requesterAgentId) {
        await waitForAgentDatabasePreparation(first.requesterAgentId);
      }
      const target = await childStatusTarget(first);
      if (!target) {
        continue;
      }
      const report = await readLatestSessionTranscriptReport(target, [CHILD_STATUS_CUSTOM_TYPE]);
      details = report.ok ? report.value?.details : undefined;
    } catch (error) {
      options.assertCurrent?.();
      if (isStateDatabaseAdmissionClosedError(error)) {
        throw error;
      }
      subagentRegistryLog.warn("Could not read saved child status during restart", {
        requesterSessionKey: first.requesterSessionKey,
        error,
      });
      continue;
    }
    if (!isRecord(details) || !Array.isArray(details.childRunIds)) {
      continue;
    }
    const saved = details.childRunIds.map((id: unknown) =>
      typeof id === "string" ? runs.get(id) : undefined,
    );
    if (!saved.every((child) => child !== undefined) || childStatusId(saved) !== details.runId) {
      continue;
    }
    for (const subagent of children) {
      if (saved.includes(subagent)) {
        await settleSavedChildStatus({ ...options, subagent });
      }
    }
  }
}

async function settleSavedChildStatus(
  params: { subagent: SubagentRunRecord } & CompletionMutationOptions,
): Promise<boolean> {
  const result = await mutateCompletion(
    [params.subagent],
    (rows) => {
      const current = currentCompletionOwner(rows, params.subagent);
      if ((current.delivery?.generation ?? 1) !== (params.subagent.delivery?.generation ?? 1)) {
        throw new SubagentCompletionSourceChangedError(
          "Subagent completion delivery generation changed",
        );
      }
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
): Promise<CompletionMutationPublication> {
  if (
    params.operation.kind === "settle" &&
    !params.operation.outcome.delivered &&
    !params.committed
  ) {
    params.assertCurrent();
    // Delete cleanup may retire the last result row. Its history entry must commit first.
    await appendChildStatusToRequester(
      params.entries.map((entry) => subagentRuns.get(entry.runId) ?? entry),
      params.operation.outcome.error,
    );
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
