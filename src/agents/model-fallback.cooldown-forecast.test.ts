import assert from "node:assert/strict";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createProviderRateLimitRequest } from "../llm/provider-rate-limit.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import { withPluginRuntimeGenerationScope } from "../plugins/runtime/generation-scope.js";
import { createOAuthRefreshCredential } from "./auth-profiles/credential-fixtures.test-support.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { isProfileInCooldown } from "./auth-profiles/usage-state.js";
import { createRetryController } from "./embedded-agent-runner/run/failover-retry-controller.test-support.js";
import { FailoverError } from "./failover-error.js";
import { clearAgentHarnesses, registerAgentHarness } from "./harness/registry.js";
import { LiveSessionModelSwitchError } from "./live-model-switch-error.js";
import {
  apiKey,
  model as modelDefinition,
  provider as modelProvider,
} from "./model-catalog-fixtures.test-support.js";
import { runWithModelFallback } from "./model-fallback-runner.js";
import { buildEmbeddedRunnerAssistant } from "./test-helpers/embedded-agent-runner-e2e-fixtures.js";

const auth = vi.hoisted(() => ({
  store: { version: 1, profiles: {} } as AuthProfileStore,
  quota: vi.fn(),
  hasStore: vi.fn(),
  loadStore: vi.fn(),
}));
vi.mock("./auth-profiles/source-check.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles/source-check.js")>()),
  hasAnyAuthProfileStoreSourceAsync: auth.hasStore,
}));
vi.mock("./auth-profiles.runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./auth-profiles.runtime.js")>()),
  ensureAuthProfileStoreAsync: auth.loadStore,
  maybeReprobeWhamBlockedProfiles: auth.quota,
}));

const primary = "forecast-primary";
const backup = "forecast-backup";
beforeEach(() => {
  auth.store = { version: 1, profiles: {} };
  auth.hasStore.mockReset().mockResolvedValue(true);
  auth.loadStore.mockReset().mockImplementation(async () => auth.store);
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

it.each(["auth", "healthy-peer", "direct", "harness", "quota"] as const)(
  "preserves account recovery with a %s backup",
  async (state) => {
    const backupProvider = state === "quota" ? "openai" : backup;
    const cfg = config([primary, backupProvider], [`${backupProvider}/backup`]);
    const backupConfig = cfg.models?.providers?.[backupProvider];
    const backupModel = cfg.agents?.defaults?.models?.[`${backupProvider}/backup`];
    assert(backupConfig);
    assert(backupModel);
    accounts(primary);
    accounts(backupProvider, "auth");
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
        observations.push(state === "healthy-peer" ? "healthy peer" : "backup");
        return "backup reply";
      },
    });
    const final = state === "auth";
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
  },
);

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

it.each([false, true])(
  "preserves account recovery only after the backup store is known empty (loaded=%s)",
  async (loaded) => {
    auth.hasStore.mockResolvedValue(loaded);
    const cfg = config([primary, backup], [`${backup}/backup`]);
    cfg.models!.providers![primary]!.apiKey = "synthetic-primary-key";
    const visits: string[] = [];
    const result = await runWithModelFallback({
      cfg,
      provider: primary,
      model: "primary",
      manifestPlugins: [],
      agentDir: `/synthetic-unloaded-${loaded}`,
      run: async (provider, _model, options) => {
        if (provider === primary) {
          return recoverPrimary(options?.isFinalFallbackAttempt, visits);
        }
        visits.push("backup");
        return "backup reply";
      },
    });
    expect(result.result).toBe(loaded ? "primary C reply" : "backup reply");
    expect(visits).toEqual(loaded ? ["A", "B", "C"] : ["A", "B", "backup"]);
    expect(auth.loadStore).toHaveBeenCalledTimes(loaded ? 1 : 0);
  },
);

it("uses the healthy direct-key backup without loading an absent profile store", async () => {
  auth.hasStore.mockResolvedValue(false);
  const cfg = config([primary, backup], [`${backup}/backup`]);
  cfg.models!.providers![primary]!.apiKey = "synthetic-primary-key";
  cfg.models!.providers![backup]!.apiKey = "synthetic-backup-key";
  cfg.models!.providers![primary]!.baseUrl = "https://direct-forecast.example.test/v1";
  createProviderRateLimitRequest(
    { provider: primary, id: "primary", baseUrl: cfg.models!.providers![primary]!.baseUrl },
    { apiKey: "synthetic-primary-key" },
  ).observe?.(
    buildEmbeddedRunnerAssistant({
      stopReason: "error",
      errorMessage: "429 Too Many Requests; Retry-After: 120 seconds",
    }),
  );
  const run = vi.fn(async (provider: string) => provider);
  const result = await runWithModelFallback({
    cfg,
    provider: primary,
    model: "primary",
    manifestPlugins: [],
    run,
  });
  expect(result).toMatchObject({ result: backup, provider: backup, model: "backup" });
  expect(run.mock.calls).toEqual([[backup, "backup", expect.anything()]]);
  expect(auth.loadStore).not.toHaveBeenCalled();
});


it("ignores unrelated endpoint cooldowns but stops when the backup account cools", async () => {
  const routed = "arcee";
  const named = "arcee:named";
  const defaultEndpoint = "https://openrouter.ai/api/v1";
  const cfg = config([primary, routed], [`${routed}/backup@${named}`]);
  cfg.models!.providers![primary]!.apiKey = "synthetic-primary";
  cfg.models!.providers![routed] = modelProvider(
    defaultEndpoint,
    [{ ...modelDefinition("backup"), baseUrl: "https://direct.example.test/v1" }],
    { auth: "api-key" },
  );
  delete cfg.auth;
  const blocked = { cooldownReason: "auth" as const, cooldownUntil: Date.now() + 3_600_000 };
  auth.store = {
    version: 1,
    profiles: {
      "openrouter:one": apiKey("openrouter", "synthetic-unrelated"),
      [named]: apiKey(routed, "synthetic-backup"),
    },
    usageStats: { "openrouter:one": blocked },
  };
  const metadataSnapshot = createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "arcee",
        providers: [routed],
        providerAuthAliases: { arcee: { provider: "openrouter", baseUrls: [defaultEndpoint] } },
      },
    ],
  });
  await withPluginRuntimeGenerationScope(
    { metadataSnapshot, pluginRegistry: createEmptyPluginRegistry() },
    async () => {
      const visits: string[] = [];
      const run = () =>
        runWithModelFallback({
          cfg,
          provider: primary,
          model: "primary",
          manifestPlugins: metadataSnapshot,
          run: async (provider, model) => {
            visits.push(`${provider}/${model}`);
            if (provider === primary) {
              throw new FailoverError("Primary model unavailable", {
                reason: "model_not_found",
                provider,
                model,
                status: 404,
              });
            }
            return "backup reply";
          },
        });
      expect((await run()).result).toBe("backup reply");
      expect(visits).toEqual([`${primary}/primary`, "arcee/backup"]);
      auth.store.usageStats![named] = blocked;
      visits.length = 0;
      await expect(run()).rejects.toThrow();
      expect(visits).toEqual([`${primary}/primary`]);
    },
  );
});
