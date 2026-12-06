import fs from "node:fs/promises";
import path from "node:path";
import { isPathInside } from "openclaw/plugin-sdk/file-access-runtime";
import type { ResolvedMemorySearchConfig } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  matchesExtraMemoryPathEntry,
  normalizeExtraMemoryPathEntries,
  type MemoryExtraPath,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";

type NormalizedExtraMemoryPath = ReturnType<typeof normalizeExtraMemoryPathEntries>[number];

export type TemporalDecayConfig = ResolvedMemorySearchConfig["query"]["hybrid"]["temporalDecay"];
export type TemporalQueryIntent = "current" | "historical" | "unspecified";

const DAY_MS = 24 * 60 * 60 * 1000;
const TEMPORAL_QUERY_CLASSIFICATION_MAX_CHARS = 4096;
const DATED_MEMORY_PATH_RE = /(?:^|\/)memory\/(?:[^/]+\/)*(\d{4})-(\d{2})-(\d{2})(?:-[^/]+)?\.md$/;
const HISTORICAL_QUERY_RE =
  /\b(?:histor(?:ic|ical|ically)|what happened|what (?:was|were)|how (?:was|were)|why (?:did|was|were)|did we|when (?:did|was|were)|on what date|archaeolog\w*|was (?:installed|repaired|migrated|retargeted)|last (?:day|week|month|year)|yesterday)\b/iu;
const HISTORICAL_EVENT_QUERY_RE =
  /\bwho (?:owned|was|were)\b.*\bduring (?:the )?(?:incident|outage|regression|cutover|migration|repair|retarget)\b/iu;
const CURRENT_QUERY_RE =
  /\b(?:current|currently|latest|now|today|intended|present|source of truth|operational map|still run|rather than the old)\b/iu;
const STRONG_HISTORICAL_QUERY_RE =
  /\b(?:what happened|how (?:was|were)|why (?:did|was|were)|when (?:did|was|were)|on what date|archaeolog\w*)\b/iu;
const HISTORICAL_COMPARISON_QUERY_RE =
  /\b(?:history|historical)\b.*\b(?:before|prior to)\b.*\b(?:current|present)\b/iu;
const EXPLICIT_DATE_QUERY_RE = /\b(?:19|20)\d{2}-\d{2}(?:-\d{2})?\b/u;
const CONTEXTUAL_YEAR_QUERY_RE =
  /\b(?:in|during|from|since|before|after|on|for)\s+(?:the\s+)?(?:19|20)\d{2}\b/iu;
const PROCEDURAL_QUERY_RE =
  /\b(?:how (?:do|can|should|would) (?:i|we)|how to|what should (?:i|we)|which [^?.!]*\b(?:should|must|need to)|(?:should|must|need to) (?:i|we)|steps? (?:for|to)|procedure for)\b/iu;
const RETROSPECTIVE_QUERY_RE =
  /\b(?:what happened|what (?:did|was|were)|how (?:was|were)|why (?:did|was|were)|did we|when (?:did|was|were)|who (?:owned|was|were)|on what date|archaeolog\w*|was (?:installed|repaired|migrated|retargeted)|last (?:day|week|month|year)|yesterday)\b/iu;

/**
 * Resolve only explicit temporal language. Ambiguous queries retain the
 * configured recency policy instead of guessing from tense or topic.
 */
export function resolveTemporalQueryIntent(query: string): TemporalQueryIntent {
  // Search dispatch is synchronous until worker admission. Bound heuristic
  // regex work so an oversized tool query cannot block the Gateway loop.
  const classifiedQuery = query.slice(0, TEMPORAL_QUERY_CLASSIFICATION_MAX_CHARS);
  const hasHistoricalCue =
    HISTORICAL_QUERY_RE.test(classifiedQuery) ||
    HISTORICAL_EVENT_QUERY_RE.test(classifiedQuery) ||
    EXPLICIT_DATE_QUERY_RE.test(classifiedQuery) ||
    CONTEXTUAL_YEAR_QUERY_RE.test(classifiedQuery);
  const historical =
    hasHistoricalCue &&
    (!PROCEDURAL_QUERY_RE.test(classifiedQuery) || RETROSPECTIVE_QUERY_RE.test(classifiedQuery));
  const current = CURRENT_QUERY_RE.test(classifiedQuery);
  if (historical && current) {
    return STRONG_HISTORICAL_QUERY_RE.test(classifiedQuery) ||
      HISTORICAL_COMPARISON_QUERY_RE.test(classifiedQuery)
      ? "historical"
      : "current";
  }
  if (historical) {
    return "historical";
  }
  if (current) {
    return "current";
  }
  return "unspecified";
}

function applyTemporalDecayToScore(params: {
  score: number;
  ageInDays: number;
  halfLifeDays: number;
}): number {
  const { halfLifeDays } = params;
  const clampedAge = Math.max(0, params.ageInDays);
  if (!Number.isFinite(clampedAge)) {
    return params.score;
  }
  return params.score * Math.exp(-(Math.LN2 / halfLifeDays) * clampedAge);
}

