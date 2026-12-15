import { expect, it, vi } from "vitest";
import {
  resetConfigRuntimeState,
  setRuntimeConfigSnapshot,
} from "../../config/runtime-snapshot.js";
import type { ModelProviderConfig, OpenClawConfig } from "../../config/types.js";
import type { RealtimeTranscriptionProviderPlugin } from "../../plugins/types.js";
import {
  buildTalkTranscriptionConfig,
  resolveConfiguredRealtimeTranscriptionProvider,
} from "./session-config.js";

const mocks = vi.hoisted(() => {
  const provider = (
    id: string,
    autoSelectOrder: number,
    keyed: boolean,
  ): RealtimeTranscriptionProviderPlugin => ({
    id,
    label: id,
    autoSelectOrder,
    isConfigured: () => keyed,
    isConfiguredAsync: async (ctx) => keyed || ctx.selectedExplicitly === true,
    createSession: () => {
      throw new Error("not used");
    },
  });
  return {
    warming: false,
    providers: [
      provider("saved-only", 35, false),
      provider("keyed", 40, true),
      {
        ...provider("mistral", 45, false),
        isConfigured: ({ providerConfig }) => Boolean(providerConfig.apiKey),
        isConfiguredAsync: async () => false,
      },
    ],
  };
});
// mock-isolation: Fixture providers stand in for the plugin registry.
vi.mock("../../realtime-transcription/provider-registry.js", () => ({
  listRealtimeTranscriptionProviders: () => [...mocks.providers],
  getRealtimeTranscriptionProvider: (id?: string) =>
    mocks.providers.find((provider) => provider.id === id),
}));

it("tells a transcription provider it is named, and not during automatic selection", async () => {
  const select = async (configuredProviderId?: string) =>
    (
      await resolveConfiguredRealtimeTranscriptionProvider({
        config: {},
        configuredProviderId,
        providerConfigs: {},
      })
    ).provider.id;
  expect(await select()).toBe("keyed");
  expect(await select("saved-only")).toBe("saved-only");
});

vi.mock("../server-model-catalog.js", () => ({
  readPreparedGatewayModelCatalogOwnerSnapshot: async ({ agentId }: { agentId: string }) =>
    mocks.warming
      ? Promise.reject(new Error("Models unavailable"))
      : {
          agentId,
          agentDir: "/test/" + agentId,
          isCurrent: () => true,
          authStore: {
            version: 1,
            profiles:
              agentId === "voice"
                ? { "mistral:work": { provider: "mistral", type: "api_key" } }
                : {
                    "mistral:other": {
                      provider: "mistral",
                      type: "api_key",
                      key: "other-key",
                    },
                  },
          },
        },
}));

vi.mock("../../agents/auth-profiles/store.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/auth-profiles/store.js")>()),
  getPreparedRuntimeAuthProfileStoreSnapshot: (dir: string) =>
    mocks.warming && dir.endsWith("/voice/agent")
      ? {
          version: 1,
          profiles: {
            "mistral:startup": { type: "api_key", provider: "mistral", key: "startup-key" },
          },
        }
      : undefined,
}));

it("does not grant a Models key lookup to an unrelated transcription provider", async () => {
  const provider = mocks.providers[0]!;
  const check = vi.spyOn(provider, "isConfiguredAsync").mockResolvedValue(false);
  try {
    await expect(
      resolveConfiguredRealtimeTranscriptionProvider({
        config: {
          talk: { transcription: { provider: provider.id } },
          models: {
            providers: {
              [provider.id]: { baseUrl: "https://provider.example", apiKey: "test", models: [] },
            },
          },
        },
        configuredProviderId: provider.id,
        providerConfigs: {},
      }),
    ).rejects.toThrow("not configured");
    expect(check.mock.calls[0]![0]).not.toHaveProperty("resolveModelApiKey");
  } finally {
    check.mockRestore();
  }
});

function hostedConfig(apiKey: ModelProviderConfig["apiKey"], auth?: ModelProviderConfig["auth"]) {
  return {
    agents: { entries: { voice: {}, other: {} } },
    talk: { agentId: "voice", transcription: { provider: "mistral" } },
    models: {
      providers: { mistral: { baseUrl: "https://api.mistral.ai/v1", apiKey, auth, models: [] } },
    },
  };
}

function selectHosted(config: OpenClawConfig, agentId?: string, baseUrl = "wss://api.mistral.ai") {
  return resolveConfiguredRealtimeTranscriptionProvider({
    config,
    agentId,
    configuredProviderId: "mistral",
    providerConfigs: { mistral: { baseUrl } },
  });
}

it("keeps the selected agent's saved profile usable when Models is unavailable", async () => {
  mocks.warming = true;
  try {
    const selection = await selectHosted(hostedConfig("models-key"));
    await expect(selection.auth?.resolveKey()).resolves.toBe("startup-key");
  } finally {
    mocks.warming = false;
  }
});

it("keeps the system agent's saved account in another agent's session while Models is unavailable", async () => {
  const config = hostedConfig("models-key");
  const agents = { ...config.agents, defaults: { systemAgent: { agentId: "voice" } } };
  mocks.warming = true;
  try {
    const selection = await selectHosted({ ...config, agents }, "other");
    await expect(selection.auth?.resolveKey()).resolves.toBe("startup-key");
  } finally {
    mocks.warming = false;
  }
});

