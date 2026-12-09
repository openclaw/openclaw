import { shouldUseGatewayOwnerProfile } from "../../gateway-owner-profile.js";
import {
  createAuthenticatedGitHubIdentitySync,
  resolveRepositoryConnectionIdentity,
} from "../../github-user-identity.js";
import { resolveOpenClawIdOwnerProfile } from "../../openclaw-id/owner-account.js";
import { openclawIdSubjectRolePolicy } from "../../openclaw-id/tunnel-principal.js";
import { operatorRoleSubject } from "../../operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "../../operator-role-policy.js";
import { formatForLog } from "../../ws-log.js";
import {
  capConnectionScopesByRole,
  resolveEffectiveConnectionScopes,
} from "./connect-admission.js";
import type { completeGatewayConnectDeviceTokens } from "./connect-device-tokens.js";
import { resolveGatewayProfileAdmission } from "./connect-user-profile.js";
import type { DeviceAuthorizedGatewayConnect } from "./message-handler-types.js";

export async function resolveGatewayOperatorAdmission(params: {
  context: Parameters<typeof resolveGatewayProfileAdmission>[0]["context"] & {
    handler: Parameters<typeof resolveGatewayProfileAdmission>[0]["context"]["handler"] &
      Pick<
        import("./message-handler-types.js").GatewayConnectPhaseContext["handler"],
        "upgradeReq"
      >;
  };
  state: Pick<
    DeviceAuthorizedGatewayConnect,
    "role" | "scopes" | "authResult" | "authMethod" | "authPolicy" | "remoteIngressPrincipal"
  >;
  authenticatedUserId: string | undefined;
  shouldTrackPresence: boolean;
  assertCurrent: () => void;
  onUnavailable?: (error: unknown) => Promise<void>;
  onProfileResolved?: (
    authority: Parameters<typeof completeGatewayConnectDeviceTokens>[1],
  ) => Promise<unknown>;
}) {
  const {
    context,
    state,
    authenticatedUserId,
    shouldTrackPresence,
    assertCurrent,
    onProfileResolved,
  } = params;
  const { authResult, authMethod, role, remoteIngressPrincipal, scopes: deviceScopes } = state;
  const { connId, logWsControl } = context.handler;
  const repositoryIdentity = resolveRepositoryConnectionIdentity({
    authResult,
    authConfig: context.configSnapshot.gateway?.auth,
    config: context.configSnapshot,
    requestHeaders: context.handler.upgradeReq.headers,
    assertCurrent: assertCurrent,
  });
  const resolveAuthenticatedGitHubIdentity = createAuthenticatedGitHubIdentitySync({
    repositoryIdentity,
    authResult,
    authConfig: context.configSnapshot.gateway?.auth,
    config: context.configSnapshot,
    requestHeaders: context.handler.upgradeReq.headers,
    assertCurrent: assertCurrent,
    recordTiming: context.recordAttachTiming,
  });
  const rolesConfigured = Boolean(context.configSnapshot.gateway?.roles?.default);
  // Only an owner-bound ingress grant receives the shared owner role bypass;
  // an OpenClaw ID owner device is the Gateway owner.
  const openclawIdPrincipal =
    remoteIngressPrincipal?.openclawIdPrincipal ??
    (authMethod === "trusted-proxy" ? authResult.openclawId : undefined);
  const operatorOwner =
    role === "operator" &&
    (authMethod === "token" ||
      authMethod === "password" ||
      remoteIngressPrincipal?.operatorRoleActor.kind === "system" ||
      openclawIdPrincipal?.kind === "owner");
  // An owner device whose OpenClaw ID account is linked to a profile arrives as that person;
  // it keeps operatorOwner (from its certificate) and skips role policy like any owner device.
  const linkedOwnerProfile =
    role === "operator" && !remoteIngressPrincipal && openclawIdPrincipal?.kind === "owner"
      ? await resolveOpenClawIdOwnerProfile().catch((error: unknown) => {
          logWsControl.warn(
            `OpenClaw ID owner profile lookup failed conn=${connId}; using the shared owner: ${formatForLog(error)}`,
          );
          return null;
        })
      : null;
  // Authenticated inputs need durable identity even when their presence is omitted.
  const ownerProfileExpected =
    (shouldTrackPresence || (authMethod !== undefined && authMethod !== "none")) &&
    shouldUseGatewayOwnerProfile({
      role,
      authenticatedUserId,
      authMethod,
      rolesConfigured,
      openclawIdOwner: openclawIdPrincipal?.kind === "owner" && !linkedOwnerProfile,
    });
  const effectiveScopes = remoteIngressPrincipal
    ? deviceScopes
    : authResult.delegation
      ? [...authResult.delegation.scopes]
      : resolveEffectiveConnectionScopes({
          role,
          deviceScopes,
          verifiedIdentity: state.authPolicy.verifiedIdentity,
          identityScopes: context.configSnapshot.gateway?.auth?.identityScopes,
          upgradeReq: context.handler.upgradeReq,
        });
  const identityStartedAt = performance.now();
  const profileAdmission = remoteIngressPrincipal
    ? { ok: true as const, prepared: undefined }
    : await resolveGatewayProfileAdmission({
        context,
        onUnavailable: params.onUnavailable,
        state,
        ownerProfileExpected,
        connectionScopes: effectiveScopes,
        linkedOwnerProfile,
        authenticatedUserId,
        requestHeaders: context.handler.upgradeReq.headers,
        resolveAuthenticatedGitHubIdentity,
        assertCurrent: assertCurrent,
      });
  context.recordAttachTiming?.("identityMs", identityStartedAt);
  if (!profileAdmission.ok) {
    return;
  }
  context.setConnectPhase?.("registration");
  const preparedProfile = profileAdmission.prepared;
  await onProfileResolved?.(preparedProfile?.authority);
  const authenticatedUserProfile =
    remoteIngressPrincipal?.authenticatedUserProfile ?? preparedProfile?.profile;
  // Identity-derived scopes must be capped only after their durable profile is known.
  // Configured roles fail closed if profile storage or provider verification is unavailable.
  const scopesStartedAt = performance.now();
  const rolePolicy = remoteIngressPrincipal
    ? remoteIngressPrincipal.operatorRolePolicy
    : role === "operator" && !operatorOwner
      ? openclawIdSubjectRolePolicy(openclawIdPrincipal, () =>
          resolveOperatorRolePolicyForAssignment(
            authenticatedUserProfile?.profileId,
            preparedProfile?.authority.role ?? null,
            context.configSnapshot,
            preparedProfile?.authority.githubLogin ?? null,
            operatorRoleSubject(preparedProfile?.authority),
          ),
        )
      : undefined;
  const { scopes, roleCappedScopes } = capConnectionScopesByRole(effectiveScopes, rolePolicy);
  return {
    repositoryIdentity,
    resolveAuthenticatedGitHubIdentity,
    operatorOwner,
    linkedOwnerProfile,
    ownerProfileExpected,
    preparedProfile,
    authenticatedUserProfile,
    rolePolicy,
    scopes,
    roleCappedScopes,
    scopesStartedAt,
    openclawIdPrincipal,
  };
}
