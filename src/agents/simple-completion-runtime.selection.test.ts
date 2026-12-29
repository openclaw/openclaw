import { expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../config/config.js";
import * as manifestNormalization from "../plugins/manifest-model-id-normalization.js";
import * as metadata from "../plugins/plugin-metadata-snapshot.js";
import { createPluginMetadataSnapshotFixture } from "../plugins/plugin-metadata.test-support.js";
import { createCanonicalAgentConfigFixture } from "../test-utils/config-roster.js";
import { withEnvAsync } from "../test-utils/env.js";
import * as agentScope from "./agent-scope.js";
import * as pluginLoadPlan from "./harness/runtime-plugin-load-plan.js";
import * as preparedRuntime from "./prepared-model-runtime.js";
import {
  acquireSimpleCompletionModelForAgent,
  resolveSimpleCompletionSelectionForAgent as resolveSelection,
} from "./simple-completion-runtime.js";
import type { SimpleCompletionModelResolver } from "./simple-completion-scope.js";
import { completionConfig, completionModelDefinition } from "./simple-completion.test-support.js";

type AgentConfig = NonNullable<OpenClawConfig["agents"]>;
function withAgents(defaults: AgentConfig["defaults"], entries?: AgentConfig["entries"]) {
  return { agents: { defaults, entries } };
}
const utilityDefaults = {
  model: "anthropic/claude-opus-4-6",
  utilityModel: "openai/gpt-5.4-mini",
};
function expectRoute(
  cfg: OpenClawConfig,
  provider: string,
  modelId: string,
  params: Partial<Omit<Parameters<typeof resolveSelection>[0], "cfg">> & {
    rawConfig?: boolean;
  } = {},
  profileId?: string,
) {
  const { rawConfig, ...selectionParams } = params;
  expect(
    resolveSelection({
      agentId: "main",
      ...selectionParams,
      cfg: rawConfig ? cfg : createCanonicalAgentConfigFixture(cfg).config,
    }),
  ).toMatchObject({ provider, modelId, ...(profileId ? { profileId } : {}) });
}

it("resolves the acquired directory once and honors standalone directory overrides", async () => {
  const cfg = completionConfig(
    "fixture",
    { baseUrl: "http://localhost", models: [completionModelDefinition({ id: "actual" })] },
    withAgents({ model: "fixture/actual" }, { main: {} }),
  );
  const params = { cfg, agentId: "main", modelRef: "fixture/actual@work" };
  const snapshot = createPluginMetadataSnapshotFixture();
  const stop = new Error("stop at prepared runtime acquisition");
  using directory = vi.spyOn(agentScope, "resolveAgentDir").mockReturnValue("/fixture/agent");
  using workspace = vi.spyOn(agentScope, "resolveAgentWorkspaceDir");
  using pluginScope = vi.spyOn(pluginLoadPlan, "createAgentRuntimeMetadataPluginIdScope");
  using pluginMetadata = vi
    .spyOn(metadata, "resolvePluginMetadataSnapshot")
    .mockReturnValue(snapshot);
  using lease = vi
    .spyOn(preparedRuntime, "acquireAgentRunPreparedModelRuntime")
    .mockRejectedValue(stop);

  await expect(acquireSimpleCompletionModelForAgent(params)).rejects.toBe(stop);
  expect(directory).toHaveBeenCalledExactlyOnceWith(cfg, "main");
  expect(lease.mock.calls[0]?.[0].agentDir).toBe("/fixture/agent");
  expect(workspace).toHaveBeenCalledExactlyOnceWith(cfg, "main");
  expect(pluginScope).toHaveBeenCalledOnce();
  expect(pluginMetadata.mock.calls.filter(([input]) => input.pluginIdScope)).toHaveLength(1);

  expect(
    resolveSelection({ ...params, manifestPlugins: snapshot, agentDir: "  /override  " }),
  ).toMatchObject({
    provider: "fixture",
    modelId: "actual",
    profileId: "work",
    agentDir: "/override",
  });
  expect(resolveSelection({ cfg: {}, agentId: "main", manifestPlugins: snapshot })).toBeNull();
  expect(directory).toHaveBeenCalledTimes(1);
  expect(resolveSelection({ ...params, manifestPlugins: snapshot })?.agentDir).toBe(
    "/fixture/agent",
  );
  expect(directory).toHaveBeenCalledTimes(2);
});

it("reads configured aliases only when the selected model can use them", () => {
  const readAlias = vi.fn(() => "quick");
  const cfg = completionConfig(
    "fixture",
    { baseUrl: "http://localhost", models: [completionModelDefinition({ id: "actual" })] },
    withAgents({
      model: "fixture/actual",
      models: {
        "fixture/actual": {
          get alias() {
            return readAlias();
          },
        },
      },
    }),
  );
  const options = { rawConfig: true, manifestPlugins: [] };
  expectRoute(cfg, "fixture", "actual", { ...options, modelRef: "fixture/actual@work" }, "work");
  expect(readAlias).not.toHaveBeenCalled();
  expectRoute(cfg, "fixture", "actual", { ...options, modelRef: "fixture/quick@work" }, "work");
  expect(readAlias).toHaveBeenCalledTimes(1);
});

it("resolves explicit aliases in the selected agent scope", () => {
  const cfg = withAgents(
    { model: "openai/global-model", models: { "openai/global-model": { alias: "fast" } } },
    { worker: { models: { "anthropic/worker-model": { alias: "fast" } } } },
  );
  expectRoute(cfg, "anthropic", "worker-model", {
    agentId: "worker",
    modelRef: "fast",
    rawConfig: true,
  });
  expectRoute(cfg, "openai", "global-model", { modelRef: "fast", rawConfig: true });
});

it.each([
  ["openrouter/aurora-alpha", false],
  ["openrouter/aurora-alpha@harness-profile", true],
  ["harness-only[context=272k]@harness-profile", true],
] as const)("selects the native completion route for %s ACP=%s", (model, acp) => {
  const cfg = withAgents(
    { model: "anthropic/claude-opus-4-6@native-profile" },
    { ops: { model, ...(acp ? { runtime: { type: "acp" } } : {}) } },
  );
  expectRoute(
    cfg,
    acp ? "anthropic" : "openrouter",
    acp ? "claude-opus-4-6" : "openrouter/aurora-alpha",
    { agentId: "ops" },
    acp ? "native-profile" : undefined,
  );
});

it.each([
  [true, utilityDefaults.utilityModel, "openai", "gpt-5.4-mini"],
  ["required", utilityDefaults.utilityModel, "openai", "gpt-5.4-mini"],
  [false, utilityDefaults.utilityModel, "anthropic", "claude-opus-4-6"],
  [true, "", "anthropic", "claude-opus-4-6"],
] as const)(
  "selects utility mode %s with model %s",
  (useUtilityModel, utilityModel, provider, id) => {
    expectRoute(withAgents({ ...utilityDefaults, utilityModel }), provider, id, {
      useUtilityModel,
    });
  },
);

it.each([
  [undefined, "google", "gemini-3.1-flash-lite"],
  ["openrouter/mistralai/mistral-small", "openrouter", "mistralai/mistral-small"],
])("prefers agent utility routing with override %s", (modelRef, provider, modelId) => {
  const cfg = withAgents(utilityDefaults, {
    ops: { utilityModel: "google/gemini-3.1-flash-lite-preview" },
  });
  expectRoute(cfg, provider, modelId, { agentId: "ops", modelRef, useUtilityModel: true });
});

it.each([
  { label: "disabled", utilityModel: "" },
  { label: "unavailable", utilityModel: undefined },
  { label: "invalid", utilityModel: "/" },
  { label: "invalid override", utilityModel: "fixture/utility", modelRef: "/" },
])(
  "does not prepare the primary when required utility routing is $label",
  async ({ utilityModel, modelRef }) => {
    const cfg = withAgents({ model: "fixture/primary", utilityModel }, { main: {} });
    const params = { cfg, agentId: "main", modelRef, useUtilityModel: "required" as const };
    expect(resolveSelection({ ...params, manifestPlugins: [] })).toBeNull();
    const modelResolver = vi.fn<SimpleCompletionModelResolver>();
    await expect(
      acquireSimpleCompletionModelForAgent({ ...params, modelResolver }),
    ).resolves.toEqual({ error: "No model configured for agent main." });
    expect(modelResolver).not.toHaveBeenCalled();
  },
);

it.each([
  [undefined, "openclaw models set <provider/model>"],
  ["work", "openclaw --profile work models set <provider/model>"],
  ["default", "openclaw --profile default models set <provider/model>"],
])("returns the shared setup guidance for profile %s", async (profile, command) => {
  await withEnvAsync({ OPENCLAW_PROFILE: profile }, async () => {
    await expect(
      acquireSimpleCompletionModelForAgent({ cfg: {}, agentId: "main" }),
    ).resolves.toEqual({
      error: `No model is configured. Choose one in Settings → Models, send \`/model <provider/model>\` in chat, or run \`${command}\`.`,
    });
  });
});

it.each([
  [undefined, "openclaw config set agents.entries.ops.model.primary <provider/model>"],
  [
    "default",
    "openclaw --profile default config set agents.entries.ops.model.primary <provider/model>",
  ],
])("points an unresolved agent model override at that agent (%s)", async (profile, command) => {
  const cfg = withAgents({ model: "fixture/primary" }, { ops: { model: "/" } });
  await withEnvAsync({ OPENCLAW_PROFILE: profile }, async () => {
    await expect(acquireSimpleCompletionModelForAgent({ cfg, agentId: "ops" })).resolves.toEqual({
      error: `Model "/" configured for agent ops could not be resolved. Run \`${command}\` to set that agent's model, or remove \`agents.entries.ops.model\` to use the default.`,
    });
  });
});

it("allows an explicit operation when required utility routing is disabled", () => {
  expectRoute(
    withAgents({ model: "fixture/primary", utilityModel: "" }, { main: {} }),
    "fixture",
    "operation",
    { modelRef: "fixture/operation", useUtilityModel: "required", rawConfig: true },
  );
});

it("resolves alias refs before parsing provider/model", () => {
  const cfg = withAgents({
    model: "fast@work",
    models: { "openrouter/anthropic/claude-sonnet-4-6": { alias: "fast" } },
  });
  expectRoute(cfg, "openrouter", "anthropic/claude-sonnet-4-6", {}, "work");
});

it("selects no route when no model is configured", () => {
  expect(resolveSelection({ agentId: "main", cfg: {} })).toBeNull();
});

it.each([
  { row: "entry", expectedModelId: "middle" },
  { row: "fixture/entry", expectedModelId: "fixture/entry" },
  { row: undefined, expectedModelId: "rival" },
])(
  "acquires fixture/entry@work as $expectedModelId with configured row $row",
  async ({ row, expectedModelId }) => {
    const cfg = completionConfig(
      "fixture",
      {
        api: "openai-completions",
        baseUrl: "http://localhost",
        models: (row ? [row, "rival"] : ["rival"]).map((id) => completionModelDefinition({ id })),
      },
      withAgents({ model: "fixture/primary", models: { "fixture/rival": { alias: "entry" } } }),
    );
    const snapshot = createPluginMetadataSnapshotFixture({
      plugins: [
        {
          id: "fixture",
          providers: ["fixture"],
          modelIdNormalization: {
            providers: { fixture: { aliases: { entry: "middle", middle: "final" } } },
          },
        },
      ],
    });
    using metadataReads = vi
      .spyOn(metadata, "resolvePluginMetadataSnapshot")
      .mockReturnValue(snapshot);
    using policies = vi.spyOn(manifestNormalization, "resolveManifestModelIdNormalizationPolicies");
    const stop = new Error("stop at prepared runtime acquisition");
    using lease = vi
      .spyOn(preparedRuntime, "acquireAgentRunPreparedModelRuntime")
      .mockRejectedValue(stop);
    const assertSelectionAllowed = vi.fn();
    await expect(
      acquireSimpleCompletionModelForAgent({
        cfg,
        agentId: "main",
        agentDir: "/fixture/agent",
        modelRef: "fixture/entry@work",
        assertSelectionAllowed,
      }),
    ).rejects.toBe(stop);
    expect(assertSelectionAllowed).toHaveBeenCalledExactlyOnceWith({
      provider: "fixture",
      modelId: expectedModelId,
      profileId: "work",
      agentDir: "/fixture/agent",
    });
    expect(lease.mock.calls[0]?.[0].runtimePluginSelections).toEqual([
      { provider: "fixture", modelId: expectedModelId, agentId: "main" },
    ]);
    expect(lease.mock.calls[0]?.[1]?.pluginMetadataSnapshot).toBe(snapshot);
    if (row) {
      expect(metadataReads.mock.calls.filter(([input]) => !input.pluginIdScope)).toHaveLength(0);
      expect(policies.mock.calls.filter(([input]) => !input?.plugins)).toHaveLength(0);
    }
  },
);

it("uses the configured provider model when the runtime default is unavailable", () => {
  expectRoute(
    completionConfig("openai", {
      baseUrl: "https://api.openai.com/v1",
      models: [completionModelDefinition({ id: "gpt-5" })],
    }),
    "openai",
    "gpt-5",
  );
});
