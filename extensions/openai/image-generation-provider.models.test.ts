import "openclaw/plugin-sdk/image-generation";
import "openclaw/plugin-sdk/media-generation-runtime";
import "openclaw/plugin-sdk/provider-http";
import { expectDefined } from "@openclaw/normalization-core";
import { generateImage } from "openclaw/plugin-sdk/image-generation-runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenAIImageGenerationProvider } from "./image-generation-provider.js";

const { postJsonRequest, postMultipartRequest } = vi.hoisted(() => ({
  postJsonRequest: vi.fn(),
  postMultipartRequest: vi.fn(),
}));
vi.mock("openclaw/plugin-sdk/provider-auth-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-auth-runtime")>()),
  resolveApiKeyForProvider: async () => ({ apiKey: "image-fixture-key", mode: "api-key" }),
}));
vi.mock("openclaw/plugin-sdk/provider-http", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-http")>()),
  postJsonRequest,
  postMultipartRequest,
}));

function createImageProvider(configured: boolean) {
  return buildOpenAIImageGenerationProvider({
    ensureAuthProfileStoreAsync: async () => ({ version: 1, profiles: {} }),
    listProfilesForProvider: () => [],
    isProviderApiKeyConfiguredAsync: async () => configured,
  });
}

const provider = createImageProvider(true);
const runtimeDeps = { getProvider: () => provider, listProviders: () => [provider] };

function mockGeneratedPngResponse(quality?: string) {
  const result = {
    response: Response.json({ data: [{ b64_json: "cG5nLWJ5dGVz" }], quality }),
    release: async () => {},
  };
  postJsonRequest.mockResolvedValue(result);
  postMultipartRequest.mockResolvedValue(result);
}
beforeEach(() => {
  postJsonRequest.mockReset();
  postMultipartRequest.mockReset();
});

it("keeps model auth scoped to each registration on concurrent first use", async () => {
  const checks = [true, false].map((configured) => {
    const isConfigured = expectDefined(
      createImageProvider(configured).isConfiguredAsync,
      "OpenAI image configuration hook",
    );
    return isConfigured({});
  });
  expect(await Promise.all(checks)).toEqual([true, false]);
});

describe("OpenAI GPT Image 2.6 models", () => {
  it.each(["gpt-image-2.6-sunburst", "gpt-image-2.6-flare"])(
    "lists %s and forwards its flexible size, xhigh quality and transparent background",
    async (model) => {
      expect(provider.models).toContain(model);
      mockGeneratedPngResponse("xhigh");

      const result = await generateImage(
        {
          cfg: {},
          modelOverride: `openai/${model}`,
          prompt: "A transparent poster",
          size: "1536x864",
          quality: "xhigh",
          outputFormat: "png",
          background: "transparent",
        },
        runtimeDeps,
      );

      const request = postJsonRequest.mock.calls[0]?.[0];
      expect(request?.url).toBe("https://api.openai.com/v1/images/generations");
      expect(request?.body).toMatchObject({
        model,
        size: "1536x864",
        quality: "xhigh",
        output_format: "png",
        background: "transparent",
      });
      expect(result.ignoredOverrides).toEqual([]);
      expect(result.images[0]?.metadata).toEqual({ quality: "xhigh" });
    },
  );

  it("sends edits with automatic size and max quality", async () => {
    mockGeneratedPngResponse();

    await generateImage(
      {
        cfg: {},
        modelOverride: "openai/gpt-image-2.6-sunburst",
        prompt: "Keep the layout and recolor the sign",
        size: "auto",
        quality: "max",
        inputImages: [{ buffer: Buffer.from("reference"), mimeType: "image/png" }],
      },
      runtimeDeps,
    );

    const request = postMultipartRequest.mock.calls[0]?.[0];
    expect(request?.url).toBe("https://api.openai.com/v1/images/edits");
    const body = request?.body as FormData;
    expect(body.get("model")).toBe("gpt-image-2.6-sunburst");
    expect(body.get("size")).toBe("auto");
    expect(body.get("quality")).toBe("max");
  });
});

describe("direct OpenAI image token usage", () => {
  type Request = Parameters<typeof provider.generateImage>[0];
  const generateDirectImage = (overrides: Partial<Request> = {}) =>
    provider.generateImage({
      provider: "openai",
      model: "gpt-image-1",
      prompt: "Account for image tokens",
      cfg: {},
      ...overrides,
    });

  function mockPngUsageResponse(usage?: Record<string, unknown>) {
    const result = {
      response: Response.json({ data: [{ b64_json: "cG5nLWJ5dGVz" }], usage }),
      release: async () => {},
    };
    postJsonRequest.mockResolvedValue(result);
    postMultipartRequest.mockResolvedValue(result);
  }

  it.each([false, true])("preserves image usage and size metadata (edit=%s)", async (edit) => {
    const usage = {
      input_tokens: 0,
      output_tokens: 92,
      total_tokens: 92,
      input_tokens_details: { text_tokens: 0, image_tokens: 0 },
      output_tokens_details: { text_tokens: 0, image_tokens: 92 },
    };
    mockPngUsageResponse(usage);
    const result = await generateDirectImage({
      model: "gpt-image-1",
      size: "2048x1152",
      ...(edit
        ? { inputImages: [{ buffer: Buffer.from("reference"), mimeType: "image/png" }] }
        : {}),
    });
    expect(result.metadata).toEqual({
      requestedSize: "2048x1152",
      normalizedSize: "1536x1024",
      usage,
    });
    expect(edit ? postMultipartRequest : postJsonRequest).toHaveBeenCalledOnce();
  });

  it("keeps only valid documented image token counters", async () => {
    mockPngUsageResponse({
      input_tokens: -1,
      output_tokens: 1.5,
      total_tokens: Number.MAX_SAFE_INTEGER + 1,
      input_tokens_details: { text_tokens: 0, image_tokens: 9, cached_tokens: 3 },
      output_tokens_details: { text_tokens: "4", image_tokens: null },
      provider_metadata: "unsupported",
    });
    const result = await generateDirectImage();
    expect(result.metadata).toEqual({
      usage: { input_tokens_details: { text_tokens: 0, image_tokens: 9 } },
    });
  });
});
