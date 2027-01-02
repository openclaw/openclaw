import { expectDefined } from "@openclaw/normalization-core/expect";
import { describe, expect, it, vi } from "vitest";
import type { AuthProfileStore } from "../agents/auth-profiles/types.js";
import { resolveApiKeyForProviderCore } from "../agents/model-auth.js";
import type { OpenClawConfig } from "../config/types.js";
import type { ModelDefinitionConfig, ModelProviderConfig } from "../config/types.models.js";
import type { MediaUnderstandingModelConfig } from "../config/types.tools.js";
import { mediaModels } from "./media-config.test-support.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";
import { runMediaFixture } from "./runner-case.test-support.js";
import { createMediaAttachmentCache, normalizeMediaAttachments } from "./runner.attachments.js";
import { runCapability } from "./runner.js";
import { withVideoFixture } from "./runner.test-utils.js";

const nativeModel = { provider: "lmstudio", model: "video-model" };
const handoff = "handed-to-native-vision";
type RunParams = Parameters<typeof runCapability>[0];

vi.mock("../media/channel-inbound-roots.js", () => ({
  resolveChannelInboundAttachmentRoots: () => undefined,
}));

vi.mock("../plugins/capability-provider-runtime.js", async () => {
  const { createEmptyCapabilityProviderMockModule } = await import("./runner.test-mocks.js");
  return createEmptyCapabilityProviderMockModule();
});

vi.mock("../agents/model-auth.js", async () => {
  const { createAvailableModelAuthMockModule } = await import("./runner.test-mocks.js");
  return createAvailableModelAuthMockModule();
});

function videoConfig(models?: MediaUnderstandingModelConfig[]): OpenClawConfig {
  return {
    models: {
      providers: {
        moonshot: { baseUrl: "https://video.example/v1", apiKey: "test-key", models: [] },
      },
    },
    tools: { media: { models, video: { enabled: true } } },
  };
}

function nativeVideoConfig(
  input: ModelDefinitionConfig["input"] = ["text", "video"],
  api: ModelProviderConfig["api"] = "openai-completions",
): OpenClawConfig {
  return {
    models: mediaModels("lmstudio", "video-model", input, {
      api,
      baseUrl: "http://127.0.0.1:1234/v1",
    }),
  };
}

function runVideo(
  provider: MediaUnderstandingProvider,
  cfg: OpenClawConfig,
  activeModel?: RunParams["activeModel"],
  request?: RunParams["request"],
) {
  return runMediaFixture("video", "openclaw-video", {
    cfg,
    providerRegistry: new Map([[provider.id, provider]]),
    activeModel,
    request,
  });
}

async function runNativeVideo(ctx: RunParams["ctx"]) {
  const media = normalizeMediaAttachments(ctx);
  const cache = createMediaAttachmentCache(media);
  try {
    return await runCapability({
      capability: "video",
      cfg: nativeVideoConfig(),
      ctx,
      attachments: cache,
      media,
      providerRegistry: new Map(),
      activeModel: nativeModel,
    });
  } finally {
    await cache.cleanup();
  }
}

