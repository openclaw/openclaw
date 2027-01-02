import type { UsersSelfProfile } from "../../../packages/gateway-protocol/src/index.js";
import type { PresenceEntry } from "../api/types.ts";

export type AuthenticatedUser = NonNullable<PresenceEntry["user"]> &
  Pick<UsersSelfProfile, "ownerChannelSenders">;
export type PresencePayload = { presence: readonly PresenceEntry[] };

export function sameSelfUser(
  left: AuthenticatedUser | null | undefined,
  right: AuthenticatedUser | null | undefined,
): boolean {
  return (
    left?.id === right?.id &&
    left?.identity?.id === right?.identity?.id &&
    left?.email === right?.email &&
    left?.name === right?.name &&
    left?.avatarUrl === right?.avatarUrl &&
    left?.ownerChannelSenders === right?.ownerChannelSenders
  );
}

export function readPresenceEntries(value: unknown): PresenceEntry[] | undefined {
  if (!value || typeof value !== "object") {
    return undefined;
  }
  const presence = (value as { presence?: unknown }).presence;
  return Array.isArray(presence) ? (presence as PresenceEntry[]) : undefined;
}

export function resolveSelfPresenceUser(
  entries: readonly PresenceEntry[],
  instanceId: string | undefined,
): AuthenticatedUser | null {
  if (!instanceId) {
    return null;
  }
  const entry = entries.find(
    (candidate) => candidate.instanceId === instanceId && candidate.reason !== "disconnect",
  );
  return entry?.user?.id ? entry.user : null;
}

export function resolveCurrentSelfUser({
  snapshotUser,
  presenceEntries,
  presenceInstanceId,
}: {
  snapshotUser?: AuthenticatedUser | null;
  presenceEntries?: readonly PresenceEntry[];
  presenceInstanceId?: string;
}): AuthenticatedUser | null {
  return snapshotUser !== undefined
    ? snapshotUser
    : resolveSelfPresenceUser(presenceEntries ?? [], presenceInstanceId);
}
