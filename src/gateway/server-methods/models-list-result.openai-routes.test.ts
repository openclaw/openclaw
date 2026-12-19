import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import {
  resolveAgentCredentialMapFromStore,
  resolveUsableAgentCredentialModes,
} from "../../agents/agent-auth-credentials.js";
import { createApiKeyCredential } from "../../agents/auth-profiles/credential-fixtures.test-support.js";
import { configForProviders } from "../../agents/model-auth.fixtures.test-support.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { withEnvAsync } from "../../test-utils/env.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import {
  readPreparedCatalog,
  registerGatewayModelCatalogPrivateAccess,
} from "../server-model-catalog-auth.js";
import { WITHOUT_OPENAI_ENV_AUTH } from "../test-helpers.env.js";
import { buildModelsListResult } from "./models-list-result.js";
import {
  catalogEntry,
  listModels,
  providerCatalogEntry,
  createModelsListTestContext,
  modelAuthStore,
} from "./models-list-result.openai-routes.test-support.js";
import * as runtimeChoices from "./models-list-runtime-choices.js";

const IMPLICIT_CODEX_RUNTIME = {
  id: "codex",
  cloudPlacementSupported: false,
  devicePlacementSupported: false,
  source: "implicit",
} as const;
const IMPLICIT_OPENCLAW_RUNTIME = {
  id: "openclaw",
  cloudPlacementSupported: true,
  cloudPlacementExecutionMode: "remote-exec",
  devicePlacement: { requiredNodeCommands: [], consumesWorkerSlot: false },
  devicePlacementSupported: true,
  source: "implicit",
} as const;

