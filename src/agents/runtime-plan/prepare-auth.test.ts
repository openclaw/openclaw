import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { createApiKeyCredential } from "../auth-profiles/credential-fixtures.test-support.js";
import { createOAuthRefreshFence } from "../auth-profiles/oauth-refresh-marker.js";
import { AUTH_PROFILE_COOLDOWN_ERROR_CODE } from "../failover/error.js";
import { resolveAgentHarnessPreparedAuthSupport } from "../harness/support.js";
import { createModelAuthAvailabilityResolver } from "../model-auth-availability.js";
import { providerConfig } from "../model-auth.fixtures.test-support.js";
import { getApiKeyForModelCore, resolveApiKeyForProviderCore } from "../model-auth.js";
import {
  apiKey,
  apiRoute,
  authModel,
  authStore,
  codexHarness,
  createPreparationFixture,
  nativeCodex,
  oauth,
  oneProfile,
  openAIConfig,
  platform,
  setProfileCooldown,
  subscription,
  token,
  userPin,
} from "./auth-fixtures.test-support.js";
import {
  agentRuntimeAuthPlanMatchesTarget,
  canRunPreparedAgentRuntimeAuthAttempt,
  prepareAgentRuntimeAuth,
  preparedAgentRuntimeProfileAttemptHasCandidate,
} from "./prepare-auth.js";
import { prepareAuthFixture } from "./prepare-auth.test-support.js";
import { resolvePreparedRuntimeModelAuth } from "./resolve-auth.js";

const { prepare, preparePlan, expectAuthError } = createPreparationFixture(prepareAuthFixture);
type Params = Parameters<typeof prepare>[0];
const xaiKey = (key: string) => createApiKeyCredential("xai", key);
const pair = () => ({ "openai:platform": apiKey(), "openai:chatgpt": oauth() });
const routedAlias = {
  config: providerConfig("arcee", { baseUrl: "https://api.openai.com/v1" }),
  metadataSnapshot: createPluginMetadataSnapshotFixture({
    plugins: [
      {
        id: "arcee",
        origin: "bundled",
        providerAuthAliases: {
          arcee: { provider: "openai", baseUrls: ["https://api.openai.com/v1"] },
        },
      },
    ],
  }),
};

it.each(["anthropic", "openai", "arcee"])(
  "resolves fallback auth with a session pin owned by %s",
  async (provider) => {
    const store = authStore(
      {
        "session:work": createApiKeyCredential(provider, "synthetic-pinned-key"),
        "openai:default": apiKey("synthetic-fallback-key"),
      },
      { openai: ["openai:default", "session:work"] },
    );
    const { plan, attempts } = prepare({
      ...platform,
      ...routedAlias,
      ...userPin("session:work"),
      authProfileStore: store,
      allowAuthProfileFallback: false,
    });
    const auth = await getApiKeyForModelCore({
      model: authModel(plan),
      cfg: {},
      store,
      profileId: attempts[0]?.profileId,
      lockedProfile: plan.forwardedAuthProfileSource === "user",
    });
    expect(auth).toMatchObject({
      profileId: provider === "openai" ? "session:work" : "openai:default",
      apiKey: provider === "openai" ? "synthetic-pinned-key" : "synthetic-fallback-key",
    });
    expect(plan.forwardedAuthProfileSource).toBe(provider === "openai" ? "user" : "auto");
  },
);

it("keeps a same-provider pin strict when an endpoint alias changes its credential realm", () => {
  expectAuthError({
    ...routedAlias,
    provider: " Arcee ",
    ...userPin("session:work"),
    profiles: oneProfile("session:work", createApiKeyCredential("arcee", "synthetic-pin")),
  }).toThrow(/not configured/u);
});

vi.mock("../../plugins/provider-runtime.js", () => ({
  buildProviderMissingAuthMessageWithPlugin: () => undefined,
  resolveProviderDeprecatedAuthProfileIds: () => [],
  resolveProviderSyntheticAuthWithPlugin: () => undefined,
  shouldDeferProviderSyntheticProfileAuthWithPlugin: () => undefined,
}));

