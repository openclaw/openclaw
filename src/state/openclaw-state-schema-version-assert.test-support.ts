import { expect } from "vitest";
import type { EngineConnection } from "../infra/sql-connection.js";
import { STATE_SQLITE_LAYOUT_VERSION } from "./openclaw-schema-versions.js";

export function expectSchemaVersion(db: EngineConnection, version = STATE_SQLITE_LAYOUT_VERSION) {
  expect(db.prepare("PRAGMA user_version").get()).toEqual({ user_version: version });
  expect(
    db.prepare("SELECT schema_version FROM schema_meta WHERE meta_key = 'primary'").get(),
  ).toEqual({
    schema_version: version,
  });
}
