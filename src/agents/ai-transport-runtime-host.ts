import {
  configureAiTransportHost,
  getDefaultAiTransportHost,
  type AiProviderRequestCapabilities,
} from "@openclaw/ai";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { configureAiTransportBaseHost } from "../llm/ai-transport-host.js";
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
import {
  extractObservedOverflowContextWindow,
  extractObservedOverflowInputTokens,
} from "./embedded-agent-helpers/context-overflow-observation.js";
import { resolveAliasedParamValue, resolveModelExtraParamSources } from "./model-extra-params.js";
import { recordModelServingContextLimit } from "./model-serving-context.js";
import {
  CHAT_TEMPLATE_KWARGS_KEYS,
  createOpenAICompletionsPayloadPolicyWrapper,
  EXTRA_BODY_KEYS,
} from "./openai-completions-payload-policy.js";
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
        resolveProviderStreamFn({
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
        const sources = [defaultParams, modelParams, agentModelParams, agentParams];
        const completions =
          (params.context.sourceApi ?? params.context.model.api) === "openai-completions";
        // A provider that validates the final payload needs to distinguish
        // the same configured override the outer policy applies from a generated value.
        const extraBody = completions
          ? resolveAliasedParamValue(sources, EXTRA_BODY_KEYS)
          : undefined;
        const template = completions
          ? resolveAliasedParamValue(sources, CHAT_TEMPLATE_KWARGS_KEYS)
          : undefined;
        const providerStreamFn = wrapProviderSimpleCompletionStreamFn({
          ...params,
          config,
          runtimeHandle: getModelProviderRuntimePluginHandle(params.context.model),
          context: {
            ...params.context,
            config: params.context.config as OpenClawConfig | undefined,
            model: params.context.model as ProviderRuntimeModel,
            modelParams: { ...modelParams, ...agentModelParams },
            ...(extraBody !== undefined || template !== undefined
              ? { extraParams: { extra_body: extraBody, chat_template_kwargs: template } }
              : {}),
            modelCallUrgency: "background",
          },
        });
        const baseStreamFn = providerStreamFn ?? params.context.streamFn;
        if (!completions) {
          return providerStreamFn;
        }
        return createOpenAICompletionsPayloadPolicyWrapper(baseStreamFn, sources);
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
    observeContextRejection: (model, errorMessage, minimumWindow) => {
      const contextWindow = extractObservedOverflowContextWindow(errorMessage);
      if (contextWindow && contextWindow >= minimumWindow) {
        const { id, api, baseUrl, provider } = model;
        recordModelServingContextLimit({ id, api, baseUrl, tokens: contextWindow }, provider);
      }
      return { contextWindow, inputTokens: extractObservedOverflowInputTokens(errorMessage) };
    },
    transformTransportMessages,
    registerCustomApi: ensureCustomApiRegistered,
  });
  installation.runtime = true;
}

configureAiTransportRuntimeHost();
