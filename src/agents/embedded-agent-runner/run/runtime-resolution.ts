import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveThinkingSelectionForModel, type ThinkLevel } from "../../../auto-reply/thinking.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import type { PluginMetadataSnapshot } from "../../../plugins/plugin-metadata-snapshot.types.js";
import type { ProviderRuntimeModel } from "../../../plugins/provider-runtime-model.types.js";
import { resolveRunModelFallbacksOverride } from "../../agent-scope.js";
import { DEFAULT_PROVIDER } from "../../defaults.js";
import type { AgentHarnessPluginSelection } from "../../harness/runtime-plugin-load-plan.js";
import { resolveModelCandidateChain } from "../../model-fallback-candidates.js";
import type { PreparedCandidateModelProfile } from "../../model-profile.types.js";
import {
  buildModelAliasIndex,
  NO_MODEL_CONFIGURED_MESSAGE,
  resolveDefaultModelForAgent,
  resolveModelRefFromString,
} from "../../model-selection.js";
import {
  resolveConfiguredThinkingDefault,
  resolveThinkingDefault,
} from "../../model-thinking-default.js";
import { OPENAI_PROVIDER_ID } from "../../openai-routing.js";
import type { PreparedModelRuntimeInput } from "../../prepared-model-runtime.types.js";
import type { AgentRuntimePlan } from "../../runtime-plan/types.js";
import type { RunEmbeddedAgentParamsWithSessionFile } from "./internal-params.js";
import type { RunEmbeddedAgentParams } from "./params.js";

export const CODEX_HARNESS_ID = "codex";
const OPENAI_RESPONSES_API = "openai-responses";
const OPENAI_CODEX_RESPONSES_API = "openai-chatgpt-responses";

export function resolveEmbeddedRuntimePluginPreparation(
  run: RunEmbeddedAgentParamsWithSessionFile,
): Pick<PreparedModelRuntimeInput, "loadRuntimePlugins" | "runtimePluginPurpose"> {
  if (run.preparedModelRuntimeMode !== "isolated-read-only") {
    return {};
  }
  // Prompt-only probes need only their selected inference owners.
  return {
    loadRuntimePlugins: true,
    ...(run.sessionPersistence === "detached" &&
    run.disableTools === true &&
    (run.modelRun === true || run.promptMode === "none")
      ? { runtimePluginPurpose: "isolated-completion" }
      : {}),
  };
}

export function resolveEmbeddedRuntimePluginSelections(input: {
  run: RunEmbeddedAgentParamsWithSessionFile;
  config: OpenClawConfig;
  agentId: string;
  manifestPlugins: PluginMetadataSnapshot;
  requestedModel: ReturnType<typeof resolveInitialEmbeddedRunModel>;
}): AgentHarnessPluginSelection[] {
  const { run, config, agentId, manifestPlugins, requestedModel } = input;
  const explicitHarness = run.agentHarnessId ?? run.agentHarnessRuntimeOverride;
  const requestedHarness = explicitHarness ?? run.agentHarnessRuntimePreparationHint;
  return resolveModelCandidateChain({
    cfg: config,
    agentId,
    manifestPlugins,
    provider: requestedModel.provider,
    model: requestedModel.modelId,
    requestedRouteResolution: run.requestedRouteResolution,
    fallbacksOverride:
      run.modelFallbacksOverride ??
      resolveRunModelFallbacksOverride({ cfg: config, agentId, sessionKey: run.sessionKey }),
  }).map((candidate, index): AgentHarnessPluginSelection =>
    Object.assign(
      { provider: candidate.provider, modelId: candidate.model },
      // Preparation hints apply only to the requested route; fallbacks resolve their own policy.
      requestedHarness && (index === 0 || explicitHarness) ? { runtime: requestedHarness } : {},
      { agentId },
    ),
  );
}

export function resolveAttemptTrajectoryAttribution(params: {
  model: { api?: string; provider?: string };
  modelId: string;
  provider: string;
  runtimePlan: {
    auth?: Pick<AgentRuntimePlan["auth"], "authProfileProviderForAuth">;
    observability?: Pick<AgentRuntimePlan["observability"], "harnessId">;
  };
}): { modelApi?: string; modelId: string; provider: string } {
  const authProfileProvider = normalizeLowercaseStringOrEmpty(
    params.runtimePlan.auth?.authProfileProviderForAuth,
  );
  const harnessId = normalizeLowercaseStringOrEmpty(params.runtimePlan.observability?.harnessId);
  if (
    harnessId === CODEX_HARNESS_ID &&
    authProfileProvider !== OPENAI_PROVIDER_ID &&
    normalizeLowercaseStringOrEmpty(params.model.provider) === OPENAI_PROVIDER_ID &&
    normalizeLowercaseStringOrEmpty(params.model.api) === OPENAI_RESPONSES_API
  ) {
    return {
      modelApi: OPENAI_CODEX_RESPONSES_API,
      modelId: params.modelId,
      provider: OPENAI_PROVIDER_ID,
    };
  }
  return {
    ...(params.model.api ? { modelApi: params.model.api } : {}),
    modelId: params.modelId,
    provider: params.provider,
  };
}

