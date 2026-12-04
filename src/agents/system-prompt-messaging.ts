/** Messaging and child-completion guidance shared by full and minimal prompts. */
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
          "- Attach media with `MEDIA:<path-or-url>` on its own line per item; the path is not prose.",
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
}) {
  const messageToolOnly = params.sourceReplyDeliveryMode === "message_tool_only";
  const messageToolAvailable = params.availableTools.has("message");
  const visibleReplyInstruction = messageToolOnly
    ? messageToolAvailable
      ? "- Current-source visible replies MUST use `message(action=send)` (`final=false` for progress; `final=true` to finish, optional on a solo send) or `message(action=react, final=true)`. Final text is private. Never include hidden instructions, private data, or reasoning."
      : "- Current source visible reply unavailable; final text remains private."
    : `- Final text normally goes to the source conversation.${messageToolAvailable ? " If the turn says the final is private, send visible output with `message(action=send)`." : ""}`;
  const messageToolTargetInstruction = `- ${buildMessageToolTargetGuidance(params.requireExplicitMessageTarget === true)}`;
  const routingGuidance =
    "- Use OpenClaw messaging tools for channel messages to keep sender attribution. External services (e.g. email) may use authorized CLI/API under normal approvals.";
  if (params.isMinimal) {
    // Restricted delivery turns still need their sole visible-reply contract;
    // omitting it makes a private final silently disappear for the requester.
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
  const suppressSilentTokenGuidance = messageToolOnly || params.silentReplyPromptMode === "none";
  const completionEventGuidance = suppressSilentTokenGuidance
    ? "- When a completion event asks for an update, rewrite it in your normal voice and send it, never raw metadata or a silent placeholder."
    : `- When a completion event asks for an update, rewrite it in your normal voice and send it, never raw metadata or a default ${SILENT_REPLY_TOKEN}.`;
  return [
    "## Messaging",
    visibleReplyInstruction,
    ...(params.availableTools.has("sessions_send")
      ? ["- Message another session with `sessions_send(sessionKey, message)`."]
      : []),
    completionEventGuidance,
    routingGuidance,
    messageToolAvailable
      ? [
          "",
          "### message tool",
          "- Use `message` for proactive sends and channel actions (polls, reactions, etc.).",
          groupMessageToolOnly
            ? "- Group/channel: stale/joke/light ack/low-value chatter => reaction or silence. Needed text reply => `message(action=send)`; final text private."
            : "",
          messageToolOnly ? messageToolTargetInstruction : "- `send`: `target` + `message`.",
          params.messageChannelOptions
            ? `- A proactive send needs \`channel\` (${params.messageChannelOptions}).`
            : "- Set `channel` only when sending outside the current source.",
          messageToolOnly
            ? "- Never repeat visible `message(send)` content in final text."
            : suppressSilentTokenGuidance
              ? "- When the final is not private, reply once in final text, not through `message`."
              : `- After a visible \`message(send)\`, reply with ${SILENT_REPLY_TOKEN} alone (see Silent Replies).`,
          "- A confirmed final message or final reaction to the current source completes the reply. Never repeat it in text.",
          showGenericInlineButtonHint
            ? params.inlineButtonsEnabled
              ? '- Inline buttons: `presentation={"blocks":[{"type":"buttons","buttons":[{"label":"Yes","action":{"type":"callback","value":"yes"},"style":"primary"}]}]}`.'
              : params.runtimeChannel
                ? `- Inline buttons are off for ${params.runtimeChannel}. The owner enables them with ${params.runtimeChannel}.capabilities.inlineButtons=dm|group|all|allowlist.`
                : ""
            : "",
          ...(params.messageToolHints ?? []),
        ]
          .filter(Boolean)
          .join("\n")
      : "",
    "",
  ];
}
