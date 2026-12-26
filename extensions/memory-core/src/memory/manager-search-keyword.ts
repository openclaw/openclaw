import type { DatabaseSync } from "node:sqlite";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { extractKeywords } from "openclaw/plugin-sdk/memory-core-host-engine-knn";
import { tokenizeFtsQuery } from "./keyword-query.js";
import type {
  BodyKeywordSearchResult,
  MemoryKeywordWorkerQuery,
  PathKeywordSearchResult,
} from "./manager-search-types.js";
import { prepareExactPathMatcher, searchKeyword, searchPathKeyword } from "./manager-search.js";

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
    // 9.9-era thin-pool fallback, frozen against the pre-#161165
    // `searchKeywordWithFallback`. Body BM25 uses the probe, while fallback
    // ranking/exact-path routing uses the original query. `fallback_boost` is
    // deliberately excluded: the 168651 boost stays on.
    const supplementalErrors: string[] = [];

    // Thin-pool threshold counts unique non-exact chunk ids, reusing the shared
    // exact-path matcher: a chunk found through both body and path counts once,
    // and an exact-path hit never props the pool up.
    const matchesExactPath = prepareExactPathMatcher(params.body.query);
    const nonExactIds = new Set<string>();
    for (const row of body.rows) {
      if (matchesExactPath(row.path) === 0) {
        nonExactIds.add(row.id);
      }
    }
    for (const row of path.rows) {
      if ((row.exactPathSpecificity ?? 0) === 0 && matchesExactPath(row.path) === 0) {
        nonExactIds.add(row.id);
      }
    }

    if (nonExactIds.size < params.body.limit && !body.error && !path.error) {
      const terms = extractKeywords(params.body.query.normalize("NFC"), {
        ftsTokenizer: params.body.ftsTokenizer,
      })
        .filter((term) => term !== params.body.query.trim().toLowerCase())
        .slice(0, LEGACY_FALLBACK_MAX_TERMS);
      // When extraction reproduces the strict query's own term set, per-term
      // OR probes can only weaken a match that already succeeded (frozen 9.9
      // guard against broadening a successful strict query).
      const strictTermKey = tokenizeFtsQuery(params.body.query).join(" ").toLowerCase();
      const expandedTermKey = tokenizeFtsQuery(terms.join(" ")).join(" ").toLowerCase();
      const broadensSuccessfulStrictQuery =
        body.rows.length + path.rows.length > 0 && strictTermKey === expandedTermKey;
      if (terms.length > 0 && !broadensSuccessfulStrictQuery) {
        const bodies = await Promise.all(
          terms.map((term) => runBody(false, term, params.body.query)),
        );
        const paths = await Promise.all(terms.map((term) => runPath(term, params.path.query)));
        // The combined pool stays inside one `limit`, matching the pre-#161165
        // policy that bounded the merged non-exact candidates. Overflow already
        // present on the primary result sets is left untouched, so the existing
        // short-word rescue in resolveKeywordSearchResult() keeps its tail.
        const appendBounded = <T>(
          target: QueryRows<T>,
          parts: QueryRows<T>[],
          poolLimit: number,
        ) => {
          let capacity = Math.max(0, poolLimit - target.rows.length);
          for (const part of parts) {
            if (part.error) {
              // A failed supplemental probe must not discard the strict match or
              // the sibling probes that succeeded; report it alongside instead.
              supplementalErrors.push(part.error);
              continue;
            }
            if (capacity <= 0) {
              continue;
            }
            const admitted = part.rows.slice(0, capacity);
            target.rows.push(...admitted);
            capacity -= admitted.length;
          }
        };
        appendBounded(body, bodies, params.body.limit);
        appendBounded(path, paths, params.path.limit);
      }
    }

    return {
      body,
      path,
      ...(supplementalErrors.length > 0 ? { supplemental: { errors: supplementalErrors } } : {}),
    };
  }

  // Current behavior: expand only an empty result to preserve AND precision.
  if (body.rows.length === 0 && path.rows.length === 0 && !body.error && !path.error) {
    body = await runBody(true);
  }
  return { body, path };
}
