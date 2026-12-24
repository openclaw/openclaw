import type { Api, Context, Model, ModelRequestHeaders, StreamFn } from "@openclaw/llm-core";
import type { ApiRegistry } from "./api-registry.js";
import { transformMessages } from "./transcript-transform.js";

export interface AiProviderRequestCapabilities {
  endpointClass: string;
  knownProviderFamily: string;
  supportsNativeStreamingUsageCompat: boolean;
  supportsOpenAICompletionsStreamingUsageCompat: boolean;
  usesExplicitProxyLikeEndpoint: boolean;
  allowsAnthropicServiceTier: boolean;
}

export interface AiProviderRequestPolicyInput {
  provider?: string;
  api?: string;
  baseUrl?: string;
  capability?: "llm" | "audio" | "image" | "video" | "other";
  transport?: "stream" | "websocket" | "http" | "media-understanding";
  modelId?: string | null;
  compat?: unknown;
  model?: object;
}

export interface AiProviderStreamHookContext {
  config?: unknown;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  auth?: { mode: string; authFlow?: string };
  provider: string;
  modelId: string;
  model: Model;
  sourceApi?: Api;
}

export interface AiTransportPluginHost {
  resolveProviderStream(
    this: void,
    params: {
      provider: string;
      config?: unknown;
      workspaceDir?: string;
      env?: NodeJS.ProcessEnv;
      allowRuntimePluginLoad?: boolean;
      context: AiProviderStreamHookContext;
    },
  ): StreamFn | undefined;
  resolveTransportTurnState(
    this: void,
    params: {
      provider: string;
      modelId?: string | null;
      config?: unknown;
      workspaceDir?: string;
      env?: NodeJS.ProcessEnv;
      allowRuntimePluginLoad?: boolean;
      context: {
        provider: string;
        modelId: string;
        model?: Model;
        sessionId?: string;
        turnId: string;
        attempt: number;
        transport: "stream" | "websocket";
      };
    },
  ):
    | {
        headers?: Record<string, string>;
        metadata?: Record<string, string>;
        websocket?: {
          headers?: Record<string, string>;
          degradeCooldownMs?: number;
        };
      }
    | undefined;
  wrapSimpleCompletionStream(
    this: void,
    params: {
      provider: string;
      config?: unknown;
      context: AiProviderStreamHookContext & { streamFn: StreamFn };
    },
  ): StreamFn | undefined;
  createAnthropicVertexStream(
    this: void,
    model: Pick<Model, "baseUrl">,
    env?: NodeJS.ProcessEnv,
  ): StreamFn;
}

export type AiTransformTransportMessages = (
  messages: Context["messages"],
  model: Model,
  normalizeToolCallId?: (
    id: string,
    targetModel: Model,
    source: { provider: string; api: Api; model: string },
  ) => string,
  options?: {
    normalizeSameModelToolCallIds?: boolean;
    preserveCrossModelToolCallThoughtSignature?: boolean;
    preserveUnframedToolResults?: boolean;
    toolArgumentReplay?: "normalized" | "raw";
  },
) => Context["messages"];

export type AiInlineTextBlock = { type: "text"; text: string };
export type AiInlineImageBlock = { type: "image"; data: string; mimeType: string };
export type AiInlineContentBlock = AiInlineTextBlock | AiInlineImageBlock;
type AnthropicInlineContentNormalizer = (
  content: readonly AiInlineContentBlock[],
) => Promise<AiInlineContentBlock[]>;

export type ModelFetchOptions = {
  sanitizeSse?: boolean;
  onSseComment?: () => void;
  formatJsonSseData?: (data: string) => string;
};

