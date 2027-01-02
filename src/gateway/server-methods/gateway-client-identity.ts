import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { GatewayClientInfo } from "../../../packages/gateway-protocol/src/client-info.js";
import { ConnectErrorDetailCodes } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import {
  ErrorCodes,
  errorShape,
  type ErrorShape,
} from "../../../packages/gateway-protocol/src/index.js";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import { appMessageSender, captureRequesterOrigin } from "../../agents/requester-origin.js";
import {
  getCommandSenderAuthority,
  withCommandSenderAuthority,
} from "../../auto-reply/command-sender-authority.js";
import type { UserTurnInput } from "../../sessions/user-turn-input.types.js";
import type { SessionOperatorScope } from "../../shared/session-method-scopes-base.js";
import { isArtifactPreservingStateRead } from "../../state/artifact-preserving-state-reads.js";
import { INTERNAL_MESSAGE_CHANNEL, isOperatorUiClient } from "../../utils/message-channel.js";
import { gitHubPublicApi } from "../github-public-api.js";
import { resolveGatewayOperatorRoleActor } from "../operator-role-policy.js";
import { isSyntheticGatewayCaller } from "./gateway-personal-caller.js";
import type { GatewayClient, GatewayRequestOptions } from "./shared-types.js";

export function isGatewayClientProfilePending(client: GatewayClient | null): boolean {
  return Boolean(client?.authenticatedGitHubIdentitySync && !client.authenticatedUserProfile);
}

export function authenticatedProfileUnavailableError(cause?: unknown): ErrorShape {
  const rateLimited =
    cause instanceof Error &&
    cause.name === "ControlUiGitHubError" &&
    cause instanceof gitHubPublicApi.ControlUiGitHubError &&
    cause.statusCode === 429;
  return errorShape(
    ErrorCodes.UNAVAILABLE,
    rateLimited
      ? "GitHub is rate limiting profile verification. Retry shortly; if this continues, ask a gateway administrator to check the GitHub API credential."
      : "Authenticated profile verification is unavailable. Retry shortly; if this continues, contact a gateway administrator.",
    {
      retryable: true,
      retryAfterMs: (rateLimited && cause.retryAfterMs) || 1_000,
      details: { code: ConnectErrorDetailCodes.AUTHENTICATED_PROFILE_UNAVAILABLE },
    },
  );
}

export async function authorizeAuthenticatedProfileForMethod(params: {
  client: GatewayRequestOptions["client"];
  requiresProfile: () => boolean;
  sessionScope?: SessionOperatorScope;
}): Promise<ErrorShape | null> {
  const requiresSessionProfile = params.sessionScope !== undefined;
  const sessionProfileError = () => {
    const actor = resolveGatewayOperatorRoleActor(params.client);
    return requiresSessionProfile && (actor?.kind !== "operator" || !actor.profileId.trim())
      ? errorShape(ErrorCodes.FORBIDDEN, "Session-scoped access requires a verified user profile.")
      : null;
  };
  const sync = params.client?.authenticatedGitHubIdentitySync;
  if (!sync || params.client?.authenticatedUserProfile?.profileId.trim()) {
    return sessionProfileError();
  }
  if (!requiresSessionProfile && !params.requiresProfile()) {
    return null;
  }
  if (isArtifactPreservingStateRead()) {
    return authenticatedProfileUnavailableError();
  }
  try {
    await sync();
  } catch (error) {
    return authenticatedProfileUnavailableError(error);
  }
  return params.client?.authenticatedUserProfile?.profileId.trim()
    ? sessionProfileError()
    : authenticatedProfileUnavailableError();
}

export function captureOperatorRequesterOrigin(
  profile: GatewayClient["authenticatedUserProfile"],
  source: Pick<Parameters<typeof captureRequesterOrigin>[0], "sessionKey" | "agentAccountId">,
) {
  return profile && profile.profileId !== GATEWAY_OWNER_PROFILE_ID
    ? captureRequesterOrigin({
        ...source,
        messageProvider: INTERNAL_MESSAGE_CHANNEL,
        operatorProfileId: profile.profileId,
        senderId: profile.profileId,
        senderName: profile.displayName,
      })
    : undefined;
}

