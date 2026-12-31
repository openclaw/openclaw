import type {
  UsersSelfProfile,
  UsersSelfResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { userProfileDisplayName } from "../../../src/shared/user-profile-display-name.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { userProfileAvatarUrl } from "../pages/profile/profile-avatar-url.ts";
import type { ApplicationGatewayConnection, ApplicationGatewaySnapshot } from "./gateway.ts";
import { hasOperatorReadAccess, hasOperatorSelfReadAccess } from "./operator-access.ts";
import {
  readPresenceEntries,
  resolveSelfPresenceUser,
  sameSelfUser,
  type AuthenticatedUser,
} from "./user-profile.ts";

export function createGatewaySelfProfile(options: {
  getSnapshot: () => ApplicationGatewaySnapshot;
  getConnection: () => ApplicationGatewayConnection;
  publish: (selfUser: AuthenticatedUser | null) => void;
  resourceBasePath?: string;
}) {
  let selfProfileRequest: Promise<UsersSelfProfile | null> | null = null;
  let cachedSelfProfile: {
    client: NonNullable<ApplicationGatewaySnapshot["client"]>;
    hello: NonNullable<ApplicationGatewaySnapshot["hello"]>;
    selfUserId: string | null;
    profile: UsersSelfProfile;
  } | null = null;
  let fallbackAvatarUrl: string | undefined;
  const readCachedSelfProfile = (): UsersSelfProfile | null => {
    const snapshot = options.getSnapshot();
    if (
      !cachedSelfProfile ||
      snapshot.phase !== "connected" ||
      !snapshot.client ||
      !snapshot.hello ||
      !hasOperatorSelfReadAccess(snapshot.hello.auth ?? null)
    ) {
      return null;
    }
    if (
      cachedSelfProfile.client !== snapshot.client ||
      cachedSelfProfile.hello !== snapshot.hello
    ) {
      return null;
    }
    const currentSelfId = snapshot.selfUser?.id ?? null;
    if (
      currentSelfId !== null &&
      currentSelfId !== cachedSelfProfile.selfUserId &&
      currentSelfId !== cachedSelfProfile.profile.id
    ) {
      return null;
    }
    return cachedSelfProfile.profile;
  };
  const loadSelfProfile = (): Promise<UsersSelfProfile | null> => {
    const requestClient = options.getSnapshot().client;
    const hello = options.getSnapshot().hello;
    if (!requestClient || !hello || options.getSnapshot().phase !== "connected") {
      return Promise.resolve(null);
    }
    if (!hasOperatorSelfReadAccess(hello.auth ?? null)) {
      if (!options.getSnapshot().selfUser) {
        options.publish(null);
      }
      return Promise.resolve(null);
    }
    const cached = readCachedSelfProfile();
    if (cached) {
      return Promise.resolve(cached);
    }
    if (selfProfileRequest) {
      return selfProfileRequest;
    }
    const selfAtStart = options.getSnapshot().selfUser;
    const isCurrent = (): boolean =>
      options.getSnapshot().client === requestClient &&
      options.getSnapshot().hello === hello &&
      options.getSnapshot().phase === "connected" &&
      selfProfileRequest === request;
    const request: Promise<UsersSelfProfile | null> = requestClient
      .request<UsersSelfResult>("users.self", {})
      .then(({ profile }) => {
        if (!isCurrent()) {
          return null;
        }
        const currentSelf = options.getSnapshot().selfUser;
        const currentProfile = currentSelf?.id === profile.id ? currentSelf : null;
        const newerDisplay = currentProfile && currentSelf !== selfAtStart ? currentProfile : null;
        const presence = resolveSelfPresenceUser(
          readPresenceEntries(hello.snapshot) ?? [],
          requestClient.instanceId,
        );
        const previousAvatar =
          currentProfile?.avatarUrl ??
          (presence?.id === profile.id ? presence.avatarUrl : undefined);
        const fallback =
          userProfileAvatarUrl(
            options.getConnection().gatewayUrl,
            profile.id,
            profile.updatedAt,
            options.resourceBasePath,
          ) ?? undefined;
        const avatarUrl =
          previousAvatar && previousAvatar !== fallbackAvatarUrl ? previousAvatar : fallback;
        fallbackAvatarUrl = fallback;
        const selfUser = {
          id: profile.id,
          identity: { type: "profile" as const, id: profile.id },
          name: newerDisplay
            ? newerDisplay.name
            : userProfileDisplayName(
                profile.id,
                profile.displayName,
                profile.githubIdentity?.login,
              ),
          email: profile.emails[0],
          ownerChannelSenders: profile.ownerChannelSenders,
          avatarUrl,
        };
        if (!sameSelfUser(options.getSnapshot().selfUser, selfUser)) {
          options.publish(selfUser);
        }
        if (!isCurrent()) {
          return null;
        }
        cachedSelfProfile = newerDisplay
          ? null
          : {
              client: requestClient,
              hello,
              selfUserId: selfUser.id,
              profile,
            };
        return profile;
      })
      .catch((error: unknown) => {
        if (!isCurrent()) {
          return null;
        }
        cachedSelfProfile = null;
        if (error instanceof GatewayRequestError && error.code === "FORBIDDEN") {
          options.publish(null);
          return null;
        }
        throw error;
      })
      .finally(() => {
        if (selfProfileRequest === request) {
          selfProfileRequest = null;
        }
      });
    selfProfileRequest = request;
    return request;
  };
  return {
    load: loadSelfProfile,
    read: readCachedSelfProfile,
    applyPresence: (payload: unknown) => {
      const snapshot = options.getSnapshot();
      const current = snapshot.selfUser;
      if (snapshot.phase !== "connected") {
        return;
      }
      const presence = resolveSelfPresenceUser(
        readPresenceEntries(payload) ?? [],
        snapshot.client?.instanceId,
      );
      if (!presence) {
        return;
      }
      if (
        hasOperatorReadAccess(snapshot.hello?.auth ?? null) &&
        (presence.id !== current?.id ||
          (presence.identity && presence.identity.id !== current.identity?.id))
      ) {
        selfProfileRequest = null;
        cachedSelfProfile = null;
        fallbackAvatarUrl = undefined;
        options.publish(presence);
      } else if (presence.id === current?.id) {
        const updated = {
          ...current,
          name: presence.name,
          avatarUrl: presence.avatarUrl ?? current.avatarUrl,
        };
        if (!sameSelfUser(current, updated)) {
          cachedSelfProfile = null;
          options.publish(updated);
        }
      }
    },
    invalidate: () => {
      selfProfileRequest = null;
      cachedSelfProfile = null;
      if (options.getSnapshot().phase !== "connected") {
        fallbackAvatarUrl = undefined;
      }
    },
  };
}
