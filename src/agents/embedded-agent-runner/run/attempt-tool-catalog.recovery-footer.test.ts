// An in-turn compaction points at the session tools even when Code Mode defers them to its catalog.
import { expect, it, onTestFinished } from "vitest";
import { toToolDefinitions } from "../../agent-tool-definition-adapter.js";
import { resolveConversationCapabilityProfile } from "../../conversation-capability-profile.js";
import { createAgentHarnessToolSurfaceRuntimeCore } from "../../harness/tool-surface-bridge.js";
import {
  createAssistant,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { agentSessionRunWarmCompaction } from "../../sessions/agent-session-types.js";
import { checkpointText } from "../../sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { SettingsManager } from "../../sessions/settings-manager.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { createAttemptSetupFixture } from "./attempt-setup.test-support.js";
import { prepareEmbeddedAttemptToolCatalog } from "./attempt-tool-catalog.js";

type CatalogInput = Parameters<typeof prepareEmbeddedAttemptToolCatalog>[0];

registerAgentSessionLoopTestLifecycle();

it("renders the recovery footer when Code Mode defers the session tools", async () => {
  const config = {
    agents: { entries: { main: {} } },
    tools: { codeMode: true, toolSearch: false },
  };
  const sessionKey = "agent:main:recovery-footer";
  const surface = createAgentHarnessToolSurfaceRuntimeCore({
    config,
    agentId: "main",
    sessionKey,
    modelToolsEnabled: true,
  });
  onTestFinished(surface.cleanup);
  const abort = new AbortController();
  onTestFinished(() => abort.abort());
  const tools = ["read", "sessions_search", "sessions_history"].map(createStubTool);
  const catalog = await prepareEmbeddedAttemptToolCatalog({
    attempt: {
      config,
      model: testModel,
      provider: testModel.provider,
      modelId: testModel.id,
      sessionId: "recovery-footer",
      sessionKey,
      runId: "recovery-footer",
    } as unknown as CatalogInput["attempt"],
    setup: createAttemptSetupFixture({ sandbox: null }),
    preparedToolBase: {
      toolSurfaceRuntime: surface,
      toolsEnabled: true,
      toolAbortSignal: abort.signal,
      codeModeControlsEnabledForRun: surface.codeModeControlsEnabled,
      codeModeSkills: [],
      toolSearchControlsEnabledForRun: surface.toolSearchControlsEnabled,
      toolSearchConfig: surface.plan.toolSearchConfig,
      localModelLeanPreserveToolNames: [],
      runtimeCapabilityProfile: resolveConversationCapabilityProfile({ config, agentId: "main" }),
    } as unknown as CatalogInput["preparedToolBase"],
    bundleTools: { clientTools: [], uncompactedEffectiveTools: tools },
    abortSignal: abort.signal,
    executeCodeModeTool: async () => ({ content: [], details: {} }),
  });
  // Precondition: the session tools are callable only through the catalog.
  const visible = catalog.effectiveTools.map((tool) => tool.name);
  expect(visible).not.toContain("sessions_search");
  expect(surface.toolSearchCatalogRef?.current?.entries.map((entry) => entry.name)).toContain(
    "sessions_search",
  );

  const model = { ...testModel, contextWindow: 4_096, maxTokens: 512 };
  const sessionManager = SessionManager.inMemory();
  for (const [index, turn] of ["old", "latest"].entries()) {
    await sessionManager.appendMessageAsync({
      role: "user",
      content: `${turn} prompt`,
      timestamp: index * 2,
    });
    await sessionManager.appendMessageAsync({
      ...createAssistant(model, `${turn} answer`),
      timestamp: index * 2 + 1,
    });
  }
  // The embedded attempt creates its session with the run plan's capability names.
  const { session } = await createTestSession({
    model,
    sessionManager,
    customTools: toToolDefinitions(catalog.effectiveTools),
    callableToolNames: catalog.toolSearchRunPlan.capabilityToolNames,
    settingsManager: SettingsManager.inMemory({
      compaction: { enabled: true, reserveTokens: 1_024, keepRecentTokens: 1 },
      retry: { enabled: false },
    }),
  });
  expect(session.getActiveToolNames()).toEqual(visible);

  // The request boundary's warm compaction: the next request plus the checkpoint instruction.
  const compacted = await session[agentSessionRunWarmCompaction](
    async () => createAssistant(model, checkpointText({ Goal: "Finish the latest prompt." })),
    { timeoutMs: 10_000 },
  );

  expect(compacted?.result.summary).toContain(
    'use the `sessions_search` tool (`sessionKey: "current"`)',
  );
});
