import type { PluginLogger } from "openclaw/plugin-sdk/plugin-entry";
import type {
  RealtimeVoiceBrowserSession,
  RealtimeVoiceProviderPlugin,
  RealtimeVoiceProviderCapabilities,
  RealtimeVoiceProviderResolveConfigContext,
  RealtimeVoiceProviderConfiguredContext,
} from "openclaw/plugin-sdk/realtime-voice";
import {
  type InternalRealtimeVoiceBrowserSessionCreateRequest,
  type InternalRealtimeVoiceProviderApi,
  REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
} from "openclaw/plugin-sdk/realtime-voice-provider";
import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import { projectRealtimeVoicePublicProjection } from "./provider-policy-api.js";
import { createAgentCallsRelay } from "./realtime-agent-calls-relay.js";
import { resolveOpenAIChatGptSubscriptionAuth } from "./realtime-auth.js";
import type { OpenAIRealtimeHost } from "./realtime-host.js";
import {
  createOpenAIRealtimeClientSecret,
  resolveOpenAIRealtimeRequestHeaders,
} from "./realtime-provider-shared.js";
import { OpenAIQuicksilverVoiceBridge } from "./realtime-quicksilver-bridge.js";
import { OpenAIQuicksilverGatewayBridge } from "./realtime-quicksilver-gateway-bridge.js";
import { buildOpenAIQuicksilverInstructions } from "./realtime-quicksilver-instructions.js";
import type { OpenAIQuicksilverBrowserSessionBroker } from "./realtime-quicksilver-session.js";
import {
  OPENAI_QUICKSILVER_CAPABILITIES,
  isOpenAIGptLiveModel,
  isOpenAIGptLiveSubscriptionModel,
  requiresOpenAIGptLiveSubscriptionAuth,
  resolveOpenAIQuicksilverVoiceCapabilities,
} from "./realtime-quicksilver.js";
import { OpenAIRealtimeBridge } from "./realtime-voice-bridge.js";
import {
  OPENAI_REALTIME_CAPABILITIES,
  OPENAI_REALTIME_CONFIGURED_API_KEY_REJECTED,
  OPENAI_REALTIME_DEFAULT_MODEL,
  OPENAI_REALTIME_INPUT_TRANSCRIPTION_MODEL,
  OPENAI_REALTIME_MODELS,
  OPENAI_REALTIME_PLATFORM_AUTH_REQUIRED,
  OPENAI_REALTIME_VOICES,
  buildOpenAIRealtimeGaSessionPolicy,
  hasOpenAIChatGptSubscriptionAuthInput,
  hasOpenAIChatGptSubscriptionAuthInputAsync,
  hasOpenAIRealtimeApiKeyInput,
  hasOpenAIRealtimePlatformAuthInput,
  hasOpenAIRealtimePlatformAuthInputAsync,
  normalizeOpenAIRealtimeTools,
  normalizeOpenAIRealtimeVoice,
  normalizeProviderConfig,
  requireOpenAIRealtimePlatformAuth,
  resolveOpenAIRealtimePlatformAuth,
  resolveOpenAIQuicksilverBridgeAuth,
  type OpenAIRealtimeVoiceProviderConfig,
} from "./realtime-voice-session-policy.js";

const INTERNAL_REALTIME_VOICE_PROVIDER = Symbol.for("openclaw.internal.realtime-voice-provider.v1");
const AGENT_CALLS_CAPABILITIES = {
  voices: [],
  maxInstructionsUtf8Bytes: 8192,
  inputAudioFormats: [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ],
  outputAudioFormats: [REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ],
  transports: ["gateway-relay", "webrtc"],
  supportsBrowserSession: true,
  handlesAgentConsult: true,
  supportsGatewayControl: true,
  supportsVideoFrames: false,
  supportsToolCalls: false,
  supportsBargeIn: false,
  handlesInputAudioBargeIn: true,
} satisfies RealtimeVoiceProviderCapabilities & {
  voices: readonly string[];
  maxInstructionsUtf8Bytes: number;
  handlesAgentConsult: true;
  supportsGatewayControl: true;
};