describe("models.list OpenAI routes", () => {
  it("does not promote a private audio profile into provider-wide runtime readiness", async () => {
    const profileId = "openai:audio";
    const cfg: OpenClawConfig = {
      tools: {
        media: {
          audio: { baseUrl: "https://transcription.example.test/v1" },
          models: [{ provider: "openai", profile: profileId, capabilities: ["audio"] }],
        },
      },
    };
    const store = modelAuthStore({
      [profileId]: createApiKeyCredential("openai", "synthetic-private-key"),
    });
    const selectedProfileIds = new Map<string, string>();
    const credentials = resolveAgentCredentialMapFromStore(store, {
      config: cfg,
      selectedProfileIds,
    });
    await withEnvAsync(WITHOUT_OPENAI_ENV_AUTH, async () => {
      const context = createModelsListTestContext({
        cfg,
        catalog: [catalogEntry("gpt-5.5", "openai-responses")],
        catalogComplete: true,
        preparedAuthStore: store,
        preparedAuthModes: resolveUsableAgentCredentialModes(credentials, selectedProfileIds),
      });
      const result = await buildModelsListResult({
        source: { kind: "gateway", context },
        params: { view: "all", includeDefaultModels: false },
      });
      expect(result.models).toMatchObject([
        { provider: "openai", id: "gpt-5.5", available: false },
      ]);
    });
  });

  it("only prepares the requested provider's rows in a full catalog refresh", async () => {
    const context = createModelsListTestContext({
      catalog: [
        catalogEntry("shared", "openai-responses"),
        providerCatalogEntry("local", "shared"),
        providerCatalogEntry("local", "other"),
      ],
      catalogComplete: true,
      preparedAuthStore: { version: 1, profiles: {} },
      catalogDiagnostics: { providerOutcomes: [{ provider: "local", status: "ready" }] },
    });
    const read = (provider?: string) =>
      buildModelsListResult({
        source: { kind: "gateway", context },
        params: { view: "all", refresh: true, provider, includeDefaultModels: false },
      });
    using prepare = vi.spyOn(runtimeChoices, "prepareModelPickerRuntimeProjection");
    const all = await read();
    expect(prepare.mock.calls.map(([{ entry }]) => entry.provider)).toContain("local");
    prepare.mockClear();

    const scoped = await read("openai");
    const expected = all.models.filter((row) => row.provider === "openai");
    expect(expected.map((row) => row.id)).toEqual(["shared"]);
    expect(scoped).toEqual({ ...all, models: expected });
    expect(prepare.mock.calls.map(([{ entry }]) => entry.provider)).toEqual(["openai"]);
  });

  it("uses the system-agent owner when no request agent is given", async () => {
    const config: OpenClawConfig = {
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "worker" } },
        entries: {
          main: { models: { "openai/gpt-owner": { agentRuntime: { id: "codex" } } } },
          worker: {
            models: { "openai/gpt-owner": { agentRuntime: { id: "openclaw" } } },
          },
        },
      },
    };
    const context = createModelsListTestContext({
      agentId: "worker",
      cfg: config,
      catalog: [catalogEntry("gpt-owner", "openai-responses")],
    });
    const published = expectDefined(
      await readPreparedCatalog(context, "worker"),
      "Published catalog fixture must supply the system-agent owner",
    );
    const readPrepared = vi.fn(async () => published);
    registerGatewayModelCatalogPrivateAccess(context.loadGatewayModelCatalogSnapshot, {
      readPrepared,
      loadDeferred: async () => {
        throw new Error("Ordinary inventory acquired models");
      },
    });
    const result = await buildModelsListResult({
      source: { kind: "gateway", context },
      params: { view: "all" },
    });
    expect(readPrepared).toHaveBeenCalledExactlyOnceWith({ agentId: "worker" });
    expect(result.models).toEqual([
      expect.objectContaining({
        id: "gpt-owner",
        provider: "openai",
        agentRuntime: { ...IMPLICIT_OPENCLAW_RUNTIME, source: "model" },
      }),
    ]);
  });

  it("does not project another owner's catalog as an explicitly requested agent", async () => {
    const config: OpenClawConfig = {
      agents: { entries: { main: {}, worker: {} } },
    };
    const context = createModelsListTestContext({
      agentId: "main",
      cfg: config,
      catalog: [catalogEntry("gpt-main", "openai-responses")],
    });
    await expect(
      buildModelsListResult({
        source: { kind: "gateway", context },
        agentId: "worker",
        params: { view: "all" },
      }),
    ).resolves.toEqual({ models: [] });
  });

  it("keeps route-aware default browse indeterminate without the provider artifact", async () => {
    const resolveRoutes = vi.fn(() => null);
    const createResolver = vi.fn(() => resolveRoutes);
    await withEnvAsync(
      { ...WITHOUT_OPENAI_ENV_AUTH, OPENAI_API_KEY: "test-token-placeholder" },
      async () => {
        await expect(
          listModels({
            view: "default",
            catalog: [
              catalogEntry("gpt-5.5", "openai-responses"),
              catalogEntry("gpt-5.6", "openai-responses"),
            ],
            routeResolverFactory: createResolver,
          }),
        ).resolves.toEqual({ models: [] });
      },
    );
    expect(createResolver).toHaveBeenCalledOnce();
    expect(resolveRoutes).toHaveBeenCalledTimes(2);
  });

  it("keeps the Codex Access default while omitting unobserved route metadata", async () => {
    const routeResolverFactory = vi.fn(() => () => ({
      kind: "indeterminate" as const,
      defaultRuntimeId: "codex",
    }));
    const row = {
      ...catalogEntry("gpt-5.6", "openai-responses"),
      baseUrl: "https://api.openai.com/v1",
      contextTokens: 800_000,
      contextWindow: 1_000_000,
      input: ["text", "image"],
      params: { apiKey: "private" },
      compat: { supportsStore: false },
      mediaInput: { image: { maxBytes: 42 } },
      providerOrder: 3,
      reasoning: true,
    } as ModelCatalogEntry;

    await expect(listModels({ catalog: [row], routeResolverFactory })).resolves.toStrictEqual({
      models: [
        {
          id: "gpt-5.6",
          name: "gpt-5.6",
          provider: "openai",
          agentRuntime: IMPLICIT_CODEX_RUNTIME,
          cyberAccessProgramDefault: "standard",
        },
      ],
    });
  });

  it("keeps the all view exhaustive while default hides incompatible implicit rows", async () => {
    const cfg = configForProviders({
      openai: {
        api: "openai-chatgpt-responses",
        baseUrl: "https://chatgpt.com/backend-api/codex",
        models: [{ id: "gpt-5.6", name: "GPT-5.6" }],
      },
    }) as unknown as OpenClawConfig;

    const incompatibleRow = {
      ...catalogEntry("chat-latest", "openai-chatgpt-responses"),
      reasoning: true,
    } as ModelCatalogEntry;

    const all = await listModels({
      cfg,
      catalog: [catalogEntry("gpt-5.6", "openai-chatgpt-responses"), incompatibleRow],
    });
    expect(all.models).toHaveLength(2);
    expect(all).toEqual({
      models: expect.arrayContaining([
        {
          id: "chat-latest",
          name: "chat-latest",
          provider: "openai",
          agentRuntime: IMPLICIT_OPENCLAW_RUNTIME,
          available: false,
        },
        {
          id: "gpt-5.6",
          name: "GPT-5.6",
          provider: "openai",
          agentRuntime: IMPLICIT_OPENCLAW_RUNTIME,
          available: false,
          tags: ["default"],
        },
      ]),
    });

    await expect(
      listModels({
        cfg,
        view: "default",
        catalog: [catalogEntry("gpt-5.6", "openai-chatgpt-responses"), incompatibleRow],
      }),
    ).resolves.toEqual({
      models: [
        {
          id: "gpt-5.6",
          name: "GPT-5.6",
          provider: "openai",
          agentRuntime: IMPLICIT_OPENCLAW_RUNTIME,
          available: false,
          tags: ["default"],
        },
      ],
    });
  });
  it("uses auth.order to project one logical route and its capabilities", async () => {
    await withEnvAsync(WITHOUT_OPENAI_ENV_AUTH, async () => {
      await withOpenClawTestState(
        {
          layout: "state-only",
          prefix: "openclaw-models-list-openai-auth-order-",
          agentEnv: "main",
        },
        async (state) => {
          await state.writeAuthProfiles({
            version: 1,
            profiles: {
              "openai:chatgpt": {
                type: "oauth",
                provider: "openai",
                access: "chatgpt-access",
                refresh: "chatgpt-refresh",
                expires: Date.now() + 30 * 60_000,
              },
              "openai:key": {
                type: "api_key",
                provider: "openai",
                key: "test-key",
              },
            },
          });
          const cfg = {
            auth: { order: { openai: ["openai:chatgpt", "openai:key"] } },
          } as unknown as OpenClawConfig;
          const row = {
            ...catalogEntry("gpt-5.5", "openai-responses"),
            baseUrl: "https://api.openai.com/v1",
            contextWindow: 1_000_000,
            reasoning: true,
          } as ModelCatalogEntry;

          await expect(listModels({ catalog: [row], cfg })).resolves.toEqual({
            models: [
              expect.objectContaining({
                id: "gpt-5.5",
                name: "gpt-5.5",
                provider: "openai",
                agentRuntime: IMPLICIT_CODEX_RUNTIME,
                available: true,
              }),
            ],
          });

          const chatGPTRow = {
            ...catalogEntry("gpt-5.5", "openai-chatgpt-responses"),
            baseUrl: "https://chatgpt.com/backend-api/codex",
            contextWindow: 400_000,
            params: { apiKey: "private" },
            compat: { supportsStore: false },
            mediaInput: { image: { maxBytes: 42 } },
            reasoning: true,
          } as ModelCatalogEntry;
          const subscriptionProjection = {
            models: [
              expect.objectContaining({
                id: "gpt-5.5",
                name: "gpt-5.5",
                provider: "openai",
                agentRuntime: IMPLICIT_CODEX_RUNTIME,
                contextWindow: 400_000,
                reasoning: true,
                available: true,
              }),
            ],
          };
          await expect(listModels({ catalog: [row, chatGPTRow], cfg })).resolves.toEqual(
            subscriptionProjection,
          );
          await expect(listModels({ catalog: [chatGPTRow, row], cfg })).resolves.toEqual(
            subscriptionProjection,
          );

          const inventoryConfig = {
            ...cfg,
            models: configForProviders({
              openai: {
                models: [{ id: "gpt-5.5", name: "GPT-5.5" }],
              },
            }).models,
          } as unknown as OpenClawConfig;
          await expect(
            listModels({
              catalog: [
                { ...row, input: ["text", "image"] },
                { ...chatGPTRow, input: ["text", "video"] },
              ],
              cfg: inventoryConfig,
              view: "provider-config",
            }),
          ).resolves.toEqual({
            models: [
              expect.objectContaining({
                id: "gpt-5.5",
                name: "GPT-5.5",
                provider: "openai",
                agentRuntime: IMPLICIT_CODEX_RUNTIME,
                contextWindow: 400_000,
                reasoning: true,
                input: ["text", "video"],
                available: true,
              }),
            ],
          });

          await expect(
            listModels({ catalog: [row, chatGPTRow], cfg, view: "default" }),
          ).resolves.toEqual(subscriptionProjection);

          const apiKeyFirst = {
            auth: { order: { openai: ["openai:key", "openai:chatgpt"] } },
          } as unknown as OpenClawConfig;
          await expect(listModels({ catalog: [row], cfg: apiKeyFirst })).resolves.toEqual({
            models: [
              expect.objectContaining({
                id: "gpt-5.5",
                name: "gpt-5.5",
                provider: "openai",
                agentRuntime: IMPLICIT_CODEX_RUNTIME,
                contextWindow: 1_000_000,
                reasoning: true,
                available: true,
              }),
            ],
          });
        },
      );
    });
  });

  it("includes runtime-discovered rows for configured providers without explicit models", async () => {
    await withEnvAsync(WITHOUT_OPENAI_ENV_AUTH, async () => {
      const cfg = configForProviders({
        litellm: {
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:14004",
        },
      }) as unknown as OpenClawConfig;

      await expect(
        listModels({
          cfg,
          discoveryModes: { litellm: "runtime" },
          view: "provider-config",
          catalog: [
            providerCatalogEntry("litellm", "model-a"),
            providerCatalogEntry("litellm", "model-b"),
          ],
        }),
      ).resolves.toEqual({
        models: [
          expect.objectContaining({ id: "model-a", provider: "litellm" }),
          expect.objectContaining({ id: "model-b", provider: "litellm" }),
        ],
      });
    });
  });

  it("does not infer runtime inventory for static providers without explicit models", async () => {
    await withEnvAsync(WITHOUT_OPENAI_ENV_AUTH, async () => {
      const cfg = configForProviders({
        kimi: {
          api: "openai-completions",
          baseUrl: "https://api.kimi.com/coding/v1",
        },
      }) as unknown as OpenClawConfig;

      await expect(
        listModels({
          cfg,
          discoveryModes: { kimi: "static" },
          view: "provider-config",
          catalog: [providerCatalogEntry("kimi", "kimi-for-coding")],
        }),
      ).resolves.toEqual({ models: [] });
    });
  });

  it("resolves configured fallback aliases before retaining unavailable rows", async () => {
    await withEnvAsync(WITHOUT_OPENAI_ENV_AUTH, async () => {
      const cfg = {
        agents: {
          defaults: {
            model: {
              primary: "anthropic/claude-test",
              fallbacks: ["fast"],
            },
            models: {
              "openai/chat-latest": { alias: "fast" },
            },
          },
        },
        models: configForProviders({
          openai: {
            api: "openai-chatgpt-responses",
            baseUrl: "https://chatgpt.com/backend-api/codex",
            models: [],
          },
        }).models,
      } as unknown as OpenClawConfig;

      await expect(
        listModels({
          cfg,
          view: "configured",
          includeDefaultModels: false,
          catalog: [catalogEntry("chat-latest", "openai-chatgpt-responses")],
        }),
      ).resolves.toEqual({
        models: [
          {
            id: "chat-latest",
            name: "chat-latest",
            provider: "openai",
            alias: "fast",
            agentRuntime: IMPLICIT_OPENCLAW_RUNTIME,
            available: false,
            tags: ["fallback#1", "configured"],
          },
        ],
      });
    });
  });
});

