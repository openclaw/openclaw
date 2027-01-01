import {
  capturePluginRegistration,
  requireRegisteredProvider,
} from "openclaw/plugin-sdk/plugin-test-runtime";
import { assert, describe, expect, it } from "vitest";
import { resolveDefaultAgentDir } from "../src/agents/agent-scope.js";
import { isBillingErrorMessage } from "../src/agents/failover/classify.js";
import { collectProviderApiKeys } from "../src/agents/live-auth-keys.js";
import { isLiveProfileKeyModeEnabled, isLiveTestEnabled } from "../src/agents/live-test-helpers.js";
import { resolveApiKeyForProviderCore } from "../src/agents/model-auth.js";
import { loadConfig, type OpenClawConfig } from "../src/config/config.js";
import { DEFAULT_LIVE_IMAGE_MODELS } from "../src/image-generation/live-test-helpers.js";
import {
  generateImage,
  resolveImageGenerationModelCapabilities,
} from "../src/image-generation/runtime.js";
import { isTruthyEnvValue } from "../src/infra/env.js";
import { getShellEnvAppliedKeys } from "../src/infra/shell-env.js";
import {
  parseLiveCsvFilter,
  parseProviderModelMap,
  resolveConfiguredLiveProviderModels,
  resolveLiveAuthStore,
} from "../src/media-generation/live-test-helpers.js";
import { encodePngRgba, fillPixel } from "../src/media/png-encode.js";
import { maybeLoadShellEnvForGenerationProviders } from "../src/test-utils/generation-live-test-helpers.js";
import { loadBundledProviderPlugin } from "./helpers/media-generation/bundled-provider-builders.js";

const LIVE = isLiveTestEnabled();
const REQUIRE_PROFILE_KEYS =
  isLiveProfileKeyModeEnabled() || isTruthyEnvValue(process.env.OPENCLAW_LIVE_REQUIRE_PROFILE_KEYS);
const describeLive = LIVE ? describe : describe.skip;
const providerFilter = parseLiveCsvFilter(process.env.OPENCLAW_LIVE_IMAGE_GENERATION_PROVIDERS, {
  lowercase: false,
});
const caseFilter = parseLiveCsvFilter(process.env.OPENCLAW_LIVE_IMAGE_GENERATION_CASES);
const envModelMap = parseProviderModelMap(process.env.OPENCLAW_LIVE_IMAGE_GENERATION_MODELS);
const DEFAULT_LIVE_IMAGE_GENERATION_TIMEOUT_MS = 120_000;
const LIVE_IMAGE_GENERATION_TIMEOUT_MS = resolvePositiveIntegerEnv(
  process.env.OPENCLAW_LIVE_IMAGE_GENERATION_TIMEOUT_MS,
  DEFAULT_LIVE_IMAGE_GENERATION_TIMEOUT_MS,
);

type LiveProviderCase = {
  pluginId: string;
  pluginName: string;
  providerId: string;
  defaultEditEnabled?: boolean;
  useRegisteredDefault?: boolean;
};

type LiveImageCase = {
  id: string;
  prompt: string;
  size?: string;
  resolution?: "1K" | "2K" | "4K";
  inputImages?: Array<{ buffer: Buffer; mimeType: string; fileName?: string }>;
};

