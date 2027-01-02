import {
  isCloudMetadataIpAddress,
  isLinkLocalIpAddress,
  isLoopbackIpAddress,
  isRfc8215LocalUseNat64Ipv6Address,
  normalizeIpAddress,
  parseCanonicalIpAddress,
} from "@openclaw/net-policy/ip";
import {
  collectNestedErrorCandidates,
  extractErrorCodeOrErrno,
} from "@openclaw/normalization-core/error-coercion";
import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  mergeSsrFPolicies,
  ssrfPolicyFromHttpBaseUrlFakeIpHostnameAllowlist,
  ssrfPolicyFromHttpBaseUrlAllowedOrigin,
  SsrFBlockedError,
  type SsrFPolicy,
} from "../infra/net/ssrf.js";

const BLOCKED_EXACT_ORIGIN_TRUST_HOSTNAME_LABELS = new Set(["instance-data"]);

function resolveHttpOrigin(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const parsed = URL.parse(value);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return undefined;
  }
  parsed.hostname = parsed.hostname.replace(/\.+$/, "");
  return parsed.origin.toLowerCase();
}

function normalizeProviderOriginHostname(value: unknown): string | undefined {
  if (typeof value !== "string" || !value.trim()) {
    return undefined;
  }
  const parsed = URL.parse(value);
  if (!parsed || (parsed.protocol !== "http:" && parsed.protocol !== "https:")) {
    return undefined;
  }
  return parsed.hostname.trim().toLowerCase().replace(/\.+$/, "") || undefined;
}

export function resolveProviderTransportSsrFPolicy(params: {
  baseUrl?: string;
  url: string;
  allowPrivateNetwork?: boolean;
  trustConfiguredBaseUrlOrigin?: boolean;
}): SsrFPolicy | undefined {
  const baseUrl = params.baseUrl;
  const baseOrigin = resolveHttpOrigin(baseUrl);
  const requestOrigin = resolveHttpOrigin(params.url);
  const requestMatchesBaseOrigin =
    baseUrl !== undefined && Boolean(baseOrigin) && requestOrigin === baseOrigin;
  const hostname = requestMatchesBaseOrigin ? normalizeProviderOriginHostname(baseUrl) : undefined;
  const eligibleHostname =
    hostname &&
    !hostname
      .split(".")
      .filter(Boolean)
      .some(
        (label) =>
          label.includes("metadata") || BLOCKED_EXACT_ORIGIN_TRUST_HOSTNAME_LABELS.has(label),
      );
  const baseUrlOriginPolicy =
    requestMatchesBaseOrigin &&
    params.trustConfiguredBaseUrlOrigin &&
    eligibleHostname &&
    !isLinkLocalIpAddress(hostname) &&
    !isCloudMetadataIpAddress(hostname) &&
    !isRfc8215LocalUseNat64Ipv6Address(hostname)
      ? ssrfPolicyFromHttpBaseUrlAllowedOrigin(baseUrl)
      : undefined;
  const fakeIpPolicy =
    requestMatchesBaseOrigin && eligibleHostname && !parseCanonicalIpAddress(hostname)
      ? ssrfPolicyFromHttpBaseUrlFakeIpHostnameAllowlist(baseUrl)
      : undefined;
  return mergeSsrFPolicies(
    baseUrlOriginPolicy,
    fakeIpPolicy,
    params.allowPrivateNetwork ? { allowPrivateNetwork: true } : undefined,
  );
}

function refusalTargetsConfiguredEndpoint(
  refusal: Record<string, unknown>,
  baseUrl: string,
): boolean {
  const parsed = URL.parse(baseUrl);
  if (!parsed) {
    return false;
  }
  const port = refusal.port;
  const address = refusal.address;
  if (typeof port !== "number" || !Number.isFinite(port) || typeof address !== "string") {
    return false;
  }
  const expectedPort = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  if (port !== expectedPort) {
    return false;
  }
  const hostname = parsed.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (hostname === "localhost") {
    return isLoopbackIpAddress(address);
  }
  const expectedAddress = normalizeIpAddress(hostname);
  return expectedAddress !== undefined && expectedAddress === normalizeIpAddress(address);
}

export function withModelProviderNetworkRemediation(
  error: unknown,
  params: {
    baseUrl?: string;
    providerId: string;
    url: string;
    managedLocalService?: boolean;
    proxied?: boolean;
  },
): unknown {
  const baseOrigin = resolveHttpOrigin(params.baseUrl);
  const requestOrigin = resolveHttpOrigin(params.url);
  const hostname = normalizeProviderOriginHostname(params.baseUrl);
  if (
    error instanceof SsrFBlockedError &&
    baseOrigin &&
    requestOrigin === baseOrigin &&
    hostname &&
    isRfc8215LocalUseNat64Ipv6Address(hostname)
  ) {
    return new SsrFBlockedError(
      `Configured model provider ${params.providerId} uses local-use NAT64 origin ` +
        `${baseOrigin}, which OpenClaw blocks by default. Move the provider to a ` +
        `loopback, LAN, or tailnet address, or set ` +
        `models.providers.${params.providerId}.request.allowPrivateNetwork=true only for an ` +
        `operator-controlled endpoint. Original block: ${error.message}`,
    );
  }
  if (
    !params.managedLocalService &&
    !params.proxied &&
    baseOrigin &&
    requestOrigin === baseOrigin &&
    hostname &&
    (hostname === "localhost" || isLoopbackIpAddress(hostname)) &&
    params.baseUrl
  ) {
    const baseUrl = params.baseUrl;
    const socketAttempts = collectNestedErrorCandidates(error)
      .map(asOptionalRecord)
      .filter(
        (candidate): candidate is Record<string, unknown> =>
          candidate !== undefined &&
          typeof candidate.port === "number" &&
          Number.isFinite(candidate.port) &&
          typeof candidate.address === "string",
      );
    const endpointAttempts = socketAttempts.filter((candidate) =>
      refusalTargetsConfiguredEndpoint(candidate, baseUrl),
    );
    const refusalRecord = endpointAttempts.find(
      (candidate) => extractErrorCodeOrErrno(candidate) === "ECONNREFUSED",
    );
    if (
      refusalRecord &&
      socketAttempts.length === endpointAttempts.length &&
      socketAttempts.every((candidate) => extractErrorCodeOrErrno(candidate) === "ECONNREFUSED")
    ) {
      const message =
        typeof refusalRecord.message === "string" && refusalRecord.message.trim()
          ? refusalRecord.message
          : "connect ECONNREFUSED";
      return Object.assign(new Error(message, { cause: error }), {
        code: Symbol.for("openclaw.local_model_connection_refused"),
      });
    }
  }
  return error;
}
