import { sha256Hex } from "@openclaw/normalization-core/node-crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { AdmittedRunOperatorAuthority } from "../agents/admitted-run-context.js";
import { prepareSubagentContinuationAccounting } from "../agents/subagent-announce.continuation.accounting.js";
import { loadSessionEntryByKey } from "../agents/subagents/announce/subagent-announce-delivery.runtime.js";
import { readSubagentRunAnnounceResult } from "../agents/subagents/announce/subagent-announce-output.js";
import {
  childStatusTarget,
  mutateRequesterCompletionBatch,
  restoreSavedChildStatuses,
} from "../agents/subagents/completion/subagent-completion-admission.store.js";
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
import { resumeSubagentRun } from "../agents/subagents/registry/subagent-registry.js";
import type { SubagentRunRecord } from "../agents/subagents/registry/subagent-registry.types.js";
import {
  createRequesterSettleWakeRunIdResolver,
  isRequesterSettleWakeForRun,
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
import { quarantineBracketElection } from "../auto-reply/continuation/bracket-election-quarantine.js";
import { isHeldContinuationQuarantine } from "../auto-reply/continuation/custody/custody-record-codec.js";
import { listContinuationRecords } from "../auto-reply/continuation/custody/custody-store.js";
import {
  UNNAMED_ROOT_REQUESTER_CHAIN_ID,
  matchesContinuationRequesterSession,
} from "../auto-reply/continuation/delegate-fold-payment.js";
import { continuationBracketDelegateRecordId } from "../auto-reply/continuation/delegate-store.js";
import { stripContinuationSignal } from "../auto-reply/continuation/signal.js";
import { getRuntimeConfig, getRuntimeConfigSnapshot } from "../config/config.js";
import { appendSessionTranscriptReport } from "../config/sessions/session-accessor.js";
import {
  hasCommittedRequesterSettleInput,
  readSessionSubmittedInput,
} from "../config/sessions/session-pending-input-source.js";
import type { PendingInputScope } from "../config/sessions/session-pending-input-store.js";
import { parseSessionPendingInputMessage } from "../config/sessions/session-pending-input-value.js";
import type { SessionPendingInputRow } from "../config/sessions/session-pending-input.types.js";
import { isRestartResumeEntryOutOfScope } from "../config/sessions/session-restart-resume-scope.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import { matchesPersistedClientRunId } from "../config/sessions/terminal-status.js";
import {
  acquireTranscriptLease,
  type TranscriptLease,
} from "../config/sessions/transcript-lease.js";
import { matchesSessionTranscriptRef } from "../config/sessions/transcript-store-identity.js";
import { runWithoutOwnedSessionTranscriptWrites } from "../config/sessions/transcript-write-context-store.js";
import type { InternalSessionEntry } from "../config/sessions/types.js";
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
import { openOpenClawStateDatabase } from "../state/openclaw-state-db.js";
import { UserProfileNotFoundError } from "../state/user-profiles-schema.js";
import { GatewayOperatorAccessDeniedError } from "./operator-access-policy.js";
import { OperatorRefusalError, operatorRefusalText } from "./operator-refusal.js";
import { restoreGatewayQueuedOperatorRecovery } from "./operator-run-recovery.js";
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
  resume: () => void;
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
  let settledStaleWithoutNotice = 0;
  let settledIdentityUnprovenWithoutNotice = 0;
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
      settledStaleWithoutNotice += outcome.settledStaleWithoutNotice;
      settledIdentityUnprovenWithoutNotice += outcome.settledIdentityUnprovenWithoutNotice;
    } catch (error) {
      signal.throwIfAborted();
      log.warn(`Restart completion recovery failed for ${sessionKey}: ${String(error)}`);
    }
  }
  if (settledStaleWithoutNotice > 0) {
    log.warn(
      `Restart completion recovery settled ${settledStaleWithoutNotice} refused results older than 7 days without a chat notice; their results remain in the subagent run records.`,
    );
  }
  if (settledIdentityUnprovenWithoutNotice > 0) {
    log.warn(
      `Restart completion recovery settled ${settledIdentityUnprovenWithoutNotice} refused results without a chat notice because the original requester incarnation could not be proven; their results remain in the subagent run records.`,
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
    resume: () => {
      signal.throwIfAborted();
      if (!isGatewayRestartDraining()) {
        for (const owner of recovered) {
          if (isSameSubagentRunOwner(subagentRuns.get(owner.runId), owner)) {
            resumeSubagentRun(owner.runId);
          }
        }
      }
    },
  };
}

