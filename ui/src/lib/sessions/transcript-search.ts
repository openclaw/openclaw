import { GatewayProtocolRequestError } from "@openclaw/gateway-client/browser";
import type {
  SessionsSearchResult,
  SessionsSearchSemanticHit,
} from "../../../../packages/gateway-protocol/src/index.js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { SessionListOptions } from "./session-capability.ts";
import { buildSessionListParams } from "./session-requests.ts";

type VisibleSessionTranscriptSearchResult = SessionsSearchResult & {
  sessions: GatewaySessionRow[];
};

export type VisibleSessionSemanticSearchResult = Omit<SessionsSearchResult, "sessions"> & {
  sessions?: GatewaySessionRow[];
};

/** Shorter queries carry too little meaning for semantic recall. */
export const SEMANTIC_SESSION_SEARCH_MIN_CHARS = 3;
/** Related-by-meaning results stay a short tail below literal matches. */
export const RELATED_SESSION_RESULT_LIMIT = 5;

function visibleSessionSearchScope(listOptions: SessionListOptions) {
  // Roster pagination and row enrichment never restrict the searchable corpus.
  // The Gateway applies membership and sharing before its bounded result.
  const {
    limit: _limit,
    offset: _offset,
    includeDerivedTitles: _titles,
    includeLastMessage: _preview,
    ownerFirst: _ownerFirst,
    rowMode: _rowMode,
    source: _source,
    ...scope
  } = buildSessionListParams(listOptions);
  return scope;
}

export async function searchVisibleSessionTranscripts(params: {
  client: GatewayBrowserClient;
  query: string;
  listOptions: SessionListOptions;
  isCurrent?: () => boolean;
}): Promise<VisibleSessionTranscriptSearchResult> {
  if (params.isCurrent && !params.isCurrent()) {
    return { results: [], sessions: [] };
  }
  return params.client.request<VisibleSessionTranscriptSearchResult>("sessions.search", {
    query: params.query,
    limit: 25,
    scope: visibleSessionSearchScope(params.listOptions),
  });
}

// Keyed by the connection's hello so a reconnect, which may reach an upgraded or
// reconfigured Gateway, asks again.
const semanticSearchUnsupported = new WeakSet<object>();

function isSemanticModeRejected(error: unknown): boolean {
  // A Gateway that predates semantic mode rejects the unknown `mode` parameter.
  return error instanceof GatewayProtocolRequestError && error.gatewayCode === "INVALID_REQUEST";
}

/**
 * Meaning-based recall over the same visible roster as the literal transcript search.
 * After a `disabled` answer or a rejected `mode`, the same connection stops asking.
 */
export async function searchVisibleSessionsSemantic(params: {
  client: GatewayBrowserClient;
  query: string;
  listOptions: SessionListOptions;
  isCurrent?: () => boolean;
}): Promise<VisibleSessionSemanticSearchResult> {
  if (params.isCurrent && !params.isCurrent()) {
    return { results: [], semanticResults: [], sessions: [] };
  }
  const connection = params.client.hello;
  if (connection && semanticSearchUnsupported.has(connection)) {
    return { results: [], semanticResults: [], semantic: "disabled", sessions: [] };
  }
  try {
    const result = await params.client.request<VisibleSessionSemanticSearchResult>(
      "sessions.search",
      {
        query: params.query,
        limit: 25,
        mode: "semantic",
        scope: visibleSessionSearchScope(params.listOptions),
      },
    );
    if (connection && result.semantic === "disabled") {
      semanticSearchUnsupported.add(connection);
    }
    return result;
  } catch (error) {
    if (connection && isSemanticModeRejected(error)) {
      semanticSearchUnsupported.add(connection);
    }
    throw error;
  }
}

export type RelatedSessionHit = {
  hit: SessionsSearchSemanticHit;
  row: GatewaySessionRow;
};

/**
 * Picks the best semantic hit per visible session, skipping sessions the literal
 * results already show. Only `ok` and `partial` answers produce results.
 */
export function selectRelatedSessionHits(
  result: VisibleSessionSemanticSearchResult | null | undefined,
  excludedKeys: ReadonlySet<string>,
  limit = RELATED_SESSION_RESULT_LIMIT,
): RelatedSessionHit[] {
  if (!result || (result.semantic !== "ok" && result.semantic !== "partial")) {
    return [];
  }
  const hits = result.semanticResults ?? [];
  if (hits.length === 0) {
    return [];
  }
  // A hit without a returned row is outside the caller's visible roster.
  const rowsByKey = new Map((result.sessions ?? []).map((row) => [row.key, row] as const));
  const selected: RelatedSessionHit[] = [];
  const seen = new Set<string>();
  for (const hit of hits.toSorted((left, right) => right.score - left.score)) {
    const row = rowsByKey.get(hit.sessionKey);
    if (!row || seen.has(hit.sessionKey) || excludedKeys.has(hit.sessionKey)) {
      continue;
    }
    seen.add(hit.sessionKey);
    selected.push({ hit, row });
    if (selected.length >= limit) {
      break;
    }
  }
  return selected;
}
