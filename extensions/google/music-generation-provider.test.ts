import { afterAll, afterEach, expect, it, vi } from "vitest";

const { createGoogleGenAIMock, generateContentMock } = vi.hoisted(() => {
  const generateContent =
    vi.fn<(request: GenerateContentRequest) => Promise<GoogleGenerateContentResponse>>();
  const createGoogleGenAI = vi.fn((_config: GoogleGenAIConfig) => ({
    models: { generateContent },
  }));
  return { createGoogleGenAIMock: createGoogleGenAI, generateContentMock: generateContent };
});

vi.mock("./google-genai-runtime.js", () => ({
  createGoogleGenAI: createGoogleGenAIMock,
}));

import * as providerAuthRuntime from "openclaw/plugin-sdk/provider-auth-runtime";
import { expectExplicitMusicGenerationCapabilities } from "openclaw/plugin-sdk/provider-test-contracts";
import type { GoogleGenerateContentResponse } from "./generate-content-response.js";
import { createGoogleMusicGenerationProviderMetadata } from "./generation-provider-metadata.js";
import { googleMusicGenerationProvider } from "./music-generation-provider.js";

type GoogleGenAIConfig = {
  apiKey?: string;
  httpOptions?: { baseUrl?: string; apiVersion?: string; timeout?: number };
};
type GenerateContentRequest = { model?: string; config?: unknown };

type GoogleMusicCandidate = NonNullable<GoogleGenerateContentResponse["candidates"]>[number];

function googleMusicResponse(
  parts: NonNullable<GoogleMusicCandidate["content"]>["parts"],
  finishReason?: string,
): GoogleGenerateContentResponse {
  return {
    candidates: [{ content: { parts }, ...(finishReason === undefined ? {} : { finishReason }) }],
  };
}

function googleMusicAudioResponse(bytes = "mp3-bytes") {
  return googleMusicResponse(
    [{ inlineData: { data: Buffer.from(bytes).toString("base64"), mimeType: "audio/mpeg" } }],
    "STOP",
  );
}

async function expectGenerationError(message: string, calls = 1) {
  await expect(generateMusic()).rejects.toThrow(message);
  expect(generateContentMock).toHaveBeenCalledTimes(calls);
}

type GenerateMusicRequest = Parameters<(typeof googleMusicGenerationProvider)["generateMusic"]>[0];

function generateMusic(overrides: Partial<GenerateMusicRequest> = {}) {
  vi.spyOn(providerAuthRuntime, "resolveApiKeyForProvider").mockResolvedValue({
    apiKey: "google-key",
    source: "env",
    mode: "api-key",
  });
  return googleMusicGenerationProvider.generateMusic({
    provider: "google",
    model: "lyria-3-clip-preview",
    prompt: "upbeat synthpop anthem",
    cfg: {},
    ...overrides,
  });
}

function googleConfig(google: { apiKey?: string; baseUrl: string }): GenerateMusicRequest["cfg"] {
  return { models: { providers: { google: { models: [], ...google } } } };
}

afterEach(() => {
  vi.restoreAllMocks();
  generateContentMock.mockReset();
  createGoogleGenAIMock.mockClear();
});

afterAll(() => {
  vi.doUnmock("./google-genai-runtime.js");
  vi.resetModules();
});

it("keeps music format metadata independent between modes and provider instances", () => {
  const metadata = [
    createGoogleMusicGenerationProviderMetadata(),
    createGoogleMusicGenerationProviderMetadata(),
  ];
  const formatsByMode = metadata.flatMap(({ capabilities }) => [
    capabilities.generate?.supportedFormatsByModel,
    capabilities.edit?.supportedFormatsByModel,
  ]);
  for (const formats of formatsByMode) {
    expect(formats).toEqual({
      "lyria-3-clip-preview": ["mp3"],
      "lyria-3-pro-preview": ["mp3", "wav"],
      "lyria-4": ["mp3"],
    });
  }
  expect(new Set(formatsByMode).size).toBe(4);
  for (const model of ["lyria-3-clip-preview", "lyria-3-pro-preview"]) {
    expect(new Set(formatsByMode.map((formats) => formats?.[model])).size).toBe(4);
  }
});

