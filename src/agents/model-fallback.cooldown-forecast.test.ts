import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createOAuthRefreshCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage-state.js";
import { createRetryController } from "./embedded-agent-runner/run/failover-retry-controller.test-support.js";
import { FailoverError } from "./failover-error.js";
import { clearAgentHarnesses, registerAgentHarness } from "./harness/registry.js";
import { LiveSessionModelSwitchError } from "./live-model-switch-error.js";
import { model as modelDefinition } from "./model-catalog-fixtures.test-support.js";
import { runWithModelFallback } from "./model-fallback-runner.js";

const auth = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as AuthProfileStore,
  quota: vi.fn(),
}));
vi.mock("./auth-profiles/source-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/source-check.js")>()),
  hasAnyAuthProfileStoreSourceAsync: async () => true,
}));
vi.mock("./auth-profiles.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.runtime.js")>()),
  ensureAuthProfileStoreAsync: async () => auth.store,
  maybeReprobeWhamBlockedProfiles: auth.quota,
}));

const primary = "forecast-primary";
const backup = "forecast-backup";
beforeEach(() => {
  auth.store = { version: 1, profiles: {} };
  auth.quota.mockReset().mockResolvedValue(undefined);
});
afterEach(clearAgentHarnesses);

function config(providers: string[], fallbacks: string[]): OpenClawConfig {
  return {
    plugins: { enabled: false },
    agents: {
      defaults: {
        model: { primary: `${primary}/primary`, fallbacks },
        models: Object.fromEntries(
          providers.map((provider) => [`${provider}/backup`, { agentRuntime: { id: "openclaw" } }]),
        ),
      },
    },
    auth: {
      order: Object.fromEntries(
        providers.map((provider) => [provider, [`${provider}:one`, `${provider}:two`]]),
      ),
    },
    models: {
      providers: Object.fromEntries(
        providers.map((provider) => [
          provider,
          {
            api: "openai-completions",
            auth: "api-key",
            baseUrl: `https://${provider}.invalid/v1`,
            models: ["primary", "backup", "recovery", "last"].map((id) =>
              modelDefinition(id, id, { contextWindow: 16000, maxTokens: 1000 }),
            ),
          },
        ]),
      ),
    },
  };
}
function accounts(provider: string, reason?: "auth" | "billing" | "overloaded") {
  for (const suffix of ["one", "two"]) {
    const id = `${provider}:${suffix}`;
    auth.store.profiles[id] = { type: "token", provider, token: `synthetic-${id}` };
    if (reason) {
      auth.store.usageStats = {
        ...auth.store.usageStats,
        [id]: { cooldownReason: reason, cooldownUntil: Date.now() + 60_000 },
      };
    }
  }
}
async function recoverPrimary(isFinalFallbackAttempt: boolean | undefined, observations: string[]) {
  let index = 0;
  const ids = ["A", "B", "C"];
  const controller = createRetryController({
    fallbackConfigured: true,
    runParams: { isFinalFallbackAttempt },
    runtime: { advanceAttemptAuthProfile: async () => ++index < ids.length },
  });
  const recordCurrentAccount = () => {
    const id = ids[index];
    assert(id);
    observations.push(id);
  };
  const context = {
    failoverProvider: primary,
    failoverModel: "primary",
    logFallbackDecision: () => {},
  };
  recordCurrentAccount();
  expect(await controller.advanceAuthProfile("rate_limit", context)).toBe(true);
  recordCurrentAccount();
  expect(await controller.advanceAuthProfile("rate_limit", context)).toBe(true);
  recordCurrentAccount();
  expect(await controller.advanceAuthProfile("rate_limit", context)).toBe(false);
  return "primary C reply";
}

