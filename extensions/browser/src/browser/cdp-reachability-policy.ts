import type { SsrFPolicy } from "openclaw/plugin-sdk/security-runtime";
import { normalizeHostname } from "openclaw/plugin-sdk/security-runtime";
import type { ResolvedBrowserProfile } from "./config.js";
import { BrowserProfileUnavailableError } from "./errors.js";
import { getBrowserProfileCapabilities } from "./profile-capabilities.js";
import {
  isCdpHostnameBlockedByPolicy,
  isCdpHostnameTrustedByPolicy,
  withExactHostnamePolicy,
} from "./ssrf-policy-helpers.js";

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
  const scopedPolicy = withExactHostnamePolicy(ssrfPolicy, cdpHost);
  cdpControlSourcePolicyByScopedPolicy.set(scopedPolicy, ssrfPolicy);
  return scopedPolicy;
}

function hasPolicyEntries(values?: string[]): boolean {
  return (values ?? []).some((value) => value.trim().length > 0);
}

function requiresPinnedChromeMcpCdpTransport(cdpPolicy: SsrFPolicy, cdpHost: string): boolean {
  const policyIntent = cdpControlSourcePolicyByScopedPolicy.get(cdpPolicy) ?? cdpPolicy;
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

export function resolveCdpReachabilityPolicy(
  profile: ResolvedBrowserProfile,
  ssrfPolicy: SsrFPolicy = {},
): SsrFPolicy {
  const capabilities = getBrowserProfileCapabilities(profile);
  if (!capabilities.isRemote && profile.cdpIsLoopback && profile.driver === "openclaw") {
    return withExactHostnamePolicy({ allowPrivateNetwork: true }, profile.cdpHost);
  }
  return withCdpControlHostname(profile, ssrfPolicy, capabilities.isRemote);
}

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