function resolvePositiveIntegerEnv(raw: string | undefined, fallback: number): number {
  if (!raw) {
    return fallback;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

const PROVIDER_CASES: LiveProviderCase[] = [
  {
    pluginId: "deepinfra",
    pluginName: "DeepInfra Provider",
    providerId: "deepinfra",
  },
  {
    pluginId: "fal",
    pluginName: "fal Provider",
    providerId: "fal",
  },
  {
    pluginId: "google",
    pluginName: "Google Provider",
    providerId: "google",
  },
  {
    pluginId: "minimax",
    pluginName: "MiniMax Provider",
    providerId: "minimax",
  },
  {
    pluginId: "microsoft-foundry",
    pluginName: "Microsoft Foundry Provider",
    providerId: "microsoft-foundry",
    defaultEditEnabled: false,
  },
  {
    pluginId: "openai",
    pluginName: "OpenAI Provider",
    providerId: "openai",
  },
  {
    pluginId: "openrouter",
    pluginName: "OpenRouter Provider",
    providerId: "openrouter",
    useRegisteredDefault: true,
  },
  {
    pluginId: "vydra",
    pluginName: "Vydra Provider",
    providerId: "vydra",
  },
  {
    pluginId: "xai",
    pluginName: "xAI Provider",
    providerId: "xai",
  },
];

function createEditReferencePng(): Buffer {
  const width = 192;
  const height = 192;
  const buf = Buffer.alloc(width * height * 4, 255);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      fillPixel(buf, x, y, width, 245, 248, 255, 255);
    }
  }

  for (let y = 24; y < 168; y += 1) {
    for (let x = 24; x < 168; x += 1) {
      fillPixel(buf, x, y, width, 255, 189, 89, 255);
    }
  }

  for (let y = 48; y < 144; y += 1) {
    for (let x = 48; x < 144; x += 1) {
      fillPixel(buf, x, y, width, 41, 47, 54, 255);
    }
  }

  return encodePngRgba(buf, width, height);
}

function withPluginsEnabled(cfg: OpenClawConfig): OpenClawConfig {
  return {
    ...cfg,
    plugins: {
      ...cfg.plugins,
      enabled: true,
    },
  };
}

function resolveProviderModelForLiveTest(providerId: string, modelRef: string): string {
  const slash = modelRef.indexOf("/");
  if (slash <= 0 || slash === modelRef.length - 1) {
    return modelRef;
  }
  return modelRef.slice(0, slash) === providerId ? modelRef.slice(slash + 1) : modelRef;
}

async function resolveLiveImageProvider(
  entry: LiveProviderCase,
  cfg: OpenClawConfig,
  modelRef?: string,
) {
  const { imageGenerationProviders } = capturePluginRegistration({
    ...(await loadBundledProviderPlugin(entry.pluginId)),
    id: entry.pluginId,
    name: entry.pluginName,
    source: "test",
    config: cfg,
  });
  const provider = requireRegisteredProvider(
    imageGenerationProviders,
    entry.providerId,
    "image provider",
  );
  const providerModel = modelRef
    ? resolveProviderModelForLiveTest(entry.providerId, modelRef)
    : provider.defaultModel;
  if (!providerModel) {
    throw new Error(`${entry.providerId}: no registered image model`);
  }
  return { provider, providerModel };
}

function formatProviderFilter(filter: Set<string> | null): string {
  return filter ? [...filter].toSorted((a, b) => a.localeCompare(b)).join(", ") : "";
}

function expectImageLiveSweepPassed(params: {
  attempted: string[];
  failures: string[];
  providerFilter: Set<string> | null;
  skipped: string[];
}): void {
  if (params.attempted.length === 0) {
    expect(params.failures).toStrictEqual([]);
    if (params.providerFilter && params.providerFilter.size > 0) {
      throw new Error(
        `[live:image-generation] requested provider filter produced no live attempts: ${formatProviderFilter(params.providerFilter)}; skipped=${params.skipped.join(", ") || "none"}`,
      );
    }
    console.warn("[live:image-generation] no provider had usable auth; skipping assertions");
    return;
  }
  expect(params.failures).toStrictEqual([]);
}

function buildLiveCases(params: {
  providerId: string;
  editEnabled: boolean;
  editResolution?: LiveImageCase["resolution"];
}): LiveImageCase[] {
  const generatePrompt =
    "Create a minimal flat illustration of an orange cat face sticker on a white background.";
  const editPrompt =
    "Change ONLY the background to a pale blue gradient. Keep the subject, framing, and style identical.";
  const cases: LiveImageCase[] = [
    {
      id: `${params.providerId}:generate`,
      prompt: generatePrompt,
      size: "1024x1024",
    },
  ];
  if (params.editEnabled) {
    cases.push({
      id: `${params.providerId}:edit`,
      prompt: editPrompt,
      resolution: params.editResolution,
      inputImages: [
        {
          buffer: createEditReferencePng(),
          mimeType: "image/png",
          fileName: "reference.png",
        },
      ],
    });
  }
  return cases;
}