it.each([
  [
    "an identity-only login leaves the inference key available",
    () => ({
      ...platform,
      modelId: "chat-latest",
      profiles: {
        "openai:identity": oauth({ authFlow: "chatgpt-identity" }),
        "openai:platform": apiKey(),
      },
    }),
    { forwardedAuthProfileId: "openai:platform" },
  ],
  [
    "token-sharing OAuth uses public Responses",
    () => ({
      ...platform,
      ...codexHarness,
      ...userPin("openai:shared"),
      profiles: oneProfile("openai:shared", oauth({ authFlow: "chatgpt-token-sharing" })),
    }),
    {
      forwardedAuthProfileId: "openai:shared",
      selectedAuthMode: "oauth",
      selectedAuthFlow: "chatgpt-token-sharing",
      modelRoute: { ...apiRoute, baseUrl: "https://api.openai.com/v1" },
    },
  ],
  [
    "provider preference filters invalid profiles without locking fallback",
    () => ({
      provider: "xai",
      modelId: "grok-4",
      config: { auth: { profiles: { "xai:invalid": { provider: "xai", mode: "oauth" } } } },
      profiles: {
        "xai:invalid": xaiKey("invalid-key"),
        "xai:p1": xaiKey("p1-key"),
        "xai:p2": xaiKey("p2-key"),
      },
      order: { xai: ["xai:invalid", "xai:p1", "xai:p2"] },
      resolveProviderPreferredProfileId: () => "xai:p2",
    }),
    {
      forwardedAuthProfileId: "xai:p2",
      forwardedAuthProfileSource: "auto",
      forwardedAuthProfileCandidateIds: ["xai:p2", "xai:p1"],
    },
  ],
  [
    "provider token binding outranks configured auth and order",
    () => ({
      ...platform,
      config: openAIConfig({ auth: "api-key", apiKey: "openai:bound" }),
      profiles: {
        "openai:bound": token(undefined, Date.now() + 60_000),
        "openai:platform": apiKey(),
      },
      order: { openai: ["openai:platform", "openai:bound"] },
    }),
    {
      forwardedAuthProfileId: "openai:bound",
      forwardedAuthProfileSource: "auto",
      forwardedAuthProfileCandidateIds: ["openai:bound"],
      selectedAuthMode: "token",
      modelRoute: { api: "openai-chatgpt-responses", authRequirement: "subscription" },
    },
  ],
  [
    "AWS SDK mode outranks provider profile binding",
    () => ({
      ...platform,
      config: openAIConfig({ auth: "aws-sdk", apiKey: "openai:bound" }),
      profiles: oneProfile("openai:bound", token(undefined, Date.now() + 60_000)),
    }),
    { forwardedAuthProfileId: undefined, selectedAuthMode: "aws-sdk", modelRoute: apiRoute },
  ],
  [
    "local provider marker is synthetic auth",
    () => ({
      provider: "ollama-remote",
      modelId: "qwen3.5:27b",
      config: providerConfig("ollama-remote", {
        api: "ollama",
        apiKey: "ollama-local",
        baseUrl: "http://192.168.178.122:11434",
      }),
    }),
    { credentialSource: { kind: "direct", evidence: "synthetic", authorization: "declared" } },
  ],
] satisfies [string, () => Params, object][])("%s", (_name, fixture, expected) => {
  expect(preparePlan(fixture())).toMatchObject(expected);
});

it("non-Codex harnesses honor no-host-auth policy", () => {
  const plan = preparePlan({
    provider: "xai",
    modelId: "grok-4",
    config: providerConfig("xai", { auth: "api-key", apiKey: "xai-key" }),
    profiles: { "xai:auto": xaiKey("profile-key") },
    sessionAuthProfileId: "xai:auto",
    sessionAuthProfileSource: "auto",
    harnessId: "native-remote",
    harnessRuntime: "native-remote",
    allowHarnessAuthProfileForwarding: false,
  });
  expect(plan.forwardedAuthProfileId).toBeUndefined();
  expect(plan.selectedAuthMode).toBeUndefined();
});

