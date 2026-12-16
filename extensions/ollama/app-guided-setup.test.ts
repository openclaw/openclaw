import { text } from "node:stream/consumers";
import { expectDefined } from "@openclaw/normalization-core";
import { AuthStorage, ModelRegistry } from "openclaw/plugin-sdk/agent-sessions";
import type { ProviderAuthContext } from "openclaw/plugin-sdk/plugin-entry";
import {
  capturePluginRegistration,
  createTestWizardPrompter,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import type { ModelProviderConfig } from "openclaw/plugin-sdk/provider-model-shared";
import { withServer } from "openclaw/plugin-sdk/test-env";
import { beforeEach, describe, expect, it, vi } from "vitest";
import plugin from "./index.js";
import { createModel } from "./model.test-support.js";
import type { OllamaTagModel } from "./src/provider-models.js";

const { recommendedStarter } = vi.hoisted(() => ({
  recommendedStarter:
    vi.fn<(params: { candidateModelIds?: readonly string[] }) => Promise<string | undefined>>(),
}));
vi.mock("openclaw/plugin-sdk/provider-catalog-live-runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("openclaw/plugin-sdk/provider-catalog-live-runtime")>()),
  resolveRecommendedStarterModel: recommendedStarter,
}));

const selected = "setup-tools:latest";
const showInfo = {
  model_info: { "model.context_length": 262_144 },
  capabilities: ["completion", "tools"],
};

function setupContext(
  baseUrl: string,
  model = selected,
  provider: Partial<ModelProviderConfig> = {},
  signal?: AbortSignal,
) {
  return {
    config: { models: { providers: { ollama: { baseUrl, models: [], ...provider } } } },
    env: {},
    modelRef: `ollama/${model}`,
    signal,
  };
}

async function withOllamaServer(
  options: {
    models?: Array<string | OllamaTagModel>;
    loaded?: string[];
    show?: Record<string, unknown>;
    onShow?: () => void;
  },
  run: (baseUrl: string, inspected: string[]) => Promise<void>,
) {
  const inspected: string[] = [];
  const unexpected: string[] = [];
  await withServer(
    (request, response) => {
      void (async () => {
        try {
          const body = await text(request);
          const path = request.url ?? "";
          let payload: unknown = options.show ?? showInfo;
          if (path === "/api/ps" || path === "/api/tags") {
            const models = path === "/api/ps" ? options.loaded : options.models;
            payload = {
              models: (models ?? [selected]).map((name) =>
                typeof name === "string" ? { name } : name,
              ),
            };
          } else if (path === "/api/show") {
            inspected.push((JSON.parse(body) as { model: string }).model);
            options.onShow?.();
          } else {
            unexpected.push(path);
            response.writeHead(404).end();
            return;
          }
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify(payload));
        } catch (error) {
          response.destroy(error instanceof Error ? error : new Error(String(error)));
        }
      })();
    },
    (baseUrl) => run(baseUrl, inspected),
  );
  expect(unexpected).toEqual([]);
}

const providers = capturePluginRegistration(plugin).providers;
const setup = expectDefined(
  providers.find((provider) => provider.id === "ollama")?.auth[0]?.appGuidedSetup,
  "Ollama app-guided setup",
);
const cloudAuth = expectDefined(
  providers.find((provider) => provider.id === "ollama-cloud")?.auth[0],
  "Ollama Cloud auth method",
);
const model = {
  ...createModel("private-alias", "Existing model", { contextWindow: 32_768 }),
  compat: { supportsTools: true },
};

