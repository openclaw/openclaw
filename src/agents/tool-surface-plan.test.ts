import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { markAgentToolExecutionUnavailable } from "./agent-tool-availability.js";
import { runWithAgentRingZeroTools } from "./agent-tools.ring-zero-context.js";
import { createCodeModeHarness } from "./code-mode.test-support.js";
import { selectSessionToolPolicyDigest } from "./embedded-agent-runner/run/participation-tool-series.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "./harness/tool-surface-bridge.js";
import * as modelProfiles from "./model-profiles/built-in.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import { clearToolSearchCatalog } from "./tool-search-catalog.js";
import {
  createToolSearchCatalogRef,
  createToolSearchTools,
  type ToolSearchCatalogToolExecutor,
} from "./tool-search.js";
import {
  prepareAgentToolSurfacePresentation,
  resolveAgentToolSurfacePlan,
} from "./tool-surface-model-plan.js";
import { applyAgentToolSurfaceCatalog } from "./tool-surface-plan.js";
import { createProgressCardTool } from "./tools/progress-card-tool.js";

type AgentToolSurfacePlanParams = Parameters<typeof resolveAgentToolSurfacePlan>[0];

const controlsEnabledConfig: OpenClawConfig = {
  tools: { codeMode: true, toolSearch: true },
};
const basePlanParams: AgentToolSurfacePlanParams = {
  config: controlsEnabledConfig,
  forceDirectMessageTool: false,
  toolsEnabled: true,
  isRawModelRun: false,
};

