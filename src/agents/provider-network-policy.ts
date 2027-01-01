import { isIP } from "node:net";
import { markLocalLoopbackConnectionRefused } from "@openclaw/ai/internal/shared";
import {
  isCloudMetadataIpAddress,
  isLinkLocalIpAddress,
  isLoopbackIpAddress,
  isRfc8215LocalUseNat64Ipv6Address,
  parseCanonicalIpAddress,
} from "@openclaw/net-policy/ip";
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

function normalizeLoopbackHostname(hostname: string): string {
  return hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "");
}

function isLoopbackProviderHostname(hostname: string): boolean {
  const host = normalizeLoopbackHostname(hostname);
  return host === "localhost" || isLoopbackIpAddress(host);
}

function readConfiguredLoopbackEndpoint(
  baseUrl: string | undefined,
  url: string,
): { hostname: string; port: number } | undefined {
  const baseOrigin = resolveHttpOrigin(baseUrl);
  const requestOrigin = resolveHttpOrigin(url);
  if (!baseUrl || !baseOrigin || requestOrigin !== baseOrigin) {
    return undefined;
  }
  const parsed = URL.parse(baseUrl);
  if (!parsed || !isLoopbackProviderHostname(parsed.hostname)) {
    return undefined;
  }
  const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  return Number.isInteger(port) && port > 0
    ? { hostname: normalizeLoopbackHostname(parsed.hostname), port }
    : undefined;
}

function refusedSocketMatchesConfiguredLoopback(
  socket: unknown,
  endpoint: { hostname: string; port: number },
): boolean {
  const record = asOptionalRecord(socket);
  if (
    !record ||
    record.code !== "ECONNREFUSED" ||
    record.syscall !== "connect" ||
    record.port !== endpoint.port ||
    typeof record.address !== "string"
  ) {
    return false;
  }
  return isIP(endpoint.hostname)
    ? record.address === endpoint.hostname
    : isLoopbackProviderHostname(record.address);
}

function isDirectSocketFailure(candidate: unknown): boolean {
  const record = asOptionalRecord(candidate);
  return Boolean(
    record &&
    (record.syscall === "connect" ||
      ((typeof record.address === "string" || typeof record.port === "number") &&
        typeof record.code === "string")),
  );
}

function isConfirmedConfiguredLoopbackRefusal(
  error: unknown,
  endpoint: { hostname: string; port: number },
): boolean {
  const budget = 16;
  const pending = [error];
  let matched = false;
  for (const current of pending) {
    if (!(current instanceof Error)) {
      return false;
    }
    if (isDirectSocketFailure(current)) {
      if (!refusedSocketMatchesConfiguredLoopback(current, endpoint)) {
        return false;
      }
      matched = true;
    }
    const cause = Object.getOwnPropertyDescriptor(current, "cause")?.value;
    if (cause !== undefined) {
      if (pending.length >= budget) {
        return false;
      }
      pending.push(cause);
    }
    if (current instanceof AggregateError) {
      const errors = Object.getOwnPropertyDescriptor(current, "errors")?.value;
      if (!Array.isArray(errors) || errors.length > budget - pending.length) {
        return false;
      }
      for (const member of errors) {
        if (pending.length >= budget) {
          return false;
        }
        pending.push(member);
      }
    }
  }
  return matched;
}

export function withConfirmedLoopbackRefusal(
  error: unknown,
  params: {
    baseUrl?: string;
    url: string;
    proxied: boolean;
    receivedResponse: boolean;
  },
): unknown {
  const endpoint =
    params.proxied || params.receivedResponse
      ? undefined
      : readConfiguredLoopbackEndpoint(params.baseUrl, params.url);
  if (
    !endpoint ||
    !isConfirmedConfiguredLoopbackRefusal(error, endpoint) ||
    !(error instanceof Error)
  ) {
    return error;
  }
  return markLocalLoopbackConnectionRefused(error);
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

export function withModelProviderNetworkRemediation(
  error: unknown,
  params: {
    baseUrl?: string;
    providerId: string;
    url: string;
  },
): unknown {
  const baseOrigin = resolveHttpOrigin(params.baseUrl);
  const requestOrigin = resolveHttpOrigin(params.url);
  const hostname = normalizeProviderOriginHostname(params.baseUrl);
  if (
    !(error instanceof SsrFBlockedError) ||
    !baseOrigin ||
    requestOrigin !== baseOrigin ||
    !hostname ||
    !isRfc8215LocalUseNat64Ipv6Address(hostname)
  ) {
    return error;
  }
  return new SsrFBlockedError(
    `Configured model provider ${params.providerId} uses local-use NAT64 origin ` +
      `${baseOrigin}, which OpenClaw blocks by default. Move the provider to a ` +
      `loopback, LAN, or tailnet address, or set ` +
      `models.providers.${params.providerId}.request.allowPrivateNetwork=true only for an ` +
      `operator-controlled endpoint. Original block: ${error.message}`,
  );
}