export function selectPendingRequesterCompletionRuns(
  sessionKey: string,
  agentId: string,
  continuationEnabled = false,
): SubagentRunRecord[] {
  return [...getSubagentRunsForRequesterSession(sessionKey)].filter(
    (child) =>
      child.requesterAgentId === agentId &&
      subagentRuns.isCompletionAuthorityRetired(child) &&
      !(child.delivery?.status === "discarded" && child.requesterSettleWake === undefined) &&
      ((isYieldedSubagentRun(child) && owesRequesterCompletion(child)) ||
        child.continuationElectionPending === true ||
        (typeof child.execution.endedAt === "number" &&
          child.cleanupCompletedAt === undefined &&
          (continuationEnabled ||
            child.continuationBracketPresence === "present" ||
            child.continuationCustodyArmed !== false)) ||
        child.requesterSettleWake !== undefined ||
        child.delivery?.status === "pending" ||
        child.delivery?.status === "in_progress" ||
        child.delivery?.status === "failed"),
  );
}

const CONTINUATION_CUSTODY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PERSISTED_LATE_BRACKET_SCAN_LIMIT = 50;
const PERSISTED_LATE_BRACKET_FOLLOWUP_LIMIT = 20;
const scannedPersistedLateBracketRequesters = new Set<string>();
const persistedLateBracketScanCursors = new Map<string, string>();
const scheduledPersistedLateBracketFollowUps = new Set<string>();

