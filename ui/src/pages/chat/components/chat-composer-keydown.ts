import type { ChatFollowUpMode, ChatSendShortcut } from "../../../app/settings.ts";
import { keepMobileReturnNative } from "../../../lib/browser-platform.ts";
import { isComposingKeyboardEvent } from "../../../lib/ime.ts";
import { steerableQueuedMessage } from "../chat-queue.ts";
import { restoreHistoryCaret } from "./chat-composer-dom.ts";
import type { GoalComposer } from "./chat-composer-goal-mode.tsx";
import type { HumanMentionMenuHost } from "./chat-composer-mention-menu-state.ts";
import type { SkillMenuHost } from "./chat-composer-skill-menu-state.ts";
import type { SlashMenuHost } from "./chat-composer-slash-menu-state.ts";
import { commitComposerDraft } from "./chat-composer-state.ts";
import type { ChatComposerProps, ChatComposerState } from "./chat-composer-types.ts";

type ComposerKeyDownDeps = {
  prediction?: { text: string | null; dismiss: () => void };
  acceptPrediction?: () => void;
  acceptProposal?: () => boolean;
  state: ChatComposerState;
  props: ChatComposerProps;
  skillMenuHost: SkillMenuHost;
  slashMenuHost: SlashMenuHost;
  mentionMenuHost: HumanMentionMenuHost;
  sendShortcut: ChatSendShortcut;
  canSubmitDraft: (draft: string) => boolean;
  submitDraft: (
    draft: string,
    event: KeyboardEvent,
    followUpModeOverride?: ChatFollowUpMode,
  ) => void;
  queueSubmit: (draft: string) => void;
  showAbortableUi: boolean;
  onStop?: () => void;
  alternateFollowUpMode?: ChatFollowUpMode;
  goalComposer: GoalComposer;
};

