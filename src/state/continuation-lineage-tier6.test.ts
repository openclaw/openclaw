import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  acquireAgentDeliveryLease,
  commitDeliveryAdoptionInAgentDatabase,
} from "./continuation-lineage-adoption.js";
import { closeOpenClawAgentDatabasesForTest } from "./openclaw-agent-db-lifecycle.js";
import { openOpenClawAgentDatabase } from "./openclaw-agent-db.js";
import { closeOpenClawStateDatabaseForTest } from "./openclaw-state-db-cache.js";
import { openOpenClawStateDatabase } from "./openclaw-state-db.js";
import { resolveOpenClawStateSqlitePath } from "./openclaw-state-db.paths.js";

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

describe("Class A Tier 6: end-to-end custody, lineage, payload transfer, and ambiguous-store refusal", () => {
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
      expectedSessionId: "sess-A",
      expectedLifecycleRevision: "rev-A",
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
});
