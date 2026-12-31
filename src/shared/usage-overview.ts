import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import {
  addCostUsageTotals,
  createEmptyCostUsageTotals,
} from "../infra/session-cost-usage-totals.js";
import type { SessionModelUsage, UsageDailyBucket } from "../infra/session-cost-usage.types.js";
import { createUsageAggregateAccumulator, UNKNOWN_USAGE_CREATOR_KEY } from "./usage-aggregates.js";
import { createUsageCalendar, type UsageCalendar } from "./usage-calendar.js";
import { countCreatorModelTokens } from "./usage-creator-model.js";
import { extractQueryTerms } from "./usage-query.js";
import {
  sessionRowTotals,
  USAGE_OVERVIEW_PAGE_SIZE,
  usageOverviewPage,
} from "./usage-table-page.js";
import type {
  SessionUsageEntry,
  SessionsUsageAggregates,
  SessionsUsageOverview,
  UsageCreatorModel,
  UsageCreatorModelCheck,
  UsageFilterOptionCounts,
  UsageOverviewOptions,
  UsageOverviewSlice,
  UsageSearchAxis,
} from "./usage-types.js";

export const usageOverviewRowKey = (row: Pick<SessionUsageEntry, "agentId" | "key">) =>
  `${row.agentId ?? ""}\u0000${row.key}`;

function matchesGlob(value: string, pattern: string): boolean {
  const text = value.toLowerCase();
  let cursor = 0;
  let token = 0;
  let star = -1;
  let retry = 0;
  const matchesWildcard = (index: number) => !/[\r\n\u2028\u2029]/.test(text[index]!);
  while (cursor < text.length) {
    if (pattern[token] === "*") {
      star = token++;
      retry = cursor;
    } else if (
      token < pattern.length &&
      (pattern[token] === "?" ? matchesWildcard(cursor) : pattern[token] === text[cursor])
    ) {
      token++;
      cursor++;
    } else if (star >= 0 && retry < text.length && matchesWildcard(retry)) {
      cursor = ++retry;
      token = star + 1;
    } else {
      return false;
    }
  }
  while (pattern[token] === "*") {
    token++;
  }
  return token === pattern.length;
}

const parseQueryNumber = (value: string): number | null => {
  let raw = normalizeLowercaseStringOrEmpty(value);
  if (!raw) {
    return null;
  }
  if (raw.startsWith("$")) {
    raw = raw.slice(1);
  }
  let multiplier = 1;
  if (raw.endsWith("k")) {
    multiplier = 1_000;
    raw = raw.slice(0, -1);
  } else if (raw.endsWith("m")) {
    multiplier = 1_000_000;
    raw = raw.slice(0, -1);
  }
  if (!/^\d+(?:\.\d+)?$/.test(raw)) {
    return null;
  }
  const parsed = Number(raw);
  const normalized = parsed * multiplier;
  if (!Number.isFinite(normalized) || !Number.isSafeInteger(Math.round(normalized))) {
    return null;
  }
  return normalized;
};

const normalizeQueryValues = (items: Array<string | undefined>): string[] =>
  items
    .filter((item): item is string => Boolean(item))
    .map((item) => normalizeLowercaseStringOrEmpty(item));

function recordedName(session: SessionUsageEntry, entry: SessionModelUsage, axis: UsageSearchAxis) {
  return entry[axis] === "unknown" &&
    !session.usage?.confirmedUnknownNames?.[axis] &&
    (session.usage?.uncertainModels?.has(entry) ?? entry.count > 1)
    ? undefined
    : entry[axis];
}

function recordedNames(session: SessionUsageEntry, axis: UsageSearchAxis) {
  return (session.usage?.modelUsage ?? []).map((entry) => recordedName(session, entry, axis));
}

const getSessionProviders = (session: SessionUsageEntry): string[] =>
  normalizeQueryValues([
    session.modelProvider,
    session.providerOverride,
    session.origin?.provider,
    ...recordedNames(session, "provider"),
  ]);

export const getSessionModels = (session: SessionUsageEntry): string[] =>
  normalizeQueryValues([session.model, ...recordedNames(session, "model")]);

const getSessionTools = (session: SessionUsageEntry): string[] =>
  (session.usage?.toolUsage?.tools ?? []).map((tool) => normalizeLowercaseStringOrEmpty(tool.name));

type UsageQueryPredicate = (session: SessionUsageEntry) => boolean;

const HAS_PREDICATES: Readonly<Record<string, UsageQueryPredicate>> = {
  tools: (session) => (session.usage?.toolUsage?.totalCalls ?? 0) > 0,
  errors: (session) => (session.usage?.messageCounts?.errors ?? 0) > 0,
  context: (session) => session.hasContextWeight === true,
  usage: (session) => Boolean(session.usage),
  model: (session) => getSessionModels(session).length > 0,
  provider: (session) => getSessionProviders(session).length > 0,
};

