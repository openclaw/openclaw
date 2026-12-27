import { expectDefined } from "@openclaw/normalization-core/expect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes } from "../../../../packages/gateway-protocol/src/index.js";
import { createDeferred } from "../../../../test/helpers/promise.js";
import * as authSnapshots from "../../../agents/auth-profiles/runtime-snapshots.js";
import type { RuntimeAuthProfileStore } from "../../../agents/auth-profiles/types.js";
import type { OpenClawConfig } from "../../../config/config.js";
import {
  assertSecretInputResolved,
  UnresolvedSecretInputError,
} from "../../../config/types.secrets.js";
import { validateConfigObject } from "../../../config/validation-core.js";
import * as eligibility from "../../../plugins/manifest-contract-eligibility.js";
import type { RealtimeVoiceProviderResolveConfigContext } from "../../../talk/provider-contexts.js";
import { expectPartialCall } from "../../../test-utils/expect-partial-call.js";
import { bindSessionRowProjection } from "../../session-row-projection-access.js";
import { roleClient, rolePolicyConfig } from "../../session-sharing.test-utils.js";
import { preparedTalkSessionProjection as projection } from "../test-helpers.js";
import {
  mocks,
  callTalkHandler,
  invokeTalkHandler,
  realtimeConfig,
  voiceCallConfig,
  voiceModelConfig,
  readClient,
  markTalkOwnerCold,
} from "./catalog.test-support.js";
import { expectRespondError, expectRespondOk, mockCallArg } from "./responses.test-support.js";

