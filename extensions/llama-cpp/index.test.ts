import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { json as readJson } from "node:stream/consumers";
import { expectDefined } from "@openclaw/normalization-core";
import type { StreamFn } from "openclaw/plugin-sdk/agent-core";
import {
  EMBEDDING_DEADLINE_CONTROL,
  type AcquireConfiguredProviderLocalService,
} from "openclaw/plugin-sdk/embedding-providers";
import { createAssistantMessageEventStream, type Model } from "openclaw/plugin-sdk/llm";
import type {
  OpenClawPluginApi,
  OpenClawPluginService,
  ProviderWrapStreamFnContext,
} from "openclaw/plugin-sdk/plugin-entry";
import { createTestPluginApi } from "openclaw/plugin-sdk/plugin-test-api";
import { createCapturedPluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import {
  buildOpenAICompletionsParams as buildParams,
  failTransportStream,
} from "openclaw/plugin-sdk/provider-transport-runtime";
import { LOCAL_SERVICE_RECONCILE_FETCH } from "openclaw/plugin-sdk/ssrf-runtime-internal";
import { useAutoCleanupTempDirTracker, withServer } from "openclaw/plugin-sdk/test-env";
import { makeAgentAssistantMessage } from "openclaw/plugin-sdk/test-fixtures";
import { withMockedPlatform } from "openclaw/plugin-sdk/test-node-mocks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryVersion: vi.fn(),
  discoverServer: vi.fn(),
  ensureModel: vi.fn(),
  hashFile: vi.fn(),
  ensureRuntime: vi.fn(),
  ensureChat: vi.fn(),
  prepareServer: vi.fn(),
  reconcileServer: vi.fn(),
  inspectRuntime: vi.fn(),
  genericCreate: vi.fn(),
  detectHardware: vi.fn(),
  startDirectIoProbe: vi.fn(),
}));

vi.mock("./src/hardware.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/hardware.js")>()),
  detectLlamaCppHardware: mocks.detectHardware,
}));
vi.mock("./src/llama-server-install.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/llama-server-install.js")>()),
  ensureLlamaServerInstalled: mocks.ensureRuntime,
  runServerCommand: mocks.queryVersion,
  sha256File: mocks.hashFile,
}));
vi.mock("openclaw/plugin-sdk/embedding-providers", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/embedding-providers")>()),
  getEmbeddingProvider: () => ({ create: mocks.genericCreate }),
}));
vi.mock("./src/managed-server.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/managed-server.js")>()),
  ensureLlamaCppModel: mocks.ensureModel,
  ensureManagedLlamaServerForChat: mocks.ensureChat,
  prepareManagedLlamaServer: mocks.prepareServer,
  reconcileManagedLlamaServer: mocks.reconcileServer,
}));
vi.mock("./src/managed-server-inspection.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/managed-server-inspection.js")>()),
  inspectLlamaServerRuntime: mocks.inspectRuntime,
}));
vi.mock("./src/external-server/discovery.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/external-server/discovery.js")>()),
  discoverLlamaServer: mocks.discoverServer,
}));
vi.mock("./src/direct-io-default.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./src/direct-io-default.js")>()),
  startDirectIoProbe: mocks.startDirectIoProbe,
}));

import llamaCppPlugin from "./index.js";
import {
  DEFAULT_LLAMA_CPP_EMBEDDING_CACHE_FILE as CACHE_FILE,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL as DEFAULT_MODEL,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_SHA256 as DEFAULT_SHA256,
  LLAMA_CPP_EMBEDDING_PROJECTOR,
  LLAMA_CPP_EMBEDDING_MEDIA_ID,
  DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
  LEGACY_LLAMA_CPP_EMBEDDING_MODEL,
  DEFAULT_LLAMA_CPP_MODEL_REVISION,
  DEFAULT_LLAMA_CPP_MODEL_URI,
  LLAMA_CPP_PROVIDER_ID as PROVIDER_ID,
  resolveLegacyLlamaCppModelCacheDir,
} from "./src/defaults.js";
import { llamaCppEmbeddingProviderAdapter } from "./src/embedding-provider.js";
import * as assets from "./src/llama-server-assets.js";
import * as modelCatalog from "./src/model-catalog.js";

const LOCAL_EMBEDDING_RUNTIME_FACTS = Symbol.for("openclaw.localEmbeddingRuntimeFacts");
const runtimeFacts = {
  buildInfo: "b10357 (689e227db)",
  endpoints: { health: "ready", metrics: "ready" },
};
const tempDirs = useAutoCleanupTempDirTracker(afterEach);
const { create: createEmbedding, resolveIndexIdentity } = llamaCppEmbeddingProviderAdapter;
let fixture: ReturnType<typeof createFixture>;

beforeEach(() => {
  fixture = createFixture();
  mocks.hashFile.mockReset();
  mocks.detectHardware.mockReset();
  mocks.discoverServer.mockReset();
  mocks.queryVersion.mockResolvedValue(
    `version: 0.1.0-dev (build ${assets.LLAMA_SERVER_BUILD}, commit ${assets.LLAMA_SERVER_COMMIT.slice(0, 9)})`,
  );
  mocks.ensureModel.mockResolvedValue("/models/model.gguf");
  mocks.hashFile.mockResolvedValue("a".repeat(64));
  mocks.ensureRuntime.mockResolvedValue({ command: "/runtime/llama-server" });
  mocks.ensureChat.mockResolvedValue(undefined);
  mocks.prepareServer.mockResolvedValue({});
  mocks.inspectRuntime.mockResolvedValue(runtimeFacts);
  mocks.genericCreate.mockResolvedValue(embeddingResult([0.6, 0.8], [[0.3, 0.4]]));
});

afterEach(() => vi.clearAllMocks());

function registerTextProvider() {
  const { api, providers } = createCapturedPluginRegistration({ id: PROVIDER_ID });
  llamaCppPlugin.register(api);
  return expectDefined(providers[0], "llama.cpp provider");
}

it.each([
  "Model is not cached at /models/chat.gguf.",
  "HTTP 500: Model is not cached at /models/chat.gguf. Run openclaw models auth login --provider llama-cpp --method local to download and verify the model.",
  "Connection refused",
])("leaves unrecognized errors to the host: %s", (errorMessage) => {
  const provider = registerTextProvider();
  expect(provider.classifyFailoverReason?.({ errorMessage })).toBeUndefined();
  expect(provider.formatUserFacingError?.({ errorMessage })).toBeUndefined();
});

it("starts the load mode probe with the signal that ends with its Gateway service", async () => {
  const services: OpenClawPluginService[] = [];
  llamaCppPlugin.register(
    createTestPluginApi({ registerService: (service) => services.push(service as never) }),
  );
  const probe = services.find(({ id }) => id === "llama-cpp-load-mode-probe");
  const { signal } = new AbortController();
  await withMockedPlatform("linux", () =>
    probe?.start({ config: fixture.config, scheduler: { signal } } as never),
  );
  await vi.waitFor(() =>
    expect(mocks.startDirectIoProbe).toHaveBeenCalledWith(fixture.providerConfig, signal),
  );
});

function createFixture() {
  const definition = {
    id: "gemma-4-e4b-it-q4_k_m",
    name: "Gemma 4 E4B",
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 8192,
    maxTokens: 2048,
    params: { modelPath: "/models/chat.gguf" },
  } satisfies ModelProviderConfig["models"][number];
  const model: Model = {
    ...definition,
    provider: PROVIDER_ID,
    api: "openai-completions",
    baseUrl: "http://127.0.0.1:19432/v1",
  };
  const providerConfig: ModelProviderConfig = {
    api: "openai-completions",
    apiKey: "llama-cpp-local",
    baseUrl: model.baseUrl,
    localService: {
      command: path.resolve("/runtime/llama-server"),
      args: ["--models-preset", "/runtime/models.ini"],
      healthUrl: "http://127.0.0.1:19432/health",
    },
    models: [definition],
  };
  const config = { models: { providers: { [PROVIDER_ID]: providerConfig } } };
  const options = { config, provider: "local", model: DEFAULT_MODEL };
  return { options, config, providerConfig, model };
}

function embeddingResult(vector: number[], batch: number[][]) {
  return {
    provider: {
      embed: async () => vector,
      embedBatch: async () => batch,
    },
  };
}

function wrapChat(
  hook: "wrapStreamFn" | "wrapSimpleCompletionStreamFn",
  config: ProviderWrapStreamFnContext["config"],
  model: Model,
  streamFn: StreamFn,
) {
  return expectDefined(
    registerTextProvider()[hook]?.({
      config,
      provider: PROVIDER_ID,
      modelId: model.id,
      model,
      streamFn,
      sourceApi: "openai-completions",
    }),
    "wrapped chat transport",
  );
}

function expectCall(mock: ReturnType<typeof vi.fn>, expected: Record<string, unknown>) {
  expect(mock).toHaveBeenCalledWith(expect.objectContaining(expected));
}

