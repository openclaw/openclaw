import fs from "node:fs";
import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it } from "vitest";
import { resolveCatalogOwnedModelCompat } from "../../agents/model-compat-catalog.js";
import { resolveThinkingProfile } from "../../auto-reply/thinking.js";
import type { ThinkingCatalogEntry } from "../../auto-reply/thinking.shared.js";
import { listGitTrackedFiles } from "../../test-utils/repo-files.js";
import type { ProviderThinkingRegistry } from "../provider-thinking.types.js";
import { resolveProviderContractProvidersForPluginIds } from "./registry.js";

// Rows that set compat.defaultThinkingLevel own their thinking profile; no provider hook runs.
// Record each owned ladder and default independently of its manifest data.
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

const repoRoot = path.resolve(import.meta.dirname, "../../..");

function readRowsOwningThinking(): ThinkingCatalogEntry[] {
  const files = listGitTrackedFiles({ repoRoot, pathspecs: "extensions" }) ?? [];
  return files
    .filter((file) => /^extensions\/[^/]+\/openclaw\.plugin\.json$/.test(file))
    .flatMap((file) => {
      const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, file), "utf8")) as {
        modelCatalog?: {
          providers?: Record<string, { api?: string; models?: ThinkingCatalogEntry[] }>;
        };
      };
      return Object.entries(manifest.modelCatalog?.providers ?? {}).flatMap(([provider, catalog]) =>
        (catalog.models ?? [])
          .filter((row) => row.compat?.defaultThinkingLevel)
          .map((row) => Object.assign({}, row, { provider, api: row.api ?? catalog.api })),
      );
    });
}

// Every provider gets a hook that returns a wrong profile; rows that own their profile skip it.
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

// Plugins that still resolve thinking in code. Each serves routes or runtimes its rows cannot
// describe yet (rowless aggregator or cloud routes, unlisted releases, runtime-dependent ladders).
// A new provider states its profile on its manifest rows instead; remove an entry when its hook goes.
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

// A hook is registered on the provider, or exported from the plugin's policy artifact, which the
// thinking resolver loads before plugin runtime.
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
