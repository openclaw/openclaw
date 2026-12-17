import { describe, expect, onTestFinished, test, vi } from "vitest";
import { configFor, modelDefinition } from "../agents/model-auth.fixtures.test-support.js";
import { resetConfigRuntimeState, setRuntimeConfigSnapshot } from "../config/config.js";
import type { OpenClawConfig } from "../config/config.js";
import { applyModelDefaults } from "../config/defaults.js";
import { validateConfigObjectRaw } from "../config/validation-core.js";
import type { GatewayModelCatalogSnapshot } from "./server-model-catalog.types.js";
import { resolveGatewayModelSupportsImages } from "./session-utils-model.js";

function catalogModel(
  provider: string,
  id: string,
  fields: Partial<GatewayModelCatalogSnapshot["entries"][number]> = {},
) {
  return { provider, id, name: id, ...fields };
}

describe("resolveGatewayModelSupportsImages", () => {
  type Model = GatewayModelCatalogSnapshot["entries"][number];
  type Facts = Partial<GatewayModelCatalogSnapshot>;
  type Provider = NonNullable<NonNullable<OpenClawConfig["models"]>["providers"]>[string];
  const configuredProvider = (
    baseUrl: string,
    models: Provider["models"] = [],
  ): OpenClawConfig => ({
    models: { providers: { openai: { baseUrl, models } } },
  });
  const vision: Model = catalogModel("openai", "gpt-5.4", {
    name: "GPT-5.4",
    input: ["text", "image"],
  });
  const baseUrl = "https://api.openai.com/v1";
  const routeVision = (api: "openai-completions" | "openai-responses", url = baseUrl) => ({
    ...vision,
    api,
    baseUrl: url,
  });
  const textOnly = (model: Model): Model => ({ ...model, input: ["text"] });
  const runtimeModel = catalogModel("openrouter", "vendor/runtime-vision-model", {
    name: "Runtime Vision Model",
    input: ["text", "image"],
  });
  const snapshot = (facts: Facts): GatewayModelCatalogSnapshot => ({
    agentId: "qa",
    agentDir: "/tmp/gateway-model-capability-agent",
    workspaceDir: "/tmp/gateway-model-capability-workspace",
    catalogComplete: false,
    config: {},
    entries: [],
    routeVariants: [],
    ...facts,
  });

  test.each<{
    name: string;
    facts: Facts | Error;
    full?: Facts;
    model?: string;
    provider?: string | null;
    expected?: boolean;
    modes?: boolean[];
  }>([
    {
      name: "discovers live capabilities after provisional text-only metadata",
      facts: { entries: [textOnly(runtimeModel)] },
      full: { entries: [runtimeModel] },
      model: runtimeModel.id,
      provider: runtimeModel.provider,
      expected: true,
    },
    {
      name: "does not rediscover a complete catalog missing the requested row",
      facts: { catalogComplete: true },
      model: "vendor/runtime-text-model",
      provider: "openrouter",
      modes: [true],
    },
    {
      name: "repairs stale text-only metadata with same-agent static vision",
      facts: { entries: [textOnly(vision)], staticEntries: [vision] },
      expected: true,
      modes: [true],
    },
    {
      name: "honors explicitly configured text-only input",
      facts: {
        config: configuredProvider(baseUrl, [
          {
            id: vision.id,
            name: "Text only",
            reasoning: false,
            input: ["text"],
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 128_000,
            maxTokens: 4_096,
          },
        ]),
        entries: [textOnly({ ...vision, baseUrl })],
        staticEntries: [{ ...vision, baseUrl }],
      },
      modes: [true],
    },
    ...[
      catalogModel("microsoft-foundry", "deployment-gpt5", { name: "gpt-5.4" }),
      catalogModel("claude-cli", "claude-sonnet-4-6"),
    ].map((entry) => ({
      name: `honors text-only input over ${entry.provider} vision fallback`,
      provider: entry.provider === "claude-cli" ? null : entry.provider,
      model: entry.id,
      facts: {
        config: configFor(entry.provider, baseUrl, { models: [modelDefinition(entry.id)] }),
        entries: [textOnly(entry)],
      },
      modes: [true],
    })),
    {
      name: "does not infer Claude CLI vision for an explicitly text-only model missing from the catalog",
      provider: "claude-cli",
      model: "sonnet",
      facts: { config: configFor("claude-cli", baseUrl, { models: [modelDefinition("sonnet")] }) },
      modes: [true],
    },
    {
      name: "honors text-only input when queried through a provider-owned catalog alias",
      model: "gpt-5.4-codex",
      facts: {
        config: configFor("openai", baseUrl, { models: [modelDefinition(vision.id)] }),
        entries: [vision],
      },
      modes: [true],
    },
    {
      name: "honors text-only input configured under a provider-owned catalog alias",
      model: vision.id,
      facts: {
        config: configFor("openai", baseUrl, { models: [modelDefinition("gpt-5.4-codex")] }),
        entries: [textOnly({ ...vision, baseUrl })],
        staticEntries: [{ ...vision, baseUrl }],
      },
      modes: [true],
    },
    {
      name: "prefers exact configured model identity over case-insensitive text-only match",
      model: "mixedcase",
      facts: {
        config: configFor("openai", baseUrl, {
          models: [
            modelDefinition("MixedCase", { input: ["text"] }),
            modelDefinition("mixedcase", { input: ["text", "image"] }),
          ],
        }),
        entries: [catalogModel("openai", "mixedcase", { input: ["text", "image"] })],
      },
      expected: true,
      modes: [true],
    },
    {
      name: "does not borrow static vision across the agent owner",
      facts: { agentId: "other", staticEntries: [vision] },
    },
    {
      name: "does not borrow static vision across the configured base URL",
      facts: {
        config: configuredProvider("https://custom.example.test/v1"),
        staticEntries: [{ ...vision, baseUrl }],
      },
    },
    {
      name: "does not borrow static vision across the visible API",
      facts: {
        entries: [textOnly(routeVision("openai-completions"))],
        staticEntries: [routeVision("openai-responses")],
      },
    },
    {
      name: "does not borrow static vision across the visible base URL",
      facts: {
        entries: [textOnly(routeVision("openai-responses", "https://custom.example.test/v1"))],
        staticEntries: [routeVision("openai-responses")],
      },
    },
    {
      name: "fails closed on providerless static image capabilities",
      facts: {
        staticEntries: [
          { ...vision, id: "shared-vision", provider: "first" },
          { ...vision, id: "shared-vision", provider: "second" },
        ],
      },
      model: "shared-vision",
      provider: null,
    },
    {
      name: "fails closed without a stale catalog when the prepared snapshot fails",
      facts: new Error("prepared catalog unavailable"),
      modes: [true],
    },
  ])(
    "$name",
    async ({
      facts,
      full,
      model = vision.id,
      provider = vision.provider,
      expected = false,
      modes = [true, false],
    }) => {
      const loadGatewayModelCatalog = vi.fn(async () => (facts instanceof Error ? [vision] : []));
      const loadGatewayModelCatalogSnapshot = vi.fn(async (params?: { readOnly?: boolean }) => {
        if (facts instanceof Error) {
          throw facts;
        }
        if (modes.length === 1 && params?.readOnly !== true) {
          throw new Error("full catalog discovery must not restart");
        }
        return snapshot(params?.readOnly ? facts : (full ?? facts));
      });
      await expect(
        resolveGatewayModelSupportsImages({
          agentId: "qa",
          model,
          provider: provider ?? undefined,
          loadGatewayModelCatalog,
          loadGatewayModelCatalogSnapshot,
        }),
      ).resolves.toBe(expected);
      expect(loadGatewayModelCatalogSnapshot.mock.calls.map(([params]) => params)).toEqual(
        modes.map((readOnly) => ({ agentId: "qa", readOnly })),
      );
      expect(loadGatewayModelCatalog).not.toHaveBeenCalled();
    },
  );

  test.each([
    [
      "deployment-gpt5",
      "microsoft-foundry",
      catalogModel("microsoft-foundry", "deployment-gpt5", { name: "gpt-5.4", input: ["text"] }),
    ],
    [
      "claude-sonnet-4-6",
      "claude-cli",
      catalogModel("claude-cli", "claude-sonnet-4-6", {
        name: "Claude Sonnet 4.6",
        input: ["text"],
      }),
    ],
    [
      "Qwen/Qwen3.5-35B-A3B",
      undefined,
      catalogModel("modelscope", "qwen/qwen3.5-35b-a3b", {
        name: "Qwen3.5 35B",
        input: ["text", "image"],
      }),
    ],
  ] as const)("resolves legacy or providerless vision for %s", async (model, provider, entry) => {
    await expect(
      resolveGatewayModelSupportsImages({
        model,
        provider,
        loadGatewayModelCatalog: async () => [entry],
      }),
    ).resolves.toBe(true);
  });

  test("preserves legacy vision fallback when runtime text input came from defaults", async () => {
    const parsed = validateConfigObjectRaw({
      models: {
        providers: {
          "microsoft-foundry": {
            baseUrl,
            models: [{ id: "deployment-gpt5", name: "gpt-5.4" }],
          },
        },
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      throw new Error("expected raw config");
    }
    const runtimeConfig = applyModelDefaults(parsed.config);
    setRuntimeConfigSnapshot(runtimeConfig, parsed.config);
    onTestFinished(() => resetConfigRuntimeState());
    const foundry = catalogModel("microsoft-foundry", "deployment-gpt5", { name: "gpt-5.4" });
    await expect(
      resolveGatewayModelSupportsImages({
        agentId: "qa",
        provider: "microsoft-foundry",
        model: "deployment-gpt5",
        loadGatewayModelCatalog: async () => [],
        loadGatewayModelCatalogSnapshot: async () =>
          snapshot({ config: runtimeConfig, entries: [textOnly(foundry)] }),
      }),
    ).resolves.toBe(true);
  });

  test("honors authored text-only alias after runtime canonical-ID normalization", async () => {
    const parsed = validateConfigObjectRaw({
      models: {
        providers: {
          anthropic: {
            baseUrl: "https://api.anthropic.com",
            models: [{ id: "sonnet-4.6", name: "Sonnet 4.6", input: ["text"] }],
          },
        },
      },
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) {
      throw new Error("expected raw config");
    }
    const runtimeConfig = applyModelDefaults(parsed.config);
    setRuntimeConfigSnapshot(runtimeConfig, parsed.config);
    onTestFinished(() => resetConfigRuntimeState());
    const canonical = catalogModel("anthropic", "claude-sonnet-4-6", {
      name: "Claude Sonnet 4.6",
      baseUrl: "https://api.anthropic.com",
      input: ["text", "image"],
    });
    await expect(
      resolveGatewayModelSupportsImages({
        agentId: "qa",
        provider: "anthropic",
        model: "claude-sonnet-4-6",
        loadGatewayModelCatalog: async () => [],
        loadGatewayModelCatalogSnapshot: async () =>
          snapshot({
            config: runtimeConfig,
            entries: [textOnly(canonical)],
            staticEntries: [canonical],
          }),
      }),
    ).resolves.toBe(false);
  });
});
