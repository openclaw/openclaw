import type { SessionsSearchResult } from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { SessionListOptions } from "./session-capability.ts";
import { buildSessionListParams } from "./session-requests.ts";

type VisibleSessionTranscriptSearchResult = SessionsSearchResult & {
  sessions: GatewaySessionRow[];
};

export async function searchVisibleSessionTranscripts(params: {
  client: GatewayBrowserClient;
  query: string;
  listOptions: SessionListOptions;
  isCurrent?: () => boolean;
  relatedChats?: true;
}): Promise<VisibleSessionTranscriptSearchResult> {
  if (params.isCurrent && !params.isCurrent()) {
    return { results: [], sessions: [] };
  }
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
    scope: params.relatedChats ? { ...scope, relatedChats: true } : scope,
  });
}
