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
import { assignSessionOwnerInWorker } from "./session-metadata-write.async.js";

afterEach(() => {
  closeOpenClawAgentDatabasesForTest();
});

type OwnerScope = { agentId: string; env: NodeJS.ProcessEnv; sessionKey: string };
function withOwnerScope(key: string, run: (scope: OwnerScope) => Promise<void>) {
  return withOpenClawTestState({ scenario: "minimal" }, async ({ env }) => {
    setRuntimeConfigSnapshot({});
    await run({ agentId: "main", env, sessionKey: `agent:main:${key}` });
  });
}
const actor = { type: "agent", id: "research" } as const;
const attribution = {
  assignedBy: { type: "agent", id: "intake" },
  sourceProfileId: "profile-assigner",
  assignedAt: 1234,
} as const;
const update = { owner: actor, ...attribution };
const expected = { actor, ...attribution };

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
  it("guards incognito owner assignments without querying session rows", () =>
    withOwnerScope("dashboard:incognito-owner", async (scope) => {
      const entry = {
        sessionId: "incognito-owner",
        updatedAt: 1,
        lifecycleRevision: "original-generation",
        incognito: true as const,
        createdActor: {
          type: "human" as const,
          source: "profile" as const,
          id: attribution.sourceProfileId,
        },
      };
      await upsertSessionEntryCore(scope, entry);
      const sql = observeHostDataSql();
      const params = {
        ...update,
        expectedSessionId: entry.sessionId,
        expectedEntry: entry,
      };
      try {
        await expect(assignSessionOwnerInWorker(scope, params)).resolves.toEqual(expected);
        await expect(
          assignSessionOwnerInWorker(scope, { ...params, expectedSessionId: "replaced-session" }),
        ).rejects.toThrow("session changed before collaboration mutation");
        expect(sql.queries).toEqual([]);
      } finally {
        sql.restore();
      }
      expect(loadSessionEntry(scope)?.owner).toEqual(expected);
    }));

  it("refuses stale session identity and lifecycle before assigning an owner", () =>
    withOwnerScope("guarded-owner", async (scope) => {
      await upsertSessionEntryCore(scope, {
        sessionId: "session-original",
        updatedAt: 1,
        lifecycleRevision: "original-generation",
        createdActor: { type: "human", source: "profile", id: "profile-creator" },
      });
      const expectedEntry = loadSessionEntry(scope)!;
      expect(expectedEntry.legacySourceProfileId).toBeUndefined();
      expect(() =>
        assignSessionOwner(scope, { ...update, expectedSessionId: "session-replaced" }),
      ).toThrow("session changed before owner assignment");
      expect(loadSessionEntry(scope)?.owner).toBeUndefined();

      await upsertSessionEntryCore(scope, {
        ...expectedEntry,
        lifecycleRevision: "replacement-generation",
      });
      expect(() =>
        assignSessionOwner(scope, {
          ...update,
          expectedSessionId: expectedEntry.sessionId,
          expectedEntry,
        }),
      ).toThrow("session ownership changed before owner assignment");
      expect(loadSessionEntry(scope)?.owner).toBeUndefined();
    }));

  it("lazily adds bare columns and preserves the assignment across reopen", () =>
    withOwnerScope("owned-session", async (scope) => {
      await upsertSessionEntryCore(scope, {
        sessionId: "session-owned",
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: "profile-creator" },
      });
      const initial = openOpenClawAgentDatabase(scope);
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
        runOpenClawAgentWriteTransaction(() => {
          expect(
            assignSessionOwner(scope, {
              ...update,
              owner: { type: "agent", id: "rolled-back-owner" },
              assignedAt: 1233,
            }),
          ).not.toBeNull();
          throw new Error("roll back owner schema");
        }, scope),
      ).toThrow("roll back owner schema");
      expect(loadSessionEntry(scope)?.owner).toBeUndefined();

      const database = openOpenClawAgentDatabase(scope);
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
        expect(assignSessionOwner(scope, update)).toEqual(expected);
        expect(predicate.isCurrent()).toBe(false);
      } finally {
        predicate.release();
      }
      expect(loadSessionEntry(scope)?.owner).toEqual(expected);

      await closeOpenClawAgentDatabasesAsync();
      closeOpenClawAgentDatabasesForTest();
      expect(loadSessionEntry(scope)?.owner).toEqual(expected);
      const reopened = openOpenClawAgentDatabase(scope);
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
    }));
});
