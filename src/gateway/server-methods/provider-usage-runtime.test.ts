import { afterEach, expect, it, vi } from "vitest";
import { resolveAuthProfileOrder, type AuthProfileStore } from "../../agents/auth-profiles.js";
import { resolveProviderAuths } from "../../infra/provider-usage.auth.js";
import {
  clearProviderUsageRuntimeSnapshot,
  getProviderUsageRuntimeSnapshot,
} from "./provider-usage-runtime.js";

// Keep provider OAuth I/O out of the fixture; exercise the real account ordering.
vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  resolveApiKeyForProfile: async ({
    profileId,
    store,
  }: {
    profileId: string;
    store: AuthProfileStore;
  }) => {
    const credential = store.profiles[profileId];
    return credential?.type === "oauth"
      ? { profileId, provider: credential.provider, apiKey: credential.access }
      : null;
  },
}));
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  listProviderUsagePluginDescriptors: () => [{ provider: "anthropic", displayName: "Anthropic" }],
  resolveProviderUsageAuthWithPlugin: ({
    context,
  }: {
    context: { resolveOAuthToken: () => Promise<unknown> };
  }) => context.resolveOAuthToken(),
}));

afterEach(clearProviderUsageRuntimeSnapshot);

it("keeps quota on the ordered account when inference rotates for one model", async () => {
  const first = "anthropic:first";
  const second = "anthropic:second";
  const account = {
    type: "oauth" as const,
    provider: "anthropic",
    refresh: "fixture-refresh",
    expires: Date.now() + 300_000,
  };
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      [first]: { ...account, access: "fixture-first" },
      [second]: { ...account, access: "fixture-second" },
    },
    order: { anthropic: [first, second] },
  };
  const config = { plugins: { enabled: false } };
  const before = await getProviderUsageRuntimeSnapshot({ config, store });
  const cooled = {
    ...store,
    usageStats: { [first]: { modelCooldowns: { a: Date.now() + 60_000 } } },
  };
  const after = await getProviderUsageRuntimeSnapshot({ config, store: cooled });
  const auth = await resolveProviderAuths({
    config,
    store: after.store,
    providers: after.providerIds,
    env: {},
  });
  expect.soft(auth[0]?.authProfileId).toBe(first);
  expect.soft(after.credentialKey).toBe(before.credentialKey);
  expect(
    resolveAuthProfileOrder({ cfg: config, store: cooled, provider: "anthropic", forModel: "a" }),
  ).toEqual([second, first]);
});
