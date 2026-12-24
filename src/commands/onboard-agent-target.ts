import { isDeepStrictEqual } from "node:util";
import {
  listAgentEntries,
  resolveAgentDir,
  resolveAgentWorkspaceDir,
  resolveMutableAgentEntry,
  resolveSoleAgentId,
  toAgentEntriesRecord,
} from "../agents/agent-scope-config.js";
import { tryResolveLegacyCompatibilityAgentId } from "../config/legacy.default-agent-owner.js";
import {
  normalizeAgentModelMapForConfig,
  normalizeAgentModelRefForConfig,
  resolveAgentModelFallbackValues,
  toAgentModelListLike,
} from "../config/model-input.js";
import type { OptionalBootstrapFileName } from "../config/types.agent-defaults.js";
import type { AgentEntryConfig } from "../config/types.agents.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { formatErrorMessage } from "../infra/errors.js";
import { applyPrimaryModel } from "../plugins/provider-model-primary.js";
import { normalizeAgentId } from "../routing/session-key.js";
import type { RuntimeEnv } from "../runtime.js";
import { shortenHomePath } from "../utils.js";
import { ensureWorkspaceAndSessions } from "./onboard-helpers.js";

export type OnboardingAgentTarget = ReturnType<typeof resolveOnboardingAgentTarget>;

function splitAgentModelDefaults<
  T extends Pick<AgentEntryConfig, "model" | "utilityModel" | "models" | "modelPolicy">,
>({
  model,
  utilityModel,
  models,
  modelPolicy,
  ...rest
}: T): {
  rest: Omit<T, "model" | "utilityModel" | "models" | "modelPolicy">;
  modelDefaults: Partial<Pick<T, "model" | "utilityModel" | "models" | "modelPolicy">>;
} {
  return {
    rest,
    modelDefaults: {
      ...(model !== undefined ? { model } : {}),
      ...(utilityModel !== undefined ? { utilityModel } : {}),
      ...(models !== undefined ? { models } : {}),
      ...(modelPolicy !== undefined ? { modelPolicy } : {}),
    },
  };
}

export function resolveOnboardingAgentTarget(config: OpenClawConfig, explicitAgentId?: string) {
  const agentId = normalizeAgentId(
    explicitAgentId ?? tryResolveLegacyCompatibilityAgentId(config) ?? resolveSoleAgentId(config),
  );
  return {
    agentId,
    agentDir: resolveAgentDir(config, agentId),
    workspaceDir: resolveAgentWorkspaceDir(config, agentId),
  };
}

export function resolveSystemAgentOnboardingTarget(config: OpenClawConfig): OnboardingAgentTarget {
  return resolveOnboardingAgentTarget(config, config.agents?.defaults?.systemAgent?.agentId);
}

export function resolveOnboardingSetupTarget(
  config: OpenClawConfig,
  pendingAgent?: { name: string; workspaceDir: string },
): OnboardingAgentTarget {
  if (config.agents?.ownership === "explicit") {
    return resolveSystemAgentOnboardingTarget(config);
  }
  if (pendingAgent) {
    return {
      ...resolveOnboardingAgentTarget(config, pendingAgent.name),
      workspaceDir: pendingAgent.workspaceDir,
    };
  }
  return resolveOnboardingAgentTarget(config);
}

export async function ensureOnboardingAgentWorkspace(
  target: OnboardingAgentTarget,
  runtime: RuntimeEnv,
  options?: {
    skipBootstrap?: boolean;
    skipOptionalBootstrapFiles?: OptionalBootstrapFileName[];
  },
): Promise<{ bootstrapPending: boolean }> {
  try {
    return await ensureWorkspaceAndSessions(target.workspaceDir, runtime, {
      ...options,
      agentId: target.agentId,
    });
  } catch (error) {
    throw new Error(
      `Workspace provisioning for agent "${target.agentId}" at ${shortenHomePath(target.workspaceDir)} failed: ${formatErrorMessage(error)}`,
      { cause: error },
    );
  }
}

function replaceOnboardingAgentEntry(
  config: OpenClawConfig,
  updated: OpenClawConfig,
  target: OnboardingAgentTarget,
  nextEntry: AgentEntryConfig,
): OpenClawConfig {
  const entries = listAgentEntries(config);
  const index = entries.findIndex((entry) => normalizeAgentId(entry.id) === target.agentId);
  const nextEntries = [...entries];
  const replacement = { id: index >= 0 ? entries[index]!.id : target.agentId, ...nextEntry };
  if (index >= 0) {
    nextEntries[index] = replacement;
  } else {
    nextEntries.push(replacement);
  }
  return {
    ...updated,
    agents: {
      ...config.agents,
      entries: toAgentEntriesRecord(nextEntries),
    },
  };
}

export function applyOnboardingWorkspace(
  config: OpenClawConfig,
  target: OnboardingAgentTarget,
  workspace: string,
): OpenClawConfig {
  const entry = resolveMutableAgentEntry(config, target.agentId);
  if (entry?.workspace !== undefined || (config.agents?.ownership === "explicit" && entry)) {
    return replaceOnboardingAgentEntry(config, config, target, { ...entry, workspace });
  }
  return {
    ...config,
    agents: {
      ...config.agents,
      defaults: { ...config.agents?.defaults, workspace },
    },
  };
}

