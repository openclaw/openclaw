import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";

export type ContinuationEffectKind = "tool" | "child_spawn" | "channel_egress";
export type ContinuationEffectOutcome =
  | "not_required"
  | "registered_unknown"
  | "confirmed_succeeded"
  | "confirmed_failed";

const PROVEN_READ_ONLY_TOOLS = new Set<string>([
  "read_file",
  "view",
  "grep",
  "glob",
  "list_files",
  "list_dir",
  "continuations_list",
  "continuations_inspect",
]);

export function isProvenReadOnlyTool(toolName: string): boolean {
  return PROVEN_READ_ONLY_TOOLS.has(toolName.trim());
}

export function computeEffectPayloadDigest(input: unknown): string {
  const canonical = typeof input === "string" ? input : JSON.stringify(input);
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export type ClaimContinuationEffectParams = {
  opId?: string;
  turnRunId: string;
  entryIds: readonly string[];
  rootEntryIds: readonly string[];
  /** Optional frozen contributor set from the runner's construction context (W10/W10b). */
  frozenContextEntryIds?: readonly string[];
  effectKind: ContinuationEffectKind;
  conflictScopeKey: string;
  payloadDigestSha256: string;
  payloadJson: string;
  egressIdempotencyKey?: string | null;
  existingInvocationKey?: string | null;
  pendingActionId?: string | null;
  now: number;
};

export type ClaimContinuationEffectResult =
  | {
      admitted: true;
      reusedExisting?: false;
      opId: string;
      invocationKey: string;
      consumedDecisionIds: string[];
    }
  | {
      admitted: false;
      reason:
        | "pending_action_already_claimed"
        | "invocation_already_claimed_unknown"
        | "invocation_already_confirmed"
        | "turn_fenced"
        | "inventory_sealed"
        | "turn_ended_unknown"
        | "invalid_contributor_set"
        | "contributor_cancelled"
        | "blocked_by_inherited_unknown"
        | "pending_action_digest_mismatch";
      existingOpId?: string;
      existingOutcome?: ContinuationEffectOutcome;
      pendingActionId?: string;
    };

export function claimContinuationEffectOperation(
  db: DatabaseSync,
  params: ClaimContinuationEffectParams,
): ClaimContinuationEffectResult {
  return runSqliteImmediateTransactionSync(db, () => {
    // 1. Proposal replay lookup FIRST (W11b/W11c): never touch inventory or allocate a new seq!
    if (params.pendingActionId) {
      const existingByProposal = db
        .prepare(
          `SELECT op_id, effect_outcome FROM agent_effect_operations WHERE pending_action_id = ?`,
        )
        // SAFETY: SQLite prepared statement projection matches the declared column list.
        .get(params.pendingActionId) as
        | { op_id: string; effect_outcome: ContinuationEffectOutcome }
        | undefined;
      if (existingByProposal) {
        return {
          admitted: false,
          reason: "pending_action_already_claimed",
          existingOpId: existingByProposal.op_id,
          existingOutcome: existingByProposal.effect_outcome,
        };
      }
      const frozenRow = db
        .prepare(
          `SELECT payload_digest_sha256, private_payload_json FROM agent_pending_blocked_actions WHERE pending_action_id = ?`,
        )
        // SAFETY: SQLite prepared statement projection matches the declared column list.
        .get(params.pendingActionId) as
        | { payload_digest_sha256: string; private_payload_json: string }
        | undefined;
      if (
        frozenRow &&
        (frozenRow.payload_digest_sha256 !== params.payloadDigestSha256 ||
          computeEffectPayloadDigest(frozenRow.private_payload_json) !==
            frozenRow.payload_digest_sha256)
      ) {
        return { admitted: false, reason: "pending_action_digest_mismatch" };
      }
    }

    // 2. Runner-assigned invocation_key retry lookup (W5)
    if (params.existingInvocationKey) {
      const existingByKey = db
        .prepare(
          `SELECT op_id, effect_outcome FROM agent_effect_operations WHERE invocation_key = ?`,
        )
        // SAFETY: SQLite prepared statement projection matches the declared column list.
        .get(params.existingInvocationKey) as
        | { op_id: string; effect_outcome: ContinuationEffectOutcome }
        | undefined;
      if (existingByKey) {
        if (existingByKey.effect_outcome === "confirmed_succeeded") {
          return {
            admitted: false,
            reason: "invocation_already_confirmed",
            existingOpId: existingByKey.op_id,
            existingOutcome: existingByKey.effect_outcome,
          };
        }
        return {
          admitted: false,
          reason: "invocation_already_claimed_unknown",
          existingOpId: existingByKey.op_id,
          existingOutcome: existingByKey.effect_outcome,
        };
      }
    }

    // 3. Turn fence check
    const fenced = db
      .prepare(`SELECT 1 FROM agent_fenced_turns WHERE turn_run_id = ?`)
      .get(params.turnRunId);
    if (fenced) {
      return { admitted: false, reason: "turn_fenced" };
    }

    // 4. Ensure inventory row exists WITHOUT resetting next_invocation_seq / has_ended_unknown / sealed (L674)
    db.prepare(
      `INSERT INTO agent_turn_effect_inventory(
        turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at
      ) VALUES (?, 1, 0, 0, 0, ?)
      ON CONFLICT(turn_run_id) DO NOTHING`,
    ).run(params.turnRunId, params.now);

    const inv = db
      .prepare(
        `SELECT next_invocation_seq, has_ended_unknown, sealed
         FROM agent_turn_effect_inventory
         WHERE turn_run_id = ?`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(params.turnRunId) as {
      next_invocation_seq: number;
      has_ended_unknown: number;
      sealed: number;
    };
    if (inv.sealed === 1) {
      return { admitted: false, reason: "inventory_sealed" };
    }
    if (inv.has_ended_unknown === 1) {
      return { admitted: false, reason: "turn_ended_unknown" };
    }

    // 5. Contributor set completeness & cancellation check (W7 / W10 / W10b)
    if (params.entryIds.length === 0 || params.entryIds.length !== params.rootEntryIds.length) {
      return { admitted: false, reason: "invalid_contributor_set" };
    }
    if (params.frozenContextEntryIds) {
      const expected = [...new Set(params.frozenContextEntryIds)].toSorted().join(",");
      const actual = [...new Set(params.entryIds)].toSorted().join(",");
      if (expected !== actual) {
        return { admitted: false, reason: "invalid_contributor_set" };
      }
    }
    const entryPlaceholders = params.entryIds.map(() => "?").join(", ");
    const cancelled = db
      .prepare(
        `SELECT 1 FROM agent_delivery_adoptions
         WHERE entry_id IN (${entryPlaceholders})
           AND dispatch_state IN ('cancelled_by_owner', 'fenced_reset_rule_a', 'fenced_session_deleted')`,
      )
      .get(...params.entryIds);
    if (cancelled) {
      return { admitted: false, reason: "contributor_cancelled" };
    }

    // 6. Release Rule: any inherited (o.turn_run_id != current) registered_unknown op without an
    //    unconsumed, unrevoked accepted_risk grant bound to (pending_action_id, payload_digest_sha256)
    const rootPlaceholders = params.rootEntryIds.map(() => "?").join(", ");
    const inheritedUnknowns = db
      .prepare(
        `SELECT DISTINCT o.op_id
         FROM agent_effect_operations o
         JOIN agent_effect_operation_entries e ON e.op_id = o.op_id
         WHERE e.root_entry_id IN (${rootPlaceholders})
           AND o.turn_run_id != ?
           AND o.effect_outcome = 'registered_unknown'`,
      )
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .all(...params.rootEntryIds, params.turnRunId) as Array<{ op_id: string }>;

    const decisionsToConsume: string[] = [];
    for (const unk of inheritedUnknowns) {
      const grant = params.pendingActionId
        ? (db
            .prepare(
              `SELECT decision_id
               FROM agent_effect_risk_decisions
               WHERE op_id = ?
                 AND decision = 'accepted_risk'
                 AND consumed_by_op_id IS NULL
                 AND revoked_by_decision_id IS NULL
                 AND for_pending_action_id = ?
                 AND for_payload_digest_sha256 = ?
               ORDER BY created_at ASC
               LIMIT 1`,
            )
            // SAFETY: SQLite prepared statement projection matches the declared column list.
            .get(unk.op_id, params.pendingActionId, params.payloadDigestSha256) as
            | { decision_id: string }
            | undefined)
        : undefined;
      if (!grant) {
        const pendingActionId = params.pendingActionId ?? `pa-${crypto.randomUUID()}`;
        db.prepare(
          `INSERT INTO agent_pending_blocked_actions(
            pending_action_id, turn_run_id, entry_id, effect_kind, conflict_scope_key,
            payload_digest_sha256, affected_entries_json, private_payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(pending_action_id) DO NOTHING`,
        ).run(
          pendingActionId,
          params.turnRunId,
          params.entryIds[0] ?? "",
          params.effectKind,
          params.conflictScopeKey,
          params.payloadDigestSha256,
          JSON.stringify(params.entryIds),
          params.payloadJson,
          params.now,
        );
        return {
          admitted: false,
          reason: "blocked_by_inherited_unknown",
          pendingActionId,
        };
      }
      decisionsToConsume.push(grant.decision_id);
    }

    // 7. Allocate runner-assigned monotonic (turn_run_id, seq) and commit claim BEFORE issue!
    const seq = inv.next_invocation_seq;
    const invocationKey = `${params.turnRunId}:${seq}`;
    const opId = params.opId ?? `op-${crypto.randomUUID()}`;
    db.prepare(
      `UPDATE agent_turn_effect_inventory
       SET next_invocation_seq = next_invocation_seq + 1, updated_at = ?
       WHERE turn_run_id = ?`,
    ).run(params.now, params.turnRunId);

    db.prepare(
      `INSERT INTO agent_effect_operations(
        op_id, invocation_key, pending_action_id, turn_run_id, effect_kind,
        conflict_scope_key, payload_digest_sha256, egress_idempotency_key,
        in_flight_active, effect_outcome, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'registered_unknown', ?, ?)`,
    ).run(
      opId,
      invocationKey,
      params.pendingActionId ?? null,
      params.turnRunId,
      params.effectKind,
      params.conflictScopeKey,
      params.payloadDigestSha256,
      params.egressIdempotencyKey ?? null,
      params.now,
      params.now,
    );

    const insertEntry = db.prepare(
      `INSERT INTO agent_effect_operation_entries(op_id, root_entry_id, entry_id)
       VALUES (?, ?, ?)`,
    );
    for (let i = 0; i < params.entryIds.length; i++) {
      insertEntry.run(opId, params.rootEntryIds[i] ?? "", params.entryIds[i] ?? "");
    }

    // Atomically consume ALL matching grants (changes === 1 for each, else throw & rollback!)
    const consumeStmt = db.prepare(
      `UPDATE agent_effect_risk_decisions
       SET consumed_by_op_id = ?
       WHERE decision_id = ? AND consumed_by_op_id IS NULL AND revoked_by_decision_id IS NULL`,
    );
    for (const decisionId of decisionsToConsume) {
      const res = consumeStmt.run(opId, decisionId);
      if (res.changes !== 1) {
        throw new Error(`Failed to atomically consume risk decision ${decisionId}`);
      }
    }

    return {
      admitted: true,
      opId,
      invocationKey,
      consumedDecisionIds: decisionsToConsume,
    };
  });
}

export function recordContinuationEffectOutcome(
  db: DatabaseSync,
  params: {
    opId: string;
    outcome: Exclude<ContinuationEffectOutcome, "registered_unknown">;
    now: number;
  },
): boolean {
  return runSqliteImmediateTransactionSync(db, () => {
    const res = db
      .prepare(
        `UPDATE agent_effect_operations
         SET effect_outcome = ?, in_flight_active = 0, updated_at = ?
         WHERE op_id = ?`,
      )
      .run(params.outcome, params.now, params.opId);
    return res.changes === 1;
  });
}

/** @internal Directly tested helper for continuation action contributors. */
export function buildContinuationActionContributors(params: {
  contextKind: "shared_turn" | "isolated_subturn";
  adoptedTurnEntryIds: readonly string[];
  requestedEntryIds?: readonly string[];
  isolatedEntryIds?: readonly string[];
}): string[] {
  const adopted = [...new Set(params.adoptedTurnEntryIds)];
  if (adopted.length === 0) {
    throw new Error("Continuation action requires at least one adopted contributor");
  }
  if (params.contextKind === "shared_turn") {
    if (params.requestedEntryIds) {
      const requestedSet = new Set(params.requestedEntryIds);
      for (const id of adopted) {
        if (!requestedSet.has(id)) {
          throw new Error(
            `Shared-turn action cannot omit adopted contributor ${id} at construction`,
          );
        }
      }
    }
    return adopted;
  }
  const isolated = [...new Set(params.isolatedEntryIds ?? [])];
  if (isolated.length === 0) {
    throw new Error("Isolated subturn requires at least one contributor");
  }
  const adoptedSet = new Set(adopted);
  for (const id of isolated) {
    if (!adoptedSet.has(id)) {
      throw new Error(`Isolated subturn contributor ${id} is not in the adopted member set`);
    }
  }
  return isolated;
}

export function recordContinuationEffectTimeoutBarrier(
  db: DatabaseSync,
  params: {
    opId: string;
    turnRunId?: string;
    now: number;
  },
): { barrierSet: boolean } {
  return runSqliteImmediateTransactionSync(db, () => {
    const opRow = db
      .prepare(`SELECT turn_run_id FROM agent_effect_operations WHERE op_id = ?`)
      // SAFETY: SQLite prepared statement projection matches the declared column list.
      .get(params.opId) as { turn_run_id: string } | undefined;
    if (!opRow) {
      return { barrierSet: false };
    }
    const updated = db
      .prepare(
        `UPDATE agent_effect_operations
         SET in_flight_active = 0, updated_at = ?
         WHERE op_id = ? AND in_flight_active = 1 AND effect_outcome = 'registered_unknown'`,
      )
      .run(params.now, params.opId);
    if (updated.changes !== 1) {
      return { barrierSet: false };
    }
    db.prepare(
      `UPDATE agent_turn_effect_inventory
       SET has_ended_unknown = 1, updated_at = ?
       WHERE turn_run_id = ?`,
    ).run(params.now, opRow.turn_run_id);
    return { barrierSet: true };
  });
}

/** @internal Directly tested wrapper around claim/complete/barrier. */
export async function executeGuardedContinuationEffect<T>(
  db: DatabaseSync,
  params: {
    opId?: string;
    turnRunId: string;
    entryIds: readonly string[];
    rootEntryIds: readonly string[];
    frozenContextEntryIds?: readonly string[];
    effectKind: ContinuationEffectKind;
    conflictScopeKey: string;
    payload: unknown;
    egressIdempotencyKey?: string | null;
    existingInvocationKey?: string | null;
    pendingActionId?: string | null;
    now: number;
  },
  runEffect: (claim: { opId: string; invocationKey: string }) => Promise<{
    outcome: ContinuationEffectOutcome;
    value?: T;
  }>,
): Promise<
  | {
      admitted: true;
      opId: string;
      invocationKey: string;
      outcome: ContinuationEffectOutcome;
      value?: T;
    }
  | {
      admitted: false;
      reason: Extract<ClaimContinuationEffectResult, { admitted: false }>["reason"];
      existingOpId?: string;
      existingOutcome?: ContinuationEffectOutcome;
      pendingActionId?: string;
    }
> {
  const payloadJson =
    typeof params.payload === "string" ? params.payload : JSON.stringify(params.payload);
  const payloadDigestSha256 = computeEffectPayloadDigest(payloadJson);

  const claim = claimContinuationEffectOperation(db, {
    opId: params.opId,
    turnRunId: params.turnRunId,
    entryIds: params.entryIds,
    rootEntryIds: params.rootEntryIds,
    frozenContextEntryIds: params.frozenContextEntryIds,
    effectKind: params.effectKind,
    conflictScopeKey: params.conflictScopeKey,
    payloadDigestSha256,
    payloadJson,
    egressIdempotencyKey: params.egressIdempotencyKey,
    existingInvocationKey: params.existingInvocationKey,
    pendingActionId: params.pendingActionId,
    now: params.now,
  });

  if (!claim.admitted) {
    return claim;
  }

  const result = await runEffect({ opId: claim.opId, invocationKey: claim.invocationKey });
  if (result.outcome !== "registered_unknown") {
    recordContinuationEffectOutcome(db, {
      opId: claim.opId,
      outcome: result.outcome,
      now: Date.now(),
    });
  }
  return {
    admitted: true,
    opId: claim.opId,
    invocationKey: claim.invocationKey,
    outcome: result.outcome,
    value: result.value,
  };
}
