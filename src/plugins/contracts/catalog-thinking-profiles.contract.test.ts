import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { prepareCandidateModelProfile } from "../../agents/model-profile-selection.js";
import { parseModelRef } from "../../agents/model-selection-normalize.js";
import { resolveCatalogOwnedModelCompat } from "../../agents/model-thinking-compat.js";
import {
  resolveThinkingProfile,
  resolveThinkingSelectionForModel,
} from "../../auto-reply/thinking.js";
import type { ThinkingCatalogEntry } from "../../auto-reply/thinking.shared.js";
import { modelKey } from "../../shared/model-key.js";
import { listGitTrackedFiles } from "../../test-utils/repo-files.js";
import type { PluginManifest } from "../manifest-types.js";
import { loadPluginManifest } from "../manifest.js";
import { compileModelAllowlist } from "../model-allowlist.js";
import { prepareProviderManifestModelDefaults } from "../provider-manifest-defaults.js";
import type { ProviderThinkingRegistry } from "../provider-thinking.types.js";
import { resolveProviderContractProvidersForPluginIds } from "./registry.js";

const EXPECTED: Record<string, { levels: string[]; defaultLevel: string }> = {
  "deepseek/deepseek-flash": deepSeekV4(),
  "deepseek/deepseek-v4-flash": deepSeekV4(),
  "deepseek/deepseek-v4-flash-vision-exp": deepSeekV4(),
  "deepseek/deepseek-v4-pro": deepSeekV4(),
  "kimi/k3": kimiK3(true),
  "kimi/k3-256k": kimiK3(true),
  "kimi/k3.1-pro": kimiK3(false),
  "kimi/k3.1-pro-highspeed": kimiK3(false),
  "kimi/k3.2-flash": kimiK3(false),
  "kimi/kimi-for-coding": kimiK3(false),
  "malibu/Solstice-AI/GLM-5.3-Flash-UNCENSORED-mlx-oQ4e-DFlash2": {
    levels: ["off", "low", "medium", "high", "max"],
    defaultLevel: "medium",
  },
  "malibu/anthropic/claude-opus-5.5": malibuLowMediumHigh(),
  "malibu/anthropic/claude-sonnet-5.5": malibuLowMediumHigh(),
  "malibu/deepseek/deepseek-v4.1-flash": malibuLowMediumHigh(),
  "malibu/deepseek/deepseek-v4.1-flash-uncensored": malibuLowMediumHigh(),
  "malibu/deepseek/deepseek-v4.1-flash-uncensored-tee": malibuLowMediumHigh(),
  "malibu/google/gemini-4-neon": malibuLowMediumHigh(),
  "malibu/moonshotai/kimi-k3.1-pro-uncensored": {
    levels: ["low", "high", "max"],
    defaultLevel: "high",
  },
  "malibu/openai/gpt-6.2-astra": {
    levels: ["off", "low", "medium", "high", "xhigh"],
    defaultLevel: "medium",
  },
  "malibu/qwen/qwen-4-35b-a3b-uncensored": {
    levels: ["off", "low", "high", "xhigh", "max"],
    defaultLevel: "high",
  },
  "malibu/zai-org/glm-5.3-uncensored": malibuLowMediumHigh(),
  "mistral/mistral-5-0-flash": { levels: ["low", "high", "max"], defaultLevel: "high" },
  "mistral/mistral-5-0-nano": { levels: ["low", "high", "max"], defaultLevel: "high" },
  "mistral/mistral-5-flash": { levels: ["low", "high", "max"], defaultLevel: "high" },
  "mistral/mistral-5-nano": { levels: ["low", "high", "max"], defaultLevel: "high" },
  "mistral/mistral-large-4": { levels: ["low", "medium", "high"], defaultLevel: "high" },
  "mistral/mistral-large-4-0": { levels: ["low", "medium", "high"], defaultLevel: "high" },
  "mistral/mistral-large-latest": { levels: ["low", "medium", "high"], defaultLevel: "high" },
  "mistral/mistral-medium-3-5": mistralReasoning(),
  "mistral/mistral-small-2603": mistralReasoning(),
  "mistral/mistral-small-latest": mistralReasoning(),
  "openai/gpt-6.3-astra": {
    levels: ["low", "medium", "high", "xhigh", "max"],
    defaultLevel: "medium",
  },
  "mistral/zai-glm-5-3": { levels: ["low", "high", "max"], defaultLevel: "high" },
  "mistral/zai-glm-5": { levels: ["low", "high", "max"], defaultLevel: "high" },
  "mistral/zai-glm-latest": { levels: ["low", "high", "max"], defaultLevel: "high" },
  "mistral/glm-5-latest": { levels: ["low", "high", "max"], defaultLevel: "high" },
  "mistral/glm-5-latest-short": { levels: ["low", "high", "max"], defaultLevel: "high" },
  "mistral/zai-glm-5-3-flash": { levels: ["low", "high", "max"], defaultLevel: "high" },
  "openai/gpt-6.2-astra": {
    levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "medium",
  },
  "openai/gpt-6.2-sol": {
    levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "medium",
  },
  "openai/gpt-6.2-cyber": {
    levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "medium",
  },
  "openai/gpt-6.1-terra": {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "medium",
  },
  "particle/particle-ai/particle-1": deepSeekV4(),
  "moonshot/kimi-k2.7-code": { levels: ["low:on"], defaultLevel: "low" },
  "moonshot/kimi-k2.7-code-highspeed": { levels: ["low:on"], defaultLevel: "low" },
  "moonshot/kimi-k3": { levels: ["max"], defaultLevel: "max" },
  "moonshot/kimi-k3.1-pro": { levels: ["max"], defaultLevel: "max" },
  "moonshot/kimi-k3.1-pro-highspeed": { levels: ["max"], defaultLevel: "max" },
  "stencil/openai/gpt-6.3-astra": {
    levels: ["low", "medium", "high", "xhigh", "max"],
    defaultLevel: "medium",
  },
  "stencil/openai/gpt-6.2-astra": {
    levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "medium",
  },
  "stencil/openai/gpt-6.2-sol": {
    levels: ["minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "medium",
  },
  "stencil/openai/gpt-6.1-terra": {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "medium",
  },
  "tencent-tokenhub/hy4": {
    levels: ["off", "minimal", "low", "medium", "high"],
    defaultLevel: "high",
  },
  "tencent-tokenplan/hy4": {
    levels: ["off", "minimal", "low", "medium", "high"],
    defaultLevel: "high",
  },
  "tencent-tokenhub/hy4-flash": {
    levels: ["off", "minimal", "low", "medium", "high"],
    defaultLevel: "high",
  },
  "tencent-tokenplan/hy4-flash": {
    levels: ["off", "minimal", "low", "medium", "high"],
    defaultLevel: "high",
  },
  "xai/grok-4.7": { levels: ["low", "medium", "high", "xhigh"], defaultLevel: "high" },
  "xai/grok-4.6": { levels: ["low", "medium", "high", "xhigh"], defaultLevel: "high" },
  "xai/grok-4.5": { levels: ["low", "medium", "high"], defaultLevel: "high" },
  "xai/grok-build-0.1": { levels: ["off"], defaultLevel: "off" },
  "xai/grok-4.3": { levels: ["off", "minimal", "low", "medium", "high"], defaultLevel: "low" },
  "xai/grok-4.20-0309-reasoning": { levels: ["off"], defaultLevel: "off" },
  "zai/glm-5.4": { levels: ["off", "low", "high", "max"], defaultLevel: "max" },
};

function kimiK3(off: boolean) {
  const levels = ["minimal", "low", "medium", "adaptive", "high", "xhigh", "max"];
  return { levels: off ? ["off", ...levels] : levels, defaultLevel: "high" };
}

function mistralReasoning() {
  return {
    levels: ["off", "minimal", "low", "medium", "adaptive", "high", "xhigh", "max"],
    defaultLevel: "off",
  };
}

function deepSeekV4() {
  return {
    levels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
    defaultLevel: "high",
  };
}

function malibuLowMediumHigh() {
  return {
    levels: ["low", "medium", "high"],
    defaultLevel: "medium",
  };
}

const repoRoot = path.resolve(import.meta.dirname, "../../..");

function readRowsOwningThinking(): ThinkingCatalogEntry[] {
  const files = listGitTrackedFiles({ repoRoot, pathspecs: "extensions" }) ?? [];
  return files
    .filter((file) => /^extensions\/[^/]+\/openclaw\.plugin\.json$/.test(file))
    .flatMap((file) => {
      const manifest = JSON.parse(
        fs.readFileSync(path.join(repoRoot, file), "utf8"),
      ) as PluginManifest;
      const { modelCatalog } = prepareProviderManifestModelDefaults({
        pluginId: manifest.id,
        origin: "bundled",
        providerCatalogEntry: manifest.providerCatalogEntry,
        providerDiscoverySource: manifest.providerCatalogEntry,
        modelCatalog: manifest.modelCatalog,
      });
      return Object.entries(modelCatalog?.providers ?? {}).flatMap(([provider, catalog]) =>
        (catalog.models ?? [])
          .filter((row) => row.compat?.defaultThinkingLevel)
          .map((row) => Object.assign({}, row, { provider, api: row.api ?? catalog.api })),
      );
    });
}

function wrongHookRegistry(rows: readonly ThinkingCatalogEntry[]): ProviderThinkingRegistry {
  return {
    providers: [...new Set(rows.map((row) => row.provider))].map((id) => ({
      provider: { id, resolveThinkingProfile: () => ({ levels: [{ id: "off" }] }) },
    })),
  };
}

function resolve(row: ThinkingCatalogEntry, registry: ProviderThinkingRegistry) {
  const profile = resolveThinkingProfile({
    provider: row.provider,
    model: row.id,
    catalog: [row],
    agentRuntime: "openclaw",
    providerPolicySource: registry,
  });
  return {
    levels: profile.levels
      .filter(({ id }) => id !== "ultra")
      .map(({ id, label }) => (label === id ? id : `${id}:${label}`)),
    defaultLevel: profile.defaultLevel,
  };
}

it("resolves every row that owns its thinking profile to its recorded profile", () => {
  const rows = readRowsOwningThinking();
  const registry = wrongHookRegistry(rows);
  const actual = Object.fromEntries(
    rows.map((row) => [`${row.provider}/${row.id}`, resolve(row, registry)]),
  );
  expect(actual).toEqual(EXPECTED);
});

it("separates Vercel prefix admission from exact profile selection", () => {
  const id = "vercel-ai-gateway";
  const loaded = loadPluginManifest(path.join(repoRoot, "extensions", id));
  if (!loaded.ok) {
    throw new Error(loaded.error);
  }
  const gateway = expectDefined(
    resolveProviderContractProvidersForPluginIds([id]).find((p) => p.id === id),
    id,
  );
  const registry = { providers: [{ provider: gateway }] };
  const modelRegistry = {
    getAll: () => [],
    getAvailable: () => [],
    find: () => undefined,
    hasConfiguredAuth: () => false,
  };
  const dotted = "anthropic/claude-opus-4.6";
  const leaf = "openclaw/vercel-claude-opus-4-6";
  for (const [input, expected, profileId] of [
    [dotted, dotted, leaf],
    ["claude-opus-4.6", dotted, leaf],
    ["opus-4.6", "anthropic/claude-opus-4-6", "openclaw/base"],
    ["sonnet-4.6", "anthropic/claude-sonnet-4-6", "openclaw/base"],
    ["sonnet", "anthropic/claude-sonnet-4-6", "openclaw/base"],
    ["sonnet-5", "anthropic/claude-sonnet-5", "openclaw/base"],
    ["openai/gpt-5.4", "openai/gpt-5.4", "openclaw/gpt-5"],
  ] as const) {
    const raw = `${id}/${input}`;
    const ref = expectDefined(
      parseModelRef(raw, id, {
        manifestPlugins: [loaded.manifest],
        allowPluginNormalization: false,
      }),
      raw,
    );
    expect(ref).toEqual({ provider: id, model: expected });
    const allowed = compileModelAllowlist({
      configured: true,
      values: [raw],
      formatKey: modelKey,
    });
    expect(allowed.models).toEqual(new Set([`${id}/${expected}`]));
    const row = expectDefined(
      gateway.resolveDynamicModel?.({
        provider: id,
        modelId: ref.model,
        modelRegistry,
      }),
      raw,
    );
    expect(row).toMatchObject({
      provider: id,
      id: expected,
      api: "anthropic-messages",
    });
    const prepare = (wireModelId: string) =>
      prepareCandidateModelProfile({
        provider: id,
        modelId: ref.model,
        wireModelId,
        runtime: "openclaw",
        modelParams: row.params,
      });
    const prepared = prepare(row.id);
    expect(prepared.modelProfile.resolved.profileId).toBe(profileId);
    const query = {
      provider: id,
      model: ref.model,
      catalog: [row],
      agentRuntime: "openclaw",
      providerPolicySource: registry,
    };
    const before = resolveThinkingProfile(query);
    const after = resolveThinkingProfile({
      ...query,
      preparedModelProfile: prepared,
    });
    expect(after).toEqual(
      profileId === leaf ? { ...before, requestedDefaultLevel: "adaptive" } : before,
    );
    if (profileId === leaf) {
      expect(before.defaultLevel).toBe("adaptive");
      expect(before.requestedDefaultLevel).toBeUndefined();
      for (const [canonicalModelId, adaptive, admitted] of [
        ["claude-opus-4-6", true, true],
        ["claude-sonnet-4-6", true, false],
        ["claude-haiku-4-5", false, false],
      ] as const) {
        const params = { ...row.params, canonicalModelId };
        const backed = prepareCandidateModelProfile({
          provider: id,
          modelId: ref.model,
          wireModelId: row.id,
          runtime: "openclaw",
          modelParams: params,
          previous: prepared,
        });
        expect(backed.modelProfile.resolved.profileId).toBe(leaf);
        const effective = resolveThinkingProfile({
          ...query,
          catalog: [{ ...row, params }],
          preparedModelProfile: backed,
        });
        expect(effective.levels.some((level) => level.id === "adaptive")).toBe(adaptive);
        expect(effective.requestedDefaultLevel).toBe(admitted ? "adaptive" : undefined);
      }
      expect(
        resolveThinkingProfile({
          ...query,
          preparedModelProfile: prepare("different-wire-id"),
        }),
      ).toEqual(before);
    }
  }
});

it("preserves bundled Mistral choices when configuration lists the same wire efforts", () => {
  const registry = {
    providers: resolveProviderContractProvidersForPluginIds(["mistral"]).map((provider) => ({
      provider,
    })),
  };
  const route = { api: "openai-completions", baseUrl: "https://api.mistral.ai/v1" };
  const rows = readRowsOwningThinking().filter((row) => row.provider === "mistral");
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    const supportedReasoningEfforts = [
      ...new Set(
        Object.values(row.thinkingLevelMap ?? {}).filter(
          (value): value is string => typeof value === "string",
        ),
      ),
    ];
    const compat = resolveCatalogOwnedModelCompat({
      catalogRoute: route,
      configuredRoute: route,
      catalogCompat: {
        defaultThinkingLevel: row.compat?.defaultThinkingLevel,
        thinkingLevels: row.compat?.thinkingLevels?.slice(),
        adaptiveThinking: row.compat?.adaptiveThinking,
        thinkingRequired: row.compat?.thinkingRequired,
      },
      configuredCompat: { supportedReasoningEfforts },
    });
    expect(compat?.defaultThinkingLevel).toBeUndefined();
    expect(resolve({ ...row, compat }, registry), row.id).toEqual(EXPECTED[`mistral/${row.id}`]);
  }
});

