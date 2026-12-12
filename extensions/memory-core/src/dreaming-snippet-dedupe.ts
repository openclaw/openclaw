import { uniqueStrings } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  prepareSimilarityText,
  preparedTextSimilarity,
  type PreparedSimilarityText,
} from "./memory/tokenize.js";
import { compareStoreTimestampDesc } from "./short-term-promotion-utils.js";
import type { ShortTermRecallEntry } from "./short-term-promotion.js";

const LIGHT_DIARY_SNIPPET_SIMILARITY_THRESHOLD = 0.35;

type DedupedEntry = ShortTermRecallEntry & { sourceEntryKeys: string[] };

function mergeDuplicate(candidate: DedupedEntry, entry: ShortTermRecallEntry): void {
  // Merged tags also become narrative input, so retain their source keys.
  candidate.sourceEntryKeys.push(entry.key);
  if (entry.recallCount > candidate.recallCount) {
    candidate.recallCount = entry.recallCount;
  }
  candidate.totalScore = Math.max(candidate.totalScore, entry.totalScore);
  candidate.recallDays = [...new Set([...candidate.recallDays, ...entry.recallDays])].toSorted();
  candidate.conceptTags = uniqueStrings([...candidate.conceptTags, ...entry.conceptTags]);
  if (compareStoreTimestampDesc(entry.lastRecalledAt, candidate.lastRecalledAt) < 0) {
    candidate.lastRecalledAt = entry.lastRecalledAt;
  }
}

export function dedupeEntries(entries: ShortTermRecallEntry[], threshold: number): DedupedEntry[] {
  const deduped: DedupedEntry[] = [];
  // Duplicates only match within one path, and each kept snippet is tokenized once.
  const candidatesByPath = new Map<
    string,
    Array<{ candidate: DedupedEntry; prepared: PreparedSimilarityText }>
  >();
  for (const entry of entries) {
    const bucket = candidatesByPath.get(entry.path);
    const prepared = prepareSimilarityText(entry.snippet);
    const duplicate = bucket?.find(
      (item) => preparedTextSimilarity(item.prepared, prepared) >= threshold,
    )?.candidate;
    if (duplicate) {
      mergeDuplicate(duplicate, entry);
      continue;
    }
    const kept: DedupedEntry = { ...entry, sourceEntryKeys: [entry.key] };
    deduped.push(kept);
    if (bucket) {
      bucket.push({ candidate: kept, prepared });
    } else {
      candidatesByPath.set(entry.path, [{ candidate: kept, prepared }]);
    }
  }
  return deduped;
}

function normalizeDiaryCoverageText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

type PreparedDiaryEntry = {
  normalized: string;
  prepared: PreparedSimilarityText;
};

function isEntryCoveredByRecentDiary(
  entry: ShortTermRecallEntry,
  recentDiaryEntries: readonly PreparedDiaryEntry[],
): boolean {
  const snippet = normalizeDiaryCoverageText(entry.snippet);
  if (!snippet) {
    return false;
  }
  const prepared = prepareSimilarityText(entry.snippet);
  return recentDiaryEntries.some(
    (diary) =>
      diary.normalized.includes(snippet) ||
      preparedTextSimilarity(prepared, diary.prepared) >= LIGHT_DIARY_SNIPPET_SIMILARITY_THRESHOLD,
  );
}

export function prioritizeLightEntriesByDiaryCoverage<T extends ShortTermRecallEntry>(
  entries: T[],
  recentDiaryEntries: readonly string[],
): T[] {
  if (recentDiaryEntries.length === 0) {
    return entries;
  }
  const preparedDiaryEntries = recentDiaryEntries.map((diaryEntry) => ({
    normalized: normalizeDiaryCoverageText(diaryEntry),
    prepared: prepareSimilarityText(diaryEntry),
  }));
  const fresh: T[] = [];
  const covered: T[] = [];
  for (const entry of entries) {
    if (isEntryCoveredByRecentDiary(entry, preparedDiaryEntries)) {
      covered.push(entry);
    } else {
      fresh.push(entry);
    }
  }
  return [...fresh, ...covered];
}

export async function selectLightEntries(params: {
  ranked: ShortTermRecallEntry[];
  diary: readonly string[];
  limit: number;
  threshold: number;
  isExcluded?: (entry: ShortTermRecallEntry) => Promise<boolean>;
}): Promise<DedupedEntry[]> {
  const { ranked, diary, limit, threshold, isExcluded } = params;
  const byPath = Map.groupBy(ranked, (entry) => entry.path);
  const prepared = new Map<ShortTermRecallEntry, PreparedSimilarityText>();
  const similarityText = (entry: ShortTermRecallEntry) => {
    const text = prepared.get(entry) ?? prepareSimilarityText(entry.snippet);
    prepared.set(entry, text);
    return text;
  };
  const similar = (a: ShortTermRecallEntry, b: ShortTermRecallEntry) =>
    preparedTextSimilarity(similarityText(a), similarityText(b)) >= threshold;

  const representatives = new Map<ShortTermRecallEntry, ShortTermRecallEntry | null>();
  async function resolveRepresentative(
    entry: ShortTermRecallEntry,
    bucket: ShortTermRecallEntry[],
  ): Promise<ShortTermRecallEntry | null> {
    const known = representatives.get(entry);
    if (known !== undefined) {
      return known;
    }
    for (const earlier of bucket) {
      if (earlier === entry) {
        break;
      }
      if (similar(earlier, entry) && (await resolveRepresentative(earlier, bucket)) === earlier) {
        representatives.set(entry, earlier);
        return earlier;
      }
    }
    const representative = (await isExcluded?.(entry)) ? null : entry;
    representatives.set(entry, representative);
    return representative;
  }

  const selected: DedupedEntry[] = [];
  for (const entry of prioritizeLightEntriesByDiaryCoverage(ranked, diary)) {
    if (selected.length >= limit) {
      break;
    }
    const bucket = byPath.get(entry.path) ?? [];
    if ((await resolveRepresentative(entry, bucket)) !== entry) {
      continue;
    }
    const kept = { ...entry, sourceEntryKeys: [entry.key] };
    for (const later of bucket.slice(bucket.indexOf(entry) + 1)) {
      if (
        similar(entry, later) &&
        (await resolveRepresentative(later, bucket)) === entry &&
        !(await isExcluded?.(later))
      ) {
        mergeDuplicate(kept, later);
      }
    }
    selected.push(kept);
  }
  return selected;
}
