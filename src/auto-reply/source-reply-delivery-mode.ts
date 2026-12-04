import { hasMessageToolSourceConversation } from "../agents/tools/message-tool-discovery.js";
import { buildUiPresentationPrompt } from "../agents/ui-presentation-prompt.js";
/** Visible-reply ownership and presentation guidance shared with agent harnesses. */
import { chatReply } from "../shared/chat-reply-guidance.js";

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
    ? chatReply.explicitTarget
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

export function buildHarnessVisibleReplyGuidance(params: {
  sourceReplyDeliveryMode?: string;
  messageToolAvailable: boolean;
  currentConversation: NonNullable<Parameters<typeof hasMessageToolSourceConversation>[0]>;
  requireExplicitMessageTarget?: boolean;
  messageToolFinalByDefault?: boolean;
  uiPresentation?: Parameters<typeof buildUiPresentationPrompt>[0];
}): string {
  const finalityGuidance = params.messageToolAvailable
    ? buildMessageToolFinalityGuidance(params.messageToolFinalByDefault)
    : undefined;
  const uiGuidance = params.uiPresentation
    ? buildUiPresentationPrompt(params.uiPresentation)
    : undefined;
  if (!hasMessageToolSourceConversation(params.currentConversation)) {
    return [
      chatReply.returnAnswer,
      params.messageToolAvailable ? chatReply.separate : undefined,
      finalityGuidance,
      uiGuidance,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const toolOnly = messageToolOwnsVisibleReply(params);
  if (!params.messageToolAvailable) {
    return [
      toolOnly ? chatReply.unavailable : `${chatReply.returnAnswer}\n\n${chatReply.automatic}`,
      uiGuidance,
    ]
      .filter(Boolean)
      .join("\n\n");
  }
  const omittedFinalCompletes = params.messageToolFinalByDefault !== false;
  return [
    toolOnly ? `${chatReply.toolOnly} ${chatReply.send}` : chatReply.automatic,
    `${chatReply.update} Do not rely on intermediate narration being delivered.`,
    `${chatReply.finish} Set \`final=true\`${omittedFinalCompletes ? ", or omit it on a solo send," : ""} to complete a reply sent here. ${chatReply.reaction} ${chatReply.after} ${chatReply.dedup} ${chatReply.other}`,
    params.requireExplicitMessageTarget !== undefined
      ? buildMessageToolTargetGuidance(params.requireExplicitMessageTarget)
      : undefined,
    finalityGuidance,
    uiGuidance,
  ]
    .filter(Boolean)
    .join("\n\n");
}
