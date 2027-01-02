import fs from "node:fs/promises";
import path from "node:path";
import type { Model } from "openclaw/plugin-sdk/llm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAutoCleanupTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import type { ModelProviderConfig, OpenClawConfig } from "../config/types.js";
import * as currentPluginMetadata from "../plugins/current-plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { writeConfigMachineState } from "../state/config-machine-state-write.js";
import { connectUserModelAccount } from "../state/user-model-accounts.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { withEnvAsync } from "../test-utils/env.js";
import { withOpenClawTestState } from "../test-utils/openclaw-test-state.js";
import {
  createApiKeyCredential as keyCredential,
  createAuthProfileStoreFixture as authStore,
  createOAuthRefreshCredential,
} from "./auth-profiles/credential-fixtures.test-support.js";
import { refreshAuthProfileFileState } from "./auth-profiles/file-state.js";
import { clearAuthProfileMigrationDiagnostics } from "./auth-profiles/legacy-source-diagnostic.js";
import { prepareSharedAuthStoreOwnershipForNative } from "./auth-profiles/path-resolve.native.js";
import {
  clearRuntimeAuthProfileStoreSnapshots,
  replaceRuntimeAuthProfileStoreSnapshots,
} from "./auth-profiles/runtime-snapshots.js";
import {
  inspectPersistedAuthProfileStoreRaw,
  writePersistedAuthProfileStoreRaw,
} from "./auth-profiles/sqlite.js";
import { ensureAuthProfileStore } from "./auth-profiles/store-runtime.js";
import type { OAuthCredential } from "./auth-profiles/types.js";
import { upsertAuthProfileWithLockOrThrow } from "./auth-profiles/upsert-with-lock.js";
import { resolveInlineProviderApiKeyUsageId } from "./auth-profiles/usage.js";
import { resolveLegacyInheritedAuthDir } from "./legacy-inherited-auth-dir.js";
import {
  configFor,
  configForProviders,
  modelDefinition,
  providerEntry,
} from "./model-auth.fixtures.test-support.js";
import {
  createRuntimeProviderAuthLookup,
  getApiKeyForModelCore as resolveModelAuth,
  hasAvailableAuthForProvider as hasAuth,
  hasRuntimeAvailableProviderAuth,
  prepareRuntimeAvailableProviderAuth,
  resolveApiKeyForProviderCore as resolveAuth,
  resolveEnvApiKey,
} from "./model-auth.js";
import { scopeModelCatalogAuth } from "./model-catalog-auth-scope.js";

function withAuthState(
  run: Parameters<typeof withOpenClawTestState>[1],
  options: Partial<Parameters<typeof withOpenClawTestState>[0]> = {},
) {
  return withOpenClawTestState(
    { layout: "state-only", prefix: "openclaw-auth-", agentEnv: "main", ...options },
    run,
  );
}

function model(id: string, api: Model["api"], extra: Partial<Model> = {}): Model {
  return { id, provider: "openai", api, ...extra } as Model;
}

vi.mock("../plugins/setup-registry.js", () => ({
  resolvePluginSetupProviderCore: ({ provider }: { provider: string; env: NodeJS.ProcessEnv }) => {
    if (provider !== "anthropic-vertex") {
      return undefined;
    }
    return {
      resolveConfigApiKey: ({ env }: { env: NodeJS.ProcessEnv }) =>
        ["1", "true"].includes(env.ANTHROPIC_VERTEX_USE_GCP_METADATA?.trim().toLowerCase() ?? "")
          ? "gcp-vertex-credentials"
          : undefined,
    };
  },
}));

const providerEnvCandidates = vi.hoisted(() => ({
  anthropic: ["ANTHROPIC_OAUTH_TOKEN", "ANTHROPIC_API_KEY"],
  "google-vertex": ["GOOGLE_CLOUD_API_KEY"],
  "demo-local": ["DEMO_LOCAL_API_KEY"],
  openai: ["OPENAI_API_KEY"],
  zai: ["ZAI_API_KEY", "Z_AI_API_KEY"],
}));

// mock-isolation: Auth precedence fixtures define every provider credential source.
vi.mock("./model-auth-env-vars.js", () => {
  const authEvidenceMap = {
    "google-vertex": [
      {
        type: "local-file-with-env",
        fileEnvVar: "GOOGLE_APPLICATION_CREDENTIALS",
        fallbackPaths: ["${HOME}/.config/gcloud/application_default_credentials.json"],
        requiresAnyEnv: ["GOOGLE_CLOUD_PROJECT", "GCLOUD_PROJECT"],
        requiresAllEnv: ["GOOGLE_CLOUD_LOCATION"],
        credentialMarker: "gcp-vertex-credentials",
        source: "gcloud adc",
      },
    ],
  } satisfies Record<string, readonly unknown[]>;
  return {
    resolveProviderEnvAuthLookupMaps: () => ({
      aliasMap: {},
      envCandidateMap: providerEnvCandidates,
      authEvidenceMap,
      setupProviderFallbackRefs: ["anthropic-vertex"],
    }),
  };
});

