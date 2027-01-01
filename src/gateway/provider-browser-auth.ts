import type { IncomingMessage, ServerResponse } from "node:http";
import { resolveGatewayPublicOrigin } from "../config/gateway-public-origin.js";
import { readRuntimeConfig } from "../config/runtime-snapshot.js";
import { isContainerLoopbackPeer } from "../infra/container-environment.js";
import { OAUTH_PAGE_CSP } from "../infra/oauth-page-csp.js";
import {
  ProviderAuthFailure,
  providerAuthFailureFromOAuthError,
} from "../plugins/provider-auth-failure.js";
import type { ProviderAuthContext } from "../plugins/provider-authentication.types.js";
import { getGatewayRestartDrainSignal } from "../process/gateway-work-admission.js";
import { createDeferredCore } from "../shared/deferred.js";
import { resolveGlobalMap } from "../shared/global-singleton.js";
import { renderOAuthPage } from "../shared/oauth-page.js";
import { isGatewayAuthPolicyCurrent } from "./auth-policy.js";
import type { GatewayAuthPolicy } from "./auth-policy.types.js";
import { isLoopbackHost } from "./net.js";
import { isOpenClawIdClawOrigin } from "./openclaw-id/claw-origin.js";
import { isGatewayHostBrowserOrigin } from "./origin-check.js";
import type { GatewayWsBrowserOrigin, GatewayWsClient } from "./server/ws-types.js";
import { getTailscalePublishedOrigin } from "./tailscale-published-origin.js";

export const PROVIDER_OAUTH_CALLBACK_PATH = "/oauth/provider/callback";
export const PROVIDER_OAUTH_CONTINUE_PATH = "/oauth/provider/continue";
const CALLBACK_MAX_URL_BYTES = 8 * 1024;

type Authorization = NonNullable<ProviderAuthContext["oauth"]["authorize"]>;
type AuthorizationResult = Awaited<ReturnType<Authorization>>;
type PreparedAuthorization<Result> =
  | { state: string; authorizationUrl: string; callbackRelayUrl?: string }
  | { result: Result };
type PendingAuthorization = {
  accept: (result: AuthorizationResult) => void;
  reject: (error: Error) => void;
  isCurrent: () => boolean;
  relay?: { startUrl: string; continuationUrl: string; refusal?: ProviderAuthFailure };
  browserBinding?: { cookieName: string; cookieValue: string };
  onRefusal?: (failure: ProviderAuthFailure) => void;
};

const pendingAuthorizations = resolveGlobalMap<string, PendingAuthorization>(
  Symbol.for("openclaw.providerBrowserAuthorizations"),
  (pending) => {
    for (const authorization of pending.values()) {
      authorization.reject(new ProviderAuthFailure("timed_out"));
    }
    pending.clear();
  },
);

function resolveBrowserAuthOrigin(
  browser: GatewayWsBrowserOrigin | undefined,
  {
    signal = getGatewayRestartDrainSignal(),
    authPolicy,
    cookieBound = false,
  }: {
    signal?: AbortSignal;
    authPolicy?: GatewayAuthPolicy;
    cookieBound?: boolean;
  } = {},
) {
  const published = getTailscalePublishedOrigin();
  if (!browser || browser.origin === published?.origin) {
    return published;
  }
  if (
    browser.openclawIdTunnel &&
    !cookieBound &&
    browser.origin &&
    isOpenClawIdClawOrigin(browser.origin)
  ) {
    return { origin: new URL(browser.origin).origin, signal };
  }
  const config = authPolicy?.authMethod === "trusted-proxy" ? readRuntimeConfig() : null;
  const isPublicProxyOrigin = Boolean(
    config &&
    browser.origin === resolveGatewayPublicOrigin(config) &&
    isGatewayAuthPolicyCurrent(authPolicy, config),
  );
  if (browser.origin && (isGatewayHostBrowserOrigin(browser) || isPublicProxyOrigin)) {
    const url = new URL(browser.origin);
    if (
      url.protocol === "https:" ||
      (url.protocol === "http:" && browser.isLocalClient && isLoopbackHost(url.hostname))
    ) {
      return { origin: url.origin, signal };
    }
  }
  return undefined;
}

