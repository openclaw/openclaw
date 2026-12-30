import type { ChatFollowUpMode } from "../../../app/settings.ts";
import { chatAttachmentDraftSignature } from "../composer-draft.ts";
import { currentAttachments } from "./chat-attachment-draft.ts";
import {
  commitComposerDraft,
  composerDraftKey,
  queueComposerSubmit,
} from "./chat-composer-state.ts";
import type { ChatComposerProps, ChatComposerState } from "./chat-composer-types.ts";

function attachmentSignature(props: ChatComposerProps) {
  const attachments = currentAttachments(props);
  return attachments.length ? chatAttachmentDraftSignature("", attachments) : "";
}

function turnRunId(props: ChatComposerProps, pendingRunId?: string | null) {
  const activeRunIds = props.selectedSession?.activeRunIds;
  const runId = props.runIdFromOutbox ? null : props.runId;
  if (!activeRunIds?.length) {
    return runId ?? props.selectedSession?.lastRunId ?? null;
  }
  if (runId) {
    return activeRunIds.includes(runId) ? runId : undefined;
  }
  if (activeRunIds.length === 1) {
    return activeRunIds[0];
  }
  return props.submitPending && pendingRunId && activeRunIds.includes(pendingRunId)
    ? pendingRunId
    : undefined;
}

function matchesTurnSession(props: ChatComposerProps, sessionId: string | null | undefined) {
  const selectedId = props.selectedSession?.sessionId;
  if (selectedId && selectedId !== sessionId) {
    return false;
  }
  return props.currentSessionId
    ? props.currentSessionId === sessionId
    : props.submitPending === true;
}

export function createQueuedSubmit(
  props: ChatComposerProps,
  state: ChatComposerState,
  visibleDraft: string,
  canSubmitDraft: (draft: string) => boolean,
  submitDraft: (draft: string, action?: Event, followUpModeOverride?: ChatFollowUpMode) => void,
  alternateFollowUpMode?: ChatFollowUpMode,
) {
  const queued = state.presentation.queuedSubmit;
  const followUp = queued?.followUp;
  const matches = (draft: string) =>
    queued?.draft === draft &&
    (!followUp ||
      (alternateFollowUpMode !== undefined &&
        followUp.draftKey === composerDraftKey(props) &&
        followUp.editRevision === state.editRevision &&
        followUp.attachmentSignature === attachmentSignature(props) &&
        matchesTurnSession(props, followUp.sessionId) &&
        followUp.runId === turnRunId(props, followUp.runId)));
  const waiting = (draft: string) =>
    props.submitPending && (followUp !== undefined || !canSubmitDraft(draft));
  const submitQueued = matches(visibleDraft);
  return {
    submitQueued,
    queuedSubmitDue: queued !== null && (!submitQueued || !waiting(visibleDraft)),
    queueSubmit: (draft: string, mode?: ChatFollowUpMode) => {
      commitComposerDraft(props, draft);
      if (!mode) {
        queueComposerSubmit(state, draft);
        return;
      }
      const runId = turnRunId(props);
      if (runId === undefined) {
        queueComposerSubmit(state, null);
        return;
      }
      queueComposerSubmit(state, draft, {
        mode,
        draftKey: composerDraftKey(props),
        editRevision: state.editRevision,
        attachmentSignature: attachmentSignature(props),
        sessionId: props.currentSessionId || props.selectedSession?.sessionId,
        runId,
      });
    },
    flushQueuedSubmit: () => {
      if (!queued || queued !== state.presentation.queuedSubmit) {
        return;
      }
      const draft = props.getDraft?.() ?? props.draft;
      const current = matches(draft);
      if (current && waiting(draft)) {
        return;
      }
      queueComposerSubmit(state, null);
      if (current) {
        submitDraft(draft, undefined, followUp?.mode);
      }
    },
  };
}
