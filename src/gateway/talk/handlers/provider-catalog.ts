import type { OpenClawConfig } from "../../../config/types.js";
import { canonicalizeRealtimeTranscriptionProviderId } from "../../../realtime-transcription/provider-registry.js";
import { getVoiceProviderConfig } from "../../../tts/voice-models.js";
import { resolveTalkFileTranscriptionConfig } from "../file-transcription.js";
import {
  buildTalkTranscriptionConfig,
  listTalkTranscriptionProviders,
  resolveConfiguredRealtimeTranscriptionProvider,
} from "../session-config.js";

/** A failed row must not release single-flight custody of its still-running siblings. */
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
  // Provider priority belongs to the runtime resolver; catalog consumers must not infer it from row order.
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
  // Project inactive streaming choices through the same resolver without changing the selected route.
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
  const streamingProviders = await settleTalkCatalogTasks(
    listTalkTranscriptionProviders(config, [
      streamingConfig.provider,
      ...Object.keys(streamingConfig.providers),
    ]).map(async (provider) => {
      let configured =
        !useMedia && transcriptionSelection.ready && provider.id === activeTranscriptionProvider;
      if (!configured) {
        const rawConfig = getVoiceProviderConfig({
          providerConfigs: streamingConfig.providers,
          provider,
          configuredProviderId:
            provider.id === streamingProviderId ? streamingConfig.provider : undefined,
        });
        const rawConfigWithModel =
          streamingConfig.model && rawConfig.model === undefined
            ? { ...rawConfig, model: streamingConfig.model }
            : rawConfig;
        const providerConfig =
          provider.resolveConfig?.({ cfg: config, rawConfig: rawConfigWithModel }) ??
          rawConfigWithModel;
        try {
          configured = await (provider.isConfiguredAsync?.({ cfg: config, providerConfig }) ??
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
  // Voice notes keep using the media-understanding models when Talk does not,
  // so report their readiness for the picked model's warning.
  return {
    source: transcriptionConfig.source,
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
