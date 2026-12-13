import type {
  ActivityUsageResult,
  SessionsUsageResult,
} from "../../../../src/shared/usage-types.js";
import { GatewayRequestError } from "../../api/gateway-connect-errors.ts";
import type { SessionRequestClient } from "./session-capability.ts";

export type SessionUsageTarget = { key: string; agentId?: string };

export type SessionUsageQuery = {
  startDate: string;
  endDate: string;
  scope: "instance" | "family";
  timeZone: "local" | "utc";
  agentId?: string;
  creatorKey?: string;
  query?: string;
  selectedDays?: string[];
  selectedSessions?: string[];
  offset?: number;
  sort?: "recent" | "tokens" | "cost" | "messages" | "errors";
  sortDirection?: "asc" | "desc";
};

type SessionUsageRequestQuery =
  | SessionUsageQuery
  | (Omit<SessionUsageQuery, "startDate" | "endDate"> & { range: "all" | "30d" });

function formatUtcOffset(timezoneOffsetMinutes: number): string {
  const offsetFromUtcMinutes = -timezoneOffsetMinutes;
  const sign = offsetFromUtcMinutes >= 0 ? "+" : "-";
  const absMinutes = Math.abs(offsetFromUtcMinutes);
  const hours = Math.floor(absMinutes / 60);
  const minutes = absMinutes % 60;
  return minutes === 0
    ? `UTC${sign}${hours}`
    : `UTC${sign}${hours}:${minutes.toString().padStart(2, "0")}`;
}

export function buildSessionUsageDateParams(timeZone: "local" | "utc") {
  return timeZone === "utc"
    ? { mode: "utc" }
    : {
        mode: "specific",
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        utcOffset: formatUtcOffset(new Date().getTimezoneOffset()),
      };
}

export async function requestActivityUsage(
  client: SessionRequestClient,
  personId: string,
  dates: readonly string[],
): Promise<ActivityUsageResult | null> {
  try {
    return await client.request<ActivityUsageResult>("sessions.usage", {
      projection: "activity",
      creatorKey: JSON.stringify(["profile", personId]),
      agentScope: "all",
      groupBy: "instance",
      startDate: dates[0],
      endDate: dates.at(-1),
      ...buildSessionUsageDateParams("local"),
    });
  } catch (error) {
    if (
      error instanceof GatewayRequestError &&
      error.gatewayCode === "INVALID_REQUEST" &&
      error.message.startsWith("invalid sessions.usage params: at /projection:")
    ) {
      return null;
    }
    throw error;
  }
}

export function requestSessionUsage(
  client: SessionRequestClient,
  query: SessionUsageRequestQuery,
  options?: {
    key?: string;
    projection?: "overview";
    limit?: number;
    includeContextWeight?: boolean;
    signal?: AbortSignal;
  },
): Promise<SessionsUsageResult> {
  const key = options?.key;
  const params = {
    ...("range" in query
      ? { range: query.range }
      : { startDate: query.startDate, endDate: query.endDate }),
    ...(query.agentId ? { agentId: query.agentId } : key ? {} : { agentScope: "all" }),
    ...buildSessionUsageDateParams(query.timeZone),
    ...(query.creatorKey ? { creatorKey: query.creatorKey } : {}),
    groupBy: query.scope,
    ...(key
      ? { key, limit: 1 }
      : {
          limit: options?.limit ?? (options?.projection === "overview" ? 50 : 1000),
          ...(options?.projection ? { projection: options.projection } : {}),
          ...(query.query ? { query: query.query } : {}),
          ...(query.selectedDays?.length ? { selectedDays: query.selectedDays } : {}),
          ...(query.selectedSessions?.length ? { selectedSessions: query.selectedSessions } : {}),
          ...(query.offset ? { offset: query.offset } : {}),
          ...(query.sort ? { sort: query.sort } : {}),
          ...(query.sortDirection ? { sortDirection: query.sortDirection } : {}),
        }),
    includeContextWeight: options?.includeContextWeight === true,
  };
  return options?.signal
    ? client.request<SessionsUsageResult>("sessions.usage", params, { signal: options.signal })
    : client.request<SessionsUsageResult>("sessions.usage", params);
}
