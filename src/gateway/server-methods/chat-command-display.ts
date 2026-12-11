import { prepareCommandTranscriptReply } from "../../config/sessions/command-transcript.js";
import { projectAssistantDisplayContent } from "../../shared/assistant-display-content.js";
import { PRIVATE_COMMAND_DISPLAY_FIELD } from "../../shared/private-command-display.js";

/** Project command output once, before it reaches either transcript or shared chat delivery. */
export function redactChatCommandContent(
  content: readonly Record<string, unknown>[] | undefined,
  commandText: string,
): Record<string, unknown>[] | undefined {
  return content?.flatMap((block) => {
    if (block.type === "openclaw_pairing_qr") {
      return [];
    }
    return typeof block.text === "string"
      ? [{ ...block, text: prepareCommandTranscriptReply(commandText, block.text) }]
      : [block];
  });
}

export function projectChatCommandDisplay(
  message: Record<string, unknown> | undefined,
  commandText: string | undefined,
  connId: string | undefined,
): {
  message: Record<string, unknown> | undefined;
  privateDisplay?: { connId: string; message: Record<string, unknown> };
} {
  if (!message || commandText === undefined) {
    return { message };
  }
  const displayMessage = projectAssistantDisplayContent(message);
  const content = Array.isArray(displayMessage.content)
    ? redactChatCommandContent(displayMessage.content, commandText)
    : undefined;
  const text =
    typeof displayMessage.text === "string"
      ? prepareCommandTranscriptReply(commandText, displayMessage.text)
      : (content
          ?.flatMap((block) => (typeof block.text === "string" ? [block.text] : []))
          .join("\n") ?? "");
  const shared = {
    ...displayMessage,
    ...(content ? { content } : {}),
    text,
  };
  if (
    JSON.stringify(shared) ===
    JSON.stringify({ ...displayMessage, text: displayMessage.text ?? text })
  ) {
    return { message: displayMessage };
  }
  return {
    message: shared,
    ...(connId
      ? {
          privateDisplay: {
            connId,
            message: {
              ...displayMessage,
              [PRIVATE_COMMAND_DISPLAY_FIELD]: { content: content ?? [], text },
            },
          },
        }
      : {}),
  };
}
