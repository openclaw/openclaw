import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveAgentDir, resolveDefaultAgentId } from "../../agents/agent-scope.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
  type AuthProfileStore,
} from "../../agents/auth-profiles.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { UsageSummary } from "../../infra/provider-usage.types.js";
import { resetPluginRuntimeStateForTest } from "../../plugins/runtime.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import type { GatewayClient } from "./types.js";

const mocks = vi.hoisted(() => ({
  ensureStore: vi.fn(),
  listDescriptors: vi.fn(),
  loadSummary: vi.fn(),
}));

vi.mock("../../agents/auth-profiles.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles.js")>()),
  ensureAuthProfileStoreAsync: mocks.ensureStore,
  externalCliDiscoveryForConfigStatus: vi.fn(() => undefined),
}));
vi.mock("../../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-runtime.js")>()),
  listProviderUsagePluginDescriptors: mocks.listDescriptors,
}));
// mock-isolation: Control usage refresh completion without querying real provider accounts.
vi.mock("../../infra/provider-usage.load.js", () => ({
  loadProviderUsageSummary: mocks.loadSummary,
}));

import {
  clearModelAuthStatusUsageCache,
  readProviderUsage,
} from "./models-auth-status-usage-cache.js";
import {
  fingerprintUsageProfile,
  getProviderUsageRuntimeSnapshot,
} from "./provider-usage-runtime.js";
import { invokeUsage, usageClient, usageReply } from "./usage.test-support.js";

const config: OpenClawConfig = { agents: { entries: { main: {} } } };
const statusClient = usageClient();
const refreshingCapableClient = {
  ...statusClient,
  connect: { ...statusClient.connect, caps: ["usage-refreshing"] },
};
const providerDescriptor = { provider: "openai", displayName: "OpenAI" };
const visibleProvider = { providers: [{ provider: "openai" }] };
const oauthProfile = {
  type: "oauth" as const,
  provider: "openai",
  refresh: "refresh-one",
  expires: 1_000_000,
};

function usageSummary(updatedAt: number, usedPercent: number): UsageSummary {
  return {
    updatedAt,
    providers: [{ ...providerDescriptor, windows: [{ label: "5h", usedPercent }], plan: "Plus" }],
  };
}

function createStore(
  profiles: Record<string, string> = { default: "access-one" },
): AuthProfileStore {
  return {
    version: 1,
    profiles: Object.fromEntries(
      Object.entries(profiles).map(([id, access]) => [`openai:${id}`, { ...oauthProfile, access }]),
    ),
  };
}

async function runUsageStatus(client: GatewayClient | null = null) {
  const [ok, payload] = usageReply(
    await invokeUsage("usage.status", {}, config, {
      client,
      context: { getRuntimeConfig: () => config },
    }),
  );
  expect(ok).toBe(true);
  return expectDefined(payload, "usage.status result");
}

function runCapableUsageStatus() {
  return runUsageStatus(refreshingCapableClient);
}

async function settledStatus(client: GatewayClient | null = refreshingCapableClient) {
  const scope = new AsyncWorkScope();
  try {
    return await scope.track(() => runUsageStatus(client));
  } finally {
    await scope.drain();
  }
}