async function extractTimestamp(params: {
  filePath: string;
  source?: string;
  workspaceDir?: string;
  evergreenExtraPaths?: NormalizedExtraMemoryPath[];
  sessionSourceMtimes?: ReadonlyMap<string, number | undefined>;
  memorySourceMtimes?: ReadonlyMap<string, number | undefined>;
}): Promise<Date | null> {
  if (params.source === "sessions") {
    // Session paths are logical SQLite identities, not workspace files. Ranking
    // uses the indexed source activity, never a same-named filesystem artifact.
    const mtime = params.sessionSourceMtimes?.get(params.filePath);
    return mtime !== undefined && Number.isFinite(mtime) ? new Date(mtime) : null;
  }
  const normalized = params.filePath.replaceAll("\\", "/").replace(/^\.\//, "");
  const absolutePath = params.workspaceDir
    ? path.resolve(params.workspaceDir, params.filePath)
    : undefined;
  const canonicalPath =
    absolutePath && params.workspaceDir
      ? path.relative(params.workspaceDir, absolutePath).replaceAll("\\", "/").replace(/^\.\//, "")
      : normalized;
  const isCanonicalMemoryPath =
    canonicalPath === "MEMORY.md" ||
    canonicalPath === "USER.md" ||
    canonicalPath.startsWith("memory/");

  // Selective reference policy changes ranking only; canonical notes retain
  // their embedded-date semantics and sessions retain indexed activity time.
  if (
    params.source === "memory" &&
    !isCanonicalMemoryPath &&
    absolutePath !== undefined &&
    params.evergreenExtraPaths?.some(
      (entry) =>
        (absolutePath === entry.path || isPathInside(entry.path, absolutePath)) &&
        matchesExtraMemoryPathEntry(entry, absolutePath),
    )
  ) {
    return null;
  }

  const match = DATED_MEMORY_PATH_RE.exec(normalized);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (
      parsed.getUTCFullYear() === year &&
      parsed.getUTCMonth() === month - 1 &&
      parsed.getUTCDate() === day
    ) {
      return parsed;
    }
  }

  // Memory root/topic files are evergreen knowledge and should not decay.
  if (
    params.source === "memory" &&
    (normalized === "MEMORY.md" ||
      normalized === "USER.md" ||
      (normalized.startsWith("memory/") && !match))
  ) {
    return null;
  }

  if (params.source === "memory" && params.memorySourceMtimes) {
    // Remote files use the host metadata already recorded by indexing, never Gateway paths.
    const mtime = params.memorySourceMtimes.get(params.filePath);
    return mtime !== undefined && Number.isFinite(mtime) ? new Date(mtime) : null;
  }

  if (!absolutePath) {
    return null;
  }

  try {
    const stat = await fs.stat(absolutePath);
    if (!Number.isFinite(stat.mtimeMs)) {
      return null;
    }
    return new Date(stat.mtimeMs);
  } catch {
    return null;
  }
}

export async function applyTemporalDecayToHybridResults<
  T extends { path: string; score: number; source: string },
>(params: {
  results: T[];
  temporalDecay: TemporalDecayConfig;
  temporalQueryIntent?: TemporalQueryIntent;
  workspaceDir?: string;
  extraPaths?: MemoryExtraPath[];
  sessionSourceMtimes?: ReadonlyMap<string, number | undefined>;
  memorySourceMtimes?: ReadonlyMap<string, number | undefined>;
  nowMs?: number;
}): Promise<T[]> {
  const config = params.temporalDecay;
  if (!config.enabled || params.temporalQueryIntent === "historical") {
    return [...params.results];
  }

  const evergreenExtraPaths = params.workspaceDir
    ? normalizeExtraMemoryPathEntries(params.workspaceDir, params.extraPaths).filter(
        (entry) => entry.evergreen === true,
      )
    : [];
  const nowMs = params.nowMs ?? Date.now();
  const timestampPromiseCache = new Map<string, Promise<Date | null>>();

  return Promise.all(
    params.results.map(async (entry) => {
      const cacheKey = `${entry.source}:${entry.path}`;
      let timestampPromise = timestampPromiseCache.get(cacheKey);
      if (!timestampPromise) {
        timestampPromise = extractTimestamp({
          filePath: entry.path,
          source: entry.source,
          workspaceDir: params.workspaceDir,
          evergreenExtraPaths,
          sessionSourceMtimes: params.sessionSourceMtimes,
          memorySourceMtimes: params.memorySourceMtimes,
        });
        timestampPromiseCache.set(cacheKey, timestampPromise);
      }

      const timestamp = await timestampPromise;
      if (!timestamp) {
        return entry;
      }

      const decayedScore = applyTemporalDecayToScore({
        score: entry.score,
        ageInDays: (nowMs - timestamp.getTime()) / DAY_MS,
        halfLifeDays: config.halfLifeDays,
      });

      return {
        ...entry,
        score: decayedScore,
      };
    }),
  );
}
