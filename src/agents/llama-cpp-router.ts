import { isLoopbackIpAddress } from "@openclaw/net-policy/ip";
import { finiteSecondsToTimerSafeMilliseconds } from "@openclaw/normalization-core/number-coercion";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import {
  getRuntimeConfigSnapshot,
  getRuntimeConfigSnapshotMetadata,
  type RuntimeConfigSnapshotMetadata,
} from "../config/runtime-snapshot.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { fetchConfiguredLocalOriginWithSsrFGuard } from "../infra/net/fetch-guard.js";
import { shouldUseEnvHttpProxyForUrl } from "../infra/net/proxy-env.js";
import type { SsrFPolicy } from "../infra/net/ssrf.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import {
  applyLocalNoAuthHeaders,
  isNonSecretApiKeyMarker,
  resolveExplicitProviderNoAuth,
} from "./model-auth-markers.js";
import {
  assertInlineProviderApiKeyUsable,
  getCustomProviderApiKey,
  resolveUsableCustomProviderApiKey,
} from "./model-auth-provider-config.js";
import { resolveManagedSecretRefRuntimeProviderAuth } from "./model-auth-runtime-config.js";
import { throwIfAborted, waitForAbort } from "./provider-local-service-process.js";
import { resolveProviderTransportSsrFPolicy } from "./provider-network-policy.js";
import {
  resolveProviderRequestPolicyConfig,
  sanitizeConfiguredModelProviderRequest,
} from "./provider-request-config.js";
import { unwrapHeadersInitSentinelsForProviderEgress } from "./provider-secret-egress.js";

const log = createSubsystemLogger("local-ai-router");
const UNLOAD_TIMEOUT_MS = 30_000;
const STOP_UNLOAD_TIMEOUT_MS = 3_000;
const DEFAULT_LOAD_TIMEOUT_MS = 120_000;
const HEALTH_TIMEOUT_MS = 2_000;
const ROUTER_API = "openai-completions";

export type LocalAiModel = {
  provider: string;
  id: string;
  baseUrl: string;
};

export type LocalAiRoute = { model: LocalAiModel; policy: SsrFPolicy; keyless: boolean };

export function resolveLocalAiModel(
  cfg: OpenClawConfig,
  provider: string,
  modelId: string,
): LocalAiModel | undefined {
  return resolveLocalAiCallRoute(cfg, provider, modelId)?.model;
}

export function hasLocalAiProvider(cfg: OpenClawConfig): boolean {
  return resolveLocalAiProvider(cfg, "llamacpp") !== undefined;
}

function resolveLocalAiCallRoute(
  cfg: OpenClawConfig,
  provider: string,
  modelId: string,
): LocalAiRoute | undefined {
  const config = resolveLocalAiProvider(cfg, provider);
  const row = config && findConfiguredProviderModel(config, provider, modelId);
  if (!config || !row || row.headers || (row.api ?? config.api) !== ROUTER_API) {
    return undefined;
  }
  const baseUrl = row.baseUrl ?? config.baseUrl;
  const policy = reachesDirectly(baseUrl)
    ? resolveTurnNetworkPolicy(provider, baseUrl, config)
    : undefined;
  const keyless =
    resolveExplicitProviderNoAuth({ provider, providerConfig: config, modelApi: ROUTER_API }) !==
      null ||
    applyLocalNoAuthHeaders(
      ROUTER_API,
      resolveUsableCustomProviderApiKey({ cfg, provider })?.apiKey,
      {},
    )?.Authorization === null;
  return policy && { model: { provider, id: modelId, baseUrl }, policy, keyless };
}

function resolveLocalAiProvider(
  cfg: OpenClawConfig,
  provider: string,
): ModelProviderConfig | undefined {
  const config =
    provider === "llamacpp" ? resolveMergedModelProviderConfig(cfg, provider) : undefined;
  if (
    !config ||
    config.localService ||
    config.remote ||
    !sendsOnlyItsCredential(provider, config) ||
    (config.api !== undefined && config.api !== ROUTER_API) ||
    !reachesDirectly(config.baseUrl)
  ) {
    return undefined;
  }
  return config;
}

function sendsOnlyItsCredential(provider: string, config: ModelProviderConfig): boolean {
  return (
    (config.auth === undefined ||
      resolveExplicitProviderNoAuth({ provider, providerConfig: config, modelApi: ROUTER_API }) !==
        null) &&
    !config.headers &&
    Object.keys(config.request ?? {}).every((option) => option === "allowPrivateNetwork")
  );
}

function reachesDirectly(baseUrl: string): boolean {
  const url = URL.parse(baseUrl);
  return (
    url?.protocol === "http:" &&
    isLoopbackIpAddress(url.hostname) &&
    !shouldUseEnvHttpProxyForUrl(url.href)
  );
}

