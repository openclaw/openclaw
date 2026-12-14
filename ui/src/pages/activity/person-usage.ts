import type { ActivityUsageResult } from "../../../../src/shared/usage-types.js";

type CreatorUsage = NonNullable<ActivityUsageResult["aggregates"]["byCreator"]>[number];

export type PersonUsageDay = {
  date: string;
  tokens: number;
  sessions: number;
  /** Before the person joined: no line is drawn. */
  absent: boolean;
};

export type PersonUsage = {
  days: PersonUsageDay[];
  tokens: number;
  sessions: number;
  /** Index of the join day when it falls inside the period. */
  joinedIndex: number | null;
};

/** The longest period the profile offers; one report serves every shorter period. */
export const PERSON_USAGE_REPORT_DAYS = 90;

function localDateKey(timestamp: number): string {
  const date = new Date(timestamp);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

/** Local calendar days ending today, oldest first. */
export function periodDates(days: number, now: number): string[] {
  const today = new Date(now);
  return Array.from({ length: days }, (_, index) =>
    localDateKey(
      new Date(
        today.getFullYear(),
        today.getMonth(),
        today.getDate() - (days - 1 - index),
      ).getTime(),
    ),
  );
}

export function findPersonUsage(
  result: ActivityUsageResult,
  personId: string,
  dates: readonly string[],
): { creator: CreatorUsage | undefined } | null {
  const creators = result.aggregates.byCreator;
  if (
    result.partial ||
    (result.cacheStatus && result.cacheStatus.status !== "fresh") ||
    result.startDate !== dates[0] ||
    result.endDate !== dates.at(-1) ||
    !creators
  ) {
    return null;
  }
  const creator = creators.find(
    (row) => row.actor?.identity?.type === "profile" && row.actor.identity.id === personId,
  );
  if (creator && (!creator.daily || !creator.sessionActivity)) {
    return null;
  }
  return { creator };
}

export function projectPersonUsage(
  creator: CreatorUsage | undefined,
  dates: readonly string[],
  joinedAt: number | undefined,
): PersonUsage {
  const tokensByDate = new Map((creator?.daily ?? []).map((day) => [day.date, day.totalTokens]));
  const first = dates[0] ?? "";
  const last = dates.at(-1) ?? "";
  const sessionsByDate = new Map<string, number>();
  let sessions = 0;
  for (const activity of creator?.sessionActivity ?? []) {
    if (activity.dates.some((date) => date >= first && date <= last)) {
      sessions += activity.sessionCount;
    }
    for (const date of activity.dates) {
      sessionsByDate.set(date, (sessionsByDate.get(date) ?? 0) + activity.sessionCount);
    }
  }
  const values = dates.map((date) => ({
    date,
    tokens: tokensByDate.get(date) ?? 0,
    sessions: sessionsByDate.get(date) ?? 0,
  }));
  // A profile can predate its record; recorded usage before the join date always shows.
  const joined = joinedAt === undefined ? undefined : localDateKey(joinedAt);
  const firstUsage = values.find((day) => day.tokens > 0 || day.sessions > 0)?.date;
  const start =
    joined && joined > first && (firstUsage === undefined || firstUsage >= joined)
      ? joined
      : undefined;
  const days = values.map((day) =>
    Object.assign(day, { absent: start !== undefined && day.date < start }),
  );
  const joinedIndex = start === undefined ? null : days.findIndex((day) => !day.absent);
  return {
    days,
    tokens: days.reduce((sum, day) => sum + day.tokens, 0),
    sessions,
    joinedIndex: joinedIndex === -1 ? null : joinedIndex,
  };
}

export type UsageCurve = {
  line: string;
  area: string;
  /** Per day: x as a fraction of the width, y as a fraction of the height (null when absent). */
  points: Array<{ x: number; y: number | null }>;
};

/** Monotone cubic (Fritsch–Carlson): passes through each value and never overshoots. */
function monotonePath(points: ReadonlyArray<readonly [number, number]>): string {
  const count = points.length;
  const slopes: number[] = [];
  for (let index = 0; index < count - 1; index += 1) {
    slopes.push(
      (points[index + 1]![1] - points[index]![1]) / (points[index + 1]![0] - points[index]![0]),
    );
  }
  const tangents = points.map((_, index) => {
    if (index === 0) {
      return slopes[0]!;
    }
    if (index === count - 1) {
      return slopes[count - 2]!;
    }
    const before = slopes[index - 1]!;
    const after = slopes[index]!;
    return before * after <= 0 ? 0 : 2 / (1 / before + 1 / after);
  });
  const format = (value: number) => value.toFixed(2);
  let path = `M${format(points[0]![0])} ${format(points[0]![1])}`;
  for (let index = 0; index < count - 1; index += 1) {
    const [x0, y0] = points[index]!;
    const [x1, y1] = points[index + 1]!;
    const third = (x1 - x0) / 3;
    path +=
      ` C${format(x0 + third)} ${format(y0 + tangents[index]! * third)}` +
      ` ${format(x1 - third)} ${format(y1 - tangents[index + 1]! * third)}` +
      ` ${format(x1)} ${format(y1)}`;
  }
  return path;
}

/**
 * Tokens per day on a square-root scale, drawn in a 1000-wide viewBox of the given height.
 * A day without usage sits on the baseline; days before the join date draw nothing.
 */
export function usageCurve(days: readonly PersonUsageDay[], height: number): UsageCurve {
  const top = 2;
  const bottom = 1;
  const count = days.length;
  const max = Math.sqrt(Math.max(1, ...days.map((day) => day.tokens)));
  const x = (index: number) => (count === 1 ? 500 : (index / (count - 1)) * 1000);
  const y = (tokens: number) => top + (1 - Math.sqrt(tokens) / max) * (height - top - bottom);
  const drawn: Array<readonly [number, number]> = [];
  const points = days.map((day, index) => {
    if (!day.absent) {
      drawn.push([x(index), y(day.tokens)]);
    }
    return { x: x(index) / 1000, y: day.absent ? null : y(day.tokens) / height };
  });
  if (drawn.length < 2) {
    return { line: "", area: "", points };
  }
  const line = monotonePath(drawn);
  const area = `${line} L${drawn.at(-1)![0].toFixed(2)} ${height} L${drawn[0]![0].toFixed(2)} ${height} Z`;
  return { line, area, points };
}
