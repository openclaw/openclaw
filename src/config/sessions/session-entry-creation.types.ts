import type { CapturedSessionEntryReadSource } from "./session-entry-read-source.types.js";
import type { SessionEntry } from "./types.js";

export type SessionEntryCreationCommit = {
  agentId: string;
  sessionKey: string;
  storePath: string;
  sessionId: string;
  lifecycleRevision?: string;
  readSource: CapturedSessionEntryReadSource;
  entry: SessionEntry;
};
