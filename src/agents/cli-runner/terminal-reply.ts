import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import {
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
import { resolveReplyExpectation } from "../reply-completion.js";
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
    // External source sends have receipts but no internal-UI mirror body.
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
  const finalSource = [
    ...(output.messagingToolSourceReplyPayloads ?? []),
    ...(output.messagingToolSentTargets ?? []),
  ].findLast((record) => record.terminalReply)?.terminalReply;
  const rawText = output.rawFinalText ?? output.rawText ?? output.text;
  const prepared = prepareAgentRunTerminalReply({ rawText });
  // Input injected mid-turn runs as its own result after the answer; its silent
  // reply ends the run but does not withdraw answers earlier results completed.
  // Each held answer is prepared alone, like its completed block, and keeps its index.
  const earlierParts =
    prepared.terminalReply.disposition === "silent" && output.answerTextParts
      ? (output.textParts ?? []).map((part, index) => {
          const earlier = prepareAgentRunTerminalReply({ rawText: part });
          return output.answerTextParts?.includes(index) &&
            earlier.terminalReply.disposition === "visible"
            ? earlier.text
            : "";
        })
      : [];
  const earlierText = earlierParts.filter(Boolean).join("\n");
  const activityRecap = (finalSource ?? prepared.terminalReply).activityRecap;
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
    sourceReplyMirror.payloads.length > 0 &&
    explicitFinalSource === true &&
    hasCompletedSourceReplyDeliveryEvidence(output);
  const replyExpectation = resolveReplyExpectation(context.params);
  if (
    (replyExpectation === "result-required" && !completedFinalSource) ||
    // Progress completes an optional turn; a required turn still needs its visible final.
    (replyExpectation === "required" &&
      explicitFinalSource === false &&
      terminalReply.disposition === "visible")
  ) {
    sourceReplyMirror = { payloads: [], delivered: false };
  }
  // A delivery receipt without a mirrored body must not replace authored silence with empty output.
  if (sourceReplyMirror.visibleText !== undefined) {
    const text = sourceReplyMirror.visibleText;
    return {
      sourceReplyMirror,
      completedFinalSource,
      text,
      terminalReply: {
        ...sanitizeAgentRunTerminalReply(text),
        ...(activityRecap ? { activityRecap } : {}),
      },
    };
  }
  if (earlierText) {
    // Other parts stay as empty slots so the answers keep their block indices.
    return {
      sourceReplyMirror,
      completedFinalSource,
      text: earlierText,
      textParts: earlierParts,
      terminalReply: { ...terminalReply, ...(activityRecap ? { activityRecap } : {}) },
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
    // Completed result boundaries, delivered as separate answers.
    textParts: text === output.text ? output.textParts : undefined,
    // The final model message alone, transformed; `text` keeps earlier narration for delivery.
    finalMessageText,
    // Silence is not deliverable, but its existing transcript row can identify the native final.
    // A separate raw final means the stored text includes earlier messages, not just that row.
    nativeFinalText:
      finalMessageText ??
      (prepared.terminalReply.disposition === "silent" && output.rawFinalText === undefined
        ? output.text
        : undefined),
    terminalReply: {
      ...(prepared.terminalReply.disposition === "visible"
        ? sanitizeAgentRunTerminalReply(finalText)
        : prepared.terminalReply),
      ...(activityRecap ? { activityRecap } : {}),
    },
  };
}

/** A final source send completes the reply; later work and private results still need an outcome. */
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