type NumericQuerySpec = readonly [
  value: (session: SessionUsageEntry) => number,
  matches: (value: number, threshold: number) => boolean,
];

const atLeast = (value: number, threshold: number): boolean => value >= threshold;

const atMost = (value: number, threshold: number): boolean => value <= threshold;

const NUMERIC_QUERY_SPECS: Readonly<Record<string, NumericQuerySpec>> = {
  mintokens: [(session) => session.usage?.totalTokens ?? 0, atLeast],
  maxtokens: [(session) => session.usage?.totalTokens ?? 0, atMost],
  mincost: [(session) => session.usage?.totalCost ?? 0, atLeast],
  maxcost: [(session) => session.usage?.totalCost ?? 0, atMost],
  minmessages: [(session) => session.usage?.messageCounts?.total ?? 0, atLeast],
  maxmessages: [(session) => session.usage?.messageCounts?.total ?? 0, atMost],
};

const QUERY_KEYS = new Set([
  "agent",
  "channel",
  "chat",
  "provider",
  "model",
  "tool",
  "label",
  "key",
  "session",
  "id",
  "has",
  ...Object.keys(NUMERIC_QUERY_SPECS),
]);

const MULTI_VALUE_QUERY_KEYS = new Set(["channel", "provider", "model", "tool"]);

export const USAGE_FILTER_KEYS = ["agent", "channel", "provider", "model", "tool"] as const;

const matchesEverySession: UsageQueryPredicate = () => true;

const prepareUsageQuery = (
  term: ReturnType<typeof extractQueryTerms>[number],
  key: string,
  warnings: string[],
): UsageQueryPredicate => {
  if (term.key && !QUERY_KEYS.has(key)) {
    warnings.push(`Unknown filter: ${term.key}`);
    return matchesEverySession;
  }
  if (term.key && term.value === "") {
    warnings.push(`Missing value for ${term.key}`);
  }

  const value = normalizeLowercaseStringOrEmpty(term.value ?? "");
  const numericSpec = Object.hasOwn(NUMERIC_QUERY_SPECS, key)
    ? NUMERIC_QUERY_SPECS[key]
    : undefined;
  const threshold = numericSpec && term.value ? parseQueryNumber(term.value) : null;
  if (numericSpec && term.value && threshold === null) {
    warnings.push(`Invalid number for ${term.key}`);
  }
  if (key === "has") {
    const predicate = Object.hasOwn(HAS_PREDICATES, value) ? HAS_PREDICATES[value] : undefined;
    if (term.value && !predicate) {
      warnings.push(`Unknown has:${term.value}`);
    }
    return predicate ?? matchesEverySession;
  }
  if (!value) {
    return matchesEverySession;
  }
  if (!term.key) {
    return (session) =>
      normalizeQueryValues([session.label, session.key, session.sessionId]).some((text) =>
        text.includes(value),
      );
  }

  switch (key) {
    case "agent":
      return (session) => normalizeLowercaseStringOrEmpty(session.agentId).includes(value);
    case "channel":
      return (session) => normalizeLowercaseStringOrEmpty(session.channel).includes(value);
    case "chat":
      return (session) => normalizeLowercaseStringOrEmpty(session.chatType).includes(value);
    case "provider":
      return (session) => getSessionProviders(session).some((provider) => provider.includes(value));
    case "model":
      return (session) => getSessionModels(session).some((model) => model.includes(value));
    case "tool":
      return (session) => getSessionTools(session).some((tool) => tool.includes(value));
    case "label":
      return (session) => normalizeLowercaseStringOrEmpty(session.label).includes(value);
    case "key":
    case "session":
    case "id":
      if (value.includes("*") || value.includes("?")) {
        return (session) =>
          matchesGlob(session.key, value) ||
          (session.sessionId ? matchesGlob(session.sessionId, value) : false);
      }
      return (session) =>
        normalizeLowercaseStringOrEmpty(session.key).includes(value) ||
        normalizeLowercaseStringOrEmpty(session.sessionId).includes(value);
  }

  if (!numericSpec || threshold === null) {
    return matchesEverySession;
  }
  const [getValue, matches] = numericSpec;
  return (session) => matches(getValue(session), threshold);
};

export function usageSearchAxis(
  term: ReturnType<typeof extractQueryTerms>[number],
): UsageSearchAxis | undefined {
  const key = normalizeLowercaseStringOrEmpty(term.key);
  const value = normalizeLowercaseStringOrEmpty(term.value);
  const axis = key === "has" ? value : value && "unknown".includes(value) ? key : undefined;
  return axis === "model" || axis === "provider" ? axis : undefined;
}

