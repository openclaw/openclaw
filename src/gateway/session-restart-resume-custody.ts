import { isDeepStrictEqual } from "node:util";
import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  childStatusTarget,
  mutateRequesterCompletionBatch,
  restoreSavedChildStatuses,
} from "../agents/subagents/completion/subagent-completion-admission.store.js";
import { settleRequesterBatchMemberDelivery } from "../agents/subagents/completion/subagent-completion-mutation.kernel.js";
import { subagentLateExecCompletionRunId } from "../agents/subagents/registry/subagent-controller-inputs.js";
import {
  disarmDiscardedRun,
  hasConsumedRequesterInput,
} from "../agents/subagents/registry/subagent-delivery-state.js";
import { matchesCorrectionRequester } from "../agents/subagents/registry/subagent-late-exec-completion.js";
import {
  getCurrentSubagentRunOwner,
  getSubagentRunsForRequesterSession,
  subagentRuns,
} from "../agents/subagents/registry/subagent-registry-memory.js";
import { mutateSubagentRuns } from "../agents/subagents/registry/subagent-registry-persistence.js";
import { hasRequesterWakeForRun } from "../agents/subagents/registry/subagent-registry-read.js";
import {
  drainingRequesterCleanup,
  resumeSubagentRun,
} from "../agents/subagents/registry/subagent-registry.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import {
  createRequesterSettleWakeRunIdResolver,
  createRequesterSettleWakeMatcher,
  owesRequesterCompletion,
} from "../agents/subagents/registry/subagent-requester-settle-identity.js";
import {
  copySubagentRunRuntimeOwner,
  getSubagentRunRuntimeKey,
  isSameSubagentRunOwner,
} from "../agents/subagents/registry/subagent-run-generation.js";
import {
  isRequesterSettleMemberReady,
  isYieldedSubagentRun,
} from "../agents/subagents/registry/subagent-run-liveness.js";
import { appendSessionTranscriptReport } from "../config/sessions/session-accessor.js";
import {
  hasCommittedRequesterSettleInput,
  readSessionSubmittedInput,
} from "../config/sessions/session-pending-input-source.js";
import type { PendingInputScope } from "../config/sessions/session-pending-input-store.js";
import { parseSessionPendingInputMessage } from "../config/sessions/session-pending-input-value.js";
import type { SessionPendingInputRow } from "../config/sessions/session-pending-input.types.js";
import { isRestartResumeEntryOutOfScope } from "../config/sessions/session-restart-resume-scope.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../config/sessions/transcript-lease.js";
import { matchesSessionTranscriptRef } from "../config/sessions/transcript-store-identity.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import {
  bindGatewayContextResolver,
  withPluginRuntimeGatewayContextResolver,
} from "../plugins/runtime/gateway-request-scope.js";
import {
  GatewayDrainingError,
  isGatewayRestartDraining,
} from "../process/gateway-work-admission.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { chatRef } from "../sessions/chat-ref.js";
import { UserProfileNotFoundError } from "../state/user-profiles-schema.js";
import { GatewayOperatorAccessDeniedError } from "./operator-access-policy.js";
import { OperatorRefusalError, operatorRefusalText } from "./operator-refusal.js";
import {
  restoreGatewayQueuedOperatorRecovery,
  type RestoredGatewayOperatorAuthority,
} from "./operator-run-recovery.js";
import { WRITE_SCOPE } from "./operator-scopes.js";
import type { GatewayRequestContext } from "./server-methods/types.js";
import {
  captureOperatorToolGatewayContinuationContext,
  withOperatorToolGatewayAuthority,
} from "./server-plugin-in-process-dispatch.js";
import type {
  PreparedRestartStore,
  RestartResumeParams,
} from "./session-restart-resume-discovery.js";

const RESTART_COMPLETION_REFUSED_NOTICE = operatorRefusalText(
  "requester-access-ended",
  "deliver a background task's result",
);
const REFUSED_NOTICE_SOURCE = "restart-completion-refused";
const REFUSED_NOTICE_MAX_AGE_MS = 7 * 24 * 60 * 60_000;