it.each([
  [
    "user pins cannot cross incompatible routes",
    () => ({
      ...subscription,
      ...userPin("openai:platform"),
      config: openAIConfig({
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
      }),
      profiles: oneProfile("openai:platform", apiKey()),
    }),
    /no route-compatible authentication source/iu,
  ],
  [
    "official authored routes reject unvalidated native auth",
    () => ({
      ...platform,
      ...codexHarness,
      harnessAuthBootstrap: "harness",
      allowHarnessAuthProfileForwarding: false,
      config: openAIConfig({
        auth: "api-key",
        apiKey: "configured-platform-key",
        baseUrl: "https://api.openai.com/v1",
      }),
      env: { OPENAI_API_KEY: "ambient-platform-key" },
      profiles: oneProfile("openai:chatgpt", oauth()),
      order: { openai: ["openai:chatgpt"] },
      sessionAuthProfileId: "openai:chatgpt",
      sessionAuthProfileSource: "auto",
    }),
    /route-compatible authentication source/u,
  ],
  [
    "locked profile requires a harness accepting host auth",
    () => ({
      ...platform,
      ...codexHarness,
      ...userPin("openai:work"),
      profiles: oneProfile("openai:work", apiKey()),
      allowHarnessAuthProfileForwarding: false,
    }),
    /native account instead/u,
  ],
  [
    "incompatible provider binding cannot borrow ordered auth",
    () => ({
      ...platform,
      config: openAIConfig({ apiKey: "openai:oauth" }),
      profiles: { "openai:oauth": oauth(), "openai:platform": apiKey() },
      order: { openai: ["openai:platform"] },
    }),
    /not a compatible bearer profile/u,
  ],
  [
    "ambient OAuth cannot follow incompatible Platform profiles",
    () => ({
      config: openAIConfig({ auth: "oauth" }),
      env: { OPENAI_API_KEY: "ambient-oauth-token" },
      profiles: oneProfile("openai:platform", apiKey("profile-platform-key")),
      order: { openai: ["openai:platform"] },
    }),
    "Explicit auth order for openai has no usable profiles.",
  ],
  [
    "configured auth cannot contradict authored routes",
    () => ({
      ...platform,
      config: openAIConfig({
        auth: "oauth",
        api: "openai-responses",
        baseUrl: "https://api.openai.com/v1",
      }),
    }),
    /not compatible/u,
  ],
] satisfies [string, () => Params, RegExp | string][])("%s", (_name, fixture, error) => {
  expectAuthError(fixture()).toThrow(error);
});

it("does not defer identity-only login to native Codex", () => {
  expect(() =>
    prepareAgentRuntimeAuth({
      ...platform,
      ...codexHarness,
      harnessAuthBootstrap: "harness",
      authProfileStore: authStore(
        oneProfile("openai:identity", oauth({ authFlow: "chatgpt-identity" })),
      ),
    }),
  ).toThrow(/No route-compatible authentication source/);
});

it.each([
  ["observed", false, false],
  ["observed", true, false],
  ["authored", false, true],
  ["authored", true, true],
] as const)(
  "explains incompatible Codex auth for %s route (explicit order=%s)",
  (_name, explicitOrder, authored) => {
    const message = `${
      explicitOrder
        ? "Explicit auth order for openai has no usable profiles."
        : "No route-compatible authentication source is configured for openai."
    } Selected model route requires api-key authentication (openai-responses); configured profiles support subscription authentication. Select a model route compatible with the configured account, or select a compatible account.`;
    expectAuthError({
      ...codexHarness,
      harnessAuthBootstrap: "harness",
      modelId: "fixture-account-only-model",
      profiles: oneProfile("openai:private-account", oauth({ access: "private-access-token" })),
      ...(explicitOrder ? { order: { openai: ["openai:private-account"] } } : {}),
      ...(authored
        ? {
            config: openAIConfig({
              api: "openai-responses",
              baseUrl: "https://private.example/v1",
            }),
          }
        : {
            observedRoutes: [{}, { api: "openai-responses", baseUrl: "https://api.openai.com/v1" }],
          }),
    }).toThrow(expect.objectContaining({ message, reason: "auth", userMessage: message }));
  },
);

