import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveProviderEntryApiKeyProfileReference } from "../model-auth-provider-config.js";
import { resolveProviderIdForAuth } from "../provider-auth-aliases.js";
import { resolveExplicitAuthOrderSelection } from "./explicit-order.js";
import { overlayExternalAuthProfiles } from "./external-auth-runtime.js";
import { resolveAuthProfileOrder } from "./order.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "./store-runtime.js";
import type { AuthProfileStore } from "./types.js";

export function describeAuthProfileOrderExclusions(
  cfg: OpenClawConfig,
  store: AuthProfileStore,
  agentDir: string,
  profileIds: readonly string[],
): string | undefined {
  if (!cfg.auth?.order && !store.order) {
    return undefined;
  }
  const notices: string[] = [];
  for (const profileId of profileIds) {
    const provider = store.profiles[profileId]?.provider;
    if (!provider) {
      continue;
    }
    const { order, fromStore } = resolveExplicitAuthOrderSelection({
      storeOrder: store.order,
      configuredOrder: cfg.auth?.order,
      providerKey: provider,
      providerAuthKey: resolveProviderIdForAuth(provider, { config: cfg }),
    });
    if (!order || order.includes(profileId)) {
      continue;
    }
    const binding = resolveProviderEntryApiKeyProfileReference({ cfg, store, provider });
    if (binding.kind === "profile" && binding.profileId === profileId) {
      continue;
    }
    const effectiveStore = overlayExternalAuthProfiles(store, {
      config: cfg,
      agentDir,
      externalCliProviderIds: [provider],
      allowKeychainPrompt: false,
    });
    if (
      resolveAuthProfileOrder({
        cfg,
        store: effectiveStore,
        provider,
        readinessMode: "read-only",
      }).includes(profileId)
    ) {
      continue;
    }
    const setting = fromStore ? "the order for this agent" : "the order in your settings";
    notices.push(
      `${profileId} is outside your ${provider} profile order. Add it to ${setting} to use it automatically. Learn more at https://docs.openclaw.ai/concepts/model-failover#rotation-order`,
    );
  }
  return notices.length ? notices.join("\n") : undefined;
}

export async function describeSavedAuthProfileOrderExclusions(
  cfg: OpenClawConfig,
  agentDir: string,
  profileIds: readonly string[],
): Promise<string | undefined> {
  if (profileIds.length === 0) {
    return undefined;
  }
  const store = await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir);
  return describeAuthProfileOrderExclusions(cfg, store, agentDir, profileIds);
}
