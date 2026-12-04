import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import type { ModelDefinitionConfig } from "../config/types.js";
import type {
  ConfiguredModelProviderRequest,
  ConfiguredProviderRequest,
} from "../config/types.provider-request.js";
import { assertSecretInputResolved } from "../config/types.secrets.js";
import type { PinnedDispatcherPolicy } from "../infra/net/ssrf.js";
import type { Api, ModelRequestHeaders } from "../llm/types.js";
import type { PluginMetadataSnapshotOwnerMaps } from "../plugins/plugin-metadata-snapshot.types.js";
import {
  attachProviderAuthAuthority,
  getProviderAuthAuthority,
} from "../plugins/provider-auth-authority.js";
import type { ProviderPreparedRuntimeAuth } from "../plugins/provider-runtime.types.js";
import { TLS_SECRET_FIELDS } from "../secrets/provider-request-secret-fields.js";
import {
  type ProviderRequestCapabilities,
  type ProviderRequestCapability,
  type ProviderRequestTransport,
  resolveProviderRequestCapabilities,
} from "./provider-attribution.js";
import type {
  ModelProviderRequestTransportOverrides,
  ProviderRequestAuthOverride,
  ProviderRequestProxyOverride,
  ProviderRequestTlsOverride,
  ProviderRequestTransportOverrides,
} from "./provider-request-config.types.js";

type RequestApi = Api | ModelDefinitionConfig["api"];

type ProviderRequestHeaderPrecedence = "caller-wins" | "defaults-win";

const FORBIDDEN_HEADER_KEYS = new Set(["__proto__", "prototype", "constructor"]);
const FORBIDDEN_INSECURE_TLS_MESSAGE =
  "Provider transport overrides do not allow insecureSkipVerify";
const FORBIDDEN_RUNTIME_TRANSPORT_OVERRIDE_MESSAGE =
  "Runtime auth request overrides do not allow proxy or TLS transport settings";

// Provider/model/caller request inputs are merged through one path so SSRF,
// header precedence, and Copilot dynamic headers stay consistent.
type ResolveProviderRequestPolicyConfigParams = {
  provider?: string;
  api?: RequestApi;
  baseUrl?: string;
  providerMetadataOwners?: PluginMetadataSnapshotOwnerMaps;
  defaultBaseUrl?: string;
  capability?: ProviderRequestCapability;
  transport?: ProviderRequestTransport;
  discoveredHeaders?: ModelRequestHeaders;
  providerHeaders?: ModelRequestHeaders;
  modelHeaders?: ModelRequestHeaders;
  callerHeaders?: ModelRequestHeaders;
  precedence?: ProviderRequestHeaderPrecedence;
  authHeader?: boolean;
  compat?: unknown;
  modelId?: string | null;
  allowPrivateNetwork?: boolean;
  request?: ModelProviderRequestTransportOverrides;
  routeFacts?: ProviderRequestRouteFacts;
};

