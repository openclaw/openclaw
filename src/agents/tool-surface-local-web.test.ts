import { afterEach, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { setPluginToolMeta } from "../plugins/tool-metadata.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "./harness/tool-surface-bridge.js";
import { prepareCandidateModelProfile } from "./model-profile-selection.js";
import { createStubTool } from "./test-helpers/agent-tool-stubs.js";
import { filterToolsByPolicy } from "./tool-operation-policy.js";
import { createToolSearchTools } from "./tool-search.js";
import {
  prepareAgentToolSurfacePresentation,
  resolveAgentToolSurfacePlan,
} from "./tool-surface-model-plan.js";

const model = { api: "ollama", toolSearchMode: "tools" as const };
const localTools = ["web_search", "web_fetch", "memory_search", "memory_get"];
const runtimes: ReturnType<typeof createAgentHarnessToolSurfaceRuntimeCore>[] = [];
function createRuntime(
  options: Partial<Parameters<typeof createAgentHarnessToolSurfaceRuntimeCore>[0]> = {},
) {
  const runtime = createAgentHarnessToolSurfaceRuntimeCore({
    model,
    modelToolsEnabled: true,
    ...options,
  });
  runtimes.push(runtime);
  return runtime;
}
afterEach(() => {
  for (const runtime of runtimes.splice(0)) {
    runtime.cleanup();
  }
});

it.each<
  [
    string,
    string,
    "tools" | false | undefined,
    NonNullable<OpenClawConfig["tools"]>["toolSearch"],
    boolean,
  ]
>([
  ["native local Ollama", "ollama", "tools", undefined, true],
  ["known hosted Ollama", "ollama", false, undefined, false],
  ["unclassified native route", "ollama", undefined, undefined, false],
  ["Ollama completions route", "openai-completions", "tools", undefined, false],
  ["another local transport", "openai-responses", "tools", undefined, false],
  ["explicit structured mode", "ollama", "tools", true, false],
  ["explicit object", "ollama", "tools", { enabled: true }, false],
  ["explicit directory", "ollama", "tools", { mode: "directory" }, false],
  ["explicit disable", "ollama", "tools", false, true],
])(
  "exposes web and memory schemas for %s with explicit config taking precedence",
  (_name, api, hint, setting, direct) => {
    const runtime = createRuntime({
      config: { tools: { toolSearch: setting } },
      model: { api, toolSearchMode: hint },
    });
    const surface = runtime.compactTools([...localTools, "hidden_target"].map(createStubTool));
    const names = new Set(surface.tools.map((tool) => tool.name));
    expect(localTools.map((name) => names.has(name))).toEqual(
      localTools.map((name) => direct || (name === "web_search" && setting === undefined)),
    );
    expect(names.has("hidden_target")).toBe(setting === false);
  },
);

it.each([
  { toolSearch: { exclude: [{ name: "kept_target" }] }, webSearch: true },
  { toolSearch: {}, webSearch: false },
])("keeps web_search direct only when exclude adds to $toolSearch", ({ toolSearch, webSearch }) => {
  const surface = createRuntime({
    config: {
      tools: { toolSearch },
      agents: { ownership: "explicit", entries: { desk: { tools: { toolSearch: true } } } },
    },
    agentId: "desk",
    model: { api: "openai-responses", toolSearchMode: "tools" },
  }).compactTools(["web_search", "web_fetch", "kept_target"].map(createStubTool));
  const names = surface.tools.map((tool) => tool.name);
  expect(names).toContain("tool_search");
  expect(names.includes("web_search")).toBe(webSearch);
  expect(names.includes("kept_target")).toBe(webSearch);
  expect(names).not.toContain("web_fetch");
});

it.each([
  { search: "web_search", get: "web_fetch", pluginId: "web-search" },
  { search: "memory_search", get: "memory_get", pluginId: "memory-core" },
])("keeps $search policy and provenance checks", ({ search, get, pluginId }) => {
  const runtime = createRuntime();
  const searchTool = createStubTool(search);
  setPluginToolMeta(searchTool, { pluginId, optional: true });
  const lookalike = createStubTool(get);
  setPluginToolMeta(lookalike, {
    pluginId: "bundle-mcp",
    optional: true,
    mcp: {
      serverName: "fixture",
      safeServerName: "fixture",
      toolName: get,
      operation: "tool",
    },
  });
  const surface = runtime.compactTools([searchTool, lookalike, createStubTool("hidden_target")]);
  expect(surface.tools.map((tool) => tool.name)).toContain(search);
  expect(surface.tools.map((tool) => tool.name)).not.toContain(get);
  const restricted = surface.promptToolPolicy.apply({ toolsAllow: ["hidden_target"] });
  expect(restricted.tools.map((tool) => tool.name)).not.toContain(search);
  expect(restricted.callableToolNames).not.toContain(search);
  expect(
    runtime.compactTools([createStubTool("hidden_target")]).tools.map((tool) => tool.name),
  ).not.toContain(get);
});

it("keeps web and memory tools deferred when Code Mode owns the surface", () => {
  const runtime = createRuntime({
    config: { tools: { codeMode: true } },
  });
  const names = runtime.compactTools(localTools.map(createStubTool)).tools.map((tool) => tool.name);
  expect(names).toEqual(["exec", "wait"]);
});

it("preserves the deferred web and memory tools in prepared worker presentations", () => {
  const runtime = createRuntime({
    presentation: prepareAgentToolSurfacePresentation({
      model,
      toolsEnabled: true,
      isRawModelRun: false,
      forceDirectMessageTool: false,
    }),
  });
  const names = runtime.compactTools(localTools.map(createStubTool)).tools.map((tool) => tool.name);
  expect(names).toEqual(["tool_search", "tool_describe", "dispatch_action"]);
});

function smallModelPlan() {
  const { modelProfile } = prepareCandidateModelProfile({
    runtime: "openclaw",
    provider: "fixture",
    modelId: "unnamed",
    selectedModel: { parameterCount: 596_049_920 },
  });
  return { modelProfile };
}

it("defers optional direct schemas for small models on the host and worker", () => {
  const runtimePlan = smallModelPlan();
  const inputs = {
    runtimePlan,
    model,
    forceDirectMessageTool: false,
    toolsEnabled: true,
    isRawModelRun: false,
  };
  const plan = resolveAgentToolSurfacePlan(inputs);
  expect(plan.toolSearchConfig).toMatchObject({
    enabled: true,
    searchDefaultLimit: 5,
    maxSearchLimit: 10,
  });
  expect(plan.toolSearchOrigins.enabled).toMatchObject({ profileId: "openclaw/small" });
  const presentation = prepareAgentToolSurfacePresentation(inputs);
  const optional = createStubTool("scheduled_plugin");
  setPluginToolMeta(optional, { pluginId: "fixture", optional: true, alwaysLoadedRank: 1 });
  const tools = [...localTools.map(createStubTool), optional, createStubTool("automations")];
  const standard = createRuntime().compactTools(tools);
  expect(standard.tools.map((tool) => tool.name)).toEqual(
    expect.arrayContaining([...localTools, "scheduled_plugin"]),
  );
  for (const runtime of [createRuntime({ runtimePlan }), createRuntime({ presentation })]) {
    const surface = runtime.compactTools(tools);
    expect(surface.tools.map((tool) => tool.name)).toEqual([
      "tool_search",
      "tool_describe",
      "dispatch_action",
    ]);
    expect(surface.promptToolPolicy.apply().callableToolNames).toEqual(
      expect.arrayContaining([...localTools, "scheduled_plugin", "automations"]),
    );
    const restricted = surface.promptToolPolicy.apply({ toolsAllow: ["memory_get"] });
    expect(restricted.callableToolNames).not.toContain("automations");
  }
});

it.each(["host", "worker", "worker with config"])(
  "keeps direct tools reachable without dispatch on the %s",
  (target) => {
    const runtimePlan = smallModelPlan();
    const presentation = prepareAgentToolSurfacePresentation({
      runtimePlan,
      model,
      toolsEnabled: true,
      forceDirectMessageTool: false,
      isRawModelRun: false,
    });
    const runtime = createRuntime(
      target === "host"
        ? { runtimePlan }
        : { presentation, config: target === "worker" ? undefined : {} },
    );
    const controls = createToolSearchTools({ catalogRef: runtime.toolSearchCatalogRef });
    const plugin = createStubTool("ranked_plugin");
    setPluginToolMeta(plugin, { pluginId: "fixture", optional: true, alwaysLoadedRank: 1 });
    const admitted = filterToolsByPolicy(
      [...controls, ...localTools.map(createStubTool), plugin, createStubTool("unavailable")],
      { deny: ["dispatch_action", "unavailable"] },
    );
    const names = runtime.compactTools(admitted).tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining([...localTools, "ranked_plugin"]));
    expect(names).not.toContain("dispatch_action");
    expect(names).not.toContain("unavailable");
  },
);

