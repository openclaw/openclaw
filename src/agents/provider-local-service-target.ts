import { createHash } from "node:crypto";
import { isCanonicalDottedDecimalIPv4, isLoopbackIpAddress } from "@openclaw/net-policy/ip";
import {
  resolveMergedModelProviderEntry,
  resolveMergedModelProviderModels,
} from "../config/model-provider-config.js";
import type {
  ModelProviderConfig,
  ModelProviderLocalServiceConfig,
} from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { ProviderLocalServiceReconciler } from "./provider-local-service-reconcile.js";

/** Exact provider endpoint whose optional local process should be leased. */
export type ProviderLocalServiceTarget = {
  providerId: string;
  baseUrl: string;
  headers?: HeadersInit;
  service?: ModelProviderLocalServiceConfig & { providerName?: string };
  reconcile?: ProviderLocalServiceReconciler | undefined;
  /** Reports readiness waits only; reconciliation and request work stay outside. */
  onReadinessWait?: (waiting: boolean) => void;
  /**
   * A chat-open preload: its health checks follow no redirect and leave the health URL's origin
   * for nothing. It takes no server that fails its own check and restarts no running one. A
   * request that joins its start makes the start's remaining checks the request's.
   */
  forChatPreload?: boolean;
};

/** Configured provider endpoint whose host-owned local service may be leased. */
export type ConfiguredProviderLocalServiceTarget = Omit<
  ProviderLocalServiceTarget,
  "service" | "forChatPreload"
>;

/** Lease returned for a started or already-running local provider service. */
export type ProviderLocalServiceLease = { release: () => void; dispatched?: () => void };

export function configuredLocalService(
  provider: Pick<ModelProviderConfig, "localService" | "name">,
): ProviderLocalServiceTarget["service"] {
  const service = provider.localService;
  return service && provider.name ? { ...service, providerName: provider.name } : service;
}

/** Host-injected acquisition hook that cannot supply process configuration. */
export type AcquireConfiguredProviderLocalService = (
  target: ConfiguredProviderLocalServiceTarget,
  signal?: AbortSignal | null,
) => Promise<ProviderLocalServiceLease | undefined>;

// Service configs taken from models.providers, whatever their idleStopMs was at the time.
const configuredServices = new WeakSet<ModelProviderLocalServiceConfig>();

/** Records that a service config came from models.providers, so its uses follow that provider. */
export function markConfiguredLocalService(service: ModelProviderLocalServiceConfig): void {
  configuredServices.add(service);
}

// The configured baseUrl that admitted a configured acquirer's endpoint, which can be its root or
// /v1 alias; undefined when the provider sets none and a loopback endpoint was admitted.
const admittingRoutes = new WeakMap<ProviderLocalServiceTarget, string | undefined>();

export function resolveConfiguredProviderLocalServiceTarget(
  config: OpenClawConfig,
  target: ConfiguredProviderLocalServiceTarget,
  forChatPreload?: boolean,
): ProviderLocalServiceTarget | undefined {
  const provider = config.models?.providers?.[target.providerId];
  if (!provider?.localService) {
    return undefined;
  }
  if (!matchesConfiguredProviderBaseUrl(target.baseUrl, provider)) {
    throw new Error(`Local endpoint must match models.providers.${target.providerId}.baseUrl`);
  }
  const service = configuredLocalService(provider);
  if (service) {
    markConfiguredLocalService(service);
  }
  // Only the host sets forChatPreload; a plugin's target never carries it.
  const resolved = { ...target, service, forChatPreload };
  admittingRoutes.set(resolved, readConfiguredProviderBaseUrl(provider));
  return resolved;
}

export function resolveHealthUrl(
  service: Pick<ModelProviderLocalServiceConfig, "healthUrl">,
  baseUrl: string,
): string {
  // The lookbehind starts a match only at the first slash of a run, so a long run of slashes
  // that is not at the end costs linear time, not quadratic.
  return service.healthUrl?.trim() || `${baseUrl.replace(/(?<!\/)\/+$/, "")}/models`;
}

/** One managed process per provider, command line, environment and health URL. */
export function localServiceKey(
  provider: string,
  service: ModelProviderLocalServiceConfig,
  healthUrl: string,
): string {
  return JSON.stringify({
    provider,
    command: service.command,
    args: service.args ?? [],
    cwd: service.cwd ?? "",
    envHash: hashStringRecord(service.env),
    healthUrl,
  });
}

function hashStringRecord(record: Record<string, string> | undefined): string {
  const sorted = Object.entries(record ?? {}).toSorted(([left], [right]) =>
    left.localeCompare(right),
  );
  return createHash("sha256").update(JSON.stringify(sorted)).digest("hex");
}

export function buildHealthProbeHeaders(
  ...inputs: (HeadersInit | undefined)[]
): Headers | undefined {
  const headers = new Headers();
  for (const input of inputs) {
    if (!input) {
      continue;
    }
    for (const [key, value] of new Headers(input)) {
      if (value.trim().length > 0 && value.trim().toLowerCase() !== "null") {
        headers.set(key, value);
      }
    }
  }
  return [...headers].length > 0 ? headers : undefined;
}

