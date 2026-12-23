import { describe, expect, it } from "vitest";
import { installDatabaseProcessRole } from "../../infra/database-engine/admission-scope.js";
import {
  mixedAgentConnection,
  useMixedAgentPair,
} from "../../infra/database-engine/mixed-agent.conformance.test-support.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import { withScopedOpenClawAgentDatabaseReadOnly } from "../../state/openclaw-agent-db-readonly-scope.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import {
  openOpenClawAgentDatabase,
  runOpenClawAgentWriteTransaction,
} from "../../state/openclaw-agent-db.js";
import { listTranscriptArchivesFromDatabase } from "./session-accessor.sqlite-archive-metadata.js";

describe.skipIf(!mixedAgentConnection)("PostgreSQL archive inventory", () => {
  useMixedAgentPair("postgres", "postgres");

  it("lists ordered archives for bulk and single-session selections", () => {
    installDatabaseProcessRole("cli-oneshot");
    const database = openOpenClawAgentDatabase({ agentId: "main" });
    const names = Array.from({ length: 10 }, (_, index) => `pg${index}.jsonl.deleted.zst`);
    runOpenClawAgentWriteTransaction(
      (writable) =>
        executeSqliteQuerySync(
          writable.db,
          getNodeSqliteKysely<Pick<DB, "session_transcript_archives">>(writable.db)
            .insertInto("session_transcript_archives")
            .values(
              names.map((name, index) => ({
                session_id: `pg${index}`,
                generation: "g",
                session_key: `agent:main:pg${index}`,
                reason: "deleted",
                encoding: "zstd",
                archive_blob: new Uint8Array(1024),
                archive_sha256: "0".repeat(64),
                archive_name: name,
                created_at: names.length - index,
              })),
            ),
        ),
      { agentId: "main", path: database.path },
    );
    const read = (selectors: string[], archiveNames: string[]) => {
      const result = withScopedOpenClawAgentDatabaseReadOnly(
        (opened) => {
          expect(isPostgresSqlConnection(opened.db)).toBe(true);
          return listTranscriptArchivesFromDatabase(opened, "main", selectors, archiveNames);
        },
        { agentId: "main", path: database.path },
      );
      expect(result.found).toBe(true);
      return result.found ? result.value : [];
    };
    expect(read([], names).map((archive) => archive.archiveName)).toEqual(names.toReversed());
    expect(read(["pg3"], [])).toEqual([
      {
        archiveName: names[3],
        sessionId: "pg3",
        sessionKey: "agent:main:pg3",
        createdAt: names.length - 3,
        agentId: "main",
      },
    ]);
  });
});