vi.mock("../plugins/plugin-metadata-snapshot-required.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/plugin-metadata-snapshot-required.js")>()),
  listKnownProviderAuthEnvVarNamesRuntime: () => [
    ...new Set(Object.values(providerEnvCandidates).flat()),
  ],
}));

// mock-isolation: Profile and environment precedence fixtures define every credential source, excluding live provider overlays.
vi.mock("../plugins/provider-external-auth-core.js", async () =>
  (await import("../plugins/provider-external-auth.test-support.js")).createExternalAuthMock(),
);

// mock-isolation: OAuth fixtures use stored credentials without loading installed provider runtimes.
vi.mock("../plugins/provider-runtime.runtime.js", () => ({
  formatProviderAuthProfileApiKeyWithPlugin: async () => undefined,
  resolveProviderOAuthCredentialWithPlugin: async () => ({ status: "unhandled" as const }),
  resolveProviderOAuthRefreshCapabilityWithPlugin: async () => ({ status: "unhandled" as const }),
}));

// mock-isolation: Profile precedence fixtures control provider policy without loading installed plugins.
vi.mock("../plugins/provider-runtime.js", () => ({
  buildProviderMissingAuthMessageWithPlugin: () => undefined,
  resolveProviderDeprecatedAuthProfileIds: ({ provider }: { provider: string }) =>
    provider === "anthropic" || provider === "claude-cli" ? ["anthropic:claude-cli"] : [],
  prepareProviderSyntheticAuthWithPlugin: async () => undefined,
  resolveProviderSyntheticAuthWithPlugin: () => undefined,
  shouldDeferProviderSyntheticProfileAuthWithPlugin: (params: {
    provider: string;
    context: { resolvedApiKey?: string };
  }) => params.provider === "demo-local" && params.context.resolvedApiKey?.trim() === "demo-local",
}));

vi.mock("../plugins/providers.js", () => ({
  resolveOwningPluginIdsForProvider: ({ provider }: { provider: string }) =>
    provider === "openai" ? ["openai"] : [],
  resolveOwningPluginIdsForProviderRef: ({ provider }: { provider: string }) =>
    provider === "openai" ? ["openai"] : [],
}));

const cliCredentialMocks = vi.hoisted(() => ({
  readCodexCliCredentialsCached: vi.fn<(options?: unknown) => OAuthCredential | null>(() => null),
  readMiniMaxCliCredentialsCached: vi.fn<(options?: unknown) => OAuthCredential | null>(() => null),
}));

vi.mock("./cli-credentials.js", () => cliCredentialMocks);

beforeEach(() => {
  prepareSharedAuthStoreOwnershipForNative();
  clearRuntimeAuthProfileStoreSnapshots();
  cliCredentialMocks.readCodexCliCredentialsCached.mockReset().mockReturnValue(null);
  cliCredentialMocks.readMiniMaxCliCredentialsCached.mockReset().mockReturnValue(null);
});

afterEach(() => {
  clearRuntimeAuthProfileStoreSnapshots();
  clearRuntimeConfigSnapshot();
});

const tempDirs = useAutoCleanupTempDirTracker(afterEach);

const oauthFixture = {
  access: "access-token",
  refresh: "refresh-token",
  expires: Date.now() + 30 * 60 * 1000,
  accountId: "acct_123",
};

const routerUrl = "https://openrouter.ai/api/v1";

function keyStore(provider: string, key: string, profileId = `${provider}:default`) {
  return authStore({ [profileId]: keyCredential(provider, key) });
}

function completionProvider(baseUrl: string, options: Partial<ModelProviderConfig> = {}) {
  return providerEntry(baseUrl, { api: "openai-completions", ...options });
}

const BEDROCK_PROVIDER_CFG = configFor(
  "amazon-bedrock",
  "https://bedrock-runtime.us-east-1.amazonaws.com",
  {
    api: "bedrock-converse-stream",
    auth: "aws-sdk",
  },
);

const BEDROCK_PROVIDER_CFG_WITH_PROFILE = {
  ...BEDROCK_PROVIDER_CFG,
  auth: {
    order: { "amazon-bedrock": ["amazon-bedrock:default"] },
    profiles: {
      "amazon-bedrock:default": {
        provider: "amazon-bedrock",
        mode: "aws-sdk",
      },
    },
  },
} satisfies OpenClawConfig;

