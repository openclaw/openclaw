import { createSignal, createStore } from "solid-js";
import type { ChatGoalDraftMode, HumanMention } from "../../../lib/chat/chat-types.ts";
import type { ComposerTasks } from "../../../lib/chat/composer-tasks.runtime.ts";
import { loadComposerTasksRuntime } from "../../../lib/chat/composer-tasks.ts";
import { withoutMemberInvitations } from "../../../lib/chat/human-mentions.ts";
import {
  adjustTextareaHeight,
  disconnectComposerPopoverAnchorObserver,
  restoreHistoryCaret,
} from "./chat-composer-dom.ts";
import { createComposerEmojiMenu } from "./chat-composer-emoji-state.ts";
import { createHumanMentionMenu } from "./chat-composer-mention-menu-state.ts";
import { createSkillMenu } from "./chat-composer-skill-menu-state.ts";
import { createSlashMenu } from "./chat-composer-slash-menu-state.ts";
import type { ChatComposerProps, ChatComposerState } from "./chat-composer-types.ts";

function createChatComposerState(): ChatComposerState {
  const [presentation, updatePresentation] = createStore<ChatComposerState["presentation"]>({
    dictationError: null,
    goalExpandedId: null,
    queuedSubmit: null,
  });
  let pendingRecall: number | null = null;
  const [recallChange, notifyRecallChange] = createSignal(0);
  const [tasks, setTasks] = createSignal<ComposerTasks | null>(null);
  let owner: ComposerTasks | undefined;
  const state: ChatComposerState = {
    goalPending: createSignal<ChatGoalDraftMode | null>(null),
    presentation,
    updatePresentation,
    slashMenu: createSlashMenu(),
    skillMenu: createSkillMenu(),
    slashCommandDispatchConnected: false,
    composerComposing: false,
    editRevision: 0,
    get pendingRecallRevision() {
      recallChange();
      return pendingRecall;
    },
    set pendingRecallRevision(value) {
      if (value !== pendingRecall) {
        pendingRecall = value;
        notifyRecallChange((revision) => revision + 1);
      }
    },
    mentionMenu: createHumanMentionMenu(),
    emojiMenu: createComposerEmojiMenu(),
    composerInputIntentKey: null,
    pendingClearedSubmittedDraft: null,
    questionFocusActive: false,
    restoreComposerFocus: false,
    composerInput: null,
    composerTextarea: null,
    composerContext: null,
    microphonePicker: null,
    textareaRef: null,
    composerInputRef: null,
    stopRunFromEscape: null,
    sendDraft: null,
    dictation: null,
    composerDraftScope: null,
    dictationSelection: null,
    tasks,
    loadTasks: () =>
      loadComposerTasksRuntime().then(({ createComposerTasks }) => {
        if (!owner) {
          const created = createComposerTasks(state);
          owner = created;
          setTasks(() => created);
        }
        return owner;
      }),
    taskPresenters: 0,
  };
  return state;
}

export function presentComposerTasks(state: ChatComposerState) {
  state.taskPresenters += 1;
  return () => {
    state.taskPresenters -= 1;
    if (state.taskPresenters === 0) {
      state.tasks()?.dismiss();
    }
  };
}

const composerStates = new Map<string, ChatComposerState>();

export function getChatComposerState(paneId: string): ChatComposerState {
  let state = composerStates.get(paneId);
  if (!state) {
    state = createChatComposerState();
    composerStates.set(paneId, state);
  }
  return state;
}

export function composerDraftKey(
  props: Pick<ChatComposerProps, "currentAgentId" | "sessionKey">,
): string {
  return `${props.currentAgentId}\u0000${props.sessionKey}`;
}

export function isComposerRecallPending(state: ChatComposerState, props: ChatComposerProps) {
  return state.pendingRecallRevision === state.editRevision || props.isRecallInterrupted?.();
}

export function trackComposerRecall(
  state: ChatComposerState,
  key: "ArrowUp" | "ArrowDown",
  handled: boolean | Promise<boolean>,
  target = state.composerTextarea,
) {
  if (!handled) {
    return;
  }
  const revision = ++state.editRevision;
  if (handled instanceof Promise) {
    state.pendingRecallRevision = revision;
    void handled.then((recalled) => {
      if (state.pendingRecallRevision === revision) {
        state.pendingRecallRevision = null;
      }
      if (recalled && target && state.editRevision === revision) {
        restoreHistoryCaret(target, key);
      }
    });
  } else {
    state.pendingRecallRevision = null;
    if (target) {
      restoreHistoryCaret(target, key);
    }
  }
}

export function commitComposerDraft(
  props: ChatComposerProps,
  value: string,
  mentions?: readonly HumanMention[],
): void {
  const currentDraft = props.getDraft ? props.getDraft() : props.draft;
  const currentMentions = props.getMentions?.() ?? props.mentions;
  const selected = withoutMemberInvitations(
    mentions ?? (currentDraft === value ? currentMentions : undefined),
    props.mentionDirectory?.members,
  );
  if (currentDraft === value && mentions === undefined && selected === currentMentions) {
    return;
  }
  getChatComposerState(props.paneId).editRevision += 1;
  props.onDraftChange(value, selected);
}

export function queueComposerSubmit(state: ChatComposerState, draft: string | null): void {
  state.updatePresentation((presentation) => {
    presentation.queuedSubmit = draft;
  });
}

export function markComposerInputIntent(state: ChatComposerState, key: string): void {
  state.editRevision += 1;
  state.composerInputIntentKey = key;
}

export function consumeComposerInputIntent(state: ChatComposerState, key: string): boolean {
  if (state.composerInputIntentKey !== key) {
    return false;
  }
  state.composerInputIntentKey = null;
  return true;
}

export function clearPendingClearedSubmittedDraft(state: ChatComposerState, key: string): void {
  if (state.pendingClearedSubmittedDraft?.key === key) {
    state.pendingClearedSubmittedDraft = null;
  }
}

export function suppressStaleSubmittedDraftReplay(
  target: HTMLTextAreaElement,
  event: InputEvent,
  currentDraft: string,
  hasInputIntent: boolean,
  state: ChatComposerState,
): boolean {
  const pending = state.pendingClearedSubmittedDraft;
  if (
    !pending ||
    target.value !== pending.value ||
    hasInputIntent ||
    event.inputType === "insertFromPaste" ||
    event.inputType === "insertFromDrop"
  ) {
    return false;
  }

  target.value = currentDraft;
  adjustTextareaHeight(target);
  return true;
}

function disposeChatComposerState(state: ChatComposerState) {
  state.slashMenu.dispose();
  state.skillMenu.dispose();
  state.emojiMenu.dispose();
  state.mentionMenu.dispose();
  state.composerDraftScope = null;
  state.dictation?.dispose();
  state.microphonePicker?.dispose();
  if (state.composerInput) {
    disconnectComposerPopoverAnchorObserver(state.composerInput);
  }
}

export function resetChatComposerState(paneId?: string) {
  for (const state of paneId ? [composerStates.get(paneId)] : composerStates.values()) {
    if (state) {
      disposeChatComposerState(state);
    }
  }
  if (paneId) {
    composerStates.delete(paneId);
  } else {
    composerStates.clear();
  }
}
