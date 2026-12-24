import assert from "node:assert/strict";
import { MAX_TIMER_TIMEOUT_MS } from "openclaw/plugin-sdk/number-runtime";
import { afterEach, expect, it, vi } from "vitest";
import {
  buildHuggingfaceProvider,
  discoverHuggingfaceModels,
  HUGGINGFACE_MODEL_CATALOG,
} from "./api.js";

function stubModels(data: unknown[], status = 200) {
  const fetchModels = vi.fn(async () => Response.json({ data }, { status }));
  vi.stubGlobal("fetch", fetchModels);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([503, 200])("keeps the advisory catalog for HTTP %s with no rows", async (status) => {
  stubModels([], status);
  await expect(buildHuggingfaceProvider("synthetic-key")).resolves.toMatchObject({
    models: HUGGINGFACE_MODEL_CATALOG,
  });
});

it("recognizes listed NemoChonk previews without overriding route restrictions", async () => {
  const nano = "mistralai/NemoChonk-Nano-95B-A7B-Preview";
  const flash = "mistralai/NemoChonk-Flash-422B-A24B-Preview";
  stubModels([
    { id: nano, providers: [{ context_length: 65536, supports_tools: false }] },
    { id: flash, reasoning: null, architecture: { input_modalities: ["text"] } },
  ]);
  const models = await discoverHuggingfaceModels("synthetic-key");
  expect(models).toMatchObject([
    {
      id: nano,
      input: ["text", "image"],
      reasoning: true,
      contextWindow: 65536,
      compat: { supportsTools: false, thinkingLevels: ["low", "high", "max"] },
    },
    { id: flash, reasoning: false, input: ["text"] },
  ]);
  expect(models[1]?.compat?.thinkingRequired).toBeUndefined();
});

it("does not offer an effort selector when no live route accepts it", async () => {
  const id = "mistralai/NemoChonk-Nano-95B-A7B-Preview";
  stubModels([
    {
      id,
      providers: [
        { supported_parameters: ["tools"] },
        { status: "error", supported_parameters: ["reasoning_effort"] },
      ],
    },
  ]);
  const [model] = await discoverHuggingfaceModels("synthetic-key");
  expect(model?.reasoning).toBe(false);
  expect(model?.compat?.thinkingLevels).toBeUndefined();
});

it("respects nested capability denials on a sparse Hugging Face route", async () => {
  const id = "mistralai/NemoChonk-Nano-95B-A7B-Preview";
  stubModels([
    { id, capabilities: { image_input: { supported: false }, thinking: { supported: false } } },
  ]);
  const [model] = await discoverHuggingfaceModels("synthetic-key");
  expect(model).toMatchObject({ id, input: ["text"], reasoning: false });
  expect(model?.compat?.thinkingLevels).toBeUndefined();
});

it("limits preview effort selection to the Hugging Face route", async () => {
  const id = "mistralai/NemoChonk-Flash-422B-A24B-Preview";
  stubModels([
    {
      id,
      reasoning: { mandatory: true, supported_efforts: ["low", "high"], default_effort: "low" },
    },
  ]);
  const [model] = await discoverHuggingfaceModels("synthetic-key");
  expect(model).toMatchObject({
    id,
    reasoning: true,
    compat: {
      thinkingLevels: ["low", "high"],
      defaultThinkingLevel: "low",
      supportedReasoningEfforts: ["low", "high"],
    },
  });
  expect(model?.thinkingLevelMap?.max).not.toBe("max");
});

it("limits discovered models to every available route regardless of provider order", async () => {
  const bundledModel = HUGGINGFACE_MODEL_CATALOG[0]!;
  stubModels([
    {
      id: "Qwen/Qwen3.8-2.4T-A95B",
      providers: [{ context_length: 1010000 }, { context_length: 262144 }],
    },
    {
      id: "test/reversed-provider-order",
      providers: [{ context_length: 262144 }, { context_length: 1010000 }],
    },
    {
      id: bundledModel.id,
      name: "Upstream name must not replace bundled metadata",
      architecture: { input_modalities: ["text", "image"] },
      providers: [
        { status: "error", context_length: 16000 },
        { context_length: 96000 },
        { context_length: 0 },
        { context_length: 64000, supports_tools: true },
      ],
    },
  ]);
  const models = await discoverHuggingfaceModels("hf_test_token");
  expect(models.map(({ id, contextWindow }) => ({ id, contextWindow }))).toEqual([
    { id: "Qwen/Qwen3.8-2.4T-A95B", contextWindow: 262144 },
    { id: "test/reversed-provider-order", contextWindow: 262144 },
    { id: bundledModel.id, contextWindow: 64000 },
  ]);
  expect(models[2]).toEqual({
    ...bundledModel,
    inference: { chat: true, audioInput: false },
    contextWindow: 64000,
  });
});

it("bounds output by every available route, the context and the model default", async () => {
  const bundled = HUGGINGFACE_MODEL_CATALOG[0]!;
  const providers = [
    { status: "error", max_completion_tokens: 256, context_length: 1024 },
    { context_length: 64000, max_completion_tokens: 8192 },
    { context_length: 128000, max_completion_tokens: 4096 },
  ];
  stubModels([
    { id: "test/routed", providers },
    { id: "test/reversed", providers: providers.toReversed() },
    { id: bundled.id, providers },
    { id: "test/short", providers: [{ context_length: 2048, max_completion_tokens: 4096 }] },
    { id: "test/long", providers: [{ context_length: 64000, max_completion_tokens: 60000 }] },
    {
      id: "test/invalid",
      providers: [
        { max_completion_tokens: 0 },
        { max_completion_tokens: 1.5 },
        { max_completion_tokens: -1 },
        { max_completion_tokens: "64" },
      ],
    },
  ]);
  const models = await discoverHuggingfaceModels("synthetic-key");
  expect(models.map(({ contextWindow, maxTokens }) => [contextWindow, maxTokens])).toEqual([
    [64000, 4096],
    [64000, 4096],
    [64000, 4096],
    [2048, 2048],
    [64000, 32000],
    [131072, 32768],
  ]);
  expect(models[2]).toEqual({ ...bundled, contextWindow: 64000, maxTokens: 4096 });
  expect(HUGGINGFACE_MODEL_CATALOG[0]?.maxTokens).toBe(8192);
});

it("keeps non-chat listings out of chat without losing router metadata", async () => {
  const bundled = HUGGINGFACE_MODEL_CATALOG[0]!;
  stubModels([
    {
      id: bundled.id,
      architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] },
      providers: [{ context_length: 64000, supports_tools: false }],
    },
    { id: "test/encoder", type: "embedding" },
    { id: "test/mixed", architecture: { output_modalities: ["image", "text"] } },
    { id: "test/unspecified" },
  ]);
  const models = await discoverHuggingfaceModels("synthetic-key");
  expect(models[0]).toEqual({
    ...bundled,
    inference: { chat: false },
    contextWindow: 64000,
    compat: { ...bundled.compat, supportsTools: false },
  });
  expect(
    models.filter((model) => model.inference?.chat !== false).map((model) => model.id),
  ).toEqual(["test/mixed", "test/unspecified"]);
  expect(models[1]).toMatchObject({ id: "test/encoder", inference: { chat: false } });
});

