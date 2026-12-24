import { localEmbeddings, type EmbeddingFailure } from "../../embeddings/local.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import type { SelectionRow } from "../session-row-selection-facts.js";
import { deriveSessionTitle } from "../session-utils-core.js";
import { resolveGatewaySessionDisplayName } from "../session-utils-display.js";

export function sessionSearchTitle({ key, entry }: SelectionRow) {
  return deriveSessionTitle(entry, undefined, resolveGatewaySessionDisplayName(key, entry));
}

export class RelatedSearchError extends Error {
  constructor(readonly reason: EmbeddingFailure) {
    super("Related chat search is unavailable");
  }
}

export async function findRelatedChats(
  query: string,
  rows: SelectionRow[],
  limit: number,
  signal: AbortSignal,
  readOpenings: (rows: SelectionRow[], signal: AbortSignal) => Promise<Map<SelectionRow, string>>,
) {
  let eligible: SelectionRow[] = [];
  let reason: EmbeddingFailure = "unavailable";
  const result = await localEmbeddings.search({
    query,
    onUnavailable: (cause) => {
      reason = cause;
    },
    documents: async (active) => {
      const candidates = rows.filter(
        (row) => !row.entry.incognito && !isIncognitoSessionKey(row.key),
      );
      const openings = await readOpenings(candidates, active);
      active.throwIfAborted();
      eligible = candidates.filter((row) => openings.has(row));
      return eligible.map((row) => ({
        title: sessionSearchTitle(row)?.slice(0, 256),
        text: openings.get(row)!,
      }));
    },
    limit: Math.min(limit, 5),
    minScore: 0.3244,
    signal,
  });
  if (!result) {
    throw new RelatedSearchError(reason);
  }
  return result.hits
    .filter((hit) => hit.score >= result.hits[0]!.score - 0.12)
    .map((hit) => eligible[hit.index]!);
}
