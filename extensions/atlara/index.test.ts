import assert from "node:assert/strict";
import type { Model } from "openclaw/plugin-sdk/llm";
import { streamSimple } from "openclaw/plugin-sdk/llm";
import {
  createRuntimeEnv,
  registerSingleProviderPlugin,
  resolveProviderPluginChoice,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { resolveAgentModelPrimaryValue } from "openclaw/plugin-sdk/provider-onboard";
import { buildOpenAICompletionsParams } from "openclaw/plugin-sdk/provider-transport-runtime";
import * as ssrfRuntime from "openclaw/plugin-sdk/ssrf-runtime";
import { expect, it, vi } from "vitest";
import { runSingleProviderCatalog } from "../test-support/provider-model-test-helpers.js";
import plugin from "./index.js";

async function atlaraModel(id = "GLM-5.3"): Promise<Model<"openai-completions">> {
  const provider = await registerSingleProviderPlugin(plugin);
  const catalog = await provider.staticCatalog?.run({} as never);
  assert(catalog && "provider" in catalog, "Missing static Atlara catalog");
  const model = catalog.provider.models.find((entry) => entry.id === id);
  assert(model, `${id} must be discoverable before credentials are configured`);
  return {
    ...model,
    provider: "atlara",
    api: "openai-completions",
    baseUrl: catalog.provider.baseUrl,
    input: model.input.filter((input) => input === "text" || input === "image"),
  };
}

it("onboards an existing API-key profile without losing other provider configuration", async () => {
  const provider = await registerSingleProviderPlugin(plugin);
  const method = resolveProviderPluginChoice({
    providers: [provider],
    choice: "atlara-api-key",
  })?.method;
  assert(method?.runNonInteractive, "Missing Atlara API-key onboarding");
  const config = {
    models: {
      mode: "replace" as const,
      providers: { existing: { baseUrl: "https://example.com/v1", models: [] } },
    },
  };
  const resolveApiKey = vi.fn(async () => ({ key: "synthetic-key", source: "profile" as const }));
  const result = await method.runNonInteractive({
    authChoice: "atlara-api-key",
    opts: { atlaraApiKey: "synthetic-key" },
    config,
    baseConfig: config,
    runtime: createRuntimeEnv(),
    resolveApiKey,
    toApiKeyCredential: () => null,
  });
  expect(resolveApiKey).toHaveBeenCalledWith({
    provider: "atlara",
    flagValue: "synthetic-key",
    flagName: "--atlara-api-key",
    envVar: "ATLARA_API_KEY",
  });
  expect(resolveAgentModelPrimaryValue(result?.agents?.defaults?.model)).toBe(
    "atlara/DeepSeek-V4.1-Flash",
  );
  expect(result?.models?.mode).toBe("replace");
  expect(result?.models?.providers?.existing).toEqual(config.models.providers.existing);
  expect(result?.models?.providers?.atlara).toMatchObject({
    api: "openai-completions",
    baseUrl: "https://api.atlara.ai/v1",
  });
  expect(result?.models?.providers?.atlara?.models?.map((model) => model.id)).toContain(
    "DeepSeek-V4.1-Flash",
  );
});

it("publishes the curated open models in the static catalog without credentials", async () => {
  const provider = await registerSingleProviderPlugin(plugin);
  const catalog = await provider.staticCatalog?.run({} as never);
  assert(catalog && "provider" in catalog, "Missing static Atlara catalog");
  expect(catalog.provider.models.map((model) => model.id)).toEqual([
    "GLM-5.3",
    "DeepSeek-V4.1-Flash",
    "deepseek/deepseek-v4-pro",
    "NVIDIA-Nemotron-3-Ultra-550B-A55B",
    "qwen3.5:122b",
    "moonshotai/kimi-k3.1-pro",
    "gemma4:26b",
    "meta-llama/llama-4-maverick",
  ]);
  expect(catalog.provider.models[0]).toMatchObject({
    contextWindow: 1_000_000,
    cost: { input: 0.624, output: 2.6 },
  });
});

it("routes a streaming tool call to the Atlara endpoint with bearer auth and parses usage", async () => {
  const model = await atlaraModel();
  let request: Request | undefined;
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    request = new Request(input, init);
    const chunk = {
      id: "chatcmpl-fixture",
      object: "chat.completion.chunk",
      created: 1,
      model: "GLM-5.3",
    };
    const frames = [
      {
        ...chunk,
        choices: [
          {
            index: 0,
            delta: {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "call_fixture",
                  type: "function",
                  function: { name: "lookup", arguments: "{}" },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      },
      {
        ...chunk,
        choices: [],
        usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 },
      },
    ];
    return new Response(
      frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  try {
    const result = await streamSimple(
      model,
      {
        messages: [{ role: "user", content: "Look it up", timestamp: 1 }],
        tools: [
          {
            name: "lookup",
            description: "Look up a value",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
      { apiKey: "synthetic-atlara-key", maxTokens: 128 },
    ).result();
    expect(fetchMock).toHaveBeenCalledOnce();
    assert(request);
    expect(request.url).toBe("https://api.atlara.ai/v1/chat/completions");
    expect(request.headers.get("authorization")).toBe("Bearer synthetic-atlara-key");
    expect(await request.json()).toMatchObject({
      model: "GLM-5.3",
      stream: true,
      max_tokens: 128,
      stream_options: { include_usage: true },
      tools: [{ type: "function", function: { name: "lookup" } }],
    });
    expect(result.stopReason).toBe("toolUse");
    expect(result.content).toContainEqual({
      type: "toolCall",
      id: "call_fixture",
      name: "lookup",
      arguments: {},
    });
    expect(result.usage).toMatchObject({ input: 100, output: 20, totalTokens: 120 });
  } finally {
    fetchMock.mockRestore();
  }
});

it("lists the workspace's typed models and keeps non-chat rows out of chat", async () => {
  // GET https://api.atlara.ai/v1/models types every row with model_type and gives chat rows
  // their context window and input modalities.
  const chat = (id: string, contextLength: number, input: string[]) => ({
    id,
    object: "model",
    owned_by: "atlara",
    type: "model",
    model_type: "chat",
    capabilities: ["chat", "tool_use"],
    context_length: contextLength,
    context_window: contextLength,
    architecture: { input_modalities: input, output_modalities: ["text"] },
    supported_parameters: ["max_tokens", "tools", "tool_choice"],
  });
  const rows = [
    chat("GLM-5.3", 1_000_000, ["text"]),
    chat("some-new-model", 262_144, ["text", "image"]),
    {
      id: "openai/gpt-image-2",
      object: "model",
      type: "model",
      model_type: "image",
      capabilities: ["image_generation"],
      architecture: { input_modalities: ["text", "image"], output_modalities: ["image"] },
    },
    {
      id: "openai/text-embedding-3-small",
      object: "model",
      type: "model",
      model_type: "embedding",
      capabilities: ["embedding"],
    },
    { id: "whisper-1", object: "model", type: "model", model_type: "transcription" },
  ];
  const guardedFetch = vi.spyOn(ssrfRuntime, "fetchWithSsrFGuard").mockResolvedValue({
    response: Response.json({ object: "list", data: rows }),
    finalUrl: "https://api.atlara.ai/v1/models",
    release: vi.fn(async () => undefined),
  });
  try {
    const provider = await registerSingleProviderPlugin(plugin);
    const catalog = await runSingleProviderCatalog(provider);
    expect(guardedFetch.mock.calls[0]?.[0]?.url).toBe("https://api.atlara.ai/v1/models");
    const byId = new Map(catalog.models.map((model) => [model.id, model]));
    expect(byId.get("GLM-5.3")).toMatchObject({
      contextWindow: 1_000_000,
      cost: { input: 0.624, output: 2.6 },
    });
    expect(byId.get("GLM-5.3")?.inference?.chat ?? true).toBe(true);
    expect(byId.get("some-new-model")).toMatchObject({ contextWindow: 262_144 });
    expect(byId.get("some-new-model")?.input).toContain("image");
    expect(byId.get("some-new-model")?.inference?.chatEvidence).toBeUndefined();
    for (const id of ["openai/gpt-image-2", "openai/text-embedding-3-small", "whisper-1"]) {
      expect(byId.get(id)?.inference?.chat ?? false).toBe(false);
    }
  } finally {
    guardedFetch.mockRestore();
  }
});

it("never sends reasoning_effort, even when thinking is turned up", async () => {
  for (const id of ["GLM-5.3", "DeepSeek-V4.1-Flash", "moonshotai/kimi-k3.1-pro"]) {
    const model = await atlaraModel(id);
    expect(model.compat).toMatchObject({ supportsReasoningEffort: false });
    for (const reasoning of ["low", "medium", "high", "max"] as const) {
      const payload = buildOpenAICompletionsParams(
        model,
        { messages: [{ role: "user", content: "Hello", timestamp: 1 }] },
        { reasoning, maxTokens: 1024 },
      );
      expect(payload).not.toHaveProperty("reasoning_effort");
    }
  }
});
