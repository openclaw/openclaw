import { expect, it, vi } from "vitest";
import type { AgentHarnessV2 } from "../../agents/harness/types.js";
import { modelDefinition } from "../../agents/model-auth.fixtures.test-support.js";
import { createModelCatalogDecisions } from "../../agents/model-catalog-decisions.js";
import type { ModelCatalogEntry, ModelCatalogSnapshot } from "../../agents/model-catalog.types.js";
import { buildConfiguredModelCatalog } from "../../agents/model-selection-shared.js";
import type { ThinkLevel } from "../../auto-reply/thinking.shared.js";
import { applyModelDefaults } from "../../config/defaults.js";
import type { ModelDefinitionConfig } from "../../config/types.models.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../../plugins/plugin-metadata.test-support.js";
import { createEmptyPluginRegistry } from "../../plugins/registry.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";
import { projectSessionsPatchEntry } from "../sessions-patch.js";
import { WITHOUT_OPENAI_ENV_AUTH } from "../test-helpers.env.js";
import { prepareModelsListResult } from "./models-list-result.js";
import {
  modelAuthStore,
  withModelsListState,
} from "./models-list-result.openai-routes.test-support.js";

type Facts = Pick<Partial<ModelDefinitionConfig>, "reasoning" | "thinkingLevelMap" | "compat">;
type Route = {
  provider: string;
  runtime: string;
  id: string;
  nativeId?: string;
  implicit?: boolean;
  ownsLogin?: boolean;
  api?: "openai-responses";
};
type EffortCase = {
  route?: Route;
  configured: Facts;
  native: Facts;
  nativeEntry?: boolean;
  nativeVariantFirst?: boolean;
  agentDefault?: ThinkLevel;
};

const antigravity: Route = {
  provider: "acp-antigravity",
  runtime: "acp-antigravity",
  id: "model",
};
const copilot: Route = { provider: "github-copilot", runtime: "copilot", id: "model" };
const openai: Route = {
  provider: "openai",
  runtime: "codex",
  id: "gpt-5.4",
  api: "openai-responses",
};
const legacyCodex: Route = { ...openai, nativeId: "gpt-5.4-codex" };

function harnessFor({ runtime, ownsLogin }: Route): AgentHarnessV2 {
  return {
    id: runtime,
    label: "Native fixture",
    supports: ({ modelProvider }) =>
      ownsLogin && modelProvider?.preparedAuth?.source === "profile"
        ? { supported: false, reason: "The fixture owns its login" }
        : { supported: true },
    runAttempt: vi.fn(),
  };
}

