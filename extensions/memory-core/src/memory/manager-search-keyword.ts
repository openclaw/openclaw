import type { DatabaseSync } from "node:sqlite";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { extractKeywords } from "openclaw/plugin-sdk/memory-core-host-engine-knn";
import type {
  BodyKeywordSearchResult,
  MemoryKeywordWorkerQuery,
  PathKeywordSearchResult,
} from "./manager-search-types.js";
import { searchKeyword, searchPathKeyword } from "./manager-search.js";

const LEGACY_FALLBACK_MAX_TERMS = 6;

export async function searchKeywordWithFallback(params: {
  db: DatabaseSync;
  body: Omit<MemoryKeywordWorkerQuery["body"], "matchAny">;
  path: MemoryKeywordWorkerQuery["path"];
  ranking?: MemoryKeywordWorkerQuery["ranking"];
}) {
  const runBody = (matchAny = false, query = params.body.query, rankingQuery?: string) =>
    searchKeyword({
      ...params.body,
      query,
      ...(rankingQuery !== undefined ? { rankingQuery } : {}),
      db: params.db,
      matchAny,
    })
      .then((rows) => ({ rows, error: undefined }))
      .catch((error: unknown) => ({ rows: [], error: formatErrorMessage(error) }));
  const runPath = (query = params.path.query, exactPathQuery?: string) =>
    searchPathKeyword({
      ...params.path,
      query,
      ...(exactPathQuery !== undefined ? { exactPathQuery } : {}),
      db: params.db,
    })
      .then((rows) => ({ rows, error: undefined }))
      .catch((error: unknown) => ({ rows: [], error: formatErrorMessage(error) }));

  type QueryRows<T> = { rows: T[]; error: string | undefined };
  let body: QueryRows<BodyKeywordSearchResult> = await runBody();
  let path: QueryRows<PathKeywordSearchResult> = await runPath();

  if (params.ranking?.legacyKeywordFallback === true) {
    // 9.9-era thin-pool fallback: strict/full query first; when the non-exact
    // pool is thin, probe up to six extracted terms. Body BM25 uses the probe,
    // while fallback ranking/exact-path routing uses the original query.
    // `fallback_boost` is deliberately excluded: the 168651 boost stays on.
    const nonExactCount =
      body.rows.length + path.rows.filter((row) => (row.exactPathSpecificity ?? 0) === 0).length;
    if (nonExactCount < params.body.limit && !body.error && !path.error) {
      const terms = extractKeywords(params.body.query.normalize("NFC"), {
        ftsTokenizer: params.body.ftsTokenizer,
      })
        .filter((term) => term !== params.body.query.trim().toLowerCase())
        .slice(0, LEGACY_FALLBACK_MAX_TERMS);
      if (terms.length > 0) {
        const bodies = await Promise.all(
          terms.map((term) => runBody(false, term, params.body.query)),
        );
        const paths = await Promise.all(terms.map((term) => runPath(term, params.path.query)));
        for (const part of bodies) {
          if (part.error) {
            body = { rows: [], error: part.error };
            break;
          }
          body.rows.push(...part.rows);
        }
        for (const part of paths) {
          if (part.error) {
            path = { rows: [], error: part.error };
            break;
          }
          path.rows.push(...part.rows);
        }
      }
    }
    return { body, path };
  }

  // Current behavior: expand only an empty result to preserve AND precision.
  if (body.rows.length === 0 && path.rows.length === 0 && !body.error && !path.error) {
    body = await runBody(true);
  }
  return { body, path };
}
