import { isDeepStrictEqual } from "node:util";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import { defineCodexBuildState } from "../build-state.js";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerStartOptions } from "./config-contracts.js";
import {
  CODEX_SESSION_OVERRIDABLE_LAYER_TYPES,
  readCodexEffectiveConfig,
} from "./config-layer-policy.js";
import { isRouteBaseUrl, withCacheRoute } from "./inference-cache-route.js";
import { supportsInferenceEnvironment } from "./inference-environment.js";
import {
  configuredProviders,
  hasProviderAws,
  projectProviderRoutes,
  providerKind,
  readProviderBaseUrl,
  readProviderField,
  withProviderBaseUrl,
  type ProviderKind,
} from "./inference-provider-config.js";
import type { CodexInferenceProxy } from "./inference-proxy.js";
import type { CodexInferenceThreadQualification } from "./inference-qualification.js";
import { recordCodexLocalAuthorizationRefusal } from "./local-authorization-refusals.js";
import { isJsonObject, type CodexConfigReadResponse, type JsonObject } from "./protocol.js";
import { CODEX_RESPONSES_OAUTH_PROVIDER, type CodexResponsesOAuth } from "./responses-oauth.js";
import type { CodexBindingAuthority, CodexAppServerThreadBinding } from "./session-binding.js";
import { resolveCodexAppServerSpawnEnv } from "./transport-stdio.js";

const loadSsrfRuntime = createLazyRuntimeModule(() => import("openclaw/plugin-sdk/ssrf-runtime"));
const loadInferenceProxy = createLazyRuntimeModule(() => import("./inference-proxy.js"));
const loadNativeSubagentMonitor = createLazyRuntimeModule(
  () => import("./native-subagent-monitor.js"),
);
const loadInferenceDispatch = createLazyRuntimeModule(() => import("./inference-dispatch.js"));

export type CodexInferenceProviderRoutes = ReadonlyMap<string, CodexInferenceProxy>;
type ThreadRoutes = {
  route: CodexInferenceProxy;
  providers: CodexInferenceProviderRoutes;
  qualification?: CodexInferenceThreadQualification;
};

type Owner = {
  assertCurrent: () => void;
  isMemoryConfigured: () => boolean;
  closed: boolean;
  memoryConfigured: boolean;
  routes: Map<string, Promise<CodexInferenceProxy>>;
  threads: Map<string, ThreadRoutes>;
  handles: Map<
    CodexInferenceProxy,
    { provider: string; kind: ProviderKind; modelPolicyEnforced: boolean }
  >;
  authRoute?: "apiKey" | "chatgpt";
  oauth?: CodexResponsesOAuth;
};
// Shared clients survive duplicate module loads; their inference ownership must too.
const owners = defineCodexBuildState(
  "openclaw.codexAppServerInferenceOwners",
  () => new WeakMap<CodexAppServerClient, Owner>(),
)();
const MAX_ROUTES = 8;
const MAX_THREADS = 256;

/** Only managed native stdio startup calls this; locality or metadata cannot opt a client in. */
export function ownCodexInferenceClient(
  client: CodexAppServerClient,
  startOptions: Pick<CodexAppServerStartOptions, "env" | "clearEnv"> = {},
  oauth?: CodexResponsesOAuth,
): void {
  if (owners.has(client)) {
    return;
  }
  // The native transport owns custom trust roots and per-process proxy choices.
  // Leave those profiles native until the relay can preserve the same transport.
  if (!supportsInferenceEnvironment(resolveCodexAppServerSpawnEnv(startOptions))) {
    if (oauth) {
      throw new Error(
        "ChatGPT subscription sharing requires the managed public Responses inference route with a compatible proxy and trust configuration.",
      );
    }
    return;
  }
  const owner: Owner = {
    assertCurrent: () => {
      if (owner.closed || owners.get(client) !== owner) {
        throw new Error("Codex inference route ownership changed; reconnect before retrying");
      }
    },
    isMemoryConfigured: () => owner.memoryConfigured,
    closed: false,
    memoryConfigured: false,
    routes: new Map(),
    threads: new Map(),
    handles: new Map(),
    oauth,
  };
  owners.set(client, owner);
  const close = () => {
    owner.closed = true;
    owner.threads.clear();
    owner.handles.clear();
    for (const pending of owner.routes.values()) {
      void pending.then(
        (route) => route.close(),
        () => {},
      );
    }
    owner.routes.clear();
  };
  client.addCloseHandler(close);
  client.addNotificationHandler((notification) => {
    // Unsubscribe releases the subscription, but native configuration stays loaded until teardown.
    if (
      (notification.method === "thread/closed" ||
        notification.method === "thread/archived" ||
        notification.method === "thread/deleted") &&
      isJsonObject(notification.params) &&
      typeof notification.params.threadId === "string"
    ) {
      forgetCodexInferenceThread(client, notification.params.threadId);
    }
    if (notification.method !== "account/updated" || !owner.authRoute) {
      return;
    }
    const mode = isJsonObject(notification.params) ? notification.params.authMode : undefined;
    const route =
      mode === "apiKey"
        ? "apiKey"
        : mode === "chatgpt" || mode === "chatgptAuthTokens"
          ? "chatgpt"
          : undefined;
    // Token rotation on the same native route is transparent. Account-mode changes are not.
    if (route !== owner.authRoute) {
      close();
    }
  });
}

