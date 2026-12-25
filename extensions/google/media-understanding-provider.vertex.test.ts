import { writeFileSync } from "node:fs";
import path from "node:path";
import { createCapturedPluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { withTempDir } from "openclaw/plugin-sdk/test-env";
import {
  createRequestCaptureJsonFetch,
  installPinnedHostnameTestHooks,
} from "openclaw/plugin-sdk/test-media-understanding";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const resolveGoogleVertexAuthorizedUserHeadersMock = vi.hoisted(() =>
  vi.fn<() => Promise<Record<string, string>>>(async () => ({
    Authorization: "Bearer adc-token",
    "x-goog-user-project": "quota-project",
  })),
);

vi.mock("./vertex-adc.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./vertex-adc.js")>()),
  resolveGoogleVertexAuthorizedUserHeaders: resolveGoogleVertexAuthorizedUserHeadersMock,
}));

import googlePlugin from "./index.js";
import { transcribeGoogleVertexAudio } from "./media-understanding-provider.js";
import { GOOGLE_BATCH_TRANSCRIPTION_DEFAULTS } from "./model-profiles/batch-transcription.generated.js";

installPinnedHostnameTestHooks();

describe("transcribeGoogleVertexAudio", () => {
  beforeEach(() => {
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "vertex-project");
    vi.stubEnv("GCLOUD_PROJECT", "");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "us-central1");
    resolveGoogleVertexAuthorizedUserHeadersMock.mockClear();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("posts inline audio to Vertex with ADC bearer, quota project, and language hint", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      candidates: [
        { content: { parts: [{ text: " hello " }, { audioTranscription: { text: "world" } }] } },
      ],
    });

    const result = await transcribeGoogleVertexAudio({
      buffer: Buffer.from("audio-bytes"),
      fileName: "voice.ogg",
      mime: "audio/ogg",
      language: "es-MX",
      apiKey: "gcp-vertex-credentials",
      headers: { "x-goog-api-key": "also-must-not-be-sent" },
      timeoutMs: 1500,
      fetchFn,
    });
    const { url, init } = getRequest();

    expect(result).toEqual({ text: "hello\nworld", model: "gemini-2.5-flash" });
    expect(url).toBe(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/vertex-project/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent",
    );
    expect(resolveGoogleVertexAuthorizedUserHeadersMock).toHaveBeenCalledOnce();
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer adc-token");
    expect(headers.get("x-goog-user-project")).toBe("quota-project");
    expect(headers.has("x-goog-api-key")).toBe(false);

    if (typeof init?.body !== "string") {
      throw new Error("expected a JSON request body");
    }
    const body = JSON.parse(init.body) as {
      contents?: Array<{
        parts?: Array<{
          text?: string;
          inlineData?: { mimeType?: string; data?: string };
        }>;
      }>;
    };
    expect(body.contents?.[0]?.parts?.[0]?.text).toBe(
      `${GOOGLE_BATCH_TRANSCRIPTION_DEFAULTS.prompt.text}\nTranscription language: es-MX.`,
    );
    expect(body.contents?.[0]?.parts?.[1]?.inlineData).toEqual({
      mimeType: "audio/ogg",
      data: Buffer.from("audio-bytes").toString("base64"),
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("sends a selected API key instead of the machine's Google credentials", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      candidates: [{ content: { parts: [{ text: "keyed" }] } }],
    });

    await transcribeGoogleVertexAudio({
      buffer: Buffer.from("audio"),
      fileName: "voice.wav",
      apiKey: "selected-key",
      timeoutMs: 1000,
      fetchFn,
    });

    expect(resolveGoogleVertexAuthorizedUserHeadersMock).not.toHaveBeenCalled();
    const headers = new Headers(getRequest().init?.headers);
    expect(headers.get("x-goog-api-key")).toBe("selected-key");
    expect(headers.has("authorization")).toBe(false);
  });

  it("registers an audio-only google-vertex provider with fail-closed ADC auth resolution", async () => {
    const captured = createCapturedPluginRegistration({ id: "google" });
    googlePlugin.register(captured.api);

    const provider = captured.mediaUnderstandingProviders.find(
      (entry) => entry.id === "google-vertex",
    );
    expect(provider).toMatchObject({
      id: "google-vertex",
      autoSelect: { audio: false },
      capabilities: ["audio"],
      inheritConfiguredImageCapability: true,
      sharedEntryCapabilities: ["image"],
      defaultModels: { audio: "gemini-2.5-flash" },
      resolveAuth: expect.any(Function),
      transcribeAudio: expect.any(Function),
    });
    await withTempDir("openclaw-vertex-adc-", async (tempDir) => {
      vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", path.join(tempDir, "missing.json"));
      expect(provider?.resolveAuth?.({ provider: "google-vertex" })).toBeNull();

      const credentialsPath = path.join(tempDir, "adc.json");
      writeFileSync(credentialsPath, JSON.stringify({ type: "authorized_user" }), { mode: 0o600 });
      vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", credentialsPath);
      expect(provider?.resolveAuth?.({ provider: "google-vertex" })).toEqual({
        kind: "api-key",
        apiKey: "gcp-vertex-credentials",
        source: "gcloud adc",
      });

      vi.stubEnv("GOOGLE_CLOUD_LOCATION", "");
      expect(provider?.resolveAuth?.({ provider: "google-vertex" })).toBeNull();
      expect(
        provider?.resolveAuth?.({
          provider: "google-vertex",
          providerConfig: { baseUrl: "https://us-central1-aiplatform.googleapis.com", models: [] },
        }),
      ).toEqual({
        kind: "api-key",
        apiKey: "gcp-vertex-credentials",
        source: "gcloud adc",
      });

      vi.stubEnv("GOOGLE_CLOUD_PROJECT", "");
      expect(provider?.resolveAuth?.({ provider: "google-vertex" })).toBeNull();
    });
  });

  it("uses the unprefixed global Vertex host via GCLOUD_PROJECT", async () => {
    vi.stubEnv("GOOGLE_CLOUD_PROJECT", "");
    vi.stubEnv("GCLOUD_PROJECT", "vertex-project");
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "global");
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      candidates: [{ content: { parts: [{ text: "transcript" }] } }],
    });

    await transcribeGoogleVertexAudio({
      buffer: Buffer.from("audio"),
      fileName: "voice.wav",
      apiKey: "unused",
      timeoutMs: 1000,
      fetchFn,
    });

    expect(getRequest().url).toBe(
      "https://aiplatform.googleapis.com/v1/projects/vertex-project/locations/global/publishers/google/models/gemini-2.5-flash:generateContent",
    );
  });

  it("derives location from baseUrl and normalizes inherited official Vertex /v1 URLs", async () => {
    vi.stubEnv("GOOGLE_CLOUD_LOCATION", "");
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      candidates: [{ content: { parts: [{ text: "from-baseurl" }] } }],
    });

    const result = await transcribeGoogleVertexAudio({
      buffer: Buffer.from("audio"),
      fileName: "voice.wav",
      apiKey: "unused",
      baseUrl: "https://us-central1-aiplatform.googleapis.com/v1",
      timeoutMs: 1000,
      fetchFn,
    });

    expect(result).toEqual({ text: "from-baseurl", model: "gemini-2.5-flash" });
    expect(getRequest().url).toBe(
      "https://us-central1-aiplatform.googleapis.com/v1/projects/vertex-project/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent",
    );
  });

  it("preserves intentional proxy path prefixes while normalizing trailing /v1", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      candidates: [{ content: { parts: [{ text: "proxied-prefix" }] } }],
    });

    const result = await transcribeGoogleVertexAudio({
      buffer: Buffer.from("audio"),
      fileName: "voice.wav",
      apiKey: "unused",
      baseUrl: "https://vertex-proxy.example.com/vertex",
      headers: { Authorization: "Bearer proxy-token" },
      timeoutMs: 1000,
      fetchFn,
    });

    expect(result).toEqual({ text: "proxied-prefix", model: "gemini-2.5-flash" });
    expect(getRequest().url).toBe(
      "https://vertex-proxy.example.com/vertex/v1/projects/vertex-project/locations/us-central1/publishers/google/models/gemini-2.5-flash:generateContent",
    );
  });

  it("honors custom-header request.auth without invoking ADC or attaching Bearer", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      candidates: [{ content: { parts: [{ text: "custom-header-proxy" }] } }],
    });

    const result = await transcribeGoogleVertexAudio({
      buffer: Buffer.from("audio"),
      fileName: "voice.wav",
      apiKey: "unused",
      baseUrl: "https://vertex-proxy.example.com",
      request: {
        auth: {
          mode: "header",
          headerName: "X-Proxy-Key",
          value: "proxy-secret-value",
        },
      },
      timeoutMs: 1000,
      fetchFn,
    });

    expect(result).toEqual({ text: "custom-header-proxy", model: "gemini-2.5-flash" });
    expect(resolveGoogleVertexAuthorizedUserHeadersMock).not.toHaveBeenCalled();
    const headers = new Headers(getRequest().init?.headers);
    expect(headers.get("x-proxy-key")).toBe("proxy-secret-value");
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("x-goog-api-key")).toBe(false);
  });

  it("uses ADC when request.auth selects provider-default", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      candidates: [{ content: { parts: [{ text: "provider-default-adc" }] } }],
    });

    const result = await transcribeGoogleVertexAudio({
      buffer: Buffer.from("audio"),
      fileName: "voice.wav",
      apiKey: "gcp-vertex-credentials",
      request: { auth: { mode: "provider-default" } },
      timeoutMs: 1000,
      fetchFn,
    });

    expect(result).toEqual({ text: "provider-default-adc", model: "gemini-2.5-flash" });
    expect(resolveGoogleVertexAuthorizedUserHeadersMock).toHaveBeenCalledOnce();
    const headers = new Headers(getRequest().init?.headers);
    expect(headers.get("authorization")).toBe("Bearer adc-token");
    expect(headers.get("x-goog-user-project")).toBe("quota-project");
    expect(headers.has("x-goog-api-key")).toBe(false);
  });

  it("preserves an explicit caller Authorization header without calling ADC", async () => {
    const { fetchFn, getRequest } = createRequestCaptureJsonFetch({
      candidates: [{ content: { parts: [{ text: "proxied" }] } }],
    });

    const result = await transcribeGoogleVertexAudio({
      buffer: Buffer.from("audio"),
      fileName: "voice.wav",
      apiKey: "unused",
      headers: { Authorization: "Bearer caller-token", "x-goog-api-key": "strip-me" },
      timeoutMs: 1000,
      fetchFn,
    });

    expect(result).toEqual({ text: "proxied", model: "gemini-2.5-flash" });
    expect(resolveGoogleVertexAuthorizedUserHeadersMock).not.toHaveBeenCalled();
    const headers = new Headers(getRequest().init?.headers);
    expect(headers.get("authorization")).toBe("Bearer caller-token");
    expect(headers.has("x-goog-api-key")).toBe(false);
  });

  it("throws a structured provider error on 503 for the runner to fall through", async () => {
    const fetchFn = Object.assign(
      async () =>
        new Response(
          JSON.stringify({
            error: { message: "Vertex unavailable", status: "UNAVAILABLE" },
          }),
          { status: 503, headers: { "x-request-id": "vertex-audio-request" } },
        ),
      { preconnect: () => {} },
    ) as unknown as typeof fetch;

    await expect(
      transcribeGoogleVertexAudio({
        buffer: Buffer.from("audio"),
        fileName: "voice.wav",
        apiKey: "unused",
        timeoutMs: 1000,
        fetchFn,
      }),
    ).rejects.toThrow(
      "Vertex audio transcription failed (503): Vertex unavailable [code=UNAVAILABLE] [request_id=vertex-audio-request]",
    );
  });
});
