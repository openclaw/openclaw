import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  claimContinuationEffectOperation,
  computeEffectPayloadDigest,
  recordContinuationEffectOutcome,
} from "../../state/continuation-effect-ledger.js";
import { projectDeliveryAdoptionToStateDatabase } from "../../state/continuation-lineage-adoption.js";
import {
  allocateGatewayContinuationBootEpoch,
  beginContinuationBootFenceGate,
  completeContinuationBootFenceGate,
  decideContinuationMemberTerminalState,
  deriveEmbeddedRunTerminalOutcome,
  runAgentContinuationCustodyBoot,
  sealContinuationTurnInventory,
  settleAdoptedContinuationTurnOnFinish,
  waitForContinuationBootFenceReady,
} from "../../state/continuation-settlement-boot.js";
import { closeOpenClawAgentDatabasesForTest } from "../../state/openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "../../state/openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "../../state/openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { runGatewayAgentContinuationCustodyBoot } from "./custody-boot.js";

const execFileAsync = promisify(execFile);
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
  dispatchState = "uncertain",
  bootEpoch = 1,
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
    ) VALUES (?, ?, ?, '{}', ?, ?, 1, ?, 1, 1, 'main', 'agent:main:main', 'lin-1', 'p-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, ?, ?, ?)`,
  ).run(entryId, rootId, `src-${entryId}`, turnId, turnId, bootEpoch, dispatchState, now, now);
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