it.each([
  [
    "chat-latest",
    oauth(),
    "This model route requires an API key, but this run requires a subscription account. Choose a compatible model route or change the account for this run.",
  ],
  [
    "chat-latest",
    oauth({ authFlow: "chatgpt-identity" }),
    "This account can't run models. Choose another account.",
  ],
  [
    "gpt-5.3-codex-spark",
    oauth({ authFlow: "chatgpt-identity" }),
    "This account can't run models. Choose another account.",
  ],
] as const)(
  "keeps the required account private in route mismatch guidance for %s",
  (modelId, credential, userMessage) => {
    const profileId = "openai:private-account";
    expectAuthError({
      modelId,
      requiredAuthProfileId: profileId,
      profiles: oneProfile(profileId, credential),
    }).toThrow(
      expect.objectContaining({
        message: expect.stringContaining(profileId),
        reason: "auth",
        status: 401,
        userMessage,
      }),
    );
  },
);

it.each(["chat-latest", "gpt-5.3-codex-spark"])(
  "explains a saved identity-only account on %s without requiring that account",
  (modelId) => {
    const profileId = "openai:identity";
    expectAuthError({
      modelId,
      ...userPin(profileId),
      profiles: oneProfile(profileId, oauth({ authFlow: "chatgpt-identity" })),
    }).toThrow(
      expect.objectContaining({
        reason: "auth",
        userMessage: "This account can't run models. Choose another account.",
      }),
    );
  },
);

it("still forwards the selected OAuth profile on an observed subscription route", () => {
  expect(
    preparePlan({
      ...codexHarness,
      harnessAuthBootstrap: "harness",
      modelId: "fixture-account-only-model",
      observedRoutes: [
        {},
        { api: "openai-chatgpt-responses", baseUrl: "https://chatgpt.com/backend-api/codex" },
      ],
      profiles: oneProfile("openai:chatgpt", oauth()),
      order: { openai: ["openai:chatgpt"] },
    }),
  ).toMatchObject({
    forwardedAuthProfileId: "openai:chatgpt",
    selectedAuthMode: "oauth",
    modelRoute: { api: "openai-chatgpt-responses", authRequirement: "subscription" },
  });
});

it.each([
  { provider: "anthropic", mode: "api_key" as const },
  { provider: "openai", mode: "oauth" as const },
])("rejects conflicting binding metadata $provider/$mode", ({ mode, provider }) => {
  expectAuthError({
    config: {
      auth: { profiles: { "openai:bound": { provider, mode } } },
      ...openAIConfig({ apiKey: "openai:bound" }),
    },
    profiles: oneProfile("openai:bound", apiKey("bound-platform-key")),
  }).toThrow(/no usable credentials/u);
});

it("keeps subscription pins ahead of inherited Platform billing", () => {
  const prepared = prepareAgentRuntimeAuth({
    ...platform,
    ...userPin("openai:chatgpt"),
    config: {
      agents: { defaults: { model: "openai/gpt-5.4@openai:platform" } },
      auth: { profiles: { "openai:platform": { provider: "openai", mode: "api_key" } } },
    },
    authProfileStore: authStore({ ...pair(), "openai:platform": apiKey("fixture-key") }),
  });
  expect(prepared.plan).toMatchObject({
    forwardedAuthProfileId: "openai:chatgpt",
    modelRoute: { authRequirement: "subscription" },
  });
  expect(prepared.attempts.map((a) => a.profileId)).toEqual(["openai:chatgpt"]);
});

it("keeps materialized endpoints on their credential provider", () => {
  const config = providerConfig("arcee", { baseUrl: "https://openrouter.ai/api/v1" });
  expect(
    preparePlan({
      provider: "arcee",
      modelId: "trinity-large-thinking",
      modelApi: "openai-completions",
      modelBaseUrl: "https://api.arcee.ai/api/v1",
      config,
      metadataSnapshot: createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "arcee",
            providers: ["arcee"],
            providerAuthAliases: {
              arcee: { provider: "openrouter", baseUrls: ["https://openrouter.ai/api/v1"] },
            },
          },
        ],
      }),
      profiles: {
        "arcee:direct": createApiKeyCredential("arcee", "direct-model-key"),
        "openrouter:routed": createApiKeyCredential("openrouter", "router-model-key"),
      },
    }),
  ).toMatchObject({ providerForAuth: "arcee", forwardedAuthProfileId: "arcee:direct" });
  expect(config.models?.providers?.arcee?.baseUrl).toBe("https://openrouter.ai/api/v1");
});

