import { appendExactAssistantMessageToSessionTranscript } from "../../config/sessions/transcript.js";
import { getGlobalHookRunner } from "../../plugins/hook-runner-global.js";
import type { AdmittedRunOperatorAuthority } from "../admitted-run-context.js";
import { prepareAgentRunTerminalReply } from "../agent-run-terminal-reply.js";
import { buildEmbeddedAgentHookContext } from "../embedded-agent-runner/run/agent-hook-context.js";
import { resolvePromptBuildHookResult } from "../embedded-agent-runner/run/attempt-prompt-helpers.js";
import { applyEmbeddedAttemptToolsAllow } from "../embedded-agent-runner/run/attempt-tool-construction-plan.js";
import { buildEmbeddedAttemptToolRunContext } from "../embedded-agent-runner/run/attempt-tool-run-context.js";
import type { EmbeddedRunAttemptResult } from "../embedded-agent-runner/run/types.js";
import type { MemoryScribeWork } from "../knowledge-memory-scribe.js";
import { withSessionManagerWrite } from "../sessions/session-manager-write-admission.js";
import { buildAssistantMessage, buildUsageWithNoCost } from "../stream-message-shared.js";
import { isToolExecutionAllowed } from "../tool-policy-shared.js";
import { runBeforeAgentRunGate } from "./before-agent-run.js";
import { runAgentHarnessBeforeMessageWriteHook } from "./hook-helpers.js";
import type { AgentHarnessAttemptParamsV3 } from "./types.js";

