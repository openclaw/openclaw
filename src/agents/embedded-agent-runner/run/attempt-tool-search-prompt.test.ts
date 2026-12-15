import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { markAgentToolExecutionUnavailable } from "../../agent-tool-availability.js";
import { toToolDefinitions } from "../../agent-tool-definition-adapter.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import { omitCarriedSnapshots } from "../../runtime-facts-prompt.js";
import { createMcpStubTool, createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { NO_RUN_GRANTED_TOOLS } from "../../tool-search-directory.js";
import { createToolSearchTools } from "../../tool-search.js";
import { runEmbeddedAttemptPromptPhase } from "./attempt-prompt-phase.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { prepareEmbeddedAttemptSystemPrompt } from "./attempt-system-prompt-prepare.js";
import { createEmptyPromptBootstrap } from "./attempt-system-prompt.test-support.js";
import { buildRuntimeContextCustomMessage } from "./runtime-context-prompt.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

const { createFixture, createPromptAssemblyResult, mocks } = await vi.hoisted(
  async () => await import("./attempt-prompt-phase.test-support.js"),
);
vi.mock("../../../plugins/providers.runtime-core.js", () => ({
  createProviderRegistryResolver: () => ({
    isPluginProvidersLoadInFlight: () => {
      throw new Error("Unexpected provider discovery");
    },
    resolvePluginProvidersCore: () => {
      throw new Error("Unexpected provider discovery");
    },
  }),
}));
const { createPromptBuildToolPolicy } = await vi.importActual<
  typeof import("./attempt-prompt-support.js")
>("./attempt-prompt-support.js");

beforeEach(() => Object.values(mocks).forEach((mock) => mock.mockReset()));

async function promptFixture(
  codeMode = false,
  mode: "tools" | "directory" = "tools",
  skillsDeferred = false,
  directMcp = false,
) {
  const config = {
    agents: { defaults: { experimental: { localModelLean: false } } },
    tools: {
      codeMode,
      ...(!codeMode && {
        toolSearch: {
          enabled: true,
          mode,
          ...(directMcp ? { include: [{ source: "openclaw" as const }] } : {}),
        },
      }),
    },
  };
  const fixture = createFixture({ pendingImageCount: 0 });
  const runtime = createAgentHarnessToolSurfaceRuntimeCore({
    config,
    modelToolsEnabled: true,
    executeTool: async () => ({ content: [], details: {} }),
  });
  const admission = prepareSystemAgentRunAdmission(
    config,
    fixture.input.attempt.runId,
    "main",
    codeMode ? "session-create-prompt-test" : "tool-search-prompt-test",
  );
  onTestFinished(() => {
    admission.close();
    runtime.cleanup();
  });
  const sourceTools = [
    ...(codeMode ? ["sessions_create"] : ["fixture_allowed", "fixture_denied"]),
    ...(skillsDeferred ? ["skills_search", "skills_read"] : []),
  ].map(createStubTool);
  const surface = runtime.compactTools([
    ...(!codeMode
      ? createToolSearchTools({ config: runtime.config, catalogRef: runtime.toolSearchCatalogRef })
      : []),
    ...sourceTools,
  ]);
  const capabilityToolNames = new Set(sourceTools.map((tool) => tool.name));
  const attempt = {
    ...fixture.input.attempt,
    admittedRunContext: await admission.admit("embedded"),
    config,
    prompt: codeMode ? "spin up a new task" : "Use the allowed capability.",
    sessionKey: codeMode ? "agent:main:dashboard:task" : "agent:main:prompt-parity",
    promptMode: "full",
    workspaceDir: "/workspace",
    model: makeProviderModelFixture({
      provider: "openai",
      id: "test-model",
      api: "openai-responses",
      baseUrl: "https://api.openai.com/v1",
    }),
  } as EmbeddedRunAttemptParams;
  const prepared = await prepareEmbeddedAttemptSystemPrompt({
    activeContextEngine: undefined,
    attempt,
    bootstrap: createEmptyPromptBootstrap(),
    setup: createAttemptSetupFixture({
      effectiveCwd: "/workspace",
      effectiveWorkspace: "/workspace",
      getProviderRuntimeHandle: () => ({
        provider: attempt.provider,
        modelId: attempt.modelId,
        prepared: true,
      }),
    }),
    capabilityToolNames,
    effectiveTools: surface.tools,
    isRawModelRun: false,
    modelToolsEnabled: true,
    skillsPrompt: "",
    codeModeActive: codeMode,
    toolSearchDirectoryEnabled: !codeMode,
    deferredToolsDirectlyCallable: !codeMode && mode === "directory",
    toolSearchRuntimeConfig: runtime.config,
    toolSearchCatalogRef: runtime.toolSearchCatalogRef,
  });
  return { fixture, runtime, surface, sourceTools, capabilityToolNames, attempt, prepared };
}

it("keeps explicit task creation discoverable in Code Mode and removes revoked capability guidance", async () => {
  const { runtime, surface, capabilityToolNames, prepared } = await promptFixture(true);
  expect(surface.tools.map((tool) => tool.name)).not.toContain("sessions_create");
  expect(prepared.systemPromptText).toContain("`sessions_create`");
  expect(prepared.systemPromptText).not.toContain("## Delegation");

  const restricted = runtime.compactTools([createStubTool("sessions")]);
  capabilityToolNames.clear();
  capabilityToolNames.add("sessions");
  if (!prepared.prepareToolPrompt) {
    throw new Error("Expected tool-capability prompt refresh");
  }
  const refreshPrompt = await prepared.prepareToolPrompt(restricted.tools);
  expect(refreshPrompt(prepared.systemPromptText)).not.toContain("`sessions_create`");
});

it("replaces and restores a run grant when only dispatch reachability changes", async () => {
  const { runtime, sourceTools, prepared, capabilityToolNames } = await promptFixture();
  capabilityToolNames.add("skill_library");
  const { tools } = runtime.compactTools([...sourceTools, createStubTool("skill_library")]);
  const history: unknown[] = [];
  const grants = () => {
    const changes = omitCarriedSnapshots(history)(prepared.runtimeContextFragments ?? [], {
      retireMissing: true,
    });
    history.push(buildRuntimeContextCustomMessage("fixture", changes));
    return changes.map((fragment) => fragment.text).join("\n");
  };
  const granted = (await prepared.prepareToolPrompt!(tools))(prepared.systemPromptText);
  expect(grants()).toContain("- skill_library (core)");
  const hidden = (
    await prepared.prepareToolPrompt!(tools.filter((tool) => tool.name !== "dispatch_action"))
  )(granted);
  expect(grants()).toContain(NO_RUN_GRANTED_TOOLS);
  (await prepared.prepareToolPrompt!(tools))(hidden);
  expect(grants()).toContain("- skill_library (core)");
});

it("drops only the exact-ID grant when directory dispatch is refused", async () => {
  const { runtime, prepared, capabilityToolNames } = await promptFixture(false, "directory");
  const foreign = createMcpStubTool("remote", "lookup");
  foreign.name = "skill_library";
  const grants = ["skill_library", "suggest_task"];
  for (const name of grants) {
    capabilityToolNames.add(name);
  }
  const { tools } = runtime.compactTools([...grants.map(createStubTool), foreign]);
  const snapshot = () =>
    prepared.runtimeContextFragments?.map((fragment) => fragment.text).join("\n");
  const initial = (await prepared.prepareToolPrompt!(tools))(prepared.systemPromptText);
  expect(snapshot()).toContain("openclaw:core:skill_library");
  expect(initial).not.toContain("openclaw:core:skill_library");
  (await prepared.prepareToolPrompt!(tools.filter((tool) => tool.name !== "dispatch_action")))(
    initial,
  );
  expect(snapshot()).not.toContain("skill_library");
  expect(snapshot()).toContain("suggest_task");
});

it("does not recommend a deferred skill through a refused dispatcher", async () => {
  const { surface, prepared } = await promptFixture(false, "tools", true);
  const original = prepared.systemPromptText;
  expect(original).toContain('"id":"skills_read"');
  const restricted = surface.tools.map((tool) =>
    tool.name === "dispatch_action" ? markAgentToolExecutionUnavailable({ ...tool }) : tool,
  );
  const hidden = (await prepared.prepareToolPrompt!(restricted))(original);
  expect(hidden).not.toContain("skills_read");
  expect(prepared.promptCapabilities?.has("skills_read")).toBe(false);
  expect(hidden).not.toContain("Call dispatch_action");
  expect((await prepared.prepareToolPrompt!(surface.tools))(hidden)).toBe(original);
  expect(prepared.promptCapabilities?.has("skills_read")).toBe(true);
});

it.each(["tools", "directory"] as const)(
  "reports only reachable hook capabilities without rendering another %s catalog",
  async (mode) => {
    const { runtime, surface, sourceTools } = await promptFixture(false, mode);
    const tools = surface.tools.map((tool) =>
      tool.name === "tool_search" ? tool : markAgentToolExecutionUnavailable(tool),
    );
    const definitions = toToolDefinitions(tools);
    const policy = createPromptBuildToolPolicy({
      session: {
        getActiveToolNames: () => tools.map((tool) => tool.name),
        getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
        setActiveToolsByName: () => {},
      },
      effectiveTools: tools,
      uncompactedEffectiveTools: sourceTools,
      tools: sourceTools,
      catalogRef: runtime.toolSearchCatalogRef,
      codeModeControlsEnabled: false,
      deferredToolsDirectlyCallable: mode === "directory",
    });
    expect(policy.apply(undefined).callableToolNames.includes("fixture_allowed")).toBe(
      mode === "directory",
    );
  },
);

it.each([false, true])(
  "uses exact native skill IDs when MCP names collide (direct MCP: %s)",
  async (directMcp) => {
    const { runtime, prepared, sourceTools } = await promptFixture(false, "tools", true, directMcp);
    const names = ["skills_read", "skills_search"];
    const lookalikes = names.map((name) => {
      const foreign = createMcpStubTool("remote", name);
      foreign.name = name;
      return foreign;
    });
    const surface = runtime.compactTools([...sourceTools, ...lookalikes]);
    expect(surface.tools.some((tool) => tool.name === "skills_read")).toBe(directMcp);
    const refresh = await prepared.prepareToolPrompt!(surface.tools);
    const prompt = refresh(prepared.systemPromptText);
    for (const name of names) {
      expect(prompt).toContain(`"id":"openclaw:core:${name}"`);
    }
    const restricted = await prepared.prepareToolPrompt!(
      surface.tools.filter((tool) => tool.name !== "dispatch_action"),
    );
    expect(restricted(prompt)).not.toContain("## Skills");
  },
);

it.each(["read", "sessions_spawn", "message"])(
  "does not recommend an ambiguous deferred %s by name",
  async (name) => {
    const { runtime, capabilityToolNames, prepared } = await promptFixture(false, "directory");
    const foreign = createMcpStubTool("remote", "lookup");
    foreign.name = name;
    const surface = runtime.compactTools([createStubTool(name), foreign]);
    capabilityToolNames.add(name);
    expect(surface.tools.some((tool) => tool.name === name)).toBe(false);
    const routed = (await prepared.prepareToolPrompt!(surface.tools))(prepared.systemPromptText);
    expect(routed).toContain(`use \`dispatch_action\` with \`id\` "openclaw:core:${name}"`);
    expect(prepared.promptCapabilities?.has(name)).toBe(true);
    const refresh = await prepared.prepareToolPrompt!(
      surface.tools.filter((tool) => tool.name !== "dispatch_action"),
    );
    expect(refresh(routed)).not.toContain(`openclaw:core:${name}`);
    expect(prepared.promptCapabilities?.has(name)).toBe(false);
  },
);

it("keeps direct directory calls when discovery controls are refused", async () => {
  const { surface, prepared } = await promptFixture(false, "directory", true);
  const restricted = surface.tools.map((tool) => markAgentToolExecutionUnavailable({ ...tool }));
  const prompt = (await prepared.prepareToolPrompt!(restricted))(prepared.systemPromptText);
  expect(prompt).toContain("Call a unique name directly.");
  expect(prompt).toContain("`skills_read`");
  expect(prompt).not.toMatch(/dispatch_action|tool_describe|tool_search/);
});

it.each(["tools", "directory"] as const)(
  "guides deferred skill access through the callable %s surface",
  async (mode) => {
    const { surface, prepared } = await promptFixture(false, mode, true);
    expect(surface.tools.map((tool) => tool.name)).not.toContain("skills_read");
    if (mode === "tools") {
      expect(prepared.systemPromptText).toContain(
        '`{"id":"skills_read","args":{"name":"<name>"}}`',
      );
      expect(prepared.systemPromptText).toContain(
        '`{"id":"skills_search","args":{"query":"<query>"}}`',
      );
      expect(prepared.systemPromptText).toContain("`dispatch_action`");
    } else {
      expect(prepared.systemPromptText).toContain("`skills_read`");
      expect(prepared.systemPromptText).not.toContain("`dispatch_action`");
    }
  },
);

it.each([
  { mode: "tools" as const, toolsAllow: undefined },
  ...(["tools", "directory"] as const).flatMap((mode) =>
    [["fixture_allowed"], []].map((toolsAllow) => ({ mode, toolsAllow })),
  ),
])(
  "submits only the current $mode catalog after hook allowlist $toolsAllow",
  async ({ mode, toolsAllow }) => {
    const { fixture, runtime, surface, sourceTools, capabilityToolNames, attempt, prepared } =
      await promptFixture(false, mode);
    const { sessionRuntime } = fixture.input.prepared;
    sessionRuntime.state.systemPromptText = prepared.systemPromptText;
    sessionRuntime.agentSession.setActiveSessionSystemPrompt = (prompt) =>
      (sessionRuntime.state.systemPromptText = prompt);
    fixture.input.attempt = attempt;
    fixture.input.prepared.systemPrompt = prepared;
    fixture.input.prepared.toolCatalog.toolSearchRunPlan.capabilityToolNames = capabilityToolNames;
    let activeToolNames = surface.tools.map((tool) => tool.name);
    const definitions = toToolDefinitions(surface.tools);
    fixture.input.prepared.promptToolPolicy = createPromptBuildToolPolicy({
      session: {
        getActiveToolNames: () => activeToolNames,
        getToolDefinition: (name) => definitions.find((tool) => tool.name === name),
        setActiveToolsByName: (names) => {
          activeToolNames = names;
        },
      },
      effectiveTools: surface.tools,
      uncompactedEffectiveTools: sourceTools,
      tools: sourceTools,
      catalogRef: runtime.toolSearchCatalogRef,
      codeModeControlsEnabled: false,
      onApplied: (policy) => {
        capabilityToolNames.clear();
        for (const tool of policy.tools) {
          capabilityToolNames.add(tool.name);
        }
      },
    });
    mocks.preparePromptAssembly.mockImplementation(async (input) => {
      const callableToolNames = input.applyPromptBuildToolsAllow(toolsAllow);
      expect(callableToolNames.includes("fixture_allowed")).toBe(toolsAllow?.length !== 0);
      expect(callableToolNames.includes("fixture_denied")).toBe(toolsAllow === undefined);
      if (input.prepareSystemPrompt) {
        input.setActiveSessionSystemPrompt(
          await input.prepareSystemPrompt(sessionRuntime.state.systemPromptText),
        );
      }
      return createPromptAssemblyResult(input);
    });
    let submittedPrompt = "";
    mocks.submitPrompt.mockImplementation(async () => {
      submittedPrompt = sessionRuntime.state.systemPromptText;
    });
    await runEmbeddedAttemptPromptPhase(fixture.input, fixture.promptState);
    expect(fixture.readState().promptError).toBeNull();
    expect(submittedPrompt).not.toBe("");
    if (toolsAllow === undefined) {
      expect(submittedPrompt).toBe(prepared.systemPromptText);
      expect(submittedPrompt).toContain("fixture_denied");
    } else {
      expect(runtime.toolSearchCatalogRef?.current?.entries.map((entry) => entry.name)).toEqual(
        toolsAllow,
      );
      expect(submittedPrompt).not.toContain("fixture_denied");
      expect(submittedPrompt).not.toContain("## Permission change");
    }
    expect(submittedPrompt.includes("fixture_allowed")).toBe(toolsAllow?.length !== 0);
    if (toolsAllow?.length === 0) {
      expect(submittedPrompt).not.toContain("### Deferred Tool Schemas");
      expect(submittedPrompt).not.toContain("openclaw.tools.call");
    }
  },
);