function isDefiniteRecoveryRefusal(error: unknown): boolean {
  if (!(error instanceof OperatorRefusalError)) {
    return false;
  }
  if (error.refusal === "requester-source-unavailable") {
    return true;
  }
  const cause = error.cause;
  return (
    cause instanceof UserProfileNotFoundError ||
    (cause instanceof GatewayOperatorAccessDeniedError &&
      (cause.accessCause === "grant-revoked" || cause.accessCause === "access-record-inactive"))
  );
}

export async function hasInterruptedCommittedRequesterSettleInput(
  scope: PendingInputScope,
  entry: Pick<InternalSessionEntry, "lifecycleRunId" | "lastRunId" | "status" | "endedAt">,
): Promise<boolean> {
  if (entry.status === undefined && Number.isFinite(entry.endedAt)) {
    return false;
  }
  const runId = entry.lifecycleRunId ?? entry.lastRunId;
  if (!runId?.startsWith("announce:requester-settle:")) {
    return false;
  }
  if (entry.status === "done" && !entry.lifecycleRunId) {
    return hasCommittedRequesterSettleInput(scope, `${runId}:user`);
  }
  const input = await readSessionSubmittedInput(scope, `${runId}:user`, { includeSource: true });
  return (
    input?.source === "transcript" && input.message.provenance?.sourceTool === "subagent_settle"
  );
}