function sanitizeConfiguredRequestString(value: unknown, path: string): string | undefined {
  if (typeof value !== "string") {
    // Config transport overrides are sanitized after secrets runtime resolution.
    // Fail closed if a raw SecretRef leaks into this path instead of silently dropping it.
    assertSecretInputResolved({ value, path });
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/** Sanitizes provider-level request overrides after secret resolution. */
export function sanitizeConfiguredProviderRequest(
  request: ConfiguredProviderRequest | undefined,
): ProviderRequestTransportOverrides | undefined {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return undefined;
  }

  let headers: Record<string, string> | undefined;
  if (request.headers && typeof request.headers === "object" && !Array.isArray(request.headers)) {
    const nextHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(request.headers)) {
      const sanitized = sanitizeConfiguredRequestString(value, `request.headers.${key}`);
      if (sanitized) {
        nextHeaders[key] = sanitized;
      }
    }
    if (Object.keys(nextHeaders).length > 0) {
      headers = nextHeaders;
    }
  }

  let auth: ProviderRequestAuthOverride | undefined;
  const rawAuth = request.auth;
  if (rawAuth && typeof rawAuth === "object" && !Array.isArray(rawAuth)) {
    if (rawAuth.mode === "provider-default") {
      auth = { mode: "provider-default" };
    } else if (rawAuth.mode === "authorization-bearer") {
      const token = sanitizeConfiguredRequestString(rawAuth.token, "request.auth.token");
      if (!token) {
        throw new Error("request.auth.token must resolve to a non-empty value");
      }
      auth = { mode: "authorization-bearer", token };
    } else if (rawAuth.mode === "header") {
      const headerName = sanitizeConfiguredRequestString(
        rawAuth.headerName,
        "request.auth.headerName",
      );
      const value = sanitizeConfiguredRequestString(rawAuth.value, "request.auth.value");
      const prefix = sanitizeConfiguredRequestString(rawAuth.prefix, "request.auth.prefix");
      if (!headerName || !value) {
        throw new Error("request.auth.headerName and request.auth.value must be non-empty");
      }
      auth = {
        mode: "header",
        headerName,
        value,
        ...(prefix ? { prefix } : {}),
      };
    }
  }

  const sanitizeTls = (
    tls: unknown,
    pathPrefix: "request.tls" | "request.proxy.tls",
  ): ProviderRequestTlsOverride | undefined => {
    if (!tls || typeof tls !== "object" || Array.isArray(tls)) {
      return undefined;
    }
    const rawTls = tls as Record<string, unknown>;
    const next: ProviderRequestTlsOverride = {};
    for (const key of ["ca", "cert", "key", "passphrase", "serverName"] as const) {
      const value = sanitizeConfiguredRequestString(rawTls[key], `${pathPrefix}.${key}`);
      if (value) {
        next[key] = value;
      }
    }
    if (typeof rawTls.insecureSkipVerify === "boolean") {
      next.insecureSkipVerify = rawTls.insecureSkipVerify;
    }
    return Object.keys(next).length > 0 ? next : undefined;
  };

  let proxy: ProviderRequestProxyOverride | undefined;
  const rawProxy = request.proxy;
  if (rawProxy && typeof rawProxy === "object" && !Array.isArray(rawProxy)) {
    const tls = sanitizeTls(rawProxy.tls, "request.proxy.tls");
    if (rawProxy.mode === "env-proxy") {
      proxy = {
        mode: "env-proxy",
        ...(tls ? { tls } : {}),
      };
    } else if (rawProxy.mode === "explicit-proxy") {
      const url = sanitizeConfiguredRequestString(rawProxy.url, "request.proxy.url");
      if (url) {
        proxy = {
          mode: "explicit-proxy",
          url,
          ...(tls ? { tls } : {}),
        };
      }
    }
  }

  const tls = sanitizeTls(request.tls, "request.tls");

  if (!headers && !auth && !proxy && !tls) {
    return undefined;
  }
  return {
    ...(headers ? { headers } : {}),
    ...(auth ? { auth } : {}),
    ...(proxy ? { proxy } : {}),
    ...(tls ? { tls } : {}),
  };
}

/** Sanitizes model-level request overrides after secret resolution. */
export function sanitizeConfiguredModelProviderRequest(
  request: ConfiguredModelProviderRequest | undefined,
): ModelProviderRequestTransportOverrides | undefined {
  const sanitized = sanitizeConfiguredProviderRequest(request);
  const rawAllow = request?.allowPrivateNetwork;
  const allowPrivateNetwork = rawAllow === true ? true : rawAllow === false ? false : undefined;
  if (!sanitized && allowPrivateNetwork === undefined) {
    return undefined;
  }
  return {
    ...sanitized,
    ...(allowPrivateNetwork !== undefined ? { allowPrivateNetwork } : {}),
  };
}

