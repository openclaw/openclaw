import { expect, test, vi } from "vitest";
import { buildPreparedModelCatalogSnapshot } from "../agents/model-catalog.js";
import type { ModelCatalogEntry } from "../agents/model-catalog.types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import * as providerRuntime from "../plugins/provider-runtime.runtime.js";
import { projectSessionPatchResult } from "./session-utils-model.js";
import { projectSessionsPatchEntry } from "./sessions-patch.js";
import {
  MAIN_SESSION_KEY,
  expectPatchError,
  expectPatchOk,
  mainStoreEntry,
} from "./sessions-patch.test-support.js";

test("an effort selection keeps the context window offered by its validator", async () => {
  const variant = (
    host: string,
    id: string,
    contextWindow: number,
    effort: string,
  ): ModelCatalogEntry => ({
    provider: "demo",
    id: "x",
    name: "X",
    api: "openai-completions",
    baseUrl: `https://${host}.invalid/v1`,
    reasoning: true,
    compat: { thinkingLevels: [effort] },
    contextWindows: [{ id, label: id, contextWindow }],
    contextWindowDefault: id,
  });
  const first = variant("other", "200k", 200_000, "max");
  const configured = variant("demo", "1m", 1_000_000, "low");
  const snapshot = { entries: [configured], routeVariants: [first, configured] };
  const cfg: OpenClawConfig = {
    agents: { defaults: { model: "demo/x" } },
    models: {
      providers: {
        demo: { api: "openai-completions", baseUrl: "https://demo.invalid/v1/", models: [] },
      },
    },
  };
  const patch = (contextWindow: string) =>
    projectSessionsPatchEntry({
      cfg,
      storeKey: MAIN_SESSION_KEY,
      existingEntry: mainStoreEntry({})[MAIN_SESSION_KEY],
      isLabelInUse: () => false,
      preparedAgentRuntime: "openclaw",
      patch: { key: MAIN_SESSION_KEY, contextWindow, thinkingLevel: "low" },
      loadGatewayModelCatalogSnapshot: async () => snapshot,
    });
  const entry = expectPatchOk(await patch("200k"));
  expectPatchError(await patch("1m"), 'contextWindow "1m" is not supported');
  const { resolved } = projectSessionPatchResult({
    cfg,
    canonicalKey: MAIN_SESSION_KEY,
    entry: { ...entry, agentRuntimeOverride: "openclaw" },
    preparedAcpMeta: null,
    modelCatalog: snapshot.entries,
    modelCatalogRouteVariants: snapshot.routeVariants,
    storePath: "/unused/sessions.json",
    targetAgentId: "main",
  });
  expect(resolved?.thinkingLevel).toBe("low");
  expect(resolved?.contextWindow).toBe("200k");
  expect(resolved?.contextWindows?.map((option) => option.id)).toEqual(["200k"]);
});

test("keeps an unpinned registry route's effort when a proxy template augments it", async () => {
  const cfg = { agents: { defaults: { model: "demo/x" } } };
  const target: ModelCatalogEntry = {
    provider: "demo",
    id: "x",
    name: "X",
    api: "openai-responses",
    baseUrl: "https://demo.invalid/v1",
    reasoning: true,
    compat: { thinkingLevels: ["high"] },
  };
  const template = {
    ...target,
    id: "y",
    baseUrl: "https://proxy.invalid/v1",
    compat: { thinkingLevels: ["low"] },
  };
  using augment = vi.spyOn(providerRuntime, "augmentModelCatalogWithProviderPlugins");
  augment.mockResolvedValue([{ ...template, id: target.id }]);
  const snapshot = await buildPreparedModelCatalogSnapshot({
    config: cfg,
    agentDir: "/unused",
    authCredentials: {},
    metadataSnapshot: createPluginMetadataSnapshotFixture(),
    models: [target, template],
    providerOutcomes: [{ provider: "demo", status: "ready", modelOrder: ["x", "y"] }],
  });
  expect(snapshot.entries.find(({ id }) => id === "x")).toMatchObject({
    baseUrl: template.baseUrl,
    compat: template.compat,
  });
  const entry = expectPatchOk(
    await projectSessionsPatchEntry({
      cfg,
      storeKey: MAIN_SESSION_KEY,
      existingEntry: mainStoreEntry({})[MAIN_SESSION_KEY],
      isLabelInUse: () => false,
      preparedAgentRuntime: "openclaw",
      patch: { key: MAIN_SESSION_KEY, thinkingLevel: "high" },
      loadGatewayModelCatalogSnapshot: async () => snapshot,
    }),
  );
  const { resolved } = projectSessionPatchResult({
    cfg,
    canonicalKey: MAIN_SESSION_KEY,
    entry: { ...entry, agentRuntimeOverride: "openclaw" },
    preparedAcpMeta: null,
    modelCatalog: snapshot.entries,
    modelCatalogRouteVariants: snapshot.routeVariants,
    storePath: "/unused/sessions.json",
    targetAgentId: "main",
  });
  expect(resolved?.thinkingLevel).toBe("high");
  expect(resolved?.thinkingLevels?.map(({ id }) => id)).toEqual(["high", "ultra"]);
});