async function readEffortAtBothEndpoints(workspace: string, input: EffortCase) {
  const { route = antigravity, configured, native, agentDefault } = input;
  const { provider, runtime, id, nativeId = id, api = "openai-completions" } = route;
  const ref = `${provider}/${id}`;
  const metadataSnapshot = createPluginMetadataSnapshotFixture({ plugins: [] });
  const { reasoning: _reasoning, ...definition } = modelDefinition(id);
  const authored: OpenClawConfig = {
    agents: {
      defaults: {
        workspace,
        model: ref,
        models: { [ref]: route.implicit ? {} : { agentRuntime: { id: runtime } } },
        ...(agentDefault ? { thinkingDefault: agentDefault } : {}),
      },
    },
    models: {
      providers: {
        [provider]: {
          api,
          baseUrl:
            provider === "openai" ? "https://api.openai.com/v1" : "https://configured.invalid/v1",
          models: [{ ...definition, ...configured } as ModelDefinitionConfig],
        },
      },
    },
  };
  const cfg = applyModelDefaults(authored, {
    manifestRegistry: metadataSnapshot.manifestRegistry,
  });
  const configuredRow = buildConfiguredModelCatalog({ cfg, manifestPlugins: metadataSnapshot })[0];
  if (!configuredRow) {
    throw new Error("The configured model produced no catalog row");
  }
  const otherRow: ModelCatalogEntry =
    runtime === "openclaw"
      ? {
          provider,
          id,
          name: "Sibling endpoint",
          api,
          baseUrl: "https://sibling.invalid/v1",
          ...native,
        }
      : { provider, id: nativeId, name: "Native", nativeRuntime: runtime, ...native };
  const snapshot: ModelCatalogSnapshot = {
    entries: [input.nativeEntry ? otherRow : configuredRow],
    routeVariants: input.nativeVariantFirst ? [otherRow, configuredRow] : [configuredRow, otherRow],
  };
  const pluginRegistry = createEmptyPluginRegistry();
  if (runtime !== "openclaw") {
    pluginRegistry.agentHarnesses.push({
      pluginId: runtime,
      source: "test",
      harness: harnessFor(route),
    });
  }
  const list = await prepareModelsListResult({
    source: {
      kind: "gateway",
      context: {
        getRuntimeConfig: () => cfg,
        loadGatewayModelCatalogSnapshot: vi.fn(),
        logGateway: { debug: vi.fn() },
      },
    },
    agentId: "main",
    params: { view: "configured", includeDetails: true, includeDefaultModels: false },
    preloadedCatalog: { agentId: "main", config: cfg, snapshot },
    preloadedOnly: true,
    catalogProjector: createModelCatalogDecisions({
      cfg,
      agentId: "main",
      snapshot,
      metadataSnapshot,
      pluginRegistry,
      preparedAuthStore: modelAuthStore({
        [`${provider}:test`]: { type: "api_key", provider, key: "synthetic-test-key" },
      }),
    }),
  });
  const row = list.read().models.find((entry) => entry.provider === provider);
  if (!row?.thinkingLevels) {
    throw new Error(`models.list returned no effort levels for ${ref}`);
  }
  const { thinkingLevels, thinkingDefault } = row;
  const refused: string[] = [];
  for (const thinkingLevel of new Set([
    ...thinkingLevels.map((level) => level.id),
    ...(thinkingDefault ? [thinkingDefault] : []),
  ])) {
    const saved = await withPluginRuntimeRegistryScope(pluginRegistry, () =>
      projectSessionsPatchEntry({
        cfg,
        storeKey: "agent:main:main",
        existingEntry: { sessionId: "session", updatedAt: 1 },
        isLabelInUse: () => false,
        patch: { key: "agent:main:main", model: `${row.provider}/${row.id}`, thinkingLevel },
        loadGatewayModelCatalogSnapshot: async () => snapshot,
      }),
    );
    if (!saved.ok || saved.entry.thinkingLevel !== thinkingLevel) {
      refused.push(thinkingLevel);
    }
  }
  return {
    levels: thinkingLevels.map(({ id: level, fallback }) => (fallback ? `${level}?` : level)),
    labels: Object.fromEntries(
      thinkingLevels.flatMap(({ id: level, label }) => (label === level ? [] : [[level, label]])),
    ),
    thinkingDefault,
    refused,
  };
}

const withFixtureState = (run: (workspace: string) => Promise<void>) =>
  withModelsListState(async ({ workspaceDir }) => await run(workspaceDir), {
    agentEnv: "main",
    env: WITHOUT_OPENAI_ENV_AUTH,
  });

const SWEEP_STRIDE = 73;
const sweepRoutes: Route[] = [
  antigravity,
  { ...antigravity, implicit: true },
  { ...antigravity, implicit: true, ownsLogin: true },
  copilot,
  openai,
  { ...openai, implicit: true },
  legacyCodex,
  { ...antigravity, runtime: "openclaw" },
  { ...openai, runtime: "openclaw" },
];
const reasoningFlags = [{ reasoning: true }, { reasoning: false }, {}];
const configuredFacts: Facts[] = [
  {},
  { compat: { supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] } },
  { compat: { thinkingLevels: ["low", "xhigh"], defaultThinkingLevel: "xhigh" } },
  { compat: { thinkingLevels: ["off"] } },
  { compat: { thinkingRequired: true } },
  { compat: { thinkingLevelLabels: { high: "Thorough", max: "Deep" } } },
  { thinkingLevelMap: { high: null } },
  { thinkingLevelMap: { max: "max", off: null } },
];
const nativeFacts: Facts[] = [
  {},
  { compat: { thinkingLevels: ["high", "max"], defaultThinkingLevel: "high" } },
  { compat: { thinkingLevels: ["off", "low", "high"], defaultThinkingLevel: "high" } },
  { compat: { supportsReasoningEffort: true, supportedReasoningEfforts: ["low", "high", "max"] } },
  { compat: { supportsReasoningEffort: false, supportedReasoningEfforts: ["high"] } },
  { compat: { thinkingLevelLabels: { high: "Native" } } },
  { thinkingLevelMap: { high: null } },
  { thinkingLevelMap: {} },
];
const agentDefaults = [undefined, "xhigh", "off"] as const;