it("omits Mistral choices whose mapped wire effort is rejected", () => {
  const registry = {
    providers: resolveProviderContractProvidersForPluginIds(["mistral"]).map((provider) => ({
      provider,
    })),
  };
  const route = { api: "openai-completions", baseUrl: "https://api.mistral.ai/v1" };
  const glm = expectDefined(
    readRowsOwningThinking().find((row) => row.provider === "mistral" && row.id === "zai-glm-5-3"),
    "bundled zai-glm-5-3",
  );
  const glmCompat = resolveCatalogOwnedModelCompat({
    catalogRoute: route,
    configuredRoute: route,
    catalogCompat: {
      defaultThinkingLevel: glm.compat?.defaultThinkingLevel,
      thinkingLevels: glm.compat?.thinkingLevels?.slice(),
    },
    configuredCompat: {
      supportedReasoningEfforts: ["low", "high"],
      reasoningEffortMap: { max: "max" },
    },
  });
  expect(resolve({ ...glm, compat: glmCompat }, registry).levels).toContain("max");
  const otherProvider: ThinkingCatalogEntry = {
    provider: "custom-openai",
    id: "custom-reasoner",
    reasoning: true,
    api: "openai-completions",
    baseUrl: "https://example.test/v1",
    compat: { supportedReasoningEfforts: ["low", "high"], reasoningEffortMap: { max: "xhigh" } },
  };
  expect(resolve(otherProvider, registry).levels).toContain("max");
  const custom: ThinkingCatalogEntry = {
    provider: "mistral",
    id: "custom-reasoner",
    reasoning: true,
    ...route,
    compat: { supportedReasoningEfforts: ["low", "high"], reasoningEffortMap: { low: "none" } },
  };
  expect(resolve(custom, registry).levels).not.toContain("low");
  expect(resolve(custom, registry).levels).toContain("high");
  const onlyRejected = {
    ...custom,
    compat: { supportedReasoningEfforts: ["low"], reasoningEffortMap: { low: "none" } },
  };
  expect(resolve(onlyRejected, registry)).toEqual({ levels: ["off"], defaultLevel: "off" });
  const adaptive = {
    ...custom,
    compat: {
      adaptiveThinking: true,
      supportedReasoningEfforts: ["low", "high"],
      reasoningEffortMap: { low: "low", high: "high", adaptive: "high" },
    },
  };
  expect(resolve(adaptive, registry).levels).not.toContain("adaptive");
  const aliased = {
    ...custom,
    compat: {
      supportedReasoningEfforts: ["high"],
      reasoningEffortMap: { max: "none", " max ": "high" },
    },
  };
  expect(resolve(aliased, registry).levels).not.toContain("max");
  const large = expectDefined(
    readRowsOwningThinking().find(
      (row) => row.provider === "mistral" && row.id === "mistral-large-latest",
    ),
    "bundled mistral-large-latest",
  );
  const largeCompat = resolveCatalogOwnedModelCompat({
    catalogRoute: route,
    configuredRoute: route,
    catalogCompat: {
      defaultThinkingLevel: large.compat?.defaultThinkingLevel,
      thinkingLevels: large.compat?.thinkingLevels?.slice(),
    },
    configuredCompat: { supportedReasoningEfforts: ["low"], reasoningEffortMap: { low: "none" } },
  });
  expect(resolve({ ...large, compat: largeCompat }, registry)).toEqual({
    levels: ["off"],
    defaultLevel: "off",
  });
});

