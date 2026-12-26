import { SHORT_SESSION_ID_RE } from "@openclaw/session-url-contract";
import type { RouteLocation } from "@openclaw/uirouter";
import { pathForSession } from "../../app-session-path-builder.ts";
import type { BoardFace } from "../../lib/board/settings.ts";
import {
  resolveSessionPreferredFace,
  SESSION_COMPOSER_FOCUS_PARAM,
} from "../../lib/sessions/route-navigation.ts";
import { resolveAgentIdFromSessionKey } from "../../lib/sessions/session-key.ts";
import { sessionRouteHints } from "./route-draft.ts";
import { sessionKeyUuid } from "./route-loader-short-cache.ts";
import type { SessionReferenceResolution } from "./route-loader-short-resolve.ts";
import { SessionRouteChoices } from "./session-route-choices-lazy.ts";
import type { ChatRouteData } from "./session-route-data.ts";

function uniqueShortIdPrefix(
  value: string,
  candidates: readonly string[],
  truncated: boolean,
): string | null {
  const uuid = value.toLowerCase().replaceAll("-", "");
  if (!SHORT_SESSION_ID_RE.test(uuid)) {
    return null;
  }
  if (truncated) {
    return uuid;
  }
  const normalizedCandidates = candidates.map((candidate) =>
    candidate.toLowerCase().replaceAll("-", ""),
  );
  for (let length = 8; length <= uuid.length; length += 1) {
    const prefix = uuid.slice(0, length);
    if (normalizedCandidates.filter((candidate) => candidate.startsWith(prefix)).length === 1) {
      return prefix;
    }
  }
  return uuid;
}

function draftSearchFromLocation(location: RouteLocation): string {
  const search = new URLSearchParams();
  const { draft, focusComposer } = sessionRouteHints(location);
  if (draft) {
    search.set("draft", draft);
  }
  if (focusComposer) {
    search.set(SESSION_COMPOSER_FOCUS_PARAM, "1");
  }
  return search.size > 0 ? "?" + search.toString() : "";
}

export async function ambiguousSessionRouteData(
  basePath: string,
  mainKey: string,
  face: BoardFace,
  resolution: Extract<SessionReferenceResolution, { kind: "ambiguous" }>,
  location: RouteLocation,
  preferenceDerived: boolean,
  shortId: string,
): Promise<Extract<ChatRouteData, { kind: "ambiguous" }>> {
  await SessionRouteChoices.preload().catch(() => undefined);
  const resolvedRows = resolution.sessions.flatMap((row) => {
    const uuid = sessionKeyUuid(row.key);
    return uuid ? [{ row, uuid }] : [];
  });
  const uuids = resolvedRows.map(({ uuid }) => uuid);
  const draftSearch = draftSearchFromLocation(location);
  const candidates = resolvedRows.flatMap(({ row, uuid }) => {
    const prefix = uniqueShortIdPrefix(uuid, uuids, resolution.truncated);
    if (!prefix) {
      return [];
    }
    const agentId = resolveAgentIdFromSessionKey(row.key);
    const candidateFace = preferenceDerived ? resolveSessionPreferredFace(row) : face;
    const href = pathForSession(candidateFace, agentId, row.key, basePath, {
      displayName: row.displayName,
      mainKey,
      shortIdLength: prefix.length,
    });
    return href
      ? [
          {
            agentId,
            displayName: row.displayName?.trim() || row.key,
            href: `${href}${draftSearch}`,
            idPrefix: prefix,
          },
        ]
      : [];
  });
  return { kind: "ambiguous", shortId, candidates, truncated: resolution.truncated, face };
}
