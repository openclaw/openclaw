import { asNullableRecord } from "@openclaw/normalization-core/record-coerce";
import type { AgentsListResult } from "../../../api/types.ts";
import { resolveLocalUserName } from "../../../app/user-identity.ts";
import { t } from "../../../i18n/index.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import type { MessageGroup } from "../../../lib/chat/chat-types.ts";
import { messageClientSourcesLabel } from "../../../lib/chat/message-client-source.ts";
import { normalizeRoleForGrouping } from "../../../lib/chat/message-normalizer.ts";
import { DEFAULT_AGENT_ID } from "../../../lib/sessions/session-key.ts";
import { workspaceResultConflictFromTranscript } from "../workspace-conflict.ts";

registerChatSessionEnglish();

export function isOwnSenderGroup(
  group: Pick<MessageGroup, "sender">,
  userId: string | null | undefined,
): boolean {
  const identity = group.sender?.identity;
  return Boolean(
    userId &&
    ((identity?.type === "profile" && identity.id === userId) ||
      group.sender?.displayProfileId === userId),
  );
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
  opts: {
    agentId?: string;
    agents?: AgentsListResult["agents"];
    assistantName?: string;
    userId?: string | null;
    userName?: string | null;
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
      : isOwnSenderGroup(group, opts.userId)
        ? resolvedUserName
        : (userLabel ?? t("chat.messages.unattributedSender"))
    : normalizedRole === "assistant"
      ? (userLabel ?? opts.assistantName ?? t("chat.messages.agentName"))
      : normalizedRole === "tool"
        ? t("chat.messages.toolSender")
        : normalizedRole;
}
