import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  resolveSessionCreatorActor,
  sessionCreatorProfileId,
} from "../config/sessions/session-entry-provenance.js";
import type { SessionEntry } from "../config/sessions/types.js";
import { UNKNOWN_USAGE_CREATOR_KEY } from "../shared/usage-aggregates.js";
import { sessionDeliveryChannel, sessionDeliveryOrigin } from "../utils/delivery-context.read.js";
import { resolvePreferredSessionKeyForSessionIdMatches } from "./session-id-resolution.js";

export function usageSessionIdentity(agentId: string, sessionId: string): string {
  return `${agentId}\0${sessionId}`;
}

export function usageCreatorKey(
  entry: Partial<Pick<SessionEntry, "createdActor" | "delivery">> | undefined,
  agentId: string,
  profileIdOf: (id: string) => string = (id) => id,
): string {
  const actor = resolveSessionCreatorActor(entry?.createdActor);
  const id = normalizeOptionalString(actor?.id);
  if (!actor || (!id && actor.type !== "system")) {
    return UNKNOWN_USAGE_CREATOR_KEY;
  }
  if (!id) {
    return JSON.stringify(["system", null]);
  }
  if (actor.type === "human") {
    if (sessionCreatorProfileId(actor)) {
      return JSON.stringify(["profile", profileIdOf(id)]);
    }
    const channel = sessionDeliveryChannel(entry);
    return channel
      ? JSON.stringify([
          "human",
          actor.source,
          agentId,
          channel,
          sessionDeliveryOrigin(entry)?.accountId ?? null,
          id,
        ])
      : UNKNOWN_USAGE_CREATOR_KEY;
  }
  return JSON.stringify([actor.type === "agent" ? "agent" : "system", id]);
}

type UsageOwnerEntry = Pick<SessionEntry, "sessionId" | "updatedAt" | "usageFamilySessionIds">;

export function buildUsageSessionOwners<
  Row extends { key: string; agentId: string; entry: UsageOwnerEntry },
>(rows: ReadonlyMap<string, Row>, familySessionIds?: ReadonlySet<string>) {
  type Matches = { sessionId: string; rows: Array<[string, UsageOwnerEntry]> };
  const addMatch = (groups: Map<string, Matches>, row: Row, sessionId: string) => {
    const identity = usageSessionIdentity(row.agentId, sessionId);
    const match: [string, UsageOwnerEntry] = [row.key, row.entry];
    const group = groups.get(identity);
    if (group) {
      group.rows.push(match);
    } else {
      groups.set(identity, { sessionId, rows: [match] });
    }
  };
  const resolveOwner = ({ sessionId, rows: matches }: Matches) => {
    const key =
      matches.length === 1
        ? matches[0]?.[0]
        : resolvePreferredSessionKeyForSessionIdMatches(matches, sessionId);
    return key ? rows.get(key) : undefined;
  };
  const matchesByIdentity = new Map<string, Matches>();
  for (const row of rows.values()) {
    if (!row.entry.sessionId) {
      continue;
    }
    addMatch(matchesByIdentity, row, row.entry.sessionId);
  }
  const storeByIdentity = new Map<string, Row>();
  for (const [identity, matches] of matchesByIdentity) {
    const owner = resolveOwner(matches);
    if (owner) {
      storeByIdentity.set(identity, owner);
    }
  }
  if (!familySessionIds) {
    return { storeByIdentity, familyOwners: storeByIdentity };
  }
  const familyMatches = new Map<string, Matches>();
  for (const row of storeByIdentity.values()) {
    for (const sessionId of row.entry.usageFamilySessionIds ?? []) {
      if (
        familySessionIds.has(sessionId) &&
        !storeByIdentity.has(usageSessionIdentity(row.agentId, sessionId))
      ) {
        addMatch(familyMatches, row, sessionId);
      }
    }
  }
  const familyOwners = new Map(
    [...storeByIdentity].filter(([, row]) => familySessionIds.has(row.entry.sessionId)),
  );
  for (const [identity, matches] of familyMatches) {
    const owner = resolveOwner(matches);
    if (owner) {
      familyOwners.set(identity, owner);
    }
  }
  return { storeByIdentity, familyOwners };
}
