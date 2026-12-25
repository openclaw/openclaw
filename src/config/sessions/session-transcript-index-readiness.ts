import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  getOrLoadSqliteDatabaseAdmissionForPath,
  publishSqliteDatabaseAdmission,
  readSqliteDatabaseSessionTranscriptWriteTokenForPath,
  type SqliteDatabaseAdmissionKey,
} from "../../infra/sqlite-database-admission.js";

const readiness: SqliteDatabaseAdmissionKey<string> = {
  name: "session-transcript-index-readiness",
  schemaDependent: true,
  read: (value) => (typeof value === "string" ? value : undefined),
};

export function isSessionTranscriptIndexReady(databasePath: string): boolean {
  const token = readSqliteDatabaseSessionTranscriptWriteTokenForPath(databasePath);
  return (
    token !== undefined &&
    getOrLoadSqliteDatabaseAdmissionForPath(databasePath, readiness, () => undefined) === token
  );
}

export function publishSessionTranscriptIndexReady(
  database: EngineConnection,
  databasePath: string,
): void {
  const token = readSqliteDatabaseSessionTranscriptWriteTokenForPath(databasePath);
  if (token !== undefined) {
    publishSqliteDatabaseAdmission(database, readiness, token);
  }
}
