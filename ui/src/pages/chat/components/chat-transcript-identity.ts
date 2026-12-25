import { asOptionalRecord } from "@openclaw/normalization-core/record-coerce";
import { classifySessionKind } from "../../../../../src/sessions/classify-session-kind.js";
import {
  normalizeRoleForGrouping,
  resolveAgentOpeningSender,
  resolveMessageRole,
} from "../../../lib/chat/message-normalizer.ts";
import {
  resolveMessageSender,
  sessionParticipantIdentityKey,
} from "../../../lib/chat/sender-label.ts";
import {
  isSubagentSessionKey,
  isUiGlobalScopeConfigured,
  parseAgentSessionKey,
  resolveUiGlobalAliasAgentId,
} from "../../../lib/sessions/session-key.ts";
import { getChatItemsGeneration, type buildCachedChatItems } from "../chat-thread.ts";
import { hasForwardedSource } from "../chat-turn-boundary.ts";
import { resolveChatDefaultAvatarPlacement } from "./chat-author-avatar.ts";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";
import { createTranscriptMemo } from "./chat-transcript-memo.ts";
import { resolveAssistantDisplayAvatar } from "./chat-welcome.ts";

const participants = createTranscriptMemo<{
  showOwnSenderName: boolean;
  replyPeople: readonly string[];
}>();
const forwardedGroups = createTranscriptMemo<boolean>();

export function resolveTranscriptAssistantIdentity(
  props: Parameters<typeof resolveAssistantDisplayAvatar>[0] &
    Pick<ChatThreadProps, "fullMessageAgentId" | "assistantName">,
) {
  const agentId = props.currentAgentId ?? props.fullMessageAgentId;
  const { avatar, textAvatar } = resolveAssistantDisplayAvatar(props, agentId);
  return { agentId, name: props.assistantName, avatar, textAvatar };
}

export function resolveTranscriptParticipants(
  props: Pick<
    ChatThreadProps,
    "selectedSession" | "transcriptMetadata" | "userId" | "messages" | "pendingInputs"
  >,
) {
  const activeSession = props.transcriptMetadata ?? props.selectedSession;
  const sessionParticipants = activeSession?.expandedParticipants ?? activeSession?.participants;
  return participants(
    props.messages,
    [
      props.userId,
      sessionParticipants,
      activeSession?.owner?.actor.identity,
      ...(props.pendingInputs ?? []),
    ],
    () => {
      const showOwnSenderName =
        (sessionParticipants ?? []).some(
          ({ identity }) =>
            identity.type !== "agent" &&
            !(identity.type === "profile" && identity.id === props.userId),
        ) ||
        [...props.messages, ...(props.pendingInputs ?? []).map((input) => input.message)].some(
          (message) => {
            if (normalizeRoleForGrouping(resolveMessageRole(message)) !== "user") {
              return false;
            }
            const row = asOptionalRecord(message);
            if (!row || resolveAgentOpeningSender(row)) {
              return false;
            }
            const sender = resolveMessageSender(asOptionalRecord(row["__openclaw"]));
            return Boolean(
              sender &&
              !(sender.identity?.type === "profile" && sender.identity.id === props.userId),
            );
          },
        );
      const sessionPeople = new Set(
        [
          activeSession?.owner?.actor.identity,
          ...(sessionParticipants ?? []).map(({ identity }) => identity),
        ].flatMap((identity) =>
          identity && identity.type !== "agent" ? [sessionParticipantIdentityKey(identity)] : [],
        ),
      );
      return { showOwnSenderName, replyPeople: [...sessionPeople].toSorted() };
    },
  );
}

export function resolveTranscriptAvatarPlacement(
  props: Pick<
    ChatThreadProps,
    "selectedSession" | "transcriptMetadata" | "sessionKey" | "sessionHost" | "userId"
  > &
    Pick<ChatThreadProps, "applicationContext">,
  chatItems: ReturnType<typeof buildCachedChatItems>,
): { isDirectThread: boolean; avatarPlacement: "none" | "footer" | "gutter" } {
  const sessionHost = props.sessionHost ?? null;
  const isGlobalAliasKey =
    parseAgentSessionKey(props.sessionKey)?.rest === "global" ||
    (sessionHost !== null &&
      isUiGlobalScopeConfigured(sessionHost) &&
      resolveUiGlobalAliasAgentId(sessionHost, props.sessionKey) !== null);
  const activeSession = props.transcriptMetadata ?? props.selectedSession;
  const rowKind = activeSession?.kind;
  const sessionKind =
    rowKind && rowKind !== "unknown"
      ? rowKind
      : isGlobalAliasKey
        ? "global"
        : classifySessionKind(props.sessionKey);
  const hasForwardedGroups = forwardedGroups(chatItems, [getChatItemsGeneration(chatItems)], () =>
    chatItems.some((item) => item.kind === "group" && hasForwardedSource(item)),
  );
  const defaultAvatarPlacement = resolveChatDefaultAvatarPlacement(
    (sessionKind === "direct" || sessionKind === "cron" || sessionKind === "spawn-child") &&
      !hasForwardedGroups,
    props.userId ?? props.applicationContext?.sessions.presentation.profileId,
  );
  const avatarPlacement =
    activeSession?.classification === "subagent" || isSubagentSessionKey(props.sessionKey)
      ? "none"
      : defaultAvatarPlacement;
  return { isDirectThread: avatarPlacement !== "gutter", avatarPlacement };
}
