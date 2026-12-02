import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { GATEWAY_OWNER_PROFILE_ID } from "../../packages/gateway-protocol/src/schema/users.js";
import { getRuntimeConfig } from "../config/io.js";
import type { SessionEntry } from "../config/sessions.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { GatewayRequestAuthorityExpiredError } from "../infra/operator-authority-error.js";
import { intersectOperatorScopes } from "../shared/operator-scope-compat.js";
import {
  AUTH_RATE_LIMIT_SCOPE_DEVICE_TOKEN,
  AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET,
  buildRateLimitIdentityKey,
} from "./auth-rate-limit.js";
import {
  authorizeControlUiReadHttpGatewayConnect,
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
  sendGatewayAuthFailure,
  sendJson,
  sendMissingScopeForbidden,
  sendUnauthorized,
} from "./http-common.js";
import {
  captureHttpCredentialIssuance,
  type HttpCredentialIssuanceIdentity,
} from "./http-credential-issuance.js";
import {
  getBearerToken,
  getHeader,
  readCommaSeparatedHeader,
  readControlUiQueryToken,
} from "./http-header-value.js";
import {
  bindHttpOperatorAccessAuthority,
  sendGatewayHttpAuthFailure,
} from "./http-operator-access.js";
import { verifyHttpOperatorDeviceToken } from "./http-operator-device-token.js";
import type { GatewayHttpRequestAuthOptions } from "./http-request-authority.js";
import {
  assertRemoteControlUiIngressCurrent,
  getRemoteControlUiIngressContext,
  prepareGatewayIngressAttribution,
  PROXY_ATTRIBUTION_REQUIRED_REASON,
} from "./ingress-attribution.js";
import {
  ADMIN_SCOPE,
  CLI_DEFAULT_OPERATOR_SCOPES,
  authorizeOperatorScopesForMethod,
} from "./method-scopes.js";
import { hasCurrentGatewayOperatorAccess } from "./operator-access-policy.js";
import { resolveBrowserOriginPolicy } from "./origin-check.js";
import { withSerializedCredentialFallbackAttempt } from "./rate-limit-attempt-serialization.js";
import { resolveSharedGatewaySessionGeneration } from "./server/ws-shared-generation.js";
import { prepareSessionCreatorProfile } from "./session-creator.js";
import { createProfileSessionEntryFilter } from "./session-sharing-read.js";
import {
  GATEWAY_DELEGATION_DENIED,
  hasGatewayDelegationClaim,
} from "./trusted-proxy-delegation.js";

export { getBearerToken, getHeader } from "./http-header-value.js";
export function resolveHttpBrowserOriginPolicy(
  req: IncomingMessage,
  cfg = getRuntimeConfig(),
): ReturnType<typeof resolveBrowserOriginPolicy> {
  return resolveBrowserOriginPolicy({ req, cfg });
}

export type AuthorizedGatewayHttpRequest = AuthenticatedHttpUserProfile & {
  authMethod?: GatewayAuthResult["method"];
  user?: string;
  trustDeclaredOperatorScopes: boolean;
  deviceOperatorScopes?: string[];
  hasCurrentClientAuthority?: () => boolean;
  validateCredentialIssuance?: (method: string) => Promise<void>;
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
  validateCredentialIssuance?: (method: string) => Promise<void>;
};

type ControlUiReadAuthParams = Omit<GatewayHttpRequestAuthParams, "auth"> & {
  auth?: ResolvedGatewayAuth;
  allowQueryToken?: boolean;
  /** A public app shell can omit protected bootstrap data without rejecting navigation. */
  replyOnFailure?: boolean;
  requiredOperatorMethod?: string;
  onPluginFrameGrants?: (grants: readonly ControlUiPluginFrameGrantAck[]) => void;
};

function resolveControlUiReadOperatorScopes(
  req: IncomingMessage,
  authMethod: NonNullable<GatewayAuthResult["method"]>,
  deviceScopes: string[] | undefined,
  authenticatedRequest?: Pick<AuthorizedGatewayHttpRequest, "operatorRolePolicy">,
): string[] {
  if (authMethod === "remote-ingress") {
    return getRemoteControlUiIngressContext(req)?.resolvePrincipal().scopes ?? [];
  }
  if (authMethod === "device-token") {
    return applyHttpOperatorRoleScopeCeiling(deviceScopes ?? [], authenticatedRequest);
  }
  if (authMethod === "trusted-proxy" || authMethod === "tailscale") {
    return resolveTrustedHttpOperatorScopes(req, {
      trustDeclaredOperatorScopes: true,
      ...authenticatedRequest,
    });
  }
  return authMethod === "bootstrap-token" ? [] : [...CLI_DEFAULT_OPERATOR_SCOPES];
}