export function gatewayClientSenderFields(client: GatewayClient | null): {
  sender?: NonNullable<UserTurnInput["sender"]>;
} {
  if (client?.internal?.senderAttribution) {
    return { sender: client.internal.senderAttribution };
  }
  const profile = client?.authenticatedUserProfile;
  if (profile) {
    const profileSender =
      !client?.internal?.syntheticClient ||
      client.internal.agentToolCaller?.workerMessageOwner === profile.profileId;
    return {
      sender: {
        id: profile.profileId,
        ...(profileSender ? { identity: { type: "profile" as const, id: profile.profileId } } : {}),
        ...(profile.displayName ? { name: profile.displayName } : {}),
      },
    };
  }
  // An internal review has an admitted owner but no connected chat client.
  const workerOwner = client?.internal?.agentToolCaller?.workerMessageOwner;
  if (workerOwner && client?.internal?.operatorRunAuthority?.profileId === workerOwner) {
    return { sender: { id: workerOwner, identity: { type: "profile", id: workerOwner } } };
  }
  return !client?.authenticatedGitHubIdentitySync && client?.authenticatedUserId
    ? { sender: { id: client.authenticatedUserId } }
    : {};
}

export function captureGatewayClientRequesterOrigin(
  client: GatewayClient | null,
  sessionKey: string,
) {
  const caller = client?.internal?.agentToolCaller;
  return captureRequesterOrigin({
    requesterOrigin: caller?.requesterOrigin,
    sessionKey,
    operatorProfileId: caller ? undefined : client?.authenticatedUserProfile?.profileId,
    ...appMessageSender(caller ? undefined : gatewayClientSenderFields(client).sender),
  });
}

export function gatewayClientSessionCreator(client: GatewayClient | null) {
  const profile = client?.authenticatedUserProfile;
  return profile
    ? {
        type: "human" as const,
        id: profile.profileId,
        ...(profile.displayName ? { label: profile.displayName } : {}),
      }
    : undefined;
}

export function resolveChatSendCallerContext(
  client: GatewayClient | null | undefined,
  clientInfo: GatewayClientInfo | undefined = client?.connect?.client,
  originatingChannel: string = INTERNAL_MESSAGE_CHANNEL,
) {
  const synthetic = isSyntheticGatewayCaller(client ?? null);
  const commandSenderAuthority = synthetic
    ? undefined
    : (getCommandSenderAuthority(client) ??
      (() => {
        if (
          !client ||
          client.invalidated ||
          client.connectionSignal?.aborted ||
          isSyntheticGatewayCaller(client)
        ) {
          return undefined;
        }
        const delegated = client.internal?.remoteIngressPrincipal;
        if (delegated) {
          try {
            delegated.signal.throwIfAborted();
            delegated.assertCurrent();
          } catch {
            return undefined;
          }
          return delegated.operatorRoleActor.kind === "operator" &&
            client.internal?.operatorRoleActor?.kind === "operator" &&
            delegated.operatorRoleActor.profileId === client.internal.operatorRoleActor.profileId &&
            delegated.operatorRoleActor.profileId === client.authenticatedUserProfile?.profileId
            ? delegated.operatorRoleActor.profileId
            : undefined;
        }
        return client.authenticatedUserId ? client.authenticatedUserProfile?.profileId : undefined;
      }));
  return withCommandSenderAuthority(
    {
      Provider: INTERNAL_MESSAGE_CHANNEL,
      Surface: INTERNAL_MESSAGE_CHANNEL,
      OriginatingChannel: originatingChannel,
      ChatType: "direct",
      ApprovalReviewerDeviceId: normalizeOptionalString(client?.connect?.device?.id),
      ...(!synthetic && !isOperatorUiClient(clientInfo)
        ? {
            SenderId: clientInfo?.id,
            SenderName: clientInfo?.displayName,
            SenderUsername: clientInfo?.displayName,
          }
        : {}),
      GatewayClientScopes: client?.connect?.scopes ?? [],
      GatewayClientCaps: synthetic ? undefined : (client?.connect?.caps ?? []),
    },
    commandSenderAuthority,
  );
}
