import type { SessionsSearchHit } from "../../../packages/gateway-protocol/src/schema/sessions-search.js";

export type SessionTranscriptSearchFilter = (sessionKeys: string[]) => Promise<boolean[]>;

export type SessionTranscriptSearchResult = {
  hits: SessionsSearchHit[];
  indexing: boolean;
  truncated: boolean;
  archivedTranscriptsExcluded?: number;
};

export type SessionTranscriptSearchReadResult = Omit<SessionTranscriptSearchResult, "indexing"> & {
  found: boolean;
};

export type SessionRecoveryTopic = Readonly<{
  sessionKey: string;
  messageProvider: string;
  accountId: string;
  chatType: string;
  conversationId: string;
  messageThreadId?: string;
  groupSpace?: string;
  currentEntryId?: string;
  verifyRoot?: true;
}>;

export type SessionTranscriptSearchParams = {
  recoveryTopic?: SessionRecoveryTopic;
  agentId: string;
  env?: NodeJS.ProcessEnv;
  limit?: number;
  query: string;
  match?: "prefix";
  includeMatchLines?: boolean;
  role?: "assistant" | "user";
  sessionId?: string;
  sessionKeys?: string[];
  order?: "relevance" | "recent";
  recentWindow?: boolean;
  storePath?: string;
  sessionKey?: string;
  filterCandidates?: boolean;
};
