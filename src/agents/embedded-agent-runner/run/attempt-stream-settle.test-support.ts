import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import { vi } from "vitest";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
import type { Model } from "../../../llm/types.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../../plugins/provider-hook-runtime.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { createAutoCompactionSettings } from "../../sessions/agent-session-loop-correctness.test-support.js";
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";

const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-execution-phase.test-support.js"),
);

export async function withPreparedEmbeddedAttemptTransport<T>(
  params: {
    label: string;
    model: Model;
    runtimeHandle: ProviderRuntimePluginHandle;
    attemptOverrides?: Record<string, unknown>;
    providerPromptState?: { state: Record<string, unknown>; effectiveContextTokenBudget: number };
  },
  run: (ctx: {
    model: Model;
    session: Awaited<
      ReturnType<typeof createFixture>
    >["input"]["prepared"]["sessionRuntime"]["agentSession"]["activeSession"];
    transport: Awaited<ReturnType<typeof prepareEmbeddedAttemptTransport>>;
    workspaceDir: string;
  }) => Promise<T>,
): Promise<T> {
  return await withOpenClawTestState({ label: params.label }, async (testState) => {
    const model = attachModelProviderRuntimePluginHandle(params.model, params.runtimeHandle);
    const fixture = await createFixture({ exerciseTerminalMerges: false });
    Object.assign(fixture.input.attempt, {
      config: {},
      model,
      modelId: model.id,
      provider: model.provider,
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
      ...params.attemptOverrides,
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
      getProviderRuntimeHandle: () => params.runtimeHandle,
      sandboxSessionKey: "agent:main:main",
      codeModeControlsEnabled: false,
      preparedRequesterPolicy: undefined,
      providerPromptState: params.providerPromptState ?? {
        state: {},
        effectiveContextTokenBudget: 32_768,
      },
    });
    return await run({ model, session, transport, workspaceDir: testState.workspaceDir });
  });
}
