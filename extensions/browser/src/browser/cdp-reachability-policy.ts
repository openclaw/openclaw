/**
 * SSRF policy adjustments for Chrome DevTools Protocol reachability checks.
 *
 * CDP control-plane probes may target loopback even when page navigation policy
 * is stricter, so this module scopes the exception to browser control only.
 */
import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { normalizeHostname } from "openclaw/plugin-sdk/security-runtime";
import type { ResolvedBrowserProfile } from "./config.js";
import { BrowserProfileUnavailableError } from "./errors.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import {
  isCdpHostnameBlockedByPolicy,
  isCdpHostnameTrustedByPolicy,
  withExactHostnamePolicy,
  withExactCdpEndpointPolicy,
} from "./ssrf-policy-helpers.js";

// Synthetic exact-host CDP policies must retain the operator's original intent;
// otherwise Chrome MCP cannot distinguish default control-plane scoping from a
// user-authored restriction that genuinely requires pinned transport.
const cdpControlSourcePolicyByScopedPolicy = new WeakMap<SsrFPolicy, SsrFPolicy>();

function withCdpControlHostname(
  profile: ResolvedBrowserProfile,
  ssrfPolicy: SsrFPolicy,
  requireAllowlistMatch: boolean,
): SsrFPolicy {
  const cdpHost = normalizeHostname(profile.cdpHost);
  if (!cdpHost) {
    return ssrfPolicy;
  }
  if (requireAllowlistMatch && !isCdpHostnameTrustedByPolicy(ssrfPolicy, cdpHost)) {
    return ssrfPolicy;
  }
  const scopedPolicy = withExactCdpEndpointPolicy(ssrfPolicy, profile.cdpUrl);
  cdpControlSourcePolicyByScopedPolicy.set(scopedPolicy, ssrfPolicy);
  return scopedPolicy;
}

function hasPolicyEntries(values?: string[]): boolean {
  return (values ?? []).some((value) => value.trim().length > 0);
}

function requiresPinnedChromeMcpCdpTransport(cdpPolicy: SsrFPolicy, cdpHost: string): boolean {
  const policyIntent = cdpControlSourcePolicyByScopedPolicy.get(cdpPolicy) ?? cdpPolicy;
  // A blocklist only restricts this endpoint when its own host is denied;
  // unrelated denials must not disable a trusted explicit CDP endpoint.
  const hasScopedPolicy =
    policyIntent.allowRfc2544BenchmarkRange === true ||
    policyIntent.allowIpv6UniqueLocalRange === true ||
    hasPolicyEntries(policyIntent.allowedHostnames) ||
    hasPolicyEntries(policyIntent.hostnameAllowlist) ||
    isCdpHostnameBlockedByPolicy(policyIntent, cdpHost) ||
    hasPolicyEntries(policyIntent.allowedOrigins);
  return !(
    !hasScopedPolicy &&
    (policyIntent.dangerouslyAllowPrivateNetwork === true ||
      policyIntent.allowPrivateNetwork === true)
  );
}

/** The one CDP policy of a profile's control connection; every CDP request of the profile uses it. */
export function resolveCdpReachabilityPolicy(
  profile: ResolvedBrowserProfile,
  ssrfPolicy: SsrFPolicy = {},
): SsrFPolicy {
  const capabilities = getBrowserProfileCapabilities(profile);
  // The browser SSRF policy protects page/network navigation, not OpenClaw's
  // own local CDP control plane. Explicit local loopback CDP profiles get a
  // named private-network grant for their own CDP host, so a Docker port map
  // or a restarted local Chrome still connects whatever the page policy says.
  if (!capabilities.isRemote && profile.cdpIsLoopback && profile.driver === "openclaw") {
    return withExactHostnamePolicy({ allowPrivateNetwork: true }, profile.cdpHost);
  }
  // Configured local relays are control-plane endpoints even when page policy
  // excludes loopback. Remote CDP hosts must still satisfy an explicit
  // allowedHostnames before their control policy is narrowed.
  return withCdpControlHostname(profile, ssrfPolicy, capabilities.isRemote);
}

/** Alias used by callers that treat reachability and control as one CDP policy. */
export const resolveCdpControlPolicy = resolveCdpReachabilityPolicy;

export function assertChromeMcpCdpTransportAllowed(
  profile: ResolvedBrowserProfile,
  cdpPolicy: SsrFPolicy,
): void {
  if (profile.driver !== "existing-session" || !profile.cdpUrl) {
    return;
  }
  if (!requiresPinnedChromeMcpCdpTransport(cdpPolicy, profile.cdpHost)) {
    return;
  }
  throw new BrowserProfileUnavailableError(
    `Browser profile "${profile.name}" uses Chrome MCP with an explicit CDP endpoint, but the active Browser CDP policy requires OpenClaw to pin the approved endpoint. Chrome MCP cannot carry that pinned transport across its subprocess boundary. Use driver "openclaw" for guarded CDP endpoints, or remove cdpUrl and browserUrl/wsEndpoint mcpArgs from this existing-session profile so Chrome MCP attaches to a host-local Chrome profile.`,
  );
}