it.each(["cooldown", "missing"] as const)("fails closed for generic %s profiles", (failure) => {
  const cooldown = failure === "cooldown";
  const store = authStore(
    cooldown
      ? { "xai:p1": xaiKey("p1-key"), "xai:p2": xaiKey("p2-key") }
      : { "xai:backup": xaiKey("backup-key") },
    cooldown ? { xai: ["xai:p1", "xai:p2"] } : undefined,
  );
  if (cooldown) {
    setProfileCooldown(store, "xai:p1", { cooldownReason: "rate_limit", cooldownModel: "grok-4" });
    store.usageStats!["xai:p2"] = { cooldownUntil: Date.now() + 60_000 };
  }
  expectAuthError({
    provider: "xai",
    modelId: "grok-4",
    authProfileStore: store,
    ...(cooldown
      ? { sessionAuthProfileId: "xai:p1", sessionAuthProfileSource: "auto" as const }
      : { config: { auth: { order: { xai: ["xai:missing"] } } } }),
  }).toThrow(
    cooldown
      ? expect.objectContaining({ code: AUTH_PROFILE_COOLDOWN_ERROR_CODE })
      : /explicit auth order.*no usable profiles/iu,
  );
});

it("keeps a pinned pending OAuth fence ahead of siblings", () => {
  const prepared = prepare({
    provider: "xai",
    modelId: "grok-4",
    ...userPin("xai:pending"),
    profiles: {
      "xai:pending": createOAuthRefreshFence({
        profileId: "xai:pending",
        credential: oauth({ provider: "xai", access: "expired-access", expires: 1 }),
      }),
      "xai:backup": xaiKey("backup-key"),
    },
    order: { xai: ["xai:backup"] },
  });
  expect(prepared.attempts.filter((a) => a.kind === "profile").map((a) => a.profileId)).toEqual([
    "xai:pending",
    "xai:backup",
  ]);
});

it("defers ambiguous routes to native Codex auth", () => {
  const plan = preparePlan({ ...subscription, ...codexHarness, harnessAuthBootstrap: "harness" });
  expect({
    harnessAuthProvider: plan.harnessAuthProvider,
    modelRoute: plan.modelRoute,
    credentialSource: plan.credentialSource,
    deferredRouteSupport: plan.deferredRouteSupport,
  }).toEqual({
    harnessAuthProvider: "openai",
    modelRoute: undefined,
    credentialSource: undefined,
    deferredRouteSupport: {
      requestTransportOverrides: "none",
      runtimePolicy: { compatibleIds: ["openclaw", "codex"] },
    },
  });
  expect(resolveAgentHarnessPreparedAuthSupport({ plan })).toEqual({ source: "harness" });
});

it("keeps automatic retries on sign-ins even when only the pasted key is listed", () => {
  const { attempts } = prepare({
    ...subscription,
    config: { auth: { profiles: { "openai:platform": { provider: "openai", mode: "api_key" } } } },
    profiles: { ...pair(), "openai:other": oauth() },
    env: { OPENAI_API_KEY: "ambient-key" },
    sessionAuthProfileId: "openai:platform",
    sessionAuthProfileSource: "auto",
  });
  expect(attempts.map((attempt) => attempt.plan.forwardedAuthProfileId)).toEqual([
    "openai:chatgpt",
    "openai:other",
  ]);
});

it("keeps an expired sign-in from unlocking stored or ambient keys", () => {
  expectAuthError({
    ...subscription,
    profiles: { ...pair(), "openai:chatgpt": oauth({ refreshExpiresAt: 1 }) },
    env: { OPENAI_API_KEY: "ambient-key" },
  }).toThrow(/sign in.*openai:chatgpt/iu);
});

