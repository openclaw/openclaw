import type { OpenClawPluginApi } from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadBundledProviderPlugin } from "../../test/helpers/media-generation/bundled-provider-builders.js";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../config/runtime-snapshot.js";
import { CODE_HEAVY_SPOKEN_FALLBACK } from "../tts/speech-text.js";
import { invokeTalkSpeakDirect, withSpeechProviders } from "./talk/test-helpers.js";

type SpeechProvider = Parameters<typeof withSpeechProviders>[0][number]["provider"];
const synthesize = vi.fn<SpeechProvider["synthesize"]>();

const text = "Hello from talk mode.";
const voiceId = "VoiceAlias1234567890";
const audioResult = (
  audioBuffer = Buffer.from([7, 8, 9]),
  outputFormat = "mp3",
  fileExtension = ".mp3",
) => ({
  audioBuffer,
  outputFormat,
  fileExtension,
  voiceCompatible: false,
});
function speechProvider(id: string, hooks: Partial<SpeechProvider> = {}) {
  return {
    pluginId: `${id}-test`,
    source: "test" as const,
    provider: { id, label: id, isConfigured: () => true, synthesize, ...hooks },
  };
}
function setTalkConfig(talk: Record<string, unknown>, maxTextLength?: number) {
  const config = {
    commands: { ownerDisplaySecret: "openclaw-test-owner-display-secret" },
    talk,
    tts: { maxTextLength },
  };
  setRuntimeConfigSnapshot(config, config);
}
async function withAcmeSpeechProvider(run: () => Promise<void>, maxTextLength?: number) {
  setTalkConfig(
    { provider: "acme", providers: { acme: { voiceId: "plugin-voice" } } },
    maxTextLength,
  );
  await withSpeechProviders([speechProvider("acme")], run);
}

