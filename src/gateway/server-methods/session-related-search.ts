import { localEmbeddings } from "../../embeddings/local.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import type { SelectionRow } from "../session-row-selection-facts.js";
import { deriveSessionTitle } from "../session-utils-core.js";

export async function findRelatedChats(
  query: string,
  rows: SelectionRow[],
  limit: number,
  connection: AbortSignal | undefined,
  readOpenings: (missing: SelectionRow[]) => Promise<Map<SelectionRow, string>>,
) {
  const work = getAsyncWorkSignal();
  let eligible: SelectionRow[] = [];
  const result = await localEmbeddings.search({
    query,
    documents: async () => {
      const candidates = rows.filter(
        (row) => !row.entry.incognito && !isIncognitoSessionKey(row.key),
      );
      const openings = await readOpenings(candidates);
      eligible = candidates.filter((row) => openings.has(row));
      return eligible.map((row) => ({
        title: deriveSessionTitle(row.entry)?.slice(0, 256),
        text: openings.get(row)!,
      }));
    },
    limit: Math.min(limit, 5),
    minScore: 0.3244,
    signal: work && connection ? AbortSignal.any([work, connection]) : (work ?? connection),
  });
  if (!result) {
    throw new Error("Related chat search is unavailable");
  }
  return result.hits
    .filter((hit) => hit.score >= result.hits[0]!.score - 0.12)
    .map((hit) => eligible[hit.index]!);
}
