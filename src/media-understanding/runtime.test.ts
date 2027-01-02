import { MAX_TIMER_TIMEOUT_MS } from "@openclaw/normalization-core/number-coercion";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MediaUnderstandingOutput } from "../../packages/media-understanding-common/src/types.js";
import type { OpenClawConfig } from "../config/types.js";
import type { ImageCompressionModelPolicy } from "../media/web-media.js";
import { createEmptyPluginRegistry } from "../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  restoreActivePluginRegistrySnapshot,
  setActivePluginRegistry,
} from "../plugins/runtime.js";
import { withPluginRuntimeGatewayRequestScope } from "../plugins/runtime/gateway-request-scope.js";
import type { MediaUnderstandingProvider } from "./provider-types.js";
import {
  createAudioInputBudgetReader,
  describeVideoFile,
  describeImageFile,
  describeImageFileWithModel,
  describePreparedImageWithModel,
  prepareImageDescriptionInput,
  extractStructuredWithModel,
  runMediaUnderstandingFile,
  transcribeAudioFile,
  resolveAudioInputBudget,
} from "./runtime.js";
import type { MediaAttachment } from "./types.js";

const mocks = vi.hoisted(() => {
  const cleanup = vi.fn(async () => {});
  const getBuffer = vi.fn(async () => ({
    buffer: Buffer.from("remote-image"),
    fileName: "photo.png",
    mime: "image/png",
    size: 12,
  }));
  return {
    buildProviderRegistry: vi.fn(() => new Map()),
    createMediaAttachmentCache: vi.fn(() => ({ cleanup, getBuffer })),
    normalizeMediaAttachments: vi.fn<() => MediaAttachment[]>(() => []),
    normalizeMediaProviderId: vi.fn((provider: string) => provider.trim().toLowerCase()),
    buildMediaUnderstandingRegistry: vi.fn(() => new Map()),
    getMediaUnderstandingProvider: vi.fn(),
    describeImageWithModel: vi.fn<typeof import("./image-runtime.js").describeImageWithModel>(
      async () => ({ text: "generic image ok", model: "vision" }),
    ),
    convertHeicToJpeg: vi.fn(async () => Buffer.from("jpeg-normalized")),
    resolveImageCompressionModelPolicy: vi.fn(
      async (): Promise<ImageCompressionModelPolicy> => ({}),
    ),
    runCapability: vi.fn(),
    cleanup,
    getBuffer,
  };
});

vi.mock("./runner.js", () => ({
  buildProviderRegistry: mocks.buildProviderRegistry,
  createMediaAttachmentCache: mocks.createMediaAttachmentCache,
  normalizeMediaAttachments: mocks.normalizeMediaAttachments,
  runCapability: mocks.runCapability,
}));

vi.mock("./provider-registry.js", () => ({
  normalizeMediaProviderId: mocks.normalizeMediaProviderId,
  buildMediaUnderstandingRegistry: mocks.buildMediaUnderstandingRegistry,
  getMediaUnderstandingProvider: mocks.getMediaUnderstandingProvider,
}));

vi.mock("./image-runtime.js", () => ({
  describeImageWithModel: mocks.describeImageWithModel,
}));

// mock-isolation: Keep image-model policy deterministic without provider runtime bootstrap.
vi.mock("../agents/image-compression-policy.js", () => ({
  resolveImageCompressionModelPolicy: mocks.resolveImageCompressionModelPolicy,
}));

vi.mock("../media/media-services.js", async () => {
  const actual = await vi.importActual<typeof import("../media/media-services.js")>(
    "../media/media-services.js",
  );
  return { ...actual, convertHeicToJpeg: mocks.convertHeicToJpeg };
});

function requireRunCapabilityRequest(): unknown {
  const [call] = mocks.runCapability.mock.calls;
  if (!call) {
    throw new Error("expected runCapability call");
  }
  return call[0];
}

const IMAGE_MODEL_DEFAULTS = {
  provider: "zai",
  model: "glm-4.6v",
  prompt: "Describe it",
  cfg: {},
  agentDir: "/tmp/agent",
};

