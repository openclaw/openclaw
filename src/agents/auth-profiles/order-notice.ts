import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveProviderEntryApiKeyProfileReference } from "../model-auth-provider-config.js";
import { resolveProviderIdForAuth } from "../provider-auth-aliases.js";
import { authProfilesLog } from "./constants.js";
import { resolveExplicitAuthOrderSelection } from "./explicit-order.js";
import { overlayExternalAuthProfiles } from "./external-auth-runtime.js";
import { isStoredCredentialCompatibleWithAuthProvider, resolveAuthProfileOrder } from "./order.js";
import { loadAuthProfileStoreWithoutExternalProfilesAsync } from "./store-runtime.js";
import type { AuthProfileCredential, AuthProfileStore } from "./types.js";

export async function describeAuthProfileOrderExclusions(params: {
  cfg: OpenClawConfig;
  agentDir: string;
  profiles: readonly { profileId: string; credential?: AuthProfileCredential }[];
  store?: AuthProfileStore;
  provider?: string;
}): Promise<string | undefined> {
  const { cfg, agentDir, profiles } = params;
  if (profiles.length === 0) {
    return undefined;
  }
  try {
    const persisted =
      params.store ?? (await loadAuthProfileStoreWithoutExternalProfilesAsync(agentDir));
    if (!cfg.auth?.order && !persisted.order) {
      return undefined;
    }
    const store = { ...persisted, profiles: { ...persisted.profiles } };
    for (const { profileId, credential } of profiles) {
      if (credential) {
        store.profiles[profileId] = credential;
      }
    }
    const routes = params.provider
      ? [params.provider]
      : new Set([...Object.keys(cfg.auth?.order ?? {}), ...Object.keys(store.order ?? {})]);
    const notices = new Set<string>();
    for (const provider of routes) {
      const { order, fromStore, orderKey } = resolveExplicitAuthOrderSelection({
        storeOrder: store.order,
        configuredOrder: cfg.auth?.order,
        providerKey: provider,
        providerAuthKey: resolveProviderIdForAuth(provider, { config: cfg }),
      });
      if (!order || orderKey === undefined) {
        continue;
      }
      const outsideOrder = profiles.filter(({ profileId }) => {
        const credential = store.profiles[profileId];
        return (
          !order.includes(profileId) &&
          credential &&
          isStoredCredentialCompatibleWithAuthProvider({ cfg, provider, credential })
        );
      });
      if (!outsideOrder.length) {
        continue;
      }
      const binding = resolveProviderEntryApiKeyProfileReference({ cfg, store, provider });
      const effective = resolveAuthProfileOrder({
        cfg,
        provider,
        readinessMode: "read-only",
        store: overlayExternalAuthProfiles(store, {
          config: cfg,
          agentDir,
          externalCliProviderIds: [provider],
          allowKeychainPrompt: false,
        }),
      });
      for (const { profileId } of outsideOrder) {
        if (
          effective.includes(profileId) ||
          (binding.kind === "profile" && binding.profileId === profileId)
        ) {
          continue;
        }
        const setting = fromStore ? "the order for this agent" : "the order in your settings";
        notices.add(
          `${profileId} is outside your ${orderKey} profile order. Add it to ${setting} to use it automatically. Learn more at https://docs.openclaw.ai/concepts/model-failover#rotation-order`,
        );
      }
    }
    return notices.size ? [...notices].join("\n") : undefined;
  } catch {
    authProfilesLog.warn("Could not check which accounts are in the provider’s order.");
    return undefined;
  }
}
