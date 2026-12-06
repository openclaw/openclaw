// Upgrade source discovery precedes schema migration. Read only the durable key and
// the two policy fields needed to select a sandbox copy; never admit a runtime handle.
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { PersistedSandboxSession } from "../../agents/sandbox/runtime-status.js";
import {
  inspectPhysicalStoreInProcess,
  readEngineAnchorIdentity,
} from "../../infra/database-engine/physical-store-inspection.js";
import { withDatabasePortConnection } from "../../infra/database-engine/port-provider.js";
import { readPostgresStoreMetadata } from "../../infra/database-engine/postgres-store-metadata.js";
import { quoteSqliteIdentifier as quote } from "../../infra/sqlite-schema-sql.js";
import {
  openSqliteReadOnlyDatabase,
  prepareArtifactPreservingSqliteRead,
} from "../../infra/sqlite-snapshot-source.js";
import {
  readJsonPredicateScalar,
  scanJsonObjectFields,
} from "../../state/json-predicate-fields.js";
import type { ExistingAgentSchemaMeta } from "../../state/openclaw-agent-db-metadata.js";
import {
  assertCurrentAgentSchemaMetadata,
  assertSupportedAgentSchemaVersion,
  readExistingAgentSchemaMeta,
} from "../../state/openclaw-agent-db-schema-read.js";
import {
  isIncognitoOpenClawAgentSqlitePath,
  resolveOpenClawAgentSqlitePath,
} from "../../state/openclaw-agent-db.paths.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import { resolveSqliteScope } from "./session-accessor.sqlite-read-scope.js";
import { toDatabaseOptions } from "./session-accessor.sqlite-scope-helpers.js";
import { resolveSqliteTargetFromSessionStorePath } from "./session-sqlite-target.js";

export type WorkspaceMigrationSessionScope = {
  storePath: string;
  agentId: string;
  env: NodeJS.ProcessEnv;
  cfg: OpenClawConfig;
};

export async function inspectWorkspaceMigrationSessions(
  scope: WorkspaceMigrationSessionScope,
  registeredDatabases: readonly { agentId: string; path: string }[],
  isolatedReader: boolean,
): Promise<PersistedSandboxSession[]> {
  const target = resolveSqliteTargetFromSessionStorePath(scope.storePath, {
    ...scope,
    registeredDatabases,
  });
  const owner = toDatabaseOptions(
    resolveSqliteScope({ ...scope, sessionKey: "" }, undefined, target),
  );
  const pathname = resolveOpenClawAgentSqlitePath(owner);
  if (
    isIncognitoOpenClawAgentSqlitePath(pathname, owner) ||
    !fs.statSync(pathname, { throwIfNoEntry: false })?.size
  ) {
    return [];
  }
  const sessions: PersistedSandboxSession[] = [];
  const append = (row: Record<string, unknown>) => {
    if (
      typeof row.session_key !== "string" ||
      (row.entry_json !== null && typeof row.entry_json !== "string")
    ) {
      throw new Error("Invalid stored sandbox session row");
    }
    const fields = scanJsonObjectFields(row.entry_json ?? "{}", ["sandbox", "sandboxMode"]);
    if (!fields.valid) {
      throw new Error("Invalid stored sandbox session policy");
    }
    sessions.push({
      sessionKey: row.session_key,
      entry: {
        ...(readJsonPredicateScalar(fields.last.get("sandbox")) === "required"
          ? { sandbox: "required" }
          : {}),
        ...(readJsonPredicateScalar(fields.last.get("sandboxMode")) === "off"
          ? { sandboxMode: "off" }
          : {}),
      },
    });
  };
  const inspect = (db: DatabaseSync) => {
    const anchor = readEngineAnchorIdentity(db, pathname);
    if (anchor.engine === "sqlite") {
      readSqlitePolicies(db);
    }
    return anchor;
  };
  let anchor;
  if (isolatedReader) {
    anchor = await inspectPhysicalStoreInProcess(pathname, true, inspect);
  } else {
    await prepareArtifactPreservingSqliteRead(pathname);
    using db = openSqliteReadOnlyDatabase(pathname);
    anchor = inspect(db);
  }
  if (anchor.engine === "postgres") {
    await withDatabasePortConnection(
      scope.cfg,
      async (client) => {
        // Anchor identity, agent ownership and session policy must describe one image.
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const metadata = await readPostgresStoreMetadata(client, anchor);
        const ns = quote(anchor.namespace);
        const { rows: owners } = await client.query<ExistingAgentSchemaMeta>(
          `SELECT role, agent_id AS "agentId", schema_version::integer AS "schemaVersion" FROM ${ns}.schema_meta WHERE meta_key = 'primary'`,
        );
        assertCurrentAgentSchemaMetadata(
          metadata.store === "agent" ? (owners[0] ?? null) : null,
          owner.agentId,
          pathname,
          metadata.version,
        );
        await client.query(
          `DECLARE workspace_sessions NO SCROLL CURSOR FOR SELECT session_key, entry_json FROM ${ns}.session_nodes ORDER BY session_key`,
        );
        for (;;) {
          const { rows } = await client.query<Record<string, unknown>>(
            "FETCH FORWARD 128 FROM workspace_sessions",
          );
          rows.forEach(append);
          if (rows.length < 128) {
            break;
          }
        }
        await client.query("COMMIT");
      },
      scope.env,
    );
  }
  return sessions;

  function readSqlitePolicies(db: DatabaseSync) {
    const version = assertSupportedAgentSchemaVersion(db, pathname);
    // The shipped schema-1 store predates SQLite sessions.
    if (version < 8) {
      return;
    }
    assertCurrentAgentSchemaMetadata(
      readExistingAgentSchemaMeta(db),
      owner.agentId,
      pathname,
      version,
    );
    // Schema 14 preserves route/history-only nodes with empty policy (backfillSessionNodes).
    const source =
      version >= 14
        ? "session_nodes"
        : `(
      SELECT keys.session_key, entries.entry_json FROM (
        SELECT session_key FROM session_entries UNION SELECT session_key FROM session_routes
        UNION SELECT session_key FROM sessions
      ) AS keys LEFT JOIN session_entries AS entries USING (session_key)
    )`;
    const rows = db // sqlite-allow-raw -- Historical source projection before current-schema admission.
      .prepare(
        `SELECT session_key, CAST(entry_json AS TEXT) AS entry_json FROM ${source} ORDER BY session_key`,
      )
      .iterate();
    for (const row of rows) {
      append(row);
    }
  }
}
