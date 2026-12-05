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
  /**
   * Exclusive upper bound on `created_at` for retention selection. Retention
   * only removes rows older than the shortest configured rule, so pushing that
   * bound into SQL lets the `created_at` index skip unexpired rows instead of
   * reading the `archive_blob` overflow chains stored after that column.
   */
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
  /** `createdBefore` is an exclusive `created_at` bound; omission keeps the full scan. */
  readRetentionCandidates: (
    offset?: number,
    createdBefore?: number,
  ) => Promise<PublishedSessionTranscriptArchive[]>;
  pruneRetention: (input: SessionArchiveRetentionDelete) => Promise<number>;
  removeLegacy: (filePath: string) => Promise<SessionLegacyArchiveRemovalResult>;
  deletePublished: (archive: PublishedSessionTranscriptArchive) => Promise<void>;
};
