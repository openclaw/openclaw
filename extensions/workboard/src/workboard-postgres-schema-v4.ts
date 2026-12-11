import fs from "node:fs";

export const WORKBOARD_POSTGRES_SCHEMA_V4_SQL = fs.readFileSync(
  new URL("./workboard-schema-v4.postgres.sql", import.meta.url),
  "utf8",
);