describeLive("image generation live (provider sweep)", () => {
  it(
    "generates images for every configured image-generation variant with available auth",
    async () => {
      const cfg = withPluginsEnabled(loadConfig());
      const configuredModels = resolveConfiguredLiveProviderModels(
        cfg.agents?.defaults?.mediaModels?.image,
      );
      const agentDir = resolveDefaultAgentDir(cfg);
      const attempted: string[] = [];
      const skipped: string[] = [];
      const failures: string[] = [];

      const providers = PROVIDER_CASES.filter(
        (entry) => !providerFilter || providerFilter.has(entry.providerId),
      ).toSorted((left, right) => left.providerId.localeCompare(right.providerId));
      maybeLoadShellEnvForGenerationProviders(providers.map((entry) => entry.providerId));

      for (const providerCase of providers) {
        const modelRef =
          envModelMap.get(providerCase.providerId) ??
          configuredModels.get(providerCase.providerId) ??
          DEFAULT_LIVE_IMAGE_MODELS[providerCase.providerId];
        if (!modelRef && !providerCase.useRegisteredDefault) {
          skipped.push(`${providerCase.providerId}: no model configured`);
          continue;
        }

        const hasLiveKeys = collectProviderApiKeys(providerCase.providerId).length > 0;
        const authStore = resolveLiveAuthStore({
          requireProfileKeys: REQUIRE_PROFILE_KEYS,
          hasLiveKeys,
        });
        let authLabel;
        try {
          const auth = await resolveApiKeyForProviderCore({
            provider: providerCase.providerId,
            cfg,
            agentDir,
            store: authStore,
          });
          authLabel = auth.source;
        } catch {
          skipped.push(`${providerCase.providerId}: no usable auth`);
          continue;
        }

        const { provider, providerModel } = await resolveLiveImageProvider(
          providerCase,
          cfg,
          modelRef,
        );
        const { edit } = resolveImageGenerationModelCapabilities(provider, providerModel);
        const liveCases = buildLiveCases({
          providerId: providerCase.providerId,
          editEnabled: providerCase.defaultEditEnabled ?? edit.enabled,
          editResolution:
            edit.supportsGeometryByModel?.[providerModel] === false ||
            (providerCase.providerId === "fal" && providerModel.startsWith("krea/v2/"))
              ? undefined
              : "1K",
        }).filter((entry) => (caseFilter ? caseFilter.has(entry.id.toLowerCase()) : true));

        for (const testCase of liveCases) {
          const startedAt = Date.now();
          console.error(
            `[live:image-generation] starting ${testCase.id} model=${providerModel} auth=${authLabel}`,
          );
          try {
            const result = await provider.generateImage({
              provider: providerCase.providerId,
              model: providerModel,
              prompt: testCase.prompt,
              cfg,
              agentDir,
              authStore,
              size: testCase.size,
              resolution: testCase.resolution,
              inputImages: testCase.inputImages,
              timeoutMs: LIVE_IMAGE_GENERATION_TIMEOUT_MS,
            });

            expect(result.images.length).toBeGreaterThan(0);
            expect(result.images[0]?.mimeType.startsWith("image/")).toBe(true);
            expect(result.images[0]?.buffer.byteLength).toBeGreaterThan(512);
            attempted.push(`${testCase.id}:${result.model} (${authLabel})`);
            console.error(
              `[live:image-generation] done ${testCase.id} ms=${Date.now() - startedAt} images=${result.images.length}`,
            );
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            if (isBillingErrorMessage(message)) {
              skipped.push(`${testCase.id} (${authLabel}): billing drift`);
              console.warn(
                `[live:image-generation] skip ${testCase.id} ms=${Date.now() - startedAt} reason=billing drift error=${message}`,
              );
              continue;
            }
            failures.push(`${testCase.id} (${authLabel}): ${message}`);
            console.error(
              `[live:image-generation] failed ${testCase.id} ms=${Date.now() - startedAt} error=${message}`,
            );
          }
        }
      }

      console.log(
        `[live:image-generation] attempted=${attempted.join(", ") || "none"} skipped=${skipped.join(", ") || "none"} failures=${failures.join(" | ") || "none"} shellEnv=${getShellEnvAppliedKeys().join(", ") || "none"}`,
      );

      expectImageLiveSweepPassed({ attempted, failures, providerFilter, skipped });
    },
    15 * 60_000,
  );
});

