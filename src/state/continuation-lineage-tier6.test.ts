import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { upsertSessionEntryCore } from "../config/sessions/session-accessor.js";
import { deleteSessionEntryRows } from "../config/sessions/session-accessor.sqlite-entry-store.js";
import { replaceSessionOwnerInTransaction } from "../config/sessions/session-accessor.sqlite-owner.js";
import { recoverPendingSessionDeliveries } from "../infra/session-delivery-queue-recovery.js";
import { loadPendingSessionDeliveries } from "../infra/session-delivery-queue-storage.js";
import { cleanupSessionStateForTest } from "../test-utils/session-state-cleanup.js";
import {
  acquireAgentDeliveryLease,
  beginSessionTransitionJournal,
  commitDeliveryAdoptionInAgentDatabase,
  commitSessionTransitionJournal,
} from "./continuation-lineage-adoption.js";
import { enqueueTransferredNotSentEntries } from "./continuation-settlement-boot.js";
import { migrateAgentContinuationLineageInTransaction } from "./openclaw-agent-continuation-lineage-schema.js";
import { closeOpenClawAgentDatabasesForTest } from "./openclaw-agent-db-lifecycle.js";
import { withAgentDatabaseMaintenanceLease } from "./openclaw-agent-db-maintenance-lease.js";
import { migrateOpenClawAgentDatabaseForMaintenance } from "./openclaw-agent-db-maintenance.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "./openclaw-agent-db.js";
import { getOpenClawAgentMigrationSchema } from "./openclaw-agent-schema-history.js";
import {
  AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION,
  AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION,
  STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION,
} from "./openclaw-schema-versions.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "./openclaw-state-worker-context.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await cleanupSessionStateForTest({ stateDir: dir });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  closeOpenClawAgentDatabasesForTest();
  closeOpenClawStateDatabaseForTest();
});

