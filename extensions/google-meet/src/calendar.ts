import { parseDateStringTimestampMs } from "openclaw/plugin-sdk/number-runtime";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import { requestGoogleApi } from "./google-api.js";
import { normalizeMeetUrl } from "./meet-url.js";

const GOOGLE_CALENDAR_API_BASE_URL = "https://www.googleapis.com/calendar/v3";
const GOOGLE_CALENDAR_API_HOST = "www.googleapis.com";
const GOOGLE_CALENDAR_EVENTS_SCOPE = "https://www.googleapis.com/auth/calendar.events.readonly";

type GoogleCalendarEventDate = {
  date?: string;
  dateTime?: string;
  timeZone?: string;
};

type GoogleCalendarConferenceEntryPoint = {
  entryPointType?: string;
  uri?: string;
  label?: string;
};

type GoogleMeetCalendarEvent = {
  id?: string;
  summary?: string;
  description?: string;
  location?: string;
  status?: string;
  htmlLink?: string;
  hangoutLink?: string;
  start?: GoogleCalendarEventDate;
  end?: GoogleCalendarEventDate;
  conferenceData?: {
    conferenceId?: string;
    conferenceSolution?: {
      key?: { type?: string };
      name?: string;
    };
    entryPoints?: GoogleCalendarConferenceEntryPoint[];
  };
};

export type GoogleMeetCalendarLookupResult = Awaited<
  ReturnType<typeof findGoogleMeetCalendarEvent>
>;

function normalizeGoogleMeetCalendarUri(value: string | undefined): string | undefined {
  if (!value?.trim()) {
    return undefined;
  }
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }
    if (
      url.hostname.toLowerCase() !== "meet.google.com" ||
      url.port ||
      url.username ||
      url.password
    ) {
      return undefined;
    }
    // Calendar entry points may use HTTP. Upgrade before passing the URL to the
    // stricter runtime boundary so browser and node-host navigation stay HTTPS-only.
    url.protocol = "https:";
    return normalizeMeetUrl(url.toString());
  } catch {
    return undefined;
  }
}

function extractGoogleMeetUriFromText(value: string | undefined): string | undefined {
  const matches = value?.matchAll(/https:\/\/meet\.google\.com\/[a-z0-9-]+/gi);
  for (const match of matches ?? []) {
    const uri = normalizeGoogleMeetCalendarUri(match[0]);
    if (uri) {
      return uri;
    }
  }
  return undefined;
}

function findFirstGoogleMeetCalendarUri(
  entryPoints: GoogleCalendarConferenceEntryPoint[],
  predicate: (entry: GoogleCalendarConferenceEntryPoint) => boolean = () => true,
): string | undefined {
  for (const entry of entryPoints) {
    if (!predicate(entry)) {
      continue;
    }
    const uri = normalizeGoogleMeetCalendarUri(entry.uri);
    if (uri) {
      return uri;
    }
  }
  return undefined;
}

function extractGoogleMeetUriFromCalendarEvent(event: GoogleMeetCalendarEvent): string | undefined {
  const hangoutLink = normalizeGoogleMeetCalendarUri(event.hangoutLink);
  if (hangoutLink) {
    return hangoutLink;
  }
  const entryPoints = event.conferenceData?.entryPoints ?? [];
  return (
    findFirstGoogleMeetCalendarUri(entryPoints, (entry) => entry.entryPointType === "video") ??
    findFirstGoogleMeetCalendarUri(entryPoints) ??
    extractGoogleMeetUriFromText(event.location) ??
    extractGoogleMeetUriFromText(event.description)
  );
}

export function buildGoogleMeetCalendarDayWindow(now = new Date()) {
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setHours(24, 0, 0, 0);
  return { timeMin: start.toISOString(), timeMax: end.toISOString() };
}

function createCalendarTimestampParser(timeZone?: string) {
  let formatter: Intl.DateTimeFormat | undefined;
  function offsetAt(ms: number) {
    formatter ??= new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" });
    const zone = formatter.formatToParts(ms).find((part) => part.type === "timeZoneName")?.value;
    const [hours = 0, minutes = 0, seconds = 0] = (zone ?? "GMT").slice(4).split(":").map(Number);
    return (zone?.startsWith("GMT-") ? -1000 : 1000) * (hours * 3600 + minutes * 60 + seconds);
  }
  return (value?: GoogleCalendarEventDate) => {
    const ms = parseDateStringTimestampMs(value?.dateTime ?? value?.date);
    if (ms === undefined || value?.dateTime !== undefined || !timeZone || timeZone === "UTC") {
      return ms;
    }
    // Start with the earlier offset so a repeated midnight uses its first occurrence.
    const first = ms - offsetAt(ms - 86_400_000);
    const offset = offsetAt(first);
    const midnight = ms - offset;
    if (midnight === first || offsetAt(midnight) === offset) {
      return midnight;
    }
    // A forward jump skipped midnight. The date begins at the transition itself.
    let low = midnight;
    let high = first;
    while (high - low > 1) {
      const mid = Math.floor((low + high) / 2);
      if (offsetAt(mid) === offset) {
        high = mid;
      } else {
        low = mid;
      }
    }
    return high;
  };
}

