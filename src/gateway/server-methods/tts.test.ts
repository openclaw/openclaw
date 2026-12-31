import { expectDefined } from "@openclaw/normalization-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import type { OpenClawConfig } from "../../config/types.js";
import type { SpeechProviderPlugin } from "../../plugins/types.js";
import { setActiveDegradedSecretOwners } from "../../secrets/runtime-degraded-state.js";
import type { SpeechProviderConfiguredContext } from "../../tts/provider-types.js";
import { isTtsProviderConfiguredAsync } from "../../tts/tts-provider-resolution.js";
import type { TtsSynthesisResult } from "../../tts/tts-runtime-types.js";
import { resolveTtsConfig } from "../../tts/tts-settings.js";
import { expectGatewayErrorResponse } from "./gateway-response.test-helpers.js";
import { ttsHandlers } from "./tts.js";

const mocks = vi.hoisted(() => ({
  updateTtsPrefsAsync: vi.fn(async () => {}),
  getRuntimeConfig: vi.fn(() => ({})),
  getSpeechProvider: vi.fn(),
  isTtsProviderConfiguredAsync: vi.fn<typeof isTtsProviderConfiguredAsync>(),
  listSpeechProviders: vi.fn(
    (): Array<
      Pick<
        SpeechProviderPlugin,
        "id" | "label" | "isConfigured" | "autoSelectOrder" | "models" | "voices"
      >
    > => [],
  ),
  resolveTtsSettingsSnapshotAsync: vi.fn(),
  resolveExplicitTtsOverridesAsync: vi.fn(() => ({})),
  resolveTtsConfig: vi.fn(() => ({ maxTextLength: 4096 })),
  synthesizeSpeech: vi.fn(async (): Promise<TtsSynthesisResult> => ({
    success: true,
    audioBuffer: Buffer.from([1, 2, 3]),
    provider: "openai",
    outputFormat: "mp3",
    fileExtension: ".mp3",
  })),
  textToSpeech: vi.fn(),
  resolveProviderAuthProfileApiKey:
    vi.fn<(params: { provider: string }) => Promise<string | undefined>>(),
}));

vi.mock("../../plugins/provider-auth-availability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/provider-auth-availability.js")>()),
  resolveProviderAuthProfileApiKey: mocks.resolveProviderAuthProfileApiKey,
}));

vi.mock("../../tts/tts-settings-write-worker.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tts/tts-settings-write-worker.js")>()),
  updateTtsPrefsAsync: mocks.updateTtsPrefsAsync,
}));

vi.mock("../../config/config.js", () => ({
  getRuntimeConfig:
    mocks.getRuntimeConfig as typeof import("../../config/config.js").getRuntimeConfig,
}));

vi.mock("../../tts/provider-registry.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tts/provider-registry.js")>()),
  canonicalizeSpeechProviderId: vi.fn(),
  getSpeechProvider: mocks.getSpeechProvider,
  listSpeechProviders: mocks.listSpeechProviders,
}));

// mock-isolation: TTS RPCs supply preference settings without reading the host machine's SQLite preference path.
vi.mock("../../tts/tts-preferences.js", () => ({
  prepareTtsPreferences: async () => ({}),
}));

vi.mock("../../tts/tts-settings.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../tts/tts-settings.js")>()),
  resolveTtsSettingsSnapshotAsync: mocks.resolveTtsSettingsSnapshotAsync,
}));

// mock-isolation: TTS RPCs use fixture settings and synthesis without machine preference bindings.
vi.mock("../../tts/tts.js", async () => ({
  isTtsProviderConfiguredAsync: mocks.isTtsProviderConfiguredAsync,
  listTtsPersonas: vi.fn(() => []),
  resolveExplicitTtsOverridesAsync: mocks.resolveExplicitTtsOverridesAsync,
  resolveTtsConfig: mocks.resolveTtsConfig,
  resolveTtsPrefsPathAsync: vi.fn(async () => "/tmp/tts.json"),
  resolveTtsProviderOrder: (await import("../../tts/tts-provider-resolution.js"))
    .resolveTtsProviderOrder,
  synthesizeSpeech: mocks.synthesizeSpeech,
  textToSpeech: mocks.textToSpeech as typeof import("../../tts/tts.js").textToSpeech,
}));

