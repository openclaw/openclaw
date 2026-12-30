import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { GatewayAccessGrantRef } from "../plugins/gateway-access-policy.types.js";
import { resolveAccountEntry } from "../routing/account-lookup.js";
import { intersectOperatorScopes, roleScopesAllow } from "../shared/operator-scope-compat.js";
import type { OpenClawStateDatabaseOptions } from "../state/openclaw-state-db-contract.js";
import { parseUserChannelAuthorizationReference } from "../state/user-channel-authorization-reference.js";
import {
  resolveUserChannelAuthorizationPolicy,
  resolveUserChannelIdentity,
} from "../state/user-channel-identities.js";
import {
  authorizeCanonicalUserChannelIdentity,
  prepareUserChannelIdentityAuthority,
} from "../state/user-channel-identity-operations.js";
import type {
  UserChannelAuthorizationReference,
  UserChannelIdentity,
  UserChannelIdentityAuthorityFacts,
} from "../state/user-profiles.types.js";
import {
  GatewayOperatorAccessDeniedError,
  hasCurrentGatewayOperatorAccess,
  resolvePreparedGatewayOperatorAccessAuthority,
} from "./operator-access-policy.js";
import { resolveIdentityOperatorScopes } from "./operator-identity-scopes.js";
import type { OperatorRefusalCause } from "./operator-refusal.js";
import {
  isNamedOperatorRoleEnforcementEnabled,
  isOperatorRoleEnforcedFor,
  operatorRoleSubject,
} from "./operator-role-enforcement.js";
import {
  resolveOperatorRolePolicyForAssignment,
  resolveOperatorRoleSelection,
} from "./operator-role-policy.js";

export async function resolveLinkedRoleDmAccess(
  cfg: OpenClawConfig,
  identity: UserChannelIdentity,
): Promise<boolean | undefined> {
  if (identity.channelId !== "discord") {
    return undefined;
  }
  const channel = cfg.channels?.discord;
  const account = resolveAccountEntry(channel?.accounts, identity.accountId);
  const roles = account?.dmAllowRoles;
  if (!account || !roles?.length) {
    return undefined;
  }
  const policy = account.dmPolicy ?? channel?.dmPolicy ?? "pairing";
  if (
    channel?.enabled === false ||
    account.enabled === false ||
    (account.dm?.enabled ?? channel?.dm?.enabled) === false ||
    (policy !== "pairing" && policy !== "allowlist")
  ) {
    return false;
  }
  const prepared = await prepareUserChannelIdentityAuthority(identity);
  if (!prepared) {
    return false;
  }
  const { linked, isCurrent } = prepared;
  const { effectiveRole } = resolveOperatorRoleSelection(
    linked.profileId,
    linked.role,
    cfg,
    linked.githubLogin ?? null,
    operatorRoleSubject(linked),
  );
  if (!effectiveRole || !roles.includes(effectiveRole)) {
    return false;
  }
  const access = captureLinkedOperatorAdmin(cfg, linked, isCurrent, false);
  return typeof access === "object" && access.authority.isCurrent(cfg);
}

export function resolveChannelOperatorAdminAuthority(
  cfg: OpenClawConfig,
  identity: UserChannelIdentity,
  stateOptions: OpenClawStateDatabaseOptions = {},
) {
  const prepared = resolveChannelOperatorIdentityFacts(cfg, identity, stateOptions);
  const captured = prepared
    ? captureLinkedOperatorAdmin(cfg, prepared.linked, prepared.isCurrent)
    : undefined;
  return typeof captured === "object" ? captured.authority : undefined;
}

export function resolveUpdateChannelOperatorAdminIdentityAuthority(
  cfg: OpenClawConfig,
  identity: UserChannelIdentity,
  stateOptions: OpenClawStateDatabaseOptions = {},
) {
  const prepared = resolveChannelOperatorIdentityFacts(cfg, identity, stateOptions);
  return prepared && captureLinkedOperatorAdminIdentity(cfg, prepared.linked, prepared.isCurrent);
}

/** Whether Gateway admission can resolve a recorded channel requester to an operator identity. */
export function canResolveChannelOperatorIdentity(cfg: OpenClawConfig): boolean {
  return Boolean(
    isNamedOperatorRoleEnforcementEnabled(cfg) ||
    (cfg.gateway?.openclawId?.enabled && cfg.gateway.roles) ||
    cfg.gateway?.auth?.identityScopes,
  );
}

