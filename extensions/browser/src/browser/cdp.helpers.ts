import { createHash } from "node:crypto";
import { redactCdpUrl } from "openclaw/plugin-sdk/browser-cdp";
import { collectErrorGraphCandidates, extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { redactToolPayloadText } from "openclaw/plugin-sdk/logging-core";
import { readProviderJsonResponse } from "openclaw/plugin-sdk/provider-http";
import {
  SsrFBlockedError,
  type SsrFPolicy,
  resolvePinnedHostnameWithPolicy,
} from "openclaw/plugin-sdk/security-runtime";
import { fetchWithSsrFGuard, isLoopbackHost } from "openclaw/plugin-sdk/ssrf-runtime";
import { getHeadersWithAuth, stripCdpUrlCredentials } from "./cdp-auth.js";
import { withManagedProxyForCdpUrl, withNoProxyForCdpUrl } from "./cdp-proxy-bypass.js";
import { CDP_HTTP_REQUEST_TIMEOUT_MS } from "./cdp-timeouts.js";
import { withCdpSocket } from "./cdp-websocket.js";
import { isCdpDnsResolutionError } from "./chrome.diagnostics.js";
import type { BrowserTabOwnership } from "./client.types.js";
import { BrowserCdpEndpointBlockedError } from "./errors.js";
import { resolveBrowserRateLimitMessage } from "./rate-limit-message.js";
import {
  allowsDiscoveredCdpAuthorityChange,
  isCdpHostnameTrustedByPolicy,
  withExactHostnamePolicy,
} from "./ssrf-policy-helpers.js";
import { normalizeBrowserTimerDelayMs } from "./timer-delay.js";

const CDP_URL_IN_TEXT_RE = /\b(?:https?|wss?):\/\/[^\s"'<>`]+/gi;

export { isLoopbackHost };
export { getHeadersWithAuth, stripCdpUrlCredentials } from "./cdp-auth.js";
export { openCdpWebSocket, withCdpSocket } from "./cdp-websocket.js";
export type { CdpSendFn } from "./cdp-websocket.js";
export { redactCdpUrl };

export function isWebSocketUrl(url: string): boolean {
  const parsed = URL.parse(url);
  return parsed?.protocol === "ws:" || parsed?.protocol === "wss:";
}

export function isDirectCdpWebSocketEndpoint(url: string): boolean {
  const parsed = URL.parse(url);
  return (
    (parsed?.protocol === "ws:" || parsed?.protocol === "wss:") &&
    /\/devtools\/(?:browser|page|worker|shared_worker|service_worker)\/[^/]/i.test(parsed.pathname)
  );
}

export async function resolveCdpWebSocketDiscovery(
  cdpUrl: string,
  readWebSocketUrl: (discoveryUrl: string) => Promise<string | undefined>,
): Promise<{ url: string; discovered: boolean } | null> {
  if (isDirectCdpWebSocketEndpoint(cdpUrl)) {
    return { url: cdpUrl, discovered: false };
  }
  const discoveryUrl = isWebSocketUrl(cdpUrl)
    ? normalizeCdpHttpBaseForJsonEndpoints(cdpUrl)
    : cdpUrl;
  const advertisedUrl = await readWebSocketUrl(discoveryUrl);
  if (advertisedUrl) {
    return { url: normalizeCdpWsUrl(advertisedUrl, discoveryUrl), discovered: true };
  }
  return isWebSocketUrl(cdpUrl) ? { url: cdpUrl, discovered: false } : null;
}

export function scopeCdpPolicyToConfiguredEndpoint(
  cdpUrl: string,
  ssrfPolicy: SsrFPolicy = {},
): SsrFPolicy {
  const hostname = new URL(cdpUrl).hostname;
  if (!isLoopbackHost(hostname) && !isCdpHostnameTrustedByPolicy(ssrfPolicy, hostname)) {
    return ssrfPolicy;
  }
  return withExactHostnamePolicy(ssrfPolicy, hostname);
}

type CdpEndpointSource =
  | { source?: "configured" }
  | { source: "discovered"; configuredUrl: string };
export type CdpEndpointPin = Awaited<ReturnType<typeof resolvePinnedHostnameWithPolicy>>;

function cdpEndpointAuthority(url: string): string {
  const parsed = new URL(url);
  const usesTls = parsed.protocol === "https:" || parsed.protocol === "wss:";
  const port = parsed.port || (usesTls ? "443" : "80");
  return `${usesTls ? "tls" : "plain"}://${parsed.hostname}:${port}`;
}

function assertDiscoveredCdpEndpointMatchesConfigured(
  discoveredUrl: string,
  configuredUrl: string,
  ssrfPolicy: SsrFPolicy,
): void {
  if (
    cdpEndpointAuthority(discoveredUrl) === cdpEndpointAuthority(configuredUrl) ||
    allowsDiscoveredCdpAuthorityChange(ssrfPolicy)
  ) {
    return;
  }
  throw new BrowserCdpEndpointBlockedError({
    cause: new SsrFBlockedError("discovered CDP endpoint changed configured authority"),
  });
}

export async function assertCdpEndpointAllowed(
  cdpUrl: string,
  ssrfPolicy: SsrFPolicy = {},
  options?: CdpEndpointSource,
): Promise<CdpEndpointPin> {
  if (options?.source === "discovered") {
    assertDiscoveredCdpEndpointMatchesConfigured(cdpUrl, options.configuredUrl, ssrfPolicy);
  }
  const parsed = new URL(cdpUrl);
  if (!["http:", "https:", "ws:", "wss:"].includes(parsed.protocol)) {
    throw new Error(`Invalid CDP URL protocol: ${parsed.protocol.replace(":", "")}`);
  }
  try {
    const policy =
      isLoopbackHost(parsed.hostname) && options?.source !== "discovered"
        ? withExactHostnamePolicy(ssrfPolicy, parsed.hostname)
        : ssrfPolicy;
    return await resolvePinnedHostnameWithPolicy(parsed.hostname, {
      policy,
    });
  } catch (error) {
    throw new BrowserCdpEndpointBlockedError({ cause: error });
  }
}

export function redactCdpErrorText(text: string): string {
  const redactedUrls = text.replace(CDP_URL_IN_TEXT_RE, (match) => redactCdpUrl(match) ?? match);
  return redactToolPayloadText(redactedUrls);
}

export function appendCdpPath(cdpUrl: string, path: string): string {
  const url = new URL(cdpUrl);
  const basePath = url.pathname.replace(/\/$/, "");
  const suffix = path.startsWith("/") ? path : `/${path}`;
  url.pathname = `${basePath}${suffix}`;
  return url.toString();
}

export function normalizeCdpWsUrl(wsUrl: string, cdpUrl: string): string {
  const ws = new URL(wsUrl);
  const cdp = new URL(cdpUrl);
  const isWildcardBind = ws.hostname === "0.0.0.0" || ws.hostname === "[::]";
  if ((isLoopbackHost(ws.hostname) || isWildcardBind) && !isLoopbackHost(cdp.hostname)) {
    ws.hostname = cdp.hostname;
    const cdpPort = cdp.port || (cdp.protocol === "https:" ? "443" : "80");
    ws.port = cdpPort;
    ws.protocol = cdp.protocol === "https:" ? "wss:" : "ws:";
  } else if (isLoopbackHost(ws.hostname) && isLoopbackHost(cdp.hostname)) {
    ws.hostname = cdp.hostname;
    if (!ws.port && cdp.port) {
      ws.port = cdp.port;
    }
  }
  if (cdp.protocol === "https:" && ws.protocol === "ws:") {
    ws.protocol = "wss:";
  }
  if (!ws.username && !ws.password && (cdp.username || cdp.password)) {
    ws.username = cdp.username;
    ws.password = cdp.password;
  }
  for (const [key, value] of cdp.searchParams.entries()) {
    if (!ws.searchParams.has(key)) {
      ws.searchParams.append(key, value);
    }
  }
  return ws.toString();
}

export function normalizeCdpHttpBaseForJsonEndpoints(cdpUrl: string): string {
  const url = URL.parse(cdpUrl);
  if (url) {
    if (url.protocol === "ws:") {
      url.protocol = "http:";
    } else if (url.protocol === "wss:") {
      url.protocol = "https:";
    }
    url.pathname = url.pathname.replace(/\/devtools\/browser\/.*$/, "");
    url.pathname = url.pathname.replace(/\/cdp$/, "");
    return url.toString().replace(/\/$/, "");
  }
  return cdpUrl
    .replace(/^ws:/, "http:")
    .replace(/^wss:/, "https:")
    .replace(/\/devtools\/browser\/.*$/, "")
    .replace(/\/cdp$/, "")
    .replace(/\/$/, "");
}

function fingerprintCdpIdentity(value: string): string {
  return `sha256:${createHash("sha256").update(value).digest("hex")}`;
}

export function canonicalCdpAuthority(url: URL, protocol = url.protocol): string {
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  const port = url.port || (protocol === "https:" || protocol === "wss:" ? "443" : "80");
  return `${protocol}//${hostname}:${port}`;
}

function canonicalCdpProfileIdentity(url: string): string {
  const parsed = new URL(url);
  const protocol =
    parsed.protocol === "ws:" ? "http:" : parsed.protocol === "wss:" ? "https:" : parsed.protocol;
  if (protocol !== "http:" && protocol !== "https:") {
    throw new Error("CDP profile identity requires an HTTP(S) or WebSocket endpoint");
  }
  const standardBrowserPath = /^\/devtools\/browser\/[A-Za-z0-9._-]+$/.test(parsed.pathname);
  const hasTokenShapedSegment =
    !standardBrowserPath && parsed.pathname.split("/").some((segment) => segment.length >= 24);
  if (hasTokenShapedSegment) {
    throw new Error("CDP profile endpoint path may contain credentials");
  }
  return canonicalCdpAuthority(parsed, protocol);
}

function canonicalBrowserWebSocketIdentity(url: string): string {
  const parsed = new URL(url);
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error("Browser websocket identity requires a WebSocket endpoint");
  }
  const pathMatch = parsed.pathname.match(/^\/devtools\/browser\/([A-Za-z0-9._-]+)$/);
  if (!pathMatch?.[1]) {
    throw new Error("Browser websocket identity path is not credential-free");
  }
  return `${canonicalCdpAuthority(parsed, parsed.protocol)}/devtools/browser/${pathMatch[1]}`;
}

type CdpTabOwnershipParams = {
  profileName: string;
  cdpUrl: string;
  nativeTargetId: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  ssrfPolicy: SsrFPolicy;
};

async function resolveCdpTabOwnershipContext(params: CdpTabOwnershipParams): Promise<{
  ownership: BrowserTabOwnership;
  browserWebSocketUrl?: string;
  browserWebSocketLookup?: CdpEndpointPin["lookup"];
}> {
  params.signal?.throwIfAborted();
  const cdpHttpBase = normalizeCdpHttpBaseForJsonEndpoints(params.cdpUrl);
  let version: { webSocketDebuggerUrl?: unknown };
  try {
    version = await fetchJson<{ webSocketDebuggerUrl?: unknown }>(
      appendCdpPath(cdpHttpBase, "/json/version"),
      params.timeoutMs,
      { signal: params.signal },
      params.ssrfPolicy,
    );
  } catch (error) {
    if (params.signal?.aborted) {
      throw params.signal.reason ?? error;
    }
    if (error instanceof BrowserCdpEndpointBlockedError) {
      throw error;
    }
    return {
      ownership: { status: "non-durable", reason: "browser-identity-lookup-failed" },
    };
  }
  params.signal?.throwIfAborted();
  const advertisedWebSocketUrl =
    typeof version.webSocketDebuggerUrl === "string" ? version.webSocketDebuggerUrl.trim() : "";
  if (!advertisedWebSocketUrl) {
    return { ownership: { status: "non-durable", reason: "browser-identity-unavailable" } };
  }
  try {
    const browserWebSocketUrl = normalizeCdpWsUrl(advertisedWebSocketUrl, cdpHttpBase);
    const pinned = await assertCdpEndpointAllowed(browserWebSocketUrl, params.ssrfPolicy, {
      source: "discovered",
      configuredUrl: params.cdpUrl,
    });
    return {
      ownership: {
        status: "durable",
        nativeTargetId: params.nativeTargetId,
        profileFingerprint: fingerprintCdpIdentity(
          JSON.stringify([params.profileName, canonicalCdpProfileIdentity(params.cdpUrl)]),
        ),
        browserInstanceFingerprint: fingerprintCdpIdentity(
          canonicalBrowserWebSocketIdentity(advertisedWebSocketUrl),
        ),
      },
      browserWebSocketUrl,
      browserWebSocketLookup: pinned?.lookup,
    };
  } catch (error) {
    if (error instanceof BrowserCdpEndpointBlockedError) {
      throw error;
    }
    return { ownership: { status: "non-durable", reason: "browser-identity-unavailable" } };
  }
}

export async function resolveCdpTabOwnership(
  params: CdpTabOwnershipParams,
): Promise<BrowserTabOwnership> {
  return (await resolveCdpTabOwnershipContext(params)).ownership;
}

export type CloseTrackedCdpTargetResult =
  | { status: "cancelled" | "closed" | "missing" | "ownership-mismatch" }
  | {
      status: "unavailable";
      reason:
        | Extract<BrowserTabOwnership, { status: "non-durable" }>["reason"]
        | "target-close-failed";
    };

export async function closeTrackedCdpTarget(
  params: CdpTabOwnershipParams & {
    expectedProfileFingerprint: string;
    expectedBrowserInstanceFingerprint: string;
    closeIfCurrent?: (
      dispatch: () => Promise<CloseTrackedCdpTargetResult>,
    ) => Promise<CloseTrackedCdpTargetResult>;
  },
): Promise<CloseTrackedCdpTargetResult> {
  const resolved = await resolveCdpTabOwnershipContext(params);
  if (resolved.ownership.status !== "durable" || !resolved.browserWebSocketUrl) {
    return {
      status: "unavailable",
      reason:
        resolved.ownership.status === "non-durable"
          ? resolved.ownership.reason
          : "browser-identity-unavailable",
    };
  }
  if (
    resolved.ownership.profileFingerprint !== params.expectedProfileFingerprint ||
    resolved.ownership.browserInstanceFingerprint !== params.expectedBrowserInstanceFingerprint
  ) {
    return { status: "ownership-mismatch" };
  }
  params.signal?.throwIfAborted();
  try {
    return await withCdpSocket(
      resolved.browserWebSocketUrl,
      async (send) => {
        params.signal?.throwIfAborted();
        const response = await send("Target.getTargets");
        params.signal?.throwIfAborted();
        const targetInfos =
          response && typeof response === "object"
            ? (response as { targetInfos?: unknown }).targetInfos
            : undefined;
        if (!Array.isArray(targetInfos)) {
          return { status: "unavailable", reason: "target-lookup-failed" } as const;
        }
        const exists = targetInfos.some(
          (target) =>
            target &&
            typeof target === "object" &&
            (target as { targetId?: unknown }).targetId === params.nativeTargetId,
        );
        if (!exists) {
          return { status: "missing" } as const;
        }
        const dispatch = async (): Promise<CloseTrackedCdpTargetResult> => {
          try {
            params.signal?.throwIfAborted();
            const closeResponse = await send("Target.closeTarget", {
              targetId: params.nativeTargetId,
            });
            params.signal?.throwIfAborted();
            return closeResponse &&
              typeof closeResponse === "object" &&
              (closeResponse as { success?: unknown }).success === true
              ? ({ status: "closed" } as const)
              : ({ status: "unavailable", reason: "target-close-failed" } as const);
          } catch (error) {
            if (String(error).includes("No target with given id found")) {
              return { status: "missing" } as const;
            }
            throw error;
          }
        };
        return params.closeIfCurrent ? await params.closeIfCurrent(dispatch) : await dispatch();
      },
      {
        commandTimeoutMs: params.timeoutMs,
        handshakeTimeoutMs: params.timeoutMs,
        handshakeRetries: 0,
        lookup: resolved.browserWebSocketLookup,
      },
    );
  } catch (error) {
    if (params.signal?.aborted) {
      throw params.signal.reason ?? error;
    }
    if (error instanceof BrowserCdpEndpointBlockedError) {
      throw error;
    }
    return { status: "unavailable", reason: "target-lookup-failed" };
  }
}

export type CdpBlockReason = "private" | "blocklist" | "allowlist" | "authority-change";

/**
 * Single mapping from a failed diagnostic to the operator remedy. Status,
 * attachment errors, and Doctor all render the same remedy for a given
 * diagnostic: discovery-phase denials direct the operator to the redirect
 * destination, everything else maps the policy reason.
 */
export function formatCdpDiagnosticRemedy(
  diagnostic:
    | {
        ok: false;
        discoveryPhase?: true;
        redirectDestination?: string;
        policyReason?: CdpBlockReason;
      }
    | { ok: true },
  reason: CdpBlockReason,
  profileName?: string,
): string {
  if (!diagnostic.ok && diagnostic.discoveryPhase === true) {
    const destination = diagnostic.redirectDestination
      ? ` at ${diagnostic.redirectDestination}`
      : "";
    return (
      `The discovery redirect targets a denied endpoint${destination}. ` +
      "Review the redirect destination (the Location of the discovery response) and " +
      (reason === "blocklist"
        ? "remove it from browser.ssrfPolicy.blockedHostnames if it is trusted."
        : reason === "allowlist"
          ? "allow it for this endpoint or review the hostname allowlist policy."
          : "grant it via browser.ssrfPolicy.allowedHostnames, or set " +
            "browser.ssrfPolicy.dangerouslyAllowPrivateNetwork=true if this network is trusted.")
    );
  }
  return formatCdpBlockRemedy(reason, profileName);
}

/**
 * Single mapping from a policy-block reason to the operator remedy. Status,
 * attachment errors, and Doctor all render the same remedy for a given reason.
 */
export function formatCdpBlockRemedy(reason: CdpBlockReason, profileName?: string): string {
  if (reason === "blocklist") {
    return (
      "The hostname matches browser.ssrfPolicy.blockedHostnames. Remove it from that list " +
      "if this endpoint is trusted."
    );
  }
  if (reason === "authority-change") {
    return (
      `Chrome advertises a debugger endpoint with a different authority than the configured ` +
      `cdpUrl${profileName ? ` (browser.profiles.${profileName}.cdpUrl)` : ""}. Point cdpUrl at ` +
      "the endpoint Chrome actually advertises, or allow the discovered authority change via " +
      "browser.ssrfPolicy."
    );
  }
  if (reason === "allowlist") {
    return (
      "The hostname is denied by a hostname allowlist on this OpenClaw install. " +
      "Review the gateway hostname allowlist policy for this endpoint."
    );
  }
  return (
    "Add the host to browser.ssrfPolicy.allowedHostnames, or set " +
    "browser.ssrfPolicy.dangerouslyAllowPrivateNetwork=true if this network is trusted. " +
    "See https://docs.openclaw.ai/tools/browser/configuration#ssrf-policy."
  );
}

export type CdpFailureClassification =
  | { kind: "policy-blocked"; reason: CdpBlockReason }
  | { kind: "dns"; terminal: boolean }
  | { kind: "other" };

export function classifyCdpFailure(error: unknown): CdpFailureClassification {
  if (error instanceof BrowserCdpEndpointBlockedError) {
    // A resolver failure wrapped by the CDP guard is still a DNS failure, not a
    // policy denial — the guard wraps every rejected endpoint, including
    // unresolvable hostnames.
    if (isCdpDnsResolutionError(error)) {
      return { kind: "dns", terminal: !containsEaiAgainCandidate(error) };
    }
    const cause = error.cause instanceof SsrFBlockedError ? error.cause.message : undefined;
    if (cause?.includes("configured blocklist")) {
      return { kind: "policy-blocked", reason: "blocklist" };
    }
    if (cause?.includes("not in allowlist")) {
      return { kind: "policy-blocked", reason: "allowlist" };
    }
    if (cause?.includes("changed configured authority")) {
      return { kind: "policy-blocked", reason: "authority-change" };
    }
    return { kind: "policy-blocked", reason: "private" };
  }
  const dnsError = isCdpDnsResolutionError(error);
  if (dnsError) {
    return { kind: "dns", terminal: !containsEaiAgainCandidate(error) };
  }
  return { kind: "other" };
}

function containsEaiAgainCandidate(error: unknown): boolean {
  return collectErrorGraphCandidates(error, ({ cause, errors }) => [
    cause,
    ...(Array.isArray(errors) ? errors : []),
  ]).some(
    (candidate) =>
      extractErrorCode(candidate) === "EAI_AGAIN" ||
      (candidate instanceof Error && candidate.message.includes("EAI_AGAIN")),
  );
}

type CdpFetchResult = {
  response: Response;
  release: () => Promise<void>;
};

export async function fetchJson<T>(
  url: string,
  timeoutMs = CDP_HTTP_REQUEST_TIMEOUT_MS,
  init?: RequestInit,
  ssrfPolicy?: SsrFPolicy,
): Promise<T> {
  const { response, release } = await fetchCdpChecked(url, timeoutMs, init, ssrfPolicy);
  try {
    return await readProviderJsonResponse<T>(response, "cdp-json");
  } finally {
    await release();
  }
}

export async function fetchCdpChecked(
  url: string,
  timeoutMs = CDP_HTTP_REQUEST_TIMEOUT_MS,
  init?: RequestInit,
  ssrfPolicy: SsrFPolicy = {},
): Promise<CdpFetchResult> {
  const ctrl = new AbortController();
  const t = setTimeout(ctrl.abort.bind(ctrl), normalizeBrowserTimerDelayMs(timeoutMs));
  const signal = init?.signal ? AbortSignal.any([ctrl.signal, init.signal]) : ctrl.signal;
  let response: Response | undefined;
  let guardedRelease: (() => Promise<void>) | undefined;
  let released = false;
  const release = async () => {
    if (released) {
      return;
    }
    released = true;
    clearTimeout(t);
    ctrl.abort();
    try {
      if (response && !response.bodyUsed) {
        await response.body?.cancel();
      }
    } catch {
    } finally {
      await guardedRelease?.();
    }
  };
  try {
    const requestHeaders = init?.headers;
    const headers = getHeadersWithAuth(
      url,
      requestHeaders instanceof Headers || Array.isArray(requestHeaders)
        ? Object.fromEntries(new Headers(requestHeaders))
        : requestHeaders,
    );
    const fetchUrl = stripCdpUrlCredentials(url);
    const res = await withManagedProxyForCdpUrl(fetchUrl, () =>
      withNoProxyForCdpUrl(fetchUrl, async () => {
        const parsedUrl = new URL(fetchUrl);
        const policy = isLoopbackHost(parsedUrl.hostname)
          ? withExactHostnamePolicy(ssrfPolicy, parsedUrl.hostname)
          : ssrfPolicy;
        const guarded = await fetchWithSsrFGuard({
          url: fetchUrl,
          init: { ...init, headers },
          signal,
          policy,
          auditContext: "browser-cdp",
        });
        guardedRelease = guarded.release;
        response = guarded.response;
        return response;
      }),
    );
    if (!res.ok) {
      if (res.status === 429) {
        throw new Error(resolveBrowserRateLimitMessage(url, res.headers.get("retry-after")));
      }
      throw new Error(`HTTP ${res.status}`);
    }
    return { response: res, release };
  } catch (error) {
    await release();
    if (error instanceof SsrFBlockedError) {
      throw new BrowserCdpEndpointBlockedError({ cause: error });
    }
    throw error;
  }
}

export async function fetchOk(
  url: string,
  timeoutMs = CDP_HTTP_REQUEST_TIMEOUT_MS,
  init?: RequestInit,
  ssrfPolicy?: SsrFPolicy,
): Promise<void> {
  const { release } = await fetchCdpChecked(url, timeoutMs, init, ssrfPolicy);
  await release();
}