function resolveTurnNetworkPolicy(
  provider: string,
  baseUrl: string,
  config: ModelProviderConfig,
): SsrFPolicy | undefined {
  const request = resolveProviderRequestPolicyConfig({
    provider,
    api: ROUTER_API,
    baseUrl,
    capability: "llm",
    transport: "stream",
    request: sanitizeConfiguredModelProviderRequest(config.request),
  });
  return resolveProviderTransportSsrFPolicy({
    baseUrl,
    url: baseUrl,
    allowPrivateNetwork: request.allowPrivateNetwork,
    trustConfiguredBaseUrlOrigin: request.trustConfiguredBaseUrlOrigin,
  });
}

export function resolvePublishedLocalAiRoute(
  cfg: OpenClawConfig,
  used: LocalAiModel,
): LocalAiRoute | undefined {
  const route = resolveLocalAiCallRoute(cfg, used.provider, used.id);
  return route && isSameOrigin(route.model.baseUrl, used.baseUrl) ? route : undefined;
}

export function isSameOrigin(left: string, right: string): boolean {
  const origin = URL.parse(left)?.origin;
  return origin !== undefined && origin === URL.parse(right)?.origin;
}

export type LocalAiRouterCall = LocalAiRoute & {
  authorization?: string;
  timeoutMs: number;
  generation?: RuntimeConfigSnapshotMetadata | null;
};

export type LocalAiRouterCallResult = { call: LocalAiRouterCall } | { skip: string };

export async function prepareLocalAiRouterCall(
  cfg: OpenClawConfig,
  used: LocalAiModel,
  agentDir: string | undefined,
  signal?: AbortSignal,
): Promise<LocalAiRouterCallResult> {
  const generation = getRuntimeConfigSnapshotMetadata();
  try {
    const route = resolvePublishedLocalAiRoute(cfg, used);
    if (!route) {
      return { skip: "the provider's settings changed" };
    }
    const { model } = route;
    const providerConfig = resolveMergedModelProviderConfig(cfg, model.provider);
    const timeoutMs =
      finiteSecondsToTimerSafeMilliseconds(providerConfig?.timeoutSeconds, {
        floorSeconds: true,
      }) ?? DEFAULT_LOAD_TIMEOUT_MS;
    if (route.keyless || getCustomProviderApiKey(cfg, model.provider) === undefined) {
      return { call: { ...route, timeoutMs, generation } };
    }
    throwIfAborted(signal);
    const apiKey = (
      await waitForAbort(resolveProviderEntryApiKey(cfg, model, agentDir, signal), signal)
    )?.trim();
    if (applyLocalNoAuthHeaders(ROUTER_API, apiKey, {})?.Authorization === null) {
      return { call: { ...route, timeoutMs, generation } };
    }
    if (!apiKey || isNonSecretApiKeyMarker(apiKey)) {
      return { skip: "the provider's credential is not a key" };
    }
    return { call: { ...route, authorization: `Bearer ${apiKey}`, timeoutMs, generation } };
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    return { skip: `the provider's credential did not resolve: ${formatErrorMessage(error)}` };
  }
}

async function resolveProviderEntryApiKey(
  cfg: OpenClawConfig,
  model: LocalAiModel,
  agentDir: string | undefined,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  const { resolveScopedAuthProfileStoreAsync, resolveProviderEntryApiKeyAuth } =
    await import("./model-auth-provider.js");
  const params = {
    provider: model.provider,
    cfg,
    agentDir,
    modelApi: ROUTER_API,
    modelBaseUrl: model.baseUrl,
  };
  const store = await resolveScopedAuthProfileStoreAsync(params);
  const bound = await resolveProviderEntryApiKeyAuth({ ...params, store, signal });
  if (bound) {
    return bound.apiKey;
  }
  assertInlineProviderApiKeyUsable({ store, provider: model.provider });
  return (
    resolveManagedSecretRefRuntimeProviderAuth(params) ?? resolveUsableCustomProviderApiKey(params)
  )?.apiKey;
}

