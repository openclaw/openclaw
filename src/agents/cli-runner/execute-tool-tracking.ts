import { getInternalToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
import { bindCliDeliveryMirrorCheckpoint } from "../../config/sessions/session-message-rewrite.js";
import {
  beginMcpLoopbackToolCallCapture,
  clearMcpLoopbackToolCallCapture,
  type McpLoopbackToolCallStart,
  waitForMcpLoopbackToolCallCaptureIdle,
} from "../../gateway/mcp-http.loopback-runtime.js";
import type { CliBackendTurnInterrupt } from "../../plugins/cli-backend.types.js";
import {
  normalizeAcceptedSessionSpawnResult,
  type AcceptedSessionSpawn,
} from "../accepted-session-spawn.js";
import type {
  CliOutput,
  CliToolResultDelta,
  CliToolUseStartDelta,
} from "../cli-output-contracts.js";
import { classifyMessagingToolResult } from "../embedded-agent-message-tool-result.js";
import { extractMessagingToolSourceReplyPayload } from "../embedded-agent-messaging-extraction.js";
import { isMessagingTool, isMessagingToolDeliveryAction } from "../embedded-agent-messaging.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "../embedded-agent-messaging.types.js";
import {
  extractToolResultMediaArtifact,
  filterToolResultMediaUrls,
} from "../embedded-agent-tool-media.js";
import { isCronAddAction } from "../harness/tool-result-facts.js";
import type { McpConnectAction } from "../mcp-connect-action.js";
import { isOptionalTopLevelSettleWake } from "../reply-completion.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { readToolEffectReceipt } from "../tool-effect-receipt.js";
import { observeCronExecRecovery } from "../tool-error-summary.js";
import { readToolResultDetails } from "../tool-result-error.js";
import { isAutomationsToolName } from "../tools/automations-tool-name.js";
import { closeCliLiveSession } from "./cli-live-session-registry.js";
import { captureCliMcpStartup } from "./completion-mcp-startup.js";
import {
  attachCliMessagingDeliveryEvidence,
  projectCliMessagingDeliveryEvidence,
} from "./delivery-evidence.js";
import * as Deadline from "./execute-ask-user-deadline.js";
import { matchesCliLoopbackCall } from "./execute-ask-user-deadline.js";
import {
  appendUniqueCliMessagingEvidence,
  recordCliMessagingTarget,
  CLI_MESSAGING_EVIDENCE_MAX_CALLS,
  extractCliMessagingContent,
  extractCliMessagingTarget,
  isPreparedCliInternalSourceReply,
  projectVisibleCliMessagingEvidence,
} from "./execute-messaging.js";
import {
  type CliTerminalSourceReply,
  createCliTurnInterruptRequest,
  createCliYieldTurnEnd,
} from "./execute-turn-interrupt.js";
import { recordCliMcpSkillRead } from "./skills-prompt.js";
import type { PreparedCliRunContext } from "./types.js";

const CLI_LOOPBACK_CORRELATION_MAX_CALLS = 64;
export const CLI_MCP_DELIVERY_DRAIN_GRACE_MS = 5_000;
type ActiveCliTool = Deadline.ActiveCliTool;
type CliLoopbackCall = Deadline.CliLoopbackCall;

export function createCliToolTracking(context: PreparedCliRunContext) {
  const { mcpClientGrantCapture } = context.preparedBackend;
  const turnInputs = [
    context.params.promptOrigin === "host" || context.params.trigger === "memory"
      ? undefined
      : context.params.userTurnTranscriptRecorder,
  ];
  let gatewayCaptureKey: string | undefined;
  let bindStartup: ReturnType<typeof captureCliMcpStartup>;
  let yieldAcknowledgment: string | undefined;
  const turnInterrupt = createCliTurnInterruptRequest();
  const yieldTurnEnd = createCliYieldTurnEnd(turnInterrupt, {
    isOptionalSettleWake: () => isOptionalTopLevelSettleWake(context.params),
  });
  const shouldSuppressAssistantOutput = yieldTurnEnd.suppressesAssistantOutput;
  let didSendViaMessagingTool = false;
  let didDeliverSourceReplyViaMessageTool = false;
  let sourceReplyDelivered: true | undefined;
  let terminalSourceReply: CliTerminalSourceReply | undefined;
  let cliSessionId: string | undefined;
  const deliveryKeys = new WeakMap<CliLoopbackCall, string>();
  const deliveryCheckpoints: NonNullable<CliOutput["deliveryCheckpoints"]> = [];
  let deliveryWrites = Promise.resolve();
  let deliveryWriteError: unknown;
  let latestStartedTool: CliLoopbackCall | string | undefined;
  const observeToolResult = (
    call: CliLoopbackCall | undefined,
    cliToolCallId?: string,
    alreadyObserved = false,
  ) => {
    const isLatest =
      (call !== undefined && latestStartedTool === call) ||
      (cliToolCallId !== undefined && latestStartedTool === cliToolCallId);
    if (!isLatest && !alreadyObserved) {
      terminalSourceReply = undefined;
      latestStartedTool = undefined;
    }
    return isLatest;
  };
  let inFlightUnclassifiedMcpRequests = 0;
  let inFlightMessagingToolCalls = 0;
  const inFlightPreparedMessagingCalls = new Set<McpLoopbackToolCallStart>();
  const pendingMessagingCalls = new Map<
    string,
    { toolName: string; args: Record<string, unknown>; target?: MessagingToolSend }
  >();
  const cliLoopbackCalls: CliLoopbackCall[] = [];
  const activeCliTools = new Map<string, ActiveCliTool>();
  let cliLoopbackCorrelationOverflowed = false;
  const askUserDeadlines = Deadline.createAskUserDeadlineTracking(
    activeCliTools,
    () => cliLoopbackCorrelationOverflowed,
  );
  const messagingToolSentTexts = new Set<string>();
  const messagingToolSentMediaUrls = new Set<string>();
  const messagingToolSentTargets = new Map<string, MessagingToolSend>();
  const messagingToolSourceReplyPayloads: MessagingToolSourceReplyPayload[] = [];
  const toolMediaUrls = new Set<string>();
  let toolAudioAsVoice = false;
  let toolTrustedLocalMedia = false;
  const acceptedSessionSpawns: AcceptedSessionSpawn[] = [];
  let latestMcpConnectAction: McpConnectAction | undefined;
  let successfulCronAdds = 0;
  const markCliLoopbackCallsAmbiguous = (
    calls: CliLoopbackCall[],
    activeEntries = Array.from(activeCliTools.entries()).filter(
      ([, activeTool]) =>
        activeTool.loopbackCall !== undefined && calls.includes(activeTool.loopbackCall),
    ),
  ) => {
    const groups = new Set<Deadline.CliLoopbackAmbiguityGroup>();
    for (const call of calls) {
      if (call.ambiguityGroup) {
        groups.add(call.ambiguityGroup);
      }
    }
    for (const [, activeTool] of activeEntries) {
      if (activeTool.ambiguityGroup) {
        groups.add(activeTool.ambiguityGroup);
      }
    }
    const group = groups.values().next().value ?? new Set<CliLoopbackCall>();
    for (const existing of groups) {
      if (existing === group) {
        continue;
      }
      for (const call of existing) {
        call.ambiguityGroup = group;
        group.add(call);
      }
      for (const activeTool of activeCliTools.values()) {
        if (activeTool.ambiguityGroup === existing) {
          activeTool.ambiguityGroup = group;
        }
      }
      existing.clear();
    }
    for (const call of calls) {
      call.ambiguous = true;
      call.ambiguityGroup = group;
      group.add(call);
    }
    for (const [, activeTool] of activeEntries) {
      activeTool.loopbackAmbiguous = true;
      activeTool.ambiguityGroup = group;
    }
    askUserDeadlines.refresh();
  };
  const matchingActiveCliTools = (call: McpLoopbackToolCallStart): Array<[string, ActiveCliTool]> =>
    Array.from(activeCliTools.entries()).filter(([, activeTool]) =>
      matchesCliLoopbackCall(activeTool.toolName, activeTool.args, call),
    );
  const markCliLoopbackSignatureAmbiguous = (call: McpLoopbackToolCallStart) => {
    const calls = cliLoopbackCalls.filter((candidate) =>
      matchesCliLoopbackCall(call.toolName, call.args, candidate.admitted),
    );
    markCliLoopbackCallsAmbiguous(calls, matchingActiveCliTools(call));
  };
  const retainCliLoopbackCall = (call: McpLoopbackToolCallStart) => {
    if (cliLoopbackCalls.length >= CLI_LOOPBACK_CORRELATION_MAX_CALLS) {
      cliLoopbackCorrelationOverflowed = true;
      for (const activeTool of activeCliTools.values()) {
        if (activeTool.loopbackCall || activeTool.toolName.startsWith("mcp__")) {
          activeTool.loopbackAmbiguous = true;
        }
      }
      cliLoopbackCalls.length = 0;
      askUserDeadlines.refresh();
      return undefined;
    }
    const retained: CliLoopbackCall = { admitted: call, current: call, ambiguous: false };
    cliLoopbackCalls.push(retained);
    return retained;
  };
  const bindCliLoopbackCall = (
    call: CliLoopbackCall,
    toolCallId: string,
    activeTool: ActiveCliTool,
  ) => {
    call.boundToolCallId = toolCallId;
    activeTool.loopbackCall = call;
    activeTool.loopbackAmbiguous ||= call.ambiguous;
    if (call.ambiguityGroup) {
      activeTool.ambiguityGroup = call.ambiguityGroup;
    }
    askUserDeadlines.refresh();
  };
  const removeCliLoopbackCall = (call: CliLoopbackCall | undefined) => {
    if (!call) {
      return;
    }
    const index = cliLoopbackCalls.indexOf(call);
    if (index >= 0) {
      cliLoopbackCalls.splice(index, 1);
    }
  };
  const retireCliLoopbackCorrelation = (activeTool: ActiveCliTool | undefined) => {
    removeCliLoopbackCall(activeTool?.loopbackCall);
    const group = activeTool?.ambiguityGroup;
    if (!group) {
      return;
    }
    for (const active of activeCliTools.values()) {
      if (active.ambiguityGroup === group) {
        return;
      }
    }
    for (const call of group) {
      if (call.boundToolCallId === undefined && cliLoopbackCalls.includes(call)) {
        return;
      }
    }
    for (const call of group) {
      removeCliLoopbackCall(call);
    }
    group.clear();
  };
  const commitMessagingToolResult = (params: {
    toolName: string;
    target?: MessagingToolSend;
    args: Record<string, unknown>;
    result?: unknown;
    isError: boolean;
    isLatestToolResult: boolean;
  }) => {
    const classified = classifyMessagingToolResult({ ...params, route: context.params });
    if (!classified) {
      return undefined;
    }
    const {
      isMessagingSend,
      sourceReplyPayload,
      confirmedTarget,
      currentSourceReply: deliveredCurrentSourceReply,
      sourceReplyFinal,
      progress,
    } = classified;
    didSendViaMessagingTool = true;
    if (classified.sourceReplyDelivered) {
      sourceReplyDelivered = true;
    }
    const toolArgs = params.args;
    const content = isMessagingSend ? extractCliMessagingContent(toolArgs, params.result) : {};
    if (params.isLatestToolResult) {
      terminalSourceReply =
        deliveredCurrentSourceReply && sourceReplyFinal === true
          ? {
              mirrorKey: sourceReplyPayload?.transcriptOwner
                ? sourceReplyPayload.idempotencyKey
                : undefined,
            }
          : undefined;
    }
    if (isMessagingSend) {
      if (content.text && !progress) {
        appendUniqueCliMessagingEvidence(messagingToolSentTexts, [content.text]);
      }
      appendUniqueCliMessagingEvidence(messagingToolSentMediaUrls, content.mediaUrls ?? []);
    }
    if (deliveredCurrentSourceReply || (sourceReplyPayload && sourceReplyFinal)) {
      didDeliverSourceReplyViaMessageTool ||= deliveredCurrentSourceReply && !progress;
      yieldTurnEnd.markDelivered(deliveredCurrentSourceReply);
      const payload = isMessagingSend
        ? sourceReplyPayload
        : extractMessagingToolSourceReplyPayload(params.result);
      if (payload) {
        if (messagingToolSourceReplyPayloads.length >= CLI_MESSAGING_EVIDENCE_MAX_CALLS) {
          messagingToolSourceReplyPayloads.shift();
        }
        messagingToolSourceReplyPayloads.push({
          ...payload,
          ...(sourceReplyFinal !== undefined ? { sourceReplyFinal } : {}),
        });
      }
    }
    if (confirmedTarget) {
      recordCliMessagingTarget(messagingToolSentTargets, {
        ...confirmedTarget,
        ...content,
        ...(sourceReplyFinal !== undefined ? { sourceReplyFinal } : {}),
      });
    }
    return !params.isError && !classified.partialDelivery && sourceReplyPayload?.transcriptOwner
      ? sourceReplyPayload.idempotencyKey
      : undefined;
  };
  const beginGatewayCapture = (captureKey: string | undefined, assertCurrent: () => void) => {
    if (!captureKey || gatewayCaptureKey === captureKey) {
      return;
    }
    if (gatewayCaptureKey) {
      throw new Error("CLI MCP capture key changed during an active attempt");
    }
    mcpClientGrantCapture?.activate(captureKey, assertCurrent, () =>
      turnInputs.flatMap((recorder) => recorder?.getPersistedMessage?.() ?? []),
    );
    gatewayCaptureKey = captureKey;
    const isPotentialDelivery = (toolName: string) =>
      isMessagingTool(stripOpenClawMcpToolPrefix(toolName));
    const isPreparedDelivery = (toolName: string, toolArgs: Record<string, unknown>) =>
      toolArgs.dryRun !== true &&
      isMessagingToolDeliveryAction(stripOpenClawMcpToolPrefix(toolName), toolArgs);
    beginMcpLoopbackToolCallCapture({
      captureKey,
      onYield: (_message, acknowledgment) => {
        yieldTurnEnd.markYielded();
        yieldAcknowledgment = acknowledgment;
      },
      onRequestStart: () => {
        inFlightUnclassifiedMcpRequests += 1;
      },
      onRequestClassified: () => {
        inFlightUnclassifiedMcpRequests = Math.max(0, inFlightUnclassifiedMcpRequests - 1);
      },
      onToolCallStart: (call) => {
        terminalSourceReply = undefined;
        const retained = retainCliLoopbackCall(call);
        latestStartedTool = retained;
        const candidates = matchingActiveCliTools(call);
        let matched =
          retained &&
          candidates.length === 1 &&
          !candidates[0]?.[1].loopbackCall &&
          !candidates[0]?.[1].loopbackAmbiguous
            ? candidates[0]
            : undefined;
        if (retained && matched) {
          bindCliLoopbackCall(retained, matched[0], matched[1]);
        } else if (retained && candidates.length > 0) {
          markCliLoopbackSignatureAmbiguous(call);
          matched = candidates.find(([, activeTool]) => !activeTool.loopbackCall);
          if (matched) {
            bindCliLoopbackCall(retained, matched[0], matched[1]);
          }
        }
        if (isPotentialDelivery(call.toolName)) {
          inFlightMessagingToolCalls += 1;
        }
        return matched?.[0];
      },
      onToolCallUpdate: ({ previous, current }) => {
        const candidates = cliLoopbackCalls.filter((candidate) =>
          matchesCliLoopbackCall(previous.toolName, previous.args, candidate.current),
        );
        const candidate = candidates.at(0);
        if (candidates.length === 1 && candidate && !candidate.ambiguous) {
          candidate.current = current;
          const toolName = stripOpenClawMcpToolPrefix(current.toolName);
          askUserDeadlines.update(candidate, toolName, current.args);
        } else if (candidates.length > 0) {
          markCliLoopbackCallsAmbiguous(candidates);
        }
        inFlightPreparedMessagingCalls.delete(previous);
        const wasDelivery = isPotentialDelivery(previous.toolName);
        const isDelivery = isPreparedDelivery(current.toolName, current.args);
        if (wasDelivery !== isDelivery) {
          inFlightMessagingToolCalls = Math.max(
            0,
            inFlightMessagingToolCalls + (isDelivery ? 1 : -1),
          );
        }
        if (isDelivery) {
          inFlightPreparedMessagingCalls.add(current);
        }
      },
      onToolCallFinish: (call, { prepared }) => {
        const isDelivery = prepared
          ? isPreparedDelivery(call.toolName, call.args)
          : isPotentialDelivery(call.toolName);
        if (isDelivery) {
          inFlightMessagingToolCalls = Math.max(0, inFlightMessagingToolCalls - 1);
        }
        inFlightPreparedMessagingCalls.delete(call);
      },
      onToolCallResult: (call) => {
        const terminalOutcome: Deadline.CliToolTerminalOutcome =
          call.outcome === "blocked"
            ? { outcome: call.outcome, deniedReason: call.deniedReason }
            : {
                outcome: call.outcome,
                resultContentSource: getInternalToolResultContentSource(call.result),
              };
        if (terminalOutcome.resultContentSource) {
          context.params.onToolResultTaint?.();
          if (context.turnTaint) {
            context.turnTaint.observed = true;
          }
        }
        const correlated = call.correlationId
          ? cliLoopbackCalls.find((candidate) => candidate.boundToolCallId === call.correlationId)
          : undefined;
        const candidates = correlated
          ? [correlated]
          : cliLoopbackCalls.filter((candidate) =>
              matchesCliLoopbackCall(call.toolName, call.args, candidate.current),
            );
        const toolName = stripOpenClawMcpToolPrefix(call.toolName);
        if (
          context.params.trigger === "cron" &&
          context.params.modelWorkState?.pendingCronExecDenial &&
          call.outcome === "completed" &&
          readToolEffectReceipt(call.result)?.state !== "not_started"
        ) {
          observeCronExecRecovery(
            context.params.modelWorkState,
            toolName,
            readToolResultDetails(call.result),
          );
        }
        if (candidates.length === 1 && candidates[0]) {
          const candidate = candidates[0];
          candidate.outcome = terminalOutcome;
          Deadline.recordCliLoopbackPresentation(candidate, toolName, call);
        } else if (candidates.length > 1) {
          markCliLoopbackCallsAmbiguous(candidates);
        }
        if (
          call.outcome === "completed" &&
          (call.toolName === "read" || call.toolName === "skills_read")
        ) {
          recordCliMcpSkillRead(context, call);
        }
        const acceptedSessionSpawn =
          toolName === "sessions_spawn" && call.outcome === "completed"
            ? normalizeAcceptedSessionSpawnResult(call.result)
            : null;
        if (
          acceptedSessionSpawn &&
          acceptedSessionSpawns.length < CLI_LOOPBACK_CORRELATION_MAX_CALLS
        ) {
          acceptedSessionSpawns.push(acceptedSessionSpawn);
          bindStartup?.(acceptedSessionSpawn);
        }
        if (
          call.outcome === "completed" &&
          isAutomationsToolName(toolName) &&
          isCronAddAction(call.args)
        ) {
          successfulCronAdds += 1;
        }
        const candidate = candidates.length === 1 ? candidates[0] : undefined;
        const isLatestToolResult = observeToolResult(candidate, candidate?.boundToolCallId);
        yieldTurnEnd.observe(toolName, call);
        latestMcpConnectAction = Deadline.readCliCallMcpConnect(call) ?? latestMcpConnectAction;
        if (isMessagingToolDeliveryAction(toolName, call.args)) {
          const mirrorKey = commitMessagingToolResult({
            toolName,
            target: extractCliMessagingTarget(context, toolName, call.args),
            args: call.args,
            result: "result" in call ? call.result : undefined,
            isError: call.outcome !== "completed",
            isLatestToolResult,
          });
          if (candidate && !candidate.ambiguous && mirrorKey) {
            deliveryKeys.set(candidate, mirrorKey);
          }
        } else if (call.outcome === "completed") {
          const artifact = extractToolResultMediaArtifact(call.result);
          const mediaUrls = artifact
            ? filterToolResultMediaUrls(toolName, artifact.mediaUrls, call.result)
            : [];
          appendUniqueCliMessagingEvidence(toolMediaUrls, mediaUrls);
          if (mediaUrls.length > 0) {
            toolAudioAsVoice ||= artifact?.audioAsVoice === true;
            toolTrustedLocalMedia ||= artifact?.trustedLocalMedia === true;
          }
        }
      },
    });
  };
  const handleCliToolUseStart = (event: CliToolUseStartDelta) => {
    terminalSourceReply = undefined;
    latestStartedTool = event.toolCallId;
    if (event.kind !== "server_tool_use") {
      const activeTool: ActiveCliTool = {
        toolName: event.name,
        args: event.args,
        loopbackAmbiguous: cliLoopbackCorrelationOverflowed && event.name.startsWith("mcp__"),
      };
      activeCliTools.set(event.toolCallId, activeTool);
      const admittedCall = {
        toolName: stripOpenClawMcpToolPrefix(event.name),
        args: event.args,
      };
      const pendingCandidates = cliLoopbackCalls.filter(
        (candidate) =>
          candidate.boundToolCallId === undefined &&
          matchesCliLoopbackCall(event.name, event.args, candidate.admitted),
      );
      const hasAssociatedPeer = matchingActiveCliTools(admittedCall).some(
        ([toolCallId, peer]) =>
          toolCallId !== event.toolCallId &&
          (peer.loopbackCall !== undefined || peer.loopbackAmbiguous),
      );
      const pending = pendingCandidates[0];
      if (hasAssociatedPeer || pendingCandidates.length > 1 || pending?.ambiguous) {
        markCliLoopbackSignatureAmbiguous(admittedCall);
      }
      if (pending) {
        bindCliLoopbackCall(pending, event.toolCallId, activeTool);
      }
    }
    const toolName = stripOpenClawMcpToolPrefix(event.name);
    if (
      event.kind === "server_tool_use" ||
      gatewayCaptureKey ||
      event.args.dryRun === true ||
      !isMessagingToolDeliveryAction(toolName, event.args)
    ) {
      return;
    }
    if (pendingMessagingCalls.size >= CLI_MESSAGING_EVIDENCE_MAX_CALLS) {
      const oldestToolCallId = pendingMessagingCalls.keys().next().value;
      if (oldestToolCallId !== undefined) {
        pendingMessagingCalls.delete(oldestToolCallId);
        didSendViaMessagingTool = true;
      }
    }
    pendingMessagingCalls.set(event.toolCallId, {
      toolName,
      args: event.args,
      target: extractCliMessagingTarget(context, toolName, event.args),
    });
  };
  const handleCliToolResult = (event: CliToolResultDelta) => {
    const activeTool = activeCliTools.get(event.toolCallId);
    const isLatestToolResult = observeToolResult(
      activeTool?.loopbackCall,
      event.toolCallId,
      activeTool?.loopbackCall?.outcome !== undefined,
    );
    yieldTurnEnd.onToolResult(activeTool?.toolName ?? event.name, event.isError);
    if (activeTool?.loopbackCall) {
      askUserDeadlines.clear(activeTool.loopbackCall);
    }
    activeCliTools.delete(event.toolCallId);
    retireCliLoopbackCorrelation(activeTool);
    const pending = pendingMessagingCalls.get(event.toolCallId);
    let mirrorKey = activeTool?.loopbackCall
      ? deliveryKeys.get(activeTool.loopbackCall)
      : undefined;
    if (pending) {
      pendingMessagingCalls.delete(event.toolCallId);
      mirrorKey = commitMessagingToolResult({
        ...pending,
        result: event.result,
        isError: event.isError,
        isLatestToolResult,
      });
    }
    const checkpoint = event.nativeCheckpoint;
    if (
      mirrorKey &&
      cliSessionId &&
      checkpoint?.assistantId &&
      !event.isError &&
      !activeTool?.loopbackAmbiguous
    ) {
      const delivery = {
        mirrorKey,
        cliSessionId,
        toolCallId: event.toolCallId,
        assistantId: checkpoint.assistantId,
        resultId: checkpoint.resultId,
      };
      deliveryCheckpoints.push(delivery);
      const run = context.params;
      if (run.persistAssistantTranscript && run.sessionKey) {
        const scope = {
          agentId: run.agentId,
          sessionId: run.sessionId,
          sessionKey: run.sessionKey,
          storePath: run.storePath ?? run.sessionTarget?.storePath,
          expectedLifecycleRevision: run.expectedLifecycleRevision,
          expectedWriterRunId: run.expectedWriterRunId,
        };
        const identity = {
          cliSessionId,
          externalId: checkpoint.resultId,
          cliAssistantId: checkpoint.assistantId,
          cliToolUseId: event.toolCallId,
        };
        deliveryWrites = deliveryWrites
          .then(async () => {
            if (
              !(await bindCliDeliveryMirrorCheckpoint(
                scope,
                delivery.mirrorKey,
                run.runId,
                identity,
              ))
            ) {
              throw new Error("CLI delivery receipt could not bind its transcript mirror");
            }
          })
          .catch((error: unknown) => {
            deliveryWriteError ??= error;
          });
      }
    }
    if (terminalSourceReply && isLatestToolResult) {
      if (!activeTool?.loopbackAmbiguous && !event.isError) {
        terminalSourceReply.nativeCheckpoint = event.nativeCheckpoint;
      }
      if (activeCliTools.size === 0) {
        turnInterrupt.request("source_reply", terminalSourceReply);
      }
    }
    return activeTool?.loopbackAmbiguous ? undefined : activeTool?.loopbackCall?.current.args;
  };
  const resolveCliLoopbackTerminalOutcome = (
    toolCallId: string,
  ): Deadline.CliToolTerminalOutcome | undefined => {
    const activeTool = activeCliTools.get(toolCallId);
    if (activeTool?.loopbackAmbiguous) {
      return { outcome: "unknown" };
    }
    return activeTool?.loopbackCall?.outcome;
  };

  const finishDeliveryTracking = async (params: {
    useManagedClaudeLiveSession: boolean;
    recordRunError: (error: unknown) => void;
  }) => {
    try {
      if (!gatewayCaptureKey && pendingMessagingCalls.size > 0) {
        const calls = Array.from(pendingMessagingCalls.values());
        const internalStates = await Promise.all(
          calls.map((call) => isPreparedCliInternalSourceReply(context, call)),
        );
        if (internalStates.some((internal) => !internal)) {
          didSendViaMessagingTool = true;
          params.recordRunError(
            new Error("CLI JSONL message tool call remained unresolved after exit"),
          );
        } else {
          params.recordRunError(
            new Error("CLI JSONL source reply call remained unresolved after exit"),
          );
        }
      }
      if (!gatewayCaptureKey) {
        return;
      }
      const captureBecameIdle = await waitForMcpLoopbackToolCallCaptureIdle(gatewayCaptureKey, {
        timeoutMs: CLI_MCP_DELIVERY_DRAIN_GRACE_MS,
      });
      if (captureBecameIdle) {
        return;
      }
      if (params.useManagedClaudeLiveSession) {
        await closeCliLiveSession(context, "mcp-capture-rotation");
      }
      const internalStates = await Promise.all(
        Array.from(inFlightPreparedMessagingCalls).map((call) =>
          isPreparedCliInternalSourceReply(context, call),
        ),
      );
      const internalCount = internalStates.filter(Boolean).length;
      const hasPotentialVisibleSend = inFlightMessagingToolCalls > internalCount;
      if (inFlightUnclassifiedMcpRequests > 0 || hasPotentialVisibleSend) {
        didSendViaMessagingTool = true;
        params.recordRunError(new Error("CLI message tool call remained in flight after exit"));
      } else if (inFlightMessagingToolCalls > 0) {
        params.recordRunError(new Error("CLI source reply call remained in flight after exit"));
      }
    } catch (error) {
      if (
        pendingMessagingCalls.size > 0 ||
        inFlightUnclassifiedMcpRequests > 0 ||
        inFlightMessagingToolCalls > 0
      ) {
        didSendViaMessagingTool = true;
      }
      params.recordRunError(error);
    } finally {
      await deliveryWrites;
      if (deliveryWriteError) {
        params.recordRunError(deliveryWriteError);
      }
    }
  };

  const finalizeCapture = (finalizeParsedTools: () => void) => {
    try {
      finalizeParsedTools();
    } finally {
      if (gatewayCaptureKey) {
        try {
          mcpClientGrantCapture?.deactivate(gatewayCaptureKey);
        } finally {
          clearMcpLoopbackToolCallCapture(gatewayCaptureKey);
        }
      }
    }
  };

  const evidence = () => ({
    ...projectVisibleCliMessagingEvidence(
      messagingToolSentTargets.values(),
      messagingToolSentTexts,
      didDeliverSourceReplyViaMessageTool,
    ),
    didSendViaMessagingTool,
    sourceReplyDelivered,
    messagingToolSentMediaUrls: [...messagingToolSentMediaUrls],
    messagingToolSourceReplyPayloads,
    toolMediaUrls: [...toolMediaUrls],
    toolAudioAsVoice,
    toolTrustedLocalMedia,
    acceptedSessionSpawns,
  });
  return {
    beginGatewayCapture,
    onSessionId(sessionId: string) {
      cliSessionId = sessionId;
    },
    onNativeTools(this: void, tools: unknown, sessionId?: string) {
      mcpClientGrantCapture?.captureNativeTools?.(tools);
      bindStartup = captureCliMcpStartup(context, tools, sessionId);
    },
    registerTurnInterrupt(this: void, interrupt: CliBackendTurnInterrupt | undefined) {
      turnInterrupt.register(interrupt);
    },
    async waitForTurnInterrupt(this: void) {
      await turnInterrupt.wait();
    },
    onAssistantRecord() {
      if (terminalSourceReply?.nativeCheckpoint) {
        terminalSourceReply = { mirrorKey: terminalSourceReply.mirrorKey };
      }
    },
    onInputSubmitted: (
      recorder?: PreparedCliRunContext["params"]["userTurnTranscriptRecorder"],
    ) => {
      turnInputs.push(recorder);
      yieldTurnEnd.beginInput();
    },
    shouldSuppressAssistantOutput,
    getActiveLoopbackAskUserDeadline: askUserDeadlines.get,
    setOnActiveLoopbackAskUserDeadlineChange: askUserDeadlines.setOnChange,
    handleCliToolUseStart,
    handleCliToolResult,
    resolveCliLoopbackTerminalOutcome,
    resolveCliLoopbackCall(toolCallId: string): Deadline.CliLoopbackCall | undefined {
      const activeTool = activeCliTools.get(toolCallId);
      const call = activeTool?.loopbackCall;
      return activeTool?.loopbackAmbiguous || call?.ambiguous ? undefined : call;
    },
    finishDeliveryTracking,
    finalizeCapture,
    withExecutionEvidence(output: CliOutput): CliOutput {
      const current = evidence();
      current.messagingToolSourceReplyPayloads = current.messagingToolSourceReplyPayloads.slice();
      return {
        ...output,
        ...(shouldSuppressAssistantOutput()
          ? {
              text: "",
              rawText: "",
              rawFinalText: "",
              textParts: undefined,
              streamedTextParts: undefined,
            }
          : {}),
        ...(yieldTurnEnd.yielded() ? { yielded: true as const } : {}),
        ...(yieldAcknowledgment ? { yieldAcknowledgment } : {}),
        ...projectCliMessagingDeliveryEvidence(current),
        ...turnInterrupt.sourceReplyEvidence(terminalSourceReply, output.resumeCheckpointId),
        ...(deliveryCheckpoints.length ? { deliveryCheckpoints: deliveryCheckpoints.slice() } : {}),
        ...(current.toolMediaUrls.length > 0 ? { toolMediaUrls: current.toolMediaUrls } : {}),
        ...(current.toolAudioAsVoice ? { toolAudioAsVoice: true } : {}),
        ...(current.toolTrustedLocalMedia ? { toolTrustedLocalMedia: true } : {}),
        ...(current.acceptedSessionSpawns.length > 0
          ? { acceptedSessionSpawns: current.acceptedSessionSpawns.slice() }
          : {}),
        ...(latestMcpConnectAction ? { latestMcpConnectAction } : {}),
        ...(successfulCronAdds > 0 ? { successfulCronAdds } : {}),
      };
    },
    attachDeliveryEvidence(error: unknown) {
      return attachCliMessagingDeliveryEvidence(error, evidence());
    },
  };
}

export type CliToolTracking = ReturnType<typeof createCliToolTracking>;