export function createComposerKeyDownHandler({
  prediction,
  acceptPrediction,
  acceptProposal,
  state,
  props,
  skillMenuHost,
  slashMenuHost,
  mentionMenuHost,
  sendShortcut,
  canSubmitDraft,
  submitDraft,
  queueSubmit,
  showAbortableUi,
  onStop,
  alternateFollowUpMode,
  goalComposer,
}: ComposerKeyDownDeps): (event: KeyboardEvent) => void {
  return (event) => {
    const target = event.target;
    if (!(target instanceof HTMLTextAreaElement)) {
      return;
    }
    if (keepMobileReturnNative(event)) {
      return;
    }
    if (state.composerComposing || isComposingKeyboardEvent(event)) {
      return;
    }

    if (state.emojiMenu.handleKeydown(event, props.paneId)) {
      return;
    }

    if (state.mentionMenu.handleKeydown(event, mentionMenuHost)) {
      return;
    }

    if (goalComposer.active) {
      if (
        (event.key === "Backspace" || event.key === "Delete") &&
        target.value.length === 0 &&
        goalComposer.restoreCommand()
      ) {
        event.preventDefault();
        state.slashMenu.update(target.value, slashMenuHost);
      } else if (event.key === "Escape") {
        event.preventDefault();
        goalComposer.cancel();
      } else if (
        event.key === "Enter" &&
        !event.shiftKey &&
        (sendShortcut === "enter" || event.metaKey || event.ctrlKey) &&
        canSubmitDraft(target.value)
      ) {
        event.preventDefault();
        submitDraft(target.value, event);
      }
      return;
    }

    if (
      props.connected &&
      (state.skillMenu.handleKeydown(event, skillMenuHost) ||
        state.slashMenu.handleKeydown(event, slashMenuHost, sendShortcut))
    ) {
      return;
    }

    if (state.tasks()?.card?.kind === "proposal") {
      if (
        event.key === "Tab" &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        acceptProposal?.()
      ) {
        event.preventDefault();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        state.tasks()?.dismiss();
        return;
      }
    }

    if (prediction?.text && !target.value) {
      if (
        event.key === "Tab" &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey
      ) {
        event.preventDefault();
        acceptPrediction?.();
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        prediction.dismiss();
        return;
      }
    }

    if ((event.key === "ArrowUp" || event.key === "ArrowDown") && props.onHistoryKeydown) {
      const modified = event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;
      if (event.key === "ArrowDown") {
        // Down withdraws an active read even when the caret movement stays native.
        state.pendingRecallRevision = null;
      }
      if (modified) {
        if (event.key === "ArrowDown") {
          void props.onHistoryKeydown({
            key: "ArrowDown",
            selectionStart: target.selectionStart,
            selectionEnd: target.selectionEnd,
            modified: true,
          });
        }
        return;
      }
      commitComposerDraft(props, target.value);
      const handled = props.onHistoryKeydown({
        key: event.key,
        selectionStart: target.selectionStart,
        selectionEnd: target.selectionEnd,
      });
      if (handled) {
        state.editRevision += 1;
        event.preventDefault();
        const revision = state.editRevision;
        const key = event.key;
        if (handled instanceof Promise) {
          state.pendingRecallRevision = revision;
          void handled.then((recalled) => {
            if (state.pendingRecallRevision === revision) {
              state.pendingRecallRevision = null;
            }
            if (recalled && state.editRevision === revision) {
              restoreHistoryCaret(target, key);
            }
          });
        } else {
          restoreHistoryCaret(target, key);
        }
        return;
      }
    }

    if (event.key === "Escape" && stopRunFromEscape({ state, props, onStop })) {
      event.preventDefault();
      return;
    }

    const sendShortcutMatches = sendShortcut === "enter" || event.metaKey || event.ctrlKey;
    if (event.key === "Enter" && !event.shiftKey && sendShortcutMatches) {
      if (event.repeat || state.pendingRecallRevision === state.editRevision) {
        event.preventDefault();
        return;
      }
      const attachments = props.getAttachments?.() ?? props.attachments ?? [];
      const hasComposedContent = Boolean(target.value.trim() || attachments.length);
      if (!hasComposedContent) {
        const queued =
          showAbortableUi &&
          props.connected &&
          props.canSend &&
          !props.submitDisabledReason &&
          props.onQueueSteer
            ? steerableQueuedMessage(props.displayQueue ?? props.queue)
            : undefined;
        if (queued) {
          event.preventDefault();
          props.onQueueSteer?.(queued.id);
          return;
        }
        if (canSubmitDraft(target.value)) {
          event.preventDefault();
        }
        return;
      }
      if (!canSubmitDraft(target.value)) {
        if (props.submitPending) {
          event.preventDefault();
          queueSubmit(target.value);
        }
        return;
      }
      event.preventDefault();
      const followUpModeOverride =
        (event.metaKey || event.ctrlKey) && !event.altKey ? alternateFollowUpMode : undefined;
      submitDraft(target.value, event, followUpModeOverride);
    }
  };
}

export function stopRunFromEscape({
  state,
  props,
  onStop,
}: Pick<ComposerKeyDownDeps, "state" | "props" | "onStop">): boolean {
  if (
    state.skillMenu.state.skillMenuOpen ||
    state.slashMenu.state.slashMenuOpen ||
    state.mentionMenu.open ||
    props.replyTarget ||
    state.dictation?.active ||
    !onStop
  ) {
    return false;
  }
  onStop();
  return true;
}

export function handleQueueEditKeydown(
  event: KeyboardEvent,
  edit: ChatComposerProps["queuedEdit"],
): void {
  if (keepMobileReturnNative(event)) {
    return;
  }
  if (isComposingKeyboardEvent(event)) {
    return;
  }
  if (event.key === "Escape") {
    event.preventDefault();
    event.stopPropagation();
    edit?.onCancel();
  } else if (event.key === "Enter" && !event.shiftKey) {
    event.preventDefault();
    edit?.onEditSubmit?.();
  }
}
