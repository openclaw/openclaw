import { isValidBase64 } from "@openclaw/media-core/base64";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  ErrorCodes,
  GatewayErrorDetailCodes,
  errorShape,
  validateUsersLinkEmailParams,
  validateUsersMergeParams,
  validateUsersListParams,
  validateUsersPrefsGetParams,
  validateUsersPrefsSetParams,
  validateUsersSelfParams,
  validateUsersSetAvatarParams,
  validateUsersSetDisplayNameParams,
  validateUsersSetRoleParams,
  type ProtocolValidator,
  validateUsersAuthConnectCancelParams,
  validateUsersAuthConnectAnswerParams,
  validateUsersAuthConnectStartParams,
  validateUsersAuthConnectStatusParams,
  validateUsersAuthConnectCatalogParams,
  validateUsersListAuthLinksParams,
  validateUsersLinkAuthProfileParams,
  validateUsersUnlinkAuthProfileParams,
  validateUsersListModelAccountsParams,
  validateUsersSelectModelAccountParams,
  type UsersLinkChannelIdentityParams,
  validateUsersLinkChannelIdentityParams,
  validateUsersListChannelIdentitiesParams,
  validateUsersUnlinkChannelIdentityParams,
  validateUsersGitHubStatusParams,
  validateUsersGitHubAuthorizeStartParams,
  validateUsersGitHubAuthorizePollParams,
  validateUsersGitHubAuthorizeCancelParams,
  validateUsersGitHubDisconnectParams,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY,
  gitCoauthorOrganizationPolicy,
  normalizeGitCoauthorOrganizationIdentity,
  publicGitHubCoauthorEmail,
} from "../../../packages/gateway-protocol/src/schema/git-coauthor-identity.js";
import { resolveConfiguredGitHubHost } from "../../agents/github-host.js";
import { resolveSystemGitHubIdentityStatus } from "../../agents/github-tool-identity.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../../secrets/runtime-state.js";
import { UserChannelIdentityConflictError } from "../../state/user-channel-identities.js";
import {
  changeCanonicalUserChannelIdentity,
  listCanonicalUserChannelIdentities,
} from "../../state/user-channel-identity-operations.js";
import {
  getCanonicalUserPreferences,
  setCanonicalUserPreferences,
} from "../../state/user-preferences.js";
import { prepareUserProfileGitHubAttribution } from "../../state/user-profile-github-identity.js";
import { profileCatalogPath } from "../../state/user-profile-identity.read.js";
import {
  projectUserProfileDisplay,
  readResidentUserProfileRevision,
} from "../../state/user-profile-list.js";
import {
  linkCanonicalUserProfileEmail,
  mergeCanonicalUserProfiles,
  setCanonicalUserProfileAvatar,
  setCanonicalUserProfileDisplayName,
} from "../../state/user-profile-writes.js";
import { UserProfileMergeError, UserProfileOwnerError } from "../../state/user-profiles-schema.js";
import { UserProfileNotFoundError } from "../../state/user-profiles.js";
import type { PersonalGitHubAction } from "../github-personal-oauth.js";
import type { ModelAccountConnectAction } from "../model-account-authority.js";
import {
  ModelAccountConnectAuthorityError,
  ModelAccountConnectInputError,
} from "../model-account-connect-errors.js";
import { broadcastChatMetadataChanged } from "../server-chat-metadata-lifecycle.js";
import { holdGatewayPolicyResponse } from "../server/ws-policy-close.js";
import { SessionMutationAuthorizationChangedError } from "../session-mutation-authorization-error.js";
import {
  authenticatedProfileUnavailableError,
  isGatewayClientProfilePending,
} from "./gateway-client-identity.js";
import {
  prepareGitHubPreviewViewer,
  preparePersonalProfileAction,
} from "./personal-profile-authorization.js";
import { respondError } from "./response.js";
import type {
  GatewayRequestHandlerOptions,
  GatewayRequestHandlers,
  GatewayRequestContext,
  GatewayRequestHandler,
} from "./types.js";
import { publishUserPreferencesChanged } from "./user-preference-events.js";
import { prepareUserBackgroundAction, usersBackgroundHandlers } from "./users-background.js";
import { usersChannelIdentityHandlers } from "./users-channel-identity.js";
import { prepareUserModelAccountAction } from "./users-model-account-access.js";
import { usersPersonalFileHandlers } from "./users-personal-file.js";
import {
  prepareAuthenticatedProfile,
  preparePersonalPreferences,
  prepareProfileMutationAccess,
  prepareUserProfileAdministration,
} from "./users-profile-access.js";
import { prepareProfileRetirement } from "./users-profile-retirement.js";
import { handleUsersSetRole, listUserProfiles } from "./users-role.js";
import {
  assertValidParams,
  defineValidatedGatewayHandler,
  defineValidatedGatewayMethod,
  type Validator,
} from "./validation.js";

