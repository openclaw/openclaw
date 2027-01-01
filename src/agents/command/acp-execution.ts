import type { AcpElicitationHandler } from "@openclaw/acp-core/runtime/types";
import { normalizeOptionalLowercaseString } from "@openclaw/normalization-core/string-coerce";
import { createAcpTurnApprovals } from "../../acp/turn-approvals.js";
import { createAcpTurnToolLoopback } from "../../acp/turn-tool-loopback.js";
import {
  formatAcpChannelAnswerScope,
  NO_ACP_CHANNEL_ANSWER_SCOPE,
} from "../../auto-reply/reply/acp-channel-answer-scope.js";
import { createLazyAcpElicitationHandler } from "../../auto-reply/reply/acp-elicitation-handler-lazy.js";
import { resolveInlineAgentImageAttachments } from "../../auto-reply/reply/agent-turn-attachments.js";
import { recordAgentRunTerminalOutcome } from "../../channels/turn/agent-run-terminal-outcome.js";
import type { CliDeps } from "../../cli/deps.types.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { assertAgentRunLifecycleGenerationCurrent } from "../../infra/agent-events.js";
import { registerAgentRunContext } from "../../infra/agent-run-registry.js";
import { formatErrorMessage } from "../../infra/errors.js";
import {
  getInstallationTarget,
  LOCAL_INSTALLATION_TARGET_UNSUPPORTED,
} from "../../infra/installation-target-context.js";
import { listSessionBindingsBySessionAsync } from "../../infra/outbound/session-binding-service.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import { normalizeAgentId, resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import type { RuntimeEnv } from "../../runtime.js";
import { isSubagentCoordinationInputProvenance } from "../../sessions/input-provenance.js";
import { resolveSendPolicy } from "../../sessions/send-policy.js";
import { normalizeMessageChannel } from "../../utils/message-channel-normalize.js";
import {
  getAdmittedRunDelegatedAuthority,
  type PreparedAgentRunAdmission,
} from "../admitted-run-context.js";
import {
  buildAgentRunTerminalOutcomeFromLifecycleEvent,
  classifyAgentRunTerminalOutcome,
} from "../agent-run-terminal-outcome.js";
import {
  createAgentQuestionAnswerAuthority,
  withAgentQuestionAnswerAuthority,
} from "../harness/host-private-capabilities.js";
import { prepareInternalSessionEffectsSession } from "../internal-session-effects.js";
import {
  ACP_OUTPUT_LIMIT_NOTICE_TEXT,
  resolveCommandReplyExpectation,
  resolveReplyCompletion,
} from "../reply-completion.js";
import { resolveRequesterPrincipalKey } from "../requester-origin.js";
import type { AgentRunSessionTarget } from "../run-session-target.types.js";
import { isAgentRunRestartAbortReason } from "../run-termination.js";
import { createChannelQuestionPromptDelivery } from "../tools/channel-question-prompt-delivery.js";
import {
  createAdmittedGatewayToolCallerIdentity,
  withGatewayToolCallerIdentity,
  withoutGatewayToolCallerIdentity,
} from "../tools/gateway-caller-context.js";
import type { QuestionPromptDelivery } from "../tools/question-prompt-send.js";
import type { PreparedAgentCommandExecution } from "./prepare.js";
import {
  loadAcpPolicyRuntime,
  loadAcpRuntimeErrorsRuntime,
  loadAcpSessionIdentifiersRuntime,
  loadAttemptExecutionRuntime,
  loadDeliveryRuntime,
} from "./runtime-loaders.js";
import { resolveInternalSessionEffectsSource } from "./session-helpers.js";
import type { AgentCommandOpts } from "./types.js";

const log = createSubsystemLogger("agents/agent-command");

type AcpReadyResolution = Extract<
  NonNullable<PreparedAgentCommandExecution["acpResolution"]>,
  { kind: "ready" }
>;

