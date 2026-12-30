import {
  postgresIndexOrderingMigration,
  withLegacyPostgresIndexOrdering,
  type StoreSchema,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { WORKBOARD_POSTGRES_SCHEMA_SQL } from "./workboard-postgres-schema.js";
import { SCHEMA_VERSION, WORKBOARD_SCHEMA_SQL } from "./workboard-schema.js";

const lookupIndex = /^CREATE INDEX "workboard_\w+_session_key_lookup_idx" .*;\n\n/gm;
export const WORKBOARD_POSTGRES_V4 = WORKBOARD_POSTGRES_SCHEMA_SQL.replace(lookupIndex, "").replace(
  /^ {2}"(?:execution_)?session_key_lookup" text COLLATE "C",\n/gm,
  "",
);
const WORKBOARD_POSTGRES_LOOKUP_INDEXES =
  WORKBOARD_POSTGRES_SCHEMA_SQL.match(lookupIndex)!.join("");

export const workboardEngineSchema: StoreSchema = {
  id: "workboard",
  version: SCHEMA_VERSION,
  sqlite: WORKBOARD_SCHEMA_SQL,
  postgres: WORKBOARD_POSTGRES_SCHEMA_SQL,
  postgresMigrations: [
    {
      version: 4,
      fromSchema: { postgres: withLegacyPostgresIndexOrdering(WORKBOARD_POSTGRES_V4) },
      schema: { postgres: WORKBOARD_POSTGRES_V4 },
      sql: postgresIndexOrderingMigration(WORKBOARD_POSTGRES_V4),
    },
    {
      version: 5,
      fromSchema: { postgres: WORKBOARD_POSTGRES_V4 },
      schema: { postgres: WORKBOARD_POSTGRES_SCHEMA_SQL },
      sql: WORKBOARD_POSTGRES_LOOKUP_INDEXES,
    },
  ],
};
