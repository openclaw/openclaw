import { expect, it, onTestFinished, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { CUSTOM_LOCAL_AUTH_MARKER } from "../agents/model-auth-markers.js";
import type { OpenClawConfig } from "../config/types.js";
import type { ModelProviderConfig } from "../config/types.models.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";
import { runMediaFixture } from "./runner-case.test-support.js";
import { buildProviderRegistry } from "./runner.js";
import type { AudioTranscriptionRequest } from "./types.js";

vi.mock("../plugins/capability-provider-runtime.js", async () => {
  const { createEmptyCapabilityProviderMockModule } = await import("./runner.test-mocks.js");
  return createEmptyCapabilityProviderMockModule();
});

const authControl = vi.hoisted(() => ({
  forceMissingProvider: false,
  store: { version: 1, profiles: {} } satisfies AuthProfileStore,
}));

vi.mock("../agents/model-auth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../agents/model-auth.js")>();
  return {
    ...actual,
    resolveApiKeyForProviderCore: async (
      params: Parameters<typeof actual.resolveApiKeyForProviderCore>[0],
    ) => {
      if (authControl.forceMissingProvider) {
        throw new actual.ProviderAuthError(
          "missing-provider-auth",
          params.provider,
          `No API key found for provider "${params.provider}".`,
        );
      }
      return actual.resolveApiKeyForProviderCore({ ...params, store: authControl.store });
    },
  };
});

vi.mock("../plugins/providers.js", async (importOriginal) => ({
  ...(await importOriginal()),
  resolveOwningPluginIdsForProvider: () => [],
  resolveOwningPluginIdsForProviderRef: () => [],
}));

vi.mock("../plugins/provider-runtime.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../plugins/provider-runtime.js")>()),
  resolveProviderDeprecatedAuthProfileIds: () => [],
}));

const AUTH_ENV = {
  LOCAL_AUDIO_API_KEY: undefined,
  REMOTE_AUDIO_API_KEY: undefined,
  OPENCLAW_AGENT_DIR: undefined,
};
const remoteProvider: ModelProviderConfig = {
  api: "openai-completions",
  baseUrl: "https://example.invalid/v1",
  models: [],
};

type AudioCase = {
  remote?: ModelProviderConfig;
  profile?: string;
  resolveAuth?: MediaUnderstandingProvider["resolveAuth"];
  missing?: boolean;
};
type Expected = { apiKey: string; auth: AudioTranscriptionRequest["auth"] } | { reason: string };

const noAuth = () => ({ kind: "none" as const, source: "media plugin no-auth" });

async function checkAudioCase(params: AudioCase, expected: Expected) {
  authControl.forceMissingProvider = params.missing ?? true;
  authControl.store = { version: 1, profiles: {} };
  const provider = params.remote ? "remote-audio" : "local-audio";
  const model = params.remote ? "remote-whisper" : "whisper-local";
  const requests: AudioTranscriptionRequest[] = [];
  const cfg: OpenClawConfig = {
    ...(params.remote ? { models: { providers: { [provider]: params.remote } } } : {}),
    tools: {
      media: {
        models: [{ provider, model, capabilities: ["audio"], profile: params.profile }],
        audio: { enabled: true },
      },
    },
  };
  await withTestDir({ prefix: "openclaw-local-audio-auth-" }, async (agentDir) => {
    await withEnvAsync(AUTH_ENV, async () => {
      const result = await runMediaFixture("audio", "openclaw-audio-auth", {
        cfg,
        agentDir,
        providerRegistry: buildProviderRegistry({
          [provider]: {
            id: provider,
            capabilities: ["audio"],
            resolveAuth: params.resolveAuth,
            transcribeAudio: async (request) => {
              requests.push(request);
              return { text: request.apiKey, model: request.model };
            },
          },
        }),
      });
      if ("reason" in expected) {
        expect(result.decision.outcome).toBe("failed");
        expect(result.decision.attachments[0]?.attempts[0]?.reason).toContain(expected.reason);
        expect(requests).toEqual([]);
      } else {
        expect(result.decision.outcome).toBe("success");
        expect(requests.map(({ apiKey, auth }) => ({ apiKey, auth }))).toEqual([expected]);
      }
    });
  });
}

const hookAuth = { kind: "api-key", apiKey: "hook-key", source: "media auth hook" } as const;
it.each<[AudioCase, Expected]>([
  [{ resolveAuth: noAuth }, { apiKey: CUSTOM_LOCAL_AUTH_MARKER, auth: noAuth() }],
  [{ resolveAuth: () => hookAuth }, { apiKey: "hook-key", auth: hookAuth }],
  [
    { remote: remoteProvider, resolveAuth: () => null },
    { reason: 'No API key found for provider "remote-audio"' },
  ],
  [
    { missing: false, profile: "missing-profile", resolveAuth: noAuth },
    { reason: 'No credentials found for profile "missing-profile"' },
  ],
  [
    {
      remote: { ...remoteProvider, apiKey: "provider-key" },
      missing: false,
      profile: "missing-profile",
    },
    { reason: 'No credentials found for profile "missing-profile"' },
  ],
])("runCapability media auth case %# (%j): %j", checkAudioCase);

