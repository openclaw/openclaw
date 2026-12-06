// Upgrade source discovery precedes schema migration. Read only the durable key and
// the two policy fields needed to select a sandbox copy; never admit a runtime handle.
import fs from "node:fs";
import type { PersistedSandboxSession } from "../../agents/sandbox/runtime-status.js";
import { readEngineAnchorIdentity } from "../../infra/database-engine/physical-store-inspection.js";
import { withDatabasePortConnection } from "../../infra/database-engine/port-provider.js";
import { readPostgresStoreMetadata } from "../../infra/database-engine/postgres-store-metadata.js";
import { quoteSqliteIdentifier as quote } from "../../infra/sqlite-schema-sql.js";
import {
  openSqliteReadOnlyDatabase,
  prepareArtifactPreservingSqliteRead,
} from "../../infra/sqlite-snapshot-source.js";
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

type PolicyRow = { session_key: string; sandbox: unknown; sandbox_mode: unknown };

export type WorkspaceMigrationSessionScope = {
  storePath: string;
  agentId: string;
  env: NodeJS.ProcessEnv;
  cfg: OpenClawConfig;
};

export async function inspectWorkspaceMigrationSessions(
  scope: WorkspaceMigrationSessionScope,
  registeredDatabases: readonly { agentId: string; path: string }[],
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
  await prepareArtifactPreservingSqliteRead(pathname);
  using db = openSqliteReadOnlyDatabase(pathname);
  const anchor = readEngineAnchorIdentity(db, pathname);
  let rows;
  if (anchor.engine === "postgres") {
    rows = await withDatabasePortConnection(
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
        const { rows: policyRows } = await client.query<PolicyRow>(
          `SELECT session_key, entry_json::json ->> 'sandbox' AS sandbox, entry_json::json ->> 'sandboxMode' AS sandbox_mode FROM ${ns}.session_nodes ORDER BY session_key`,
        );
        await client.query("COMMIT");
        return policyRows;
      },
      scope.env,
    );
  } else {
    const version = assertSupportedAgentSchemaVersion(db, pathname);
    // The shipped schema-1 store predates SQLite sessions.
    if (version < 8) {
      return [];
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
    rows = db // sqlite-allow-raw -- Historical source projection before current-schema admission.
      .prepare(
        `SELECT session_key, entry_json ->> 'sandbox' AS sandbox, entry_json ->> 'sandboxMode' AS sandbox_mode FROM ${source} ORDER BY session_key`,
      )
      .all();
  }
  return rows.map((row) => ({
    sessionKey: String(row.session_key),
    entry: {
      ...(row.sandbox === "required" ? { sandbox: "required" as const } : {}),
      ...(row.sandbox_mode === "off" ? { sandboxMode: "off" as const } : {}),
    },
  }));
}
