import { isPromiseLike } from "@openclaw/normalization-core/promise-like";
import type { Dispatcher } from "undici";
import { logWarn } from "../../logger.js";
import { captureEffectAuthority } from "../../shared/effect-authority.js";
import { buildTimeoutAbortSignal } from "../../utils/fetch-timeout.js";
import { normalizeRequestInitHeadersForFetch } from "../fetch-headers.js";
import { cancelUnreadResponseBody } from "../http-body.js";
import {
  resolveConfiguredLocalOriginLinkLocalHopPolicy,
  shouldUseConfiguredLocalOriginManagedProxyBypass,
  shouldResolveConfiguredLocalOriginManagedProxyBypass,
  type ConfiguredLocalOriginManagedProxyBypass,
} from "./configured-local-origin-bypass.js";
import { createPolicyDispatcherWithoutPinnedDns } from "./fetch-policy-dispatcher.js";
import { captureGuardedFetchRequestAuthority } from "./fetch-request-authority.js";
import { responseWithAbortSignal } from "./guarded-body-stream.js";
import { withOutboundHttpFamily, type OutboundHttpFamily } from "./outbound-http-body-metrics.js";
import { PinnedDispatcherPool, type PinnedDispatcherLease } from "./pinned-dispatcher-pool.js";
import { resolveEnvHttpProxyUrl, shouldUseEnvHttpProxyForUrl } from "./proxy-env.js";
import {
  dropBodyHeaders,
  restoreRedirectAuthorization,
  retainSafeHeadersForCrossOriginRedirect as retainSafeRedirectHeaders,
} from "./redirect-headers.js";
import {
  fetchWithRuntimeDispatcher,
  isMockedFetch,
  type DispatcherAwareRequestInit,
} from "./runtime-fetch.js";
import { hasTrustedHostPodmanGatewayLinkLocalExemption } from "./ssrf-trusted-host-linklocal-exemptions.js";
import {
  assertHostnameAllowedWithPolicy,
  closeDispatcher,
  createPinnedDispatcher,
  matchesHostnameAllowlist,
  resolveSsrFPolicyForUrl,
  resolvePinnedHostnameWithPolicy,
  type LookupFn,
  type PinnedDispatcherPolicy,
  SsrFBlockedError,
  type SsrFPolicy,
} from "./ssrf.js";
import { globalUndiciStreamTimeoutMs } from "./undici-dispatcher-options.js";
import { resolveUndiciAutoSelectFamilyConnectOptions } from "./undici-family-policy.js";
import { createHttp1EnvHttpProxyAgent } from "./undici-runtime.js";

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export const GUARDED_FETCH_MODE = {
  STRICT: "strict",
  TRUSTED_ENV_PROXY: "trusted_env_proxy",
  TRUSTED_EXPLICIT_PROXY: "trusted_explicit_proxy",
} as const;

export type GuardedFetchMode = (typeof GUARDED_FETCH_MODE)[keyof typeof GUARDED_FETCH_MODE];

const GUARDED_FETCH_DISPATCH_FAILURE = Symbol.for("openclaw.guarded_fetch_dispatch_failure");

export type GuardedFetchDispatchFailure = {
  url: string;
  proxied: boolean;
};

function attachGuardedFetchDispatchFailure(
  error: unknown,
  failure: GuardedFetchDispatchFailure,
): void {
  if (typeof error !== "object" || error === null) {
    return;
  }
  if (Reflect.get(error, GUARDED_FETCH_DISPATCH_FAILURE) === undefined) {
    Reflect.set(error, GUARDED_FETCH_DISPATCH_FAILURE, failure);
  }
}

export function readGuardedFetchDispatchFailure(
  error: unknown,
): GuardedFetchDispatchFailure | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 8; depth += 1) {
    if (typeof current !== "object" || current === null) {
      return undefined;
    }
    const value: unknown = Reflect.get(current, GUARDED_FETCH_DISPATCH_FAILURE);
    if (typeof value === "object" && value !== null) {
      const url: unknown = Reflect.get(value, "url");
      const proxied: unknown = Reflect.get(value, "proxied");
      if (typeof url === "string" && typeof proxied === "boolean") {
        return { url, proxied };
      }
    }
    current = Reflect.get(current, "cause");
  }
  return undefined;
}