describe("explicit profile provider binding", () => {
  it.each([
    [
      "API key",
      keyCredential("personal-provider", "synthetic-personal-key"),
      { apiKey: "synthetic-personal-key" },
    ],
    [
      "OAuth",
      createOAuthRefreshCredential(oauthFixture),
      { apiKey: oauthFixture.access, accountId: oauthFixture.accountId },
    ],
  ] as const)(
    "resolves personal %s identity without a shared-store credential",
    async (_mode, credential, expected) => {
      await withAuthState(async (state) => {
        const owner = ensureProfileForEmail("person@example.test");
        const { authProfileId } = connectUserModelAccount({
          ownerProfileId: owner.id,
          credential,
          assertCurrent() {},
        });
        const params = {
          profileId: authProfileId,
          lockedProfile: true,
          cfg: {},
          agentDir: state.agentDir(),
          store: authStore({}),
        };
        await expect(
          resolveAuth({ ...params, provider: credential.provider }),
        ).resolves.toMatchObject({ ...expected, profileId: authProfileId });
        await expect(resolveAuth({ ...params, provider: "foreign-provider" })).rejects.toThrow(
          `Auth profile "${authProfileId}" is not compatible`,
        );
        expect(params.store.profiles).not.toHaveProperty(authProfileId);
      });
    },
  );

  it.each([false, true])(
    "rejects a foreign profile before resolving its secret (locked=%s)",
    async (lockedProfile) => {
      await expect(
        resolveAuth({
          provider: "target-provider",
          profileId: "foreign:default",
          lockedProfile,
          cfg: configFor("target-provider", "https://target.example.test/v1", {
            apiKey: "synthetic-config-fallback",
          }),
          store: authStore({
            "foreign:default": {
              type: "api_key",
              provider: "foreign-provider",
              keyRef: { source: "env", provider: "default", id: "UNMATERIALIZED_FOREIGN_KEY" },
            },
            "target:default": keyCredential("target-provider", "synthetic-compatible-key"),
          }),
        }),
      ).rejects.toThrow('Auth profile "foreign:default" is not compatible');
    },
  );

  it.each(["target-provider", "cloud-alias"])(
    "keeps compatible explicit %s profiles",
    async (provider) => {
      const snapshot = createPluginMetadataSnapshotFixture({
        plugins: [
          {
            id: "target-provider",
            origin: "global",
            providerAuthAliases: { "cloud-alias": "target-provider" },
          },
        ],
      });
      const metadata = vi
        .spyOn(currentPluginMetadata, "getCurrentPluginMetadataSnapshot")
        .mockReturnValue(snapshot);
      try {
        await expect(
          resolveAuth({
            provider,
            profileId: "target:default",
            lockedProfile: true,
            cfg: {},
            store: authStore({
              "target:default": keyCredential("target-provider", "synthetic-selected-key"),
            }),
          }),
        ).resolves.toMatchObject({ apiKey: "synthetic-selected-key", profileId: "target:default" });
      } finally {
        metadata.mockRestore();
      }
    },
  );
});

it.each(["amazon-bedrock:default", undefined])(
  "resolves config-only AWS SDK auth with explicit profile %s",
  async (profileId) => {
    const resolved = await resolveAuth({
      provider: "amazon-bedrock",
      profileId,
      store: authStore({}),
      cfg: BEDROCK_PROVIDER_CFG_WITH_PROFILE,
    });
    expect(resolved).toMatchObject({
      mode: "aws-sdk",
      profileId: "amazon-bedrock:default",
      source: "profile:amazon-bedrock:default",
    });
    expect(resolved.apiKey).toBeUndefined();
  },
);

function cooldownStore(
  provider: string,
  profiles: import("./auth-profiles.js").AuthProfileStore["profiles"] = {},
) {
  return {
    ...authStore(profiles),
    usageStats: {
      [resolveInlineProviderApiKeyUsageId(provider)]: {
        disabledUntil: Date.now() + 60_000,
        disabledReason: "billing" as const,
      },
    },
  };
}

function buildDemoLocalStore(keys: string[]) {
  return authStore(
    Object.fromEntries(
      keys.map((key, index) => [
        index === 0 ? "demo-local:default" : `demo-local:${index + 1}`,
        keyCredential("demo-local" as const, key),
      ]),
    ),
  );
}

function buildDemoLocalProviderCfg(apiKey: string) {
  return configFor("demo-local", "https://local-provider.example", {
    api: "openai-completions",
    apiKey,
  });
}

