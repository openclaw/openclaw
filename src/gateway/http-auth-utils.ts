import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { normalizeTrimmedStringList } from "@openclaw/normalization-core/string-normalization";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { getRuntimeConfig } from "../config/io.js";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isPersonDeviceAuthToken } from "../infra/device-pairing-token-utils.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import {
  AUTH_RATE_LIMIT_SCOPE_DEVICE_TOKEN,
  AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET,
  buildRateLimitIdentityKey,
} from "./auth-rate-limit.js";
import {
  authorizeControlUiReadHttpGatewayConnect,
  authorizeHttpBrowserOrigin,
  authorizeHttpGatewayConnect,
  type GatewayAuthResult,
  type ResolvedGatewayAuth,
} from "./auth.js";
import type { ControlUiPluginFrameGrantAck } from "./control-ui-contract.js";
import { setControlUiPluginAuthCookie } from "./control-ui-plugin-auth-cookie.js";
import {
  listControlUiPluginTabAuthGrants,
  type ControlUiPluginTabAuthGrant,
} from "./control-ui-plugin-tabs.js";
import {
  prepareControlUiPluginCookieRequest,
  resolveControlUiPluginAuthCookieGeneration,
} from "./http-auth-plugin-cookie.js";
import {
  applyHttpOperatorRoleScopeCeiling,
  checkAuthenticatedHttpUserProfile,
  type AuthenticatedHttpUserProfile,
  usesSharedSecretGatewayMethod,
} from "./http-auth-user-profile.js";
import {
  GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_HEADER,
  GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_VALUE,
} from "./http-authorization-contract.js";
import {
  sendGatewayAuthFailure,
  sendMissingScopeForbidden,
  sendJson,
  sendUnauthorized,
} from "./http-common.js";
import { getHeader, selectGatewayHttpAuthorization } from "./http-header-value.js";
import {
  bindHttpOperatorAccessAuthority,
  sendGatewayHttpAuthFailure,
} from "./http-operator-access.js";
import {
  verifyHttpOperatorDeviceToken,
  type HttpOperatorDeviceToken,
} from "./http-operator-device-token.js";
import {
  bindHttpResponseAuthority,
  type GatewayHttpRequestAuthOptions,
} from "./http-request-authority.js";
import {
  assertRemoteControlUiIngressCurrent,
  getRemoteControlUiIngressContext,
  isOpenClawIdBrowserChannelRequest,
  prepareGatewayIngressAttribution,
  readPreparedGatewayIngressAttribution,
  PROXY_ATTRIBUTION_REQUIRED_REASON,
} from "./ingress-attribution.js";
import {
  ADMIN_SCOPE,
  CLI_DEFAULT_OPERATOR_SCOPES,
  authorizeOperatorScopesForMethod,
} from "./method-scopes.js";
import { hasCurrentGatewayOperatorAccess } from "./operator-access-policy.js";
import { matchesVerifiedIdentity } from "./operator-identity-scopes.js";
import { resolveBrowserOriginPolicy } from "./origin-check.js";
import { withSerializedCredentialFallbackAttempt } from "./rate-limit-attempt-serialization.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
import {
  GATEWAY_DELEGATION_DENIED,
  hasGatewayDelegationClaim,
} from "./trusted-proxy-delegation.js";

export { getHeader } from "./http-header-value.js";

export type AuthorizedGatewayHttpRequest = AuthenticatedHttpUserProfile & {
  authMethod?: GatewayAuthResult["method"];
  user?: string;
  trustDeclaredOperatorScopes: boolean;
  deviceOperatorScopes?: string[];
  operatorDeviceTokenIdentity?: HttpOperatorDeviceToken["identity"];
  hasCurrentClientAuthority?: () => boolean;
  controlUiPluginGrants?: ControlUiPluginTabAuthGrant[];
  controlUiPluginGrant?: ControlUiPluginTabAuthGrant;
};
export type GatewayHttpRequestAuthCheckResult =
  | {
      ok: true;
      requestAuth: AuthorizedGatewayHttpRequest;
    }
  | {
      ok: false;
      authResult: GatewayAuthResult;
      dedicatedAuthorizationRejected?: boolean;
    };

