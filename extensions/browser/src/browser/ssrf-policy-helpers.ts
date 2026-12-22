import {
  isPrivateNetworkAllowedByPolicy,
  matchesHostnameAllowlist,
  normalizeHostname,
  type SsrFPolicy,
} from "openclaw/plugin-sdk/security-runtime";
import { isLoopbackHost, isPrivateIpAddress } from "openclaw/plugin-sdk/ssrf-runtime";

const discoveredCdpAuthorityChangeByPolicy = new WeakMap<SsrFPolicy, boolean>();

export function allowsDiscoveredCdpAuthorityChange(ssrfPolicy: SsrFPolicy): boolean {
  const prepared = discoveredCdpAuthorityChangeByPolicy.get(ssrfPolicy);
  if (prepared !== undefined) {
    return prepared;
  }
  const hasExplicitAllowedHostnames = (ssrfPolicy.allowedHostnames ?? []).some(
    (hostname) => hostname.trim().length > 0,
  );
  return !hasExplicitAllowedHostnames && isPrivateNetworkAllowedByPolicy(ssrfPolicy);
}

export function isCdpHostnameTrustedByPolicy(
  ssrfPolicy: SsrFPolicy | undefined,
  hostname: string,
): boolean {
  const normalizedHostname = normalizeHostname(hostname);
  if (!normalizedHostname) {
    return false;
  }
  const allowedHostnames = (ssrfPolicy?.allowedHostnames ?? [])
    .map((pattern) => normalizeHostname(pattern))
    .filter(Boolean);
  if (allowedHostnames.length === 0) {
    return isPrivateNetworkAllowedByPolicy(ssrfPolicy);
  }
  if (allowedHostnames.some((pattern) => pattern === "*" || pattern === "*.")) {
    return true;
  }
  return matchesHostnameAllowlist(normalizedHostname, allowedHostnames);
}

export function isCdpHostnameBlockedByPolicy(
  ssrfPolicy: SsrFPolicy | undefined,
  hostname: string,
): boolean {
  const normalizedHostname = normalizeHostname(hostname);
  const blockedHostnames = (ssrfPolicy?.blockedHostnames ?? [])
    .map((pattern) => normalizeHostname(pattern))
    .filter(Boolean);
  if (!normalizedHostname || blockedHostnames.length === 0) {
    return false;
  }
  return matchesHostnameAllowlist(normalizedHostname, blockedHostnames);
}

export function isCdpEndpointBlockedByPolicy(
  cdpUrl: string,
  ssrfPolicy: SsrFPolicy = {},
): boolean {
  const hostname = normalizeHostname(new URL(cdpUrl).hostname);
  if (!hostname || isCdpHostnameBlockedByPolicy(ssrfPolicy, hostname)) {
    return true;
  }
  if (isLoopbackHost(hostname)) {
    return false;
  }
  if (isPrivateIpAddress(hostname)) {
    return true;
  }
  const hostnameAllowlist = (ssrfPolicy.hostnameAllowlist ?? [])
    .map((pattern) => normalizeHostname(pattern))
    .filter(Boolean);
  return hostnameAllowlist.length > 0 && !matchesHostnameAllowlist(hostname, hostnameAllowlist);
}

export function withExactHostnamePolicy(
  ssrfPolicy: SsrFPolicy | undefined,
  hostname: string,
): SsrFPolicy {
  const { allowedOrigins: _allowedOrigins, ...basePolicy } = ssrfPolicy ?? {};
  const scopedPolicy = {
    ...basePolicy,
    allowedHostnames: [hostname],
  };
  discoveredCdpAuthorityChangeByPolicy.set(
    scopedPolicy,
    allowsDiscoveredCdpAuthorityChange(ssrfPolicy ?? {}),
  );
  return scopedPolicy;
}
