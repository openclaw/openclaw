import type { AgentsListResult, SessionsListResult } from "../../../api/types.ts";
import { hasOperatorWriteAccess } from "../../../app/operator-access.ts";
import type { SidebarInboxEntry } from "../../../components/sidebar-attention-entries.ts";
import { resolveAgentTextAvatar } from "../../../lib/agents/display.ts";
import {
  resolveAgentAvatarUrl,
  resolveAssistantTextAvatar,
  resolveChatAvatarRenderUrl,
} from "../../../lib/avatar.ts";
import { readCachedAvatarImageUrl } from "../../../lib/identity-avatar-loader.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import {
  resolveChannelSessionInfo,
  resolveSessionDisplayName,
  resolveSessionWorkSubtitle,
} from "../../../lib/session-display.ts";
import { filterVisibleSessionRows } from "../../../lib/sessions/navigation.ts";
import {
  areUiSessionKeysEquivalent,
  parseAgentSessionKey,
} from "../../../lib/sessions/session-key.ts";

const WELCOME_RECENT_SESSION_LIMIT = 5;

const OPERATOR_WELCOME_SUGGESTION_KEYS = [
  "chat.welcome.suggestions.whatCanYouDo",
  "chat.welcome.suggestions.summarizeRecentSessions",
  "chat.welcome.suggestions.configureChannel",
  "chat.welcome.suggestions.checkSystemHealth",
] as const;

const SESSION_SCOPED_WELCOME_SUGGESTION_KEYS = [
  "chat.welcome.suggestions.whatCanYouDo",
  "chat.welcome.suggestions.exploreOpenClaw",
  "chat.welcome.suggestions.investigateInSandbox",
  "chat.welcome.suggestions.openDraftPullRequest",
] as const;

export type WelcomeSuggestionAuth = { role?: string; scopes?: readonly string[] } | null;

export function resolveWelcomeSuggestionKeys(auth: WelcomeSuggestionAuth | undefined) {
  return hasOperatorWriteAccess(auth ?? null)
    ? OPERATOR_WELCOME_SUGGESTION_KEYS
    : SESSION_SCOPED_WELCOME_SUGGESTION_KEYS;
}

export function resolveAssistantDisplayAvatar(
  props: {
    currentAgentId?: string;
    agents?: AgentsListResult["agents"];
    assistantAvatar: string | null;
    assistantAvatarUrl?: string | null;
    assistantAvatarSource?: string | null;
  },
  id = props.currentAgentId ?? "main",
) {
  const agent = props.agents?.find((entry) => entry.id === id);
  const source = props.assistantAvatarSource;
  const avatar =
    source === undefined
      ? resolveChatAvatarRenderUrl(props.assistantAvatarUrl, {
          identity: {
            avatar: props.assistantAvatar ?? undefined,
            avatarUrl: props.assistantAvatarUrl ?? undefined,
          },
        })
      : source === null
        ? null
        : (readCachedAvatarImageUrl(source) ??
          resolveChatAvatarRenderUrl(source, { identity: { avatar: source } }));
  return {
    id,
    avatar:
      source === undefined ? (avatar ?? (agent ? resolveAgentAvatarUrl(agent) : null)) : avatar,
    textAvatar:
      resolveAssistantTextAvatar(props.assistantAvatar) ??
      (agent ? resolveAgentTextAvatar(agent) : null),
  };
}

export type WelcomeRecentSession = ReturnType<typeof prepareWelcomeRecentSessions>[number];

export function prepareWelcomeRecentSessions(
  sessions: SessionsListResult | null | undefined,
  sessionKey: string | undefined,
  defaultAgentId: string,
  inbox: readonly SidebarInboxEntry[] = [],
) {
  if (!sessions) {
    return [];
  }
  const mentionedBy = (key: string) => {
    const entry = inbox.find(
      (item) => item.type === "mention" && areUiSessionKeysEquivalent(item.mention.sessionKey, key),
    );
    return entry?.type === "mention"
      ? t("attention.mentions.from", { sender: entry.mention.senderLabel })
      : undefined;
  };
  const agentId = parseAgentSessionKey(sessionKey)?.agentId ?? defaultAgentId;
  return filterVisibleSessionRows(sessions.sessions, {
    agentId,
    defaultAgentId,
    filterByAgent: true,
  })
    .filter(
      (row) =>
        !areUiSessionKeysEquivalent(row.key, sessionKey) &&
        !resolveChannelSessionInfo(row.key, row.channel).channelSession,
    )
    .toSorted((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0) || a.key.localeCompare(b.key))
    .slice(0, WELCOME_RECENT_SESSION_LIMIT)
    .map((row) => ({
      key: row.key,
      sessionId: row.sessionId,
      name: resolveSessionDisplayName(row.key, row),
      subtitle: mentionedBy(row.key) ?? resolveSessionWorkSubtitle(row),
      unread: row.unread === true,
      updatedAt: row.updatedAt,
    }));
}