export interface AiTransportHost {
  runInDetachedAsyncContext<T>(run: () => T): T;
  observePendingProviderWork?: (pending: Promise<unknown>) => void;
  buildModelFetch(
    model: Model,
    timeoutMs?: number,
    options?: ModelFetchOptions,
  ): typeof fetch | undefined;
  resolveSecretSentinel(value: string): string;
  unwrapModelTransportSentinels?<T extends Model>(model: T, boundary: string): T;
  redactToolPayloadText(text: string): string;
  normalizeAnthropicInlineContentBlocks?: AnthropicInlineContentNormalizer;
  plugin: AiTransportPluginHost;
  buildCopilotDynamicHeaders(messages: Context["messages"]): Record<string, string>;
  resolveProviderRequestCapabilities(
    input: AiProviderRequestPolicyInput,
  ): AiProviderRequestCapabilities;
  resolveProviderRequestHeaders(input: {
    provider?: string;
    api?: string;
    baseUrl?: string;
    providerHeaders?: ModelRequestHeaders;
    callerHeaders?: ModelRequestHeaders;
    precedence?: "caller-wins" | "defaults-win";
    model?: object;
  }): ModelRequestHeaders | undefined;
  isLocalGenerationModel?(model: Model, responseModel?: string): boolean;
  /** Reads a server's context rejection. Remembers its limit if at least `minimumWindow`. */
  observeContextRejection?(
    model: Pick<Model, "api" | "baseUrl" | "id" | "provider">,
    errorMessage: string,
    minimumWindow: number,
  ): { contextWindow?: number; inputTokens?: number };
  resolveModelRequestTimeoutMs(model: Model): number | undefined;
  requiresManagedTransport(model: Model, scope?: "fetch"): boolean;
  inheritManagedTransport(source: Model, target: Model): Model;
  immutableData?: {
    isPlainData?(this: void, value: unknown): boolean;
    isDeeplyFrozenPlainData(value: unknown): boolean;
    freezeJsonSnapshot<T>(value: T): T;
  };
  transformTransportMessages: AiTransformTransportMessages;
  registerCustomApi(registry: ApiRegistry, api: Api, streamFn: StreamFn): boolean;
  isLogEnabled?(subsystem: string, level: "debug" | "info" | "warn"): boolean;
  logDebug(
    subsystem: string,
    build: () => { message: string; data?: Record<string, unknown> } | null,
  ): void;
  logInfo(subsystem: string, message: string, data?: Record<string, unknown>): void;
  logWarn(subsystem: string, message: string, data?: Record<string, unknown>): void;
}

const MAX_PENDING_CUSTOM_API_REGISTRATIONS = 32;

type PendingCustomApiRegistration = {
  registry: ApiRegistry;
  api: Api;
  streamFn: StreamFn;
};

function queueCustomApiRegistration(registry: ApiRegistry, api: Api, streamFn: StreamFn): boolean {
  const existing = hostState.pendingRegistrations.find(
    (registration) => registration.registry === registry && registration.api === api,
  );
  if (existing) {
    existing.streamFn = streamFn;
    return false;
  }
  if (hostState.pendingRegistrations.length >= MAX_PENDING_CUSTOM_API_REGISTRATIONS) {
    throw new Error("Too many custom transport APIs were registered before host configuration");
  }
  hostState.pendingRegistrations.push({ registry, api, streamFn });
  return false;
}

type ActiveAiTransportHost = Omit<AiTransportHost, "normalizeAnthropicInlineContentBlocks"> & {
  normalizeAnthropicInlineContentBlocks: AnthropicInlineContentNormalizer;
};

const inertAiTransportHost: ActiveAiTransportHost = {
  runInDetachedAsyncContext: (run) => run(),
  buildModelFetch: () => undefined,
  resolveSecretSentinel: (value) => value,
  redactToolPayloadText: (text) => text,
  normalizeAnthropicInlineContentBlocks: async (content) => [...content],
  plugin: {
    resolveProviderStream: () => undefined,
    resolveTransportTurnState: () => undefined,
    wrapSimpleCompletionStream: () => undefined,
    createAnthropicVertexStream: () => {
      throw new Error("Anthropic Vertex transport is not configured by the embedding host");
    },
  },
  buildCopilotDynamicHeaders: () => ({}),
  resolveProviderRequestCapabilities: () => ({
    endpointClass: "default",
    knownProviderFamily: "",
    supportsNativeStreamingUsageCompat: false,
    supportsOpenAICompletionsStreamingUsageCompat: false,
    usesExplicitProxyLikeEndpoint: false,
    allowsAnthropicServiceTier: false,
  }),
  resolveProviderRequestHeaders: ({ providerHeaders, callerHeaders, precedence }) => ({
    ...(precedence === "caller-wins" ? providerHeaders : callerHeaders),
    ...(precedence === "caller-wins" ? callerHeaders : providerHeaders),
  }),
  resolveModelRequestTimeoutMs: () => undefined,
  requiresManagedTransport: () => false,
  inheritManagedTransport: (_source, target) => target,
  transformTransportMessages: (messages, model, normalizeToolCallId, options) =>
    transformMessages(
      messages,
      model,
      normalizeToolCallId,
      undefined,
      options?.toolArgumentReplay,
      getAiTransportHost().immutableData,
    ),
  registerCustomApi: queueCustomApiRegistration,
  isLogEnabled: () => true,
  logDebug: () => {},
  logInfo: () => {},
  logWarn: () => {},
};

type ProcessWithAsyncHooksBuiltin = NodeJS.Process & {
  getBuiltinModule?: (id: "node:async_hooks") => {
    AsyncLocalStorage: new <T>() => {
      getStore(): T | undefined;
      run<R>(store: T, callback: () => R): R;
    };
  };
};

