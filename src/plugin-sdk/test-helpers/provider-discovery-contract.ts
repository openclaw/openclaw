import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runProviderCatalog } from "../../plugins/provider-discovery.js";
import {
  registerProviderPlugins as registerProviders,
  requireRegisteredProvider as requireProvider,
} from "../../test-utils/plugin-registration.js";
import type { AuthProfileStore, OpenClawConfig } from "../provider-auth.js";

const resolveCopilotRuntimeAuthMock = vi.hoisted(() => vi.fn());
const discoverLocalModelsMock = vi.hoisted(() => vi.fn());
const ensureAuthProfileStoreMock = vi.hoisted(() => vi.fn());
const listProfilesForProviderMock = vi.hoisted(() => vi.fn());

export type ProviderDiscoveryContractPluginLoader = () => Promise<{
  default: Parameters<typeof registerProviders>[0];
}>;

type ProviderHandle = Awaited<ReturnType<typeof registerProviders>>[number];

type DiscoveryContractOptions = {
  load: ProviderDiscoveryContractPluginLoader;
  providerIds: readonly string[];
  githubCopilotRegisterRuntimeModuleId?: string;
};

function setRuntimeAuthStore(store?: AuthProfileStore) {
  ensureAuthProfileStoreMock.mockReturnValue(store ?? { version: 1, profiles: {} });
  listProfilesForProviderMock.mockImplementation(
    (authStore: AuthProfileStore, providerId: string) =>
      Object.entries(authStore.profiles)
        .filter(([, credential]) => credential.provider === providerId)
        .map(([profileId]) => profileId),
  );
}

function setProfile(profileId: string, credential: AuthProfileStore["profiles"][string]) {
  setRuntimeAuthStore({ version: 1, profiles: { [profileId]: credential } });
}

function installCatalogFetch(ids: string[]) {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({ data: ids.map((id) => ({ id })) })),
    );
  });
  afterEach(() => vi.unstubAllGlobals());
}

function providerConfig(
  id: string,
  config: NonNullable<NonNullable<OpenClawConfig["models"]>["providers"]>[string],
): OpenClawConfig {
  return { models: { providers: { [id]: config } } };
}

type ProviderCatalogParams = Parameters<typeof runProviderCatalog>[0];

function runCatalog(
  params: Pick<ProviderCatalogParams, "provider"> &
    Partial<
      Pick<
        ProviderCatalogParams,
        "config" | "env" | "resolveProviderApiKey" | "resolveProviderAuth"
      >
    >,
) {
  return runProviderCatalog({
    provider: params.provider,
    config: params.config ?? {},
    env: params.env ?? ({} as NodeJS.ProcessEnv),
    resolveProviderApiKey: params.resolveProviderApiKey ?? (() => ({ apiKey: undefined })),
    resolveProviderAuth:
      params.resolveProviderAuth ??
      ((_, options) => ({
        apiKey: options?.oauthMarker,
        discoveryApiKey: undefined,
        mode: options?.oauthMarker ? "oauth" : "none",
        source: options?.oauthMarker ? "profile" : "none",
      })),
  });
}

function apiKeyResolvers(apiKey: string) {
  return {
    resolveProviderApiKey: () => ({ apiKey }),
    resolveProviderAuth: () => ({
      apiKey,
      discoveryApiKey: undefined,
      mode: "api_key" as const,
      source: "env" as const,
    }),
  };
}
const noAuth = () => ({
  apiKey: undefined,
  discoveryApiKey: undefined,
  mode: "none" as const,
  source: "none" as const,
});

function runSelfHostedCatalog(provider: ProviderHandle, config: OpenClawConfig = {}) {
  const envName = provider.id === "vllm" ? "VLLM_API_KEY" : "SGLANG_API_KEY";
  const key = provider.id === "vllm" ? "env-vllm-key" : "env-sglang-key";
  const credential = { apiKey: envName, discoveryApiKey: key };
  return runCatalog({
    provider,
    config,
    env: { [envName]: key },
    resolveProviderApiKey: () => credential,
    resolveProviderAuth: () => ({ ...credential, mode: "api_key", source: "env" }),
  });
}

