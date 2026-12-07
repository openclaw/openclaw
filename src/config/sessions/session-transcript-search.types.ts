import type { SessionsSearchHit } from "../../../packages/gateway-protocol/src/schema/sessions-search.js";

export type SessionTranscriptSearchWindow = Readonly<{
  sessionKey: string;
  sessionId: string;
  throughEntryId: string;
}>;

/** The host applies current visibility before the worker fills its result window. */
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

export type SessionTranscriptSearchParams = {
  agentId: string;
  env?: NodeJS.ProcessEnv;
  limit?: number;
  query: string;
  /** Interactive search completes the final word; tool queries retain exact terms. */
  match?: "prefix";
  /** A scoped UI result can navigate to the specific display parts covered by its excerpt. */
  includeMatchLines?: boolean;
  role?: "assistant" | "user";
  sessionId?: string;
  sessionKeys?: string[];
  windows?: readonly SessionTranscriptSearchWindow[];
  order?: "relevance" | "recent";
  storePath?: string;
  sessionKey?: string;
  /** Internal host-filtered recall; never enumerate the session inventory. */
  filterCandidates?: boolean;
};
