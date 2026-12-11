import type { DatabaseSync } from "node:sqlite";
import { admitStoreSearch } from "../infra/database-engine/adapters.js";
import { getDatabaseEngineInput } from "../infra/database-engine/context.js";
import type { SearchSchema, StoreSchema } from "../infra/database-engine/contract.js";
import { openEngineStore } from "../infra/database-engine/open.js";
import { getPostgresPhysicalFacts } from "../infra/database-engine/physical-facts.js";
import {
  admitStoreSearchExtension,
  arePostgresSearchExtensionsAdmitted,
} from "../infra/database-engine/search-extension.js";
import {
  isPostgresSqlConnection,
  type EngineConnection,
  type PostgresSqlConnection,
} from "../infra/sql-connection.js";
import { captureSqliteSchemaFacts } from "../infra/sqlite-schema-admission.js";
import { admitSqliteSchema, getAdmittedSqliteSchemaFacts } from "../infra/sqlite-schema-facts.js";
import { runSqliteImmediateTransactionSync } from "../infra/sqlite-transaction.js";
import { VERSION } from "../version.js";
import { OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-agent-db-contract.js";
import { assertAgentDatabaseMaintenanceAuthority } from "./openclaw-agent-db-maintenance-authority.js";
import {
  publishAgentSchemaMetadata,
  readExistingAgentSchemaMeta,
} from "./openclaw-agent-db-metadata.js";
import { assertCurrentAgentSchemaMetadata } from "./openclaw-agent-db-schema-read.js";
import { createAgentPostgresMigrations } from "./openclaw-agent-postgres-migrations.js";
import { agentTranscriptSearchSchema } from "./openclaw-agent-search-schema.js";
import { agentReaderFloor } from "./openclaw-schema-versions.js";
import { agentPostgresRuntime } from "./postgres-schema.generated/agent-runtime.js";
import { agentSearchPostgresRuntime } from "./postgres-schema.generated/agent-search-runtime.js";

export function agentEngineInput() {
  return getDatabaseEngineInput("agent");
}

/** Enabled features prepare their definitions; the agent opener retains DDL custody. */
export function admitAgentEngineSearchExtensions(
  db: EngineConnection,
  definitions: Readonly<Record<string, SearchSchema>>,
  admit: (stage: "transaction" | "commit") => void,
  rebuild = false,
): void {
  if (!isPostgresSqlConnection(db)) {
    return;
  }
  if (arePostgresSearchExtensionsAdmitted(db, definitions)) {
    for (const definition of Object.values(definitions)) {
      admitStoreSearch(db, definition);
    }
    return;
  }
  db.runTransaction(
    () => {
      admit("transaction");
      for (const [name, definition] of Object.entries(definitions)) {
        admitStoreSearchExtension(db, name, definition, rebuild);
      }
    },
    {
      withCommit: (commit) => {
        admit("commit");
        commit();
      },
    },
  );
}

/** The floor a fresh store publishes; `check:schema-reader-floor` compares it with the policy. */
const FRESH_AGENT_MIN_READER = agentReaderFloor(undefined, OPENCLAW_AGENT_SCHEMA_VERSION);

export const agentEngineSchema: StoreSchema & { postgres: string } = {
  id: "agent",
  version: OPENCLAW_AGENT_SCHEMA_VERSION,
  minReader: FRESH_AGENT_MIN_READER,
  sqlite: "",
  get postgres() {
    // SQLite readers import this owner but never consume its PostgreSQL DDL or catalog.
    const value = `${agentPostgresRuntime.sql}\n${agentSearchPostgresRuntime.sql}`;
    Object.defineProperty(this, "postgres", {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return value;
  },
  postgresVectorDecoderVersion: 2,
  postgresVectorSearchVersion: 2,
  postgresTextSearchVersion: 3,
  search: agentTranscriptSearchSchema,
  get postgresMigrations() {
    // SQLite workers never need historical PostgreSQL schemas. Materialize once on first use.
    const value = createAgentPostgresMigrations(agentEngineSchema.postgres);
    Object.defineProperty(this, "postgresMigrations", {
      value,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    return value;
  },
};

function admitAgentPostgres(
  db: PostgresSqlConnection,
  agentId: string | undefined,
  pathname: string,
  fresh: boolean,
) {
  if (fresh) {
    if (agentId === undefined) {
      throw new Error("Creating an agent database requires an agent owner");
    }
    const now = Date.now();
    // sqlite-allow-raw: PostgreSQL schema bootstrap seeds the canonical singleton row.
    db.exec("INSERT INTO session_key_contract (id, main_key, updated_at) VALUES (1, 'main', 0)");
    // sqlite-allow-raw: PostgreSQL schema bootstrap seeds the canonical singleton row.
    db.exec("INSERT INTO memory_index_state (id, revision) VALUES (1, 0)");
    // sqlite-allow-raw: PostgreSQL schema bootstrap records its initial owner and version.
    db.prepare(`INSERT INTO schema_meta
      (meta_key, role, schema_version, agent_id, app_version, created_at, updated_at)
      VALUES ('primary', 'agent', ?, ?, ?, ?, ?)`).run(
      OPENCLAW_AGENT_SCHEMA_VERSION,
      agentId,
      VERSION,
      now,
      now,
    );
    publishAgentSchemaMetadata(db, {
      agentId,
      role: "agent",
      schemaVersion: OPENCLAW_AGENT_SCHEMA_VERSION,
      minReader: FRESH_AGENT_MIN_READER,
    });
  }
  const facts = getPostgresPhysicalFacts(db);
  const metadata = readExistingAgentSchemaMeta(db);
  if (!facts || metadata?.schemaVersion !== facts.version) {
    throw new Error("Agent database has no current PostgreSQL schema admission");
  }
  // Engine admission verified the selected schema and reader floor, including on historical reads.
  assertCurrentAgentSchemaMetadata(
    metadata,
    agentId ?? metadata.agentId ?? "",
    pathname,
    Math.min(facts.version, agentEngineSchema.version),
  );
  // Nested worker writes must see the identity anchor's completed native admission.
  admitSqliteSchema(db.anchor);
}

/** The existing agent owner retains the anchor and all execution/close custody. */
export function openAgentEngineStore(
  anchor: DatabaseSync,
  agentId: string | undefined,
  pathname: string,
  existingOnly: boolean | "inspect" = false,
  closeOnFailure?: (db: PostgresSqlConnection, error: unknown) => never,
  /** Short read-only leases may retain an idle PostgreSQL transport in this worker. */
  reusePostgresConnection = false,
) {
  if (agentId === undefined && !existingOnly) {
    throw new Error("Creating an agent database requires an agent owner");
  }
  const input = agentEngineInput();
  const inspectSqlite = () => {
    const facts = getAdmittedSqliteSchemaFacts(anchor) ?? captureSqliteSchemaFacts(anchor);
    return {
      hasEngineAnchor: facts.tables.has("openclaw_engine_anchor"),
      hasExistingData: [...facts.tables, ...facts.views, ...facts.triggers.keys()].some(
        (name) => name !== "openclaw_engine_anchor" && !name.startsWith("sqlite_"),
      ),
    };
  };
  const retainedPostgres = Boolean(input && inspectSqlite().hasEngineAnchor);
  const open = () =>
    openEngineStore({
      anchor,
      schema: agentEngineSchema,
      input,
      existingOnly: Boolean(existingOnly || retainedPostgres),
      existingVersion: existingOnly === "inspect",
      reusePostgresConnection,
      closeOnFailure,
      assertMigrationCurrent: assertAgentDatabaseMaintenanceAuthority,
      prepareAnchor: () => {},
      openSqlite: () => {},
      inspectSqlite,
      admitPostgres: (db, fresh) => admitAgentPostgres(db, agentId, pathname, fresh),
    });
  // Publish the anchor only after PostgreSQL commits its schema and agent identity.
  // A crash between commits can leave an unused initialized namespace, never an incomplete anchor.
  return input && !existingOnly && !retainedPostgres
    ? runSqliteImmediateTransactionSync(anchor, open)
    : open();
}
