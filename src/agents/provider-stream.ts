import type { ApiRegistry } from "@openclaw/ai";
import { inheritAudioInputStream } from "@openclaw/ai/internal/model-request-body";
import {
  createTransportAwareStreamFnForModel,
  resolveWrappedOutputReservation,
  type TransportStream,
} from "@openclaw/ai/transports";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { getModelLlmRuntime } from "../llm/model-runtime-binding.js";
import type { Api, Model } from "../llm/types.js";
import {
  assertProviderAuthAuthority,
  attachProviderAuthAuthority,
  getProviderAuthAuthority,
  getProviderRequestAuth,
} from "../plugins/provider-auth-authority.js";
import {
  attachModelProviderRuntimePluginHandle,
  getModelProviderRuntimePluginHandle,
  resolveProviderRuntimePluginHandle,
} from "../plugins/provider-hook-runtime.js";
import { resolveProviderStreamFn } from "../plugins/provider-runtime.js";
import type { ProviderPrepareExtraParamsContext } from "../plugins/provider-runtime.types.js";
import { configureAiTransportRuntimeHost } from "./ai-transport-runtime-host.js";
import { ensureCustomApiRegistered } from "./custom-api-registry.js";
import {
  unwrapHeaderSentinelsForProviderEgress,
  unwrapModelHeaderSentinelsForProviderEgress,
  unwrapSecretSentinelsForProviderEgress,
} from "./provider-secret-egress.js";
import type { StreamFn } from "./runtime/index.js";

export function registerProviderStreamForModel<TApi extends Api>(params: {
  model: Model<TApi>;
  cfg?: OpenClawConfig;
  agentDir?: string;
  workspaceDir?: string;
  env?: NodeJS.ProcessEnv;
  allowRuntimePluginLoad?: boolean;
  wrapProviderStream?: boolean;
  auth?: ProviderPrepareExtraParamsContext["auth"];
  apiRegistry?: ApiRegistry;
}): TransportStream | undefined {
  configureAiTransportRuntimeHost();
  const apiRegistry = params.apiRegistry ?? getModelLlmRuntime(params.model)?.registry;
  const runtimeHandle =
    getModelProviderRuntimePluginHandle(params.model) ??
    (params.allowRuntimePluginLoad === false
      ? undefined
      : resolveProviderRuntimePluginHandle({
          provider: params.model.provider,
          modelId: params.model.id,
          config: params.cfg,
          workspaceDir: params.workspaceDir,
          env: params.env,
        }));
  const runtimeModel = runtimeHandle
    ? attachModelProviderRuntimePluginHandle(params.model, runtimeHandle)
    : params.model;
  const pluginModel = unwrapModelHeaderSentinelsForProviderEgress(
    runtimeModel,
    "plugin provider stream construction",
  );
  const providerStreamFn = resolveProviderStreamFn({
    provider: runtimeModel.provider,
    config: params.cfg,
    workspaceDir: params.workspaceDir,
    env: params.env,
    runtimeHandle,
    allowRuntimePluginLoad: params.allowRuntimePluginLoad,
    context: {
      config: params.cfg,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
      provider: runtimeModel.provider,
      modelId: runtimeModel.id,
      model: pluginModel,
      requestAuth: getProviderRequestAuth(runtimeModel),
    },
  });
  const transportFallback = providerStreamFn
    ? undefined
    : createTransportAwareStreamFnForModel(
        runtimeModel.api === "google-generative-ai" ? pluginModel : runtimeModel,
        {
          cfg: params.cfg,
          agentDir: params.agentDir,
          workspaceDir: params.workspaceDir,
          env: params.env,
        },
      );
  const streamFn = providerStreamFn
    ? wrapPluginProviderStream(providerStreamFn)
    : transportFallback && params.model.api === "google-generative-ai"
      ? wrapPluginProviderStream(transportFallback)
      : transportFallback;
  if (!streamFn) {
    return undefined;
  }
  const wrapped =
    params.wrapProviderStream && runtimeHandle
      ? runtimeHandle.plugin?.wrapStreamFn?.({
          config: params.cfg,
          agentDir: params.agentDir,
          workspaceDir: params.workspaceDir,
          provider: runtimeModel.provider,
          modelId: runtimeModel.id,
          model: runtimeModel,
          auth: params.auth,
          streamFn,
        })
      : undefined;
  const providerWrappedStreamFn = wrapped ?? streamFn;
  const authAuthority = getProviderAuthAuthority(runtimeModel);
  const preparedStreamFn: StreamFn =
    runtimeHandle || authAuthority
      ? (model, context, options) => {
          authAuthority?.();
          assertProviderAuthAuthority(model);
          const requestModel = attachProviderAuthAuthority(model, authAuthority);
          return providerWrappedStreamFn(
            runtimeHandle
              ? attachModelProviderRuntimePluginHandle(requestModel, runtimeHandle)
              : requestModel,
            context,
            options,
          );
        }
      : providerWrappedStreamFn;
  inheritAudioInputStream(preparedStreamFn, providerStreamFn ?? transportFallback);
  if (apiRegistry) {
    ensureCustomApiRegistered(apiRegistry, runtimeModel.api, preparedStreamFn);
  }
  const base = (providerStreamFn ?? transportFallback)?.resolveOutputTokens;
  const resolveOutputTokens =
    providerWrappedStreamFn === streamFn
      ? base
      : resolveWrappedOutputReservation(
          base,
          wrapped?.resolveRequestOutputTokens ?? runtimeHandle?.plugin?.resolveRequestOutputTokens,
        );
  return resolveOutputTokens
    ? Object.assign(preparedStreamFn, { resolveOutputTokens })
    : preparedStreamFn;
}

function wrapPluginProviderStream(streamFn: StreamFn): StreamFn {
  const boundary = "plugin provider stream handoff";
  return (model, context, options) => {
    const apiKey = options?.apiKey
      ? unwrapSecretSentinelsForProviderEgress(options.apiKey, boundary)
      : options?.apiKey;
    const headers = options?.headers
      ? unwrapHeaderSentinelsForProviderEgress(options.headers, boundary)
      : options?.headers;
    const resolvedOptions =
      apiKey === options?.apiKey && headers === options?.headers
        ? options
        : { ...options, apiKey, headers };
    return streamFn(
      unwrapModelHeaderSentinelsForProviderEgress(model, boundary),
      context,
      resolvedOptions,
    );
  };
}
