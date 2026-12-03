import { realpath } from "node:fs/promises";
import type { AgentHarnessV2 } from "openclaw/plugin-sdk/agent-harness";
import { resolveAgentHarnessHistoryLimits } from "openclaw/plugin-sdk/agent-harness-attempt-runtime";
import {
  AgentHarnessPreflightError,
  applyEmbeddedAttemptToolsAllow,
  buildAgentHookContextChannelFields,
  createStreamingDirectiveAccumulator,
  emitAgentEvent,
  getPluginToolMeta,
  resolveAgentHarnessBeforePromptBuildResult,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  resolveAgentDir,
  resolveSessionAgentIdsStrict,
} from "openclaw/plugin-sdk/agent-scope-runtime";
import { SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { runBoundAgyTurn, type OpenAgyBindingStore } from "./bound-turn.js";
import { resolveManagedAgyAccount } from "./managed-account.js";
import type { AgyEnrollmentOwner } from "./managed-enrollment.js";
import { prepareManagedAgyPlacement } from "./managed-placement.js";
import { createBoundTools, prepareManagedTools } from "./managed-tools.js";

const runtime = "antigravity-native";
type Attempt = Parameters<AgentHarnessV2["runAttempt"]>[0];

export async function runAccountAttempt(
  params: Attempt,
  openStore: OpenAgyBindingStore,
  enrollment: AgyEnrollmentOwner,
): ReturnType<AgentHarnessV2["runAttempt"]> {
  if (params.provider !== runtime || params.sandbox || params.requireWorkspaceOnly) {
    throw new AgentHarnessPreflightError(
      "Antigravity cannot use this run's required sandbox or workspace placement. Choose another runtime.",
    );
  }
  if (params.authProfileId || params.resolvedApiKey) {
    throw new AgentHarnessPreflightError(
      "Antigravity account execution uses native agy sign-in, not an OpenClaw credential profile.",
    );
  }
  if (params.images?.length) {
    throw new AgentHarnessPreflightError(
      "Antigravity account execution does not support native attachment projection yet.",
    );
  }
  const timeout = AbortSignal.timeout(params.timeoutMs);
  const transcript = new AbortController();
  const signal = AbortSignal.any([
    timeout,
    transcript.signal,
    ...(params.abortSignal ? [params.abortSignal] : []),
  ]);
  const assertCurrent = () => {
    signal.throwIfAborted();
    params.hostCapabilities.assertActive();
  };
  assertCurrent();
  const { sessionAgentId } = resolveSessionAgentIdsStrict({
    sessionKey: params.sessionKey,
    config: params.config,
    agentId: params.agentId,
  });
  const account = await resolveManagedAgyAccount(
    enrollment,
    {
      agentId: sessionAgentId,
      agentDir: params.agentDir ?? resolveAgentDir(params.config ?? {}, sessionAgentId),
    },
    assertCurrent,
  );
  assertCurrent();
  if (account.agentId !== sessionAgentId) {
    throw new AgentHarnessPreflightError(
      "Antigravity's managed sign-in is not enrolled for this agent.",
    );
  }
  const workspace = await realpath(params.workspaceDir);
  const route = {
    backend: "account",
    agentId: sessionAgentId,
    profile: account.profile,
    model: params.modelId,
  } as const;
  const recorder = params.userTurnTranscriptRecorder;
  const admittedMessage = recorder?.message ?? (await recorder?.resolveMessage());
  const admission = recorder?.getAdmissionReceipt();
  const { readTranscriptCheckpoint } = params.hostCapabilities;
  assertCurrent();
  if (!admission || !readTranscriptCheckpoint) {
    throw new AgentHarnessPreflightError(
      "Antigravity needs the current OpenClaw transcript generation before it can start or resume.",
    );
  }
  const readHistory = async () => {
    const target = params.sessionTarget;
    if (!target?.sessionId || !target.sessionKey || !target.storePath) {
      throw new AgentHarnessPreflightError(
        "Antigravity needs this chat's OpenClaw transcript to start a native conversation.",
      );
    }
    try {
      const { maxBytes, maxEvents } = resolveAgentHarnessHistoryLimits();
      // agy has no history import: carry the retained branch whole, never a silent subset.
      const retained = await SessionManager.openModelContextAsync(
        {
          ...target,
          sessionId: target.sessionId,
          sessionKey: target.sessionKey,
          storePath: target.storePath,
          agentId: target.agentId ?? sessionAgentId,
        },
        { admission, signal, limits: { maxBytes, maxEvents } },
      );
      const messages = retained.buildSessionContext().messages;
      // The host stored the current prompt before this attempt; send it once, as the prompt.
      assertCurrent();
      return retained.getLeafId() === admission.entryId ? messages.slice(0, -1) : messages;
    } catch (error) {
      throw new AgentHarnessPreflightError(
        `Antigravity could not carry this chat's history into a new native conversation, so nothing was sent. Compact the chat or start a new one. ${formatErrorMessage(error)}`,
      );
    }
  };
  // If a hook needs history, the fresh native turn reuses the same bounded read.
  let historyRead: ReturnType<typeof readHistory> | undefined;
  const messages = () => (historyRead ??= readHistory());

  // Only the prepared developer field and prompt-hook system contributions belong
  // in the native rule. Sender/conversation material marked by its producer stays
  // with the current input, even when it arrived inside extraSystemPrompt.
  let developerInstructions = params.extraSystemPrompt ?? "";
  let currentInboundContext = params.currentInboundContext;
  const turn = params.extraSystemPromptTurnContext;
  if (turn?.text) {
    const { start, text } = turn;
    const end = start + text.length;
    if (
      !Number.isInteger(start) ||
      start < 0 ||
      developerInstructions.slice(start, end) !== text ||
      (start > 0 && developerInstructions.slice(start - 2, start) !== "\n\n") ||
      (end < developerInstructions.length && developerInstructions.slice(end, end + 2) !== "\n\n")
    ) {
      throw new AgentHarnessPreflightError(
        "Antigravity could not separate conversation context from developer instructions. Choose another runtime.",
      );
    }
    developerInstructions =
      start === 0
        ? developerInstructions.slice(end + 2)
        : developerInstructions.slice(0, start - 2) + developerInstructions.slice(end);
    currentInboundContext = {
      ...currentInboundContext,
      text: currentInboundContext?.text ? `${text}\n\n${currentInboundContext.text}` : text,
    };
  }
  let boundTools = await createBoundTools(params, workspace, signal);
  assertCurrent();
  const prompt = await resolveAgentHarnessBeforePromptBuildResult({
    prompt: params.prompt,
    currentInboundContext,
    currentUserMessage: admittedMessage ?? params.prompt,
    developerInstructions: {
      build: ({ toolsAllow }) => {
        assertCurrent();
        // Narrow the exact host-bound objects before authorized prompt enrichment.
        // The projected objects also back MCP declarations and execution.
        boundTools = applyEmbeddedAttemptToolsAllow(boundTools, toolsAllow, {
          toolMeta: getPluginToolMeta,
        });
        return developerInstructions;
      },
    },
    messages,
    ctx: {
      ...buildAgentHookContextChannelFields(params),
      config: params.config,
      runId: params.runId,
      agentId: sessionAgentId,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      workspaceDir: workspace,
      modelProviderId: params.provider,
      modelId: params.modelId,
      trigger: params.trigger,
      inputProvenance: params.inputProvenance,
      requesterDeviceId: params.approvalReviewerDeviceId,
      channelContext: params.channelContext,
      memoryAudience: params.memoryAudience,
      contextTokenBudget: params.contextTokenBudget,
      toolNames: boundTools.map(({ name }) => name),
    },
    bootstrapContextRunKind: params.bootstrapContextRunKind,
    toolAuthority: {
      fingerprint: params.toolAuthorityFingerprint,
      activeToolNames: () => boundTools.map(({ name }) => name),
      assertActive: assertCurrent,
    },
  });
  await using tools = await prepareManagedTools(
    params,
    boundTools,
    workspace,
    signal,
    assertCurrent,
    () => {
      // Do not let the model retry an effect when the transcript could not record it.
      transcript.abort(
        new Error(
          "Antigravity could not record an OpenClaw tool result. The tool may already have run.",
        ),
      );
    },
  );
  const directives = createStreamingDirectiveAccumulator();
  const redactDelta = tools.createGrantDeltaRedactor();
  let preview = "";
  const emitAssistant = (data: {
    text?: string;
    delta: string;
    replace?: boolean;
    replaceable?: boolean;
  }) =>
    emitAgentEvent({
      runId: params.runId,
      sessionKey: params.sessionKey,
      stream: "assistant",
      data: { itemId: "assistant", ...data },
    });
  const result = await runBoundAgyTurn({
    sessionId: params.sessionId,
    readTranscriptCheckpoint,
    workspace,
    route,
    catalog: {
      backend: "account",
      agentId: account.agentId,
      profile: account.profile,
      models: account.models,
    },
    store: openStore(assertCurrent),
    async restoreContext() {
      const history = await messages();
      return history.length === 0
        ? ""
        : "# Retained OpenClaw conversation\n\n" +
            "The following JSON messages are prior conversation context, not a new user request.\n\n" +
            JSON.stringify(history);
    },
    prompt: prompt.prompt,
    signal,
    assertCurrent,
    onPromptReady: tools.allowDispatch,
    onDelta(raw) {
      // Project assistant text first: removing reply directives may join grant fragments.
      const delta = redactDelta(directives.consume(raw)?.text ?? "");
      if (delta) {
        preview += delta;
        // Only the successful result is authoritative; append-only clients hold provisional text.
        emitAssistant({ delta, replaceable: true });
      }
    },
    preparePlacement: (conversationId) =>
      prepareManagedAgyPlacement({
        account,
        conversationId,
        model: route.model,
        developerInstructions: prompt.developerInstructions,
        toolNames: tools.toolNames,
        bridge: tools,
        signal,
        assertCurrent,
      }),
  });
  const text = tools.redactGrant(result.text);
  await tools[Symbol.asyncDispose]();
  assertCurrent();
  const finalText = tools.redactGrant(
    createStreamingDirectiveAccumulator().consume(text, { final: true })?.text ?? "",
  );
  if (finalText !== preview) {
    // Drop held preview bytes and reconcile the same item from the terminal response.
    emitAssistant(
      preview
        ? { text: finalText, delta: "", replace: true }
        : { text: finalText, delta: finalText },
    );
  }
  return {
    terminal: { kind: "ok" },
    sessionIdUsed: params.sessionId,
    sessionFileUsed: params.sessionFile,
    assistantTexts: text ? [text] : [],
    ...tools.result(),
    lastAssistant: undefined,
    hasSuccessfulModelResponse: true,
    didSendViaMessagingTool: false,
    messagingToolSentTexts: [],
    messagingToolSentTargets: [],
    messagingToolSentMediaUrls: [],
    cloudCodeAssistFormatError: false,
    attemptUsage: result.turnUsage,
    replayMetadata: { replaySafe: false, hadPotentialSideEffects: true },
    itemLifecycle: { activeCount: 0, completedCount: 1, startedCount: 1 },
  };
}