export function applyOnboardingPrimaryModel(
  config: OpenClawConfig,
  target: OnboardingAgentTarget,
  model: string,
): OpenClawConfig {
  const entry = resolveMutableAgentEntry(config, target.agentId);
  if (entry?.model === undefined && config.agents?.ownership !== "explicit") {
    return applyPrimaryModel(config, model);
  }

  const primary = normalizeAgentModelRefForConfig(model);
  const fallbackValues = resolveAgentModelFallbackValues(entry?.model).map((fallback) =>
    normalizeAgentModelRefForConfig(fallback),
  );
  const models = normalizeAgentModelMapForConfig(entry?.models ?? {});
  return replaceOnboardingAgentEntry(config, config, target, {
    ...entry,
    model: {
      ...(fallbackValues.length > 0 ? { fallbacks: fallbackValues } : {}),
      primary,
    },
    models: {
      ...models,
      [primary]: models[primary] ?? {},
    },
  });
}

export function applyOnboardingUtilityModel(
  config: OpenClawConfig,
  target: OnboardingAgentTarget,
  model: string,
): OpenClawConfig {
  const primary = normalizeAgentModelRefForConfig(model);
  const entry = resolveMutableAgentEntry(config, target.agentId);
  const writesDefaults =
    entry?.utilityModel === undefined && config.agents?.ownership !== "explicit";
  const existing = writesDefaults ? config.agents?.defaults?.utilityModel : entry?.utilityModel;
  const utilityModel = typeof existing === "object" ? { ...existing, primary } : primary;
  if (writesDefaults) {
    return {
      ...config,
      agents: { ...config.agents, defaults: { ...config.agents?.defaults, utilityModel } },
    };
  }
  return replaceOnboardingAgentEntry(config, config, target, { ...entry, utilityModel });
}

export function prepareAgentModelDefaults(
  config: OpenClawConfig,
  target: OnboardingAgentTarget,
): OpenClawConfig {
  const entry = resolveMutableAgentEntry(config, target.agentId);
  const { model, ...modelDefaults } = splitAgentModelDefaults(entry ?? {}).modelDefaults;
  const { fallbacks, ...selection } = typeof model === "object" ? model : {};
  return {
    ...config,
    agents: {
      ...config.agents,
      defaults: {
        ...config.agents?.defaults,
        ...modelDefaults,
        ...(model !== undefined
          ? {
              model:
                typeof model === "string"
                  ? model
                  : {
                      ...selection,
                      ...(Object.hasOwn(model, "fallbacks")
                        ? {
                            fallbacks:
                              fallbacks === "inherit"
                                ? resolveAgentModelFallbackValues(config.agents?.defaults?.model)
                                : fallbacks,
                          }
                        : {}),
                    },
            }
          : {}),
      },
    },
  };
}

export function applyAgentModelDefaults(
  config: OpenClawConfig,
  target: OnboardingAgentTarget,
  mutate: (config: OpenClawConfig) => OpenClawConfig,
): OpenClawConfig {
  return projectAgentModelDefaults(
    config,
    target,
    mutate(prepareAgentModelDefaults(config, target)),
  );
}

export function projectAgentModelDefaults(
  config: OpenClawConfig,
  target: OnboardingAgentTarget,
  updated: OpenClawConfig,
): OpenClawConfig {
  const entry = resolveMutableAgentEntry(config, target.agentId);
  if (!entry && config.agents?.ownership !== "explicit") {
    return updated;
  }
  const updatedDefaults = updated.agents?.defaults;
  const originalDefaults = config.agents?.defaults;
  const agentModels =
    entry?.models !== undefined
      ? updatedDefaults?.models
      : Object.fromEntries(
          Object.entries(updatedDefaults?.models ?? {}).filter(
            ([modelRef, model]) =>
              !Object.hasOwn(originalDefaults?.models ?? {}, modelRef) ||
              !isDeepStrictEqual(model, originalDefaults?.models?.[modelRef]),
          ),
        );
  const hasAgentModel =
    entry?.model !== undefined ||
    !isDeepStrictEqual(
      toAgentModelListLike(updatedDefaults?.model),
      toAgentModelListLike(originalDefaults?.model),
    );
  const hasAgentModelPolicy =
    entry?.modelPolicy !== undefined ||
    !isDeepStrictEqual(updatedDefaults?.modelPolicy, originalDefaults?.modelPolicy);
  const hasAgentUtilityModel =
    entry?.utilityModel !== undefined ||
    updatedDefaults?.utilityModel !== originalDefaults?.utilityModel;
  const updatedModel = updatedDefaults?.model;
  const model =
    typeof entry?.model === "object" &&
    entry.model.fallbacks === "inherit" &&
    typeof updatedModel === "object" &&
    isDeepStrictEqual(
      updatedModel.fallbacks,
      resolveAgentModelFallbackValues(originalDefaults?.model),
    )
      ? { ...updatedModel, fallbacks: "inherit" as const }
      : updatedModel;
  const nextEntry = {
    ...splitAgentModelDefaults(entry ?? {}).rest,
    ...(hasAgentModel && model !== undefined ? { model } : {}),
    ...(agentModels && Object.keys(agentModels).length > 0 ? { models: agentModels } : {}),
    ...(hasAgentModelPolicy && updatedDefaults?.modelPolicy !== undefined
      ? { modelPolicy: updatedDefaults.modelPolicy }
      : {}),
    ...(hasAgentUtilityModel && updatedDefaults?.utilityModel !== undefined
      ? { utilityModel: updatedDefaults.utilityModel }
      : {}),
  };
  const baseConfig = {
    ...config,
    agents: {
      ...config.agents,
      ...(originalDefaults || updatedDefaults
        ? {
            defaults: {
              ...splitAgentModelDefaults(updatedDefaults ?? {}).rest,
              ...splitAgentModelDefaults(originalDefaults ?? {}).modelDefaults,
            },
          }
        : {}),
    },
  };
  return replaceOnboardingAgentEntry(baseConfig, updated, target, nextEntry);
}