async function expectSelfHostedCatalog(
  provider: ProviderHandle,
  models: Array<{ id: string; name: string }>,
  baseUrl: string,
  config: OpenClawConfig = {},
) {
  discoverLocalModelsMock.mockImplementationOnce(
    async (call: { onDiscoveryResult?: (result: unknown) => void }) => {
      call.onDiscoveryResult?.({ kind: "success", health: "unknown", rows: [], fetchedAt: 0 });
      return structuredClone(models);
    },
  );
  await expect(runSelfHostedCatalog(provider, config)).resolves.toEqual({
    provider: {
      baseUrl,
      api: "openai-completions",
      apiKey: provider.id.toUpperCase() + "_API_KEY",
      models,
    },
    outcomes: [{ provider: provider.id, status: "ready" }],
  });
  expect(discoverLocalModelsMock).toHaveBeenCalledWith({
    apiKey: provider.id === "vllm" ? "env-vllm-key" : "env-sglang-key",
    baseUrl,
    configuredProvider: config.models?.providers?.[provider.id]
      ? { config, id: provider.id, catalogDeclaration: config.models.providers[provider.id] }
      : undefined,
    env: { [`${provider.id.toUpperCase()}_API_KEY`]: `env-${provider.id}-key` },
    signal: undefined,
    label: provider.id === "vllm" ? "vLLM" : "SGLang",
    discoverRuntimeContext: false,
    onDiscoveryResult: expect.any(Function),
  });
}

function selfHostedConfig(providerId: string, model: string, baseUrl: string): OpenClawConfig {
  return {
    ...providerConfig(providerId, {
      baseUrl,
      apiKey: providerId.toUpperCase() + "_API_KEY",
      api: "openai-completions",
      models: [],
    }),
    agents: { defaults: { models: { [model]: {} } } },
  };
}

function expectCatalog(
  params: Parameters<typeof runCatalog>[0],
  fields: Record<string, unknown>,
  modelIds: string[] = [],
) {
  return expect(runCatalog(params)).resolves.toMatchObject({
    provider: {
      ...fields,
      models: expect.arrayContaining(modelIds.map((id) => expect.objectContaining({ id }))),
    },
  });
}

function installDiscoveryHooks(options: DiscoveryContractOptions) {
  const providers = new Map<string, ProviderHandle>();
  beforeAll(async () => {
    vi.resetModules();
    vi.doMock("openclaw/plugin-sdk/provider-auth", async (importOriginal) => {
      const actual = await importOriginal<typeof import("../provider-auth.js")>();
      return {
        ...actual,
        DEFAULT_COPILOT_API_BASE_URL: "https://api.individual.githubcopilot.com",
        MINIMAX_OAUTH_MARKER: "minimax-oauth",
        buildCopilotIdeHeaders: vi.fn(() => ({
          "Editor-Version": "vscode/1.96.2",
          "User-Agent": "GitHubCopilotChat/0.26.7",
        })),
        coerceSecretRef: asNullableRecord,
        ensureAuthProfileStore: ensureAuthProfileStoreMock,
        ensureAuthProfileStoreAsync: async (...args: unknown[]) =>
          ensureAuthProfileStoreMock(...args),
        listProfilesForProvider: listProfilesForProviderMock,
        normalizeGithubCopilotDomain: (raw: unknown) => {
          const trimmed = typeof raw === "string" ? raw.trim().toLowerCase() : "";
          return trimmed === "github.com" || /^[a-z0-9-]+\.ghe\.com$/.test(trimmed)
            ? trimmed
            : "github.com";
        },
        normalizeOptionalSecretInput: normalizeOptionalString,
        resolveNonEnvSecretRefApiKeyMarker: (source: unknown) =>
          typeof source === "string" ? source : "",
      };
    });
    vi.doMock("../../plugins/provider-self-hosted-discovery.js", async (importOriginal) => {
      const actual =
        await importOriginal<typeof import("../../plugins/provider-self-hosted-discovery.js")>();
      return {
        ...actual,
        discoverOpenAICompatibleLocalModels: discoverLocalModelsMock,
      };
    });
    if (options.githubCopilotRegisterRuntimeModuleId) {
      vi.doMock(options.githubCopilotRegisterRuntimeModuleId, async () => {
        const actual = await vi.importActual<object>(options.githubCopilotRegisterRuntimeModuleId!);
        return {
          ...actual,
          resolveCopilotRuntimeAuth: resolveCopilotRuntimeAuthMock,
        };
      });
    }
    const { default: plugin } = await options.load();
    const registeredProviders = await registerProviders(plugin);
    for (const providerId of options.providerIds) {
      providers.set(providerId, requireProvider(registeredProviders, providerId));
    }
  });

  beforeEach(() => {
    setRuntimeAuthStore();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resolveCopilotRuntimeAuthMock.mockReset();
    discoverLocalModelsMock.mockReset();
    ensureAuthProfileStoreMock.mockReset();
    listProfilesForProviderMock.mockReset();
    setRuntimeAuthStore();
  });

  return (providerId: string) => providers.get(providerId)!;
}

