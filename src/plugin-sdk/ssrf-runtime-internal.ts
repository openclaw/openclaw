import {
  isBlockedHostnameOrIp,
  isPrivateIpAddress,
  resolvePinnedHostnameWithPolicy,
  type LookupFn,
} from "../infra/net/ssrf.js";
import { assertHttpUrlTargetsPrivateNetwork } from "./ssrf-policy.js";

export { fetchConfiguredLocalOriginWithSsrFGuard } from "../infra/net/fetch-guard.js";
export { registerManagedProxyBrowserCdpBypass } from "../infra/net/proxy/proxy-lifecycle.js";

/** Check whether a parsed URL targets a blocked/loopback host or resolves exclusively to private IPs. */
export async function endpointTargetsPrivateNetwork(
  url: URL,
  params: {
    signal?: AbortSignal;
    lookupFn?: LookupFn;
    allowRfc2544BenchmarkRange?: boolean;
    resolvePinnedHostname?: typeof resolvePinnedHostnameWithPolicy;
    onDnsError?: (error: unknown) => boolean | Promise<boolean>;
  } = {},
): Promise<boolean> {
  if (isBlockedHostnameOrIp(url.hostname)) {
    return true;
  }
  const resolvePinned = params.resolvePinnedHostname ?? resolvePinnedHostnameWithPolicy;
  try {
    const pinned = await resolvePinned(url.hostname, {
      signal: params.signal,
      lookupFn: params.lookupFn,
      policy: {
        allowPrivateNetwork: true,
        ...(params.allowRfc2544BenchmarkRange ? { allowRfc2544BenchmarkRange: true } : {}),
      },
    });
    return pinned.addresses.every((address) => isPrivateIpAddress(address));
  } catch (error) {
    if (params.onDnsError) {
      return await params.onDnsError(error);
    }
    params.signal?.throwIfAborted();
    return false;
  }
}

/** Validate a provider base URL as either self-hosted private-network or strict public HTTPS. */
export async function validateSelfHostedOrStrictHttpBaseUrl(
  baseUrl: string,
  params: {
    providerLabel: string;
    signal?: AbortSignal;
    lookupFn?: LookupFn;
    allowRfc2544BenchmarkRange?: boolean;
  },
): Promise<"selfHosted" | "strict"> {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new Error(`${params.providerLabel} base URL must be a valid http:// or https:// URL.`);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${params.providerLabel} base URL must use http:// or https://.`);
  }

  if (parsed.protocol === "http:") {
    await assertHttpUrlTargetsPrivateNetwork(parsed.toString(), {
      signal: params.signal,
      lookupFn: params.lookupFn,
      dangerouslyAllowPrivateNetwork: true,
      errorMessage: `${params.providerLabel} HTTP base URL must target a trusted private or loopback host. Use https:// for public hosts.`,
    });
    return "selfHosted";
  }

  return (await endpointTargetsPrivateNetwork(parsed, {
    signal: params.signal,
    lookupFn: params.lookupFn,
    allowRfc2544BenchmarkRange: params.allowRfc2544BenchmarkRange ?? true,
  }))
    ? "selfHosted"
    : "strict";
}