async function withPublishedCatalog(
  run: (context: ReturnType<typeof createModelsListTestContext>) => Promise<void>,
) {
  await withOpenClawTestState(
    { layout: "state-only", prefix: "published-catalog-read-" },
    async (state) => {
      await run(
        createModelsListTestContext({
          agentDir: state.agentDir(),
          workspaceDir: state.workspaceDir,
          catalog: [providerCatalogEntry("ollama", "published-model")],
          cfg: {
            agents: {
              defaults: {
                model: { primary: "ollama/published-model" },
                modelPolicy: { allow: ["ollama/*"] },
              },
            },
          },
        }),
      );
    },
  );
}

describe("models.list published inventory", () => {
  it("refuses a retired generation and permits a later current read without discovery", async () => {
    await withPublishedCatalog(async (context) => {
      const first = expectDefined(
        await readPreparedCatalog(context, "main"),
        "Published catalog fixture must supply its owner",
      );
      let published = { ...first, isCurrent: () => false };
      const loadDeferred = vi.fn(async () => published);
      registerGatewayModelCatalogPrivateAccess(context.loadGatewayModelCatalogSnapshot, {
        loadDeferred,
        readPrepared: async () => published,
      });
      await expect(
        buildModelsListResult({
          source: { kind: "gateway", context },
          agentId: "main",
          params: { view: "all" },
        }),
      ).rejects.toThrow("Model catalog changed");
      published = { ...first, isCurrent: () => true };
      const current = await buildModelsListResult({
        source: { kind: "gateway", context },
        agentId: "main",
        params: { view: "all" },
      });
      expect(current.models.some((model) => model.id === "published-model")).toBe(true);
      expect(loadDeferred).not.toHaveBeenCalled();
    });
  });

  it("reports a missing published owner without starting acquisition", async () => {
    await withPublishedCatalog(async (context) => {
      const published = expectDefined(
        await readPreparedCatalog(context, "main"),
        "Published catalog fixture must supply its owner",
      );
      const loadDeferred = vi.fn(async () => published);
      registerGatewayModelCatalogPrivateAccess(context.loadGatewayModelCatalogSnapshot, {
        loadDeferred,
        readPrepared: async () => undefined,
      });
      await expect(
        buildModelsListResult({
          source: { kind: "gateway", context },
          agentId: "main",
          params: {},
        }),
      ).rejects.toThrow("Model catalog is not ready");
      expect(loadDeferred).not.toHaveBeenCalled();
    });
  });

  it("returns the generation published by an explicit refresh", async () => {
    await withPublishedCatalog(async (context) => {
      let published = expectDefined(
        await readPreparedCatalog(context, "main"),
        "Published catalog fixture must supply its owner",
      );
      const refreshed = providerCatalogEntry("ollama", "refreshed-model");
      const loadDeferred = vi.fn(async () => {
        published = { ...published, entries: [refreshed], routeVariants: [refreshed] };
        return published;
      });
      registerGatewayModelCatalogPrivateAccess(context.loadGatewayModelCatalogSnapshot, {
        loadDeferred,
        readPrepared: async () => published,
      });
      const result = await buildModelsListResult({
        source: { kind: "gateway", context },
        agentId: "main",
        params: { view: "all", refresh: true },
      });
      expect(result.models.some((model) => model.id === "refreshed-model")).toBe(true);
      expect(loadDeferred).toHaveBeenCalledExactlyOnceWith({
        agentId: "main",
        readOnly: false,
        refreshFullCatalog: true,
      });
    });
  });
});
