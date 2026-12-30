import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { getSubagentRunByRunId } from "../../agents/subagents/registry/subagent-registry.js";
import { prepareSessionDeliveryEnqueue } from "../../infra/session-delivery-queue-storage.js";
import { resolveSystemEventQueueKey } from "../../infra/system-event-ownership.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { surfaceDurableContinuationNotice } from "./continuation-notice-surface.js";
import { isHeldContinuationQuarantine } from "./custody/custody-record-codec.js";
import {
  quarantineContinuationRecord,
  reconcileContinuationQuarantine,
} from "./custody/custody-store.js";
import { encodeDelegateState } from "./delegate-flow-state.js";
import {
  decodeDelegateState,
  type DelegateCustodyRecord,
  getDelegateRecord,
  listDelegateRecords,
} from "./delegate-flow-store.js";
import {
  BRACKET_ELECTION_QUARANTINED_PHASE,
  BRACKET_ELECTION_RECONCILED_PHASE,
  continuationBracketDelegateRecordId,
  isBracketElectionQuarantine,
} from "./delegate-store.js";
import { formatDelegateTaskForSystemEvent } from "./delegate-system-event.js";
import type { PendingContinuationDelegate } from "./types.js";

const log = createSubsystemLogger("continuation/bracket-election");

const QUARANTINED_TAG = "[continuation:bracket-election-quarantined]";
const RECONCILED_TAG = "[continuation:bracket-election-reconciled]";

export type ContinuationRequester = { sessionKey: string; agentId: string };

