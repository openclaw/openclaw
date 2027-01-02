import type { SessionsSearchHit } from "../../../packages/gateway-protocol/src/schema/sessions-search.js";

export type SessionTranscriptSearchFilter = (sessionKeys: string[]) => Promise<boolean[]>;

export type SessionTranscriptSearchResult = {
  hits: SessionsSearchHit[];
  indexing: boolean;
  truncated: boolean;
  metadataSessionKeys?: string[];
  archivedTranscriptsExcluded?: number;
};

export type SessionTranscriptSearchReadResult = Omit<SessionTranscriptSearchResult, "indexing"> & {
  staleSessionIds?: string[];
};

export type SessionTranscriptSearchParams = {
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
  stopFlag?: Int32Array<SharedArrayBuffer>;
};