it("uses only eligible siblings as evidence for uncertain chat listings", async () => {
  const bundled = HUGGINGFACE_MODEL_CATALOG[0]!;
  stubModels([
    { id: "z/other", type: "language" },
    { id: "z/whisper-light" },
    { id: "a/chat", type: "chat" },
    { id: bundled.id, type: "language" },
    { id: "a/explicit", type: "language", architecture: { output_modalities: ["text"] } },
    { id: "a/unknown" },
  ]);
  const models = await discoverHuggingfaceModels("synthetic-key");
  expect(models.map((model) => model.id)).toEqual([
    "z/other",
    "z/whisper-light",
    "a/chat",
    bundled.id,
    "a/explicit",
    "a/unknown",
  ]);
  const unlikely = { chat: true, chatEvidence: "unlikely" };
  expect(models.map((model) => model.inference)).toEqual([
    unlikely,
    unlikely,
    undefined,
    bundled.inference,
    undefined,
    undefined,
  ]);

  stubModels([
    { id: "z/other", type: "language" },
    { id: "a/chat", type: "chat", enabled: false },
    { id: "z/other", type: "chat" },
  ]);
  const only = await discoverHuggingfaceModels("synthetic-key");
  expect(only.map((model) => model.inference)).toEqual([undefined]);
});

