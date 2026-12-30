import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  validatePushTestParams,
  validateWebPushSubscribeParams,
  validateWebPushPreferencesGetParams,
  validateWebPushPreferencesSetParams,
  validateWebPushTestParams,
  validateWebPushUnsubscribeParams,
  validateWebPushVapidPublicKeyParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  clearApnsRegistrationIfCurrent,
  loadApnsRegistration,
  normalizeApnsEnvironment,
  sendApnsAlert,
  shouldClearStoredApnsRegistration,
} from "../../infra/push-apns.js";
import {
  WEB_PUSH_USER_PREFERENCES_KEY,
  normalizeWebPushNotificationPreferences,
  resolveEffectiveWebPushPreferences,
} from "../../infra/push-web-preferences.js";
import type {
  WebPushMutationGuard,
  WebPushMutationProfileFacts,
} from "../../infra/push-web-store.records.js";
import {
  WebPushSubscriptionBindingError,
  clearBoundWebPushSubscription,
  withBoundWebPushSubscriptionByEndpoint,
  registerWebPushSubscription,
  resolveVapidKeys,
  setWebPushSubscriptionPreferences,
  type BoundWebPushSubscription,
} from "../../infra/push-web.js";
import { prepareUserProfileSelectionAuthority } from "../../state/user-channel-identity-operations.js";
import {
  getCanonicalUserPreferences,
  setCanonicalUserPreferences,
} from "../../state/user-preferences.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { prepareDeviceTokenBindingLookup } from "../openclaw-id/device-token-binding.js";
import { openClawIdGrantPrincipalSchema } from "../openclaw-id/tunnel-principal-schema.js";
import { isOpenClawIdTunnelPrincipalCurrent } from "../openclaw-id/tunnel-principal.js";
import { isNamedOperatorRoleEnforcementEnabled } from "../operator-role-enforcement.js";
import { sendWebPushTest } from "../web-push-authority.js";
import { resolveNodePushTransport } from "./node-push-transport.js";
import { respondError, respondUnavailableOnThrow } from "./response.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayRequestHandlers, GatewayRequestHandlerOptions } from "./types.js";
import { defineValidatedGatewayHandler } from "./validation.js";

type PushRequestOptions = Omit<GatewayRequestHandlerOptions, "context"> & {
  context: Pick<
    GatewayRequestHandlerOptions["context"],
    "getRuntimeConfig" | "getClientConnIds" | "broadcastToConnIds"
  >;
};

function respondWebPushForbidden(respond: PushRequestOptions["respond"], message: string) {
  respondError(respond, ErrorCodes.FORBIDDEN, message);
}

function hasValidWebPushQuietHoursTimeZone(preferences: {
  quietHours?: { timeZone: string };
}): boolean {
  const timeZone = preferences.quietHours?.timeZone;
  if (!timeZone) {
    return true;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(0);
    return true;
  } catch {
    return false;
  }
}

function createWebPushRequestGuard(options: PushRequestOptions) {
  const { client } = options;
  const authority = readGatewayRequestMutationAuthority(options);
  const profileReference = client?.authenticatedUserProfile?.profileId;
  const assertCurrent = (expectedProfile: string | undefined) => {
    if (authority.family === "worker") {
      authority.assertWorkerCurrent();
    } else {
      authority.assertCurrent();
    }
    if (client?.authenticatedUserProfile?.profileId !== expectedProfile) {
      throw new Error("Web Push requester profile changed");
    }
  };
  return {
    authority,
    assertCurrent: () => assertCurrent(profileReference),
    prepareMutation: (): WebPushMutationGuard => {
      const currentReference = client?.authenticatedUserProfile?.profileId;
      return {
        family: "worker",
        profiles: { original: profileReference ?? null, current: currentReference ?? null },
        assertCurrent: () => assertCurrent(currentReference),
        assertProfiles: (facts: WebPushMutationProfileFacts) => {
          authority.expectedProfileBinding?.assertMatchesResolvedProfile(
            facts.profileId ?? undefined,
          );
          if (!facts.bindingCurrent) {
            throw new Error("Web Push requester profile changed");
          }
        },
      };
    },
  };
}

type AuthorizedWebPushSubscription = {
  subscription: BoundWebPushSubscription;
  assertCurrent: () => string | undefined;
  deferMutation: <Result>(
    write: (
      target: Parameters<typeof clearBoundWebPushSubscription>[0],
    ) => Promise<Result | false | null | undefined>,
    response: (result: Result) => unknown,
  ) => { start: () => Promise<void> };
};

