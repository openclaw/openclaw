import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import { splitMediaFromOutput } from "../../media/parse.js";
import { isExecCompletionInputProvenance } from "../../sessions/input-provenance.js";
import {
  endsWithSilentReplyLine,
  prepareAgentRunTerminalReply,
  sanitizeAgentRunTerminalReply,
} from "../agent-run-terminal-reply.js";
import type { CliOutput } from "../cli-output-contracts.js";
import { extractCliMediaDirectives, prependCliMediaDirectives } from "../cli-output-results.js";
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
  const rawText = output.rawFinalText ?? output.rawText ?? output.text;
  let prepared =
    isOptionalTopLevelSettleWake(context.params) && endsWithSilentReplyLine(rawText)
      ? { text: "", terminalReply: { disposition: "silent" as const } }
      : prepareAgentRunTerminalReply({ rawText });
  if (prepared.terminalReply.disposition === "empty") {
    const lastPart = output.textParts?.at(-1) ?? output.text;
    if (splitMediaFromOutput(lastPart).mediaUrls?.length) {
      prepared = prepareAgentRunTerminalReply({ rawText: lastPart });
    }
  }
  let normalizedTextParts: string[] | undefined;
  if (prepared.terminalReply.disposition === "visible" && prepared.text !== rawText) {
    const lastPart = output.textParts?.at(-1) ?? output.text;
    const carried = extractCliMediaDirectives(lastPart);
    if (
      carried.mediaUrls.length &&
      prepareAgentRunTerminalReply({ rawText: carried.text }).text === prepared.text
    ) {
      const normalizedLast = prependCliMediaDirectives(carried, prepared.text);
      if (normalizedLast !== prepared.text) {
        prepared = { ...prepared, text: normalizedLast };
        if (output.textParts?.length) {
          normalizedTextParts = [...output.textParts.slice(0, -1), normalizedLast];
        }
      }
    }
  }
  const earlierParts =
    prepared.terminalReply.disposition === "silent" &&
    output.answerTextParts &&
    !context.params.finalAnswerOnly
      ? (output.textParts ?? []).map((part, index) => {
          const earlier = prepareAgentRunTerminalReply({ rawText: part });
          return output.answerTextParts?.includes(index) &&
            earlier.terminalReply.disposition === "visible"
            ? earlier.text
            : "";
        })
      : [];
  const earlierText = earlierParts.filter(Boolean).join("\n");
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
  const text =
    prepared.terminalReply.disposition === "visible" &&
    output.rawFinalText !== undefined &&
    prepared.text === rawText
      ? output.text
      : finalText;
  const finalMessageText = prepared.terminalReply.disposition === "visible" ? finalText : undefined;
  return {
    sourceReplyMirror,
    completedFinalSource,
    text,
    textParts: normalizedTextParts ?? (text === output.text ? output.textParts : undefined),
    finalMessageText,
    nativeFinalText:
      finalMessageText ??
      (prepared.terminalReply.disposition === "silent" && output.rawFinalText === undefined
        ? output.text
        : undefined),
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
