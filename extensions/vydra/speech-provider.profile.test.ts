import { jsonResponse } from "openclaw/plugin-sdk/test-env";
import { installPinnedHostnameTestHooks } from "openclaw/plugin-sdk/test-media-understanding";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { binaryResponse, stubFetch } from "./provider-test-helpers.js";
import { buildVydraSpeechProvider } from "./speech-provider.js";

vi.mock("./model-profiles/speech.generated.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-profiles/speech.generated.js")>();
  return {
    ...actual,
    VYDRA_SPEECH_DEFAULTS: { ...actual.VYDRA_SPEECH_DEFAULTS, voice: "profile-voice" },
  };
});

describe("vydra speech profile default", () => {
  installPinnedHostnameTestHooks();
  const provider = buildVydraSpeechProvider();

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    [undefined, "profile-voice"],
    [" configured-voice ", "configured-voice"],
  ] as const)(
    "uses the profile default below configured voice %s without changing discovery",
    async (voiceId, expectedVoice) => {
      vi.stubEnv("VYDRA_BASE_URL", undefined);
      vi.stubEnv("VYDRA_TTS_MODEL", undefined);
      vi.stubEnv("VYDRA_TTS_VOICE_ID", undefined);
      const providerConfig = provider.resolveConfig!({
        cfg: {},
        rawConfig: { providers: { vydra: { apiKey: "vydra-test-key", voiceId } } },
        timeoutMs: 30_000,
      });
      const fetchMock = stubFetch(
        jsonResponse({ audioUrl: "https://www.vydra.ai/generated/test.mp3" }),
        binaryResponse("mp3-data", "audio/mpeg"),
      );

      expect(providerConfig.voiceId).toBe(expectedVoice);
      await provider.synthesize({
        text: "OpenClaw test",
        cfg: {},
        providerConfig,
        target: "audio-file",
        timeoutMs: 30_000,
      });

      expect(fetchMock).toHaveBeenCalledTimes(2);
      const body: unknown = fetchMock.mock.calls[0]?.[1]?.body;
      assert(typeof body === "string");
      expect(JSON.parse(body)).toEqual({
        text: "OpenClaw test",
        voice_id: expectedVoice,
      });
      expect(provider.voices).toEqual(["21m00Tcm4TlvDq8ikWAM"]);
      expect(await provider.listVoices?.({})).toEqual([
        { id: "21m00Tcm4TlvDq8ikWAM", name: "Rachel" },
      ]);
    },
  );
});