function refreshConnectedProfile(
  context: GatewayRequestHandlerOptions["context"],
  profileId: string,
): void {
  const current = readResidentUserProfileRevision(profileId, profileCatalogPath({}));
  if (current) {
    context.refreshConnectedUserProfile?.({
      ...projectUserProfileDisplay(current),
      updatedAt: current.updated_at,
    });
  }
}

function profileError(error: unknown) {
  if (
    error instanceof UserProfileNotFoundError ||
    error instanceof UserProfileOwnerError ||
    error instanceof UserProfileMergeError
  ) {
    return errorShape(ErrorCodes.INVALID_REQUEST, error.message);
  }
  return errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error));
}

function connectHandler<P extends { profileId?: string }>(
  method: string,
  validate: ProtocolValidator<P>,
  run: (
    service: NonNullable<GatewayRequestContext["modelAccountConnectService"]>,
    action: ModelAccountConnectAction,
    params: P,
  ) => unknown,
  requiredScope: "operator.read" | "operator.write" | "operator.admin" = "operator.write",
): GatewayRequestHandler {
  return defineValidatedGatewayHandler(
    method,
    validate,
    async (options) => {
      const action = await prepareUserModelAccountAction(
        options,
        options.params.profileId,
        requiredScope,
      );
      const service = options.context.modelAccountConnectService;
      if (!service) {
        throw new Error("Model-account service is not running.");
      }
      const result = await run(service, action, options.params);
      action.assertCurrent();
      options.respond(true, result);
    },
    (error) =>
      error instanceof ModelAccountConnectAuthorityError
        ? errorShape(ErrorCodes.FORBIDDEN, error.message)
        : error instanceof ModelAccountConnectInputError ||
            error instanceof UserProfileNotFoundError
          ? errorShape(ErrorCodes.INVALID_REQUEST, error.message)
          : errorShape(
              ErrorCodes.UNAVAILABLE,
              "Model account connect is unavailable right now; try again shortly.",
            ),
  );
}

function identityError(error: unknown) {
  return errorShape(
    error instanceof UserChannelIdentityConflictError ||
      error instanceof UserProfileNotFoundError ||
      error instanceof UserProfileOwnerError
      ? ErrorCodes.INVALID_REQUEST
      : ErrorCodes.UNAVAILABLE,
    formatErrorMessage(error),
  );
}

function identityMutationHandler(
  method: "users.linkChannelIdentity" | "users.unlinkChannelIdentity",
  validate: Validator<UsersLinkChannelIdentityParams>,
  action: "link" | "unlink",
) {
  return defineValidatedGatewayMethod(
    method,
    validate,
    async (options) => {
      const { params, respond } = options;
      const assertCurrent = await prepareUserProfileAdministration(options);
      const result = await changeCanonicalUserChannelIdentity(
        action,
        params.profileId,
        params.identity,
        { assertCurrent },
      );
      respond(true, result.kind === "linked" ? result.link : { removed: result.removed });
    },
    identityError,
  );
}