it("sends a row without a default thinking level to its provider hook", () => {
  const rows = readRowsOwningThinking();
  const row = expectDefined(rows[0], "a row that owns its thinking profile");
  const { defaultThinkingLevel: _owned, ...compat } = row.compat ?? {};
  expect(resolve({ ...row, compat }, wrongHookRegistry(rows))).toEqual({
    levels: ["off"],
    defaultLevel: undefined,
  });
});

const PLUGINS_WITH_THINKING_HOOKS = new Set([
  "amazon-bedrock",
  "anthropic",
  "anthropic-vertex",
  "baseten",
  "clawrouter",
  "fireworks",
  "github-copilot",
  "google",
  "kimi-coding",
  "meta",
  "microsoft-foundry",
  "minimax",
  "mistral",
  "moonshot",
  "ollama",
  "openai",
  "opencode",
  "opencode-go",
  "openrouter",
  "qwen",
  "vercel-ai-gateway",
  "vllm",
  "xai",
  "xiaomi",
  "zai",
]);

async function listPluginsWithThinkingHooks(): Promise<string[]> {
  const files = listGitTrackedFiles({ repoRoot, pathspecs: "extensions" }) ?? [];
  const withHooks: string[] = [];
  for (const file of files.filter((f) => /^extensions\/[^/]+\/openclaw\.plugin\.json$/.test(f))) {
    const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, file), "utf8")) as {
      id: string;
      providers?: unknown[];
    };
    if ((manifest.providers?.length ?? 0) === 0) {
      continue;
    }
    const pluginDir = path.dirname(file);
    const policyPath = path.join(repoRoot, pluginDir, "provider-policy-api.ts");
    const policy = fs.existsSync(policyPath)
      ? ((await import(policyPath)) as { resolveThinkingProfile?: unknown })
      : undefined;
    if (
      typeof policy?.resolveThinkingProfile === "function" ||
      resolveProviderContractProvidersForPluginIds([manifest.id]).some(
        (provider) => provider.resolveThinkingProfile,
      )
    ) {
      withHooks.push(path.basename(pluginDir));
    }
  }
  return withHooks.toSorted((a, b) => a.localeCompare(b));
}

