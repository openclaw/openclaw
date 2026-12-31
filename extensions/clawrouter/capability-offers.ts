import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  createProviderOperationDeadline,
  createProviderOperationTimeoutResolver,
  fetchWithTimeoutGuarded,
  readProviderJsonResponse,
  resolveProviderHttpRequestConfigWithOriginTrust,
  sanitizeConfiguredModelProviderRequest,
} from "openclaw/plugin-sdk/provider-http";
import { omitNullRequestHeaders } from "openclaw/plugin-sdk/provider-request-headers";
import { mergeSsrFPolicies, type SsrFPolicy } from "openclaw/plugin-sdk/ssrf-runtime";
import {
  asOptionalRecord,
  normalizeOptionalString,
  normalizeTrimmedStringList,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/time-runtime";
import { normalizeClawRouterApiBaseUrl } from "./base-url.js";

export type ClawRouterCapabilityOffer = {
  providerId: string;
  endpoint: string;
  path: string;
  url: string;
  routeKind: "native" | "manifest" | "unified";
  methods: string[];
  requestFormat: string;
  responseFormat: string;
  permittedServiceTiers?: string[];
  productIds?: string[];
  model?: Record<string, unknown>;
  hostedToolAdmission?: Record<string, unknown>;
};

const UNIFIED_ROUTES: Record<string, string> = {
  "openai.chat_completions": "/v1/chat/completions",
  "openai.responses": "/v1/responses",
  "openai.embeddings": "/v1/embeddings",
  "openai.images_generations": "/v1/images/generations",
  "openai.images_edits": "/v1/images/edits",
  "openai.audio_speech": "/v1/audio/speech",
};

export function resolveClawRouterCapabilityHttpContext(
  cfg: OpenClawConfig,
  apiKey: string,
  capability: Parameters<
    typeof resolveProviderHttpRequestConfigWithOriginTrust
  >[0]["capability"] = "other",
) {
  const provider = cfg.models?.providers?.clawrouter;
  const baseUrl = normalizeClawRouterApiBaseUrl(provider?.baseUrl);
  const context = resolveProviderHttpRequestConfigWithOriginTrust({
    provider: "clawrouter",
    capability,
    transport: "http",
    baseUrl,
    defaultBaseUrl: baseUrl,
    request: sanitizeConfiguredModelProviderRequest(provider?.request),
  });
  const configuredHeaders = sanitizeConfiguredModelProviderRequest({
    headers: provider?.headers,
  })?.headers;
  const headers = new Headers(omitNullRequestHeaders(configuredHeaders));
  context.headers.forEach((value, name) => headers.set(name, value));
  headers.set("Authorization", "Bearer " + apiKey);
  headers.set("X-ClawRouter-Client", "openclaw");
  headers.set("Accept", "application/json");
  return {
    ...context,
    headers,
    ssrfPolicy: context.trustConfiguredBaseUrlOrigin
      ? { allowedOrigins: [new URL(baseUrl).origin] }
      : undefined,
  };
}

export function readClawRouterCapabilityOffers(
  payload: unknown,
  baseUrl: string,
): ClawRouterCapabilityOffer[] {
  const catalog = asOptionalRecord(payload);
  if (catalog?.version !== "clawrouter.client-catalog.v1" || !Array.isArray(catalog.providers)) {
    throw new Error("ClawRouter capability catalog is malformed; refresh or update ClawRouter.");
  }
  const root = baseUrl.replace(/\/v1\/?$/u, "");
  const result: ClawRouterCapabilityOffer[] = [];
  const seen = new Set<string>();
  for (const value of catalog.providers) {
    const provider = asOptionalRecord(value);
    const providerId = normalizeOptionalString(provider?.id);
    if (
      !providerId ||
      !/^[a-z0-9][a-z0-9_-]*$/u.test(providerId) ||
      provider?.allowed !== true ||
      provider.executable !== true ||
      !Array.isArray(provider.routes) ||
      !Array.isArray(provider.offers)
    ) {
      continue;
    }
    for (const offerValue of provider.offers) {
      const offer = asOptionalRecord(offerValue);
      if (
        offer?.eligible !== true ||
        offer.transport !== "http" ||
        (offer.affordability !== "exact-covered" && offer.affordability !== "request-dependent")
      ) {
        continue;
      }
      const endpoint = normalizeOptionalString(offer.endpoint);
      const route = provider.routes.map(asOptionalRecord).find((row) => row?.endpoint === endpoint);
      const requestFormat = normalizeOptionalString(route?.requestFormat);
      const responseFormat = normalizeOptionalString(route?.responseFormat);
      const path = normalizeOptionalString(route?.path);
      if (
        !endpoint ||
        !/^[a-z0-9][a-z0-9_-]*$/u.test(endpoint) ||
        !path ||
        !requestFormat ||
        !responseFormat ||
        !Array.isArray(route?.methods) ||
        !path.startsWith("/") ||
        /[\\?#]/u.test(path) ||
        path.includes("..")
      ) {
        continue;
      }
      const model =
        offer.modelId === null
          ? undefined
          : (Array.isArray(provider.models) ? provider.models : [])
              .map(asOptionalRecord)
              .find((row) => row?.id === offer.modelId);
      if (
        offer.modelId !== null &&
        (typeof offer.modelId !== "string" || !offer.modelId || !model)
      ) {
        continue;
      }
      const routeKind = offer.routeKind;
      if (routeKind !== "native" && routeKind !== "manifest" && routeKind !== "unified") {
        continue;
      }
      const expected =
        routeKind === "native" && provider.nativeBaseUrl === `/v1/native/${providerId}`
          ? `${provider.nativeBaseUrl}${path}`
          : routeKind === "manifest"
            ? `/v1/proxy/${providerId}/${endpoint}`
            : routeKind === "unified"
              ? UNIFIED_ROUTES[requestFormat]
              : undefined;
      if (!expected || offer.route !== expected) {
        continue;
      }
      const upstream = normalizeOptionalString(model?.upstream);
      if (expected.includes("${model}") && (!upstream || upstream === "." || upstream === "..")) {
        continue;
      }
      const resolved = expected.replaceAll("${model}", encodeURIComponent(upstream ?? ""));
      if (resolved.includes("${")) {
        continue;
      }
      const url = root + resolved;
      const key = JSON.stringify([providerId, endpoint, offer.modelId, routeKind]);
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      result.push({
        providerId,
        endpoint,
        path,
        url,
        routeKind,
        methods: route.methods.filter((method): method is string => typeof method === "string"),
        requestFormat,
        responseFormat,
        ...(Array.isArray(offer.productOffers)
          ? {
              productIds: offer.productOffers.map(
                (item) => normalizeOptionalString(asOptionalRecord(item)?.productId) ?? "",
              ),
            }
          : {}),
        ...(Array.isArray(offer.permittedServiceTiers)
          ? { permittedServiceTiers: normalizeTrimmedStringList(offer.permittedServiceTiers) }
          : {}),
        ...(model ? { model } : {}),
        hostedToolAdmission: asOptionalRecord(offer.hostedToolAdmission),
      });
    }
  }
  return result;
}

export async function fetchClawRouterCapabilityOffers(params: {
  context: ReturnType<typeof resolveClawRouterCapabilityHttpContext>;
  cfg?: OpenClawConfig;
  timeoutMs?: number;
  remainingOperationMs?: () => number;
  signal?: AbortSignal;
  ssrfPolicy?: SsrFPolicy;
  requireFreshProxyCatalog?: boolean;
}): Promise<ClawRouterCapabilityOffer[]> {
  params.signal?.throwIfAborted();
  const defaultTimeoutMs = resolveTimeoutMs(
    "plugin.clawrouter.capability-discovery",
    5_000,
    params.cfg,
  );
  const timeoutMs = params.timeoutMs ?? defaultTimeoutMs;
  const deadline = createProviderOperationDeadline({
    timeoutMs: params.remainingOperationMs
      ? Math.min(timeoutMs, params.remainingOperationMs())
      : timeoutMs,
    label: "ClawRouter capability discovery",
  });
  const remaining = createProviderOperationTimeoutResolver({
    deadline,
    defaultTimeoutMs: deadline.timeoutMs ?? defaultTimeoutMs,
  });
  const { context } = params;
  const catalogUrl = context.baseUrl.replace(/\/+$/u, "") + "/catalog";
  const { response, release, finalUrl } = await fetchWithTimeoutGuarded(
    catalogUrl,
    { method: "GET", headers: context.headers, signal: params.signal },
    remaining(),
    fetch,
    {
      ssrfPolicy: mergeSsrFPolicies(
        params.ssrfPolicy,
        context.ssrfPolicy,
        context.allowPrivateNetwork ? { allowPrivateNetwork: true } : undefined,
      ),
      dispatcherPolicy: context.dispatcherPolicy,
      auditContext: "clawrouter.capability-catalog",
    },
  );
  try {
    if (!response.ok) {
      throw new Error(
        `ClawRouter capability catalog failed (HTTP ${response.status}). Check the ClawRouter key, grants and budget.`,
      );
    }
    const body = await readProviderJsonResponse(response, "clawrouter.capability-catalog", {
      maxBytes: 1024 * 1024,
      timeoutMs: remaining,
    });
    if (params.requireFreshProxyCatalog) {
      if (finalUrl !== catalogUrl) {
        throw new Error(
          "ClawRouter redirected catalog discovery. Check models.providers.clawrouter.baseUrl and configure the trusted endpoint that serves /v1/catalog directly.",
        );
      }
      const catalog = asOptionalRecord(body);
      const scope = asOptionalRecord(catalog?.scope);
      if (scope?.authType !== "proxy_key" || !normalizeOptionalString(scope.credentialId)) {
        throw new Error(
          "ClawRouter returned a catalog without proxy-key scope. Configure a ClawRouter proxy key for this endpoint and retry.",
        );
      }
      const observedAt =
        typeof catalog?.observedAt === "string" ? Date.parse(catalog.observedAt) : Number.NaN;
      const age = Date.now() - observedAt;
      if (!Number.isFinite(age) || age < -5_000 || age > 60_000) {
        throw new Error(
          "ClawRouter returned a catalog without a current timestamp. Retry discovery and check the OpenClaw and ClawRouter clocks if it persists.",
        );
      }
    }
    remaining();
    params.signal?.throwIfAborted();
    return readClawRouterCapabilityOffers(body, context.baseUrl);
  } finally {
    void response.body?.cancel().catch(() => undefined);
    await release();
  }
}