async function resolveSpawnThreadQuestionDelivery(params: {
  cfg: OpenClawConfig;
  opts: AgentCommandOpts;
  sessionKey: string;
  sessionEntry?: SessionEntry;
}): Promise<
  | { prompt: QuestionPromptDelivery; channelAnswerScope: string; answerPrincipalKey: string }
  | undefined
> {
  const prompt = createChannelQuestionPromptDelivery({
    cfg: params.cfg,
    channel: params.opts.replyChannel ?? params.opts.channel,
    to: params.opts.replyTo ?? params.opts.to,
    accountId: params.opts.replyAccountId ?? params.opts.accountId,
    threadId: params.opts.threadId,
  });
  const requester = params.opts.requesterOrigin;
  const senderId = requester?.senderId?.trim();
  const answerPrincipalKey = resolveRequesterPrincipalKey({ requesterOrigin: requester });
  if (
    !prompt ||
    !senderId ||
    !answerPrincipalKey ||
    normalizeMessageChannel(requester?.messageProvider) !== prompt.messageChannel ||
    resolveSendPolicy({
      cfg: params.cfg,
      entry: params.sessionEntry,
      sessionKey: params.sessionKey,
      channel: prompt.messageChannel,
    }) === "deny"
  ) {
    return undefined;
  }
  const bindings = (await listSessionBindingsBySessionAsync(params.sessionKey)).filter(
    (binding) =>
      binding.status === "active" && binding.conversation.channel === prompt.messageChannel,
  );
  const conversation = bindings.length === 1 ? bindings[0]?.conversation : undefined;
  if (!conversation) {
    return undefined;
  }
  return {
    prompt,
    answerPrincipalKey,
    channelAnswerScope: formatAcpChannelAnswerScope({
      channel: conversation.channel,
      accountId: conversation.accountId,
      conversationId: conversation.conversationId,
      threadId: params.opts.threadId,
      senderId,
    }),
  };
}