/** Merges model request overrides, preserving the latest private-network policy. */
export function mergeModelProviderRequestOverrides(
  ...overrides: Array<ModelProviderRequestTransportOverrides | undefined>
): ModelProviderRequestTransportOverrides | undefined {
  const merged: ModelProviderRequestTransportOverrides = {};
  let hasMerged = false;
  for (const current of overrides) {
    if (!current) {
      continue;
    }
    hasMerged = true;
    if (current.headers) {
      merged.headers = Object.assign({}, merged.headers, current.headers);
    }
    if (current.auth) {
      merged.auth = current.auth;
    }
    if (current.proxy) {
      merged.proxy = current.proxy;
    }
    if (current.tls) {
      merged.tls = current.tls;
    }
    if (current.allowPrivateNetwork !== undefined) {
      merged.allowPrivateNetwork = current.allowPrivateNetwork;
    }
  }
  return hasMerged ? merged : undefined;
}

export function normalizeBaseUrl(baseUrl: string | undefined, fallback: string): string;
export function normalizeBaseUrl(
  baseUrl: string | undefined,
  fallback?: string,
): string | undefined;
export function normalizeBaseUrl(
  baseUrl: string | undefined,
  fallback?: string,
): string | undefined {
  const raw = baseUrl?.trim() || fallback?.trim();
  if (!raw) {
    return undefined;
  }
  return raw.replace(/\/+$/, "");
}

// Header keys are compared case-insensitively and prototype-polluting names are
// dropped before values are attached to outbound provider requests.
export function mergeProviderRequestHeaders<T>(
  ...headerSets: Array<Record<string, T> | undefined>
): Record<string, T> | undefined {
  let merged: Record<string, T> | undefined;
  const headerNamesByLowerKey = new Map<string, string>();
  for (const headers of headerSets) {
    if (!headers) {
      continue;
    }
    if (!merged) {
      merged = Object.create(null) as Record<string, T>;
    }
    for (const [key, value] of Object.entries(headers)) {
      const normalizedKey = normalizeLowercaseStringOrEmpty(key);
      if (FORBIDDEN_HEADER_KEYS.has(normalizedKey)) {
        continue;
      }
      const previousKey = headerNamesByLowerKey.get(normalizedKey);
      if (previousKey && previousKey !== key) {
        delete merged[previousKey];
      }
      merged[key] = value;
      headerNamesByLowerKey.set(normalizedKey, key);
    }
  }
  return merged && Object.keys(merged).length > 0 ? merged : undefined;
}

function resolveTlsOverride(tls: ProviderRequestTlsOverride | undefined) {
  if (!tls) {
    return { configured: false } as const;
  }
  if (tls.insecureSkipVerify === true) {
    throw new Error(FORBIDDEN_INSECURE_TLS_MESSAGE);
  }
  const keys = ["ca", "cert", "key", "passphrase", "serverName"] as const;
  const fields: Partial<Record<(typeof keys)[number], string | undefined>> = {};
  for (const key of keys) {
    const value = tls[key]?.trim();
    if (value) {
      fields[key] = value;
    }
  }
  const rejectUnauthorized = tls.insecureSkipVerify === false ? true : undefined;
  if (Object.keys(fields).length === 0 && rejectUnauthorized === undefined) {
    return { configured: false } as const;
  }
  return {
    configured: true,
    ...fields,
    ...(rejectUnauthorized !== undefined ? { rejectUnauthorized } : {}),
  } as const;
}

type ResolvedProviderRequestTlsConfig = ReturnType<typeof resolveTlsOverride>;

function resolveAuthOverride(params: {
  authHeader?: boolean;
  request?: ProviderRequestTransportOverrides;
}) {
  const auth = params.request?.auth;
  if (auth?.mode === "authorization-bearer") {
    const value = auth.token.trim();
    if (value) {
      return {
        configured: true,
        mode: "authorization-bearer",
        headerName: "Authorization",
        value,
      } as const;
    }
  }
  if (auth?.mode === "header") {
    const headerName = auth.headerName.trim();
    const value = auth.value.trim();
    const prefix = auth.prefix?.trim();
    if (headerName && value) {
      return {
        configured: true,
        mode: "header",
        headerName,
        value,
        ...(prefix ? { prefix } : {}),
      } as const;
    }
  }
  return {
    configured: false,
    mode: params.authHeader ? "authorization-bearer" : "provider-default",
  } as const;
}

