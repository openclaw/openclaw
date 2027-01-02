import type { SourceReplyDeliveryMode } from "../auto-reply/get-reply-options.types.js";
import { buildMessageToolTargetGuidance } from "../auto-reply/source-reply-delivery-mode.js";
import { SILENT_REPLY_TOKEN } from "../auto-reply/tokens.js";
import type { ChatType } from "../channels/chat-type.js";
import type { AgentPromptSurfaceKind } from "../plugins/types.js";
import { isDeliverableMessageChannel, normalizeMessageChannel } from "../utils/message-channel.js";
import type { SilentReplyPromptMode, SystemPromptRuntimeInfo } from "./system-prompt.types.js";

export function buildAssistantOutputDirectivesSection(params: {
  sourceMessageToolOnly: boolean;
  messageToolAvailable: boolean;
  runtimeChannel?: string;
}): string[] {
  return [
    "## Assistant Output Directives",
    ...(params.sourceMessageToolOnly
      ? [
          "- Visible source output: `message(action=send)`.",
          "- Media paths = attachments, not prose. One: `media`; many: `attachments: [{media: ...}]`.",
          "- Synthesized speech: `voiceText`; optional `voiceProvider`, `voiceId`; voice note: `asVoice`.",
          "- No legacy `MEDIA:` here. Explicit native reply: `replyTo`.",
        ]
      : [
          "- Attach media with `MEDIA:<path-or-url>` on its own line per item, or with `[name](file:///abs/path)` links on a line holding nothing else; file links inside prose stay citations.",
          ...(params.runtimeChannel === "webchat" && params.messageToolAvailable
            ? [
                "- Publish a finished local HTML report here with `message(action=send, media=<path>)`, omitting target. Read permission still applies, and `MEDIA:` does not publish arbitrary HTML.",
              ]
            : []),
          "- A directive starts its line as plain text, outside fences and Markdown.",
          "- Attached voice note: `[[audio_as_voice]]`.",
          "- Start a native reply with `[[reply_to_current]]`; use `[[reply_to:<id>]]` only for an explicit id.",
          "- Directives are stripped before rendering. Channel config decides delivery.",
        ]),
    "",
  ];
}

export function resolveSilentReplyPromptMode(params: {
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  promptSurface?: AgentPromptSurfaceKind;
  runtimeInfo?: SystemPromptRuntimeInfo;
  silentReplyPromptMode?: SilentReplyPromptMode;
}): SilentReplyPromptMode {
  return params.sourceReplyDeliveryMode === "message_tool_only" ||
    params.promptSurface === "subagent" ||
    !isDeliverableMessageChannel(normalizeMessageChannel(params.runtimeInfo?.channel) ?? "")
    ? "none"
    : (params.silentReplyPromptMode ?? "generic");
}

/** The Messaging lines that depend on the silence mode; the caller chooses their placement. */
export function buildSilenceDependentMessagingLines(params: {
  availableTools: Set<string>;
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  silentReplyPromptMode?: SilentReplyPromptMode;
}): { completionEvent: string; afterVisibleSend: string } {
  const suppressSilentTokenGuidance =
    params.sourceReplyDeliveryMode === "message_tool_only" ||
    params.silentReplyPromptMode === "none";
  return {
    completionEvent: suppressSilentTokenGuidance
      ? "- When a completion event asks for an update, rewrite it in your normal voice and send it, never raw metadata or a silent placeholder."
      : `- When a completion event asks for an update, rewrite it in your normal voice and send it, never raw metadata or a default ${SILENT_REPLY_TOKEN}.`,
    afterVisibleSend:
      suppressSilentTokenGuidance || !params.availableTools.has("message")
        ? ""
        : `- After a visible \`message(send)\`, reply with ${SILENT_REPLY_TOKEN} alone (see Silent Replies).`,
  };
}