export function describeGithubCopilotProviderDiscoveryContract(params: {
  load: ProviderDiscoveryContractPluginLoader;
  registerRuntimeModuleId: string;
}) {
  describe("github-copilot provider discovery contract", () => {
    const getProvider = installDiscoveryHooks({
      providerIds: ["github-copilot"],
      load: params.load,
      githubCopilotRegisterRuntimeModuleId: params.registerRuntimeModuleId,
    });

    it("keeps catalog disabled without env tokens or profiles", async () => {
      await expect(runCatalog({ provider: getProvider("github-copilot") })).resolves.toBeNull();
    });

    it("reports an unavailable profile catalog without replacing inventory", async () => {
      setProfile("github-copilot:github", {
        type: "token",
        provider: "github-copilot",
        token: "profile-token",
      });

      await expect(runCatalog({ provider: getProvider("github-copilot") })).resolves.toEqual({
        providers: {},
        outcomes: [
          { provider: "github-copilot", profileId: "github-copilot:github", status: "unavailable" },
        ],
      });
    });

    it("keeps env-token base URL resolution provider-owned", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [] }));
      resolveCopilotRuntimeAuthMock.mockResolvedValueOnce({
        apiKey: "copilot-api-token",
        source: "validated:https://api.github.com/copilot_internal/user",
        baseUrl: "https://copilot-proxy.example.com",
      });

      await expect(
        runCatalog({
          provider: getProvider("github-copilot"),
          env: { COPILOT_GITHUB_TOKEN: "github-env-token" },
        }),
      ).resolves.toEqual({
        provider: {
          baseUrl: "https://copilot-proxy.example.com",
          models: [],
        },
        outcomes: [{ provider: "github-copilot", status: "ready" }],
      });
      expect(resolveCopilotRuntimeAuthMock.mock.calls.at(0)?.[0]).toMatchObject({
        githubToken: "github-env-token",
        env: { COPILOT_GITHUB_TOKEN: "github-env-token" },
      });
    });
  });
}