it.each([
  { capability: "video", model: undefined, pin: "gemini-3-flash-preview", status: 200 },
  { capability: "video", model: undefined, pin: "gemini-3-flash", status: 200 },
  { capability: "audio", model: "gemini-3-flash-preview", pin: "gemini-3-flash", status: 200 },
  { capability: "audio", model: "gemini-3-flash", pin: "gemini-3-flash", status: 429 },
] as const)(
  "keeps the profile and request settings for $capability pin $pin on HTTP $status",
  async ({ capability, model, pin, status }) => {
    vi.stubEnv("GEMINI_API_KEY", "environment-key");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    authControl.forceMissingProvider = false;
    authControl.store = {
      version: 1,
      profiles: { "google:work": { type: "api_key", provider: "google", key: "profile-key" } },
    };
    const requests: Array<Pick<AudioTranscriptionRequest, "apiKey" | "headers">> = [];
    const describe = async ({
      apiKey,
      headers,
    }: Pick<AudioTranscriptionRequest, "apiKey" | "headers">) => {
      requests.push({ apiKey, headers });
      if (status === 429 && apiKey === "profile-key") {
        throw new Error("HTTP 429 Too Many Requests");
      }
      return { text: "Media description." };
    };
    await withTestDir({ prefix: "openclaw-media-profile-" }, async (agentDir) => {
      const result = await runMediaFixture(capability, "openclaw-media-profile", {
        agentDir,
        cfg: {
          models: { providers: { google: { ...remoteProvider, apiKey: "provider-key" } } },
          tools: {
            media: {
              models: [
                {
                  provider: "google",
                  model,
                  profile: "google:work",
                  headers: { "x-media-route": "work" },
                },
              ],
            },
          },
        },
        request: { modelOverride: { provider: "google", model: pin } },
        providerRegistry: buildProviderRegistry({
          google: {
            id: "google",
            capabilities: [capability],
            transcribeAudio: describe,
            describeVideo: describe,
          },
        }),
      });
      expect(requests).toEqual([{ apiKey: "profile-key", headers: { "x-media-route": "work" } }]);
      expect(result.decision.outcome).toBe(status === 429 ? "failed" : "success");
    });
  },
);

it("forwards media entry baseUrl to resolveAuth and honors autoSelect.audio: false", async () => {
  authControl.forceMissingProvider = true;
  authControl.store = { version: 1, profiles: {} };
  const observedBaseUrls: Array<string | undefined> = [];
  const vertexTranscribe = vi.fn(async ({ model }: AudioTranscriptionRequest) => ({
    text: "vertex",
    model,
  }));
  const openaiTranscribe = vi.fn(async () => ({ text: "openai-transcript" }));
  await withEnvAsync({ OPENAI_API_KEY: "test-openai-key" }, async () => {
    await withTestDir({ prefix: "openclaw-media-vertex-core-" }, async (agentDir) => {
      const explicit = await runMediaFixture("audio", "openclaw-media-effective-baseurl", {
        agentDir,
        cfg: {
          tools: {
            media: {
              models: [
                {
                  provider: "google-vertex",
                  model: "gemini-2.5-flash",
                  baseUrl: "https://us-central1-aiplatform.googleapis.com",
                },
              ],
            },
          },
        },
        providerRegistry: buildProviderRegistry({
          "google-vertex": {
            id: "google-vertex",
            autoSelect: { audio: false },
            capabilities: ["audio"],
            resolveAuth: (ctx) => {
              observedBaseUrls.push(ctx.providerConfig?.baseUrl);
              return ctx.providerConfig?.baseUrl
                ? { kind: "none", source: "google-vertex-adc" }
                : null;
            },
            transcribeAudio: vertexTranscribe,
          },
        }),
      });
      expect(explicit.decision.outcome).toBe("success");
      expect(observedBaseUrls).toEqual(["https://us-central1-aiplatform.googleapis.com"]);

      authControl.forceMissingProvider = false;
      authControl.store = {
        version: 1,
        profiles: {
          "google-vertex:default": {
            type: "api_key",
            provider: "google-vertex",
            key: "gcp-vertex-credentials",
          },
          "openai:default": { type: "api_key", provider: "openai", key: "openai-key" },
        },
      };
      vertexTranscribe.mockClear();
      const autoAudio = await runMediaFixture("audio", "openclaw-media-autoselect-audio", {
        agentDir,
        activeModel: { provider: "google-vertex", model: "gemini-2.5-flash" },
        cfg: {},
        providerRegistry: buildProviderRegistry({
          "google-vertex": {
            id: "google-vertex",
            autoSelect: { audio: false },
            capabilities: ["audio"],
            defaultModels: { audio: "gemini-2.5-flash" },
            transcribeAudio: vertexTranscribe,
          },
          openai: {
            id: "openai",
            capabilities: ["audio"],
            autoPriority: { audio: 10 },
            defaultModels: { audio: "gpt-4o-mini-transcribe" },
            transcribeAudio: openaiTranscribe,
          },
        }),
      });
      expect(autoAudio.decision.outcome).toBe("success");
      expect(vertexTranscribe).not.toHaveBeenCalled();
      expect(openaiTranscribe).toHaveBeenCalledOnce();
    });
  });
});