export function usageSearchChecks(row: SessionUsageEntry) {
  const entries = row.usage?.modelUsage;
  const uncertain = row.usage?.uncertainModels;
  if (
    !entries ||
    uncertain?.size === 0 ||
    !entries.some(
      (entry) =>
        !entry.model ||
        !entry.provider ||
        entry.model === "unknown" ||
        entry.provider === "unknown",
    )
  ) {
    return [];
  }
  return (["model", "provider"] as const).flatMap((axis) => {
    const count = countCreatorModelTokens(entries, { [axis]: "unknown" }, undefined, uncertain);
    if (!count.needsCheck) {
      return [];
    }
    const names = axis === "model" ? getSessionModels(row) : getSessionProviders(row);
    return [
      {
        axis,
        key: usageOverviewRowKey(row),
        names,
        calls: count.calls,
        possibleTokens: count.possibleTokens,
      },
    ];
  });
}

const filterSessionsByQuery = (sessions: SessionUsageEntry[], options: UsageOverviewOptions) => {
  const terms = extractQueryTerms(options.query ?? "");
  if (terms.length === 0) {
    return { sessions, warnings: [] };
  }

  const warnings: string[] = [];
  const searchAxes = new Set<UsageSearchAxis>();
  const categoricalTerms = new Map<string, UsageQueryPredicate[]>();
  const predicates: UsageQueryPredicate[] = [];
  for (const term of terms) {
    const key = normalizeLowercaseStringOrEmpty(term.key ?? "");
    const matchesQuery = prepareUsageQuery(term, key, warnings);
    const axis = usageSearchAxis(term);
    if (axis) {
      searchAxes.add(axis);
    }
    const verified = axis && options.verifiedNames?.[axis];
    const predicate: UsageQueryPredicate = verified
      ? (session) => matchesQuery(session) || verified.has(usageOverviewRowKey(session))
      : matchesQuery;
    if (!MULTI_VALUE_QUERY_KEYS.has(key)) {
      predicates.push(predicate);
      continue;
    }
    const existing = categoricalTerms.get(key);
    const alternatives = existing ?? [];
    if (!existing) {
      categoricalTerms.set(key, alternatives);
      predicates.push(
        (session) => alternatives.length === 0 || alternatives.some((match) => match(session)),
      );
    }
    if (term.value) {
      alternatives.push(predicate);
    }
  }

  const filtered = sessions.filter((session) => predicates.every((match) => match(session)));
  return { sessions: filtered, warnings, searchAxes };
};

function visitHours(
  session: Pick<SessionUsageEntry, "usage" | "updatedAt">,
  calendar: UsageCalendar,
  inclusive: boolean,
  visit: (hour: number, weekday: number, share: number) => boolean | void,
) {
  const start = session.usage?.firstActivity ?? session.updatedAt;
  const end = session.usage?.lastActivity ?? session.updatedAt;
  if (!start || !end) {
    return false;
  }
  const low = Math.min(start, end),
    high = Math.max(start, end);
  let cursor = low;
  while (cursor <= high) {
    const next = cursor === high ? cursor : Math.min(calendar.nextHour(cursor), high);
    const { hour, weekday } = calendar.at(cursor);
    if (visit(hour, weekday, low === high ? 1 : (next - cursor) / (high - low)) === false) {
      break;
    }
    if (cursor === high || (!inclusive && next === high)) {
      break;
    }
    cursor = next;
  }
  return true;
}

type SessionHours = {
  tokens: ArrayLike<number>;
  weekdayTokens: ArrayLike<number>;
  precise: boolean;
  messages?: { total: ArrayLike<number>; errors: ArrayLike<number> };
};

const hourProfiles = new WeakMap<UsageCalendar, WeakMap<object, SessionHours>>();
const localProfiles = new WeakMap<object, SessionHours>();

function sessionHours(
  usage: NonNullable<SessionUsageEntry["usage"]>,
  calendar: UsageCalendar,
): SessionHours {
  if (usage.localHours) {
    const cached = localProfiles.get(usage.localHours);
    if (cached) {
      return cached;
    }
    const { values, precise } = usage.localHours;
    const hours = {
      tokens: values.subarray(0, 24),
      weekdayTokens: values.subarray(24, 31),
      precise,
      messages: { total: values.subarray(31, 55), errors: values.subarray(55, 79) },
    };
    localProfiles.set(usage.localHours, hours);
    return hours;
  }
  let profiles = hourProfiles.get(calendar);
  if (!profiles) {
    profiles = new WeakMap();
    hourProfiles.set(calendar, profiles);
  }
  const cached = profiles.get(usage);
  if (cached) {
    return cached;
  }
  const tokens = Array<number>(24).fill(0);
  const weekdayTokens = Array<number>(7).fill(0);
  const hours: SessionHours = { tokens, weekdayTokens, precise: false };
  for (const value of usage.utcQuarterHourTokenUsage ?? []) {
    if (value.totalTokens <= 0) {
      continue;
    }
    const mapped = calendar.quarter(value.date, value.quarterIndex);
    if (!mapped) {
      continue;
    }
    hours.precise = true;
    tokens[mapped.hour]! += value.totalTokens;
    weekdayTokens[mapped.weekday]! += value.totalTokens;
  }
  if (usage.utcQuarterHourMessageCounts?.length) {
    const total = Array<number>(24).fill(0);
    const errors = Array<number>(24).fill(0);
    for (const value of usage.utcQuarterHourMessageCounts) {
      const mapped = calendar.quarter(value.date, value.quarterIndex);
      if (!mapped) {
        continue;
      }
      total[mapped.hour]! += value.total;
      errors[mapped.hour]! += value.errors;
    }
    hours.messages = { total, errors };
  }
  profiles.set(usage, hours);
  return hours;
}

