import { NO_AUTHENTICATED_USER_ERROR_CODE } from "@openclaw/gateway-protocol/gateway-error-details";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type {
  UsersSelfProfile,
  UsersSelfResult,
} from "../../../packages/gateway-protocol/src/index.js";
import { userProfileDisplayName } from "../../../src/shared/user-profile-display-name.js";
import { GatewayRequestError } from "../api/gateway-connect-errors.ts";
import { createGatewayRetryOwner } from "../lib/gateway-retry.ts";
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
  createRetryOwner?: typeof createGatewayRetryOwner;
}) {
  let selfProfileRequest: Promise<UsersSelfProfile | null> | null = null;
  let cachedSelfProfile: {
    client: NonNullable<ApplicationGatewaySnapshot["client"]>;
    hello: NonNullable<ApplicationGatewaySnapshot["hello"]>;
    selfUserId: string | null;
    profile: UsersSelfProfile;
  } | null = null;
  let fallbackAvatarUrl: string | undefined;
  let retry: ReturnType<typeof createGatewayRetryOwner> | null = null;
  let failed: object | null = null;
  let noAuthenticatedUser: object | null = null;
  const cancelRetry = (failure: object | null = null) => {
    retry?.cancel();
    retry = null;
    failed = failure;
    noAuthenticatedUser = null;
  };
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
          noAuthenticatedUser =
            asOptionalRecord(error.details)?.code === NO_AUTHENTICATED_USER_ERROR_CODE
              ? (retry ?? selfProfileRequest)
              : null;
          options.publish(null);
          noAuthenticatedUser = null;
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
  const refresh = (onError: (error: unknown) => void) => {
    const owner = (retry ??= (options.createRetryOwner ?? createGatewayRetryOwner)());
    void loadSelfProfile().then(
      () => {
        if (retry === owner) {
          cancelRetry();
        }
      },
      (error: unknown) => {
        if (retry !== owner) {
          return;
        }
        if (
          options.getSnapshot().selfUser === undefined &&
          error instanceof GatewayRequestError &&
          error.code === "UNAVAILABLE" &&
          error.retryable
        ) {
          owner.schedule(() => {
            if (options.getSnapshot().selfUser === undefined) {
              refresh(onError);
            } else {
              cancelRetry();
            }
          }, error.retryAfterMs);
        } else {
          cancelRetry(options.getSnapshot().selfUser === undefined ? owner : null);
          onError(error);
        }
      },
    );
  };
  return {
    load: loadSelfProfile,
    refresh,
    resolution: () => {
      const owner =
        retry ??
        (options.getSnapshot().selfUser === undefined ? failed : null) ??
        selfProfileRequest;
      return owner
        ? { owner, failed: owner === failed, noAuthenticatedUser: owner === noAuthenticatedUser }
        : null;
    },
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
        cancelRetry();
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
      cancelRetry();
      selfProfileRequest = null;
      cachedSelfProfile = null;
      if (options.getSnapshot().phase !== "connected") {
        fallbackAvatarUrl = undefined;
      }
    },
  };
}