it.each([
  [4_000_000_000, 70_000_000_000],
  [70_000_000_000, 4_000_000_000],
  [4_000_000_000, undefined],
  [undefined, 4_000_000_000],
] as const)("withholds ambiguous router sizes (%s and %s)", async (first, last) => {
  const id = "test/chat";
  stubModels([
    { id, type: "chat", parameterCount: first, name: "First" },
    { id, type: "chat", parameterCount: last, name: "Last" },
    { id, type: "chat", parameterCount: first },
  ]);
  const [model] = await discoverHuggingfaceModels("synthetic-key");
  expect(model?.name).toBe("First");
  expect(model?.parameterCount).toBeUndefined();
});

it("keeps confirmed sizes despite disabled listings", async () => {
  const id = "test/chat";
  const parameterCount = 4_000_000_000;
  stubModels([
    { id, enabled: false, parameterCount: 70_000_000_000 },
    { id, parameterCount },
    { id, parameterCount, deprecated: true },
    { id, parameterCount },
  ]);
  const [model] = await discoverHuggingfaceModels("synthetic-key");
  expect(model?.parameterCount).toBe(parameterCount);
});

it("keeps the first eligible duplicate and ignores disabled metadata", async () => {
  const id = "test/routed";
  stubModels([
    { id, active: false, type: "embedding" },
    { id, type: "chat", providers: [{ context_length: 32000 }] },
    { id, type: "embedding", providers: [{ context_length: 8000 }] },
  ]);
  const models = await discoverHuggingfaceModels("synthetic-key");
  expect(models).toHaveLength(1);
  expect(models[0]).toMatchObject({ id, contextWindow: 32000 });
  expect(models[0]?.inference?.chat).not.toBe(false);
});

it("disables tools whenever an available route explicitly rejects them", async () => {
  stubModels([
    {
      id: "test/no-tools-vision",
      architecture: { input_modalities: ["text", "image"] },
      providers: [
        { context_length: 96000, supports_tools: false },
        { context_length: 64000, supports_tools: false },
      ],
    },
    ...Object.entries({
      "mixed-routes": [{ supports_tools: false }, { supports_tools: true }],
      "reversed-mixed-routes": [{ supports_tools: true }, { supports_tools: false }],
      "unknown-route": [{ supports_tools: false }, { context_length: 48000 }],
      "errored-route": [
        { status: "error", context_length: 262144, supports_tools: true },
        { status: "live", context_length: 32000, supports_tools: false },
      ],
      "errored-unsupported-route": [
        { status: "error", supports_tools: false },
        { status: "live", supports_tools: true },
      ],
      "unknown-only": [{}],
      tools: [{ supports_tools: true }],
    }).map(([id, providers]) => ({ id: `test/${id}`, providers })),
    { id: "test/no-routes" },
  ]);
  const models = await discoverHuggingfaceModels("hf_test_token");
  expect(
    models.map(({ id, input, contextWindow, compat }) => [id, input, contextWindow, compat]),
  ).toEqual([
    ["test/no-tools-vision", ["text", "image"], 64000, { supportsTools: false }],
    ["test/mixed-routes", ["text"], 131072, { supportsTools: false }],
    ["test/reversed-mixed-routes", ["text"], 131072, { supportsTools: false }],
    ["test/unknown-route", ["text"], 48000, { supportsTools: false }],
    ["test/errored-route", ["text"], 32000, { supportsTools: false }],
    ["test/errored-unsupported-route", ["text"], 131072, undefined],
    ["test/unknown-only", ["text"], 131072, undefined],
    ["test/tools", ["text"], 131072, undefined],
    ["test/no-routes", ["text"], 131072, undefined],
  ]);
});

