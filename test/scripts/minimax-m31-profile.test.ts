import fs from "node:fs";
import path from "node:path";
import { streamSimpleAnthropic } from "@openclaw/ai/internal/anthropic";
import { expectDefined } from "@openclaw/normalization-core";
import { parseAgentProfileV2Yaml } from "agentprofiles";
import { afterEach, expect, it, vi } from "vitest";
import { prepareCandidateModelProfile } from "../../src/agents/model-profile-selection.js";
import { prepareThinkingProfileFixture } from "../../src/agents/model-profile-thinking.test-support.js";
import { resolveThinkingSelectionForModel } from "../../src/auto-reply/thinking.js";
import type { Model } from "../../src/llm/types.js";
import {
  registerProviderPlugin,
  requireRegisteredProvider,
} from "../../src/plugin-sdk/plugin-test-runtime.js";
import { runProviderStaticCatalog } from "../../src/plugins/provider-discovery.js";
import type { ProviderPlugin } from "../../src/plugins/types.js";
import { loadBundledPluginFacade } from "../../src/test-utils/bundled-plugin-public-surface.js";

const flashId = "MiniMax-M3.1-Flash";
const previewId = "MiniMax-M3.1-Flash-Preview";
const profileId = "openclaw/minimax-m31-flash";
const repoRoot = path.resolve(import.meta.dirname, "../..");

afterEach(() => vi.unstubAllGlobals());

async function registeredProviders() {
  const { default: plugin } = await loadBundledPluginFacade<{
    default: Parameters<typeof registerProviderPlugin>[0]["plugin"];
  }>({ pluginId: "minimax", artifactBasename: "index.js" });
  return (await registerProviderPlugin({ plugin, id: "minimax", name: "MiniMax" })).providers;
}

