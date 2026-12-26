import type {
  SessionTranscriptCorpusArtifact,
  SessionTranscriptCorpusOptions,
  SessionTranscriptCorpusScope,
  SessionTranscriptCorpusEntry,
} from "../../../packages/memory-host-sdk/src/host/session-transcript-corpus.types.js";
import type {
  SessionColdArchive,
  TranscriptArchivePresenceRead,
} from "./session-accessor.sqlite-archive-types.js";
import type {
  SessionTranscriptInstance,
  SessionTranscriptInstanceListOptions,
  SessionTranscriptStats,
} from "./session-accessor.sqlite-contract.js";
import type { SessionAccessScope, SessionEntryListScope } from "./session-accessor.types.js";
import type { CanonicalSessionReaderContinuation } from "./session-canonical-key.js";
import type { SessionColdSource } from "./session-cold-storage.types.js";
import type {
  MemorySessionSelectors,
  MemorySessionTarget,
} from "./session-memory-targets.types.js";

export type SessionArchiveInventoryScope = Pick<
  SessionAccessScope,
  "agentId" | "env" | "storePath"
> & {
  archiveNames?: readonly string[];
  sessionIds?: readonly string[];
  includeAllAgents?: boolean;
};

export type SessionArchiveIdentityScope = Omit<SessionArchiveInventoryScope, "sessionIds">;

type SessionArchiveInventoryEntry = {
  archiveName: string;
  sessionId: string;
  sessionKey: string;
  createdAt: number;
  agentId: string;
};

type SessionArchiveInventoryWorkerInput = SessionArchiveInventoryScope & {
  kind: "session-archive-inventory";
  database: { agentId: string; path: string };
};

type SessionArchiveIdentitiesWorkerInput = SessionArchiveIdentityScope & {
  kind: "session-archive-identities";
  database: { agentId: string; path: string };
};

type SessionCorpusInventoryWorkerInput = {
  kind: "session-corpus-inventory";
  database: { agentId: string; path: string };
  scope: SessionTranscriptCorpusScope;
  options: SessionTranscriptCorpusOptions;
  artifacts: readonly SessionTranscriptCorpusArtifact[];
  continuation?: CanonicalSessionReaderContinuation;
};

type MemorySessionTargetsWorkerInput = {
  kind: "memory-session-targets";
  database: { agentId: string; path: string };
  params: MemorySessionSelectors & { env: NodeJS.ProcessEnv };
  continuation?: CanonicalSessionReaderContinuation;
};

type SessionTranscriptInstancesWorkerInput = {
  kind: "session-transcript-instances";
  database: { agentId: string; path: string };
  scope: Omit<SessionEntryListScope, "sessionKeys">;
  options: SessionTranscriptInstanceListOptions;
  continuation?: CanonicalSessionReaderContinuation;
};

type SessionTranscriptStatsBatchWorkerInput = {
  kind: "transcript-stats-batch";
  database: { agentId: string; path: string };
  sessionIds: readonly string[];
  env: NodeJS.ProcessEnv;
};

type SessionArchivePresenceWorkerInput = TranscriptArchivePresenceRead & {
  kind: "session-archive-presence";
};

export type SessionColdMetadataWorkerInput = {
  kind: "cold-metadata";
  database: { agentId: string; path: string };
  sessionId: string;
  env: NodeJS.ProcessEnv;
};

export type SessionColdMetadataWorkerResult = { kind: "cold-metadata" } & (
  | { archive: undefined }
  | { archive: Omit<SessionColdArchive, "archive_blob">; source: SessionColdSource }
);

export type SessionColdStorageInventoryWorkerInput = {
  kind: "cold-storage-inventory";
  detachPreview?: { cutoff: number; admissionIdentities: string[] };
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
};

export type SessionTranscriptInventoryWorkerInput =
  | SessionTranscriptStatsBatchWorkerInput
  | SessionTranscriptInstancesWorkerInput
  | MemorySessionTargetsWorkerInput
  | SessionArchiveInventoryWorkerInput
  | SessionArchiveIdentitiesWorkerInput
  | SessionCorpusInventoryWorkerInput
  | SessionArchivePresenceWorkerInput;
export type SessionTranscriptInventoryWorkerValues = {
  "transcript-stats-batch": {
    kind: "transcript-stats-batch";
    stats: Array<SessionTranscriptStats | null>;
  };
  "session-transcript-instances": {
    kind: "session-transcript-instances";
    instances: SessionTranscriptInstance[];
  };
  "memory-session-targets": { kind: "memory-session-targets"; targets: MemorySessionTarget[] };
  "session-archive-inventory": {
    kind: "session-archive-inventory";
    archives: SessionArchiveInventoryEntry[];
  };
  "session-archive-identities": {
    kind: "session-archive-identities";
    archives: Omit<SessionArchiveInventoryEntry, "createdAt">[];
  };
  "session-corpus-inventory": {
    kind: "session-corpus-inventory";
    entries: SessionTranscriptCorpusEntry[];
  };
  "session-archive-presence": { kind: "session-archive-presence"; registered: boolean };
};
export type SessionTranscriptInventoryReaders = {
  readTranscriptStatsBatch: (
    input: Omit<SessionTranscriptStatsBatchWorkerInput, "kind" | "database">,
  ) => Promise<Array<SessionTranscriptStats | null>>;
  readTranscriptInstances: (
    input: Omit<SessionTranscriptInstancesWorkerInput, "kind" | "database">,
  ) => Promise<SessionTranscriptInstance[]>;
  readMemorySessionTargets: (
    input: Omit<MemorySessionTargetsWorkerInput, "kind" | "database">,
  ) => Promise<MemorySessionTarget[]>;
  readArchiveInventory: (
    input: Omit<SessionArchiveInventoryWorkerInput, "kind" | "database">,
  ) => Promise<SessionArchiveInventoryEntry[]>;
  readArchiveIdentities: (
    input: Omit<SessionArchiveIdentitiesWorkerInput, "kind" | "database">,
  ) => Promise<Omit<SessionArchiveInventoryEntry, "createdAt">[]>;
  readCorpusInventory: (
    input: Omit<SessionCorpusInventoryWorkerInput, "kind" | "database">,
  ) => Promise<SessionTranscriptCorpusEntry[]>;
  readArchivePresence: (
    input: Omit<SessionArchivePresenceWorkerInput, "kind" | "database">,
  ) => Promise<boolean>;
};