it.each([undefined, "unchosen-key"])(
  "keeps the configured Claude token after sign-in expiry with environment key %s",
  async (key) => {
    const provider = "anthropic";
    const modelId = "claude-sonnet-4-6";
    const cfg = providerConfig(provider, { auth: "token", apiKey: "configured-token" });
    const store = authStore({
      "anthropic:old": oauth({ provider, expires: 1, refreshExpiresAt: 1 }),
    });
    const env = { ANTHROPIC_OAUTH_TOKEN: undefined, ANTHROPIC_API_KEY: key };
    const available = createModelAuthAvailabilityResolver({ cfg, authStore: store, env });
    expect.soft(available.evaluateModelAuth(provider, { modelId }).availability).toBe(true);
    await withEnvAsync(env, async () => {
      const expected = { mode: "token", apiKey: "configured-token" };
      const resolved = resolveApiKeyForProviderCore({ provider, modelId, store, cfg });
      await expect.soft(resolved).resolves.toMatchObject(expected);
      const auth = { provider, modelId, config: cfg, authProfileStore: store, env };
      const { plan } = prepareAgentRuntimeAuth(auth);
      const model = {
        ...authModel(plan),
        provider,
        id: modelId,
        api: "anthropic-messages" as const,
        baseUrl: "https://api.anthropic.com",
      };
      const attempt = await resolvePreparedRuntimeModelAuth({ plan, model, cfg, store });
      expect(attempt.auth).toMatchObject(expected);
    });
  },
);

it("keeps Claude’s environment sign-in available after a saved sign-in expires", async () => {
  const provider = "anthropic";
  const modelId = "claude-sonnet-4-6";
  const authProfileStore = authStore({
    "anthropic:old": oauth({ provider, expires: 1, refreshExpiresAt: 1 }),
  });
  const env = { ANTHROPIC_API_KEY: "paid-key", ANTHROPIC_OAUTH_TOKEN: "working-sign-in" };
  const auth = { provider, modelId, config: {}, authProfileStore };
  await withEnvAsync(env, async () => {
    expect(prepareAgentRuntimeAuth({ ...auth, env }).attempts).toMatchObject([{ kind: "direct" }]);
    const order = ["anthropic:manual", "anthropic:old"];
    const config = { auth: { order: { anthropic: order } } };
    const mixed = authStore({
      ...authProfileStore.profiles,
      "anthropic:manual": createApiKeyCredential(provider, "shared"),
    });
    const pending = authStore(mixed.profiles, { anthropic: order });
    expect(
      prepareAgentRuntimeAuth({ ...auth, env, authProfileStore: pending }).attempts,
    ).toMatchObject([{ kind: "direct" }]);
    mixed.generatedOrder = { anthropic: JSON.stringify(order) };
    const upgraded = { ...auth, config, env, authProfileStore: mixed };
    expect(prepareAgentRuntimeAuth(upgraded).attempts).toMatchObject([{ kind: "direct" }]);
    const available = createModelAuthAvailabilityResolver({ cfg: config, authStore: mixed, env });
    expect(available.evaluateModelAuth(provider, { modelId }).availability).toBe(true);
    const pasted = authStore({ "anthropic:manual": createApiKeyCredential(provider, "shared") });
    expect(
      prepareAgentRuntimeAuth({ ...auth, env, authProfileStore: pasted }).attempts,
    ).toMatchObject([{ kind: "direct" }]);
    await expect(
      resolveApiKeyForProviderCore({ provider, modelId, store: authProfileStore, cfg: {} }),
    ).resolves.toMatchObject({ mode: "oauth", apiKey: env.ANTHROPIC_OAUTH_TOKEN });
  });
  const status = (environment: NodeJS.ProcessEnv) =>
    createModelAuthAvailabilityResolver({
      cfg: {},
      authStore: authProfileStore,
      env: environment,
    }).evaluateModelAuth(provider, { modelId }).availability;
  expect(status(env)).toBe(true);
  expect(status({ ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY })).toBe(false);
});

it("does not hide Platform cooldown behind clear OAuth or literal fallback", () => {
  const store = authStore(pair(), { openai: ["openai:chatgpt", "openai:platform"] });
  setProfileCooldown(store, "openai:platform");
  expectAuthError({
    routeIntent: { authRequirement: "api-key", source: "explicit" },
    config: openAIConfig({ apiKey: "configured-platform-key" }),
    authProfileStore: store,
  }).toThrow(
    expect.objectContaining({
      message: expect.stringContaining("temporarily unavailable"),
      code: AUTH_PROFILE_COOLDOWN_ERROR_CODE,
      profileId: "openai:platform",
    }),
  );
});

