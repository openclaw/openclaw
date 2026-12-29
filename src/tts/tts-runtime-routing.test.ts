import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDeferred, nextEventLoopTurn } from "../../test/helpers/promise.js";
import { retainCommandProcessCleanup } from "../process/exec-spawn.js";
import {
  buildTtsSystemPromptHint,
  createMockSpeechProvider,
  createTtsConfig,
  expectTtsPayloadResult,
  installSpeechProviders,
  listSpeechVoices,
  prepareTtsRequest,
  prefsPathFor,
  requireFirstSynthesisRequest,
  requireRecord,
  resetTtsRuntime,
  setRuntimeConfigSnapshot,
  synthesizeMock,
  synthesizeSpeech,
  synthesizeTalkSpeech,
  textToSpeech,
  textToSpeechCore,
  transcodeAudioBufferMock,
  type OpenClawConfig,
  type SpeechListVoicesRequest,
  type TtsConfig,
} from "./tts-runtime.test-support.js";
import * as ttsSettings from "./tts-settings.js";

const { resolveExplicitTtsOverridesAsync } = await import("./tts-request.js");

const mockConfig = (providerConfig: Record<string, unknown>): OpenClawConfig => ({
  tts: { enabled: true, provider: "mock", providers: { mock: providerConfig } },
});
const expectVoiceMemo = (mediaExtension: string) =>
  expectTtsPayloadResult({
    channel: "voice-memo-chat",
    prefsName: `voice-memo-${mediaExtension}`,
    text: "A native voice memo.",
    target: "audio-file",
    audioAsVoice: true,
    mediaExtension,
    providerResult: {
      audioBuffer: Buffer.from("mp3"),
      outputFormat: "mp3",
      fileExtension: ".mp3",
      voiceCompatible: false,
    },
  });

