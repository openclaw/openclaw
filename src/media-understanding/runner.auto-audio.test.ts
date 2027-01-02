import { afterEach, describe, expect, it, vi } from "vitest";
import {
  formatDecisionSummary,
  renderMediaAttachmentDisposition,
} from "../../packages/media-understanding-common/src/format.js";
import { ProviderAuthError } from "../agents/model-auth-runtime-shared.js";
import { hasAvailableAuthForProvider, resolveApiKeyForProviderCore } from "../agents/model-auth.js";
import { createProviderHttpError } from "../agents/provider-http-errors.js";
import type { OpenClawConfig } from "../config/types.js";
import { logWarn } from "../logger.js";
import { withTestDir } from "../test-helpers/temp-dir.js";
import { withEnvAsync } from "../test-utils/env.js";
import { createWhisperExecutable } from "./local-audio.test-support.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";
import { runMediaFixture } from "./runner-case.test-support.js";
import { buildProviderRegistry, listMediaUnderstandingAttempts, runCapability } from "./runner.js";
import { withAudioFixture } from "./runner.test-utils.js";
import type { AudioTranscriptionRequest } from "./types.js";

vi.mock("../logger.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../logger.js")>()),
  logWarn: vi.fn(),
}));
vi.mock("../agents/model-auth.js", async () => {
  const { createAvailableModelAuthMockModule } = await import("./runner.test-mocks.js");
  return createAvailableModelAuthMockModule();
});
vi.mock("../plugins/capability-provider-runtime.js", async () => {
  const { createEmptyCapabilityProviderMockModule } = await import("./runner.test-mocks.js");
  return createEmptyCapabilityProviderMockModule();
});

const hasAuth = vi.mocked(hasAvailableAuthForProvider);
const resolveAuth = vi.mocked(resolveApiKeyForProviderCore);
afterEach(() => {
  vi.mocked(logWarn).mockReset();
  hasAuth.mockReset().mockResolvedValue(true);
  resolveAuth
    .mockReset()
    .mockResolvedValue({ apiKey: "test-key", source: "test", mode: "api-key" });
});
function mediaConfig(
  media: NonNullable<OpenClawConfig["tools"]>["media"],
  providers: NonNullable<NonNullable<OpenClawConfig["models"]>["providers"]> = remoteProviders,
): OpenClawConfig {
  return { models: { providers }, tools: { media } };
}

function registry(providers: Record<string, Omit<MediaUnderstandingProvider, "id">>) {
  return new Map(
    Object.entries(providers).map(([id, provider]) => [
      id,
      { id, capabilities: ["audio" as const], ...provider },
    ]),
  );
}
const remoteProviders = {
  openai: { baseUrl: "https://api.openai.com/v1", models: [] },
  mistral: { baseUrl: "https://api.mistral.ai/v1", models: [] },
};
const activeModel = { provider: "openai", model: "chat-model" };
function withLocalTools(run: (binDir: string) => Promise<void>) {
  return withTestDir({ prefix: "openclaw-auto-prepare-" }, (binDir) =>
    withEnvAsync(
      { PATH: binDir, SHERPA_ONNX_MODEL_DIR: undefined, WHISPER_CPP_MODEL: undefined },
      () => run(binDir),
    ),
  );
}
type RunParams = Parameters<typeof runCapability>[0];
function runAudio(
  params: Pick<RunParams, "cfg" | "providerRegistry"> &
    Partial<Pick<RunParams, "activeModel" | "request">>,
) {
  return runMediaFixture("audio", "openclaw-auto-audio", params);
}

