import { resolveAgentDir } from "../../agents/agent-scope-config.js";
import { resolveApiKeyForProfile } from "../../agents/auth-profiles/oauth.js";
import { resolveAuthProfileOrder } from "../../agents/auth-profiles/order.js";
import {
  getPreparedRuntimeAuthProfileStoreSnapshot,
  getRuntimeAuthProfileStoreSnapshotRevision,
} from "../../agents/auth-profiles/store.js";
import type { AuthProfileStore } from "../../agents/auth-profiles/types.js";
import { resolveProviderEntryApiKeyProfileReference } from "../../agents/model-auth-provider-config.js";
import {
  assertRuntimeProviderSecretOwnerAvailable,
  resolveManagedSecretRefRuntimeProviderAuth,
} from "../../agents/model-auth-runtime-config.js";
import { resolveDirectProviderCredentialMode } from "../../agents/model-auth-runtime-shared.js";
import type { OpenClawConfig } from "../../config/types.js";
import { resolveTalkSessionAgentId } from "../../talk/agent-target.js";
import { readPreparedGatewayModelCatalogOwnerSnapshot } from "../server-model-catalog.js";

export async function resolveTalkModelApiKey(
  cfg: OpenClawConfig,
  provider: string,
  agentId?: string,
) {
  const ownerId = agentId ?? resolveTalkSessionAgentId(cfg);
  const agentDir = resolveAgentDir(cfg, ownerId);
  async function savedKey(store: AuthProfileStore) {
    for (const profileId of resolveAuthProfileOrder({
      cfg,
      provider,
      store,
      readinessMode: "read-only",
    })) {
      if (store.profiles[profileId]?.type !== "api_key") {
        continue;
      }
      const saved = await resolveApiKeyForProfile({ cfg, store, agentDir, profileId });
      if (saved?.apiKey) {
        return saved.apiKey;
      }
    }
    return undefined;
  }
  const prepared = getPreparedRuntimeAuthProfileStoreSnapshot(agentDir);
  const revision = getRuntimeAuthProfileStoreSnapshotRevision(agentDir);
  if (prepared) {
    const key = await savedKey(prepared);
    if (revision !== getRuntimeAuthProfileStoreSnapshotRevision(agentDir)) {
      return undefined;
    }
    if (key) {
      return key;
    }
  }
  const owner = await readPreparedGatewayModelCatalogOwnerSnapshot({
    agentId: ownerId,
    getConfig: () => cfg,
  });
  if (!owner || owner.agentId !== ownerId || !owner.isCurrent()) {
    return undefined;
  }
  const store = owner.authStore;
  if (!prepared || revision !== getRuntimeAuthProfileStoreSnapshotRevision(agentDir)) {
    const key = await savedKey(store);
    if (!owner.isCurrent()) {
      return undefined;
    }
    if (key) {
      return key;
    }
  }
  assertRuntimeProviderSecretOwnerAvailable({ cfg, provider });
  const managed = resolveManagedSecretRefRuntimeProviderAuth({ cfg, provider });
  if (managed) {
    return managed.mode === "api-key" ? managed.apiKey : undefined;
  }
  if (
    resolveDirectProviderCredentialMode({ cfg, provider, inferredMode: "api-key" }) !== "api-key"
  ) {
    return undefined;
  }
  const binding = resolveProviderEntryApiKeyProfileReference({ cfg, provider, store });
  return binding.kind === "literal" ? binding.apiKey : undefined;
}