function touchesHours(session: SessionUsageEntry, hours: Set<number>, calendar: UsageCalendar) {
  if (hours.size === 0) {
    return true;
  }
  const profile = session.usage ? sessionHours(session.usage, calendar) : undefined;
  if (profile?.precise) {
    return [...hours].some((hour) => (profile.tokens[hour] ?? 0) > 0);
  }
  let touches = false;
  visitHours(session, calendar, true, (hour) => {
    touches = hours.has(hour);
    return !touches;
  });
  return touches;
}

export function compactUsageOverviewSession(
  session: SessionUsageEntry,
  days: ReadonlySet<string>,
): SessionUsageEntry {
  if (!session.usage) {
    return session;
  }
  const source = session.usage;
  const row = sessionRowTotals(session, days);
  const usage = {
    input: row.input,
    output: row.output,
    cacheRead: row.cacheRead,
    cacheWrite: row.cacheWrite,
    totalTokens: row.totalTokens,
    totalCost: row.totalCost,
    inputCost: row.inputCost,
    outputCost: row.outputCost,
    cacheReadCost: row.cacheReadCost,
    cacheWriteCost: row.cacheWriteCost,
    missingCostEntries: row.missingCostEntries,
    cacheUnmeasuredInput: row.cacheUnmeasuredInput,
    missingCostByModel: row.missingCostByModel ?? source.missingCostByModel,
    computedAt: source.computedAt,
    staleSince: source.staleSince,
    refreshing: source.refreshing,
    sessionId: source.sessionId,
    firstActivity: source.firstActivity,
    lastActivity: source.lastActivity,
    durationMs: source.durationMs,
    messageCounts: source.messageCounts,
    toolUsage: source.toolUsage,
    modelUsage: source.modelUsage,
    latency: source.latency,
  };
  return { ...session, usage };
}

function selectUsageOverviewSessions(
  sessions: SessionUsageEntry[],
  options: UsageOverviewOptions,
  calendar: UsageCalendar,
) {
  const days = new Set(options.selectedDays);
  const hours = new Set(options.selectedHours);
  const queried = filterSessionsByQuery(
    sessions.filter((session) => touchesHours(session, hours, calendar)),
    options,
  );
  const matched = queried.sessions.filter(
    (session) =>
      !days.size ||
      (session.usage?.activityDates?.length
        ? session.usage.activityDates.some((day) => days.has(day))
        : Boolean(session.updatedAt && days.has(calendar.at(session.updatedAt).date))),
  );
  const selected = new Set(options.selectedSessions);
  const scoped = selected.size ? matched.filter((session) => selected.has(session.key)) : matched;
  const recent = options.recentKeys === undefined ? undefined : new Set(options.recentKeys);
  const roster = recent ? matched.filter((session) => recent.has(session.key)) : matched;
  return { days, queried, matched, selected, scoped, roster };
}

function creatorModelUsage(
  rows: readonly SessionUsageEntry[],
  pair: UsageCreatorModel,
  days: ReadonlySet<string>,
  checks: UsageCreatorModelCheck[],
): NonNullable<SessionsUsageOverview["creatorModelUsage"]> {
  const tokensByCreator = new Map<string, number>();
  for (const { creatorKey = UNKNOWN_USAGE_CREATOR_KEY, usage, agentId, key, computing } of rows) {
    const entries = days.size ? usage?.dailyModelUsage : usage?.modelUsage;
    const count = countCreatorModelTokens(entries ?? [], pair, days, usage?.uncertainModels);
    if (count.needsCheck || usage?.staleSince !== undefined || computing) {
      checks.push({
        creatorKey,
        agentId,
        key,
        possibleTokens: count.possibleTokens,
        calls: count.calls,
      });
      continue;
    }
    if (count.tokens !== undefined) {
      tokensByCreator.set(creatorKey, (tokensByCreator.get(creatorKey) ?? 0) + count.tokens);
    }
  }
  return { ...pair, rows: Array.from(tokensByCreator, ([key, tokens]) => ({ key, tokens })) };
}

