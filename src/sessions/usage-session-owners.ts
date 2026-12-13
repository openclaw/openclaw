import { expectDefined } from "@openclaw/normalization-core";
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

export function buildUsageSessionOwners<Entry extends UsageOwnerEntry>(
  store: Record<string, Entry>,
  targetsBySessionKey: ReadonlyMap<string, { agentId: string }>,
) {
  type StoredUsageSession = { key: string; entry: Entry };
  const matchesByIdentity = new Map<string, Array<[string, Entry]>>();
  for (const [key, entry] of Object.entries(store)) {
    if (!entry?.sessionId) {
      continue;
    }
    const agentId = expectDefined(targetsBySessionKey.get(key), "stored session owner").agentId;
    const identity = usageSessionIdentity(agentId, entry.sessionId);
    const matches = matchesByIdentity.get(identity) ?? [];
    matches.push([key, entry]);
    matchesByIdentity.set(identity, matches);
  }

  const storeByIdentity = new Map<string, StoredUsageSession>();
  for (const [identity, matches] of matchesByIdentity) {
    const sessionId = expectDefined(matches[0], "stored session match")[1].sessionId;
    const preferredKey = resolvePreferredSessionKeyForSessionIdMatches(matches, sessionId);
    if (!preferredKey) {
      continue;
    }
    const preferredEntry = store[preferredKey];
    if (preferredEntry) {
      storeByIdentity.set(identity, { key: preferredKey, entry: preferredEntry });
    }
  }
  const familyMatches = new Map<string, { sessionId: string; matches: Array<[string, Entry]> }>();
  for (const { key, entry } of storeByIdentity.values()) {
    const agentId = expectDefined(targetsBySessionKey.get(key), "stored session owner").agentId;
    for (const sessionId of entry.usageFamilySessionIds ?? []) {
      const identity = usageSessionIdentity(agentId, sessionId);
      if (!storeByIdentity.has(identity)) {
        const candidates = familyMatches.get(identity) ?? { sessionId, matches: [] };
        candidates.matches.push([key, entry]);
        familyMatches.set(identity, candidates);
      }
    }
  }
  const familyOwners = new Map(storeByIdentity);
  for (const [identity, { sessionId, matches }] of familyMatches) {
    const key = resolvePreferredSessionKeyForSessionIdMatches(matches, sessionId);
    if (key) {
      familyOwners.set(identity, { key, entry: expectDefined(store[key], "family owner") });
    }
  }
  return { storeByIdentity, familyOwners };
}