it("generates Lyria 4 audio and rejects cover images before dispatch", async () => {
  generateContentMock.mockResolvedValue(googleMusicAudioResponse());
  const result = await generateMusic({ model: "lyria-4", format: "mp3" });
  expect(result.tracks[0]?.mimeType).toBe("audio/mpeg");
  expect(generateContentMock).toHaveBeenCalledWith(expect.objectContaining({ model: "lyria-4" }));
  await expect(
    generateMusic({
      model: "lyria-4",
      inputImages: [{ buffer: Buffer.from("image"), mimeType: "image/png" }],
    }),
  ).rejects.toThrow("does not accept reference images");
  expect(generateContentMock).toHaveBeenCalledTimes(1);
});

it("names returned audio by its bytes when the provider omits a specific type", async () => {
  const data = "UklGRjQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YRAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const buffer = Buffer.from(data, "base64");
  generateContentMock.mockResolvedValue(
    googleMusicResponse([
      { text: "Chorus" },
      { inlineData: { data } },
      { inline_data: { data, mime_type: "application/octet-stream; charset=binary" } },
      { inlineData: { data, mimeType: "binary/octet-stream" } },
    ]),
  );
  const result = await generateMusic({ model: "lyria-3-pro-preview", format: "mp3" });
  expect(result.lyrics).toEqual(["Chorus"]);
  expect(result.tracks).toEqual(
    [1, 2, 3].map((index) => ({
      buffer,
      mimeType: "audio/wav",
      fileName: `track-${index}.wav`,
    })),
  );
});

it("keeps a declared audio type and the MPEG fallback for unrecognized bytes", async () => {
  const data = Buffer.from("unknown bytes").toString("base64");
  generateContentMock.mockResolvedValue(
    googleMusicResponse([
      { inlineData: { data, mimeType: "audio/mpeg" } },
      { inline_data: { data } },
    ]),
  );
  const { tracks } = await generateMusic({ model: "lyria-3-pro-preview", format: "wav" });
  expect(tracks.map(({ mimeType, fileName }) => [mimeType, fileName])).toEqual([
    ["audio/mpeg", "track-1.mp3"],
    ["audio/mpeg", "track-2.mp3"],
  ]);
});

it.each<{ model: string; format: NonNullable<GenerateMusicRequest["format"]> }>([
  { model: "lyria-3-pro-preview", format: "wav" },
  { model: "unlisted-lyria-model", format: "mp3" },
])("accepts $format requests for $model", async ({ model, format }) => {
  generateContentMock.mockResolvedValue(googleMusicAudioResponse());

  const result = await generateMusic({ model, format });

  expect(result.tracks[0]?.buffer).toEqual(Buffer.from("mp3-bytes"));
  expect(result.model).toBe(model);
});

it("keeps unknown music models restricted to mp3 output", async () => {
  await expect(generateMusic({ model: "unlisted-lyria-model", format: "wav" })).rejects.toThrow(
    "Google music generation model unlisted-lyria-model supports mp3 output.",
  );
  expect(generateContentMock).not.toHaveBeenCalled();
});

it("advertises Gemini music generation with a config-only Google API key", async () => {
  expect(
    await googleMusicGenerationProvider.isConfiguredAsync?.({
      cfg: googleConfig({
        apiKey: "google-config-only-key",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      }),
    }),
  ).toBe(true);
});

it("submits generation and returns inline audio bytes plus lyrics", async () => {
  expectExplicitMusicGenerationCapabilities(googleMusicGenerationProvider);
  const audio = Buffer.from([0xfb, 0xff, 0x49, 0x44, 0x33, 0x04, 0x00, 0x00]);
  generateContentMock.mockResolvedValue(
    googleMusicResponse([
      { text: "wake the city up" },
      { inlineData: { data: audio.toString("base64url"), mimeType: "audio/mpeg" } },
    ]),
  );

  const result = await generateMusic({
    instrumental: true,
    cfg: googleConfig({ baseUrl: "https://proxy.example.com/v1beta/route" }),
  });
  expect(createGoogleGenAIMock.mock.calls.at(-1)?.[0].httpOptions).toMatchObject({
    baseUrl: "https://proxy.example.com/v1beta/route",
    apiVersion: "",
  });
  expect(generateContentMock.mock.calls[0]?.[0]).toEqual({
    model: "lyria-3-clip-preview",
    contents: expect.anything(),
    config: { responseModalities: ["AUDIO", "TEXT"] },
  });
  expect(result.tracks).toHaveLength(1);
  expect(result).toMatchObject({
    tracks: [{ buffer: audio, mimeType: "audio/mpeg" }],
    lyrics: ["wake the city up"],
  });
  expect(createGoogleGenAIMock.mock.calls.at(-1)?.[0].apiKey).toBe("google-key");
});

