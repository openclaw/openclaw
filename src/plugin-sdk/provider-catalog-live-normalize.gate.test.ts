import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import { makeConfiguredModel } from "../agents/test-helpers/provider-model-fixture.js";
import {
  buildOpenAICompatibleLiveModels,
  readLiveModelChatCapability,
} from "./provider-catalog-live-normalize.internal.js";
import type { ModelProviderConfig } from "./provider-model-shared.js";

const fallback = {
  baseUrl: "https://api.example.com",
  api: "anthropic-messages",
  models: [
    makeConfiguredModel({
      id: "known-model",
      name: "Known",
      cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
      contextWindow: 1_000_000,
      maxTokens: 128_000,
    }),
  ],
} as unknown as ModelProviderConfig;

const rows = [
  { id: "known-model", object: "model" },
  { id: "brand-new-model", object: "model", capabilities: { chat: true } },
];

describe("live discovery unknown-model gate", () => {
  it.each([
    {
      name: "OpenAI bare rows are unknown; a non-text family id is only unlikely chat",
      rows: [
        { id: "vendor-chat-9", object: "model", created: 1, owned_by: "system" },
        { id: "vendor-embed-small", object: "model", created: 1, owned_by: "system" },
      ],
      shown: ["vendor-chat-9"],
      unlikely: ["vendor-embed-small"],
    },
    {
      name: "Vercel reranking kind beats its text output",
      rows: [
        { id: "acme/ranker-5", type: "reranking", modalities: { output: ["text"] } },
        { id: "acme/lm-5", type: "language", modalities: { output: ["text"] } },
      ],
      shown: ["acme/lm-5"],
    },
    {
      name: "DeepInfra metadata.tags",
      rows: [
        { id: "acme/bge-small", metadata: { tags: ["embed"] } },
        { id: "acme/voice-1", metadata: { tags: ["tts"] } },
        { id: "acme/seed-2", metadata: { tags: ["chat", "reasoning"] } },
      ],
      shown: ["acme/seed-2"],
    },
    {
      name: "Venice type",
      rows: [
        { id: "venice-llm", type: "text" },
        { id: "venice-song", type: "music" },
      ],
      shown: ["venice-llm"],
    },
    {
      name: "only chat endpoints override an explicit non-chat mode",
      rows: [
        { id: "a", mode: "image_generation", endpoints: ["/images/generate"] },
        { id: "b", mode: "video_generation", capabilities: ["generate"] },
        { id: "c", mode: "music", features: ["generate"] },
        { id: "d", mode: "embedding", supported_endpoints: ["generate"] },
        { id: "e", mode: "completion", supported_endpoints: ["/v1/completions"] },
        { id: "f", mode: "image_generation", supported_endpoints: ["/v1/chat/completions"] },
        { id: "g", mode: "reranking", endpoints: ["/v1/responses"] },
        { id: "h", mode: "text-generation", endpoints: ["generate"] },
        { id: "i", mode: "embedding", capabilities: ["completion_chat"] },
        { id: "j", endpoints: ["generate"] },
        { id: "k", capabilities: ["embedding", "completion"] },
        {
          id: "l",
          mode: "music",
          features: ["generate"],
          supported_endpoints: ["/v1/chat/completions"],
        },
      ],
      shown: ["f", "g", "h", "i", "j", "k", "l"],
    },
    {
      name: "LiteLLM mode",
      rows: [
        { id: "proxy-chat", object: "model", mode: "chat" },
        { id: "proxy-vectors", object: "model", mode: "embedding" },
        { id: "proxy-legacy", object: "model", mode: "completion" },
      ],
      shown: ["proxy-chat"],
    },
    {
      name: "LiteLLM completion mode is non-chat without a chat sibling",
      rows: [{ id: "proxy-legacy", object: "model", mode: "completion" }],
      shown: [],
    },
    {
      name: "Together language is unlikely chat only in a listing that names a chat type",
      rows: [
        { id: "together/llama-instruct", type: "chat" },
        { id: "together/llama-base", type: "language" },
      ],
      shown: ["together/llama-instruct"],
      unlikely: ["together/llama-base"],
    },
    {
      name: "NVIDIA mixed rows leave bare rows unknown",
      rows: [
        { id: "nv/vision-1", model_type: "vlm" },
        { id: "nv/llama-4" },
        { id: "nv/coder-2", model_type: "embedding" },
      ],
      shown: ["nv/llama-4", "nv/vision-1"],
    },
  ])("$name", ({ rows: listing, shown, unlikely = [] }) => {
    const models = buildOpenAICompatibleLiveModels(listing, { ...fallback, models: [] });
    const ids = (inference: unknown) =>
      models.filter((m) => isDeepStrictEqual(m.inference, inference)).map((m) => m.id);
    expect(ids(undefined)).toEqual(shown);
    expect(ids({ chat: true, chatEvidence: "unlikely" })).toEqual(unlikely);
    expect(ids({ chat: false })).toHaveLength(listing.length - shown.length - unlikely.length);
  });

  it.each([
    { policy: undefined, siblingInput: ["text", "image"] },
    { policy: "configured", siblingInput: ["text"] },
  ] as const)("scopes fallback image metadata with policy $policy", ({ policy, siblingInput }) => {
    const models = buildOpenAICompatibleLiveModels(
      [
        { id: "known-model", model_type: "vlm" },
        { id: "known-model-text", model_type: "llm" },
      ],
      {
        ...fallback,
        models: [{ ...fallback.models[0]!, input: ["text", "image"] }],
      },
      undefined,
      undefined,
      policy,
    );
    expect(models.map(({ id, input }) => ({ id, input }))).toEqual([
      { id: "known-model", input: ["text", "image"] },
      { id: "known-model-text", input: siblingInput },
    ]);
  });

  it("applies a provider prior to bare uncatalogued rows only", () => {
    const listing = [
      { id: "known-model", object: "model" },
      { id: "Vendor-Speech2", object: "model" },
      { id: "vendor-chat-2", object: "model", capabilities: { chat: true } },
      { id: "vendor-voice", object: "model", output_modalities: ["audio"] },
    ];
    const models = buildOpenAICompatibleLiveModels(listing, fallback, undefined, "unlikely");
    expect(Object.fromEntries(models.map((m) => [m.id, m.inference]))).toEqual({
      "known-model": undefined,
      "Vendor-Speech2": { chat: true, chatEvidence: "unlikely" },
      "vendor-chat-2": undefined,
      "vendor-voice": { chat: false },
    });
  });

  it.each(["generate", "/images/generate", "/v1/completions"])(
    "keeps %s unknown without a model kind",
    (endpoint) => {
      expect(readLiveModelChatCapability({ supported_endpoints: [endpoint] })).toBeUndefined();
    },
  );

  it("does not read Together's language type as chat on its own", () => {
    expect(readLiveModelChatCapability({ id: "base", type: "language" })).toBeUndefined();
  });

  it("drops only the ids the manifest does not publish when the gate rejects", () => {
    const seen: string[] = [];
    const models = buildOpenAICompatibleLiveModels(rows, fallback, ({ id }) => {
      seen.push(id);
      return false;
    });
    expect(models).toEqual([fallback.models[0]]);
    expect(seen).toEqual(["brand-new-model"]);
  });

  it("admits unknown ids the gate accepts", () => {
    const ids = buildOpenAICompatibleLiveModels(rows, fallback, () => true).map((m) => m.id);
    expect(ids).toEqual(["brand-new-model", "known-model"]);
  });

  it("retires a row when any retire flag is set behind a defined earlier flag", () => {
    const listing = [
      { id: "known-model", object: "model" },
      { id: "masked-retired", object: "model", archived: false, deprecated: true },
      { id: "plain-deprecated", object: "model", deprecated: true },
      { id: "plain-archived", object: "model", archived: true },
    ];
    const ids = buildOpenAICompatibleLiveModels(listing, fallback).map((m) => m.id);
    expect(ids).toEqual(["known-model"]);
  });
});

