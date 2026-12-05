import { getInternalToolResultContentSource } from "../../../packages/agent-core/src/internal-hooks.js";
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
import { getProgressPost } from "../embedded-agent-helpers/messaging-dedupe.js";
import { readEmbeddedMessageDeliveryFact } from "../embedded-agent-message-delivery.js";
import {
  isDeliveredMessageToolOnlySourceReplyResult,
  isDeliveredMessagingToolResult,
  resolveMessageToolSourceReplyFinal,
} from "../embedded-agent-message-tool-source-reply.js";
import {
  extractMessagingToolSendResult,
  extractMessagingToolSourceReplyPayload,
  isDeliveredMessagingToolSendToCurrentSource,
} from "../embedded-agent-messaging-extraction.js";
import {
  isMessagingTool,
  isMessagingToolDeliveryAction,
  isMessagingToolSendAction,
} from "../embedded-agent-messaging.js";
import type {
  MessagingToolSend,
  MessagingToolSourceReplyPayload,
} from "../embedded-agent-messaging.types.js";
import { getRunTurnTaintOwner } from "../embedded-agent-runner/run/turn-taint-state.js";
import {
  extractToolResultMediaArtifact,
  filterToolResultMediaUrls,
} from "../embedded-agent-tool-media.js";
import type { McpConnectAction } from "../mcp-connect-action.js";
import { stripOpenClawMcpToolPrefix } from "../tool-display-call.js";
import { isTrustedToolExecutionPreflightError } from "../tool-execution-error.js";
import { readToolResultDetails } from "../tool-result-error.js";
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
import { normalizeCliToolName } from "./tool-policy.js";
import type { PreparedCliRunContext } from "./types.js";

const CLI_LOOPBACK_CORRELATION_MAX_CALLS = 64;
const CLI_MCP_DELIVERY_DRAIN_GRACE_MS = 5_000;
type ActiveCliTool = Deadline.ActiveCliTool;
type CliLoopbackCall = Deadline.CliLoopbackCall;