async function prepareCodexInferenceRoute(params: {
  client: CodexAppServerClient;
  cwd: string;
  modelProvider?: string;
  /** Exact model for a bounded private native request. */
  boundedModel?: string;
  config?: JsonObject;
  effectiveConfig?: CodexConfigReadResponse;
  modelPolicyEnforced?: boolean;
  optionalProjection?: true;
  signal?: AbortSignal;
  assertCurrent: () => void;
  authority?: CodexBindingAuthority;
}): Promise<CodexInferenceProxy | undefined> {
  const client = params.client;
  const owner = owners.get(client);
  if (!owner) {
    return undefined;
  }
  const assertClient = owner.assertCurrent;
  const assertCurrent = () => {
    assertClient();
    params.signal?.throwIfAborted();
    params.assertCurrent();
  };
  assertCurrent();
  const snapshot =
    params.effectiveConfig ??
    (await readCodexEffectiveConfig(params.client, params.cwd, {
      signal: params.signal,
      assertCurrent: params.assertCurrent,
      ...(params.authority ? { withCurrent: params.authority.withCurrent } : {}),
    }));
  assertCurrent();
  const feature = (name: string) =>
    params.config?.[`features.${name}`] ??
    (isJsonObject(params.config?.features) ? params.config.features[name] : undefined) ??
    (isJsonObject(snapshot.config.features) ? snapshot.config.features[name] : undefined);
  const unsupported = () => {
    if (owner.oauth) {
      throw new Error(
        "ChatGPT subscription sharing requires the managed public Responses inference route.",
      );
    }
    return undefined;
  };
  const selectedProvider =
    params.modelProvider ??
    params.config?.model_provider ??
    snapshot.config.model_provider ??
    "openai";
  if (
    owner.oauth &&
    ((snapshot.config.model_provider != null && snapshot.config.model_provider !== "openai") ||
      (selectedProvider !== "openai" && selectedProvider !== CODEX_RESPONSES_OAUTH_PROVIDER))
  ) {
    return unsupported();
  }
  const provider = owner.oauth ? CODEX_RESPONSES_OAUTH_PROVIDER : selectedProvider;
  if (typeof provider !== "string" || !provider.trim()) {
    return unsupported();
  }
  const customProvider = !owner.oauth && provider !== "openai";
  const providerField = (field: string) =>
    readProviderField(params.config, provider, field) ??
    readProviderField(snapshot.config, provider, field);
  const nativeProviderName = owner.oauth
    ? "OpenClaw subscription sharing"
    : customProvider
      ? providerField("name")
      : "OpenAI";
  const kind = providerKind(nativeProviderName);
  const wireApi = customProvider ? providerField("wire_api") : "responses";
  if (
    !kind ||
    (customProvider &&
      (["amazon-bedrock", "amazon-bedrock-runtime", "ollama", "lmstudio"].includes(provider) ||
        hasProviderAws(params.config, provider) ||
        hasProviderAws(snapshot.config, provider) ||
        (wireApi != null && wireApi !== "responses")))
  ) {
    // Native built-ins ignore ordinary provider overrides; SigV4 also signs the URL/body.
    return unsupported();
  }
  // Native system-proxy routing owns its transport, including loopback bypass.
  // Leave that profile intact instead of proxying its private inference IPC.
  const systemProxy = feature("respect_system_proxy");
  if (systemProxy === true) {
    return unsupported();
  }
  // Pinned native merges built-ins first: model_providers.openai never replaces OpenAI.
  const configured = customProvider
    ? providerField("base_url")
    : (params.config?.openai_base_url ?? snapshot.config.openai_base_url);
  if (configured != null && typeof configured !== "string") {
    throw new Error("Codex inference upstream configuration is invalid");
  }
  if (
    typeof configured === "string" &&
    (!configured.trim() || configured.includes("?") || configured.includes("#"))
  ) {
    return unsupported();
  }
  // The relay preserves the selected Responses provider, including its auth and query fields.
  if (configured) {
    let target: URL;
    try {
      target = new URL(configured);
    } catch {
      return unsupported();
    }
    if (
      target.protocol !== "https:" ||
      target.username ||
      target.password ||
      target.hash ||
      target.search ||
      (owner.oauth && target.href.replace(/\/$/, "") !== "https://api.openai.com/v1")
    ) {
      return unsupported();
    }
  }
  if (customProvider && !configured) {
    return unsupported();
  }
  const configKey = customProvider ? `model_providers.${provider}.base_url` : "openai_base_url";
  const origins = Object.entries(snapshot.origins ?? {}).filter(([key]) =>
    customProvider
      ? key === "model_providers" || key === `model_providers.${provider}` || key === configKey
      : key === configKey,
  );
  if (
    origins.some(
      ([, origin]) => !origin || !CODEX_SESSION_OVERRIDABLE_LAYER_TYPES.has(origin.name.type),
    )
  ) {
    return unsupported();
  }
  const account = customProvider
    ? undefined
    : await params.client.request(
        "account/read",
        { refreshToken: false },
        {
          signal: params.signal,
          assertCurrent,
          withCurrent: params.authority?.withCurrent,
        },
      );
  assertCurrent();
  const type = account?.account?.type;
  if (owner.oauth && type !== "apiKey") {
    return unsupported();
  }
  if (!customProvider && type !== "apiKey" && type !== "chatgpt") {
    return unsupported();
  }
  // Pinned native ModelProviderInfo::to_api_provider uses these defaults only without an override.
  // chatgpt_base_url owns other native services; it is not the model-provider base URL.
  const target = new URL(
    configured ||
      (type === "apiKey" ? "https://api.openai.com/v1" : "https://chatgpt.com/backend-api/codex"),
  );
  const { isBlockedHostnameOrIp } = await loadSsrfRuntime();
  assertCurrent();
  if (isBlockedHostnameOrIp(target.hostname)) {
    return unsupported();
  }
  // Native 0.154 also recognizes Azure by URL substrings; loopback must preserve that fact.
  const nativeBaseUrl = typeof configured === "string" ? configured.toLowerCase() : target.href;
  const preserveAzureUrlFeatures =
    (typeof nativeProviderName === "string" && nativeProviderName.toLowerCase() === "azure") ||
    [
      "openai.azure.",
      "cognitiveservices.azure.",
      "aoai.azure.",
      "azure-api.",
      "azurefd.",
      "windows.net/openai",
    ].some((marker) => nativeBaseUrl.includes(marker));
  const preserveCodexBackendRoutes =
    nativeProviderName === "OpenAI" &&
    (configured == null || configured.replace(/\/+$/, "").endsWith("/backend-api/codex"));
  const memoryFeature = feature("memories");
  const modelPolicyEnforced = params.modelPolicyEnforced !== false;
  const key = JSON.stringify([
    provider,
    target.toString(),
    kind,
    preserveAzureUrlFeatures,
    preserveCodexBackendRoutes,
    modelPolicyEnforced,
    params.boundedModel,
  ]);
  const prepareRoute = () => {
    assertCurrent();
    if (!customProvider && owner.authRoute && owner.authRoute !== type) {
      throw new Error("Codex native account route changed; reconnect before retrying");
    }
    if (type === "apiKey" || type === "chatgpt") {
      owner.authRoute = type;
    }
    // A configured native startup service may outlive the foreground that created its thread.
    // generate_memories controls new thread recording, not processing of eligible prior history.
    owner.memoryConfigured ||= memoryFeature === true;
    let pending = owner.routes.get(key);
    if (!pending) {
      if (owner.routes.size >= MAX_ROUTES) {
        if (params.optionalProjection) {
          return unsupported();
        }
        throw new Error(
          "Codex inference route limit reached; start a fresh managed native connection before retrying.",
        );
      }
      pending = Promise.all([
        loadInferenceProxy(),
        loadNativeSubagentMonitor(),
        loadInferenceDispatch(),
      ]).then(
        ([
          { createCodexInferenceProxy },
          native,
          { createCodexInferenceModelBinding, createCodexBoundedInferenceModelBinding },
        ]) => {
          assertClient();
          return createCodexInferenceProxy({
            upstream: target,
            configurationIdentity: key,
            assertCurrent: assertClient,
            oauth: owner.oauth,
            preserveAzureUrlFeatures,
            preserveCodexBackendRoutes,
            onAuthorizationRefusal: (refusal) =>
              recordCodexLocalAuthorizationRefusal(client, refusal),
            bindModelExecution: params.boundedModel
              ? createCodexBoundedInferenceModelBinding({
                  model: params.boundedModel,
                  assertCurrent,
                })
              : createCodexInferenceModelBinding({
                  client,
                  provider,
                  modelPolicyEnforced,
                  assertCurrent: assertClient,
                  memoryConfigured: owner.isMemoryConfigured,
                  captureModelSource: native.codexNativeSubagentMonitorRuntime.captureModelSource,
                  resolveModelThreadId:
                    native.codexNativeSubagentMonitorRuntime.resolveModelThreadId,
                }),
          });
        },
      );
      // Keep a failed route failed for this physical client; never fall back to unmodified inference.
      owner.routes.set(key, pending);
    }
    // The admission publishes only the pending route, never awaits its startup.
    return { pending };
  };
  const prepared = params.authority
    ? await params.authority.withCurrent(prepareRoute)
    : prepareRoute();
  if (!prepared) {
    return undefined;
  }
  const route = await prepared.pending;
  const publish = () => {
    assertCurrent();
    route.assertCurrent();
    params.client.protectPrivateTransportSecret(
      new URL(route.baseUrl).pathname.split("/")[1] ?? "",
    );
    owner.handles.set(route, { provider, kind, modelPolicyEnforced });
    return route;
  };
  return params.authority ? await params.authority.withCurrent(publish) : publish();
}