describe("image generation live provider filter coverage", () => {
  it("uses the registered OpenRouter image default unless a model is pinned", async () => {
    const entry = PROVIDER_CASES.find((row) => row.providerId === "openrouter");
    assert(entry?.useRegisteredDefault);
    expect(DEFAULT_LIVE_IMAGE_MODELS[entry.providerId]).toBeUndefined();
    const cfg = {
      models: {
        providers: { openrouter: { baseUrl: "https://custom.openrouter.test/api/v1", models: [] } },
      },
    };
    const stable = "google/gemini-3.1-flash-image";
    expect((await resolveLiveImageProvider(entry, {})).providerModel).toBe(stable);
    expect((await resolveLiveImageProvider(entry, cfg)).providerModel).toBe(stable);
    expect(
      (await resolveLiveImageProvider(entry, cfg, `openrouter/${stable}-preview`)).providerModel,
    ).toBe(`${stable}-preview`);
  });

  async function openRouterOnly(cfg: OpenClawConfig) {
    const entry = PROVIDER_CASES.find((row) => row.providerId === "openrouter");
    assert(entry);
    const { provider } = await resolveLiveImageProvider(entry, cfg);
    const sent: string[] = [];
    const local = {
      ...provider,
      generateImage: async ({ model }: { model: string }) => {
        sent.push(model);
        return { model, images: [{ buffer: Buffer.from("png"), mimeType: "image/png" }] };
      },
    };
    return {
      sent,
      run: (modelOverride?: string) =>
        generateImage(
          { cfg, prompt: "sticker", modelOverride },
          {
            getProvider: (id) => (id === "openrouter" ? local : undefined),
            listProviders: () => [local],
            log: { warn() {} },
          },
        ),
    };
  }

  it.each(["saved", "override"])(
    "routes the .25 %s stable Flash shorthand to a custom OpenRouter endpoint",
    async (source) => {
      const stable = "google/gemini-3.1-flash-image";
      const { run } = await openRouterOnly({
        models: {
          providers: {
            openrouter: { baseUrl: "https://custom.openrouter.test/api/v1", models: [] },
          },
        },
        agents: {
          defaults: {
            mediaModels: { image: { primary: source === "saved" ? stable : undefined } },
          },
        },
      });
      expect(await run(source === "override" ? stable : undefined)).toMatchObject({
        provider: "openrouter",
        model: stable,
      });
    },
  );

  const pro = "google/gemini-3-pro-image";
  it("does not dispatch an explicit Google Pro selection to OpenRouter when Google is disabled", async () => {
    const { run, sent } = await openRouterOnly({});
    await expect(run(pro)).rejects.toThrow(/No image-generation provider registered for google/);
    expect(sent).toEqual([]);
  });

  it("honors the saved fallback when the configured Google Pro provider is missing", async () => {
    const flash = "google/gemini-3.1-flash-image";
    const { run, sent } = await openRouterOnly({
      agents: {
        defaults: { mediaModels: { image: { primary: pro, fallbacks: [`openrouter/${flash}`] } } },
      },
    });
    expect(await run()).toMatchObject({ provider: "openrouter", model: flash });
    expect(sent).toEqual([flash]);
  });

  it("sends fully qualified OpenRouter Pro selections unchanged", async () => {
    const { run, sent } = await openRouterOnly({});
    expect(await run(`openrouter/${pro}`)).toMatchObject({ provider: "openrouter", model: pro });
    expect(sent).toEqual([pro]);
  });

  it("fails filtered sweeps when no requested provider is attempted", () => {
    expect(() =>
      expectImageLiveSweepPassed({
        attempted: [],
        failures: [],
        providerFilter: new Set(["openai"]),
        skipped: ["openai: no usable auth"],
      }),
    ).toThrow(/requested provider filter produced no live attempts: openai/u);
  });
});
