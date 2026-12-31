import type { ApplicationContext } from "../../app/context.ts";
import type { HumanMention } from "../../lib/chat/chat-types.ts";
import { claimSessionPlacementRecoveries } from "../../lib/sessions/session-placement-recovery-storage-scope.ts";
import { reviewPrivateComposerDraft } from "../chat/components/private-composer-recovery-dialog.tsx";
import * as catalog from "./catalog-target.ts";
import type { DraftSubmissionFlow } from "./draft-submission-flow.ts";

const NEW_SESSION_DRAFT_PANE_ID = "new-session-draft";

export function retainDraft(
  context: ApplicationContext | undefined,
  submission: DraftSubmissionFlow,
  openedFor: string | null,
  messageOwnerKey: string,
) {
  submission.draftPersistence.persistNow();
  const owner = context?.gateway.snapshot.client;
  if (!context || !owner || submission.submitting || submission.pendingPlacement.sessionKey) {
    return;
  }
  const routeKey = openedFor ?? catalog.routeKeyFromSearch(window.location.search);
  context.chatAttachmentHandoff.prepare({
    reviewPrivateDraft: reviewPrivateComposerDraft,
    owner,
    paneId: NEW_SESSION_DRAFT_PANE_ID,
    scopeKey: routeKey,
    message: messageOwnerKey === routeKey ? submission.message : "",
    mentions: messageOwnerKey === routeKey ? submission.mentions : undefined,
    newSessionDraft: submission.draftPersistence.captureSubmission(),
    attachments: submission.attachmentDraft.take(),
    fallbacks: {},
  });
}

export function restoreDraft(
  context: ApplicationContext | undefined,
  submission: DraftSubmissionFlow,
  routeKey: string,
  ownedMessage: string,
  ownedMentions?: readonly HumanMention[],
) {
  const owner = context?.gateway.snapshot.client;
  if (context && owner?.recoveryScopeReady) {
    submission.draftPersistence.setOwner(
      context.gateway.connection.gatewayUrl,
      owner.recoveryScope,
      true,
    );
  }
  submission.draftPersistence.selectRoute(routeKey);
  const draft =
    context && owner
      ? context.chatAttachmentHandoff.consume({
          owner,
          paneId: NEW_SESSION_DRAFT_PANE_ID,
          scopeKey: routeKey,
        })
      : null;
  if (draft) {
    submission.restoreDraftState({
      message: ownedMessage || draft.message || "",
      mentions: ownedMessage ? ownedMentions : draft.mentions,
      attachments: draft.attachments,
      visibility: draft.newSessionDraft?.incognito ? "incognito" : submission.visibility,
      permissionMode: draft.newSessionDraft?.permissionMode,
    });
    if (!ownedMessage && draft.newSessionDraft) {
      submission.draftPersistence.adoptHandoff(draft.newSessionDraft);
    }
  } else if (ownedMessage) {
    submission.restoreMessage(ownedMessage, ownedMentions);
  }
  activateDraft(submission, routeKey);
  return routeKey;
}

export function activateDraft(submission: DraftSubmissionFlow, routeKey: string) {
  if (!submission.pendingPlacement.sessionKey) {
    submission.draftPersistence.activateRoute(routeKey);
  }
}

export function restoreDraftOwner(
  submission: DraftSubmissionFlow,
  gatewayUrl: string,
  recoveryScope: string,
) {
  submission.restorePendingPlacementRecovery(gatewayUrl, recoveryScope);
  submission.draftPersistence.setOwner(
    gatewayUrl,
    recoveryScope,
    Boolean(submission.pendingPlacement.sessionKey),
  );
  const untouched = () =>
    submission.gateway.gatewayUrl === gatewayUrl &&
    submission.gateway.recoveryScope === recoveryScope &&
    !submission.pendingPlacement.sessionKey &&
    !submission.message &&
    !submission.attachmentDraft.attachments.length;
  claimSessionPlacementRecoveries(
    gatewayUrl,
    recoveryScope,
    (_key, _row, creating) => creating && untouched(),
    () => restoreDraftOwner(submission, gatewayUrl, recoveryScope),
  );
}
