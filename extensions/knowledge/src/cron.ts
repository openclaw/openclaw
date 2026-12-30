type Field = { values: Set<number>; any: boolean };
export type Cron = ReturnType<typeof parseCron>;
type Wall = ReturnType<typeof wall>;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const BOUNDS: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function field(source: string, [min, max]: [number, number]): Field {
  const values = new Set<number>();
  for (const part of source.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!match) {
      throw new Error(`Invalid cron field "${source}".`);
    }
    const step = match[4] ? Number(match[4]) : 1;
    const from = match[1] === "*" ? min : Number(match[2]),
      to = match[1] === "*" ? max : match[3] ? Number(match[3]) : match[4] ? max : from;
    if (step < 1 || from < min || to > max || from > to) {
      throw new Error(`Invalid cron field "${source}".`);
    }
    for (let v = from; v <= to; v += step) {
      values.add(v);
    }
  }
  return { values, any: source === "*" };
}

export function parseCron(expr: string, timeZone: string) {
  const parts = expr.trim().split(/\s+/u);
  if (parts.length !== 5) {
    throw new Error(
      `Cron schedule "${expr}" must have five fields: minute hour day month weekday.`,
    );
  }
  try {
    void new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw new Error(`Unknown time zone "${timeZone}".`);
  }
  // SAFETY: parts has exactly five entries (checked above), so the map yields five Fields.
  const [minute, hour, dom, month, dow] = parts.map((p, i) => field(p, BOUNDS[i]!)) as [
    Field,
    Field,
    Field,
    Field,
    Field,
  ];
  if (dow.values.has(7)) {
    dow.values.add(0);
  }
  return { expr: parts.join(" "), timeZone, minute, hour, dom, month, dow };
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function wall(ms: number, timeZone: string) {
  let format = formatters.get(timeZone);
  if (!format) {
    formatters.set(
      timeZone,
      (format = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        year: "numeric",
        month: "numeric",
        day: "numeric",
        hour: "numeric",
        minute: "numeric",
        weekday: "short",
      })),
    );
  }
  const parts = Object.fromEntries(format.formatToParts(ms).map((p) => [p.type, p.value]));
  const w = {
    minute: Number(parts.minute),
    hour: Number(parts.hour),
    day: Number(parts.day),
    month: Number(parts.month),
    weekday: WEEKDAYS[parts.weekday!]!,
  };
  return {
    ...w,
    localMs: Date.UTC(Number(parts.year), w.month - 1, w.day, w.hour, w.minute),
  };
}

function dayMatches(cron: Cron, w: Wall) {
  if (!cron.month.values.has(w.month)) {
    return false;
  }
  const dom = cron.dom.values.has(w.day),
    dow = cron.dow.values.has(w.weekday);
  return cron.dom.any || cron.dow.any ? dom && dow : dom || dow;
}

function civilDay(w: Wall) {
  return Math.floor(w.localMs / DAY);
}

function isRepeatedMinute(ms: number, w: Wall, timeZone: string) {
  const probe = ms - DAY;
  const priorOffset = wall(probe, timeZone).localMs - probe;
  const earlier = w.localMs - priorOffset;
  return earlier < ms && wall(earlier, timeZone).localMs === w.localMs;
}

export function nextRun(cron: Cron, afterMs: number): number {
  let t = Math.floor(afterMs / MINUTE) * MINUTE + MINUTE;
  for (let i = 0; i < 600_000; i++) {
    const w = wall(t, cron.timeZone);
    if (!dayMatches(cron, w)) {
      t += ((23 - w.hour) * 60 + (60 - w.minute)) * MINUTE;
      const landed = wall(t, cron.timeZone);
      if ((landed.hour !== 0 || landed.minute !== 0) && civilDay(landed) !== civilDay(w)) {
        const midnight = t - (landed.hour * 60 + landed.minute) * MINUTE;
        const mid = wall(midnight, cron.timeZone);
        if (mid.hour === 0 && mid.minute === 0 && civilDay(mid) === civilDay(landed)) {
          t = midnight;
        }
      }
      continue;
    }
    if (!cron.hour.values.has(w.hour)) {
      t += (60 - w.minute) * MINUTE;
      continue;
    }
    if (cron.minute.values.has(w.minute) && !isRepeatedMinute(t, w, cron.timeZone)) {
      return t;
    }
    t += MINUTE;
  }
  throw new Error(`Cron schedule "${cron.expr}" has no run within a year.`);
}
