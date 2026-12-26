import { AnthropicVertex as AnthropicVertexSdk } from "@anthropic-ai/vertex-sdk";
import { GoogleAuth, type GoogleAuthOptions } from "google-auth-library";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  stream as streamDefault,
  type Model,
  type ProviderStreamOptions,
} from "openclaw/plugin-sdk/llm";
import {
  resolveClaudeOpus5ModelIdentity,
  resolveClaudeSonnet5ModelIdentity,
  requiresClaudeMandatoryAdaptiveThinking,
  supportsClaudeAdaptiveThinking,
} from "openclaw/plugin-sdk/provider-model-shared";
import {
  applyAnthropicThinkingOptions,
  clampMaxTokensToModel,
  copyProviderAcceptanceObserver,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import { EnvHttpProxyAgent, fetch as undiciFetch } from "undici";
import { resolveAnthropicVertexClientRegion } from "./region-endpoint.js";
import { resolveAnthropicVertexAdcCredentials, resolveAnthropicVertexProjectId } from "./region.js";

const GOOGLE_CLOUD_PLATFORM_SCOPE = "https://www.googleapis.com/auth/cloud-platform";

let googleAuthDispatcher: EnvHttpProxyAgent | undefined;

const googleAuthFetch: typeof globalThis.fetch = (input, init) => {
  googleAuthDispatcher ??= new EnvHttpProxyAgent();
  const fetchInit = { ...init } as Parameters<typeof undiciFetch>[1] & { agent?: unknown };
  delete fetchInit.agent;
  fetchInit.dispatcher = googleAuthDispatcher;
  return undiciFetch(
    input as Parameters<typeof undiciFetch>[0],
    fetchInit,
  ) as unknown as ReturnType<typeof globalThis.fetch>;
};

type AnthropicVertexClientFactory = (options: {
  fetch?: typeof globalThis.fetch;
  maxRetries: number;
}) => unknown;

type AnthropicVertexTransportOptions = ProviderStreamOptions &
  Parameters<typeof applyAnthropicThinkingOptions>[1] & {
    createClient: AnthropicVertexClientFactory;
  };

type AnthropicVertexClientOptions = {
  baseURL?: string;
  fetch?: typeof globalThis.fetch;
  googleAuth: GoogleAuth;
  maxRetries: number;
  projectId?: string;
  region: string;
};

export type AnthropicVertexStreamDeps = {
  AnthropicVertex: new (options: AnthropicVertexClientOptions) => unknown;
  GoogleAuth: new (options?: GoogleAuthOptions) => GoogleAuth;
  streamAnthropic: typeof streamDefault;
};

const defaultAnthropicVertexStreamDeps: AnthropicVertexStreamDeps = {
  AnthropicVertex: AnthropicVertexSdk,
  GoogleAuth,
  streamAnthropic: streamDefault,
};

function defaultVertexReasoning(model: Model<"anthropic-messages">) {
  if (resolveClaudeSonnet5ModelIdentity(model) || resolveClaudeOpus5ModelIdentity(model)) {
    // A listed manual-only deployment needs a level to reserve its budget.
    // Adaptive deployments instead inherit the generation-specific effort.
    return supportsClaudeAdaptiveThinking(model) ? undefined : "high";
  }
  return requiresClaudeMandatoryAdaptiveThinking(model) ? undefined : "off";
}

export function resolveAnthropicVertexOptions(model: Model, options?: Parameters<StreamFn>[2]) {
  // SAFETY: Vertex always sends Anthropic Messages, including normalized model aliases.
  const transportModel = (
    model.api === "anthropic-messages" ? model : { ...model, api: "anthropic-messages" as const }
  ) as Model<"anthropic-messages">;
  const reasoning = options?.reasoning ?? defaultVertexReasoning(transportModel);
  const opts: Parameters<typeof applyAnthropicThinkingOptions>[1] = {
    maxTokens: Math.floor(
      clampMaxTokensToModel(transportModel, options?.maxTokens ?? transportModel.maxTokens),
    ),
  };
  applyAnthropicThinkingOptions(
    transportModel,
    opts,
    { reasoning, thinkingBudgets: options?.thinkingBudgets },
    "provider",
  );
  return { transportModel, opts };
}

export function createAnthropicVertexStreamFn(
  projectId: string | undefined,
  region: string,
  baseURL?: string,
  deps: AnthropicVertexStreamDeps = defaultAnthropicVertexStreamDeps,
  env?: NodeJS.ProcessEnv,
): StreamFn {
  const adcConfig = resolveAnthropicVertexAdcCredentials(env);
  const googleAuth = new deps.GoogleAuth({
    scopes: [GOOGLE_CLOUD_PLATFORM_SCOPE],
    ...(adcConfig ? { credentials: adcConfig } : {}),
    clientOptions: {
      transporterOptions: { fetchImplementation: googleAuthFetch },
    },
  });
  // Core supplies the guarded model fetch; the shared GoogleAuth keeps its token cache.
  const createClient: AnthropicVertexClientFactory = ({ fetch, maxRetries }) =>
    new deps.AnthropicVertex({
      googleAuth,
      region,
      maxRetries,
      ...(fetch ? { fetch } : {}),
      ...(baseURL ? { baseURL } : {}),
      ...(projectId ? { projectId } : {}),
    });

  return (model, context, options) => {
    const { transportModel, opts: reply } = resolveAnthropicVertexOptions(model, options);
    const opts: AnthropicVertexTransportOptions = copyProviderAcceptanceObserver(options, {
      createClient,
      ...(options?.temperature !== undefined ? { temperature: options.temperature } : {}),
      ...reply,
      signal: options?.signal,
      cacheRetention: options?.cacheRetention,
      ...(options?.cacheRetentionDefault !== undefined
        ? { cacheRetentionDefault: options.cacheRetentionDefault }
        : {}),
      sessionId: options?.sessionId,
      headers: options?.headers,
      onPayload: options?.onPayload,
      onResponse: options?.onResponse,
      maxRetryDelayMs: options?.maxRetryDelayMs,
      metadata: options?.metadata,
    });

    return deps.streamAnthropic(transportModel, context, opts);
  };
}

function resolveAnthropicVertexSdkBaseUrl(baseUrl?: string): string | undefined {
  const trimmed = baseUrl?.trim();
  if (!trimmed) {
    return undefined;
  }

  const url = URL.parse(trimmed);
  if (!url) {
    return trimmed;
  }
  const normalizedPath = url.pathname.replace(/\/+$/, "");
  if (!normalizedPath.endsWith("/v1")) {
    url.pathname = `${normalizedPath}/v1`;
    return url.toString().replace(/\/$/, "");
  }
  return trimmed;
}

export function createAnthropicVertexStreamFnForModel(
  model: { baseUrl?: string },
  env?: NodeJS.ProcessEnv,
  deps?: AnthropicVertexStreamDeps,
): StreamFn {
  return createAnthropicVertexStreamFn(
    resolveAnthropicVertexProjectId(env),
    resolveAnthropicVertexClientRegion({
      baseUrl: model.baseUrl,
      env,
    }),
    resolveAnthropicVertexSdkBaseUrl(model.baseUrl),
    deps,
    env,
  );
}