describe("media-understanding runtime", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    mocks.buildProviderRegistry.mockReset();
    mocks.createMediaAttachmentCache.mockReset();
    mocks.createMediaAttachmentCache.mockReturnValue({
      cleanup: mocks.cleanup,
      getBuffer: mocks.getBuffer,
    });
    mocks.normalizeMediaAttachments.mockReset();
    mocks.normalizeMediaProviderId.mockReset();
    mocks.buildMediaUnderstandingRegistry.mockReset();
    mocks.getMediaUnderstandingProvider.mockReset();
    mocks.describeImageWithModel.mockReset();
    mocks.describeImageWithModel.mockResolvedValue({ text: "generic image ok", model: "vision" });
    mocks.convertHeicToJpeg.mockReset();
    mocks.convertHeicToJpeg.mockResolvedValue(Buffer.from("jpeg-normalized"));
    mocks.resolveImageCompressionModelPolicy.mockReset().mockResolvedValue({});
    mocks.runCapability.mockReset();
    mocks.cleanup.mockReset();
    mocks.cleanup.mockResolvedValue(undefined);
    mocks.getBuffer.mockReset();
    mocks.getBuffer.mockResolvedValue({
      buffer: Buffer.from("remote-image"),
      fileName: "photo.png",
      mime: "image/png",
      size: 12,
    });
  });

  it("returns disabled state without loading providers", async () => {
    mocks.normalizeMediaAttachments.mockReturnValue([
      { index: 0, path: "/tmp/sample.jpg", mime: "image/jpeg" },
    ]);

    await expect(
      runMediaUnderstandingFile({
        capability: "image",
        filePath: "/tmp/sample.jpg",
        mime: "image/jpeg",
        cfg: { tools: { media: { image: { enabled: false } } } } as OpenClawConfig,
        agentDir: "/tmp/agent",
      }),
    ).resolves.toEqual({
      text: undefined,
      provider: undefined,
      model: undefined,
      output: undefined,
      decision: {
        capability: "image",
        outcome: "disabled",
        attachments: [],
        attachmentDispositions: { 0: { kind: "capability-disabled" } },
        attachmentProcessing: { 0: "omitted" },
        nativeVisionActive: false,
      },
    });

    expect(mocks.buildProviderRegistry).not.toHaveBeenCalled();
    expect(mocks.runCapability).not.toHaveBeenCalled();
  });

  it.each([
    ["audio", transcribeAudioFile],
    ["video", describeVideoFile],
  ] as const)("refuses canceled %s before preparing media", async (_kind, describeFile) => {
    const signal = AbortSignal.abort(new Error("Media request interrupted"));
    const execution = { signal, assertCurrent: () => signal.throwIfAborted() };
    await expect(describeFile({ filePath: "/tmp/media", cfg: {} }, execution)).rejects.toBe(
      signal.reason,
    );
    expect(mocks.createMediaAttachmentCache).not.toHaveBeenCalled();
    expect(mocks.runCapability).not.toHaveBeenCalled();
  });

  it("passes media scope context through file media understanding requests", async () => {
    const output: MediaUnderstandingOutput = {
      kind: "image.description",
      attachmentIndex: 0,
      provider: "vision-plugin",
      model: "vision-v1",
      text: "image ok",
    };
    mocks.normalizeMediaAttachments.mockReturnValue([
      { index: 0, path: "/tmp/sample.jpg", mime: "image/jpeg" },
    ]);
    mocks.runCapability.mockResolvedValue({
      outputs: [output],
    });

    await describeImageFile({
      filePath: "/tmp/sample.jpg",
      mime: "image/jpeg",
      cfg: {} as OpenClawConfig,
      scopeContext: {
        sessionKey: "agent:main:telegram:dm:123",
        channel: "telegram",
        chatType: "private",
      },
    });

    expect(mocks.normalizeMediaAttachments).toHaveBeenCalledWith({
      media: [{ path: "/tmp/sample.jpg", contentType: "image/jpeg" }],
      SessionKey: "agent:main:telegram:dm:123",
      Provider: "telegram",
      Surface: "telegram",
      ChatType: "private",
    });
    expect(requireRunCapabilityRequest()).toMatchObject({
      ctx: {
        SessionKey: "agent:main:telegram:dm:123",
        Surface: "telegram",
        ChatType: "private",
      },
    });
  });

  it.each([
    ["video", "/tmp/sample.mp4", "video/mp4", describeVideoFile],
    ["audio", "/tmp/sample.ogg", "audio/ogg", transcribeAudioFile],
  ] as const)("passes %s workspaceDir", async (capability, filePath, mime, runFile) => {
    mocks.runCapability.mockResolvedValue({
      outputs: [],
      decision: { capability, outcome: "skipped", attachments: [] },
    });
    mocks.normalizeMediaAttachments.mockReturnValue([{ index: 0, path: filePath, mime }]);

    await runFile({
      filePath,
      mime,
      cfg: {} as OpenClawConfig,
      agentDir: "/tmp/agent",
      workspaceDir: "/tmp/workspace",
    });

    expect(requireRunCapabilityRequest()).toMatchObject({
      capability,
      agentDir: "/tmp/agent",
      workspaceDir: "/tmp/workspace",
    });
  });

  it("passes per-request image prompts into media understanding config", async () => {
    const media = [{ index: 0, url: "https://example.com/photo.png", mime: "image/png" }];
    const providerRegistry = new Map();
    const cache = { cleanup: mocks.cleanup, getBuffer: mocks.getBuffer };
    const output: MediaUnderstandingOutput = {
      kind: "image.description",
      attachmentIndex: 0,
      provider: "vision-plugin",
      model: "vision-v1",
      text: "button count ok",
    };
    mocks.buildProviderRegistry.mockReturnValue(providerRegistry);
    mocks.createMediaAttachmentCache.mockReturnValue(cache);
    mocks.normalizeMediaAttachments.mockReturnValue(media);
    mocks.runCapability.mockImplementation(
      async ({
        providerRegistry: resolve,
      }: {
        providerRegistry: () => typeof providerRegistry;
      }) => {
        expect(mocks.buildProviderRegistry).not.toHaveBeenCalled();
        expect(resolve()).toBe(providerRegistry);
        expect(resolve()).toBe(providerRegistry);
        return { outputs: [output] };
      },
    );

    const cfg = {
      agents: { entries: { worker: { agentDir: "/tmp/worker-agent" } } },
      tools: {
        media: {
          image: {
            prompt: "default image prompt",
          },
        },
      },
    } as OpenClawConfig;

    await describeImageFile({
      filePath: "https://example.com/photo.png",
      mediaUrl: "https://example.com/photo.png",
      mime: "image/png",
      cfg,
      agentId: "worker",
      prompt: "Count visible buttons",
      timeoutMs: 90_000,
    });

    expect(mocks.runCapability).toHaveBeenCalledOnce();
    expect(mocks.buildProviderRegistry).toHaveBeenCalledExactlyOnceWith(undefined, cfg);
    expect(mocks.normalizeMediaAttachments).toHaveBeenCalledWith({
      media: [{ url: "https://example.com/photo.png", contentType: "image/png" }],
    });
    expect(requireRunCapabilityRequest()).toMatchObject({
      capability: "image",
      cfg,
      request: { prompt: "Count visible buttons", timeoutMs: 90_000 },
      ctx: {
        media: [{ url: "https://example.com/photo.png", contentType: "image/png" }],
      },
      attachments: cache,
      media,
      agentId: "worker",
      agentDir: "/tmp/worker-agent",
      config: {
        prompt: "Count visible buttons",
      },
      activeModel: undefined,
    });
  });

  it.each([
    {
      name: "HEIF sequence",
      mime: "image/heif-sequence",
      bytes: Buffer.from("00000018667479706d736631000000000000000000000000", "hex"),
    },
  ])(
    "normalizes local $name explicit image descriptions before provider execution",
    async (testCase) => {
      mocks.getBuffer.mockResolvedValue({
        buffer: testCase.bytes,
        fileName: "sample.bin",
        mime: testCase.mime,
        size: testCase.bytes.length,
      });

      await describeImageFileWithModel({
        ...IMAGE_MODEL_DEFAULTS,
        filePath: "/tmp/sample.bin",
        mime: testCase.mime,
        cfg: { agents: { entries: { worker: { agentDir: "/tmp/worker-agent" } } } },
        agentId: "worker",
        agentDir: undefined,
      });

      expect(mocks.convertHeicToJpeg).toHaveBeenCalledWith(testCase.bytes);
      expect(mocks.describeImageWithModel).toHaveBeenCalledWith(
        expect.objectContaining({
          buffer: Buffer.from("jpeg-normalized"),
          fileName: "sample.bin",
          mime: "image/jpeg",
          agentId: "worker",
          agentDir: "/tmp/worker-agent",
        }),
      );
    },
  );

  it("enforces the selected model byte cap after preparing a remote image", async () => {
    mocks.normalizeMediaAttachments.mockReturnValue([
      { index: 0, url: "https://httpbin.org/image/png", mime: "image/png" },
    ]);
    mocks.buildProviderRegistry.mockReturnValue(
      new Map([["zai", { id: "zai", capabilities: ["image"] }]]),
    );
    mocks.getBuffer.mockResolvedValue({
      buffer: Buffer.from("remote-png"),
      fileName: "png",
      mime: "image/png",
      size: 10,
    });
    mocks.resolveImageCompressionModelPolicy.mockResolvedValueOnce({ maxBytes: 8 });

    await expect(
      describeImageFileWithModel({
        ...IMAGE_MODEL_DEFAULTS,
        filePath: "https://httpbin.org/image/png",
        timeoutMs: 45_000,
      }),
    ).rejects.toMatchObject({ name: "ImageOptimizationLimitError", maxBytes: 8 });

    expect(mocks.normalizeMediaAttachments).toHaveBeenCalledWith({
      media: [{ url: "https://httpbin.org/image/png", contentType: "image/*" }],
    });
    expect(mocks.createMediaAttachmentCache).toHaveBeenCalledWith(
      [{ index: 0, url: "https://httpbin.org/image/png", mime: "image/png" }],
      { localPathRoots: undefined, ssrfPolicy: undefined },
    );
    expect(mocks.getBuffer).toHaveBeenCalledWith({
      attachmentIndex: 0,
      maxBytes: 10 * 1024 * 1024,
      timeoutMs: 45_000,
    });
    expect(mocks.describeImageWithModel).not.toHaveBeenCalled();
    expect(mocks.cleanup).toHaveBeenCalledOnce();
  });

  it.each([false, true])("pins image headers and profiles (separate: %s)", async (separate) => {
    const profiles = { profile: "ollama:vision", preferredProfile: "ollama:backup" };
    const baseUrl = separate ? "http://selected.test" : "http://default.test";
    await describeImageFileWithModel({
      ...IMAGE_MODEL_DEFAULTS,
      filePath: "/tmp/photo.png",
      cfg: {
        tools: {
          media: {
            image: {
              baseUrl: "http://default.test",
              headers: { Authorization: "default" },
              request: { headers: { "X-Default-Only": "private" } },
            },
            models: [
              { provider: "other", model: "selected", capabilities: ["image"] },
              {
                provider: "ollama",
                model: "selected",
                capabilities: ["image"],
                baseUrl,
                headers: { "X-Vision": "selected", authorization: "old" },
                request: { headers: { Authorization: "selected" } },
                ...profiles,
              },
            ],
          },
        },
      },
      provider: "ollama",
      model: "selected",
    });
    expect(mocks.describeImageWithModel).toHaveBeenCalledWith(
      expect.objectContaining({
        requestEndpoint: {
          baseUrl,
          headers: {
            ...(separate ? {} : { "X-Default-Only": "private" }),
            "X-Vision": "selected",
            Authorization: "selected",
          },
        },
        ...profiles,
      }),
    );
  });

  it.each([
    [90, 45, undefined, 90_000],
    [undefined, 90, undefined, 90_000],
    [10, 20, 1_234, 1_234],
    [undefined, undefined, undefined, 60_000],
  ])(
    "honors pinned image timeout precedence (%s, %s, %s)",
    async (entry, image, request, expected) => {
      await describeImageFileWithModel({
        ...IMAGE_MODEL_DEFAULTS,
        filePath: "/tmp/photo.png",
        timeoutMs: request,
        cfg: {
          tools: {
            media: {
              image: { timeoutSeconds: image },
              models: [
                {
                  provider: "zai",
                  model: "glm-4.6v",
                  capabilities: ["image"],
                  timeoutSeconds: entry,
                },
              ],
            },
          },
        },
      });
      expect(mocks.describeImageWithModel).toHaveBeenCalledWith(
        expect.objectContaining({ timeoutMs: expected }),
      );
    },
  );

  it.each([
    ["entry prompt", "image prompt", undefined, "entry prompt Respond in at most 500 characters."],
    [undefined, "image prompt", undefined, "image prompt Respond in at most 500 characters."],
    ["entry prompt", "image prompt", "request prompt", "request prompt"],
    [undefined, undefined, undefined, "Describe the image. Respond in at most 500 characters."],
  ])(
    "honors pinned image prompt precedence (%s, %s, %s)",
    async (entry, image, request, expected) => {
      await describeImageFileWithModel({
        ...IMAGE_MODEL_DEFAULTS,
        filePath: "/tmp/photo.png",
        prompt: request,
        cfg: {
          tools: {
            media: {
              image: { prompt: image },
              models: [
                { provider: "zai", model: "glm-4.6v", capabilities: ["image"], prompt: entry },
              ],
            },
          },
        },
      });
      expect(mocks.describeImageWithModel).toHaveBeenCalledWith(
        expect.objectContaining({ prompt: expected }),
      );
    },
  );

  it("applies the pinned image entry's input and output limits", async () => {
    const mib = 1024 * 1024;
    const buffer = Buffer.alloc(12 * mib);
    const prefix = "r".repeat(79);
    mocks.describeImageWithModel.mockResolvedValue({ text: ` ${prefix}🦞tail `, model: "vision" });
    mocks.getBuffer.mockResolvedValue({
      buffer,
      fileName: "large.png",
      mime: "image/png",
      size: buffer.length,
    });

    const result = await describeImageFileWithModel({
      ...IMAGE_MODEL_DEFAULTS,
      filePath: "/tmp/large.png",
      cfg: {
        tools: {
          media: {
            image: { maxBytes: 10 * mib, maxChars: 160 },
            models: [
              { provider: "zai", model: "other", capabilities: ["image"], maxBytes: 8 * mib },
              {
                provider: "zai",
                model: "glm-4.6v",
                capabilities: ["image"],
                maxBytes: 20 * mib,
                maxChars: 80,
              },
            ],
          },
        },
      },
    });

    expect(mocks.getBuffer).toHaveBeenCalledWith(expect.objectContaining({ maxBytes: 20 * mib }));
    expect(mocks.describeImageWithModel.mock.calls[0]?.[0].buffer).toBe(buffer);
    expect(result).toEqual({ text: prefix, model: "vision" });
  });

  it("checks image candidate limits without requiring an unavailable fallback", async () => {
    vi.stubEnv("OPENCLAW_DISABLE_BUNDLED_PLUGINS", "1");
    const source = Buffer.alloc(24);
    mocks.getBuffer.mockResolvedValue({
      buffer: source,
      fileName: "photo.heic",
      mime: "image/heic",
      size: source.length,
    });
    const pinned = { provider: "zai", model: "glm-4.6v" };
    const fallback = { provider: "zai", model: "other" };
    const unavailable = { provider: "ollama", model: "gemma4:latest" };
    const cfg = {
      tools: {
        media: {
          image: { maxBytes: 8 },
          models: [
            { ...pinned, capabilities: ["image" as const], maxBytes: 16 },
            { ...fallback, capabilities: ["image" as const], maxBytes: 32 },
            { ...unavailable, model: "gemma4", capabilities: ["image" as const] },
          ],
        },
      },
    };
    const image = await prepareImageDescriptionInput({
      filePath: "/tmp/photo.heic",
      cfg,
      modelCandidates: [pinned, fallback, unavailable],
    });

    expect(mocks.getBuffer).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ maxBytes: 32 }),
    );
    expect(image.buffer).toEqual(Buffer.from("jpeg-normalized"));
    await expect(
      describePreparedImageWithModel({ ...IMAGE_MODEL_DEFAULTS, ...pinned, cfg, image }),
    ).rejects.toThrow("Attachment 1 exceeds the size limit of 16 bytes.");
    expect(mocks.describeImageWithModel).not.toHaveBeenCalled();
    await describePreparedImageWithModel({ ...IMAGE_MODEL_DEFAULTS, ...fallback, cfg, image });
    expect(mocks.describeImageWithModel).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ model: fallback.model, buffer: image.buffer }),
    );
  });

  it("caps explicit image description timeouts before fetch and provider execution", async () => {
    mocks.normalizeMediaAttachments.mockReturnValue([
      { index: 0, url: "https://example.com/photo.png", mime: "image/png" },
    ]);

    await describeImageFileWithModel({
      ...IMAGE_MODEL_DEFAULTS,
      filePath: "https://example.com/photo.png",
      mediaUrl: "https://example.com/photo.png",
      timeoutMs: Number.MAX_SAFE_INTEGER,
    });

    expect(mocks.getBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: MAX_TIMER_TIMEOUT_MS }),
    );
    expect(mocks.describeImageWithModel).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: MAX_TIMER_TIMEOUT_MS }),
    );
  });

  it("cancels an admitted explicit image provider request", async () => {
    const controller = new AbortController();
    const reason = new DOMException("interrupted", "AbortError");
    mocks.describeImageWithModel.mockImplementationOnce(async (request) => {
      controller.abort(reason);
      request.signal?.throwIfAborted();
      return { text: "late result", model: "vision" };
    });
    await expect(
      describePreparedImageWithModel(
        {
          ...IMAGE_MODEL_DEFAULTS,
          image: { buffer: Buffer.from("image"), fileName: "image.png" },
        },
        { signal: controller.signal, assertCurrent: () => controller.signal.throwIfAborted() },
      ),
    ).rejects.toBe(reason);
  });

  it("caps explicit structured extraction timeouts before provider execution", async () => {
    const extractStructured = vi.fn<NonNullable<MediaUnderstandingProvider["extractStructured"]>>(
      async () => ({
        text: "{}",
        parsed: {},
        model: "vision-json",
        provider: "vision-plugin",
        contentType: "json" as const,
      }),
    );
    mocks.getMediaUnderstandingProvider.mockReturnValue({ id: "vision-plugin", extractStructured });

    await extractStructuredWithModel({
      input: [
        {
          type: "image",
          buffer: Buffer.from("image-bytes"),
          fileName: "fact.png",
          mime: "image/png",
        },
      ],
      instructions: "Return JSON.",
      provider: "vision-plugin",
      model: "vision-json",
      timeoutMs: Number.MAX_SAFE_INTEGER,
      cfg: {} as OpenClawConfig,
    });

    expect(extractStructured).toHaveBeenCalledWith(
      expect.objectContaining({ timeoutMs: MAX_TIMER_TIMEOUT_MS }),
    );
  });

  it("rejects text-only structured extraction before provider lookup", async () => {
    await expect(
      extractStructuredWithModel({
        input: [{ type: "text", text: "Extract the fact." }],
        instructions: "Return JSON.",
        provider: "vision-plugin",
        model: "vision-json",
        cfg: {} as OpenClawConfig,
      }),
    ).rejects.toThrow("Structured extraction requires at least one image input.");

    expect(mocks.buildMediaUnderstandingRegistry).not.toHaveBeenCalled();
    expect(mocks.getMediaUnderstandingProvider).not.toHaveBeenCalled();
  });

  it("fails clearly when a provider lacks structured extraction", async () => {
    const providerRegistry = new Map();
    mocks.buildMediaUnderstandingRegistry.mockReturnValue(providerRegistry);
    mocks.getMediaUnderstandingProvider.mockReturnValue({ id: "vision-plugin" });

    await expect(
      extractStructuredWithModel({
        input: [
          {
            type: "image",
            buffer: Buffer.from("image-bytes"),
            fileName: "fact.png",
            mime: "image/png",
          },
        ],
        instructions: "Return JSON.",
        provider: "vision-plugin",
        model: "vision-json",
        cfg: {} as OpenClawConfig,
      }),
    ).rejects.toThrow("Provider does not support structured extraction: vision-plugin");
  });

  it("surfaces the underlying provider failure when media understanding fails", async () => {
    mocks.normalizeMediaAttachments.mockReturnValue([
      { index: 0, path: "/tmp/sample.ogg", mime: "audio/ogg" },
    ]);
    mocks.runCapability.mockResolvedValue({
      outputs: [],
      decision: {
        capability: "audio",
        outcome: "failed",
        attachments: [
          {
            attachmentIndex: 0,
            attempts: [
              {
                type: "provider",
                provider: "openai",
                model: "gpt-4o-mini-transcribe",
                outcome: "failed",
                reason: "Error: Audio transcription response missing text",
              },
            ],
          },
        ],
      },
    });

    await expect(
      runMediaUnderstandingFile({
        capability: "audio",
        filePath: "/tmp/sample.ogg",
        mime: "audio/ogg",
        cfg: {} as OpenClawConfig,
        agentDir: "/tmp/agent",
      }),
    ).rejects.toThrow("Audio transcription response missing text");

    expect(mocks.cleanup).toHaveBeenCalledTimes(1);
  });
});