export async function prepareRestartCompletionCustody(
  { context, signal, log }: RestartResumeParams,
  { target, entries }: Pick<PreparedRestartStore, "target" | "entries">,
): Promise<{
  assertCurrent: () => void;
  ownsInput: (row: SessionPendingInputRow, agentId: string, yieldedRunId?: string) => boolean;
  resume: () => Promise<void>;
}> {
  const assertCurrent = () => {
    signal.throwIfAborted();
    if (isGatewayRestartDraining()) {
      throw new GatewayDrainingError();
    }
  };
  assertCurrent();
  const entriesByKey = new Map(entries.map((summary) => [summary.sessionKey, summary]));
  const recovered: SubagentRunRecord[] = [];
  let settledWithoutNotice = 0;
  for (const { sessionKey, entry } of entries) {
    if (isRestartResumeEntryOutOfScope(entry)) {
      continue;
    }
    try {
      const outcome = await recoverRequesterCompletionCustody({
        context,
        ...target,
        sessionKey,
        entry,
        agentId: parseAgentSessionKey(sessionKey)?.agentId ?? target.agentId,
        assertCurrent,
        log,
      });
      recovered.push(...outcome.recovered);
      settledWithoutNotice += outcome.settledWithoutNotice;
    } catch (error) {
      signal.throwIfAborted();
      log.warn(`Restart completion recovery failed for ${sessionKey}: ${String(error)}`);
    }
  }
  if (settledWithoutNotice > 0) {
    log.warn(
      `Restart completion recovery settled ${settledWithoutNotice} refused results older than 7 days without a chat notice; their results remain in the subagent run records.`,
    );
  }
  const recoveredByRuntimeKey = new Map<object, SubagentRunRecord[]>();
  for (const owner of recovered) {
    const key = getSubagentRunRuntimeKey(owner);
    const owners = recoveredByRuntimeKey.get(key);
    if (owners) {
      owners.push(owner);
    } else {
      recoveredByRuntimeKey.set(key, [owner]);
    }
  }
  let recoveredWakes:
    | {
        revision: number;
        sessionKey: string;
        agentId: string;
        runsById: ReadonlyMap<string, SubagentRunRecord>;
        findByRunId: (runId: string) => Iterable<SubagentRunRecord>;
      }
    | undefined;
  const readRecoveredWakes = (sessionKey: string, agentId: string) => {
    const revision = subagentRuns.mutationRevision;
    if (
      recoveredWakes?.revision === revision &&
      recoveredWakes.sessionKey === sessionKey &&
      recoveredWakes.agentId === agentId
    ) {
      return recoveredWakes;
    }
    const runs = getSubagentRunsForRequesterSession(sessionKey);
    const runsById = new Map(runs.map((run) => [run.runId, run]));
    const resolveRunId = createRequesterSettleWakeRunIdResolver({
      requesterSessionKey: sessionKey,
      requesterAgentId: agentId,
      runsById,
    });
    const candidates = runs.filter(
      (entry) =>
        entry.requesterSettleWake?.batchRunIds?.length &&
        recoveredByRuntimeKey.has(getSubagentRunRuntimeKey(entry)),
    );
    const byRunId = new Map<string, SubagentRunRecord[]>();
    let resolved = 0;
    const findByRunId = function* (runId: string) {
      for (let index = 0; ; index++) {
        let wake = byRunId.get(runId)?.[index];
        while (!wake && resolved < candidates.length) {
          const entry = candidates[resolved++]!;
          const entryRunId = resolveRunId(entry);
          if (entryRunId !== undefined) {
            const wakes = byRunId.get(entryRunId) ?? [];
            wakes.push(entry);
            byRunId.set(entryRunId, wakes);
          }
          wake = byRunId.get(runId)?.[index];
        }
        if (!wake) {
          return;
        }
        yield wake;
      }
    };
    recoveredWakes = { revision, sessionKey, agentId, runsById, findByRunId };
    return recoveredWakes;
  };
  return {
    assertCurrent,
    ownsInput: (row, agentId, yieldedRunId) => {
      assertCurrent();
      const message = parseSessionPendingInputMessage(row.message_json);
      if (
        message.provenance?.kind !== "inter_session" ||
        message.provenance.sourceTool !== "subagent_settle" ||
        row.idempotency_key !== `${row.run_id}:user`
      ) {
        return false;
      }
      const runs = getSubagentRunsForRequesterSession(row.session_key);
      const parent = entriesByKey.get(row.session_key);
      const sourceSessionKey = message.provenance.sourceSessionKey;
      if (
        parent &&
        matchesSessionTranscriptRef(
          { sessionKey: parent.sessionKey, sessionId: parent.entry.sessionId },
          row.session_key,
          row.session_id,
        ) &&
        (!yieldedRunId || matchesPersistedClientRunId(yieldedRunId, row.run_id))
      ) {
        for (const entry of runs) {
          if (
            entry.lateExecCompletion?.pendingMessage !== undefined &&
            !entry.lateExecCompletion.settled &&
            subagentLateExecCompletionRunId(entry) === row.run_id &&
            entry.requesterAgentId === agentId &&
            entry.requesterOperatorSource !== undefined &&
            entry.childSessionKey === sourceSessionKey &&
            matchesCorrectionRequester(entry, parent.entry, target.storePath)
          ) {
            return true;
          }
        }
      }
      const { runsById, findByRunId } = readRecoveredWakes(row.session_key, agentId);
      for (const entry of findByRunId(row.run_id)) {
        const wake = entry.requesterSettleWake;
        if (
          !wake?.batchRunIds?.length ||
          (yieldedRunId !== undefined &&
            (wake.requesterYieldBatch !== true || !hasRequesterWakeForRun(entry, yieldedRunId))) ||
          subagentRuns.isCompletionAuthorityRetired(entry)
        ) {
          continue;
        }
        const owners = recoveredByRuntimeKey.get(getSubagentRunRuntimeKey(entry));
        if (!owners?.some((owner) => isSameSubagentRunOwner(entry, owner))) {
          continue;
        }
        if (
          wake.batchRunIds.some(
            (runId) => runsById.get(runId)?.childSessionKey === sourceSessionKey,
          )
        ) {
          return true;
        }
      }
      return false;
    },
    resume: async () => {
      signal.throwIfAborted();
      if (!isGatewayRestartDraining()) {
        await Promise.all(
          recovered.map(async (owner) => {
            const pending = drainingRequesterCleanup(owner);
            if (pending) {
              await racePromiseWithAbortSignal(pending, signal);
              assertCurrent();
            }
            if (isSameSubagentRunOwner(subagentRuns.get(owner.runId), owner)) {
              resumeSubagentRun(owner.runId);
            }
          }),
        );
      }
    },
  };
}