type GatewayHttpRequestAuthParams = GatewayHttpRequestAuthOptions & {
  req: IncomingMessage;
  res: ServerResponse;
};

type GatewayHttpRequestAuthCheckParams = Omit<GatewayHttpRequestAuthParams, "res"> & {
  res?: ServerResponse;
};
export type AuthorizedControlUiReadRequest = AuthenticatedHttpUserProfile & {
  authMethod: NonNullable<GatewayAuthResult["method"]>;
  operatorScopes: string[];
};

type ControlUiReadAuthParams = Omit<GatewayHttpRequestAuthParams, "auth"> & {
  auth?: ResolvedGatewayAuth;
  allowQueryToken?: boolean;
  replyOnFailure?: boolean;
  requiredOperatorMethod?: string;
  allowTailscalePresentationRead?: boolean;
  resolveDeviceLogin?: (identity: HttpOperatorDeviceToken["identity"]) => string | undefined;
  onPluginFrameGrants?: (grants: readonly ControlUiPluginFrameGrantAck[]) => void;
};

export function resolveHttpBrowserOriginPolicy(
  req: IncomingMessage,
  cfg = getRuntimeConfig(),
): NonNullable<Parameters<typeof authorizeHttpGatewayConnect>[0]["browserOriginPolicy"]> {
  return resolveBrowserOriginPolicy({ req, cfg });
}

function readControlUiQueryToken(req: IncomingMessage): string | undefined {
  if (!req.url) {
    return undefined;
  }
  try {
    return normalizeOptionalString(new URL(req.url, "http://localhost").searchParams.get("token"));
  } catch {
    return undefined;
  }
}

function resolveControlUiReadOperatorScopes(
  req: IncomingMessage,
  authResult: GatewayAuthResult,
  deviceScopes: string[] | undefined,
  authenticatedRequest?: Pick<AuthorizedGatewayHttpRequest, "operatorRolePolicy">,
): string[] {
  const authMethod = authResult.method ?? "none";
  if (authMethod === "remote-ingress") {
    return getRemoteControlUiIngressContext(req)?.resolvePrincipal().scopes ?? [];
  }
  if (authMethod === "device-token") {
    return applyHttpOperatorRoleScopeCeiling(deviceScopes ?? [], authenticatedRequest);
  }
  if (authMethod === "trusted-proxy" || authMethod === "tailscale") {
    const scopes = resolveTrustedHttpOperatorScopes(req, {
      trustDeclaredOperatorScopes: true,
      ...authenticatedRequest,
    });
    return authResult.openclawId || authResult.delegation
      ? scopes
      : intersectOperatorScopes(["operator.sessions.read"], scopes);
  }
  return authMethod === "bootstrap-token" ? [] : [...CLI_DEFAULT_OPERATOR_SCOPES];
}

type HttpOperatorCredentialResult = {
  authResult: GatewayAuthResult;
  authGeneration?: string;
  deviceToken?: HttpOperatorDeviceToken;
};

