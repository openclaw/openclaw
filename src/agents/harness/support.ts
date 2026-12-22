import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { normalizeOptionalString as readStringParam } from "@openclaw/normalization-core/string-coerce";
import {
  resolveMergedModelProviderConfig,
  createConfiguredProviderModelResolver,
  createModelProviderRouteOverrideResolver,
} from "../../config/model-provider-config.js";
import { projectConfigOntoRuntimeSourceSnapshot } from "../../config/runtime-source-projection.js";
import type {
  ModelApi,
  ModelDefinitionConfig,
  ModelProviderConfig,
} from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  ProviderModelRouteRuntimePolicy,
  ProviderRouteOverridePresence,
} from "../../plugin-sdk/provider-model-types.js";
import { resolveProviderModelRoutes } from "../../plugins/provider-model-routes.js";
import { hasAuthoredProviderRequestParams } from "../model-extra-params.js";
import { resolveNativeCommandAuthRoute } from "../model-native-command-auth.js";
import {
  getModelCatalogConfigCache,
  resolveAgentRuntimePolicyAgentId,
  resolveModelRouteIntent,
  type AgentRuntimePolicyScope,
  type ModelCatalogConfigCache,
} from "../model-runtime-policy.js";
import { resolveDefaultModelForAgent } from "../model-selection-config.js";
import { canonicalizeProviderModelId } from "../provider-model-route.js";
import type {
  PreparedAgentRuntimeAuthAttempt,
  AgentRuntimeAuthPlan,
} from "../runtime-plan/types.js";
import { resolveAgentHarnessAutoSelectionHint } from "./auto-selection.js";
import { AgentHarnessToolPolicyError } from "./errors.js";
import { listRegisteredAgentHarnesses } from "./registry.js";
import { resolveAgentHarnessSupport } from "./route-support.js";
import type {
  AgentHarnessImplementation,
  AgentHarnessPreparedAuthSupport,
  AgentHarnessSupport,
  AgentHarnessSupportContext,
} from "./types.js";

type HarnessProviderOwnership =
  | { status: "unowned" }
  | { status: "owned" | "ambiguous"; pluginIds: readonly string[] };

export function resolveAgentHarnessPreparedAuthSupport(params: {
  plan?: AgentRuntimeAuthPlan;
  source?: AgentHarnessPreparedAuthSupport["source"];
}): AgentHarnessPreparedAuthSupport | undefined {
  const plan = params.plan;
  if (!plan) {
    return undefined;
  }
  const source =
    params.source ??
    (plan.selectedAuthMode === "native-command"
      ? "harness"
      : plan.forwardedAuthProfileId
        ? "profile"
        : plan.selectedAuthMode
          ? "direct"
          : plan.harnessAuthProvider
            ? "harness"
            : "none");
  return {
    source,
    ...(plan.selectedAuthMode ? { mode: plan.selectedAuthMode } : {}),
    ...(plan.modelRoute ? { requirement: plan.modelRoute.authRequirement } : {}),
  };
}

export function resolveAgentHarnessPreparedRouteSupport(
  plan?: AgentRuntimeAuthPlan,
): Pick<
  NonNullable<AgentHarnessSupportContext["modelProvider"]>,
  "requestTransportOverrides" | "runtimePolicy"
> {
  const support = plan?.modelRoute ?? plan?.deferredRouteSupport;
  return support
    ? {
        requestTransportOverrides: support.requestTransportOverrides,
        runtimePolicy: support.runtimePolicy,
      }
    : {};
}

export function projectPreparedModelProvider(params: {
  model?: Pick<NonNullable<AgentHarnessSupportContext["modelProvider"]>, "api" | "baseUrl">;
  plan?: AgentRuntimeAuthPlan;
  attemptKind?: PreparedAgentRuntimeAuthAttempt["kind"];
}): NonNullable<AgentHarnessSupportContext["modelProvider"]> {
  const route = params.plan?.modelRoute;
  return {
    api: route?.api ?? params.model?.api,
    baseUrl: route?.baseUrl ?? params.model?.baseUrl,
    ...resolveAgentHarnessPreparedRouteSupport(params.plan),
    ...(params.plan
      ? {
          preparedAuth: resolveAgentHarnessPreparedAuthSupport({
            plan: params.plan,
            source: params.attemptKind === "implicit" ? undefined : params.attemptKind,
          }),
        }
      : {}),
  };
}

