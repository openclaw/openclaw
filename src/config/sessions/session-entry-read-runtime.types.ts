import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import type { SessionEntryReadScope } from "./session-accessor.types.js";
import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type {
  SessionExactEntriesWorkerResult,
  SessionExactEntriesWorkerSelection,
  SessionEntryCohortRequest,
  SessionEntryCohortResult,
  SessionExactEntriesWorkerRequest,
  SessionEntryListWorkerInput,
} from "./session-entry-read.types.js";
import type { SessionEntrySnapshotField } from "./session-entry-snapshot-values.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";
import type { InternalSessionEntry } from "./types.js";

export type SessionStoreWorkerReadScope = {
  agentId: string;
  storePath: string;
  env?: NodeJS.ProcessEnv;
  readCustody?: readonly SessionStoreReadCustody[];
  /** Access checks use the worker pool's reserved class-0 lane. */
  pointRead?: true;
  /** Borrow physical selection from its live owner; rows still come from a fresh read. */
  preparedSource?: CapturedSessionEntryReadSource & {
    databaseIdentity: string;
    assertCurrent: () => void;
  };
};

export type SessionEntryWorkerRead = SessionStoreWorkerReadScope &
  SessionExactEntriesWorkerSelection & {
    lifecycleSessionKey?: string;
    snapshotFields?: readonly SessionEntrySnapshotField[];
    projection?: "full" | "sharing" | "list" | "exact" | "worktree";
    includeMembers?: boolean;
    includeParticipantRecords?: boolean;
    includeAuthorization?: boolean;
    transcript?: SessionExactEntriesWorkerRequest["transcript"];
  };

export type SessionStoreWorkerReadInput = Omit<SessionStoreWorkerReadScope, "agentId"> & {
  agentId?: string;
  defaultAgentId?: string;
  projection?: SessionEntryWorkerRead["projection"] | SessionEntryReadScope["projection"];
};

export type SessionEntrySummaryWorkerRead = Omit<SessionStoreWorkerReadScope, "agentId"> &
  Pick<
    SessionEntryListWorkerInput["scope"],
    | "agentId"
    | "cleanup"
    | "fields"
    | "includeParticipants"
    | "keySelection"
    | "sessionKeys"
    | "sessionId"
    | "spawnedBy"
    | "readConsistency"
  >;

export type PreparedSessionEntryWorkerRead = {
  result: SessionExactEntriesWorkerResult;
  database: {
    agentId: string;
    path: string;
    env: NodeJS.ProcessEnv;
    readIdentity?: DatabasePathIdentity;
  };
  assertCurrent: () => void;
};

export type SessionEntryReadSourcePreparation = (
  database: PreparedSessionEntryWorkerRead["database"],
  identity: DatabasePathIdentity,
) => void;

export type SessionEntryCohortReadOptions = {
  ordered?: boolean;
  signal?: AbortSignal;
  onReadAdmitted?: () => void;
  /** Prepare caller facts while every selected source remains retained. */
  prepareConsume?: () => Promise<void>;
  prepareSource?: (
    input: SessionEntryWorkerRead,
    ...source: Parameters<SessionEntryReadSourcePreparation>
  ) => void;
};

/** One admitted physical owner; each call prepares a fresh synchronous consumption phase. */
export type SessionEntryCohortReader = {
  readonly database: PreparedSessionEntryWorkerRead["database"];
  readonly identity: DatabasePathIdentity;
  readonly sessionKey: string;
  readonly logicalAgentId: string;
  readonly storePaths: readonly string[];
  assertCurrent(): void;
  /** Return committed data without retaining writer admission for a consumer effect. */
  readEntry(
    assertCallerCurrent: () => void,
    projection?: SessionEntryReadScope["projection"],
  ): Promise<{
    entry: InternalSessionEntry;
    source: SessionEntryCohortResult["source"];
  }>;
  withRead<T>(
    request: Omit<SessionEntryCohortRequest, "expected">,
    assertCallerCurrent: () => void,
    consume: (read: SessionEntryCohortResult, assertCurrent: () => void) => T,
  ): Promise<T>;
};
