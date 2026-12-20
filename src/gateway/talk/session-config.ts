import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { resolveRealtimeVoiceAgentContextInstructions } from "../../agents/realtime-bootstrap-context.js";
import type { TalkRealtimeConfig } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.js";
import {
  getRealtimeTranscriptionProvider,
  listRealtimeTranscriptionProviders,
} from "../../realtime-transcription/provider-registry.js";
import type { RealtimeTranscriptionProviderConfig } from "../../realtime-transcription/provider-types.js";
import { REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME } from "../../talk/agent-consult-tool.js";
import { REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME } from "../../talk/agent-run-control-shared.js";
import {
  resolveRealtimeVoiceProviderBrain,
  type InternalRealtimeVoiceProviderCapabilities,
} from "../../talk/provider-internal.js";
import { listRealtimeVoiceProviders } from "../../talk/provider-registry.js";
import {
  getVoiceProviderConfig,
  providerMatchesId,
  resolveSupportedVoiceModelRefs,
  type VoiceModelProvider,
} from "../../tts/voice-models.js";
import { resolveTalkFileTranscriptionConfig } from "./file-transcription.js";

export async function resolveTalkRealtimeProviderInstructions(params: {
  config: OpenClawConfig;
  agentId: string;
  configuredInstructions?: string;
  maxInstructionsUtf8Bytes?: number;
  sessionKey: string;
  warn: (message: string) => void;
}): Promise<string> {
  const operator = params.configuredInstructions;
  const limit = params.maxInstructionsUtf8Bytes;
  const operatorBytes = operator?.trim() ? Buffer.byteLength(operator) : 0;
  if (limit !== undefined && operatorBytes > limit) {
    throw new Error(`The configured Talk instructions exceed the provider's ${limit}-byte limit`);
  }
  const context = await resolveRealtimeVoiceAgentContextInstructions({
    ...params,
    maxUtf8Bytes: limit === undefined ? undefined : limit - operatorBytes - (operatorBytes ? 2 : 0),
  });
  return [operator, context].filter((entry) => entry?.trim()).join("\n\n");
}

function getVoiceCallStreamingConfig(config: OpenClawConfig): {
  provider?: string;
  providers?: Record<string, Record<string, unknown>>;
} {
  const plugins = asOptionalRecord(config.plugins);
  const entries = asOptionalRecord(plugins?.entries);
  const voiceCall = asOptionalRecord(entries?.["voice-call"]);
  const pluginConfig = asOptionalRecord(voiceCall?.config);
  const section = asOptionalRecord(pluginConfig?.streaming);
  const providersRaw = asOptionalRecord(section?.providers);
  const providers: Record<string, Record<string, unknown>> = {};
  if (providersRaw) {
    for (const [providerId, providerConfig] of Object.entries(providersRaw)) {
      const record = asOptionalRecord(providerConfig);
      if (record) {
        providers[providerId] = record;
      }
    }
  }
  return {
    provider: normalizeOptionalString(section?.provider),
    providers: Object.keys(providers).length > 0 ? providers : undefined,
  };
}

export function listTalkTranscriptionProviders(
  config: OpenClawConfig,
  configuredProviderIds: Iterable<string | undefined>,
) {
  const providers = listRealtimeTranscriptionProviders(config);
  for (const providerId of configuredProviderIds) {
    const configuredProvider = getRealtimeTranscriptionProvider(providerId, config);
    if (
      configuredProvider &&
      !providers.some(
        (provider) =>
          normalizeOptionalLowercaseString(provider.id) ===
          normalizeOptionalLowercaseString(configuredProvider.id),
      )
    ) {
      providers.push(configuredProvider);
    }
  }
  return providers;
}

type RealtimeProviderWithConfig<TConfig extends Record<string, unknown>> = VoiceModelProvider & {
  resolveConfig?: (ctx: { cfg: OpenClawConfig; rawConfig: TConfig }) => TConfig;
  isConfigured?: (ctx: { cfg: OpenClawConfig; providerConfig: TConfig }) => boolean;
  isConfiguredAsync?: (ctx: { cfg: OpenClawConfig; providerConfig: TConfig }) => Promise<boolean>;
  resolveConfigAsync?: (ctx: { cfg: OpenClawConfig; rawConfig: TConfig }) => Promise<TConfig>;
};

function voiceProviderConfigContext<T extends Record<string, unknown>>(
  cfg: OpenClawConfig,
  rawConfig: T,
  requestedModel?: string,
  defaultModel?: string,
) {
  // Existing resolvers expect the selected model on rawConfig. Providers with
  // nested settings also need to distinguish a request from a voice default.
  const model = requestedModel ?? (rawConfig.model === undefined ? defaultModel : undefined);
  return {
    cfg,
    rawConfig: model ? { ...rawConfig, model } : rawConfig,
    ...(requestedModel ? { requestedModel } : {}),
  };
}