describe("TTS runtime native voice-note routing", () => {
  it("speaks stripped code through the explicit textToSpeech conversion path", async () => {
    let mediaDir: string | undefined;
    try {
      const result = await textToSpeech({
        text: "```ts\nconst answer = 42;\n```",
        cfg: createTtsConfig("openclaw-speech-core-code-convert-test"),
      });

      expect(result.success).toBe(true);
      const request = requireFirstSynthesisRequest("explicit code conversion request");
      expect(request.text).toBe("const answer = 42;");
      mediaDir = result.audioPath ? path.dirname(result.audioPath) : undefined;
    } finally {
      if (mediaDir) {
        rmSync(mediaDir, { recursive: true, force: true });
      }
    }
  });

  it("speaks the start of a Talk reply over maxTextLength and still rejects it for plain TTS", async () => {
    const cfg = createTtsConfig("openclaw-speech-core-talk-length-test", { maxTextLength: 20 });
    const text = "**Long** reply that keeps going well past the limit.";
    synthesizeMock.mockClear();

    const plain = await synthesizeSpeech({ text, cfg });
    expect(plain).toMatchObject({
      success: false,
      error: expect.stringContaining("Text too long"),
    });
    expect(synthesizeMock).not.toHaveBeenCalled();

    const talk = await synthesizeTalkSpeech({ text, cfg, disableFallback: true });
    expect(talk.success).toBe(true);
    expect(requireFirstSynthesisRequest("Talk request").text).toBe("Long reply that k...");
  });

  it("returns a normal TTS failure when audio persistence rejects", async () => {
    const result = await textToSpeechCore(
      {
        text: "Store this synthesized reply.",
        cfg: createTtsConfig("openclaw-speech-core-persistence-failure-test"),
      },
      async () => {
        throw new Error("Media exceeds configured limit");
      },
    );

    expect(result).toMatchObject({
      success: false,
      error: "TTS audio persistence failed",
      provider: "mock",
    });
  });

  afterEach(resetTtsRuntime);

  it.each(["success", "failure"])(
    "does not save audio or start a fallback after cancelled synthesis reports %s",
    async (outcome) => {
      const started = Promise.withResolvers<void>();
      const completion = Promise.withResolvers<Awaited<ReturnType<typeof synthesizeMock>>>();
      const fallback = vi.fn(synthesizeMock);
      const persist = vi.fn(async () => "cancelled.mp3");
      installSpeechProviders([
        createMockSpeechProvider("primary", {
          synthesize: () => {
            started.resolve();
            return completion.promise;
          },
        }),
        createMockSpeechProvider("fallback", { synthesize: fallback }),
      ]);
      const controller = new AbortController();
      const reason = new Error("Turn stopped");
      const pending = textToSpeechCore(
        {
          text: "Read this aloud.",
          cfg: { tts: { provider: "primary" } },
          channel: "voice-memo-chat",
          signal: controller.signal,
        },
        persist,
      );
      await started.promise;
      controller.abort(reason);
      if (outcome === "failure") {
        completion.reject(new Error("Speech request aborted"));
      } else {
        completion.resolve({
          audioBuffer: Buffer.from("late audio"),
          fileExtension: ".mp3",
          outputFormat: "mp3",
          voiceCompatible: false,
        });
      }
      await expect(pending).rejects.toBe(reason);
      expect(fallback).not.toHaveBeenCalled();
      expect(transcodeAudioBufferMock).not.toHaveBeenCalled();
      expect(persist).not.toHaveBeenCalled();
    },
  );

  it("retains conversion cleanup after Stop without publishing audio", async () => {
    const started = createDeferred();
    const cleanup = createDeferred();
    const controller = new AbortController();
    const reason = new Error("turn stopped during conversion");
    const persist = vi.fn(async () => "cancelled.caf");
    let settled = false;
    transcodeAudioBufferMock.mockImplementationOnce(async () => {
      retainCommandProcessCleanup(cleanup.promise);
      started.resolve();
      return { ok: false, reason: "transcoder-failed" };
    });
    const pending = textToSpeechCore(
      {
        text: "Read this aloud.",
        cfg: createTtsConfig("openclaw-speech-conversion-cleanup"),
        channel: "voice-memo-chat",
        signal: controller.signal,
      },
      persist,
    ).then(
      (value) => {
        settled = true;
        return value;
      },
      (error: unknown) => {
        settled = true;
        return error;
      },
    );
    try {
      await started.promise;
      controller.abort(reason);
      await nextEventLoopTurn();
      expect(settled).toBe(false);
      expect(persist).not.toHaveBeenCalled();
      cleanup.resolve();
      expect(await pending).toBe(reason);
      expect(persist).not.toHaveBeenCalled();
    } finally {
      cleanup.resolve();
      await pending;
    }
  });

  it.each([undefined, "automatic/transcription-only"])(
    "does not hydrate automatic fallbacks for voice reference %s",
    async (reference) => {
      installSpeechProviders([
        createMockSpeechProvider("mock", { isConfigured: () => false }),
        createMockSpeechProvider("automatic", {
          defaultModel: "speech",
          models: ["speech"],
          isConfigured: ({ providerConfig }) => Boolean(providerConfig.apiKey),
        }),
        createMockSpeechProvider("ready", { autoSelectOrder: 3 }),
      ]);
      const resolveSavedKey = vi.fn(async () => "synthetic-saved-key");
      const persist = vi.fn(async () => "fixture-audio.ogg");
      for (const apiKey of [undefined, "synthetic-config-key"]) {
        const cfg = createTtsConfig("automatic-fallback-key-scope", {
          providers: { automatic: apiKey ? { apiKey } : {} },
        });
        if (reference) {
          cfg.agents = { defaults: { voiceModel: { fallbacks: [reference] } } };
        }
        const result = await textToSpeechCore(
          { text: "Use only my configured speech fallback.", cfg },
          persist,
          resolveSavedKey,
        );

        expect(result).toMatchObject({
          success: true,
          provider: apiKey ? "automatic" : "ready",
          attemptedProviders: apiKey ? ["mock", "automatic"] : ["mock", "automatic", "ready"],
        });
        expect(resolveSavedKey).not.toHaveBeenCalled();
        expect(synthesizeMock.mock.lastCall?.[0].providerConfig.apiKey).toBe(apiKey);
      }
    },
  );

  it("resolves persona config through the adapter before fallback auth", async () => {
    installSpeechProviders([
      createMockSpeechProvider("mock", { isConfigured: () => false }),
      createMockSpeechProvider("other", {
        defaultModel: "speech",
        models: ["speech"],
        resolveConfig: ({ rawConfig }) => {
          const raw = requireRecord(requireRecord(rawConfig.providers, "providers").other, "other");
          return { ...raw, baseUrl: String(raw.baseUrl).replace(/\/+$/u, "") };
        },
        isConfigured: ({ providerConfig }) => Boolean(providerConfig.apiKey),
      }),
    ]);
    const cfg = createTtsConfig("adapter-owned-fallback-destination", {
      providers: { other: { baseUrl: "https://base.example.test/" } },
      persona: "reader",
      personas: {
        reader: {
          fallbackPolicy: "provider-defaults",
          providers: { other: { baseUrl: "https://speech.example.test/route/" } },
        },
      },
    });
    cfg.agents = { defaults: { voiceModel: { fallbacks: ["other/speech"] } } };
    const saved = JSON.stringify(cfg);
    const resolveSavedKey = vi.fn(async () => "synthetic-saved-key");
    const result = await textToSpeechCore(
      { text: "Use the adapter's resolved destination.", cfg },
      async () => "fixture-audio.ogg",
      resolveSavedKey,
    );
    expect(result).toMatchObject({ success: true, provider: "other" });
    expect(resolveSavedKey).toHaveBeenCalledExactlyOnceWith({
      provider: "other",
      cfg: expect.any(Object),
      providerConfig: expect.objectContaining({ baseUrl: "https://speech.example.test/route" }),
    });
    expect(requireFirstSynthesisRequest("resolved fallback").providerConfig.baseUrl).toBe(
      "https://speech.example.test/route",
    );
    expect(JSON.stringify(cfg)).toBe(saved);
  });

  it("tries eligible normalized voice models in configured order when a fallback returns to the primary provider", async () => {
    installSpeechProviders([
      createMockSpeechProvider("mock", { models: ["primary", "last"] }),
      createMockSpeechProvider("other", {
        models: ["next"],
        parseDirectiveToken: ({ value }) => ({
          handled: true,
          overrides: { modelId: value === "retired-next" ? "next" : value },
        }),
      }),
    ]);
    synthesizeMock
      .mockRejectedValueOnce(new Error("Primary failed"))
      .mockRejectedValueOnce(new Error("Next failed"));
    const voiceModel = {
      primary: "mock/primary",
      fallbacks: ["other/transcription-only", "other/retired-next", "mock/last"],
    };
    const result = await synthesizeSpeech({
      text: "Use the next model.",
      cfg: { agents: { defaults: { voiceModel } } },
    });

    expect(result).toMatchObject({
      success: true,
      providerModel: "last",
      attemptedProviders: ["mock", "other", "mock"],
    });
    expect(synthesizeMock.mock.calls.map(([request]) => request.providerConfig.modelId)).toEqual([
      "primary",
      "next",
      "last",
    ]);
  });

  it.each(["primary", "fallback"])(
    "normalizes a saved %s through its speech provider",
    async (kind) => {
      installSpeechProviders([
        createMockSpeechProvider("mock", {
          defaultModel: "current-speech",
          models: ["current-speech", "fast-speech"],
          parseDirectiveToken: ({ value }) => ({
            handled: true,
            overrides: { model: value === "retired-speech" ? "current-speech" : value },
          }),
        }),
      ]);
      const cfg = mockConfig({});
      cfg.agents = {
        defaults: {
          voiceModel:
            kind === "primary"
              ? { primary: "mock/retired-speech" }
              : {
                  primary: "mock/fast-speech",
                  fallbacks: ["mock/unknown", "mock/transcription-only", "mock/retired-speech"],
                },
        },
      };
      const saved = JSON.stringify(cfg);
      if (kind === "fallback") {
        synthesizeMock.mockRejectedValueOnce(new Error("Fast speech model unavailable"));
      }
      const result = await synthesizeSpeech({
        text: "Use my saved voice model.",
        cfg,
        disableFallback: kind === "primary",
      });

      expect(result.success).toBe(true);
      expect(synthesizeMock.mock.calls.map(([request]) => request.providerConfig.model)).toEqual(
        kind === "primary" ? ["current-speech"] : ["fast-speech", "current-speech"],
      );
      expect(JSON.stringify(cfg)).toBe(saved);
    },
  );

  it("uses persona provider aliases while keeping canonical bindings and fail policy", async () => {
    installSpeechProviders([createMockSpeechProvider("mock", { aliases: ["mock-alias"] })]);
    const bindings: Record<string, Record<string, unknown>> = {
      "mock-alias": { speakerVoice: "alias-voice" },
    };
    const cfg: OpenClawConfig = {
      tts: {
        persona: "narrator",
        personas: {
          narrator: { provider: "mock-alias", fallbackPolicy: "fail", providers: bindings },
        },
      },
    };
    const speak = () => synthesizeSpeech({ text: "Hello", cfg, disableFallback: true });

    expect(await speak()).toMatchObject({ success: true, provider: "mock" });
    expect(requireFirstSynthesisRequest("alias persona").providerConfig.speakerVoice).toBe(
      "alias-voice",
    );

    synthesizeMock.mockClear();
    bindings.mock = { speakerVoice: "canonical-voice" };
    expect(await speak()).toMatchObject({ success: true, provider: "mock" });
    expect(requireFirstSynthesisRequest("canonical persona").providerConfig.speakerVoice).toBe(
      "canonical-voice",
    );

    synthesizeMock.mockClear();
    delete bindings.mock;
    delete bindings["mock-alias"];
    bindings.unrelated = { speakerVoice: "unrelated-voice" };
    expect(await speak()).toMatchObject({
      success: false,
      attempts: [{ provider: "mock", outcome: "skipped", personaBinding: "missing" }],
    });
    expect(synthesizeMock).not.toHaveBeenCalled();
  });

  it.each<{
    pinSource: string;
    primary: string | undefined;
    modelKey: string;
    configResolver?: boolean;
  }>([
    ...["provider", "persona", "directive"].flatMap((pinSource) =>
      [
        { primary: "mock/primary", modelKey: "modelId" },
        { primary: undefined, modelKey: "modelId" },
        { primary: "mock/unsupported", modelKey: "modelId" },
        { primary: undefined, modelKey: "model" },
      ].map(({ primary, modelKey }) => ({ pinSource, primary, modelKey })),
    ),
    { pinSource: "ignored persona", primary: undefined, modelKey: "model" },
    { pinSource: "ignored request", primary: undefined, modelKey: "modelId" },
    { pinSource: "persona", primary: undefined, modelKey: "modelId", configResolver: false },
    { pinSource: "directive", primary: undefined, modelKey: "modelId", configResolver: false },
  ])(
    "produces fallback audio after the $pinSource $modelKey fails with primary=$primary and configResolver=$configResolver",
    async ({ pinSource, primary, modelKey, configResolver = true }) => {
      const requestedModels: unknown[] = [];
      const audioBuffer = Buffer.from("fallback audio");
      installSpeechProviders([
        createMockSpeechProvider("mock", {
          models: ["primary", "pinned", "fallback"],
          resolveConfig: configResolver
            ? ({ rawConfig }) => {
                const providers = requireRecord(rawConfig.providers, "providers");
                const config = requireRecord(providers.mock, "mock provider");
                return {
                  [modelKey]: config[modelKey],
                  speakerVoice: config.speakerVoice,
                  instructions: config.instructions,
                };
              }
            : undefined,
          synthesize: async ({ providerConfig, providerOverrides }) => {
            const request = { ...providerConfig, ...providerOverrides };
            expect(request.speakerVoice).toBe("narrator");
            expect(request.instructions).toBe("Speak calmly.");
            requestedModels.push(request[modelKey]);
            if (request[modelKey] !== "fallback") {
              throw new Error("Speech model unavailable");
            }
            return {
              audioBuffer,
              fileExtension: ".mp3",
              outputFormat: "mp3",
              voiceCompatible: false,
            };
          },
        }),
      ]);
      const pin = { [modelKey]: "pinned", speakerVoice: "narrator", instructions: "Speak calmly." };
      const hasConfigPin = ["provider", "ignored persona", "ignored request"].includes(pinSource);
      const cfg = mockConfig(
        pinSource === "persona" || pinSource === "directive"
          ? {}
          : { ...pin, [modelKey]: hasConfigPin ? "pinned" : undefined },
      );
      if (pinSource === "persona" || pinSource === "ignored persona") {
        cfg.tts!.persona = "narrator";
        cfg.tts!.personas = {
          narrator: {
            provider: pinSource === "persona" ? "mock" : undefined,
            providers: { mock: pinSource === "persona" ? pin : { modelId: "fallback" } },
          },
        };
      }
      cfg.agents = {
        defaults: {
          voiceModel: { primary, fallbacks: ["mock/fallback"] },
        },
      };

      const saved = JSON.stringify(cfg);
      const result = await synthesizeSpeech({
        text: "Use my fallback voice model.",
        cfg,
        overrides:
          pinSource === "directive"
            ? { providerOverrides: { mock: pin } }
            : pinSource === "ignored request"
              ? { providerOverrides: { mock: { model: "fallback" } } }
              : undefined,
      });

      expect(requestedModels).toEqual(["pinned", "fallback"]);
      expect(result.success).toBe(true);
      expect(result.audioBuffer).toEqual(audioBuffer);
      expect(JSON.stringify(cfg)).toBe(saved);
    },
  );

  it("keeps displaced fallback models in order across explicitly selected providers", async () => {
    const requestedModels: string[] = [];
    installSpeechProviders(
      ["mock", "other", "third"].map((id) =>
        createMockSpeechProvider(id, {
          models: ["primary", "pinned", "fallback"],
          synthesize: async (request) => {
            const selected = `${id}/${String(request.providerConfig.modelId)}`;
            requestedModels.push(selected);
            if (selected !== "mock/fallback") {
              throw new Error("Speech model unavailable");
            }
            return synthesizeMock(request);
          },
        }),
      ),
    );
    const cfg = mockConfig({ modelId: "pinned" });
    cfg.tts!.providers!.third = { modelId: "pinned" };
    cfg.agents = {
      defaults: {
        voiceModel: { primary: "other/primary", fallbacks: ["third/fallback", "mock/fallback"] },
      },
    };

    const result = await synthesizeSpeech({ text: "Keep my fallback order.", cfg });

    expect(requestedModels).toEqual([
      "mock/pinned",
      "other/primary",
      "third/pinned",
      "third/fallback",
      "mock/fallback",
    ]);
    expect(result.success).toBe(true);
    expect(result.audioBuffer).toEqual(Buffer.from("voice"));
  });

  it.each([
    { pin: undefined, expected: ["fallback"] },
    { pin: "alias", expected: ["fallback", "fallback"] },
    { pin: "pinned", disableFallback: true, expected: ["pinned"] },
    { pin: "pinned", configKey: "model", override: "fallback", expected: ["fallback", "fallback"] },
    { pin: "pinned", prepareModel: "fallback", expected: ["fallback", "fallback"] },
    { pin: undefined, prepareModel: "prepared", expected: ["prepared"] },
    { pin: undefined, configKey: "model", personaModelKey: "modelId", expected: ["fallback"] },
    { pin: undefined, configKey: "modelId", personaModelKey: "model", expected: ["fallback"] },
    { pin: undefined, configKey: "model", ignoredRequestKey: "modelId", expected: ["fallback"] },
    { pin: undefined, configKey: "modelId", ignoredRequestKey: "model", expected: ["fallback"] },
    { pin: undefined, personaModelKey: "modelId", personaModel: "", expected: ["", "fallback"] },
  ])(
    "preserves sources with pin=$pin, override=$override, prepared=$prepareModel, personaKey=$personaModelKey, personaModel=$personaModel, ignoredRequestKey=$ignoredRequestKey and disableFallback=$disableFallback",
    async ({
      pin,
      override,
      prepareModel,
      configKey = "modelId",
      personaModelKey,
      personaModel = "pinned",
      ignoredRequestKey,
      disableFallback,
      expected,
    }) => {
      const requestedModels: unknown[] = [];
      installSpeechProviders([
        createMockSpeechProvider("mock", {
          models: ["pinned", "fallback", "alias"],
          resolveConfig: ({ rawConfig }) => {
            const providers = requireRecord(rawConfig.providers, "providers");
            const providerConfig = requireRecord(providers.mock, "mock provider");
            return { [configKey]: providerConfig.modelId ?? providerConfig.model };
          },
          prepareSynthesis: () =>
            prepareModel ? { providerOverrides: { modelId: prepareModel } } : undefined,
          synthesize: async ({ providerConfig, providerOverrides }) => {
            const selected = providerOverrides?.[configKey] ?? providerConfig[configKey];
            requestedModels.push(selected === "alias" ? "fallback" : selected);
            throw new Error("Speech model unavailable");
          },
        }),
      ]);
      const cfg = mockConfig(pin ? { modelId: pin } : {});
      if (personaModelKey) {
        cfg.tts!.persona = "narrator";
        cfg.tts!.personas = {
          narrator: { providers: { mock: { [personaModelKey]: personaModel } } },
        };
      }
      cfg.agents = { defaults: { voiceModel: { fallbacks: ["mock/fallback"] } } };

      const result = await synthesizeSpeech({
        text: "Only one attempt.",
        cfg,
        disableFallback,
        overrides: ignoredRequestKey
          ? { providerOverrides: { mock: { [ignoredRequestKey]: "pinned" } } }
          : override
            ? { providerOverrides: { mock: { model: override } } }
            : undefined,
      });

      expect(requestedModels).toEqual(expected);
      expect(result.success).toBe(false);
    },
  );

  it.each([undefined, "pinned"])(
    "does not repeat a failed model configuration with pin=%s",
    async (pin) => {
      const configuredModels: unknown[] = [];
      installSpeechProviders([
        createMockSpeechProvider("mock", {
          models: ["pinned", "fallback"],
          resolveConfig: ({ rawConfig }) => {
            const providers = requireRecord(rawConfig.providers, "providers");
            const providerConfig = requireRecord(providers.mock, "mock provider");
            configuredModels.push(providerConfig.modelId);
            if (!pin || providerConfig.modelId === pin) {
              throw new Error("Speech model config unavailable");
            }
            return providerConfig;
          },
        }),
      ]);
      const cfg = mockConfig(pin ? { modelId: pin } : {});
      cfg.agents = { defaults: { voiceModel: { fallbacks: ["mock/fallback"] } } };

      const result = await synthesizeSpeech({ text: "Use a valid model configuration.", cfg });

      expect(configuredModels).toEqual(pin ? ["pinned", "fallback"] : ["fallback"]);
      expect(result.success).toBe(Boolean(pin));
      expect(result.attempts).toHaveLength(pin ? 2 : 1);
    },
  );

  it("reports an unconfigured promoted fallback only once", async () => {
    installSpeechProviders([
      createMockSpeechProvider("mock", { models: ["fallback"], isConfigured: () => false }),
    ]);
    const cfg = mockConfig({});
    cfg.agents = { defaults: { voiceModel: { fallbacks: ["mock/fallback"] } } };

    const result = await synthesizeSpeech({ text: "No speech account configured.", cfg });

    expect(result.success).toBe(false);
    expect(result.attemptedProviders).toEqual(["mock"]);
    expect(result.attempts).toEqual([
      expect.objectContaining({ outcome: "skipped", reasonCode: "not_configured" }),
    ]);
    expect(synthesizeMock).not.toHaveBeenCalled();
  });

  it("offers [[tts]] directive guidance only when model overrides are enabled", () => {
    const hint = (enabled: boolean) =>
      buildTtsSystemPromptHint(
        createTtsConfig("tts-hint", { auto: "inbound", modelOverrides: { enabled } }),
      )!.split("\n");
    expect(hint(true).filter((l) => l.includes("[[tts:"))).toEqual([
      "If workspace context (especially MEMORY.md) tells you not to use [[tts:...]] or to use a local/non-tagged voice workflow, follow that workspace instruction instead.",
      "Use [[tts:...]] and optional [[tts:text]]...[[/tts:text]] to control voice/expressiveness.",
    ]);
    expect(hint(false)).toEqual(hint(true).filter((l) => !l.includes("[[tts:")));
  });

  it("prepares deep-merged surface config and directive inputs", async () => {
    const cfg = mockConfig({ model: "base-model", voiceSettings: { stability: 0.4 } });
    cfg.tts!.modelOverrides = { allowProvider: false };

    const prepared = await prepareTtsRequest({
      cfg,
      override: {
        modelOverrides: { allowProvider: true },
        providers: {
          mock: { voice: "surface-voice", voiceSettings: { speed: 1.1 } },
        },
      },
      text: "Hello [[tts:text]]Speak this instead[[/tts:text]] caller",
    });

    expect(prepared.cfg).not.toBe(cfg);
    expect(prepared.cfg.tts?.providers?.mock).toEqual({
      model: "base-model",
      voice: "surface-voice",
      voiceSettings: { stability: 0.4, speed: 1.1 },
    });
    expect(prepared.cfg.tts?.modelOverrides?.allowProvider).toBe(true);
    expect(prepared.directives).toEqual({
      cleanedText: "Hello  caller",
      hasDirective: true,
      overrides: { ttsText: "Speak this instead" },
      ttsText: "Speak this instead",
      warnings: [],
    });
    expect(cfg.tts?.providers?.mock).toEqual({
      model: "base-model",
      voiceSettings: { stability: 0.4 },
    });
  });

  it("sanitizes blocked override keys while preparing TTS config", async () => {
    const prepared = await prepareTtsRequest({
      cfg: mockConfig({ model: "base-model" }),
      override: JSON.parse(
        '{"__proto__":{"polluted":"top"},"providers":{"mock":{"voice":"safe","__proto__":{"polluted":"nested"}}}}',
      ) as TtsConfig,
      text: "[[tts:text]]Speak this instead[[/tts:text]]",
    });

    expect((Object.prototype as Record<string, unknown>).polluted).toBeUndefined();
    expect(prepared.cfg.tts).not.toHaveProperty("polluted");
    expect(prepared.cfg.tts?.providers?.mock).toEqual({
      model: "base-model",
      voice: "safe",
    });
    expect(prepared.directives).toMatchObject({ cleanedText: "", ttsText: "Speak this instead" });
  });

  it("skips preference preparation for explicit providers and empty overrides", async () => {
    installSpeechProviders([
      createMockSpeechProvider("mock", {
        aliases: ["mock-alias"],
        resolveTalkOverrides: ({ params }) => ({ voice: params.voiceId }),
      }),
    ]);
    const cfg = { tts: { provider: "mock", prefsPath: prefsPathFor("unused-explicit-overrides") } };
    const preparePreferences = vi.spyOn(ttsSettings, "resolveTtsPrefsPathAsync");
    try {
      await expect(
        resolveExplicitTtsOverridesAsync({ cfg, modelId: " ", voiceId: " " }),
      ).resolves.toEqual({});
      await expect(
        resolveExplicitTtsOverridesAsync({
          cfg,
          provider: "  MOCK-ALIAS  ",
          voiceId: " voice-id ",
        }),
      ).resolves.toEqual({
        provider: "mock",
        providerOverrides: { mock: { voice: "voice-id" } },
      });
      await expect(
        resolveExplicitTtsOverridesAsync({ cfg, provider: " UNKNOWN " }),
      ).resolves.toEqual({
        provider: "unknown",
      });
      await expect(
        resolveExplicitTtsOverridesAsync({ cfg, provider: "unknown", voiceId: "voice-id" }),
      ).rejects.toThrow("speech provider unknown is not registered");
      expect(preparePreferences).not.toHaveBeenCalled();
    } finally {
      preparePreferences.mockRestore();
    }
  });

  it("prepares fallback preferences once and reads their current provider after preparation", async () => {
    const dir = mkdtempSync(path.join(realpathSync(os.tmpdir()), "openclaw-explicit-overrides-"));
    const prefsPath = path.join(dir, "tts.json");
    const cfg = { tts: { provider: "previous", prefsPath } };
    installSpeechProviders([
      createMockSpeechProvider("previous"),
      createMockSpeechProvider("mock", {
        resolveTalkOverrides: ({ params }) => ({ voice: params.voiceId }),
      }),
    ]);
    writeFileSync(prefsPath, JSON.stringify({ tts: { provider: "previous" } }));
    const resolvePrefsPath = ttsSettings.resolveTtsPrefsPathAsync;
    const preparePreferences = vi
      .spyOn(ttsSettings, "resolveTtsPrefsPathAsync")
      .mockImplementation(async (...args) => {
        const preparedPath = await resolvePrefsPath(...args);
        writeFileSync(prefsPath, JSON.stringify({ tts: { provider: "mock" } }));
        return preparedPath;
      });
    try {
      await expect(resolveExplicitTtsOverridesAsync({ cfg, voiceId: "voice-id" })).resolves.toEqual(
        {
          provider: "mock",
          providerOverrides: { mock: { voice: "voice-id" } },
        },
      );
      expect(preparePreferences).toHaveBeenCalledOnce();
    } finally {
      preparePreferences.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pre-transcodes synthesized mp3 to opus-in-CAF when the host can satisfy preferAudioFileFormat", async () => {
    transcodeAudioBufferMock.mockResolvedValueOnce({
      ok: true,
      buffer: Buffer.from("transcoded-caf"),
    });
    await expectVoiceMemo("caf");
    expect(transcodeAudioBufferMock).toHaveBeenCalledOnce();
    expect(transcodeAudioBufferMock).toHaveBeenCalledWith(
      expect.objectContaining({ sourceExtension: "mp3", targetExtension: "caf" }),
    );
  });

  it("falls back to the original mp3 buffer when the host transcoder fails", async () => {
    transcodeAudioBufferMock.mockResolvedValueOnce({
      ok: false,
      reason: "transcoder-failed",
      detail: "exit-1",
    });
    await expectVoiceMemo("mp3");
  });

  it("uses the active runtime snapshot when source config still contains TTS SecretRefs", async () => {
    const sourceConfig = mockConfig({
      apiKey: { source: "exec", provider: "mockexec", id: "minimax/tts/apiKey" },
    });
    const runtimeConfig = mockConfig({ apiKey: "test-key" });
    installSpeechProviders([
      createMockSpeechProvider("mock", {
        isConfigured: ({ providerConfig }) => providerConfig.apiKey === "test-key",
        resolveConfig: ({ rawConfig }) => {
          const providers = rawConfig.providers as Record<string, { apiKey?: unknown }> | undefined;
          return providers?.mock ?? {};
        },
      }),
    ]);
    setRuntimeConfigSnapshot(runtimeConfig, sourceConfig);

    const result = await synthesizeSpeech({
      text: "Runtime snapshot TTS SecretRef",
      cfg: sourceConfig,
      disableFallback: true,
    });

    expect(result.success).toBe(true);
    expect(synthesizeMock).toHaveBeenCalled();
    const request = requireFirstSynthesisRequest("runtime snapshot synthesis request");
    expect(request.cfg).toBe(runtimeConfig);
    const providerConfig = requireRecord(request.providerConfig, "provider config");
    expect(providerConfig.apiKey).toBe("test-key");
  });

  it("resolves voice listing aliases with the configured timeout", async () => {
    const listVoicesMock = vi.fn(async (_request: SpeechListVoicesRequest) => []);
    installSpeechProviders([
      createMockSpeechProvider("mock", {
        aliases: ["mock-alias"],
        defaultTimeoutMs: 60_000,
        listVoices: listVoicesMock,
      }),
    ]);

    await listSpeechVoices({
      provider: "  MOCK-ALIAS  ",
      cfg: { tts: { enabled: true, provider: "mock", timeoutMs: 45_000 } },
    });

    expect(listVoicesMock).toHaveBeenCalledWith(expect.objectContaining({ timeoutMs: 45_000 }));
  });
});
