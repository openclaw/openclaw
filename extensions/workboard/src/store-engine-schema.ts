import {
  postgresIndexOrderingMigration,
  withLegacyPostgresIndexOrdering,
  type StoreSchema,
} from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { WORKBOARD_POSTGRES_SCHEMA_V4_SQL } from "./workboard-postgres-schema-v4.js";
import { WORKBOARD_POSTGRES_SCHEMA_SQL } from "./workboard-postgres-schema.js";
import { SCHEMA_VERSION, WORKBOARD_SCHEMA_SQL } from "./workboard-schema.js";

const WORKBOARD_POSTGRES_SCHEMA_V4 = WORKBOARD_POSTGRES_SCHEMA_V4_SQL;
const PUBLICATION_APPROVALS_POSTGRES_MIGRATION = `CREATE TABLE "workboard_publication_approvals" (
  "grant_hash" text COLLATE "C" NOT NULL,
  "card_id" text COLLATE "C" NOT NULL,
  "claim_json" text COLLATE "C" NOT NULL,
  "claim_expires_at" bigint NOT NULL,
  "channel" text COLLATE "C" NOT NULL,
  "asset_sha256" text COLLATE "C" NOT NULL,
  "revision" text COLLATE "C" NOT NULL,
  "expires_at" bigint NOT NULL,
  PRIMARY KEY ("grant_hash")
);`;

export const workboardEngineSchema: StoreSchema = {
  id: "workboard",
  version: SCHEMA_VERSION,
  sqlite: WORKBOARD_SCHEMA_SQL,
  postgres: WORKBOARD_POSTGRES_SCHEMA_SQL,
  postgresMigrations: [
    {
      version: 4,
      fromSchema: { postgres: withLegacyPostgresIndexOrdering(WORKBOARD_POSTGRES_SCHEMA_V4) },
      schema: { postgres: WORKBOARD_POSTGRES_SCHEMA_V4 },
      sql: postgresIndexOrderingMigration(WORKBOARD_POSTGRES_SCHEMA_V4),
    },
    {
      version: 5,
      fromSchema: { postgres: WORKBOARD_POSTGRES_SCHEMA_V4 },
      schema: { postgres: WORKBOARD_POSTGRES_SCHEMA_SQL },
      sql: PUBLICATION_APPROVALS_POSTGRES_MIGRATION,
    },
  ],
};
