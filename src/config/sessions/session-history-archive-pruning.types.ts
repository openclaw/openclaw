import type { DatabasePathIdentity } from "../../infra/sqlite-worker-identity.js";
import type { SessionStoreReadCustody } from "./session-store-read-candidates.js";

export const ARCHIVE_RETENTION_BATCH_SIZE = 256;

export type SessionArchivePruningSource = {
  readIdentity: DatabasePathIdentity;
  readCustody?: readonly SessionStoreReadCustody[];
};

export type PublishedSessionTranscriptArchive = {
  archive_name: string;
  archive_sha256: string;
  created_at: number;
  encoding: string;
  generation: string;
  published_at: number;
  reason: string;
  session_id: string;
  session_key: string;
};

export type SessionLegacyArchiveRemovalResult = "removed" | "failed" | "preserved";

export type SessionArchivePruningRead = {
  database: { agentId: string; path: string };
  env: NodeJS.ProcessEnv;
  expectedIdentity: { physicalIdentity: string; nativeLocation: string };
  limit?: number;
  offset?: number;
  /** Exclusive age bound for retention; other maintenance reads stay unbounded. */
  createdBefore?: number;
};

export type SessionArchivePruningSnapshot = {
  archives: PublishedSessionTranscriptArchive[];
  freePages: number;
};

export type SessionArchiveRetentionDelete = {
  candidates: readonly PublishedSessionTranscriptArchive[];
  archiveDirectory: string;
};

export type SessionArchivePruningOperations = {
  withWriter: <T>(run: () => Promise<T>) => Promise<T>;
  revalidateSource: () => Promise<void>;
  read: () => Promise<PublishedSessionTranscriptArchive | null>;
  readRetentionCandidates: (input: {
    offset: number;
    createdBefore: number;
  }) => Promise<PublishedSessionTranscriptArchive[]>;
  pruneRetention: (input: SessionArchiveRetentionDelete) => Promise<number>;
  removeLegacy: (filePath: string) => Promise<SessionLegacyArchiveRemovalResult>;
  deletePublished: (archive: PublishedSessionTranscriptArchive) => Promise<void>;
};