it("adds no provider thinking hook where catalog rows can own the profile", async () => {
  expect(
    await listPluginsWithThinkingHooks(),
    "Put the thinking profile on manifest rows (compat.defaultThinkingLevel / compat.thinkingLevels; src/plugins/AGENTS.md). A hook needs a reason rows cannot express; then update this list.",
  ).toEqual([...PLUGINS_WITH_THINKING_HOOKS].toSorted((a, b) => a.localeCompare(b)));
}, 120_000);

it("restricts Google adaptive thinking to Gemini 2.5 and degrades legacy adaptive on level-based models", () => {
  const manifest = loadPluginManifest(path.join(repoRoot, "extensions/google"));
  if (!manifest.ok) {
    throw new Error(`failed to load google manifest: ${manifest.error}`);
  }
  const catalog: ThinkingCatalogEntry[] = [
    { provider: "google", id: "gemma-4-26b-a4b-it", reasoning: true },
  ];
  for (const model of manifest.manifest.modelCatalog?.providers?.google?.models ?? []) {
    catalog.push({ ...model, provider: "google" });
  }

  for (const modelId of ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-2.5-flash-lite"]) {
    const profile = resolveThinkingProfile({ provider: "google", model: modelId, catalog });
    expect(profile.levels.map(({ id }) => id)).toContain("adaptive");
    expect(
      resolveThinkingSelectionForModel({
        provider: "google",
        model: modelId,
        catalog,
        level: "adaptive",
      }),
    ).toEqual({
      requestedLevel: "adaptive",
      level: "adaptive",
      supported: true,
    });
  }

  for (const [modelId, fallbackLevel] of [
    ["gemini-4-carbon", "medium"],
    ["gemini-4-hydrogen", "high"],
    ["gemini-4-neon", "medium"],
    ["gemini-4-argon", "medium"],
    ["gemini-helium", "high"],
    ["gemini-flash-lite-latest", "medium"],
    ["gemini-3-flash-preview", "medium"],
    ["gemini-3.1-pro-preview", "medium"],
    ["gemini-3.1-flash-lite", "medium"],
    ["gemini-3.5-flash", "medium"],
    ["gemini-3.5-flash-lite", "medium"],
    ["gemini-3.6-flash", "medium"],
    ["gemini-3.7-flash", "medium"],
    ["gemini-3.8-flash", "medium"],
    ["gemma-4-26b-a4b-it", "medium"],
  ] as const) {
    const profile = resolveThinkingProfile({ provider: "google", model: modelId, catalog });
    expect(profile.levels.map(({ id }) => id)).not.toContain("adaptive");
    expect(
      resolveThinkingSelectionForModel({
        provider: "google",
        model: modelId,
        catalog,
        level: "adaptive",
      }),
    ).toEqual({
      requestedLevel: "adaptive",
      level: fallbackLevel,
      supported: false,
    });
  }

  for (const provider of ["google", "google-vertex", "google-gemini-cli"] as const) {
    const providerCatalog = Array.from(catalog, (entry) => Object.assign({}, entry, { provider }));
    for (const [modelId, expectedDefault] of [
      ["gemini-4-hydrogen", "high"],
      ["gemini-helium", "high"],
      ["gemini-4-neon", "medium"],
    ] as const) {
      expect(
        resolveThinkingSelectionForModel({
          provider,
          model: modelId,
          catalog: providerCatalog,
        }).level,
      ).toBe(expectedDefault);
    }
  }
});

