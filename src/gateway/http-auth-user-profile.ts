import type { IncomingMessage, ServerResponse } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getRuntimeConfig } from "../config/io.js";
import type { GatewayOperatorRoleDefinition } from "../config/types.gateway.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveHostAccountName } from "../infra/host-account-name.js";
import { isOperatorAuthorityUnavailable } from "../infra/operator-authority-error.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import { prepareUserProfileRoleAuthority } from "../state/user-channel-identity-operations.js";
import {
  captureResidentUserProfileAccess,
  prepareUserProfileCatalog,
  projectUserProfileDisplay,
} from "../state/user-profile-list.js";
import {
  ensureCanonicalGatewayOwnerProfile,
  ensureCanonicalUserProfileForEmail,
  ensureCanonicalDelegatedUserProfile,
  ensureCanonicalUserProfileForOpenClawIdIdentity,
  ensureCanonicalUserProfileForTailscaleIdentity,
} from "../state/user-profile-writes.js";
import type { GatewayAuthResult } from "./auth.js";
import { shouldUseGatewayOwnerProfile } from "./gateway-owner-profile.js";
import { createAuthenticatedGitHubIdentitySync } from "./github-user-identity.js";
import {
  getRemoteControlUiIngressContext,
  assertRemoteControlUiIngressCurrent,
} from "./ingress-attribution.js";
import { resolveOpenClawIdOwnerProfile } from "./openclaw-id/owner-account.js";
import {
  isOpenClawIdTunnelPrincipalCurrent,
  openclawIdSubjectRolePolicy,
  openclawIdTunnelRolePolicy,
  type OpenClawIdTunnelPrincipal,
} from "./openclaw-id/tunnel-principal.js";
import {
  GatewayOperatorAccessDeniedError,
  hasGatewayOperatorAccessPolicies,
  resolveGatewayOperatorAccessAuthority,
} from "./operator-access-policy.js";
import type { GatewayOperatorAccessAuthority } from "./operator-access-policy.types.js";
import {
  isNamedOperatorRoleEnforcementEnabled,
  operatorRoleSubject,
} from "./operator-role-enforcement.js";
import { resolveOperatorRolePolicyForAssignment } from "./operator-role-policy.js";
import { resolveBrowserOriginPolicy } from "./origin-check.js";
import type { GatewayClient, GatewayOperatorRoleActor } from "./server-methods/shared-types.js";
import { isGatewayDelegationCurrent } from "./trusted-proxy-delegation.js";
import { syncTrustedProxyGitCoauthor } from "./trusted-proxy-git-coauthor.js";
import { formatForLog } from "./ws-log.js";

const profileLog = createSubsystemLogger("gateway/user-profiles");

export type AuthenticatedHttpUserProfile = {
  personProfileId?: string;
  authenticatedUserProfile?: GatewayClient["authenticatedUserProfile"];
  openclawIdPrincipal?: OpenClawIdTunnelPrincipal;
  preparedSessionProfile?: GatewayClient["preparedSessionProfile"];
  operatorRolePolicy?: GatewayOperatorRoleDefinition;
  operatorAccessAuthority?: GatewayOperatorAccessAuthority | null;
  operatorRoleActor?: GatewayOperatorRoleActor;
  pairedDeviceAccess?: import("./person-device-token.js").PairedDeviceAccess;
  hasCurrentProfileAuthority?: () => boolean;
};

type HttpUserProfileAuthResult =
  | { ok: true; profile: AuthenticatedHttpUserProfile }
  | { ok: false; authResult: GatewayAuthResult };

function failedHttpProfileAuthentication(error?: unknown): HttpUserProfileAuthResult {
  return {
    ok: false,
    authResult: {
      ok: false,
      reason: isOperatorAuthorityUnavailable(error)
        ? "operator_access_unavailable"
        : error instanceof GatewayOperatorAccessDeniedError
          ? "operator_access_denied"
          : "user_profile_unavailable",
    },
  };
}

function withOpenClawIdPrincipal(
  profile: AuthenticatedHttpUserProfile,
  principal: OpenClawIdTunnelPrincipal,
): AuthenticatedHttpUserProfile {
  const rolePolicy = openclawIdTunnelRolePolicy(principal);
  const hasCurrentProfileAuthority = profile.hasCurrentProfileAuthority;
  return {
    ...profile,
    openclawIdPrincipal: principal,
    ...(rolePolicy ? { operatorRolePolicy: rolePolicy } : {}),
    hasCurrentProfileAuthority: () =>
      hasCurrentProfileAuthority?.() !== false && isOpenClawIdTunnelPrincipalCurrent(principal),
  };
}

