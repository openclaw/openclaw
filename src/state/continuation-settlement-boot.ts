import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import zlib from "node:zlib";
import { upsertBoundDeliveryQueueEntryInDatabase } from "../infra/delivery-queue-sqlite-bound.js";
import { prepareSessionDeliveryEnqueue } from "../infra/session-delivery-queue-storage.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { updateConfigMachineStateInDatabase } from "./config-machine-state-write.js";
import { computeEffectPayloadDigest } from "./continuation-effect-ledger.js";
import {
  abortAbandonedSessionTransitions,
  recordInterruptedObligationWithDimensions,
} from "./continuation-lineage-adoption.js";

const BOOT_EPOCH_STATE_KEY = "continuation.bootEpoch";

let activeBootFencePromise: Promise<void> | undefined;
let resolveActiveBootFence: (() => void) | undefined;
let rejectActiveBootFence: ((err: unknown) => void) | undefined;
let activeBootFencePending = false;

export function beginContinuationBootFenceGate(): void {
  if (activeBootFencePending && activeBootFencePromise) {
    return;
  }
  activeBootFencePending = true;
  activeBootFencePromise = new Promise<void>((resolve, reject) => {
    resolveActiveBootFence = resolve;
    rejectActiveBootFence = reject;
  });
  // Avoid unhandled rejection before a waiter attaches if boot fails synchronously.
  void activeBootFencePromise.catch(() => {});
}

export function completeContinuationBootFenceGate(): void {
  const resolve = resolveActiveBootFence;
  resolveActiveBootFence = undefined;
  rejectActiveBootFence = undefined;
  activeBootFencePending = false;
  activeBootFencePromise = undefined;
  resolve?.();
}

export function failContinuationBootFenceGate(error: unknown): void {
  const reject = rejectActiveBootFence;
  resolveActiveBootFence = undefined;
  rejectActiveBootFence = undefined;
  activeBootFencePending = false;
  const err = error instanceof Error ? error : new Error(String(error));
  if (reject) {
    reject(err);
  } else {
    activeBootFencePromise = Promise.reject(err);
    void activeBootFencePromise.catch(() => {});
  }
}

export async function waitForContinuationBootFenceReady(): Promise<void> {
  if (activeBootFencePromise) {
    await activeBootFencePromise;
  }
}

export function deriveEmbeddedRunTerminalOutcome(result: {
  meta?: { aborted?: boolean; error?: unknown };
}): { runTerminal: boolean; terminalError: boolean } {
  if (result.meta?.aborted === true) {
    return { runTerminal: false, terminalError: false };
  }
  if (result.meta?.error != null) {
    return { runTerminal: true, terminalError: true };
  }
  return { runTerminal: true, terminalError: false };
}

export function promoteAdoptedTurnStagedInputsToUncertain(
  db: DatabaseSync,
  params: { turnRunId: string; now?: number },
): number {
  const now = params.now ?? Date.now();
  return runSqliteImmediateTransactionSync(db, () => {
    const fenced = db
      .prepare(`SELECT 1 FROM agent_fenced_turns WHERE turn_run_id = ?`)
      .get(params.turnRunId);
    if (fenced) {
      throw new Error(`Continuation turn ${params.turnRunId} is fenced before dispatch promotion`);
    }
    const res = db
      .prepare(
        `UPDATE agent_delivery_adoptions
         SET dispatch_state = 'uncertain',
             dispatch_attempt_seq = dispatch_attempt_seq + 1,
             updated_at = ?
         WHERE execution_turn_run_id = ?
           AND dispatch_state = 'not_sent'`,
      )
      .run(now, params.turnRunId);
    return Number(res.changes);
  });
}

