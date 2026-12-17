import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import type { TSchema } from "typebox";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../plugins/plugin-metadata-snapshot.types.js";
import {
  resolveProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../plugins/provider-hook-runtime.js";
import { resolveProviderModelProfilePolicy } from "../../plugins/provider-model-profiles.js";
import type { ProviderRuntimeModel } from "../../plugins/provider-runtime-model.types.js";
import {
  resolveProviderFollowupFallbackRoute,
  resolveProviderSystemPromptContribution,
  resolveProviderTextTransforms,
  transformProviderSystemPrompt,
} from "../../plugins/provider-runtime.js";
import { resolveCompatibleCyberAccessProgram } from "../../shared/model-access-program.js";
import { recordAccessProgramFallback } from "../access-program-fallback.js";
import { resolvePreparedExtraParams } from "../embedded-agent-runner/extra-params.js";
import { classifyEmbeddedAgentRunResultForModelFallback } from "../embedded-agent-runner/result-fallback-classifier.js";
import {
  logProviderToolSchemaDiagnostics,
  normalizeProviderToolSchemas,
} from "../embedded-agent-runner/tool-schema-runtime.js";
import { resolveModelCyberAccessProgramDefault } from "../model-catalog-access-programs.js";
import { prepareModelProfilePrompt, resolveModelProfilePrompt } from "../model-profile-prompt.js";
import { prepareCandidateModelProfile } from "../model-profile-selection.js";
import type { AgentTool } from "../runtime/index.js";
import { formatNativeModelProfilePrompt } from "../system-prompt-contribution.js";
import { resolveTranscriptPolicy } from "../transcript-policy.js";
import { buildAgentRuntimeAuthPlan } from "./auth.js";
import type {
  AgentRuntimeCachePreference,
  AgentRuntimeDeliveryPlan,
  AgentRuntimePlan,
  BuildAgentRuntimeDeliveryPlanParams,
  BuildAgentRuntimePlanParams,
} from "./types.js";

function asOpenClawConfig(value: unknown): OpenClawConfig | undefined {
  return asOptionalRecord(value) as OpenClawConfig | undefined;
}

function asProviderRuntimeModel(
  value: BuildAgentRuntimePlanParams["model"],
): ProviderRuntimeModel | undefined {
  return value !== undefined ? (value as ProviderRuntimeModel) : undefined;
}

type RuntimePlanMetadataParams = BuildAgentRuntimeDeliveryPlanParams & {
  metadataSnapshot?: BuildAgentRuntimePlanParams["metadataSnapshot"];
};
type ToolContextOverrides = Parameters<AgentRuntimePlan["tools"]["logDiagnostics"]>[1];

function resolvePreparedMetadataSnapshot(
  params: RuntimePlanMetadataParams,
): PluginMetadataSnapshot | undefined {
  return params.metadataSnapshot as PluginMetadataSnapshot | undefined;
}

export function resolvePreparedProviderRuntimeHandle(
  params: RuntimePlanMetadataParams,
): ProviderRuntimePluginHandle & { modelId: string; prepared: true } {
  if (
    params.providerRuntimeHandle?.prepared === true &&
    params.providerRuntimeHandle.provider === params.provider &&
    params.providerRuntimeHandle.modelId === params.modelId &&
    params.providerRuntimeHandle.workspaceDir === params.workspaceDir
  ) {
    return params.providerRuntimeHandle as ProviderRuntimePluginHandle & {
      modelId: string;
      prepared: true;
    };
  }
  const metadataSnapshot = resolvePreparedMetadataSnapshot(params);
  return {
    ...resolveProviderRuntimePluginHandle({
      provider: params.provider,
      modelId: params.modelId,
      config: asOpenClawConfig(params.config),
      workspaceDir: params.workspaceDir,
      env: process.env,
      ...(metadataSnapshot ? { pluginMetadataSnapshot: metadataSnapshot } : {}),
    }),
    modelId: params.modelId,
    prepared: true,
  };
}

export function buildAgentRuntimeDeliveryPlan(
  params: BuildAgentRuntimeDeliveryPlanParams,
): AgentRuntimeDeliveryPlan {
  const config = asOpenClawConfig(params.config);
  const providerRuntimeHandle = resolvePreparedProviderRuntimeHandle(params);
  return {
    resolveFollowupRoute(routeParams) {
      return resolveProviderFollowupFallbackRoute({
        provider: params.provider,
        config,
        workspaceDir: params.workspaceDir,
        runtimeHandle: providerRuntimeHandle,
        context: {
          config,
          agentDir: params.agentDir,
          workspaceDir: params.workspaceDir,
          provider: params.provider,
          modelId: params.modelId,
          payload: routeParams.payload,
          originatingChannel: routeParams.originatingChannel,
          originatingTo: routeParams.originatingTo,
          originRoutable: routeParams.originRoutable,
          dispatcherAvailable: routeParams.dispatcherAvailable,
        },
      });
    },
  };
}

export function buildAgentRuntimePlan(params: BuildAgentRuntimePlanParams): AgentRuntimePlan {
  const config = asOpenClawConfig(params.config);
  const model = asProviderRuntimeModel(params.model);
  const modelApi = params.modelApi ?? params.model?.api ?? undefined;
  // Snapshot the wire route before a retry can retarget the same catalog entry.
  // Keep the endpoint private to the plan, outside the observable reference.
  const wireModelId = params.model?.id;
  const baseUrl = params.model?.baseUrl;
  const transport = params.resolvedTransport;
  const harness = params.harnessRuntime ?? params.harnessId ?? "openclaw";
  const toolPlanningMetadataSnapshot = resolvePreparedMetadataSnapshot(params);
  const preparedPlanning = toolPlanningMetadataSnapshot
    ? { metadataSnapshot: toolPlanningMetadataSnapshot }
    : undefined;
  const providerRuntimeHandleForPlugins = resolvePreparedProviderRuntimeHandle(params);
  const profilePolicy = params.preparedModelProfile
    ? params.preparedModelProfile.policy
    : resolveProviderModelProfilePolicy({
        provider: params.provider,
        runtimeHandle: providerRuntimeHandleForPlugins,
      });
  // An explicit prompt profile can defer selection until native identity is known.
  // Transport defaults still resolve once when used for the original selected route.
  let transportProfile: BuildAgentRuntimePlanParams["modelProfile"];
  const resolveTransportProfile = () =>
    (transportProfile ??=
      !params.preparedModelProfile && params.modelProfile
        ? params.modelProfile
        : prepareCandidateModelProfile({
            config,
            agentId: params.agentId,
            provider: params.provider,
            modelId: params.modelId,
            wireModelId,
            selectedModel: model,
            modelParams: model?.params,
            runtime: harness,
            policy: profilePolicy,
            previous: params.preparedModelProfile,
          }).modelProfile);
  let cachePreference: AgentRuntimeCachePreference | undefined;
  const resolveTransportCachePreference: NonNullable<
    AgentRuntimePlan["transport"]["resolveCachePreference"]
  > = (target) => {
    if (
      (harness !== "openclaw" && harness !== "embedded") ||
      target.provider !== params.provider ||
      target.modelId !== params.modelId ||
      target.model.provider !== params.provider ||
      target.model.api !== modelApi ||
      target.model.id !== wireModelId ||
      target.model.baseUrl !== baseUrl
    ) {
      return undefined;
    }
    if (cachePreference) {
      return cachePreference;
    }
    const resolved = resolveTransportProfile()?.resolved;
    const context = resolved?.context;
    if (
      context?.runtime !== "embedded" ||
      context.task !== "chat" ||
      context.providerId !== params.provider ||
      context.canonicalModelId !== params.modelId ||
      (context.wireModelId !== undefined && context.wireModelId !== wireModelId)
    ) {
      return undefined;
    }
    const retention = resolved?.common?.behavior?.chat?.defaults?.cache?.retention;
    if (retention !== "none" && retention !== "short" && retention !== "long") {
      return undefined;
    }
    const origin = resolved?.origins["/behavior/chat/defaults/cache/retention"];
    cachePreference = Object.freeze({
      retention,
      ...(origin ? { origin: Object.freeze({ ...origin }) } : {}),
    });
    return cachePreference;
  };
  const modelProfile = Object.hasOwn(params, "modelProfile")
    ? params.modelProfile
    : resolveTransportProfile();
  // Capture the prompt identity independently. A later transport lookup must
  // never fill an explicitly deferred native prompt.
  const promptProfile = modelProfile?.resolved;
  let nativeContribution: ReturnType<typeof resolveModelProfilePrompt> | null;
  const auth =
    params.preparedAuthPlan ??
    buildAgentRuntimeAuthPlan({
      provider: params.provider,
      modelId: params.modelId,
      authProfileProvider: params.authProfileProvider,
      authProfileMode: params.authProfileMode,
      sessionAuthProfileId: params.sessionAuthProfileId,
      sessionAuthProfileSource: params.sessionAuthProfileSource,
      sessionAuthProfileCandidateIds: params.sessionAuthProfileCandidateIds,
      modelRoute: params.modelRoute,
      config,
      workspaceDir: params.workspaceDir,
      metadataSnapshot: toolPlanningMetadataSnapshot,
      harnessId: params.harnessId,
      harnessRuntime: params.harnessRuntime,
      allowHarnessAuthProfileForwarding: params.allowHarnessAuthProfileForwarding,
    });
  const resolvedRef = {
    provider: params.provider,
    modelId: params.modelId,
    ...(modelApi ? { modelApi } : {}),
    ...(params.harnessId ? { harnessId: params.harnessId } : {}),
    ...(transport ? { transport } : {}),
  };
  const toolContext = {
    provider: params.provider,
    config,
    workspaceDir: params.workspaceDir,
    env: process.env,
    runtimeHandle: providerRuntimeHandleForPlugins,
    modelId: params.modelId,
    modelApi,
    model,
  };
  const resolveToolContext = (overrides?: ToolContextOverrides) => ({
    ...toolContext,
    ...(overrides?.workspaceDir !== undefined ? { workspaceDir: overrides.workspaceDir } : {}),
    ...(overrides?.modelApi !== undefined ? { modelApi: overrides.modelApi } : {}),
    ...(overrides?.model !== undefined ? { model: asProviderRuntimeModel(overrides.model) } : {}),
  });
  const resolveTranscriptRuntimePolicy = (
    overrides?: Parameters<AgentRuntimePlan["transcript"]["resolvePolicy"]>[0],
  ) =>
    resolveTranscriptPolicy({
      provider: params.provider,
      modelId: params.modelId,
      config,
      workspaceDir: overrides?.workspaceDir ?? params.workspaceDir,
      env: process.env,
      runtimeHandle: providerRuntimeHandleForPlugins,
      modelApi: overrides?.modelApi ?? modelApi,
      model: asProviderRuntimeModel(overrides?.model) ?? model,
    });
  const resolveTransportExtraParams = (
    overrides: Parameters<AgentRuntimePlan["transport"]["resolveExtraParams"]>[0] = {},
  ) => {
    const extraParams = resolvePreparedExtraParams({
      cfg: config,
      transportConfig: asOpenClawConfig(params.transportConfig),
      provider: params.provider,
      modelId: params.modelId,
      agentDir: params.agentDir,
      workspaceDir: overrides.workspaceDir ?? params.workspaceDir,
      extraParamsOverride: overrides.extraParamsOverride ?? params.extraParamsOverride,
      thinkingLevel: overrides.thinkingLevel ?? params.thinkingLevel,
      agentId: overrides.agentId ?? params.agentId,
      model: asProviderRuntimeModel(overrides.model) ?? model,
      resolvedTransport: overrides.resolvedTransport ?? transport,
      providerRuntimeHandle: providerRuntimeHandleForPlugins,
      modelProfile: resolveTransportProfile(),
      profilePolicy,
      auth: auth.selectedAuthMode
        ? { mode: auth.selectedAuthMode, authFlow: auth.selectedAuthFlow }
        : undefined,
    });
    if (Object.hasOwn(extraParams, "accessPrograms")) {
      const selected = asOptionalRecord(extraParams.accessPrograms)?.cyber;
      if (selected === "standard" || selected === "daybreak_blue" || selected === "daybreak_red") {
        const cyber = resolveCompatibleCyberAccessProgram(
          params.cyberAccessPrograms,
          selected,
          params.permittedCyberAccessPrograms,
        );
        if (cyber !== undefined && cyber !== selected) {
          const prepared = { ...extraParams, accessPrograms: { cyber } };
          recordAccessProgramFallback(prepared, selected, cyber);
          return prepared;
        }
      }
      return extraParams;
    }
    const cyber = resolveModelCyberAccessProgramDefault({
      config,
      agentId: overrides.agentId ?? params.agentId,
      provider: params.provider,
      modelId: params.modelId,
      runtimeId: params.harnessRuntime ?? params.harnessId ?? "openclaw",
      route: auth.modelRoute,
      advertised: params.cyberAccessPrograms,
      permitted: params.permittedCyberAccessPrograms,
    });
    return cyber === undefined ? extraParams : { ...extraParams, accessPrograms: { cyber } };
  };
  let memoizedTranscriptPolicy: ReturnType<typeof resolveTranscriptRuntimePolicy> | undefined;
  let memoizedTransportExtraParams: ReturnType<typeof resolveTransportExtraParams> | undefined;
  const providerTextTransforms = resolveProviderTextTransforms({
    provider: params.provider,
    config,
    workspaceDir: params.workspaceDir,
    env: process.env,
    runtimeHandle: providerRuntimeHandleForPlugins,
  });
  const systemPromptParams = <
    Context extends Parameters<AgentRuntimePlan["prompt"]["resolveSystemPromptContribution"]>[0],
  >(
    context: Context,
  ) => ({
    provider: params.provider,
    config,
    workspaceDir: context.workspaceDir ?? params.workspaceDir,
    runtimeHandle: providerRuntimeHandleForPlugins,
    context: { ...context, config: asOpenClawConfig(context.config) },
  });

  return {
    resolvedRef,
    modelProfile,
    providerRuntimeHandle: providerRuntimeHandleForPlugins,
    auth,
    prompt: {
      provider: params.provider,
      modelId: params.modelId,
      textTransforms: providerTextTransforms,
      formatModelProfileInstructions(instructions) {
        if (!promptProfile) {
          return instructions;
        }
        // Prepare only for additive native carriers. Cache absence as well as
        // filtered guidance without invoking the transport owner's prompt hooks.
        if (nativeContribution === undefined) {
          nativeContribution =
            resolveModelProfilePrompt(
              prepareModelProfilePrompt(promptProfile),
              config,
              promptProfile.context.providerId,
            ) ?? null;
        }
        return formatNativeModelProfilePrompt(nativeContribution ?? undefined, instructions);
      },
      resolveSystemPromptContribution(context, prepared) {
        return resolveProviderSystemPromptContribution({
          ...systemPromptParams(context),
          modelProfile: prepared ? prepared.modelProfile : modelProfile,
        });
      },
      transformSystemPrompt(context) {
        return transformProviderSystemPrompt(systemPromptParams(context));
      },
    },
    tools: {
      preparedPlanning,
      normalize<TSchemaType extends TSchema = TSchema, TResult = unknown>(
        tools: AgentTool<TSchemaType, TResult>[],
        overrides?: ToolContextOverrides,
      ): AgentTool<TSchemaType, TResult>[] {
        return normalizeProviderToolSchemas({
          ...resolveToolContext(overrides),
          tools,
        });
      },
      logDiagnostics(tools: AgentTool[], overrides?: ToolContextOverrides): void {
        logProviderToolSchemaDiagnostics({
          ...resolveToolContext(overrides),
          tools,
        });
      },
    },
    transcript: {
      get policy() {
        return (memoizedTranscriptPolicy ??= resolveTranscriptRuntimePolicy());
      },
      resolvePolicy: resolveTranscriptRuntimePolicy,
    },
    delivery: buildAgentRuntimeDeliveryPlan({
      ...params,
      providerRuntimeHandle: providerRuntimeHandleForPlugins,
    }),
    outcome: { classifyRunResult: classifyEmbeddedAgentRunResultForModelFallback },
    transport: {
      resolveCachePreference: resolveTransportCachePreference,
      get extraParams() {
        return (memoizedTransportExtraParams ??= resolveTransportExtraParams());
      },
      resolveExtraParams: resolveTransportExtraParams,
    },
    observability: {
      ...resolvedRef,
      resolvedRef: `${params.provider}/${params.modelId}`,
      ...(auth.forwardedAuthProfileId ? { authProfileId: auth.forwardedAuthProfileId } : {}),
    },
  };
}