export function createCliToolTracking(context: PreparedCliRunContext) {
  // A retired attempt's callbacks never acquire the replacement process's capture.
  const { mcpClientGrantCapture } = context.preparedBackend;
  let gatewayCaptureKey: string | undefined;
  let bindStartup: ReturnType<typeof captureCliMcpStartup>;
  let yieldAcknowledgment: string | undefined;
  const turnInterrupt = createCliTurnInterruptRequest();
  const yieldTurnEnd = createCliYieldTurnEnd(turnInterrupt);
  const shouldSuppressAssistantOutput = yieldTurnEnd.suppressesAssistantOutput;
  let didSendViaMessagingTool = false;
  let didDeliverSourceReplyViaMessageTool = false;
  let sourceReplyDelivered: true | undefined;
  let terminalSourceReply: CliTerminalSourceReply | undefined;
  let latestStartedTool: CliLoopbackCall | string | undefined;
  const observeToolResult = (
    call: CliLoopbackCall | undefined,
    cliToolCallId?: string,
    alreadyObserved = false,
  ) => {
    const isLatest =
      (call !== undefined && latestStartedTool === call) ||
      (cliToolCallId !== undefined && latestStartedTool === cliToolCallId);
    // A delayed CLI mirror of an observed loopback result is not new work.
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
    // An ambiguous group owns unbound captures too. Retire the whole group
    // once its parsed tools finish so stale calls cannot poison later tools.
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
    const deliveryFact = readEmbeddedMessageDeliveryFact(
      readToolResultDetails(params.result)?.messageDelivery,
    );
    const delivered = deliveryFact
      ? deliveryFact.status === "settled" && (!params.isError || deliveryFact.partialDelivery)
      : isDeliveredMessagingToolResult(params);
    if (!delivered) {
      return;
    }
    didSendViaMessagingTool = true;
    // Implicit source replies can settle without an argument-derived target.
    if (deliveryFact?.sourceReplyDelivered === true) {
      sourceReplyDelivered = true;
    }
    const toolArgs = params.args;
    const isMessagingSend = isMessagingToolSendAction(params.toolName, toolArgs);
    const sourceReplyPayload = isMessagingSend
      ? extractMessagingToolSourceReplyPayload(params.result)
      : undefined;
    const content = isMessagingSend ? extractCliMessagingContent(toolArgs, params.result) : {};
    const confirmedTarget =
      params.target && extractMessagingToolSendResult(params.target, params.result);
    const deliveredCurrentSourceReply = isDeliveredMessageToolOnlySourceReplyResult({
      sourceReplyDeliveryMode: context.params.sourceReplyDeliveryMode,
      toolName: params.toolName,
      args: params.args,
      result: params.result,
      isError: params.isError,
      allowExplicitSourceRoute: isDeliveredMessagingToolSendToCurrentSource({
        send: confirmedTarget,
        config: context.params.config,
        currentProvider: context.params.messageChannel ?? context.params.messageProvider,
        currentAccountId: context.params.agentAccountId,
        currentChannelId: context.params.currentChannelId,
        currentThreadId: context.params.currentThreadTs,
        sessionKey: context.params.sessionKey,
        deliveredPayload: params.result,
      }),
      deliveryConfirmed: true,
    });
    const sourceReplyFinal =
      deliveredCurrentSourceReply || sourceReplyPayload
        ? resolveMessageToolSourceReplyFinal(toolArgs, context.params.messageToolFinalByDefault)
        : undefined;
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
      if (content.text && !getProgressPost(confirmedTarget)) {
        appendUniqueCliMessagingEvidence(messagingToolSentTexts, [content.text]);
      }
      appendUniqueCliMessagingEvidence(messagingToolSentMediaUrls, content.mediaUrls ?? []);
    }
    if (deliveredCurrentSourceReply || (sourceReplyPayload && sourceReplyFinal)) {
      didDeliverSourceReplyViaMessageTool ||=
        deliveredCurrentSourceReply && !getProgressPost(confirmedTarget);
      yieldTurnEnd.markDelivered(deliveredCurrentSourceReply);
      const payload = isMessagingSend
        ? sourceReplyPayload
        : extractMessagingToolSourceReplyPayload(params.result);
      if (payload) {
        if (messagingToolSourceReplyPayloads.length >= CLI_MESSAGING_EVIDENCE_MAX_CALLS) {
          messagingToolSourceReplyPayloads.shift();
        }
        // Each internal source-reply send is a distinct delivery, even when
        // two intentional sends have identical text or media.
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
  };
  const beginGatewayCapture = (captureKey: string | undefined, assertCurrent: () => void) => {
    if (!captureKey || gatewayCaptureKey === captureKey) {
      return;
    }
    if (gatewayCaptureKey) {
      throw new Error("CLI MCP capture key changed during an active attempt");
    }
    mcpClientGrantCapture?.activate(captureKey, assertCurrent);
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
        // Parallel same-name calls can reach the loopback out of stream order.
        // Bind only a unique name+arguments match; ambiguity is safer than a wrong outcome.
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
        // A trusted preflight failure (missing secret, invalid input) ran no network request.
        const trustedPreflightFailure =
          call.outcome !== "blocked" && isTrustedToolExecutionPreflightError(call.result);
        const terminalOutcome: Deadline.CliToolTerminalOutcome =
          call.outcome === "blocked"
            ? { outcome: call.outcome, deniedReason: call.deniedReason }
            : {
                outcome: call.outcome,
                resultContentSource: getInternalToolResultContentSource(call.result),
                ...(trustedPreflightFailure ? { trustedPreflightFailure } : {}),
              };
        if (terminalOutcome.resultContentSource) {
          context.params.onToolResultTaint?.();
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
          !context.params.isolatedCompletion &&
          !context.params.abortSignal?.aborted &&
          (call.outcome === "completed" || call.outcome === "failed") &&
          !trustedPreflightFailure &&
          context.resultContentSourceByToolName?.get(toolName) === "network"
        ) {
          getRunTurnTaintOwner(context.params.admittedRunContext?.operationalRunInstance)?.observe({
            toolName: normalizeCliToolName(toolName),
            resultContentSource: "network",
          });
        }
        if (candidates.length === 1 && candidates[0]) {
          const candidate = candidates[0];
          candidate.outcome = terminalOutcome;
          Deadline.recordCliLoopbackPresentation(candidate, toolName, call);
        } else if (candidates.length > 1) {
          markCliLoopbackCallsAmbiguous(candidates);
        }
        if (call.toolName === "read" && call.outcome === "completed") {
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
        const candidate = candidates.length === 1 ? candidates[0] : undefined;
        const isLatestToolResult = observeToolResult(candidate, candidate?.boundToolCallId);
        yieldTurnEnd.observe(toolName, call);
        latestMcpConnectAction = Deadline.readCliCallMcpConnect(call) ?? latestMcpConnectAction;
        if (isMessagingToolDeliveryAction(toolName, call.args)) {
          commitMessagingToolResult({
            toolName,
            target: extractCliMessagingTarget(context, toolName, call.args),
            args: call.args,
            result: "result" in call ? call.result : undefined,
            isError: call.outcome !== "completed",
            isLatestToolResult,
          });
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
        // Once an unresolved send is evicted, its later result cannot be correlated.
        // Fail closed so a failed turn cannot duplicate it.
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
    if (pending) {
      pendingMessagingCalls.delete(event.toolCallId);
      commitMessagingToolResult({
        ...pending,
        result: event.result,
        isError: event.isError,
        isLatestToolResult,
      });
    }
    // A final current-source reply ends the turn, as on the embedded runner; running siblings do not.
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
        // The child still holds the process-env capture key. If drain cannot
        // prove idle, kill it so a stale key cannot admit later sends.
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
    }
  };

  const finalizeCapture = (finalizeParsedTools: () => void) => {
    // Captured MCP calls may settle after the attempt returns. Drain first so
    // finalization can use their trusted terminal outcomes.
    try {
      finalizeParsedTools();
    } finally {
      if (gatewayCaptureKey) {
        // Fence this exact grant generation before clearing observers; otherwise
        // a late request escapes accounting.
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
    // The requested interrupt retains its own receipt. An uninterrupted backend
    // may advance to a new assistant record even if that record has no UUID.
    onAssistantRecord() {
      if (terminalSourceReply?.nativeCheckpoint) {
        terminalSourceReply = { mirrorKey: terminalSourceReply.mirrorKey };
      }
    },
    onInputSubmitted: () => yieldTurnEnd.beginInput(),
    shouldSuppressAssistantOutput,
    getActiveLoopbackAskUserDeadline: askUserDeadlines.get,
    setOnActiveLoopbackAskUserDeadlineChange: askUserDeadlines.setOnChange,
    handleCliToolUseStart,
    handleCliToolResult,
    resolveCliLoopbackTerminalOutcome,
    /** The loopback call behind a CLI tool result, when correlation is unambiguous. */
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
          ? { text: "", rawText: "", rawFinalText: "", textParts: undefined }
          : {}),
        ...(yieldTurnEnd.yielded() ? { yielded: true as const } : {}),
        ...(yieldAcknowledgment ? { yieldAcknowledgment } : {}),
        ...projectCliMessagingDeliveryEvidence(current),
        ...turnInterrupt.sourceReplyEvidence(terminalSourceReply, output.resumeCheckpointId),
        ...(current.toolMediaUrls.length > 0 ? { toolMediaUrls: current.toolMediaUrls } : {}),
        ...(current.toolAudioAsVoice ? { toolAudioAsVoice: true } : {}),
        ...(current.toolTrustedLocalMedia ? { toolTrustedLocalMedia: true } : {}),
        ...(current.acceptedSessionSpawns.length > 0
          ? { acceptedSessionSpawns: current.acceptedSessionSpawns.slice() }
          : {}),
        ...(latestMcpConnectAction ? { latestMcpConnectAction } : {}),
      };
    },
    attachDeliveryEvidence(error: unknown) {
      return attachCliMessagingDeliveryEvidence(error, evidence());
    },
  };
}

export type CliToolTracking = ReturnType<typeof createCliToolTracking>;
