import {
  generateImage as runImage,
  type GenerateImageParams,
} from "openclaw/plugin-sdk/image-generation-runtime";
import {
  ProviderHttpError,
  resolveProviderHttpRequestConfigWithOriginTrust,
} from "openclaw/plugin-sdk/provider-http";
import {
  getProviderHttpMocks,
  installProviderHttpMockCleanup,
  requireFirstPostJsonRecordRequest,
} from "openclaw/plugin-sdk/provider-http-test-mocks";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildOpenRouterImageGenerationProvider } from "./image-generation-provider.js";

const { postJsonRequestMock, resolveApiKeyForProviderMock, resolveProviderHttpRequestConfigMock } =
  getProviderHttpMocks();

installProviderHttpMockCleanup();

const postRequest = () => requireFirstPostJsonRecordRequest(postJsonRequestMock, "image request");

function requireHeaders(value: unknown): Headers {
  if (!(value instanceof Headers)) {
    throw new Error("expected OpenRouter image request headers");
  }
  return value;
}

function customConfig(request?: ModelProviderConfig["request"]) {
  const openrouter = {
    baseUrl: "https://custom.openrouter.test/api/v1",
    models: [],
    ...(request ? { request } : {}),
  };
  return { models: { providers: { openrouter } } };
}

type ImageRequest = Parameters<
  ReturnType<typeof buildOpenRouterImageGenerationProvider>["generateImage"]
>[0];
function generateImage(overrides: Partial<ImageRequest> = {}) {
  const provider = buildOpenRouterImageGenerationProvider();
  if (!provider.defaultModel) {
    throw new Error("expected an OpenRouter default image model");
  }
  return provider.generateImage({
    provider: "openrouter",
    model: provider.defaultModel,
    prompt: "draw a sticker",
    cfg: {},
    ...overrides,
  });
}

function respond(body: unknown) {
  const response = jsonResponse(body);
  postJsonRequestMock.mockResolvedValue(response);
  return response.release;
}

function jsonResponse(body: unknown) {
  return { response: Response.json(body), release: vi.fn(async () => {}) };
}

function respondWithChat(message: Record<string, unknown>) {
  return respond({ choices: [{ message }] });
}