describe("talk.catalog handler", () => {
  it("returns only dictation availability to session-scoped callers", async () => {
    const config = rolePolicyConfig();
    const client = roleClient("view", "dictation-catalog");
    client.connect.scopes = ["operator.sessions.write"];
    const sessionKey = "agent:main:dictation-catalog";
    await mocks.resolveSessionKeyFromResolveParams.withImplementation(
      () => ({ ok: true, key: sessionKey }),
      async () => {
        const respond = await invokeTalkHandler("talk.catalog", {
          params: { sessionKey },
          config,
          client,
          context: {
            getRuntimeConfig: () => config,
            ...bindSessionRowProjection({}, () => projection),
          },
        });
        expect(respond).toHaveBeenCalledWith(
          true,
          {
            modes: ["transcription"],
            transports: ["gateway-relay"],
            brains: ["none"],
            speech: { ready: false, providers: [] },
            realtime: { ready: false, providers: [] },
            transcription: { ready: expect.any(Boolean), providers: [] },
          },
          undefined,
        );
      },
    );
  });
  it("answers the caller's unstarted main conversation from its agent", async () => {
    const config: OpenClawConfig = {};
    const client = { connect: { scopes: ["operator.read", "operator.sessions.write"] } };
    const catalog = (sessionKey: string, caller = client) =>
      invokeTalkHandler("talk.catalog", {
        params: { sessionKey },
        config,
        client: caller,
        context: {
          getRuntimeConfig: () => config,
          ...bindSessionRowProjection({}, () => projection),
        },
      });
    await mocks.resolveSessionKeyFromResolveParams.withImplementation(
      () => ({ ok: true, missing: true }),
      async () => {
        expectRespondOk(await catalog("agent:main:main"));
        expectRespondError(await catalog("agent:main:unknown"), {
          code: ErrorCodes.INVALID_REQUEST,
          message: "No session found: agent:main:unknown",
        });
        expectRespondError(await catalog("agent:main:main", readClient()), {
          code: ErrorCodes.INVALID_REQUEST,
          message: "No session found: agent:main:main",
        });
      },
    );
  });
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listSpeechProviders.mockReturnValue([]);
    mocks.listRealtimeTranscriptionProviders.mockReturnValue([]);
    mocks.listRealtimeVoiceProviders.mockReturnValue([]);
  });

  it("reports an explicit media path as unavailable without a configured audio model", async () => {
    const prepared = validateConfigObject({
      talk: { agentId: "main", transcription: { provider: "media-understanding" } },
    });
    if (!prepared.ok) {
      throw new Error("Talk fixture did not validate");
    }
    const respond = await invokeTalkHandler("talk.catalog", { config: prepared.config });
    expectRespondOk(respond, {
      transcription: {
        source: "media-understanding",
        ready: false,
        providers: [],
        streamingProviders: [],
      },
    });
  });

  it("keeps the inherited alias that supplied readiness when the canonical entry is empty", async () => {
    mocks.listRealtimeTranscriptionProviders.mockReturnValue([
      {
        id: "openai",
        label: "OpenAI",
        aliases: ["openai-realtime"],
        isConfigured: ({ providerConfig }) => providerConfig.enabled === true,
        createSession: () => {
          throw new Error("unexpected session");
        },
      },
    ]);
    const respond = await invokeTalkHandler("talk.catalog", {
      config: voiceCallConfig({
        streaming: {
          provider: "openai-realtime",
          providers: { openai: {}, "openai-realtime": { enabled: true } },
        },
      }),
    });
    expect(mockCallArg(respond, 0, 1)).toMatchObject({
      transcription: {
        ready: true,
        providers: [{ id: "openai", configured: true, selectionId: "openai-realtime" }],
      },
    });
  });

  it("does not pin an inherited alias when neither spelling has provider settings", async () => {
    mocks.listRealtimeTranscriptionProviders.mockReturnValue([
      {
        id: "openai",
        label: "OpenAI",
        aliases: ["openai-realtime"],
        isConfigured: () => true,
        createSession: () => {
          throw new Error("unexpected session");
        },
      },
    ]);
    const respond = await invokeTalkHandler("talk.catalog", {
      config: voiceCallConfig({ streaming: { provider: "openai-realtime" } }),
    });
    const result = mockCallArg(respond, 0, 1) as { transcription: { providers: unknown[] } };
    expect(result.transcription.providers[0]).not.toHaveProperty("selectionId");
  });

  it("reflects plugin disable and re-enable on the first catalog read", async () => {
    const talk = { transcription: { provider: "deepgram" } };
    let config: OpenClawConfig = { talk };
    const context = { getRuntimeConfig: () => config };
    const provider = {
      id: "deepgram",
      label: "Deepgram",
      isConfigured: () => true,
      createSession: () => {
        throw new Error("unexpected session");
      },
    };
    for (const enabled of [true, false, true]) {
      config = { talk, plugins: { entries: { deepgram: { enabled } } } };
      mocks.listRealtimeTranscriptionProviders.mockReturnValue(enabled ? [provider] : []);
      const result = await invokeTalkHandler("talk.catalog", { config, context });
      expect(mockCallArg(result, 0, 1)).toMatchObject({
        transcription: { ready: enabled, providers: enabled ? [{ id: "deepgram" }] : [] },
      });
    }
  });

  it("tracks xAI auth aliases and expires a token without a store write", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const config = voiceCallConfig({ streaming: { provider: "xai" } });
    const context = { getRuntimeConfig: () => config };
    const expires = Date.now() + 10000;
    let present = false;
    const revision = vi
      .spyOn(authSnapshots, "getRuntimeAuthProfileStoreSnapshotsRevision")
      .mockReturnValue(0);
    const reader = vi
      .spyOn(authSnapshots, "prepareRuntimeAuthProfileStoreSnapshotReader")
      .mockImplementation(() => (): RuntimeAuthProfileStore => ({
        version: 1,
        profiles: present
          ? { "x-ai:fixture": { provider: "x-ai", type: "token", token: "fixture", expires } }
          : {},
      }));
    mocks.listRealtimeTranscriptionProviders.mockReturnValue([
      {
        id: "xai",
        label: "xAI",
        aliases: ["xai-realtime"],
        isConfigured: () => present && Date.now() < expires,
        createSession: () => {
          throw new Error("unexpected session");
        },
      },
    ]);
    try {
      const check = async (ready: boolean) => {
        const respond = await invokeTalkHandler("talk.catalog", { config, context });
        expect(mockCallArg(respond, 0, 1)).toMatchObject({ transcription: { ready } });
      };
      await check(false);
      present = true;
      revision.mockReturnValue(1);
      await check(true);
      vi.setSystemTime(expires);
      await check(false);
    } finally {
      vi.useRealTimers();
      reader.mockRestore();
      revision.mockRestore();
    }
  });

  it("refreshes dictation on the first read after adding or removing a provider key", async () => {
    const revision = vi.spyOn(authSnapshots, "getRuntimeAuthProfileStoreSnapshotsRevision");
    const globalRevision = vi
      .spyOn(authSnapshots, "getRuntimeAuthProfileStoreCredentialsRevision")
      .mockReturnValue(0);
    let config: OpenClawConfig = {
      ...voiceCallConfig({ streaming: { provider: "deepgram" } }),
      talk: { agentId: "writer" },
      agents: { defaults: { systemAgent: { agentId: "ops" } } },
    };
    const context = { getRuntimeConfig: () => config };
    let savedKey = false;
    let keySelected = true;
    let otherProfile = false;
    let expired = true;
    const slow = createDeferred<boolean>();
    const reader = vi
      .spyOn(authSnapshots, "prepareRuntimeAuthProfileStoreSnapshotReader")
      .mockImplementation((dir) => () => ({
        version: 1,
        profiles: {
          ...(savedKey || (otherProfile && dir.includes("writer"))
            ? {
                "deepgram:key": {
                  type: "token" as const,
                  provider: "deepgram",
                  token: "fixture",
                  expires: expired ? 1 : Date.now() + 86400000,
                },
              }
            : {}),
          ...(otherProfile
            ? { "other:key": { type: "api_key" as const, provider: "other", key: "fixture" } }
            : {}),
        },
        order: { deepgram: [keySelected ? "deepgram:key" : "deepgram:other"] },
      }));
    mocks.listRealtimeTranscriptionProviders.mockReturnValue([
      {
        id: "deepgram",
        label: "Deepgram",
        isConfigured: () => false,
        isConfiguredAsync: async ({ cfg }) =>
          otherProfile
            ? slow.promise
            : Boolean(cfg?.models?.providers?.deepgram?.apiKey) ||
              (savedKey &&
                !expired &&
                keySelected &&
                cfg?.auth?.order?.deepgram?.[0] !== "deepgram:other"),
        createSession: () => {
          throw new Error("unexpected session");
        },
      },
    ]);
    try {
      const check = async (ready: boolean) => {
        const respond = await invokeTalkHandler("talk.catalog", { config, context });
        expect(mockCallArg(respond, 0, 1)).toMatchObject({
          transcription: { ready, providers: [{ id: "deepgram", configured: ready }] },
        });
        return mockCallArg(respond, 0, 1);
      };
      revision.mockReturnValue(0);
      await check(false);
      config = {
        ...config,
        models: {
          providers: {
            deepgram: { baseUrl: "https://example.test", models: [], apiKey: "fixture" },
          },
        },
      };
      await check(true);
      config = { ...config, models: undefined };
      await check(false);
      savedKey = true;
      revision.mockReturnValue(1);
      await check(false);
      expired = false;
      revision.mockReturnValue(2);
      await check(true);
      config = { ...config, auth: { order: { deepgram: ["deepgram:other"] } } };
      await check(false);
      config = { ...config, auth: undefined };
      await check(true);
      keySelected = false;
      revision.mockReturnValue(3);
      await check(false);
      keySelected = true;
      revision.mockReturnValue(4);
      await check(true);
      savedKey = false;
      revision.mockReturnValue(5);
      const warm = await check(false);
      otherProfile = true;
      revision.mockReturnValue(6);
      globalRevision.mockReturnValue(1);
      config = {
        ...config,
        env: { vars: { UNRELATED_SETTING: "changed" } },
        tools: {
          media: { models: [{ provider: "unrelated", model: "vision", capabilities: ["image"] }] },
        },
        plugins: {
          ...config.plugins,
          entries: { ...config.plugins?.entries, unrelatedChannel: { enabled: true } },
        },
        models: {
          providers: {
            unrelated: { baseUrl: "https://example.test", models: [], apiKey: "unrelated-fixture" },
          },
        },
      };
      const respond = vi.fn();
      const pending = callTalkHandler("talk.catalog", { params: {}, config, context, respond });
      try {
        await vi.waitFor(() => expect(respond).toHaveBeenCalledOnce());
        expect(mockCallArg(respond, 0, 1)).toBe(warm);
      } finally {
        slow.resolve(false);
        await pending;
      }
    } finally {
      reader.mockRestore();
      globalRevision.mockRestore();
      revision.mockRestore();
    }
  });

  it("does not retain the previous setup owner or cleared Talk override on the first read after saving", async () => {
    mocks.listRealtimeTranscriptionProviders.mockReturnValue([
      {
        id: "deepgram",
        label: "Deepgram",
        isConfigured: () => true,
        createSession: () => {
          throw new Error("unexpected session");
        },
      },
    ]);
    const configFor = (agentId: string, media: boolean): OpenClawConfig => ({
      ...voiceCallConfig({ streaming: { provider: "deepgram" } }),
      agents: { defaults: { systemAgent: { agentId } } },
      talk: {
        agentId: "writer",
        transcription: media ? { provider: "media-understanding" } : undefined,
      },
    });
    let config = configFor("ops", true);
    const context = { getRuntimeConfig: () => config };
    const read = () => invokeTalkHandler("talk.catalog", { config, context });
    expectRespondOk(await read(), {
      transcription: expect.objectContaining({
        source: "media-understanding",
        keyOwnerAgentId: "ops",
      }),
    });
    config = configFor("finance", true);
    expectRespondOk(await read(), {
      transcription: expect.objectContaining({
        source: "media-understanding",
        keyOwnerAgentId: "finance",
      }),
    });
    config = configFor("finance", false);
    expectRespondOk(await read(), {
      transcription: expect.objectContaining({
        source: "streaming",
        activeProvider: "deepgram",
        keyOwnerAgentId: "finance",
      }),
    });
  });

  it("does not tell unselected providers the user selected them while listing choices", async () => {
    const checks: Array<boolean | undefined> = [];
    mocks.listRealtimeTranscriptionProviders.mockReturnValue([
      {
        id: "saved",
        label: "Saved",
        isConfigured: () => false,
        isConfiguredAsync: async ({ selectedExplicitly }) => {
          checks.push(selectedExplicitly);
          return selectedExplicitly === true;
        },
        createSession: () => {
          throw new Error("unexpected session");
        },
      },
    ]);
    const read = (provider: string) =>
      invokeTalkHandler("talk.catalog", { config: { talk: { transcription: { provider } } } });
    const passive = await read("media-understanding");
    expect(mockCallArg(passive, 0, 1)).toMatchObject({
      transcription: { streamingProviders: [{ id: "saved", configured: false }] },
    });
    expect(checks).not.toContain(true);
    const selected = await read("saved");
    expect(mockCallArg(selected, 0, 1)).toMatchObject({
      transcription: {
        activeProvider: "saved",
        ready: true,
        providers: [{ id: "saved", configured: true }],
      },
    });
    expect(checks.at(-1)).toBe(true);
  });

  it.each([
    { local: true, baseUrl: undefined, location: { local: true } },
    { local: false, baseUrl: undefined, location: { local: false } },
    { local: false, baseUrl: "https://example.test", location: {} },
  ])(
    "keeps streaming choices on the media path (local=$local, endpoint=$baseUrl)",
    async ({ local, baseUrl, location }) => {
      mocks.listRealtimeTranscriptionProviders.mockReturnValue([
        {
          id: "catalog-streaming",
          label: "Catalog Streaming",
          local,
          apiKeyRequired: true,
          resolveConfig: ({ rawConfig }) => ({ ...rawConfig, baseUrl }),
          isConfigured: () => false,
          isConfiguredAsync: async ({ providerConfig }) =>
            providerConfig.apiKey === "catalog-test-key",
          createSession: () => {
            throw new Error("Catalog reads must not open a transcription session");
          },
        },
      ]);
      const respond = await invokeTalkHandler("talk.catalog", {
        config: {
          ...voiceCallConfig({
            streaming: {
              provider: "catalog-streaming",
              providers: { "catalog-streaming": { apiKey: "catalog-test-key" } },
            },
          }),
          talk: { transcription: { provider: "media-understanding" } },
        },
      });
      expectRespondOk(respond, {
        transcription: {
          keyOwnerAgentId: "main",
          source: "media-understanding",
          ready: false,
          providers: [],
          streamingProviders: [
            {
              id: "catalog-streaming",
              label: "Catalog Streaming",
              ...location,
              authRoute: "api-key",
              configured: true,
              modes: ["transcription"],
              transports: ["gateway-relay"],
              brains: ["none"],
            },
          ],
        },
      });
    },
  );

  it("reads independent provider sections while speech availability is pending", async () => {
    const realtimeRead = createDeferred<boolean>();
    mocks.listSpeechProviders.mockReturnValue([
      {
        id: "speech",
        label: "Speech",
        isConfiguredAsync: () => realtimeRead.promise,
      },
    ] as never);
    mocks.listRealtimeVoiceProviders.mockReturnValue([
      {
        id: "realtime",
        label: "Realtime",
        isConfigured: () => {
          realtimeRead.resolve(true);
          return true;
        },
      },
    ] as never);
    mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockRejectedValue(new Error("unavailable"));

    const respond = await invokeTalkHandler("talk.catalog", {
      config: realtimeConfig({ provider: "realtime" }),
    });
    expectRespondOk(respond, {
      speech: expect.objectContaining({
        providers: [expect.objectContaining({ id: "speech", configured: true })],
      }),
      realtime: expect.objectContaining({
        providers: [expect.objectContaining({ id: "realtime", configured: true })],
      }),
    });
  });

  it("rejects an ambiguous owner before discovering catalog providers", async () => {
    const respond = vi.fn();
    await mocks.listRealtimeTranscriptionProviders.withImplementation(
      () => {
        throw new Error("provider discovery failed");
      },
      () =>
        callTalkHandler("talk.catalog", {
          params: {},
          respond,
          config: {
            agents: { ownership: "explicit", entries: { primary: {}, voice: {} } },
          },
        }),
    );

    expectRespondError(respond, {
      code: ErrorCodes.INVALID_REQUEST,
      message:
        "Multiple agents are configured, but Talk session ownership has no explicit owner. Set talk.agentId to the agent that owns unscoped Talk sessions.",
    });
    expect(mocks.canonicalizeSpeechProviderId).not.toHaveBeenCalled();
    expect(mocks.listRealtimeTranscriptionProviders).not.toHaveBeenCalled();
    expect(mocks.listRealtimeVoiceProviders).not.toHaveBeenCalled();
  });

  it("keeps the active realtime provider ready when an inactive provider has an unresolved SecretRef", async () => {
    const active = { id: "openai", label: "OpenAI", createBridge: vi.fn() };
    const inactive = {
      id: "google",
      label: "Google",
      resolveConfig: ({ rawConfig }: RealtimeVoiceProviderResolveConfigContext) => {
        assertSecretInputResolved({
          value: rawConfig.apiKey,
          path: "talk.realtime.providers.google.apiKey",
        });
        return rawConfig;
      },
    };
    mocks.listRealtimeVoiceProviders.mockReturnValue([active, inactive] as never);
    mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReturnValue({
      provider: active,
      providerConfig: {},
    });
    const respond = await invokeTalkHandler("talk.catalog", {
      client: readClient(),
      config: realtimeConfig({
        provider: "openai",
        providers: {
          google: { apiKey: { source: "store", provider: "default", id: "GEMINI_API_KEY" } },
        },
      }),
    });
    expect(expectRespondOk(respond)).toMatchObject({
      realtime: {
        activeProvider: "openai",
        ready: true,
        providers: [
          { id: "openai", configured: true },
          { id: "google", configured: false },
        ],
      },
    });
  });

  it("returns an unconfigured row when the explicitly requested provider fails selection", async () => {
    const ref = { source: "store", provider: "default", id: "GEMINI_API_KEY" } as const;
    const path = "talk.realtime.providers.google.apiKey";
    mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockRejectedValue(
      new UnresolvedSecretInputError({ path, ref }),
    );
    mocks.listRealtimeVoiceProviders.mockReturnValue([
      {
        id: "google",
        label: "Google",
        resolveConfig: ({ rawConfig }: RealtimeVoiceProviderResolveConfigContext) => {
          assertSecretInputResolved({ value: rawConfig.apiKey, path });
          return rawConfig;
        },
      },
    ] as never);
    const respond = await invokeTalkHandler("talk.catalog", {
      client: readClient(),
      params: { provider: "google" },
      config: realtimeConfig({ provider: "openai", providers: { google: { apiKey: ref } } }),
    });
    expect(expectRespondOk(respond)).toMatchObject({
      realtime: {
        ready: false,
        activeProvider: "google",
        providers: [{ id: "google", configured: false }],
      },
    });
  });

  it.each(["inactive provider error", "active unresolved SecretRef"] as const)(
    "does not publish a partial catalog for an %s",
    async (failure) => {
      const failingId = failure === "inactive provider error" ? "google" : "openai";
      const resolveConfig = vi.fn(({ rawConfig }: RealtimeVoiceProviderResolveConfigContext) => {
        if (failure === "inactive provider error") {
          throw new Error("provider configuration failed");
        }
        assertSecretInputResolved({
          value: rawConfig.apiKey,
          path: "talk.realtime.providers.openai.apiKey",
        });
        return rawConfig;
      });
      const providers = ["openai", "google"].map((id) => ({
        id,
        label: id,
        createBridge: vi.fn(),
        isConfigured: () => true,
        resolveConfig: id === failingId ? resolveConfig : undefined,
      }));
      mocks.listRealtimeVoiceProviders.mockReturnValue(providers as never);
      mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReturnValue({
        provider: providers[0],
        providerConfig: {},
      });
      const respond = await invokeTalkHandler("talk.catalog", {
        client: readClient(),
        config: realtimeConfig({
          provider: "openai",
          model: "explicit-model",
          providers: {
            [failingId]: { apiKey: { source: "store", provider: "default", id: "VOICE_KEY" } },
          },
        }),
      });
      expect(resolveConfig).toHaveBeenCalled();
      expectRespondError(respond, {
        code: ErrorCodes.UNAVAILABLE,
        message: "Talk catalog is warming; retry shortly",
      });
    },
  );

  it.each([
    ["talk.catalog", {}],
    ["talk.client.create", { provider: "openai" }],
    ["talk.session.create", { mode: "realtime", transport: "gateway-relay", provider: "openai" }],
  ] as const)("isolates a cold realtime owner for %s", async (method, params) => {
    markTalkOwnerCold("talk:realtime");
    mocks.listRealtimeVoiceProviders.mockReturnValue([
      {
        id: "openai",
        label: "Realtime",
        resolveConfig: () => {
          throw new Error("cold SecretRef");
        },
      },
    ] as never);

    const respond = await invokeTalkHandler(method, {
      params,
      config: realtimeConfig({ provider: "openai" }),
    });
    if (method === "talk.catalog") {
      expect(expectRespondOk(respond)).toMatchObject({
        realtime: { ready: false, providers: [{ configured: false }] },
      });
    } else {
      expectRespondError(respond, { code: ErrorCodes.UNAVAILABLE });
    }
  });

  it.each([[[]], [["transcribe-default", "transcribe-alternate"]]])(
    "returns safe catalogs with transcription models %j",
    async (models) => {
      function metadata() {
        const speech = {
          id: "elevenlabs",
          label: "ElevenLabs",
          aliases: ["11labs"],
          models: ["eleven_flash_v2_5"],
          voices: ["voice-1"],
        };
        const transcription = {
          id: "openai",
          label: "OpenAI Realtime Transcription",
          aliases: ["openai-realtime"],
          defaultModel: "gpt-4o-transcribe",
        };
        const otherTranscription = {
          id: "deepgram",
          label: "Deepgram Realtime Transcription",
          aliases: ["deepgram-realtime"],
        };
        const realtime = {
          id: "google",
          label: "Google Live Voice",
          defaultModel: "gemini-live",
        };
        const otherRealtime = { id: "openai", label: "OpenAI Realtime" };
        const audio = () => [{ encoding: "pcm16", sampleRateHz: 24000, channels: 1 }];
        const capabilities = {
          transports: ["provider-websocket", "gateway-relay"],
          inputAudioFormats: audio(),
          outputAudioFormats: audio(),
          supportsBrowserSession: true,
          supportsBargeIn: true,
          supportsToolCalls: true,
          supportsVideoFrames: true,
          supportsSessionResumption: true,
        };
        return { speech, transcription, otherTranscription, realtime, otherRealtime, capabilities };
      }
      const { speech, transcription, otherTranscription, realtime, otherRealtime, capabilities } =
        metadata();
      const expected = metadata();
      mocks.listSpeechProviders.mockReturnValue([
        { ...speech, isConfigured: vi.fn(() => true) } as never,
      ]);
      mocks.listRealtimeTranscriptionProviders.mockReturnValue([
        {
          ...transcription,
          models,
          resolveConfig: vi.fn(({ rawConfig }) => rawConfig),
          isConfigured: vi.fn(({ providerConfig }) => providerConfig.apiKey === "stt-key"),
        } as never,
        {
          ...otherTranscription,
          resolveConfig: vi.fn(({ rawConfig }) => rawConfig),
          isConfigured: vi.fn(({ providerConfig }) => providerConfig.apiKey === "deepgram-key"),
        } as never,
      ]);
      mocks.listRealtimeVoiceProviders.mockReturnValue([
        {
          ...realtime,
          capabilities,
          resolveConfig: vi.fn(({ rawConfig }) => rawConfig),
          isConfigured: vi.fn(
            ({ providerConfig }) =>
              providerConfig.apiKey === "live-key" &&
              providerConfig.project === "base" &&
              providerConfig.model === "talk-model",
          ),
          createBrowserSession: vi.fn(),
          createBridge: vi.fn(),
        } as never,
        {
          ...otherRealtime,
          resolveConfig: vi.fn(({ rawConfig }) => rawConfig),
          isConfigured: vi.fn(({ providerConfig }) => providerConfig.apiKey === "openai-key"),
          createBridge: vi.fn(),
        } as never,
      ]);
      mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReturnValue({
        provider: { id: "google" },
        providerConfig: { apiKey: "live-key", project: "base", model: "talk-model" },
        capabilities: expectDefined(
          mocks.listRealtimeVoiceProviders()[0],
          "configured realtime fixture",
        ).capabilities,
      } as never);

      const respond = await invokeTalkHandler("talk.catalog", {
        client: readClient(),
        config: {
          talk: {
            provider: "elevenlabs",
            providers: { elevenlabs: { apiKey: "speech-key" } },
            realtime: {
              provider: "google",
              providers: {
                google: { apiKey: "live-key", project: "base" },
              },
              model: "talk-model",
            },
          },
          ...voiceCallConfig({
            streaming: {
              provider: "openai-realtime",
              providers: { "openai-realtime": { apiKey: "stt-key" } },
            },
          }),
        } as OpenClawConfig,
      });

      expect(respond).toHaveBeenCalledWith(
        true,
        {
          modes: ["realtime", "stt-tts", "transcription"],
          transports: ["webrtc", "provider-websocket", "gateway-relay", "managed-room"],
          brains: ["agent-consult", "direct-tools", "none"],
          speech: {
            ready: true,
            activeProvider: "elevenlabs",
            providers: [
              {
                ...expected.speech,
                configured: true,
                modes: ["stt-tts"],
                transports: ["managed-room"],
                brains: ["agent-consult"],
              },
            ],
          },
          transcription: {
            keyOwnerAgentId: "main",
            source: "streaming",
            ready: true,
            activeProvider: "openai",
            providers: [
              {
                ...expected.transcription,
                configured: true,
                modes: ["transcription"],
                transports: ["gateway-relay"],
                brains: ["none"],
                ...(models?.length ? { models } : {}),
              },
              {
                ...expected.otherTranscription,
                configured: false,
                modes: ["transcription"],
                transports: ["gateway-relay"],
                brains: ["none"],
              },
            ],
          },
          realtime: {
            ready: true,
            activeProvider: "google",
            providers: [
              {
                ...expected.realtime,
                ...expected.capabilities,
                configured: true,
                modes: ["realtime"],
                brains: ["agent-consult"],
              },
              {
                ...expected.otherRealtime,
                configured: false,
                modes: ["realtime"],
                brains: ["agent-consult"],
                supportsBrowserSession: false,
              },
            ],
          },
        },
        undefined,
      );
      const responsePayload = JSON.stringify(mockCallArg(respond, 0, 1));
      expect(responsePayload).not.toContain("speech-key");
      expect(responsePayload).not.toContain("stt-key");
      expect(responsePayload).not.toContain("live-key");
    },
  );

  it.each([{ voices: ["blue", "green"] }, { voices: [] }])(
    "reports only confirmed voices for a Gateway-controlled model ($voices)",
    async ({ voices }) => {
      const model = "example/private-selector";
      const providerConfig = { model, agentCallsUrl: "https://voice.example.com/calls" };
      const provider = {
        id: "openai",
        label: "Realtime",
        models: ["public-model"],
        defaultModel: "public-model",
        voices: ["unrelated-voice"],
        resolveConfig: ({ rawConfig }: RealtimeVoiceProviderResolveConfigContext) => {
          if (!rawConfig.model) {
            throw new Error("This route requires its configured model");
          }
          return rawConfig;
        },
        isConfigured: () => true,
        createBridge: vi.fn(),
      };
      mocks.listRealtimeVoiceProviders.mockReturnValue([provider]);
      mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockResolvedValue({
        provider,
        providerConfig,
        capabilities: { voices },
      });
      const respond = await invokeTalkHandler("talk.catalog", {
        client: readClient(),
        config: {
          talk: { realtime: { provider: "openai", providers: { openai: providerConfig } } },
        },
      });
      const catalog = expectRespondOk(respond);
      const entry = catalog.realtime.providers[0];
      expect(entry).toMatchObject({ configured: true, activeVoices: voices, voices });
      expect(entry).not.toHaveProperty("defaultModel");
      expect(entry).not.toHaveProperty("models");
      expect(JSON.stringify(catalog)).not.toContain(model);
    },
  );

  it("emits realtime models and voices and mirrors create-time configured inputs", async () => {
    const resolveBrowserSessionAuthRoute = vi.fn(async () => "api-key");
    const provider = {
      id: "openai",
      label: "OpenAI Realtime",
      defaultModel: "gpt-realtime-2.1",
      models: ["gpt-realtime-2.1"],
      voices: ["alloy", "marin"],
      resolveConfig: vi.fn(
        ({ rawConfig, agentId, surface }: RealtimeVoiceProviderResolveConfigContext) => ({
          ...rawConfig,
          model:
            rawConfig.model ??
            (agentId === "voice" && surface === "browser-session"
              ? "scoped-browser-default"
              : "legacy-default"),
        }),
      ),
      isConfigured: vi.fn(() => false),
      createBridge: vi.fn(),
      createBrowserSession: vi.fn(),
      [Symbol.for("openclaw.internal.realtime-voice-provider.v1")]: {
        isBrowserSessionConfigured: vi.fn(() => true),
        resolveBrowserSessionAuthRoute,
      },
    };
    mocks.listRealtimeVoiceProviders.mockReturnValue([provider] as never);
    mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReturnValue({
      provider: { id: "openai" },
      providerConfig: { model: "gpt-live-test-canary", apiKey: "synthetic-not-public" },
      capabilities: {
        transports: ["gateway-relay"],
        inputAudioFormats: [],
        outputAudioFormats: [],
        voices: ["marin", "cedar"],
        voiceSelectionPolicy: "allowlist-default",
        modelFamilySettings: {
          family: "gpt-live",
          unlistedModelVoices: "active",
          unsupportedTransports: ["provider-websocket"],
          gatewayRelayHandlesAgentConsult: true,
          hint: {
            titleKey: "talkPage.gptLive.title",
            descriptionKey: "talkPage.gptLive.hint",
            readyKey: "talkPage.gptLive.ready",
          },
        },
      },
    } as never);

    const respond = await invokeTalkHandler("talk.catalog", {
      client: readClient(),
      context: {
        getRuntimeConfig: () =>
          ({
            talk: {
              agentId: "voice",
              realtime: {
                provider: "openai",
                providers: { openai: { model: "gpt-realtime-2.1" } },
                model: "gpt-live-test-canary",
              },
            },
          }) as OpenClawConfig,
      },
    });

    const catalog = expectRespondOk(respond) as {
      realtime: { providers: Array<Record<string, unknown>> };
    };
    expectPartialCall(resolveBrowserSessionAuthRoute, {
      agentId: "voice",
      providerConfig: { model: "gpt-live-test-canary", apiKey: "synthetic-not-public" },
    });
    expect(JSON.stringify(catalog)).not.toContain("synthetic-not-public");
    expect(catalog.realtime.providers[0]).toMatchObject({
      authRoute: "api-key",
      defaultModel: "scoped-browser-default",
      models: ["gpt-realtime-2.1"],
      voices: ["alloy", "marin"],
      activeVoices: ["marin", "cedar"],
      activeVoiceSelectionPolicy: "allowlist-default",
      modelFamilySettings: {
        family: "gpt-live",
        unlistedModelVoices: "active",
        unsupportedTransports: ["provider-websocket"],
        gatewayRelayHandlesAgentConsult: true,
        hint: {
          titleKey: "talkPage.gptLive.title",
          descriptionKey: "talkPage.gptLive.hint",
          readyKey: "talkPage.gptLive.ready",
        },
      },
    });
    expect(JSON.stringify(catalog)).not.toContain("gpt-live-test-canary");
    expectPartialCall(mocks.resolveConfiguredRealtimeVoiceProviderAsync, {
      providerConfigOverrides: { model: "gpt-live-test-canary" },
      agentId: expect.any(String),
    });
    expect(catalog.realtime.providers[0]).toMatchObject({ configured: true });
  });

  it.each([undefined, "force-agent-consult"])(
    "resolves the relay catalog default for consult policy %s",
    async (consultRouting) => {
      const autoRespondToAudio = consultRouting !== "force-agent-consult";
      const expectedModel = autoRespondToAudio ? "relay-default" : "manual-relay-default";
      const azure = { endpoint: "https://example.openai.azure.com" };
      const isConfigured = vi.fn(({ providerConfig }) => providerConfig.model === expectedModel);
      const provider = {
        id: "relay",
        label: "Relay Voice",
        defaultModel: "legacy-default",
        resolveConfig: vi.fn(
          ({
            rawConfig,
            agentId,
            surface,
            autoRespondToAudio: autoRespond,
          }: RealtimeVoiceProviderResolveConfigContext) => ({
            ...rawConfig,
            model:
              agentId === "voice" && surface === "gateway-relay" && rawConfig.azure !== undefined
                ? autoRespond === false
                  ? "manual-relay-default"
                  : "relay-default"
                : "legacy-default",
          }),
        ),
        voices: ["relay-default"],
        isConfigured,
        capabilities: {
          transports: ["gateway-relay"],
          supportsToolCalls: true,
        },
        createBridge: vi.fn(),
      };
      mocks.listRealtimeVoiceProviders.mockReturnValue([provider] as never);
      mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReturnValue({
        provider,
        providerConfig: { model: expectedModel, azure },
        capabilities: provider.capabilities,
      } as never);

      const respond = await invokeTalkHandler("talk.catalog", {
        id: "relay-catalog",
        client: readClient(),
        context: {
          getRuntimeConfig: () =>
            ({
              talk: {
                agentId: "voice",
                realtime: {
                  provider: "relay",
                  transport: "gateway-relay",
                  consultRouting,
                  providers: { relay: { azure } },
                },
              },
            }) as OpenClawConfig,
        },
      });

      expect(mocks.resolveConfiguredRealtimeVoiceProviderAsync).toHaveBeenCalledWith(
        expect.objectContaining({ agentId: "voice", surface: "gateway-relay", autoRespondToAudio }),
      );
      const catalog = expectRespondOk(respond);
      expect(catalog.realtime).toEqual(expect.objectContaining({ ready: true }));
      expect(catalog.realtime.providers[0]).toMatchObject({
        configured: true,
        defaultModel: expectedModel,
        voices: ["relay-default"],
      });
      expect(provider.resolveConfig).not.toHaveBeenCalled();
    },
  );

  it.each(["realtime-fast", "realtime-fast-alias"])(
    "reports the runtime-selected automatic providers and configured rows for %s",
    async (configKey) => {
      const transcriptionSlow = {
        id: "transcription-slow",
        label: "Transcription Slow",
        autoSelectOrder: 20,
        isConfigured: vi.fn(({ providerConfig }) => providerConfig.enabled === true),
      };
      const transcriptionFast = {
        id: "transcription-fast",
        label: "Transcription Fast",
        models: ["transcribe-model"],
        autoSelectOrder: 10,
        isConfigured: vi.fn(
          ({ providerConfig }) =>
            providerConfig.enabled === true && providerConfig.model === "transcribe-model",
        ),
      };
      const realtimeSlow = {
        id: "realtime-slow",
        label: "Realtime Slow",
        autoSelectOrder: 20,
        isConfigured: vi.fn(({ providerConfig }) => providerConfig.enabled === true),
        createBridge: vi.fn(),
      };
      const realtimeFast = {
        id: "realtime-fast",
        aliases: ["realtime-fast-alias"],
        label: "Realtime Fast",
        autoSelectOrder: 10,
        isConfigured: vi.fn(({ providerConfig }) => providerConfig.enabled === true),
        createBridge: vi.fn(),
      };
      mocks.listRealtimeTranscriptionProviders.mockReturnValue([
        transcriptionSlow,
        transcriptionFast,
      ] as never);
      mocks.listRealtimeVoiceProviders.mockReturnValue([realtimeSlow, realtimeFast] as never);
      mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReturnValue({
        provider: realtimeFast,
        providerConfig: { enabled: true },
      } as never);

      const respond = await invokeTalkHandler("talk.catalog", {
        client: readClient(),
        config: {
          ...voiceModelConfig("transcription-fast/transcribe-model"),
          ...realtimeConfig({
            providers: {
              "realtime-slow": { enabled: true },
              [configKey]: { enabled: true },
            },
          }),
          ...voiceCallConfig({
            streaming: {
              providers: {
                "transcription-slow": { enabled: true },
                "transcription-fast": { enabled: true },
              },
            },
          }),
        } as OpenClawConfig,
      });

      expect(mockCallArg(respond, 0, 1)).toMatchObject({
        transcription: {
          source: "voice-model",
          ready: true,
          activeProvider: "transcription-fast",
          providers: [
            { id: "transcription-slow", configured: true },
            { id: "transcription-fast", configured: true },
          ],
        },
        realtime: {
          ready: true,
          activeProvider: "realtime-fast",
          providers: [
            { id: "realtime-slow", configured: true },
            { id: "realtime-fast", configured: true },
          ],
        },
      });
    },
  );

  it("keeps healthy streaming choices on the media route when an unloaded descriptor throws", async () => {
    using ids = vi
      .spyOn(eligibility, "listAvailableManifestContractValues")
      .mockReturnValue(["broken-stt", "mistral", "openai"]);
    const active = {
      id: "openai",
      label: "Active",
      isConfigured: () => false,
      createSession: vi.fn(),
    };
    mocks.listRealtimeTranscriptionProviders.mockImplementation(() => [active]);
    mocks.getRealtimeTranscriptionProvider.mockImplementation((id) => {
      if (id === "broken-stt") {
        throw new Error("synthetic descriptor failure");
      }
      return id === "mistral" ? { ...active, id, label: "Unloaded" } : undefined;
    });
    const respond = await invokeTalkHandler("talk.catalog", {
      config: { talk: { transcription: { provider: "media-understanding" } } },
      client: readClient(),
    });
    expect(ids).toHaveBeenCalledWith(
      expect.objectContaining({ contract: "realtimeTranscriptionProviders" }),
    );
    expect(mocks.getRealtimeTranscriptionProvider).toHaveBeenCalledWith(
      "broken-stt",
      expect.anything(),
    );
    expect(mockCallArg(respond, 0, 1)).toMatchObject({
      transcription: {
        source: "media-understanding",
        streamingProviders: [
          { id: "openai", configured: false },
          { id: "mistral", configured: false },
        ],
      },
    });
  });

  it("includes a provider-map transcription provider missing from the active registry", async () => {
    const openai = {
      id: "openai",
      label: "OpenAI Realtime Transcription",
      isConfigured: vi.fn(() => false),
    };
    const xai = {
      id: "xai",
      label: "xAI Realtime Transcription",
      resolveConfig: vi.fn(({ rawConfig }) => rawConfig),
      isConfigured: vi.fn(({ providerConfig }) => providerConfig.apiKey === "xai-key"),
    };
    mocks.listRealtimeTranscriptionProviders.mockReturnValue([openai] as never);
    mocks.getRealtimeTranscriptionProvider.mockImplementation((providerId: string | undefined) =>
      providerId === "xai" ? (xai as never) : undefined,
    );

    const respond = await invokeTalkHandler("talk.catalog", {
      client: readClient(),
      config: voiceCallConfig({
        streaming: {
          providers: { xai: { apiKey: "xai-key" } },
        },
      }) as OpenClawConfig,
    });

    expect(mockCallArg(respond, 0, 1)).toMatchObject({
      transcription: {
        source: "streaming-auto",
        ready: true,
        activeProvider: "xai",
        providers: [
          { id: "openai", configured: false },
          { id: "xai", configured: true },
        ],
      },
    });
  });

  it("reports the provider selected by runtime resolution when aliases collide", async () => {
    const transcriptionAlias = {
      id: "transcription-alias",
      label: "Transcription Alias",
      aliases: ["shared-transcription"],
      isConfigured: vi.fn(() => true),
    };
    const transcriptionDirect = {
      id: "shared-transcription",
      label: "Transcription Direct",
      isConfigured: vi.fn(() => true),
    };
    const realtimeAlias = {
      id: "realtime-alias",
      label: "Realtime Alias",
      aliases: ["shared-realtime"],
      isConfigured: vi.fn(() => true),
      createBridge: vi.fn(),
    };
    const realtimeDirect = {
      id: "shared-realtime",
      label: "Realtime Direct",
      isConfigured: vi.fn(() => true),
      createBridge: vi.fn(),
    };
    mocks.listRealtimeTranscriptionProviders.mockReturnValue([
      transcriptionAlias,
      transcriptionDirect,
    ] as never);
    mocks.listRealtimeVoiceProviders.mockReturnValue([realtimeAlias, realtimeDirect] as never);
    mocks.canonicalizeRealtimeTranscriptionProviderId.mockReturnValueOnce("shared-transcription");
    mocks.canonicalizeRealtimeVoiceProviderId.mockReturnValueOnce("shared-realtime");
    mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockReturnValue({
      provider: realtimeAlias,
      providerConfig: { enabled: true },
    } as never);

    const respond = await invokeTalkHandler("talk.catalog", {
      client: readClient(),
      config: {
        ...realtimeConfig({
          provider: "shared-realtime",
          providers: { "shared-realtime": { enabled: true } },
        }),
        ...voiceCallConfig({
          streaming: {
            provider: "shared-transcription",
            providers: { "shared-transcription": { enabled: true } },
          },
        }),
      } as OpenClawConfig,
    });

    expect(mockCallArg(respond, 0, 1)).toMatchObject({
      transcription: { source: "streaming", ready: true, activeProvider: "transcription-alias" },
      realtime: { ready: true, activeProvider: "realtime-alias" },
    });
  });

  it.each([false, true])(
    "reports unavailable catalog providers with explicit selection=%s",
    async (explicit) => {
      mocks.listRealtimeTranscriptionProviders.mockReturnValue([
        { id: "transcription", label: "Transcription", isConfigured: vi.fn(() => false) },
      ] as never);
      mocks.listRealtimeVoiceProviders.mockReturnValue([
        {
          id: "realtime",
          label: "Realtime",
          isConfigured: vi.fn(() => false),
          createBridge: vi.fn(),
        },
      ] as never);
      mocks.resolveConfiguredRealtimeVoiceProviderAsync.mockImplementation(() => {
        throw new Error(
          explicit
            ? "Realtime provider is not configured"
            : "No realtime voice provider configured",
        );
      });

      const respond = await invokeTalkHandler("talk.catalog", {
        client: readClient(),
        config: explicit
          ? {
              ...realtimeConfig({ provider: "realtime" }),
              ...voiceCallConfig({ streaming: { provider: "transcription" } }),
            }
          : {},
      });
      const catalog = mockCallArg(respond, 0, 1) as Record<string, Record<string, unknown>>;
      expect(catalog.transcription).toMatchObject({
        source: explicit ? "streaming" : "streaming-auto",
      });
      for (const kind of ["transcription", "realtime"]) {
        expect(catalog[kind]).toMatchObject({ ready: false });
        if (explicit) {
          expect(catalog[kind]).toMatchObject({ activeProvider: kind });
        } else {
          expect(catalog[kind]).not.toHaveProperty("activeProvider");
        }
      }
    },
  );
});