type ProviderSupport = {
  providerConfig?: ModelProviderConfig;
  authoredProviderConfig?: ModelProviderConfig;
  findRuntime?: ReturnType<typeof createConfiguredProviderModelResolver<ModelDefinitionConfig>>;
  findAuthored?: ReturnType<typeof createConfiguredProviderModelResolver<ModelDefinitionConfig>>;
  routeOverrides?: ReturnType<typeof createModelProviderRouteOverrideResolver>;
};
type SupportCache = {
  authoredConfig?: OpenClawConfig;
  providers: Map<string, ProviderSupport>;
  defaults: Map<string, { model: ReturnType<typeof resolveDefaultModelForAgent> }>;
};
const supportCaches = new WeakMap<ModelCatalogConfigCache, SupportCache>();

export function buildAgentHarnessSupportContext(
  params: {
    provider: string;
    modelId?: string;
    modelProvider?: AgentHarnessSupportContext["modelProvider"];
    requestedRuntime: AgentHarnessSupportContext["requestedRuntime"];
    config?: OpenClawConfig;
    preparedModelProvider?: boolean;
    providerOwnership?: HarnessProviderOwnership;
  } & AgentRuntimePolicyScope,
): AgentHarnessSupportContext {
  const { provider, config } = params;
  const cache = getModelCatalogConfigCache(config);
  const support: SupportCache = (cache && supportCaches.get(cache)) ?? {
    authoredConfig: config && projectConfigOntoRuntimeSourceSnapshot(config),
    providers: new Map(),
    defaults: new Map(),
  };
  if (cache) {
    supportCaches.set(cache, support);
  }
  const facts: ProviderSupport = support.providers.get(provider) ?? {
    providerConfig: resolveMergedModelProviderConfig(config, provider),
    authoredProviderConfig: resolveMergedModelProviderConfig(support.authoredConfig, provider),
  };
  support.providers.set(provider, facts);
  const { providerConfig, authoredProviderConfig } = facts;
  const modelId = params.modelId?.trim();
  const canonicalizeModelId = (id: string) => canonicalizeProviderModelId(provider, id);
  const findModel = (cfg?: ModelProviderConfig) =>
    createConfiguredProviderModelResolver(cfg, provider, canonicalizeModelId);
  const modelConfig = modelId
    ? (facts.findRuntime ??= findModel(providerConfig))(modelId)
    : undefined;
  const authoredModelConfig =
    params.modelProvider?.endpointOverrides == null && modelId
      ? (facts.findAuthored ??= findModel(authoredProviderConfig))(modelId)
      : undefined;
  const endpointOverrides: ProviderRouteOverridePresence =
    params.modelProvider?.endpointOverrides ??
    ([
      authoredProviderConfig?.api,
      authoredProviderConfig?.baseUrl,
      authoredModelConfig?.api,
      authoredModelConfig?.baseUrl,
    ].some((value) => readStringParam(value) !== undefined)
      ? "present"
      : "none");
  const agentId = resolveAgentRuntimePolicyAgentId(params);
  const hasConfiguredProviderRequestParams = hasAuthoredProviderRequestParams({
    config: params.config,
    provider: params.provider,
    modelId: params.modelId,
    agentId,
  });
  const configuredModelProvider = providerConfig
    ? {
        api: modelConfig?.api ?? providerConfig.api,
        baseUrl: modelConfig?.baseUrl ?? providerConfig.baseUrl,
        azureApiVersion: readStringParam(
          modelConfig?.params?.azureApiVersion ?? providerConfig.params?.azureApiVersion,
        ),
        request: providerConfig.request,
        requestTransportOverrides:
          params.modelProvider?.requestTransportOverrides === "present"
            ? "present"
            : (facts.routeOverrides ??= createModelProviderRouteOverrideResolver({
                provider,
                authoredConfig: support.authoredConfig,
                canonicalizeModelId,
              }))(params.modelId),
      }
    : undefined;
  const requestTransportOverrides: ProviderRouteOverridePresence =
    params.modelProvider?.requestTransportOverrides === "present" ||
    configuredModelProvider?.requestTransportOverrides === "present" ||
    hasConfiguredProviderRequestParams
      ? "present"
      : "none";
  const modelProviderFacts = {
    api: params.modelProvider?.api ?? configuredModelProvider?.api,
    baseUrl: params.modelProvider?.baseUrl ?? configuredModelProvider?.baseUrl,
    azureApiVersion:
      params.modelProvider?.azureApiVersion ?? configuredModelProvider?.azureApiVersion,
    request: params.modelProvider?.request ?? configuredModelProvider?.request,
    preparedAuth: params.modelProvider?.preparedAuth,
    requestTransportOverrides,
    endpointOverrides,
  };
  const readPrimary = (input: Parameters<typeof resolveDefaultModelForAgent>[0]) => {
    const fact = support.defaults.get(agentId ?? "") ?? {
      model: resolveDefaultModelForAgent(input),
    };
    support.defaults.set(agentId ?? "", fact);
    return fact.model;
  };
  const runtimePolicy = params.modelProvider?.runtimePolicy
    ? params.modelProvider.runtimePolicy
    : params.preparedModelProvider
      ? undefined
      : resolveHarnessRouteRuntimePolicy({
          provider: params.provider,
          modelId: params.modelId,
          api: modelProviderFacts.api as ModelApi | undefined,
          baseUrl: modelProviderFacts.baseUrl,
          config: params.config,
          routeIntent: resolveModelRouteIntent({
            config: params.config,
            provider: params.provider,
            modelId: params.modelId,
            agentId,
            primaryModel: params.config
              ? readPrimary({
                  cfg: params.config,
                  agentId,
                  allowManifestNormalization: false,
                  allowPluginNormalization: false,
                })
              : undefined,
          }),
          requestTransportOverrides: modelProviderFacts.requestTransportOverrides,
        });
  const native = resolveNativeCommandAuthRoute({
    ...params,
    agentId,
    api: modelProviderFacts.api,
    baseUrl: modelProviderFacts.baseUrl,
  });
  const modelProvider = {
    ...(native?.supported ? { nativeCommandAuth: { runtimeId: native.runtimeId } } : {}),
    ...modelProviderFacts,
    runtimePolicy,
  };
  return {
    provider: params.provider,
    modelId: params.modelId,
    modelProvider,
    requestedRuntime: params.requestedRuntime,
    ...(params.providerOwnership
      ? {
          providerOwnerStatus: params.providerOwnership.status,
          providerOwnerPluginIds:
            params.providerOwnership.status === "unowned" ? [] : params.providerOwnership.pluginIds,
        }
      : {}),
  };
}

