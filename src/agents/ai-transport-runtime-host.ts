import {
  configureAiTransportHost,
  getDefaultAiTransportHost,
  type AiProviderRequestCapabilities,
} from "@openclaw/ai";
import { inheritAudioInputStream } from "@openclaw/ai/internal/model-request-body";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { configureAiTransportBaseHost } from "../llm/ai-transport-host.js";
import {
  getPluginOriginalValue,
  getPluginValueInstance,
} from "../plugins/plugin-instance-scope.js";
import {
  attachProviderAuthAuthority,
  getProviderAuthAuthority,
} from "../plugins/provider-auth-authority.js";
import { getModelProviderRuntimePluginHandle } from "../plugins/provider-hook-runtime.js";
import type { ProviderRuntimeModel } from "../plugins/provider-runtime-model.types.js";
import {
  resolveProviderStreamFn,
  resolveProviderTransportTurnStateWithPlugin,
  wrapProviderSimpleCompletionStreamFn,
} from "../plugins/provider-runtime.js";
import { createAnthropicVertexStreamFnForModel } from "./anthropic-vertex-stream.js";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "./copilot-dynamic-headers.js";
import { ensureCustomApiRegistered } from "./custom-api-registry.js";
import { resolveModelExtraParamSources } from "./model-extra-params.js";
import { createOpenAICompletionsPayloadPolicyWrapper } from "./openai-completions-payload-policy.js";
import { resolveProviderRequestCapabilities } from "./provider-attribution.js";
import {
  attachModelProviderLocalServiceReconciler,
  getModelProviderLocalServiceReconciler,
} from "./provider-local-service-reconcile.js";
import {
  attachModelProviderLocalService,
  getModelProviderLocalService,
} from "./provider-local-service.js";
import {
  attachModelProviderRequestTransport,
  getModelProviderRequestTransport,
  getModelProviderRequestRouteFacts,
  inheritModelProviderRequestRouteFacts,
  resolveProviderRequestPolicyConfig,
} from "./provider-request-config.js";
import { transformTransportMessages } from "./transport-message-transform.js";

export function resolveAgentProviderStream(params: Parameters<typeof resolveProviderStreamFn>[0]) {
  const stream = resolveProviderStreamFn(params);
  const instance = stream && getPluginValueInstance(stream);
  return stream && instance
    ? inheritAudioInputStream(stream, getPluginOriginalValue(stream, instance))
    : stream;
}

export function configureAiTransportRuntimeHost(): void {
  const installation = configureAiTransportBaseHost();
  if (installation.runtime) {
    return;
  }
  const host = getDefaultAiTransportHost();
  configureAiTransportHost({
    ...host,
    plugin: {
      ...host.plugin,
      resolveProviderStream: (params) =>
        resolveAgentProviderStream({
          ...params,
          config: params.config as OpenClawConfig | undefined,
          runtimeHandle: getModelProviderRuntimePluginHandle(params.context.model),
          context: {
            ...params.context,
            config: params.context.config as OpenClawConfig | undefined,
            model: params.context.model as ProviderRuntimeModel,
          },
        }),
      resolveTransportTurnState: (params) =>
        resolveProviderTransportTurnStateWithPlugin({
          ...params,
          config: params.config as OpenClawConfig | undefined,
          runtimeHandle: getModelProviderRuntimePluginHandle(params.context.model),
          context: {
            ...params.context,
            model: params.context.model as ProviderRuntimeModel | undefined,
          },
        }),
      wrapSimpleCompletionStream: (params) => {
        const config = params.config as OpenClawConfig | undefined;
        const { defaultParams, modelParams, agentModelParams, agentParams } =
          resolveModelExtraParamSources({
            config,
            provider: params.provider,
            modelId: params.context.modelId,
            agentId: params.context.agentId,
          });
        const providerStreamFn = wrapProviderSimpleCompletionStreamFn({
          ...params,
          config,
          runtimeHandle: getModelProviderRuntimePluginHandle(params.context.model),
          context: {
            ...params.context,
            config: params.context.config as OpenClawConfig | undefined,
            model: params.context.model as ProviderRuntimeModel,
            modelParams: { ...modelParams, ...agentModelParams },
            modelCallUrgency: "background",
          },
        });
        const baseStreamFn = providerStreamFn ?? params.context.streamFn;
        if ((params.context.sourceApi ?? params.context.model.api) !== "openai-completions") {
          return providerStreamFn;
        }
        return createOpenAICompletionsPayloadPolicyWrapper(baseStreamFn, [
          defaultParams,
          modelParams,
          agentModelParams,
          agentParams,
        ]);
      },
      createAnthropicVertexStream: createAnthropicVertexStreamFnForModel,
    },
    buildCopilotDynamicHeaders: (messages) =>
      buildCopilotDynamicHeaders({ messages, hasImages: hasCopilotVisionInput(messages) }),
    resolveProviderRequestCapabilities: (input) =>
      (getModelProviderRequestRouteFacts(input.model ?? {})?.capabilities ??
        resolveProviderRequestCapabilities(input)) as AiProviderRequestCapabilities,
    resolveProviderRequestHeaders: (input) =>
      resolveProviderRequestPolicyConfig({
        ...input,
        routeFacts: getModelProviderRequestRouteFacts(input.model ?? {}),
        capability: "llm",
        transport: "stream",
      }).headers,
    inheritManagedTransport: (source, target) =>
      inheritModelProviderRequestRouteFacts(
        source,
        attachModelProviderLocalServiceReconciler(
          attachModelProviderLocalService(
            attachModelProviderRequestTransport(
              attachProviderAuthAuthority(target, getProviderAuthAuthority(source)),
              getModelProviderRequestTransport(source),
            ),
            getModelProviderLocalService(source),
          ),
          getModelProviderLocalServiceReconciler(source),
        ),
      ),
    transformTransportMessages,
    registerCustomApi: ensureCustomApiRegistered,
  });
  installation.runtime = true;
}

configureAiTransportRuntimeHost();