describe("runCapability video", () => {
  it.each<
    [string | undefined, "unrelated" | "matching" | "billing", "primary" | "backup", string?]
  >([
    [undefined, "unrelated", "primary"],
    [" gemini-2.5-flash ", "unrelated", "primary"],
    [undefined, "matching", "backup"],
    [" gemini-2.5-flash ", "matching", "backup"],
    [undefined, "billing", "backup"],
    ["gemini-3-flash-preview", "matching", "backup", "gemini-3-flash"],
    ["gemini-3-flash-preview", "unrelated", "primary", "gemini-3-flash"],
  ])(
    "video account: model=%s, limit=%s, key=%s, override=%s",
    async (model, limit, expected, override) => {
      const realAuth =
        await vi.importActual<typeof import("../agents/model-auth.js")>("../agents/model-auth.js");
      const videoModel = model?.trim() ?? "gemini-3-flash-preview";
      const until = Date.now() + 60_000;
      const store: AuthProfileStore = {
        version: 1,
        profiles: {
          "google:primary": { type: "api_key", provider: "google", key: "primary" },
          "google:backup": { type: "api_key", provider: "google", key: "backup" },
        },
        usageStats: {
          "google:primary":
            limit === "billing"
              ? { disabledReason: "billing", disabledUntil: until }
              : {
                  cooldownReason: "rate_limit",
                  cooldownModel: limit === "matching" ? videoModel : "gemini-2.5-pro",
                  cooldownUntil: until,
                },
        },
      };
      const describeVideo = vi.fn(async () => ({ text: "A red video." }));
      await vi.mocked(resolveApiKeyForProviderCore).withImplementation(
        (params) => realAuth.resolveApiKeyForProviderCore({ ...params, store }),
        async () => {
          const result = await runVideo(
            {
              id: "google",
              capabilities: ["video"],
              defaultModels: { video: "gemini-3-flash-preview" },
              describeVideo,
            },
            {
              auth: { order: { google: ["google:primary", "google:backup"] } },
              tools: {
                media: { models: [{ provider: "google", model }], video: { enabled: true } },
              },
            },
            undefined,
            override ? { modelOverride: { provider: "google", model: override } } : undefined,
          );
          expect(result.outputs[0]?.text).toBe("A red video.");
          expect(describeVideo).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              apiKey: expected,
              model: override ?? videoModel,
            }),
          );
        },
      );
    },
  );

  it.each<[string, OpenClawConfig, string, ModelProviderConfig["api"]?]>([
    ["configured video", nativeVideoConfig(), handoff],
    ["text-only model", nativeVideoConfig(["text"]), "no-model"],
    ["another API", nativeVideoConfig(["text", "video"], "openai-responses"), "no-model"],
    ["prepared completions", nativeVideoConfig(), handoff, "openai-completions"],
    ["prepared responses", nativeVideoConfig(), "no-model", "openai-responses"],
  ])("native video handoff: %s", async (_name, cfg, kind, api) => {
    if (api) {
      delete expectDefined(cfg.models?.providers?.lmstudio, "provider").api;
    }
    const result = await runVideo({ id: "lmstudio" }, cfg, {
      ...nativeModel,
      ...(api ? { api } : {}),
    });
    expect(result.outputs).toEqual([]);
    expect(result.decision.attachmentDispositions).toEqual({ 0: { kind } });
  });

  it("hands off every local video despite the default understanding attachment limit", async () => {
    await withVideoFixture("openclaw-video-first", async (first) => {
      await withVideoFixture("openclaw-video-second", async (second) => {
        const ctx = { media: [...first.ctx.media, ...second.ctx.media] };
        const result = await runNativeVideo(ctx);
        expect(result.decision.attachmentDispositions).toEqual({
          0: { kind: handoff },
          1: { kind: handoff },
        });
      });
    });
  });

  it("does not claim native handoff for a remote video URL", async () => {
    const result = await runNativeVideo({
      media: [{ url: "https://cdn.example.test/video.mp4", contentType: "video/mp4" }],
    });
    expect(result.decision.attachmentDispositions).toEqual({
      0: { kind: "failed", reason: "remote-url video is not natively deliverable" },
    });
  });

  it.each([
    ["request", "entry", "section", "request"],
    [undefined, "entry", "section", "entry Respond in at most 80 characters."],
    [undefined, undefined, "section", "section Respond in at most 80 characters."],
    [undefined, undefined, undefined, "Describe the video. Respond in at most 80 characters."],
  ])(
    "resolves video prompts in request, entry, section order: %#",
    async (request, entry, section, expected) => {
      const cfg = videoConfig(
        entry ? [{ provider: "moonshot", model: "kimi-k2.5", prompt: entry }] : undefined,
      );
      const describeVideo = vi.fn(async () => ({ text: "v".repeat(81), model: "kimi-k2.5" }));
      const provider: MediaUnderstandingProvider = {
        id: "moonshot",
        capabilities: ["video"],
        describeVideo,
      };
      const result = await runMediaFixture("video", "video-prompt", {
        cfg,
        config: { enabled: true, prompt: section, maxChars: 80 },
        providerRegistry: new Map([[provider.id, provider]]),
        activeModel: { provider: "moonshot" },
        request: { prompt: request },
      });
      expect(describeVideo).toHaveBeenCalledWith(expect.objectContaining({ prompt: expected }));
      expect(result.outputs[0]?.text).toBe("v".repeat(80));
    },
  );

  const prefix = "v".repeat(79);
  const text = `${prefix}${String.fromCodePoint(0x1f600)}tail`;
  it.each([
    [
      "moonshot",
      videoConfig([{ provider: "moonshot", model: "kimi-k2.5", maxChars: 80 }]),
      undefined,
      "kimi-k2.5",
      prefix,
    ],
    ["moonshot", videoConfig(), { provider: "moonshot" }, undefined, text],
    [
      "qwen",
      videoConfig([
        {
          provider: "qwen",
          model: "qwen/qwen3.6-plus",
          baseUrl: "https://custom.example.test/v1",
        },
      ]),
      undefined,
      "qwen/qwen3.6-plus",
      text,
    ],
  ] as const)(
    "resolves video models and output limits: %#",
    async (provider, cfg, activeModel, model, expectedText) => {
      let seenModel: string | undefined;
      const result = await runVideo(
        {
          id: provider,
          capabilities: ["video"],
          describeVideo: async (req) => {
            seenModel = req.model;
            return { text, model: req.model ?? "provider-default" };
          },
        },
        cfg,
        activeModel,
      );
      expect(result.decision.outcome).toBe("success");
      expect(result.outputs[0]).toMatchObject({
        provider,
        model: model ?? "provider-default",
        text: expectedText,
      });
      expect(seenModel).toBe(model);
    },
  );
});
