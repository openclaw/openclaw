export const DAY_MS = 24 * 60 * 60_000;
export const DEFAULT_UNUSED_ARCHIVE_DAYS = 30;
export const LABS_DECAY_MIN_IDLE_DAYS = 7;
export const LABS_DECAY_MAX_IDLE_DAYS = 30;
export const LABS_DECAY_ACTIVE_TURNS_THRESHOLD = 150;
export const LABS_DECAY_ZERO_USE_TURNS_THRESHOLD = 50;
export const LABS_ARCHIVE_PRUNE_DAYS = 30;
export const MAX_DAILY_TURN_BUCKETS = 90;

export type DailyObservedTurns = Record<string, number>;

export type SkillArchiveDecision =
  | { archive: false }
  | { archive: true; reason: string; cutoffMs: number; accelerated: boolean };

export type ArchivedSkillPruneDecision = { prune: false } | { prune: true; archivedDays: number };

export function utcDayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function recordDailyObservedTurn(
  buckets: DailyObservedTurns | undefined,
  nowMs: number,
): DailyObservedTurns {
  const next: DailyObservedTurns = {};
  const minKey = utcDayKey(nowMs - (MAX_DAILY_TURN_BUCKETS - 1) * DAY_MS);
  if (buckets) {
    for (const [day, count] of Object.entries(buckets)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day >= minKey && Number.isFinite(count) && count > 0) {
        next[day] = Math.floor(count);
      }
    }
  }
  const today = utcDayKey(nowMs);
  next[today] = (next[today] ?? 0) + 1;
  return next;
}

export function countObservedTurnsAfter(
  buckets: DailyObservedTurns | undefined,
  sinceMs: number,
  nowMs: number,
): number {
  if (!buckets || nowMs <= sinceMs) {
    return 0;
  }
  const afterDay = utcDayKey(sinceMs);
  const throughDay = utcDayKey(nowMs);
  let total = 0;
  for (const [day, count] of Object.entries(buckets)) {
    if (day > afterDay && day <= throughDay && Number.isFinite(count) && count > 0) {
      total += Math.floor(count);
    }
  }
  return total;
}

export function evaluateSkillArchiveDecision(input: {
  nowMs: number;
  lastActivityMs: number;
  baselineSinceMs: number;
  useCount: number;
  cronReferenced: boolean;
  smartDecayEnabled: boolean;
  dailyObservedTurns?: DailyObservedTurns;
}): SkillArchiveDecision {
  if (input.cronReferenced) {
    return { archive: false };
  }
  const defaultCutoffMs = input.nowMs - DEFAULT_UNUSED_ARCHIVE_DAYS * DAY_MS;
  if (input.baselineSinceMs <= defaultCutoffMs && input.lastActivityMs <= defaultCutoffMs) {
    return {
      archive: true,
      reason: `unused for ${DEFAULT_UNUSED_ARCHIVE_DAYS} days`,
      cutoffMs: defaultCutoffMs,
      accelerated: false,
    };
  }
  if (!input.smartDecayEnabled) {
    return { archive: false };
  }
  const minCutoffMs = input.nowMs - LABS_DECAY_MIN_IDLE_DAYS * DAY_MS;
  if (input.baselineSinceMs > minCutoffMs || input.lastActivityMs > minCutoffMs) {
    return { archive: false };
  }
  const turnsSince = countObservedTurnsAfter(
    input.dailyObservedTurns,
    input.lastActivityMs,
    input.nowMs,
  );
  const idleDays = Math.floor((input.nowMs - input.lastActivityMs) / DAY_MS);
  if (input.useCount === 0 && turnsSince >= LABS_DECAY_ZERO_USE_TURNS_THRESHOLD) {
    return {
      archive: true,
      reason: `never used after ${idleDays} days across ${turnsSince} observed turns (skillWorkshopDecay)`,
      cutoffMs: minCutoffMs,
      accelerated: true,
    };
  }
  if (turnsSince >= LABS_DECAY_ACTIVE_TURNS_THRESHOLD) {
    return {
      archive: true,
      reason: `unused for ${idleDays} days across ${turnsSince} observed turns (skillWorkshopDecay)`,
      cutoffMs: minCutoffMs,
      accelerated: true,
    };
  }
  return { archive: false };
}

export function evaluateArchivedSkillPruneDecision(input: {
  nowMs: number;
  live: boolean;
  archivedAtMs?: number;
  newestVersionCreatedAtMs?: number;
  cronReferenced: boolean;
  smartDecayEnabled: boolean;
}): ArchivedSkillPruneDecision {
  if (
    !input.smartDecayEnabled ||
    input.live ||
    input.cronReferenced ||
    input.archivedAtMs === undefined ||
    input.newestVersionCreatedAtMs === undefined
  ) {
    return { prune: false };
  }
  const ageMs = input.nowMs - Math.max(input.archivedAtMs, input.newestVersionCreatedAtMs);
  if (ageMs < LABS_ARCHIVE_PRUNE_DAYS * DAY_MS) {
    return { prune: false };
  }
  return { prune: true, archivedDays: Math.floor(ageMs / DAY_MS) };
}