async function checkHttpOperatorCredentials(
  params: Omit<GatewayHttpRequestAuthParams, "res"> & {
    token: string | undefined;
    requiredDeviceScopes?: readonly string[];
    usesQueryToken?: boolean;
  },
  authorizeConnect: typeof authorizeHttpGatewayConnect,
): Promise<HttpOperatorCredentialResult> {
  const { auth, token } = params;
  const remoteIngress = getRemoteControlUiIngressContext(params.req);
  const delegationClaim = hasGatewayDelegationClaim(params.req, auth.trustedProxy?.userHeader);
  if (delegationClaim && (remoteIngress || auth.mode !== "trusted-proxy")) {
    return { authResult: { ok: false, reason: GATEWAY_DELEGATION_DENIED } };
  }
  if (remoteIngress) {
    assertRemoteControlUiIngressCurrent(remoteIngress);
    return {
      authResult: token
        ? { ok: false, reason: "unauthorized" }
        : { ok: true, method: "remote-ingress" },
      authGeneration: resolveSharedGatewaySessionGeneration(auth, params.trustedProxies),
    };
  }
  const ingressAttribution = prepareGatewayIngressAttribution({
    req: params.req,
    trustedProxies: params.trustedProxies,
    trustedProxy: auth.trustedProxy,
    allowRealIpFallback: params.allowRealIpFallback,
  });
  if (ingressAttribution.kind === "unattributable-proxy") {
    return { authResult: { ok: false, reason: ingressAttribution.reason } };
  }
  const browserOriginPolicy = resolveHttpBrowserOriginPolicy(params.req, params.cfg);
  const clientIp = ingressAttribution.rateLimit.subject.key;
  const personalCredential = isPersonDeviceAuthToken(token);
  const canUseDeviceTokenFallback =
    Boolean(token) &&
    (auth.mode !== "trusted-proxy" || personalCredential) &&
    auth.mode !== "none" &&
    ingressAttribution.kind !== "openclaw-id-tunnel";
  const queryKey =
    params.usesQueryToken && ingressAttribution.kind === "direct-local" && auth.mode !== "none"
      ? buildRateLimitIdentityKey(
          browserOriginPolicy.fetchSite === "same-origin"
            ? "control-ui-url-same-origin"
            : "control-ui-url",
          clientIp,
        )
      : undefined;
  const limiter = params.rateLimiter;
  const recordCredentialFailure = async (scope: string) => {
    if (queryKey) {
      limiter?.recordFailure(clientIp, scope);
    } else {
      await limiter?.recordFailureAndDelay(clientIp, scope);
    }
  };
  const verify = async (): Promise<HttpOperatorCredentialResult> => {
    const authResult = await authorizeConnect({
      auth,
      connectAuth: token ? { token, password: token } : null,
      req: params.req,
      browserOriginPolicy,
      trustedProxies: params.trustedProxies,
      allowRealIpFallback: params.allowRealIpFallback,
      rateLimiter: limiter,
      clientIp,
      rateLimitScope: AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET,
      deferRateLimitFailure: canUseDeviceTokenFallback || Boolean(queryKey),
    });
    const authGeneration = resolveSharedGatewaySessionGeneration(auth, params.trustedProxies);
    let resolvedAuthResult = authResult;
    let deviceToken: HttpOperatorDeviceToken | undefined;
    const personalProxyCredential =
      personalCredential &&
      authResult.ok &&
      authResult.method === "trusted-proxy" &&
      !authResult.openclawId &&
      !authResult.delegation;
    if (
      (!authResult.ok || personalProxyCredential) &&
      (auth.mode !== "trusted-proxy" || personalProxyCredential) &&
      authResult.reason !== PROXY_ATTRIBUTION_REQUIRED_REASON &&
      authResult.reason !== "origin_not_allowed" &&
      !delegationClaim &&
      canUseDeviceTokenFallback &&
      token
    ) {
      const originFailure = personalCredential
        ? authorizeHttpBrowserOrigin({
            authSurface: "http",
            browserOriginPolicy,
            isLocalClient: ingressAttribution.kind === "direct-local",
            reason: "origin_not_allowed",
          })
        : null;
      if (originFailure) {
        return { authResult: originFailure, authGeneration };
      }
      const recordSharedSecretFailure = async () => {
        if (authResult.reason === "token_mismatch" || authResult.reason === "password_mismatch") {
          await recordCredentialFailure(AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET);
        }
      };
      const deviceRateCheck = limiter?.check(clientIp, AUTH_RATE_LIMIT_SCOPE_DEVICE_TOKEN);
      if (deviceRateCheck && !deviceRateCheck.allowed) {
        await recordSharedSecretFailure();
        resolvedAuthResult = {
          ok: false,
          reason: "rate_limited",
          rateLimited: true,
          retryAfterMs: deviceRateCheck.retryAfterMs,
        };
      } else {
        const tailscaleIdentity =
          personalCredential && ingressAttribution.kind === "tailscale-serve"
            ? await ingressAttribution.verifyIdentity()
            : undefined;
        const verified = await verifyHttpOperatorDeviceToken(
          token,
          authGeneration,
          params.requiredDeviceScopes,
          personalProxyCredential
            ? (authResult.user ?? "")
            : tailscaleIdentity === null
              ? ""
              : tailscaleIdentity?.login,
        );
        if (verified) {
          if (verified.person && getHeader(params.req, "x-openclaw-scopes") !== undefined) {
            verified.scopes = intersectOperatorScopes(
              verified.scopes,
              resolveTrustedHttpOperatorScopes(params.req, { trustDeclaredOperatorScopes: true }),
            );
          }
          deviceToken = verified;
          limiter?.reset(clientIp, AUTH_RATE_LIMIT_SCOPE_DEVICE_TOKEN);
          resolvedAuthResult = {
            ok: true,
            method: "device-token",
            ...(verified.person
              ? {
                  user: verified.person.authPolicy.verifiedIdentity,
                  deviceTokenPerson: verified.person,
                }
              : {}),
          };
        } else {
          if (personalProxyCredential) {
            resolvedAuthResult = { ok: false, reason: "device_token_mismatch" };
          }
          await recordSharedSecretFailure();
          await recordCredentialFailure(AUTH_RATE_LIMIT_SCOPE_DEVICE_TOKEN);
        }
      }
    }
    return {
      authResult: resolvedAuthResult,
      authGeneration,
      ...(deviceToken ? { deviceToken } : {}),
    };
  };

  const checkCredentials = () =>
    canUseDeviceTokenFallback && limiter
      ? withSerializedCredentialFallbackAttempt({ limiter, ip: clientIp, run: verify })
      : verify();
  if (!queryKey || !params.rateLimiter) {
    return await checkCredentials();
  }
  const queryLimiter = params.rateLimiter;
  return await withSerializedCredentialFallbackAttempt({
    limiter: queryLimiter,
    ip: queryKey,
    run: async () => {
      const scope = "control-ui-url-credential";
      const budget = queryLimiter.check(queryKey, scope);
      if (!budget.allowed) {
        return {
          authResult: {
            ok: false,
            reason: "rate_limited",
            rateLimited: true,
            retryAfterMs: budget.retryAfterMs,
          },
        };
      }
      const result = await checkCredentials();
      if (result.authResult.ok) {
        queryLimiter.reset(queryKey, scope);
      } else if (
        result.authResult.reason === "token_mismatch" ||
        result.authResult.reason === "password_mismatch"
      ) {
        queryLimiter.recordFailure(queryKey, scope);
        if (!canUseDeviceTokenFallback) {
          queryLimiter.recordFailure(clientIp, AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET);
        }
      }
      return result;
    },
  });
}

