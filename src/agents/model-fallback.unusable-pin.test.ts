import { expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  createFailedOAuthRefreshFence,
  createOAuthRefreshFence,
} from "./auth-profiles/oauth-refresh-marker.js";
import type { AuthProfileStore } from "./auth-profiles/types.js";
import { model as modelDefinition } from "./model-catalog-fixtures.test-support.js";
import { resolveModelCandidateChain } from "./model-fallback-candidates.js";
import { prepareModelFallbackRateLimit } from "./model-fallback-rate-limit.js";
import { prepareAgentRuntimeAuth } from "./runtime-plan/prepare-auth.js";

const definition = (id: string) =>
  modelDefinition(id, id, { contextWindow: 16000, maxTokens: 1000 });

it("rejects a linked account with a conflicting provider declaration instead of rotating", () => {
  const provider = "pin-runtime-fixture";
  const selected = "linked-account";
  const config: OpenClawConfig = {
    plugins: { enabled: false },
    auth: {
      profiles: { [selected]: { provider: "other", mode: "token" } },
      order: { [provider]: ["automatic-account"] },
    },
  };
  const store: AuthProfileStore = {
    version: 1,
    profiles: {
      [selected]: { type: "token", provider, token: "synthetic-selected" },
      "automatic-account": { type: "token", provider, token: "synthetic-automatic" },
    },
  };
  expect(() =>
    prepareAgentRuntimeAuth({
      provider,
      modelId: "model",
      config,
      env: {},
      authProfileStore: store,
      sessionAuthProfileId: selected,
      sessionAuthProfileSource: "user-link",
    }),
  ).toThrow(`Auth profile "${selected}" is not configured for ${provider}.`);
});

it.each(["missing", "expired-token", "failed-refresh"] as const)(
  "does not shorten primary recovery for a backup with a %s account",
  (failure) => {
    const provider = "pin-recovery-fixture";
    const profileId = `${provider}:backup`;
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      models: {
        providers: {
          [provider]: {
            api: "openai-completions",
            apiKey: "synthetic-primary-key",
            auth: "api-key",
            baseUrl: "https://pin-recovery.invalid/v1",
            models: ["primary", "backup"].map(definition),
          },
        },
      },
    };
    const candidates = resolveModelCandidateChain({
      cfg,
      provider,
      model: "primary",
      fallbacksOverride: [`${provider}/backup@${profileId}`],
      manifestPlugins: [],
    });
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        [profileId]:
          failure === "expired-token"
            ? { type: "token", provider, token: "synthetic-expired-token", expires: 1 }
            : createFailedOAuthRefreshFence(
                createOAuthRefreshFence({
                  profileId,
                  credential: {
                    type: "oauth",
                    provider,
                    access: "synthetic-access",
                    refresh: "synthetic-refresh",
                    expires: 1,
                  },
                }),
              ),
      },
    };
    if (failure === "missing") {
      delete store.profiles[profileId];
    }
    const prepare = (authStore: AuthProfileStore | null = store, runtime?: string) =>
      prepareModelFallbackRateLimit(candidates, {
        cfg,
        authStore,
        resolveAgentHarnessRuntimeOverride: runtime ? () => runtime : undefined,
      });
    expect(prepare().isFinalAttempt(candidates, 0, new Set())).toBe(true);
    if (failure === "missing") {
      expect(prepare(null).isFinalAttempt(candidates, 0, new Set())).toBe(false);
      expect(prepare(store, "external-harness").isFinalAttempt(candidates, 0, new Set())).toBe(
        false,
      );
    }
    store.profiles[profileId] = { type: "token", provider, token: "synthetic-reconnected-token" };
    expect(prepare().isFinalAttempt(candidates, 0, new Set())).toBe(false);
  },
);

it.each(["known", "unknown"] as const)(
  "scopes selected accounts with %s origin and evaluates named backups independently",
  (origin) => {
    const providers = ["scope-primary", "scope-backup", "scope-last"];
    const cfg: OpenClawConfig = {
      plugins: { enabled: false },
      models: {
        providers: Object.fromEntries(
          providers.map((provider) => [
            provider,
            {
              api: "openai-completions" as const,
              apiKey: "synthetic-healthy-key",
              auth: "api-key" as const,
              baseUrl: `https://${provider}.invalid/v1`,
              models: [definition("model")],
            },
          ]),
        ),
      },
    };
    const store: AuthProfileStore = { version: 1, profiles: {} };
    const context = {
      cfg,
      provider: origin === "known" ? "scope-primary" : undefined,
      authStore: store,
      userLockedAuthProfileId: "orphaned-account",
    };
    const resolve = (last: string) =>
      resolveModelCandidateChain({
        cfg,
        provider: "scope-primary",
        model: "model",
        fallbacksOverride: ["scope-backup/model", last],
        manifestPlugins: [],
      });
    const ordinary = resolve("scope-last/model");
    const ordinaryPlan = prepareModelFallbackRateLimit(ordinary, context);
    expect(ordinaryPlan.isFinalAttempt(ordinary, 0, new Set())).toBe(false);
    expect(ordinaryPlan.isFinalAttempt(ordinary, 1, new Set())).toBe(false);

    const named = resolve("scope-last/model@named-backup-account");
    const prepare = () => prepareModelFallbackRateLimit(named, context);
    expect(prepare().isFinalAttempt(named, 1, new Set())).toBe(true);
    store.profiles["named-backup-account"] = {
      type: "token",
      provider: "scope-last",
      token: "synthetic-expired-token",
      expires: 1,
    };
    expect(prepare().isFinalAttempt(named, 0, new Set())).toBe(false);
    expect(prepare().isFinalAttempt(named, 1, new Set())).toBe(true);
    store.profiles["named-backup-account"] = {
      type: "token",
      provider: "scope-last",
      token: "synthetic-healthy-token",
    };
    expect(prepare().isFinalAttempt(named, 1, new Set())).toBe(false);
    context.userLockedAuthProfileId = "named-backup-account";
    store.profiles["named-backup-account"].expires = 1;
    expect(
      prepareModelFallbackRateLimit(ordinary, context).isFinalAttempt(ordinary, 1, new Set()),
    ).toBe(true);
  },
);
