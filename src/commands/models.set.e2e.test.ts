import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelDefinition } from "../agents/model-auth.fixtures.test-support.js";
import { registerModelsCli } from "../cli/models-cli.js";
import type {
  ConfigFileSnapshot,
  OpenClawConfig,
  TransformConfigFileParams,
} from "../config/config.js";
import { defaultRuntime } from "../runtime.js";
import { runRegisteredCli } from "../test-utils/command-runner.js";

const mocks = vi.hoisted(() => ({
  currentConfig: {} as Record<string, unknown>,
  writtenConfig: undefined as Record<string, unknown> | undefined,
}));

vi.mock("../config/config.js", async () => {
  const actual = await vi.importActual<typeof import("../config/config.js")>("../config/config.js");
  const { createTestConfigSnapshot } = await import("./test-runtime-config-helpers.js");
  const readConfigFileSnapshot = async (): Promise<ConfigFileSnapshot> => {
    const config = structuredClone(mocks.currentConfig);
    return {
      ...createTestConfigSnapshot(
        config,
        structuredClone(config),
        "/tmp/openclaw-models-set-fixture.json",
      ),
      raw: JSON.stringify(config),
      parsed: config,
      hash: "config-hash",
      config: structuredClone(config),
    };
  };
  return {
    ...actual,
    readConfigFileSnapshot,
    transformConfigFile: async ({ base, transform }: TransformConfigFileParams<unknown>) => {
      const snapshot = await readConfigFileSnapshot();
      const { nextConfig, result } = await transform(
        base === "runtime" ? snapshot.runtimeConfig : snapshot.sourceConfig,
        { snapshot, previousHash: snapshot.hash ?? null, attempt: 0 },
        {},
      );
      mocks.writtenConfig = nextConfig;
      return { nextConfig, result };
    },
  };
});

import { modelsAliasesAddCommand } from "./models/aliases.js";
import { modelsSetCommand } from "./models/set.js";

function mockConfigSnapshot(config: Record<string, unknown> = {}) {
  mocks.currentConfig = config;
  mocks.writtenConfig = undefined;
}

const runtime = { log: vi.fn(), error: vi.fn(), exit: vi.fn() };

const ollamaProvider = {
  api: "ollama",
  baseUrl: "http://127.0.0.1:18741",
  models: [modelDefinition("qwen3:8b")],
} satisfies NonNullable<NonNullable<OpenClawConfig["models"]>["providers"]>[string];

function getWrittenConfig(): OpenClawConfig {
  if (!mocks.writtenConfig) {
    throw new Error("expected config write");
  }
  return mocks.writtenConfig as OpenClawConfig;
}

type Defaults = NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>;

function mockDefaults(defaults: Defaults) {
  mockConfigSnapshot({ agents: { defaults } });
}

function expectDefaults(defaults: Defaults) {
  expect(getWrittenConfig().agents).toEqual({ defaults });
}

function expectWrittenPrimaryModel(model: string) {
  expectDefaults({ model: { primary: model }, models: { [model]: {} } });
}

const fallbackGroups = [
  { name: "fallbacks", key: "model", label: "Fallbacks", singular: "Fallback" },
  {
    name: "image-fallbacks",
    key: "imageModel",
    label: "Image fallbacks",
    singular: "Image fallback",
  },
] as const;

async function runFallbackCommand(name: string, ...args: string[]) {
  await runRegisteredCli({ register: registerModelsCli, argv: ["models", name, ...args] });
}

