import { supportsGoogleNativeAudioInput } from "@openclaw/ai/internal/google-model-family";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import type { Model } from "../llm/types.js";
import type { MediaFact } from "../media/media-facts.js";
import { createProviderModelCatalogIdNormalizer } from "../plugins/provider-model-routes.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";

/** Native Completions video is an authored provider capability, outside canonical Model.input. */
export function configuredModelSupportsNativeVideo(params: {
  cfg?: OpenClawConfig;
  provider: string;
  modelId: string;
  api?: string;
}): boolean {
  const providerConfig = resolveMergedModelProviderConfig(params.cfg, params.provider);
  const model = findConfiguredProviderModel(
    providerConfig,
    params.provider,
    splitTrailingAuthProfile(params.modelId).model,
    createProviderModelCatalogIdNormalizer(params.provider),
  );
  return (
    (params.api ?? model?.api ?? providerConfig?.api) === "openai-completions" &&
    (model?.input.includes("video") ?? false)
  );
}

type AttemptModelInput = {
  model: Pick<Model, "provider" | "id" | "api" | "baseUrl" | "input">;
  media?: readonly MediaFact[];
};

/** A newly submitted native clip must survive runtime or model fallback. */
export function assertAttemptModelInput(
  model: AttemptModelInput["model"],
  runtimeId: string,
  params: Pick<AttemptModelInput, "media"> & {
    assertModelInput?: (model: Pick<Model, "input">) => void;
  },
): void {
  params.assertModelInput?.(model);
  if (
    params.media?.some((fact) => fact.nativeAudio) &&
    (runtimeId !== "openclaw" || !supportsGoogleNativeAudioInput(model))
  ) {
    throw new Error(
      "The chat route changed to a model that cannot receive the native voice clip. Choose a supported model and retry.",
    );
  }
}

/** Projects route media support and the current turn's required provider input. */
export function resolveAttemptProviderInput(
  attempt: AttemptModelInput & { config?: OpenClawConfig },
) {
  const { model } = attempt;
  const nativeAudio = supportsGoogleNativeAudioInput(model);
  const requiresNativeAudio = attempt.media?.some((fact) => fact.nativeAudio);
  const nativeVideo = configuredModelSupportsNativeVideo({
    cfg: attempt.config,
    provider: model.provider,
    modelId: model.id,
    api: model.api,
  });
  const providerInput =
    nativeVideo || requiresNativeAudio
      ? [
          ...model.input,
          ...(nativeVideo ? ["video" as const] : []),
          ...(requiresNativeAudio ? ["audio" as const] : []),
        ]
      : undefined;
  return { nativeAudio, providerInput };
}
