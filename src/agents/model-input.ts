import type { ProviderModel } from "@openclaw/ai/provider-types";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createProviderModelCatalogIdNormalizer,
  resolveProviderModelRoutes,
} from "../plugins/provider-model-routes.js";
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

type RecordingRoute = { api?: string; baseUrl?: string };

export function supportsRecordingInput(
  model: RecordingRoute & { provider: string; id: string; input?: readonly string[] },
  route: RecordingRoute = model,
): boolean {
  if (route.api === "openai-responses") {
    return model.input?.includes("audio") === true;
  }
  return (
    route.api === "google-interactions" &&
    resolveDirectBundledProviderPolicySurface(model.provider)?.supportsNativeAudioInput?.({
      provider: model.provider,
      modelId: model.id,
      api: route.api,
      baseUrl: route.baseUrl,
    }) === true
  );
}

export function canPrepareRecording(model: ModelCatalogEntry, cfg: OpenClawConfig): boolean {
  if (model.api !== "google-generative-ai" && model.api !== "google-interactions") {
    return supportsRecordingInput(model);
  }
  const resolution = resolveProviderModelRoutes({
    provider: model.provider,
    modelId: model.id,
    api: model.api,
    baseUrl: model.baseUrl,
    config: cfg,
  });
  return (
    resolution?.kind === "routes" &&
    resolution.routes.some((route) =>
      supportsRecordingInput(model, { api: route.api, baseUrl: model.baseUrl ?? route.baseUrl }),
    )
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