function compareCodepoint(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function schedulePersistedLateBracketFollowUpScan(
  sessionKey: string,
  agentId: string,
  remainingPasses = PERSISTED_LATE_BRACKET_FOLLOWUP_LIMIT,
): void {
  const requesterBootKey = `${agentId}\0${sessionKey}`;
  if (remainingPasses <= 0 || scheduledPersistedLateBracketFollowUps.has(requesterBootKey)) {
    return;
  }
  scheduledPersistedLateBracketFollowUps.add(requesterBootKey);
  const timer = setTimeout(() => {
    scheduledPersistedLateBracketFollowUps.delete(requesterBootKey);
    void scanCompletedRunsForPersistedLateBracketsDetailed(sessionKey, agentId)
      .then((result) => {
        if (!result.hadUnavailable && !result.hitCap) {
          scannedPersistedLateBracketRequesters.add(requesterBootKey);
        } else if (result.hitCap) {
          schedulePersistedLateBracketFollowUpScan(sessionKey, agentId, remainingPasses - 1);
        }
      })
      .catch(() => {
        // Best-effort follow-up scan; next restart or recovery will retry.
      });
  }, 50);
  timer.unref?.();
}

function readDurableSubagentBracketResolvedAt(runId: string): number | undefined {
  try {
    const row: unknown = openOpenClawStateDatabase()
      .db.prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
      .get(runId);
    if (!isRecord(row) || typeof row.payload_json !== "string") {
      return undefined;
    }
    const parsed: unknown = JSON.parse(row.payload_json);
    if (!isRecord(parsed)) {
      return undefined;
    }
    if (typeof parsed.continuationBracketResolvedAt === "number") {
      return parsed.continuationBracketResolvedAt;
    }
    if (
      isRecord(parsed.parentCompletion) &&
      typeof parsed.parentCompletion.continuationBracketResolvedAt === "number"
    ) {
      return parsed.parentCompletion.continuationBracketResolvedAt;
    }
  } catch {
    // State DB unavailable or subagent_runs missing.
  }
  return undefined;
}

async function scanCompletedRunsForPersistedLateBracketsDetailed(
  sessionKey: string,
  agentId: string,
  now = Date.now(),
  maxRuns = PERSISTED_LATE_BRACKET_SCAN_LIMIT,
): Promise<{ reopened: SubagentRunRecord[]; hadUnavailable: boolean; hitCap: boolean }> {
  const reopened: SubagentRunRecord[] = [];
  let hadUnavailable = false;
  let hitCap = false;
  let inspected = 0;
  const cursorKey = `${agentId}\0${sessionKey}`;
  const eligible = [...getSubagentRunsForRequesterSession(sessionKey)]
    .filter(
      (child) =>
        child.requesterAgentId === agentId &&
        subagentRuns.isCompletionAuthorityRetired(child) &&
        typeof child.execution.endedAt === "number" &&
        child.cleanupCompletedAt !== undefined &&
        child.execution.outcome?.status === "ok" &&
        child.continuationBracketResolvedAt === undefined,
    )
    .toSorted(
      (a, b) =>
        (a.continuationLateBracketScanAt ?? 0) - (b.continuationLateBracketScanAt ?? 0) ||
        compareCodepoint(a.runId, b.runId),
    );
  const lastCursorRunId = persistedLateBracketScanCursors.get(cursorKey);
  const hasNeverScanned = eligible.some(
    (child) => child.continuationLateBracketScanAt === undefined,
  );
  const startIndex =
    !hasNeverScanned && lastCursorRunId !== undefined
      ? eligible.findIndex((child) => compareCodepoint(child.runId, lastCursorRunId) > 0)
      : 0;
  const ordered =
    startIndex > 0 ? [...eligible.slice(startIndex), ...eligible.slice(0, startIndex)] : eligible;
  let lastInspectedRunId: string | undefined;
  for (const cachedChild of ordered) {
    if (inspected >= maxRuns) {
      hitCap = true;
      break;
    }
    inspected += 1;
    lastInspectedRunId = cachedChild.runId;
    // Read the durable row from SQLite so a warm-registry cache never misses a
    // prune-time continuationBracketResolvedAt backfill committed directly in state.db.
    const durableResolvedAt = readDurableSubagentBracketResolvedAt(cachedChild.runId);
    if (durableResolvedAt !== undefined) {
      subagentRuns.set(cachedChild.runId, {
        ...cachedChild,
        continuationBracketResolvedAt: durableResolvedAt,
      });
      continue;
    }
    const child = cachedChild;
    if (
      child.cleanupCompletedAt === undefined ||
      child.continuationBracketResolvedAt !== undefined
    ) {
      continue;
    }
    const bracketRecordId = continuationBracketDelegateRecordId(child.childSessionKey, child.runId);
    const existingRecords = await listContinuationRecords({
      ownerSessionKey: child.childSessionKey,
    });
    const existingBracket = existingRecords.find((record) => record.recordId === bracketRecordId);
    if (existingBracket) {
      // A durable HOLD or an active (queued/running) custody record is NEVER resolution evidence.
      if (isHeldContinuationQuarantine(existingBracket)) {
        const stamped = await mutateSubagentRuns([child.runId], (rows) => {
          const current = rows.get(child.runId);
          if (!current) {
            return { value: undefined };
          }
          const next: SubagentRunRecord = {
            ...current,
            continuationLateBracketScanAt: now,
          };
          return { value: next, postimages: new Map([[next.runId, next]]) };
        });
        if (stamped) {
          subagentRuns.set(stamped.runId, stamped);
        }
        continue;
      }
      const isTerminalResolved =
        (existingBracket.status === "succeeded" ||
          existingBracket.status === "failed" ||
          existingBracket.status === "cancelled") &&
        typeof existingBracket.endedAt === "number" &&
        existingBracket.endedAt < Number.MAX_SAFE_INTEGER;
      if (!isTerminalResolved) {
        continue;
      }
      // Backfill prune-surviving tombstone ONLY from retained authoritative terminal resolution evidence.
      const resolvedAt = existingBracket.endedAt;
      const backfilled = await mutateSubagentRuns([child.runId], (rows) => {
        const current = rows.get(child.runId);
        if (!current || current.continuationBracketResolvedAt !== undefined) {
          return { value: undefined };
        }
        const next: SubagentRunRecord = {
          ...current,
          continuationBracketResolvedAt: resolvedAt,
        };
        return { value: next, postimages: new Map([[next.runId, next]]) };
      });
      if (backfilled) {
        subagentRuns.set(backfilled.runId, backfilled);
      }
      continue;
    }
    const isPastRetention = child.cleanupCompletedAt < now - CONTINUATION_CUSTODY_RETENTION_MS;
    let sourceUnavailable = false;
    let detectedSignal:
      | { kind: "delegate"; task: string; delayMs?: number; mode?: "post-compaction" }
      | undefined;
    try {
      const raw = await readSubagentRunAnnounceResult(child, () => child);
      // Mirror-only display evidence has no raw continuationParts and must NEVER stamp resolved.
      if (raw.authoritativeSourceUnavailable || !raw.continuationParts?.length) {
        sourceUnavailable = true;
      } else {
        const match = raw.continuationParts
          .map((part) => stripContinuationSignal(part).signal)
          .find((signal) => signal?.kind === "delegate");
        if (match?.kind === "delegate") {
          detectedSignal = match;
        }
      }
    } catch {
      sourceUnavailable = true;
    }
    if (sourceUnavailable) {
      hadUnavailable = true;
      if (isPastRetention) {
        // Past custody retention with an unreadable or mirror-only transcript: do NOT clear
        // cleanupCompletedAt, do NOT stamp resolved, and do NOT set ordinary pending.
        // Persist the durable scan timestamp so fresh-process restarts advance past this row.
        const stamped = await mutateSubagentRuns([child.runId], (rows) => {
          const current = rows.get(child.runId);
          if (!current) {
            return { value: undefined };
          }
          const next: SubagentRunRecord = {
            ...current,
            continuationLateBracketScanAt: now,
          };
          return { value: next, postimages: new Map([[next.runId, next]]) };
        });
        if (stamped) {
          subagentRuns.set(stamped.runId, stamped);
        }
        continue;
      }
    } else if (!detectedSignal) {
      // Authoritative raw transcript is readable with genuine raw parts and proven bracket-free:
      // tombstone so future cold restarts do not rescan this settled run.
      const resolvedAt = child.cleanupCompletedAt;
      const backfilled = await mutateSubagentRuns([child.runId], (rows) => {
        const current = rows.get(child.runId);
        if (!current || current.continuationBracketResolvedAt !== undefined) {
          return { value: undefined };
        }
        const next: SubagentRunRecord = {
          ...current,
          continuationBracketResolvedAt: resolvedAt,
        };
        return { value: next, postimages: new Map([[next.runId, next]]) };
      });
      if (backfilled) {
        subagentRuns.set(backfilled.runId, backfilled);
      }
      continue;
    }
    // Legacy ambiguous history: cleanupCompletedAt predates the 7-day custody retention window
    // and no tombstone or custody row remains, so prior resolution is unknowable. Never re-elect
    // and never invent a resolution — preserve custody in a durable HOLD via quarantineBracketElection.
    if (detectedSignal && isPastRetention) {
      const requesterAgentId = child.requesterAgentId ?? agentId;
      await quarantineBracketElection({
        ownerSessionKey: child.childSessionKey,
        bracket: {
          task: detectedSignal.task,
          ...(detectedSignal.delayMs !== undefined ? { delayMs: detectedSignal.delayMs } : {}),
          ...(detectedSignal.mode !== undefined ? { mode: detectedSignal.mode } : {}),
          originRunId: child.runId,
        },
        ambiguous: [],
        requester: {
          sessionKey: child.requesterSessionKey,
          agentId: requesterAgentId,
        },
        failureReason:
          `Run ${child.runId} completed cleanup before the 7-day custody retention window ` +
          "without a resolution tombstone or retained custody record: prior resolution is unknowable.",
      });
      continue;
    }
    const updated = await mutateSubagentRuns([child.runId], (rows) => {
      const current = rows.get(child.runId);
      if (!current) {
        return { value: undefined };
      }
      const next: SubagentRunRecord = {
        ...current,
        completion: {
          required: current.expectsCompletionMessage === true,
          ...current.completion,
          terminalReply: current.completion?.terminalReply ?? { disposition: "empty" },
        },
        continuationElectionPending: true,
        cleanupHandled: false,
        cleanupCompletedAt: undefined,
      };
      return { value: next, postimages: new Map([[next.runId, next]]) };
    });
    if (updated) {
      subagentRuns.set(updated.runId, updated);
      reopened.push(updated);
    }
  }
  if (hitCap && lastInspectedRunId !== undefined) {
    persistedLateBracketScanCursors.set(cursorKey, lastInspectedRunId);
  } else {
    persistedLateBracketScanCursors.delete(cursorKey);
  }
  return { reopened, hadUnavailable, hitCap };
}

export async function scanCompletedRunsForPersistedLateBrackets(
  sessionKey: string,
  agentId: string,
  now = Date.now(),
  maxRuns = PERSISTED_LATE_BRACKET_SCAN_LIMIT,
): Promise<SubagentRunRecord[]> {
  return (
    await scanCompletedRunsForPersistedLateBracketsDetailed(sessionKey, agentId, now, maxRuns)
  ).reopened;
}

async function recoverRequesterCompletionCustody(params: {
  context: GatewayRequestContext;
  agentId: string;
  sessionKey: string;
  storePath: string;
  env?: NodeJS.ProcessEnv;
  entry: Pick<
    InternalSessionEntry,
    "sessionId" | "lifecycleRevision" | "continuationChainId" | "archivedAt"
  >;
  assertCurrent: () => void;
  log: RestartResumeParams["log"];
}): Promise<{
  recovered: SubagentRunRecord[];
  settledStaleWithoutNotice: number;
  settledIdentityUnprovenWithoutNotice: number;
}> {
  const { context, entry, agentId, sessionKey, storePath, assertCurrent, log } = params;
  if (entry.archivedAt !== undefined) {
    return {
      recovered: [],
      settledStaleWithoutNotice: 0,
      settledIdentityUnprovenWithoutNotice: 0,
    };
  }
  const continuationEnabled =
    getRuntimeConfigSnapshot()?.agents?.defaults?.continuation?.enabled === true;
  const requesterBootKey = `${agentId}\0${sessionKey}`;
  if (!scannedPersistedLateBracketRequesters.has(requesterBootKey)) {
    const scanResult = await scanCompletedRunsForPersistedLateBracketsDetailed(sessionKey, agentId);
    if (!scanResult.hadUnavailable && !scanResult.hitCap) {
      scannedPersistedLateBracketRequesters.add(requesterBootKey);
    } else if (scanResult.hitCap) {
      schedulePersistedLateBracketFollowUpScan(sessionKey, agentId);
    }
  }
  const pending = selectPendingRequesterCompletionRuns(sessionKey, agentId, continuationEnabled);
  if (!pending.length) {
    return {
      recovered: [],
      settledStaleWithoutNotice: 0,
      settledIdentityUnprovenWithoutNotice: 0,
    };
  }
  const recovered: SubagentRunRecord[] = [];
  const refused: SubagentRunRecord[] = [];
  const sourceUnavailable: SubagentRunRecord[] = [];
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
    const recoverConsumption = async (child: SubagentRunRecord) => {
      if (hasConsumedRequesterInput(child)) {
        return true;
      }
      const wake = child.requesterSettleWake;
      const runId = child.delivery?.requesterDelivery?.runId ?? wake?.privateInput?.runId;
      if (
        !runId ||
        !wake?.batchRunIds?.length ||
        !isRequesterSettleWakeForRun({
          entry: child,
          requesterSessionKey: sessionKey,
          requesterAgentId: agentId,
          runId,
          runsById,
        })
      ) {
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
      if (
        !child ||
        ((child.delivery?.status === "delivered" || child.delivery?.status === "discarded") &&
          !child.requesterSettleWake)
      ) {
        continue;
      }
      let authority: { authority: AdmittedRunOperatorAuthority; release: () => void } | undefined;
      try {
        authority = await restoreGatewayQueuedOperatorRecovery({
          agentId,
          source: child.requesterOperatorSource ?? { kind: "unavailable", reason: "no-source" },
          context,
          assertCurrent,
        });
        await withPluginRuntimeGatewayContextResolver(context.resolveGatewayContext, () =>
          withOperatorToolGatewayAuthority(
            {
              operatorRunAuthority: authority?.authority,
              operatorRoleActor: { kind: "system" },
              scopes: authority?.authority.scopes ?? [WRITE_SCOPE],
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
                assertCurrent();
                requester.assertCurrent();
                bindGatewayContextResolver(child, context.resolveGatewayContext);
                subagentRuns.bindCompletionAuthority(child, custody);
              } catch (error) {
                custody.release();
                throw error;
              }
            },
          ),
        );
        recovered.push(copySubagentRunRuntimeOwner(child, { ...child }));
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
        authority?.release();
      }
    }
    let settledStaleWithoutNotice = 0;
    let settledIdentityUnprovenWithoutNotice = 0;
    const assertLeaseCurrent = () => {
      assertCurrent();
      requester.assertCurrent();
    };
    const expectedRequesterTarget = {
      sessionId: entry.sessionId,
      ...(entry.continuationChainId ? { chainId: entry.continuationChainId } : {}),
      ...(entry.lifecycleRevision ? { lifecycleRevision: entry.lifecycleRevision } : {}),
    };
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
        const settled = await settleRefusedRestartCompletions({
          chat: { agentId, sessionKey, storePath, sessionId: entry.sessionId },
          expectedRequesterTarget,
          refused: group.rows,
          notice: group.notice,
          cfg: getRuntimeConfig(),
          assertCurrent: assertLeaseCurrent,
          log,
        });
        settledStaleWithoutNotice += settled.staleWithoutNotice;
        settledIdentityUnprovenWithoutNotice += settled.identityUnprovenWithoutNotice;
      } catch (error) {
        // Recovered siblings keep their custody; the refused rows stay pending for the next restart.
        assertCurrent();
        log.warn(`Restart completion refusal settlement failed in ${sessionKey}: ${String(error)}`);
      }
    }
    return { recovered, settledStaleWithoutNotice, settledIdentityUnprovenWithoutNotice };
  } finally {
    target?.release();
  }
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

