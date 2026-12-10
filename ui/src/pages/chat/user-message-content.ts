import type { MediaKind } from "@openclaw/media-core/constants";
import type { ChatAppContextAttachment } from "../../../../packages/gateway-protocol/src/chat-app-context.js";
import type { ChatWorkContext } from "../../../../packages/gateway-protocol/src/chat-work-context.js";
import { readAgentMentionSpans, type AgentReference } from "../../lib/chat/agent-references.ts";
import type { ChatAttachment, ChatQueueItem, HumanMention } from "../../lib/chat/chat-types.ts";
import { trimHumanMentions } from "../../lib/chat/human-mentions.ts";
import type { SenderIdentity } from "../../lib/chat/sender-label.ts";
import { hasVideoMediaFileExtension } from "../../lib/media-file-extension.ts";
import { payloads } from "./attachment-payload-lifecycle.ts";
import {
  getChatAttachmentDataUrl,
  getChatAttachmentPreviewUrl,
} from "./attachment-payload-store.ts";

type UserChatMessageContentBlock = {
  type: string;
  text?: string;
  url?: string;
  fileName?: string;
  source?: unknown;
  nativeAudio?: true;
  attachment?: {
    url: string;
    kind: Extract<MediaKind, "audio" | "video" | "document">;
    label: string;
    mimeType?: string;
    origin?: "paste" | "file";
  };
};

type LocalUserMessageInput = {
  appContext?: ChatAppContextAttachment[];
  workContext?: ChatWorkContext;
  attachments?: readonly ChatAttachment[];
  mentions?: readonly HumanMention[];
  agentMentions?: readonly AgentReference[];
  createdAt: number;
  pending?: {
    reconciling?: boolean;
    error?: string;
    id?: string;
    state?: string;
  };
  queueMode?: ChatQueueItem["queueMode"];
  replyToId?: string;
  runId?: string;
  steerTargetRunId?: string;
  displayTargetRunId?: string | null;
  waitingForInjection?: true;
  sender?: SenderIdentity;
  text: string;
};

type LocalUserMessage = {
  role: "user";
  content: UserChatMessageContentBlock[];
  timestamp: number;
  __openclaw: Record<string, unknown> & {
    idempotencyKey?: string;
  };
};

export function buildInitialChatSubmission(
  sessionKey: string,
  input: Pick<
    LocalUserMessageInput,
    "text" | "mentions" | "attachments" | "createdAt" | "sender" | "appContext"
  >,
  owner: object,
  runId?: string,
) {
  const pendingRunId = runId?.trim();
  const message = pendingRunId
    ? buildLocalUserMessage({ ...input, runId: pendingRunId }, "available")
    : null;
  return message && pendingRunId
    ? { kind: "initial" as const, sessionKey, owner, pendingRunId, message }
    : null;
}

export function buildLocalUserMessage(
  input: LocalUserMessageInput,
  retention?: "available" | "complete",
): LocalUserMessage | null {
  const { text: message, attachments } = input;
  const content: UserChatMessageContentBlock[] = [];
  const text = message.trim();
  if (text) {
    content.push({ type: "text", text });
  }
  for (const attachment of attachments ?? []) {
    const dataUrl = retention ? getChatAttachmentDataUrl(attachment) : undefined;
    if (retention === "complete" && !dataUrl) {
      return null;
    }
    const previewUrl = dataUrl || getChatAttachmentPreviewUrl(attachment);
    if (!previewUrl) {
      continue;
    }
    if (attachment.mimeType.startsWith("image/")) {
      content.push({
        type: "image",
        ...(payloads.get(attachment.id)?.imageSize ?? attachment.imageSize),
        url: previewUrl,
        ...(attachment.fileName ? { fileName: attachment.fileName } : {}),
        source: { type: "url", url: previewUrl },
      });
      continue;
    }
    const normalizedMimeType = attachment.mimeType.trim().toLowerCase();
    const isVideo =
      normalizedMimeType.startsWith("video/") ||
      ((normalizedMimeType === "" || normalizedMimeType === "application/octet-stream") &&
        hasVideoMediaFileExtension(attachment.fileName ?? ""));
    content.push({
      type: "attachment",
      ...(attachment.recordedAudio ? { nativeAudio: true as const } : {}),
      attachment: {
        url: previewUrl,
        kind: attachment.mimeType.startsWith("audio/") ? "audio" : isVideo ? "video" : "document",
        label: attachment.fileName?.trim() || "Attached file",
        mimeType: attachment.mimeType,
        ...(attachment.origin ? { origin: attachment.origin } : {}),
      },
    });
  }
  if (!content.length) {
    return null;
  }
  const agentMentions = readAgentMentionSpans(text, input.agentMentions);
  const { mentions } = trimHumanMentions(input.text, input.mentions);
  const target = input.displayTargetRunId ?? input.steerTargetRunId;
  const waiting = input.waitingForInjection || input.displayTargetRunId;
  const pending: LocalUserMessageInput["pending"] =
    input.pending ?? (input.queueMode === "steer" || waiting ? { state: "sending" } : undefined);
  return {
    role: "user",
    content,
    timestamp: input.createdAt,
    __openclaw: {
      ...(input.appContext ? { appContext: input.appContext } : {}),
      ...(input.workContext
        ? { workContext: { snapshot: input.workContext, text: input.text } }
        : {}),
      ...(input.runId ? { idempotencyKey: `${input.runId}:user` } : {}),
      ...(target ? { steerTargetRunId: target } : {}),
      ...(waiting ? { awaitingInjection: true } : {}),
      ...(pending
        ? {
            kind: "pending-send",
            ...(pending.id ? { id: pending.id } : {}),
            ...(pending.state ? { state: pending.state } : {}),
            ...(pending.error ? { error: pending.error } : {}),
            ...(pending.reconciling ? { reconciling: true } : {}),
          }
        : {}),
      ...(input.replyToId ? { replyToId: input.replyToId } : {}),
      ...(agentMentions ? { agentMentions } : {}),
      ...(mentions ? { humanMentions: mentions } : {}),
      ...(input.sender?.id ? { senderId: input.sender.id } : {}),
      ...(input.sender?.identity ? { senderIdentity: input.sender.identity } : {}),
      ...(input.sender?.name ? { senderName: input.sender.name } : {}),
      ...(input.sender?.username ? { senderUsername: input.sender.username } : {}),
      ...(input.sender?.profileAvatarUrl
        ? { senderProfileAvatarUrl: input.sender.profileAvatarUrl }
        : {}),
    },
  };
}
