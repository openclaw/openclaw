// Device-free notification authority: a person reached through a linked channel
// account has no paired device, so their current named role is their only grant.
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../packages/gateway-protocol/src/client-info.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { roleScopesAllow } from "../shared/operator-scope-compat.js";
import { operatorRoleSubject } from "./operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "./operator-role-policy.js";
import type { GatewayClient } from "./server-methods/types.js";

const OPERATOR_ROLE = "operator";

type NotificationPersonProfile = NonNullable<GatewayClient["preparedSessionProfile"]> & {
  role?: string | null;
  githubLogin?: string | null;
};

/**
 * The person's current authority as a Gateway client, or undefined when it does not grant
 * `requiredScopes`. Scopes come only from the profile's current named role; without one,
 * only intents that require no scope pass. Visibility scopes are added when the role grants them.
 */
export function notificationPersonClient(params: {
  cfg: OpenClawConfig;
  profile: NotificationPersonProfile;
  requiredScopes: readonly string[];
  visibilityScopes?: readonly string[];
}): GatewayClient | undefined {
  const { cfg, profile } = params;
  const rolePolicy = resolveOperatorRolePolicyForAssignment(
    profile.profileId,
    profile.role ?? null,
    cfg,
    profile.githubLogin ?? null,
    operatorRoleSubject(profile),
  );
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