// Missing historical chain/unnamed-root evidence is never treated as a proved original (for charge OR notice).
function matchesOriginalRequesterSession(
  child: SubagentRunRecord,
  entry: { sessionId: string; lifecycleRevision?: string },
): boolean {
  return (
    child.completionRequesterSessionId !== undefined &&
    Boolean(child.completionRequesterContinuationChainId) &&
    matchesContinuationRequesterSession(entry, {
      sessionId: child.completionRequesterSessionId,
      lifecycleRevision: child.completionRequesterLifecycleRevision,
    })
  );
}

function matchesOriginalRequesterIncarnation(
  child: SubagentRunRecord,
  entry: { sessionId: string; lifecycleRevision?: string; chainId?: string },
): boolean {
  if (!matchesOriginalRequesterSession(child, entry)) {
    return false;
  }
  const recordedRequesterChainId = child.completionRequesterContinuationChainId;
  if (recordedRequesterChainId === UNNAMED_ROOT_REQUESTER_CHAIN_ID) {
    return entry.chainId === undefined;
  }
  return entry.chainId === recordedRequesterChainId;
}

async function settleRefusedRestartCompletions(params: {
  chat: { agentId: string; sessionKey: string; storePath: string; sessionId: string };
  expectedRequesterTarget: { sessionId: string; chainId?: string; lifecycleRevision?: string };
  refused: readonly SubagentRunRecord[];
  notice: string;
  cfg: ReturnType<typeof getRuntimeConfig>;
  assertCurrent: () => void;
  log: RestartResumeParams["log"];
}): Promise<{ staleWithoutNotice: number; identityUnprovenWithoutNotice: number }> {
  const { chat, expectedRequesterTarget, refused, notice, cfg, assertCurrent, log } = params;
  // Decouple continuation fold accounting from delivery refusal per member:
  // one failing fold stays pending alone without blocking debt-free siblings.
  const settleable: SubagentRunRecord[] = [];
  for (const child of refused) {
    assertCurrent();
    const isOriginalOccupant = matchesOriginalRequesterIncarnation(child, expectedRequesterTarget);
    // Preserve every recorded requester evidence field on unproven holds (even when sessionId is absent).
    const childExpectedRequesterTarget = isOriginalOccupant
      ? expectedRequesterTarget
      : child.completionRequesterSessionId ||
          child.completionRequesterContinuationChainId ||
          child.completionRequesterLifecycleRevision
        ? {
            ...(child.completionRequesterSessionId
              ? { sessionId: child.completionRequesterSessionId }
              : {}),
            ...(child.completionRequesterContinuationChainId
              ? { chainId: child.completionRequesterContinuationChainId }
              : {}),
            ...(child.completionRequesterLifecycleRevision
              ? { lifecycleRevision: child.completionRequesterLifecycleRevision }
              : {}),
          }
        : undefined;
    try {
      const recordedUsage = child.completion?.usage ?? child.collectorCompletion?.usage;
      await prepareSubagentContinuationAccounting({
        enabled: true,
        childSessionKey: child.childSessionKey,
        childRunId: child.runId,
        ...(child.childSessionIdentity ? { childSessionIdentity: child.childSessionIdentity } : {}),
        ...(child.completion?.usageAbsentAtTerminal
          ? { childUsageAbsentAtTerminal: true }
          : recordedUsage
            ? { childUsageTokens: recordedUsage.inputTokens + recordedUsage.outputTokens }
            : {}),
        requesterSessionKey: child.requesterSessionKey,
        ...(child.requesterAgentId ? { requesterAgentId: child.requesterAgentId } : {}),
        ...(childExpectedRequesterTarget
          ? { expectedRequesterTarget: childExpectedRequesterTarget }
          : {}),
        ...(!isOriginalOccupant ? { requesterIdentityUnproven: true } : {}),
        task: child.task,
        queueCutoff: {},
        cfg,
        loadEntry: (key) =>
          loadSessionEntryByKey(
            key,
            key === child.childSessionKey ? child.childAgentId : child.requesterAgentId,
          ),
        invalidateSessionEntry: () => {},
      });
      settleable.push(child);
    } catch (error) {
      assertCurrent();
      log.warn(
        `Restart completion continuation accounting failed for ${child.runId} in ${chat.sessionKey}; keeping run pending: ${String(error)}`,
      );
    }
  }
  if (!settleable.length) {
    return { staleWithoutNotice: 0, identityUnprovenWithoutNotice: 0 };
  }
  const now = Date.now();
  const identityProven = settleable.filter((child) =>
    matchesOriginalRequesterSession(child, expectedRequesterTarget),
  );
  const identityUnprovenWithoutNotice = settleable.length - identityProven.length;
  const recent = identityProven.filter(
    (child) => now - latestRecordedTime(child) <= REFUSED_NOTICE_MAX_AGE_MS,
  );
  const staleWithoutNotice = identityProven.length - recent.length;
  if (recent.length) {
    const notifiedRunIdDigests = new Set<string>();
    const notifiedResultsKeys = new Set<string>();
    try {
      const existingEvents = await loadSessionTranscriptEvents(chat);
      for (const event of existingEvents) {
        if (
          isRecord(event) &&
          event.type === "custom_message" &&
          event.customType === "openclaw.system-note" &&
          isRecord(event.details) &&
          event.details.source === REFUSED_NOTICE_SOURCE
        ) {
          if (typeof event.details.resultsKey === "string") {
            notifiedResultsKeys.add(event.details.resultsKey);
          }
          if (Array.isArray(event.details.runIdDigests)) {
            for (const digest of event.details.runIdDigests) {
              if (typeof digest === "string") {
                notifiedRunIdDigests.add(digest);
              }
            }
          }
        }
      }
    } catch {
      // Fall through to the atomic transcript report guard if the transcript does not exist yet.
    }
    const allResultsKey = sha256Hex(
      recent
        .map((child) => child.runId)
        .toSorted()
        .join("\n"),
    );
    const unnotified = notifiedResultsKeys.has(allResultsKey)
      ? []
      : recent.filter((child) => !notifiedRunIdDigests.has(sha256Hex(child.runId)));
    if (unnotified.length) {
      const sortedRunIds = unnotified.map((child) => child.runId).toSorted();
      const resultsKey = sha256Hex(sortedRunIds.join("\n"));
      const runIdDigests = sortedRunIds.map((id) => sha256Hex(id));
      if (!notifiedResultsKeys.has(resultsKey)) {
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
                    details: {
                      source: REFUSED_NOTICE_SOURCE,
                      resultsKey,
                      runIdDigests,
                    },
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
    }
  }
  await mutateSubagentRuns(
    settleable.map((child) => child.runId),
    (rows) => {
      const postimages = new Map<string, SubagentRunRecord>();
      for (const child of settleable) {
        const current = rows.get(child.runId);
        if (!current || !isSameSubagentRunOwner(current, child)) {
          continue;
        }
        const next: SubagentRunRecord = {
          ...current,
          suppressCompletionDelivery: true,
          continuationBracketResolvedAt: current.continuationBracketResolvedAt ?? now,
          continuationElectionPending: undefined,
          delivery: {
            ...current.delivery,
            status: "discarded",
            discardedAt: now,
            queueId: undefined,
            nextAttemptAt: undefined,
            lastError: notice,
          },
        };
        disarmDiscardedRun(next);
        postimages.set(next.runId, next);
      }
      return { value: undefined, postimages };
    },
    { assertCurrent },
  );
  return { staleWithoutNotice, identityUnprovenWithoutNotice };
}
