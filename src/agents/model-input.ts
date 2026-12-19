import type { ProviderModel } from "@openclaw/ai/provider-types";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createProviderModelCatalogIdNormalizer } from "../plugins/provider-model-routes.js";
import { resolveDirectBundledProviderPolicySurface } from "../plugins/provider-policy-surface.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import type { ModelCatalogEntry } from "./model-catalog.types.js";
import { modelTransportRoutesPhysicallyMatch } from "./model-compat-catalog.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";

const endpointInput = Symbol.for("openclaw.internal.endpoint-input.v1");

type ConfiguredModelRef = {
  cfg?: OpenClawConfig;
  provider: string;
  modelId: string;
  api?: string;
};

function configuredInput(params: ConfiguredModelRef) {
  const providerConfig = resolveMergedModelProviderConfig(params.cfg, params.provider);
  const model = findConfiguredProviderModel(
    providerConfig,
    params.provider,
    splitTrailingAuthProfile(params.modelId).model,
    createProviderModelCatalogIdNormalizer(params.provider),
  );
  return {
    api: model?.api ?? providerConfig?.api,
    baseUrl: model?.baseUrl ?? providerConfig?.baseUrl,
    modalities: model?.input,
  };
}

export function configuredModelSupportsNativeVideo(params: ConfiguredModelRef): boolean {
  const configured = configuredInput(params);
  return (
    (params.api ?? configured.api) === "openai-completions" &&
    (configured.modalities?.includes("video") ?? false)
  );
}

export function supportsRecordingInput(
  model: Pick<ModelCatalogEntry, "provider" | "id" | "baseUrl"> & {
    api?: string;
    input?: readonly string[];
  },
  cfg?: OpenClawConfig,
): boolean {
  if (model.api === "openai-responses") {
    return model.input?.includes("audio") === true;
  }
  if (model.api !== "google-interactions" && model.api !== "google-generative-ai") {
    return false;
  }
  return (
    resolveDirectBundledProviderPolicySurface(model.provider)?.supportsNativeAudioInput?.({
      provider: model.provider,
      modelId: model.id,
      api: model.api,
      baseUrl: model.baseUrl,
      providerConfig: resolveMergedModelProviderConfig(cfg, model.provider),
    }) === true
  );
}

export function resolveAttemptProviderInput(
  model: Pick<ProviderRuntimeModel, "id" | "provider" | "api" | "baseUrl" | "input"> & {
    [endpointInput]?: ReturnType<typeof configuredInput>;
  },
  cfg?: OpenClawConfig,
): ProviderModel["input"] | undefined {
  if (model.api === "google-interactions" && supportsRecordingInput(model)) {
    return [...model.input, "audio"];
  }
  const ref = { cfg, provider: model.provider, modelId: model.id, api: model.api };
  if (model.api === "openai-responses") {
    const endpoint = model[endpointInput] ?? configuredInput(ref);
    return endpoint.modalities?.includes("audio") &&
      modelTransportRoutesPhysicallyMatch(model, endpoint)
      ? [...model.input, "audio"]
      : undefined;
  }
  return model.api === "openai-completions" && configuredModelSupportsNativeVideo(ref)
    ? [...model.input, "video"]
    : undefined;
}