it("keeps same-route candidates ahead of interleaved fallbacks", () => {
  const prepared = prepare({
    ...platform,
    ...codexHarness,
    config: {
      secrets: {
        providers: { vault: { source: "file", path: "/tmp/secrets.json", mode: "json" } },
      },
    } as OpenClawConfig,
    profiles: {
      "openai:invalid": {
        type: "api_key",
        provider: "openai",
        keyRef: { source: "env", provider: "vault", id: "OPENAI_API_KEY" },
      },
      "openai:subscription-missing": {
        type: "token",
        provider: "openai",
        tokenRef: { source: "file", provider: "vault", id: "/chatgpt/token" },
      },
      "openai:platform": apiKey(),
      "openai:subscription-backup": token(),
    },
    order: {
      openai: [
        "openai:invalid",
        "openai:subscription-missing",
        "openai:platform",
        "openai:subscription-backup",
      ],
    },
  });
  expect(prepared.plan.forwardedAuthProfileCandidateIds).toEqual([
    "openai:subscription-missing",
    "openai:subscription-backup",
  ]);
  expect(prepared.attempts.map((a) => [a.profileId, a.plan.modelRoute?.authRequirement])).toEqual([
    ["openai:subscription-missing", "subscription"],
    ["openai:subscription-backup", "subscription"],
    ["openai:platform", "api-key"],
  ]);
});

it.each(["profile", "secret-ref"] as const)(
  "prepares and resolves %s Platform auth",
  async (source) => {
    const profile = source === "profile",
      id = "openai:platform-backup";
    if (!profile) {
      vi.stubEnv("OPENAI_API_KEY", "");
      vi.stubEnv("OPENAI_PLATFORM_KEY", "secret-ref-platform-key");
    }
    const readAmbientKey = vi.fn(() => undefined);
    const env = Object.defineProperty(
      { OPENAI_PLATFORM_KEY: "secret-ref-platform-key" },
      "OPENAI_API_KEY",
      { get: readAmbientKey },
    );
    const config = openAIConfig({
      apiKey: profile
        ? "configured-platform-key"
        : { source: "env", provider: "default", id: "OPENAI_PLATFORM_KEY" },
    });
    const store = authStore(
      profile ? oneProfile(id, apiKey("profile-platform-key")) : {},
      profile ? { openai: [id] } : undefined,
    );
    const { plan, attempts } = prepare({
      ...subscription,
      config,
      authProfileStore: store,
      env,
    });
    expect(plan).toMatchObject({
      selectedAuthMode: profile ? "api_key" : "api-key",
      modelRoute: apiRoute,
    });
    if (profile) {
      expect(readAmbientKey).toHaveBeenCalled();
      expect(plan).toMatchObject({
        forwardedAuthProfileId: id,
        forwardedAuthProfileCandidateIds: [id],
      });
      expect(attempts).toEqual([
        { kind: "profile", profileId: id, plan },
        {
          kind: "direct",
          allowAuthProfileFallback: false,
          requiresPriorProfileAttempt: true,
          plan: expect.objectContaining({
            forwardedAuthProfileId: undefined,
            selectedAuthMode: "api-key",
            modelRoute: expect.objectContaining(apiRoute),
            credentialSource: {
              kind: "direct",
              evidence: "provider-config",
              authorization: "declared",
            },
          }),
        },
      ]);
      expect(attempts.map((a) => a.plan.credentialSource)).toEqual([
        { kind: "profile" },
        { kind: "direct", evidence: "provider-config", authorization: "declared" },
      ]);
    } else {
      expect(readAmbientKey).not.toHaveBeenCalled();
      expect(attempts).toEqual([
        {
          kind: "direct",
          plan,
          allowAuthProfileFallback: false,
          requiresPriorProfileAttempt: false,
        },
      ]);
      expect(plan).toMatchObject({
        forwardedAuthProfileId: undefined,
        credentialSource: { kind: "direct", evidence: "environment", authorization: "declared" },
        modelRoute: { baseUrl: "https://api.openai.com/v1" },
      });
      const serialized = JSON.stringify(plan.credentialSource);
      expect(serialized).not.toContain("secret-ref-platform-key");
      expect(serialized).not.toContain("OPENAI_PLATFORM_KEY");
    }
    const resolvedAuth = await getApiKeyForModelCore({
      model: authModel(plan),
      cfg: config,
      store,
      profileId: attempts[0]?.profileId,
      allowAuthProfileFallback: attempts[0]?.allowAuthProfileFallback,
      ...(profile ? { lockedProfile: true } : {}),
    });
    expect(resolvedAuth).toMatchObject({
      apiKey: profile ? "profile-platform-key" : "secret-ref-platform-key",
      source: profile
        ? "profile:openai:platform-backup"
        : "env: OPENAI_PLATFORM_KEY (models.json secretref)",
      mode: "api-key",
    });
    expect(resolvedAuth.profileId).toBe(profile ? id : undefined);
  },
);