describe("Class A Tier 4: settlement and boot", () => {
  it("W4_terminal_requires_seal_count_and_member_evidence", () => {
    const stateDir = makeTempDir("oc-tier4-w4-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();

    seedAdoption(db, "eA", "rA", "T4", now);
    seedAdoption(db, "eB", "rB", "T4", now);
    seedAdoption(db, "eSilent", "rSil", "T4", now);
    seedAdoption(db, "eFail", "rFail", "T4", now);

    // Claim 3 ops (eA ok, eB unknown, eFail confirmed_failed)
    claimContinuationEffectOperation(db, {
      opId: "opA",
      turnRunId: "T4",
      entryIds: ["eA"],
      rootEntryIds: ["rA"],
      effectKind: "tool",
      conflictScopeKey: "t:a",
      payloadDigestSha256: computeEffectPayloadDigest({ a: 1 }),
      payloadJson: '{"a":1}',
      now,
    });
    recordContinuationEffectOutcome(db, {
      opId: "opA",
      outcome: "confirmed_succeeded",
      now: now + 1,
    });

    claimContinuationEffectOperation(db, {
      opId: "opB",
      turnRunId: "T4",
      entryIds: ["eB"],
      rootEntryIds: ["rB"],
      effectKind: "tool",
      conflictScopeKey: "t:b",
      payloadDigestSha256: computeEffectPayloadDigest({ b: 1 }),
      payloadJson: '{"b":1}',
      now,
    });

    claimContinuationEffectOperation(db, {
      opId: "opF",
      turnRunId: "T4",
      entryIds: ["eFail"],
      rootEntryIds: ["rFail"],
      effectKind: "tool",
      conflictScopeKey: "t:f",
      payloadDigestSha256: computeEffectPayloadDigest({ f: 1 }),
      payloadJson: '{"f":1}',
      now,
    });
    recordContinuationEffectOutcome(db, { opId: "opF", outcome: "confirmed_failed", now: now + 1 });

    // Unsealed -> ALL stay interrupted_open even with runTerminal=true!
    expect(
      decideContinuationMemberTerminalState(db, {
        turnRunId: "T4",
        entryId: "eA",
        runTerminal: true,
      }),
    ).toBe("interrupted_open");

    // Seal with explicit silent member (`not_required`) and exact count = 4
    sealContinuationTurnInventory(db, {
      turnRunId: "T4",
      silentMembers: [{ entryId: "eSilent", rootEntryId: "rSil" }],
      now: now + 2,
    });

    // Missing runTerminal marker -> interrupted_open even when sealed + confirmed_succeeded!
    expect(
      decideContinuationMemberTerminalState(db, {
        turnRunId: "T4",
        entryId: "eA",
        runTerminal: false,
      }),
    ).toBe("interrupted_open");

    // With runTerminal = true + sealed + count matched:
    expect(
      decideContinuationMemberTerminalState(db, {
        turnRunId: "T4",
        entryId: "eA",
        runTerminal: true,
      }),
    ).toBe("sent_completed");
    expect(
      decideContinuationMemberTerminalState(db, {
        turnRunId: "T4",
        entryId: "eSilent",
        runTerminal: true,
      }),
    ).toBe("sent_completed");
    expect(
      decideContinuationMemberTerminalState(db, {
        turnRunId: "T4",
        entryId: "eFail",
        runTerminal: true,
      }),
    ).toBe("sent_failed");
    expect(
      decideContinuationMemberTerminalState(db, {
        turnRunId: "T4",
        entryId: "eB",
        runTerminal: true,
      }),
    ).toBe("interrupted_open");
  });

  it("W9a_fence_then_reconcile_marked_members", async () => {
    const stateDir = makeTempDir("oc-tier4-w9a-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const agentHandle = openOpenClawAgentDatabase({ env, agentId: "main" });
    const agentDbPath = agentHandle.path;
    const now = Date.now();
    closeOpenClawAgentDatabasesForTest();

    // Independent child process crashes after sealing inventory + terminal proof BEFORE writing adoption receipt!
    const crashScript = `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      const now = Number(process.argv[2]);
      const seed = (e, r, st) => db.prepare(\`
        INSERT INTO agent_delivery_adoptions(
          entry_id, root_entry_id, source_record_id, origin_summary_json,
          adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
          execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
          agent_id, session_key, owner_lineage_id, recovery_principal_id,
          authority_epoch, adopted_session_id, adopted_lifecycle_revision,
          adopted_recipient_epoch, dispatch_target_session_id,
          dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
          transcript_event_seq, dispatch_state, adopted_at, updated_at
        ) VALUES (?, ?, ?, '{}', 'T_CRASH', 'T_CRASH', 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'p-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, ?, ?, ?)
      \`).run(e, r, 'src-' + e, st, now, now);
      seed('e_done', 'r1', 'sent_completed');
      seed('e_res', 'r2', 'resolved_by_owner');
      seed('e_can', 'r3', 'cancelled_by_owner');
      seed('e_proved', 'r4', 'uncertain');
      seed('e_unk', 'r5', 'uncertain');
      db.prepare("INSERT INTO agent_turn_effect_inventory(turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at) VALUES ('T_CRASH', 3, 0, 1, 2, ?)").run(now);
      db.prepare("INSERT INTO agent_effect_operations(op_id, invocation_key, pending_action_id, turn_run_id, effect_kind, conflict_scope_key, payload_digest_sha256, egress_idempotency_key, in_flight_active, effect_outcome, created_at, updated_at) VALUES ('op_ok', 'T_CRASH:1', NULL, 'T_CRASH', 'tool', 's:1', 'd1', NULL, 0, 'confirmed_succeeded', ?, ?), ('op_unk', 'T_CRASH:2', NULL, 'T_CRASH', 'tool', 's:2', 'd2', NULL, 1, 'registered_unknown', ?, ?)").run(now, now, now, now);
      db.prepare("INSERT INTO agent_effect_operation_entries(op_id, root_entry_id, entry_id) VALUES ('op_ok', 'r4', 'e_proved'), ('op_unk', 'r5', 'e_unk')").run();
      db.close();
      process.exit(0);
    `;
    await execFileAsync(process.execPath, ["-e", crashScript, agentDbPath, String(now)]);

    // Boot recovery (bootEpoch = 2) runs WITHOUT any state-DB projection!
    const db = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const bootRes = runAgentContinuationCustodyBoot(db, {
      currentBootEpoch: 2,
      hasRunTerminalMarker: (id) => id === "T_CRASH",
      now: now + 100,
    });
    expect(bootRes.fencedTurns).toContain("T_CRASH");

    // Terminal / owner-disposed entries NEVER reopened; proved crash-before-terminal-write completes; unknown opens!
    const stateOf = (id: string) =>
      (
        db
          .prepare(`SELECT dispatch_state FROM agent_delivery_adoptions WHERE entry_id = ?`)
          .get(id) as { dispatch_state: string }
      ).dispatch_state;
    expect(stateOf("e_done")).toBe("sent_completed");
    expect(stateOf("e_res")).toBe("resolved_by_owner");
    expect(stateOf("e_can")).toBe("cancelled_by_owner");
    expect(stateOf("e_proved")).toBe("sent_completed");
    expect(stateOf("e_unk")).toBe("interrupted_open");
  });

  it("W9b_transfer_once_preserve_adopter_and_boot_population", () => {
    const stateDir = makeTempDir("oc-tier4-w9b-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const stateDb = openOpenClawStateDatabase({ env }).db as DatabaseSync;
    const agentDb = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    // Boot 1: ONE durable shared boot epoch allocated for Gateway start 1
    const boot1 = allocateGatewayContinuationBootEpoch(stateDb, now);
    expect(boot1).toBe(1);

    // Mixed batch adopted at boot 1: cancelled A + surviving not_sent B
    seedAdoption(agentDb, "eA_can", "rA", "T0", now, "cancelled_by_owner", boot1);
    seedAdoption(agentDb, "eB_live", "rB", "T0", now, "not_sent", boot1);
    agentDb
      .prepare(
        `INSERT INTO agent_staged_delivery_inputs(entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at)
         VALUES ('eB_live', 'T0', 'main', 'agent:main:main', 'lin-1', '{"msg":"carry me"}', ?)`,
      )
      .run(now);

    // Gateway restart -> Boot 2 allocates ONE shared boot epoch (= 2)
    const boot2 = allocateGatewayContinuationBootEpoch(stateDb, now + 100);
    expect(boot2).toBe(2);

    // Worker 1 in Boot 2 transfers T0 -> T1 (generation 2, boot_epoch 2)
    const w1 = runAgentContinuationCustodyBoot(agentDb, {
      currentBootEpoch: boot2,
      createFreshTurnRunId: () => "T1",
      now: now + 110,
    });
    expect(w1.transferredEntries).toHaveLength(1);
    expect(w1.transferredEntries[0]?.toTurnRunId).toBe("T1");

    // Worker 2 scanning AFTER Worker 1 committed T0 -> T1 in the SAME Boot 2 -> EXCLUDES fresh T1 (0 transferred)!
    const w2 = runAgentContinuationCustodyBoot(agentDb, {
      currentBootEpoch: boot2,
      createFreshTurnRunId: () => "T1_ILLEGAL_DUPLICATE",
      now: now + 120,
    });
    expect(w2.transferredEntries).toHaveLength(0);

    // Post-transfer state: execution_turn_run_id = T1, immutable adopted_turn_run_id = T0, state projection keeps T0!
    projectDeliveryAdoptionToStateDatabase(agentDb, stateDb, "eB_live", now + 130);
    const projected = stateDb
      .prepare(
        `SELECT adopted_by_run_id FROM delivery_adoption_receipts WHERE entry_id = 'eB_live'`,
      )
      .get() as { adopted_by_run_id: string };
    expect(projected.adopted_by_run_id).toBe("T0");

    // Real next restart -> Boot 3 allocates boot epoch = 3 -> cleanly transfers T1 -> T2 and fences T1!
    const boot3 = allocateGatewayContinuationBootEpoch(stateDb, now + 200);
    expect(boot3).toBe(3);
    const w3 = runAgentContinuationCustodyBoot(agentDb, {
      currentBootEpoch: boot3,
      createFreshTurnRunId: () => "T2",
      now: now + 210,
    });
    expect(w3.transferredEntries).toHaveLength(1);
    expect(w3.transferredEntries[0]?.fromTurnRunId).toBe("T1");
    expect(w3.transferredEntries[0]?.toTurnRunId).toBe("T2");
    expect(
      agentDb.prepare(`SELECT 1 FROM agent_fenced_turns WHERE turn_run_id = 'T1'`).get(),
    ).toBeDefined();

    const finalRow = agentDb
      .prepare(
        `SELECT adopted_turn_run_id, execution_turn_run_id, execution_turn_generation, execution_boot_epoch
         FROM agent_delivery_adoptions WHERE entry_id = 'eB_live'`,
      )
      .get() as {
      adopted_turn_run_id: string;
      execution_turn_run_id: string;
      execution_turn_generation: number;
      execution_boot_epoch: number;
    };
    expect(finalRow.adopted_turn_run_id).toBe("T0");
    expect(finalRow.execution_turn_run_id).toBe("T2");
    expect(finalRow.execution_turn_generation).toBe(3);
    expect(finalRow.execution_boot_epoch).toBe(3);
  });

  it("T4_four_real_process_crash_cuts_and_startup_readiness_barrier", async () => {
    const stateDir = makeTempDir("oc-tier4-cuts-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const agentHandle = openOpenClawAgentDatabase({ env, agentId: "main" });
    const agentDbPath = agentHandle.path;
    const now = Date.now();
    closeOpenClawAgentDatabasesForTest();

    // Independent child process writes all 4 crash cuts and exits abruptly:
    // (1) before pre-send CAS (not_sent staged), (2) after CAS/before socket (uncertain, 0 ops),
    // (3) mid-tool (uncertain, registered_unknown op), (4) after terminal evidence/before receipt
    const script = `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      const now = Number(process.argv[2]);
      const seed = (e, r, t, st) => db.prepare(\`
        INSERT INTO agent_delivery_adoptions(
          entry_id, root_entry_id, source_record_id, origin_summary_json,
          adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
          execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
          agent_id, session_key, owner_lineage_id, recovery_principal_id,
          authority_epoch, adopted_session_id, adopted_lifecycle_revision,
          adopted_recipient_epoch, dispatch_target_session_id,
          dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
          transcript_event_seq, dispatch_state, adopted_at, updated_at
        ) VALUES (?, ?, ?, '{}', ?, ?, 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'p-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, ?, ?, ?)
      \`).run(e, r, 'src-' + e, t, t, st, now, now);
      // Cut 1: before pre-send CAS
      seed('cut1_staged', 'rc1', 'T_CUT1', 'not_sent');
      db.prepare("INSERT INTO agent_staged_delivery_inputs(entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at) VALUES ('cut1_staged', 'T_CUT1', 'main', 'agent:main:main', 'lin-1', '{}', ?)").run(now);
      // Cut 2: after CAS / before socket write
      seed('cut2_after_cas', 'rc2', 'T_CUT2', 'uncertain');
      // Cut 3: mid-tool (registered_unknown)
      seed('cut3_mid_tool', 'rc3', 'T_CUT3', 'uncertain');
      db.prepare("INSERT INTO agent_turn_effect_inventory(turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at) VALUES ('T_CUT3', 2, 0, 0, 0, ?)").run(now);
      db.prepare("INSERT INTO agent_effect_operations(op_id, invocation_key, pending_action_id, turn_run_id, effect_kind, conflict_scope_key, payload_digest_sha256, egress_idempotency_key, in_flight_active, effect_outcome, created_at, updated_at) VALUES ('op_c3', 'T_CUT3:1', NULL, 'T_CUT3', 'tool', 't:3', 'd3', NULL, 1, 'registered_unknown', ?, ?)").run(now, now);
      db.prepare("INSERT INTO agent_effect_operation_entries(op_id, root_entry_id, entry_id) VALUES ('op_c3', 'rc3', 'cut3_mid_tool')").run();
      // Cut 4: after terminal evidence / before adoption receipt write
      seed('cut4_after_term', 'rc4', 'T_CUT4', 'uncertain');
      db.prepare("INSERT INTO agent_turn_effect_inventory(turn_run_id, next_invocation_seq, has_ended_unknown, sealed, expected_op_count, updated_at) VALUES ('T_CUT4', 2, 0, 1, 1, ?)").run(now);
      db.prepare("INSERT INTO agent_effect_operations(op_id, invocation_key, pending_action_id, turn_run_id, effect_kind, conflict_scope_key, payload_digest_sha256, egress_idempotency_key, in_flight_active, effect_outcome, created_at, updated_at) VALUES ('op_c4', 'T_CUT4:1', NULL, 'T_CUT4', 'tool', 't:4', 'd4', NULL, 0, 'confirmed_succeeded', ?, ?)").run(now, now);
      db.prepare("INSERT INTO agent_effect_operation_entries(op_id, root_entry_id, entry_id) VALUES ('op_c4', 'rc4', 'cut4_after_term')").run();
      db.close();
      process.exit(0);
    `;
    await execFileAsync(process.execPath, ["-e", script, agentDbPath, String(now)]);

    // Startup readiness barrier: recovered handoff waits until boot fences complete!
    const events: string[] = [];
    beginContinuationBootFenceGate();
    const recoveredHandoff = waitForContinuationBootFenceReady().then(() => {
      events.push("recovered_handoff_released");
    });

    const db = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    runAgentContinuationCustodyBoot(db, {
      currentBootEpoch: 2,
      hasRunTerminalMarker: (id) => id === "T_CUT4",
      now: now + 50,
    });
    events.push("boot_fenced");
    completeContinuationBootFenceGate();
    await recoveredHandoff;
    expect(events).toEqual(["boot_fenced", "recovered_handoff_released"]);

    const stateOf = (id: string) =>
      db
        .prepare(
          `SELECT dispatch_state, execution_boot_epoch FROM agent_delivery_adoptions WHERE entry_id = ?`,
        )
        .get(id) as {
        dispatch_state: string;
        execution_boot_epoch: number;
      };
    expect(stateOf("cut1_staged")).toEqual({ dispatch_state: "not_sent", execution_boot_epoch: 2 });
    expect(stateOf("cut2_after_cas").dispatch_state).toBe("interrupted_open");
    expect(stateOf("cut3_mid_tool").dispatch_state).toBe("interrupted_open");
    expect(stateOf("cut4_after_term").dispatch_state).toBe("sent_completed");
  });

  it("T4_gap1_end_of_turn_settlement_seals_and_settles_members", () => {
    const stateDir = makeTempDir("oc-tier4-gap1-");
    const db = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(db, "e_ok", "r_ok", "T_END", now, "uncertain");
    seedAdoption(db, "e_silent", "r_sil", "T_END", now, "uncertain");
    claimContinuationEffectOperation(db, {
      opId: "op_end_ok",
      turnRunId: "T_END",
      entryIds: ["e_ok"],
      rootEntryIds: ["r_ok"],
      effectKind: "tool",
      conflictScopeKey: "t:end",
      payloadDigestSha256: computeEffectPayloadDigest({ ok: true }),
      payloadJson: '{"ok":true}',
      now,
    });
    recordContinuationEffectOutcome(db, {
      opId: "op_end_ok",
      outcome: "confirmed_succeeded",
      now: now + 1,
    });

    const res = settleAdoptedContinuationTurnOnFinish(db, {
      turnRunId: "T_END",
      runTerminal: true,
      now: now + 2,
    });
    expect(res).toEqual([
      { entryId: "e_ok", nextState: "sent_completed" },
      { entryId: "e_silent", nextState: "sent_completed" },
    ]);
    const inv = db
      .prepare(
        `SELECT sealed, expected_op_count FROM agent_turn_effect_inventory WHERE turn_run_id = 'T_END'`,
      )
      .get() as { sealed: number; expected_op_count: number };
    expect(inv.sealed).toBe(1);
    expect(inv.expected_op_count).toBe(2);
  });

  it("T4_gap2_gap3_gap4_multi_agent_boot_and_fail_closed_on_missing_state_db", async () => {
    // Gap 3: multi-agent boot iterates EVERY agent store (including non-'main' 'research')
    const stateDir = makeTempDir("oc-tier4-multi-agent-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const now = Date.now();
    openOpenClawStateDatabase({ env });
    const researchDb = openOpenClawAgentDatabase({ env, agentId: "research" }).db as DatabaseSync;
    seedAdoption(researchDb, "e_res_staged", "r_res", "T_RES_0", now, "not_sent", 0);
    researchDb
      .prepare(
        `INSERT INTO agent_staged_delivery_inputs(entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at)
         VALUES ('e_res_staged', 'T_RES_0', 'research', 'agent:research:main', 'lin-r', '{}', ?)`,
      )
      .run(now);

    beginContinuationBootFenceGate();
    const bootRes = runGatewayAgentContinuationCustodyBoot(env);
    expect(bootRes.processedAgentIds).toContain("research");
    expect(bootRes.bootEpoch).toBe(1);
    await expect(waitForContinuationBootFenceReady()).resolves.toBeUndefined();
    const afterRes = researchDb
      .prepare(
        `SELECT execution_boot_epoch, execution_turn_generation FROM agent_delivery_adoptions WHERE entry_id = 'e_res_staged'`,
      )
      .get() as { execution_boot_epoch: number; execution_turn_generation: number };
    expect(afterRes.execution_boot_epoch).toBe(1);
    expect(afterRes.execution_turn_generation).toBe(2);

    // Gap 2 & Gap 4: missing state DB while an agent DB has adoptions -> MUST THROW and FAIL CLOSED
    // (rejecting waitForContinuationBootFenceReady so recovered outbound handoff stays held!)
    const missingStateDir = makeTempDir("oc-tier4-missing-state-");
    const missingEnv = { ...process.env, OPENCLAW_STATE_DIR: missingStateDir };
    const orphanAgentDb = openOpenClawAgentDatabase({ env: missingEnv, agentId: "research" })
      .db as DatabaseSync;
    seedAdoption(orphanAgentDb, "e_orphan", "r_orphan", "T_ORPHAN", now, "uncertain", 0);
    closeOpenClawAgentDatabasesForTest();
    closeOpenClawStateDatabaseForTest();
    const missingStatePath = resolveOpenClawStateSqlitePath(missingEnv);
    for (const suffix of ["", "-wal", "-shm"]) {
      fs.rmSync(`${missingStatePath}${suffix}`, { force: true });
    }

    beginContinuationBootFenceGate();
    expect(() => runGatewayAgentContinuationCustodyBoot(missingEnv)).toThrow(
      /Continuation boot held: state database missing/,
    );
    await expect(waitForContinuationBootFenceReady()).rejects.toThrow(
      /Continuation boot held: state database missing/,
    );
    // Reset gate cleanly for subsequent tests
    completeContinuationBootFenceGate();
  });

  it("T4_refinements_a_and_b_error_vs_aborted_run_and_env_selected_agent_dir", () => {
    const stateDir = makeTempDir("oc-tier4-ref-a-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const db = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    // (a1) Resolved-with-error -> sent_failed (NEVER sent_completed!)
    seedAdoption(db, "e_err", "r_err", "T_ERR", now, "uncertain");
    const errOutcome = deriveEmbeddedRunTerminalOutcome({
      meta: { error: { kind: "timeout", message: "provider timeout" } },
    });
    expect(errOutcome).toEqual({ runTerminal: true, terminalError: true });
    const errSettled = settleAdoptedContinuationTurnOnFinish(db, {
      turnRunId: "T_ERR",
      runTerminal: errOutcome.runTerminal,
      terminalError: errOutcome.terminalError,
      now: now + 1,
    });
    expect(errSettled).toEqual([{ entryId: "e_err", nextState: "sent_failed" }]);

    // (a2) Resolved-with-aborted -> interrupted_open!
    seedAdoption(db, "e_abort", "r_abort", "T_ABORT", now, "uncertain");
    const abortOutcome = deriveEmbeddedRunTerminalOutcome({ meta: { aborted: true } });
    expect(abortOutcome).toEqual({ runTerminal: false, terminalError: false });
    const abortSettled = settleAdoptedContinuationTurnOnFinish(db, {
      turnRunId: "T_ABORT",
      runTerminal: abortOutcome.runTerminal,
      terminalError: abortOutcome.terminalError,
      now: now + 2,
    });
    expect(abortSettled).toEqual([{ entryId: "e_abort", nextState: "interrupted_open" }]);

    // (b) Env-selected OPENCLAW_AGENT_DIR outside default stateDir/agents is discovered via readAgentStorePathsFromConfig!
    const customAgentDir = makeTempDir("oc-tier4-env-agent-");
    const envWithAgentDir = {
      ...process.env,
      OPENCLAW_STATE_DIR: stateDir,
      OPENCLAW_AGENT_DIR: customAgentDir,
    };
    openOpenClawStateDatabase({ env: envWithAgentDir });
    const customDbPath = path.join(customAgentDir, "openclaw-agent.sqlite");
    const customDb = openOpenClawAgentDatabase({
      agentId: "custom-env",
      path: customDbPath,
      env: envWithAgentDir,
    }).db as DatabaseSync;
    seedAdoption(customDb, "e_env_staged", "r_env", "T_ENV_0", now, "not_sent", 0);
    customDb
      .prepare(
        `INSERT INTO agent_staged_delivery_inputs(entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at)
         VALUES ('e_env_staged', 'T_ENV_0', 'custom-env', 'agent:custom-env:main', 'lin-e', '{}', ?)`,
      )
      .run(now);

    const bootRes = runGatewayAgentContinuationCustodyBoot(envWithAgentDir);
    expect(bootRes.processedStorePaths).toContain(path.resolve(customDbPath));
    const afterEnv = customDb
      .prepare(
        `SELECT execution_boot_epoch, execution_turn_generation FROM agent_delivery_adoptions WHERE entry_id = 'e_env_staged'`,
      )
      .get() as { execution_boot_epoch: number; execution_turn_generation: number };
    expect(afterEnv.execution_boot_epoch).toBe(1);
    expect(afterEnv.execution_turn_generation).toBe(2);
  });

  it("C13_item2_boot_uses_durable_runTerminal_marker_matching_normal_settlement", () => {
    const stateDir = makeTempDir("oc-c13-item2-terminal-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const db = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    // Seed session_nodes + session_windows so transcript_events FK is satisfied
    db.prepare(
      `INSERT OR IGNORE INTO session_nodes(session_key, current_session_id, entry_json, updated_at)
       VALUES ('agent:main:main', 's-1', '{}', ?)`,
    ).run(now);
    db.prepare(
      `INSERT OR IGNORE INTO session_windows(session_id, session_key, created_at, updated_at)
       VALUES ('s-1', 'agent:main:main', ?, ?)`,
    ).run(now, now);

    // 1. Sealed silent turn WITH durable __openclaw.runTerminal = true in transcript_events
    seedAdoption(db, "e_term_ok", "r_term_ok", "T_TERM_OK", now, "uncertain", 0);
    sealContinuationTurnInventory(db, {
      turnRunId: "T_TERM_OK",
      silentMembers: [{ entryId: "e_term_ok", rootEntryId: "r_term_ok" }],
      now,
    });
    db.prepare(
      `INSERT INTO transcript_events(session_id, seq, event_json, created_at)
       VALUES ('s-1', 1, ?, ?)`,
    ).run(
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          stopReason: "stop",
          __openclaw: { runId: "T_TERM_OK", runTerminal: true },
        },
      }),
      now,
    );

    // 2. No-marker control turn (sealed silent, NO __openclaw.runTerminal marker)
    seedAdoption(db, "e_term_none", "r_term_none", "T_TERM_NONE", now, "uncertain", 0);
    sealContinuationTurnInventory(db, {
      turnRunId: "T_TERM_NONE",
      silentMembers: [{ entryId: "e_term_none", rootEntryId: "r_term_none" }],
      now,
    });

    // Run real boot WITHOUT any test hasRunTerminalMarker callback!
    runAgentContinuationCustodyBoot(db, { currentBootEpoch: 1, now: now + 10 });

    const okState = (
      db
        .prepare(`SELECT dispatch_state FROM agent_delivery_adoptions WHERE entry_id = 'e_term_ok'`)
        .get() as { dispatch_state: string }
    ).dispatch_state;
    const noneState = (
      db
        .prepare(`SELECT dispatch_state FROM agent_delivery_adoptions WHERE entry_id = 'e_term_none'`)
        .get() as { dispatch_state: string }
    ).dispatch_state;
    expect(okState).toBe("sent_completed");
    expect(noneState).toBe("interrupted_open");
  });

  it("C13_item2_boot_preserves_committed_owner_reelection_and_crash_safe_idempotent_enqueue", async () => {
    const { reelectInterruptedObligation } =
      await import("../../state/continuation-owner-decisions.js");
    const stateDir = makeTempDir("oc-c13-item2-reelect-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const stateDb = openOpenClawStateDatabase({ env }).db as DatabaseSync;
    const agentDb = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    seedAdoption(agentDb, "e_reelect_1", "r_reelect_1", "T_REELECT_1", now, "uncertain", 0);
    agentDb
      .prepare(
        `INSERT INTO agent_staged_delivery_inputs(
          entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at
        ) VALUES ('e_reelect_1', 'T_REELECT_1', 'main', 'agent:main:main', 'lin-1', '{"text":"retry me"}', ?)`,
      )
      .run(now);
    // First boot marks it interrupted_open
    runGatewayAgentContinuationCustodyBoot(env);

    // Owner commits re-election CAS, then process crashes BEFORE enqueuing replacement!
    const cas = reelectInterruptedObligation(agentDb, {
      entryId: "e_reelect_1",
      auth: { callerPrincipalId: "p-1", isOperatorAdmin: false },
      now: now + 20,
    });
    expect(cas.status).toBe("re_elected");
    const replacementId = cas.replacementEntryId!;

    // Next real boot MUST:
    // (a) preserve disposition = 're_elected_new_entry' and replacement_entry_id (NEVER overwrite!)
    // (b) keep old adoption resolved_by_owner (NEVER reopen!)
    // (c) idempotently enqueue exact 1 replacement row in delivery_queue_entries!
    runGatewayAgentContinuationCustodyBoot(env);

    const oblig = agentDb
      .prepare(
        `SELECT disposition, replacement_entry_id FROM agent_interrupted_obligations WHERE entry_id = 'e_reelect_1'`,
      )
      .get() as { disposition: string; replacement_entry_id: string | null };
    expect(oblig.disposition).toBe("re_elected_new_entry");
    expect(oblig.replacement_entry_id).toBe(replacementId);

    const oldAdoption = agentDb
      .prepare(`SELECT dispatch_state FROM agent_delivery_adoptions WHERE entry_id = 'e_reelect_1'`)
      .get() as { dispatch_state: string };
    expect(oldAdoption.dispatch_state).toBe("resolved_by_owner");

    const rawRows1 = stateDb
      .prepare(`SELECT entry_json FROM delivery_queue_entries WHERE status = 'pending'`)
      .all() as Array<{ entry_json: string }>;
    const decoded1 = rawRows1.map(
      (r) => JSON.parse(r.entry_json) as { kind?: string; idempotencyKey?: string; text?: string },
    );
    const matched1 = decoded1.filter(
      (e) => e.kind === "systemEvent" && e.idempotencyKey === replacementId,
    );
    expect(matched1).toHaveLength(1);
    expect(matched1[0]?.text).toBe("retry me");

    // Duplicate re-elect + another boot MUST still have exact 1 queued row!
    const dup = reelectInterruptedObligation(agentDb, {
      entryId: "e_reelect_1",
      auth: { callerPrincipalId: "p-1", isOperatorAdmin: false },
      now: now + 30,
    });
    expect(dup.status).toBe("already_re_elected");
    runGatewayAgentContinuationCustodyBoot(env);
    const rawRows2 = stateDb
      .prepare(`SELECT entry_json FROM delivery_queue_entries WHERE status = 'pending'`)
      .all() as Array<{ entry_json: string }>;
    const matched2 = rawRows2
      .map(
        (r) =>
          JSON.parse(r.entry_json) as { kind?: string; idempotencyKey?: string; text?: string },
      )
      .filter((e) => e.kind === "systemEvent" && e.idempotencyKey === replacementId);
    expect(matched2).toHaveLength(1);
  });

  it("C13_item3_persistent_startup_failure_gate_blocks_every_later_pass_phase_a_error_and_second_boot_epoch", async () => {
    const {
      beginContinuationBootFenceGate,
      failContinuationBootFenceGate,
      waitForContinuationBootFenceReady,
    } = await import("../../state/continuation-settlement-boot.js");
    const { runContinuationCustodyBoot } = await import("./custody-boot.js");

    // 1. Failed startup fence MUST keep rejecting on Pass 1, Pass 2, and Pass 3 (never only the first!)
    beginContinuationBootFenceGate();
    failContinuationBootFenceGate(new Error("injected boot classification failure"));
    await expect(waitForContinuationBootFenceReady()).rejects.toThrow(
      /injected boot classification failure/,
    );
    await expect(waitForContinuationBootFenceReady()).rejects.toThrow(
      /injected boot classification failure/,
    );
    await expect(waitForContinuationBootFenceReady()).rejects.toThrow(
      /injected boot classification failure/,
    );

    // 2. Real second Gateway start resets the gate cleanly and allocates boot_epoch 1 -> 2
    const stateDir = makeTempDir("oc-c13-item3-second-boot-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    openOpenClawStateDatabase({ env });
    const agentDb = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();
    seedAdoption(agentDb, "e_boot_twice", "r_boot_twice", "T0", now, "not_sent", 0);
    agentDb
      .prepare(
        `INSERT INTO agent_staged_delivery_inputs(
          entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at
        ) VALUES ('e_boot_twice', 'T0', 'main', 'agent:main:main', 'lin-1', '{}', ?)`,
      )
      .run(now);

    beginContinuationBootFenceGate();
    const boot1 = runGatewayAgentContinuationCustodyBoot(env);
    expect(boot1.bootEpoch).toBe(1);
    await expect(waitForContinuationBootFenceReady()).resolves.toBeUndefined();

    // 3. Phase-A failure inside runContinuationCustodyBoot MUST fail the gate (never strand waiters!)
    beginContinuationBootFenceGate();
    await expect(
      runContinuationCustodyBoot({
        armedAt: now,
        whenSubagentRegistryActivated: async () => {},
        admit: async () => {
          throw new Error("phase-A hydration failure");
        },
      }),
    ).rejects.toThrow(/phase-A hydration failure/);
    await expect(waitForContinuationBootFenceReady()).rejects.toThrow(/phase-A hydration failure/);

    // 4. Real next Gateway start advances boot_epoch 1 -> 2 and transfers T0:boot-1 -> T0:boot-1:boot-2
    beginContinuationBootFenceGate();
    const boot2 = runGatewayAgentContinuationCustodyBoot(env);
    expect(boot2.bootEpoch).toBe(2);
    await expect(waitForContinuationBootFenceReady()).resolves.toBeUndefined();
    const afterBoot2 = agentDb
      .prepare(
        `SELECT execution_boot_epoch, execution_turn_generation FROM agent_delivery_adoptions WHERE entry_id = 'e_boot_twice'`,
      )
      .get() as { execution_boot_epoch: number; execution_turn_generation: number };
    expect(afterBoot2.execution_boot_epoch).toBe(2);
    expect(afterBoot2.execution_turn_generation).toBe(3);
  });

  it("C13_item2_large_session_streaming_scan_from_turn_seq_and_cap_fail_closed", async () => {
    const { readDurableRunTerminalEvidence } =
      await import("../../state/continuation-settlement-boot.js");
    const stateDir = makeTempDir("oc-c13-item2-large-session-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const db = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    db.prepare(
      `INSERT OR IGNORE INTO session_nodes(session_key, current_session_id, entry_json, updated_at)
       VALUES ('agent:main:main', 's-1', '{}', ?)`,
    ).run(now);
    db.prepare(
      `INSERT OR IGNORE INTO session_windows(session_id, session_key, created_at, updated_at)
       VALUES ('s-1', 'agent:main:main', ?, ?)`,
    ).run(now, now);

    // Seed 800 prior transcript rows BEFORE this turn starts (seq 1..800)
    const insertEvent = db.prepare(
      `INSERT INTO transcript_events(session_id, seq, event_json, created_at) VALUES ('s-1', ?, ?, ?)`,
    );
    db.exec("BEGIN");
    for (let i = 1; i <= 800; i++) {
      insertEvent.run(
        i,
        JSON.stringify({ type: "message", message: { role: "assistant", text: `old-${i}` } }),
        now + i,
      );
    }
    // Turn starts at seq 801 and emits its terminal marker at seq 803
    insertEvent.run(
      803,
      JSON.stringify({
        type: "message",
        message: {
          role: "assistant",
          stopReason: "stop",
          __openclaw: { runId: "T_LARGE_OK", runTerminal: true },
        },
      }),
      now + 803,
    );
    db.exec("COMMIT");

    seedAdoption(db, "e_large_ok", "r_large_ok", "T_LARGE_OK", now, "uncertain", 0);
    db.prepare(
      `UPDATE agent_delivery_adoptions SET transcript_event_seq = 801 WHERE entry_id = 'e_large_ok'`,
    ).run();

    // Streaming scan from seq >= 801 finds the marker in 1 row (never loads the 800 prior rows!)
    const found = readDurableRunTerminalEvidence(db, "T_LARGE_OK");
    expect(found.runTerminal).toBe(true);
    expect(found.capHit).toBe(false);
    expect(found.scannedRows).toBe(1);

    // Cap-hit control: turn without marker scanning with maxScanRows=5 hits cap -> unproved -> interrupted_open!
    seedAdoption(db, "e_large_cap", "r_large_cap", "T_LARGE_CAP", now, "uncertain", 0);
    const capped = readDurableRunTerminalEvidence(db, "T_LARGE_CAP", { maxScanRows: 5 });
    expect(capped.runTerminal).toBe(false);
    expect(capped.capHit).toBe(true);
    expect(capped.scannedRows).toBe(5);
  });

  it("C13_item6_split_not_sent_carry_vs_promoted_uncertain_open_interruption", async () => {
    const { promoteAdoptedTurnStagedInputsToUncertain } =
      await import("../../state/continuation-settlement-boot.js");
    const stateDir = makeTempDir("oc-c13-item6-split-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    openOpenClawStateDatabase({ env });
    const db = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    // Case 6(b-i): Crash while positively not_sent (before promotion) -> boot transfers T0 -> T1 once!
    seedAdoption(db, "e_not_sent", "r_ns", "T_NS_0", now, "not_sent", 0);
    db.prepare(
      `INSERT INTO agent_staged_delivery_inputs(
        entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at
      ) VALUES ('e_not_sent', 'T_NS_0', 'main', 'agent:main:main', 'lin-1', '{"text":"carry me"}', ?)`,
    ).run(now);

    // Case 6(b-ii): Promote not_sent -> uncertain BEFORE provider dispatch, then crash -> boot keeps open interruption, 0 transfers!
    seedAdoption(db, "e_promoted", "r_pr", "T_PR_0", now, "not_sent", 0);
    db.prepare(
      `INSERT INTO agent_staged_delivery_inputs(
        entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at
      ) VALUES ('e_promoted', 'T_PR_0', 'main', 'agent:main:main', 'lin-1', '{"text":"possibly issued"}', ?)`,
    ).run(now);
    expect(promoteAdoptedTurnStagedInputsToUncertain(db, { turnRunId: "T_PR_0", now })).toBe(1);

    const boot = runAgentContinuationCustodyBoot(db, { currentBootEpoch: 1, now: now + 10 });
    expect(boot.transferredEntries.map((t) => t.entryId)).toEqual(["e_not_sent"]);
    expect(boot.reconciledEntries).toContainEqual({
      entryId: "e_promoted",
      nextState: "interrupted_open",
    });

    const prRow = db
      .prepare(`SELECT dispatch_state, execution_turn_run_id FROM agent_delivery_adoptions WHERE entry_id = 'e_promoted'`)
      .get() as { dispatch_state: string; execution_turn_run_id: string };
    expect(prRow.dispatch_state).toBe("interrupted_open");
    expect(prRow.execution_turn_run_id).toBe("T_PR_0");
  });

  it("C13_item6_part3_custody_boot_enqueues_transferred_not_sent_entries_never_uncertain", async () => {
    const stateDir = makeTempDir("oc-c13-item6-part3-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const stateDb = openOpenClawStateDatabase({ env }).db as DatabaseSync;
    const agentDb = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    seedAdoption(agentDb, "e_carry_1", "r_c1", "T_C1_0", now, "not_sent", 0);
    agentDb
      .prepare(
        `INSERT INTO agent_staged_delivery_inputs(
          entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at
        ) VALUES ('e_carry_1', 'T_C1_0', 'main', 'agent:main:main', 'lin-1', '{"text":"forward carry"}', ?)`,
      )
      .run(now);
    seedAdoption(agentDb, "e_unc_1", "r_u1", "T_U1_0", now, "uncertain", 0);

    runGatewayAgentContinuationCustodyBoot(env);

    const raw1 = stateDb
      .prepare(`SELECT entry_json FROM delivery_queue_entries WHERE status = 'pending'`)
      .all() as Array<{ entry_json: string }>;
    const decoded1 = raw1.map(
      (r) => JSON.parse(r.entry_json) as { kind?: string; idempotencyKey?: string; text?: string },
    );
    const carried = decoded1.filter(
      (e) => e.kind === "systemEvent" && e.idempotencyKey === "carry:e_carry_1",
    );
    expect(carried).toHaveLength(1);
    expect(carried[0]?.text).toBe("forward carry");
    expect(
      decoded1.some((e) => e.kind === "systemEvent" && e.idempotencyKey?.includes("e_unc_1")),
    ).toBe(false);

    // Second boot MUST NOT duplicate the carry entry!
    runGatewayAgentContinuationCustodyBoot(env);
    const raw2 = stateDb
      .prepare(`SELECT entry_json FROM delivery_queue_entries WHERE status = 'pending'`)
      .all() as Array<{ entry_json: string }>;
    expect(
      raw2
        .map(
          (r) =>
            JSON.parse(r.entry_json) as { kind?: string; idempotencyKey?: string; text?: string },
        )
        .filter((e) => e.kind === "systemEvent" && e.idempotencyKey === "carry:e_carry_1"),
    ).toHaveLength(1);
  });

  it("C13_item6_part1_reset_scrubs_staged_inputs_and_pending_compaction_fences_interposed_adoption", async () => {
    const {
      abortSessionTransitionJournal,
      acquireAgentDeliveryLease,
      beginSessionTransitionJournal,
      commitDeliveryAdoptionInAgentDatabase,
      commitSessionTransitionJournal,
    } = await import("../../state/continuation-lineage-adoption.js");
    const { deleteSessionEntryRows } =
      await import("../../config/sessions/session-accessor.sqlite-entry-store.js");
    const stateDir = makeTempDir("oc-c13-item6-part1-reset-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const agentHandle = openOpenClawAgentDatabase({ env, agentId: "main" });
    const db = agentHandle.db as DatabaseSync;
    const now = Date.now();

    db.prepare(
      `INSERT OR IGNORE INTO session_nodes(session_key, current_session_id, entry_json, entry_valid, updated_at, owner_lineage_id)
       VALUES ('agent:main:reset-test', 's-reset-1', '{"sessionId":"s-reset-1","updatedAt":1000,"lifecycleRevision":"rev-1"}', 1, ?, 'lin-r1')`,
    ).run(now);
    db.prepare(
      `INSERT OR IGNORE INTO session_recipient_authority(session_key, epoch, created_at, updated_at)
       VALUES ('agent:main:reset-test', 'ep-r1', ?, ?)`,
    ).run(now, now);

    // 1. Interposed adoption during pending compaction transition MUST be fenced ('pending_transition')
    beginSessionTransitionJournal(db, {
      intentId: "compact-1",
      agentId: "main",
      sessionKey: "agent:main:reset-test",
      kind: "compaction",
      predecessorSessionId: "s-reset-1",
      predecessorLifecycleRevision: "rev-1",
      predecessorRecipientEpoch: "ep-r1",
      now,
    });
    const lease1 = acquireAgentDeliveryLease(db, {
      entryId: "e_interposed",
      turnRunId: "T_INT",
      leaseTtlMs: 30_000,
      now,
    });
    const blocked = commitDeliveryAdoptionInAgentDatabase(db, {
      entryId: "e_interposed",
      rootEntryId: "e_interposed",
      sourceRecordId: null,
      originSummaryJson: "{}",
      turnRunId: "T_INT",
      fencingGeneration: lease1.fencingGeneration,
      bootEpoch: 1,
      agentId: "main",
      sessionKey: "agent:main:reset-test",
      ownerLineageId: "lin-r1",
      recoveryPrincipalId: "owner-A",
      authorityEpoch: 1,
      expectedSessionId: "s-reset-1",
      expectedLifecycleRevision: "rev-1",
      expectedRecipientEpoch: "ep-r1",
      payloadJson: '{"text":"interposed"}',
      now,
    });
    expect(blocked).toEqual({ adopted: false, reason: "pending_transition" });

    // 2. Abort leaves no rotation; after abort, adoption succeeds cleanly on s-reset-1
    expect(abortSessionTransitionJournal(db, "compact-1", now + 5)).toBe(true);
    expect(
      commitSessionTransitionJournal(db, {
        intentId: "compact-1",
        committedSessionId: "s-reset-2",
        committedLifecycleRevision: "rev-2",
        committedRecipientEpoch: "ep-r1",
        now: now + 6,
      }),
    ).toBe(false);

    const lease2 = acquireAgentDeliveryLease(db, {
      entryId: "e_after_abort",
      turnRunId: "T_AFTER_ABORT",
      leaseTtlMs: 30_000,
      now: now + 10,
    });
    const ok = commitDeliveryAdoptionInAgentDatabase(db, {
      entryId: "e_after_abort",
      rootEntryId: "e_after_abort",
      sourceRecordId: null,
      originSummaryJson: "{}",
      turnRunId: "T_AFTER_ABORT",
      fencingGeneration: lease2.fencingGeneration,
      bootEpoch: 1,
      agentId: "main",
      sessionKey: "agent:main:reset-test",
      ownerLineageId: "lin-r1",
      recoveryPrincipalId: "owner-A",
      authorityEpoch: 1,
      expectedSessionId: "s-reset-1",
      expectedLifecycleRevision: "rev-1",
      expectedRecipientEpoch: "ep-r1",
      payloadJson: '{"text":"staged before reset"}',
      now: now + 10,
    });
    expect(ok).toEqual({ adopted: true });

    // 3. Real deleteSessionEntryRows (reset Rule A) scrubs agent_staged_delivery_inputs,
    //    marks not_sent adoption fenced_reset_rule_a, and commits a reset_rule_a journal row!
    deleteSessionEntryRows(agentHandle, "agent:main:reset-test", {
      deleteOwnedWindows: true,
      validatedEntry: {
        sessionId: "s-reset-1",
        updatedAt: now,
        lifecycleRevision: "rev-1",
      },
    });
    const stagedCount = (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM agent_staged_delivery_inputs WHERE session_key = 'agent:main:reset-test'`,
        )
        .get() as { c: number }
    ).c;
    expect(stagedCount).toBe(0);
    const adoptionState = (
      db
        .prepare(`SELECT dispatch_state FROM agent_delivery_adoptions WHERE entry_id = 'e_after_abort'`)
        .get() as { dispatch_state: string }
    ).dispatch_state;
    expect(adoptionState).toBe("fenced_reset_rule_a");
    const resetJournal = db
      .prepare(
        `SELECT status FROM session_transition_journal WHERE session_key = 'agent:main:reset-test' AND kind = 'reset'`,
      )
      .get() as { status: string } | undefined;
    expect(resetJournal?.status).toBe("committed");
  });
});
