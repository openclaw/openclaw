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

export function isLocalProviderHostname(hostname: string): boolean {
  let host = hostname;
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  host = host.replace(/\.$/, "");
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    isLoopbackIpAddress(host) ||
    host.endsWith(".local")
  ) {
    return true;
  }
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) {
    return true;
  }
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return false;
  }
  const octets = host.split(".").map((part) => Number.parseInt(part, 10));
  if (octets.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return false;
  }
  const [a, b] = octets;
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
    const parsedHost = normalizeLowercaseStringOrEmpty(new URL(baseUrl).hostname);
    const bracketless =
      parsedHost.startsWith("[") && parsedHost.endsWith("]") ? parsedHost.slice(1, -1) : parsedHost;
    const dotted = bracketless.replace(/\.$/, "");
    return (
      dotted === "localhost" ||
      dotted === "0.0.0.0" ||
      dotted.endsWith(".local") ||
      additionalHostnames?.has(bracketless) === true ||
      (apiKey !== undefined && isBareLocalProviderHostname(bracketless, apiKey)) ||
      isLoopbackIpAddress(dotted) ||
      isRfc1918Ipv4Address(dotted) ||
      isCarrierGradeNatIpv4Address(dotted)
    );
  } catch {
    return false;
  }
}
