import assert from "node:assert/strict";
import { describe, expect, it, vi } from "vitest";
import { recordExecutionDecisionFactInDatabase } from "../../audit/execution-decision-facts.js";
import { receipt } from "../../audit/execution-decision-facts.test-support.js";
import {
  executionIdentityFacts,
  prepareExecutionIdentityContextAtAdmission,
} from "../../audit/execution-identity.test-support.js";
import {
  openOpenClawStateDatabase,
  runOpenClawStateWriteTransaction,
} from "../../state/openclaw-state-db.js";
import { openNodeSqliteDatabase } from "../node-sqlite.js";
import { PostgresSyncConnection } from "../postgres-sync/connection.js";
import {
  beginSqliteDatabaseWrite,
  finishSqliteDatabaseWrite,
} from "../sqlite-database-admission.js";
import { withEngineStoreAdmission } from "./admission-scope.js";
import { mixedAgentConnection, useMixedAgentPair } from "./mixed-agent.conformance.test-support.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL audit retention", () => {
  useMixedAgentPair("postgres", "postgres");

  it("reuses exact bounds until rollback or another writer changes the store", () => {
    withEngineStoreAdmission(() => {
      const database = openOpenClawStateDatabase();
      const { db } = database;
      assert(db instanceof PostgresSyncConnection);
      using query = vi.spyOn(db, "query");
      const counts = () =>
        query.mock.calls
          .map(
            ([sql]) =>
              /count\(\*\).*from "(execution_decision_facts|execution_identity_contexts)"/iu.exec(
                sql,
              )?.[1],
          )
          .filter(Boolean);
      const pair = ["execution_identity_contexts", "execution_decision_facts"];
      const append = (id: number, now = id) => {
        const limits = { maxRows: 3, pruneBatchRows: 2 };
        const { contextId, executionId, runId } = prepareExecutionIdentityContextAtAdmission(
          executionIdentityFacts(`run-${id}`),
          {
            database,
            now,
            limits,
            contextId: `ctx-${id}`,
            executionId: `exec-${id}`,
            runtimeInstanceId: "runtime",
          },
        );
        recordExecutionDecisionFactInDatabase(
          { ...receipt(`fact-${id}`, now), contextId, executionId, runId },
          { database, now, limits },
        );
      };
      const expectRetained = (...ids: number[]) => {
        expect(
          db
            .prepare("SELECT context_id FROM execution_identity_contexts ORDER BY created_at")
            .all(),
        ).toEqual(ids.map((id) => ({ context_id: `ctx-${id}` })));
        expect(
          db.prepare("SELECT receipt_id FROM execution_decision_facts ORDER BY occurred_at").all(),
        ).toEqual(ids.map((id) => ({ receipt_id: `fact-${id}` })));
      };
      append(1);
      append(2);
      expect(counts()).toEqual(pair);
      expect(() =>
        runOpenClawStateWriteTransaction(
          () => {
            append(3);
            throw new Error("abort batch");
          },
          { database },
        ),
      ).toThrow("abort batch");
      query.mockClear();
      append(4);
      expectRetained(1, 2, 4);
      append(5);
      expect(counts()).toEqual(pair);
      expectRetained(2, 4, 5);

      const anchor = openNodeSqliteDatabase(database.path);
      try {
        const sibling = new PostgresSyncConnection(
          mixedAgentConnection!,
          db.schema,
          anchor,
          db.storeId,
        );
        try {
          sibling.runTransaction(() => {
            sibling.exec("DELETE FROM execution_identity_contexts WHERE created_at = 2");
            sibling.exec("DELETE FROM execution_decision_facts WHERE occurred_at = 2");
          });
        } finally {
          sibling.close();
        }
        query.mockClear();
        append(6);
        expectRetained(4, 5, 6);
        append(7);
        expect(counts()).toEqual(pair);
        expectRetained(5, 6, 7);

        query.mockClear();
        beginSqliteDatabaseWrite(anchor);
        try {
          append(8, 30 * 86_400_000 + 10);
          expectRetained(7, 8);
          expect(counts()).toEqual(pair);
        } finally {
          finishSqliteDatabaseWrite(anchor, true);
        }
      } finally {
        anchor.close();
      }
      query.mockClear();
      append(9, 30 * 86_400_000 + 11);
      expect(counts()).toEqual(pair);
      expectRetained(8, 9);
    });
  });
});