function resolveChannelOperatorIdentityFacts(
  cfg: OpenClawConfig,
  identity: UserChannelIdentity,
  stateOptions: OpenClawStateDatabaseOptions,
) {
  if (!canResolveChannelOperatorIdentity(cfg)) {
    return undefined;
  }
  const capturedIdentity = { ...identity };
  const linked = resolveUserChannelIdentity(capturedIdentity, stateOptions);
  if (!linked) {
    return undefined;
  }
  return {
    linked,
    isCurrent: (currentCfg = cfg) => {
      const current = resolveUserChannelIdentity(capturedIdentity, stateOptions);
      const usesGithubAssignment =
        isOperatorRoleEnforcedFor(currentCfg, operatorRoleSubject(linked)) &&
        Object.keys(currentCfg.gateway?.roles?.assignments?.byGithubLogin ?? {}).length > 0 &&
        resolveOperatorRoleSelection(
          linked.profileId,
          linked.role,
          currentCfg,
          linked.githubLogin ?? null,
          operatorRoleSubject(linked),
        ).roleSource !== "assigned";
      return (
        current !== undefined &&
        current.profileId === linked.profileId &&
        current.role === linked.role &&
        (!usesGithubAssignment || current.githubLogin === linked.githubLogin) &&
        linked.emails.every((email) => current.emails.includes(email)) &&
        linked.loginIdentities.every((login) => current.loginIdentities.includes(login))
      );
    },
  };
}

function resolveLinkedOperatorPolicy(
  cfg: OpenClawConfig,
  linked: UserChannelIdentityAuthorityFacts,
) {
  const role = resolveOperatorRolePolicyForAssignment(
    linked.profileId,
    linked.role,
    cfg,
    linked.githubLogin ?? null,
    operatorRoleSubject(linked),
  );
  const identity = [
    ...new Set(
      linked.loginIdentities.flatMap((login) =>
        resolveIdentityOperatorScopes(login, cfg.gateway?.auth?.identityScopes),
      ),
    ),
  ];
  return {
    role,
    scopes: identity.length
      ? intersectOperatorScopes(identity, role?.scopes ?? identity)
      : (role?.scopes ?? []),
  };
}

function captureLinkedOperatorAdminIdentity(
  cfg: OpenClawConfig,
  linked: UserChannelIdentityAuthorityFacts,
  isIdentityCurrent: (cfg?: OpenClawConfig) => boolean,
  requireAdmin = true,
) {
  const { role, scopes } = resolveLinkedOperatorPolicy(cfg, linked);
  if (!scopes.length || (requireAdmin && !scopes.includes("operator.admin"))) {
    return undefined;
  }
  const requiredPlugin = role?.accessPolicyPlugin;
  let current = true;
  const isCurrent = (currentCfg: OpenClawConfig) => {
    if (!current || !isIdentityCurrent(currentCfg)) {
      current = false;
      return false;
    }
    const policy = resolveLinkedOperatorPolicy(currentCfg, linked);
    current =
      roleScopesAllow({
        role: "operator",
        requestedScopes: scopes,
        allowedScopes: policy.scopes,
      }) && policy.role?.accessPolicyPlugin === requiredPlugin;
    return current;
  };
  return isCurrent(cfg) ? { profileId: linked.profileId, isCurrent } : undefined;
}

function captureLinkedOperatorAdmin(
  cfg: OpenClawConfig,
  linked: UserChannelIdentityAuthorityFacts,
  isIdentityCurrent: (cfg?: OpenClawConfig) => boolean,
  requireAdmin = true,
  grant?: GatewayAccessGrantRef,
) {
  const identity = captureLinkedOperatorAdminIdentity(cfg, linked, isIdentityCurrent, requireAdmin);
  if (!identity) {
    return undefined;
  }
  try {
    const access = resolvePreparedGatewayOperatorAccessAuthority(
      {
        ...linked,
        githubLogin: linked.githubLogin ?? null,
        isCurrent: () => isIdentityCurrent(cfg),
      },
      cfg,
      { grant },
    );
    let current = true;
    const isCurrent = (currentCfg: OpenClawConfig) => {
      current &&= identity.isCurrent(currentCfg) && hasCurrentGatewayOperatorAccess(access);
      return current;
    };
    return isCurrent(cfg)
      ? {
          authority: {
            profileId: linked.profileId,
            isCurrent,
            ...(access ? { signal: access.signal } : {}),
          },
          grant: access === null ? null : access.gatewayAccessGrant,
        }
      : undefined;
  } catch (error) {
    if (error instanceof GatewayOperatorAccessDeniedError) {
      return error.accessCause === "policy-unavailable"
        ? ("access-check-unavailable" as const)
        : undefined;
    }
    throw error;
  }
}

