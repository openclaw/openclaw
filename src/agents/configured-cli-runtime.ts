import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveAgentConfig, resolveAgentNativeModelPrimary } from "./agent-scope-config.js";
import { resolveRunEntryCliRuntime } from "./embedded-agent-runner/run-entry-runtime.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveSessionModelRef } from "./session-model-ref.js";
import { resolveConfiguredPrimaryModelForAgent } from "./utility-model.js";

export function resolveConfiguredAgentCliRuntime(
  config: OpenClawConfig,
  agentId: string,
): { harness: string; modelSource: string } | undefined {
  if (resolveAgentConfig(config, agentId)?.runtime?.type === "acp") {
    return undefined;
  }
  const model = resolveSessionModelRef(config, undefined, agentId);
  if (!model) {
    return undefined;
  }
  const primary = resolveConfiguredPrimaryModelForAgent({ cfg: config, agentId });
  const route = resolveRunEntryCliRuntime({
    config,
    agentId,
    provider: model.provider,
    model: model.model,
    authProfileId: primary ? splitTrailingAuthProfile(primary).profile : undefined,
  });
  if (!route.useCliExecution) {
    return undefined;
  }
  return {
    harness: route.cliExecutionProvider,
    modelSource: resolveAgentNativeModelPrimary(config, agentId)
      ? `agents.entries.${agentId}.model`
      : "agents.defaults.model",
  };
}
