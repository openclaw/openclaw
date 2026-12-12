// Host policy ports for the reusable transport package. Fetch guarding,
// secret redaction, strict-tool policy, and diagnostics logging are owned by
// the embedding application (OpenClaw core installs its implementations via
// configureAiTransportHost); the library defaults below are inert so external
// consumers get safe, dependency-free behavior without wiring anything.
import type { Api, Context, Model, ModelRequestHeaders, StreamFn } from "@openclaw/llm-core";
import type { ApiRegistry } from "./api-registry.js";
import { transformMessages } from "./transcript-transform.js";

/** Provider capability facts needed by the package-owned transports. */
export interface AiProviderRequestCapabilities {
  endpointClass: string;
  knownProviderFamily: string;
  supportsNativeStreamingUsageCompat: boolean;
  supportsOpenAICompletionsStreamingUsageCompat: boolean;
  usesExplicitProxyLikeEndpoint: boolean;
  allowsAnthropicServiceTier: boolean;
}

/** Transport-safe provider policy input kept independent of OpenClaw config types. */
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

/** Context shared by plugin-owned provider stream hooks. */
export interface AiProviderStreamHookContext {
  config?: unknown;
  agentId?: string;
  agentDir?: string;
  workspaceDir?: string;
  /** Selected credential facts supplied by the host; never credential material. */
  auth?: { mode: string; authFlow?: string };
  provider: string;
  modelId: string;
  model: Model;
  /** Wire-format API before simple completion projects an internal transport alias. */
  sourceApi?: Api;
}

/** Narrow plugin-runtime port used by package-owned transports. */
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

/** Host-owned transcript normalization contract used immediately before provider projection. */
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
    /** Raw-argument adapters bound arguments after selecting their saved wire bytes. */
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

/** Narrow host ports consumed by the built-in provider adapters. */
export interface AiTransportHost {
  /** Creates background resources outside the embedding application's request contexts. */
  runInDetachedAsyncContext<T>(run: () => T): T;
  /** Retains accepted lifecycle work after its caller observes cancellation. */
  observePendingProviderWork?: (pending: Promise<unknown>) => void;
  /**
   * Builds a policy-guarded fetch for one model request.
   * Returning undefined keeps the provider SDK's default fetch.
   */
  buildModelFetch(
    model: Model,
    timeoutMs?: number,
    options?: ModelFetchOptions,
  ): typeof fetch | undefined;
  /** Resolves host-owned process-local secret sentinel substrings immediately before egress. */
  resolveSecretSentinel(value: string): string;
  /** Resolves visible headers and host-private request overrides before plugin handoff. */
  unwrapModelTransportSentinels?<T extends Model>(model: T, boundary: string): T;
  /** Redacts transport diagnostic text before logging. */
  redactToolPayloadText(text: string): string;
  /**
   * Derives a digest for bounded diagnostic content. A content-derived digest confirms
   * guessed content once published, so hosts derive it with a secret instead of a
   * public hash. Implementations must always return a digest: falling back to a
   * content-derived value would restore the confirmation oracle this hook exists
   * to remove.
   */
  hashDiagnosticValue?(value: string): string;
  /** Normalizes Anthropic inline image blocks before provider payload construction. */
  normalizeAnthropicInlineContentBlocks?: AnthropicInlineContentNormalizer;
  /** Provider-plugin operations required by the generic package transports. */
  plugin: AiTransportPluginHost;
  /** Builds provider-owned Copilot compatibility headers for one message turn. */
  buildCopilotDynamicHeaders(messages: Context["messages"]): Record<string, string>;
  /** Resolves provider capability flags used by payload compatibility policy. */
  resolveProviderRequestCapabilities(
    input: AiProviderRequestPolicyInput,
  ): AiProviderRequestCapabilities;
  /** Merges host-owned provider request headers and attribution policy. */
  resolveProviderRequestHeaders(input: {
    provider?: string;
    api?: string;
    baseUrl?: string;
    providerHeaders?: ModelRequestHeaders;
    callerHeaders?: ModelRequestHeaders;
    precedence?: "caller-wins" | "defaults-win";
    model?: object;
  }): ModelRequestHeaders | undefined;
  /** Whether this resolved route runs a self-hosted model on a local endpoint. */
  isLocalGenerationModel?(model: Model, responseModel?: string): boolean;
  /** Returns the host-configured request timeout attached to a model. */
  resolveModelRequestTimeoutMs(model: Model): number | undefined;
  /** With scope "fetch", requires guarded fetch dispatch; native WebSockets must also exclude it. */
  requiresManagedTransport(model: Model, scope?: "fetch"): boolean;
  /** Copies host-owned managed-transport state onto a projected model. */
  inheritManagedTransport(source: Model, target: Model): Model;
  /** Host-owned deep-immutability proof; absent hosts simply convert each request. */
  immutableData?: {
    isPlainData?(this: void, value: unknown): boolean;
    isDeeplyFrozenPlainData(value: unknown): boolean;
    freezeJsonSnapshot<T>(value: T): T;
  };
  /** Applies host-owned transcript replay and pairing rules. */
  transformTransportMessages: AiTransformTransportMessages;
  /** Registers a custom transport API with the host's stream error bridge. */
  registerCustomApi(registry: ApiRegistry, api: Api, streamFn: StreamFn): boolean;
  /** Optional for existing embedding hosts; omitted means the host decides at emission. */
  isLogEnabled?(subsystem: string, level: "debug" | "info" | "warn"): boolean;
  /**
   * Emits one transport diagnostic; build runs only when the host logs it and
   * may return null to suppress the entry (e.g. de-duplication).
   */
  logDebug(
    subsystem: string,
    build: () => { message: string; data?: Record<string, unknown> } | null,
  ): void;
  /** Emits an informational transport diagnostic through the host logger. */
  logInfo(subsystem: string, message: string, data?: Record<string, unknown>): void;
  /** Emits a warning through the host logger. */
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
    // Avoid a static node:async_hooks import: transports also load in browsers.
    scope: createAiTransportHostScope(),
    pendingHost: undefined,
    pendingOperations: 0,
    pendingRegistrations: [],
  };
  globalStore[HOST_STATE_KEY] = state;
  return state;
}

// Native plugins and source modules can share the retained default runtime.
// Its providers must also share host policy and async scope across module copies.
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

/** Reports whether distinct host policy can survive asynchronous work. */
export function supportsScopedAiTransportHosts(): boolean {
  return hostState.scope !== undefined;
}

/** Resolves an explicit embedding policy without replacing the process default. */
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

/** Provider operations retain their policy across lazy loads and asynchronous I/O. */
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

/** Installers must read the process default, never an unrelated operation's scoped policy. */
export function getDefaultAiTransportHost(): ActiveAiTransportHost {
  return hostState.active;
}

/** Installs host implementations for the transport policy ports. */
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

  // Transport modules may register before host wiring. Drain once after a concrete
  // registrar installs so module caching cannot permanently lose those registrations.
  const pending = hostState.pendingRegistrations.splice(0);
  for (const registration of pending) {
    transportHost.registerCustomApi(registration.registry, registration.api, registration.streamFn);
  }
}

/** Returns the active transport host (inert defaults unless configured). */
export function getAiTransportHost(): ActiveAiTransportHost {
  return hostState.scope?.getStore() ?? hostState.active;
}

/** Resolves sentinel substrings in custom headers at a no-fetch adapter boundary. */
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
      // Keep SDK deletion sentinels opaque to credential resolution.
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