export type GuardedFetchOptions = {
  url: string;
  outboundHttpFamily?: OutboundHttpFamily;
  fetchImpl?: FetchLike;
  beforeRequest?: () => void | undefined;
  onDispatch?: (origin: string) => void;
  onResponse?: (status: number) => void;
  init?: RequestInit;
  originBoundHeaderNames?: readonly string[];
  capture?:
    | false
    | {
        flowId?: string;
        meta?: Record<string, unknown>;
        sensitiveRequestHeaderNames?: readonly string[];
      };
  maxRedirects?: number;
  allowCrossOriginUnsafeRedirectReplay?: boolean;
  rejectCrossOriginUnsafeRedirectReplay?: boolean;
  timeoutMs?: number;
  streamTimeoutMs?: number;
  signal?: AbortSignal;
  requireHttps?: boolean;
  policy?: SsrFPolicy;
  lookupFn?: LookupFn;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  proxyEnv?: NodeJS.ProcessEnv;
  resolveDispatcherPolicy?: (url: URL) => PinnedDispatcherPolicy | undefined;
  retainAuthorizationRedirectHostnameAllowlist?: string[];
  mode?: GuardedFetchMode;
  pinDns?: boolean;
  /** @deprecated use `mode: "trusted_env_proxy"` for trusted/operator-controlled URLs. */
  proxy?: "env";
  /**
   * @deprecated use `mode: "trusted_env_proxy"` instead.
   */
  dangerouslyAllowEnvProxyWithoutPinnedDns?: boolean;
  auditContext?: string;
  dispatcherPool?: PinnedDispatcherPool;
};

export type GuardedFetchResult = {
  response: Response;
  signal?: AbortSignal;
  finalUrl: string;
  release: () => Promise<void>;
  refreshTimeout?: () => void;
  dispatcherReused?: boolean;
};

export class GuardedFetchRedirectError extends Error {
  readonly status: number;
  readonly maxRedirects: number;

  constructor(params: { status: number; maxRedirects: number }) {
    super(`Too many redirects (limit: ${params.maxRedirects})`);
    this.name = "GuardedFetchRedirectError";
    this.status = params.status;
    this.maxRedirects = params.maxRedirects;
  }
}

type GuardedFetchInternalOptions = GuardedFetchOptions & {
  managedProxyBypass?: ConfiguredLocalOriginManagedProxyBypass;
  useEnvProxyForEligibleUrls?: boolean;
};

type GuardedFetchConfiguredLocalOriginOptions = GuardedFetchOptions & {
  configuredLocalOriginBaseUrl: string;
  allowPodmanHostGatewayLinkLocal?: boolean;
};

type GuardedFetchPresetOptions = Omit<
  GuardedFetchOptions,
  "mode" | "proxy" | "dangerouslyAllowEnvProxyWithoutPinnedDns"
>;

const DEFAULT_MAX_REDIRECTS = 3;
const OPENCLAW_DEBUG_PROXY_ENABLED = "OPENCLAW_DEBUG_PROXY_ENABLED";

function getRedirectVisitKey(url: string, init: RequestInit | undefined): string {
  return `${init?.method?.toUpperCase() ?? "GET"} ${url}`;
}

