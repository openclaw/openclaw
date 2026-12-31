import { afterEach, expect, it, vi } from "vitest";
import { buildOpenAISpeechProvider } from "../extensions/openai/api.js";
import type { OpenClawConfig } from "../src/config/types.js";
import { callGatewayHandler } from "../src/gateway/server-methods/skills.test-helpers.js";
import { talkHandlers } from "../src/gateway/talk/handlers/index.js";
import {
  createTtsConfig,
  installSpeechProviders,
  resetTtsRuntime,
} from "../src/tts/tts-runtime.test-support.js";

afterEach(() => {
  resetTtsRuntime();
  vi.unstubAllGlobals();
});

it.each([
  [false, {}, "gpt-4o-mini-tts", "cedar"],
  [false, { modelId: "tts-1-hd", voiceId: "marin" }, "gpt-4o-mini-tts", "marin"],
  [false, { voiceId: "alloy" }, "tts-1", "alloy"],
  [false, { modelId: "gpt-4o-mini-tts-2025-12-15" }, "gpt-4o-mini-tts-2025-12-15", "cedar"],
  [true, {}, "tts-1-hd", "alloy"],
  [true, { voiceId: "cedar" }, "gpt-4o-mini-tts", "cedar"],
] as const)(
  "speaks with persona=%s and overrides=%j using %s/%s",
  async (active, overrides, model, voice) => {
    installSpeechProviders([buildOpenAISpeechProvider()]);
    const cfg: OpenClawConfig = {
      ...createTtsConfig("talk-openai-persona", {
        provider: "openai",
        persona: active ? "reader" : undefined,
        personas: {
          reader: { providers: { openai: { model: "tts-1-hd", speakerVoice: "alloy" } } },
        },
      }),
      talk: {
        provider: "openai",
        providers: {
          openai: {
            modelId: "tts-1",
            voiceId: "cedar",
            apiKey: "test-key",
            baseUrl: "https://api.openai.com/v1",
          },
        },
      },
    };
    const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
      expect(await new Response(init?.body).json()).toMatchObject({ model, voice });
      return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } });
    });
    vi.stubGlobal("fetch", fetch);
    const reply = await callGatewayHandler(
      talkHandlers,
      "talk.speak",
      { text: "Voice check.", ...overrides },
      { context: { getRuntimeConfig: () => cfg } },
    );
    expect(reply, JSON.stringify(reply.error)).toMatchObject({
      ok: true,
      response: { provider: "openai", audioBase64: "AQID" },
    });
    expect(fetch).toHaveBeenCalled();
  },
);