export async function runAcpAgentCommand(params: {
  preparedRunAdmission: PreparedAgentRunAdmission;
  cfg: OpenClawConfig;
  deps: CliDeps;
  runtime: RuntimeEnv;
  opts: AgentCommandOpts;
  outboundSession: PreparedAgentCommandExecution["outboundSession"];
  sessionEntry?: SessionEntry;
  sessionStore?: Record<string, SessionEntry>;
  body: string;
  transcriptBody: string;
  suppressVisibleSessionEffects: boolean;
  provenance: "agent" | "human" | "system";
  sessionAgentId: string;
  sessionId: string;
  sessionKey: string;
  storePath: string;
  workspaceDir: string;
  runId: string;
  lifecycleGeneration: string;
  acpManager: PreparedAgentCommandExecution["acpManager"];
  acpResolution: AcpReadyResolution;
  trackInternalModelRunTarget: (target: AgentRunSessionTarget | undefined) => void;
}) {
  if (getInstallationTarget()) {
    throw new Error(LOCAL_INSTALLATION_TARGET_UNSUPPORTED);
  }
  const attemptExecutionRuntime = await loadAttemptExecutionRuntime();
  const acpToolTracker = attemptExecutionRuntime.createAcpToolLifecycleTracker();
  const startedAt = Date.now();
  const lifecycleContext = {
    runId: params.runId,
    agentId: params.sessionAgentId,
    lifecycleGeneration: params.lifecycleGeneration,
  };
  const runtimeEventContext = {
    ...lifecycleContext,
    toolTracker: acpToolTracker,
    sessionKey: params.sessionKey,
    abortSignal: params.opts.abortSignal,
  };
  const coordination = isSubagentCoordinationInputProvenance(params.opts.inputProvenance);
  registerAgentRunContext(params.runId, {
    sessionKey: params.sessionKey,
    sessionId: params.sessionId,
    agentId: params.sessionAgentId,
    lifecycleGeneration: params.lifecycleGeneration,
    projectSessionActive: !params.suppressVisibleSessionEffects && !coordination,
    ...(params.suppressVisibleSessionEffects || coordination ? { isControlUiVisible: false } : {}),
    ...(coordination ? { projectSessionMessages: false } : {}),
  });
  attemptExecutionRuntime.emitAcpLifecycleStart({
    ...lifecycleContext,
    startedAt,
  });

  const visibleTextAccumulator = attemptExecutionRuntime.createAcpVisibleTextAccumulator();
  let stopReason: string | undefined;
  let resultStatus: "completed" | "cancelled" | undefined;
  let terminalOutcome: "blocked" | undefined;
  try {
    const {
      resolveAcpAgentPolicyError,
      resolveAcpDispatchPolicyError,
      resolveAcpExplicitTurnPolicyError,
    } = await loadAcpPolicyRuntime();
    const turnPolicyError =
      params.opts.acpTurnSource === "manual_spawn"
        ? resolveAcpExplicitTurnPolicyError(params.cfg)
        : resolveAcpDispatchPolicyError(params.cfg);
    if (turnPolicyError) {
      terminalOutcome = "blocked";
      throw turnPolicyError;
    }
    const acpAgent = normalizeAgentId(
      params.acpResolution.meta.agent || resolveAgentIdFromSessionKey(params.sessionKey),
    );
    const agentPolicyError = resolveAcpAgentPolicyError(params.cfg, acpAgent);
    if (agentPolicyError) {
      terminalOutcome = "blocked";
      throw agentPolicyError;
    }

    const acpImageAttachments = resolveInlineAgentImageAttachments(params.opts.images);
    assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
    const admittedRunContext = await params.preparedRunAdmission.admit("acp");
    const isTurnActive = () => {
      if (
        params.opts.abortSignal?.aborted === true ||
        getAdmittedRunDelegatedAuthority(admittedRunContext) === undefined
      ) {
        return false;
      }
      try {
        assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
        return true;
      } catch {
        return false;
      }
    };
    const asksInSpawnedThread =
      params.opts.acpTurnSource === "manual_spawn" && params.opts.deliver === true;
    const turnSource = {
      channel: params.opts.runContext?.messageChannel ?? params.opts.messageChannel,
      to: params.opts.runContext?.currentChannelId ?? params.opts.to,
      accountId: params.opts.runContext?.accountId ?? params.opts.accountId,
      threadId: params.opts.runContext?.currentThreadTs ?? params.opts.threadId,
    };
    const assertTurnActive = () => {
      if (!isTurnActive()) {
        throw new Error("The agent run ended. Start a new turn to retry.");
      }
    };
    const questionCaller = createAdmittedGatewayToolCallerIdentity({
      admittedRunContext,
      receiptAuthority: assertTurnActive,
      agentId: params.sessionAgentId,
      sessionKey: params.sessionKey,
      turnSourceChannel: turnSource.channel,
      turnSourceTo: turnSource.to,
      turnSourceAccountId: turnSource.accountId,
      turnSourceThreadId: turnSource.threadId,
    });
    const onElicitation: AcpElicitationHandler = async (request, context) => {
      const thread =
        asksInSpawnedThread && !resolveAcpDispatchPolicyError(params.cfg)
          ? await resolveSpawnThreadQuestionDelivery({
              cfg: params.cfg,
              opts: params.opts,
              sessionKey: params.sessionKey,
              sessionEntry: params.sessionEntry,
            })
          : undefined;
      const ask = createLazyAcpElicitationHandler({
        sourceSessionKey: params.opts.inputProvenance?.sourceSessionKey ?? params.sessionKey,
        targetSessionKey: params.sessionKey,
        outerRequestId: params.runId,
        agentId: params.sessionAgentId,
        runId: params.runId,
        declineSecretInput: !thread,
        delivery: {
          channelAnswerScope: thread?.channelAnswerScope ?? NO_ACP_CHANNEL_ANSWER_SCOPE,
          onBlockReply: async (payload, delivery) => {
            if (!isTurnActive()) {
              throw new Error("ACP input request is no longer active.");
            }
            if (payload.text) {
              attemptExecutionRuntime.emitAcpRuntimeEvent({
                ...runtimeEventContext,
                event: { type: "status", text: payload.text, tag: "elicitation" },
              });
            }
            await thread?.prompt.send(payload, {
              signal: delivery?.abortSignal ?? context.signal,
            });
          },
        },
        isActive: isTurnActive,
      });
      const answerAuthority = createAgentQuestionAnswerAuthority({
        sessionKey: params.sessionKey,
        questionAnswerPrincipalKey: thread?.answerPrincipalKey ?? null,
        fingerprint: undefined,
        project: () => undefined,
        assertActive: assertTurnActive,
      });
      return await withAgentQuestionAnswerAuthority(answerAuthority, () =>
        questionCaller
          ? withGatewayToolCallerIdentity(questionCaller, () => ask(request, context))
          : withoutGatewayToolCallerIdentity(() => ask(request, context)),
      );
    };
    const approvals = createAcpTurnApprovals({
      admittedRunContext,
      agentId: params.sessionAgentId,
      sessionKey: params.sessionKey,
      turnSource,
      isActive: isTurnActive,
    });
    const runContext = params.opts.runContext;
    const toolLoopback = createAcpTurnToolLoopback({
      admittedRunContext,
      runId: params.runId,
      config: params.cfg,
      agentId: params.sessionAgentId,
      sessionKey: params.sessionKey,
      sessionId: params.sessionId,
      sessionEntry: params.sessionEntry,
      storePath: params.storePath,
      workspaceDir: params.workspaceDir,
      toolsAllow: params.opts.toolsAllow,
      inputProvenance: params.opts.inputProvenance,
      userTurnTranscriptRecorder: params.opts.userTurnTranscriptRecorder,
      spawnedBy: params.opts.spawnedBy ?? undefined,
      requester: {
        channel: runContext?.messageChannel ?? params.opts.messageChannel,
        accountId: runContext?.accountId ?? params.opts.accountId,
        to: runContext?.currentChannelId ?? params.opts.to,
        threadId: runContext?.currentThreadTs ?? params.opts.threadId,
        senderId: runContext?.senderId ?? undefined,
        senderName: runContext?.senderName ?? undefined,
        senderUsername: runContext?.senderUsername ?? undefined,
        senderE164: runContext?.senderE164 ?? undefined,
        groupId: runContext?.groupId ?? undefined,
      },
      isActive: isTurnActive,
    });
    await params.acpManager.runTurn({
      admittedRunContext,
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      agentId: params.sessionAgentId,
      provenance: params.provenance,
      text: params.body,
      attachments: acpImageAttachments.length > 0 ? acpImageAttachments : undefined,
      mode: "prompt",
      requestId: params.runId,
      signal: params.opts.abortSignal,
      onElicitation,
      approvals,
      toolLoopback,
      onBeforePrompt: async () => {
        const recorder = params.opts.userTurnTranscriptRecorder;
        if (recorder && !recorder.hasPersisted() && !(await recorder.persistApproved())) {
          throw new Error("ACP input could not enter the session transcript");
        }
        await params.opts.onExecutionStarted?.();
        const assertCurrent = () => {
          assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration);
          params.opts.abortSignal?.throwIfAborted();
          if (!getAdmittedRunDelegatedAuthority(admittedRunContext)) {
            throw new Error("This agent run is no longer active. Start a new turn to retry.");
          }
        };
        assertCurrent();
        await recorder?.captureModelPromptProjection?.(params.body, assertCurrent);
      },
      onLifecycle: (event) => {
        if (event.type === "prompt_submitted") {
          attemptExecutionRuntime.emitAcpPromptSubmitted({
            runId: params.runId,
            sessionKey: params.sessionKey,
            at: event.at,
          });
        }
      },
      onEvent: (event) => {
        if (event.type !== "text_delta") {
          attemptExecutionRuntime.emitAcpRuntimeEvent({
            ...runtimeEventContext,
            event,
          });
        }
        if (event.type === "done") {
          stopReason = event.stopReason;
          resultStatus = event.status;
          return;
        }
        if (
          event.type !== "text_delta" ||
          (event.stream && event.stream !== "output") ||
          !event.text
        ) {
          return;
        }
        const visibleUpdate = visibleTextAccumulator.consume(event.text);
        if (visibleUpdate) {
          attemptExecutionRuntime.emitAcpAssistantDelta({
            runId: params.runId,
            text: visibleUpdate.text,
            delta: visibleUpdate.delta,
          });
        }
      },
    });
    if (isAgentRunRestartAbortReason(params.opts.abortSignal?.reason)) {
      throw params.opts.abortSignal?.reason;
    }
  } catch (error) {
    const { toAcpRuntimeError } = await loadAcpRuntimeErrorsRuntime();
    const acpError = toAcpRuntimeError({
      error,
      fallbackCode: "ACP_TURN_FAILED",
      fallbackMessage: "ACP turn failed before completion.",
    });
    attemptExecutionRuntime.emitAcpLifecycleError({
      ...runtimeEventContext,
      error: acpError,
      terminalReply: visibleTextAccumulator.finalizeReplySnapshot(),
      ...(terminalOutcome ? { terminalOutcome } : {}),
    });
    throw acpError;
  }

  const lifecycleEndFields = attemptExecutionRuntime.resolveAcpLifecycleEndFields(
    params.opts.abortSignal,
    stopReason,
    resultStatus,
  );
  const endFields =
    lifecycleEndFields.aborted || normalizeOptionalLowercaseString(stopReason) !== "max_tokens"
      ? lifecycleEndFields
      : ({
          stopReason: "max_tokens",
          status: "failed",
          error: ACP_OUTPUT_LIMIT_NOTICE_TEXT,
        } as const);
  const finalTextRaw = visibleTextAccumulator.finalizeRaw();
  const finalText = visibleTextAccumulator.finalize();
  const terminalReply = visibleTextAccumulator.finalizeReplySnapshot();
  let sessionEntry = params.sessionEntry;
  try {
    const { resolveAcpSessionCwd } = await loadAcpSessionIdentifiersRuntime();
    const internalSource = params.suppressVisibleSessionEffects
      ? resolveInternalSessionEffectsSource({
          agentId: params.sessionAgentId,
          sessionId: params.sessionId,
          sessionKey: params.sessionKey,
          storePath: params.storePath,
        })
      : undefined;
    const internalTarget = params.suppressVisibleSessionEffects
      ? await prepareInternalSessionEffectsSession({
          agentId: params.sessionAgentId,
          cwd: resolveAcpSessionCwd(params.acpResolution.meta) ?? params.workspaceDir,
          runId: params.runId,
          source: internalSource,
          storePath: params.storePath,
        })
      : undefined;
    params.trackInternalModelRunTarget(internalTarget);
    const transcriptResult = await attemptExecutionRuntime.persistAcpTurnTranscript({
      assistantIdempotencyKey: params.runId,
      body: params.body,
      transcriptBody: params.transcriptBody,
      inputProvenance: params.opts.inputProvenance,
      privateCompletion: params.opts.privateCompletion,
      userTurnTranscriptRecorder: params.opts.userTurnTranscriptRecorder,
      ...(!params.opts.userTurnTranscriptRecorder &&
      params.opts.suppressPromptPersistence !== true &&
      params.opts.transcriptMedia?.length
        ? {
            userInput: {
              text: params.transcriptBody,
              media: params.opts.transcriptMedia,
            },
          }
        : {}),
      finalText: finalTextRaw,
      terminalOutcome: buildAgentRunTerminalOutcomeFromLifecycleEvent({
        phase: "end",
        data: endFields,
      }),
      sessionId: internalTarget?.sessionId ?? params.sessionId,
      sessionKey: internalTarget?.sessionKey ?? params.sessionKey,
      sessionEntry: internalTarget?.sessionEntry ?? sessionEntry,
      sessionStore: params.suppressVisibleSessionEffects ? undefined : params.sessionStore,
      storePath: internalTarget?.storePath ?? params.storePath,
      sessionAgentId: internalTarget?.agentId ?? params.sessionAgentId,
      threadId: params.opts.threadId,
      sessionCwd: resolveAcpSessionCwd(params.acpResolution.meta) ?? params.workspaceDir,
      config: params.cfg,
      runId: params.runId,
    });
    if (!internalTarget) {
      sessionEntry = transcriptResult.sessionEntry;
    }
  } catch (error) {
    log.warn(
      `ACP transcript persistence failed for ${params.sessionKey}: ${formatErrorMessage(error)}`,
    );
  }
  const restartAbortReason = params.opts.abortSignal?.reason;
  if (isAgentRunRestartAbortReason(restartAbortReason)) {
    attemptExecutionRuntime.emitAcpLifecycleError({
      ...runtimeEventContext,
      error: restartAbortReason,
      terminalReply,
    });
    throw restartAbortReason;
  }
  const expectation =
    resolveCommandReplyExpectation({
      cfg: params.cfg,
      sessionKey: params.sessionKey,
      sessionEntry: params.sessionEntry,
      messageChannel:
        params.opts.runContext?.messageChannel ??
        params.opts.messageProvider ??
        params.opts.channel,
      opts: params.opts,
    }) ?? "required";
  if (
    resultStatus !== "cancelled" &&
    !params.opts.abortSignal?.aborted &&
    resolveReplyCompletion(
      expectation,
      terminalReply.disposition === "visible" ? "ready" : terminalReply.disposition,
    ).outcome === "missing"
  ) {
    const { toAcpRuntimeError } = await loadAcpRuntimeErrorsRuntime();
    const error = toAcpRuntimeError({
      error: new Error("ACP backend returned an empty response."),
      fallbackCode: "ACP_TURN_FAILED",
      fallbackMessage: "ACP backend returned an empty response.",
    });
    attemptExecutionRuntime.emitAcpLifecycleError({
      ...runtimeEventContext,
      error,
      terminalReply,
    });
    throw error;
  }
  attemptExecutionRuntime.emitAcpLifecycleEnd({
    ...lifecycleContext,
    toolTracker: acpToolTracker,
    endFields,
    terminalReply,
  });

  const result = attemptExecutionRuntime.buildAcpResult({
    payloadText: finalText,
    terminalReply,
    startedAt,
    stopReason,
    resultStatus,
    abortSignal: params.opts.abortSignal,
  });
  await params.opts.beforeTerminalDelivery?.();
  const { deliverAgentCommandResult } = await loadDeliveryRuntime();
  const deliveryResult = await deliverAgentCommandResult({
    cfg: params.cfg,
    deps: params.deps,
    runtime: params.runtime,
    opts: params.opts,
    suppressionReason: resultStatus === "cancelled" ? "cancelled" : undefined,
    outboundSession: params.outboundSession,
    sessionEntry,
    result,
    payloads: result.payloads,
    assertDeliveryCurrent: () =>
      assertAgentRunLifecycleGenerationCurrent(params.lifecycleGeneration),
  });
  const outcome = buildAgentRunTerminalOutcomeFromLifecycleEvent({
    phase: "end",
    data: { status: resultStatus, stopReason, ...endFields },
    abortSignal: params.opts.abortSignal,
  });
  return recordAgentRunTerminalOutcome(
    deliveryResult,
    classifyAgentRunTerminalOutcome(outcome) === "success" ? "completed" : "failed",
    outcome.error,
  );
}
