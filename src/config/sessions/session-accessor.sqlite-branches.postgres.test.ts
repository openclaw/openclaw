import { Client } from "pg";
import { describe, expect, it, vi } from "vitest";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { listSessionBranches } from "./session-accessor.sqlite-branch-list.js";
import { replaceSessionEntrySync } from "./session-accessor.sqlite-entry.js";
import { replaceTranscriptEventsSync } from "./session-accessor.sqlite-transcript-write.test-support.js";
import { sessionStoreLane } from "./session-transcript-worker-resources.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL branch list", () => {
  useMixedAgentPair("postgres", "postgres");

  it("releases the worker of an ended request while its statement still runs", async () => {
    const { path, schema } = withEngineStoreAdmission(() => {
      const database = openOpenClawAgentDatabase({ agentId: "main" });
      const row = database.db.prepare("SELECT current_schema() AS name").get();
      return { path: database.path, schema: String(row?.name) };
    });
    const scope = {
      agentId: "main",
      storePath: path,
      sessionKey: "agent:main:branches",
      sessionId: "branches",
    };
    withEngineStoreAdmission(() => {
      replaceSessionEntrySync(scope, { sessionId: scope.sessionId, updatedAt: 1 });
      replaceTranscriptEventsSync(scope, [
        { type: "session", id: scope.sessionId, version: 3 },
        {
          type: "message",
          id: "question",
          parentId: null,
          message: { role: "user", content: "hi" },
        },
      ]);
    });

    const settled: boolean[] = [];
    const runDatabaseRead = sessionStoreLane.pool.runDatabaseRead.bind(sessionStoreLane.pool);
    const reads = vi
      .spyOn(sessionStoreLane.pool, "runDatabaseRead")
      .mockImplementation((prepare, options) =>
        runDatabaseRead(prepare, {
          ...options,
          onExecutionSettled: (settlement) => {
            settled.push(settlement.retired);
            options.onExecutionSettled?.(settlement);
          },
        }),
      );
    const blocker = new Client({ connectionString: mixedAgentConnection });
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(`LOCK TABLE "${schema}".transcript_events IN ACCESS EXCLUSIVE MODE`);
      const controller = new AbortController();
      const listed = listSessionBranches({ ...scope, signal: controller.signal });
      await vi.waitFor(async () => {
        const waiting = await blocker.query(
          "SELECT 1 FROM pg_locks WHERE NOT granted AND relation = to_regclass($1)",
          [`"${schema}".transcript_events`],
        );
        expect(waiting.rowCount).toBe(1);
      }, 20_000);
      controller.abort();
      await expect(listed).resolves.toEqual({ status: "failed" });
      await vi.waitFor(() => expect(settled).toEqual([true]), 5_000);
    } finally {
      await blocker.query("ROLLBACK");
      await blocker.end();
      reads.mockRestore();
    }
    await expect(
      listSessionBranches({ ...scope, signal: new AbortController().signal }),
    ).resolves.toMatchObject({ status: "ok", branches: [{ leafEntryId: "question" }] });
  }, 60_000);
});