export type UsageSearchCheck = Omit<ReturnType<typeof usageSearchChecks>[number], "names"> & {
  filterOnly?: boolean;
};

export function usageSearchCandidates(
  rows: SessionUsageEntry[],
  options: UsageOverviewOptions,
  dayBucket: UsageDailyBucket,
) {
  if (!options.query || options.verifiedNames) {
    return [];
  }
  const terms = extractQueryTerms(options.query);
  const axes = new Set(terms.map(usageSearchAxis).filter((axis) => axis !== undefined));
  if (!axes.size) {
    return [];
  }
  const alternatives = new Map(
    [...axes].map((axis) => [
      axis,
      terms
        .filter((term) => normalizeLowercaseStringOrEmpty(term.key) === axis && term.value)
        .map((term) => normalizeLowercaseStringOrEmpty(term.value)),
    ]),
  );
  const possible: NonNullable<UsageOverviewOptions["verifiedNames"]> = {};
  const checks: UsageSearchCheck[] = [];
  const candidates: SessionUsageEntry[] = [];
  for (const row of rows) {
    const start = checks.length;
    for (const { names, ...check } of usageSearchChecks(row)) {
      const values = alternatives.get(check.axis);
      if (!values || names.includes("unknown")) {
        continue;
      }
      const filterOnly = names.some(
        (name) => !values.length || values.some((value) => name.includes(value)),
      );
      (possible[check.axis] ??= new Set()).add(check.key);
      checks.push({ ...check, filterOnly });
    }
    if (checks.length !== start) {
      candidates.push(row);
    }
  }
  if (!checks.length) {
    return checks;
  }
  const { queried, matched, days, selected } = selectUsageOverviewSessions(
    candidates,
    { ...options, verifiedNames: possible },
    createUsageCalendar(dayBucket),
  );
  const visible = new Set(matched.map(usageOverviewRowKey));
  if (days.size) {
    for (const row of queried.sessions) {
      if (!selected.size || selected.has(row.key)) {
        visible.add(usageOverviewRowKey(row));
      }
    }
  }
  return checks.filter((check) => visible.has(check.key));
}

export function selectUsageOverviewPage(params: {
  rows: SessionUsageEntry[];
  options: UsageOverviewOptions;
  dayBucket: UsageDailyBucket;
}): SessionUsageEntry[] {
  const { roster } = selectUsageOverviewSessions(
    params.rows,
    params.options,
    createUsageCalendar(params.dayBucket),
  );
  return usageOverviewPage(roster, params.options);
}

