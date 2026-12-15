import { expect, it } from "vitest";
import {
  createBundledModelIdentityFactsResolver,
  createVendorModelFactsResolver,
  createVendorModelRowResolver,
} from "./bundled-model-identity-facts.js";

const resolve = createVendorModelFactsResolver();

it("projects the bundled Qwen reasoning and input only for its exact model and API", () => {
  const facts = createBundledModelIdentityFactsResolver();
  const exact = {
    provider: "opencode-go",
    modelId: "qwen3.8-max",
    api: "anthropic-messages" as const,
  };
  expect(facts(exact)).toEqual({
    reasoning: true,
    input: ["text", "image"],
    compat: { codeMode: "capable" },
  });
  for (const patch of [
    { provider: "opencode" },
    { modelId: "Qwen3.8-Max" },
    { modelId: "qwen3.8-max-latest" },
    { modelId: "qwen-future" },
    { api: "openai-completions" as const },
  ]) {
    expect(facts({ ...exact, ...patch })).toBeUndefined();
  }
});

it("gives a host's dated variant the vendor's reasoning replay over the same API", () => {
  expect(
    resolve({
      provider: "kilocode",
      id: "deepseek/deepseek-v4-pro-0813",
      api: "openai-completions",
    }),
  ).toEqual({ reasoning: true, requiresReasoningContentOnAssistantMessages: true });
  expect(
    resolve({ provider: "venice", id: "kimi-k3-fast-api", api: "openai-completions" }),
  ).toEqual({ reasoning: true, requiresReasoningContentOnAssistantMessages: true });
});

it("carries reasoning, never the replay contract, to another API", () => {
  expect(resolve({ provider: "ollama", id: "kimi-k3:cloud", api: "ollama" })).toEqual({
    reasoning: true,
  });
});

it("gives a local tagged id the reasoning its bundled rows agree on", () => {
  expect(resolve({ id: "qwen3:32b" })).toEqual({ reasoning: true });
  expect(resolve({ id: "nvidia/nemotron-3-super" })).toEqual({ reasoning: true });
  expect(resolve({ id: "local-reasoner" })).toBeUndefined();
});

it("inherits nothing on the vendor's own route or an unknown model", () => {
  expect(resolve({ provider: "deepseek", id: "deepseek-v4-pro", api: "openai-completions" })).toBe(
    undefined,
  );
  expect(resolve({ provider: "kilocode", id: "unknown-model", api: "openai-completions" })).toBe(
    undefined,
  );
});

it("finds the vendor row for a hosted model by canonical key, never on the vendor's own route", () => {
  const resolveRow = createVendorModelRowResolver();
  const row = resolveRow({ provider: "microsoft-foundry", modelId: "gpt-6.2-sol" });
  expect(row).toMatchObject({
    provider: "openai",
    id: "gpt-6.2-sol",
    reasoning: true,
    input: ["text", "image"],
    contextWindow: 1_050_000,
    maxTokens: 128_000,
    compat: { supportedReasoningEfforts: ["low", "medium", "high", "xhigh", "max"] },
    thinkingLevelMap: { xhigh: "xhigh", max: "max" },
  });
  expect(resolveRow({ provider: "vercel-ai-gateway", modelId: "openai/gpt-6.2-sol" })).toEqual(row);
  expect(resolveRow({ provider: "openai", modelId: "gpt-6.2-sol" })).toBeUndefined();
  expect(resolveRow({ provider: "microsoft-foundry", modelId: "my-deployment" })).toBeUndefined();
});