export function createProviderBrowserAuthSession(params: {
  signal?: AbortSignal;
  openUrl: (url: string) => Promise<void>;
  browserOrigin?: GatewayWsClient["browserOrigin"];
  authPolicy?: GatewayAuthPolicy;
  browserBinding?: { cookieName: string; cookieValue: string };
  onRefusal?: (failure: ProviderAuthFailure) => void;
}) {
  let { browserOrigin } = params;
  if (
    browserOrigin?.directOperatorIp &&
    browserOrigin.requestHost &&
    browserOrigin.origin === `http://${browserOrigin.requestHost}` &&
    isContainerLoopbackPeer(browserOrigin.requestHost, browserOrigin.directOperatorIp)
  ) {
    browserOrigin = { ...browserOrigin, isLocalClient: true };
  }
  const lifetime = new AbortController();
  const cookieBound = params.browserBinding !== undefined;
  const browserOriginSignal = browserOrigin
    ? resolveBrowserAuthOrigin(browserOrigin, {
        signal: lifetime.signal,
        authPolicy: params.authPolicy,
        cookieBound,
      })?.signal
    : undefined;
  const signal = AbortSignal.any([
    lifetime.signal,
    getGatewayRestartDrainSignal(),
    ...(params.signal ? [params.signal] : []),
    ...(browserOriginSignal ? [browserOriginSignal] : []),
  ]);
  let origin: ReturnType<typeof resolveBrowserAuthOrigin>;
  let deadline: ReturnType<typeof setTimeout> | undefined;
  let expiresAt: number | undefined;
  const originClosed = () => lifetime.abort(new ProviderAuthFailure("timed_out"));
  const isOriginCurrent = () =>
    !origin ||
    resolveBrowserAuthOrigin(browserOrigin, { authPolicy: params.authPolicy, cookieBound })
      ?.origin === origin.origin;
  const assertCurrent = () => {
    signal.throwIfAborted();
    origin?.signal.throwIfAborted();
    if (!isOriginCurrent()) {
      originClosed();
      signal.throwIfAborted();
    }
    if (expiresAt !== undefined && Date.now() >= expiresAt) {
      throw new ProviderAuthFailure("timed_out");
    }
  };
  const authorizePrepared = async <Result = never>({
    timeoutMs,
    prepare,
  }: {
    timeoutMs: number;
    prepare: (
      redirectUrl: string,
    ) => PreparedAuthorization<Result> | Promise<PreparedAuthorization<Result>>;
  }): Promise<AuthorizationResult | Result> => {
    assertCurrent();
    const published = resolveBrowserAuthOrigin(browserOrigin, {
      signal: lifetime.signal,
      authPolicy: params.authPolicy,
      cookieBound,
    });
    if (!published) {
      throw new ProviderAuthFailure("secure_origin_unavailable");
    }
    if (origin) {
      throw new Error("Browser sign-in requires a unique authorization state.");
    }
    origin = published;
    origin.signal.addEventListener("abort", originClosed, { once: true });
    deadline = setTimeout(() => lifetime.abort(new ProviderAuthFailure("timed_out")), timeoutMs);
    deadline.unref();
    expiresAt = Date.now() + timeoutMs;
    const prepared = await prepare(new URL(PROVIDER_OAUTH_CALLBACK_PATH, published.origin).href);
    assertCurrent();
    if ("result" in prepared) {
      return prepared.result;
    }
    const { state } = prepared;
    if (!state || pendingAuthorizations.has(state)) {
      throw new Error("Browser sign-in requires a unique authorization state.");
    }
    const callback = createDeferredCore<AuthorizationResult>();
    const callbackExpiresAt = expiresAt;
    const requestSignal = signal;
    const onAbort = () => callback.reject(requestSignal.reason);
    const pending: PendingAuthorization = {
      browserBinding: params.browserBinding,
      onRefusal: params.onRefusal,
      accept: callback.resolve,
      reject: callback.reject,
      isCurrent: () =>
        !requestSignal.aborted &&
        Date.now() < callbackExpiresAt &&
        !published.signal.aborted &&
        isOriginCurrent(),
    };
    pendingAuthorizations.set(state, pending);
    requestSignal.addEventListener("abort", onAbort, { once: true });
    try {
      const authorizationUrl = new URL(prepared.authorizationUrl);
      if (
        authorizationUrl.protocol !== "https:" ||
        authorizationUrl.username ||
        authorizationUrl.password
      ) {
        throw new Error("Provider sign-in requires an HTTPS authorization URL.");
      }
      let openUrl = authorizationUrl;
      if (prepared.callbackRelayUrl) {
        openUrl = new URL("/oauth/relay/start", prepared.callbackRelayUrl);
        openUrl.searchParams.set("gateway", published.origin);
        openUrl.searchParams.set("state", state);
        pending.relay = { startUrl: openUrl.href, continuationUrl: authorizationUrl.href };
      }
      const [result] = await Promise.all([
        callback.promise,
        Promise.resolve().then(() => params.openUrl(openUrl.href)),
      ]);
      assertCurrent();
      if (!pending.isCurrent()) {
        throw new ProviderAuthFailure("timed_out");
      }
      return result;
    } finally {
      requestSignal.removeEventListener("abort", onAbort);
      if (pendingAuthorizations.get(state) === pending) {
        pendingAuthorizations.delete(state);
      }
    }
  };
  const authorize: Authorization = ({ state, timeoutMs, buildAuthorizationUrl }) =>
    authorizePrepared({
      timeoutMs,
      prepare: (redirectUrl) => ({ state, authorizationUrl: buildAuthorizationUrl(redirectUrl) }),
    });
  return {
    get available() {
      return Boolean(
        resolveBrowserAuthOrigin(browserOrigin, {
          signal: lifetime.signal,
          authPolicy: params.authPolicy,
          cookieBound,
        }),
      );
    },
    authorize,
    authorizePrepared,
    signal,
    assertCurrent,
    close: () => {
      clearTimeout(deadline);
      origin?.signal.removeEventListener("abort", originClosed);
      lifetime.abort(new Error("Browser sign-in session closed."));
    },
  };
}