export function buildUsageOverview(params: {
  rows: SessionUsageEntry[];
  options: UsageOverviewOptions;
  dayBucket: UsageDailyBucket;
  compact?: boolean;
  modelRows?: "recorded" | "grouped";
}): UsageOverviewSlice {
  const { options, rows: sessions } = params;
  const calendar = createUsageCalendar(params.dayBucket);
  const { days, queried, matched, selected, scoped, roster } = selectUsageOverviewSessions(
    sessions,
    options,
    calendar,
  );
  const filters = {
    agent: new Map<string, number>(),
    channel: new Map<string, number>(),
    provider: new Map<string, number>(),
    model: new Map<string, number>(),
    tool: new Map<string, number>(),
  };
  for (const session of sessions) {
    const values = {
      agent: new Set<string>(),
      channel: new Set<string>(),
      provider: new Set<string>(),
      model: new Set<string>(),
      tool: new Set<string>(),
    };
    if (session.agentId) {
      values.agent.add(session.agentId);
    }
    if (session.channel) {
      values.channel.add(session.channel);
    }
    for (const provider of [
      session.modelProvider,
      session.providerOverride,
      session.origin?.provider,
    ]) {
      if (provider) {
        values.provider.add(provider);
      }
    }
    if (session.model) {
      values.model.add(session.model);
    }
    for (const axis of ["model", "provider"] as const) {
      if (options.verifiedNames?.[axis]?.has(usageOverviewRowKey(session))) {
        values[axis].add("unknown");
      }
      const check = queried.searchAxes?.has(axis);
      for (const entry of session.usage?.modelUsage ?? []) {
        const name = check ? recordedName(session, entry, axis) : entry[axis];
        if (name) {
          values[axis].add(name);
        }
      }
    }
    for (const tool of session.usage?.toolUsage?.tools ?? []) {
      values.tool.add(tool.name);
    }
    for (const key of USAGE_FILTER_KEYS) {
      for (const value of values[key]) {
        filters[key].set(value, (filters[key].get(value) ?? 0) + 1);
      }
    }
  }

  const selectedSources = new Map(
    sessions
      .filter((session) => selected.has(session.key))
      .map((session) => [session.key, session]),
  );
  const selectedUsageComplete = selected.size
    ? selectedSources.size === selected.size &&
      [...selectedSources.values()].every(
        (session) =>
          session.usage &&
          !session.computing &&
          session.usage.staleSince === undefined &&
          !session.usage.refreshing,
      )
    : undefined;
  const selectedRows = new Map(
    selected.size ? scoped.map((session) => [session.key, session]) : [],
  );
  const toRow = (session: SessionUsageEntry) =>
    params.compact === false ? session : compactUsageOverviewSession(session, days);
  const accumulator = createUsageAggregateAccumulator(days, params.modelRows ?? "grouped");
  const creatorModelChecks: UsageCreatorModelCheck[] = [];
  const overview: SessionsUsageOverview = {
    ...(options.creatorModel
      ? {
          creatorModelUsage: creatorModelUsage(
            scoped,
            options.creatorModel,
            days,
            creatorModelChecks,
          ),
        }
      : {}),
    total: roster.length,
    unfilteredSessionCount: sessions.length,
    selectedSessionCount: 0,
    selectedRowCount: scoped.length,
    selectedUsageComplete,
    selectedRows: [...selected].flatMap((key) => {
      const session = selectedRows.get(key);
      return session ? [toRow(session)] : [];
    }),
    tableSessionCount: matched.length,
    tableTotals: { tokens: 0, cost: 0, errors: 0 },
    offset: options.offset ?? 0,
    limit: options.limit ?? USAGE_OVERVIEW_PAGE_SIZE,
    queryWarnings: queried.warnings,
    hourTokens: Array.from({ length: 24 }, () => 0),
    weekdayTokens: Array.from({ length: 7 }, () => 0),
    hasTimelineData: false,
    durationMs: 0,
    durationCount: 0,
    hourlyMessages: Array.from({ length: 24 }, () => 0),
    hourlyErrors: Array.from({ length: 24 }, () => 0),
    filterOptions: {
      // oxlint-disable-next-line unicorn/no-array-sort -- The keys spread is a private array.
      agent: [...filters.agent.keys()].sort(),
      // oxlint-disable-next-line unicorn/no-array-sort -- The keys spread is a private array.
      channel: [...filters.channel.keys()].sort(),
      // oxlint-disable-next-line unicorn/no-array-sort -- The keys spread is a private array.
      provider: [...filters.provider.keys()].sort(),
      // oxlint-disable-next-line unicorn/no-array-sort -- The keys spread is a private array.
      model: [...filters.model.keys()].sort(),
      // oxlint-disable-next-line unicorn/no-array-sort -- The keys spread is a private array.
      tool: [...filters.tool.keys()].sort(),
    },
    filterOptionCounts: {
      agent: Object.fromEntries(filters.agent),
      channel: Object.fromEntries(filters.channel),
      provider: Object.fromEntries(filters.provider),
      model: Object.fromEntries(filters.model),
      tool: Object.fromEntries(filters.tool),
    },
  };
  for (const session of matched) {
    const row = sessionRowTotals(session, days);
    overview.tableTotals.tokens += row.totalTokens;
    overview.tableTotals.cost += row.totalCost;
    overview.tableTotals.errors += session.usage?.messageCounts?.errors ?? 0;
  }
  for (const session of scoped) {
    const usage = session.usage;
    accumulator.add(session);
    if (!usage) {
      continue;
    }
    if ((usage.durationMs ?? 0) > 0) {
      overview.durationMs += usage.durationMs!;
      overview.durationCount++;
    }
    addOverviewHours(overview, session, calendar);
  }
  const totals = days.size ? accumulator.totalsForDays(days) : accumulator.totals;
  if (days.size) {
    const accumulated = new Set(scoped);
    for (const session of queried.sessions) {
      if (!accumulated.has(session) && (!selected.size || selected.has(session.key))) {
        accumulator.addCalendar(session.usage);
      }
    }
  }
  const aggregates = accumulator.finish();
  overview.selectedSessionCount = aggregates.sessionCount ?? 0;
  if (days.size) {
    for (const creator of aggregates.byCreator ?? []) {
      creator.daily = creator.daily.filter((day) => days.has(day.date));
      creator.totals = createEmptyCostUsageTotals();
      for (const day of creator.daily) {
        addCostUsageTotals(creator.totals, day);
      }
      creator.sessionCount = creator.sessionActivity.reduce(
        (count, activity) =>
          count + (activity.dates.some((day) => days.has(day)) ? activity.sessionCount : 0),
        0,
      );
    }
  }
  return {
    ...(creatorModelChecks.length ? { creatorModelChecks } : {}),
    sessions: usageOverviewPage(roster, options).map(toRow),
    totals,
    aggregates,
    overview,
  };
}