describe("media-understanding audio input budget", () => {
  afterEach(() => {
    mocks.buildProviderRegistry.mockReset();
    mocks.runCapability.mockReset();
  });

  it.each([
    {
      name: "automatic input override",
      cfg: { tools: { media: { audio: { maxBytes: 4096 } } } },
      maxBytes: 4096,
    },
    {
      name: "local CLI inheriting audio input limit",
      cfg: {
        tools: {
          media: {
            audio: { maxBytes: 4096 },
            models: [{ type: "cli", command: "fixture-asr", capabilities: ["audio"] }],
          },
        },
      },
      maxBytes: 4096,
    },
  ] satisfies Array<{ name: string; cfg: OpenClawConfig; maxBytes: number }>)(
    "prepares the existing transcription input budget for $name",
    async ({ cfg, maxBytes }) => {
      mocks.buildProviderRegistry.mockReturnValue(
        new Map([["registered-audio", { capabilities: ["audio"] }]]),
      );
      await expect(resolveAudioInputBudget({ cfg })).resolves.toEqual({ enabled: true, maxBytes });
      expect(mocks.runCapability).not.toHaveBeenCalled();
    },
  );

  it("refreshes inferred upload limits when the active or request-scoped provider registry changes", () => {
    const cfg: OpenClawConfig = {
      tools: {
        media: { audio: { maxBytes: 4096 }, models: [{ provider: "example", maxBytes: 8192 }] },
      },
    };
    const previous = captureActivePluginRegistrySnapshot();
    try {
      mocks.buildProviderRegistry.mockReturnValue(new Map());
      const readBudget = createAudioInputBudgetReader(() => cfg);
      expect(readBudget()).toEqual({ enabled: true, maxBytes: 4096 });
      const audioProvider = new Map([["example", { capabilities: ["audio"] }]]);
      mocks.buildProviderRegistry.mockReturnValue(audioProvider);
      setActivePluginRegistry(createEmptyPluginRegistry());
      expect(readBudget()).toEqual({ enabled: true, maxBytes: 8192 });
      mocks.buildProviderRegistry.mockReturnValue(new Map());
      withPluginRuntimeGatewayRequestScope(
        { pluginRegistry: createEmptyPluginRegistry(), isWebchatConnect: () => false },
        () => expect(readBudget()).toEqual({ enabled: true, maxBytes: 4096 }),
      );
      mocks.buildProviderRegistry.mockReturnValue(audioProvider);
      expect(readBudget()).toEqual({ enabled: true, maxBytes: 8192 });
    } finally {
      restoreActivePluginRegistrySnapshot(previous);
    }
  });

  it("does not load providers to prepare disabled audio input", async () => {
    await expect(
      resolveAudioInputBudget({ cfg: { tools: { media: { audio: { enabled: false } } } } }),
    ).resolves.toEqual({ enabled: false });
    expect(mocks.buildProviderRegistry).not.toHaveBeenCalled();
  });
});