function* sweepCases(): Generator<EffortCase> {
  let index = 0;
  for (const route of sweepRoutes) {
    for (const nativeEntry of [true, false]) {
      for (const nativeVariantFirst of [true, false]) {
        for (const configuredFlag of reasoningFlags) {
          for (const nativeFlag of reasoningFlags) {
            for (const configured of configuredFacts) {
              for (const native of nativeFacts) {
                if (index++ % SWEEP_STRIDE === 0) {
                  yield {
                    route,
                    nativeEntry,
                    nativeVariantFirst,
                    configured: { ...configuredFlag, ...configured },
                    native: { ...nativeFlag, ...native },
                    agentDefault: agentDefaults[index % agentDefaults.length],
                  };
                }
              }
            }
          }
        }
      }
    }
  }
}

it("lists only effort levels and defaults that session patches accept", async () => {
  await withFixtureState(async (workspace) => {
    const disagreements: unknown[] = [];
    for (const input of sweepCases()) {
      const result = await readEffortAtBothEndpoints(workspace, input);
      if (result.refused.length > 0) {
        disagreements.push({ input, result });
      }
    }
    expect(disagreements).toEqual([]);
  });
}, 120_000);

const reasoning = true;
const declaredEfforts = {
  compat: { supportedReasoningEfforts: ["low", "medium", "high", "xhigh"] },
};
const nativeLadder: Facts = {
  reasoning,
  compat: {
    thinkingLevels: ["low", "medium", "high", "xhigh"],
    defaultThinkingLevel: "high",
  },
};
const highMax: Facts = {
  reasoning,
  compat: { thinkingLevels: ["high", "max"], defaultThinkingLevel: "high" },
};
const lowHigh: Facts = {
  reasoning,
  compat: { thinkingLevels: ["low", "high"], defaultThinkingLevel: "high" },
};

it.each<
  EffortCase & {
    name: string;
    levels: string[];
    labels?: Record<string, string>;
    thinkingDefault: string;
  }