describe("runCapability audio", () => {
  it("names a failed provider by HTTP status alone in the fallback warning", async () => {
    const marker = "PRIVATE-TRANSCRIPT";
    const failure = await createProviderHttpError(
      new Response(JSON.stringify({ detail: marker, code: marker }), { status: 429 }),
      "Audio transcription failed",
      { statusPrefix: "HTTP " },
    );
    const result = await runAudio({
      cfg: mediaConfig({
        models: ["openai", "mistral"].map((provider) => ({
          provider,
          capabilities: ["audio" as const],
        })),
      }),
      providerRegistry: registry({
        openai: {
          transcribeAudio: async () => {
            throw failure;
          },
        },
        mistral: { transcribeAudio: async () => ({ text: "fallback transcript" }) },
      }),
    });
    expect(result.outputs).toMatchObject([{ text: "fallback transcript" }]);
    expect(logWarn).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(
        /^media-understanding: audio used mistral\S* after earlier entries failed: openai\S* \(HTTP 429\)$/,
      ),
    );
    expect(vi.mocked(logWarn).mock.lastCall?.[0]).not.toContain(marker);
  });

  it.each([
    ["subscription", false, "success"],
    ["missing-auth", false, "skipped"],
    ["upload", false, "failed"],
    ["upload", true, "success"],
  ] as const)("routes %s audio (explicit fallback: %s)", async (mode, explicit, outcome) => {
    const failure =
      mode === "upload"
        ? await createProviderHttpError(
            new Response('{"detail":"Body","code":"insufficient_quota"}', { status: 403 }),
            "Audio transcription failed",
            { statusPrefix: "HTTP " },
          )
        : new ProviderAuthError("missing-provider-auth", "openai", "No configured credentials");
    if (mode === "subscription") {
      hasAuth.mockImplementation(
        async ({ provider, modelApi }) => provider === "openai" && modelApi === undefined,
      );
    }
    const transcribe = vi.fn(async (context: { model?: string; prompt?: string }) => {
      if (mode === "upload") {
        throw failure;
      }
      if (mode === "missing-auth") {
        return { ok: false as const, error: failure };
      }
      expect(context).toMatchObject({ prompt: undefined, model: "transcription-default" });
      return { ok: true as const, value: { text: "subscription transcript" } };
    });
    const fallback = vi.fn(async () => ({ text: "authored fallback transcript" }));
    const result = await runAudio({
      cfg: explicit
        ? mediaConfig({
            models: ["openai", "mistral"].map((provider) => ({
              provider,
              capabilities: ["audio" as const],
            })),
          })
        : mode === "upload"
          ? { models: { providers: remoteProviders } }
          : {},
      activeModel: mode === "missing-auth" ? undefined : activeModel,
      providerRegistry: registry({
        openai: {
          autoPriority: { audio: 20 },
          defaultModels: { audio: "transcription-default" },
          transcribeAudioWithContext: transcribe,
        },
        mistral: { transcribeAudio: fallback },
      }),
    });
    expect(result.decision.outcome).toBe(outcome);
    expect(transcribe).toHaveBeenCalledOnce();
    expect(fallback).toHaveBeenCalledTimes(explicit ? 1 : 0);
    if (mode === "subscription") {
      expect(result.outputs).toMatchObject([
        { text: "subscription transcript", model: "transcription-default" },
      ]);
      expect(formatDecisionSummary(result.decision)).toBe(
        "audio: success (1/1) via openai/transcription-default",
      );
    } else if (mode === "missing-auth") {
      expect(result.decision.attachments[0]?.attempts).toEqual([]);
    } else if (explicit) {
      expect(result.outputs).toMatchObject([{ text: "authored fallback transcript" }]);
    } else {
      expect(result.outputs).toEqual([]);
      expect(hasAuth).not.toHaveBeenCalled();
      expect(formatDecisionSummary(result.decision)).toBe(
        "audio: failed (0/1) reason=Audio transcription failed (HTTP 403) code=insufficient_quota",
      );
      const disposition = result.decision.attachmentDispositions?.[0] ?? { kind: "handled" };
      expect(renderMediaAttachmentDisposition("audio", disposition)).toBe(
        "[Audio attachment could not be analyzed (HTTP 403 code=insufficient_quota)]",
      );
    }
  });

  it("continues to local transcription when subscription preparation rejects the request", async () => {
    const rejected = new Error(
      "This subscription route cannot use the configured endpoint or prompt.",
    );
    const transcribeAudioWithContext = vi.fn(
      async (context: { baseUrl?: string; prompt?: string }) => {
        expect(context).toMatchObject({
          baseUrl: "https://custom.example/v1",
          prompt: "Preserve names.",
        });
        return { ok: false as const, error: rejected };
      },
    );
    await withAudioFixture("openclaw-auto-prepare-fallback", async ({ ctx, media, cache }) => {
      await withLocalTools(async (binDir) => {
        await createWhisperExecutable(binDir);
        const result = await runCapability({
          capability: "audio",
          ctx,
          media,
          attachments: cache,
          cfg: mediaConfig(
            { audio: { prompt: "Preserve names." } },
            { openai: { baseUrl: "https://custom.example/v1", models: [] } },
          ),
          activeModel,
          providerRegistry: registry({
            openai: { transcribeAudioWithContext },
          }),
        });
        expect(result).toMatchObject({
          decision: { outcome: "success" },
          outputs: [{ text: "mocked-local-whisper" }],
        });
        expect(result.decision.attachments[0]?.attempts).toContainEqual(
          expect.objectContaining({
            provider: "openai",
            outcome: "failed",
            reason: String(rejected),
          }),
        );
        expect(logWarn).not.toHaveBeenCalled();
      });
    });
  });

  it("skips OpenAI audio auto-selection when only ChatGPT OAuth is available", async () => {
    hasAuth.mockImplementation(async ({ provider, modelApi }) =>
      provider === "openai" ? modelApi === undefined : provider === "mistral",
    );
    resolveAuth.mockImplementation(async ({ provider }) => ({
      apiKey: `${provider}-key`,
      source: "test",
      mode: "api-key",
    }));
    const openai = vi.fn(async () => ({ text: "openai" }));
    const mistral = vi.fn(async (req: AudioTranscriptionRequest) => ({
      text: `mistral:${req.apiKey}`,
      model: req.model,
    }));
    const result = await runAudio({
      cfg: { models: { providers: remoteProviders } },
      providerRegistry: registry({
        openai: {
          defaultModels: { audio: "gpt-4o-transcribe" },
          transcribeAudio: openai,
        },
        mistral: {
          defaultModels: { audio: "voxtral-mini-latest" },
          transcribeAudio: mistral,
        },
      }),
    });
    expect(result.decision.outcome).toBe("success");
    expect(result.outputs).toEqual([
      {
        kind: "audio.transcription",
        attachmentIndex: 0,
        provider: "mistral",
        model: "voxtral-mini-latest",
        text: "mistral:mistral-key",
      },
    ]);
    expect(openai).not.toHaveBeenCalled();
    expect(hasAuth).toHaveBeenCalledWith(
      expect.objectContaining({ provider: "openai", modelApi: "openai-audio-transcriptions" }),
    );
  });

  it("never auto-selects a provider that asks for explicit selection only", async () => {
    const transcribeAudioWithContext = vi.fn(async () => ({
      ok: true as const,
      value: { text: "from provider" },
    }));
    const isAudioConfigured = vi.fn(async () => true);
    const providerRegistry = registry({
      speech: { autoSelect: { audio: false }, transcribeAudioWithContext, isAudioConfigured },
    });
    const providers = { speech: { baseUrl: "http://127.0.0.1:1/v1", apiKey: "k", models: [] } };
    await withAudioFixture("openclaw-auto-explicit-only", async ({ ctx, media, cache }) => {
      await withLocalTools(async (binDir) => {
        await createWhisperExecutable(binDir);
        const run = (cfg: OpenClawConfig) =>
          runCapability({
            capability: "audio",
            ctx,
            media,
            attachments: cache,
            cfg,
            activeModel: { provider: "speech", model: "chat-model" },
            providerRegistry,
          });
        const auto = await run({ models: { providers } });
        expect(auto.outputs).toMatchObject([{ text: "mocked-local-whisper" }]);
        expect(
          auto.decision.attachments[0]?.attempts.some((attempt) => attempt.provider === "speech"),
        ).toBe(false);
        expect(transcribeAudioWithContext).not.toHaveBeenCalled();
        expect(isAudioConfigured).not.toHaveBeenCalled();
        const named = await run(
          mediaConfig(
            { models: [{ provider: "speech", model: "pulled-model", capabilities: ["audio"] }] },
            providers,
          ),
        );
        expect(named.outputs).toMatchObject([{ text: "from provider" }]);
        expect(transcribeAudioWithContext).toHaveBeenCalledOnce();
      });
    });
  });

  it("limits explicit selection to the capabilities it lists", async () => {
    const providerRegistry = registry({
      speech: {
        capabilities: ["audio", "image"],
        autoSelect: { audio: false },
        transcribeAudioWithContext: vi.fn(async () => ({
          ok: true as const,
          value: { text: "from provider" },
        })),
      },
    });
    const cfg = {
      models: {
        providers: {
          speech: {
            baseUrl: "http://127.0.0.1:1/v1",
            apiKey: "k",
            models: [
              {
                id: "vision",
                name: "vision",
                reasoning: false,
                input: ["text", "image"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 8192,
                maxTokens: 1024,
              },
            ],
          },
        },
      },
    } as OpenClawConfig;
    const attempts = (capability: "audio" | "image") =>
      listMediaUnderstandingAttempts({ cfg, capability, providerRegistry });
    expect(await attempts("image")).toMatchObject([
      { entry: { provider: "speech", model: "vision" } },
    ]);
    expect(await attempts("audio")).toEqual([]);
  });

  it.each([
    ["transcribeAudio, ready", "transcribeAudio", true],
    ["transcribeAudio, not ready", "transcribeAudio", false],
    ["transcribeAudio, throwing", "transcribeAudio", new Error("status probe failed")],
    ["transcribeAudioWithContext, not ready", "transcribeAudioWithContext", false],
  ] as const)(
    "selects a provider that only reports status through isAudioConfigured as before (%s)",
    async (_name, hook, status) => {
      const isAudioConfigured = vi.fn(async () => {
        if (status instanceof Error) {
          throw status;
        }
        return status;
      });
      const result =
        hook === "transcribeAudio"
          ? { transcribeAudio: vi.fn(async () => ({ text: "from provider" })) }
          : {
              transcribeAudioWithContext: vi.fn(async () => ({
                ok: true as const,
                value: { text: "from provider" },
              })),
            };
      const run = await runAudio({
        cfg: { models: { providers: remoteProviders } },
        activeModel,
        providerRegistry: registry({
          openai: {
            defaultModels: { audio: "transcription-default" },
            isAudioConfigured,
            ...result,
          },
        }),
      });
      expect(run.outputs).toMatchObject([{ text: "from provider" }]);
      expect(Object.values(result)[0]).toHaveBeenCalledOnce();
      expect(isAudioConfigured).not.toHaveBeenCalled();
    },
  );
});