export function settleAdoptedContinuationTurnOnFinish(
  db: DatabaseSync,
  params: {
    turnRunId: string;
    runTerminal: boolean;
    terminalError?: boolean;
    now?: number;
  },
): Array<{ entryId: string; nextState: "sent_completed" | "sent_failed" | "interrupted_open" }> {
  const now = params.now ?? Date.now();
  return runSqliteImmediateTransactionSync(db, () => {
    const rows = db
      .prepare(
        `SELECT entry_id, root_entry_id, source_record_id, origin_summary_json, agent_id, session_key,
                owner_lineage_id, recovery_principal_id, authority_epoch, dispatch_state
         FROM agent_delivery_adoptions
         WHERE execution_turn_run_id = ?`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .all(params.turnRunId) as Array<{
      entry_id: string;
      root_entry_id: string;
      source_record_id: string | null;
      origin_summary_json: string;
      agent_id: string;
      session_key: string;
      owner_lineage_id: string;
      recovery_principal_id: string | null;
      authority_epoch: number;
      dispatch_state: string;
    }>;
    if (rows.length === 0) {
      return [];
    }

    if (params.runTerminal) {
      const silentMembers: Array<{ entryId: string; rootEntryId: string }> = [];
      for (const r of rows) {
        if (TERMINAL_OR_DISPOSED_DISPATCH_STATES.has(r.dispatch_state)) {
          continue;
        }
        const hasOp = db
          .prepare(
            `SELECT 1 FROM agent_effect_operations o
             JOIN agent_effect_operation_entries e ON e.op_id = o.op_id
             WHERE o.turn_run_id = ? AND e.entry_id = ? LIMIT 1`,
          )
          .get(params.turnRunId, r.entry_id);
        if (!hasOp) {
          silentMembers.push({ entryId: r.entry_id, rootEntryId: r.root_entry_id });
        }
      }
      sealContinuationTurnInventory(db, {
        turnRunId: params.turnRunId,
        silentMembers,
        now,
      });
    }

    const settled: Array<{
      entryId: string;
      nextState: "sent_completed" | "sent_failed" | "interrupted_open";
    }> = [];
    for (const r of rows) {
      if (TERMINAL_OR_DISPOSED_DISPATCH_STATES.has(r.dispatch_state)) {
        continue;
      }
      const nextState = decideContinuationMemberTerminalState(db, {
        turnRunId: params.turnRunId,
        entryId: r.entry_id,
        runTerminal: params.runTerminal,
        terminalError: params.terminalError,
      });
      if (nextState === "interrupted_open") {
        recordInterruptedObligationWithDimensions(db, {
          entryId: r.entry_id,
          sourceRecordId: r.source_record_id,
          originSummaryJson: r.origin_summary_json,
          turnRunId: params.turnRunId,
          agentId: r.agent_id,
          sessionKey: r.session_key,
          ownerLineageId: r.owner_lineage_id,
          recoveryPrincipalId: r.recovery_principal_id,
          authorityEpoch: r.authority_epoch,
          lastProvenStage: params.runTerminal ? "run_terminal_recorded" : "dispatch_initiated",
          knownEffectsJson: "{}",
          dimensions: ["model_dispatch"],
          now,
        });
      } else {
        db.prepare(
          `UPDATE agent_delivery_adoptions SET dispatch_state = ?, updated_at = ? WHERE entry_id = ?`,
        ).run(nextState, now, r.entry_id);
      }
      settled.push({ entryId: r.entry_id, nextState });
    }
    return settled;
  });
}

const TERMINAL_OR_DISPOSED_DISPATCH_STATES = new Set<string>([
  "sent_completed",
  "sent_failed",
  "released_to_owner",
  "resolved_by_owner",
  "cancelled_by_owner",
  "fenced_reset_rule_a",
  "fenced_session_deleted",
]);

/**
 * Allocates ONE durable, monotonically increasing Gateway boot epoch per Gateway start
 * (stored in `openclaw-state.sqlite` `config_machine_state`). Shared across all boot workers
 * of the same Gateway process; NEVER allocated per scanning worker.
 */
let activeGatewayContinuationBootEpoch: number | undefined;

export function getActiveGatewayContinuationBootEpoch(): number | undefined {
  return activeGatewayContinuationBootEpoch;
}

export function allocateGatewayContinuationBootEpoch(
  stateDb: DatabaseSync,
  now = Date.now(),
): number {
  const allocated = runSqliteImmediateTransactionSync(stateDb, () => {
    const updated = updateConfigMachineStateInDatabase<{ bootEpoch?: number }>(
      stateDb,
      BOOT_EPOCH_STATE_KEY,
      (current) => {
        const prev =
          current && typeof current.bootEpoch === "number" && Number.isInteger(current.bootEpoch)
            ? current.bootEpoch
            : 0;
        return { bootEpoch: prev + 1 };
      },
      now,
    );
    return updated.bootEpoch ?? 1;
  });
  activeGatewayContinuationBootEpoch = allocated;
  return allocated;
}

/** @internal Directly tested; production calls via settleAdoptedContinuationTurnOnFinish. */
export function sealContinuationTurnInventory(
  db: DatabaseSync,
  params: {
    turnRunId: string;
    expectedOpCount?: number;
    silentMembers?: ReadonlyArray<{ entryId: string; rootEntryId: string }>;
    now: number;
  },
): { expectedOpCount: number } {
  return runSqliteImmediateTransactionSync(db, () => {
    db.prepare(
      `INSERT INTO agent_turn_effect_inventory(
        turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at
      ) VALUES (?, 1, 0, 0, 0, ?)
      ON CONFLICT(turn_run_id) DO NOTHING`,
    ).run(params.turnRunId, params.now);

    if (params.silentMembers && params.silentMembers.length > 0) {
      for (const member of params.silentMembers) {
        const inv = db
          .prepare(
            `SELECT next_invocation_seq FROM agent_turn_effect_inventory WHERE turn_run_id = ?`,
          )
          // SAFETY: SQLite prepared statement projection matches the declared column list.
          .get(params.turnRunId) as { next_invocation_seq: number };
        const seq = inv.next_invocation_seq;
        db.prepare(
          `UPDATE agent_turn_effect_inventory SET next_invocation_seq = next_invocation_seq + 1, updated_at = ? WHERE turn_run_id = ?`,
        ).run(params.now, params.turnRunId);
        const opId = `op-silent-${crypto.randomUUID()}`;
        db.prepare(
          `INSERT INTO agent_effect_operations(
            op_id, invocation_key, pending_action_id, turn_run_id, effect_kind,
            conflict_scope_key, payload_digest_sha256, egress_idempotency_key,
            in_flight_active, effect_outcome, created_at, updated_at
          ) VALUES (?, ?, NULL, ?, 'tool', 'silent:not_required', ?, NULL, 0, 'not_required', ?, ?)`,
        ).run(
          opId,
          `${params.turnRunId}:${seq}`,
          params.turnRunId,
          computeEffectPayloadDigest({ silent: member.entryId }),
          params.now,
          params.now,
        );
        db.prepare(
          `INSERT INTO agent_effect_operation_entries(op_id, root_entry_id, entry_id) VALUES (?, ?, ?)`,
        ).run(opId, member.rootEntryId, member.entryId);
      }
    }

    const distinctOps = (
      db
        .prepare(
          `SELECT COUNT(DISTINCT op_id) AS c FROM agent_effect_operations WHERE turn_run_id = ?`,
        )
        // SAFETY: SQLite prepared statement projection matches the declared column list.
        .get(params.turnRunId) as { c: number }
    ).c;
    const expected = params.expectedOpCount ?? distinctOps;
    db.prepare(
      `UPDATE agent_turn_effect_inventory
       SET sealed = 1, expected_op_count = ?, updated_at = ?
       WHERE turn_run_id = ?`,
    ).run(expected, params.now, params.turnRunId);
    return { expectedOpCount: expected };
  });
}

/**
 * Single canonical two-level terminal-aware member settlement decision (reused identically
 * by both normal turn settlement and boot recovery).
 */
/** @internal Directly tested; production calls via settleAdoptedContinuationTurnOnFinish and boot. */
export function decideContinuationMemberTerminalState(
  db: DatabaseSync,
  params: {
    turnRunId: string;
    entryId: string;
    runTerminal: boolean;
    terminalError?: boolean;
  },
): "sent_completed" | "sent_failed" | "interrupted_open" {
  if (!params.runTerminal) {
    return "interrupted_open";
  }
  const inv = db
    .prepare(
      `SELECT sealed, expected_op_count FROM agent_turn_effect_inventory WHERE turn_run_id = ?`,
    )
    // SAFETY: SQLite prepared statement projection matches the declared column list.
    .get(params.turnRunId) as { sealed: number; expected_op_count: number } | undefined;
  if (!inv || inv.sealed !== 1) {
    return "interrupted_open";
  }
  const distinctOps = (
    db
      .prepare(
        `SELECT COUNT(DISTINCT op_id) AS c FROM agent_effect_operations WHERE turn_run_id = ?`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(params.turnRunId) as { c: number }
  ).c;
  if (distinctOps !== inv.expected_op_count) {
    return "interrupted_open";
  }
  const outcomes = (
    db
      .prepare(
        `SELECT o.effect_outcome
         FROM agent_effect_operations o
         JOIN agent_effect_operation_entries e ON e.op_id = o.op_id
         WHERE o.turn_run_id = ? AND e.entry_id = ?`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .all(params.turnRunId, params.entryId) as Array<{ effect_outcome: string }>
  ).map((r) => r.effect_outcome);

  if (outcomes.length === 0 || outcomes.some((o) => o === "registered_unknown")) {
    return "interrupted_open";
  }
  if (params.terminalError || outcomes.some((o) => o === "confirmed_failed")) {
    return "sent_failed";
  }
  if (outcomes.every((o) => o === "not_required" || o === "confirmed_succeeded")) {
    return "sent_completed";
  }
  return "interrupted_open";
}

export type AgentCustodyBootResult = {
  fencedTurns: string[];
  transferredEntries: Array<{
    entryId: string;
    fromTurnRunId: string;
    toTurnRunId: string;
    generation: number;
  }>;
  reconciledEntries: Array<{
    entryId: string;
    nextState: "sent_completed" | "sent_failed" | "interrupted_open";
  }>;
};

const MAX_TERMINAL_EVIDENCE_SCAN_ROWS = 512;

/** @internal Directly tested; production calls via runAgentContinuationCustodyBoot. */
export function readDurableRunTerminalEvidence(
  db: DatabaseSync,
  turnRunId: string,
  options?: { maxScanRows?: number },
): { runTerminal: boolean; terminalError: boolean; scannedRows: number; capHit: boolean } {
  const sessionRows = db
    .prepare(
      `SELECT DISTINCT adopted_session_id, dispatch_target_session_id, transcript_event_seq
       FROM agent_delivery_adoptions
       WHERE execution_turn_run_id = ?`,
    )
    // SAFETY: SQLite prepared statement projection matches the declared column list.
    .all(turnRunId) as Array<{
    adopted_session_id: string;
    dispatch_target_session_id: string;
    transcript_event_seq: number | null;
  }>;
  const sessionIds = [
    ...new Set(sessionRows.flatMap((r) => [r.adopted_session_id, r.dispatch_target_session_id])),
  ].filter(Boolean);
  if (sessionIds.length === 0) {
    return { runTerminal: false, terminalError: false, scannedRows: 0, capHit: false };
  }
  const seqs = sessionRows
    .map((r) => r.transcript_event_seq)
    .filter((s): s is number => typeof s === "number" && Number.isInteger(s) && s >= 0);
  const minSeq = seqs.length > 0 ? Math.min(...seqs) : 0;
  const maxScanRows = options?.maxScanRows ?? MAX_TERMINAL_EVIDENCE_SCAN_ROWS;
  const placeholders = sessionIds.map(() => "?").join(", ");
  const stmt = db.prepare(
    `SELECT event_json, event_zstd
     FROM transcript_events
     WHERE session_id IN (${placeholders})
       AND seq >= ?
     ORDER BY seq ASC
     LIMIT ?`,
  );
  let scannedRows = 0;
  for (const row of stmt.iterate(...sessionIds, minSeq, maxScanRows + 1)) {
    scannedRows += 1;
    if (scannedRows > maxScanRows) {
      return { runTerminal: false, terminalError: false, scannedRows: maxScanRows, capHit: true };
    }
    // SAFETY: SQLite prepared statement projection matches the declared column list.
    const ev = row as {
      event_json: string | null;
      event_zstd: Uint8Array | null;
    };
    let raw = ev.event_json;
    if (!raw && ev.event_zstd) {
      try {
        raw = zlib.zstdDecompressSync(ev.event_zstd).toString("utf8");
      } catch {
        continue;
      }
    }
    if (!raw || !raw.includes(turnRunId) || !raw.includes("runTerminal")) {
      continue;
    }
    try {
      // SAFETY: JSON payload is written by the canonical SQLite owner and validated before use.
      const parsed = JSON.parse(raw) as {
        __openclaw?: { runId?: unknown; runTerminal?: unknown; terminalError?: unknown };
        message?: {
          stopReason?: unknown;
          errorMessage?: unknown;
          __openclaw?: { runId?: unknown; runTerminal?: unknown; terminalError?: unknown };
        };
      };
      const meta = parsed.message?.["__openclaw"] ?? parsed["__openclaw"];
      if (Object.is(meta?.runId, turnRunId) && meta?.runTerminal === true) {
        const terminalError =
          meta.terminalError === true ||
          parsed.message?.stopReason === "error" ||
          (typeof parsed.message?.errorMessage === "string" &&
            parsed.message.errorMessage.length > 0);
        return { runTerminal: true, terminalError, scannedRows, capHit: false };
      }
    } catch {
      continue;
    }
  }
  return { runTerminal: false, terminalError: false, scannedRows, capHit: false };
}

function extractStagedDeliveryText(payloadJson: string | undefined, fallback: string): string {
  if (!payloadJson) {
    return fallback;
  }
  try {
    // SAFETY: JSON payload is written by the canonical SQLite owner and validated before use.
    const parsed = JSON.parse(payloadJson) as { text?: unknown };
    if (typeof parsed.text === "string" && parsed.text.trim().length > 0) {
      return parsed.text;
    }
  } catch {
    // Fall back to raw non-JSON or fallback text.
  }
  return fallback;
}

export function enqueueReelectedReplacementDelivery(
  agentDb: DatabaseSync,
  stateDb: DatabaseSync,
  params: { entryId: string; replacementEntryId: string; now?: number },
): boolean {
  const now = params.now ?? Date.now();
  const oblig = agentDb
    .prepare(
      `SELECT entry_id, agent_id, session_key, owner_lineage_id, recovery_principal_id,
              disposition, replacement_entry_id
       FROM agent_interrupted_obligations
       WHERE entry_id = ? AND disposition = 're_elected_new_entry'`,
    )
    // SAFETY: SQLite prepared statement projection matches the declared column list.
    .get(params.entryId) as
    | {
        entry_id: string;
        agent_id: string;
        session_key: string;
        owner_lineage_id: string;
        recovery_principal_id: string | null;
        disposition: string;
        replacement_entry_id: string | null;
      }
    | undefined;
  if (!oblig || !oblig.replacement_entry_id) {
    return false;
  }
  const staged = agentDb
    .prepare(`SELECT payload_json FROM agent_staged_delivery_inputs WHERE entry_id = ?`)
    // SAFETY: SQLite prepared statement projection matches the declared column list.
    .get(params.entryId) as { payload_json: string } | undefined;
  const text = extractStagedDeliveryText(
    staged?.payload_json,
    `[continuation:re-elected] ${params.replacementEntryId}`,
  );
  const { bound } = prepareSessionDeliveryEnqueue(
    {
      kind: "systemEvent",
      sessionKey: oblig.session_key,
      text,
      idempotencyKey: params.replacementEntryId,
      awaitPromptAdoption: true,
    },
    now,
  );
  return runSqliteImmediateTransactionSync(stateDb, () =>
    upsertBoundDeliveryQueueEntryInDatabase(bound, {
      db: stateDb,
      // SAFETY: State database handle satisfies the bound delivery-queue upsert context.
    } as Parameters<typeof upsertBoundDeliveryQueueEntryInDatabase>[1]),
  );
}

export function reconcilePendingReelectedReplacements(
  agentDb: DatabaseSync,
  stateDb: DatabaseSync,
  now = Date.now(),
): number {
  const rows = agentDb
    .prepare(
      `SELECT entry_id, replacement_entry_id
       FROM agent_interrupted_obligations
       WHERE disposition = 're_elected_new_entry'
         AND replacement_entry_id IS NOT NULL`,
    )
    // SAFETY: SQLite prepared statement projection matches the declared column list.
    .all() as Array<{ entry_id: string; replacement_entry_id: string }>;
  let enqueued = 0;
  for (const row of rows) {
    if (
      enqueueReelectedReplacementDelivery(agentDb, stateDb, {
        entryId: row.entry_id,
        replacementEntryId: row.replacement_entry_id,
        now,
      })
    ) {
      enqueued += 1;
    }
  }
  return enqueued;
}

export function enqueueTransferredNotSentEntries(
  agentDb: DatabaseSync,
  stateDb: DatabaseSync,
  transferredEntries: ReadonlyArray<{
    entryId: string;
    fromTurnRunId: string;
    toTurnRunId: string;
    generation: number;
  }>,
  now = Date.now(),
): number {
  let enqueued = 0;
  for (const item of transferredEntries) {
    const adoption = agentDb
      .prepare(
        `SELECT entry_id, root_entry_id, agent_id, session_key, owner_lineage_id, recovery_principal_id
         FROM agent_delivery_adoptions
         WHERE entry_id = ? AND dispatch_state = 'not_sent'`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(item.entryId) as
      | {
          entry_id: string;
          root_entry_id: string;
          agent_id: string;
          session_key: string;
          owner_lineage_id: string;
          recovery_principal_id: string | null;
        }
      | undefined;
    if (!adoption) {
      continue;
    }
    const staged = agentDb
      .prepare(`SELECT payload_json FROM agent_staged_delivery_inputs WHERE entry_id = ?`)
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(item.entryId) as { payload_json: string } | undefined;
    const carryKey = `carry:${item.entryId}`;
    const text = extractStagedDeliveryText(
      staged?.payload_json,
      `[continuation:carry] ${item.entryId}`,
    );
    const { bound } = prepareSessionDeliveryEnqueue(
      {
        kind: "systemEvent",
        sessionKey: adoption.session_key,
        text,
        idempotencyKey: carryKey,
        awaitPromptAdoption: true,
      },
      now,
    );
    const inserted = runSqliteImmediateTransactionSync(stateDb, () =>
      upsertBoundDeliveryQueueEntryInDatabase(bound, {
        db: stateDb,
        // SAFETY: State database handle satisfies the bound delivery-queue upsert context.
      } as Parameters<typeof upsertBoundDeliveryQueueEntryInDatabase>[1]),
    );
    if (inserted) {
      enqueued += 1;
    }
  }
  return enqueued;
}

export function runAgentContinuationCustodyBoot(
  db: DatabaseSync,
  params: {
    currentBootEpoch: number;
    createFreshTurnRunId?: (oldTurnRunId: string) => string;
    hasRunTerminalMarker?: (turnRunId: string) => boolean;
    now?: number;
  },
): AgentCustodyBootResult {
  const now = params.now ?? Date.now();
  const makeFreshTurnId =
    params.createFreshTurnRunId ?? ((oldId: string) => `${oldId}:boot-${params.currentBootEpoch}`);
  const readTerminal = params.hasRunTerminalMarker
    ? (turnRunId: string) => ({
        runTerminal: params.hasRunTerminalMarker!(turnRunId),
        terminalError: false,
      })
    : (turnRunId: string) => readDurableRunTerminalEvidence(db, turnRunId);

  return runSqliteImmediateTransactionSync(db, () => {
    abortAbandonedSessionTransitions(db);
    const fencedTurns: string[] = [];
    const transferredEntries: AgentCustodyBootResult["transferredEntries"] = [];
    const reconciledEntries: AgentCustodyBootResult["reconciledEntries"] = [];

    const eligibleTurns = (
      db
        .prepare(
          `SELECT DISTINCT execution_turn_run_id
           FROM agent_delivery_adoptions
           WHERE execution_boot_epoch < ?`,
        )
        // SAFETY: SQLite prepared statement projection matches the declared column list.
        .all(params.currentBootEpoch) as Array<{ execution_turn_run_id: string }>
    ).map((r) => r.execution_turn_run_id);

    for (const oldExecTurnId of eligibleTurns) {
      const rows = db
        .prepare(
          `SELECT entry_id, source_record_id, origin_summary_json, agent_id, session_key,
                  owner_lineage_id, recovery_principal_id, authority_epoch,
                  execution_turn_generation, dispatch_state
           FROM agent_delivery_adoptions
           WHERE execution_turn_run_id = ? AND execution_boot_epoch < ?`,
        )
        // SAFETY: SQLite prepared statement projection matches the declared column list.
        .all(oldExecTurnId, params.currentBootEpoch) as Array<{
        entry_id: string;
        source_record_id: string | null;
        origin_summary_json: string;
        agent_id: string;
        session_key: string;
        owner_lineage_id: string;
        recovery_principal_id: string | null;
        authority_epoch: number;
        execution_turn_generation: number;
        dispatch_state: string;
      }>;
      if (rows.length === 0) {
        continue;
      }
      const firstRow = rows[0]!;
      const hasInvOrOps = Boolean(
        db
          .prepare(`SELECT 1 FROM agent_turn_effect_inventory WHERE turn_run_id = ? LIMIT 1`)
          .get(oldExecTurnId) ||
        db
          .prepare(`SELECT 1 FROM agent_effect_operations WHERE turn_run_id = ? LIMIT 1`)
          .get(oldExecTurnId),
      );
      const anyUncertain = rows.some((r) => r.dispatch_state === "uncertain");
      const isPossiblyDispatched = anyUncertain || hasInvOrOps;

      if (isPossiblyDispatched) {
        db.prepare(
          `INSERT INTO agent_fenced_turns(turn_run_id, agent_id, session_key, fenced_reason, fenced_at)
           VALUES (?, ?, ?, 'restart_no_resume', ?)
           ON CONFLICT(turn_run_id) DO NOTHING`,
        ).run(oldExecTurnId, firstRow.agent_id, firstRow.session_key, now);
        fencedTurns.push(oldExecTurnId);

        const terminalEvidence = readTerminal(oldExecTurnId);
        for (const r of rows) {
          // FIRST BRANCH PER ENTRY: terminal or owner-disposed -> strict no-op, NEVER reopened!
          if (TERMINAL_OR_DISPOSED_DISPATCH_STATES.has(r.dispatch_state)) {
            continue;
          }
          const nextState = decideContinuationMemberTerminalState(db, {
            turnRunId: oldExecTurnId,
            entryId: r.entry_id,
            runTerminal: terminalEvidence.runTerminal,
            terminalError: terminalEvidence.terminalError,
          });
          if (nextState === "interrupted_open") {
            recordInterruptedObligationWithDimensions(db, {
              entryId: r.entry_id,
              sourceRecordId: r.source_record_id,
              originSummaryJson: r.origin_summary_json,
              turnRunId: oldExecTurnId,
              agentId: r.agent_id,
              sessionKey: r.session_key,
              ownerLineageId: r.owner_lineage_id,
              recoveryPrincipalId: r.recovery_principal_id,
              authorityEpoch: r.authority_epoch,
              lastProvenStage: "dispatch_initiated",
              knownEffectsJson: "{}",
              dimensions: ["model_dispatch"],
              now,
            });
          } else {
            db.prepare(
              `UPDATE agent_delivery_adoptions SET dispatch_state = ?, updated_at = ? WHERE entry_id = ?`,
            ).run(nextState, now, r.entry_id);
          }
          reconciledEntries.push({ entryId: r.entry_id, nextState });
        }
      } else {
        // Positively never-dispatched (`not_sent`): fence dead old executor and CAS-transfer to exact ONE fresh executor
        const freshTurnId = makeFreshTurnId(oldExecTurnId);
        db.prepare(
          `INSERT INTO agent_fenced_turns(turn_run_id, agent_id, session_key, fenced_reason, fenced_at)
           VALUES (?, ?, ?, 'restart_handed_to_fresh_executor', ?)
           ON CONFLICT(turn_run_id) DO NOTHING`,
        ).run(oldExecTurnId, firstRow.agent_id, firstRow.session_key, now);
        fencedTurns.push(oldExecTurnId);

        for (const r of rows) {
          if (TERMINAL_OR_DISPOSED_DISPATCH_STATES.has(r.dispatch_state)) {
            continue;
          }
          if (r.dispatch_state !== "not_sent") {
            continue;
          }
          const updated = db
            .prepare(
              `UPDATE agent_delivery_adoptions
               SET execution_turn_run_id = ?,
                   execution_turn_generation = execution_turn_generation + 1,
                   execution_boot_epoch = ?,
                   updated_at = ?
               WHERE entry_id = ?
                 AND dispatch_state = 'not_sent'
                 AND execution_turn_run_id = ?
                 AND execution_turn_generation = ?
                 AND execution_boot_epoch < ?`,
            )
            .run(
              freshTurnId,
              params.currentBootEpoch,
              now,
              r.entry_id,
              oldExecTurnId,
              r.execution_turn_generation,
              params.currentBootEpoch,
            );
          if (updated.changes === 1) {
            db.prepare(
              `UPDATE agent_staged_delivery_inputs
               SET turn_run_id = ?
               WHERE entry_id = ? AND turn_run_id = ?`,
            ).run(freshTurnId, r.entry_id, oldExecTurnId);
            transferredEntries.push({
              entryId: r.entry_id,
              fromTurnRunId: oldExecTurnId,
              toTurnRunId: freshTurnId,
              generation: r.execution_turn_generation + 1,
            });
          }
        }
      }
    }

    return { fencedTurns, transferredEntries, reconciledEntries };
  });
}