describe("Ollama app-guided setup HTTP discovery", () => {
  it.each(["detect", "prepare"] as const)("%s skips idle models past cap", async (operation) => {
    const models = [...Array.from({ length: 200 }, (_, index) => `idle-${index}`), selected];
    await withOllamaServer({ models }, async (baseUrl, inspected) => {
      const result = await setup[operation](setupContext(baseUrl));
      expect(result).toMatchObject({
        [operation === "detect" ? "modelRef" : "defaultModel"]: `ollama/${selected}`,
        ...(operation === "detect" ? { detail: `${selected} at ${baseUrl}` } : {}),
      });
      expect(inspected).toEqual([selected]);
    });
  });

  it.each([
    { name: "unmeasured context", show: { capabilities: ["completion", "tools"] } },
    { name: "no tool support", show: { ...showInfo, capabilities: ["completion"] } },
    { name: "no completion support", show: { ...showInfo, capabilities: ["tools"] } },
  ])("rejects a loaded model with $name", async (options) => {
    await withOllamaServer(options, async (baseUrl) => {
      const context = setupContext(baseUrl);
      await expect(setup.detect(context)).resolves.toBeNull();
      await expect(setup.prepare(context)).resolves.toBeNull();
    });
  });

  it.each(["detect", "prepare"] as const)("cancels %s inspection", async (operation) => {
    const controller = new AbortController();
    await withOllamaServer(
      { onShow: () => controller.abort(new Error("Setup cancelled")) },
      async (baseUrl) => {
        await expect(
          setup[operation](setupContext(baseUrl, selected, {}, controller.signal)),
        ).rejects.toThrow("Setup cancelled");
      },
    );
  });

  it("preserves an idle remote alias and its provider configuration", async () => {
    const otherModel = { ...model, id: "other-model", params: { temperature: 0.5 } };
    await withOllamaServer(
      {
        loaded: [],
        models: [{ name: model.id, remote_model: "upstream-model" }],
      },
      async (baseUrl) => {
        const provider = {
          baseUrl,
          api: "ollama" as const,
          apiKey: "fixture-provider-access",
          headers: { "X-Provider": "fixture" },
          timeoutSeconds: 17,
          models: [otherModel, model],
        };
        const result = await setup.prepare(setupContext(baseUrl, model.id, provider));
        expect(result?.defaultModel).toBe(`ollama/${model.id}`);
        const expected = { id: model.id, maxTokens: 8192, contextTokens: 32_768 };
        expect(result?.configPatch?.models?.providers?.ollama).toMatchObject({
          ...provider,
          models: [otherModel, expect.objectContaining(expected)],
        });
      },
    );
  });

  it.each([
    { name: "remote host", tag: { remote_host: "https://ollama.com" }, expected: 32_768 },
    { name: "remote model", tag: { remote_model: "upstream-model" }, expected: 32_768 },
    { name: "local", tag: {}, expected: 16_384 },
    {
      name: "authored remote cap",
      tag: { remote_model: "upstream-model" },
      cap: 4096,
      expected: 4096,
    },
    { name: "authored local cap", tag: {}, cap: 4096, expected: 4096 },
  ])("preserves the $name output budget", async ({ tag, cap, expected }) => {
    const id = "bare-alias";
    await withOllamaServer(
      { models: [{ name: id, ...tag }], loaded: cap === undefined ? [id] : [] },
      async (baseUrl) => {
        const result = await setup.prepare(
          setupContext(baseUrl, id, {
            models: cap === undefined ? [] : [{ ...model, id, maxTokens: cap }],
          }),
        );
        expect(result?.defaultModel).toBe(`ollama/${id}`);
        expect(result?.configPatch?.models?.providers?.ollama?.models?.[0]?.maxTokens).toBe(
          expected,
        );
      },
    );
  });

  it.each(["local", "cloud"] as const)("handles %s models absent from tags", async (kind) => {
    const configured = { ...model, id: kind === "cloud" ? "setup-tools:cloud" : selected };
    await withOllamaServer({ models: [], loaded: [], show: {} }, async (baseUrl) => {
      const result = await setup.prepare(
        setupContext(baseUrl, configured.id, { models: [configured] }),
      );
      if (kind === "local") {
        expect(result).toBeNull();
        return;
      }
      expect(result?.defaultModel).toBe(`ollama/${configured.id}`);
      const prepared = result?.configPatch?.models?.providers?.ollama?.models?.[0];
      expect(prepared?.contextWindow).toBe(32_768);
      expect(prepared?.contextTokens).toBeUndefined();
    });
  });
});

