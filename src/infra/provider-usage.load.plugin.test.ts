import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as ProviderRuntime from "../plugins/provider-runtime.js";
import { restoreMocksAndGlobals } from "../test-utils/mock-cleanup.js";
import { loadProviderUsageSummary } from "./provider-usage.load.js";
import type { ProviderUsageSnapshot } from "./provider-usage.types.js";

const mocks = vi.hoisted(() => {
  const dispatcher = { dispatch: () => true };
  const fetch = vi.fn();
  return {
    resolve: vi.fn<typeof ProviderRuntime.resolveProviderUsageSnapshotWithPlugin>(),
    dispatcher,
    proxyAgent: vi.fn(() => dispatcher),
    runtime: vi.fn(() => ({ FormData: globalThis.FormData, fetch })),
    fetch,
  };
});

vi.mock("../config/config.js", () => ({
  getRuntimeConfig: () => ({}),
}));

// mock-isolation: Capture proxy dispatch without opening real network connections.
vi.mock("./net/undici-runtime.js", () => ({
  createHttp1EnvHttpProxyAgent: mocks.proxyAgent,
  loadUndiciRuntimeDeps: mocks.runtime,
}));

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderUsageSnapshotWithPlugin: mocks.resolve,
}));

const usageNow = Date.UTC(2026, 0, 7);
const snapshot: ProviderUsageSnapshot = {
  provider: "openai",
  displayName: "OpenAI",
  windows: [{ label: "5h", usedPercent: 9 }],
};
const observed = { ...snapshot, updatedAt: usageNow };
const expected = {
  updatedAt: usageNow,
  providers: [{ ...observed, authProfileId: "openai:quota" }],
};
const env = { HTTP_PROXY: "", HTTPS_PROXY: "http://proxy.test:8080" };
const url = "https://chatgpt.com/backend-api/wham/usage";
const options = {
  auth: [
    { provider: "openai", token: "codex-token", accountId: "acc-1", authProfileId: "openai:quota" },
  ],
  env,
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(usageNow);
  mocks.resolve.mockResolvedValue(null);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("unexpected global fetch");
    }),
  );
});
afterEach(restoreMocksAndGlobals);

it("routes synthetic usage to the Codex hook with the original OpenAI account context", async () => {
  mocks.resolve.mockImplementationOnce(async () => {
    vi.spyOn(Date, "now").mockReturnValue(usageNow + 3_000);
    return snapshot;
  });
  const auth = { provider: "openai", token: "codex-app-server", authProfileId: "openai:work" };
  const result = await loadProviderUsageSummary({
    env: {},
    auth: [{ ...auth, hookProvider: "codex" }],
  });
  expect(result).toEqual({
    updatedAt: usageNow,
    providers: [{ ...snapshot, updatedAt: usageNow + 3_000, authProfileId: "openai:work" }],
  });
  expect(mocks.resolve.mock.calls).toMatchObject([[{ provider: "codex", context: auth }]]);
});

it("passes a saved account's original provider and token endpoint to the usage hook", async () => {
  const tokenEndpoint = "https://account.minimaxi.com/oauth2/token";
  await loadProviderUsageSummary({
    auth: [{ provider: "minimax", token: "fixture", authProfileId: "saved" }],
    requiredAuthProfileId: "saved",
    authStore: {
      version: 1,
      profiles: {
        saved: {
          type: "oauth",
          provider: "minimax-portal",
          access: "fixture",
          refresh: "fixture-refresh",
          expires: Date.now() + 60_000,
          tokenEndpoint,
        },
      },
    },
    env: {},
  });
  expect(mocks.resolve.mock.calls[0]?.[0].context).toMatchObject({
    authProfileProvider: "minimax-portal",
    authProfileTokenEndpoint: tokenEndpoint,
  });
});

it("keeps an independent provider fallback separate from the requested account", async () => {
  const fallback = { ...snapshot, usageSource: "provider" as const };
  mocks.resolve.mockResolvedValueOnce(fallback);
  const result = await loadProviderUsageSummary({ ...options, env: {} });
  expect(result.providers).toEqual([{ ...fallback, updatedAt: usageNow }]);
  expect(result.providers[0]?.authProfileId).toBeUndefined();
});

it("requests a proxy balance separately when the account hook declines", async () => {
  const authProfileId = "openrouter:work";
  const request = { auth: { mode: "authorization-bearer" as const, token: "proxy-key" } };
  const fallback = {
    ...snapshot,
    provider: "openrouter",
    displayName: "OpenRouter",
    usageSource: "provider" as const,
  };
  const selection = {
    auth: [{ provider: "openrouter", token: "saved-key", authProfileId }],
    requiredAuthProfileId: authProfileId,
    config: {
      models: { providers: { openrouter: { baseUrl: "https://proxy.test", request, models: [] } } },
    },
    env: {},
  };
  await loadProviderUsageSummary(selection);
  expect(mocks.resolve).toHaveBeenCalledTimes(1);
  await loadProviderUsageSummary({ ...selection, config: {}, allowProviderScopedUsage: true });
  expect(mocks.resolve).toHaveBeenCalledTimes(2);
  mocks.resolve.mockClear().mockResolvedValueOnce(null).mockResolvedValueOnce(fallback);
  const result = await loadProviderUsageSummary({ ...selection, allowProviderScopedUsage: true });
  expect(mocks.resolve.mock.calls.map(([{ context }]) => context.requiredAuthProfileId)).toEqual([
    authProfileId,
    undefined,
  ]);
  expect(result.providers[0]).toMatchObject({ usageSource: "provider" });
  expect(result.providers[0]?.authProfileId).toBeUndefined();
  mocks.resolve.mockResolvedValueOnce(null).mockResolvedValueOnce(snapshot);
  const unattributed = await loadProviderUsageSummary({
    ...selection,
    allowProviderScopedUsage: true,
  });
  expect(unattributed.providers).toMatchObject([{ windows: [], error: "Unsupported provider" }]);
});

it("routes plugin fetch through the configured proxy", async () => {
  mocks.fetch.mockResolvedValueOnce(new Response("{}"));
  mocks.resolve.mockImplementationOnce(async ({ context }) => {
    await context.fetchFn(url);
    return snapshot;
  });
  expect(await loadProviderUsageSummary(options)).toEqual(expected);
  expect(mocks.proxyAgent.mock.calls).toEqual([
    [{ httpsProxy: "http://proxy.test:8080" }, undefined, env],
  ]);
  expect(mocks.fetch.mock.calls).toMatchObject([[url, { dispatcher: mocks.dispatcher }]]);
});
