import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { describe, expect, it, vi } from "vitest";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../../plugins/provider-hook-runtime.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import {
  createAutoCompactionSettings,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";

const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-execution-phase.test-support.js"),
);

describe("embedded attempt speed fallback", () => {
  it.each([
    [["default", "priority"], true],
    [["default"], false],
    [["default", "priority", "ultrafast"], "ultrafast"],
  ])("sends Ultrafast to a route with tiers %j as %s", async (tiers, expected) => {
    await withOpenClawTestState({ label: "speed-fallback" }, async (testState) => {
      const runtimeHandle: ProviderRuntimePluginHandle = {
        provider: "openai",
        plugin: { id: "openai", label: "OpenAI", auth: [] },
      };
      const model = attachModelProviderRuntimePluginHandle(
        {
          ...testModel,
          provider: "openai",
          id: "speed-fixture",
          api: "openai-responses" as const,
          baseUrl: "https://api.openai.com/v1",
          compat: { supportedServiceTiers: tiers },
        },
        runtimeHandle,
      );
      const fixture = await createFixture({ exerciseTerminalMerges: false });
      Object.assign(fixture.input.attempt, {
        config: {},
        model,
        modelId: model.id,
        provider: model.provider,
        fastMode: "ultrafast",
        resolvedApiKey: "test-key",
        workspaceDir: testState.workspaceDir,
        runtimePlan: {
          auth: { selectedAuthMode: "api_key" },
          transport: {
            resolveExtraParams: (context: { extraParamsOverride: Record<string, unknown> }) => ({
              ...context.extraParamsOverride,
            }),
          },
        },
      });
      const session = fixture.input.prepared.sessionRuntime.agentSession.activeSession;
      bindStreamLlmRuntime(session.agent.streamFn!, defaultLlmRuntime);
      const transport = await prepareEmbeddedAttemptTransport({
        attempt: fixture.input.attempt,
        session,
        settingsManager: createAutoCompactionSettings(),
        providerThinkingLevel: undefined,
        sessionAgentId: "main",
        workspaceDir: testState.workspaceDir,
        workspaceOnly: true,
        agentDir: testState.agentDir(),
        abortSignal: fixture.input.runAbortController.signal,
        getProviderRuntimeHandle: () => runtimeHandle,
        sandboxSessionKey: "agent:main:main",
        codeModeControlsEnabled: false,
        preparedRequesterPolicy: undefined,
        providerPromptState: { state: {}, effectiveContextTokenBudget: 32_768 },
      });
      expect(transport.effectiveExtraParams.fastMode).toBe(expected);
    });
  });
});