function agentVoiceCatalog(
  config: OpenAIRealtimeVoiceProviderConfig,
  model = config.model,
): readonly string[] {
  return model && config.agentCallsVoices && Object.hasOwn(config.agentCallsVoices, model)
    ? (config.agentCallsVoices[model] ?? [])
    : [];
}

function resolveAgentCallVoice(
  config: OpenAIRealtimeVoiceProviderConfig,
  model = config.model,
  selected = config.voice,
) {
  if (selected === undefined) {
    return undefined;
  }
  const voice = agentVoiceCatalog(config, model).find(
    (candidate) => candidate.toLowerCase() === selected.toLowerCase(),
  );
  if (!voice) {
    throw new Error("Selected voice is not in this router model's voice catalog");
  }
  return voice;
}

const CUSTOM_ENDPOINT_CAPABILITIES: RealtimeVoiceProviderCapabilities = {
  ...OPENAI_REALTIME_CAPABILITIES,
  transports: ["gateway-relay"],
  supportsBrowserSession: false,
};

function prepareOpenAIRealtimeVoiceConfig({
  rawConfig,
  surface,
  autoRespondToAudio,
  requiredCapabilities,
}: RealtimeVoiceProviderResolveConfigContext): OpenAIRealtimeVoiceProviderConfig {
  const config = normalizeProviderConfig(rawConfig);
  // Live delegates natively; GA still owns manually triggered replies and video.
  if (
    !config.model &&
    (surface === "browser-session" || surface === "gateway-relay") &&
    (config.baseUrl ||
      config.azureEndpoint ||
      config.azureDeployment ||
      autoRespondToAudio === false ||
      requiredCapabilities?.supportsVideoFrames === true)
  ) {
    return { ...config, model: OPENAI_REALTIME_DEFAULT_MODEL };
  }
  return config;
}

// Retained for public synchronous SDK calls through 2026-12-31.
function resolveOpenAIRealtimeVoiceConfig(
  params: RealtimeVoiceProviderResolveConfigContext,
  context: OpenAIRealtimeHost,
): OpenAIRealtimeVoiceProviderConfig {
  const { cfg, agentId, surface } = params;
  const config = prepareOpenAIRealtimeVoiceConfig(params);
  if (config.model || (surface !== "browser-session" && surface !== "gateway-relay")) {
    return config;
  }
  const platformConfigured = hasOpenAIRealtimePlatformAuthInput(
    { configuredApiKey: config.apiKey, cfg, agentId },
    context,
  );
  const model =
    !platformConfigured && hasOpenAIChatGptSubscriptionAuthInput({ cfg, agentId }, context)
      ? "gpt-live-1-codex"
      : "gpt-live-1";
  return { ...config, model };
}

async function resolveOpenAIRealtimeVoiceConfigAsync(
  params: RealtimeVoiceProviderResolveConfigContext,
  context: OpenAIRealtimeHost,
): Promise<OpenAIRealtimeVoiceProviderConfig> {
  const { cfg, agentId, surface } = params;
  const config = prepareOpenAIRealtimeVoiceConfig(params);
  if (config.model || (surface !== "browser-session" && surface !== "gateway-relay")) {
    return config;
  }
  const platformConfigured = await hasOpenAIRealtimePlatformAuthInputAsync(
    { configuredApiKey: config.apiKey, cfg, agentId },
    context,
  );
  const model =
    !platformConfigured &&
    (await hasOpenAIChatGptSubscriptionAuthInputAsync({ cfg, agentId }, context))
      ? "gpt-live-1-codex"
      : "gpt-live-1";
  return { ...config, model };
}