function addOverviewHours(
  overview: SessionsUsageOverview,
  session: Pick<SessionUsageEntry, "usage" | "updatedAt">,
  calendar: UsageCalendar,
) {
  const usage = session.usage;
  if (!usage) {
    return;
  }
  const hours = sessionHours(usage, calendar);
  if (usage.totalTokens > 0) {
    if (hours.precise) {
      overview.hasTimelineData = true;
      for (let hour = 0; hour < 24; hour += 1) {
        overview.hourTokens[hour]! += hours.tokens[hour]!;
      }
      for (let weekday = 0; weekday < 7; weekday += 1) {
        overview.weekdayTokens[weekday]! += hours.weekdayTokens[weekday]!;
      }
    } else {
      overview.hasTimelineData =
        visitHours(session, calendar, false, (hour, weekday, share) => {
          overview.hourTokens[hour]! += usage.totalTokens * share;
          overview.weekdayTokens[weekday]! += usage.totalTokens * share;
        }) || overview.hasTimelineData;
    }
  }
  if (usage.messageCounts?.total) {
    if (hours.messages) {
      for (let hour = 0; hour < 24; hour += 1) {
        overview.hourlyMessages[hour]! += hours.messages.total[hour]!;
        overview.hourlyErrors[hour]! += hours.messages.errors[hour]!;
      }
    } else {
      visitHours(session, calendar, false, (hour, _weekday, share) => {
        overview.hourlyMessages[hour]! += usage.messageCounts!.total * share;
        overview.hourlyErrors[hour]! += usage.messageCounts!.errors * share;
      });
    }
  }
}

