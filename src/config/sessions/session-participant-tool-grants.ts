import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { InternalSessionEntry, SessionParticipantToolGrant } from "./types.js";

function isGrant(value: unknown): value is SessionParticipantToolGrant {
  return (
    isRecord(value) &&
    typeof value.profileId === "string" &&
    value.profileId.length > 0 &&
    typeof value.tool === "string" &&
    value.tool.length > 0 &&
    typeof value.grantedBy === "string" &&
    value.grantedBy.length > 0 &&
    typeof value.grantedAt === "number" &&
    Number.isSafeInteger(value.grantedAt) &&
    value.grantedAt >= 0
  );
}

export function resolveSessionParticipantToolGrants(
  entry:
    | Pick<InternalSessionEntry, "sessionId" | "incognito" | "participantToolGrants">
    | undefined,
): SessionParticipantToolGrant[] {
  const stored = entry?.participantToolGrants;
  if (
    !entry ||
    entry.incognito === true ||
    !isRecord(stored) ||
    stored.sessionId !== entry.sessionId ||
    !Array.isArray(stored.grants)
  ) {
    return [];
  }
  return stored.grants.filter(isGrant);
}

export function clearSessionParticipantToolGrants<T extends InternalSessionEntry>(entry: T): T {
  return { ...entry, participantToolGrants: undefined };
}
