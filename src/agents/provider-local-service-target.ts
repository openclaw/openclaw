import { isCanonicalDottedDecimalIPv4, isLoopbackIpAddress } from "@openclaw/net-policy/ip";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type {
  ModelProviderConfig,
  ModelProviderLocalServiceConfig,
} from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderLocalServiceReconciler } from "./provider-local-service-reconcile.js";
import { resolveConfiguredRequestHeaders } from "./provider-request-config.js";

const CONFIGURED_HEADERS = Symbol.for("openclaw.localServiceConfiguredHeaders");

export type ProviderLocalServiceTarget = {
  providerId: string;
  baseUrl: string;
  headers?: HeadersInit;
  service?: ModelProviderLocalServiceConfig & {
    providerName?: string;
    [CONFIGURED_HEADERS]?: ReadonlyMap<string, string>;
  };
  reconcile?: ProviderLocalServiceReconciler | undefined;
  onReadinessWait?: (waiting: boolean) => void;
};

export type ConfiguredProviderLocalServiceTarget = Omit<ProviderLocalServiceTarget, "service">;

export type ProviderLocalServiceLease = { release: () => void };

export function configuredLocalService(
  provider: Pick<ModelProviderConfig, "localService" | "name"> & { headers?: unknown },
  chat?: Pick<Parameters<typeof resolveConfiguredRequestHeaders>[0], "providerHeaders" | "request">,
): ProviderLocalServiceTarget["service"] {
  const service = provider.localService;
  if (!service) {
    return undefined;
  }
  const configured = chat
    ? resolveConfiguredRequestHeaders(chat).extraHeaders
    : isRecord(provider.headers)
      ? provider.headers
      : undefined;
  const headers = new Map<string, string>();
  for (const [name, value] of Object.entries(configured ?? {})) {
    const key = normalizeLowercaseStringOrEmpty(name);
    if (key && typeof value === "string" && value.trim()) {
      headers.set(key, value.trim());
    }
  }
  return {
    ...service,
    ...(provider.name ? { providerName: provider.name } : {}),
    ...(headers.size ? { [CONFIGURED_HEADERS]: headers } : {}),
  };
}

export function configuredHealthHeaders(
  service: NonNullable<ProviderLocalServiceTarget["service"]>,
  request: Headers | undefined,
  resolveValue: (value: string) => string,
): Headers | undefined {
  const configured = service[CONFIGURED_HEADERS];
  if (!configured || !request) {
    return undefined;
  }
  const headers = new Headers();
  for (const [name, value] of request) {
    const expected = configured.get(name);
    if (expected !== undefined && resolveValue(expected) === resolveValue(value)) {
      headers.set(name, value);
    }
  }
  return [...headers].length ? headers : undefined;
}

export type AcquireConfiguredProviderLocalService = (
  target: ConfiguredProviderLocalServiceTarget,
  signal?: AbortSignal | null,
) => Promise<ProviderLocalServiceLease | undefined>;

export function resolveConfiguredProviderLocalServiceTarget(
  config: OpenClawConfig,
  target: ConfiguredProviderLocalServiceTarget,
): ProviderLocalServiceTarget | undefined {
  const provider = config.models?.providers?.[target.providerId];
  if (!provider?.localService) {
    return undefined;
  }
  if (!isConfiguredProviderBaseUrl(target.baseUrl, readConfiguredProviderBaseUrl(provider))) {
    throw new Error(`Local endpoint must match models.providers.${target.providerId}.baseUrl`);
  }
  return { ...target, service: configuredLocalService(provider) };
}

function readConfiguredProviderBaseUrl(
  provider: { baseUrl?: string; baseURL?: unknown } | undefined,
): string | undefined {
  const baseUrl = provider?.baseUrl?.trim();
  const baseURL = typeof provider?.baseURL === "string" ? provider.baseURL.trim() : "";
  return baseUrl || baseURL || undefined;
}

function normalizeProviderBaseUrl(value: string): string | undefined {
  const trimmed = value.trim();
  const candidate = /^[a-z][a-z\d+.-]*:\/\//iu.test(trimmed) ? trimmed : `http://${trimmed}`;
  const url = URL.parse(candidate);
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return undefined;
  }
  url.search = "";
  url.hash = "";
  url.pathname = url.pathname.replace(/\/+$/u, "") || "/";
  return url.toString().replace(/\/$/u, "");
}

function configuredProviderBaseUrlVariants(value: string): Set<string> {
  const normalized = normalizeProviderBaseUrl(value);
  const root = normalized?.replace(/\/v1$/iu, "");
  return normalized && root ? new Set([normalized, root, `${root}/v1`]) : new Set();
}

function isLoopbackProviderBaseUrl(value: string): boolean {
  const normalized = normalizeProviderBaseUrl(value);
  if (!normalized) {
    return false;
  }
  const hostname = new URL(normalized).hostname.toLowerCase();
  if (hostname === "localhost" || hostname === "[::1]") {
    return true;
  }
  return isCanonicalDottedDecimalIPv4(hostname) && isLoopbackIpAddress(hostname);
}

function isConfiguredProviderBaseUrl(targetBaseUrl: string, configuredBaseUrl?: string): boolean {
  const target = normalizeProviderBaseUrl(targetBaseUrl);
  if (!target) {
    return false;
  }
  const configured = configuredBaseUrl?.trim();
  if (!configured) {
    return isLoopbackProviderBaseUrl(target);
  }
  return configuredProviderBaseUrlVariants(configured).has(target);
}