async function resolveConfiguredVoiceModelDefaultRef<
  TConfig extends Record<string, unknown>,
>(params: {
  config: OpenClawConfig;
  provider: string | undefined;
  providerConfigs: Record<string, TConfig>;
  providers: readonly RealtimeProviderWithConfig<TConfig>[];
  requestedModel?: string;
}): Promise<{ provider: string; model: string } | undefined> {
  const configuredProvider = normalizeOptionalString(params.provider);
  const refs = resolveSupportedVoiceModelRefs({
    config: params.config.agents?.defaults?.voiceModel,
    providers: params.providers,
    providerId: configuredProvider,
  });
  for (const ref of refs) {
    const provider = params.providers.find((entry) => providerMatchesId(entry, ref.provider));
    if (!provider) {
      continue;
    }
    if (!configuredProvider) {
      const rawConfig = getVoiceProviderConfig({
        providerConfigs: params.providerConfigs,
        provider,
      });
      const context = voiceProviderConfigContext(
        params.config,
        rawConfig,
        params.requestedModel,
        ref.model,
      );
      const providerConfig =
        (provider.resolveConfigAsync
          ? await provider.resolveConfigAsync(context)
          : provider.resolveConfig?.(context)) ?? context.rawConfig;
      if (
        !(await configuredOrFalseAsync(() =>
          provider.isConfiguredAsync
            ? provider.isConfiguredAsync({ cfg: params.config, providerConfig })
            : (provider.isConfigured?.({ cfg: params.config, providerConfig }) ?? false),
        ))
      ) {
        continue;
      }
    }
    return { provider: provider.id, model: ref.model };
  }
  return undefined;
}

export async function buildTalkRealtimeConfig(
  config: OpenClawConfig,
  requestedProvider?: string,
  requestedModel?: string,
) {
  const talkRealtime = config.talk?.realtime;
  const talkRealtimeProviderConfigs = talkRealtime?.providers;
  const explicitProvider =
    normalizeOptionalString(requestedProvider) ?? normalizeOptionalString(talkRealtime?.provider);
  const configuredProviderIds = Object.keys(talkRealtimeProviderConfigs ?? {});
  const singleConfiguredProvider = normalizeOptionalString(
    configuredProviderIds.length === 1 ? configuredProviderIds[0] : undefined,
  );
  const selectedProvider = explicitProvider ?? singleConfiguredProvider;
  const providerConfigs = talkRealtimeProviderConfigs ?? {};
  const voiceModelDefault = await resolveConfiguredVoiceModelDefaultRef({
    config,
    provider: selectedProvider,
    providerConfigs,
    providers: listRealtimeVoiceProviders(config),
    requestedModel:
      normalizeOptionalString(requestedModel) ?? normalizeOptionalString(talkRealtime?.model),
  });
  const provider = selectedProvider ?? voiceModelDefault?.provider;
  const model = normalizeOptionalString(talkRealtime?.model) ?? voiceModelDefault?.model;
  return {
    provider,
    providers: providerConfigs,
    model,
    voice:
      normalizeOptionalString(talkRealtime?.speakerVoice) ??
      normalizeOptionalString(talkRealtime?.speakerVoiceId),
    instructions: normalizeOptionalString(talkRealtime?.instructions),
    mode: talkRealtime?.mode,
    transport: talkRealtime?.transport,
    vadThreshold: talkRealtime?.vadThreshold,
    silenceDurationMs: talkRealtime?.silenceDurationMs,
    prefixPaddingMs: talkRealtime?.prefixPaddingMs,
    reasoningEffort: normalizeOptionalString(talkRealtime?.reasoningEffort),
    brain: talkRealtime?.brain,
    consultRouting: talkRealtime?.consultRouting,
  };
}

