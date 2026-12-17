import { isDeepStrictEqual } from "node:util";
import { readPositiveIntegerParam } from "openclaw/plugin-sdk/channel-actions";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import {
  normalizeOptionalString,
  readNonBlankString,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  buildGoogleMeetCalendarDayWindow,
  findGoogleMeetCalendarEvent,
  type GoogleMeetCalendarLookupResult,
} from "./calendar.js";
import type { GoogleMeetConfig } from "./config.js";
import { fetchGoogleMeetSpace } from "./meet-api.js";
import { fetchGoogleMeetArtifacts, fetchGoogleMeetAttendance } from "./meet.js";
import { resolveManagedGoogleMeetAccessToken, type GoogleMeetOAuthRuntime } from "./oauth-owner.js";
import { resolveMeetingInput } from "./plugin-registration.js";
const loadGoogleMeetExportModule = createLazyRuntimeModule(() => import("./cli-export.js"));

export async function resolveGoogleMeetTokenFromParams(
  config: GoogleMeetConfig,
  raw: Record<string, unknown>,
  runtime?: GoogleMeetOAuthRuntime,
) {
  const { resolveGoogleMeetAccessToken } = await import("./oauth.js");
  const oauth = {
    clientId: normalizeOptionalString(raw.clientId) ?? config.oauth.clientId,
    clientSecret: normalizeOptionalString(raw.clientSecret) ?? config.oauth.clientSecret,
    refreshToken: normalizeOptionalString(raw.refreshToken) ?? config.oauth.refreshToken,
    accessToken: normalizeOptionalString(raw.accessToken) ?? config.oauth.accessToken,
    expiresAt: typeof raw.expiresAt === "number" ? raw.expiresAt : config.oauth.expiresAt,
  };
  const configured = isDeepStrictEqual(oauth, config.oauth);
  return runtime && configured
    ? resolveManagedGoogleMeetAccessToken(config.oauth, runtime)
    : resolveGoogleMeetAccessToken(oauth);
}

function wantsCalendarLookup(raw: Record<string, unknown>): boolean {
  return raw.today === true || Boolean(normalizeOptionalString(raw.event));
}

export async function resolveMeetingFromParams(params: {
  config: GoogleMeetConfig;
  raw: Record<string, unknown>;
  accessToken: string;
}): Promise<{ meeting: string; calendarEvent?: GoogleMeetCalendarLookupResult }> {
  if (wantsCalendarLookup(params.raw)) {
    const window = params.raw.today === true ? buildGoogleMeetCalendarDayWindow() : {};
    const calendarEvent = await findGoogleMeetCalendarEvent({
      accessToken: params.accessToken,
      calendarId: normalizeOptionalString(params.raw.calendarId),
      eventQuery: normalizeOptionalString(params.raw.event),
      ...window,
    });
    return { meeting: calendarEvent.meetingUri, calendarEvent };
  }
  return { meeting: resolveMeetingInput(params.config, params.raw.meeting) };
}

export async function resolveSpaceFromParams(
  config: GoogleMeetConfig,
  raw: Record<string, unknown>,
  runtime?: GoogleMeetOAuthRuntime,
) {
  const token = await resolveGoogleMeetTokenFromParams(config, raw, runtime);
  const { meeting, calendarEvent } = await resolveMeetingFromParams({
    config,
    raw,
    accessToken: token.accessToken,
  });
  const space = await fetchGoogleMeetSpace({
    accessToken: token.accessToken,
    meeting,
  });
  return { meeting, token, space, calendarEvent };
}