function acknowledgeGatewayHttpAuthorization(
  res: ServerResponse | undefined,
  dedicated: boolean,
  method: GatewayAuthResult["method"],
) {
  if (dedicated && (method === "token" || method === "password" || method === "device-token")) {
    res?.setHeader(
      GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_HEADER,
      GATEWAY_HTTP_AUTHORIZATION_ACCEPTED_VALUE,
    );
  }
}

export async function authorizeControlUiReadRequestOrReply(
  params: ControlUiReadAuthParams,
): Promise<AuthorizedControlUiReadRequest | null> {
  const selected = selectGatewayHttpAuthorization(params.req);
  if (!selected.ok) {
    if (params.replyOnFailure !== false) {
      sendGatewayAuthFailure(params.res, selected);
    }
    return null;
  }
  const auth = params.getResolvedAuth?.() ?? params.auth;
  const cfg = params.cfg ?? getRuntimeConfig();
  if (!auth) {
    if (getRemoteControlUiIngressContext(params.req)) {
      sendUnauthorized(params.res);
      return null;
    }
    params.onPluginFrameGrants?.([]);
    return { authMethod: "none", operatorScopes: [...CLI_DEFAULT_OPERATOR_SCOPES] };
  }
  const bearer = selected.token;
  const token =
    bearer ?? (params.allowQueryToken ? readControlUiQueryToken(params.req) : undefined);
  const { authResult, authGeneration, deviceToken } = await checkHttpOperatorCredentials(
    {
      ...params,
      cfg,
      auth,
      token,
      usesQueryToken: Boolean(token && !bearer),
      rateLimiter: token ? params.rateLimiter : undefined,
    },
    authorizeControlUiReadHttpGatewayConnect,
  );
  const expectedLogin =
    deviceToken &&
    !deviceToken.person &&
    auth.allowTailscale &&
    readPreparedGatewayIngressAttribution(params.req)?.kind === "tailscale-serve"
      ? params.resolveDeviceLogin?.(deviceToken.identity)
      : undefined;
  const profileIdentity = expectedLogin
    ? await authorizeControlUiReadHttpGatewayConnect({
        auth,
        req: params.req,
        browserOriginPolicy: resolveHttpBrowserOriginPolicy(params.req, cfg),
      })
    : authResult;
  if (
    !profileIdentity.ok ||
    (expectedLogin && !matchesVerifiedIdentity(expectedLogin, profileIdentity.user ?? ""))
  ) {
    if (params.replyOnFailure !== false) {
      sendGatewayAuthFailure(
        params.res,
        profileIdentity.ok ? { ok: false, reason: "device_token_mismatch" } : profileIdentity,
        selected.dedicated,
      );
    }
    return null;
  }
  const profileAuth = await checkAuthenticatedHttpUserProfile({
    authResult: profileIdentity,
    cfg,
    getRuntimeConfig: params.getRuntimeConfig,
    req: params.req,
    res: params.res,
  });
  if (!profileAuth.ok) {
    if (params.replyOnFailure !== false) {
      sendGatewayHttpAuthFailure(params.res, profileAuth.authResult);
    }
    return null;
  }
  const authenticatedProfile = profileAuth.profile;
  if (
    !bindHttpOperatorAccessAuthority(
      params.res,
      authenticatedProfile.operatorAccessAuthority,
      params.replyOnFailure,
    )
  ) {
    return null;
  }
  const authMethod = authResult.method ?? "none";
  const operatorScopes = resolveControlUiReadOperatorScopes(
    params.req,
    authResult,
    deviceToken?.scopes,
    authenticatedProfile,
  );
  const scopeAuth = authorizeOperatorScopesForMethod(
    authMethod === "tailscale" && params.allowTailscalePresentationRead
      ? "users.self"
      : (params.requiredOperatorMethod ?? "assistant.media.get"),
    operatorScopes,
  );
  if (!scopeAuth.allowed) {
    if (params.replyOnFailure !== false) {
      sendMissingScopeForbidden(params.res, scopeAuth.missingScope);
    }
    return null;
  }
  acknowledgeGatewayHttpAuthorization(params.res, selected.dedicated, authMethod);
  const requestAuth = {
    authMethod,
    operatorScopes,
    ...authenticatedProfile,
    ...(deviceToken?.pairedDeviceAccess
      ? { pairedDeviceAccess: deviceToken.pairedDeviceAccess }
      : {}),
  };
  params.onPluginFrameGrants?.(
    setControlUiPluginAuthCookieForRequest(
      params.req,
      params.res,
      authGeneration,
      cfg,
      operatorScopes,
      authenticatedProfile.authenticatedUserProfile?.profileId,
      deviceToken?.pairedDeviceAccess,
    ),
  );
  return requestAuth;
}

