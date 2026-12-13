// HTTP cookie handoff and lifetime belong to the Gateway auth owner.
import type { IncomingMessage, ServerResponse } from "node:http";
import { getRuntimeConfig } from "../config/io.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { sha256Base64Url } from "../infra/crypto-digest.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { captureGatewayAuthPolicy } from "./auth-policy.js";
import type { ResolvedGatewayAuth } from "./auth-resolve.js";
import { authorizeWsControlUiGatewayConnect } from "./auth.js";
import { resolveControlUiPluginAuthCookieGrants } from "./control-ui-plugin-auth-cookie.js";
import {
  applyHttpOperatorRoleScopeCeiling,
  checkHttpCookieUserProfile,
  prepareHttpUserProfileCatalog,
} from "./http-auth-user-profile.js";
import { selectGatewayHttpAuthorization } from "./http-header-value.js";
import {
  bindHttpOperatorAccessAuthority,
  sendGatewayHttpAuthFailure,
} from "./http-operator-access.js";
import {
  getRemoteControlUiIngressContext,
  assertRemoteControlUiIngressCurrent,
  readGatewayIngressTransport,
  prepareGatewayIngressAttribution,
} from "./ingress-attribution.js";
import { prepareDeviceTokenBindingLookup } from "./openclaw-id/device-token-binding.js";
import { matchesVerifiedIdentity } from "./operator-identity-scopes.js";
import { normalizeOperatorScopeList } from "./operator-scopes.js";
import {
  preparePairedDeviceAccess,
  resolvePairedDeviceAccessGrant,
} from "./person-device-token.js";
import { hasGatewayDelegationClaim } from "./trusted-proxy-delegation.js";

const preparedCookieAccess = new WeakMap<
  IncomingMessage,
  {
    identity?: string | null;
    lookupPeer?: Awaited<ReturnType<typeof prepareDeviceTokenBindingLookup>>;
  }
>();

type ControlUiPluginCookieRequestParams = {
  requestPath: string;
  auth: ResolvedGatewayAuth;
  authGeneration: string | undefined;
};

export function resolveControlUiPluginAuthCookieGeneration(
  authGeneration: string | undefined,
  cfg: OpenClawConfig,
): string | undefined {
  return authGeneration
    ? sha256Base64Url(`${authGeneration}\0${captureGatewayAuthPolicy(cfg, null).generation}`)
    : undefined;
}

function readControlUiPluginCookieRequest(
  req: IncomingMessage,
  params: ControlUiPluginCookieRequestParams,
) {
  const ingress = getRemoteControlUiIngressContext(req);
  assertRemoteControlUiIngressCurrent(ingress);
  // Tunnel requests already have a device principal. Cookie handoffs must not
  // replace its current membership/role with a previously signed browser grant.
  if (readGatewayIngressTransport(req)?.kind === "openclaw-id-tunnel") {
    return null;
  }
  // WebSocket upgrades bypass this HTTP-only handoff and use
  // checkGatewayHttpRequestAuth directly in attachGatewayUpgradeHandler.
  // Explicit owner/staff credentials retain their own authority even when an
  // unrelated visitor cookie remains in the browser.
  const selected = selectGatewayHttpAuthorization(req);
  if (!selected.ok || selected.token || (req.method !== "GET" && req.method !== "HEAD")) {
    return null;
  }
  // Native plugins and the UI they serve share the Gateway's trusted in-process
  // boundary. Cross-site sandbox descendants need an ambient cookie, so this
  // handoff is read-only; mutations stay on explicit Gateway auth surfaces.
  const cfg = getRuntimeConfig();
  if (hasGatewayDelegationClaim(req, params.auth.trustedProxy?.userHeader)) {
    return null;
  }
  const grants = resolveControlUiPluginAuthCookieGrants(req, {
    requestPath: params.requestPath,
    generation: resolveControlUiPluginAuthCookieGeneration(params.authGeneration, cfg),
  });
  if (grants.length === 0) {
    return null;
  }
  const profileId = grants[0]?.profileId;
  if (grants.some((grant) => grant.profileId !== profileId)) {
    return null;
  }
  return { cfg, grants, profileId, auth: params.auth, authGeneration: params.authGeneration };
}

function resolveControlUiPluginCookieRequest(
  req: IncomingMessage,
  selected: ReturnType<typeof readControlUiPluginCookieRequest>,
) {
  if (!selected) {
    return null;
  }
  for (const grant of selected.grants) {
    const access = grant.pairedDeviceAccess;
    if (!access) {
      continue;
    }
    const current = resolvePairedDeviceAccessGrant(
      access,
      selected.authGeneration,
      preparedCookieAccess.get(req)?.lookupPeer,
    );
    if (!applyPairedDeviceCookieGrant(grant, current, selected.profileId)) {
      return null;
    }
  }
  return resolveControlUiPluginCookieIngress(req, selected);
}

function applyPairedDeviceCookieGrant(
  grant: ReturnType<typeof resolveControlUiPluginAuthCookieGrants>[number],
  current: ReturnType<typeof resolvePairedDeviceAccessGrant>,
  profileId: string | undefined,
): boolean {
  const access = grant.pairedDeviceAccess;
  if (!access || !current || (current.person && current.person.profileId !== profileId)) {
    return false;
  }
  grant.pairedDeviceAccess = {
    identity: access.identity,
    scopes: access.scopes,
    ...(current.person ? { authPolicy: current.person.authPolicy } : {}),
  };
  return true;
}