test.each([
  { api: "openai-completions", baseUrl: "https://other.invalid/v1" },
  { api: "openai-responses", baseUrl: "https://demo.invalid/v1" },
  { api: "anthropic-messages", baseUrl: "https://demo.invalid" },
])(
  "validates effort against the configured endpoint instead of $api at $baseUrl",
  async (other) => {
    const model = { id: "x", name: "X", reasoning: true };
    const api = other.api === "anthropic-messages" ? "anthropic-messages" : "openai-completions";
    const cfg: OpenClawConfig = {
      agents: { defaults: { model: "demo/x" } },
      models: {
        providers: {
          demo: {
            api,
            baseUrl: other.baseUrl,
            models: [
              {
                ...model,
                api,
                baseUrl: "https://demo.invalid/v1",
                input: ["text"],
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
                contextWindow: 8192,
                maxTokens: 1024,
                compat: { thinkingLevels: ["low"] },
              },
            ],
          },
        },
      },
    };
    const snapshot = await buildPreparedModelCatalogSnapshot({
      config: cfg,
      agentDir: "/unused",
      authCredentials: {},
      metadataSnapshot: createPluginMetadataSnapshotFixture(),
      includeProviderPluginAugmentation: false,
      models: [
        {
          ...model,
          provider: "demo",
          ...other,
          compat: { thinkingLevels: ["max"] },
        },
      ],
    });
    expect(snapshot.routeVariants).toHaveLength(2);
    const patch = (thinkingLevel: string) =>
      projectSessionsPatchEntry({
        cfg,
        storeKey: MAIN_SESSION_KEY,
        existingEntry: mainStoreEntry({})[MAIN_SESSION_KEY],
        isLabelInUse: () => false,
        preparedAgentRuntime: "openclaw",
        patch: { key: MAIN_SESSION_KEY, model: "demo/x", thinkingLevel },
        loadGatewayModelCatalogSnapshot: async () => snapshot,
      });
    const low = await patch("low");
    const max = await patch("max");
    const entry = expectPatchOk(low);
    expect(entry.thinkingLevel).toBe("low");
    const response = projectSessionPatchResult({
      cfg,
      canonicalKey: MAIN_SESSION_KEY,
      entry: { ...entry, agentRuntimeOverride: "openclaw" },
      preparedAcpMeta: null,
      modelCatalog: snapshot.entries,
      modelCatalogRouteVariants: snapshot.routeVariants,
      storePath: "/unused/sessions.json",
      targetAgentId: "main",
    });
    expect(response.resolved?.thinkingLevel).toBe("low");
    const levels = response.resolved?.thinkingLevels?.map((level) => level.id);
    expect(levels).toContain("low");
    expect(levels).not.toContain("max");
    expectPatchError(max, 'thinkingLevel "max" is not supported');
  },
);

test.each([
  {
    level: "max",
    logical: { compat: { supportedReasoningEfforts: ["high"] } },
    route: { compat: { supportedReasoningEfforts: ["max"] } },
    accepted: true,
  },
  {
    level: "max",
    logical: { compat: { supportedReasoningEfforts: ["max"] } },
    route: { compat: { supportedReasoningEfforts: ["high"] } },
    accepted: false,
  },
  { level: "low", logical: { reasoning: false }, route: { reasoning: true }, accepted: false },
  { level: "low", logical: { reasoning: true }, route: { reasoning: false }, accepted: true },
])(
  "validates $level against the selected runtime route (accepted=$accepted)",
  async ({ level, logical, route, accepted }) => {
    const entry: ModelCatalogEntry = {
      provider: "runtime-fixture",
      id: "reasoner",
      name: "Reasoner",
      reasoning: true,
      ...logical,
    };
    const result = await projectSessionsPatchEntry({
      cfg: { agents: { defaults: { model: "runtime-fixture/reasoner" } } },
      storeKey: MAIN_SESSION_KEY,
      existingEntry: mainStoreEntry({})[MAIN_SESSION_KEY],
      isLabelInUse: () => false,
      preparedAgentRuntime: "fixture-native",
      patch: { key: MAIN_SESSION_KEY, thinkingLevel: level },
      loadGatewayModelCatalogSnapshot: async () => ({
        entries: [entry],
        routeVariants: [entry, { ...entry, nativeRuntime: "fixture-native", ...route }],
      }),
    });

    if (accepted) {
      expect(expectPatchOk(result).thinkingLevel).toBe(level);
    } else {
      expectPatchError(result, `thinkingLevel "${level}" is not supported`);
    }
  },
);
