import type {
  UsersPrefsGetResult,
  UsersPrefsSetParams,
  UsersPrefsSetResult,
} from "../../../packages/gateway-protocol/src/schema/users.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";

export type UserPreferenceCacheEntry = {
  promise: Promise<UsersPrefsGetResult>;
  value?: UsersPrefsGetResult;
};

export const userPreferenceReads = new WeakMap<
  GatewayBrowserClient,
  Map<string, UserPreferenceCacheEntry>
>();

export function userPreferenceCacheKey(profileId: string, keys?: readonly string[]): string {
  return JSON.stringify([profileId, keys ? keys.toSorted() : undefined]);
}

export function readCachedUserPreferences(
  client: GatewayBrowserClient,
  profileId: string,
  keys?: readonly string[],
): UsersPrefsGetResult | null {
  return (
    userPreferenceReads.get(client)?.get(userPreferenceCacheKey(profileId, keys))?.value ?? null
  );
}

export function invalidateUserPreferences(client: GatewayBrowserClient): void {
  userPreferenceReads.delete(client);
}

export async function saveUserPreferences(
  client: GatewayBrowserClient,
  params: UsersPrefsSetParams,
): Promise<UsersPrefsSetResult> {
  invalidateUserPreferences(client);
  try {
    return await client.request<UsersPrefsSetResult>("users.prefs.set", params);
  } finally {
    invalidateUserPreferences(client);
  }
}

export function seedUserPreferences(
  client: GatewayBrowserClient,
  profileId: string,
  keys: readonly string[],
  entries: Record<string, unknown>,
): void {
  const key = userPreferenceCacheKey(profileId, keys);
  const result: UsersPrefsGetResult = { status: "ok", entries };
  userPreferenceReads.set(
    client,
    new Map([[key, { promise: Promise.resolve(result), value: result }]]),
  );
}
