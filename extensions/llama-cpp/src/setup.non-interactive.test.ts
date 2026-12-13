import assert from "node:assert/strict";
import path from "node:path";
import { Command } from "commander";
import type { ProviderAuthMethodNonInteractiveContext } from "openclaw/plugin-sdk/plugin-entry";
import { createCapturedPluginRegistration } from "openclaw/plugin-sdk/plugin-test-runtime";
import { describe, expect, it, vi } from "vitest";
import { normalizeCompatibilityConfig } from "../doctor-contract-api.js";
import manifest from "../openclaw.plugin.json" with { type: "json" };
import { DEFAULT_LLAMA_CPP_EMBEDDING_MODEL } from "./defaults.js";
import { mocks, tempRoot } from "./setup.test-support.js";

const { default: plugin } = await import("../index.js");
const localChoice =
  manifest.providerAuthChoices.find((choice) => choice.method === "local") ??
  assert.fail("managed llama.cpp must declare its local auth choice");
const cliOption = localChoice.cliOption ?? assert.fail("managed setup CLI option is required");
const cliFlag = localChoice.cliFlag ?? assert.fail("managed setup CLI flag is required");
const optionKey = localChoice.optionKey ?? assert.fail("managed setup option key is required");

function setupContext(): ProviderAuthMethodNonInteractiveContext {
  return {
    authChoice: "llama-cpp",
    config: { memory: { search: { provider: "local" } } },
    baseConfig: {},
    opts: new Command()
      .exitOverride()
      .option(cliOption)
      .parse([cliFlag], { from: "user" })
      .opts<Record<string, unknown>>(),
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    resolveApiKey: vi.fn(),
    toApiKeyCredential: vi.fn(),
  };
}

async function setup(ctx: ProviderAuthMethodNonInteractiveContext) {
  const { api, providers } = createCapturedPluginRegistration({ id: "test-plugin" });
  plugin.register(api);
  const method = providers
    .find((provider) => provider.id === "llama-cpp")
    ?.auth.find((entry) => entry.id === "local");
  assert(method?.runNonInteractive, "managed llama.cpp must support non-interactive setup");
  return await method.runNonInteractive(ctx);
}

