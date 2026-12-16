import { tryResolveAmbientOwnerAgentId } from "../../../agents/agent-scope-config.js";
import type { OpenClawConfig } from "../../../config/types.js";
import { canonicalizeRealtimeTranscriptionProviderId } from "../../../realtime-transcription/provider-registry.js";
import { getVoiceProviderConfig } from "../../../tts/voice-models.js";
import { resolveTalkFileTranscriptionConfig } from "../file-transcription.js";
import {
  buildTalkTranscriptionConfig,
  listTalkTranscriptionProviders,
  resolveConfiguredRealtimeTranscriptionProvider,
} from "../session-config.js";

export async function settleTalkCatalogTasks<const T extends readonly Promise<unknown>[]>(
  tasks: T,
): Promise<{ -readonly [P in keyof T]: Awaited<T[P]> }> {
  try {
    return await Promise.all(tasks);
  } finally {
    await Promise.allSettled(tasks);
  }
}

export async function resolveCatalogProviderSelection<T extends { provider: { id: string } }>(
  configuredProvider: string | undefined,
  resolveAutomaticProvider: () => Promise<T>,
) {
  try {
    const resolvedProvider = await resolveAutomaticProvider();
    return {
      activeProvider: resolvedProvider.provider.id,
      ready: true,
      resolved: resolvedProvider,
    };
  } catch {
    return {
      ...(configuredProvider ? { activeProvider: configuredProvider } : {}),
      ready: false,
      resolved: undefined,
    };
  }
}

export async function buildTalkTranscriptionCatalog(
  config: OpenClawConfig,
  agentId: string,
  onReadinessError: (error: unknown) => false,
) {
  const fileTranscription = resolveTalkFileTranscriptionConfig(config, agentId);
  const [transcriptionConfig, mediaConfig] = await settleTalkCatalogTasks([
    buildTalkTranscriptionConfig(config, undefined, undefined, agentId, fileTranscription),
    fileTranscription,
  ]);
  const useMedia = transcriptionConfig.source === "media-understanding";
  const transcriptionSelection = useMedia
    ? {
        ready: transcriptionConfig.file?.ready ?? false,
        activeProvider: transcriptionConfig.file?.provider,
      }
    : await resolveCatalogProviderSelection(
        canonicalizeRealtimeTranscriptionProviderId(transcriptionConfig.provider, config),
        () =>
          resolveConfiguredRealtimeTranscriptionProvider({
            config,
            configuredProviderId: transcriptionConfig.provider,
            providerConfigs: transcriptionConfig.providers,
            defaultModel: transcriptionConfig.model,
          }),
      );
  const activeTranscriptionProvider = transcriptionSelection.activeProvider;
  const streamingConfig =
    useMedia && config.talk?.transcription?.provider
      ? await buildTalkTranscriptionConfig(
          { ...config, talk: { ...config.talk, transcription: undefined } },
          undefined,
          undefined,
          agentId,
          fileTranscription,
        )
      : transcriptionConfig;
  const streamingProviderId = canonicalizeRealtimeTranscriptionProviderId(
    streamingConfig.provider,
    config,
  );
  const registered = listTalkTranscriptionProviders(config, [
    streamingConfig.provider,
    ...Object.keys(streamingConfig.providers),
  ]);
  const streamingProviders = await settleTalkCatalogTasks(
    registered.map(async (provider) => {
      const rawConfig = getVoiceProviderConfig({
        providerConfigs: streamingConfig.providers,
        provider,
        configuredProviderId:
          provider.id === streamingProviderId ? streamingConfig.provider : undefined,
      });
      let configured =
        !useMedia && transcriptionSelection.ready && provider.id === activeTranscriptionProvider;
      const rawConfigWithModel =
        streamingConfig.model && rawConfig.model === undefined
          ? { ...rawConfig, model: streamingConfig.model }
          : rawConfig;
      const providerConfig =
        (configured && "resolved" in transcriptionSelection
          ? transcriptionSelection.resolved?.providerConfig
          : undefined) ??
        provider.resolveConfig?.({ cfg: config, rawConfig: rawConfigWithModel }) ??
        rawConfigWithModel;
      if (!configured) {
        try {
          // The picker lists explicit choices, including providers with a saved key
          // that are intentionally excluded from automatic discovery.
          const choice = { cfg: config, providerConfig, selectedExplicitly: true };
          configured = await (provider.isConfiguredAsync?.(choice) ??
            provider.isConfigured?.({ cfg: config, providerConfig }) ??
            false);
        } catch (error) {
          configured = onReadinessError(error);
        }
      }
      const entry: Record<string, unknown> = {
        id: provider.id,
        label: provider.label,
        configured,
        modes: ["transcription"],
        transports: ["gateway-relay"],
        brains: ["none"],
      };
      if (
        provider.local === true ||
        (provider.local === false && !providerConfig.baseUrl && !rawConfig.baseUrl)
      ) {
        entry.local = provider.local;
      }
      // Preserve the exact config entry used to evaluate this choice.
      if (
        provider.id === streamingProviderId &&
        streamingConfig.provider &&
        streamingConfig.provider !== provider.id &&
        Object.values(streamingConfig.providers).includes(rawConfig) &&
        rawConfig !==
          getVoiceProviderConfig({
            providerConfigs: streamingConfig.providers,
            provider,
            configuredProviderId: provider.id,
          })
      ) {
        entry.selectionId = streamingConfig.provider;
      }
      if (provider.apiKeyRequired === true) {
        // apiKeyRequired is an actionable signal for the chat mic, not a capability.
        entry.authRoute = "api-key";
      }
      if (provider.models?.length) {
        entry.models = [...provider.models];
      }
      if (provider.defaultModel) {
        entry.defaultModel = provider.defaultModel;
      }
      if (provider.aliases?.length) {
        entry.aliases = [...provider.aliases];
      }
      return entry;
    }),
  );
  return {
    source: transcriptionConfig.source,
    ...(mediaConfig?.providers.length ? { mediaOwnerAgentId: mediaConfig.agentId } : {}),
    ...(registered.length > 0 ? { keyOwnerAgentId: tryResolveAmbientOwnerAgentId(config) } : {}),
    ...(useMedia ? { streamingProviders } : {}),
    ...(!useMedia && mediaConfig
      ? {
          mediaProviders: mediaConfig.providers.map(({ id, models, configured }) => ({
            id,
            label: id,
            configured,
            models,
            modes: ["transcription"],
            transports: ["gateway-relay"],
            brains: ["none"],
          })),
        }
      : {}),
    ready: transcriptionSelection.ready,
    ...(activeTranscriptionProvider ? { activeProvider: activeTranscriptionProvider } : {}),
    providers: useMedia
      ? (transcriptionConfig.file?.providers ?? []).map(({ id, models, configured }) => ({
          id,
          models,
          configured,
          label: id,
          modes: ["transcription"],
          transports: ["gateway-relay"],
          brains: ["none"],
        }))
      : streamingProviders,
  };
}