async function runPersonalGitHub(
  options: Pick<GatewayRequestHandlerOptions, "client" | "context" | "signal" | "respond">,
  fallbackError: string,
  run: (
    action: PersonalGitHubAction,
    service: NonNullable<GatewayRequestContext["githubOAuthService"]>["personal"],
  ) => unknown,
): Promise<void> {
  const fail = (error: unknown) =>
    options.respond(
      false,
      undefined,
      errorShape(ErrorCodes.FORBIDDEN, error instanceof Error ? error.message : fallbackError),
    );
  try {
    const action = await preparePersonalProfileAction(options);
    const service = options.context.githubOAuthService?.personal;
    if (!service) {
      throw new Error("GitHub connections are unavailable; retry after Gateway startup.");
    }
    const result = await run(action, service);
    action.assertCurrent();
    options.respond(true, result);
  } catch (error) {
    fail(error);
  }
}

async function runGitHubPreviewProfile(
  options: Pick<GatewayRequestHandlerOptions, "client" | "context" | "signal" | "respond">,
  run: (
    action: Awaited<ReturnType<typeof preparePersonalProfileAction>>,
    service: NonNullable<GatewayRequestContext["githubPreviewOAuth"]>,
  ) => unknown,
): Promise<void> {
  try {
    const action = await prepareGitHubPreviewViewer(options);
    const service = options.context.githubPreviewOAuth;
    if (!service) {
      throw new Error("GitHub previews are unavailable.");
    }
    const result = await run(action, service);
    action.assertCurrent();
    options.respond(true, result);
  } catch {
    options.respond(
      false,
      undefined,
      errorShape(
        ErrorCodes.FORBIDDEN,
        "GitHub previews are unavailable for this profile. Check the connection and try again.",
      ),
    );
  }
}

