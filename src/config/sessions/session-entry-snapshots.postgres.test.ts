import { describe, expect, it } from "vitest";
import { withEngineStoreAdmission } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { executeSqliteQuerySync } from "../../infra/kysely-sync.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { selectReadableSessionEntryRows } from "./session-accessor.sqlite-entry-query.js";
import { writeSessionEntry } from "./session-accessor.sqlite-entry-store.js";
import { parseSessionEntryJson, selectSessionEntryRows } from "./session-accessor.sqlite-status.js";
import { promptReport } from "./system-prompt-report.test-support.js";

for (const engine of ["sqlite", "postgres"] as const) {
  describe.skipIf(engine === "postgres" && !mixedAgentConnection)(
    `${engine} session entry snapshots`,
    () => {
      useMixedAgentPair("sqlite", engine);
      it("reads all snapshot fields together without dropping or mixing sparse rows", () =>
        withEngineStoreAdmission(() => {
          const options = { agentId: "main" };
          const database = openOpenClawAgentDatabase(options);
          const entries = [
            {
              sessionId: "a",
              updatedAt: 1,
              skillsSnapshot: {
                prompt: "first",
                skills: [
                  {
                    name: "reviewer",
                    source: {
                      filePath: "/synthetic/agents/reviewer.md",
                      fileHost: "gateway" as const,
                      resourceScope: "file" as const,
                    },
                  },
                ],
              },
              systemPromptReport: promptReport(1, 2, 3),
              sessionDiffBaseline: {
                version: 1 as const,
                sessionId: "a",
                root: "/synthetic",
                files: [],
              },
            },
            { sessionId: "b", updatedAt: 2 },
            { sessionId: "c", updatedAt: 3, skillsSnapshot: { prompt: "last", skills: [] } },
          ];
          const expected = entries.map((entry) => ({ ...entry, delivery: { kind: "none" } }));
          runOpenClawAgentWriteTransaction((writer) => {
            for (const entry of entries) {
              writeSessionEntry(writer, "agent:main:" + entry.sessionId, entry);
            }
          }, options);
          for (const query of [
            selectReadableSessionEntryRows(database, "full").orderBy("session_key"),
            selectSessionEntryRows(database, "full").orderBy("session_key"),
          ]) {
            const { rows } = executeSqliteQuerySync(database.db, query);
            expect(rows.map((row) => parseSessionEntryJson(row))).toEqual(expected);
            if (engine === "postgres") {
              expect(query.compile().sql.match(/from "session_entry_snapshots"/g)).toHaveLength(1);
            }
          }
          const selected = executeSqliteQuerySync(
            database.db,
            selectSessionEntryRows(database, "list", ["agent:main:c"]).orderBy("session_key"),
          );
          expect(selected.rows.map((row) => parseSessionEntryJson(row))).toEqual([
            { sessionId: "a", updatedAt: 1, delivery: { kind: "none" } },
            expected[1],
            expected[2],
          ]);
        }));
    },
  );
}
