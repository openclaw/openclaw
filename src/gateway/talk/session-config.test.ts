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
    providers: [provider("saved-only", 35, false), provider("keyed", 40, true)],
  };
});
// mock-isolation: Two fixture providers stand in for the plugin registry.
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
      ? undefined
      : {
          agentId,
          agentDir: "/test/" + agentId,
          isCurrent: () => true,
          authStore: {
            version: 1,
            profiles:
              agentId === "voice"
                ? { "saved-only:work": { provider: "saved-only", type: "api_key" } }
                : {
                    "saved-only:other": {
                      provider: "saved-only",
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
    dir.endsWith("/voice/agent")
      ? {
          version: 1,
          profiles: {
            "saved-only:startup": { type: "api_key", provider: "saved-only", key: "startup-key" },
          },
        }
      : undefined,
}));

it("keeps the selected agent's saved profile usable before Models publication", async () => {
  const provider = mocks.providers[0]!;
  const lookup = vi
    .spyOn(provider, "isConfiguredAsync")
    .mockImplementation(async (ctx) => (await ctx.resolveModelApiKey?.()) === "startup-key");
  mocks.warming = true;
  try {
    await expect(
      resolveConfiguredRealtimeTranscriptionProvider({
        config: {
          agents: { entries: { voice: {}, other: {} } },
          talk: { agentId: "voice", transcription: { provider: provider.id } },
          models: {
            providers: {
              [provider.id]: {
                baseUrl: "https://provider.example",
                apiKey: "models-key",
                models: [],
              },
            },
          },
        },
        configuredProviderId: provider.id,
        providerConfigs: {},
      }),
    ).resolves.toMatchObject({ provider: { id: provider.id } });
  } finally {
    mocks.warming = false;
    lookup.mockRestore();
  }
});

it.each(["token", "oauth"] as const)(
  "does not use %s credentials as dictation API keys",
  async (auth) => {
    const provider = mocks.providers[0]!;
    const lookup = vi
      .spyOn(provider, "isConfiguredAsync")
      .mockImplementation(async (ctx) => Boolean(await ctx.resolveModelApiKey?.()));
    const configFor = (apiKey: ModelProviderConfig["apiKey"]) => ({
      talk: { agentId: "voice", transcription: { provider: provider.id } },
      models: {
        providers: {
          [provider.id]: { baseUrl: "https://provider.example", apiKey, auth, models: [] },
        },
      },
    });
    const config = configFor("not-an-api-key");
    try {
      for (const source of [
        configFor({ source: "file", provider: "default", id: "/key" }),
        config,
      ]) {
        setRuntimeConfigSnapshot(config, source);
        await expect(
          resolveConfiguredRealtimeTranscriptionProvider({
            config,
            agentId: "voice",
            configuredProviderId: provider.id,
            providerConfigs: {},
          }),
        ).rejects.toThrow("not configured");
      }
    } finally {
      resetConfigRuntimeState();
      lookup.mockRestore();
    }
  },
);

it("distinguishes a resolved file key from an unavailable profile with the same name", async () => {
  const provider = mocks.providers[0]!;
  const lookup = vi
    .spyOn(provider, "isConfiguredAsync")
    .mockImplementation(async (ctx) => (await ctx.resolveModelApiKey?.()) === "saved-only:work");
  const configFor = (apiKey: ModelProviderConfig["apiKey"]) => ({
    agents: { entries: { voice: {}, other: {} } },
    talk: { agentId: "voice", transcription: { provider: provider.id } },
    models: {
      providers: { [provider.id]: { baseUrl: "https://provider.example", apiKey, models: [] } },
    },
  });
  const config = configFor("saved-only:work");
  const select = (input: OpenClawConfig = config) =>
    resolveConfiguredRealtimeTranscriptionProvider({
      config: input,
      configuredProviderId: provider.id,
      providerConfigs: {},
    });
  try {
    const literal = configFor("saved-only:literal");
    setRuntimeConfigSnapshot(literal, literal);
    lookup.mockImplementationOnce(
      async (ctx) => (await ctx.resolveModelApiKey?.()) === "saved-only:literal",
    );
    await expect(select(literal)).resolves.toMatchObject({ provider: { id: provider.id } });
    await expect(lookup.mock.calls[0]![0].resolveModelApiKey?.()).rejects.toThrow(
      "no longer active",
    );
    setRuntimeConfigSnapshot(config, config);
    await expect(select()).rejects.toThrow("not configured");
    const source = configFor({ source: "file", provider: "default", id: "/key" });
    setRuntimeConfigSnapshot(source, source);
    await expect(select(source)).rejects.toThrow("not configured");
    setRuntimeConfigSnapshot(config, source);
    await expect(select({ models: config.models })).rejects.toThrow("not configured");
    await expect(select()).resolves.toMatchObject({ provider: { id: provider.id } });
    lookup.mockImplementationOnce(
      async (ctx) => (await ctx.resolveModelApiKey?.()) === "other-key",
    );
    await expect(
      resolveConfiguredRealtimeTranscriptionProvider({
        config,
        agentId: "other",
        configuredProviderId: provider.id,
        providerConfigs: {},
      }),
    ).resolves.toMatchObject({ provider: { id: provider.id } });
  } finally {
    resetConfigRuntimeState();
    lookup.mockRestore();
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