export const usersHandlers: GatewayRequestHandlers = {
  "users.listAuthLinks": connectHandler(
    "users.listAuthLinks",
    validateUsersListAuthLinksParams,
    (service, action) => service.listLinksAsync(action),
    "operator.read",
  ),
  "users.linkAuthProfile": connectHandler(
    "users.linkAuthProfile",
    validateUsersLinkAuthProfileParams,
    (service, action, params) => service.linkAsync(action, params.authProfileId),
    // Choosing an existing shared credential remains an explicit admin decision.
    "operator.admin",
  ),
  "users.unlinkAuthProfile": connectHandler(
    "users.unlinkAuthProfile",
    validateUsersUnlinkAuthProfileParams,
    (service, action, params) => service.unlinkAsync(action, params.provider),
  ),
  "users.listModelAccounts": connectHandler(
    "users.listModelAccounts",
    validateUsersListModelAccountsParams,
    (service, action, params) => service.listAsync(action, params.cursor),
    "operator.read",
  ),
  "users.selectModelAccount": connectHandler(
    "users.selectModelAccount",
    validateUsersSelectModelAccountParams,
    (service, action, params) => service.selectAsync(action, params.authProfileId),
  ),
  "users.authConnect.start": connectHandler(
    "users.authConnect.start",
    validateUsersAuthConnectStartParams,
    (service, action, params) => service.start(action, params.provider, params.method),
  ),
  "users.authConnect.answer": connectHandler(
    "users.authConnect.answer",
    validateUsersAuthConnectAnswerParams,
    (service, action, params) =>
      service.answer(action, params.connectId, params.stepId, params.value),
  ),
  "users.authConnect.status": connectHandler(
    "users.authConnect.status",
    validateUsersAuthConnectStatusParams,
    (service, action, params) => service.statusAsync(action, params.connectId),
  ),
  "users.authConnect.cancel": connectHandler(
    "users.authConnect.cancel",
    validateUsersAuthConnectCancelParams,
    (service, action, params) => service.cancelAsync(action, params.connectId),
  ),
  "users.authConnect.catalog": connectHandler(
    "users.authConnect.catalog",
    validateUsersAuthConnectCatalogParams,
    (service, action) => service.catalog(action),
  ),
  "users.linkChannelIdentity": identityMutationHandler(
    "users.linkChannelIdentity",
    validateUsersLinkChannelIdentityParams,
    "link",
  ),
  "users.unlinkChannelIdentity": identityMutationHandler(
    "users.unlinkChannelIdentity",
    validateUsersUnlinkChannelIdentityParams,
    "unlink",
  ),
  "users.listChannelIdentities": defineValidatedGatewayMethod(
    "users.listChannelIdentities",
    validateUsersListChannelIdentitiesParams,
    async (options) => {
      const { params, respond } = options;
      const assertCurrent = await prepareUserProfileAdministration(options);
      const links = await listCanonicalUserChannelIdentities(params.profileId);
      assertCurrent();
      respond(true, { links });
    },
    identityError,
  ),
  "users.github.status": defineValidatedGatewayMethod(
    "users.github.status",
    validateUsersGitHubStatusParams,
    (options) =>
      runPersonalGitHub(options, "My GitHub is unavailable.", async (action, service) => {
        const config = options.context.getRuntimeConfig();
        const system = await resolveSystemGitHubIdentityStatus({
          config,
          sourceConfig: getActiveSecretsRuntimeConfigSnapshot()?.sourceConfig ?? config,
        });
        const personal = await service.status(action);
        return { personal, system };
      }),
  ),
  "users.github.authorize.start": defineValidatedGatewayMethod(
    "users.github.authorize.start",
    validateUsersGitHubAuthorizeStartParams,
    (options) =>
      runPersonalGitHub(options, "My GitHub authorization failed.", (action, service) =>
        service.startAuthorization(action),
      ),
  ),
  "users.github.authorize.poll": defineValidatedGatewayMethod(
    "users.github.authorize.poll",
    validateUsersGitHubAuthorizePollParams,
    (options) =>
      runPersonalGitHub(options, "My GitHub authorization failed.", (action, service) =>
        service.pollAuthorization(action, options.params.requestId),
      ),
  ),
  "users.github.authorize.cancel": defineValidatedGatewayMethod(
    "users.github.authorize.cancel",
    validateUsersGitHubAuthorizeCancelParams,
    (options) =>
      runPersonalGitHub(options, "My GitHub authorization failed.", async (action, service) => ({
        cancelled: await service.cancelAuthorizationAsync(action, options.params.requestId),
      })),
  ),
  "users.github.disconnect": defineValidatedGatewayMethod(
    "users.github.disconnect",
    validateUsersGitHubDisconnectParams,
    (options) =>
      runPersonalGitHub(options, "My GitHub disconnect failed.", async (action, service) => {
        await service.disconnectAsync(action);
        return { disconnected: true };
      }),
  ),
  "users.github.previews.status": defineValidatedGatewayMethod(
    "users.github.previews.status",
    validateUsersGitHubStatusParams,
    (options) =>
      runGitHubPreviewProfile(options, async (action, service) => ({
        personal: await service.status(action),
      })),
  ),
  "users.github.previews.authorize.start": defineValidatedGatewayMethod(
    "users.github.previews.authorize.start",
    validateUsersGitHubAuthorizeStartParams,
    (options) => runGitHubPreviewProfile(options, (action, service) => service.start(action)),
  ),
  "users.github.previews.authorize.poll": defineValidatedGatewayMethod(
    "users.github.previews.authorize.poll",
    validateUsersGitHubAuthorizePollParams,
    (options) =>
      runGitHubPreviewProfile(options, (action, service) =>
        service.poll(action, options.params.requestId),
      ),
  ),
  "users.github.previews.authorize.cancel": defineValidatedGatewayMethod(
    "users.github.previews.authorize.cancel",
    validateUsersGitHubAuthorizeCancelParams,
    (options) =>
      runGitHubPreviewProfile(options, (action, service) => ({
        cancelled: service.cancel(action, options.params.requestId),
      })),
  ),
  "users.github.previews.disconnect": defineValidatedGatewayMethod(
    "users.github.previews.disconnect",
    (params): params is { generation: string } =>
      isRecord(params) &&
      Object.keys(params).length === 1 &&
      typeof params.generation === "string" &&
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(params.generation),
    (options) =>
      runGitHubPreviewProfile(options, async (action, service) => {
        await service.disconnect(action, options.params.generation);
        return { disconnected: true };
      }),
  ),
  ...usersPersonalFileHandlers,
  ...usersChannelIdentityHandlers,
  ...usersBackgroundHandlers,
  "users.list": defineValidatedGatewayHandler(
    "users.list",
    validateUsersListParams,
    listUserProfiles,
  ),
  "users.self": async (options) => {
    const { client, params, respond } = options;
    if (!assertValidParams(params, validateUsersSelfParams, "users.self", respond)) {
      return;
    }
    if (!client?.authenticatedUserId && !client?.authenticatedUserProfile) {
      respondError(respond, ErrorCodes.FORBIDDEN, "users.self requires an authenticated user");
      return;
    }
    try {
      let syncError: unknown;
      if (client.authenticatedGitHubIdentitySync) {
        try {
          await client.authenticatedGitHubIdentitySync();
        } catch (error) {
          // A previously attached immutable profile stays usable; unresolved aliases stay hidden.
          syncError = error;
        }
      }
      const profile = await prepareAuthenticatedProfile(options, true);
      const profileId = profile.profileId;
      if (!profileId || !profile.listItem) {
        respond(false, undefined, authenticatedProfileUnavailableError(syncError));
        return;
      }
      const host = resolveConfiguredGitHubHost(options.context.getRuntimeConfig());
      const availability = await prepareUserProfileGitHubAttribution([profileId], {
        host,
        githubAvailability: true,
      });
      options.sessionMutationAuthorization?.assertCurrent();
      if (
        !availability.isCurrent() ||
        resolveConfiguredGitHubHost(options.context.getRuntimeConfig()) !== host
      ) {
        respond(false, undefined, authenticatedProfileUnavailableError());
        return;
      }
      const identity = availability.identities.get(profileId);
      respond(true, {
        profile: {
          ...profile.listItem,
          gitCoauthorAvailable: Boolean(identity),
          ...(host === "github.com" && identity && "login" in identity
            ? {
                gitCoauthorIdentity: {
                  name: identity.login,
                  email: publicGitHubCoauthorEmail(identity.accountId, identity.login),
                },
              }
            : {}),
        },
      });
    } catch (error) {
      respond(false, undefined, profileError(error));
    }
  },
  "users.prefs.get": async ({ client, context, params, respond, sessionMutationAuthorization }) => {
    if (!assertValidParams(params, validateUsersPrefsGetParams, "users.prefs.get", respond)) {
      return;
    }
    const profileId = client?.authenticatedUserProfile?.profileId ?? "";
    if (!profileId) {
      if (isGatewayClientProfilePending(client)) {
        respond(false, undefined, authenticatedProfileUnavailableError());
        return;
      }
      respond(true, { status: "no_durable_identity" }, undefined);
      return;
    }
    try {
      const assertCurrent = preparePersonalPreferences(client);
      const preferences = await getCanonicalUserPreferences(profileId, params.keys);
      assertCurrent();
      sessionMutationAuthorization?.assertCurrent();
      if (!preferences) {
        respond(false, undefined, authenticatedProfileUnavailableError());
        return;
      }
      const entries = preferences.entries;
      if (Object.hasOwn(entries, GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY)) {
        const auth = context.getRuntimeConfig().gateway?.auth;
        const policy =
          auth?.mode === "trusted-proxy" && auth.trustedProxy?.gitCoauthor
            ? gitCoauthorOrganizationPolicy(
                auth.trustedProxy.userHeader,
                auth.trustedProxy.gitCoauthor,
              )
            : undefined;
        if (
          !policy ||
          normalizeGitCoauthorOrganizationIdentity(
            entries[GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY],
          )?.policy !== policy
        ) {
          delete entries[GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY];
        }
      }
      respond(true, { status: "ok", entries }, undefined);
    } catch (error) {
      if (error instanceof SessionMutationAuthorizationChangedError) {
        throw error;
      }
      respond(false, undefined, profileError(error));
    }
  },
  "users.prefs.set": async (options) => {
    const { client, context, params, respond } = options;
    if (!assertValidParams(params, validateUsersPrefsSetParams, "users.prefs.set", respond)) {
      return;
    }
    const profileId = client?.authenticatedUserProfile?.profileId ?? "";
    if (!profileId) {
      if (isGatewayClientProfilePending(client)) {
        respond(false, undefined, authenticatedProfileUnavailableError());
        return;
      }
      respond(true, { status: "no_durable_identity" }, undefined);
      return;
    }
    try {
      const assertPersonal = preparePersonalPreferences(client);
      const backgroundAction = Object.hasOwn(params.entries, "ui.background")
        ? await prepareUserBackgroundAction(options, "operator.write")
        : undefined;
      const compareOrganization = Object.hasOwn(
        params.expectedEntries ?? {},
        GIT_COAUTHOR_ORGANIZATION_PREFERENCE_KEY,
      );
      const readOrganizationPolicy = () => {
        const auth = context.getRuntimeConfig().gateway?.auth;
        return auth?.mode === "trusted-proxy" && auth.trustedProxy?.gitCoauthor
          ? gitCoauthorOrganizationPolicy(
              auth.trustedProxy.userHeader,
              auth.trustedProxy.gitCoauthor,
            )
          : null;
      };
      const organizationPolicy = compareOrganization ? readOrganizationPolicy() : undefined;
      const assertCurrent = () => {
        assertPersonal();
        options.sessionMutationAuthorization?.assertCurrent();
        backgroundAction?.assertCurrent();
        if (compareOrganization && readOrganizationPolicy() !== organizationPolicy) {
          throw new Error("Git co-author policy changed. Refresh Profile and try again.");
        }
      };
      const result = await setCanonicalUserPreferences(profileId, params.entries, {
        expectedEntries: params.expectedEntries,
        ...(compareOrganization ? { organizationPolicy } : {}),
        assertCurrent,
      });
      if (!result) {
        respond(false, undefined, authenticatedProfileUnavailableError());
        return;
      }
      if (!result.ok) {
        if (result.error.code === "conflict") {
          respond(true, { status: "conflict" }, undefined);
          return;
        }
        if (result.error.code === "profile-key-limit") {
          respondError(
            respond,
            ErrorCodes.INVALID_REQUEST,
            `users.prefs.set exceeds the ${result.error.limit}-key profile limit (current count: ${result.error.currentCount}). Remove a saved preference and try again.`,
            {
              details: {
                code: GatewayErrorDetailCodes.USER_PREFS_LIMIT_EXCEEDED,
                limit: result.error.limit,
                currentCount: result.error.currentCount,
              },
            },
          );
          return;
        }
        const key = "key" in result.error ? ` for ${result.error.key}` : "";
        respondError(
          respond,
          ErrorCodes.INVALID_REQUEST,
          `invalid users.prefs.set entry${key}: ${result.error.code}`,
        );
        return;
      }
      respond(true, { status: "ok" }, undefined);
      publishUserPreferencesChanged(context, result.value.profileId, Object.keys(params.entries));
    } catch (error) {
      respond(false, undefined, profileError(error));
    }
  },
  "users.linkEmail": async (options) => {
    const { context, params, respond } = options;
    if (!assertValidParams(params, validateUsersLinkEmailParams, "users.linkEmail", respond)) {
      return;
    }
    const email = params.email.trim();
    if (!email) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "email must not be empty");
      return;
    }
    const targetProfileId = params.targetProfileId;
    const retirement = prepareProfileRetirement(context);
    try {
      const assertCurrent = await prepareUserProfileAdministration(options);
      const { profile } = await linkCanonicalUserProfileEmail(email, targetProfileId, {
        assertCurrent,
        onProfilesRetired: (profileIds) => {
          retirement.onProfilesRetired(profileIds);
          retirement.disconnectProfiles(profileIds);
        },
      });
      await retirement.settle();
      let canPublish = true;
      try {
        assertCurrent();
      } catch {
        // An implicit merge can retire its requester; the committed receipt still completes.
        canPublish = false;
      }
      if (canPublish) {
        refreshConnectedProfile(context, profile.id);
        broadcastChatMetadataChanged(context);
      }
      respond(true, { profile });
    } catch (error) {
      await retirement.settle();
      respond(false, undefined, profileError(error));
    }
  },
  "users.merge": defineValidatedGatewayHandler(
    "users.merge",
    validateUsersMergeParams,
    async (options) => {
      const { context, params, respond } = options;
      const assertCurrent = await prepareUserProfileAdministration(options);
      holdGatewayPolicyResponse(respond);
      const retirement = prepareProfileRetirement(context);
      const pending = mergeCanonicalUserProfiles(params.sourceProfileId, params.targetProfileId, {
        assertCurrent,
        onProfilesRetired: retirement.onProfilesRetired,
        onCommitted: retirement.disconnectProfiles,
      });
      let result: Awaited<typeof pending>;
      try {
        result = await pending;
      } finally {
        await retirement.settle();
      }
      const { profile, movedAliasKinds } = result;
      let canPublish = true;
      try {
        assertCurrent();
      } catch {
        // A committed merge can revoke its requester; its receipt still completes the held response.
        canPublish = false;
      }
      if (canPublish) {
        refreshConnectedProfile(context, profile.id);
        broadcastChatMetadataChanged(context);
      }
      respond(true, { profile, movedAliasKinds });
    },
    profileError,
  ),
  "users.setDisplayName": defineValidatedGatewayHandler(
    "users.setDisplayName",
    validateUsersSetDisplayNameParams,
    async (options) => {
      const { context, params, respond } = options;
      const assertCurrent = await prepareProfileMutationAccess(options, params.profileId);
      if (!assertCurrent) {
        return;
      }
      const { profile } = await setCanonicalUserProfileDisplayName(
        params.profileId,
        params.displayName,
        { assertCurrent },
      );
      assertCurrent();
      refreshConnectedProfile(context, profile.id);
      respond(true, { profile });
    },
    profileError,
  ),
  "users.setRole": defineValidatedGatewayHandler(
    "users.setRole",
    validateUsersSetRoleParams,
    handleUsersSetRole,
    profileError,
  ),
  "users.setAvatar": async (options) => {
    const { context, params, respond } = options;
    if (!assertValidParams(params, validateUsersSetAvatarParams, "users.setAvatar", respond)) {
      return;
    }
    const avatarBase64 = params.avatarBase64.trim();
    if (!isValidBase64(avatarBase64)) {
      respondError(respond, ErrorCodes.INVALID_REQUEST, "avatarBase64 must be base64");
      return;
    }
    const bytes = Buffer.from(avatarBase64, "base64");
    try {
      const assertCurrent = await prepareProfileMutationAccess(options, params.profileId);
      if (!assertCurrent) {
        return;
      }
      const result = await setCanonicalUserProfileAvatar(params.profileId, bytes, params.mime, {
        assertCurrent,
      });
      assertCurrent();
      if (!result.ok) {
        respondError(respond, ErrorCodes.INVALID_REQUEST, result.error.code);
        return;
      }
      const { profile, display } = result.value;
      refreshConnectedProfile(context, profile.id);
      respond(true, { profile, avatarRevision: display.avatarRevision });
    } catch (error) {
      respond(false, undefined, profileError(error));
    }
  },
};
