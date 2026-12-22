import type { EngineConnection } from "../infra/sql-connection.js";
import type { SqliteWalHealth, SqliteWalMaintenance } from "../infra/sqlite-wal.js";
import type {
  DatabaseFileIdentity,
  DatabasePathIdentity,
} from "../infra/sqlite-worker-identity.js";
import type { OpenClawStateDatabaseOptions } from "./openclaw-state-db-contract.js";

export { OPENCLAW_AGENT_SCHEMA_VERSION } from "./openclaw-schema-versions.js";
export const AGENT_COLD_NAVIGATION_SCHEMA_VERSION = 39;
export const AGENT_TEXT_SEARCH_SCHEMA_VERSION = 38;
export const AGENT_COLD_ARCHIVE_CHUNKS_SCHEMA_VERSION = 37;
export const AGENT_VECTOR_SEARCH_SCHEMA_VERSION = 33;
export const AGENT_VECTOR_DECODER_SCHEMA_VERSION = 32;
export const AGENT_MEMORY_REVISION_SCHEMA_VERSION = 31;
export const AGENT_TRAJECTORY_STORAGE_SCHEMA_VERSION = 30;
export const AGENT_INDEX_RETIREMENT_SCHEMA_VERSION = 29;
export const AGENT_WRITE_LAYOUT_SCHEMA_VERSION = 28;
export const AGENT_OUTBOX_SEQUENCE_SCHEMA_VERSION = 27;
export const AGENT_JSON_PREDICATE_SCHEMA_VERSION = 26;
export const CANONICAL_SESSION_WRITER_VALIDATION_SCHEMA_VERSION = 25;
export const AGENT_STORAGE_SCHEMA_VERSION = 23;
export const TRANSCRIPT_FTS_ROW_SCHEMA_VERSION = 22;
export const AGENT_MEDIA_SCHEMA_VERSION = 17;
export const MEDIA_ROWS_MIGRATION_META_KEY = "media-persistence-rows-v1";
export const CANONICAL_SESSION_VALIDATION_SCHEMA_VERSION = 21;
export { AGENT_DATABASE_PREFLIGHT_CONCURRENCY } from "../infra/worker-pool-sizing.js";
export const AGENT_DATABASE_PREPARATION_CONCURRENCY = 4;
export const TRANSCRIPT_PLANNER_LEASE_PREFIX = "transcript-planner:";

export type OpenClawAgentDatabase = {
  agentId: string;
  db: EngineConnection;
  path: string;
  walMaintenance: SqliteWalMaintenance;
  closeTiming?: {
    startedAt: number;
    walStopMs?: number;
    checkpointMs?: number;
    nativeCloseMs?: number;
    checkpoint?: {
      alreadyClosed: boolean;
      pathCurrent: boolean;
      state?: SqliteWalHealth["state"];
      logFrames?: number | null;
      checkpointedFrames?: number | null;
      walBytes?: number;
    };
  };
};

export type OpenClawAgentDatabaseOptions = OpenClawStateDatabaseOptions & {
  agentId: string;
};

export type OpenClawAgentDatabaseRepairAdmission = {
  integrityCheck?: "quick" | "full";
  integrityTables?: readonly string[];
  expectedIdentity?: DatabaseFileIdentity;
  assertCurrent?: () => void;
};

export type AgentLeaseRowIdentity = {
  leaseId: string;
  agentId: string;
  path: string;
  ownerPid: number;
  ownerStartTime: number | null;
};

export type OpenClawAgentDatabaseWorkerLeaseReceipt = AgentLeaseRowIdentity & {
  sharedStatePath: string;
  sharedStateIdentity: string;
};

export type OpenClawRegisteredAgentDatabase = {
  agentId: string;
  path: string;
  schemaVersion: number;
  lastSeenAt: number;
  sizeBytes: number | null;
};

export type OpenClawAgentDatabaseRegistryReadResult =
  | { status: "available"; entries: OpenClawRegisteredAgentDatabase[] }
  | { status: "unavailable" };

export type AgentDatabaseRegistryChange = Readonly<{ previous: symbol; current: symbol }>;

export type OpenClawAgentDatabaseRegistrationCommit = Readonly<{
  agentId: string;
  agentPath: string;
  stateDatabasePath: string;
  stateDatabaseIdentity: string;
}>;

export type AgentDatabaseRegistryWorkerOperations = {
  "agentDatabaseRegistry.remove": {
    input: { agentId: string; agentPath: string; identity: DatabasePathIdentity };
    output: OpenClawAgentDatabaseRegistrationCommit;
  };
};

export type OpenClawAgentDatabaseRegistrationObserver = {
  starting?: () => void;
  committed?: (receipt: OpenClawAgentDatabaseRegistrationCommit) => void;
};

export type OpenClawAgentDatabaseOwnerInspection =
  | { status: "owned"; agentId: string }
  | { status: "unowned" }
  | { status: "unreadable" };

export const SESSION_PARTICIPANTS_TABLE = "session_participants";