it.each([true, false])("keeps Lean %s independent of the small catalog", (enabled) => {
  const runtimePlan = smallModelPlan();
  const config = {
    agents: {
      defaults: { experimental: { localModelLean: !enabled } },
      entries: { main: { experimental: { localModelLean: enabled } } },
    },
  };
  const runtime = createRuntime({ runtimePlan, config, agentId: "main" });
  const { promptToolPolicy } = runtime.compactTools(
    ["automations", "memory_get"].map(createStubTool),
  );
  const { callableToolNames } = promptToolPolicy.apply();
  expect(callableToolNames.includes("automations")).toBe(!enabled);
  expect(callableToolNames).toContain("memory_get");
});

it.each([true, false, {}, { searchDefaultLimit: 3, maxSearchLimit: 6 }] as const)(
  "preserves explicit Tool Search %j on a small route",
  (toolSearch) => {
    const inputs = {
      config: { tools: { toolSearch } },
      model,
      forceDirectMessageTool: false,
      toolsEnabled: true,
      isRawModelRun: false,
    };
    expect(
      prepareAgentToolSurfacePresentation({ ...inputs, runtimePlan: smallModelPlan() }),
    ).toEqual(prepareAgentToolSurfacePresentation(inputs));
  },
);

it("keeps explicit Code Mode in charge of a small model", () => {
  const surface = createRuntime({
    runtimePlan: smallModelPlan(),
    config: { tools: { codeMode: true } },
  }).compactTools([...localTools, "automations"].map(createStubTool));
  expect(surface.tools.map((tool) => tool.name)).toEqual(["exec", "wait"]);
});