export async function resolveArtifactQueryFromParams(
  config: GoogleMeetConfig,
  raw: Record<string, unknown>,
  runtime?: GoogleMeetOAuthRuntime,
) {
  const meeting = normalizeOptionalString(raw.meeting) ?? config.defaults.meeting;
  const conferenceRecord = normalizeOptionalString(raw.conferenceRecord);
  const token = await resolveGoogleMeetTokenFromParams(config, raw, runtime);
  const resolvedMeeting: { meeting?: string; calendarEvent?: GoogleMeetCalendarLookupResult } =
    conferenceRecord
      ? { meeting }
      : wantsCalendarLookup(raw)
        ? await resolveMeetingFromParams({ config, raw, accessToken: token.accessToken })
        : { meeting };
  if (!resolvedMeeting.meeting && !conferenceRecord) {
    throw new Error("Meeting input, calendar lookup, or conferenceRecord required");
  }
  return {
    token,
    meeting: resolvedMeeting.meeting,
    calendarEvent: resolvedMeeting.calendarEvent,
    conferenceRecord,
    pageSize: readPositiveIntegerParam(raw, "pageSize"),
    includeTranscriptEntries: raw.includeTranscriptEntries !== false,
    includeDocumentBodies: raw.includeDocumentBodies === true,
    allConferenceRecords: raw.includeAllConferenceRecords === true,
    mergeDuplicateParticipants: raw.mergeDuplicateParticipants !== false,
    lateAfterMinutes: readPositiveIntegerParam(raw, "lateAfterMinutes"),
    earlyBeforeMinutes: readPositiveIntegerParam(raw, "earlyBeforeMinutes"),
  };
}

type ResolvedGoogleMeetArtifactQuery = Awaited<ReturnType<typeof resolveArtifactQueryFromParams>>;

export function fetchResolvedGoogleMeetArtifacts(query: ResolvedGoogleMeetArtifactQuery) {
  return fetchGoogleMeetArtifacts({
    ...query,
    accessToken: query.token.accessToken,
  });
}

export function fetchResolvedGoogleMeetAttendance(query: ResolvedGoogleMeetArtifactQuery) {
  return fetchGoogleMeetAttendance({
    ...query,
    accessToken: query.token.accessToken,
  });
}

export function buildGoogleMeetExportRequest(
  resolved: ResolvedGoogleMeetArtifactQuery,
  calendarId?: string,
) {
  return {
    ...(resolved.meeting ? { meeting: resolved.meeting } : {}),
    ...(resolved.conferenceRecord ? { conferenceRecord: resolved.conferenceRecord } : {}),
    ...(resolved.calendarEvent?.event.id
      ? { calendarEventId: resolved.calendarEvent.event.id }
      : {}),
    ...(resolved.calendarEvent?.event.summary
      ? { calendarEventSummary: resolved.calendarEvent.event.summary }
      : {}),
    ...(calendarId ? { calendarId } : {}),
    ...(resolved.pageSize !== undefined ? { pageSize: resolved.pageSize } : {}),
    includeTranscriptEntries: resolved.includeTranscriptEntries,
    includeDocumentBodies: resolved.includeDocumentBodies,
    allConferenceRecords: resolved.allConferenceRecords,
    mergeDuplicateParticipants: resolved.mergeDuplicateParticipants,
    ...(resolved.lateAfterMinutes !== undefined
      ? { lateAfterMinutes: resolved.lateAfterMinutes }
      : {}),
    ...(resolved.earlyBeforeMinutes !== undefined
      ? { earlyBeforeMinutes: resolved.earlyBeforeMinutes }
      : {}),
  };
}

export async function exportGoogleMeetBundleFromParams(
  config: GoogleMeetConfig,
  raw: Record<string, unknown>,
  runtime?: GoogleMeetOAuthRuntime,
  rootDir?: string,
) {
  const resolved = await resolveArtifactQueryFromParams(config, raw, runtime);
  const [artifacts, attendance] = await Promise.all([
    fetchResolvedGoogleMeetArtifacts(resolved),
    fetchResolvedGoogleMeetAttendance(resolved),
  ]);
  const { exportGoogleMeetBundle } = await loadGoogleMeetExportModule();
  return exportGoogleMeetBundle({
    artifacts,
    attendance,
    request: buildGoogleMeetExportRequest(resolved, normalizeOptionalString(raw.calendarId)),
    tokenSource: resolved.token.refreshed ? "refresh-token" : "cached-access-token",
    calendarEvent: resolved.calendarEvent,
    outputDir: readNonBlankString(raw.outputDir) ?? readNonBlankString(raw.output),
    rootDir,
    zip: raw.zip === true,
    dryRun: raw.dryRun === true,
  });
}

export { buildGoogleMeetCalendarDayWindow, listGoogleMeetCalendarEvents } from "./calendar.js";
export {
  endGoogleMeetActiveConference,
  fetchLatestGoogleMeetConferenceRecord,
} from "./meet-api.js";
export { buildGoogleMeetPreflightReport } from "./meet.js";