type ControlUiSessionReadFilter = (
  sessionKey: string | undefined,
  entry: Pick<SessionEntry, "createdActor" | "visibility" | "incognito" | "access">,
  membership?: ReadonlySet<string>,
) => boolean;

export type AuthorizedControlUiSessionOwnerReadRequest = AuthorizedControlUiReadRequest & {
  canReadSession: ControlUiSessionReadFilter;
  assertCurrent?: () => void;
};

export async function authorizeControlUiSessionOwnerReadRequestOrReply(
  params: Omit<ControlUiReadAuthParams, "allowQueryToken" | "requiredOperatorMethod">,
): Promise<(AuthorizedControlUiSessionOwnerReadRequest & { assertCurrent: () => void }) | null> {
  const [{ prepareSessionCreatorProfile }, { createProfileSessionEntryFilter }] = await Promise.all(
    [import("./session-creator.js"), import("./session-sharing-read.js")],
  );
  const requestAuth = await authorizeControlUiReadRequestOrReply({
    ...params,
    requiredOperatorMethod: "sessions.list",
  });
  if (!requestAuth) {
    return null;
  }
  const retain = (canReadSession: ControlUiSessionReadFilter) =>
    bindHttpResponseAuthority({ ...requestAuth, canReadSession }, params.res, () => {
      assertRemoteControlUiIngressCurrent(getRemoteControlUiIngressContext(params.req));
      return (
        requestAuth.hasCurrentProfileAuthority?.() !== false &&
        hasCurrentGatewayOperatorAccess(requestAuth.operatorAccessAuthority)
      );
    });
  if (
    requestAuth.operatorScopes.includes(ADMIN_SCOPE) ||
    (getRemoteControlUiIngressContext(params.req) &&
      requestAuth.authenticatedUserProfile?.profileId === GATEWAY_OWNER_PROFILE_ID)
  ) {
    return retain(() => true);
  }
  const profile = requestAuth.preparedSessionProfile;
  if (!profile?.profileId) {
    sendJson(params.res, 403, {
      ok: false,
      error: { message: "owner access required", type: "forbidden" },
    });
    return null;
  }
  // Aliases were prepared with the profile; the filter never reads resident state later.
  const creatorMatches = prepareSessionCreatorProfile(profile.profileId, profile.aliases);
  const canReadSession: ControlUiSessionReadFilter = (sessionKey, entry, membership) =>
    createProfileSessionEntryFilter(
      {
        profileId: profile.profileId,
        sessionCap: requestAuth.operatorRolePolicy?.sessions.others,
        // Awaited image I/O can outlive a source-policy reload. The Gateway's
        // live reader, not its request-start snapshot, owns each visibility check.
        cfg: (params.getRuntimeConfig ?? getRuntimeConfig)(),
        membership,
      },
      creatorMatches,
    )(sessionKey, entry);
  return retain(canReadSession);
}

