import "openclaw/plugin-sdk/compiled-subprocess-testing";
import type { SpeechSynthesisRequest } from "openclaw/plugin-sdk/speech-core";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenAISpeechProvider } from "./speech-provider.js";

const OPENAI_TTS_SNAPSHOT = "gpt-4o-mini-tts-2025-12-15";

const profileFixture = vi.hoisted(() =>
  vi.fn<() => { voice?: string; outputFormat?: "wav" | "opus" } | undefined>(),
);

vi.mock("./model-profiles/speech.generated.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./model-profiles/speech.generated.js")>();
  return {
    ...actual,
    get OPENAI_SPEECH_DEFAULTS() {
      return { ...actual.OPENAI_SPEECH_DEFAULTS, ...profileFixture() };
    },
  };
});

// mock-isolation: keep speech request assertions off real network and SSRF state.
vi.mock("openclaw/plugin-sdk/ssrf-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/ssrf-runtime")>()),
  fetchWithSsrFGuard: async (params: { url: string; init?: RequestInit }) => ({
    response: await globalThis.fetch(params.url, params.init),
    release: vi.fn(async () => {}),
  }),
}));

function parseRequestBody(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== "string") {
    throw new Error("expected string request body");
  }
  const body: unknown = JSON.parse(init.body);
  if (!isRecord(body)) {
    throw new Error("expected OpenAI speech request body");
  }
  return body;
}

