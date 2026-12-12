import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { resolveLlamaCppPresetPath } from "./defaults.js";
import { findManagedLlamaServerAsset, type LlamaServerAsset } from "./llama-server-assets.js";
import { lookupLlamaServerCuda } from "./llama-server-cuda-probe.js";
import type { ManagedLlamaChatModel, ManagedLlamaModel } from "./llama-server-preset.js";

export function startDirectIoProbe(
  provider: ModelProviderConfig | undefined,
  signal?: AbortSignal,
): void {
  const service = provider?.localService;
  if (service && resolveLlamaCppPresetPath(service)) {
    lookupDirectIoDefault({
      serviceSignal: signal,
      command: service.command,
      localService: service,
      chatModel: { mode: "preserve" },
      configuredChatModelIds: provider.models.map((model) => model.id),
    });
  }
}

export function lookupDirectIoDefault(params: {
  serviceSignal?: AbortSignal;
  command: string;
  asset?: LlamaServerAsset;
  localService?: ModelProviderConfig["localService"];
  chatModel: ManagedLlamaChatModel;
  configuredChatModelIds?: readonly string[];
  mediaModels?: readonly ManagedLlamaModel[];
}): boolean | undefined {
  const hasGenerationModels =
    params.chatModel.mode === "configure" ||
    Boolean(params.mediaModels?.length) ||
    (params.chatModel.mode === "preserve" && params.configuredChatModelIds?.length !== 0);
  if (process.platform !== "linux" || (!hasGenerationModels && !params.serviceSignal)) {
    return false;
  }
  // Managed builds, CPU or CUDA, keep llama.cpp's default: it was measured only on operators'
  // own CUDA builds.
  if (params.asset ?? findManagedLlamaServerAsset(params.command)) {
    return false;
  }
  const answer = lookupLlamaServerCuda(params.command, {
    cwd: params.localService?.cwd,
    env: params.localService?.env,
    ...(params.serviceSignal && { signal: params.serviceSignal }),
    // The Gateway service still owns a probe that a later request starts for a model
    // outside its empty inventory.
    ...(!hasGenerationModels && { registerOnly: true }),
  });
  return hasGenerationModels && answer;
}