describe("models set + fallbacks", () => {
  beforeEach(() => {
    mockConfigSnapshot();
    vi.clearAllMocks();
    vi.spyOn(defaultRuntime, "log").mockImplementation(() => {});
  });

  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["z.ai/glm-4.7", "zai/glm-4.7", false],
    ["openai/gpt-5.6-sol", "openai/gpt-5.6-sol", true],
  ] as const)("sets %s as %s", async (input, expected, checkWarnings) => {
    await modelsSetCommand(input, runtime);
    expectWrittenPrimaryModel(expected);
    if (checkWarnings) {
      expect(runtime.error).not.toHaveBeenCalled();
    }
  });

  it("rejects an unknown text model provider without writing config", async () => {
    await expect(
      modelsSetCommand("no-such-provider/no-such-model", runtime, "model"),
    ).rejects.toThrow('Unknown model provider "no-such-provider"');
    expect(mocks.writtenConfig).toBeUndefined();
  });

  it("warns but saves an unknown image model for a known provider", async () => {
    await modelsSetCommand("openai/not-in-the-local-catalog", runtime, "imageModel");
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining(
        'Model "openai/not-in-the-local-catalog" is not in the local model catalog',
      ),
    );
    expect(getWrittenConfig().agents?.defaults?.models).toHaveProperty(
      "openai/not-in-the-local-catalog",
    );
  });

  it("recognizes a provider declared by a disabled installed plugin", async () => {
    mockConfigSnapshot({ plugins: { entries: { ollama: { enabled: false } } } });
    await modelsSetCommand("ollama/site-local-model", runtime);
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining('Provider "ollama" has no local model catalog'),
    );
    expect(runtime.error).not.toHaveBeenCalledWith(expect.stringContaining("verify the model ID"));
    expect(getWrittenConfig().agents?.defaults?.models).toHaveProperty("ollama/site-local-model");
  });

  it("says what a keyless Ollama server still needs", async () => {
    vi.stubEnv("OLLAMA_API_KEY", "");
    await modelsSetCommand("ollama/site-local-model", runtime);
    vi.unstubAllEnvs();
    expect(runtime.error).toHaveBeenCalledWith(
      expect.stringContaining("set the OLLAMA_API_KEY environment variable to ollama-local"),
    );
  });

  it.each([
    { args: ["set"], defaults: { model: { primary: "ollama/qwen3:8b" } } },
    { args: ["set-image"], defaults: { imageModel: { primary: "ollama/qwen3:8b" } } },
    { args: ["fallbacks", "add"], defaults: { model: { fallbacks: ["ollama/qwen3:8b"] } } },
    {
      args: ["image-fallbacks", "add"],
      defaults: { imageModel: { fallbacks: ["ollama/qwen3:8b"] } },
    },
    { args: ["aliases", "add", "local"], defaults: {} },
  ])("infers the unique configured provider for models $args", async ({ args, defaults }) => {
    mockConfigSnapshot({ models: { providers: { ollama: ollamaProvider } } });
    const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});

    await runRegisteredCli({
      register: registerModelsCli,
      argv: ["models", ...args, "qwen3:8b"],
    });

    expectDefaults({
      ...defaults,
      models: { "ollama/qwen3:8b": args[0] === "aliases" ? { alias: "local" } : {} },
    });
    expect(error).not.toHaveBeenCalled();
  });

  it.each([
    { model: "qwen3:8b", ambiguous: true },
    { model: "unlisted-model", ambiguous: false },
  ])(
    "keeps the default provider for $model (ambiguous: $ambiguous)",
    async ({ model, ambiguous }) => {
      mockConfigSnapshot({
        models: {
          providers: {
            ollama: ollamaProvider,
            ...(ambiguous ? { other: ollamaProvider } : {}),
          },
        },
      });

      await modelsSetCommand(model, runtime);

      expectWrittenPrimaryModel(`openai/${model}`);
      expect(runtime.error).toHaveBeenCalledWith(
        expect.stringContaining(`Model "openai/${model}" is not in the local model catalog`),
      );
    },
  );

  it("canonicalizes the provider when selecting an authored alias", async () => {
    const entry = { alias: "shorty", params: { temperature: 0.2 } };
    mockDefaults({ models: { "x-ai/grok-4.7": entry } });

    await modelsSetCommand("shorty", runtime);

    expectDefaults({
      model: { primary: "xai/grok-4.7" },
      models: { "xai/grok-4.7": entry },
    });
  });

  it("keeps both aliases and their settings across repeated provider alias selections", async () => {
    const models = {
      "x-ai/grok-4.7": { alias: "shorty", params: { temperature: 0.2 } },
      "xai/grok-4.7": { alias: "grok-work", params: { temperature: 0.7 } },
    };
    mockDefaults({ models });

    for (const name of ["shorty", "shorty", "grok-work"]) {
      await modelsSetCommand(name, runtime);
      expectDefaults({ model: { primary: "xai/grok-4.7" }, models });
      mockConfigSnapshot(getWrittenConfig());
    }
  });

  describe("converging provider keys", () => {
    const legacy = "x-ai/grok-4.7";
    const canonical = "xai/grok-4.7";
    const models = {
      [legacy]: { alias: "shorty", params: { temperature: 0.2 } },
      [canonical]: { alias: "grok-work" },
    };

    it("keeps both aliases and carries missing settings to the selected model", async () => {
      mockDefaults({ models });
      await modelsSetCommand(canonical, runtime);
      expectDefaults({
        model: { primary: canonical },
        models: {
          ...models,
          [canonical]: { alias: "grok-work", params: { temperature: 0.2 } },
        },
      });
    });

    it("leaves both entries alone when adding an alias for the same model", async () => {
      mockDefaults({ models });
      await modelsAliasesAddCommand("shorty", canonical, runtime);
      expectDefaults({ models });
    });
  });

  const azure = "azure-openai-responses/gpt-5.5";
  const direct = "openai/gpt-5.5";
  it.each([
    ["az-work", "provider", azure],
    [azure, "provider", azure],
    ["az-work", "model", azure],
    [direct, "provider", direct],
  ])(
    "keeps separate routes when selecting %s with a %s endpoint",
    async (input, level, primary) => {
      const baseUrl = "http://127.0.0.1:51501/openai/v1";
      const model = modelDefinition("gpt-5.5");
      const models = {
        [azure]: { alias: "az-work", params: { temperature: 0.2 } },
        [direct]: { alias: "direct-work", params: { temperature: 0.7 } },
      };
      mockConfigSnapshot({
        models: {
          providers: {
            "azure-openai-responses":
              level === "model"
                ? { models: [{ ...model, baseUrl }] }
                : { baseUrl, models: [model] },
            openai: { baseUrl: "http://127.0.0.1:51502/v1", models: [model] },
          },
        },
        agents: { defaults: { models } },
      });

      for (let i = 0; i < 2; i++) {
        await modelsSetCommand(input, runtime);
        expectDefaults({ model: { primary }, models });
        mockConfigSnapshot(getWrittenConfig());
      }
    },
  );

  it("uses the catalog provider for an Azure alias without an endpoint", async () => {
    const entry = { alias: "az-work" };
    mockDefaults({ models: { [azure]: entry } });
    await modelsSetCommand("az-work", runtime, "imageModel");
    expectDefaults({ imageModel: { primary: direct }, models: { [direct]: entry } });
  });

  it("prefers an alias named like a configured model id", async () => {
    mockConfigSnapshot({
      models: { providers: { ollama: ollamaProvider } },
      agents: { defaults: { models: { "openai/gpt-5.6-sol": { alias: "qwen3:8b" } } } },
    });

    await modelsSetCommand("qwen3:8b", runtime);

    expectDefaults({
      model: { primary: "openai/gpt-5.6-sol" },
      models: { "openai/gpt-5.6-sol": { alias: "qwen3:8b" } },
    });
  });

  it("normalizes z-ai provider in models fallbacks add", async () => {
    const { name, key, label } = fallbackGroups[0];
    mockDefaults({ [key]: { fallbacks: [] } });
    await runFallbackCommand(name, "add", "z-ai/glm-4.7");
    expectDefaults({ [key]: { fallbacks: ["zai/glm-4.7"] }, models: { "zai/glm-4.7": {} } });
    expect(defaultRuntime.log).toHaveBeenLastCalledWith(`${label}: zai/glm-4.7`);
  });

  it("does not duplicate a provider alias in models image-fallbacks add", async () => {
    const { name, key } = fallbackGroups[1];
    mockDefaults({ [key]: { fallbacks: ["moonshotai/kimi-k3"] } });
    await runFallbackCommand(name, "add", "moonshot/kimi-k3");
    expect(getWrittenConfig().agents?.defaults?.[key]).toEqual({
      fallbacks: ["moonshotai/kimi-k3"],
    });
  });

  it.each(fallbackGroups)(
    "removes aliases and clears only models $name",
    async ({ name, key, label, singular }) => {
      const siblingKey = key === "model" ? "imageModel" : "model";
      const primary = "openai/gpt-5.6-luna";
      const sibling = { primary, fallbacks: [primary] };
      mockDefaults({
        [key]: { primary, fallbacks: ["backup", primary] },
        [siblingKey]: sibling,
        models: { "zai/glm-4.7": { alias: "backup" } },
      });
      await runFallbackCommand(name, "remove", "z-ai/glm-4.7");
      expect(getWrittenConfig().agents?.defaults?.[key]).toEqual({ primary, fallbacks: [primary] });
      expect(getWrittenConfig().agents?.defaults?.[siblingKey]).toEqual(sibling);
      expect(defaultRuntime.log).toHaveBeenLastCalledWith(`${label}: ${primary}`);
      mocks.currentConfig = getWrittenConfig();
      await runFallbackCommand(name, "clear");
      expect(getWrittenConfig().agents?.defaults?.[key]).toEqual({ primary, fallbacks: [] });
      expect(getWrittenConfig().agents?.defaults?.[siblingKey]).toEqual(sibling);
      expect(defaultRuntime.log).toHaveBeenLastCalledWith(`${singular} list cleared.`);
      mockConfigSnapshot(getWrittenConfig());
      const error = vi.spyOn(defaultRuntime, "error").mockImplementation(() => {});
      const exit = vi.spyOn(defaultRuntime, "exit").mockImplementation(() => {
        throw new Error("CLI exit");
      });
      await expect(runFallbackCommand(name, "remove", "backup")).rejects.toThrow("CLI exit");
      expect(error).toHaveBeenCalledWith(
        expect.stringContaining(`${singular} not found: zai/glm-4.7.`),
      );
      expect(error).toHaveBeenCalledWith(expect.stringContaining(`models ${name} list`));
      expect(exit).toHaveBeenCalledWith(1);
      expect(mocks.writtenConfig).toBeUndefined();
    },
  );

  it("migrates legacy duplicated OpenRouter keys on write", async () => {
    const model = "openrouter/hunter-alpha";
    const params = { thinking: "high" };
    mockDefaults({ models: { "openrouter/openrouter/hunter-alpha": { params } } });
    await modelsSetCommand(model, runtime);
    expectDefaults({ model: { primary: model }, models: { [model]: { params } } });
  });
});