export function buildOpenAIRealtimeVoiceProvider(
  context: OpenAIRealtimeHost,
  options?: {
    quicksilverBrowserSessionBroker?: OpenAIQuicksilverBrowserSessionBroker;
    logger?: Pick<PluginLogger, "debug" | "warn">;
  },
): RealtimeVoiceProviderPlugin {
  const prepareBrowserSessionAuth = (params: RealtimeVoiceProviderConfiguredContext) => {
    const { cfg, providerConfig, agentId } = params;
    const config = normalizeProviderConfig(providerConfig);
    if (config.agentCallsUrl || config.baseUrl || config.azureEndpoint || config.azureDeployment) {
      return false;
    }
    const model = config.model ?? OPENAI_REALTIME_DEFAULT_MODEL;
    const isGptLive = isOpenAIGptLiveModel(model);
    const hasBroker = options?.quicksilverBrowserSessionBroker !== undefined;
    if (isGptLive && !hasBroker) {
      return false;
    }
    return {
      authParams: { configuredApiKey: config.apiKey, cfg, agentId },
      model,
      allowsPlatform: !requiresOpenAIGptLiveSubscriptionAuth(model),
      allowsSubscription: hasBroker && (!isGptLive || isOpenAIGptLiveSubscriptionModel(model)),
    };
  };
  const provider: RealtimeVoiceProviderPlugin = {
    id: "openai",
    label: "OpenAI Realtime Voice",
    defaultModel: OPENAI_REALTIME_DEFAULT_MODEL,
    // Direct tool bridges retain GA; Talk resolves its account-specific default below.
    models: OPENAI_REALTIME_MODELS,
    voices: OPENAI_REALTIME_VOICES,
    autoSelectOrder: 10,
    capabilities: OPENAI_REALTIME_CAPABILITIES,
    // Retained for public synchronous SDK calls through 2026-12-31.
    resolveConfig: (params) => resolveOpenAIRealtimeVoiceConfig(params, context),
    resolveConfigAsync: (params) => resolveOpenAIRealtimeVoiceConfigAsync(params, context),
    isConfigured: ({ cfg, providerConfig, agentId }) => {
      const config = normalizeProviderConfig(providerConfig);
      if (config.agentCallsUrl) {
        return false;
      }
      if (requiresOpenAIGptLiveSubscriptionAuth(config.model)) {
        return false;
      }
      if (config.azureEndpoint || config.azureDeployment) {
        return hasOpenAIRealtimeApiKeyInput(config.apiKey);
      }
      return hasOpenAIRealtimePlatformAuthInput(
        {
          configuredApiKey: config.apiKey,
          cfg,
          agentId,
        },
        context,
      );
    },
    isConfiguredAsync: async ({ cfg, providerConfig, agentId }) => {
      const config = normalizeProviderConfig(providerConfig);
      if (config.agentCallsUrl) {
        return false;
      }
      if (requiresOpenAIGptLiveSubscriptionAuth(config.model)) {
        return false;
      }
      if (config.azureEndpoint || config.azureDeployment) {
        return hasOpenAIRealtimeApiKeyInput(config.apiKey);
      }
      return hasOpenAIRealtimePlatformAuthInputAsync(
        {
          configuredApiKey: config.apiKey,
          cfg,
          agentId,
        },
        context,
      );
    },
    createBridge: (req) => {
      const config = normalizeProviderConfig(req.providerConfig);
      const model = config.model;
      if (config.agentCallsUrl) {
        const apiKey = config.apiKey;
        if (!apiKey || !model || !req.runAgentConsult) {
          throw new Error(
            "Realtime agent calls require a dedicated apiKey, model and Gateway agent",
          );
        }
        return createAgentCallsRelay(req, {
          endpoint: config.agentCallsUrl,
          model,
          voice: resolveAgentCallVoice(config, model),
          resolveApiKey: async () => apiKey,
        });
      }
      if (model && isOpenAIGptLiveModel(model)) {
        if (config.baseUrl) {
          throw new Error(
            "OpenAI realtime baseUrl does not support GPT-Live; select a Realtime-compatible model",
          );
        }
        if (config.azureEndpoint || config.azureDeployment) {
          throw new Error(
            "GPT-Live backend WebSocket sessions do not support Azure endpoints or deployments",
          );
        }
        const bridgeConfig = {
          ...req,
          model,
          voice: config.voice,
          instructions: buildOpenAIQuicksilverInstructions(model, req.instructions),
        };
        const authParams = {
          configuredApiKey: config.apiKey,
          cfg: req.cfg,
          agentId: req.agentId,
        };
        if (req.runAgentConsult) {
          return new OpenAIQuicksilverGatewayBridge(
            {
              ...bridgeConfig,
              logger: options?.logger ?? { debug: () => undefined, warn: () => undefined },
              resolveAuth: () =>
                resolveOpenAIQuicksilverBridgeAuth({ ...authParams, model }, context),
            },
            context,
          );
        }
        if (requiresOpenAIGptLiveSubscriptionAuth(model)) {
          throw new Error(
            "gpt-live-1.1-codex requires the ChatGPT voice route in Talk or a Gateway relay",
          );
        }
        return new OpenAIQuicksilverVoiceBridge(
          {
            ...bridgeConfig,
            logger: options?.logger ?? { warn: () => undefined },
            resolveAuth: async () => ({
              type: "api-key",
              token: await requireOpenAIRealtimePlatformAuth(authParams, context),
            }),
          },
          context,
        );
      }
      return new OpenAIRealtimeBridge(
        {
          ...req,
          ...config,
          voice: normalizeOpenAIRealtimeVoice(config.voice),
          interruptResponseOnInputAudio:
            req.interruptResponseOnInputAudio ?? config.interruptResponseOnInputAudio,
          logger: options?.logger ?? { warn: () => undefined },
        },
        context,
      );
    },
    createBrowserSession: async (request): Promise<RealtimeVoiceBrowserSession> => {
      // SAFETY: Talk client creation supplies the private agent/workspace context before this call.
      const req = request as InternalRealtimeVoiceBrowserSessionCreateRequest;
      const quicksilverBroker = options?.quicksilverBrowserSessionBroker;
      const logger = options?.logger ?? { warn: () => undefined };
      const { resolveAgentDir } = context;
      const config = normalizeProviderConfig(req.providerConfig);
      const authParams = {
        configuredApiKey: config.apiKey,
        cfg: req.cfg,
        agentId: req.agentId,
      };
      if (config.agentCallsUrl) {
        if (
          !req.gatewayControl?.bindControl ||
          !req.clientControl ||
          !quicksilverBroker ||
          !config.apiKey ||
          !req.runAgentConsult
        ) {
          throw new Error(
            "Realtime agent calls require Gateway-controlled audio, a dedicated apiKey and an agent",
          );
        }
        return quicksilverBroker.createBrowserSession(
          {
            ...req,
            model: req.model ?? config.model,
            agentCallsUrl: config.agentCallsUrl,
            voice: resolveAgentCallVoice(config, req.model, req.voice),
          },
          { type: "api-key", token: config.apiKey },
        );
      }
      if (config.baseUrl) {
        throw new Error(
          "OpenAI realtime baseUrl requires gateway-relay; browser WebRTC is not supported",
        );
      }
      if (config.azureEndpoint || config.azureDeployment) {
        throw new Error("OpenAI Realtime browser sessions do not support Azure endpoints yet");
      }

      const model = req.model ?? config.model ?? OPENAI_REALTIME_DEFAULT_MODEL;
      if (isOpenAIGptLiveModel(model)) {
        if (!quicksilverBroker) {
          throw new Error("OpenAI GPT-Live browser session broker is unavailable");
        }
        const quicksilverRequest = {
          ...req,
          model,
          instructions: buildOpenAIQuicksilverInstructions(model, req.instructions),
          voice: req.voice ?? config.voice,
        };
        const auth = await resolveOpenAIQuicksilverBridgeAuth({ ...authParams, model }, context);
        return await quicksilverBroker.createBrowserSession(quicksilverRequest, auth);
      }
      const voice =
        normalizeOpenAIRealtimeVoice(req.voice) ??
        normalizeOpenAIRealtimeVoice(config.voice) ??
        "alloy";
      if (req.clientControl) {
        if (!quicksilverBroker) {
          throw new Error("OpenAI realtime browser session broker is unavailable");
        }
        const auth = await requireOpenAIRealtimePlatformAuth(authParams, context);
        const sessionConfig = buildOpenAIRealtimeGaSessionPolicy({
          audioFormat: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
          instructions: req.instructions,
          interruptResponseOnInputAudio: config.interruptResponseOnInputAudio,
          inputTranscriptionModel: config.inputTranscriptionModel,
          model,
          noiseReduction: { type: "near_field" },
          prefixPaddingMs: req.prefixPaddingMs ?? config.prefixPaddingMs,
          reasoningEffort: normalizeOptionalString(req.reasoningEffort) ?? config.reasoningEffort,
          silenceDurationMs: req.silenceDurationMs ?? config.silenceDurationMs,
          tools: normalizeOpenAIRealtimeTools(req.tools, context.warn),
          vadThreshold: req.vadThreshold ?? config.vadThreshold,
          voice,
        });
        const gatewayControl = req.gatewayControl;
        return await quicksilverBroker.createBrowserSession(
          {
            ...req,
            model,
            voice,
            clientControl: { owner: "gateway" },
            gatewayControl,
            gaSession: sessionConfig,
            gaSideband: {
              createBridge: ({ apiKey, callId, onTerminal }) => {
                const bridge = new OpenAIRealtimeBridge(
                  {
                    cfg: req.cfg,
                    agentId: req.agentId,
                    providerConfig: req.providerConfig,
                    apiKey,
                    callId,
                    audioFormat: REALTIME_VOICE_AUDIO_FORMAT_PCM16_24KHZ,
                    gaSessionPolicy: sessionConfig,
                    model,
                    voice,
                    instructions: req.instructions,
                    tools: req.tools,
                    interruptResponseOnInputAudio: config.interruptResponseOnInputAudio,
                    reasoningEffort: req.reasoningEffort ?? config.reasoningEffort,
                    vadThreshold: req.vadThreshold ?? config.vadThreshold,
                    silenceDurationMs: req.silenceDurationMs ?? config.silenceDurationMs,
                    prefixPaddingMs: req.prefixPaddingMs ?? config.prefixPaddingMs,
                    onAudio: () => undefined,
                    onClearAudio: () => undefined,
                    onEvent: gatewayControl.onEvent,
                    onResponseDone: gatewayControl.onResponseDone,
                    onTranscript: gatewayControl.onTranscript,
                    onToolCall: gatewayControl.onToolCall,
                    onReady: gatewayControl.onReady,
                    onError: gatewayControl.onError,
                    onClose: (reason) => {
                      try {
                        gatewayControl.onClose?.(reason);
                      } finally {
                        onTerminal();
                      }
                    },
                    logger,
                  },
                  context,
                );
                gatewayControl.bindControl({
                  submitToolResult: bridge.submitToolResult.bind(bridge),
                  sendUserMessage: bridge.sendUserMessage.bind(bridge),
                });
                return bridge;
              },
            },
          },
          { type: "api-key", token: auth },
        );
      }
      const tools = normalizeOpenAIRealtimeTools(req.tools, context.warn);
      const session: Record<string, unknown> & { model: string } = {
        type: "realtime",
        model,
        instructions: req.instructions,
        audio: {
          input: {
            noise_reduction: { type: "near_field" },
            turn_detection: {
              type: "server_vad",
              create_response: true,
              interrupt_response: true,
              threshold: req.vadThreshold ?? config.vadThreshold,
              prefix_padding_ms: req.prefixPaddingMs ?? config.prefixPaddingMs,
              silence_duration_ms: req.silenceDurationMs ?? config.silenceDurationMs,
            },
            transcription: {
              model: config.inputTranscriptionModel ?? OPENAI_REALTIME_INPUT_TRANSCRIPTION_MODEL,
            },
          },
          output: { voice },
        },
      };
      if (tools) {
        session.tools = tools;
        session.tool_choice = "auto";
      }
      const reasoningEffort =
        normalizeOptionalString(req.reasoningEffort) ?? config.reasoningEffort;
      if (reasoningEffort) {
        session.reasoning = { effort: reasoningEffort };
      }
      const auth = await resolveOpenAIRealtimePlatformAuth(authParams, context);
      if (!auth) {
        if (await hasOpenAIRealtimePlatformAuthInputAsync(authParams, context)) {
          throw new Error(OPENAI_REALTIME_PLATFORM_AUTH_REQUIRED);
        }
        const subscriptionAuth = await resolveOpenAIChatGptSubscriptionAuth(
          {
            cfg: req.cfg,
            agentDir: req.cfg ? resolveAgentDir(req.cfg, req.agentId) : undefined,
          },
          context,
        );
        if (!subscriptionAuth) {
          throw new Error(OPENAI_REALTIME_PLATFORM_AUTH_REQUIRED);
        }
        if (!quicksilverBroker) {
          throw new Error("OpenAI realtime browser session broker is unavailable");
        }
        return await quicksilverBroker.createBrowserSession(
          {
            ...req,
            model,
            voice,
            gaSession: session,
          },
          subscriptionAuth,
        );
      }

      const clientSecret = await createOpenAIRealtimeClientSecret(
        {
          authToken: auth,
          auditContext: "openai-realtime-browser-session",
          session,
          authRejectedMessage: OPENAI_REALTIME_CONFIGURED_API_KEY_REJECTED,
        },
        context,
      );
      const headers = resolveOpenAIRealtimeRequestHeaders(
        context,
        "https://api.openai.com/v1/realtime/calls",
      );
      // Strip server-side-only attribution headers: browser direct fetches to
      // api.openai.com fail CORS preflight when these are present (only
      // authorization,content-type are allowed by the endpoint's CORS policy).
      const SERVER_ONLY_HEADERS = new Set(["user-agent", "originator", "version"]);
      const browserHeaders = Object.fromEntries(
        Object.entries(headers).filter(([key]) => !SERVER_ONLY_HEADERS.has(key.toLowerCase())),
      );
      const offerHeaders = Object.keys(browserHeaders).length > 0 ? browserHeaders : undefined;
      return {
        provider: "openai",
        transport: "webrtc",
        clientSecret: clientSecret.value,
        offerUrl: "https://api.openai.com/v1/realtime/calls",
        offerResponseMaxBytes: 256 * 1024,
        ...(offerHeaders ? { offerHeaders } : {}),
        model,
        voice,
        ...(clientSecret.expiresAt !== undefined ? { expiresAt: clientSecret.expiresAt } : {}),
      };
    },
  };
  const isBrowserSessionConfiguredAsync: NonNullable<
    InternalRealtimeVoiceProviderApi["isBrowserSessionConfiguredAsync"]
  > = async ({ cfg, providerConfig, agentId }) => {
    const config = normalizeProviderConfig(providerConfig);
    if (config.agentCallsUrl) {
      return Boolean(config.apiKey && options?.quicksilverBrowserSessionBroker);
    }
    const prepared = prepareBrowserSessionAuth({ cfg, providerConfig, agentId });
    return (
      prepared &&
      ((prepared.allowsPlatform &&
        (await hasOpenAIRealtimePlatformAuthInputAsync(prepared.authParams, context))) ||
        (prepared.allowsSubscription &&
          (await hasOpenAIChatGptSubscriptionAuthInputAsync({ cfg, agentId }, context))))
    );
  };
  const projectGptLiveCapabilities = (model: string, supportsGatewayControl = false) => ({
    ...OPENAI_REALTIME_CAPABILITIES,
    ...OPENAI_QUICKSILVER_CAPABILITIES,
    ...resolveOpenAIQuicksilverVoiceCapabilities(model),
    ...(supportsGatewayControl ? { supportsGatewayControl: true } : {}),
  });
  const internalApi: InternalRealtimeVoiceProviderApi = {
    // Retained for public synchronous SDK calls through 2026-12-31.
    isBrowserSessionConfigured: ({ cfg, providerConfig, agentId }) => {
      const config = normalizeProviderConfig(providerConfig);
      if (config.agentCallsUrl) {
        return Boolean(config.apiKey && options?.quicksilverBrowserSessionBroker);
      }
      const prepared = prepareBrowserSessionAuth({ cfg, providerConfig, agentId });
      return (
        prepared &&
        ((prepared.allowsPlatform &&
          hasOpenAIRealtimePlatformAuthInput(prepared.authParams, context)) ||
          (prepared.allowsSubscription &&
            hasOpenAIChatGptSubscriptionAuthInput({ cfg, agentId }, context)))
      );
    },
    isBrowserSessionConfiguredAsync,
    resolveBrowserSessionAuthRoute: async ({ cfg, providerConfig, agentId }) => {
      const prepared = prepareBrowserSessionAuth({ cfg, providerConfig, agentId });
      if (!prepared) {
        return undefined;
      }
      const routes = isOpenAIGptLiveSubscriptionModel(prepared.model)
        ? (["chatgpt-sign-in", "api-key"] as const)
        : (["api-key", "chatgpt-sign-in"] as const);
      for (const route of routes) {
        if (route === "api-key") {
          if (
            prepared.allowsPlatform &&
            (await hasOpenAIRealtimePlatformAuthInputAsync(prepared.authParams, context))
          ) {
            return route;
          }
        } else if (prepared.allowsSubscription) {
          if (
            await hasOpenAIChatGptSubscriptionAuthInputAsync(
              { cfg, agentId, profileTypes: ["oauth"] },
              context,
            )
          ) {
            return route;
          }
          // A pasted bearer can fall through to API-key auth. A presence probe
          // cannot establish its identity, so omit the route rather than guess.
          if (
            await hasOpenAIChatGptSubscriptionAuthInputAsync(
              { cfg, agentId, profileTypes: ["token"] },
              context,
            )
          ) {
            return undefined;
          }
        }
      }
      return undefined;
    },
    resolveBrowserSessionCapabilities: ({ cfg, providerConfig, agentId, model, clientControl }) => {
      const config = normalizeProviderConfig(providerConfig);
      if (config.agentCallsUrl) {
        return { ...AGENT_CALLS_CAPABILITIES, voices: agentVoiceCatalog(config, model) };
      }
      if (config.baseUrl) {
        return CUSTOM_ENDPOINT_CAPABILITIES;
      }
      const effectiveModel = model ?? config.model ?? "";
      if (isOpenAIGptLiveModel(effectiveModel)) {
        // Native delegation callbacks alone do not grant Gateway control of client media.
        const supportsGatewayControl =
          clientControl?.owner === "gateway" &&
          internalApi.isBrowserSessionConfigured({
            cfg,
            providerConfig: { ...providerConfig, model: effectiveModel },
            agentId,
          });
        return projectGptLiveCapabilities(effectiveModel, supportsGatewayControl);
      }
      return {
        ...OPENAI_REALTIME_CAPABILITIES,
        ...(options?.quicksilverBrowserSessionBroker !== undefined &&
        hasOpenAIRealtimePlatformAuthInput(
          { configuredApiKey: config.apiKey, cfg, agentId },
          context,
        )
          ? { supportsGatewayControl: true }
          : {}),
      };
    },
    resolveBrowserSessionCapabilitiesAsync: async ({
      cfg,
      providerConfig,
      agentId,
      model,
      clientControl,
    }) => {
      const config = normalizeProviderConfig(providerConfig);
      if (config.agentCallsUrl) {
        return { ...AGENT_CALLS_CAPABILITIES, voices: agentVoiceCatalog(config, model) };
      }
      if (config.baseUrl) {
        return CUSTOM_ENDPOINT_CAPABILITIES;
      }
      const effectiveModel = model ?? config.model ?? "";
      if (isOpenAIGptLiveModel(effectiveModel)) {
        // Native delegation callbacks alone do not grant Gateway control of client media.
        const supportsGatewayControl =
          clientControl?.owner === "gateway" &&
          (await isBrowserSessionConfiguredAsync({
            cfg,
            providerConfig: { ...providerConfig, model: effectiveModel },
            agentId,
          }));
        return projectGptLiveCapabilities(effectiveModel, supportsGatewayControl);
      }
      return {
        ...OPENAI_REALTIME_CAPABILITIES,
        ...(options?.quicksilverBrowserSessionBroker !== undefined &&
        (await hasOpenAIRealtimePlatformAuthInputAsync(
          { configuredApiKey: config.apiKey, cfg, agentId },
          context,
        ))
          ? { supportsGatewayControl: true }
          : {}),
      };
    },
    isGatewayRelayConfigured: ({ cfg, providerConfig, agentId }) => {
      const config = normalizeProviderConfig(providerConfig);
      if (config.agentCallsUrl) {
        return Boolean(config.apiKey);
      }
      if (!isOpenAIGptLiveModel(config.model)) {
        return undefined;
      }
      if (config.baseUrl || config.azureEndpoint || config.azureDeployment) {
        return false;
      }
      return (
        (!requiresOpenAIGptLiveSubscriptionAuth(config.model) &&
          hasOpenAIRealtimePlatformAuthInput(
            { configuredApiKey: config.apiKey, cfg, agentId },
            context,
          )) ||
        (isOpenAIGptLiveSubscriptionModel(config.model) &&
          hasOpenAIChatGptSubscriptionAuthInput({ cfg, agentId }, context))
      );
    },
    isGatewayRelayConfiguredAsync: async ({ cfg, providerConfig, agentId }) => {
      const config = normalizeProviderConfig(providerConfig);
      if (config.agentCallsUrl) {
        return Boolean(config.apiKey);
      }
      if (!isOpenAIGptLiveModel(config.model)) {
        return undefined;
      }
      if (config.baseUrl || config.azureEndpoint || config.azureDeployment) {
        return false;
      }
      return (
        (!requiresOpenAIGptLiveSubscriptionAuth(config.model) &&
          (await hasOpenAIRealtimePlatformAuthInputAsync(
            { configuredApiKey: config.apiKey, cfg, agentId },
            context,
          ))) ||
        (isOpenAIGptLiveSubscriptionModel(config.model) &&
          (await hasOpenAIChatGptSubscriptionAuthInputAsync({ cfg, agentId }, context)))
      );
    },
    resolveGatewayRelayCapabilities: ({ providerConfig, model }) => {
      const config = normalizeProviderConfig(providerConfig);
      if (config.agentCallsUrl) {
        return { ...AGENT_CALLS_CAPABILITIES, voices: agentVoiceCatalog(config, model) };
      }
      if (config.baseUrl) {
        return CUSTOM_ENDPOINT_CAPABILITIES;
      }
      if (isOpenAIGptLiveModel(model ?? config.model)) {
        return projectGptLiveCapabilities(model ?? config.model ?? "");
      }
      return OPENAI_REALTIME_CAPABILITIES;
    },
    projectPublicProjection: projectRealtimeVoicePublicProjection,
    validateGatewayRelayLaunch: ({ providerConfig, model, autoRespondToAudio }) => {
      const config = normalizeProviderConfig(providerConfig);
      if (config.agentCallsUrl && autoRespondToAudio === false) {
        return "Realtime agent calls delegate to the Gateway agent natively";
      }
      if (config.baseUrl && isOpenAIGptLiveModel(model ?? config.model)) {
        return "OpenAI realtime baseUrl does not support GPT-Live; select a Realtime-compatible model";
      }
      if (autoRespondToAudio === false && isOpenAIGptLiveModel(model ?? config.model)) {
        return "GPT-Live gateway-relay sessions cannot use forced agent consult routing; GPT-Live delegates to the agent natively";
      }
      return undefined;
    },
    cancelBrowserSession: (_request, session) =>
      options?.quicksilverBrowserSessionBroker?.cancelBrowserSession(session),
  };
  Object.defineProperty(provider, INTERNAL_REALTIME_VOICE_PROVIDER, {
    configurable: true,
    value: internalApi,
  });
  return provider;
}