function requesterKey(requester: ContinuationRequester): string | undefined {
  try {
    return resolveSystemEventQueueKey(requester.sessionKey, requester.agentId);
  } catch {
    return undefined;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function surfaceReceipt(params: {
  entryId: string;
  entryStatus: string;
  requester: ContinuationRequester;
  text: string;
  reason: string;
}): Promise<void> {
  try {
    await surfaceDurableContinuationNotice({
      entryId: params.entryId,
      entryStatus: params.entryStatus,
      sessionKey: params.requester.sessionKey,
      ownerAgentId: params.requester.agentId,
      text: params.text,
      reason: params.reason,
    });
  } catch (error) {
    log.warn(
      `[continuation:bracket-election-receipt-not-surfaced] deliveryId=${params.entryId} session=${params.requester.sessionKey} error=${errorText(error)}`,
    );
  }
}

export async function quarantineBracketElection(params: {
  ownerSessionKey: string;
  bracket: PendingContinuationDelegate & { originRunId: string };
  ambiguous: readonly DelegateCustodyRecord[];
  requester: ContinuationRequester;
  failureReason?: string;
}): Promise<DelegateCustodyRecord | undefined> {
  const { ownerSessionKey, bracket, requester } = params;
  const recordId = continuationBracketDelegateRecordId(ownerSessionKey, bracket.originRunId);
  const ambiguousRecordIds = params.ambiguous.map((record) => record.recordId).join(", ");
  const failureReason =
    params.failureReason ??
    `Delegate record ${ambiguousRecordIds} carries this bracket's task, was recorded at or after ` +
      `run ${bracket.originRunId} ended and has no producer record ID: it may already be this ` +
      "bracket, or a tool delegate.";
  const delay = bracket.delayMs ? ` (delay ${bracket.delayMs / 1000}s)` : "";
  const text = [
    QUARANTINED_TAG,
    `Run ${bracket.originRunId} of ${ownerSessionKey} ended with a continue_delegate bracket that was neither dispatched nor counted as elected. ${failureReason}`,
    `Task: ${formatDelegateTaskForSystemEvent(bracket.task)}${delay}`,
    `Held as ${recordId}. If no such record did this work and it is still needed, issue a new continue_delegate. End the hold with /continuations reconcile ${recordId}, which cancels it without dispatch.`,
  ].join("\n");
  const { bound } = prepareSessionDeliveryEnqueue({
    kind: "systemEvent",
    sessionKey: requester.sessionKey,
    agentId: requester.agentId,
    text,
    idempotencyKey: `continuation-bracket-quarantined:record:${recordId}`,
    awaitPromptAdoption: true,
  });
  const kind = bracket.mode === "post-compaction" ? "post_compaction" : "delegate";
  const result = await quarantineContinuationRecord({
    record: {
      recordId,
      kind,
      ownerSessionKey,
      phase: BRACKET_ELECTION_QUARANTINED_PHASE,
      failureReason,
      createdAt: Date.now(),
      stateJson: JSON.stringify({
        ...encodeDelegateState(bracket),
        spawnRequesterSessionKey: requesterKey(requester),
      }),
    },
    receipt: bound,
  });
  if (result.outcome === "exists") {
    return await getDelegateRecord(recordId);
  }
  log.warn(
    `${QUARANTINED_TAG} run=${bracket.originRunId} session=${ownerSessionKey} bracketRecordId=${recordId} ambiguousRecordIds=${ambiguousRecordIds} deliveryId=${result.entryId} task=${bracket.task.slice(0, 80)}`,
  );
  await surfaceReceipt({
    entryId: result.entryId,
    entryStatus: result.entryStatus,
    requester,
    text,
    reason: "continuation-bracket-election-quarantined",
  });
  return { ...result.record, kind };
}

const LEGACY_R25_QUARANTINED_PHASE =
  "Bracket election held: legacy completed run past custody retention";

function isLegacyR25BracketQuarantine(record: DelegateCustodyRecord): boolean {
  return isHeldContinuationQuarantine(record) && record.phase === LEGACY_R25_QUARANTINED_PHASE;
}

function isRecognizedBracketQuarantine(record: DelegateCustodyRecord): boolean {
  return isBracketElectionQuarantine(record) || isLegacyR25BracketQuarantine(record);
}

function resolveHeldBracketRequesterKey(
  record: DelegateCustodyRecord,
  state: { originRunId?: string; spawnRequesterSessionKey?: string } | undefined,
): string | undefined {
  if (state?.spawnRequesterSessionKey) {
    return state.spawnRequesterSessionKey;
  }
  if (!isLegacyR25BracketQuarantine(record) || !state?.originRunId) {
    return undefined;
  }
  const cachedRun = getSubagentRunByRunId(state.originRunId);
  if (cachedRun?.requesterSessionKey && cachedRun.requesterAgentId) {
    return requesterKey({
      sessionKey: cachedRun.requesterSessionKey,
      agentId: cachedRun.requesterAgentId,
    });
  }
  try {
    const row: unknown = openOpenClawStateDatabase()
      .db.prepare("SELECT payload_json FROM subagent_runs WHERE run_id = ?")
      .get(state.originRunId);
    if (isRecord(row) && typeof row.payload_json === "string") {
      const parsed: unknown = JSON.parse(row.payload_json);
      if (
        isRecord(parsed) &&
        typeof parsed.requesterSessionKey === "string" &&
        typeof parsed.requesterAgentId === "string"
      ) {
        return requesterKey({
          sessionKey: parsed.requesterSessionKey,
          agentId: parsed.requesterAgentId,
        });
      }
    }
  } catch {
    // State DB unavailable or missing subagent_runs table.
  }
  return undefined;
}

function decodeHeldBracketState(
  record: DelegateCustodyRecord,
): { task: string; originRunId?: string; spawnRequesterSessionKey?: string } | undefined {
  const decoded = decodeDelegateState(record);
  if (decoded) {
    return decoded;
  }
  if (!isLegacyR25BracketQuarantine(record)) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(record.stateJson);
    if (isRecord(parsed) && typeof parsed.task === "string" && parsed.task.length > 0) {
      return {
        task: parsed.task,
        ...(typeof parsed.originRunId === "string" && parsed.originRunId.length > 0
          ? { originRunId: parsed.originRunId }
          : {}),
      };
    }
  } catch {
    // Malformed legacy stateJson.
  }
  return undefined;
}

export async function listHeldBracketElections(
  requester: ContinuationRequester,
): Promise<DelegateCustodyRecord[]> {
  const key = requesterKey(requester);
  return (await listDelegateRecords({ statuses: ["failed"] })).filter(
    (record) =>
      key !== undefined &&
      isHeldContinuationQuarantine(record) &&
      isRecognizedBracketQuarantine(record) &&
      resolveHeldBracketRequesterKey(record, decodeHeldBracketState(record)) === key,
  );
}

export type BracketElectionReconcileOutcome =
  | "reconciled"
  | "already-reconciled"
  | "not-held"
  | "denied"
  | "not-found";

function isReconciledBracketElection(record: DelegateCustodyRecord): boolean {
  return record.status === "cancelled" && record.phase === BRACKET_ELECTION_RECONCILED_PHASE;
}

export async function reconcileBracketElection(params: {
  recordId: string;
  requester: ContinuationRequester;
}): Promise<BracketElectionReconcileOutcome> {
  const { recordId, requester } = params;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const record = await getDelegateRecord(recordId);
    const state = record && decodeHeldBracketState(record);
    if (!record || !state || !isRecognizedBracketQuarantine(record)) {
      return "not-found";
    }
    const key = requesterKey(requester);
    if (key === undefined || resolveHeldBracketRequesterKey(record, state) !== key) {
      return "denied";
    }
    if (isReconciledBracketElection(record)) {
      return "already-reconciled";
    }
    if (!isHeldContinuationQuarantine(record)) {
      return "not-held";
    }
    const text = [
      RECONCILED_TAG,
      `The held bracket election ${recordId} of run ${state.originRunId} was reconciled: cancelled without dispatch.`,
      `Task: ${formatDelegateTaskForSystemEvent(state.task)}`,
    ].join("\n");
    const { bound } = prepareSessionDeliveryEnqueue({
      kind: "systemEvent",
      sessionKey: requester.sessionKey,
      agentId: requester.agentId,
      text,
      idempotencyKey: `continuation-bracket-reconciled:record:${recordId}`,
      awaitPromptAdoption: true,
    });
    const result = await reconcileContinuationQuarantine({
      recordId,
      ownerSessionKey: record.ownerSessionKey,
      expectedRevision: record.revision,
      phase: BRACKET_ELECTION_RECONCILED_PHASE,
      receipt: bound,
      now: Date.now(),
    });
    if (result.outcome === "reconciled") {
      log.info(
        `${RECONCILED_TAG} bracketRecordId=${recordId} run=${state.originRunId} session=${record.ownerSessionKey} deliveryId=${result.entryId}`,
      );
      await surfaceReceipt({
        entryId: result.entryId,
        entryStatus: result.entryStatus,
        requester,
        text,
        reason: "continuation-bracket-election-reconciled",
      });
      return "reconciled";
    }
    if (result.outcome === "not_found") {
      return "not-found";
    }
    if (result.outcome === "not_held") {
      const latest = await getDelegateRecord(recordId);
      return latest && isReconciledBracketElection(latest) ? "already-reconciled" : "not-held";
    }
  }
  throw new Error(`bracket election ${recordId} kept changing during its reconcile`);
}
