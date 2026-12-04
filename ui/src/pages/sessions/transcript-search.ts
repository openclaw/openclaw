import type { SessionListOptions } from "../../lib/sessions/session-capability.ts";
import {
  SEMANTIC_SESSION_SEARCH_MIN_CHARS,
  searchVisibleSessionsSemantic,
  searchVisibleSessionTranscripts,
  selectRelatedSessionHits,
  type RelatedSessionHit,
} from "../../lib/sessions/transcript-search.ts";
import type { SessionsPageRequestScope } from "./request-scope.ts";

// Transcript search applies its UTF-16 limit after trimming the submitted query.
export const TRANSCRIPT_SEARCH_QUERY_MAX_LENGTH = 4096;

type TranscriptSearchResult = Awaited<ReturnType<typeof searchVisibleSessionTranscripts>>;
export type TranscriptSearchState = {
  transcriptSearchQuery: string;
  transcriptSearch: Promise<TranscriptSearchResult | null> | null;
  /**
   * Sessions related by meaning, excluding sessions with literal matches. Settles
   * after the literal search, at most `RELATED_REVEAL_GRACE_MS` later, and never
   * rejects: failures and late answers produce no results.
   */
  transcriptRelatedSearch: Promise<readonly RelatedSessionHit[]> | null;
};

export function createTranscriptSearch(host: {
  state: TranscriptSearchState;
  captureScope: () => SessionsPageRequestScope | null;
  isCurrent: (scope: SessionsPageRequestScope) => boolean;
  listOptions: (scope: SessionsPageRequestScope) => SessionListOptions;
}) {
  const { state } = host;
  function reset(query = state.transcriptSearchQuery) {
    state.transcriptSearchQuery = query;
    state.transcriptSearch = null;
    state.transcriptRelatedSearch = null;
  }
  return {
    reset,
    run: async () => {
      const query = state.transcriptSearchQuery.trim();
      if (!query || query.length > TRANSCRIPT_SEARCH_QUERY_MAX_LENGTH) {
        reset();
        return;
      }
      const scope = host.captureScope();
      if (!scope) {
        return;
      }
      const listOptions = host.listOptions(scope);
      // Replacing or clearing the receipt retires its results without cancelling the transport.
      const isCurrent = () => state.transcriptSearch === result && host.isCurrent(scope);
      const result: Promise<TranscriptSearchResult | null> = searchVisibleSessionTranscripts({
        client: scope.client,
        query,
        listOptions,
      })
        .catch((error: unknown) => {
          if (isCurrent()) {
            throw error;
          }
          return null;
        })
        .then((value) => (isCurrent() ? value : null));
      state.transcriptSearch = result;
      state.transcriptRelatedSearch =
        query.length >= SEMANTIC_SESSION_SEARCH_MIN_CHARS
          ? searchRelated(scope, query, listOptions, result, isCurrent)
          : null;
      // Rendering owns errors; command callers still await the admitted request.
      await result.catch(() => undefined);
    },
    update(this: void, query: string) {
      if (query !== state.transcriptSearchQuery) {
        reset(query);
      }
    },
  };
}

/**
 * How long the literal results wait for related sessions once they settle. Both
 * render in one loading boundary so late related results never push the session
 * list down; an answer that misses the window is dropped for that search.
 */
export const RELATED_REVEAL_GRACE_MS = 750;

// The literal results own the page; related sessions are an optional tail. Any
// semantic failure, including a Gateway without semantic search, renders nothing.
function searchRelated(
  scope: SessionsPageRequestScope,
  query: string,
  listOptions: SessionListOptions,
  literal: Promise<TranscriptSearchResult | null>,
  isCurrent: () => boolean,
): Promise<readonly RelatedSessionHit[]> {
  const semantic = searchVisibleSessionsSemantic({
    client: scope.client,
    query,
    listOptions,
  }).catch(() => null);
  const settledLiteral = literal.catch(() => null);
  const revealDeadline = settledLiteral.then(
    () =>
      new Promise<null>((resolve) => {
        setTimeout(() => resolve(null), RELATED_REVEAL_GRACE_MS);
      }),
  );
  return Promise.all([settledLiteral, Promise.race([semantic, revealDeadline])]).then(
    ([literalResult, semanticResult]) =>
      isCurrent()
        ? selectRelatedSessionHits(
            semanticResult,
            new Set(literalResult?.results.map((hit) => hit.sessionKey)),
          )
        : [],
  );
}
