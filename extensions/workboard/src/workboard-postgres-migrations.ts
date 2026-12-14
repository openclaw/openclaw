import {
  postgresIndexOrderingMigration,
  withLegacyPostgresIndexOrdering,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { WORKBOARD_POSTGRES_SCHEMA_SQL } from "./workboard-postgres-schema.js";

const EVENT_AGENT_COLUMN = '\n  "agent_id" text COLLATE "C",';
const CARD_INTERACTION_COLUMN = '\n  "interaction_json" text COLLATE "C",';
const CARD_REVIEW_COLUMN = '\n  "review_json" text COLLATE "C",';
const CARD_REVIEW_REQUESTS_COLUMN = '\n  "review_requests_json" text COLLATE "C",';
const CHILD_REVIEW_COLUMN = '\n  "review_json" text COLLATE "C",';

// Each step's fromSchema is the previous generated DDL with exactly the columns it
// adds removed. Admission verifies both sides against the stored DDL hash and the
// physical catalog, so a wrong derivation refuses the migration instead of applying it.
// The added column is last in the table, which is where ALTER TABLE ADD COLUMN puts it.
function withoutColumn(sql: string, table: string, column: string): string {
  const tableAt = sql.indexOf(`CREATE TABLE "${table}" (`);
  const columnAt = sql.indexOf(column, tableAt);
  if (tableAt < 0 || columnAt < 0 || columnAt > sql.indexOf(");", tableAt)) {
    throw new Error(`Workboard PostgreSQL schema lacks ${table}.${column.slice(3, -2)}`);
  }
  return sql.slice(0, columnAt) + sql.slice(columnAt + column.length);
}

/** Version 7 is the generated version 8 DDL without the two child review_json columns. */
const VERSION_7_SCHEMA = withoutColumn(
  withoutColumn(WORKBOARD_POSTGRES_SCHEMA_SQL, "workboard_card_artifacts", CHILD_REVIEW_COLUMN),
  "workboard_card_attachments",
  CHILD_REVIEW_COLUMN,
);
/** Version 6 is the version-7 DDL without workboard_cards.review_requests_json. */
const VERSION_6_SCHEMA = withoutColumn(
  VERSION_7_SCHEMA,
  "workboard_cards",
  CARD_REVIEW_REQUESTS_COLUMN,
);
/** Version 5 is the version-6 DDL without workboard_cards.review_json. */
const VERSION_5_SCHEMA = withoutColumn(VERSION_6_SCHEMA, "workboard_cards", CARD_REVIEW_COLUMN);
/** Version 4 is the version-5 DDL without workboard_cards.interaction_json. */
const VERSION_4_SCHEMA = withoutColumn(
  VERSION_5_SCHEMA,
  "workboard_cards",
  CARD_INTERACTION_COLUMN,
);
/** Version 3 is the version-4 DDL without workboard_card_events.agent_id. */
const VERSION_3_SCHEMA = withoutColumn(
  VERSION_4_SCHEMA,
  "workboard_card_events",
  EVENT_AGENT_COLUMN,
);
export const WORKBOARD_POSTGRES_MIGRATIONS = [
  {
    version: 4,
    // Step 4 owns both changes separating a version-3 store from version 4: the legacy
    // SQLite index ordering is rewritten to the generated ordering, and the
    // workboard_card_events.agent_id column is added. Keeping both in one step means
    // step 5's fromSchema (VERSION_4_SCHEMA) equals exactly what step 4 leaves behind.
    fromSchema: { postgres: withLegacyPostgresIndexOrdering(VERSION_3_SCHEMA) },
    sql: `${postgresIndexOrderingMigration(VERSION_4_SCHEMA)}\nALTER TABLE "workboard_card_events" ADD COLUMN "agent_id" text COLLATE "C"`,
    schema: { postgres: VERSION_4_SCHEMA },
  },
  {
    version: 5,
    fromSchema: { postgres: VERSION_4_SCHEMA },
    sql: 'ALTER TABLE "workboard_cards" ADD COLUMN "interaction_json" text COLLATE "C"',
    schema: { postgres: VERSION_5_SCHEMA },
  },
  {
    version: 6,
    fromSchema: { postgres: VERSION_5_SCHEMA },
    sql: 'ALTER TABLE "workboard_cards" ADD COLUMN "review_json" text COLLATE "C"',
    schema: { postgres: VERSION_6_SCHEMA },
  },
  {
    version: 7,
    fromSchema: { postgres: VERSION_6_SCHEMA },
    sql: 'ALTER TABLE "workboard_cards" ADD COLUMN "review_requests_json" text COLLATE "C"',
    schema: { postgres: VERSION_7_SCHEMA },
  },
  {
    version: 8,
    fromSchema: { postgres: VERSION_7_SCHEMA },
    sql: 'ALTER TABLE "workboard_card_artifacts" ADD COLUMN "review_json" text COLLATE "C"; ALTER TABLE "workboard_card_attachments" ADD COLUMN "review_json" text COLLATE "C"',
    schema: { postgres: WORKBOARD_POSTGRES_SCHEMA_SQL },
  },
] as const;
