/**
 * Validates page navigation URLs and redirect chains before or after browser
 * navigation while accounting for browser proxy routing.
 */
import { isIP } from "node:net";
import {
  isPrivateNetworkAllowedByPolicy,
  matchesHostnameAllowlist,
  normalizeHostname,
  resolvePinnedHostnameWithPolicy,
  type LookupFn,
  type SsrFPolicy,
} from "openclaw/plugin-sdk/security-runtime";
import { isOperatorOnlyBrowserPageUrl } from "./cdp-target-filter.js";

const NETWORK_NAVIGATION_PROTOCOLS = new Set(["http:", "https:"]);
const SAFE_NON_NETWORK_URLS = new Set(["about:blank"]);
const BROWSER_NAVIGATION_CREDENTIALS_BLOCKED_MESSAGE =
  "Navigation blocked: URL-embedded credentials are not supported for page navigation. Set HTTP Basic auth with `openclaw browser set credentials <username> <password>` or use an authenticated browser profile.";

function isAllowedNonNetworkNavigationUrl(parsed: URL): boolean {
  // Keep non-network navigation explicit; about:blank is the only allowed bootstrap URL.
  return SAFE_NON_NETWORK_URLS.has(parsed.href);
}

export class InvalidBrowserNavigationUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidBrowserNavigationUrlError";
  }
}

/** Parse a page-navigation URL and reject credentials before any transport dispatch. */
export function parseBrowserNavigationUrl(url: string): URL {
  const rawUrl = url.trim();
  if (!rawUrl) {
    throw new InvalidBrowserNavigationUrlError("url is required");
  }

  const parsed = URL.parse(rawUrl);
  if (!parsed) {
    const diagnostic = rawUrl.includes("@") ? "[redacted credential-bearing URL]" : rawUrl;
    throw new InvalidBrowserNavigationUrlError(`Invalid URL: ${diagnostic}`);
  }

  if (parsed.username || parsed.password) {
    throw new InvalidBrowserNavigationUrlError(BROWSER_NAVIGATION_CREDENTIALS_BLOCKED_MESSAGE);
  }
  return parsed;
}

export type BrowserNavigationPolicyOptions = {
  ssrfPolicy?: SsrFPolicy;
  browserProxyMode?: BrowserNavigationProxyMode;
  /** Live authority for an invocation-scoped navigation exception. */
  assertNavigationCurrent?: () => void;
  /** Operator's Control UI request opening a new tab; never set for agent or CLI callers. */
  allowOperatorPages?: true;
  /**
   * Policy without this invocation's grants. The tab keeps it for documents the
   * page requests after the invocation ends.
   */
  standingSsrfPolicy?: SsrFPolicy;
};

/** Describes whether the browser itself is routing page traffic through a proxy. */
export type BrowserNavigationProxyMode = "direct" | "explicit-browser-proxy";

/** Minimal request shape used to walk browser redirect chains. */
type BrowserNavigationRequestLike = {
  url(): string;
  redirectedFrom(): BrowserNavigationRequestLike | null;
};

/** Build a navigation-policy object while omitting default direct proxy mode. */
export function withBrowserNavigationPolicy(
  ssrfPolicy?: SsrFPolicy,
  opts?: Pick<
    BrowserNavigationPolicyOptions,
    "browserProxyMode" | "assertNavigationCurrent" | "allowOperatorPages" | "standingSsrfPolicy"
  >,
): BrowserNavigationPolicyOptions {
  return {
    ...(ssrfPolicy ? { ssrfPolicy } : {}),
    ...(opts?.allowOperatorPages ? { allowOperatorPages: true } : {}),
    ...(opts?.standingSsrfPolicy ? { standingSsrfPolicy: opts.standingSsrfPolicy } : {}),
    ...(opts?.assertNavigationCurrent
      ? { assertNavigationCurrent: opts.assertNavigationCurrent }
      : {}),
    ...(opts?.browserProxyMode && opts.browserProxyMode !== "direct"
      ? { browserProxyMode: opts.browserProxyMode }
      : {}),
  };
}

/** Return true when a URL needs redirect inspection under strict policy. */
export function requiresInspectableBrowserNavigationRedirectsForUrl(
  url: string,
  ssrfPolicy?: SsrFPolicy,
): boolean {
  if (ssrfPolicy?.dangerouslyAllowPrivateNetwork !== false) {
    return false;
  }
  return NETWORK_NAVIGATION_PROTOCOLS.has(URL.parse(url)?.protocol ?? "");
}

function isExplicitlyAllowedBrowserHostname(hostname: string, ssrfPolicy?: SsrFPolicy): boolean {
  const normalizedHostname = normalizeHostname(hostname);
  const allowedHostnames = (ssrfPolicy?.allowedHostnames ?? [])
    .map((pattern) => normalizeHostname(pattern))
    .filter(Boolean);
  return allowedHostnames.length > 0
    ? matchesHostnameAllowlist(normalizedHostname, allowedHostnames)
    : false;
}

