import {
  hasMessageToolSourceConversation,
  resolveEffectiveCurrentChannelContext,
} from "../agents/tools/message-tool-discovery.js";
import { buildUiPresentationPrompt } from "../agents/ui-presentation-prompt.js";
import { INTERNAL_MESSAGE_CHANNEL, normalizeMessageChannel } from "../utils/message-channel.js";

export function messageToolOwnsVisibleReply(params: {
  forceMessageTool?: boolean;
  sourceReplyDeliveryMode?: string;
}): boolean {
  return params.forceMessageTool === true || params.sourceReplyDeliveryMode === "message_tool_only";
}

export function buildMessageToolTargetGuidance(requireExplicitMessageTarget: boolean): string {
  return requireExplicitMessageTarget
    ? "`send`: `target` + `message`; target required this turn."
    : "`send`: `message`; current source is default target. Set `target` only elsewhere.";
}

function buildRoutelessMessageToolTargetGuidance(params: {
  sourceReplyDeliveryMode?: string;
  currentConversation: NonNullable<Parameters<typeof hasMessageToolSourceConversation>[0]>;
  requireExplicitMessageTarget?: boolean;
}): string {
  const sessionChatAcceptsTargetlessSend =
    !messageToolOwnsVisibleReply(params) &&
    params.requireExplicitMessageTarget !== true &&
    Boolean(params.currentConversation.agentSessionKey?.trim()) &&
    normalizeMessageChannel(
      resolveEffectiveCurrentChannelContext(params.currentConversation).currentChannelProvider,
    ) === INTERNAL_MESSAGE_CHANNEL;
  return sessionChatAcceptsTargetlessSend
    ? "`send` without `target` posts to this session's chat; publish a finished local HTML file that way (`media=<path>`), since `MEDIA:` and targeted sends refuse HTML. Set `target` only elsewhere."
    : buildMessageToolTargetGuidance(true);
}

export function buildMessageToolFinalityGuidance(
  messageToolFinalByDefault: boolean | undefined,
): string | undefined {
  return messageToolFinalByDefault === false
    ? "A send ends this turn only with `final=true`. With `final` omitted, the turn continues after the send, so finish every remaining step."
    : undefined;
}

export function buildPrivateExecReplyGuidance(
  params: Parameters<typeof buildHarnessVisibleReplyGuidance>[0],
): string {
  if (!hasMessageToolSourceConversation(params.currentConversation)) {
    return params.messageToolAvailable
      ? `Final text stays private. For a permitted user update, use the message tool. ${buildRoutelessMessageToolTargetGuidance(params)}`
      : "Final text stays private. No message tool is available for a visible update.";
  }
  return buildHarnessVisibleReplyGuidance({
    ...params,
    sourceReplyDeliveryMode: "message_tool_only",
  });
}

export function buildHarnessVisibleReplyGuidance(params: {
  sourceReplyDeliveryMode?: string;
  messageToolAvailable: boolean;
  currentConversation: NonNullable<Parameters<typeof hasMessageToolSourceConversation>[0]>;
  requireExplicitMessageTarget?: boolean;
  messageToolFinalByDefault?: boolean;
  uiPresentation?: Parameters<typeof buildUiPresentationPrompt>[0];
}): string {
  if (!hasMessageToolSourceConversation(params.currentConversation)) {
    return [
      messageToolOwnsVisibleReply(params)
        ? "This turn has no current conversation. Your final response is private: OpenClaw posts it nowhere, and the workflow that started this turn decides whether the sender receives it."
        : "This turn has no current conversation. Reply normally in your final assistant message; OpenClaw delivers your final response automatically to the caller.",
      params.messageToolAvailable ? buildRoutelessMessageToolTargetGuidance(params) : undefined,
      "Commentary is optional progress and may be hidden. Include answers to every still-pending user question, including questions received during ongoing work, in your final response.",
      params.uiPresentation ? buildUiPresentationPrompt(params.uiPresentation) : undefined,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const omittedFinalCompletes = params.messageToolFinalByDefault !== false;
  const deliveryGuidance = messageToolOwnsVisibleReply(params)
    ? params.messageToolAvailable
      ? `Visible source replies are not automatically delivered for this run. Use \`message(action=send)\`. For progress, set \`final=false\`. ${omittedFinalCompletes ? "Set `final=true`, or omit it, to finish a solo send; `final=true` also finishes a send in a batch." : "Set `final=true` when complete."} An added reaction with \`final=true\` can finish the reply. Do not repeat it.`
      : "No source-conversation reply can be sent from this turn. Final assistant text remains private and returns to the invoking workflow; it is not automatically delivered to the source conversation."
    : params.messageToolAvailable
      ? `Use \`message\` with \`final=false\` for progress. A send to this conversation (\`final=true\`${omittedFinalCompletes ? ", or omitted on a solo send" : ""}) or an added reaction with \`final=true\` is your complete reply. Do not repeat it. Otherwise OpenClaw delivers your final response automatically.`
      : "For the current source conversation, reply normally in your final assistant message; OpenClaw will deliver it through the active source conversation.";
  const targetGuidance =
    params.messageToolAvailable && params.requireExplicitMessageTarget !== undefined
      ? buildMessageToolTargetGuidance(params.requireExplicitMessageTarget)
      : undefined;
  const pendingReplyGuidance = params.messageToolAvailable
    ? "Commentary is optional progress and may be hidden. Answer user questions or status requests received during ongoing work with `message(action=send, final=false)`, then continue the task. Before finishing, deliver every still-pending answer through this turn's visible-reply route. Do not repeat answers already delivered."
    : !messageToolOwnsVisibleReply(params)
      ? "Commentary is optional progress and may be hidden. Include answers to every still-pending user question, including questions received during ongoing work, in your final response."
      : undefined;
  return [
    deliveryGuidance,
    targetGuidance,
    params.messageToolAvailable
      ? buildMessageToolFinalityGuidance(params.messageToolFinalByDefault)
      : undefined,
    pendingReplyGuidance,
    params.uiPresentation ? buildUiPresentationPrompt(params.uiPresentation) : undefined,
  ]
    .filter(Boolean)
    .join("\n\n");
}