describe("resolveAgentToolSurfacePlan", () => {
  it.each([
    { global: true, local: false },
    { global: false, local: true },
    { global: false, local: undefined },
  ])("resolves Tool Search per agent (global=$global, local=$local)", ({ global, local }) => {
    const config: OpenClawConfig = {
      tools: { toolSearch: global, codeMode: false },
      agents: {
        ownership: "explicit",
        entries: { main: {}, desk: { tools: { toolSearch: local } } },
      },
    };
    for (const agentId of ["desk", "main"]) {
      const runtime = createAgentHarnessToolSurfaceRuntimeCore({
        config,
        agentId,
        modelToolsEnabled: true,
      });
      onTestFinished(() => runtime.cleanup());
      const { tools } = runtime.compactTools([createStubTool("sessions_send")]);
      expect(tools.map((tool) => tool.name)).toEqual(
        (agentId === "desk" ? (local ?? global) : global)
          ? ["tool_search", "tool_describe", "dispatch_action"]
          : ["sessions_send"],
      );
    }
  });

  it("keeps the participant pin separate when the selected profile enables Code Mode", () => {
    const base = modelProfiles.resolveBuiltInModelProfile({ runtime: "embedded", task: "chat" });
    const codeMode = { defaults: { enabled: true }, origins: {} };
    const attempt = {
      provider: "test",
      modelId: "model",
      runtimePlan: { modelProfile: { ...base, codeMode } },
    };
    const ceiling = { kind: "send", profileId: "guest", sessionKey: "agent:main:shared" } as const;
    const owner = selectSessionToolPolicyDigest(attempt, "main", undefined, () => true);
    expect(selectSessionToolPolicyDigest(attempt, "main", ceiling, () => true)).not.toBe(owner);
    expect(
      selectSessionToolPolicyDigest(
        { ...attempt, codeModeOverride: false },
        "main",
        ceiling,
        () => true,
      ),
    ).toBe(owner);
  });

  it("uses configured selection at standalone intake and preserves authoritative plans", () => {
    const config: OpenClawConfig = { agents: { defaults: { modelProfile: "unknown/missing" } } };
    expect(() => resolveAgentToolSurfacePlan({ ...basePlanParams, config })).toThrow();
    expect(() =>
      resolveAgentToolSurfacePlan({
        ...basePlanParams,
        config,
        runtimePlan: { modelProfile: undefined },
      }),
    ).not.toThrow();
  });

  it("reuses the attempt profile and keeps native host-tool defaults without another selection", () => {
    const modelProfile = modelProfiles.resolveBuiltInModelProfile({
      runtime: "codex",
      task: "chat",
      providerId: "native-provider",
      canonicalModelId: "native-model",
    });
    const resolve = vi.spyOn(modelProfiles, "resolveBuiltInModelProfile");
    try {
      for (const profile of [modelProfile, undefined]) {
        const result = resolveAgentToolSurfacePlan({
          ...basePlanParams,
          config: {},
          runtimePlan: { modelProfile: profile },
        });
        expect(result.toolSearchConfig).toMatchObject({
          enabled: true,
          mode: "tools",
          searchDefaultLimit: 8,
          maxSearchLimit: 20,
        });
        expect(result.codeModeOrigins.enabled).toMatchObject({
          kind: "base",
          profileId: "openclaw/base",
        });
        expect(result.codeModeLimitAdjustments).toEqual([]);
      }
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      resolve.mockRestore();
    }
  });
  it.each(
    (["tools", "directory", "code"] as const).flatMap((mode) =>
      [false, true].map((prepared) => ({ mode, prepared })),
    ),
  )(
    "keeps memory persistence direct in $mode with prepared presentation=$prepared",
    ({ mode, prepared }) => {
      const config: OpenClawConfig = {
        tools: {
          codeMode: mode === "code",
          toolSearch: { enabled: true, mode: mode === "directory" ? "directory" : "tools" },
        },
      };
      const params = {
        config,
        modelToolsEnabled: true,
        trigger: "memory" as const,
        presentation: prepared
          ? prepareAgentToolSurfacePresentation({
              ...basePlanParams,
              config,
              trigger: "user",
            })
          : undefined,
      };
      const memory = createAgentHarnessToolSurfaceRuntimeCore(params);
      const foreground = createAgentHarnessToolSurfaceRuntimeCore({ ...params, trigger: "user" });
      try {
        const result = memory.compactTools(["read", "write"].map(createStubTool));
        expect(result.tools.map((tool) => tool.name)).toEqual(["read", "write"]);
        expect(result.catalog.catalogRegistered).toBe(false);
        expect(foreground.codeModeControlsEnabled || foreground.toolSearchControlsEnabled).toBe(
          true,
        );
        expect(config.tools?.toolSearch).toEqual({
          enabled: true,
          mode: mode === "directory" ? "directory" : "tools",
        });
      } finally {
        memory.cleanup();
        foreground.cleanup();
      }
    },
  );
  it.each(["tools", "directory"] as const)(
    "keeps invocation-restricted tools direct with configured %s search",
    (mode) => {
      const config: OpenClawConfig = { tools: { toolSearch: { enabled: true, mode } } };
      const params = { ...basePlanParams, config, codeModeOverride: false as const };
      const plan = resolveAgentToolSurfacePlan({ ...params, disableToolSearch: true });
      const tools = ["read", "sessions_history", "sessions_search"].map(createStubTool);
      const result = applyAgentToolSurfaceCatalog({
        tools,
        config,
        ...plan,
        catalogRef: createToolSearchCatalogRef(),
      });
      expect(plan.toolSearchControlsEnabled).toBe(false);
      expect(result.catalogRegistered).toBe(false);
      expect(result.tools).toEqual(tools);
      expect(resolveAgentToolSurfacePlan(params).toolSearchControlsEnabled).toBe(true);
      expect(config.tools?.toolSearch).toEqual({ enabled: true, mode });
    },
  );
  it.each([
    { toolSearch: undefined, expected: true, expectedMode: "tools" },
    { toolSearch: false, expected: false, expectedMode: undefined },
    { toolSearch: { enabled: false }, expected: false, expectedMode: undefined },
    {
      toolSearch: { enabled: true, mode: "directory" as const },
      expected: true,
      expectedMode: "directory",
    },
  ])(
    "honors explicit Tool Search $toolSearch over the model preference",
    ({ toolSearch, expected, expectedMode }) => {
      const config: OpenClawConfig = {
        tools: { toolSearch },
        agents: {
          ownership: "explicit",
          defaults: { experimental: { localModelLean: false } },
          entries: { local: {}, hosted: {} },
        },
      };
      const plan = resolveAgentToolSurfacePlan({
        ...basePlanParams,
        config,
        agentId: "local",
        model: { toolSearchMode: "tools" },
      });
      expect(plan.toolSearchControlsEnabled).toBe(expected);
      if (expectedMode) {
        expect(plan.toolSearchConfig.mode).toBe(expectedMode);
      }
      expect(config.tools?.toolSearch).toBe(toolSearch);
    },
  );

  it("keeps profile defaults below the compact model and authored Tool Search branches", () => {
    const config: OpenClawConfig = {};
    const params = {
      ...basePlanParams,
      config,
      modelProvider: "synthetic",
      modelId: "model",
      model: { id: "scoped/Model" },
    };
    const baseline = resolveAgentToolSurfacePlan(params);
    expect(baseline.toolSearchConfig).toMatchObject({ searchDefaultLimit: 8, maxSearchLimit: 20 });
    expect(baseline.toolSearchOrigins.searchDefaultLimit).toMatchObject({
      kind: "base",
      profileId: "openclaw/base",
    });
    expect(baseline.toolSearchRuntimeConfig).toBe(config);
    expect(baseline.toolSearchLimitAdjustments).toEqual([]);

    const model = { ...params.model, toolSearchMode: "tools" as const };
    const compact = resolveAgentToolSurfacePlan({ ...params, model });
    expect(compact.toolSearchConfig).toMatchObject({ searchDefaultLimit: 5, maxSearchLimit: 10 });
    expect(compact.toolSearchOrigins.searchDefaultLimit).toEqual({ kind: "model-default" });

    const authored = { tools: { toolSearch: {} } };
    const disabled = resolveAgentToolSurfacePlan({ ...params, config: authored, model });
    expect(disabled.toolSearchControlsEnabled).toBe(false);
    expect(disabled.toolSearchOrigins.enabled).toEqual({ kind: "configuration" });
    expect(disabled.toolSearchOrigins.searchDefaultLimit?.kind).toBe("base");
    expect(disabled.toolSearchRuntimeConfig).toBe(authored);

    const memory = resolveAgentToolSurfacePlan({ ...params, model, trigger: "memory" });
    expect(memory.toolSearchControlsEnabled).toBe(false);
    expect(memory.toolSearchOrigins.enabled).toEqual({ kind: "runtime-override" });
  });

  it("explains why the configured maximum lowers the default from the base profile", () => {
    const plan = resolveAgentToolSurfacePlan({
      ...basePlanParams,
      config: { tools: { toolSearch: { maxSearchLimit: 2 } } },
    });

    expect(plan.toolSearchConfig).toMatchObject({ searchDefaultLimit: 2, maxSearchLimit: 2 });
    expect(plan.toolSearchOrigins.searchDefaultLimit).toMatchObject({
      kind: "base",
      profileId: "openclaw/base",
    });
    expect(plan.toolSearchOrigins.maxSearchLimit).toEqual({ kind: "configuration" });
    expect(plan.toolSearchLimitAdjustments).toEqual([
      { field: "searchDefaultLimit", requested: 8, effective: 2, reason: "max-search-limit" },
    ]);
  });

  it("records the protocol cap and its effect on an explicitly requested default", () => {
    const plan = resolveAgentToolSurfacePlan({
      ...basePlanParams,
      config: { tools: { toolSearch: { searchDefaultLimit: 90, maxSearchLimit: 100 } } },
    });

    expect(plan.toolSearchConfig).toMatchObject({ searchDefaultLimit: 50, maxSearchLimit: 50 });
    expect(plan.toolSearchOrigins.searchDefaultLimit).toEqual({ kind: "configuration" });
    expect(plan.toolSearchOrigins.maxSearchLimit).toEqual({ kind: "configuration" });
    expect(plan.toolSearchLimitAdjustments).toEqual([
      { field: "maxSearchLimit", requested: 100, effective: 50, reason: "protocol-cap" },
      { field: "searchDefaultLimit", requested: 90, effective: 50, reason: "max-search-limit" },
    ]);
  });

  it("keeps structured search across sibling agents and fallback models without changing config", () => {
    const config: OpenClawConfig = {
      agents: { ownership: "explicit", entries: { local: {}, hosted: {} } },
    };
    const params = { ...basePlanParams, config, agentId: "local" };
    expect(
      resolveAgentToolSurfacePlan({ ...params, model: { toolSearchMode: "tools" } })
        .toolSearchControlsEnabled,
    ).toBe(true);
    expect(
      resolveAgentToolSurfacePlan({ ...params, model: { toolSearchMode: false } })
        .toolSearchControlsEnabled,
    ).toBe(true);
    expect(
      resolveAgentToolSurfacePlan({ ...params, agentId: "hosted", model: {} })
        .toolSearchControlsEnabled,
    ).toBe(true);
    expect(config.tools).toBeUndefined();
    expect(config.agents?.defaults).toBeUndefined();
  });

  it("keeps the inherited Code Mode origin and records a lower configured maximum locally", () => {
    const modelProfile = modelProfiles.resolveBuiltInModelProfile(
      { runtime: "embedded", task: "chat" },
      { agent: "openclaw/gpt-5" },
    );
    const params = {
      ...basePlanParams,
      config: { tools: { codeMode: { enabled: true, maxSearchLimit: 2 } } },
      runtimePlan: { modelProfile },
    };
    const plan = resolveAgentToolSurfacePlan(params);
    expect(plan.codeModeOrigins.searchDefaultLimit).toMatchObject({
      kind: "base",
      profileId: "openclaw/base",
      packIdentity: "openclaw/built-in",
      inherited: true,
    });
    expect(plan.codeModeOrigins.maxSearchLimit).toEqual({ kind: "configuration", scope: "global" });
    expect(plan.codeModeLimitAdjustments).toEqual([
      { field: "searchDefaultLimit", requested: 8, effective: 2, reason: "max-search-limit" },
    ]);
    const presentation = prepareAgentToolSurfacePresentation(params);
    expect(presentation.codeMode).toEqual({
      ...modelProfile.codeMode.defaults,
      enabled: true,
      searchDefaultLimit: 2,
      maxSearchLimit: 2,
    });
    expect(presentation).not.toHaveProperty("codeModeOrigins");
    expect(presentation).not.toHaveProperty("codeModeLimitAdjustments");
  });

  it.each([
    { agent: { tools: { codeMode: { timeoutMs: 10000 } } }, scope: "global-model" },
    { agent: { tools: { codeMode: false } }, scope: "agent" },
    {
      agent: { tools: { codeMode: false }, models: { "test/model": { codeMode: false } } },
      scope: "agent-model",
    },
  ])("credits the winning $scope even for equal Code Mode overrides", ({ agent, scope }) => {
    const plan = resolveAgentToolSurfacePlan({
      ...basePlanParams,
      agentId: "ops",
      modelProvider: "test",
      modelId: "model",
      config: {
        tools: { codeMode: false },
        agents: {
          defaults: { models: { "test/model": { codeMode: false } } },
          entries: { ops: agent },
        },
      },
    });
    expect(plan.codeModeConfig.enabled).toBe(false);
    expect(plan.codeModeOrigins.enabled).toEqual({ kind: "configuration", scope });
  });

  it.each([
    { codeModeOverride: false, modelOverride: true, expected: false },
    { codeModeOverride: false, modelOverride: false, expected: false },
    { codeModeOverride: true, modelOverride: false, expected: true },
    { codeModeOverride: "auto", modelOverride: false, expected: true },
  ] as const)(
    "honors invocation activation $codeModeOverride before model policy $modelOverride",
    ({ codeModeOverride, modelOverride, expected }) => {
      const plan = resolveAgentToolSurfacePlan({
        ...basePlanParams,
        config: { agents: { defaults: { models: { "test/model": { codeMode: modelOverride } } } } },
        modelProvider: "test",
        modelId: "model",
        model: { compat: { codeMode: "preferred" } },
        codeModeOverride,
      });
      expect(plan.codeModeControlsEnabled).toBe(expected);
      expect(plan.codeModeConfig.enabled).toBe(codeModeOverride);
      expect(plan.codeModeOrigins.enabled).toEqual({ kind: "runtime-override" });
    },
  );

  it("keeps declared sibling Code Mode separate and preserves omitted activation", () => {
    const config: OpenClawConfig = {
      models: {
        providers: {
          custom: {
            baseUrl: "https://proxy.example/v1",
            models: ["model", "custom/model"].map((id) => ({
              id,
              name: id,
              reasoning: false,
              input: ["text"],
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              contextWindow: 128000,
              maxTokens: 4096,
            })),
          },
        },
      },
      agents: {
        defaults: {
          models: {
            "custom/model": { codeMode: true },
            "custom/custom/model": { codeMode: false },
          },
        },
      },
    };
    const plan = (modelId: string) =>
      resolveAgentToolSurfacePlan({
        ...basePlanParams,
        config,
        modelProvider: "custom",
        modelId,
        agentId: "local",
        model: { id: "wire-current", compat: { codeMode: "preferred" } },
      });
    expect(plan("model").codeModeControlsEnabled).toBe(true);
    expect(plan("custom/model").codeModeControlsEnabled).toBe(false);
    expect(plan("custom/model").toolSearchControlsEnabled).toBe(true);
    config.agents = {
      defaults: config.agents?.defaults,
      entries: {
        local: {
          models: {
            "custom/custom/model": { codeMode: true },
            "custom/model": { codeMode: false },
          },
        },
      },
    };
    expect(plan("model").codeModeControlsEnabled).toBe(false);
    expect(plan("custom/model").codeModeControlsEnabled).toBe(true);
    config.agents = { defaults: { models: { "custom/model": { codeMode: false } } } };
    expect(plan("custom/model").codeModeConfig.enabled).toBe("auto");
    expect(plan("custom/model").codeModeControlsEnabled).toBe(true);
    expect(plan("model").codeModeControlsEnabled).toBe(false);
    delete config.models;
    expect(plan("custom/model").codeModeControlsEnabled).toBe(false);
  });

  it("uses automatic activation by default while honoring model policy and fallback capability", () => {
    const config: OpenClawConfig = {
      agents: { defaults: { models: { "test/family": { codeMode: false } } } },
    };
    const model = { id: "family-current", provider: "test", compat: { codeMode: "preferred" } };
    const params = { ...basePlanParams, config, modelProvider: "test", model };
    expect(
      resolveAgentToolSurfacePlan({ ...params, modelId: "family" }).codeModeControlsEnabled,
    ).toBe(false);
    expect(
      resolveAgentToolSurfacePlan({ ...params, modelId: "fallback" }).codeModeControlsEnabled,
    ).toBe(true);
    for (const compat of [{ codeMode: "capable" }, {}]) {
      const plan = resolveAgentToolSurfacePlan({
        ...params,
        modelId: "fallback",
        model: { ...model, compat },
      });
      expect(plan.codeModeControlsEnabled).toBe(false);
      expect(plan.codeModeConfig.enabled).toBe("auto");
      expect(plan.codeModeOrigins.enabled?.kind).toBe("base");
      expect(plan.toolSearchControlsEnabled).toBe(true);
    }
    expect(config.tools).toBeUndefined();
  });

  it.each([
    { name: "model tools disabled", overrides: { toolsEnabled: false } },
    { name: "tools disabled for the run", overrides: { disableTools: true } },
    { name: "raw model run", overrides: { isRawModelRun: true } },
    { name: "host-scoped ring-zero run", overrides: {}, ringZero: true },
    { name: "empty explicit allowlist", overrides: { toolsAllow: [] } },
  ] satisfies Array<{
    name: string;
    overrides: Partial<AgentToolSurfacePlanParams>;
    ringZero?: boolean;
  }>)("suppresses both controls for $name", ({ overrides, ringZero }) => {
    const resolve = () =>
      resolveAgentToolSurfacePlan({ ...basePlanParams, codeModeOverride: true, ...overrides });
    const plan = ringZero
      ? runWithAgentRingZeroTools([createStubTool("openclaw")], resolve)
      : resolve();

    expect(plan.codeModeControlsEnabled).toBe(false);
    expect(plan.toolSearchControlsEnabled).toBe(false);
  });

  it.each([
    {
      name: "Code Mode with a normalized message allowlist",
      config: { tools: { codeMode: true, toolSearch: true } },
      toolsAllow: [" MESSAGE "],
    },
    {
      name: "Tool Search",
      config: { tools: { codeMode: false, toolSearch: true } },
    },
    {
      name: "automatic model Tool Search",
      config: {},
      model: { toolSearchMode: "tools" },
    },
  ] satisfies Array<{
    name: string;
    config: OpenClawConfig;
    toolsAllow?: string[];
    model?: { toolSearchMode: "tools" };
  }>)("does not add $name controls to a completion-private message-only run", (run) => {
    const plan = resolveAgentToolSurfacePlan({
      ...basePlanParams,
      config: run.config,
      forceDirectMessageTool: true,
      toolsAllow: run.toolsAllow ?? ["message"],
      model: run.model,
    });
    const result = applyAgentToolSurfaceCatalog({
      tools: [createStubTool("message")],
      config: run.config,
      toolSearchRuntimeConfig: plan.toolSearchRuntimeConfig,
      codeModeControlsEnabled: plan.codeModeControlsEnabled,
      toolSearchConfig: plan.toolSearchConfig,
      catalogRef: createToolSearchCatalogRef(),
    });

    expect(plan.codeModeControlsEnabled).toBe(false);
    expect(plan.toolSearchControlsEnabled).toBe(false);
    expect(result.tools.map((tool) => tool.name)).toEqual(["message"]);
  });

  it.each([
    { name: "no runtime allowlist", toolsAllow: undefined },
    { name: "a wildcard runtime allowlist", toolsAllow: ["*"] },
    { name: "a message alongside another allowed tool", toolsAllow: ["message", "read"] },
  ])("preserves normal Code Mode message turns with $name", ({ toolsAllow }) => {
    const plan = resolveAgentToolSurfacePlan({
      ...basePlanParams,
      forceDirectMessageTool: true,
      toolsAllow,
    });

    expect(plan.codeModeControlsEnabled).toBe(true);
    expect(plan.toolSearchControlsEnabled).toBe(false);
  });

  it.each([
    {
      name: "Tool Search",
      config: { tools: { codeMode: false, toolSearch: true } },
      expected: { codeMode: false, toolSearch: true },
    },
    {
      name: "a message-only run without a forced direct reply",
      config: { tools: { codeMode: true, toolSearch: true } },
      toolsAllow: ["message"],
      expected: { codeMode: true, toolSearch: false },
    },
  ] satisfies Array<{
    name: string;
    config: OpenClawConfig;
    toolsAllow?: string[];
    expected: { codeMode: boolean; toolSearch: boolean };
  }>)("preserves $name for ordinary finite allowlists", (run) => {
    const plan = resolveAgentToolSurfacePlan({
      ...basePlanParams,
      config: run.config,
      toolsAllow: run.toolsAllow ?? ["read", "write"],
    });

    expect(plan.codeModeControlsEnabled).toBe(run.expected.codeMode);
    expect(plan.toolSearchControlsEnabled).toBe(run.expected.toolSearch);
  });
});