it.each([
  ["shared read-through", "shared-state-key", false, undefined],
  ["legacy main authority", "legacy-main-key", true, undefined],
  ["agent-local override", "shared-state-key", false, "agent-local-key"],
] as const)("preserves %s", async (_name, baseKey, legacy, localKey) => {
  await withAuthState(
    async (state) => {
      const profileId = "openai:manual";
      const mainAgentDir = state.agentDir();
      const agentDir = state.agentDir("worker");
      const credential = keyCredential("openai", baseKey);

      if (legacy) {
        writePersistedAuthProfileStoreRaw(authStore({ [profileId]: credential }), mainAgentDir);
      }
      await upsertAuthProfileWithLockOrThrow({
        profileId,
        credential,
        agentDir: mainAgentDir,
      });
      if (localKey) {
        writePersistedAuthProfileStoreRaw(
          authStore({ [profileId]: { ...credential, key: localKey } }),
          agentDir,
        );
      }

      expect(inspectPersistedAuthProfileStoreRaw(mainAgentDir).status).toBe(
        legacy ? "readable" : "missing",
      );
      expect(inspectPersistedAuthProfileStoreRaw(agentDir).status).toBe(
        localKey ? "readable" : "missing",
      );

      const inheritedAuthDir = resolveLegacyInheritedAuthDir({}, state.env);
      const store = ensureAuthProfileStore(agentDir, {
        allowKeychainPrompt: false,
        syncExternalCli: false,
        ...(inheritedAuthDir ? { inheritedAuthDir } : {}),
      });
      const resolved = await resolveAuth({ provider: "openai", cfg: {}, agentDir, store });

      expect(resolved).toMatchObject({
        apiKey: localKey ?? baseKey,
        source: `profile:${profileId}`,
      });
    },
    { env: { OPENAI_API_KEY: undefined } },
  );
});

describe("missing provider auth recovery", () => {
  const providerId = "fixture-oauth";
  const baseUrl = "https://oauth.example.test/v1";
  const oauthChoice = {
    provider: providerId,
    method: "browser",
    choiceId: "fixture-sign-in",
    appGuidedAuth: "oauth" as const,
  };

  function metadataFixture(mixedMethods = false) {
    return createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: providerId,
          origin: "global",
          providers: [providerId],
          providerAuthAliases: { "fixture-alias": providerId },
          providerAuthChoices: [
            oauthChoice,
            ...(mixedMethods
              ? [
                  {
                    provider: providerId,
                    method: "api-key",
                    choiceId: "fixture-key",
                    appGuidedSecret: true,
                  },
                ]
              : []),
          ],
          modelCatalog: {
            providers: {
              [providerId]: {
                baseUrl,
                api: "openai-completions",
                models: [],
              },
            },
          },
        },
      ],
    });
  }

  it.each([
    [providerId, undefined],
    ["fixture-alias", undefined],
    [providerId, false],
  ] as const)(
    "offers sign-in for an inline OAuth-only %s model (profile fallback=%s)",
    async (provider, allowAuthProfileFallback) => {
      const metadata = vi
        .spyOn(currentPluginMetadata, "getCurrentPluginMetadataSnapshot")
        .mockReturnValue(metadataFixture());
      try {
        await withAuthState(async (state) => {
          const error = await resolveAuth({
            provider,
            cfg: configFor(provider, baseUrl, { models: [modelDefinition("sample")] }),
            store: authStore({}),
            agentDir: state.agentDir(),
            allowAuthProfileFallback,
          }).catch((caught: unknown) => caught);
          expect(error).toMatchObject({ code: "missing-provider-auth", provider });
          if (!(error instanceof Error)) {
            throw error;
          }
          expect(error.message).toContain(`models auth login --provider ${providerId}`);
          expect(error.message).toContain("--agent <id>");
          expect(error.message).toContain("Auth store:");
          expect(error.message).not.toMatch(/API key|paste-api-key|copy.*profiles/i);
        });
      } finally {
        metadata.mockRestore();
      }
    },
  );

  it.each([
    "custom endpoint",
    "model endpoint",
    "explicit API key",
    "mixed methods",
    "disabled plugin",
    "unowned provider",
  ] as const)("preserves API-key recovery for %s", async (scenario) => {
    const provider = scenario === "unowned provider" ? "fixture-custom" : providerId;
    const metadata = vi
      .spyOn(currentPluginMetadata, "getCurrentPluginMetadataSnapshot")
      .mockReturnValue(metadataFixture(scenario === "mixed methods"));
    try {
      await withAuthState(async (state) => {
        const cfg: OpenClawConfig = {
          ...configFor(
            provider,
            scenario === "custom endpoint" ? "https://custom.example.test/v1" : baseUrl,
            {
              models: [modelDefinition("sample")],
              ...(scenario === "explicit API key" ? { auth: "api-key" } : {}),
            },
          ),
          ...(scenario === "disabled plugin"
            ? { plugins: { entries: { [providerId]: { enabled: false } } } }
            : {}),
        };
        const error = await resolveAuth({
          provider,
          cfg,
          store: authStore({}),
          agentDir: state.agentDir(),
          ...(scenario === "model endpoint"
            ? { modelBaseUrl: "https://custom.example.test/v1" }
            : {}),
        }).catch((caught: unknown) => caught);
        expect(error).toMatchObject({ code: "missing-provider-auth", provider });
        if (!(error instanceof Error)) {
          throw error;
        }
        expect(error.message).toContain(`No API key found for provider "${provider}"`);
        expect(error.message).toContain(`models auth paste-api-key --provider ${provider}`);
        expect(error.message).not.toContain("models auth login");
      });
    } finally {
      metadata.mockRestore();
    }
  });
});

