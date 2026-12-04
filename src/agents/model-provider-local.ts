/** Shared local model-provider URL classification. */
import { isCloudModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import { isLoopbackIpAddress, isRfc1918Ipv4Address } from "@openclaw/net-policy/ip";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { ModelProviderConfig } from "../config/types.models.js";

const SELF_HOSTED_PROVIDER_ID_PREFIXES = ["ollama", "lmstudio", "vllm", "sglang", "llama-cpp"];
const LOCAL_PROVIDER_AUTH_MARKERS = new Set(["custom-local", "ollama-local"]);
const EXPLICIT_LOCAL_HOSTNAMES = new Set([
  "docker.orb.internal",
  "host.docker.internal",
  "host.orb.internal",
]);

export function isExplicitLocalProviderHostname(
  hostname: string,
  provider?: Pick<ModelProviderConfig, "apiKey" | "localService">,
): boolean {
  if (EXPLICIT_LOCAL_HOSTNAMES.has(hostname)) {
    return true;
  }
  const apiKey = provider?.apiKey;
  return (
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(hostname) &&
    (Boolean(provider?.localService) ||
      (typeof apiKey === "string" && LOCAL_PROVIDER_AUTH_MARKERS.has(apiKey.trim().toLowerCase())))
  );
}

/**
 * Local endpoints can stay silent during prompt evaluation. Classify the URL
 * hostname without DNS on this hot path. IPv4-mapped IPv6 deliberately covers
 * loopback only, matching the cron model preflight policy.
 */
export function isLocalProviderHostname(hostname: string): boolean {
  let host = hostname;
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    isLoopbackIpAddress(host) ||
    host.endsWith(".local")
  ) {
    return true;
  }
  // Require a full first hextet: fc::1 expands to 00fc, outside fc00::/7.
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) {
    return true;
  }
  // parseInt alone would accept 10.0.0.5evil and disable its watchdog.
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return false;
  }
  const octets = host.split(".").map((part) => Number.parseInt(part, 10));
  if (octets.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b] = octets;
  // Include RFC 1918 and shared CGNAT/Tailscale addresses.
  return (
    a === 10 ||
    (a === 172 && b !== undefined && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b !== undefined && b >= 64 && b <= 127)
  );
}

export function isSelfHostedProviderId(provider: string | undefined): boolean {
  const normalized = provider?.trim().toLowerCase();
  if (!normalized || normalized === "ollama-cloud") {
    return false;
  }
  return SELF_HOSTED_PROVIDER_ID_PREFIXES.some(
    (prefix) => normalized === prefix || normalized.startsWith(`${prefix}-`),
  );
}

/** A local relay alone does not make the model behind it local. */
export function isLocalGenerationModel(
  model: {
    provider: string;
    id: string;
    baseUrl: string;
    remote?: boolean;
  },
  responseModel?: string,
): boolean {
  if (
    model.remote ||
    isCloudModelRef(model.id) ||
    isCloudModelRef(responseModel) ||
    !isSelfHostedProviderId(model.provider)
  ) {
    return false;
  }
  const host = URL.parse(model.baseUrl)?.hostname;
  return Boolean(host && (isLocalProviderHostname(host) || EXPLICIT_LOCAL_HOSTNAMES.has(host)));
}

export function isLocalProviderBaseUrl(
  baseUrl: string,
  additionalHostname?: (hostname: string) => boolean,
): boolean {
  try {
    let host = normalizeLowercaseStringOrEmpty(new URL(baseUrl).hostname);
    if (host.startsWith("[") && host.endsWith("]")) {
      host = host.slice(1, -1);
    }
    return (
      host === "localhost" ||
      host === "0.0.0.0" ||
      host.endsWith(".local") ||
      additionalHostname?.(host) === true ||
      isLoopbackIpAddress(host) ||
      isRfc1918Ipv4Address(host)
    );
  } catch {
    return false;
  }
}
