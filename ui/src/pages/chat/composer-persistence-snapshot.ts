import type { DurableComposerDraftScope } from "../../lib/chat/composer-draft-store.runtime.ts";
import { readHumanMentions } from "../../lib/chat/human-mentions.ts";
import {
  resolveUiConversationIdentity,
  hasUiSessionDefaults,
} from "../../lib/sessions/session-key.ts";
import { chatAttachmentDraftSignature, normalizeChatComposerDraft } from "./composer-draft.ts";
import {
  captureChatComposerOwner,
  isChatComposerOwnerCurrent,
  isIncognitoComposerScope,
  type DurableChatComposerPersistenceState,
  type ChatComposerDraftSnapshot,
} from "./composer-persistence-state.ts";
import {
  captureDurableChatAttachments,
  durableComposerScopeIdentity,
} from "./durable-composer-persistence.ts";
import { chatDraftForPersistence } from "./input-history.ts";

export function captureChatComposerDraftSnapshot(
  state: DurableChatComposerPersistenceState,
  candidateDurableScope: DurableComposerDraftScope | null,
  draftRevision: number,
  expectedDraftRevision: number,
  previous?: ChatComposerDraftSnapshot | null,
  restoredAttachmentVersion?: string,
): ChatComposerDraftSnapshot {
  const replaced =
    previous?.owner.recoveryScope &&
    !isChatComposerOwnerCurrent(
      { settings: state.settings, client: state.client, connected: false },
      previous.owner,
    );
  const durableScope = replaced ? (previous.durable?.scope ?? null) : candidateDurableScope;
  const scope = resolveUiConversationIdentity(state, state.sessionKey);
  const draft = chatDraftForPersistence(state);
  const text = normalizeChatComposerDraft(draft.chatMessage);
  const input = {
    mentions: readHumanMentions(draft.chatMessage, draft.chatMentions),
    goalMode: state.chatGoalDraftMode ?? undefined,
    replyTarget: state.chatReplyTarget ?? undefined,
  };
  const attachments = state.chatAttachments ?? [];
  const original =
    durableScope && state.chatGoalDraftMode?.action === "edit"
      ? state.chatGoalDraftMode.previousDraft.chatAttachments
      : undefined;
  const retained = original?.length ? [...attachments] : attachments;
  const originalIndexes = original?.map((attachment) => {
    const index = retained.findIndex(({ id }) => id === attachment.id);
    return index === -1 ? retained.push(attachment) - 1 : index;
  });
  let stored = durableScope ? captureDurableChatAttachments(attachments) : null;
  if (stored && retained.length > attachments.length) {
    const suspended = captureDurableChatAttachments(retained.slice(attachments.length), false);
    stored = suspended ? [...stored, ...suspended] : null;
  }
  const writeId = `${draftRevision}:${Math.random().toString(36).slice(2)}`;
  const durable = durableScope
    ? {
        scope: durableScope,
        expectedRevision: expectedDraftRevision,
        revision: draftRevision,
        attachmentVersion:
          restoredAttachmentVersion ??
          (previous?.durable &&
          durableComposerScopeIdentity(previous.durable.scope) ===
            durableComposerScopeIdentity(durableScope) &&
          chatAttachmentDraftSignature("", previous.attachments) ===
            chatAttachmentDraftSignature("", attachments)
            ? (previous.durable.attachmentVersion ?? previous.durable.writeId)
            : writeId),
        text,
        ...input,
        storedAttachments: stored,
        ...(originalIndexes?.length
          ? { goalAttachmentCheckpoint: { visible: attachments.length, original: originalIndexes } }
          : {}),
        writeId,
      }
    : undefined;
  return {
    owner: replaced ? previous.owner : captureChatComposerOwner(state),
    scope,
    incognito: isIncognitoComposerScope(state, scope),
    awaitingDefaults: !hasUiSessionDefaults(state),
    sessionKey: state.sessionKey,
    chatMessage: text,
    ...input,
    expectedDraftRevision,
    draftRevision,
    attachments,
    ...(durable ? { durable } : {}),
  };
}