function respond(res: ServerResponse, status: number, message: string): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Content-Security-Policy", OAUTH_PAGE_CSP);
  const page =
    status === 410
      ? { heading: "Check your sign-in status in OpenClaw", message }
      : status >= 400
        ? {
            heading: "Sign-in didn’t complete",
            message: `${message} Return to OpenClaw to try again.`,
          }
        : {
            heading: "Sign-in response received",
            message: "You can close this tab and return to OpenClaw for the sign-in result.",
          };
  res.end(
    renderOAuthPage({
      title: "Provider sign-in",
      ...page,
      state: status >= 400 ? "error" : undefined,
    }),
  );
}

function redirect(res: ServerResponse, location: string): void {
  res.statusCode = 302;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Location", location);
  res.end();
}

export function handleProviderOAuthCallback(req: IncomingMessage, res: ServerResponse): boolean {
  const rawUrl = req.url ?? "/";
  const url = new URL(rawUrl, "http://localhost");
  const continuation = url.pathname === PROVIDER_OAUTH_CONTINUE_PATH;
  if (!continuation && url.pathname !== PROVIDER_OAUTH_CALLBACK_PATH) {
    return false;
  }
  if (req.method !== "GET" || Buffer.byteLength(rawUrl) > CALLBACK_MAX_URL_BYTES) {
    respond(res, 400, "Invalid sign-in response.");
    return true;
  }
  const state = url.searchParams.get("state");
  const pending = state ? pendingAuthorizations.get(state) : undefined;
  if (!state || !pending || !pending.isCurrent()) {
    if (state && pending) {
      pendingAuthorizations.delete(state);
      pending.reject(new ProviderAuthFailure("timed_out"));
    }
    respond(res, 410, "This sign-in link expired or was already used.");
    return true;
  }
  if (pending.browserBinding) {
    const { cookieName, cookieValue } = pending.browserBinding;
    const values = (req.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part.startsWith(cookieName + "="));
    if (values.length !== 1 || values[0] !== cookieName + "=" + cookieValue) {
      respond(res, 403, "Return to the browser that started account linking.");
      return true;
    }
  }
  if (url.searchParams.getAll("state").length !== 1) {
    respond(res, 400, "Invalid sign-in response.");
    return true;
  }
  if (continuation) {
    if (!pending.relay) {
      respond(res, 410, "This sign-in link expired or was already used.");
      return true;
    }
    const { refusal } = pending.relay;
    if (refusal) {
      pending.relay.refusal = undefined;
      respond(res, 400, refusal.message);
      return true;
    }
    redirect(res, pending.relay.continuationUrl);
    return true;
  }
  const code = url.searchParams.get("code");
  const denied = url.searchParams.has("error");
  if (
    url.searchParams.getAll("iss").length > 1 ||
    (denied ? Boolean(code) : !code?.trim() || url.searchParams.getAll("code").length !== 1)
  ) {
    respond(res, 400, "Invalid sign-in response.");
    return true;
  }
  if (denied) {
    const failure = providerAuthFailureFromOAuthError(url.searchParams.get("error") ?? "");
    pending.onRefusal?.(failure);
    if (pending.relay) {
      pending.relay.refusal = failure;
      redirect(res, pending.relay.startUrl);
      return true;
    }
    respond(res, 400, failure.message);
    return true;
  }
  if (pending.browserBinding) {
    res.setHeader(
      "Set-Cookie",
      pending.browserBinding.cookieName + "=; Path=/; Max-Age=0; SameSite=Lax",
    );
  }
  pendingAuthorizations.delete(state);
  const iss = url.searchParams.get("iss");
  pending.accept({ code: code!, state, ...(iss === null ? {} : { iss }) });
  respond(res, 200, "Sign-in response received.");
  return true;
}