it("honors listed restrictions on bundled models", async () => {
  const bundled = HUGGINGFACE_MODEL_CATALOG.find((model) => model.input.includes("image"));
  assert(bundled?.reasoning);
  for (const denial of [
    { reasoning: null, architecture: { input_modalities: ["text"] } },
    { capabilities: { image_input: { supported: false }, thinking: { supported: false } } },
    { supported_parameters: ["tools"], architecture: { input_modalities: [] } },
  ]) {
    stubModels([{ id: bundled.id, ...denial }]);
    const [model] = await discoverHuggingfaceModels("synthetic-key");
    expect(model).toMatchObject({ id: bundled.id, reasoning: false, input: ["text"] });
  }

  stubModels([{ id: bundled.id }]);
  const [sparse] = await discoverHuggingfaceModels("synthetic-key");
  expect(sparse).toMatchObject({ reasoning: true, input: ["text", "image"] });
});

it("keeps reasoning available for listed bundled router models", async () => {
  const rows = [
    { id: "deepseek-ai/DeepSeek-V3.1", reasoning: { mandatory: false } },
    { id: "openai/gpt-oss-120b", reasoning: { mandatory: true, default_effort: "medium" } },
  ];
  stubModels(rows);
  const { models } = await buildHuggingfaceProvider("synthetic-key");
  expect(models.map(({ id, reasoning }) => ({ id, reasoning }))).toEqual(
    rows.map(({ id }) => ({ id, reasoning: true })),
  );
});

it("takes reasoning from the listing's reasoning object, not the model id", async () => {
  stubModels([
    { id: "test/plain-9b", reasoning: { mandatory: false, default_enabled: true } },
    { id: "test/r1-reasoner-thinking", reasoning: null },
    { id: "test/unlisted" },
  ]);
  const models = await discoverHuggingfaceModels("hf_test_token");
  expect(models.map(({ id, reasoning }) => [id, reasoning])).toEqual([
    ["test/plain-9b", true],
    ["test/r1-reasoner-thinking", false],
    ["test/unlisted", false],
  ]);
});

it.each([
  { label: "default", timeoutMs: undefined, expected: 30_000 },
  { label: "custom", timeoutMs: 25_000, expected: 25_000 },
  { label: "oversized", timeoutMs: Number.MAX_SAFE_INTEGER, expected: MAX_TIMER_TIMEOUT_MS },
])("bounds the $label discovery timeout", async ({ timeoutMs, expected }) => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.spyOn(performance, "now").mockReturnValue(0);
  const started = Promise.withResolvers<void>();
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal(
    "fetch",
    vi.fn((_url, init?: RequestInit) => {
      const signal = init?.signal;
      assert(signal, "Discovery transport requires cancellation");
      signal.addEventListener(
        "abort",
        () => {
          const reason: unknown = signal.reason;
          assert(reason instanceof Error);
          response.reject(reason);
        },
        { once: true },
      );
      started.resolve();
      return response.promise;
    }),
  );

  const outcome = expect(
    discoverHuggingfaceModels("hf_test_token", timeoutMs, { discoveryMode: "strict" }),
  ).rejects.toMatchObject({ name: "TimeoutError" });
  await started.promise;
  await vi.advanceTimersByTimeAsync(expected - 1);
  expect(vi.mocked(fetch).mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await outcome;
});