type ResolvedProviderRequestAuthConfig = ReturnType<typeof resolveAuthOverride>;

/** Sanitizes runtime-only provider request overrides for auth request paths. */
function sanitizeRuntimeProviderRequestOverrides(
  request: ProviderRequestTransportOverrides | undefined,
): ProviderRequestTransportOverrides | undefined {
  if (!request) {
    return undefined;
  }
  if (request.proxy || request.tls) {
    throw new Error(FORBIDDEN_RUNTIME_TRANSPORT_OVERRIDE_MESSAGE);
  }
  const headers = request.headers;
  const auth = request.auth;
  if (!headers && !auth) {
    return undefined;
  }
  return {
    ...(headers ? { headers } : {}),
    ...(auth ? { auth } : {}),
  };
}

function hasCredentialHeader(headers: ModelRequestHeaders | undefined): boolean {
  return Object.entries(headers ?? {}).some(
    ([name, value]) =>
      value != null && ["authorization", "api-key", "x-api-key"].includes(name.toLowerCase()),
  );
}

/** Prices buckets the bundled catalog left unpriced when prepared auth quotes them. */
function applyPreparedFallbackPricing<
  T extends {
    provider: string;
    id?: string;
    cost?: ModelDefinitionConfig["cost"];
    api?: RequestApi;
    baseUrl?: string;
    headers?: ModelRequestHeaders;
  },
>(
  model: T,
  preparedAuth:
    | Pick<ProviderPreparedRuntimeAuth, "baseUrl" | "request" | "fallbackPricing">
    | null
    | undefined,
): T {
  const pricing = preparedAuth?.fallbackPricing;
  const missing = model.cost?.unpriced;
  if (
    !pricing ||
    !missing?.length ||
    !model.cost ||
    model.provider !== pricing.provider ||
    model.id !== pricing.modelId ||
    (preparedAuth?.baseUrl ?? model.baseUrl) !== pricing.baseUrl
  ) {
    return model;
  }
  const overrides = getModelProviderRequestTransport(model);
  const authOverridden =
    [overrides, preparedAuth?.request].some(
      (request) =>
        (request?.auth && request.auth.mode !== "provider-default") ||
        hasCredentialHeader(request?.headers),
    ) || hasCredentialHeader(model.headers);
  if (authOverridden) {
    return model;
  }
  const cost = { ...model.cost };
  const unpriced = missing.filter((bucket) => {
    const rate = pricing.rates[bucket];
    if (rate === undefined || !Number.isFinite(rate) || rate < 0) {
      return true;
    }
    cost[bucket] = rate;
    return false;
  });
  if (unpriced.length === missing.length) {
    return model;
  }
  if (unpriced.length) {
    cost.unpriced = unpriced;
  } else {
    delete cost.unpriced;
  }
  return { ...model, cost };
}

/** Applies provider-prepared runtime auth overrides to a resolved model. */
export function applyPreparedRuntimeAuthToModel<
  T extends {
    provider: string;
    id?: string;
    cost?: ModelDefinitionConfig["cost"];
    api?: RequestApi;
    baseUrl?: string;
    headers?: ModelRequestHeaders;
  },
