import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";
import {
  isSqliteDatabaseBoundToPath,
  recordSqliteDatabaseIntegrity,
} from "../infra/sqlite-database-admission.js";
import { readSqliteSchemaCookie } from "../infra/sqlite-pinned-read-snapshot.js";
import { readSqliteSourceFileRevision } from "../infra/sqlite-source-revision.js";
import { runSqliteReadSnapshotSync } from "../infra/sqlite-transaction.js";
import { sqliteDatabaseSealSchemaFor } from "./openclaw-database-seal-schema.js";

export type StateStartupVerification = {
  pathname: string;
  fileRevision: string;
  schemaCookie: number;
  schemaIdentity: string;
  verifiedAt: number;
};

const startupVerification = new AsyncLocalStorage<{ proof?: StateStartupVerification }>();

export function withStateStartupVerification<T>(run: () => T): T {
  return startupVerification.getStore() ? run() : startupVerification.run({}, run);
}

export function rememberStateStartupVerification(proof: StateStartupVerification): void {
  const startup = startupVerification.getStore();
  if (startup) {
    startup.proof = proof;
  }
}

export function reuseStateStartupVerification(database: DatabaseSync, pathname: string): boolean {
  const startup = startupVerification.getStore();
  const proof = startup?.proof;
  if (!startup || !proof || proof.pathname !== pathname) {
    return false;
  }
  delete startup.proof;
  if (
    database.isTransaction ||
    !isSqliteDatabaseBoundToPath(database, pathname) ||
    readSqliteSourceFileRevision(pathname) !== proof.fileRevision
  ) {
    return false;
  }
  const reused = runSqliteReadSnapshotSync(
    database,
    () =>
      readSqliteSchemaCookie(database) === proof.schemaCookie &&
      sqliteDatabaseSealSchemaFor("state")?.schemaIdentity === proof.schemaIdentity &&
      readSqliteSourceFileRevision(pathname) === proof.fileRevision,
  );
  if (reused) {
    recordSqliteDatabaseIntegrity(database, proof.verifiedAt);
  }
  return reused;
}
