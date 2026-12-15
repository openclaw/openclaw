import type { OpenClawConfig } from "../config/types.openclaw.js";
import { resolveRunEntryCliRuntime } from "./embedded-agent-runner/run-entry-runtime.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveSessionModelRef } from "./session-model-ref.js";
import { resolveConfiguredPrimaryModelForAgent } from "./utility-model.js";

export function resolveConfiguredAgentCliRuntime(
  config: OpenClawConfig,
  agentId: string,
): string | undefined {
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
  return route.useCliExecution ? route.cliExecutionProvider : undefined;
}