async function callTts(method: string, params: Record<string, unknown> = {}) {
  const respond = vi.fn();
  await expectDefined(
    ttsHandlers[method],
    `TTS handler ${method}`,
  )({
    params,
    respond,
    context: { getRuntimeConfig: mocks.getRuntimeConfig },
  } as never);
  return respond;
}

function settings(provider = "openai") {
  return {
    autoMode: "off",
    config: resolveTtsConfig(provider ? { tts: { provider } } : {}),
    prefs: {},
    prefsPath: "/tmp/tts.json",
    ...(provider ? { preferredProvider: provider } : {}),
  };
}

function makeProvider(id: string, label: string, configured: boolean, autoSelectOrder?: number) {
  return {
    id,
    label,
    autoSelectOrder,
    models: [`${id}-speech-model`],
    voices: [`${id}-voice`],
    isConfigured: vi.fn((_ctx: SpeechProviderConfiguredContext) => configured),
  };
}

function providerView(id: string, name: string, configured: boolean) {
  return { id, name, configured, models: [`${id}-speech-model`], voices: [`${id}-voice`] };
}

function expectProviderResponse(respond: ReturnType<typeof vi.fn>, payload: object) {
  expect(respond).toHaveBeenCalledWith(true, expect.objectContaining(payload));
}