export type ResolvedChannelOperatorIdentity = {
  identity: UserChannelIdentity;
  prepared: Awaited<ReturnType<typeof prepareUserChannelIdentityAuthority>>;
};

export type ChannelOperatorDenial = Readonly<{
  state: "denied";
  refusal: Extract<
    OperatorRefusalCause,
    "access-ended" | "access-check-unavailable" | "role-denies"
  >;
}>;

const UNLINKED = Object.freeze({ state: "unlinked" as const });

async function prepareChannelOperatorIdentity(
  cfg: OpenClawConfig,
  input: UserChannelIdentity | UserChannelAuthorizationReference | ResolvedChannelOperatorIdentity,
  stateOptions: OpenClawStateDatabaseOptions,
  requireAdmin: boolean,
  grant?: GatewayAccessGrantRef,
) {
  if (
    !isNamedOperatorRoleEnforcementEnabled(cfg) &&
    !(cfg.gateway?.openclawId?.enabled && cfg.gateway.roles) &&
    !cfg.gateway?.auth?.identityScopes
  ) {
    return UNLINKED;
  }
  const identity = "identity" in input ? input.identity : input;
  const policy = resolveUserChannelAuthorizationPolicy(cfg.gateway);
  const reference =
    "version" in identity ? parseUserChannelAuthorizationReference(identity) : undefined;
  if ("version" in identity && !reference) {
    return UNLINKED;
  }
  const prepared =
    "identity" in input
      ? input.prepared
      : await prepareUserChannelIdentityAuthority(
          "version" in identity ? { authorizationId: identity.id, policy } : identity,
          stateOptions,
        );
  if (!prepared) {
    return UNLINKED;
  }
  const linked = prepared.linked;
  const { role, scopes } = resolveLinkedOperatorPolicy(cfg, linked);
  const captured = captureLinkedOperatorAdmin(cfg, linked, prepared.isCurrent, requireAdmin, grant);
  if (requireAdmin) {
    if (!captured || typeof captured === "string") {
      return UNLINKED;
    }
  } else if (!captured || typeof captured === "string" || role?.modelPolicy?.allow?.length === 0) {
    if (!role && !scopes.length) {
      return UNLINKED;
    }
    return {
      state: "denied",
      refusal:
        typeof captured === "string"
          ? captured
          : captured || !scopes.length
            ? "role-denies"
            : "access-ended",
    } satisfies ChannelOperatorDenial;
  }
  const original = prepared.linked.authorization;
  const assertCurrent = () => {
    if (!captured.authority.isCurrent(cfg)) {
      throw new GatewayOperatorAccessDeniedError();
    }
  };
  const recoveryReference =
    original?.reference ??
    (!("version" in identity) && captured.grant !== undefined
      ? await authorizeCanonicalUserChannelIdentity(
          {
            action: "authorize",
            identity,
            profileId: prepared.linked.profileId,
            policy,
            grant: captured.grant,
          },
          { ...stateOptions, assertCurrent },
        )
      : undefined);
  assertCurrent();
  return {
    state: "linked" as const,
    ...captured.authority,
    recoveryReference,
    operatorProfile: {
      profileId: prepared.linked.profileId,
      canonicalIdentity: { profileId: prepared.linked.profileId },
      assignedRole: prepared.linked.role,
      openclawIdAccountIds: prepared.linked.openclawIdAccountIds,
      githubLogin: prepared.linked.githubLogin ?? null,
      scopes,
      gatewayAccessGrant: captured.grant,
    },
  };
}

export function prepareChannelOperatorAuthority(
  cfg: OpenClawConfig,
  input: UserChannelIdentity | UserChannelAuthorizationReference | ResolvedChannelOperatorIdentity,
  stateOptions: OpenClawStateDatabaseOptions = {},
  grant?: GatewayAccessGrantRef,
) {
  return prepareChannelOperatorIdentity(cfg, input, stateOptions, false, grant);
}

export async function prepareChannelOperatorAdmin(
  cfg: OpenClawConfig,
  input: UserChannelIdentity | UserChannelAuthorizationReference | ResolvedChannelOperatorIdentity,
  stateOptions: OpenClawStateDatabaseOptions = {},
) {
  const link = await prepareChannelOperatorIdentity(cfg, input, stateOptions, true);
  return link.state === "linked" ? link : undefined;
}
