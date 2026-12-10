import type { OpenClawConfig } from "../config/types.openclaw.js";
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

/** One-shot CLI owners retain the grant while checking their original installation's state. */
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

/** The update owner must prove accepted native custody before using identity-only checks. */
export function resolveUpdateChannelOperatorAdminIdentityAuthority(
  cfg: OpenClawConfig,
  identity: UserChannelIdentity,
  stateOptions: OpenClawStateDatabaseOptions = {},
) {
  const prepared = resolveChannelOperatorIdentityFacts(cfg, identity, stateOptions);
  return prepared && captureLinkedOperatorAdminIdentity(cfg, prepared.linked, prepared.isCurrent);
}

function resolveChannelOperatorIdentityFacts(
  cfg: OpenClawConfig,
  identity: UserChannelIdentity,
  stateOptions: OpenClawStateDatabaseOptions,
) {
  if (
    !isNamedOperatorRoleEnforcementEnabled(cfg) &&
    !(cfg.gateway?.openclawId?.enabled && cfg.gateway.roles) &&
    !cfg.gateway?.auth?.identityScopes
  ) {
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

/** As on a socket: the verified login's identity scopes, capped by role; else the role's scopes. */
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
    current &&=
      isIdentityCurrent(currentCfg) &&
      roleScopesAllow({
        role: "operator",
        requestedScopes: scopes,
        allowedScopes: resolveLinkedOperatorPolicy(currentCfg, linked).scopes,
      }) &&
      resolveOperatorRolePolicyForAssignment(
        linked.profileId,
        linked.role,
        currentCfg,
        linked.githubLogin ?? null,
        operatorRoleSubject(linked),
      )?.accessPolicyPlugin === requiredPlugin;
    return current;
  };
  return isCurrent(cfg) ? { profileId: linked.profileId, isCurrent } : undefined;
}

function captureLinkedOperatorAdmin(
  cfg: OpenClawConfig,
  linked: UserChannelIdentityAuthorityFacts,
  isIdentityCurrent: (cfg?: OpenClawConfig) => boolean,
  requireAdmin = true,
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
      // A required access-policy plugin that is missing or still starting refuses this turn,
      // but the person can retry: it is not a decision about them.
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

/** A linked sender whose role or access refuses them; their turn never starts. */
export type ChannelOperatorDenial = Readonly<{
  state: "denied";
  refusal: Extract<
    OperatorRefusalCause,
    "access-ended" | "access-check-unavailable" | "role-denies"
  >;
}>;

/** No operator profile binds this sender: roles are off, or the sender has no link. */
const UNLINKED = Object.freeze({ state: "unlinked" as const });

async function prepareChannelOperatorIdentity(
  cfg: OpenClawConfig,
  input: UserChannelIdentity | UserChannelAuthorizationReference | ResolvedChannelOperatorIdentity,
  stateOptions: OpenClawStateDatabaseOptions,
  requireAdmin: boolean,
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
  // An admitted ingress carries even an absent result; never reread an unlinked sender.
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
  const captured = captureLinkedOperatorAdmin(cfg, linked, prepared.isCurrent, requireAdmin);
  // An admin query answers only "admin or not". For the turn's ceiling, a role that applies to
  // this link and refuses it is a decision, never the absence of a link.
  if (requireAdmin) {
    if (!captured || typeof captured === "string") {
      return UNLINKED;
    }
  } else if (!captured || typeof captured === "string" || role?.modelPolicy?.allow?.length === 0) {
    // No role applies and no identity grant: the link carries no ceiling, as before.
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

/** Personal operator scope is independent from command-owner/admin status. */
export function prepareChannelOperatorAuthority(
  cfg: OpenClawConfig,
  input: UserChannelIdentity | UserChannelAuthorizationReference | ResolvedChannelOperatorIdentity,
  stateOptions: OpenClawStateDatabaseOptions = {},
) {
  return prepareChannelOperatorIdentity(cfg, input, stateOptions, false);
}

/** Only a linked admin; any other sender is not an admin. */
export async function prepareChannelOperatorAdmin(
  cfg: OpenClawConfig,
  input: UserChannelIdentity | UserChannelAuthorizationReference | ResolvedChannelOperatorIdentity,
  stateOptions: OpenClawStateDatabaseOptions = {},
) {
  const link = await prepareChannelOperatorIdentity(cfg, input, stateOptions, true);
  return link.state === "linked" ? link : undefined;
}
