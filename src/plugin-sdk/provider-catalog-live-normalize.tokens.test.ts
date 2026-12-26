import { describe, expect, it } from "vitest";
import { resolveAnthropicTransportOptions } from "../../packages/ai/src/transports/anthropic-transport-options.js";
import { model as makeCatalogModel } from "../agents/model-catalog-fixtures.test-support.js";
import { parseModelCatalogJson, restorePluginModelSources } from "../agents/model-catalog-json.js";
import { parseRegistryRuntimeModels } from "../agents/sessions/model-registry-runtime-model.js";
import { validateModelsConfig } from "../agents/sessions/model-registry-schema.js";
import { buildOpenAICompatibleLiveModels } from "./provider-catalog-live-normalize.internal.js";
import type { ModelProviderConfig } from "./provider-model-shared.js";

const fallback = {
  baseUrl: "https://api.example.com",
  api: "anthropic-messages",
  models: [],
} as unknown as ModelProviderConfig;

function firstModel(row: Record<string, unknown>, metadataPolicy?: "account" | "configured") {
  const [model] = buildOpenAICompatibleLiveModels(
    [{ object: "model", capabilities: { chat: true }, ...row }],
    fallback,
    undefined,
    undefined,
    metadataPolicy,
  );
  return model;
}

describe("live discovery vendor token-limit fields", () => {
  it("keeps the last equally ranked chat metadata and reconciles audio across duplicates", () => {
    const id = "duplicated";
    const rows = [
      { id, mode: "chat", display_name: "First", input_modalities: ["text"] },
      { id, mode: "embedding", display_name: "Embedding" },
      { id, mode: "chat", display_name: "Last", input_modalities: ["text", "audio"] },
      { id, display_name: "Unspecified" },
    ];
    const models = buildOpenAICompatibleLiveModels(rows, {
      ...fallback,
      api: "openai-completions",
    });
    expect(models).toMatchObject([
      { id, name: "Last", inference: { chat: true, audioInput: false } },
    ]);
    expect(models[0]?.input).not.toContain("audio");
  });

  it.each([false, true])(
    "selects the same eligible deployment for reversed account duplicates %s",
    (reverse) => {
      const id = "routed";
      const rows = [
        {
          id,
          mode: "chat",
          max_input_tokens: 8192,
          max_completion_tokens: 4096,
          parameterCount: 7_000_000_000,
        },
        {
          id,
          mode: "chat",
          max_input_tokens: 8192,
          model_info: { max_output_tokens: 2048 },
          parameterCount: 14_000_000_000,
        },
        { id, mode: "chat", max_input_tokens: 16384, model_info: { max_output_tokens: 1024 } },
        { id, mode: "embedding", max_input_tokens: 256, max_output_tokens: 64 },
        { id, mode: "chat", max_input_tokens: 128, max_output_tokens: 32, enabled: false },
      ];
      const models = buildOpenAICompatibleLiveModels(
        reverse ? rows.toReversed() : rows,
        fallback,
        undefined,
        undefined,
        "account",
      );
      expect(models).toHaveLength(1);
      expect(models[0]).toMatchObject({ id, contextWindow: 8192, maxTokens: 1024 });
      expect(models[0]?.inference?.chat).not.toBe(false);
      expect(models[0]).not.toHaveProperty("parameterCount");
    },
  );

  it("fills an omitted seed window from the matching live row", () => {
    const [model] = buildOpenAICompatibleLiveModels(
      [{ id: "transport-only", object: "model", context_window: 262_144 }],
      {
        ...fallback,
        models: [makeCatalogModel("transport-only", "Transport only", { maxTokens: 8192 })],
      },
    );

    expect(model?.contextWindow).toBe(262_144);
  });

  it("reads Anthropic's max_input_tokens and max_tokens", () => {
    const model = firstModel({
      id: "claude-future-1",
      max_input_tokens: 1_000_000,
      max_tokens: 128_000,
    });
    expect(model?.contextWindow).toBe(1_000_000);
    expect(model?.maxTokens).toBe(128_000);
  });

  it("still prefers completion-specific output names when a row carries both", () => {
    const model = firstModel({
      id: "dual-field-model",
      context_length: 200_000,
      max_completion_tokens: 16_000,
      max_tokens: 999_999,
    });
    expect(model?.contextWindow).toBe(200_000);
    expect(model?.maxTokens).toBe(16_000);
  });

  it("leaves OpenAI-shaped rows resolving exactly as before", () => {
    const model = firstModel({
      id: "openai-shaped-model",
      context_window: 128_000,
      max_output_tokens: 32_000,
    });
    expect(model?.contextWindow).toBe(128_000);
    expect(model?.maxTokens).toBe(32_000);
  });

  it.each([undefined, 32_768, 65_536])(
    "preserves account output limits through catalog serialization (%s)",
    (limit) => {
      const model = firstModel(
        {
          id: "bare-model",
          reasoning: true,
          ...(limit === undefined ? {} : { max_tokens: limit }),
        },
        "account",
      );
      expect(model?.contextWindow).toBe(128_000);
      expect(model?.maxTokens).toBe(limit ?? 32_768);
      const stored = parseModelCatalogJson(
        JSON.stringify({
          generatedBy: "openclaw-plugin-model-catalog-v1",
          providers: {
            compatible: { api: "anthropic-messages", baseUrl: fallback.baseUrl, models: [model] },
          },
        }),
      );
      restorePluginModelSources(stored, {});
      if (!validateModelsConfig.Check(stored)) {
        throw new Error("Expected a valid serialized catalog");
      }
      const [runtime] = parseRegistryRuntimeModels(stored.providers, new Map());
      if (!runtime) {
        throw new Error("Expected a catalog runtime model");
      }
      const anthropic = { ...runtime, api: "anthropic-messages" as const };
      expect(resolveAnthropicTransportOptions(anthropic, { reasoning: "off" }).maxTokens).toBe(
        limit ?? 32_000,
      );
      expect(resolveAnthropicTransportOptions(anthropic, { reasoning: "max" }).maxTokens).toBe(
        limit ?? 32_768,
      );
    },
  );

  it("keeps half of a small advertised window for input", () => {
    const model = firstModel({ id: "small-model", context_length: 32_768 });
    expect(model?.contextWindow).toBe(32_768);
    expect(model?.maxTokens).toBe(16_384);
  });
});