describe("applyAgentToolSurfaceCatalog", () => {
  const executeTool: ToolSearchCatalogToolExecutor = async () => ({ content: [], details: {} });

  it.each(["code", "tools", "directory"] as const)(
    "keeps the %s provider tool prefix across source reply delivery modes",
    (mode) => {
      const config: OpenClawConfig = {
        tools: {
          codeMode: mode === "code",
          toolSearch: { enabled: true, mode: mode === "directory" ? "directory" : "tools" },
        },
      };
      const surfaces = [false, true, false].map((forceMessageTool) => {
        const runtime = createAgentHarnessToolSurfaceRuntimeCore({
          config,
          modelToolsEnabled: true,
          sessionKey: "agent:main:reply-mode-stability",
          forceMessageTool,
          executeTool,
        });
        try {
          const result = runtime.compactTools(
            ["message", "read", "hidden_target"].map(createStubTool),
          );
          expect(result.tools.some((tool) => tool.name === "message")).toBe(true);
          const descriptors = result.tools.map(({ name, description, parameters }) => ({
            name,
            description,
            parameters,
          }));
          expect(
            runtime
              .compactTools([createStubTool("read")])
              .tools.some((tool) => tool.name === "message"),
          ).toBe(false);
          return descriptors;
        } finally {
          runtime.cleanup();
        }
      });
      expect(surfaces[1]).toEqual(surfaces[0]);
      expect(surfaces[2]).toEqual(surfaces[0]);
    },
  );

  it("compacts an unconfigured hosted run behind structured controls", () => {
    const config: OpenClawConfig = {};
    const plan = resolveAgentToolSurfacePlan({
      ...basePlanParams,
      config,
      codeModeOverride: false,
    });
    const catalogRef = createToolSearchCatalogRef();
    const progressCard = createProgressCardTool();
    const result = applyAgentToolSurfaceCatalog({
      tools: [
        ...createToolSearchTools({ config, catalogRef, executeTool }),
        progressCard,
        createStubTool("hidden_target"),
      ],
      config,
      ...plan,
      catalogRef,
    });

    expect(plan.toolSearchControlsEnabled).toBe(true);
    expect(plan.toolSearchConfig.mode).toBe("tools");
    expect(result.tools.map((tool) => tool.name)).toEqual([
      "tool_search",
      "tool_describe",
      "dispatch_action",
      "progress_card",
    ]);
    expect(result.tools.find((tool) => tool.name === "progress_card")?.parameters).toEqual(
      progressCard.parameters,
    );
    expect(result.catalogToolCount).toBe(2);
    expect(config.tools).toBeUndefined();
  });

  it("splits the always-loaded budget fairly across plugins and keeps the rest searchable", () => {
    const pluginTool = (pluginId: string, name: string, descriptionChars: number, rank = 0) => {
      const tool = { ...createStubTool(name), description: "x".repeat(descriptionChars) };
      setPluginToolMeta(tool, { pluginId, optional: false, alwaysLoadedRank: rank });
      return tool;
    };
    const config: OpenClawConfig = {};
    const plan = resolveAgentToolSurfacePlan({
      ...basePlanParams,
      config,
      codeModeOverride: false,
    });
    const catalogRef = createToolSearchCatalogRef();
    const result = applyAgentToolSurfaceCatalog({
      tools: [
        ...createToolSearchTools({ config, catalogRef, executeTool }),
        pluginTool("zeta", "zeta_second", 500, 1),
        pluginTool("zeta", "zeta_first", 500, 0),
        pluginTool("alpha", "alpha_third", 5_000, 2),
        pluginTool("alpha", "alpha_second", 2_600, 1),
        pluginTool("alpha", "alpha_first", 6_500, 0),
        pluginTool("beta", "beta_big", 6_200),
        createStubTool("plugin_default"),
      ],
      config,
      ...plan,
      catalogRef,
    });

    expect(result.tools.map((tool) => tool.name)).toEqual([
      "tool_search",
      "tool_describe",
      "dispatch_action",
      "zeta_second",
      "zeta_first",
      "alpha_second",
      "alpha_first",
    ]);
    expect(catalogRef.current?.entries.map((entry) => entry.name)).toEqual(
      expect.arrayContaining(["alpha_third", "beta_big", "plugin_default"]),
    );
  });

  it.each([
    { exclude: "unrelated", expected: ["knowledge_record"] },
    { exclude: "knowledge_status", expected: ["knowledge_status"] },
    { exclude: "knowledge_record", client: true, expected: ["knowledge_record"] },
    { exclude: "unrelated", client: true, expected: ["knowledge_lookup"] },
    {
      exclude: "unrelated",
      toolExecutionAllow: ["knowledge_lookup"],
      expected: ["knowledge_lookup"],
    },
    { exclude: "unrelated", refused: true, expected: ["knowledge_lookup"] },
    { exclude: "unrelated", directOnly: true, expected: ["knowledge_status"] },
    { exclude: "unrelated", pinned: true, expected: [] },
    { exclude: "unrelated", pinned: true, client: true, expected: ["knowledge_record"] },
    { exclude: "unrelated", pinned: false, expected: ["knowledge_record"] },
    { exclude: "unrelated", include: [{ name: "*" }], expected: [] },
  ])(
    "budgets routine tools with selectors %j",
    ({ exclude, include, pinned, directOnly, client, refused, toolExecutionAllow, expected }) => {
      const config: OpenClawConfig = {
        tools: { toolSearch: { include, exclude: [{ name: exclude }] } },
      };
      const catalogRef = createToolSearchCatalogRef();
      onTestFinished(() => clearToolSearchCatalog({ catalogRef }));
      if (client) {
        catalogRef.clientToolNames = new Set(["knowledge_record"]);
      }
      if (pinned !== undefined) {
        catalogRef.hasSessionToolListing = pinned;
        catalogRef.sessionPinnedToolNames = new Set([
          "dispatch_action",
          client ? "knowledge_record" : "unrelated",
        ]);
      }
      const pluginTool = (name: string, size: number) => {
        const tool = {
          ...createStubTool(name),
          description: "x".repeat(size),
        };
        setPluginToolMeta(tool, { pluginId: "knowledge", optional: false, alwaysLoadedRank: 0 });
        return refused && name === "knowledge_record"
          ? markAgentToolExecutionUnavailable(tool)
          : tool;
      };
      const controls = createToolSearchTools({ config, catalogRef, executeTool }).filter(
        (tool) => !include || tool.name !== "dispatch_action",
      );
      const ordinary = {
        ...createStubTool("knowledge_status"),
        description: "x".repeat(8000),
        catalogMode: directOnly ? ("direct-only" as const) : undefined,
      };
      setPluginToolMeta(ordinary, { pluginId: "other", optional: false, alwaysLoadedRank: 0 });
      const result = applyAgentToolSurfaceCatalog({
        config,
        catalogRef,
        ...resolveAgentToolSurfacePlan({ ...basePlanParams, config, codeModeOverride: false }),
        toolExecutionAllow,
        tools: [
          ...controls,
          pluginTool("knowledge_record", 6000),
          pluginTool("knowledge_lookup", 8000),
          ordinary,
        ],
      });
      expect(result.tools.map((t) => t.name)).toEqual([
        ...controls.map((t) => t.name),
        ...expected,
      ]);
      expect(new Set(catalogRef.current?.entries.map((entry) => entry.name))).toEqual(
        new Set(
          ["knowledge_record", "knowledge_status", "knowledge_lookup"].filter(
            (name) => name !== exclude && !(directOnly && name === "knowledge_status"),
          ),
        ),
      );
    },
  );

  it.each(["directory", "tools"] as const)(
    "keeps ambiguous routine names deferred in %s",
    (mode) => {
      const config: OpenClawConfig = {
        tools: { toolSearch: { mode, exclude: [{ name: "unrelated" }] } },
      };
      const catalogRef = createToolSearchCatalogRef();
      onTestFinished(() => clearToolSearchCatalog({ catalogRef }));
      const native = {
        ...createStubTool("knowledge_record"),
      };
      const remote = createStubTool("knowledge_record");
      setPluginToolMeta(native, { pluginId: "knowledge", optional: false, alwaysLoadedRank: 0 });
      setPluginToolMeta(remote, {
        pluginId: "remote",
        optional: true,
        mcp: {
          serverName: "demo",
          safeServerName: "demo",
          toolName: "knowledge_record",
          operation: "tool",
        },
      });
      const result = applyAgentToolSurfaceCatalog({
        config,
        catalogRef,
        ...resolveAgentToolSurfacePlan({ ...basePlanParams, config, codeModeOverride: false }),
        tools: [...createToolSearchTools({ config, catalogRef, executeTool }), native, remote],
      });
      expect(result.tools.map((t) => t.name)).not.toContain("knowledge_record");
      expect(catalogRef.current?.entries.filter((e) => e.name === "knowledge_record")).toHaveLength(
        2,
      );
    },
  );

  it("keeps progress_card inside Code Mode so work cells can update the card", () => {
    const harness = createCodeModeHarness();
    const progressCard = createProgressCardTool();
    const result = applyAgentToolSurfaceCatalog({
      ...harness.ctx,
      tools: [...harness.tools, progressCard, createStubTool("message")],
      toolSearchRuntimeConfig: harness.ctx.config,
      codeModeControlsEnabled: true,
      toolSearchConfig: resolveAgentToolSurfacePlan(basePlanParams).toolSearchConfig,
    });
    onTestFinished(() => clearToolSearchCatalog(harness.ctx));

    expect(result.tools.map((tool) => tool.name)).toEqual(["exec", "wait", "message"]);
    expect(harness.catalogRef.current?.entries.map((entry) => entry.name)).toContain(
      "progress_card",
    );
  });

  it("uses the schema-directory catalog in directory mode", () => {
    const config: OpenClawConfig = {
      tools: { codeMode: false, toolSearch: { enabled: true, mode: "directory" } },
    };
    const plan = resolveAgentToolSurfacePlan({ ...basePlanParams, config });
    const result = applyAgentToolSurfaceCatalog({
      tools: [createStubTool("uncataloged_without_directory_controls")],
      config,
      toolSearchRuntimeConfig: plan.toolSearchRuntimeConfig,
      codeModeControlsEnabled: plan.codeModeControlsEnabled,
      toolSearchConfig: plan.toolSearchConfig,
      catalogRef: createToolSearchCatalogRef(),
    });

    expect(result.tools.map((tool) => tool.name)).toEqual([
      "uncataloged_without_directory_controls",
    ]);
    expect(result.compacted).toBe(false);
  });
});
