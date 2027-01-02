import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import { GATEWAY_OWNER_PROFILE_ID } from "../../../../../packages/gateway-protocol/src/schema/user-profile-constants.js";
import type { AgentsListResult } from "../../../api/types.ts";
import { resolveLocalUserName } from "../../../app/user-identity.ts";
import type { AuthenticatedUser } from "../../../app/user-profile.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import type { MessageGroup } from "../../../lib/chat/chat-types.ts";
import { messageClientSourcesLabel } from "../../../lib/chat/message-client-source.ts";
import { normalizeRoleForGrouping } from "../../../lib/chat/message-normalizer.ts";
import type { SenderIdentity } from "../../../lib/chat/sender-label.ts";
import { DEFAULT_AGENT_ID } from "../../../lib/sessions/session-key.ts";
import { workspaceResultConflictFromTranscript } from "../workspace-conflict.ts";

registerChatSessionEnglish();

export type ChatViewer = {
  userId?: string | null;
  userName?: string | null;
  userAvatar?: string | null;
  ownerChannelSenders?: AuthenticatedUser["ownerChannelSenders"];
};

export function isOwnSenderGroup(group: Pick<MessageGroup, "sender">, viewer: ChatViewer): boolean {
  const identity = group.sender?.identity;
  if (identity?.type === "profile") {
    return identity.id === viewer.userId;
  }
  return (
    viewer.userId === GATEWAY_OWNER_PROFILE_ID &&
    identity?.type === "observation" &&
    identity.senderKind !== "bot" &&
    identity.id === group.sender?.id &&
    Boolean(
      viewer.ownerChannelSenders?.some(
        ({ channelId, accountId, senderId }) =>
          channelId === identity.pluginId &&
          accountId === identity.accountId &&
          senderId === identity.id,
      ),
    )
  );
}

export function ownChannelProfile(sender: SenderIdentity | undefined, viewer: ChatViewer) {
  const id = viewer.userId;
  if (!id || sender?.identity?.type !== "observation" || !isOwnSenderGroup({ sender }, viewer)) {
    return undefined;
  }
  return {
    id,
    identity: { type: "profile" as const, id },
    name: resolveLocalUserName({ name: viewer.userName }),
    profileAvatarUrl: viewer.userAvatar ?? undefined,
  };
}

export function isSourceOnlyUserGroup(
  group: Pick<MessageGroup, "role" | "sender" | "senderLabel" | "sourceClients">,
): boolean {
  return (
    normalizeRoleForGrouping(group.role) === "user" &&
    Boolean(group.sourceClients?.length) &&
    !group.sender &&
    !group.senderLabel?.trim()
  );
}

export function isErrorCustomMessage(message: unknown): boolean {
  const customType = asNullableRecord(message)?.customType;
  return (
    customType === "run-failed-before-reply" || customType === "cloud-workspace-recovery-failed"
  );
}

export function resolveMessageGroupSenderLabel(
  group: Pick<MessageGroup, "role" | "sender" | "senderLabel" | "sourceClients"> & {
    messages: ReadonlyArray<{ message: unknown }>;
  },
  opts: ChatViewer & {
    agentId?: string;
    agents?: AgentsListResult["agents"];
    assistantName?: string;
  },
  currentAgentId = opts.agentId ?? DEFAULT_AGENT_ID,
): string {
  const normalizedRole = normalizeRoleForGrouping(group.role);
  if (isSourceOnlyUserGroup(group)) {
    return messageClientSourcesLabel(group.sourceClients ?? []);
  }
  if (normalizedRole === "custom") {
    const isError = group.messages.every(({ message }) => isErrorCustomMessage(message));
    if (isError) {
      const isContention = group.messages.every(({ message }) => {
        const entry = asNullableRecord(message);
        return (
          entry?.customType === "run-failed-before-reply" &&
          asNullableRecord(entry.details)?.errorKind === "state_contention"
        );
      });
      return t(isContention ? "common.system" : "chat.messages.errorSender");
    }
    return group.messages.every(({ message }) => workspaceResultConflictFromTranscript(message))
      ? t("chat.workspaceConflict.eventSender")
      : t("common.system");
  }
  const resolvedUserName = resolveLocalUserName({ name: opts.userName });
  const senderAgentId =
    group.sender?.identity?.type === "agent" ? group.sender.identity.id : undefined;
  const userLabel = group.senderLabel?.trim();
  return normalizedRole === "user"
    ? senderAgentId
      ? (senderAgentId === currentAgentId ? opts.assistantName?.trim() : undefined) ||
        opts.agents?.find((agent) => agent.id === senderAgentId)?.identity?.name?.trim() ||
        senderAgentId
      : isOwnSenderGroup(group, opts)
        ? resolvedUserName
        : (userLabel ?? t("chat.messages.unattributedSender"))
    : normalizedRole === "assistant"
      ? (userLabel ?? opts.assistantName ?? t("chat.messages.agentName"))
      : normalizedRole === "tool"
        ? t("chat.messages.toolSender")
        : normalizedRole;
}
