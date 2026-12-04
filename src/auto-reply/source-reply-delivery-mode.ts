/** Visible-reply ownership and presentation guidance shared with agent harnesses. */
import { hasMessageToolSourceConversation } from "../agents/tools/message-tool-discovery.js";
import { buildUiPresentationPrompt } from "../agents/ui-presentation-prompt.js";

/**
 * True when the visible source reply must flow through the message tool, either
 * because the run forces it or because the delivery mode is message_tool_only.
 * Consumers use this to keep the message tool visible/preserved: hiding the only
 * reply path leaves the run mute. The mode is accepted as plain string because
 * harness callers carry it untyped; only "message_tool_only" is meaningful here.
 */
export function messageToolOwnsVisibleReply(params: {
  forceMessageTool?: boolean;
  sourceReplyDeliveryMode?: string;
}): boolean {
  return params.forceMessageTool === true || params.sourceReplyDeliveryMode === "message_tool_only";
}

export function buildMessageToolTargetGuidance(requireExplicitMessageTarget: boolean): string {
  return requireExplicitMessageTarget
    ? "Specify `target` on every send this turn."
    : "Omit `target` to send here; set it to send somewhere else.";
}

/** States the current turn's nonstandard default without changing the cached tool schema. */
export function buildMessageToolFinalityGuidance(
  messageToolFinalByDefault: boolean | undefined,
): string | undefined {
  return messageToolFinalByDefault === false
    ? "For sends this turn, omitting `final` means `final=false`. After a nonfinal send, finish any remaining work."
    : undefined;
}

export const TOOL_ONLY_REPLY_WITHOUT_MESSAGE_TOOL =
  "You can't post to this chat on this turn because the `message` tool is unavailable. Return your answer to OpenClaw in your final response; don't claim it was posted.";

export function buildHarnessVisibleReplyGuidance(params: {
  sourceReplyDeliveryMode?: string;
  messageToolAvailable: boolean;
  currentConversation: NonNullable<Parameters<typeof hasMessageToolSourceConversation>[0]>;
  requireExplicitMessageTarget?: boolean;
  messageToolFinalByDefault?: boolean;
  uiPresentation?: Parameters<typeof buildUiPresentationPrompt>[0];
}): string {
  const finalResponseGuidance = "Put the result and all pending answers in your final response.";
  const finalityGuidance = params.messageToolAvailable
    ? buildMessageToolFinalityGuidance(params.messageToolFinalByDefault)
    : undefined;
  const uiGuidance = params.uiPresentation
    ? buildUiPresentationPrompt(params.uiPresentation)
    : undefined;
  if (!hasMessageToolSourceConversation(params.currentConversation)) {
    return [
      finalResponseGuidance,
      params.messageToolAvailable
        ? "If you need to send a separate message, specify its `target`."
        : undefined,
      finalityGuidance,
      uiGuidance,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const toolOnly = messageToolOwnsVisibleReply(params);
  if (!params.messageToolAvailable) {
    return [
      toolOnly
        ? TOOL_ONLY_REPLY_WITHOUT_MESSAGE_TOOL
        : `${finalResponseGuidance}\n\nOpenClaw sends your final response here automatically.`,
      uiGuidance,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const omittedFinalCompletes = params.messageToolFinalByDefault !== false;
  return [
    toolOnly
      ? "Your final response is not automatically sent here for this turn. You MUST use `message(action=send)` for visible text replies here."
      : "OpenClaw delivers your final response automatically unless you have already completed the reply to this conversation with the message tool.",
    "Use `message(action=send, final=false)` for chat updates and mid-task answers, then continue working. Do not rely on intermediate narration being delivered.",
    `Finish work and include all pending answers in the completed reply. Set \`final=true\`${omittedFinalCompletes ? ", or omit it," : ""} to complete a reply sent here. If reactions are permitted, adding a reaction to the current message with \`final=true\` can also complete the reply. Do not expect another model step after confirmed final delivery. You MUST NOT repeat a reply already delivered here.`,
    params.requireExplicitMessageTarget !== undefined
      ? buildMessageToolTargetGuidance(params.requireExplicitMessageTarget)
      : undefined,
    finalityGuidance,
    uiGuidance,
  ]
    .filter(Boolean)
    .join("\n\n");
}