describe("managed llama.cpp non-interactive onboarding", () => {
  it.each([undefined, false, "true"])(
    "requires explicit boolean download consent (%s)",
    async (consent) => {
      const ctx = setupContext();
      ctx.opts.llamaCppEmbeddingOnly = consent;
      await assert.rejects(setup(ctx), (error: unknown) => {
        assert(error instanceof Error);
        expect(error.message).toContain("--llama-cpp-embedding-only");
        expect(error.message).toContain("setup is embedding-only");
        expect(error.message).toContain("openclaw onboard");
        expect(error.message).toContain("--auth-choice llama-cpp-existing-server");
        return true;
      });
      expect(mocks.ensureServerInstalled).not.toHaveBeenCalled();
      expect(mocks.ensureModel).not.toHaveBeenCalled();
    },
  );

  it("downloads only embeddings and preserves chat, unrelated providers and auth bindings", async () => {
    const ctx = setupContext();
    expect(ctx.opts).toEqual({ [optionKey]: true });
    ctx.config.agents = { defaults: { model: { primary: "openai/gpt-5.4" } } };
    ctx.config.models = {
      providers: { other: { baseUrl: "http://localhost:8080/v1", models: [] } },
    };
    ctx.config.auth = {
      profiles: {
        "llama-cpp:default": { provider: "llama-cpp", mode: "api_key" },
        "other:default": { provider: "other", mode: "api_key" },
      },
      order: { "llama-cpp": ["llama-cpp:default"], other: ["other:default"] },
    };

    const result = await setup(ctx);

    expect(result?.memory?.search?.local?.modelPath).toBe(
      "hf:ggml-org/embeddinggemma-2-GGUF/embeddinggemma-2-Q8_0.gguf",
    );

    expect(result?.models?.providers?.["llama-cpp"]).toMatchObject({
      baseUrl: "http://127.0.0.1:19432/v1",
      api: "openai-completions",
      models: [],
      localService: { command: path.join(tempRoot, "llama-server") },
    });
    expect(result?.agents?.defaults?.model).toEqual({ primary: "openai/gpt-5.4" });
    expect(result?.models?.providers?.other).toEqual({
      baseUrl: "http://localhost:8080/v1",
      models: [],
    });
    expect(result?.auth).toEqual({
      profiles: { "other:default": { provider: "other", mode: "api_key" } },
      order: { other: ["other:default"] },
    });
    expect(ctx.config.auth.profiles?.["llama-cpp:default"]).toBeDefined();
    expect(mocks.ensureModel).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: DEFAULT_LLAMA_CPP_EMBEDDING_MODEL,
        download: true,
      }),
    );
  });

  it("uses the enabled agent's configured embedding model", async () => {
    const ctx = setupContext();
    ctx.config = {
      agents: {
        entries: {
          research: {
            memory: {
              search: {
                provider: "local",
                local: { modelPath: "/models/custom-embedding.gguf" },
              },
            },
          },
        },
      },
    };
    await setup(ctx);
    expect(mocks.ensureModel).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        source: "/models/custom-embedding.gguf",
        download: true,
      }),
    );
  });

  it.each([undefined, "hf:ggml-org/embeddinggemma-2-GGUF/embeddinggemma-2-Q8_0.gguf"])(
    "preserves existing implicit models during setup and honors explicit opt-in: %s",
    async (modelPath) => {
      const ctx = setupContext();
      ctx.config.models = {
        providers: {
          "llama-cpp": {
            baseUrl: "http://127.0.0.1:19432/v1",
            models: [],
            localService: {
              command: "/custom/llama-server",
              args: ["--models-preset", "/models.ini"],
            },
          },
        },
      };
      ctx.config.memory = { search: { provider: "local", local: { modelPath } } };
      const result = await setup(ctx);
      const expected =
        modelPath ??
        "hf:ggml-org/embeddinggemma-300m-qat-q8_0-GGUF/embeddinggemma-300m-qat-Q8_0.gguf";
      expect(result?.memory?.search?.local?.modelPath).toBe(expected);
      expect(mocks.ensureModel).toHaveBeenCalledWith(expect.objectContaining({ source: expected }));
      expect(normalizeCompatibilityConfig({ cfg: result! })).toEqual({
        config: result,
        changes: [],
      });
    },
  );

  it.each([
    { name: "unconfigured local memory", config: {}, error: "Set memory.search.provider" },
    {
      name: "explicit keyword-only memory",
      config: { memory: { search: { provider: "none", fallback: "local" } } },
      error: "Set memory.search.provider",
    },
    {
      name: "disabled local memory",
      config: { memory: { search: { enabled: false, provider: "local" as const } } },
      error: "Set memory.search.provider",
    },
    {
      name: "external server",
      config: {
        memory: { search: { provider: "local" as const } },
        models: { providers: { "llama-cpp": { baseUrl: "http://localhost:8080/v1", models: [] } } },
      },
      error: "Embedding-only setup cannot replace",
    },
    {
      name: "managed chat server",
      config: {
        memory: { search: { provider: "local" as const } },
        models: {
          providers: {
            "llama-cpp": {
              baseUrl: "http://localhost:8080/v1",
              localService: { command: "/runtime/llama-server" },
              models: [
                {
                  id: "chat",
                  name: "Chat",
                  reasoning: false,
                  input: ["text" as const],
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                  maxTokens: 512,
                },
              ],
            },
          },
        },
      },
      error: "Embedding-only setup cannot replace",
    },
    {
      name: "conflicting embedding models",
      config: {
        memory: { search: { provider: "local" as const } },
        agents: {
          entries: {
            alpha: { memory: { search: { local: { modelPath: "/models/alpha.gguf" } } } },
            beta: { memory: { search: { local: { modelPath: "/models/beta.gguf" } } } },
          },
        },
      },
      error: "Configured agents resolve to different",
    },
  ])("rejects $name before downloads", async ({ config, error }) => {
    const ctx = setupContext();
    ctx.config = config;
    await expect(setup(ctx)).rejects.toThrow(error);
    expect(mocks.ensureServerInstalled).not.toHaveBeenCalled();
    expect(mocks.ensureModel).not.toHaveBeenCalled();
  });
});
