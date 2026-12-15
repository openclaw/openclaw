import {
  listModelRefsFromConfigValue,
  type ConfiguredModelRef,
} from "@openclaw/model-catalog-core/configured-model-refs";
import { parseModelCatalogRef } from "@openclaw/model-catalog-core/model-catalog-refs";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { isRecord } from "../utils.js";
import {
  OPENCLAW_AGENT_RUNTIME_ID,
  isDefaultAgentRuntimeId,
  normalizeOptionalAgentRuntimeId,
} from "./agent-runtime-id.js";
import { listAgentEntries, withAgentRosterFactsBatch } from "./agent-scope-config.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveModelRuntimePolicy } from "./model-runtime-policy.js";

function isSelectablePluginRuntime(runtime: string | undefined): runtime is string {
  return (
    Boolean(runtime) && !isDefaultAgentRuntimeId(runtime) && runtime !== OPENCLAW_AGENT_RUNTIME_ID
  );
}

export function resolveConfiguredModelHarnessRuntime(params: {
  config: OpenClawConfig;
  includeImplicitRuntimePreferences: boolean;
  modelRef: string;
  modelRefKind: ConfiguredModelRef["kind"];
  agentId?: string;
}): string | undefined {
  const parsed = parseModelCatalogRef(params.modelRef);
  if (!parsed) {
    return undefined;
  }
  const selection =
    params.modelRefKind === "selector" ? splitTrailingAuthProfile(params.modelRef) : undefined;
  const policyModel = selection?.profile ? parseModelCatalogRef(selection.model) : parsed;
  if (!policyModel) {
    return undefined;
  }
  const policyParams = {
    config: params.config,
    provider: parsed.provider,
    modelId: parsed.modelId,
    agentId: params.agentId,
  };
  const configured = resolveModelRuntimePolicy({
    ...policyParams,
    modelId: policyModel.modelId,
  });
  const policy = resolveAgentHarnessPolicy(policyParams, configured);
  if (!params.includeImplicitRuntimePreferences && policy.runtimeSource === "implicit") {
    return undefined;
  }
  const runtime = normalizeOptionalAgentRuntimeId(policy.runtime);
  return isSelectablePluginRuntime(runtime) ? runtime : undefined;
}

function pushConfiguredModelRuntimeIds(
  config: OpenClawConfig,
  runtimes: Set<string>,
  includeImplicitRuntimePreferences: boolean,
): void {
  const addRuntime = (value: unknown) => {
    const runtime = normalizeOptionalAgentRuntimeId(value);
    if (isSelectablePluginRuntime(runtime)) {
      runtimes.add(runtime);
    }
  };
  for (const providerConfig of Object.values(config.models?.providers ?? {})) {
    addRuntime(providerConfig?.agentRuntime?.id);
    for (const modelConfig of providerConfig?.models ?? []) {
      addRuntime(modelConfig?.agentRuntime?.id);
    }
  }
  const pushModelRefs = (
    modelRefs: string[],
    modelRefKind: ConfiguredModelRef["kind"],
    agentId?: string,
  ) => {
    for (const modelRef of modelRefs) {
      const runtime = resolveConfiguredModelHarnessRuntime({
        config,
        includeImplicitRuntimePreferences,
        modelRef,
        modelRefKind,
        agentId,
      });
      if (runtime) {
        runtimes.add(runtime);
      }
    }
  };
  const pushModelMap = (models: unknown, agentId?: string) => {
    if (!isRecord(models)) {
      return;
    }
    pushModelRefs(Object.keys(models), "literal", agentId);
    for (const entry of Object.values(models)) {
      if (!isRecord(entry)) {
        continue;
      }
      addRuntime(isRecord(entry.agentRuntime) ? entry.agentRuntime.id : undefined);
      for (const value of Array.isArray(entry.pickerRuntimes) ? entry.pickerRuntimes : []) {
        addRuntime(value);
      }
    }
  };

  const defaultsModel = config.agents?.defaults?.model;
  pushModelRefs(listModelRefsFromConfigValue(defaultsModel), "selector");
  pushModelMap(config.agents?.defaults?.models);

  for (const agent of listAgentEntries(config)) {
    if (!isRecord(agent)) {
      continue;
    }
    const agentId = typeof agent.id === "string" ? agent.id : undefined;
    pushModelRefs(listModelRefsFromConfigValue(agent.model ?? defaultsModel), "selector", agentId);
    pushModelMap(agent.models, agentId);
  }
}

export type ConfiguredAgentHarnessRuntimeOptions = {
  includeImplicitRuntimePreferences?: boolean;
};

export function collectConfiguredAgentHarnessRuntimes(
  config: OpenClawConfig,
  options: ConfiguredAgentHarnessRuntimeOptions = {},
): string[] {
  return withAgentRosterFactsBatch(config, () => {
    const runtimes = new Set<string>();
    const includeImplicitRuntimePreferences = options.includeImplicitRuntimePreferences ?? true;

    pushConfiguredModelRuntimeIds(config, runtimes, includeImplicitRuntimePreferences);

    // oxlint-disable-next-line unicorn/no-array-sort -- The Set spread is private to this runtime listing.
    return [...runtimes].sort((left, right) => left.localeCompare(right));
  });
}
