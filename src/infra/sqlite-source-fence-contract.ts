import type { EngineConnection } from "./sql-connection.js";
import type { DatabasePathIdentity } from "./sqlite-worker-identity.js";

export type SqliteSourceFenceIdentity = {
  physical: DatabasePathIdentity;
  incarnation: string;
  postgres?: { namespace: string; storeId: string };
};

export type SqliteSourceFenceDatabase = {
  readonly identity: SqliteSourceFenceIdentity;
  readonly database: EngineConnection;
};

export type SqliteSourceFence = {
  destination: SqliteSourceFenceDatabase;
  sources: readonly SqliteSourceFenceDatabase[];
  validate(resolve: (source: SqliteSourceFenceDatabase) => EngineConnection): void;
};

export const SQLITE_WORKER_SOURCE_FENCE = Symbol.for("openclaw.sqliteWorkerSourceFence");

export const SOURCE_FENCE_READY = 1;
export const SOURCE_FENCE_ACCEPTED = 2;

export type SqliteSourceFenceGrant = {
  kind: "sqlite-source-fence";
  version: 1;
  decision: SharedArrayBuffer;
  destination: SqliteSourceFenceIdentity;
  sources: readonly SqliteSourceFenceIdentity[];
  remainingNs: SharedArrayBuffer;
};