export async function checkAuthenticatedHttpUserProfile(
  params: Parameters<typeof resolveAuthenticatedHttpUserProfile>[0],
): Promise<HttpUserProfileAuthResult> {
  try {
    const profile = await resolveAuthenticatedHttpUserProfile(params);
    const principal =
      params.authResult.method === "trusted-proxy" ? params.authResult.openclawId : undefined;
    return { ok: true, profile: principal ? withOpenClawIdPrincipal(profile, principal) : profile };
  } catch (error) {
    return failedHttpProfileAuthentication(error);
  }
}

export function checkHttpCookieUserProfile(
  cfg: OpenClawConfig,
  profileId: string | undefined,
): HttpUserProfileAuthResult {
  if (
    !profileId &&
    (isNamedOperatorRoleEnforcementEnabled(cfg) || hasGatewayOperatorAccessPolicies(cfg))
  ) {
    return failedHttpProfileAuthentication();
  }
  if (!profileId) {
    return { ok: true, profile: {} };
  }
  try {
    return { ok: true, profile: resolveHttpProfile(profileId, cfg) };
  } catch (error) {
    return failedHttpProfileAuthentication(error);
  }
}

export async function prepareHttpUserProfileCatalog(res: ServerResponse): Promise<boolean> {
  if (res.writableEnded || res.destroyed) {
    return false;
  }
  let catalog: Awaited<ReturnType<typeof prepareUserProfileCatalog>>;
  try {
    catalog = await prepareUserProfileCatalog();
  } catch {
    return false;
  }
  const release = () => {
    res.off("finish", release);
    res.off("close", release);
    catalog.release();
  };
  if (res.writableEnded || res.destroyed) {
    release();
    return false;
  }
  res.once("finish", release);
  res.once("close", release);
  return true;
}

export function usesSharedSecretGatewayMethod(
  method: GatewayAuthResult["method"] | undefined,
): boolean {
  return method === "token" || method === "password";
}

