import type { SlackMessageEvent } from "./types.js";

// Only the local inbound queue can attest to a live preview; never trust a Slack payload field.
export const draftReplySession = Symbol("slack.draftReplySession");

type SlackDraftConversation = {
  accountId?: string;
  teamId?: string;
  channelId: string;
  threadTs?: string;
};

type ActiveSlackDraft = {
  messageTs?: string;
  latestHumanMessageTs?: string;
  onInterveningMessage: () => void;
  onThreadReply?: () => string | undefined;
};

type SlackDraftMessageTracker = {
  setMessageTs: (messageTs: string) => void;
  stop: () => void;
};

const activeDraftsByConversation = new Map<string, Set<ActiveSlackDraft>>();

function conversationKey(conversation: SlackDraftConversation): string {
  return [
    conversation.accountId ?? "default",
    conversation.teamId ?? "",
    conversation.channelId,
    conversation.threadTs ?? "",
  ].join(":");
}

function isLaterSlackMessage(candidate: string, current: string): boolean {
  const candidateTimestamp = Number(candidate);
  const currentTimestamp = Number(current);
  return (
    Number.isFinite(candidateTimestamp) &&
    Number.isFinite(currentTimestamp) &&
    candidateTimestamp > currentTimestamp
  );
}

/** Keeps a live preview attached to its actual place in the Slack conversation. */
export function trackSlackDraftMessage(
  conversation: SlackDraftConversation & ActiveSlackDraft & { deliveryThreadTs?: string },
): SlackDraftMessageTracker {
  const keys = [conversationKey(conversation)];
  if (conversation.deliveryThreadTs && conversation.deliveryThreadTs !== conversation.threadTs) {
    keys.push(conversationKey({ ...conversation, threadTs: conversation.deliveryThreadTs }));
  }
  const activeDraft: ActiveSlackDraft = conversation;
  for (const key of keys) {
    const drafts = activeDraftsByConversation.get(key) ?? new Set<ActiveSlackDraft>();
    drafts.add(activeDraft);
    activeDraftsByConversation.set(key, drafts);
  }

  return {
    setMessageTs: (messageTs) => {
      activeDraft.messageTs = messageTs;
      if (
        activeDraft.latestHumanMessageTs &&
        isLaterSlackMessage(activeDraft.latestHumanMessageTs, messageTs)
      ) {
        activeDraft.onInterveningMessage();
      }
    },
    stop() {
      for (const key of keys) {
        const drafts = activeDraftsByConversation.get(key);
        drafts?.delete(activeDraft);
        if (drafts?.size === 0) {
          activeDraftsByConversation.delete(key);
        }
      }
    },
  };
}

/** Retain the exact preview root; only progress previews can supply a session override. */
export function noteSlackDraftReply(
  { accountId, botUserId }: { accountId: string; botUserId: string },
  { channel: channelId, thread_ts: threadTs, user, ts }: SlackMessageEvent,
  teamId?: string,
): string | undefined {
  if (!threadTs || threadTs === ts || user === botUserId) {
    return undefined;
  }
  const drafts = activeDraftsByConversation.get(conversationKey({ accountId, teamId, channelId }));
  for (const draft of drafts ?? []) {
    if (draft.messageTs === threadTs) {
      return draft.onThreadReply?.();
    }
  }
  return undefined;
}

/** A later human message means subsequent assistant output belongs below it. */
export function noteSlackDraftConversationMessage(
  conversation: SlackDraftConversation & {
    messageTs?: string;
    userId?: string;
    botUserId?: string;
    botId?: string;
    subtype?: string;
  },
): void {
  if (
    !conversation.messageTs ||
    !conversation.userId ||
    conversation.userId === conversation.botUserId ||
    conversation.botId ||
    conversation.subtype === "bot_message"
  ) {
    return;
  }

  const drafts = activeDraftsByConversation.get(conversationKey(conversation));
  if (!drafts) {
    return;
  }

  for (const draft of drafts) {
    if (!draft.messageTs) {
      if (
        !draft.latestHumanMessageTs ||
        isLaterSlackMessage(conversation.messageTs, draft.latestHumanMessageTs)
      ) {
        // Slack can deliver the next message before chat.postMessage returns its timestamp.
        draft.latestHumanMessageTs = conversation.messageTs;
      }
      continue;
    }
    if (isLaterSlackMessage(conversation.messageTs, draft.messageTs)) {
      draft.onInterveningMessage();
    }
  }
}
