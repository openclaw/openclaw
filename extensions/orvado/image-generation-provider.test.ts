import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildOrvadoImageGenerationProvider } from "./image-generation-provider.js";

const { postJsonRequestMock, postMultipartRequestMock, resolveApiKeyForProviderMock } =
  getProviderHttpMocks();

installProviderHttpMockCleanup();

const PNG_HEADER = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);

function jsonImageResponse(payload: unknown) {
  return {
    response: Response.json(payload),
    release: vi.fn(async () => {}),
  };
}

describe("orvado image generation provider", () => {
  beforeEach(() => {
    resolveApiKeyForProviderMock.mockResolvedValue({ apiKey: "orvado-test-key" });
  });

  afterEach(() => {
    postMultipartRequestMock.mockReset();
  });

  it("declares GPT Image and Nano Banana models with generate and edit support", () => {
    const provider = buildOrvadoImageGenerationProvider();
    expect(provider).toMatchObject({
      id: "orvado",
      label: "Orvado",
      defaultModel: "gpt-image-2.6-sunburst",
      defaultTimeoutMs: 600_000,
      capabilities: {
        generate: {
          maxCount: 4,
          supportsSize: true,
          supportsAspectRatio: true,
          supportsResolution: true,
        },
        edit: { enabled: true, maxCount: 4, maxInputImages: 4 },
      },
    });
    expect(provider.models).toEqual(
      expect.arrayContaining([
        "gpt-image-2.6-sunburst",
        "gpt-image-2.6-flare",
        "gpt-image-2.5-sunburst",
        "gpt-image-2.5-flare",
        "nano-banana-3",
        "nano-banana-pro",
        "nano-banana-2.1",
        "nano-banana-2",
        "nano-banana-2-lite",
      ]),
    );
  });

  it("sends GPT Image generation requests with size and response_format=url", async () => {
    const response = jsonImageResponse({
      data: [{ b64_json: PNG_HEADER.toString("base64"), revised_prompt: "clean studio" }],
    });
    postJsonRequestMock.mockResolvedValueOnce(response);

    const result = await buildOrvadoImageGenerationProvider().generateImage({
      provider: "orvado",
      model: "gpt-image-2.6-sunburst",
      prompt: "minimal ceramic mug",
      count: 2,
      size: "2048x2048",
      cfg: {},
    });

    expect(postJsonRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://orvado.dev/v1/images/generations",
        body: {
          model: "gpt-image-2.6-sunburst",
          prompt: "minimal ceramic mug",
          n: 2,
          size: "2048x2048",
          response_format: "url",
        },
      }),
    );
    expect(result).toMatchObject({
      model: "gpt-image-2.6-sunburst",
      images: [
        {
          buffer: PNG_HEADER,
          mimeType: "image/png",
          fileName: "image-1.png",
          revisedPrompt: "clean studio",
        },
      ],
    });
    expect(response.release).toHaveBeenCalledOnce();
  });

  it("sends Nano Banana generation requests with aspect_ratio, lowercase resolution, and output_format", async () => {
    const response = jsonImageResponse({
      data: [{ b64_json: JPEG_HEADER.toString("base64") }],
    });
    postJsonRequestMock.mockResolvedValueOnce(response);

    const result = await buildOrvadoImageGenerationProvider().generateImage({
      provider: "orvado",
      model: "nano-banana-3",
      prompt: "perfume bottle on velvet",
      aspectRatio: "16:9",
      resolution: "2K",
      outputFormat: "png",
      cfg: {},
    });

    expect(postJsonRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://orvado.dev/v1/images/generations",
        body: {
          model: "nano-banana-3",
          prompt: "perfume bottle on velvet",
          n: 1,
          response_format: "url",
          aspect_ratio: "16:9",
          resolution: "2k",
          output_format: "png",
        },
      }),
    );
    expect(result.images).toMatchObject([{ buffer: JPEG_HEADER, mimeType: "image/jpeg" }]);
    expect(response.release).toHaveBeenCalledOnce();
  });

  it("sends image edits as multipart form data with image[] parts", async () => {
    const response = jsonImageResponse({
      data: [{ b64_json: PNG_HEADER.toString("base64") }],
    });
    postMultipartRequestMock.mockResolvedValueOnce(response);

    const result = await buildOrvadoImageGenerationProvider().generateImage({
      provider: "orvado",
      model: "nano-banana-2.1",
      prompt: "add warm sunset lighting",
      aspectRatio: "4:3",
      resolution: "1K",
      inputImages: [
        { buffer: Buffer.from("img-1"), mimeType: "image/png", fileName: "source-1.png" },
        { buffer: Buffer.from("img-2"), mimeType: "image/jpeg" },
      ],
      cfg: {},
    });

    expect(postMultipartRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "https://orvado.dev/v1/images/edits",
      }),
    );
    const call = postMultipartRequestMock.mock.calls[0]?.[0];
    const form =
      typeof call === "object" && call !== null && "body" in call ? call.body : undefined;
    expect(form).toBeInstanceOf(FormData);
    if (form instanceof FormData) {
      expect(form.get("model")).toBe("nano-banana-2.1");
      expect(form.get("prompt")).toBe("add warm sunset lighting");
      expect(form.get("response_format")).toBe("url");
      expect(form.get("aspect_ratio")).toBe("4:3");
      expect(form.get("resolution")).toBe("1k");
      expect(form.getAll("image[]")).toHaveLength(2);
    }
    expect(result.images).toMatchObject([{ buffer: PNG_HEADER, mimeType: "image/png" }]);
    expect(response.release).toHaveBeenCalledOnce();
  });

  it("rejects more than four reference images before making network calls", async () => {
    const images = Array.from({ length: 5 }, (_, index) => ({
      buffer: Buffer.from(`img-${index}`),
      mimeType: "image/png",
    }));

    await expect(
      buildOrvadoImageGenerationProvider().generateImage({
        provider: "orvado",
        model: "gpt-image-2.6-sunburst",
        prompt: "combine references",
        inputImages: images,
        cfg: {},
      }),
    ).rejects.toThrow("supports up to 4 reference images");
    expect(postMultipartRequestMock).not.toHaveBeenCalled();
  });
});