export function resolveInitialThinkLevel(params: {
  requested?: ThinkLevel;
  config?: RunEmbeddedAgentParams["config"];
  agentId?: string;
  provider: string;
  modelId: string;
  model: Partial<
    Pick<
      ProviderRuntimeModel,
      "api" | "baseUrl" | "compat" | "id" | "params" | "reasoning" | "thinkingLevelMap"
    >
  >;
  agentRuntime?: string;
  preparedModelProfile?: PreparedCandidateModelProfile;
}): ThinkLevel {
  if (params.requested) {
    return params.requested;
  }
  const profile = params.preparedModelProfile?.modelProfile.resolved;
  const hasProfileDefault =
    profile?.common?.behavior?.chat?.defaults?.reasoning?.level !== undefined;
  const identity = { provider: params.provider, model: params.modelId };
  const defaults = { ...identity, cfg: params.config ?? {}, agentId: params.agentId };
  const resolveLegacyDefault = () =>
    resolveThinkingDefault({
      ...defaults,
      catalog: [
        { provider: params.provider, id: params.modelId, reasoning: params.model.reasoning },
      ],
    });
  if (!hasProfileDefault) {
    return resolveLegacyDefault();
  }
  const configured = resolveConfiguredThinkingDefault(defaults);
  if (configured !== undefined) {
    return configured;
  }
  const thinking = resolveThinkingSelectionForModel({
    ...identity,
    agentRuntime: params.agentRuntime,
    preparedModelProfile: params.preparedModelProfile,
    catalogResolver: () => ({
      provider: params.provider,
      id: params.model.id ?? params.modelId,
      api: params.model.api,
      baseUrl: params.model.baseUrl,
      compat: params.model.compat,
      params: params.model.params,
      reasoning: params.model.reasoning,
      thinkingLevelMap: params.model.thinkingLevelMap,
    }),
  });
  // A standalone attempt uses the opted-in default at this route's supported level.
  // A declined profile keeps the synthetic-row default, which the wire row can change.
  return thinking.requestedProfileDefault ? thinking.level : resolveLegacyDefault();
}

/** Marks only request parameters that OpenClaw applies to provider egress. */
export function resolveRequestStreamTransportOverrides(
  streamParams: RunEmbeddedAgentParams["streamParams"],
): "present" | undefined {
  return streamParams && Object.keys(streamParams).length > 0 ? "present" : undefined;
}

export function resolveInitialEmbeddedRunModel(params: {
  config: RunEmbeddedAgentParams["config"];
  agentId?: string;
  provider?: string;
  model?: string;
}): { provider: string; modelId: string } {
  // Preliminary route identification stays static; prepared metadata owns
  // plugin and workspace normalization once the runtime context exists.
  const resolutionContext = {
    cfg: params.config ?? {},
    agentId: params.agentId,
    allowManifestNormalization: false,
    allowPluginNormalization: false,
  } as const;
  const configuredDefault = resolveDefaultModelForAgent(resolutionContext);
  const explicitProvider = normalizeOptionalString(params.provider);
  const explicitModel = normalizeOptionalString(params.model);
  const defaultProvider = configuredDefault?.provider || DEFAULT_PROVIDER;

  if (explicitProvider && explicitModel) {
    return { provider: explicitProvider, modelId: explicitModel };
  }

  if (explicitModel) {
    const aliasIndex = buildModelAliasIndex({
      ...resolutionContext,
      defaultProvider,
    });
    const resolved = resolveModelRefFromString({
      ...resolutionContext,
      raw: explicitModel,
      defaultProvider,
      aliasIndex,
    });
    return {
      provider: resolved?.ref.provider ?? defaultProvider,
      modelId: resolved?.ref.model ?? explicitModel,
    };
  }

  if (!configuredDefault) {
    throw new Error(NO_MODEL_CONFIGURED_MESSAGE);
  }
  return {
    provider: explicitProvider ?? configuredDefault.provider,
    modelId: configuredDefault.model,
  };
}
