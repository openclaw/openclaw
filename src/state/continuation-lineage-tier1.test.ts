import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import {
  abortSessionTransitionJournal,
  acquireAgentDeliveryLease,
  beginSessionTransitionJournal,
  commitDeliveryAdoptionInAgentDatabase,
  commitSessionTransitionJournal,
  projectDeliveryAdoptionToStateDatabase,
  recordInterruptedObligationWithDimensions,
} from "./continuation-lineage-adoption.js";
import { closeOpenClawAgentDatabasesForTest } from "./openclaw-agent-db-lifecycle.js";
import { withAgentDatabaseMaintenanceLease } from "./openclaw-agent-db-maintenance-lease.js";
import { migrateOpenClawAgentDatabaseForMaintenance } from "./openclaw-agent-db-maintenance.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { resolveOpenClawAgentSqlitePath } from "./openclaw-agent-db.paths.js";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  OPENCLAW_AGENT_SCHEMA_VERSION,
  OPENCLAW_STATE_SCHEMA_VERSION,
  STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { getOpenClawStatePredecessorSchema } from "./openclaw-state-schema-runtime.js";

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

describe("Class A Tier 1: schema, migration, and adoption", () => {
  it("typoRejected", () => {
    const stateDir = makeTempDir("oc-tier1-typo-");
    expect(OPENCLAW_STATE_SCHEMA_VERSION).toBe(STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION);
    expect(OPENCLAW_AGENT_SCHEMA_VERSION).toBe(AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION);

    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    try {
      const db = agentHandle.db as DatabaseSync;
      const now = Date.now();
      db.prepare(
        `INSERT INTO agent_interrupted_obligations(
          entry_id, source_record_id, origin_summary_json, turn_run_id,
          agent_id, session_key, owner_lineage_id, recovery_principal_id,
          authority_epoch, last_proven_stage, known_effects_json, disposition,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        "entry-typo-1",
        "rec-typo-1",
        "{}",
        "turn-typo-1",
        "main",
        "agent:main:main",
        "lin-1",
        "principal-1",
        1,
        "egress_pending",
        "{}",
        "open_interrupted",
        now,
        now,
      );

      expect(() =>
        db
          .prepare(
            `INSERT INTO agent_interrupted_obligation_dimensions(entry_id, dimension) VALUES (?, ?)`,
          )
          .run("entry-typo-1", "egres"),
      ).toThrow(/CHECK/i);

      db.prepare(
        `INSERT INTO agent_interrupted_obligation_dimensions(entry_id, dimension) VALUES (?, ?)`,
      ).run("entry-typo-1", "egress");

      const rows = db
        .prepare(`SELECT dimension FROM agent_interrupted_obligation_dimensions WHERE entry_id = ?`)
        .all("entry-typo-1") as Array<{ dimension: string }>;
      expect(rows.map((r) => r.dimension)).toEqual(["egress"]);
    } finally {
      closeOpenClawAgentDatabasesForTest();
    }
  });

  it("empty_dimensions_rollback", () => {
    const stateDir = makeTempDir("oc-tier1-empty-dim-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    try {
      const db = agentHandle.db as DatabaseSync;
      const now = Date.now();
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
        ) VALUES (?, ?, ?, '{}', ?, ?, 1, 1, 1, 1, 'main', 'agent:main:main', 'lin-1', 'p-1', 1, 's-1', 'rev-1', 'ep-1', 's-1', 'rev-1', 'ep-1', NULL, 'uncertain', ?, ?)`,
      ).run("entry-empty-1", "entry-empty-1", "rec-empty-1", "t-1", "t-1", now, now);

      expect(() =>
        recordInterruptedObligationWithDimensions(db, {
          entryId: "entry-empty-1",
          sourceRecordId: "rec-empty-1",
          originSummaryJson: "{}",
          turnRunId: "t-1",
          agentId: "main",
          sessionKey: "agent:main:main",
          ownerLineageId: "lin-1",
          recoveryPrincipalId: "p-1",
          authorityEpoch: 1,
          lastProvenStage: "dispatch_initiated",
          knownEffectsJson: "{}",
          dimensions: [],
          now,
        }),
      ).toThrow(/at least one/i);

      const adoption = db
        .prepare(`SELECT dispatch_state FROM agent_delivery_adoptions WHERE entry_id = ?`)
        .get("entry-empty-1") as { dispatch_state: string };
      expect(adoption.dispatch_state).toBe("uncertain");

      const obligation = db
        .prepare(`SELECT entry_id FROM agent_interrupted_obligations WHERE entry_id = ?`)
        .get("entry-empty-1");
      expect(obligation).toBeUndefined();
    } finally {
      closeOpenClawAgentDatabasesForTest();
    }
  });

  // Upstream's state v43 retires the meeting index; a v42 store takes that step before ours, and a
  // v43 store keeps it. A second open changes nothing.
  it.each([42, 43])("paired_upgrade_preserves_custody_from_state_v%i", async (stateStart) => {
    const stateDir = makeTempDir("oc-tier1-upgrade-");
    const stateDbPath = resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir });
    const agentDbPath = resolveOpenClawAgentSqlitePath({
      agentId: "main",
      env: { OPENCLAW_STATE_DIR: stateDir },
    });
    fs.mkdirSync(path.dirname(stateDbPath), { recursive: true });
    fs.mkdirSync(path.dirname(agentDbPath), { recursive: true });

    const stateLayout = (database: DatabaseSync) => ({
      version: database.prepare("PRAGMA user_version").get(),
      schema: database
        .prepare("SELECT type, name, sql FROM sqlite_schema ORDER BY type, name")
        .all(),
      records: database
        .prepare(
          "SELECT record_id, obligation_state, terminal_notice_pending FROM continuation_records ORDER BY record_id",
        )
        .all(),
    });
    const hasMeetingIndex = (database: DatabaseSync) =>
      database
        .prepare("SELECT 1 FROM sqlite_schema WHERE name = 'idx_meeting_transcript_sessions_id'")
        .get() !== undefined;
    // Seed real predecessor state and recipient-authority agent schemas with custody rows
    const statePre = new DatabaseSync(stateDbPath);
    try {
      statePre.exec(getOpenClawStatePredecessorSchema(stateStart));
      statePre.exec(`PRAGMA user_version = ${stateStart};`);
      expect(hasMeetingIndex(statePre)).toBe(stateStart < 43);
      const now = Date.now();
      statePre
        .prepare(
          `INSERT INTO continuation_records(
            record_id, kind, owner_session_key, chain_id, revision, status,
            phase, created_at, updated_at, ended_at, state_json, terminal_notice_pending
          ) VALUES (?, 'delegate', 'agent:main:main', NULL, 1, 'failed', ?, ?, ?, ?, '{}', ?)`,
        )
        .run(
          "rec-reset-1",
          "Held after session reset: payload released",
          now,
          now,
          now,
          "delegate-spawn-interrupted",
        );
      statePre
        .prepare(
          `INSERT INTO continuation_records(
            record_id, kind, owner_session_key, chain_id, revision, status,
            phase, created_at, updated_at, ended_at, state_json, terminal_notice_pending
          ) VALUES (?, 'delegate', 'agent:main:main', NULL, 1, 'failed', ?, ?, ?, ?, '{}', ?)`,
        )
        .run("rec-owed-1", "running", now, now, now, "delegate-spawn-interrupted");
    } finally {
      statePre.close();
    }

    const agentPre = new DatabaseSync(agentDbPath);
    try {
      agentPre.exec(getOpenClawAgentMigrationSchema(AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION));
      agentPre.exec(`PRAGMA user_version = ${AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION};`);
      agentPre
        .prepare(
          `INSERT OR REPLACE INTO schema_meta(meta_key, role, schema_version, agent_id, app_version, created_at, updated_at) VALUES ('primary', 'agent', ${AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION}, 'main', '2026.12.10', ?, ?)`,
        )
        .run(Date.now(), Date.now());
    } finally {
      agentPre.close();
    }

    // Open through canonical owners -> upgrades state (upstream's 43 first when it is due, then
    // continuation's step) and the agent store from authority to lineage via doctor maintenance lease
    const upgradeEnv = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const stateHandle = openOpenClawStateDatabase({ env: upgradeEnv });
    await withAgentDatabaseMaintenanceLease({ env: upgradeEnv }, async (maintenance) => {
      await migrateOpenClawAgentDatabaseForMaintenance(
        { agentId: "main", pathname: agentDbPath, env: upgradeEnv },
        maintenance,
      );
    });
    const agentHandle = openOpenClawAgentDatabase({
      env: upgradeEnv,
      agentId: "main",
    });
    try {
      const sdb = stateHandle.db as DatabaseSync;
      const adb = agentHandle.db as DatabaseSync;

      const sVer = (sdb.prepare("PRAGMA user_version;").get() as { user_version: number })
        .user_version;
      const aVer = (adb.prepare("PRAGMA user_version;").get() as { user_version: number })
        .user_version;
      expect(sVer).toBe(STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION);
      expect(aVer).toBe(AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION);
      expect(hasMeetingIndex(sdb)).toBe(false);

      // Verify backfill of obligation_state and clearing of terminal_notice_pending for held_reset_released
      const resetRow = sdb
        .prepare(
          `SELECT obligation_state, terminal_notice_pending FROM continuation_records WHERE record_id = ?`,
        )
        .get("rec-reset-1") as {
        obligation_state: string | null;
        terminal_notice_pending: string | null;
      };
      expect(resetRow.obligation_state).toBe("held_reset_released");
      expect(resetRow.terminal_notice_pending).toBeNull();

      const owedRow = sdb
        .prepare(
          `SELECT obligation_state, terminal_notice_pending FROM continuation_records WHERE record_id = ?`,
        )
        .get("rec-owed-1") as {
        obligation_state: string | null;
        terminal_notice_pending: string | null;
      };
      expect(owedRow.obligation_state).toBe("owed");
      expect(owedRow.terminal_notice_pending).toBe("delegate-spawn-interrupted");
    } finally {
      closeOpenClawAgentDatabasesForTest();
      closeOpenClawStateDatabaseForTest();
    }
    const readLayout = () => {
      using database = new DatabaseSync(stateDbPath, { readOnly: true });
      return stateLayout(database);
    };
    const upgraded = readLayout();
    openOpenClawStateDatabase({ env: upgradeEnv });
    closeOpenClawStateDatabaseForTest();
    expect(readLayout()).toEqual(upgraded);
  });

  it("lease_takeover_single_adopter", async () => {
    const stateDir = makeTempDir("oc-tier1-lease-");
    openOpenClawStateDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
    });
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const agentDbPath = agentHandle.path;
    const now = Date.now();
    try {
      const adb = agentHandle.db as DatabaseSync;
      adb
        .prepare(
          `INSERT INTO session_nodes(
            session_key, current_session_id, entry_json, updated_at, owner_lineage_id
          ) VALUES ('agent:main:main', 'sess-1', '{"lifecycleRevision":"rev-1"}', ?, 'lin-1')`,
        )
        .run(now);
      adb
        .prepare(
          `INSERT INTO session_recipient_authority(
            session_key, epoch, created_at, updated_at
          ) VALUES ('agent:main:main', 'ep-1', ?, ?)`,
        )
        .run(now, now);

      // Process 1 acquires lease generation 1
      const lease1 = acquireAgentDeliveryLease(adb, {
        entryId: "entry-race-1",
        turnRunId: "turn-proc-1",
        leaseTtlMs: 5_000,
        now,
      });
      expect(lease1.fencingGeneration).toBe(1);
    } finally {
      closeOpenClawAgentDatabasesForTest();
      closeOpenClawStateDatabaseForTest();
    }

    // Independent child process takes over the expired lease (generation 2) and commits adoption
    const workerScript = `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA busy_timeout = 5000;");
      const now = Number(process.argv[2]);
      db.exec("BEGIN IMMEDIATE");
      const upd = db.prepare(\`
        UPDATE agent_delivery_leases
        SET turn_run_id = 'turn-proc-2', fencing_generation = fencing_generation + 1, lease_expires_at = ?
        WHERE entry_id = 'entry-race-1' AND lease_expires_at <= ?
      \`).run(now + 10000, now);
      if (upd.changes !== 1) throw new Error("expected takeover");
      const gen = db.prepare("SELECT fencing_generation FROM agent_delivery_leases WHERE entry_id = 'entry-race-1'").get().fencing_generation;
      db.prepare("DELETE FROM agent_delivery_leases WHERE entry_id = 'entry-race-1' AND turn_run_id = 'turn-proc-2' AND fencing_generation = ?").run(gen);
      db.prepare(\`
        INSERT INTO agent_staged_delivery_inputs(entry_id, turn_run_id, agent_id, session_key, owner_lineage_id, payload_json, staged_at)
        VALUES ('entry-race-1', 'turn-proc-2', 'main', 'agent:main:main', 'lin-1', '{"text":"hello"}', ?)
      \`).run(now);
      db.prepare(\`
        INSERT INTO agent_delivery_adoptions(
          entry_id, root_entry_id, source_record_id, origin_summary_json,
          adopted_turn_run_id, execution_turn_run_id, execution_turn_generation,
          execution_boot_epoch, adoption_fencing_generation, dispatch_attempt_seq,
          agent_id, session_key, owner_lineage_id, recovery_principal_id,
          authority_epoch, adopted_session_id, adopted_lifecycle_revision,
          adopted_recipient_epoch, dispatch_target_session_id,
          dispatch_target_lifecycle_revision, dispatch_target_recipient_epoch,
          transcript_event_seq, dispatch_state, adopted_at, updated_at
        ) VALUES (
          'entry-race-1', 'entry-race-1', 'rec-race-1', '{}',
          'turn-proc-2', 'turn-proc-2', 1, 1, ?, 0,
          'main', 'agent:main:main', 'lin-1', 'principal-1',
          1, 'sess-1', 'rev-1', 'ep-1', 'sess-1', 'rev-1', 'ep-1',
          NULL, 'not_sent', ?, ?
        )
      \`).run(gen, now, now);
      db.exec("COMMIT");
      db.close();
    `;
    await execFileAsync(process.execPath, ["-e", workerScript, agentDbPath, String(now + 6_000)]);

    // Stale Process 1 (still holding fencingGeneration = 1) tries to commit adoption -> MUST REFUSE!
    const stateHandle2 = openOpenClawStateDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
    });
    const agentHandle2 = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    try {
      const adb = agentHandle2.db as DatabaseSync;
      const sdb = stateHandle2.db as DatabaseSync;
      const staleResult = commitDeliveryAdoptionInAgentDatabase(adb, {
        entryId: "entry-race-1",
        rootEntryId: "entry-race-1",
        sourceRecordId: "rec-race-1",
        originSummaryJson: "{}",
        turnRunId: "turn-proc-1",
        fencingGeneration: 1,
        bootEpoch: 1,
        agentId: "main",
        sessionKey: "agent:main:main",
        ownerLineageId: "lin-1",
        recoveryPrincipalId: "principal-1",
        authorityEpoch: 1,
        adoptedSessionId: "sess-1",
        adoptedLifecycleRevision: "rev-1",
        expectedRecipientEpoch: "ep-1",
        payloadJson: '{"text":"stale"}',
        now: now + 7_000,
      });
      expect(staleResult.adopted).toBe(false);

      // Exactly ONE canonical receipt exists, owned by turn-proc-2
      const row = adb
        .prepare(
          `SELECT adopted_turn_run_id, adoption_fencing_generation FROM agent_delivery_adoptions WHERE entry_id = 'entry-race-1'`,
        )
        .get() as { adopted_turn_run_id: string; adoption_fencing_generation: number };
      expect(row.adopted_turn_run_id).toBe("turn-proc-2");
      expect(row.adoption_fencing_generation).toBe(2);

      // Idempotent state-DB projection + replay
      projectDeliveryAdoptionToStateDatabase(adb, sdb, "entry-race-1", now + 8_000);
      projectDeliveryAdoptionToStateDatabase(adb, sdb, "entry-race-1", now + 9_000);
      const projected = sdb
        .prepare(
          `SELECT adopted_by_run_id, adopted_session_id, owner_lineage_id FROM delivery_adoption_receipts WHERE entry_id = 'entry-race-1'`,
        )
        .get() as {
        adopted_by_run_id: string;
        adopted_session_id: string;
        owner_lineage_id: string;
      };
      expect(projected.adopted_by_run_id).toBe("turn-proc-2");
      expect(projected.adopted_session_id).toBe("sess-1");
      expect(projected.owner_lineage_id).toBe("lin-1");
    } finally {
      closeOpenClawAgentDatabasesForTest();
      closeOpenClawStateDatabaseForTest();
    }
  });

  it("transition_orphan_vs_paused_writer", async () => {
    const stateDir = makeTempDir("oc-tier1-transition-");
    const agentHandle = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    const agentDbPath = agentHandle.path;
    const now = Date.now();
    try {
      const adb = agentHandle.db as DatabaseSync;
      adb
        .prepare(
          `INSERT OR REPLACE INTO session_nodes(
            session_key, current_session_id, entry_json, updated_at, owner_lineage_id
          ) VALUES ('agent:main:tx-test', 'sess-1', '{"lifecycleRevision":"rev-1"}', ?, 'lin-1')`,
        )
        .run(now);
      adb
        .prepare(
          `INSERT OR REPLACE INTO session_recipient_authority(
            session_key, epoch, created_at, updated_at
          ) VALUES ('agent:main:tx-test', 'ep-1', ?, ?)`,
        )
        .run(now, now);

      beginSessionTransitionJournal(adb, {
        intentId: "intent-1",
        agentId: "main",
        sessionKey: "agent:main:tx-test",
        kind: "compaction",
        predecessorSessionId: "sess-1",
        predecessorLifecycleRevision: "rev-1",
        predecessorRecipientEpoch: "ep-1",
        now,
      });

      const lease = acquireAgentDeliveryLease(adb, {
        entryId: "entry-tx-1",
        turnRunId: "turn-tx-1",
        leaseTtlMs: 30_000,
        now,
      });

      // Adoption MUST refuse while pending transition exists
      const blocked = commitDeliveryAdoptionInAgentDatabase(adb, {
        entryId: "entry-tx-1",
        rootEntryId: "entry-tx-1",
        sourceRecordId: "rec-tx-1",
        originSummaryJson: "{}",
        turnRunId: "turn-tx-1",
        fencingGeneration: lease.fencingGeneration,
        bootEpoch: 1,
        agentId: "main",
        sessionKey: "agent:main:tx-test",
        ownerLineageId: "lin-1",
        recoveryPrincipalId: "principal-1",
        authorityEpoch: 1,
        adoptedSessionId: "sess-1",
        adoptedLifecycleRevision: "rev-1",
        expectedRecipientEpoch: "ep-1",
        payloadJson: '{"text":"blocked-by-pending"}',
        now: now + 10,
      });
      expect(blocked.adopted).toBe(false);
    } finally {
      closeOpenClawAgentDatabasesForTest();
    }

    // Independent recovery process aborts the orphaned pending intent
    const abortScript = `
      import { DatabaseSync } from "node:sqlite";
      const db = new DatabaseSync(process.argv[1]);
      db.exec("PRAGMA busy_timeout = 5000;");
      db.prepare("UPDATE session_transition_journal SET status = 'aborted' WHERE intent_id = 'intent-1' AND status = 'pending'").run();
      db.close();
    `;
    await execFileAsync(process.execPath, ["-e", abortScript, agentDbPath]);

    // Paused Phase 2 writer wakes up and attempts to commit intent-1 -> MUST REFUSE (changes === 0)!
    const agentHandle2 = openOpenClawAgentDatabase({
      env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      agentId: "main",
    });
    try {
      const adb = agentHandle2.db as DatabaseSync;
      const committed = commitSessionTransitionJournal(adb, {
        intentId: "intent-1",
        committedSessionId: "sess-2",
        committedLifecycleRevision: "rev-2",
        committedRecipientEpoch: "ep-2",
      });
      expect(committed).toBe(false);

      // Idempotent abort returns false since already aborted
      expect(abortSessionTransitionJournal(adb, "intent-1")).toBe(false);

      // Once aborted, adoption succeeds cleanly!
      const lease2 = acquireAgentDeliveryLease(adb, {
        entryId: "entry-tx-1",
        turnRunId: "turn-tx-1",
        leaseTtlMs: 30_000,
        now: now + 40_000,
      });
      const allowed = commitDeliveryAdoptionInAgentDatabase(adb, {
        entryId: "entry-tx-1",
        rootEntryId: "entry-tx-1",
        sourceRecordId: "rec-tx-1",
        originSummaryJson: "{}",
        turnRunId: "turn-tx-1",
        fencingGeneration: lease2.fencingGeneration,
        bootEpoch: 1,
        agentId: "main",
        sessionKey: "agent:main:tx-test",
        ownerLineageId: "lin-1",
        recoveryPrincipalId: "principal-1",
        authorityEpoch: 1,
        adoptedSessionId: "sess-1",
        adoptedLifecycleRevision: "rev-1",
        expectedRecipientEpoch: "ep-1",
        payloadJson: '{"text":"allowed-after-abort"}',
        now: now + 40_010,
      });
      expect(allowed.adopted).toBe(true);
    } finally {
      closeOpenClawAgentDatabasesForTest();
    }
  });
});
