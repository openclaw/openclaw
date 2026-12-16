import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
  executeGuardedContinuationEffect,
  recordContinuationEffectOutcome,
} from "./continuation-effect-ledger.js";
import {
  disposeContinuationOperation,
  reelectInterruptedObligation,
  reenterApprovedPendingAction,
} from "./continuation-owner-decisions.js";
import { closeOpenClawAgentDatabasesForTest } from "./openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function seedAdoption(
  db: DatabaseSync,
  entryId: string,
  rootId: string,
  turnId: string,
  now: number,
  principalId: string | null = "owner-A",
): void {
  db.prepare(
    `INSERT INTO agent_delivery_adoptions(
      entry_id, root_entry_id, source_record_id, origin_summary_json,
      adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
      execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
      agent_id, session_key, owner_lineage_id, recovery_principal_id,
      authority_epoch, adopted_session_id, adopted_lifecycle_revision,
      adopted_recipient_epoch, dispatch_target_session_id,
      dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
      transcript_event_seq, dispatch_state, adopted_at, updated_at
    ) VALUES (?, ?, ?, '{}', ?, ?, 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', ?, 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
  ).run(entryId, rootId, `src-${entryId}`, turnId, turnId, principalId, now, now);
}

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("Class A Tier 5: owner decision and proposal replay", () => {
  it("W3_disposition_does_not_change_evidence", () => {
    const stateDir = makeTempDir("oc-tier5-w3-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "e3_old", "r3", "T3_OLD", now, "owner-A");
    claimContinuationEffectOperation(db, {
      opId: "op3_old",
      turnRunId: "T3_OLD",
      entryIds: ["e3_old"],
      rootEntryIds: ["r3"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:3",
      payloadDigestSha256: computeEffectPayloadDigest({ text: "orig" }),
      payloadJson: '{"text":"orig"}',
      now,
    });
    seedAdoption(db, "e3_new", "r3", "T3_NEW", now + 5, "owner-A");

    // Unauthorized occupant B cannot dispose!
    expect(() =>
      disposeContinuationOperation(db, {
        opId: "op3_old",
        decision: "abandoned",
        auth: { callerPrincipalId: "occupant-B" },
        now: now + 10,
      }),
    ).toThrow(/Unauthorized/);

    // Authorized owner-A abandons -> effect_outcome stays IMMUTABLE 'registered_unknown'!
    disposeContinuationOperation(db, {
      opId: "op3_old",
      decision: "abandoned",
      auth: { callerPrincipalId: "owner-A" },
      now: now + 10,
    });
    const outcome = (
      db
        .prepare(`SELECT effect_outcome FROM agent_effect_operations WHERE op_id = 'op3_old'`)
        .get() as {
        effect_outcome: string;
      }
    ).effect_outcome;
    expect(outcome).toBe("registered_unknown");
  });

  it("W6_one_acceptance_one_action", async () => {
    const stateDir = makeTempDir("oc-tier5-w6-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "e6_old", "r6", "T6_OLD", now);
    claimContinuationEffectOperation(db, {
      opId: "op6_old",
      turnRunId: "T6_OLD",
      entryIds: ["e6_old"],
      rootEntryIds: ["r6"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:6",
      payloadDigestSha256: computeEffectPayloadDigest({ text: "orig" }),
      payloadJson: '{"text":"orig"}',
      now,
    });
    seedAdoption(db, "e6_new", "r6", "T6_NEW", now + 5);

    const transportSpy = vi.fn(async () => undefined);
    const blocked = await executeGuardedContinuationEffect(
      db,
      {
        turnRunId: "T6_NEW",
        entryIds: ["e6_new"],
        rootEntryIds: ["r6"],
        effectKind: "channel_egress",
        conflictScopeKey: "chan:6",
        payload: { text: "post X" },
        now: now + 10,
      },
      async () => {
        await transportSpy();
        return { outcome: "confirmed_succeeded" as const };
      },
    );
    expect(blocked.admitted).toBe(false);
    expect(transportSpy).toHaveBeenCalledTimes(0);

    // Owner accepts risk for exact pendingActionId X
    if (blocked.admitted) {
      throw new Error("expected blocked");
    }
    disposeContinuationOperation(db, {
      opId: "op6_old",
      decision: "accepted_risk",
      forPendingActionId: blocked.pendingActionId!,
      auth: { callerPrincipalId: "owner-A" },
      now: now + 15,
    });

    // Exact approved proposal X succeeds once!
    const admitted = reenterApprovedPendingAction(db, {
      pendingActionId: blocked.pendingActionId!,
      rootEntryIds: ["r6"],
      now: now + 20,
    });
    expect(admitted.admitted).toBe(true);

    // Unrelated new write under the same root -> BLOCKED (0 calls)!
    const unrelated = await executeGuardedContinuationEffect(
      db,
      {
        turnRunId: "T6_NEW",
        entryIds: ["e6_new"],
        rootEntryIds: ["r6"],
        effectKind: "tool",
        conflictScopeKey: "tool:other",
        payload: { other: true },
        now: now + 25,
      },
      async () => {
        await transportSpy();
        return { outcome: "confirmed_succeeded" as const };
      },
    );
    expect(unrelated.admitted).toBe(false);
    expect(transportSpy).toHaveBeenCalledTimes(0);
  });

  it("W6b_consume_all_then_reconcile_one", () => {
    const stateDir = makeTempDir("oc-tier5-w6b-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "e6b_old", "r6b", "T6B_OLD", now);
    claimContinuationEffectOperation(db, {
      opId: "op6b_1",
      turnRunId: "T6B_OLD",
      entryIds: ["e6b_old"],
      rootEntryIds: ["r6b"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:6b",
      payloadDigestSha256: computeEffectPayloadDigest({ n: 1 }),
      payloadJson: '{"n":1}',
      now,
    });
    claimContinuationEffectOperation(db, {
      opId: "op6b_2",
      turnRunId: "T6B_OLD",
      entryIds: ["e6b_old"],
      rootEntryIds: ["r6b"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:6b",
      payloadDigestSha256: computeEffectPayloadDigest({ n: 2 }),
      payloadJson: '{"n":2}',
      now,
    });
    seedAdoption(db, "e6b_new", "r6b", "T6B_NEW", now + 5);

    const blocked = claimContinuationEffectOperation(db, {
      turnRunId: "T6B_NEW",
      entryIds: ["e6b_new"],
      rootEntryIds: ["r6b"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:6b",
      payloadDigestSha256: computeEffectPayloadDigest('{"n":3}'),
      payloadJson: '{"n":3}',
      now: now + 10,
    });
    expect(blocked.admitted).toBe(false);
    if (blocked.admitted) {
      throw new Error("expected blocked");
    }
    const paId = blocked.pendingActionId!;

    // Grant for BOTH op6b_1 and op6b_2
    disposeContinuationOperation(db, {
      opId: "op6b_1",
      decision: "accepted_risk",
      forPendingActionId: paId,
      auth: { callerPrincipalId: "owner-A" },
      now: now + 15,
    });
    disposeContinuationOperation(db, {
      opId: "op6b_2",
      decision: "accepted_risk",
      forPendingActionId: paId,
      auth: { callerPrincipalId: "owner-A" },
      now: now + 16,
    });

    const admitted = reenterApprovedPendingAction(db, {
      pendingActionId: paId,
      rootEntryIds: ["r6b"],
      now: now + 20,
    });
    expect(admitted.admitted).toBe(true);
    if (!admitted.admitted) {
      throw new Error("expected admitted");
    }

    // Inverse receipt proves BOTH grants consumed atomically by admitted.opId!
    const consumedCount = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM agent_effect_risk_decisions WHERE consumed_by_op_id = ?`,
        )
        .get(admitted.opId) as { c: number }
    ).c;
    expect(consumedCount).toBe(2);

    // Reconcile op6b_1 while op6b_2 stays unknown -> fresh write MUST BE BLOCKED (no leftover grant 2)!
    recordContinuationEffectOutcome(db, {
      opId: "op6b_1",
      outcome: "confirmed_succeeded",
      now: now + 25,
    });
    const nextBlocked = claimContinuationEffectOperation(db, {
      turnRunId: "T6B_NEW",
      entryIds: ["e6b_new"],
      rootEntryIds: ["r6b"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:6b",
      payloadDigestSha256: computeEffectPayloadDigest('{"n":4}'),
      payloadJson: '{"n":4}',
      now: now + 30,
    });
    expect(nextBlocked.admitted).toBe(false);
  });

  it("W6c_same_target_different_action_or_bytes", () => {
    const stateDir = makeTempDir("oc-tier5-w6c-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "e6c_old", "r6c", "T6C_OLD", now);
    claimContinuationEffectOperation(db, {
      opId: "op6c_old",
      turnRunId: "T6C_OLD",
      entryIds: ["e6c_old"],
      rootEntryIds: ["r6c"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:same",
      payloadDigestSha256: computeEffectPayloadDigest('{"v":1}'),
      payloadJson: '{"v":1}',
      now,
    });
    seedAdoption(db, "e6c_new", "r6c", "T6C_NEW", now + 5);

    const blockedX = claimContinuationEffectOperation(db, {
      turnRunId: "T6C_NEW",
      entryIds: ["e6c_new"],
      rootEntryIds: ["r6c"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:same",
      payloadDigestSha256: computeEffectPayloadDigest('{"v":"X"}'),
      payloadJson: '{"v":"X"}',
      now: now + 10,
    });
    expect(blockedX.admitted).toBe(false);
    if (blockedX.admitted) {
      throw new Error("expected blockedX");
    }
    disposeContinuationOperation(db, {
      opId: "op6c_old",
      decision: "accepted_risk",
      forPendingActionId: blockedX.pendingActionId!,
      auth: { callerPrincipalId: "owner-A" },
      now: now + 15,
    });

    // Different write Y on the SAME target -> BLOCKED!
    const writeY = claimContinuationEffectOperation(db, {
      turnRunId: "T6C_NEW",
      entryIds: ["e6c_new"],
      rootEntryIds: ["r6c"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:same",
      payloadDigestSha256: computeEffectPayloadDigest('{"v":"Y"}'),
      payloadJson: '{"v":"Y"}',
      now: now + 20,
    });
    expect(writeY.admitted).toBe(false);

    // Same pendingActionId X with changed bytes -> BLOCKED!
    const changedBytes = claimContinuationEffectOperation(db, {
      turnRunId: "T6C_NEW",
      entryIds: ["e6c_new"],
      rootEntryIds: ["r6c"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:same",
      payloadDigestSha256: computeEffectPayloadDigest('{"v":"X-tampered"}'),
      payloadJson: '{"v":"X-tampered"}',
      pendingActionId: blockedX.pendingActionId!,
      now: now + 25,
    });
    expect(changedBytes.admitted).toBe(false);
    if (!changedBytes.admitted) {
      expect(changedBytes.reason).toBe("pending_action_digest_mismatch");
    }
  });

  it("abandon_before_consume", () => {
    const stateDir = makeTempDir("oc-tier5-ab-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "eAb_old", "rAb", "TAB_OLD", now);
    claimContinuationEffectOperation(db, {
      opId: "opAb",
      turnRunId: "TAB_OLD",
      entryIds: ["eAb_old"],
      rootEntryIds: ["rAb"],
      effectKind: "tool",
      conflictScopeKey: "t:ab",
      payloadDigestSha256: computeEffectPayloadDigest('{"a":1}'),
      payloadJson: '{"a":1}',
      now,
    });
    seedAdoption(db, "eAb_new", "rAb", "TAB_NEW", now + 5);

    const blocked = claimContinuationEffectOperation(db, {
      turnRunId: "TAB_NEW",
      entryIds: ["eAb_new"],
      rootEntryIds: ["rAb"],
      effectKind: "tool",
      conflictScopeKey: "t:ab",
      payloadDigestSha256: computeEffectPayloadDigest('{"a":2}'),
      payloadJson: '{"a":2}',
      now: now + 10,
    });
    expect(blocked.admitted).toBe(false);
    if (blocked.admitted) {
      throw new Error("expected blocked");
    }
    const paId = blocked.pendingActionId!;

    // Grant accept-risk -> then owner appends ABANDON BEFORE consume -> revokes grant & refuses admission!
    disposeContinuationOperation(db, {
      opId: "opAb",
      decision: "accepted_risk",
      forPendingActionId: paId,
      auth: { callerPrincipalId: "owner-A" },
      now: now + 15,
    });
    const ab = disposeContinuationOperation(db, {
      opId: "opAb",
      decision: "abandoned",
      auth: { callerPrincipalId: "owner-A" },
      now: now + 16,
    });
    expect(ab.revokedCount).toBe(1);

    const refused = reenterApprovedPendingAction(db, {
      pendingActionId: paId,
      rootEntryIds: ["rAb"],
      now: now + 20,
    });
    expect(refused.admitted).toBe(false);
  });

  it("W11_reload_exact_proposal_verify_digest", () => {
    const stateDir = makeTempDir("oc-tier5-w11-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "e11_old", "r11", "T11_OLD", now);
    claimContinuationEffectOperation(db, {
      opId: "op11_old",
      turnRunId: "T11_OLD",
      entryIds: ["e11_old"],
      rootEntryIds: ["r11"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:11",
      payloadDigestSha256: computeEffectPayloadDigest('{"x":1}'),
      payloadJson: '{"x":1}',
      now,
    });
    seedAdoption(db, "e11_new", "r11", "T11_NEW", now + 5);

    const blocked = claimContinuationEffectOperation(db, {
      turnRunId: "T11_NEW",
      entryIds: ["e11_new"],
      rootEntryIds: ["r11"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:11",
      payloadDigestSha256: computeEffectPayloadDigest('{"x":2}'),
      payloadJson: '{"x":2}',
      now: now + 10,
    });
    if (blocked.admitted) {
      throw new Error("expected blocked");
    }
    const paId = blocked.pendingActionId!;
    disposeContinuationOperation(db, {
      opId: "op11_old",
      decision: "accepted_risk",
      forPendingActionId: paId,
      auth: { callerPrincipalId: "owner-A" },
      now: now + 15,
    });

    // Dead runner's approval NEVER transfers to a fresh election!
    const wrongTurn = reenterApprovedPendingAction(db, {
      pendingActionId: paId,
      expectedTurnRunId: "T11_DIFFERENT_ELECTION",
      rootEntryIds: ["r11"],
      now: now + 16,
    });
    expect(wrongTurn.admitted).toBe(false);

    // Tampered frozen payload fails SHA-256 verification!
    db.prepare(
      `UPDATE agent_pending_blocked_actions SET private_payload_json = '{"x":"tampered"}' WHERE pending_action_id = ?`,
    ).run(paId);
    const tampered = reenterApprovedPendingAction(db, {
      pendingActionId: paId,
      expectedTurnRunId: "T11_NEW",
      rootEntryIds: ["r11"],
      now: now + 17,
    });
    expect(tampered.admitted).toBe(false);
    if (!tampered.admitted) {
      expect(tampered.reason).toBe("pending_action_digest_mismatch");
    }
  });

  it("W11b_replay_after_success_or_prior_reconciliation", () => {
    const stateDir = makeTempDir("oc-tier5-w11b-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "e11b_old", "r11b", "T11B_OLD", now);
    claimContinuationEffectOperation(db, {
      opId: "op11b_old",
      turnRunId: "T11B_OLD",
      entryIds: ["e11b_old"],
      rootEntryIds: ["r11b"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:11b",
      payloadDigestSha256: computeEffectPayloadDigest('{"b":1}'),
      payloadJson: '{"b":1}',
      now,
    });
    seedAdoption(db, "e11b_new", "r11b", "T11B_NEW", now + 5);

    const blocked = claimContinuationEffectOperation(db, {
      turnRunId: "T11B_NEW",
      entryIds: ["e11b_new"],
      rootEntryIds: ["r11b"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:11b",
      payloadDigestSha256: computeEffectPayloadDigest('{"b":2}'),
      payloadJson: '{"b":2}',
      now: now + 10,
    });
    if (blocked.admitted) {
      throw new Error("expected blocked");
    }
    const paId = blocked.pendingActionId!;
    disposeContinuationOperation(db, {
      opId: "op11b_old",
      decision: "accepted_risk",
      forPendingActionId: paId,
      auth: { callerPrincipalId: "owner-A" },
      now: now + 15,
    });

    // First re-entry claims once
    const first = reenterApprovedPendingAction(db, {
      pendingActionId: paId,
      rootEntryIds: ["r11b"],
      now: now + 20,
    });
    expect(first.admitted).toBe(true);
    if (!first.admitted) {
      throw new Error("expected admitted");
    }

    // Claim succeeds AND predecessor reconciles -> replay MUST find existing op without allocating new seq!
    recordContinuationEffectOutcome(db, {
      opId: first.opId,
      outcome: "confirmed_succeeded",
      now: now + 25,
    });
    recordContinuationEffectOutcome(db, {
      opId: "op11b_old",
      outcome: "confirmed_succeeded",
      now: now + 25,
    });
    const seqBefore = (
      db
        .prepare(
          `SELECT next_invocation_seq FROM agent_turn_effect_inventory WHERE turn_run_id = 'T11B_NEW'`,
        )
        .get() as { next_invocation_seq: number }
    ).next_invocation_seq;

    const replay = reenterApprovedPendingAction(db, {
      pendingActionId: paId,
      rootEntryIds: ["r11b"],
      now: now + 30,
    });
    const seqAfter = (
      db
        .prepare(
          `SELECT next_invocation_seq FROM agent_turn_effect_inventory WHERE turn_run_id = 'T11B_NEW'`,
        )
        .get() as { next_invocation_seq: number }
    ).next_invocation_seq;

    expect(replay.admitted).toBe(false);
    if (!replay.admitted) {
      expect(replay.reason).toBe("pending_action_already_claimed");
      expect(replay.existingOpId).toBe(first.opId);
      expect(replay.existingOutcome).toBe("confirmed_succeeded");
    }
    expect(seqAfter).toBe(seqBefore);
  });

  it("W11c_direct_and_ordinary_share_claim", () => {
    const stateDir = makeTempDir("oc-tier5-w11c-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "e11c_old", "r11c", "T11C_OLD", now);
    claimContinuationEffectOperation(db, {
      opId: "op11c_old",
      turnRunId: "T11C_OLD",
      entryIds: ["e11c_old"],
      rootEntryIds: ["r11c"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:11c",
      payloadDigestSha256: computeEffectPayloadDigest('{"c":1}'),
      payloadJson: '{"c":1}',
      now,
    });
    seedAdoption(db, "e11c_new", "r11c", "T11C_NEW", now + 5);

    const blocked = claimContinuationEffectOperation(db, {
      turnRunId: "T11C_NEW",
      entryIds: ["e11c_new"],
      rootEntryIds: ["r11c"],
      effectKind: "channel_egress",
      conflictScopeKey: "chan:11c",
      payloadDigestSha256: computeEffectPayloadDigest('{"c":2}'),
      payloadJson: '{"c":2}',
      now: now + 10,
    });
    if (blocked.admitted) {
      throw new Error("expected blocked");
    }
    const paId = blocked.pendingActionId!;
    disposeContinuationOperation(db, {
      opId: "op11c_old",
      decision: "accepted_risk",
      forPendingActionId: paId,
      auth: { callerPrincipalId: "owner-A" },
      now: now + 15,
    });

    // Direct non-transcript entry claims first -> ordinary replay finds the EXACT same claim (1 op total)!
    const directFirst = reenterApprovedPendingAction(db, {
      pendingActionId: paId,
      rootEntryIds: ["r11c"],
      route: "direct_non_transcript",
      now: now + 20,
    });
    expect(directFirst.admitted).toBe(true);
    if (!directFirst.admitted) {
      throw new Error("expected admitted");
    }

    const ordinaryReplay = reenterApprovedPendingAction(db, {
      pendingActionId: paId,
      rootEntryIds: ["r11c"],
      route: "ordinary",
      now: now + 25,
    });
    expect(ordinaryReplay.admitted).toBe(false);
    if (!ordinaryReplay.admitted) {
      expect(ordinaryReplay.reason).toBe("pending_action_already_claimed");
      expect(ordinaryReplay.existingOpId).toBe(directFirst.opId);
    }

    const opCount = (
      db
        .prepare(`SELECT COUNT(*) AS c FROM agent_effect_operations WHERE pending_action_id = ?`)
        .get(paId) as { c: number }
    ).c;
    expect(opCount).toBe(1);

    // 3-branch re-election CAS check
    db.prepare(
      `INSERT INTO agent_interrupted_obligations(
        entry_id, source_record_id, origin_summary_json, turn_run_id, agent_id, session_key,
        owner_lineage_id, recovery_principal_id, authority_epoch, last_proven_stage,
        known_effects_json, disposition, created_at, updated_at
      ) VALUES ('e11c_old', 'src', '{}', 'T11C_OLD', 'main', 'agent:main:main', 'lin-1', 'owner-A', 1, 'egress_pending', '{}', 'open_interrupted', ?, ?)`,
    ).run(now, now);
    const re1 = reelectInterruptedObligation(db, {
      entryId: "e11c_old",
      auth: { callerPrincipalId: "owner-A" },
      now: now + 30,
    });
    expect(re1.status).toBe("re_elected");
    const re2 = reelectInterruptedObligation(db, {
      entryId: "e11c_old",
      auth: { callerPrincipalId: "owner-A" },
      now: now + 31,
    });
    expect(re2.status).toBe("already_re_elected");
    expect(re2.replacementEntryId).toBe(re1.replacementEntryId);
  });
});