function isTruthyEnvValue(value: string | undefined): boolean {
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

export function withStrictGuardedFetchMode(params: GuardedFetchPresetOptions): GuardedFetchOptions {
  return { ...params, mode: GUARDED_FETCH_MODE.STRICT };
}

export function withTrustedEnvProxyGuardedFetchMode(
  params: GuardedFetchPresetOptions,
): GuardedFetchOptions {
  return { ...params, mode: GUARDED_FETCH_MODE.TRUSTED_ENV_PROXY };
}

export function withTrustedExplicitProxyGuardedFetchMode(
  params: GuardedFetchPresetOptions,
): GuardedFetchOptions {
  return { ...params, mode: GUARDED_FETCH_MODE.TRUSTED_EXPLICIT_PROXY };
}

function resolveGuardedFetchMode(params: GuardedFetchOptions): GuardedFetchMode {
  if (params.mode) {
    return params.mode;
  }
  if (params.proxy === "env" && params.dangerouslyAllowEnvProxyWithoutPinnedDns === true) {
    return GUARDED_FETCH_MODE.TRUSTED_ENV_PROXY;
  }
  return GUARDED_FETCH_MODE.STRICT;
}

export function isManagedProxyActive(): boolean {
  return process.env["OPENCLAW_PROXY_ACTIVE"] === "1";
}

function assertExplicitProxySupportsPinnedDns(
  url: URL,
  dispatcherPolicy?: PinnedDispatcherPolicy,
  pinDns?: boolean,
): void {
  if (
    pinDns !== false &&
    dispatcherPolicy?.mode === "explicit-proxy" &&
    url.protocol !== "https:"
  ) {
    throw new Error(
      "Explicit proxy SSRF pinning requires HTTPS targets; plain HTTP targets are not supported",
    );
  }
}

async function assertExplicitProxyAllowed(
  dispatcherPolicy: PinnedDispatcherPolicy | undefined,
  lookupFn: LookupFn | undefined,
  policy: SsrFPolicy | undefined,
  signal: AbortSignal | undefined,
  trustedProxy: boolean,
): Promise<void> {
  if (!dispatcherPolicy || dispatcherPolicy.mode !== "explicit-proxy") {
    return;
  }
  let parsedProxyUrl: URL;
  try {
    parsedProxyUrl = new URL(dispatcherPolicy.proxyUrl);
  } catch {
    throw new Error("Invalid explicit proxy URL");
  }
  const trustedSocks = trustedProxy && ["socks:", "socks5:"].includes(parsedProxyUrl.protocol);
  if (!["http:", "https:"].includes(parsedProxyUrl.protocol) && !trustedSocks) {
    throw new Error("Explicit proxy URL must use http or https");
  }
  const proxyPolicy: SsrFPolicy | undefined =
    policy || dispatcherPolicy.allowPrivateProxy === true
      ? {
          ...policy,
          hostnameAllowlist: undefined,
          ...(dispatcherPolicy.allowPrivateProxy === true ? { allowPrivateNetwork: true } : {}),
        }
      : undefined;
  await resolvePinnedHostnameWithPolicy(parsedProxyUrl.hostname, {
    lookupFn,
    policy: proxyPolicy,
    signal,
  });
}

function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function isAmbientGlobalFetch(params: {
  fetchImpl: FetchLike | undefined;
  globalFetch: FetchLike | undefined;
}): boolean {
  return (
    typeof params.fetchImpl === "function" &&
    typeof params.globalFetch === "function" &&
    params.fetchImpl === params.globalFetch
  );
}

async function prepareGuardedFetchCapture(params: GuardedFetchOptions, fetchImpl: FetchLike) {
  if (params.capture === false || !isTruthyEnvValue(process.env[OPENCLAW_DEBUG_PROXY_ENABLED])) {
    return { fetchImpl };
  }
  const { prepareHttpCaptureForTransport, resolveDebugProxyFetchTransport } =
    await import("../../proxy-capture/runtime.js");
  return {
    fetchImpl: resolveDebugProxyFetchTransport(fetchImpl),
    capture: prepareHttpCaptureForTransport(),
  };
}

function retainSafeHeadersForCrossOriginRedirect(
  init?: RequestInit,
  originBoundHeaderNames?: readonly string[],
): RequestInit | undefined {
  const headers = retainSafeRedirectHeaders(init?.headers);
  if (!headers) {
    return init;
  }
  for (const name of originBoundHeaderNames ?? []) {
    delete headers[name.toLowerCase()];
  }
  return { ...init, headers };
}

function resolveRetainedAuthorizationForRedirect(params: {
  init?: RequestInit;
  nextUrl: URL;
  hostnameAllowlist?: string[];
}): string | undefined {
  const init = params.init;
  if (!init?.headers || !params.hostnameAllowlist?.length) {
    return undefined;
  }
  if (params.nextUrl.protocol !== "https:") {
    return undefined;
  }
  if (
    !params.hostnameAllowlist.includes("*") &&
    !matchesHostnameAllowlist(params.nextUrl.hostname, params.hostnameAllowlist)
  ) {
    return undefined;
  }
  const normalizedInit = normalizeRequestInitHeadersForFetch(init);
  if (!normalizedInit?.headers) {
    return undefined;
  }
  return new Headers(normalizedInit.headers).get("authorization") ?? undefined;
}

function rewriteRedirectInit(params: {
  init?: RequestInit;
  status: number;
  crossOrigin: boolean;
  allowUnsafeReplay: boolean;
}): RequestInit | undefined {
  const { init, status } = params;
  if (!init) {
    return init;
  }

  const currentMethod = init.method?.toUpperCase() ?? "GET";
  const shouldForceGet =
    status === 303
      ? currentMethod !== "GET" && currentMethod !== "HEAD"
      : (status === 301 || status === 302) && currentMethod === "POST";

  const shouldDropUnsafeBody =
    params.crossOrigin &&
    !params.allowUnsafeReplay &&
    currentMethod !== "GET" &&
    currentMethod !== "HEAD";
  if (!shouldForceGet && !shouldDropUnsafeBody) {
    return init;
  }

  return {
    ...init,
    ...(shouldForceGet ? { method: "GET" } : {}),
    body: undefined,
    headers: dropBodyHeaders(init.headers),
  };
}

export async function fetchWithSsrFGuard(params: GuardedFetchOptions): Promise<GuardedFetchResult> {
  const { managedProxyBypass: _ignoredManagedProxyBypass, ...publicParams } =
    params as GuardedFetchOptions & {
      managedProxyBypass?: unknown;
    };
  return await fetchWithSsrFGuardInternal(publicParams);
}

export async function fetchConfiguredLocalOriginWithSsrFGuard({
  configuredLocalOriginBaseUrl,
  allowPodmanHostGatewayLinkLocal,
  ...params
}: GuardedFetchConfiguredLocalOriginOptions): Promise<GuardedFetchResult> {
  return await fetchWithSsrFGuardInternal({
    ...params,
    managedProxyBypass: {
      kind: "configured-local-origin",
      baseUrl: configuredLocalOriginBaseUrl,
      ...(allowPodmanHostGatewayLinkLocal === true ? { allowPodmanHostGatewayLinkLocal } : {}),
    },
  });
}

async function releaseGuardedFetchHop(
  controller: AbortController,
  response: Response | undefined,
  dispatcher: Dispatcher | null,
  lease: PinnedDispatcherLease | undefined,
): Promise<void> {
  controller.abort();
  await cancelUnreadResponseBody(response);
  await (lease ? lease.release() : closeDispatcher(dispatcher));
}

function createGuardedFetchRelease(
  cleanup: () => void,
  controller: AbortController,
  response: Response,
  dispatcher: Dispatcher | null,
  lease: PinnedDispatcherLease | undefined,
): () => Promise<void> {
  let released = false;
  return async () => {
    if (released) {
      return;
    }
    released = true;
    cleanup();
    await releaseGuardedFetchHop(controller, response, dispatcher, lease);
  };
}

async function fetchWithSsrFGuardInternal(
  params: GuardedFetchInternalOptions,
): Promise<GuardedFetchResult> {
  const assertCurrent = captureGuardedFetchRequestAuthority();
  const envProxyOptions = params.proxyEnv && {
    httpProxy: resolveEnvHttpProxyUrl("http", params.proxyEnv) ?? "",
    httpsProxy: resolveEnvHttpProxyUrl("https", params.proxyEnv) ?? "",
    noProxy: params.proxyEnv.no_proxy ?? params.proxyEnv.NO_PROXY ?? "",
  };
  const effect = captureEffectAuthority();
  if (
    params.allowCrossOriginUnsafeRedirectReplay === true &&
    params.rejectCrossOriginUnsafeRedirectReplay === true
  ) {
    throw new TypeError("Cross-origin unsafe redirect replay cannot be both allowed and rejected");
  }
  const globalFetch = globalThis.fetch;
  const defaultFetch: FetchLike | undefined = params.fetchImpl ?? globalFetch;
  if (!defaultFetch) {
    throw new Error("fetch is not available");
  }
  const isUsingMockedFetch = isMockedFetch(defaultFetch);
  const supportsDispatcherInit =
    (params.fetchImpl !== undefined &&
      !isAmbientGlobalFetch({ fetchImpl: params.fetchImpl, globalFetch })) ||
    isUsingMockedFetch;
  const captureAdmission = await prepareGuardedFetchCapture(params, defaultFetch);

  const maxRedirects =
    typeof params.maxRedirects === "number" && Number.isFinite(params.maxRedirects)
      ? Math.max(0, Math.floor(params.maxRedirects))
      : DEFAULT_MAX_REDIRECTS;
  const mode = resolveGuardedFetchMode(params);

  const { signal, cleanup, refresh } = buildTimeoutAbortSignal({
    timeoutMs: params.timeoutMs,
    signal: params.signal ?? params.init?.signal ?? undefined,
    operation: "fetchWithSsrFGuard",
    url: params.url,
  });

  let currentUrl = params.url;
  let currentInit = normalizeRequestInitHeadersForFetch(
    params.init ? { ...params.init } : undefined,
  );
  const visited = new Set<string>([getRedirectVisitKey(currentUrl, currentInit)]);
  let redirectCount = 0;

  while (true) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(currentUrl);
    } catch {
      cleanup();
      throw new Error("Invalid URL: must be http or https");
    }
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      cleanup();
      throw new Error("Invalid URL: must be http or https");
    }
    if (params.requireHttps === true && parsedUrl.protocol !== "https:") {
      cleanup();
      throw new Error("URL must use https");
    }

    let dispatcher: Dispatcher | null = null;
    let dispatcherLease: PinnedDispatcherLease | undefined;
    let managedProxyBypassed = false;
    let response: Response | undefined;
    const requestController = new AbortController();
    const policyForUrl = resolveConfiguredLocalOriginLinkLocalHopPolicy({
      url: parsedUrl,
      policy: resolveSsrFPolicyForUrl(parsedUrl, params.policy),
      managedProxyBypass: params.managedProxyBypass,
    });
    const dispatcherPolicy = params.resolveDispatcherPolicy?.(parsedUrl) ?? params.dispatcherPolicy;
    const resolvePinnedHostname = async () =>
      await resolvePinnedHostnameWithPolicy(parsedUrl.hostname, {
        lookupFn: params.lookupFn,
        policy: policyForUrl,
        signal,
      });
    try {
      const usesTrustedExplicitProxyMode =
        mode === GUARDED_FETCH_MODE.TRUSTED_EXPLICIT_PROXY &&
        dispatcherPolicy?.mode === "explicit-proxy";
      assertExplicitProxySupportsPinnedDns(
        parsedUrl,
        dispatcherPolicy,
        usesTrustedExplicitProxyMode ? false : params.pinDns,
      );
      await assertExplicitProxyAllowed(
        dispatcherPolicy,
        params.lookupFn,
        params.policy,
        signal,
        usesTrustedExplicitProxyMode,
      );
      const isStrictManagedProxyActive =
        mode === GUARDED_FETCH_MODE.STRICT && isManagedProxyActive();
      const shouldCheckManagedProxyBypass =
        isStrictManagedProxyActive &&
        shouldResolveConfiguredLocalOriginManagedProxyBypass({
          url: parsedUrl,
          managedProxyBypass: params.managedProxyBypass,
        });
      const canUseManagedProxy =
        isStrictManagedProxyActive &&
        (shouldUseEnvHttpProxyForUrl(parsedUrl.toString()) || shouldCheckManagedProxyBypass);
      const canUseTrustedEnvProxy =
        (mode === GUARDED_FETCH_MODE.TRUSTED_ENV_PROXY ||
          (params.useEnvProxyForEligibleUrls === true && !canUseManagedProxy)) &&
        !dispatcherPolicy &&
        shouldUseEnvHttpProxyForUrl(parsedUrl.toString(), params.proxyEnv);
      const canUseMockedFetchWithoutDns =
        isUsingMockedFetch &&
        params.lookupFn === undefined &&
        !canUseTrustedEnvProxy &&
        !canUseManagedProxy &&
        !usesTrustedExplicitProxyMode &&
        params.pinDns !== false;
      const timeoutMs = params.timeoutMs;
      const streamTimeoutMs = params.streamTimeoutMs;
      const streamTimeouts = { bodyTimeout: streamTimeoutMs, headersTimeout: streamTimeoutMs };

      if (canUseTrustedEnvProxy || canUseManagedProxy || params.pinDns === false) {
        assertHostnameAllowedWithPolicy(parsedUrl.hostname, policyForUrl);
      }

      if (canUseTrustedEnvProxy) {
        dispatcher = createHttp1EnvHttpProxyAgent(
          { ...streamTimeouts, ...envProxyOptions },
          timeoutMs,
        );
      } else if (canUseManagedProxy) {
        if (shouldCheckManagedProxyBypass) {
          const pinned = await resolvePinnedHostname();
          managedProxyBypassed = shouldUseConfiguredLocalOriginManagedProxyBypass({
            url: parsedUrl,
            managedProxyBypass: params.managedProxyBypass,
            resolvedAddresses: pinned.addresses,
          });
          dispatcher = managedProxyBypassed
            ? createPinnedDispatcher(
                pinned,
                dispatcherPolicy,
                policyForUrl,
                timeoutMs,
                streamTimeoutMs,
              )
            : createHttp1EnvHttpProxyAgent(
                {
                  ...streamTimeouts,
                  noProxy: "",
                  ...(dispatcherPolicy?.mode === "direct" && dispatcherPolicy.connect
                    ? { requestTls: { ...dispatcherPolicy.connect } }
                    : {}),
                },
                timeoutMs,
              );
        } else {
          dispatcher = createHttp1EnvHttpProxyAgent(streamTimeouts, timeoutMs);
        }
      } else if (usesTrustedExplicitProxyMode) {
        assertHostnameAllowedWithPolicy(parsedUrl.hostname, policyForUrl);
        dispatcher = createPolicyDispatcherWithoutPinnedDns(
          dispatcherPolicy,
          timeoutMs,
          streamTimeoutMs,
        );
      } else if (canUseMockedFetchWithoutDns) {
        assertHostnameAllowedWithPolicy(parsedUrl.hostname, policyForUrl);
      } else if (params.pinDns === false) {
        await resolvePinnedHostname();
        dispatcher = createPolicyDispatcherWithoutPinnedDns(
          dispatcherPolicy,
          timeoutMs,
          streamTimeoutMs,
          envProxyOptions,
        );
      } else {
        const pinned = await resolvePinnedHostname();
        const body = currentInit?.body;
        const streamingUpload =
          typeof body === "object" && body !== null && Symbol.asyncIterator in body;
        if (
          params.dispatcherPool &&
          !streamingUpload &&
          mode === GUARDED_FETCH_MODE.STRICT &&
          dispatcherPolicy === undefined
        ) {
          const familyConnect = resolveUndiciAutoSelectFamilyConnectOptions();
          const key = JSON.stringify({
            origin: parsedUrl.origin,
            addresses: [...pinned.addresses].toSorted(),
            timeoutMs: timeoutMs ?? null,
            streamTimeoutMs: timeoutMs ?? streamTimeoutMs ?? globalUndiciStreamTimeoutMs ?? null,
            familyConnect: familyConnect ?? null,
            policy: policyForUrl ?? null,
            podmanGatewayLinkLocalExempt:
              hasTrustedHostPodmanGatewayLinkLocalExemption(policyForUrl),
          });
          dispatcherLease = params.dispatcherPool.acquire({
            key,
            createDispatcher: () =>
              createPinnedDispatcher(
                pinned,
                familyConnect ? { mode: "direct", connect: familyConnect } : undefined,
                policyForUrl,
                timeoutMs,
                streamTimeoutMs,
              ),
          });
          dispatcher = dispatcherLease
            ? dispatcherLease.dispatcher
            : createPinnedDispatcher(pinned, undefined, policyForUrl, timeoutMs, streamTimeoutMs);
        } else {
          dispatcher = createPinnedDispatcher(
            pinned,
            dispatcherPolicy,
            policyForUrl,
            timeoutMs,
            streamTimeoutMs,
            envProxyOptions,
          );
        }
      }

      const dispatchProxied =
        canUseTrustedEnvProxy ||
        (canUseManagedProxy && !managedProxyBypassed) ||
        dispatcherPolicy?.mode === "explicit-proxy" ||
        (dispatcherPolicy?.mode === "env-proxy" &&
          shouldUseEnvHttpProxyForUrl(parsedUrl.toString(), params.proxyEnv));

      const init: DispatcherAwareRequestInit = {
        ...(currentInit ? { ...currentInit } : {}),
        redirect: "manual",
        ...(dispatcher ? { dispatcher } : {}),
        signal: signal
          ? AbortSignal.any([signal, requestController.signal])
          : requestController.signal,
      };
      let captureBody = currentInit?.body ?? null;
      if (init.body instanceof Blob) {
        const body = init.body;
        const headers = new Headers(init.headers);
        if (!headers.has("content-length")) {
          headers.set("content-length", String(body.size));
        }
        if (!headers.has("content-type") && body.type) {
          headers.set("content-type", body.type);
        }
        init.headers = headers;

        // nosemgrep: security.opengrep.ghsa-p536-vvpp-9mc8.openclaw.web-fetch-or-media-unbounded-response-read
        const bytes = new Uint8Array(await body.arrayBuffer());
        init.body = bytes;
        captureBody = captureAdmission.capture ? Buffer.from(bytes) : captureBody;
      }

      const shouldUseRuntimeFetch = Boolean(dispatcher) && !supportsDispatcherInit;
      const captureParams = {
        url: parsedUrl.toString(),
        method: currentInit?.method ?? "GET",
        signal: process.versions.bun ? (init.signal ?? undefined) : undefined,
        requestHeaders:
          captureAdmission.capture && init.headers ? new Headers(init.headers) : undefined,
        requestBody: captureBody,
        transport: "http" as const,
        flowId: params.capture === false ? undefined : params.capture?.flowId,
        meta: {
          captureOrigin: "guarded-fetch",
          ...(params.auditContext ? { auditContext: params.auditContext } : {}),
          ...(params.capture === false ? {} : params.capture?.meta),
          ...(params.capture && params.capture.sensitiveRequestHeaderNames
            ? { sensitiveRequestHeaderNames: params.capture.sensitiveRequestHeaderNames }
            : {}),
        },
      };
      let initiated = false;
      try {
        response = await effect.initiate(() => {
          const beforeRequestResult: unknown = params.beforeRequest?.();
          if (isPromiseLike(beforeRequestResult)) {
            void Promise.resolve(beforeRequestResult).catch(() => undefined);
            throw new TypeError("beforeRequest must be synchronous.");
          }
          assertCurrent?.();
          initiated = true;
          return withOutboundHttpFamily(params.outboundHttpFamily, () => {
            try {
              return shouldUseRuntimeFetch
                ? fetchWithRuntimeDispatcher(parsedUrl.toString(), init)
                : captureAdmission.fetchImpl(parsedUrl.toString(), init);
            } finally {
              try {
                const observed: unknown = params.onDispatch?.(parsedUrl.origin);
                if (isPromiseLike(observed)) {
                  void Promise.resolve(observed).catch(() => undefined);
                }
              } catch {}
            }
          });
        });
      } catch (error) {
        if (initiated) {
          void captureAdmission.capture?.({ ...captureParams, error });
        }
        attachGuardedFetchDispatchFailure(error, {
          url: parsedUrl.toString(),
          proxied: dispatchProxied,
        });
        throw error;
      }
      params.onResponse?.(response.status);
      void captureAdmission.capture?.({ ...captureParams, response });

      if (isRedirectStatus(response.status)) {
        redirectCount += 1;
        if (redirectCount > maxRedirects) {
          throw new GuardedFetchRedirectError({ status: response.status, maxRedirects });
        }
        const location = response.headers.get("location");
        if (!location) {
          throw new Error(`Redirect missing location header (${response.status})`);
        }
        const nextParsedUrl = new URL(location, parsedUrl);
        const nextUrl = nextParsedUrl.toString();
        const retainedAuthorization = resolveRetainedAuthorizationForRedirect({
          init: currentInit,
          nextUrl: nextParsedUrl,
          hostnameAllowlist: params.retainAuthorizationRedirectHostnameAllowlist,
        });
        const crossOrigin = nextParsedUrl.origin !== parsedUrl.origin;
        if (crossOrigin && currentInit?.mode === "same-origin") {
          throw new Error("Cross-origin redirect refused for same-origin request");
        }
        if (crossOrigin && hasTrustedHostPodmanGatewayLinkLocalExemption(policyForUrl)) {
          throw new SsrFBlockedError(
            "Blocked cross-origin redirect from configured Podman host gateway",
          );
        }
        const methodRedirectInit = rewriteRedirectInit({
          init: currentInit,
          status: response.status,
          crossOrigin: false,
          allowUnsafeReplay: true,
        });
        if (crossOrigin) {
          const redirectedMethod = methodRedirectInit?.method?.toUpperCase() ?? "GET";
          const redirectedBody = methodRedirectInit?.body;
          if (
            params.rejectCrossOriginUnsafeRedirectReplay === true &&
            redirectedMethod !== "GET" &&
            redirectedMethod !== "HEAD" &&
            redirectedBody != null
          ) {
            throw new Error(
              `Refusing to follow cross-origin redirect for ${redirectedMethod} request body (${parsedUrl.origin} -> ${nextParsedUrl.origin})`,
            );
          }
        }
        currentInit = rewriteRedirectInit({
          init: methodRedirectInit,
          status: response.status,
          crossOrigin,
          allowUnsafeReplay: params.allowCrossOriginUnsafeRedirectReplay === true,
        });
        if (crossOrigin) {
          currentInit = retainSafeHeadersForCrossOriginRedirect(
            currentInit,
            params.originBoundHeaderNames,
          );
          currentInit = restoreRedirectAuthorization({
            init: currentInit,
            authorization: retainedAuthorization,
          });
        }
        const nextVisitKey = getRedirectVisitKey(nextUrl, currentInit);
        if (visited.has(nextVisitKey)) {
          throw new Error("Redirect loop detected");
        }
        visited.add(nextVisitKey);
        await releaseGuardedFetchHop(requestController, response, dispatcher, dispatcherLease);
        currentUrl = nextUrl;
        continue;
      }

      return {
        response:
          process.versions.bun && !(response instanceof Response)
            ? responseWithAbortSignal(response, init.signal ?? undefined)
            : response,
        signal,
        finalUrl: currentUrl,
        release: createGuardedFetchRelease(
          cleanup,
          requestController,
          response,
          dispatcher,
          dispatcherLease,
        ),
        refreshTimeout: refresh,
        dispatcherReused: dispatcherLease?.reused,
      };
    } catch (err) {
      if (err instanceof SsrFBlockedError) {
        const context = params.auditContext ?? "url-fetch";
        logWarn(
          `security: blocked URL fetch (${context}) targetOrigin=${parsedUrl.origin} reason=${err.message}`,
        );
      }
      cleanup();
      await releaseGuardedFetchHop(requestController, response, dispatcher, dispatcherLease);
      throw err;
    }
  }
}
