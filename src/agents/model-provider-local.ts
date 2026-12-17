import { isCloudModelRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import {
  isCarrierGradeNatIpv4Address,
  isLoopbackIpAddress,
  isRfc1918Ipv4Address,
} from "@openclaw/net-policy/ip";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";

const SELF_HOSTED_PROVIDER_ID_PREFIXES = ["ollama", "lmstudio", "vllm", "sglang", "llama-cpp"];
const LOCAL_PROVIDER_AUTH_MARKERS = new Set(["custom-local", "ollama-local"]);
export const EXPLICIT_LOCAL_HOSTNAMES = new Set([
  "docker.orb.internal",
  "host.docker.internal",
  "host.orb.internal",
]);

export function isBareLocalProviderHostname(
  hostname: string,
  apiKey: unknown,
  hasLocalService = false,
): boolean {
  return (
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(hostname) &&
    (hasLocalService ||
      (typeof apiKey === "string" && LOCAL_PROVIDER_AUTH_MARKERS.has(apiKey.trim().toLowerCase())))
  );
}

function stripIpv6Brackets(hostname: string): string {
  return hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
}

function isLoopbackOrLocalHost(host: string): boolean {
  return (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host.endsWith(".local") ||
    isLoopbackIpAddress(host)
  );
}

export function isLocalProviderHostname(hostname: string): boolean {
  const host = stripIpv6Brackets(hostname);
  // Keep IPv6 link-local distinct from IPv4 169.254.0.0/16 cloud metadata.
  return (
    isLoopbackOrLocalHost(host) ||
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    /^fe[89ab][0-9a-f]:/.test(host) ||
    isRfc1918Ipv4Address(host) ||
    isCarrierGradeNatIpv4Address(host)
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
  additionalHostnames?: ReadonlySet<string>,
  apiKey?: string,
): boolean {
  try {
    const host = stripIpv6Brackets(normalizeLowercaseStringOrEmpty(new URL(baseUrl).hostname));
    return (
      isLoopbackOrLocalHost(host) ||
      additionalHostnames?.has(host) === true ||
      (apiKey !== undefined && isBareLocalProviderHostname(host, apiKey)) ||
      isRfc1918Ipv4Address(host)
    );
  } catch {
    return false;
  }
}