export async function sendLocalAiRouterCall(
  call: LocalAiRouterCall,
  route: string,
  options: {
    init?: RequestInit;
    auditContext: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    withoutCredential?: boolean;
    requireDirectLoopback?: boolean;
    onDispatch?: () => void;
  },
) {
  const url = new URL(route, call.model.baseUrl);
  const headers = new Headers(options.init?.headers);
  if (call.authorization && !options.withoutCredential) {
    headers.set("authorization", call.authorization);
  }
  return await fetchConfiguredLocalOriginWithSsrFGuard({
    url: url.href,
    configuredLocalOriginBaseUrl: call.model.baseUrl,
    policy: call.policy,
    maxRedirects: 0,
    ...(options.requireDirectLoopback ? { requireDirectLoopback: true } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    capture: false,
    auditContext: options.auditContext,
    init: {
      ...options.init,
      headers: unwrapHeadersInitSentinelsForProviderEgress(headers, "to manage a local model"),
    },
    beforeRequest: () => {
      if (shouldUseEnvHttpProxyForUrl(url.href)) {
        throw new Error("a proxy would carry it");
      }
      if (call.generation !== undefined && getRuntimeConfigSnapshotMetadata() !== call.generation) {
        throw new Error("the provider's settings changed");
      }
      options.onDispatch?.();
    },
  });
}

export async function checkLocalAiRouterHealth(
  call: LocalAiRouterCall,
  signal?: AbortSignal,
): Promise<boolean> {
  try {
    const { response, release } = await sendLocalAiRouterCall(call, "/health", {
      auditContext: "local-model-preload",
      signal,
      timeoutMs: HEALTH_TIMEOUT_MS,
      withoutCredential: true,
      requireDirectLoopback: true,
    });
    await release();
    return response.ok;
  } catch (error) {
    if (signal?.aborted) {
      throw error;
    }
    return false;
  }
}

export async function isLocalAiRouter(
  route: LocalAiRoute,
  authorization: string | undefined,
): Promise<boolean> {
  try {
    const { response, release } = await sendLocalAiRouterCall(
      { ...route, authorization, timeoutMs: HEALTH_TIMEOUT_MS },
      "/models",
      {
        auditContext: "local-model-router-check",
        timeoutMs: HEALTH_TIMEOUT_MS,
        withoutCredential: route.keyless,
      },
    );
    try {
      const rows: unknown = response.ok
        ? ((await response.json()) as { data?: unknown } | null)?.data
        : undefined;
      return (
        Array.isArray(rows) &&
        rows.some(
          (row: { id?: unknown; status?: unknown } | null) =>
            row?.id === route.model.id && typeof row.status === "object" && row.status !== null,
        )
      );
    } finally {
      await release();
    }
  } catch {
    return false;
  }
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

async function sendUnload(call: LocalAiRouterCall) {
  const { response, release } = await sendLocalAiRouterCall(call, "/models/unload", {
    init: {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: call.model.id }),
    },
    auditContext: "local-model-unload",
    timeoutMs: call.timeoutMs,
    withoutCredential: call.keyless,
  });
  await release();
  return response.status;
}

export async function unloadIdleLocalAiModel(
  cfg: OpenClawConfig,
  used: LocalAiModel,
  authorization: string | undefined,
  idleMs: number,
  retry: boolean,
): Promise<boolean> {
  const generation = getRuntimeConfigSnapshotMetadata();
  const route = resolvePublishedLocalAiRoute(cfg, used);
  if (!route) {
    return true;
  }
  const label = `${used.provider}/${used.id}`;
  const failed = (reason: string) => {
    const line = `Unloading idle local model ${label} failed: ${reason}`;
    if (retry) {
      log.debug(line);
    } else {
      log.warn(line);
    }
    return false;
  };
  if (retry) {
    log.debug(`Unloading idle local model ${label} again after ${idleMs} ms`);
  } else {
    log.info(`Unloading idle local model ${label} after ${idleMs} ms`);
  }
  try {
    const status = await sendUnload({
      ...route,
      authorization,
      timeoutMs: UNLOAD_TIMEOUT_MS,
      generation,
    });
    if (status === 400) {
      log.debug(`Idle local model ${label} was not loaded`);
      return true;
    }
    return isSuccessStatus(status) || failed(`HTTP ${status}`);
  } catch (error) {
    return failed(formatErrorMessage(error));
  }
}

export type LocalAiStopUnload = {
  model: LocalAiModel;
  route?: LocalAiRoute;
  generation?: RuntimeConfigSnapshotMetadata | null;
  authorization?: string;
  unloading?: Promise<boolean>;
  router: Promise<boolean>;
};

export async function unloadLocalAiModelsAtStop(
  unloads: readonly LocalAiStopUnload[],
): Promise<void> {
  await Promise.all(
    unloads.map(async ({ model, route, generation, authorization, unloading, router }) => {
      const label = `${model.provider}/${model.id}`;
      const deadline = performance.now() + STOP_UNLOAD_TIMEOUT_MS;
      const remainingMs = () => Math.floor(deadline - performance.now());
      if (unloading && (await within(unloading, remainingMs())) !== false) {
        return;
      }
      if (!(await within(router, remainingMs()))) {
        log.debug(`Unloading local model ${label} at stop skipped: the server is not a router`);
        return;
      }
      const current = getRuntimeConfigSnapshotMetadata();
      const published =
        generation !== undefined && current !== generation ? getRuntimeConfigSnapshot() : null;
      const sendRoute = published ? resolvePublishedLocalAiRoute(published, model) : route;
      if (!sendRoute || remainingMs() <= 0) {
        const reason = sendRoute ? "no time was left" : "the provider's settings changed";
        log.debug(`Unloading local model ${label} at stop skipped: ${reason}`);
        return;
      }
      log.info(`Unloading local model ${label}: the Gateway is stopping`);
      try {
        const status = await sendUnload({
          ...sendRoute,
          authorization,
          timeoutMs: remainingMs(),
          generation: published ? current : generation,
        });
        if (!isSuccessStatus(status) && status !== 400) {
          log.debug(`Unloading local model ${label} at stop failed: HTTP ${status}`);
        }
      } catch (error) {
        log.debug(`Unloading local model ${label} at stop failed: ${formatErrorMessage(error)}`);
      }
    }),
  );
}

async function within<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