describe("openrouter image generation provider", () => {
  beforeEach(() => {
    resolveApiKeyForProviderMock.mockResolvedValue({ apiKey: "openrouter-key" });
  });

  function imageRuntime() {
    const provider = buildOpenRouterImageGenerationProvider();
    provider.isConfiguredAsync = async () => true;
    return (params: Partial<GenerateImageParams>) =>
      runImage(
        { cfg: {}, prompt: "draw a sticker", ...params },
        {
          listProviders: () => [provider],
          getProvider: (id) => (id === provider.id ? provider : undefined),
          log: { warn() {} },
        },
      );
  }

  it("keeps the stable default across endpoint changes with a retained provider", async () => {
    const run = imageRuntime();
    const model = "google/gemini-3.1-flash-image";
    for (const hosted of [true, false, true]) {
      postJsonRequestMock.mockClear();
      if (hosted) {
        respond({ data: [{ b64_json: "cG5n" }] });
      } else {
        respondWithChat({ images: [{ imageUrl: { url: "data:image/png;base64,cG5n" } }] });
      }
      const result = await run({ cfg: hosted ? {} : customConfig() });
      expect(result.model).toBe(model);
      expect(postRequest()).toMatchObject({
        url: hosted
          ? "https://openrouter.ai/api/v1/images"
          : "https://custom.openrouter.test/api/v1/chat/completions",
        body: { model },
      });
    }
  });

  it("preserves explicit preview selections on custom endpoints", async () => {
    const model = "google/gemini-3.1-flash-image-preview";
    respondWithChat({ images: [{ imageUrl: { url: "data:image/png;base64,cG5n" } }] });
    await imageRuntime()({ cfg: customConfig(), modelOverride: `openrouter/${model}` });
    expect(postRequest()).toMatchObject({ body: { model } });
  });

  function savedImage(primary: string, fallbacks: string[] = []) {
    return { cfg: { agents: { defaults: { mediaModels: { image: { primary, fallbacks } } } } } };
  }

  it.each([
    {
      selection: "override",
      params: { modelOverride: "google/gemini-3.1-flash-image-preview" },
      expected: "google/gemini-3.1-flash-image",
    },
    {
      selection: "saved primary",
      params: savedImage("google/gemini-3-pro-image-preview"),
      expected: "google/gemini-3-pro-image",
    },
    {
      selection: "saved fallback",
      params: savedImage("missing/image", ["google/gemini-3-pro-image-preview"]),
      expected: "google/gemini-3-pro-image",
    },
    {
      selection: "qualified primary",
      params: savedImage("openrouter/google/gemini-3.1-flash-image-preview"),
      expected: "google/gemini-3.1-flash-image",
    },
  ])("routes a hosted preview $selection to its stable model", async ({ params, expected }) => {
    respond({ data: [{ b64_json: "cG5n" }] });
    const result = await imageRuntime()(params);
    expect(result).toMatchObject({ provider: "openrouter", model: expected });
    expect(postRequest()).toMatchObject({ body: { model: expected } });
  });

  it.each(["google/gemini-3.1-flash-image", "google/gemini-3-pro-image"])(
    "keeps the saved %s preview pin unchanged across route upgrades",
    async (stableId) => {
      const preview = `${stableId}-preview`;
      const saved = savedImage(`openrouter/${preview}`).cfg;
      const stored = JSON.stringify(saved);
      const run = imageRuntime();
      for (const custom of [true, false]) {
        postJsonRequestMock.mockClear();
        if (custom) {
          respondWithChat({ images: [{ imageUrl: { url: "data:image/png;base64,cG5n" } }] });
        } else {
          respond({ data: [{ b64_json: "cG5n" }] });
        }
        const cfg = { ...structuredClone(saved), ...(custom ? customConfig() : {}) };
        const result = await run({ cfg, autoProviderFallback: false });
        const expected = custom ? preview : stableId;
        expect(result).toMatchObject({ provider: "openrouter", model: expected });
        expect(postRequest()).toMatchObject({ body: { model: expected } });
        expect(JSON.stringify({ agents: cfg.agents })).toBe(stored);
      }
    },
  );

  it("attempts a hosted alias and its stable fallback only once", async () => {
    const model = "openrouter/google/gemini-3.1-flash-image";
    postJsonRequestMock.mockRejectedValue(new Error("temporary failure"));
    await expect(imageRuntime()(savedImage(`${model}-preview`, [model]))).rejects.toThrow(
      "temporary failure",
    );
    expect(postJsonRequestMock).toHaveBeenCalledOnce();
  });

  const stable = "google/gemini-3.1-flash-image";
  const missing = `The model '${stable}' does not exist.`;
  const proxy = "x".repeat(800);
  it.each([
    { edit: false, payload: { error: { message: missing } } },
    { edit: true, payload: { error: { message: missing, code: 404 } } },
    { edit: false, payload: { message: missing, code: 404 } },
    { edit: true, payload: { message: missing, code: 404 } },
    { edit: false, payload: { error: { message: missing, code: "404" } } },
    { edit: true, payload: { error: { message: missing, type: "invalid_request_error" } } },
    { edit: false, payload: { message: missing, type: "invalid_request_error" } },
    { edit: true, payload: { message: missing, code: "404", type: "invalid_request_error" } },
    { edit: false, payload: { proxy, error: { message: missing, code: "404" } } },
    { edit: true, payload: { proxy, error: { message: missing, type: "invalid_request_error" } } },
    { edit: false, payload: { detail: missing } },
    { edit: true, payload: { detail: missing, proxy } },
    { edit: false, payload: missing },
    { edit: true, payload: missing },
    { edit: false, payload: { error: { code: "model_not_found", message: missing } } },
    {
      edit: false,
      payload: {
        error: { code: "model_not_found", message: `The model '${stable}' is unavailable.` },
      },
    },
    {
      edit: true,
      payload: {
        error: { code: "model_not_found", message: `The model '${stable}' is unavailable.` },
      },
    },
    { edit: true, payload: { error: { code: "model_not_found", message: "Model not found" } } },
  ])("recovers a preview-only custom default (case %#, edit=$edit)", async ({ edit, payload }) => {
    postJsonRequestMock.mockResolvedValueOnce({
      response:
        typeof payload === "string"
          ? new Response(payload, { status: 404 })
          : Response.json(payload, { status: 404 }),
      release: vi.fn(async () => {}),
    });
    respondWithChat({ images: [{ imageUrl: { url: "data:image/png;base64,cG5n" } }] });
    const result = await imageRuntime()({
      cfg: customConfig(),
      inputImages: edit ? [{ buffer: Buffer.from("png"), mimeType: "image/png" }] : undefined,
    });
    expect(result.images[0]?.buffer).toEqual(Buffer.from("png"));
    expect(result.model).toBe(`${stable}-preview`);
    expect(postJsonRequestMock.mock.calls).toMatchObject([
      [{ body: { model: stable } }],
      [{ body: { model: `${stable}-preview` } }],
    ]);
  });

  it.each([false, true])(
    "recovers an automatic CLI fallback but keeps saved and explicit Flash pins strict (edit=%s)",
    async (edit) => {
      const run = imageRuntime();
      const pin = `openrouter/${stable}`;
      const inputImages = edit
        ? [{ buffer: Buffer.from("png"), mimeType: "image/png" }]
        : undefined;
      for (const selection of ["automatic", "primary", "fallback", "override"]) {
        postJsonRequestMock.mockClear();
        postJsonRequestMock.mockResolvedValueOnce({
          response: Response.json(
            { error: { code: "model_not_found", message: missing } },
            { status: 404 },
          ),
          release: vi.fn(async () => {}),
        });
        respondWithChat({ images: [{ imageUrl: { url: "data:image/png;base64,cG5n" } }] });
        const saved = savedImage(
          selection === "primary" ? pin : "missing/image",
          selection === "fallback" ? [pin] : [],
        );
        const result = run({
          cfg: { ...customConfig(), ...saved.cfg },
          inputImages,
          modelOverride: selection === "override" ? pin : undefined,
        });
        if (selection === "automatic") {
          const recovered = await result;
          expect(recovered.model).toBe(`${stable}-preview`);
          expect(recovered.images[0]?.buffer).toEqual(Buffer.from("png"));
          expect(postJsonRequestMock.mock.calls).toMatchObject([
            [{ body: { model: stable } }],
            [{ body: { model: `${stable}-preview` } }],
          ]);
        } else {
          await expect(result).rejects.toThrow("does not exist");
          expect(postJsonRequestMock).toHaveBeenCalledOnce();
          expect(postRequest()).toMatchObject({ body: { model: stable } });
        }
      }
    },
  );

  it.each([false, true])(
    "keeps a structured rejection naming another model terminal (edit=%s)",
    async (edit) => {
      postJsonRequestMock.mockResolvedValueOnce({
        response: Response.json(
          { error: { code: "model_not_found", message: "The model 'other' does not exist." } },
          { status: 404 },
        ),
        release: vi.fn(async () => {}),
      });
      respondWithChat({ images: [{ imageUrl: { url: "data:image/png;base64,cG5n" } }] });
      await expect(
        imageRuntime()({
          cfg: customConfig(),
          inputImages: edit ? [{ buffer: Buffer.from("png"), mimeType: "image/png" }] : undefined,
        }),
      ).rejects.toThrow("other");
      expect(postJsonRequestMock).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { error: { code: "model_not_found", message: "The model 'other' is unavailable." } },
    {
      error: {
        code: "model_not_found",
        message: `The model '${stable}' is unavailable. Access denied.`,
      },
    },
    { error: { code: "permission_denied", message: `The model '${stable}' is unavailable.` } },
    { error: { message: missing, code: "permission_denied" } },
    { error: { message: missing, type: "permission_error" } },
    { error: { message: missing, type: "authentication_error" } },
    { proxy, detail: missing, code: 403 },
    { proxy, detail: missing, code: "permission_denied" },
    { proxy, detail: "The model 'other' does not exist." },
    { proxy, detail: "Route not found", metadata: missing },
    "Route not found",
    "The model 'other' does not exist.",
    `${missing} Access denied.`,
  ])("does not retry an unrelated rejection or denial (case %#)", async (payload) => {
    postJsonRequestMock.mockResolvedValueOnce({
      response:
        typeof payload === "string"
          ? new Response(payload, { status: 404 })
          : Response.json(payload, { status: 404 }),
      release: vi.fn(async () => {}),
    });
    await expect(imageRuntime()({ cfg: customConfig() })).rejects.toThrow("404");
    expect(postJsonRequestMock).toHaveBeenCalledOnce();
  });

  it.each([
    "Route not found",
    "The model 'other' does not exist.",
    "The model 'google/gemini-3.1-flash-image-preview' does not exist.",
  ])("does not retry an unrelated HTTP 404: %s", async (message) => {
    postJsonRequestMock.mockResolvedValueOnce({
      response: Response.json({ error: { message } }, { status: 404 }),
      release: vi.fn(async () => {}),
    });
    await expect(imageRuntime()({ cfg: customConfig() })).rejects.toThrow("404");
    expect(postJsonRequestMock).toHaveBeenCalledOnce();
  });

  it.each([
    { name: "generic 404", code: undefined, cfg: customConfig() },
    { name: "hosted", code: "model_not_found", cfg: {} },
    {
      name: "saved pin",
      code: "model_not_found",
      cfg: { ...customConfig(), ...savedImage("openrouter/google/gemini-3.1-flash-image").cfg },
    },
  ])("does not retry a $name with preview", async ({ cfg, code }) => {
    postJsonRequestMock.mockRejectedValue(
      new ProviderHttpError("model unavailable", { status: 404, code }),
    );
    await expect(imageRuntime()({ cfg })).rejects.toThrow("model unavailable");
    expect(postJsonRequestMock).toHaveBeenCalledOnce();
  });

  it("leaves an explicit Google selection with the registered Google provider", async () => {
    const google = {
      id: "google",
      capabilities: { generate: {}, edit: { enabled: false } },
      generateImage: async () => ({
        images: [{ buffer: Buffer.from("png"), mimeType: "image/png", fileName: "image.png" }],
      }),
    };
    const providers = [buildOpenRouterImageGenerationProvider(), google];
    const result = await runImage(
      { cfg: {}, prompt: "draw a sticker", modelOverride: "google/gemini-3-pro-image-preview" },
      {
        listProviders: () => providers,
        getProvider: (id) => providers.find((provider) => provider.id === id),
      },
    );
    expect(result).toMatchObject({ provider: "google", model: "gemini-3-pro-image-preview" });
    expect(postJsonRequestMock).not.toHaveBeenCalled();
  });

  it.each([
    { name: "without references", inputImages: undefined, content: "draw a sticker" },
    {
      name: "with ordered references",
      inputImages: [
        { buffer: Buffer.from("first-reference"), mimeType: "image/png" },
        { buffer: Buffer.from("second-reference"), mimeType: "image/jpeg" },
      ],
      content: [
        { type: "text", text: "draw a sticker" },
        { type: "image_url", image_url: { url: "data:image/png;base64,Zmlyc3QtcmVmZXJlbmNl" } },
        {
          type: "image_url",
          image_url: { url: "data:image/jpeg;base64,c2Vjb25kLXJlZmVyZW5jZQ==" },
        },
      ],
    },
  ])("preserves custom-base chat-completion requests $name", async ({ inputImages, content }) => {
    const response = jsonResponse({
      choices: [
        { message: { images: [{ imageUrl: { url: "data:image/png;base64,cG5nLW9uZQ==" } }] } },
      ],
    });
    postJsonRequestMock.mockImplementationOnce((request) => {
      expect(request).toMatchObject({ body: { model: "google/gemini-3.1-flash-image" } });
      return response;
    });
    const result = await generateImage({
      aspectRatio: "16:9",
      resolution: "2K",
      count: 2,
      timeoutMs: 12_345,
      ssrfPolicy: { allowRfc2544BenchmarkRange: true },
      cfg: customConfig(),
      inputImages,
    });

    const request = postRequest();
    const headers = requireHeaders(request.headers);
    expect(Object.fromEntries(headers.entries())).toEqual({
      authorization: "Bearer openrouter-key",
    });
    expect(request).toEqual({
      url: "https://custom.openrouter.test/api/v1/chat/completions",
      headers,
      body: {
        model: "google/gemini-3.1-flash-image",
        messages: [{ role: "user", content }],
        modalities: ["image", "text"],
        n: 2,
        image_config: { aspect_ratio: "16:9", image_size: "2K" },
      },
      timeoutMs: 12_345,
      fetchFn: fetch,
      allowPrivateNetwork: false,
      ssrfPolicy: { allowRfc2544BenchmarkRange: true },
      dispatcherPolicy: undefined,
    });
    expect(result.images[0]).toMatchObject({
      buffer: Buffer.from("png-one"),
      mimeType: "image/png",
    });
    expect(response.release).toHaveBeenCalledOnce();
  });

  it.each([
    { model: "", expected: "google/gemini-3.1-flash-image" },
    { model: "google/gemini-3-pro-image-preview", expected: "google/gemini-3-pro-image-preview" },
    { model: "google/gemini-3.1-flash-image", expected: "google/gemini-3.1-flash-image" },
  ])("uses the custom endpoint selection for model '$model'", async ({ model, expected }) => {
    respondWithChat({ images: [{ imageUrl: { url: "data:image/png;base64,cG5n" } }] });

    const result = await generateImage({ cfg: customConfig(), model });

    expect(postRequest()).toMatchObject({
      url: "https://custom.openrouter.test/api/v1/chat/completions",
      body: { model: expected },
    });
    expect(result.model).toBe(expected);
  });

  it("applies configured image request transport without weakening private-network policy", async () => {
    const requestPolicy = {
      allowPrivateNetwork: true,
      headers: { "X-OpenRouter-Trace": "image-trace" },
      auth: { mode: "authorization-bearer" as const, token: "override-image-token" },
      proxy: { mode: "explicit-proxy" as const, url: "http://proxy.example.test:8443" },
      tls: { ca: "synthetic-provider-ca", serverName: "provider.example.test" },
    };
    const dispatcherPolicy = { mode: "explicit-proxy" as const, proxyUrl: requestPolicy.proxy.url };
    resolveProviderHttpRequestConfigMock.mockImplementationOnce((params) => {
      const result = resolveProviderHttpRequestConfigWithOriginTrust(params);
      return { ...result, dispatcherPolicy: result.dispatcherPolicy };
    });
    const release = respondWithChat({
      images: [{ image_url: { url: "data:image/png;base64,cG5n" } }],
    });

    const result = await generateImage({ cfg: customConfig(requestPolicy) });

    const request = postRequest();
    const headers = requireHeaders(request.headers);
    expect(headers.get("authorization")).toBe("Bearer override-image-token");
    expect(headers.get("x-openrouter-trace")).toBe("image-trace");
    expect(request).toMatchObject({
      url: "https://custom.openrouter.test/api/v1/chat/completions",
      allowPrivateNetwork: false,
      dispatcherPolicy,
    });
    expect(result.images[0]?.buffer).toEqual(Buffer.from("png"));
    expect(release).toHaveBeenCalledOnce();
  });

  it("offers stable Gemini models and sends Flash by default without references", async () => {
    const release = respond({ data: [{ b64_json: "cG5nLW9uZQ==" }] });
    const provider = buildOpenRouterImageGenerationProvider();
    expect(provider.models).toEqual(
      expect.arrayContaining(["google/gemini-3.1-flash-image", "google/gemini-3-pro-image"]),
    );

    await generateImage();

    expect(postJsonRequestMock).toHaveBeenCalledOnce();
    expect(postRequest()).toMatchObject({
      url: "https://openrouter.ai/api/v1/images",
      body: { model: "google/gemini-3.1-flash-image", prompt: "draw a sticker", n: 1 },
    });
    expect(release).toHaveBeenCalledOnce();
  });

  it("sends canonical reference images as input_references", async () => {
    respond({ data: [{ b64_json: "d2VicC1vbmU=", media_type: "image/webp" }] });

    const result = await generateImage({
      inputImages: [{ buffer: Buffer.from("source-image"), mimeType: "image/png" }],
      aspectRatio: "16:9",
      resolution: "2K",
    });

    const request = postRequest();
    expect(request.url).toBe("https://openrouter.ai/api/v1/images");
    expect(request.body).toMatchObject({
      model: "google/gemini-3.1-flash-image",
      aspect_ratio: "16:9",
      resolution: "2K",
    });
    expect((request.body as Record<string, unknown>).input_references).toEqual([
      {
        type: "image_url",
        image_url: {
          url: `data:image/png;base64,${Buffer.from("source-image").toString("base64")}`,
        },
      },
    ]);
    expect(result.images[0]).toMatchObject({
      buffer: Buffer.from("webp-one"),
      mimeType: "image/webp",
    });
  });

  it("forwards aspect ratio but not resolution for non-Gemini canonical requests", async () => {
    respond({ data: [{ b64_json: "cG5nLW9uZQ==" }] });

    await generateImage({
      model: "bytedance-seed/seedream-5-5",
      inputImages: [{ buffer: Buffer.from("source-image"), mimeType: "image/png" }],
      aspectRatio: "16:9",
      resolution: "4K",
    });

    const request = postRequest();
    expect(request.url).toBe("https://openrouter.ai/api/v1/images");
    expect(request.body).toEqual({
      model: "bytedance-seed/seedream-5-5",
      prompt: "draw a sticker",
      n: 1,
      aspect_ratio: "16:9",
      input_references: [
        {
          type: "image_url",
          image_url: {
            url: `data:image/png;base64,${Buffer.from("source-image").toString("base64")}`,
          },
        },
      ],
    });
  });

  it.each([
    { name: "without references", inputImages: undefined, inputReferences: undefined },
    {
      name: "with ordered references",
      inputImages: [
        { buffer: Buffer.from("first-reference"), mimeType: "image/png" },
        { buffer: Buffer.from("second-reference"), mimeType: "image/jpeg" },
      ],
      inputReferences: [
        { type: "image_url", image_url: { url: "data:image/png;base64,Zmlyc3QtcmVmZXJlbmNl" } },
        {
          type: "image_url",
          image_url: { url: "data:image/jpeg;base64,c2Vjb25kLXJlZmVyZW5jZQ==" },
        },
      ],
    },
  ])(
    "fans out canonical batches $name into single-image requests",
    async ({ inputImages, inputReferences }) => {
      const model = "openai/gpt-5.4-image-2";
      postJsonRequestMock
        .mockResolvedValueOnce(jsonResponse({ data: [{ b64_json: "cG5nLW9uZQ==" }] }))
        .mockResolvedValueOnce(jsonResponse({ data: [{ b64_json: "cG5nLXR3bw==" }] }));

      const result = await generateImage({
        model,
        prompt: "draw two stickers",
        count: 2,
        inputImages,
      });

      expect(postJsonRequestMock.mock.calls).toEqual(
        Array.from({ length: 2 }, () => [
          expect.objectContaining({
            url: "https://openrouter.ai/api/v1/images",
            body: {
              model,
              prompt: "draw two stickers",
              n: 1,
              ...(inputReferences ? { input_references: inputReferences } : {}),
            },
          }),
        ]),
      );
      expect(result.images.map((image) => image.buffer.toString())).toEqual(["png-one", "png-two"]);
    },
  );

  it("fails a canonical batch when any request fails", async () => {
    postJsonRequestMock
      .mockResolvedValueOnce(jsonResponse({ data: [{ b64_json: "cG5nLW9uZQ==" }] }))
      .mockRejectedValueOnce(new Error("upstream capacity"));

    await expect(generateImage({ prompt: "draw two stickers", count: 2 })).rejects.toThrow(
      "upstream capacity",
    );
  });

  it("wraps wrong-shape successful dedicated image responses", async () => {
    respond({ data: { b64_json: "bad-shape" } });

    await expect(generateImage()).rejects.toThrow("OpenRouter image generation response malformed");
  });

  it("extracts image fallbacks from string content and raw b64 parts", async () => {
    const png = Buffer.from("png-inline").toString("base64");
    const raw = Buffer.from("raw-inline").toString("base64");
    respond({
      choices: [
        { message: { content: `done data:image/png;base64,${png}` } },
        { message: { content: [{ b64_json: raw }] } },
        { message: { content: [{ inlineData: { data: raw, mimeType: "image/webp" } }] } },
        { message: { content: [{ inline_data: { data: raw, mime_type: "image/jpeg" } }] } },
      ],
    });

    const result = await generateImage({ cfg: customConfig() });

    expect(result.images.map((image) => [image.buffer.toString(), image.mimeType])).toEqual([
      ["png-inline", "image/png"],
      ["raw-inline", "image/png"],
      ["raw-inline", "image/webp"],
      ["raw-inline", "image/jpeg"],
    ]);
  });

  it("rejects invalid raw image parts in strict extraction mode", async () => {
    respondWithChat({ content: [{ b64_json: "not-base64!" }] });

    await expect(generateImage({ cfg: customConfig() })).rejects.toThrow(
      "OpenRouter image generation response malformed",
    );
  });
});