export async function buildTalkTranscriptionConfig(
  config: OpenClawConfig,
  requestedProvider?: string,
  requestedModel?: string,
  agentId?: string,
  fileTranscription?: ReturnType<typeof resolveTalkFileTranscriptionConfig>,
) {
  const streamingConfig = getVoiceCallStreamingConfig(config);
  const requestProvider = normalizeOptionalString(requestedProvider);
  const talkProvider = normalizeOptionalString(config.talk?.transcription?.provider);
  if (!requestProvider && talkProvider === "media-understanding") {
    return {
      provider: undefined,
      providers: {},
      model: undefined,
      file: await (fileTranscription ?? resolveTalkFileTranscriptionConfig(config, agentId)),
      source: "media-understanding" as const,
    };
  }
  const provider = requestProvider ?? talkProvider ?? streamingConfig.provider;
  const providerConfigs = streamingConfig.providers ?? {};
  const configuredProviderIds = [provider, ...Object.keys(providerConfigs)];
  const voiceModelDefault = await resolveConfiguredVoiceModelDefaultRef({
    config,
    provider,
    providerConfigs,
    providers: listTalkTranscriptionProviders(config, configuredProviderIds),
    requestedModel: normalizeOptionalString(requestedModel),
  });
  let file =
    !provider &&
    !voiceModelDefault &&
    !normalizeOptionalString(requestedModel) &&
    Object.keys(providerConfigs).length === 0
      ? await (fileTranscription ?? resolveTalkFileTranscriptionConfig(config, agentId))
      : undefined;
  if (
    file &&
    !file.ready &&
    (await resolveConfiguredRealtimeTranscriptionProvider({ config, providerConfigs }).then(
      () => true,
      () => false,
    ))
  ) {
    file = undefined;
  }
  return {
    provider: provider ?? voiceModelDefault?.provider,
    providers: providerConfigs,
    model: voiceModelDefault?.model,
    file,
    source: file
      ? ("media-understanding" as const)
      : !provider && voiceModelDefault
        ? ("voice-model" as const)
        : provider
          ? !requestProvider && talkProvider
            ? ("talk" as const)
            : ("streaming" as const)
          : ("streaming-auto" as const),
  };
}

async function configuredOrFalseAsync(
  callback: () => boolean | Promise<boolean>,
): Promise<boolean> {
  try {
    return await callback();
  } catch {
    return false;
  }
}

export async function resolveConfiguredRealtimeTranscriptionProvider(params: {
  config: OpenClawConfig;
  configuredProviderId?: string;
  providerConfigs: Record<string, RealtimeTranscriptionProviderConfig>;
  requestedModel?: string;
  defaultModel?: string;
}) {
  const normalizedConfigured = normalizeOptionalLowercaseString(params.configuredProviderId);
  const providers = normalizedConfigured
    ? [getRealtimeTranscriptionProvider(normalizedConfigured, params.config)].filter(
        (provider) => provider !== undefined,
      )
    : listTalkTranscriptionProviders(params.config, Object.keys(params.providerConfigs));
  const orderedProviders = normalizedConfigured
    ? providers
    : providers.toSorted((a, b) => (a.autoSelectOrder ?? 1000) - (b.autoSelectOrder ?? 1000));
  for (const provider of orderedProviders) {
    const rawConfig = getVoiceProviderConfig({
      providerConfigs: params.providerConfigs,
      provider,
      configuredProviderId: params.configuredProviderId,
    });
    const context = voiceProviderConfigContext(
      params.config,
      rawConfig,
      params.requestedModel,
      params.defaultModel,
    );
    const providerConfig = provider.resolveConfig?.(context) ?? context.rawConfig;
    if (
      await configuredOrFalseAsync(() =>
        provider.isConfiguredAsync
          ? provider.isConfiguredAsync({
              cfg: params.config,
              providerConfig,
              selectedExplicitly: normalizedConfigured !== undefined,
            })
          : (provider.isConfigured?.({ cfg: params.config, providerConfig }) ?? false),
      )
    ) {
      return { provider, providerConfig };
    }
  }
  if (normalizedConfigured) {
    throw new Error(
      `Realtime transcription provider "${params.configuredProviderId}" is not configured`,
    );
  }
  throw new Error("No realtime transcription provider registered");
}

export async function resolveLocalRecordingCaptionModel(config: OpenClawConfig, agentId: string) {
  const selection = await buildTalkTranscriptionConfig(config, undefined, undefined, agentId);
  if (selection.source === "media-understanding") {
    return undefined;
  }
  const { provider } = await resolveConfiguredRealtimeTranscriptionProvider({
    config,
    configuredProviderId: selection.provider,
    providerConfigs: selection.providers,
    defaultModel: selection.model,
  });
  if (provider.local !== true) {
    return undefined;
  }
  const { resolvePluginCapabilityProvider } =
    await import("../../plugins/capability-provider-runtime.js");
  const file = resolvePluginCapabilityProvider({
    key: "mediaUnderstandingProviders",
    providerId: provider.id,
    cfg: config,
  });
  const model = file?.defaultModels?.audio ?? provider.defaultModel;
  if (
    !model ||
    !file?.capabilities?.includes("audio") ||
    !(file.transcribeAudio || file.transcribeAudioWithContext)
  ) {
    return undefined;
  }
  return { provider: file.id, model };
}