it("does not unlock direct fallback when profiles cool down before dispatch", () => {
  const store = authStore(oneProfile("openai:platform", apiKey("profile-platform-key")), {
    openai: ["openai:platform"],
  });
  const [profileAttempt, directAttempt] = prepare({
    config: openAIConfig({ apiKey: "configured-platform-key" }),
    authProfileStore: store,
  }).attempts;
  if (profileAttempt?.kind !== "profile" || directAttempt?.kind !== "direct") {
    throw new Error("expected profile and direct attempts");
  }
  setProfileCooldown(store, "openai:platform");
  expect(
    preparedAgentRuntimeProfileAttemptHasCandidate({
      attempt: profileAttempt,
      store,
      modelId: "gpt-5.5",
    }),
  ).toBe(false);
  expect(
    [false, true].map((priorProfileAttempted) =>
      canRunPreparedAgentRuntimeAuthAttempt({ attempt: directAttempt, priorProfileAttempted }),
    ),
  ).toEqual([false, true]);
});

it("preserves explicit environment endpoints", () => {
  expect(
    preparePlan({
      ...platform,
      env: { OPENAI_API_KEY: "platform-key", OPENAI_BASE_URL: "https://relay.example.test/v1" },
    }).modelRoute,
  ).toEqual({
    provider: "openai",
    modelId: "gpt-5.5",
    ...apiRoute,
    baseUrl: "https://relay.example.test/v1",
    requestTransportOverrides: "none",
    runtimePolicy: { compatibleIds: ["openclaw"] },
  });
});

it("keeps retries behind virtual Codex user pins", () => {
  const prepared = prepare({
    ...nativeCodex,
    ...userPin("openai:p1"),
    profiles: { "openai:p1": token("p1-token"), "openai:p2": apiKey("p2-key") },
    order: { openai: ["openai:p2", "openai:p1"] },
  });
  expect(
    prepared.attempts
      .filter((a) => a.kind === "profile")
      .map((a) => [a.profileId, a.plan.forwardedAuthProfileSource]),
  ).toEqual([
    ["openai:p1", "user"],
    ["openai:p2", "auto"],
  ]);
});

it.each(["incompatible", "missing"] as const)("rejects %s virtual Codex selections", (failure) => {
  const incompatible = failure === "incompatible",
    profileId = incompatible ? "amazon-bedrock:default" : "openai:missing";
  expectAuthError({
    ...nativeCodex,
    ...userPin(profileId),
    ...(incompatible ? { requiredAuthProfileId: profileId } : {}),
    config: {
      auth: {
        profiles: {
          [profileId]: incompatible
            ? { provider: "amazon-bedrock", mode: "aws-sdk" }
            : { provider: "openai", mode: "oauth" },
        },
      },
      ...(incompatible
        ? providerConfig("amazon-bedrock", {
            auth: "aws-sdk",
            baseUrl: "https://bedrock.example.test",
          })
        : {}),
    },
  }).toThrow(
    incompatible
      ? /not configured for openai/u
      : expect.objectContaining({
          code: "selected_auth_profile_unavailable",
          reason: "auth",
          status: undefined,
        }),
  );
});

it("does not reuse routed plans for other compaction models", () => {
  const plan = preparePlan({ env: { OPENAI_API_KEY: "platform-key" } });
  expect(
    ["gpt-5.5", "gpt-5.6"].map((modelId) =>
      agentRuntimeAuthPlanMatchesTarget(plan, { provider: "openai", modelId }),
    ),
  ).toEqual([true, false]);
});
