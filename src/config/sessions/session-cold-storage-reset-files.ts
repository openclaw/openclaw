import { createHash } from "node:crypto";
import { readProcessMachineIdentity } from "../../infra/current-machine-identity.js";
import { getPostgresPhysicalFacts } from "../../infra/database-engine/physical-facts.js";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../infra/kysely-sync.js";
import { isPostgresSqlConnection } from "../../infra/sql-connection.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import { readOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { DB } from "../../state/openclaw-agent-db.generated.js";
import type { SessionColdArchive } from "./session-accessor.sqlite-archive-types.js";
import { readSessionColdChunks } from "./session-cold-storage-chunks.js";

export const SESSION_RESET_COLD_FILES_SCOPE = "session-reset-cold-files";
export const SESSION_PURGE_COLD_FILES_SCOPE = "session-purge-cold-files";
type Store = Pick<OpenClawAgentDatabase, "db">;
type ColdFile = Pick<SessionColdArchive, "archive_name" | "archive_sha256">;

// A backup can carry the row into a sibling store sharing the same cold directory.
// Bind it to the admitted physical database (or PG anchor and namespace) across reopens.
export function sessionColdResetStoreBinding(
  database: Store,
  postgres: { storeId: string; namespace: string } | undefined = isPostgresSqlConnection(
    database.db,
  )
    ? getPostgresPhysicalFacts(database.db)
    : undefined,
): string {
  const { identity, birthtime } = readOpenClawAgentDatabaseIdentity(database);
  const binding = [
    readProcessMachineIdentity(),
    identity,
    birthtime,
    postgres?.storeId,
    postgres?.namespace,
  ];
  return JSON.stringify(createHash("sha256").update(JSON.stringify(binding)).digest("hex"));
}

export function retainSessionColdFilesForReset(
  database: Store,
  archive: Omit<SessionColdArchive, "archive_blob">,
  existingChunks?: readonly ColdFile[],
  custody: "reset" | "purge" = "reset",
): void {
  if (archive.storage !== "file") {
    return;
  }
  const chunks = existingChunks ?? readSessionColdChunks(database.db, archive);
  const owner = sessionColdResetStoreBinding(database);
  const db = getNodeSqliteKysely<Pick<DB, "cache_entries">>(database.db);
  const updatedAt = Date.now();
  for (const file of chunks.length ? chunks : [archive]) {
    const hash = Buffer.from(file.archive_sha256, "hex");
    executeSqliteQuerySync(
      database.db,
      db
        .insertInto("cache_entries")
        .values({
          scope:
            custody === "purge" ? SESSION_PURGE_COLD_FILES_SCOPE : SESSION_RESET_COLD_FILES_SCOPE,
          key: file.archive_name,
          value_json: owner,
          blob: hash,
          expires_at: null,
          updated_at: updatedAt,
        })
        .onConflict((c) =>
          c
            .columns(["scope", "key"])
            .doUpdateSet({ value_json: owner, blob: hash, updated_at: updatedAt }),
        ),
    );
  }
}

export function readRetainedSessionColdFiles(
  database: Store,
  options?: { purgeOnly: true; limit: number },
): ColdFile[] {
  const db = getNodeSqliteKysely<Pick<DB, "cache_entries">>(database.db);
  const query = db
    .selectFrom("cache_entries")
    .select(["key", "blob"])
    .where(
      "scope",
      "in",
      options
        ? [SESSION_PURGE_COLD_FILES_SCOPE]
        : [SESSION_RESET_COLD_FILES_SCOPE, SESSION_PURGE_COLD_FILES_SCOPE],
    )
    .where("value_json", "=", sessionColdResetStoreBinding(database));
  return executeSqliteQuerySync(
    database.db,
    options
      ? query.orderBy("updated_at").orderBy("key").limit(options.limit)
      : query.orderBy("key"),
  ).rows.map((row) => {
    if (row.blob?.length !== 32) {
      throw new Error("Invalid retained cold file digest");
    }
    return { archive_name: row.key, archive_sha256: Buffer.from(row.blob).toString("hex") };
  });
}

export function clearRetainedSessionColdFiles(database: Store): void {
  const db = getNodeSqliteKysely<Pick<DB, "cache_entries">>(database.db);
  executeSqliteQuerySync(
    database.db,
    db
      .deleteFrom("cache_entries")
      .where("scope", "in", [SESSION_RESET_COLD_FILES_SCOPE, SESSION_PURGE_COLD_FILES_SCOPE]),
  );
}
