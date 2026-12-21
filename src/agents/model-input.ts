import { createHash } from "node:crypto";
import { acceptsAudioBlocks, type ProviderModel } from "@openclaw/ai/provider-types";
import {
  findConfiguredProviderModel,
  resolveMergedModelProviderConfig,
} from "../config/model-provider-config.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createProviderModelCatalogIdNormalizer } from "../plugins/provider-model-routes.js";
import { resolveDirectBundledProviderPolicySurface } from "../plugins/provider-policy-surface.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import type { readUnsentRecording } from "../sessions/user-turn-transcript-admission.js";
import { OPENCLAW_AGENT_RUNTIME_ID } from "./agent-runtime-id.js";
import type { EmbeddedRunAttemptParams } from "./embedded-agent-runner/run/types.js";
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

export function recordingDestinationRevision(
  target: RecordingRoute & {
    agentId: string;
    provider: string;
    model: string;
    runtime: string;
    profileId?: string;
  },
) {
  const { agentId, provider, model, runtime, profileId, api, baseUrl } = target;
  return createHash("sha256")
    .update(JSON.stringify([agentId, provider, model, runtime, profileId, api, baseUrl]))
    .digest("base64url");
}

export function recordingMatchesAttempt(
  recording: NonNullable<ReturnType<typeof readUnsentRecording>>,
  attempt: EmbeddedRunAttemptParams,
  agentId: string,
) {
  const { provider, modelId, authProfileId, model } = attempt;
  const queued = recording.queuedTarget;
  if (queued) {
    return (
      queued.provider === provider &&
      queued.model === modelId &&
      (!queued.profileId || queued.profileId === authProfileId)
    );
  }
  return (
    recording.revision ===
    recordingDestinationRevision({
      agentId,
      provider,
      model: modelId,
      runtime: OPENCLAW_AGENT_RUNTIME_ID,
      profileId: authProfileId,
      api: model.api,
      baseUrl: model.baseUrl,
    })
  );
}

export function supportsRecordingInput(
  model: RecordingRoute & { provider: string; id: string; input?: readonly string[] },
  route: RecordingRoute = model,
): boolean {
  if (!route.api || !acceptsAudioBlocks(route.api)) {
    return false;
  }
  return (
    model.input?.includes("audio") === true ||
    resolveDirectBundledProviderPolicySurface(model.provider)?.supportsNativeAudioInput?.({
      provider: model.provider,
      modelId: model.id,
      api: route.api,
      baseUrl: route.baseUrl,
    }) === true
  );
}

export function resolveAttemptProviderInput(
  model: Pick<ProviderRuntimeModel, "id" | "provider" | "api" | "baseUrl" | "input"> & {
    [endpointInput]?: ReturnType<typeof configuredInput>;
  },
  cfg?: OpenClawConfig,
): ProviderModel["input"] | undefined {
  const ref = { cfg, provider: model.provider, modelId: model.id, api: model.api };
  if (acceptsAudioBlocks(model.api)) {
    const endpoint = model[endpointInput] ?? configuredInput(ref);
    const input = modelTransportRoutesPhysicallyMatch(model, endpoint)
      ? endpoint.modalities
      : undefined;
    return supportsRecordingInput({ ...model, input }) ? [...model.input, "audio"] : undefined;
  }
  return model.api === "openai-completions" && configuredModelSupportsNativeVideo(ref)
    ? [...model.input, "video"]
    : undefined;
}