function createAiTransportHostScope() {
  if (typeof process === "undefined") {
    return undefined;
  }
  // SAFETY: Node's Process type can lag the process.getBuiltinModule runtime API.
  const asyncHooks = (process as ProcessWithAsyncHooksBuiltin).getBuiltinModule?.(
    "node:async_hooks",
  );
  return asyncHooks ? new asyncHooks.AsyncLocalStorage<ActiveAiTransportHost>() : undefined;
}

type AiTransportHostState = {
  inert: ActiveAiTransportHost;
  active: ActiveAiTransportHost;
  scope: ReturnType<typeof createAiTransportHostScope>;
  pendingHost: ActiveAiTransportHost | undefined;
  pendingOperations: number;
  pendingRegistrations: PendingCustomApiRegistration[];
};

const HOST_STATE_KEY = Symbol.for("openclaw.ai.transportHost");

function resolveAiTransportHostState(): AiTransportHostState {
  // SAFETY: globalThis is an object; this view only accesses our symbol-owned state.
  const globalStore = globalThis as Record<PropertyKey, unknown>;
  if (Object.hasOwn(globalStore, HOST_STATE_KEY)) {
    // SAFETY: this module is the sole writer of this symbol and always stores AiTransportHostState.
    return globalStore[HOST_STATE_KEY] as AiTransportHostState;
  }
  const state: AiTransportHostState = {
    inert: inertAiTransportHost,
    active: inertAiTransportHost,
    scope: createAiTransportHostScope(),
    pendingHost: undefined,
    pendingOperations: 0,
    pendingRegistrations: [],
  };
  globalStore[HOST_STATE_KEY] = state;
  return state;
}

const hostState = resolveAiTransportHostState();

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof Reflect.get(value, "then") === "function"
  );
}

function trackUnscopedOperation(host: ActiveAiTransportHost, result: unknown): void {
  if (!isPromiseLike(result)) {
    return;
  }
  hostState.pendingHost = host;
  hostState.pendingOperations += 1;
  const release = () => {
    hostState.pendingOperations -= 1;
    if (hostState.pendingOperations === 0) {
      hostState.pendingHost = undefined;
    }
  };
  void Promise.resolve(result).then(release, release);
}

export function supportsScopedAiTransportHosts(): boolean {
  return hostState.scope !== undefined;
}

export function createAiTransportHost(host: Partial<AiTransportHost> = {}): ActiveAiTransportHost {
  return {
    ...hostState.inert,
    ...host,
    normalizeAnthropicInlineContentBlocks:
      host.normalizeAnthropicInlineContentBlocks ??
      hostState.inert.normalizeAnthropicInlineContentBlocks,
    plugin: { ...hostState.inert.plugin, ...host.plugin },
  };
}

export function runWithAiTransportHost<T>(host: ActiveAiTransportHost, run: () => T): T {
  if (!hostState.scope) {
    if (host !== hostState.active) {
      throw new Error("Scoped AI transport hosts require Node.js async context support");
    }
    if (hostState.pendingHost && hostState.pendingHost !== host) {
      throw new Error("AI transport host changed while browser provider work was still pending");
    }
    const result = run();
    trackUnscopedOperation(host, result);
    return result;
  }
  return hostState.scope.run(host, run);
}

export function getDefaultAiTransportHost(): ActiveAiTransportHost {
  return hostState.active;
}

export function configureAiTransportHost(host: Partial<AiTransportHost>): void {
  if (!hostState.scope && hostState.pendingOperations > 0) {
    throw new Error("Cannot replace the AI transport host while browser provider work is pending");
  }
  hostState.active = createAiTransportHost(host);
  const transportHost = hostState.active;
  if (
    transportHost.registerCustomApi === hostState.inert.registerCustomApi ||
    hostState.pendingRegistrations.length === 0
  ) {
    return;
  }

  const pending = hostState.pendingRegistrations.splice(0);
  for (const registration of pending) {
    transportHost.registerCustomApi(registration.registry, registration.api, registration.streamFn);
  }
}

export function getAiTransportHost(): ActiveAiTransportHost {
  return hostState.scope?.getStore() ?? hostState.active;
}

export function resolveAiTransportHeaderSentinels(
  headers: ModelRequestHeaders | undefined,
): ModelRequestHeaders | undefined {
  if (!headers) {
    return undefined;
  }
  const host = getAiTransportHost();
  let resolvedHeaders: ModelRequestHeaders | undefined;
  for (const [name, value] of Object.entries(headers)) {
    if (value === null) {
      continue;
    }
    const resolved = host.resolveSecretSentinel(value);
    if (resolved !== value) {
      resolvedHeaders ??= { ...headers };
      resolvedHeaders[name] = resolved;
    }
  }
  return resolvedHeaders ?? headers;
}
