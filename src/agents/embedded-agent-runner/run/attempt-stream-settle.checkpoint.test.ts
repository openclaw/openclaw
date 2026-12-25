import { defaultLlmRuntime } from "@openclaw/ai/internal/runtime";
import {
  createOpenAICompletionsTransportStreamFn,
  type buildOpenAICompletionsParams,
} from "@openclaw/ai/transports";
import { afterEach, expect, it, vi } from "vitest";
import { makeTextToolResult } from "../../../../test/helpers/text-tool-result.js";
import { bindStreamLlmRuntime } from "../../../llm/model-runtime-binding.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../../plugins/hook-runner-global.js";
import { createMockPluginRegistry } from "../../../plugins/hooks.test-helpers.js";
import {
  attachModelProviderRuntimePluginHandle,
  type ProviderRuntimePluginHandle,
} from "../../../plugins/provider-hook-runtime.js";
import { withOpenClawTestState } from "../../../test-utils/openclaw-test-state.js";
import { toToolDefinitions } from "../../agent-tool-definition-adapter.js";
import type { StreamFn } from "../../runtime/index.js";
import {
  createAssistant,
  createAssistantResultStream,
  createAutoCompactionSettings,
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { checkpointText } from "../../sessions/compaction/checkpoint.test-support.js";
import { SessionManager } from "../../sessions/session-manager.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { prepareEmbeddedAttemptTransport } from "./attempt-stream-settle.js";

const { createFixture } = await vi.hoisted(
  async () => await import("./attempt-execution-phase.test-support.js"),
);
registerAgentSessionLoopTestLifecycle();
afterEach(resetGlobalHookRunner);

// The active-session wrapper adds the deferred catalog after the checkpoint is built, so
// the checkpoint must pair against the same catalog the transport serializes.
it.each([
  { surface: "deferred tool", visible: ["read"], deferred: ["web_search"], native: true },
  { surface: "no definitions", visible: [], deferred: ["other"], native: true },
  { surface: "retired tool", visible: ["read"], deferred: ["other"], native: false },
])("pairs the active cold checkpoint against the effective tool catalog: $surface", async (row) => {
  const { visible, deferred, native } = row;
  await withOpenClawTestState({ label: "deferred-checkpoint" }, async (state) => {
    let request: ReturnType<typeof buildOpenAICompletionsParams> | undefined;
    // Capture serialization, then stop at the final request hook.
    const capture = new AbortController();
    const policy = vi.fn((_event: unknown) => {
      capture.abort();
    });
    initializeGlobalHookRunner(
      createMockPluginRegistry([{ hookName: "before_model_request", handler: policy }]),
    );
    const providerStream: StreamFn = async (_, context, options) => {
      const stream = await createOpenAICompletionsTransportStreamFn()(model, context, {
        ...options,
        apiKey: "test-key",
        signal: capture.signal,
        async onPayload(payload, activeModel) {
          request = structuredClone(payload) as ReturnType<typeof buildOpenAICompletionsParams>;
          return options?.onPayload?.(payload, activeModel);
        },
      });
      const response = await stream.result();
      if (!request) {
        throw new Error(response.errorMessage ?? "No request");
      }
      return createAssistantResultStream(createAssistant(model, checkpointText()));
    };
    const handle: ProviderRuntimePluginHandle = {
      provider: testModel.provider,
      plugin: {
        id: testModel.provider,
        label: "Test",
        auth: [],
        createStreamFn: () => providerStream,
      },
    };
    const model = attachModelProviderRuntimePluginHandle(
      {
        ...testModel,
        compat: { supportsDeveloperRole: false },
        api: "openai-completions" as const,
      },
      handle,
    );
    const fixture = await createFixture({ exerciseTerminalMerges: false });
    const attempt = fixture.input.attempt;
    Object.assign(attempt, {
      config: {},
      model,
      modelId: model.id,
      provider: model.provider,
      resolvedApiKey: "test-key",
      workspaceDir: state.workspaceDir,
      runtimePlan: { auth: {}, transport: { resolveExtraParams: () => ({}) } },
    });
    const sessionManager = SessionManager.inMemory();
    await sessionManager.appendMessageAsync({ role: "user", content: "Search", timestamp: 1 });
    await sessionManager.appendMessageAsync(
      createAssistant(
        model,
        [{ type: "toolCall", id: "call_1", name: "web_search", arguments: { query: "x" } }],
        "toolUse",
      ),
    );
    await sessionManager.appendMessageAsync(createAssistant(model, "Screenshot sent."));
    await sessionManager.appendMessageAsync(
      makeTextToolResult("call_1", "web_search", "Real result", false, 4),
    );
    await sessionManager.appendMessageAsync({ role: "user", content: "Continue", timestamp: 5 });
    await sessionManager.appendMessageAsync(createAssistant(model, "Ready."));
    const { session, settingsManager } = await createTestSession({
      model,
      sessionManager,
      settingsManager: createAutoCompactionSettings({ reserveTokens: 1024 }),
      customTools: toToolDefinitions(visible.map(createStubTool)),
    });
    bindStreamLlmRuntime(session.agent.streamFn!, defaultLlmRuntime);
    let catalog = [{ name: "old_tool" }];
    await prepareEmbeddedAttemptTransport({
      attempt,
      session,
      settingsManager,
      providerThinkingLevel: undefined,
      sessionAgentId: "main",
      workspaceDir: state.workspaceDir,
      workspaceOnly: true,
      agentDir: state.agentDir(),
      abortSignal: fixture.input.runAbortController.signal,
      getProviderRuntimeHandle: () => handle,
      sandboxSessionKey: "agent:main:main",
      codeModeControlsEnabled: false,
      preparedRequesterPolicy: undefined,
      getDeferredToolEntries: () => catalog,
      providerPromptState: { state: {}, effectiveContextTokenBudget: 32_768 },
    });
    // The catalog changes after transport setup, as tool search does at run time.
    catalog = deferred.map((name) => ({ name }));
    await session.compact();
    expect(policy).toHaveBeenCalledOnce();
    expect(policy.mock.calls[0]?.[0]).toMatchObject({ requestKind: "compaction" });
    expect(request?.tools?.map((tool) => tool.function.name) ?? []).toEqual(visible);
    const messages = request?.messages.slice(1, -1) ?? [];
    const position = (text: string) =>
      messages.findIndex((message) => JSON.stringify(message).includes(text));
    if (native) {
      expect(messages).toMatchObject([
        { role: "user", content: "Search" },
        { role: "assistant", tool_calls: [{ id: "call_1" }] },
        { role: "tool", tool_call_id: "call_1", content: "Real result" },
        { role: "assistant", content: "Screenshot sent." },
        { role: "user", content: "Continue" },
        { role: "assistant", content: "Ready." },
      ]);
      expect(JSON.stringify(messages)).not.toContain("interrupted");
      return;
    }
    // Quoted replay keeps recorded order and sends no native tool messages.
    expect(JSON.stringify(messages)).not.toContain('"role":"tool"');
    expect(position("name=web_search")).toBeLessThan(position("Screenshot sent."));
    expect(position("Screenshot sent.")).toBeLessThan(position("Real result"));
  });
});