export async function runHarnessMemoryImport(
  params: AgentHarnessAttemptParamsV3,
  work: MemoryScribeWork,
  operatorAuthority: AdmittedRunOperatorAuthority | undefined,
): Promise<EmbeddedRunAttemptResult> {
  const host = params.hostCapabilities;
  host.assertActive();
  if (!host.createToolSurfaceAsync || !params.agentId || !params.sessionKey) {
    throw new Error("Memory import isn’t available in this chat.");
  }
  const hookRunner = getGlobalHookRunner();
  const hookCtx = {
    ...buildEmbeddedAgentHookContext(params, params.agentId, undefined),
    readOnly: host.readOnly === true,
  };
  const messages = params.sessionManager?.buildSessionContext().messages ?? [];
  const prompt = await resolvePromptBuildHookResult({
    config: params.config ?? {},
    prompt: params.prompt,
    messages,
    hookCtx,
    hookRunner,
  });
  const tools = params.disableTools
    ? []
    : await host.createToolSurfaceAsync({
        ...buildEmbeddedAttemptToolRunContext(params),
        agentId: params.agentId,
        agentDir: params.agentDir,
        config: params.config,
        cwd: params.cwd ?? params.workspaceDir,
        workspaceDir: params.workspaceDir,
        sessionKey: params.sandboxSessionKey ?? params.sessionKey,
        runSessionKey: params.sessionKey,
        sessionId: params.sessionId,
        runId: params.runId,
        memoryAudience: params.memoryAudience,
        conversationRecall: params.conversationRecall,
        authProfileStore: params.toolAuthProfileStore ?? params.authProfileStore,
        preparedModelRuntime: params.preparedModelRuntime,
        skillsSnapshot: params.skillsSnapshot,
        sandbox: params.sandbox,
        requireWorkspaceOnly: params.requireWorkspaceOnly,
        sessionPermissionPolicy: params.permissionMode
          ? { mode: params.permissionMode, root: params.sessionRoot ?? params.workspaceDir }
          : undefined,
        modelProvider: params.model.provider,
        modelId: params.modelId,
        modelApi: params.model.api,
        abortSignal: params.abortSignal,
        messageChannel: params.messageChannel,
        messageProvider: params.messageProvider,
        inputProvenance: params.inputProvenance,
        exec: { ...params.execOverrides, config: params.config, elevated: params.bashElevated },
        getCurrentUserMessages: () => {
          const message = params.userTurnTranscriptRecorder?.getPersistedMessage?.();
          return message ? [message] : [];
        },
      });
  params.abortSignal?.throwIfAborted();
  host.assertActive();
  const block = await runBeforeAgentRunGate(
    hookRunner,
    { prompt: params.prompt, messages, systemPrompt: prompt.systemPrompt, images: [] },
    hookCtx,
  );
  if (block) {
    throw new Error(block.message);
  }
  const executionAllow = params.toolExecutionAllow;
  const executionTools = executionAllow
    ? tools.filter((tool) => isToolExecutionAllowed(executionAllow, tool.name))
    : tools;
  const text = await work.runSelected({
    tools: applyEmbeddedAttemptToolsAllow(executionTools, prompt.toolsAllow),
    instructions: params.userTurnTranscriptRecorder?.message?.content,
    agentId: params.agentId,
    config: params.config,
    provider: params.provider,
    model: params.modelId,
    authProfileId: params.authProfileId,
    operatorAuthority,
    abortSignal: params.abortSignal,
    assertCurrent: host.assertActive,
    timeoutMs: params.timeoutMs,
  });
  const idempotencyKey = `memory-import:${params.runId}`;
  const assistant = {
    ...buildAssistantMessage({
      model: params.model,
      content: [{ type: "text", text }],
      stopReason: "stop",
      usage: buildUsageWithNoCost({}),
    }),
    idempotencyKey,
  };
  let terminalAnchor: EmbeddedRunAttemptResult["contextEngineTerminalAnchor"];
  if (params.sessionManager) {
    const manager = params.sessionManager;
    await withSessionManagerWrite(manager, async () => {
      params.abortSignal?.throwIfAborted();
      host.assertActive();
      const message = runAgentHarnessBeforeMessageWriteHook({
        message: assistant,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        prepareAssistantTranscriptMessage: params.prepareAssistantTranscriptMessage,
      });
      if (!message || message.role !== "assistant") {
        throw new Error(
          "Memory import finished, but its report could not be saved in this conversation.",
        );
      }
      const persisted = { ...message, idempotencyKey };
      const saved = await manager.appendMessageWithTranscriptAnchorAsync(persisted);
      if (!saved.entryId) {
        throw new Error(
          "Memory import finished, but its report could not be saved in this conversation.",
        );
      }
      terminalAnchor = saved.anchor;
      manager.flushPendingPersistence();
    });
  } else {
    const saved = await appendExactAssistantMessageToSessionTranscript({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      expectedSessionId: params.sessionId,
      storePath: params.sessionTarget?.storePath,
      config: params.config,
      runId: params.runId,
      idempotencyKey,
      assertCurrent: host.assertActive,
      beforeMessageWrite: (write) =>
        runAgentHarnessBeforeMessageWriteHook({
          ...write,
          prepareAssistantTranscriptMessage: params.prepareAssistantTranscriptMessage,
        }),
      message: assistant,
    });
    if (!saved.ok) {
      throw new Error(
        "Memory import finished, but its report could not be saved in this conversation.",
      );
    }
    terminalAnchor = saved.anchor;
  }
  return {
    terminal: { kind: "ok" },
    preparedTerminalReply: prepareAgentRunTerminalReply({ rawText: text }),
    sessionIdUsed: params.sessionId,
    sessionFileUsed: params.sessionFile,
    messagesSnapshot: [...messages, assistant],
    assistantTexts: [text],
    toolMetas: [{ toolName: "knowledge_memory_import_progress" }],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    currentAttemptCompletedAssistant: assistant,
    assistantTranscriptOwned: true,
    assistantTranscriptIdempotencyKey: idempotencyKey,
    ...(terminalAnchor ? { contextEngineTerminalAnchor: terminalAnchor } : {}),
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentMediaUrls: [],
    messagingToolSentTargets: [],
    cloudCodeAssistFormatError: false,
    modelIterations: 0,
    replayMetadata: { hadPotentialSideEffects: true, replaySafe: false },
    itemLifecycle: { startedCount: 1, completedCount: 1, activeCount: 0 },
  };
}
