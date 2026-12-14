import type { StoreSchema } from "openclaw/plugin-sdk/database-engine-worker-runtime";
import { WORKBOARD_POSTGRES_MIGRATIONS } from "./workboard-postgres-migrations.js";
import { WORKBOARD_POSTGRES_SCHEMA_SQL } from "./workboard-postgres-schema.js";
import { SCHEMA_VERSION, WORKBOARD_SCHEMA_SQL } from "./workboard-schema.js";

export const workboardEngineSchema: StoreSchema = {
  id: "workboard",
  version: SCHEMA_VERSION,
  sqlite: WORKBOARD_SCHEMA_SQL,
  postgres: WORKBOARD_POSTGRES_SCHEMA_SQL,
  // The runtime open path (openEngineStore -> adapters.migrate) walks this list from the
  // stored version up to `version` and refuses a gap, so it must publish the whole
  // 4..current chain, not only the first step. Step 4 additionally carries the legacy
  // index-ordering rewrite; both live in workboard-postgres-migrations.ts.
  postgresMigrations: WORKBOARD_POSTGRES_MIGRATIONS,
};