describe("runCapability provider options", () => {
  it("keeps per-file Deepgram model and language choices ahead of configured options", async () => {
    const transcribeAudio = vi.fn<NonNullable<MediaUnderstandingProvider["transcribeAudio"]>>();
    transcribeAudio.mockResolvedValue({ text: "ok" });
    await runAudio({
      cfg: mediaConfig({
        audio: {
          providerOptions: {
            deepgram: {
              model: "nova-2",
              language: "fr",
              language_hint: "en",
              detectLanguage: true,
            },
          },
        },
        models: [{ provider: "deepgram", model: "nova-3", capabilities: ["audio"] }],
      }),
      providerRegistry: registry({ deepgram: { transcribeAudio } }),
      request: { language: "en-GB", modelOverride: { provider: "deepgram", model: "nova-3" } },
    });
    expect(transcribeAudio.mock.calls[0]?.[0]).toMatchObject({
      model: "nova-3",
      language: "en-GB",
      query: undefined,
    });
  });

  it("uses the proxy bearer and keeps the per-file Deepgram model and language", async () => {
    resolveAuth.mockResolvedValueOnce({ source: "fixture", mode: "api-key" });
    const transcribeAudio = vi.fn<NonNullable<MediaUnderstandingProvider["transcribeAudio"]>>();
    transcribeAudio.mockResolvedValue({ text: "ok" });
    await runAudio({
      cfg: mediaConfig({
        audio: {
          headers: { Authorization: "Bearer fixture-default" },
          providerOptions: { deepgram: { model: "nova-2", language: "fr", detectLanguage: true } },
        },
        models: [
          {
            provider: "deepgram",
            model: "nova-3",
            capabilities: ["audio"],
            baseUrl: "https://proxy.example/v1",
            headers: { authorization: "Bearer fixture-proxy" },
            request: { auth: { mode: "authorization-bearer", token: "fixture-proxy" } },
          },
        ],
      }),
      providerRegistry: registry({ deepgram: { transcribeAudio } }),
      request: { language: "en-GB", modelOverride: { provider: "deepgram", model: "nova-3" } },
    });
    expect(transcribeAudio.mock.calls[0]?.[0]).toMatchObject({
      model: "nova-3",
      language: "en-GB",
      query: undefined,
      request: { auth: { mode: "authorization-bearer", token: "fixture-proxy" } },
    });
  });

  it.each(["es", "auto"])("merges transport options for %s", async (language) => {
    const providerHeaders = { "X-Provider": "1", "X-Provider-Managed": "secretref-managed" };
    const configHeaders = {
      "X-Config": "2",
      "X-Config-Managed": "secretref-env:DEEPGRAM_HEADER_TOKEN",
    };
    const entryHeaders = { "X-Entry": "3", "X-Entry-Managed": "secretref-managed" };

    let seen: AudioTranscriptionRequest | undefined;
    const result = await runAudio({
      cfg: mediaConfig(
        {
          audio: {
            enabled: true,
            baseUrl: "https://config.example",
            headers: configHeaders,
            request: {
              headers: { "X-Config-Request": "cfg" },
              auth: { mode: "header", headerName: "x-config-auth", value: "cfg-secret" },
            },
            providerOptions: {
              deepgram: {
                language: "en",
                detectLanguage: false,
                smart_format: false,
                punctuate: true,
              },
            },
          },
          models: [
            {
              provider: "deepgram",
              model: "nova-3",
              capabilities: ["audio"],
              baseUrl: "https://entry.example",
              language,
              headers: entryHeaders,
              request: {
                headers: { "X-Entry-Request": "entry" },
                tls: { serverName: "deepgram.internal" },
              },
              providerOptions: {
                deepgram: {
                  ["__proto__"]: "ignored",
                  detect_language: true,
                  punctuate: false,
                  smartFormat: true,
                },
              },
            },
          ],
        },
        {
          deepgram: {
            baseUrl: "https://provider.example",
            apiKey: "test-key",
            headers: providerHeaders,
            models: [],
          },
        },
      ),
      providerRegistry: buildProviderRegistry({
        deepgram: {
          id: "deepgram",
          capabilities: ["audio"],
          transcribeAudio: async (request) => {
            seen = request;
            return { text: "ok", model: request.model };
          },
        },
      }),
    });
    expect(result.outputs).toMatchObject([{ text: "ok" }]);
    expect({
      baseUrl: seen?.baseUrl,
      language: seen?.language,
      headers: seen?.headers,
      query: seen?.query,
      request: seen?.request,
    }).toStrictEqual({
      baseUrl: "https://entry.example",
      language,
      headers: { ...providerHeaders, ...configHeaders, ...entryHeaders },
      query: {
        ...(language === "auto" ? { language: "en" } : {}),
        detect_language: true,
        punctuate: false,
        smart_format: true,
      },
      request: {
        headers: { "X-Config-Request": "cfg", "X-Entry-Request": "entry" },
        auth: { mode: "header", headerName: "x-config-auth", value: "cfg-secret" },
        tls: { serverName: "deepgram.internal" },
      },
    });
  });
});
