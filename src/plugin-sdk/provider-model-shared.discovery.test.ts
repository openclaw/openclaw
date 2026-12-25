import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { registerSingleProviderPlugin } from "../test-utils/plugin-registration.js";
import { buildCatalogModel } from "./provider-catalog.test-support.js";
import { defineSelfHostedOpenAICompatibleProvider } from "./provider-model-shared.js";

const fetchWithSsrFGuard = vi.hoisted(() => vi.fn());

vi.mock("../infra/net/fetch-guard.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/net/fetch-guard.js")>()),
  fetchWithSsrFGuard,
}));

beforeEach(() => vi.clearAllMocks());

const defaultBaseUrl = "http://127.0.0.1:8000/v1";
const baseUrl = "https://127.0.0.1:8443/v1";
const modelIds = ["declared-model", "extra-model"];

async function register(id: string) {
  return await registerSingleProviderPlugin(
    defineSelfHostedOpenAICompatibleProvider({
      id,
      label: id,
      hint: "Local server",
      groupHint: "Local server",
      defaultBaseUrl,
      apiKeyEnvVar: `${id.toUpperCase()}_API_KEY`,
      modelPlaceholder: "declared-model",
    }),
  );
}

async function discover(id: string, config: OpenClawConfig) {
  const provider = await register(id);
  return await provider.catalog?.run({
    config,
    env: { CATALOG_FIXTURE: "yes" },
    resolveProviderApiKey: () => ({
      apiKey: "fixture-key",
      discoveryApiKey: "fixture-key",
    }),
    resolveProviderAuth: () => ({ apiKey: undefined, mode: "none", source: "none" }),
  });
}

function respondToDiscovery(requiredHeader?: string) {
  fetchWithSsrFGuard.mockImplementation(async ({ init }: { init: RequestInit }) => ({
    response:
      requiredHeader && new Headers(init.headers).get("x-proof") !== requiredHeader
        ? new Response(null, { status: 401 })
        : Response.json({ data: modelIds.map((id) => ({ id })) }),
    finalUrl: `${baseUrl}/models`,
    release: async () => {},
  }));
}

function listModels(data: unknown[]) {
  fetchWithSsrFGuard.mockResolvedValueOnce({
    response: Response.json({ data }),
    finalUrl: defaultBaseUrl + "/models",
    release: async () => {},
  });
}