describe("getApiKeyForModelCore", () => {
  it.each([
    ["openai-responses", "openai:api-key", "direct-openai-key", "api-key"],
    ["openai-chatgpt-responses", "openai:chatgpt", oauthFixture.access, "oauth"],
  ] as const)("selects the matching credential for %s", async (api, profileId, apiKey, mode) => {
    await withAuthState(async (state) => {
      setRuntimeConfigSnapshot({});
      await state.writeAuthProfiles(
        authStore({
          "openai:chatgpt": createOAuthRefreshCredential(oauthFixture),
          "openai:api-key": keyCredential("openai", "direct-openai-key"),
        }),
      );
      const agentDir = state.agentDir();
      const store = ensureAuthProfileStore(agentDir, { allowKeychainPrompt: false });
      const id = api === "openai-responses" ? "chat-latest" : "gpt-5.5";
      await expect(
        resolveModelAuth({ model: model(id, api), store, agentDir }),
      ).resolves.toMatchObject({ apiKey, mode, profileId });
    });
  });

  it("resolves ChatGPT token-sharing as renewable OAuth for public Responses", async () => {
    setRuntimeConfigSnapshot({});
    await expect(
      resolveModelAuth({
        model: model("gpt-5.5", "openai-responses", { baseUrl: "https://api.openai.com/v1" }),
        profileId: "openai:shared",
        lockedProfile: true,
        store: authStore({
          "openai:shared": createOAuthRefreshCredential({
            ...oauthFixture,
            authFlow: "chatgpt-token-sharing",
          }),
        }),
      }),
    ).resolves.toMatchObject({
      apiKey: oauthFixture.access,
      mode: "oauth",
      authFlow: "chatgpt-token-sharing",
      profileId: "openai:shared",
    });
  });

  it("rejects an explicit OpenAI API-key profile for the Codex transport", async () => {
    await expect(
      resolveModelAuth({
        model: model("gpt-5.5", "openai-chatgpt-responses"),
        profileId: "openai:api-key",
        lockedProfile: true,
        store: keyStore("openai", "direct-openai-key", "openai:api-key"),
      }),
    ).rejects.toThrow(/requires a ChatGPT subscription \(OAuth or token\) profile/);
  });

  it("uses the config default agent dir for inline provider cooldown checks", async () => {
    await withAuthState(
      async (state) => {
        await state.writeAuthProfiles(cooldownStore("demo-local"), "configured");

        const cfg: OpenClawConfig = {
          ...buildDemoLocalProviderCfg("DEMO_LOCAL_API_KEY"),
          agents: { entries: { configured: { agentDir: state.agentDir("configured") } } },
        };

        await expect(resolveAuth({ provider: "demo-local", cfg })).rejects.toThrow(
          /Inline API key for provider "demo-local" is temporarily disabled/,
        );
      },
      { agentEnv: "clear", env: { DEMO_LOCAL_API_KEY: "env-demo-key" } },
    );
  });

  it("does not read unrelated external CLI credentials when resolving provider auth", async () => {
    await withAuthState(
      async (state) => {
        writeConfigMachineState("auth.sharedStore", { location: "state-db" }, { env: state.env });
        const error = await resolveAuth({
          provider: "openai",
          agentDir: state.agentDir(),
        }).catch((caught: unknown) => caught);
        expect(error).toMatchObject({
          code: "missing-provider-auth",
          provider: "openai",
        });
        expect(error).toBeInstanceOf(Error);
      },
      { env: { OPENAI_API_KEY: undefined } },
    );

    expect(cliCredentialMocks.readCodexCliCredentialsCached).not.toHaveBeenCalled();
    expect(cliCredentialMocks.readMiniMaxCliCredentialsCached).not.toHaveBeenCalled();
  });

  it("skips malformed stored ZAI command profiles and uses current env auth", async () => {
    await withEnvAsync(
      {
        ZAI_API_KEY: "zai-current-key", // pragma: allowlist secret
        Z_AI_API_KEY: undefined,
      },
      async () => {
        const resolved = await resolveAuth({
          provider: "zai",
          store: keyStore("zai", "openclaw onboard --auth-choice zai-coding-global"),
        });
        expect(resolved.apiKey).toBe("zai-current-key");
        expect(resolved.source).toContain("ZAI_API_KEY");
        expect(resolved.profileId).toBeUndefined();
      },
    );
  });

  it.each([
    ["vllm", "http://127.0.0.1:8000/v1", true],
    ["remote", "https://remote.example.com/v1", false],
  ] as const)("reports prepared auth availability for %s", async (provider, baseUrl, available) => {
    await expect(
      prepareRuntimeAvailableProviderAuth({
        provider,
        cfg: configForProviders({
          [provider]: completionProvider(baseUrl, {
            models: [
              modelDefinition("fixture-model", { reasoning: false, contextWindow: 128_000 }),
            ],
          }),
        }),
        env: {},
        store: authStore({}),
      }),
    ).resolves.toBe(available);
  });

  it.each([false, true])(
    "honors inline cooldown with healthy profile available = %s",
    async (healthy) => {
      await withEnvAsync({ INLINE_CLOUD_API_KEY: "env-cloud-key" }, async () => {
        const store = cooldownStore(
          "inline-cloud",
          healthy
            ? {
                "inline-cloud:default": keyCredential("inline-cloud", "stored-cloud-key"),
              }
            : {},
        );
        const cfg = configFor("inline-cloud", "https://inline-cloud.example", {
          api: "openai-completions",
          apiKey: "INLINE_CLOUD_API_KEY",
        });
        await expect(hasAuth({ provider: "inline-cloud", store, cfg })).resolves.toBe(healthy);
        if (healthy) {
          expect(await resolveAuth({ provider: "inline-cloud", store, cfg })).toMatchObject({
            apiKey: "stored-cloud-key",
            source: "profile:inline-cloud:default",
          });
        } else {
          await expect(resolveAuth({ provider: "inline-cloud", store, cfg })).rejects.toThrow(
            /Inline API key for provider "inline-cloud" is temporarily disabled/,
          );
        }
      });
    },
  );

  it.each([undefined, "env-demo-key"])(
    "defers synthetic profiles to real auth: %s",
    async (envApiKey) => {
      await withEnvAsync({ DEMO_LOCAL_API_KEY: envApiKey }, async () => {
        const resolved = await resolveAuth({
          provider: "demo-local",
          store: buildDemoLocalStore(envApiKey ? ["demo-local", "demo-local"] : ["demo-local"]),
          cfg: buildDemoLocalProviderCfg("DEMO_LOCAL_API_KEY"),
        });
        expect(resolved.apiKey).toBe(envApiKey ?? "demo-local");
        expect(resolved.profileId).toBe(envApiKey ? undefined : "demo-local:default");
        if (envApiKey) {
          expect(resolved.source).toContain("DEMO_LOCAL_API_KEY");
        } else {
          expect(resolved.source).toBe("profile:demo-local:default");
        }
      });
    },
  );

  it.each([
    ["bearer", "AWS_BEARER_TOKEN_BEDROCK"],
    ["access", "AWS_ACCESS_KEY_ID"],
    ["profile", "AWS_PROFILE"],
  ])("prefers Bedrock %s credentials over lower-priority sources", async (kind, source) => {
    await withEnvAsync(
      {
        AWS_BEARER_TOKEN_BEDROCK: kind === "bearer" ? "bedrock-token" : undefined,
        AWS_ACCESS_KEY_ID: kind === "profile" ? undefined : "access-key",
        AWS_SECRET_ACCESS_KEY: kind === "profile" ? undefined : "secret-key",
        AWS_PROFILE: "profile",
      },
      async () => {
        const resolved = await resolveAuth({
          provider: "amazon-bedrock",
          cfg: BEDROCK_PROVIDER_CFG,
          store: authStore({}),
        });
        expect(resolved.mode).toBe("aws-sdk");
        expect(resolved.apiKey).toBeUndefined();
        expect(resolved.source).toContain(source);
      },
    );
  });

  it.each([false, true])("honors the explicit ADC path (missing: %s)", async (missing) => {
    const homeDir = tempDirs.make("openclaw-google-adc-");
    const credentialsPath = path.join(homeDir, missing ? "missing-adc.json" : "認証情報-adc.json");
    if (missing) {
      const fallbackDir = path.join(homeDir, ".config", "gcloud");
      await fs.mkdir(fallbackDir, { recursive: true });
      await fs.writeFile(path.join(fallbackDir, "application_default_credentials.json"), "{}");
    } else {
      await fs.writeFile(credentialsPath, "{}");
    }
    const resolved = resolveEnvApiKey(
      "google-vertex",
      {
        GOOGLE_APPLICATION_CREDENTIALS: credentialsPath,
        GOOGLE_CLOUD_LOCATION: "us-central1",
        GOOGLE_CLOUD_PROJECT: "vertex-project",
        ...(missing ? { HOME: homeDir } : {}),
      },
      missing ? undefined : { candidateMap: { "google-vertex": ["GOOGLE_CLOUD_API_KEY"] } },
    );
    if (missing) {
      expect(resolved).toBeNull();
    } else {
      expect(resolved).toMatchObject({ apiKey: "gcp-vertex-credentials", source: "gcloud adc" });
    }
  });

  it.each([
    ["anthropic-vertex", true],
    ["other-vertex", false],
  ] as const)("limits prepared setup auth to declared provider %s", (provider, available) => {
    expect(
      hasRuntimeAvailableProviderAuth({
        provider,
        env: { ANTHROPIC_VERTEX_USE_GCP_METADATA: "true" },
        runtimeLookup: createRuntimeProviderAuthLookup({ env: {} }),
      }),
    ).toBe(available);
  });
});

