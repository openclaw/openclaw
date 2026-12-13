import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isDeviceTokenIssuerCurrent } from "../infra/device-pairing-token-policy.js";
import { withCurrentDevicePairingSnapshot } from "../infra/device-pairing-worker.js";
import { hasEffectivePairedDeviceRole, type PairedDevice } from "../infra/device-pairing.js";
import {
  WEB_PUSH_USER_PREFERENCES_KEY,
  resolveEffectiveWebPushPreferences,
} from "../infra/push-web-preferences.js";
import type { WebPushEventBindings } from "../infra/push-web-store.js";
import { withBoundWebPushSubscriptions, type BoundWebPushSubscription } from "../infra/push-web.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import { getUserPreferenceValues } from "../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../state/user-profile-list.js";
import {
  withNotificationSessionFacts,
  type NotificationAuthoritySnapshot,
} from "./notification-authority.js";
import { prepareDeviceTokenBindingLookup } from "./openclaw-id/device-token-binding.js";
import {
  openclawIdSubjectRolePolicy,
  prepareOpenClawIdTunnelPrincipalLookup,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import {
  isNamedOperatorRoleEnforcementEnabled,
  isOperatorRoleEnforcedFor,
  operatorRoleSubject,
} from "./operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "./operator-role-policy.js";
import type { GatewayClient } from "./server-methods/types.js";

const OPERATOR_ROLE = "operator";

export type CurrentWebPushTarget = {
  subscription: BoundWebPushSubscription;
  scopes: string[];
  userProfileId: string | null;
  profile: GatewayClient["preparedSessionProfile"];
  principal: OpenClawIdTunnelPrincipal | undefined;
  localOwner?: true;
  preferences: ReturnType<typeof resolveEffectiveWebPushPreferences>;
};

export type WebPushAuthority = NotificationAuthoritySnapshot & {
  sharedGatewaySessionGeneration?: string;
  subscriptions: readonly BoundWebPushSubscription[];
  pairedDevices: readonly PairedDevice[];
  profile: Awaited<ReturnType<typeof prepareUserProfileCatalog>> | undefined;
  preferences: Map<string, unknown>;
  devicePeer: Awaited<ReturnType<typeof prepareDeviceTokenBindingLookup>>;
  principal: Awaited<ReturnType<typeof prepareOpenClawIdTunnelPrincipalLookup>>;
};

/** Resolve current recipients from the pairing owner's prepared authority facts. */
export function listCurrentWebPushTargets(
  params: WebPushAuthority & {
    requiredScopes: readonly string[];
    visibilityScopes?: readonly string[];
  },
): CurrentWebPushTarget[] {
  const pairedByDeviceId = new Map(params.pairedDevices.map((device) => [device.deviceId, device]));
  return params.subscriptions.flatMap((subscription) => {
    const device = pairedByDeviceId.get(subscription.deviceId);
    const { cfg, requiredScopes, visibilityScopes: requestedVisibilityScopes } = params;
    const profile = subscription.userProfileId
      ? params.profile?.readCurrentIdentity(subscription.userProfileId)
      : undefined;
    const preferences = params.preferences;
    if (!device || !hasEffectivePairedDeviceRole(device, OPERATOR_ROLE)) {
      return [];
    }
    const peerKey = params.devicePeer(subscription.deviceId, OPERATOR_ROLE);
    const principal = peerKey ? params.principal(peerKey) : undefined;
    if (peerKey && !principal) {
      // An ID-managed browser never falls back to its linked local profile's grants.
      return [];
    }
    const operatorToken = device.tokens?.[OPERATOR_ROLE];
    const approvedScopes = device.approvedScopes ?? device.scopes;
    if (
      !operatorToken ||
      operatorToken.revokedAtMs ||
      !approvedScopes ||
      !roleScopesAllow({
        role: OPERATOR_ROLE,
        requestedScopes: operatorToken.scopes,
        allowedScopes: approvedScopes,
      })
    ) {
      return [];
    }

    const storedProfileId = subscription.userProfileId;
    const userProfileId = profile?.profileId ?? null;
    if (
      (storedProfileId && !userProfileId) ||
      (isNamedOperatorRoleEnforcementEnabled(cfg) && !userProfileId)
    ) {
      return [];
    }
    const rolePolicy = openclawIdSubjectRolePolicy(principal, () =>
      userProfileId && profile ? notificationRecipientRolePolicy(cfg, profile) : undefined,
    );
    const roleEnforced = isOperatorRoleEnforcedFor(cfg, operatorRoleSubject(profile));
    const isLocalOwner =
      roleEnforced &&
      !peerKey &&
      userProfileId === GATEWAY_OWNER_PROFILE_ID &&
      operatorToken.issuer?.kind === "shared-gateway-auth" &&
      isDeviceTokenIssuerCurrent(operatorToken, params.sharedGatewaySessionGeneration) &&
      !operatorToken.person;
    if (roleEnforced && !rolePolicy && principal?.kind !== "owner" && !isLocalOwner) {
      return [];
    }
    const scopesAllowed = (requestedScopes: readonly string[]) =>
      roleScopesAllow({
        role: OPERATOR_ROLE,
        requestedScopes,
        allowedScopes: operatorToken.scopes,
      }) &&
      (!rolePolicy ||
        roleScopesAllow({
          role: OPERATOR_ROLE,
          requestedScopes,
          allowedScopes: rolePolicy.scopes,
        }));
    if (!scopesAllowed(requiredScopes)) {
      return [];
    }
    // Only targeted callers request extra visibility. Both current authorities must
    // grant it; generic pushes retain their deliberately narrow required scopes.
    const visibilityScopes =
      rolePolicy || principal?.kind === "owner"
        ? (requestedVisibilityScopes ?? []).filter((scope) => scopesAllowed([scope]))
        : [];
    return [
      {
        subscription,
        scopes: [...new Set([...requiredScopes, ...visibilityScopes])],
        userProfileId,
        profile,
        principal,
        ...(isLocalOwner ? { localOwner: true as const } : {}),
        preferences: resolveEffectiveWebPushPreferences({
          user: userProfileId ? preferences.get(userProfileId) : undefined,
          device: subscription.devicePreferences,
        }),
      },
    ];
  });
}

/** Keep both binding and pairing authority until the synchronous provider start. */
export async function withCurrentWebPushAuthority<T>(
  params: {
    stateDir?: string;
    getRuntimeConfig: () => OpenClawConfig;
    readSharedGatewaySessionGeneration?: () => string | undefined;
    sessionKeys?: readonly string[];
    agentId?: string;
    preparePublication?: () => Promise<void>;
    eventBindings?: WebPushEventBindings;
    limitPreparation?: <Result>(prepare: () => Promise<Result>) => Promise<Result>;
  },
  prepare: (
    authority: WebPushAuthority & { preferencesCurrent: () => boolean },
  ) => { start: () => T | Promise<T> } | undefined,
): Promise<T | undefined> {
  const { eventBindings, limitPreparation = (operation) => operation() } = params;
  const [devicePeer, principal] = await limitPreparation(() =>
    Promise.all([prepareDeviceTokenBindingLookup(), prepareOpenClawIdTunnelPrincipalLookup()]),
  );
  const delivery = await withNotificationSessionFacts(params, async (sessions) => {
    const preparePublication = sessions.publication(params.preparePublication);
    const run = async (
      subscriptions: readonly BoundWebPushSubscription[],
      assertCurrent?: () => void,
    ) => {
      const options = params.stateDir
        ? { env: { ...process.env, OPENCLAW_STATE_DIR: params.stateDir } }
        : {};
      const profile = subscriptions.some((subscription) => subscription.userProfileId)
        ? await prepareUserProfileCatalog(options)
        : undefined;
      try {
        // Pairing preparation can yield after a profile merge or preference mutation.
        for (;;) {
          const profileIds = new Set(
            subscriptions.flatMap((subscription) => {
              const id =
                subscription.userProfileId &&
                profile?.readCurrentIdentity(subscription.userProfileId)?.profileId;
              return id ? [id] : [];
            }),
          );
          const preferences = await getUserPreferenceValues(
            [...profileIds],
            WEB_PUSH_USER_PREFERENCES_KEY,
            options,
          );
          let changed = false;
          let currentSubscriptions = subscriptions;
          const begun = await withCurrentDevicePairingSnapshot(
            params.stateDir,
            (pairedDevices) => {
              assertCurrent?.();
              changed =
                !preferences.isCurrent() ||
                currentSubscriptions.some((subscription) => {
                  const id =
                    subscription.userProfileId &&
                    profile?.readCurrentIdentity(subscription.userProfileId)?.profileId;
                  return id && !profileIds.has(id);
                });
              if (changed) {
                return undefined;
              }
              const cfg = params.getRuntimeConfig();
              const action = prepare({
                cfg,
                sharedGatewaySessionGeneration: params.readSharedGatewaySessionGeneration?.(),
                devicePeer,
                principal,
                subscriptions: currentSubscriptions,
                pairedDevices,
                profile,
                preferences: preferences.values,
                preferencesCurrent: preferences.isCurrent,
                sessions: sessions.read(cfg),
              });
              return {
                start: () => {
                  assertCurrent?.();
                  // Boxing releases storage and profile leases without retaining provider I/O.
                  return { value: action?.start() };
                },
              };
            },
            eventBindings ? undefined : preparePublication,
            eventBindings
              ? (start) =>
                  eventBindings.withCurrent(preparePublication, (current) => {
                    currentSubscriptions = current;
                    return start();
                  })
              : undefined,
          );
          if (!changed) {
            return begun ? { start: () => begun } : undefined;
          }
        }
      } finally {
        profile?.release();
      }
    };
    if (!eventBindings) {
      return withBoundWebPushSubscriptions(params.stateDir, run);
    }
    await sessions.publication()?.();
    const action = await limitPreparation(() => run(eventBindings.subscriptions));
    return action?.start();
  });
  // Session facts are released; provider completion is awaited by the caller.
  return delivery?.value;
}

type NotificationRecipientProfile = NonNullable<GatewayClient["preparedSessionProfile"]> & {
  role?: string | null;
  githubLogin?: string | null;
};

/** A notification recipient's current named role; delivery is the work start that reads it. */
function notificationRecipientRolePolicy(
  cfg: OpenClawConfig,
  profile: NotificationRecipientProfile,
) {
  return resolveOperatorRolePolicyForAssignment(
    profile.profileId,
    profile.role ?? null,
    cfg,
    profile.githubLogin ?? null,
    operatorRoleSubject(profile),
  );
}

/**
 * A person reached without a paired device (a linked chat account) as a Gateway client, or
 * undefined when their current named role does not grant `requiredScopes`. Without a role,
 * only intents that require no scope pass. Visibility scopes are added when the role grants them.
 */
export function notificationPersonClient(params: {
  cfg: OpenClawConfig;
  profile: NotificationRecipientProfile;
  requiredScopes: readonly string[];
  visibilityScopes?: readonly string[];
}): GatewayClient | undefined {
  const { profile } = params;
  const rolePolicy = notificationRecipientRolePolicy(params.cfg, profile);
  const allowed = (requestedScopes: readonly string[]) =>
    requestedScopes.length === 0 ||
    (rolePolicy !== undefined &&
      roleScopesAllow({ role: OPERATOR_ROLE, requestedScopes, allowedScopes: rolePolicy.scopes }));
  if (!allowed(params.requiredScopes)) {
    return undefined;
  }
  const scopes = [
    ...new Set([
      ...params.requiredScopes,
      ...(params.visibilityScopes ?? []).filter((scope) => allowed([scope])),
    ]),
  ];
  return {
    preparedSessionProfile: profile,
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: {
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        version: "channel-notification",
        platform: "server",
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
      },
      role: OPERATOR_ROLE,
      scopes,
    },
    authenticatedUserProfile: {
      profileId: profile.profileId,
      displayName: null,
      hasAvatar: false,
      updatedAt: 0,
    },
  };
}

export function webPushTargetClient(target: CurrentWebPushTarget): GatewayClient {
  const internal = target.principal
    ? { openclawIdPrincipal: target.principal }
    : target.localOwner
      ? { operatorRoleActor: { kind: "system" as const } }
      : undefined;
  return {
    preparedSessionProfile: target.profile,
    ...(internal ? { internal } : {}),
    connect: {
      minProtocol: 1,
      maxProtocol: 1,
      client: {
        id: GATEWAY_CLIENT_IDS.CONTROL_UI,
        version: "web-push",
        platform: "web",
        mode: GATEWAY_CLIENT_MODES.WEBCHAT,
      },
      device: {
        id: target.subscription.deviceId,
        publicKey: "web-push",
        signature: "web-push",
        signedAt: 0,
        nonce: "web-push",
      },
      role: OPERATOR_ROLE,
      scopes: target.scopes,
    },
    ...(target.userProfileId
      ? {
          authenticatedUserProfile: {
            profileId: target.userProfileId,
            displayName: null,
            hasAvatar: false,
            updatedAt: 0,
          },
        }
      : {}),
  };
}
