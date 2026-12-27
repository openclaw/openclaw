import type { JSX } from "@solidjs/web";
import type { PersonActivityRouting } from "../../../components/person-activity-link.ts";
import type { MessageGroup } from "../../../lib/chat/chat-types.ts";
import type { ForwardedAvatarOptions } from "../chat-avatar-view.tsx";
import type { AssistantMessageExpansionState } from "../chat-message-recovery.ts";
import type { PendingSteer } from "../chat-pending-inputs.ts";
import type { GroupedMessageOptions } from "./chat-message-bubble-options.ts";
import type { HistoryCutPreview } from "./chat-message-confirmation-view.tsx";
import type { MessageReplyTarget } from "./chat-message-markdown.types.ts";
import type { MessageReactionOptions } from "./chat-message-reaction-model.ts";
import type { ChatSendStatusActions } from "./chat-message-send-status-view.tsx";
import type { StreamGroupOptions, StreamGroupPart } from "./chat-message-stream-view.tsx";
import type { ReplyLine } from "./chat-reply-attribution.ts";
import type { ReplyPreviewLookup } from "./chat-reply-preview.types.ts";
import type { SidebarContent, SidebarFullMessageLoader } from "./chat-sidebar-content-types.ts";

export type RenderMessageGroupOptions = Omit<
  GroupedMessageOptions,
  "isStreaming" | "assistantMessageDisclosure" | "messageActions" | "entryId" | "replyLine"
> &
  ChatSendStatusActions &
  ForwardedAvatarOptions & {
    frameReplyLine?: ReplyLine;
    mainKey?: string;
    basePath?: string;
    onOpenSidebar?: (content: SidebarContent) => void;
    loadFullAssistantMessage?: SidebarFullMessageLoader;
    getAssistantMessageExpansion?: (
      messageId: string,
    ) => AssistantMessageExpansionState | undefined;
    onToggleAssistantMessageExpanded?: (messageId: string) => void;
    userName?: string | null;
    showOwnSenderName?: boolean;
    personActivity?: PersonActivityRouting;
    userAvatar?: string | null;
    channelAvatar?: import("../../../lib/chat/channel-sender-avatar.ts").ChannelSenderAvatarSource;
    avatarPlacement?: "gutter" | "footer" | "none";
    showAssistantAvatar?: boolean;
    contextWindow?: number | null;
    onReply?: (target: MessageReplyTarget) => void;
    resolveReplyPreview?: ReplyPreviewLookup;
    onRewind?: () => void;
    readRewindPreview?: () => HistoryCutPreview | undefined;
    rewindDisabled?: boolean;
    activeContinuation?: { parts: StreamGroupPart[]; options: StreamGroupOptions };
    activityRunId?: string | null;
    activityGroupKey?: string | null;
    bubbleActivityGroupKey?: string;
    turnDurations?: ReadonlyMap<string, number>;
    frameContent?: readonly unknown[];
    frameActionOwner?: MessageGroup["messages"][number] | null;
    latestAssistant?: boolean;
    activeInputRunId?: string;
    pendingSteer?: (message: unknown) => PendingSteer | undefined;
  } & MessageReactionOptions;

export type NativeMessageGroupOptions = Omit<RenderMessageGroupOptions, "frameContent"> & {
  frameContent?: JSX.Element[];
  frameHeader?: boolean;
  frameFooter?: boolean;
};

export function resolveFileLinkOwnerOptions(
  group: MessageGroup,
  options: NativeMessageGroupOptions,
  entryId?: string,
) {
  const sourceSessionKey = group.senderSession?.sessionKey;
  const owned: NativeMessageGroupOptions = sourceSessionKey
    ? {
        ...options,
        fileLinkSessionKey: sourceSessionKey,
        onOpenWorkspaceFile:
          options.onOpenWorkspaceFile &&
          ((target) => {
            const ownedTarget = { ...target, sessionKey: sourceSessionKey };
            options.onOpenWorkspaceFile?.(ownedTarget);
          }),
        onOpenSidebar:
          options.onOpenSidebar &&
          ((content) =>
            options.onOpenSidebar?.(
              content.kind === "markdown"
                ? { ...content, fileLinkSessionKey: sourceSessionKey }
                : content,
            )),
      }
    : entryId && options.onOpenWorkspaceFile
      ? {
          ...options,
          onOpenWorkspaceFile: (target) => {
            const ownedTarget = { ...target, messageEntryId: entryId };
            options.onOpenWorkspaceFile?.(ownedTarget);
          },
        }
      : options;
  if (
    group.senderSession &&
    (sourceSessionKey !== options.sessionKey ||
      (group.senderSession.agentId && group.senderSession.agentId !== options.agentId))
  ) {
    return { ...owned, onFindWorkspaceFile: undefined };
  }
  return owned;
}
