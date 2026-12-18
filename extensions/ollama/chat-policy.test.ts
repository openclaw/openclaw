import { expectDefined } from "@openclaw/normalization-core";
import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import { createModelProviderConfig } from "../test-support/model-provider-config.test-support.js";
import plugin from "./index.js";
import { createModel } from "./model.test-support.js";
import { buildOllamaChatRequest } from "./src/stream.runtime.js";

const localBaseUrl = "http://127.0.0.1:11434";
const cloudBaseUrl = "https://ollama.com";
function registerProvider() {
  return expectDefined(
    capturePluginRegistration(plugin).providers.find((entry) => entry.id === "ollama"),
    "Ollama provider",
  );
}

it("selects Ollama chat limits and off effort before serializing compatible requests", () => {
  const provider = registerProvider();
  const model: ProviderRuntimeModel = {
    ...createModel("local", "Local", { reasoning: true }),
    provider: "ollama",
    api: "openai-completions",
    baseUrl: localBaseUrl + "/v1",
  };
  const resolve = (overrides: Partial<ProviderRuntimeModel> = {}) => {
    const selected = { ...model, ...overrides };
    return (
      provider.normalizeResolvedModel?.({
        provider: selected.provider,
        modelId: selected.id,
        model: selected,
        config: {
          models: {
            providers: { ollama: { baseUrl: localBaseUrl, api: "openai-completions", models: [] } },
          },
        },
      }) ?? selected
    ).compat;
  };
  expect(resolve({ compat: { supportsTools: true } })).toMatchObject({
    supportsTools: true,
    maxTokensField: "max_tokens",
    reasoningEffortMap: { off: "none", none: "none" },
  });
  const explicit = {
    maxTokensField: "max_completion_tokens",
    reasoningEffortMap: { off: "minimal" },
  } as const;
  expect(resolve({ compat: explicit })).toEqual(explicit);
  expect(resolve({ reasoning: false })?.reasoningEffortMap).toBeUndefined();
  expect(resolve({ thinkingLevelMap: { off: null } })?.reasoningEffortMap).toBeUndefined();
  expect(
    resolve({ compat: { supportsReasoningEffort: false } })?.reasoningEffortMap,
  ).toBeUndefined();
  expect(
    resolve({ compat: { supportedReasoningEfforts: ["low"] } })?.reasoningEffortMap,
  ).toBeUndefined();
  expect(resolve({ baseUrl: cloudBaseUrl + "/v1" })).toBeUndefined();
  expect(resolve({ baseUrl: "https://api.ollama.com/v1" })).toBeUndefined();
  expect(resolve({ provider: "ollama-cloud" })).toBeUndefined();
  expect(resolve({ id: "remote:cloud" })).toBeUndefined();
  expect(resolve({ api: "ollama" })).toBeUndefined();
});

it.each([undefined, 0.5])("wraps compatible chat with num_ctx=%s", async (numCtx) => {
  const provider = registerProvider();
  const payloadResult = Promise.resolve();
  const onPayload = vi.fn((payload: unknown) => {
    expect(payload).toEqual({ options: { temperature: 0.1, num_ctx: 32_768 } });
    return payloadResult;
  });
  const baseStreamFn = vi.fn(async (_model, _context, options) => {
    const payload: Record<string, unknown> = { options: { temperature: 0.1 } };
    await expect(options?.onPayload?.(payload, _model)).resolves.toBeUndefined();
    return {} as never;
  });
  const wrapped = provider.wrapStreamFn?.({
    config: {
      models: {
        providers: {
          ollama: {
            api: "openai-completions",
            baseUrl: "http://127.0.0.1:11434/v1",
            models: [],
          },
        },
      },
    },
    provider: "ollama",
    modelId: "qwen3:32b",
    model: {
      ...createModel("qwen3:32b", "qwen3:32b"),
      api: "openai-completions",
      provider: "ollama",
      id: "qwen3:32b",
      baseUrl: "http://127.0.0.1:11434/v1",
      contextWindow: 202_752,
      contextTokens: 32_768,
      ...(numCtx === undefined ? {} : { params: { num_ctx: numCtx } }),
    },
    streamFn: baseStreamFn,
  });
  if (!wrapped) {
    throw new Error("expected Ollama OpenAI-compatible stream wrapper");
  }
  await wrapped({} as never, { messages: [] }, { onPayload });
  expect(baseStreamFn).toHaveBeenCalledTimes(1);
  expect(onPayload).toHaveBeenCalledOnce();
});

it("defaults a bare request to streaming and removes the Ollama prefix", () => {
  expect(buildOllamaChatRequest({ modelId: "ollama/qwen3", messages: [] })).toEqual({
    model: "qwen3",
    messages: [],
    stream: true,
  });
});

describe("ollama compaction policy", () => {
  const localRoute = {
    provider: "ollama",
    id: "qwen3.5:4b",
    api: "ollama",
    baseUrl: localBaseUrl,
    expected: undefined,
  } as const;
  it.each([
    { ...localRoute, providerBaseUrl: cloudBaseUrl },
    { ...localRoute, baseUrl: cloudBaseUrl, providerBaseUrl: localBaseUrl, expected: "off" },
  ] as const)(
    "prepares compaction thinking for $provider/$id at $baseUrl ($api)",
    ({ expected, ...route }) => {
      const provider = registerProvider();
      const model: ProviderRuntimeModel = {
        provider: route.provider,
        api: route.api,
        baseUrl: route.baseUrl,
        ...createModel(route.id, route.id, { reasoning: true, contextWindow: 32_768 }),
        params: { think: true },
      };
      const config =
        "providerBaseUrl" in route
          ? createModelProviderConfig({
              [route.provider]: { baseUrl: route.providerBaseUrl, api: route.api, models: [] },
            })
          : {};
      const resolved =
        provider.normalizeResolvedModel?.({
          provider: route.provider,
          modelId: route.id,
          model,
          config,
        }) ?? model;
      expect(resolved.compactionThinkingDefault).toBe(expected);
      expect(resolved).toMatchObject(model);
      expect(model).not.toHaveProperty("compactionThinkingDefault");
    },
  );
});
