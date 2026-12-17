import type { ComposerAttachmentManifest } from "../../lib/chat/chat-types.ts";
import type { DurableComposerDraftScope } from "../../lib/chat/composer-draft-store.runtime.ts";
import { readHumanMentions } from "../../lib/chat/human-mentions.ts";
import {
  resolveUiConversationIdentity,
  hasUiSessionDefaults,
} from "../../lib/sessions/session-key.ts";
import { chatAttachmentDraftId, getChatAttachmentBlob } from "./attachment-payload-store.ts";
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
  unresolved?: { manifest?: ComposerAttachmentManifest; version?: string },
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
  const visible = attachments.map(chatAttachmentDraftId);
  const originalIds = original?.map(chatAttachmentDraftId);
  const manifest =
    unresolved && !unresolved.manifest
      ? undefined
      : {
          visible: [...new Set([...(unresolved?.manifest?.visible ?? []), ...visible])],
          ...(input.goalMode?.action === "edit"
            ? {
                original: [
                  ...new Set([...(unresolved?.manifest?.original ?? []), ...(originalIds ?? [])]),
                ],
              }
            : {}),
        };
  const retained = new Map(
    [...attachments, ...(original ?? [])].map((item) => [chatAttachmentDraftId(item), item]),
  );
  const stored = durableScope
    ? captureDurableChatAttachments([...retained.values()].filter(getChatAttachmentBlob), true)
    : null;
  const writeId = `${draftRevision}:${Math.random().toString(36).slice(2)}`;
  const durable = durableScope
    ? {
        scope: durableScope,
        expectedRevision: expectedDraftRevision,
        revision: draftRevision,
        attachmentVersion:
          restoredAttachmentVersion ??
          (unresolved
            ? unresolved.version
            : previous?.durable &&
                durableComposerScopeIdentity(previous.durable.scope) ===
                  durableComposerScopeIdentity(durableScope) &&
                chatAttachmentDraftSignature("", previous.attachments) ===
                  chatAttachmentDraftSignature("", attachments)
              ? (previous.durable.attachmentVersion ?? previous.durable.writeId)
              : writeId),
        text,
        ...input,
        storedAttachments: stored,
        ...(manifest ? { attachmentManifest: manifest } : {}),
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
    contentSignature: chatAttachmentDraftSignature(
      text,
      attachments,
      input.goalMode,
      input.mentions,
      input.replyTarget,
    ),
    ...input,
    expectedDraftRevision,
    draftRevision,
    attachments,
    ...(durable ? { durable } : {}),
  };
}
