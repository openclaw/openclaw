import type {
  UsersPrefsGetParams,
  UsersPrefsGetResult,
} from "../../../packages/gateway-protocol/src/schema/users.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import {
  userPreferenceCacheKey,
  userPreferenceReads as reads,
  type UserPreferenceCacheEntry,
} from "./user-prefs-cache.ts";

export function loadUserPreferences(
  client: GatewayBrowserClient,
  profileId: string,
  params: UsersPrefsGetParams = {},
): Promise<UsersPrefsGetResult> {
  let cache = reads.get(client);
  if (!cache) {
    cache = new Map();
    reads.set(client, cache);
  }
  const key = userPreferenceCacheKey(profileId, params.keys);
  const cached = cache.get(key);
  if (cached) {
    return cached.promise;
  }
  const pending = client.request<UsersPrefsGetResult>("users.prefs.get", params);
  const entry: UserPreferenceCacheEntry = { promise: pending };
  cache.set(key, entry);
  const isCurrent = () => reads.get(client) === cache && cache.get(key) === entry;
  const retire = () => {
    if (isCurrent()) {
      cache.delete(key);
    }
  };
  void pending.then((result) => {
    if (result.status !== "ok") {
      retire();
      return;
    }
    if (isCurrent()) {
      entry.value = result;
    }
  }, retire);
  return pending;
}