function mockSpeechFetch(expectedBody: Record<string, unknown> = {}) {
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
    expect(parseRequestBody(init)).toMatchObject(expectedBody);
    return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function parseDirective(
  key: string,
  value: string,
  providerConfig: Record<string, unknown> = { baseUrl: "https://api.openai.com/v1/" },
  allowVoiceSettings?: boolean,
) {
  return buildOpenAISpeechProvider().parseDirectiveToken?.({
    key,
    value,
    policy: {
      allowVoice: true,
      allowModelId: true,
      ...(allowVoiceSettings === undefined ? {} : { allowVoiceSettings }),
    },
    providerConfig,
  } as never);
}

function speechRequest(overrides: Partial<SpeechSynthesisRequest> = {}): SpeechSynthesisRequest {
  return {
    text: "hello",
    cfg: {},
    providerConfig: { apiKey: "sk-test", model: "gpt-4o-mini-tts", voice: "alloy" },
    target: "audio-file",
    timeoutMs: 1_000,
    ...overrides,
  };
}

describe("buildOpenAISpeechProvider", () => {
  let provider: ReturnType<typeof buildOpenAISpeechProvider>;
  beforeEach(() => {
    profileFixture.mockReset();
    provider = buildOpenAISpeechProvider();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("reads hosted Realtime modelId without overriding model or custom routes", () => {
    vi.stubEnv("OPENAI_TTS_BASE_URL", "");
    const modelId = "gpt-realtime-2.1-mini";
    const resolve = (openai: Record<string, unknown>) =>
      provider.resolveConfig?.({
        cfg: {},
        timeoutMs: 30_000,
        rawConfig: { providers: { openai } },
      })?.model;
    expect(resolve({ modelId })).toBe(modelId);
    expect(resolve({ modelId, model: "tts-1" })).toBe("tts-1");
    expect(resolve({ modelId, baseUrl: "https://example.invalid/v1" })).toBe("gpt-4o-mini-tts");
  });

  it("offers Realtime Mini without changing the default or redirecting compatible endpoints", async () => {
    const model = "gpt-realtime-2.1-mini";
    expect(provider.defaultModel).toBe("gpt-4o-mini-tts");
    expect(provider.models).toContain(model);
    expect(parseDirective("model", model)).toMatchObject({ overrides: { model } });
    const baseUrl = "https://speech.example.test/v1";
    const fetchMock = mockSpeechFetch({ model });
    await provider.synthesize(
      speechRequest({ providerConfig: { model, baseUrl, apiKey: "test-key" } }),
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`${baseUrl}/audio/speech`);
  });

  it.each([
    ["wav", "audio-file", {}, "wav"],
    ["wav", "voice-note", {}, "opus"],
    ["opus", "audio-file", { baseUrl: "https://api.groq.com/openai/v1" }, "wav"],
    ["wav", "voice-note", { responseFormat: "mp3" }, "mp3"],
    ["wav", "audio-file", { extraBody: { response_format: "mp3" } }, "mp3"],
  ] as const)(
    "selects the wire and file format for profile %s, %s with %j",
    async (outputFormat, target, config, expected) => {
      vi.stubEnv("OPENAI_TTS_BASE_URL", "");
      profileFixture.mockReturnValue({ outputFormat });
      const fetchMock = mockSpeechFetch({ response_format: expected });
      const request = speechRequest({ target, providerConfig: { apiKey: "test-key", ...config } });
      const metadata = { outputFormat: expected, fileExtension: `.${expected}` };
      expect(await provider.synthesize(request)).toMatchObject(metadata);
      const stream = await provider.streamSynthesize!(request);
      try {
        expect(stream).toMatchObject(metadata);
        expect(new Uint8Array(await new Response(stream.audioStream).arrayBuffer())).toEqual(
          new Uint8Array([1, 2, 3]),
        );
      } finally {
        await stream.release?.();
      }
      expect(fetchMock).toHaveBeenCalledTimes(2);
    },
  );

  it("defaults to coral for playback, streamed voice notes and telephony", async () => {
    vi.stubEnv("OPENAI_TTS_BASE_URL", "");
    const fetchMock = mockSpeechFetch();
    const request = speechRequest({ providerConfig: { apiKey: "test-key" } });
    const playback = await provider.synthesize(request);
    expect(playback.outputFormat).toBe("mp3");
    const stream = await provider.streamSynthesize!({ ...request, target: "voice-note" });
    try {
      expect(stream).toMatchObject({ outputFormat: "opus", voiceCompatible: true });
      expect(new Uint8Array(await new Response(stream.audioStream).arrayBuffer())).toEqual(
        new Uint8Array([1, 2, 3]),
      );
    } finally {
      await stream.release?.();
    }
    const call = await provider.synthesizeTelephony!(request);
    expect(call).toMatchObject({ outputFormat: "pcm", sampleRate: 24_000 });
    const expected = { model: "gpt-4o-mini-tts", input: "hello", voice: "coral" };
    expect(fetchMock.mock.calls.map(([, init]) => init?.body)).toEqual(
      ["mp3", "opus", "pcm"].map((format) =>
        JSON.stringify({ ...expected, response_format: format }),
      ),
    );
  });

  it.each([
    { model: "tts-1", hints: {} },
    { model: "tts-1-hd", hints: {} },
    { model: OPENAI_TTS_SNAPSHOT, hints: { instructions: "Speak warmly" } },
  ])("uses coral for a blank voice on $model", async ({ model, hints }) => {
    vi.stubEnv("OPENAI_TTS_BASE_URL", "");
    const fetchMock = mockSpeechFetch();
    const providerConfig = {
      apiKey: "test-key",
      model,
      voice: " ",
      instructions: " Speak warmly ",
      speed: 4.5,
    };
    await provider.synthesize(speechRequest({ providerConfig }));
    expect(parseRequestBody(fetchMock.mock.calls[0]?.[1])).toStrictEqual({
      model,
      input: "hello",
      voice: "coral",
      response_format: "mp3",
      ...hints,
    });
  });

  it("uses the generated voice on custom endpoints until an explicit override wins", async () => {
    profileFixture.mockReturnValueOnce({ voice: "nova" });
    const openai = {
      apiKey: "test-key",
      baseUrl: "https://speech.example/v1/",
      model: "custom-tts",
      instructions: " Speak slowly ",
      speed: 4.5,
    };
    const providerConfig = provider.resolveConfig!({
      cfg: {},
      rawConfig: { providers: { openai } },
      timeoutMs: 1_000,
    });
    expect(providerConfig.voice).toBe("nova");
    const fetchMock = mockSpeechFetch();
    await provider.synthesize(speechRequest({ providerConfig }));
    await provider.synthesize(
      speechRequest({ providerConfig, providerOverrides: { voice: " House " } }),
    );
    expect(fetchMock.mock.calls.map(([url, init]) => [url, parseRequestBody(init)])).toEqual(
      ["nova", "House"].map((voice) => [
        "https://speech.example/v1/audio/speech",
        {
          model: "custom-tts",
          input: "hello",
          voice,
          response_format: "mp3",
          speed: 4.5,
          instructions: "Speak slowly",
        },
      ]),
    );
  });

  it.each(["cancel", "release"] as const)(
    "delivers the default encoded audio before EOF and closes the response after %s",
    async (stop) => {
      vi.stubEnv("OPENAI_TTS_BASE_URL", "");
      const cancel = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn(async (_url: string, init?: RequestInit) => {
          expect(parseRequestBody(init).response_format).toBe("mp3");
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([1, 2]));
              },
              cancel,
            }),
            { headers: { "content-type": "audio/mpeg" } },
          );
        }),
      );
      const result = await provider.streamSynthesize!(speechRequest());
      expect(result.outputFormat).toBe("mp3");
      expect(result).not.toHaveProperty("sampleRate");
      const reader = result.audioStream.getReader();
      try {
        expect(await reader.read()).toEqual({ done: false, value: new Uint8Array([1, 2]) });
      } finally {
        if (stop === "cancel") {
          await reader.cancel();
        } else {
          await result.release?.();
        }
      }
      expect(cancel).toHaveBeenCalledOnce();
    },
  );

  it("rejects a non-audio response before returning a stream", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response('{"error":"nope"}', { headers: { "content-type": "application/json" } }),
      ),
    );
    await expect(provider.streamSynthesize!(speechRequest())).rejects.toThrow(
      "OpenAI TTS API error: malformed audio response",
    );
  });

  it("accepts a complete WAV response from a buffered compatibility endpoint", async () => {
    const fetchMock = mockSpeechFetch({ response_format: "wav" });
    const result = await provider.streamSynthesize!(
      speechRequest({
        providerConfig: {
          apiKey: "local",
          baseUrl: "https://speech.example/v1",
          voice: "House",
          responseFormat: "mp3",
          extraBody: { response_format: "wav" },
        },
      }),
    );
    try {
      expect(result.outputFormat).toBe("wav");
      expect(new Uint8Array(await new Response(result.audioStream).arrayBuffer())).toEqual(
        new Uint8Array([1, 2, 3]),
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await result.release?.();
    }
  });

  it("advertises official speech snapshots without changing the default model", () => {
    expect(provider.defaultModel).toBe("gpt-4o-mini-tts");
    expect(provider.models).toContain(OPENAI_TTS_SNAPSHOT);
  });

  it("drops malformed speech speed values", () => {
    const resolved = provider.resolveConfig?.({
      cfg: {} as never,
      timeoutMs: 30_000,
      rawConfig: { providers: { openai: { speed: 4.5 } } },
    });

    expect(resolved?.speed).toBeUndefined();
  });

  it("passes custom endpoint speech speeds through", () => {
    const resolved = provider.resolveConfig?.({
      cfg: {} as never,
      timeoutMs: 30_000,
      rawConfig: {
        providers: {
          openai: {
            baseUrl: "https://tts.example.com/v1",
            speed: 4.5,
          },
        },
      },
    });

    expect(resolved?.speed).toBe(4.5);
  });

  it("uses talk base url overrides when validating speech speed", () => {
    const resolvedConfig = provider.resolveTalkConfig?.({
      cfg: {} as never,
      timeoutMs: 30_000,
      baseTtsConfig: { providers: { openai: { apiKey: "sk-base" } } },
      talkProviderConfig: {
        baseUrl: "https://tts.example.com/v1",
        speed: 4.5,
      },
    });

    expect(resolvedConfig).toMatchObject({ baseUrl: "https://tts.example.com/v1", speed: 4.5 });
  });

  it("parses OpenAI directive tokens against the resolved base url", () => {
    expect(parseDirective("voice", "alloy")).toEqual({
      handled: true,
      overrides: { voice: "alloy" },
    });

    expect(parseDirective("openai_model", OPENAI_TTS_SNAPSHOT)).toEqual({
      handled: true,
      overrides: { model: OPENAI_TTS_SNAPSHOT },
    });

    expect(parseDirective("model", "kokoro-custom-model")).toEqual({ handled: false });
  });

  it("sends dated speech snapshots through a real loopback HTTP request", async () => {
    let receivedRequest:
      | {
          method: string | undefined;
          url: string | undefined;
          body: unknown;
        }
      | undefined;
    await withServer(
      (request, response) => {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          receivedRequest = {
            method: request.method,
            url: request.url,
            body: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
          };
          response.writeHead(200, { "content-type": "audio/mpeg" });
          response.end(Buffer.from("snapshot-audio"));
        });
      },
      async (baseUrl) => {
        const result = await provider.synthesize(
          speechRequest({
            text: "snapshot request",
            providerConfig: {
              apiKey: "sk-test",
              baseUrl: `${baseUrl}/v1`,
              model: OPENAI_TTS_SNAPSHOT,
              voice: "alloy",
              instructions: " Speak warmly ",
            },
          }),
        );

        expect(receivedRequest).toEqual({
          method: "POST",
          url: "/v1/audio/speech",
          body: {
            model: OPENAI_TTS_SNAPSHOT,
            input: "snapshot request",
            voice: "alloy",
            response_format: "mp3",
            instructions: "Speak warmly",
          },
        });
        expect(result.audioBuffer).toEqual(Buffer.from("snapshot-audio"));
      },
    );
  });

  it("parses preferred-OpenAI speed directive within the supported range", () => {
    expect(parseDirective("speed", "1.5", undefined, true)).toEqual({
      handled: true,
      overrides: { speed: 1.5 },
    });
  });

  it("parses explicit openai_speed alias", () => {
    expect(parseDirective("openai_speed", "0.75", undefined, true)).toEqual({
      handled: true,
      overrides: { speed: 0.75 },
    });
  });

  it("ignores OpenAI speed directives when allowVoiceSettings is disabled", () => {
    expect(parseDirective("speed", "1.5", undefined, false)).toEqual({ handled: true });
  });

  it("warns on partial OpenAI speed values", () => {
    expect(parseDirective("speed", "1.5abc", undefined, true)).toEqual({
      handled: true,
      warnings: ['invalid OpenAI speed "1.5abc" (0.25-4.0)'],
    });
  });

  it("warns on OpenAI speed values outside the supported 0.25..4 range", () => {
    expect(parseDirective("speed", "5", undefined, true)).toEqual({
      handled: true,
      warnings: ['invalid OpenAI speed "5" (0.25-4.0)'],
    });
  });

  it("passes custom endpoint OpenAI-compatible speed directives through", () => {
    expect(parseDirective("speed", "4.5", { baseUrl: "https://tts.example.com/v1" }, true)).toEqual(
      {
        handled: true,
        overrides: { speed: 4.5 },
      },
    );
  });

  it("uses OPENAI_TTS_BASE_URL when parsing OpenAI-compatible speed directives", () => {
    vi.stubEnv("OPENAI_TTS_BASE_URL", "https://tts.example.com/v1");
    expect(parseDirective("speed", "4.5", {}, true)).toEqual({
      handled: true,
      overrides: { speed: 4.5 },
    });
  });

  it("treats a blank environment API key as missing across speech entry points", async () => {
    vi.stubEnv("OPENAI_API_KEY", "   ");
    const fetchMock = mockSpeechFetch();
    const providerConfig = {
      model: "gpt-4o-mini-tts",
      voice: "alloy",
    };

    expect(await provider.isConfiguredAsync?.({ providerConfig, timeoutMs: 30_000 })).toBe(false);
    await expect(provider.synthesize(speechRequest({ providerConfig }))).rejects.toThrow(
      "OpenAI API key missing",
    );
    await expect(provider.synthesizeTelephony?.(speechRequest({ providerConfig }))).rejects.toThrow(
      "OpenAI API key missing",
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("trims a valid environment API key for normal and telephony synthesis", async () => {
    vi.stubEnv("OPENAI_API_KEY", "  sk-env  ");
    const authorizationHeaders: Array<string | null> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init?: RequestInit) => {
        authorizationHeaders.push(new Headers(init?.headers).get("authorization"));
        return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      }),
    );
    const providerConfig = {
      model: "gpt-4o-mini-tts",
      voice: "alloy",
    };

    expect(await provider.isConfiguredAsync?.({ providerConfig, timeoutMs: 30_000 })).toBe(true);
    await provider.synthesize(speechRequest({ providerConfig }));
    await provider.synthesizeTelephony?.(speechRequest({ providerConfig }));

    expect(authorizationHeaders).toEqual(["Bearer sk-env", "Bearer sk-env"]);
  });

  it("preserves talk responseFormat overrides", () => {
    const resolvedConfig = provider.resolveTalkConfig?.({
      cfg: {} as never,
      timeoutMs: 30_000,
      baseTtsConfig: { providers: { openai: { apiKey: "sk-base", responseFormat: "mp3" } } },
      talkProviderConfig: {
        apiKey: "sk-talk",
        responseFormat: " WAV ",
      },
    });
    expect(resolvedConfig).toMatchObject({ apiKey: "sk-talk", responseFormat: "wav" });
  });

  it("maps Talk speak params onto OpenAI speech overrides", () => {
    expect(
      provider.resolveTalkOverrides?.({
        talkProviderConfig: {},
        params: {
          text: "Hello from talk mode.",
          voiceId: " nova ",
          modelId: " tts-1 ",
          speed: 218 / 175,
        },
      }),
    ).toEqual({
      voice: "nova",
      model: "tts-1",
      speed: 218 / 175,
    });
  });

  it("uses wav for Groq-compatible OpenAI TTS endpoints", async () => {
    mockSpeechFetch({ response_format: "wav" });

    const result = await provider.synthesize(
      speechRequest({
        providerConfig: {
          apiKey: "sk-test",
          baseUrl: "https://api.groq.com/openai/v1",
          model: "canopylabs/orpheus-v1-english",
          voice: "daniel",
        },
      }),
    );

    expect(result).toMatchObject({
      outputFormat: "wav",
      fileExtension: ".wav",
      voiceCompatible: false,
    });
  });

  it("applies provider overrides to telephony synthesis", async () => {
    profileFixture.mockReturnValue({ outputFormat: "wav" });
    const fetchMock = mockSpeechFetch({
      model: "tts-1",
      voice: "nova",
      speed: 1.25,
      response_format: "pcm",
      lang: "en-US",
    });

    const result = await provider.synthesizeTelephony?.(
      speechRequest({
        providerConfig: {
          apiKey: "sk-test",
          model: "gpt-4o-mini-tts",
          voice: "alloy",
          speed: 1,
          extraBody: { response_format: "mp3", lang: "en-US" },
        },
        providerOverrides: { model: "tts-1", voice: "nova", speed: 1.25 },
      }),
    );

    expect(result?.outputFormat).toBe("pcm");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { responseFormat: "wav" as const, voiceCompatible: false },
    { responseFormat: "mp3" as const, voiceCompatible: true },
  ])(
    "marks configured $responseFormat voice-note compatibility as $voiceCompatible",
    async ({ responseFormat, voiceCompatible }) => {
      mockSpeechFetch({ response_format: responseFormat });

      const result = await provider.synthesize(
        speechRequest({
          providerConfig: {
            apiKey: "sk-test",
            model: "gpt-4o-mini-tts",
            voice: "alloy",
            responseFormat,
          },
          target: "voice-note",
        }),
      );

      expect(result).toMatchObject({
        outputFormat: responseFormat,
        fileExtension: `.${responseFormat}`,
        voiceCompatible,
      });
    },
  );

  it("reports the format requested through extra_body on a compatible endpoint", async () => {
    mockSpeechFetch({
      model: "custom-tts",
      voice: "custom-voice",
      lang: "en-US",
      response_format: "wav",
    });

    const result = await provider.synthesize(
      speechRequest({
        providerConfig: {
          apiKey: "sk-test",
          baseUrl: "https://proxy.example.com/openai/v1",
          model: "custom-tts",
          voice: "custom-voice",
          extra_body: { lang: "en-US", response_format: "wav" },
        },
      }),
    );

    expect(result).toMatchObject({ outputFormat: "wav", fileExtension: ".wav" });
  });
});