it.each([
  "auth",
  "billing",
  "none",
  "healthy-peer",
  "transient",
  "direct",
  "harness",
  "quota",
] as const)("preserves account recovery with a %s backup", async (state) => {
  const backupProvider = state === "quota" ? "openai" : backup;
  const cfg = config(
    [primary, backupProvider],
    state === "none" ? [] : [`${backupProvider}/backup`],
  );
  const backupConfig = cfg.models?.providers?.[backupProvider];
  const backupModel = cfg.agents?.defaults?.models?.[`${backupProvider}/backup`];
  assert(backupConfig);
  assert(backupModel);
  accounts(primary);
  accounts(
    backupProvider,
    state === "transient"
      ? "overloaded"
      : state === "none"
        ? undefined
        : state === "billing"
          ? "billing"
          : "auth",
  );
  if (state === "healthy-peer") {
    delete auth.store.usageStats?.[`${backupProvider}:two`];
  }
  if (state === "direct") {
    backupConfig.apiKey = "synthetic-direct";
  }
  if (state === "harness") {
    registerAgentHarness(
      {
        id: "forecast-native",
        label: "Forecast native",
        supports: () => ({ supported: true }),
        runAttempt: async () => {
          throw new Error("not dispatched by fixture");
        },
      },
      { ownerPluginId: "forecast-fixture" },
    );
    backupModel.agentRuntime = {
      id: "forecast-native",
    };
  }
  if (state === "quota") {
    delete backupConfig.auth;
    backupConfig.api = "openai-chatgpt-responses";
    backupConfig.baseUrl = "https://chatgpt.com/backend-api/codex";
    const usageStats = (auth.store.usageStats ??= {});
    for (const suffix of ["one", "two"]) {
      const id = `${backupProvider}:${suffix}`;
      auth.store.profiles[id] = createOAuthRefreshCredential({
        provider: "openai",
        access: "synthetic-access",
        refresh: "synthetic-refresh",
        expires: Date.now() + 60_000,
      });
      usageStats[id] = {
        blockedReason: "subscription_limit",
        blockedSource: "wham",
        blockedUntil: Date.now() + 3600_000,
      };
    }
    auth.quota.mockImplementation(async ({ profileIds }: { profileIds: string[] }) =>
      profileIds.some((id) => id.startsWith("openai:"))
        ? { requiresAuthPreparation: true }
        : undefined,
    );
  }
  const before = structuredClone(auth.store);
  const observations: string[] = [];
  const result = await runWithModelFallback({
    cfg,
    provider: primary,
    model: "primary",
    manifestPlugins: [],
    agentDir: `/synthetic-forecast-${state}`,
    run: async (provider, _model, options) => {
      if (provider === primary) {
        expect(auth.quota).toHaveBeenCalledTimes(1);
        return recoverPrimary(options?.isFinalFallbackAttempt, observations);
      }
      if (state === "transient") {
        expect(options?.allowTransientCooldownProbe).toBe(true);
      }
      observations.push(state === "healthy-peer" ? "healthy peer" : "backup");
      return "backup reply";
    },
  });
  const final = state === "auth" || state === "billing" || state === "none";
  expect(result.result).toBe(final ? "primary C reply" : "backup reply");
  expect(observations).toEqual(
    final ? ["A", "B", "C"] : ["A", "B", state === "healthy-peer" ? "healthy peer" : "backup"],
  );
  if (!final) {
    expect(result.attempts).toContainEqual(
      expect.objectContaining({
        provider: primary,
        model: "primary",
        reason: "rate_limit",
        status: 429,
      }),
    );
  }
  expect(auth.store).toEqual(before);
});

it.each(["consumed-probe", "inline-switch"] as const)(
  "uses the full run context after %s before a cooled tail",
  async (state) => {
    const cfg = config(
      [primary, backup],
      state === "consumed-probe"
        ? [`${backup}/backup`, `${primary}/recovery`, `${backup}/last`]
        : [`${primary}/recovery`, `${backup}/backup`],
    );
    accounts(primary);
    accounts(backup, state === "consumed-probe" ? "overloaded" : "billing");
    const observations: string[] = [];
    const result = await runWithModelFallback({
      cfg,
      provider: primary,
      model: "primary",
      manifestPlugins: [],
      agentDir: `/synthetic-forecast-${state}`,
      ...(state === "inline-switch"
        ? { resolveLiveSwitchFallbacksOverride: () => [`${backup}/backup`] }
        : {}),
      run: async (provider, model, options) => {
        if (provider === primary && model === "primary") {
          if (state === "inline-switch") {
            throw new LiveSessionModelSwitchError({ provider: primary, model: "recovery" });
          }
          throw new FailoverError("Primary model unavailable", {
            reason: "model_not_found",
            provider,
            model,
            status: 404,
          });
        }
        if (provider === backup) {
          observations.push("probe");
          expect(options?.allowTransientCooldownProbe).toBe(true);
          throw new FailoverError("Backup still limited", {
            reason: "rate_limit",
            provider,
            model,
            status: 429,
          });
        }
        return recoverPrimary(options?.isFinalFallbackAttempt, observations);
      },
    });
    expect(result.result).toBe("primary C reply");
    expect(observations).toEqual(
      state === "consumed-probe" ? ["probe", "A", "B", "C"] : ["A", "B", "C"],
    );
    expect(isProfileInCooldown(auth.store, `${backup}:one`)).toBe(true);
  },
);