describe("ttsHandlers", () => {
  beforeEach(() => {
    setActiveDegradedSecretOwners([]);
    for (const mock of Object.values(mocks)) {
      mock.mockReset();
    }
    mocks.resolveTtsSettingsSnapshotAsync.mockResolvedValue(settings());
    mocks.isTtsProviderConfiguredAsync.mockResolvedValue(true);
  });

  it.each(
    ["tts.status", "tts.providers"].flatMap((method) =>
      (
        [
          [false, undefined, false, true, false],
          [false, "present", false, true, false],
          [true, undefined, false, true, false],
          [true, "missing", false, false, false],
          [true, "present", false, true, false],
          [true, "missing", true, true, false],
          [true, undefined, false, true, true],
          [true, "missing", false, false, true],
        ] as const
      ).map(([configuredFallback, binding, directKey, ready, inventoryMiss]) => ({
        method,
        configuredFallback,
        binding,
        directKey,
        ready,
        inventoryMiss,
      })),
    ),
  )(
    "$method reports configuredFallback=$configuredFallback binding=$binding directKey=$directKey inventoryMiss=$inventoryMiss without repeating unchanged probes",
    async ({ method, configuredFallback, binding, directKey, ready, inventoryMiss }) => {
      mocks.resolveProviderAuthProfileApiKey.mockImplementation(async ({ provider }) =>
        provider === "elevenlabs" ? "saved-key" : undefined,
      );
      const providers = [
        {
          ...makeProvider("openai", "OpenAI", false, 1),
          isConfigured: vi.fn(({ providerConfig }: SpeechProviderConfiguredContext) =>
            Boolean(providerConfig.apiKey),
          ),
        },
        {
          ...makeProvider("elevenlabs", "ElevenLabs", false, 2),
          isConfigured: vi.fn(
            ({ providerConfig }: SpeechProviderConfiguredContext) =>
              !configuredFallback || Boolean(providerConfig.apiKey),
          ),
        },
      ];
      const primaryReady = inventoryMiss && binding === "missing";
      const cfg: OpenClawConfig = configuredFallback
        ? {
            agents: {
              defaults: {
                voiceModel: {
                  fallbacks: [
                    ...(primaryReady ? [] : ["openai/openai-speech-model"]),
                    "elevenlabs/elevenlabs-speech-model",
                  ],
                },
              },
            },
          }
        : {};
      if (binding) {
        cfg.tts = {
          providers: {
            ...(primaryReady ? { openai: { apiKey: "primary-key" } } : {}),
            elevenlabs: directKey ? { apiKey: "configured-key" } : {},
          },
          personas: {
            narrator: {
              fallbackPolicy: "fail",
              providers: {
                openai: configuredFallback ? {} : { apiKey: "persona-key" },
                ...(binding === "present" ? { elevenlabs: {} } : {}),
              },
            },
          },
        };
      }
      mocks.getRuntimeConfig.mockReturnValue(cfg);
      mocks.getSpeechProvider.mockImplementation((id) =>
        providers.find((entry) => entry.id === id),
      );
      mocks.listSpeechProviders.mockReturnValue(inventoryMiss ? providers.slice(0, 1) : providers);
      mocks.resolveTtsSettingsSnapshotAsync.mockResolvedValue({
        ...settings(""),
        config: resolveTtsConfig(cfg),
        prefs: binding ? { tts: { persona: "narrator" } } : {},
      });
      mocks.isTtsProviderConfiguredAsync.mockImplementation(isTtsProviderConfiguredAsync);
      const active = configuredFallback ? "openai" : "elevenlabs";
      expectProviderResponse(
        await callTts(method),
        method === "tts.providers"
          ? {
              active,
              providers: [
                providerView("openai", "OpenAI", primaryReady),
                providerView("elevenlabs", "ElevenLabs", ready),
              ],
            }
          : {
              provider: active,
              fallbackProviders: configuredFallback && ready ? ["elevenlabs"] : [],
            },
      );
      for (const provider of providers) {
        const recovered = provider.id === "elevenlabs" && configuredFallback && ready && !directKey;
        expect(provider.isConfigured).toHaveBeenCalledTimes(recovered ? 2 : 1);
        if (recovered) {
          expect(
            provider.isConfigured.mock.calls.map(([ctx]) => ctx.providerConfig.apiKey),
          ).toEqual([undefined, "saved-key"]);
        }
      }
    },
  );

  it("reports supported voice fallbacks before automatic providers", async () => {
    const voiceModel = {
      primary: "google/google-speech-model",
      fallbacks: ["openai/gpt-4o-transcribe", "elevenlabs/eleven_multilingual_v2"],
    };
    mocks.getRuntimeConfig.mockReturnValue({ agents: { defaults: { voiceModel } } });
    mocks.resolveTtsSettingsSnapshotAsync.mockResolvedValue(settings("google"));
    mocks.listSpeechProviders.mockReturnValue([
      makeProvider("google", "Google", true, 50),
      { ...makeProvider("openai", "OpenAI", true, 10), models: ["gpt-4o-mini-tts"] },
      { ...makeProvider("elevenlabs", "ElevenLabs", true, 20), models: ["eleven_multilingual_v2"] },
    ]);

    expectProviderResponse(await callTts("tts.status"), {
      provider: "google",
      fallbackProvider: "elevenlabs",
      fallbackProviders: ["elevenlabs", "openai"],
    });
  });

  it("probes configured fallbacks missing from the prepared inventory", async () => {
    const providers = [
      makeProvider("openai", "OpenAI", true),
      makeProvider("google", "Google", false),
    ];
    mocks.listSpeechProviders.mockReturnValue(providers);
    mocks.getRuntimeConfig.mockReturnValue({
      agents: { defaults: { voiceModel: { primary: "voice-model-only/speech" } } },
    });
    mocks.isTtsProviderConfiguredAsync.mockImplementation(async (_config, provider) => {
      const providerId = typeof provider === "string" ? provider : provider.id;
      return providerId !== "google";
    });

    const respond = await callTts("tts.status", {});

    expectProviderResponse(respond, {
      provider: "openai",
      fallbackProvider: "voice-model-only",
      fallbackProviders: ["voice-model-only"],
      providerStates: [
        { id: "openai", label: "OpenAI", configured: true },
        { id: "google", label: "Google", configured: false },
      ],
    });
  });

  it("returns INVALID_REQUEST when TTS override validation fails", async () => {
    mocks.resolveExplicitTtsOverridesAsync.mockImplementation(() => {
      throw new Error('Unknown TTS provider "bad".');
    });

    const respond = await callTts("tts.convert", { text: "hello", provider: "bad" });

    expectGatewayErrorResponse(respond, {
      code: ErrorCodes.INVALID_REQUEST,
      message: 'Error: Unknown TTS provider "bad".',
    });
    expect(mocks.textToSpeech).not.toHaveBeenCalled();
  });

  it("tts.speak returns the synthesized clip inline with provider metadata", async () => {
    const respond = await callTts("tts.speak", { text: "Hello there." });

    expect(respond).toHaveBeenCalledWith(true, {
      audioBase64: Buffer.from([1, 2, 3]).toString("base64"),
      provider: "openai",
      outputFormat: "mp3",
      mimeType: "audio/mpeg",
      fileExtension: ".mp3",
    });
  });

  it("identifies the primary unconfigured speech provider without hiding an attempted provider's error", async () => {
    const unconfigured = {
      provider: "openai",
      outcome: "skipped",
      reasonCode: "not_configured",
    } as const;
    const networkFailure = {
      provider: "elevenlabs",
      outcome: "failed",
      reasonCode: "provider_error",
    } as const;
    mocks.synthesizeSpeech.mockResolvedValueOnce({ success: false, attempts: [unconfigured] });
    const unavailable = await callTts("tts.speak", { text: "Hello." });
    expect(unavailable.mock.calls[0]?.[2]).toMatchObject({
      details: { unconfiguredSpeechProvider: "openai" },
    });
    mocks.synthesizeSpeech.mockResolvedValueOnce({
      success: false,
      error: "ElevenLabs network error",
      attempts: [networkFailure, unconfigured],
    });
    const failed = await callTts("tts.speak", { text: "Hello." });
    expectGatewayErrorResponse(failed, {
      code: ErrorCodes.UNAVAILABLE,
      message: "ElevenLabs network error",
    });
    expect(failed.mock.calls[0]?.[2]?.details).toBeUndefined();
  });

  it.each([
    { text: "   ", message: "tts.speak requires text" },
    {
      text: "This text is definitely too long.",
      message: "tts.speak text too long (33 chars, max 10)",
    },
    { failure: "synthesis", message: "No TTS provider is configured." },
    {
      failure: "secret",
      message:
        "SecretSurfaceUnavailableError: Secret owner capability:tts is configured but unavailable (secret reference was not found).: code=SECRET_SURFACE_UNAVAILABLE",
    },
  ])("tts.speak rejects $message", async ({ text = "Hello", failure, message }) => {
    mocks.resolveTtsConfig.mockReturnValue({ maxTextLength: 10 });
    if (failure === "synthesis") {
      mocks.synthesizeSpeech.mockResolvedValue({ success: false, error: message });
    } else if (failure === "secret") {
      setActiveDegradedSecretOwners([
        {
          ownerKind: "capability",
          ownerId: "tts",
          state: "unavailable",
          paths: ["tts.providers.elevenlabs.apiKey"],
          refKeys: ["env:default:ELEVENLABS_API_KEY"],
          reason: "secret reference was not found",
        },
      ]);
    }
    const respond = await callTts("tts.speak", { text });
    expectGatewayErrorResponse(respond, {
      code: failure ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST,
      message,
    });
    if (failure === "secret") {
      expect(respond.mock.calls[0]?.[2]).toMatchObject({
        details: { reason: "SECRET_SURFACE_UNAVAILABLE", ownerKind: "capability", ownerId: "tts" },
      });
    }
    if (failure !== "synthesis") {
      expect(mocks.synthesizeSpeech).not.toHaveBeenCalled();
    }
  });
});