describe("gateway talk runtime", () => {
  beforeAll(async () => {
    await import("./talk/handlers/index.js");
  });
  beforeEach(() => {
    synthesize.mockReset();
    synthesize.mockResolvedValue(audioResult());
  });
  afterEach(clearRuntimeConfigSnapshot);

  const code = "```ts\nexport function answer() {\n  return 42;\n}\n```";
  const sentence = "The library opens at nine and closes at six. ";
  const paragraph = sentence
    .repeat(Math.ceil(33_000 / sentence.length))
    .slice(0, 33_000)
    .trimEnd();
  it.each([
    { name: "uncut spoken fallback", input: code, expected: CODE_HEAVY_SPOKEN_FALLBACK },
    { name: "capped spoken fallback", input: code, maxTextLength: 7, expected: "I've..." },
    { name: "one-character cap", input: "Hello", maxTextLength: 1, expected: "H" },
    { name: "two-character cap", input: "Hello", maxTextLength: 2, expected: "He" },
    { name: "three-character cap", input: "Hello", maxTextLength: 3, expected: "Hel" },
    { name: "initial surrogate pair", input: "𐐀abc", maxTextLength: 4, expected: "𐐀ab" },
    {
      name: "speech instead of a punctuation-only marker prefix",
      input: "(Hello)",
      maxTextLength: 4,
      expected: "(Hel",
    },
    {
      name: "marker after meaningful speech",
      input: "(Hello)",
      maxTextLength: 5,
      expected: "(H...",
    },
    { name: "exact-fit punctuation", input: "(Hi)", maxTextLength: 4, expected: "(Hi)" },
    {
      name: "complete non-BMP letter after punctuation",
      input: "(𐐀abc)",
      maxTextLength: 3,
      expected: "(𐐀",
    },
    { name: "reply at the cap", input: "Hello", maxTextLength: 5, expected: "Hello" },
    { name: "formatted reply at the cap", input: "**Hello**", maxTextLength: 5, expected: "Hello" },
    {
      name: "table whose source fits but spoken rows exceed the cap",
      input: "ID|Temperature\n---|---\nA|1\nB|2\nC|3",
      maxTextLength: 34,
      expected: "A\nTemperature: 1\n\nB\nTemperature...",
    },
    {
      name: "entity decoded exactly once",
      input: "Say &amp;amp;",
      maxTextLength: 9,
      expected: "Say &amp;",
    },
    { name: "surrogate at the cut", input: "A😀BCD", maxTextLength: 5, expected: "A..." },
    { name: "default cap", input: "a".repeat(4097), expected: `${"a".repeat(4093)}...` },
    {
      name: "long paragraph truncated at the default cap",
      input: paragraph,
      expected: `${paragraph.slice(0, 4093)}...`,
    },
    {
      name: "long paragraph unchanged below a configured cap",
      input: paragraph,
      maxTextLength: 40_000,
      expected: paragraph,
    },
  ])("sends the $name to the Talk provider", ({ input, maxTextLength, expected }) =>
    withAcmeSpeechProvider(async () => {
      const res = await invokeTalkSpeakDirect({ text: input });
      expect(res?.ok, JSON.stringify(res?.error)).toBe(true);
      expect(synthesize.mock.calls.map(([request]) => request.text)).toEqual([expected]);
    }, maxTextLength),
  );

  it("rejects a truncated opening quote without starting synthesis", async () => {
    await withAcmeSpeechProvider(async () => {
      const res = await invokeTalkSpeakDirect({ text: '"Hello"' });
      expect(res).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "No speakable prefix fits within tts.maxTextLength",
          details: { reason: "synthesis_failed", fallbackEligible: false },
        },
      });
      expect(synthesize).not.toHaveBeenCalled();
    }, 1);
  });

  it("rejects speech without starting synthesis when the first character exceeds the cap", async () => {
    await withAcmeSpeechProvider(async () => {
      const res = await invokeTalkSpeakDirect({ text: "𐐀abc" });
      expect(res).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "No complete character fits within tts.maxTextLength",
          details: { reason: "synthesis_failed", fallbackEligible: false },
        },
      });
      expect(res?.payload).toBeUndefined();
      expect(synthesize).not.toHaveBeenCalled();
    }, 1);
  });

  it("rejects Markdown with no speakable text before synthesis", async () => {
    await withAcmeSpeechProvider(async () => {
      const res = await invokeTalkSpeakDirect({ text: "---" });
      expect(res).toMatchObject({
        ok: false,
        error: {
          code: "UNAVAILABLE",
          message: "No speakable text after Markdown normalization",
          details: { reason: "synthesis_failed", fallbackEligible: false },
        },
      });
      expect(synthesize).not.toHaveBeenCalled();
    }, 5);
  });

  it.each(["exact", "longer"])(
    'checks the final provider text (rewrite: "%s")',
    async (rewrite) => {
      setTalkConfig({ provider: "acme", providers: { acme: {} } }, 5);
      const prepareSynthesis = vi.fn(() => ({ text: rewrite }));
      await withSpeechProviders([speechProvider("acme", { prepareSynthesis })], async () => {
        const res = await invokeTalkSpeakDirect({ text: "Hi" });
        expect(prepareSynthesis).toHaveBeenCalledWith(expect.objectContaining({ text: "Hi" }));
        if (rewrite.length === 5) {
          expect(res?.ok, JSON.stringify(res?.error)).toBe(true);
          expect(synthesize.mock.calls.map(([request]) => request.text)).toEqual([rewrite]);
        } else {
          expect(res).toMatchObject({
            ok: false,
            error: {
              code: "UNAVAILABLE",
              details: { reason: "synthesis_failed", fallbackEligible: false },
            },
          });
          expect(res?.error?.message).toContain(
            "Prepared speech text exceeds tts.maxTextLength (5)",
          );
          expect(synthesize).not.toHaveBeenCalled();
        }
      });
    },
  );

  it.each([false, true])(
    "keeps Google's audio-profile directions outside the Talk cap (persona: %s)",
    async (withPersona) => {
      const plugin = await loadBundledProviderPlugin("google");
      const registerSpeechProvider = vi.fn<OpenClawPluginApi["registerSpeechProvider"]>();
      plugin.register(createTestPluginApi({ registerSpeechProvider }));
      const provider = registerSpeechProvider.mock.calls[0]?.[0];
      if (!provider || typeof provider === "function") {
        throw new Error("Expected the bundled Google speech provider");
      }
      const config = {
        commands: { ownerDisplaySecret: "openclaw-test-owner-display-secret" },
        talk: { provider: "google", providers: { google: { apiKey: "local-fixture-only" } } },
        tts: {
          maxTextLength: 128,
          ...(withPersona && {
            persona: "narrator",
            personas: {
              narrator: {
                label: "Narrator",
                providers: { google: { personaPrompt: "Speak softly." } },
              },
            },
          }),
          providers: { google: { promptTemplate: "audio-profile-v1" } },
        },
      };
      setRuntimeConfigSnapshot(config, config);
      const url =
        "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.1-flash-tts-preview:generateContent";
      using transport = vi
        .spyOn(await import("../infra/net/fetch-guard.js"), "fetchWithSsrFGuard")
        .mockResolvedValue({
          finalUrl: url,
          response: Response.json({
            candidates: [{ content: { parts: [{ inlineData: { data: "AQA=" } }] } }],
          }),
          release: async () => {},
        });
      await withSpeechProviders([{ pluginId: "google", source: "test", provider }], async () => {
        const result = await invokeTalkSpeakDirect({ text: "Hi" });
        expect(result?.ok, JSON.stringify(result?.error)).toBe(true);
        expect(result?.payload).toMatchObject({ provider: "google", outputFormat: "wav" });
      });
      expect(transport).toHaveBeenCalledOnce();
      const request = transport.mock.calls[0]?.[0];
      expect(request).toMatchObject({ url, init: { method: "POST" } });
      const prompt = [
        "Synthesize speech from the TRANSCRIPT section only. Use the other sections only",
        "as performance direction. Do not read section titles, notes, labels, or",
        "configuration aloud.",
        "",
        ...(withPersona
          ? [
              "# AUDIO PROFILE: Narrator",
              "",
              "### DIRECTOR'S NOTES",
              "Provider notes:",
              "Speak softly.",
              "",
            ]
          : []),
        "### TRANSCRIPT",
        "Hi",
      ].join("\n");
      const body = request?.init?.body;
      if (typeof body !== "string") {
        throw new Error("Expected a JSON string in the Google speech request body");
      }
      const payload: unknown = JSON.parse(body);
      expect(payload).toMatchObject({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
      });
    },
  );

  it("resolves the prototype-named talk voice alias and forwards provider overrides", async () => {
    setTalkConfig({
      provider: "elevenlabs",
      providers: {
        elevenlabs: {
          voiceId: "stub-default-voice",
          voiceAliases: { ["__proto__"]: voiceId },
        },
      },
    });
    await withSpeechProviders(
      [
        speechProvider("elevenlabs", {
          resolveTalkOverrides: ({ params }) => ({
            ...(typeof params.voiceId === "string" && params.voiceId.trim().length > 0
              ? { voiceId: params.voiceId.trim() }
              : {}),
            ...(typeof params.outputFormat === "string" && params.outputFormat.trim().length > 0
              ? { outputFormat: params.outputFormat.trim() }
              : {}),
            ...(typeof params.latencyTier === "number" ? { latencyTier: params.latencyTier } : {}),
          }),
        }),
      ],
      async () => {
        const audio = Buffer.from([4, 5, 6]);
        const providerOverrides = { voiceId, outputFormat: "pcm_44100", latencyTier: 3 };
        synthesize.mockResolvedValue(audioResult(audio, "pcm_44100", ".pcm"));
        const res = await invokeTalkSpeakDirect({
          text,
          ...providerOverrides,
          voiceId: "__PROTO__",
        });
        expect(res?.ok, JSON.stringify(res?.error)).toBe(true);
        expect(res?.payload).toMatchObject({
          provider: "elevenlabs",
          outputFormat: "pcm_44100",
          audioBase64: audio.toString("base64"),
        });
        expect(synthesize).toHaveBeenCalledWith(
          expect.objectContaining({ text, providerOverrides }),
        );
      },
    );
  });

  it("passes the resolved Talk output format to the provider when the caller omits it", async () => {
    setTalkConfig({ provider: "acme", providers: { acme: {} } });
    await withSpeechProviders(
      [
        speechProvider("acme", {
          resolveTalkConfig: () => ({ outputFormat: "ulaw_8000" }),
          resolveTalkOverrides: ({ params }) => ({ outputFormat: params.outputFormat }),
        }),
      ],
      async () => {
        const res = await invokeTalkSpeakDirect({ text });
        expect(res?.ok).toBe(true);
        expect(synthesize).toHaveBeenCalledWith(
          expect.objectContaining({ providerOverrides: { outputFormat: "ulaw_8000" } }),
        );
      },
    );
  });

  it("returns fallback-eligible details when talk provider is not configured", async () => {
    setTalkConfig({});
    const res = await invokeTalkSpeakDirect({ text });
    expect(res?.ok).toBe(false);
    expect(res?.error?.message).toContain("talk provider not configured");
    expect(res?.error?.details).toEqual({ reason: "talk_unconfigured", fallbackEligible: true });
  });

  it.each(["synthesis_failed", "invalid_audio_result"])(
    "rejects synthesis with %s",
    async (reason) => {
      setTalkConfig({ provider: "acme", providers: { acme: {} } });
      const fallback = vi.fn<SpeechProvider["synthesize"]>().mockResolvedValue(audioResult());
      await withSpeechProviders(
        [speechProvider("acme"), speechProvider("fallback", { synthesize: fallback })],
        async () => {
          if (reason === "synthesis_failed") {
            synthesize.mockRejectedValue(new Error("provider failed"));
          } else {
            synthesize.mockResolvedValue(audioResult(Buffer.alloc(0)));
          }
          const res = await invokeTalkSpeakDirect({ text });
          expect(res?.ok).toBe(false);
          expect(res?.error?.details).toEqual({ reason, fallbackEligible: false });
          expect(fallback).not.toHaveBeenCalled();
        },
      );
    },
  );
});