describe("llama.cpp provider plugin", () => {
  it("never discovers external models for a managed local service", async () => {
    const provider = registerTextProvider();
    const prepareDynamicModel = expectDefined(provider.prepareDynamicModel, "dynamic model hook");
    const { config, providerConfig } = fixture;
    await expect(
      prepareDynamicModel({
        config,
        provider: PROVIDER_ID,
        modelId: "gemma-4-e4b-it-q4_k_m",
        modelRegistry: {} as never,
        providerConfig,
      }),
    ).resolves.toBeUndefined();
    expect(mocks.discoverServer).not.toHaveBeenCalled();
  });

  it("uses the managed recipe source for size before the first stream", () => {
    const normalize = expectDefined(registerTextProvider().normalizeResolvedModel, "model hook");
    const { config, model, providerConfig } = fixture;
    const base = { provider: PROVIDER_ID, modelId: model.id, config };
    const selected = {
      ...model,
      compat: undefined,
      params: { modelPath: DEFAULT_LLAMA_CPP_MODEL_URI },
    };
    const configured = { ...base, model: selected, phase: "configured" as const };
    const count = () => normalize(configured)?.parameterCount;

    expect(count()).toBe(7_518_069_290);
    expect(selected).not.toHaveProperty("parameterCount");
    const pinnedDefault = `${DEFAULT_LLAMA_CPP_MODEL_URI}#${DEFAULT_LLAMA_CPP_MODEL_REVISION}`;
    selected.params.modelPath = pinnedDefault;
    expect(count()).toBe(7_518_069_290);
    expect(selected.params.modelPath).toBe(pinnedDefault);
    selected.params.modelPath = pinnedDefault.replace("hf:", "hf://");
    expect(count()).toBe(7_518_069_290);
    selected.params.modelPath = DEFAULT_LLAMA_CPP_MODEL_URI.replace("hf:", "hf://");
    expect(count()).toBeUndefined();
    expect(modelCatalog.resolveLlamaCppCatalogArtifact(pinnedDefault)).toBeUndefined();
    selected.params.modelPath = `${DEFAULT_LLAMA_CPP_MODEL_URI}#main`;
    expect(count()).toBeUndefined();
    selected.params.modelPath = `${DEFAULT_LLAMA_CPP_MODEL_URI}#${"0".repeat(40)}`;
    expect(count()).toBeUndefined();
    selected.params.modelPath = "/models/chat.gguf";
    expect(count()).toBeUndefined();
    selected.params.modelPath =
      "hf:unsloth/Qwen3.5-4B-GGUF/Qwen3.5-4B-Q4_K_M.gguf#e87f176479d0855a907a41277aca2f8ee7a09523";
    const pinned = selected.params.modelPath;
    for (const prefix of ["hf:", "hf://", "huggingface:", "huggingface://"]) {
      const uri = pinned.replace("hf:", prefix);
      selected.params.modelPath = uri;
      expect(count()).toBe(4_205_751_296);
      expect(selected.params.modelPath).toBe(uri);
    }
    selected.params.modelPath = pinned.replace(/#.*$/u, "");
    expect(count()).toBeUndefined();

    selected.params.modelPath = DEFAULT_LLAMA_CPP_MODEL_URI;
    expect(normalize({ ...base, model: selected })).toBeUndefined();
    for (const override of [
      { params: { parameterCount: 123 } },
      { api: "openai-responses" as const },
      { baseUrl: "http://127.0.0.1:9001/v1" },
      { parameterCount: 123 },
    ]) {
      expect(normalize({ ...configured, model: { ...selected, ...override } })).toBeUndefined();
    }
    const service = expectDefined(providerConfig.localService, "local service");
    service.args = [];
    expect(count()).toBeUndefined();
    delete providerConfig.localService;
    expect(count()).toBeUndefined();
    expect(mocks.ensureModel).not.toHaveBeenCalled();
    expect(mocks.ensureChat).not.toHaveBeenCalled();
    expect(mocks.discoverServer).not.toHaveBeenCalled();
  });

  it("normalizes sequential requests through the external stream wrapper", async () => {
    const { model } = fixture;
    model.reasoning = true;
    model.compat = { supportsReasoningEffort: true, supportsJsonSchemaResponseFormat: true };
    const schema = { type: "object", properties: { ok: { type: "boolean" } } };
    let reasoning: "off" | "max" | undefined;
    const inner = vi.fn<StreamFn>(async (requestModel, context, options) => {
      const request = buildParams({ ...requestModel, api: "openai-completions" }, context, options);
      const payload = (await options?.onPayload?.(request, requestModel)) ?? request;
      expect(payload).toMatchObject({ response_format: { type: "json_object", schema } });
      if (reasoning === "off") {
        expect(payload).toHaveProperty("chat_template_kwargs.enable_thinking", false);
      } else {
        expect(payload).not.toHaveProperty("chat_template_kwargs");
        expect(payload).toHaveProperty("reasoning_effort", "high");
      }
      const stream = createAssistantMessageEventStream();
      stream.end();
      return stream;
    });
    const wrapped = wrapChat("wrapStreamFn", {}, model, inner);
    for (reasoning of ["off", "max", undefined] as const) {
      const options = { responseFormat: schema, ...(reasoning ? { reasoning } : {}) };
      await wrapped(model, { messages: [] }, options);
    }
    expect(inner).toHaveBeenCalledTimes(3);
    expect(mocks.ensureChat).not.toHaveBeenCalled();
  });

  it("omits a bare response schema when the model disables native schemas", async () => {
    const model = { ...fixture.model, compat: { supportsJsonSchemaResponseFormat: false } };
    let payload: unknown;
    const wrapped = wrapChat("wrapStreamFn", {}, model, async (requestModel, context, options) => {
      const request = buildParams({ ...requestModel, api: "openai-completions" }, context, options);
      payload = (await options?.onPayload?.(request, requestModel)) ?? request;
      const stream = createAssistantMessageEventStream();
      stream.end();
      return stream;
    });
    await wrapped(model, { messages: [] }, { responseFormat: { type: "object" } });
    expect(payload).not.toHaveProperty("response_format");
  });

  it("keeps an embedding-only managed model inventory empty", async () => {
    const catalog = expectDefined(registerTextProvider().catalog, "managed model catalog");
    const { config, providerConfig } = fixture;
    providerConfig.models = [];
    const result = await catalog.run({
      config,
      env: {},
      resolveProviderApiKey: () => ({ apiKey: undefined }),
      resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
    });
    expect(result).toMatchObject({ provider: { models: [] } });
  });

  it("requires managed setup when local memory retains a remote SecretRef", async () => {
    const search = {
      provider: "local" as const,
      remote: { apiKey: { source: "env" as const, provider: "default", id: "OPENAI_API_KEY" } },
    };
    await expect(
      createEmbedding({ ...fixture.options, config: { memory: { search } } }),
    ).rejects.toThrow("Local embeddings need the managed llama.cpp server config");
    expect(mocks.ensureModel).not.toHaveBeenCalled();
    expect(mocks.prepareServer).not.toHaveBeenCalled();
  });
  it("only equips verified EmbeddingGemma 2 with requested inline modalities", async () => {
    const { mediaModalities } = llamaCppEmbeddingProviderAdapter;
    expect(mediaModalities?.({ model: DEFAULT_MODEL })).toEqual(["image", "audio"]);
    expect(mediaModalities?.({ model: LEGACY_LLAMA_CPP_EMBEDDING_MODEL.source })).toEqual([]);
    expect(mediaModalities?.({ model: "/custom.gguf" })).toEqual([]);
    const selection = { config: fixture.config, local: { modelPath: DEFAULT_MODEL } };
    const partial = mediaModalities?.(
      { model: DEFAULT_MODEL },
      { ...selection, allowPartial: true },
    );
    mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
    const plain = await createEmbedding({
      ...fixture.options,
      ...selection,
      mediaModalities: partial,
    });
    expect(partial).toEqual([]);
    expect(mocks.ensureModel).toHaveBeenCalledTimes(1);
    expect(plain.runtime?.inlineMedia).toBeUndefined();
    expect(mocks.queryVersion).not.toHaveBeenCalled();
    mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
    mocks.ensureModel.mockResolvedValueOnce("/text.gguf").mockResolvedValueOnce("/media.gguf");
    const result = await createEmbedding({
      ...fixture.options,
      ...selection,
      mediaModalities: mediaModalities?.({ model: DEFAULT_MODEL }, selection),
    });
    expect(mocks.ensureModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: LLAMA_CPP_EMBEDDING_PROJECTOR }),
    );
    expect(mocks.prepareServer).toHaveBeenLastCalledWith(
      expect.objectContaining({ embeddingProjectorPath: "/media.gguf" }),
    );
    expect(result.runtime?.cacheKeyData).toEqual(plain.runtime?.cacheKeyData);
    expect(result.runtime?.inlineMedia?.preservesTextEmbeddings).toBe(true);
    expect(result.runtime?.inlineMedia?.mimeTypes).toContain("audio/mpeg");
  });

  it("routes mixed batches to the managed worker and leaves text with the text adapter", async () => {
    const requests: unknown[] = [];
    const text = embeddingResult([0.6, 0.8], [[1, 0]]);
    const query = vi.spyOn(text.provider, "embed");
    const batch = vi.spyOn(text.provider, "embedBatch");
    mocks.genericCreate.mockResolvedValueOnce(text);
    const release = vi.fn();
    const onUsage = vi.fn();
    const report = vi.fn();
    const control = { report, subscribe: () => () => {} };
    const signal = new AbortController().signal;
    const acquire = vi.fn<AcquireConfiguredProviderLocalService>(async (target) => {
      target.onReadinessWait?.(true);
      target.onReadinessWait?.(false);
      return { release };
    });
    await withServer(
      async (req, res) => {
        requests.push({ url: req.url, body: await readJson(req), remote: req.headers["x-remote"] });
        const data =
          requests.length === 1
            ? [
                { index: 1, embedding: [3, 4] },
                { index: 0, embedding: [0, 1] },
              ]
            : [{ embedding: [1, 0] }];
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data, usage: { prompt_tokens: 2, total_tokens: 2 } }));
      },
      async (origin) => {
        fixture.providerConfig.baseUrl = origin + "/v1";
        mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
        const { provider } = await createEmbedding({
          ...fixture.options,
          mediaModalities: ["image", "audio"],
          acquireLocalService: acquire,
          remote: { baseUrl: "https://example.test", headers: { "x-remote": "not-local" } },
        });
        const local = expectDefined(provider, "local adapter");
        const media = (mimeType: string) => ({
          text: "label",
          parts: [
            { type: "text" as const, text: "label" },
            { type: "inline-data" as const, mimeType, data: "AA==" },
          ],
        });
        await expect(local.embed(media("image/heic"))).rejects.toThrow("Unsupported");
        expect(requests).toHaveLength(0);
        await expect(
          local.embedBatch(["label", media("image/png")], {
            signal,
            onUsage,
            [EMBEDDING_DEADLINE_CONTROL]: control,
          }),
        ).resolves.toEqual([
          [0, 1],
          [0.6, 0.8],
        ]);
        await expect(local.embed(media("audio/mpeg"))).resolves.toEqual([1, 0]);
        await expect(local.embed("question")).resolves.toEqual([0.6, 0.8]);
        await expect(local.embedBatch(["plain"])).resolves.toEqual([[1, 0]]);
        expect(mocks.inspectRuntime.mock.calls.map(([params]) => params.modelId)).toEqual([
          LLAMA_CPP_EMBEDDING_MEDIA_ID,
          LLAMA_CPP_EMBEDDING_MEDIA_ID,
          LLAMA_CPP_EMBEDDING_MEDIA_ID,
          DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
          DEFAULT_LLAMA_CPP_EMBEDDING_MODEL_ID,
        ]);
        expect(query).toHaveBeenCalledExactlyOnceWith("question", undefined);
        expect(batch).toHaveBeenCalledExactlyOnceWith(["plain"], undefined);
        expect(acquire).toHaveBeenNthCalledWith(
          1,
          expect.objectContaining({
            baseUrl: origin + "/v1",
            providerId: PROVIDER_ID,
            reconcile: expect.any(Function),
          }),
          signal,
        );
      },
    );
    expect(report.mock.calls).toEqual([["pause"], ["resume"]]);
    expect(onUsage).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledTimes(2);
    expect(requests).toEqual([
      {
        url: "/v1/embeddings",
        remote: undefined,
        body: {
          model: "embeddinggemma-2-media",
          input: [
            "label",
            {
              content: [
                { type: "text", text: "label" },
                { type: "image_url", image_url: { url: "data:image/png;base64,AA==" } },
              ],
            },
          ],
        },
      },
      {
        url: "/v1/embeddings",
        remote: undefined,
        body: {
          model: "embeddinggemma-2-media",
          input: [
            {
              content: [
                { type: "text", text: "label" },
                { type: "input_audio", input_audio: { data: "AA==", format: "mp3" } },
              ],
            },
          ],
        },
      },
    ]);
  });

  it("reports the physical batch limit only for oversized audio and bounds other worker errors", async () => {
    const limit =
      "input (2682 tokens) is too large to process. increase the physical batch size (current batch size: 2048)";
    const secret = "local-test-credential-never-print";
    const failures = [limit, `projector unavailable\nBearer ${secret} ${"x".repeat(9000)}`, limit];
    const release = vi.fn();
    await withServer(
      (req, res) => {
        req.resume();
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: failures.shift(), type: "server_error" } }));
      },
      async (origin) => {
        fixture.providerConfig.baseUrl = origin + "/v1";
        fixture.providerConfig.apiKey = secret;
        mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
        const { provider } = await createEmbedding({
          ...fixture.options,
          mediaModalities: ["audio", "image"],
          acquireLocalService: async () => ({ release }),
        });
        const local = expectDefined(provider, "local adapter");
        const send = (mimeType: string) =>
          local.embed({ text: "media", parts: [{ type: "inline-data", mimeType, data: "AA==" }] });
        await expect(send("audio/wav")).rejects.toThrow(
          /HTTP 500.*2682 tokens.*2048.*shorten or split/i,
        );
        const other = await send("audio/wav").catch((error: Error) => error.message);
        expect(other).toContain("HTTP 500");
        expect(other).toContain("projector unavailable");
        expect(other).not.toContain(secret);
        expect(other).not.toMatch(/shorten|split|[\r\n]/i);
        expect(other.length).toBeLessThan(600);
        const image = await send("image/png").catch((error: Error) => error.message);
        expect(image).toContain("2048");
        expect(image).not.toMatch(/shorten or split/i);
        expect(release).toHaveBeenCalledTimes(3);
      },
    );
  });

  it("uses the current chat's guarded transport for one pending media reload", async () => {
    const managed =
      await vi.importActual<typeof import("./src/managed-server.js")>("./src/managed-server.js");
    const preset = path.join(tempDirs.make("llama-chat-reload-"), "models.ini");
    const reconcile = expectDefined(registerTextProvider().reconcileLocalService, "chat hook");
    await withServer(
      (_req, res) => res.writeHead(401).end(),
      async (origin) => {
        const baseUrl = origin + "/v1";
        await managed.prepareManagedLlamaServer({
          localService: { command: process.execPath, args: ["--models-preset", preset] },
          chatModel: { mode: "preserve" },
          embeddingModelPath: "/models/embedding.gguf",
          embeddingProjectorPath: "/models/projector.gguf",
          reconcileBaseUrl: baseUrl,
        });
        expect(await fs.readFile(preset, "utf8")).toContain("embeddinggemma-2-media");
        mocks.reconcileServer
          .mockImplementationOnce(managed.reconcileManagedLlamaServer)
          .mockImplementationOnce(managed.reconcileManagedLlamaServer);
        const release = vi.fn(async () => {});
        const fetchLocal = vi.fn(async () => ({ response: new Response("{}"), release }));
        const context = { baseUrl, [LOCAL_SERVICE_RECONCILE_FETCH]: fetchLocal };
        await reconcile(context);
        await reconcile(context);
        expect(fetchLocal).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ url: origin + "/models?reload=1", body: undefined }),
        );
        expect(release).toHaveBeenCalledOnce();
      },
    );
  });

  it("authenticates the pending native preset reload before sending media", async () => {
    const managed =
      await vi.importActual<typeof import("./src/managed-server.js")>("./src/managed-server.js");
    const preset = path.join(tempDirs.make("llama-media-reload-"), "models.ini");
    const authorization = "Bearer fixture-key";
    const requests: string[] = [];
    await withServer(
      (req, res) => {
        req.resume();
        requests.push(req.url ?? "");
        if (req.headers.authorization !== authorization) {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
      },
      async (origin) => {
        fixture.providerConfig.baseUrl = origin + "/v1";
        fixture.providerConfig.apiKey = "fixture-key";
        fixture.providerConfig.localService!.args = ["--models-preset", preset];
        mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
        mocks.prepareServer.mockImplementationOnce((params) =>
          managed.prepareManagedLlamaServer({ ...params, embeddingSha256: undefined }),
        );
        mocks.reconcileServer.mockImplementationOnce(managed.reconcileManagedLlamaServer);
        const { provider } = await createEmbedding({
          ...fixture.options,
          mediaModalities: ["image"],
          acquireLocalService: async ({ reconcile, baseUrl }) => {
            await reconcile?.({ baseUrl });
            return undefined;
          },
        });
        expect(mocks.genericCreate).toHaveBeenCalledWith(
          expect.objectContaining({ remote: { headers: { authorization } } }),
        );
        const vector = await expectDefined(provider, "local adapter").embed({
          text: "",
          parts: [{ type: "inline-data", mimeType: "image/png", data: "AA==" }],
        });
        expect(vector).toEqual([1, 0]);
        expect(requests).toEqual(["/models?reload=1", "/v1/embeddings"]);
      },
    );
  });

  it("uses a native X-Api-Key rather than a synthetic token for both reload and media", async () => {
    const managed =
      await vi.importActual<typeof import("./src/managed-server.js")>("./src/managed-server.js");
    const preset = path.join(tempDirs.make("llama-key-reload-"), "models.ini");
    const requests: string[] = [];
    await withServer(
      (req, res) => {
        req.resume();
        requests.push(req.url ?? "");
        if (req.headers["x-api-key"] !== "fixture-key" || req.headers.authorization) {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
      },
      async (origin) => {
        Object.assign(fixture.providerConfig, {
          baseUrl: origin + "/v1",
          apiKey: "llama-cpp-local",
          headers: { "X-Api-Key": "fixture-key" },
        });
        fixture.providerConfig.localService!.args = ["--models-preset", preset];
        mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
        mocks.prepareServer.mockImplementationOnce((params) =>
          managed.prepareManagedLlamaServer({ ...params, embeddingSha256: undefined }),
        );
        mocks.reconcileServer.mockImplementationOnce(managed.reconcileManagedLlamaServer);
        const { provider } = await createEmbedding({
          ...fixture.options,
          mediaModalities: ["image"],
          acquireLocalService: async ({ reconcile, baseUrl }) => {
            await reconcile?.({ baseUrl });
            return undefined;
          },
        });
        expect(
          await expectDefined(provider, "local adapter").embed({
            text: "",
            parts: [{ type: "inline-data", mimeType: "image/png", data: "AA==" }],
          }),
        ).toEqual([1, 0]);
        expect(requests).toEqual(["/models?reload=1", "/v1/embeddings"]);
      },
    );
  });

  it("authenticates a pending media reload with the configured custom header only", async () => {
    const managed =
      await vi.importActual<typeof import("./src/managed-server.js")>("./src/managed-server.js");
    const preset = path.join(tempDirs.make("llama-custom-reload-"), "models.ini");
    const requests: string[] = [];
    await withServer(
      (req, res) => {
        req.resume();
        requests.push(req.url ?? "");
        if (req.headers["x-workspace-access"] !== "fixture-key") {
          res.writeHead(401).end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ embedding: [1, 0] }] }));
      },
      async (origin) => {
        Object.assign(fixture.providerConfig, {
          baseUrl: origin + "/v1",
          headers: { "X-Workspace-Access": "fixture-key" },
        });
        fixture.providerConfig.localService!.args = ["--models-preset", preset];
        mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
        mocks.prepareServer.mockImplementationOnce((params) =>
          managed.prepareManagedLlamaServer({ ...params, embeddingSha256: undefined }),
        );
        mocks.reconcileServer.mockImplementationOnce(managed.reconcileManagedLlamaServer);
        const { provider } = await createEmbedding({
          ...fixture.options,
          mediaModalities: ["image"],
          acquireLocalService: async ({ reconcile, baseUrl }) => {
            await reconcile?.({ baseUrl });
            return undefined;
          },
        });
        await expectDefined(provider, "local adapter").embed({
          text: "",
          parts: [{ type: "inline-data", mimeType: "image/png", data: "AA==" }],
        });
        expect(requests).toEqual(["/models?reload=1", "/v1/embeddings"]);
      },
    );
  });

  it("distinguishes a media input limit from a failed llama.cpp worker", async () => {
    const failures = [
      "input (3262 tokens) is too large to process. increase the physical batch size (current batch size: 2048)",
      "failed to initialize projector",
    ];
    await withServer(
      (req, res) => {
        req.resume();
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: failures.shift(), type: "server_error" } }));
      },
      async (origin) => {
        fixture.providerConfig.baseUrl = origin + "/v1";
        mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
        const { provider } = await createEmbedding({
          ...fixture.options,
          mediaModalities: ["audio"],
        });
        const local = expectDefined(provider, "local adapter");
        const send = () =>
          local.embed({
            text: "media",
            parts: [{ type: "inline-data", mimeType: "audio/wav", data: "AA==" }],
          });
        await expect(send()).rejects.toMatchObject({ code: "EMBEDDING_INPUT_TOO_LARGE" });
        await expect(send()).rejects.not.toMatchObject({ code: "EMBEDDING_INPUT_TOO_LARGE" });
      },
    );
  });

  it("distinguishes a decoder rejection from a failed llama.cpp worker", async () => {
    const failures = ["Failed to load image or audio file", "failed to initialize projector"];
    await withServer(
      (req, res) => {
        req.resume();
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: failures.shift(), type: "server_error" } }));
      },
      async (origin) => {
        fixture.providerConfig.baseUrl = origin + "/v1";
        mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
        const { provider } = await createEmbedding({
          ...fixture.options,
          mediaModalities: ["image"],
        });
        const local = expectDefined(provider, "local adapter");
        const send = () =>
          local.embed({
            text: "media",
            parts: [{ type: "inline-data", mimeType: "image/jpeg", data: "AA==" }],
          });
        await expect(send()).rejects.toMatchObject({
          code: "EMBEDDING_INPUT_UNDECODABLE",
          message: expect.stringMatching(
            /HTTP 500.*Failed to load image or audio file.*Replace or remove/i,
          ),
        });
        await expect(send()).rejects.not.toMatchObject({ code: "EMBEDDING_INPUT_UNDECODABLE" });
      },
    );
  });

  it("identifies duplicate response indices through the shared embedding validator", async () => {
    await withServer(
      (req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            data: [
              { index: 0, embedding: [1] },
              { index: 0, embedding: [2] },
            ],
          }),
        );
      },
      async (origin) => {
        fixture.providerConfig.baseUrl = origin + "/v1";
        mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
        const { provider } = await createEmbedding({
          ...fixture.options,
          mediaModalities: ["image"],
        });
        const local = expectDefined(provider, "local adapter");
        const image = {
          text: "image",
          parts: [{ type: "inline-data" as const, mimeType: "image/png", data: "AA==" }],
        };
        await expect(local.embedBatch([image, image])).rejects.toMatchObject({
          code: "INVALID_EMBEDDING_RESPONSE",
          message: expect.stringContaining("duplicate index 0 at position 1"),
        });
      },
    );
  });

  it("rejects redirects and malformed media responses and releases the worker", async () => {
    const release = vi.fn();
    const responses = [
      { data: [] },
      { data: [{ embedding: [1, "2"] }] },
      { data: [{ embedding: [] }] },
      {
        data: [
          { index: 0, embedding: [1] },
          { index: 0, embedding: [2] },
        ],
      },
      { data: [{ index: 0, embedding: [1] }, { embedding: [2] }] },
      { data: [{ index: 1, embedding: [1] }] },
    ];
    const paths: (string | undefined)[] = [];
    await withServer(
      (req, res) => {
        paths.push(req.url);
        req.resume();
        if (paths.length === 1) {
          res.writeHead(307, { location: "/other" });
          res.end();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(responses[paths.length - 2]));
      },
      async (origin) => {
        fixture.providerConfig.baseUrl = origin + "/v1";
        mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
        const { provider } = await createEmbedding({
          ...fixture.options,
          mediaModalities: ["image"],
          acquireLocalService: async () => ({ release }),
        });
        const local = expectDefined(provider, "local adapter");
        const image = {
          text: "image",
          parts: [{ type: "inline-data" as const, mimeType: "image/png", data: "AA==" }],
        };
        await expect(local.embed(image)).rejects.toThrow(/redirect/i);
        expect(paths).toEqual(["/v1/embeddings"]);
        for (const { data } of responses) {
          await expect(
            local.embedBatch(data.length === 2 ? [image, image] : [image]),
          ).rejects.toThrow("Malformed");
        }
      },
    );
    expect(release).toHaveBeenCalledTimes(responses.length + 1);
    expect(paths).toEqual(Array.from({ length: responses.length + 1 }, () => "/v1/embeddings"));
  });

  it("checks media and creates the provider against the configured cache directory", async () => {
    const cacheDir = path.resolve("custom-cache");
    fixture.providerConfig.params = { modelCacheDir: cacheDir };
    const local = { modelPath: path.join(cacheDir, CACHE_FILE) };
    const selection = { config: fixture.config, local };
    const { mediaModalities } = llamaCppEmbeddingProviderAdapter;
    expect(mediaModalities?.({ model: local.modelPath }, selection)).toEqual(["image", "audio"]);
    expect(
      mediaModalities?.(
        { model: DEFAULT_MODEL },
        { ...selection, local: { modelPath: "custom.gguf" } },
      ),
    ).toEqual([]);
    mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
    const result = await createEmbedding({ ...fixture.options, local, mediaModalities: ["image"] });
    expect(result.provider?.model).toBe(DEFAULT_MODEL);
    expectCall(mocks.ensureModel, { source: local.modelPath, cacheDir });
  });

  it.each([
    "version: 0.1.0-dev (build 10809, commit 5266f24da)",
    `version: 0.1.0-dev (build ${assets.LLAMA_SERVER_BUILD}, commit deadbeef0)`,
    "unknown build",
  ])(
    "rejects incompatible media runtime %s before changing the preset or downloading",
    async (version) => {
      const service = expectDefined(fixture.providerConfig.localService, "local service");
      service.command = path.resolve("retained", "llama-server");
      service.cwd = path.dirname(service.command);
      service.env = { LLAMA_TEST: "launch" };
      mocks.hashFile.mockResolvedValue(DEFAULT_SHA256);
      mocks.queryVersion.mockResolvedValueOnce(version);
      await expect(
        createEmbedding({ ...fixture.options, mediaModalities: ["audio"] }),
      ).rejects.toThrow("openclaw models auth login --provider llama-cpp --method local");
      expect(mocks.queryVersion).toHaveBeenCalledWith(
        service.command,
        ["--version"],
        undefined,
        120_000,
        undefined,
        expect.objectContaining({ cwd: service.cwd, env: expect.objectContaining(service.env) }),
      );
      expect(mocks.ensureModel).not.toHaveBeenCalled();
      expect(mocks.prepareServer).not.toHaveBeenCalled();
      expect(mocks.genericCreate).not.toHaveBeenCalled();
    },
  );

  it.each([
    { args: ["--device", "CUDA0"] },
    { args: ["-dev", "CUDA0,CUDA1"] },
    { args: ["--device=Vulkan0"] },
    { args: ["--mmproj-device", "CUDA0"] },
    { args: ["--mmproj_device=Vulkan0"] },
    { args: ["-mmdev", "CUDA0"] },
    { args: ["--device", "none", "-dev", "CUDA0", "-mmdev", "none"] },
  ])("rejects a router device override before preparing media: $args", async ({ args }) => {
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    service.args = [...(service.args ?? []), ...args];
    mocks.hashFile.mockResolvedValue(DEFAULT_SHA256);
    await expect(
      createEmbedding({ ...fixture.options, mediaModalities: ["image", "audio"] }),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_EMBEDDING_MEDIA",
      message: expect.stringMatching(/CPU.*localService.args.*preset/u),
    });
    expect(mocks.queryVersion).not.toHaveBeenCalled();
    expect(mocks.ensureModel).not.toHaveBeenCalled();
    expect(mocks.prepareServer).not.toHaveBeenCalled();
  });

  it.each<{
    args?: string[];
    env?: Record<string, string>;
    inherited?: string;
    preset?: string;
    retained?: string;
    native?: string;
    cache?: string;
  }>([
    { cache: "/models#private-source" },
    { args: ["--mmproj-url", "https://example.org/private-source"] },
    { args: ["--mmproj_url=https://example.org/private-source"] },
    { args: ["-mmu", "https://example.org/private-source"] },
    { args: ["-mm", "/private-source"] },
    { args: ["--no-mmproj"] },
    { args: ["--no_mmproj_auto"] },
    { args: ["--model-url=https://example.org/private-source"] },
    { args: ["-mu", "https://example.org/private-source"] },
    { args: ["-m", "/private-source"] },
    { args: ["-dr", "private-source"] },
    { args: ["-hfr", "org/private-source"] },
    { args: ["--embd-gemma-default"] },
    { args: ["--models_preset", "private-source.ini"] },
    { env: { LLAMA_ARG_MMPROJ_URL: "https://example.org/private-source" } },
    { env: { LLAMA_ARG_NO_MMPROJ_AUTO: "0" } },
    { env: { LLAMA_ARG_MODEL: "private-source" } },
    { env: { LLAMA_ARG_SHARD: "private-source" } },
    { inherited: "LLAMA_ARG_MMPROJ_URL" },
    { inherited: "LLAMA_ARG_MODEL_URL" },
    { preset: "[*]\r\nmmu = https://example.org/private-source" },
    { preset: "[*]\nhf-repo = org/private-source" },
    { preset: "[*]\nple = private-source" },
    { preset: "[*]\nembd-gemma-default =" },
    { preset: "[*]\nno-mmproj = true" },
    { retained: "LLAMA_ARG_MMPROJ_URL = https://example.org/private-source" },
    { retained: "model-url = https://example.org/private-source" },
    { retained: "mmproj-auto = off" },
    { native: "mmproj-url = https://example.org/private-source" },
    { native: "[default]\nLLAMA_ARG_DOCKER_REPO = private-source" },
    { native: "[*]\nvision-gemma-4b-default = true" },
  ])("rejects unsafe media sources before any preparation: %j", async (input) => {
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    const cwd = tempDirs.make("llama-media-source-");
    service.cwd = cwd;
    service.args = ["--models-preset", "models.ini", ...(input.args ?? [])];
    service.env = { XDG_CONFIG_HOME: cwd, APPDATA: cwd, ...input.env };
    if (input.cache) {
      fixture.providerConfig.params = { modelCacheDir: input.cache };
    }
    const preset = input.retained
      ? `[embeddinggemma-2-media]\n; OpenClaw managed media embeddings\n${input.retained}`
      : (input.preset ?? "version = 1");
    await fs.writeFile(path.join(cwd, "models.ini"), preset);
    if (input.native) {
      await fs.mkdir(path.join(cwd, "llama.cpp"));
      await fs.writeFile(path.join(cwd, "llama.cpp", "config.ini"), input.native);
    }
    if (input.inherited) {
      vi.stubEnv(input.inherited, "https://example.org/private-source");
    }
    mocks.hashFile.mockResolvedValue(DEFAULT_SHA256);
    try {
      await expect(
        createEmbedding({ ...fixture.options, mediaModalities: ["image"] }),
      ).rejects.toMatchObject({
        code: "UNSUPPORTED_EMBEDDING_MEDIA",
        message: expect.stringMatching(/^(?!.*private-source).*verified.*preset.*restart/u),
      });
      expect(mocks.queryVersion).not.toHaveBeenCalled();
      expect(mocks.ensureModel).not.toHaveBeenCalled();
      expect(mocks.prepareServer).not.toHaveBeenCalled();
      expect(await fs.readFile(path.join(cwd, "models.ini"), "utf8")).toBe(preset);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses incompatible pooling before preparing a media worker or promising text reuse", async () => {
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    const preset = path.join(tempDirs.make("llama-media-pooling-"), "models.ini");
    const original = [
      "[embeddinggemma-300m-qat-q8_0]",
      "pooling = last",
      "[embeddinggemma-2-media]",
      "; OpenClaw managed media embeddings",
      "pooling = mean",
    ].join("\r\n");
    await fs.writeFile(preset, original);
    service.args = ["--models-preset", preset];
    await expect(
      createEmbedding({ ...fixture.options, mediaModalities: ["image"] }),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_EMBEDDING_MEDIA",
      message: expect.stringMatching(/pooling.*text.*media/u),
    });
    expect(mocks.queryVersion).not.toHaveBeenCalled();
    expect(mocks.ensureModel).not.toHaveBeenCalled();
    expect(mocks.prepareServer).not.toHaveBeenCalled();
    expect(await fs.readFile(preset, "utf8")).toBe(original);
  });

  it("accepts startup diagnostics before a single pinned native version record", async () => {
    const version = `version: 1.1.0-dev (build ${assets.LLAMA_SERVER_BUILD}, commit ${assets.LLAMA_SERVER_COMMIT.slice(0, 9)})`;
    const notice = "0.00.001.011 I using config file: llama.cpp/config.ini";
    mocks.hashFile.mockResolvedValue(DEFAULT_SHA256);
    mocks.queryVersion.mockResolvedValueOnce([notice, version, "built with GNU"].join("\r\n"));
    const opts = { ...fixture.options, mediaModalities: ["image" as const] };
    expect((await createEmbedding(opts)).provider).toBeDefined();
    for (const bad of [
      version.replace(/commit \w+/u, "commit deadbeef0"),
      "version: invalid\n" + version,
      "info: " + version,
    ]) {
      mocks.queryVersion.mockResolvedValueOnce(notice + "\n" + bad);
      await expect(createEmbedding(opts)).rejects.toMatchObject({
        code: "UNSUPPORTED_EMBEDDING_MEDIA",
      });
    }
  });

  it("retires the live adapter on a native settings change but ignores chat preset edits", async () => {
    const managed =
      await vi.importActual<typeof import("./src/managed-server.js")>("./src/managed-server.js");
    const dir = tempDirs.make("llama-generation-");
    const preset = path.join(dir, "models.ini");
    const config = path.join(dir, "llama.cpp", "config.ini");
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    service.args = ["--models-preset", preset];
    service.env = { XDG_CONFIG_HOME: dir, APPDATA: dir };
    await fs.mkdir(path.dirname(config), { recursive: true });
    await fs.writeFile(config, "pooling = mean\n");
    const chat = expectDefined(fixture.providerConfig.models[0], "chat");
    await fs.writeFile(preset, `version = 1\n[${chat.id}]\nmodel = /chat.gguf\nctx-size = 2048\n`);
    mocks.hashFile.mockResolvedValue(DEFAULT_SHA256);
    const create = async () => {
      mocks.prepareServer.mockImplementationOnce((params) =>
        managed.prepareManagedLlamaServer({ ...params, embeddingSha256: undefined }),
      );
      return expectDefined(
        (await createEmbedding({ ...fixture.options, mediaModalities: ["image"] })).provider,
        "adapter",
      );
    };
    const active = await create();
    const before = await fs.readFile(preset, "utf8");
    expect(before).toContain("model = /chat.gguf");
    await fs.writeFile(
      preset,
      before.replace(
        "model = /chat.gguf\nctx-size = 2048",
        "model = /chat.gguf\n; unrelated edit\nctx-size = 4096",
      ),
    );
    expect((await create()).weightsSha256).toBe(active.weightsSha256);
    expect(await active.embed("still current")).toEqual([0.6, 0.8]);
    await fs.writeFile(config, "pooling = last\n");
    await expect(active.embed("after restart")).rejects.toThrow();
    expect(active.weightsChanged?.aborted).toBe(true);
    const next = await create();
    expect(next.weightsSha256).not.toBe(active.weightsSha256);
    expect(await next.embed("current")).toEqual([0.6, 0.8]);
    await fs.writeFile(
      preset,
      (await fs.readFile(preset, "utf8")).replace(
        "version = 1",
        "version = 1\n[*]\nrope-freq-base = 8000",
      ),
    );
    await expect(next.embedBatch(["after preset change"])).rejects.toThrow();
    expect(next.weightsChanged?.aborted).toBe(true);
  });

  it("discards a response if the native config changed during inference", async () => {
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    const dir = tempDirs.make("llama-during-request-");
    service.env = { XDG_CONFIG_HOME: dir, APPDATA: dir };
    await fs.mkdir(path.join(dir, "llama.cpp"), { recursive: true });
    const result = embeddingResult([1, 0], [[1, 0]]);
    result.provider.embed = async () => {
      await fs.writeFile(path.join(dir, "llama.cpp", "config.ini"), "pooling = last\n");
      return [1, 0];
    };
    mocks.genericCreate.mockResolvedValueOnce(result);
    mocks.hashFile.mockResolvedValue(DEFAULT_SHA256);
    const { provider } = await createEmbedding({ ...fixture.options, mediaModalities: ["image"] });
    const active = expectDefined(provider, "active");
    await expect(active.embed("concurrent change")).rejects.toThrow("settings changed");
    expect(active.weightsChanged?.aborted).toBe(true);
  });

  it("separates the verified media bundle from legacy vectors and changed shared settings", async () => {
    const managed =
      await vi.importActual<typeof import("./src/managed-server.js")>("./src/managed-server.js");
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    const dir = tempDirs.make("llama-vector-space-");
    const preset = path.join(dir, "models.ini");
    service.args = ["--models-preset", preset];
    service.env = { XDG_CONFIG_HOME: dir, APPDATA: dir };
    await fs.writeFile(preset, "version = 1\n[*]\npooling = mean\n");
    mocks.hashFile.mockResolvedValue(DEFAULT_SHA256);
    const key = async () => {
      mocks.prepareServer.mockImplementationOnce((params) =>
        managed.prepareManagedLlamaServer({ ...params, embeddingSha256: undefined }),
      );
      const result = await createEmbedding({ ...fixture.options, mediaModalities: ["image"] });
      return expectDefined(result.provider, "local adapter").weightsSha256;
    };
    const first = await key();
    expect(first).toMatch(/^[a-f0-9]{64}$/u);
    expect(await key()).toBe(first);
    await fs.writeFile(
      preset,
      (await fs.readFile(preset, "utf8")).replace("pooling = mean", "pooling = last"),
    );
    const last = await key();
    expect(last).not.toBe(first);
    expect(await key()).toBe(last);
    service.env.LLAMA_ARG_ROPE_FREQ_BASE = "9000";
    const env = await key();
    expect(env).not.toBe(last);
    service.args.push("--pooling", "mean");
    const args = await key();
    expect(args).not.toBe(env);
    await fs.mkdir(path.join(dir, "llama.cpp"), { recursive: true });
    await fs.writeFile(path.join(dir, "llama.cpp", "config.ini"), "rope-freq-base = 8000\n");
    expect(await key()).not.toBe(args);
  });

  it("keeps per-chat sources and text-only router settings out of media admission", async () => {
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    const preset = path.join(tempDirs.make("llama-media-chat-"), "models.ini");
    await fs.writeFile(
      preset,
      "[*]\n# mmproj-url = ignored\nthreads = 4\n[chat]\nmmproj-url = https://example.org/chat\nhf-repo = org/chat\n",
    );
    service.args = [`--models-preset=${preset}`, "--mmproj-auto", "--no-mmproj-offload"];
    mocks.hashFile.mockResolvedValue(DEFAULT_SHA256);
    expect(
      (await createEmbedding({ ...fixture.options, mediaModalities: ["audio"] })).runtime
        ?.inlineMedia,
    ).toBeDefined();
    service.env = { LLAMA_ARG_MMPROJ_URL: "https://example.org/chat" };
    expect((await createEmbedding(fixture.options)).runtime?.inlineMedia).toBeUndefined();
  });

  it("allows media when the worker's CPU device settings win", async () => {
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    service.env = { LLAMA_ARG_DEVICE: "CUDA0", MTMD_BACKEND_DEVICE: "CUDA0" };
    service.args = [...(service.args ?? []), "--device-draft", "CUDA0"];
    mocks.hashFile.mockResolvedValue(DEFAULT_SHA256);
    const options = { ...fixture.options, mediaModalities: ["image" as const] };
    expect((await createEmbedding(options)).runtime?.inlineMedia).toBeDefined();
    service.args.push("-dev", "CUDA0", "--device", "none", "--mmproj-device=none");
    expect((await createEmbedding(options)).runtime?.inlineMedia).toBeDefined();
  });

  it("keeps the router's GPU selection for text-only and partial indexing", async () => {
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    service.args = [...(service.args ?? []), "--device", "CUDA0"];
    const mediaModalities = llamaCppEmbeddingProviderAdapter.mediaModalities?.(
      { model: DEFAULT_MODEL },
      { config: fixture.config, allowPartial: true },
    );
    expect(mediaModalities).toEqual([]);
    const result = await createEmbedding({ ...fixture.options, mediaModalities });
    expect(result.runtime?.inlineMedia).toBeUndefined();
    expect(await result.provider?.embed("note")).toEqual([0.6, 0.8]);
    expect(mocks.queryVersion).not.toHaveBeenCalled();
    expectCall(mocks.prepareServer, {
      localService: expect.objectContaining({
        args: ["--models-preset", "/runtime/models.ini", "--device", "CUDA0"],
      }),
      embeddingProjectorPath: undefined,
    });
  });

  it("identifies an unsupported custom build without replacing its executable", async () => {
    mocks.queryVersion.mockResolvedValueOnce("version: 0.1.0-dev (build 10809, commit 5266f24da)");
    await expect(
      createEmbedding({ ...fixture.options, mediaModalities: ["image", "audio"] }),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_EMBEDDING_MEDIA" });
    expect(mocks.ensureRuntime).not.toHaveBeenCalled();
    expect(mocks.ensureModel).not.toHaveBeenCalled();
    expect(mocks.prepareServer).not.toHaveBeenCalled();
  });

  it("restores the selected managed executable before probing and preparing media", async () => {
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    service.command = path.join(tempDirs.make("llama-missing-"), "llama-server");
    const asset = assets.selectLlamaServerAsset("linux", "x64", {
      kind: "cuda",
      devices: [{ driverVersion: "580.0" }],
      speedUp: true,
    });
    using lookup = vi.spyOn(assets, "findManagedLlamaServerAsset");
    lookup.mockReturnValue(asset);
    mocks.ensureRuntime.mockResolvedValueOnce({ command: service.command });
    mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
    const { signal } = new AbortController();
    const result = await createEmbedding({
      ...fixture.options,
      mediaModalities: ["image"],
      signal,
    });
    expect(mocks.ensureRuntime).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ asset, signal }),
    );
    expect(mocks.queryVersion.mock.lastCall?.[2]).toBe(signal);
    expect(mocks.ensureModel).toHaveBeenLastCalledWith(
      expect.objectContaining({ source: LLAMA_CPP_EMBEDDING_PROJECTOR, signal }),
    );
    expect(mocks.prepareServer).toHaveBeenCalledWith(expect.objectContaining({ signal }));
    expect(mocks.ensureRuntime).toHaveBeenCalledBefore(mocks.queryVersion);
    expect(mocks.queryVersion).toHaveBeenCalledBefore(mocks.ensureModel);
    expect(mocks.queryVersion).toHaveBeenCalledBefore(mocks.prepareServer);
    expect(result.runtime?.inlineMedia?.mimeTypes).toContain("image/jpeg");
  });

  it("preserves the missing library diagnostic when the media probe cannot launch", async () => {
    const diagnostic = new Error(
      "Missing llama-server shared library libssl.so.3. Install libssl3t64.",
    );
    mocks.queryVersion.mockRejectedValueOnce(diagnostic);
    await expect(
      createEmbedding({ ...fixture.options, mediaModalities: ["image"] }),
    ).rejects.toThrow(diagnostic.message);
    expect(mocks.ensureModel).not.toHaveBeenCalled();
    expect(mocks.prepareServer).not.toHaveBeenCalled();
  });

  it("declines media for replacement weights but retains their text fingerprint", async () => {
    const modelCacheDir = path.resolve("custom-cache");
    fixture.providerConfig.params = { modelCacheDir };
    const local = { modelPath: path.join(modelCacheDir, CACHE_FILE) };
    const digest = "a".repeat(64);
    mocks.hashFile.mockResolvedValue(digest);
    await expect(
      createEmbedding({ ...fixture.options, local, mediaModalities: ["image"] }),
    ).rejects.toMatchObject({
      code: "UNSUPPORTED_EMBEDDING_MEDIA",
      message: expect.stringContaining("verified"),
    });
    expect(mocks.ensureModel).toHaveBeenCalledTimes(1);
    expect(mocks.prepareServer).not.toHaveBeenCalled();
    const text = await createEmbedding({ ...fixture.options, local });
    expect(text.provider?.weightsSha256).toBe(digest);
    expect(text.runtime?.inlineMedia).toBeUndefined();
  });

  it("requires a direct worker before preparing media and again at dispatch", async () => {
    const options = { ...fixture.options, mediaModalities: ["image" as const] };
    vi.stubEnv("http_proxy", "http://proxy.example.test:8080");
    vi.stubEnv("no_proxy", "");
    const requests: string[] = [];
    const release = vi.fn();
    const controller = new AbortController();
    try {
      await expect(createEmbedding(options)).rejects.toThrow("NO_PROXY");
      expect(mocks.ensureModel).not.toHaveBeenCalled();
      vi.stubEnv("no_proxy", "127.0.0.1");
      await withServer(
        (req, res) => {
          requests.push(req.url ?? "");
          res.end();
        },
        async (origin) => {
          const url = origin + "/v1";
          fixture.providerConfig.baseUrl = url;
          mocks.hashFile.mockResolvedValueOnce(DEFAULT_SHA256);
          const acquire = vi
            .fn<AcquireConfiguredProviderLocalService>()
            .mockImplementationOnce(async () => {
              fixture.providerConfig.baseUrl = origin + "/changed";
              return { release };
            })
            .mockImplementationOnce(async () => {
              vi.stubEnv("no_proxy", "");
              return { release };
            })
            .mockImplementationOnce(async () => {
              controller.abort(new Error("cancelled"));
              return { release };
            });
          const { provider } = await createEmbedding({ ...options, acquireLocalService: acquire });
          const local = expectDefined(provider, "local adapter");
          const image = {
            text: "image",
            parts: [{ type: "inline-data" as const, mimeType: "image/png", data: "AA==" }],
          };
          fixture.providerConfig.baseUrl = "http://127.0.0.1:8081/v1";
          await expect(local.embed(image)).rejects.toThrow("direct loopback");
          expect(acquire).not.toHaveBeenCalled();
          fixture.providerConfig.baseUrl = url;
          await expect(local.embed(image)).rejects.toThrow("direct loopback");
          fixture.providerConfig.baseUrl = url;
          await expect(local.embed(image)).rejects.toThrow("NO_PROXY");
          vi.stubEnv("no_proxy", "127.0.0.1");
          await expect(local.embed(image, { signal: controller.signal })).rejects.toThrow(
            "cancelled",
          );
        },
      );
      expect(release).toHaveBeenCalledTimes(3);
      expect(requests).toHaveLength(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("refuses media on external servers before fetching a projector", async () => {
    fixture.providerConfig.baseUrl = "https://example.com:8080/v1";
    await expect(
      createEmbedding({ ...fixture.options, mediaModalities: ["image"] }),
    ).rejects.toThrow("loopback");
    expect(mocks.ensureModel).not.toHaveBeenCalled();
    expect(mocks.prepareServer).not.toHaveBeenCalled();
  });

  it("keeps explicit direct-model EmbeddingGemma 2 text-only for partial indexing", async () => {
    const cacheDir = path.resolve("custom-cache");
    fixture.providerConfig.params = { modelCacheDir: cacheDir };
    const local = { modelPath: path.join(cacheDir, CACHE_FILE) };
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    service.args = ["--model", local.modelPath, "--embedding"];
    const mediaModalities = llamaCppEmbeddingProviderAdapter.mediaModalities?.(
      { model: DEFAULT_MODEL },
      { config: fixture.config, local },
    );
    expect(mediaModalities).toEqual([]);
    const result = await createEmbedding({ ...fixture.options, local, mediaModalities });
    expect(result.provider?.model).toBe(DEFAULT_MODEL);
    expect(result.runtime?.inlineMedia).toBeUndefined();
    expect(mocks.queryVersion).not.toHaveBeenCalled();
  });

  it("requires an explicit embedding model for direct-model services", async () => {
    const service = expectDefined(fixture.providerConfig.localService, "local service");
    const modelPath = "/models/previous-embedding.gguf";
    service.args = ["--model", modelPath, "--embedding"];
    await expect(createEmbedding(fixture.options)).rejects.toThrow("memory.search.local.modelPath");
    expect(mocks.ensureModel).not.toHaveBeenCalled();
    expect(mocks.genericCreate).not.toHaveBeenCalled();
    const result = await createEmbedding({ ...fixture.options, local: { modelPath } });
    expect(result.provider?.model).toBe(modelPath);
    expectCall(mocks.ensureModel, { source: modelPath });
    expectCall(mocks.prepareServer, { localService: service });
  });
  it.each([undefined, "/models/custom-embedding.gguf"])(
    "routes managed embeddings and preserves media residency (%s)",
    async (modelPath) => {
      const { providerConfig } = fixture;
      providerConfig.params = { mediaModels: { ocr: "ocr", vision: "vision" } };
      providerConfig.localService?.args?.push("--models-max", "1");
      if (modelPath) {
        fixture.providerConfig.models = [];
      }
      const result = await createEmbedding({ ...fixture.options, local: { modelPath } });
      expectCall(mocks.prepareServer, {
        chatModel: { mode: "preserve" },
        configuredChatModelIds: modelPath ? [] : ["gemma-4-e4b-it-q4_k_m"],
        mediaModels: [],
        localService: providerConfig.localService,
        embeddingModelPath: "/models/model.gguf",
        embeddingSha256: "a".repeat(64),
      });
      expect(result.runtime?.cacheKeyData).toEqual({
        provider: "local",
        model: modelPath ?? DEFAULT_MODEL,
      });
      expect(result.runtime?.inlineIndexConcurrency).toBe(1);
      expectCall(mocks.ensureModel, { source: modelPath ?? DEFAULT_MODEL, download: true });
      const provider = expectDefined(result.provider, "local embedding provider");
      expect(provider.maxInputTokens).toBe(2044);
      await expect(provider.embed("hello")).resolves.toEqual([0.6, 0.8]);
      const readFacts = Reflect.get(provider, LOCAL_EMBEDDING_RUNTIME_FACTS);
      expect(readFacts()).toMatchObject(runtimeFacts);
    },
  );

  it.each([
    { dimensions: undefined, expected: [3 / 13, 4 / 13, 12 / 13] },
    { dimensions: 2, expected: [0.6, 0.8] },
  ])("projects local vectors to $dimensions dimensions", async ({ dimensions, expected }) => {
    const vector = [3, 4, 12];
    mocks.genericCreate.mockResolvedValueOnce(embeddingResult(vector, [vector, vector]));
    const result = await createEmbedding({ ...fixture.options, dimensions });
    const provider = expectDefined(result.provider, "local embedding provider");

    await expect(provider.embed("query")).resolves.toEqual(expected);
    await expect(provider.embedBatch(["first", "second"])).resolves.toEqual([expected, expected]);
    expect(provider.dimensions).toBe(dimensions);
    const cacheKeyData = expectDefined(result.runtime?.cacheKeyData, "embedding cache key data");
    expect(cacheKeyData.outputDimensionality).toBe(dimensions);
  });

  it("rejects local vectors shorter than the requested dimensions", async () => {
    const result = await createEmbedding({ ...fixture.options, dimensions: 3 });
    const provider = expectDefined(result.provider, "local embedding provider");
    for (const operation of [
      () => provider.embed("query"),
      () => provider.embedBatch(["document"]),
    ]) {
      await expect(operation()).rejects.toMatchObject({
        code: "INVALID_EMBEDDING_RESPONSE",
        expectedDimensions: 3,
        actualDimensions: 2,
        message: expect.stringContaining("reduce or remove memory.search.outputDimensionality"),
      });
    }
  });

  it.each([
    ["a mutable file", "hf:owner/repo/model.gguf", true],
    ["a branch", "hf:owner/repo/model.gguf#v2", true],
    ["a repository that picks its own file", `hf:owner/repo/#${"c".repeat(40)}`, true],
    ["a file at a pinned commit", `hf:owner/repo/model.gguf#${"c".repeat(40)}`, false],
    ["the built-in model", DEFAULT_MODEL, false],
  ])("ties the index to the weights of %s", async (_name, modelPath, tied) => {
    mocks.hashFile.mockResolvedValue(DEFAULT_SHA256);
    const result = await createEmbedding({ ...fixture.options, local: { modelPath } });
    expect(result.provider?.weightsSha256).toBe(tied ? DEFAULT_SHA256 : undefined);
  });

  it("reapplies embedding A to B to A and injects preset reconciliation", async () => {
    const acquireLocalService = vi.fn(async () => ({ release: vi.fn() }));
    const options = { ...fixture.options, acquireLocalService };
    const provider = fixture.providerConfig;
    provider.baseUrl = "http://127.0.0.1:29434/v1";
    provider.params = { modelCacheDir: "/models/embedding-transition-cache" };
    mocks.ensureModel.mockImplementation(async ({ source }) => source);
    const sequence = ["/models/a.gguf", "/models/b.gguf", "/models/a.gguf"];
    for (const modelPath of sequence) {
      await createEmbedding({ ...options, local: { modelPath } });
    }
    expect(mocks.prepareServer.mock.calls.map(([call]) => call.embeddingModelPath)).toEqual(
      sequence,
    );
    const forwarded = mocks.genericCreate.mock.calls[0]?.[0] as Pick<
      OpenClawPluginApi["runtime"]["llm"],
      "acquireLocalService"
    >;
    const target = { providerId: PROVIDER_ID, baseUrl: "http://127.0.0.1:19432/v1" };
    await forwarded.acquireLocalService?.(target);
    expect(acquireLocalService).toHaveBeenCalledWith(
      { ...target, reconcile: mocks.reconcileServer },
      undefined,
    );
  });

  it("prepares chat before transport independently of an active custom embedding model", async () => {
    const { config: configured, model } = fixture;
    const search = {
      enabled: true,
      provider: "local" as const,
      local: { modelPath: "hf:retired-org/removed-embedding-model-GGUF/embedding.gguf" },
    };
    const config = { ...configured, memory: { search } };
    const order: string[] = [];
    mocks.ensureChat.mockImplementation(async () => {
      order.push("prepare");
    });
    const inner = vi.fn(() => {
      order.push("transport");
      return {} as never;
    });
    for (const hook of ["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const) {
      await wrapChat(hook, config, model, inner)({} as never, { messages: [] }, {});
    }
    expect(order).toEqual(["prepare", "transport", "prepare", "transport"]);
  });

  it.each(["target loads", "target also fails", "other model failed", "two requests at once"])(
    "turns a managed draft off for good after it fails to load: %s",
    async (scenario) => {
      const loadFailed = scenario !== "other model failed";
      const targetLoads = scenario === "target loads" || scenario === "two requests at once";
      const { config, model, providerConfig } = fixture;
      const root = tempDirs.make("llama-draft-load-");
      const target = path.join(root, "target.gguf");
      const preset = path.join(root, "models.ini");
      const recipe = modelCatalog.LLAMA_CPP_MODEL_RECIPES.find((entry) => entry.draft)!;
      const companion = path.join(root, recipe.draft!.artifact.fileName);
      await fs.writeFile(target, "GGUF");
      await fs.writeFile(companion, "GGUF");
      await fs.writeFile(
        preset,
        `version = 1\n[${model.id}]\nmodel = ${target}\n; OpenClaw managed draft companion: ${companion}\nspec-type = draft-dflash2\nspec-draft-model = ${companion}\nn-gpu-layers = all\n`,
      );
      model.params = { modelPath: target, contextSize: 4096 };
      providerConfig.params = { modelCacheDir: root };
      providerConfig.localService!.args = ["--models-preset", preset];
      using recipeLookup = vi.spyOn(modelCatalog, "findLlamaCppModelRecipe");
      recipeLookup.mockReturnValue(recipe);
      using assetLookup = vi.spyOn(assets, "findManagedLlamaServerAsset");
      assetLookup.mockReturnValue({
        ...assets.selectLlamaServerAsset("linux", "x64"),
        backend: "cuda",
      });
      const managed =
        await vi.importActual<typeof import("./src/managed-server.js")>("./src/managed-server.js");
      mocks.ensureChat.mockImplementation(managed.ensureManagedLlamaServerForChat);
      let loadedDraft = true;
      const reloads: boolean[] = [];
      const attempts: boolean[] = [];
      const wrapped = wrapChat("wrapStreamFn", config, model, async () => {
        await managed.reconcileManagedLlamaServer({ baseUrl: providerConfig.baseUrl! });
        attempts.push(loadedDraft);
        const stream = createAssistantMessageEventStream();
        const reply = makeAgentAssistantMessage({
          content: [{ type: "text", text: "target reply" }],
        });
        if (loadedDraft || !targetLoads) {
          failTransportStream({
            stream,
            output: reply,
            error: { status: 500, error: { code: 500, type: "server_error", message: "load" } },
          });
        } else {
          stream.push({ type: "done", reason: "stop", message: reply });
        }
        return stream;
      });
      await withServer(
        (req, res) => {
          if (req.url === "/models?reload=1") {
            loadedDraft = readFileSync(preset, "utf8").includes("spec-draft-model");
            reloads.push(loadedDraft);
          }
          res.writeHead(req.url?.startsWith("/models") ? 200 : 404, {
            "content-type": "application/json",
          });
          res.end(JSON.stringify({ data: [{ id: model.id, status: { failed: loadFailed } }] }));
        },
        async (origin) => {
          providerConfig.baseUrl = `${origin}/v1`;
          if (scenario === "two requests at once") {
            const replies = await Promise.all(
              [0, 1].map(async () => (await wrapped(model, { messages: [] }, {})).result()),
            );
            expect(replies.map((reply) => reply.stopReason)).toEqual(["stop", "stop"]);
            return;
          }
          for (const expected of loadFailed ? [[true, false], [false]] : [[true]]) {
            attempts.length = 0;
            const reply = await (await wrapped(model, { messages: [] }, {})).result();
            expect(attempts).toEqual(expected);
            expect(reply.stopReason).toBe(targetLoads ? "stop" : "error");
          }
        },
      );
      expect(reloads).toEqual(loadFailed ? [true, false] : [true]);
      expect((await fs.readFile(preset, "utf8")).match(/spec-|n-gpu-layers/gu)?.length ?? 0).toBe(
        loadFailed ? 0 : 3,
      );
    },
  );

  it("keeps registered text setup chat-capable when local memory is enabled", async () => {
    const method = expectDefined(registerTextProvider().auth[0], "llama.cpp setup method");
    fixture.providerConfig.models = [];
    const config = { ...fixture.config, memory: { search: { provider: "local" as const } } };
    mocks.detectHardware.mockResolvedValue({
      platform: "linux",
      arch: "x64",
      totalMemoryBytes: 16 * 1024 ** 3,
      availableMemoryBytes: 16 * 1024 ** 3,
      availableDiskBytes: 100 * 1024 ** 3,
      availableRuntimeDiskBytes: 100 * 1024 ** 3,
      sharedDisk: true,
      accelerator: { kind: "cpu", reason: "CPU fixture" },
    });
    mocks.ensureModel.mockImplementation(async ({ source, download }) => {
      if (!download) {
        throw new Error("not cached");
      }
      return source.includes("Qwen3.5-9B-GGUF") ? "/models/chat.gguf" : "/models/embedding.gguf";
    });
    const result = await method.run({
      config,
      prompter: {
        confirm: vi.fn(async () => true),
        note: vi.fn(async () => {}),
        progress: vi.fn(() => ({ update: vi.fn(), stop: vi.fn() })),
      },
      runtime: {},
    } as never);
    expect(result.defaultModel).toBe(`${PROVIDER_ID}/qwen3.5-9b-q4_k_m`);
    expectCall(mocks.prepareServer, {
      chatModel: expect.objectContaining({
        mode: "configure",
        id: "qwen3.5-9b-q4_k_m",
        path: "/models/chat.gguf",
      }),
      embeddingModelPath: "/models/embedding.gguf",
    });
  });

  it.each([false, true])("preserves local index identity (custom=%s)", (custom) => {
    const modelCacheDir = path.join(os.tmpdir(), "managed-llama-models");
    fixture.providerConfig.params = { modelCacheDir };
    const modelPath = custom ? "/models/custom.gguf" : path.join(modelCacheDir, CACHE_FILE);
    const model = custom ? modelPath : DEFAULT_MODEL;
    const aliases = [
      path.join(modelCacheDir, CACHE_FILE),
      path.join(resolveLegacyLlamaCppModelCacheDir(), CACHE_FILE),
      CACHE_FILE,
    ].map((alias) => expect.objectContaining({ model: alias }));
    const identity = resolveIndexIdentity?.({
      ...fixture.options,
      config: custom ? {} : fixture.config,
      model,
      local: { modelPath },
      ...(custom ? { dimensions: 512 } : {}),
    });
    expect(identity).toEqual({
      model,
      cacheKeyData: { provider: "local", model, ...(custom ? { outputDimensionality: 512 } : {}) },
      aliases: custom ? [] : expect.arrayContaining(aliases),
    });
  });

  it("keeps the previous embedding space separate when upgrading the default", () => {
    const modelCacheDir = path.join(os.tmpdir(), "managed-llama-models");
    fixture.providerConfig.params = { modelCacheDir };
    const previousModel =
      "hf:ggml-org/embeddinggemma-300m-qat-q8_0-GGUF/embeddinggemma-300m-qat-Q8_0.gguf";
    const previousFile = "hf_ggml-org_embeddinggemma-300m-qat-Q8_0.gguf";
    const current = resolveIndexIdentity?.(fixture.options);
    expect(current?.model).toBe("hf:ggml-org/embeddinggemma-2-GGUF/embeddinggemma-2-Q8_0.gguf");
    for (const modelPath of [
      previousModel,
      previousFile,
      path.join(modelCacheDir, previousFile),
      path.join(resolveLegacyLlamaCppModelCacheDir(), previousFile),
    ]) {
      const previous = resolveIndexIdentity?.({ ...fixture.options, local: { modelPath } });
      expect(previous?.model).toBe(previousModel);
      expect(previous?.cacheKeyData).toEqual({ provider: "local", model: previousModel });
      expect(current?.aliases?.some((alias) => alias.model === modelPath)).toBe(false);
    }
  });
});