const keyError = "Ollama Cloud requires a hosted API key";
function unexpectedAuthFlow(): never {
  throw new Error("Unexpected auth flow");
}

function authContext(
  options: Partial<Pick<ProviderAuthContext, "config" | "env" | "opts" | "secretInputMode">>,
): ProviderAuthContext {
  return {
    config: {},
    env: {},
    secretInputMode: "plaintext",
    prompter: createTestWizardPrompter({
      multiselect: async () => unexpectedAuthFlow(),
      text: async ({ initialValue }) => initialValue ?? "  ollama-local  ",
      confirm: vi.fn(async () => true),
    }),
    runtime: { log: vi.fn(), error: vi.fn(), exit: vi.fn() },
    isRemote: false,
    openUrl: vi.fn(async () => {}),
    oauth: { createVpsAwareHandlers: unexpectedAuthFlow },
    ...options,
  };
}

describe("Ollama Cloud API key setup", () => {
  beforeEach(() => {
    recommendedStarter.mockReset().mockResolvedValue(undefined);
  });

  it.each([
    ["flag", { opts: { ollamaCloudApiKey: "ollama-local" } }],
    ["prompt", {}],
    ["env", { env: { OLLAMA_API_KEY: "ollama-local" } }],
    ["ref", { env: { OLLAMA_API_KEY: "ollama-local" }, secretInputMode: "ref" }],
  ] as const)("rejects local key from %s", async (_source, options) => {
    await expect(cloudAuth.run(authContext(options))).rejects.toThrow(keyError);
  });

  it("rejects a resolved local placeholder before non-interactive persistence", async () => {
    const ctx = {
      ...authContext({}),
      authChoice: "ollama-cloud",
      baseConfig: {},
      opts: {},
      resolveApiKey: vi.fn(async () => ({ key: "ollama-local", source: "flag" as const })),
      toApiKeyCredential: vi.fn(),
    };
    await expect(cloudAuth.validateNonInteractive?.(ctx)).rejects.toThrow(keyError);
    await expect(cloudAuth.runNonInteractive?.(ctx)).rejects.toThrow(keyError);
    expect(ctx.toApiKeyCredential).not.toHaveBeenCalled();
  });

  it.each([
    ["http://127.0.0.1:19111", "ollama-cloud/minimax-m2.7"],
    ["https://ollama-proxy.example/v1", "ollama-cloud/minimax-m2.7"],
    ["https://ollama.com.proxy.example", "ollama-cloud/minimax-m2.7"],
    ["http://ollama.com", "ollama-cloud/minimax-m3"],
    ["https://ollama.com:8443", "ollama-cloud/minimax-m3"],
    ["https://api.ollama.com", "ollama-cloud/minimax-m3"],
  ])("keeps the key for %s away from ollama.com and starts on %s", async (baseUrl, starter) => {
    const result = await cloudAuth.run(
      authContext({
        config: { models: { providers: { "ollama-cloud": { baseUrl, models: [] } } } },
        opts: { ollamaCloudApiKey: "custom-endpoint-key" },
      }),
    );
    expect(result).toMatchObject({ defaultModel: starter });
    expect(recommendedStarter).not.toHaveBeenCalled();
  });

  it("keeps the key away from ollama.com when a model row routes elsewhere", async () => {
    const result = await cloudAuth.run(
      authContext({
        config: {
          models: {
            providers: {
              "ollama-cloud": {
                baseUrl: "https://ollama.com",
                models: [
                  {
                    ...createModel("proxied-model", "Proxied model"),
                    baseUrl: "https://ollama-proxy.example",
                  },
                ],
              },
            },
          },
        },
        opts: { ollamaCloudApiKey: "custom-endpoint-key" },
      }),
    );
    expect(result).toMatchObject({ defaultModel: "ollama-cloud/proxied-model" });
    expect(recommendedStarter).not.toHaveBeenCalled();
  });

  it("keeps the first model a compatible endpoint configures", async () => {
    const result = await cloudAuth.run(
      authContext({
        config: {
          models: {
            providers: {
              "ollama-cloud": {
                baseUrl: "http://127.0.0.1:19111",
                models: [
                  { ...createModel("  ", "Blank id") },
                  createModel("minimax-m2.7", "MiniMax M2.7"),
                ],
              },
            },
          },
        },
        opts: { ollamaCloudApiKey: "custom-endpoint-key" },
      }),
    );
    expect(result).toMatchObject({ defaultModel: "ollama-cloud/minimax-m2.7" });
    expect(recommendedStarter).not.toHaveBeenCalled();
  });

  it.each(["https://ollama.com", "HTTPS://OLLAMA.COM/", "https://ollama.com/v1"])(
    "still looks up recommendations when the configured endpoint is %s",
    async (baseUrl) => {
      recommendedStarter.mockResolvedValue("ollama-cloud/kimi-k3");
      const result = await cloudAuth.run(
        authContext({
          config: {
            models: {
              providers: {
                "ollama-cloud": { baseUrl, models: [createModel("minimax-m3", "MiniMax M3")] },
              },
            },
          },
          opts: { ollamaCloudApiKey: "hosted-test-key" },
        }),
      );
      expect(result).toMatchObject({ defaultModel: "ollama-cloud/kimi-k3" });
      expect(recommendedStarter).toHaveBeenCalledOnce();
    },
  );

  it("preserves a hosted key and defaults to the first recommended model the key serves", async () => {
    recommendedStarter.mockResolvedValue("ollama-cloud/kimi-k3");
    const result = await cloudAuth.run(
      authContext({ opts: { ollamaCloudApiKey: "hosted-test-key" } }),
    );
    expect(result).toMatchObject({
      profiles: [
        {
          profileId: "ollama-cloud:default",
          credential: { provider: "ollama-cloud", type: "api_key", key: "hosted-test-key" },
        },
      ],
      defaultModel: "ollama-cloud/kimi-k3",
    });
    expect(recommendedStarter).toHaveBeenCalledWith(
      expect.objectContaining({
        providerId: "ollama-cloud",
        endpoint: "https://ollama.com/v1/models",
        apiKey: "hosted-test-key",
      }),
    );
    const { candidateModelIds } = recommendedStarter.mock.calls[0]![0];
    expect(candidateModelIds).toEqual(expect.arrayContaining(["minimax-m3", "kimi-k3"]));
    expect(candidateModelIds).not.toContain("minimax-m2.7");
    expect(candidateModelIds).not.toContain("deepseek-v4.1-flash");
    expect(candidateModelIds).not.toContain("kimi-k2.6");
  });

  it.each([
    ["no recommendation is served", async () => undefined],
    [
      "the live lookup fails",
      async () => {
        throw new Error("offline");
      },
    ],
  ])("falls back to minimax-m3 when %s", async (_case, lookup) => {
    recommendedStarter.mockImplementation(lookup);
    const result = await cloudAuth.run(
      authContext({ opts: { ollamaCloudApiKey: "hosted-test-key" } }),
    );
    expect(result).toMatchObject({ defaultModel: "ollama-cloud/minimax-m3" });
  });
});

describe("Ollama Cloud cold model resolution", () => {
  const cloudProvider = expectDefined(
    providers.find((provider) => provider.id === "ollama-cloud"),
    "Ollama Cloud provider",
  );
  const resolve = (modelId: string) =>
    cloudProvider.resolveDynamicModel?.({
      provider: "ollama-cloud",
      modelId,
      modelRegistry: ModelRegistry.inMemory(AuthStorage.inMemory()),
    });

  it.each(["minimax-m3", "minimax-m2.7"])("resolves %s before discovery has run", (modelId) => {
    expect(resolve(modelId)).toMatchObject({ provider: "ollama-cloud", id: modelId });
  });

  it("leaves models outside the bundled lists unresolved", () => {
    expect(resolve("deepseek-v4.1-flash")).toBeUndefined();
  });
});
