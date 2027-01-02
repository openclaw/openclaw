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
  pointRead?: true;
  preparedSource?: CapturedSessionEntryReadSource & {
    databaseIdentity: string;
    assertCurrent: () => void;
  };
};

export type SessionEntryWorkerRead = SessionStoreWorkerReadScope &
  SessionExactEntriesWorkerSelection & {
    lifecycleSessionKey?: string;
    snapshotFields?: readonly SessionEntrySnapshotField[];
    projection?: "full" | "sharing" | "list" | "exact" | "worktree" | "worktree-terminal";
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
  prepareConsume?: () => Promise<void>;
  prepareSource?: (
    input: SessionEntryWorkerRead,
    ...source: Parameters<SessionEntryReadSourcePreparation>
  ) => void;
};

export type SessionGenerationAssertion = (() => void) & { readonly incarnation: string };

export type SessionEntryCohortReader = {
  readonly database: PreparedSessionEntryWorkerRead["database"];
  readonly identity: DatabasePathIdentity;
  readonly sessionKey: string;
  readonly logicalAgentId: string;
  readonly storePaths: readonly string[];
  assertAdmitted(): void;
  assertCurrent(): void;
  captureGenerationAssertion(): SessionGenerationAssertion;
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
    consume: (
      read: SessionEntryCohortResult,
      assertCurrent: () => void,
      assertGenerationCurrent: () => void,
    ) => T,
  ): Promise<T>;
};