type HttpOperatorCredentialResult = {
  authResult: GatewayAuthResult;
  authGeneration?: string;
  deviceOperatorScopes?: string[];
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
  const canUseDeviceTokenFallback =
    Boolean(token) &&
    auth.mode !== "trusted-proxy" &&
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
    // URL attempts have a hard lockout. Keep IP history without imposing a
    // different response delay on a correct and an incorrect URL credential.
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
    let deviceScopes: string[] | undefined;
    if (
      !authResult.ok &&
      authResult.reason !== PROXY_ATTRIBUTION_REQUIRED_REASON &&
      !delegationClaim &&
      canUseDeviceTokenFallback &&
      token
    ) {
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
        const verifiedScopes = await verifyHttpOperatorDeviceToken(
          token,
          authGeneration,
          params.requiredDeviceScopes,
        );
        if (verifiedScopes) {
          deviceScopes = verifiedScopes;
          limiter?.reset(clientIp, AUTH_RATE_LIMIT_SCOPE_DEVICE_TOKEN);
          resolvedAuthResult = { ok: true, method: "device-token" };
        } else {
          await recordSharedSecretFailure();
          await recordCredentialFailure(AUTH_RATE_LIMIT_SCOPE_DEVICE_TOKEN);
        }
      }
    }
    return {
      authResult: resolvedAuthResult,
      authGeneration,
      ...(deviceScopes ? { deviceOperatorScopes: deviceScopes } : {}),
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
        // Trusted-proxy local password authentication has no device fallback
        // to finish the deferred shared-secret accounting.
        if (!canUseDeviceTokenFallback) {
          queryLimiter.recordFailure(clientIp, AUTH_RATE_LIMIT_SCOPE_SHARED_SECRET);
        }
      }
      return result;
    },
  });
}

/** Re-admit only when issuing a new reusable credential, retaining the original scope ceiling. */
function prepareHttpCredentialIssuanceValidation(
  params: Omit<GatewayHttpRequestAuthParams, "res"> & { token: string | undefined },
  original: HttpCredentialIssuanceIdentity,
  authorizeConnect: typeof authorizeHttpGatewayConnect,
  readScopes: (
    result: HttpOperatorCredentialResult,
    profile: AuthenticatedHttpUserProfile,
  ) => string[],
): (method: string) => Promise<void> {
  return captureHttpCredentialIssuance(original, async () => {
    const cfg = params.getRuntimeConfig?.() ?? getRuntimeConfig();
    const auth = params.getResolvedAuth?.() ?? params.auth;
    const result = await checkHttpOperatorCredentials(
      {
        ...params,
        cfg,
        auth,
        trustedProxies: cfg.gateway?.trustedProxies,
        allowRealIpFallback: cfg.gateway?.allowRealIpFallback,
        rateLimiter: undefined,
      },
      authorizeConnect,
    );
    if (!result.authResult.ok) {
      return undefined;
    }
    const current = await checkAuthenticatedHttpUserProfile({
      authResult: result.authResult,
      cfg,
      getRuntimeConfig: params.getRuntimeConfig,
      req: params.req,
    });
    return current.ok
      ? {
          authResult: result.authResult,
          profile: current.profile,
          scopes: readScopes(result, current.profile),
        }
      : undefined;
  });
}

