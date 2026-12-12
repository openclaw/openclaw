// Guarded fetch runtime enforces SSRF checks, DNS pinning, redirect policy, and
// trusted proxy modes around provider/network requests.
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

export type GuardedFetchOptions = {
  url: string;
  /** Bounded transport attribution supplied by the caller's network owner. */
  outboundHttpFamily?: OutboundHttpFamily;
  fetchImpl?: FetchLike;
  /** Final synchronous check after transport preparation and before each request or redirect. */
  beforeRequest?: () => void | undefined;
  /** Observes response headers for each hop, including redirects, before cleanup. */
  onResponse?: (status: number) => void;
  init?: RequestInit;
  capture?:
    | false
    | {
        flowId?: string;
        meta?: Record<string, unknown>;
        sensitiveRequestHeaderNames?: readonly string[];
      };
  maxRedirects?: number;
  /**
   * Allow replaying unsafe request methods and bodies across cross-origin redirects.
   * Sensitive cross-origin headers (for example Authorization/Cookie) are still stripped.
   * Defaults to false.
   */
  allowCrossOriginUnsafeRedirectReplay?: boolean;
  /** Reject cross-origin redirects that would replay an unsafe body. Mutually exclusive with allow. */
  rejectCrossOriginUnsafeRedirectReplay?: boolean;
  timeoutMs?: number;
  /** Header/body inactivity budget; does not impose a whole-stream or connect deadline. */
  streamTimeoutMs?: number;
  signal?: AbortSignal;
  requireHttps?: boolean;
  policy?: SsrFPolicy;
  lookupFn?: LookupFn;
  dispatcherPolicy?: PinnedDispatcherPolicy;
  /** Internal source for ordinary env-proxy routing; does not change managed proxy policy. */
  proxyEnv?: NodeJS.ProcessEnv;
  /** Resolve a synchronous per-hop override so redirects can change proxy or direct routing. */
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
  /** Internal opt-in for reusing freshly revalidated, direct pinned dispatchers. */
  dispatcherPool?: PinnedDispatcherPool;
};

export type GuardedFetchResult = {
  response: Response;
  /** The request's existing caller/deadline signal, active until release. */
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
  requireDirectLoopback?: boolean;
  /** Preserve ambient Undici env-proxy routing for each eligible URL while keeping strict checks otherwise. */
  useEnvProxyForEligibleUrls?: boolean;
};