/**
 * The one owner of which unload time a use of this process (a lease or a run's hold) follows:
 * the published provider config's idleStopMs while that config describes the same process (the
 * provider as the model resolver merges its config keys, under the key it resolved to when the
 * use began, or for a use that began while it was missing, the first key a later config resolves;
 * an entry under another key, also one that differs only by case, never counts), otherwise the
 * use's own value. It
 * describes the process while its baseUrl still declares the route the use was admitted by, or one
 * of its model rows declares the use's own endpoint (rows as the model resolver merges rows with
 * one id, where the earliest row that sets a baseUrl wins; a row admits no lease, so it names only
 * the process its own requests start; routes compared by the health request each builds, as
 * written, since that request names the process: a root and its /v1 alias, or two queries, are two
 * declarations), and its service gives the use's endpoint the same process key. The route the use
 * was admitted by is the configured baseUrl for a configured acquirer's target, else the use's own
 * endpoint. Once the use
 * is bound, an explicit health URL names the process by itself, so a route edit that keeps it
 * still describes it. Each config is looked at anew, so a provider missing at one moment counts
 * again once it describes the process. A use follows the published provider when its service
 * config came from models.providers (a resolved model, also one resolved before an edit, or the
 * configured acquirer), sets no idleStopMs of its own, or sets the published one; only a caller's
 * own service with a different idleStopMs keeps its own. A provider's own idleStopMs replaces the
 * global setting for every process of that provider, also one its config no longer describes or
 * describes through no route of its own (an endpoint from the model catalog): such a use keeps its
 * own value, and without one never unloads, as before the global setting existed.
 */
export function idleStopMsForOwner(
  publishedConfig: OpenClawConfig,
  key: string,
  use: Pick<ProviderLocalServiceTarget, "providerId" | "baseUrl">,
  owner: ModelProviderLocalServiceConfig,
): (config: OpenClawConfig) => number | undefined {
  const { providerId, baseUrl } = use;
  const { idleStopMs } = owner;
  const admittedBy = admittingRoutes.has(use) ? admittingRoutes.get(use) : baseUrl;
  const declares = (route: string | undefined) => isSameConfiguredRoute(route, admittedBy);
  // The config key the use's provider resolved to when the use began (case kept), or, while it
  // resolved to none, the first one a later config resolves; only that key's entry counts.
  let entryKey = resolveMergedModelProviderEntry(publishedConfig, providerId)?.providerKey;
  const findProvider = (config: OpenClawConfig) => {
    const entry = resolveMergedModelProviderEntry(config, entryKey ?? providerId);
    entryKey ??= entry?.providerKey;
    return entry?.providerKey === entryKey ? entry?.providerConfig : undefined;
  };
  const configuredService = (config: OpenClawConfig, bound: boolean) => {
    const provider = findProvider(config);
    const service = provider?.localService;
    if (
      service &&
      ((bound && Boolean(service.healthUrl?.trim())) ||
        declares(readConfiguredProviderBaseUrl(provider)) ||
        Array.from(
          resolveMergedModelProviderModels({
            models: provider?.models,
            normalizeModelId: (id) => id.trim(),
          }).values(),
        ).some((model) => model.baseUrl && isSameConfiguredRoute(model.baseUrl, baseUrl))) &&
      localServiceKey(providerId, service, resolveHealthUrl(service, baseUrl)) === key
    ) {
      return service;
    }
    return undefined;
  };
  if (
    !configuredServices.has(owner) &&
    idleStopMs !== undefined &&
    configuredService(publishedConfig, false)?.idleStopMs !== idleStopMs
  ) {
    return () => idleStopMs;
  }
  return (config) => {
    const service = configuredService(config, true);
    if (service) {
      return service.idleStopMs;
    }
    return (
      idleStopMs ?? (findProvider(config)?.localService?.idleStopMs === undefined ? undefined : 0)
    );
  };
}

/**
 * Both build the same health request, or neither sets a route. Without an explicit health URL
 * the process key holds the request built from the route as written, so any other difference
 * (a query, a slash before it, the scheme's case, a dot segment) names another process.
 */
function isSameConfiguredRoute(
  configured: string | undefined,
  admitted: string | undefined,
): boolean {
  const left = configured?.trim();
  const right = admitted?.trim();
  if (!left || !right) {
    return !left && !right;
  }
  return resolveHealthUrl({}, left) === resolveHealthUrl({}, right);
}

function matchesConfiguredProviderBaseUrl(
  targetBaseUrl: string,
  provider: { baseUrl?: string; baseURL?: unknown } | undefined,
): boolean {
  return isConfiguredProviderBaseUrl(targetBaseUrl, readConfiguredProviderBaseUrl(provider));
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
