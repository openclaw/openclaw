import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
  type ClaimContinuationEffectResult,
  type ContinuationEffectKind,
} from "./continuation-effect-ledger.js";

export type OwnerAuthContext = {
  callerPrincipalId: string | null;
  isOperatorAdmin?: boolean;
};

function assertContinuationOwnerAuthorized(
  recoveryPrincipalId: string | null,
  auth: OwnerAuthContext,
): void {
  if (auth.isOperatorAdmin) {
    return;
  }
  if (
    !recoveryPrincipalId ||
    !auth.callerPrincipalId ||
    auth.callerPrincipalId !== recoveryPrincipalId
  ) {
    throw new Error("Unauthorized continuation recovery principal");
  }
}

export function reelectInterruptedObligation(
  db: DatabaseSync,
  params: {
    entryId: string;
    auth: OwnerAuthContext;
    now: number;
  },
): {
  status: "re_elected" | "already_re_elected" | "terminal_refused";
  replacementEntryId?: string;
} {
  return runSqliteImmediateTransactionSync(db, () => {
    const row = db
      .prepare(
        `SELECT entry_id, turn_run_id, agent_id, session_key, recovery_principal_id, disposition, replacement_entry_id
         FROM agent_interrupted_obligations
         WHERE entry_id = ?`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(params.entryId) as
      | {
          entry_id: string;
          turn_run_id: string;
          agent_id: string;
          session_key: string;
          recovery_principal_id: string | null;
          disposition: string;
          replacement_entry_id: string | null;
        }
      | undefined;
    if (!row) {
      throw new Error(`Interrupted obligation ${params.entryId} not found`);
    }
    assertContinuationOwnerAuthorized(row.recovery_principal_id, params.auth);

    if (row.disposition === "re_elected_new_entry") {
      return {
        status: "already_re_elected",
        replacementEntryId: row.replacement_entry_id ?? `reelect:${row.entry_id}`,
      };
    }
    if (row.disposition !== "open_interrupted") {
      return { status: "terminal_refused" };
    }

    const replacementEntryId = `reelect:${row.entry_id}`;
    db.prepare(
      `INSERT INTO agent_fenced_turns(turn_run_id, agent_id, session_key, fenced_reason, fenced_at)
       VALUES (?, ?, ?, 'reelected', ?)
       ON CONFLICT(turn_run_id) DO NOTHING`,
    ).run(row.turn_run_id, row.agent_id, row.session_key, params.now);

    const updated = db
      .prepare(
        `UPDATE agent_interrupted_obligations
         SET disposition = 're_elected_new_entry', replacement_entry_id = ?, updated_at = ?
         WHERE entry_id = ? AND disposition = 'open_interrupted'`,
      )
      .run(replacementEntryId, params.now, row.entry_id);
    if (updated.changes !== 1) {
      return { status: "terminal_refused" };
    }
    db.prepare(
      `UPDATE agent_delivery_adoptions
       SET dispatch_state = 'resolved_by_owner', updated_at = ?
       WHERE entry_id = ?`,
    ).run(params.now, row.entry_id);
    return { status: "re_elected", replacementEntryId };
  });
}

export function disposeContinuationOperation(
  db: DatabaseSync,
  params: {
    opId: string;
    decision: "accepted_risk" | "abandoned";
    forPendingActionId?: string;
    auth: OwnerAuthContext;
    now: number;
  },
): { decisionId: string; revokedCount: number } {
  return runSqliteImmediateTransactionSync(db, () => {
    const op = db
      .prepare(
        `SELECT o.op_id, o.turn_run_id, a.recovery_principal_id
         FROM agent_effect_operations o
         JOIN agent_effect_operation_entries e ON e.op_id = o.op_id
         JOIN agent_delivery_adoptions a ON a.entry_id = e.entry_id
         WHERE o.op_id = ?
         LIMIT 1`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(params.opId) as
      | { op_id: string; turn_run_id: string; recovery_principal_id: string | null }
      | undefined;
    if (!op) {
      throw new Error(`Effect operation ${params.opId} not found`);
    }
    assertContinuationOwnerAuthorized(op.recovery_principal_id, params.auth);

    const decisionId = `dec-${crypto.randomUUID()}`;
    const principal = params.auth.callerPrincipalId ?? "operator.admin";

    if (params.decision === "accepted_risk") {
      if (!params.forPendingActionId) {
        throw new Error("accepted_risk requires --for-action <pending_action_id>");
      }
      const pending = db
        .prepare(
          `SELECT pending_action_id, payload_digest_sha256, turn_run_id
           FROM agent_pending_blocked_actions
           WHERE pending_action_id = ?`,
        )
        // SAFETY: SQLite prepared statement projection matches the declared column list.
        .get(params.forPendingActionId) as
        | { pending_action_id: string; payload_digest_sha256: string; turn_run_id: string }
        | undefined;
      if (!pending) {
        throw new Error(`Pending blocked action ${params.forPendingActionId} not found`);
      }
      db.prepare(
        `INSERT INTO agent_effect_risk_decisions(
          decision_id, op_id, decision, decided_by_principal_id,
          for_pending_action_id, for_payload_digest_sha256, created_at
        ) VALUES (?, ?, 'accepted_risk', ?, ?, ?, ?)`,
      ).run(
        decisionId,
        params.opId,
        principal,
        pending.pending_action_id,
        pending.payload_digest_sha256,
        params.now,
      );
      return { decisionId, revokedCount: 0 };
    }

    // Append-only 'abandoned' + revoke any unconsumed grants (already-consumed receipts stay intact!)
    db.prepare(
      `INSERT INTO agent_effect_risk_decisions(
        decision_id, op_id, decision, decided_by_principal_id,
        for_pending_action_id, for_payload_digest_sha256, created_at
      ) VALUES (?, ?, 'abandoned', ?, NULL, NULL, ?)`,
    ).run(decisionId, params.opId, principal, params.now);

    const revoked = db
      .prepare(
        `UPDATE agent_effect_risk_decisions
         SET revoked_by_decision_id = ?
         WHERE op_id = ? AND decision = 'accepted_risk'
           AND consumed_by_op_id IS NULL AND revoked_by_decision_id IS NULL`,
      )
      .run(decisionId, params.opId);
    return { decisionId, revokedCount: Number(revoked.changes) };
  });
}

export function reenterApprovedPendingAction(
  db: DatabaseSync,
  params: {
    pendingActionId: string;
    /** Optional caller turn_run_id; must match the pending action's owning turn (dead runner's approval never transfers!). */
    expectedTurnRunId?: string;
    rootEntryIds: readonly string[];
    route?: "ordinary" | "direct_non_transcript";
    now: number;
  },
): ClaimContinuationEffectResult {
  const frozen = db
    .prepare(
      `SELECT pending_action_id, turn_run_id, entry_id, effect_kind, conflict_scope_key,
              payload_digest_sha256, affected_entries_json, private_payload_json
       FROM agent_pending_blocked_actions
       WHERE pending_action_id = ?`,
    )
    // SAFETY: SQLite prepared statement projection matches the declared column list.
    .get(params.pendingActionId) as
    | {
        pending_action_id: string;
        turn_run_id: string;
        entry_id: string;
        effect_kind: ContinuationEffectKind;
        conflict_scope_key: string;
        payload_digest_sha256: string;
        affected_entries_json: string;
        private_payload_json: string;
      }
    | undefined;
  if (!frozen) {
    throw new Error(`Pending blocked action ${params.pendingActionId} not found`);
  }
  if (params.expectedTurnRunId) {
    const turnMatch = db
      .prepare(
        `SELECT 1 FROM agent_pending_blocked_actions
         WHERE pending_action_id = ? AND turn_run_id = ?`,
      )
      .get(params.pendingActionId, params.expectedTurnRunId);
    if (!turnMatch) {
      return { admitted: false, reason: "turn_fenced" };
    }
  }
  // Recompute and assert SHA-256 equality with frozen payload_digest_sha256 (W11)!
  if (computeEffectPayloadDigest(frozen.private_payload_json) !== frozen.payload_digest_sha256) {
    return { admitted: false, reason: "pending_action_digest_mismatch" };
  }
  // SAFETY: JSON payload is written by the canonical SQLite owner and validated before use.
  const entryIds = JSON.parse(frozen.affected_entries_json) as string[];
  // BOTH ordinary and direct_non_transcript routes enter the ONE canonical claim owner!
  return claimContinuationEffectOperation(db, {
    turnRunId: frozen.turn_run_id,
    entryIds,
    rootEntryIds: params.rootEntryIds,
    frozenContextEntryIds: entryIds,
    effectKind: params.route === "direct_non_transcript" ? "channel_egress" : frozen.effect_kind,
    conflictScopeKey: frozen.conflict_scope_key,
    payloadDigestSha256: frozen.payload_digest_sha256,
    payloadJson: frozen.private_payload_json,
    pendingActionId: frozen.pending_action_id,
    now: params.now,
  });
}
