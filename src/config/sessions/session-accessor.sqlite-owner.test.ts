import { afterEach, describe, expect, it } from "vitest";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import {
  FIRST_USE_ADDITIVE_AGENT_COLUMN_DEFINITIONS,
  SESSION_OWNER_COLUMN_DEFINITIONS,
} from "../../state/openclaw-agent-db-additive-columns.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import {
  closeOpenClawAgentDatabasesAsync,
  closeOpenClawAgentDatabasesForTest,
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import { setRuntimeConfigSnapshot } from "../runtime-snapshot.js";
import {
  assignSessionOwner,
  loadSessionEntry,
  upsertSessionEntryCore,
} from "./session-accessor.js";
import { retainPreparedSessionEntryPredicate } from "./session-accessor.sqlite-entry-cache-publication-state.js";
import { replaceSessionOwnerInTransaction } from "./session-accessor.sqlite-owner.js";
import { assignSessionOwnerInWorker } from "./session-metadata-write.async.js";
import { captureSessionRecipientAuthority } from "./session-sharing-store.async.js";

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
});

describe("SQLite session owner assignment", () => {
  it("drops released predicate rows and refuses late acknowledgements", () => {
    const entry = { sessionId: "retained", updatedAt: 1 };
    const predicate = retainPreparedSessionEntryPredicate({
      databaseIdentity: "file:released-predicate",
      sessionKey: "agent:main:released",
      entry,
      acquiring: true,
      matches: (before, after) => before?.sessionId === after?.sessionId,
    });
    predicate.release();
    expect(predicate.readRetainedEntry()).toBeUndefined();
    expect(predicate.acknowledge(entry, predicate.captureRevision())).toBe(false);
    expect(predicate.readRetainedEntry()).toBeUndefined();
    expect(predicate.isCurrent()).toBe(false);
  });
  it("guards incognito owner assignments without querying session rows", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      setRuntimeConfigSnapshot({});
      const scope = {
        agentId: "main",
        env: state.env,
        sessionKey: "agent:main:dashboard:incognito-owner",
      };
      const entry = {
        sessionId: "incognito-owner",
        updatedAt: 1,
        lifecycleRevision: "original-generation",
        incognito: true as const,
        createdActor: { type: "human" as const, source: "profile" as const, id: "creator" },
      };
      await upsertSessionEntryCore(scope, entry);
      const sql = observeHostDataSql();
      const assignment = {
        actor: { type: "agent" as const, id: "research" },
        assignedBy: { type: "human" as const, id: "creator" },
        assignedAt: 1234,
      };
      const params = {
        owner: assignment.actor,
        assignedBy: assignment.assignedBy,
        assignedAt: assignment.assignedAt,
        expectedSessionId: entry.sessionId,
        expectedEntry: entry,
      };
      try {
        await expect(assignSessionOwnerInWorker(scope, params)).resolves.toEqual(assignment);
        await expect(
          assignSessionOwnerInWorker(scope, { ...params, expectedSessionId: "replaced-session" }),
        ).rejects.toThrow("session changed before collaboration mutation");
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
      }
      expect(loadSessionEntry(scope)?.owner).toEqual(assignment);
    });
  });

  it("refuses stale session identity and lifecycle before assigning an owner", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      setRuntimeConfigSnapshot({});
      const scope = {
        agentId: "main",
        env: state.env,
        sessionKey: "agent:main:guarded-owner",
      };
      await upsertSessionEntryCore(scope, {
        sessionId: "session-original",
        updatedAt: 1,
        lifecycleRevision: "original-generation",
        createdActor: { type: "human", source: "profile", id: "profile-creator" },
      });
      const expectedEntry = loadSessionEntry(scope)!;
      const assignment = {
        owner: { type: "agent" as const, id: "research" },
        assignedBy: { type: "human" as const, id: "profile-assigner" },
      };
      expect(() =>
        assignSessionOwner(scope, { ...assignment, expectedSessionId: "session-replaced" }),
      ).toThrow("session changed before owner assignment");
      expect(loadSessionEntry(scope)?.owner).toBeUndefined();

      await upsertSessionEntryCore(scope, {
        ...expectedEntry,
        lifecycleRevision: "replacement-generation",
      });
      expect(() =>
        assignSessionOwner(scope, {
          ...assignment,
          expectedSessionId: expectedEntry.sessionId,
          expectedEntry,
        }),
      ).toThrow("session ownership changed before owner assignment");
      expect(loadSessionEntry(scope)?.owner).toBeUndefined();
    });
  });

  it("lazily adds bare columns and preserves the assignment across reopen", async () => {
    await withOpenClawTestState({ scenario: "minimal" }, async (state) => {
      setRuntimeConfigSnapshot({});
      const scope = {
        agentId: "main",
        env: state.env,
        sessionKey: "agent:main:owned-session",
      };
      await upsertSessionEntryCore(scope, {
        sessionId: "session-owned",
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: "profile-creator" },
      });
      const initial = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      for (const { columnName, tableName } of FIRST_USE_ADDITIVE_AGENT_COLUMN_DEFINITIONS) {
        initial.db.exec(`ALTER TABLE ${tableName} DROP COLUMN ${columnName};`);
      }
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();

      expect(loadSessionEntry(scope)).toMatchObject({
        createdActor: { type: "human", source: "profile", id: "profile-creator" },
      });
      expect(loadSessionEntry(scope)?.owner).toBeUndefined();

      expect(() =>
        runOpenClawAgentWriteTransaction(
          () => {
            expect(
              assignSessionOwner(scope, {
                owner: { type: "agent", id: "rolled-back-owner" },
                assignedBy: { type: "human", id: "profile-assigner" },
                assignedAt: 1233,
              }),
            ).not.toBeNull();
            throw new Error("roll back owner schema");
          },
          { agentId: "main", env: state.env },
        ),
      ).toThrow("roll back owner schema");
      expect(loadSessionEntry(scope)?.owner).toBeUndefined();

      const assignment = {
        actor: { type: "agent" as const, id: "research" },
        assignedBy: { type: "human" as const, id: "profile-assigner" },
        assignedAt: 1234,
      };
      const database = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      const identity = readOpenClawAgentDatabaseIdentity(database).identity;
      if (typeof identity !== "string") {
        throw new Error("Expected a physical owner-assignment database");
      }
      const predicate = retainPreparedSessionEntryPredicate({
        databaseIdentity: `file:${identity}`,
        sessionKey: scope.sessionKey,
        entry: loadSessionEntry(scope),
        matches: (before, after) => before?.owner?.actor.id === after?.owner?.actor.id,
      });
      try {
        expect(predicate.isCurrent()).toBe(true);
        expect(
          assignSessionOwner(scope, {
            owner: assignment.actor,
            assignedBy: assignment.assignedBy,
            assignedAt: assignment.assignedAt,
          }),
        ).toEqual(assignment);
        expect(predicate.isCurrent()).toBe(false);
      } finally {
        predicate.release();
      }
      expect(loadSessionEntry(scope)?.owner).toEqual(assignment);

      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
      expect(loadSessionEntry(scope)?.owner).toEqual(assignment);
      const reopened = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      const columns = reopened.db.prepare("PRAGMA table_info(session_nodes)").all() as Array<{
        name: string;
        notnull: number;
        dflt_value: unknown;
        type: string;
      }>;
      expect(columns.some((column) => column.name === "legacy_acp_migration_json")).toBe(false);
      for (const definition of SESSION_OWNER_COLUMN_DEFINITIONS) {
        expect(columns.find((column) => column.name === definition.columnName)).toMatchObject({
          type: definition.dataType,
          notnull: 0,
          dflt_value: null,
        });
      }
    });
  });

  it("rotates session_recipient_authority.epoch inside replaceSessionOwnerInTransaction whenever effective owner changes", async () => {
    await withOpenClawTestState("openclaw-sqlite-owner-rotate-", async (state) => {
      setRuntimeConfigSnapshot({});
      const scope = { sessionKey: "agent:main:direct-replace-rotate", env: state.env };
      await upsertSessionEntryCore(scope, {
        sessionId: "sess-direct-replace",
        updatedAt: 1000,
      });
      assignSessionOwner(scope, {
        owner: { type: "human", id: "owner-A" },
        assignedBy: { type: "human", id: "owner-A" },
        assignedAt: 1001,
      });
      const before = await captureSessionRecipientAuthority(scope);

      // Direct call to replaceSessionOwnerInTransaction (changing owner A -> B) MUST rotate epoch
      runOpenClawAgentWriteTransaction(
        (database) => {
          const replaced = replaceSessionOwnerInTransaction(database, scope.sessionKey, {
            actor: { type: "human", id: "owner-B" },
            assignedBy: { type: "human", id: "owner-A" },
            assignedAt: 1002,
          });
          expect(replaced).toBe(true);
        },
        { agentId: "main", env: state.env },
      );
      const afterChange = await captureSessionRecipientAuthority(scope);
      expect(afterChange.epoch).not.toBe(before.epoch);

      // Rewriting the SAME owner B MUST NOT spuriously rotate epoch
      runOpenClawAgentWriteTransaction(
        (database) => {
          const replaced = replaceSessionOwnerInTransaction(database, scope.sessionKey, {
            actor: { type: "human", id: "owner-B" },
            assignedBy: { type: "human", id: "owner-B" },
            assignedAt: 1003,
          });
          expect(replaced).toBe(true);
        },
        { agentId: "main", env: state.env },
      );
      const afterSame = await captureSessionRecipientAuthority(scope);
      expect(afterSame.epoch).toBe(afterChange.epoch);

      // Item 6 Part 1: handover MUST rotate owner_lineage_id AND commit a 'handover' transition journal row!
      const db = openOpenClawAgentDatabase({ agentId: "main", env: state.env })
        .db as import("node:sqlite").DatabaseSync;
      const nodeBeforeC = db
        .prepare(`SELECT owner_lineage_id FROM session_nodes WHERE session_key = ?`)
        .get(scope.sessionKey) as { owner_lineage_id: string | null };
      assignSessionOwner(scope, {
        owner: { type: "human", id: "owner-C" },
        assignedBy: { type: "human", id: "owner-B" },
        assignedAt: 1004,
      });
      const nodeAfterC = db
        .prepare(`SELECT owner_lineage_id FROM session_nodes WHERE session_key = ?`)
        .get(scope.sessionKey) as { owner_lineage_id: string | null };
      expect(nodeAfterC.owner_lineage_id).toBeTruthy();
      expect(nodeAfterC.owner_lineage_id).not.toBe(nodeBeforeC.owner_lineage_id);

      const journalRows = db
        .prepare(
          `SELECT kind, status FROM session_transition_journal WHERE session_key = ? AND kind = 'handover'`,
        )
        .all(scope.sessionKey) as Array<{ kind: string; status: string }>;
      expect(journalRows.length).toBeGreaterThanOrEqual(2);
      expect(journalRows.every((r) => r.status === "committed")).toBe(true);
    });
  });

  it("C13_item6_part4_owner_lineage_id_stamped_on_transcript_writes_and_filtered_after_handover_and_cold_restart", async () => {
    const { appendTranscriptEventsInTransaction } =
      await import("./session-accessor.sqlite-transcript-store.js");
    const { loadTranscriptEventsFromDatabase } = await import("./session-accessor.sqlite-read.js");
    await withOpenClawTestState("openclaw-item6-part4-lineage-", async (state) => {
      setRuntimeConfigSnapshot({});
      const scope = { sessionKey: "agent:main:handover-isolation", env: state.env };
      await upsertSessionEntryCore(scope, {
        sessionId: "sess-handover-iso",
        updatedAt: 1000,
      });
      // Assign owner-A -> stamps lin-A on session_nodes
      assignSessionOwner(scope, {
        owner: { type: "human", id: "owner-A" },
        assignedBy: { type: "human", id: "owner-A" },
        assignedAt: 1001,
      });
      const dbA = openOpenClawAgentDatabase({ agentId: "main", env: state.env });
      const linA = (
        dbA.db
          .prepare(`SELECT owner_lineage_id FROM session_nodes WHERE session_key = ?`)
          .get(scope.sessionKey) as { owner_lineage_id: string | null }
      ).owner_lineage_id;
      expect(linA).toBeTruthy();

      // Append owner-A's private transcript event through real appendTranscriptEventsInTransaction
      runOpenClawAgentWriteTransaction(
        (database) => {
          appendTranscriptEventsInTransaction(
            database,
            { sessionId: "sess-handover-iso", sessionKey: scope.sessionKey },
            [
              {
                type: "message",
                id: "msg-owner-A",
                timestamp: new Date(1002).toISOString(),
                message: { role: "user", content: "owner-A confidential payload" },
              },
            ],
          );
        },
        { agentId: "main", env: state.env },
      );
      const stamped = dbA.db
        .prepare(`SELECT owner_lineage_id FROM transcript_events WHERE session_id = ?`)
        .all("sess-handover-iso") as Array<{ owner_lineage_id: string | null }>;
      expect(stamped.length).toBeGreaterThanOrEqual(1);
      expect(stamped.every((r) => r.owner_lineage_id === linA)).toBe(true);

      // Handover to owner-B -> rotates owner_lineage_id to lin-B
      assignSessionOwner(scope, {
        owner: { type: "human", id: "owner-B" },
        assignedBy: { type: "human", id: "owner-A" },
        assignedAt: 1005,
      });

      // Cold restart: close all agent DBs and reopen fresh
      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
      const dbB = openOpenClawAgentDatabase({ agentId: "main", env: state.env });

      // Replacement owner-B reading through canonical loadTranscriptEventsFromDatabase sees 0 old-owner bytes!
      const visibleToB = loadTranscriptEventsFromDatabase(dbB, "sess-handover-iso");
      expect(
        visibleToB.some((ev) => JSON.stringify(ev).includes("owner-A confidential payload")),
      ).toBe(false);

      // New event appended under owner-B IS visible to owner-B
      runOpenClawAgentWriteTransaction(
        (database) => {
          appendTranscriptEventsInTransaction(
            database,
            { sessionId: "sess-handover-iso", sessionKey: scope.sessionKey },
            [
              {
                type: "message",
                id: "msg-owner-B",
                timestamp: new Date(1006).toISOString(),
                message: { role: "user", content: "owner-B fresh message" },
              },
            ],
          );
        },
        { agentId: "main", env: state.env },
      );
      const visibleAfterB = loadTranscriptEventsFromDatabase(dbB, "sess-handover-iso");
      expect(
        visibleAfterB.some((ev) => JSON.stringify(ev).includes("owner-B fresh message")),
      ).toBe(true);
      expect(
        visibleAfterB.some((ev) => JSON.stringify(ev).includes("owner-A confidential payload")),
      ).toBe(false);
    });
  });
});