describe("usage.status provider usage cache", () => {
  let now = 1_000;
  let store = createStore();

  function publishStore(next: AuthProfileStore) {
    store = next;
    const agentDir = resolveAgentDir(config, resolveDefaultAgentId(config));
    replaceRuntimeAuthProfileStoreSnapshots([{ agentDir, store }]);
  }

  beforeEach(() => {
    now = 1_000;
    store = createStore();
    vi.stubEnv("OPENAI_API_KEY", "");
    vi.spyOn(Date, "now").mockImplementation(() => now);
    vi.clearAllMocks();
    clearModelAuthStatusUsageCache();
    mocks.ensureStore.mockImplementation(() => store);
    mocks.listDescriptors.mockReturnValue([{ ...providerDescriptor, profileTypes: ["oauth"] }]);
    mocks.loadSummary.mockImplementation(async () =>
      usageSummary(now, mocks.loadSummary.mock.calls.length * 10),
    );
  });

  afterEach(() => {
    clearRuntimeAuthProfileStoreSnapshots();
    resetPluginRuntimeStateForTest();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function accountUsage(profileId: string, agentId = "main") {
    return usageReply(
      await invokeUsage("usage.account", { agentId, profileId }, config, {
        context: { getRuntimeConfig: () => config },
      }),
    );
  }

  it("reads each selected Google plan without inheriting or replacing the provider reading", async () => {
    const google = { provider: "google", displayName: "Google" };
    const plan = { ...oauthProfile, provider: "google", subscriptionType: "google-ai-ultra" };
    publishStore({
      version: 1,
      profiles: {
        "google:first": { ...plan, accountId: "one", access: "first" },
        "google:second": { ...plan, accountId: "two", access: "second" },
      },
    });
    mocks.listDescriptors.mockReturnValue([{ ...google, profileTypes: ["oauth"] }]);
    mocks.loadSummary.mockImplementation(async ({ requiredAuthProfileId: id }) => ({
      updatedAt: now,
      providers: [
        {
          ...google,
          authProfileId: id ?? "google:first",
          accountEmail: "fixture@example.com",
          updatedAt: now - 60_000,
          windows: [
            {
              label: "Monthly allowance",
              usedPercent: id === "google:second" ? 13 : id ? 74 : 100,
            },
          ],
        },
      ],
    }));
    const cached = await runUsageStatus();
    expect(cached).toMatchObject({ providers: [{ windows: [{ usedPercent: 100 }] }] });
    for (const [profileId, usedPercent] of [
      ["google:second", 13],
      ["google:first", 74],
    ] as const) {
      const [ok, payload] = await accountUsage(profileId);
      expect(ok).toBe(true);
      expect(mocks.loadSummary).toHaveBeenLastCalledWith(
        expect.objectContaining({
          agentDir: resolveAgentDir(config, "main"),
          authStore: store,
          providers: ["google"],
          requiredAuthProfileId: profileId,
        }),
      );
      expect(payload).toEqual({
        updatedAt: now,
        providers: [
          {
            ...google,
            windows: [{ label: "Monthly allowance", usedPercent }],
            updatedAt: now - 60_000,
          },
        ],
      });
    }
    expect(await runUsageStatus()).toEqual(cached);
    expect(mocks.loadSummary).toHaveBeenCalledTimes(3);
  });

  it("preserves cost history as the only account reading without exposing profile identity", async () => {
    const descriptor = { provider: "deepseek", displayName: "DeepSeek" };
    mocks.listDescriptors.mockReturnValue([{ ...descriptor, profileTypes: ["api_key"] }]);
    publishStore({
      version: 1,
      profiles: { work: { type: "api_key", provider: descriptor.provider, key: "fixture" } },
    });
    const costHistory = {
      unit: "USD",
      periodDays: 1,
      daily: [{ date: "2026-06-01", amount: 3, inputTokens: 5, outputTokens: 2, totalTokens: 7 }],
      models: [],
      categories: [],
    };
    const reading = { ...descriptor, windows: [], costHistory };
    mocks.loadSummary.mockResolvedValueOnce({
      updatedAt: now,
      providers: [{ ...reading, authProfileId: "work", accountEmail: "name@example.test" }],
    });
    const [ok, result] = await accountUsage("work");
    expect(ok).toBe(true);
    expect(result).toEqual({ updatedAt: now, providers: [reading] });
  });

  it.each([
    ["github-copilot", { type: "token", token: "fixture" }],
    ["deepseek", { type: "api_key", key: "fixture" }],
  ] as const)(
    "reads an opted-in %s profile and returns its balance without private fields",
    async (provider, credential) => {
      const billing = [{ type: "balance", unit: "USD", amount: 17 }] as const;
      const descriptor = { provider, displayName: provider };
      mocks.listDescriptors.mockReturnValue([{ ...descriptor, profileTypes: [credential.type] }]);
      publishStore({ version: 1, profiles: { work: { ...credential, provider } } });
      mocks.loadSummary.mockResolvedValueOnce({
        updatedAt: now,
        providers: [
          {
            ...descriptor,
            authProfileId: "work",
            accountEmail: "name@example.com",
            windows: [],
            billing,
            plan: "Account",
          },
        ],
      });
      const [ok, result] = await accountUsage("work");
      expect(ok).toBe(true);
      expect(result).toEqual({
        updatedAt: now,
        providers: [{ ...descriptor, windows: [], billing, plan: "Account" }],
      });
      expect(mocks.loadSummary).toHaveBeenCalledWith(
        expect.objectContaining({
          requiredAuthProfileId: "work",
          providers: [provider],
        }),
      );
    },
  );

  it.each([
    ["deepseek", "HTTP 401"],
    ["clawrouter", "ClawRouter usage request failed (HTTP 401)"],
  ])("points to the saved API key when %s rejects it", async (provider, failure) => {
    const descriptor = { provider, displayName: provider };
    mocks.listDescriptors.mockReturnValue([{ ...descriptor, profileTypes: ["api_key"] }]);
    publishStore({
      version: 1,
      profiles: { work: { type: "api_key", provider: descriptor.provider, key: "fixture" } },
    });
    mocks.loadSummary.mockResolvedValueOnce({
      updatedAt: now,
      providers: [
        {
          ...descriptor,
          authProfileId: "work",
          windows: [],
          error: failure,
        },
      ],
    });
    const [ok, result, error] = await accountUsage("work");
    expect(ok).toBe(false);
    expect(result).toBeUndefined();
    expect(error.message).toContain("Replace the API key");
  });

  it("leaves provider-only OAuth hooks on the existing usage path", async () => {
    mocks.listDescriptors.mockReturnValue([providerDescriptor]);
    expect((await accountUsage("openai:default"))[0]).toBe(false);
    expect(mocks.loadSummary).not.toHaveBeenCalled();
    expect(await runUsageStatus()).toEqual(usageSummary(now, 10));
  });

  it("refuses missing agents, missing profiles and unsupported credentials before reading usage", async () => {
    publishStore({
      ...store,
      profiles: { ...store.profiles, key: { type: "api_key", provider: "openai", key: "fixture" } },
    });
    expect((await accountUsage("openai:default", "unknown"))[0]).toBe(false);
    expect((await accountUsage("unknown"))[0]).toBe(false);
    expect((await accountUsage("key"))[0]).toBe(false);
    expect(mocks.loadSummary).not.toHaveBeenCalled();
  });

  it.each([
    ["Token expired", "Sign in to this account again"],
    ["sign-in expired", "Sign in to this account again"],
    ["HTTP 401", "Sign in to this account again"],
    ["HTTP 401: private diagnostics", "Sign in to this account again"],
    ["Timeout", "timed out"],
    ["No usage data", "no usage data"],
    [undefined, "no usage data"],
  ] as const)("reports a safe account action for %s", async (error, action) => {
    mocks.loadSummary.mockResolvedValue({
      updatedAt: now,
      providers: error
        ? [
            {
              ...providerDescriptor,
              windows: [],
              error,
              ...(error === "Token expired" ? { authProfileId: "openai:default" } : {}),
            },
          ]
        : [],
    });
    const [ok, result, failure] = await accountUsage("openai:default");
    expect(ok).toBe(false);
    expect(result).toBeUndefined();
    expect(failure.message).toContain(action);
    expect(failure.message).not.toContain("private diagnostics");
  });

  it.each([false, true])(
    "binds a refreshed OAuth reading to the resolved credential (replaced %s)",
    async (replaced) => {
      const profileId = "openai:default";
      const rotated = createStore({ default: "fresh-access" });
      mocks.loadSummary.mockImplementationOnce(async ({ onResolvedOAuthFingerprint }) => {
        onResolvedOAuthFingerprint?.(
          fingerprintUsageProfile(profileId, rotated.profiles[profileId]!),
        );
        publishStore(replaced ? createStore({ default: "different-account" }) : rotated);
        const summary = usageSummary(now, 17);
        summary.providers[0]!.authProfileId = profileId;
        return summary;
      });
      const [ok, result] = await accountUsage(profileId);
      expect(ok).toBe(!replaced);
      expect(result).toEqual(replaced ? undefined : usageSummary(now, 17));
    },
  );

  it.each(["account replaced", "wrong profile", "no profile", "provider error"])(
    "discards an unbound account reading (%s)",
    async (reason) => {
      mocks.loadSummary.mockImplementationOnce(async () => {
        const result = usageSummary(now, 90);
        const snapshot = result.providers[0]!;
        if (reason !== "no profile") {
          snapshot.authProfileId = reason === "wrong profile" ? "openai:other" : "openai:default";
        }
        if (reason === "account replaced") {
          publishStore(createStore({ default: "replacement" }));
        }
        if (reason === "provider error") {
          snapshot.error = "private error details";
        }
        return result;
      });
      const [ok, result, error] = await accountUsage("openai:default");
      expect(ok).toBe(false);
      expect(result).toBeUndefined();
      expect(error.code).toBe("UNAVAILABLE");
      expect(error.message).not.toContain("private error details");
    },
  );

  it.each([
    ["HTTP 401: private diagnostics", "HTTP 401"],
    ["private diagnostics", "Usage unavailable"],
    ["Timeout", "Timeout"],
  ])("limits selected-agent errors to a safe category for %s", async (error, expected) => {
    mocks.loadSummary.mockResolvedValue({
      updatedAt: now,
      providers: [{ ...providerDescriptor, windows: [], error }],
    });
    const [ok, result] = usageReply(
      await invokeUsage("usage.status", { agentId: "main" }, config, {
        client: {
          ...statusClient,
          connect: { ...statusClient.connect, scopes: ["operator.read"] },
        },
        context: { getRuntimeConfig: () => config },
      }),
    );
    expect(ok).toBe(true);
    expect(result.providers[0].error).toBe(expected);
    expect((await runUsageStatus()).providers[0]?.error).toBe(error);
    expect(mocks.loadSummary).toHaveBeenCalledTimes(1);
  });

  it("isolates provider summaries and caches by selected agent", async () => {
    const scoped: OpenClawConfig = { agents: { entries: { main: {}, work: {} } } };
    const reader: GatewayClient = {
      ...statusClient,
      internal: {
        operatorRoleActor: { kind: "system" },
        scheduledRequesterCeiling: {
          profileId: "reader",
          scopes: ["operator.read"],
          role: { agents: ["main"], scopes: ["operator.read"], sessions: { others: "none" } },
        },
      },
    };
    const read = async (agentId: string, client: GatewayClient = statusClient) =>
      usageReply(
        await invokeUsage("usage.status", { agentId }, scoped, {
          client,
          context: { getRuntimeConfig: () => scoped },
        }),
      );
    const workStore = createStore({ work: "work-access" });
    const mainStore = createStore({ main: "main-access" });
    mocks.ensureStore.mockImplementation((dir: string) =>
      dir === resolveAgentDir(scoped, "work") ? workStore : mainStore,
    );
    mocks.loadSummary.mockImplementation(async ({ authStore }: { authStore: AuthProfileStore }) => {
      const summary = usageSummary(now, authStore === workStore ? 42 : 17);
      summary.providers[0]!.accountEmail = "work@example.test";
      return summary;
    });
    const [workOk, work] = await read("work");
    expect(workOk).toBe(true);
    expect(work.providers[0]).not.toHaveProperty("accountEmail");
    expect(work.providers[0].windows[0].usedPercent).toBe(42);
    expect(mocks.loadSummary).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentDir: resolveAgentDir(scoped, "work") }),
    );
    const [, main] = await read("main");
    expect(main.providers[0].windows[0].usedPercent).toBe(17);
    expect((await read("work"))[1]).toEqual(work);
    expect((await read("missing"))[0]).toBe(false);
    expect((await read("main", reader))[1]).toEqual(main);
    expect((await read("work", reader))[2]?.code).toBe("FORBIDDEN");
    expect(mocks.loadSummary).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["token", false],
    ["api_key", true],
  ] as const)(
    "indicates whether the selected %s has an account reading without exposing its ID",
    async (type, available) => {
      const provider = "deepseek";
      const descriptor = { provider, displayName: "DeepSeek" };
      publishStore({
        version: 1,
        profiles: {
          token: { provider, type: "token", token: "fixture-token" },
          api_key: { provider, type: "api_key", key: "fixture-key" },
        },
      });
      mocks.listDescriptors.mockReturnValue([{ ...descriptor, profileTypes: ["api_key"] }]);
      mocks.loadSummary.mockResolvedValue({
        updatedAt: now,
        providers: [
          {
            ...descriptor,
            windows: [],
            authProfileId: type,
            billing: [{ type: "balance", amount: 12, unit: "USD" }],
          },
        ],
      });
      const [ok, summary] = usageReply(
        await invokeUsage("usage.status", { agentId: "main" }, config, {
          context: { getRuntimeConfig: () => config },
        }),
      );
      expect(ok).toBe(true);
      expect(summary.providers[0]).toMatchObject({
        usageSource: "profile",
        accountUsage: available,
      });
      expect(summary.providers[0]).not.toHaveProperty("authProfileId");
    },
  );

  it("keeps internal quota auth profile identity out of usage.status", async () => {
    const summary = usageSummary(now, 10);
    summary.providers[0]!.authProfileId = "openai:quota";
    mocks.loadSummary.mockResolvedValue(summary);
    const reader = {
      ...statusClient,
      connect: { ...statusClient.connect, scopes: ["operator.read"] },
    };
    const admin = {
      ...statusClient,
      connect: { ...statusClient.connect, scopes: ["operator.admin"] },
    };
    expect((await settledStatus(reader)).providers[0]).not.toHaveProperty("authProfileId");
    const reading = (await settledStatus(admin)).providers[0];
    expect(reading).not.toHaveProperty("authProfileId");
    expect(reading?.usageSource).toBe("profile");
  });

  it("returns a cold marker only to capable clients and retains invalidated refresh work", async () => {
    const scope = new AsyncWorkScope();
    const heldRefresh = createDeferredCore<UsageSummary>();
    const original: UsageSummary = { updatedAt: now, providers: [] };
    let draining: Promise<void> | undefined;
    mocks.loadSummary.mockImplementationOnce(() => heldRefresh.promise);
    try {
      await expect(scope.track(runCapableUsageStatus)).resolves.toEqual({
        updatedAt: now,
        providers: [],
        refreshing: true,
      });
      clearModelAuthStatusUsageCache();
      const current = (await runUsageStatus()) as UsageSummary;
      expect(current.providers[0]?.windows[0]?.usedPercent).toBe(20);

      let drained = false;
      draining = scope.drain().then(() => {
        drained = true;
      });
      await Promise.resolve();
      expect(drained).toBe(false);
      heldRefresh.resolve(original);
      await draining;
      expect(drained).toBe(true);
      await expect(runUsageStatus()).resolves.toEqual(current);
      expect(mocks.loadSummary).toHaveBeenCalledTimes(2);
    } finally {
      heldRefresh.resolve(original);
      await Promise.allSettled([mocks.loadSummary.mock.results[0]?.value]);
      await (draining ?? scope.drain());
    }
  });

  it.each([false, true])(
    "refreshes bookkeeping only when profile selection changes: %s",
    async (selectionChanges) => {
      publishStore({
        ...createStore({ first: "access-first", second: "access-second" }),
        usageStats: { "openai:first": { lastUsed: 100 }, "openai:second": { lastUsed: 200 } },
      });
      await expect(settledStatus()).resolves.toMatchObject({ refreshing: true });
      if (!selectionChanges) {
        await expect(runCapableUsageStatus()).resolves.toMatchObject(visibleProvider);
      }
      expect(mocks.loadSummary).toHaveBeenCalledTimes(1);
      publishStore({
        ...store,
        usageStats: {
          "openai:first": { lastUsed: selectionChanges ? 300 : 100 },
          "openai:second": { lastUsed: selectionChanges ? 200 : 300 },
        },
      });
      now += 1;
      if (selectionChanges) {
        await expect(settledStatus()).resolves.toMatchObject({ refreshing: true });
      }
      await expect(runCapableUsageStatus()).resolves.toMatchObject(visibleProvider);
      expect(mocks.loadSummary).toHaveBeenCalledTimes(selectionChanges ? 2 : 1);
    },
  );

  it("keeps a failed refresh incomplete for capable clients and recovers", async () => {
    mocks.loadSummary.mockRejectedValueOnce(new Error("provider stack down"));
    await expect(settledStatus()).resolves.toMatchObject({ refreshing: true });
    await expect(settledStatus()).resolves.toMatchObject({ refreshing: true });
    await expect(runCapableUsageStatus()).resolves.toMatchObject({
      providers: [expect.any(Object)],
    });
  });

  it.each([false, true])("serves stale usage while refreshing (timeout: %s)", async (timeout) => {
    const first = (await runUsageStatus()) as UsageSummary;
    now = 61_000;
    if (timeout) {
      mocks.loadSummary.mockResolvedValueOnce({
        updatedAt: now,
        providers: [{ ...providerDescriptor, windows: [], error: "Timeout" }],
      });
    }
    expect(JSON.stringify(await settledStatus(null))).toBe(JSON.stringify(first));
    now = 62_000;
    const retained = (await runUsageStatus()) as UsageSummary;
    expect(retained).toEqual(timeout ? first : usageSummary(61_000, 20));
    expect(mocks.loadSummary).toHaveBeenCalledTimes(2);
  });
  it("keeps each provider's fetch time when a sibling refresh times out", async () => {
    const sibling = { provider: "anthropic", displayName: "Anthropic" };
    mocks.loadSummary.mockResolvedValueOnce({
      updatedAt: now,
      providers: [
        { ...providerDescriptor, windows: [{ label: "5h", usedPercent: 10 }], updatedAt: now },
        { ...sibling, windows: [{ label: "5h", usedPercent: 40 }], updatedAt: now },
      ],
    });
    await runUsageStatus();
    now = 61_000;
    mocks.loadSummary.mockResolvedValueOnce({
      updatedAt: now,
      providers: [
        { ...providerDescriptor, windows: [{ label: "5h", usedPercent: 20 }], updatedAt: now },
        { ...sibling, windows: [], error: "Timeout" },
      ],
    });
    await settledStatus(null);
    now = 62_000;
    const status = (await runUsageStatus()) as UsageSummary;
    expect(status.providers.map(({ provider, updatedAt }) => [provider, updatedAt])).toEqual([
      ["openai", 61_000],
      ["anthropic", 1_000],
    ]);
  });

  it("preserves auth quota across failures without hiding usage.status errors", async () => {
    await runUsageStatus();
    for (const error of ["HTTP 503", "Unauthorized"]) {
      now += 60_000;
      mocks.loadSummary.mockResolvedValue({
        updatedAt: now,
        providers: [{ ...providerDescriptor, windows: [], error }],
      });
      await settledStatus();
      await expect(runUsageStatus()).resolves.toMatchObject({
        providers: [{ ...providerDescriptor, windows: [], error }],
      });
      const authUsage = await readProviderUsage({
        ...(await getProviderUsageRuntimeSnapshot({ config })),
        providerIds: ["openai"],
        now,
      });
      expect(authUsage.usageByProvider.get("openai")?.windows).toEqual([
        { label: "5h", usedPercent: 10 },
      ]);
    }
  });

  it.each([undefined, 120_000, 0])(
    "paces post-run usage with cacheTtlMs=%s",
    async (cacheTtlMs) => {
      const snapshot = await getProviderUsageRuntimeSnapshot({
        config: { ...config, models: { usage: { cacheTtlMs } } },
      });
      const read = () => readProviderUsage({ ...snapshot, now, awaitRefresh: true });
      const ttl = cacheTtlMs ?? 60_000;
      expect((await read()).refreshAt).toBe(now + ttl);
      for (let run = 0; run < 10; run += 1) {
        await read();
      }
      expect(mocks.loadSummary).toHaveBeenCalledTimes(ttl === 0 ? 11 : 1);
      now += ttl;
      await read();
      expect(mocks.loadSummary).toHaveBeenCalledTimes(ttl === 0 ? 12 : 2);
    },
  );

  it("refreshes each provider set once per TTL when page reads interleave", async () => {
    mocks.listDescriptors.mockReturnValue([
      providerDescriptor,
      { provider: "anthropic", displayName: "Anthropic" },
    ]);
    const readAuthStatusUsage = async () =>
      readProviderUsage({
        ...(await getProviderUsageRuntimeSnapshot({ config })),
        providerIds: ["openai"],
        now,
      });
    for (let load = 0; load < 3; load += 1) {
      const scope = new AsyncWorkScope();
      await Promise.all([
        scope.track(readAuthStatusUsage),
        scope.track(() => runUsageStatus(refreshingCapableClient)),
      ]);
      await scope.drain();
      now += 1_000;
    }
    expect(mocks.loadSummary).toHaveBeenCalledTimes(2);
    expect((await readAuthStatusUsage()).usageByProvider.get("openai")).toBeDefined();
    await expect(runCapableUsageStatus()).resolves.toMatchObject(visibleProvider);
    expect(mocks.loadSummary).toHaveBeenCalledTimes(2);
  });

  it("shares the credential-bound snapshot and invalidates it on rotation", async () => {
    await runUsageStatus();
    const usage = await readProviderUsage({
      ...(await getProviderUsageRuntimeSnapshot({ config })),
      now,
    });
    expect(usage.usageByProvider.get("openai")?.windows[0]?.usedPercent).toBe(10);
    expect(mocks.loadSummary).toHaveBeenCalledTimes(1);
    publishStore(createStore({ default: "access-two" }));
    await expect(runUsageStatus()).resolves.toMatchObject({
      providers: [{ windows: [{ usedPercent: 20 }] }],
    });
    expect(mocks.loadSummary).toHaveBeenCalledTimes(2);
  });
});
