import { SYSTEM_PROMPT_CACHE_BOUNDARY } from "@openclaw/ai/internal/shared";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { toToolDefinitions } from "../../agent-tool-definition-adapter.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import { omitCarriedSnapshots } from "../../runtime-facts-prompt.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { makeProviderModelFixture } from "../../test-helpers/provider-model-fixture.js";
import { NO_RUN_GRANTED_TOOLS, RUN_GRANTED_TOOLS_HEADING } from "../../tool-search-directory.js";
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
  mode: "tools" | "directory" | "direct" = "tools",
  skillsDeferred = false,
) {
  const config = {
    agents: { defaults: { experimental: { localModelLean: false } } },
    tools: {
      codeMode,
      ...(!codeMode && {
        toolSearch: mode === "direct" ? (false as const) : { enabled: true, mode },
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
    ...(codeMode
      ? ["sessions_create"]
      : mode === "direct"
        ? ["read", "write"]
        : ["fixture_allowed", "fixture_denied"]),
    ...(skillsDeferred ? ["skills_search", "skills_read"] : []),
  ].map(createStubTool);
  const surface = runtime.compactTools([
    ...(!codeMode && mode !== "direct"
      ? createToolSearchTools({ config: runtime.config, catalogRef: runtime.toolSearchCatalogRef })
      : []),
    ...sourceTools,
  ]);
  const capabilityToolNames = new Set(sourceTools.map((tool) => tool.name));
  const visibleAllowedToolNames = new Set(surface.tools.map((tool) => tool.name));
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
    visibleAllowedToolNames,
    effectiveTools: surface.tools,
    isRawModelRun: false,
    modelToolsEnabled: true,
    skillsPrompt:
      mode === "direct"
        ? [
            "<available_skills>",
            "  <skill>",
            "    <name>weather</name>",
            "    <description>Check the forecast.</description>",
            "    <location>skills/weather/SKILL.md</location>",
            "  </skill>",
            "</available_skills>",
          ].join("\n")
        : "",
    codeModeActive: codeMode,
    toolSearchDirectoryEnabled: !codeMode && mode !== "direct",
    deferredToolsDirectlyCallable: !codeMode && mode === "directory",
    toolSearchRuntimeConfig: runtime.config,
    toolSearchCatalogRef: runtime.toolSearchCatalogRef,
  });
  return {
    fixture,
    runtime,
    surface,
    sourceTools,
    capabilityToolNames,
    visibleAllowedToolNames,
    attempt,
    prepared,
  };
}

it("keeps explicit task creation discoverable in Code Mode and removes revoked capability guidance", async () => {
  const { runtime, surface, capabilityToolNames, visibleAllowedToolNames, prepared } =
    await promptFixture(true);
  expect(surface.tools.map((tool) => tool.name)).not.toContain("sessions_create");
  expect(prepared.systemPromptText).toContain("`sessions_create`");
  expect(prepared.systemPromptText).not.toContain("## Delegation");

  const restricted = runtime.compactTools([createStubTool("sessions")]);
  capabilityToolNames.clear();
  capabilityToolNames.add("sessions");
  visibleAllowedToolNames.clear();
  for (const tool of restricted.tools) {
    visibleAllowedToolNames.add(tool.name);
  }
  if (!prepared.prepareToolPrompt) {
    throw new Error("Expected tool-capability prompt refresh");
  }
  const refreshPrompt = await prepared.prepareToolPrompt(restricted.tools);
  expect(refreshPrompt(prepared.systemPromptText)).not.toContain("`sessions_create`");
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
  ...[undefined, ["write"], []].map((toolsAllow) => ({ mode: "direct" as const, toolsAllow })),
  ...(["tools", "directory"] as const).flatMap((mode) =>
    [["fixture_allowed"], []].map((toolsAllow) => ({ mode, toolsAllow })),
  ),
])(
  "submits only the current $mode catalog after hook allowlist $toolsAllow",
  async ({ mode, toolsAllow }) => {
    const {
      fixture,
      runtime,
      surface,
      sourceTools,
      capabilityToolNames,
      visibleAllowedToolNames,
      attempt,
      prepared,
    } = await promptFixture(false, mode);
    const { sessionRuntime } = fixture.input.prepared;
    sessionRuntime.state.systemPromptText = prepared.systemPromptText;
    sessionRuntime.agentSession.setActiveSessionSystemPrompt = (prompt) =>
      (sessionRuntime.state.systemPromptText = prompt);
    fixture.input.attempt = attempt;
    fixture.input.prepared.systemPrompt = prepared;
    fixture.input.prepared.toolCatalog.toolSearchRunPlan.capabilityToolNames = capabilityToolNames;
    let activeToolNames = surface.tools.map((tool) => tool.name);
    const definitions = toToolDefinitions(surface.tools);
    const schemas = JSON.stringify(definitions);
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
        visibleAllowedToolNames.clear();
        for (const name of policy.callableToolNames) {
          visibleAllowedToolNames.add(name);
        }
        capabilityToolNames.clear();
        for (const tool of policy.tools) {
          capabilityToolNames.add(tool.name);
        }
      },
    });
    mocks.preparePromptAssembly.mockImplementation(async (input) => {
      const callableToolNames = input.applyPromptBuildToolsAllow(toolsAllow);
      if (mode === "direct") {
        expect(callableToolNames).toEqual(toolsAllow ?? ["read", "write"]);
      } else {
        expect(callableToolNames.includes("fixture_allowed")).toBe(toolsAllow?.length !== 0);
        expect(callableToolNames.includes("fixture_denied")).toBe(toolsAllow === undefined);
      }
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
    if (mode === "direct") {
      expect(prepared.systemPromptText).toContain("read exact `<location>`");
      expect(submittedPrompt.includes("- read: Read files")).toBe(toolsAllow === undefined);
      expect(submittedPrompt.includes("- write: Write files")).toBe(toolsAllow?.length !== 0);
      expect(submittedPrompt.includes("read exact `<location>`")).toBe(toolsAllow === undefined);
      expect(submittedPrompt.includes("skills/weather/SKILL.md")).toBe(toolsAllow === undefined);
      expect(prepared.systemPromptReport?.skills.entries.map(({ name }) => name)).toEqual(
        toolsAllow === undefined ? ["weather"] : [],
      );
      expect(prepared.systemPromptText).toContain(SYSTEM_PROMPT_CACHE_BOUNDARY);
      expect(submittedPrompt.split(SYSTEM_PROMPT_CACHE_BOUNDARY)[0]).toBe(
        prepared.systemPromptText.split(SYSTEM_PROMPT_CACHE_BOUNDARY)[0],
      );
      expect(activeToolNames).toEqual(["read", "write"]);
      expect(JSON.stringify(toToolDefinitions(surface.tools))).toBe(schemas);
      return;
    }
    if (toolsAllow === undefined) {
      expect(submittedPrompt).toBe(prepared.systemPromptText);
      expect(submittedPrompt).toContain("fixture_denied");
    } else {
      expect(runtime.toolSearchCatalogRef?.current?.entries.map((entry) => entry.name)).toEqual(
        toolsAllow,
      );
      expect(submittedPrompt).not.toContain("fixture_denied");
      expect(submittedPrompt).not.toContain("## Workspace permissions");
    }
    expect(submittedPrompt.includes("fixture_allowed")).toBe(toolsAllow?.length !== 0);
    if (toolsAllow?.length === 0) {
      expect(submittedPrompt).not.toContain("### Deferred Tool Schemas");
      expect(submittedPrompt).not.toContain("openclaw.tools.call");
    }
  },
);

it.each([false, true])("retires prior dispatch guidance with Code Mode %s", async (codeMode) => {
  const { prepared } = await promptFixture(codeMode, codeMode ? "tools" : "direct");
  const fragments = prepared.runtimeContextFragments;
  if (!fragments) {
    throw new Error("Expected runtime context fragments after switching tool modes");
  }
  const prior = buildRuntimeContextCustomMessage("ignored", [
    {
      kind: "runtime-instruction",
      text: `${RUN_GRANTED_TOOLS_HEADING}\nUse dispatch_action for knowledge_remember`,
    },
  ]);
  expect(omitCarriedSnapshots([prior])(fragments).map((f) => f.text)).toContain(
    NO_RUN_GRANTED_TOOLS,
  );
  expect(omitCarriedSnapshots([])(fragments).map((f) => f.text)).not.toContain(
    NO_RUN_GRANTED_TOOLS,
  );
});