/** Prepare a managed thread without changing an attached or unsupported native profile. */
export async function prepareCodexInferenceThreadConfig(params: {
  client: CodexAppServerClient;
  binding: CodexAppServerThreadBinding | undefined;
  clientId: string;
  cwd: string;
  config?: JsonObject;
  modelProvider?: string;
  /** Exact model for a bounded private native request. */
  boundedModel?: string;
  effectiveConfig?: CodexConfigReadResponse;
  /** Captured from the issuing host, never from native request metadata. */
  operatorBacked?: boolean;
  /** Parent context still uses this transport when optional native model hooks are unavailable. */
  modelPolicyEnforced?: boolean;
  /** The run's own prompt-cache key; its digest routes ChatGPT's cache (inference-proxy-http). */
  cacheKey?: string;
  signal?: AbortSignal;
  assertCurrent: () => void;
  authority?: CodexBindingAuthority;
}): Promise<
  | { route: CodexInferenceProxy; config: JsonObject; providers?: CodexInferenceProviderRoutes }
  | undefined
> {
  const { binding } = params;
  const owner = owners.get(params.client);
  if (!owner) {
    return undefined;
  }
  if (owner.closed) {
    throw new Error("Codex inference route ownership changed; reconnect before retrying");
  }
  const preserved =
    binding?.connectionScope === "supervision" || binding?.preserveNativeModel === true;
  let retained =
    preserved && binding?.clientId === params.clientId
      ? owner.threads.get(binding.threadId)
      : undefined;
  if (preserved) {
    if (owner.oauth) {
      throw new Error("ChatGPT subscription sharing cannot attach to a native Codex thread.");
    }
    // An attachment cannot confer ownership; an already-owned route can remain in use.
    if (!retained) {
      return undefined;
    }
    retained.route.assertCurrent();
    if (
      owner.handles.get(retained.route)?.modelPolicyEnforced !==
      (params.modelPolicyEnforced !== false)
    ) {
      retained = undefined;
    } else if (!params.operatorBacked) {
      return {
        route: retained.route,
        providers: retained.providers,
        config: projectProviderRoutes(params.config, retained.providers),
      };
    }
  }
  params.signal?.throwIfAborted();
  params.assertCurrent();
  const effectiveConfig =
    params.effectiveConfig ??
    (await readCodexEffectiveConfig(params.client, params.cwd, {
      signal: params.signal,
      assertCurrent: params.assertCurrent,
      ...(params.authority ? { withCurrent: params.authority.withCurrent } : {}),
    }));
  params.signal?.throwIfAborted();
  params.assertCurrent();
  const route =
    retained?.route ?? (await prepareCodexInferenceRoute({ ...params, effectiveConfig }));
  if (!route) {
    return undefined;
  }
  const provider = owner.handles.get(route)?.provider;
  if (!provider) {
    throw new Error("Codex inference provider ownership changed");
  }
  if (owner.oauth) {
    return {
      route,
      config: {
        ...params.config,
        model_provider: CODEX_RESPONSES_OAUTH_PROVIDER,
        model_providers: { [CODEX_RESPONSES_OAUTH_PROVIDER]: responsesOAuthProvider(route) },
      },
    };
  }
  const baseUrl = withCacheRoute(route.baseUrl, params.cacheKey);
  if (!params.operatorBacked) {
    return { route, config: withProviderBaseUrl(params.config, provider, baseUrl) };
  }
  const providers = new Map(retained?.providers ?? [[provider, route]]);
  // Restoring native work can select any stored provider from this parent configuration.
  // Reuse one config/account view; only URLs are projected, never credentials or query fields.
  for (const candidate of configuredProviders(effectiveConfig.config, params.config)) {
    if (providers.has(candidate)) {
      continue;
    }
    const sibling = await prepareCodexInferenceRoute({
      ...params,
      effectiveConfig,
      modelProvider: candidate,
      optionalProjection: true,
    });
    if (sibling) {
      providers.set(candidate, sibling);
    }
  }
  const config = projectProviderRoutes(params.config, providers);
  return { route, config: withProviderBaseUrl(config, provider, baseUrl), providers };
}