async function recoverRequesterCompletionCustody(params: {
  context: GatewayRequestContext;
  agentId: string;
  sessionKey: string;
  storePath: string;
  env?: NodeJS.ProcessEnv;
  entry: InternalSessionEntry;
  assertCurrent: () => void;
  log: RestartResumeParams["log"];
}): Promise<{ recovered: SubagentRunRecord[]; settledWithoutNotice: number }> {
  const { context, entry, agentId, sessionKey, storePath, assertCurrent, log } = params;
  if (entry.archivedAt !== undefined) {
    return { recovered: [], settledWithoutNotice: 0 };
  }
  const needsRecovery = (child: SubagentRunRecord) =>
    child.requesterAgentId === agentId &&
    subagentRuns.isCompletionAuthorityRetired(child) &&
    ((isYieldedSubagentRun(child) && owesRequesterCompletion(child)) ||
      child.requesterSettleWake !== undefined ||
      child.delivery?.status === "pending" ||
      child.delivery?.status === "in_progress" ||
      child.delivery?.status === "failed");
  const pending = [...getSubagentRunsForRequesterSession(sessionKey)].filter(needsRecovery);
  if (!pending.length) {
    return { recovered: [], settledWithoutNotice: 0 };
  }
  const recovered: SubagentRunRecord[] = [];
  const refused: SubagentRunRecord[] = [];
  const sourceUnavailable: SubagentRunRecord[] = [];
  const batches = new Map<
    string,
    { first: SubagentRunRecord; admitted: RestoredGatewayOperatorAuthority }
  >();
  let target: TranscriptLease | undefined;
  try {
    target = await acquireTranscriptLease(
      chatRef({ agentId, sessionKey, storePath }),
      { sessionId: entry.sessionId, lifecycleRevision: entry.lifecycleRevision },
      { env: params.env },
    );
    const requester = target;
    const assertRequesterCurrent = () => {
      assertCurrent();
      requester.assertCurrent();
    };
    await restoreSavedChildStatuses(
      childStatusTarget({ agentId, sessionKey, storePath, env: params.env }, entry),
      pending,
      assertRequesterCurrent,
    );
    const runsById = new Map(pending.map((child) => [child.runId, child]));
    const matchesWake = createRequesterSettleWakeMatcher({
      requesterSessionKey: sessionKey,
      requesterAgentId: agentId,
      runsById,
    });
    const recoverConsumption = async (child: SubagentRunRecord) => {
      if (hasConsumedRequesterInput(child)) {
        return true;
      }
      const wake = child.requesterSettleWake;
      const runId = child.delivery?.requesterDelivery?.runId ?? wake?.privateInput?.runId;
      if (!runId || !wake?.batchRunIds?.length || !matchesWake(child, runId)) {
        return false;
      }
      const batch: SubagentRunRecord[] = [];
      for (const id of wake.batchRunIds) {
        const member = runsById.get(id);
        const receipt =
          member?.delivery?.requesterDelivery?.runId ??
          member?.requesterSettleWake?.privateInput?.runId;
        if (
          !member ||
          !isRequesterSettleMemberReady(member) ||
          !receipt ||
          !matchesPersistedClientRunId(receipt, runId)
        ) {
          return false;
        }
        batch.push(member);
      }
      const input = await readSessionSubmittedInput(
        { agentId, sessionKey, sessionId: entry.sessionId, storePath, env: params.env },
        `${runId}:user`,
        { includeSource: true },
      );
      const source = input?.message.provenance;
      if (
        input?.source !== "transcript" ||
        source?.kind !== "inter_session" ||
        source.sourceTool !== "subagent_settle" ||
        !batch.some((member) => member.childSessionKey === source.sourceSessionKey)
      ) {
        return false;
      }
      const result = await mutateRequesterCompletionBatch({
        entries: batch,
        operation: { kind: "requesterDelivery", fact: { state: "consumed", runId } },
        assertCurrent: assertRequesterCurrent,
      });
      return result.applied === true;
    };
    for (const observed of pending) {
      const child = getCurrentSubagentRunOwner(subagentRuns, observed);
      if (!child || (child.delivery?.status === "delivered" && !child.requesterSettleWake)) {
        continue;
      }
      let individual: RestoredGatewayOperatorAuthority | undefined;
      try {
        const wake = child.requesterSettleWake;
        const input = wake?.privateInput;
        const batchId =
          input &&
          input.privateOnly !== false &&
          child.completionTarget === "parent" &&
          !child.requiresCompletionAuthority &&
          (wake.batchRunIds?.length ?? 0) > 1 &&
          isRequesterSettleMemberReady(child) &&
          matchesCorrectionRequester(child, entry, storePath) &&
          matchesWake(child, input.runId)
            ? input.runId
            : undefined;
        const batch = batchId ? batches.get(batchId) : undefined;
        let authority: RestoredGatewayOperatorAuthority;
        if (
          batch &&
          batch.first.requesterStorePath === child.requesterStorePath &&
          isDeepStrictEqual(batch.first.requesterOperatorSource, child.requesterOperatorSource) &&
          isDeepStrictEqual(batch.first.requesterSettleWake?.privateInput, input) &&
          isDeepStrictEqual(batch.first.requesterSettleWake?.batchRunIds, wake?.batchRunIds)
        ) {
          authority = batch.admitted;
        } else {
          authority = await restoreGatewayQueuedOperatorRecovery({
            agentId,
            source: child.requesterOperatorSource ?? { kind: "unavailable", reason: "no-source" },
            context,
            assertCurrent,
          });
          if (batchId && !batch) {
            batches.set(batchId, { first: child, admitted: authority });
          } else {
            individual = authority;
          }
        }
        await withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
          withOperatorToolGatewayAuthority(
            {
              operatorRunAuthority: authority.authority,
              operatorRoleActor: { kind: "system" },
              scopes: authority.authority.scopes ?? [WRITE_SCOPE],
              assertCurrent,
            },
            async () => {
              const custody = await captureOperatorToolGatewayContinuationContext({
                agentId,
                sessionKey,
              });
              if (!custody) {
                throw new Error("Restart completion has no current Gateway authority");
              }
              try {
                assertRequesterCurrent();
                // Draining cleanup can publish a new row while admission is pending.
                // Bind both halves of the handoff to the same resident owner.
                const current = getCurrentSubagentRunOwner(subagentRuns, child);
                if (
                  !current ||
                  !needsRecovery(current) ||
                  !isDeepStrictEqual(current.requesterOperatorSource, child.requesterOperatorSource)
                ) {
                  custody.release();
                  return;
                }
                bindGatewayContextResolver(current, context.resolveGatewayContext);
                subagentRuns.bindCompletionAuthority(current, custody);
                recovered.push(copySubagentRunRuntimeOwner(current, { ...current }));
              } catch (error) {
                custody.release();
                throw error;
              }
            },
          ),
        );
      } catch (error) {
        assertRequesterCurrent();
        const refusedRecovery = isDefiniteRecoveryRefusal(error);
        if (
          refusedRecovery &&
          child.requesterSettleWake &&
          isRequesterSettleMemberReady(child) &&
          (await recoverConsumption(child))
        ) {
          await mutateRequesterCompletionBatch({
            entries: [child],
            operation: { kind: "settle", outcome: { delivered: true, path: "direct" } },
            assertCurrent: assertRequesterCurrent,
          });
          continue;
        }
        log.warn(
          `Restart completion recovery failed for ${child.runId} in ${sessionKey}: ${String(error)}`,
        );
        if (refusedRecovery) {
          (error instanceof OperatorRefusalError && error.refusal === "requester-source-unavailable"
            ? sourceUnavailable
            : refused
          ).push(child);
        }
      } finally {
        individual?.release();
      }
    }
  } finally {
    for (const batch of batches.values()) {
      batch.admitted.release();
    }
    target?.release();
  }
  let settledWithoutNotice = 0;
  for (const group of [
    { rows: refused, notice: RESTART_COMPLETION_REFUSED_NOTICE },
    {
      rows: sourceUnavailable,
      notice: operatorRefusalText(
        "requester-source-unavailable",
        "deliver a background task's result",
      ),
    },
  ]) {
    if (!group.rows.length) {
      continue;
    }
    try {
      settledWithoutNotice += await settleRefusedRestartCompletions({
        chat: { agentId, sessionKey, storePath, sessionId: entry.sessionId },
        refused: group.rows,
        notice: group.notice,
        assertCurrent,
      });
    } catch (error) {
      assertCurrent();
      log.warn(`Restart completion refusal settlement failed in ${sessionKey}: ${String(error)}`);
    }
  }
  return { recovered, settledWithoutNotice };
}