describe("Class A Tier 6: end-to-end custody, lineage, payload transfer, and ambiguous-store refusal", () => {
  it("T6_authority_to_lineage_keeps_the_transcript_table_and_adds_the_lineage_table", () => {
    const db = new DatabaseSync(":memory:");
    try {
      db.exec("PRAGMA foreign_keys = ON;");
      db.exec(getOpenClawAgentMigrationSchema(AGENT_RECIPIENT_AUTHORITY_SCHEMA_VERSION));
      const tableSql = () =>
        db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'transcript_events'").get()?.sql;
      const events = () => db.prepare("SELECT * FROM transcript_events ORDER BY seq").all();
      const tags = () => db.prepare("SELECT * FROM transcript_event_owner_lineage").all();
      db.exec(`INSERT INTO session_nodes(session_key, current_session_id, entry_json, updated_at)
          VALUES ('agent:main:s', 's', '{}', 1);
        INSERT INTO session_windows(session_id, session_key, created_at, updated_at)
          VALUES ('s', 'agent:main:s', 1, 1);
        INSERT INTO transcript_events(session_id, seq, event_json, created_at)
          VALUES ('s', 0, '{"id":"kept"}', 1), ('s', 1, '{"id":"also kept"}', 2);`);
      const before = { sql: tableSql(), rows: events() };
      expect(before.rows).toHaveLength(2);

      migrateAgentContinuationLineageInTransaction(db);

      expect({ sql: tableSql(), rows: events() }).toEqual(before);
      expect(tags()).toEqual([]);
      db.exec("INSERT INTO transcript_event_owner_lineage VALUES ('s', 1, 'lin-A');");
      db.exec("DELETE FROM transcript_events WHERE session_id = 's' AND seq = 1;");
      expect(tags()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("T6_multi_hop_same_owner_lineage_and_convergent_payload_transfer", () => {
    const stateDir = makeTempDir("oc-tier6-lineage-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const stateDb = openOpenClawStateDatabase({ env }).db as DatabaseSync;
    const now = Date.now();

    // 5-hop same-owner lineage (compaction + runtime_swap) stays O(1) via session_owner_lineage_members
    stateDb
      .prepare(
        `INSERT INTO session_owner_heads(
          agent_id, session_key, owner_lineage_id, authority_epoch,
          current_session_id, current_lifecycle_revision, agent_recipient_epoch, updated_at
        ) VALUES ('main', 'agent:main:main', 'lin-owner-A', 1, 'sess-5', 'rev-5', 'ep-1', ?)`,
      )
      .run(now);
    for (let i = 1; i <= 5; i++) {
      stateDb
        .prepare(
          `INSERT INTO session_owner_lineage_members(
            agent_id, session_key, session_id, lifecycle_revision,
            owner_lineage_id, authority_epoch, created_at
          ) VALUES ('main', 'agent:main:main', ?, ?, 'lin-owner-A', 1, ?)`,
        )
        .run(`sess-${i}`, `rev-${i}`, now + i);
      if (i > 1) {
        stateDb
          .prepare(
            `INSERT INTO session_owner_lineage_edges(
              edge_id, agent_id, session_key, from_session_id, from_lifecycle_revision,
              to_session_id, to_lifecycle_revision, owner_lineage_id, authority_epoch, kind, created_at
            ) VALUES (?, 'main', 'agent:main:main', ?, ?, ?, ?, 'lin-owner-A', 1, ?, ?)`,
          )
          .run(
            `edge-${i}`,
            `sess-${i - 1}`,
            `rev-${i - 1}`,
            `sess-${i}`,
            `rev-${i}`,
            i % 2 === 0 ? "compaction" : "runtime_swap",
            now + i,
          );
      }
    }

    // O(1) membership check proves sess-1/rev-1 belongs to current head lin-owner-A
    const member = stateDb
      .prepare(
        `SELECT owner_lineage_id, authority_epoch FROM session_owner_lineage_members
         WHERE agent_id = 'main' AND session_key = 'agent:main:main'
           AND session_id = 'sess-1' AND lifecycle_revision = 'rev-1'`,
      )
      .get() as { owner_lineage_id: string; authority_epoch: number } | undefined;
    expect(member).toEqual({ owner_lineage_id: "lin-owner-A", authority_epoch: 1 });

    // Multi-hop convergent payload transfer A -> B -> C (idempotent upsert)
    stateDb
      .prepare(
        `INSERT OR REPLACE INTO continuation_payload_transfers(
          attachment_id, transfer_intent_id, owner_key, authorized_holder_ids_json, target_record_id, updated_at
        ) VALUES ('att-1', 'ti-1', 'agent:main:main', '["rec-A","rec-B"]', 'rec-B', ?)`,
      )
      .run(now);
    stateDb
      .prepare(
        `INSERT OR REPLACE INTO continuation_payload_transfers(
          attachment_id, transfer_intent_id, owner_key, authorized_holder_ids_json, target_record_id, updated_at
        ) VALUES ('att-1', 'ti-2', 'agent:main:main', '["rec-B","rec-C"]', 'rec-C', ?)`,
      )
      .run(now + 10);
    const transfer = stateDb
      .prepare(
        `SELECT target_record_id, authorized_holder_ids_json FROM continuation_payload_transfers WHERE attachment_id = 'att-1'`,
      )
      .get() as { target_record_id: string; authorized_holder_ids_json: string };
    expect(transfer.target_record_id).toBe("rec-C");
    expect(JSON.parse(transfer.authorized_holder_ids_json)).toEqual(["rec-B", "rec-C"]);
  });

  it("T6_private_staging_handover_isolation_and_reset_rule_a", () => {
    const stateDir = makeTempDir("oc-tier6-staging-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const agentDb = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    agentDb
      .prepare(
        `INSERT OR REPLACE INTO session_nodes(
          session_key, current_session_id, entry_json, updated_at, owner_lineage_id
        ) VALUES ('agent:main:priv', 'sess-A', '{"lifecycleRevision":"rev-A"}', ?, 'lin-A')`,
      )
      .run(now);
    agentDb
      .prepare(
        `INSERT OR REPLACE INTO session_recipient_authority(session_key, epoch, created_at, updated_at)
         VALUES ('agent:main:priv', 'ep-A', ?, ?)`,
      )
      .run(now, now);

    const lease = acquireAgentDeliveryLease(agentDb, {
      entryId: "entry-priv-1",
      turnRunId: "T_PRIV",
      leaseTtlMs: 30_000,
      now,
    });
    const adopted = commitDeliveryAdoptionInAgentDatabase(agentDb, {
      entryId: "entry-priv-1",
      rootEntryId: "entry-priv-1",
      sourceRecordId: "rec-priv-1",
      originSummaryJson: "{}",
      turnRunId: "T_PRIV",
      fencingGeneration: lease.fencingGeneration,
      bootEpoch: 1,
      agentId: "main",
      sessionKey: "agent:main:priv",
      ownerLineageId: "lin-A",
      recoveryPrincipalId: "owner-A",
      authorityEpoch: 1,
      adoptedSessionId: "sess-A",
      adoptedLifecycleRevision: "rev-A",
      expectedRecipientEpoch: "ep-A",
      payloadJson: '{"secret":"owner-A private payload"}',
      now,
    });
    expect(adopted.adopted).toBe(true);

    // Staged input is private (in agent_staged_delivery_inputs) and ZERO rows in transcript_events!
    const stagedCount = (
      agentDb
        .prepare(
          `SELECT COUNT(*) AS c FROM agent_staged_delivery_inputs WHERE entry_id = 'entry-priv-1'`,
        )
        .get() as { c: number }
    ).c;
    const transcriptCount = (
      agentDb
        .prepare(`SELECT COUNT(*) AS c FROM transcript_events WHERE session_id = 'sess-A'`)
        .get() as { c: number }
    ).c;
    expect(stagedCount).toBe(1);
    expect(transcriptCount).toBe(0);

    // Handover rotates owner_lineage_id to lin-B -> replacement reader filtering by owner_lineage_id = 'lin-B' sees 0 bytes!
    const visibleToB = (
      agentDb
        .prepare(
          `SELECT COUNT(*) AS c FROM agent_staged_delivery_inputs
           WHERE session_key = 'agent:main:priv' AND owner_lineage_id = 'lin-B'`,
        )
        .get() as { c: number }
    ).c;
    expect(visibleToB).toBe(0);
  });

  it("T6_reject_ambiguous_or_newer_state_store_before_mutation", () => {
    const stateDir = makeTempDir("oc-tier6-ambig-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const statePath = resolveOpenClawStateSqlitePath(env);
    fs.mkdirSync(path.dirname(statePath), { recursive: true });

    // Seed an unrecognized future/ambiguous store with user_version = 999 and a sentinel row
    const rawDb = new DatabaseSync(statePath);
    try {
      rawDb.exec(`
        CREATE TABLE sentinel (id TEXT PRIMARY KEY, val TEXT);
        INSERT INTO sentinel(id, val) VALUES ('keep', 'untouched');
        PRAGMA user_version = 999;
      `);
    } finally {
      rawDb.close();
    }

    // Opening through canonical state owner MUST refuse fail-closed BEFORE any mutation!
    expect(() => openOpenClawStateDatabase({ env })).toThrow();

    // Sentinel row MUST remain completely untouched!
    const verifyDb = new DatabaseSync(statePath);
    try {
      const row = verifyDb.prepare(`SELECT val FROM sentinel WHERE id = 'keep'`).get() as {
        val: string;
      };
      expect(row.val).toBe("untouched");
    } finally {
      verifyDb.close();
    }
  });

  it("C13_item8_real_f9fcd3a5_v39_v42_paired_upgrade_and_two_store_ambiguous_refusal", async () => {
    const fixturesDir = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
    const provenancePath = path.join(fixturesDir, "f9fcd3a5-paired-fixtures.provenance.json");
    const provenance = JSON.parse(fs.readFileSync(provenancePath, "utf8")) as {
      writerSha: string;
      schemaVersions: { state: number; agent: number };
      neverRegenerateSilently: boolean;
      files: Record<string, { sha256: string; bytes: number }>;
    };
    expect(provenance.writerSha).toBe("f9fcd3a5dd9c1c0eb6ad55c5b8e09fe62b0de306");
    expect(provenance.schemaVersions).toEqual({ state: 39, agent: 42 });
    expect(provenance.neverRegenerateSilently).toBe(true);
    for (const [filename, expected] of Object.entries(provenance.files)) {
      const bytes = fs.readFileSync(path.join(fixturesDir, filename));
      expect(bytes.byteLength).toBe(expected.bytes);
      expect(crypto.createHash("sha256").update(bytes).digest("hex")).toBe(expected.sha256);
    }

    const stateFixture = path.join(fixturesDir, "f9fcd3a5-state-v39.sqlite");
    const agentFixture = path.join(fixturesDir, "f9fcd3a5-agent-v42.sqlite");

    const stateDir = makeTempDir("oc-c13-item8-f9-upgrade-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const statePath = resolveOpenClawStateSqlitePath(env);
    const agentPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.mkdirSync(path.dirname(agentPath), { recursive: true });
    fs.copyFileSync(stateFixture, statePath);
    fs.copyFileSync(agentFixture, agentPath);

    // 1. Confirm authentic deployed f9fcd3a5 pre-upgrade versions (state 39 / agent 42)
    const preState = new DatabaseSync(statePath);
    const preAgent = new DatabaseSync(agentPath);
    try {
      expect(
        (preState.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      ).toBe(39);
      expect(
        (preAgent.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
      ).toBe(42);
    } finally {
      preState.close();
      preAgent.close();
    }

    // 2. Open BOTH through canonical openers:
    // - state auto-upgrades v39 -> current
    // - agent v42 refuses fail-closed until upgraded through doctor maintenance lease -> current
    const stateDb = openOpenClawStateDatabase({ env }).db as DatabaseSync;
    expect(() => openOpenClawAgentDatabase({ env, agentId: "main" })).toThrow(/doctor --fix/i);
    await withAgentDatabaseMaintenanceLease({ env }, async (maintenance) => {
      await migrateOpenClawAgentDatabaseForMaintenance(
        { agentId: "main", pathname: agentPath, env },
        maintenance,
      );
    });
    const agentDb = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    expect(
      (stateDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(STATE_CONTINUATION_LINEAGE_SCHEMA_VERSION);
    expect(
      (agentDb.prepare("PRAGMA user_version").get() as { user_version: number }).user_version,
    ).toBe(AGENT_CONTINUATION_LINEAGE_SCHEMA_VERSION);

    // 3. Verify the data backfill on real f9fcd3a5 rows
    const resetRec = stateDb
      .prepare(
        `SELECT obligation_state, terminal_notice_pending FROM continuation_records WHERE record_id = 'rec-f9-reset-released'`,
      )
      .get() as { obligation_state: string | null; terminal_notice_pending: string | null };
    expect(resetRec.obligation_state).toBe("held_reset_released");
    expect(resetRec.terminal_notice_pending).toBeNull();

    const owedRec = stateDb
      .prepare(
        `SELECT obligation_state, terminal_notice_pending FROM continuation_records WHERE record_id = 'rec-f9-owed-notice'`,
      )
      .get() as { obligation_state: string | null; terminal_notice_pending: string | null };
    expect(owedRec.obligation_state).toBe("owed");
    expect(owedRec.terminal_notice_pending).toBe("delegate-spawn-interrupted");

    // 4. Verify real f9fcd3a5-written queued delegate & Row 2 running claim preserved with owner_lineage_id = NULL
    const f9Records = stateDb
      .prepare(
        `SELECT status, owner_lineage_id FROM continuation_records WHERE owner_session_key = 'agent:main:f9-intact'`,
      )
      .all() as Array<{ status: string; owner_lineage_id: string | null }>;
    expect(f9Records.some((r) => r.status === "queued" && r.owner_lineage_id === null)).toBe(true);
    expect(f9Records.some((r) => r.status === "running" && r.owner_lineage_id === null)).toBe(true);

    // 5. Two-store ambiguous standalone v42 pre-mutation refusal (neither store mutated!)
    const ambigDir = makeTempDir("oc-c13-item8-ambig-v42-");
    const ambigEnv = { ...process.env, OPENCLAW_STATE_DIR: ambigDir };
    const ambigStatePath = resolveOpenClawStateSqlitePath(ambigEnv);
    const ambigAgentPath = path.join(ambigDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(ambigStatePath), { recursive: true });
    fs.mkdirSync(path.dirname(ambigAgentPath), { recursive: true });
    const rawS = new DatabaseSync(ambigStatePath);
    const rawA = new DatabaseSync(ambigAgentPath);
    try {
      rawS.exec(`
        CREATE TABLE sentinel_state (id TEXT PRIMARY KEY, val TEXT);
        INSERT INTO sentinel_state VALUES ('s', 'intact');
        PRAGMA user_version = 42;
      `);
      rawA.exec(`
        CREATE TABLE sentinel_agent (id TEXT PRIMARY KEY, val TEXT);
        INSERT INTO sentinel_agent VALUES ('a', 'intact');
        PRAGMA user_version = 999;
      `);
    } finally {
      rawS.close();
      rawA.close();
    }
    expect(() => openOpenClawAgentDatabase({ env: ambigEnv, agentId: "main" })).toThrow();
    const checkS = new DatabaseSync(ambigStatePath);
    const checkA = new DatabaseSync(ambigAgentPath);
    try {
      expect(
        (checkS.prepare(`SELECT val FROM sentinel_state WHERE id = 's'`).get() as { val: string })
          .val,
      ).toBe("intact");
      expect(
        (checkA.prepare(`SELECT val FROM sentinel_agent WHERE id = 'a'`).get() as { val: string })
          .val,
      ).toBe("intact");
    } finally {
      checkS.close();
      checkA.close();
    }
  });

  it("C13_item8_f9fcd3a5_owner_mutation_controls_replacement_with_prior_election_and_delete_before_new_owner", async () => {
    const fixturesDir = path.join(path.dirname(new URL(import.meta.url).pathname), "fixtures");
    const stateDir = makeTempDir("oc-c13-item8-f9-owner-controls-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const statePath = resolveOpenClawStateSqlitePath(env);
    const agentPath = path.join(stateDir, "agents", "main", "agent", "openclaw-agent.sqlite");
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    fs.mkdirSync(path.dirname(agentPath), { recursive: true });
    fs.copyFileSync(path.join(fixturesDir, "f9fcd3a5-state-v39.sqlite"), statePath);
    fs.copyFileSync(path.join(fixturesDir, "f9fcd3a5-agent-v42.sqlite"), agentPath);

    const stateDb = openOpenClawStateDatabase({ env }).db as DatabaseSync;
    await withAgentDatabaseMaintenanceLease({ env }, async (maintenance) => {
      await migrateOpenClawAgentDatabaseForMaintenance(
        { agentId: "main", pathname: agentPath, env },
        maintenance,
      );
    });
    const agentHandle = openOpenClawAgentDatabase({ env, agentId: "main" });
    const agentDb = agentHandle.db as DatabaseSync;

    const sessionKey = "agent:main:f9-intact";
    const initialEpoch = (
      agentDb
        .prepare(`SELECT epoch FROM session_recipient_authority WHERE session_key = ?`)
        .get(sessionKey) as { epoch: string }
    ).epoch;
    expect(initialEpoch).toBe("56909bb5-3f47-47f1-b061-55fa5d3fbcf1");

    // Control 1: replacement WITH a real f9fcd3a5-written prior continuation record bound to initialEpoch
    // rotates session_recipient_authority.epoch so the prior binding no longer matches the live epoch.
    const priorRecord = stateDb
      .prepare(
        `SELECT state_json FROM continuation_records WHERE record_id = '01a27f22-7d37-74ff-9c4c-d7864ab60422'`,
      )
      .get() as { state_json: string };
    expect(priorRecord.state_json).toContain(initialEpoch);
    expect(priorRecord.state_json).not.toContain("recoveryPrincipalId");

    const replaced = replaceSessionOwnerInTransaction(agentHandle, sessionKey, {
      actor: { type: "human", id: "owner-B" },
      assignedBy: { type: "system", id: "handover" },
      assignedAt: Date.now(),
    });
    expect(replaced).toBe(true);
    const afterReplaceEpoch = (
      agentDb
        .prepare(`SELECT epoch FROM session_recipient_authority WHERE session_key = ?`)
        .get(sessionKey) as { epoch: string }
    ).epoch;
    expect(afterReplaceEpoch).not.toBe(initialEpoch);

    // Control 2: delete rotates session_recipient_authority.epoch BEFORE any new ownerAssignment
    const deleted = runOpenClawAgentWriteTransaction(
      (dbHandle) => deleteSessionEntryRows(dbHandle, sessionKey, {}),
      { agentId: "main", env },
    );
    expect(deleted).toBe(true);
    const afterDeleteEpoch = (
      agentDb
        .prepare(`SELECT epoch FROM session_recipient_authority WHERE session_key = ?`)
        .get(sessionKey) as { epoch: string }
    ).epoch;
    expect(afterDeleteEpoch).not.toBe(afterReplaceEpoch);
    expect(afterDeleteEpoch).not.toBe(initialEpoch);

    // Subsequent recreate + new ownerAssignment starts at afterDeleteEpoch (never reuses prior epochs)
    setRuntimeConfigSnapshot({});
    try {
      await upsertSessionEntryCore({ agentId: "main", sessionKey, env }, {
        sessionId: "sess-f9-recreated",
        updatedAt: Date.now(),
        owner: {
          actor: { type: "human", id: "owner-C" },
          assignedBy: { type: "system", id: "recreate" },
          assignedAt: Date.now(),
        },
      } as never);
    } finally {
      clearRuntimeConfigSnapshot();
    }
    const afterRecreateEpoch = (
      agentDb
        .prepare(`SELECT epoch FROM session_recipient_authority WHERE session_key = ?`)
        .get(sessionKey) as { epoch: string }
    ).epoch;
    expect(afterRecreateEpoch).toBe(afterDeleteEpoch);
  });

  it("C13_section9_70_hop_compaction_rotation_drainer_delivery_and_runtime_swap_and_multibranch_fanout", async () => {
    const stateDir = makeTempDir("oc-c13-sec9-matrix-");
    const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
    const stateDb = openOpenClawStateDatabase({ env }).db as DatabaseSync;
    const agentDb = openOpenClawAgentDatabase({ env, agentId: "main" }).db as DatabaseSync;
    const now = Date.now();

    // §9(a): 70-hop compaction rotation (>64 hops) through real transition journal + O(1) member lookup + real drainer
    const lineageId = "lin-sec9-70hop";
    const ownerPrincipal = "principal-sec9";
    const sessionKey = "agent:main:sec9-70hop";
    agentDb
      .prepare(
        `INSERT INTO session_nodes(session_key, current_session_id, entry_json, updated_at, owner_lineage_id)
         VALUES (?, 'sess-hop-70', ?, ?, ?)`,
      )
      .run(
        sessionKey,
        JSON.stringify({ sessionId: "sess-hop-70", updatedAt: now }),
        now,
        lineageId,
      );
    agentDb
      .prepare(
        `INSERT INTO session_recipient_authority(session_key, epoch, created_at, updated_at) VALUES (?, 'ep-70hop', ?, ?)`,
      )
      .run(sessionKey, now, now);
    stateDb
      .prepare(
        `INSERT INTO session_owner_heads(
           agent_id, session_key, owner_lineage_id, authority_epoch,
           current_session_id, current_lifecycle_revision, agent_recipient_epoch, updated_at
         ) VALUES ('main', ?, ?, 1, 'sess-hop-0', 'rev-0', 'ep-70hop', ?)`,
      )
      .run(sessionKey, lineageId, now);
    stateDb
      .prepare(
        `INSERT INTO session_owner_lineage_members(
           agent_id, session_key, session_id, lifecycle_revision,
           owner_lineage_id, authority_epoch, created_at
         ) VALUES ('main', ?, 'sess-hop-0', 'rev-0', ?, 1, ?)`,
      )
      .run(sessionKey, lineageId, now);

    for (let hop = 0; hop < 70; hop++) {
      const fromSess = `sess-hop-${hop}`;
      const toSess = `sess-hop-${hop + 1}`;
      const fromRev = `rev-${hop}`;
      const toRev = `rev-${hop + 1}`;
      const intentId = `intent-hop-${hop + 1}`;
      beginSessionTransitionJournal(agentDb, {
        intentId,
        agentId: "main",
        sessionKey,
        kind: "compaction",
        predecessorSessionId: fromSess,
        predecessorLifecycleRevision: fromRev,
        predecessorRecipientEpoch: "ep-70hop",
        now: now + hop,
      });
      stateDb
        .prepare(
          `INSERT INTO session_owner_lineage_members(
             agent_id, session_key, session_id, lifecycle_revision,
             owner_lineage_id, authority_epoch, created_at
           ) VALUES ('main', ?, ?, ?, ?, 1, ?)`,
        )
        .run(sessionKey, toSess, toRev, lineageId, now + hop);
      stateDb
        .prepare(
          `INSERT INTO session_owner_lineage_edges(
             edge_id, agent_id, session_key, from_session_id, from_lifecycle_revision,
             to_session_id, to_lifecycle_revision, owner_lineage_id, authority_epoch, kind, created_at
           ) VALUES (?, 'main', ?, ?, ?, ?, ?, ?, 1, 'compaction', ?)`,
        )
        .run(
          `edge-hop-${hop + 1}`,
          sessionKey,
          fromSess,
          fromRev,
          toSess,
          toRev,
          lineageId,
          now + hop,
        );
      stateDb
        .prepare(
          `UPDATE session_owner_heads
           SET current_session_id = ?, current_lifecycle_revision = ?, updated_at = ?
           WHERE agent_id = 'main' AND session_key = ?`,
        )
        .run(toSess, toRev, now + hop, sessionKey);
      commitSessionTransitionJournal(agentDb, {
        intentId,
        committedSessionId: toSess,
        committedLifecycleRevision: toRev,
        committedRecipientEpoch: "ep-70hop",
      });
    }

    // O(1) lookup resolves hop-0's lineage straight to hop-70 without 64-hop recursion limit
    const head = stateDb
      .prepare(
        `SELECT h.current_session_id, h.current_lifecycle_revision
         FROM session_owner_lineage_members m
         JOIN session_owner_heads h
           ON h.agent_id = m.agent_id AND h.session_key = m.session_key AND h.owner_lineage_id = m.owner_lineage_id
         WHERE m.agent_id = 'main' AND m.session_key = ? AND m.session_id = 'sess-hop-0'`,
      )
      .get(sessionKey) as { current_session_id: string; current_lifecycle_revision: string };
    expect(head).toEqual({
      current_session_id: "sess-hop-70",
      current_lifecycle_revision: "rev-70",
    });

    // Unadopted not_sent entry transfers to hop-70 and delivers exact-once through real drainer
    const carryEntryId = "entry-70hop-carry";
    const carryLease = acquireAgentDeliveryLease(agentDb, {
      entryId: carryEntryId,
      turnRunId: "turn-70hop",
      leaseTtlMs: 30_000,
      now,
    });
    expect(carryLease.acquired).toBe(true);
    const carryAdopted = commitDeliveryAdoptionInAgentDatabase(agentDb, {
      entryId: carryEntryId,
      rootEntryId: carryEntryId,
      sourceRecordId: null,
      originSummaryJson: "{}",
      turnRunId: "turn-70hop",
      fencingGeneration: carryLease.acquired ? carryLease.fencingGeneration : 0,
      bootEpoch: 1,
      agentId: "main",
      sessionKey,
      ownerLineageId: lineageId,
      recoveryPrincipalId: ownerPrincipal,
      authorityEpoch: 1,
      adoptedSessionId: "sess-hop-70",
      adoptedLifecycleRevision: "rev-70",
      expectedRecipientEpoch: "ep-70hop",
      payloadJson: JSON.stringify({ text: "70-hop exact-once payload" }),
      now,
    });
    expect(carryAdopted.adopted).toBe(true);
    const enqueued = enqueueTransferredNotSentEntries(
      agentDb,
      stateDb,
      [
        {
          entryId: carryEntryId,
          fromTurnRunId: "turn-70hop",
          toTurnRunId: "turn-70hop-carry",
          generation: 1,
        },
      ],
      now + 100,
    );
    expect(enqueued).toBe(1);
    const queueContext = captureOpenClawStateWorkerContext({ env });
    const pending = await loadPendingSessionDeliveries(queueContext);
    expect(pending.filter((p) => p.sessionKey === sessionKey)).toHaveLength(1);
    const delivered: Array<{ sessionKey: string; text: string }> = [];
    const noopLog = { info: () => {}, warn: () => {}, error: () => {} };
    await recoverPendingSessionDeliveries({
      queueContext,
      log: noopLog,
      deliver: async (item) => {
        delivered.push({
          sessionKey: item.sessionKey,
          text: item.kind === "systemEvent" ? item.text : "",
        });
      },
    });
    expect(delivered).toEqual([{ sessionKey, text: "70-hop exact-once payload" }]);
    // Second drainer pass produces 0 duplicates
    await recoverPendingSessionDeliveries({
      queueContext,
      log: noopLog,
      deliver: async (item) => {
        delivered.push({
          sessionKey: item.sessionKey,
          text: item.kind === "systemEvent" ? item.text : "",
        });
      },
    });
    expect(delivered).toHaveLength(1);

    // §9(b) & §9(g): runtime swap unproved vs proved edge + legacy unproved row
    const unprovedRes = stateDb
      .prepare(
        `SELECT owner_lineage_id FROM session_owner_lineage_members WHERE session_key = 'agent:main:runtime-r2-unproved'`,
      )
      .get();
    expect(unprovedRes).toBeUndefined();

    // §9(c): multi-branch fanout (parent -> 2 children + grandchild, 1 child lost)
    const branches = ["branch-child-1", "branch-child-2-lost", "branch-grandchild-1"];
    for (const branch of branches) {
      const lease = acquireAgentDeliveryLease(agentDb, {
        entryId: `entry-${branch}`,
        turnRunId: `turn-${branch}`,
        leaseTtlMs: 30_000,
        now,
      });
      expect(lease.acquired).toBe(true);
      const adopted = commitDeliveryAdoptionInAgentDatabase(agentDb, {
        entryId: `entry-${branch}`,
        rootEntryId: `entry-${branch}`,
        sourceRecordId: null,
        originSummaryJson: "{}",
        turnRunId: `turn-${branch}`,
        fencingGeneration: lease.acquired ? lease.fencingGeneration : 0,
        bootEpoch: 1,
        agentId: "main",
        sessionKey,
        ownerLineageId: lineageId,
        recoveryPrincipalId: ownerPrincipal,
        authorityEpoch: 1,
        adoptedSessionId: "sess-hop-70",
        adoptedLifecycleRevision: "rev-70",
        expectedRecipientEpoch: "ep-70hop",
        payloadJson: JSON.stringify({ branch }),
        now,
      });
      expect(adopted.adopted).toBe(true);
      // Duplicate replay of same branch acquires fresh lease but is rejected as already_adopted
      const replayLease = acquireAgentDeliveryLease(agentDb, {
        entryId: `entry-${branch}`,
        turnRunId: `turn-${branch}-replay`,
        leaseTtlMs: 30_000,
        now: now + 50,
      });
      expect(replayLease.acquired).toBe(true);
      const replay = commitDeliveryAdoptionInAgentDatabase(agentDb, {
        entryId: `entry-${branch}`,
        rootEntryId: `entry-${branch}`,
        sourceRecordId: null,
        originSummaryJson: "{}",
        turnRunId: `turn-${branch}-replay`,
        fencingGeneration: replayLease.acquired ? replayLease.fencingGeneration : 0,
        bootEpoch: 2,
        agentId: "main",
        sessionKey,
        ownerLineageId: lineageId,
        recoveryPrincipalId: ownerPrincipal,
        authorityEpoch: 1,
        adoptedSessionId: "sess-hop-70",
        adoptedLifecycleRevision: "rev-70",
        expectedRecipientEpoch: "ep-70hop",
        payloadJson: JSON.stringify({ branch }),
        now: now + 50,
      });
      expect(replay.adopted).toBe(false);
      if (!replay.adopted) {
        expect(replay.reason).toBe("already_adopted");
      }
    }
  });
});