>(
  model: T,
  preparedAuth:
    | Pick<ProviderPreparedRuntimeAuth, "baseUrl" | "request" | "fallbackPricing">
    | null
    | undefined,
): T {
  const pricedModel = applyPreparedFallbackPricing(model, preparedAuth);
  if (!preparedAuth?.baseUrl && !preparedAuth?.request) {
    return attachProviderAuthAuthority(pricedModel, getProviderAuthAuthority(preparedAuth));
  }
  const providerHeaders = preparedAuth.request?.auth
    ? Object.fromEntries(
        Object.entries(pricedModel.headers ?? {}).filter(
          ([key]) => !["authorization", "api-key", "x-api-key"].includes(key.toLowerCase()),
        ),
      )
    : pricedModel.headers;
  const runtimeRequest = sanitizeRuntimeProviderRequestOverrides(preparedAuth.request);
  const request = mergeModelProviderRequestOverrides(
    getModelProviderRequestTransport(pricedModel),
    runtimeRequest,
  );
  const requestConfig = resolveProviderRequestConfig({
    provider: pricedModel.provider,
    api: pricedModel.api,
    baseUrl: preparedAuth.baseUrl ?? pricedModel.baseUrl,
    providerHeaders,
    request: runtimeRequest,
    capability: "llm",
    transport: "stream",
  });
  const next = {
    ...pricedModel,
    ...(preparedAuth.baseUrl ? { baseUrl: preparedAuth.baseUrl } : {}),
    headers: requestConfig.headers,
  };
  // Private transport readers must observe the same exchanged auth/headers as the model.
  // Keep authored network policy while replacing credential-bearing request facts.
  return attachProviderAuthAuthority(
    inheritModelProviderRequestRouteFacts(
      pricedModel,
      attachModelProviderRequestTransport(
        next,
        request ? { ...request, headers: requestConfig.headers } : undefined,
      ),
    ),
    getProviderAuthAuthority(preparedAuth),
  );
}

function resolveProxyOverride(request: ProviderRequestTransportOverrides | undefined) {
  const proxy = request?.proxy;
  if (!proxy) {
    return { configured: false } as const;
  }
  const tls = resolveTlsOverride(proxy.tls);
  if (proxy.mode === "env-proxy") {
    return {
      configured: true,
      mode: "env-proxy",
      tls,
    } as const;
  }
  const proxyUrl = proxy.url.trim();
  if (!proxyUrl) {
    return { configured: false } as const;
  }
  return {
    configured: true,
    mode: "explicit-proxy",
    proxyUrl,
    tls,
  } as const;
}

function applyResolvedAuthHeader(
  headers: ModelRequestHeaders | undefined,
  auth: ResolvedProviderRequestAuthConfig,
): ModelRequestHeaders | undefined {
  if (!auth.configured) {
    return headers;
  }
  const next = mergeProviderRequestHeaders(headers) ?? Object.create(null);
  const keysToDelete = new Set([normalizeLowercaseStringOrEmpty(auth.headerName)]);
  if (auth.mode === "header") {
    keysToDelete.add("authorization");
  }
  for (const key of Object.keys(next)) {
    if (keysToDelete.has(normalizeLowercaseStringOrEmpty(key))) {
      delete next[key];
    }
  }
  next[auth.headerName] =
    auth.mode === "authorization-bearer"
      ? `Bearer ${auth.value}`
      : `${auth.prefix ?? ""}${auth.value}`;
  return next;
}

