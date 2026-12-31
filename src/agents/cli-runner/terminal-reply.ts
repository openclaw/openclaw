import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { isExecCompletionInputProvenance } from "../../sessions/input-provenance.js";
import {
  endsWithSilentReplyLine,
  prepareAgentRunTerminalReply,
  sanitizeAgentRunTerminalReply,
} from "../agent-run-terminal-reply.js";
import type { CliOutput } from "../cli-output-contracts.js";
import {
  hasCompletedSourceReplyDeliveryEvidence,
  resolveExplicitFinalSourceReplyDeliveryEvidence,
} from "../embedded-agent-runner/delivery-evidence.js";
import { buildEmbeddedRunPayloads } from "../embedded-agent-runner/run/payloads.js";
import { applyPluginTextReplacements } from "../plugin-text-transforms.js";
import {
  isOptionalTopLevelSettleWake,
  resolveCommandReplyExpectation,
  resolveReplyExpectation,
} from "../reply-completion.js";
import type { PreparedCliRunContext, RunCliAgentParams } from "./types.js";

export function resolveCliSourceReplyMirror(params: {
  evidence: Pick<
    CliOutput,
    | "didSendViaMessagingTool"
    | "didDeliverSourceReplyViaMessageTool"
    | "messagingToolSentTargets"
    | "messagingToolSourceReplyPayloads"
  >;
  runParams: RunCliAgentParams;
  modelId: string;
}): { payloads: ReplyPayload[]; delivered: boolean; visibleText?: string } {
  const { evidence, modelId, runParams } = params;
  const payloads = buildEmbeddedRunPayloads({
    assistantTexts: [],
    lastAssistant: undefined,
    sessionKey: runParams.sessionKey ?? "",
    provider: runParams.provider,
    model: modelId,
    didSendViaMessagingTool: evidence.didSendViaMessagingTool,
    didDeliverSourceReplyViaMessageTool: evidence.didDeliverSourceReplyViaMessageTool,
    messagingToolSentTargets: evidence.messagingToolSentTargets,
    messagingToolSourceReplyPayloads: evidence.messagingToolSourceReplyPayloads,
    sourceReplyDeliveryMode: runParams.sourceReplyDeliveryMode,
    agentId: runParams.agentId,
    runId: runParams.runId,
  });
  const delivered =
    payloads.length > 0 ||
    (evidence.didDeliverSourceReplyViaMessageTool === true &&
      (runParams.sourceReplyDeliveryMode === "message_tool_only" ||
        hasCompletedSourceReplyDeliveryEvidence(evidence)));
  const visibleText =
    payloads
      .map((payload) => payload.text?.trim() ?? "")
      .filter(Boolean)
      .join("\n\n") || undefined;
  return { payloads, delivered, visibleText };
}