function latestRecordedTime(child: SubagentRunRecord): number {
  const times = [
    child.completion?.capturedAt,
    child.completion?.fallbackCapturedAt,
    child.execution.endedAt,
    child.delivery?.payload?.endedAt,
    child.delivery?.createdAt,
    child.delivery?.enqueuedAt,
    child.delivery?.lastAttemptAt,
    child.delivery?.suspendedAt,
  ].filter((time): time is number => typeof time === "number" && Number.isFinite(time));
  return times.length ? Math.max(...times) : child.createdAt;
}

async function settleRefusedRestartCompletions(params: {
  chat: { agentId: string; sessionKey: string; storePath: string; sessionId: string };
  refused: readonly SubagentRunRecord[];
  notice: string;
  assertCurrent: () => void;
}): Promise<number> {
  const { chat, refused, notice, assertCurrent } = params;
  const now = Date.now();
  const isConsumed = (child: SubagentRunRecord) =>
    hasConsumedRequesterInput(child) && isRequesterSettleMemberReady(child);
  const settle = (children: readonly SubagentRunRecord[]) =>
    mutateSubagentRuns(
      children.map((child) => child.runId),
      (rows) => {
        const postimages = new Map<string, SubagentRunRecord>();
        for (const child of children) {
          const current = rows.get(child.runId);
          if (!current || !isSameSubagentRunOwner(current, child)) {
            continue;
          }
          const next: SubagentRunRecord = { ...current, suppressCompletionDelivery: true };
          if (current.delivery && isConsumed(current)) {
            next.delivery = { ...current.delivery, queueId: undefined };
            settleRequesterBatchMemberDelivery(next, now);
          } else {
            next.delivery = {
              ...current.delivery,
              status: "discarded",
              discardedAt: now,
              queueId: undefined,
              nextAttemptAt: undefined,
              lastError: notice,
            };
          }
          disarmDiscardedRun(next);
          postimages.set(next.runId, next);
        }
        return { value: undefined, postimages };
      },
      { assertCurrent },
    );
  const consumed = refused.filter(isConsumed);
  if (consumed.length) {
    await settle(consumed);
  }
  const undelivered = refused.filter((child) => !isConsumed(child));
  const recent = undelivered.filter(
    (child) => now - latestRecordedTime(child) <= REFUSED_NOTICE_MAX_AGE_MS,
  );
  if (recent.length) {
    const resultsKey = sha256Hex(
      recent
        .map((child) => child.runId)
        .toSorted()
        .join("\n"),
    );
    const result = await runWithoutOwnedSessionTranscriptWrites(() =>
      appendSessionTranscriptReport(chat, {
        kind: "custom",
        customTypes: ["openclaw.system-note"],
        selectReport: (latest) => {
          return isRecord(latest?.details) &&
            latest.details.source === REFUSED_NOTICE_SOURCE &&
            latest.details.resultsKey === resultsKey
            ? undefined
            : {
                customType: "openclaw.system-note",
                content: notice,
                display: true,
                details: { source: REFUSED_NOTICE_SOURCE, resultsKey },
              };
        },
      }),
    );
    if (!result.ok) {
      throw new Error(
        `Restart completion refusal notice could not be appended: ${result.error.code}`,
      );
    }
  }
  if (undelivered.length) {
    await settle(undelivered);
  }
  return undelivered.length - recent.length;
}