type GuardedFetchConfiguredLocalOriginOptions = GuardedFetchOptions & {
  configuredLocalOriginBaseUrl: string;
  requireDirectLoopback?: boolean;
  /** Check the exact configured Podman origin's host-only link-local exception. */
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
  // This flag relaxes an outbound-network security boundary. Keep exact lowercase
  // tokens so whitespace or case variation cannot accidentally widen access.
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
  // Legacy proxy flags map to the explicit trusted env-proxy mode; strict is the
  // default for user-influenced URLs.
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
  // Explicit proxies are operator-configured, but the proxy host still needs
  // basic URL and private-network validation before target validation proceeds.
  if (!dispatcherPolicy || dispatcherPolicy.mode !== "explicit-proxy") {
    return;
  }
  let parsedProxyUrl: URL;
  try {
    parsedProxyUrl = new URL(dispatcherPolicy.proxyUrl);
  } catch {
    throw new Error("Invalid explicit proxy URL");
  }
  // SOCKS resolves target DNS remotely; only the existing trusted-proxy mode
  // can delegate that check. Strict callers must retain local DNS pinning.
  const trustedSocks = trustedProxy && ["socks:", "socks5:"].includes(parsedProxyUrl.protocol);
  if (!["http:", "https:"].includes(parsedProxyUrl.protocol) && !trustedSocks) {
    throw new Error("Explicit proxy URL must use http or https");
  }
  const proxyPolicy: SsrFPolicy | undefined =
    policy || dispatcherPolicy.allowPrivateProxy === true
      ? {
          ...policy,
          // The proxy hostname is operator-configured, not user input. Target-scoped
          // allowlists must not reject a configured proxy host before the request
          // target gets checked against that same allowlist below.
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

function retainSafeHeadersForCrossOriginRedirect(init?: RequestInit): RequestInit | undefined {
  if (!init?.headers) {
    return init;
  }
  return { ...init, headers: retainSafeRedirectHeaders(init.headers) };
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

async function fetchWithSsrFGuardInternal(
  params: GuardedFetchInternalOptions,
): Promise<GuardedFetchResult> {
  const assertCurrent = captureGuardedFetchRequestAuthority();
  const envProxyOptions = params.proxyEnv && {
    // Empty options prevent the agent from falling back to the wrapper's process env.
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
  // Admission precedes DNS and transport awaits. Capture must not resolve a new
  // session after a delayed request outlives its original capture generation.
  // Bypass only our exact global wrapper so its owner cannot also record.
  const captureAdmission = await prepareGuardedFetchCapture(params, defaultFetch);

  const maxRedirects =
    typeof params.maxRedirects === "number" && Number.isFinite(params.maxRedirects)
      ? Math.max(0, Math.floor(params.maxRedirects))
      : DEFAULT_MAX_REDIRECTS;
  const mode = resolveGuardedFetchMode(params);

  // Compose the caller signal before the deadline can mask init.signal.
  const { signal, cleanup, refresh } = buildTimeoutAbortSignal({
    timeoutMs: params.timeoutMs,
    signal: params.signal ?? params.init?.signal ?? undefined,
    operation: "fetchWithSsrFGuard",
    url: params.url,
  });

  let finished = false;
  const finishRequest = async (releaseDispatcher?: () => Promise<void>) => {
    if (finished) {
      return;
    }
    finished = true;
    cleanup();
    await releaseDispatcher?.();
  };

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
      await finishRequest();
      throw new Error("Invalid URL: must be http or https");
    }
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      await finishRequest();
      throw new Error("Invalid URL: must be http or https");
    }
    if (params.requireHttps === true && parsedUrl.protocol !== "https:") {
      await finishRequest();
      throw new Error("URL must use https");
    }

    let dispatcher: Dispatcher | null = null;
    let assertDirectLoopback: (() => void) | undefined;
    let dispatcherLease: PinnedDispatcherLease | undefined;
    let response: Response | undefined;
    const requestController = new AbortController();
    const releaseDispatcher = async () => {
      // Release only this hop's transport, including capture tees, before returning its pool lease.
      requestController.abort();
      await cancelUnreadResponseBody(response);
      await (dispatcherLease ? dispatcherLease.release() : closeDispatcher(dispatcher));
    };
    // Resolve inside the redirect loop so exact-origin trust never carries across origins.
    // The link-local gateway exemption is applied per exact-origin hop on top.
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

      // Trusted env-proxy, managed proxy, and pinDns=false can skip local DNS
      // pinning, so keep the pre-DNS hostname/IP policy checks from the pinned path.
      if (canUseTrustedEnvProxy || canUseManagedProxy || params.pinDns === false) {
        assertHostnameAllowedWithPolicy(parsedUrl.hostname, policyForUrl);
      }

      if (params.requireDirectLoopback) {
        const pinned = await resolvePinnedHostname();
        assertDirectLoopback = () => {
          if (
            !shouldUseConfiguredLocalOriginManagedProxyBypass({
              url: parsedUrl,
              managedProxyBypass: params.managedProxyBypass,
              resolvedAddresses: pinned.addresses,
            })
          ) {
            throw new SsrFBlockedError("A direct loopback connection is required");
          }
        };
        assertDirectLoopback();
        dispatcher = createPinnedDispatcher(
          pinned,
          undefined,
          policyForUrl,
          timeoutMs,
          streamTimeoutMs,
        );
      } else if (canUseTrustedEnvProxy) {
        dispatcher = createHttp1EnvHttpProxyAgent(
          { ...streamTimeouts, ...envProxyOptions },
          timeoutMs,
        );
      } else if (canUseManagedProxy) {
        if (shouldCheckManagedProxyBypass) {
          const pinned = await resolvePinnedHostname();
          dispatcher = shouldUseConfiguredLocalOriginManagedProxyBypass({
            url: parsedUrl,
            managedProxyBypass: params.managedProxyBypass,
            resolvedAddresses: pinned.addresses,
          })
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
                  // An explicitly proxied loopback must not inherit Undici's ambient bypass list.
                  noProxy: "",
                  // Target certificate trust belongs to the tunneled endpoint,
                  // never to the separately authenticated managed proxy.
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
        // Explicit proxy targets are still checked against the caller's hostname
        // policy, but the proxy does the DNS resolution for the final target.
        assertHostnameAllowedWithPolicy(parsedUrl.hostname, policyForUrl);
        dispatcher = createPolicyDispatcherWithoutPinnedDns(
          dispatcherPolicy,
          timeoutMs,
          streamTimeoutMs,
        );
      } else if (canUseMockedFetchWithoutDns) {
        // Test-installed fetch mocks should stay hermetic. Host/IP policy still runs;
        // real fetches continue through pinned DNS below.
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
        if (
          params.dispatcherPool &&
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
            // Host exemptions live outside the policy's JSON shape.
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
        // Node 24.16–24.19 Blob streams pin the request's async context. Fresh per-hop
        // bytes also avoid Fetch's unused body tee while preserving immutable replay.
        const body = init.body;
        const headers = new Headers(init.headers);
        if (!headers.has("content-length")) {
          headers.set("content-length", String(body.size));
        }
        if (!headers.has("content-type") && body.type) {
          headers.set("content-type", body.type);
        }
        init.headers = headers;
        // This is the caller's immutable Blob, not an unbounded network Response.
        // nosemgrep: security.opengrep.ghsa-p536-vvpp-9mc8.openclaw.web-fetch-or-media-unbounded-response-read
        const bytes = new Uint8Array(await body.arrayBuffer());
        init.body = bytes;
        captureBody = captureAdmission.capture ? Buffer.from(bytes) : captureBody;
      }

      // Explicit caller stubs and test-installed fetch mocks should win.
      // Otherwise, fall back to undici's fetch whenever we attach a dispatcher,
      // because the default global fetch path will not honor per-request
      // dispatchers.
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
      // Only transport rejection belongs here, not policy or capture failures.
      let initiated = false;
      try {
        response = await effect.initiate(() => {
          const beforeRequestResult: unknown = params.beforeRequest?.();
          if (isPromiseLike(beforeRequestResult)) {
            void Promise.resolve(beforeRequestResult).catch(() => undefined);
            throw new TypeError("beforeRequest must be synchronous.");
          }
          assertCurrent?.();
          assertDirectLoopback?.();
          initiated = true;
          return withOutboundHttpFamily(params.outboundHttpFamily, () =>
            shouldUseRuntimeFetch
              ? fetchWithRuntimeDispatcher(parsedUrl.toString(), init)
              : captureAdmission.fetchImpl(parsedUrl.toString(), init),
          );
        });
      } catch (error) {
        if (initiated) {
          void captureAdmission.capture?.({ ...captureParams, error });
        }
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
        // The guard follows redirects manually, so enforce the caller's request mode before the next hop.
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
          currentInit = retainSafeHeadersForCrossOriginRedirect(currentInit);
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
        await releaseDispatcher();
        currentUrl = nextUrl;
        continue;
      }

      return {
        // oxlint-disable-next-line no-warning-comments -- removal awaits an upstream Bun runtime fix.
        // TODO: Remove once Bun propagates post-header aborts through Undici body streams.
        response:
          process.versions.bun && !(response instanceof Response)
            ? responseWithAbortSignal(response, init.signal ?? undefined)
            : response,
        signal,
        finalUrl: currentUrl,
        release: async () => finishRequest(releaseDispatcher),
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
      await finishRequest(releaseDispatcher);
      throw err;
    }
  }
}