async function expectPayload(
  provider: ProviderPlugin,
  model: Model<"anthropic-messages">,
  level: ReturnType<typeof resolveThinkingSelectionForModel>["level"],
  expectedEffort: "low" | "max",
) {
  if (level !== "low" && level !== "max") {
    throw new Error(`Unexpected MiniMax fixture level: ${level}`);
  }
  for (const hook of ["wrapStreamFn", "wrapSimpleCompletionStreamFn"] as const) {
    let payload: unknown;
    const wrapped = expectDefined(
      provider[hook]?.({
        provider: model.provider,
        modelId: model.id,
        sourceApi: "anthropic-messages",
        thinkingLevel: level,
        streamFn: (runtimeModel, context, options) =>
          streamSimpleAnthropic({ ...runtimeModel, api: "anthropic-messages" }, context, options),
      }),
      hook,
    );
    const stream = await wrapped(
      {
        ...model,
        api: hook === "wrapStreamFn" ? "anthropic-messages" : "openclaw-provider-simple:synthetic",
      },
      { messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
      {
        apiKey: "synthetic-minimax-key",
        maxTokens: 500,
        reasoning: level === "max" ? "high" : level,
        onPayload: (value) => {
          payload = value;
          throw new Error("fixture stopped before network");
        },
      },
    );
    expect(await stream.result()).toMatchObject({
      errorMessage: "fixture stopped before network",
    });
    expect(payload).toMatchObject({
      model: model.id,
      thinking: { type: "adaptive" },
      output_config: { effort: expectedEffort },
      max_tokens: 500,
    });
    expect(payload).not.toHaveProperty("thinking.budget_tokens");
  }
}

it("carries the actual Flash profile through catalog, host selection, and both request hooks", async () => {
  const fetch = vi.fn(() => {
    throw new Error("unexpected network");
  });
  vi.stubGlobal("fetch", fetch);
  const yaml = parseAgentProfileV2Yaml(
    fs.readFileSync(path.join(repoRoot, "extensions/minimax/model-profiles/m31-flash.yml"), "utf8"),
  );
  expect(yaml.extends).toBe("openclaw/base");
  expect(yaml.appliesTo).toEqual({
    providers: ["minimax"],
    runtimes: ["embedded"],
    tasks: ["chat"],
  });
  expect(yaml.spec.common?.behavior?.chat?.defaults?.reasoning).toEqual({ level: "max" });

  const providers = await registeredProviders();
  const providerPolicySource = { providers: providers.map((provider) => ({ provider })) };
  for (const [providerId, modelId, expectedProfileId] of [
    ["minimax", flashId, profileId],
    ["minimax", previewId, "openclaw/base"],
    ["minimax-portal", flashId, "openclaw/base"],
    ["minimax-cn", flashId, "openclaw/base"],
    ["minimax-portal-cn", flashId, "openclaw/base"],
  ] as const) {
    const provider = requireRegisteredProvider(providers, providerId);
    const china = providerId.endsWith("-cn");
    if (china) {
      expect(provider.hookAliases).toContain(providerId);
      expect(provider.id).toBe(providerId.slice(0, -3));
    }
    const result = await runProviderStaticCatalog({ provider });
    if (!result || !("providers" in result)) {
      throw new Error("MiniMax static catalog missing");
    }
    const catalog = expectDefined(result.providers[provider.id], "MiniMax catalog");
    const row = expectDefined(
      catalog.models.find((entry) => entry.id === modelId),
      modelId,
    );
    expect(catalog.api).toBe("anthropic-messages");
    expect(row).toMatchObject({
      contextWindow: 1_000_000,
      maxTokens: 131072,
      input: ["text", "image"],
      reasoning: true,
      compat: { codeMode: "preferred", supportsTemperature: false },
      cost:
        modelId === flashId
          ? { input: 0.15, output: 0.6, cacheRead: 0.015, cacheWrite: 0 }
          : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    });
    const model = {
      ...row,
      input: row.input.map((modality) => {
        if (modality !== "text" && modality !== "image") {
          throw new Error(`Unexpected MiniMax input modality: ${modality}`);
        }
        return modality;
      }),
      provider: providerId,
      api: "anthropic-messages",
      baseUrl: china ? "https://api.minimaxi.com/anthropic" : catalog.baseUrl,
    } satisfies Model<"anthropic-messages">;
    for (const config of [undefined, {}]) {
      const preparedModelProfile = prepareCandidateModelProfile({
        config,
        provider: providerId,
        modelId,
        wireModelId: row.id,
        runtime: "openclaw",
      });
      const resolved = preparedModelProfile.modelProfile.resolved;
      expect(resolved.profileId).toBe(expectedProfileId);
      if (expectedProfileId === profileId) {
        expect(resolved.common?.behavior?.chat?.defaults?.reasoning).toEqual(
          yaml.spec.common?.behavior?.chat?.defaults?.reasoning,
        );
        expect(resolved.origins["/behavior/chat/defaults/reasoning/level"]).toMatchObject({
          profileId,
          inherited: false,
          packIdentity: "openclaw/built-in",
        });
      }
      const params = {
        provider: providerId,
        model: modelId,
        catalog: [model],
        agentRuntime: "openclaw",
        preparedModelProfile,
        providerPolicySource,
      };
      expect(
        resolveThinkingSelectionForModel({ ...params, preparedModelProfile: undefined }),
      ).toStrictEqual({
        requestedLevel: "max",
        level: "max",
        supported: true,
      });
      expect(resolveThinkingSelectionForModel({ ...params, level: "adaptive" })).toStrictEqual({
        requestedLevel: "adaptive",
        level: "max",
        supported: false,
      });
      const selected = resolveThinkingSelectionForModel(params);
      expect(selected).toEqual({
        requestedLevel: "max",
        level: "max",
        supported: true,
        ...(expectedProfileId === profileId ? { requestedProfileDefault: true } : {}),
      });
      await expectPayload(provider, model, selected.level, "max");
      const explicit = resolveThinkingSelectionForModel({ ...params, level: "low" });
      expect(explicit).toEqual({ requestedLevel: "low", level: "low", supported: true });
      await expectPayload(provider, model, explicit.level, "low");

      const alternate = resolveThinkingSelectionForModel({
        ...params,
        preparedModelProfile: prepareThinkingProfileFixture({
          provider: providerId,
          modelId,
          wireModelId: row.id,
          level: "low",
        }),
      });
      const acceptsProfile = providerId === "minimax" && modelId === flashId;
      expect(alternate).toEqual({
        requestedLevel: acceptsProfile ? "low" : "max",
        level: acceptsProfile ? "low" : "max",
        supported: true,
        ...(acceptsProfile ? { requestedProfileDefault: true } : {}),
      });
      await expectPayload(provider, model, alternate.level, acceptsProfile ? "low" : "max");
    }
  }
  expect(fetch).not.toHaveBeenCalled();
});