export function prepareCliRunTerminalReply(context: PreparedCliRunContext, output: CliOutput) {
  const replay = context.params.finalAnswerOnly ? output.terminalReplayText : undefined;
  const rawText = replay ?? output.rawFinalText ?? output.rawText ?? output.text;
  const prepared =
    isOptionalTopLevelSettleWake(context.params) && endsWithSilentReplyLine(rawText)
      ? { text: "", terminalReply: { disposition: "silent" as const } }
      : prepareAgentRunTerminalReply({ rawText });
  const mirroredTexts = output.pendingUserReply
    ? new Set(output.messagingToolSourceReplyPayloads?.map((payload) => payload.text?.trim()))
    : undefined;
  const echoesMirror =
    output.taskNotificationClose &&
    (mirroredTexts?.has(prepared.text.trim()) ||
      (output.pendingUserReply &&
        output.terminalEchoMedia !== undefined &&
        !context.params.finalAnswerOnly));
  const earlierParts =
    output.answerNativeIds && !context.params.finalAnswerOnly
      ? (output.textParts ?? []).map((part, index) => {
          const earlier = prepareAgentRunTerminalReply({ rawText: part });
          return output.answerNativeIds?.[index] && earlier.terminalReply.disposition === "visible"
            ? earlier.text
            : "";
        })
      : [];
  if (echoesMirror && output.terminalEchoMedia && !context.params.finalAnswerOnly) {
    if (earlierParts.at(-1) === "") {
      earlierParts.pop();
    }
    earlierParts.push(output.terminalEchoMedia);
  }
  const emptyClose =
    prepared.terminalReply.disposition === "empty" &&
    !output.errorText &&
    !output.terminalFailure &&
    !output.terminalInterruption &&
    !output.yielded;
  const earlierText =
    prepared.terminalReply.disposition === "silent" || emptyClose || echoesMirror
      ? earlierParts.filter(Boolean).join("\n")
      : "";
  const terminalReply = earlierText
    ? sanitizeAgentRunTerminalReply(earlierText)
    : prepared.terminalReply;
  let sourceReplyMirror = resolveCliSourceReplyMirror({
    evidence: output,
    runParams: context.params,
    modelId: context.modelId,
  });
  const explicitFinalSource = resolveExplicitFinalSourceReplyDeliveryEvidence(output);
  const completedFinalSource =
    explicitFinalSource === true &&
    hasCompletedSourceReplyDeliveryEvidence(output) &&
    (sourceReplyMirror.payloads.length > 0 ||
      (terminalReply.disposition === "silent" &&
        context.params.sourceReplyDeliveryMode === "message_tool_only" &&
        context.params.execCompletion === true &&
        isExecCompletionInputProvenance(context.params.inputProvenance) &&
        resolveCommandReplyExpectation({
          cfg: context.params.config ?? {},
          sessionKey: context.params.sessionKey,
          opts: context.params,
        }) === "optional"));
  const replyExpectation = resolveReplyExpectation(context.params);
  if (
    (replyExpectation === "result-required" && !completedFinalSource) ||
    (replyExpectation === "required" &&
      explicitFinalSource === false &&
      terminalReply.disposition === "visible")
  ) {
    sourceReplyMirror = { payloads: [], delivered: false };
  }
  if (
    output.pendingUserReply &&
    sourceReplyMirror.delivered &&
    (!echoesMirror || earlierText) &&
    explicitFinalSource !== false &&
    context.params.sourceReplyDeliveryMode !== "message_tool_only" &&
    terminalReply.disposition === "visible"
  ) {
    sourceReplyMirror = { payloads: sourceReplyMirror.payloads, delivered: false };
  }
  if (sourceReplyMirror.visibleText !== undefined) {
    const text = sourceReplyMirror.visibleText;
    return {
      sourceReplyMirror,
      completedFinalSource,
      text,
      terminalReply: sanitizeAgentRunTerminalReply(text),
    };
  }
  if (earlierText) {
    return {
      sourceReplyMirror,
      completedFinalSource,
      text: earlierText,
      textParts: earlierParts,
      nativeFallbackParts: earlierParts,
      terminalReply,
    };
  }
  const finalText =
    prepared.terminalReply.disposition === "silent"
      ? ""
      : prepared.text === rawText && output.rawFinalText === undefined
        ? (output.text ?? "")
        : applyPluginTextReplacements(
            prepared.text,
            context.backendResolved.textTransforms?.output,
          );
  const finalMessageText = prepared.terminalReply.disposition === "visible" ? finalText : undefined;
  const recoveredParts = finalMessageText && earlierParts.some(Boolean) ? earlierParts : undefined;
  const cleanedParts =
    recoveredParts && prepared.text !== rawText
      ? recoveredParts.with(recoveredParts.length - 1, finalText)
      : undefined;
  const text = cleanedParts
    ? cleanedParts.filter(Boolean).join("\n")
    : prepared.terminalReply.disposition === "visible" &&
        output.rawFinalText !== undefined &&
        prepared.text === rawText
      ? output.text
      : finalText;
  return {
    sourceReplyMirror,
    completedFinalSource,
    text,
    textParts: cleanedParts ?? (text === output.text ? output.textParts : undefined),
    finalMessageText,
    nativeFallbackParts: recoveredParts,
    nativeFinalText:
      replay || recoveredParts?.at(-1)
        ? undefined
        : (finalMessageText ??
          (prepared.terminalReply.disposition === "silent" && output.rawFinalText === undefined
            ? output.text
            : undefined)),
    terminalReply:
      prepared.terminalReply.disposition === "visible"
        ? sanitizeAgentRunTerminalReply(finalText)
        : prepared.terminalReply,
  };
}

export function shouldSuppressCliAutomaticFinal(
  output: CliOutput,
  runParams: RunCliAgentParams,
  delivered: boolean,
): boolean {
  return (
    delivered &&
    (runParams.sourceReplyDeliveryMode === "message_tool_only" ||
      (output.terminalSourceReplyDelivered === true &&
        resolveReplyExpectation(runParams) !== "result-required" &&
        !output.errorText &&
        !output.terminalFailure &&
        !output.terminalInterruption))
  );
}