const DEFAULT_REALTIME_INSTRUCTIONS = [
  "You are OpenClaw's realtime voice interface. Keep spoken replies concise.",
  `If the user asks for code, repository state, files, current OpenClaw context, tool-backed actions, or deeper reasoning, call ${REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME} and then summarize the result naturally.`,
  `Do not claim you cannot use tools, perform actions, or reach OpenClaw unless ${REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME} returns that failure.`,
  `When ${REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME} is in progress, speak one brief acknowledgement such as "Let me check that for you", then wait for the final OpenClaw result before answering with the actual result.`,
  `If OpenClaw is already working through ${REALTIME_VOICE_AGENT_CONSULT_TOOL_NAME} and the user asks in any language for progress, cancellation, a redirect/change, or a follow-up, call ${REALTIME_VOICE_AGENT_CONTROL_TOOL_NAME} with the semantic mode.`,
  "For greetings and casual chatter while OpenClaw is working, answer naturally and do not redirect the active work.",
].join(" ");

export function buildRealtimeInstructions(configuredInstructions?: string): string {
  const extra = normalizeOptionalString(configuredInstructions);
  if (!extra) {
    return DEFAULT_REALTIME_INSTRUCTIONS;
  }
  return `${DEFAULT_REALTIME_INSTRUCTIONS}\n\nAdditional realtime instructions:\n${extra}`;
}

type RealtimeVoiceLaunchOptions = {
  model?: string;
  voice?: string;
  vadThreshold?: number;
  silenceDurationMs?: number;
  prefixPaddingMs?: number;
  reasoningEffort?: string;
};

type RealtimeVoiceLaunchOptionInput = Partial<Record<keyof RealtimeVoiceLaunchOptions, unknown>>;

export function buildRealtimeVoiceLaunchOptions(params: {
  requested: RealtimeVoiceLaunchOptionInput;
  defaults: RealtimeVoiceLaunchOptions;
}): RealtimeVoiceLaunchOptions {
  return {
    ...pickRealtimeVoiceLaunchOptions(params.defaults),
    ...pickRealtimeVoiceLaunchOptions(params.requested),
  };
}

function pickRealtimeVoiceLaunchOptions(
  params: RealtimeVoiceLaunchOptionInput,
): RealtimeVoiceLaunchOptions {
  const options: RealtimeVoiceLaunchOptions = {};
  for (const key of ["model", "voice", "reasoningEffort"] as const) {
    const value = normalizeOptionalString(params[key]);
    if (value) {
      options[key] = value;
    }
  }
  for (const key of ["vadThreshold", "silenceDurationMs", "prefixPaddingMs"] as const) {
    const value = params[key];
    if (typeof value === "number" && Number.isFinite(value)) {
      options[key] = value;
    }
  }
  return options;
}

export function resolveTalkRealtimeControl(
  capabilities: InternalRealtimeVoiceProviderCapabilities | undefined,
  surface: "browser-session" | "gateway-relay",
) {
  const brain = resolveRealtimeVoiceProviderBrain(capabilities, surface);
  const controlSource =
    brain === "none"
      ? "none"
      : capabilities?.handlesAgentConsult === true
        ? "delegation"
        : "transcript";
  return { brain, controlSource } as const;
}

export function resolveTalkClientLaunchError({
  mode,
  brain,
  transport,
  wantsGatewayControl,
  wantsCameraFrames,
}: {
  mode: string;
  brain: string;
  transport: TalkRealtimeConfig["transport"];
  wantsGatewayControl: boolean;
  wantsCameraFrames: boolean;
}):
  | { code: typeof ErrorCodes.INVALID_REQUEST | typeof ErrorCodes.UNAVAILABLE; message: string }
  | undefined {
  if (mode !== "realtime") {
    return {
      code: ErrorCodes.INVALID_REQUEST,
      message: `talk.client.create only supports mode="realtime"; use talk.catalog for ${mode} provider discovery`,
    };
  }
  if (brain !== "agent-consult" && brain !== "none") {
    return {
      code: ErrorCodes.INVALID_REQUEST,
      message: 'talk.client.create requires brain="agent-consult" or "none"',
    };
  }
  if (wantsGatewayControl && wantsCameraFrames) {
    return {
      code: ErrorCodes.INVALID_REQUEST,
      message: "gateway-control-v1 supports audio-only WebRTC sessions",
    };
  }
  if (transport === "managed-room") {
    return {
      code: ErrorCodes.UNAVAILABLE,
      message: "managed-room realtime Talk sessions are not available in the browser UI yet",
    };
  }
  if (transport === "gateway-relay") {
    return {
      code: ErrorCodes.INVALID_REQUEST,
      message: wantsCameraFrames
        ? "gateway-relay does not support browser video frames"
        : `talk.client.create is client-owned; use talk.session.create for gateway-relay`,
    };
  }
  return undefined;
}

export function assertTalkClientSessionEntryDeadline(deadlineAt: number | undefined): void {
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new Error("Realtime browser session expired during startup; try again");
  }
}