it("preserves advertised audio input modalities and honors explicit audio denials in Hugging Face", async () => {
  const bundled = HUGGINGFACE_MODEL_CATALOG[0]!;
  const secondBundled = HUGGINGFACE_MODEL_CATALOG[1]!;
  stubModels([
    {
      id: "vendor/omni-audio",
      architecture: { input_modalities: ["text", "image", "audio"] },
      providers: [{ context_length: 64000 }],
    },
    {
      id: "vendor/denied-audio",
      architecture: { input_modalities: ["text", "image", "audio"] },
      capabilities: { audio_input: { supported: false } },
      providers: [{ context_length: 64000 }],
    },
    {
      id: bundled.id,
      architecture: { input_modalities: ["text", "audio"] },
      providers: [{ context_length: 64000 }],
    },
    {
      id: secondBundled.id,
      architecture: { input_modalities: ["text", "audio"] },
      capabilities: { audio_input: { supported: false } },
      providers: [{ context_length: 64000 }],
    },
  ]);
  const models = await discoverHuggingfaceModels("hf_test_token");
  const byId = new Map(models.map((model) => [model.id, model]));
  expect(byId.get("vendor/omni-audio")?.input).toEqual(["text", "image", "audio"]);
  expect(byId.get("vendor/denied-audio")?.input).toEqual(["text", "image"]);
  expect(byId.get(bundled.id)?.input).toContain("audio");
  expect(byId.get(secondBundled.id)?.input).not.toContain("audio");

  const audioRow = {
    id: "vendor/dup-omni",
    architecture: { input_modalities: ["text", "audio"] },
    providers: [{ context_length: 64000 }],
  };
  const deniedRow = {
    id: "vendor/dup-omni",
    capabilities: { audio_input: { supported: false } },
    providers: [{ context_length: 64000 }],
  };
  for (const pair of [
    [audioRow, deniedRow],
    [deniedRow, audioRow],
  ]) {
    stubModels([
      ...pair,
      {
        id: "vendor/dup-ignored",
        capabilities: { completion_chat: true },
        architecture: { input_modalities: ["text", "audio"] },
        providers: [{ context_length: 64000 }],
      },
      {
        id: "vendor/dup-ignored",
        active: false,
        capabilities: { audio_input: { supported: false } },
      },
      {
        id: "vendor/dup-ignored",
        capabilities: { completion_chat: false, audio_input: { supported: false } },
      },
    ]);
    const discovered = await discoverHuggingfaceModels("hf_test_token");
    const map = new Map(discovered.map((model) => [model.id, model]));
    expect(map.get("vendor/dup-omni")?.input).toEqual(["text"]);
    expect(map.get("vendor/dup-omni")?.inference).toMatchObject({ chat: true, audioInput: false });
    expect(map.get("vendor/dup-ignored")?.input).toEqual(["text", "audio"]);
  }

  const grantRow = {
    id: "vendor/dup-grant",
    architecture: { input_modalities: ["text", "audio"] },
    providers: [{ context_length: 64000 }],
  };
  const omittedRow = {
    id: "vendor/dup-grant",
    providers: [{ context_length: 64000 }],
  };
  for (const pair of [
    [grantRow, omittedRow],
    [omittedRow, grantRow],
  ]) {
    stubModels(pair);
    const discovered = await discoverHuggingfaceModels("hf_test_token");
    expect(discovered[0]?.input).toEqual(["text", "audio"]);
  }

  const nonChatDup = {
    id: "vendor/dup-chat-vs-embed",
    capabilities: { completion_chat: false, audio_input: { supported: false } },
    providers: [{ context_length: 64000 }],
  };
  const chatAudioDup = {
    id: "vendor/dup-chat-vs-embed",
    capabilities: { completion_chat: true },
    architecture: { input_modalities: ["text", "audio"] },
    providers: [{ context_length: 64000 }],
  };
  for (const pair of [
    [nonChatDup, chatAudioDup],
    [chatAudioDup, nonChatDup],
  ]) {
    stubModels(pair);
    const discovered = await discoverHuggingfaceModels("hf_test_token");
    expect(discovered[0]?.input).toEqual(["text", "audio"]);
    expect(discovered[0]?.inference?.chat).not.toBe(false);
  }

  const bareAudioDup = {
    id: "vendor/dup-bare-vs-embed",
    architecture: { input_modalities: ["text", "audio"] },
    providers: [{ context_length: 64000 }],
  };
  const explicitNonChatDup = {
    id: "vendor/dup-bare-vs-embed",
    capabilities: { completion_chat: false },
    providers: [{ context_length: 64000 }],
  };
  for (const pair of [
    [bareAudioDup, explicitNonChatDup],
    [explicitNonChatDup, bareAudioDup],
  ]) {
    stubModels(pair);
    const discovered = await discoverHuggingfaceModels("hf_test_token");
    expect(discovered[0]?.inference?.chat).toBe(false);
    expect(discovered[0]?.input).toEqual(["text"]);
  }
});
