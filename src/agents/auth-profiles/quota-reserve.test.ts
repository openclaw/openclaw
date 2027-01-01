import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { applyAuthProfileConfig } from "../../plugins/provider-auth-helpers.js";
import { resetGlobalSingletonLifecycleState } from "../../shared/global-singleton.js";
import { resolveApiKeyForProviderCore } from "../model-auth-provider.js";
import { prepareAuthFixture } from "../runtime-plan/prepare-auth.test-support.js";
import {
  refreshAuthProfileQuotaReserves,
  resolveAutomaticAuthProfileId,
} from "./quota-reserve-refresh.js";
import { readQuotaReserveState } from "./quota-reserve.js";
import {
  authStoreMocks,
  createAutomaticSessionEntry,
  resolveSession,
  resolveSessionSelection,
  withAuthState,
} from "./session-override.test-support.js";
import type { AuthProfileStore, OAuthCredential } from "./types.js";

const { reconcileAuthProfileQuotaBlocks } =
  await vi.importActual<typeof import("./usage.js")>("./usage.js");

const nativeLogin = vi.hoisted(() => ({ active: false }));
vi.mock("../harness/registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../harness/registry.js")>()),
  listRegisteredAgentHarnesses: () => (nativeLogin.active ? [{ harness: {} }] : []),
}));
vi.mock("../harness/support.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../harness/support.js")>()),
  resolveSharedNativeLoginRoute: () => (nativeLogin.active ? {} : undefined),
}));

const primary = "openai:primary@example.test";
const secondary = "openai:secondary@example.test";
const start = Date.parse("2026-12-24T12:00:00Z");
const minute = 60_000;
const fetchMock = vi.fn<typeof fetch>();
type Windows = { short?: number; weekly?: number; additional?: number; resetSeconds?: number };
const usage = new Map<string, Windows | "unavailable">();

function credential(name: string): OAuthCredential {
  const claims = {
    "https://api.openai.com/auth": {
      chatgpt_account_id: `account-${name}`,
      chatgpt_user_id: `user-${name}`,
    },
  };
  return {
    type: "oauth",
    provider: "openai",
    access: `header.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${name}`,
    refresh: `synthetic-refresh-${name}`,
    expires: start + 30 * 24 * 60 * minute,
    accountId: `account-${name}`,
  };
}

function twoAccounts(): AuthProfileStore {
  return {
    version: 1,
    profiles: { [primary]: credential("primary"), [secondary]: credential("secondary") },
    order: { openai: [primary, secondary] },
  };
}

function reserveConfig(reserves: Record<string, number>): OpenClawConfig {
  return {
    auth: {
      profiles: Object.fromEntries(
        Object.entries(reserves).map(([profileId, quotaReservePercent]) => [
          profileId,
          { provider: "openai", mode: "oauth" as const, quotaReservePercent },
        ]),
      ),
    },
  };
}

const reservePrimary = reserveConfig({ [primary]: 20 });
const select = (cfg: OpenClawConfig, store: AuthProfileStore, preferredProfile?: string) =>
  resolveAutomaticAuthProfileId({ cfg, store, provider: "openai", preferredProfile });