export async function resolveAuthenticatedHttpUserProfile(params: {
  authResult: GatewayAuthResult;
  cfg: OpenClawConfig;
  getRuntimeConfig?: () => OpenClawConfig;
  req: IncomingMessage;
  res?: ServerResponse;
}): Promise<AuthenticatedHttpUserProfile> {
  const ingress = getRemoteControlUiIngressContext(params.req);
  if (ingress) {
    assertRemoteControlUiIngressCurrent(ingress);
    const principal = ingress.resolvePrincipal();
    return {
      ...(principal.principal.kind !== "owner"
        ? { personProfileId: principal.principal.profileId }
        : {}),
      authenticatedUserProfile: principal.authenticatedUserProfile,
      openclawIdPrincipal: principal.openclawIdPrincipal,
      preparedSessionProfile: principal.preparedSessionProfile,
      operatorRolePolicy: principal.operatorRolePolicy,
      operatorRoleActor: principal.operatorRoleActor,
      operatorAccessAuthority: principal.operatorAccessAuthority,
    };
  }
  const readAdmissionPolicy = (cfg: OpenClawConfig) => ({
    auth: { ...cfg.gateway?.auth, identityScopes: undefined },
    roles: cfg.gateway?.roles,
    trustedProxies: cfg.gateway?.trustedProxies,
    allowRealIpFallback: cfg.gateway?.allowRealIpFallback,
    browserOrigin: resolveBrowserOriginPolicy({ req: params.req, cfg }),
  });
  const admissionPolicy = structuredClone(readAdmissionPolicy(params.cfg));
  const assertCurrent = () => {
    if (
      (params.authResult.delegation &&
        !isGatewayDelegationCurrent(
          params.authResult.delegation,
          params.getRuntimeConfig?.() ?? getRuntimeConfig(),
        )) ||
      params.req.aborted ||
      params.req.socket?.destroyed ||
      params.res?.destroyed ||
      params.res?.writableEnded ||
      !isDeepStrictEqual(
        admissionPolicy,
        readAdmissionPolicy(params.getRuntimeConfig?.() ?? getRuntimeConfig()),
      )
    ) {
      throw new Error("HTTP profile acquisition authority expired");
    }
  };
  assertCurrent();
  const options = { assertCurrent };
  if (params.authResult.deviceTokenPerson) {
    const person = params.authResult.deviceTokenPerson;
    const profile = await prepareHttpProfile(person.profileId, 0, assertCurrent, params.cfg);
    if (profile.authenticatedUserProfile.profileId !== person.profileId) {
      throw new Error("Personal device credential identity changed");
    }
    return {
      ...profile,
      personProfileId: profile.authenticatedUserProfile.profileId,
    };
  }
  const authenticatedUserId = normalizeOptionalString(params.authResult.user);
  const rolesConfigured = isNamedOperatorRoleEnforcementEnabled(params.cfg);
  const openclawIdPrincipal =
    params.authResult.method === "trusted-proxy" ? params.authResult.openclawId : undefined;
  const accessPoliciesConfigured = hasGatewayOperatorAccessPolicies(params.cfg, {
    openclawIdPrincipal,
  });
  if (!authenticatedUserId) {
    const openclawIdOwner = openclawIdPrincipal?.kind === "owner";
    if (
      shouldUseGatewayOwnerProfile({
        role: "operator",
        authenticatedUserId,
        authMethod: params.authResult.method,
        rolesConfigured,
        openclawIdOwner,
      })
    ) {
      if (openclawIdOwner) {
        try {
          const linked = await resolveOpenClawIdOwnerProfile();
          assertCurrent();
          if (linked) {
            return await prepareHttpProfile(linked.profileId, linked.updatedAt, assertCurrent);
          }
        } catch (error) {
          assertCurrent();
          profileLog.warn(`linked owner profile resolution failed: ${formatForLog(error)}`);
        }
      }
      try {
        const displayName = await resolveHostAccountName();
        assertCurrent();
        const profile = await ensureCanonicalGatewayOwnerProfile(displayName, options);
        return await prepareHttpProfile(profile.id, profile.updatedAt, assertCurrent);
      } catch (error) {
        assertCurrent();
        profileLog.warn(`owner profile resolution failed: ${formatForLog(error)}`);
        return {};
      }
    }
    throw new Error("operator role policies require a verified durable user profile");
  }
  try {
    const syncGitHubIdentity = createAuthenticatedGitHubIdentitySync({
      authResult: params.authResult,
      authConfig: params.cfg.gateway?.auth,
      config: params.cfg,
      requestHeaders: params.req.headers,
      assertCurrent,
    });
    const member =
      params.authResult.method === "trusted-proxy" &&
      params.authResult.openclawId?.kind === "member"
        ? params.authResult.openclawId
        : undefined;
    const delegation = params.authResult.delegation;
    const profile = delegation
      ? await ensureCanonicalDelegatedUserProfile(
          { ...delegation.identity, defaultDisplayName: delegation.accountProfile?.name },
          options,
        )
      : member
        ? await ensureCanonicalUserProfileForOpenClawIdIdentity(
            { accountId: member.accountId },
            options,
          )
        : syncGitHubIdentity
          ? await syncGitHubIdentity()
          : params.authResult.tailscaleIdentity
            ? await ensureCanonicalUserProfileForTailscaleIdentity(
                params.authResult.tailscaleIdentity,
                options,
              )
            : await ensureCanonicalUserProfileForEmail(authenticatedUserId, options);
    const profileId = "profileId" in profile ? profile.profileId : profile.id;
    await syncTrustedProxyGitCoauthor({
      authConfig: params.cfg.gateway?.auth,
      authResult: params.authResult,
      headers: params.req.headers,
      profileId,
      assertCurrent,
    });
    const profileResult = await prepareHttpProfile(
      profileId,
      profile.updatedAt,
      assertCurrent,
      usesSharedSecretGatewayMethod(params.authResult.method) ? undefined : params.cfg,
      openclawIdPrincipal,
    );
    const prepared: AuthenticatedHttpUserProfile = {
      ...profileResult,
      ...(usesSharedSecretGatewayMethod(params.authResult.method)
        ? {}
        : { personProfileId: profileResult.authenticatedUserProfile.profileId }),
    };
    if (delegation) {
      const profileCurrent = prepared.hasCurrentProfileAuthority;
      return {
        ...prepared,
        hasCurrentProfileAuthority: () =>
          profileCurrent?.() !== false &&
          isGatewayDelegationCurrent(delegation, params.getRuntimeConfig?.() ?? getRuntimeConfig()),
      };
    }
    return prepared;
  } catch (error) {
    assertCurrent();
    if (
      params.authResult.delegation ||
      openclawIdPrincipal?.kind === "member" ||
      rolesConfigured ||
      Boolean(params.cfg.gateway?.openclawId?.enabled) ||
      accessPoliciesConfigured
    ) {
      throw error;
    }
    return {};
  }
}