export function buildSummedUsageOverview(params: {
  creatorModelUsage?: SessionsUsageOverview["creatorModelUsage"];
  usage: ReadonlyArray<NonNullable<SessionUsageEntry["usage"]>>;
  attribution: SessionsUsageAggregates;
  population: number;
  tableTotals: SessionsUsageOverview["tableTotals"];
  durationMs: number;
  durationCount: number;
  filterOptionCounts: UsageFilterOptionCounts;
  pageKeys: readonly string[];
  rows: SessionUsageEntry[];
  matched?: {
    usage: ReadonlyArray<NonNullable<SessionUsageEntry["usage"]>>;
    attribution: SessionsUsageAggregates;
    population: number;
    tableTotals: SessionsUsageOverview["tableTotals"];
    durationMs: number;
    durationCount: number;
  };
  options: UsageOverviewOptions;
  dayBucket: UsageDailyBucket;
}): UsageOverviewSlice {
  const { options } = params;
  const calendar = createUsageCalendar(params.dayBucket);
  const counts = params.filterOptionCounts;
  const sortedKeys = (record: Record<string, number>) => Object.keys(record).toSorted();
  const overview: SessionsUsageOverview = {
    ...(params.creatorModelUsage ? { creatorModelUsage: params.creatorModelUsage } : {}),
    total: params.population,
    unfilteredSessionCount: params.population,
    selectedSessionCount: 0,
    selectedRowCount: params.population,
    selectedUsageComplete: undefined,
    selectedRows: [],
    tableSessionCount: params.population,
    tableTotals: params.tableTotals,
    offset: options.offset ?? 0,
    limit: options.limit ?? USAGE_OVERVIEW_PAGE_SIZE,
    queryWarnings: [],
    hourTokens: Array.from({ length: 24 }, () => 0),
    weekdayTokens: Array.from({ length: 7 }, () => 0),
    hasTimelineData: false,
    durationMs: params.durationMs,
    durationCount: params.durationCount,
    hourlyMessages: Array.from({ length: 24 }, () => 0),
    hourlyErrors: Array.from({ length: 24 }, () => 0),
    filterOptions: {
      agent: sortedKeys(counts.agent),
      channel: sortedKeys(counts.channel),
      provider: sortedKeys(counts.provider),
      model: sortedKeys(counts.model),
      tool: sortedKeys(counts.tool),
    },
    filterOptionCounts: counts,
  };
  const accumulator = createUsageAggregateAccumulator();
  for (const usage of params.usage) {
    accumulator.addUsage(usage);
    addOverviewHours(overview, { usage, updatedAt: undefined }, calendar);
  }
  accumulator.merge({ totals: createEmptyCostUsageTotals(), aggregates: params.attribution });
  const aggregates = accumulator.finish();
  overview.selectedSessionCount = aggregates.sessionCount ?? 0;
  const { matched: matchedRows } = params;
  if (options.selectedDays?.length && matchedRows && !options.selectedSessions?.length) {
    const days = new Set(options.selectedDays);
    const view: SessionsUsageOverview = {
      ...overview,
      total: matchedRows.population,
      selectedRowCount: matchedRows.population,
      tableSessionCount: matchedRows.population,
      tableTotals: matchedRows.tableTotals,
      hourTokens: Array.from({ length: 24 }, () => 0),
      weekdayTokens: Array.from({ length: 7 }, () => 0),
      hasTimelineData: false,
      durationMs: matchedRows.durationMs,
      durationCount: matchedRows.durationCount,
      hourlyMessages: Array.from({ length: 24 }, () => 0),
      hourlyErrors: Array.from({ length: 24 }, () => 0),
    };
    const scoped = createUsageAggregateAccumulator(days);
    for (const usage of matchedRows.usage) {
      scoped.addUsage(usage);
      addOverviewHours(view, { usage, updatedAt: undefined }, calendar);
    }
    scoped.merge({ totals: createEmptyCostUsageTotals(), aggregates: matchedRows.attribution });
    const totals = scoped.totalsForDays(days);
    const matchedAggregates = scoped.finish();
    view.selectedSessionCount = matchedAggregates.sessionCount ?? 0;
    for (const creator of matchedAggregates.byCreator ?? []) {
      creator.daily = creator.daily.filter((day) => days.has(day.date));
      creator.totals = createEmptyCostUsageTotals();
      for (const day of creator.daily) {
        addCostUsageTotals(creator.totals, day);
      }
      creator.sessionCount = creator.sessionActivity.reduce(
        (count, activity) =>
          count + (activity.dates.some((day) => days.has(day)) ? activity.sessionCount : 0),
        0,
      );
    }
    const rowsByKey = new Map(params.rows.map((row) => [usageOverviewRowKey(row), row]));
    return {
      sessions: params.pageKeys.flatMap((key) => {
        const row = rowsByKey.get(key);
        return row ? [compactUsageOverviewSession(row, days)] : [];
      }),
      totals,
      aggregates: {
        ...matchedAggregates,
        costDaily: aggregates.costDaily,
        modelDaily: aggregates.modelDaily,
      },
      overview: view,
    };
  }
  if (options.selectedDays?.length) {
    const matched = buildUsageOverview({
      rows: params.rows,
      options,
      dayBucket: params.dayBucket,
      modelRows: "recorded",
    });
    return {
      ...matched,
      aggregates: options.selectedSessions?.length
        ? matched.aggregates
        : {
            ...matched.aggregates,
            costDaily: aggregates.costDaily,
            modelDaily: aggregates.modelDaily,
          },
      overview: {
        ...matched.overview,
        unfilteredSessionCount: params.population,
        filterOptions: overview.filterOptions,
        filterOptionCounts: counts,
      },
    };
  }
  const days = new Set<string>();
  const rowsByKey = new Map(params.rows.map((row) => [usageOverviewRowKey(row), row]));
  const sessions = params.pageKeys.flatMap((key) => {
    const row = rowsByKey.get(key);
    return row ? [compactUsageOverviewSession(row, days)] : [];
  });
  const selected = new Set(options.selectedSessions);
  if (!selected.size) {
    return { sessions, totals: accumulator.totals, aggregates, overview };
  }
  const scoped = buildUsageOverview({
    rows: params.rows.filter((row) => selected.has(row.key)),
    modelRows: "recorded",
    options,
    dayBucket: params.dayBucket,
  });
  return {
    sessions,
    ...(scoped.creatorModelChecks ? { creatorModelChecks: scoped.creatorModelChecks } : {}),
    totals: scoped.totals,
    aggregates: scoped.aggregates,
    overview: {
      ...overview,
      ...(scoped.overview.creatorModelUsage
        ? { creatorModelUsage: scoped.overview.creatorModelUsage }
        : {}),
      selectedSessionCount: scoped.overview.selectedSessionCount,
      selectedRowCount: scoped.overview.selectedRowCount,
      selectedUsageComplete: scoped.overview.selectedUsageComplete,
      selectedRows: scoped.overview.selectedRows,
      hourTokens: scoped.overview.hourTokens,
      weekdayTokens: scoped.overview.weekdayTokens,
      hasTimelineData: scoped.overview.hasTimelineData,
      durationMs: scoped.overview.durationMs,
      durationCount: scoped.overview.durationCount,
      hourlyMessages: scoped.overview.hourlyMessages,
      hourlyErrors: scoped.overview.hourlyErrors,
    },
  };
}

export function rankUsageOverviewPageRows(
  rows: ReadonlyMap<string, { metric: number; updatedAt: number; sessionKey: string }>,
  page: {
    ascending: boolean;
    days?: readonly string[];
    selected: readonly string[];
    offset: number;
    limit: number;
  },
): string[] {
  if (page.days && page.selected.length > 0) {
    return [...rows.keys()];
  }
  const direction = page.ascending ? -1 : 1;
  return [...rows]
    .toSorted(
      ([, left], [, right]) =>
        direction *
        (right.metric - left.metric ||
          right.updatedAt - left.updatedAt ||
          (left.sessionKey < right.sessionKey ? -1 : left.sessionKey > right.sessionKey ? 1 : 0)),
    )
    .slice(page.offset, page.offset + page.limit)
    .map(([id]) => id);
}
