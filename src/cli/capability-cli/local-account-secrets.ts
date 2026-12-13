import { resolveAgentDir } from "../../agents/agent-scope.js";
import { assertAuthProfileStoreAgentOwner } from "../../agents/auth-profiles/sqlite.js";
import { getRuntimeConfigSourceSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../../secrets/runtime-state.js";

export async function prepareLocalCapabilityAccountSecrets(params: {
  cfg: OpenClawConfig;
  agentId: string;
}): Promise<void> {
  const agentDir = resolveAgentDir(params.cfg, params.agentId);
  assertAuthProfileStoreAgentOwner(agentDir, params.agentId);
  if (getActiveSecretsRuntimeConfigSnapshot()) {
    return;
  }

  const secretsRuntime = await import("../../secrets/runtime.js");
  const snapshot = await secretsRuntime.prepareSecretsRuntimeSnapshot({
    config: getRuntimeConfigSourceSnapshot() ?? params.cfg,
    assignmentConfig: params.cfg,
    agentDirs: [agentDir],
    includeConfigRefs: false,
    allowUnavailableSecretOwners: true,
  });
  secretsRuntime.activateSecretsRuntimeSnapshot(snapshot);
}