it.each([
  [undefined, undefined, "v1beta"],
  ["https://proxy.example.com", "https://proxy.example.com", "v1beta"],
  ["https://proxy.example.com/v1beta", "https://proxy.example.com/v1beta", ""],
  ["https://proxy.example.com/v1alpha", "https://proxy.example.com/v1alpha", ""],
  ["https://proxy.example.com/v1", "https://proxy.example.com/v1", ""],
])(
  "preserves the SDK API version for base URL %s",
  async (baseUrl, expectedBaseUrl, apiVersion) => {
    generateContentMock.mockResolvedValue(googleMusicAudioResponse());

    await generateMusic({ cfg: baseUrl ? googleConfig({ baseUrl }) : {} });

    const httpOptions = createGoogleGenAIMock.mock.calls.at(-1)?.[0].httpOptions;
    expect(httpOptions).toMatchObject({ apiVersion });
    if (expectedBaseUrl) {
      expect(httpOptions?.baseUrl).toBe(expectedBaseUrl);
    } else {
      expect(httpOptions).not.toHaveProperty("baseUrl");
    }
  },
);

it.each([
  ["non-canonical pad bits", "ZE=="],
  ["mixed alphabet", "aGVsbG8+_"],
])("rejects %s in inline audio", async (_scenario, data) => {
  generateContentMock.mockResolvedValue(
    googleMusicResponse([{ inlineData: { data, mimeType: "audio/mpeg" } }], "STOP"),
  );

  await expectGenerationError("Generated music asset contains malformed base64 audio data");
});

it("shares the configured timeout budget across a no-audio retry", async () => {
  vi.spyOn(performance, "now")
    .mockReturnValueOnce(1_000)
    .mockReturnValueOnce(1_000)
    .mockReturnValue(2_500);
  generateContentMock
    .mockResolvedValueOnce(googleMusicResponse([{ text: "[Verse]\nNeon lights" }], "STOP"))
    .mockResolvedValueOnce(googleMusicAudioResponse("recovered-audio"));

  const result = await generateMusic({ timeoutMs: 5_000 });

  expect(generateContentMock).toHaveBeenCalledTimes(2);
  expect(result.tracks[0]?.buffer).toEqual(Buffer.from("recovered-audio"));
  expect(createGoogleGenAIMock.mock.calls.map(([config]) => config.httpOptions?.timeout)).toEqual([
    5_000, 3_500,
  ]);
});

it("fails after one retry when Lyria keeps returning no audio", async () => {
  generateContentMock.mockResolvedValue(
    googleMusicResponse([{ text: "[Verse]\nStill no audio" }], "STOP"),
  );

  await expectGenerationError("Google music generation response missing audio data", 2);
});

it.each([
  ["prompt blocked (SAFETY)", { promptFeedback: { blockReason: "SAFETY" } }],
  ["generation stopped (SAFETY)", { candidates: [{ finishReason: "SAFETY" }] }],
] satisfies Array<[string, GoogleGenerateContentResponse]>)(
  "does not retry %s",
  async (expectedError, response) => {
    generateContentMock.mockResolvedValue(response);
    await expectGenerationError(expectedError);
  },
);

it("does not retry request errors", async () => {
  generateContentMock.mockRejectedValue(new Error("HTTP 400 invalid request"));

  await expectGenerationError("HTTP 400 invalid request");
});

it("rejects unsupported wav output on clip model", async () => {
  await expect(generateMusic({ format: "wav" })).rejects.toThrow("supports mp3 output");
});

it("asks for a credential that may call the music API", async () => {
  const resolveSpy = vi
    .spyOn(providerAuthRuntime, "resolveApiKeyForProvider")
    .mockRejectedValue(new Error("credential lookup stopped"));

  await expect(
    googleMusicGenerationProvider.generateMusic({
      provider: "google",
      model: "lyria-3-clip-preview",
      prompt: "upbeat synthpop anthem",
      cfg: {},
    }),
  ).rejects.toThrow("credential lookup stopped");
  expect(resolveSpy).toHaveBeenCalledWith(
    expect.objectContaining({ provider: "google", capability: "music-generation" }),
  );
  expect(generateContentMock).not.toHaveBeenCalled();
});
