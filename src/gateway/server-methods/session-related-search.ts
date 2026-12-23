import { raceWithTimeout } from "../../../packages/retry/src/index.js";
import { localEmbeddings } from "../../embeddings/local.js";
import { isIncognitoSessionKey } from "../../routing/session-key.js";
import { getAsyncWorkSignal } from "../../shared/async-work-scope.js";
import type { SelectionRow } from "../session-row-selection-facts.js";
import { deriveSessionTitle } from "../session-utils-core.js";

export async function findRelatedChats(
  query: string,
  rows: SelectionRow[],
  limit: number,
  readOpenings: (missing: SelectionRow[]) => Promise<Map<SelectionRow, string>>,
) {
  const candidates = rows.filter((row) => !row.entry.incognito && !isIncognitoSessionKey(row.key));
  const openings = await readOpenings(candidates);
  const eligible = candidates.filter((row) => openings.has(row));
  if (!eligible.length) {
    return { rows: [], indexing: false };
  }
  const ranking = localEmbeddings.search({
    query,
    documents: eligible.map((row) => ({
      title: deriveSessionTitle(row.entry)?.slice(0, 256),
      text: openings.get(row)!,
    })),
    limit: Math.min(limit, 5),
    minScore: 0.3244,
    signal: getAsyncWorkSignal(),
  });
  const result = await raceWithTimeout(ranking, 1500, () => undefined);
  return {
    rows:
      result?.hits
        .filter((hit) => hit.score >= result.hits[0]!.score - 0.12)
        .map((hit) => eligible[hit.index]!) ?? [],
    indexing: result === undefined,
  };
}