function resolveHarnessRouteRuntimePolicy(
  params: Parameters<typeof resolveProviderModelRoutes>[0],
): ProviderModelRouteRuntimePolicy | undefined {
  const resolution = resolveProviderModelRoutes(params);
  if (resolution?.kind !== "routes") {
    return undefined;
  }
  const policies = resolution.routes.map((route) => route.runtimePolicy);
  const first = policies[0];
  if (!first || policies.some((policy) => !policy)) {
    return undefined;
  }
  return {
    compatibleIds: (first.compatibleIds ?? []).filter(
      (id, index, ids) =>
        ids.indexOf(id) === index &&
        policies.every((policy) => policy?.compatibleIds?.includes(id)),
    ),
  };
}

export function resolveAutoAgentHarnessId(
  params: {
    provider: string;
    modelId?: string;
    config?: OpenClawConfig;
    modelProvider?: AgentHarnessSupportContext["modelProvider"];
    preparedModelProvider?: boolean;
    mode?: "execution" | "projection";
  } & AgentRuntimePolicyScope,
): string | undefined {
  return resolveAutoAgentHarnessSelection(
    listRegisteredAgentHarnesses().map(({ harness }) => harness),
    params.provider,
    () => buildAgentHarnessSupportContext({ ...params, requestedRuntime: "auto" }),
    params.mode !== "execution",
  ).selected?.id;
}