/** Authorize a read-only same-origin Control UI request, including paired devices. */
export async function authorizeControlUiReadRequestOrReply(
  params: ControlUiReadAuthParams,
): Promise<AuthorizedControlUiReadRequest | null> {
  const auth = params.getResolvedAuth?.() ?? params.auth;
  const cfg = params.cfg ?? getRuntimeConfig();
  if (!auth) {
    if (getRemoteControlUiIngressContext(params.req)) {
      sendUnauthorized(params.res);
      return null;
    }
    params.onPluginFrameGrants?.([]);
    return {
      authMethod: "none",
      operatorScopes: [...CLI_DEFAULT_OPERATOR_SCOPES],
      validateCredentialIssuance: async () => {
        if (params.getResolvedAuth?.()) {
          throw new GatewayRequestAuthorityExpiredError();
        }
      },
    };
  }
  const bearer = getBearerToken(params.req);
  const token =
    bearer ?? (params.allowQueryToken ? readControlUiQueryToken(params.req) : undefined);
  const { authResult, authGeneration, deviceOperatorScopes } = await checkHttpOperatorCredentials(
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
  if (!authResult.ok) {
    if (params.replyOnFailure !== false) {
      sendGatewayAuthFailure(params.res, authResult);
    }
    return null;
  }
  const profileAuth = await checkAuthenticatedHttpUserProfile({
    authResult,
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
    authMethod,
    deviceOperatorScopes,
    authenticatedProfile,
  );
  const scopeAuth = authorizeOperatorScopesForMethod(
    params.requiredOperatorMethod ?? "assistant.media.get",
    operatorScopes,
  );
  if (!scopeAuth.allowed) {
    if (params.replyOnFailure !== false) {
      sendMissingScopeForbidden(params.res, scopeAuth.missingScope);
    }
    return null;
  }
  params.onPluginFrameGrants?.(
    setControlUiPluginAuthCookieForRequest(
      params.req,
      params.res,
      authGeneration,
      cfg,
      operatorScopes,
      authenticatedProfile.authenticatedUserProfile?.profileId,
    ),
  );
  return {
    authMethod,
    operatorScopes,
    ...authenticatedProfile,
    validateCredentialIssuance: prepareHttpCredentialIssuanceValidation(
      { ...params, cfg, auth, token },
      { authResult, profile: authenticatedProfile, scopes: operatorScopes },
      authorizeControlUiReadHttpGatewayConnect,
      (result, profile) =>
        resolveControlUiReadOperatorScopes(
          params.req,
          result.authResult.method ?? "none",
          result.deviceOperatorScopes,
          profile,
        ),
    ),
  };
}

/** Decides whether a session-byte route may serve bytes for one resolved session entry. */
type ControlUiSessionReadFilter = (
  sessionKey: string | undefined,
  entry: Pick<SessionEntry, "createdActor" | "visibility" | "incognito">,
) => boolean;

type AuthorizedControlUiSessionOwnerReadRequest = AuthorizedControlUiReadRequest & {
  canReadSession: ControlUiSessionReadFilter;
};

/**
 * Session byte routes serve one session's bytes after the route resolves its
 * entry, so they apply the same per-profile visibility rule as session reads:
 * the creating profile sees its own sessions and other profiles see shared ones
 * within their role's session cap. Admin scope and locally approved ingress
 * owner grants keep the unfiltered view. A request without an authenticated
 * profile has no visibility to evaluate and stays refused.
 */
export async function authorizeControlUiSessionOwnerReadRequestOrReply(
  params: Omit<ControlUiReadAuthParams, "allowQueryToken" | "requiredOperatorMethod">,
): Promise<AuthorizedControlUiSessionOwnerReadRequest | null> {
  const requestAuth = await authorizeControlUiReadRequestOrReply({
    ...params,
    requiredOperatorMethod: "sessions.list",
  });
  if (!requestAuth) {
    return null;
  }
  if (
    requestAuth.operatorScopes.includes(ADMIN_SCOPE) ||
    (getRemoteControlUiIngressContext(params.req) &&
      requestAuth.authenticatedUserProfile?.profileId === GATEWAY_OWNER_PROFILE_ID)
  ) {
    return { ...requestAuth, canReadSession: () => true };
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
  const canReadSession = createProfileSessionEntryFilter(
    { profileId: profile.profileId, sessionCap: requestAuth.operatorRolePolicy?.sessions.others },
    prepareSessionCreatorProfile(profile.profileId, profile.aliases),
  );
  return { ...requestAuth, canReadSession };
}

export async function authorizeGatewayHttpRequestOrReply(
  params: GatewayHttpRequestAuthParams,
  allowDeviceToken = false,
): Promise<AuthorizedGatewayHttpRequest | null> {
  const result = await checkGatewayHttpRequestAuth(params, allowDeviceToken);
  if (!result.ok) {
    sendGatewayHttpAuthFailure(params.res, result.authResult);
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
): ControlUiPluginTabAuthGrant[] {
  if (hasGatewayDelegationClaim(req, cfg.gateway?.auth?.trustedProxy?.userHeader)) {
    // OCE must authorize every request; do not export an ambient native grant.
    return [];
  }
  const grants = listControlUiPluginTabAuthGrants(authenticatedScopes);
  if (grants.length > 0) {
    return setControlUiPluginAuthCookie(res, grants, {
      generation: resolveControlUiPluginAuthCookieGeneration(authGeneration, cfg),
      basePath: cfg.gateway?.controlUi?.basePath,
      request: req,
      ...(authenticatedProfileId ? { profileId: authenticatedProfileId } : {}),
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
  const authGeneration = resolveSharedGatewaySessionGeneration(params.auth, params.trustedProxies);
  const cookieAuth = await prepareControlUiPluginCookieRequest(params.req, {
    requestPath: params.requestPath,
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
  const token = getBearerToken(params.req);
  const { authResult, deviceOperatorScopes }: HttpOperatorCredentialResult =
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
  if (!authResult.ok) {
    return { ok: false, authResult };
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
  const requestAuth: AuthorizedGatewayHttpRequest = {
    hasCurrentClientAuthority: () =>
      authenticatedProfile.hasCurrentProfileAuthority?.() !== false &&
      hasCurrentGatewayOperatorAccess(authenticatedProfile.operatorAccessAuthority),
    authMethod: authResult.method,
    ...(authResult.user ? { user: authResult.user } : {}),
    // Shared-secret bearer auth proves possession of the gateway secret, but it
    // does not prove a narrower per-request operator identity. HTTP endpoints
    // must opt in explicitly if they want to treat that shared-secret path as a
    // full trusted-operator surface.
    trustDeclaredOperatorScopes:
      authResult.method !== "device-token" && !usesSharedSecretGatewayMethod(authResult.method),
    ...(deviceOperatorScopes
      ? {
          deviceOperatorScopes: applyHttpOperatorRoleScopeCeiling(
            deviceOperatorScopes,
            authenticatedProfile,
          ),
        }
      : {}),
    // Shared-secret authority belongs to authentication, independently of profile attribution.
    ...(usesSharedSecretGatewayMethod(authResult.method)
      ? { operatorRoleActor: { kind: "system" as const } }
      : {}),
    ...authenticatedProfile,
  };
  requestAuth.validateCredentialIssuance = prepareHttpCredentialIssuanceValidation(
    { ...params, cfg, token },
    {
      authResult,
      profile: authenticatedProfile,
      scopes: resolveSharedSecretHttpOperatorScopes(params.req, requestAuth),
    },
    authorizeHttpGatewayConnect,
    (result, profile) =>
      resolveSharedSecretHttpOperatorScopes(params.req, {
        ...profile,
        authMethod: result.authResult.method,
        trustDeclaredOperatorScopes:
          result.authResult.method !== "device-token" &&
          !usesSharedSecretGatewayMethod(result.authResult.method),
        deviceOperatorScopes: result.deviceOperatorScopes,
      }),
  );
  return { ok: true, requestAuth };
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
    const header = readCommaSeparatedHeader(req, "x-openclaw-scopes");
    return header === undefined ? scopes : intersectOperatorScopes(scopes, header);
  }
  if (!requestAuth.trustDeclaredOperatorScopes) {
    // Gateway bearer auth only proves possession of the shared secret. Do not
    // let HTTP clients self-assert operator scopes through request headers.
    return [];
  }

  const headerValue = readCommaSeparatedHeader(req, "x-openclaw-scopes");
  // Missing headers preserve trusted-client defaults; present empty headers grant nothing.
  const scopes = headerValue === undefined ? [...CLI_DEFAULT_OPERATOR_SCOPES] : headerValue;
  return applyHttpOperatorRoleScopeCeiling(scopes, requestAuth);
}

export function resolveSharedSecretHttpOperatorScopes(
  req: IncomingMessage,
  requestAuth: AuthorizedGatewayHttpRequest,
): string[] {
  if (usesSharedSecretGatewayMethod(requestAuth.authMethod)) {
    // Shared-secret HTTP bearer auth is a documented trusted-operator surface
    // for direct HTTP surfaces that opt into it. This is designed-as-is:
    // token/password auth proves possession of the gateway operator secret, not
    // a narrower per-request scope identity, so restore the normal defaults.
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