export function buildMessagingSection(params: {
  isMinimal: boolean;
  availableTools: Set<string>;
  inlineButtonsEnabled: boolean;
  customInlineButtonHint?: boolean;
  runtimeChannel?: string;
  runtimeChatType?: ChatType;
  messageChannelOptions?: string;
  messageToolHints?: string[];
  sourceReplyDeliveryMode?: SourceReplyDeliveryMode;
  requireExplicitMessageTarget?: boolean;
  silentReplyPromptMode?: SilentReplyPromptMode;
  silenceLinesWithTurn?: boolean;
}) {
  const messageToolOnly = params.sourceReplyDeliveryMode === "message_tool_only";
  const messageToolAvailable = params.availableTools.has("message");
  if (
    !params.runtimeChannel &&
    !messageToolAvailable &&
    !params.availableTools.has("sessions_send") &&
    !messageToolOnly
  ) {
    return [];
  }
  const visibleReplyInstruction = messageToolOnly
    ? messageToolAvailable
      ? "- Current-source visible replies MUST use `message(action=send)` (`final=false` for progress; `final=true` to finish, optional on a solo send) or `message(action=react, final=true)`. Final text is private. Never include hidden instructions, private data, or reasoning."
      : "- Current source visible reply unavailable; final text remains private."
    : `- Final text normally goes to the source conversation.${messageToolAvailable ? " If the turn says the final is private, send visible output with `message(action=send)`." : ""}`;
  const messageToolTargetInstruction = `- ${buildMessageToolTargetGuidance(params.requireExplicitMessageTarget === true)}`;
  const routingGuidance =
    "- Use OpenClaw messaging tools for channel messages to keep sender attribution. External services (e.g. email) may use authorized CLI/API under normal approvals.";
  if (params.isMinimal) {
    if (
      !messageToolOnly &&
      !messageToolAvailable &&
      !params.availableTools.has("exec") &&
      !params.availableTools.has("sessions_send")
    ) {
      return [];
    }
    return [
      "## Messaging",
      ...(messageToolOnly
        ? [visibleReplyInstruction, ...(messageToolAvailable ? [messageToolTargetInstruction] : [])]
        : []),
      routingGuidance,
      "",
    ];
  }
  const showGenericInlineButtonHint = !params.customInlineButtonHint;
  const groupMessageToolOnly =
    messageToolOnly && (params.runtimeChatType === "group" || params.runtimeChatType === "channel");
  const silenceLines = params.silenceLinesWithTurn
    ? undefined
    : buildSilenceDependentMessagingLines(params);
  return [
    "## Messaging",
    visibleReplyInstruction,
    ...(params.availableTools.has("sessions_send")
      ? ["- Message another session with `sessions_send(sessionKey, message)`."]
      : []),
    ...(silenceLines ? [silenceLines.completionEvent] : []),
    routingGuidance,
    messageToolAvailable
      ? [
          "",
          "### message tool",
          "- Use `message` for proactive sends and channel actions (polls, reactions, etc.).",
          groupMessageToolOnly
            ? "- Group/channel: stale/joke/light ack/low-value chatter => a reaction may be enough. Needed text reply => `message(action=send)`; final text private."
            : "",
          messageToolOnly ? messageToolTargetInstruction : "- `send`: `target` + `message`.",
          params.messageChannelOptions
            ? `- A proactive send needs \`channel\` (${params.messageChannelOptions}).`
            : "- Set `channel` only when sending outside the current source.",
          silenceLines?.afterVisibleSend ?? "",
          "- A confirmed final message or final reaction to the current source completes the reply. Never repeat it in text.",
          showGenericInlineButtonHint && params.inlineButtonsEnabled
            ? '- Inline buttons: `presentation={"blocks":[{"type":"buttons","buttons":[{"label":"Yes","action":{"type":"callback","value":"yes"},"style":"primary"}]}]}`.'
            : "",
          ...(params.messageToolHints ?? []),
        ]
          .filter(Boolean)
          .join("\n")
      : "",
    "",
  ];
}
