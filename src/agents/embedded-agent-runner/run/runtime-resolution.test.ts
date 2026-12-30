import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { resolveAgentReasoningOption } from "../../../../packages/agent-core/src/reasoning.js";
import {
  anthropicModel,
  captureAnthropicRequest,
  registerParityHostLifecycle,
  textBlock,
  userMessage,
} from "../../../../packages/ai/src/provider-transport-parity.test-support.js";
import { buildGoogleInteractionsParams } from "../../../../packages/ai/src/providers/google-interactions-request.js";
import { buildGoogleInteractionsSimpleThinking } from "../../../../packages/ai/src/providers/google-shared.js";
import {
  normalizeThinkLevel,
  prepareThinkingPolicy,
  resolveSupportedThinkingLevel,
} from "../../../auto-reply/thinking.js";
import { createConfigIO } from "../../../config/io.factory.js";
import {
  loadSessionEntry,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import { clearSessionStoreCacheForTest } from "../../../config/sessions/store-writer-state.js";
import type { OpenClawConfig } from "../../../config/types.openclaw.js";
import { sanitizeGoogleThinkingPayload } from "../../../llm/providers/stream-wrappers/google-thinking-payload.js";
import { loadPluginManifest } from "../../../plugins/manifest.js";
import { prepareProviderManifestModelDefaults } from "../../../plugins/provider-manifest-defaults.js";
import * as providerThinking from "../../../plugins/provider-thinking.js";
import { closeOpenClawAgentDatabasesAsync } from "../../../state/openclaw-agent-db-lifecycle.js";
import { prepareCandidateModelProfile } from "../../model-profile-selection.js";
import {
  prepareThinkingAttemptFixture,
  prepareProfileOwnedThinkingRow,
  prepareThinkingProfileFixture,
} from "../../model-profile-thinking.test-support.js";
import {
  resolveConfiguredThinkingDefault,
  resolveThinkingDefault,
  resolveThinkingSelection,
} from "../../model-thinking-default.js";
import { prepareEmbeddedThinking } from "../utils.js";
import {
  resolveAttemptThinkLevel,
  resolveRequestStreamTransportOverrides,
} from "./runtime-resolution.js";

describe("resolveRequestStreamTransportOverrides", () => {
  it("keeps an empty request stream parameter record on the implicit runtime route", () => {
    expect(resolveRequestStreamTransportOverrides({})).toBeUndefined();
  });
});

describe("resolveAttemptThinkLevel", () => {
  describe("Cloudflare AI Gateway Sonnet 4.6", () => {
    registerParityHostLifecycle();

    it.each([
      ["no preference", undefined, undefined, ["adaptive", "high"], ["medium", "medium"]],
      ["configured low", "low", undefined, ["low", "low"], ["low", "low"]],
      ["explicit off over low", "low", "off", ["off", undefined], ["off", undefined]],
    ] as const)(
      "preserves catalog and standalone Messages requests with %s",
      async (
        _name,
        thinkingDefault,
        requested,
        [catalogLevel, catalogEffort],
        [standaloneLevel, standaloneEffort],
      ) => {
        const model = {
          ...anthropicModel,
          provider: "cloudflare-ai-gateway",
          baseUrl: "https://gateway.ai.cloudflare.com/v1/account/gateway/anthropic",
          maxTokens: 64_000,
        };
        const { provider, id: modelId } = model;
        const config = thinkingDefault ? { agents: { defaults: { thinkingDefault } } } : {};
        const preparedModelProfile = prepareCandidateModelProfile({
          provider,
          modelId,
          wireModelId: modelId,
          runtime: "openclaw",
          config,
        });
        const { resolved } = preparedModelProfile.modelProfile;
        expect(resolved.profileId).toBe("openclaw/base");
        expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toBeUndefined();
        expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toBeUndefined();

        const route = { provider, agentRuntime: "openclaw", preparedModelProfile };
        const selected = resolveThinkingSelection({
          ...route,
          model: modelId,
          catalog: [model],
          cfg: config,
          level: requested,
        });
        expect(selected).toStrictEqual({
          requestedLevel: catalogLevel,
          level: catalogLevel,
          supported: true,
        });
        const initial = resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({ ...route, modelId, model, config, requested }),
        );
        expect(initial).toBe(standaloneLevel);
        const admitted = resolveSupportedThinkingLevel({
          ...route,
          model: modelId,
          catalogResolver: () => model,
          level: initial,
        });
        expect(admitted).toBe(standaloneLevel);

        for (const [level, effort] of [
          [selected.level, catalogEffort],
          [admitted, standaloneEffort],
        ] as const) {
          const { agentCoreThinkingLevel } = prepareEmbeddedThinking(level, model);
          const { payload } = await captureAnthropicRequest("transport", {
            model,
            context: { messages: [userMessage("Hi")] },
            reasoning: resolveAgentReasoningOption(model, agentCoreThinkingLevel),
          });
          expect(payload).toStrictEqual({
            model: "claude-sonnet-4-6",
            messages: [{ role: "user", content: [textBlock("Hi", { type: "ephemeral" })] }],
            max_tokens: 32_000,
            stream: true,
            ...(effort === undefined
              ? { thinking: { type: "disabled" } }
              : {
                  thinking: { type: "adaptive", display: "summarized" },
                  output_config: { effort },
                }),
          });
        }
      },
    );
  });

  it.each([
    ["deepseek-v4-pro", "medium", "low"],
    ["deepseek-v4-flash", "high", "high"],
  ] as const)(
    "preserves catalog and standalone defaults for %s",
    (modelId, standalone, restricted) => {
      const provider = "deepseek";
      const profileId = `openclaw/${modelId}`;
      const { defaults } = prepareProviderManifestModelDefaults({
        pluginId: provider,
        origin: "bundled",
        providerCatalogEntry: "./provider-discovery.ts",
        providerDiscoverySource: "/plugins/deepseek/provider-discovery.ts",
        modelCatalog: { providers: { deepseek: { models: [{ id: modelId }] } } },
      });
      const model = {
        provider,
        id: modelId,
        api: "openai-completions" as const,
        reasoning: true,
        compat: defaults?.deepseek?.models[0]?.compat,
        thinkingLevelMap: { xhigh: "high", max: "max" },
      };
      const route = { provider, modelId, agentId: "main", agentRuntime: "openclaw" };
      const prepare = (config: OpenClawConfig) => ({
        ...route,
        config,
        model,
        preparedModelProfile: prepareCandidateModelProfile({
          ...route,
          config,
          wireModelId: modelId,
          runtime: route.agentRuntime,
        }),
      });
      using policy = vi
        .spyOn(providerThinking, "resolveEffectiveThinkingProfile")
        .mockReturnValue(undefined);
      const input = prepare({});
      const selection = {
        ...route,
        model: modelId,
        preparedModelProfile: input.preparedModelProfile,
      };
      const selected = resolveThinkingSelection({ ...selection, cfg: {}, catalog: [model] });
      expect(selected).toMatchObject({ level: "high", requestedProfileDefault: true });
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({ ...input, admittedLevel: selected.level }),
        ),
      ).toBe("high");
      expect(policy).not.toHaveBeenCalled();
      expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(input))).toBe(standalone);

      const capped = { ...model, thinkingLevelMap: { ...model.thinkingLevelMap, medium: null } };
      for (const [active, expected] of [
        [model, standalone],
        [capped, restricted],
      ] as const) {
        for (const rotated of [false, true]) {
          expect(
            resolveAttemptThinkLevel({
              ...input,
              model: active,
              rotated,
              modelSelectionChangedByHook: false,
              policy: prepareThinkingPolicy({ ...selection, catalogResolver: () => active }),
            }),
          ).toBe(expected);
        }
      }
      expect(
        resolveThinkingDefault({
          cfg: {},
          provider,
          model: modelId,
          catalog: [{ provider, id: modelId, reasoning: capped.reasoning }],
        }),
      ).toBe("medium");

      for (const [defaultProfile, agentProfile, source, expected] of [
        [profileId, undefined, "defaults-explicit", "high"],
        ["openclaw/base", profileId, "agent-explicit", "high"],
        [profileId, "auto", "model", standalone],
      ] as const) {
        const named = prepare({
          agents: {
            defaults: { modelProfile: defaultProfile },
            entries: { main: { modelProfile: agentProfile } },
          },
        });
        expect(named.preparedModelProfile.modelProfile.resolved).toMatchObject({
          profileId,
          selection: { source },
        });
        expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(named))).toBe(expected);
      }
      const configured = prepare({ agents: { defaults: { thinkingDefault: "low" } } });
      expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(configured))).toBe("low");
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({ ...configured, requested: "off" }),
        ),
      ).toBe("off");
    },
  );

  it.each(["low", "high"] as const)(
    "uses the marked row's prepared %s intent while retaining explicit overrides",
    (level) => {
      const model = prepareProfileOwnedThinkingRow({ thinkingLevelMap: { high: null } });
      const preparedModelProfile = prepareThinkingProfileFixture({
        provider: model.provider,
        modelId: model.id,
        wireModelId: model.id,
        level,
      });
      using owner = vi.spyOn(providerThinking, "resolveEffectiveThinkingProfile");
      const input = {
        provider: model.provider,
        modelId: model.id,
        model,
        agentRuntime: "openclaw",
        preparedModelProfile,
      };
      expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(input))).toBe(
        level === "high" ? "medium" : "low",
      );
      expect(
        resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...input, requested: "high" })),
      ).toBe("medium");
      expect(
        resolveThinkingSelection({
          cfg: {},
          provider: model.provider,
          model: model.id,
          catalog: [model],
          agentRuntime: input.agentRuntime,
          preparedModelProfile,
          level: "high",
        }),
      ).toMatchObject({ requestedLevel: "high", level: "medium" });
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({
            ...input,
            config: { agents: { defaults: { thinkingDefault: "low" } } },
          }),
        ),
      ).toBe("low");
      expect(owner).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["the selected size class", 25_000_000_000, undefined, undefined, "max"],
    ["an explicit request", 25_000_000_000, "low", undefined, "low"],
    ["a configured default", 25_000_000_000, undefined, "low", "low"],
    ["a different size class", 70_000_000_000, undefined, undefined, "off"],
    ["a missing size", undefined, undefined, undefined, "off"],
  ] as const)(
    "resolves the standalone GLM-5.2 level with %s",
    (_name, parameterCount, requested, thinkingDefault, expected) => {
      const provider = "zai";
      const modelId = "glm-5.2";
      const model = { id: modelId, reasoning: true, parameterCount: 25_000_000_000 };
      const modelProfile = "openclaw/zai-glm-5-3";
      const config = { agents: { defaults: { modelProfile, thinkingDefault } } };
      const preparedModelProfile = prepareCandidateModelProfile({
        config,
        provider,
        modelId,
        wireModelId: model.id,
        selectedModel: model,
        runtime: "openclaw",
      });
      expect(preparedModelProfile.modelProfile.resolved).toMatchObject({
        profileId: modelProfile,
        selection: { source: "defaults-explicit" },
        context: { runtime: "embedded", modelSizeClass: "medium" },
      });
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({
            config,
            provider,
            modelId,
            model: { ...model, parameterCount },
            agentRuntime: "openclaw",
            preparedModelProfile,
            requested,
          }),
        ),
      ).toBe(expected);
    },
  );

  it("uses the admitted wire row and its map for the implicit profile default", () => {
    const provider = "runtime-fixture";
    const modelId = "logical-model";
    const model = {
      id: "wire-deployment",
      reasoning: true,
      params: { canonicalModelId: " backing-model " },
    };
    const preparedModelProfile = prepareThinkingProfileFixture({
      provider,
      modelId,
      wireModelId: model.id,
      catalogCanonicalModelId: model.params.canonicalModelId,
      level: "high",
    });
    using owner = vi
      .spyOn(providerThinking, "resolveEffectiveThinkingProfile")
      .mockImplementation(({ context }) => ({
        levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
        defaultLevel: context.modelProfileDefaultThinkingLevel ?? "low",
        requestedDefaultLevel: context.modelProfileDefaultThinkingLevel,
      }));
    const input = { provider, modelId, model, agentRuntime: "openclaw", preparedModelProfile };

    expect(resolveAttemptThinkLevel(prepareThinkingAttemptFixture(input))).toBe("high");
    expect(owner).toHaveBeenCalledTimes(1);
    expect(owner.mock.calls[0]?.[0].context.params).toEqual(model.params);
    const restrictedModel = { ...model, thinkingLevelMap: { high: null } };
    expect(
      resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...input, model: restrictedModel })),
    ).toBe("medium");
    expect(owner).toHaveBeenCalledTimes(2);
    expect(
      resolveConfiguredThinkingDefault({
        cfg: { agents: { defaults: { thinkingDefault: "high" } } },
        provider,
        model: modelId,
      }),
    ).toBe("high");
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({
          ...input,
          model: restrictedModel,
          config: { agents: { defaults: { thinkingDefault: "high" } } },
        }),
      ),
    ).toBe("medium");
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({
          ...input,
          config: { agents: { defaults: { thinkingDefault: "low" } } },
        }),
      ),
    ).toBe("low");
    expect(
      resolveAttemptThinkLevel(prepareThinkingAttemptFixture({ ...input, requested: "ultra" })),
    ).toBe("ultra");
    expect(owner).toHaveBeenCalledTimes(5);
  });

  it.each([
    {
      name: "a wire map removes Medium",
      row: { thinkingLevelMap: { medium: null } },
      expected: "medium",
      ownerCalls: 2,
    },
    {
      name: "the row declares its own ladder default",
      row: { compat: { defaultThinkingLevel: "low" } },
      expected: "medium",
      ownerCalls: 1,
    },
    {
      name: "the owner changes its answer for wire parameters",
      row: { params: { canonicalModelId: "backing-model" } },
      expected: "high",
      ownerCalls: 2,
    },
  ] as const)("keeps the standalone default when $name", (fixture) => {
    const provider = "runtime-fixture";
    const modelId = "logical-model";
    const model = { id: "wire-deployment", reasoning: true, ...fixture.row };
    const catalogCanonicalModelId =
      "params" in fixture.row ? fixture.row.params?.canonicalModelId : undefined;
    const preparedModelProfile = prepareThinkingProfileFixture({
      provider,
      modelId,
      wireModelId: model.id,
      catalogCanonicalModelId,
      level: "high",
    });
    using owner = vi
      .spyOn(providerThinking, "resolveEffectiveThinkingProfile")
      .mockImplementation(({ context }) => ({
        levels: [{ id: "low" }, { id: "medium" }, { id: "high" }],
        defaultLevel: catalogCanonicalModelId ? (context.params ? "low" : "high") : undefined,
      }));

    expect(
      resolveThinkingDefault({
        cfg: {},
        provider,
        model: modelId,
        catalog: [{ provider, id: modelId, reasoning: model.reasoning }],
      }),
    ).toBe(fixture.expected);
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({
          provider,
          modelId,
          model,
          agentRuntime: "openclaw",
          preparedModelProfile,
        }),
      ),
    ).toBe("thinkingLevelMap" in fixture.row ? "low" : fixture.expected);
    expect(owner).toHaveBeenCalledTimes(fixture.ownerCalls + 1);
    expect(owner.mock.lastCall?.[0].context).toMatchObject({
      provider,
      modelId,
      agentRuntime: undefined,
      thinkingLevelMap: undefined,
      compat: undefined,
    });
    expect(owner.mock.lastCall?.[0].context).not.toHaveProperty("modelProfileDefaultThinkingLevel");
    expect(owner.mock.lastCall?.[0].context).not.toHaveProperty("params");
  });

  it("preserves an admitted logical Ultra outside the embedded runtime", () => {
    expect(
      resolveAttemptThinkLevel(
        prepareThinkingAttemptFixture({
          requested: "ultra",
          admittedLevel: "ultra",
          config: {},
          provider: "openai",
          modelId: "gpt-5.5",
          model: { reasoning: true },
        }),
      ),
    ).toBe("ultra");
  });

  it.each([
    { provider: "google", modelId: "gemini-4-hydrogen", expected: "high" },
    { provider: "google-vertex", modelId: "gemini-4-hydrogen", expected: "high" },
    { provider: "google-gemini-cli", modelId: "gemini-4-hydrogen", expected: "high" },
    { provider: "google", modelId: "gemini-helium", expected: "high" },
    { provider: "google-vertex", modelId: "gemini-helium", expected: "high" },
    { provider: "google-gemini-cli", modelId: "gemini-helium", expected: "high" },
    { provider: "google", modelId: "gemini-4-neon", expected: "medium" },
    { provider: "google-vertex", modelId: "gemini-4-neon", expected: "medium" },
    { provider: "google-gemini-cli", modelId: "gemini-4-neon", expected: "medium" },
  ] as const)(
    "defaults standalone $provider/$modelId runs to $expected thinking",
    ({ provider, modelId, expected }) => {
      const model = {
        provider,
        id: modelId,
        name: modelId,
        api:
          provider === "google-vertex"
            ? ("google-vertex" as const)
            : ("google-interactions" as const),
        reasoning: true,
      };
      const preparedModelProfile = prepareCandidateModelProfile({
        provider,
        modelId,
        wireModelId: modelId,
        runtime: "openclaw",
      });
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({
            provider,
            modelId,
            model,
            agentRuntime: "openclaw",
          }),
        ),
      ).toBe(expected);
      expect(
        resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({
            provider,
            modelId,
            model,
            agentRuntime: "openclaw",
            preparedModelProfile,
          }),
        ),
      ).toBe(expected);
    },
  );

  it("loads persisted adaptive config and session records cleanly across Google families", async () => {
    const manifest = loadPluginManifest(path.resolve("extensions/google"));
    if (!manifest.ok) {
      throw new Error(`failed to load google manifest: ${manifest.error}`);
    }
    const manifestModels = new Map(
      (manifest.manifest.modelCatalog?.providers?.google?.models ?? []).map((entry) => [
        entry.id,
        entry,
      ]),
    );
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-google-adaptive-compat-"));
    try {
      const configPath = path.join(tempDir, "openclaw.json");
      const storePath = path.join(tempDir, "sessions.json");
      await fs.writeFile(
        configPath,
        JSON.stringify(
          {
            agents: {
              defaults: {
                thinkingDefault: "adaptive",
                model: { primary: "google/gemini-4-carbon" },
              },
            },
            session: { store: storePath },
          },
          null,
          2,
        ),
        "utf8",
      );

      const loadedConfig = createConfigIO({ configPath }).loadConfig();
      expect(loadedConfig.agents?.defaults?.thinkingDefault).toBe("adaptive");

      const cases = [
        {
          modelId: "gemini-4-carbon",
          expectedAdmitted: "medium",
          expectedInteractions: { thinking_summaries: "auto", thinking_level: "medium" },
          expectedGenerateContent: { includeThoughts: true, thinkingLevel: "MEDIUM" },
        },
        {
          modelId: "gemini-4-neon",
          expectedAdmitted: "medium",
          expectedInteractions: { thinking_summaries: "auto", thinking_level: "medium" },
          expectedGenerateContent: { includeThoughts: true, thinkingLevel: "MEDIUM" },
        },
        {
          modelId: "gemini-4-hydrogen",
          expectedAdmitted: "high",
          expectedInteractions: { thinking_summaries: "auto", thinking_level: "high" },
          expectedGenerateContent: { includeThoughts: true, thinkingLevel: "HIGH" },
        },
        {
          modelId: "gemini-helium",
          expectedAdmitted: "high",
          expectedInteractions: { thinking_summaries: "auto", thinking_level: "high" },
          expectedGenerateContent: { includeThoughts: true, thinkingLevel: "HIGH" },
        },
        {
          modelId: "gemini-2.5-flash",
          expectedAdmitted: "adaptive",
          expectedInteractions: { thinking_summaries: "auto", thinking_level: "high" },
          expectedGenerateContent: { includeThoughts: true, thinkingBudget: -1 },
        },
      ] as const;

      for (const testCase of cases) {
        const sessionKey = `agent:main:saved-${testCase.modelId}`;
        await replaceSessionEntry(
          { sessionKey, storePath },
          {
            sessionId: `saved-${testCase.modelId}`,
            updatedAt: 1_700_000_000_000,
            providerOverride: "google",
            modelOverride: testCase.modelId,
            thinkingLevel: "adaptive",
          },
        );
      }

      clearSessionStoreCacheForTest();

      for (const testCase of cases) {
        const row = manifestModels.get(testCase.modelId);
        expect(row).toBeDefined();
        const catalogModel = {
          provider: "google",
          id: testCase.modelId,
          name: row?.name ?? testCase.modelId,
          api: "google-interactions" as const,
          baseUrl: "https://generativelanguage.googleapis.com/v1beta",
          reasoning: row?.reasoning ?? true,
          input: ["text" as const],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: row?.contextWindow ?? 128_000,
          maxTokens: row?.maxTokens ?? 8_192,
          thinkingLevelMap: row?.thinkingLevelMap,
        };

        const configInitial = resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({
            config: loadedConfig,
            provider: "google",
            modelId: testCase.modelId,
            model: catalogModel,
            agentRuntime: "openclaw",
          }),
        );
        expect(configInitial).toBe(testCase.expectedAdmitted);

        const sessionKey = `agent:main:saved-${testCase.modelId}`;
        const loadedSession = loadSessionEntry({ sessionKey, storePath });
        expect(loadedSession?.thinkingLevel).toBe("adaptive");
        const admitted = resolveAttemptThinkLevel(
          prepareThinkingAttemptFixture({
            requested: normalizeThinkLevel(loadedSession?.thinkingLevel),
            config: loadedConfig,
            provider: "google",
            modelId: testCase.modelId,
            model: catalogModel,
            agentRuntime: "openclaw",
          }),
        );
        expect(admitted).toBe(testCase.expectedAdmitted);

        const { providerThinkingLevel: providerLevel, agentCoreThinkingLevel } =
          prepareEmbeddedThinking(admitted, catalogModel);
        const coreLevel = agentCoreThinkingLevel;
        const interactionsThinking = buildGoogleInteractionsSimpleThinking(catalogModel, {
          reasoning: coreLevel,
        });
        const interactionsPayload = buildGoogleInteractionsParams(
          catalogModel,
          { messages: [userMessage("pong")] },
          { thinking: interactionsThinking },
        );
        expect(interactionsPayload.generation_config).toEqual(testCase.expectedInteractions);

        const generateContentPayload = {
          generationConfig: {
            thinkingConfig: {
              includeThoughts: true,
              thinkingLevel: "HIGH",
              thinkingBudget: 8192,
            },
          },
        };
        sanitizeGoogleThinkingPayload({
          payload: generateContentPayload,
          modelId: testCase.modelId,
          thinkingLevel: providerLevel,
          thinkingLevelMap: row?.thinkingLevelMap,
        });
        expect(generateContentPayload.generationConfig.thinkingConfig).toEqual(
          testCase.expectedGenerateContent,
        );
      }
    } finally {
      clearSessionStoreCacheForTest();
      await closeOpenClawAgentDatabasesAsync(tempDir);
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