describe.each(["vllm", "sglang"])("%s shared catalog discovery", (id) => {
  it("defers to explicit restrictions in the server listing", async () => {
    listModels([
      { id: "mistralai/NemoChonk-Nano-95B-A7B-Preview", input_modalities: ["text"] },
      { id: "NemoChonk-Flash-422B-A24B-Preview", reasoning: false },
    ]);
    const catalog = await discover(id, {});
    expect(catalog).toMatchObject({
      provider: {
        models: [
          { input: ["text"], reasoning: true },
          { input: ["text", "image"], reasoning: false },
        ],
      },
    });
  });
  it("keeps saved reasoning opt-outs after wildcard discovery and runtime normalization", async () => {
    const { mergeProviderModels, buildSourceModelFields } =
      await import("../agents/models-config.merge.js");
    const { normalizeResolvedModel } =
      await import("../agents/embedded-agent-runner/model.provider-hooks.js");
    const nano = buildCatalogModel("mistralai/NemoChonk-Nano-95B-A7B-Preview");
    const flash = buildCatalogModel("mistralai/NemoChonk-Flash-422B-A24B-Preview");
    const { createQueuedWizardPrompter } = await import("../test-utils/plugin-setup-wizard.js");
    const { createRuntimeEnv } = await import("../test-utils/plugin-runtime-env.js");
    const { prompter } = createQueuedWizardPrompter({
      textValues: [baseUrl, "fixture-key", nano.id],
    });

    const setup = await (
      await register(id)
    ).auth[0]?.run({
      config: {},
      prompter,
      runtime: createRuntimeEnv(),
      isRemote: false,
      openUrl: vi.fn(),
      oauth: { createVpsAwareHandlers: vi.fn() },
    });
    const saved = setup?.configPatch?.models?.providers?.[id]?.models?.[0];
    if (!saved) {
      throw new Error("Missing provider setup row");
    }
    expect(fetchWithSsrFGuard).not.toHaveBeenCalled();
    expect(saved).not.toHaveProperty("reasoning");
    expect(saved).not.toHaveProperty("input");
    const { validateConfigObjectRaw } = await import("../config/validation-core.js");
    const { applyModelDefaults } = await import("../config/defaults.js");
    const { loadBundledPluginManifestRegistry } =
      await import("../plugins/manifest-registry-build.js");
    const raw = validateConfigObjectRaw(setup?.configPatch);
    if (!raw.ok) {
      throw new Error("Invalid setup configuration");
    }
    const sourceModelFields = buildSourceModelFields(raw.config.models?.providers);
    const onboarded = applyModelDefaults(raw.config, {
      manifestRegistry: loadBundledPluginManifestRegistry({ env: process.env }),
    }).models?.providers?.[id];
    if (!onboarded) {
      throw new Error("Missing resolved configuration");
    }
    expect(onboarded.models[0]).toMatchObject({
      id: nano.id,
      contextWindow: 128000,
      maxTokens: 32768,
      reasoning: true,
      input: ["text", "image"],
      compat: {
        defaultThinkingLevel: "high",
        thinkingLevels: ["low", "high", "max"],
        requiresToolResultName: true,
      },
    });
    const configured = {
      baseUrl,
      api: "openai-completions" as const,
      models: [{ ...nano, ...saved, reasoning: false }],
    };
    const config = {
      models: { providers: { [id]: configured } },
      agents: { defaults: { models: { [`${id}/*`]: {} } } },
    };
    listModels([{ id: nano.id }, { id: flash.id }]);
    const catalog = await discover(id, config);
    if (!catalog || !("provider" in catalog)) {
      throw new Error("Expected a provider listing");
    }
    const merged = mergeProviderModels(catalog.provider, configured, { providerId: id });
    const resolved = merged.models.map((row) =>
      normalizeResolvedModel({
        provider: id,
        cfg: config,
        model: {
          ...row,
          provider: id,
          baseUrl,
          api: "openai-completions",
          input: row.input.filter((kind) => kind === "text" || kind === "image"),
        },
      }),
    );
    expect(resolved.map((model) => [model.id, model.reasoning])).toEqual([
      [nano.id, false],
      [flash.id, true],
    ]);

    const refreshedConfig = { ...config, models: { providers: { [id]: onboarded } } };
    listModels([
      {
        id: nano.id,
        input_modalities: ["text"],
        reasoning: false,
        max_model_len: 32768,
        max_completion_tokens: 2048,
      },
    ]);
    const refreshed = await discover(id, refreshedConfig);
    if (!refreshed || !("provider" in refreshed)) {
      throw new Error("Missing refreshed provider listing");
    }
    const [limited] = mergeProviderModels(refreshed.provider, onboarded, {
      providerId: id,
      sourceModelFields,
    }).models;
    expect(limited).toMatchObject({
      input: ["text"],
      reasoning: false,
      contextWindow: 32768,
      maxTokens: 2048,
    });
    expect(limited?.compat?.thinkingLevels).toBeUndefined();
    expect(limited?.thinkingLevelMap).toBeUndefined();
    for (const maxTokens of [1024, 65536]) {
      const declaration = {
        ...onboarded,
        models: onboarded.models.map((model) => ({ ...model, maxTokens })),
      };
      const source = {
        ...declaration,
        models: declaration.models.map(({ contextWindow: _window, ...model }) => model),
      };
      const [bounded] = mergeProviderModels(refreshed.provider, declaration, {
        providerId: id,
        sourceModelFields: buildSourceModelFields({ [id]: source }),
      }).models;
      expect(bounded?.maxTokens).toBe(Math.min(maxTokens, 32768));
    }
    const other = mergeProviderModels(
      refreshed.provider,
      { ...onboarded, baseUrl: defaultBaseUrl },
      { providerId: id },
    );
    expect(other.models[0]).toMatchObject({ input: ["text", "image"], reasoning: true });
  });

  it("uses NemoChonk vision, tools and reasoning for chat and checkpoints without changing aliases or serving limits", async () => {
    const nano = "mistralai/NemoChonk-Nano-95B-A7B-Preview";
    const flash = "mistralai/NemoChonk-Flash-422B-A24B-Preview";
    const alias = "local/NemoChonk-Nano-95B-A7B-Preview";

    listModels([nano, flash, alias].map((modelId) => ({ id: modelId, max_model_len: 32768 })));
    const capabilities = {
      input: ["text", "image"],
      reasoning: true,
      contextWindow: 32768,
      compat: {
        defaultThinkingLevel: "high",
        thinkingRequired: true,
        thinkingLevels: ["low", "high", "max"],
      },
    };
    const catalog = await discover(id, {});
    expect(catalog).toMatchObject({
      provider: {
        models: [
          { id: nano, ...capabilities },
          { id: flash, ...capabilities },
          { id: alias, input: ["text"], reasoning: false },
        ],
      },
    });
    if (!catalog || !("provider" in catalog)) {
      throw new Error("Expected a provider listing");
    }
    const { buildOpenAICompletionsParams } = await import("./provider-transport-runtime.js");
    const { makeAgentAssistantMessage, makeAgentUserMessage } =
      await import("../agents/test-helpers/agent-message-fixtures.js");
    const { createColdCheckpointRequest } =
      await import("../agents/sessions/compaction/checkpoint.js");
    const { createAssistantMessageEventStream } = await import("@openclaw/llm-core");
    for (const row of catalog.provider.models.slice(0, 2)) {
      const model = {
        ...row,
        input: row.input.filter((kind) => kind === "text" || kind === "image"),
        api: "openai-completions" as const,
        provider: id,
        baseUrl: defaultBaseUrl,
      };
      const user = makeAgentUserMessage({
        content: [{ type: "image", data: "aGVsbG8=", mimeType: "image/png" }],
      });
      const assistant = makeAgentAssistantMessage({
        api: model.api,
        provider: id,
        model: row.id,
        stopReason: "toolUse",
        content: [{ type: "toolCall", id: "AbC123xyz", name: "lookup", arguments: {} }],
      });
      for (const reasoning of ["low", "high", "max"] as const) {
        const payload = buildOpenAICompletionsParams(
          model,
          {
            systemPrompt: "Inspect the image.",
            messages: [
              user,
              assistant,
              {
                role: "toolResult",
                toolCallId: "AbC123xyz",
                toolName: "lookup",
                timestamp: 1,
                isError: false,
                content: [{ type: "text", text: "blue" }],
              },
            ],
          },
          { reasoning },
        );
        expect(payload).toMatchObject({
          model: row.id,
          reasoning_effort: reasoning,
          messages: [
            { role: "system" },
            {
              role: "user",
              content: [
                { type: "image_url", image_url: { url: "data:image/png;base64,aGVsbG8=" } },
              ],
            },
            {
              role: "assistant",
              tool_calls: [{ id: "AbC123xyz", function: { name: "lookup" } }],
            },
            { role: "tool", tool_call_id: "AbC123xyz", name: "lookup" },
          ],
        });
      }
      for (const [reasoning, effort] of [
        [undefined, "high"],
        ["off", "low"],
      ] as const) {
        let checkpoint: Record<string, unknown> | undefined;
        const cold = createColdCheckpointRequest({
          model,
          pathEntries: [],
          promptTokens: 32768,
          options: { reasoning },
          systemPrompt: "Summarize.",
          convertToLlm: (messages) => messages.filter((message) => message.role === "user"),
          streamFn: (requestModel, context, options) => {
            checkpoint = buildOpenAICompletionsParams(requestModel, context, options);
            const stream = createAssistantMessageEventStream();
            stream.end(makeAgentAssistantMessage({ content: [{ type: "text", text: "Summary" }] }));
            return stream;
          },
        });
        await cold("Write a checkpoint.", new AbortController().signal);
        expect(checkpoint).toMatchObject({
          model: row.id,
          reasoning_effort: effort,
          messages: [{ role: "system" }, { role: "user" }],
        });
      }
    }
  });

  it("preserves explicit non-chat declarations alongside size without probing runtime props", async () => {
    const parameterCount = 4_000_000_000;
    const declarations = [
      { capabilities: { chat: false } },
      { model_type: "embedding" },
      { inference: { chat: false } },
      { capabilities: { chat: true } },
      {},
    ];
    fetchWithSsrFGuard.mockResolvedValueOnce({
      response: Response.json({
        data: declarations.map((declaration, i) => ({
          id: "opaque-" + i,
          parameterCount,
          ...declaration,
        })),
      }),
      finalUrl: `${defaultBaseUrl}/models`,
      release: async () => {},
    });
    const listing = await discover(id, {});
    expect(listing).toMatchObject({
      provider: { models: declarations.map((_, i) => ({ id: "opaque-" + i, parameterCount })) },
    });
    expect(
      listing && "provider" in listing && listing.provider.models.map((m) => m.inference?.chat),
    ).toEqual([false, false, false, undefined, undefined]);
    expect(fetchWithSsrFGuard).toHaveBeenCalledOnce();
  });

  it("lists advertised models using configured headers and request transport", async () => {
    const config: OpenClawConfig = {
      agents: { defaults: { models: { [`${id}/*`]: {} } } },
      models: {
        providers: {
          [id === "sglang" ? "SGLang" : id]: {
            baseUrl,
            apiKey: "fixture-key",
            headers: { "X-Proof": { source: "env", provider: "default", id: "CATALOG_FIXTURE" } },
            request: {
              allowPrivateNetwork: false,
              headers: { "X-Request": "discovery" },
              proxy: {
                mode: "explicit-proxy",
                url: "https://proxy.example:8443",
                tls: { ca: "fixture-proxy-ca" },
              },
            },
            models: [buildCatalogModel("declared-model")],
          },
        },
      },
    };
    const original = structuredClone(config);
    respondToDiscovery("yes");

    await expect(discover(id, config)).resolves.toMatchObject({
      provider: { models: [{ id: "declared-model" }, { id: "extra-model" }] },
    });
    expect(fetchWithSsrFGuard).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        url: `${baseUrl}/models`,
        init: {
          mode: "same-origin",
          headers: {
            Authorization: "Bearer fixture-key",
            "X-Proof": "yes",
            "X-Request": "discovery",
          },
        },
        capture: { sensitiveRequestHeaderNames: expect.arrayContaining(["X-Proof", "X-Request"]) },
        policy: undefined,
        dispatcherPolicy: {
          mode: "explicit-proxy",
          proxyUrl: "https://proxy.example:8443",
          proxyTls: { ca: "fixture-proxy-ca" },
        },
        timeoutMs: 5_000,
      }),
    );
    expect(config).toEqual(original);
  });

  it.each(["configured", "env-only"])(
    "keeps %s discovery without custom headers unchanged",
    async (mode) => {
      const config: OpenClawConfig =
        mode === "configured"
          ? {
              agents: { defaults: { models: { [`${id}/*`]: {} } } },
              models: { providers: { [id]: { baseUrl, models: [] } } },
            }
          : {};
      respondToDiscovery();

      await expect(discover(id, config)).resolves.toMatchObject({
        provider: { models: [{ id: "declared-model" }, { id: "extra-model" }] },
      });
      expect(fetchWithSsrFGuard).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          url: `${mode === "configured" ? baseUrl : defaultBaseUrl}/models`,
          init: { headers: { Authorization: "Bearer fixture-key" } },
          dispatcherPolicy: undefined,
          timeoutMs: 5_000,
        }),
      );
    },
  );
});