function toTlsConnectOptions(
  tls: ResolvedProviderRequestTlsConfig,
): Record<string, unknown> | undefined {
  if (!tls.configured) {
    return undefined;
  }
  const next: Record<string, unknown> = {};
  for (const key of TLS_SECRET_FIELDS) {
    if (tls[key]) {
      next[key] = tls[key];
    }
  }
  if (tls.serverName) {
    next.servername = tls.serverName;
  }
  if (tls.rejectUnauthorized !== undefined) {
    next.rejectUnauthorized = tls.rejectUnauthorized;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

export function buildProviderRequestDispatcherPolicy(
  request: Pick<ResolvedProviderRequestConfig, "proxy" | "tls">,
): PinnedDispatcherPolicy | undefined {
  const targetTls = toTlsConnectOptions(request.tls);
  if (!request.proxy.configured) {
    return targetTls ? { mode: "direct", connect: targetTls } : undefined;
  }
  const proxiedTls = toTlsConnectOptions(request.proxy.tls);
  if (request.proxy.mode === "env-proxy") {
    return {
      mode: "env-proxy",
      ...(targetTls ? { connect: { ...targetTls } } : {}),
      ...(proxiedTls ? { proxyTls: { ...proxiedTls } } : {}),
    };
  }
  return {
    mode: "explicit-proxy",
    proxyUrl: request.proxy.proxyUrl,
    ...(proxiedTls ? { proxyTls: proxiedTls } : {}),
  };
}

export function resolveProviderRequestPolicyConfig(
  params: ResolveProviderRequestPolicyConfigParams,
) {
  const baseUrl = normalizeBaseUrl(params.baseUrl, params.defaultBaseUrl);
  const capabilities =
    params.routeFacts?.capabilities ??
    resolveProviderRequestCapabilities({
      provider: params.provider,
      api: params.api,
      baseUrl,
      providerMetadataOwners: params.providerMetadataOwners,
      capability: params.capability ?? "llm",
      transport: params.transport ?? "http",
      compat: params.compat,
      modelId: params.modelId,
    });
  const auth = resolveAuthOverride({
    authHeader: params.authHeader,
    request: params.request,
  });
  const extraHeaders = applyResolvedAuthHeader(
    mergeProviderRequestHeaders(
      params.discoveredHeaders,
      params.providerHeaders,
      params.modelHeaders,
      params.request?.headers,
    ),
    auth,
  );
  const protectedAttributionKeys = new Set(
    Object.keys(capabilities.attributionHeaders ?? {}).map((key) =>
      normalizeLowercaseStringOrEmpty(key),
    ),
  );
  const unprotectedCallerHeaders = params.callerHeaders
    ? Object.fromEntries(
        Object.entries(params.callerHeaders).filter(
          ([key]) => !protectedAttributionKeys.has(normalizeLowercaseStringOrEmpty(key)),
        ),
      )
    : undefined;
  const mergedDefaults = mergeProviderRequestHeaders<ModelRequestHeaders[string]>(
    extraHeaders,
    capabilities.attributionHeaders,
  );
  const headers =
    params.precedence === "caller-wins"
      ? mergeProviderRequestHeaders(mergedDefaults, unprotectedCallerHeaders)
      : mergeProviderRequestHeaders(unprotectedCallerHeaders, mergedDefaults);
  // Runtime/caller policy takes precedence over model config.
  const allowPrivateNetwork = params.allowPrivateNetwork ?? params.request?.allowPrivateNetwork;

  return {
    api: params.api,
    baseUrl,
    headers,
    extraHeaders: {
      configured: Boolean(extraHeaders),
      headers: extraHeaders,
    },
    auth,
    proxy: resolveProxyOverride(params.request),
    tls: resolveTlsOverride(params.request?.tls),
    capabilities,
    allowPrivateNetwork: allowPrivateNetwork === undefined ? false : allowPrivateNetwork,
    trustConfiguredBaseUrlOrigin:
      (allowPrivateNetwork === undefined || allowPrivateNetwork) &&
      (capabilities.endpointClass === "custom" || capabilities.endpointClass === "local"),
  };
}

/** Resolves request config used during model/catalog setup paths. */
export function resolveProviderRequestConfig(params: {
  provider: string;
  api?: RequestApi;
  baseUrl?: string;
  providerMetadataOwners?: PluginMetadataSnapshotOwnerMaps;
  capability?: ProviderRequestCapability;
  transport?: ProviderRequestTransport;
  discoveredHeaders?: ModelRequestHeaders;
  providerHeaders?: ModelRequestHeaders;
  modelHeaders?: ModelRequestHeaders;
  authHeader?: boolean;
  request?: ProviderRequestTransportOverrides;
}) {
  const resolved = resolveProviderRequestPolicyConfig(params);
  return {
    api: resolved.api,
    baseUrl: resolved.baseUrl,
    // Model resolution intentionally excludes attribution headers. Those are
    // applied later at transport/request time so native-host gating stays tied
    // to the final resolved route instead of the catalog/config merge step.
    headers: resolved.extraHeaders.headers,
    extraHeaders: resolved.extraHeaders,
    auth: resolved.auth,
    proxy: resolved.proxy,
    tls: resolved.tls,
  };
}

type ResolvedProviderRequestConfig = ReturnType<typeof resolveProviderRequestConfig>;

export function resolveProviderRequestHeaders(params: {
  provider: string;
  api?: RequestApi;
  baseUrl?: string;
  capability?: ProviderRequestCapability;
  transport?: ProviderRequestTransport;
  callerHeaders?: ModelRequestHeaders;
  defaultHeaders?: ModelRequestHeaders;
  precedence?: ProviderRequestHeaderPrecedence;
  request?: ProviderRequestTransportOverrides;
}): ModelRequestHeaders | undefined {
  return resolveProviderRequestPolicyConfig({
    provider: params.provider,
    api: params.api,
    baseUrl: params.baseUrl,
    capability: params.capability,
    transport: params.transport,
    callerHeaders: params.callerHeaders,
    providerHeaders: params.defaultHeaders,
    precedence: params.precedence,
    request: params.request,
  }).headers;
}

const MODEL_PROVIDER_REQUEST_TRANSPORT_SYMBOL = Symbol.for(
  "openclaw.modelProviderRequestTransport",
);
const MODEL_PROVIDER_REQUEST_ROUTE_FACTS_SYMBOL = Symbol.for(
  "openclaw.modelProviderRequestRouteFacts",
);

type ProviderRequestRouteFacts = {
  providerMetadataOwners: PluginMetadataSnapshotOwnerMaps;
  capabilities: ProviderRequestCapabilities;
  providerOwner?: string;
};
type ProviderRequestRouteModel = {
  provider?: string;
  api?: RequestApi;
  baseUrl?: string;
  id?: string;
  compat?: unknown;
};

type ModelWithProviderRequestTransport = {
  [MODEL_PROVIDER_REQUEST_TRANSPORT_SYMBOL]?: ModelProviderRequestTransportOverrides;
};
type ModelWithProviderRequestRouteFacts = {
  [MODEL_PROVIDER_REQUEST_ROUTE_FACTS_SYMBOL]?: ProviderRequestRouteFacts;
};

/** Attaches model-scoped provider request transport metadata without mutating the model. */
export function attachModelProviderRequestTransport<TModel extends object>(
  model: TModel,
  request: ModelProviderRequestTransportOverrides | undefined,
): TModel {
  if (!request) {
    return model;
  }
  return { ...model, [MODEL_PROVIDER_REQUEST_TRANSPORT_SYMBOL]: request };
}

export function getModelProviderRequestTransport(
  model: object,
): ModelProviderRequestTransportOverrides | undefined {
  return (model as ModelWithProviderRequestTransport)[MODEL_PROVIDER_REQUEST_TRANSPORT_SYMBOL];
}

/** Resolves and attaches the final provider route against one lifecycle-owned metadata generation. */
export function attachModelProviderRequestRouteFacts<TModel extends ProviderRequestRouteModel>(
  model: TModel,
  providerMetadataOwners: PluginMetadataSnapshotOwnerMaps | undefined,
): TModel {
  if (!providerMetadataOwners || !model.provider) {
    return model;
  }
  const capabilities = resolveProviderRequestCapabilities({
    provider: model.provider,
    api: model.api,
    baseUrl: normalizeBaseUrl(model.baseUrl),
    providerMetadataOwners,
    capability: "llm",
    transport: "stream",
    modelId: model.id,
    compat: model.compat,
  });
  return {
    ...model,
    [MODEL_PROVIDER_REQUEST_ROUTE_FACTS_SYMBOL]: {
      providerMetadataOwners,
      capabilities,
      ...(!["default", "invalid", "local", "custom"].includes(capabilities.endpointClass)
        ? { providerOwner: capabilities.endpointClass }
        : {}),
    },
  };
}

export function getModelProviderRequestRouteFacts(
  model: object,
): ProviderRequestRouteFacts | undefined {
  return (model as ModelWithProviderRequestRouteFacts)[MODEL_PROVIDER_REQUEST_ROUTE_FACTS_SYMBOL];
}

/** Re-resolves a projected transport model against the source model's metadata generation. */
export function inheritModelProviderRequestRouteFacts<TModel extends ProviderRequestRouteModel>(
  source: object,
  target: TModel,
): TModel {
  return attachModelProviderRequestRouteFacts(
    target,
    getModelProviderRequestRouteFacts(source)?.providerMetadataOwners,
  );
}