describe("resolveApiKeyForProviderCore — per-entry apiKey as profile ID reference", () => {
  it.each(["both", "invalid persisted"])(
    "isolates legacy migration to its providers with %s snapshots",
    async (snapshot) => {
      await withAuthState(
        async (state) => {
          const agentDir = state.agentDir("worker");
          await fs.mkdir(agentDir, { recursive: true });
          const legacyPath = path.join(agentDir, "auth-profiles.json");
          const legacyBytes = JSON.stringify(keyStore("anthropic", "legacy-key"));
          await fs.writeFile(legacyPath, legacyBytes);
          const persistedProfiles =
            snapshot === "invalid persisted"
              ? { "invalid:default": { type: "invalid", provider: "invalid" } }
              : {};
          writePersistedAuthProfileStoreRaw(authStore(persistedProfiles), agentDir);
          replaceRuntimeAuthProfileStoreSnapshots([
            ...(snapshot === "both" ? [{ store: authStore({}) }] : []),
            ...(snapshot === "both" ? [{ agentDir, store: authStore({}) }] : []),
          ]);
          const cfg: OpenClawConfig = configForProviders({
            litellm: providerEntry("https://litellm.example.test/v1", {
              apiKey: "litellm-key",
            }),
            anthropic: providerEntry("https://anthropic.example.test/v1", {
              apiKey: "fallback-key",
            }),
          });
          try {
            for (const store of [undefined, authStore({})]) {
              await expect(
                resolveAuth({ provider: "litellm", agentDir, cfg, store }),
              ).resolves.toMatchObject({ apiKey: "litellm-key" });
              await expect(
                resolveAuth({ provider: "anthropic", agentDir, cfg, store }),
              ).rejects.toMatchObject({
                code: "AUTH_PROFILE_MIGRATION_REQUIRED",
                affectedProviders: ["anthropic"],
                message: expect.stringContaining(
                  "affected providers: anthropic; run openclaw doctor --fix",
                ),
              });
            }
            expect(await fs.readFile(legacyPath, "utf8")).toBe(legacyBytes);
            expect(inspectPersistedAuthProfileStoreRaw(agentDir)).toMatchObject({
              status: "readable",
              raw: { profiles: persistedProfiles },
            });
            await fs.writeFile(legacyPath, JSON.stringify(keyStore("nvidia", "new-legacy-key")));
            for (const removeSource of [false, true]) {
              if (removeSource) {
                await fs.rm(legacyPath);
                await refreshAuthProfileFileState();
              }
              await expect(
                resolveAuth({ provider: "litellm", agentDir, cfg }),
              ).resolves.toMatchObject({ apiKey: "litellm-key" });
              for (const provider of ["anthropic", "nvidia"]) {
                await expect(resolveAuth({ provider, agentDir, cfg })).rejects.toMatchObject({
                  affectedProviders: ["anthropic", "nvidia"],
                });
              }
            }
          } finally {
            clearAuthProfileMigrationDiagnostics();
            clearRuntimeAuthProfileStoreSnapshots();
          }
        },
        { agentEnv: undefined },
      );
    },
  );
  it("rejects pending credential migration through provider auth", async () => {
    await withAuthState(
      async (state) => {
        const agentDir = state.agentDir("worker");
        await fs.mkdir(agentDir, { recursive: true });
        await fs.writeFile(path.join(agentDir, "auth-profiles.json"), "{}\n");
        await expect(
          resolveAuth({
            provider: "custom-provider",
            agentDir,
            cfg: configFor("custom-provider", "https://provider.example.test/v1", {
              apiKey: "custom-provider:prepared",
            }),
            store: authStore({
              "custom-provider:prepared": keyCredential("custom-provider", "prepared-key"),
            }),
          }).finally(() => clearAuthProfileMigrationDiagnostics()),
        ).rejects.toMatchObject({
          code: "AUTH_PROFILE_MIGRATION_REQUIRED",
          action: "openclaw doctor --fix",
        });
      },
      { agentEnv: undefined },
    );
  });

  it("does not treat env SecretRef ids as profile references", async () => {
    await withEnvAsync({ OPENROUTER_PROFILE: "sk-or-env-secret" }, async () => {
      const resolved = await resolveAuth({
        provider: "openrouter-minimax",
        cfg: configFor("openrouter-minimax", "https://openrouter.ai/api/v1", {
          api: "openai-completions" as const,
          apiKey: { source: "env", provider: "default", id: "OPENROUTER_PROFILE" },
        }),
        store: keyStore("openrouter", "sk-or-wrong-profile", "OPENROUTER_PROFILE"),
      });

      expect(resolved.apiKey).toBe("sk-or-env-secret");
      expect(resolved.source).toContain("OPENROUTER_PROFILE");
    });
  });

  it("keeps env-first precedence ahead of stale inline cooldown for per-entry profile references", async () => {
    await withEnvAsync({ OPENAI_API_KEY: "sk-env-first" }, async () => {
      const store = cooldownStore("openai", {
        "openai:key-b": keyCredential("openai" as const, "sk-profile-key"),
      });
      const cfg = configFor("openai", "https://api.openai.com/v1", {
        api: "openai-completions",
        apiKey: "openai:key-b",
      });

      const resolved = await resolveAuth({
        provider: "openai",
        credentialPrecedence: "env-first",
        cfg,
        store,
      });

      expect(resolved.apiKey).toBe("sk-env-first");
      expect(resolved.source).toContain("OPENAI_API_KEY");
      await expect(hasAuth({ provider: "openai", store, cfg })).resolves.toBe(true);
    });
  });

  it("resolves profile reference even when provider sets auth: api-key explicitly (regression for clawsweeper P3)", async () => {
    const resolved = await resolveAuth({
      provider: "openrouter-minimax",
      cfg: {
        ...configForProviders({
          openrouter: completionProvider(routerUrl),
          "openrouter-minimax": completionProvider(routerUrl, {
            apiKey: "openrouter:key-b",
            auth: "api-key",
          }),
        }),
        auth: { order: { openrouter: ["openrouter:key-a", "openrouter:key-b"] } },
      },
      store: authStore({
        "openrouter:key-a": keyCredential("openrouter", "sk-or-key-a"),
        "openrouter:key-b": keyCredential("openrouter", "sk-or-actual-key-b"),
      }),
    });

    expect(resolved).toMatchObject({
      apiKey: "sk-or-actual-key-b",
      profileId: "openrouter:key-b",
      source: "profile:openrouter:key-b",
    });
  });

  it.each([
    {
      provider: "anthropic",
      cfg: configFor("anthropic", "https://api.anthropic.com", {
        api: "anthropic-messages",
        apiKey: "anthropic:claude-cli",
      }),
      store: authStore({
        "anthropic:claude-cli": createOAuthRefreshCredential({ provider: "anthropic" }),
      }),
      error: /anthropic:claude-cli.*retired.*doctor --fix/,
    },
    {
      provider: "custom-proxy",
      cfg: configForProviders({
        openrouter: completionProvider(routerUrl),
        "custom-proxy": completionProvider("https://example.invalid/v1", {
          apiKey: "openrouter:key-b",
        }),
      }),
      store: keyStore("openrouter", "sk-or-actual-key-b", "openrouter:key-b"),
      error: /not compatible with this provider entry's auth binding/,
    },
  ])(
    "rejects invalid $provider binding instead of sending a profile ID as a bearer",
    async ({ error, ...input }) => {
      await expect(resolveAuth(input)).rejects.toThrow(error);
      const [profileId, credential] = Object.entries(input.store.profiles)[0]!;
      const config: OpenClawConfig = {
        ...input.cfg,
        tools: {
          media: {
            models: [
              { provider: credential.provider, profile: profileId, capabilities: ["audio"] },
            ],
          },
        },
      };
      await expect(
        resolveAuth({
          ...input,
          cfg: config,
          store: scopeModelCatalogAuth({ config, store: input.store }),
        }),
      ).rejects.toThrow(error);
    },
  );
});