>([
  {
    name: "native levels only",
    configured: { reasoning, ...declaredEfforts },
    native: nativeLadder,
    levels: ["low", "medium", "high", "xhigh"],
    thinkingDefault: "high",
  },
  {
    name: "levels only the native row offers",
    configured: { reasoning },
    native: nativeLadder,
    levels: ["low", "medium", "high", "xhigh"],
    thinkingDefault: "high",
  },
  {
    name: "a configured exclusion over native levels",
    configured: { reasoning, ...declaredEfforts, thinkingLevelMap: { high: null } },
    native: nativeLadder,
    levels: ["low", "medium", "xhigh"],
    thinkingDefault: "medium",
  },
  {
    name: "a configured addition the native row lacks",
    configured: { reasoning, ...declaredEfforts, thinkingLevelMap: { max: "max" } },
    native: nativeLadder,
    levels: ["low", "medium", "high", "xhigh"],
    thinkingDefault: "high",
  },
  {
    name: "no native effort metadata",
    configured: lowHigh,
    native: { reasoning },
    levels: ["low", "high"],
    thinkingDefault: "high",
  },
  {
    name: "a native exclusion only",
    configured: lowHigh,
    native: { reasoning, thinkingLevelMap: { high: null } },
    levels: ["low"],
    thinkingDefault: "low",
  },
  {
    name: "an empty native map",
    configured: lowHigh,
    native: { reasoning, thinkingLevelMap: {} },
    levels: ["low", "high"],
    thinkingDefault: "high",
  },
  {
    name: "a configured advanced level beside a native exclusion",
    configured: { reasoning, compat: { thinkingLevels: ["low", "xhigh"] } },
    native: { reasoning, thinkingLevelMap: { high: null } },
    levels: ["low"],
    thinkingDefault: "low",
  },
  {
    name: "a configured label on a native level",
    configured: {
      reasoning,
      compat: { ...declaredEfforts.compat, thinkingLevelLabels: { high: "Thorough" } },
    },
    native: nativeLadder,
    levels: ["low", "medium", "high", "xhigh"],
    labels: { high: "Thorough" },
    thinkingDefault: "high",
  },
  {
    name: "a native label without native levels",
    configured: lowHigh,
    native: { reasoning, compat: { thinkingLevelLabels: { high: "Thorough" } } },
    levels: ["low", "high"],
    labels: { high: "Thorough" },
    thinkingDefault: "high",
  },
  {
    name: "a configured ladder narrower than the native one",
    configured: { reasoning, compat: { thinkingLevels: ["low", "high"] } },
    native: nativeLadder,
    levels: ["low", "high"],
    thinkingDefault: "high",
  },
  {
    name: "a configured ladder with nothing the native row accepts",
    configured: { reasoning, compat: { thinkingLevels: ["low"] } },
    native: highMax,
    levels: ["high", "max"],
    thinkingDefault: "high",
  },
  {
    name: "a native entry and omitted configured reasoning",
    configured: { compat: { thinkingRequired: true } },
    native: highMax,
    nativeEntry: true,
    levels: ["high", "max"],
    thinkingDefault: "high",
  },
  {
    name: "a native entry that cannot reason",
    route: copilot,
    configured: { reasoning, compat: { thinkingLevels: ["off"] } },
    native: {
      reasoning: false,
      compat: { supportsReasoningEffort: false, supportedReasoningEfforts: ["high"] },
    },
    nativeEntry: true,
    levels: ["off"],
    thinkingDefault: "off",
  },
  {
    name: "a configured exclusion of the native default",
    configured: { reasoning, thinkingLevelMap: { high: null } },
    native: {
      reasoning,
      compat: { thinkingLevels: ["off", "low", "high"], defaultThinkingLevel: "high" },
    },
    levels: ["off", "low"],
    thinkingDefault: "low",
  },
  {
    name: "a configured label on a level only the native row offers",
    configured: { reasoning, compat: { thinkingLevelLabels: { max: "Deep" } } },
    native: highMax,
    levels: ["high", "max"],
    labels: { max: "Deep" },
    thinkingDefault: "high",
  },
  {
    name: "an exclusion of the only choice of a model that cannot reason",
    configured: { reasoning: false, thinkingLevelMap: { off: null } },
    native: { reasoning: false },
    levels: ["off"],
    thinkingDefault: "off",
  },
])(
  "projects savable effort levels for $name",
  async ({ name: _name, levels, labels = {}, thinkingDefault, ...input }) => {
    await withFixtureState(async (workspace) => {
      expect(await readEffortAtBothEndpoints(workspace, input)).toEqual({
        levels,
        labels,
        thinkingDefault,
        refused: [],
      });
    });
  },
);

it("reads a legacy native model ID the way session patches do", async () => {
  await withFixtureState(async (workspace) => {
    const { refused } = await readEffortAtBothEndpoints(workspace, {
      route: legacyCodex,
      nativeEntry: true,
      configured: {
        reasoning,
        compat: { thinkingLevels: ["off", "low", "high"], defaultThinkingLevel: "low" },
      },
      native: {
        reasoning,
        compat: {
          supportsReasoningEffort: true,
          supportedReasoningEfforts: ["low", "high", "max"],
        },
      },
    });
    expect(refused).toEqual([]);
  });
});