function withAuthorizedWebPushSubscription<T>(
  endpoint: string,
  options: PushRequestOptions,
  prepare: (
    authorized: AuthorizedWebPushSubscription,
  ) => { start: () => T } | undefined | Promise<{ start: () => T } | undefined>,
) {
  const { client, respond } = options;
  const requester = createWebPushRequestGuard(options);
  const deviceId = normalizeOptionalString(client?.connect.device?.id);
  const profileReference = client?.authenticatedUserProfile?.profileId;
  const assertRequesterCurrent = requester.assertCurrent;
  return withBoundWebPushSubscriptionByEndpoint({ endpoint }, async (subscription) => {
    if (!deviceId || !subscription || subscription.deviceId !== deviceId) {
      respondWebPushForbidden(respond, "subscription is not bound to this device");
      return undefined;
    }
    assertRequesterCurrent();
    const profile = profileReference
      ? await prepareUserProfileSelectionAuthority(profileReference)
      : undefined;
    assertRequesterCurrent();
    const owner =
      subscription.userProfileId === profileReference
        ? profile
        : subscription.userProfileId
          ? await prepareUserProfileSelectionAuthority(subscription.userProfileId)
          : undefined;
    assertRequesterCurrent();
    const currentProfileId = profile?.profileId;
    const subscriptionProfileId = owner?.profileId;
    if (
      (subscription.userProfileId && !subscriptionProfileId) ||
      (client?.authenticatedUserProfile?.profileId && !currentProfileId) ||
      (subscriptionProfileId ?? null) !== (currentProfileId ?? null)
    ) {
      respondWebPushForbidden(respond, "subscription is not bound to this user");
      return undefined;
    }
    const assertCurrent = () => {
      assertRequesterCurrent();
      if ((profile && !profile.isCurrent()) || (owner && !owner.isCurrent())) {
        throw new Error("Web Push subscription owner changed");
      }
      requester.authority.expectedProfileBinding?.assertMatchesResolvedProfile(currentProfileId);
      return currentProfileId;
    };
    assertCurrent();
    return prepare({
      subscription,
      assertCurrent,
      deferMutation: (write, response) => ({
        start: () => {
          const guard = requester.prepareMutation();
          return write({
            endpoint,
            expectedDeviceId: subscription.deviceId,
            expectedUserProfileId: subscription.userProfileId,
            guard,
          }).then((result) => {
            if (result === false || result === null || result === undefined) {
              respondWebPushForbidden(respond, "subscription binding changed");
              return;
            }
            respond(true, response(result), undefined);
          });
        },
      }),
    });
  });
}