async function prepareHttpProfile(
  profileId: string,
  updatedAt: number,
  assertCurrent: () => void,
  cfg?: OpenClawConfig,
  openclawIdPrincipal?: OpenClawIdTunnelPrincipal,
) {
  assertCurrent();
  if (cfg && hasGatewayOperatorAccessPolicies(cfg, { openclawIdPrincipal })) {
    (await prepareUserProfileCatalog()).release();
    assertCurrent();
  }
  const authority = await prepareUserProfileRoleAuthority(profileId);
  assertCurrent();
  if (!authority?.isCurrent()) {
    throw new Error("HTTP profile changed during acquisition. Retry the request.");
  }
  const display = authority.display;
  const member = operatorRoleSubject(authority).openclawIdMember;
  const hasCurrentProfileAuthority = () =>
    authority.isCurrent() && member === operatorRoleSubject(authority).openclawIdMember;
  const operatorRolePolicy = cfg
    ? openclawIdSubjectRolePolicy(openclawIdPrincipal, () =>
        resolveOperatorRolePolicyForAssignment(
          display.id,
          authority.role,
          cfg,
          authority.githubLogin ?? null,
          operatorRoleSubject(authority),
        ),
      )
    : undefined;
  const operatorAccessAuthority = cfg
    ? resolveGatewayOperatorAccessAuthority(profileId, cfg, { openclawIdPrincipal })
    : undefined;
  assertCurrent();
  if (!authority.isCurrent()) {
    throw new Error("HTTP profile changed during acquisition. Retry the request.");
  }
  return {
    ...projectHttpProfile(display, updatedAt, operatorRolePolicy, operatorAccessAuthority),
    ...(cfg ? { hasCurrentProfileAuthority } : {}),
    ...(cfg
      ? {
          preparedSessionProfile: {
            profileId: authority.profileId,
            aliases: new Set(authority.aliases),
            role: authority.role,
            githubLogin: authority.githubLogin,
            openclawIdAccountIds: authority.openclawIdAccountIds,
          },
        }
      : {}),
  };
}

export function resolveHttpProfile(
  profileId: string,
  cfg?: OpenClawConfig,
  openclawIdPrincipal?: OpenClawIdTunnelPrincipal,
) {
  const profile = captureResidentUserProfileAccess(profileId).assertCurrent();
  const display = projectUserProfileDisplay(profile);
  const operatorRolePolicy = cfg
    ? openclawIdSubjectRolePolicy(openclawIdPrincipal, () =>
        resolveOperatorRolePolicyForAssignment(
          profile.id,
          profile.role ?? null,
          cfg,
          profile.githubLogin ?? null,
          operatorRoleSubject(profile),
        ),
      )
    : undefined;
  const operatorAccessAuthority =
    cfg && openclawIdPrincipal?.kind !== "owner"
      ? resolveGatewayOperatorAccessAuthority(profileId, cfg, { openclawIdPrincipal })
      : undefined;
  return projectHttpProfile(
    display,
    profile.updated_at,
    operatorRolePolicy,
    operatorAccessAuthority,
  );
}

function projectHttpProfile(
  display: ReturnType<typeof projectUserProfileDisplay>,
  updatedAt: number,
  operatorRolePolicy: GatewayOperatorRoleDefinition | undefined,
  operatorAccessAuthority: GatewayOperatorAccessAuthority | null | undefined,
) {
  return {
    authenticatedUserProfile: {
      profileId: display.id,
      displayName: display.displayName,
      avatarRevision: display.avatarRevision,
      hasAvatar: display.hasAvatar,
      updatedAt,
    },
    ...(operatorRolePolicy ? { operatorRolePolicy } : {}),
    ...(operatorAccessAuthority !== undefined ? { operatorAccessAuthority } : {}),
  };
}

export function applyHttpOperatorRoleScopeCeiling(
  scopes: string[],
  auth: Pick<AuthenticatedHttpUserProfile, "operatorRolePolicy"> | undefined,
): string[] {
  const allowedScopes = auth?.operatorRolePolicy?.scopes;
  return allowedScopes ? intersectOperatorScopes(scopes, allowedScopes) : scopes;
}