describe("live listing reasoning without row metadata", () => {
  it.each([
    "mistralai/NemoChonk-Nano-95B-A7B-Preview",
    "nemochonk-flash-422b-a24b-preview",
    "mistralai/mistral-5-nano",
    "mistralai/mistral-5-flash",
  ])("fills sparse chat capabilities for %s without importing vendor pricing or limits", (id) => {
    const route = {
      ...fallback,
      api: "openai-completions" as const,
      models: [
        makeConfiguredModel({
          id: "mistralai/other",
          name: "Other",
          reasoning: false,
          input: ["text"],
        }),
      ],
    };
    const [model] = buildOpenAICompatibleLiveModels(
      [{ id, context_length: 24576, max_completion_tokens: 4096 }],
      route,
    );
    expect(model).toMatchObject({
      id,
      input: ["text", "image"],
      reasoning: true,
      contextWindow: 24576,
      maxTokens: 4096,
      cost: { input: 0, output: 0 },
      compat: { thinkingLevels: ["low", "high", "max"], defaultThinkingLevel: "high" },
      thinkingLevelMap: { xhigh: "max" },
    });
    expect(model?.compat?.supportsTemperature).toBeUndefined();
    const [restricted] = buildOpenAICompatibleLiveModels(
      [{ id, input_modalities: ["text"], reasoning: false }],
      route,
    );
    expect(restricted).toMatchObject({ input: ["text"], reasoning: false });
    expect(restricted?.compat?.thinkingLevels).toBeUndefined();
    const [toolsOnly] = buildOpenAICompatibleLiveModels(
      [{ id, supported_parameters: ["tools"] }],
      route,
    );
    expect(toolsOnly?.reasoning).toBe(false);
    expect(toolsOnly?.compat?.supportsReasoningEffort).toBeUndefined();
  });

  it("takes reasoning from the bundled model row, never from the id's wording", () => {
    const listed = buildOpenAICompatibleLiveModels(
      [
        { id: "deepseek-ai/DeepSeek-V4-Pro", object: "model" },
        { id: "acme-reasoning-9", object: "model" },
      ],
      { ...fallback, models: [] },
    );
    expect(listed.map(({ id, reasoning }) => ({ id, reasoning }))).toEqual([
      { id: "acme-reasoning-9", reasoning: false },
      { id: "deepseek-ai/DeepSeek-V4-Pro", reasoning: true },
    ]);
  });
});

it("marks explicit embedding-only capabilities as non-chat without hiding mixed chat rows", () => {
  const capabilityRows = [
    { id: "mlx-community/all-MiniLM-L6-v2-4bit", capabilities: ["embedding"] },
    { id: "mixed-model", capabilities: ["text", "embedding"] },
    { id: "unknown-model", capabilities: ["tools"] },
  ];
  expect(
    Object.fromEntries(
      buildOpenAICompatibleLiveModels(capabilityRows, fallback).map((model) => [
        model.id,
        model.inference,
      ]),
    ),
  ).toEqual({
    "mlx-community/all-MiniLM-L6-v2-4bit": { chat: false },
    "mixed-model": undefined,
    "unknown-model": { chat: true, chatEvidence: "unlikely" },
  });
});