it("keeps the system agent's saved account ahead of the session's Models key", async () => {
  const config = hostedConfig("models-key");
  const agents = { ...config.agents, defaults: { systemAgent: { agentId: "other" } } };
  const selection = await selectHosted({ ...config, agents }, "voice");
  await expect(selection.auth?.resolveKey()).resolves.toBe("other-key");
});

it("checks environment overrides before granting access to the Models key", async () => {
  const select = () =>
    resolveConfiguredRealtimeTranscriptionProvider({
      config: hostedConfig("model-key"),
      configuredProviderId: "mistral",
      providerConfigs: {},
    });
  try {
    vi.stubEnv("MISTRAL_REALTIME_BASE_URL", "not-a-url");
    await expect(select()).rejects.toThrow("not configured");
    vi.stubEnv("MISTRAL_REALTIME_BASE_URL", "https://proxy.example/v1");
    await expect(select()).rejects.toThrow("not configured");
    vi.stubEnv("MISTRAL_REALTIME_BASE_URL", "wss://api.mistral.ai:8443");
    await expect(select()).rejects.toThrow("not configured");
    vi.stubEnv("MISTRAL_REALTIME_BASE_URL", "wss://api.mistral.ai:443");
    await expect((await select()).auth?.resolveKey()).resolves.toBe("model-key");
    vi.stubEnv("MISTRAL_REALTIME_BASE_URL", "");
    await expect((await select()).auth?.resolveKey()).resolves.toBe("model-key");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("keeps a direct streaming key ahead of the hosted fallback", async () => {
  const selection = await resolveConfiguredRealtimeTranscriptionProvider({
    config: hostedConfig("model-key"),
    configuredProviderId: "mistral",
    providerConfigs: { mistral: { baseUrl: "wss://api.mistral.ai", apiKey: "direct" } },
  });
  expect(selection.auth).toBeUndefined();
});

it("limits Models credentials to explicitly configured hosted Mistral dictation", async () => {
  const config = hostedConfig("model-key");
  await expect(selectHosted({ models: config.models })).rejects.toThrow("not configured");
  await expect(selectHosted(config, "voice", "wss://proxy.example")).rejects.toThrow(
    "not configured",
  );
  await expect(selectHosted(config, "voice", "ws://api.mistral.ai")).rejects.toThrow(
    "not configured",
  );
  config.models.providers.mistral.baseUrl = "https://proxy.example/v1";
  await expect(selectHosted(config)).rejects.toThrow("not configured");
});

it.each(["token", "oauth"] as const)(
  "does not use %s credentials as dictation API keys",
  async (auth) => {
    const config = hostedConfig("not-an-api-key", auth);
    try {
      for (const source of [
        hostedConfig({ source: "file", provider: "default", id: "/key" }, auth),
        config,
      ]) {
        setRuntimeConfigSnapshot(config, source);
        await expect(selectHosted(config)).rejects.toThrow("not configured");
      }
    } finally {
      resetConfigRuntimeState();
    }
  },
);

it("distinguishes a resolved file key from an unavailable profile with the same name", async () => {
  const config = hostedConfig("mistral:work");
  try {
    const literal = hostedConfig("mistral:literal");
    setRuntimeConfigSnapshot(literal, literal);
    await expect((await selectHosted(literal)).auth?.resolveKey()).resolves.toBe("mistral:literal");
    setRuntimeConfigSnapshot(config, config);
    await expect(selectHosted(config)).rejects.toThrow("not configured");
    const source = hostedConfig({ source: "file", provider: "default", id: "/key" });
    setRuntimeConfigSnapshot(source, source);
    await expect(selectHosted(source)).rejects.toThrow("not configured");
    setRuntimeConfigSnapshot(config, source);
    await expect((await selectHosted(config)).auth?.resolveKey()).resolves.toBe("mistral:work");
    await expect((await selectHosted(config, "other")).auth?.resolveKey()).resolves.toBe(
      "other-key",
    );
  } finally {
    resetConfigRuntimeState();
  }
});

const voiceCall = {
  plugins: { entries: { "voice-call": { config: { streaming: { provider: "keyed" } } } } },
};

it("keeps the Talk media path selected even when no media model is available", async () => {
  const config = { ...voiceCall, talk: { transcription: { provider: "media-understanding" } } };
  await expect(
    buildTalkTranscriptionConfig(
      config,
      undefined,
      undefined,
      undefined,
      Promise.resolve(undefined),
    ),
  ).resolves.toMatchObject({ source: "media-understanding", file: undefined });
  await expect(buildTalkTranscriptionConfig(config, "saved-only")).resolves.toMatchObject({
    source: "streaming",
    provider: "saved-only",
  });
});

it("uses the Talk streaming provider before the Voice Call provider", async () => {
  const config = { ...voiceCall, talk: { transcription: { provider: "saved-only" } } };
  await expect(buildTalkTranscriptionConfig(config)).resolves.toMatchObject({
    source: "talk",
    provider: "saved-only",
  });
  await expect(buildTalkTranscriptionConfig(voiceCall)).resolves.toMatchObject({
    source: "streaming",
    provider: "keyed",
  });
});