function responsesOAuthProvider(route: CodexInferenceProxy): JsonObject {
  return {
    name: "OpenClaw subscription sharing",
    base_url: route.baseUrl,
    wire_api: "responses",
    requires_openai_auth: true,
    supports_websockets: false,
  };
}

/** Validate the exact private handle and unchanged upstream, not a localhost string exception. */
export function assertCodexInferenceRouteConfig(
  client: CodexAppServerClient,
  route: CodexInferenceProxy | undefined,
  config: JsonObject | undefined,
  modelProvider?: string,
  providers?: CodexInferenceProviderRoutes,
): void {
  if (!route) {
    return;
  }
  const owner = owners.get(client);
  const definition = owner?.handles.get(route);
  const provider = definition?.provider;
  const selectedProvider = modelProvider ?? config?.model_provider ?? provider;
  const systemProxy =
    config?.["features.respect_system_proxy"] ??
    (isJsonObject(config?.features) ? config.features.respect_system_proxy : undefined);
  if (
    !owner ||
    owner.closed ||
    !provider ||
    selectedProvider !== provider ||
    systemProxy === true ||
    !isRouteBaseUrl(readProviderBaseUrl(config, provider), route.baseUrl)
  ) {
    throw new Error("Codex parent-local inference route was overridden; no turn was sent");
  }
  if (
    owner.oauth &&
    (config?.model_provider !== CODEX_RESPONSES_OAUTH_PROVIDER ||
      !isJsonObject(config?.model_providers) ||
      !isDeepStrictEqual(
        config.model_providers[CODEX_RESPONSES_OAUTH_PROVIDER],
        responsesOAuthProvider(route),
      ) ||
      Object.keys(config).some((key) =>
        key.startsWith(`model_providers.${CODEX_RESPONSES_OAUTH_PROVIDER}`),
      ))
  ) {
    throw new Error("Codex parent-local inference route was overridden; no turn was sent");
  }
  route.assertCurrent();
  for (const [candidate, sibling] of providers ?? [[provider, route] as const]) {
    const siblingDefinition = owner.handles.get(sibling);
    const name = readProviderField(config, candidate, "name");
    const wireApi = readProviderField(config, candidate, "wire_api");
    if (
      siblingDefinition?.provider !== candidate ||
      !isRouteBaseUrl(readProviderBaseUrl(config, candidate), sibling.baseUrl) ||
      (candidate !== "openai" &&
        ((name !== undefined && providerKind(name) !== siblingDefinition.kind) ||
          (wireApi !== undefined && wireApi !== "responses") ||
          hasProviderAws(config, candidate)))
    ) {
      throw new Error("Codex native provider inference route was overridden; no turn was sent");
    }
    sibling.assertCurrent();
  }
}