/** Assert that a requested browser navigation URL is policy-allowed. */
export async function assertBrowserNavigationAllowed(
  opts: {
    url: string;
    lookupFn?: LookupFn;
    signal?: AbortSignal;
  } & BrowserNavigationPolicyOptions,
): Promise<void> {
  opts.signal?.throwIfAborted();
  opts.assertNavigationCurrent?.();
  const parsed = parseBrowserNavigationUrl(opts.url);

  if (!NETWORK_NAVIGATION_PROTOCOLS.has(parsed.protocol)) {
    if (
      isAllowedNonNetworkNavigationUrl(parsed) ||
      (opts.allowOperatorPages === true && isOperatorOnlyBrowserPageUrl(parsed.href))
    ) {
      return;
    }
    throw new InvalidBrowserNavigationUrlError(
      `Navigation blocked: unsupported protocol "${parsed.protocol}"`,
    );
  }

  // Browser proxy routing hides the final connect target from this process.
  // Only block when the browser profile is known to be proxy-routed; Gateway
  // provider proxy env alone is not proof of browser page proxy behavior.
  if (
    opts.browserProxyMode === "explicit-browser-proxy" &&
    !isPrivateNetworkAllowedByPolicy(opts.ssrfPolicy)
  ) {
    throw new InvalidBrowserNavigationUrlError(
      "Navigation blocked: strict browser SSRF policy cannot be enforced while this browser profile is proxy-routed",
    );
  }

  // Browser navigations happen in Chromium's network stack, not Node's. In
  // strict mode, a hostname-based URL would be resolved twice by different
  // resolvers, so Node-side pinning cannot guarantee the browser connects to
  // the same address that passed policy checks.
  if (
    opts.ssrfPolicy &&
    opts.ssrfPolicy.dangerouslyAllowPrivateNetwork === false &&
    !isPrivateNetworkAllowedByPolicy(opts.ssrfPolicy) &&
    isIP(normalizeHostname(parsed.hostname)) === 0 &&
    !isExplicitlyAllowedBrowserHostname(parsed.hostname, opts.ssrfPolicy)
  ) {
    throw new InvalidBrowserNavigationUrlError(
      "Navigation blocked: strict browser SSRF policy requires an IP-literal URL because browser DNS rebinding protections are unavailable for hostname-based navigation",
    );
  }

  await resolvePinnedHostnameWithPolicy(parsed.hostname, {
    lookupFn: opts.lookupFn,
    policy: opts.ssrfPolicy,
    signal: opts.signal,
  });
  opts.assertNavigationCurrent?.();
}

/**
 * Preflight a Chrome MCP navigation. Chrome MCP dispatches through opaque
 * `navigate_page`/`new_page` tool calls, so strict policy cannot fence redirect
 * hops before Chrome sends them and refuses network navigation instead.
 */
export async function assertChromeMcpNavigationAllowed(
  opts: { url: string } & BrowserNavigationPolicyOptions,
): Promise<void> {
  await assertBrowserNavigationAllowed(opts);
  if (requiresInspectableBrowserNavigationRedirectsForUrl(opts.url, opts.ssrfPolicy)) {
    throw new InvalidBrowserNavigationUrlError(
      'Navigation blocked: strict browser SSRF policy requires redirect-hop inspection, which existing-session (Chrome MCP) profiles cannot provide; use a profile with driver "openclaw" for strict navigation',
    );
  }
}

/**
 * Best-effort post-navigation guard for final page URLs.
 * Only validates network URLs (http/https) and about:blank to avoid false
 * positives on browser-internal error pages (e.g. chrome-error://). In strict
 * mode this intentionally re-applies the hostname gate after redirects.
 */
export async function assertBrowserNavigationResultAllowed(
  opts: {
    url: string;
    lookupFn?: LookupFn;
    signal?: AbortSignal;
  } & BrowserNavigationPolicyOptions,
): Promise<void> {
  opts.signal?.throwIfAborted();
  const rawUrl = opts.url.trim();
  if (!rawUrl) {
    return;
  }
  const parsed = URL.parse(rawUrl);
  if (!parsed) {
    return;
  }
  if (
    NETWORK_NAVIGATION_PROTOCOLS.has(parsed.protocol) ||
    isAllowedNonNetworkNavigationUrl(parsed)
  ) {
    await assertBrowserNavigationAllowed(opts);
  }
}

/**
 * Assert that every frame a page-wide read can reach is policy-allowed. A read
 * returns the content of each frame, not only the tab's own document, so the
 * tab URL alone does not authorize it. Frames sharing a host share one check.
 */
export async function assertBrowserFramesAllowed(
  opts: {
    urls: Iterable<string>;
    lookupFn?: LookupFn;
    signal?: AbortSignal;
  } & BrowserNavigationPolicyOptions,
): Promise<void> {
  const { urls, ...policy } = opts;
  const byHost = new Map<string, string>();
  for (const url of urls) {
    const parsed = URL.parse(url.trim());
    byHost.set(
      parsed && NETWORK_NAVIGATION_PROTOCOLS.has(parsed.protocol) ? parsed.host : url,
      url,
    );
  }
  await Promise.all(
    [...byHost.values()].map((url) => assertBrowserNavigationResultAllowed({ url, ...policy })),
  );
}

/** Assert that every URL in a browser redirect chain is policy-allowed. */
export async function assertBrowserNavigationRedirectChainAllowed(
  opts: {
    request?: BrowserNavigationRequestLike | null;
    lookupFn?: LookupFn;
    signal?: AbortSignal;
  } & BrowserNavigationPolicyOptions,
): Promise<void> {
  opts.signal?.throwIfAborted();
  const chain: string[] = [];
  let current = opts.request ?? null;
  while (current) {
    chain.push(current.url());
    current = current.redirectedFrom();
  }
  for (const url of chain.toReversed()) {
    await assertBrowserNavigationAllowed({
      url,
      lookupFn: opts.lookupFn,
      ssrfPolicy: opts.ssrfPolicy,
      browserProxyMode: opts.browserProxyMode,
      assertNavigationCurrent: opts.assertNavigationCurrent,
      allowOperatorPages: opts.allowOperatorPages,
      signal: opts.signal,
    });
  }
}
