import { isDeepStrictEqual } from "node:util";
import { resolveAgentDir } from "../../agents/agent-scope.js";
import { withOfflineAccountPreparation } from "../../agents/auth-profiles/offline-credential-access.js";
import { assertAuthProfileStoreAgentOwner } from "../../agents/auth-profiles/sqlite.js";
import { getRuntimeConfigSourceSnapshot } from "../../config/config.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type {
  MemoryEmbeddingProviderAdapter,
  MemoryEmbeddingProviderCreateOptions,
} from "../../plugins/registry-contribution-types.js";
import { describeSecretResolutionError } from "../../secrets/resolve-errors.js";
import { resolveAuthProfileSecretOwnerId } from "../../secrets/runtime-auth-profile-owner.js";
import { SecretSurfaceUnavailableError } from "../../secrets/runtime-degraded-state.js";
import { getActiveSecretsRuntimeConfigSnapshot } from "../../secrets/runtime-state.js";

/**
 * Prepare the selected agent's account-owned SecretRefs for one standalone local
 * capability run that uses a published auth store.
 */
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

/** Compile one remote client without publishing an auth store. The adapter owns
 * endpoint and header precedence; model auth owns profile selection. */
export async function createOfflineMemoryEmbeddingProvider(
  agentId: string,
  adapter: MemoryEmbeddingProviderAdapter,
  options: MemoryEmbeddingProviderCreateOptions,
) {
  if (getActiveSecretsRuntimeConfigSnapshot()) {
    return await adapter.create(options);
  }
  const agentDir = resolveAgentDir(options.config, agentId);
  if (agentDir !== options.agentDir) {
    throw new Error("The embedding provider does not belong to the selected agent.");
  }
  const provider = adapter.authProviderId ?? options.provider ?? adapter.id;
  return await withOfflineAccountPreparation(
    agentDir,
    provider,
    async (profileId, profile) => {
      try {
        assertAuthProfileStoreAgentOwner(agentDir, agentId);
        const { findPersistedAuthProfileCredentialAsync } =
          await import("../../agents/auth-profiles/store-runtime.js");
        const source = await findPersistedAuthProfileCredentialAsync({ agentDir, profileId });
        if (!source || !isDeepStrictEqual(source, profile)) {
          return undefined;
        }
        const { prepareSecretsRuntimeSnapshot } = await import("../../secrets/runtime.js");
        const snapshot = await prepareSecretsRuntimeSnapshot({
          config: getRuntimeConfigSourceSnapshot() ?? options.config,
          agentDirs: [agentDir],
          includeConfigRefs: false,
          loadAuthStore: () => ({ version: 1, profiles: { [profileId]: source } }),
          allowUnavailableSecretOwners: true,
        });
        const unavailable = snapshot.degradedOwners?.[0];
        if (unavailable) {
          throw new SecretSurfaceUnavailableError(unavailable);
        }
        return snapshot.authStores[0]?.store.profiles[profileId];
      } catch (error) {
        // Rotation treats other error types as candidate misses. Never send a
        // different account or stale inline bytes after a selected ref fails.
        if (error instanceof SecretSurfaceUnavailableError) {
          throw error;
        }
        throw new SecretSurfaceUnavailableError({
          ownerKind: "account",
          ownerId: resolveAuthProfileSecretOwnerId({ agentDir, profileId }),
          state: "unavailable",
          paths: [],
          refKeys: [],
          reason: describeSecretResolutionError(error) ?? "offline account preparation failed",
        });
      }
    },
    () => adapter.create(options),
  );
}
