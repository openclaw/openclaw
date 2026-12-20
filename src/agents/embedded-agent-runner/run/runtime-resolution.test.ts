import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { userMessage } from "../../../../packages/ai/src/provider-transport-parity.test-support.js";
import { buildGoogleInteractionsParams } from "../../../../packages/ai/src/providers/google-interactions-request.js";
import { buildGoogleInteractionsSimpleThinking } from "../../../../packages/ai/src/providers/google-shared.js";
import {
  normalizeThinkLevel,
  resolveSupportedThinkingLevel,
} from "../../../auto-reply/thinking.js";
import { createConfigIO } from "../../../config/io.factory.js";
import {
  loadSessionEntry,
  replaceSessionEntry,
} from "../../../config/sessions/session-accessor.js";
import { clearSessionStoreCacheForTest } from "../../../config/sessions/store-writer-state.js";
import { sanitizeGoogleThinkingPayload } from "../../../llm/providers/stream-wrappers/google-thinking-payload.js";
import { loadPluginManifest } from "../../../plugins/manifest.js";
import * as providerThinking from "../../../plugins/provider-thinking.js";
import { prepareCandidateModelProfile } from "../../model-profile-selection.js";
import {
  prepareProfileOwnedThinkingRow,
  prepareThinkingProfileFixture,
} from "../../model-profile-thinking.test-support.js";
import { mapThinkingLevel, mapThinkingLevelForProvider } from "../utils.js";
import {
  resolveInitialThinkLevel,
  resolveRequestStreamTransportOverrides,
} from "./runtime-resolution.js";

vi.mock("../../../plugins/provider-manifest-defaults.generated.js", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../../plugins/provider-manifest-defaults.generated.js")
  >()),
  PROVIDER_MANIFEST_MODEL_DEFAULTS: [
    {
      profileId: "fixture/catalog-default",
      pluginId: "fixture",
      providerCatalogEntry: "catalog.ts",
      provider: "fixture",
      model: "model",
      defaultThinkingLevel: "medium",
    },
  ],
}));

describe("resolveRequestStreamTransportOverrides", () => {
  it("keeps an empty request stream parameter record on the implicit runtime route", () => {
    expect(resolveRequestStreamTransportOverrides({})).toBeUndefined();
  });
});

describe("resolveInitialThinkLevel", () => {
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
      expect(resolveInitialThinkLevel(input)).toBe(level === "high" ? "medium" : "low");
      expect(resolveInitialThinkLevel({ ...input, requested: "high" })).toBe("high");
      expect(
        resolveInitialThinkLevel({
          ...input,
          config: { agents: { defaults: { thinkingDefault: "low" } } },
        }),
      ).toBe("low");
      expect(owner).not.toHaveBeenCalled();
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

    expect(resolveInitialThinkLevel(input)).toBe("high");
    expect(owner).toHaveBeenCalledTimes(1);
    expect(owner.mock.calls[0]?.[0].context.params).toEqual(model.params);
    const restrictedModel = { ...model, thinkingLevelMap: { high: null } };
    expect(resolveInitialThinkLevel({ ...input, model: restrictedModel })).toBe("medium");
    expect(owner).toHaveBeenCalledTimes(2);
    expect(
      resolveInitialThinkLevel({
        ...input,
        model: restrictedModel,
        config: { agents: { defaults: { thinkingDefault: "high" } } },
      }),
    ).toBe("high");
    expect(
      resolveInitialThinkLevel({
        ...input,
        config: { agents: { defaults: { thinkingDefault: "low" } } },
      }),
    ).toBe("low");
    expect(resolveInitialThinkLevel({ ...input, requested: "ultra" })).toBe("ultra");
    expect(owner).toHaveBeenCalledTimes(2);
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
      resolveInitialThinkLevel({
        provider,
        modelId,
        model,
        agentRuntime: "openclaw",
        preparedModelProfile,
      }),
    ).toBe(fixture.expected);
    expect(owner).toHaveBeenCalledTimes(fixture.ownerCalls);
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

  it("preserves logical Ultra until the provider runtime boundary", () => {
    expect(
      resolveInitialThinkLevel({
        requested: "ultra",
        config: {},
        provider: "openai",
        modelId: "gpt-5.5",
        model: { reasoning: true },
      }),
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
        resolveInitialThinkLevel({
          provider,
          modelId,
          model,
          agentRuntime: "openclaw",
        }),
      ).toBe(expected);
      expect(
        resolveInitialThinkLevel({
          provider,
          modelId,
          model,
          agentRuntime: "openclaw",
          preparedModelProfile,
        }),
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

        const configInitial = resolveInitialThinkLevel({
          config: loadedConfig,
          provider: "google",
          modelId: testCase.modelId,
          model: catalogModel,
          agentRuntime: "openclaw",
        });
        expect(configInitial).toBe("adaptive");
        expect(
          resolveSupportedThinkingLevel({
            provider: "google",
            model: testCase.modelId,
            level: configInitial,
            catalogResolver: () => catalogModel,
            agentRuntime: "openclaw",
          }),
        ).toBe(testCase.expectedAdmitted);

        const sessionKey = `agent:main:saved-${testCase.modelId}`;
        const loadedSession = loadSessionEntry({ sessionKey, storePath });
        expect(loadedSession?.thinkingLevel).toBe("adaptive");
        const sessionInitial = resolveInitialThinkLevel({
          requested: normalizeThinkLevel(loadedSession?.thinkingLevel),
          config: loadedConfig,
          provider: "google",
          modelId: testCase.modelId,
          model: catalogModel,
          agentRuntime: "openclaw",
        });
        const admitted = resolveSupportedThinkingLevel({
          provider: "google",
          model: testCase.modelId,
          level: sessionInitial,
          catalogResolver: () => catalogModel,
          agentRuntime: "openclaw",
        });
        expect(admitted).toBe(testCase.expectedAdmitted);

        const providerLevel = mapThinkingLevelForProvider(admitted, catalogModel);
        const coreLevel = mapThinkingLevel(providerLevel);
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
      await fs.rm(tempDir, { recursive: true, force: true });
    }
  });
});