export async function authorizeGatewayHttpRequestOrReply(
  params: GatewayHttpRequestAuthParams,
  allowDeviceToken = false,
): Promise<AuthorizedGatewayHttpRequest | null> {
  const result = await checkGatewayHttpRequestAuth(params, allowDeviceToken);
  if (!result.ok) {
    sendGatewayHttpAuthFailure(params.res, result.authResult, {
      dedicatedAuthorizationRejected: result.dedicatedAuthorizationRejected,
    });
    return null;
  }
  if (!bindHttpOperatorAccessAuthority(params.res, result.requestAuth.operatorAccessAuthority)) {
    return null;
  }
  return result.requestAuth;
}

export function setControlUiPluginAuthCookieForRequest(
  req: IncomingMessage,
  res: ServerResponse,
  authGeneration: string | undefined,
  cfg: OpenClawConfig,
  authenticatedScopes: readonly string[],
  authenticatedProfileId?: string,
  pairedDeviceAccess?: import("./person-device-token.js").PairedDeviceAccess,
): ControlUiPluginTabAuthGrant[] {
  if (hasGatewayDelegationClaim(req, cfg.gateway?.auth?.trustedProxy?.userHeader)) {
    return [];
  }
  const basePath = isOpenClawIdBrowserChannelRequest(req) ? "" : cfg.gateway?.controlUi?.basePath;
  const grants = listControlUiPluginTabAuthGrants(authenticatedScopes, basePath);
  if (grants.length > 0) {
    return setControlUiPluginAuthCookie(res, grants, {
      generation: resolveControlUiPluginAuthCookieGeneration(authGeneration, cfg),
      basePath,
      request: req,
      ...(authenticatedProfileId ? { profileId: authenticatedProfileId } : {}),
      ...(pairedDeviceAccess ? { pairedDeviceAccess } : {}),
    });
  }
  return [];
}