function resolveControlUiPluginCookieIngress(
  req: IncomingMessage,
  selected: NonNullable<ReturnType<typeof readControlUiPluginCookieRequest>>,
) {
  const { cfg, grants } = selected;
  const personalIngress = grants.some((grant) => grant.pairedDeviceAccess?.authPolicy)
    ? prepareGatewayIngressAttribution({
        req,
        trustedProxies: cfg.gateway?.trustedProxies,
        trustedProxy: selected.auth.trustedProxy,
        allowRealIpFallback: cfg.gateway?.allowRealIpFallback,
      })
    : undefined;
  return { ...selected, personalIngress };
}

export async function prepareControlUiPluginCookieRequest(
  req: IncomingMessage,
  params: ControlUiPluginCookieRequestParams & { res: ServerResponse },
) {
  const decoded = readControlUiPluginCookieRequest(req, params);
  if (!decoded) {
    return null;
  }
  const prepared: NonNullable<ReturnType<typeof preparedCookieAccess.get>> = {};
  preparedCookieAccess.set(req, prepared);
  if (decoded.grants.some((grant) => grant.pairedDeviceAccess)) {
    prepared.lookupPeer = await prepareDeviceTokenBindingLookup();
  }
  for (const grant of decoded.grants) {
    if (grant.pairedDeviceAccess) {
      const current = await preparePairedDeviceAccess(
        grant.pairedDeviceAccess,
        params.authGeneration,
        prepared.lookupPeer,
      );
      if (!applyPairedDeviceCookieGrant(grant, current, decoded.profileId)) {
        return null;
      }
    }
  }
  const selected = resolveControlUiPluginCookieIngress(req, decoded);
  if (selected?.personalIngress?.kind === "unattributable-proxy") {
    return null;
  }
  if (
    selected?.personalIngress?.kind === "tailscale-serve" ||
    selected?.personalIngress?.kind === "trusted-proxy"
  ) {
    const result = await authorizeWsControlUiGatewayConnect({
      auth: selected.auth,
      req,
      trustedProxies: selected.cfg.gateway?.trustedProxies,
      allowRealIpFallback: selected.cfg.gateway?.allowRealIpFallback,
      ingressAttribution: selected.personalIngress,
    });
    prepared.identity =
      result.ok && (result.method === "tailscale" || result.method === "trusted-proxy")
        ? (result.user ?? null)
        : null;
  }
  if (
    !getRemoteControlUiIngressContext(req) &&
    selected?.profileId &&
    !(await prepareHttpUserProfileCatalog(params.res))
  ) {
    return null;
  }
  return authorizeControlUiPluginCookieRequest(req, params);
}

export function authorizeControlUiPluginCookieRequest(
  req: IncomingMessage,
  params: ControlUiPluginCookieRequestParams & { res?: ServerResponse },
) {
  const selected = resolveControlUiPluginCookieRequest(
    req,
    readControlUiPluginCookieRequest(req, params),
  );
  if (!selected) {
    return null;
  }
  const { cfg, grants, profileId, personalIngress } = selected;
  if (personalIngress?.kind === "unattributable-proxy") {
    return null;
  }
  if (personalIngress?.kind === "tailscale-serve" || personalIngress?.kind === "trusted-proxy") {
    const identity = preparedCookieAccess.get(req)?.identity;
    if (
      !identity ||
      grants.some(
        (grant) =>
          grant.pairedDeviceAccess?.authPolicy &&
          (!grant.pairedDeviceAccess.authPolicy.verifiedIdentity ||
            !matchesVerifiedIdentity(
              grant.pairedDeviceAccess.authPolicy.verifiedIdentity,
              identity,
            )),
      )
    ) {
      return null;
    }
  }
  const ingress = getRemoteControlUiIngressContext(req);
  const principal = ingress?.resolvePrincipal();
  const profileAuth = principal
    ? {
        ok: true as const,
        profile: {
          authenticatedUserProfile: principal.authenticatedUserProfile,
          openclawIdPrincipal: principal.openclawIdPrincipal,
          operatorRolePolicy: principal.operatorRolePolicy,
          operatorRoleActor: principal.operatorRoleActor,
          operatorAccessAuthority: principal.operatorAccessAuthority,
        },
      }
    : checkHttpCookieUserProfile(cfg, profileId);
  if (!profileAuth.ok) {
    const unavailable = profileAuth.authResult.reason === "operator_access_unavailable";
    if (unavailable && !params.res) {
      throw new GatewayOperatorAccessUnavailableError();
    }
    if (params.res && (unavailable || profileAuth.authResult.reason === "operator_access_denied")) {
      sendGatewayHttpAuthFailure(params.res, profileAuth.authResult);
    }
    return null;
  }
  const authenticatedProfile = profileAuth.profile;
  if (
    grants.some((grant) => grant.pairedDeviceAccess?.authPolicy) &&
    authenticatedProfile.authenticatedUserProfile?.profileId !== profileId
  ) {
    return null;
  }
  for (const grant of grants) {
    grant.scopes =
      normalizeOperatorScopeList(
        applyHttpOperatorRoleScopeCeiling(grant.scopes, authenticatedProfile),
      ) ?? [];
  }
  if (
    params.res &&
    !bindHttpOperatorAccessAuthority(params.res, authenticatedProfile.operatorAccessAuthority)
  ) {
    return null;
  }
  return {
    requestAuth: {
      trustDeclaredOperatorScopes: false,
      controlUiPluginGrants: grants,
      ...authenticatedProfile,
    },
    // Route dispatch selects the candidate that owns the first matched gateway
    // route. Do not union scopes before that owner boundary is known.
    operatorScopes: [],
  };
}