export function resolveAutoAgentHarnessSelection(
  harnesses: readonly AgentHarnessImplementation[],
  provider: string,
  createSupportContext: () => AgentHarnessSupportContext,
  projection = false,
) {
  const hintedCandidates = harnesses.map((harness) => ({
    harness,
    support: resolveAgentHarnessAutoSelectionHint({ harness, provider }),
  }));
  let supportContext: AgentHarnessSupportContext | undefined;
  const candidates = hintedCandidates.map(({ harness, support }) => ({
    harness,
    support:
      support ??
      resolveAgentHarnessSupport(harness, (supportContext ??= createSupportContext()), projection),
  }));
  const selected = candidates.filter(isSupportedHarness).toSorted((left, right) => {
    const priorityDelta = (right.support.priority ?? 0) - (left.support.priority ?? 0);
    return priorityDelta !== 0 ? priorityDelta : left.harness.id.localeCompare(right.harness.id);
  })[0]?.harness;
  return { candidates, selected };
}

function isSupportedHarness(entry: {
  harness: AgentHarnessImplementation;
  support: AgentHarnessSupport;
}): entry is {
  harness: AgentHarnessImplementation;
  support: AgentHarnessSupport & { supported: true };
} {
  return entry.support.supported;
}

export function assertPluginHarnessConversationToolPolicySupport(
  harness: AgentHarnessImplementation,
  restricted: boolean,
  describeBlock?: () => { tool?: string; subagent: boolean },
): void {
  if (
    harness.id !== "openclaw" &&
    restricted &&
    harness.conversationToolPolicySupport !== "exact"
  ) {
    const block = describeBlock?.();
    const tool = block?.tool;
    const allowTool = tool ? ` or allow \`${tool}\`` : "";
    const named = block?.subagent
      ? `${harness.label} can't run as a subagent with a restricted tool policy${tool ? `: it cannot block \`${tool}\`` : ""}. Use the embedded runtime${allowTool}.`
      : tool
        ? `${harness.label} cannot block \`${tool}\`, which this chat's tool policy denies. Use the embedded runtime${allowTool}.`
        : undefined;
    throw new AgentHarnessToolPolicyError(
      named ??
        `${harness.label} cannot enforce this conversation's tool policy. Use the embedded runtime or ask in the main conversation.`,
      harness.label,
      named,
    );
  }
}

export function resolveSharedNativeLoginRoute(params: {
  harness: AgentHarnessImplementation;
  provider: string;
  modelId?: string;
  config?: OpenClawConfig;
  agentId?: string;
}): AgentHarnessSupportContext["modelProvider"] | undefined {
  const { harness, provider } = params;
  if (
    harness.authBootstrap !== "harness" ||
    !harness.modelCatalogProviderIds?.some(
      (id) => normalizeProviderId(id) === normalizeProviderId(provider),
    ) ||
    resolveAgentHarnessAutoSelectionHint({ harness, provider }) === undefined
  ) {
    return undefined;
  }
  const context = buildAgentHarnessSupportContext({
    config: params.config,
    agentId: params.agentId,
    provider,
    modelId: params.modelId,
    requestedRuntime: harness.id,
    modelProvider: { preparedAuth: { source: "harness" } },
  });
  return context.modelProvider?.runtimePolicy?.compatibleIds?.includes(harness.id) &&
    harness.supports(context).supported
    ? context.modelProvider
    : undefined;
}