function describeSelfHostedDiscoveryContract(
  params: { load: ProviderDiscoveryContractPluginLoader },
  id: "vllm" | "sglang",
  defaultUrl: string,
) {
  describe(`${id} provider discovery contract`, () => {
    const getProvider = installDiscoveryHooks({ ...params, providerIds: [id] });
    const routerUrl = `http://${id}-router.example/v1`;
    const models = [{ id: "contract-model", name: "Contract Model" }];

    it("keeps self-hosted discovery provider-owned", async () => {
      await expectSelfHostedCatalog(getProvider(id), models, defaultUrl);
    });

    it("uses configured transport only for provider wildcard discovery", async () => {
      await expectSelfHostedCatalog(
        getProvider(id),
        models,
        routerUrl,
        selfHostedConfig(id, `${id}/*`, routerUrl),
      );
    });

    if (id === "vllm") {
      it("keeps saved reasoning opt-outs after wildcard discovery and runtime normalization", async () => {
        const { buildCatalogModel } = await import("../provider-catalog.test-support.js");
        const { mergeProviderModels } = await import("../../agents/models-config.merge.js");
        const { normalizeResolvedModel } =
          await import("../../agents/embedded-agent-runner/model.provider-hooks.js");
        const nano = buildCatalogModel("mistralai/NemoChonk-Nano-95B-A7B-Preview");
        const flash = buildCatalogModel("mistralai/NemoChonk-Flash-422B-A24B-Preview");
        const { createQueuedWizardPrompter } =
          await import("../../test-utils/plugin-setup-wizard.js");
        const { createRuntimeEnv } = await import("../../test-utils/plugin-runtime-env.js");
        const { prompter } = createQueuedWizardPrompter({
          textValues: [routerUrl, "fixture-key", nano.id],
        });
        const setup = await getProvider(id).auth[0]?.run({
          config: {},
          prompter,
          runtime: createRuntimeEnv(),
          isRemote: false,
          openUrl: vi.fn(),
          oauth: { createVpsAwareHandlers: vi.fn() },
        });
        const saved = setup?.configPatch?.models?.providers?.vllm?.models?.[0];
        if (!saved) {
          throw new Error("Missing vLLM setup row");
        }
        expect(saved).toMatchObject({
          id: nano.id,
          reasoning: true,
          input: ["text", "image"],
          compat: {
            defaultThinkingLevel: "high",
            thinkingLevels: ["low", "high", "max"],
            requiresToolResultName: true,
          },
        });
        const configured = {
          baseUrl: routerUrl,
          api: "openai-completions" as const,
          models: [{ ...nano, ...saved, reasoning: false }],
        };
        const config = {
          ...providerConfig(id, configured),
          agents: { defaults: { models: { "vllm/*": {} } } },
        };
        discoverLocalModelsMock.mockResolvedValueOnce([nano, flash]);
        const catalog = await runSelfHostedCatalog(getProvider(id), config);
        if (!catalog || !("provider" in catalog)) {
          throw new Error("Expected a vLLM listing");
        }
        const merged = mergeProviderModels(catalog.provider, configured, { providerId: id });
        const resolved = merged.models.map((row) =>
          normalizeResolvedModel({
            provider: id,
            cfg: config,
            model: {
              ...row,
              provider: id,
              baseUrl: routerUrl,
              api: "openai-completions",
              input: row.input.filter((kind) => kind === "text" || kind === "image"),
            },
          }),
        );
        expect(resolved.map((model) => [model.id, model.reasoning])).toEqual([
          [nano.id, false],
          [flash.id, true],
        ]);
      });

      it("uses NemoChonk vision, tools and reasoning for chat and checkpoints without changing aliases or serving limits", async () => {
        const nano = "mistralai/NemoChonk-Nano-95B-A7B-Preview";
        const flash = "mistralai/NemoChonk-Flash-422B-A24B-Preview";
        const alias = "local/NemoChonk-Nano-95B-A7B-Preview";
        const { buildCatalogModel } = await import("../provider-catalog.test-support.js");
        discoverLocalModelsMock.mockResolvedValueOnce(
          [nano, flash, alias].map((modelId) =>
            buildCatalogModel(modelId, { contextWindow: 32768 }),
          ),
        );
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
        const catalog = await runSelfHostedCatalog(getProvider(id));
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
          throw new Error("Expected a vLLM listing");
        }
        const { buildOpenAICompletionsParams } = await import("../provider-transport-runtime.js");
        const { makeAgentAssistantMessage, makeAgentUserMessage } =
          await import("../../agents/test-helpers/agent-message-fixtures.js");
        const { createColdCheckpointRequest } =
          await import("../../agents/sessions/compaction/checkpoint.js");
        const { createAssistantMessageEventStream } = await import("@openclaw/llm-core");
        for (const row of catalog.provider.models.slice(0, 2)) {
          const model = {
            ...row,
            input: row.input.filter((kind) => kind === "text" || kind === "image"),
            api: "openai-completions" as const,
            provider: id,
            baseUrl: defaultUrl,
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
                stream.end(
                  makeAgentAssistantMessage({ content: [{ type: "text", text: "Summary" }] }),
                );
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

      it("uses the provider default transport when wildcard config omits baseUrl", async () => {
        await expectSelfHostedCatalog(getProvider("vllm"), models, defaultUrl, {
          agents: { defaults: { models: { "vllm/*": {} } } },
          models: {
            providers: {
              vllm: { apiKey: "VLLM_API_KEY", api: "openai-completions", models: [] },
            },
          },
        } as unknown as OpenClawConfig);
      });
    }

    it("keeps explicit self-hosted provider config manual without wildcard visibility", async () => {
      await expect(
        runSelfHostedCatalog(
          getProvider(id),
          selfHostedConfig(id, `${id}/manual-model`, routerUrl),
        ),
      ).resolves.toBeNull();
      expect(discoverLocalModelsMock).not.toHaveBeenCalled();
    });

    it.each([
      ["unreachable", { kind: "unreachable", error: new Error("connection refused") }],
      ["HTTP 503", { kind: "http-error", path: "/v1/models", status: 503 }],
      ["malformed", { kind: "invalid-response", path: "/v1/models", error: new Error("bad") }],
    ] as const)("reports a %s listing as unavailable, not as an empty list", async (_, result) => {
      discoverLocalModelsMock.mockImplementationOnce(
        async (call: { onDiscoveryResult?: (listing: unknown) => void }) => {
          call.onDiscoveryResult?.(result);
          return [];
        },
      );

      await expect(runSelfHostedCatalog(getProvider(id))).resolves.toEqual({
        provider: {
          baseUrl: defaultUrl,
          api: "openai-completions",
          apiKey: `${id.toUpperCase()}_API_KEY`,
          models: [],
        },
        outcomes: [{ provider: id, status: "unavailable" }],
      });
    });
  });
}

export function describeVllmProviderDiscoveryContract(params: {
  load: ProviderDiscoveryContractPluginLoader;
}) {
  describeSelfHostedDiscoveryContract(params, "vllm", "http://127.0.0.1:8000/v1");
}

export function describeSglangProviderDiscoveryContract(params: {
  load: ProviderDiscoveryContractPluginLoader;
}) {
  describeSelfHostedDiscoveryContract(params, "sglang", "http://127.0.0.1:30000/v1");
}

export function describeMinimaxProviderDiscoveryContract(
  load: ProviderDiscoveryContractPluginLoader,
) {
  describe("minimax provider discovery contract", () => {
    const getProvider = installDiscoveryHooks({ providerIds: ["minimax", "minimax-portal"], load });
    installCatalogFetch(["MiniMax-M3", "MiniMax-M2.7", "MiniMax-M2.7-highspeed", "MiniMax-M2"]);

    it("keeps API catalog provider-owned", async () => {
      await expectCatalog(
        {
          provider: getProvider("minimax"),
          env: { MINIMAX_API_KEY: "minimax-key" },
          ...apiKeyResolvers("minimax-key"),
        },
        {
          baseUrl: "https://api.minimax.io/anthropic",
          api: "anthropic-messages",
          authHeader: true,
          apiKey: "minimax-key",
        },
        ["MiniMax-M3"],
      );
    });

    it("drops retired M2 rows that MiniMax still lists", async () => {
      const result = await runCatalog({
        provider: getProvider("minimax"),
        env: { MINIMAX_API_KEY: "minimax-key" },
        ...apiKeyResolvers("minimax-key"),
      });
      const provider = result && "provider" in result ? result.provider : undefined;
      expect(provider?.models.map((model) => model.id)).toEqual(["MiniMax-M3"]);
    });

    it("keeps portal oauth marker fallback provider-owned", async () => {
      await expectCatalog(
        {
          provider: getProvider("minimax-portal"),
          resolveProviderAuth: () => ({
            apiKey: "minimax-oauth",
            discoveryApiKey: "access-token",
            mode: "oauth",
            source: "profile",
            profileId: "minimax-portal:default",
          }),
        },
        {
          baseUrl: "https://api.minimax.io/anthropic",
          api: "anthropic-messages",
          authHeader: true,
          apiKey: "minimax-oauth",
        },
        ["MiniMax-M3"],
      );
    });

    it("keeps portal explicit base URL override provider-owned", async () => {
      await expectCatalog(
        {
          provider: getProvider("minimax-portal"),
          config: providerConfig("minimax-portal", {
            baseUrl: "https://portal-proxy.example.com/anthropic",
            apiKey: "explicit-key",
            models: [],
          }),
          resolveProviderAuth: noAuth,
        },
        {
          baseUrl: "https://portal-proxy.example.com/anthropic",
          apiKey: "explicit-key",
        },
      );
    });
  });
}

export function describeModelStudioProviderDiscoveryContract(
  load: ProviderDiscoveryContractPluginLoader,
) {
  describe("modelstudio provider discovery contract", () => {
    const getProvider = installDiscoveryHooks({ providerIds: ["qwen"], load });
    installCatalogFetch(["qwen3.5-plus", "qwen3-max-2026-01-23", "MiniMax-M2.5"]);

    it("keeps catalog provider-owned", async () => {
      await expectCatalog(
        {
          provider: getProvider("qwen"),
          config: providerConfig("modelstudio", {
            baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
            models: [],
          }),
          env: { MODELSTUDIO_API_KEY: "modelstudio-key" },
          ...apiKeyResolvers("modelstudio-key"),
        },
        {
          baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
          api: "openai-completions",
          apiKey: "modelstudio-key",
        },
        ["qwen3.5-plus", "qwen3-max-2026-01-23", "MiniMax-M2.5"],
      );
    });
  });
}

export function describeCloudflareAiGatewayProviderDiscoveryContract(
  load: ProviderDiscoveryContractPluginLoader,
) {
  describe("cloudflare-ai-gateway provider discovery contract", () => {
    const getProvider = installDiscoveryHooks({
      providerIds: ["cloudflare-ai-gateway"],
      load,
    });

    it("keeps catalog disabled without stored metadata", async () => {
      await expect(
        runCatalog({
          provider: getProvider("cloudflare-ai-gateway"),
          resolveProviderAuth: noAuth,
        }),
      ).resolves.toBeNull();
    });

    it("keeps env-managed catalog provider-owned", async () => {
      setProfile("cloudflare-ai-gateway:default", {
        type: "api_key",
        provider: "cloudflare-ai-gateway",
        keyRef: {
          source: "env",
          provider: "default",
          id: "CLOUDFLARE_AI_GATEWAY_API_KEY",
        },
        metadata: { accountId: "acc-123", gatewayId: "gw-456" },
      });

      await expect(
        runCatalog({
          provider: getProvider("cloudflare-ai-gateway"),
          env: { CLOUDFLARE_AI_GATEWAY_API_KEY: "secret-value" },
          resolveProviderAuth: noAuth,
        }),
      ).resolves.toMatchObject({
        provider: {
          baseUrl: "https://gateway.ai.cloudflare.com/v1/acc-123/gw-456/anthropic",
          api: "anthropic-messages",
          apiKey: "CLOUDFLARE_AI_GATEWAY_API_KEY",
          models: [{ id: "claude-sonnet-4-6" }],
        },
      });
    });
  });
}