beforeEach(async () => {
  await resetGlobalSingletonLifecycleState(Symbol.for("openclaw.authProfileQuotaReserveReadings"));
  vi.useFakeTimers({ now: start, toFake: ["Date"] });
  usage.clear();
  fetchMock.mockReset().mockImplementation(async (_url, init) => {
    const accountId = new Headers(init?.headers).get("ChatGPT-Account-Id") ?? "";
    const reported = usage.get(accountId.replace("account-", ""));
    if (!reported || reported === "unavailable") {
      return new Response("unavailable", { status: 503 });
    }
    const window = (used_percent: number | undefined) =>
      used_percent === undefined
        ? null
        : { used_percent, reset_after_seconds: reported.resetSeconds ?? 3_600 };
    return Response.json({
      account_id: accountId,
      user_id: accountId.replace("account-", "user-"),
      rate_limit: {
        limit_reached: false,
        primary_window: window(reported.short),
        secondary_window: window(reported.weekly),
      },
      additional_rate_limits:
        reported.additional === undefined
          ? null
          : [{ rate_limit: { limit_reached: false, primary_window: window(reported.additional) } }],
    });
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("auth profile quota reserve", () => {
  it.each([{}, reserveConfig({ [primary]: 0 })])(
    "selects as before and reads no usage without a reserve",
    async (cfg) => {
      usage.set("primary", { short: 99, weekly: 99 });
      await expect(select(cfg, twoAccounts())).resolves.toBe(primary);
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    { label: "above the floor in both windows", windows: { short: 79, weekly: 79 }, uses: primary },
    { label: "at the floor in the short window", windows: { short: 80, weekly: 5 } },
    { label: "at the floor in the weekly window", windows: { short: 5, weekly: 80 } },
    { label: "below the floor in one window", windows: { short: 95, weekly: 5 } },
    { label: "at the floor in the only window", windows: { weekly: 80 } },
    { label: "at the floor in an additional window", windows: { short: 5, additional: 80 } },
    { label: "without a reported usage window", windows: {} },
  ])("handles an account $label", async ({ windows, uses = secondary }) => {
    usage.set("primary", windows);
    await expect(select(reservePrimary, twoAccounts(), primary)).resolves.toBe(uses);
  });

  it("keeps the reserve when the account signs in again", () => {
    const signedIn = applyAuthProfileConfig(reservePrimary, {
      profileId: primary,
      provider: "openai",
      mode: "oauth",
    });
    expect(signedIn.auth?.profiles?.[primary]?.quotaReservePercent).toBe(20);
  });

  it("records no cooldown or failure for a skipped account", async () => {
    usage.set("primary", { short: 95 });
    const store = twoAccounts();
    await select(reservePrimary, store);
    expect(store.usageStats).toBeUndefined();
  });

  const probedAccounts = () =>
    fetchMock.mock.calls.map(([, init]) => new Headers(init?.headers).get("ChatGPT-Account-Id"));

  it("reads no usage for an account on another provider's route", async () => {
    const store = twoAccounts();
    await resolveAutomaticAuthProfileId({ cfg: reservePrimary, store, provider: "anthropic" });
    await reconcileAuthProfileQuotaBlocks({
      config: reservePrimary,
      authProfileStore: store,
      provider: "anthropic",
      modelId: "claude-test",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads usage only for accounts admitted by the auth order", async () => {
    usage.set("secondary", { short: 10 });
    const store = twoAccounts();
    store.order = { openai: [secondary] };
    const cfg = reserveConfig({ [primary]: 20, [secondary]: 20 });
    await expect(select(cfg, store)).resolves.toBe(secondary);
    expect(probedAccounts()).toEqual(["account-secondary"]);
  });

  it("reads no subscription usage for a request on an API-key-only route", async () => {
    usage.set("primary", { short: 10 });
    const apiKey = "openai:api-key";
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [apiKey]: { type: "api_key", provider: "openai", key: "synthetic-api-key" },
        [primary]: credential("primary"),
      },
      order: { openai: [apiKey, primary] },
    };
    await expect(
      resolveApiKeyForProviderCore({
        provider: "openai",
        modelId: "gpt-5.5",
        modelApi: "openai-responses",
        modelBaseUrl: "https://api.openai.com/v1",
        cfg: reservePrimary,
        store,
      }),
    ).resolves.toMatchObject({ mode: "api-key" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    { label: "the provider is set to API keys", provider: { auth: "api-key" as const } },
    {
      label: "the model only has the public API route",
      provider: { api: "openai-responses" as const },
    },
  ])("reads no usage before route selection when $label", async ({ provider }) => {
    const cfg: OpenClawConfig = {
      ...reservePrimary,
      models: {
        providers: {
          openai: { baseUrl: "https://api.openai.com/v1", models: [], ...provider },
        },
      },
    };
    await refreshAuthProfileQuotaReserves({
      cfg,
      store: twoAccounts(),
      providers: ["openai"],
      route: { modelId: "gpt-5.5" },
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names the reserve when every automatic account is at its floor", async () => {
    usage.set("primary", { short: 90 });
    usage.set("secondary", { weekly: 90 });
    await expect(
      select(reserveConfig({ [primary]: 20, [secondary]: 10 }), twoAccounts()),
    ).rejects.toMatchObject({
      reason: "route_unavailable",
      code: "auth_profile_quota_reserve",
      message: expect.stringContaining("20% quota reserve reached"),
      userMessage: expect.stringContaining("quota reserve"),
    });
  });

  it("does not bill an ambient API key when the reserve withholds every account", async () => {
    usage.set("primary", { short: 90 });
    const store = twoAccounts();
    delete store.profiles[secondary];
    vi.stubEnv("OPENAI_API_KEY", "synthetic-ambient-key");
    try {
      await refreshAuthProfileQuotaReserves({
        cfg: reservePrimary,
        store,
        providers: ["openai"],
      });
      expect(() =>
        prepareAuthFixture({
          provider: "openai",
          modelId: "gpt-5.5",
          config: reservePrimary,
          authProfileStore: store,
        }),
      ).toThrow(/quota reserve/u);
      await expect(
        resolveApiKeyForProviderCore({ provider: "openai", cfg: reservePrimary, store }),
      ).rejects.toThrow(/quota reserve/u);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves a held subscription out of an explicitly configured API-key route", async () => {
    const store = twoAccounts();
    delete store.profiles[secondary];
    const cfg: OpenClawConfig = {
      ...reservePrimary,
      models: {
        providers: {
          openai: { baseUrl: "https://api.openai.com/v1", auth: "api-key", models: [] },
        },
      },
    };
    vi.stubEnv("OPENAI_API_KEY", "synthetic-configured-key");
    try {
      const prepared = prepareAuthFixture({
        provider: "openai",
        modelId: "gpt-5.5",
        config: cfg,
        env: process.env,
        authProfileStore: store,
      });
      expect(prepared.attempts).toMatchObject([
        { kind: "direct", plan: { selectedAuthMode: "api-key" } },
      ]);
      await expect(select(cfg, store)).resolves.toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads no usage and withholds nothing on a native-login route", async () => {
    nativeLogin.active = true;
    try {
      await expect(
        resolveAutomaticAuthProfileId({
          cfg: reservePrimary,
          store: twoAccounts(),
          provider: "openai",
          modelId: "gpt-5.5",
        }),
      ).resolves.toBe(primary);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      nativeLogin.active = false;
    }
  });

  it("applies the provider timeout and cancels the read with its caller", async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          requestSignal = init?.signal ?? undefined;
          requestSignal?.addEventListener("abort", () => reject(new Error("aborted")));
          controller.abort(new Error("turn cancelled"));
        }),
    );
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const cfg: OpenClawConfig = {
      ...reservePrimary,
      models: {
        providers: {
          openai: { baseUrl: "https://chatgpt.com/backend-api", timeoutSeconds: 7, models: [] },
        },
      },
    };

    await expect(
      resolveAutomaticAuthProfileId({
        cfg,
        store: twoAccounts(),
        provider: "openai",
        signal: controller.signal,
      }),
    ).rejects.toThrow("turn cancelled");
    expect(timeout).toHaveBeenCalledWith(7_000);
    expect(requestSignal?.aborted).toBe(true);
    timeout.mockRestore();
  });

  it("does not withhold an unmetered static token", async () => {
    const store = twoAccounts();
    store.profiles[primary] = { type: "token", provider: "openai", token: "synthetic" };
    const cfg: OpenClawConfig = {
      auth: {
        profiles: { [primary]: { provider: "openai", mode: "token", quotaReservePercent: 20 } },
      },
    };
    await expect(select(cfg, store)).resolves.toBe(primary);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("ignores a reserve on a sign-in that reports no subscription usage", async () => {
    const store = twoAccounts();
    store.profiles[primary] = { ...credential("primary"), authFlow: "chatgpt-token-sharing" };

    await expect(select(reservePrimary, store)).resolves.toBe(primary);
    expect(readQuotaReserveState({ cfg: reservePrimary, store, profileId: primary })).toBe(
      undefined,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps protected accounts out while usage is unknown and rechecks after a short wait", async () => {
    usage.set("primary", "unavailable");
    const store = twoAccounts();
    await expect(select(reservePrimary, store)).resolves.toBe(secondary);
    await expect(select(reservePrimary, store)).resolves.toBe(secondary);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    usage.set("primary", { short: 10 });
    vi.setSystemTime(start + minute);
    await expect(select(reservePrimary, store)).resolves.toBe(primary);
  });

  it("shares a fresh reading between turns and stops trusting it once stale", async () => {
    usage.set("primary", { short: 10 });
    const store = twoAccounts();
    await Promise.all([select(reservePrimary, store), select(reservePrimary, store)]);
    vi.setSystemTime(start + minute);
    await select(reservePrimary, store);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    usage.set("primary", "unavailable");
    vi.setSystemTime(start + 5 * minute);
    await expect(select(reservePrimary, store)).resolves.toBe(primary);
    vi.setSystemTime(start + 11 * minute);
    await expect(select(reservePrimary, store)).resolves.toBe(secondary);
  });

  it("returns to the account after its window resets", async () => {
    usage.set("primary", { short: 95, resetSeconds: 60 });
    const store = twoAccounts();
    await expect(select(reservePrimary, store)).resolves.toBe(secondary);
    usage.set("primary", { short: 0 });
    vi.setSystemTime(start + minute + 1);
    await expect(select(reservePrimary, store)).resolves.toBe(primary);
  });

  it("ignores a reading that belongs to another account", async () => {
    usage.set("primary", { short: 10 });
    const store = twoAccounts();
    await select(reservePrimary, store);
    store.profiles[primary] = credential("replacement");
    expect(readQuotaReserveState({ cfg: reservePrimary, store, profileId: primary })).toMatchObject(
      { status: "unknown" },
    );
  });

  it("moves an automatically attached chat, and the new account serves the next turn", async () => {
    await withAuthState(async (state) => {
      const store = twoAccounts();
      authStoreMocks.state.hasSource = true;
      authStoreMocks.state.store = store;
      const agentDir = state.agentDir();
      const sessionEntry = createAutomaticSessionEntry();
      const nextTurn = async () => {
        const profileId = await resolveSession({ agentDir, sessionEntry, cfg: reservePrimary });
        const { attempts } = prepareAuthFixture({
          provider: "openai",
          modelId: "gpt-5.5",
          config: reservePrimary,
          authProfileStore: store,
          sessionAuthProfileId: profileId,
          sessionAuthProfileSource: "auto",
        });
        const attempt = attempts[0];
        const auth = await resolveApiKeyForProviderCore({
          provider: "openai",
          cfg: reservePrimary,
          store,
          agentDir,
          profileId: attempt?.kind === "profile" ? attempt.profileId : undefined,
        });
        return { profileId: auth.profileId, apiKey: auth.apiKey };
      };

      usage.set("primary", { short: 50, weekly: 50 });
      await expect(nextTurn()).resolves.toEqual({
        profileId: primary,
        apiKey: credential("primary").access,
      });

      usage.set("primary", { short: 50, weekly: 81 });
      vi.setSystemTime(start + 3 * minute);
      await expect(nextTurn()).resolves.toEqual({
        profileId: secondary,
        apiKey: credential("secondary").access,
      });
      expect(sessionEntry).toMatchObject({
        authProfileOverride: secondary,
        authProfileOverrideSource: "auto",
      });
      expect(store.usageStats).toBeUndefined();
    });
  });

  it("reads no usage for saved accounts when a configured model account serves the turn", async () => {
    usage.set("primary", { short: 95 });
    await withAuthState(async (state) => {
      authStoreMocks.state.hasSource = true;
      authStoreMocks.state.store = twoAccounts();
      const sessionEntry = createAutomaticSessionEntry();
      await expect(
        resolveSessionSelection({
          agentDir: state.agentDir(),
          sessionEntry,
          cfg: reservePrimary,
          modelId: "gpt-5.5",
          configuredProfileId: secondary,
        }),
      ).resolves.toMatchObject({ profileId: secondary });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(sessionEntry.authProfileOverride).toBe(primary);
    });
  });

  it("reads no saved-account usage for a native-command provider", async () => {
    await refreshAuthProfileQuotaReserves({
      cfg: {
        ...reservePrimary,
        models: {
          providers: {
            openai: { auth: "native-command", baseUrl: "https://example.test/v1", models: [] },
          },
        },
      },
      store: twoAccounts(),
      providers: ["openai"],
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps an account the user chose, even below its reserve", async () => {
    usage.set("primary", { short: 95 });
    await withAuthState(async (state) => {
      const store = twoAccounts();
      authStoreMocks.state.hasSource = true;
      authStoreMocks.state.store = store;
      const sessionEntry = createAutomaticSessionEntry({ authProfileOverrideSource: "user" });
      await expect(
        resolveSession({ agentDir: state.agentDir(), sessionEntry, cfg: reservePrimary }),
      ).resolves.toBe(primary);
      const { attempts } = prepareAuthFixture({
        provider: "openai",
        modelId: "gpt-5.5",
        config: reservePrimary,
        authProfileStore: store,
        sessionAuthProfileId: primary,
        sessionAuthProfileSource: "user",
      });
      expect(attempts[0]).toMatchObject({ kind: "profile", profileId: primary });
    });
  });
});