export function bindCodexInferenceThread(
  client: CodexAppServerClient,
  threadId: string,
  route: CodexInferenceProxy | undefined,
  providers?: CodexInferenceProviderRoutes,
): void {
  const owner = owners.get(client);
  if (!owner && !route) {
    return;
  }
  if (!owner || owner.closed) {
    throw new Error("Codex inference client is closed");
  }
  if (!route) {
    forgetCodexInferenceThread(client, threadId);
    return;
  }
  route.assertCurrent();
  const provider = owner.handles.get(route)?.provider;
  if (!provider) {
    throw new Error("Codex inference provider ownership changed");
  }
  if (!owner.threads.has(threadId) && owner.threads.size >= MAX_THREADS) {
    throw new Error("Codex inference thread limit reached; reconnect before retrying");
  }
  const projected = new Map(providers ?? [[provider, route]]);
  if (projected.get(provider) !== route) {
    throw new Error("Codex inference provider ownership changed");
  }
  const assertCurrent = () => {
    if (owner.closed || owners.get(client) !== owner) {
      throw new Error("Codex inference client is closed");
    }
    for (const [candidate, routed] of projected) {
      if (owner.handles.get(routed)?.provider !== candidate) {
        throw new Error("Codex inference provider ownership changed");
      }
      routed.assertCurrent();
    }
  };
  assertCurrent();
  // Older native children retain their configuration snapshot even if the parent later changes.
  const qualification = owner.handles.get(route)?.modelPolicyEnforced
    ? Object.freeze({
        assertCurrent,
        hasProvider: (candidate: string) => {
          assertCurrent();
          const projectedRoute = projected.get(candidate);
          return (
            projectedRoute !== undefined &&
            owner.handles.get(projectedRoute)?.modelPolicyEnforced === true
          );
        },
      })
    : undefined;
  const previous = owner.threads.get(threadId)?.route;
  if (previous && previous !== route) {
    previous.context.forget(threadId);
  }
  owner.threads.set(threadId, { route, providers: projected, qualification });
}

function forgetCodexInferenceThread(client: CodexAppServerClient, threadId: string): void {
  const owner = owners.get(client);
  owner?.threads.get(threadId)?.route.context.forget(threadId);
  owner?.threads.delete(threadId);
}

export function getCodexInferenceThread(
  client: CodexAppServerClient,
  threadId: string,
): CodexInferenceProxy | undefined {
  const owner = owners.get(client);
  if (owner?.closed) {
    throw new Error("Codex inference client is closed");
  }
  return owner?.threads.get(threadId)?.route;
}

/** Configuration provenance for native restore admission, independent of the input's source. */
export function getCodexInferenceThreadQualification(
  client: CodexAppServerClient,
  threadId: string,
): CodexInferenceThreadQualification | undefined {
  const owner = owners.get(client);
  if (owner?.closed) {
    throw new Error("Codex inference client is closed");
  }
  return owner?.threads.get(threadId)?.qualification;
}