export const pushHandlers = {
  "push.test": defineValidatedGatewayHandler(
    "push.test",
    validatePushTestParams,
    async ({ params, respond, context }) => {
      const nodeId = normalizeOptionalString(params.nodeId) ?? "";
      if (!nodeId) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, "nodeId required");
        return;
      }

      const title = normalizeOptionalString(params.title) ?? "OpenClaw";
      const body = normalizeOptionalString(params.body) ?? `Push test for node ${nodeId}`;

      await respondUnavailableOnThrow(respond, async () => {
        const registration = await loadApnsRegistration(nodeId);
        if (!registration) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            `node ${nodeId} has no APNs registration (connect iOS node first)`,
          );
          return;
        }

        const overrideEnvironment = normalizeApnsEnvironment(params.environment);
        const transport = await resolveNodePushTransport(
          registration.transport === "direct"
            ? { ...registration, environment: overrideEnvironment ?? registration.environment }
            : registration,
          registration.transport === "relay" ? context.getRuntimeConfig() : undefined,
        );
        if (!transport.ok) {
          respondError(respond, ErrorCodes.INVALID_REQUEST, transport.error);
          return;
        }
        const result = await sendApnsAlert({ ...transport.transport, nodeId, title, body });
        if (
          shouldClearStoredApnsRegistration({
            registration,
            result,
            overrideEnvironment,
          })
        ) {
          await clearApnsRegistrationIfCurrent({
            nodeId,
            registration,
          });
        }
        respond(true, result, undefined);
      });
    },
  ),

  "push.web.vapidPublicKey": defineValidatedGatewayHandler(
    "push.web.vapidPublicKey",
    validateWebPushVapidPublicKeyParams,
    async ({ respond }) => {
      await respondUnavailableOnThrow(respond, async () => {
        const vapid = await resolveVapidKeys();
        respond(true, { vapidPublicKey: vapid.publicKey }, undefined);
      });
    },
  ),

  "push.web.subscribe": defineValidatedGatewayHandler(
    "push.web.subscribe",
    validateWebPushSubscribeParams,
    async (options) => {
      const { params, respond, client, context } = options;

      const deviceId = normalizeOptionalString(client?.connect.device?.id);
      if (!deviceId) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "paired browser device identity required",
        );
        return;
      }
      const userProfileId = normalizeOptionalString(client?.authenticatedUserProfile?.profileId);
      if (isNamedOperatorRoleEnforcementEnabled(context.getRuntimeConfig()) && !userProfileId) {
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          "Web Push requires an authenticated user profile when Gateway roles are enabled",
        );
        return;
      }

      await respondUnavailableOnThrow(respond, async () => {
        try {
          const requester = createWebPushRequestGuard(options);
          const principal = client?.internal?.openclawIdPrincipal;
          const grant = principal && openClawIdGrantPrincipalSchema.safeParse(principal).data;
          const devicePeer =
            principal && !grant ? await prepareDeviceTokenBindingLookup() : undefined;
          const guard = requester.prepareMutation();
          const assertCurrent = () => {
            guard.assertCurrent();
            if (
              principal &&
              (grant
                ? !isOpenClawIdTunnelPrincipalCurrent(principal)
                : devicePeer?.(deviceId, "operator") !== principal.peerKey)
            ) {
              throw new Error(
                "OpenClaw ID browser binding is unavailable; reconnect before subscribing",
              );
            }
          };
          assertCurrent();
          const subscription = await registerWebPushSubscription({
            endpoint: params.endpoint,
            keys: params.keys,
            binding: {
              deviceId,
              userProfileId: userProfileId ?? null,
              ...(grant ? { openclawIdPrincipal: grant } : {}),
            },
            guard: { ...guard, assertCurrent },
          });
          respond(true, { subscriptionId: subscription.subscriptionId }, undefined);
        } catch (error) {
          if (!(error instanceof WebPushSubscriptionBindingError)) {
            throw error;
          }
          respondWebPushForbidden(respond, error.message);
        }
      });
    },
  ),

  "push.web.unsubscribe": defineValidatedGatewayHandler(
    "push.web.unsubscribe",
    validateWebPushUnsubscribeParams,
    async (options) => {
      const { params, respond } = options;

      await respondUnavailableOnThrow(respond, async () => {
        await withAuthorizedWebPushSubscription(params.endpoint, options, (authorized) =>
          authorized.deferMutation(clearBoundWebPushSubscription, (removed) => ({ removed })),
        );
      });
    },
  ),

  "push.web.preferences.get": defineValidatedGatewayHandler(
    "push.web.preferences.get",
    validateWebPushPreferencesGetParams,
    async (options) => {
      const { params, respond } = options;
      await withAuthorizedWebPushSubscription(params.endpoint, options, async (authorized) => {
        const { subscription } = authorized;
        const currentProfileId = authorized.assertCurrent();
        const storedUser = currentProfileId
          ? await getCanonicalUserPreferences(currentProfileId, [WEB_PUSH_USER_PREFERENCES_KEY])
          : undefined;
        authorized.assertCurrent();
        if (currentProfileId && storedUser?.profileId !== currentProfileId) {
          throw new Error("Web Push requester profile changed");
        }
        const user = normalizeWebPushNotificationPreferences(
          storedUser?.entries[WEB_PUSH_USER_PREFERENCES_KEY],
        );
        respond(
          true,
          {
            durableIdentity: Boolean(currentProfileId),
            user,
            device: subscription.devicePreferences,
            effective: resolveEffectiveWebPushPreferences({
              user,
              device: subscription.devicePreferences,
            }),
          },
          undefined,
        );
        return undefined;
      });
    },
  ),

  "push.web.preferences.set": defineValidatedGatewayHandler(
    "push.web.preferences.set",
    validateWebPushPreferencesSetParams,
    async (options) => {
      const { params, respond, context } = options;
      await withAuthorizedWebPushSubscription(params.endpoint, options, async (authorized) => {
        const currentProfileId = authorized.assertCurrent();
        if (
          !hasValidWebPushQuietHoursTimeZone(
            "quietHours" in params.preferences ? params.preferences : {},
          )
        ) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "invalid notification quiet-hours time zone",
          );
          return undefined;
        }
        if (params.scope === "user") {
          if (!currentProfileId) {
            respondError(
              respond,
              ErrorCodes.INVALID_REQUEST,
              "user defaults require a durable authenticated profile",
            );
            return undefined;
          }
          const recipients = await prepareUserProfileCatalog();
          try {
            const isScheduledTaskFinishedPatch = !("detailLevel" in params.preferences);
            const omitScheduledTaskFinished =
              !isScheduledTaskFinishedPatch &&
              params.preferences.categories.scheduledTaskFinished === undefined;
            const needsStoredMerge = isScheduledTaskFinishedPatch || omitScheduledTaskFinished;
            const maxAttempts = needsStoredMerge ? 5 : 1;
            let preferences = normalizeWebPushNotificationPreferences(params.preferences);
            let result: Awaited<ReturnType<typeof setCanonicalUserPreferences>>;
            for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
              let expectedEntries: Record<string, unknown> | undefined;
              if (needsStoredMerge) {
                authorized.assertCurrent();
                const storedUser = await getCanonicalUserPreferences(currentProfileId, [
                  WEB_PUSH_USER_PREFERENCES_KEY,
                ]);
                authorized.assertCurrent();
                if (storedUser && storedUser.profileId !== currentProfileId) {
                  throw new Error("Web Push requester profile changed");
                }
                const hasStored =
                  storedUser !== undefined &&
                  Object.hasOwn(storedUser.entries, WEB_PUSH_USER_PREFERENCES_KEY);
                const storedValue = hasStored
                  ? storedUser.entries[WEB_PUSH_USER_PREFERENCES_KEY]
                  : undefined;
                if (isScheduledTaskFinishedPatch) {
                  const current = normalizeWebPushNotificationPreferences(storedValue);
                  preferences = {
                    ...current,
                    categories: {
                      ...current.categories,
                      scheduledTaskFinished: params.preferences.categories.scheduledTaskFinished,
                    },
                  };
                } else {
                  preferences = normalizeWebPushNotificationPreferences(
                    params.preferences,
                    storedValue,
                  );
                }
                expectedEntries = {
                  [WEB_PUSH_USER_PREFERENCES_KEY]: hasStored ? storedValue : null,
                };
              }
              authorized.assertCurrent();
              result = await setCanonicalUserPreferences(
                currentProfileId,
                { [WEB_PUSH_USER_PREFERENCES_KEY]: preferences },
                {
                  assertCurrent: authorized.assertCurrent,
                  ...(expectedEntries ? { expectedEntries } : {}),
                },
              );
              authorized.assertCurrent();
              if (!needsStoredMerge || !result || result.ok || result.error.code !== "conflict") {
                break;
              }
            }
            if (!result?.ok) {
              respondError(
                respond,
                ErrorCodes.INVALID_REQUEST,
                "could not save notification preferences",
              );
              return undefined;
            }
            respond(true, { scope: "user", preferences }, undefined);
            const connIds = context.getClientConnIds?.((connectedClient) => {
              const connectedProfileId = connectedClient.authenticatedUserProfile?.profileId;
              return Boolean(
                connectedProfileId &&
                recipients.readCurrentIdentity(connectedProfileId)?.profileId === currentProfileId,
              );
            });
            if (connIds?.size) {
              context.broadcastToConnIds(
                "users.prefs.changed",
                { profileId: currentProfileId, keys: [WEB_PUSH_USER_PREFERENCES_KEY] },
                connIds,
              );
            }
            return undefined;
          } finally {
            recipients.release();
          }
        }
        return authorized.deferMutation(
          (target) =>
            setWebPushSubscriptionPreferences({ ...target, preferences: params.preferences }),
          (preferences) => ({ scope: "device", preferences }),
        );
      });
    },
  ),

  "push.web.test": defineValidatedGatewayHandler(
    "push.web.test",
    validateWebPushTestParams,
    async ({ params, respond, context }) => {
      const title = normalizeOptionalString(params.title) ?? "OpenClaw";
      const body = normalizeOptionalString(params.body) ?? "Web push test notification";

      await respondUnavailableOnThrow(respond, async () => {
        const results = await sendWebPushTest(context.getRuntimeConfig, { title, body });
        if (results.length === 0) {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            "No browsers can receive a test notification.",
          );
          return;
        }
        if (!results.some((result) => result.ok)) {
          respondError(respond, ErrorCodes.UNAVAILABLE, "all web push deliveries failed", {
            details: { results },
          });
          return;
        }
        respond(true, { results }, undefined);
      });
    },
  ),
} satisfies GatewayRequestHandlers;
