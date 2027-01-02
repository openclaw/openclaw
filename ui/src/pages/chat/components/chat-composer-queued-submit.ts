import type { ChatFollowUpMode } from "../../../app/settings.ts";
import { chatAttachmentDraftSignature } from "../composer-draft.ts";
import { currentAttachments } from "./chat-attachment-draft.ts";
import {
  commitComposerDraft,
  composerDraftKey,
  queueComposerSubmit,
} from "./chat-composer-state.ts";
import type { ChatComposerProps, ChatComposerState } from "./chat-composer-types.ts";

function pendingReadCount(props: ChatComposerProps) {
  return props.getPendingAttachmentReads?.() ?? props.pendingAttachmentReads ?? 0;
}

function draftContext(props: ChatComposerProps, selectedIds?: readonly string[]) {
  const pending = props.attachmentReads?.unreadyEntries ?? [];
  if (
    pending.length !== pendingReadCount(props) ||
    pending.some((entry) => entry.state === "error")
  ) {
    return undefined;
  }
  const preparingIds = selectedIds ?? pending.map(({ attachment }) => attachment.id);
  const unmatched = new Set(preparingIds);
  for (const { attachment } of pending) {
    if (!unmatched.delete(attachment.id)) {
      return undefined;
    }
  }
  const alreadyReady = [];
  for (const attachment of currentAttachments(props)) {
    if (!unmatched.delete(attachment.id)) {
      alreadyReady.push(attachment);
    }
  }
  if (unmatched.size) {
    return undefined;
  }
  const reply = props.getReplyTarget ? props.getReplyTarget() : props.replyTarget;
  return {
    preparingIds,
    contextSignature:
      alreadyReady.length || reply
        ? chatAttachmentDraftSignature("", alreadyReady, undefined, undefined, reply)
        : "",
  };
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
        followUp.contextSignature ===
          draftContext(props, followUp.preparingIds)?.contextSignature &&
        matchesTurnSession(props, followUp.sessionId) &&
        followUp.runId === turnRunId(props, followUp.runId)));
  const waiting = (draft: string) =>
    followUp
      ? props.submitPending || pendingReadCount(props) > 0
      : props.submitPending && !canSubmitDraft(draft);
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
      const context = draftContext(props);
      if (runId === undefined || !context) {
        queueComposerSubmit(state, null);
        return;
      }
      queueComposerSubmit(state, draft, {
        mode,
        draftKey: composerDraftKey(props),
        editRevision: state.editRevision,
        ...context,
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
