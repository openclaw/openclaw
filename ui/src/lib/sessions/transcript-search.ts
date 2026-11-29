import type {
  SessionsSearchHit,
  SessionsSearchResult,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import {
  SESSION_MESSAGE_PARAM,
  SESSION_TRANSCRIPT_PARAM,
  sessionNavigationTarget,
} from "./route-navigation.ts";
import type { SessionListOptions } from "./session-capability.ts";
import { buildSessionListParams } from "./session-requests.ts";

export function messageSearchDestination(
  hit: SessionsSearchHit,
  scope: { basePath: string; fallbackAgentId: string; mainKey?: string | null },
) {
  const target = sessionNavigationTarget({
    ...scope,
    face: "chat",
    exactKey: true,
    sessionKey: hit.sessionKey,
  });
  const query = new URLSearchParams(target.options.search);
  query.set(SESSION_MESSAGE_PARAM, hit.messageId);
  query.set(SESSION_TRANSCRIPT_PARAM, hit.sessionId);
  const search = "?" + query.toString();
  return {
    href: target.options.pathname + search,
    options: { pathname: target.options.pathname, search },
  };
}

type VisibleSessionTranscriptSearchResult = SessionsSearchResult & {
  sessions: GatewaySessionRow[];
};

export async function searchVisibleSessionTranscripts(params: {
  client: GatewayBrowserClient;
  query: string;
  listOptions: SessionListOptions;
  isCurrent?: () => boolean;
}): Promise<VisibleSessionTranscriptSearchResult> {
  if (params.isCurrent && !params.isCurrent()) {
    return { results: [], sessions: [] };
  }
  // Roster pagination and row enrichment never restrict the searchable corpus.
  // The Gateway applies membership and sharing before its bounded FTS result.
  const {
    limit: _limit,
    offset: _offset,
    includeDerivedTitles: _titles,
    includeLastMessage: _preview,
    ownerFirst: _ownerFirst,
    rowMode: _rowMode,
    source: _source,
    ...scope
  } = buildSessionListParams(params.listOptions);
  return params.client.request<VisibleSessionTranscriptSearchResult>("sessions.search", {
    query: params.query,
    limit: 25,
    scope,
  });
}