function rankCalendarEvent(
  event: GoogleMeetCalendarEvent,
  nowMs: number,
  parseTimestamp: ReturnType<typeof createCalendarTimestampParser>,
): number {
  const startMs = parseTimestamp(event.start) ?? Number.POSITIVE_INFINITY;
  const endMs = parseTimestamp(event.end) ?? startMs;
  if (startMs <= nowMs && endMs > nowMs) {
    return 0;
  }
  if (startMs > nowMs) {
    return startMs - nowMs;
  }
  return nowMs - startMs + 30 * 24 * 60 * 60 * 1000;
}

type GoogleMeetCalendarQuery = {
  accessToken: string;
  calendarId?: string;
  eventQuery?: string;
  timeMin?: string;
  timeMax?: string;
};

async function fetchGoogleCalendarEvents(params: GoogleMeetCalendarQuery) {
  const calendarId = params.calendarId?.trim() || "primary";
  const now = new Date();
  const defaultTimeMax = new Date(now);
  defaultTimeMax.setDate(defaultTimeMax.getDate() + 7);
  const events: GoogleMeetCalendarEvent[] = [];
  const seenPageTokens = new Set<string>();
  let timeZone: string | undefined;
  let pageToken: string | undefined;
  do {
    pageToken = await requestGoogleApi(
      {
        url: `${GOOGLE_CALENDAR_API_BASE_URL}/calendars/${encodeURIComponent(calendarId)}/events`,
        query: {
          maxResults: 50,
          orderBy: "startTime",
          q: params.eventQuery?.trim() || undefined,
          showDeleted: false,
          singleEvents: true,
          timeMin: params.timeMin ?? now.toISOString(),
          timeMax: params.timeMax ?? defaultTimeMax.toISOString(),
          pageToken,
        },
        accessToken: params.accessToken,
        allowedHostname: GOOGLE_CALENDAR_API_HOST,
        auditContext: "google-meet.calendar.events.list",
        prefix: "Google Calendar events.list",
        scopes: [GOOGLE_CALENDAR_EVENTS_SCOPE],
      },
      async (response) => {
        const payload = await readProviderJsonResponse<{
          items?: unknown;
          nextPageToken?: unknown;
          timeZone?: string;
        }>(response, "Google Calendar events.list");
        if (payload.items !== undefined && !Array.isArray(payload.items)) {
          throw new Error("Google Calendar events.list response had non-array items");
        }
        events.push(...((payload.items ?? []) as GoogleMeetCalendarEvent[]));
        timeZone ??= payload.timeZone;
        return typeof payload.nextPageToken === "string" ? payload.nextPageToken : undefined;
      },
    );
    if (pageToken && seenPageTokens.has(pageToken)) {
      throw new Error("Google Calendar events.list repeated nextPageToken; retry later.");
    }
    if (pageToken) {
      seenPageTokens.add(pageToken);
    }
  } while (pageToken);
  return { calendarId, events, now, timeZone };
}

export async function listGoogleMeetCalendarEvents(params: GoogleMeetCalendarQuery) {
  const { calendarId, events, now, timeZone } = await fetchGoogleCalendarEvents(params);
  const parseTimestamp = createCalendarTimestampParser(timeZone);
  const meetEvents = [];
  let best: GoogleMeetCalendarEvent | undefined;
  let bestRank = Number.POSITIVE_INFINITY;
  for (const event of events) {
    const meetingUri = extractGoogleMeetUriFromCalendarEvent(event);
    if (!meetingUri) {
      continue;
    }
    meetEvents.push({ event, meetingUri, selected: false });
    if (event.status !== "cancelled") {
      const rank = rankCalendarEvent(event, now.getTime(), parseTimestamp);
      if (!best || rank < bestRank) {
        best = event;
        bestRank = rank;
      }
    }
  }
  for (const entry of meetEvents) {
    entry.selected = entry.event === best;
  }
  return { calendarId, events: meetEvents };
}

export async function findGoogleMeetCalendarEvent(params: GoogleMeetCalendarQuery) {
  const result = await listGoogleMeetCalendarEvents(params);
  const selected = result.events.find((event) => event.selected) ?? result.events[0];
  if (!selected) {
    throw new Error("No Google Calendar event with a Google Meet link matched the query");
  }
  return {
    calendarId: result.calendarId,
    event: selected.event,
    meetingUri: selected.meetingUri,
  };
}
