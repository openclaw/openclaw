import { expectDefined } from "@openclaw/normalization-core";
import type { ProviderRuntimeModel } from "openclaw/plugin-sdk/plugin-entry";
import { capturePluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { expect, it } from "vitest";
import plugin from "./index.js";
import { createModel } from "./model.test-support.js";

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