export async function authorizePluginGatewayHttpRequestOrReply(
  params: GatewayHttpRequestAuthParams & {
    requestPath: string;
    resolveOperatorScopes: (
      req: IncomingMessage,
      requestAuth: AuthorizedGatewayHttpRequest,
    ) => string[];
  },
): Promise<{
  requestAuth: AuthorizedGatewayHttpRequest;
  operatorScopes: string[];
} | null> {
  const auth = params.getResolvedAuth?.() ?? params.auth;
  const authGeneration = resolveSharedGatewaySessionGeneration(auth, params.trustedProxies);
  const cookieAuth = await prepareControlUiPluginCookieRequest(params.req, {
    requestPath: params.requestPath,
    auth,
    authGeneration,
    res: params.res,
  });
  if (cookieAuth) {
    return cookieAuth;
  }
  if (params.res.writableEnded || params.res.destroyed) {
    return null;
  }
  const requestAuth = await authorizeGatewayHttpRequestOrReply(params, true);
  return requestAuth
    ? { requestAuth, operatorScopes: params.resolveOperatorScopes(params.req, requestAuth) }
    : null;
}

export async function checkGatewayHttpRequestAuth(
  params: GatewayHttpRequestAuthCheckParams,
  allowDeviceToken = false,
): Promise<GatewayHttpRequestAuthCheckResult> {
  const cfg = params.cfg ?? getRuntimeConfig();
  const selected = selectGatewayHttpAuthorization(params.req);
  if (!selected.ok) {
    return { ok: false, authResult: selected };
  }
  const token = selected.token;
  const { authResult, deviceToken }: HttpOperatorCredentialResult =
    allowDeviceToken || getRemoteControlUiIngressContext(params.req)
      ? await checkHttpOperatorCredentials({ ...params, cfg, token }, authorizeHttpGatewayConnect)
      : {
          authResult: await authorizeHttpGatewayConnect({
            auth: params.auth,
            connectAuth: token ? { token, password: token } : null,
            req: params.req,
            trustedProxies: params.trustedProxies,
            allowRealIpFallback: params.allowRealIpFallback,
            rateLimiter: params.rateLimiter,
            browserOriginPolicy: resolveHttpBrowserOriginPolicy(params.req, cfg),
          }),
        };
  if (
    !allowDeviceToken &&
    isPersonDeviceAuthToken(token) &&
    (!authResult.ok || !usesSharedSecretGatewayMethod(authResult.method))
  ) {
    return {
      ok: false,
      authResult: { ok: false, reason: "device_token_not_allowed" },
      ...(selected.dedicated ? { dedicatedAuthorizationRejected: true } : {}),
    };
  }
  if (!authResult.ok) {
    return {
      ok: false,
      authResult,
      ...(selected.dedicated ? { dedicatedAuthorizationRejected: true } : {}),
    };
  }
  const profileAuth = await checkAuthenticatedHttpUserProfile({
    authResult,
    cfg,
    getRuntimeConfig: params.getRuntimeConfig,
    req: params.req,
    res: params.res,
  });
  if (!profileAuth.ok) {
    return profileAuth;
  }
  const authenticatedProfile = profileAuth.profile;
  acknowledgeGatewayHttpAuthorization(params.res, selected.dedicated, authResult.method);
  return {
    ok: true,
    requestAuth: {
      hasCurrentClientAuthority: () =>
        authenticatedProfile.hasCurrentProfileAuthority?.() !== false &&
        hasCurrentGatewayOperatorAccess(authenticatedProfile.operatorAccessAuthority),
      authMethod: authResult.method,
      ...(authResult.user ? { user: authResult.user } : {}),
      trustDeclaredOperatorScopes:
        authResult.method !== "device-token" && !usesSharedSecretGatewayMethod(authResult.method),
      ...(deviceToken
        ? {
            deviceOperatorScopes: applyHttpOperatorRoleScopeCeiling(
              deviceToken.scopes,
              authenticatedProfile,
            ),
            operatorDeviceTokenIdentity: deviceToken.identity,
            ...(deviceToken.pairedDeviceAccess
              ? { pairedDeviceAccess: deviceToken.pairedDeviceAccess }
              : {}),
          }
        : {}),
      ...(usesSharedSecretGatewayMethod(authResult.method)
        ? { operatorRoleActor: { kind: "system" as const } }
        : {}),
      ...authenticatedProfile,
    },
  };
}

