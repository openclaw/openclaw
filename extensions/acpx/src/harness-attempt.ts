import { randomUUID } from "node:crypto";
import type {
  AcpPermissionHandler,
  AcpRuntimeEvent as AcpxRuntimeEvent,
  AcpRuntimeTurnInput as AcpxRuntimeTurnInput,
} from "acpx/runtime";
import { consumeAcpTurnStream } from "openclaw/plugin-sdk/acp-runtime";
import { IMAGE_BLOCK_TOKENS } from "openclaw/plugin-sdk/agent-core";
import {
  awaitAgentEndSideEffects,
  buildAgentHookContextChannelFields,
  buildEmbeddedForegroundPromptContext,
  buildHarnessVisibleReplyGuidance,
  clearActiveEmbeddedRun,
  emitAgentEvent,
  formatErrorMessage,
  isSubagentSessionKey,
  resolveBootstrapContextForRun,
  resolveAgentDir,
  resolveAgentHarnessBeforePromptBuildResult,
  runAgentEndSideEffectsAsync,
  setActiveEmbeddedRun,
  type AgentHarnessAttemptParamsV2,
  type EmbeddedRunAttemptResult,
  type AgentMessage,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import { createNativeSessionBindingScope } from "openclaw/plugin-sdk/agent-harness-session-runtime";
import { buildSessionContext, SessionManager } from "openclaw/plugin-sdk/agent-sessions";
import { DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS } from "openclaw/plugin-sdk/approval-runtime";
import { toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { DEFAULT_CONTEXT_TOKENS } from "openclaw/plugin-sdk/provider-model-metadata";
import { isSilentReplyText, SILENT_REPLY_TOKEN } from "openclaw/plugin-sdk/reply-runtime";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-runtime";
import { appendSessionTranscriptMessageByIdentityStrict } from "openclaw/plugin-sdk/session-transcript-runtime";
import { asOptionalRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { AcpRuntimeHandle, AcpRuntimeTurnInput } from "../runtime-api.js";
import {
  prepareAntigravityGeminiDir,
  resolveAntigravitySessionGeminiDir,
} from "./antigravity-gemini-dir.js";
import { readAcpSelectOption } from "./harness-config-option.js";
import {
  ANTIGRAVITY_TOOL_TIMEOUT_SECONDS,
  ownsNativeShell,
  prepareAcpxNativeToolsTurn,
  supportsAcpxNativeToolsHttpMcp,
  type AcpxNativeToolsMcpBridge,
  type NativeToolsMcpLogger,
  type NativeToolsSessionLease,
  type PreparedNativeToolsTurn,
} from "./native-tools-mcp.js";
import type { CompleteAcpRuntime } from "./runtime-proxy.js";

const warnedUnsupportedNativeToolsAgents = new Set<string>();

export async function runAcpHarnessAttempt(params: {
  input: AgentHarnessAttemptParamsV2;
  runtime: CompleteAcpRuntime;
  agent: string;
  harnessId: string;
  label: string;
  command: string[];
  generationSignal: AbortSignal;
  nativeToolsBridge?: AcpxNativeToolsMcpBridge;
  nativeToolsIncludeShell?: boolean;
  retireNativeToolsRoute?: (resourceKey: string) => Promise<boolean>;
  antigravityHomesDir?: string;
  logger?: NativeToolsMcpLogger;
}): Promise<EmbeddedRunAttemptResult> {
  const { input, runtime } = params;
  if (!input.agentId || !input.sessionKey) {
    throw new Error("ACP chat requires an owned OpenClaw session");
  }
  const agentId = input.agentId;
  const sessionKey = input.sessionKey;
  const startedAtMs = Date.now();
  const hookContext = {
    runId: input.runId,
    config: input.config,
    agentId,
    sessionKey,
    sessionId: input.sessionId,
    workspaceDir: input.workspaceDir,
    modelProviderId: input.provider,
    modelId: input.modelId,
    trigger: input.trigger,
    inputProvenance: input.inputProvenance,
    ...buildAgentHookContextChannelFields(input),
    channelContext: input.channelContext,
    contextTokenBudget: input.contextWindowInfo?.tokens ?? input.contextTokenBudget,
    contextWindowSource: input.contextWindowInfo?.source,
    contextWindowReferenceTokens: input.contextWindowInfo?.referenceTokens,
  };
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    params.generationSignal,
    ...(input.abortSignal ? [input.abortSignal] : []),
  ]);
  const eventGate = { open: !signal.aborted };
  const stopDelivery = () => {
    eventGate.open = false;
  };
  const assertActive = () => {
    signal.throwIfAborted();
    input.hostCapabilities.assertActive();
  };
  const transcript = {
    agentId,
    sessionKey,
    sessionId: input.sessionId,
    storePath: resolveStorePath(input.config?.session?.store, { agentId }),
  };
  const recorder = input.userTurnTranscriptRecorder;
  if (!recorder) {
    throw new Error("ACP chat requires its admitted transcript recorder");
  }
  let handle: AcpRuntimeHandle | undefined;
  let text = "";
  let streamedText = "";
  let segmentText = "";
  let segmentMessageId: string | undefined;
  let toolBoundary = false;
  let completedSegmentsSilent = true;
  let segmentMayBeSilent = true;
  let assistantStarted = false;
  let reasoning = "";
  let started = false;
  let settled = false;
  let timedOut = false;
  let denied = false;
  let approvalFailure: Error | undefined;
  let failure: unknown;
  let cancelled = false;
  let terminalAnchor: EmbeddedRunAttemptResult["contextEngineTerminalAnchor"];
  let assistant: Extract<AgentMessage, { role: "assistant" }> | undefined;
  let assistantIdempotencyKey: string | undefined;
  const toolMetas: EmbeddedRunAttemptResult["toolMetas"] = [];
  let messages: AgentMessage[] = [];
  let preparedNativeTools: PreparedNativeToolsTurn | undefined;
  let mcpNotice: string | undefined;
  let nativeToolsLease: NativeToolsSessionLease | undefined;
  const activeRun = {
    kind: "embedded" as const,
    runId: input.runId,
    toolAuthorityFingerprint: input.toolAuthorityFingerprint,
    queueMessage: async () => {
      throw new Error(`${params.label} does not support live message injection`);
    },
    isStreaming: () => started && !settled,
    isAborted: () => signal.aborted,
    isCompacting: () => false,
    cancel: () => controller.abort(),
    abort: () => controller.abort(),
    sourceReplyDeliveryMode: input.sourceReplyDeliveryMode,
  };
  let activeRegistered = false;
  let activeAttachment: ReturnType<typeof setActiveEmbeddedRun> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  assertActive();
  try {
    activeAttachment = setActiveEmbeddedRun(
      input.sessionId,
      activeRun,
      sessionKey,
      input.sessionFile,
      agentId,
    );
    activeRegistered = true;
    signal.addEventListener("abort", stopDelivery, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      input.onAttemptTimeout?.(new Error("ACP turn timed out"));
      controller.abort();
    }, input.timeoutMs);
    timer.unref();
    const sessionContext = await SessionManager.openModelContextAsync(transcript, {
      cwd: input.workspaceDir,
      signal,
    });
    const entries = sessionContext.getBranch();
    messages = sessionContext.buildSessionContext().messages;
    assertActive();
    const resourceKey = `agent:${agentId}:harness:${params.harnessId}:${input.sessionId}`;
    let reconnectNativeTools = false;
    if (
      params.nativeToolsBridge &&
      !supportsAcpxNativeToolsHttpMcp(params.agent) &&
      !warnedUnsupportedNativeToolsAgents.has(params.agent)
    ) {
      warnedUnsupportedNativeToolsAgents.add(params.agent);
      params.logger?.warn?.(
        `acpx-native-tools-mcp: nativeToolsMcpBridge is enabled but unsupported for agent=${params.agent}`,
      );
    }
    if (params.nativeToolsBridge && supportsAcpxNativeToolsHttpMcp(params.agent)) {
      preparedNativeTools = await prepareAcpxNativeToolsTurn({
        input,
        agentId,
        sessionKey,
        signal,
        assertActive,
        includeShell: params.nativeToolsIncludeShell,
        logger: params.logger,
        onMcpNotice: (notice) => {
          mcpNotice = notice;
        },
        onToolMeta: (meta) => {
          const existing = meta.toolCallId
            ? toolMetas.find((entry) => entry.toolCallId === meta.toolCallId)
            : undefined;
          const record = {
            toolName: meta.toolName,
            toolCallId: meta.toolCallId,
            ...(meta.meta !== undefined ? { meta: meta.meta } : {}),
            ...(meta.isError !== undefined ? { isError: meta.isError } : {}),
          };
          if (existing) {
            Object.assign(existing, record);
          } else {
            toolMetas.push(record);
          }
          const event = {
            stream: "tool" as const,
            data: {
              phase: meta.phase,
              name: meta.toolName,
              toolCallId: meta.toolCallId,
              ...(meta.meta !== undefined ? { meta: meta.meta } : {}),
              ...(meta.isError !== undefined ? { isError: meta.isError } : {}),
            },
          };
          emitAgentEvent({
            runId: input.runId,
            sessionKey,
            sessionId: input.sessionId,
            ...event,
          });
          void Promise.resolve(input.onAgentEvent?.(event)).catch(() => {});
        },
      });
      assertActive();
      if (preparedNativeTools) {
        nativeToolsLease = await params.nativeToolsBridge.ensureSessionRoute(resourceKey);
        reconnectNativeTools =
          nativeToolsLease.previousCatalogFingerprint !==
          preparedNativeTools.turn.catalogFingerprint;
        nativeToolsLease.attachTurn(preparedNativeTools.turn);
      } else {
        reconnectNativeTools = params.nativeToolsBridge.retireSessionRoute(resourceKey);
      }
    } else if (params.retireNativeToolsRoute && supportsAcpxNativeToolsHttpMcp(params.agent)) {
      reconnectNativeTools = await params.retireNativeToolsRoute(resourceKey);
      assertActive();
    }
    let agentCommand = params.command;
    if (params.antigravityHomesDir && params.agent === "antigravity") {
      const server = nativeToolsLease?.mcpServer;
      agentCommand = await prepareAntigravityGeminiDir({
        command: params.command,
        dir: resolveAntigravitySessionGeminiDir(params.antigravityHomesDir, resourceKey),
        ...(server && "url" in server
          ? { server: { name: server.name, url: server.url, headers: server.headers } }
          : {}),
        timeoutSeconds: ANTIGRAVITY_TOOL_TIMEOUT_SECONDS,
      });
      assertActive();
    }
    if (reconnectNativeTools) {
      const existing = await runtime.findSession({
        sessionKey: resourceKey,
        agent: params.agent,
        agentId,
      });
      assertActive();
      if (existing) {
        params.logger?.info?.(
          `acpx-native-tools-mcp: reconnecting persistent session sessionKey=${sessionKey} reason=native-tools-catalog-changed attached=${Boolean(nativeToolsLease)}`,
        );
        const reconnectHandle = {
          ...existing,
          bridgeSession: {
            agentId,
            sessionKey,
            native: true,
          },
        };
        await runtime.close({
          handle: reconnectHandle,
          reason: "native-tools-catalog-changed",
          discardPersistentState: false,
        });
        assertActive();
      }
    }
    const target = {
      agentId,
      sessionKey: resourceKey,
      agent: params.agent,
      agentCommand,
      mode: "persistent" as const,
      bridgeSession: {
        agentId,
        sessionKey,
        native: true,
      },
      cwd: input.cwd ?? input.workspaceDir,
    };
    // Session initialization cannot guard model controls; select only with live turn authority below.
    handle = await runtime.ensureSession(target);
    assertActive();
    if (nativeToolsLease && preparedNativeTools) {
      nativeToolsLease.commitCatalog(preparedNativeTools.turn.catalogFingerprint);
    }
    if (params.nativeToolsBridge && supportsAcpxNativeToolsHttpMcp(params.agent)) {
      params.nativeToolsBridge.syncNativeShellMarker(
        resourceKey,
        handle.backendSessionId,
        ownsNativeShell({
          bridged: Boolean(nativeToolsLease),
          includeShell: params.nativeToolsIncludeShell,
          toolNames: preparedNativeTools?.toolNames,
        }),
      );
    }
    const status = await runtime.getStatus({ handle });
    assertActive();
    const modelChanged = status.models?.currentModelId !== input.modelId;
    if (modelChanged) {
      await runtime.setModel({ handle, model: input.modelId, signal, assertActive });
    }
    assertActive();
    const compat = asOptionalRecord(input.model.compat);
    const catalogDefault = compat?.defaultThinkingLevel;
    const inheritedEffort =
      typeof catalogDefault === "string" &&
      Array.isArray(compat?.thinkingLevels) &&
      compat.thinkingLevels.includes(catalogDefault)
        ? catalogDefault
        : undefined;
    const effort =
      params.agent === "antigravity" ? (input.requestedThinkLevel ?? inheritedEffort) : undefined;
    if (effort !== undefined) {
      const selected = modelChanged ? await runtime.getStatus({ handle, signal }) : status;
      const option = readAcpSelectOption(selected.details?.configOptions, "thought_level");
      if (selected.models?.currentModelId !== input.modelId || !option?.values.includes(effort)) {
        const choices =
          selected.models?.currentModelId === input.modelId && option?.values.length
            ? ` Choose one of: ${option.values.join(", ")}.`
            : " Choose a supported effort.";
        throw new Error(
          `${params.label} does not offer thinking level ${effort} for this model.${choices} Then retry your message.`,
        );
      }
      if (option.currentValue !== effort) {
        const accepted = await runtime.setConfigOption({
          handle,
          key: option.id,
          value: effort,
          signal,
          assertActive,
        });
        assertActive();
        const applied = readAcpSelectOption(accepted?.configOptions, "thought_level");
        if (applied?.id !== option.id || applied.currentValue !== effort) {
          throw new Error(
            `${params.label} did not apply thinking level ${effort}. Choose another supported effort and retry your message.`,
          );
        }
      }
    }
    const lastRequestId = status.lastRequestId;
    const previousAssistantIndex = lastRequestId
      ? entries.findLastIndex(
          (entry) =>
            entry.type === "message" &&
            "idempotencyKey" in entry.message &&
            entry.message.idempotencyKey === `${lastRequestId}:acp:assistant`,
        )
      : -1;
    const previousUserIndex =
      lastRequestId && previousAssistantIndex < 0
        ? entries.findLastIndex(
            (entry) =>
              entry.type === "message" &&
              entry.message.role === "user" &&
              (entry.id === lastRequestId || lastRequestId.startsWith(`${entry.id}:acp:`)),
          )
        : -1;
    if (lastRequestId && previousAssistantIndex < 0 && previousUserIndex < 0) {
      throw new Error(
        "ACP conversation history cannot be reconciled; reset this session before continuing",
      );
    }
    await recorder.persistApproved({ expectedSessionId: input.sessionId });
    assertActive();
    const admission = recorder.getAdmissionReceipt();
    if (recorder.isBlocked() || !recorder.hasPersisted() || !admission) {
      throw new Error("ACP input was not admitted to its transcript");
    }
    // A provider attempt can lose authority before committing its assistant row.
    // Correlate its admitted user without replaying that possibly cancelled request.
    const previousIndex = previousAssistantIndex >= 0 ? previousAssistantIndex : previousUserIndex;
    const previous = (
      !lastRequestId && input.hostCapabilities.prepareBoundedSeed
        ? await input.hostCapabilities.prepareBoundedSeed({ assertCurrent: assertActive, signal })
        : buildSessionContext(
            entries.slice(previousIndex + 1).filter((entry) => entry.id !== admission.entryId),
          ).messages
    ).filter(
      (message) =>
        !admission.idempotencyKey ||
        Reflect.get(message, "idempotencyKey") !== admission.idempotencyKey,
    );
    const bootstrap = !lastRequestId
      ? await resolveBootstrapContextForRun({
          workspaceDir: input.workspaceDir,
          config: input.config,
          sessionKey,
          sessionId: input.sessionId,
          agentId,
          chatType: input.chatType,
          contextMode: input.bootstrapContextMode,
          runKind: input.bootstrapContextRunKind,
        })
      : undefined;
    const visibleReplyGuidance = preparedNativeTools
      ? buildHarnessVisibleReplyGuidance({
          sourceReplyDeliveryMode: input.sourceReplyDeliveryMode,
          messageToolAvailable: preparedNativeTools.toolNames.includes("message"),
          currentConversation: {
            agentSessionKey: sessionKey,
            currentChannelProvider: input.messageChannel ?? input.messageProvider,
            currentChannelId: input.currentChannelId,
            currentMessagingTarget: input.currentMessagingTarget,
          },
          requireExplicitMessageTarget:
            input.requireExplicitMessageTarget ?? isSubagentSessionKey(sessionKey),
          messageToolFinalByDefault: input.messageToolFinalByDefault,
        })
      : undefined;
    const built = await resolveAgentHarnessBeforePromptBuildResult({
      prompt: input.prompt,
      currentInboundContext: input.currentInboundContext,
      messages,
      developerInstructions: [
        ...(bootstrap?.contextFiles.map((file) => `${file.path}\n${file.content}`) ?? []),
        visibleReplyGuidance,
        input.extraSystemPrompt,
        mcpNotice,
      ]
        .filter(Boolean)
        .join("\n\n"),
      ctx: {
        runId: input.runId,
        agentId,
        sessionId: input.sessionId,
        sessionKey,
        workspaceDir: input.workspaceDir,
        config: input.config,
        trigger: input.trigger,
        modelProviderId: input.provider,
        modelId: input.modelId,
        contextTokenBudget: input.contextTokenBudget ?? input.model.contextWindow,
      },
      bootstrapContextRunKind: input.bootstrapContextRunKind,
    });
    if (built.toolsAllow) {
      throw new Error("ACP cannot enforce this prompt-hook tool restriction");
    }
    const promptParts = [
      built.developerInstructions
        ? `Conversation instructions:\n${built.developerInstructions}`
        : undefined,
      previous.length
        ? `Conversation context before this turn:\n${JSON.stringify(previous)}`
        : undefined,
      `Current turn:\n${built.prompt}`,
    ].filter((part) => part !== undefined);
    const images = [...(input.images ?? [])];
    if (!lastRequestId && input.hostCapabilities.prepareContextMedia) {
      const omitted = "[Earlier attachment contents omitted to fit the model context]";
      const historyIndex = promptParts.length - 1;
      let remaining = Math.max(
        0,
        (input.contextTokenBudget ?? input.model.contextWindow ?? DEFAULT_CONTEXT_TOKENS) * 4 -
          Buffer.byteLength(promptParts.join("\n\n")) -
          images.length * IMAGE_BLOCK_TOKENS * 4 -
          omitted.length -
          2,
      );
      let mediaOmitted = false;
      for (const message of previous.toReversed()) {
        const media = await input.hostCapabilities.prepareContextMedia({
          message,
          maxChars: Math.max(1, remaining - "Earlier attachment context:\n".length - 2),
        });
        const mediaText = media.text ? `Earlier attachment context:\n${media.text}` : undefined;
        const size =
          (mediaText ? Buffer.byteLength(mediaText) + 2 : 0) +
          media.images.reduce(
            (sum, image) =>
              sum + Math.max(IMAGE_BLOCK_TOKENS * 4, Buffer.byteLength(JSON.stringify(image))),
            0,
          );
        if (size > remaining) {
          mediaOmitted = true;
          continue;
        }
        remaining -= size;
        promptParts.splice(historyIndex, 0, ...(mediaText ? [mediaText] : []));
        images.unshift(...media.images);
      }
      if (mediaOmitted) {
        promptParts.splice(historyIndex, 0, omitted);
      }
    }
    assertActive();
    const onPermissionRequest: AcpPermissionHandler = async (request, context) => {
      try {
        assertActive();
        const approvalSignal = AbortSignal.any([signal, context.signal]);
        const detail = JSON.stringify(request.raw.toolCall);
        // ACPX falls back from allow_once to allow_always; never widen the user's grant.
        const supportsAllowOnce = request.raw.options.some(
          (option) => option.kind === "allow_once",
        );
        const requestResult = await input.hostCapabilities.requestApproval({
          title: `${params.label} permission request`,
          description: request.raw.toolCall.title ?? "Native tool action",
          detail,
          signal: approvalSignal,
          severity: "warning",
          toolName: request.inferredKind ?? "other",
          toolCallId: request.raw.toolCall.toolCallId,
          allowedDecisions: supportsAllowOnce ? ["allow-once", "deny"] : ["deny"],
          timeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
          transportTimeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + 10_000,
        });
        const result = requestResult?.id
          ? await input.hostCapabilities.waitForApproval({
              approvalId: requestResult.id,
              timeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS,
              transportTimeoutMs: DEFAULT_PLUGIN_APPROVAL_TIMEOUT_MS + 10_000,
              signal: approvalSignal,
            })
          : undefined;
        assertActive();
        approvalSignal.throwIfAborted();
        const allowed = supportsAllowOnce && result?.decision === "allow-once";
        denied ||= !allowed;
        return { outcome: allowed ? "allow_once" : "reject_once" };
      } catch (error) {
        if (!signal.aborted && !context.signal.aborted) {
          approvalFailure = toErrorObject(error, "Native approval request failed");
        }
        denied = true;
        return { outcome: "cancel" };
      }
    };
    const requestId = `${admission.entryId}:acp:${randomUUID()}`;
    const assistantItemId = `${requestId}:acp:assistant`;
    const publishText = async (next: string) => {
      if (next === streamedText) {
        return;
      }
      const delta = next.slice(streamedText.length);
      streamedText = next;
      const update = {
        stream: "assistant",
        data: { text: next, delta, itemId: assistantItemId },
      };
      emitAgentEvent({
        runId: input.runId,
        sessionKey,
        sessionId: input.sessionId,
        ...update,
      });
      await input.onAgentEvent?.(update);
      assertActive();
      await input.onPartialReply?.({ text: next });
    };
    // Prose labels keep file paths and literal user text out of native slash-command dispatch.
    const turn: AcpRuntimeTurnInput &
      Pick<AcpxRuntimeTurnInput, "onPermissionRequest" | "assertActive"> = {
      handle,
      text: promptParts.join("\n\n"),
      mode: "prompt",
      requestId,
      signal,
      assertActive,
      onPermissionRequest,
      ...(images.length
        ? {
            attachments: images.map((image) => ({
              data: image.data,
              mediaType: image.mimeType,
            })),
          }
        : {}),
    };
    const outcome = await consumeAcpTurnStream({
      runtime,
      turn,
      eventGate,
      onBeforePrompt: () => {
        assertActive();
        preparedNativeTools?.activate();
      },
      onPromptStarted: () => {
        started = true;
        recorder.markSentToProvider?.();
        input.onExecutionStarted?.();
      },
      onOutputEvent: async (
        event: Extract<AcpxRuntimeEvent, { type: "text_delta" | "tool_call" }>,
      ) => {
        assertActive();
        if (event.type === "text_delta") {
          if (event.stream === "thought") {
            reasoning += event.text;
            await input.onReasoningStream?.({ text: reasoning });
          } else {
            if (!assistantStarted) {
              assistantStarted = true;
              await input.onAssistantMessageStart?.();
              assertActive();
            }
            // Explicit message identity survives interleaved tool updates. Without it,
            // a tool batch separates assistant segments, not arbitrary text chunks.
            if (
              segmentText &&
              (event.messageId && segmentMessageId
                ? event.messageId !== segmentMessageId
                : toolBoundary)
            ) {
              completedSegmentsSilent &&= isSilentReplyText(segmentText);
              segmentText = "";
              segmentMessageId = undefined;
              segmentMayBeSilent = true;
            }
            toolBoundary = false;
            segmentMessageId = event.messageId ?? segmentMessageId;
            segmentText += event.text;
            text += event.text;
            if (completedSegmentsSilent && segmentMayBeSilent) {
              const candidate = segmentText.trimStart();
              segmentMayBeSilent =
                (candidate.length <= SILENT_REPLY_TOKEN.length &&
                  SILENT_REPLY_TOKEN.startsWith(candidate.toUpperCase())) ||
                isSilentReplyText(segmentText);
            }
            if (!completedSegmentsSilent || !segmentMayBeSilent) {
              await publishText(text);
            }
          }
        } else {
          toolBoundary = true;
          const existing = event.toolCallId
            ? toolMetas.find((tool) => tool.toolCallId === event.toolCallId)
            : undefined;
          const metadata = {
            toolName: event.title ?? event.kind ?? "tool",
            toolCallId: event.toolCallId,
            meta: event.text,
            isError: event.status === "failed",
          };
          if (existing) {
            Object.assign(existing, metadata);
          } else {
            toolMetas.push(metadata);
          }
          await input.onToolResult?.({ text: event.text });
        }
      },
    });
    assertActive();
    // Mixed turns keep their raw text, including literal control-token examples.
    if (completedSegmentsSilent && isSilentReplyText(segmentText)) {
      text = SILENT_REPLY_TOKEN;
    } else {
      await publishText(text);
    }
    if (approvalFailure) {
      throw approvalFailure;
    }
    cancelled = outcome.terminalStatus === "cancelled";
    if (!text.trim() && denied) {
      text = `${params.label} could not complete this turn because permission was not granted.`;
    } else if (
      !text.trim() &&
      toolMetas.some((tool) => tool.isError) &&
      !preparedNativeTools?.getDeliveryFacts().didSendViaMessagingTool
    ) {
      text = `${params.label} reported a failed tool operation and did not return an answer.`;
    }
    const usage = (await runtime.getStatus({ handle })).usage?.perRequest?.[requestId];
    assistant = {
      role: "assistant",
      provider: input.provider,
      model: input.modelId,
      api: input.model.api,
      content: [
        ...(reasoning ? [{ type: "thinking" as const, thinking: reasoning }] : []),
        ...(text ? [{ type: "text" as const, text }] : []),
      ],
      stopReason: cancelled ? "aborted" : "stop",
      timestamp: Date.now(),
      usage: {
        input: usage?.inputTokens ?? 0,
        output: usage?.outputTokens ?? 0,
        cacheRead: usage?.cachedReadTokens ?? 0,
        cacheWrite: usage?.cachedWriteTokens ?? 0,
        totalTokens: usage?.totalTokens ?? 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const written = await appendSessionTranscriptMessageByIdentityStrict({
      ...transcript,
      config: input.config,
      runId: input.runId,
      updateMode: "inline",
      message: { ...assistant, idempotencyKey: assistantItemId },
      preparation: {
        source: createNativeSessionBindingScope(input.hostCapabilities.assertActive)
          .assertLegacyCurrent,
      },
    });
    if (written.kind !== "result") {
      throw new Error("ACP assistant transcript was not committed");
    }
    assistant = written.result.message;
    assistantIdempotencyKey = assistantItemId;
    terminalAnchor = written.result.anchor;
    messages = (
      await SessionManager.openModelContextAsync(transcript, {
        cwd: input.workspaceDir,
        through: written.result.anchor,
      })
    ).buildSessionContext().messages;
  } catch (error) {
    failure = error;
  } finally {
    settled = true;
    if (preparedNativeTools) {
      nativeToolsLease?.detachTurn(preparedNativeTools.turn);
      await preparedNativeTools.close();
    }
    clearTimeout(timer);
    signal.removeEventListener("abort", stopDelivery);
    if (activeRegistered) {
      clearActiveEmbeddedRun(
        input.sessionId,
        activeRun,
        sessionKey,
        input.sessionFile,
        undefined,
        activeAttachment,
      );
    }
  }
  const deliveryFacts = preparedNativeTools?.getDeliveryFacts();
  const result: EmbeddedRunAttemptResult = {
    terminal: timedOut
      ? { kind: "timeout", phase: "prompt", source: "runtime", aborted: true }
      : signal.aborted || cancelled
        ? { kind: "aborted", source: "external" }
        : failure
          ? { kind: "failed", source: "prompt", error: failure }
          : { kind: "ok" },
    sessionIdUsed: input.sessionId,
    sessionFileUsed: input.sessionFile,
    agentHarnessId: params.harnessId,
    runtimeModelSelection: { provider: input.provider, model: input.modelId },
    messagesSnapshot: messages,
    assistantTexts: text ? [text] : [],
    lastAssistant: assistant,
    currentAttemptAssistant: assistant,
    ...(assistantIdempotencyKey
      ? {
          assistantTranscriptOwned: true,
          assistantTranscriptIdempotencyKey: assistantIdempotencyKey,
          contextEngineTerminalAnchor: terminalAnchor,
        }
      : {}),
    toolMetas,
    didSendViaMessagingTool: deliveryFacts?.didSendViaMessagingTool ?? false,
    ...(deliveryFacts?.sourceReplyDelivered ? { sourceReplyDelivered: true as const } : {}),
    messagingToolSentTexts: deliveryFacts?.messagingToolSentTexts ?? [],
    messagingToolSentMediaUrls: deliveryFacts?.messagingToolSentMediaUrls ?? [],
    messagingToolSentTargets: deliveryFacts?.messagingToolSentTargets ?? [],
    messagingToolSourceReplyPayloads: deliveryFacts?.messagingToolSourceReplyPayloads ?? [],
    ...(deliveryFacts?.acceptedSessionSpawns.length
      ? { acceptedSessionSpawns: deliveryFacts.acceptedSessionSpawns }
      : {}),
    ...(deliveryFacts?.lastToolError ? { lastToolError: deliveryFacts.lastToolError } : {}),
    ...(deliveryFacts?.successfulCronAdds
      ? { successfulCronAdds: deliveryFacts.successfulCronAdds }
      : {}),
    cloudCodeAssistFormatError: false,
    replayMetadata: {
      hadPotentialSideEffects: toolMetas.length > 0 || (deliveryFacts?.toolCallCount ?? 0) > 0,
      replaySafe: !started,
    },
    itemLifecycle: {
      startedCount: toolMetas.length,
      completedCount: failure ? 0 : toolMetas.length,
      activeCount: 0,
    },
  };
  // Every terminal outcome of an admitted turn owes plugins one agent_end event.
  const terminal = result.terminal;
  const agentEnd = {
    event: {
      runId: input.runId,
      messages: result.messagesSnapshot,
      success: terminal.kind === "ok",
      error:
        terminal.kind === "failed"
          ? formatErrorMessage(terminal.error)
          : terminal.kind === "timeout"
            ? "ACP turn timed out."
            : undefined,
      durationMs: Date.now() - startedAtMs,
    },
    ctx: {
      ...hookContext,
      foregroundPromptContext: buildEmbeddedForegroundPromptContext(
        { ...input, agentId },
        input.agentDir ?? resolveAgentDir(input.config ?? {}, agentId),
      ),
      compacted: false,
    },
    ...(terminalAnchor ? { completedTurnSource: terminalAnchor } : {}),
  };
  if (!input.messageChannel && !input.messageProvider) {
    await awaitAgentEndSideEffects(agentEnd);
  } else {
    await runAgentEndSideEffectsAsync(agentEnd);
  }
  return result;
}
