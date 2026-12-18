import type { DurableComposerDraftScope } from "../../lib/chat/composer-draft-store.runtime.ts";
import { readHumanMentions } from "../../lib/chat/human-mentions.ts";
import {
  resolveStoredUiConversationIdentity,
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
  captureDurableGoalPreviousAttachments,
  durableComposerScopeIdentity,
  type DurableChatComposerSnapshot,
} from "./durable-composer-persistence.ts";
import { chatDraftForPersistence } from "./input-history.ts";

export function captureChatComposerDraftSnapshot(
  state: DurableChatComposerPersistenceState,
  candidateDurableScope: DurableComposerDraftScope | null,
  draftRevision: number,
  expectedDraftRevision: number,
  previous?: ChatComposerDraftSnapshot | null,
  restoredAttachmentVersion?: string,
  pendingCapture?: DurableChatComposerSnapshot,
): ChatComposerDraftSnapshot {
  const replaced =
    previous?.owner.recoveryScope &&
    !isChatComposerOwnerCurrent(
      { settings: state.settings, client: state.client, connected: false },
      previous.owner,
    );
  const durableScope = replaced ? (previous.durable?.scope ?? null) : candidateDurableScope;
  const scope = resolveStoredUiConversationIdentity(state, state.sessionKey);
  const draft = chatDraftForPersistence(state);
  const text = normalizeChatComposerDraft(draft.chatMessage);
  const input = {
    mentions: readHumanMentions(draft.chatMessage, draft.chatMentions),
    goalMode: state.chatGoalDraftMode ?? undefined,
    replyTarget: state.chatReplyTarget ?? undefined,
  };
  const attachments = state.chatAttachments ?? [];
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
          chatAttachmentDraftSignature("", previous.attachments, previous.goalMode) ===
            chatAttachmentDraftSignature("", attachments, input.goalMode)
            ? (previous.durable.attachmentVersion ?? previous.durable.writeId)
            : writeId),
        text,
        ...input,
        storedAttachments: captureDurableChatAttachments(attachments),
        storedGoalPreviousAttachments: captureDurableGoalPreviousAttachments(
          input.goalMode,
          attachments,
          pendingCapture ?? previous?.durable,
        ),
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