export async function authorizeScopedGatewayHttpRequestOrReply(
  params: GatewayHttpRequestAuthParams & {
    operatorMethod: string;
  },
): Promise<{
  cfg: OpenClawConfig;
  requestAuth: AuthorizedGatewayHttpRequest;
  operatorScopes: string[];
} | null> {
  const cfg = params.cfg ?? getRuntimeConfig();
  const requestAuth = await authorizeGatewayHttpRequestOrReply({
    ...params,
    cfg,
    trustedProxies: params.trustedProxies ?? cfg.gateway?.trustedProxies,
    allowRealIpFallback: params.allowRealIpFallback ?? cfg.gateway?.allowRealIpFallback,
  });
  if (!requestAuth) {
    return null;
  }

  const operatorScopes = resolveSharedSecretHttpOperatorScopes(params.req, requestAuth);
  const scopeAuth = authorizeOperatorScopesForMethod(params.operatorMethod, operatorScopes);
  if (!scopeAuth.allowed) {
    sendMissingScopeForbidden(params.res, scopeAuth.missingScope);
    return null;
  }

  return { cfg, requestAuth, operatorScopes };
}

export function resolveTrustedHttpOperatorScopes(
  req: IncomingMessage,
  requestAuth: Pick<
    AuthorizedGatewayHttpRequest,
    "trustDeclaredOperatorScopes" | "operatorRolePolicy"
  >,
): string[] {
  const ingress = getRemoteControlUiIngressContext(req);
  if (ingress) {
    const scopes = ingress.resolvePrincipal().scopes;
    const header = getHeader(req, "x-openclaw-scopes");
    return header === undefined
      ? scopes
      : intersectOperatorScopes(scopes, normalizeTrimmedStringList(header.split(",")));
  }
  if (!requestAuth.trustDeclaredOperatorScopes) {
    return [];
  }

  const headerValue = getHeader(req, "x-openclaw-scopes");
  const scopes =
    headerValue === undefined
      ? [...CLI_DEFAULT_OPERATOR_SCOPES]
      : normalizeTrimmedStringList(headerValue.split(","));
  return applyHttpOperatorRoleScopeCeiling(scopes, requestAuth);
}

export function resolveSharedSecretHttpOperatorScopes(
  req: IncomingMessage,
  requestAuth: AuthorizedGatewayHttpRequest,
): string[] {
  if (usesSharedSecretGatewayMethod(requestAuth.authMethod)) {
    return [...CLI_DEFAULT_OPERATOR_SCOPES];
  }
  return resolveTrustedHttpOperatorScopes(req, requestAuth);
}

export function resolveOpenAiCompatibleHttpSenderIsOwner(
  req: IncomingMessage,
  requestAuth: AuthorizedGatewayHttpRequest,
): boolean {
  return resolveSharedSecretHttpOperatorScopes(req, requestAuth).includes(ADMIN_SCOPE);
}

export function authorizeOpenAiCompatibleHttpModelOverride(
  req: IncomingMessage,
  requestAuth: AuthorizedGatewayHttpRequest,
): { allowed: true } | { allowed: false; missingScope: typeof ADMIN_SCOPE } {
  const requestedModelOverride = normalizeOptionalString(getHeader(req, "x-openclaw-model"));
  if (!requestedModelOverride || resolveOpenAiCompatibleHttpSenderIsOwner(req, requestAuth)) {
    return { allowed: true };
  }
  return { allowed: false, missingScope: ADMIN_SCOPE };
}