it("honors a saved High model profile on Gemini Neon without overriding explicit thinking", () => {
  const provider = "google";
  const model = "gemini-4-neon";
  const profileId = "openclaw/google-gemini-4-high";
  const loaded = loadPluginManifest(path.join(repoRoot, "extensions/google"));
  if (!loaded.ok) {
    throw new Error(`failed to load google manifest: ${loaded.error}`);
  }
  const row = expectDefined(
    loaded.manifest.modelCatalog?.providers?.google?.models?.find((entry) => entry.id === model),
    model,
  );
  const candidate = {
    provider,
    modelId: model,
    wireModelId: row.id,
    selectedModel: row,
    runtime: "openclaw",
  };
  const prepared = prepareCandidateModelProfile({
    ...candidate,
    config: { agents: { defaults: { modelProfile: profileId } } },
  });
  expect(prepared.modelProfile.resolved.profileId).toBe(profileId);
  const query = {
    provider,
    model,
    catalog: [{ ...row, provider }],
    agentRuntime: "openclaw",
  };
  expect(
    resolveThinkingSelectionForModel({
      ...query,
      preparedModelProfile: prepareCandidateModelProfile(candidate),
    }),
  ).toEqual({ requestedLevel: "medium", level: "medium", supported: true });
  expect(
    resolveThinkingSelectionForModel({ ...query, preparedModelProfile: prepared, level: "low" }),
  ).toEqual({ requestedLevel: "low", level: "low", supported: true });
  expect(resolveThinkingSelectionForModel({ ...query, preparedModelProfile: prepared })).toEqual({
    requestedLevel: "high",
    level: "high",
    supported: true,
    requestedProfileDefault: true,
  });
});
