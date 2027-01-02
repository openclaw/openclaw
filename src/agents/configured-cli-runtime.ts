import type { OpenClawConfig } from "../config/types.openclaw.js";
import { collectNestedErrorCandidates } from "../infra/error-graph-internal.js";
import { SqliteSnapshotCleanupError } from "../infra/sqlite-lifecycle-errors.js";
import {
  resolveAgentConfig,
  resolveAgentDir,
  resolveAgentNativeModelPrimary,
} from "./agent-scope-config.js";
import { prepareSharedAuthStoreOwnership } from "./auth-profiles/path-resolve.async.js";
import { loadAuthProfileStoreForRuntimeAsync } from "./auth-profiles/store-runtime.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { resolveRunEntryCliRuntime } from "./embedded-agent-runner/run-entry-runtime.js";
import { resolveAgentHarnessPolicy } from "./harness/policy.js";
import { resolveLegacyInheritedAuthDir } from "./legacy-inherited-auth-dir.js";
import { splitTrailingAuthProfile } from "./model-ref-profile.js";
import { resolveSessionModelRef } from "./session-model-ref.js";
import { resolveConfiguredPrimaryModelForAgent } from "./utility-model.js";

async function loadSavedAuthStore(
  config: OpenClawConfig,
  agentId: string,
  env: NodeJS.ProcessEnv,
): Promise<AuthProfileStore | undefined> {
  try {
    await prepareSharedAuthStoreOwnership(env);
    return await loadAuthProfileStoreForRuntimeAsync(
      resolveAgentDir(config, agentId, env),
      {
        config,
        inheritedAuthDir: resolveLegacyInheritedAuthDir(config, env),
        readOnly: true,
        allowKeychainPrompt: false,
      },
      env,
    );
  } catch (error) {
    if (
      collectNestedErrorCandidates(error).some(
        (failure) => failure instanceof SqliteSnapshotCleanupError,
      )
    ) {
      throw error;
    }
    return undefined;
  }
}

export async function resolveConfiguredAgentCliRuntime(
  config: OpenClawConfig,
  agentId: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ harness: string; modelSource: string } | undefined> {
  if (resolveAgentConfig(config, agentId)?.runtime?.type === "acp") {
    return undefined;
  }
  const selected = resolveSessionModelRef(config, undefined, agentId);
  if (!selected) {
    return undefined;
  }
  const { provider, model } = selected;
  const primary = resolveConfiguredPrimaryModelForAgent({ cfg: config, agentId });
  const route = resolveRunEntryCliRuntime({
    config,
    agentId,
    provider,
    model,
    authProfileId: primary ? splitTrailingAuthProfile(primary).profile : undefined,
    preparedAuthStore: await loadSavedAuthStore(config, agentId, env),
    sessionRuntimeOverride: config.cloudWorkers?.requiredProfile
      ? resolveAgentHarnessPolicy({ config, agentId, provider, modelId: model }).runtime
      : undefined,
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
